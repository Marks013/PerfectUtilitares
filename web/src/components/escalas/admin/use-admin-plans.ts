"use client";

import { useEffect, useState } from "react";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import type { WorkspaceSummary } from "../use-escalas-workspace";
import { loadWorkspaceIndex } from "../workspace-index";

/** Planejamentos da empresa, para as telas de administração escolherem filial e mês. */
export function useAdminPlans() {
  const [plans, setPlans] = useState<WorkspaceSummary[]>();
  const [error, setError] = useState("");
  const [attempt, setAttempt] = useState(0);
  useEffect(() => {
    // A nova tentativa muda `attempt`, que refaz a consulta.
    void attempt;
    const request = new AbortController();
    setError("");
    loadWorkspaceIndex(request.signal).then(
      index => { if (!request.signal.aborted) setPlans(index.workspaces); },
      cause => { if (!request.signal.aborted) setError(clientErrorMessage(cause, "Não foi possível carregar os planejamentos.")); },
    );
    return () => request.abort();
  }, [attempt]);
  return { plans, error, retry: () => setAttempt(value => value + 1) };
}
