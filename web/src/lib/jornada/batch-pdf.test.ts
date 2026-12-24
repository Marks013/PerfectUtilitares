import { describe, expect, it } from "vitest";
import { formatBatchLineLabel, generateJornadaBatchReportPdf, getBatchDetailedScheduleGroups } from "./batch-pdf";
import type { JornadaBatchReport } from "./batch-validation";

describe("generateJornadaBatchReportPdf", () => {
  it("mostra matricula junto do nome na identificacao da linha", () => {
    expect(
      formatBatchLineLabel({
        matricula: "7707",
        nome: "ROGERIO SANTOS DE MENESES",
      }),
    ).toBe("7707 - ROGERIO SANTOS DE MENESES");
  });

  it("agrupa o PDF detalhado pelo horario principal e anexa o sabado ao colaborador", () => {
    const report: JornadaBatchReport = {
      arquivoOrigem: "FPRE110.xlsx",
      nomePlanilha: "Planilha1",
      linhasLidas: 2,
      linhasIgnoradas: 0,
      totalLinhas: 2,
      validos: 2,
      erros: 0,
      avisos: 0,
      jornadasRepetidas: {
        "08:00 - 12:00 - 14:00 - 18:00": 1,
        "08:00 - 12:00": 1,
      },
      linhasComErro: [],
      linhas: [
        {
          numeroLinha: 3,
          matricula: "100",
          nome: "ANA TESTE",
          cargo: "CAIXA",
          horarios: ["08:00", "12:00", "14:00", "18:00"],
          horariosOriginais: "08:00 12:00 14:00 18:00",
          jornadaCompleta: "08:00 - 12:00 - 14:00 - 18:00",
        },
        {
          numeroLinha: 4,
          matricula: "100",
          nome: "ANA TESTE",
          cargo: "CAIXA",
          horarios: ["08:00", "12:00"],
          horariosOriginais: "08:00 12:00",
          jornadaCompleta: "08:00 - 12:00",
          linhaSabado: true,
        },
      ],
    };

    expect(getBatchDetailedScheduleGroups(report)).toEqual([
      {
        horarioPrincipal: "08:00 - 12:00 - 14:00 - 18:00",
        colaboradores: [
          {
            identificacao: "100 - ANA TESTE",
            nome: "ANA TESTE",
            matricula: "100",
            horarioPrincipal: "08:00 - 12:00 - 14:00 - 18:00",
            horarioSabado: "08:00 - 12:00",
          },
        ],
      },
    ]);
  });

  it("gera relatório PDF da validação em lote", async () => {
    const report: JornadaBatchReport = {
      arquivoOrigem: "FPRE110.xlsx",
      nomePlanilha: "Planilha1",
      linhasLidas: 4,
      linhasIgnoradas: 2,
      totalLinhas: 2,
      validos: 1,
      erros: 1,
      avisos: 0,
      jornadasRepetidas: {
        "13:35 - 17:00 - 18:15 - 22:10": 1,
        "08:00 - 12:00 - 13:00 - 17:00": 1,
      },
      linhas: [],
      linhasComErro: [
        {
          numeroLinha: 10,
          matricula: "123",
          nome: "COLABORADOR TESTE",
          cargo: "OPERADOR",
          horarios: ["13:35", "17:00", "18:15", "22:10"],
          horariosOriginais: "13:35 17:00 18:15 22:10",
          jornadaCompleta: "13:35 - 17:00 - 18:15 - 22:10",
          resultado: {
            valido: false,
            mensagem: "Jornada nao encontrada",
            duracaoCalculada: "07:20",
            tipoDia: "util",
            horasSemanais: 0,
            horasMensais: 0,
          },
        },
      ],
    };

    const pdf = await generateJornadaBatchReportPdf(report);

    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
    expect(pdf.byteLength).toBeGreaterThan(500);
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true, disableFontFace: true });
    try {
      const doc = await task.promise;
      const content = await (await doc.getPage(1)).getTextContent();
      const text = content.items.flatMap(item => ("str" in item ? [item.str] : [])).join(" ");
      expect(text).toMatch(/Lidas:\s*4\s*\|\s*Ignoradas:\s*2/);
      expect(text).toMatch(/Linha 10.*123/);
    } finally {
      await task.destroy();
    }
    await expect(generateJornadaBatchReportPdf({ ...report, totalLinhas: 0 })).rejects.toThrow("sem jornadas conferidas");
  });

  it.each([false, true])("mantém mensagens e horários longos dentro da própria linha (detalhado=%s)", async detalhado => {
    const mensagem =
      "Jornada inválida: o intervalo informado não corresponde a nenhuma regra cadastrada para esta duração; confira as quatro marcações, o limite contínuo de trabalho, o descanso mínimo entre jornadas e a regra ativa antes de reenviar a planilha. FIMDAMENSAGEM";
    const jornada = "07:00 - 09:00 - 09:15 - 11:00 - 12:00 - 14:00 - 14:15 - 16:00 - 16:15 - 17:00 - FIMJORNADA";
    const line = (numeroLinha: number, nome: string) => ({
      numeroLinha,
      matricula: String(numeroLinha),
      nome,
      cargo: "OPERADOR",
      horarios: ["07:00", "11:00"],
      horariosOriginais: "07:00 11:00",
      jornadaCompleta: jornada,
      resultado: { valido: false, mensagem, duracaoCalculada: "04:00", tipoDia: "util", horasSemanais: 0, horasMensais: 0 },
    });
    const linhas = [line(10, "PRIMEIRA PESSOA"), line(11, "SEGUNDA PESSOA")];
    const pdf = await generateJornadaBatchReportPdf(
      {
        arquivoOrigem: "FPRE110.xlsx",
        nomePlanilha: "Planilha1",
        linhasLidas: 2,
        linhasIgnoradas: 0,
        totalLinhas: 2,
        validos: 0,
        erros: 2,
        avisos: 0,
        jornadasRepetidas: { [jornada]: 2 },
        linhas,
        linhasComErro: linhas,
      },
      { detalhado },
    );
    const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true, disableFontFace: true });
    try {
      const doc = await task.promise;
      const content = await (await doc.getPage(1)).getTextContent();
      const items = content.items.flatMap(item =>
        "str" in item && item.str.trim() ? [{ text: item.str, x: item.transform[4] as number, y: item.transform[5] as number }] : [],
      );
      const first = items.find(item => item.text.startsWith("Linha 10"));
      const second = items.find(item => item.text.startsWith("Linha 11"));
      if (!first || !second) throw new Error("As duas linhas com erro deveriam estar na primeira página");
      const errorStarts = items.filter(item => item.text.startsWith("Jornada inválida:"));
      expect(errorStarts).toHaveLength(2);
      const errorColumn = items.filter(item => Math.abs(item.x - errorStarts[0].x) < 0.5 && item.y <= errorStarts[0].y && item.y > second.y - 1);
      // Every wrapped line of row 10 ends above row 11.
      expect(errorColumn.map(item => item.text).join(" ")).toContain("FIMDAMENSAGEM");
      const rowTexts = items.filter(
        item => item.x >= first.x - 0.5 && item.y <= first.y && item.text !== second.text && item.y > second.y && !item.text.startsWith("Linha 11"),
      );
      expect(Math.min(...rowTexts.map(item => item.y))).toBeGreaterThanOrEqual(second.y + 9);
      // No two texts of the page are printed on top of each other.
      for (const [index, item] of items.entries()) {
        for (const other of items.slice(index + 1)) {
          expect(Math.abs(item.x - other.x) < 0.5 && Math.abs(item.y - other.y) < 7, `${item.text} / ${other.text}`).toBe(false);
        }
      }
      expect(items.map(item => item.text).join(" ")).not.toContain("…");
    } finally {
      await task.destroy();
    }
  });
});
