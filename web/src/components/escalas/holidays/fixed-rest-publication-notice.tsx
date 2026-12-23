"use client";

import { useQuery } from "@tanstack/react-query";
import { type FixedRestChanges, summarizeFixedRest } from "@/lib/escalas/rest/fixed-rest-summary";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { FixedRestNotice } from "./fixed-rest-notice";

type Comparison = { previous: { startDate: string; endDate: string } | null; changes?: FixedRestChanges };
const display = (date: string) => date.split("-").reverse().join("/");

/** Informational: changes against the previous published month, falling back to the current summary. Never blocks publication. */
export function FixedRestPublicationNotice({ workspace }: { workspace: Pick<EscalaWorkspace, "id" | "revision" | "input"> }) {
  const { id, revision } = workspace;
  // Informational only: a failed read falls back to the current summary without an error message.
  const { data: comparison } = useQuery({
    queryKey: ["escalas", "fixed-rest-changes", id, revision],
    queryFn: async ({ signal }) => {
      const response = await fetch(`/api/escalas/fixed-rest-changes?id=${encodeURIComponent(id)}&revision=${revision}`, { signal, cache: "no-store" });
      const value: unknown = response.ok ? await response.json() : null;
      return value && typeof value === "object" && "previous" in value ? (value as Comparison) : null;
    },
    gcTime: 0,
    retry: false,
    refetchOnMount: "always",
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  if (comparison?.previous && comparison.changes) {
    return (
      <>
        <FixedRestNotice
          summary={comparison.changes}
          changes
          heading={`Mudanças de folgas fixas desde ${display(comparison.previous.startDate)} a ${display(comparison.previous.endDate)} (informativo)`}
        />
        {!comparison.changes.people && <p className="text-sm">Sem mudanças de folga fixa em relação ao mês publicado anterior.</p>}
      </>
    );
  }
  return <FixedRestNotice summary={summarizeFixedRest(workspace.input)} heading="Folgas fixas desta escala (informativo)" />;
}
