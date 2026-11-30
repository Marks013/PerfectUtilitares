import { createHash } from "node:crypto";
import { requireEscalaCapability, type EscalaActor } from "./access";
import { addDays } from "./dates";
import { EscalaError } from "./errors";
import { getEscala, parseEscalaInput, saveEscala } from "./service";
import { ensureTurnoCatalogMarkings, findTurnoCatalogMarkings } from "./shift-catalog/catalog";
import { markingKey } from "./shift-catalog/domain";
import { manualAssignmentIssues, manualShiftIssues } from "./shift-catalog/manual-override";
import { bindWorkbookCatalog, planScheduleWorkbook, readScheduleWorkbook, workbookClockKeys } from "./schedule-workbook";
import type { ScheduleWorkbookCommand, ScheduleWorkbookPreview } from "./schedule-workbook-contracts";
import type { EscalaInput, EscalaIssue } from "./types";
import { validateEscala } from "./validation";

function checkNewIssues(before: EscalaInput, after: EscalaInput) {
  const key = (issue: EscalaIssue) => JSON.stringify([issue.code, issue.employeeId, issue.date, issue.message]);
  const baseline = new Set(validateEscala(before).issues.filter(issue => issue.severity === "ERROR").map(key));
  const error = [...manualShiftIssues(after), ...manualAssignmentIssues(after, before.assignments), ...validateEscala(after).issues]
    .find(issue => issue.severity === "ERROR" && issue.code !== "SCENARIO_OUTDATED" && !baseline.has(key(issue)));
  if (!error) return;
  const registration = after.employees.find(person => person.id === error.employeeId)?.registration;
  const employee = registration ? `Matrícula ${registration}: ` : "";
  const date = error.date ? ` (${error.date.split("-").reverse().join("/")})` : "";
  throw new EscalaError(422, "ESCALA_WORKBOOK_CONFLICT", `${employee}${error.message}${date}`);
}

export async function processScheduleWorkbook(actor: EscalaActor, command: ScheduleWorkbookCommand, bytes: Buffer) {
  await requireEscalaCapability(actor, "import.manage");
  const current = await getEscala(actor, command.workspaceId);
  if (!actor.admin || !current.canEdit) throw new EscalaError(403, "ESCALA_WORKBOOK_FORBIDDEN", "Você não pode importar neste rascunho.");
  if (current.status !== "DRAFT" || current.revision !== command.expectedRevision || current.workforce?.needsSync) {
    throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "Abra o rascunho atualizado e confira a planilha novamente.");
  }
  const branch = current.input.branchCode;
  await requireEscalaCapability(actor, "workspace.save", branch);
  await requireEscalaCapability(actor, "schedule.apply", branch);
  await requireEscalaCapability(actor, "shift.manage", branch);
  await requireEscalaCapability(actor, "employee.manage", branch);
  const rows = await readScheduleWorkbook(bytes, current.input);
  const dates = rows[0].dates;
  const dateRanges: ScheduleWorkbookPreview["dateRanges"] = [];
  for (const date of dates) {
    const last = dateRanges.at(-1);
    if (last && addDays(last.to, 1) === date) last.to = date;
    else dateRanges.push({ from: date, to: date });
  }
  const catalog = new Map<string, { code: number; archived: boolean }>();
  for (const [key, marks] of workbookClockKeys(rows)) {
    const entry = await findTurnoCatalogMarkings(actor, marks);
    if (entry) catalog.set(key, entry);
  }
  const plan = planScheduleWorkbook(current.input, rows, catalog);
  const next = parseEscalaInput(plan.input);
  checkNewIssues(current.input, next);
  const previewId = createHash("sha256").update(bytes)
    .update(JSON.stringify([actor.tenantId, current.id, current.revision, dates, [...catalog]])).digest("hex");
  const preview: ScheduleWorkbookPreview = { ...plan.stats, newShifts: plan.missing, previewId, dateRanges };
  if (command.action === "PREVIEW") return { preview };
  if (previewId !== command.previewId) throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "A planilha ou os horários disponíveis mudaram. Confira novamente.");
  if (plan.missing.length && !command.confirmNewShifts) throw new EscalaError(409, "ESCALA_WORKBOOK_NEW_SHIFTS", "Confirme a criação dos horários novos antes de importar.");
  const workspace = await saveEscala(actor, current.id, current.revision, next, false, {
    scheduleWorkbook: {
      bind: async (tx, candidate) => {
        const codes = new Map<string, number>();
        for (const [key, marks] of workbookClockKeys(rows)) {
          const expected = catalog.get(key);
          if (!expected) continue;
          const actual = await findTurnoCatalogMarkings(actor, marks, tx);
          if (actual?.code !== expected.code || actual.archived) {
            throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "Um horário não está mais disponível. Confira a planilha novamente.");
          }
        }
        if (plan.missing.length) {
          const entries = await ensureTurnoCatalogMarkings(tx, actor, plan.missing);
          for (const entry of entries.entries) codes.set(markingKey(entry.markings), entry.code);
          if (plan.missing.some(marks => !codes.has(markingKey(marks)))) {
            throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "Não foi possível confirmar todos os horários. Confira a planilha novamente.");
          }
        }
        return bindWorkbookCatalog(candidate, codes);
      },
      audit: { people: plan.stats.people, restChanges: plan.stats.restChanges, clockChanges: plan.stats.clockChanges },
    },
  });
  return { workspace };
}
