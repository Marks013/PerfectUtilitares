import { canonicalBranchCode } from "@/lib/escalas/branch-code";
import { addDays, isDate } from "@/lib/escalas/dates";
import { z } from "zod";

const day = z.string().refine(isDate);
const count = z.number().int().nonnegative();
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
});
const confirmationSchema = z.object({ transferId: z.string().min(1), updatedDrafts: count });
const errorSchema = z.object({ error: z.object({ message: z.string() }) });
export type TrainingTransferPreview = z.infer<typeof previewSchema>;
export type TrainingTransferConfirmation = z.infer<typeof confirmationSchema>;
export type TrainingTransferFields = Pick<TrainingTransferPreview, "destinationBranchCode" | "startDate" | "endDate">;
type TrainingTransferRequest = TrainingTransferFields & { branchCode: string; registration: string };
type TrainingTransferAction =
  | { action: "CONFIRM"; confirmationToken: string }
  | { action: "CANCEL"; confirmationToken: string; transferId: string };

function normalizedCommand(command: TrainingTransferRequest): TrainingTransferRequest {
  return {
    ...command,
    branchCode: canonicalBranchCode(command.branchCode),
    destinationBranchCode: canonicalBranchCode(command.destinationBranchCode),
  };
}

async function requestTrainingTransfer(payload: TrainingTransferRequest | (TrainingTransferRequest & TrainingTransferAction),
  signal: AbortSignal, fallback: string): Promise<unknown> {
  const response = await fetch("/api/escalas/workforce/training-preview", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify(payload), signal, cache: "no-store",
  }).catch(() => { throw new Error(fallback); });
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
  if (!result.success || result.data.branchCode !== payload.branchCode
    || result.data.destinationBranchCode !== payload.destinationBranchCode
    || result.data.startDate !== payload.startDate || result.data.endDate !== payload.endDate
    || result.data.returnDate !== addDays(result.data.endDate, 1)) {
    throw new Error("A resposta não corresponde à realocação solicitada. Confira novamente.");
  }
  return result.data;
}

async function updateTrainingTransfer(command: TrainingTransferRequest, action: TrainingTransferAction,
  signal: AbortSignal): Promise<TrainingTransferConfirmation> {
  const fallback = action.action === "CONFIRM"
    ? "Não foi possível verificar o resultado da confirmação. Recarregue os rascunhos antes de tentar novamente."
    : "Não foi possível verificar se a realocação foi desfeita. Recarregue os rascunhos.";
  const result = confirmationSchema.safeParse(await requestTrainingTransfer({
    ...normalizedCommand(command), ...action,
  }, signal, fallback));
  if (!result.success || action.action === "CANCEL" && result.data.transferId !== action.transferId) throw new Error(fallback);
  return result.data;
}

export function confirmTrainingTransfer(command: TrainingTransferRequest, confirmationToken: string, signal: AbortSignal) {
  return updateTrainingTransfer(command, { action: "CONFIRM", confirmationToken }, signal);
}

export function cancelTrainingTransfer(command: TrainingTransferRequest, transferId: string, cancellationToken: string, signal: AbortSignal) {
  return updateTrainingTransfer(command, { action: "CANCEL", confirmationToken: cancellationToken, transferId }, signal);
}
