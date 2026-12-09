import { z } from "zod";
import { canonicalBranchCode } from "./branch-code";
import { isDate } from "./dates";
import { EscalaError } from "./errors";

const identifier = z.string().min(1).max(100).regex(/^[\p{L}\p{N}_.:-]+$/u);
const registration = z.string().min(1).max(160).refine(value => value === value.trim(), "Use a matrícula exata.");
const branchCode = z.string().trim().min(1).max(160).transform(canonicalBranchCode);
const civilDate = z.string().refine(isDate, "Informe uma data civil válida.");
const periodFields = { startDate: civilDate, endDate: civilDate };
const orderedPeriod = ({ startDate, endDate }: { startDate: string; endDate: string }) => startDate <= endDate;
const periodSchema = z.strictObject(periodFields).refine(orderedPeriod);
const updateSchema = z.strictObject({ toBranchCode: branchCode, ...periodFields });

export const trainingPlacementSchema = z.strictObject({
  id: identifier,
  registration,
  fromBranchCode: branchCode,
  ...updateSchema.shape,
}).refine(orderedPeriod, { path: ["endDate"], message: "O fim não pode ser anterior ao início." })
  .refine(item => item.fromBranchCode !== item.toBranchCode, {
    path: ["toBranchCode"], message: "A filial de treinamento deve ser diferente da filial de origem.",
  });

export type TrainingPlacement = z.output<typeof trainingPlacementSchema>;
type TrainingPeriod = Pick<TrainingPlacement, "startDate" | "endDate">;

function overlaps(first: TrainingPeriod, second: TrainingPeriod): boolean {
  return first.startDate <= second.endDate && second.startDate <= first.endDate;
}

export const trainingPlacementRegistrySchema = z.array(trainingPlacementSchema).superRefine((placements, context) => {
  const ids = new Set<string>();
  const byRegistration = new Map<string, { item: TrainingPlacement; index: number }[]>();
  placements.forEach((item, index) => {
    if (ids.has(item.id)) context.addIssue({
      code: "custom", path: [index, "id"], message: "Já existe um treinamento com esse identificador.",
      params: { conflict: "ESCALA_TRAINING_DUPLICATE_ID" },
    });
    ids.add(item.id);
    const group = byRegistration.get(item.registration) ?? [];
    group.push({ item, index });
    byRegistration.set(item.registration, group);
  });
  for (const group of byRegistration.values()) {
    group.sort((a, b) => a.item.startDate.localeCompare(b.item.startDate));
    let latest: TrainingPlacement | undefined;
    for (const { item, index } of group) {
      if (latest && overlaps(latest, item)) context.addIssue({
        code: "custom", path: [index, "startDate"], message: "Já existe treinamento para a mesma matrícula neste intervalo.",
        params: { conflict: "ESCALA_TRAINING_OVERLAP" },
      });
      if (!latest || item.endDate > latest.endDate) latest = item;
    }
  }
});

function checkedRegistry(raw: unknown): TrainingPlacement[] {
  const parsed = trainingPlacementRegistrySchema.safeParse(raw);
  if (parsed.success) return parsed.data;
  const issue = parsed.error.issues[0];
  const message = issue?.message ?? "Confira os dados do treinamento.";
  const code = issue?.code === "custom" ? issue.params?.conflict : undefined;
  if (code === "ESCALA_TRAINING_DUPLICATE_ID" || code === "ESCALA_TRAINING_OVERLAP") {
    throw new EscalaError(409, code, message);
  }
  throw new EscalaError(422, "ESCALA_TRAINING_INVALID", message);
}

function placementIndex(placements: readonly TrainingPlacement[], id: string) {
  const index = placements.findIndex(item => item.id === id);
  if (index < 0) throw new EscalaError(404, "ESCALA_TRAINING_NOT_FOUND", "Treinamento não encontrado.");
  return index;
}

export function createTrainingPlacement(placements: readonly TrainingPlacement[], raw: unknown): TrainingPlacement[] {
  return checkedRegistry([...placements, raw]);
}

/** Rescheduling keeps the record ID, official registration and origin branch. */
export function editTrainingPlacement(placements: readonly TrainingPlacement[], id: string, raw: unknown): TrainingPlacement[] {
  const index = placementIndex(placements, id);
  const update = updateSchema.safeParse(raw);
  if (!update.success) throw new EscalaError(422, "ESCALA_TRAINING_INVALID", "Confira a filial de destino e as datas do treinamento.");
  return checkedRegistry(placements.map((item, i) => i === index ? { ...item, ...update.data } : item));
}

/** Removes only the identified placement from the active registry; the caller owns audit history. */
export function cancelTrainingPlacement(placements: readonly TrainingPlacement[], id: string): TrainingPlacement[] {
  const index = placementIndex(placements, id);
  return checkedRegistry(placements.filter((_, i) => i !== index));
}

export function trainingPlacementsInRange(
  placements: readonly TrainingPlacement[], range: TrainingPeriod, exactRegistration?: string,
): TrainingPlacement[] {
  const interval = periodSchema.safeParse(range);
  if (!interval.success || exactRegistration !== undefined && !registration.safeParse(exactRegistration).success) {
    throw new EscalaError(422, "ESCALA_TRAINING_INVALID_QUERY", "Confira as datas e a matrícula da consulta.");
  }
  return placements.filter(item => (exactRegistration === undefined || item.registration === exactRegistration) && overlaps(item, interval.data));
}

export function trainingPlacementOnDate(
  placements: readonly TrainingPlacement[], exactRegistration: string, date: string,
): TrainingPlacement | undefined {
  return trainingPlacementsInRange(placements, { startDate: date, endDate: date }, exactRegistration)[0];
}
