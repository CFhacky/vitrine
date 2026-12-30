import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { pathToFileURL } from "node:url";

async function checkout(t) {
  const root = await mkdtemp(join(tmpdir(), "試験 private-checkout-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const script = join(root, "scripts", "desktop-preflight.mjs");
  await mkdir(dirname(script));
  await copyFile(new URL("./desktop-preflight.mjs", import.meta.url), script);
  // Simulate the package selection only. Never load a real native library.
  function probe(arch = "x64") {
    const result = spawnSync(
      process.execPath,
      [
        "--no-warnings",
        "--input-type=module",
        "-e",
        `
        Object.defineProperty(process, "platform", {value:"win32"});
        Object.defineProperty(process, "arch", {value:process.argv[2]});
        await import(process.argv[1]);
      `,
        pathToFileURL(script).href,
        arch,
      ],
      { encoding: "utf8" },
    );
    assert.equal(result.stderr, "");
    assert.ok(result.stdout.length < 1500);
    assert.doesNotMatch(result.stdout, /private-|試験|unexpected-value/);
    const report = JSON.parse(result.stdout);
    assert.equal(result.status, report.ok ? 0 : 1);
    return report;
  }
  return { root, probe };
}

test("missing or malformed checkout metadata needs no installed tools and never quotes a path", async (t) => {
  const { root, probe } = await checkout(t);
  assert.deepEqual(probe().build, ["package-lock:invalid"]);
  await writeFile(join(root, "package-lock.json"), "unexpected-value");
  assert.deepEqual(probe().build, ["package-lock:invalid"]);
  assert.deepEqual((await readdir(root)).sort(), ["package-lock.json", "scripts"]);
});

test("Windows package inventory separates x64 from ARM64 and rejects stale or absent entries", async (t) => {
  const { root, probe } = await checkout(t);
  const lock = JSON.parse(await readFile(new URL("../package-lock.json", import.meta.url), "utf8"));
  await writeFile(join(root, "package-lock.json"), JSON.stringify(lock));
  const entries = [
    ["vite", "bin/vite.js"],
    ["@tanstack/react-start"],
    ["rolldown", "dist/index.mjs"],
    ["@tailwindcss/oxide", "index.js"],
    ["lightningcss", "node/index.js"],
    ["@tailwindcss/node/node_modules/lightningcss", "node/index.js"],
    ["@rolldown/binding-win32-x64-msvc", "rolldown-binding.win32-x64-msvc.node"],
    ["@tailwindcss/oxide-win32-x64-msvc", "tailwindcss-oxide.win32-x64-msvc.node"],
    ["lightningcss-win32-x64-msvc", "lightningcss.win32-x64-msvc.node"],
    [
      "@tailwindcss/node/node_modules/lightningcss-win32-x64-msvc",
      "lightningcss.win32-x64-msvc.node",
    ],
  ];
  for (const [name, main] of entries) {
    const key = "node_modules/" + name;
    const dir = join(root, key);
    await mkdir(dir, { recursive: true });
    const version = lock.packages[key].version;
    await writeFile(
      join(dir, "package.json"),
      JSON.stringify({ name: name.split("/node_modules/").at(-1), main, version }),
    );
    if (main) {
      await mkdir(dirname(join(dir, main)), { recursive: true });
      await writeFile(join(dir, main), "throw Error('unexpected-value')");
    }
  }
  assert.equal(probe().ok, true);
  const arm = probe("arm64");
  assert.equal(arm.ok, false);
  assert.equal(arm.bindings.msvc.length, 4);
  const [binding, binary] = entries.at(-1);
  const manifest = join(root, "node_modules", binding, "package.json");
  const original = await readFile(manifest, "utf8");
  await writeFile(manifest, original.replace(binary, "../../private-asset"));
  assert.deepEqual(probe().bindings.msvc, [binding + ":entry"]);
  await writeFile(manifest, original);
  await rm(join(root, "node_modules", binding, binary));
  await writeFile(
    join(root, "node_modules", "vite", "package.json"),
    JSON.stringify({
      name: "vite",
      version: "unexpected-value",
      main: "../../private-asset",
    }),
  );
  const broken = probe();
  assert.equal(broken.ok, false);
  assert.deepEqual(broken.build, ["vite:version"]);
  assert.deepEqual(broken.bindings.msvc, [binding + ":missing"]);
});
