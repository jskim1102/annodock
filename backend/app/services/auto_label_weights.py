"""Private, temporary browser weights shared by jobs in one start request."""

import asyncio
from contextlib import contextmanager
import fcntl
from importlib.util import find_spec
import json
import os
from pathlib import Path
import re
import subprocess
import sys
import tempfile
import time
from uuid import uuid4

import anyio
from fastapi import HTTPException, Request
from sqlalchemy import select

from app.models import AutoLabelJob

MAX_BYTES = 256 * 1024**2
CHUNK_BYTES = 4 * 1024**2
PART = re.compile(r"part-[0-9]+-[0-9]+-[a-f0-9]{32}-[0-9]+\.(?:onnx|pt)")
WORKER_FLAGS = ("-I", "-B")
KEY = re.compile(r"(pt|onnx|run[0-9]{1,10}-(?:best|last))-([0-9]{2,4})-[a-f0-9]{32}\.onnx")
_conversion = asyncio.Lock()


def weight_info(key: str):
    match = KEY.fullmatch(key)
    if not match:
        return None
    source = match[1]
    if source.startswith("run"):
        run, checkpoint = source[3:].split("-")
        label = f"학습 #{run} · {checkpoint}.pt"
    else:
        label = f"업로드 · .{source}"
    return {"label": label, "size": int(match[2])}


def weight_dir(root: Path):
    folder = root / "auto-label-weights"
    if folder.is_symlink():
        raise HTTPException(503, "가중치 저장소를 확인해 주세요.")
    return folder


@contextmanager
def _parts_lock(folder: Path):
    # Serialize only the local append/claim step, never network reads or conversion.
    fd = os.open(folder, os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        yield
    finally:
        os.close(fd)


def part_path(root: Path, workspace_id: int, user_id: int, token: str, size: int, fmt: str):
    name = f"part-{workspace_id}-{user_id}-{token}-{size}.{fmt}"
    if not PART.fullmatch(name) or not 0 < size <= MAX_BYTES:
        raise HTTPException(422, "가중치 업로드 정보를 확인해 주세요.")
    return weight_dir(root) / name


def _append_part(path: Path, offset: int, data: bytearray):
    path.parent.mkdir(exist_ok=True)
    with _parts_lock(path.parent):
        if path.is_symlink() or (path.stat().st_size if path.exists() else 0) != offset:
            raise HTTPException(409, "가중치 전송 순서가 맞지 않습니다. 다시 업로드해 주세요.")
        if offset == 0:
            prefix = path.name.split("-", 3)[:3]
            active = [p for p in path.parent.glob("-".join(prefix) + "-*") if PART.fullmatch(p.name)]
            if len(active) >= 2:
                raise HTTPException(409, "이미 전송 중인 가중치가 있습니다. 전송을 마친 뒤 다시 시도해 주세요.")
        with path.open("ab" if offset else "xb") as output:
            output.write(data)


async def upload_part(request: Request, path: Path, offset: int, size: int):
    data = bytearray()
    async for chunk in request.stream():
        if len(data) + len(chunk) > min(CHUNK_BYTES, size - offset):
            raise HTTPException(413, "가중치 조각 크기를 초과했습니다.")
        data.extend(chunk)
    if not data:
        raise HTTPException(422, "빈 파일은 사용할 수 없습니다.")
    try:
        await anyio.to_thread.run_sync(_append_part, path, offset, data)
    except OSError as exc:
        raise HTTPException(503, "가중치 파일을 저장할 수 없습니다.") from exc


def cancel_part(path: Path):
    if path.parent.is_dir():
        with _parts_lock(path.parent):
            path.unlink(missing_ok=True)


def _claim_part(path: Path, size: int, destination: Path):
    with _parts_lock(path.parent):
        if path.is_symlink() or not path.is_file() or path.stat().st_size != size:
            raise HTTPException(409, "가중치 전송이 완료되지 않았습니다. 다시 업로드해 주세요.")
        path.rename(destination)


def _export(source: Path, folder: Path):
    worker = Path(__file__).with_name("auto_label_export.py").resolve()
    # The verifier may install ONNX with pip --target. Pass only its resolved
    # package location, never PYTHONPATH or an upload-supplied search path.
    onnx = find_spec("onnx")
    package = [str(Path(onnx.origin).resolve().parent)] if onnx and onnx.origin else []
    try:
        process = subprocess.run(
            [sys.executable, *WORKER_FLAGS, str(worker), str(source.resolve()), *package], cwd=folder,
            env={"HOME": str(folder), "YOLO_CONFIG_DIR": str(folder), "YOLO_AUTOINSTALL": "false",
                 "YOLO_OFFLINE": "true", "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1",
                 "MKL_NUM_THREADS": "1", "CUDA_VISIBLE_DEVICES": "", "TMPDIR": str(folder)},
            stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=100,
        )
    except subprocess.TimeoutExpired as exc:
        raise HTTPException(422, "가중치 처리 시간을 초과했습니다. 더 작은 모델을 선택해 주세요.") from exc
    if process.returncode == 70:
        raise HTTPException(503, "서버에서 ONNX 변환 패키지를 불러오지 못했습니다. 관리자에게 문의해 주세요.")
    if process.returncode == 71:
        raise HTTPException(503, "서버에서 가중치 변환을 안전하게 격리할 수 없습니다. 관리자에게 문의해 주세요.")
    if process.returncode:
        raise HTTPException(422, "모델을 준비하지 못했습니다. 파일과 크기를 확인해 주세요.")
    manifest = folder / "result.json"
    if manifest.stat().st_size > 1024**2:
        raise HTTPException(422, "가중치 정보가 너무 큽니다.")
    result = json.loads(manifest.read_text(encoding="utf-8"))
    if "error" in result:
        raise HTTPException(422, result["error"])
    if source.suffix == ".onnx":
        source.rename(folder / "model.onnx")
    if (type(result.get("size")) is not int or not 32 <= result["size"] <= 1280
            or not isinstance(result.get("names"), list) or not 1 <= len(result["names"]) <= 200
            or any(not isinstance(name, str) or not name.isprintable() or not 1 <= len(name) <= 255
                   for name in result["names"])
            or not 0 < (folder / "model.onnx").stat().st_size <= MAX_BYTES):
        raise HTTPException(422, "가중치 변환 결과가 올바르지 않습니다.")
    return result


async def prepare_weights(request: Request, source: str, artifact: Path | None = None,
                          part: tuple[Path, int] | None = None):
    root = weight_dir(request.app.state.settings.storage_dir)
    try:
        root.mkdir(exist_ok=True)
        with tempfile.TemporaryDirectory(dir=root) as tmp:
            folder = Path(tmp)
            if artifact is None and not part:
                artifact = folder / f"input.{source}"
                total = 0
                async with await anyio.open_file(artifact, "wb") as output:
                    async for chunk in request.stream():
                        total += len(chunk)
                        if total > MAX_BYTES:
                            raise HTTPException(413, "가중치는 256MB까지 업로드할 수 있습니다.")
                        await output.write(chunk)
                if not total:
                    raise HTTPException(422, "빈 파일은 사용할 수 없습니다.")
            # Preserve CPU/memory bounds while allowing simultaneous starts to queue.
            try:
                await asyncio.wait_for(_conversion.acquire(), timeout=15)
            except TimeoutError as exc:
                raise HTTPException(429, "다른 가중치 변환을 기다리고 있습니다. 잠시 후 다시 시도해 주세요.",
                                    headers={"Retry-After": "3"}) from exc
            try:
                if part:
                    artifact = folder / f"input.{source}"
                    await anyio.to_thread.run_sync(_claim_part, *part, artifact)
                result = await anyio.to_thread.run_sync(_export, artifact, folder)
            finally:
                _conversion.release()
            key = f"{source}-{result['size']}-{uuid4().hex}.onnx"
            path = root / key
            (folder / "model.onnx").rename(path)
            return path, result["names"]
    except OSError as exc:
        raise HTTPException(503, "가중치 파일을 준비할 수 없습니다. 저장소를 확인해 주세요.") from exc


async def sweep_weights(session_factory, root: Path):
    # A single file may still be needed by other datasets in a paused batch.
    # Include orphan files from cascading dataset deletion or a failed commit.
    folder = weight_dir(root)
    if not folder.is_dir():
        return

    def candidates():
        now = time.time()
        old = set()
        with _parts_lock(folder):
            for p in folder.iterdir():
                if PART.fullmatch(p.name) and p.lstat().st_mtime < now - 3600:
                    p.unlink(missing_ok=True)
                elif KEY.fullmatch(p.name) and p.lstat().st_mtime < now - 300:
                    old.add(p.name)
        return old

    keys = await asyncio.to_thread(candidates)
    if keys:
        async with session_factory() as session:
            pending = set(await session.scalars(select(AutoLabelJob.model).where(AutoLabelJob.status != "ready")))
        for key in keys - pending:
            await asyncio.to_thread((folder / key).unlink, missing_ok=True)
