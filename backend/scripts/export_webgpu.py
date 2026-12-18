"""Export the local YOLO detection presets for browser-side ONNX Runtime WebGPU.

Run from backend/ with the project's Python environment and trusted weights/*.pt.
To prepare the conversion-only dependencies in an isolated directory, use

    deps=$(mktemp -d)
    .venv/bin/python -m pip install --target "$deps" --no-deps onnx==1.17.0 protobuf==5.29.6
    PYTHONPATH="$deps" .venv/bin/python -m scripts.export_webgpu

Use --model yolo26n.pt for just one preset. Export runs offline after setup.
The client letterboxes RGB images to 640x640 and provides normalized float32 NCHW.
Each output row contains x1, y1, x2, y2 in letterboxed pixels, confidence, class ID.
"""

from __future__ import annotations

import argparse
import os
import shutil
import tempfile
from pathlib import Path

from app.inference.models_dir import PRESET_MODELS


BACKEND_ROOT = Path(__file__).resolve().parents[1]
WEIGHTS = (BACKEND_ROOT / "weights").resolve()
OUTPUT = BACKEND_ROOT / "webgpu_models"


def _validate(path: Path) -> None:
    import onnx

    model = onnx.load(path, load_external_data=False)
    onnx.checker.check_model(model)
    metadata = {entry.key: entry.value for entry in model.metadata_props}
    if metadata.get("end2end") != "True" or metadata.get("task") != "detect":
        raise ValueError("Expected a YOLO end-to-end detection model")
    if any(t.data_location == onnx.TensorProto.EXTERNAL for t in model.graph.initializer):
        raise ValueError("Browser models must be self-contained")
    image, = model.graph.input
    detections, = model.graph.output
    for tensor, name, expected in (
        (image, "images", [1, 3, 640, 640]),
        (detections, "output0", [1, 300, 6]),
    ):
        spec = tensor.type.tensor_type
        shape = [dim.dim_value for dim in spec.shape.dim]
        if tensor.name != name or spec.elem_type != onnx.TensorProto.FLOAT or shape != expected:
            raise ValueError(f"Expected {name} float32 {expected}, received {tensor}")


def main() -> None:
    parser = argparse.ArgumentParser(description="Export trusted presets to backend/webgpu_models/")
    parser.add_argument("--model", action="append", choices=PRESET_MODELS, help="Repeat for a subset")
    args = parser.parse_args()
    if OUTPUT.is_symlink() or OUTPUT.resolve() == WEIGHTS:
        raise ValueError("Expected a separate webgpu_models directory")
    OUTPUT.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=BACKEND_ROOT, prefix=".onnx-") as scratch:
        os.environ.update(YOLO_OFFLINE="true", YOLO_AUTOINSTALL="false", YOLO_CONFIG_DIR=scratch)
        from ultralytics import YOLO

        for name in args.model or PRESET_MODELS:
            source = WEIGHTS / name
            if source.is_symlink() or not source.is_file():
                raise FileNotFoundError(f"Missing trusted local preset {name}")
            # Ultralytics writes exports beside its checkpoint. Work on a private copy
            # and atomically publish only a checked graph, leaving weights read-only.
            local = Path(scratch) / name
            shutil.copyfile(source, local)
            model = YOLO(str(local))
            exported = Path(model.export(
                format="onnx", device="cpu", imgsz=640, batch=1, half=False, dynamic=False,
                opset=17, simplify=False, nms=False, max_det=300,
            ))
            _validate(exported)
            destination = OUTPUT / local.with_suffix(".onnx").name
            exported.replace(destination)
            print(f"Published {destination.name} ({destination.stat().st_size:,} bytes)", flush=True)


if __name__ == "__main__":
    main()
