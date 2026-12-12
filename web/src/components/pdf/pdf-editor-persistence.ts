/** Keep draft writes ordered even when an earlier request fails. */
export function createEditorPersistenceQueue() {
  let tail: Promise<void> = Promise.resolve();
  return (save: () => Promise<void>) => {
    const pending = tail.then(save);
    tail = pending.catch(() => undefined);
    return pending;
  };
}
