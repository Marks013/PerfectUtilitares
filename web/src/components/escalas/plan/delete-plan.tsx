"use client";

import { useRef } from "react";
import { visibleDates } from "@/lib/escalas/dates";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { displayDate } from "../workspace/workspace-model";
import { Button } from "@/components/ui/button";
import { Dialog, dialogCardClass } from "@/components/ui/dialog";

export function DeletePlan({ workspace, dirty, busy, onDelete }: { workspace: EscalaWorkspace; dirty: boolean; busy: boolean; onDelete: () => void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  if (!workspace.canEdit) return null;
  const dates = visibleDates(workspace.input);
  return (
    <>
      <Button type="button" className="text-app-danger-text" disabled={busy} onClick={() => dialog.current?.showModal()}>
        Excluir planejamento
      </Button>
      <Dialog ref={dialog} aria-labelledby="escala-delete-title" aria-describedby="escala-delete-description" className={dialogCardClass}>
        <h2 id="escala-delete-title" className="text-lg font-bold">
          {workspace.status === "PUBLISHED" ? "Excluir esta escala publicada?" : "Excluir este planejamento?"}
        </h2>
        <div id="escala-delete-description" className="my-4 space-y-3 text-sm">
          <p>
            Filial {workspace.input.branchCode} · {workspace.input.branchName}
            <br />
            {displayDate(dates[0])} a {displayDate(dates.at(-1) ?? dates[0])} · revisão {workspace.revision}
          </p>
          <p>A exclusão remove este planejamento e todas as suas revisões, inclusive publicações anteriores de um rascunho reaberto. Não pode ser desfeita.</p>
          <p>Se outro planejamento usar esses registros ou houver dados protegidos, a exclusão será bloqueada.</p>
          {dirty && <p>As alterações locais ainda não salvas também serão descartadas.</p>}
        </div>
        <div className="flex flex-wrap justify-end gap-3">
          <Button type="button" onClick={() => dialog.current?.close()}>
            Manter planejamento
          </Button>
          <Button
            type="button"
            disabled={busy}
            className="border-app-coral text-app-danger-text"
            onClick={() => {
              dialog.current?.close();
              onDelete();
            }}
          >
            Confirmar exclusão
          </Button>
        </div>
      </Dialog>
    </>
  );
}
