import type { EscalaWorkspace } from "@/lib/escalas/types";
import type { ImportSyncCommand } from "@/lib/escalas/imports/import-sync-contracts";
import { requestImportReplacement, type ImportReplacementResult } from "../imports/import-replacement-client";

type ImportContext = {
  administrator: boolean;
  blocked: () => boolean;
  latestWorkspace: { current: EscalaWorkspace | null };
  latestDirty: { current: boolean };
  sessionRequests: { current: AbortController };
  flushDraft: () => Promise<EscalaWorkspace | null>;
  acceptWorkspace: (workspace: EscalaWorkspace) => void;
  clearRecovery: (id: string) => void;
  setNotice: (message: string) => void;
  run: (label: string, operation: (signal: AbortSignal, isCurrent: () => boolean) => Promise<void>) => Promise<unknown>;
};

export function workspaceImportAction({
  administrator,
  blocked,
  latestWorkspace,
  latestDirty,
  sessionRequests,
  run,
  flushDraft,
  acceptWorkspace,
  clearRecovery,
  setNotice,
}: ImportContext) {
  return async function replaceImport(file: File, command: ImportSyncCommand, externalSignal: AbortSignal): Promise<ImportReplacementResult | null> {
    if (!administrator) throw new Error("Somente o administrador pode importar arquivos.");
    if (blocked() || !latestWorkspace.current?.canEdit)
      throw new Error("Conclua a operação, o conflito, o rascunho recuperável ou a proposta pendente antes de importar.");
    const target = latestWorkspace.current;
    if (target.id !== command.workspaceId || target.revision !== command.expectedRevision)
      throw new Error("O planejamento mudou. Confira o arquivo novamente.");
    let result: ImportReplacementResult | null = null;
    let failure: unknown;
    await run("Conferindo importação administrativa…", async (signal, isCurrent) => {
      try {
        const combined = AbortSignal.any([signal, externalSignal, sessionRequests.current.signal]);
        combined.throwIfAborted();
        if (command.action === "APPLY_REPLACE" && latestDirty.current) throw new Error("Há alterações não salvas. Confira o arquivo novamente após salvar.");
        const saved = await flushDraft();
        combined.throwIfAborted();
        if (!saved || !isCurrent() || saved.id !== target.id) return;
        if (command.action === "APPLY_REPLACE" && saved.revision !== command.expectedRevision) throw new Error("A revisão mudou. Confira o arquivo novamente.");
        const request = { ...command, expectedRevision: saved.revision };
        const received = await requestImportReplacement(file, request, saved, combined);
        if (
          !isCurrent() ||
          combined.aborted ||
          latestWorkspace.current?.id !== saved.id ||
          latestWorkspace.current.revision !== saved.revision ||
          latestDirty.current
        )
          return;
        if ("workspace" in received) {
          clearRecovery(saved.id);
          acceptWorkspace(received.workspace);
          setNotice(`Importação confirmada e salva na revisão ${received.workspace.revision}. Confira a escala; nenhuma publicação foi realizada.`);
        }
        result = received;
      } catch (cause) {
        failure = cause;
      }
    });
    if (failure) throw failure;
    return result;
  };
}
