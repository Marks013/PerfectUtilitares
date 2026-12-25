"use client";

import { ArrowRight, Loader2, Mail } from "lucide-react";
import type { MouseEvent } from "react";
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
import type { UnimedEmailFeedbackError } from "@/lib/unimed/email-feedback";
import type { UnimedExclusionReasonOption } from "./unimed-calculation-types";
import { UnimedEmailFeedback } from "./unimed-email-feedback";
import styles from "./unimed.module.css";
import { Button } from "@/components/ui/button";

type EmailPanelProps = {
  hasBeneficiary: boolean;
  isSending: boolean;
  confirmed: boolean;
  dialogOpen: boolean;
  error: UnimedEmailFeedbackError | null;
  onRequest: () => void;
};

/** Só aparece com um cálculo concluído. */
export function UnimedCalculationEmailPanel({ hasBeneficiary, isSending, confirmed, dialogOpen, error, onRequest }: EmailPanelProps) {
  return (
    <section className={styles.noticePanel}>
      <div className="flex items-start gap-3">
        <span className="grid size-10 shrink-0 place-items-center rounded-xl bg-app-surface-strong text-app-danger-text">
          <Mail className="size-5" aria-hidden="true" />
        </span>
        <div>
          <h2 className="font-black text-app-fg">Solicitação de Coparticipação</h2>
          <p className="mt-1 text-xs leading-5 text-app-muted">
            Solicite a planilha de coparticipação para a rescisão. Nenhum anexo será incluído automaticamente.
          </p>
        </div>
      </div>
      <Button
        variant="plain"
        type="button"
        disabled={!hasBeneficiary || isSending || confirmed}
        onClick={onRequest}
        className="mt-4 inline-flex min-h-11 w-full items-center justify-center gap-2 rounded-xl border border-app-border-strong bg-app-surface px-4 py-2.5 text-sm font-black text-app-fg transition hover:border-app-coral disabled:cursor-not-allowed disabled:opacity-45"
      >
        {confirmed ? "Envio registrado" : "Confirmar e enviar e-mail"}
        <ArrowRight className="size-4" aria-hidden="true" />
      </Button>
      {!hasBeneficiary ? <p className="mt-2 text-center text-xs text-app-subtle">Selecione um beneficiário na pesquisa para liberar o envio.</p> : null}
      {!dialogOpen ? <UnimedEmailFeedback sent={confirmed} error={error} /> : null}
    </section>
  );
}

type EmailDialogProps = {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  isSending: boolean;
  error: UnimedEmailFeedbackError | null;
  canSend: boolean;
  onSend: (event: MouseEvent<HTMLButtonElement>) => void;
  employeeName: string;
  cpf: string;
  reason: UnimedExclusionReasonOption | undefined;
  registration: string | null | undefined;
};

export function UnimedCalculationEmailDialog({
  open,
  onOpenChange,
  isSending,
  error,
  canSend,
  onSend,
  employeeName,
  cpf,
  reason,
  registration,
}: EmailDialogProps) {
  return (
    <AlertDialog
      open={open}
      onOpenChange={next => {
        // Escape must not free the form for another person mid-send.
        if (!isSending) onOpenChange(next);
      }}
    >
      <AlertDialogContent className="border-app-border bg-app-card text-app-fg">
        <AlertDialogHeader>
          <AlertDialogTitle className="text-app-fg">Confirmar envio do e-mail?</AlertDialogTitle>
          <AlertDialogDescription className="text-app-muted">
            Esta confirmação solicitará a planilha de coparticipação agora. O conteúdo terá nome e CPF, sem documento anexado.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <dl className="mt-4 space-y-3 rounded-xl border border-app-border bg-app-surface p-4">
          <div>
            <dt className="text-xs font-bold text-app-subtle uppercase">Colaborador</dt>
            <dd className="mt-1 break-words text-sm font-black text-app-fg">{employeeName || "—"}</dd>
          </div>
          <div>
            <dt className="text-xs font-bold text-app-subtle uppercase">CPF</dt>
            <dd className="mt-1 text-sm font-black text-app-fg">{cpf || "—"}</dd>
          </div>
          <div>
            <dt className="text-xs font-bold text-app-subtle uppercase">Motivo</dt>
            <dd className="mt-1 text-sm font-black text-app-fg">{reason ? `${reason.code}. ${reason.label}` : "—"}</dd>
          </div>
          <div>
            <dt className="text-xs font-bold text-app-subtle uppercase">Matrícula</dt>
            <dd className="mt-1 text-sm font-black text-app-fg">{registration || "—"}</dd>
          </div>
        </dl>
        <UnimedEmailFeedback sent={false} error={error} />
        <AlertDialogFooter>
          <AlertDialogCancel
            disabled={isSending}
            className="min-h-10 rounded-xl border border-app-border-strong bg-app-surface px-4 py-2 text-sm font-black text-app-fg"
          >
            Voltar
          </AlertDialogCancel>
          <AlertDialogAction
            onClick={onSend}
            disabled={isSending || !canSend}
            className="min-h-10 rounded-xl bg-app-action-blue px-4 py-2 text-sm font-black text-app-action-text"
          >
            {isSending ? <Loader2 className="size-4 animate-spin" aria-hidden="true" /> : null}
            {isSending ? "Enviando…" : "Confirmar e enviar"}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
