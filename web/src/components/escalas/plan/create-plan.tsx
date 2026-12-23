"use client";

import { useForm, useWatch } from "react-hook-form";
import type { EscalaPeriodMode } from "@/lib/escalas/planning-calendar";
import { useEscalaClientAccess } from "../access-context";
import { controlClass, Field, primaryClass } from "../controls";
import { createPlanDefaults } from "./create-plan-defaults";
import styles from "../escalas.module.css";
import { PlanningPeriodFields, selectedPlanningPeriod } from "./planning-period-fields";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";
import { errorMessage } from "../workspace/workspace-model";
import type { CreateMonth } from "../workspace/workspace-team-actions";

type PlanForm = { code: string; name: string | null; month: string | null; periodMode: EscalaPeriodMode };

export function CreatePlan({
  disabled,
  createMonth,
  plans = [],
  openId,
}: {
  disabled: boolean;
  createMonth: CreateMonth;
  plans?: readonly WorkspaceSummary[];
  openId?: string;
}) {
  const access = useEscalaClientAccess();
  const administrative = access?.channel === "ACCOUNT" && access.administrator && access.allBranches;
  // Nome e mês ficam nulos até a pessoa escolher; até lá acompanham o código digitado.
  const {
    control,
    setValue,
    handleSubmit,
    setError,
    formState: { errors },
  } = useForm<PlanForm>({
    defaultValues: { code: "", name: null, month: null, periodMode: "CALENDAR_MONTH" },
  });
  const [code, typedName, chosenMonth, periodMode] = useWatch({ control, name: ["code", "name", "month", "periodMode"] });
  const defaults = createPlanDefaults(plans, code, openId);
  const name = typedName ?? defaults.name,
    month = chosenMonth ?? defaults.month;
  const period = selectedPlanningPeriod(month, periodMode);
  function create() {
    try {
      if (!administrative) throw new Error("A configuração deste período precisa ser preparada pelo administrador.");
      if (!code.trim()) throw new Error("Informe o código da filial.");
      if (!period) throw new Error("Selecione um mês válido para este tipo de período.");
      createMonth(code.trim(), month, { periodMode, ...(name.trim() ? { branchName: name.trim() } : {}) });
    } catch (cause) {
      setError("root", { message: errorMessage(cause) });
    }
  }
  return (
    <form className={styles.stackSmall} onSubmit={handleSubmit(create)}>
      <fieldset disabled={disabled} className={styles.stackSmall}>
        <div className={styles.formGrid}>
          <Field label="Código da filial">
            {id => (
              <input
                id={id}
                required
                maxLength={40}
                value={code}
                onChange={event => {
                  setValue("code", event.target.value);
                  setValue("name", null);
                }}
                className={controlClass}
              />
            )}
          </Field>
          <Field label="Nome da filial (opcional)">
            {id => <input id={id} maxLength={120} value={name} onChange={event => setValue("name", event.target.value)} className={controlClass} />}
          </Field>
          <PlanningPeriodFields month={month} mode={periodMode} onMode={mode => setValue("periodMode", mode)} onMonth={value => setValue("month", value)} />
        </div>
        {errors.root && (
          <p role="alert" className={styles.errorText}>
            {errors.root.message}
          </p>
        )}
        <button type="submit" className={primaryClass} disabled={!period}>
          Iniciar planejamento
        </button>
      </fieldset>
    </form>
  );
}
