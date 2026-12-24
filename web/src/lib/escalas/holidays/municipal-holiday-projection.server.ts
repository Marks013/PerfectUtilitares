import type { DatabaseExecutor } from "@/lib/db";
import { applyLocalHolidayCalendar } from "../calendar/calendar";
import { EscalaError } from "../errors";
import { readMunicipalHolidaySettings } from "./municipal-holiday-settings.server";
import type { EscalaInput } from "../types";

export async function withMunicipalHolidays(tenantId: string, input: EscalaInput, executor?: DatabaseExecutor): Promise<EscalaInput> {
  const { revision, settings } = await readMunicipalHolidaySettings(tenantId, executor);
  // Pausing the registry editor must never suspend use of settings already saved.
  return revision === 0 ? input : applyLocalHolidayCalendar(input, settings);
}

/** Compare the applied period and city, not the registry revision of unrelated dates. */
export async function requireCurrentMunicipalHolidays(tenantId: string, input: EscalaInput, executor?: DatabaseExecutor, operationalScope?: readonly string[]) {
  const current = await withMunicipalHolidays(tenantId, input, executor);
  const scope = operationalScope && new Set(operationalScope);
  const dates = ({ policy }: EscalaInput) =>
    [policy.holidayDates, policy.closedDates, policy.paidHolidayDates ?? [], policy.authorizedHolidayDates].map(values =>
      [...new Set(values.filter(date => !scope || scope.has(date)))].sort(),
    );
  if (current !== input && JSON.stringify(dates(current)) !== JSON.stringify(dates(input))) {
    throw new EscalaError(
      409,
      "ESCALA_MUNICIPAL_CALENDAR_CHANGED",
      "O calendário mudou para estas datas. Abra «Conferir feriados» no rascunho e revise os dias afetados. A grade salva não foi alterada.",
    );
  }
}
