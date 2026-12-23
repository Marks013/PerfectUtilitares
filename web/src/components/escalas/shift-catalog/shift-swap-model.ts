import type { EscalaManualShiftOverride } from "@/lib/escalas/types";
import type { TurnoClockMarks, TurnoSwapPreviewDto, TurnoSwapRequest } from "@/lib/escalas/shift-catalog/contracts";
import { clockMinutes, isValidatorIntegrationCode, readTurnoClockMarks } from "@/lib/escalas/shift-catalog/domain";
import type { TurnoCatalogOptionsDto } from "@/lib/escalas/shift-catalog/flow-contracts";
import { clock, displayDate } from "../workspace/workspace-model";
import { validCatalogEntry } from "./catalog-entry";
import type { CurrentPayrollReference } from "./shift-swap-feedback";

export type ShiftChoice = TurnoCatalogOptionsDto["entries"][number];
export type RestoreRange = Pick<EscalaManualShiftOverride, "effectiveFrom" | "effectiveUntil">;
export type RestorePreview = TurnoSwapPreviewDto & { restoresReference: true };
export type SwapReview = { kind: "swap"; key: string; value: TurnoSwapPreviewDto } | { kind: "restore"; range: RestoreRange; value: RestorePreview };
export type OptionsPage = TurnoCatalogOptionsDto & { entries: ShiftChoice[] };
export type OptionsCursor = { cursor: string; loaded: OptionsPage[] };
export type SwapValues = { from: string; rangeEnd: string | null; search: string; selection: string | null };

export const choiceKey = (entry: ShiftChoice) => `code:${entry.code}`;
export const choiceTarget = (entry: ShiftChoice) => ({ catalogCode: entry.code });
export const sameRange = (left: RestoreRange, right: RestoreRange) =>
  left.effectiveFrom === right.effectiveFrom && left.effectiveUntil === right.effectiveUntil;
export const rangeLabel = ({ effectiveFrom, effectiveUntil }: RestoreRange) =>
  effectiveFrom === effectiveUntil ? displayDate(effectiveFrom) : `${displayDate(effectiveFrom)} a ${displayDate(effectiveUntil)}`;
export const restoreTarget = ({ effectiveFrom, effectiveUntil }: RestoreRange) => ({ restoreReference: true, effectiveFrom, effectiveUntil }) as const;

export function validPreview(
  result: TurnoSwapPreviewDto,
  request: Pick<TurnoSwapRequest, "workspaceId" | "expectedRevision" | "employeeId" | "effectiveFrom">,
  expectedUntil: string | undefined,
) {
  return (
    /^[a-f0-9]{64}$/.test(result.previewId) &&
    result.workspaceId === request.workspaceId &&
    result.expectedRevision === request.expectedRevision &&
    result.employeeId === request.employeeId &&
    result.effectiveFrom === request.effectiveFrom &&
    result.effectiveUntil === expectedUntil &&
    typeof result.continues === "boolean" &&
    Array.isArray(result.affected) &&
    Array.isArray(result.preserved) &&
    Array.isArray(result.validationIssues) &&
    (result.hasRemainingPlanErrors === undefined || typeof result.hasRemainingPlanErrors === "boolean") &&
    typeof result.canApply === "boolean" &&
    ["FULL_SCHEDULE", "NO_SCHEDULE"].includes(result.validationLevel)
  );
}

export function validRestoreTarget(target: RestorePreview["target"]) {
  return (
    target &&
    typeof target.name === "string" &&
    Boolean(target.name.trim()) &&
    (target.code === null || (Number.isInteger(target.code) && target.code > 0)) &&
    Array.isArray(target.markings) &&
    target.markings.length === 4 &&
    target.markings.every(mark => typeof mark === "string") &&
    Boolean(readTurnoClockMarks(target.markings.join(" ")))
  );
}

export function validShiftChoice(entry: unknown): entry is ShiftChoice {
  if (!entry || typeof entry !== "object") return false;
  const candidate = entry as Partial<ShiftChoice>;
  const valid =
    candidate.fromValidator === true
      ? typeof candidate.code === "number" &&
        isValidatorIntegrationCode(candidate.code) &&
        typeof candidate.name === "string" &&
        Array.isArray(candidate.markings) &&
        candidate.markings.length === 4 &&
        candidate.markings.every(mark => typeof mark === "string") &&
        Boolean(readTurnoClockMarks(candidate.markings.join(" ")))
      : validCatalogEntry(candidate);
  return valid && (candidate.unavailableReason === undefined || typeof candidate.unavailableReason === "string");
}
export function validCurrentPayrollReference(reference: unknown): reference is CurrentPayrollReference {
  return (
    typeof reference === "object" &&
    reference !== null &&
    "code" in reference &&
    "markings" in reference &&
    typeof reference.code === "string" &&
    /^\d{4}$/.test(reference.code) &&
    isValidatorIntegrationCode(Number(reference.code)) &&
    Array.isArray(reference.markings) &&
    reference.markings.length === 4 &&
    reference.markings.every(mark => typeof mark === "string" && /^\d{2}:\d{2}$/.test(mark)) &&
    Boolean(readTurnoClockMarks(reference.markings.join(" ")))
  );
}

export function shiftTimeDetails(markings: TurnoClockMarks) {
  const [start, firstEnd, secondStart, end] = markings.map(clockMinutes);
  if (
    start === null ||
    firstEnd === null ||
    secondStart === null ||
    end === null ||
    firstEnd <= start ||
    (end !== 0 && (secondStart < firstEnd || end <= secondStart))
  )
    return null;
  const separated = end !== 0;
  return {
    total: clock(firstEnd - start + (separated ? end - secondStart : 0)),
    interval: separated && secondStart > firstEnd ? `${markings[1]}–${markings[2]}` : null,
  };
}

/** Uma página seguinte só entra na lista quando continua a mesma consulta que a primeira. */
export function continuesList([first, ...rest]: OptionsPage[], next: OptionsPage) {
  const current = next.currentPayrollReference;
  const known = new Set([first, ...rest].flatMap(page => page.entries.map(choiceKey)));
  return (
    first.context.effectiveUntil === next.context.effectiveUntil &&
    first.validatorSearchAvailable === next.validatorSearchAvailable &&
    (!current || (current.code === first.currentPayrollReference?.code && current.markings.join(" ") === first.currentPayrollReference.markings.join(" "))) &&
    !next.entries.some(entry => known.has(choiceKey(entry)))
  );
}
