import { useRef } from "react";

// A controlled Radix dialog opened from multiple buttons or shortcuts has no
// Dialog.Trigger for Radix to return to. Remember only the live opener.
export function useModalFocus(options: FocusOptions = { preventScroll: true }) {
  const opener = useRef<HTMLElement | null>(null);
  return {
    onOpenAutoFocus() {
      const element = document.activeElement;
      opener.current = element instanceof HTMLElement ? element : null;
    },
    onCloseAutoFocus(event: Event) {
      const target = opener.current;
      opener.current = null;
      if (target?.isConnected && target !== document.body) {
        event.preventDefault();
        target.focus(options);
      }
    },
  };
}
