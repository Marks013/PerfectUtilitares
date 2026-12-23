import { createHash, timingSafeEqual } from "node:crypto";
import type { Prisma } from "@/generated/prisma/client";
import { prisma } from "@/lib/prisma";
import { type EscalaActor, lockEscalaAccess, requireEscalaCapability, requireEscalaPermission } from "../access/access";
import { loadEscalaApproval } from "../approved-policy-service";
import { EscalaError } from "../errors";
import { checkWorkforceWrite } from "../workforce/global-workforce-binding";
import { compareMunicipalHolidayDraft, planMunicipalHolidayDraft } from "./municipal-holiday-draft";
import { withMunicipalHolidays } from "./municipal-holiday-projection.server";
import { stableEscalaJson } from "../operational-input-policy";
import { assertTrainingWritable, planningContext } from "../planning-context.server";
import { escalaInputSchema } from "../schema";
import { getEscala } from "../service";
import { validateSavedEscala } from "../validation/validation";
import { assertTrainingDraftUnchanged } from "../training/training-draft-guard";

const changed = () => new EscalaError(409, "ESCALA_HOLIDAY_PREVIEW_STALE", "O calendário ou a revisão mudou. Confira os feriados novamente antes de aplicar.");
async function readDraft(actor: EscalaActor, id: string, revision: number) {
  const current = await getEscala(actor, id);
  if (current.status !== "DRAFT") throw new EscalaError(409, "ESCALA_REOPEN_REQUIRED", "Reabra a publicação como rascunho antes de ajustar feriados.");
  if (current.revision !== revision) throw changed();
  return current;
}

async function project(actor: EscalaActor, current: Awaited<ReturnType<typeof readDraft>>, tx?: Prisma.TransactionClient) {
  const projected = await withMunicipalHolidays(actor.tenantId, current.input, tx);
  const impact = compareMunicipalHolidayDraft(current.input, projected);
  const context = impact.dates.length ? await planningContext(actor, current.id, current.input, tx) : current.input;
  const { input, changed: relevant, ...details } = planMunicipalHolidayDraft(current.input, impact, context);
  assertTrainingDraftUnchanged(current.input, input);
  return { input, relevant, details: { ...details, municipality: impact.municipality } };
}

function fingerprint(actor: EscalaActor, workspaceId: string, revision: number, impact: Awaited<ReturnType<typeof project>>) {
  return createHash("sha256")
    .update(stableEscalaJson([actor.tenantId, actor.userId, actor.moduleSessionId, workspaceId, revision, impact.details, impact.input]))
    .digest("hex");
}

export async function previewMunicipalHolidayDraft(actor: EscalaActor, workspaceId: string, revision: number) {
  const current = await readDraft(actor, workspaceId, revision);
  const impact = await project(actor, current);
  return {
    ...impact.details,
    ...(current.canEdit && impact.relevant && !impact.details.conflicts.length ? { impactToken: fingerprint(actor, workspaceId, revision, impact) } : {}),
  };
}

export async function applyMunicipalHolidayDraft(actor: EscalaActor, workspaceId: string, revision: number, token: string) {
  const current = await readDraft(actor, workspaceId, revision);
  requireEscalaPermission(current, "edit");
  return prisma.$transaction(
    async tx => {
      await lockEscalaAccess(tx, actor.tenantId);
      const where = { tenantId: actor.tenantId, id: workspaceId, revision, status: "DRAFT" as const };
      const row = await tx.escalaWorkspace.findFirst({ where, select: { branchCode: true, revision: true } });
      if (!row || row.branchCode !== current.input.branchCode) throw changed();
      await requireEscalaCapability(actor, "workspace.save", row.branchCode, tx);
      await requireEscalaCapability(actor, "schedule.apply", row.branchCode, tx);
      if (current.approvedPolicyVersionId) await loadEscalaApproval(actor, current.approvedPolicyVersionId, tx, current.input);
      const impact = await project(actor, current, tx);
      if (!impact.relevant || impact.details.conflicts.length) throw changed();
      const expected = fingerprint(actor, workspaceId, revision, impact);
      if (!/^[a-f0-9]{64}$/.test(token) || !timingSafeEqual(Buffer.from(token, "hex"), Buffer.from(expected, "hex"))) throw changed();
      const input = escalaInputSchema.parse(impact.input);
      if (input.trainingTransfers?.length) await assertTrainingWritable(tx, actor.tenantId, workspaceId, current.input, input, false);
      await checkWorkforceWrite(tx, actor.tenantId, current, input);
      const updatedAt = new Date();
      const nextRevision = revision + 1;
      const updated = await tx.escalaWorkspace.updateMany({ where, data: { revision: nextRevision, updatedAt } });
      if (updated.count !== 1) throw changed();
      const provenance = actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
      await tx.escalaRevision.create({
        data: {
          tenantId: actor.tenantId,
          workspaceId,
          revision: nextRevision,
          status: "DRAFT",
          input: JSON.parse(JSON.stringify(input)) as Prisma.InputJsonValue,
          createdById: actor.userId,
          approvedPolicyVersionId: current.approvedPolicyVersionId,
          ...provenance,
        },
      });
      await tx.auditLog.create({
        data: {
          userId: actor.userId,
          action: "UPDATE",
          entity: "EscalaWorkspace",
          entityId: workspaceId,
          metadata: {
            ...provenance,
            tenantId: actor.tenantId,
            previousRevision: revision,
            revision: nextRevision,
            municipalCalendar: { municipality: impact.details.municipality, dates: impact.details.dates, filledEmptyCells: impact.details.changedAssignments },
          },
        },
      });
      return { ...current, input, validation: validateSavedEscala(input), revision: nextRevision, updatedAt: updatedAt.toISOString() };
    },
    { isolationLevel: "ReadCommitted", maxWait: 5000, timeout: 15000 },
  );
}
