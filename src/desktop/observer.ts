// Invoke the observer before this helper so synchronous throws and aborts
// retain their meaning. An asynchronous notification may fail after commit.
// Never wait for the observer or retry a write because its view disconnected.
export function ignoreObserverRejection(result: unknown) {
  if (result !== undefined) void Promise.resolve(result).catch(() => {});
}
