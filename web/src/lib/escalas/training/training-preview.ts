import { z } from "zod";
import { canonicalBranchCode } from "../branch/branch-code";
import { buildCoveragePresence, coverageAt, coverageTimeline } from "../staffing/coverage-presence";
import { addDays, dateRange, isDate, operationalDates } from "../dates";
import { EscalaError } from "../errors";
import type { EscalaWorkforceSnapshot } from "../workforce/global-workforce-domain";
import { matchesTrainingManualShift, trainingManualShiftConflict } from "./training-assignment-plan";
import type { EscalaInput } from "../types";

const branch = z.string().trim().min(1).max(160).transform(canonicalBranchCode);
const date = z.string().refine(value => isDate(value) && value >= "2000-01-01" && value <= "2099-12-30");
const change = z.discriminatedUnion("kind", [
  z.strictObject({ date, kind: z.literal("OFF") }),
  z.strictObject({ date, kind: z.literal("WORK"), shiftId: z.string().min(1).max(160) }),
]);
const commandSchema = z.strictObject({
  action: z.enum(["CONFIRM", "CANCEL", "UPDATE", "LOOKUP"]).optional(),
  confirmationToken: z.string().min(1).max(120).optional(),
  transferId: z.uuid().optional(),
  changes: z.array(change).min(1).max(2).optional(),
  branchCode: branch,
  destinationBranchCode: branch,
  registration: z.string().trim().min(1).max(160),
  startDate: date,
  endDate: date,
});
export type TrainingPreviewCommand = z.output<typeof commandSchema>;
export type TrainingPreviewWorkspace = { status: "DRAFT" | "PUBLISHED"; input: EscalaInput };
type TrainingConflict = { code: string; message: string; date?: string };

export function parseTrainingPreviewCommand(raw: unknown): TrainingPreviewCommand {
  const parsed = commandSchema.safeParse(raw);
  if (!parsed.success) throw new EscalaError(422, "ESCALA_TRAINING_INPUT", "Informe a matrícula, as duas filiais e as datas do treinamento.");
  const command = parsed.data;
  const { action, transferId, changes, confirmationToken } = command;
  const edits = action === "UPDATE" || (!action && Boolean(changes));
  if (
    Boolean(confirmationToken) !== Boolean(action && action !== "LOOKUP") ||
    Boolean(transferId) !== Boolean(action === "CANCEL" || action === "LOOKUP" || edits) ||
    Boolean(changes) !== edits
  )
    throw new EscalaError(422, "ESCALA_TRAINING_INPUT", "Faça uma nova conferência antes de confirmar a realocação.");
  if (command.branchCode === command.destinationBranchCode)
    throw new EscalaError(422, "ESCALA_TRAINING_SAME_BRANCH", "Escolha uma filial diferente da origem.");
  if (command.endDate < command.startDate || command.endDate > addDays(command.startDate, 365))
    throw new EscalaError(422, "ESCALA_TRAINING_PERIOD", "Informe um último dia igual ou posterior ao início, dentro de 366 dias.");
  if (
    changes?.some(item => item.date < command.startDate || item.date > command.endDate) ||
    (changes && new Set(changes.map(item => item.date)).size !== changes.length)
  )
    throw new EscalaError(422, "ESCALA_TRAINING_INPUT", "Escolha datas diferentes, dentro do treinamento.");
  return command;
}

function firstMissingDate(dates: string[], covered: Map<string, number>) {
  return dates.find(day => !covered.has(day));
}

/** Describes effects on saved grades; never manufactures an assignment or changes the Base Global. */
export function reviewTrainingPlacement(
  command: TrainingPreviewCommand,
  snapshot: EscalaWorkforceSnapshot,
  workspaces: readonly TrainingPreviewWorkspace[],
  replacingExactLink = false,
) {
  const { branchCode, destinationBranchCode, startDate, endDate, registration } = command;
  const person = snapshot.people.find(row => row.branchCode === branchCode && row.employee.registration === registration);
  if (!person) throw new EscalaError(404, "ESCALA_TRAINING_PERSON", "A matrícula não está cadastrada na filial de origem.");
  if (!snapshot.catalogs.some(catalog => catalog.branchCode === destinationBranchCode))
    throw new EscalaError(404, "ESCALA_TRAINING_BRANCH", "A filial de destino não tem uma equipe confirmada na Base Global.");
  const conflicts: TrainingConflict[] = [];
  const report = (code: string, message: string, day?: string) => {
    if (!conflicts.some(issue => issue.code === code)) conflicts.push({ code, message, ...(day ? { date: day } : {}) });
  };
  if (
    !person.employee.activeFrom ||
    person.listed === false ||
    startDate < person.employee.activeFrom ||
    (person.dismissedFrom && endDate >= person.dismissedFrom)
  ) {
    report("TRAINING_EMPLOYMENT", "O período precisa ficar dentro de um vínculo ativo na filial de origem.");
  }
  for (const leave of snapshot.absences)
    if (leave.registration === registration && leave.startDate <= endDate && (!leave.endDate || leave.endDate >= startDate)) {
      report(
        "TRAINING_ABSENCE",
        "Há um afastamento da Base Global dentro do período. Confira as datas antes de realocar.",
        leave.startDate < startDate ? startDate : leave.startDate,
      );
    }

  const dates = dateRange(startDate, endDate);
  const sourceDays = new Map<string, number>(),
    destinationDays = new Map<string, number>();
  let sourceDrafts = 0,
    destinationDrafts = 0,
    editableAssignments = 0;
  const sourceWork = new Set<string>(),
    destinationWork = new Set<string>();
  for (const { input, status } of workspaces) {
    const origin = input.branchCode === branchCode;
    const destination = input.branchCode === destinationBranchCode;
    const activeTransfer = input.trainingTransfers?.find(link => link.registration === registration && link.startDate <= endDate && startDate <= link.endDate);
    if (activeTransfer)
      report(
        "TRAINING_EXISTING_TRANSFER",
        "Já existe uma realocação para a matrícula nessa vigência. Confira ou desfaça o vínculo anterior.",
        activeTransfer.startDate < startDate ? startDate : activeTransfer.startDate,
      );
    if (!origin && !destination && status !== "PUBLISHED") continue;
    const visible = new Set(operationalDates(input));
    const overlapping = dates.filter(day => visible.has(day));
    if (overlapping.length && status === "DRAFT") {
      if (origin) sourceDrafts++;
      else destinationDrafts++;
      const counted = origin ? sourceDays : destinationDays;
      for (const day of overlapping) counted.set(day, (counted.get(day) ?? 0) + 1);
    }
    const local = input.employees.filter(employee => employee.registration === registration);
    if (local.length > 1 && overlapping.length) {
      report("TRAINING_AMBIGUOUS_IDENTITY", "Há mais de um vínculo dessa matrícula em um dos planejamentos. Confira a equipe.", overlapping[0]);
      continue;
    }
    if (!local.length) continue;
    const worker = local[0];
    const shifts = new Map(input.shifts.map(shift => [shift.id, shift]));
    const overnight = new Set(
      input.shifts.filter(shift => shift.segments.some(segment => segment.kind !== "BREAK" && segment.end > 1440)).map(shift => shift.id),
    );
    const removed = new Set<EscalaInput["assignments"][number]>();
    for (const entry of input.assignments) {
      if (entry.employeeId !== worker.id) continue;
      const next = entry.kind === "WORK" && entry.shiftId && overnight.has(entry.shiftId) ? addDays(entry.date, 1) : undefined;
      const relevantDay = entry.date >= startDate && entry.date <= endDate ? entry.date : next && next >= startDate && next <= endDate ? next : undefined;
      if (!relevantDay) continue;
      if (entry.kind === "ABSENCE") {
        report("TRAINING_SAVED_ABSENCE", "Há afastamento marcado no planejamento. O treinamento não pode substituir esse registro.", relevantDay);
        continue;
      }
      if ((origin || destination) && (entry.kind === "WORK" || entry.kind === "DUTY")) {
        const days = origin ? sourceWork : destinationWork;
        days.add(entry.date);
        if (next) days.add(next);
      }
      if (destination && next && next > endDate)
        report("TRAINING_RETURN_OVERNIGHT", "Há um turno no destino que termina no dia do retorno à origem. Confira a passagem de filial.", next);
      if (status === "PUBLISHED") {
        if (entry.kind === "WORK" || entry.kind === "DUTY")
          report("TRAINING_PUBLISHED_WORK", "Já existe trabalho publicado para a matrícula nesse período. A publicação não será alterada.", relevantDay);
        continue;
      }
      if (!origin || entry.kind === "HOLIDAY") continue;
      if (entry.kind === "OFF" && entry.locked !== false && visible.has(entry.date)) continue;
      if (entry.date !== relevantDay || !visible.has(entry.date) || entry.locked !== false) {
        report(
          "TRAINING_PROTECTED_DAY",
          "Há uma marcação protegida ou um turno que atravessa o início do treinamento. Confira a grade de origem.",
          relevantDay,
        );
        continue;
      }
      if (!matchesTrainingManualShift(worker, entry, shifts.get(entry.shiftId ?? ""))) {
        report("TRAINING_MANUAL_SHIFT_MISMATCH", trainingManualShiftConflict, entry.date);
        continue;
      }
      editableAssignments++;
      removed.add(entry);
    }
    if (removed.size && !replacingExactLink) {
      const scoped = new Set([...removed].flatMap(entry => [entry.date, addDays(entry.date, 1)]));
      const before = buildCoveragePresence(input);
      const after = buildCoveragePresence({ ...input, assignments: input.assignments.filter(entry => !removed.has(entry)) });
      const deficit = input.demands.find(
        demand =>
          scoped.has(demand.date) &&
          demand.minimum > 0 &&
          demand.estimated !== true &&
          coverageTimeline(input, demand.date, demand.sector, before).some(slice => {
            const minute = Math.max(slice.start, demand.start);
            if (minute >= Math.min(slice.end, demand.end)) return false;
            const current = coverageAt(before, demand.date, demand.sector, minute, demand.role).length;
            const revised = coverageAt(after, demand.date, demand.sector, minute, demand.role).length;
            return revised < demand.minimum && revised < current;
          }),
      );
      if (deficit) report("TRAINING_COVERAGE", "A saída da pessoa criaria ou aumentaria um desfalque de cobertura mínima na filial de origem.", deficit.date);
    }
  }
  const duplicate = dates.find(day => sourceWork.has(day) && destinationWork.has(day));
  if (duplicate) report("TRAINING_DUPLICATE_WORK", "Já há trabalho para a mesma matrícula nas duas filiais no mesmo dia.", duplicate);
  else {
    const assignedAtDestination = dates.find(day => destinationWork.has(day));
    if (assignedAtDestination)
      report(
        "TRAINING_DESTINATION_WORK",
        "Já há trabalho comum para esta matrícula no destino. Confira a grade antes de registrar o treinamento.",
        assignedAtDestination,
      );
  }
  for (const [name, covered] of [
    ["SOURCE", sourceDays],
    ["DESTINATION", destinationDays],
  ] as const) {
    const missing = firstMissingDate(dates, covered);
    const overlap = dates.find(day => (covered.get(day) ?? 0) > 1);
    const label = name === "SOURCE" ? "de origem" : "de destino";
    if (missing) report(`TRAINING_MISSING_${name}_DRAFT`, `O período não está todo coberto por rascunhos editáveis na filial ${label}.`, missing);
    if (overlap)
      report(
        `TRAINING_OVERLAPPING_${name}_DRAFTS`,
        `Mais de um rascunho cobre a mesma data na filial ${label}. Confira qual é o planejamento correto.`,
        overlap,
      );
  }
  return {
    branchCode,
    destinationBranchCode,
    startDate,
    endDate,
    returnDate: addDays(endDate, 1),
    sourceDrafts,
    destinationDrafts,
    editableAssignments,
    conflicts,
  };
}
