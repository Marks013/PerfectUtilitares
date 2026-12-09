"use client";

import { useState } from "react";
import type { EscalaPeriodMode } from "@/lib/escalas/planning-calendar";
import { planningMonth } from "@/lib/escalas/planning-month";
import { useEscalaClientAccess } from "./access-context";
import { controlClass, Field, primaryClass } from "./controls";
import styles from "./escalas.module.css";
import { PlanningPeriodFields, selectedPlanningPeriod } from "./planning-period-fields";
import { errorMessage } from "./workspace-model";
import type { CreateMonth } from "./workspace-team-actions";

export function CreatePlan({ disabled, createMonth }: { disabled: boolean; createMonth: CreateMonth }) {
  const access = useEscalaClientAccess();
  const administrative = access?.channel === "ACCOUNT" && access.administrator && access.allBranches;
  const [code, setCode] = useState("");
  const [name, setName] = useState("");
  const [month, setMonth] = useState(planningMonth);
  const [periodMode, setPeriodMode] = useState<EscalaPeriodMode>("CALENDAR_MONTH");
  const [error, setError] = useState("");
  return <form className={styles.stackSmall} onSubmit={(event) => {
      event.preventDefault();
      setError("");
      try {
        if (!administrative) throw new Error("A configuração deste período precisa ser preparada pelo administrador.");
        if (!code.trim()) throw new Error("Informe o código da filial.");
        if (!selectedPlanningPeriod(month, periodMode)) throw new Error("Selecione um mês válido para este tipo de período.");
        createMonth(code.trim(), month, { periodMode, ...(name.trim() ? { branchName: name.trim() } : {}) });
      } catch (cause) { setError(errorMessage(cause)); }
    }}>
      <fieldset disabled={disabled} className={styles.stackSmall}>
        <div className={`${styles.formGrid} ${styles.formGridWide}`}>
          <Field label="Código da filial">{(id) => <input id={id} required maxLength={40} value={code} onChange={(event) => setCode(event.target.value)} className={controlClass} />}</Field>
          <Field label="Nome da filial (opcional)">{(id) => <input id={id} maxLength={120} value={name} onChange={(event) => setName(event.target.value)} className={controlClass} />}</Field>
          <PlanningPeriodFields month={month} mode={periodMode} monthLabel="Mês de referência" onMode={setPeriodMode} onMonth={setMonth} />
        </div>
        {error && <p role="alert" className={styles.errorText}>{error}</p>}
        <button type="submit" className={primaryClass}>Iniciar planejamento</button>
      </fieldset>
    </form>;
}
