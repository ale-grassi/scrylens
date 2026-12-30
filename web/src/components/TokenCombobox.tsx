import { type ReactNode, type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { CardArtworkImg, type SemanticTone, ToneBadge } from "@/components/CardVisuals";
import { ManaSymbols } from "@/components/ManaText";
import { Input } from "@/components/ui/input";
import { smallImageUrl } from "@/lib/deckCodec";
import { cn } from "@/lib/utils";

export interface ComboOption {
  value: string;
  label: string;
  meta?: string;
  description?: string;
  imageUrl?: string;
  badges?: Array<{ label: string; tone: SemanticTone; title?: string }>;
}

export interface TokenRange {
  token: string;
  replaceStart: number;
  replaceEnd: number;
  minChars?: number;
}

interface TokenComboboxProps {
  id?: string;
  type?: string;
  value: string;
  onChange: (next: string) => void;
  onCommit?: (next: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  separator?: string;
  multiSep?: boolean;
  minChars?: number;
  debounceMs?: number;
  fetchOptions: (token: string, rawVal: string) => ComboOption[] | Promise<ComboOption[]>;
  extractToken?: (rawVal: string) => TokenRange | null;
  formatSelected?: (opt: ComboOption, rawVal: string, range: TokenRange) => string;
  inputRef?: RefObject<HTMLInputElement | null>;
  leadingAddon?: ReactNode;
  trailingAddon?: ReactNode;
  className?: string;
  inputClassName?: string;
}

export function TokenCombobox({
  id,
  type = "text",
  value,
  onChange,
  onCommit,
  placeholder,
  ariaLabel,
  separator = ",",
  multiSep = false,
  minChars = 1,
  debounceMs = 60,
  fetchOptions,
  extractToken,
  formatSelected,
  inputRef: externalInputRef,
  leadingAddon,
  trailingAddon,
  className,
  inputClassName,
}: TokenComboboxProps) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<ComboOption[]>([]);
  const [activeIdx, setActiveIdx] = useState(-1);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const internalInputRef = useRef<HTMLInputElement | null>(null);
  const activeRangeRef = useRef<TokenRange | null>(null);
  const listId = `${id || "cb"}-listbox`;

  const setMergedRef = useCallback(
    (el: HTMLInputElement | null) => {
      internalInputRef.current = el;
      if (externalInputRef) {
        externalInputRef.current = el;
      }
    },
    [externalInputRef]
  );

  const lastSepIndex = (v: string) => {
    if (multiSep) {
      let last = -1;
      for (let i = 0; i < v.length; i++) {
        if (v[i] === "," || v[i] === ";") last = i;
      }
      return last;
    }
    return separator ? v.lastIndexOf(separator) : -1;
  };

  const resolveTokenRange = (rawVal: string): TokenRange | null => {
    if (extractToken) return extractToken(rawVal);
    const idx = lastSepIndex(rawVal);
    const start = idx >= 0 ? idx + 1 : 0;
    return {
      token: rawVal.slice(start).trim(),
      replaceStart: start,
      replaceEnd: rawVal.length,
      minChars,
    };
  };

  const close = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    seqRef.current += 1;
    activeRangeRef.current = null;
    setOpen(false);
    setOptions([]);
    setActiveIdx(-1);
  }, []);

  useEffect(() => {
    const form = internalInputRef.current?.form;
    if (!form) return;
    form.addEventListener("submit", close);
    return () => form.removeEventListener("submit", close);
  }, [close]);

  // Keep active keyboard-selected option scrolled into view
  useEffect(() => {
    if (!open || activeIdx < 0) return;
    const el = document.getElementById(`${listId}-opt-${activeIdx}`);
    el?.scrollIntoView({ block: "nearest" });
  }, [open, activeIdx, listId]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const triggerFetch = (rawVal: string) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const range = resolveTokenRange(rawVal);
    const needed = range?.minChars ?? minChars;
    if (!range || range.token.length < needed) {
      close();
      return;
    }
    activeRangeRef.current = range;
    timerRef.current = setTimeout(async () => {
      const mySeq = ++seqRef.current;
      try {
        const res = await fetchOptions(range.token, rawVal);
        if (mySeq !== seqRef.current) return;
        const sliced = Array.isArray(res) ? res.slice(0, 12) : [];
        setOptions(sliced);
        setActiveIdx(sliced.length ? 0 : -1);
        setOpen(sliced.length > 0);
      } catch {
        if (mySeq === seqRef.current) close();
      }
    }, debounceMs);
  };

  const commit = (opt: ComboOption) => {
    const range = activeRangeRef.current ?? resolveTokenRange(value);
    let nextVal: string;
    if (formatSelected && range) {
      nextVal = formatSelected(opt, value, range);
    } else if (extractToken && range) {
      nextVal = `${value.slice(0, range.replaceStart)}${opt.value}${value.slice(range.replaceEnd)}`;
    } else {
      const idx = lastSepIndex(value);
      nextVal = idx >= 0 ? `${value.slice(0, idx + 1).trimEnd()} ${opt.value}` : opt.value;
    }
    onChange(nextVal);
    close();
    onCommit?.(nextVal);
  };

  return (
    <div className={cn("relative w-full", className)}>
      {leadingAddon}
      <Input
        ref={setMergedRef}
        id={id}
        type={type}
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && activeIdx >= 0 ? `${listId}-opt-${activeIdx}` : undefined}
        className={inputClassName}
        onChange={(e) => {
          const next = e.target.value;
          onChange(next);
          triggerFetch(next);
        }}
        onKeyDown={(e) => {
          if (!open || !options.length) return;
          if (e.key === "ArrowDown") {
            e.preventDefault();
            setActiveIdx((i) => (i + 1) % options.length);
          } else if (e.key === "ArrowUp") {
            e.preventDefault();
            setActiveIdx((i) => (i - 1 + options.length) % options.length);
          } else if (e.key === "Enter" && activeIdx >= 0) {
            e.preventDefault();
            commit(options[activeIdx]);
          } else if (e.key === "Escape") {
            e.preventDefault();
            e.stopPropagation();
            close();
          }
        }}
        onBlur={() => {
          setTimeout(close, 120);
        }}
      />
      {trailingAddon}

      {open && options.length > 0 && (() => {
        const hasImages = options.some((o) => Boolean(o.imageUrl));
        const activeOpt = activeIdx >= 0 ? options[activeIdx] : options[0];
        return (
          <div
            className={cn(
              "absolute left-0 right-0 top-[calc(100%+4px)] z-50 overflow-hidden rounded-md border bg-popover text-popover-foreground shadow-lg",
              hasImages && "flex sm:min-w-[min(calc(100vw-2rem),34rem)]"
            )}
          >
            <ul
              id={listId}
              role="listbox"
              className={cn(
                "min-w-0 flex-1 overflow-y-auto p-1",
                hasImages ? "max-h-[376px]" : "max-h-64"
              )}
            >
              {options.map((opt, idx) => {
                const thumb = opt.imageUrl ? smallImageUrl(opt.imageUrl) || opt.imageUrl : "";
                return (
                  <li
                    key={`${opt.value}-${idx}`}
                    id={`${listId}-opt-${idx}`}
                    role="option"
                    aria-selected={idx === activeIdx}
                    onPointerEnter={() => setActiveIdx(idx)}
                    onMouseDown={(e) => {
                      e.preventDefault();
                      commit(opt);
                    }}
                    className={cn(
                      "flex cursor-pointer items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-sm",
                      idx === activeIdx ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"
                    )}
                  >
                    <span className="flex min-w-0 items-center gap-2">
                      {thumb && (
                        <span className="mtg-card-radius aspect-[488/680] h-8 shrink-0 overflow-hidden bg-[#14110f]">
                          <CardArtworkImg
                            src={thumb}
                            alt=""
                            loading="lazy"
                            imgClassName="h-full w-full scale-[1.02] object-cover"
                          />
                        </span>
                      )}
                      <span className="min-w-0">
                        <span className="flex items-center gap-1.5">
                          <span className="truncate font-medium">{opt.label}</span>
                          {opt.badges?.map((b, bi) => (
                            <ToneBadge
                              key={`${b.label}-${bi}`}
                              tone={b.tone}
                              title={b.title}
                              className="shrink-0 px-1.5 py-0.5 text-[9px]"
                            >
                              {b.label}
                            </ToneBadge>
                          ))}
                        </span>
                        {opt.description && (
                          <span className="block truncate text-[11px] text-muted-foreground">
                            {opt.description}
                          </span>
                        )}
                      </span>
                    </span>
                    {opt.meta &&
                      (opt.meta.includes("{") ? (
                        <ManaSymbols text={opt.meta} className="shrink-0 text-xs" />
                      ) : (
                        <span className="shrink-0 text-xs text-muted-foreground">{opt.meta}</span>
                      ))}
                  </li>
                );
              })}
            </ul>
            {hasImages && activeOpt?.imageUrl && (
              <div
                aria-hidden="true"
                onMouseDown={(e) => {
                  e.preventDefault();
                  commit(activeOpt);
                }}
                title={`Select ${activeOpt.label}`}
                className="hidden w-[236px] shrink-0 cursor-pointer flex-col items-center justify-center border-l border-border/60 bg-muted/20 p-2.5 sm:flex lg:w-[272px]"
              >
                <div className="mtg-card-radius aspect-[488/680] w-full overflow-hidden bg-[#14110f] shadow-md">
                  <CardArtworkImg
                    key={activeOpt.imageUrl}
                    src={activeOpt.imageUrl}
                    alt={activeOpt.label}
                    loading="eager"
                    imgClassName="h-full w-full scale-[1.008] object-cover"
                  />
                </div>
              </div>
            )}
          </div>
        );
      })()}
    </div>
  );
}
