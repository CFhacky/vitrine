import type { FocusEvent } from "react";

// Radix wraps the first and last Tab stops with preventScroll. In a long
// dialog that can leave the focused control several screens away.
export function revealDialogFocus({ target }: FocusEvent<HTMLElement>) {
  // Text fields can match :focus-visible on pointer down. Do not move
  // a partially visible field while the user is pressing it.
  if (target.matches(":focus-visible:not(:active)")) target.scrollIntoView({ block: "nearest" });
}
