---
name: scrylens
description: Analyze Magic: The Gathering Commander decks, find ScryLens v4 whole-deck AI upgrades and cut candidates, verify oracle text, check December 2026 Commander Brackets, scan 130k+ Commander Spellbook combos, and render visual Cut -> Add swap cards via the ScryLens MCP server.
---

# ScryLens — Commander Deck Analysis & Upgrade Workflow

Use the `scrylens` MCP server whenever the user asks to analyze, upgrade, trim, bracket-check, combo-check, or search Magic: The Gathering Commander (EDH) cards or decklists.

## Core Tool Routing

1. **Full deck upgrade pass (1 call):** Call `scrylens_upgrade` with the pasted decklist or public URL (Archidekt, Scryfall, MTGGoldfish, Deckstats, TappedOut, or ScryLens `#deck=`). Set `max_gc: 3` and `exclude_two_card_combos: true` if the user wants Bracket 3 or lower.
2. **Finding cuts & self-nonbos:** Call `scrylens_cuts` to run ScryLens v4 Leave-One-Out fit scoring and incumbent guardrail self-audit. Always highlight `self_nonbos` first and respect `spice` / `is_combo_piece` protections.
3. **Targeted search & concept discovery:** Use `scrylens_discover` (supports `concept`, `tags`, `any_tags`, `for_deck`, `ci`, `mv_max`, `tactical_steer`, `no_gc`, `max_gc`, `exclude_two_card_combos`, `exclude_all_combos`, `previously_cut`, `sort: "sleeper" | "newest"`). Use `scrylens_tags` first if you need exact Scryfall Oracle Tag slugs.
4. **Legality, Bracket & Combos:** Use `scrylens_gaps` for CR 702.124 legality, December 2026 Bracket breakdown, mana base diagnostics, and role gaps; use `scrylens_combos` for 130k+ Commander Spellbook in-deck, conditional, and 1-card-away lines.
5. **Never hallucinate card text:** Always verify exact mana costs, color identity, and rules text with `scrylens_card_detail` before asserting an interaction or legality rule.
6. **Always render visual swaps:** Whenever recommending concrete card replacements (`Cut -> Add`), finish by calling `scrylens_show_swaps` with `{ cut, add, category, reason }` entries so MCP Apps hosts render interactive Scryfall artwork cards with mana/price deltas.

## Match Focus (`tactical_steer`)

- `-0.20` — Commander staples (proven commander core)
- `0.00` — Balanced (default)
- `+0.25` — My deck's strategy (lean toward the user's 99)
- `+0.50` — Deep deck synergy (focus tightly on the 99's sub-themes)
