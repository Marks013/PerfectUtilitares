import { createHash } from "node:crypto";
import type { Transaction } from "@/lib/db";
import { jsonPathEquals } from "@/lib/db-sql";
import type { EscalaWorkforceSnapshot } from "./global-workforce-domain";

type ProtectedCommand = {
  action: string;
  sex?: string;
  sector?: string;
  role?: string;
  activeFrom?: string;
  startDate?: string;
  previousStartDate?: string;
  reason?: string;
};

/**
 * Changes that the draft rules already reserve to administrators: sex, sector, role and admission date of a person,
 * and absences imported from FPHI105. Operators keep manual absences and names.
 */
export function protectedWorkforceChange(
  snapshot: EscalaWorkforceSnapshot,
  person: EscalaWorkforceSnapshot["people"][number],
  command: ProtectedCommand,
): string | undefined {
  if (command.action === "UPDATE_PERSON") {
    if (command.sex !== undefined && command.sex !== person.employee.sex) return "Somente administradores podem alterar o sexo cadastral.";
    if (
      (command.sector !== undefined && command.sector !== person.employee.sector) ||
      (command.role !== undefined && command.role !== person.employee.role) ||
      (command.activeFrom !== undefined && command.activeFrom !== person.employee.activeFrom)
    )
      return "Somente administradores podem alterar setor, cargo ou data de admissão na Base Global.";
  }
  // Sem previousStartDate, o "novo" afastamento substituiria o que já começa no mesmo dia.
  const startDate =
    command.action === "REMOVE_ABSENCE" || command.action === "SET_RETURN_DATE"
      ? command.startDate
      : command.action === "SET_ABSENCE"
        ? (command.previousStartDate ?? command.startDate)
        : undefined;
  if (startDate === undefined) return;
  const absence = snapshot.absences.find(item => item.registration === person.employee.registration && item.startDate === startDate);
  if (!absence || absence.source === "MANUAL") return;
  // Informar o retorno de um afastamento importado em aberto continua liberado ao operador.
  if (command.action === "SET_RETURN_DATE" && absence.endDate === null) return;
  return "Este afastamento veio de uma importação. Somente administradores podem alterá-lo ou retirá-lo.";
}

/** A change that only moves the return of a closed imported absence, keeping its start and reason. */
function importedReturnCorrection(snapshot: EscalaWorkforceSnapshot, registration: string, command: ProtectedCommand) {
  const sameStart = command.action === "SET_RETURN_DATE" || (command.action === "SET_ABSENCE" && command.previousStartDate === command.startDate);
  if (!sameStart) return;
  const absence = snapshot.absences.find(item => item.registration === registration && item.startDate === command.startDate);
  if (!absence?.endDate || absence.source === "MANUAL") return;
  if (absence.reason && command.reason && command.reason !== absence.reason) return;
  return absence;
}

/** Identifies a return informed on screen without putting the registration in the audit trail. */
function informedReturnKey(absence: EscalaWorkforceSnapshot["absences"][number]) {
  return createHash("sha256")
    .update(JSON.stringify([absence.registration, absence.startDate, absence.endDate]))
    .digest("hex");
}

/** True when the command only corrects a return that was informed on screen, as recorded in the audit trail. */
export async function ownReturnCorrection(
  tx: Transaction,
  tenantId: string,
  snapshot: EscalaWorkforceSnapshot,
  registration: string,
  command: ProtectedCommand,
) {
  const absence = importedReturnCorrection(snapshot, registration, command);
  if (!absence) return false;
  return Boolean(
    await tx.orm.public.AuditLog.where({ entity: "EscalaWorkforce", entityId: tenantId })
      .where((log, { fns }) => jsonPathEquals(fns, log.metadata, ["returnKey"], informedReturnKey(absence)))
      .select("id")
      .first(),
  );
}

/** Records which imported return this change informed, so it can be corrected later. */
export function returnTrail(next: EscalaWorkforceSnapshot, registration: string, command: ProtectedCommand, corrected: boolean) {
  if (command.action !== "SET_RETURN_DATE" && !(corrected && command.action === "SET_ABSENCE")) return {};
  const absence = next.absences.find(item => item.registration === registration && item.startDate === command.startDate);
  return absence?.endDate && absence.source !== "MANUAL" ? { returnKey: informedReturnKey(absence) } : {};
}
