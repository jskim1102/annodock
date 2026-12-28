"""Read-only NAS classification, durable jobs, and existing checkpointed ingest."""
from __future__ import annotations

import asyncio
import hashlib
import json
import logging
import os
import re
import sys
import tempfile
from contextlib import asynccontextmanager
from collections import Counter, defaultdict
from dataclasses import dataclass, field, replace
from pathlib import Path, PurePosixPath

from fastapi import HTTPException
from sqlalchemy import select, text

from app.models import (Dataset, DatasetClass, Image, LabelingImport, LabelingListing, MarketImportJob,
                        MarketListing, Project, UploadJob, Workspace)
from app.services.adapter_coco import _normalized_box
from app.services.adapter_labelme import adapt_labelme
from app.services.adapter_voc import adapt_voc
from app.services.annotations_ir import (IRBox, ImageReferenceIndex, SourceClass, _decoded_dimensions, image_checked,
    load_decoded_dimensions, normalize_pixel_points, normalize_source_classes, polygon_bounds, safe_image_reference)
from app.services.collect import CollectedFile, collect_directory
from app.services.format_detect import detect_formats, find_voc_annotation_documents, load_json_document, load_xml_document
from app.services.ingest import ingest_collected
from app.services.jobs import fail_job
from app.services.labels import load_classes_with_source, parse_yolo_label
from app.services.quota import MARKET_STORAGE_LIMIT, set_quota_limit
from app.services.storage import create_dataset_storage, finish_file_write, storage_relative_path
from app.services.workspaces import create_team_workspace
from app.worker.face_mosaic import MODEL as FACE_MODEL

logger = logging.getLogger(__name__)
KINDS = ("bbox", "polygon")


@dataclass(frozen=True)
class NamedShape:
    name: str
    coordinates: tuple[float, ...]
    label_type: str
    source_id: int | None = None


@dataclass(frozen=True)
class MarketImage:
    source: CollectedFile
    shapes: tuple[NamedShape, ...]


@dataclass
class ClassifiedSource:
    images: dict[str, dict[str, MarketImage]] = field(default_factory=lambda: {kind: {} for kind in KINDS})
    unlabeled: dict[str, MarketImage] = field(default_factory=dict)
    excluded: dict[str, str] = field(default_factory=dict)
    issues: list[dict] = field(default_factory=list)


def _readable_root(configured: str) -> Path:
    if not configured.strip():
        raise HTTPException(503, "마켓 데이터 원본 폴더가 설정되지 않았습니다.")
    root = Path(configured)
    if root.is_symlink() or not root.is_dir():
        raise HTTPException(503, "마켓 데이터 원본 폴더를 읽을 수 없습니다.")
    return root.resolve()


def _source_roots(settings) -> tuple[Path, Path]:
    legacy = _readable_root(settings.market_source_root)
    root = _readable_root(settings.market_nas_root) if settings.market_nas_root else legacy
    if not legacy.is_relative_to(root):
        raise HTTPException(503, "마켓 원본 폴더가 NAS 탐색 경로 안에 있어야 합니다.")
    return root, legacy


def _visible_folder(name: str) -> bool:
    return bool(name) and not name.startswith(".") and name not in {"@eaDir", "#recycle", "#snapshot"}


def _directory(root: Path, path: str) -> Path:
    folder = root
    for part in path.split("/"):
        if not _visible_folder(part) or "\\" in part or "\x00" in part:
            raise HTTPException(400, "NAS 안의 폴더 경로를 선택해 주세요.")
        folder = folder / part
        if folder.is_symlink():
            raise HTTPException(400, "심볼릭 링크는 사용할 수 없습니다.")
        if not folder.is_dir():
            raise HTTPException(404, "원본 폴더를 찾을 수 없습니다.")
    return folder


def _source_key(folder: Path, root: Path, legacy: Path, aliases: dict[str, str]) -> str:
    # Keep the identifiers used by existing listings, import locks and queued jobs.
    path = folder.relative_to(root).as_posix()
    if path in aliases:
        return aliases[path]
    if folder.parent == legacy and folder.name not in aliases.values():
        return folder.name
    return f"{root.name}/{path}"


def source_folders(settings, path: str | None):
    root, legacy = _source_roots(settings)
    parent = root if path is not None else legacy
    if path:
        parent = _directory(root, path)
    folders, images = [], 0
    try:
        with os.scandir(parent) as entries:
            for entry in entries:
                if not _visible_folder(entry.name):
                    continue
                if entry.is_dir(follow_symlinks=False):
                    folder = parent / entry.name
                    folders.append((folder.relative_to(root).as_posix(), _source_key(folder, root, legacy, settings.market_source_aliases)))
                elif os.path.splitext(entry.name)[1][1:].lower() in settings.allowed_image_exts and entry.is_file(follow_symlinks=False):
                    images += 1
    except OSError as error:
        raise HTTPException(503, "NAS 폴더를 읽을 수 없습니다.") from error

    def order(item):
        name = item[0].rsplit("/", 1)[-1]
        number = re.match(r"^\[(\d+)\]_", name)
        return (0, int(number[1]), name.casefold()) if number else (1, 0, name.casefold())
    # The image count covers this folder's own files only; the admin shows it where a folder has no subfolders.
    return root.name, sorted(folders, key=order), images


def resolve_market_source(settings, name: str) -> tuple[str, Path]:
    root, legacy = _source_roots(settings)
    aliases = settings.market_source_aliases
    if len(name) > 255:
        raise HTTPException(422, "불러올 원본 경로는 255자까지 저장할 수 있습니다.")
    if "/" not in name:
        moved = next((path for path, key in aliases.items() if key == name), None)
        return name, _directory(root, moved) if moved is not None else _directory(legacy, name)
    prefix, path = name.split("/", 1)
    if prefix != root.name:
        raise HTTPException(400, "NAS 탐색기에서 폴더를 선택해 주세요.")
    folder = _directory(root, path)
    key = _source_key(folder, root, legacy, aliases)
    if key != name and path not in aliases:
        raise HTTPException(400, "NAS 탐색기에서 폴더를 다시 선택해 주세요.")
    return key, folder


def _pair_key(path: str):
    p = PurePosixPath(path)
    parts = list(p.parent.parts)
    # Mirror YOLO images/... and labels/... within each independent source.
    for index in range(len(parts) - 1, -1, -1):
        if parts[index].lower() in {"images", "labels"}:
            del parts[index]
            break
    return tuple(parts), p.stem


def _shape(box, classes, source_id: int | None = None) -> NamedShape:
    points = box.points
    return NamedShape(classes.get(box.class_id, str(box.class_id)),
                      tuple(points) if points is not None else (box.cx, box.cy, box.w, box.h),
                      "polygon" if points is not None else "bbox", source_id)


async def _coco_candidates(item, index, result, decoded_images, invalid_images):
    """Resolve each reference once and select a single representation per object."""
    source = item.rel_path

    def issue(detail, kind="broken_label"):
        result.issues.append({"kind": kind, "path": source, "detail": detail})

    payload = await load_json_document(item.abs_path)
    if not isinstance(payload, dict):
        issue("COCO document could not be parsed")
        return {}
    matches = {}
    metadata = {}
    for row in payload.get("images", []):
        if not isinstance(row, dict) or "id" not in row:
            issue("invalid COCO image entry")
            continue
        reference = safe_image_reference(row.get("file_name"))
        if reference not in matches:
            matches[reference] = index.match(reference, source_path=source) if reference is not None else None
        image = matches[reference]
        if image is None:
            issue(f"COCO file_name did not match exactly one image: {row.get('file_name')!r}", "label_without_image")
        else:
            metadata.setdefault(image.rel_path, (image, row))
    try:
        # These dictionaries also reject unhashable ids without rescanning images.
        image_by_id = {row["id"]: path for path, (_, row) in metadata.items()}
        annotated = {row.get("image_id") for row in payload.get("annotations", []) if isinstance(row, dict)}
        categories = []
        for row in payload.get("categories", []):
            try:
                category = SourceClass(int(row["id"]), str(row["name"]).strip())
                if not category.name:
                    raise ValueError("empty category name")
                categories.append(category)
            except (KeyError, TypeError, ValueError, OverflowError):
                issue("invalid COCO category entry")
        normalized = normalize_source_classes(categories)
    except (TypeError, ValueError, OverflowError):
        issue("invalid COCO image references or category ids")
        invalid_images.update(metadata)
        return {}
    class_ids = {row.source_id: row.class_id for row in normalized.mappings}
    classes = {row.class_id: row.name for row in normalized.classes}
    dimensions, failures = {}, {}
    # Already in the classification worker: avoid a future/task per image and
    # retain results so final mixed-format validation does not decode twice.
    for path, (image, _) in metadata.items():
        try:
            if path not in decoded_images:
                decoded_images[path] = _decoded_dimensions(image)
                if (checked := image_checked.get()) is not None:
                    checked(path)
            dimensions[path] = decoded_images[path]
        except Exception as error:
            failures[path] = str(error)
    for path, detail in failures.items():
        issue(f"{path}: actual image dimensions unavailable: {detail}")
        result.excluded[path] = "broken_image"
    for path, actual in dimensions.items():
        row = metadata[path][1]
        declared = (row.get("width"), row.get("height"))
        if declared != actual:
            issue(f"{path}: metadata dimensions {declared!r} differ from decoded dimensions {actual!r}; decoded dimensions used")
    shapes = defaultdict(list)
    polygon_skips = Counter()
    for row in payload.get("annotations", []):
        if not isinstance(row, dict):
            issue("invalid COCO annotation")
            continue
        path = image_by_id.get(row.get("image_id"))
        actual = dimensions.get(path)
        if actual is None:
            continue
        segmentation = row.get("segmentation")
        polygon = row.get("iscrowd") != 1 and isinstance(segmentation, list) and any(
            isinstance(part, list) and len(part) >= 6 and len(part) % 2 == 0 for part in segmentation)
        try:
            source_id = int(row["category_id"])
            class_id = class_ids[source_id]
            if polygon:
                converted = []
                for part in segmentation:
                    if not isinstance(part, list) or len(part) < 6 or len(part) % 2:
                        polygon_skips["invalid polygon fragment"] += 1
                        continue
                    points = normalize_pixel_points(part, *actual)
                    try:
                        bounds = polygon_bounds(points)
                    except ValueError:
                        polygon_skips["zero-area polygon"] += 1
                        continue
                    converted.append(IRBox(class_id, *bounds, points=points))
            else:
                converted = [_normalized_box(row["bbox"], *actual, class_id)]
        except (KeyError, TypeError, ValueError, OverflowError) as error:
            # An invalid polygon object cannot silently become its bbox envelope.
            issue(f"annotation {row.get('id')!r} skipped: {error}")
            continue
        shapes[path].extend(_shape(box, classes, source_id) for box in converted)
    if polygon_skips:
        issue("COCO polygon entries skipped: " + "; ".join(
            f"{reason}: {count}" for reason, count in sorted(polygon_skips.items())))
    return {path: (source, tuple(shapes[path]), row["id"] not in annotated)
            for path, (_, row) in metadata.items() if path in dimensions}


async def classify_market_source(folder: Path, settings) -> ClassifiedSource:
    # All parsing, matching and adapter loops run off the API event loop. The
    # worker owns its loop so existing async adapters can retain their executors.
    return await asyncio.to_thread(lambda: asyncio.run(_classify_market_source(folder, settings)))


async def _classify_market_source(folder: Path, settings) -> ClassifiedSource:
    return await classify_market_items(collect_directory(folder, settings.allowed_image_exts))


async def classify_market_items(
    items: list[CollectedFile], *, known_dimensions: dict[str, tuple[int, int]] | None = None,
) -> ClassifiedSource:
    detection = await detect_formats(items)
    by_path = {item.rel_path: item for item in items}
    images = {item.rel_path: item for item in items if item.kind == "image"}
    result = ClassifiedSource()
    decoded_images = dict(known_dimensions or {})
    invalid_images: set[str] = set()
    # One selected source per image, following the existing ingestion priority.
    candidates: dict[str, tuple[str, tuple[NamedShape, ...], bool]] = {}
    labels = defaultdict(list)
    metadata = defaultdict(list)
    for item in items:
        if item.kind == "label":
            labels[_pair_key(item.rel_path)].append(item)
        elif item.kind == "classfile":
            metadata[PurePosixPath(item.rel_path).parent].append(item)
    class_cache = {}

    def classes_for(path):
        parent = PurePosixPath(path).parent
        if parent not in class_cache:
            loaded = None
            for directory in (parent, *parent.parents):
                loaded = load_classes_with_source(metadata.get(directory, []))
                if loaded.source is not None:
                    break
            class_cache[parent] = loaded.classes if loaded and loaded.source else None
        return class_cache[parent]

    def parse_yolo_sources():
        for path in images:
            matches = labels.get(_pair_key(path), [])
            if len(matches) > 1:
                exact = [item for item in matches if PurePosixPath(item.rel_path).parent == PurePosixPath(path).parent]
                matches = exact if len(exact) == 1 else matches
            if len(matches) != 1:
                if matches:
                    result.excluded[path] = "ambiguous_label"
                continue
            item = matches[0]
            classes = classes_for(item.rel_path)
            try:
                parsed = parse_yolo_label(item.abs_path, classes, item.rel_path)
                shapes = tuple(_shape(box, classes or {}, box.class_id) for box in parsed.boxes)
                candidates[path] = (item.rel_path, shapes, not parsed.issues and not shapes)
                result.issues.extend(vars(issue) for issue in parsed.issues)
            except (OSError, UnicodeError, ValueError) as error:
                candidates[path] = (item.rel_path, (), False)
                result.issues.append({"kind": "broken_label", "path": item.rel_path, "detail": str(error)})
    parse_yolo_sources()

    for annotation_format in ("coco", "voc", "labelme"):
        paths = {p for p, fmt in detection.by_path.items() if fmt == annotation_format}
        if annotation_format == "voc":
            paths.update(await find_voc_annotation_documents(items))
        if not paths:
            continue
        if annotation_format == "coco":
            coco_index = ImageReferenceIndex(items)
            for path in sorted(paths):
                coco = await _coco_candidates(by_path[path], coco_index, result, decoded_images, invalid_images)
                for image, candidate in coco.items():
                    if image not in result.excluded:
                        candidates.setdefault(image, candidate)
            continue
        empty_documents = set()
        for path in sorted(paths):
            if annotation_format == "voc":
                document = await load_xml_document(by_path[path].abs_path)
                if document is not None and not document.findall("object"):
                    empty_documents.add(path)
            else:
                document = await load_json_document(by_path[path].abs_path)
                if isinstance(document, dict):
                    if annotation_format == "labelme" and document.get("shapes") == []:
                        empty_documents.add(path)
            del document
        if annotation_format == "voc":
            adapters = [await adapt_voc(items, voc_paths=paths)]
        else:
            adapters = [await adapt_labelme(items, labelme_paths=paths, label_type=None)]
        adapter_shapes = defaultdict(list)
        adapter_sources = {}
        for adapter in adapters:
            classes = {row.class_id: row.name for row in adapter.ir.classes}
            result.issues.extend(vars(issue) for issue in adapter.issues if issue.kind != "label_type_mismatch")
            for image in adapter.ir.images:
                adapter_sources[image.rel_path] = adapter.source_by_image[image.rel_path]
                adapter_shapes[image.rel_path].extend(_shape(box, classes) for box in image.boxes)
        for path, source in adapter_sources.items():
            if path not in candidates and path not in result.excluded:
                empty = source in empty_documents
                candidates[path] = (source, tuple(adapter_shapes[path]), empty)

    # Evidence propagates upward, so labels/val with only empty files can use
    # labels/train through their common parent. Mixed evidence stays ambiguous.
    folder_types = defaultdict(set)
    for source, shapes, _ in candidates.values():
        parent = PurePosixPath(source).parent
        for directory in (parent, *parent.parents):
            folder_types[directory].update(shape.label_type for shape in shapes)
    for path, image in images.items():
        if path in result.excluded:
            continue
        candidate = candidates.get(path)
        if candidate is None:
            # An unreadable same-stem document must not become a negative sample.
            p = PurePosixPath(path)
            broken = any(p.with_suffix(suffix).as_posix() in by_path for suffix in (".json", ".xml"))
            result.excluded[path] = "broken_label" if broken or path in invalid_images else "no_label"
            continue
        source, shapes, empty = candidate
        kinds = {shape.label_type for shape in shapes}
        if not kinds:
            if not empty:
                result.excluded[path] = "broken_label"
                continue
            parent = PurePosixPath(source).parent
            evidence = next((folder_types[d] for d in (parent, *parent.parents) if folder_types[d]), set())
            if len(evidence) != 1:
                result.excluded[path] = "ambiguous_empty_label" if evidence else "unknown_empty_label"
                continue
            kinds = evidence
        for kind in kinds:
            result.images[kind][path] = MarketImage(image, tuple(shape for shape in shapes if shape.label_type == kind))
    selected = set().union(*(rows.keys() for rows in result.images.values()))
    _, failures = await load_decoded_dimensions([images[path] for path in sorted(selected - decoded_images.keys())])
    for path in failures:
        result.excluded[path] = "broken_image"
        for rows in result.images.values():
            rows.pop(path, None)
    result.unlabeled = {path: MarketImage(images[path], ()) for path, reason in result.excluded.items()
                        if reason == "no_label"}
    return result


# Images read so far and in total while a job checks its folder. Imports run in the
# process that answers their status, and a restarted check starts over.
_checking: dict[int, tuple[set[str], int]] = {}


def job_payload(job, upload=None, labeling=None):
    if check := _checking.get(job.id):
        progress = {"processed": len(check[0]), "total": check[1]}
    else:
        progress = {"processed": upload.image_processed, "total": upload.image_total} if upload else None
    return {"id": job.id, "source_folder": job.source_folder, "state": job.state, "phase": job.phase,
            "kind": "labeling" if labeling is not None else "dataset",
            "label_type": labeling.label_type if labeling is not None else None,
            "report": job.report, "error": job.error, "created_at": job.created_at.isoformat(),
            "updated_at": job.updated_at.isoformat(),
            "progress": progress}


async def _update_job(factory, job_id, **values):
    async with factory() as session:
        job = await session.get(MarketImportJob, job_id)
        for key, value in values.items():
            setattr(job, key, value)
        await session.commit()


async def _market_workspace(session, actor):
    # Serialize initial creation across distinct source folders/processes.
    await session.execute(text("SELECT pg_advisory_xact_lock(194281, 1)"))
    workspace_id = await session.scalar(select(MarketImportJob.workspace_id).where(
        MarketImportJob.workspace_id.is_not(None)).order_by(MarketImportJob.id).limit(1))
    workspace = await session.get(Workspace, workspace_id) if workspace_id else None
    if workspace is None:
        workspace = await create_team_workspace(session, user_id=actor, name="AnnoDock", limit=2**31 - 1)
    await set_quota_limit(session, workspace.id, MARKET_STORAGE_LIMIT)
    return workspace


async def _listing_dataset(factory, settings, job_id, kind, *, labeling=False):
    async with factory() as session:
        job = await session.get(MarketImportJob, job_id)
        workspace = await _market_workspace(session, job.created_by)
        job.workspace_id = workspace.id
        model = LabelingListing if labeling else MarketListing
        query = select(model).where(model.source_folder == job.source_folder)
        if not labeling:
            query = query.where(model.label_type == kind)
        listing = await session.scalar(query)
        if listing is not None and listing.label_type != kind:
            raise ValueError("existing labeling type cannot change")
        if listing is None:
            leaf = PurePosixPath(job.source_folder).name
            base = re.sub(r"^\[\d+\]_", "", leaf).strip() or leaf
            caption = "라벨링" if labeling else ("박스" if kind == "bbox" else "다각형")
            name = f"{base[:240]} · {caption}"
            # A distinct folder with the same display name must not absorb data.
            if await session.scalar(select(Project.id).where(Project.workspace_id == workspace.id, Project.name == name)):
                name = f"{base[:225]} · {hashlib.sha256(job.source_folder.encode()).hexdigest()[:8]} · {caption}"
            project = Project(workspace_id=workspace.id, name=name, label_type=kind)
            session.add(project)
            await session.flush()
            dataset = Dataset(workspace_id=workspace.id, project_id=project.id, name=name, storage_path="", status="pending")
            session.add(dataset)
            await session.flush()
            dataset.storage_path = storage_relative_path(settings.storage_dir, create_dataset_storage(settings.storage_dir, dataset.id))
            listing = model(dataset_id=dataset.id, source_folder=job.source_folder, label_type=kind, title=name)
            session.add(listing)
        await session.commit()
        return listing.dataset_id


def _normalized_items(rows, classes, temporary, *, unlabeled=frozenset()):
    items = []
    origins = {}
    by_name = {name: key for key, name in classes.items()}
    for path, entry in sorted(rows.items()):
        stem = hashlib.sha256(path.encode()).hexdigest()
        image_path = stem + Path(path).suffix.lower()
        origins[image_path] = path
        items.append(CollectedFile(image_path, entry.source.abs_path, "image", entry.source.split))
        if path in unlabeled:
            continue
        label_path = temporary / (stem + ".txt")
        # Preserve double precision; the existing ingestion parser validates it.
        label_path.write_text("".join(str(by_name[shape.name]) + " " + " ".join(map(str, shape.coordinates)) + "\n"
                                      for shape in entry.shapes), encoding="utf-8")
        items.append(CollectedFile(label_path.name, label_path, "label", entry.source.split))
    if rows.keys() <= unlabeled:
        return items, origins
    # YAML accepts JSON and preserves sparse existing class ids on later runs.
    metadata = temporary / "dataset.yaml"
    metadata.write_text(json.dumps({"names": classes}, ensure_ascii=False), encoding="utf-8")
    items.append(CollectedFile(metadata.name, metadata, "classfile", None))
    return items, origins


@asynccontextmanager
async def _label_directory():
    directory = tempfile.TemporaryDirectory(prefix="annodock-market-")
    try:
        yield Path(directory.name)
    finally:
        # Removing one generated label per image can take seconds on large jobs.
        await finish_file_write(asyncio.to_thread(directory.cleanup))


async def _mosaic_faces(rows, temporary, done):
    """Return the rows with faces covered; an image that could not be checked is left out."""
    sources = {str(entry.source.abs_path): path for path, entry in rows.items()}
    jobs = temporary / "faces.json"
    targets = {source: temporary / ("face-" + hashlib.sha256(source.encode()).hexdigest() + Path(source).suffix.lower())
               for source in sources}
    await asyncio.to_thread(jobs.write_text, json.dumps([[source, str(target)] for source, target in targets.items()]),
                            encoding="utf-8")
    process = await asyncio.create_subprocess_exec(
        sys.executable, "-m", "app.worker.face_mosaic", str(jobs), stdout=asyncio.subprocess.PIPE)
    result = {}
    try:
        async for line in process.stdout:
            row = json.loads(line)
            path = sources[row["source"]]
            done.add(path)
            if "error" in row:
                logger.warning("Faces could not be checked in %s: %s", path, row["error"])
                continue
            entry = rows[path]
            result[path] = replace(entry, source=replace(entry.source, abs_path=targets[row["source"]]))
        if await process.wait():
            raise RuntimeError(f"Face mosaic stopped with code {process.returncode}")
    finally:
        if process.returncode is None:
            process.kill()
            await process.wait()
    return result


async def _import_locked(application, job_id):
    factory = application.state.session_factory
    settings = application.state.settings
    async with factory() as session:
        job = await session.get(MarketImportJob, job_id)
        if job is None or job.state not in {"queued", "running"}:
            return
        name = job.source_folder
        interrupted_upload_id = job.upload_job_id
        labeling = await session.get(LabelingImport, job_id)
    if interrupted_upload_id is not None:
        async with factory() as session:
            interrupted = await session.get(UploadJob, interrupted_upload_id)
            if interrupted is not None and interrupted.state in {"queued", "running"}:
                await fail_job(factory, interrupted_upload_id, "마켓 불러오기를 재개합니다. 저장된 이미지는 유지됩니다.")
    if labeling is not None and not FACE_MODEL.is_file():
        # Never store an image whose faces were not checked.
        await _update_job(factory, job_id, state="failed", phase="failed",
                          error="얼굴 모자이크 모델이 없어 불러오지 않았습니다. 관리자에게 문의해 주세요.")
        return
    await _update_job(factory, job_id, state="running", phase="classifying", error=None)
    _, folder = await asyncio.to_thread(resolve_market_source, settings, name)
    items = await asyncio.to_thread(collect_directory, folder, settings.allowed_image_exts)
    checked: set[str] = set()
    _checking[job_id] = checked, sum(item.kind == "image" for item in items)
    token = image_checked.set(checked.add)
    try:
        classified = await asyncio.to_thread(lambda: asyncio.run(classify_market_items(items)))
    finally:
        image_checked.reset(token)
        del _checking[job_id]
    report = {kind: {"images": 0, "annotations": 0, "empty": 0, "added": 0} for kind in KINDS}
    targets = classified.images
    if labeling is not None:
        # Existing labels come along, so partly labeled images can be continued.
        rows = classified.images[labeling.label_type]
        for other in KINDS:
            for path, entry in classified.images[other].items():
                if path not in rows:
                    if entry.shapes:
                        classified.excluded[path] = "label_type_mismatch"
                    else:
                        classified.unlabeled[path] = entry
        targets = {labeling.label_type: {**rows, **classified.unlabeled}}
        report["labeling"] = {"images": 0, "added": 0}
        for path in classified.unlabeled:
            classified.excluded.pop(path, None)
    for kind, rows in targets.items():
        if not rows:
            continue
        dataset_id = await _listing_dataset(factory, settings, job_id, kind, labeling=labeling is not None)
        async with factory() as session:
            stored_query = select(Image.rel_path, Image.box_count).where(Image.dataset_id == dataset_id)
            stored = (await session.execute(stored_query)).all()
            existing = {row.rel_path for row in stored}
            classes = dict((await session.execute(select(DatasetClass.class_id, DatasetClass.name).where(
                DatasetClass.dataset_id == dataset_id))).all())
        pending = {path: entry for path, entry in rows.items() if path not in existing}
        if pending:
            del stored
            known = set(classes.values())
            new_names = sorted({shape.name for entry in pending.values() for shape in entry.shapes} - known)
            for class_id, name in enumerate(new_names, start=max(classes, default=-1) + 1):
                classes[class_id] = name
            # Generated labels and mosaicked images live here; other images are read
            # directly by ingest, which copies them into managed storage.
            async with _label_directory() as temp:
                imported = pending
                if labeling is not None:
                    await _update_job(factory, job_id, phase="masking")
                    done: set[str] = set()
                    _checking[job_id] = done, len(pending)
                    try:
                        imported = await _mosaic_faces(pending, temp, done)
                    finally:
                        del _checking[job_id]
                async with factory() as session:
                    upload = UploadJob(dataset_id=dataset_id, kind="market", state="queued", phase="queued")
                    session.add(upload)
                    await session.commit()
                    upload_id = upload.id
                await _update_job(factory, job_id, phase=f"importing_{kind}", upload_job_id=upload_id)
                items, origins = await finish_file_write(asyncio.to_thread(
                    _normalized_items, imported, classes, temp,
                    unlabeled=frozenset(classified.unlabeled) if labeling is not None else frozenset(),
                ))
                # Bound synchronous ORM/path preparation between checkpoints so
                # a large market import also yields during the storage phase.
                await ingest_collected(settings.model_copy(update={"dataset_max_images": 2**31 - 1,
                                       "ingest_batch_size": min(settings.ingest_batch_size, 256)}),
                                       factory, upload_id, items, source_rel_paths=origins)
            async with factory() as session:
                stored = (await session.execute(stored_query)).all()
                if labeling is None and len(stored) > len(existing):
                    listing = await session.scalar(select(MarketListing).where(
                        MarketListing.dataset_id == dataset_id, MarketListing.status == "published",
                    ).with_for_update())
                    if listing:
                        listing.pending_run_id = None
                        listing.test_run_id = None
                        listing.test_state = "queued"
                        await session.commit()
        paths = {row.rel_path for row in stored} if pending else existing
        for path in pending.keys() - paths:
            classified.excluded[path] = "broken_image"
        if labeling is not None:
            report["labeling"] = {"images": len(stored), "added": len(paths - existing)}
        else:
            report[kind] = {"images": len(stored), "annotations": sum(row.box_count for row in stored),
                            "empty": sum(row.box_count == 0 for row in stored), "added": len(paths - existing)}
    report["excluded"] = [{"path": path, "reason": reason} for path, reason in sorted(classified.excluded.items())]
    report["issues"] = classified.issues
    await _update_job(factory, job_id, state="done", phase="done", report=report, upload_job_id=None)


async def run_market_import(application, job_id):
    # A transaction-scoped advisory lock is released by PostgreSQL even on a
    # process crash. Recovery may safely retry, using committed Image.rel_path.
    async with application.state.market_import_slots, application.state.engine.connect() as connection:
        async with connection.begin():
            acquired = await connection.scalar(text("SELECT pg_try_advisory_xact_lock(194282, :id)"), {"id": job_id})
            if not acquired:
                return
            try:
                await _import_locked(application, job_id)
            except asyncio.CancelledError:
                # Leave durable state for startup recovery.
                raise
            except Exception:
                logger.exception("Market import %s failed", job_id)
                await _update_job(application.state.session_factory, job_id, state="failed", phase="failed",
                                  error="불러오기에 실패했습니다. 원본 폴더와 파일을 확인한 뒤 다시 시도해 주세요.")


def enqueue_market_import(application, job_id):
    if not application.state.auto_start_jobs:
        return
    task = asyncio.create_task(run_market_import(application, job_id), name=f"market-import-{job_id}")
    application.state.job_tasks.add(task)
    task.add_done_callback(application.state.job_tasks.discard)


async def recover_market_imports(application):
    async with application.state.session_factory() as session:
        ids = list(await session.scalars(select(MarketImportJob.id).where(MarketImportJob.state.in_(["queued", "running"]))))
    for job_id in ids:
        enqueue_market_import(application, job_id)
