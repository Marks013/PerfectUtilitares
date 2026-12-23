/** Undo and redo of one value; `limit` bounds the steps kept on each side. */
export type History<T> = { past: T[]; present: T; future: T[] };

export function startHistory<T>(present: T): History<T> {
  return { past: [], present, future: [] };
}

export function commitHistory<T>(history: History<T>, next: T, limit: number): History<T> {
  if (next === history.present) return history;
  return { past: [...history.past, history.present].slice(-limit), present: next, future: [] };
}

export function undoHistory<T>(history: History<T>, limit: number): History<T> {
  const previous = history.past.at(-1);
  if (previous === undefined) return history;
  return { past: history.past.slice(0, -1), present: previous, future: [history.present, ...history.future].slice(0, limit) };
}

export function redoHistory<T>(history: History<T>, limit: number): History<T> {
  const next = history.future[0];
  if (next === undefined) return history;
  return { past: [...history.past, history.present].slice(-limit), present: next, future: history.future.slice(1) };
}
