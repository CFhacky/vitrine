// Initialize a new persistent Linux test copy. Never open the input for writing.
// An interrupted copy has no published receipt and is never reused or swept.
import { mkdir } from "node:fs/promises";
import { dirname, resolve } from "node:path";
import { prepareReaderSession, readerTemporaryRoot } from "./reader-session.mjs";
import { publishTrial } from "./reader-trial-root.mjs";

const [, , source, digest, destination] = process.argv;
try {
  if (process.platform !== "linux" || process.argv.length !== 5 || !/^[0-9a-f]{64}$/.test(digest))
    throw Error();
  const root = resolve(destination);
  const parent = await readerTemporaryRoot(source, dirname(root));
  if (parent !== dirname(root)) throw Error();
  await mkdir(root, { mode: 0o700 });
  await prepareReaderSession(source, digest, root);
  await publishTrial(root, digest);
  console.log("Verified trial ready. Open this working copy with --trial.");
} catch (error) {
  process.exitCode = 1;
  console.error(
    error.code === "ENOSPC" || error.code === "EDQUOT"
      ? "Insufficient storage. Preserve the original and retry in a new folder."
      : "Cannot initialize trial. Use a trusted snapshot, its saved digest and a new Linux directory outside the snapshot.",
  );
}
