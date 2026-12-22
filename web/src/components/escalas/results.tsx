"use client";

import { customExpiryReminder } from "@/lib/escalas/reference-notices";
import { memo, useMemo, useRef, useState } from "react";
import { buildEscalaDiagnostics, type EscalaDiagnosticNotice } from "@/lib/escalas/diagnostics";
import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import { LazyDetails } from "./lazy-details";
import { LeadershipSummary } from "./leadership-summary";
import { RestDistributionSummary, type RestDistributionSearch } from "./rest-distribution-summary";
import type { EscalaRecoveryContext } from "./recovery-navigation";
import styles from "./escalas.module.css";
import { sortEmployees } from "@/lib/escalas/order";
import type {
  EscalaAssignment,
  EscalaInput,
  EscalaSolveResult,
  EscalaValidation,
} from "@/lib/escalas/types";
import { buttonClass, panelClass, primaryClass } from "./controls";
import { inactiveViewPropsEqual, useActiveSnapshot } from "./view-activity";
import { addDate, displayDate } from "./workspace-model";
import { canDisplayEscalaAction, useEscalaClientAccess } from "./access-context";
import { groupValidationIssues, isReviewInformation, reviewNoticeText, type ReviewTarget, shouldShowReviewIssue } from "./validation-guidance";

function changesBetween(previous: EscalaAssignment[], next: EscalaAssignment[]) {
  const before = new Map(previous.map((item) => [`${item.employeeId}:${item.date}`, item]));
  const after = new Map(next.map((item) => [`${item.employeeId}:${item.date}`, item]));
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].flatMap((key) => {
    const old = before.get(key);
    const value = after.get(key);
    if (old?.kind === value?.kind && old?.shiftId === value?.shiftId && Boolean(old?.locked) === Boolean(value?.locked))
      return [];
    const assignment = value ?? old;
    return assignment
      ? [
          {
            employeeId: assignment.employeeId,
            date: assignment.date,
            before: old,
            after: value,
          },
        ]
      : [];
  });
}

function dayText(assignment: EscalaAssignment | undefined, input: EscalaInput) {
  if (!assignment) return "Pendente";
  if (assignment.kind === "DUTY") return "Trabalho sem horário fixo";
  return assignment.kind === "OFF"
    ? "Folga"
    : assignment.kind === "ABSENCE"
      ? "Ausência"
      : (input.shifts.find((shift) => shift.id === assignment.shiftId)?.name ?? "Trabalho");
}

function Changes({ input, assignments }: { input: EscalaInput; assignments: EscalaAssignment[] }) {
  const changes = changesBetween(input.assignments, assignments);
  const changedIds = new Set(changes.map((change) => change.employeeId));
  const employees = sortEmployees(input.employees).filter((employee) => changedIds.has(employee.id));
  return (
    <details className="space-y-3">
      <summary className="min-h-11 cursor-pointer py-2 font-semibold">
        Conferir todas as mudanças: {changes.length} dias de {employees.length} colaboradores
      </summary>
      <div className="max-h-96 space-y-4 overflow-y-auto pr-2">
        {employees.map((employee) => (
          <div key={employee.id} className="space-y-1 border-b border-[color:var(--app-border)] pb-3">
            <p className="text-sm font-semibold">
              {employee.sector} / {employee.role} · {employee.name} · {employee.registration}
            </p>
            <ul className="list-disc space-y-1 pl-5 text-xs">
              {changes
                .filter((change) => change.employeeId === employee.id)
                .sort((a, b) => a.date.localeCompare(b.date))
                .map((change) => (
                  <li key={change.date}>
                    {displayDate(change.date)}: {dayText(change.before, input)} para {dayText(change.after, input)}
                    {change.after?.locked ? " (bloqueado)" : ""}
                  </li>
                ))}
            </ul>
          </div>
        ))}
      </div>
    </details>
  );
}

type ResolveReview = (target: ReviewTarget, context?: EscalaRecoveryContext) => void;

function ReviewNotice({ notice, input, onResolve, canManageRules }: { notice: EscalaDiagnosticNotice; input: EscalaInput; onResolve?: ResolveReview; canManageRules: boolean }) {
  const guidance = groupValidationIssues([{ code: notice.code, severity: notice.severity, message: notice.message }])[0]?.guidance;
  const employees = sortEmployees(input.employees.filter((person) => notice.employeeIds.includes(person.id)));
  const context: EscalaRecoveryContext = { ...(employees.length === 1 ? { employeeId: employees[0].id } : {}), ...(notice.dates[0] ? { date: notice.dates[0] } : {}) };
  const simple = reviewNoticeText(notice.code);
  const title = simple?.title ?? (["Atenção", "Informação", "Impedimento"].includes(notice.label) ? guidance?.title : notice.label);
  const message = simple?.message ?? notice.message;
  if (notice.code === "ABSENCE_OCCUPIED" && context.date) context.date = addDate(context.date, -1);
  if (notice.code === "COVERAGE_DEFICIT") context.coverageView = "minima";
  const target = guidance?.target;
  const requiresRuleAccess = target === "rules" || target === "intervals";
  return <li className={styles.reviewNotice} data-severity={notice.severity}>
    <h4 className="font-semibold">{title || "Revisão da proposta"}</h4>
    <p>{message}</p>
    {notice.dates.length > 0 && <p className={styles.muted}><strong>Período afetado:</strong> {notice.dates.length === 1 ? displayDate(notice.dates[0]) : `${displayDate(notice.dates[0])} a ${displayDate(notice.dates.at(-1) ?? notice.dates[0])}`}{notice.dates.length > 1 ? ` · ${notice.dates.length} datas de referência` : ""}.</p>}
    {employees.length === 1 && <p><strong>{employees[0].registration} · {employees[0].name}</strong><span className="block">{employees[0].sector} / {employees[0].role}</span></p>}
    {guidance && guidance.instruction !== message && <p><strong>{notice.severity === "ERROR" ? "Como corrigir:" : "Orientação:"}</strong> {guidance.instruction}</p>}
    {(employees.length > 1 || notice.dates.length > 1) && <details><summary className={styles.disclosureTrigger}>Consultar pessoas e datas</summary>{notice.dates.length > 1 && <p className={styles.muted}>{notice.dates.map(displayDate).join(", ")}</p>}<ul className={styles.referenceList}>{employees.map((person) => <li key={person.id}><strong>{person.registration} · {person.name}</strong><span>{person.sector} / {person.role}</span>{onResolve && <button type="button" className={buttonClass} onClick={() => onResolve("team", { employeeId: person.id, ...(notice.dates[0] ? { date: notice.dates[0] } : {}) })}>Conferir colaborador<span className="sr-only"> {person.name}</span></button>}</li>)}</ul></details>}
    {simple && simple.message !== notice.message && <details><summary className={styles.disclosureTrigger}>Detalhes da conferência</summary><p className={styles.muted}>{notice.message}</p></details>}
    {onResolve && target && (requiresRuleAccess && !canManageRules
      ? <p className={styles.muted}>A administração da filial pode conferir esta configuração.</p>
      : <button type="button" className={buttonClass} onClick={() => onResolve(target, context)}>{guidance.action}</button>)}
  </li>;
}

function useActiveDiagnostics(input: EscalaInput, issues: EscalaValidation["issues"] | undefined, active: boolean) {
  const cache = useRef<{ input: EscalaInput; issues: EscalaValidation["issues"]; value: ReturnType<typeof buildEscalaDiagnostics> } | null>(null);
  return useMemo(() => {
    if (active && issues && (cache.current?.input !== input || cache.current.issues !== issues)) {
      cache.current = { input, issues, value: buildEscalaDiagnostics(input, issues.filter(shouldShowReviewIssue)) };
    }
    return cache.current?.value ?? null;
  }, [input, issues, active]);
}

type Optimization = NonNullable<EscalaSolveResult["optimization"]>;

const optimizationLabels: Partial<Record<Optimization["phases"][number]["objective"], string>> = {
  COVERAGE: "cobertura",
  MOVEMENT_COVERAGE: "cobertura nos horários de maior movimento",
  SUNDAY_COVERAGE: "cobertura aos domingos",
  SUNDAY_PEAK: "picos de desfalque aos domingos",
  CLOSING_COVERAGE: "cobertura no fechamento",
  SUNDAY_BALANCE: "distribuição dos domingos",
  SATURDAY_BALANCE: "distribuição dos sábados",
  WEEKEND_BALANCE: "distribuição dos fins de semana",
  REST_SPACING: "espaçamento das folgas",
  REST_DISTRIBUTION: "distribuição das folgas",
  REST_ROTATION: "rodízio de folgas",
  UNTIMED_ROTATION: "rodízio da equipe sem horário fixo",
  LEADERSHIP: "presença de liderança",
  PEOPLE_CHANGED: "redução de pessoas com mudanças na escala",
  STABILITY: "preservação da escala de referência",
  PREFERENCES: "preferências de folga",
  TIE_BREAK: "desempate",
  SECONDARY_POLISH: "ajustes finais",
};

function OptimizationSearchSummary({ optimization }: { optimization?: Optimization }) {
  if (!optimization) return null;

  const recorded = new Set<Optimization["phases"][number]["objective"]>();
  const skipped = new Set<string>();
  const inconclusive = new Set<string>();
  for (const phase of optimization.phases) {
    recorded.add(phase.objective);
    for (const member of phase.members ?? []) recorded.add(member.objective);

    let label = optimizationLabels[phase.objective];
    if (phase.objective === "COVERAGE" && phase.searchScope === "GLOBAL") label = "busca geral de cobertura";
    if (phase.objective === "COVERAGE" && phase.searchScope === "SELECTED_PEOPLE") label = "ajuste local de cobertura";
    if (!label) continue;
    if (phase.searchSkippedReason) skipped.add(label);
    else if (phase.status === "UNKNOWN") inconclusive.add(label);
  }
  for (const objective of optimization.unattemptedObjectives ?? []) {
    const label = optimizationLabels[objective];
    if (label && !recorded.has(objective)) skipped.add(label);
  }

  return <>
    {skipped.size > 0 && <p className={styles.muted}>Etapas sem início ({[...skipped].join(", ")}).</p>}
    {inconclusive.size > 0 && <p className={styles.muted}>Buscas iniciadas e sem conclusão ({[...inconclusive].join(", ")}).</p>}
  </>;
}

export const Proposals = memo(function Proposals({ input: nextInput, generated: nextGenerated, disabled, onGenerated, onDismiss, active = true }: {
  input: EscalaInput; generated: { result: { status: string; message: string; outcome?: EscalaSolveResult["outcome"]; optimization?: EscalaSolveResult["optimization"]; restQuality?: { search: RestDistributionSearch } }; proposalInput: EscalaInput; validation: EscalaValidation } | null;
  disabled: boolean; onGenerated: () => void; onDismiss: () => void; active?: boolean;
}) {
  const { input, generated } = useActiveSnapshot({ input: nextInput, generated: nextGenerated }, active);
  if (!generated) return null;
  const retained = generated.result.outcome?.kind === "REFERENCE_RETAINED";
  return <section className={`${panelClass} border-[color:var(--app-teal)]`} aria-labelledby="escala-proposals-title">
    <div className="flex flex-wrap items-start justify-between gap-3"><div><h2 id="escala-proposals-title" className="text-lg font-bold">{retained ? "Referência mantida" : "Proposta pronta para revisão"}</h2><p className="mt-1 text-sm text-[color:var(--app-muted)]">{retained ? "O cálculo não substituiu a referência verificada. A grade salva não foi alterada." : "A sugestão ainda não foi aplicada à grade atual nem aos arquivos. Os horários originais e os dias bloqueados foram preservados."}</p></div><span className="text-sm font-semibold">{generated.proposalInput.defaultWeeklyHours}h por semana</span></div>
    <p className="text-sm">{!retained && !isHoursReferenceOnly(generated.proposalInput) && (generated.result.status === "OPTIMAL" ? "Melhor solução comprovada para o modelo. " : "Solução viável encontrada. ")}{generated.result.message}</p>
    <OptimizationSearchSummary optimization={generated.result.optimization} />
    <LeadershipSummary counts={generated.result.optimization?.leadership} />
    <RestDistributionSummary input={generated.proposalInput} previousInput={input} search={generated.result.restQuality?.search} />
    <Changes input={input} assignments={generated.proposalInput.assignments} />
    <div className="flex flex-wrap gap-3"><button type="button" className={primaryClass} disabled={disabled || !generated.validation.valid} onClick={onGenerated}>Aplicar proposta à grade</button><button type="button" className={buttonClass} disabled={disabled} onClick={onDismiss}>Descartar sugestão</button></div>
  </section>;
}, inactiveViewPropsEqual);

/** One card per cause: per-person repeats of the same code collapse into a single disclosure. */
function groupNoticesByCode(notices: EscalaDiagnosticNotice[]) {
  const groups = new Map<string, EscalaDiagnosticNotice[]>();
  for (const notice of notices) {
    const key = notice.global ? JSON.stringify([notice.severity, notice.code, notice.message]) : `${notice.severity}:${notice.code}`;
    groups.set(key, [...(groups.get(key) ?? []), notice]);
  }
  return [...groups.values()];
}

export type ReviewSection = "errors" | "reviews";

export const ValidationResults = memo(function ValidationResults({ input: nextInput, validation: nextValidation, onResolve, section, onSectionChange, active = true }: { input: EscalaInput; validation: EscalaValidation | null; onResolve?: ResolveReview; section?: ReviewSection; onSectionChange?: (section: ReviewSection) => void; active?: boolean }) {
  const [selectedView, setView] = useState<ReviewSection>();
  const { input, validation } = useActiveSnapshot({ input: nextInput, validation: nextValidation }, active);
  const access = useEscalaClientAccess();
  const canManageRules = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const expiry = canManageRules && customExpiryReminder(input);
  const diagnostics = useActiveDiagnostics(input, validation?.issues, active);
  if (!validation) return <section className={panelClass}><h2 className={styles.sectionTitle}>Revisão do cenário</h2><p className="text-sm">A edição ainda não foi conferida. Aguarde o salvamento ou gere uma proposta para atualizar os resultados.</p></section>;
  if (!diagnostics) return null;
  const errors = diagnostics.notices.filter(notice => notice.severity === "ERROR");
  const reviews = diagnostics.notices.filter(notice => notice.severity === "PENDING" && !isReviewInformation(notice.code, notice.severity));
  const view = section ?? selectedView ?? (!errors.length && reviews.length ? "reviews" : "errors");
  const notices = view === "errors" ? errors : reviews;
  const menus = [{ id: "errors", label: "Erros", count: errors.length }, { id: "reviews", label: "Avisos", count: reviews.length }] as const;
  return <section className={panelClass} aria-labelledby="escala-validation-title">
    <div className={styles.header}><h2 id="escala-validation-title" className={styles.sectionTitle}>Pendências e orientações</h2><span className={styles.muted}>{errors.length} erro(s) · {reviews.length} pendência(s)</span></div>
    <p className="text-sm">{errors.length ? "Corrija os itens em Erros e confira a revisão novamente." : reviews.length ? "Confira as pendências desta revisão. A disponibilidade de publicação aparece em Publicação interna." : "Nenhum erro ou pendência encontrado nesta conferência."}</p>
    <details className={styles.disclosure}><summary className={styles.disclosureTrigger}>Distribuição das folgas</summary><RestDistributionSummary input={input} /></details>
    <fieldset className={styles.reviewTabs}><legend className="sr-only">Tipo de revisão</legend>{menus.map(menu => <button type="button" key={menu.id} className={buttonClass} aria-pressed={view === menu.id} aria-controls="escala-review-content" onClick={() => { setView(menu.id); onSectionChange?.(menu.id); }}>{menu.label} ({menu.count})</button>)}</fieldset>
    {expiry && <p className={styles.muted}>{expiry}</p>}
    <section id="escala-review-content" className={styles.reviewScroller} aria-label={`${menus.find(menu => menu.id === view)?.label ?? "Revisão"} da escala`}
      // biome-ignore lint/a11y/noNoninteractiveTabindex: Keyboard users must be able to scroll the review region.
      tabIndex={0}>
      <h3 className="font-semibold">{view === "errors" ? `Exige correção (${errors.length})` : `Pendências a conferir (${reviews.length})`}</h3>
      {!notices.length && <p className={styles.muted}>Nenhuma ocorrência nesta categoria.</p>}
      <ul className={styles.coverageGapList}>{groupNoticesByCode(notices).map(group => group.length === 1
        ? <ReviewNotice key={JSON.stringify([group[0].code, group[0].message, group[0].employeeIds])} notice={group[0]} input={input} onResolve={onResolve} canManageRules={canManageRules} />
        : <li key={group[0].severity + group[0].code} className={styles.reviewNotice} data-severity={group[0].severity}>
          <h4 className="font-semibold">{reviewNoticeText(group[0].code)?.title ?? group[0].label}</h4>
          {group.every(notice => notice.message === group[0].message) && <p>{reviewNoticeText(group[0].code)?.message ?? group[0].message}</p>}
          <p className={styles.muted}>{group.length} ocorrências, {new Set(group.flatMap(notice => notice.employeeIds)).size} pessoa(s).</p>
          <LazyDetails summary={`Ver as ${group.length} ocorrências`}>{() =>
            <ul className={styles.coverageGapList}>{group.map(notice => <ReviewNotice key={JSON.stringify([notice.code, notice.message, notice.employeeIds])} notice={notice} input={input} onResolve={onResolve} canManageRules={canManageRules} />)}</ul>
          }</LazyDetails>
        </li>)}</ul>
    </section>
  </section>;
}, inactiveViewPropsEqual);

export { Publication } from "./publication";
