import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type ReactNode,
} from "react";
import { cardKey } from "@/lib/deckCodec";
import type { CardHit } from "@/lib/types";

interface HoverState {
  name: string;
  imageUrl: string | null;
  x: number;
  y: number;
}

interface CardPreviewContextValue {
  seedImages: (cards: CardHit[]) => void;
  showPreview: (name: string, rect: DOMRect, directImageUrl?: string | null) => void;
  hidePreview: () => void;
}

const CardPreviewContext = createContext<CardPreviewContextValue | null>(null);

const PREVIEW_W = 232;
const PREVIEW_H = 324;
const MARGIN = 12;

function clampPosition(rect: DOMRect): { x: number; y: number } {
  const vw = window.innerWidth;
  const vh = window.innerHeight;
  // Prefer placing to the right of the hovered card name; flip left if not enough space
  let x = rect.right + MARGIN;
  if (x + PREVIEW_W + MARGIN > vw) {
    x = rect.left - PREVIEW_W - MARGIN;
  }
  if (x < MARGIN) {
    x = Math.max(MARGIN, Math.min(vw - PREVIEW_W - MARGIN, rect.left));
  }
  let y = rect.top - 24;
  if (y + PREVIEW_H + MARGIN > vh) {
    y = vh - PREVIEW_H - MARGIN;
  }
  if (y < MARGIN) y = MARGIN;
  return { x, y };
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

  const [hover, setHover] = useState<HoverState | null>(null);

  const seedImages = useCallback((cards: CardHit[]) => {
    for (const c of cards) {
      if (c?.name && c.image_url) {
        cacheRef.current.set(cardKey(c.name), c.image_url);
      }
    }
  }, []);

  const hidePreview = useCallback(() => {
    activeKeyRef.current = null;
    setHover(null);
  }, []);

  const showPreview = useCallback((name: string, rect: DOMRect, directImageUrl?: string | null) => {
    const key = cardKey(name);
    if (!key) return;
    activeKeyRef.current = key;

    if (directImageUrl) {
      cacheRef.current.set(key, directImageUrl);
    }
    const cached = directImageUrl || cacheRef.current.get(key) || null;
    const pos = clampPosition(rect);
    setHover({ name, imageUrl: cached, x: pos.x, y: pos.y });

    if (!cached) {
      resolveRef
        .current(name)
        .then((hit) => {
          if (!hit?.image_url) return;
          cacheRef.current.set(key, hit.image_url);
          if (activeKeyRef.current === key) {
            setHover((prev) => (prev && cardKey(prev.name) === key ? { ...prev, imageUrl: hit.image_url } : prev));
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

  return (
    <CardPreviewContext.Provider value={{ seedImages, showPreview, hidePreview }}>
      {children}
      {hover && hover.imageUrl && (
        <div
          aria-hidden="true"
          className="pointer-events-none fixed z-[70] hidden overflow-hidden rounded-xl border border-border/80 bg-popover shadow-2xl md:block"
          style={{
            left: `${hover.x}px`,
            top: `${hover.y}px`,
            width: `${PREVIEW_W}px`,
            height: `${PREVIEW_H}px`,
          }}
        >
          <img
            src={hover.imageUrl}
            alt={hover.name}
            className="h-full w-full object-cover"
          />
        </div>
      )}
    </CardPreviewContext.Provider>
  );
}

export function useCardPreview() {
  return useContext(CardPreviewContext);
}

/** Spread onto any card-name button/element to show its card image on mouse hover (ignored on touch). */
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
    onMouseDown: () => {
      ctx.hidePreview();
    },
  };
}
