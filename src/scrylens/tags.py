"""Scryfall Oracle-Tag DAG index with child expansion, ancestor traversal, and non-functional filtering."""
from __future__ import annotations

import json
from pathlib import Path
from typing import Any

from .config import CachePaths

# Scryfall oracle-tag root subtrees that capture trivia/cycles/meta rather than gameplay function
NON_FUNCTIONAL_TAG_ROOTS: frozenset[str] = frozenset({
    "cycle",
    "card-names",
    "type-errata",
    "un-design",
    "digital-only-mechanics",
    "draft-signpost",
    "face-commander",
    "alt-commander",
})

NON_FUNCTIONAL_TAG_EXTRA: frozenset[str] = frozenset({
    "alliteration",
    "dnd-character",
    "multi-character-card",
    "player-spotlight",
    "namesake-spell",
    "aesthetic-counter",
    "unique-counter",
    "triggered-ability",
    "activated-ability",
    "meme",
    "fun-ruling",
    "unique-cr-reference",
})


class OracleTagIndex:
    """In-memory index over Scryfall bulk `oracle-tags.json` with hierarchy traversal."""

    def __init__(self, tags: list[dict[str, Any]]):
        self.by_id: dict[str, dict[str, Any]] = {}
        self.by_slug: dict[str, dict[str, Any]] = {}
        self.alias_to_slug: dict[str, str] = {}
        self.direct_oids_by_slug: dict[str, set[str]] = {}
        self.direct_tags_by_oid: dict[str, set[str]] = {}

        for t in tags:
            slug = (t.get("slug") or t.get("label") or "").strip().lower()
            if not slug:
                continue
            tid = t.get("id") or slug
            self.by_id[tid] = t
            self.by_slug[slug] = t
            self.alias_to_slug[slug] = slug
            label = (t.get("label") or "").strip().lower()
            if label:
                self.alias_to_slug.setdefault(label, slug)
            for al in t.get("aliases") or []:
                al_l = str(al).strip().lower()
                if al_l:
                    self.alias_to_slug.setdefault(al_l, slug)
            oids: set[str] = set()
            for x in t.get("oracle_ids") or []:
                if x:
                    oids.add(str(x))
            for x in t.get("taggings") or []:
                if isinstance(x, dict):
                    oid = x.get("oracle_id")
                    if oid:
                        oids.add(str(oid))
                elif x:
                    oids.add(str(x))
            self.direct_oids_by_slug[slug] = oids
            for oid in oids:
                self.direct_tags_by_oid.setdefault(oid, set()).add(slug)

        self._descendants_cache: dict[str, set[str]] = {}
        self._ancestors_cache: dict[str, set[str]] = {}
        self._expanded_oids_cache: dict[str, set[str]] = {}
        self._non_functional_slugs: set[str] | None = None

    def resolve_slug(self, name: str) -> str | None:
        key = name.strip().lower().replace("_", "-")
        return self.alias_to_slug.get(key)

    def ancestors_of_tag(self, name: str) -> set[str]:
        """Return all ancestor slugs (excluding self) via Scryfall `parent_ids` DAG."""
        slug = self.resolve_slug(name)
        if not slug:
            return set()
        if slug in self._ancestors_cache:
            return self._ancestors_cache[slug]
        seen: set[str] = set()
        stack: list[str] = []
        rec0 = self.by_slug.get(slug)
        if rec0:
            for pid in rec0.get("parent_ids") or []:
                par = self.by_id.get(pid)
                if par:
                    pslug = (par.get("slug") or par.get("label") or "").strip().lower()
                    if pslug and pslug != slug:
                        stack.append(pslug)
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            rec = self.by_slug.get(cur)
            if not rec:
                continue
            for pid in rec.get("parent_ids") or []:
                par = self.by_id.get(pid)
                if par:
                    pslug = (par.get("slug") or par.get("label") or "").strip().lower()
                    if pslug and pslug not in seen and pslug != slug:
                        stack.append(pslug)
        self._ancestors_cache[slug] = seen
        return seen

    def hierarchy_leakage_slugs(self, name: str) -> set[str]:
        """Return target slug, ALL descendants, ALL ancestors, AND all co-parents/ancestors of descendants."""
        slug = self.resolve_slug(name)
        if not slug:
            return set()
        descendants = self.expand_tag(slug, include_children=True)
        out = set(descendants)
        for d in descendants:
            out.update(self.ancestors_of_tag(d))
        return out

    def non_functional_slugs(self) -> set[str]:
        """Slugs under non-gameplay Scryfall root subtrees (cycles, name trivia, errata, etc.)."""
        if self._non_functional_slugs is not None:
            return self._non_functional_slugs
        bad: set[str] = set(NON_FUNCTIONAL_TAG_EXTRA)
        for root in NON_FUNCTIONAL_TAG_ROOTS:
            if root in self.by_slug:
                bad.update(self.expand_tag(root, include_children=True))
        for slug in self.by_slug:
            if slug.startswith(("cycle-", "mega-cycle-", "vanity-", "namesake-")) or slug.endswith(
                ("-character", "-reference")
            ):
                bad.add(slug)
        self._non_functional_slugs = bad
        return bad

    def functional_tags_for_oid(self, oid: str) -> set[str]:
        """Return direct Scryfall tags for `oid` excluding non-gameplay/cycle/trivia tags."""
        bad = self.non_functional_slugs()
        return {t for t in self.direct_tags_by_oid.get(oid, set()) if t not in bad}

    def expand_tag(self, name: str, include_children: bool = True) -> set[str]:
        slug = self.resolve_slug(name)
        if not slug:
            return set()
        if not include_children:
            return {slug}
        if slug in self._descendants_cache:
            return self._descendants_cache[slug]
        seen: set[str] = set()
        stack = [slug]
        while stack:
            cur = stack.pop()
            if cur in seen:
                continue
            seen.add(cur)
            rec = self.by_slug.get(cur)
            if not rec:
                continue
            for cid in rec.get("child_ids") or []:
                child = self.by_id.get(cid)
                if child:
                    cslug = (child.get("slug") or child.get("label") or "").strip().lower()
                    if cslug and cslug not in seen:
                        stack.append(cslug)
        self._descendants_cache[slug] = seen
        return seen

    def oids_for_tag(self, name: str, include_children: bool = True) -> set[str]:
        slug = self.resolve_slug(name)
        if not slug:
            return set()
        if not include_children:
            return set(self.direct_oids_by_slug.get(slug, set()))
        if slug in self._expanded_oids_cache:
            return self._expanded_oids_cache[slug]
        out: set[str] = set()
        for desc in self.expand_tag(slug, include_children=True):
            out.update(self.direct_oids_by_slug.get(desc, set()))
        self._expanded_oids_cache[slug] = out
        return out

    def tags_for_oid(self, oid: str) -> set[str]:
        return set(self.direct_tags_by_oid.get(oid, set()))

    def search_tags(self, substr: str, limit: int = 30) -> list[tuple[str, int, str]]:
        q = substr.strip().lower()
        hits = []
        for slug, rec in self.by_slug.items():
            desc = rec.get("description") or ""
            if q in slug or q in desc.lower():
                hits.append((slug, len(self.oids_for_tag(slug)), desc))
        hits.sort(key=lambda x: (-x[1], x[0]))
        return hits[:limit]


def load_oracle_tags(
    path: Path | str | None = None,
    *,
    cache_dir: Path | str | None = None,
) -> OracleTagIndex:
    p = Path(path) if path is not None else CachePaths.from_dir(cache_dir).oracle_tags_json
    if not p.exists():
        raise FileNotFoundError(
            f"Scryfall oracle tags cache not found at {p}. Run: scrylens refresh"
        )
    with p.open("r", encoding="utf-8") as f:
        data = json.load(f)
    tags = data.get("data", data) if isinstance(data, dict) else data
    return OracleTagIndex(tags)
