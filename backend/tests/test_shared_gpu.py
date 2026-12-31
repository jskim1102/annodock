from pathlib import Path

from app.services import gpu_policy
from app.services import inference
from app.services import training
from scripts.smoke_train import _host_database_url


def test_shared_host_address_is_configured():
    assert _host_database_url({
        "DATABASE_URL": "postgresql+asyncpg://u:p@harness-shared-postgres:5432/annodock_test",
        "HARNESS_PG_PORT": "5345",
    }) == "postgresql+asyncpg://u:p@127.0.0.1:5345/annodock_test"


def test_recheck_training_and_preview_each_time(monkeypatch, tmp_path):
    monkeypatch.setenv("HARNESS_GPU_POLICY", "1")
    selection = iter(["GPU-1", "", "GPU-0", "GPU-1", ""])
    released, children = [], []

    class Lease:
        def close(self):
            released.append(True)

    monkeypatch.setattr(gpu_policy, "host", lambda: {
        "gpu_env": lambda **kw: {"CUDA_VISIBLE_DEVICES": next(selection)},
        "GpuLease": Lease,
    })

    def fake(cmd, **kw):
        children.append(kw["env"]["CUDA_VISIBLE_DEVICES"])
        (Path(cmd[-1]) / "0").write_bytes(b"result")
        return type("Exited", (), {"returncode": 0})

    monkeypatch.setattr(gpu_policy.subprocess, "run", fake)
    assert gpu_policy.available()
    assert not gpu_policy.available()
    assert training._vram_warnings() == []
    for _ in range(2):
        assert inference.render_prediction_file(tmp_path, tmp_path, 320) == b"result"
    assert gpu_policy.preview(tmp_path, {0: tmp_path}, 320, 0) is None
    assert children == ["GPU-0", "GPU-1"]
    assert len(released) == 3


def test_mosaic_and_training_verify_their_own_device(monkeypatch):
    monkeypatch.setenv("HARNESS_GPU_POLICY", "1")
    events = []
    monkeypatch.setattr(gpu_policy, "host", lambda: {
        "wait_for_gpu": lambda report: events.append("train"),
        "verify_torch_gpu": lambda: events.append("verify"),
        "claim_gpu": lambda: events.append("face") or "GPU-1",
    })
    gpu_policy.reserve_training()
    gpu_policy.reserve_mosaic()
    assert events == ["train", "verify", "face", "verify"]
