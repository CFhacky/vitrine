import assert from "node:assert/strict";
import test from "node:test";
import { createOfflineReader } from "./offline-reader.ts";

const pages = [
  { chapter: 1, page: 1, requiresSource: false },
  { chapter: 1, page: 2, requiresSource: true },
  { chapter: 2, page: 1, requiresSource: true },
  { chapter: 3, page: 1, requiresSource: false },
  { chapter: 3, page: 2, requiresSource: true },
];

function fixture(show: (n: number) => Promise<void>, entries = pages) {
  const events: (string | number)[] = [];
  const reader = createOfflineReader(
    {
      pages: entries,
      close() {
        events.push("closed");
      },
    },
    {
      async show(n) {
        events.push(n);
        await show(n);
      },
      cancel() {
        events.push("clear");
      },
      dispose() {
        events.push("disposed");
      },
    },
  );
  return { reader, events };
}

test("Offline turns report missing pages across chapters and preserve both boundaries", async () => {
  const { reader, events } = fixture(async () => {});
  assert.deepEqual(await reader.turn(1), {
    status: "shown",
    ordinal: 1,
    chapter: 1,
    page: 1,
    skipped: 0,
  });
  assert.deepEqual(await reader.turn(1), {
    status: "shown",
    ordinal: 4,
    chapter: 3,
    page: 1,
    skipped: 2,
  });
  assert.deepEqual(await reader.turn(1), { status: "boundary", skipped: 1 });
  assert.deepEqual(await reader.turn(-1), {
    status: "shown",
    ordinal: 1,
    chapter: 1,
    page: 1,
    skipped: 2,
  });
  assert.deepEqual(await reader.turn(-1), { status: "boundary", skipped: 0 });
  assert.deepEqual(await reader.goTo(3), {
    status: "offline",
    ordinal: 3,
    chapter: 2,
    page: 1,
    skipped: 0,
  });
  assert.deepEqual(await reader.turn(1), {
    status: "shown",
    ordinal: 4,
    chapter: 3,
    page: 1,
    skipped: 0,
  });
  assert.deepEqual(events, [1, 4, 1, "clear", 4]);
});

test("A failed managed copy stops for explicit retry at the same ordinal", async () => {
  let failed = false;
  const { reader, events } = fixture(async (n) => {
    if (n === 4 && !failed) {
      failed = true;
      throw Error("private detail");
    }
  });
  assert.equal((await reader.goTo(1)).status, "shown");
  assert.deepEqual(await reader.turn(1), {
    status: "unavailable",
    ordinal: 4,
    chapter: 3,
    page: 1,
    skipped: 2,
  });
  await assert.rejects(reader.goTo(8), /Unknown/);
  assert.deepEqual(await reader.retry(), {
    status: "shown",
    ordinal: 4,
    chapter: 3,
    page: 1,
    skipped: 0,
  });
  assert.deepEqual(events, [1, 4, "clear", 4]);
});

test("Late paints and late errors never displace a newer cursor or revive a disposed reader", async () => {
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  let turns = 0;
  const { reader, events } = fixture(async (n) => {
    if (n === 1) await hold;
    if (n === 4 && ++turns > 1) throw Error("late failure");
  });
  const earlier = reader.turn(1);
  assert.equal((await reader.turn(1)).status, "shown");
  finish();
  assert.deepEqual(await earlier, { status: "superseded" });
  const late = reader.retry();
  reader.close();
  reader.close();
  assert.deepEqual(await late, { status: "superseded" });
  await assert.rejects(reader.turn(1), /closed/);
  await assert.rejects(reader.retry(), /closed/);
  assert.deepEqual(events, [1, 4, 4, "disposed", "closed"]);
});

test("A rejected jump clears the pending turn without losing the last valid retry position", async () => {
  let finish!: () => void;
  const hold = new Promise<void>((resolve) => {
    finish = resolve;
  });
  const { reader, events } = fixture(() => hold);
  const pending = reader.goTo(4);
  assert.deepEqual(await reader.turn(1), { status: "boundary", skipped: 1 });
  assert.deepEqual(events, [4]);
  await assert.rejects(reader.goTo(6), /Unknown offline page/);
  finish();
  assert.deepEqual(await pending, { status: "superseded" });
  assert.deepEqual(events, [4, "clear"]);
  assert.deepEqual(await reader.retry(), {
    status: "shown",
    ordinal: 4,
    chapter: 3,
    page: 1,
    skipped: 0,
  });
  await assert.rejects(reader.goTo(NaN), /Unknown offline page/);
  await assert.rejects(reader.turn(0 as 1), /Invalid reading direction/);
  assert.deepEqual(events, [4, "clear", 4, "clear", "clear"]);
  reader.close();
});

test("Reference-only snapshots and empty books never request managed bytes", async () => {
  for (const entries of [[], pages.filter((p) => p.requiresSource)]) {
    const { reader, events } = fixture(async () => {}, entries);
    assert.deepEqual(await reader.turn(1), { status: "boundary", skipped: entries.length });
    assert.deepEqual(events, []);
  }
});
