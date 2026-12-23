"""Export trusted local YOLO-World v2 and CLIP ViT-B/32 weights for auto-labeling."""

import argparse
import json
import os
import tempfile
from pathlib import Path

import torch

OUTPUT = Path(__file__).resolve().parents[1] / "webgpu_models"


class Detector(torch.nn.Module):
    def __init__(self, path):
        super().__init__()
        from ultralytics import YOLOWorld

        self.model = YOLOWorld(str(path)).model.float().eval()
        self.model.fuse()
        head = self.model.model[-1]
        head.nc, head.export, head.format = 16, True, "onnx"

    def forward(self, images, texts):
        return self.model.predict(images, txt_feats=texts)


def export_detector(source, scratch):
    detector = Detector(source).eval()
    inputs = (torch.zeros(1, 3, 640, 640), torch.randn(1, 16, 512))
    assert detector(*inputs).shape == (1, 20, 8400)
    path = scratch / "objects-v1.onnx"
    torch.onnx.export(detector, inputs, path, opset_version=17, dynamo=False,
                      input_names=["images", "texts"], output_names=["output0"])
    path.replace(OUTPUT / path.name)


def export_text(source, scratch):
    import clip
    from clip.simple_tokenizer import SimpleTokenizer

    model, _ = clip.load(str(source), device="cpu", jit=False)
    tokens = clip.tokenize(["forklift", "hard hat"])
    encoder = torch.jit.trace_module(model.eval(), {"encode_text": tokens})
    encoder = torch.jit.freeze(encoder, preserved_attrs=["encode_text"])
    tokenizer = SimpleTokenizer()
    vocab = json.dumps([tokenizer.encoder, list(tokenizer.bpe_ranks)])
    path = scratch / "text-v1.pt"
    torch.jit.save(encoder, str(path), _extra_files={"vocab": vocab})
    torch.testing.assert_close(torch.jit.load(str(path)).encode_text(tokens[:1]), model.encode_text(tokens[:1]))
    path.replace(OUTPUT / path.name)


if __name__ == "__main__":
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--world", type=Path)
    parser.add_argument("--clip", type=Path)
    args = parser.parse_args()
    if not args.world and not args.clip:
        parser.error("Pass --world or --clip with the path to local weights.")
    OUTPUT.mkdir(exist_ok=True)
    with tempfile.TemporaryDirectory(dir=OUTPUT) as temp, torch.no_grad():
        os.environ.update(YOLO_OFFLINE="true", YOLO_AUTOINSTALL="false", YOLO_CONFIG_DIR=temp)
        for source, export in [(args.world, export_detector), (args.clip, export_text)]:
            if source:
                export(source.resolve(strict=True), Path(temp))
