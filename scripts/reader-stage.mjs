// Linux preview only. Inspection never enumerates the temp directory, opens
// snapshots or removes files. A name, stale PID or age cannot prove ownership.
import { lstat, opendir, realpath, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

function requireStage(condition) {
  if (!condition) throw Error("Unrecognized reader staging directory.");
}
async function identity(root) {
  const stat = await lstat(root, { bigint: true });
  requireStage(
    stat.isDirectory() &&
      (stat.mode & 0o077n) === 0n &&
      stat.uid === BigInt(process.getuid()) &&
      (await realpath(root)) === root,
  );
  return stat.dev + "-" + stat.ino;
}

// Inspect only unpublished staging layouts. Reject extra files, linked items,
// active profiles and unexpected subfolders before counting managed bytes.
async function inspect(root, id) {
  let pid = 0,
    count = 0,
    bytes = 0;
  async function visit(path, level) {
    for await (const entry of await opendir(path)) {
      const name = entry.name;
      const child = join(path, name);
      const stat = await lstat(child);
      requireStage(stat.uid === process.getuid());
      if (stat.isDirectory()) {
        const next = { root: ["app", "state"], state: ["recovered"], recovered: ["objects"] };
        requireStage(next[level]?.includes(name));
        await visit(child, name);
      } else {
        requireStage(stat.isFile() && stat.nlink === 1);
        if (level === "root") {
          const marker = /^\.reader-stage-(\d+-\d+)-(\d{1,10})$/.exec(name);
          requireStage(!pid && marker?.[1] === id && stat.size === 0);
          pid = Number(marker[2]);
          requireStage(pid > 0 && pid <= 0x7fffffff);
        } else if (level === "objects") {
          requireStage(/^[0-9a-f]{64}$/.test(name) && ++count <= 65536);
          bytes += stat.size;
          requireStage(Number.isSafeInteger(bytes));
        } else
          requireStage(
            (level === "state" && name === "catalog-digest") ||
              (level === "recovered" && name === "catalog.sqlite"),
          );
      }
    }
  }
  await visit(root, "root");
  requireStage(pid && (await identity(root)) === id);
  return { pid, count, bytes };
}

export async function trackReaderStage(root) {
  const id = await identity(root);
  const marker = join(root, `.reader-stage-${id}-${process.pid}`);
  await writeFile(marker, "", { flag: "wx", mode: 0o600 });
  let staging = true;
  return {
    async ready() {
      requireStage((await identity(root)) === id);
      await unlink(marker);
      staging = false;
    },
    async checkCleanup() {
      requireStage((await identity(root)) === id);
      if (staging) requireStage((await inspect(root, id)).pid === process.pid);
    },
  };
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  try {
    const name = process.argv[2];
    requireStage(
      process.platform === "linux" &&
        process.argv.length === 3 &&
        /^vitrine-electron-[a-zA-Z0-9]{6}$/.test(name),
    );
    const root = join(await realpath(tmpdir()), name);
    const { pid, count, bytes } = await inspect(root, await identity(root));
    let missing = false;
    try {
      process.kill(pid, 0);
    } catch (error) {
      missing = error.code === "ESRCH";
    }
    requireStage(missing);
    console.log(
      `Owner process not visible. Staging contains ${count} managed file(s), ${bytes} bytes. Confirm ownership independently. Nothing removed.`,
    );
  } catch {
    process.exitCode = 1;
    console.error(
      "Session may be in use or staging could not be confirmed. Leave the directory intact.",
    );
  }
}
