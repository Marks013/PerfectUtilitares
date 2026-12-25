import { z } from "zod";
import type { EscalaActor } from "@/lib/escalas/access/access";
import { PAYROLL_REFERENCE_MAX_CODE } from "@/lib/escalas/shift-catalog/domain";
import { applyTurnoSwap, previewTurnoSwap } from "@/lib/escalas/shift-catalog/swap";
import { escalaJson } from "../http";
import { catalogCode, clockDate, id, previewId, revision } from "./fields";

const assignableCode = z.union([catalogCode, z.number().int().min(1).max(PAYROLL_REFERENCE_MAX_CODE)]);
const swapCore = {
  workspaceId: id,
  expectedRevision: revision,
  employeeId: id,
  catalogCode: assignableCode.optional(),
  restoreReference: z.literal(true).optional(),
  effectiveFrom: clockDate,
  effectiveUntil: clockDate.optional(),
};
const validSwapSelection = (value: { restoreReference?: true; catalogCode?: number; effectiveUntil?: string }) =>
  value.restoreReference ? value.catalogCode === undefined && value.effectiveUntil !== undefined : value.catalogCode !== undefined;
const preview = z
  .object({ action: z.literal("PREVIEW_SWAP"), ...swapCore })
  .strict()
  .refine(validSwapSelection);
const apply = z
  .object({ action: z.literal("APPLY_SWAP"), ...swapCore, previewId, confirm: z.literal(true) })
  .strict()
  .refine(validSwapSelection);

/** Troca do horário de um colaborador: prévia e aplicação confirmada. */
export const swapCommands = [preview, apply] as const;

export async function runSwapCommand(actor: EscalaActor, data: z.infer<(typeof swapCommands)[number]>) {
  if (data.action === "PREVIEW_SWAP") return escalaJson(await previewTurnoSwap(actor, data));
  return escalaJson(await applyTurnoSwap(actor, data));
}
