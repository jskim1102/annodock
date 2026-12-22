"""Materialize an isolated Ultralytics work directory for one run."""

from __future__ import annotations

import os
import shutil
from errno import EXDEV
from collections import Counter
from pathlib import Path
from typing import Mapping, Sequence

import yaml

from app.services.split import AnnotationSnapshot, ImageSnapshot
from app.services.quota import path_tree_bytes
from app.services.labels import yolo_line


# Files are named by run_images.id: "<id>" (inference input) and "<id>.thumb".
INFERENCE_ARCHIVE = "inference-images"


def _safe_segment(value: str, *, field: str) -> str:
    if (
        not value
        or value in {".", ".."}
        or "/" in value
        or "\\" in value
        or "\x00" in value
        or Path(value).name != value
    ):
        raise ValueError(f"unsafe {field}: {value!r}")
    return value


def _mkdir(path: Path, *, parents: bool = False) -> None:
    if path.is_symlink():
        raise ValueError(f"symbolic directory is not allowed: {path}")
    path.mkdir(parents=parents, exist_ok=True)
    if path.is_symlink() or not path.is_dir():
        raise ValueError(f"real directory is required: {path}")


def _label_text(
    annotations: Sequence[AnnotationSnapshot],
    class_id_remap: Mapping[int, int],
) -> str:
    return "".join(
        yolo_line(class_id_remap[annotation.class_id],
                  annotation.points or (annotation.cx, annotation.cy, annotation.w, annotation.h))
        for annotation in annotations
    )


def _target_stems(
    images: Sequence[ImageSnapshot],
    counts: Counter[str],
) -> dict[int, str]:
    targets: dict[int, str] = {}
    used: set[str] = set()
    for image in images:
        stem = _safe_segment(image.stem, field="image stem")
        base = f"{stem}-{image.id}" if counts[image.stem] > 1 else stem
        target = base
        if target in used:
            target = f"{base}-{image.id}"
        used.add(target)
        targets[image.id] = target
    return targets


def _link_or_copy(source: Path, target: Path) -> None:
    if not source.is_file():
        raise FileNotFoundError(f"original image is missing: {source}")
    try:
        os.link(source, target)
    except OSError as error:
        if error.errno != EXDEV:
            raise
        shutil.copy2(source, target)


def build_run_directory(
    out_dir: str | Path,
    assignments: Mapping[str, Sequence[ImageSnapshot]],
    class_names: Mapping[int, str],
    *,
    split_mode: str,
    archive_ids: Mapping[int, int] | None = None,
) -> Path:
    """Create hardlinked images, regenerated labels, and data.yaml.

    ``archive_ids`` maps image id to run_images id. Those images (and their
    thumbnails) are also linked into ``workdir/inference-images`` so the
    result viewer keeps working after the datasets are deleted.
    """
    # Dataset class IDs follow the project-wide catalog and may be sparse
    # after selected-class extraction. Ultralytics files require dense IDs.
    source_class_ids = sorted(class_names)
    class_id_remap = {
        source_class_id: dense_class_id
        for dense_class_id, source_class_id in enumerate(source_class_ids)
    }
    root = Path(out_dir)
    workdir = root / "workdir"
    images_root = workdir / "images"
    labels_root = workdir / "labels"
    artifacts = root / "artifacts"
    for directory, parents in (
        (root, True),
        (workdir, False),
        (images_root, False),
        (labels_root, False),
        (artifacts, False),
    ):
        _mkdir(directory, parents=parents)

    stem_counts = Counter(
        image.stem for images in assignments.values() for image in images
    )
    for split, images in assignments.items():
        if not images:
            continue
        split_name = _safe_segment(split, field="split")
        image_dir = images_root / split_name
        label_dir = labels_root / split_name
        _mkdir(image_dir)
        _mkdir(label_dir)
        target_stems = _target_stems(images, stem_counts)
        for image in images:
            _safe_segment(image.filename, field="image filename")
            # Snapshot metadata keeps the uploaded name; the selected training
            # file may instead be its JPEG derivative.
            suffix = image.file_path.suffix
            target_stem = target_stems[image.id]
            _link_or_copy(image.file_path, image_dir / f"{target_stem}{suffix}")
            (label_dir / f"{target_stem}.txt").write_text(
                _label_text(image.annotations, class_id_remap),
                encoding="utf-8",
            )

    if archive_ids is not None:
        archive = workdir / INFERENCE_ARCHIVE
        _mkdir(archive)
        for image in assignments.get("test" if split_mode == "3way" else "valid", ()):
            run_image_id = archive_ids[image.id]
            _link_or_copy(image.file_path, archive / str(run_image_id))
            if image.thumb_path is not None and image.thumb_path.is_file():
                _link_or_copy(image.thumb_path, archive / f"{run_image_id}.thumb")

    payload: dict[str, object] = {
        "path": str(workdir.resolve()),
        "train": "images/train",
        "val": "images/valid",
    }
    if split_mode == "3way":
        payload["test"] = "images/test"
    payload["names"] = {
        class_id_remap[source_class_id]: class_names[source_class_id]
        for source_class_id in source_class_ids
    }
    data_yaml = workdir / "data.yaml"
    data_yaml.write_text(
        yaml.safe_dump(payload, allow_unicode=True, sort_keys=False),
        encoding="utf-8",
    )
    return data_yaml


def collect_run_artifacts(
    out_dir: str | Path,
    *,
    sources: Mapping[str, Path] | None = None,
    keep_checkpoints: bool = True,
) -> int:
    """Publish known trainer outputs and return their exact persisted bytes."""

    root = Path(out_dir)
    if root.is_symlink():
        raise ValueError(f"symbolic run directory is not allowed: {root}")
    artifacts = root / "artifacts"
    _mkdir(artifacts, parents=True)
    train_dir = root / "workdir" / "train"
    conventional = {
        "best.pt": train_dir / "weights" / "best.pt",
        "last.pt": train_dir / "weights" / "last.pt",
        "results.csv": train_dir / "results.csv",
    }
    candidates = {**conventional, **(sources or {})}
    for name, source in candidates.items():
        _safe_segment(name, field="artifact name")
        target = artifacts / name
        if source == target:
            continue
        if source.is_symlink():
            raise ValueError(f"symbolic artifact is not allowed: {source}")
        if source.is_file():
            os.replace(source, target)

    weights_dir = train_dir / "weights"
    if keep_checkpoints and weights_dir.is_dir() and not weights_dir.is_symlink():
        for checkpoint in weights_dir.glob("epoch*.pt"):
            if checkpoint.is_symlink():
                raise ValueError(
                    f"symbolic artifact is not allowed: {checkpoint}"
                )
            if checkpoint.is_file():
                os.replace(checkpoint, artifacts / checkpoint.name)
    return path_tree_bytes(artifacts)
