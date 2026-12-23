import { requireEscalaAccess } from "@/lib/escalas/access/access.server";
import { z } from "zod";
import { enforcePersistentRateLimit, jsonError, methodNotAllowed, requireContentType, requireMaxContentLength, requireSameOrigin } from "@/lib/api/security";
import { readMultipartBody } from "@/lib/api/multipart";
import { branchPermission, requireEscalaPermission, requireEscalaCapability } from "@/lib/escalas/access/access";
import { isAbsenceImportDate, previewFphi105Import } from "@/lib/escalas/imports/fphi105";
import { ESCALA_IMPORT_TEMPLATE, previewEscalaImport } from "@/lib/escalas/imports/import";
import { XlsxSecurityError } from "@/lib/spreadsheets/xlsx-security";
import { importSyncCommandSchema, isImportSyncFileSizeAllowed } from "@/lib/escalas/imports/import-sync-contracts";
import { applyAdminImport, previewAdminImport, type ImportSyncFile } from "@/lib/escalas/imports/import-sync";
import { ScheduleWorkbookContentError } from "@/lib/escalas/workbook/schedule-workbook";
import { scheduleWorkbookCommandSchema } from "@/lib/escalas/workbook/schedule-workbook-contracts";
import { processScheduleWorkbook } from "@/lib/escalas/workbook/schedule-workbook.server";
import { escalaFailure, escalaJson } from "../http";

export const runtime = "nodejs";
const retryImport = "Abra o rascunho e confira o arquivo de novo.";
const retryWorkbook = "Abra o rascunho e confira a planilha de novo.";
const chooseWorkbook = "Use a planilha .xlsx baixada em Escalas.";
const chooseAbsences = "Envie o relatório de afastamentos (FPHI105) em CSV.";
const chooseTeam = "Envie o arquivo da equipe em CSV ou XLSX.";
const emptyUpload = "O arquivo está vazio. Exporte de novo e selecione o novo arquivo.";
const largeUpload = "O arquivo passa de 512 KB. Exporte um arquivo menor.";
const unreadableWorkbook = "Não foi possível ler a planilha. Baixe outra em Escalas e preencha a nova cópia.";
const options = z.object({
  branchCode: z.string().trim().min(1).max(60),
  startDate: z
    .string()
    .regex(/^\d{4}-\d{2}-\d{2}$/)
    .refine(value => {
      const date = new Date(`${value}T00:00:00Z`);
      return !Number.isNaN(date.valueOf()) && date.toISOString().slice(0, 10) === value;
    }),
  defaultWeeklyHours: z.coerce.number().refine((value): value is 40 | 42 | 44 => [40, 42, 44].includes(value)),
});

const absenceOptions = z
  .object({
    branchCode: z.string().trim().min(1).max(60),
    startDate: z.string().refine(isAbsenceImportDate),
    endDate: z.string().refine(isAbsenceImportDate),
    visibleMonth: z
      .string()
      .regex(/^(19|20)\d{2}-(0[1-9]|1[0-2])$/)
      .optional(),
    employees: z
      .array(z.object({ id: z.string().trim().min(1).max(120), registration: z.string().trim().min(1).max(60) }).strict())
      .min(1)
      .max(250),
  })
  .refine(value => value.endDate >= value.startDate && Date.parse(value.endDate) - Date.parse(value.startDate) <= 41 * 86_400_000);

export async function GET() {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  try {
    await requireEscalaCapability(guard.actor, "import.manage");
    return new Response(`\uFEFF${ESCALA_IMPORT_TEMPLATE}`, {
      headers: {
        "Content-Type": "text/csv; charset=utf-8",
        "Content-Disposition": 'attachment; filename="modelo-escalas.csv"',
        "Cache-Control": "private, no-store",
        "X-Content-Type-Options": "nosniff",
        Vary: "Cookie",
      },
    });
  } catch (error) {
    return escalaFailure(error);
  }
}

export async function POST(request: Request) {
  const guard = await requireEscalaAccess();
  if (!guard.ok) return guard.response;
  const originError = requireSameOrigin(request);
  if (originError) return originError;
  const contentError = requireContentType(request, ["multipart/form-data"]) ?? requireMaxContentLength(request, 1024 * 1024);
  if (contentError) return contentError;
  const limited = await enforcePersistentRateLimit(request, { keyPrefix: "escalas-import", limit: 10, windowMs: 60_000 });
  if (limited) return limited;
  const body = await readMultipartBody(request, 1024 * 1024);
  if (!body.ok) return body.response;
  if (body.data.get("purpose") === "SCHEDULE_XLSX") {
    const upload = body.data.get("file"),
      encoded = body.data.get("command");
    if (!(upload instanceof File)) return jsonError(400, "ESCALA_WORKBOOK_FILE", "Selecione a planilha de folgas.");
    if (!isImportSyncFileSizeAllowed(upload.size)) return jsonError(400, "ESCALA_WORKBOOK_FILE", upload.size ? largeUpload : emptyUpload);
    if (!upload.name.toLowerCase().endsWith(".xlsx")) return jsonError(400, "ESCALA_WORKBOOK_FILE", chooseWorkbook);
    if (!["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream", ""].includes(upload.type)) {
      return jsonError(415, "ESCALA_WORKBOOK_FILE", chooseWorkbook);
    }
    if (
      typeof encoded !== "string" ||
      Buffer.byteLength(encoded) > 512 * 1024 ||
      [...body.data.keys()].some(name => !["file", "command", "purpose"].includes(name) || body.data.getAll(name).length !== 1)
    ) {
      return jsonError(400, "ESCALA_WORKBOOK_COMMAND", retryWorkbook);
    }
    try {
      let raw: unknown;
      try {
        raw = JSON.parse(encoded);
      } catch {
        raw = null;
      }
      const command = scheduleWorkbookCommandSchema.safeParse(raw);
      if (!command.success) return jsonError(400, "ESCALA_WORKBOOK_COMMAND", retryWorkbook);
      return escalaJson(await processScheduleWorkbook(guard.actor, command.data, Buffer.from(await upload.arrayBuffer())));
    } catch (error) {
      if (error instanceof XlsxSecurityError) return jsonError(400, error.code, unreadableWorkbook);
      if (error instanceof ScheduleWorkbookContentError) return jsonError(error.status, error.code, error.message, error.details);
      return escalaFailure(error);
    }
  }
  if (body.data.has("command")) {
    for (const name of body.data.keys())
      if (!["file", "command"].includes(name) || body.data.getAll(name).length !== 1) return jsonError(400, "ESCALA_IMPORT_OPTIONS", retryImport);
    const encoded = body.data.get("command");
    if (typeof encoded !== "string" || encoded.length > 48 * 1024) return jsonError(400, "ESCALA_IMPORT_OPTIONS", retryImport);
    let metadata: unknown;
    try {
      metadata = JSON.parse(encoded);
    } catch {
      return jsonError(400, "ESCALA_IMPORT_OPTIONS", retryImport);
    }
    const command = importSyncCommandSchema.safeParse(metadata);
    if (!command.success) return jsonError(400, "ESCALA_IMPORT_OPTIONS", retryImport);
    const upload = body.data.get("file");
    if (!(upload instanceof File)) return jsonError(400, "ESCALA_IMPORT_FILE", "Selecione o arquivo para importar.");
    if (!isImportSyncFileSizeAllowed(upload.size)) return jsonError(400, "ESCALA_IMPORT_FILE", upload.size ? largeUpload : emptyUpload);
    const extension = upload.name.toLowerCase().endsWith(".xlsx") ? "xlsx" : upload.name.toLowerCase().endsWith(".csv") ? "csv" : null;
    const mimeTypes =
      extension === "xlsx"
        ? ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream", ""]
        : ["text/csv", "text/plain", "application/csv", "application/vnd.ms-excel", "application/octet-stream", ""];
    if (!extension || !mimeTypes.includes(upload.type) || (command.data.purpose === "ABSENCES" && extension !== "csv"))
      return jsonError(415, "ESCALA_IMPORT_TYPE", command.data.purpose === "ABSENCES" ? chooseAbsences : chooseTeam);
    try {
      await requireEscalaCapability(guard.actor, "import.manage");
      const file: ImportSyncFile = { buffer: Buffer.from(await upload.arrayBuffer()), extension };
      const result =
        command.data.action === "PREVIEW_REPLACE"
          ? { preview: await previewAdminImport(guard.actor, command.data, file) }
          : await applyAdminImport(guard.actor, command.data, file);
      await requireEscalaCapability(guard.actor, "import.manage");
      return escalaJson(result);
    } catch (error) {
      return escalaFailure(error);
    }
  }
  if (body.data.has("action")) return jsonError(400, "ESCALA_IMPORT_OPTIONS", retryImport);
  const purpose = body.data.get("purpose") ?? "EMPLOYEES";
  if (purpose !== "EMPLOYEES" && purpose !== "ABSENCES") return jsonError(400, "ESCALA_IMPORT_OPTIONS", "Selecione uma importação de equipe ou afastamentos.");
  let employees: unknown;
  if (purpose === "ABSENCES") {
    const value = body.data.get("employees");
    if (typeof value !== "string" || value.length > 50_000)
      return jsonError(400, "ESCALA_ABSENCE_OPTIONS", "Selecione uma equipe válida para conferir os afastamentos.");
    try {
      employees = JSON.parse(value);
    } catch {
      return jsonError(400, "ESCALA_ABSENCE_OPTIONS", "Selecione uma equipe válida para conferir os afastamentos.");
    }
  }
  const absences =
    purpose === "ABSENCES"
      ? absenceOptions.safeParse({
          branchCode: body.data.get("branchCode"),
          startDate: body.data.get("startDate"),
          endDate: body.data.get("endDate"),
          visibleMonth: body.data.get("visibleMonth") ?? undefined,
          employees,
        })
      : null;
  if (absences && !absences.success) return jsonError(400, "ESCALA_ABSENCE_OPTIONS", "Confira a equipe e as datas do período (até 42 dias).");
  const parsed = options.safeParse({
    branchCode: body.data.get("branchCode"),
    startDate: body.data.get("startDate"),
    defaultWeeklyHours: body.data.get("defaultWeeklyHours") ?? 42,
  });
  if (!parsed.success && !absences?.success) return jsonError(400, "ESCALA_IMPORT_OPTIONS", "Confira a filial, a data de início e a jornada semanal.");
  const file = body.data.get("file");
  if (!(file instanceof File)) return jsonError(400, "ESCALA_IMPORT_FILE", "Selecione o arquivo para importar.");
  if (!isImportSyncFileSizeAllowed(file.size)) return jsonError(400, "ESCALA_IMPORT_FILE", file.size ? largeUpload : emptyUpload);
  const extension = file.name.toLowerCase().endsWith(".xlsx") ? "xlsx" : file.name.toLowerCase().endsWith(".csv") ? "csv" : null;
  const mimeTypes =
    extension === "xlsx"
      ? ["application/vnd.openxmlformats-officedocument.spreadsheetml.sheet", "application/octet-stream", ""]
      : ["text/csv", "text/plain", "application/csv", "application/vnd.ms-excel", "application/octet-stream", ""];
  if (!extension || !mimeTypes.includes(file.type) || (purpose === "ABSENCES" && extension !== "csv"))
    return jsonError(415, "ESCALA_IMPORT_TYPE", purpose === "ABSENCES" ? chooseAbsences : chooseTeam);
  try {
    const actor = guard.actor;
    await requireEscalaCapability(actor, "import.manage");
    const branchCode = absences?.success ? absences.data.branchCode : parsed.success ? parsed.data.branchCode : "";
    requireEscalaPermission(await branchPermission(actor, branchCode), "edit");
    const buffer = Buffer.from(await file.arrayBuffer());
    const preview = absences?.success
      ? previewFphi105Import(buffer, absences.data)
      : parsed.success
        ? await previewEscalaImport(buffer, extension, parsed.data)
        : null;
    return escalaJson({ preview });
  } catch (error) {
    if (error instanceof XlsxSecurityError) return jsonError(400, error.code, "Não foi possível ler a planilha. Exporte de novo ou use o modelo de equipe.");
    if (
      error instanceof TypeError ||
      error instanceof SyntaxError ||
      (error && typeof error === "object" && "code" in error && String(error.code).startsWith("CSV_"))
    )
      return jsonError(400, "ESCALA_IMPORT_CONTENT", "Não foi possível ler o arquivo. Exporte de novo sem alterar as colunas.");
    return escalaFailure(error);
  }
}
export function DELETE() {
  return methodNotAllowed(["GET", "POST"]);
}
