import { z } from "zod";
import { defaultNewEscalaWorkBlocks } from "@/lib/escalas/policy/creation-policy-defaults";
import { completeMonthlyDraft } from "@/lib/escalas/monthly/monthly-completion.server";
import { createEscala, createEscalaApproved, createEscalaMonth, parseEscalaInput, upgradeEscalaCalendar } from "@/lib/escalas/workspace/service";
import { escalaCommandRoute } from "../command-route";
import { id, version } from "../fields";
import { escalaJson } from "../http";

export const runtime = "nodejs";
export const maxDuration = 120;

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("CREATE"), input: z.unknown() }).strict(),
  z.object({ action: z.literal("UPGRADE_CALENDAR"), ...version }).strict(),
  z.strictObject({ action: z.literal("CREATE_APPROVED"), approvedPolicyVersionId: id }),
  z.strictObject({
    action: z.literal("CREATE_MONTH"),
    branchCode: z.string().trim().min(1).max(40),
    month: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/),
    periodMode: z.enum(["CALENDAR_MONTH", "PAYROLL_21_20"]).optional(),
    branchName: z.string().trim().min(1).max(160).optional(),
    approvedPolicyVersionId: id.optional(),
    clockOrigin: z.enum(["BASE", "PREVIOUS"]).optional(),
  }),
]);

/** Cria um planejamento: a partir dos dados, do mês, da configuração aprovada ou do calendário anterior. */
export const POST = escalaCommandRoute({
  schema,
  async run(request, actor, data) {
    switch (data.action) {
      case "CREATE":
        return escalaJson(await createEscala(actor, parseEscalaInput(defaultNewEscalaWorkBlocks(data.input))), 201);
      case "CREATE_MONTH": {
        const workspace = await createEscalaMonth(actor, data.branchCode, data.month, {
          periodMode: data.periodMode,
          branchName: data.branchName,
          approvedPolicyVersionId: data.approvedPolicyVersionId,
          clockOrigin: data.clockOrigin,
        });
        return escalaJson(await completeMonthlyDraft(actor, request, workspace), workspace.openedExisting ? 200 : 201);
      }
      case "UPGRADE_CALENDAR":
        return escalaJson(await upgradeEscalaCalendar(actor, data.id, data.expectedRevision), 201);
      case "CREATE_APPROVED":
        return escalaJson(await createEscalaApproved(actor, data.approvedPolicyVersionId), 201);
    }
  },
});
