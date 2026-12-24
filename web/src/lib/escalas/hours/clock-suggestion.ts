import type { EscalaInput } from "../types";
import { TRANSITION_40_DATE } from "../validation/labor-rules";

type ExportMode = "rest" | "hours" | "both";

/** Samuel, 2026-12-17: the 42-hour journey keeps rest suggestions and never suggests clocks. */
const CLOCK_SUGGESTION_DISABLED_WEEKLY_HOURS = 42;

/**
 * Server contingency only: ESCALAS_42H_CLOCK_SUGGESTIONS=1 turns the suggestion back on for the engine.
 * The browser never sees this variable, so the screen always offers rest generation only at 42h.
 * A period that reaches the 40h date suggests clocks again (Samuel, 2026-12-23): everyone needs a new 8h clock then.
 */
export function clockSuggestionDisabled(input: Pick<EscalaInput, "defaultWeeklyHours"> & { endDate?: string }): boolean {
  if (input.endDate && input.endDate >= TRANSITION_40_DATE) return false;
  return input.defaultWeeklyHours === CLOCK_SUGGESTION_DISABLED_WEEKLY_HOURS && process.env.ESCALAS_42H_CLOCK_SUGGESTIONS !== "1";
}

/** Only rest generation is allowed at 42h; any mode that would suggest clocks is refused. */
export function suggestsClocks(input: Pick<EscalaInput, "generationMode">): boolean {
  return (input.generationMode ?? "DAYS_AND_HOURS") !== "REST_ONLY";
}

/** Exports keep showing the clocks at 42h and from the 40h date on: rest generation there keeps them, it does not drop them. */
export function defaultEscalaExportMode(input: Pick<EscalaInput, "generationMode" | "defaultWeeklyHours" | "endDate">, hoursOnly: boolean): ExportMode {
  if (hoursOnly) return "hours";
  const keepsClocks = input.endDate >= TRANSITION_40_DATE || clockSuggestionDisabled(input);
  return input.generationMode === "REST_ONLY" && !keepsClocks ? "rest" : "both";
}
