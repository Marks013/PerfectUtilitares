import type { EscalaAssignment, EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { controlClass } from "../controls";
import { employeeClockGroups } from "./employee-clock-choices";
import { addDate, displayDate, replaceAssignment } from "../workspace/workspace-model";

export function HistoryEditor({
  employee,
  input,
  entries,
  onChange,
}: {
  employee: EscalaEmployee;
  input: EscalaInput;
  entries: EscalaAssignment[];
  onChange: (entries: EscalaAssignment[]) => void;
}) {
  const dates = Array.from({ length: 21 }, (_, index) => addDate(input.startDate, index - 21));
  const clockGroups = employeeClockGroups(input.shifts);
  return (
    <div className="max-h-96 overflow-auto">
      <table className="w-full min-w-96 text-left text-sm">
        <caption className="sr-only">Histórico real dos 21 dias anteriores à proposta</caption>
        <thead>
          <tr>
            <th scope="col" className="p-2">
              Data
            </th>
            <th scope="col" className="p-2">
              Situação real
            </th>
            <th scope="col" className="p-2">
              Turno trabalhado
            </th>
          </tr>
        </thead>
        <tbody>
          {dates.map(date => {
            const entry = entries.find(item => item.date === date);
            const outside = Boolean(employee.activeFrom && date < employee.activeFrom) || Boolean(employee.activeUntil && date > employee.activeUntil);
            return (
              <tr key={date} className="border-t border-app-border">
                <th scope="row" className="p-2 font-normal">
                  {displayDate(date)}
                  {outside && <span className="block text-xs text-app-muted">Fora do vínculo</span>}
                </th>
                <td className="p-2">
                  <select
                    aria-label={`Situação real em ${displayDate(date)}`}
                    className={controlClass}
                    value={entry?.kind ?? ""}
                    disabled={outside && !entry}
                    onChange={event => {
                      const kind = event.target.value as EscalaAssignment["kind"] | "";
                      if (!kind) {
                        onChange(entries.filter(item => item.date !== date));
                        return;
                      }
                      onChange(
                        replaceAssignment(entries, {
                          employeeId: employee.id,
                          date,
                          kind,
                          ...(kind === "WORK" ? { shiftId: employee.shiftIds[0] ?? "" } : {}),
                        }),
                      );
                    }}
                  >
                    <option value="">{outside ? "Sem vínculo" : "Não informado"}</option>
                    {employee.scheduleMode === "UNTIMED" || employee.scheduleMode === "MISSING" ? (
                      <option value="DUTY">Trabalho sem horário fixo</option>
                    ) : (
                      <option value="WORK">Trabalho</option>
                    )}
                    <option value="OFF">Folga</option>
                    <option value="ABSENCE">Ausência</option>
                  </select>
                </td>
                <td className="p-2">
                  {entry?.kind === "WORK" ? (
                    <select
                      aria-label={`Turno real em ${displayDate(date)}`}
                      required
                      className={controlClass}
                      value={entry.shiftId ?? ""}
                      onChange={event =>
                        onChange(
                          replaceAssignment(entries, {
                            ...entry,
                            shiftId: event.target.value,
                          }),
                        )
                      }
                    >
                      <option value="">Selecione o turno</option>
                      {clockGroups.map(({ key, clocks, title }) => (
                        <option key={key} value={(clocks.find(shift => shift.id === entry.shiftId) ?? clocks[0]).id}>
                          {title}
                        </option>
                      ))}
                    </select>
                  ) : (
                    <span className="text-app-muted">—</span>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}
