"""Name resolution for preset and open-vocabulary classes."""

import pytest

from app.services.auto_label_embeddings import _tokens
from app.services.auto_label_names import english_name, resolve_classes


def test_mixed_names_preserve_order_and_deduplicate_across_languages():
    base = ["person", "bicycle", "truck"]
    expected = [
        {"class_id": 0, "name": "person"},
        {"class_id": 2, "name": "truck"},
        {"class_id": 3, "name": "forklift", "prompt": "forklift"},
    ]
    assert resolve_classes(["사람", "트럭", "지게차"], base) == expected
    assert resolve_classes(["Peron", " 사람 ", " TRUCK", "Forklift", "지게차", "person"], base) == expected


def test_custom_ids_count_only_unique_prompts_and_preserve_multiword_names():
    assert resolve_classes(
        ["안전모", "hard   HAT", "신호등", "소화기", "red semi-trailer", "파렛트"],
        ["traffic light"],
    ) == [
        {"class_id": 1, "name": "hard hat", "prompt": "hard hat"},
        {"class_id": 0, "name": "traffic light"},
        {"class_id": 2, "name": "fire extinguisher", "prompt": "fire extinguisher"},
        {"class_id": 3, "name": "red semi-trailer", "prompt": "red semi-trailer"},
        {"class_id": 4, "name": "pallet", "prompt": "pallet"},
    ]


def test_catalog_lookup_is_tolerant_but_unknown_korean_prompts_need_english():
    assert english_name("  헤어  드라이어 ") == "hair drier"
    assert english_name(" 미등록  태그 ") == "미등록 태그"
    assert english_name("  PERSONAL   BAG ") == "personal bag"
    with pytest.raises(ValueError, match="미등록 태그.*영어"):
        resolve_classes(["사람", "미등록 태그"], ["person"])


@pytest.mark.parametrize("names", [
    [], [""], [" "], ["123"], ["../person"], ["C:\\model"], ["truck,car"], ["<tag>"],
    ["person\n"], ["fire\textinguisher"], ["fork\x00lift"], ["a" * 65],
])
def test_invalid_names(names):
    with pytest.raises(ValueError):
        resolve_classes(names, ["person"])


def test_length_limit_applies_after_whitespace_normalization():
    name = "x" * 64
    assert resolve_classes([f" {name} "], [name]) == [{"class_id": 0, "name": name}]


def test_text_tokens_respect_merge_priority_word_ends_and_padding():
    vocab = {"<|startoftext|>": 49406, "<|endoftext|>": 49407, "a": 1, "bc</w>": 2,
             "ab</w>": 3, "-</w>": 4, "1</w>": 5}
    ranks = {("b", "c</w>"): 0, ("a", "b"): 1, ("a", "b</w>"): 2}
    ids = _tokens("abc ab-1", vocab, ranks)
    assert ids == [49406, 1, 2, 3, 4, 5, 49407] + [0] * 70
