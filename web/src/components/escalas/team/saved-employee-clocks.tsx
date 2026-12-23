import { usesMixed42 } from "@/lib/escalas/validation/labor-rules";
import { latestClockChange, latestClockLabel } from "@/lib/escalas/imports/latest-clock";
import type { EscalaEmployee, EscalaInput, EscalaShift } from "@/lib/escalas/types";
import { employeeClockLabel } from "./employee-clock-choices";
import { displayDate } from "../workspace/workspace-model";

/** Só o horário atual de quem tem alteração salva; `since` é o dia em que ele passou a valer. */
function currentClock(
  employee: EscalaEmployee,
  base: string[],
  dated: { from: string; label: string }[],
  shifts: ReadonlyMap<string, EscalaShift>,
  input?: EscalaInput,
) {
  const last = dated.at(-1);
  // Nas semanas 42h de 8h e 9h os dois horários valem: a lista completa continua.
  if (!last || (input && usesMixed42(input, employee))) return;
  const days = (input?.assignments ?? [])
    .flatMap(day => {
      const shift = day.employeeId === employee.id && day.kind === "WORK" ? shifts.get(day.shiftId ?? "") : undefined;
      return shift ? [{ date: day.date, shiftId: shift.id, schedule: employeeClockLabel(shift) }] : [];
    })
    .sort((left, right) => left.date.localeCompare(right.date));
  if (!days.length) return { schedule: last.label, since: new Set([...base, ...dated.map(item => item.label)]).size > 1 ? last.from : undefined };
  const change = latestClockChange(days);
  if (change) return { schedule: change.schedule, since: change.since };
  return { schedule: (days.filter(day => new Date(`${day.date}T00:00:00Z`).getUTCDay() % 6).at(-1) ?? days[days.length - 1]).schedule, since: undefined };
}

export function savedEmployeeClocks(employee: EscalaEmployee, shifts: ReadonlyMap<string, EscalaShift>, input?: EscalaInput) {
  const baseIds = employee.manualShiftBaseIds ?? employee.shiftIds;
  const base = [
    ...new Set(
      baseIds.flatMap(id => {
        const shift = shifts.get(id);
        return shift ? [employeeClockLabel(shift)] : [];
      }),
    ),
  ];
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
  return { base, dated, current: currentClock(employee, base, dated, shifts, input) };
}

export function SavedEmployeeClocks({ base, dated, current }: ReturnType<typeof savedEmployeeClocks>) {
  if (current)
    return (
      <p>
        <strong>Horário atual:</strong> {current.since ? latestClockLabel({ schedule: current.schedule, since: current.since }) : current.schedule}
      </p>
    );
  return (
    <>
      {base.length > 0 && (
        <p>
          <strong>Horário padrão:</strong> {base.join("; ")}
        </p>
      )}
      {dated.length > 0 && (
        <div>
          <p>
            <strong>{dated.length === 1 ? "Alteração de horário salva" : "Alterações de horário salvas"}</strong>
          </p>
          <ul>
            {dated.map(({ from, until, label }) => (
              <li key={from}>
                <time dateTime={from}>{displayDate(from)}</time>
                {until !== from && (
                  <>
                    {" "}
                    a <time dateTime={until}>{displayDate(until)}</time>
                  </>
                )}
                {" · "}
                {label}
              </li>
            ))}
          </ul>
        </div>
      )}
    </>
  );
}
