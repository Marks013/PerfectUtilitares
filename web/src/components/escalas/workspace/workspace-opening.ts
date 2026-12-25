import { missingClosedHolidayAssignments } from "@/lib/escalas/calendar/closed-holiday-assignments";
import { isOperationallyReusable } from "@/lib/escalas/generation/roster-quality";
import type { EscalaApprovedCreationMetadata } from "@/lib/escalas/access/access-contracts";
import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import type { EscalaAssignment, EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { parseSavedWorkspace } from "../plan/draft-persistence";
import type { GenerationOperation } from "./generation-operation";
import { requestMassGeneration } from "./mass-generation";
import type { GeneratedProposal } from "./generated-proposal";
import { operationalCommand } from "./operational-client";
import { EscalaRequestError, invalidatesCandidate, solverProblem, toEscalaProblem, type EscalaProblem } from "./workspace-feedback-model";
import { sameWorkspacePeriod } from "./workspace-navigation";

const markKey = (day: { employeeId: string; date: string }) => `${day.employeeId}\0${day.date}`;
const markSignature = (day: EscalaAssignment) =>
  JSON.stringify([day.kind, day.shiftId, day.locked, day.absenceSource, day.absenceReason, day.monthlyCarry, day.carriedHolidayRest]);
const needsPreview = ({ input, validation }: EscalaWorkspace) =>
  input.employees.some(isEscalaPlanningParticipant) &&
  (input.needsRegeneration || validation.issues.some(issue => issue.code === "DAY_PENDING" || issue.code === "SCENARIO_OUTDATED"));

/** One explicit opening. Writes only when a preview needs the revision-bound holidays first. */
export async function prepareOpenedPlanning(
  workspace: EscalaWorkspace,
  {
    signal,
    isCurrent,
    canFill,
    canGenerate,
    post,
    onFilling,
    onSaved,
    onPreview,
    onContinuityProblem,
    setNotice,
  }: {
    signal: AbortSignal;
    isCurrent: () => boolean;
    canFill: (workspace: EscalaWorkspace) => boolean;
    canGenerate: (workspace: EscalaWorkspace) => boolean;
    post: <T>(body: Record<string, unknown>, signal: AbortSignal) => Promise<T>;
    onFilling: () => void;
    onSaved: (workspace: EscalaWorkspace) => void;
    onPreview: (workspace: EscalaWorkspace) => Promise<void>;
    onContinuityProblem?: (problem: EscalaProblem) => void;
    setNotice: (message: string) => void;
  },
): Promise<boolean> {
  const current = () => isCurrent() && !signal.aborted;
  if (!current() || workspace.status !== "DRAFT" || !workspace.canEdit || workspace.workforce?.needsSync) return false;
  const inheritance = (workspace as EscalaApprovedCreationMetadata).monthlyInheritance;
  if (inheritance?.status === "REVIEW" && inheritance.continuityConflicts?.length && onContinuityProblem) {
    onContinuityProblem({
      tone: "warning",
      outcome: "not-generated",
      message: "Rascunho criado. Confira as semanas que cruzam a virada do mês.",
      explanation: "A grade inicial foi preservada. Use o atalho de cada aviso para conferir a pessoa e a data na Grade.",
      conflicts: inheritance.continuityConflicts,
    });
    return true;
  }
  const missing = missingClosedHolidayAssignments(workspace.input);
  let saved = workspace;
  if (missing.length && !(needsPreview(workspace) && canGenerate(workspace))) {
    // Opening alone never writes a revision. The ordinary edit flow adds these marks to the next save.
    setNotice(
      `Há ${missing.length === 1 ? "1 marcação" : `${missing.length} marcações`} de feriado fechado a completar. Elas serão gravadas junto com a próxima alteração do rascunho.`,
    );
    return true;
  }
  if (missing.length) {
    if (!canFill(workspace)) {
      setNotice("Há feriados fechados sem marcação. A prévia automática aguarda a confirmação por uma conta com permissão de edição da grade.");
      return true;
    }
    onFilling();
    const input = { ...workspace.input, assignments: [...workspace.input.assignments, ...missing] };
    const response = await post<unknown>(
      { action: "SAVE", id: workspace.id, expectedRevision: workspace.revision, input },
      AbortSignal.any([signal, AbortSignal.timeout(30_000)]),
    );
    if (!current()) return true;
    saved = parseSavedWorkspace(response);
    const confirmed = new Map(saved.input.assignments.map(day => [markKey(day), markSignature(day)]));
    if (
      saved.id !== workspace.id ||
      saved.revision !== workspace.revision + 1 ||
      saved.status !== "DRAFT" ||
      !sameWorkspacePeriod(saved.input, workspace.input) ||
      saved.input.periodMode !== input.periodMode ||
      saved.input.planningWeekStartsOn !== input.planningWeekStartsOn ||
      confirmed.size !== input.assignments.length ||
      input.assignments.some(day => confirmed.get(markKey(day)) !== markSignature(day))
    ) {
      throw new EscalaRequestError(
        "ESCALA_SAVE_UNCERTAIN",
        409,
        "O preenchimento dos feriados não foi confirmado. Abra a revisão atual antes de gerar a prévia.",
      );
    }
    onSaved(saved);
  }
  if (!current()) return true;
  if ((needsPreview(workspace) || needsPreview(saved)) && canGenerate(saved)) {
    await onPreview(saved);
    return true;
  }
  if (!missing.length) return false;
  setNotice("Feriados fechados preenchidos. As demais marcações do rascunho foram mantidas.");
  return true;
}

export type PreviewContext = { workspaceId: string; revision: number; input: EscalaInput };
export type StoredPreview = PreviewContext & { proposal: GeneratedProposal };

type ProvedProposal = GeneratedProposal & { proposalProof: string };

/** Saves a server-proved proposal; the server checks the proof and the revision again. */
export async function saveProposal({
  target,
  proposal,
  signal,
  isCurrent,
  onSaved,
  setNotice,
}: {
  target: EscalaWorkspace;
  proposal: ProvedProposal;
  signal: AbortSignal;
  isCurrent: () => boolean;
  onSaved: (workspace: EscalaWorkspace) => void;
  setNotice: (message: string) => void;
}) {
  const result = await operationalCommand(
    { action: "APPLY_PROPOSAL", id: target.id, expectedRevision: target.revision, input: proposal.proposalInput, proposalProof: proposal.proposalProof },
    signal,
  );
  if (!isCurrent()) return;
  onSaved(result);
  setNotice(`Proposta aplicada e salva na revisão ${result.revision}. Nenhuma publicação foi realizada.`);
}

/** The manual and opening flows use the same solver, cancellation, and stale-response checks. */
export async function previewSavedPlanning({
  saved,
  signal,
  isCurrent,
  sameContext,
  previous,
  post,
  operation,
  onSolving,
  onCandidate,
  onProblem,
  onApply,
  automatic = false,
}: {
  saved: EscalaWorkspace;
  signal: AbortSignal;
  isCurrent: () => boolean;
  sameContext: (context: PreviewContext) => boolean;
  previous?: StoredPreview | null;
  post: Parameters<typeof requestMassGeneration>[0]["post"];
  operation: GenerationOperation;
  onSolving: () => void;
  onCandidate: (preview: StoredPreview, restored: boolean) => void;
  onProblem: (issue: EscalaProblem | null) => void;
  /** Saves a fresh proposal without asking; only the creation of a planning passes it. */
  onApply?: (proposal: ProvedProposal) => Promise<void>;
  /** Preview run right after opening a month: a clock missing for one person is reported as a notice, not thrown. */
  automatic?: boolean;
}) {
  const context = { workspaceId: saved.id, revision: saved.revision, input: structuredClone(saved.input) };
  const current = () => isCurrent() && sameContext(context);
  if (!current()) return;
  const restorePrevious = () => {
    if (previous && sameContext(previous)) onCandidate(previous, true);
  };
  const reference =
    previous && sameContext(previous) && previous.proposal.candidateReceipt
      ? { input: previous.proposal.proposalInput, receipt: previous.proposal.candidateReceipt }
      : undefined;
  let fresh: GeneratedProposal | undefined;
  try {
    const result = await requestMassGeneration({
      workspace: saved,
      input: saved.input,
      dirty: false,
      comparisonReference: reference,
      signal,
      isCurrent: current,
      post,
      operation,
      onSaved: () => {},
      onSolving,
    });
    if (!result || !current()) return;
    if (["OPTIMAL", "FEASIBLE"].includes(result.result.status)) {
      onCandidate({ ...context, proposal: result }, false);
      fresh = result;
    } else {
      const { status, message, conflicts, rejectionEvidence, outcome } = result.result;
      restorePrevious();
      onProblem(solverProblem(status, message, conflicts, rejectionEvidence, outcome));
    }
  } catch (cause) {
    if (!current()) return;
    if (!invalidatesCandidate(cause)) restorePrevious();
    if (automatic && cause instanceof EscalaRequestError && cause.code === "ESCALA_REST_ONLY_CLOCK_REQUIRED") {
      onProblem(toEscalaProblem(cause, "Abrindo o planejamento da filial…"));
      return;
    }
    throw cause;
  }
  // Same bar as the server's own completion of a new month; anything less stays on screen for review.
  const proposalProof = fresh?.proposalProof;
  if (onApply && fresh && proposalProof && isOperationallyReusable(fresh.validation) && current()) await onApply({ ...fresh, proposalProof });
}
