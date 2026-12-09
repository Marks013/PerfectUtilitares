"use client";

import { buttonClass } from "./controls";
import { escalaDuration } from "@/lib/escalas/dates";
import { workforceConflictAction } from "@/lib/escalas/workforce-conflict";
import { recoveryActionLabel, type EscalaProblem, type EscalaRecoveryAction } from "./workspace-feedback-model";
import type { EscalaRecoveryContext } from "./recovery-navigation";
import styles from "./escalas.module.css";

/** Indeterminate by design: the processor does not publish a reliable percentage. */
export function ProcessingBar({ label }: { label: string }) {
  return <div className={styles.progressTrack} role="progressbar" aria-label={label} aria-busy="true"><span className={styles.progressFill} aria-hidden="true" /></div>;
}

export function WorkspaceFeedback({ busy, notice, error, problem, onAction, administrator = false, context, noticeTone = "success" }: {
  busy: string; notice: string; error: string; problem?: EscalaProblem | null; onAction?: (action: EscalaRecoveryAction, context?: EscalaRecoveryContext) => void;
  administrator?: boolean; context?: { branch: string; revision: number }; noticeTone?: "success" | "warning" | "info";
}) {
  if (busy) return <section className={styles.feedback} aria-busy="true" role="status" aria-live="polite" aria-atomic="true"><p className={styles.feedbackHeader}>{busy}</p><ProcessingBar label={busy} /></section>;
  const message = error || problem?.message || notice;
  if (!message) return null;
  const failed = Boolean(error) || problem?.tone === "error";
  const tone = failed ? "error" : problem?.tone ?? noticeTone;
  const diagnostic = administrator ? problem?.diagnostic : undefined;
  const clock = diagnostic?.restOnlyClock;
  return <section className={[styles.feedback, failed ? styles.feedbackError : tone === "success" ? styles.feedbackSuccess : ""].filter(Boolean).join(" ")} data-tone={tone} role={failed ? "alert" : "status"} aria-live={failed ? "assertive" : "polite"} aria-atomic="true">
    <p className={styles.feedbackHeader}>{message}</p>
    {problem?.explanation && <p className={styles.feedbackText}>{problem.explanation}</p>}
    {problem?.conflicts?.length ? <ol className="mt-3 space-y-3" aria-label="Condições que impedem a proposta">{problem.conflicts.map((conflict, index) => <li key={JSON.stringify([conflict.code, conflict.employeeId, conflict.date, conflict.sector, conflict.role, index])} className="border-t border-[color:var(--app-border)] pt-3">
      <p className={styles.feedbackText}>{conflict.message}</p>
      {onAction && <button type="button" className={buttonClass} onClick={() => onAction(conflict.target, {
        employeeId: conflict.employeeId, date: conflict.date, sector: conflict.sector, role: conflict.role,
        ...(conflict.code === "COVERAGE_WEEKLY_CAPACITY" ? { coverageView: "minima" } : {}),
      })}>{recoveryActionLabel(conflict.target)}</button>}
    </li>)}</ol> : null}
    {problem?.action && !problem.conflicts?.length && <div className={styles.feedbackActions}>
      {onAction && <button type="button" className={buttonClass} onClick={() => { if (problem.action) onAction(problem.action, clock ? { employeeId: clock.employeeId } : undefined); }}>{clock ? "Conferir horário do colaborador" : problem.actionLabel ?? "Conferir dados"}</button>}
    </div>}
    {diagnostic && <details className={styles.diagnostic} open={diagnostic.workforce || clock ? true : undefined}>
      <summary className={styles.disclosureTrigger}>Detalhes para administração</summary>
      <dl>
        <div><dt>Operação</dt><dd>{diagnostic.operation}</dd></div>
        {context && <div><dt>Planejamento</dt><dd>Filial {context.branch} · revisão {context.revision}</dd></div>}
        {diagnostic.stage && <div><dt>Etapa</dt><dd>{diagnostic.stage}</dd></div>}
        {diagnostic.workforce?.condition && <div><dt>O que impediu</dt><dd>{diagnostic.workforce.condition}</dd></div>}
        {diagnostic.workforce?.registration && <div><dt>Matrícula</dt><dd>{diagnostic.workforce.registration}</dd></div>}
        {diagnostic.workforce?.date && <div><dt>Dia na escala</dt><dd>{diagnostic.workforce.date.split("-").reverse().join("/")}</dd></div>}
        {diagnostic.workforce?.rule && <div><dt>Regra atingida</dt><dd><code>{diagnostic.workforce.rule}</code></dd></div>}
        {diagnostic.workforce?.field && <div><dt>Campo para conferir</dt><dd><code>{diagnostic.workforce.field}</code></dd></div>}
        {diagnostic.workforce && <div><dt>Como resolver</dt><dd>{workforceConflictAction(diagnostic.workforce.reason)}</dd></div>}
        {clock && <>
          <div><dt>Matrícula</dt><dd>{clock.registration}</dd></div>
          <div><dt>Duração diária exigida</dt><dd>{clock.requiredMinutes.map(escalaDuration).join(" e ")}</dd></div>
          <div><dt>Duração dos horários cadastrados</dt><dd>{clock.availableMinutes.length ? clock.availableMinutes.map(escalaDuration).join(", ") : "Nenhuma referência cadastrada"}</dd></div>
          <div><dt>Como resolver</dt><dd>{clock.fixedWeekend
            ? "Confira a jornada da pessoa e o horário padrão. A sugestão só permite ajustar a entrada no perfil de fim de semana fixo."
            : "Confira se o horário atende à jornada, ao intervalo e ao fechamento da filial."}</dd></div>
        </>}
        {diagnostic.code && <div><dt>Referência do erro</dt><dd><code>{diagnostic.code}</code></dd></div>}
        {diagnostic.status && <div><dt>Resposta do servidor</dt><dd>HTTP {diagnostic.status}</dd></div>}
      </dl>
    </details>}
  </section>;
}
