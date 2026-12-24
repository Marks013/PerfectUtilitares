"use client";

import { useForm, useWatch } from "react-hook-form";
import type { EscalaClockOrigin } from "@/lib/escalas/access/access-contracts";
import type { EscalaPeriodMode } from "@/lib/escalas/calendar/planning-calendar";
import { useEscalaClientAccess } from "../access-context";
import { controlClass, Field } from "../controls";
import { createPlanDefaults } from "./create-plan-defaults";
import layoutStyles from "../styles/layout.module.css";
import textStyles from "../styles/text.module.css";
import { ClockOriginField, PlanningPeriodFields, selectedPlanningPeriod } from "./planning-period-fields";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";
import { errorMessage } from "../workspace/workspace-model";
import type { CreateMonth } from "../workspace/workspace-team-actions";
import { Button } from "@/components/ui/button";

type PlanForm = { code: string; name: string | null; month: string | null; periodMode: EscalaPeriodMode; clockOrigin: EscalaClockOrigin };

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
    defaultValues: { code: "", name: null, month: null, periodMode: "CALENDAR_MONTH", clockOrigin: "BASE" },
  });
  const [code, typedName, chosenMonth, periodMode, clockOrigin] = useWatch({ control, name: ["code", "name", "month", "periodMode", "clockOrigin"] });
  const defaults = createPlanDefaults(plans, code, openId);
  const name = typedName ?? defaults.name,
    month = chosenMonth ?? defaults.month;
  const period = selectedPlanningPeriod(month, periodMode);
  function create() {
    try {
      if (!administrative) throw new Error("A configuração deste período precisa ser preparada pelo administrador.");
      if (!code.trim()) throw new Error("Informe o código da filial.");
      if (!period) throw new Error("Selecione um mês válido para este tipo de período.");
      createMonth(code.trim(), month, {
        periodMode,
        ...(name.trim() ? { branchName: name.trim() } : {}),
        ...(clockOrigin === "PREVIOUS" ? { clockOrigin } : {}),
      });
    } catch (cause) {
      setError("root", { message: errorMessage(cause) });
    }
  }
  return (
    <form className={layoutStyles.stackSmall} onSubmit={handleSubmit(create)}>
      <fieldset disabled={disabled} className={layoutStyles.stackSmall}>
        <div className={layoutStyles.formGrid}>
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
          <ClockOriginField value={clockOrigin} onChange={value => setValue("clockOrigin", value)} />
        </div>
        {errors.root && (
          <p role="alert" className={textStyles.errorText}>
            {errors.root.message}
          </p>
        )}
        <Button type="submit" variant="primary" disabled={!period}>
          Iniciar planejamento
        </Button>
      </fieldset>
    </form>
  );
}
