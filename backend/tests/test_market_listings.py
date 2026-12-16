import httpx
import pytest
from sqlalchemy import event, func, select

from app.models import Dataset, Image, MarketListing, Project
from app.services.market_categories import scan_categories
from tests.test_market_import import market_admin as _market_admin, picture, label, start_import

market_admin = _market_admin

pytestmark = pytest.mark.asyncio


async def catalog(client, app, root):
    folder = root / "[2]_test-catalog"
    for n in range(8):
        picture(folder, f"frame{n}.jpg")
        label(folder, f"frame{n}.txt", "0 .5 .5 .4 .4\n")
    label(folder, "classes.txt", "fire\n")
    await start_import(client, app, folder.name)
    response = await client.get("/api/admin/market/listings")
    assert response.status_code == 200, response.text
    return response.json()["listings"][0]


async def test_catalog_uses_persisted_counts_without_scanning_images(client, app, market_admin):
    row = await catalog(client, app, market_admin)
    publish = await client.patch(
        f"/api/admin/market/listings/{row['id']}", json={"price": 10, "status": "published"},
    )
    assert publish.status_code == 200
    statements = []

    def observe(_conn, _cursor, sql, _params, _ctx, _many):
        statements.append(sql.lower())

    engine = app.state.engine.sync_engine
    event.listen(engine, "before_cursor_execute", observe)
    try:
        response = await client.get("/api/market/listings")
    finally:
        event.remove(engine, "before_cursor_execute", observe)
    assert response.json()["listings"][0]["image_count"] == 8
    assert all("from images" not in sql and "join images" not in sql for sql in statements)


async def test_publish_preview_boundary_and_private_dataset(client, app, market_admin, auth_headers):
    row = await catalog(client, app, market_admin)
    industry = market_admin / "[1]_산업·안전"
    road = market_admin / "[2]_도로·교통"
    (road / "[1]_store").mkdir(parents=True)
    (market_admin / "[2]_test-catalog").rename(road / "[1]_store" / "test-catalog")
    (industry / "[1]_store").mkdir(parents=True)
    app.state.settings = app.state.settings.model_copy(update={"market_source_root": str(road)})
    fields = ["[1]_산업·안전", "[2]_도로·교통"]
    listing_id = row["id"]
    async with app.state.session_factory() as session:
        listing = await session.get(MarketListing, listing_id)
        listing.field = "교통"
        await session.commit()
    admin_catalog = (await client.get("/api/admin/market/listings")).json()
    assert admin_catalog["fields"] == fields
    assert admin_catalog["listings"][0]["field"] == "[2]_도로·교통"
    assert admin_catalog["listings"][0]["field_from_source"] is True
    public = "/api/market/listings"
    assert row["status"] == "draft" and row["seller_name"] == "AnnoDock"
    assert (await client.get(public, headers=auth_headers(2))).json() == {"fields": fields, "listings": []}
    assert (await client.get(f"{public}/{listing_id}/preview/0")).status_code == 404
    edit = f"/api/admin/market/listings/{listing_id}"
    assert (await client.patch(edit, json={"status": "published"})).status_code == 422
    assert (await client.patch(edit, json={"field": "[1]_산업·안전"})).status_code == 422
    assert (await client.patch(edit, json={"title": " 화재 ", "field": "[2]_도로·교통", "price": 0,
                                          "description": "fire data", "status": "published"})).status_code == 200
    rows = (await client.get(public, headers=auth_headers(2))).json()["listings"]
    assert len(rows) == 1 and rows[0]["field"] == "[2]_도로·교통"
    assert rows[0]["title"] == "화재" and rows[0]["price"] == 0
    assert rows[0]["image_count"] == 8 and rows[0]["class_names"] == ["fire"] and rows[0]["preview_count"] == 6
    assert "dataset_id" not in rows[0] and "source_folder" not in rows[0]
    # Logged-out visitors (market address) see the same published catalog.
    for headers in ({}, {"Authorization": "Bearer broken"}):
        async with httpx.AsyncClient(transport=client._transport, base_url="http://test", headers=headers) as guest:
            guest_rows = (await guest.get(public)).json()["listings"]
            assert guest_rows == rows
            assert not {"dataset_id", "source_folder", "status", "updated_at"}.intersection(guest_rows[0])
            preview = await guest.get(f"{public}/{listing_id}/preview/0")
            assert preview.status_code == 200 and preview.headers["content-type"].startswith("image/")
            assert (await guest.post(public)).status_code == 401
            for path in ("/api/admin/market/listings", f"/api/admin/market/listings/{listing_id}/preview/0",
                         "/api/datasets", f"/api/datasets/{row['dataset_id']}"):
                assert (await guest.get(path)).status_code == 401, path
    for n in range(6):
        response = await client.get(f"{public}/{listing_id}/preview/{n}", headers=auth_headers(2))
        assert response.status_code == 200 and response.headers["content-type"].startswith("image/")
        assert response.headers["cache-control"] == "private, no-store"
    for n in (-1, 6, 99999999):
        assert (await client.get(f"{public}/{listing_id}/preview/{n}")).status_code == 404
    async with app.state.session_factory() as session:
        listing = await session.get(MarketListing, listing_id)
        image_id = await session.scalar(select(Image.id).where(Image.dataset_id == listing.dataset_id).limit(1))
        dataset_id = listing.dataset_id
    for path in (f"/api/datasets/{dataset_id}", f"/api/datasets/{dataset_id}/images",
                 f"/api/images/{image_id}/original", f"/api/images/{image_id}/annotations"):
        assert (await client.get(path, headers=auth_headers(2))).status_code == 404
    assert (await client.patch(edit, json={"status": "draft"})).status_code == 200
    assert (await client.get(public)).json()["listings"] == []
    assert (await client.get(f"{public}/{listing_id}/preview/0")).status_code == 404
    client.headers.pop("Authorization")
    assert (await client.get(public)).json() == {"fields": fields, "listings": []}
    assert (await client.get(f"{public}/{listing_id}/preview/0")).status_code == 404


@pytest.mark.parametrize("body", [{"price": -1}, {"price": 1.5}, {"price": True}, {"price": "10"},
    {"field": "unknown"}, {"title": None}, {"description": None}, {"status": "deleted"}, {"dataset_id": 1}])
async def test_listing_edit_validation(client, app, market_admin, body):
    row = await catalog(client, app, market_admin)
    response = await client.patch(f"/api/admin/market/listings/{row['id']}", json=body)
    assert response.status_code == 422, response.text


async def test_listing_auth_and_blank_title(client, app, market_admin, auth_headers):
    row = await catalog(client, app, market_admin)
    path = f"/api/admin/market/listings/{row['id']}"
    assert (await client.patch(path, headers=auth_headers(2), json={"price": 9})).status_code == 403
    assert (await client.get("/api/admin/market/listings", headers=auth_headers(2))).status_code == 403
    assert (await client.patch(path, json={"title": "   ", "price": 9, "status": "published"})).status_code == 422
    client.headers.pop("Authorization")
    assert (await client.get("/api/market/listings")).status_code == 200
    assert (await client.get("/api/admin/market/listings")).status_code == 401
    assert (await client.patch(path, json={"price": 9})).status_code == 401


async def test_preview_labels_follow_preview_order_with_class_colors(client, app, market_admin, auth_headers):
    row = await catalog(client, app, market_admin)
    path = f"/api/admin/market/listings/{row['id']}/preview-labels"
    response = await client.get(path)
    assert response.status_code == 200, response.text
    body = response.json()
    assert [(item["id"], item["name"]) for item in body["classes"]] == [(0, "fire")]
    assert body["classes"][0]["color"].startswith("#")
    assert len(body["images"]) == 6
    async with app.state.session_factory() as session:
        first = await session.scalar(select(Image).where(Image.dataset_id == row["dataset_id"]).order_by(Image.id).limit(1))
    assert (body["images"][0]["width"], body["images"][0]["height"]) == (first.width, first.height)
    shape = body["images"][0]["shapes"][0]
    assert (shape["class_id"], shape["points"]) == (0, None)
    assert [round(shape[key], 3) for key in ("cx", "cy", "w", "h")] == [0.5, 0.5, 0.4, 0.4]
    assert (await client.get(path, headers=auth_headers(2))).status_code == 403
    assert (await client.get("/api/admin/market/listings/999999/preview-labels")).status_code == 404


async def test_browse_shows_the_first_twelve_of_each_source_folder(client, app, market_admin, auth_headers):
    folder = market_admin / "[3]_test-classes"
    for n in range(14):
        picture(folder, f"[1]_good/a{n:02}.jpg")
        label(folder, f"[1]_good/a{n:02}.txt", "0 .5 .5 .4 .4\n")
    for n in range(3):
        picture(folder, f"[2]_bad/b{n}.jpg")
        label(folder, f"[2]_bad/b{n}.txt", "1 .2 .2 .1 .1\n")
    label(folder, "data.yaml", "names:\n  0: part\n  1: dent\n")
    await start_import(client, app, folder.name)
    row = (await client.get("/api/admin/market/listings")).json()["listings"][0]
    admin = f"/api/admin/market/listings/{row['id']}"

    first = (await client.get(f"{admin}/browse")).json()
    assert first["folders"] == [{"name": "[1]_good", "count": 14}, {"name": "[2]_bad", "count": 3}]
    assert (first["folder"], first["total"], len(first["images"])) == ("[1]_good", 14, 12)
    ids = {item["name"]: item["id"] for item in first["classes"]}
    assert set(ids) == {"part", "dent"}
    assert {shape["class_id"] for image in first["images"] for shape in image["shapes"]} == {ids["part"]}
    # There is no paging: an offset is ignored and the same first twelve come back.
    assert (await client.get(f"{admin}/browse", params={"offset": 12})).json() == first
    bad = (await client.get(f"{admin}/browse", params={"folder": "[2]_bad"})).json()
    assert (bad["total"], len(bad["images"])) == (3, 3)
    assert [shape["class_id"] for image in bad["images"] for shape in image["shapes"]] == [ids["dent"]] * 3
    assert (await client.get(f"{admin}/browse", params={"folder": "[9]_none"})).status_code == 404
    assert (await client.get(f"{admin}/browse", headers=auth_headers(2))).status_code == 403
    async with app.state.session_factory() as session:
        every = set(await session.scalars(select(Image.id).where(Image.dataset_id == row["dataset_id"])))
    hidden = sorted(every - {image["id"] for image in first["images"] + bad["images"]})
    assert len(hidden) == 2
    shown = bad["images"][0]["id"]
    thumb = await client.get(f"{admin}/images/{shown}")
    assert thumb.status_code == 200 and thumb.content
    assert (await client.get(f"{admin}/images/{hidden[0]}")).status_code == 200
    assert (await client.get(f"{admin}/images/999999999")).status_code == 404

    # Customers see the same twelve per folder without logging in, once published — never the rest.
    public = f"/api/market/listings/{row['id']}"
    assert (await client.get(f"{public}/browse")).status_code == 404
    assert (await client.get(f"{public}/images/{shown}")).status_code == 404
    published = await client.patch(admin, json={"price": 9, "status": "published"})
    assert published.status_code == 200, published.text
    client.headers.pop("Authorization")
    assert (await client.get(f"{public}/browse", params={"folder": "[2]_bad"})).json() == bad
    assert (await client.get(f"{public}/images/{shown}")).content == thumb.content
    for image_id in hidden:
        assert (await client.get(f"{public}/images/{image_id}")).status_code == 404
    assert (await client.get(f"{public}/preview-labels")).status_code == 401


async def test_cover_is_served_for_published_listings_only(client, app, market_admin):
    row = await catalog(client, app, market_admin)
    cover = app.state.settings.storage_dir / "market_covers" / f"{row['id']}.jpg"
    cover.parent.mkdir(parents=True, exist_ok=True)
    cover.write_bytes(b"cover-bytes")
    path = f"/api/market/listings/{row['id']}/cover"
    assert (await client.get(path)).status_code == 404  # still a draft
    published = await client.patch(f"/api/admin/market/listings/{row['id']}", json={"price": 9, "status": "published"})
    assert published.status_code == 200, published.text
    store = (await client.get("/api/admin/market/store-catalog")).json()["listings"]
    assert [item["has_cover"] for item in store if item.get("id") == row["id"]] == [True]
    client.headers.pop("Authorization")
    listings = (await client.get("/api/market/listings")).json()["listings"]
    assert [(item["id"], item["has_cover"]) for item in listings] == [(row["id"], True)]
    response = await client.get(path)
    assert (response.status_code, response.content) == (200, b"cover-bytes")
    cover.unlink()
    assert (await client.get(path)).status_code == 404
    assert [item["has_cover"] for item in (await client.get("/api/market/listings")).json()["listings"]] == [False]


async def test_listing_delete_removes_dataset_and_images(client, app, market_admin, auth_headers):
    row = await catalog(client, app, market_admin)
    path = f"/api/admin/market/listings/{row['id']}"

    async def images():
        async with app.state.session_factory() as session:
            return await session.scalar(select(func.count()).select_from(Image).where(Image.dataset_id == row["dataset_id"]))

    async with app.state.session_factory() as session:
        project_id = await session.scalar(select(Dataset.project_id).where(Dataset.id == row["dataset_id"]))
    assert await images() == 8
    assert (await client.delete(path, headers=auth_headers(2))).status_code == 403
    assert (await client.delete("/api/admin/market/listings/999999")).status_code == 404
    assert await images() == 8
    assert (await client.delete(path)).status_code == 204
    assert (await client.get("/api/admin/market/listings")).json()["listings"] == []
    assert await images() == 0
    async with app.state.session_factory() as session:
        assert await session.get(Project, project_id) is None
    assert (await client.delete(path)).status_code == 404
    # The same folder imports again under its plain name, not a hashed one.
    await start_import(client, app, "[2]_test-catalog")
    assert [item["title"] for item in (await client.get("/api/admin/market/listings")).json()["listings"]] == [row["title"]]
    client.headers.pop("Authorization")
    assert (await client.delete(path)).status_code == 401


async def test_store_catalog_is_admin_only_and_skips_nested_data(client, app, market_admin, auth_headers):
    old = market_admin / "[2]_test-drone"
    picture(old, "frame.jpg")
    label(old, "frame.txt", "0 .5 .5 .2 .2\n")
    await start_import(client, app, old.name)
    drone, = (await client.get("/api/admin/market/listings")).json()["listings"]
    store = market_admin / "[2]_도로·교통" / "[1]_store"
    store.mkdir(parents=True)
    moved = store / "drone_bbox"
    old.rename(moved)
    app.state.settings = app.state.settings.model_copy(update={
        "market_nas_root": str(market_admin), "market_source_root": str(store.parent),
        "market_source_aliases": {moved.relative_to(market_admin).as_posix(): old.name},
    })
    edit = f"/api/admin/market/listings/{drone['id']}"
    assert (await client.patch(edit, json={"title": "드론", "price": 10000, "status": "published"})).status_code == 200
    phone = market_admin / "[5]_사람·행동" / "[1]_store" / "[1]_test-휴대폰매장"
    picture(phone, "one.jpg")
    label(phone, "one.txt", "0 .5 .5 .2 .2\n")
    await start_import(client, app, f"{market_admin.name}/{phone.relative_to(market_admin).as_posix()}")
    mixed = store / "[3]_직접 이미지"
    picture(mixed, "one.PNG")
    picture(mixed / "nested", "two.jpg")
    container = store / "횡단보도_얼굴인식"
    picture(container / "nested", "one.jpg")
    for folder in (phone.parents[1] / "[2]_labeling" / "studio", phone.parents[1] / "[3]_open" / "open",
                   store / ".hidden", store / "@eaDir", market_admin / "임시" / "[1]_store" / "기타"):
        picture(folder, "ignored.jpg")
    (store / "folder-link").symlink_to(phone, target_is_directory=True)
    (container / "image-link.jpg").symlink_to(phone / "one.jpg")
    api = "/api/admin/market/store-catalog"
    response = await client.get(api)
    assert response.status_code == 200, response.text
    assert response.headers["cache-control"] == "private, no-store"
    cards = response.json()["listings"]
    assert len(cards) == 3
    public, = [row for row in cards if row["status"] == "published"]
    assert public["id"] == drone["id"] and public["field"] == store.parent.name
    draft, = [row for row in cards if row["status"] == "draft"]
    assert "휴대폰매장" in draft["title"] and draft["price"] is None and draft["image_count"] == 1
    raw, = [row for row in cards if row["status"] == "unlisted"]
    assert raw["title"] == "직접 이미지" and raw["field"] == store.parent.name
    assert all(row["thumbnail"].startswith("data:image/jpeg;base64,") for row in (raw, draft))
    (mixed / "one.PNG").unlink()
    assert len((await client.get(api)).json()["listings"]) == 2
    for headers in (auth_headers(2), {}):
        async with httpx.AsyncClient(transport=client._transport, base_url="http://test", headers=headers) as visitor:
            assert (await visitor.get(api)).status_code == (403 if headers else 401)
            listings = (await visitor.get("/api/market/listings")).json()["listings"]
            assert [row["id"] for row in listings] == [drone["id"]]
            assert listings[0]["field"] == store.parent.name
            assert (await visitor.get(f"/api/market/listings/{draft['id']}/preview/0")).status_code == 404


async def test_store_catalog_shows_registered_listing_with_class_subfolders(client, app, market_admin):
    store = market_admin / "[1]_산업·안전" / "[1]_store"
    bolt = store / "[2]_test-볼트부품_bbox"
    for name in ("[2]_찍힘", "[1]_정상"):
        picture(bolt / name, "one.jpg")
        label(bolt / name, "one.txt", "0 .5 .5 .2 .2\n")
    app.state.settings = app.state.settings.model_copy(update={
        "market_nas_root": str(market_admin), "market_source_root": str(store.parent)})
    await start_import(client, app, f"{market_admin.name}/{bolt.relative_to(market_admin).as_posix()}")
    picture(store / "container" / "nested", "one.jpg")
    cards = (await client.get("/api/admin/market/store-catalog")).json()["listings"]
    # The draft appears with a class subfolder picture; the unregistered container stays hidden.
    draft, = cards
    assert draft["status"] == "draft" and draft["thumbnail"].startswith("data:image/jpeg;base64,")


async def test_nas_fields_follow_folder_order_and_skip_ambiguous_sources(tmp_path):
    root = tmp_path / "annodock"
    for name in ("[10]_새 분야", "[2]_도로·교통"):
        (root / name / "[1]_store" / "같은 이름").mkdir(parents=True)
    (root / "[5]_빈 분야").mkdir()
    (root / "[1]_링크").symlink_to(root / "[2]_도로·교통", target_is_directory=True)
    (root / "관리용").mkdir()
    for configured in (root, root / "[2]_도로·교통", root / "[2]_도로·교통" / "[1]_store"):
        categories = scan_categories(str(configured))
        assert categories.fields == ["[2]_도로·교통", "[5]_빈 분야", "[10]_새 분야"]
        assert categories.for_source("[7]_같은 이름") is None
