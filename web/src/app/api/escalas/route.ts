import { createHash } from "node:crypto";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { z } from "zod";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed, readJsonBody, requireContentType, requireMaxContentLength, requireSameOrigin } from "@/lib/api/security";
import { allowedBranches, branchPermission, requireEscalaPermission, requireEscalaCapability } from "@/lib/escalas/access/access";
import { createEscala, createEscalaApproved, createEscalaMonth, addEscalaEmployee, removeEscalaEmployee, changeEscalaAbsence, rebaseEscalaApproval, validateEscalaOperational, deleteEscala, generateEscala, getEscala, getEscalaForRead, listEscalas, parseEscalaInput, saveEscala, upgradeEscalaCalendar } from "@/lib/escalas/service";
import { isDate } from "@/lib/escalas/dates";
import { validateEscala } from "@/lib/escalas/validation/validation";
import { reopenEscalaPublication } from "@/lib/escalas/reopen-publication";
import { previewEscalaWorkforceDraft, syncEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-sync";
import { keepEscalaWorkforceDraft } from "@/lib/escalas/workforce/global-workforce-keep";
import { WorkforceDraftConflict, workforceConflictContext } from "@/lib/escalas/workforce/workforce-conflict";
import { RestOnlyClockRequired, restOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import { solveOwner, startGenerationOperation, runGenerationOperation, cancelGenerationOperation, generationOperationStatus } from "@/lib/escalas/solver/solve-operations";
import { escalaFailure, escalaJson } from "./http";
import { defaultNewEscalaWorkBlocks } from "@/lib/escalas/creation-policy-defaults";
import { completeMonthlyDraft } from "@/lib/escalas/monthly/monthly-completion.server";
import { changeClosedHolidayRest } from "@/lib/escalas/holidays/holiday-rest-approval.server";
import { setStandingHolidayRest, setStandingHolidayRestAll } from "@/lib/escalas/holidays/holiday-rest-standing.server";

export const runtime = "nodejs";
export const maxDuration = 120;
const id = z.string().trim().min(1).max(100);
const version = { id, expectedRevision: z.number().int().min(1).max(2_000_000_000) };
const civilDate = z.string().refine(isDate);
const absenceTarget = { ...version, employeeId: id, startDate: civilDate, endDate: civilDate };
const command = z.discriminatedUnion("action", [
  z.object({ action: z.literal("CREATE"), input: z.unknown() }).strict(),
  z.object({ action: z.literal("UPGRADE_CALENDAR"), ...version }).strict(),
  z.strictObject({ action: z.literal("CREATE_APPROVED"), approvedPolicyVersionId: id }),
  z.strictObject({ action: z.literal("CREATE_MONTH"), branchCode: z.string().trim().min(1).max(40), month: z.string().regex(/^20\d{2}-(?:0[1-9]|1[0-2])$/),
    periodMode: z.enum(["CALENDAR_MONTH", "PAYROLL_21_20"]).optional(), branchName: z.string().trim().min(1).max(160).optional(),
    approvedPolicyVersionId: id.optional() }),
  z.strictObject({ action: z.literal("APPLY_PROPOSAL"), ...version, input: z.unknown(), proposalProof: z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal("ADD_EMPLOYEE"), ...version, regimeModelId: id, name: z.string().trim().min(1).max(160),
    registration: z.string().trim().min(1).max(160), sex: z.enum(["M", "F"]).optional(), activeFrom: civilDate.optional(),
  }).refine(data => (data.sex === undefined) === (data.activeFrom === undefined), "Preencha sexo cadastral e data de admissão juntos."),
  z.strictObject({ action: z.literal("REMOVE_EMPLOYEE"), ...version, employeeId: z.string().trim().min(1).max(160) }),
  z.strictObject({ action: z.literal("ADD_ABSENCE"), ...absenceTarget }),
  z.strictObject({ action: z.literal("REMOVE_ABSENCE"), ...absenceTarget }),
  z.strictObject({ action: z.literal("UPDATE_ABSENCE"), ...absenceTarget, previousStartDate: civilDate, previousEndDate: civilDate }),
  z.strictObject({ action: z.literal("SET_CLOSED_HOLIDAY_REST"), ...version, employeeId: id, date: civilDate, approved: z.boolean() }),
  z.strictObject({ action: z.literal("SET_STANDING_HOLIDAY_REST"), ...version, employeeId: id, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("SET_STANDING_HOLIDAY_REST_ALL"), ...version, enabled: z.boolean(), employeeIds: z.array(id).min(1).max(250).optional() }),
  z.strictObject({ action: z.literal("ADMIN_REBASE"), ...version, approvedPolicyVersionId: id }),
  z.object({ action: z.literal("SAVE"), ...version, input: z.unknown() }).strict(),
  z.object({ action: z.literal("VALIDATE"), input: z.unknown(), id: id.optional(), expectedRevision: version.expectedRevision.optional() }).strict(),
  z.object({ action: z.literal("GENERATE"), ...version, operationId: z.uuid().optional(), comparisonReference: z.unknown().optional() }).strict(),
  z.object({ action: z.literal("START_GENERATION"), ...version }).strict(),
  z.object({ action: z.literal("CANCEL_GENERATION"), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("GENERATION_STATUS"), operationId: z.uuid() }).strict(),
  z.object({ action: z.literal("PUBLISH"), ...version }).strict(),
  z.strictObject({ action: z.literal("REOPEN_PUBLICATION"), ...version }),
  z.strictObject({ action: z.literal("PREVIEW_WORKFORCE_SYNC"), ...version, scope: z.enum(["ALL", "ABSENCES"]).optional() }),
  z.strictObject({ action: z.literal("KEEP_WORKFORCE_DRAFT"), ...version }),
  z.strictObject({ action: z.literal("SYNC_WORKFORCE"), ...version, previewProof: z.string().min(1).max(4096), scope: z.enum(["ALL", "ABSENCES"]).optional() }),
]);

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  try {
    const actor = guard.actor;
    const requestedId = new URL(request.url).searchParams.get("id");
    if (requestedId !== null) {
      if (!id.safeParse(requestedId).success) return jsonError(400, "ESCALA_INVALID_ID", "Identificador de escala inválido.");
      // Next owns HTTP framing; a pre-compressed Web Response can lose its encoding header.
      return escalaJson(await getEscalaForRead(actor, requestedId));
    }
    const createScope = await allowedBranches(actor, "workspace.create");
    return escalaJson({ workspaces: await listEscalas(actor), canCreate: createScope === null || createScope.length > 0 });
  } catch (error) { return escalaFailure(error); }
}

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const contentError = requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4 * 1024 * 1024);
  if (contentError) return contentError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = command.safeParse(body.data);
  if (!parsed.success) return jsonError(400, "ESCALA_INVALID_COMMAND", "A ação ou os dados da requisição são inválidos.");
  try {
    const actor = guard.actor;
    const data = parsed.data;
    const expensive = data.action === "GENERATE";
    const control = data.action === "CANCEL_GENERATION" || data.action === "GENERATION_STATUS";
    // One user must not exhaust the quota of colleagues behind the same address.
    const owner = createHash("sha256").update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, actor.accountSessionId])).digest("hex").slice(0, 24);
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: `${control ? "escalas-control" : expensive ? "escalas-solver" : "escalas-write"}:${owner}`, limit: control ? 90 : expensive ? 6 : 30, windowMs: expensive ? 120_000 : 60_000 });
    if (limited) return limited;
    switch (data.action) {
      case "CREATE": return escalaJson(await createEscala(actor, parseEscalaInput(defaultNewEscalaWorkBlocks(data.input))), 201);
      case "CREATE_MONTH": {
        const workspace = await createEscalaMonth(actor, data.branchCode, data.month,
          { periodMode: data.periodMode, branchName: data.branchName, approvedPolicyVersionId: data.approvedPolicyVersionId });
        return escalaJson(await completeMonthlyDraft(actor, request, workspace), workspace.openedExisting ? 200 : 201);
      }
      case "UPGRADE_CALENDAR": return escalaJson(await upgradeEscalaCalendar(actor, data.id, data.expectedRevision), 201);
      case "CREATE_APPROVED": return escalaJson(await createEscalaApproved(actor, data.approvedPolicyVersionId), 201);
      case "APPLY_PROPOSAL": return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, parseEscalaInput(data.input), false, { proposalProof: data.proposalProof }));
      case "ADD_EMPLOYEE": return escalaJson(await addEscalaEmployee(actor, data.id, data.expectedRevision, data));
      case "REMOVE_EMPLOYEE": return escalaJson(await removeEscalaEmployee(actor, data.id, data.expectedRevision, data.employeeId));
      case "ADD_ABSENCE":
      case "REMOVE_ABSENCE": return escalaJson(await changeEscalaAbsence(actor, data.id, data.expectedRevision, { action: data.action, employeeId: data.employeeId, startDate: data.startDate, endDate: data.endDate }));
      case "UPDATE_ABSENCE": return escalaJson(await changeEscalaAbsence(actor, data.id, data.expectedRevision, { action: data.action,
        employeeId: data.employeeId, startDate: data.startDate, endDate: data.endDate, previousStartDate: data.previousStartDate, previousEndDate: data.previousEndDate }));
      case "ADMIN_REBASE": return escalaJson(await rebaseEscalaApproval(actor, data.id, data.expectedRevision, data.approvedPolicyVersionId));
      case "SET_CLOSED_HOLIDAY_REST": return escalaJson(await changeClosedHolidayRest(actor, data.id, data.expectedRevision,
        { employeeId: data.employeeId, date: data.date, approved: data.approved }));
      case "SET_STANDING_HOLIDAY_REST": return escalaJson(await setStandingHolidayRest(actor, data.id, data.expectedRevision,
        { employeeId: data.employeeId, enabled: data.enabled }));
      case "SET_STANDING_HOLIDAY_REST_ALL": return escalaJson(await setStandingHolidayRestAll(actor, data.id, data.expectedRevision, data.enabled, data.employeeIds));
      case "SAVE": return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, parseEscalaInput(data.input)));
      case "VALIDATE": {
        const input = parseEscalaInput(data.input);
        if (data.id && data.expectedRevision) return escalaJson(await validateEscalaOperational(actor, data.id, data.expectedRevision, input));
        await requireEscalaCapability(actor, "settings.manage");
        requireEscalaPermission(await branchPermission(actor, input.branchCode), "edit");
        return escalaJson(validateEscala(input));
      }
      case "START_GENERATION": return escalaJson(await startGenerationOperation(actor, solveOwner(request, actor), data.id, data.expectedRevision), 201);
      case "CANCEL_GENERATION": return escalaJson(await cancelGenerationOperation(actor, solveOwner(request, actor), data.operationId));
      case "GENERATION_STATUS": return escalaJson(await generationOperationStatus(actor, solveOwner(request, actor), data.operationId));
      case "GENERATE": return escalaJson(data.operationId
        ? await runGenerationOperation(actor, solveOwner(request, actor), data.operationId, data.id, data.expectedRevision, request.signal, ...(data.comparisonReference === undefined ? [] as [] : [data.comparisonReference] as [unknown]))
        : await generateEscala(actor, data.id, data.expectedRevision, { signal: request.signal, ...(data.comparisonReference === undefined ? {} : { comparisonReference: data.comparisonReference }) }));
      case "PUBLISH": {
        const current = await getEscala(actor, data.id);
        return escalaJson(await saveEscala(actor, data.id, data.expectedRevision, current.input, true));
      }
      case "REOPEN_PUBLICATION": return escalaJson(await reopenEscalaPublication(actor, data.id, data.expectedRevision));
      case "PREVIEW_WORKFORCE_SYNC": return escalaJson({ preview: await previewEscalaWorkforceDraft(actor, data.id, data.expectedRevision, data.scope) });
      case "KEEP_WORKFORCE_DRAFT": return escalaJson(await keepEscalaWorkforceDraft(actor, data.id, data.expectedRevision));
      case "SYNC_WORKFORCE": return escalaJson(await syncEscalaWorkforceDraft(actor, data.id, data.expectedRevision, data.previewProof, data.scope));
    }
  } catch (error) {
    if (error instanceof RestOnlyClockRequired) {
      // Administrators and people who may change clocks need the names to type the missing clock; others only see the message.
      const mayFixClocks = guard.actor.admin || await allowedBranches(guard.actor, "shift.manage").then(branches => branches === null || branches.length > 0, () => false);
      const details = mayFixClocks ? restOnlyClockContext.safeParse(error.context).data : undefined;
      return jsonError(error.status, error.code, error.message, details ? { restOnlyClock: details } : undefined);
    }
    if (error instanceof WorkforceDraftConflict) {
      const context = workforceConflictContext.safeParse({
        ...error.context, condition: error.context.condition ?? error.message,
      });
      const details = guard.actor.admin && context.success ? { workforceConflict: context.data } : undefined;
      return jsonError(error.status, error.code,
        "A atualização encontrou uma diferença que afeta a escala preenchida. A revisão salva foi preservada.", details);
    }
    return escalaFailure(error);
  }
}

export function PATCH() { return methodNotAllowed(["GET", "POST", "DELETE"]); }

export async function DELETE(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const contentError = requireContentType(request, ["application/json"]) ?? requireMaxContentLength(request, 4096);
  if (contentError) return contentError;
  const body = await readJsonBody(request);
  if (!body.ok) return body.response;
  const parsed = z.object({ workspaceId: id, expectedRevision: version.expectedRevision }).strict().safeParse(body.data);
  if (!parsed.success) return jsonError(400, "ESCALA_INVALID_COMMAND", "Informe o planejamento selecionado e sua revisão atual para excluir.");
  try {
    const actor = guard.actor;
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-write", limit: 30, windowMs: 60_000 });
    if (limited) return limited;
    return escalaJson(await deleteEscala(actor, parsed.data.workspaceId, parsed.data.expectedRevision));
  } catch (error) { return escalaFailure(error); }
}
