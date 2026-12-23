import { describe, expect, it } from "vitest";
import { workbookDiagnosticsText } from "./schedule-workbook-copy";

describe("texto para copiar os erros da importação", () => {
  it("lista cada linha na ordem da planilha, com a pessoa e como corrigir", () => {
    const text = workbookDiagnosticsText("Importação não concluída.", {
      general: [{ source: "FILE", title: "Coluna ausente", message: "Falta a matrícula." }],
      issues: [
        { line: 9, message: "Valor inválido." },
        {
          line: 7,
          registration: "3001",
          name: "Ana",
          message: "resumo",
          checks: [
            {
              source: "RULE",
              title: "Intervalo curto",
              message: "Informe 01:00.",
              action: "Ajuste a saída.",
              column: "Horário proposto",
              dates: ["2027-01-04"],
            },
          ],
        },
        { line: 9, message: "Valor inválido." },
      ],
    });
    expect(text).toBe(
      [
        "Importação não concluída.",
        "- Coluna ausente\n  Falta a matrícula.",
        "Linha 7 · 3001 · Ana\n- Intervalo curto (Coluna: Horário proposto · 04/01/2027)\n  Informe 01:00.\n  Como corrigir: Ajuste a saída.",
        "Linha 9\n- Valor inválido.",
      ].join("\n\n"),
    );
  });

  it("inclui o horário proposto e o limite do trecho", () => {
    const text = workbookDiagnosticsText("Erros", {
      issues: [
        {
          line: 8,
          message: "Trecho longo.",
          clock: ["07:00", "14:00", "15:00", "17:00"],
          workMinutes: 540,
          periods: [{ period: "BEFORE", start: "07:00", end: "14:00", minutes: 420, maxMinutes: 360 }],
        },
      ],
    });
    expect(text).toContain("Horário proposto: 07:00–14:00 / 15:00–17:00 (trabalho 09:00)");
    expect(text).toContain("Antes do intervalo (07:00–14:00): 07:00 de trabalho, limite de 06:00.");
  });
});
