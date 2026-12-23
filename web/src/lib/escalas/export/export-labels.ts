import { operationalDates } from "../dates";
import { allowsSingleRestDecemberTransition } from "../validation/labor-rules";
import type { EscalaInput } from "../types";

/** User-facing wording only; keep workbook and API identifiers stable. */
export const HOURS_WITHOUT_DAILY_SCHEDULE_LABEL = "Horários sem escala diária";
export const EXCLUDED_HOURS_LABEL = "Horários desconsiderados no planejamento";
const DECEMBER_TRANSITION_REST_NOTICE = "Transição de 13 a 19/12/2026: uma folga permitida quando a jornada e as demais regras forem atendidas.";

export function decemberTransitionRestNotice(input: EscalaInput): string {
  return operationalDates(input).some(date => allowsSingleRestDecemberTransition(input, date))
    ? DECEMBER_TRANSITION_REST_NOTICE : "";
}
