import { describe, expect, it } from "vitest";
import { newInput } from "@/components/escalas/workspace/workspace-model";
import { scheduleWorkbookDiagnosticsSchema } from "./schedule-workbook-contracts";
import { scheduleWorkbookConflictDetails } from "./schedule-workbook-diagnostics";
import type { EscalaIssue } from "../types";

const line = new Map([["p1", 19]]);
const conflict = (code: string, date: string, message: string, periodStart?: string): EscalaIssue => ({
  code,
  date,
  message,
  employeeId: "p1",
  severity: "ERROR",
  periodStart,
});

describe("diagnóstico da importação de Escalas", () => {
  it("explica uma só vez quando 08h34 em cinco dias é a causa comprovada de 42h50 na semana", () => {
    const input = newInput("02", "Filial sintética", "2026-12", 42);
    const dates = [15, 16, 17, 18, 19].map(day => `2026-12-${day}`);
    input.assignments = dates.map(date => ({ employeeId: "p1", date, kind: "WORK", shiftId: input.shifts[0].id }));
    const daily = dates.map(date => ({ ...conflict("MANUAL_SHIFT_WEEKLY_HOURS", date, "Duração diferente."), referenceMinutes: 504, actualMinutes: 514 }));
    const weekly = {
      ...conflict("WEEKLY_LIMIT", "2026-12-13", "A semana soma 42:50. O máximo é 42:00."),
      referenceMinutes: 2520,
      actualMinutes: 2570,
      periodEnd: "2026-12-19",
    };
    const get = (week: EscalaIssue) => scheduleWorkbookDiagnosticsSchema.parse(scheduleWorkbookConflictDetails(input, [...daily, week], line)).issues[0].checks;
    expect(get(weekly)).toEqual([
      expect.objectContaining({ dates, column: "Horário proposto", message: expect.stringMatching(/08h34.+08h24.+10 min.+50 min.+42:50.+42:00/) }),
    ]);
    expect(get({ ...weekly, actualMinutes: 2580 })).toHaveLength(2);
  });
  it("mantém todas as datas de um horário tardio, sem repetir a mesma correção", () => {
    const input = newInput("06", "Filial sintética", "2026-12", 42);
    const dates = [13, 15, 17, 18, 19, 20, 22, 24].map(day => `2026-12-${day}`);
    const message = "O horário termina às 20:20. O fechamento configurado é às 20:00.";
    const issues = dates.flatMap(date => [conflict("STORE_CLOSING_EXCEEDED", date, message), conflict("STORE_CLOSING_EXCEEDED", date, message)]);
    const result = scheduleWorkbookDiagnosticsSchema.parse(scheduleWorkbookConflictDetails(input, issues, line));
    expect(result.issues).toHaveLength(1);
    expect(result.issues[0].checks).toEqual([
      { source: "RULE", title: "Saída depois do fechamento", message, action: expect.stringContaining("Horário proposto"), column: "Horário proposto", dates },
    ]);
  });

  it("mantém a ocorrência mais longa e mostra quando a sequência começa no histórico", () => {
    const input = newInput("06", "Filial sintética", "2026-12", 42);
    input.scheduleWorkbookDates = ["2026-12-13", "2026-12-14", "2026-12-15", "2026-12-16"];
    const issues = [
      conflict("SUNDAY_ROTATION", "2026-12-13", "Dois domingos seguidos.", "2026-12-06"),
      conflict("WORK_STREAK", "2026-12-15", "Seis dias seguidos.", "2026-12-10"),
      conflict("WORK_STREAK", "2026-12-16", "Sete dias seguidos.", "2026-12-10"),
    ];
    const checks = scheduleWorkbookConflictDetails(input, issues, line).issues[0].checks;
    expect(checks).toEqual([
      expect.objectContaining({
        source: "HISTORY",
        title: "Domingos trabalhados seguidos",
        message: expect.stringContaining("06/12/2026"),
        action: expect.stringContaining("domingo editável"),
      }),
      expect.objectContaining({
        source: "HISTORY",
        title: "Dias de trabalho seguidos",
        message: expect.stringMatching(/Sete.+10\/12\/2026/),
        action: expect.stringContaining("folga (F)"),
      }),
    ]);
  });

  it("identifica a marcação salva que a célula em branco manteve na conferência semanal", () => {
    const input = newInput("02", "Filial sintética", "2026-12", 42);
    const issue = { ...conflict("FIVE_BY_TWO", "2026-12-20", "A semana tem 3 folgas."), periodEnd: "2026-12-26" };
    const saved = new Map([
      [
        "p1",
        [
          { date: "2026-12-23", kind: "OFF" as const },
          { date: "2026-12-29", kind: "OFF" as const },
        ],
      ],
    ]);
    const { issues } = scheduleWorkbookDiagnosticsSchema.parse(scheduleWorkbookConflictDetails(input, [issue], line, saved));
    expect(issues[0].checks).toEqual([
      expect.objectContaining({
        source: "DRAFT",
        message: expect.stringContaining("23/12/2026 (folga)"),
        action: expect.stringContaining("Preencha as células"),
      }),
    ]);
    expect(issues[0].checks?.[0].message).not.toContain("29/12/2026");
  });

  it("informa a regra diária e semanal aplicável uma vez e preserva conflitos gerais", () => {
    const input = newInput("06", "Filial sintética", "2026-12", 42);
    input.policy.dailyLimitMinutes = 504;
    const date = "2026-12-14";
    const issues = [
      { ...conflict("MANUAL_SHIFT_WEEKLY_HOURS", date, "Carga do cadastro incompatível."), referenceMinutes: 504 },
      { ...conflict("DAILY_LIMIT", date, "O horário soma 08:54. O limite diário aprovado é 08:24."), referenceMinutes: 504 },
      { ...conflict("DISTRIBUTION_DAILY_LIMIT", date, "O limite do regime é 08:24."), referenceMinutes: 504 },
      { ...conflict("WEEKLY_LIMIT", date, "50:24 de trabalho para um máximo de 42:00."), periodEnd: "2026-12-19" },
      conflict("WEEKLY_MINUTES", date, "Carga semanal excedida."),
      { ...conflict("COVERAGE_DEFICIT", date, "Cobertura insuficiente no caixa das 13:00 às 14:00."), employeeId: undefined },
    ];
    const result = scheduleWorkbookDiagnosticsSchema.parse(scheduleWorkbookConflictDetails(input, issues, line));
    expect(result.issues[0].checks?.map(check => check.title)).toEqual(["Horário diferente da jornada cadastrada", "Carga semanal acima do limite"]);
    expect(result.issues[0].checks?.[1].message).toMatch(/14\/12\/2026 a 19\/12\/2026.+50:24.+42:00/);
    expect(result.general).toEqual([expect.objectContaining({ title: "Cobertura mínima da filial" })]);
    issues[0].referenceMinutes = 510;
    const conflictingReference = scheduleWorkbookConflictDetails(input, issues, line).issues[0].checks;
    expect(conflictingReference?.map(check => check.title)).toContain("Duração diária acima do limite");
  });
});
