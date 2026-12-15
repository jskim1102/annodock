"""Resumable chunk storage and upload-session state transitions."""

from __future__ import annotations

import asyncio
import filecmp
import hashlib
import math
import os
import shutil
from collections.abc import AsyncIterable, Iterable, Sequence
from dataclasses import dataclass
from pathlib import Path
from typing import BinaryIO
from uuid import UUID, uuid4

from fastapi import HTTPException
from sqlalchemy import Integer, any_, bindparam, func, select, update
from sqlalchemy.dialects.postgresql import ARRAY
from sqlalchemy.ext.asyncio import AsyncSession
from sqlalchemy.orm import load_only

from app.config import Settings
from app.models import Dataset, UploadBatch, UploadJob, UploadSession
from app.services.storage import (
    StorageBoundaryError,
    commit_deletions,
    finish_file_write,
    stage_dataset_deletion_async,
    storage_root,
)


EXPIRED_UPLOAD_MESSAGE = "이전 업로드 기록이 만료되었습니다. 새로 시작합니다."


def upload_directory(settings: Settings, upload_id: int) -> Path:
    return storage_root(settings.storage_dir) / "uploads" / str(upload_id)


def existing_upload_directories(
    storage_dir: Path,
    upload_ids: Iterable[int],
) -> list[Path]:
    """Resolve only upload directories which actually remain on disk.

    Completed large uploads can retain hundreds of thousands of session rows
    after their temporary directories have been reclaimed.  Scanning the
    uploads root once keeps deletion proportional to the paths that still
    exist instead of issuing one filesystem lookup per historical row.
    """

    target_names = {str(upload_id) for upload_id in upload_ids}
    if not target_names:
        return []
    upload_root = storage_root(storage_dir) / "uploads"
    if not upload_root.exists():
        return []
    if upload_root.is_symlink() or not upload_root.is_dir():
        raise StorageBoundaryError("uploads must be a real directory")
    targets = [entry for entry in upload_root.iterdir() if entry.name in target_names]
    if any(entry.is_symlink() for entry in targets):
        raise StorageBoundaryError("upload session directories cannot be symlinks")
    return sorted(targets, key=lambda entry: int(entry.name))


def assembled_upload_path(settings: Settings, upload_id: int) -> Path:
    return upload_directory(settings, upload_id) / "source"


def polygon_sample_path(settings: Settings, upload_id: int) -> Path:
    """Preview shown with the polygon-to-box question; removed with the upload directory."""

    return upload_directory(settings, upload_id) / "polygon-sample.jpg"


def upload_file_key(filename: str) -> str:
    """Return the stable identity used for idempotent manifest session pages."""

    return hashlib.sha256(filename.encode("utf-8")).hexdigest()


@dataclass(frozen=True, slots=True)
class UploadSource:
    id: int
    filename: str
    kind: str
    size: int
    chunk_size: int


def expected_chunk_count(upload: UploadSession | UploadSource) -> int:
    if upload.size == 0:
        return 0
    return math.ceil(upload.size / upload.chunk_size)


def expected_chunk_size(upload: UploadSession, chunk_number: int) -> int:
    count = expected_chunk_count(upload)
    if chunk_number < 0 or chunk_number >= count:
        raise HTTPException(status_code=416, detail="청크 번호가 범위를 벗어났습니다.")
    if chunk_number == count - 1:
        return upload.size - chunk_number * upload.chunk_size
    return upload.chunk_size


def upload_ids_match(upload_ids: Sequence[int]):
    """Match UploadSession.id against ids as ONE array bind parameter.

    asyncpg rejects statements with more than 32767 parameters, so
    ``id.in_(ids)`` breaks for large batches; ``id = ANY($1::int[])``
    stays a single parameter at any batch size.
    """
    return UploadSession.id == any_(
        bindparam(None, value=list(upload_ids), type_=ARRAY(Integer))
    )


async def locked_upload(
    session: AsyncSession,
    upload_id: int,
) -> UploadSession:
    upload = await session.scalar(
        select(UploadSession)
        .where(UploadSession.id == upload_id)
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if upload is None:
        raise HTTPException(status_code=404, detail="업로드 세션을 찾을 수 없습니다.")
    return upload


async def locked_uploads(
    session: AsyncSession,
    upload_ids: list[int],
) -> list[UploadSession]:
    uploads = (
        await session.scalars(
            select(UploadSession)
            .where(upload_ids_match(upload_ids))
            .order_by(UploadSession.id)
            .with_for_update()
        )
    ).all()
    if len(uploads) != len(upload_ids):
        raise HTTPException(status_code=404, detail="업로드 세션을 찾을 수 없습니다.")
    return list(uploads)


def require_open(upload: UploadSession) -> None:
    if upload.state == "aborted":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "upload_session_aborted",
                "message": EXPIRED_UPLOAD_MESSAGE,
            },
        )
    if upload.state != "open":
        raise HTTPException(status_code=409, detail="이미 완료된 업로드입니다.")


async def abort_upload(
    session: AsyncSession,
    settings: Settings,
    upload_id: int,
) -> None:
    """Abort one unconsumed upload and atomically quarantine its files."""
    upload = await locked_upload(session, upload_id)
    if upload.state not in {"open", "aborted"}:
        raise HTTPException(
            status_code=409,
            detail="이미 처리 중이거나 완료된 업로드는 중단할 수 없습니다.",
        )
    staged = await stage_dataset_deletion_async(
        settings.storage_dir, upload_directory(settings, upload_id), session,
    )
    async with commit_deletions(session, [staged]):
        if upload.state == "open":
            upload.state = "aborted"


def _publish_chunk(temporary: Path, target: Path) -> None:
    if target.exists():
        if filecmp.cmp(target, temporary, shallow=False):
            temporary.unlink(missing_ok=True)
            return
        raise HTTPException(
            status_code=409,
            detail="같은 번호의 청크 내용이 기존 전송과 다릅니다.",
        )
    os.replace(temporary, target)


def _refresh_upload_activity(path: Path) -> None:
    try:
        os.utime(path, None)
    except FileNotFoundError:
        # Abort/GC may have quarantined the directory.  The final row-state
        # validation below turns that race into the canonical 409 response.
        pass


@dataclass(frozen=True, slots=True)
class ChunkFileUpload:
    upload_id: int
    chunk_number: int
    declared_size: int
    source: BinaryIO
    sha256: str | None = None


@dataclass(frozen=True, slots=True)
class _StagedChunk:
    upload: ChunkFileUpload
    temporary: Path
    target: Path


def _stage_chunk_files(chunks: Sequence[_StagedChunk]) -> list[int]:
    rejected = []
    for index, chunk in enumerate(chunks):
        digest = hashlib.sha256() if chunk.upload.sha256 else None
        chunk.upload.source.seek(0)
        received_size = 0
        with chunk.temporary.open("xb") as output:
            while content := chunk.upload.source.read(1024 * 1024):
                received_size += len(content)
                if received_size > chunk.upload.declared_size:
                    raise HTTPException(
                        status_code=413,
                        detail="청크 본문이 허용 크기를 초과했습니다.",
                    )
                if digest is not None:
                    digest.update(content)
                output.write(content)
        if digest is not None and digest.hexdigest() != chunk.upload.sha256:
            rejected.append(index)
        if received_size != chunk.upload.declared_size:
            raise HTTPException(
                status_code=422,
                detail=(
                    "청크 크기가 올바르지 않습니다. "
                    f"필요 {chunk.upload.declared_size}바이트"
                ),
            )
    return rejected


def _publish_chunk_files(chunks: Sequence[_StagedChunk]) -> None:
    # Detect semantic conflicts across the full request before publishing the
    # first new file. A later filesystem failure can still leave an immutable
    # target behind; replay compares it byte-for-byte and converges safely.
    for chunk in chunks:
        if chunk.target.exists() and not filecmp.cmp(
            chunk.target,
            chunk.temporary,
            shallow=False,
        ):
            raise HTTPException(
                status_code=409,
                detail="같은 번호의 청크 내용이 기존 전송과 다릅니다.",
            )
    for chunk in chunks:
        _publish_chunk(chunk.temporary, chunk.target)


def _create_chunk_directories(directories: Sequence[Path]) -> None:
    for directory in directories:
        directory.mkdir(parents=True, exist_ok=True)


def _remove_staged_chunks(chunks: Sequence[_StagedChunk]) -> None:
    for chunk in chunks:
        chunk.temporary.unlink(missing_ok=True)


async def _touch_batches(session: AsyncSession, uploads: Sequence[UploadSession]) -> None:
    # Writers already hold session locks. Don't wait on a batch lock held by
    # sealing / GC in the opposite order. Disk mtimes also protect live drafts.
    ids = {u.upload_batch_id for u in uploads if u.upload_batch_id is not None}
    if ids:
        unlocked = select(UploadBatch.id).where(UploadBatch.id.in_(ids)).with_for_update(skip_locked=True)
        await session.execute(update(UploadBatch).where(UploadBatch.id.in_(unlocked))
                              .values(updated_at=func.now()).execution_options(synchronize_session=False))


async def store_chunk_files(
    session: AsyncSession,
    settings: Settings,
    dataset_id: int,
    chunks: Sequence[ChunkFileUpload],
) -> None:
    """Store a bounded group of chunks with one row-lock/commit cycle."""

    if not chunks or len(chunks) != len(
        {(chunk.upload_id, chunk.chunk_number) for chunk in chunks}
    ):
        raise HTTPException(
            status_code=422,
            detail="청크 배치가 비어 있거나 중복되었습니다.",
        )
    upload_ids = sorted({chunk.upload_id for chunk in chunks})
    uploads = await locked_uploads(session, upload_ids)
    uploads_by_id = {upload.id: upload for upload in uploads}
    for chunk in chunks:
        upload = uploads_by_id[chunk.upload_id]
        if upload.dataset_id != dataset_id:
            raise HTTPException(
                status_code=409,
                detail="서로 다른 데이터셋의 청크는 한 배치로 묶을 수 없습니다.",
            )
        require_open(upload)
        if expected_chunk_size(upload, chunk.chunk_number) != chunk.declared_size:
            raise HTTPException(
                status_code=409,
                detail="업로드 세션의 청크 크기가 변경되었습니다.",
            )

    directories = {
        upload_id: upload_directory(settings, upload_id) / "chunks"
        for upload_id in upload_ids
    }
    await finish_file_write(asyncio.to_thread(_create_chunk_directories, list(directories.values())))
    staged = [
        _StagedChunk(
            upload=chunk,
            temporary=(
                directories[chunk.upload_id]
                / f".{chunk.chunk_number}.{uuid4().hex}.tmp"
            ),
            target=directories[chunk.upload_id] / f"{chunk.chunk_number}.part",
        )
        for chunk in chunks
    ]
    try:
        rejected = await finish_file_write(asyncio.to_thread(_stage_chunk_files, staged))
        accepted = [item for i, item in enumerate(staged) if i not in rejected]
        await finish_file_write(asyncio.to_thread(_publish_chunk_files, accepted))
        received_by_upload = {
            upload.id: set(upload.received_chunks)
            for upload in uploads
        }
        for item in accepted:
            chunk = item.upload
            received_by_upload[chunk.upload_id].add(chunk.chunk_number)
            if chunk.sha256:
                row = uploads_by_id[chunk.upload_id]
                row.chunk_sha256 = {**(row.chunk_sha256 or {}), str(chunk.chunk_number): chunk.sha256}
        for upload in uploads:
            upload.received_chunks = sorted(received_by_upload[upload.id])
        if accepted:
            await _touch_batches(session, uploads)
        # Targets are immutable checkpoints. If this commit is interrupted, a
        # replay accepts their identical bytes and restores the row state.
        await session.commit()
        if rejected:
            raise HTTPException(422, detail={
                "code": "chunk_checksum_mismatch",
                "message": "일부 파일의 체크섬이 일치하지 않습니다. 원본을 다시 확인해 주세요.",
                "rejected_indexes": rejected,
            })
    finally:
        await finish_file_write(asyncio.to_thread(_remove_staged_chunks, staged))


async def inspect_chunk(
    session: AsyncSession,
    upload_id: int,
    chunk_number: int,
) -> int:
    upload = await session.get(UploadSession, upload_id)
    if upload is None:
        raise HTTPException(status_code=404, detail="업로드 세션을 찾을 수 없습니다.")
    require_open(upload)
    return expected_chunk_size(upload, chunk_number)


async def store_chunk_stream(
    session: AsyncSession,
    settings: Settings,
    upload_id: int,
    chunk_number: int,
    stream: AsyncIterable[bytes],
    expected_size: int,
    expected_sha256: str | None = None,
) -> None:
    # Validate under the row lock, then leave a filesystem activity marker and
    # release the transaction before waiting on the request body.  The sweeper
    # uses the marker mtime to distinguish an active transfer from a stale one.
    upload = await locked_upload(session, upload_id)
    require_open(upload)
    if expected_chunk_size(upload, chunk_number) != expected_size:
        raise HTTPException(
            status_code=409,
            detail="업로드 세션의 청크 크기가 변경되었습니다.",
        )
    chunk_directory = upload_directory(settings, upload_id) / "chunks"
    chunk_directory.mkdir(parents=True, exist_ok=True)
    target = chunk_directory / f"{chunk_number}.part"
    temporary = chunk_directory / f".{chunk_number}.{uuid4().hex}.tmp"
    output = await asyncio.to_thread(temporary.open, "xb")
    received_size = 0
    digest = hashlib.sha256() if expected_sha256 else None
    try:
        await session.commit()
        async for content in stream:
            if not content:
                continue
            if received_size + len(content) > expected_size:
                raise HTTPException(
                    status_code=413,
                    detail="청크 본문이 허용 크기를 초과했습니다.",
                )
            if digest is not None:
                digest.update(content)
            await finish_file_write(asyncio.to_thread(output.write, content))
            received_size += len(content)
            await asyncio.to_thread(_refresh_upload_activity, temporary)
        if not output.closed:
            await asyncio.to_thread(output.close)
        if received_size != expected_size:
            raise HTTPException(
                status_code=422,
                detail=(
                    "청크 크기가 올바르지 않습니다. "
                    f"필요 {expected_size}바이트"
                ),
            )
        if digest is not None and digest.hexdigest() != expected_sha256:
            raise HTTPException(422, detail={
                "code": "chunk_checksum_mismatch", "message": "파일의 체크섬이 일치하지 않습니다.",
            })
        upload = await locked_upload(session, upload_id)
        require_open(upload)
        if expected_chunk_size(upload, chunk_number) != expected_size:
            raise HTTPException(
                status_code=409,
                detail="업로드 세션의 청크 크기가 변경되었습니다.",
            )
        await finish_file_write(asyncio.to_thread(_publish_chunk, temporary, target))
        upload.received_chunks = sorted(
            {*upload.received_chunks, chunk_number}
        )
        if expected_sha256:
            upload.chunk_sha256 = {**(upload.chunk_sha256 or {}), str(chunk_number): expected_sha256}
        await _touch_batches(session, [upload])
        await session.commit()
    finally:
        if not output.closed:
            await asyncio.to_thread(output.close)
        temporary.unlink(missing_ok=True)


def _assemble_chunks(
    settings: Settings,
    upload: UploadSession | UploadSource,
) -> Path:
    directory = upload_directory(settings, upload.id)
    # Session rows are the durable checkpoint and are intentionally committed
    # before directory publication. A crash in that narrow window is repaired
    # here, including zero-byte files that never send a chunk request.
    directory.mkdir(parents=True, exist_ok=True)
    target = directory / "source"
    chunk_directory = directory / "chunks"
    if target.exists():
        if target.stat().st_size != upload.size:
            raise HTTPException(status_code=409, detail="조립된 파일 크기가 다릅니다.")
        # A worker can stop after publishing the source but before reclaiming
        # its chunks. The immutable source is the checkpoint in that case.
        if chunk_directory.exists():
            shutil.rmtree(chunk_directory)
        return target

    chunk_count = expected_chunk_count(upload)
    if chunk_count == 1:
        chunk_path = chunk_directory / "0.part"
        if chunk_path.stat().st_size != upload.size:
            raise HTTPException(status_code=409, detail="조립된 파일 크기가 다릅니다.")
        os.replace(chunk_path, target)
        chunk_directory.rmdir()
        return target

    temporary = directory / f".source.{uuid4().hex}.tmp"
    try:
        with temporary.open("wb") as output:
            for chunk_number in range(chunk_count):
                chunk_path = chunk_directory / f"{chunk_number}.part"
                with chunk_path.open("rb") as source:
                    shutil.copyfileobj(source, output, length=1024 * 1024)
        if temporary.stat().st_size != upload.size:
            raise HTTPException(status_code=409, detail="조립된 파일 크기가 다릅니다.")
        os.replace(temporary, target)
    finally:
        temporary.unlink(missing_ok=True)
    if chunk_directory.exists():
        shutil.rmtree(chunk_directory)
    return target


async def assemble_uploads(
    settings: Settings,
    uploads: Sequence[UploadSource | UploadSession],
) -> None:
    """Publish a batch of immutable sources in one executor submission."""

    def assemble_batch() -> None:
        for upload in uploads:
            _assemble_chunks(settings, upload)

    await asyncio.to_thread(assemble_batch)


async def complete_upload(
    session: AsyncSession,
    upload_id: int,
) -> UploadJob:
    upload = await session.get(UploadSession, upload_id)
    if upload is None:
        raise HTTPException(status_code=404, detail="업로드 세션을 찾을 수 없습니다.")
    return await complete_upload_batch(
        session,
        upload.dataset_id,
        [upload_id],
    )


async def complete_upload_batch(
    session: AsyncSession,
    dataset_id: int,
    upload_ids: list[int],
) -> UploadJob:
    if not upload_ids or len(upload_ids) != len(set(upload_ids)):
        raise HTTPException(
            status_code=422,
            detail="업로드 세션 목록이 비어 있거나 중복되었습니다.",
        )
    uploads = await locked_uploads(session, upload_ids)
    if any(upload.upload_batch_id is not None for upload in uploads):
        raise HTTPException(status_code=409, detail="매니페스트에 속한 파일은 배치 전체를 완료해야 합니다.")
    completed_states = {upload.state for upload in uploads}
    if completed_states == {"complete"}:
        jobs = list(
            (
                await session.scalars(
                    select(UploadJob)
                    .where(UploadJob.dataset_id == dataset_id)
                    .order_by(UploadJob.id.desc())
                )
            ).all()
        )
        requested = set(upload_ids)
        for existing in jobs:
            persisted = list(existing.upload_ids or [])
            if len(persisted) == len(requested) and set(persisted) == requested:
                return existing
        raise HTTPException(
            status_code=409,
            detail="완료된 업로드 세션에 대응하는 작업을 찾을 수 없습니다.",
        )
    if "complete" in completed_states:
        raise HTTPException(
            status_code=409,
            detail="일부만 완료된 업로드 세션 목록은 다시 완료할 수 없습니다.",
        )

    for upload in uploads:
        if upload.dataset_id != dataset_id:
            raise HTTPException(
                status_code=409,
                detail="서로 다른 데이터셋의 업로드는 한 배치로 묶을 수 없습니다.",
            )
        _validate_complete_upload(upload)

    kind = "zip" if any(upload.kind == "zip" for upload in uploads) else uploads[0].kind
    for upload in uploads:
        upload.state = "complete"
    return await _queue_upload_job(session, dataset_id, [upload.id for upload in uploads], kind)


def _validate_complete_upload(upload: UploadSession) -> None:
    require_open(upload)
    received = set(upload.received_chunks)
    missing = [index for index in range(expected_chunk_count(upload)) if index not in received]
    if missing:
        raise HTTPException(
            status_code=409,
            detail={
                "message": "누락된 청크가 있습니다.",
                "upload_id": upload.id,
                "missing": missing,
            },
        )


async def manifest_totals(session: AsyncSession, batch_id: UUID) -> tuple[int, int]:
    count, size = (await session.execute(
        select(func.count(), func.coalesce(func.sum(UploadSession.size), 0))
        .where(UploadSession.upload_batch_id == batch_id)
    )).one()
    return count, int(size)


async def complete_upload_manifest(
    session: AsyncSession,
    dataset_id: int,
    upload_batch_id: UUID,
) -> UploadJob:
    """Atomically seal one durable manifest and return its exactly-once job."""

    upload_batch = await session.scalar(
        select(UploadBatch)
        .where(
            UploadBatch.id == upload_batch_id,
            UploadBatch.dataset_id == dataset_id,
        )
        .with_for_update()
        .execution_options(populate_existing=True)
    )
    if upload_batch is None:
        raise HTTPException(status_code=404, detail="업로드 배치를 찾을 수 없습니다.")

    existing_job = await session.scalar(
        select(UploadJob).where(UploadJob.upload_batch_id == upload_batch.id)
    )
    if existing_job is not None:
        return existing_job
    if upload_batch.state == "aborted":
        raise HTTPException(
            status_code=409,
            detail={
                "code": "upload_batch_aborted",
                "message": EXPIRED_UPLOAD_MESSAGE,
            },
        )
    if upload_batch.state != "open":
        raise HTTPException(status_code=409, detail="이미 봉인된 업로드 배치입니다.")

    actual_file_count, actual_total_size = await manifest_totals(session, upload_batch.id)
    if (
        actual_file_count != upload_batch.expected_file_count
        or actual_total_size != upload_batch.expected_total_size
    ):
        raise HTTPException(
            status_code=409,
            detail=(
                "업로드 배치가 아직 완전하지 않습니다. "
                f"파일 {actual_file_count:,}/{upload_batch.expected_file_count:,}개, "
                f"용량 {actual_total_size:,}/{upload_batch.expected_total_size:,}바이트"
            ),
        )

    # The batch lock excludes new session pages. Lock and check each file
    # in ID order, keeping only the IDs needed to resume this job.
    member = UploadSession.upload_batch_id == upload_batch.id
    rows = await session.stream_scalars(
        select(UploadSession)
        .options(load_only(
            UploadSession.id, UploadSession.state, UploadSession.kind,
            UploadSession.size, UploadSession.chunk_size, UploadSession.received_chunks,
        ))
        .where(member)
        .order_by(UploadSession.id)
        .with_for_update()
        .execution_options(yield_per=1000)
    )
    upload_ids = []
    kind = "file"
    async for upload in rows:
        _validate_complete_upload(upload)
        upload_ids.append(upload.id)
        if len(upload_ids) == 1 or upload.kind == "zip":
            kind = upload.kind
    if len(upload_ids) != actual_file_count:
        raise HTTPException(status_code=409, detail="업로드 세션 목록이 변경되었습니다.")

    await session.execute(
        update(UploadSession).where(member).values(state="complete")
        .execution_options(synchronize_session=False)
    )
    upload_batch.state = "sealed"
    return await _queue_upload_job(session, dataset_id, upload_ids, kind, upload_batch.id)


async def _queue_upload_job(
    session: AsyncSession,
    dataset_id: int,
    upload_ids: list[int],
    kind: str,
    batch_id: UUID | None = None,
) -> UploadJob:
    dataset = await session.get(Dataset, dataset_id)
    if dataset is None:
        raise HTTPException(status_code=404, detail="데이터셋을 찾을 수 없습니다.")
    if batch_id is not None and dataset.upload_group_id is not None:
        raise HTTPException(
            status_code=409,
            detail="자동 분할된 데이터셋에는 새 업로드를 추가할 수 없습니다.",
        )

    job = UploadJob(
        dataset_id=dataset_id,
        upload_batch_id=batch_id,
        kind="folder" if len(upload_ids) > 1 and kind != "zip" else kind,
        state="queued",
        phase="uploading",
        total=0,
        processed=0,
        failed=0,
        upload_ids=upload_ids,
    )
    session.add(job)
    if dataset.status == "pending":
        dataset.status = "processing"
    await session.commit()
    return job
