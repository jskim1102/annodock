"""Compare normalized studio labels without rasterizing small shapes."""

from collections import defaultdict
from itertools import product

import numpy as np

SAME_IOU = 0.95 - 1e-12  # Allow round-off at the inclusive boundary.


def _bounds(box):
    """Match the editor's edge clipping without changing the stored labels."""
    cx, cy, w, h = box["cx"], box["cy"], box["w"], box["h"]
    if box.get("points") or (w / 2 <= cx <= 1 - w / 2 and h / 2 <= cy <= 1 - h / 2):
        return cx, cy, w, h
    left, right = max(0, cx - w / 2), min(1, cx + w / 2)
    top, bottom = max(0, cy - h / 2), min(1, cy + h / 2)
    return (left + right) / 2, (top + bottom) / 2, right - left, bottom - top


def _unaltered(base, submitted):
    """Pair each original once, allowing pixel conversion noise on every coordinate."""
    if base == submitted:
        return {i: i for i in range(len(base))}
    tolerance = 1e-9
    # Index four coordinates, checking adjacent cells only near a cell boundary.
    scale = 1e7
    groups = defaultdict(dict)
    for i, box in enumerate(base):
        coords = box.get("points") or _bounds(box)
        cell = tuple(round(value * scale) for value in coords[:4])
        groups[box["class_id"], len(coords), cell][i] = coords
    matches = {}
    for j, box in enumerate(submitted):
        coords = box.get("points") or _bounds(box)
        cells = [range(round((v - tolerance) * scale), round((v + tolerance) * scale) + 1) for v in coords[:4]]
        for cell in product(*cells):
            group = groups.get((box["class_id"], len(coords), cell))
            if not group:
                continue
            for i, other in group.items():
                if all(abs(a - b) <= tolerance for a, b in zip(coords, other)):
                    matches[j] = i
                    del group[i]
                    break
            if j in matches:
                break
    return matches


def has_new_empty_boxes(base: list[dict], boxes: list[dict]) -> bool:
    empty = [box for box in boxes if not box["w"] or not box["h"]]
    if not empty:
        return False
    originals = [box for box in base if not box["w"] or not box["h"]]
    return len(empty) > len(originals) or len(_unaltered(originals, empty)) != len(empty)


def exceeds_limits(base: list[dict], boxes: list[dict]) -> bool:
    if len(boxes) - len(base) > 500:
        return True
    vertices = sum(len(box.get("points") or ()) // 2 for box in boxes)
    if len(boxes) <= 500 and vertices <= 10_000:
        return False
    unchanged = _unaltered(base, boxes)
    vertices -= sum(len(boxes[j].get("points") or ()) // 2 for j in unchanged)
    return len(boxes) - len(unchanged) > 500 or vertices > 10_000


def _edges(vertices, flip):
    x, y = vertices.T[::-1] if flip else vertices.T
    end_x, end_y = np.roll(x, -1), np.roll(y, -1)
    keep = x != end_x
    dx = (end_x - x)[keep]
    return np.array([np.minimum(x, end_x)[keep], np.maximum(x, end_x)[keep],
                     x[keep], y[keep], dx, (end_y - y)[keep], np.sign(dx)])


def _intersections(first, others, owners, count):
    """Integrate winding(A) * winding(B) by summing signed areas under min(edge A, edge B)."""
    result = np.zeros(count)
    bx, b_end, bx0, by0, bdx, bdy, bs = others
    ax, a_end, ax0, ay0, adx, ady, signs = first
    # Only expand edge pairs with a shared x span, in bounded batches.
    step = max(1, 131072 // len(bx))
    for k in range(0, len(ax), step):
        i, j = np.nonzero((ax[k:k + step, None] < b_end) & (a_end[k:k + step, None] > bx))
        i += k
        left = np.maximum(ax[i], bx[j])
        width = np.minimum(a_end[i], b_end[j]) - left
        a = ay0[i] + ((left - ax0[i]) / adx[i]) * ady[i]
        b = by0[j] + ((left - bx0[j]) / bdx[j]) * bdy[j]
        end_a = a + (width / adx[i]) * ady[i]
        end_b = b + (width / bdx[j]) * bdy[j]
        area = np.minimum(a, b) + np.minimum(end_a, end_b)
        # When the lower edge switches, add the triangle above the trapezoid.
        d, e = a - b, end_a - end_b
        crossing = d * e < 0
        area[crossing] += (d[crossing] * e[crossing]) / -np.abs(d[crossing] - e[crossing])
        result += np.bincount(owners[j], weights=area * width * signs[i] * bs[j], minlength=count)
    return np.abs(result) / 2


def _ious(left, right=None):
    """Compare only intersecting bounding boxes, once per pair for duplicate checks."""
    duplicates = right is None
    if duplicates:
        right = left
    result = np.zeros((len(left), len(right)))
    if not left or not right:
        return result
    ax, ay, aw, ah = np.array([_bounds(b) for b in left]).T[:, :, None]
    bx, by, bw, bh = np.array([_bounds(b) for b in right]).T
    width = np.minimum(np.minimum(aw, bw), (aw + bw) / 2 - np.abs(ax - bx))
    height = np.minimum(np.minimum(ah, bh), (ah + bh) / 2 - np.abs(ay - by))
    possible = (width > 0) & (height > 0)
    if duplicates:
        classes = [box["class_id"] for box in left]
        possible = np.triu(possible, 1) & np.equal.outer(classes, classes)
    if not possible.any():
        return result
    if not left[0].get("points"):
        area = width * height
        np.divide(area, aw * ah + bw * bh - area, out=result, where=possible)
    else:
        # Share edge arrays and self-intersections when both sides are the same set.
        boxes = left if duplicates else left + right
        rows, columns = possible.any(axis=1), possible.any(axis=0)
        needed = rows | columns if duplicates else np.concatenate((rows, columns))
        paths = {i: np.asarray(boxes[i]["points"], dtype=float).reshape(-1, 2) for i in np.flatnonzero(needed)}
        # The shorter axis limits the number of overlapping sawtooth edges.
        dx, dy = np.abs(np.diff(np.concatenate(list(paths.values())), axis=0)).sum(axis=0)
        edges = {i: _edges(path, dy < dx) for i, path in paths.items()}
        areas = np.zeros(len(boxes))
        for i, e in edges.items():
            areas[i] = _intersections(e, e, np.zeros(e.shape[1], dtype=int), 1)[0]
        if duplicates:
            # Only near-equal areas can be duplicates.
            possible &= np.minimum(areas[:, None], areas) >= SAME_IOU * np.maximum(areas[:, None], areas)
        for i in np.flatnonzero(possible.any(axis=1)):
            indices = np.flatnonzero(possible[i])
            targets = indices if duplicates else indices + len(left)
            parts = [edges[j] for j in targets]
            owners = np.repeat(np.arange(len(parts)), [e.shape[1] for e in parts])
            overlap = _intersections(edges[i], np.concatenate(parts, axis=1), owners, len(parts))
            result[i, indices] = overlap / (areas[i] + areas[targets] - overlap)
        result[result < 1e-12] = 0
        np.minimum(result, 1, out=result)
    return result + result.T if duplicates else result


def label_diff(base: list[dict], submitted: list[dict]) -> list[dict]:
    """Match unchanged shapes first, then the strongest remaining overlaps."""
    original = _unaltered(base, submitted)
    matches = {j: ("same", base[i]) for j, i in original.items()}
    used = set(original.values())
    pending = [j for j in range(len(submitted)) if j not in matches]
    edits = [submitted[j] for j in pending]
    overlaps = _ious(base, edits)
    unchanged = set(matches)
    if edits and base:
        same = overlaps >= SAME_IOU
        same &= np.equal.outer([b["class_id"] for b in base], [b["class_id"] for b in edits])
        unchanged.update(pending[j] for j in np.flatnonzero(same.any(axis=0)))
        # An extra copy of an original gets no credit, even though its pair is taken.
        overlaps[list(used)] = 0
        i, j = np.nonzero(overlaps)
        order = np.lexsort((-overlaps[i, j], ~same[i, j]))
        for old, new in zip(i[order], j[order]):
            index = pending[new]
            if old not in used and index not in matches:
                matches[index] = ("same" if same[old, new] else "changed", base[old])
                used.add(old)
            if len(used) == len(base) or len(matches) == len(submitted):
                break

    # Prefer the matched edit over an extra copy, regardless of input order.
    for j in pending:
        matches.setdefault(j, ("added", None))
    counted = set()
    if len(unchanged) < len(submitted):
        duplicates = _ious(edits) >= SAME_IOU
        positions = {j: k for k, j in enumerate(pending)}
        seen = np.array([j in unchanged for j in pending])
        for j in matches:
            if j not in unchanged and not np.any(duplicates[positions[j]] & seen):
                counted.add(j)
                seen[positions[j]] = True

    diff = [None] * len(submitted)
    for j, (kind, old) in matches.items():
        diff[j] = {"kind": kind, "base": old, "submitted": submitted[j], "counted": j in counted}
    for i, box in enumerate(base):
        if i not in used:
            diff.append({"kind": "deleted", "base": box, "submitted": None, "counted": False})
    return diff
