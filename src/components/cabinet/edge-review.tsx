import { ArrowLeft, Ban, Trash2 } from "lucide-react";
import { useMemo, useRef, useState } from "react";
import { Button } from "@/components/cabinet/button";
import { pieceObjectUrl, type Piece } from "@/lib/cabinet-store";
import type { Series } from "@/lib/library";

type EdgeTile = {
  piece: Piece;
  chapterNumber: number | null;
  chapterLabel: string;
  positionLabel: string;
};

export function EdgeReviewView({
  series,
  pieceById,
  blockedCount,
  onBack,
  onDelete,
  onBlockAcrossSeries,
  onClearBlocked,
  onInspect,
}: {
  series: Series;
  pieceById: Map<string, Piece>;
  blockedCount: number;
  onBack: () => void;
  onDelete: (ids: string[], label: string) => void;
  onBlockAcrossSeries: (ids: string[], shelfId: string) => void;
  onClearBlocked: () => void;
  onInspect: (id: string) => void;
}) {
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const anchorRef = useRef<number | null>(null);

  const tiles = useMemo<EdgeTile[]>(() => {
    const out: EdgeTile[] = [];
    for (const chapter of series.chapters) {
      const fullPieces = chapter.pieces
        .map((row) => pieceById.get(row.id))
        .filter((row): row is Piece => Boolean(row));
      const idxs = new Set<number>();
      if (fullPieces.length > 0) idxs.add(0);
      if (fullPieces.length > 1) idxs.add(fullPieces.length - 1);
      if (fullPieces.length > 2) idxs.add(fullPieces.length - 2);
      const sortedIdxs = [...idxs].sort((a, b) => a - b);
      const chLabel = chapter.number !== null ? `Ch. ${chapter.number}` : chapter.label;
      for (const idx of sortedIdxs) {
        const piece = fullPieces[idx];
        if (!piece) continue;
        out.push({
          piece,
          chapterNumber: chapter.number,
          chapterLabel: chLabel,
          positionLabel: idx === 0 ? "p.1" : `p.${idx + 1}/${fullPieces.length}`,
        });
      }
    }
    return out;
  }, [pieceById, series.chapters]);

  const selectedIds = useMemo(
    () => tiles.filter((tile) => selected.has(tile.piece.id)).map((tile) => tile.piece.id),
    [selected, tiles],
  );

  function toggleTile(id: string, index: number, shift: boolean) {
    if (shift && anchorRef.current !== null) {
      const start = Math.min(anchorRef.current, index);
      const end = Math.max(anchorRef.current, index);
      setSelected((current) => {
        const next = new Set(current);
        for (const tile of tiles.slice(start, end + 1)) next.add(tile.piece.id);
        return next;
      });
      return;
    }
    anchorRef.current = index;
    setSelected((current) => {
      const next = new Set(current);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  return (
    <section className="flex flex-col gap-4 rounded-lg border border-line bg-surface p-4">
      <div className="flex flex-wrap items-center justify-between gap-3 border-b border-line pb-3">
        <div className="flex items-center gap-3">
          <Button tone="quiet" onClick={onBack}>
            <ArrowLeft className="size-4" />
            Back
          </Button>
          <div>
            <h2 className="font-display text-xl font-semibold">Edge review · {series.name}</h2>
            <p className="text-sm text-muted tabular-nums">
              Showing first &amp; last 2 pages of each chapter ({tiles.length} pages across {series.chapters.length}{" "}
              chapters)
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <Button
            tone="danger"
            disabled={selectedIds.length === 0}
            onClick={() => {
              onDelete(selectedIds, `${selectedIds.length} edge page${selectedIds.length === 1 ? "" : "s"}`);
              setSelected(new Set());
            }}
          >
            <Trash2 className="size-4" />
            {selectedIds.length > 0 ? `Delete ${selectedIds.length}` : "Delete"}
          </Button>
          <Button
            tone="quiet"
            disabled={selectedIds.length === 0}
            onClick={() => {
              onBlockAcrossSeries(selectedIds, series.shelfId);
              setSelected(new Set());
            }}
          >
            <Ban className="size-4" />
            Block across series
          </Button>
          {blockedCount > 0 ? (
            <Button tone="quiet" onClick={onClearBlocked}>
              Clear blocked ({blockedCount})
            </Button>
          ) : null}
          {selectedIds.length > 0 ? (
            <Button tone="quiet" onClick={() => setSelected(new Set())}>
              Clear selection
            </Button>
          ) : null}
        </div>
      </div>

      {tiles.length === 0 ? (
        <p className="py-8 text-center text-sm text-muted">No edge pages to review.</p>
      ) : (
        <div className="grid grid-cols-3 gap-3 sm:grid-cols-4 md:grid-cols-6">
          {tiles.map((tile, index) => {
            const isSelected = selected.has(tile.piece.id);
            const src = pieceObjectUrl(tile.piece.id);
            return (
              <button
                key={tile.piece.id}
                type="button"
                data-edge-piece={tile.piece.id}
                aria-pressed={isSelected}
                onClick={(event) => toggleTile(tile.piece.id, index, event.shiftKey)}
                onDoubleClick={() => onInspect(tile.piece.id)}
                className={`overflow-hidden rounded-md border bg-raised text-left transition-colors ${
                  isSelected ? "border-brass ring-2 ring-brass" : "border-line hover:border-brass/60"
                }`}
              >
                {src ? (
                  <img
                    src={src}
                    alt={`${tile.chapterLabel} ${tile.positionLabel}`}
                    loading="lazy"
                    className="aspect-[3/4] w-full bg-bg object-contain"
                  />
                ) : (
                  <span className="block aspect-[3/4] bg-bg" />
                )}
                <span className="flex items-center justify-between gap-1 px-2 py-1.5 text-xs text-muted tabular-nums">
                  <span className="truncate font-medium text-fg">
                    {tile.chapterLabel} · {tile.positionLabel}
                  </span>
                  {tile.piece.width > 0 ? (
                    <span className="shrink-0">
                      {tile.piece.width}×{tile.piece.height}
                    </span>
                  ) : null}
                </span>
              </button>
            );
          })}
        </div>
      )}
    </section>
  );
}
