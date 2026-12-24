import { z } from "zod";
import { canonicalBranchCode } from "../branch/branch-code";
import { isDate } from "../dates";
import { escalaJourneys } from "../hours/journey";
import { type EscalaWorkforceSnapshot, maxEscalaWorkforcePeople } from "./global-workforce-domain";
import { clockMinutes } from "../shift-catalog/domain";
import { escalaAbsenceReasons } from "../types";

export const branch = z.string().trim().min(1).max(160).transform(canonicalBranchCode);
const registration = z.string().trim().min(1).max(160);
const date = z.string().refine(isDate);
const sex = z.enum(["M", "F"]);
const journeyChoice = z.enum(["42H", ...escalaJourneys]);
const clock = z
  .string()
  .length(5)
  .refine(value => clockMinutes(value) !== null);
export const maxRevision = 2_147_483_647;
const expectedRevision = z.number().int().positive().max(maxRevision);
const permanentCode = z.number().int().min(1500).max(2_000_000_000);
const fourMarks = z.tuple([clock, clock, clock, clock]);
const fields = {
  branchCode: branch,
  registration,
  expectedRevision,
};
export const commandSchema = z.discriminatedUnion("action", [
  z.strictObject({
    action: z.literal("CREATE_PERSON"),
    ...fields,
    registration: z
      .string()
      .trim()
      .regex(/^\d{1,60}$/),
    name: z.string().trim().min(1).max(160),
    sector: z.string().trim().max(160),
    role: z.string().trim().max(160),
    activeFrom: date,
    sex,
    journey: journeyChoice.optional(),
  }),
  z.strictObject({
    action: z.literal("UPDATE_PERSON"),
    ...fields,
    name: z.string().trim().min(1).max(160).optional(),
    sector: z.string().trim().max(160).optional(),
    role: z.string().trim().max(160).optional(),
    activeFrom: date.optional(),
    sex: sex.optional(),
    journey: journeyChoice.optional(),
  }),
  z.strictObject({
    action: z.literal("SET_ABSENCE"),
    ...fields,
    startDate: date,
    endDate: date.nullable(),
    previousStartDate: date.optional(),
    reason: z.enum(escalaAbsenceReasons).optional(),
  }),
  z
    .strictObject({
      action: z.literal("SET_PERSON_SHIFT"),
      ...fields,
      shiftId: z
        .string()
        .trim()
        .min(1)
        .max(100)
        .regex(/^[\p{L}\p{N}_.:-]+$/u)
        .optional(),
      catalogCode: permanentCode.optional(),
      expectedMarkings: fourMarks.optional(),
    })
    .refine(value =>
      value.shiftId !== undefined
        ? value.catalogCode === undefined && value.expectedMarkings === undefined
        : value.catalogCode !== undefined && value.expectedMarkings !== undefined,
    ),
  z.strictObject({
    action: z.literal("ADD_BRANCH_SHIFT"),
    branchCode: branch,
    expectedRevision,
    catalogCode: permanentCode,
    expectedMarkings: fourMarks,
    confirm: z.literal(true),
  }),
  z.strictObject({ action: z.literal("CREATE_BRANCH_SHIFT"), branchCode: branch, expectedRevision, markings: fourMarks, confirm: z.literal(true) }),
  z.strictObject({ action: z.literal("REMOVE_ABSENCE"), ...fields, startDate: date }),
  z.strictObject({ action: z.literal("SET_RETURN_DATE"), ...fields, startDate: date, returnDate: date }),
  z.strictObject({ action: z.literal("DISMISS_PERSON"), ...fields, dismissedFrom: date }),
]);
export type ManualCommand = z.output<typeof commandSchema>;
export type WorkforcePerson = EscalaWorkforceSnapshot["people"][number];

export const normalizeCompanyCode = (value: string) => value.replace(/^0+(?=\d)/, "");

const correctionsSchema = z
  .array(
    z.strictObject({
      line: z
        .number()
        .int()
        .min(2)
        .max(512 * 1024 + 1),
      registration: z
        .string()
        .trim()
        .regex(/^\d{1,60}$/),
    }),
  )
  .max(maxEscalaWorkforcePeople)
  .refine(rows => new Set(rows.map(row => row.line)).size === rows.length);
export const employeeKey = (branchCode: string, registration: string) => JSON.stringify([branchCode, registration]);
const employeeDetail = z
  .strictObject({
    branchCode: branch,
    registration: z
      .string()
      .trim()
      .regex(/^\d{1,60}$/),
    sex: sex.optional(),
    activeFrom: date.optional(),
  })
  .refine(value => value.sex !== undefined || value.activeFrom !== undefined);
const employeeDetailsSchema = z
  .array(employeeDetail)
  .max(maxEscalaWorkforcePeople)
  .refine(rows => new Set(rows.map(row => employeeKey(row.branchCode, row.registration))).size === rows.length);
const importRevision = z.number().int().min(0).max(maxRevision);
const importFields = {
  purpose: z.enum(["EMPLOYEES", "ABSENCES", "DEMOGRAPHICS"]),
  registrationCorrections: correctionsSchema.optional(),
  employeeDetails: employeeDetailsSchema.optional(),
  sourceCompanyCode: z
    .string()
    .trim()
    .regex(/^\d{1,60}$/)
    .transform(normalizeCompanyCode)
    .optional(),
};
export const workforceImportCommandSchema = z
  .discriminatedUnion("action", [
    z.strictObject({ ...importFields, action: z.literal("IMPORT_PREVIEW"), expectedRevision: importRevision.optional() }),
    z.strictObject({
      ...importFields,
      action: z.literal("IMPORT_APPLY"),
      expectedRevision: importRevision,
      impactHash: z.hash("sha256"),
      confirmRemovals: z.boolean().optional(),
      dismissals: z
        .array(z.strictObject({ registration: z.string().trim().min(1).max(160), lastDay: date }))
        .max(maxEscalaWorkforcePeople)
        .optional(),
    }),
  ])
  .refine(
    command =>
      command.purpose === "EMPLOYEES" ||
      (command.registrationCorrections === undefined &&
        command.employeeDetails === undefined &&
        command.sourceCompanyCode === undefined &&
        (command.action !== "IMPORT_APPLY" || (command.confirmRemovals === undefined && command.dismissals === undefined))),
  );
export type ImportCommand = z.output<typeof workforceImportCommandSchema>;
