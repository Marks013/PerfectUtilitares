import { z } from "zod";
import { branchPermission, requireEscalaCapability, requireEscalaPermission } from "@/lib/escalas/access/access";
import { parseEscalaInput, rebaseEscalaApproval, saveEscala, validateEscalaOperational } from "@/lib/escalas/workspace/service";
import { validateEscala } from "@/lib/escalas/validation/validation";
import { escalaCommandRoute } from "../command-route";
import { id, version } from "../fields";
import { escalaJson } from "../http";

export const runtime = "nodejs";
export const maxDuration = 120;

const schema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("APPLY_PROPOSAL"), ...version, input: z.unknown(), proposalProof: z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal("ADMIN_REBASE"), ...version, approvedPolicyVersionId: id }),
  z.object({ action: z.literal("SAVE"), ...version, input: z.unknown() }).strict(),
  z.object({ action: z.literal("VALIDATE"), input: z.unknown(), id: id.optional(), expectedRevision: version.expectedRevision.optional() }).strict(),
]);

/** Grava, confere ou troca a configuração do rascunho. */
export const POST = escalaCommandRoute({
  schema,
  async run(_request, actor, data) {
    switch (data.action) {
      case "APPLY_PROPOSAL":
        return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, parseEscalaInput(data.input), false, { proposalProof: data.proposalProof }));
      case "ADMIN_REBASE":
        return escalaJson(await rebaseEscalaApproval(actor, data.id, data.expectedRevision, data.approvedPolicyVersionId));
      case "SAVE":
        return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, parseEscalaInput(data.input)));
      case "VALIDATE": {
        const input = parseEscalaInput(data.input);
        if (data.id && data.expectedRevision) return escalaJson(await validateEscalaOperational(actor, data.id, data.expectedRevision, input));
        await requireEscalaCapability(actor, "settings.manage");
        requireEscalaPermission(await branchPermission(actor, input.branchCode), "edit");
        return escalaJson(validateEscala(input));
      }
    }
  },
});
