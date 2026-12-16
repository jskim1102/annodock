"""Administrator catalogs from direct media in the NAS store and labeling folders."""
import base64
import os
from collections import defaultdict
from functools import lru_cache
from pathlib import Path
from unicodedata import normalize

from fastapi import HTTPException

from app.services.derive import ImageDecodeError
from app.services.market_categories import NUMBER, STORE, source_key
from app.services.market_import import _directory, _source_roots, _visible_folder, source_folders
from app.services.market_preview import _file, source_thumbnail

LABELING = "[2]_labeling"
VIDEO_EXTENSIONS = ("mp4", "avi", "mov", "mkv", "webm", "m4v", "mpg", "mpeg", "wmv", "mts", "m2ts", "ts")


@lru_cache(maxsize=256)
def _first_media(folder: Path, extensions: tuple[str, ...], modified_ns: int, nested: bool = False) -> str | None:
    # Some folders have hundreds of thousands of entries. One direct media file is enough.
    subfolders = []
    with os.scandir(folder) as entries:
        for entry in entries:
            if not _visible_folder(entry.name) or "\\" in entry.name:
                continue
            if os.path.splitext(entry.name)[1][1:].lower() in extensions and entry.is_file(follow_symlinks=False):
                return entry.name
            if nested and entry.is_dir(follow_symlinks=False):
                subfolders.append(entry.name)
    # A registered listing whose images sit only in class subfolders still needs a card picture.
    for name in sorted(subfolders):
        child = folder / name
        found = _first_media(child, extensions, child.stat().st_mtime_ns, True)
        if found is not None:
            return f"{name}/{found}"
    return None


@lru_cache(maxsize=128)
def _cover(file: Path, modified_ns: int) -> str:
    return "data:image/jpeg;base64," + base64.b64encode(source_thumbnail(file, (384, 240))).decode("ascii")


def store_cards(settings, listings, *, labeling=False):
    root, _ = _source_roots(settings)
    section = LABELING if labeling else STORE
    extensions = settings.allowed_image_exts + VIDEO_EXTENSIONS if labeling else settings.allowed_image_exts
    by_source = defaultdict(list)
    cards = {}
    for row in listings:
        by_source[row["source_folder"]].append(row)
        # The labeling management tab also edits drafts imported from earlier source locations.
        if labeling or row["status"] == "published":
            cards[row["id"]] = row

    try:
        for category, _ in source_folders(settings, "")[1]:
            store = root / category / section
            if not NUMBER.fullmatch(category) or store.is_symlink() or not store.is_dir():
                continue
            for path, key in source_folders(settings, f"{category}/{section}")[1]:
                folder = _directory(root, path)
                modified_ns = folder.stat().st_mtime_ns
                first = _first_media(folder, extensions, modified_ns)
                rows = by_source.get(key)
                if first is None:
                    # An unregistered folder needs direct media; a registered listing is always shown.
                    if not rows:
                        continue
                    first = _first_media(folder, extensions, modified_ns, True)
                is_image = first is not None and Path(first).suffix[1:].lower() in settings.allowed_image_exts
                if not rows:
                    original = {"id": path, "title": source_key(folder.name), "image_count": None,
                                "status": "unlisted", "preview_count": 0, "label_type": None,
                                "seller_name": "", "description": ""}
                    if labeling:
                        original["media_type"] = "image" if is_image else "video"
                    else:
                        original.update(price=None, class_names=[])
                    rows = [original]
                for row in rows:
                    if not labeling:
                        row["field"] = normalize("NFC", category)
                    if row["status"] != "published" and is_image:
                        try:
                            file = _file(folder, first)
                            row["thumbnail"] = _cover(file, file.stat().st_mtime_ns)
                        except (HTTPException, ImageDecodeError, OSError):
                            row["thumbnail"] = None
                    cards[row["id"]] = row
    except OSError as error:
        raise HTTPException(503, "NAS 마켓 원본을 읽을 수 없습니다.") from error
    return list(cards.values())
