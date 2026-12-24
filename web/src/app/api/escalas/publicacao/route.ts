import { z } from "zod";
import { reopenEscalaPublication } from "@/lib/escalas/workspace/reopen-publication";
import { getEscala, saveEscala } from "@/lib/escalas/workspace/service";
import { escalaCommandRoute } from "../command-route";
import { version } from "../fields";
import { escalaJson } from "../http";

export const runtime = "nodejs";
export const maxDuration = 120;

const schema = z.discriminatedUnion("action", [
  z.object({ action: z.literal("PUBLISH"), ...version }).strict(),
  z.strictObject({ action: z.literal("REOPEN_PUBLICATION"), ...version }),
]);

/** Publica a revisão salva ou reabre a publicação como rascunho. */
export const POST = escalaCommandRoute({
  schema,
  async run(_request, actor, data) {
    switch (data.action) {
      case "PUBLISH": {
        const current = await getEscala(actor, data.id);
        return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, current.input, true));
      }
      case "REOPEN_PUBLICATION":
        return escalaJson(await reopenEscalaPublication(actor, data.id, data.expectedRevision));
    }
  },
});
