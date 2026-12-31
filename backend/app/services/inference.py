"""Render stored run images with a completed run's best checkpoint."""

from __future__ import annotations

import io
import logging
import threading
import warnings
from contextlib import ExitStack
from functools import lru_cache
from pathlib import Path

import cv2
import pillow_avif  # noqa: F401 - registers the Pillow AVIF plugin
import pillow_heif
import torch
from PIL import Image as PillowImage
from PIL import ImageOps
from ultralytics import YOLO
from ultralytics.engine.results import Results

from app.services import gpu_policy


pillow_heif.register_heif_opener()


class InferenceImageError(ValueError):
    """The selected stored image is not safely decodable."""


logger = logging.getLogger(__name__)
_MODEL_LOCK = threading.Lock()


def _decode_image(image_path: Path) -> PillowImage.Image:
    try:
        with warnings.catch_warnings():
            warnings.simplefilter("error", PillowImage.DecompressionBombWarning)
            with PillowImage.open(image_path) as opened:
                corrected = ImageOps.exif_transpose(opened)
                try:
                    corrected.load()
                    return corrected.convert("RGB")
                finally:
                    if corrected is not opened:
                        corrected.close()
    except Exception as error:
        raise InferenceImageError("cannot decode inference image") from error


@lru_cache(maxsize=1)
def _load_model(
    model_path: str,
    modified_ns: int,
    file_size: int,
) -> YOLO:
    # mtime and size invalidate the single-entry cache if the artifact at this
    # exact path is ever replaced.
    del modified_ns, file_size
    return YOLO(model_path)


def clear_model_cache() -> None:
    """Drop the cached checkpoint, primarily for deterministic test teardown."""

    with _MODEL_LOCK:
        _load_model.cache_clear()


def render_prediction_file(
    model_path: Path,
    image_path: Path,
    imgsz: int,
) -> bytes:
    """Return a PNG with the checkpoint's boxes and, for segmentation, masks."""

    if gpu_policy.managed():
        rendered = gpu_policy.preview(model_path, {0: image_path}, imgsz, 0, single=True)
        if rendered is not None:
            return rendered[0]
    return _render_file(model_path, image_path, imgsz, "cpu")


def _render_file(model_path, image_path, imgsz, device):
    image = _decode_image(image_path)
    try:
        resolved_model = model_path.resolve(strict=True)
        model_stat = resolved_model.stat()
        with _MODEL_LOCK:
            model = _load_model(
                str(resolved_model),
                model_stat.st_mtime_ns,
                model_stat.st_size,
            )
            results = model.predict(
                source=image,
                imgsz=imgsz,
                # Passing "cpu" makes Ultralytics hide GPUs from subsequent training requests.
                device=torch.device(device),
                verbose=False,
            )
            if len(results) != 1:
                raise RuntimeError("inference did not return exactly one result")
            rendered = results[0].plot(pil=True)
    finally:
        image.close()

    if not isinstance(rendered, PillowImage.Image):
        raise RuntimeError("inference renderer did not return a PIL image")
    try:
        output = io.BytesIO()
        rendered.save(output, "PNG", optimize=True)
        return output.getvalue()
    finally:
        rendered.close()


def _gpu_ready() -> bool:
    try:
        return torch.cuda.is_available() and torch.cuda.mem_get_info()[0] >= 4 * 1024**3
    except (OSError, RuntimeError):
        return False


def _thumbnail_result(result: Results) -> Results:
    # Plot at display resolution: expanding every segmentation mask to the
    # original image first is particularly expensive on the CPU.
    height, width = result.orig_shape
    scale = 480 / max(width, height)
    if scale >= 1:
        return result
    w, h = max(1, round(width * scale)), max(1, round(height * scale))
    boxes = result.boxes.data.clone()
    boxes[:, [0, 2]] *= w / width
    boxes[:, [1, 3]] *= h / height
    return Results(
        orig_img=cv2.resize(result.orig_img, (w, h), interpolation=cv2.INTER_AREA),
        path=result.path, names=result.names, boxes=boxes,
        # Masks remain in model coordinates. plot() scales them to orig_img.
        masks=result.masks.data if result.masks is not None else None,
    )


def _encode_result(result: Results, full_size: bool) -> bytes:
    if not full_size:
        result = _thumbnail_result(result)
    with result.plot(pil=True) as rendered, io.BytesIO() as output:
        if full_size:
            rendered.save(output, "PNG", compress_level=1)
        else:
            rendered.save(output, "JPEG", quality=87)
        return output.getvalue()


def render_prediction_batch(
    model_path: Path,
    paths: dict[int, Path],
    imgsz: int,
    selected: int | None,
    allow_gpu: bool,
) -> dict[int, bytes]:
    """Render in memory. CPU serves one image so selections can preempt pending thumbnails."""
    if allow_gpu and gpu_policy.managed():
        rendered = gpu_policy.preview(model_path, paths, imgsz, selected)
        if rendered is not None:
            return rendered
        allow_gpu = False
    return _render_batch(model_path, paths, imgsz, selected, allow_gpu)


def _render_batch(model_path, paths, imgsz, selected, allow_gpu):
    resolved = model_path.resolve(strict=True)
    stat = resolved.stat()
    first = selected if selected is not None else next(iter(paths))
    with _MODEL_LOCK, ExitStack() as stack:
        use_gpu = allow_gpu and _gpu_ready()
        images = {first: stack.enter_context(_decode_image(paths[first]))}
        pixels = images[first].width * images[first].height
        if use_gpu:
            for key, path in paths.items():
                if key == first or pixels >= 16_000_000:
                    continue
                try:
                    image = stack.enter_context(_decode_image(path))
                except InferenceImageError:
                    # A broken neighboring image must not hide the selected result.
                    continue
                pixels += image.width * image.height
                images[key] = image

        def predict(device: str, sources: dict[int, PillowImage.Image]) -> dict[int, bytes]:
            model = _load_model(str(resolved), stat.st_mtime_ns, stat.st_size)
            try:
                results = model.predict(
                    source=list(sources.values()), imgsz=imgsz,
                    # Keep padding consistent when a thumbnail is later selected alone.
                    device=torch.device(device), rect=False, verbose=False,
                )
                return {
                    key: _encode_result(result, key == selected)
                    for key, result in zip(sources, results, strict=True)
                }
            finally:
                if device == "cuda":
                    # Drop the predictor and its last batch before the next training job.
                    model.cpu()

        if use_gpu:
            try:
                return predict("cuda", images)
            except RuntimeError:
                logger.warning("GPU inference failed, retrying the first image on CPU", exc_info=True)
                _load_model.cache_clear()
            finally:
                torch.cuda.empty_cache()
        return predict("cpu", {first: images[first]})
