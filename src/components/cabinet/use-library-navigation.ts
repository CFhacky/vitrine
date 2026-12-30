import { useLayoutEffect, useRef, useState } from "react";
import type { Collection } from "@/lib/gallery";

// The gallery and reader replace each other. Keep browsing choices in this tab
// and resolve the opener again by identity after the library remounts.
export function useLibraryNavigation(reading: boolean, shelf: string | null, gallery: boolean) {
  const [collection, setCollection] = useState<Collection>("all");
  const [showHistory, setShowHistory] = useState(false);
  const previous = useRef({ reading, shelf });
  const opener = useRef("");
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { reading, shelf };
    if (reading) return;
    const anchor = (name: string) =>
      document.querySelector<HTMLElement>('[data-library-anchor="' + CSS.escape(name) + '"]');
    if (before.reading) {
      const target =
        anchor(opener.current) ??
        anchor("history") ??
        anchor("collection") ??
        document.getElementById("search");
      target?.focus();
      opener.current = "";
    } else if (shelf && shelf !== before.shelf) {
      document.getElementById("vt-library")?.scrollIntoView();
      anchor("series")?.focus({ preventScroll: true });
    } else if (!shelf && before.shelf && gallery) {
      (anchor("cover-" + before.shelf) ?? anchor("collection"))?.focus();
    }
  }, [reading, shelf, gallery]);
  return {
    remember(name: string) {
      if (!reading) opener.current = name;
    },
    choices: { collection, setCollection, showHistory, setShowHistory },
  };
}
