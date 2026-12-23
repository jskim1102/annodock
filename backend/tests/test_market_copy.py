import pytest
from sqlalchemy import func, select

from app.models import (
    Annotation, Dataset, DatasetClass, Image, MarketListing, MediaObject, Project, ProjectClass,
    WorkspaceMember, WorkspaceStorage,
)
from tests.test_market_import import label, market_admin, picture, start_import  # noqa: F401 (fixture)

pytestmark = pytest.mark.asyncio


async def listing(client, app, root, name, classes, lines, *, publish=True):
    """A NAS folder of three boxed pictures imported by the admin (user 1) and published."""
    folder = root / f"[2]_test-{name}"
    for n in range(3):
        picture(folder, f"frame{n}.jpg")
        label(folder, f"frame{n}.txt", lines)
    label(folder, "classes.txt", "".join(f"{item}\n" for item in classes))
    await start_import(client, app, folder.name)
    row = next(item for item in (await client.get("/api/admin/market/listings")).json()["listings"]
               if item["source_folder"].endswith(f"test-{name}"))
    if publish:
        response = await client.patch(f"/api/admin/market/listings/{row['id']}",
                                      json={"title": f"test-{name}", "price": 30000, "status": "published"})
        assert response.status_code == 200, response.text
    return row


def classes_of(rows):
    return {row.class_id: row.name for row in rows}


async def test_copy_into_a_new_project_is_an_independent_labeled_dataset(client, app, market_admin, auth_headers):
    row = await listing(client, app, market_admin, "buy", ["fire", "smoke"], "0 .5 .5 .4 .4\n1 .2 .2 .1 .1\n")
    buyer = auth_headers(2)
    response = await client.post(f"/api/market/listings/{row['id']}/import", headers=buyer,
                                 json={"project_name": " test-bought ", "dataset_name": " test-my-copy "})
    assert response.status_code == 201, response.text
    made = response.json()
    assert made["name"] == "test-my-copy" and made["image_count"] == 3
    root = app.state.settings.storage_dir
    async with app.state.session_factory() as session:
        project = await session.get(Project, made["project_id"])
        assert (project.workspace_id, project.name, project.label_type) == (2, "test-bought", "bbox")
        dataset = await session.get(Dataset, made["dataset_id"])
        assert (dataset.workspace_id, dataset.status, dataset.image_count, dataset.annotation_count,
                dataset.class_count, dataset.is_merged, dataset.is_placeholder) == (2, "ready", 3, 6, 2, False, False)
        # The copy is marked as bought; the dataset behind the listing, which its owner brought in, is not.
        original = await session.get(Dataset, row["dataset_id"])
        assert dataset.is_purchased and dataset.labeling_confirmed_at is not None
        assert not original.is_purchased and original.labeling_confirmed_at is None
        assert classes_of(await session.scalars(select(ProjectClass).where(
            ProjectClass.project_id == project.id))) == {0: "fire", 1: "smoke"}
        assert classes_of(await session.scalars(select(DatasetClass).where(
            DatasetClass.dataset_id == dataset.id))) == {0: "fire", 1: "smoke"}
        copies = (await session.scalars(select(Image).where(Image.dataset_id == dataset.id).order_by(Image.id))).all()
        sources = (await session.scalars(select(Image).where(Image.dataset_id == row["dataset_id"])
                                         .order_by(Image.id))).all()
        assert [image.rel_path for image in copies] == [image.rel_path for image in sources]
        used = 0
        for copy, source in zip(copies, sources):
            assert (copy.label_status, copy.box_count, copy.assignee_id) == ("labeled", 2, None)
            assert copy.file_path.startswith(f"datasets/{dataset.id}/") and copy.file_path != source.file_path
            assert (root / copy.file_path).read_bytes() == (root / source.file_path).read_bytes()
            assert (root / copy.thumb_path).is_file() and copy.thumb_path.startswith(f"datasets/{dataset.id}/")
            media = await session.get(MediaObject, copy.media_object_id)
            assert copy.media_object_id != source.media_object_id
            assert (media.workspace_id, media.created_by_dataset_id) == (2, dataset.id)
            used += media.original_bytes + media.display_bytes + media.thumb_bytes
        assert sorted((await session.execute(select(Annotation.class_id, Annotation.w).join(Image).where(
            Image.dataset_id == dataset.id))).all()) == [(0, .4)] * 3 + [(1, .1)] * 3
        assert used > 0 and (await session.get(WorkspaceStorage, 2)).bytes_used == used
        market_workspace = (await session.get(Dataset, row["dataset_id"])).workspace_id
        market_used = (await session.get(WorkspaceStorage, market_workspace)).bytes_used
    # The buyer sees it as their own project; deleting the copy leaves the seller's files alone.
    mine = (await client.get("/api/projects", headers=buyer)).json()["items"]
    assert [(item["name"], item["image_count"]) for item in mine] == [("test-bought", 3)]
    assert [item["is_purchased"] for item in mine[0]["datasets"]] == [True]
    assert mine[0]["datasets"][0]["labeling_confirmed_at"]
    assert (await client.delete(f"/api/datasets/{made['dataset_id']}", headers=buyer)).status_code == 204
    async with app.state.session_factory() as session:
        assert (await session.get(WorkspaceStorage, 2)).bytes_used == 0
        assert (await session.get(WorkspaceStorage, market_workspace)).bytes_used == market_used
        for source in sources:
            assert (root / source.file_path).is_file() and (root / source.thumb_path).is_file()
        assert await session.scalar(select(func.count(Image.id)).where(Image.dataset_id == row["dataset_id"])) == 3
    assert not (root / "datasets" / str(made["dataset_id"]) / "market").exists()


async def test_copy_into_an_existing_project_matches_classes_by_name(client, app, market_admin, auth_headers):
    first = await listing(client, app, market_admin, "one", ["fire", "smoke"], "0 .5 .5 .4 .4\n1 .2 .2 .1 .1\n")
    second = await listing(client, app, market_admin, "two", ["smoke", "car"], "0 .5 .5 .3 .3\n1 .2 .2 .2 .2\n")
    buyer = auth_headers(2)
    project = (await client.post("/api/projects", headers=buyer, json={
        "name": "test-mine", "classes": [{"name": "smoke", "color": "#112233"}, {"name": "person", "color": "#445566"}],
    })).json()
    into = lambda row, name: client.post(f"/api/market/listings/{row['id']}/import", headers=buyer,
                                         json={"project_id": project["id"], "dataset_name": name})
    one, two = await into(first, "test-one"), await into(second, "test-two")
    # A dataset name is unique in the workspace: the same name is refused, another name is a second copy.
    taken = await into(second, "test-two")
    assert taken.status_code == 409 and taken.json()["detail"]["code"] == "dataset_name_taken", taken.text
    again = await into(second, "test-two-again")
    assert (one.status_code, two.status_code, again.status_code) == (201, 201, 201), (one.text, two.text, again.text)
    assert [response.json()["name"] for response in (one, two, again)] == ["test-one", "test-two", "test-two-again"]
    catalog = {0: "smoke", 1: "person", 2: "fire", 3: "car"}
    async with app.state.session_factory() as session:
        rows = (await session.scalars(select(ProjectClass).where(ProjectClass.project_id == project["id"]))).all()
        assert classes_of(rows) == catalog
        assert {row.class_id: row.color for row in rows}[0] == "#112233"
        for response in (one, two, again):
            # Every dataset of the project carries the whole project catalog, also the one copied before "car".
            assert classes_of(await session.scalars(select(DatasetClass).where(
                DatasetClass.dataset_id == response.json()["dataset_id"]))) == catalog
        boxes = lambda made: session.execute(select(Annotation.class_id, Annotation.w).join(Image).where(
            Image.dataset_id == made.json()["dataset_id"]).distinct().order_by(Annotation.class_id))
        assert (await boxes(one)).all() == [(0, .1), (2, .4)]   # smoke → 0, fire → 2
        assert (await boxes(two)).all() == [(0, .3), (3, .2)]   # smoke → 0, car → 3
        assert await session.scalar(select(func.count(Dataset.id)).where(Dataset.project_id == project["id"])) == 3


async def test_copy_brings_only_the_chosen_classes_under_the_chosen_names(client, app, market_admin, auth_headers):
    row = await listing(client, app, market_admin, "pick", ["full_body", "upper_body", "bag"],
                        "0 .5 .5 .4 .4\n1 .2 .2 .1 .1\n2 .3 .3 .2 .2\n")
    assert row["class_names"] == ["bag", "full_body", "upper_body"]   # the listing's own class order
    buyer, url = auth_headers(2), f"/api/market/listings/{row['id']}/import"
    project = (await client.post("/api/projects", headers=buyer, json={
        "name": "test-person", "classes": [{"name": "person", "color": "#112233"}]})).json()
    # full_body goes into the project's person, upper_body becomes the new class torso, bag is left behind.
    picked = await client.post(url, headers=buyer, json={"project_id": project["id"], "dataset_name": "test-picked", "classes": [
        {"name": "full_body", "rename": " person "}, {"name": "upper_body", "rename": "torso"}]})
    # Two classes under one name become one class.
    merged = await client.post(url, headers=buyer, json={"project_name": "test-merged", "dataset_name": "test-merged-copy", "classes": [
        {"name": "full_body", "rename": "person"}, {"name": "upper_body", "rename": "person"}, {"name": "bag"}]})
    # No class at all: the pictures come without labels.
    bare = await client.post(url, headers=buyer, json={"project_name": "test-bare", "dataset_name": "test-bare-copy", "classes": []})
    assert (picked.status_code, merged.status_code, bare.status_code) == (201, 201, 201), (picked.text, merged.text, bare.text)
    async with app.state.session_factory() as session:
        for response in (picked, merged, bare):
            assert (await session.get(Dataset, response.json()["dataset_id"])).labeling_confirmed_at is not None
        catalog = lambda made: session.scalars(select(ProjectClass).where(ProjectClass.project_id == made.json()["project_id"]))
        boxes = lambda made: session.execute(select(Annotation.class_id, Annotation.w).join(Image).where(
            Image.dataset_id == made.json()["dataset_id"]).order_by(Annotation.class_id, Annotation.w))
        copies = lambda made: session.execute(select(Image.box_count).where(Image.dataset_id == made.json()["dataset_id"]))
        count = lambda made: session.scalar(select(Dataset.annotation_count).where(Dataset.id == made.json()["dataset_id"]))
        assert classes_of(await catalog(picked)) == {0: "person", 1: "torso"}
        assert (await boxes(picked)).all() == [(0, .4)] * 3 + [(1, .1)] * 3
        assert ((await copies(picked)).all(), await count(picked)) == ([(2,)] * 3, 6)
        assert classes_of(await catalog(merged)) == {0: "bag", 1: "person"}   # new classes follow the listing's order
        assert (await boxes(merged)).all() == [(0, .2)] * 3 + [(1, .1)] * 3 + [(1, .4)] * 3
        assert classes_of(await catalog(bare)) == {}
        assert ((await boxes(bare)).all(), (await copies(bare)).all(), await count(bare)) == ([], [(0,)] * 3, 0)
    # A class the listing does not have, the same class twice, a blank name: refused, and nothing is made.
    for classes in ([{"name": "nope"}], [{"name": "bag"}, {"name": "bag"}], [{"name": "bag", "rename": "  "}],
                    [{"name": "bag", "color": "#000000"}]):
        refused = await client.post(url, headers=buyer, json={
            "project_name": "test-refused", "dataset_name": "test-refused-copy", "classes": classes})
        assert refused.status_code == 422, (classes, refused.text)
    async with app.state.session_factory() as session:
        assert await session.scalar(select(func.count(Project.id)).where(Project.name == "test-refused")) == 0
        assert await session.scalar(select(func.count(Dataset.id)).where(Dataset.name == "test-refused-copy")) == 0


async def test_member_can_copy_into_a_new_team_project(client, app, market_admin, auth_headers):
    row = await listing(client, app, market_admin, "team", ["fire"], "0 .5 .5 .4 .4\n")
    team = await client.post("/api/workspaces", json={"name": "test-team"})
    assert team.status_code == 201, team.text
    team_id = team.json()["id"]
    buyer = {**auth_headers(2), "X-Workspace-Id": str(team_id)}
    url = f"/api/market/listings/{row['id']}/import"
    body = {"project_name": "test-team-new", "dataset_name": "test-team-copy"}
    assert (await client.post(url, headers=buyer, json=body)).status_code == 404
    async with app.state.session_factory() as session:
        session.add(WorkspaceMember(workspace_id=team_id, user_id=2, role="editor"))
        await session.commit()

    response = await client.post(url, headers=buyer, json=body)
    assert response.status_code == 201, response.text
    async with app.state.session_factory() as session:
        project = await session.get(Project, response.json()["project_id"])
        dataset = await session.get(Dataset, response.json()["dataset_id"])
        assert (project.workspace_id, project.name) == (team_id, body["project_name"])
        assert (dataset.workspace_id, dataset.project_id) == (team_id, project.id)
        assert (await session.get(WorkspaceStorage, team_id)).bytes_used > 0


async def test_copy_refusals_leave_nothing_behind(client, app, market_admin, auth_headers):
    row = await listing(client, app, market_admin, "gate", ["fire"], "0 .5 .5 .4 .4\n")
    draft = await listing(client, app, market_admin, "draft", ["fire"], "0 .5 .5 .4 .4\n", publish=False)
    buyer, url = auth_headers(2), f"/api/market/listings/{row['id']}/import"
    polygon = (await client.post("/api/projects", headers=buyer, json={
        "name": "test-polygon", "label_type": "polygon", "classes": []})).json()
    foreign = (await client.post("/api/projects", json={"name": "test-foreign", "classes": []})).json()
    named = {"dataset_name": "test-gate-copy"}
    for body, status in (
        ({"project_id": polygon["id"]}, 409), ({"project_id": foreign["id"]}, 404), ({"project_id": 2**31 - 1}, 404),
        ({"project_name": "test-polygon"}, 409), ({}, 422), ({"project_name": "  "}, 422),
        ({"project_id": polygon["id"], "project_name": "test-x"}, 422),
    ):
        response = await client.post(url, headers=buyer, json={**body, **named})
        assert response.status_code == status, (body, response.text)
    for body in ({"project_name": "test-unnamed"}, {"project_name": "test-unnamed", "dataset_name": "  "}):
        assert (await client.post(url, headers=buyer, json=body)).status_code == 422, body
    mismatch = await client.post(url, headers=buyer, json={"project_id": polygon["id"], **named})
    assert mismatch.json()["detail"]["code"] == "label_type_mismatch"
    hidden = f"/api/market/listings/{draft['id']}/import"
    assert (await client.post(hidden, headers=buyer, json={"project_name": "test-hidden", **named})).status_code == 404
    assert (await client.post(url, headers={"Authorization": ""},
                              json={"project_name": "test-anon", **named})).status_code == 401

    team = await client.post("/api/workspaces", headers=buyer, json={"name": "test-buyer"})
    team_id = team.json()["id"]
    app.state.settings = app.state.settings.model_copy(update={"quota_bytes_per_team": 1})
    over_cap = await client.post(url, headers={**buyer, "X-Workspace-Id": str(team_id)},
                                 json={"project_name": "test-rejected-team-purchase", **named})
    assert over_cap.status_code == 413, over_cap.text
    assert "팀 저장 용량 한도" in over_cap.json()["detail"]["message"]
    assert "remaining_bytes" not in over_cap.json()["detail"]
    async with app.state.session_factory() as session:
        assert (await session.get(WorkspaceStorage, team_id)).bytes_used == 0
        assert await session.scalar(select(Project.id).where(Project.workspace_id == team_id)) is None

    app.state.settings = app.state.settings.model_copy(update={"quota_bytes_per_user": 1})
    full = await client.post(url, headers=buyer, json={"project_name": "test-full", **named})
    assert full.status_code == 413 and full.json()["detail"]["code"] == "import_quota_exceeded", full.text
    async with app.state.session_factory() as session:
        assert set(await session.scalars(select(Project.name).where(Project.workspace_id == 2))) == {"test-polygon"}
        assert await session.scalar(select(func.count(Dataset.id)).where(Dataset.workspace_id == 2)) == 0
        assert await session.scalar(select(func.count(MediaObject.id)).where(MediaObject.workspace_id == 2)) == 0
        assert await session.scalar(select(func.count(MarketListing.id))) >= 2
    listed = sorted(path.name for path in (app.state.settings.storage_dir / "datasets").iterdir())
    assert listed == sorted(str(item["dataset_id"]) for item in (row, draft))
