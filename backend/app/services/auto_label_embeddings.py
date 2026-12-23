"""Local CLIP text features for the browser's open-vocabulary detector."""

import json
import re
from functools import lru_cache
from pathlib import Path


def _tokens(prompt: str, vocab: dict, ranks: dict) -> list[int]:
    # resolve_classes only admits lower-case ASCII prompts, at most 64 characters.
    ids = [vocab["<|startoftext|>"]]
    for word in re.findall(r"[a-z]+|[0-9]|[-_]", prompt):
        parts = [*word[:-1], word[-1] + "</w>"]
        while len(parts) > 1:
            pairs = zip(parts, parts[1:])
            pair = min((p for p in pairs if p in ranks), key=ranks.get, default=None)
            if pair is None:
                break
            merged = []
            for part in parts:
                if merged and (merged[-1], part) == pair:
                    merged[-1] += part
                else:
                    merged.append(part)
            parts = merged
        ids.extend(vocab[p] for p in parts)
    ids.append(vocab["<|endoftext|>"])
    return ids + [0] * (77 - len(ids))


@lru_cache(maxsize=1)
def _load(path: Path):
    import torch

    files = {"vocab": ""}
    model = torch.jit.load(str(path), map_location="cpu", _extra_files=files).eval()
    vocab, merges = json.loads(files["vocab"])
    return model, vocab, {tuple(pair): i for i, pair in enumerate(merges)}


@lru_cache(maxsize=16)
def embeddings(path: Path, prompts: tuple[str, ...]) -> list[list[float]]:
    import torch

    model, vocab, ranks = _load(path)
    tokens = torch.tensor([_tokens(p, vocab, ranks) for p in prompts])
    with torch.inference_mode():
        vectors = model.encode_text(tokens)
        if vectors.shape != (len(prompts), 512) or not torch.isfinite(vectors).all():
            raise ValueError("Invalid text features")
        return torch.nn.functional.normalize(vectors).tolist()
