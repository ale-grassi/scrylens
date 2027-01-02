import { beforeEach, describe, expect, it } from "vitest";
import { hypergeomAtLeast, SEARCH_DEFAULTS } from "./deckCodec";
import {
  addCardToDeckText,
  computeDeckDiff,
  extractDeckCustomTags,
  formatDeckForPlatform,
  setCardTagInDeckText,
  setCommandersInDeckText,
} from "./deckEdit";
import { detectDeckUrl, normalizeImportedDeckText } from "./deckImport";
import {
  duplicateSavedDeck,
  loadDeckLibrary,
  renameSavedDeck,
  upsertSavedDeck,
} from "./deckLibrary";
import { parseUnifiedQuery } from "./querySyntax";
import type { CardHit, CommittedDeck, SearchState } from "./types";

function makeHit(overrides: Partial<CardHit> & { name: string }): CardHit {
  return {
    idx: 0,
    id: "00000000-0000-0000-0000-000000000000",
    mana_cost: "",
    cmc: 0,
    color_identity: "",
    type_line: "Artifact",
    stats: "",
    layout_label: "",
    set: "cmd",
    oracle: "",
    edhrec_rank: 100,
    game_changer: false,
    is_new_release: false,
    is_sleeper: false,
    released_at: "2020-01-01",
    image_url: "",
    back_image_url: "",
    functional_tags: [],
    price_eur: 1.0,
    price_usd: 1.0,
    ...overrides,
  };
}

describe("querySyntax regressions", () => {
  it("preserves cfgGamma across parseUnifiedQuery updates", () => {
    const base: SearchState = { ...SEARCH_DEFAULTS, cfgGamma: 0.25 };
    const next = parseUnifiedQuery("t:creature mv<=4", base);
    expect(next.cfgGamma).toBe(0.25);
    expect(next.type).toBe("creature");
    expect(next.mv).toBe("4");
  });

  it("handles inverted toughness and release date operators cleanly", () => {
    const parsed = parseUnifiedQuery("tou<=2 date<=2020-06-01 year<2021", SEARCH_DEFAULTS);
    expect(parsed.toughMax).toBe("2");
    expect(parsed.toughMin).toBe("");
    expect(parsed.releasedBefore).toBe("2020-12-31");
  });

  it("routes card subtypes (t:dragon, -t:elf) to typeTerms/notTypeTerms instead of free text", () => {
    const parsed = parseUnifiedQuery("t:dragon -t:elf draw", SEARCH_DEFAULTS);
    expect(parsed.typeTerms).toContain("dragon");
    expect(parsed.notTypeTerms).toContain("elf");
    expect(parsed.q).toBe("draw");
  });

  it("recognizes -is:anycombo", () => {
    const parsed = parseUnifiedQuery("-is:anycombo", SEARCH_DEFAULTS);
    expect(parsed.noAllCombos).toBe(true);
  });
});

describe("deckEdit & export regressions", () => {
  const sample = [
    "Commander",
    "1 The Second Doctor",
    "1 Vislor Turlough",
    "",
    "Deck",
    "1 Sol Ring [Ramp, Fast]",
    "1 Plains",
    "",
    "Maybeboard",
    "1 Rhystic Study",
    "",
    "Tokens",
    "1 Treasure",
    "",
    "Companion",
    "1 Lurrus of the Dream-Den",
  ].join("\n");

  it("parses Tokens, Companion, and Maybeboard without dumping them into mainboard", () => {
    const norm = normalizeImportedDeckText(sample);
    expect(norm.maybeboard).toContain("Rhystic Study");
    const diff = computeDeckDiff(sample, addCardToDeckText(sample, "Arcane Signet"));
    expect(diff.added.map((c) => c.name)).toEqual(["Arcane Signet"]);
  });

  it("preserves secondary multi-tags in setCardTagInDeckText", () => {
    const updated = setCardTagInDeckText(sample, "Sol Ring", "Artifact");
    const tags = extractDeckCustomTags(updated).get("sol ring");
    expect(tags).toEqual(["Artifact", "Fast"]);
  });

  it("keeps Maybeboard separate when updating commanders", () => {
    const updated = setCommandersInDeckText(sample, ["Kaalia of the Vast"]);
    expect(updated).toContain("Maybeboard");
    expect(updated).toContain("1 Rhystic Study");
    expect(updated).not.toMatch(/Sideboard[\s\S]*Rhystic Study/);
  });

  it("emits Commander header in plain export and CSV/Markdown exports cleanly", () => {
    const deck: CommittedDeck = {
      text: sample,
      report: {} as CommittedDeck["report"],
      cards: {
        commanders: [
          makeHit({
            idx: 1,
            name: "Kaalia of the Vast",
            mana_cost: "{1}{R}{W}{B}",
            cmc: 4,
            color_identity: "WBR",
            type_line: "Legendary Creature — Human Cleric",
            edhrec_rank: 50,
            released_at: "2011-06-17",
            price_eur: 2.5,
            price_usd: 3.0,
          }),
        ],
        mainboard: [
          {
            qty: 1,
            category: "Deck",
            card: makeHit({
              idx: 2,
              name: "Sol Ring",
              mana_cost: "{1}",
              cmc: 1,
              type_line: "Artifact",
              edhrec_rank: 1,
              released_at: "1993-08-05",
              price_eur: 1.0,
              price_usd: 1.5,
            }),
          },
        ],
        unresolved: [],
      },
    };
    const plain = formatDeckForPlatform(deck, "plain");
    expect(plain.startsWith("Commander\n")).toBe(true);
    const csv = formatDeckForPlatform(deck, "csv");
    expect(csv).toContain("Count,Name,Zone,Category,Mana Cost,MV,Price EUR,Price USD");
    const md = formatDeckForPlatform(deck, "markdown");
    expect(md).toContain("| Qty | Card |");
  });
});

describe("deckImport URL recognition", () => {
  it("normalizes schemeless URLs and recognizes expanded deck hosts", () => {
    expect(detectDeckUrl("archidekt.com/decks/12345/my-deck")?.provider).toBe("archidekt");
    expect(detectDeckUrl("https://scryfall.com/@user/decks/01234567-89ab-cdef-0123-456789abcdef")?.provider).toBe("scryfall");
    expect(detectDeckUrl("https://www.mtggoldfish.com/deck/6543210")?.provider).toBe("mtggoldfish");
    expect(detectDeckUrl("https://deckstats.net/decks/123/456-my-list")?.provider).toBe("deckstats");
    expect(detectDeckUrl("https://tappedout.net/mtg-decks/my-edh-list/")?.provider).toBe("tappedout");
    expect(detectDeckUrl("https://manabox.app/decks/abcXYZ123")?.provider).toBe("manabox");
  });
});

describe("deckLibrary UUID multi-variant storage", () => {
  const mem = new Map<string, string>();
  beforeEach(() => {
    mem.clear();
    Object.defineProperty(globalThis, "localStorage", {
      value: {
        getItem: (k: string) => mem.get(k) ?? null,
        setItem: (k: string, v: string) => mem.set(k, v),
        removeItem: (k: string) => mem.delete(k),
      },
      configurable: true,
    });
  });

  it("saves multiple distinct builds for the same commander and supports rename + duplicate", () => {
    const r1 = upsertSavedDeck([], {
      preferredTitle: "Kaalia · Bracket 3",
      commanders: ["Kaalia of the Vast"],
      colorIdentity: "WBR",
      cardCount: 100,
      text: "Commander\n1 Kaalia of the Vast\n\nDeck\n1 Sol Ring\n",
      createNew: true,
    });
    const r2 = upsertSavedDeck(r1.list, {
      preferredTitle: "Kaalia · Budget",
      commanders: ["Kaalia of the Vast"],
      colorIdentity: "WBR",
      cardCount: 100,
      text: "Commander\n1 Kaalia of the Vast\n\nDeck\n1 Arcane Signet\n",
      createNew: true,
    });
    expect(r1.entry.id).not.toBe(r2.entry.id);
    expect(loadDeckLibrary().length).toBe(2);

    const renamed = renameSavedDeck(r2.list, r1.entry.id, "Kaalia · Tuned");
    expect(renamed.find((d) => d.id === r1.entry.id)?.title).toBe("Kaalia · Tuned");

    const dup = duplicateSavedDeck(renamed, r1.entry.id);
    expect(dup.entry).not.toBeNull();
    expect(dup.list.length).toBe(3);
  });
});

describe("hypergeomAtLeast math", () => {
  it("computes exact Commander opening-hand odds", () => {
    // 37 lands in 99 cards, 10 cards seen by T3 -> exact P(>= 3 lands) = 80.038%
    const p3 = hypergeomAtLeast(99, 37, 10, 3);
    expect(p3).toBeCloseTo(0.80038, 4);
    expect(hypergeomAtLeast(99, 0, 7, 1)).toBe(0);
    expect(hypergeomAtLeast(99, 99, 7, 7)).toBeCloseTo(1, 10);
  });
});
