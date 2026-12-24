import { canonicalBranchCode } from "@/lib/escalas/branch/branch-code";
import { addDays, isDate } from "@/lib/escalas/dates";
import { z } from "zod";

const day = z.string().refine(isDate);
const count = z.number().int().nonnegative();
const editableDay = z.object({
  date: day,
  kind: z.enum(["OFF", "WORK"]),
  currentShiftId: z.string().min(1).optional(),
  shifts: z.array(z.object({ id: z.string().min(1), label: z.string().min(1) })),
});
const previewSchema = z.object({
  branchCode: z.string().min(1),
  destinationBranchCode: z.string().min(1),
  startDate: day,
  endDate: day,
  returnDate: day,
  sourceDrafts: count,
  destinationDrafts: count,
  editableAssignments: count,
  conflicts: z.array(z.object({ code: z.string(), message: z.string(), date: day.optional() })),
  confirmationToken: z.string().min(1).optional(),
  cancelTransferId: z.string().min(1).optional(),
  cancellationToken: z.string().min(1).optional(),
  editableDays: z.array(editableDay).optional(),
  updateToken: z.string().min(1).optional(),
});
const confirmationSchema = z.object({ transferId: z.string().min(1), updatedDrafts: count });
const errorSchema = z.object({ error: z.object({ message: z.string() }) });
export type TrainingTransferPreview = z.infer<typeof previewSchema>;
export type TrainingTransferConfirmation = z.infer<typeof confirmationSchema>;
export type TrainingTransferFields = Pick<TrainingTransferPreview, "destinationBranchCode" | "startDate" | "endDate">;
type TrainingTransferRequest = TrainingTransferFields & { branchCode: string; registration: string };
export type TrainingManagementRequest = TrainingTransferRequest & { transferId: string };
export type TrainingDayChange = { date: string; kind: "OFF" } | { date: string; kind: "WORK"; shiftId: string };
export type TrainingEditableDay = z.infer<typeof editableDay>;
type TrainingTransferAction = { action: "CONFIRM"; confirmationToken: string } | { action: "CANCEL"; confirmationToken: string; transferId: string };
type TrainingPayload =
  | TrainingTransferRequest
  | (TrainingTransferRequest & TrainingTransferAction)
  | (TrainingManagementRequest & ({ action: "LOOKUP" } | { changes: TrainingDayChange[]; action?: "UPDATE"; confirmationToken?: string }));

function normalizedCommand<T extends TrainingTransferRequest>(command: T): T {
  return {
    ...command,
    branchCode: canonicalBranchCode(command.branchCode),
    destinationBranchCode: canonicalBranchCode(command.destinationBranchCode),
  };
}

async function requestTrainingTransfer(payload: TrainingPayload, signal: AbortSignal, fallback: string): Promise<unknown> {
  const response = await fetch("/api/escalas/workforce/training-preview", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload),
    signal,
    cache: "no-store",
  }).catch(() => {
    throw new Error(fallback);
  });
  const raw: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const error = errorSchema.safeParse(raw);
    throw new Error(response.status < 500 && error.success ? error.data.error.message : fallback);
  }
  return raw;
}

export async function previewTrainingTransfer(command: TrainingTransferRequest, signal: AbortSignal): Promise<TrainingTransferPreview> {
  const payload = normalizedCommand(command);
  const raw = await requestTrainingTransfer(payload, signal, "Não foi possível conferir a realocação. Nenhuma movimentação foi gravada.");
  const result = previewSchema.safeParse(raw);
  if (
    !result.success ||
    result.data.branchCode !== payload.branchCode ||
    result.data.destinationBranchCode !== payload.destinationBranchCode ||
    result.data.startDate !== payload.startDate ||
    result.data.endDate !== payload.endDate ||
    result.data.returnDate !== addDays(result.data.endDate, 1)
  ) {
    throw new Error("A resposta não corresponde à realocação solicitada. Confira novamente.");
  }
  return result.data;
}

async function updateTrainingTransfer(
  command: TrainingTransferRequest,
  action: TrainingTransferAction,
  signal: AbortSignal,
): Promise<TrainingTransferConfirmation> {
  const fallback =
    action.action === "CONFIRM"
      ? "Não foi possível verificar o resultado da confirmação. Recarregue os rascunhos antes de tentar novamente."
      : "Não foi possível verificar se a realocação foi desfeita. Recarregue os rascunhos.";
  const result = confirmationSchema.safeParse(
    await requestTrainingTransfer(
      {
        ...normalizedCommand(command),
        ...action,
      },
      signal,
      fallback,
    ),
  );
  if (!result.success || (action.action === "CANCEL" && result.data.transferId !== action.transferId)) throw new Error(fallback);
  return result.data;
}

export function confirmTrainingTransfer(command: TrainingTransferRequest, confirmationToken: string, signal: AbortSignal) {
  return updateTrainingTransfer(command, { action: "CONFIRM", confirmationToken }, signal);
}

export function cancelTrainingTransfer(command: TrainingTransferRequest, transferId: string, cancellationToken: string, signal: AbortSignal) {
  return updateTrainingTransfer(command, { action: "CANCEL", confirmationToken: cancellationToken, transferId }, signal);
}

function parseManagementPreview(raw: unknown, command: TrainingManagementRequest, coversSegment: boolean) {
  const result = previewSchema.safeParse(raw);
  if (
    !result.success ||
    result.data.branchCode !== command.branchCode ||
    result.data.destinationBranchCode !== command.destinationBranchCode ||
    (coversSegment
      ? result.data.startDate > command.startDate || result.data.endDate < command.endDate
      : result.data.startDate !== command.startDate || result.data.endDate !== command.endDate) ||
    result.data.returnDate !== addDays(result.data.endDate, 1) ||
    (result.data.cancelTransferId !== undefined && result.data.cancelTransferId !== command.transferId) ||
    result.data.editableDays?.some(day => day.date < result.data.startDate || day.date > result.data.endDate)
  ) {
    throw new Error("A resposta não corresponde à realocação selecionada. Recarregue o planejamento.");
  }
  return result.data;
}

export async function lookupTrainingTransfer(command: TrainingManagementRequest, signal: AbortSignal) {
  const payload = normalizedCommand(command);
  return parseManagementPreview(
    await requestTrainingTransfer({ ...payload, action: "LOOKUP" }, signal, "Não foi possível consultar esta realocação. Nenhuma alteração foi gravada."),
    payload,
    true,
  );
}

export async function previewTrainingChanges(command: TrainingManagementRequest, changes: TrainingDayChange[], signal: AbortSignal) {
  const payload = normalizedCommand(command);
  return parseManagementPreview(
    await requestTrainingTransfer({ ...payload, changes }, signal, "Não foi possível conferir a alteração. Nenhuma alteração foi gravada."),
    payload,
    false,
  );
}

export async function updateTrainingChanges(command: TrainingManagementRequest, changes: TrainingDayChange[], confirmationToken: string, signal: AbortSignal) {
  const fallback = "Não foi possível verificar se a alteração foi gravada. Recarregue os rascunhos antes de tentar novamente.";
  const result = confirmationSchema.safeParse(
    await requestTrainingTransfer(
      {
        ...normalizedCommand(command),
        changes,
        action: "UPDATE",
        confirmationToken,
      },
      signal,
      fallback,
    ),
  );
  if (!result.success || result.data.transferId !== command.transferId) throw new Error(fallback);
  return result.data;
}
