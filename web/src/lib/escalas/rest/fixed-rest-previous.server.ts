import { prisma } from "@/lib/prisma";
import { EscalaError, type EscalaActor } from "../access/access";
import { fixedRestChanges } from "./fixed-rest-summary";
import { escalaInputSchema } from "../schema";
import { getEscala } from "../service";

/**
 * Informational comparison for the publication panel: fixed rest and holiday rest of this planning against the
 * latest published month of the same branch. Read access to the planning is enough; nothing is written or blocked.
 */
export async function readFixedRestChangesSincePrevious(actor: EscalaActor, id: string, revision: number) {
  const workspace = await getEscala(actor, id);
  if (workspace.revision !== revision)
    throw new EscalaError(409, "ESCALA_STALE_REVISION", "A versão da proposta mudou. Recarregue a escala antes de comparar.");
  const { branchCode, startDate } = workspace.input;
  const previous = await prisma.escalaWorkspace.findFirst({
    where: { tenantId: actor.tenantId, branchCode, id: { not: id }, endDate: { lt: startDate }, revisions: { some: { status: "PUBLISHED" } } },
    orderBy: { endDate: "desc" },
    select: { id: true, startDate: true, endDate: true },
  });
  if (!previous) return { previous: null };
  const published = await prisma.escalaRevision.findFirst({
    where: { tenantId: actor.tenantId, workspaceId: previous.id, status: "PUBLISHED" },
    orderBy: { revision: "desc" },
    select: { input: true },
  });
  const parsed = escalaInputSchema.safeParse(published?.input);
  if (!parsed.success) return { previous: null };
  return { previous: { startDate: previous.startDate, endDate: previous.endDate }, changes: fixedRestChanges(parsed.data, workspace.input) };
}
