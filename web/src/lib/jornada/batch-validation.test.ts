import { strToU8, zipSync } from "fflate";
import { describe, expect, it } from "vitest";
import { DEFAULT_JORNADA_RULES } from "./default-rules";
import { DEFAULT_JORNADA_BATCH_CONFIG, NON_SUBORDINATE_SCHEDULE_LABEL, normalizarHorarioLote, validarJornadaBatchXlsx } from "./batch-validation";
import { validarJornadaManual } from "./validator";

function createWorkbook(sheetXml: string) {
  return Buffer.from(zipSync({ "xl\\sheet1.xml": strToU8(sheetXml) }));
}

describe("normalizarHorarioLote", () => {
  it("corrige somente imprecisão de Excel próxima ao minuto cheio", () => {
    expect(normalizarHorarioLote(0.5659722)).toBe("13:35");
    expect(normalizarHorarioLote("13:34:59.9980800")).toBe("13:35");
    expect(normalizarHorarioLote("13:59")).toBe("13:59");
    expect(normalizarHorarioLote(".5657")).toBe("13:34");
  });
});

describe("validarJornadaBatchXlsx", () => {
  it("mantém linhas ilegíveis, incompletas e ENC com o número original", async () => {
    const contents = ["08:00 às 12:00", "por conferir", "08:00 12:00 / ilegível", "NÃO SUBORNIDADO Á HORÁRIO", ""];
    const buffer = createWorkbook(
      `<worksheet><sheetData><row r="12"><c r="A12" t="inlineStr"><is><t>Matrícula</t></is></c></row>${contents
        .map((value, index) => {
          const row = index * 2 + 3;
          return `<row r="${row}"><c r="A${row}"><v>${index + 1}</v></c><c r="B${row}" t="inlineStr"><is><t>${value}</t></is></c></row>`;
        })
        .join("")}</sheetData></worksheet>`,
    );
    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "jornadas.xlsx",
      config: { ...DEFAULT_JORNADA_BATCH_CONFIG, usarHorariosAgrupados: true },
      rules: DEFAULT_JORNADA_RULES,
    });
    expect(report).toMatchObject({ linhasLidas: 6, linhasIgnoradas: 1, totalLinhas: 5, validos: 2, erros: 3 });
    expect(report.linhasComErro.map(({ numeroLinha, matricula }) => [numeroLinha, matricula])).toEqual([
      [5, "2"],
      [7, "3"],
      [11, "5"],
    ]);
    expect(report.linhas[3].resultado?.mensagem).toBe("Não subordinado a horário");
  });

  it("não emite relatório sem nenhuma linha avaliável", async () => {
    const buffer = createWorkbook('<worksheet><sheetData><row r="3"><c r="A3" t="inlineStr"><is><t>Matrícula</t></is></c></row></sheetData></worksheet>');
    await expect(
      validarJornadaBatchXlsx({
        buffer,
        fileName: "jornadas.xlsx",
        config: { ...DEFAULT_JORNADA_BATCH_CONFIG, usarHorariosAgrupados: true },
        rules: DEFAULT_JORNADA_RULES,
      }),
    ).rejects.toThrow("Nenhuma linha de colaborador");
  });

  it("aplica o mesmo limite às horas trabalhadas do manual, descontando o intervalo", async () => {
    const markings = ["07:36 11:30 13:30 18:00", "05:00 10:00 11:00 16:01"];
    const rules = [
      {
        ...DEFAULT_JORNADA_RULES[0],
        nome: "Jornada 42h",
        duracaoMinutos: 504,
        diasValidos: ["util"],
        intervaloMin: 60,
        intervaloMax: 120,
        limitePeriodoMinutos: 300,
      },
      {
        ...DEFAULT_JORNADA_RULES[0],
        nome: "Mais de 10h",
        duracaoMinutos: 601,
        diasValidos: ["util"],
        intervaloMin: 60,
        intervaloMax: 120,
        limitePeriodoMinutos: 360,
      },
    ];
    const buffer = createWorkbook(
      `<worksheet><sheetData>${markings
        .map(
          (hours, index) =>
            `<row r="${index + 3}"><c r="A${index + 3}"><v>${index + 1}</v></c><c r="B${index + 3}" t="inlineStr"><is><t>${hours}</t></is></c></row>`,
        )
        .join("")}</sheetData></worksheet>`,
    );
    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "jornadas.xlsx",
      config: { ...DEFAULT_JORNADA_BATCH_CONFIG, usarHorariosAgrupados: true },
      rules,
    });

    expect(markings.map(horarios => validarJornadaManual({ horarios }, rules).valido)).toEqual([true, false]);
    expect(report.linhas[0]?.resultado).toMatchObject({ valido: true, duracaoCalculada: "08:24", intervalo: "02:00" });
    expect(report.linhas[1]?.resultado).toMatchObject({ valido: false, mensagem: "Duração trabalhada excede 10h: 10:01" });
  });

  it.each([
    { validarPeriodos: true, validarJornada: false, validarIntervalos: false, valido: false, reason: "Período único > 04:30: 05:00" },
    { validarPeriodos: false, validarJornada: true, validarIntervalos: false, valido: true, reason: "Jornada configurada" },
    { validarPeriodos: false, validarJornada: false, validarIntervalos: true, valido: false, reason: "requer intervalo" },
  ])("respeita as opções escolhidas em jornadas com duas marcações", async ({ valido, reason, ...toggles }) => {
    const buffer = createWorkbook(
      '<worksheet><sheetData><row r="3"><c r="A3"><v>1</v></c><c r="B3" t="inlineStr"><is><t>07:00 12:00</t></is></c></row></sheetData></worksheet>',
    );
    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "jornadas.xlsx",
      config: { ...DEFAULT_JORNADA_BATCH_CONFIG, usarHorariosAgrupados: true, ...toggles },
      rules: [
        {
          ...DEFAULT_JORNADA_RULES[0],
          nome: "Jornada configurada",
          duracaoMinutos: 300,
          diasValidos: ["util"],
          intervaloMin: 15,
          intervaloMax: 60,
          limitePeriodoMinutos: 270,
        },
      ],
    });

    expect(report.linhas[0]?.resultado).toMatchObject({ valido, mensagem: expect.stringContaining(reason) });
  });

  it("reads the first logical sheet with its name, preserving order, duplicates and midnight", async () => {
    const files: Record<string, Uint8Array> = {};
    const ns = "http://schemas.openxmlformats.org";
    const office = `${ns}/officeDocument/2006/relationships`;
    files["xl/workbook.xml"] = strToU8(`<workbook xmlns="${ns}/spreadsheetml/2006/main" xmlns:r="${office}"><sheets>
      <sheet name="Jornada atual" sheetId="2" r:id="actual"/>
      <sheet name="Histórico" sheetId="1" r:id="old"/>
    </sheets></workbook>`);
    files["xl/_rels/workbook.xml.rels"] = strToU8(`<Relationships xmlns="${ns}/package/2006/relationships">
      <Relationship Id="old" Type="${office}/worksheet" Target="worksheets/sheet1.xml"/>
      <Relationship Id="actual" Type="${office}/worksheet" Target="/xl/worksheets/sheet2.xml"/>
    </Relationships>`);
    files["xl/worksheets/sheet1.xml"] = strToU8("<worksheet><sheetData/></worksheet>");
    const markings = ["13:00 17:00 08:00 12:00", "08:00 12:00 12:00 13:00 17:00", "00:00 04:00"];
    files["xl/worksheets/sheet2.xml"] = strToU8(
      `<worksheet><sheetData>${markings
        .map(
          (hours, index) =>
            `<row r="${index + 3}"><c r="A${index + 3}"><v>${index + 1}</v></c><c r="B${index + 3}" t="inlineStr"><is><t>${hours}</t></is></c></row>`,
        )
        .join("")}</sheetData></worksheet>`,
    );
    const report = await validarJornadaBatchXlsx({
      buffer: Buffer.from(zipSync(files)),
      fileName: "jornadas.xlsx",
      config: { ...DEFAULT_JORNADA_BATCH_CONFIG, usarHorariosAgrupados: true },
      rules: DEFAULT_JORNADA_RULES,
    });

    expect(report.nomePlanilha).toBe("Jornada atual");
    expect(report.linhas.map(line => line.horarios.join(" "))).toEqual(markings);
    expect(report.linhas.map(line => line.resultado?.valido)).toEqual([false, false, true]);
    expect(report.linhas[2]?.resultado).toMatchObject({ duracaoCalculada: "04:00", horasSemanais: 24 });
  });

  it("lê relatório 110 e valida 13:35 sem transformar em 13:34", async () => {
    const buffer = createWorkbook(`<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="1"><c r="C1" t="inlineStr"><is><t>J MARTINS SUPERMERCADOS PLANALTO LTDA</t></is></c></row>
          <row r="3"><c r="A3" t="inlineStr"><is><t>Nome</t></is></c><c r="E3" t="inlineStr"><is><t>Cargo</t></is></c><c r="I3" t="inlineStr"><is><t>Horário</t></is></c></row>
          <row r="121">
            <c r="A121"><v>7376</v></c>
            <c r="C121" t="inlineStr"><is><t>KATRYN FERNANDA CHIQUITO SARTORI</t></is></c>
            <c r="E121" t="inlineStr"><is><t>CAIXA</t></is></c>
            <c r="I121"><v>.5659722</v></c>
            <c r="K121"><v>.7083333</v></c>
            <c r="L121"><v>.7604167</v></c>
            <c r="N121"><v>.9236111</v></c>
          </row>
        </sheetData>
      </worksheet>`);

    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "FPRE110.xlsx",
      config: DEFAULT_JORNADA_BATCH_CONFIG,
      rules: DEFAULT_JORNADA_RULES,
    });

    expect(report.totalLinhas).toBe(1);
    expect(report.validos).toBe(1);
    expect(report.erros).toBe(0);
    expect(report.linhas[0]?.horariosOriginais).toBe("13:35 17:00 18:15 22:10");
    expect(report.linhas[0]?.resultado?.duracaoCalculada).toBe("07:20");
  });

  it("respeita limite configurado de 5 horas na validação em lote", async () => {
    const buffer = createWorkbook(`<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="3">
            <c r="A3"><v>9003</v></c>
            <c r="C3" t="inlineStr"><is><t>JORNADA CONFIGURÁVEL</t></is></c>
            <c r="E3" t="inlineStr"><is><t>OPERADOR</t></is></c>
            <c r="I3" t="inlineStr"><is><t>07:00</t></is></c>
            <c r="K3" t="inlineStr"><is><t>12:00</t></is></c>
            <c r="L3" t="inlineStr"><is><t>13:00</t></is></c>
            <c r="N3" t="inlineStr"><is><t>16:00</t></is></c>
          </row>
        </sheetData>
      </worksheet>`);
    const rules = DEFAULT_JORNADA_RULES.map(rule =>
      rule.duracaoMinutos === 480 && rule.diasValidos.includes("util") ? { ...rule, limitePeriodoMinutos: 300 } : rule,
    );

    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "FPRE110.xlsx",
      config: DEFAULT_JORNADA_BATCH_CONFIG,
      rules,
    });

    expect(report.validos).toBe(1);
    expect(report.erros).toBe(0);
  });

  it("contabiliza jornada 00:00 como não subordinada a horário", async () => {
    const buffer = createWorkbook(`<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="3">
            <c r="A3"><v>9001</v></c>
            <c r="C3" t="inlineStr"><is><t>COLABORADOR SEM ESCALA</t></is></c>
            <c r="E3" t="inlineStr"><is><t>OPERADOR</t></is></c>
            <c r="I3"><v>0</v></c>
            <c r="K3"><v>0</v></c>
            <c r="L3"><v>0</v></c>
            <c r="N3"><v>0</v></c>
          </row>
        </sheetData>
      </worksheet>`);

    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "FPRE110.xlsx",
      config: DEFAULT_JORNADA_BATCH_CONFIG,
      rules: DEFAULT_JORNADA_RULES,
    });

    expect(report.totalLinhas).toBe(1);
    expect(report.validos).toBe(1);
    expect(report.erros).toBe(0);
    expect(report.linhas[0]?.jornadaCompleta).toBe(NON_SUBORDINATE_SCHEDULE_LABEL);
    expect(report.linhas[0]?.resultado?.mensagem).toBe(NON_SUBORDINATE_SCHEDULE_LABEL);
    expect(report.jornadasRepetidas[NON_SUBORDINATE_SCHEDULE_LABEL]).toBe(1);
  });

  it("lê formato agrupado com código na coluna A e jornada na coluna B", async () => {
    const buffer = createWorkbook(`<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="3">
            <c r="A3" t="inlineStr"><is><t>J001</t></is></c>
            <c r="B3" t="inlineStr"><is><t>08:00 às 12:00 e 13:00 às 17:00</t></is></c>
          </row>
        </sheetData>
      </worksheet>`);

    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "agrupado.xlsx",
      config: {
        ...DEFAULT_JORNADA_BATCH_CONFIG,
        usarHorariosAgrupados: true,
      },
      rules: DEFAULT_JORNADA_RULES,
    });

    expect(report.totalLinhas).toBe(1);
    expect(report.linhas[0]?.matricula).toBe("J001");
    expect(report.linhas[0]?.horarios).toEqual(["08:00", "12:00", "13:00", "17:00"]);
    expect(report.linhas[0]?.resultado?.duracaoCalculada).toBe("08:00");
  });

  it("lê linha de sábado sem nome e aponta cada linha com erro", async () => {
    const buffer = createWorkbook(`<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="3">
            <c r="A3"><v>7707</v></c>
            <c r="C3" t="inlineStr"><is><t>ROGERIO SANTOS DE MENESES</t></is></c>
            <c r="E3" t="inlineStr"><is><t>BALCONISTA</t></is></c>
            <c r="I3" t="inlineStr"><is><t>09:00</t></is></c>
            <c r="K3" t="inlineStr"><is><t>12:00</t></is></c>
            <c r="L3" t="inlineStr"><is><t>13:00</t></is></c>
            <c r="N3" t="inlineStr"><is><t>16:00</t></is></c>
          </row>
          <row r="4">
            <c r="H4" t="inlineStr"><is><t>Sábado:</t></is></c>
            <c r="I4" t="inlineStr"><is><t>09:00</t></is></c>
            <c r="K4" t="inlineStr"><is><t>12:00</t></is></c>
            <c r="L4" t="inlineStr"><is><t>13:00</t></is></c>
            <c r="N4" t="inlineStr"><is><t>16:00</t></is></c>
          </row>
        </sheetData>
      </worksheet>`);

    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "FPRE110.xlsx",
      config: DEFAULT_JORNADA_BATCH_CONFIG,
      rules: DEFAULT_JORNADA_RULES,
    });

    expect(report.totalLinhas).toBe(2);
    expect(report.linhas[1]?.nome).toBe("ROGERIO SANTOS DE MENESES");
    expect(report.linhas[1]?.cargo).toBe("BALCONISTA - Sábado");
    expect(report.linhas[0]?.resultado?.valido).toBe(false);
    expect(report.linhas[1]?.resultado?.valido).toBe(false);
    expect(report.erros).toBe(2);
    expect(report.linhasComErro.map(line => line.numeroLinha)).toEqual([3, 4]);
  });

  it.each([
    { remainingHours: '<c r="L4" t="inlineStr"><is><t>14:00</t></is></c><c r="N4" t="inlineStr"><is><t>18:00</t></is></c>', accepted: false },
    { remainingHours: '<c r="L4"><v>0</v></c><c r="N4"><v>0</v></c>', accepted: true },
  ])("aplica a regra de complemento de sábado quando a jornada principal é 08:00 (válido: $accepted)", async ({ remainingHours, accepted }) => {
    const buffer = createWorkbook(`<?xml version="1.0" encoding="UTF-8"?>
      <worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
        <sheetData>
          <row r="3">
            <c r="A3"><v>9002</v></c>
            <c r="C3" t="inlineStr"><is><t>COLABORADOR OITO HORAS</t></is></c>
            <c r="E3" t="inlineStr"><is><t>OPERADOR</t></is></c>
            <c r="I3" t="inlineStr"><is><t>08:00</t></is></c>
            <c r="K3" t="inlineStr"><is><t>12:00</t></is></c>
            <c r="L3" t="inlineStr"><is><t>14:00</t></is></c>
            <c r="N3" t="inlineStr"><is><t>18:00</t></is></c>
          </row>
          <row r="4">
            <c r="H4" t="inlineStr"><is><t>Sábado:</t></is></c>
            <c r="I4" t="inlineStr"><is><t>08:00</t></is></c>
            <c r="K4" t="inlineStr"><is><t>12:00</t></is></c>
            ${remainingHours}
          </row>
        </sheetData>
      </worksheet>`);

    const report = await validarJornadaBatchXlsx({
      buffer,
      fileName: "FPRE110.xlsx",
      config: DEFAULT_JORNADA_BATCH_CONFIG,
      rules: DEFAULT_JORNADA_RULES,
    });

    expect(report.totalLinhas).toBe(2);
    expect(report.validos).toBe(accepted ? 2 : 1);
    expect(report.erros).toBe(accepted ? 0 : 1);
    if (accepted) {
      expect(report.linhas[1]?.resultado).toMatchObject({
        tipoDia: "Sábado",
        duracaoCalculada: "04:00",
        horasSemanais: 44,
        horasMensais: 220,
      });
    } else {
      expect(report.linhas[1]?.resultado?.mensagem).toContain("Sábado deve ter jornada de 04:00");
    }
  });
});
