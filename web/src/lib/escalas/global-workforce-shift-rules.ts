import { createHash } from "node:crypto";
import { EscalaError } from "./errors";
import { dailyMinuteCeiling, legalWeeklyHours, maximumMealMinutes } from "./labor-rules";
import type { TurnoClockMarks } from "./shift-catalog/contracts";
import {
  clockMinutes, fitsTurnoWorkBlockLimit, markingKey, markingsFromShift, readTurnoClockMarks,
  TURNO_WORK_BLOCK_LIMIT_CLOCK, turnoClockMealIssue, turnoClockWorkMinutes,
} from "./shift-catalog/domain";
import type { EscalaShift } from "./types";

export function branchWorkforceClockId(branchCode: string, markings: TurnoClockMarks) {
  return `global-clock-${createHash("sha256").update(`${branchCode}\0${markingKey(markings)}`).digest("hex").slice(0, 24)}`;
}

export function validateDefaultWorkforceShift(shift: EscalaShift, day: string) {
  const geometry = markingsFromShift(shift);
  const markings = geometry.ok && readTurnoClockMarks(geometry.markings.join(" "));
  if (!markings) throw new EscalaError(422, "ESCALA_WORKFORCE_INVALID_SHIFT", "O horário precisa ter marcações válidas no mesmo dia.");
  if (!fitsTurnoWorkBlockLimit(markings)) {
    throw new EscalaError(422, "TURNO_WORK_BLOCK_LIMIT", `Cada período do horário padrão pode ter no máximo ${TURNO_WORK_BLOCK_LIMIT_CLOCK} de trabalho.`);
  }
  const mealIssue = turnoClockMealIssue(markings);
  if (mealIssue) throw new EscalaError(422, "TURNO_MEAL_MINIMUM", mealIssue);

  const [before, after] = turnoClockWorkMinutes(markings);
  const duration = before + after;
  const meal = after ? Number(clockMinutes(markings[2])) - Number(clockMinutes(markings[1])) : 0;
  if (duration > 360 && meal > maximumMealMinutes({}, day)) {
    throw new EscalaError(422, "MEAL_INTERVAL_EXCESSIVE", "Horário padrão sem vigência específica não pode usar um intervalo superior a 02:00.");
  }
  const last = shift.segments.at(-1)?.end ?? 0;
  if (shift.segments[0].start < 300 || last > 1320) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_NIGHT_SHIFT", "Horário noturno deve ser tratado no planejamento com as regras da vigência conferidas.");
  }
  return duration;
}

export function validateBranchWorkforceShift(shift: EscalaShift, day: string) {
  if (validateDefaultWorkforceShift(shift, day) > Math.min(dailyMinuteCeiling(day), legalWeeklyHours(day) * 12)) {
    throw new EscalaError(422, "ESCALA_WORKFORCE_SHIFT_LOAD", "O horário ultrapassa a jornada padrão vigente.");
  }
}
