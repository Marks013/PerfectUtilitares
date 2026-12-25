"use client";

import { clientErrorMessage } from "@/lib/api/client-error-message";
import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { panelClass } from "../controls";
import disclosureStyles from "../styles/disclosure.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { requestWorkspaceJson } from "../workspace/workspace-client";
import { Button } from "@/components/ui/button";

export type RevisionEntry = {
  revision: number;
  status: "DRAFT" | "PUBLISHED";
  createdAt: string;
  autosave: boolean;
  author: string | null;
  action: string;
  current: boolean;
  restoredFrom?: number;
};

const when = (value: string) => new Date(value).toLocaleString("pt-BR", { dateStyle: "short", timeStyle: "short" });

/** Administrator-only history: lists saved revisions and brings an earlier one back as a new draft revision. */
export function RevisionHistory({
  workspace,
  disabledReason,
  onRestore,
}: {
  workspace: Pick<EscalaWorkspace, "id" | "revision" | "status">;
  disabledReason?: string;
  onRestore: (revision: number) => void;
}) {
  const [requested, setRequested] = useState("");
  const [listed, setListed] = useState("");
  const { confirm, dialog } = useConfirm();
  const key = `${workspace.id}:${workspace.revision}`;
  // Lê só quando pedido, uma vez por revisão: cada gravação muda a revisão e pede uma lista nova.
  const history = useQuery({
    queryKey: ["escalas", "revisions", workspace.id, workspace.revision],
    queryFn: async ({ signal }) => {
      const url = `/api/escalas/revisoes?id=${encodeURIComponent(workspace.id)}`;
      const result = await requestWorkspaceJson<{ revisions: RevisionEntry[] }>(url, { signal });
      setListed(key);
      return result.revisions;
    },
    enabled: requested === key,
    gcTime: 0,
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    refetchOnReconnect: false,
    refetchOnWindowFocus: false,
  });
  const entries = history.data;
  const loading = history.isFetching;
  const error = history.isError && !loading ? clientErrorMessage(history.error, "Não foi possível carregar o histórico.") : "";

  function load() {
    if (requested !== key) setRequested(key);
    else if (history.isError) void history.refetch({ cancelRefetch: false });
  }

  async function restore(entry: RevisionEntry) {
    if (disabledReason) return;
    const accepted = await confirm(
      `A revisão ${entry.revision} (${entry.action.toLowerCase()}, ${when(entry.createdAt)}) volta como rascunho atual, na revisão ${workspace.revision + 1}. ` +
        "A revisão atual continua no histórico e pode ser restaurada depois. Os afastamentos de hoje são mantidos.",
      { title: "Restaurar revisão anterior?", confirmLabel: `Restaurar revisão ${entry.revision}` },
    );
    if (accepted) onRestore(entry.revision);
  }

  return (
    <details
      className={panelClass}
      onToggle={event => {
        if (event.currentTarget.open) load();
      }}
    >
      <summary className={disclosureStyles.disclosureTrigger}>Histórico de revisões (administrador)</summary>
      <div className={layoutStyles.stackSmall}>
        <p className={textStyles.muted}>
          Escolha uma revisão para voltar o rascunho até ela. Nada é apagado: a revisão atual fica guardada. Salvamentos automáticos próximos ficam agrupados em
          uma revisão.
        </p>
        {workspace.status === "PUBLISHED" && <p className={textStyles.muted}>Reabra a publicação como rascunho para restaurar uma revisão.</p>}
        {disabledReason && workspace.status === "DRAFT" && <p className={textStyles.muted}>{disabledReason}</p>}
        {loading && <p role="status">Carregando histórico…</p>}
        {!loading && listed && listed !== key && (
          <Button type="button" onClick={load}>
            Atualizar histórico
          </Button>
        )}
        {error && (
          <p role="alert" className={textStyles.errorText}>
            {error}
          </p>
        )}
        {entries && (
          <ol className={layoutStyles.stackSmall} aria-label="Revisões salvas">
            {entries.map(entry => (
              <li key={entry.revision} className={layoutStyles.actions}>
                <span>
                  <strong>Revisão {entry.revision}</strong> · {entry.action}
                  {entry.status === "PUBLISHED" ? " · publicada" : ""}
                  {entry.restoredFrom ? ` · cópia da ${entry.restoredFrom}` : ""} · {when(entry.createdAt)}
                  {entry.author ? ` · ${entry.author}` : ""}
                  {entry.current ? " · atual" : ""}
                </span>
                {!entry.current && workspace.status === "DRAFT" && (
                  <Button type="button" disabled={Boolean(disabledReason)} onClick={() => void restore(entry)}>
                    Restaurar<span className="sr-only"> revisão {entry.revision}</span>
                  </Button>
                )}
              </li>
            ))}
          </ol>
        )}
      </div>
      {dialog}
    </details>
  );
}
