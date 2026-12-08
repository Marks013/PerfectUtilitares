import type { Prisma } from "@/generated/prisma/client";
import { applyLocalHolidayCalendar } from "./calendar";
import { EscalaError } from "./errors";
import { readMunicipalHolidaySettings } from "./municipal-holiday-settings.server";
import type { EscalaInput } from "./types";

export async function withMunicipalHolidays(tenantId: string, input: EscalaInput, db?: Prisma.TransactionClient): Promise<EscalaInput> {
  const { revision, settings } = await readMunicipalHolidaySettings(tenantId, db);
  // Pausing the registry editor must never suspend use of settings already saved.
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
