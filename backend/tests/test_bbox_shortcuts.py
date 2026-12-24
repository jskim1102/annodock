"""Dataset bbox shortcuts belong to the signed-in account across workspaces."""

import pytest

pytestmark = pytest.mark.asyncio
PATH = "/api/me/bbox-shortcuts"


async def test_shortcuts_isolated_by_account_and_reset(client, auth_headers):
    other = auth_headers(2)
    other["X-Workspace-Id"] = "1"
    assert (await client.get(PATH)).json() == {}
    keys = {"previous": "KeyA", "next": "KeyD", "create": "KeyB", "cycle": "KeyF"}
    saved = await client.put(PATH, json=keys, headers={"X-Workspace-Id": "2"})
    assert saved.status_code == 200 and saved.json() == keys
    assert (await client.get(PATH, headers=other)).json() == {}
    assert (await client.put(PATH, headers=other, json={"next": "KeyA"})).status_code == 200
    assert (await client.get(PATH)).json() == keys
    assert (await client.put(PATH, json={})).json() == {}
    assert (await client.get(PATH)).json() == {}
    assert (await client.get(PATH, headers=other)).json() == {"next": "KeyA"}


async def test_bad_bindings_leave_current_settings_untouched(client):
    current = {"previous": "KeyA"}
    assert (await client.put(PATH, json=current)).status_code == 200
    for invalid in (
        {"zoomIn": "Equal"}, {"zoomOut": "Minus"}, {"class1": "KeyQ"},
        {"delete": "KeyX"}, {"backspace": "KeyV"}, {"undo": "KeyU"}, {"next": "Numpad1"},
        {"previous": "KeyX", "next": "KeyX"}, {"next": "Digit1"},
        {"next": "Tab"}, {"undo": "Shift+Tab"}, {"next": "Ctrl+Tab"}, {"create": "Escape"},
        {"next": "Ctrl"}, {"next": "<script>"}, {"class10": "KeyB"},
        {"user_id": "KeyA"}, {"previous": None},
    ):
        assert (await client.put(PATH, json=invalid)).status_code == 422
    assert (await client.get(PATH)).json() == current


async def test_shortcuts_require_authentication(client):
    for method in ("GET", "PUT"):
        response = await client.request(method, PATH, headers={"Authorization": ""})
        assert response.status_code == 401

async def test_polygon_shortcuts_are_separate_by_account_and_editor(client, auth_headers):
    path = "/api/me/polygon-shortcuts"
    keys = {"previous": "KeyA", "next": "KeyD", "create": "KeyP",
            "cancel": "KeyQ", "backspace": "KeyX", "cycle": "KeyF"}
    assert (await client.get(path)).json() == {}
    assert (await client.put(PATH, json={"create": "KeyB"})).status_code == 200
    assert (await client.put(path, json=keys)).json() == keys
    assert (await client.get(PATH)).json() == {"create": "KeyB"}
    assert (await client.get(path, headers=auth_headers(2))).json() == {}
    assert (await client.put(PATH, json={})).json() == {}
    assert (await client.get(path)).json() == keys
    for invalid in ({"cycle": "KeyN"}, {"create": "Tab"}, {"cancel": "KeyN"}, {"create": "Space"},
                    {"next": "Enter"}, {"previous": "Ctrl+KeyZ"}, {"backspace": "Delete"}):
        assert (await client.put(path, json=invalid)).status_code == 422
    assert (await client.get(path)).json() == keys
    assert (await client.put(path, json={})).json() == {}
    assert (await client.get(path)).json() == {}
