import { Button } from "@/components/cabinet/button";
import { KEY_GUIDE } from "@/lib/keys";

export function KeysSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  if (!open) return null;
  return (
    <div
      className="fixed inset-0 z-50 flex items-end justify-center bg-ink/80 p-0 md:items-center md:p-6"
      role="presentation"
      onClick={onClose}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-labelledby="keys-title"
        className="flex max-h-[85dvh] w-full max-w-3xl flex-col gap-4 overflow-hidden rounded-t-lg border border-line bg-surface p-4 md:rounded-lg md:p-6"
        onClick={(event) => event.stopPropagation()}
      >
        <div className="flex items-center justify-between gap-3">
          <div>
          <h2 id="keys-title" className="text-xl">Keys</h2>
          </div>
          <Button tone="quiet" onClick={onClose}>
            Close
          </Button>
        </div>
        <p className="text-sm text-muted">
          You do not need these. The buttons do the work. On a Mac, Command does what Ctrl does.
        </p>
        <ul className="grid gap-x-8 overflow-y-auto sm:grid-cols-2">
          {KEY_GUIDE.map((item) => (
            <li key={`${item.id}-${item.keys}`} className="flex items-baseline justify-between gap-3 border-b border-line py-2">
              <span className="text-sm">{item.label}</span>
              <kbd className="shrink-0 text-sm text-brass">{item.keys}</kbd>
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
