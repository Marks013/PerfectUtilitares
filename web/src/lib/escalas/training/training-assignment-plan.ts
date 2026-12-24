import { canonicalBranchCode } from "../branch/branch-code";
import { addDays } from "../dates";
import { EscalaError } from "../errors";
import { escalaInputSchema } from "../schema";
import { manualCatalogShift, manualShiftSelectionAt } from "../shift-catalog/manual-override";
import { type TrainingPlacement, trainingPlacementOnDate } from "./training-placement";
import type { EscalaAssignment, EscalaEmployee, EscalaShift } from "../types";

type TrainingSubject = {
  registration: string;
  originBranchCode: string;
};

type TrainingWorkMark = {
  branchCode: string;
  assignment: EscalaAssignment;
  shift?: EscalaShift;
};

type TrainingDayPlan = { date: string; branchCode: string } & (
  | { kind: "ORIGIN"; allowSectorCoverage: true }
  | { kind: "TRAINING_DESTINATION"; placementId: string; allowSectorCoverage: false }
);

export const trainingManualShiftConflict =
  "O turno de trabalho salvo não corresponde ao horário manual vigente. Confira as marcações na filial de origem antes de realocar.";

/** A manual selection constrains the saved WORK clock; it is not attendance or a day lock. */
export function matchesTrainingManualShift(person: EscalaEmployee, assignment: EscalaAssignment, shift?: EscalaShift) {
  if (assignment.kind !== "WORK") return true;
  const choice = manualShiftSelectionAt(person, assignment.date);
  const materialized = person.manualShiftByDate?.[assignment.date];
  if (!choice) return materialized === undefined;
  if (!shift || shift.id !== choice.shiftId || assignment.shiftId !== choice.shiftId || (materialized !== undefined && materialized !== choice.shiftId))
    return false;
  try {
    const expected = manualCatalogShift(choice).segments;
    return (
      shift.segments.length === expected.length &&
      expected.every((part, index) => {
        const saved = shift.segments[index];
        return part.start === saved.start && part.end === saved.end && part.kind === saved.kind;
      })
    );
  } catch (error) {
    if (!(error instanceof EscalaError)) throw error;
    return false;
  }
}

function canonicalRequiredBranch(value: string) {
  const code = canonicalBranchCode(value);
  if (!code || code.length > 160) throw new EscalaError(422, "ESCALA_TRAINING_INVALID_BRANCH", "Informe uma filial válida.");
  return code;
}

/** The caller derives the subject's origin and registration from the official identity. */
export function planTrainingDay(placements: readonly TrainingPlacement[], subject: TrainingSubject, date: string): TrainingDayPlan {
  const origin = canonicalRequiredBranch(subject.originBranchCode);
  const placement = trainingPlacementOnDate(placements, subject.registration, date);
  if (!placement) return { kind: "ORIGIN", date, branchCode: origin, allowSectorCoverage: true };
  if (placement.fromBranchCode !== origin) {
    throw new EscalaError(409, "ESCALA_TRAINING_ORIGIN_CHANGED", "A filial de origem mudou. Confira o treinamento antes de aplicar.");
  }
  return {
    kind: "TRAINING_DESTINATION",
    date,
    branchCode: placement.toBranchCode,
    placementId: placement.id,
    allowSectorCoverage: false,
  };
}

/** Admission and coverage flag only; does not replace roster, payroll or cross-branch rest validation. */
export function planTrainingWorkMark(placements: readonly TrainingPlacement[], subject: TrainingSubject & { employeeId: string }, mark: TrainingWorkMark) {
  const branch = canonicalRequiredBranch(mark.branchCode);
  const parsed = escalaInputSchema.shape.assignments.element.safeParse(mark.assignment);
  if (!parsed.success || parsed.data.employeeId !== subject.employeeId || (parsed.data.kind !== "WORK" && parsed.data.kind !== "DUTY")) {
    throw new EscalaError(422, "ESCALA_TRAINING_INVALID_WORK", "Confira a marca de trabalho da matrícula. O treinamento não cria folga ou afastamento.");
  }
  const assignment = parsed.data;
  const dates = [assignment.date];
  let paidMinutes: number | null = null;
  if (assignment.kind === "WORK") {
    const shift = escalaInputSchema.shape.shifts.element.safeParse(mark.shift);
    if (!shift.success || shift.data.id !== assignment.shiftId) {
      throw new EscalaError(422, "ESCALA_TRAINING_INVALID_SHIFT", "Informe o turno associado à marca de trabalho.");
    }
    const paid = shift.data.segments.filter(segment => segment.kind !== "BREAK");
    paidMinutes = paid.reduce((sum, segment) => sum + segment.end - segment.start, 0);
    if (paid.some(segment => segment.end > 1440)) dates.push(addDays(assignment.date, 1));
  } else if (mark.shift !== undefined) {
    throw new EscalaError(422, "ESCALA_TRAINING_INVALID_SHIFT", "Uma marca sem horário não deve incluir turno.");
  }
  const days = dates.map(date => planTrainingDay(placements, subject, date));
  const mismatched = days.find(day => day.branchCode !== branch);
  if (mismatched) {
    throw new EscalaError(409, "ESCALA_TRAINING_WRONG_BRANCH", `A jornada ocupa ${mismatched.date} fora da filial prevista para essa matrícula.`);
  }
  return {
    days,
    paidMinutes,
    // Only a veto specific to training: regular coverage rules still apply outside it.
    allowSectorCoverage: days.every(day => day.allowSectorCoverage),
  };
}
