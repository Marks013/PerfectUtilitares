"use client";

import { useMutation } from "@tanstack/react-query";
import { useCallback, useEffect, useRef } from "react";
import { savePdfEditingDraft } from "./pdf-editing-jobs";
import { createEditorPersistenceQueue } from "./pdf-editor-persistence";

/**
 * Draft writes of one editing screen. They reach the server in order, and the
 * returned status and attempt describe only the newest one.
 */
export function usePdfDraftSave() {
  const queue = useRef(createEditorPersistenceQueue());
  const lifetime = useRef(new AbortController());
  const { mutateAsync, status, variables } = useMutation({
    mutationFn: ({ jobId, body, signal }: { jobId: string; body: string; signal: AbortSignal }) =>
      queue.current(() => savePdfEditingDraft(jobId, body, signal)),
  });

  useEffect(() => {
    if (lifetime.current.signal.aborted) lifetime.current = new AbortController();
    return () => lifetime.current.abort();
  }, []);

  const save = useCallback(
    (jobId: string, body: string) => mutateAsync({ jobId, body, signal: lifetime.current.signal }),
    [mutateAsync],
  );

  return { save, status, attempt: variables };
}
