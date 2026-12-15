"""Dataset market fields from the numbered NAS folders and their store directories."""
import logging
import os
import re
from collections import defaultdict
from dataclasses import dataclass, field
from pathlib import Path
from unicodedata import normalize

from fastapi import Request

NUMBER = re.compile(r"^\[(\d+)\]_(.+)$")
STORE = "[1]_store"


def source_key(name: str) -> str:
    return re.sub(r"^\[\d+\]_", "", normalize("NFC", name), count=1)


@dataclass
class MarketCategories:
    fields: list[str] = field(default_factory=list)
    by_source: dict[str, set[str]] = field(default_factory=lambda: defaultdict(set))

    def for_source(self, name: str) -> str | None:
        if "/" in name:
            category = normalize("NFC", name.split("/", 2)[1])
            return category if category in self.fields else None
        fields = self.by_source.get(source_key(name), set())
        return next(iter(fields)) if len(fields) == 1 else None


def scan_categories(configured: str, aliases: dict[str, str] | None = None) -> MarketCategories:
    categories = MarketCategories()
    if not configured.strip():
        return categories
    source = Path(configured)
    try:
        if source.is_symlink() or not source.is_dir():
            return categories
        root = source.parent if source.name == STORE else source
        scoped = NUMBER.fullmatch(root.name) and (root / STORE).is_dir()
        if scoped:
            root = root.parent
        folders = []
        with os.scandir(root) as entries:
            for entry in entries:
                match = NUMBER.fullmatch(normalize("NFC", entry.name))
                if not match or not entry.is_dir(follow_symlinks=False):
                    continue
                folder = root / entry.name
                # A flat legacy import root may also contain numbered dataset names.
                if not scoped and root.name != "annodock" and not (folder / STORE).is_dir():
                    continue
                folders.append((int(match[1]), match[0], folder))
        for _, label, folder in sorted(folders):
            if label not in categories.fields:
                categories.fields.append(label)
            categories.by_source[source_key(folder.name)].add(label)
            store = folder / STORE
            if store.is_symlink() or not store.is_dir():
                continue
            if folder == source:
                categories.by_source[source_key(STORE)].add(label)
            with os.scandir(store) as entries:
                for entry in entries:
                    if entry.is_dir(follow_symlinks=False):
                        categories.by_source[source_key(entry.name)].add(label)
                        alias = (aliases or {}).get(f"{folder.name}/{STORE}/{entry.name}")
                        if alias:
                            categories.by_source[source_key(alias)].add(label)
    except OSError:
        logging.getLogger(__name__).warning("Cannot read NAS market categories", exc_info=True)
        return MarketCategories()
    return categories


def market_categories(request: Request) -> MarketCategories:
    settings = request.app.state.settings
    return scan_categories(settings.market_nas_root or settings.market_source_root, settings.market_source_aliases)
