import { z } from "zod";
import { canonicalBranchCode } from "@/lib/escalas/branch/branch-code";
import { escalaJourneys, type EscalaJourneyChoice } from "@/lib/escalas/hours/journey";
import type { TurnoClockMarks } from "@/lib/escalas/shift-catalog/contracts";
import { escalaAbsenceReasons, type EscalaAbsenceReason } from "@/lib/escalas/types";

const endpoint = "/api/escalas/workforce";
const revision = z.number().int().nonnegative();
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const employeeSex = z.enum(["M", "F"]);
const personSchema = z.object({
  branchCode: z.string().optional(),
  employee: z.object({
    registration: z.string().min(1),
    name: z.string(),
    sector: z.string(),
    role: z.string(),
    activeFrom: z.union([day, z.literal("")]).nullish(),
    sex: employeeSex.optional(),
    shiftIds: z.array(z.string().min(1)).optional(),
    originalShiftIds: z.array(z.string().min(1)).optional(),
    fixedImportedShiftId: z.string().min(1).optional(),
    weeklyHours: z.union([z.literal(40), z.literal(42), z.literal(44)]).optional(),
    planningEnabled: z.boolean().optional(),
    journey: z.enum(escalaJourneys).optional(),
    scheduleMode: z.enum(["TIMED", "MISSING", "UNTIMED"]).optional(),
    sourceSchedule: z.object({ report: z.literal("FPRE136"), code: z.string(), description: z.string(), weekday: z.string(), saturday: z.string() }).optional(),
  }),
  listed: z.boolean().optional(),
  dismissedFrom: day.nullish(),
});
const absenceSchema = z.object({
  registration: z.string().min(1),
  startDate: day,
  endDate: day.nullable(),
  source: z.string(),
  reason: z.enum(escalaAbsenceReasons).optional().catch(undefined),
});
const branchShift = z.object({
  id: z.string().min(1),
  name: z.string(),
  segments: z
    .array(
      z
        .object({
          start: z.number().int().min(0).max(2879),
          end: z.number().int().min(1).max(2880),
          kind: z.enum(["WORK", "BREAK", "PAID_BREAK"]),
        })
        .refine(segment => segment.start < segment.end),
    )
    .min(1)
    .max(12),
});
const snapshotSchema = z.object({
  revision,
  people: z.array(personSchema),
  absences: z.array(absenceSchema),
  catalogs: z.array(z.object({ branchCode: z.string().optional(), shifts: z.array(branchShift).optional() })),
  sourceCompanyCode: z.string().nullish(),
});
const mark = z.string().regex(/^\d{2}:\d{2}$/);
const journeyMarkings = z.string().regex(/^(?:(?:[01]\d|2[0-3]):[0-5]\d ){3}(?:[01]\d|2[0-3]):[0-5]\d$/);
const draftsSchema = z.object({
  updated: z.number().int().nonnegative(),
  blocked: z.array(z.object({ branchCode: z.string(), startDate: z.string(), registration: z.string(), dates: z.array(z.string()), message: z.string() })),
  failed: z.array(z.object({ branchCode: z.string(), startDate: z.string() })),
});
const mutationSchema = z.object({
  revision,
  changed: z.boolean(),
  drafts: draftsSchema.optional(),
  catalogEntry: z
    .object({
      code: z.number().int().min(1500),
      name: z.string(),
      markings: z.tuple([mark, mark, mark, mark]),
    })
    .optional(),
  clockRegistration: z.enum(["CREATED", "ADDED_TO_BRANCH", "ALREADY_AVAILABLE"]).optional(),
});
const previewSchema = z.object({
  preview: z
    .object({
      revision,
      impactHash: z.string().min(1),
      rowCount: z.number().int().nonnegative(),
      openRowCount: z.number().int().nonnegative().optional(),
      ignoredAttendanceRows: revision.optional(),
      unknownRegistrationRows: z.array(z.object({ line: revision, registration: z.string().min(1) })).optional(),
      ignoredRows: z
        .array(z.object({ line: revision, message: z.string() }))
        .max(50)
        .optional(),
      ignoredRowCount: revision.optional(),
      branchCodes: z.array(z.string().min(1)).optional(),
      recordsByBranch: z
        .array(
          z.object({
            branchCode: z.string().min(1),
            rowCount: revision,
            openRowCount: revision,
          }),
        )
        .optional(),
      impactByBranch: z
        .array(
          z.object({
            branchCode: z.string().min(1),
            added: revision,
            removed: revision,
            transferredIn: revision,
            transferredOut: revision,
            replacedAbsences: revision,
          }),
        )
        .optional(),
      requiresRemovalConfirmation: z.boolean().optional(),
      roleSectorChanges: z
        .array(
          z.object({
            branchCode: z.string().min(1),
            registration: z.string().min(1),
            name: z.string(),
            before: z.object({ sector: z.string(), role: z.string() }),
            after: z.object({ sector: z.string(), role: z.string() }),
          }),
        )
        .optional(),
      partialFileBranches: z
        .array(
          z.object({
            branchCode: z.string().min(1),
            removed: revision,
            listedBefore: revision,
          }),
        )
        .optional(),
      removedPeople: z
        .array(
          z.object({
            branchCode: z.string().min(1),
            registration: z.string().min(1),
            name: z.string(),
            activeFrom: z.string(),
            suggestedLastDay: z.string(),
          }),
        )
        .optional(),
      missingRegistrations: z
        .array(
          z.object({
            line: z.number().int().positive(),
            name: z.string().optional(),
            branchCode: z.string().optional(),
            resolved: z.boolean().optional(),
          }),
        )
        .optional(),
      missingEmployeeDetails: z
        .array(
          z.object({
            branchCode: z.string().min(1),
            registration: z.string().min(1),
            name: z.string(),
            needsSex: z.boolean(),
            needsAdmission: z.boolean(),
          }),
        )
        .optional(),
      missingJourneyCodes: z.array(journeyMarkings).optional(),
      creatableJourneyCodes: z.array(journeyMarkings).optional(),
      matchedCount: revision.optional(),
      unmatchedCount: revision.optional(),
      updatedCount: revision.optional(),
      canApply: z.boolean(),
      changed: z.boolean(),
    })
    .refine(({ missingJourneyCodes, creatableJourneyCodes }) => {
      const missing = new Set(missingJourneyCodes);
      return !creatableJourneyCodes?.some(markings => !missing.has(markings));
    }),
});
const serverError = z.object({
  message: z.string().optional(),
  error: z.union([z.string(), z.object({ message: z.string().optional(), details: z.unknown().optional() })]).optional(),
});
const importIssues = z.object({
  issues: z
    .array(
      z.object({
        line: z.number().int().positive(),
        message: z.string().min(1),
        branchCode: z.string().min(1).optional(),
      }),
    )
    .min(1),
});

export class WorkforceRequestFeedbackError extends Error {}

export class WorkforceImportFeedbackError extends WorkforceRequestFeedbackError {
  constructor(
    message: string,
    readonly issues: z.infer<typeof importIssues>["issues"],
  ) {
    super(message);
    this.name = "WorkforceImportFeedbackError";
  }
}

export type WorkforceSnapshot = z.infer<typeof snapshotSchema>;
export type WorkforcePerson = z.infer<typeof personSchema>;
export type WorkforceAbsence = z.infer<typeof absenceSchema>;
export type WorkforceBranchShift = z.infer<typeof branchShift>;
export type WorkforceMutation = z.infer<typeof mutationSchema>;
export type WorkforceImportPreview = z.infer<typeof previewSchema>["preview"];
export type WorkforceImportPurpose = "EMPLOYEES" | "ABSENCES" | "DEMOGRAPHICS";
export type WorkforceRegistrationCorrection = { line: number; registration: string };
export type WorkforceEmployeeSex = z.infer<typeof employeeSex>;
export type WorkforceEmployeeDetails = { branchCode: string; registration: string; sex?: WorkforceEmployeeSex; activeFrom?: string };
type PersonFields = { name: string; sector: string; role: string; activeFrom: string; sex: WorkforceEmployeeSex; journey?: EscalaJourneyChoice };
export type WorkforceChange =
  | ({ action: "CREATE_PERSON"; registration: string } & PersonFields)
  | { action: "ADD_BRANCH_SHIFT"; catalogCode: number; expectedMarkings: TurnoClockMarks; confirm: true }
  | { action: "CREATE_BRANCH_SHIFT"; markings: TurnoClockMarks; confirm: true }
  | ({ action: "UPDATE_PERSON"; registration: string } & Partial<PersonFields>)
  | { action: "SET_ABSENCE"; registration: string; startDate: string; endDate: string | null; previousStartDate?: string; reason?: EscalaAbsenceReason }
  | { action: "REMOVE_ABSENCE"; registration: string; startDate: string }
  | { action: "SET_RETURN_DATE"; registration: string; startDate: string; returnDate: string }
  | { action: "SET_PERSON_SHIFT"; registration: string; shiftId: string }
  | { action: "SET_PERSON_SHIFT"; registration: string; catalogCode: number; expectedMarkings: TurnoClockMarks }
  | { action: "DISMISS_PERSON"; registration: string; dismissedFrom: string };

type EmployeeImportSelection = {
  sourceCompanyCode?: string;
  employeeDetails?: WorkforceEmployeeDetails[];
  /** Last day in the company for each person the new file no longer lists. Missing entries use the suggested day. */
  dismissals?: { registration: string; lastDay: string }[];
};
type ImportCommand = EmployeeImportSelection & { purpose: WorkforceImportPurpose; registrationCorrections?: WorkforceRegistrationCorrection[] } & (
    | { action: "IMPORT_PREVIEW" }
    | { action: "IMPORT_APPLY"; expectedRevision: number; impactHash: string; confirmRemovals?: true }
  );

async function request<T>(schema: z.ZodType<T>, url: string, signal: AbortSignal, options: RequestInit = {}) {
  const response = await fetch(url, { ...options, signal, cache: "no-store" });
  const payload: unknown = await response.json().catch(() => null);
  if (!response.ok) {
    const problem = serverError.safeParse(payload);
    const error = problem.success ? problem.data.error : undefined;
    const detail = typeof error === "string" ? error : (error?.message ?? (problem.success ? problem.data.message : undefined));
    const content = typeof error === "object" ? importIssues.safeParse(error.details) : undefined;
    if (response.status === 422 && detail && content?.success) {
      throw new WorkforceImportFeedbackError(detail, content.data.issues);
    }
    if (response.status >= 500) throw new Error("A base de pessoal está temporariamente indisponível.");
    throw new WorkforceRequestFeedbackError(
      detail ||
        (response.status === 409
          ? "A base mudou. Atualize a filial e confira novamente antes de salvar."
          : "Não foi possível concluir a ação na base de pessoal."),
    );
  }
  const parsed = schema.safeParse(payload);
  if (!parsed.success) throw new Error("A resposta da base de pessoal não pôde ser conferida.");
  return parsed.data;
}

export async function readWorkforce(branchCode: string, signal: AbortSignal) {
  const selected = canonicalBranchCode(branchCode);
  const snapshot = await request(snapshotSchema, `${endpoint}?${new URLSearchParams({ branchCode: selected })}`, signal);
  const isOutside = (entry: { branchCode?: string }) => entry.branchCode !== undefined && entry.branchCode !== selected;
  const registrations = new Set(snapshot.people.map(entry => entry.employee.registration));
  if (
    snapshot.people.some(isOutside) ||
    snapshot.catalogs.some(isOutside) ||
    snapshot.catalogs.filter(item => item.branchCode === selected).length > 1 ||
    snapshot.catalogs.some(
      item => item.shifts?.length && (item.branchCode === undefined || new Set(item.shifts.map(shift => shift.id)).size !== item.shifts.length),
    ) ||
    snapshot.absences.some(entry => !registrations.has(entry.registration))
  ) {
    throw new Error("A resposta não corresponde à filial selecionada.");
  }
  return snapshot;
}

export function changeWorkforce(branchCode: string, expectedRevision: number, command: WorkforceChange, signal: AbortSignal) {
  return request(mutationSchema, endpoint, signal, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ ...command, branchCode, expectedRevision }),
  });
}

function importOptions(file: File, command: ImportCommand): RequestInit {
  const body = new FormData();
  body.set("file", file);
  body.set("command", JSON.stringify(command));
  return { method: "POST", body };
}

export async function previewWorkforceImport(
  file: File,
  purpose: WorkforceImportPurpose,
  registrationCorrections: WorkforceRegistrationCorrection[],
  signal: AbortSignal,
  { sourceCompanyCode, employeeDetails }: EmployeeImportSelection = {},
) {
  const result = await request(
    previewSchema,
    endpoint,
    signal,
    importOptions(file, {
      action: "IMPORT_PREVIEW",
      purpose,
      ...(registrationCorrections.length ? { registrationCorrections } : {}),
      ...(purpose === "EMPLOYEES" && sourceCompanyCode ? { sourceCompanyCode } : {}),
      ...(purpose === "EMPLOYEES" && employeeDetails?.length ? { employeeDetails } : {}),
    }),
  );
  return result.preview;
}

export function applyWorkforceImport(
  file: File,
  purpose: WorkforceImportPurpose,
  registrationCorrections: WorkforceRegistrationCorrection[],
  preview: WorkforceImportPreview,
  signal: AbortSignal,
  selection: EmployeeImportSelection & { confirmRemovals?: boolean } = {},
) {
  if (preview.missingRegistrations?.some(row => !row.resolved)) throw new Error("Preencha as matrículas indicadas e confira o arquivo novamente.");
  if (preview.missingEmployeeDetails?.length) throw new Error("Preencha os dados pendentes e confira o arquivo novamente.");
  if (preview.missingJourneyCodes?.length) throw new Error("Cadastre ou restaure os códigos faltantes e confira o arquivo novamente.");
  if (!preview.canApply) throw new Error("A prévia ainda não permite importar. Confira os avisos e envie o arquivo novamente.");
  if (!preview.changed) throw new Error("O arquivo não traz mudanças para importar.");
  if (preview.requiresRemovalConfirmation) {
    if (!preview.impactByBranch?.length) throw new Error("A prévia não listou as saídas por filial. Confira o arquivo novamente.");
    if (!selection.confirmRemovals) throw new Error("Confira a lista de saídas por filial e marque a confirmação das saídas antes de importar.");
  }
  return request(
    mutationSchema,
    endpoint,
    signal,
    importOptions(file, {
      action: "IMPORT_APPLY",
      purpose,
      expectedRevision: preview.revision,
      impactHash: preview.impactHash,
      ...(registrationCorrections.length ? { registrationCorrections } : {}),
      ...(purpose === "EMPLOYEES" && selection.sourceCompanyCode ? { sourceCompanyCode: selection.sourceCompanyCode } : {}),
      ...(purpose === "EMPLOYEES" && selection.employeeDetails?.length ? { employeeDetails: selection.employeeDetails } : {}),
      ...(preview.requiresRemovalConfirmation && selection.confirmRemovals ? { confirmRemovals: true } : {}),
      ...(purpose === "EMPLOYEES" && preview.requiresRemovalConfirmation && selection.confirmRemovals && preview.removedPeople?.length
        ? {
            dismissals: preview.removedPeople.map(person => ({
              registration: person.registration,
              lastDay: selection.dismissals?.find(item => item.registration === person.registration)?.lastDay || person.suggestedLastDay,
            })),
          }
        : {}),
    }),
  );
}
