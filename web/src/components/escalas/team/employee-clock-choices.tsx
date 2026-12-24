"use client";

import { useId } from "react";
import { preparedShiftSignature } from "@/lib/escalas/generation/preparation";
import type { EscalaShift } from "@/lib/escalas/types";
import { Check } from "../controls";
import formStyles from "@/components/ui/field.module.css";
import layoutStyles from "../styles/layout.module.css";
import { clock } from "../workspace/workspace-model";

export function employeeClockLabel(shift: EscalaShift) {
  const time = (value: number) => `${clock(value % 1440)}${value >= 1440 ? " (dia seguinte)" : ""}`;
  return shift.segments
    .map(segment => {
      const detail = segment.kind === "BREAK" ? " (intervalo)" : segment.kind === "PAID_BREAK" ? " (pausa remunerada)" : "";
      return `${time(segment.start)}–${time(segment.end)}${detail}`;
    })
    .join(" / ");
}

export function employeeClockGroups(shifts: EscalaShift[]) {
  const groups = new Map<string, EscalaShift[]>();
  for (const shift of shifts) {
    const key = preparedShiftSignature(shift);
    const existing = groups.get(key);
    if (existing) existing.push(shift);
    else groups.set(key, [shift]);
  }
  return [...groups.entries()]
    .map(([key, clocks]) => ({ key, clocks, title: employeeClockLabel(clocks[0]) }))
    .sort((a, b) => a.title.localeCompare(b.title, "pt-BR"));
}

export function EmployeeClockChoices({ shifts, ids, onChange }: { shifts: EscalaShift[]; ids: string[]; onChange: (ids: string[]) => void }) {
  const hint = useId();
  const selected = new Set(ids);
  return (
    <fieldset className={layoutStyles.stackSmall} aria-describedby={hint}>
      <legend className={formStyles.fieldLabel}>Turnos autorizados</legend>
      <p id={hint} className={formStyles.fieldHint}>
        Esta lista mostra os horários da proposta. Para consultar todo o catálogo ou indicar a data da troca, use Alterar horário.
      </p>
      <div className="flex flex-wrap gap-x-5">
        {employeeClockGroups(shifts).map(({ key, clocks, title }) => {
          const aliases = new Set(clocks.map(shift => shift.id));
          return (
            <Check
              key={key}
              label={title}
              checked={clocks.some(shift => selected.has(shift.id))}
              onChange={checked => onChange(checked ? [...ids, clocks[0].id] : ids.filter(id => !aliases.has(id)))}
            />
          );
        })}
      </div>
    </fieldset>
  );
}
