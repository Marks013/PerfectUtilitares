import { z } from "zod";
import { changeClosedHolidayRest } from "@/lib/escalas/holidays/holiday-rest-approval.server";
import { setStandingHolidayRest, setStandingHolidayRestAll } from "@/lib/escalas/holidays/holiday-rest-standing.server";
import { escalaCommandRoute } from "../command-route";
import { civilDate, id, version } from "../fields";
import { escalaJson } from "../http";

export const runtime = "nodejs";
export const maxDuration = 120;

const schema = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("SET_CLOSED_HOLIDAY_REST"), ...version, employeeId: id, date: civilDate, approved: z.boolean() }),
  z.strictObject({ action: z.literal("SET_STANDING_HOLIDAY_REST"), ...version, employeeId: id, enabled: z.boolean() }),
  z.strictObject({ action: z.literal("SET_STANDING_HOLIDAY_REST_ALL"), ...version, enabled: z.boolean(), employeeIds: z.array(id).min(1).max(250).optional() }),
]);

/** Liberação de folga em feriado, por dia, por pessoa ou para a equipe. */
export const POST = escalaCommandRoute({
  schema,
  async run(_request, actor, data) {
    switch (data.action) {
      case "SET_CLOSED_HOLIDAY_REST":
        return escalaJson(
          await changeClosedHolidayRest(actor, data.id, data.expectedRevision, { employeeId: data.employeeId, date: data.date, approved: data.approved }),
        );
      case "SET_STANDING_HOLIDAY_REST":
        return escalaJson(await setStandingHolidayRest(actor, data.id, data.expectedRevision, { employeeId: data.employeeId, enabled: data.enabled }));
      case "SET_STANDING_HOLIDAY_REST_ALL":
        return escalaJson(await setStandingHolidayRestAll(actor, data.id, data.expectedRevision, data.enabled, data.employeeIds));
    }
  },
});
