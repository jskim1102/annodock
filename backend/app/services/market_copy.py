"""Copy a published listing's dataset into a project of the buyer's workspace."""

from __future__ import annotations

import asyncio
import shutil
from pathlib import Path

from fastapi import HTTPException
from sqlalchemy import func, insert, select
from sqlalchemy.exc import IntegrityError
from sqlalchemy.ext.asyncio import AsyncSession

from app.class_colors import class_color
from app.config import Settings
from app.deps import CurrentWorkspace, check_workspace_role
from app.models import (
    Annotation, Dataset, DatasetClass, Image, MarketListing, MediaObject, Project, ProjectClass,
)
from app.services.dataset_merge import _link_or_copy
from app.services.labels import yolo_line
from app.services.quota import QuotaStatus, _locked_storage
from app.services.split import training_group_key, training_source_key
from app.services.storage import contained_storage_path, create_dataset_storage, storage_relative_path
from app.services.upload_drafts import add_classes_to_project_datasets

# shortcut: the copy runs inside the request (hardlinks + bulk inserts, seconds for ~10k images);
# move it to a polled job before a listing grows past what fits in the proxy's two-minute limit.
_CHUNK = 2000
_IMAGE_COLUMNS = (
    Image.id, Image.media_object_id, Image.stem, Image.filename, Image.rel_path, Image.training_source_key,
    Image.training_group_key, Image.split, Image.width, Image.height, Image.file_path, Image.display_path,
    Image.thumb_path, Image.original_bytes, Image.display_bytes, Image.thumb_bytes, Image.has_label_source,
    Image.label_status,
)
_ANNOTATION_COLUMNS = (
    Annotation.image_id, Annotation.class_id, Annotation.cx, Annotation.cy, Annotation.w, Annotation.h,
    Annotation.points, Annotation.serialized_bytes,
)


def _conflict(code: str, message: str) -> None:
    raise HTTPException(409, detail={"code": code, "message": message})


def _link_chunk(storage_dir: Path, target: Path, rows: list) -> list[dict[str, str | None]]:
    """Hardlink (or copy) one chunk's files into the new dataset; return their storage-relative paths."""
    paths = []
    for row in rows:
        linked: dict[str, str | None] = {}
        for kind, source in (("original", row.file_path), ("display", row.display_path), ("thumbs", row.thumb_path)):
            if source is None:
                linked[kind] = None
                continue
            # The source image id keeps names unique whatever layout the source dataset has.
            destination = target / "market" / kind / f"{row.id}{Path(source).suffix}"
            _link_or_copy(contained_storage_path(storage_dir, source), destination)
            linked[kind] = storage_relative_path(storage_dir, destination)
        paths.append(linked)
    return paths


async def copy_listing_to_project(
    settings: Settings, session: AsyncSession, *, listing_id: int, workspace: CurrentWorkspace,
    project_id: int | None, project_name: str | None, dataset_name: str,
    classes: dict[str, str] | None = None,
) -> Dataset:
    """Create an ordinary, fully labeled dataset named ``dataset_name`` from the listing, in
    ``project_id`` or in a new project.

    ``classes`` maps the listing's class names the buyer wants to the names they get in the
    project; labels of the listing's other classes are left behind. ``None`` brings every class
    under its own name.

    Image files are immutable, so the copy hardlinks them; the buyer's workspace still owns (and is
    charged for) its own media objects, and either side can be deleted without touching the other.
    """

    listing = await session.scalar(select(MarketListing).where(
        MarketListing.id == listing_id, MarketListing.status == "published"))
    if listing is None:
        raise HTTPException(404, detail="데이터셋을 찾을 수 없습니다.")

    # Parent first, like every other writer: the target project, then datasets, storage accounting last.
    if project_id is not None:
        project = await session.scalar(select(Project).where(
            Project.id == project_id, Project.workspace_id == workspace.id).with_for_update())
        if project is None:
            raise HTTPException(404, detail="프로젝트를 찾을 수 없습니다.")
        if project.label_type != listing.label_type:
            _conflict("label_type_mismatch", "라벨 종류가 다른 프로젝트에는 가져올 수 없습니다.")
    else:
        check_workspace_role(workspace, "admin")
        project = Project(workspace_id=workspace.id, name=project_name, label_type=listing.label_type)
        session.add(project)
        try:
            await session.flush()
        except IntegrityError:
            await session.rollback()
            _conflict("project_name_taken", "이미 있는 프로젝트 이름입니다.")

    storage_path: Path | None = None
    try:
        # KEY SHARE: an admin deleting the listing's dataset waits for this copy; ordinary updates do not.
        source = await session.scalar(select(Dataset).where(
            Dataset.id == listing.dataset_id, Dataset.is_placeholder.is_(False), Dataset.status == "ready",
        ).with_for_update(read=True, key_share=True))
        if source is None:
            raise HTTPException(404, detail="데이터셋을 찾을 수 없습니다.")
        # A re-import by an admin may add images meanwhile; copy the snapshot seen here.
        last_id, required = (await session.execute(select(
            func.coalesce(func.max(Image.id), 0),
            func.coalesce(func.sum(Image.original_bytes + Image.display_bytes + Image.thumb_bytes), 0),
        ).where(Image.dataset_id == source.id))).one()
        if not last_id:
            _conflict("listing_empty", "가져올 이미지가 없습니다.")

        source_names = dict((await session.execute(select(DatasetClass.class_id, DatasetClass.name).where(
            DatasetClass.dataset_id == source.id))).all())
        for class_id in await session.scalars(select(Annotation.class_id).join(Image).where(
                Image.dataset_id == source.id).distinct()):
            source_names.setdefault(class_id, f"class_{class_id}")
        if classes is not None:
            unknown = sorted(set(classes) - set(source_names.values()))
            if unknown:
                raise HTTPException(422, detail=f"상품에 없는 클래스입니다: {', '.join(unknown)}")
            source_names = {class_id: classes[name] for class_id, name in source_names.items() if name in classes}

        # Classes belong to the project: match by name and append the missing ones.
        project_classes = list(await session.scalars(select(ProjectClass).where(
            ProjectClass.project_id == project.id).order_by(ProjectClass.class_id).with_for_update()))
        # A class reserved by an unfinished upload is not in the catalog yet, but holds its id and name.
        catalog = {row.class_id: row.name for row in project_classes if row.upload_dataset_id is None}
        reserved = {row.name for row in project_classes if row.upload_dataset_id is not None}
        by_name = {name: class_id for class_id, name in catalog.items()}
        next_id = max((row.class_id for row in project_classes), default=-1) + 1
        added: dict[int, str] = {}
        for _source_id, name in sorted(source_names.items()):
            if name in by_name:
                continue
            if name in reserved:
                _conflict("project_upload_active",
                          "이 프로젝트에 진행 중인 업로드가 있습니다. 업로드를 끝낸 뒤 다시 시도해 주세요.")
            session.add(ProjectClass(project_id=project.id, class_id=next_id, name=name, color=class_color(next_id)))
            by_name[name] = next_id
            added[next_id] = catalog[next_id] = name
            next_id += 1
        remap = {class_id: by_name[name] for class_id, name in source_names.items()}
        await add_classes_to_project_datasets(session, project.id, added, skip=[])

        storage = await _locked_storage(session, workspace.id)
        quota = QuotaStatus(
            used_bytes=storage.bytes_used, limit_bytes=storage.quota_limit_bytes or settings.quota_bytes_per_user,
            required_bytes=int(required), workspace_kind=workspace.kind,
        )
        if not quota.allowed:
            raise HTTPException(413, detail={
                "code": "import_quota_exceeded", "message": quota.detail,
                "required_bytes": int(required), "remaining_bytes": quota.remaining_bytes,
            })

        dataset = Dataset(workspace_id=workspace.id, project_id=project.id, name=dataset_name,
                          status="pending", storage_path="", is_purchased=True)
        session.add(dataset)
        try:
            await session.flush()
        except IntegrityError:
            # Dataset names are unique in a workspace; nothing else is pending in this flush.
            _conflict("dataset_name_taken", "이미 있는 데이터셋 이름입니다.")
        storage_path = create_dataset_storage(settings.storage_dir, dataset.id)
        dataset.storage_path = storage_relative_path(settings.storage_dir, storage_path)

        source_key = training_source_key(source.id, source.upload_group_id)
        image_count = annotation_count = cursor = 0
        while True:
            rows = (await session.execute(select(*_IMAGE_COLUMNS).where(
                Image.dataset_id == source.id, Image.id > cursor, Image.id <= last_id,
            ).order_by(Image.id).limit(_CHUNK))).all()
            if not rows:
                break
            cursor = rows[-1].id
            paths = await asyncio.to_thread(_link_chunk, settings.storage_dir, storage_path, rows)
            annotations = [annotation for annotation in (await session.execute(select(*_ANNOTATION_COLUMNS).where(
                Annotation.image_id.in_([row.id for row in rows])).order_by(Annotation.id))).all()
                if annotation.class_id in remap]
            boxes: dict[int, int] = {}
            for annotation in annotations:
                boxes[annotation.image_id] = boxes.get(annotation.image_id, 0) + 1
            media_ids = (await session.scalars(
                insert(MediaObject).returning(MediaObject.id, sort_by_parameter_order=True),
                [{"workspace_id": workspace.id, "created_by_dataset_id": dataset.id,
                  "original_bytes": row.original_bytes, "display_bytes": row.display_bytes,
                  "thumb_bytes": row.thumb_bytes} for row in rows],
            )).all()
            image_ids = (await session.scalars(
                insert(Image).returning(Image.id, sort_by_parameter_order=True),
                [{"dataset_id": dataset.id, "media_object_id": media_id, "stem": row.stem,
                  "filename": row.filename, "rel_path": row.rel_path,
                  "training_source_key": row.training_source_key or source_key,
                  "training_group_key": row.training_group_key or training_group_key(
                      row.training_source_key or source_key, filename=row.filename, rel_path=row.rel_path,
                      media_object_id=row.media_object_id),
                  "split": row.split, "width": row.width, "height": row.height,
                  "file_path": linked["original"], "display_path": linked["display"],
                  "thumb_path": linked["thumbs"], "original_bytes": row.original_bytes,
                  "display_bytes": row.display_bytes, "thumb_bytes": row.thumb_bytes,
                  "box_count": boxes.get(row.id, 0), "has_label_source": row.has_label_source,
                  # The copy carries label content, not the seller's in-progress work.
                  "label_status": "labeled" if (
                      row.label_status == "labeled" or row.has_label_source or row.id in boxes) else "unlabeled"}
                 for row, media_id, linked in zip(rows, media_ids, paths)],
            )).all()
            new_image = dict(zip((row.id for row in rows), image_ids))
            if annotations:
                await session.execute(insert(Annotation), [
                    {"image_id": new_image[annotation.image_id], "class_id": remap[annotation.class_id],
                     "cx": annotation.cx, "cy": annotation.cy, "w": annotation.w, "h": annotation.h,
                     "points": list(annotation.points) if annotation.points is not None else None,
                     "serialized_bytes": (
                         len(yolo_line(remap[annotation.class_id], annotation.points).encode())
                         if annotation.points is not None else annotation.serialized_bytes)}
                    for annotation in annotations])
            image_count += len(rows)
            annotation_count += len(annotations)

        session.add_all([DatasetClass(dataset_id=dataset.id, class_id=class_id, name=name)
                         for class_id, name in sorted(catalog.items())])
        dataset.image_count = image_count
        dataset.annotation_count = annotation_count
        dataset.class_count = len(catalog)
        dataset.status = "ready"
        project.updated_at = func.now()
        storage.bytes_used += int(required)
        await session.commit()
    except BaseException:
        try:
            await session.rollback()
        finally:
            if storage_path is not None:
                shutil.rmtree(storage_path, ignore_errors=True)
        raise
    await session.refresh(dataset)
    return dataset
