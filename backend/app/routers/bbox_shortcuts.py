"""Account preferences for the dataset annotation editors."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field
from sqlalchemy import Text, cast, select
from sqlalchemy.dialects.postgresql import ARRAY, insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import CurrentUserDep, ensure_personal_workspace
from app.models import BboxShortcuts, Workspace

router = APIRouter(prefix="/api/me", tags=["annotations"])
Session = Annotated[AsyncSession, Depends(get_session)]

# Only overrides are persisted. Unchanged actions still reserve their keys.
BBOX_DEFAULTS = {
    "previous": "ArrowLeft", "next": "ArrowRight", "create": "KeyN", "cycle": "Tab",
}
BBOX_RESERVED = {"Delete", "Backspace", "Ctrl+KeyZ", *(f"Digit{i}" for i in range(10)),
                 *(f"Numpad{i}" for i in range(10))}

Shortcut = Annotated[str, Field(
    max_length=48,
    pattern=(
        r"^(Ctrl\+)?(Alt\+)?(Shift\+)?"
        r"(Key[A-Z]|Digit[0-9]|Arrow(Left|Right|Up|Down)|Backspace|Delete|Tab|Space|Enter|"
        r"Home|End|PageUp|PageDown|Insert|F([1-9]|1[0-9]|2[0-4])|Minus|Equal|Comma|Period|"
        r"Slash|Backslash|Backquote|BracketLeft|BracketRight|Quote|Semicolon|IntlBackslash|"
        r"Numpad([0-9]|Add|Subtract|Multiply|Divide|Decimal|Enter|Equal))$"
    ),
)]


POLYGON_DEFAULTS = {
    **BBOX_DEFAULTS,
    "cancel": "Escape", "backspace": "Backspace",
}
POLYGON_RESERVED = {"Space", "Enter", "Delete", "Ctrl+KeyZ", *(f"Digit{i}" for i in range(10))}
POLYGON_PREFIX = "polygon."


async def _read(user_id: int, session: AsyncSession, defaults: dict[str, str], prefix: str = "") -> dict[str, str]:
    bindings = await session.scalar(
        select(BboxShortcuts.bindings).join(Workspace)
        .where(Workspace.kind == "personal", Workspace.created_by == user_id)
    ) or {}
    return {name: bindings[prefix + name] for name in defaults if prefix + name in bindings}


async def _save(user_id: int, session: AsyncSession, bindings: dict[str, str],
                defaults: dict[str, str], prefix: str = "") -> dict[str, str]:
    if bindings.keys() - defaults.keys() or any(key.endswith("+Tab") for key in bindings.values()):
        raise HTTPException(422, "사용할 수 없는 단축키입니다.")
    assigned = [key for key in (defaults | bindings).values() if key]
    if len(assigned) != len(set(assigned)):
        raise HTTPException(422, "같은 키를 두 번 지정할 수 없습니다.")
    overrides = {name: key for name, key in bindings.items() if key != defaults[name]}
    personal = await ensure_personal_workspace(session, user_id)
    # Replace only this editor's keys atomically, including when resetting to defaults.
    stmt = insert(BboxShortcuts).values(
        personal_workspace_id=personal.id, bindings={prefix + name: key for name, key in overrides.items()}
    )
    owned_keys = cast([prefix + name for name in defaults], ARRAY(Text))
    remaining = BboxShortcuts.bindings.op("-")(owned_keys)
    await session.execute(stmt.on_conflict_do_update(
        index_elements=[BboxShortcuts.personal_workspace_id],
        set_={"bindings": remaining.op("||")(stmt.excluded.bindings)},
    ))
    await session.commit()
    return overrides


@router.get("/bbox-shortcuts")
async def get_shortcuts(current_user: CurrentUserDep, session: Session) -> dict[str, str]:
    keys = await _read(current_user.id, session, BBOX_DEFAULTS)
    # Older bindings may have displaced a key that is now fixed. Restore dependent defaults too.
    reserved = BBOX_RESERVED.copy()
    for name, default in BBOX_DEFAULTS.items():
        if name not in keys:
            reserved.add(default)
    while conflicts := [name for name, key in keys.items() if key in reserved]:
        for name in conflicts:
            del keys[name]
            reserved.add(BBOX_DEFAULTS[name])
    return keys


@router.put("/bbox-shortcuts")
async def put_shortcuts(
    bindings: dict[str, Shortcut], current_user: CurrentUserDep, session: Session,
) -> dict[str, str]:
    if BBOX_RESERVED.intersection(bindings.values()):
        raise HTTPException(422, "이미 사용 중인 단축키입니다.")
    return await _save(current_user.id, session, bindings, BBOX_DEFAULTS)


@router.get("/polygon-shortcuts")
async def get_polygon_shortcuts(current_user: CurrentUserDep, session: Session) -> dict[str, str]:
    return await _read(current_user.id, session, POLYGON_DEFAULTS, POLYGON_PREFIX)


@router.put("/polygon-shortcuts")
async def put_polygon_shortcuts(
    bindings: dict[str, Shortcut], current_user: CurrentUserDep, session: Session,
) -> dict[str, str]:
    if POLYGON_RESERVED.intersection(bindings.values()) or any(
        value == "Backspace" and name != "backspace" for name, value in bindings.items()
    ):
        raise HTTPException(422, "이미 사용 중인 단축키입니다.")
    return await _save(current_user.id, session, bindings, POLYGON_DEFAULTS, POLYGON_PREFIX)
