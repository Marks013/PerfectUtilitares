"use client";

import { useId } from "react";
import { fixedRestSlots, withFixedRestSlots } from "@/lib/escalas/rest/fixed-rest";
import { branchClosesOnSunday, usesFixedWeekendProfile } from "@/lib/escalas/rest/rest-configuration";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { Check, controlClass, Field } from "../controls";
import formStyles from "@/components/ui/field.module.css";
import textStyles from "../styles/text.module.css";
import { WEEKDAYS } from "../workspace/workspace-model";

const SLOTS = [
  { label: "Primeira folga", index: 0 },
  { label: "Segunda folga", index: 1 },
] as const;
const DAYS = ["Segunda-feira", "Terça-feira", "Quarta-feira", "Quinta-feira", "Sexta-feira", "Sábado", "Domingo"];

export function PreferredRestDays({ values, change, label }: { values: number[]; change: (days: number[]) => void; label: string }) {
  const hint = useId();
  return (
    <fieldset className="min-w-0" aria-describedby={hint}>
      <legend className="text-sm font-semibold">{label}</legend>
      <p id={hint} className={formStyles.fieldHint}>
        Marque os dias preferidos para as próximas escalas. Para mudar uma folga já marcada, abra a grade.
      </p>
      <div className="flex flex-wrap gap-x-4">
        {WEEKDAYS.map((day, index) => (
          <Check
            key={day}
            label={day}
            checked={values.includes(index)}
            onChange={checked => change(checked ? [...values, index].sort() : values.filter(value => value !== index))}
          />
        ))}
      </div>
    </fieldset>
  );
}

/** Personal controls apply only when the branch lets each person choose their weekly rest. */
export function FixedRestFields({ employee, input, onChange }: { employee: EscalaEmployee; input: EscalaInput; onChange: (person: EscalaEmployee) => void }) {
  const id = useId();
  if (usesFixedWeekendProfile(input))
    return (
      <div className="space-y-1 col-span-full">
        <p className="text-sm font-semibold">Folgas fixas aos sábados e domingos</p>
        <p className={textStyles.muted}>Esta regra é definida para toda a filial.</p>
      </div>
    );
  const slots = fixedRestSlots(employee);
  if (input.generationMode === "HOURS_ONLY")
    return (
      <div className="space-y-1 col-span-full">
        <p className="text-sm font-semibold">Folgas semanais registradas</p>
        <p className={textStyles.muted}>Este planejamento ajusta apenas os horários e mantém as folgas da grade.</p>
        <ul className="space-y-1 text-sm">
          {SLOTS.map(({ label, index }) => {
            const slot = slots[index];
            return (
              <li key={label}>
                {label}: {slot.enabled && slot.weekday !== null ? DAYS[slot.weekday] : "no rodízio"}
              </li>
            );
          })}
        </ul>
      </div>
    );
  const sundayClosed = branchClosesOnSunday(input);
  return (
    <fieldset className="space-y-3 col-span-full" aria-describedby={`${id}-help`}>
      <legend className="text-sm font-semibold">Folgas semanais deste colaborador</legend>
      <p id={`${id}-help`} className="text-sm text-app-muted">
        Escolha um dia fixo ou deixe a folga no rodízio.
      </p>
      {sundayClosed && <p className="text-sm">A filial 02 fecha aos domingos. O domingo já conta como uma das duas folgas da semana.</p>}
      <div className="grid gap-4 sm:grid-cols-2">
        {SLOTS.map(({ label, index }) => {
          const slot = slots[index];
          const other = slots[1 - index];
          const duplicate = other.enabled && other.weekday === slot.weekday;
          const choice = slot.enabled ? String(slot.weekday) : slot.weekday === null ? "" : "variable";
          function blocksChoice(weekday: number) {
            if (slot.enabled && slot.weekday === weekday) return false;
            if (!other.enabled) return false;
            return other.weekday === weekday || (sundayClosed && weekday !== 6 && other.weekday !== 6);
          }
          return (
            <Field key={label} label={label} hint={duplicate ? "Este dia já foi fixado na outra folga. Selecione um dia diferente." : undefined}>
              {(fieldId, accessibility) => (
                <select
                  id={fieldId}
                  {...accessibility}
                  className={controlClass}
                  value={choice}
                  onChange={event => {
                    const next = fixedRestSlots(employee);
                    const selected = event.target.value;
                    if (selected === choice || (selected !== "" && selected !== "variable" && blocksChoice(Number(selected)))) return;
                    next[index] =
                      selected === ""
                        ? { weekday: null, enabled: false }
                        : selected === "variable"
                          ? { weekday: slot.weekday, enabled: false }
                          : { weekday: Number(selected), enabled: true };
                    onChange(withFixedRestSlots(employee, next));
                  }}
                >
                  <option value="">{slot.weekday === null ? "No rodízio" : "No rodízio, apagar dia guardado"}</option>
                  {slot.weekday !== null && (
                    <option value="variable">
                      {slot.enabled
                        ? `Voltar ao rodízio e guardar ${DAYS[slot.weekday].toLocaleLowerCase("pt-BR")}`
                        : `No rodízio · dia guardado (${DAYS[slot.weekday].toLocaleLowerCase("pt-BR")})`}
                    </option>
                  )}
                  {DAYS.map((day, weekday) => (
                    <option key={day} value={weekday} disabled={blocksChoice(weekday)}>
                      Fixa · {day}
                    </option>
                  ))}
                </select>
              )}
            </Field>
          );
        })}
      </div>
      {slots.some(slot => slot.enabled && slot.weekday === 5) && (
        <p role="status" className="text-sm">
          A proposta automática mantém a folga fixa no sábado e distribui as novas folgas pelos outros dias da semana.
        </p>
      )}
      {sundayClosed && new Set([6, ...employee.fixedOffDays]).size > 2 && (
        <p role="status" className="text-sm">
          Domingo fechado e os dois dias habilitados somam três descansos. Desabilite um dia ou inclua domingo entre as duas folgas fixas.
        </p>
      )}
    </fieldset>
  );
}
