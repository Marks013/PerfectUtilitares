"use client";

import { useState } from "react";
import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { visibleDates } from "@/lib/escalas/dates";
import { compareBranches } from "@/lib/escalas/order";
import { planningCompetence, planningWeekLabel } from "@/lib/escalas/planning-calendar";
import { canDisplayEscalaAction, useEscalaClientAccess } from "../access-context";
import { controlClass, Field } from "../controls";
import periodStyles from "./planning-period.module.css";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import filtersStyles from "./planning-controls.module.css";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";
import { Button } from "@/components/ui/button";

const MONTHS = ["Janeiro", "Fevereiro", "Março", "Abril", "Maio", "Junho", "Julho", "Agosto", "Setembro", "Outubro", "Novembro", "Dezembro"];
const displayDate = (value: string) => value.split("-").reverse().join("/");
const weekLabel = (plan: WorkspaceSummary) => planningWeekLabel(plan.input);
function periodKind(plan: WorkspaceSummary): string {
  if (plan.input.periodMode === "PAYROLL_21_20") return "Fechamento de folha (21 a 20)";
  return planningCompetence(plan.input) ? "Mês civil" : "Período personalizado";
}

/** Reuse the same legacy-month interpretation as the roster; never change a saved period. */
export function planPeriod(plan: WorkspaceSummary) {
  const dates = visibleDates(plan.input),
    start = dates[0] ?? plan.input.startDate,
    end = dates.at(-1) ?? plan.input.endDate;
  const competence = planningCompetence(plan.input);
  const month = competence ?? start.slice(0, 7);
  const monthLabel = `${MONTHS[Number(month.slice(5)) - 1]} de ${month.slice(0, 4)}`;
  const datesLabel = `${displayDate(start)} a ${displayDate(end)}`;
  const label = plan.input.periodMode === "PAYROLL_21_20" ? `${monthLabel} · ${periodKind(plan)} · ${datesLabel}` : competence ? monthLabel : datesLabel;
  return { branch: canonicalBranchCode(plan.input.branchCode), year: month.slice(0, 4), month: month.slice(5, 7), key: month, label };
}

type PlanFilters = { branch?: string; year?: string; month?: string; planId?: string };

export function planSelection(plans: readonly WorkspaceSummary[], selectedId?: string, fixedBranch?: string, filters: PlanFilters = {}) {
  const active = plans.find(plan => plan.id === selectedId),
    period = active && planPeriod(active);
  const branches = new Map<string, { branchCode: string; branchName: string }>();
  for (const plan of [...plans].sort((a, b) => compareBranches(a.input, b.input))) {
    const code = canonicalBranchCode(plan.input.branchCode);
    if (!branches.has(code)) branches.set(code, { branchCode: code, branchName: plan.input.branchName });
  }
  const requestedBranch = filters.branch ?? period?.branch;
  const branch = fixedBranch ?? (requestedBranch && branches.has(requestedBranch) ? requestedBranch : undefined);
  const branchPlans = branch
    ? plans
        .filter(plan => canonicalBranchCode(plan.input.branchCode) === branch)
        .map(plan => ({ plan, period: plan === active && period ? period : planPeriod(plan) }))
    : [];
  const years = [...new Set(branchPlans.map(entry => entry.period.year))].sort().reverse();
  const requestedYear = filters.year ?? (branch === period?.branch ? period?.year : undefined);
  const year = years.find(value => value === requestedYear);
  const yearPlans = branchPlans.filter(entry => entry.period.year === year);
  const months = [...new Set(yearPlans.map(entry => entry.period.month))].sort();
  const requestedMonth = filters.month ?? (branch === period?.branch && year === period?.year ? period?.month : undefined);
  const month = months.find(value => value === requestedMonth);
  const matching = month
    ? yearPlans
        .filter(entry => entry.period.month === month)
        .map(entry => entry.plan)
        .sort((a, b) => b.updatedAt.localeCompare(a.updatedAt) || b.revision - a.revision || a.id.localeCompare(b.id))
    : [];
  const chosen = matching.length === 1 ? matching[0] : matching.find(plan => plan.id === (filters.planId ?? selectedId));
  return { active, period, branches: [...branches.values()].sort(compareBranches), branch, years, year, months, month, matching, chosen };
}

export function PlanSelector({
  plans,
  selectedId,
  disabled,
  onSelect,
  showSummary = true,
}: {
  plans: readonly WorkspaceSummary[];
  selectedId?: string;
  disabled: boolean;
  onSelect: (id: string) => void;
  showSummary?: boolean;
}) {
  const access = useEscalaClientAccess();
  const [selection, setSelection] = useState<{ filters: PlanFilters; workspaceId?: string; fixedBranch?: string }>();
  const unrestricted = access?.channel === "ACCOUNT" && access.administrator && access.allBranches;
  const readableGrants = unrestricted ? [] : (access?.branches.filter(grant => canDisplayEscalaAction(access, "workspace.read", grant.code)) ?? []);
  const fixedGrant = readableGrants.length === 1 ? readableGrants[0] : undefined;
  const fixedBranch = fixedGrant && canonicalBranchCode(fixedGrant.code);
  const allowedPlans = plans.filter(plan => canDisplayEscalaAction(access, "workspace.read", plan.input.branchCode));
  const filters = selection && selection.workspaceId === selectedId && selection.fixedBranch === fixedBranch ? selection.filters : {};
  const { active, period, branches, branch, years, year, month, months, matching, chosen } = planSelection(allowedPlans, selectedId, fixedBranch, filters);
  const canOpen = !disabled && Boolean(chosen && chosen.id !== selectedId);
  const includesPayroll = matching.some(plan => plan.input.periodMode === "PAYROLL_21_20");
  const changeFilters = (next: PlanFilters) => {
    setSelection({ filters: next, workspaceId: selectedId, fixedBranch });
  };
  const fixedName = fixedGrant?.label.trim();
  const fixedCodeLabel = fixedBranch && `Filial ${fixedBranch}`;
  const branchIdentity = fixedGrant && (
    <div className={formStyles.field}>
      <span className={formStyles.fieldLabel}>Filial</span>
      <p className={periodStyles.branchIdentity}>{fixedName && fixedName !== fixedCodeLabel ? `${fixedCodeLabel} · ${fixedName}` : fixedCodeLabel}</p>
    </div>
  );

  if (!allowedPlans.length)
    return (
      <div className={layoutStyles.stackSmall}>
        {branchIdentity}
        <p role="status" className={textStyles.muted}>
          {disabled
            ? "Carregando planejamentos…"
            : !access
              ? "Não foi possível confirmar o acesso às filiais."
              : fixedBranch
                ? "Nenhum planejamento disponível nesta filial."
                : "Nenhum planejamento disponível para este acesso."}
        </p>
        {!disabled && access && !unrestricted && (
          <p className={textStyles.muted}>Se o período já existe, peça ao administrador para conferir a configuração vinculada ao planejamento.</p>
        )}
      </div>
    );

  return (
    <div className={filtersStyles.planSelector}>
      <form
        onSubmit={event => {
          event.preventDefault();
          if (canOpen && chosen) onSelect(chosen.id);
        }}
      >
        <fieldset disabled={disabled} className={filtersStyles.planFields} data-multiple-versions={matching.length > 1}>
          <legend className="sr-only">Selecionar planejamento por filial, ano e mês</legend>
          <div className={filtersStyles.periodBranch}>
            {branchIdentity ?? (
              <Field label="Filial">
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    value={branch ?? ""}
                    onChange={event => changeFilters({ branch: event.target.value, year: "", month: "", planId: "" })}
                  >
                    <option value="" disabled>
                      Selecione a filial
                    </option>
                    {branches.map(option => (
                      <option key={option.branchCode} value={option.branchCode}>
                        Filial {option.branchCode} · {option.branchName}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            )}
          </div>
          <Field label="Ano">
            {id => (
              <select
                id={id}
                className={controlClass}
                disabled={!years.length}
                value={year ?? ""}
                onChange={event => changeFilters({ ...filters, year: event.target.value, month: "", planId: "" })}
              >
                {!year && (
                  <option value="" disabled>
                    {branch ? "Selecione o ano" : "Selecione a filial primeiro"}
                  </option>
                )}
                {years.map(option => (
                  <option key={option} value={option}>
                    {option}
                  </option>
                ))}
              </select>
            )}
          </Field>
          <Field label="Mês">
            {id => (
              <select
                id={id}
                className={controlClass}
                disabled={!months.length}
                value={month ?? ""}
                onChange={event => changeFilters({ ...filters, month: event.target.value, planId: "" })}
              >
                {!month && (
                  <option value="" disabled>
                    {year ? "Selecione o mês" : branch ? "Selecione o ano primeiro" : "Selecione a filial primeiro"}
                  </option>
                )}
                {months.map(option => (
                  <option key={option} value={option}>
                    {MONTHS[Number(option) - 1]}
                  </option>
                ))}
              </select>
            )}
          </Field>
          {matching.length > 1 && (
            <div className={filtersStyles.planVersion}>
              <Field label="Planejamento">
                {id => (
                  <select
                    id={id}
                    className={controlClass}
                    value={chosen?.id ?? ""}
                    onChange={event => changeFilters({ ...filters, planId: event.target.value })}
                  >
                    <option value="" disabled>
                      Selecione a versão
                    </option>
                    {matching.map(plan => (
                      <option key={plan.id} value={plan.id}>
                        {includesPayroll && `${periodKind(plan)} · `}
                        {displayDate(plan.input.startDate)} a {displayDate(plan.input.endDate)} · {weekLabel(plan)} ·{" "}
                        {plan.status === "PUBLISHED" ? "Publicada" : "Rascunho"} · revisão {plan.revision}
                      </option>
                    ))}
                  </select>
                )}
              </Field>
            </div>
          )}
          <Button type="submit" variant="primary" className={filtersStyles.planAction} disabled={!canOpen} data-opened-plan={active?.id}>
            Abrir planejamento
          </Button>
        </fieldset>
      </form>
      {chosen && chosen.id !== selectedId && (
        <p className={textStyles.muted}>
          <strong>{periodKind(chosen)}</strong> · {displayDate(chosen.input.startDate)} a {displayDate(chosen.input.endDate)} ·{" "}
          {chosen.status === "PUBLISHED" ? "Publicada" : "Rascunho"} · revisão {chosen.revision}
        </p>
      )}
      {showSummary && active && period && (
        <p className={textStyles.muted}>
          <strong>Planejamento aberto:</strong> Filial {period.branch} · {period.label} · {weekLabel(active)} ·{" "}
          {active.status === "PUBLISHED" ? "Publicada" : "Rascunho"}
        </p>
      )}
    </div>
  );
}
