import { once } from "node:events";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  realpath,
  rename,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { decodeBackup, encodeBackup } from "../src/lib/backup.ts";
import { TRANSFER_POSITION_KEY } from "../src/lib/backup-preferences.ts";
import { openResumableBook } from "../src/desktop/offline-resume.ts";
import { openLocalLibrary, verifyRecoverySnapshot } from "../src/desktop/local-library.ts";
import { fixturePng } from "./fixture-png.mjs";

const command = fileURLToPath(new URL("native-import.mjs", import.meta.url));

test("separate desktop processes stage, resume, detach and transfer a private folder", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-private-drill-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-scans");
  const catalog = join(root, "private-storage");
  const destination = join(root, "private-output.vitrine");
  function run(status, ...args) {
    const result = spawnSync(process.execPath, ["--experimental-strip-types", command, ...args], {
      timeout: 30000,
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.ifError(result.error);
    assert.doesNotMatch(result.stdout + result.stderr, /private-|\.png|\.sqlite|[A-Z]:\\/i);
    assert.equal(result.status, status, result.stderr);
    return result.stdout
      .trim()
      .split("\n")
      .filter(Boolean)
      .map((row) => JSON.parse(row));
  }
  await mkdir(input);
  const chapter = join(input, "Chapter 02");
  await mkdir(chapter);
  const first = fixturePng(2),
    second = fixturePng(10);
  await writeFile(join(chapter, "10.png"), second);
  await writeFile(join(chapter, "2.png"), first);
  await writeFile(join(input, "readme.txt"), "ignored");
  run(1, "stage", input, join(chapter, "nested-catalog"));
  assert.equal((await readdir(chapter)).length, 2);
  assert.deepEqual(run(0, "stage", input, catalog), [{ state: "queued", pages: 2, ignored: 1 }]);
  run(1, "stage", input, catalog);
  run(1, "resume", root, catalog);
  await writeFile(join(chapter, "10.png"), first);
  assert.equal(run(1, "resume", input, catalog).at(-1).pending, 1);
  const [paused] = run(0, "check", catalog);
  assert.equal(paused.pending, 2);
  assert.equal(paused.verified, 0);
  run(1, "transfer", catalog, destination, "Fixture");
  await writeFile(join(chapter, "10.png"), second);
  assert.equal(run(0, "resume", input, catalog).at(-1).saved, 2);
  assert.equal(run(0, "resume", input, catalog).at(-1).saved, 0);
  await rename(input, input + "-absent");
  const [check] = run(0, "check", catalog);
  assert.equal(check.verified, 2);
  assert.equal(check.pending, 0);
  const reader = await openResumableBook(catalog);
  try {
    await reader.read(2);
    reader.remember(2);
  } finally {
    reader.close();
  }
  const [receipt] = run(0, "snapshot", catalog, root);
  const snapshot = join(root, receipt.folder);
  assert.equal((await verifyRecoverySnapshot(snapshot, receipt.catalogDigest)).objects, 2);
  // A recovery snapshot is a new catalog. The old device's bookmark
  // must never be interpreted as the reader's choice on this device.
  const recovered = await openResumableBook(snapshot);
  try {
    assert.deepEqual(recovered.resume(), { status: "none" });
    assert.deepEqual((await recovered.read(2)).bytes, second);
  } finally {
    recovered.close();
  }
  const portable = join(root, "private-progress.vitrine");
  run(1, "transfer-position", snapshot, portable, "Fixture");
  await assert.rejects(readFile(portable), { code: "ENOENT" });
  run(0, "transfer-position", catalog, portable, "Fixture");
  const base = new Blob([await readFile(portable)]);
  const copy = await decodeBackup(base);
  const target = copy.pages[1];
  const position = copy.preferences[TRANSFER_POSITION_KEY];
  assert.deepEqual(Object.values(JSON.parse(position).page), [target.id]);

  // After a repair, the progress must survive both v2 archive paths.
  const previous = copy.pages[0];
  const pageText = {
    source: "ocr",
    digest: previous.sourceDigest,
    boxes: [{ text: "Earlier", x: 0, y: 0, w: 1, h: 1 }],
  };
  target.imageRevision = "repair";
  target.imageHistory = [
    {
      revision: "repair",
      blob: previous.blob,
      bytes: previous.blob.size,
      width: previous.width,
      height: previous.height,
      mime: previous.mime,
      sourceDigest: previous.sourceDigest,
      pageText,
    },
  ];
  for (const prior of [undefined, base]) {
    const archive = await encodeBackup(copy, prior);
    const size = new DataView(await archive.slice(0, 4).arrayBuffer()).getUint32(0);
    const { format } = JSON.parse(await archive.slice(68, 68 + size).text());
    assert.equal(format, prior ? "vitrine-delta-2" : "vitrine-2");
    const restored = await decodeBackup(archive, prior);
    assert.equal(restored.preferences[TRANSFER_POSITION_KEY], position);
    assert.deepEqual(restored.pages[1].imageHistory[0].pageText, pageText);
    assert.deepEqual(Buffer.from(await restored.pages[1].blob.arrayBuffer()), second);
  }

  run(0, "transfer", catalog, destination, "Fixture");
  const archived = await readFile(destination);
  const { pages, preferences } = await decodeBackup(new Blob([archived]));
  assert.deepEqual(preferences, {});
  assert.equal(pages.length, 2);
  for (const [i, expected] of [first, second].entries())
    assert.deepEqual(Buffer.from(await pages[i].blob.arrayBuffer()), expected);
  run(1, "transfer", catalog, destination, "Other");
  assert.deepEqual(await readFile(destination), archived);
  assert.ok(!(await readdir(root)).some((name) => name.startsWith(".vitrine-export-")));
  const objects = join(catalog, "objects");
  await writeFile(join(objects, (await readdir(objects))[0]), first.subarray(0, 10));
  assert.equal(run(1, "check", catalog)[0].managedIntact, false);
  assert.equal((await verifyRecoverySnapshot(snapshot, receipt.catalogDigest)).objects, 2);
});

// Inject the race only in the disposable CLI process. Perform the real
// filesystem operations and check the pending handle is closed on exit.
const probe = `
  import fs from "node:fs/promises";
  import { syncBuiltinESMExports } from "node:module";
  import { basename, dirname } from "node:path";
  const { event, catalog } = process.env;
  const [action, , path] = process.argv.slice(2);
  const parent = dirname(path);
  const { open, opendir, link } = fs;
  let hit = false, pending;
  async function redirect() {
    hit = true;
    await fs.rename(parent, parent + "-moved");
    await fs.symlink(catalog, parent, "junction");
  }
  fs.opendir = async (...args) => {
    if (!hit && action === "stage") await redirect();
    return opendir(...args);
  };
  fs.open = async (name, ...args) => {
    if (!hit && event === "transfer" && basename(dirname(name)) === "objects") await redirect();
    const handle = await open(name, ...args);
    if (basename(name).startsWith(".vitrine-export-")) {
      pending = handle;
      if (event === "stop") {
        hit = true;
        process.emit("SIGINT");
      }
    }
    return handle;
  };
  fs.link = async (from, to) => {
    if (event === "append") {
      hit = true;
      await fs.appendFile(from, "changed");
    }
    await link(from, to);
    if (event === "replace") {
      hit = true;
      await fs.unlink(to);
      await fs.writeFile(to, "other writer", { flag: "wx" });
    }
  };
  syncBuiltinESMExports();
  process.on("exit", () => {
    if (!hit || (pending && pending.fd !== -1)) process.exitCode = 75;
  });
`;

test("desktop publishing rejects changed destinations and closes interrupted exports", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-private-races-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-input");
  const catalog = join(root, "private-catalog");
  await mkdir(input);
  await mkdir(catalog);
  await writeFile(join(input, "1.png"), fixturePng(2));
  const db = await openLocalLibrary(catalog, input);
  try {
    await db.ingest(["1.png"], "copy");
  } finally {
    db.close();
  }

  for (const event of ["stop", "append", "replace", "stage", "transfer"]) {
    const parent = join(root, event);
    await mkdir(parent);
    const file = join(parent, "out.vitrine");
    const args = event === "stage" ? ["stage", input, file] : ["transfer", catalog, file, "Title"];
    const result = spawnSync(
      process.execPath,
      [
        "--experimental-strip-types",
        "--import",
        "data:text/javascript," + encodeURIComponent(probe),
        command,
        ...args,
      ],
      {
        encoding: "utf8",
        timeout: 30000,
        env: { ...process.env, NODE_NO_WARNINGS: "1", event, catalog },
      },
    );
    assert.ifError(result.error);
    assert.equal(result.status, event === "stop" ? 130 : 1, event + " " + result.stderr);
    assert.equal(result.stdout, "");
    assert.doesNotMatch(result.stderr, /private-|\.png|\.sqlite|[A-Z]:\\/i);
    if (event === "replace") assert.equal(await readFile(file, "utf8"), "other writer");
    else assert.ok(!(await readdir(parent)).includes("out.vitrine"));
    assert.ok(!(await readdir(parent)).some((name) => name.startsWith(".vitrine-export-")));
  }
});

test("reference checks and a live folder watch retain missing pages and accept new copies", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-watch-cli-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
  const input = join(root, "private-input"),
    catalog = join(root, "private-storage");
  await mkdir(input);
  const original = join(input, "page.png");
  await writeFile(original, fixturePng(1));
  function run(action, status = 0, dir = catalog) {
    const r = spawnSync(
      process.execPath,
      ["--experimental-strip-types", command, action, input, dir],
      {
        timeout: 30000,
        encoding: "utf8",
        env: { ...process.env, NODE_NO_WARNINGS: "1" },
      },
    );
    assert.ifError(r.error);
    assert.equal(r.status, status, r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, /private-|\.png|\.sqlite/i);
    return r.stdout && JSON.parse(r.stdout);
  }
  assert.equal(run("reference").pages, 1);
  assert.deepEqual(run("check-source"), { state: "references", checked: 1, unavailable: 0 });
  await writeFile(original, fixturePng(2));
  assert.equal(run("check-source", 1).unavailable, 1);
  await writeFile(original, fixturePng(1));
  const missing = join(root, "absent");
  run("watch-copy", 1, missing);
  assert.ok(!(await readdir(root)).includes("absent"));
  const pending = join(root, "pending");
  run("stage", 0, pending);
  run("watch-copy", 1, pending);
  async function observe(action, testScan) {
    const args = ["--experimental-strip-types"];
    // Windows child.kill() terminates immediately. Request the same handler
    // by IPC on that platform, then verify the normal shutdown status.
    if (process.platform === "win32")
      args.push(
        "--import",
        "data:text/javascript," +
          encodeURIComponent(
            'process.once("message",()=>{process.disconnect();process.emit("SIGINT")})',
          ),
      );
    const child = spawn(process.execPath, [...args, command, action, input, catalog], {
      stdio: ["ignore", "pipe", "pipe", "ipc"],
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    const exited = once(child, "exit");
    const timer = setTimeout(() => child.kill("SIGKILL"), 30000);
    const lines = createInterface({ input: child.stdout });
    const iter = lines[Symbol.asyncIterator]();
    const next = async (match) => {
      for (;;) {
        const { done, value } = await iter.next();
        assert.ok(!done, "Watch ended before reporting the expected scan");
        assert.doesNotMatch(value, /private-|\.png/i);
        const report = JSON.parse(value);
        if (match(report)) return report;
      }
    };
    try {
      await testScan(next);
      if (process.platform === "win32") child.send("stop");
      else child.kill("SIGINT");
      await next((row) => row.state === "stopped");
      assert.deepEqual(await exited, [0, null]);
    } finally {
      clearTimeout(timer);
      lines.close();
      if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
      await exited;
    }
  }
  const incoming = join(input, "another.png");
  await observe("watch-copy", async (next) => {
    await next((row) => row.saved === 1 && !row.failed);
    await writeFile(join(root, "incoming"), fixturePng(2));
    await rename(join(root, "incoming"), incoming);
    await next((row) => row.saved === 1 && !row.failed);
    await rename(original, join(root, "gone"));
    await next((row) => row.missing === 1);
  });
  await observe("watch-reference", async (next) => {
    await next((row) => row.saved === 0 && row.missing === 1);
    await writeFile(join(root, "updated"), fixturePng(3));
    await rename(join(root, "updated"), incoming);
    await next((row) => row.saved === 1 && row.missing === 1 && !row.failed);
  });
  assert.deepEqual(run("check-source"), { state: "references", checked: 1, unavailable: 0 });
  await rename(input, input + "-removed");
  const offline = await openLocalLibrary(catalog);
  try {
    assert.equal(offline.list().length, 2);
    assert.equal((await offline.verifyCopies()).verified, 2);
    assert.deepEqual(await offline.read(2), fixturePng(1));
    assert.deepEqual(await offline.read(3), fixturePng(2));
    assert.equal(offline.list().find((row) => row.revision === 4)?.mode, "reference");
    await assert.rejects(offline.read(4), /unavailable/i);
  } finally {
    offline.close();
  }
  await rename(input + "-removed", input);
  const chapter = join(input, "私用", "Part 2");
  const first = join(chapter, "1.png");
  await mkdir(chapter, { recursive: true });
  await writeFile(first, fixturePng(4));
  await observe("watch-tree-reference", async (next) => {
    await next((row) => row.saved === 1 && row.missing === 1 && !row.failed);
    await writeFile(join(root, "new-page"), fixturePng(5));
    await rename(join(root, "new-page"), join(chapter, "2.png"));
    await next((row) => row.saved === 1 && row.missing === 1 && !row.failed);
  });
  assert.equal(run("check-source").checked, 3);
  await observe("watch-tree-copy", async (next) => {
    await next((row) => row.saved === 3 && row.missing === 1 && !row.failed);
    const added = join(root, "ready");
    await mkdir(added);
    await writeFile(join(added, "1.png"), fixturePng(6));
    await rename(added, join(input, "Part 3"));
    await next((row) => row.saved === 1 && !row.failed);
    await rename(chapter, join(root, "previous"));
    await next((row) => row.missing === 3 && !row.failed);
  });
  await rename(input, input + "-removed");
  const saved = await openLocalLibrary(catalog);
  try {
    const rows = saved.list();
    assert.equal(rows.length, 5);
    for (const [name, pixel] of [
      ["私用/Part 2/1.png", 4],
      ["私用/Part 2/2.png", 5],
      ["Part 3/1.png", 6],
    ]) {
      const page = rows.find((row) => row.name === name);
      assert.equal(page.mode, "copy");
      assert.deepEqual(await saved.read(page.revision), fixturePng(pixel));
    }
  } finally {
    saved.close();
  }
});

for (const event of ["lost", "retarget"]) {
  test(
    "check-source rejects a changed picker junction during a reference read: " + event,
    async (t) => {
      const root = await mkdtemp(join(tmpdir(), "vitrine-private-link-"));
      t.after(() => rm(root, { recursive: true, force: true, maxRetries: 4 }));
      const input = join(root, "private-input");
      const catalog = join(root, "private-catalog");
      await mkdir(input);
      await mkdir(catalog);
      await writeFile(join(input, "page.png"), fixturePng(1));
      const db = await openLocalLibrary(catalog, input);
      try {
        await db.ingest(["page.png"], "reference");
      } finally {
        db.close();
      }
      const probe = `
    import fs from "node:fs/promises";
    import { syncBuiltinESMExports } from "node:module";
    const open = fs.open;
    const [, , , selected, directory] = process.argv;
    fs.open = async (file, ...options) => {
      const handle = await open(file, ...options);
      if (file.endsWith("page.png")) {
        await fs.unlink(selected);
        if (selected.endsWith("retarget")) await fs.symlink(directory, selected, "junction");
      }
      return handle;
    };
    syncBuiltinESMExports();
  `;
      const selected = join(root, event);
      await symlink(input, selected, "junction");
      const result = spawnSync(
        process.execPath,
        [
          "--experimental-strip-types",
          "--import",
          "data:text/javascript," + encodeURIComponent(probe),
          command,
          "check-source",
          selected,
          catalog,
        ],
        { encoding: "utf8", timeout: 30000, env: { ...process.env, NODE_NO_WARNINGS: "1" } },
      );
      assert.ifError(result.error);
      if (event === "lost") await assert.rejects(realpath(selected), { code: "ENOENT" });
      else assert.equal(await realpath(selected), await realpath(catalog));
      assert.equal(result.status, 1, event);
      assert.equal(result.stdout, "");
      assert.doesNotMatch(result.stderr, /private-|\.png|\.sqlite|[A-Z]:\\/i);
    },
  );
}

test("a blocked worker reports the untouched jobs and pages, then drains them on retry", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-queue-counts-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(root, "private-input");
  const directory = join(root, "private-catalog");
  await mkdir(input);
  await mkdir(directory);
  const pages = ["a.png", "b.png", "c.png"];
  const image = fixturePng(3);
  for (const name of pages) await writeFile(join(input, name), image);
  const db = await openLocalLibrary(directory, input);
  try {
    await db.queueCopy(pages.slice(0, 1));
    await db.queueCopy(pages.slice(1));
  } finally {
    db.close();
  }
  function run(status, ...args) {
    const proc = spawnSync(process.execPath, ["--experimental-strip-types", command, ...args], {
      timeout: 30000,
      encoding: "utf8",
      env: { ...process.env, NODE_NO_WARNINGS: "1" },
    });
    assert.ifError(proc.error);
    assert.equal(proc.status, status, proc.stderr);
    assert.doesNotMatch(proc.stdout + proc.stderr, /private-|\.png|\.sqlite/i);
    return proc.stdout
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
  }
  function stopAt(phase) {
    const interrupt = `
      process.once("worker", worker => {
        if (process.env.phase === "exit") worker.once("exit", () => process.emit("SIGINT"));
        else worker.once("message", ({ status }) => {
          if (status.state === "preparing") process.emit("SIGINT");
        });
      });
    `;
    const preload = "data:text/javascript," + encodeURIComponent(interrupt);
    const stopped = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", preload, command, "resume", input, directory],
      { timeout: 30000, encoding: "utf8", env: { ...process.env, phase, NODE_NO_WARNINGS: "1" } },
    );
    assert.ifError(stopped.error);
    assert.equal(stopped.status, 130, stopped.stderr);
    assert.doesNotMatch(stopped.stdout + stopped.stderr, /private-|\.png|\.sqlite/i);
    return JSON.parse(stopped.stdout.trim().split("\n").at(-1));
  }
  const peer = new DatabaseSync(join(directory, "catalog.sqlite"));
  try {
    peer.exec("BEGIN IMMEDIATE");
    // Stop after preparation while publication is blocked.
    assert.deepEqual(stopAt("preparing"), {
      state: "interrupted",
      pendingJobs: 2,
      pendingPages: 3,
    });
    const result = run(1, "resume", input, directory);
    assert.equal(result.at(-2).blockedBy, "catalog");
    assert.equal(result.at(-1).pending, 2);
    assert.equal(result.at(-1).pendingJobs, 2);
    assert.equal(result.at(-1).pendingPages, 3);
  } finally {
    peer.close();
  }
  const [check] = run(0, "check", directory);
  assert.equal(check.pending, 3);
  assert.equal(check.pendingJobs, 2);
  assert.equal(check.pendingPages, 3);
  const saved = run(0, "resume", input, directory).at(-1);
  assert.equal(saved.saved, 3);
  assert.equal(saved.pendingJobs, 0);
  assert.equal(saved.pendingPages, 0);

  // A stop after commit must not count the completed request as pending.
  const next = await openLocalLibrary(directory, input);
  try {
    await writeFile(join(input, "d.png"), fixturePng(4));
    await next.queueCopy(["d.png"]);
  } finally {
    next.close();
  }
  assert.deepEqual(stopAt("exit"), { state: "interrupted", pendingJobs: 0, pendingPages: 0 });
  assert.equal(run(0, "resume", input, directory).at(-1).saved, 0);
  assert.equal(run(0, "check", directory)[0].verified, 2);
});

test("resume reports pending work only from the drained catalog after a disconnect", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "vitrine-private-summary-"));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  const input = join(root, "private-input");
  const directory = join(root, "private-catalog");
  const other = directory + "-other";
  await mkdir(input);
  await writeFile(join(input, "a.png"), fixturePng(1));
  for (const catalog of [directory, other]) {
    await mkdir(catalog);
    const db = await openLocalLibrary(catalog, input);
    try {
      if (catalog === directory) await db.queueCopy(["a.png"]);
    } finally {
      db.close();
    }
  }
  // Leave a real pending job. Disconnect only after the worker has closed
  // its handle, before the CLI reopens the catalog to report the totals.
  await writeFile(join(input, "a.png"), fixturePng(2));
  const disconnect = `
    import { renameSync } from "node:fs";
    process.once("worker", worker => worker.once("exit", () => {
      const [input, directory] = process.argv.slice(3);
      const { mode } = process.env;
      const path = mode === "source" ? input : directory;
      renameSync(path, path + "-away");
      if (mode.includes("replace")) renameSync(directory + "-other", directory);
      if (mode === "stop-replace") process.emit("SIGINT");
    }));
  `;
  const preload = "data:text/javascript," + encodeURIComponent(disconnect);
  for (const mode of ["source", "missing", "replace", "stop-replace"]) {
    const proc = spawnSync(
      process.execPath,
      ["--experimental-strip-types", "--import", preload, command, "resume", input, directory],
      { timeout: 30000, encoding: "utf8", env: { ...process.env, mode, NODE_NO_WARNINGS: "1" } },
    );
    assert.ifError(proc.error);
    assert.doesNotMatch(proc.stdout + proc.stderr, /private-|\.png|\.sqlite/i);
    assert.equal(proc.status, mode === "stop-replace" ? 130 : 1, proc.stderr);
    const rows = proc.stdout
      .trim()
      .split("\n")
      .map((row) => JSON.parse(row));
    assert.equal(rows[0].state, "pending");
    if (mode === "source") {
      assert.deepEqual(rows.at(-1), {
        state: "finished",
        saved: 0,
        pending: 1,
        pendingJobs: 1,
        pendingPages: 1,
      });
      await rename(input + "-away", input);
    } else {
      assert.equal(
        rows.some((row) => row.state === "finished" || row.state === "interrupted"),
        false,
      );
      if (mode.includes("replace")) await rename(directory, other);
      await rename(directory + "-away", directory);
    }
  }
});
