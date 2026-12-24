import type { ModelFields } from "@/lib/db";
import { EscalaError, type EscalaActor } from "../access/access";
import { escalaInputSchema } from "../schema";
import type { EscalaInput, EscalaWorkspace } from "../types";

export function actorProvenance(actor: EscalaActor) {
  return actor.moduleSessionId ? { accessChannel: "ESCALAS_USERNAME_ONLY", moduleSessionId: actor.moduleSessionId } : {};
}

export function snapshotJson(input: EscalaInput): ModelFields["EscalaRevision"]["input"] {
  return JSON.parse(JSON.stringify(input)) as ModelFields["EscalaRevision"]["input"];
}

export function parseEscalaInput(value: unknown): EscalaInput {
  const parsed = escalaInputSchema.safeParse(value);
  if (!parsed.success)
    throw new EscalaError(
      400,
      "ESCALA_INVALID_INPUT",
      parsed.error.issues
        .slice(0, 8)
        .map(issue => `${issue.path.join(".")}: ${issue.message}`)
        .join("; "),
    );
  return parsed.data;
}

export function assertRevision(workspace: EscalaWorkspace, expectedRevision: number) {
  if (workspace.revision !== expectedRevision)
    throw new EscalaError(409, "ESCALA_STALE_REVISION", "A versão da proposta mudou. Recarregue a escala e gere uma nova análise.");
}
