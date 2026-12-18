"""Training runs that leave with a project, and the active ones that block its deletion."""

from __future__ import annotations

from sqlalchemy import or_, select
from sqlalchemy.ext.asyncio import AsyncSession

from app.models import Dataset, Project, TrainingRun


async def lock_project_runs(
    session: AsyncSession, project: Project, datasets: list[Dataset],
) -> tuple[list[TrainingRun], list[tuple[TrainingRun, Dataset]]]:
    """Separate runs owned by the departing project from runs blocking its deletion."""
    if not datasets:
        return [], []
    dataset_ids = select(Dataset.id).where(Dataset.project_id == project.id)
    # At most one run is active. Check its dataset IDs even if a project merge changed ownership.
    active_states = ("running", "canceling")
    rows = await session.scalars(select(TrainingRun).where(
        TrainingRun.workspace_id == project.workspace_id,
        or_(TrainingRun.dataset_id.in_(dataset_ids), TrainingRun.state.in_(active_states)),
    ).order_by(TrainingRun.id).with_for_update())
    owned, busy = [], []
    for run in rows:
        if run.state in active_states:
            inputs = {key for ids in (run.project_datasets or {}).values() for key in ids}
            busy.extend((run, row) for row in datasets if row.id == run.dataset_id or row.id in inputs)
        elif len(run.project_datasets or {}) > 1:
            # Keep the snapshot and its storage in the original workspace.
            run.dataset_id = None
        else:
            owned.append(run)
    return owned, busy
