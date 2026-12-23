import { describe, expect, it } from "vitest";
import { generateJornadaHistoryPdf, getJornadaPdfDebugGroups } from "./pdf";

async function readPages(pdf: Buffer) {
  const { getDocument } = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = getDocument({ data: new Uint8Array(pdf), useSystemFonts: true, disableFontFace: true });
  try {
    const doc = await task.promise;
    return await Promise.all(
      Array.from({ length: doc.numPages }, async (_, index) => {
        const content = await (await doc.getPage(index + 1)).getTextContent();
        return content.items.flatMap(item => ("str" in item && item.str.trim() ? [{ text: item.str, y: item.transform[5] as number }] : []));
      }),
    );
  } finally {
    await task.destroy();
  }
}

function sameSchedule(count: number, nameSuffix = "") {
  const record = {
    id: "cm123",
    createdAt: new Date("2026-05-07T12:00:00Z"),
    horariosOriginal: "08:00 12:00 13:00 17:00",
    horariosNormalizado: "08:00 12:00 13:00 17:00",
    valido: true,
    mensagem: "Jornada válida",
    duracaoCalculada: "08:00",
    tipoDia: "util",
    codigo: "U123",
    horasSemanais: 44,
    horasMensais: 220,
    intervalo: "1h",
  };
  return Array.from({ length: count }, (_, index) => ({
    nome: `Pessoa ${String(index + 1).padStart(3, "0")}${nameSuffix}`,
    matricula: `M${1000 + index}`,
    dataAlteracao: "2026-05-08",
    records: [record],
  }));
}

describe("generateJornadaHistoryPdf", () => {
  it.each([30, 44, 60, 100])("paginates a group of %i people repeating the group header", async count => {
    const pages = await readPages(await generateJornadaHistoryPdf(sameSchedule(count)));

    expect(pages.length).toBeLessThanOrEqual(Math.ceil(count / 29) + 1);
    const withPeople = pages.filter(page => page.some(item => /^\d+\. Pessoa/.test(item.text)));
    for (const page of withPeople) {
      const text = page.map(item => item.text).join(" ");
      expect(text).toContain("COLABORADOR");
      expect(text).toContain("Código: U123");
      // Rows stay above the footer rule.
      expect(Math.min(...page.filter(item => /Pessoa \d/.test(item.text)).map(item => item.y))).toBeGreaterThan(841.89 - 760);
    }
    const names = pages.flatMap(page => page.map(item => item.text)).filter(text => /^\d+\. Pessoa/.test(text));
    expect(names).toEqual(sameSchedule(count).map((entry, index) => `${index + 1}. ${entry.nome}`));
  });

  it("keeps a long name on its own row and does not add ellipsis to text that fits", async () => {
    const [page] = await readPages(
      await generateJornadaHistoryPdf(
        sameSchedule(2, " com um nome completo extraordinariamente longo que ultrapassa a largura da coluna de colaborador do relatório"),
      ),
    );
    const rows = page.filter(item => /^\d+\. Pessoa/.test(item.text));
    expect(rows).toHaveLength(2);
    expect(rows.every(item => item.text.endsWith("…"))).toBe(true);
    expect(page.map(item => item.text)).toContain("08:00 12:00 13:00 17:00");
    expect(page.some(item => item.text.startsWith("do relatório"))).toBe(false);
  });
  it("generates a PDF report for selected history records", async () => {
    const pdf = await generateJornadaHistoryPdf([
      {
        nome: "Pessoa Teste",
        matricula: "",
        dataAlteracao: "2026-05-07",
        records: [
          {
            id: "cm123",
            createdAt: new Date("2026-05-07T12:00:00Z"),
            horariosOriginal: "08:00 12:00 13:00 17:00",
            horariosNormalizado: "08:00 12:00 13:00 17:00",
            valido: true,
            mensagem: "Jornada válida: Jornada de 08:00",
            duracaoCalculada: "08:00",
            tipoDia: "util",
            codigo: "123",
            horasSemanais: 44,
            horasMensais: 220,
            intervalo: "1h",
            user: { name: "Operador", email: "operador@example.com" },
          },
        ],
      },
    ]);

    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
    expect(pdf.byteLength).toBeGreaterThan(500);
  });

  it("groups people with the same schedule and change date", async () => {
    const records = [
      {
        id: "cm123",
        createdAt: new Date("2026-05-07T12:00:00Z"),
        horariosOriginal: "08:00 12:00 13:00 17:00",
        horariosNormalizado: "08:00 12:00 13:00 17:00",
        valido: true,
        mensagem: "Jornada válida: Jornada de 08:00",
        duracaoCalculada: "08:00",
        tipoDia: "util",
        codigo: "U123",
        horasSemanais: 44,
        horasMensais: 220,
        intervalo: "1h",
        user: { name: "Operador", email: "operador@example.com" },
      },
      {
        id: "cm456",
        createdAt: new Date("2026-05-07T12:00:01Z"),
        horariosOriginal: "08:00 12:00",
        horariosNormalizado: "08:00 12:00",
        valido: true,
        mensagem: "Jornada Sábado - 4h",
        duracaoCalculada: "04:00",
        tipoDia: "sabado",
        codigo: "S456",
        horasSemanais: 4,
        horasMensais: 20,
        intervalo: null,
        user: { name: "Operador", email: "operador@example.com" },
      },
    ];

    const pdf = await generateJornadaHistoryPdf([
      {
        nome: "Pessoa Um",
        matricula: "",
        dataAlteracao: "2026-05-08",
        records,
      },
      {
        nome: "Pessoa Dois",
        matricula: "200",
        dataAlteracao: "2026-05-08",
        records,
      },
    ]);

    expect(pdf.subarray(0, 4).toString()).toBe("%PDF");
    expect(pdf.byteLength).toBeGreaterThan(500);
  });

  it("keeps the same schedule separated when change dates are different", () => {
    const records = [
      {
        id: "cm123",
        createdAt: new Date("2026-05-07T12:00:00Z"),
        horariosOriginal: "08:00 12:00 13:00 17:00",
        horariosNormalizado: "08:00 12:00 13:00 17:00",
        valido: true,
        mensagem: "Jornada válida: Jornada de 08:00",
        duracaoCalculada: "08:00",
        tipoDia: "util",
        codigo: "U123",
        horasSemanais: 44,
        horasMensais: 220,
        intervalo: "1h",
        user: { name: "Operador", email: "operador@example.com" },
      },
    ];

    expect(
      getJornadaPdfDebugGroups([
        {
          nome: "Pessoa Um",
          matricula: "",
          dataAlteracao: "2026-05-08",
          records,
        },
        {
          nome: "Pessoa Dois",
          matricula: "",
          dataAlteracao: "2026-05-09",
          records,
        },
      ]),
    ).toEqual([
      {
        dataAlteracao: "2026-05-08",
        horarios: "08:00 12:00 13:00 17:00",
        codigo: "U123",
        peopleCount: 1,
      },
      {
        dataAlteracao: "2026-05-09",
        horarios: "08:00 12:00 13:00 17:00",
        codigo: "U123",
        peopleCount: 1,
      },
    ]);
  });
});
