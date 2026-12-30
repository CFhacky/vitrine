// Handle creation and browser writes can wait on a disconnected drive.
// Never wrap the final commit (close). A staging handle that arrives after
// cancellation still belongs to us and must be discarded without publishing.
export async function stageExport<T>(
  operation: Promise<T>,
  signal: AbortSignal,
  discard?: (value: T, reason: unknown) => Promise<void> | undefined,
): Promise<T> {
  let stop!: () => void;
  const cancelled = new Promise<never>((_, reject) => {
    stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
  try {
    return await Promise.race([cancelled, operation]);
  } catch (error) {
    if (discard) void operation.then(value => discard(value, error)).catch(() => {});
    throw error;
  } finally {
    signal.removeEventListener("abort", stop);
  }
}
