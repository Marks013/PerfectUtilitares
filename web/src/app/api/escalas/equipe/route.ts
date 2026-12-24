import { z } from "zod";
import { addEscalaEmployee, changeEscalaAbsence, removeEscalaEmployee } from "@/lib/escalas/workspace/service";
import { escalaCommandRoute } from "../command-route";
import { civilDate, id, version } from "../fields";
import { escalaJson } from "../http";

export const runtime = "nodejs";
export const maxDuration = 120;

const absenceTarget = { ...version, employeeId: id, startDate: civilDate, endDate: civilDate };
const schema = z.discriminatedUnion("action", [
  z
    .strictObject({
      action: z.literal("ADD_EMPLOYEE"),
      ...version,
      regimeModelId: id,
      name: z.string().trim().min(1).max(160),
      registration: z.string().trim().min(1).max(160),
      sex: z.enum(["M", "F"]).optional(),
      activeFrom: civilDate.optional(),
    })
    .refine(data => (data.sex === undefined) === (data.activeFrom === undefined), "Preencha sexo cadastral e data de admissão juntos."),
  z.strictObject({ action: z.literal("REMOVE_EMPLOYEE"), ...version, employeeId: z.string().trim().min(1).max(160) }),
  z.strictObject({ action: z.literal("ADD_ABSENCE"), ...absenceTarget }),
  z.strictObject({ action: z.literal("REMOVE_ABSENCE"), ...absenceTarget }),
  z.strictObject({ action: z.literal("UPDATE_ABSENCE"), ...absenceTarget, previousStartDate: civilDate, previousEndDate: civilDate }),
]);

/** Pessoas e afastamentos de um planejamento. */
export const POST = escalaCommandRoute({
  schema,
  async run(_request, actor, data) {
    switch (data.action) {
      case "ADD_EMPLOYEE":
        return escalaJson(await addEscalaEmployee(actor, data.id, data.expectedRevision, data));
      case "REMOVE_EMPLOYEE":
        return escalaJson(await removeEscalaEmployee(actor, data.id, data.expectedRevision, data.employeeId));
      case "ADD_ABSENCE":
      case "REMOVE_ABSENCE":
        return escalaJson(
          await changeEscalaAbsence(actor, data.id, data.expectedRevision, {
            action: data.action,
            employeeId: data.employeeId,
            startDate: data.startDate,
            endDate: data.endDate,
          }),
        );
      case "UPDATE_ABSENCE":
        return escalaJson(
          await changeEscalaAbsence(actor, data.id, data.expectedRevision, {
            action: data.action,
            employeeId: data.employeeId,
            startDate: data.startDate,
            endDate: data.endDate,
            previousStartDate: data.previousStartDate,
            previousEndDate: data.previousEndDate,
          }),
        );
    }
  },
});
