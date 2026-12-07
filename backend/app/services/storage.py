"""Filesystem operations constrained to the configured storage root."""

from __future__ import annotations

import asyncio
import json
import logging
import os
import shutil
from collections.abc import Iterable
from dataclasses import dataclass
from pathlib import Path
from uuid import uuid4

from sqlalchemy import text
from sqlalchemy.ext.asyncio import AsyncSession, async_sessionmaker

from app.db import is_invalid_parameter


logger = logging.getLogger(__name__)


class StorageBoundaryError(ValueError):
    """Raised when persisted paths point outside the configured storage root."""


def storage_root(path: Path) -> Path:
    root = path.expanduser().resolve()
    root.mkdir(parents=True, exist_ok=True)
    return root


def dataset_storage_path(root: Path, dataset_id: int) -> Path:
    return storage_root(root) / "datasets" / str(dataset_id)


def create_dataset_storage(root: Path, dataset_id: int) -> Path:
    target = dataset_storage_path(root, dataset_id)
    target.mkdir(parents=True, exist_ok=False)
    return target


def contained_storage_path(root: Path, candidate: str | Path) -> Path:
    resolved_root = storage_root(root)
    raw_candidate = Path(candidate).expanduser()
    if not str(candidate) or "\x00" in str(candidate):
        raise StorageBoundaryError("저장 경로가 비어 있거나 올바르지 않습니다.")
    resolved_candidate = (
        raw_candidate.resolve()
        if raw_candidate.is_absolute()
        else (resolved_root / raw_candidate).resolve()
    )
    if (
        resolved_candidate == resolved_root
        or resolved_root not in resolved_candidate.parents
    ):
        raise StorageBoundaryError("저장 경로는 지정된 저장 폴더(STORAGE_DIR) 안에 있어야 합니다.")
    return resolved_candidate


def storage_relative_path(root: Path, candidate: str | Path) -> str:
    """Return a root-contained runtime path in its persisted POSIX form."""
    resolved_root = storage_root(root)
    resolved_candidate = contained_storage_path(resolved_root, candidate)
    return resolved_candidate.relative_to(resolved_root).as_posix()


@dataclass(frozen=True)
class StagedDeletion:
    original: Path
    quarantine: Path
    payload: Path


def _remove_empty_quarantine(quarantine: Path) -> None:
    try:
        if quarantine.name.startswith("tx-"):
            (quarantine / "files").rmdir()
            (quarantine / "paths.json").unlink()
        quarantine.rmdir()
    except FileNotFoundError:
        return
    except OSError:
        # A request-scoped quarantine remains while sibling payloads exist.
        return


# Scopes the periodic pass leaves alone: this process staged them (its request
# settles them) or already reported them as unrecoverable.
# shortcut: per-process, so a second uvicorn worker would race these requests; record the owner in the journal before adding workers.
_SETTLED_HERE: set[str] = set()


def _sync_directory(path: Path) -> None:
    fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def stage_deletions(
    root: Path,
    stored_paths: Iterable[str | Path],
    xid: str | None = None,  # "<xid>-<cluster id>" of the deleting transaction
) -> list[StagedDeletion | None]:
    """Move all existing paths into one fresh request-scoped quarantine."""

    targets = [contained_storage_path(root, path) for path in stored_paths]
    if len(set(targets)) != len(targets):
        raise ValueError("duplicate deletion target")
    existing = [(index, target) for index, target in enumerate(targets) if target.exists()]
    if not existing:
        return [None] * len(targets)

    quarantine_root = storage_root(root) / ".delete-pending"
    quarantine_root.mkdir(parents=True, exist_ok=True)
    prefix = f"tx-{xid}" if xid is not None else "temp"
    quarantine = quarantine_root / f"{prefix}-{uuid4().hex}"
    if xid is not None:
        # Before mkdir: the periodic pass must never see this live scope unregistered.
        _SETTLED_HERE.add(quarantine.name)
    quarantine.mkdir()
    result: list[StagedDeletion | None] = [None] * len(targets)
    staged: list[StagedDeletion | None] = []
    if xid is not None:
        (quarantine / "files").mkdir()
        with (quarantine / "paths.json").open("x") as journal:
            json.dump([str(target.relative_to(quarantine_root.parent)) for target in targets], journal)
            journal.flush()
            os.fsync(journal.fileno())
        for directory in (quarantine, quarantine_root, quarantine_root.parent):
            _sync_directory(directory)
    try:
        for index, target in existing:
            if xid is None:
                payload = quarantine / f"{index:06d}-{target.name}-{uuid4().hex}"
            else:
                payload = quarantine / "files" / str(index)
            os.replace(target, payload)
            item = StagedDeletion(
                original=target,
                quarantine=quarantine,
                payload=payload,
            )
            result[index] = item
            staged.append(item)
        if xid is not None:
            # Persist both sides of each rename before the caller can commit.
            _sync_directory(quarantine / "files")
            for parent in {target.parent for _, target in existing}:
                _sync_directory(parent)
    except BaseException:
        restore_staged_deletions(reversed(staged))
        _remove_empty_quarantine(quarantine)
        raise
    return result


def stage_dataset_deletion(
    root: Path,
    stored_path: str | Path,
) -> StagedDeletion | None:
    return stage_deletions(root, [stored_path])[0]


async def stage_deletions_async(
    root: Path,
    stored_paths: Iterable[str | Path],
    session: AsyncSession | None = None,
) -> list[StagedDeletion | None]:
    """Stage a request scope without losing moved paths to task cancellation."""

    paths = tuple(stored_paths)
    # An xid only identifies a transaction inside the cluster that issued it.
    xid = None if session is None else await session.scalar(text(
        "SELECT pg_current_xact_id()::text || '-' || system_identifier FROM pg_control_system()"
    ))
    task = asyncio.create_task(asyncio.to_thread(stage_deletions, root, paths, xid))
    try:
        return await asyncio.shield(task)
    except asyncio.CancelledError:
        # A task can receive another cancellation while it waits for the
        # staging thread.  Do not let that second delivery discard the only
        # handle capable of restoring paths which the thread already moved.
        current = asyncio.current_task()
        while not task.done():
            if current is not None:
                while current.cancelling():
                    current.uncancel()
            try:
                await asyncio.shield(task)
            except asyncio.CancelledError:
                continue
        if not task.cancelled():
            try:
                staged = task.result()
            except BaseException:
                pass
            else:
                restore_staged_deletions(reversed(staged))
        raise


async def stage_dataset_deletion_async(
    root: Path,
    stored_path: str | Path,
) -> StagedDeletion | None:
    """Cancellation-safe async wrapper for a single deletion target."""

    return (await stage_deletions_async(root, [stored_path]))[0]


def restore_staged_deletion(staged: StagedDeletion | None) -> bool:
    if staged is None:
        return True
    if not staged.quarantine.exists() or not staged.payload.exists():
        logger.error(
            "cannot restore staged deletion because quarantine is missing: "
            "original=%s quarantine=%s payload=%s",
            staged.original,
            staged.quarantine,
            staged.payload,
        )
        return False
    staged.original.parent.mkdir(parents=True, exist_ok=True)
    os.replace(staged.payload, staged.original)
    if staged.quarantine.name.startswith("tx-"):
        _sync_directory(staged.original.parent)
    _remove_empty_quarantine(staged.quarantine)
    return True


def restore_staged_deletions(
    staged_deletions: Iterable[StagedDeletion | None],
) -> bool:
    restored = True
    for staged in staged_deletions:
        restored = restore_staged_deletion(staged) and restored
    return restored


def finalize_staged_deletion(staged: StagedDeletion | None) -> None:
    if staged is None:
        return
    if staged.payload.is_symlink() or staged.payload.is_file():
        staged.payload.unlink(missing_ok=True)
    elif staged.payload.is_dir():
        shutil.rmtree(staged.payload)
    _remove_empty_quarantine(staged.quarantine)


def finalize_staged_deletions(
    staged_deletions: Iterable[StagedDeletion | None],
) -> None:
    for staged in staged_deletions:
        finalize_staged_deletion(staged)


def _reconcile_scope(root: Path, scope: Path, status: str) -> None:
    if status == "committed":
        shutil.rmtree(scope)
        return
    files = scope / "files"
    if files.is_dir() and any(files.iterdir()):
        paths = json.loads((scope / "paths.json").read_text())
        for payload in files.iterdir():
            original = contained_storage_path(root, paths[int(payload.name)])
            if original.exists() or original.is_symlink():
                raise FileExistsError(f"Cannot restore over existing path {original}")
            original.parent.mkdir(parents=True, exist_ok=True)
            os.rename(payload, original)
            _sync_directory(original.parent)
    shutil.rmtree(scope)


async def recover_dataset_deletions(
    root: Path, session_factory: async_sessionmaker[AsyncSession], *, periodic: bool = False,
) -> None:
    """Only the transaction that moved these paths can authorize their removal."""
    pending = root / ".delete-pending"
    if not pending.is_dir() or pending.is_symlink():
        return
    for scope in pending.glob("tx-*-*-*"):
        if scope.is_symlink() or not scope.is_dir() or (periodic and scope.name in _SETTLED_HERE):
            continue
        _, xid, cluster, _ = scope.name.split("-", 3)
        if not (xid.isdecimal() and cluster.isdecimal()):
            continue
        try:
            async with session_factory() as session:
                # No row when another cluster wrote the journal: its xid means nothing here.
                status = await session.scalar(text(
                    "SELECT pg_xact_status(CAST(:xid AS xid8)) FROM pg_control_system()"
                    " WHERE system_identifier = :cluster"
                ), {"xid": int(xid), "cluster": int(cluster)})
        except Exception as error:
            # PostgreSQL rejects an xid from its own future: the database was rewound
            # (restored) past this delete. Never block startup on it; an outage is retried.
            if not is_invalid_parameter(error):
                raise
            # Rename it out of reach: once the counter passes this xid again, the status
            # would be that of an unrelated transaction.
            logger.error("Transaction %s is in this cluster's future; holding %s", xid, scope)
            os.rename(scope, scope.with_name(f"held-{scope.name}"))
            continue
        if status is None:
            logger.error("PostgreSQL does not know transaction %s; preserving %s", xid, scope)
            _SETTLED_HERE.add(scope.name)
        if status in ("aborted", "committed"):
            try:
                await asyncio.to_thread(_reconcile_scope, root, scope, status)
            except FileNotFoundError:
                if scope.exists():
                    logger.exception("Incomplete deletion journal %s", scope)
                    _SETTLED_HERE.add(scope.name)
            except (OSError, ValueError, IndexError):
                logger.exception("Cannot reconcile deletion journal %s", scope)
                _SETTLED_HERE.add(scope.name)
