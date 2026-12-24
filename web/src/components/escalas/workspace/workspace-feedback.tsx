"use client";

import { useEffect, useState } from "react";
import { buttonClass } from "../controls";
import { escalaDuration } from "@/lib/escalas/dates";
import { workforceConflictAction } from "@/lib/escalas/workforce/workforce-conflict";
import type { EscalaGenerationConflict } from "@/lib/escalas/types";
import { recoveryActionLabel, type EscalaProblem, type EscalaRecoveryAction } from "./workspace-feedback-model";
import type { EscalaRecoveryContext } from "./recovery-navigation";
import disclosureStyles from "../styles/disclosure.module.css";
import feedbackStyles from "../styles/feedback.module.css";

/** Domingo a sábado, no formato 5×2: cinco dias de trabalho entre duas folgas. */
const WEEK = [
  ["dom", "D", "rest"],
  ["seg", "S", "work"],
  ["ter", "T", "work"],
  ["qua", "Q", "work"],
  ["qui", "Q", "work"],
  ["sex", "S", "work"],
  ["sab", "S", "rest"],
] as const;

/** Indeterminate by design: the processor does not publish a reliable percentage. Only the elapsed time is shown. */
export function ProcessingBar({ label }: { label: string }) {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    const started = Date.now();
    const timer = window.setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => window.clearInterval(timer);
  }, []);
  return (
    <div className={feedbackStyles.loader}>
      <div className={feedbackStyles.loaderWeek} aria-hidden="true">
        {WEEK.map(([id, day, kind]) => (
          <span key={id} data-kind={kind}>
            {day}
          </span>
        ))}
      </div>
      <div className={feedbackStyles.progressTrack} role="progressbar" aria-label={label} aria-busy="true">
        <span className={feedbackStyles.progressFill} aria-hidden="true" />
      </div>
      <p className={feedbackStyles.loaderTime} aria-hidden="true">
        {seconds < 3 ? "Aguarde um instante" : `Em andamento há ${seconds} s`}
      </p>
    </div>
  );
}

function conflictKey(conflict: EscalaGenerationConflict) {
  return JSON.stringify([conflict.code, conflict.message, conflict.target, conflict.employeeId, conflict.date, conflict.sector, conflict.role]);
}

export function WorkspaceFeedback({
  busy,
  notice,
  error,
  problem,
  onAction,
  administrator = false,
  canManageRules = false,
  context,
  noticeTone = "success",
}: {
  busy: string;
  notice: string;
  error: string;
  problem?: EscalaProblem | null;
  onAction?: (action: EscalaRecoveryAction, context?: EscalaRecoveryContext) => void;
  administrator?: boolean;
  canManageRules?: boolean;
  context?: { branch: string; revision: number };
  noticeTone?: "success" | "warning" | "info";
}) {
  if (busy)
    return (
      <section className={feedbackStyles.feedback} aria-busy="true" role="status" aria-live="polite" aria-atomic="true">
        <p className={feedbackStyles.feedbackHeader}>{busy}</p>
        <ProcessingBar label={busy} />
      </section>
    );
  const message = error || problem?.message || notice;
  if (!message) return null;
  const failed = Boolean(error) || problem?.tone === "error";
  const tone = failed ? "error" : (problem?.tone ?? noticeTone);
  const diagnostic = administrator ? problem?.diagnostic : undefined;
  const clock = diagnostic?.restOnlyClock;
  const conflicts = [...new Map(problem?.conflicts?.map(conflict => [conflictKey(conflict), conflict])).values()];
  const moreConflicts = conflicts.slice(2);
  const renderConflict = (conflict: EscalaGenerationConflict) => (
    <li key={conflictKey(conflict)} className={feedbackStyles.feedbackConflict}>
      <p className={feedbackStyles.feedbackText}>{conflict.message}</p>
      {onAction &&
        (conflict.target === "rules" && !canManageRules ? (
          <p className={feedbackStyles.feedbackText}>A administração da filial pode conferir esta configuração.</p>
        ) : (
          <button
            type="button"
            className={buttonClass}
            onClick={() =>
              onAction(conflict.target, {
                employeeId: conflict.employeeId,
                date: conflict.date,
                sector: conflict.sector,
                role: conflict.role,
                ...(conflict.code === "COVERAGE_WEEKLY_CAPACITY" ? { coverageView: "minima" } : {}),
              })
            }
          >
            {recoveryActionLabel(conflict.target)}
          </button>
        ))}
    </li>
  );
  return (
    <section
      className={[feedbackStyles.feedback, failed ? feedbackStyles.feedbackError : tone === "success" ? feedbackStyles.feedbackSuccess : ""]
        .filter(Boolean)
        .join(" ")}
      data-tone={tone}
      role={failed ? "alert" : "status"}
      aria-live={failed ? "assertive" : "polite"}
      aria-atomic="true"
    >
      <p className={feedbackStyles.feedbackHeader}>{message}</p>
      {problem?.explanation && <p className={feedbackStyles.feedbackText}>{problem.explanation}</p>}
      {conflicts.length > 0 && (
        <ol className={feedbackStyles.feedbackConflicts} aria-label="Condições que impedem a proposta">
          {conflicts.slice(0, 2).map(renderConflict)}
        </ol>
      )}
      {moreConflicts.length > 0 && (
        <details>
          <summary className={disclosureStyles.disclosureTrigger}>
            {moreConflicts.length === 1 ? "Ver mais 1 impedimento" : `Ver mais ${moreConflicts.length} impedimentos`}
          </summary>
          <ol start={3} className={feedbackStyles.feedbackConflicts} aria-label="Demais condições que impedem a proposta">
            {moreConflicts.map(renderConflict)}
          </ol>
        </details>
      )}
      {problem?.action && conflicts.length === 0 && onAction && (
        <div className={feedbackStyles.feedbackActions}>
          {problem.action === "rules" && !canManageRules ? (
            <p className={feedbackStyles.feedbackText}>A administração da filial pode conferir esta configuração.</p>
          ) : (
            <button
              type="button"
              className={buttonClass}
              onClick={() => {
                if (problem.action) onAction(problem.action, clock ? { employeeId: clock.employeeId } : undefined);
              }}
            >
              {clock ? "Conferir horário do colaborador" : (problem.actionLabel ?? "Conferir dados")}
            </button>
          )}
        </div>
      )}
      {diagnostic && (
        <details className={feedbackStyles.diagnostic} open={diagnostic.workforce || clock ? true : undefined}>
          <summary className={disclosureStyles.disclosureTrigger}>Detalhes para administração</summary>
          <dl>
            <div>
              <dt>Operação</dt>
              <dd>{diagnostic.operation}</dd>
            </div>
            {context && (
              <div>
                <dt>Planejamento</dt>
                <dd>
                  Filial {context.branch} · revisão {context.revision}
                </dd>
              </div>
            )}
            {diagnostic.stage && (
              <div>
                <dt>Etapa</dt>
                <dd>{diagnostic.stage}</dd>
              </div>
            )}
            {diagnostic.workforce?.condition && (
              <div>
                <dt>O que impediu</dt>
                <dd>{diagnostic.workforce.condition}</dd>
              </div>
            )}
            {diagnostic.workforce?.registration && (
              <div>
                <dt>Matrícula</dt>
                <dd>{diagnostic.workforce.registration}</dd>
              </div>
            )}
            {diagnostic.workforce?.date && (
              <div>
                <dt>Dia na escala</dt>
                <dd>{diagnostic.workforce.date.split("-").reverse().join("/")}</dd>
              </div>
            )}
            {diagnostic.workforce?.rule && (
              <div>
                <dt>Regra atingida</dt>
                <dd>
                  <code>{diagnostic.workforce.rule}</code>
                </dd>
              </div>
            )}
            {diagnostic.workforce?.field && (
              <div>
                <dt>Campo para conferir</dt>
                <dd>
                  <code>{diagnostic.workforce.field}</code>
                </dd>
              </div>
            )}
            {diagnostic.workforce && (
              <div>
                <dt>Como resolver</dt>
                <dd>{workforceConflictAction(diagnostic.workforce.reason)}</dd>
              </div>
            )}
            {clock && (
              <>
                <div>
                  <dt>Matrícula</dt>
                  <dd>{clock.registration}</dd>
                </div>
                <div>
                  <dt>Duração diária exigida</dt>
                  <dd>{clock.requiredMinutes.map(escalaDuration).join(" e ")}</dd>
                </div>
                <div>
                  <dt>Duração dos horários cadastrados</dt>
                  <dd>{clock.availableMinutes.length ? clock.availableMinutes.map(escalaDuration).join(", ") : "Nenhuma referência cadastrada"}</dd>
                </div>
                <div>
                  <dt>Como resolver</dt>
                  <dd>
                    {clock.fixedWeekend
                      ? "Confira a jornada da pessoa e o horário padrão. A sugestão só permite ajustar a entrada no perfil de fim de semana fixo."
                      : "Confira se o horário atende à jornada, ao intervalo e ao fechamento da filial."}
                  </dd>
                </div>
              </>
            )}
            {diagnostic.code && (
              <div>
                <dt>Referência do erro</dt>
                <dd>
                  <code>{diagnostic.code}</code>
                </dd>
              </div>
            )}
            {diagnostic.status && (
              <div>
                <dt>Resposta do servidor</dt>
                <dd>HTTP {diagnostic.status}</dd>
              </div>
            )}
          </dl>
        </details>
      )}
    </section>
  );
}
