import React from "react";
import { Separator } from "@/components/ui/separator";
import { cn } from "@/lib/utils";

export function ManaSymbols({ text, className }: { text?: string | null; className?: string }) {
  if (!text) return null;
  const parts = String(text).split(/(\{[^}]+\})/);

  return (
    <span className={cn("inline-flex flex-wrap items-center gap-[1px]", className)}>
      {parts.map((part, idx) => {
        if (!part) return null;
        const m = /^\{([^}]+)\}$/.exec(part);
        if (!m) return <React.Fragment key={idx}>{part}</React.Fragment>;

        const upper = m[1].toUpperCase();
        const bits = upper.split("/");
        const colorBits = bits.filter((b) => /^[WUBRGC]$/.test(b));

        let label = upper;
        if (upper === "T") label = "↷";
        else if (upper === "Q") label = "↶";
        else if (bits.includes("P")) label = "Φ";
        else if (bits.length === 2) label = `${bits[0]}/${bits[1]}`;

        const cls = ["mana"];
        if (upper === "T" || upper === "Q") {
          cls.push("mana-tap");
        } else if (bits.length === 3 && bits[2] === "P" && /^[WUBRGC]$/.test(bits[0]) && /^[WUBRGC]$/.test(bits[1])) {
          cls.push("mana-hybrid", "mana-phyrexian", `ma-${bits[0]}`, `mb-${bits[1]}`);
        } else if (bits.length === 2) {
          const [a, b] = bits;
          if (b === "P" && /^[WUBRGC]$/.test(a)) {
            cls.push("mana-phyrexian", `ma-${a}`);
          } else {
            cls.push("mana-hybrid");
            if (/^[WUBRGC]$/.test(a)) cls.push(`ma-${a}`);
            if (/^[WUBRGC]$/.test(b)) cls.push(`mb-${b}`);
          }
        } else if (colorBits.length === 1) {
          cls.push(`ma-${colorBits[0]}`);
        } else if (label.length >= 2) {
          cls.push("mana-wide");
        }

        return (
          <span key={idx} className={cls.join(" ")} role="img" aria-label={part} title={part}>
            {label}
          </span>
        );
      })}
    </span>
  );
}

export function OracleText({ text, className }: { text?: string | null; className?: string }) {
  const raw = (text || "").trim();
  if (!raw) {
    return <p className={cn("text-sm italic text-muted-foreground", className)}>(No oracle text)</p>;
  }
  const faces = raw.split(/\n\/\/\n/);

  return (
    <div className={cn("space-y-2 text-sm leading-relaxed", className)}>
      {faces.map((face, fIdx) => {
        const lines = face.split(/\n+/).filter((l) => l.trim().length > 0);
        return (
          <React.Fragment key={fIdx}>
            {fIdx > 0 && <Separator className="my-2 border-dashed" />}
            <div className="space-y-1.5">
              {lines.map((line, lIdx) => {
                const segs = line.split(/(\([^)]*\))/g);
                return (
                  <p key={lIdx} className="m-0">
                    {segs.map((seg, sIdx) => {
                      if (!seg) return null;
                      if (seg.startsWith("(") && seg.endsWith(")")) {
                        return (
                          <em key={sIdx} className="italic text-muted-foreground">
                            <ManaSymbols text={seg} className="inline" />
                          </em>
                        );
                      }
                      return <ManaSymbols key={sIdx} text={seg} className="inline" />;
                    })}
                  </p>
                );
              })}
            </div>
          </React.Fragment>
        );
      })}
    </div>
  );
}

export function TagDescription({
  text,
  onTagClick,
}: {
  text?: string | null;
  onTagClick?: (slug: string) => void;
}) {
  const raw = (text || "").trim();
  if (!raw) return null;
  const rx = /\[([^\]]+)\]\((https?:\/\/[^)\s]+)\)/g;
  const nodes: React.ReactNode[] = [];
  let last = 0;
  let m: RegExpExecArray | null;
  let k = 0;
  while ((m = rx.exec(raw)) !== null) {
    if (m.index > last) nodes.push(<React.Fragment key={k++}>{raw.slice(last, m.index)}</React.Fragment>);
    const label = m[1];
    const url = m[2];
    const tagMatch = /^https?:\/\/tagger\.scryfall\.com\/tags\/card\/([a-z0-9_-]+)/i.exec(url);
    if (tagMatch && onTagClick) {
      const slug = tagMatch[1].toLowerCase();
      nodes.push(
        <button
          key={k++}
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onTagClick(slug);
          }}
          title={`Filter by tag: ${slug}`}
          className="inline rounded bg-secondary px-1.5 py-0.5 text-xs font-medium text-foreground underline-offset-2 hover:bg-accent hover:underline"
        >
          {label}
        </button>
      );
    } else {
      nodes.push(<React.Fragment key={k++}>{label}</React.Fragment>);
    }
    last = m.index + m[0].length;
  }
  if (last < raw.length) nodes.push(<React.Fragment key={k++}>{raw.slice(last)}</React.Fragment>);
  return <p className="text-xs leading-relaxed text-muted-foreground">{nodes}</p>;
}
