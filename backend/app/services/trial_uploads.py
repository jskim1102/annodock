"""Short-lived, workspace/user/listing scoped inputs. No project or media rows."""
from __future__ import annotations

import asyncio
import fcntl
import json
import os
import shutil
import time
from dataclasses import asdict, replace
from pathlib import Path
from uuid import UUID, uuid4

from fastapi import HTTPException

from app.services.annotations_ir import polygon_bounds
from app.services.collect import CollectedFile, SourceFile, collect_directory, collect_sources
from app.services.derive import WEB_SAFE_EXTENSIONS, _decoded_rgb
from app.services.market_import import classify_market_items
from app.services.split import AnnotationSnapshot, ImageSnapshot, training_group_key
from app.services.zipsafe import ZipLimits, safe_extract_zip


def directory(settings, workspace, user, listing, token: UUID):
    return settings.storage_dir / "market-trials" / f"{workspace}-{user}-{listing}-{token.hex}"


def _reserve(folder: Path, limits: dict, size: int):
    # All API workers share storage. Lock only the tiny reservation files,
    # never the actual transfer or ZIP extraction. Deleting a trial releases it.
    root = folder.parent
    workspace = folder.name.partition("-")[0]
    fd = os.open(root, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        fcntl.flock(fd, fcntl.LOCK_EX)
        used = 0
        for other in root.glob(f"{workspace}-*/limits"):
            if other.parent != folder:
                try:
                    used += json.loads(other.read_text())["reserved"]
                except FileNotFoundError:
                    continue  # Closed by another tab.
        if used + size > limits["remaining"]:
            raise HTTPException(413, "진행 중인 테스트를 포함해 남은 저장 용량을 초과했습니다.")
        pending = folder / "limits.tmp"
        pending.write_text(json.dumps({**limits, "reserved": size}))
        pending.replace(folder / "limits")
    finally:
        os.close(fd)


def begin(settings, workspace, user, listing, files, remaining, images_only):
    total = sum(item.size for item in files)
    if not total or total > min(remaining, settings.max_zip_bytes) or len(files) > settings.max_file_count:
        raise HTTPException(413, "파일 개수 또는 업로드 가능 용량을 초과했습니다.")
    token = uuid4()
    folder = directory(settings, workspace, user, listing, token)
    folder.mkdir(parents=True, mode=0o700)
    try:
        _reserve(folder, {"size": total, "remaining": remaining, "images_only": images_only}, total)
        (folder / "manifest").write_text(json.dumps([item.model_dump() for item in files]))
        (folder / "stream").touch()
    except Exception:
        shutil.rmtree(folder, ignore_errors=True)
        raise
    return {"token": token}


def append(folder: Path, offset, data, settings):
    try:
        with (folder / "stream").open("r+b") as stream:
            fcntl.flock(stream, fcntl.LOCK_EX)
            if stream.seek(0, 2) != offset:
                raise HTTPException(409, "전송 위치가 맞지 않습니다. 다시 업로드해 주세요.")
            limits = json.loads((folder / "limits").read_text())
            total = limits["size"]
            if not data or offset + len(data) > total:
                raise HTTPException(422, "업로드 크기를 확인해 주세요.")
            stream.write(data)
            folder.touch()
            if stream.tell() != total:
                return
            stream.seek(0)
            files = json.loads((folder / "manifest").read_text())
            try:
                _unpack(folder, files, stream, settings, limits)
            except Exception:
                shutil.rmtree(folder, ignore_errors=True)
                raise
            (folder / "stream").unlink()
            (folder / "manifest").unlink()
    except FileNotFoundError as error:
        raise HTTPException(404, "임시 업로드를 찾을 수 없습니다.") from error
    except ValueError as error:
        raise HTTPException(422, "파일 경로, ZIP 내용 또는 이미지 개수를 확인해 주세요.") from error


def _unpack(folder, files, stream, settings, limits):
    sources = []
    suffixes = frozenset("." + ext.lstrip(".").lower() for ext in settings.allowed_image_exts)
    for index, entry in enumerate(files):
        name = entry["name"]
        suffix = Path(name).suffix.lower()
        if limits["images_only"] and suffix not in suffixes and suffix != ".zip":
            stream.seek(entry["size"], 1)
            continue
        path = folder / f"{index}{suffix[:16]}"
        if len(files) == 1:
            # The stream already contains exactly one image or ZIP.
            path.hardlink_to(folder / "stream")
            sources.append(SourceFile(name, path))
            continue
        with path.open("xb") as output:
            left = entry["size"]
            while left:
                chunk = stream.read(min(left, 1024 * 1024))
                if not chunk:
                    raise ValueError("incomplete upload")
                output.write(chunk)
                left -= len(chunk)
        sources.append(SourceFile(name, path))
    items = []
    max_bytes = min(limits["remaining"], settings.max_extracted_bytes)
    bytes_left = max_bytes
    count_left = settings.max_file_count
    for i, item in enumerate(collect_sources(sources, settings.allowed_image_exts)):
        if item.kind == "zip":
            destination = folder / f"archive-{i}"
            safe_extract_zip(
                item.abs_path, destination, ZipLimits(bytes_left, count_left, settings.max_compression_ratio),
                allowed_suffixes=suffixes if limits["images_only"] else None,
            )
            rows = collect_directory(destination, settings.allowed_image_exts)
            item.abs_path.unlink()
            rows = [CollectedFile(f"zip-{i}/{r.rel_path}", r.abs_path, r.kind, r.split) for r in rows]
        else:
            rows = [item]
        bytes_left -= sum(r.abs_path.stat().st_size for r in rows)
        count_left -= len(rows)
        if bytes_left < 0 or count_left < 0:
            raise ValueError("too many files")
        items.extend(rows)
    count = sum(item.kind == "image" for item in items)
    if not 0 < count <= settings.dataset_max_images or len({x.rel_path for x in items}) != len(items):
        raise ValueError("missing or duplicate files")
    # Use the same orientation-correct pixels as project training. Retain the
    # logical filename for annotation pairing, and only one physical file.
    for index, item in enumerate(items):
        ext = item.abs_path.suffix[1:].lower()
        if item.kind != "image" or ext in WEB_SAFE_EXTENSIONS:
            continue
        # The shared DNG decoder accepts PNG as its already-developed format.
        target = folder / (f"decoded-{index}.png" if ext == "dng" else f"decoded-{index}.jpg")
        with _decoded_rgb(item.abs_path, ext) as image:
            image.save(target, quality=92, optimize=True)
        bytes_left += item.abs_path.stat().st_size - target.stat().st_size
        if bytes_left < 0:
            raise HTTPException(413, "변환된 이미지가 업로드 가능 용량을 초과했습니다.")
        item.abs_path.unlink()
        items[index] = replace(item, abs_path=target)
    _reserve(folder, limits, max_bytes - bytes_left)
    (folder / "ready").write_text(json.dumps([
        {**asdict(item), "abs_path": str(item.abs_path.relative_to(folder))} for item in items
    ]))


def read_items(folder: Path):
    try:
        entries = json.loads((folder / "ready").read_text())
        folder.touch()
    except FileNotFoundError as error:
        raise HTTPException(404, "임시 파일을 찾을 수 없습니다. 다시 업로드해 주세요.") from error
    return [CollectedFile(**{**entry, "abs_path": folder / entry["abs_path"]}) for entry in entries]


def training_inputs(items, kind):
    classified = asyncio.run(classify_market_items(items))
    rows = classified.images[kind]
    if len(rows) < 2:
        raise HTTPException(422, "마켓과 같은 라벨 형식의 이미지와 라벨 파일을 2쌍 이상 올려 주세요.")
    classes = {}
    images = []
    for i, (name, row) in enumerate(rows.items(), 1):
        path = Path(name)
        labels = []
        for shape in row.shapes:
            if not shape.name.strip() or len(shape.name) > 255 or "\x00" in shape.name:
                raise HTTPException(422, "라벨 파일의 클래스 이름을 확인해 주세요.")
            index = classes.setdefault(shape.name, len(classes))
            points = shape.coordinates if kind == "polygon" else None
            box = polygon_bounds(points) if points else shape.coordinates
            labels.append(AnnotationSnapshot(index, *box, points=points))
        images.append(ImageSnapshot(
            -i, path.stem, path.name, name, row.source.abs_path, tuple(labels),
            training_source_key="trial", project_id=0,
            training_group_key=training_group_key("trial", filename=path.name, rel_path=name),
        ))
    return tuple(images), {index: name for name, index in classes.items()}


def sweep_trials(storage_dir):
    root = storage_dir / "market-trials"
    if root.is_dir():
        for path in root.iterdir():
            try:
                if path.is_dir() and not path.is_symlink() and path.stat().st_mtime < time.time() - 3600:
                    shutil.rmtree(path)
            except FileNotFoundError:
                pass
