import { useLayoutEffect, useRef, useState } from "react";
import type { Collection } from "@/lib/gallery";

// The gallery and reader replace each other. Keep browsing choices in this tab
// and resolve the opener again by identity after the library remounts.
export function useLibraryNavigation(reading: boolean, shelf: string | null, gallery: boolean, searching: boolean) {
  const [collection, setCollection] = useState<Collection>("all");
  const [showHistory, setShowHistory] = useState(false);
  const previous = useRef({ reading, shelf, searching });
  const opener = useRef("");
  useLayoutEffect(() => {
    const before = previous.current;
    previous.current = { reading, shelf, searching };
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
    } else if (shelf && !searching && (
      shelf !== before.shelf || (before.searching && document.activeElement === document.body)
    )) {
      // A result can link back to the already selected shelf. Only reclaim
      // lost focus when filtering ends, never pull it from the search field.
      document.getElementById("vt-library")?.scrollIntoView();
      const heading = anchor("series");
      heading?.focus({ preventScroll: true });
      if (heading && heading.getBoundingClientRect().bottom > window.innerHeight)
        heading.scrollIntoView({ block: "start" });
    } else if (!shelf && before.shelf && gallery) {
      const cover = anchor("cover-" + before.shelf);
      (cover ?? anchor("collection"))?.focus();
      if (cover && cover.getBoundingClientRect().height > window.innerHeight)
        cover.querySelector("strong")?.scrollIntoView({ block: "start" });
    }
  }, [reading, shelf, gallery, searching]);
  return {
    remember(name: string) {
      if (!reading) opener.current = name;
    },
    choices: { collection, setCollection, showHistory, setShowHistory },
  };
}
