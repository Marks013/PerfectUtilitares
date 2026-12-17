import type { EscalaInput } from "./types";

type ExportMode = "rest" | "hours" | "both";

/** Samuel, 2026-12-17: the 42-hour journey keeps rest suggestions and never suggests clocks. */
const CLOCK_SUGGESTION_DISABLED_WEEKLY_HOURS = 42;

/**
 * Server contingency only: ESCALAS_42H_CLOCK_SUGGESTIONS=1 turns the suggestion back on for the engine.
 * The browser never sees this variable, so the screen always offers rest generation only at 42h.
 */
export function clockSuggestionDisabled(input: Pick<EscalaInput, "defaultWeeklyHours">): boolean {
  return input.defaultWeeklyHours === CLOCK_SUGGESTION_DISABLED_WEEKLY_HOURS && process.env.ESCALAS_42H_CLOCK_SUGGESTIONS !== "1";
}

/** Only rest generation is allowed at 42h; any mode that would suggest clocks is refused. */
export function suggestsClocks(input: Pick<EscalaInput, "generationMode">): boolean {
  return (input.generationMode ?? "DAYS_AND_HOURS") !== "REST_ONLY";
}

/** Exports keep showing the clocks at 42h: rest generation there keeps them, it does not drop them. */
export function defaultEscalaExportMode(input: Pick<EscalaInput, "generationMode" | "defaultWeeklyHours">, hoursOnly: boolean): ExportMode {
  if (hoursOnly) return "hours";
  return input.generationMode === "REST_ONLY" && !clockSuggestionDisabled(input) ? "rest" : "both";
}
