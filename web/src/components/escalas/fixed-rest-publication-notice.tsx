"use client";

import { useEffect, useState } from "react";
import { type FixedRestChanges, summarizeFixedRest } from "@/lib/escalas/rest/fixed-rest-summary";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { FixedRestNotice } from "./fixed-rest-notice";

type Comparison = { previous: { startDate: string; endDate: string } | null; changes?: FixedRestChanges };
const display = (date: string) => date.split("-").reverse().join("/");

/** Informational: changes against the previous published month, falling back to the current summary. Never blocks publication. */
export function FixedRestPublicationNotice({ workspace }: { workspace: Pick<EscalaWorkspace, "id" | "revision" | "input"> }) {
  const [comparison, setComparison] = useState<Comparison>();
  const { id, revision } = workspace;
  useEffect(() => {
    const abort = new AbortController();
    setComparison(undefined);
    fetch(`/api/escalas/fixed-rest-changes?id=${encodeURIComponent(id)}&revision=${revision}`, { signal: abort.signal, cache: "no-store" })
      .then(response => response.ok ? response.json() : undefined)
      .then(value => { if (!abort.signal.aborted && value && typeof value === "object" && "previous" in value) setComparison(value as Comparison); })
      .catch(() => undefined);
    return () => abort.abort();
  }, [id, revision]);
  if (comparison?.previous && comparison.changes) {
    return <>
      <FixedRestNotice summary={comparison.changes} changes
        heading={`Mudanças de folgas fixas desde ${display(comparison.previous.startDate)} a ${display(comparison.previous.endDate)} (informativo)`} />
      {!comparison.changes.people && <p className="text-sm">Sem mudanças de folga fixa em relação ao mês publicado anterior.</p>}
    </>;
  }
  return <FixedRestNotice summary={summarizeFixedRest(workspace.input)} heading="Folgas fixas desta escala (informativo)" />;
}
