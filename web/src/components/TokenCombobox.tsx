import { useCallback, useEffect, useRef, useState } from "react";
import { ManaSymbols } from "@/components/ManaText";
import { Input } from "@/components/ui/input";
import { cn } from "@/lib/utils";

export interface ComboOption {
  value: string;
  label: string;
  meta?: string;
}

interface TokenComboboxProps {
  id?: string;
  value: string;
  onChange: (next: string) => void;
  onCommit?: (next: string) => void;
  placeholder?: string;
  ariaLabel?: string;
  separator?: string;
  multiSep?: boolean;
  minChars?: number;
  debounceMs?: number;
  fetchOptions: (token: string) => ComboOption[] | Promise<ComboOption[]>;
  className?: string;
}

export function TokenCombobox({
  id,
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
  className,
}: TokenComboboxProps) {
  const [open, setOpen] = useState(false);
  const [options, setOptions] = useState<ComboOption[]>([]);
  const [activeIdx, setActiveIdx] = useState(-1);
  const seqRef = useRef(0);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);
  const listId = `${id || "cb"}-listbox`;

  const lastSepIndex = (v: string) => {
    if (multiSep) {
      let last = -1;
      for (let i = 0; i < v.length; i++) {
        if (v[i] === "," || v[i] === ";") last = i;
      }
      return last;
    }
    return v.lastIndexOf(separator);
  };

  const close = useCallback(() => {
    if (timerRef.current) {
      clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    seqRef.current += 1;
    setOpen(false);
    setOptions([]);
    setActiveIdx(-1);
  }, []);

  useEffect(() => {
    const form = inputRef.current?.form;
    if (!form) return;
    form.addEventListener("submit", close);
    return () => form.removeEventListener("submit", close);
  }, [close]);

  // Keep active keyboard-selected option scrolled into view
  useEffect(() => {
    if (!open || activeIdx < 0) return;
    document.getElementById(`${listId}-opt-${activeIdx}`)?.scrollIntoView({ block: "nearest" });
  }, [open, activeIdx, listId]);

  useEffect(() => () => {
    if (timerRef.current) clearTimeout(timerRef.current);
  }, []);

  const triggerFetch = (rawVal: string) => {
    if (timerRef.current) clearTimeout(timerRef.current);
    const idx = lastSepIndex(rawVal);
    const tok = (idx >= 0 ? rawVal.slice(idx + 1) : rawVal).trim();
    if (tok.length < minChars) {
      close();
      return;
    }
    timerRef.current = setTimeout(async () => {
      const mySeq = ++seqRef.current;
      try {
        const res = await fetchOptions(tok);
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
    const idx = lastSepIndex(value);
    const nextVal =
      idx >= 0 ? `${value.slice(0, idx + 1).trimEnd()} ${opt.value}` : opt.value;
    onChange(nextVal);
    close();
    onCommit?.(nextVal);
  };

  return (
    <div className={cn("relative w-full", className)}>
      <Input
        ref={inputRef}
        id={id}
        type="text"
        value={value}
        placeholder={placeholder}
        aria-label={ariaLabel}
        autoComplete="off"
        role="combobox"
        aria-autocomplete="list"
        aria-expanded={open}
        aria-controls={listId}
        aria-activedescendant={open && activeIdx >= 0 ? `${listId}-opt-${activeIdx}` : undefined}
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

      {open && options.length > 0 && (
        <ul
          id={listId}
          role="listbox"
          className="absolute left-0 right-0 top-[calc(100%+4px)] z-50 max-h-60 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md"
        >
          {options.map((opt, idx) => (
            <li
              key={`${opt.value}-${idx}`}
              id={`${listId}-opt-${idx}`}
              role="option"
              aria-selected={idx === activeIdx}
              onMouseDown={(e) => {
                e.preventDefault();
                commit(opt);
              }}
              className={cn(
                "flex cursor-pointer items-center justify-between gap-2 rounded-sm px-2.5 py-1.5 text-sm",
                idx === activeIdx ? "bg-accent text-accent-foreground" : "hover:bg-accent/60"
              )}
            >
              <span className="truncate font-medium">{opt.label}</span>
              {opt.meta && (
                opt.meta.includes("{") ? (
                  <ManaSymbols text={opt.meta} className="shrink-0 text-xs" />
                ) : (
                  <span className="shrink-0 text-xs text-muted-foreground">{opt.meta}</span>
                )
              )}
            </li>
          ))}
        </ul>
      )}
    </div>
  );
}
