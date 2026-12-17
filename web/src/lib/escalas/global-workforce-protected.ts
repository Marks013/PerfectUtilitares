import type { EscalaWorkforceSnapshot } from "./global-workforce-domain";

type ProtectedCommand = { action: string; sex?: string; sector?: string; role?: string; activeFrom?: string;
  startDate?: string; previousStartDate?: string };

/**
 * Changes that the draft rules already reserve to administrators: sex, sector, role and admission date of a person,
 * and absences imported from FPHI105. Operators keep manual absences and names.
 */
export function protectedWorkforceChange(snapshot: EscalaWorkforceSnapshot, person: EscalaWorkforceSnapshot["people"][number], command: ProtectedCommand): string | undefined {
  if (command.action === "UPDATE_PERSON") {
    if (command.sex !== undefined && command.sex !== person.employee.sex) return "Somente administradores podem alterar o sexo cadastral.";
    if ((command.sector !== undefined && command.sector !== person.employee.sector) || (command.role !== undefined && command.role !== person.employee.role)
      || (command.activeFrom !== undefined && command.activeFrom !== person.employee.activeFrom))
      return "Somente administradores podem alterar setor, cargo ou data de admissão na Base Global.";
  }
  const startDate = command.action === "REMOVE_ABSENCE" ? command.startDate
    : command.action === "SET_ABSENCE" ? command.previousStartDate : undefined;
  if (startDate === undefined) return;
  const absence = snapshot.absences.find(item => item.registration === person.employee.registration && item.startDate === startDate);
  if (absence && absence.source !== "MANUAL") return "Este afastamento veio de uma importação. Somente administradores podem alterá-lo ou retirá-lo.";
}
