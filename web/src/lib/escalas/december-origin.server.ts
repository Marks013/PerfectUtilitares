import { prisma } from "@/lib/prisma";
import { EscalaError, type EscalaActor } from "./access";
import { type admitCandidateReference, selectCandidateReference } from "./candidate-reference.server";
import { admitDecemberOriginReference } from "./december-origin-reference";
import { isDecember2026Cutover } from "./planning-calendar";
import { compareCompetingRestConcentration, compareCompetingRestPresence, competingRestConcentration, competingRestCoverageZeros, preservesCompetingRestCoverage } from "./competing-rest-coverage";
import { alignPersistedCoverageTarget, compareRosterCoverage, preservesAdmittedDecemberCoverage } from "./roster-quality";
import { escalaInputSchema } from "./schema";
import type { solveEscala } from "./solver-client";
import type { EscalaInput } from "./types";

type Admission = ReturnType<typeof admitCandidateReference>;
type Calculation = Awaited<ReturnType<typeof solveEscala>>;
type DecemberFallbackReason = "FROZEN_COVERAGE_REGRESSION" | "COVERAGE_PROTECTION_LIMIT";

async function loadDecemberOrigin(actor: EscalaActor, id: string, saved: EscalaInput, context: EscalaInput, currentApprovalVerified: boolean) {
  const origin = saved.planningCalendarSource;
  if (!origin) return undefined;
  const row = await prisma.escalaWorkspace.findFirst({
    where: { id: origin.workspaceId, tenantId: actor.tenantId, branchCode: saved.branchCode },
    select: { id: true, tenantId: true, branchCode: true },
  });
  if (row && row.id !== id && row.id === origin.workspaceId && row.tenantId === actor.tenantId && row.branchCode === saved.branchCode) {
    const version = await prisma.escalaRevision.findUnique({ where: {
      tenantId_workspaceId_revision: { tenantId: actor.tenantId, workspaceId: row.id, revision: origin.revision },
    } });
    // A verified approval on the current draft permits internal use of its pinned legacy origin.
    if (version?.revision === origin.revision && (actor.admin || version.approvedPolicyVersionId || currentApprovalVerified)) {
      const source = escalaInputSchema.safeParse(version.input);
      if (source.success) return admitDecemberOriginReference(source.data, saved, context);
    }
  }
  if (!row && origin.workspaceId !== id && (actor.admin || currentApprovalVerified)) {
    const deletion = await prisma.auditLog.findFirst({
      where: { entity: "EscalaWorkspace", action: "DELETE", entityId: origin.workspaceId,
        metadata: { path: ["tenantId"], equals: actor.tenantId } },
      orderBy: { createdAt: "desc" },
      select: { metadata: true },
    });
    const revision = (deletion?.metadata as { revision?: unknown } | null | undefined)?.revision;
    // Use the current saved reference, keeping the original calendar provenance and boundary protections.
    if (typeof revision === "number" && Number.isSafeInteger(revision) && revision >= origin.revision) return undefined;
  }
  throw new EscalaError(409, "ESCALA_DECEMBER_ORIGIN_UNAVAILABLE",
    "A revisão de origem deste rascunho está indisponível. Confira a escala original antes de gerar dezembro.");
}

export async function prepareDecemberCoverage(actor: EscalaActor, id: string, saved: EscalaInput, context: EscalaInput, currentApprovalVerified: boolean) {
  if (!isDecember2026Cutover(context)) return { contextual: context };
  const aligned = alignPersistedCoverageTarget(saved, context);
  if (aligned !== context || !saved.needsRegeneration) return { contextual: aligned };
  const origin = await loadDecemberOrigin(actor, id, saved, context, currentApprovalVerified);
  return { origin, contextual: origin ? { ...context, demands: origin.demands, coverageBasis: origin.coverageBasis } : context };
}

export function admitDecemberCandidate(admitted: Admission, origin?: EscalaInput): Admission {
  if (!origin || !admitted.input || meetsOrigin(origin, admitted.input)) return admitted;
  return { comparison: { admission: "INCOMPATIBLE", selection: "NOT_USED", reason: "FROZEN_COVERAGE_REGRESSION" } };
}

export async function calculateWithDecemberFallback(
  solve: Promise<Calculation>, reference?: EscalaInput,
): Promise<{ calculation: Calculation; fallbackReason?: DecemberFallbackReason }> {
  try {
    return { calculation: await solve };
  } catch (error) {
    if (!reference || !(error instanceof EscalaError)
      || error.code !== "ESCALA_FROZEN_COVERAGE_REGRESSION" && error.code !== "ESCALA_COVERAGE_PROTECTION_LIMIT") throw error;
    const fallbackReason = error.code === "ESCALA_COVERAGE_PROTECTION_LIMIT" ? "COVERAGE_PROTECTION_LIMIT" : "FROZEN_COVERAGE_REGRESSION";
    return { fallbackReason, calculation: { status: "FEASIBLE", assignments: reference.assignments, wallTimeSeconds: 0,
      message: fallbackReason === "COVERAGE_PROTECTION_LIMIT"
        ? "A quantidade de faixas protegidas excedeu o limite do cálculo. Mantivemos a proposta anterior verificada."
        : "A proposta anterior verificada preserva a cobertura de dezembro." } };
  }
}

export function selectDecemberCandidate(admitted: Admission, candidate: EscalaInput, saved: EscalaInput, origin?: EscalaInput,
  fallbackReason?: DecemberFallbackReason, protectedRestSpacing = false) {
  if (!origin) {
    if (admitted.input && isDecember2026Cutover(candidate) && candidate.generationMode !== "HOURS_ONLY"
      && compareCompetingRestConcentration(competingRestConcentration(admitted.input), competingRestConcentration(candidate)) > 0
      && preservesCompetingRestCoverage(competingRestCoverageZeros(admitted.input), competingRestCoverageZeros(candidate))) {
      return { input: candidate, comparison: { admission: "ADMITTED" as const, selection: "CANDIDATE_SELECTED" as const, reason: "REST_CONCENTRATION_IMPROVED" } };
    }
    if (protectedRestSpacing && admitted.input) {
      const current = competingRestCoverageZeros(candidate);
      const previous = competingRestCoverageZeros(admitted.input);
      const improvement = compareCompetingRestPresence(current, previous);
      if (!preservesAdmittedDecemberCoverage(compareRosterCoverage(saved, admitted.input, saved, "DECEMBER_PRESENCE_PRIORITY"))
        || !preservesCompetingRestCoverage(current, previous) || improvement < 0) {
        return { input: candidate, comparison: { admission: "INCOMPATIBLE" as const, selection: "NOT_USED" as const, reason: "DECEMBER_PRESENCE_PROTECTED" } };
      }
      return selectCandidateReference(admitted, candidate, saved, "DECEMBER_PRESENCE_PRIORITY", improvement > 0 ? "PREVIOUS" : "TIE");
    }
    return selectCandidateReference(admitted, candidate, saved);
  }
  if (!fallbackReason && meetsOrigin(origin, candidate)) return selectCandidateReference(admitted, candidate, origin, "DECEMBER_DEMAND");
  if (admitted.input) return { input: admitted.input, comparison: { ...admitted.comparison,
    selection: "REFERENCE_RETAINED" as const, reason: fallbackReason ?? "FROZEN_COVERAGE_REGRESSION" } };
  throw new EscalaError(422, "ESCALA_FROZEN_COVERAGE_REGRESSION",
    "A proposta perdeu cobertura em relação à referência de dezembro. O rascunho salvo foi preservado.");
}

function meetsOrigin(origin: EscalaInput, candidate: EscalaInput): boolean {
  return preservesAdmittedDecemberCoverage(compareRosterCoverage(origin, candidate, origin, "DECEMBER_DEMAND"));
}
