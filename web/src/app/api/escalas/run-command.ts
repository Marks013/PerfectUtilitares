import { branchPermission, requireEscalaPermission, requireEscalaCapability, type EscalaActor } from "@/lib/escalas/access/access";
import {
  createEscala,
  createEscalaApproved,
  createEscalaMonth,
  addEscalaEmployee,
  removeEscalaEmployee,
  changeEscalaAbsence,
  rebaseEscalaApproval,
  validateEscalaOperational,
  generateEscala,
  getEscala,
  parseEscalaInput,
  saveEscala,
  upgradeEscalaCalendar,
} from "@/lib/escalas/service";
import { validateEscala } from "@/lib/escalas/validation/validation";
import { reopenEscalaPublication } from "@/lib/escalas/reopen-publication";
import { previewEscalaWorkforceDraft, syncEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-sync";
import { keepEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-keep";
import {
  solveOwner,
  startGenerationOperation,
  runGenerationOperation,
  cancelGenerationOperation,
  generationOperationStatus,
} from "@/lib/escalas/solver/solve-operations";
import { escalaJson } from "./http";
import { defaultNewEscalaWorkBlocks } from "@/lib/escalas/creation-policy-defaults";
import { completeMonthlyDraft } from "@/lib/escalas/monthly/monthly-completion.server";
import { changeClosedHolidayRest } from "@/lib/escalas/holidays/holiday-rest-approval.server";
import { setStandingHolidayRest, setStandingHolidayRestAll } from "@/lib/escalas/holidays/holiday-rest-standing.server";
import type { EscalaCommand } from "./commands";

/** One saved-workspace action of POST /api/escalas. Access, origin, size and rate limits are checked by the route. */
export async function runEscalaCommand(request: Request, actor: EscalaActor, data: EscalaCommand) {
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
    case "APPLY_PROPOSAL":
      return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, parseEscalaInput(data.input), false, { proposalProof: data.proposalProof }));
    case "ADD_EMPLOYEE":
      return escalaJson(await addEscalaEmployee(actor, data.id, data.expectedRevision, data));
    case "REMOVE_EMPLOYEE":
      return escalaJson(await removeEscalaEmployee(actor, data.id, data.expectedRevision, data.employeeId));
    case "ADD_ABSENCE":
    case "REMOVE_ABSENCE":
      return escalaJson(
        await changeEscalaAbsence(actor, data.id, data.expectedRevision, {
          action: data.action,
          employeeId: data.employeeId,
          startDate: data.startDate,
          endDate: data.endDate,
        }),
      );
    case "UPDATE_ABSENCE":
      return escalaJson(
        await changeEscalaAbsence(actor, data.id, data.expectedRevision, {
          action: data.action,
          employeeId: data.employeeId,
          startDate: data.startDate,
          endDate: data.endDate,
          previousStartDate: data.previousStartDate,
          previousEndDate: data.previousEndDate,
        }),
      );
    case "ADMIN_REBASE":
      return escalaJson(await rebaseEscalaApproval(actor, data.id, data.expectedRevision, data.approvedPolicyVersionId));
    case "SET_CLOSED_HOLIDAY_REST":
      return escalaJson(
        await changeClosedHolidayRest(actor, data.id, data.expectedRevision, { employeeId: data.employeeId, date: data.date, approved: data.approved }),
      );
    case "SET_STANDING_HOLIDAY_REST":
      return escalaJson(await setStandingHolidayRest(actor, data.id, data.expectedRevision, { employeeId: data.employeeId, enabled: data.enabled }));
    case "SET_STANDING_HOLIDAY_REST_ALL":
      return escalaJson(await setStandingHolidayRestAll(actor, data.id, data.expectedRevision, data.enabled, data.employeeIds));
    case "SAVE":
      return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, parseEscalaInput(data.input)));
    case "VALIDATE": {
      const input = parseEscalaInput(data.input);
      if (data.id && data.expectedRevision) return escalaJson(await validateEscalaOperational(actor, data.id, data.expectedRevision, input));
      await requireEscalaCapability(actor, "settings.manage");
      requireEscalaPermission(await branchPermission(actor, input.branchCode), "edit");
      return escalaJson(validateEscala(input));
    }
    case "START_GENERATION":
      return escalaJson(await startGenerationOperation(actor, solveOwner(request, actor), data.id, data.expectedRevision), 201);
    case "CANCEL_GENERATION":
      return escalaJson(await cancelGenerationOperation(actor, solveOwner(request, actor), data.operationId));
    case "GENERATION_STATUS":
      return escalaJson(await generationOperationStatus(actor, solveOwner(request, actor), data.operationId));
    case "GENERATE":
      return escalaJson(
        data.operationId
          ? await runGenerationOperation(
              actor,
              solveOwner(request, actor),
              data.operationId,
              data.id,
              data.expectedRevision,
              request.signal,
              ...(data.comparisonReference === undefined ? ([] as []) : ([data.comparisonReference] as [unknown])),
            )
          : await generateEscala(actor, data.id, data.expectedRevision, {
              signal: request.signal,
              ...(data.comparisonReference === undefined ? {} : { comparisonReference: data.comparisonReference }),
            }),
      );
    case "PUBLISH": {
      const current = await getEscala(actor, data.id);
      return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, current.input, true));
    }
    case "REOPEN_PUBLICATION":
      return escalaJson(await reopenEscalaPublication(actor, data.id, data.expectedRevision));
    case "PREVIEW_WORKFORCE_SYNC":
      return escalaJson({ preview: await previewEscalaWorkforceDraft(actor, data.id, data.expectedRevision, data.scope) });
    case "KEEP_WORKFORCE_DRAFT":
      return escalaJson(await keepEscalaWorkforceDraft(actor, data.id, data.expectedRevision));
    case "SYNC_WORKFORCE":
      return escalaJson(await syncEscalaWorkforceDraft(actor, data.id, data.expectedRevision, data.previewProof, data.scope));
  }
}
