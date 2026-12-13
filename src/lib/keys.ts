export type Action =
  | "next"
  | "prev"
  | "down"
  | "up"
  | "first"
  | "last"
  | "pageDown"
  | "pageUp"
  | "open"
  | "close"
  | "mark"
  | "extendNext"
  | "extendPrev"
  | "extendDown"
  | "extendUp"
  | "selectAll"
  | "clearMarks"
  | "remove"
  | "undo"
  | "search"
  | "find"
  | "address"
  | "gather"
  | "nextChapter"
  | "prevChapter"
  | "allChapters"
  | "layout"
  | "sort"
  | "newShelf"
  | "rename"
  | "export"
  | "addFiles"
  | "help"
  | "nextShelf"
  | "prevShelf"
  | "shelf"
  | "tag"
  | "move"
  | "copyTitle"
  | "copyPicture"
  | "keep"
  | "selectNew"
  | "scroll"
  | "allPieces"
  | "unsorted"
  | "inspector"
  | "captions"
  | "gatherPanel"
  | "focusShelves";

export type Command = { id: Action; shelf?: number };

export type KeyLike = {
  key: string;
  metaKey: boolean;
  ctrlKey: boolean;
  altKey: boolean;
  shiftKey: boolean;
};

export const KEY_GUIDE: { id: Action; keys: string; label: string }[] = [
  { id: "next", keys: "→ ↓ or D S", label: "Next picture or the next row" },
  { id: "prev", keys: "← ↑ or A W", label: "Previous picture or the previous row" },
  { id: "open", keys: "Enter", label: "Open the picture" },
  { id: "close", keys: "Esc", label: "Close what is open" },
  { id: "mark", keys: "Space", label: "Mark the picture. Shift-click does a range." },
  { id: "search", keys: "/", label: "Search" },
  { id: "remove", keys: "Delete", label: "Remove the marked pictures" },
  { id: "undo", keys: "Ctrl+Z", label: "Undo the last remove" },
];

export type MoveDir = "next" | "prev" | "down" | "up" | "first" | "last" | "pageDown" | "pageUp";

export function moveIndex(index: number, count: number, dir: MoveDir, cols: number, page: number): number {
  if (count <= 0) return -1;
  if (dir === "first") return 0;
  if (dir === "last") return count - 1;
  if (index < 0) return dir === "prev" || dir === "up" || dir === "pageUp" ? count - 1 : 0;
  if (dir === "next") return (index + 1) % count;
  if (dir === "prev") return (index - 1 + count) % count;
  const step = dir === "down" || dir === "up" ? Math.max(1, cols) : Math.max(1, page);
  if (dir === "down" || dir === "pageDown") return Math.min(count - 1, index + step);
  return Math.max(0, index - step);
}

function mod(event: KeyLike): boolean {
  return event.metaKey || event.ctrlKey;
}

function letter(event: KeyLike, value: string): boolean {
  return event.key.toLowerCase() === value;
}

export function matchKey(event: KeyLike): Command | null {
  if (event.altKey) return null;
  const key = event.key;
  const shifted = event.shiftKey;
  const modified = mod(event);

  if (key === "Escape") return { id: "close" };
  if (key === "F1" || key === "?") return { id: "help" };
  if (key === "F2") return { id: "rename" };
  if (key === "Enter" && modified) return { id: "gather" };
  if (key === "Enter" && shifted) return { id: "keep" };
  if (key === "Enter") return { id: "open" };
  if (key === " " || key === "Spacebar") return { id: "mark" };
  if (key === "Delete" || key === "Backspace") return { id: "remove" };
  if (key === "Home") return { id: "first" };
  if (key === "End") return { id: "last" };
  if (key === "PageDown") return { id: "pageDown" };
  if (key === "PageUp") return { id: "pageUp" };
  if (key === "ArrowRight") return { id: shifted ? "extendNext" : "next" };
  if (key === "ArrowLeft") return { id: shifted ? "extendPrev" : "prev" };
  if (key === "ArrowDown") return { id: shifted ? "extendDown" : "down" };
  if (key === "ArrowUp") return { id: shifted ? "extendUp" : "up" };
  if (key === "/" && !modified) return { id: "search" };
  if (key === "." && !modified) return { id: "scroll" };
  if (key === "]" && !modified) return { id: "nextChapter" };
  if (key === "[" && !modified) return { id: "prevChapter" };
  if (key === "0" && !modified) return { id: "allChapters" };
  if (!modified && key >= "1" && key <= "9") return { id: "shelf", shelf: Number(key) };

  if (modified && shifted && letter(event, "a")) return { id: "clearMarks" };
  if (modified && shifted && letter(event, "n")) return { id: "newShelf" };
  if (modified && !shifted && letter(event, "a")) return { id: "selectAll" };
  if (modified && !shifted && letter(event, "f")) return { id: "find" };
  if (modified && !shifted && letter(event, "k")) return { id: "address" };
  if (modified && !shifted && letter(event, "o")) return { id: "addFiles" };
  if (modified && !shifted && letter(event, "s")) return { id: "export" };
  if (modified && !shifted && letter(event, "z")) return { id: "undo" };
  if (modified && !shifted && letter(event, "c")) return { id: "copyPicture" };

  if (modified || shifted) return null;
  if (letter(event, "d")) return { id: "next" };
  if (letter(event, "a")) return { id: "prev" };
  if (letter(event, "s")) return { id: "down" };
  if (letter(event, "w")) return { id: "up" };
  if (letter(event, "v")) return { id: "layout" };
  if (letter(event, "o")) return { id: "sort" };
  if (letter(event, "e")) return { id: "export" };
  if (letter(event, "j")) return { id: "nextShelf" };
  if (letter(event, "k")) return { id: "prevShelf" };
  if (letter(event, "t")) return { id: "tag" };
  if (letter(event, "m")) return { id: "move" };
  if (letter(event, "c")) return { id: "copyTitle" };
  if (letter(event, "n")) return { id: "selectNew" };
  if (letter(event, "g")) return { id: "allPieces" };
  if (letter(event, "u")) return { id: "unsorted" };
  if (letter(event, "i")) return { id: "inspector" };
  if (letter(event, "f")) return { id: "captions" };
  if (letter(event, "h")) return { id: "gatherPanel" };
  if (letter(event, "l")) return { id: "focusShelves" };
  return null;
}

const WHILE_TYPING = new Set<Action>(["close", "search", "find", "address", "gather", "help"]);

export function runsWhileTyping(id: Action): boolean {
  return WHILE_TYPING.has(id);
}

export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable;
}

export function isControlTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  return tag === "BUTTON" || tag === "A" || tag === "SUMMARY";
}
