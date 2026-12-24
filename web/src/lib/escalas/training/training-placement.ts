import { z } from "zod";
import { canonicalBranchCode } from "../branch/branch-code";
import { isDate } from "../dates";
import { EscalaError } from "../errors";

const identifier = z
  .string()
  .min(1)
  .max(100)
  .regex(/^[\p{L}\p{N}_.:-]+$/u);
const registration = z
  .string()
  .min(1)
  .max(160)
  .refine(value => value === value.trim(), "Use a matrícula exata.");
const branchCode = z.string().trim().min(1).max(160).transform(canonicalBranchCode);
const civilDate = z.string().refine(isDate, "Informe uma data civil válida.");
const periodFields = { startDate: civilDate, endDate: civilDate };
const orderedPeriod = ({ startDate, endDate }: { startDate: string; endDate: string }) => startDate <= endDate;
const periodSchema = z.strictObject(periodFields).refine(orderedPeriod);

export const trainingPlacementSchema = z
  .strictObject({
    id: identifier,
    registration,
    fromBranchCode: branchCode,
    toBranchCode: branchCode,
    ...periodFields,
  })
  .refine(orderedPeriod, { path: ["endDate"], error: "O fim não pode ser anterior ao início." })
  .refine(item => item.fromBranchCode !== item.toBranchCode, {
    path: ["toBranchCode"],
    error: "A filial de treinamento deve ser diferente da filial de origem.",
  });

export type TrainingPlacement = z.output<typeof trainingPlacementSchema>;
type TrainingPeriod = Pick<TrainingPlacement, "startDate" | "endDate">;

function overlaps(first: TrainingPeriod, second: TrainingPeriod): boolean {
  return first.startDate <= second.endDate && second.startDate <= first.endDate;
}

export function trainingPlacementsInRange(placements: readonly TrainingPlacement[], range: TrainingPeriod, exactRegistration?: string): TrainingPlacement[] {
  const interval = periodSchema.safeParse(range);
  if (!interval.success || (exactRegistration !== undefined && !registration.safeParse(exactRegistration).success)) {
    throw new EscalaError(422, "ESCALA_TRAINING_INVALID_QUERY", "Confira as datas e a matrícula da consulta.");
  }
  return placements.filter(item => (exactRegistration === undefined || item.registration === exactRegistration) && overlaps(item, interval.data));
}

export function trainingPlacementOnDate(placements: readonly TrainingPlacement[], exactRegistration: string, date: string): TrainingPlacement | undefined {
  return trainingPlacementsInRange(placements, { startDate: date, endDate: date }, exactRegistration)[0];
}
