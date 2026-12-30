// Offline checkout check. Do not run installed package code or inspect user storage.
import { lstat, readFile } from "node:fs/promises";

const root = new URL("../", import.meta.url);
async function metadata(name) {
  const path = new URL(name, root);
  if (!(await lstat(path)).isFile()) throw Error("Expected a package manifest.");
  return JSON.parse(await readFile(path, "utf8"));
}

async function runtimeCheck() {
  try {
    const { DatabaseSync, backup } = await import("node:sqlite");
    const db = new DatabaseSync(":memory:");
    try {
      db.function("vitrine_text", { deterministic: true, directOnly: true }, (bytes) =>
        new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      );
      db.exec("PRAGMA temp_store=MEMORY; CREATE TABLE pages(name TEXT) STRICT; BEGIN IMMEDIATE");
      db.prepare("INSERT INTO pages VALUES (?)").run("試験📖");
      const rows = db.prepare("SELECT rowid,octet_length(name) FROM pages");
      rows.setReadBigInts(true);
      rows.setReturnArrays(true);
      const [[id, size]] = rows.iterate();
      const active = db.isTransaction;
      db.exec("ROLLBACK");
      return (
        active === true &&
        db.prepare("SELECT vitrine_text(CAST(? AS BLOB)) AS text").get("試験📖").text ===
          "試験📖" &&
        db.isTransaction === false &&
        !db.prepare("SELECT 1 FROM pages").get() &&
        id === 1n &&
        size === 10n &&
        typeof backup === "function" &&
        typeof AbortSignal.any === "function" &&
        typeof Promise.withResolvers === "function" &&
        typeof SharedArrayBuffer === "function"
      );
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
}

async function packages(lock, entries) {
  const issues = [];
  for (const [name, file] of entries) {
    const key = "node_modules/" + name;
    try {
      const installed = await metadata(key + "/package.json");
      const version = lock[key]?.version;
      if (
        !version ||
        installed.version !== version ||
        installed.name !== name.split("/node_modules/").at(-1)
      ) {
        issues.push(name + ":version");
      } else if (file) {
        // Never follow a manifest's main field to an arbitrary location.
        const info = await lstat(new URL(key + "/" + file, root));
        if (
          !info.isFile() ||
          !info.size ||
          (file.endsWith(".node") && installed.main !== file && installed.main !== "./" + file)
        )
          issues.push(name + ":entry");
      }
    } catch {
      issues.push(name + ":missing");
    }
  }
  return issues;
}

const [major, minor] = process.versions.node.split(".").map(Number);
const supported = major > 22 || (major === 22 && minor >= 16);
const runtime = supported && (await runtimeCheck());
const { platform, arch } = process;
const targets = platform === "win32" ? ["msvc"] : platform === "linux" ? ["gnu", "musl"] : [];
const bindings = {};
let build = ["package-lock:invalid"];
try {
  const { packages: lock } = await metadata("package-lock.json");
  if (!lock) throw Error("Missing lock data.");
  build = await packages(lock, [
    ["vite", "bin/vite.js"],
    ["@tanstack/react-start"],
    ["rolldown", "dist/index.mjs"],
    ["@tailwindcss/oxide", "index.js"],
    ["lightningcss", "node/index.js"],
    ["@tailwindcss/node/node_modules/lightningcss", "node/index.js"],
  ]);
  for (const target of targets) {
    const abi = [platform, arch, target].join("-");
    bindings[target] = await packages(lock, [
      ["@rolldown/binding-" + abi, "rolldown-binding." + abi + ".node"],
      ["@tailwindcss/oxide-" + abi, "tailwindcss-oxide." + abi + ".node"],
      ["lightningcss-" + abi, "lightningcss." + abi + ".node"],
      ["@tailwindcss/node/node_modules/lightningcss-" + abi, "lightningcss." + abi + ".node"],
    ]);
  }
} catch {
  // Only report the fixed lock status, never the parser message or project path.
}
// Follow the native loader's runtime markers without invoking ldd or loading
// a package. Never print a diagnostic report, library paths or environment.
function runtimeBinding() {
  if (platform === "win32") return "msvc";
  if (platform !== "linux") return null;
  const report = process.report;
  if (!report || !("excludeEnv" in report)) return null;
  const prior = report.excludeEnv;
  try {
    report.excludeEnv = true;
    const { header, sharedObjects } = report.getReport();
    if (header?.glibcVersionRuntime) return "gnu";
    if (sharedObjects?.some((file) => /(?:ld-musl-|libc[.]musl-)/.test(file))) return "musl";
  } catch {
    // Unknown runtimes require an actual local startup test.
  } finally {
    report.excludeEnv = prior;
  }
  return null;
}
const requiredBinding = runtimeBinding();
const ok =
  runtime && !build.length && requiredBinding !== null && bindings[requiredBinding]?.length === 0;
console.log(
  JSON.stringify({
    ok,
    node: process.versions.node,
    platform,
    arch,
    runtime,
    requiredBinding,
    build,
    bindings,
  }),
);
if (!ok) process.exitCode = 1;
