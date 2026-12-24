"""Isolated, CPU-only preparation of one YOLO detection model for the browser."""

import ast
from importlib.machinery import PathFinder
from importlib.util import find_spec
import json
from pathlib import Path
import re
import resource
import runpy
import sys
import zipfile


class InvalidModel(ValueError):
    pass


def _runtime_packages():
    """Support an operator-installed ONNX target without importing its .pth files or other modules."""
    if len(sys.argv) != 3 or find_spec("onnx") is not None:
        return ()
    package = Path(sys.argv[2])
    if package.name != "onnx" or not package.is_absolute() or not (package / "__init__.py").is_file():
        raise ImportError("ONNX installation not found")
    google = package.parent / "google"

    class Packages:
        @staticmethod
        def find_spec(fullname, path=None, target=None):
            if fullname in {"onnx", "google"}:
                return PathFinder.find_spec(fullname, [str(package.parent)])
            if fullname in {"google.protobuf", "google._upb"}:
                return PathFinder.find_spec(fullname, [str(google)])
            return None

    sys.meta_path.append(Packages)
    return (package, google / "protobuf", google / "_upb")


def class_names(value):
    if isinstance(value, dict):
        if any(type(k) not in (int, str) for k in value):
            raise InvalidModel("클래스 번호가 올바르지 않습니다.")
        by_id = {str(k): v for k, v in value.items()}
        value = [by_id.get(str(i)) for i in range(len(value))]
    if not isinstance(value, list) or not 1 <= len(value) <= 200:
        raise InvalidModel("클래스 이름이 1~200개인 YOLO 탐지 모델을 선택해 주세요.")
    if any(type(n) is not str or not n.strip() or len(n) > 255 or not n.isprintable() for n in value):
        raise InvalidModel("0부터 순서대로 지정한 클래스 이름을 확인해 주세요.")
    names = [n.strip() for n in value]
    if len(set(names)) != len(names):
        raise InvalidModel("모델에 중복된 클래스 이름이 있습니다.")
    return names


class StoredModule:
    """Data only. No checkpoint module is imported or called."""


def read_checkpoint(path):
    import torch

    with zipfile.ZipFile(path) as archive:
        entries = archive.infolist()
        if (len(entries) > 10000 or sum(f.file_size for f in entries) > 300 * 1024**2
                or any(f.filename.endswith("constants.pkl") or "/code/" in f.filename for f in entries)):
            raise InvalidModel("일반 Ultralytics 학습 가중치(.pt)를 선택해 주세요.")
    # Only the restricted tensor unpickler is used. Map module records to inert
    # containers, never to executable classes (including Ultralytics classes).
    globals_ = torch.serialization.get_unsafe_globals_in_checkpoint(path)
    if not all(name.startswith(("torch.nn.modules.", "ultralytics.nn.")) for name in globals_):
        raise InvalidModel("표준 YOLO 탐지 체크포인트만 지원합니다.")
    with torch.serialization.safe_globals([(StoredModule, name) for name in globals_]):
        checkpoint = torch.load(path, weights_only=True, map_location="cpu")
    stored = checkpoint.get("ema")
    return checkpoint["model"] if stored is None else stored


def convert_pt(source, destination):
    import torch
    torch.set_num_threads(1)
    stored = read_checkpoint(source)
    names = class_names(stored.names)
    yaml = stored.yaml
    family = re.fullmatch(r"(yolov8|yolo11|yolo26)([nsmlx])?\.yaml", Path(yaml["yaml_file"]).name)
    if not family:
        raise InvalidModel("YOLOv8, YOLO11, YOLO26 탐지 모델의 .pt 파일을 선택해 주세요.")
    size = family[2] or yaml.get("scale")
    if type(size) is not str or not re.fullmatch("[nsmlx]", size):
        raise InvalidModel("모델 크기 정보를 확인할 수 없습니다.")
    # Rebuild solely from the installed architecture and copy matching tensors.
    # No uploaded configuration, forward methods or hooks enter the new model.
    from ultralytics.nn.tasks import DetectionModel
    model = DetectionModel(f"{family[1]}{size}.yaml", nc=len(names), verbose=False)
    with torch.no_grad():
        for key, target in model.state_dict().items():
            *parts, field = key.split(".")
            node = stored
            for part in parts:
                node = node._modules[part]
            tensor = node._parameters.get(field)
            if tensor is None:
                tensor = node._buffers[field]
            if (type(tensor) not in (torch.Tensor, torch.nn.Parameter) or tensor.shape != target.shape
                    or tensor.layout != torch.strided or not torch.isfinite(tensor).all()):
                raise InvalidModel("가중치가 표준 YOLO 모델 구조와 맞지 않습니다.")
            target.copy_(tensor)
    del stored
    model.eval().fuse(verbose=False)
    head = model.model[-1]
    head.export, head.format, head.dynamic = True, "onnx", False
    torch.onnx.export(model, torch.zeros(1, 3, 640, 640), destination, input_names=["images"],
                      output_names=["output0"], opset_version=17, dynamo=False)
    return names


def inspect_onnx(path, names=None):
    import onnx
    from onnx.external_data_helper import _get_all_tensors

    model = onnx.load(path, load_external_data=False)
    if any(t.external_data or t.data_location == onnx.TensorProto.EXTERNAL for t in _get_all_tensors(model)):
        raise InvalidModel("외부 데이터 없이 하나로 저장한 ONNX 파일을 선택해 주세요.")
    onnx.checker.check_model(model)
    meta = {p.key: p.value for p in model.metadata_props}
    graph = model.graph
    if meta.get("task", "detect") != "detect" or len(graph.input) != 1 or len(graph.output) != 1:
        raise InvalidModel("입력과 출력이 하나씩인 YOLO 객체 탐지 모델만 지원합니다.")
    if names is None:
        raw = meta.get("names")
        if not raw or len(raw) > 100000:
            raise InvalidModel("클래스 이름(names)이 포함된 YOLO ONNX 파일을 선택해 주세요.")
        names = class_names(ast.literal_eval(raw))

    def dims(value):
        tensor = value.type.tensor_type
        if tensor.elem_type != onnx.TensorProto.FLOAT:
            raise InvalidModel("입력과 출력이 FP32인 ONNX 모델을 선택해 주세요.")
        return [d.dim_value if d.HasField("dim_value") else None for d in tensor.shape.dim]

    image = dims(graph.input[0])
    if len(image) != 4 or image[0] not in (None, 1) or image[1] != 3:
        raise InvalidModel("배치 크기 1의 RGB 이미지 입력이 필요합니다.")
    side = image[2] or image[3] or 640
    if any(d not in (None, side) for d in image[2:]) or not 32 <= side <= 1280:
        raise InvalidModel("한 변이 32~1280px인 정사각형 입력 모델을 선택해 주세요.")
    output = dims(graph.output[0])
    if (len(output) != 3 or output[0] not in (1, None) or
            not ((output[2] in (6, None) and 0 < (output[1] or 1) <= 33600)
                 or (output[1] in (4 + len(names), None) and 0 < (output[2] or 1) <= 33600))):
        raise InvalidModel("YOLO 탐지 출력 형식과 클래스 수가 맞지 않습니다.")
    return {"names": names, "size": side}


def main():
    resource.setrlimit(resource.RLIMIT_CPU, (100, 110))
    resource.setrlimit(resource.RLIMIT_FSIZE, (256 * 1024**2,) * 2)
    resource.setrlimit(resource.RLIMIT_CORE, (0, 0))
    resource.setrlimit(resource.RLIMIT_AS, (10 * 1024**3,) * 2)
    source, destination = Path(sys.argv[1]), Path("model.onnx")
    result_path = Path("result.json")
    # Resolve the runtime before reading untrusted data. A broken installation
    # must never be reported as a bad user file.
    try:
        packages = _runtime_packages()
        import onnx
        if source.suffix == ".pt":
            import torch
            from ultralytics.nn.tasks import DetectionModel
            torch.set_num_threads(1)
            torch.set_num_interop_threads(1)
            # Initialize cpuinfo before the kernel denies access to /proc.
            torch.backends.nnpack.is_available()
    except Exception:
        sys.exit(70)
    try:
        isolate = runpy.run_path(str(Path(__file__).with_name("auto_label_sandbox.py")))["isolate"]
        outputs = [result_path, destination] if source.suffix == ".pt" else [result_path]
        for path in outputs:
            path.touch(exist_ok=False)
        isolate(source, outputs, packages)
    except Exception:
        sys.exit(71)
    try:
        if source.suffix == ".pt":
            result = inspect_onnx(destination, convert_pt(source, destination))
        else:
            result = inspect_onnx(source)
    except InvalidModel as exc:
        result = {"error": str(exc)}
    except Exception:
        result = {"error": "가중치를 읽을 수 없습니다. 표준 YOLO 탐지 모델인지 확인해 주세요."}
    result_path.write_text(json.dumps(result), encoding="utf-8")


if __name__ == "__main__":
    main()
