// Use only with a detached snapshot and the digest saved at creation.
// Counts only. Never print a supplied path, digest or raw SQLite error.
import { verifyRecoverySnapshot } from "../src/desktop/local-library.ts";

const [, , directory, digest] = process.argv;
if (process.argv.length !== 4 || !directory || !/^[0-9a-f]{64}$/.test(digest)) {
  console.error("Supply a detached snapshot folder and its saved SHA-256 catalog digest.");
  process.exitCode = 2;
} else {
  const stop = new AbortController();
  const cancel = () => stop.abort();
  process.once("SIGINT", cancel);
  try {
    const result = await verifyRecoverySnapshot(directory, digest, { signal: stop.signal });
    console.log(JSON.stringify({ verified: true, ...result }));
    if (result.queued || result.references)
      console.log("Referenced pages and queued inputs still need their original source.");
  } catch {
    console.error(
      stop.signal.aborted
        ? "Check cancelled. Keep the original."
        : "Verification failed. Keep all files. Check the saved digest and use a closed, unmodified snapshot.",
    );
    process.exitCode = stop.signal.aborted ? 130 : 1;
  } finally {
    process.off("SIGINT", cancel);
  }
}
