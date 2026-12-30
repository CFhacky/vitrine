import assert from "node:assert/strict";
import test from "node:test";
import { createProgressWriter, writeProgress, type Progress, PROGRESS_KEY } from "./progress.ts";

const start: Progress = {
  history: ["a"],
  seen: ["a"],
  page: { chapter: "a" },
  bookmarks: ["a", "b"],
  exported: [],
  fit: "width",
  rtl: true,
};

function cabinet() {
  return {
    raw: JSON.stringify(start),
    full: false,
    getItem(key: string) {
      return key === PROGRESS_KEY ? this.raw : null;
    },
    setItem(key: string, value: string) {
      if (this.full) throw new DOMException("Full", "QuotaExceededError");
      if (key === PROGRESS_KEY) this.raw = value;
    },
  };
}

function turn(progress: Progress, id: string): Progress {
  return {
    ...progress,
    seen: [...new Set([...progress.seen, id])],
    history: [id, ...progress.history.filter((v) => v !== id)].slice(0, 60),
    page: { ...progress.page, chapter: id },
  };
}

test("after a quota failure, retry pending edits alongside the latest peer changes", () => {
  const disk = cabinet();
  const write = createProgressWriter(start, disk);
  disk.full = true;
  const edits: Progress = { ...start, bookmarks: ["b", "new"], fit: "height" };
  const pending = write(edits);
  assert.deepEqual(pending, edits);
  assert.deepEqual(JSON.parse(disk.raw), start);
  disk.full = false;
  disk.raw = JSON.stringify({ ...start, rtl: false, bookmarks: ["a", "peer"] });
  const saved = write(turn(pending, "c"));
  assert.deepEqual(saved, {
    ...turn(start, "c"),
    fit: "height",
    rtl: false,
    bookmarks: ["peer", "new"],
  });
  assert.deepEqual(JSON.parse(disk.raw), saved);
  // A successful retry becomes the new baseline. A later removal stays removed.
  disk.raw = JSON.stringify({ ...saved, bookmarks: ["peer"] });
  assert.deepEqual(write(turn(saved, "d")).bookmarks, ["peer"]);
});

test("a stale reader keeps the last chapter visit, both bookmark removals and current queue", () => {
  const disk = cabinet();
  const first = createProgressWriter(start, disk);
  const second = createProgressWriter(start, disk);
  const peer = first({
    ...turn(start, "peer"),
    page: { chapter: "peer", other: "other-page" },
    bookmarks: ["b", "other-page"],
    exported: ["other"],
    rtl: false,
  });
  const readLater = [{ anchor: "other-page", shelf: "s", series: "Ash", chapter: "Other" }];
  disk.raw = JSON.stringify({ ...peer, readLater, futureField: 42 });
  const saved = second({ ...start, bookmarks: ["a"], fit: "page" });
  assert.deepEqual(saved.bookmarks, ["other-page"]);
  assert.deepEqual(saved.page, peer.page);
  assert.deepEqual(saved.history, peer.history);
  assert.equal(saved.fit, "page");
  assert.equal(saved.rtl, false);
  const latest = second({ ...turn(saved, "local"), exported: ["chapter"] });
  assert.deepEqual(latest.page, { chapter: "local", other: "other-page" });
  assert.deepEqual(latest.seen, ["a", "peer", "local"]);
  assert.deepEqual(latest.exported, ["other", "chapter"]);
  assert.deepEqual(latest.history, ["local", "peer", "a"]);
  assert.deepEqual(JSON.parse(disk.raw), { ...latest, readLater, futureField: 42 });
});

test("merged visits are deduplicated and capped at the most recent 60", () => {
  const disk = cabinet();
  const write = createProgressWriter(start, disk);
  const history = Array.from({ length: 60 }, (_, i) => "id" + i);
  disk.raw = JSON.stringify({ ...start, history });
  const fresh = write(turn(start, "new"));
  assert.deepEqual(fresh.history, ["new", ...history.slice(0, 59)]);
  const again = write(turn(fresh, "id57"));
  assert.deepEqual(again.history, ["id57", ...fresh.history.filter((id) => id !== "id57")]);
});

test("invalid saved reading lists stay untouched during page turns", () => {
  const disk = cabinet();
  const write = createProgressWriter(start, disk);
  const malformed = JSON.stringify({ ...start, readLater: [null] });
  disk.raw = malformed;
  const next = turn(start, "b");
  assert.deepEqual(write(next), next);
  assert.equal(disk.raw, malformed);
});

test("an intervening list update invalidates the cached snapshot even at the same length", () => {
  const disk = cabinet();
  const write = createProgressWriter(start, disk);
  const entry = { anchor: "a", shelf: "s", series: "Ash", chapter: "One" };
  disk.raw = JSON.stringify({ ...start, readLater: [entry] });
  const first = write(turn(start, "c"));
  const prior = disk.raw;
  disk.raw = prior.replace('"anchor":"a"', '"anchor":"b"');
  assert.notEqual(disk.raw, prior);
  const second = write(turn(first, "d"));
  write(turn(second, "e"));
  assert.deepEqual(JSON.parse(disk.raw).readLater, [{ ...entry, anchor: "b" }]);
});

test("report write failures once and report recovery only after a successful retry", () => {
  const disk = cabinet();
  const events: boolean[] = [];
  const save = createProgressWriter(start, disk, (saved) => events.push(saved));
  let view = save(turn(start, "c"));
  assert.deepEqual(events, []);
  disk.full = true;
  view = save(turn(view, "d"));
  view = save(turn(view, "e"));
  assert.deepEqual(events, [false]);
  disk.full = false;
  view = save(turn(view, "f"));
  save(turn(view, "g"));
  assert.deepEqual(events, [false, true]);
  assert.ok(JSON.parse(disk.raw).seen.includes("e"));
});

test("a peer reset cannot be undone by an unrelated bookmark or page turn", () => {
  const disk = {
    ...cabinet(),
    raw: null as string | null,
  };
  writeProgress(start, disk);
  assert.deepEqual(JSON.parse(disk.raw ?? "null"), start);
  const write = createProgressWriter(start, disk);
  const prior = write({ ...turn(start, "last"), exported: ["old-export"] });
  disk.raw = null;
  const saved = write({ ...prior, bookmarks: [...prior.bookmarks, "local"] });
  assert.deepEqual(saved.bookmarks, ["local"]);
  assert.deepEqual(saved.history, []);
  assert.deepEqual(saved.seen, []);
  assert.deepEqual(saved.exported, []);
  assert.deepEqual(saved.page, {});
  assert.equal(saved.fit, "page");
  disk.raw = null;
  const next = write(turn(saved, "new"));
  assert.deepEqual(next.bookmarks, []);
  assert.deepEqual(next.history, ["new"]);
  assert.deepEqual(next.seen, ["new"]);
  assert.deepEqual(next.page, { chapter: "new" });
});

test("pending visits survive a peer reset without bringing back old state", () => {
  const disk = { ...cabinet(), raw: JSON.stringify(start) as string | null };
  const write = createProgressWriter(start, disk);
  disk.full = true;
  const pending = write(turn(start, "first"));
  disk.raw = null;
  disk.full = false;
  const saved = write({ ...turn(pending, "second"), exported: ["new"] });
  assert.deepEqual(saved.history, ["second", "first"]);
  assert.deepEqual(saved.seen, ["first", "second"]);
  assert.deepEqual(saved.bookmarks, []);
  assert.deepEqual(saved.exported, ["new"]);
  const retry = write(turn(saved, "third"));
  assert.deepEqual(retry.history, ["third", "second", "first"]);
});
