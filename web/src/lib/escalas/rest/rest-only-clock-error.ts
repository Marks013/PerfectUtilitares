import { z } from "zod";
import { EscalaError } from "../errors";

const minutes = z.number().int().min(1).max(2880);

export const restOnlyClockContext = z.object({
  employeeId: z.string().min(1).max(100),
  registration: z.string().min(1).max(160),
  name: z.string().min(1).max(200).optional(),
  requiredMinutes: z.array(minutes).min(1).max(12),
  availableMinutes: z.array(minutes).max(12),
  fixedWeekend: z.boolean(),
  /** First day that needs the missing length, when earlier weeks already have their clock (journey reduction). */
  from: z.iso.date().optional(),
  /** Other people of the same draft that have the same gap, so the whole list is fixed at once. */
  others: z
    .array(
      z.object({
        employeeId: z.string().min(1).max(100).optional(),
        registration: z.string().min(1).max(160),
        name: z.string().min(1).max(200).optional(),
        requiredMinutes: z.array(minutes).min(1).max(12),
        availableMinutes: z.array(minutes).max(12),
        from: z.iso.date().optional(),
      }),
    )
    .max(10_000)
    .optional(),
});

export type RestOnlyClockContext = z.infer<typeof restOnlyClockContext>;

export class RestOnlyClockRequired extends EscalaError {
  constructor(public readonly context: RestOnlyClockContext) {
    super(
      422,
      "ESCALA_REST_ONLY_CLOCK_REQUIRED",
      "Não há horário cadastrado compatível para gerar só folgas. Confira os horários da equipe. A escala salva foi preservada.",
    );
  }
}
