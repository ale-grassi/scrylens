"""MTG player-slang lexicon, Scryfall tag/alias/description matcher, and free-text polarity parser."""
from __future__ import annotations

import json
import re
from dataclasses import dataclass
from functools import lru_cache
from pathlib import Path
from typing import Any

_LEXICON_PATH = Path(__file__).resolve().parent / "data" / "mtg_lexicon.json"

_WORD_RE = re.compile(r"[a-z0-9]+", re.IGNORECASE)
_DESC_STOPWORDS = frozenset({
    "a", "an", "and", "any", "are", "as", "at", "be", "but", "by", "can", "card", "cards",
    "for", "from", "has", "have", "in", "into", "is", "it", "its", "more", "not", "of",
    "on", "one", "or", "other", "player", "players", "see", "also", "that", "the", "their",
    "them", "they", "this", "to", "turn", "when", "whenever", "with", "you", "your", "effect",
    "effects", "piece", "spell", "spells", "target", "each", "all",
})
# Generic MTG nouns that Scryfall aliases to narrow tags (e.g. "counter" -> "counterspell")
_UNIGRAM_ALIAS_BLOCK = frozenset({
    "counter", "counters", "token", "tokens", "graveyard", "creature", "creatures",
    "damage", "life", "draw", "draws", "discard", "land", "lands", "mana", "cost",
    "attack", "attacks", "block", "sacrifice", "exile", "destroy", "return", "copy",
    "search", "control", "cast", "play", "hand", "library", "battlefield", "permanent",
})

# Free-text trigger polarity detectors (subject-first so comma-less queries like
# "whenever you draw ... opponents lose life" never confuse effect-clause "opponents" with the trigger!)
_DIRECT_YOU_TRIG_RE = re.compile(
    r"\b(?:whenever|when|every\s+time)\s+you\b|\bat\s+the\s+beginning\s+of\s+your\b",
    re.IGNORECASE,
)
_DIRECT_OPP_TRIG_RE = re.compile(
    r"\b(?:whenever|when|every\s+time|if)\s+(?:an?\s+opponent(?:'s)?|opponents'?|each\s+opponent(?:'s)?|another\s+player(?:'s)?)\b"
    r"|\bat\s+the\s+beginning\s+of\s+(?:each|an)\s+(?:opponent|other\s+player)'?s\b",
    re.IGNORECASE,
)
_CLAUSE_YOU_CTRL_RE = re.compile(
    r"\b(?:whenever|when|every\s+time)\s+[^,.\n]{0,45}\b(?:you\s+control|under\s+your\s+control|your\s+graveyard)\b",
    re.IGNORECASE,
)
_CLAUSE_OPP_CTRL_RE = re.compile(
    r"\b(?:whenever|when|every\s+time)\s+[^,.\n]{0,45}\b(?:an?\s+opponent(?:'s|\s+controls)|opponents(?:'|\s+control)|under\s+an?\s+opponent'?s\s+control)\b",
    re.IGNORECASE,
)
_STATIC_OPP_HATE_RE = re.compile(
    r"\b(?:punish|prevent|stop)\s+opponents?\b|\bopponents?\s+(?:can'?t|cannot|would\s+gain)\b",
    re.IGNORECASE,
)


@dataclass(frozen=True)
class QueryExpansion:
    """Result of analyzing a free-text MTG concept query."""

    tag_weights: dict[str, float]
    extra_terms: str
    polarity: str | None


def _clean_apostrophes(s: str) -> str:
    return s.replace("\u2019", "'").replace("\u2018", "'")


@lru_cache(maxsize=1)
def load_mtg_lexicon() -> list[dict[str, Any]]:
    raw = json.loads(_LEXICON_PATH.read_text(encoding="utf-8"))
    out: list[dict[str, Any]] = []
    for entry in raw:
        phrases = [str(p).strip().lower() for p in entry.get("phrases") or [] if str(p).strip()]
        tags = [str(t).strip().lower() for t in entry.get("tags") or [] if str(t).strip()]
        terms = str(entry.get("terms") or "").strip()
        if phrases:
            out.append({"phrases": phrases, "tags": tags, "terms": terms})
    return out


def normalize_query_for_bm25(query: str) -> str:
    """Normalize legacy MTG phrasing to modern 2024+ Scryfall Oracle templating without altering intent."""
    q = _clean_apostrophes(query)
    q = re.sub(r"\benters\s+the\s+battlefield\b", "enters", q, flags=re.IGNORECASE)
    q = re.sub(r"\benter\s+the\s+battlefield\b", "enter", q, flags=re.IGNORECASE)
    q = re.sub(r"\bunder\s+your\s+control\b", "you control", q, flags=re.IGNORECASE)
    return q


def infer_query_polarity(query: str | None) -> str | None:
    """Infer `'you'` or `'opponent'` trigger-subject polarity from a natural-language MTG concept query."""
    q = _clean_apostrophes((query or "").strip())
    if not q:
        return None
    q = " ".join(q.split())
    dir_you = bool(_DIRECT_YOU_TRIG_RE.search(q))
    dir_opp = bool(_DIRECT_OPP_TRIG_RE.search(q))
    if dir_you and not dir_opp:
        return "you"
    if dir_opp and not dir_you:
        return "opponent"
    if dir_you and dir_opp:
        return None
    ctrl_you = bool(_CLAUSE_YOU_CTRL_RE.search(q))
    ctrl_opp = bool(_CLAUSE_OPP_CTRL_RE.search(q)) or bool(_STATIC_OPP_HATE_RE.search(q))
    if ctrl_you and not ctrl_opp:
        return "you"
    if ctrl_opp and not ctrl_you:
        return "opponent"
    return None


def _norm_tokens(s: str) -> list[str]:
    return _WORD_RE.findall(_clean_apostrophes(s).lower().replace("'", ""))


def _find_subseq_spans(haystack: list[str], needle: list[str]) -> list[tuple[int, int]]:
    m = len(needle)
    if m == 0 or m > len(haystack):
        return []
    spans: list[tuple[int, int]] = []
    for i in range(0, len(haystack) - m + 1):
        if haystack[i : i + m] == needle:
            spans.append((i, i + m))
    return spans


def expand_concept_query(
    query: str,
    *,
    resolve_slug: Any,
    tag_descs: dict[str, str] | None = None,
) -> QueryExpansion:
    """Expand a free-text concept query into weighted functional Scryfall tags, BM25 terms, and trigger polarity."""
    clean = _clean_apostrophes((query or "").strip())
    if not clean:
        return QueryExpansion(tag_weights={}, extra_terms="", polarity=None)

    norm_words = _norm_tokens(clean)
    tag_weights: dict[str, float] = {}
    extra_parts: list[str] = []

    def _add_tag(raw_slug: str, weight: float) -> None:
        slug = resolve_slug(raw_slug)
        if slug and weight > tag_weights.get(slug, 0.0):
            tag_weights[slug] = weight

    # 1. General MTG player-slang & mechanic lexicon with longest-span non-overlapping suppression
    # (prevents e.g. "lifegain hate" from also firing generic "lifegain", or "self mill" firing "mill")
    candidates: list[tuple[int, int, int, dict[str, Any]]] = []
    for idx_e, entry in enumerate(load_mtg_lexicon()):
        best_span: tuple[int, int] | None = None
        for ph in entry["phrases"]:
            ph_toks = _norm_tokens(ph)
            for sp in _find_subseq_spans(norm_words, ph_toks):
                if best_span is None or (sp[1] - sp[0]) > (best_span[1] - best_span[0]):
                    best_span = sp
        if best_span is not None:
            candidates.append((best_span[1] - best_span[0], best_span[0], idx_e, entry))

    candidates.sort(key=lambda x: (-x[0], x[1], x[2]))
    claimed: list[tuple[int, int]] = []
    for length, start, _idx_e, entry in candidates:
        end = start + length
        # Skip shorter phrases completely nested inside an already-claimed longer phrase
        if any(cs <= start and end <= ce for cs, ce in claimed):
            continue
        claimed.append((start, end))
        for idx_t, t in enumerate(entry["tags"]):
            _add_tag(t, 1.0 if idx_t == 0 else 0.75)
        if entry["terms"]:
            extra_parts.append(entry["terms"])

    # 2. Direct Scryfall tag slug & alias matching over query 1-4 word n-grams (skipping claimed spans & noisy unigrams)
    n_w = len(norm_words)
    for span in (4, 3, 2, 1):
        for i in range(0, n_w - span + 1):
            if any(cs <= i and (i + span) <= ce for cs, ce in claimed):
                continue
            chunk = norm_words[i : i + span]
            if span == 1 and (len(chunk[0]) < 4 or chunk[0] in _DESC_STOPWORDS or chunk[0] in _UNIGRAM_ALIAS_BLOCK):
                continue
            cand = "-".join(chunk)
            slug = resolve_slug(cand)
            if slug:
                claimed.append((i, i + span))
                _add_tag(slug, 1.0 if span >= 2 else 0.7)

    # 3. High-precision Scryfall tag description matching (requires >=2 distinct content words matching)
    if tag_descs and not tag_weights:
        q_terms = {w for w in norm_words if len(w) >= 4 and w not in _DESC_STOPWORDS}
        if len(q_terms) >= 2:
            desc_hits: list[tuple[float, str]] = []
            for slug, desc in tag_descs.items():
                if not desc:
                    continue
                d_words = set(_norm_tokens(desc))
                overlap = q_terms & d_words
                if len(overlap) >= 2:
                    frac = len(overlap) / max(1, len(q_terms))
                    if frac >= 0.45:
                        desc_hits.append((len(overlap) + frac, slug))
            desc_hits.sort(key=lambda x: (-x[0], x[1]))
            for _sc, slug in desc_hits[:3]:
                _add_tag(slug, 0.6)

    polarity = infer_query_polarity(clean)
    return QueryExpansion(
        tag_weights=tag_weights,
        extra_terms=" ".join(extra_parts),
        polarity=polarity,
    )
