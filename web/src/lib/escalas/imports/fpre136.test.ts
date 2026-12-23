import { parse } from "csv-parse/sync";
import { describe, expect, it, vi } from "vitest";
import { previewEscalaImport, previewEscalaRows, readFpre136WorkforceSource } from "./import";

vi.mock("csv-parse/sync", async original => {
  const actual = await original<typeof import("csv-parse/sync")>();
  return { ...actual, parse: vi.fn(actual.parse) };
});

const options = { branchCode: "2", startDate: "2026-10-26", defaultWeeklyHours: 42 as const };
const header = [["0001", "-", "Empresa", "Pág.:", "1"], ["Quadro de Horários"], ["", "Nome", "Cargo", "Horário"]];
const person = (registration: string, zero = false) => [
  [
    registration,
    "-",
    "Pessoa Sintética",
    "Operador",
    zero ? "00:00" : "07:00",
    "-",
    zero ? "00:00" : "11:00",
    zero ? "00:00" : "13:00",
    "-",
    zero ? "00:00" : "16:20",
  ],
  ["Sábado:", zero ? "00:00" : "07:00", "-", zero ? "00:00" : "11:00", zero ? "00:00" : "13:00", "-", zero ? "00:00" : "16:20", "07:00", "0026"],
];
const rows = () => [
  ...header,
  ["02.01 , ICARAIMA, ADMINISTRATIVO"],
  ["Horário:", "0026", "-", "07:00 11:00 13:00 16:20"],
  ...person("001"),
  ...header,
  ...person("002", true),
  ["06.02 , BIG, LOJA"],
  ...person("003"),
];
const csv = (data: unknown[][]) => data.map(row => row.map(value => `"${String(value).replaceAll('"', '""')}"`).join(",")).join("\r\n");

describe("FPRE136 single report import", () => {
  it.each([
    ["Windows-1252", "latin1", ""],
    ["UTF-8 com BOM", "utf8", "\uFEFF"],
  ] as const)("confere duas filiais no %s com uma leitura do CSV e mantém as prévias independentes", async (_format, encoding, prefix) => {
    const data = [
      ...header,
      ["02.01 ", "Filial A", "Administrativo"],
      ["Horário:", "0026", "-", "Diurno"],
      ...person("001"),
      ["06.02 , Filial B, Loja"],
      ["Horário:", "0026", "-", "Diurno"],
      ...person(""),
    ];
    const file = Buffer.from(prefix + csv(data).replace('\r\n"06.02', '\r\n\r\n"06.02'), encoding);
    const imports = { ...options, fpre136WorkforceEmployeeLimit: 10, registrationCorrections: new Map([[11, "002"]]) };
    vi.mocked(parse).mockClear();
    const scoped = readFpre136WorkforceSource(file);
    expect(scoped).toMatchObject({ companyCode: "1", branchCodes: ["02", "06"] });
    const previews = scoped.previewBranches(imports);
    expect(parse).toHaveBeenCalledOnce();
    expect(previews[1].replacement?.missingRegistrations).toMatchObject([{ line: 11, resolved: true }]);
    for (const [branchCode, registration, sector] of [
      ["02", "001", "Administrativo"],
      ["06", "002", "Loja"],
    ]) {
      const preview = previews.find(candidate => candidate.report?.branchCode === branchCode);
      expect(preview).toBeDefined();
      if (!preview) throw new Error("Prévia da filial ausente.");
      expect(preview.employees).toMatchObject([{ registration, sector }]);
      expect(preview.report).toMatchObject({ branchCode, sourceEmployees: 2, otherBranchesExcluded: 1 });
      expect(preview.replacement).toMatchObject({ rejectedRows: 0, paginationIssues: [] });
      expect(preview).toEqual(await previewEscalaImport(file, "csv", { ...imports, branchCode }));
    }
  });

  it("still rejects reports from several companies in global branch discovery", () => {
    const file = Buffer.from(
      csv([
        ...header,
        ["02.01", "Filial A", "Loja"],
        ...person("001"),
        ["0002", "-", "Outra empresa", "Pág.:", "1"],
        ["06.02", "Filial B", "Loja"],
        ...person("001"),
      ]),
    );
    expect(() => readFpre136WorkforceSource(file)).toThrow(
      expect.objectContaining({
        code: "ESCALA_WORKFORCE_UNREVIEWABLE_IMPORT",
        message: expect.stringContaining("reúne empresas diferentes"),
      }),
    );
  });

  it("distinguishes missing branch sections from several companies", () => {
    const file = Buffer.from(csv([...header, ["02.01", "Filial A", ""]]));
    expect(() => readFpre136WorkforceSource(file)).toThrow(/seções de filial e setor/);
  });

  it("uses the FPRE136 40h reference only when five 8h weekdays and a free Saturday are documented", () => {
    const timed = (registration: string, saturday: string) => [
      [registration, "-", "Pessoa sintética", "Operador", "08:00", "-", "12:00", "13:00", "-", "17:00"],
      ["Sábado:", saturday === "00:00" ? "00:00" : "08:00", "-", saturday, "00:00", "-", "00:00", "07:00", "0026"],
    ];
    const result = previewEscalaRows(
      [...header, ["02.01 , ICARAIMA, LOJA"], ["Horário:", "0026", "-", "Diurno"], ...timed("001", "00:00"), ...timed("002", "12:00")],
      options,
    );
    expect(result.employees).toEqual([
      expect.objectContaining({ registration: "001", weeklyHours: 40, weeklyHoursMode: "BRANCH" }),
      expect.objectContaining({ registration: "002", weeklyHours: 42, weeklyHoursMode: "BRANCH" }),
    ]);
  });
  it.each([[2], [1, 3], [1, 1], [2, 1], [0], [1, 0]])("classifies incomplete or invalid page sequence %j independently of valid legacy rows", (...pages) => {
    const data = pages.flatMap((page, index) => [
      ["0001", "-", "Empresa", "Pág.:", String(page)],
      ["Quadro de Horários"],
      ["", "Nome", "Cargo", "Horário"],
      ["02.01 , ICARAIMA, LOJA"],
      ["Horário:", "0026", "-", "Diurno"],
      ...person(String(index + 1)),
    ]);
    const result = previewEscalaRows(data, options);
    expect(result.employees).toHaveLength(pages.length);
    expect(result.issues).toEqual([]);
    expect(result.replacement?.paginationIssues?.length).toBeGreaterThan(0);
  });
  it("continues page numbers per company and accepts the existing unaccented page-header variant", async () => {
    const section = (company: string, page: string, registration: string) => [
      [company, "-", "Empresa", "Pag.:", page],
      ["Quadro de Horários"],
      ["", "Nome", "Cargo", "Horário"],
      ["02.01 , ICARAIMA, LOJA"],
      ["Horário:", "0026", "-", "Diurno"],
      ...person(registration),
    ];
    const result = await previewEscalaImport(
      Buffer.from(csv([...section("0001", "001", "001"), ...section("0002", "1", "002"), ...section("1", "2", "003")])),
      "csv",
      options,
    );
    expect(result.employees.map(person => person.registration)).toEqual(["001", "002", "003"]);
    expect(result.replacement?.paginationIssues).toEqual([]);
  });
  it("marks truncated rows for replacement while preserving legacy valid preview", () => {
    const result = previewEscalaRows([...rows(), ["004", "-", "Truncado"]], options);
    expect(result.employees).toHaveLength(2);
    expect(result.replacement?.rejectedRows).toBe(1);
    const fields = result.replacement?.fieldsById[result.employees[0].id];
    expect(fields).toContain("sourceSchedule");
    expect(fields).not.toContain("activeFrom");
    expect(fields).not.toContain("weeklyHours");
  });
  it("filters branch, preserves page context and source hours without inventing admission, classification or history", () => {
    const preview = previewEscalaRows(rows(), options);
    expect(preview.issues).toEqual([]);
    expect(preview.report).toEqual({
      format: "FPRE136",
      branchCode: "02",
      branchName: "ICARAIMA",
      sourceEmployees: 3,
      otherBranchesExcluded: 1,
      missingSchedule: 0,
    });
    expect(preview.totalRows).toBe(2);
    expect(preview.employees[0]).toMatchObject({
      registration: "001",
      activeFrom: "",
      weeklyHours: 42,
      weeklyHoursMode: "BRANCH",
      planningEnabled: true,
      scheduleMode: "TIMED",
      historyKnown: false,
      history: [],
      sundayRestRule: "PROTECTIVE",
      maxConsecutiveSundays: 1,
      sourceSchedule: {
        report: "FPRE136",
        code: "0026",
        description: "07:00 11:00 13:00 16:20",
        weekday: "07:00-11:00 / 13:00-16:20",
        saturday: "07:00-11:00 / 13:00-16:20",
      },
    });
    expect(preview.employees[1]).toMatchObject({
      registration: "002",
      planningEnabled: true,
      scheduleMode: "UNTIMED",
      shiftIds: [],
      activeFrom: "",
      maxConsecutiveSundays: 1,
      sundayRestRule: "PROTECTIVE",
    });
    expect(preview.shifts).toHaveLength(1);
    expect(preview.shifts[0].segments).toEqual([
      { start: 420, end: 660, kind: "WORK" },
      { start: 660, end: 780, kind: "BREAK" },
      { start: 780, end: 980, kind: "WORK" },
    ]);
    expect(JSON.stringify(preview)).not.toContain('"003"');
  });
  it("accepts Windows-1252 and quoted heterogeneous CSV only after report identification", async () => {
    const data = csv(rows());
    const preview = await previewEscalaImport(Buffer.from(data, "latin1"), "csv", options);
    expect(preview.employees[0].name).toBe("Pessoa Sintética");
    expect(preview.report?.sourceEmployees).toBe(3);
    await expect(previewEscalaImport(Buffer.from("Matricula;Nome\n1;Jos\xe9", "latin1"), "csv", options)).rejects.toThrow();
    await expect(previewEscalaImport(Buffer.from("a,b\n1,2,3"), "csv", options)).rejects.toThrow();
  });
  it("applies employee limits after filtering and requires the selected branch", () => {
    const data = [
      ...header,
      ["06.02 , BIG, LOJA"],
      ...Array.from({ length: 300 }, (_, i) => person(String(i))).flat(),
      ["02.01 , ICARAIMA, ADMINISTRATIVO"],
      ["Horário:", "0026", "-", "07:00 11:00 13:00 16:20"],
      ...person("1"),
    ];
    expect(previewEscalaRows(data, options).employees).toHaveLength(1);
    expect(() => previewEscalaRows(data, { ...options, branchCode: "18" })).toThrow(/filial selecionada/);
    expect(() => previewEscalaRows(data, { ...options, branchCode: undefined })).toThrow(/Selecione a filial/);
    expect(() => previewEscalaRows(data, { ...options, branchCode: "06" })).toThrow(/250/);
  });
  it("reports duplicate registrations, invalid schedules and missing Saturday without silently importing them", () => {
    const data = rows();
    data.splice(5, 0, ...person("001"));
    const duplicates = previewEscalaRows(data, options);
    expect(duplicates.employees.map(employee => employee.registration)).toEqual(["002"]);
    expect(duplicates.shifts).toEqual([]);
    expect(duplicates.replacement?.rejectedRows).toBe(2);
    expect(duplicates.issues.filter(issue => issue.message.includes("duplicada")).map(issue => issue.line)).toEqual([6, 8]);
    const invalid = rows();
    invalid[5][4] = "24:00";
    expect(previewEscalaRows(invalid, options).issues).toHaveLength(1);
    const noSaturday = rows();
    noSaturday.splice(6, 1);
    expect(previewEscalaRows(noSaturday, options).issues[0].message).toContain("sábado ausente");
  });
  it("counts registration conflicts inside the selected branch only", () => {
    const data = rows();
    const otherBranchRegistration = data.find(row => row[0] === "003");
    if (!otherBranchRegistration) throw new Error("Expected the other-branch record.");
    otherBranchRegistration[0] = "001";
    const preview = previewEscalaRows(data, options);
    expect(preview.employees.map(person => person.registration)).toEqual(["001", "002"]);
    expect(preview.report?.otherBranchesExcluded).toBe(1);
    expect(preview.replacement?.rejectedRows).toBe(0);
  });

  it("imports a single paid period with a zero second period and preserves the original source", () => {
    const data = rows();
    data[5][7] = "00:00";
    data[5][9] = "00:00";
    const preview = previewEscalaRows(data, options);
    expect(preview.issues).toEqual([]);
    expect(preview.employees[0].sourceSchedule?.weekday).toBe("07:00-11:00 / 00:00-00:00");
    expect(preview.shifts[0].segments).toEqual([{ start: 420, end: 660, kind: "WORK" }]);
  });
});
