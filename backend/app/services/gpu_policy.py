"""GPU selection at job start. The web server never initializes CUDA on a shared host."""
from __future__ import annotations

import json
import os
import runpy
import subprocess
import sys
import tempfile
from functools import lru_cache
from pathlib import Path

BACKEND = Path(__file__).resolve().parents[2]


def managed() -> bool:
    return bool(os.getenv("HARNESS_GPU_POLICY") or os.getenv("HARNESS_PINNED_GPU"))


@lru_cache(maxsize=1)
def host():
    # The Docker overlay mounts the same trusted helper as the systemd services.
    root = Path("/home/kim") if os.getenv("HARNESS_PINNED_GPU") else Path.home()
    return runpy.run_path(str(root / "harness/engine/host.py"))


def available() -> bool:
    if managed():
        return bool(host()["gpu_env"]()["CUDA_VISIBLE_DEVICES"])
    import torch
    return torch.cuda.is_available()


def reserve_training():
    if managed():
        policy = host()
        policy["wait_for_gpu"](lambda label: print(f"[harness] {label}", flush=True))
        policy["verify_torch_gpu"]()


def reserve_mosaic():
    if managed():
        policy = host()
        if policy["claim_gpu"]():
            policy["verify_torch_gpu"]()


def preview(model: Path, paths: dict[int, Path], imgsz: int, selected: int | None, *, single=False):
    """Run each CUDA preview in a fresh process. An occupied host keeps the CPU path."""
    policy = host()
    lease = policy["GpuLease"]()
    try:
        uuid = policy["gpu_env"](min_mib=4096, lease=lease)["CUDA_VISIBLE_DEVICES"]
        if not uuid:
            return None
        with tempfile.TemporaryDirectory(prefix="annodock-preview-") as folder:
            payload = [str(model.resolve()), {key: str(path.resolve()) for key, path in paths.items()},
                       imgsz, selected, single]
            result = subprocess.run(
                [sys.executable, "-m", "app.services.gpu_policy", folder],
                input=json.dumps(payload).encode(), cwd=BACKEND, timeout=120,
                env={**os.environ, "CUDA_VISIBLE_DEVICES": uuid},
            )
            if result.returncode:
                return None
            return {int(p.name): p.read_bytes() for p in Path(folder).iterdir()} or None
    except (OSError, subprocess.TimeoutExpired):
        return None
    finally:
        lease.close()


def _run_preview(folder: Path):
    host()["verify_torch_gpu"]()
    from app.services.inference import _render_batch, _render_file

    model, items, size, selected, single = json.load(sys.stdin)
    paths = {int(key): Path(path) for key, path in items.items()}
    if single:
        outputs = {0: _render_file(Path(model), paths[0], size, "cuda")}
    else:
        outputs = _render_batch(Path(model), paths, size, selected, True)
    for key, data in outputs.items():
        (folder / str(key)).write_bytes(data)


if __name__ == "__main__":
    _run_preview(Path(sys.argv[1]))
