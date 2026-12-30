import type { FocusEvent } from "react";

// Radix wraps the first and last Tab stops with preventScroll. In a long
// dialog that can leave the focused control several screens away.
export function revealDialogFocus({ target }: FocusEvent<HTMLElement>) {
  if (target.matches(":focus-visible")) target.scrollIntoView({ block: "nearest" });
}
