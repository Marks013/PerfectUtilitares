import type { Prisma } from "@/generated/prisma/client";
import { applyLocalHolidayCalendar, holidayCalendarFor, SHARED_CALENDAR_VERSION } from "./calendar";
import { EscalaError } from "./errors";
import { municipalHolidaySettingsWritesEnabled, readMunicipalHolidaySettings } from "./municipal-holiday-settings.server";
import type { EscalaInput } from "./types";

export async function withMunicipalHolidays(tenantId: string, input: EscalaInput, db?: Prisma.TransactionClient): Promise<EscalaInput> {
  const { revision, settings } = await readMunicipalHolidaySettings(tenantId, db);
  if (!municipalHolidaySettingsWritesEnabled()) {
    const savedProjection = input.policy.calendarProvenance?.version === SHARED_CALENDAR_VERSION;
    const hasAdjustment = revision > 0 && settings[holidayCalendarFor(input).municipality].holidayDates
      .some(date => input.startDate <= date && date <= input.endDate);
    if (savedProjection || hasAdjustment) {
      throw new EscalaError(409, "ESCALA_HOLIDAY_SETTINGS_PAUSED",
        "O período depende de ajustes municipais. Novos cálculos e publicações estão pausados até a validação da recuperação. A grade salva continua disponível.");
    }
    return input;
  }
  return revision === 0 ? input : applyLocalHolidayCalendar(input, settings);
}

/** Compare the applied period and city, not the registry revision of unrelated dates. */
export async function requireCurrentMunicipalHolidays(tenantId: string, input: EscalaInput, db?: Prisma.TransactionClient) {
  const current = await withMunicipalHolidays(tenantId, input, db);
  const dates = ({ policy }: EscalaInput) => [
    policy.holidayDates, policy.closedDates, policy.paidHolidayDates ?? [], policy.authorizedHolidayDates,
  ].map(values => [...new Set(values)].sort());
  if (current !== input && JSON.stringify(dates(current)) !== JSON.stringify(dates(input))) {
    throw new EscalaError(409, "ESCALA_MUNICIPAL_CALENDAR_CHANGED", "O calendário de feriados desta cidade mudou para este período. Gere e confira uma nova proposta. A grade salva não foi alterada.");
  }
}
