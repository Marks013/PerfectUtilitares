import { createHash } from "node:crypto";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed, requireSameOrigin } from "@/lib/api/security";
import { resourceCapacityErrorResponse } from "@/lib/api/resource-capacity";
import { EscalaError, requireEscalaCapability, type EscalaActor } from "@/lib/escalas/access/access";
import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { isEscalaPlanningParticipant } from "@/lib/escalas/roster/eligibility";
import { effectiveScheduleMode } from "@/lib/escalas/imports/fpre136-schedule";
import { checkWorkforceReady } from "@/lib/escalas/workforce/global-workforce-binding";
import { readHolidayWorkReportHours } from "@/lib/escalas/holidays/holiday-work-hours.server";
import { isHoursReferenceOnly, validateHoursReferences } from "@/lib/escalas/hours/hours-reference";
import { operationalReportContext } from "@/lib/escalas/reports/operational-report-context";
import { exportPeriodOperationalPdf, periodOperationalSectionGroups } from "@/lib/escalas/reports/period-operational-report";
import {
  periodHolidayWorkRows,
  renderPeriodSchedule,
  selectPeriodReportSources,
  type PeriodHolidayWorkHours,
  type PeriodReportSelection,
  type PeriodReportSource,
} from "@/lib/escalas/reports/period-report";
import { parsePeriodReportQuery, type PeriodReportOptions } from "@/lib/escalas/reports/period-report-contract";
import { getEscala } from "@/lib/escalas/workspace/service";
import { assertResourceCapacity } from "@/lib/system/resource-capacity";
import { logEscalaFailure } from "../failure-log";
import { escalaFailure } from "../http";

export const runtime = "nodejs";

const staleRevision = () =>
  new EscalaError(409, "ESCALA_PERIOD_STALE_REVISION", "As revisões selecionadas mudaram. Atualize os planejamentos e emita o relatório novamente.");

function holidayWorkSnapshot(selection: PeriodReportSelection, options: PeriodReportOptions, entries: readonly PeriodHolidayWorkHours[]) {
  return periodHolidayWorkRows(selection, entries, options.sectors, options.encOnly)
    .map(({ employee, date, category, workedMinutes }) =>
      JSON.stringify([employee.sector, employee.registration, employee.name, date, category, workedMinutes]),
    )
    .sort()
    .join("\n");
}

async function loadAuthorizedWorkspace(actor: EscalaActor, id: string, revision: number, options: PeriodReportOptions) {
  // getEscala without an explicit revision checks tenant and branch read access on the current revision.
  const workspace = await getEscala(actor, id);
  const branch = workspace.input.branchCode;
  if (options.kind === "schedule") await requireEscalaCapability(actor, `export.schedule.${options.format}`, branch);
  else if (actor.admin) await requireEscalaCapability(actor, "report.analytics");
  else await requireEscalaCapability(actor, "schedule.generate", branch);
  if (workspace.revision !== revision) throw staleRevision();
  if (workspace.status === "DRAFT") checkWorkforceReady(workspace);
  return workspace;
}

function checkScheduleSource({ workspace, month }: PeriodReportSource, { mode, encOnly }: PeriodReportOptions) {
  if (workspace.input.needsRegeneration || workspace.input.policy.maxConsecutiveWorkDays > 5) {
    throw new EscalaError(409, "ESCALA_SCENARIO_OUTDATED", `${month}: gere e aplique uma nova proposta, depois salve a revisão.`);
  }
  if (!isHoursReferenceOnly(workspace.input)) return;
  if (mode !== "hours")
    throw new EscalaError(
      409,
      "ESCALA_HOURS_REFERENCES_ONLY",
      `${month}: este planejamento contém somente referências. Selecione somente horários ou aplique a grade de folgas.`,
    );
  if (!encOnly && !workspace.validation.valid)
    throw new EscalaError(409, "ESCALA_HOURS_REFERENCE_INVALID", `${month}: confira os horários de referência antes de emitir.`);
}

function checkOperationalSource({ workspace, month }: PeriodReportSource, { encOnly }: PeriodReportOptions) {
  const { input, validation } = workspace;
  if (operationalReportContext(workspace).hasRoster) {
    if (input.needsRegeneration || !validation.valid)
      throw new EscalaError(409, "ESCALA_REPORT_REVIEW_REQUIRED", `${month}: confira e salve uma grade válida antes de emitir o PDF operacional.`);
    return;
  }
  // ENC reference listings do not use clock definitions. The renderer still validates section availability.
  if (encOnly) return;
  const knownShifts = new Set(input.shifts.map(shift => shift.id));
  const missingClock = input.employees.some(
    person =>
      isEscalaPlanningParticipant(person) &&
      person.activeFrom <= input.endDate &&
      (!person.activeUntil || person.activeUntil >= input.startDate) &&
      effectiveScheduleMode(person) !== "UNTIMED" &&
      person.scheduleMode !== "MISSING" &&
      person.shiftIds.some(id => !knownShifts.has(id)),
  );
  const invalid = validateHoursReferences(input).issues.some(issue => issue.severity === "ERROR" && issue.code !== "SCENARIO_OUTDATED");
  if (missingClock || invalid)
    throw new EscalaError(
      409,
      "ESCALA_REPORT_REFERENCES_INVALID",
      `${month}: confira os horários de referência, entradas, pausas e limites antes de emitir o PDF.`,
    );
}

export async function GET(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  if (request.headers.has("origin") || request.headers.has("referer") || request.headers.get("sec-fetch-site") === "cross-site") {
    const originError = requireSameOrigin(request);
    if (originError) return originError;
  }
  const options = parsePeriodReportQuery(new URL(request.url).searchParams);
  if (!options) return jsonError(400, "ESCALA_INVALID_PERIOD_REPORT", "Confira os dois planejamentos, revisões, formato e filtros do relatório.");

  try {
    const { actor } = guard;
    const owner = createHash("sha256")
      .update(JSON.stringify([actor.tenantId, actor.userId, actor.moduleSessionId, actor.accountSessionId]))
      .digest("hex")
      .slice(0, 24);
    const limited = await enforcePersistentRateLimit(request, { keyPrefix: `escalas-period-report:${owner}`, limit: 10, windowMs: 60_000 });
    if (limited) return limited;
    const loadPair = () =>
      Promise.all([
        loadAuthorizedWorkspace(actor, options.id, options.revision, options),
        loadAuthorizedWorkspace(actor, options.otherId, options.otherRevision, options),
      ]);
    const [first, second] = await loadPair();
    const selection = selectPeriodReportSources(first, second);
    const { dates, sources } = selection;
    if (options.date && !dates.includes(options.date)) {
      return jsonError(400, "ESCALA_PERIOD_DATE_OUTSIDE_RANGE", "Selecione uma data entre o dia 21 e o dia 20 do mês seguinte.");
    }
    const operational = options.kind === "operational";
    const inputBytes = Buffer.byteLength(JSON.stringify(first.input)) + Buffer.byteLength(JSON.stringify(second.input));
    await assertResourceCapacity({ inputBytes, multiplier: operational ? 6 : 4 });

    const operationalSections = operational ? periodOperationalSectionGroups(options) : null;
    if (operationalSections) {
      const { date } = options;
      const dataSources =
        date && operationalSections.dated.length === options.sections.length ? sources.filter(source => source.dates.includes(date)) : sources;
      for (const source of dataSources) checkOperationalSource(source, options);
    } else for (const source of sources) checkScheduleSource(source, options);
    const readHolidayWork = !operationalSections || operationalSections.wholeCycle.length ? () => readHolidayWorkReportHours(actor.tenantId, sources) : null;
    const entries = readHolidayWork ? await readHolidayWork() : [];
    const renderedHolidayWork = readHolidayWork ? holidayWorkSnapshot(selection, options, entries) : null;
    const bytes = operational ? await exportPeriodOperationalPdf(selection, options, entries) : await renderPeriodSchedule(selection, options, entries);

    // Holiday entries can change independently of the saved planning revisions.
    const currentHolidayWork = readHolidayWork ? await readHolidayWork() : null;
    // Re-resolve both current revisions and grants before delivering any bytes.
    const [currentFirst, currentSecond] = await loadPair();
    if (
      currentFirst.input.branchCode !== first.input.branchCode ||
      currentSecond.input.branchCode !== second.input.branchCode ||
      currentFirst.status !== first.status ||
      currentSecond.status !== second.status
    )
      throw staleRevision();
    if (currentHolidayWork && holidayWorkSnapshot(selection, options, currentHolidayWork) !== renderedHolidayWork) {
      throw new EscalaError(
        409,
        "ESCALA_PERIOD_HOLIDAY_WORK_CHANGED",
        "Os apontamentos de feriado mudaram durante a geração. Gere o relatório novamente para incluir os registros atualizados.",
      );
    }
    const branchCode = first.input.branchCode.replace(/[^a-zA-Z0-9_-]/g, "_");
    const dateLabel = `${dates[0]}-a-${dates.at(-1)}`;
    const versions = sources.map(source => `v${source.workspace.revision}`).join("-");
    const filename = `escala-${branchCode}-${dateLabel}-${versions}${operational ? "-operacional" : ""}${options.encOnly ? "-enc" : ""}.${options.format}`;
    return new Response(Buffer.from(bytes), {
      headers: {
        "Content-Type": options.format === "pdf" ? "application/pdf" : "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
        "Content-Disposition": `attachment; filename="${filename}"`,
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        Vary: "Cookie",
      },
    });
  } catch (error) {
    let response = resourceCapacityErrorResponse(error) ?? (error instanceof EscalaError ? escalaFailure(error) : null);
    if (!response) {
      logEscalaFailure("escalas_period_report_failure", error);
      response = jsonError(500, "ESCALA_PERIOD_REPORT_FAILED", "Não foi possível emitir o relatório do período.");
    }
    if (response.status === 429 && !response.headers.has("Retry-After")) response.headers.set("Retry-After", "3");
    return response;
  }
}

export function POST() {
  return methodNotAllowed(["GET"]);
}
export const HEAD = POST;
export const PUT = POST;
export const PATCH = POST;
export const DELETE = POST;
