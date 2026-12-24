import { z } from "zod";
import { keepEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-keep";
import { previewEscalaWorkforceDraft, syncEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-sync";
import { escalaCommandRoute } from "../command-route";
import { version } from "../fields";
import { escalaJson } from "../http";

export const runtime = "nodejs";
export const maxDuration = 120;

const scope = z.enum(["ALL", "ABSENCES"]).optional();
const schema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("PREVIEW_WORKFORCE_SYNC"), ...version, scope }),
  z.strictObject({ action: z.literal("KEEP_WORKFORCE_DRAFT"), ...version }),
  z.strictObject({ action: z.literal("SYNC_WORKFORCE"), ...version, previewProof: z.string().min(1).max(4096), scope }),
]);

/** Leva as mudanças da equipe para o rascunho, ou registra que ele fica como está. */
export const POST = escalaCommandRoute({
  schema,
  async run(_request, actor, data) {
    switch (data.action) {
      case "PREVIEW_WORKFORCE_SYNC":
        return escalaJson({ preview: await previewEscalaWorkforceDraft(actor, data.id, data.expectedRevision, data.scope) });
      case "KEEP_WORKFORCE_DRAFT":
        return escalaJson(await keepEscalaWorkforceDraft(actor, data.id, data.expectedRevision));
      case "SYNC_WORKFORCE":
        return escalaJson(await syncEscalaWorkforceDraft(actor, data.id, data.expectedRevision, data.previewProof, data.scope));
    }
  },
});
