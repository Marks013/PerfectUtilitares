import type { EscalaEmployee, EscalaShift } from "@/lib/escalas/types";
import { employeeClockLabel } from "./employee-clock-choices";
import { displayDate } from "./workspace-model";

export function savedEmployeeClocks(employee: EscalaEmployee, shifts: ReadonlyMap<string, EscalaShift>) {
  const baseIds = employee.manualShiftBaseIds ?? employee.shiftIds;
  const base = [...new Set(baseIds.flatMap(id => {
    const shift = shifts.get(id);
    return shift ? [employeeClockLabel(shift)] : [];
  }))];
  const dated = [...(employee.manualShiftOverrides ?? [])]
    .sort((left, right) => left.effectiveFrom.localeCompare(right.effectiveFrom))
    .map(override => {
      const shift = shifts.get(override.shiftId);
      return {
        from: override.effectiveFrom,
        until: override.effectiveUntil,
        label: shift ? employeeClockLabel(shift) : override.markings.join(" / "),
      };
    });
  return { base, dated };
}

export function SavedEmployeeClocks({ base, dated }: ReturnType<typeof savedEmployeeClocks>) {
  return <>
    {base.length > 0 && <p><strong>Horário padrão:</strong> {base.join("; ")}</p>}
    {dated.length > 0 && <div>
      <p><strong>{dated.length === 1 ? "Alteração de horário salva" : "Alterações de horário salvas"}</strong></p>
      <ul>{dated.map(({ from, until, label }) => <li key={from}>
        <time dateTime={from}>{displayDate(from)}</time>
        {until !== from && <> a <time dateTime={until}>{displayDate(until)}</time></>}
        {" · "}{label}
      </li>)}</ul>
    </div>}
  </>;
}
