import assert from "node:assert/strict";

// The stale window has already shown a confirmation. Test changes between
// those two clicks, including a peer replacing the bytes under the same ID.
export async function staleClear(open, row) {
  const peer = await open();
  const key = "vitrine-waiting-v1";
  const job = {
    url: row.url, shelfId: "unsorted", label: "Sample", expected: [row.url],
    missing: [row.url], state: "incomplete", reason: "Waiting for a page",
  };
  const hold = (value) => peer.evaluate(async (title) => {
    const blob = new Blob([title], { type: "image/png" });
    await window.vitrine.holdPage({
      id: "same", rowKey: "sample", reason: "review", input: { title, blob },
    });
  }, value);
  await peer.evaluate((job) => window.vitrine.saveJobs([job]), job);
  await hold("first");
  async function snapshot() {
    return peer.evaluate(async (key) => {
      const { jobs, quarantine } = await window.vitrine.readImportArchive();
      return { jobs, bytes: await quarantine[0]?.input.blob.text(), queue: localStorage.getItem(key) };
    }, key);
  }
  const clear = (p) => p.getByRole("button", { name: "Clear all", exact: true });
  const confirm = (p) => p.getByRole("button", { name: "Confirm clear", exact: true });
  for (const change of ["held", "chapter", "queue", "clean"]) {
    const tab = await open();
    if (change === "clean")
      await tab.getByRole("button", { name: /^Remove item 1,/ }).waitFor();
    await clear(tab).press("Enter");
    await confirm(tab).waitFor();
    if (change === "held") await hold("replacement");
    if (change === "chapter")
      await peer.evaluate((job) => window.vitrine.saveJobs([{ ...job, reason: "New attempt" }]), job);
    if (change === "queue") {
      await peer.evaluate(([key, row]) => localStorage.setItem(key, JSON.stringify([row])), [key, row]);
      await tab.getByRole("button", { name: /^Remove item 1,/ }).waitFor();
    }
    const before = await snapshot();
    await confirm(tab).press("Enter");
    await tab.waitForFunction(() => window.vitrine.notices().some((line) =>
      /cleared cabinet|imports changed/i.test(line)));
    const after = await snapshot();
    if (change === "clean") {
      assert.deepEqual(after, { jobs: [], bytes: undefined, queue: "[]" });
      await clear(tab).waitFor({ state: "hidden" });
    } else {
      assert.deepEqual(after, before, change + " lost during stale confirmation");
      await clear(tab).waitFor();
      assert(await tab.getByText("Incomplete imports (1)").isVisible());
    }
    await tab.close();
  }
  await peer.close();
  console.log("PASS stale clear preserved held replacements, chapter revisions and changed queue. Fresh confirmation cleared them.");
}
