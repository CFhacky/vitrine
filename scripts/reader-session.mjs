// Only for trusted, closed snapshots. Stage a private working copy and
// verify it again before SQLite or the renderer can open the session.
import { constants } from "node:fs";
import { copyFile, mkdir, opendir, realpath, writeFile } from "node:fs/promises";
import { join, relative, sep, isAbsolute } from "node:path";
import { verifyRecoverySnapshot } from "../src/desktop/local-library.ts";

export async function prepareReaderSession(directory, digest, temp) {
  const source = await realpath(directory);
  const rel = relative(source, await realpath(temp));
  if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep))
    throw Error("Choose a separate temporary directory.");
  const expected = await verifyRecoverySnapshot(source, digest);
  if (!expected.objects) throw Error("This snapshot contains no managed pages.");
  const session = join(temp, "recovered");
  const images = join(session, "objects");
  await mkdir(session, { mode: 0o700 });
  await mkdir(images, { mode: 0o700 });
  const copy = (name) => copyFile(join(source, name), join(session, name), constants.COPYFILE_EXCL);
  // No extra files, bookmarks, journals or pending input names are imported.
  let remaining = expected.objects;
  for await (const entry of await opendir(join(source, "objects"))) {
    if (!entry.isFile() || !/^[0-9a-f]{64}$/.test(entry.name) || --remaining < 0)
      throw Error("Unexpected object in snapshot.");
    await copy(join("objects", entry.name));
  }
  if (remaining) throw Error("Missing image.");
  await copy("catalog.sqlite");
  await verifyRecoverySnapshot(session, digest);
  await writeFile(join(temp, "catalog-digest"), digest, { flag: "wx", mode: 0o600 });
}
