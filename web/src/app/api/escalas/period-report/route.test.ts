import { strFromU8, unzipSync } from "fflate";
import { PDFDocument } from "pdf-lib";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { EscalaError } from "@/lib/escalas/errors";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { GET, HEAD, POST } from "./route";

const mocks = vi.hoisted(() => ({ access: vi.fn(), get: vi.fn(), authorize: vi.fn(), limit: vi.fn(), capacity: vi.fn(), holidayHours: vi.fn() }));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/prisma", () => ({ prisma: {} }));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.access }));
vi.mock("@/lib/escalas/access/access", async original => ({
  ...(await original<typeof import("@/lib/escalas/access/access")>()),
  requireEscalaCapability: mocks.authorize,
}));
vi.mock("@/lib/escalas/service", () => ({ getEscala: mocks.get }));
vi.mock("@/lib/escalas/holidays/holiday-work-hours.server", () => ({ readHolidayWorkReportHours: mocks.holidayHours }));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: mocks.limit }));
vi.mock("@/lib/system/resource-capacity", async original => ({
  ...(await original<typeof import("@/lib/system/resource-capacity")>()),
  assertResourceCapacity: mocks.capacity,
}));

const actor = { tenantId: "tenant-a", userId: "reader-a", admin: false };
function workspace(month: string, revision: number, status: EscalaWorkspace["status"]): EscalaWorkspace {
  const input = newInput("07", "Loja sintética", month, 42);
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
  input.employees = [
    {
      ...newEmployee(42),
      id: `${month}-z`,
      registration: "0003",
      name: "Zelia ENC",
      sector: "Vendas",
      role: "Atendente",
      scheduleMode: "UNTIMED",
      activeFrom: "2026-01-01",
    },
    {
      ...newEmployee(42),
      id: `${month}-a`,
      registration: "0001",
      name: "Ana ENC",
      sector: "Padaria",
      role: "Atendente",
      scheduleMode: "UNTIMED",
      activeFrom: "2026-01-01",
    },
    {
      ...newEmployee(42, "day"),
      id: `${month}-b`,
      registration: "0002",
      name: "Beatriz Turno",
      sector: "Padaria",
      role: "Atendente",
      scheduleMode: "TIMED",
      activeFrom: "2026-01-01",
    },
    {
      ...newEmployee(42),
      id: `${month}-m`,
      registration: "0004",
      name: "Maria Pendente",
      sector: "Padaria",
      role: "Atendente",
      scheduleMode: "MISSING",
      activeFrom: "2026-01-01",
    },
  ];
  const date = month + (month === "2026-12" ? "-21" : "-01");
  input.assignments = input.employees.map(person => ({
    employeeId: person.id,
    date,
    kind: person.id.endsWith("-b") ? "WORK" : "OFF",
    ...(person.id.endsWith("-b") ? { shiftId: "day" } : {}),
  }));
  return {
    id: month,
    revision,
    status,
    input,
    canEdit: false,
    canPublish: false,
    updatedAt: `${month}-01T00:00:00Z`,
    validation: { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}

let december: EscalaWorkspace;
let january: EscalaWorkspace;
beforeEach(() => {
  vi.resetAllMocks();
  december = workspace("2026-12", 5, "PUBLISHED");
  january = workspace("2027-01", 8, "DRAFT");
  mocks.access.mockResolvedValue({ ok: true, actor });
  mocks.get.mockImplementation(async (_actor: unknown, id: string) => (id === december.id ? december : january));
  mocks.authorize.mockResolvedValue(undefined);
  mocks.limit.mockResolvedValue(null);
  mocks.capacity.mockResolvedValue(undefined);
  mocks.holidayHours.mockResolvedValue([]);
});

function request(extra = "", { kind = "schedule", format = "pdf" } = {}) {
  return new Request(`http://localhost/api/escalas/period-report?id=2027-01&revision=8&otherId=2026-12&otherRevision=5&kind=${kind}&format=${format}${extra}`);
}

async function pageText(bytes: Uint8Array) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument(pdfJsServerDocumentOptions(bytes));
  try {
    const document = await task.promise;
    return await Promise.all(
      Array.from({ length: document.numPages }, async (_, index) => {
        const page = await document.getPage(index + 1);
        const content = await page.getTextContent();
        return content.items.flatMap(item => ("str" in item ? [item.str] : [])).join(" ");
      }),
    );
  } finally {
    await task.destroy();
  }
}

// Heavy real PDF/XLSX/solver work: the 5 s default fails on a loaded release server.
describe("/api/escalas/period-report", { timeout: 30_000 }, () => {
  it("shows both holiday work categories and preserves the ENC-only filter, source dates and sector", async () => {
    mocks.holidayHours.mockResolvedValue([
      { workspaceId: december.id, date: "2026-12-25", employeeId: "2026-12-a", workedMinutes: 245, category: "ENC" },
      { workspaceId: january.id, date: "2027-01-01", employeeId: "2027-01-a", workedMinutes: 330, category: "ENC" },
      { workspaceId: january.id, date: "2027-01-01", employeeId: "2027-01-z", workedMinutes: 467, category: "ENC" },
      { workspaceId: december.id, date: "2027-01-01", employeeId: "2026-12-a", workedMinutes: 600, category: "ENC" },
      { workspaceId: december.id, date: "2026-12-25", employeeId: "2026-12-b", workedMinutes: null, category: "EMPLOYEE" },
      { workspaceId: december.id, date: "2026-12-25", employeeId: "2026-12-m", workedMinutes: 877, category: "ENC" },
    ]);
    for (const kind of ["schedule", "operational"]) {
      const selection = kind === "schedule" ? "&mode=rest" : "&section=calendar";
      const response = await GET(request(`${selection}&encOnly=true&sector=Padaria`, { kind }));
      expect(response.status, response.ok ? "" : await response.clone().text()).toBe(200);
      const text = (await pageText(new Uint8Array(await response.arrayBuffer()))).join(" ");
      expect(text, kind).toContain("Trabalho em feriado fechado");
      expect(text).toContain("25/12/2026");
      expect(text).toContain("04:05");
      expect(text).toContain("01/01/2027");
      expect(text).toContain("05:30");
      expect(text).not.toMatch(/10:00|07:47|14:37|Trabalho registrado|Beatriz Turno|Zelia ENC|Maria Pendente/);
      const full = await GET(request(`${selection}&sector=Padaria`, { kind }));
      expect(full.status, full.ok ? "" : await full.clone().text()).toBe(200);
      const fullText = (await pageText(new Uint8Array(await full.arrayBuffer()))).join(" ").split("Trabalho em feriado fechado").at(-1);
      expect(fullText).toMatch(/Beatriz Turno.*Colaborador.*Trabalho registrado/);
      expect(fullText).toContain("04:05");
      expect(fullText).not.toMatch(/00:00|10:00|07:47|14:37|Zelia ENC|Maria Pendente/);
    }
    const response = await GET(request("&mode=rest&sector=Padaria", { format: "xlsx" }));
    expect(response.status).toBe(200);
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(strFromU8(files["xl/workbook.xml"])).toContain("Trabalho em feriados");
    const sheet =
      Object.values(files)
        .map(data => strFromU8(data))
        .find(xml => xml.includes("Horas trabalhadas")) ?? "";
    expect(sheet).toContain(`<v>${245 / 1440}</v>`);
    expect(sheet).toContain(`<v>${330 / 1440}</v>`);
    expect(sheet).toMatch(/Beatriz Turno.*Colaborador.*Trabalho registrado/);
    expect(sheet).not.toMatch(/<v>0<\/v>|00:00|Zelia ENC|Maria Pendente/);
    expect(mocks.holidayHours).toHaveBeenCalledWith("tenant-a", [
      expect.objectContaining({ workspace: december, dates: expect.arrayContaining(["2026-12-25"]) }),
      expect.objectContaining({ workspace: january, dates: expect.arrayContaining(["2027-01-01"]) }),
    ]);
  });
  it("returns a single real PDF separated by sector for an authorized viewer and classifies ENC from both revisions", async () => {
    const response = await GET(request("&mode=rest&encOnly=true"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("content-disposition")).toContain("2026-12-21-a-2027-01-20-v5-v8-enc.pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    const pages = await pageText(new Uint8Array(await response.arrayBuffer()));
    expect(pages.findIndex(page => page.includes("Ana ENC"))).toBeGreaterThanOrEqual(0);
    expect(pages.findIndex(page => page.includes("Ana ENC"))).toBeLessThan(pages.findIndex(page => page.includes("Zelia ENC")));
    expect(pages.every(page => !page.includes("Ana ENC") || !page.includes("Zelia ENC"))).toBe(true);
    expect(pages.join(" ")).not.toMatch(/Beatriz Turno|Maria Pendente/);
    expect(mocks.get.mock.calls).toEqual([
      [actor, january.id],
      [actor, december.id],
      [actor, january.id],
      [actor, december.id],
    ]);
    expect(mocks.authorize.mock.calls).toEqual(Array(4).fill([actor, "export.schedule.pdf", "07"]));
    expect([december.revision, january.revision]).toEqual([5, 8]);
  });

  it.each([
    ["DRAFT", "DRAFT"],
    ["DRAFT", "PUBLISHED"],
    ["PUBLISHED", "PUBLISHED"],
  ] as const)("emits a real sector XLSX for %s and %s", async (first, second) => {
    december.status = first;
    january.status = second;
    const response = await GET(request("&mode=both&sector=Padaria", { format: "xlsx" }));
    expect(response.status, response.ok ? "" : await response.clone().text()).toBe(200);
    const files = unzipSync(new Uint8Array(await response.arrayBuffer()));
    expect(files["xl/workbook.xml"]).toBeDefined();
    const sheets = Object.entries(files).filter(([name]) => /^xl\/worksheets\/sheet\d+\.xml$/.test(name));
    const cells = sheets.map(([, value]) => strFromU8(value)).join(" ");
    expect(cells).toContain("0001");
    expect(cells).toContain("Ana ENC");
    expect(cells).toContain("Beatriz Turno");
    expect(cells).not.toContain("Zelia ENC");
  });

  it("returns a real operational PDF with only the selected sector and the requested day of the later revision", async () => {
    mocks.access.mockResolvedValue({ ok: true, actor: { ...actor, admin: true } });
    const response = await GET(request("&section=presence&date=2027-01-01&sector=Padaria", { kind: "operational" }));
    expect(response.status, response.ok ? "" : await response.clone().text()).toBe(200);
    const data = new Uint8Array(await response.arrayBuffer());
    expect((await PDFDocument.load(data)).getPageCount()).toBeGreaterThan(0);
    const content = (await pageText(data)).join(" ");
    expect(content).toContain("Beatriz Turno");
    expect(content).not.toContain("Zelia ENC");
    expect(mocks.authorize).toHaveBeenCalledWith({ ...actor, admin: true }, "report.analytics");
  });

  it("does not return a download for a daily sector present only in a different source month", async () => {
    december.input.employees[0].sector = "Somente dezembro";
    const response = await GET(request("&section=presence&date=2027-01-01&sector=Somente+dezembro", { kind: "operational" }));
    expect(response.status).toBe(400);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect((await response.json()).error).toMatchObject({
      code: "ESCALA_PERIOD_REPORT_SECTOR",
      message: expect.stringMatching(/^Selecione setores com dados no dia selecionado\. Onde corrigir: Relatórios do planejamento/),
    });
  });

  it("uses the same cycle filters as the preview, accepting the last valid day and rejecting a sector outside the cut", async () => {
    const origin = january.input.employees[1];
    january.input.employees.push(
      { ...origin, id: "boundary", registration: "0010", sector: "Limite", name: "Pessoa da borda", activeFrom: "2027-01-20" },
      { ...origin, id: "outside", registration: "0011", sector: "Fora", name: "Pessoa fora", activeFrom: "2027-01-21" },
    );
    january.input.assignments.push({ employeeId: "boundary", date: "2027-01-20", kind: "OFF" });
    const response = await GET(request("&section=calendar&sector=Limite", { kind: "operational" }));
    expect(response.status, response.ok ? "" : await response.clone().text()).toBe(200);
    const content = (await pageText(new Uint8Array(await response.arrayBuffer()))).join(" ");
    expect(content).toContain("Pessoa da borda");
    expect(content).not.toContain("Pessoa fora");
    const rejected = await GET(request("&section=calendar&sector=Fora", { kind: "operational" }));
    expect(rejected.status).toBe(400);
    expect((await rejected.json()).error.code).toBe("ESCALA_PERIOD_REPORT_SECTOR");
    expect(rejected.headers.get("content-disposition")).toBeNull();
  });

  it.each(["&extra=1", "&revision=8", "&section=calendar", "&date=2027-01-01", "&encOnly=1"])(
    "rejects unknown or incompatible selectors before loading either revision (%s)",
    async query => {
      const response = await GET(request(query));
      expect(response.status).toBe(400);
      expect(mocks.get).not.toHaveBeenCalled();
    },
  );

  it("rejects a daily section without its date or an incompatible ENC request", async () => {
    for (const query of ["&section=presence", "&section=presence&date=2027-01-01&encOnly=true"]) {
      expect((await GET(request(query, { kind: "operational" }))).status).toBe(400);
    }
    expect((await GET(request("&encOnly=true", { format: "xlsx" }))).status).toBe(400);
    expect(mocks.get).not.toHaveBeenCalled();
  });

  it("preserves the unauthorized workspace boundary before rendering", async () => {
    mocks.get.mockImplementation(async (_actor: unknown, id: string) => {
      if (id === december.id) throw new EscalaError(404, "ESCALA_NOT_FOUND", "Escala não encontrada.");
      return january;
    });
    const response = await GET(request());
    expect(response.status).toBe(404);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it("prevents emission for a mismatched branch, a stale revision or an unsynchronized draft", async () => {
    january.input.branchCode = "08";
    expect((await GET(request())).ok).toBe(false);
    january.input.branchCode = "07";
    january.revision = 9;
    const stale = await GET(request());
    expect(stale.status).toBe(409);
    expect((await stale.json()).error.code).toBe("ESCALA_PERIOD_STALE_REVISION");
    january.revision = 8;
    january.workforce = { needsSync: true };
    const sync = await GET(request());
    expect(sync.status).toBe(409);
    expect((await sync.json()).error.code).toBe("ESCALA_WORKFORCE_SYNC_REQUIRED");
    expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it("discards rendered bytes if either source revision changes in the meantime", async () => {
    mocks.get
      .mockResolvedValueOnce(january)
      .mockResolvedValueOnce(december)
      .mockResolvedValueOnce({ ...january, revision: 9 })
      .mockResolvedValueOnce(december);
    const response = await GET(request("&mode=rest"));
    expect(response.status, await response.clone().text()).toBe(409);
    expect((await response.json()).error.code).toBe("ESCALA_PERIOD_STALE_REVISION");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
  });

  it.each([
    { kind: "schedule", format: "pdf", change: "edit" },
    { kind: "schedule", format: "xlsx", change: "remove" },
    { kind: "operational", format: "pdf", change: "add" },
  ])("discards $kind $format if a holiday entry changes ($change) without a new planning revision", async ({ kind, format, change }) => {
    const previous = { workspaceId: december.id, date: "2026-12-25", employeeId: "2026-12-a", workedMinutes: 240, category: "ENC" };
    mocks.holidayHours
      .mockResolvedValueOnce(change === "add" ? [] : [previous])
      .mockResolvedValueOnce(change === "remove" ? [] : [{ ...previous, workedMinutes: 360 }]);
    const response = await GET(request(kind === "operational" ? "&section=calendar" : "&mode=rest", { kind, format }));
    expect(response.status).toBe(409);
    expect((await response.json()).error.code).toBe("ESCALA_PERIOD_HOLIDAY_WORK_CHANGED");
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.holidayHours).toHaveBeenCalledTimes(2);
    expect(mocks.get).toHaveBeenCalledTimes(4);
  });

  it("returns a real downloadable PDF if only the order of the holiday entries changes", async () => {
    const rows = [
      { workspaceId: december.id, date: "2026-12-25", employeeId: "2026-12-a", workedMinutes: 240, category: "ENC" },
      { workspaceId: december.id, date: "2026-12-25", employeeId: "2026-12-b", workedMinutes: null, category: "EMPLOYEE" },
    ];
    mocks.holidayHours.mockResolvedValueOnce(rows).mockResolvedValueOnce([...rows].reverse());
    const response = await GET(request("&mode=rest"));
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(new TextDecoder().decode((await response.arrayBuffer()).slice(0, 5))).toBe("%PDF-");
    expect(mocks.holidayHours).toHaveBeenCalledTimes(2);
  });

  it.each(["&section=presence&date=2027-01-01", "&section=coverage"])("does not load unused holiday work for operational PDF %s", async query => {
    const response = await GET(request(query, { kind: "operational" }));
    expect(response.status, response.ok ? "" : await response.clone().text()).toBe(200);
    expect((await PDFDocument.load(await response.arrayBuffer())).getPageCount()).toBeGreaterThan(0);
    expect(mocks.holidayHours).not.toHaveBeenCalled();
    expect(mocks.get).toHaveBeenCalledTimes(4);
  });

  it.each([
    { kind: "schedule", query: "&encOnly=true" },
    { kind: "operational", query: "&section=calendar&sector=Padaria" },
  ])("does not reject a real $kind PDF if the edit affects only excluded holiday entries", async ({ kind, query }) => {
    const shown = { workspaceId: december.id, date: "2026-12-25", employeeId: "2026-12-a", workedMinutes: 240, category: "ENC" };
    const hidden =
      kind === "operational" ? { ...shown, employeeId: "2026-12-z" } : { ...shown, employeeId: "2026-12-b", workedMinutes: null, category: "EMPLOYEE" };
    mocks.holidayHours.mockResolvedValueOnce([shown, hidden]).mockResolvedValueOnce([shown]);
    const response = await GET(request(query, { kind }));
    expect(response.status, response.ok ? "" : await response.clone().text()).toBe(200);
    const content = (await pageText(new Uint8Array(await response.arrayBuffer()))).join(" ");
    expect(content).toContain("Trabalho em feriado fechado");
    expect(mocks.holidayHours).toHaveBeenCalledTimes(2);
    expect(mocks.get).toHaveBeenCalledTimes(4);
  });

  it("discards rendered bytes if export authorization is revoked before delivery", async () => {
    mocks.authorize
      .mockResolvedValueOnce(undefined)
      .mockResolvedValueOnce(undefined)
      .mockRejectedValue(new EscalaError(403, "ESCALA_ACCESS_DENIED", "Acesso negado."));
    const response = await GET(request("&mode=rest"));
    expect(response.status, await response.clone().text()).toBe(403);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.capacity).toHaveBeenCalledTimes(1);
  });

  it("exposes only GET for file generation", () => {
    expect(POST().status).toBe(405);
    expect(HEAD().headers.get("allow")).toBe("GET");
  });
});

describe("period report unexpected failures", () => {
  it("records only the error class and code, never the message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.get.mockRejectedValue(Object.assign(new TypeError("Maria Souza 0007"), { code: "P2024" }));
    try {
      const response = await GET(request("&mode=rest"));
      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ event: "escalas_period_report_failure", name: "TypeError", code: "P2024" }));
    } finally {
      log.mockRestore();
    }
  });
});
