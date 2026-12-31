"""Mosaic faces in images; run as its own process so the GPU is released afterwards.

Reads a JSON list of [source, target] paths and prints one JSON line per image. Every target
is a new single image without metadata, also when no face was found: further frames and
embedded previews of the source are never checked, so they must not be stored. The source
file is never changed.
Model: Meta EgoBlur Gen2 face (Apache 2.0, https://www.projectaria.com/tools/egoblur/).
"""
from __future__ import annotations

import json
import os
import sys
from pathlib import Path

from PIL import Image

from app.services.derive import _decoded_rgb

MODEL = Path(__file__).resolve().parents[2] / "webgpu_models" / "ego_blur_face_gen2.jit"
# Covering something that is no face is cheaper than showing one, so the bar is low.
THRESHOLD = 0.1
# Each size finds faces that the other one misses.
LONG_SIDES = (1200, 1920)
MARGIN = 0.25
BLOCKS = 5
SAVE_OPTIONS = {
    **dict.fromkeys((".jpg", ".jpeg", ".mpo", ".webp", ".avif", ".heic", ".heif"), {"quality": 95}),
    ".tif": {"compression": "tiff_lzw"}, ".tiff": {"compression": "tiff_lzw"},
    ".jpeg2000": {"format": "JPEG2000"},
    # Raw files cannot be written; _decoded_rgb accepts a PNG under this name.
    ".dng": {"format": "PNG"},
}


def mosaic(image: Image.Image, boxes) -> Image.Image:
    # A new image, not a copy: some formats write a copied image's metadata again.
    result = Image.new("RGB", image.size)
    result.paste(image)
    for x1, y1, x2, y2 in boxes:
        dx, dy = (x2 - x1) * MARGIN, (y2 - y1) * MARGIN
        area = (max(0, int(x1 - dx)), max(0, int(y1 - dy)),
                min(image.width, int(x2 + dx) + 1), min(image.height, int(y2 + dy) + 1))
        if area[0] >= area[2] or area[1] >= area[3]:
            continue
        face = result.crop(area)
        result.paste(face.resize((BLOCKS, BLOCKS), Image.Resampling.BOX).resize(face.size, Image.Resampling.NEAREST), area)
    return result


def load_detector():
    import numpy as np
    import torch
    import torchvision  # noqa: F401 -- registers operators the model uses
    from torch.nn.functional import interpolate

    class Detector(torch.nn.Module):
        # The model returns its own TorchScript class, which Python cannot receive.
        def __init__(self, model):
            super().__init__()
            self.model = model

        def forward(self, image: torch.Tensor):
            found = self.model.inference([{"image": image}], None, False)[0]
            boxes, scores = found._pred_boxes, found._scores
            assert boxes is not None and scores is not None
            return boxes.tensor, scores

    def build(device):
        return torch.jit.script(Detector(torch.jit.load(str(MODEL), map_location="cpu").to(device)))

    device = "cuda" if torch.cuda.is_available() else "cpu"
    try:
        detector = build(device)
    except torch.OutOfMemoryError:
        device, detector = "cpu", build("cpu")

    def run(image):
        # The model expects BGR.
        pixels = torch.from_numpy(np.array(image)[:, :, ::-1].copy()).permute(2, 0, 1)[None].to(device).float()
        boxes = []
        for side in LONG_SIDES:
            scale = side / max(image.size)
            width, height = max(1, round(image.width * scale)), max(1, round(image.height * scale))
            resized = interpolate(pixels, size=(height, width), mode="bilinear", align_corners=False, antialias=True)
            found, scores = detector(resized.to(torch.uint8)[0])
            back = torch.tensor([image.width / width, image.height / height] * 2, device=found.device)
            boxes += (found[scores >= THRESHOLD] * back).tolist()
        return boxes

    def detect(image):
        nonlocal device, detector
        with torch.no_grad():
            try:
                return run(image)
            except torch.OutOfMemoryError:
                # Training may take the rest of the GPU at any time.
                torch.cuda.empty_cache()
                device, detector = "cpu", build("cpu")
                return run(image)

    return detect


def main(jobs: Path) -> None:
    from app.services.gpu_policy import reserve_mosaic

    reserve_mosaic()
    detect = load_detector()
    for source, target in json.loads(jobs.read_text(encoding="utf-8")):
        row = {"source": source, "faces": 0}
        try:
            with _decoded_rgb(Path(source), Path(source).suffix.removeprefix(".").lower()) as image:
                boxes = detect(image)
                with mosaic(image, boxes) as result:
                    result.save(target, **SAVE_OPTIONS.get(Path(target).suffix.lower(), {}))
                row["faces"] = len(boxes)
        except Exception as error:  # One unreadable image must not stop the others.
            row["error"] = str(error)
        print(json.dumps(row), flush=True)


if __name__ == "__main__":
    # The model prints warnings; keep standard output for the results.
    results = os.fdopen(os.dup(1), "w")
    os.dup2(2, 1)
    sys.stdout = results
    main(Path(sys.argv[1]))
