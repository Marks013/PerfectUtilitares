import { useEffect, useState } from "react";

// The query library keeps its state in its own copy of React, which the interaction harnesses that replace React's primitives
// cannot reach. This stand-in loads once per key between their manual renders; the browser suite drives the real library.
type Query = { queryKey: readonly unknown[]; enabled?: boolean; queryFn: (context: { signal: AbortSignal }) => Promise<unknown> };
type Settled = { key: string; data?: unknown; error?: Error } | null;

export function useQuery({ queryKey, queryFn, enabled = true }: Query) {
  const key = JSON.stringify(queryKey);
  const [settled, setSettled] = useState<Settled>(null);
  // biome-ignore lint/correctness/useExhaustiveDependencies: one load per key, as the library does
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    queryFn({ signal: controller.signal }).then(
      data => {
        if (!controller.signal.aborted) setSettled({ key, data });
      },
      (error: Error) => {
        if (!controller.signal.aborted) setSettled({ key, error });
      },
    );
    return () => controller.abort();
  }, [key, enabled]);
  const current = settled?.key === key ? settled : null;
  return { data: current?.data, error: current?.error ?? null, isError: Boolean(current?.error) };
}
