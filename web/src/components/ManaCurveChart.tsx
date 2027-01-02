import { useMemo, useState } from "react";
import { X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useCardPreview } from "@/components/CardHoverPreview";
import {
  CardArtworkImg,
  MTG_CARD_RADIUS_CLS,
  usePreferredPrints,
} from "@/components/CardVisuals";
import { smallImageUrl } from "@/lib/deckCodec";
import { resolveCardArt } from "@/lib/preferredPrints";
import type { CardHit, DeckCardEntry } from "@/lib/types";
import { cn } from "@/lib/utils";

interface CurveBucket {
  key: string;
  label: string;
  cmc: number;
  permanents: CardHit[];
  spells: CardHit[];
  total: number;
}

function isFrontLand(card: CardHit): boolean {
  const front = (card.type_line || "").split(" // ")[0];
  return front.includes("Land");
}

function isInstantOrSorcery(card: CardHit): boolean {
  const front = (card.type_line || "").split(" // ")[0];
  return front.includes("Instant") || front.includes("Sorcery");
}

interface ManaCurveChartProps {
  mainboard: DeckCardEntry[];
  commanders: CardHit[];
  avgMv: number;
  fallbackCurve: Record<string, number>;
  onInspectCards: (cards: CardHit[], idx: number, trigger: HTMLElement | null) => void;
}

/**
 * Interactive 2-axis SVG Mana Curve Chart (Y = card count, X = Mana Value 0..7+),
 * stacking Permanents vs. Instants/Sorceries with a smooth curve spline, Avg MV marker,
 * and click-to-preview visual card-image strip.
 */
export function ManaCurveChart({
  mainboard,
  commanders,
  avgMv,
  fallbackCurve,
  onInspectCards,
}: ManaCurveChartProps) {
  const preview = useCardPreview();
  const preferredPrints = usePreferredPrints();
  const [hoveredKey, setHoveredKey] = useState<string | null>(null);
  const [selectedKey, setSelectedKey] = useState<string | null>(null);

  const hasDetailed = mainboard.length > 0 || commanders.length > 0;

  const { buckets, plottedAvgMv } = useMemo<{ buckets: CurveBucket[]; plottedAvgMv: number }>(() => {
    const defs = [
      { key: "0", label: "0", cmc: 0 },
      { key: "1", label: "1", cmc: 1 },
      { key: "2", label: "2", cmc: 2 },
      { key: "3", label: "3", cmc: 3 },
      { key: "4", label: "4", cmc: 4 },
      { key: "5", label: "5", cmc: 5 },
      { key: "6", label: "6", cmc: 6 },
      { key: "7+", label: "7+", cmc: 7 },
    ];
    const out: CurveBucket[] = defs.map((d) => ({
      ...d,
      permanents: [],
      spells: [],
      total: 0,
    }));

    if (hasDetailed) {
      let sumCmc = 0;
      let countNonland = 0;
      const pushCard = (card: CardHit, qty: number) => {
        if (isFrontLand(card)) return;
        const rawCmc = Number.isFinite(card.cmc) ? Math.max(0, card.cmc) : 0;
        sumCmc += rawCmc * qty;
        countNonland += qty;
        const mv = Math.max(0, Math.min(7, Math.floor(rawCmc)));
        const bucket = out[mv];
        const spell = isInstantOrSorcery(card);
        for (let i = 0; i < qty; i++) {
          if (spell) bucket.spells.push(card);
          else bucket.permanents.push(card);
        }
        bucket.total += qty;
      };
      for (const c of commanders) pushCard(c, 1);
      for (const e of mainboard) pushCard(e.card, e.qty);
      return {
        buckets: out,
        plottedAvgMv: countNonland > 0 ? sumCmc / countNonland : avgMv,
      };
    } else {
      // Graceful fallback if detailed mainboard cards haven't hydrated
      out[1].total = fallbackCurve["0-1"] || 0;
      out[2].total = fallbackCurve["2"] || 0;
      out[3].total = fallbackCurve["3"] || 0;
      out[4].total = fallbackCurve["4"] || 0;
      out[5].total = fallbackCurve["5"] || 0;
      out[6].total = fallbackCurve["6+"] || 0;
      return { buckets: out, plottedAvgMv: avgMv };
    }
  }, [hasDetailed, mainboard, commanders, fallbackCurve, avgMv]);

  const maxCount = Math.max(4, ...buckets.map((b) => b.total));
  // Nice rounded Y-axis ceiling (multiple of 4 or 5)
  const yStep = maxCount <= 12 ? 3 : maxCount <= 20 ? 4 : maxCount <= 30 ? 5 : 10;
  const yMax = Math.ceil(maxCount / yStep) * yStep;
  const yTicks: number[] = [];
  for (let v = 0; v <= yMax; v += yStep) yTicks.push(v);

  // SVG coordinate system
  const svgW = 460;
  const svgH = 196;
  const padL = 34;
  const padR = 14;
  const padT = 22;
  const padB = 28;
  const plotW = svgW - padL - padR;
  const plotH = svgH - padT - padB;
  const colW = plotW / buckets.length;
  const barW = Math.min(34, colW * 0.56);

  const yFor = (val: number) => padT + plotH - (val / yMax) * plotH;
  const xCenter = (idx: number) => padL + colW * idx + colW / 2;

  // Build smooth Catmull-Rom-like quadratic spline through bucket tops
  const pts = buckets.map((b, i) => ({ x: xCenter(i), y: yFor(b.total) }));
  const linePath = useMemo(() => {
    if (pts.length === 0) return "";
    let d = `M ${pts[0].x.toFixed(1)} ${pts[0].y.toFixed(1)}`;
    for (let i = 0; i < pts.length - 1; i++) {
      const p0 = pts[i];
      const p1 = pts[i + 1];
      const mx = ((p0.x + p1.x) / 2).toFixed(1);
      d += ` C ${mx} ${p0.y.toFixed(1)}, ${mx} ${p1.y.toFixed(1)}, ${p1.x.toFixed(1)} ${p1.y.toFixed(1)}`;
    }
    return d;
  }, [pts]);

  const areaPath = useMemo(() => {
    if (!linePath || pts.length === 0) return "";
    const baseY = (padT + plotH).toFixed(1);
    return `${linePath} L ${pts[pts.length - 1].x.toFixed(1)} ${baseY} L ${pts[0].x.toFixed(1)} ${baseY} Z`;
  }, [linePath, pts, padT, plotH]);

  const clampedAvg = Math.max(0, Math.min(7, plottedAvgMv || 0));
  const avgX = padL + (clampedAvg + 0.5) * colW;

  const activeBucket = buckets.find((b) => b.key === (hoveredKey || selectedKey)) || null;
  const selectedBucket = buckets.find((b) => b.key === selectedKey) || null;
  const selectedCards = useMemo(() => {
    if (!selectedBucket) return [] as CardHit[];
    const seen = new Set<string>();
    const merged: CardHit[] = [];
    for (const c of [...selectedBucket.permanents, ...selectedBucket.spells]) {
      if (!seen.has(c.name)) {
        seen.add(c.name);
        merged.push(c);
      }
    }
    return merged.sort((a, b) => a.name.localeCompare(b.name));
  }, [selectedBucket]);

  return (
    <div className="space-y-2.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="space-y-0.5">
          <p className="text-xs font-semibold uppercase tracking-wider text-muted-foreground">
            Mana Curve (Nonland Spells)
          </p>
          <p className="text-[11px] text-muted-foreground">
            {activeBucket ? (
              <span>
                <strong className="text-foreground">MV {activeBucket.label}:</strong> {activeBucket.total}{" "}
                {activeBucket.total === 1 ? "card" : "cards"}
                {hasDetailed
                  ? ` (${activeBucket.permanents.length} permanents · ${activeBucket.spells.length} instants/sorceries)`
                  : ""}
              </span>
            ) : hasDetailed ? (
              "Click or press Enter on any column to inspect the exact cards at that mana value."
            ) : (
              "Nonland spell distribution across mana values."
            )}
          </p>
        </div>

        <div className="flex items-center gap-3 text-[11px] text-muted-foreground">
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-xs bg-emerald-500/85" />
            Permanents
          </span>
          <span className="inline-flex items-center gap-1.5">
            <span className="size-2.5 rounded-xs bg-sky-500/85" />
            Instants/Sorceries
          </span>
        </div>
      </div>

      {/* True 2-Axis SVG Chart */}
      <div className="rounded-lg border bg-muted/20 p-2">
        <svg
          viewBox={`0 0 ${svgW} ${svgH}`}
          role="group"
          aria-label={`Mana curve chart with average mana value ${plottedAvgMv.toFixed(2)} including commanders`}
          className="h-auto w-full select-none overflow-visible"
        >
          <defs>
            <linearGradient id="scrylens-curve-fill" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="currentColor" stopOpacity="0.16" />
              <stop offset="100%" stopColor="currentColor" stopOpacity="0.01" />
            </linearGradient>
          </defs>

          {/* Horizontal Y-axis gridlines & labels */}
          {yTicks.map((tick) => {
            const y = yFor(tick);
            return (
              <g key={tick}>
                <line
                  x1={padL}
                  y1={y}
                  x2={svgW - padR}
                  y2={y}
                  className={tick === 0 ? "stroke-border" : "stroke-border/50"}
                  strokeDasharray={tick === 0 ? undefined : "3 3"}
                  strokeWidth={tick === 0 ? 1.2 : 1}
                />
                <text
                  x={padL - 7}
                  y={y + 3.5}
                  textAnchor="end"
                  className="fill-muted-foreground font-mono text-[10px]"
                >
                  {tick}
                </text>
              </g>
            );
          })}

          {/* Y-axis vertical spine */}
          <line
            x1={padL}
            y1={padT}
            x2={padL}
            y2={padT + plotH}
            className="stroke-border"
            strokeWidth={1.2}
          />

          {/* Smooth area fill & curve line */}
          <path d={areaPath} className="text-emerald-500" fill="url(#scrylens-curve-fill)" />

          {/* Stacked bars per MV bucket */}
          {buckets.map((b, i) => {
            const cx = xCenter(i);
            const x = cx - barW / 2;
            const permH = (b.permanents.length / yMax) * plotH;
            const spellH = (b.spells.length / yMax) * plotH;
            const totalH = (b.total / yMax) * plotH;
            const permY = padT + plotH - permH;
            const spellY = permY - spellH;
            const isSelected = selectedKey === b.key;
            const isHovered = hoveredKey === b.key;

            const interactive = hasDetailed && b.total > 0;
            return (
              <g
                key={b.key}
                role={interactive ? "button" : undefined}
                tabIndex={interactive ? 0 : undefined}
                aria-pressed={interactive ? isSelected : undefined}
                aria-label={
                  interactive
                    ? `Mana value ${b.label}: ${b.total} ${b.total === 1 ? "card" : "cards"} (${b.permanents.length} permanents, ${b.spells.length} instants and sorceries)`
                    : undefined
                }
                className={cn(
                  interactive ? "cursor-pointer focus:outline-none" : "cursor-default"
                )}
                onMouseEnter={() => setHoveredKey(b.key)}
                onMouseLeave={() => setHoveredKey((k) => (k === b.key ? null : k))}
                onFocus={() => setHoveredKey(b.key)}
                onBlur={() => setHoveredKey((k) => (k === b.key ? null : k))}
                onClick={() => {
                  if (interactive) setSelectedKey((cur) => (cur === b.key ? null : b.key));
                }}
                onKeyDown={(e) => {
                  if (!interactive) return;
                  if (e.key === "Enter" || e.key === " ") {
                    e.preventDefault();
                    setSelectedKey((cur) => (cur === b.key ? null : b.key));
                  } else if (e.key === "Escape" && isSelected) {
                    e.preventDefault();
                    setSelectedKey(null);
                  }
                }}
              >
                {/* Invisible full-column hit target */}
                <rect
                  x={padL + i * colW}
                  y={padT}
                  width={colW}
                  height={plotH + padB}
                  fill="transparent"
                />
                {(isSelected || isHovered) && (
                  <rect
                    x={padL + i * colW + 2}
                    y={padT}
                    width={colW - 4}
                    height={plotH}
                    rx={6}
                    className="fill-accent/35"
                  />
                )}

                {/* Stacked Permanent bar (bottom) */}
                {b.permanents.length > 0 && (
                  <rect
                    x={x}
                    y={permY}
                    width={barW}
                    height={Math.max(1.5, permH)}
                    rx={b.spells.length === 0 ? 4 : 1.5}
                    className={cn(
                      "transition-opacity",
                      isSelected || isHovered ? "fill-emerald-400" : "fill-emerald-500/80"
                    )}
                  />
                )}

                {/* Stacked Instant/Sorcery bar (top) */}
                {b.spells.length > 0 && (
                  <rect
                    x={x}
                    y={spellY}
                    width={barW}
                    height={Math.max(1.5, spellH)}
                    rx={4}
                    className={cn(
                      "transition-opacity",
                      isSelected || isHovered ? "fill-sky-400" : "fill-sky-500/80"
                    )}
                  />
                )}

                {/* Fallback single bar if only aggregate counts */}
                {b.permanents.length === 0 && b.spells.length === 0 && b.total > 0 && (
                  <rect
                    x={x}
                    y={padT + plotH - totalH}
                    width={barW}
                    height={Math.max(2, totalH)}
                    rx={4}
                    className="fill-emerald-500/80"
                  />
                )}

                {/* Count label above bar */}
                {b.total > 0 && (
                  <text
                    x={cx}
                    y={Math.max(padT + 9, yFor(b.total) - 5)}
                    textAnchor="middle"
                    className={cn(
                      "font-mono text-[10.5px] font-semibold",
                      isSelected || isHovered ? "fill-foreground" : "fill-foreground/85"
                    )}
                  >
                    {b.total}
                  </text>
                )}

                {/* X-axis tick label */}
                <text
                  x={cx}
                  y={padT + plotH + 16}
                  textAnchor="middle"
                  className={cn(
                    "font-mono text-[11px]",
                    isSelected ? "fill-primary font-bold" : "fill-muted-foreground"
                  )}
                >
                  {b.label}
                </text>
              </g>
            );
          })}

          {/* Smooth trend curve over bar peaks */}
          <path
            d={linePath}
            fill="none"
            className="stroke-emerald-400/90"
            strokeWidth={2}
            strokeLinecap="round"
            pointerEvents="none"
          />

          {/* Vertical Avg MV marker */}
          {plottedAvgMv > 0 && (
            <g pointerEvents="none">
              <line
                x1={avgX}
                y1={padT + 2}
                x2={avgX}
                y2={padT + plotH}
                className="stroke-amber-400/80"
                strokeWidth={1.3}
                strokeDasharray="4 3"
              />
              <rect
                x={Math.min(svgW - padR - 64, Math.max(padL + 2, avgX - 31))}
                y={2}
                width={62}
                height={15}
                rx={7.5}
                className="fill-amber-500/20 stroke-amber-400/60"
                strokeWidth={0.8}
              />
              <text
                x={Math.min(svgW - padR - 33, Math.max(padL + 33, avgX))}
                y={12.5}
                textAnchor="middle"
                className="fill-amber-600 font-mono text-[9.5px] font-semibold dark:fill-amber-300"
              >
                Avg {plottedAvgMv.toFixed(2)}
              </text>
            </g>
          )}

          {/* X-axis caption */}
          <text
            x={padL + plotW / 2}
            y={svgH - 1}
            textAnchor="middle"
            className="fill-muted-foreground/75 text-[9.5px]"
          >
            Mana Value
          </text>
        </svg>
      </div>

      {/* Inline Visual Card-Image Drawer when a Mana Value column is clicked */}
      {selectedBucket && selectedCards.length > 0 && (
        <div className="space-y-2 rounded-lg border bg-muted/35 p-3">
          <div className="flex items-center justify-between gap-2 text-xs">
            <span className="font-semibold text-foreground">
              Mana Value {selectedBucket.label} ({selectedCards.length}{" "}
              {selectedCards.length === 1 ? "unique card" : "unique cards"})
            </span>
            <Button
              type="button"
              variant="ghost"
              size="icon-xs"
              aria-label="Close MV card tray"
              onClick={() => setSelectedKey(null)}
              className="size-6 text-muted-foreground hover:text-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </div>
          <div className="grid grid-cols-3 gap-2 sm:grid-cols-5 md:grid-cols-6">
            {selectedCards.map((card, idx) => {
              const art = resolveCardArt(card, preferredPrints).front;
              return (
                <button
                  key={card.name}
                  type="button"
                  onClick={(e) => {
                    preview?.hidePreview();
                    onInspectCards(selectedCards, idx, e.currentTarget);
                  }}
                  onPointerEnter={(e) => {
                    if (e.pointerType !== "touch") {
                      preview?.showPreview(card.name, e.currentTarget.getBoundingClientRect(), art);
                    }
                  }}
                  onPointerLeave={() => preview?.hidePreview()}
                  title={card.name}
                  className={cn(
                    "aspect-[488/680] w-full overflow-hidden bg-[#14110f] ring-1 ring-border/75 transition-transform hover:-translate-y-0.5 hover:ring-ring hover:shadow-md",
                    MTG_CARD_RADIUS_CLS
                  )}
                >
                  <CardArtworkImg
                    src={art ? smallImageUrl(art) || art : null}
                    alt={card.name}
                    loading="lazy"
                    imgClassName="h-full w-full scale-[1.015] object-cover"
                    fallback={
                      <span className="flex h-full w-full items-center justify-center p-1 text-center text-[10px] text-muted-foreground">
                        {card.name}
                      </span>
                    }
                  />
                </button>
              );
            })}
          </div>
        </div>
      )}
    </div>
  );
}
