import { and, db } from "@/lib/db";
import { EscalaError, type EscalaActor } from "../access/access";
import { fixedRestChanges } from "./fixed-rest-summary";
import { escalaInputSchema } from "../schema";
import { getEscala } from "../workspace/service";

/**
 * Informational comparison for the publication panel: fixed rest and holiday rest of this planning against the
 * latest published month of the same branch. Read access to the planning is enough; nothing is written or blocked.
 */
export async function readFixedRestChangesSincePrevious(actor: EscalaActor, id: string, revision: number) {
  const workspace = await getEscala(actor, id);
  if (workspace.revision !== revision)
    throw new EscalaError(409, "ESCALA_STALE_REVISION", "A versão da proposta mudou. Recarregue a escala antes de comparar.");
  const { branchCode, startDate } = workspace.input;
  const orm = db.orm.public;
  const previous = await orm.EscalaWorkspace.where(plan =>
    and(
      plan.tenantId.eq(actor.tenantId),
      plan.branchCode.eq(branchCode),
      plan.id.neq(id),
      plan.endDate.lt(startDate),
      plan.revisions.some(version => version.status.eq("PUBLISHED")),
    ),
  )
    .orderBy(plan => plan.endDate.desc())
    .select("id", "startDate", "endDate")
    .first();
  if (!previous) return { previous: null };
  const published = await orm.EscalaRevision.where({ tenantId: actor.tenantId, workspaceId: previous.id, status: "PUBLISHED" })
    .orderBy(version => version.revision.desc())
    .select("input")
    .first();
  const parsed = escalaInputSchema.safeParse(published?.input);
  if (!parsed.success) return { previous: null };
  return { previous: { startDate: previous.startDate, endDate: previous.endDate }, changes: fixedRestChanges(parsed.data, workspace.input) };
}
