import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
const mib = (bytes) => Math.round(bytes / (1024 * 1024));
export async function heap(renderer) {
  const { usedSize, backingStorageSize } = await renderer.send("Runtime.getHeapUsage");
  const result = { heapMiB: mib(usedSize) };
  if (Number.isFinite(backingStorageSize)) result.backingMiB = mib(backingStorageSize);
  return result;
}

export async function measure(browserCdp) {
  const result = {};
  if (process.platform === "linux") {
    try {
      const { processInfo } = await browserCdp.send("SystemInfo.getProcessInfo");
      const ids = [...new Set(processInfo.map((row) => row.id))];
      assert.ok(ids.length && ids.every((id) => Number.isSafeInteger(id) && id > 0));
      const totals = await Promise.all(
        ids.map(async (id) => {
          const text = await readFile("/proc/" + id + "/smaps_rollup", "utf8");
          return Number(/^Pss:\s+(\d+)/m.exec(text)[1]);
        }),
      );
      result.processPssMiB = mib(totals.reduce((sum, n) => sum + n, 0) * 1024);
    } catch {
      // A process can exit between snapshots. Never report partial PSS.
    }
  }
  return result;
}
