"use client";

import { useRef, useState } from "react";
import { buttonClass } from "../controls";
import feedbackStyles from "../styles/feedback.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import type { EscalaRecoveryContext } from "./recovery-navigation";
import { WorkspaceFeedback } from "./workspace-feedback";
import type { EscalaProblem, EscalaRecoveryAction } from "./workspace-feedback-model";

export function EscalasStatus({
  busy,
  notice,
  cancellable,
  onCancel,
  cancelLabel = "Cancelar análise",
  failed = false,
  error = "",
  problem,
  onAction,
  hasWorkspace = false,
  administrator,
  canManageRules,
  context,
}: {
  busy: string;
  notice: string;
  cancellable: boolean;
  onCancel: () => void;
  cancelLabel?: string;
  failed?: boolean;
  error?: string;
  problem?: EscalaProblem | null;
  hasWorkspace?: boolean;
  onAction?: (action: EscalaRecoveryAction, context?: EscalaRecoveryContext) => void;
  administrator?: boolean;
  canManageRules?: boolean;
  context?: { branch: string; revision: number };
}) {
  // A janela pode ser ocultada para continuar navegando; vale só até o trabalho atual terminar.
  const [hidden, setHidden] = useState(false);
  const content = useRef<HTMLDivElement>(null);
  if (!busy && hidden) setHidden(false);
  if (hasWorkspace && !busy && !notice && !error && !problem && !failed) return null;
  const stage = busy
    ? /cancelamento|Cancelando/.test(busy)
      ? "Cancelando"
      : "Processando"
    : notice.startsWith("Cálculo cancelado.")
      ? "Cancelado"
      : problem?.outcome === "not-generated"
        ? "Proposta não gerada"
        : failed || error || problem?.tone === "error"
          ? "Falha"
          : problem?.tone === "warning" || /avisos|alterado|cancelada|pendências/i.test(notice)
            ? "Concluído com avisos"
            : notice
              ? "Concluído"
              : "Pronto";
  const floating = Boolean(busy) && !hidden;
  // Os mesmos elementos dentro e fora da janela: o andamento não recomeça ao ocultar e o aviso final é anunciado.
  return (
    <div className={floating ? feedbackStyles.floatingStatus : undefined}>
      <div ref={content} tabIndex={-1} className={floating ? feedbackStyles.floatingCard : layoutStyles.stackSmall}>
        {!(stage === "Falha" && (error || problem?.message)) && (
          <p className={busy ? "sr-only" : textStyles.muted}>
            <strong>{stage}.</strong>
            {!busy && !notice && !error && !problem && <span> Selecione a filial e o mês para planejar.</span>}
          </p>
        )}
        <WorkspaceFeedback
          busy={busy}
          notice={notice}
          error={error}
          problem={problem}
          onAction={onAction}
          administrator={administrator}
          canManageRules={canManageRules}
          context={context}
          noticeTone={stage === "Concluído com avisos" ? "warning" : stage === "Cancelado" ? "info" : "success"}
        />
        {busy && (cancellable || !hidden) && (
          <div className={`${layoutStyles.actions} ui-actions`}>
            {!hidden && (
              <button
                type="button"
                className={buttonClass}
                onClick={() => {
                  setHidden(true);
                  content.current?.focus();
                }}
              >
                Ocultar janela
              </button>
            )}
            {cancellable && (
              <button type="button" className={buttonClass} onClick={onCancel}>
                {cancelLabel}
              </button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
