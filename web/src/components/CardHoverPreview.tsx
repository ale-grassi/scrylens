import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent as ReactFocusEvent,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { createPortal } from "react-dom";
import { CardArtworkImg, usePreferredPrints } from "@/components/CardVisuals";
import { cardKey } from "@/lib/deckCodec";
import type { CardHit } from "@/lib/types";
import { cn } from "@/lib/utils";

interface HoverState {
  name: string;
  imageUrl: string | null;
  x: number;
  y: number;
  width: number;
  height: number;
}

interface CardPreviewContextValue {
  seedImages: (cards: CardHit[]) => void;
  showPreview: (name: string, rect: DOMRect, directImageUrl?: string | null) => void;
  hidePreview: () => void;
}

const CardPreviewContext = createContext<CardPreviewContextValue | null>(null);

// Large, crisp, uniform hover zoom preview (380×530 px default, scaled down only if viewport is smaller)
const PREVIEW_W = 380;
const PREVIEW_H = 530;
const MARGIN = 14;

function normalizePreviewUrl(url: string | null | undefined): string | null {
  if (!url) return null;
  return url.replace("/small/", "/normal/");
}

function clampPosition(rect: DOMRect): { x: number; y: number; width: number; height: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  const maxW = Math.max(180, vw - 2 * MARGIN);
  const maxH = Math.max(250, vh - 2 * MARGIN);
  const scale = Math.min(1, maxW / PREVIEW_W, maxH / PREVIEW_H);
  const width = Math.round(PREVIEW_W * scale);
  const height = Math.round(PREVIEW_H * scale);

  let x = rect.right + MARGIN;
  if (x + width + MARGIN > vw) {
    x = rect.left - width - MARGIN;
  }
  if (x < MARGIN) {
    x = Math.max(MARGIN, Math.min(vw - width - MARGIN, rect.left));
  }
  let y = rect.top - 40;
  if (y + height + MARGIN > vh) {
    y = vh - height - MARGIN;
  }
  if (y < MARGIN) y = MARGIN;
  return { x, y, width, height };
}

export function CardPreviewProvider({
  resolveCardDetail,
  children,
}: {
  resolveCardDetail: (name: string) => Promise<CardHit | null>;
  children: ReactNode;
}) {
  const cacheRef = useRef<Map<string, string>>(new Map());
  const activeKeyRef = useRef<string | null>(null);
  const resolveRef = useRef(resolveCardDetail);
  resolveRef.current = resolveCardDetail;

  const preferredPrints = usePreferredPrints();
  const preferredPrintsRef = useRef(preferredPrints);
  preferredPrintsRef.current = preferredPrints;

  const [hover, setHover] = useState<HoverState | null>(null);
  const [previewVisible, setPreviewVisible] = useState(false);

  const seedImages = useCallback((cards: CardHit[]) => {
    for (const c of cards) {
      const url = normalizePreviewUrl(c?.image_url);
      if (c?.name && url) {
        cacheRef.current.set(cardKey(c.name), url);
      }
    }
  }, []);

  const hidePreview = useCallback(() => {
    activeKeyRef.current = null;
    setHover(null);
    setPreviewVisible(false);
  }, []);

  const showPreview = useCallback((name: string, rect: DOMRect, directImageUrl?: string | null) => {
    const key = cardKey(name);
    if (!key) return;
    const pref = preferredPrintsRef.current[key]?.front;
    const cleanDirect = normalizePreviewUrl(pref || directImageUrl);
    if (cleanDirect) {
      cacheRef.current.set(key, cleanDirect);
    }
    const cached = cleanDirect || cacheRef.current.get(key) || null;
    const changed = activeKeyRef.current !== key;
    activeKeyRef.current = key;
    if (changed && !cached) setPreviewVisible(false);
    const pos = clampPosition(rect);
    setHover({ name, imageUrl: cached, ...pos });

    if (!cached) {
      resolveRef
        .current(name)
        .then((hit) => {
          const resolved = normalizePreviewUrl(hit?.image_url);
          if (!resolved) return;
          cacheRef.current.set(key, resolved);
          if (activeKeyRef.current === key) {
            setHover((prev) => (prev && cardKey(prev.name) === key ? { ...prev, imageUrl: resolved } : prev));
          }
        })
        .catch(() => {});
    }
  }, []);

  // Hide cleanly on scroll, click, pointerdown, blur, or Escape so previews never linger
  useEffect(() => {
    const onHide = () => {
      if (activeKeyRef.current !== null) hidePreview();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onHide();
    };
    window.addEventListener("scroll", onHide, true);
    window.addEventListener("pointerdown", onHide, true);
    window.addEventListener("click", onHide, true);
    window.addEventListener("blur", onHide);
    window.addEventListener("keydown", onKey);
    return () => {
      window.removeEventListener("scroll", onHide, true);
      window.removeEventListener("pointerdown", onHide, true);
      window.removeEventListener("click", onHide, true);
      window.removeEventListener("blur", onHide);
      window.removeEventListener("keydown", onKey);
    };
  }, [hidePreview]);

  // Memoize provider value so hover updates never re-render memoized card trees (Opus 2)
  const ctxValue = useMemo(
    () => ({ seedImages, showPreview, hidePreview }),
    [seedImages, showPreview, hidePreview]
  );

  const previewNode = hover ? (
    <div
      aria-hidden="true"
      className={cn(
        "mtg-card-radius pointer-events-none fixed z-[90] hidden overflow-hidden border border-border/80 bg-[#14110f] shadow-2xl ring-1 ring-black/40 md:block",
        previewVisible ? "opacity-100" : "opacity-0"
      )}
      style={{
        left: `${hover.x}px`,
        top: `${hover.y}px`,
        width: `${hover.width}px`,
        height: `${hover.height}px`,
      }}
    >
      <CardArtworkImg
        key={hover.imageUrl || hover.name}
        src={hover.imageUrl}
        alt={hover.name}
        loading="eager"
        onVisualStateChange={setPreviewVisible}
        imgClassName="h-full w-full scale-[1.008] object-cover"
      />
    </div>
  ) : null;

  return (
    <CardPreviewContext.Provider value={ctxValue}>
      {children}
      {previewNode && (typeof document !== "undefined" ? createPortal(previewNode, document.body) : previewNode)}
    </CardPreviewContext.Provider>
  );
}

export function useCardPreview() {
  return useContext(CardPreviewContext);
}

/** Spread onto any card-name element to show its unified 300×418 card image on hover and keyboard focus. */
export function useCardHoverHandlers(name: string, directImageUrl?: string | null) {
  const ctx = useContext(CardPreviewContext);
  if (!ctx) return {};
  return {
    onPointerEnter: (e: ReactPointerEvent<HTMLElement>) => {
      if (e.pointerType === "touch") return;
      ctx.showPreview(name, e.currentTarget.getBoundingClientRect(), directImageUrl);
    },
    onPointerLeave: () => {
      ctx.hidePreview();
    },
    onFocus: (e: ReactFocusEvent<HTMLElement>) => {
      if (e.currentTarget.matches(":focus-visible")) {
        ctx.showPreview(name, e.currentTarget.getBoundingClientRect(), directImageUrl);
      }
    },
    onBlur: () => {
      ctx.hidePreview();
    },
    onMouseDown: () => {
      ctx.hidePreview();
    },
  };
}

/** Single unified interactive card-name button with hover, keyboard focus preview, and click-to-inspect (Opus 3.2 / U6). */
export function CardName({
  name,
  imageUrl,
  onInspect,
  className,
  children,
}: {
  name: string;
  imageUrl?: string | null;
  onInspect?: (name: string) => void;
  className?: string;
  children?: ReactNode;
}) {
  const hoverHandlers = useCardHoverHandlers(name, imageUrl);
  if (!onInspect) {
    return (
      <span
        tabIndex={0}
        className={cn("cursor-default underline decoration-dotted decoration-muted-foreground/50 underline-offset-2", className)}
        {...hoverHandlers}
      >
        {children ?? name}
      </span>
    );
  }
  return (
    <button
      type="button"
      onClick={() => onInspect(name)}
      className={cn(
        "inline text-left font-medium underline-offset-2 hover:text-primary hover:underline focus-visible:text-primary focus-visible:underline focus-visible:outline-none",
        className
      )}
      {...hoverHandlers}
    >
      {children ?? name}
    </button>
  );
}
