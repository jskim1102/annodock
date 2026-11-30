"""Trusted Ultralytics preset model names exposed by the trainer."""

from __future__ import annotations


PRESET_MODELS: tuple[str, ...] = (
    "yolo26n.pt",
    "yolo26s.pt",
    "yolo26m.pt",
    "yolo26l.pt",
    "yolo26x.pt",
)
SEGMENTATION_MODELS: tuple[str, ...] = tuple(f"yolo26{size}-seg.pt" for size in "nsmlx")


def is_preset(name: str, label_type: str | None = None) -> bool:
    """Return whether *name* is one of the trusted official presets."""
    if label_type == "bbox":
        return name in PRESET_MODELS
    if label_type == "polygon":
        return name in SEGMENTATION_MODELS
    return name in (*PRESET_MODELS, *SEGMENTATION_MODELS)


def list_all_models(label_type: str = "bbox") -> list[dict[str, str | float | None]]:
    """Return the preset-only model list used by API and UI callers."""
    return [
        {"name": name, "type": "preset", "size_mb": None}
        for name in (SEGMENTATION_MODELS if label_type == "polygon" else PRESET_MODELS)
    ]
