"use client";

import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";

export type PdfTask = (controller: AbortController) => Promise<void>;

/**
 * One server job at a time per screen. A second click while it runs is ignored,
 * and leaving the screen or clearing the work aborts it.
 */
export function usePdfRun() {
  const active = useRef<AbortController | null>(null);
  const { mutate } = useMutation({
    mutationFn: async ({ controller, task }: { controller: AbortController; task: PdfTask }) => {
      try {
        await task(controller);
      } finally {
        if (active.current === controller) active.current = null;
      }
    },
  });

  useEffect(
    () => () => {
      active.current?.abort();
      active.current = null;
    },
    [],
  );

  const isRunning = useCallback(() => active.current !== null, []);
  const start = useCallback(
    (task: PdfTask) => {
      if (active.current) return;
      const controller = new AbortController();
      active.current = controller;
      mutate({ controller, task });
    },
    [mutate],
  );

  return { isRunning, start };
}
