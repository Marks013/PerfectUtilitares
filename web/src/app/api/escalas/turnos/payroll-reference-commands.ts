import type { z } from "zod";
import type { EscalaActor } from "@/lib/escalas/access/access";
import { applyPayrollReferencesCommand, previewPayrollReferencesCommand } from "@/lib/escalas/shift-catalog/payroll-reference-contracts";
import { applyPayrollReferences, previewPayrollReferences } from "@/lib/escalas/shift-catalog/payroll-reference-copy";
import { escalaJson } from "../http";

/** Cópia das referências de horário da folha: prévia e aplicação confirmada. */
export const payrollReferenceCommands = [previewPayrollReferencesCommand, applyPayrollReferencesCommand] as const;

export async function runPayrollReferenceCommand(actor: EscalaActor, data: z.infer<(typeof payrollReferenceCommands)[number]>) {
  if (data.action === "PREVIEW_PAYROLL_REFERENCES")
    return escalaJson(await previewPayrollReferences(actor, data.supplements, data.includeValidator, data.fpre113));
  return escalaJson(await applyPayrollReferences(actor, data.supplements, data.includeValidator, data.previewId, data.fpre113));
}
