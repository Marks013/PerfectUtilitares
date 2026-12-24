import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/escalas/reports/operational-report-pdf", async original => {
  const actual = await original<typeof import("@/lib/escalas/reports/operational-report-pdf")>();
  return {
    ...actual,
    exportOperationalReportPdf: async (...args: Parameters<typeof actual.exportOperationalReportPdf>) => {
      const bytes = await actual.exportOperationalReportPdf(...args);
      await hoisted.afterRender();
      return bytes;
    },
  };
});
import { PDFDocument } from "pdf-lib";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { validateEscala } from "@/lib/escalas/validation/validation";
import { EscalaError } from "@/lib/escalas/access/access";
import { GET, POST, HEAD } from "./route";

const hoisted = vi.hoisted(() => ({
  access: vi.fn(),
  get: vi.fn(),
  limit: vi.fn(),
  capacity: vi.fn(),
  afterRender: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: hoisted.access }));
vi.mock("@/lib/escalas/workspace/service", () => ({ getEscalaForOperationalReport: hoisted.get }));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: hoisted.limit }));
vi.mock("@/lib/system/resource-capacity", async original => ({
  ...(await original<typeof import("@/lib/system/resource-capacity")>()),
  assertResourceCapacity: hoisted.capacity,
}));
const models = dbFake.models;
const mocks = Object.assign(hoisted, {
  user: models.User.first,
  policy: models.EscalaModuleAccessPolicy.first,
  branches: models.EscalaBranchAccess.all,
});
beforeEach(() => {
  vi.resetAllMocks();
  dbFake.reset();
  mocks.user.mockResolvedValue({ id: "user-a", tenantId: "tenant-a", status: "ACTIVE", role: "ADMIN", securityVersion: 0 });
  mocks.policy.mockResolvedValue({ mode: "ADMIN_ONLY" });
  const input = newInput("06", "Loja sintética", "2026-12", 42);
  input.visibleMonth = "2026-12";
  input.shifts = [
    {
      id: "day",
      name: "Dia",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 780, kind: "BREAK" },
        { start: 780, end: 1044, kind: "WORK" },
      ],
    },
  ];
  input.employees = [{ ...newEmployee(42, "day"), id: "a", name: "Pessoa sintética", sector: "Setor A", role: "Atendente" }];
  input.assignments = [{ employeeId: "a", date: "2026-12-01", kind: "WORK", shiftId: "day" }];
  mocks.access.mockResolvedValue({ ok: true, actor: { tenantId: "tenant-a", userId: "user-a", admin: true } });
  mocks.get.mockResolvedValue({
    id: "synthetic",
    revision: 19,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2026-12-01",
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  });
  mocks.limit.mockResolvedValue(null);
  mocks.capacity.mockResolvedValue(undefined);
});
const request = (extra = "") =>
  new Request(`http://localhost/api/escalas/operational-report?workspaceId=synthetic&revision=19&month=2026-12&format=pdf&section=journeys${extra}`);
function coverageMapRequest(date?: string, revision = 19) {
  const url = new URL(request().url);
  url.searchParams.set("section", "coverage-map");
  url.searchParams.set("sector", "Setor A");
  url.searchParams.set("revision", String(revision));
  if (date) url.searchParams.set("date", date);
  return new Request(url);
}

describe("GET daily coverage map", () => {
  it("renders an authorized 21–20 coverage map for a day before the closing month", async () => {
    const current = await mocks.get();
    Object.assign(current.input, {
      startDate: "2027-01-21",
      endDate: "2027-02-20",
      visibleMonth: undefined,
      periodMode: "PAYROLL_21_20",
      scheduleWorkbookDates: ["2027-01-21", "2027-02-20"],
      assignments: [{ employeeId: "a", date: "2027-01-21", kind: "WORK", shiftId: "day" }],
    });
    const url = new URL(coverageMapRequest("2027-01-21").url);
    url.searchParams.set("month", "2027-02");
    const response = await GET(new Request(url));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="mapa-cobertura-06-2027-01-21-21-a-20-r19.pdf"');
    expect((await PDFDocument.load(new Uint8Array(await response.arrayBuffer()))).getPageCount()).toBeGreaterThan(0);
    url.searchParams.set("date", "2027-01-22");
    const hidden = await GET(new Request(url));
    expect(hidden.status).toBe(400);
    expect(await hidden.json()).toMatchObject({ error: { code: "ESCALA_INVALID_OPERATIONAL_SELECTION" } });
  });

  it("returns the selected day and sector in a real aggregate PDF without changing the saved revision", async () => {
    const current = await mocks.get();
    current.input.scheduleWorkbookDates = ["2026-12-01", "2026-12-02"];
    current.input.employees.push({ ...current.input.employees[0], id: "b", name: "Pessoa de outro setor", sector: "Setor B" });
    current.input.assignments.push({ employeeId: "b", date: "2026-12-01", kind: "WORK", shiftId: "day" });
    const before = structuredClone(current);
    const response = await GET(coverageMapRequest("2026-12-01"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="mapa-cobertura-06-2026-12-01-r19.pdf"');
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(0);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"),
      task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
    try {
      const document = await task.promise;
      const pages = [];
      for (let page = 1; page <= document.numPages; page++) {
        const content = await (await document.getPage(page)).getTextContent();
        pages.push(
          content.items
            .filter(item => "str" in item)
            .map(item => item.str)
            .join(" "),
        );
      }
      const text = pages.join(" ").replace(/\s+/g, " ");
      expect(text).toContain("Mapa de cobertura e turnos");
      expect(text).toContain("01/12/2026");
      expect(text).toContain("Setor A");
      expect(text).not.toMatch(/Setor B|Pessoa de outro setor|Pessoa sintética/);
    } finally {
      await task.destroy();
    }
    expect(current).toEqual(before);
  });

  it("downloads a single daily PDF with a separate map and timeline for each selected sector", async () => {
    const current = await mocks.get();
    current.input.employees.push(
      { ...current.input.employees[0], id: "b", registration: "02", name: "Pessoa do setor B", sector: "Setor B" },
      { ...current.input.employees[0], id: "c", registration: "03", name: "Pessoa do setor C", sector: "Setor C" },
    );
    current.input.assignments.push(
      { employeeId: "b", date: "2026-12-01", kind: "WORK", shiftId: "day" },
      { employeeId: "c", date: "2026-12-01", kind: "WORK", shiftId: "day" },
    );
    const url = new URL(coverageMapRequest("2026-12-01").url);
    url.searchParams.append("sector", "Setor B");
    url.searchParams.append("section", "presence");
    const response = await GET(new Request(url));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="mapa-cobertura-06-2026-12-01-r19.pdf"');

    const bytes = new Uint8Array(await response.arrayBuffer());
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"),
      task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
    try {
      const document = await task.promise;
      const pages = await Promise.all(
        Array.from({ length: document.numPages }, async (_, index) => {
          const content = await (await document.getPage(index + 1)).getTextContent();
          return content.items
            .filter(item => "str" in item)
            .map(item => item.str)
            .join(" ")
            .replace(/\s+/g, " ");
        }),
      );
      const maps = pages.filter(page => page.includes("Mapa de cobertura e turnos"));
      expect(maps.some(page => page.includes("Setor A") && page.includes("01/12/2026"))).toBe(true);
      expect(maps.some(page => page.includes("Setor B") && page.includes("01/12/2026"))).toBe(true);
      expect(maps.every(page => !page.includes("Setor A") || !page.includes("Setor B"))).toBe(true);
      for (const [name, sector, otherSector] of [
        ["Pessoa sintética", "Setor A", "Setor B"],
        ["Pessoa do setor B", "Setor B", "Setor A"],
      ]) {
        const timeline = pages.filter(page => page.includes(name));
        expect(timeline.length).toBeGreaterThan(0);
        expect(timeline.every(page => page.includes(sector) && !page.includes(otherSector))).toBe(true);
      }
      expect(pages.join(" ")).not.toMatch(/Setor C|Pessoa do setor C/);
    } finally {
      await task.destroy();
    }
  });

  it("includes only timed workers from the requested sector and day, even if an omitted name cannot be rendered", async () => {
    const current = await mocks.get();
    current.input.employees.push(
      { ...current.input.employees[0], id: "b", name: "Pessoa fora do filtro", sector: "Setor B" },
      { ...current.input.employees[0], id: "c", name: "Pessoa de folga 😀" },
    );
    current.input.assignments.push({ employeeId: "b", date: "2026-12-01", kind: "WORK", shiftId: "day" }, { employeeId: "c", date: "2026-12-01", kind: "OFF" });
    const url = new URL(coverageMapRequest("2026-12-01").url);
    url.searchParams.append("section", "presence");
    const response = await GET(new Request(url));
    expect(response.status).toBe(200);
    const bytes = new Uint8Array(await response.arrayBuffer());
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"),
      task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
    try {
      const document = await task.promise;
      const pages = await Promise.all(
        Array.from({ length: document.numPages }, async (_, index) => {
          const content = await (await document.getPage(index + 1)).getTextContent();
          return content.items
            .filter(item => "str" in item)
            .map(item => item.str)
            .join(" ");
        }),
      );
      expect(pages.join(" ")).toContain("Pessoa sintética");
      expect(pages.join(" ")).not.toMatch(/Pessoa fora do filtro|Setor B|Pessoa de folga/);
    } finally {
      await task.destroy();
    }
  });

  it("still rejects an unsupported character in a worker name that would be printed", async () => {
    const current = await mocks.get();
    current.input.employees[0].name = "Pessoa do turno 😀";
    const url = new URL(coverageMapRequest("2026-12-01").url);
    url.searchParams.append("section", "presence");
    const response = await GET(new Request(url));
    expect(response.status).toBe(422);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_OPERATIONAL_FONT_UNSUPPORTED" } });
    expect(mocks.afterRender).not.toHaveBeenCalled();
  });

  it("requires a date for the daily map before loading the roster", async () => {
    const response = await GET(coverageMapRequest());
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_INVALID_OPERATIONAL_QUERY" } });
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("rejects a same-month day outside the imported window without rendering", async () => {
    const current = await mocks.get();
    current.input.scheduleWorkbookDates = ["2026-12-01", "2026-12-02"];
    const response = await GET(coverageMapRequest("2026-12-03"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_INVALID_OPERATIONAL_SELECTION" } });
    expect(mocks.afterRender).not.toHaveBeenCalled();
  });

  it("does not turn configured reference shifts into daily coverage without a roster", async () => {
    const current = await mocks.get();
    current.input.assignments = [];
    const response = await GET(coverageMapRequest("2026-12-01"));
    expect(response.status).toBe(400);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_INVALID_OPERATIONAL_SELECTION" } });
    expect(mocks.afterRender).not.toHaveBeenCalled();
  });

  it("rejects a stale revision before rendering the daily map", async () => {
    const response = await GET(coverageMapRequest("2026-12-01", 18));
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_INVALID_OPERATIONAL_SELECTION" } });
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.afterRender).not.toHaveBeenCalled();
  });

  it.each([
    ["06", "PLANNER", 200],
    ["07", "PLANNER", 403],
    ["06", "VIEWER", 403],
  ])("scopes PDF reports to the branch (%s, %s)", async (branchCode, role, status) => {
    mocks.access.mockResolvedValue({ ok: true, actor: { tenantId: "tenant-a", userId: "user-a", admin: false } });
    mocks.user.mockResolvedValue({ id: "user-a", tenantId: "tenant-a", status: "ACTIVE", role: "OPERATOR", securityVersion: 0 });
    mocks.policy.mockResolvedValue({ mode: "SCOPED" });
    mocks.branches.mockResolvedValue([{ tenantId: "tenant-a", userId: "user-a", branchCode, role }]);
    const response = await GET(coverageMapRequest("2026-12-01"));
    expect(response.status).toBe(status);
    if (status === 200) {
      expect((await PDFDocument.load(new Uint8Array(await response.arrayBuffer()))).getPageCount()).toBeGreaterThan(0);
    } else {
      expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACTION_FORBIDDEN" } });
      expect(mocks.afterRender).not.toHaveBeenCalled();
    }
  });
});

describe("GET optional operational PDF", () => {
  it.each(["blocked", "demoted", "security-version"])("withholds the rendered PDF when access becomes %s", async change => {
    mocks.afterRender.mockImplementationOnce(async () => {
      mocks.user.mockResolvedValue({
        id: "user-a",
        tenantId: "tenant-a",
        status: change === "blocked" ? "BLOCKED" : "ACTIVE",
        role: change === "demoted" ? "OPERATOR" : "ADMIN",
        securityVersion: change === "security-version" ? 1 : 0,
      });
    });
    const response = await GET(request());
    expect(mocks.afterRender).toHaveBeenCalledTimes(1);
    expect(response.status).toBe(403);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_ACCESS_REQUIRED" } });
  });
  it.each(["DRAFT", "PUBLISHED"])("returns real PDF contents for an authorized %s revision without changing it", async status => {
    const current = await mocks.get();
    current.status = status;
    current.workforce = { needsSync: false };
    const original = structuredClone(await mocks.get());
    mocks.get.mockClear();
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="operacional-06-2026-12-r19.pdf"');
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-a" }), "synthetic", 19);
    const bytes = new Uint8Array(await response.arrayBuffer());
    expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(0);
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"),
      task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
    const document = await task.promise;
    try {
      const content = await (await document.getPage(1)).getTextContent();
      const text = content.items
        .filter(item => "str" in item)
        .map(item => item.str)
        .join(" ");
      expect(text).toContain("Pessoa sintética");
      expect(text).toContain("08:00-12:00");
      expect(text).toContain("19");
    } finally {
      await task.destroy();
    }
    expect(await mocks.get()).toEqual(original);
  });
  it("does not require a new Solver run to consult a formerly published revision", async () => {
    const current = await mocks.get();
    const published = structuredClone(current);
    published.revision = 18;
    published.status = "PUBLISHED";
    published.input.needsRegeneration = true;
    published.validation.valid = false;
    published.workforce = { needsSync: true };
    mocks.get.mockImplementation(async (_actor, _id, revision) => (revision === 18 ? published : current));
    mocks.access.mockResolvedValue({ ok: true, actor: { tenantId: "tenant-a", userId: "user-a", admin: false } });
    mocks.user.mockResolvedValue({ id: "user-a", tenantId: "tenant-a", status: "ACTIVE", role: "OPERATOR", securityVersion: 0 });
    mocks.policy.mockResolvedValue({ mode: "SCOPED" });
    mocks.branches.mockResolvedValue([{ tenantId: "tenant-a", userId: "user-a", branchCode: "06", role: "PLANNER" }]);
    const response = await GET(new Request(request().url.replace("revision=19", "revision=18")));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="operacional-06-2026-12-r18.pdf"');
    expect((await PDFDocument.load(new Uint8Array(await response.arrayBuffer()))).getPageCount()).toBeGreaterThan(0);
    expect(current.status).toBe("DRAFT");
    expect(mocks.afterRender).toHaveBeenCalledOnce();
  });
  it("blocks a desynchronized draft before rendering the operational report", async () => {
    const current = await mocks.get();
    current.workforce = { needsSync: true };
    const response = await GET(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_WORKFORCE_SYNC_REQUIRED", message: expect.stringContaining("Atualize a equipe") } });
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.capacity).not.toHaveBeenCalled();
    expect(mocks.afterRender).not.toHaveBeenCalled();
  });
  it("exports the selected sector with the saved Sunday calendar and the full registration", async () => {
    const current = await mocks.get();
    current.input.planningWeekStartsOn = "SUNDAY";
    current.input.startDate = "2026-11-29";
    current.input.endDate = "2027-01-02";
    const employee = current.input.employees[0];
    employee.registration = "0007";
    current.input.employees.push({ ...employee, id: "excluded", registration: "9999", name: "Pessoa fora do filtro", sector: "Setor B" });
    current.input.assignments.push({ employeeId: "excluded", date: "2026-12-01", kind: "WORK", shiftId: "day" });
    const before = structuredClone(current);
    const selection = request("&sector=Setor%20A").url.replace("section=journeys", "section=calendar");
    const response = await GET(new Request(selection));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    const bytes = new Uint8Array(await response.arrayBuffer());
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
    const document = await task.promise;
    try {
      const content = await (await document.getPage(1)).getTextContent();
      const text = content.items
        .filter(item => "str" in item)
        .map(item => item.str)
        .join(" ")
        .replace(/\s+/g, " ");
      expect(text).toContain("Semana: domingo a sábado");
      expect(text).toContain("Semanas iniciadas em 29/11");
      expect(text).toContain("Totais do recorte selecionado");
      expect(text).toMatch(/Trabalhando, incluindo plantões\s+1(?:\s|$)/);
      expect(text).toContain("0007 - Pessoa sintética");
      expect(text).not.toContain("9999");
    } finally {
      await task.destroy();
    }
    expect(await mocks.get()).toEqual(before);
  });
  it.each(["&format=xlsx", "&sector=Other", "&date=2026-11-30", "&section=unknown"])("rejects invalid selections %s", async extra => {
    expect((await GET(request(extra))).status).toBe(400);
  });
  it("rejects a changed revision and preserves service tenant denial", async () => {
    const foreign = new Request(request().url, { headers: { origin: "https://foreign.invalid" } });
    expect((await GET(foreign)).status).toBe(403);
    expect(mocks.get).not.toHaveBeenCalled();
    expect((await GET(new Request(request().url.replace("revision=19", "revision=18")))).status).toBe(409);
    mocks.get.mockRejectedValue(new EscalaError(403, "DENIED", "Sem acesso"));
    expect((await GET(request())).status).toBe(403);
  });
  it("returns the access denial before loading data and permits GET only", async () => {
    mocks.access.mockResolvedValue({ ok: false, response: new Response(null, { status: 401 }) });
    expect((await GET(request())).status).toBe(401);
    expect(mocks.get).not.toHaveBeenCalled();
    expect(POST().status).toBe(405);
    expect(HEAD().status).toBe(405);
  });
  it("returns a structured internal error without leaking exception contents", async () => {
    mocks.get.mockRejectedValue(new Error("synthetic-private-payload"));
    const response = await GET(request());
    expect(response.status).toBe(500);
    expect(response.headers.get("content-disposition")).toBeNull();
    const body = await response.json();
    expect(body).toMatchObject({ error: { code: "ESCALA_OPERATIONAL_REPORT_FAILED" } });
    expect(JSON.stringify(body)).not.toContain("synthetic-private-payload");
  });
  it.each((["REST_ONLY", "DAYS_AND_HOURS", "HOURS_ONLY"] as const).flatMap(mode => [false, true].map(withProtected => ({ mode, withProtected }))))(
    "returns real reference PDF in $mode with protected=$withProtected without clearing pending state",
    async ({ mode, withProtected }) => {
      const current = await mocks.get();
      current.input.generationMode = mode;
      current.input.shifts[0].segments[2].end = 1044;
      current.input.assignments = withProtected
        ? [
            { employeeId: "a", date: "2026-12-02", kind: "ABSENCE", locked: true },
            { employeeId: "a", date: "2026-12-25", kind: "HOLIDAY", locked: true },
          ]
        : [];
      current.input.needsRegeneration = true;
      current.validation = validateEscala(current.input);
      expect(current.validation.valid).toBe(false);
      const before = structuredClone(current);
      const response = await GET(request("&section=variants"));
      expect(response.status).toBe(200);
      expect(response.headers.get("content-type")).toBe("application/pdf");
      const bytes = new Uint8Array(await response.arrayBuffer());
      expect((await PDFDocument.load(bytes)).getPageCount()).toBeGreaterThan(0);
      const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs"),
        task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
      const document = await task.promise;
      try {
        const parts: string[] = [];
        for (let i = 1; i <= document.numPages; i++) {
          const content = await (await document.getPage(i)).getTextContent();
          parts.push(
            content.items
              .filter(item => "str" in item)
              .map(item => item.str)
              .join(" "),
          );
        }
        const text = parts.join(" ").replace(/\s+/g, " ");
        expect(text).toContain("Pessoa sintética");
        expect(text).toContain("08:00-12:00");
        expect(text).toContain("13:00-17:24");
        expect(text).toContain("Nenhum dia de trabalho ou folga foi atribuído");
        expect(text).not.toMatch(/Calendário mensal|Mapa diário|Pessoas-dia/);
      } finally {
        await task.destroy();
      }
      expect(current).toEqual(before);
      expect(current.input.needsRegeneration).toBe(true);
      expect(current.validation.valid).toBe(false);
    },
  );
  it.each(["REST_ONLY", "DAYS_AND_HOURS", "HOURS_ONLY"] as const)("does not bypass an invalid real roster in %s", async mode => {
    const current = await mocks.get();
    current.input.generationMode = mode;
    current.input.needsRegeneration = true;
    current.validation = validateEscala(current.input);
    const response = await GET(request());
    expect(response.status).toBe(409);
    expect(mocks.capacity).not.toHaveBeenCalled();
  });
  it.each(["REST_ONLY", "HOURS_ONLY", "DAYS_AND_HOURS"] as const)(
    "rejects the CI221 empty-reference fixture in %s instead of emitting a fabricated PDF",
    async mode => {
      const current = await mocks.get();
      current.input.generationMode = mode;
      current.input.employees[0].shiftIds = [];
      current.input.assignments = [
        { employeeId: "a", date: "2026-12-02", kind: "ABSENCE", locked: true },
        { employeeId: "a", date: "2026-12-25", kind: "HOLIDAY", locked: true },
      ];
      current.validation = validateEscala(current.input);
      const before = structuredClone(current);
      const response = await GET(request("&section=variants"));
      expect(response.status).toBe(409);
      expect(await response.json()).toMatchObject({ error: { code: "ESCALA_REPORT_REFERENCES_INVALID" } });
      expect(response.headers.get("content-disposition")).toBeNull();
      expect(mocks.capacity).not.toHaveBeenCalled();
      expect(current).toEqual(before);
    },
  );
  it("returns the real reference PDF even when an administrative record has a stale shift", async () => {
    const current = await mocks.get();
    current.input.generationMode = "HOURS_ONLY";
    current.input.needsRegeneration = true;
    current.input.employees.push({
      ...current.input.employees[0],
      id: "admin",
      name: "Cadastro administrativo",
      sector: "  Afástados  ",
      shiftIds: ["old-reference"],
    });
    current.input.assignments = [{ employeeId: "admin", date: "2026-12-01", kind: "WORK", shiftId: "day", locked: true }];
    const before = structuredClone(current),
      response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
    const task = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(await response.arrayBuffer())));
    const document = await task.promise;
    try {
      const content = await (await document.getPage(1)).getTextContent();
      const text = content.items
        .filter(item => "str" in item)
        .map(item => item.str)
        .join(" ");
      expect(text).toContain("Pessoa sintética");
      expect(text).toContain("Nenhum dia de trabalho ou folga foi atribuído");
      expect(text).not.toContain("Cadastro administrativo");
    } finally {
      await task.destroy();
    }
    expect(current).toEqual(before);
  });
  it("rejects invalid reference clocks without requiring a monthly roster", async () => {
    const current = await mocks.get();
    current.input.assignments = [];
    current.input.needsRegeneration = true;
    current.input.shifts[0].segments[2].end = 1260;
    current.validation = validateEscala(current.input);
    expect((await GET(request())).status).toBe(409);
    expect(mocks.capacity).not.toHaveBeenCalled();
  });
  it("returns structured 422 instead of a completed PDF for unsupported identification", async () => {
    const current = await mocks.get();
    current.input.employees[0].name = "Pessoa 漢";
    const response = await GET(request());
    expect(response.status).toBe(422);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(response.headers.get("content-disposition")).toBeNull();
    const body = await response.text();
    expect(body).toContain("ESCALA_OPERATIONAL_FONT_UNSUPPORTED");
    expect(body).not.toContain("漢");
  });
});

describe("operational report unexpected failures", () => {
  it("records only the error class and code, never the message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.get.mockRejectedValue(Object.assign(new TypeError("Maria Souza 0007"), { kind: "sql_query", sqlState: "57014" }));
    try {
      const response = await GET(request());
      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ event: "escalas_operational_report_failure", name: "TypeError", code: "57014" }));
    } finally {
      log.mockRestore();
    }
  });
});
