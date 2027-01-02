import { useMemo } from "react";
import { Plus, Search } from "lucide-react";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { TagDescription } from "@/components/ManaText";
import type { TagItem } from "@/lib/types";

interface TagsViewProps {
  query: string;
  onQueryChange: (q: string) => void;
  allTags: TagItem[];
  onAddTag: (slug: string) => void;
  onSearchOnlyTag: (slug: string) => void;
  inputRef?: React.RefObject<HTMLInputElement | null>;
}

export function TagsView({
  query,
  onQueryChange,
  allTags,
  onAddTag,
  onSearchOnlyTag,
  inputRef,
}: TagsViewProps) {
  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allTags;
    return allTags.filter(
      (t) => t.slug.includes(q) || (t.description || "").toLowerCase().includes(q)
    );
  }, [allTags, query]);

  const shown = filtered.slice(0, 120);

  return (
    <div className="space-y-4">
      <Card className="p-4">
        <div className="relative">
          <Search className="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground" />
          <Input
            ref={inputRef}
            type="search"
            value={query}
            onChange={(e) => onQueryChange(e.target.value)}
            placeholder={`Search ${allTags.length > 0 ? allTags.length.toLocaleString() : "2,700+"} card categories (e.g. ramp, card draw, sweeper, token, sacrifice)`}
            aria-label="Filter card categories"
            className="pl-9 [&::-webkit-search-cancel-button]:hidden"
          />
        </div>
        <p className="mt-2 text-xs text-muted-foreground">
          Click <strong>+ Add to filters</strong> to combine with your active search, or{" "}
          <strong>Search only</strong> to browse just that category.
        </p>
      </Card>

      <p className="text-xs text-muted-foreground" aria-live="polite">
        {filtered.length.toLocaleString()} tags matching
        {filtered.length > shown.length ? ` (showing top ${shown.length})` : ""}
      </p>

      <div id="tags-list" className="grid grid-cols-1 gap-2.5 sm:grid-cols-2 lg:grid-cols-3">
        {shown.map((t) => (
          <Card key={t.slug} className="flex flex-col gap-2 p-3.5 transition-colors hover:border-ring/60">
            <div className="flex items-start justify-between gap-2">
              <span className="break-all font-mono text-sm font-semibold text-foreground">{t.slug}</span>
              <Badge variant="secondary" className="shrink-0 whitespace-nowrap text-[11px]">
                {t.cards.toLocaleString()} cards
              </Badge>
            </div>
            <TagDescription text={t.description} onTagClick={(slug) => onQueryChange(slug)} />
            <div className="mt-auto flex gap-1.5 pt-1">
              <Button
                type="button"
                variant="secondary"
                size="sm"
                onClick={() => onAddTag(t.slug)}
                className="h-7 gap-1 px-2.5 text-xs"
              >
                <Plus className="size-3" />
                Add to filters
              </Button>
              <Button
                type="button"
                variant="outline"
                size="sm"
                onClick={() => onSearchOnlyTag(t.slug)}
                className="h-7 px-2.5 text-xs"
              >
                Search only
              </Button>
            </div>
          </Card>
        ))}
      </div>
    </div>
  );
}
