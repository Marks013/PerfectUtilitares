import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { strFromU8, strToU8, unzipSync, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import {
  parseCodigoCsvBuffer,
  parseCodigoImportBuffer,
  parseCodigoJson,
  parseCodigoXlsxBuffer,
} from "./importer";
import { normalizarHorarios } from "./horario-normalizer";

describe("normalizarHorarios", () => {
  it("replica o comportamento do HorarioNormalizer legado", () => {
    expect(normalizarHorarios(" 06:00\t10:00  12:00 15:20 ")).toBe(
      "06:00 10:00 12:00 15:20",
    );
  });
});

describe("codigo import parser", () => {
  it("preserves numeric zero masks and reports unsupported formats at the correct worksheet row", async () => {
    const workbook = unzipSync(readFileSync(resolve("src/lib/codigos/__fixtures__/banco-horario.xlsx")));
    const sheetPath = "xl/worksheets/sheet1.xml";
    const sheet = workbook[sheetPath] && strFromU8(workbook[sheetPath]);
    if (!sheet) throw new Error("A planilha do cenário de teste não foi encontrada.");
    workbook[sheetPath] = strToU8(sheet.replace(/(<c r="A3" s="1"><v>)\d+(<\/v>)/, (_, before, after) => `${before}7${after}`)
      .replace(/<c r="A4"[^>]*><v>\d+<\/v><\/c>/, '<c r="A4" t="inlineStr"><is><t>0008</t></is></c>')
      .replace(/<c r="A5"[^>]*><v>\d+<\/v><\/c>/, '<c r="A5"><v>9.25</v></c>'));

    const result = await parseCodigoXlsxBuffer(Buffer.from(zipSync(workbook)));
    expect(result.importaveis.slice(0, 2)).toMatchObject([
      { linha: 3, codigo: "0007" },
      { linha: 4, codigo: "0008" },
    ]);
    expect(result.erros).toEqual([{ linha: 5, mensagem: expect.stringContaining("como texto") }]);
  });

  it("lê o arquivo de exemplo do banco de horários e ignora cabeçalho/linhas vazias", async () => {
    const file = resolve("src/lib/codigos/__fixtures__/banco-horario.xlsx");
    const result = await parseCodigoXlsxBuffer(readFileSync(file));

    expect(result.erros).toEqual([]);
    expect(result.importaveis.length).toBeGreaterThan(250);
    expect(result.importaveis[0]).toMatchObject({
      codigo: "1038",
      horariosOriginal: "06:00 10:00 12:00 15:20",
      horariosNormalizado: "06:00 10:00 12:00 15:20",
      origem: "XLSX",
      linha: 3,
    });
  });

  it("rejeita conteúdo que não é uma planilha XLSX", async () => {
    await expect(parseCodigoXlsxBuffer(Buffer.from("Código;Horários\n"))).rejects.toMatchObject({
      code: "XLSX_UNSAFE",
    });
  });

  it("importa CSV com separador variavel", () => {
    const result = parseCodigoCsvBuffer(
      Buffer.from("Horario;Descricao\n1038;06:00 10:00 12:00 15:20\n"),
    );

    expect(result.importaveis).toHaveLength(1);
    expect(result.importaveis[0]?.codigo).toBe("1038");
  });

  it("importa JSON canonico e legado", () => {
    const canonical = parseCodigoJson([
      { codigo: "1038", horariosOriginal: "06:00 10:00 12:00 15:20" },
    ]);
    const legacy = parseCodigoJson({
      "06:00 10:00 12:00 15:20": "1038",
    });

    expect(canonical.importaveis[0]?.horariosNormalizado).toBe(
      legacy.importaveis[0]?.horariosNormalizado,
    );
  });

  it("lê arquivo JSON salvo com BOM", async () => {
    const result = await parseCodigoImportBuffer(
      Buffer.from('\uFEFF[{"codigo":"1038","horariosOriginal":"06:00 10:00 12:00 15:20"}]'),
      "codigos.json",
    );

    expect(result.importaveis).toMatchObject([{ codigo: "1038", origem: "JSON" }]);
  });

  it("rejeita linhas com quantidade inválida de horários", () => {
    const result = parseCodigoJson([{ codigo: "X", horariosOriginal: "08:00" }]);

    expect(result.importaveis).toHaveLength(0);
    expect(result.erros[0]?.mensagem).toContain("2 ou 4 horários");
  });

  it("restaura zeros de células numéricas sem mexer nas marcações de uma jornada parcial", () => {
    const result = parseCodigoJson([
      { codigo: 993, horariosOriginal: "07:00 13:00" },
      { codigo: "0003", horariosOriginal: "13:00 19:00 00:00 00:00" },
    ]);
    expect(result.importaveis).toMatchObject([
      { codigo: "0993", horariosNormalizado: "07:00 13:00" },
      { codigo: "0003", horariosNormalizado: "13:00 19:00 00:00 00:00" },
    ]);
  });

  it("mostra por linha o código fora do padrão, sem reaproveitar ou renumerar", () => {
    const result = parseCodigoCsvBuffer(Buffer.from("Código;Jornada\nAB3;07:00 13:00\n0003;13:00 19:00\n"));
    expect(result.erros).toMatchObject([{ linha: 2, mensagem: expect.stringContaining("quatro dígitos") }]);
    expect(result.importaveis).toMatchObject([{ codigo: "0003" }]);
  });
});
