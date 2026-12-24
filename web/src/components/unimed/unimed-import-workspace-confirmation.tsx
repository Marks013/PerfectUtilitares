"use client";

import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { bytesLabel } from "@/components/unimed/form-utils";
import { type ConfirmationTarget, selectedMonthLabel } from "./unimed-import-workspace-model";

type ConfirmationProps = {
  target: ConfirmationTarget | null;
  competency: string;
  fileCount: number;
  totalBytes: number;
  sources: string[];
  onClose: () => void;
  onConfirm: () => void;
};

export function UnimedImportConfirmation({ competency, fileCount, onClose, onConfirm, sources, target, totalBytes }: ConfirmationProps) {
  return (
    <AlertDialog
      open={target !== null}
      onOpenChange={open => {
        if (!open) onClose();
      }}
    >
      <AlertDialogContent className="border-app-border bg-app-card text-app-fg">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-app-fg">
            {target === "payrollLoan" ? "Importar empréstimos consignados" : "Importar fontes selecionadas"} em {selectedMonthLabel(competency)}?
          </AlertDialogTitle>
          <AlertDialogDescription className="text-app-muted">
            {target === "payrollLoan"
              ? "Os contratos da competência serão substituídos somente após a validação completa da planilha. As demais fontes não serão alteradas."
              : "Somente as fontes indicadas abaixo serão substituídas. Se a competência ainda estiver incompleta, ela será preservada sem substituir a base ativa."}
          </AlertDialogDescription>
        </AlertDialogHeader>
        <dl className="mt-4 grid grid-cols-2 gap-3 rounded-xl border border-app-border bg-app-surface p-4 text-sm">
          <div>
            <dt className="text-xs text-app-subtle">Arquivos</dt>
            <dd className="mt-1 font-black text-app-fg">{fileCount}</dd>
          </div>
          <div>
            <dt className="text-xs text-app-subtle">Tamanho</dt>
            <dd className="mt-1 font-black text-app-fg">{bytesLabel(totalBytes)}</dd>
          </div>
        </dl>
        <div className="rounded-xl border border-app-warning-border bg-app-warning-soft p-4 text-sm">
          <div className="font-black text-app-fg">Fontes que serão substituídas</div>
          <p className="mt-1 text-app-muted">{target === "payrollLoan" ? "Empréstimo Consignado" : sources.join(", ")}</p>
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel className="min-h-10 rounded-xl border border-app-border-strong bg-app-surface px-4 py-2 text-sm font-black text-app-fg">
            Revisar arquivos
          </AlertDialogCancel>
          <AlertDialogAction onClick={onConfirm} className="min-h-10 rounded-xl bg-app-action-blue px-4 py-2 text-sm font-black text-app-action-text">
            Confirmar importação
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
