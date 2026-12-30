import assert from "node:assert/strict";
import test from "node:test";
import { preferenceChanges, validateBackupPreferences as check } from "./backup-preferences.ts";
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
