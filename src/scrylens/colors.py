"""MTG color identity name aliases (guilds, shards, wedges, 4-color, 5-color, mono, colorless)."""
from __future__ import annotations

import re

COLOR_IDENTITY_ALIASES: dict[str, str] = {
    # Colorless & mono
    "colorless": "C",
    "colourless": "C",
    "white": "W",
    "mono-white": "W",
    "blue": "U",
    "mono-blue": "U",
    "black": "B",
    "mono-black": "B",
    "red": "R",
    "mono-red": "R",
    "green": "G",
    "mono-green": "G",
    # 10 Ravnica guilds (+ Strixhaven colleges)
    "azorius": "WU",
    "dimir": "UB",
    "rakdos": "BR",
    "gruul": "RG",
    "selesnya": "WG",
    "orzhov": "WB",
    "silverquill": "WB",
    "izzet": "UR",
    "prismari": "UR",
    "golgari": "BG",
    "witherbloom": "BG",
    "boros": "WR",
    "lorehold": "WR",
    "simic": "UG",
    "quandrix": "UG",
    # 5 Alara shards (+ New Capenna families)
    "bant": "WUG",
    "brokers": "WUG",
    "esper": "WUB",
    "obscura": "WUB",
    "grixis": "UBR",
    "maestros": "UBR",
    "jund": "BRG",
    "riveteers": "BRG",
    "naya": "WRG",
    "cabaretti": "WRG",
    # 5 Tarkir wedges
    "abzan": "WBG",
    "jeskai": "WUR",
    "sultai": "UBG",
    "mardu": "WBR",
    "temur": "URG",
    # 4-color Nephilim / sans-color names
    "glint": "UBRG",
    "glint-eye": "UBRG",
    "sans-white": "UBRG",
    "non-white": "UBRG",
    "dune": "WBRG",
    "dune-brood": "WBRG",
    "sans-blue": "WBRG",
    "non-blue": "WBRG",
    "ink": "WURG",
    "ink-treader": "WURG",
    "sans-black": "WURG",
    "non-black": "WURG",
    "witch": "WUBG",
    "witch-maw": "WUBG",
    "sans-red": "WUBG",
    "non-red": "WUBG",
    "yore": "WUBR",
    "yore-tiller": "WUBR",
    "sans-green": "WUBR",
    "non-green": "WUBR",
    # 5-color
    "wubrg": "WUBRG",
    "five-color": "WUBRG",
    "five-colour": "WUBRG",
    "5-color": "WUBRG",
    "5c": "WUBRG",
    "rainbow": "WUBRG",
    "all": "WUBRG",
}


def resolve_color_identity_alias(raw: str) -> str:
    """Resolve an MTG color-identity name (e.g. `esper`, `sultai`, `five-color`) to WUBRG/C letters."""
    key = re.sub(r"[\s_]+", "-", raw.strip().lower())
    return COLOR_IDENTITY_ALIASES.get(key, raw.strip())
