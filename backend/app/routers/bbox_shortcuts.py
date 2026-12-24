"""Account preferences for the dataset bounding-box editor."""

from typing import Annotated

from fastapi import APIRouter, Depends, HTTPException
from pydantic import Field
from sqlalchemy import select
from sqlalchemy.dialects.postgresql import insert
from sqlalchemy.ext.asyncio import AsyncSession

from app.db import get_session
from app.deps import CurrentUserDep, ensure_personal_workspace
from app.models import BboxShortcuts, Workspace

router = APIRouter(prefix="/api/me", tags=["annotations"])
Session = Annotated[AsyncSession, Depends(get_session)]

# Only overrides are persisted. Unchanged actions still reserve their keys.
DEFAULTS = {
    "previous": "ArrowLeft", "next": "ArrowRight", "create": "KeyN", "cycle": "Tab",
    "delete": "Delete", "backspace": "Backspace", "undo": "Ctrl+KeyZ",
    "zoomIn": "", "zoomOut": "",
    **{f"class{i}": f"Digit{i}" for i in range(10)},
}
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


@router.get("/bbox-shortcuts")
async def get_shortcuts(current_user: CurrentUserDep, session: Session) -> dict[str, str]:
    # The selected team and X-Workspace-Id must never choose the preference owner.
    bindings = await session.scalar(
        select(BboxShortcuts.bindings).join(Workspace)
        .where(Workspace.kind == "personal", Workspace.created_by == current_user.id)
    )
    return bindings or {}


@router.put("/bbox-shortcuts")
async def put_shortcuts(
    bindings: dict[str, Shortcut], current_user: CurrentUserDep, session: Session,
) -> dict[str, str]:
    if bindings.keys() - DEFAULTS.keys() or any(key.endswith("+Tab") for key in bindings.values()):
        raise HTTPException(422, "사용할 수 없는 단축키입니다.")
    assigned = [key for key in (DEFAULTS | bindings).values() if key]
    if len(assigned) != len(set(assigned)):
        raise HTTPException(422, "같은 키를 두 번 지정할 수 없습니다.")
    overrides = {name: key for name, key in bindings.items() if key != DEFAULTS[name]}
    personal = await ensure_personal_workspace(session, current_user.id)
    await session.execute(
        insert(BboxShortcuts).values(personal_workspace_id=personal.id, bindings=overrides)
        .on_conflict_do_update(index_elements=[BboxShortcuts.personal_workspace_id], set_={"bindings": overrides})
    )
    await session.commit()
    return overrides
