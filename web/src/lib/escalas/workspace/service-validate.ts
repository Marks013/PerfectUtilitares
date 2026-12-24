import { db } from "@/lib/db";
import { EscalaError, type EscalaActor } from "../access/access";
import { validateSavedEscala } from "../validation/validation";
import { hasSplitMonthlyWeek } from "../calendar/planning-calendar";
import { publishedPlanningContext } from "../calendar/continuity";
import { readPublishedPlanningPeers } from "./planning-context.server";
import type { EscalaInput } from "../types";
import { materializeManualShiftOverrides } from "../shift-catalog/manual-override";
import { requireEscalaCapability } from "../access/access";
import { loadEscalaApproval } from "../policy/approved-policy-service";
import { assertEscalaOperationalInput } from "../policy/operational-input-policy";
import { ESCALA_CAPABILITIES, decideEscalaPermission } from "../access/permissions";
import { preserveManualAbsences } from "../roster/manual-absence";
import { preservesClosedHolidayRestApprovals } from "../holidays/holiday-rest-approval";
import { closedHolidayCompletionBaseline } from "../calendar/closed-holiday-assignments";
import { assertRevision } from "./service-shared";
import { getEscala } from "./service-read";

export async function validateEscalaOperational(actor: EscalaActor, id: string, expectedRevision: number, input: EscalaInput) {
  const current = await getEscala(actor, id);
  assertRevision(current, expectedRevision);
  if (!preservesClosedHolidayRestApprovals(current.input.assignments, input.assignments))
    throw new EscalaError(403, "ESCALA_HOLIDAY_REST_ADMIN_ONLY", "Confira a exceção de folga pelo rascunho salvo.");
  const context = await requireEscalaCapability(actor, "workspace.save", current.input.branchCode);
  preserveManualAbsences(current.input, input);
  if (!actor.admin) {
    if (current.approvedPolicyVersionId) await loadEscalaApproval(actor, current.approvedPolicyVersionId, db, current.input);
    const baseline = current.status === "DRAFT" ? closedHolidayCompletionBaseline(current.input, input) : current.input;
    if (baseline !== current.input) await requireEscalaCapability(actor, "schedule.apply", current.input.branchCode);
    assertEscalaOperationalInput(
      baseline,
      input,
      ESCALA_CAPABILITIES.filter(capability => decideEscalaPermission(context, capability).allowed),
    );
  }
  const prepared = materializeManualShiftOverrides(input);
  const saved = current.input;
  if (
    current.status === "DRAFT" &&
    hasSplitMonthlyWeek(saved) &&
    prepared.branchCode === saved.branchCode &&
    prepared.startDate === saved.startDate &&
    prepared.endDate === saved.endDate &&
    prepared.planningWeekStartsOn === saved.planningWeekStartsOn &&
    prepared.periodMode === saved.periodMode
  ) {
    const peers = await readPublishedPlanningPeers(actor, id, saved);
    return validateSavedEscala(publishedPlanningContext(prepared, peers, peers));
  }
  return validateSavedEscala(prepared);
}
