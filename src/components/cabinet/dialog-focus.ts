import type { FocusEvent } from "react";

// Radix uses preventScroll to wrap Tab. WebKit sometimes omits :focus-visible
// on that programmatic focus, so reveal offscreen targets too. Leave partially
// visible pointer targets alone to avoid moving them between press and release.
function reveal(dialog: HTMLElement, target: Element) {
  if (!target.matches(":focus-visible:not(:active)")) {
    const bounds = dialog.getBoundingClientRect();
    const rect = target.getBoundingClientRect();
    if (rect.top < bounds.bottom && rect.bottom > bounds.top) return;
  }
  target.scrollIntoView({ block: "nearest" });
}

export function revealDialogFocus({ currentTarget, target }: FocusEvent<HTMLElement>) {
  reveal(currentTarget, target);
}

// A resize can hide the current stop without a focus event, especially in
// an empty dialog whose only enabled control is Close.
function watchDialogFocus(dialog: HTMLDivElement | null, heading?: Element | null) {
  if (!dialog) return;
  const observer = new ResizeObserver(() => {
    const active = document.activeElement;
    if (active && dialog.contains(active)) reveal(dialog, active);
  });
  observer.observe(dialog);
  if (heading) observer.observe(heading);
  return () => observer.disconnect();
}

export const dialogFocus = { ref: watchDialogFocus, onFocusCapture: revealDialogFocus };

// A reader panel can already fill the viewport when larger type reflows
// every row above the active control. Its heading still tracks text size.
export const sidePanelFocus = {
  ref: (panel: HTMLDivElement | null) => watchDialogFocus(panel, panel?.querySelector("h2")),
  onFocusCapture: revealDialogFocus,
};
