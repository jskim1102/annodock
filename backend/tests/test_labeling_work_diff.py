import math
import random
from collections import defaultdict
from itertools import combinations, pairwise

import pytest

from app.routers.annotations import BoxInput
from app.services.labeling_diff import label_diff


def shape(polygon, *, cx=0.5, width=0.4, category=0):
    left, right = cx - width / 2, cx + width / 2
    return BoxInput(
        class_id=category, cx=cx, cy=0.5, w=width, h=0.4,
        points=[left, 0.3, right, 0.3, right, 0.7, left, 0.7] if polygon else None,
    ).model_dump()


@pytest.mark.parametrize("polygon", [False, True], ids=["bbox", "polygon"])
def test_counting_rules_and_review_pairs(polygon):
    original = shape(polygon)
    added = shape(polygon, cx=0.1, width=0.1)
    shifted = shape(polygon, cx=0.501)
    changed = shape(polygon, width=0.3)
    for base, submitted, expected in [
        ([], [], []),
        ([original], [original], [("same", False)]),
        ([original], [added, original], [("added", True), ("same", False)]),
        ([original], [shape(polygon, category=1)], [("changed", True)]),
        ([original], [changed], [("changed", True)]),
        ([original], [shifted], [("same", False)]),
        ([original], [shape(polygon, width=0.38)], [("same", False)]),  # exactly 0.95
        ([original], [shape(polygon, width=0.3799)], [("changed", True)]),
        ([original], [], [("deleted", False)]),
        ([], [original, shifted], [("added", True), ("added", False)]),
        ([], [original, shape(polygon, category=1)], [("added", True), ("added", True)]),
        ([original], [shifted, original], [("added", False), ("same", False)]),
        ([original], [changed, changed], [("changed", True), ("added", False)]),
        ([original], [shape(polygon, width=0.299), changed], [("added", False), ("changed", True)]),
        ([original, added], [added, original], [("same", False), ("same", False)]),
    ]:
        diff = label_diff(base, submitted)
        assert [(item["kind"], item["counted"]) for item in diff] == expected
        assert [item["submitted"] for item in diff if item["submitted"]] == submitted


def test_concave_polygon_overlap_uses_interior_and_handles_crossings():
    def polygon(points):
        return BoxInput(class_id=1, points=points).model_dump()

    original = polygon([0, 0, 1, 0, 1, 1, 0.5, 0.5, 0, 1])
    reversed_shape = polygon([0, 1, 0.5, 0.5, 1, 1, 1, 0, 0, 0])
    crossed = polygon([0, 0, 0.5, 0.5, 1, 0, 1, 1, 0, 1])
    assert label_diff([original], [reversed_shape])[0]["kind"] == "same"
    assert label_diff([original], [crossed])[0]["counted"]


def _sweep_iou(first: list[float], second: list[float]) -> float:
    # Sweep horizontal strips. Between vertices and edge crossings both
    # widths are linear, so the midpoint gives the exact area of each strip.
    starts, ends = defaultdict(list), defaultdict(list)
    for mask, points in ((1, first), (2, second)):
        vertices = list(zip(points[::2], points[1::2]))
        for index, ((x, y), (end_x, end_y)) in enumerate(pairwise(vertices + vertices[:1])):
            if y == end_y:
                continue
            key = mask, index
            starts[min(y, end_y)].append((key, (x, y, end_x, end_y, mask)))
            ends[max(y, end_y)].append(key)

    active = {}
    intersection = union = 0.0
    for low, high in pairwise(sorted(starts.keys() | ends.keys())):
        for key in ends[low]:
            del active[key]
        active.update(starts[low])
        spans = []
        for x, y, end_x, end_y, mask in active.values():
            bottom = x + (low - y) / (end_y - y) * (end_x - x)
            top = x + (high - y) / (end_y - y) * (end_x - x)
            spans.append((bottom, top, mask))

        cuts = {0.0, 1.0}
        for (a, b, _), (c, d, _) in combinations(spans, 2):
            if (a - c) * (b - d) < 0:
                cuts.add((a - c) / ((a - c) - (b - d)))
        for start, stop in pairwise(sorted(cuts)):
            mid = (start + stop) / 2
            height = (stop - start) * (high - low)
            inside = 0
            previous = 0.0
            for x, mask in sorted((a + mid * (b - a), mask) for a, b, mask in spans):
                if inside:
                    union += (x - previous) * height
                    if inside == 3:
                        intersection += (x - previous) * height
                inside ^= mask
                previous = x
    return intersection / union if union else 0.0


def test_polygon_overlap_matches_original_sweep():
    from app.services.labeling_diff import _ious

    randomizer = random.Random(11)

    def blob():
        cx = randomizer.uniform(0.3, 0.7)
        n = randomizer.randint(3, 35)
        angles = [math.tau * i / n for i in range(n)]
        if randomizer.choice([True, False]):
            angles.reverse()
        points = []
        for angle in angles:
            r = randomizer.uniform(0.09, 0.29)
            points.extend((cx + r * math.cos(angle), 0.5 + r * math.sin(angle)))
        return BoxInput(class_id=0, points=points).model_dump()

    left, right = [blob() for _ in range(20)], [blob() for _ in range(20)]
    actual = _ious(left, right)
    for i, a in enumerate(left):
        for j, b in enumerate(right):
            assert actual[i, j] == pytest.approx(_sweep_iou(a["points"], b["points"]), abs=1e-12)


def test_one_polygon_with_ten_thousand_sawtooth_vertices():
    from time import perf_counter

    def saw(offset):
        points = []
        for i in range(9998):
            points.extend((offset + (0.8 if i % 2 else 0.2), 0.1 + 0.8 * i / 9997))
        points.extend((offset + 0.1, 0.9, offset + 0.1, 0.1))
        return BoxInput(class_id=0, points=points).model_dump()

    first, second = saw(0), saw(0.05)
    started = perf_counter()
    result, = label_diff([first], [second])
    elapsed = perf_counter() - started
    print(f"10,000 x 10,000 sawtooth comparison {elapsed:.3f}s")
    assert result["kind"] == "changed" and result["counted"]
    assert elapsed < 5


def test_same_horizontal_position_does_not_require_all_pairs():
    from time import perf_counter
    from app.services.labeling_diff import _unaltered

    base = [dict(shape(False, width=0.1), cy=0.25 + i / 6000) for i in range(3000)]
    submitted = [{**box, "cy": box["cy"] + 0.9e-9} for box in reversed(base)]
    started = perf_counter()
    matches = _unaltered(base, submitted)
    elapsed = perf_counter() - started
    print(f"3,000 vertically aligned boxes matched in {elapsed:.4f}s")
    assert matches == {i: 2999 - i for i in range(3000)}
    assert elapsed < 0.1
