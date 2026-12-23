"use client";

import { useState } from "react";
import type { EscalaClockOrigin } from "@/lib/escalas/access/access-contracts";
import type { EscalaPeriodMode } from "@/lib/escalas/planning-calendar";
import { useEscalaClientAccess } from "./access-context";
import { controlClass, Field, primaryClass } from "./controls";
import { createPlanDefaults } from "./create-plan-defaults";
import styles from "./escalas.module.css";
import { ClockOriginField, PlanningPeriodFields, selectedPlanningPeriod } from "./planning-period-fields";
import type { WorkspaceSummary } from "./use-escalas-workspace";
import { errorMessage } from "./workspace-model";
import type { CreateMonth } from "./workspace-team-actions";

export function CreatePlan({ disabled, createMonth, plans = [], openId }: {
  disabled: boolean; createMonth: CreateMonth; plans?: readonly WorkspaceSummary[]; openId?: string;
}) {
  const access = useEscalaClientAccess();
  const administrative = access?.channel === "ACCOUNT" && access.administrator && access.allBranches;
  const [code, setCode] = useState("");
  const [typedName, setName] = useState<string>();
  const [chosenMonth, setMonth] = useState<string>();
  const [periodMode, setPeriodMode] = useState<EscalaPeriodMode>("CALENDAR_MONTH");
  const [clockOrigin, setClockOrigin] = useState<EscalaClockOrigin>("BASE");
  const [error, setError] = useState("");
  const defaults = createPlanDefaults(plans, code, openId);
  const name = typedName ?? defaults.name, month = chosenMonth ?? defaults.month;
  const period = selectedPlanningPeriod(month, periodMode);
  return <form className={styles.stackSmall} onSubmit={(event) => {
      event.preventDefault();
      setError("");
      try {
        if (!administrative) throw new Error("A configuração deste período precisa ser preparada pelo administrador.");
        if (!code.trim()) throw new Error("Informe o código da filial.");
        if (!period) throw new Error("Selecione um mês válido para este tipo de período.");
        createMonth(code.trim(), month, { periodMode, ...(name.trim() ? { branchName: name.trim() } : {}), ...(clockOrigin === "PREVIOUS" ? { clockOrigin } : {}) });
      } catch (cause) { setError(errorMessage(cause)); }
    }}>
      <fieldset disabled={disabled} className={styles.stackSmall}>
        <div className={styles.formGrid}>
          <Field label="Código da filial">{(id) => <input id={id} required maxLength={40} value={code} onChange={(event) => { setCode(event.target.value); setName(undefined); }} className={controlClass} />}</Field>
          <Field label="Nome da filial (opcional)">{(id) => <input id={id} maxLength={120} value={name} onChange={(event) => setName(event.target.value)} className={controlClass} />}</Field>
          <PlanningPeriodFields month={month} mode={periodMode} onMode={setPeriodMode} onMonth={setMonth} />
          <ClockOriginField value={clockOrigin} onChange={setClockOrigin} />
        </div>
        {error && <p role="alert" className={styles.errorText}>{error}</p>}
        <button type="submit" className={primaryClass} disabled={!period}>Iniciar planejamento</button>
      </fieldset>
    </form>;
}
