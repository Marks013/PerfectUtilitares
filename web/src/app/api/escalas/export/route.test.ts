import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { PDFDocument } from "pdf-lib";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { unzipSync, strFromU8 } from "fflate";
import { readSheet } from "read-excel-file/node";
import type { AppSession } from "@/auth";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaError } from "@/lib/escalas/access/access";
import { createEscalaExportCache, ESCALA_EXPORT_CONTENT_VERSION } from "@/lib/escalas/export/export-cache";
import { ResourceCapacityError } from "@/lib/system/resource-capacity";
import { generationScenarioBasis } from "@/lib/escalas/hours/hours-reference";
import { escalaInputSchema } from "@/lib/escalas/schema";
import { validateEscala, validateSavedEscala } from "@/lib/escalas/validation/validation";
import { exportedDurationMinutes } from "@/lib/escalas/export/export-test-utils";
import { GET, POST } from "./route";

const hoisted = vi.hoisted(() => ({
  session: null as AppSession | null,
  get: vi.fn(),
  limit: vi.fn(),
  capacity: vi.fn(),
  cache: null as unknown as ReturnType<typeof createEscalaExportCache>,
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/escalas/access/operator-session-store", () => ({ getEscalaScopedModuleSession: vi.fn(async () => null) }));
vi.mock("@/auth", () => ({ auth: vi.fn(async () => hoisted.session) }));
vi.mock("next/headers", async original => ({
  ...(await original<typeof import("next/headers")>()),
  headers: async () => new Headers(),
}));
vi.mock("@/lib/escalas/workspace/service", () => ({ getEscala: hoisted.get }));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: hoisted.limit }));
vi.mock("@/lib/system/resource-capacity", async original => ({
  ...(await original<typeof import("@/lib/system/resource-capacity")>()),
  assertResourceCapacity: hoisted.capacity,
}));
vi.mock("@/lib/escalas/export/export-cache", async original => ({
  ...(await original<typeof import("@/lib/escalas/export/export-cache")>()),
  escalaExportCache: { get: (key: string, generate: () => Promise<Uint8Array>) => hoisted.cache.get(key, generate) },
}));
const models = dbFake.models;
const mocks = Object.assign(hoisted, {
  user: models.User.first,
  policy: models.EscalaModuleAccessPolicy.first,
  grants: models.EscalaBranchAccess.all,
  jornada: models.EscalaPayrollShiftReference.all,
});
function workspace(): EscalaWorkspace {
  const employee = {
    id: "e1",
    registration: "0001",
    name: "Ána Silva",
    sector: "Reposição",
    role: "Repositor",
    weeklyHours: 42 as const,
    shiftIds: ["day"],
    activeFrom: "2020-01-01",
    offMode: "VARIABLE" as const,
    fixedOffDays: [],
    offPattern: "ANY" as const,
    maxConsecutiveSundays: 1 as const,
    preferredOffDays: [],
    historyKnown: false,
    history: [],
  };
  return {
    id: "w1",
    revision: 3,
    status: "DRAFT",
    canEdit: true,
    canPublish: true,
    updatedAt: "2026-10-26",
    input: {
      schemaVersion: 1,
      branchCode: "2",
      branchName: "Filial 2",
      startDate: "2026-10-26",
      endDate: "2026-11-01",
      defaultWeeklyHours: 42,
      timeZone: "America/Sao_Paulo",
      policy: {
        source: "",
        validFrom: "2026-01-01",
        validUntil: "2027-01-01",
        reviewed: false,
        reviewedBy: "",
        weeklyLimit: 44,
        dailyLimitMinutes: 600,
        compensationAuthorized: false,
        minInterShiftMinutes: 660,
        minWeeklyRestMinutes: 2100,
        minMealMinutes: 60,
        maxConsecutiveWorkDays: 5,
        closedDates: [],
        holidayDates: [],
        authorizedHolidayDates: [],
        holidayRestAllowed: false,
        nightWorkReviewed: false,
      },
      employees: [employee, { ...employee, id: "e2", registration: "0002", name: "=FORMULA", sector: "Açougue", role: "Açougueiro" }],
      shifts: [
        {
          id: "day",
          name: "Diurno",
          segments: [
            { start: 480, end: 720, kind: "WORK" },
            { start: 720, end: 780, kind: "BREAK" },
            { start: 780, end: 1044, kind: "WORK" },
          ],
        },
      ],
      assignments: [{ employeeId: "e1", date: "2026-10-26", kind: "WORK", shiftId: "day" }],
      demands: [],
    },
    validation: {
      valid: true,
      readyToPublish: false,
      issues: [{ code: "HISTORY_PENDING", severity: "PENDING", employeeId: "e1", date: "2026-10-26", message: "Histórico ainda não informado" }],
      summaries: [{ employeeId: "e1", workedMinutes: 504, workDays: 1, offDays: 0, maxStreak: 1, sundaysWorked: 0 }],
      minimumCoverageMargin: null,
    },
  };
}
beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  mocks.session = { user: { id: "u1", tenantId: "t1", role: "ADMIN", status: "ACTIVE" }, expires: "2099" };
  mocks.get.mockResolvedValue(workspace());
  mocks.limit.mockResolvedValue(null);
  mocks.capacity.mockResolvedValue(undefined);
  mocks.cache = createEscalaExportCache();
  mocks.policy.mockImplementation(async ({ where }) => ({ tenantId: where.tenantId, mode: "SCOPED", version: 1 }));
  mocks.user.mockImplementation(async ({ where }) => {
    const user = mocks.session?.user;
    return user && where.id === user.id && where.tenantId === user.tenantId ? { ...user, securityVersion: 0 } : null;
  });
  mocks.grants.mockResolvedValue([]);
  mocks.jornada.mockResolvedValue([]);
});

describe("/api/escalas/export references without a roster", () => {
  function references() {
    const current = workspace();
    current.input.generationMode = "HOURS_ONLY";
    current.input.assignments = [{ employeeId: "e1", date: "2026-10-26", kind: "ABSENCE", locked: true }];
    // Persisted references use the same normalized scenario fingerprint as production.
    current.input = escalaInputSchema.parse({ ...current.input, needsRegeneration: false });
    current.input.generationBasis = generationScenarioBasis(current.input);
    current.validation = validateEscala(current.input);
    current.canPublish = false;
    return current;
  }
  it.each(["pdf", "xlsx"])("returns real 2xx %s content for an authorized references revision", async format => {
    const current = references(),
      original = JSON.stringify(current.input);
    expect(current.validation.valid).toBe(true);
    expect(current.input.generationBasis).toBe(generationScenarioBasis(current.input));
    expect(current.validation.issues.some(issue => issue.code === "SCENARIO_OUTDATED")).toBe(false);
    mocks.get.mockResolvedValue(current);
    const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&format=${format}&mode=hours&revision=3&separateSectors=false`));
    expect(response.status).toBe(200);
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 3);
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (format === "xlsx") {
      const zip = unzipSync(bytes),
        workbook = strFromU8(zip["xl/workbook.xml"]);
      expect(workbook).toContain('name="Horarios"');
      for (const sheet of ["Escala", "Capacidade", "Desfalques"]) expect(workbook).not.toContain(`name="${sheet}"`);
      const rows = await readSheet(Buffer.from(bytes), "Horarios");
      expect(rows[1][0]).toContain("Horários sem escala diária");
      expect(rows[2][0]).toContain("Nenhum dia de trabalho ou folga foi atribuído");
      expect(rows.slice(4).some(row => row[5] === "08:00-12:00 / 13:00-17:24" && exportedDurationMinutes(row[7]) === 504)).toBe(true);
    } else {
      expect(response.headers.get("content-type")).toBe("application/pdf");
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
      const document = await loading.promise;
      try {
        const pages: string[] = [];
        for (let index = 1; index <= document.numPages; index++) {
          const content = await (await document.getPage(index)).getTextContent();
          pages.push(
            content.items
              .filter(item => "str" in item)
              .map(item => item.str)
              .join(" "),
          );
        }
        const text = pages.join(" ");
        expect(text).toContain("Horários sem escala diária");
        expect(text).toContain("Nenhum dia de trabalho ou folga foi atribuído");
        expect(text).toContain("08:00-12:00 / 13:00-17:24");
        for (const forbidden of ["Capacidade nominal", "Desfalques de cobertura", "Escala de folgas", "Calendário:", "5x2", "F = Folga"])
          expect(text).not.toContain(forbidden);
      } finally {
        await loading.destroy();
      }
    }
    expect(JSON.stringify(current.input)).toBe(original);
  });
  it.each(["rest", "both"])("rejects a %s view without a roster", async mode => {
    mocks.get.mockResolvedValue(references());
    const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&format=xlsx&mode=${mode}`));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_HOURS_REFERENCES_ONLY" } });
    expect(mocks.capacity).not.toHaveBeenCalled();
  });
  it.each(["invalid", "stale"])("rejects %s references before generating a file", async state => {
    const current = references();
    if (state === "invalid") {
      current.input.employees[0].shiftIds = [];
      current.input.generationBasis = generationScenarioBasis(current.input);
    } else current.input.needsRegeneration = true;
    current.validation = validateEscala(current.input);
    expect(current.validation.valid).toBe(false);
    expect(current.validation.issues).toContainEqual(
      expect.objectContaining({
        code: state === "invalid" ? "EMPLOYEE_SHIFT_PENDING" : "SCENARIO_OUTDATED",
        severity: "ERROR",
      }),
    );
    mocks.get.mockResolvedValue(current);
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&mode=hours"));
    expect(response.status).toBe(409);
    // Invalid reference validation is checked before the legacy stale-scenario guard.
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_HOURS_REFERENCE_INVALID" } });
    expect(mocks.capacity).not.toHaveBeenCalled();
  });
});

describe("/api/escalas/export", () => {
  it("renders the stored published hours even after the live Validator or draft rules change", async () => {
    const published = workspace();
    published.status = "PUBLISHED";
    published.input = { ...published.input, startDate: "2026-12-01", endDate: "2026-12-31", planningWeekStartsOn: "SUNDAY", needsRegeneration: true };
    published.input.shifts[0].segments = [{ start: 420, end: 660, kind: "WORK" }];
    published.input.assignments = [{ employeeId: "e1", date: "2026-12-14", kind: "WORK", shiftId: "day" }];
    mocks.get.mockResolvedValue(published);
    mocks.jornada.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 1198 }]);
    const file = () => GET(new Request("http://localhost/api/escalas/export?id=w1&format=xlsx&revision=3&mode=hours"));
    const first = await file();
    expect(first.status).toBe(200);
    const before = await readSheet(Buffer.from(await first.arrayBuffer()), "Horarios");
    expect(before.flat().join(" ")).toContain("07:00-11:00");
    mocks.cache = createEscalaExportCache();
    mocks.jornada.mockResolvedValue([]);
    vi.stubEnv("ESCALAS_PAYROLL_REFERENCE_CUTOVER_PAUSED", "1");
    try {
      const second = await file();
      expect(second.status).toBe(200);
      expect(await readSheet(Buffer.from(await second.arrayBuffer()), "Horarios")).toEqual(before);
    } finally {
      vi.unstubAllEnvs();
    }
    expect(mocks.jornada).not.toHaveBeenCalled();
  });

  it("filters registered reduced clocks in XLSX hours without reintroducing the combined appendix when the Validador changes", async () => {
    const current = workspace();
    current.input.shifts.push(
      { id: "registered", name: "Antigo", segments: [{ start: 420, end: 660, kind: "WORK" }] },
      { id: "new", name: "Novo", segments: [{ start: 540, end: 780, kind: "WORK" }] },
    );
    current.input.employees[0].shiftIds = ["registered", "new"];
    current.input.employees.push({
      ...current.input.employees[0],
      id: "learner",
      registration: "0099",
      name: "Aprendiz sintético",
      role: "AUX. DE SERVIÇOS EM SUPER",
    });
    current.input.assignments = [
      { employeeId: "e1", date: "2026-10-26", kind: "WORK", shiftId: "new" },
      { employeeId: "e1", date: "2026-10-27", kind: "WORK", shiftId: "registered" },
      { employeeId: "e1", date: "2026-10-28", kind: "OFF" },
      { employeeId: "learner", date: "2026-10-26", kind: "WORK", shiftId: "registered" },
      { employeeId: "learner", date: "2026-10-27", kind: "WORK", shiftId: "new" },
    ];
    mocks.get.mockResolvedValue(current);
    mocks.jornada.mockResolvedValue([{ markings: "07:00 11:00 00:00 00:00", code: 1198 }]);
    const url = "http://localhost/api/escalas/export?id=w1&format=xlsx&revision=3";
    const combined = await GET(new Request(`${url}&mode=both`));
    expect(combined.status).toBe(200);
    const bytes = Buffer.from(await combined.arrayBuffer());
    const mainRows = await readSheet(bytes, "Escala");
    const rest = mainRows.find(row => row[1] === "0001");
    expect(rest?.slice(5, 8)).toEqual(["T", "T", "F"]);
    expect(rest?.[4]).toBe("07:00-11:00\nÚltima alteração dia 27/10");
    expect(mainRows.some(row => row[1] === "0099" || row[0] === "Detalhes de horários (somente consulta)")).toBe(false);
    expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"])).not.toContain('name="Horarios"');
    const request = () => new Request(`${url}&mode=hours`);
    const response = await GET(request());
    expect(response.status).toBe(200);
    const firstHours = (await readSheet(Buffer.from(await response.arrayBuffer()), "Horarios")).filter(row => row[1] === "0001");
    // O horário atual já está registrado: o anterior não volta como se fosse o atual.
    expect(firstHours).toEqual([]);
    mocks.jornada.mockResolvedValue([]);
    const updated = await GET(request());
    expect(updated.status).toBe(200);
    const updatedHours = (await readSheet(Buffer.from(await updated.arrayBuffer()), "Horarios")).filter(row => row[1] === "0001");
    expect(updatedHours.map(row => row[4])).toEqual(["T02"]);
    const updatedCombined = await GET(new Request(`${url}&mode=both`));
    expect(updatedCombined.status).toBe(200);
    const updatedMainRows = await readSheet(Buffer.from(await updatedCombined.arrayBuffer()), "Escala");
    expect(updatedMainRows.some(row => row[1] === "0099" || row[0] === "Detalhes de horários (somente consulta)")).toBe(false);
    expect(updatedMainRows.find(row => row[1] === "0001")?.slice(4, 8)).toEqual(rest?.slice(4, 8));
    expect(mocks.capacity).toHaveBeenCalledTimes(4);
  });
  it("exports a real XLSX from the authorized exact revision with grouping and literal formula-like names", async () => {
    const current = workspace();
    current.input.demands = [{ id: "confirmed", date: "2026-10-26", sector: "Reposição", start: 480, end: 540, minimum: 3, estimated: false }];
    mocks.get.mockResolvedValue(current);
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=xlsx&revision=3"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("spreadsheetml");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toContain("v3.xlsx");
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 3);
    const bytes = Buffer.from(await response.arrayBuffer());
    const zip = unzipSync(bytes);
    const content = strFromU8(zip["xl/worksheets/sheet1.xml"]);
    expect(content).not.toContain("<f>");
    expect(content).toContain("=FORMULA");
    const rows = await readSheet(bytes);
    expect(rows[3].slice(0, 4)).toEqual(["Setor", "Matrícula", "Colaborador", "Cargo"]);
    expect(rows[3]).toHaveLength(12);
    expect(rows).toHaveLength(6);
    expect(rows.slice(4).map(row => row.slice(0, 4))).toEqual([
      ["Açougue", "0002", "=FORMULA", "Açougueiro"],
      ["Reposição", "0001", "Ána Silva", "Repositor"],
    ]);
    expect(rows.some(row => row[0] === "Setor: Açougue")).toBe(false);
    expect(content).toContain('<autoFilter ref="A4:L6"/>');
    expect(content).toContain('<mergeCells count="3">');
    expect(rows.find(row => row[2] === "=FORMULA")?.slice(0, 4)).toEqual(["Açougue", "0002", "=FORMULA", "Açougueiro"]);
    const ana = rows.find(row => row[2] === "Ána Silva");
    expect(ana?.slice(4)).toEqual(["08:00-12:00 / 13:00-17:24", "T", "NP", "NP", "NP", "NP", "NP", "NP"]);
    expect(current.input.employees.map(employee => employee.registration)).toEqual(["0001", "0002"]);
    const workbook = strFromU8(zip["xl/workbook.xml"]);
    expect([...workbook.matchAll(/<sheet name="([^"]+)"/g)].map(match => match[1])).toEqual(["Escala", "Sugestão de Férias", "_Ferias"]);
    expect(workbook).not.toMatch(/Capacidade|Desfalques/);
    expect(workbook).not.toContain("_xlnm.Print_Titles");
    expect(workbook).toContain('<definedName name="_xlnm.Print_Area" localSheetId="0">\'Escala\'!$A$1:$L$6</definedName>');
    expect(content).toContain('<pane ySplit="4" topLeftCell="A5" activePane="bottomLeft" state="frozen"/>');
    expect(zip["xl/worksheets/sheet4.xml"]).toBeUndefined();
  });
  it("exports a readable compact draft PDF without the removed load summary", async () => {
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&mode=rest&separateSectors=false"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    const bytes = new Uint8Array(await response.arrayBuffer());
    const document = await PDFDocument.load(bytes);
    expect(document.getPageCount()).toBe(1);
    expect(document.getTitle()).toContain("Filial 2");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
    const readable = await loading.promise;
    try {
      const page = await readable.getPage(1);
      const content = await page.getTextContent();
      const text = content.items
        .filter(item => "str" in item)
        .map(item => item.str)
        .join(" ");
      expect(text).toContain("Ána Silva");
      expect(text).toContain("=FORMULA");
      expect(content.items.filter(item => "str" in item).map(item => item.str)).toContain("T");
      expect(text).toContain("RASCUNHO");
      expect(text).not.toContain("Resumo de carga e turnos");
    } finally {
      await loading.destroy();
    }
  });
  it.each(["hours", "both"] as const)(
    "keeps capacity and shortages in a real 200 PDF response for %s",
    async mode => {
      const current = workspace();
      current.input.demands = [{ id: "confirmed", date: "2026-10-26", sector: "Reposição", start: 480, end: 540, minimum: 3, estimated: false }];
      mocks.get.mockResolvedValue(current);
      const response = await GET(
        new Request(`http://localhost/api/escalas/export?id=w1&format=pdf&mode=${mode}&revision=3&separateSectors=false&projection=ADMIN_FULL`),
      );
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(await response.arrayBuffer())));
      const document = await loading.promise;
      try {
        const pages: string[] = [];
        for (let index = 1; index <= document.numPages; index++) {
          const page = await document.getPage(index),
            content = await page.getTextContent();
          pages.push(
            content.items
              .filter(item => "str" in item)
              .map(item => item.str)
              .join(" "),
          );
        }
        const text = pages.join(" ");
        expect(text).toContain("Nominal semanal:");
        expect(text).toContain("Desfalques de cobertura");
        expect(text).toContain("26/10/2026");
        expect(text).toContain("08:00-09:00");
        expect(text).toContain("Ána Silva");
        expect(text).toContain("=FORMULA");
      } finally {
        await loading.destroy();
      }
    },
    20000,
  );
  it("fails closed for missing access and rejects invalid formats/versions", async () => {
    mocks.get.mockRejectedValue(new EscalaError(404, "ESCALA_NOT_FOUND", "Escala não encontrada."));
    expect((await GET(new Request("http://localhost/api/escalas/export?id=foreign&format=pdf"))).status).toBe(404);
    expect((await GET(new Request("http://localhost/api/escalas/export?id=w1&format=csv"))).status).toBe(400);
    expect((await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&revision=0"))).status).toBe(400);
    mocks.session = null;
    expect((await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf"))).status).toBe(401);
    expect(POST().status).toBe(405);
  });
  it.each(["pdf", "xlsx"])("rejects %s exports of a persisted stale scenario with a direct recovery message", async format => {
    const current = workspace();
    current.input = { ...current.input, needsRegeneration: true };
    mocks.get.mockResolvedValue(current);
    const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&format=${format}`));
    expect(response.status).toBe(409);
    expect(await response.json()).toEqual(
      expect.objectContaining({ error: expect.objectContaining({ code: "ESCALA_SCENARIO_OUTDATED", message: expect.stringContaining("Gere") }) }),
    );
  });
});

describe("/api/escalas/export mode boundaries", () => {
  it("uses the marked review PDF for a saved weekly-hours error with no regeneration flag", async () => {
    const current = workspace();
    current.input.needsRegeneration = false;
    current.input.employees = current.input.employees.slice(0, 1);
    current.input.shifts[0].segments[2].end = 1020;
    current.input.assignments = ["26", "27", "28", "29", "30"].map(day => ({
      employeeId: "e1",
      date: `2026-10-${day}`,
      kind: "WORK",
      shiftId: "day",
    }));
    current.input.assignments.push({ employeeId: "e1", date: "2026-10-31", kind: "OFF" }, { employeeId: "e1", date: "2026-11-01", kind: "OFF" });
    current.validation = validateSavedEscala(current.input);
    expect(current.validation.issues).toContainEqual(expect.objectContaining({ code: "WEEKLY_MINUTES", severity: "ERROR" }));
    mocks.get.mockResolvedValue(current);
    const url = "http://localhost/api/escalas/export?id=w1&revision=3&mode=hours";
    const ordinary = await GET(new Request(`${url}&format=pdf`));
    expect(ordinary.status).toBe(409);
    expect(await ordinary.json()).toMatchObject({ error: { code: "ESCALA_DRAFT_PDF_REQUIRED" } });
    expect(mocks.capacity).not.toHaveBeenCalled();

    const draft = await GET(new Request(`${url}&format=pdf&draft=true`));
    expect(draft.status).toBe(200);
    expect(draft.headers.get("content-disposition")).toContain("-v3-rascunho.pdf");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(await draft.arrayBuffer())));
    const document = await loading.promise;
    try {
      const { items } = await (await document.getPage(1)).getTextContent();
      const text = items
        .filter(item => "str" in item)
        .map(item => item.str)
        .join(" ");
      expect(text).toContain("Rascunho para conferência");
      expect(text).toContain("08:00-12:00 / 13:00-17:00");
    } finally {
      await loading.destroy();
    }
    expect((await GET(new Request(`${url}&format=pdf&projection=ADMIN_FULL`))).status).toBe(200);
    expect((await GET(new Request(`${url}&format=xlsx`))).status).toBe(200);
    mocks.get.mockResolvedValue({ ...current, status: "PUBLISHED" });
    expect((await GET(new Request(`${url}&format=pdf`))).status).toBe(200);
    expect(current.input.needsRegeneration).toBe(false);
  });

  it("renders an explicit saved draft PDF with applied marks and unprocessed days, despite review pendencies", async () => {
    const current = workspace();
    current.input.branchCode = "01";
    current.input.startDate = "2026-12-01";
    current.input.endDate = "2026-12-31";
    current.input.needsRegeneration = true;
    current.input.policy.dailyLimitMinutes = 480;
    current.input.shifts.push({
      id: "manual",
      name: "Aplicado",
      segments: [
        { kind: "WORK", start: 510, end: 750 },
        { kind: "BREAK", start: 750, end: 810 },
        { kind: "WORK", start: 810, end: 1074 },
      ],
    });
    current.input.employees[0].shiftIds.push("manual");
    current.input.assignments = [
      { employeeId: "e1", date: "2026-12-01", kind: "WORK", shiftId: "manual" },
      { employeeId: "e1", date: "2026-12-02", kind: "OFF" },
    ];
    current.validation = validateEscala(current.input);
    expect(current.validation.valid).toBe(false);
    expect(current.validation.readyToPublish).toBe(false);
    expect(current.validation.issues).toContainEqual(expect.objectContaining({ code: "DAY_PENDING" }));
    expect(current.validation.issues).toContainEqual(expect.objectContaining({ code: "DAILY_LIMIT", severity: "ERROR" }));
    mocks.get.mockResolvedValue(current);
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "01", role: "VIEWER" }]);
    const before = structuredClone(current);
    const url = "http://localhost/api/escalas/export?id=w1&format=pdf&mode=both&revision=3&draft=true";
    const response = await GET(new Request(url));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain("-v3-rascunho.pdf");
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 3);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(await response.arrayBuffer())));
    const document = await loading.promise;
    try {
      const pages: string[] = [];
      for (let page = 1; page <= document.numPages; page++) {
        const { items } = await (await document.getPage(page)).getTextContent();
        const text = items
          .filter(item => "str" in item)
          .map(item => item.str)
          .join(" ");
        expect(text).toContain("Rascunho para conferência. Há pendências de revisão.");
        pages.push(text);
      }
      const text = pages.join(" ");
      expect(text).toContain("08:30-12:30 / 13:30-17:54");
      expect(text).toContain("NP = Não processado");
      expect(text).not.toContain("08:00-12:00 / 13:00-17:24");
      expect(text).not.toContain("Desfalques de cobertura");
    } finally {
      await loading.destroy();
    }
    expect(current).toEqual(before);
    mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "02", role: "VIEWER" }]);
    expect((await GET(new Request(url))).status).toBe(403);
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
  });

  it.each(["format=xlsx&revision=3", "format=pdf&projection=ADMIN_FULL&revision=3", "format=pdf"])(
    "rejects draft=true outside a revision of the basic PDF (%s)",
    async suffix => {
      const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&draft=true&${suffix}`));
      expect(response.status).toBe(400);
      expect(mocks.get).not.toHaveBeenCalled();
    },
  );

  it.each(["PUBLISHED", "empty", "legacy", "workforce", "reference"] as const)("rejects the review PDF for %s before generating a file", async state => {
    const current = workspace();
    current.input.needsRegeneration = true;
    if (state === "PUBLISHED") current.status = state;
    if (state === "empty" || state === "reference") current.input.assignments = [];
    if (state === "reference") current.input.generationMode = "HOURS_ONLY";
    if (state === "legacy") current.input.policy.maxConsecutiveWorkDays = 6;
    if (state === "workforce") current.workforce = { needsSync: true };
    mocks.get.mockResolvedValue(current);
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&revision=3&draft=true"));
    expect(response.status).toBe(409);
    expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it("exports the saved revision in legacy, schedule and name order with isolated cached bytes", async () => {
    const current = workspace();
    const base = current.input.employees[0];
    current.input.employees = [
      { ...base, name: "Zélia" },
      { ...base, id: "e2", registration: "0002", name: "Beatriz", shiftIds: ["late"] },
      { ...base, id: "e3", registration: "0003", name: "Ana", role: "Supervisora" },
    ];
    current.input.shifts.push({ id: "late", name: "Tarde", segments: [{ kind: "WORK", start: 780, end: 1020 }] });
    current.input.assignments.push(
      { employeeId: "e2", date: "2026-10-26", kind: "WORK", shiftId: "late" },
      { employeeId: "e3", date: "2026-10-26", kind: "WORK", shiftId: "day" },
    );
    mocks.get.mockResolvedValue(current);
    const url = "http://localhost/api/escalas/export?id=w1&format=xlsx&mode=both&revision=3";
    const cases = [
      { query: "", names: ["Beatriz", "Zélia", "Ana"] },
      { query: "&order=schedule", names: ["Zélia", "Beatriz", "Ana"] },
      { query: "&order=name", names: ["Ana", "Beatriz", "Zélia"] },
    ];
    for (const { query, names } of cases) {
      const response = await GET(new Request(url + query));
      expect(response.status).toBe(200);
      const bytes = Buffer.from(await response.arrayBuffer());
      const rows = await readSheet(bytes, "Escala");
      expect(rows.slice(4).map(row => row[2])).toEqual(names);
      const repeat = await GET(new Request(url + query));
      expect(repeat.status).toBe(200);
      expect(Buffer.from(await repeat.arrayBuffer())).toEqual(bytes);
    }
    expect(mocks.capacity).toHaveBeenCalledTimes(3);
    expect(mocks.get).toHaveBeenCalledTimes(6);
    expect(current.input.employees.map(employee => employee.name)).toEqual(["Zélia", "Beatriz", "Ana"]);
  });

  it("preserves the individual clock and dates for 8h and 9h marks in the single combined sheet", async () => {
    const current = workspace();
    current.input.simulation = true;
    current.input.mixed42Sectors = ["Reposição"];
    current.input.shifts.push(
      {
        id: "eight",
        name: "Oito",
        segments: [
          { kind: "WORK", start: 600, end: 840 },
          { kind: "BREAK", start: 840, end: 900 },
          { kind: "WORK", start: 900, end: 1140 },
        ],
      },
      {
        id: "nine",
        name: "Nove",
        segments: [
          { kind: "WORK", start: 480, end: 750 },
          { kind: "BREAK", start: 750, end: 930 },
          { kind: "WORK", start: 930, end: 1200 },
        ],
      },
    );
    current.input.employees[0].shiftIds = ["eight", "nine"];
    current.input.assignments = [
      { employeeId: "e1", date: "2026-10-26", kind: "WORK", shiftId: "eight" },
      { employeeId: "e1", date: "2026-10-27", kind: "WORK", shiftId: "nine" },
      { employeeId: "e1", date: "2026-10-28", kind: "OFF" },
    ];
    mocks.get.mockResolvedValue(current);
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=xlsx&mode=both&revision=3"));
    expect(response.status).toBe(200);
    const bytes = Buffer.from(await response.arrayBuffer());
    const rows = await readSheet(bytes, "Escala");
    const person = rows.find(row => row[1] === "0001");
    expect(person?.slice(5, 8)).toEqual(["T8h", "T9h", "F"]);
    expect(String(person?.[4]).split("\n").sort()).toEqual(["08:00-12:30 / 15:30-20:00", "10:00-14:00 / 15:00-19:00"]);
    expect(person?.at(-1)).toEqual(expect.stringContaining("10:00-14:00 / 15:00-19:00 — Aplicado: 26/10/2026"));
    expect(person?.at(-1)).toEqual(expect.stringContaining("08:00-12:30 / 15:30-20:00 — Aplicado: 27/10/2026"));
    expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"])).not.toContain('name="Horarios"');
  });

  it.each(["rest", "hours", "both"] as const)("serves ADMIN_FULL %s XLSX with only operational sheets and real typed data", async mode => {
    const current = workspace();
    current.input.demands = [{ id: "confirmed", date: "2026-10-26", sector: "Reposição", start: 480, end: 540, minimum: 3, estimated: false }];
    mocks.get.mockResolvedValue(current);
    const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&format=xlsx&mode=${mode}&revision=3&projection=ADMIN_FULL`));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("spreadsheetml");
    const bytes = Buffer.from(await response.arrayBuffer()),
      archive = unzipSync(bytes);
    const names = [...strFromU8(archive["xl/workbook.xml"]).matchAll(/<sheet name="([^"]+)"/g)].map(match => match[1]);
    expect(names).toEqual(mode === "hours" ? ["Horarios"] : ["Escala", "Sugestão de Férias", "_Ferias"]);
    for (const [name, xml] of Object.entries(archive)) if (name.endsWith(".xml")) expect(strFromU8(xml)).not.toMatch(/Capacidade|Desfalques|Nominal semanal/);
    const rows = await readSheet(bytes, mode === "hours" ? "Horarios" : "Escala");
    const employee = rows.find(row => row[1] === "0001" && row[2] === "Ána Silva");
    expect(employee).toBeDefined();
    if (mode === "hours") expect(exportedDurationMinutes(employee?.[7])).toBe(504);
    else expect(employee?.slice(4, 6)).toEqual(["08:00-12:00 / 13:00-17:24", "T"]);
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 3);
  });
  it.each(["&sector=Reposição", "&employeeId=e1", "&profile=admin", "&revision=3&revision=4", "&order=invalid", "&order=name&order=schedule"])(
    "rejects unsupported or ambiguous scope instead of exporting an unfiltered file: %s",
    async extra => {
      const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&format=xlsx${extra}`));
      expect(response.status).toBe(400);
      expect(response.headers.get("content-type")).toContain("json");
      expect(mocks.get).not.toHaveBeenCalled();
      expect(mocks.capacity).not.toHaveBeenCalled();
    },
  );
  it.each(["rest", "hours", "both"] as const)("exports real %s worksheets from the authorized revision", async mode => {
    const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&format=xlsx&revision=3&mode=${mode}`));
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer()),
      archive = unzipSync(bytes),
      workbook = strFromU8(archive["xl/workbook.xml"]);
    expect(workbook.includes('name="Escala"')).toBe(mode !== "hours");
    expect(workbook.includes('name="Horarios"')).toBe(mode === "hours");
    if (mode === "hours") {
      const rows = await readSheet(Buffer.from(bytes), "Horarios");
      const row = rows.find(row => row[1] === "0001");
      expect(row?.slice(0, 7)).toEqual(["Reposição", "0001", "Ána Silva", "Repositor", "T01", "08:00-12:00 / 13:00-17:24", "12:00-13:00"]);
      expect(exportedDurationMinutes(row?.[7])).toBe(504);
    }
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "t1" }), "w1", 3);
  });
  it("rejects an unknown export view without reading a workspace", async () => {
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&mode=invalid"));
    expect(response.status).toBe(400);
    expect(mocks.get).not.toHaveBeenCalled();
  });
});

it("requires recalculation of legacy six-day reports instead of silently exporting them", async () => {
  const current = workspace();
  current.input.policy.maxConsecutiveWorkDays = 6;
  mocks.get.mockResolvedValue(current);
  const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=xlsx"));
  expect(response.status).toBe(409);
  expect(await response.json()).toMatchObject({ error: { code: "ESCALA_SCENARIO_OUTDATED" } });
});

describe("export availability and authorization on cache reuse", () => {
  it.each((["VIEWER", "PLANNER", "APPROVER"] as const).flatMap(role => (["pdf", "xlsx"] as const).map(format => ({ role, format }))))(
    "allows basic $format but denies ADMIN_FULL for branch $role",
    async ({ role, format }) => {
      mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
      mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "02", role }]);
      const url = `http://localhost/api/escalas/export?id=w1&format=${format}&mode=both&revision=3`;
      const response = await GET(new Request(`${url}&projection=BASIC_SCHEDULE`));
      expect(response.status).toBe(200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (format === "pdf") expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(0);
      else expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"])).toContain('name="Escala"');
      expect((await GET(new Request(`${url}&projection=ADMIN_FULL`))).status).toBe(403);
      expect(mocks.capacity).toHaveBeenCalledTimes(1);
    },
  );
  it.each(["ADMIN_FULL", "BASIC_SCHEDULE"] as const)("keeps real admin/basic PDF bytes isolated when %s is generated first", async first => {
    const current = workspace();
    current.input.demands = [{ id: "confirmed", date: "2026-10-26", sector: "Reposição", start: 480, end: 540, minimum: 3, estimated: false }];
    mocks.get.mockResolvedValue(current);
    const order = [first, first === "ADMIN_FULL" ? "BASIC_SCHEDULE" : "ADMIN_FULL", first] as const;
    const seen = new Map<string, Uint8Array>();
    for (const projection of order) {
      mocks.session = { user: { id: "u1", tenantId: "t1", role: projection === "ADMIN_FULL" ? "ADMIN" : "OPERATOR", status: "ACTIVE" }, expires: "2099" };
      mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "02", role: "VIEWER" }]);
      const response = await GET(new Request(`http://localhost/api/escalas/export?id=w1&format=pdf&mode=both&revision=3&projection=${projection}`));
      expect(response.status).toBe(200);
      const bytes = new Uint8Array(await response.arrayBuffer());
      if (seen.has(projection)) expect(bytes).toEqual(seen.get(projection));
      seen.set(projection, Uint8Array.from(bytes));
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"),
        task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
      const document = await task.promise;
      try {
        const pages: string[] = [];
        for (let i = 1; i <= document.numPages; i++) {
          const content = await (await document.getPage(i)).getTextContent();
          pages.push(
            content.items
              .filter(item => "str" in item)
              .map(item => item.str)
              .join(" "),
          );
        }
        const text = pages.join(" ");
        expect(text).toContain("Ána Silva");
        if (projection === "ADMIN_FULL") {
          expect(text).toContain("Nominal semanal:");
          expect(text).toContain("Desfalques de cobertura");
        } else {
          expect(text).not.toContain("Nominal semanal:");
          expect(text).not.toContain("Desfalques de cobertura");
        }
      } finally {
        await task.destroy();
      }
    }
    expect(mocks.capacity).toHaveBeenCalledTimes(2);
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    expect((await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&projection=ADMIN_FULL"))).status).toBe(403);
    expect(mocks.capacity).toHaveBeenCalledTimes(2);
  });
  it.each(["pdf", "xlsx"] as const)("withholds cached real %s bytes after final revocation", async format => {
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "02", role: "VIEWER" }]);
    const request = () => new Request(`http://localhost/api/escalas/export?id=w1&format=${format}&revision=3`);
    expect((await GET(request())).status).toBe(200);
    mocks.user
      .mockResolvedValueOnce({ ...mocks.session.user, securityVersion: 0 })
      .mockResolvedValueOnce({ ...mocks.session.user, status: "BLOCKED", securityVersion: 1 });
    const denied = await GET(request());
    expect(denied.status).toBe(403);
    expect(denied.headers.get("content-type")).toContain("json");
    expect(denied.headers.get("content-disposition")).toBeNull();
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
  });
  it("delivers real basic PDF and XLSX bytes to an allowed reader without analytic sections", async () => {
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "02", role: "VIEWER" }]);
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&projection=BASIC_SCHEDULE"));
    expect(response.status).toBe(200);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const loading = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(await response.arrayBuffer())));
    const document = await loading.promise;
    try {
      const pages: string[] = [];
      for (let i = 1; i <= document.numPages; i++) {
        const content = await (await document.getPage(i)).getTextContent();
        pages.push(
          content.items
            .filter(item => "str" in item)
            .map(item => item.str)
            .join(" "),
        );
      }
      const text = pages.join(" ");
      expect(text).toContain("Ána Silva");
      expect(text).not.toContain("Nominal semanal:");
      expect(text).not.toContain("Desfalques de cobertura");
    } finally {
      await loading.destroy();
    }
    const spreadsheet = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=xlsx"));
    expect(spreadsheet.status).toBe(200);
    const archive = unzipSync(new Uint8Array(await spreadsheet.arrayBuffer()));
    expect(strFromU8(archive["xl/workbook.xml"])).toContain('name="Escala"');
    for (const [name, bytes] of Object.entries(archive))
      if (name.endsWith(".xml")) {
        expect(strFromU8(bytes)).not.toContain("Nominal semanal:");
        expect(strFromU8(bytes)).not.toContain("Desfalques de cobertura");
      }
    expect((await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf&projection=ADMIN_FULL"))).status).toBe(403);
  });
  it("denies another branch and rechecks a revocation after rendering before delivering bytes", async () => {
    mocks.session = { user: { id: "u1", tenantId: "t1", role: "OPERATOR", status: "ACTIVE" }, expires: "2099" };
    mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "03", role: "VIEWER" }]);
    expect((await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf"))).status).toBe(403);
    expect(mocks.capacity).not.toHaveBeenCalled();
    mocks.grants.mockResolvedValue([{ tenantId: "t1", userId: "u1", branchCode: "02", role: "VIEWER" }]);
    mocks.user
      .mockResolvedValueOnce({ ...mocks.session.user, securityVersion: 0 })
      .mockResolvedValueOnce({ ...mocks.session.user, status: "BLOCKED", securityVersion: 1 });
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf"));
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toContain("json");
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
  });
  it.each(["pdf", "xlsx"])("isolates real %s bytes from an obsolete generator version at the same revision", async format => {
    const suffix = ["t1", "w1", 3, "both", format, format === "pdf" ? true : null];
    const obsolete = new Uint8Array([1, 2, 3]);
    await mocks.cache.get(JSON.stringify(suffix), () => obsolete);
    await mocks.cache.get(JSON.stringify(["obsolete-report-version", ...suffix]), () => obsolete);
    const lookup = vi.spyOn(mocks.cache, "get");
    const url = `http://localhost/api/escalas/export?id=w1&format=${format}&revision=3`;
    const first = await GET(new Request(url)),
      second = await GET(new Request(url));
    expect([first.status, second.status]).toEqual([200, 200]);
    const bytes = new Uint8Array(await first.arrayBuffer());
    expect(bytes).not.toEqual(obsolete);
    expect(new Uint8Array(await second.arrayBuffer())).toEqual(bytes);
    expect(lookup.mock.calls.map(([key]) => JSON.parse(JSON.parse(key)[0])[2])).toEqual([ESCALA_EXPORT_CONTENT_VERSION, ESCALA_EXPORT_CONTENT_VERSION]);
    expect(lookup.mock.calls.map(([key]) => JSON.parse(JSON.parse(key)[0])[9])).toEqual(["BASIC_SCHEDULE", "BASIC_SCHEDULE"]);
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
    expect(mocks.get).toHaveBeenCalledTimes(2);
    if (format === "pdf") expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(0);
    else expect(strFromU8(unzipSync(bytes)["xl/workbook.xml"])).toContain('name="Escala"');
  });
  it("starts each sector on its own page in one PDF and leaves XLSX unaffected", async () => {
    const url = "http://localhost/api/escalas/export?id=w1&mode=rest";
    const grouped = await GET(new Request(`${url}&format=pdf`));
    const explicit = await GET(new Request(`${url}&format=pdf&separateSectors=true`));
    const compact = await GET(new Request(`${url}&format=pdf&separateSectors=false`));
    expect([grouped.status, explicit.status, compact.status]).toEqual([200, 200, 200]);
    const bytes = Buffer.from(await grouped.arrayBuffer());
    expect(Buffer.from(await explicit.arrayBuffer())).toEqual(bytes);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(bytes)));
    try {
      const document = await task.promise;
      expect(document.numPages).toBe(2);
      const pages = await Promise.all(
        [1, 2].map(async index => {
          const content = await (await document.getPage(index)).getTextContent();
          return content.items.flatMap(item => ("str" in item ? [item.str] : [])).join(" ");
        }),
      );
      expect(pages.filter(page => page.includes("Açougue") && !page.includes("Reposição"))).toHaveLength(1);
      expect(pages.filter(page => page.includes("Reposição") && !page.includes("Açougue"))).toHaveLength(1);
    } finally {
      await task.destroy();
    }
    expect((await PDFDocument.load(await compact.arrayBuffer())).getPageCount()).toBe(1);
    expect(mocks.capacity).toHaveBeenCalledTimes(2);
    const xlsx = await GET(new Request(`${url}&format=xlsx`));
    const xlsxFlag = await GET(new Request(`${url}&format=xlsx&separateSectors=false`));
    expect([xlsx.status, xlsxFlag.status]).toEqual([200, 200]);
    expect(Buffer.from(await xlsx.arrayBuffer())).toEqual(Buffer.from(await xlsxFlag.arrayBuffer()));
    expect(mocks.capacity).toHaveBeenCalledTimes(3);
    expect((await GET(new Request(`${url}&format=pdf&separateSectors=1`))).status).toBe(400);
    expect(mocks.get).toHaveBeenCalledTimes(5);
  });
  it("reuses real bytes only after authorizing every request", async () => {
    const url = "http://localhost/api/escalas/export?id=w1&format=xlsx&revision=3";
    const first = await GET(new Request(url)),
      second = await GET(new Request(url));
    expect(first.status).toBe(200);
    expect(second.status).toBe(200);
    expect(Buffer.from(await first.arrayBuffer())).toEqual(Buffer.from(await second.arrayBuffer()));
    expect(mocks.get).toHaveBeenCalledTimes(2);
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
    mocks.get.mockRejectedValue(new EscalaError(404, "ESCALA_NOT_FOUND", "Escala não encontrada."));
    expect((await GET(new Request(url))).status).toBe(404);
    expect(mocks.get).toHaveBeenCalledTimes(3);
  });

  it("does not reuse a different tenant or revision", async () => {
    const url = "http://localhost/api/escalas/export?id=w1&format=xlsx";
    expect((await GET(new Request(url))).status).toBe(200);
    if (!mocks.session) throw new Error("Missing test session");
    mocks.session.user.tenantId = "t2";
    expect((await GET(new Request(url))).status).toBe(200);
    const revised = workspace();
    revised.revision = 4;
    mocks.get.mockResolvedValue(revised);
    const response = await GET(new Request(url));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toContain("v4.xlsx");
    expect(mocks.capacity).toHaveBeenCalledTimes(3);
  });

  it("does not reuse rest export bytes when open-ended absence IDs change at the same revision", async () => {
    const current = workspace();
    current.input.startDate = "2026-12-01";
    current.input.endDate = "2026-12-31";
    current.input.planningWeekStartsOn = "SUNDAY";
    current.input.assignments = current.input.employees.map(({ id }) => ({
      employeeId: id,
      date: current.input.startDate,
      kind: "ABSENCE",
    }));
    mocks.get.mockResolvedValue(current);
    const url = "http://localhost/api/escalas/export?id=w1&format=xlsx&mode=rest&revision=3";
    const restSheet = async (absentId: string) => {
      current.workforce = { needsSync: false, openEndedAbsenceEmployeeIds: [absentId] };
      const response = await GET(new Request(url));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-disposition")).toContain("v3.xlsx");
      return Buffer.from(await response.arrayBuffer());
    };
    const first = await restSheet("e1");
    expect((await readSheet(first, "Escala")).slice(4).map(row => row[1])).toEqual(["0002"]);
    const second = await restSheet("e2");
    expect((await readSheet(second, "Escala")).slice(4).map(row => row[1])).toEqual(["0001"]);
    expect(second).not.toEqual(first);
    expect(await restSheet("e1")).toEqual(first);
    expect(mocks.capacity).toHaveBeenCalledTimes(2);
  });

  it.each(["pdf", "xlsx"] as const)("blocks a desynchronized draft before reusing %s bytes, but serves the frozen publication", async format => {
    const current = workspace();
    const frozenWorkforce = { needsSync: false, openEndedAbsenceEmployeeIds: ["e2"] };
    current.workforce = frozenWorkforce;
    mocks.get.mockResolvedValue(current);
    const url = `http://localhost/api/escalas/export?id=w1&format=${format}&mode=rest&revision=3`;
    const first = await GET(new Request(url));
    expect(first.status).toBe(200);
    const firstBytes = Buffer.from(await first.arrayBuffer());
    expect(firstBytes.subarray(0, format === "pdf" ? 5 : 2).toString()).toBe(format === "pdf" ? "%PDF-" : "PK");

    current.workforce = { needsSync: true };
    const cacheLookup = vi.spyOn(mocks.cache, "get");
    const stale = await GET(new Request(url));
    expect(stale.status).toBe(409);
    expect(await stale.json()).toMatchObject({ error: { code: "ESCALA_WORKFORCE_SYNC_REQUIRED", message: expect.stringContaining("Atualize a equipe") } });
    expect(stale.headers.get("content-disposition")).toBeNull();
    expect(cacheLookup).not.toHaveBeenCalled();
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
    cacheLookup.mockRestore();

    mocks.get.mockResolvedValue({ ...current, status: "PUBLISHED", workforce: frozenWorkforce });
    // Do not let a cache hit mask whether the requested published snapshot is rendered.
    mocks.cache = createEscalaExportCache();
    const published = await GET(new Request(url));
    expect(published.status).toBe(200);
    const publishedBytes = Buffer.from(await published.arrayBuffer());
    if (format === "xlsx") {
      const rows = await readSheet(publishedBytes, "Escala");
      expect(rows.slice(4).map(row => row[1])).toEqual(["0001"]);
    } else {
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
      const task = pdfjs.getDocument(pdfJsServerDocumentOptions(Uint8Array.from(publishedBytes)));
      try {
        const document = await task.promise,
          parts: string[] = [];
        for (let page = 1; page <= document.numPages; page++) {
          const content = await (await document.getPage(page)).getTextContent();
          parts.push(
            content.items
              .filter(item => "str" in item)
              .map(item => item.str)
              .join(" "),
          );
        }
        expect(parts.join(" ")).toContain("Ána Silva");
        expect(parts.join(" ")).not.toContain("=FORMULA");
      } finally {
        await task.destroy();
      }
    }
    const repeated = await GET(new Request(url));
    expect(repeated.status).toBe(200);
    expect(Buffer.from(await repeated.arrayBuffer())).toEqual(publishedBytes);
  });

  it("returns the persistent limiter response before loading or generating", async () => {
    mocks.limit.mockResolvedValue(new Response("limited", { status: 429, headers: { "Retry-After": "9" } }));
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf"));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("9");
    expect(mocks.get).not.toHaveBeenCalled();
    expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it("recovers after capacity pressure instead of caching the failure", async () => {
    mocks.capacity.mockRejectedValueOnce(new ResourceCapacityError("HOST_RESOURCE_PRESSURE", "Servidor ocupado. Tente novamente em instantes."));
    const url = "http://localhost/api/escalas/export?id=w1&format=xlsx";
    const blocked = await GET(new Request(url));
    expect(blocked.status).toBe(507);
    expect(await blocked.json()).toMatchObject({ error: { code: "HOST_RESOURCE_PRESSURE" } });
    const recovered = await GET(new Request(url));
    expect(recovered.status).toBe(200);
    expect(
      Buffer.from(await recovered.arrayBuffer())
        .subarray(0, 2)
        .toString(),
    ).toBe("PK");
  });

  it("offers a clear retry when another file occupies the bounded generation slot", async () => {
    mocks.cache = createEscalaExportCache({ concurrency: 1 });
    let finish!: (value: Uint8Array) => void;
    const running = mocks.cache.get(
      "other-file",
      () =>
        new Promise<Uint8Array>(resolve => {
          finish = resolve;
        }),
    );
    await Promise.resolve();
    const response = await GET(new Request("http://localhost/api/escalas/export?id=w1&format=pdf"));
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("3");
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_EXPORT_BUSY", message: expect.stringContaining("Aguarde") } });
    finish(new Uint8Array([1]));
    await running;
  });
});
