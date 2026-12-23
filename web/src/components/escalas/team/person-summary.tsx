import { hasFpre136FortyHourWeek } from "@/lib/escalas/imports/fpre136-schedule";
import { isEscalaPlanningParticipant } from "@/lib/escalas/eligibility";
import type { EscalaEmployee, EscalaInput } from "@/lib/escalas/types";
import { buttonClass } from "../controls";
import styles from "../escalas.module.css";
import { PersonCard } from "./person-card";
import { savedEmployeeClocks, SavedEmployeeClocks } from "./saved-employee-clocks";
import { exclusionNote } from "./team-table-model";

/** Consulta de uma pessoa do rascunho: origem do horário, horário salvo, pendências e a ficha completa. */
export function PersonSummary({ input, employee }: { input: EscalaInput; employee: EscalaEmployee }) {
  return (
    <div className={styles.stackSmall}>
      <p className={styles.muted}>
        {employee.scheduleMode === "MISSING"
          ? "Sem horário fixo · folgas planejadas"
          : employee.scheduleMode === "UNTIMED"
            ? "ENC · sem horário fixo · folgas planejadas"
            : `Carga semanal de referência: ${hasFpre136FortyHourWeek(employee) ? 40 : employee.weeklyHours}h`}
        {employee.maxConsecutiveSundays > 1 && employee.sundayRestRule !== "COMMERCE" && " · domingos: enquadramento pendente"}
      </p>
      {!isEscalaPlanningParticipant(employee) && (
        <div className={styles.feedback}>
          <p>
            <strong>Fora do planejamento.</strong> {exclusionNote(employee).reason}
          </p>
          <p>
            <strong>Como revisar:</strong> {exclusionNote(employee).guidance}
          </p>
        </div>
      )}
      {employee.sourceSchedule && (
        <p className={styles.muted}>
          Referência FPRE136 (original importado): {employee.sourceSchedule.code} · {employee.sourceSchedule.description}
          {" · Dias úteis: "}
          {employee.sourceSchedule.weekday || "não informado"}
          {" · Sábado: "}
          {employee.sourceSchedule.saturday || "não informado"}
        </p>
      )}
      {Boolean(employee.manualShiftOverrides?.length) && (
        <div>
          <SavedEmployeeClocks {...savedEmployeeClocks(employee, new Map(input.shifts.map(shift => [shift.id, shift])), input)} />
          <p className={styles.muted}>O horário salvo vale se houver trabalho na data.</p>
        </div>
      )}
      <PersonCard input={input} person={employee} />
    </div>
  );
}

/** Decisão permanente do administrador sobre os feriados fechados desta pessoa. */
export function HolidayRestToggle({
  employee,
  disabled,
  onChange,
}: {
  employee: EscalaEmployee;
  disabled: boolean;
  onChange: (command: { employeeId: string; enabled: boolean }) => void;
}) {
  const standing = employee.holidayRestStanding === true;
  return (
    <div className={styles.actions}>
      <button
        type="button"
        className={buttonClass}
        disabled={disabled}
        aria-pressed={standing}
        onClick={() => onChange({ employeeId: employee.id, enabled: !standing })}
      >
        {standing ? "Retirar folga permanente em feriado" : "Liberar folga permanente em feriado"}
        <span className="sr-only"> de {employee.name}</span>
      </button>
      <p className={styles.muted}>Segue para os próximos meses até você desmarcar.</p>
    </div>
  );
}
