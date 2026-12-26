# scrylens

**Multi-view Magic: The Gathering Commander card search, discovery, deck gap analysis, and combo screening.**

`scrylens` fuses exact Scryfall Oracle Tags, MTG-aware BM25, Word 1–3 n-gram TF-IDF, Functional Oracle-Tag IDF, TruncatedSVD LSA, optional neural embeddings (`Potion-32M` and `BAAI/bge-small-en-v1.5`), cached EDHREC synergy pages, and paginated Commander Spellbook combo checks into one local CLI and typed Python library.

- **Local-first & offline-capable:** Runs against your local Scryfall Oracle Cards + Oracle Tags snapshot (~32,600 Commander-legal paper cards; warm CLI queries take ~2–4s after `scrylens refresh`).
- **No popularity blindfold:** Separates `--sort sleeper` (low-rank / unranked cards) from `--sort newest` (recent non-reprints), and protects newly printed cards from EDHREC rank lag.
- **Universal decklist parser:** Reads Archidekt, Moxfield, MTGO, MTGA, and Forge `.dck` exports, with CR 702.124 commander pairing validation (Partner, `Partner—X` variants, Partner With, Friends Forever, Backgrounds, Doctor's Companion, and Grist-style commanders).
- **Anti-drop triage workflow:** Versioned candidate ledgers (`scrylens triage`) catch unreviewed multi-source hits, truncated small pools, unknown-size pending runs, failed upstream fetches, and boilerplate rejections.

---

## Installation

```bash
pip install scrylens
```

Optional neural embedding backends (not required for core search):

```bash
pip install "scrylens[dense]"   # Adds minishlab/potion-retrieval-32M (~32M params, CPU)
pip install "scrylens[bge]"     # Adds Stage-2 BAAI/bge-small-en-v1.5 reranking via fastembed
pip install "scrylens[all]"     # Both optional dense backends
```

Requires Python 3.11+.

---

## Quickstart

1. **Download Scryfall Oracle Cards, Oracle Tags, live Game Changers, and build local indices** (stored in `~/.cache/scrylens`, override with `SCRYLENS_CACHE_DIR` or `--cache-dir`):

```bash
scrylens refresh
```

2. **Analyze a Commander decklist for legality, curve, functional roles, and upgrade gaps:**

```bash
scrylens gaps my_deck.txt
```

3. **Run multi-channel RRF card discovery** (combining tags + free-text concept + whole-deck or seed similarity + optional EDHREC + Spellbook combo check):

```bash
scrylens discover \
  --tag draw-matters --any-tag opponent-loses-life repeatable-creature-tokens \
  --concept "whenever you draw your second card each turn each opponent loses life or create creature token" \
  --for-deck my_deck.txt \
  --type permanent --mv-max 4 --no-gc \
  --spellbook my_deck.txt \
  --top 20
```

4. **Scan newly released cards that synergize with your deck:**

```bash
scrylens discover --for-deck my_deck.txt --released-after 2025-01-01 --new-only --sort newest --top 25
```

5. **Surface low-popularity sleepers (orthogonal to new releases):**

```bash
scrylens discover --for-deck my_deck.txt --no-gc --sort sleeper --top 25
```

---

## CLI Reference

| Command | Purpose |
|---|---|
| `scrylens status` | Check cache freshness, card/tag counts, built indices, and installed optional extras. |
| `scrylens refresh` | Atomically download Scryfall `oracle_cards`, `oracle_tags`, live `is:gamechanger`, and build local SVD + sparse indices (`--embeddings-only` rebuilds local vectors without re-downloading). |
| `scrylens tags <query>` | Search Scryfall Oracle Tags (`--expand` inspects ancestors & child tags for an exact slug). |
| `scrylens discover` | Multi-channel Reciprocal Rank Fusion over structured tags/regexes, free-text concepts, seed cards (`--like`), whole decks (`--for-deck`), and EDHREC pages. |
| `scrylens find` | Deterministic structured search over tags (with child expansion), oracle regexes, trigger subject (`you`/`opponent`/`any`), stats (`--mv-max`, `--power-min`), and optional BM25/TF-IDF `--concept` sorting. |
| `scrylens similar <card...>` | Multi-view similarity search (`TF-IDF + Functional Tag-IDF + SVD-192 + optional Potion/BGE`) for one or more seed cards. |
| `scrylens gaps <deck>` | Commander legality & CR 702.124 pairing checks, curve + effective sorcery-speed 4-drops, baseline & draw/token role counts, top functional tags, and actionable `scrylens` queries. |
| `scrylens screen` | Screen explicit cards, piped `--from-query-json`, or EDHREC pages against Scryfall Oracle and paginated live Commander Spellbook combo/bracket checks (`--spellbook`, `--test-add`). |
| `scrylens triage` | Versioned candidate triage ledger (`ingest`, `decide`, `pending`, `audit --strict`, `acknowledge-pool`, `render`). |

Every command and subcommand supports `--json` for scripting and `--cache-dir <path>` (or `SCRYLENS_CACHE_DIR`) to target custom cache directories.

### Useful Examples

```bash
# Inspect Scryfall tag taxonomy
scrylens tags second-draw
scrylens tags draw-matters --expand

# Deterministic structured search with trigger-subject disambiguation
scrylens find --tag draw-matters --trigger-subject opponent --ci WUB --mv-max 4 --no-gc

# Find mechanical cousins of one or more seed cards
scrylens similar "Smuggler's Share" "Trouble in Pairs" --ci WUB --no-gc --top 15

# Screen a deck + candidate swap on live Commander Spellbook (MDFC/DFC names canonicalized automatically)
scrylens screen --cards "Mystic Remora" "Smuggler's Share" --spellbook my_deck.txt --test-add "Mystic Remora"

# Pipe discovery directly into a triage ledger and audit strictly
scrylens discover --tag sweeper --ci WUB --mv-max 5 --no-gc --triage triage.json --gap board_wipes
scrylens triage pending triage.json
scrylens triage decide triage.json "Toxic Deluge" keep --reason "3-MV exile-adjacent -X/-X wipe bypasses indestructible"
scrylens triage audit triage.json --strict
```

---

## Python API

```python
from scrylens import CardSearchIndex, analyze_deck_gaps, discover, find_similar_cards

# Load local index once (~2s warm load across ~32,600 Commander-legal cards)
idx = CardSearchIndex(load_dense=True)

# Whole-deck + concept discovery
result = discover(
    idx,
    for_deck="my_deck.txt",
    concept="whenever you draw your second card each turn create a creature token",
    mv_max=4,
    no_gc=True,
    top_k=15,
)
for card in result["top"]:
    print(f"{card['name']} ({card['mana_cost']}) — RRF {card['rrf_score']:.4f} via {card['channel_groups']}")

# Card-to-card similarity
sim = find_similar_cards(idx, ["Smuggler's Share", "Trouble in Pairs"], ci="WUB", top_k=10)

# Deck composition, legality, and role gap report
report = analyze_deck_gaps("my_deck.txt")
print(report["legality_issues"], report["gaps"])
```

---

## How Retrieval Works

`scrylens` combines five complementary signals so exact templating, community taxonomy, and rules paraphrases reinforce each other:

1. **MTG-Aware Okapi BM25:** Preserves mana symbols (`{2}{B}`), P/T modifiers (`+1/+1`), exact verb/number inflection (`draws` vs `draw`), word bigrams, and functional tag phrases.
2. **Word 1–3 n-gram TF-IDF:** Captures multi-word rules clauses with unified self-name normalization (`CARDNAME`) across all faces.
3. **Functional Scryfall Oracle-Tag IDF:** Weights direct functional tags (`1.0`) and ancestor tags (`0.5`) while stripping non-gameplay trivia/cycle/errata subtrees (`cycle-*`, `card-names`, `un-design`, etc.), plus automatic Tag Pseudo-Relevance Feedback (Tag-PRF) for free-text queries.
4. **TruncatedSVD-192 LSA (+ optional `Potion-32M` & Stage-2 `BGE-small-en-v1.5`):** Captures dense semantic similarity across rules paraphrases and degrades cleanly to SVD-192 if optional dense extras aren't installed or Hugging Face is offline.
5. **Same-Ability Fit & Protected Tiebreaking:** Uses CR 603.1 comma-bounded trigger matching (`Whenever <trigger>, <effect>`) to boost cards where trigger and payoff occur in the same ability paragraph, plus a relevance-gated playability tiebreaker with smooth protection for newly released non-reprints.

---

## Data Attribution & Fan Content Policy

- Card metadata, oracle text, and oracle tags are sourced from **[Scryfall](https://scryfall.com/)** bulk data downloads (`oracle_cards`, `oracle_tags`). Please respect Scryfall's bulk-data guidelines and refresh at most daily/weekly rather than polling on every query.
- Optional synergy pulls use **[EDHREC](https://edhrec.com/)** JSON pages (cached locally for 24 hours by default; pass `--no-cache` to disable disk caching).
- Optional combo and bracket checks use **[Commander Spellbook](https://commanderspellbook.com/)**.
- `scrylens` is unofficial Fan Content permitted under the Wizards of the Coast Fan Content Policy. Not approved/endorsed by Wizards. Portions of the materials used are property of Wizards of the Coast. ©Wizards of the Coast LLC.

---

## License

MIT — see [LICENSE](LICENSE).
