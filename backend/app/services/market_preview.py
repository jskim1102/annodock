"""Read selected NAS images and their annotations without creating an import."""
from __future__ import annotations

import asyncio
import hashlib
import os
import threading
from collections import defaultdict
from dataclasses import dataclass
from functools import lru_cache
from io import BytesIO
from pathlib import Path, PurePosixPath
from uuid import uuid4

from fastapi import HTTPException, Response
from PIL import Image as PillowImage

from app.services.annotations_ir import _decoded_dimensions, polygon_bounds
from app.services.classify import is_class_file_candidate
from app.services.collect import CollectedFile
from app.services.derive import WEB_SAFE_EXTENSIONS, ImageDecodeError, _decoded_rgb
from app.services.format_detect import _parse_json_document, _parse_xml_document
from app.services.market_import import _directory, _source_roots, _visible_folder, classify_market_items


@dataclass
class PreviewIndex:
    images: list[str]
    related_images: dict[str, list[str]]
    documents: dict[str, list[str]]
    classfiles: dict[PurePosixPath, list[str]]
    signature: str


def _file(folder: Path, relative: str) -> Path:
    file = folder / relative
    try:
        if file.resolve(strict=True) == file and file.is_file():
            return file
    except (OSError, RuntimeError):
        pass
    raise HTTPException(404, "원본 파일이 이동했거나 삭제되었습니다. 폴더를 다시 열어 주세요.")


def _references(folder: Path, relative: str) -> set[str]:
    file = _file(folder, relative)
    if file.suffix.lower() == ".xml":
        root = _parse_xml_document(file)
        names = [root.findtext("filename")] if root is not None else []
    else:
        doc = _parse_json_document(file)
        if not isinstance(doc, dict):
            return set()
        rows = doc.get("images")
        names = [row.get("file_name") for row in rows if isinstance(row, dict)] if isinstance(rows, list) else [doc.get("imagePath")]
    return {PurePosixPath(name.replace("\\", "/")).stem for name in names if isinstance(name, str)}


@lru_cache(maxsize=4)
def _scan(folder: Path, extensions: tuple[str, ...], view: str) -> PreviewIndex:
    # Each visit gets a fresh directory snapshot. Only names are needed to page through an unlabeled folder.
    images, documents, classes = [], [], defaultdict(list)
    pending = [""]
    while pending:
        parent = pending.pop()
        with os.scandir(folder / parent) as entries:
            for entry in entries:
                if not _visible_folder(entry.name) or "\\" in entry.name:
                    continue
                relative = f"{parent}/{entry.name}" if parent else entry.name
                if entry.is_dir(follow_symlinks=False):
                    pending.append(relative)
                elif entry.is_file(follow_symlinks=False):
                    suffix = os.path.splitext(entry.name)[1].lower()
                    if suffix[1:] in extensions:
                        images.append(relative)
                    elif is_class_file_candidate(entry.name):
                        classes[PurePosixPath(parent)].append(relative)
                    elif suffix in {".txt", ".json", ".xml"}:
                        documents.append(relative)
    images.sort()
    by_stem, labels = defaultdict(list), defaultdict(list)
    if documents:
        needs_bases = any(not name.lower().endswith(".txt") for name in documents)
        image_bases = set()
        for name in images:
            base = os.path.splitext(name)[0]
            if needs_bases:
                image_bases.add(base)
            by_stem[os.path.basename(base)].append(name)
        for name in sorted(documents):
            path = PurePosixPath(name)
            if path.suffix.lower() == ".txt" or os.path.splitext(name)[0] in image_bases:
                labels[path.stem].append(name)
            else:
                # A shared COCO file or separately named VOC/LabelMe file identifies images by reference.
                for stem in _references(folder, name):
                    labels[stem].append(name)
    digest = hashlib.sha256()
    for i, name in enumerate(images):
        if i:
            digest.update(b"\0")
        digest.update(os.fsencode(name))
    signature = digest.hexdigest()[:24]
    return PreviewIndex(images, by_stem, labels, classes, signature)


# A page of simultaneous thumbnail requests can miss the same evicted
# snapshot. Serialize identical scans without keeping one lock per visit.
_SCAN_LOCKS = tuple(threading.Lock() for _ in range(64))


def _index(settings, path: str, visit: str) -> tuple[Path, PreviewIndex]:
    root, _ = _source_roots(settings)
    folder = _directory(root, path)
    try:
        with _SCAN_LOCKS[hash((folder, visit)) % len(_SCAN_LOCKS)]:
            return folder, _scan(folder, settings.allowed_image_exts, visit)
    except OSError as error:
        raise HTTPException(503, "NAS 원본을 읽을 수 없습니다.") from error


def open_preview(settings, path: str):
    visit = uuid4().hex
    _, index = _index(settings, path, visit)
    return {"snapshot": f"{visit}.{index.signature}", "total": len(index.images)}


def _annotations(folder: Path, index: PreviewIndex, relative: str, file: Path):
    image = CollectedFile(relative, file, "image", None)
    width, height = _decoded_dimensions(image)
    stem = PurePosixPath(relative).stem
    docs = index.documents.get(stem, [])
    shapes, state = [], "unlabeled"
    if docs:
        # Include same-stem siblings so ambiguous COCO/VOC references keep their usual meaning.
        items = [CollectedFile(p, _file(folder, p), "image", None) for p in index.related_images[stem]]
        parents = {parent for p in docs for parent in PurePosixPath(p).parents}
        items.extend(CollectedFile(p, _file(folder, p), "classfile", None)
                     for parent in sorted(parents) for p in index.classfiles.get(parent, ()))
        items.extend(CollectedFile(p, _file(folder, p), "label" if p.lower().endswith(".txt") else "other", None) for p in docs)
        try:
            result = asyncio.run(classify_market_items(items, known_dimensions={relative: (width, height)}))
        except (KeyError, TypeError, ValueError, OverflowError):
            return {"path": relative, "width": width, "height": height, "state": "invalid", "shapes": []}
        for grouped in result.images.values():
            if relative in grouped:
                for shape in grouped[relative].shapes:
                    points = shape.coordinates if shape.label_type == "polygon" else None
                    cx, cy, w, h = polygon_bounds(points) if points else shape.coordinates
                    shapes.append({"name": shape.name, "source_id": shape.source_id, "cx": cx, "cy": cy, "w": w, "h": h, "points": points})
        reason = result.excluded.get(relative)
        if shapes:
            state = "labeled"
        elif reason in {None, "unknown_empty_label", "ambiguous_empty_label"}:
            state = "empty"
        elif reason != "no_label":
            state = "invalid"
    return {"path": relative, "width": width, "height": height, "state": state, "shapes": shapes}


def source_thumbnail(file: Path, size: tuple[int, int]) -> bytes:
    with _decoded_rgb(file, file.suffix[1:].lower()) as image, BytesIO() as output:
        image.thumbnail(size)
        image.save(output, format="JPEG", quality=82)
        return output.getvalue()


def preview_item(settings, path: str, snapshot: str, position: int, part: str):
    visit, signature = snapshot.split(".")
    folder, index = _index(settings, path, visit)
    if signature != index.signature:
        raise HTTPException(409, "폴더 내용이 바뀌었습니다. 다시 불러와 주세요.")
    if not 0 <= position < len(index.images):
        raise HTTPException(404, "이미지를 찾을 수 없습니다.")
    relative = index.images[position]
    file = _file(folder, relative)
    try:
        if part == "labels":
            return _annotations(folder, index, relative, file)
        headers = {"Cache-Control": "private, no-store", "X-Content-Type-Options": "nosniff"}
        if part == "thumb":
            return Response(source_thumbnail(file, (240, 160)), media_type="image/jpeg", headers=headers)
        ext = file.suffix[1:].lower()
        if part == "image" and ext in WEB_SAFE_EXTENSIONS:
            with file.open("rb") as source, PillowImage.open(source) as original:
                if original.format in {"JPEG", "PNG", "WEBP"}:
                    source.seek(0)
                    return Response(source.read(), media_type=PillowImage.MIME[original.format], headers=headers)
        with _decoded_rgb(file, ext) as image, BytesIO() as output:
            image.save(output, format="JPEG", quality=94)
            return Response(output.getvalue(), media_type="image/jpeg", headers=headers)
    except (ImageDecodeError, PillowImage.DecompressionBombError, OSError) as error:
        raise HTTPException(422, "원본 이미지를 읽을 수 없습니다.") from error
