// Host only. Check the same catalog pin throughout. CLI summaries have
// counts only. The desktop host must also supply both inventories' ids and
// the private worker results. Never include these in renderer messages.
function count(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function healthy(check) {
  return (
    check?.state === "checked" &&
    check.managedIntact === true &&
    check.missing === 0 &&
    check.mismatched === 0 &&
    check.unreadable === 0 &&
    count(check.verified) &&
    count(check.references) &&
    count(check.pendingPages) &&
    count(check.pendingJobs) &&
    check.pending === check.pendingPages &&
    check.pendingJobs <= check.pendingPages &&
    Math.ceil(check.pendingPages / 4096) <= check.pendingJobs
  );
}

function matchedJobs(before, finished, after) {
  // A partial set of identity evidence must never fall back to counts.
  if (!("ids" in before) && !("ids" in after) && !("jobs" in finished)) return true;
  const { jobs } = finished;
  if (
    !Array.isArray(before.ids) ||
    before.ids.length !== before.pendingJobs ||
    !Array.isArray(jobs) ||
    jobs.length !== before.ids.length ||
    !Array.isArray(after.ids) ||
    after.ids.length !== 0
  )
    return false;
  const seen = new Set();
  let saved = 0;
  for (const [index, id] of before.ids.entries()) {
    const job = jobs[index];
    if (
      typeof id !== "string" ||
      !id ||
      seen.has(id) ||
      job?.id !== id ||
      job.state !== "saved" ||
      !count(job.pages) ||
      job.pages < 1 ||
      job.pages > 4096
    )
      return false;
    seen.add(id);
    saved += job.pages;
  }
  return saved === finished.saved;
}

export function transferNotice(before, finished, after) {
  if (
    !healthy(before) ||
    !healthy(after) ||
    after.pendingPages !== 0 ||
    finished?.state !== "finished" ||
    finished.pending !== 0 ||
    finished.pendingJobs !== 0 ||
    finished.pendingPages !== 0 ||
    finished.saved !== before.pendingPages ||
    !matchedJobs(before, finished, after)
  )
    return "incomplete";

  // Saved counts pages. Verification counts unique managed objects across
  // history. Two pages can share bytes, including a previously verified copy.
  const added = after.verified - before.verified;
  const converted = before.references - after.references;
  if (added < 0 || added > finished.saved || converted < 0 || converted > finished.saved)
    return "incomplete";
  if (finished.saved === 0) return "unchanged";
  return after.verified > 0 ? "complete" : "incomplete";
}
