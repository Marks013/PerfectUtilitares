"use client";

import { customExpiryReminder } from "@/lib/escalas/reference-notices";
import { memo, useMemo, useRef, useState } from "react";
import { buildEscalaDiagnostics } from "@/lib/escalas/diagnostics";
import { isHoursReferenceOnly } from "@/lib/escalas/hours-reference";
import { LeadershipSummary } from "../team/leadership-summary";
import { RestDistributionSummary, type RestDistributionSearch } from "../roster/rest-distribution-summary";
import { buildReviewRows } from "./review-model";
import { ReviewList, type ResolveReview } from "./review-list";
import reviewStyles from "./review.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { sortEmployees } from "@/lib/escalas/order";
import type { EscalaAssignment, EscalaInput, EscalaSolveResult, EscalaValidation } from "@/lib/escalas/types";
import { buttonClass, panelClass, primaryClass } from "../controls";
import { inactiveViewPropsEqual, useActiveSnapshot } from "../shared/view-activity";
import { displayDate } from "../workspace/workspace-model";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { isReviewInformation, shouldShowReviewIssue } from "./validation-guidance";

function changesBetween(previous: EscalaAssignment[], next: EscalaAssignment[]) {
  const before = new Map(previous.map(item => [`${item.employeeId}:${item.date}`, item]));
  const after = new Map(next.map(item => [`${item.employeeId}:${item.date}`, item]));
  const keys = new Set([...before.keys(), ...after.keys()]);
  return [...keys].flatMap(key => {
    const old = before.get(key);
    const value = after.get(key);
    if (old?.kind === value?.kind && old?.shiftId === value?.shiftId && Boolean(old?.locked) === Boolean(value?.locked)) return [];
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
      : (input.shifts.find(shift => shift.id === assignment.shiftId)?.name ?? "Trabalho");
}

function Changes({ input, assignments }: { input: EscalaInput; assignments: EscalaAssignment[] }) {
  const changes = changesBetween(input.assignments, assignments);
  const changedIds = new Set(changes.map(change => change.employeeId));
  const employees = sortEmployees(input.employees).filter(employee => changedIds.has(employee.id));
  return (
    <details className="space-y-3">
      <summary className="min-h-11 cursor-pointer py-2 font-semibold">
        Conferir todas as mudanças: {changes.length} dias de {employees.length} colaboradores
      </summary>
      <div className="max-h-96 space-y-4 overflow-y-auto pr-2">
        {employees.map(employee => (
          <div key={employee.id} className="space-y-1 border-b border-app-border pb-3">
            <p className="text-sm font-semibold">
              {employee.sector} / {employee.role} · {employee.name} · {employee.registration}
            </p>
            <ul className="list-disc space-y-1 pl-5 text-xs">
              {changes
                .filter(change => change.employeeId === employee.id)
                .sort((a, b) => a.date.localeCompare(b.date))
                .map(change => (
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

  return (
    <>
      {skipped.size > 0 && <p className={textStyles.muted}>Etapas sem início ({[...skipped].join(", ")}).</p>}
      {inconclusive.size > 0 && <p className={textStyles.muted}>Buscas iniciadas e sem conclusão ({[...inconclusive].join(", ")}).</p>}
    </>
  );
}

export const Proposals = memo(function Proposals({
  input: nextInput,
  generated: nextGenerated,
  disabled,
  onGenerated,
  onDismiss,
  active = true,
}: {
  input: EscalaInput;
  generated: {
    result: {
      status: string;
      message: string;
      outcome?: EscalaSolveResult["outcome"];
      optimization?: EscalaSolveResult["optimization"];
      restQuality?: { search: RestDistributionSearch };
    };
    proposalInput: EscalaInput;
    validation: EscalaValidation;
  } | null;
  disabled: boolean;
  onGenerated: () => void;
  onDismiss: () => void;
  active?: boolean;
}) {
  const { input, generated } = useActiveSnapshot({ input: nextInput, generated: nextGenerated }, active);
  if (!generated) return null;
  const retained = generated.result.outcome?.kind === "REFERENCE_RETAINED";
  return (
    <section className={`${panelClass} border-app-teal`} aria-labelledby="escala-proposals-title">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 id="escala-proposals-title" className="text-lg font-bold">
            {retained ? "Referência mantida" : "Proposta pronta para revisão"}
          </h2>
          <p className="mt-1 text-sm text-app-muted">
            {retained
              ? "O cálculo não substituiu a referência verificada. A grade salva não foi alterada."
              : "A sugestão ainda não foi aplicada à grade atual nem aos arquivos. Os horários originais e os dias bloqueados foram preservados."}
          </p>
        </div>
        <span className="text-sm font-semibold">{generated.proposalInput.defaultWeeklyHours}h por semana</span>
      </div>
      <p className="text-sm">
        {!retained &&
          !isHoursReferenceOnly(generated.proposalInput) &&
          (generated.result.status === "OPTIMAL" ? "Melhor solução comprovada para o modelo. " : "Solução viável encontrada. ")}
        {generated.result.message}
      </p>
      <OptimizationSearchSummary optimization={generated.result.optimization} />
      <LeadershipSummary counts={generated.result.optimization?.leadership} />
      <RestDistributionSummary input={generated.proposalInput} previousInput={input} search={generated.result.restQuality?.search} />
      <Changes input={input} assignments={generated.proposalInput.assignments} />
      <div className="flex flex-wrap gap-3">
        <button type="button" className={primaryClass} disabled={disabled || !generated.validation.valid} onClick={onGenerated}>
          Aplicar proposta à grade
        </button>
        <button type="button" className={buttonClass} disabled={disabled} onClick={onDismiss}>
          Descartar sugestão
        </button>
      </div>
    </section>
  );
}, inactiveViewPropsEqual);

export type ReviewSection = "errors" | "reviews";

export const ValidationResults = memo(function ValidationResults({
  input: nextInput,
  validation: nextValidation,
  onResolve,
  onOpenRoster,
  section,
  onSectionChange,
  active = true,
}: {
  input: EscalaInput;
  validation: EscalaValidation | null;
  onResolve?: ResolveReview;
  onOpenRoster?: ResolveReview;
  section?: ReviewSection;
  onSectionChange?: (section: ReviewSection) => void;
  active?: boolean;
}) {
  const [selectedView, setView] = useState<ReviewSection>();
  const { input, validation } = useActiveSnapshot({ input: nextInput, validation: nextValidation }, active);
  const access = useEscalaClientAccess();
  const canManageRules = canDisplayEscalaAction(access, "settings.manage", input.branchCode);
  const expiry = canManageRules && customExpiryReminder(input);
  const diagnostics = useActiveDiagnostics(input, validation?.issues, active);
  const errors = useMemo(() => diagnostics?.notices.filter(notice => notice.severity === "ERROR") ?? [], [diagnostics]);
  const reviews = useMemo(
    () => diagnostics?.notices.filter(notice => notice.severity === "PENDING" && !isReviewInformation(notice.code, notice.severity)) ?? [],
    [diagnostics],
  );
  const view = section ?? selectedView ?? (!errors.length && reviews.length ? "reviews" : "errors");
  const rows = useMemo(() => buildReviewRows(input, view === "errors" ? errors : reviews), [input, view, errors, reviews]);
  if (!validation)
    return (
      <section className={panelClass}>
        <h2 className={textStyles.sectionTitle}>Revisão do cenário</h2>
        <p className="text-sm">A edição ainda não foi conferida. Aguarde o salvamento ou gere uma proposta para atualizar os resultados.</p>
      </section>
    );
  if (!diagnostics) return null;
  const menus = [
    { id: "errors", label: "Erros", count: errors.length },
    { id: "reviews", label: "Avisos", count: reviews.length },
  ] as const;
  return (
    <section className={panelClass} aria-labelledby="escala-validation-title">
      <div className={layoutStyles.header}>
        <h2 id="escala-validation-title" className={textStyles.sectionTitle}>
          Pendências e orientações
        </h2>
        <span className={textStyles.muted}>
          {errors.length} erro(s) · {reviews.length} aviso(s)
        </span>
      </div>
      <p className="text-sm">
        {errors.length
          ? "Corrija os itens em Erros e confira a revisão novamente."
          : reviews.length
            ? "Confira os avisos desta revisão. A publicação fica em Aprovação interna, logo abaixo."
            : "Nenhum erro ou aviso encontrado nesta conferência."}
      </p>
      <fieldset className={reviewStyles.reviewTabs}>
        <legend className="sr-only">Tipo de revisão</legend>
        {menus.map(menu => (
          <button
            type="button"
            key={menu.id}
            className={buttonClass}
            aria-pressed={view === menu.id}
            aria-controls="escala-review-content"
            onClick={() => {
              setView(menu.id);
              onSectionChange?.(menu.id);
            }}
          >
            {menu.label} ({menu.count})
          </button>
        ))}
      </fieldset>
      {expiry && <p className={textStyles.muted}>{expiry}</p>}
      <section id="escala-review-content" aria-label={`${menus.find(menu => menu.id === view)?.label ?? "Revisão"} da escala`}>
        <ReviewList
          key={view}
          rows={rows}
          severity={view === "errors" ? "ERROR" : "PENDING"}
          onResolve={onResolve}
          onOpenRoster={onOpenRoster}
          canManageRules={canManageRules}
        />
      </section>
    </section>
  );
}, inactiveViewPropsEqual);

export { Publication } from "./publication";
