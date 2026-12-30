import { dialogFocus } from "./dialog-focus";
import * as Dialog from "@radix-ui/react-dialog";
import { Button } from "@/components/cabinet/button";
import { KEY_GUIDE } from "@/lib/keys";
import { useModalFocus } from "./use-modal-focus";

export function KeysSheet({ open, onClose }: { open: boolean; onClose: () => void }) {
  const focus = useModalFocus();
  return (
    <Dialog.Root
      open={open}
      onOpenChange={(next) => {
        if (!next) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="fixed inset-0 z-50 bg-ink/80" />
        <Dialog.Content {...dialogFocus}
          {...focus}
          className="fixed inset-x-0 bottom-0 z-50 mx-auto flex max-h-[85dvh] w-full max-w-3xl flex-col gap-4 overflow-auto rounded-t-lg border border-line bg-surface p-4 md:inset-y-auto md:top-1/2 md:-translate-y-1/2 md:rounded-lg md:p-6"
          onKeyDown={(event) => {
            if (event.key === "?" || event.key === "F1") {
              event.preventDefault();
              onClose();
            }
          }}
        >
          <div className="flex items-center justify-between gap-3">
            <Dialog.Title className="text-xl">Keys</Dialog.Title>
            <Button tone="quiet" onClick={onClose}>
              Close
            </Button>
          </div>
          <Dialog.Description className="text-sm text-muted">
            Use Command instead of Ctrl on Mac. Reader shortcuts follow your reading direction.
          </Dialog.Description>
          <ul
            className="grid min-h-[min(10rem,55dvh)] gap-x-8 overflow-y-auto sm:grid-cols-2"
            tabIndex={0}
            aria-label="Keyboard shortcuts"
          >
            {KEY_GUIDE.map((item) => (
              <li
                key={item.id}
                className="flex flex-wrap items-baseline justify-between gap-3 border-b border-line py-2"
              >
                <span className="text-sm">{item.label}</span>
                <kbd className="shrink-0 text-sm text-brass">{item.keys}</kbd>
              </li>
            ))}
          </ul>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}
