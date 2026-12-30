import assert from "node:assert/strict";
import test from "node:test";
import { backupKeys, preferenceChanges, TRANSFER_POSITION_KEY, validateTransferPosition, validateBackupPreferences as check } from "./backup-preferences.ts";
import { emptyMetadata } from "./series-metadata.ts";

test("preflight accepts current preferences without mutating them", () => {
  check(
    Object.freeze({
      "vitrine-theme": "mono",
      "vitrine-progress": JSON.stringify({
        seen: ["a"],
        page: { "s\n1": "a" },
        history: ["a"],
        fit: "width",
        rtl: false,
        bookmarks: ["a"],
        exported: ["s\n1"],
      }),
      "vitrine-reader:s": JSON.stringify({
        mode: "spread",
        cover: false,
        trim: 12,
        fit: "page",
        rtl: true,
      }),
      "vitrine-covers": JSON.stringify({ s: "a" }),
      "vitrine-blocked-hashes": JSON.stringify({ s: ["0123456789abcdef"] }),
      "vitrine-series-meta-v1": JSON.stringify({ s: emptyMetadata() }),
      "vitrine-studio-v1": JSON.stringify([
        { id: "v", title: "Book", shelfId: "s", items: [] },
      ]),
      "vitrine-waiting-v1": JSON.stringify([
        { url: "https://example.org", from: "", to: "" },
      ]),
      "vitrine-notebook-v1": JSON.stringify([
        {
          id: "a",
          series: "Story",
          chapter: "One",
          page: 1,
          tags: [],
          text: "note",
          changed: "today",
        },
      ]),
    }),
  );
});

test("legacy progress, flat blocked hashes, absent and unset preferences", () => {
  check({});
  check({
    "vitrine-progress": '{"seen":["p"]}',
    "vitrine-notebook-v1": null,
    "vitrine-blocked-hashes": '["0123456789abcdef"]',
    "vitrine-reader:s": "{}",
  });
});

test("invalid preference envelope and mistyped progress are rejected", () => {
  for (const bad of [null, [], true, { "vitrine-theme": 5 }])
    assert.throws(
      () => check(bad as unknown as Record<string, string | null>),
      /Invalid backup/,
    );
  for (const bad of [
    null,
    [],
    { page: [] },
    { page: { s: 1 } },
    { seen: [1] },
    { history: "a" },
    { exported: [null] },
    { bookmarks: [""] },
    { fit: "bad" },
    { rtl: 1 },
  ])
    assert.throws(
      () => check({ "vitrine-progress": JSON.stringify(bad) }),
      /vitrine-progress/,
    );
});

test("bad app records identify the failing key without exposing raw content", () => {
  for (const [key, value] of Object.entries({
    "vitrine-theme": "dark",
    "vitrine-covers": '{"a":false}',
    "vitrine-reader:s": '{"mode":"invalid"}',
    "vitrine-studio-v1": "[{}]",
    "vitrine-series-meta-v1": '{"s":{}}',
    "vitrine-waiting-v1": "[{}]",
    "vitrine-notebook-v1": "private note",
    "vitrine-blocked-hashes": '{"s":[1]}',
  }))
    assert.throws(
      () => check({ [key]: value }),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes(key.split(":")[0]) &&
        !error.message.includes("private note"),
    );
});

test("malformed legacy fingerprints and nested reader settings fail preflight", () => {
  assert.throws(
    () => check({ "vitrine-blocked-hashes": '["zzzzzzzzzzzzzzzz"]' }),
    /vitrine-blocked-hashes/,
  );
  for (const value of [
    null,
    [],
    { fit: "auto" },
    { rtl: "true" },
    { cover: 1 },
    { trim: -1 },
    { trim: "5" },
    { trim: 13 },
    { trim: 1.5 },
  ])
    assert.throws(
      () => check({ "vitrine-reader:s": JSON.stringify(value) }),
      /vitrine-reader/,
    );
});

test("older backups leave absent notebooks and settings intact but apply explicit resets", () => {
  const notebook = "vitrine-notebook-v1";
  const reader = "vitrine-reader:s";
  const theme = "vitrine-theme";
  const allowed = [notebook, reader, theme, reader, "vitrine-studio-v1"];
  const seen: string[] = [];
  const storage = {
    getItem(key: string) {
      seen.push(key);
      return key === theme ? "mono" : '{"mode":"spread"}';
    },
  };
  const old = { [reader]: null, [theme]: "midnight", "vitrine-future": "untouched" };
  assert.deepEqual(preferenceChanges(old, allowed, storage), [
    { key: reader, before: '{"mode":"spread"}', after: null },
    { key: theme, before: "mono", after: "midnight" },
  ]);
  assert.deepEqual(seen, [reader, theme]);
  assert.deepEqual(preferenceChanges({}, allowed, storage), []);
  assert.throws(() => preferenceChanges({ [notebook]: "bad" }, allowed, storage), /notebook/);
  assert.deepEqual(seen, [reader, theme]);
});

test("private shelf IDs and unknown extension names stay out of errors", () => {
  const secret = "private shelf\nname";
  for (const values of [
    { ["vitrine-reader:" + secret]: "{broken" },
    { [secret]: { private: "data" } },
  ])
    assert.throws(
      () => check(values as unknown as Record<string, string>),
      (error: unknown) =>
        error instanceof Error &&
        error.message.includes("Invalid backup") &&
        !error.message.includes("private"),
    );
});

test("known JSON settings reject duplicate names without logging the key or prior value", () => {
  const secret = "private";
  const raw = '{"seen":["private"],"\\u0073een":[]}';
  assert.throws(
    () => check({ "vitrine-progress": raw }),
    (error: unknown) =>
      error instanceof Error &&
      error.message.includes("vitrine-progress") &&
      !error.message.includes(secret),
  );
  // Repeating a name in separate objects or in prose is not a collision.
  check({
    "vitrine-future": raw,
    "vitrine-progress": JSON.stringify({ seen: [String.raw`{ "a":1, "a":2 } \\`], page: { seen: "p" } }),
  });
});

const chapter = "s\nseries";
const position = { seen: ["p"], history: ["p"], page: { [chapter]: "p" } };
const transfer = { [TRANSFER_POSITION_KEY]: JSON.stringify(position) };
const key = "vitrine-progress";

test("a single transfer visit merges into browser progress without storing a transfer key", () => {
  const prior = {
    seen: ["a"],
    history: ["a", "p", "b"],
    page: { earlier: "a", [chapter]: "b" },
    rtl: false,
    fit: "height",
    bookmarks: ["a"],
    exported: ["earlier"],
    readLater: [{ anchor: "b", shelf: "s", series: "Story", chapter: "Next" }],
    future: { detail: "kept" },
  };
  const before = JSON.stringify(prior, null, 2);
  const reads: string[] = [];
  const storage = {
    getItem(k: string) {
      reads.push(k);
      return before;
    },
  };
  const changes = preferenceChanges(transfer, backupKeys, storage);
  assert.deepEqual(reads, [key]);
  assert.equal(changes.length, 1);
  assert.equal(changes[0].key, key);
  assert.equal(changes[0].before, before);
  const after = changes[0].after!;
  assert.deepEqual(JSON.parse(after), {
    ...prior,
    seen: ["a", "p"],
    history: ["p", "a", "b"],
    page: { earlier: "a", [chapter]: "p" },
  });
  assert.deepEqual(preferenceChanges(transfer, backupKeys, { getItem: () => after }), []);
  assert.deepEqual(preferenceChanges(transfer, [], storage), []);
  assert.equal(backupKeys.includes(TRANSFER_POSITION_KEY), false);
  assert.deepEqual(preferenceChanges(transfer, backupKeys, { getItem: () => null }), [
    { key, before: null, after: JSON.stringify(position) },
  ]);
  // A real full backup still replaces progress instead of merging it.
  assert.deepEqual(preferenceChanges({ [key]: JSON.stringify(position) }, backupKeys, storage), [
    { key, before, after: JSON.stringify(position) },
  ]);
});

test("transfer rejects ambiguous position settings and unreadable progress without reporting private values", () => {
  const rejects = (error: unknown) => error instanceof Error && !error.message.includes("private");
  for (const value of [
    null,
    {},
    { ...position, fit: "page" },
    { ...position, history: [] },
    { ...position, history: ["other"] },
    { ...position, seen: ["p", "q"] },
    { ...position, seen: ["x"] },
    { ...position, page: { a: "p", b: "p" } },
    { ...position, page: { a: "x" } },
    { ...position, page: { "": "p" } },
  ])
    assert.throws(
      () => check({ [TRANSFER_POSITION_KEY]: JSON.stringify(value) }),
      /Invalid transfer position/,
    );
  for (const raw of [
    null,
    "private",
    '{"seen":["private"],"seen":["p"],"history":["p"],"page":{"a":"p"}}',
  ]) {
    assert.throws(() => check({ [TRANSFER_POSITION_KEY]: raw }), rejects);
  }
  for (const raw of [null, "{}", JSON.stringify(position)])
    assert.throws(() => check({ ...transfer, [key]: raw }), /Invalid transfer position/);
  for (const raw of ["private", '{"seen":["private"],"seen":[]}', '{"readLater":[null]}']) {
    assert.throws(() => preferenceChanges(transfer, backupKeys, { getItem: () => raw }), rejects);
  }
});

test("position must resolve to an active page in its actual chapter", () => {
  const page = {
    id: "p",
    shelfId: "s",
    title: "Image",
    sourcePage: "series",
    host: "",
    savedAt: 0,
    order: 0,
    mime: "image/png",
    width: 1,
    height: 1,
  };
  const shelves = [{ id: "s", name: "Volume" }];
  validateTransferPosition(transfer, [page], shelves);
  for (const pages of [
    [],
    [{ ...page, id: "other" }],
    [{ ...page, sourcePage: "other" }],
    [{ ...page, shelfId: "unsorted" }],
  ])
    assert.throws(
      () => validateTransferPosition(transfer, pages, shelves),
      /Invalid transfer position/,
    );
  assert.throws(() => validateTransferPosition(transfer, [page], []), /Invalid transfer position/);
});
