import { useEffect, useState } from "react";
import { vi } from "vitest";
import type { MutationObserverOptions, QueryObserverOptions } from "@tanstack/react-query";

// The query library keeps its state in its own copy of React, which the interaction harnesses that replace React's primitives
// cannot reach. These stand-ins drive the library's own observers with the harness's primitives, so cache, cancellation and
// retry behaviour are the real ones; only the React binding differs. The browser suite drives the real binding.
const library = await vi.importActual<typeof import("@tanstack/react-query")>("@tanstack/react-query");
// The default scheduler waits for a timer, which the fake clock of these tests would hold back.
library.notifyManager.setScheduler(queueMicrotask);

const newClient = () => new library.QueryClient({ defaultOptions: { queries: { networkMode: "always" }, mutations: { networkMode: "always" } } });
let client = newClient();

export function resetQueryClient() {
  client.clear();
  client = newClient();
}

export const useQueryClient = () => client;

// Some harnesses keep the initial value as given and take only plain values in setters, so neither uses a function here.
function useObserver<Observer extends { subscribe: (listener: () => void) => () => void }>(create: () => Observer): Observer {
  const [box] = useState<{ observer?: Observer; version: number }>({ version: 0 });
  box.observer ??= create();
  const observer = box.observer;
  const [, setVersion] = useState(0);
  useEffect(() => observer.subscribe(() => setVersion(++box.version)), [observer, box]);
  return observer;
}

export function useQuery(options: QueryObserverOptions) {
  const observer = useObserver(() => new library.QueryObserver(client, options));
  useEffect(() => observer.setOptions(options), [observer, options]);
  return observer.getOptimisticResult(client.defaultQueryOptions(options));
}

export function useMutation(options: MutationObserverOptions<unknown, Error, unknown>) {
  const observer = useObserver(() => new library.MutationObserver(client, options));
  useEffect(() => observer.setOptions(options), [observer, options]);
  const result = observer.getCurrentResult();
  const mutate = (...call: Parameters<typeof result.mutate>) => void result.mutate(...call).catch(() => undefined);
  return { ...result, mutate, mutateAsync: result.mutate };
}
