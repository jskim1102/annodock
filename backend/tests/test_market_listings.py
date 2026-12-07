import httpx
import pytest
from sqlalchemy import select

from app.models import Image, MarketListing
from tests.test_market_import import market_admin, picture, label, start_import

pytestmark = pytest.mark.asyncio


async def catalog(client, app, root):
    folder = root / "test-catalog"
    for n in range(8):
        picture(folder, f"frame{n}.jpg")
        label(folder, f"frame{n}.txt", "0 .5 .5 .4 .4\n")
    label(folder, "classes.txt", "fire\n")
    await start_import(client, app, folder.name)
    response = await client.get("/api/admin/market/listings")
    assert response.status_code == 200, response.text
    return response.json()["listings"][0]


async def test_publish_preview_boundary_and_private_dataset(client, app, market_admin, auth_headers):
    row = await catalog(client, app, market_admin)
    listing_id = row["id"]
    public = "/api/market/listings"
    assert row["status"] == "draft" and row["seller_name"] == "AnnoDock"
    assert (await client.get(public, headers=auth_headers(2))).json() == {"listings": []}
    assert (await client.get(f"{public}/{listing_id}/preview/0")).status_code == 404
    edit = f"/api/admin/market/listings/{listing_id}"
    assert (await client.patch(edit, json={"status": "published"})).status_code == 422
    assert (await client.patch(edit, json={"title": " 화재 ", "field": "건설·안전", "price": 0,
                                          "description": "fire data", "status": "published"})).status_code == 200
    rows = (await client.get(public, headers=auth_headers(2))).json()["listings"]
    assert len(rows) == 1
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
    assert (await client.get(public)).json() == {"listings": []}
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
