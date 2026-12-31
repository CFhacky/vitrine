// Linux development host. Only resumes an explicitly staged test catalog.
import { spawn } from "node:child_process";
import { copyFile, lstat, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join, relative, sep } from "node:path";
import { once } from "node:events";
import { buildWorkerBundle } from "./native-worker-build.mjs";
import { withReadOnlyTransferBundle } from "./electron-bundle.mjs";
import { checkCatalogDestination } from "../src/desktop/local-library.ts";
import { transferSelection, checkTransferSelection } from "./desktop-transfer-selection.mjs";

const [, , executable, source, catalog, option] = process.argv;
if (
  (process.platform !== "linux" && process.platform !== "win32") ||
  !executable ||
  !isAbsolute(executable) ||
  !source ||
  !catalog ||
  process.argv.length > 6 ||
  ![undefined, "--notify", "--headless", "--check-stop", "--check-window"].includes(option)
) {
  console.error(
    "Use an absolute Electron executable, an input folder and a staged catalog. Optional --notify or --headless.",
  );
  process.exit(2);
}

const controller = new AbortController();
let child;
function stop() {
  if (!controller.signal.aborted) {
    controller.abort();
    child?.kill("SIGINT");
  }
}
process.on("SIGINT", stop);
process.on("SIGTERM", stop);
let state;
let owner;
try {
  const selection = transferSelection(source, catalog);
  const parent = await realpath(tmpdir());
  checkCatalogDestination(parent);
  const rel = relative(selection.sourcePin.root, parent);
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) throw Error();
  state = await mkdtemp(join(parent, "vitrine-transfer-"));
  owner = await lstat(state, { bigint: true });
  const dir = join(state, "App");
  await buildWorkerBundle(dir, true);
  for (const [name, dest] of [
    ["desktop-transfer.html", "index.html"],
    ["desktop-transfer-preload.cjs", "preload.cjs"],
  ])
    await copyFile(new URL(name, import.meta.url), join(dir, dest));
  const env = {
    ...process.env,
    HOME: state,
    APPDATA: state,
    LOCALAPPDATA: state,
    TMPDIR: state,
    XDG_CONFIG_HOME: state,
    XDG_CACHE_HOME: state,
    XDG_DATA_HOME: state,
    VITRINE_TRANSFER_PLAN: JSON.stringify({ ...selection, option }, (_, v) =>
      typeof v === "bigint" ? String(v) : v,
    ),
  };
  for (const key of ["ELECTRON_RUN_AS_NODE", "NODE_OPTIONS", "NODE_PATH"]) delete env[key];
  await withReadOnlyTransferBundle(dir, async (check) => {
    checkTransferSelection(selection);
    controller.signal.throwIfAborted();
    child = spawn(
      executable,
      [
        ...(process.platform !== "win32" &&
        (option === "--headless" || option === "--check-stop" || option === "--check-window")
          ? ["--ozone-platform=headless"]
          : []),
        "--disable-gpu",
        "--user-data-dir=" + join(state, "profile"),
        join(dir, "main.mjs"),
      ],
      { cwd: state, env, stdio: ["ignore", "pipe", "ignore"] },
    );
    let output = "";
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (data) => {
      output = (output + data).slice(-1024);
    });
    const [code] = await once(child, "close");
    child = undefined;
    await check();
    checkTransferSelection(selection);
    controller.signal.throwIfAborted();
    const verdict = output.trim().split(/\r?\n/).at(-1);
    if (option === "--check-window" && output.split(/\r?\n/).includes("controls-checked"))
      console.log("Window controls confirmed.");
    if (option === "--check-stop") {
      if (code !== 0 || verdict !== "stop-confirmed") throw Error();
      console.log("Stop control confirmed without starting the worker.");
      return;
    }
    if (code !== 0 || !["complete", "unchanged"].includes(verdict)) throw Error();
    console.log(
      verdict === "complete"
        ? "Transfer complete. Managed images verified."
        : "No queued work. Managed images verified.",
    );
  });
} catch {
  console.error(
    controller.signal.aborted
      ? "Transfer stopped. Check the catalog before resuming."
      : "Transfer unconfirmed. Check the input and staged catalog before retrying.",
  );
  process.exitCode = controller.signal.aborted ? 130 : 1;
} finally {
  process.off("SIGINT", stop);
  process.off("SIGTERM", stop);
  if (state) {
    try {
      await cleanup(state, owner);
    } catch {
      console.error("A private temporary profile may remain.");
      process.exitCode = 1;
    }
  }
}

async function cleanup(root, expected) {
  const current = await lstat(root, { bigint: true });
  if (current.dev !== expected?.dev || current.ino !== expected.ino) throw Error();
  await rm(root, { recursive: true, force: true, maxRetries: 4 });
}
