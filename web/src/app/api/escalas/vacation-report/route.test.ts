import { beforeEach, describe, expect, it, vi } from "vitest";
import { newEmployee, newInput } from "@/components/escalas/workspace/workspace-model";
import { dateRange, dayOfWeek } from "@/lib/escalas/dates";
import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import { buildVacationAdvice } from "@/lib/escalas/reports/vacation-advice";
import { pdfJsServerDocumentOptions } from "@/lib/pdf/pdfjs-server";
import { dbFake } from "@/test/db-fake";
import { GET } from "./route";

const mocks = vi.hoisted(() => ({
  access: vi.fn(),
  get: vi.fn(),
  limit: vi.fn(),
  capacity: vi.fn(),
}));
vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));
vi.mock("@/lib/escalas/access/access.server", () => ({ requireEscalaAccess: mocks.access }));
vi.mock("@/lib/escalas/workspace/service", () => ({ getEscala: mocks.get }));
vi.mock("@/lib/api/security", async original => ({ ...(await original<typeof import("@/lib/api/security")>()), enforcePersistentRateLimit: mocks.limit }));
vi.mock("@/lib/system/resource-capacity", async original => ({
  ...(await original<typeof import("@/lib/system/resource-capacity")>()),
  assertResourceCapacity: mocks.capacity,
}));

const database = {
  policy: dbFake.models.EscalaModuleAccessPolicy.first,
  user: dbFake.models.User.first,
  grants: dbFake.models.EscalaBranchAccess.all,
};

const employee = (id: string, registration: string, name: string, sector: string, role = "Atendente") => ({
  ...newEmployee(42),
  id,
  registration,
  name,
  sector,
  role,
  activeFrom: "2027-01-01",
});
const request = (query = "id=synthetic&revision=12") => new Request(`http://localhost/api/escalas/vacation-report?${query}`);

function fixture(): EscalaWorkspace {
  const input: EscalaInput = {
    ...newInput("06", "Filial sintética", "2027-02", 42),
    startDate: "2027-01-21",
    endDate: "2027-02-20",
    periodMode: "PAYROLL_21_20",
    visibleMonth: undefined,
    needsRegeneration: true,
  };
  input.employees = [
    employee("z", "0020", "Zilda Sintética", "Caixa", "Auxiliar"),
    employee("a", "0007", "Ágata Sintética", "Caixa", "Supervisora"),
    employee("b", "0030", "Bianca Sintética", "Depósito"),
    employee("hidden", "0040", "Omitida Sintética", "Caixa"),
    employee("administrative", "0050", "Administrativo Sintético", "Afastados"),
  ];
  input.assignments = dateRange(input.startDate, input.endDate).map(date => ({
    date,
    employeeId: "a",
    kind: ["2027-01-24", "2027-02-06"].includes(date) ? "OFF" : "DUTY",
  }));
  return {
    id: "synthetic",
    revision: 12,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: false,
    updatedAt: "2027-01-21",
    validation: { valid: false, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null },
    workforce: { needsSync: false, openEndedAbsenceEmployeeIds: ["hidden"] },
  };
}

beforeEach(() => {
  vi.resetAllMocks();
  mocks.access.mockResolvedValue({ ok: true, actor: { tenantId: "tenant-a", userId: "user-a", admin: true } });
  database.policy.mockResolvedValue({ mode: "ADMIN_ONLY" });
  database.user.mockResolvedValue({ id: "user-a", tenantId: "tenant-a", status: "ACTIVE", role: "ADMIN", securityVersion: 0 });
  mocks.get.mockResolvedValue(fixture());
  mocks.limit.mockResolvedValue(null);
});

async function extractPdfPages(response: Response) {
  const pdfjs = await import("pdfjs-dist/legacy/build/pdf.mjs");
  const task = pdfjs.getDocument(pdfJsServerDocumentOptions(new Uint8Array(await response.arrayBuffer())));
  const document = await task.promise;
  try {
    return await Promise.all(
      Array.from({ length: document.numPages }, async (_, index) => {
        const content = await (await document.getPage(index + 1)).getTextContent();
        return content.items
          .filter(item => "str" in item)
          .map(item => item.str)
          .join(" ")
          .replace(/\s+/g, " ");
      }),
    );
  } finally {
    await task.destroy();
  }
}

async function extractPdfText(response: Response) {
  return (await extractPdfPages(response)).join(" ");
}

describe("vacation advisory PDF", () => {
  it("prints the saved period and vacation advice with each sector on its own page", async () => {
    const workspace: EscalaWorkspace = await mocks.get();
    const original = structuredClone(workspace);
    const response = await GET(request());
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toBe("application/pdf");
    expect(response.headers.get("cache-control")).toBe("private, no-store");
    expect(response.headers.get("content-disposition")).toBe('attachment; filename="ferias-equipe-filial-06-r12.pdf"');
    expect(mocks.get).toHaveBeenCalledWith(expect.objectContaining({ tenantId: "tenant-a" }), "synthetic");
    const pages = await extractPdfPages(response);
    expect(pages).toHaveLength(2);
    expect(pages[0]).toMatch(/Caixa.*0007 - Ágata Sintética.*0020 - Zilda Sintética.*1 \/ 2/);
    expect(pages[0]).not.toMatch(/Depósito|Bianca Sintética/);
    expect(pages[1]).toMatch(/Depósito.*0030 - Bianca Sintética.*2 \/ 2/);
    expect(pages[1]).not.toMatch(/Caixa|Ágata Sintética|Zilda Sintética/);
    const text = pages.join(" ");
    expect(text).toContain("21/01/2027 a 20/02/2027");
    expect(text).not.toMatch(/dias de férias|término|ultrapassarem/);
    expect(text).toContain("Rascunho salvo");
    expect(text).toContain("Consulta orientativa");
    expect(text).toContain("no sábado, no domingo nem nos dois dias");
    expect(text).toContain("Não avalia a cobertura da equipe nem aprova férias.");
    expect(text).toMatch(/1 Com data sugerida 2 Sem sugestão, a conferir 0 Só datas a evitar/);
    const names = ["Caixa", "0007 - Ágata Sintética", "0020 - Zilda Sintética", "Depósito", "0030 - Bianca Sintética"];
    const positions = names.map(name => text.indexOf(name));
    expect(positions.every(position => position >= 0)).toBe(true);
    expect(positions).toEqual([...positions].sort((a, b) => a - b));
    expect(text).not.toMatch(/Omitida Sintética|Administrativo Sintético/);
    const selectedPerson = workspace.input.employees.find(person => person.id === "a");
    expect(selectedPerson).toBeDefined();
    if (!selectedPerson) throw new Error("Pessoa sintética ausente");
    const expectedDates = buildVacationAdvice(workspace.input, selectedPerson)
      .filter(day => day.status === "suggested")
      .map(day => `${day.date.slice(8)}/${day.date.slice(5, 7)}`);
    expect(expectedDates).toEqual(expect.arrayContaining(["21/01", "01/02"]));
    expect(expectedDates).not.toEqual(expect.arrayContaining(["22/01"]));
    const weekdays = ["seg", "ter", "qua", "qui", "sex", "sáb", "dom"];
    const expectedLabeledDates = buildVacationAdvice(workspace.input, selectedPerson)
      .filter(day => day.status === "suggested")
      .map(day => `${day.date.slice(8)}/${day.date.slice(5, 7)} (${weekdays[dayOfWeek(day.date)]})`);
    const suggestedRow = text.slice(positions[1] + names[1].length, positions[2]);
    expect(suggestedRow).toContain("Supervisora Início sugerido");
    expect(suggestedRow).toContain(expectedLabeledDates.join(", "));
    expect(suggestedRow).not.toContain("30/01 (sáb)");
    expect(suggestedRow).not.toContain("31/01 (dom)");
    expect(suggestedRow).toContain("29/01 (sex)");
    expect(suggestedRow).toMatch(/Evite iniciar em \d+ datas: folga, início no sábado, início no domingo\./);
    expect(text.slice(positions[2] + names[2].length, positions[3])).toMatch(/A conferir \d+ datas a conferir: faltam marcações ou confirmação do vínculo\./);
    expect(text).toContain("faltam marcações ou confirmação do vínculo");
    expect(workspace).toEqual(original);
  });

  it.each([
    ["06", 200],
    ["10", 403],
  ])("checks the PDF grant for branch %s", async (branchCode, status) => {
    mocks.access.mockResolvedValue({ ok: true, actor: { tenantId: "tenant-a", userId: "user-a", admin: false } });
    database.policy.mockResolvedValue({ mode: "SCOPED" });
    database.user.mockResolvedValue({ id: "user-a", tenantId: "tenant-a", status: "ACTIVE", role: "OPERATOR", securityVersion: 0 });
    database.grants.mockResolvedValue([{ tenantId: "tenant-a", userId: "user-a", branchCode, role: "VIEWER" }]);
    const response = await GET(request());
    expect(response.status).toBe(status);
    if (status === 200) expect(await extractPdfText(response)).toContain("Ágata Sintética");
    else expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it.each([
    ["id=synthetic&revision=11", 409],
    ["id=synthetic&id=other&revision=12", 400],
    ["id=synthetic&revision=12&days=0", 400],
    ["id=synthetic&revision=12&days=366", 400],
    ["id=synthetic&revision=12&days=10&days=20", 400],
    ["id=synthetic&revision=12&days=10&month=2027-02", 400],
  ])("rejects an invalid revision or query without rendering (%s)", async (query, status) => {
    const response = await GET(request(query));
    expect(response.status).toBe(status);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it("requires the saved team to be synchronized before rendering a draft", async () => {
    const workspace = fixture();
    workspace.workforce = { needsSync: true };
    mocks.get.mockResolvedValue(workspace);
    const response = await GET(request());
    expect(response.status).toBe(409);
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_WORKFORCE_SYNC_REQUIRED" } });
    expect(mocks.capacity).not.toHaveBeenCalled();
  });

  it("repeats a long sector's heading and starts the following sector on a fresh page", async () => {
    const workspace = fixture();
    workspace.input.employees = Array.from({ length: 45 }, (_, index) => {
      const serial = String(index + 1).padStart(2, "0");
      return employee(`a${serial}`, serial, `Pessoa ${serial} Sintética`, "Caixa");
    });
    workspace.input.employees.push(employee("b", "0030", "Bianca Sintética", "Depósito"));
    workspace.input.assignments = [];
    mocks.get.mockResolvedValue(workspace);
    const response = await GET(request());
    expect(response.status).toBe(200);
    const pages = await extractPdfPages(response);
    expect(pages.length).toBeGreaterThan(2);
    const cashPages = pages.slice(0, -1);
    expect(cashPages[0]).toContain("Pessoa 01 Sintética");
    expect(cashPages.at(-1)).toContain("Pessoa 45 Sintética");
    for (const page of cashPages.slice(1)) expect(page).toContain("Caixa (continuação)");
    expect(cashPages.join(" ")).not.toMatch(/Depósito|Bianca Sintética/);
    expect(pages.at(-1)).toMatch(/Depósito.*Bianca Sintética/);
    expect(pages.at(-1)).not.toMatch(/Caixa|Pessoa \d+ Sintética/);
  });

  it("gives the same start dates when an older client still sends a duration", async () => {
    const workspace = fixture();
    workspace.input.employees[1].activeUntil = "2027-02-20";
    mocks.get.mockResolvedValue(workspace);
    const normal = await GET(request());
    const legacy = await GET(request("id=synthetic&revision=12&days=365"));
    expect(normal.status).toBe(200);
    expect(legacy.status).toBe(200);
    const text = await extractPdfText(normal);
    expect(text).toMatch(/Ágata Sintética Supervisora Início sugerido 21\/01 \(qui\)/);
    expect(await extractPdfText(legacy)).toBe(text);
  });

  it("returns a readable error when the font cannot represent a registered character", async () => {
    const workspace = fixture();
    workspace.input.employees[0].name = "Pessoa sintética 😉";
    mocks.get.mockResolvedValue(workspace);
    const response = await GET(request());
    expect(response.status).toBe(422);
    expect(response.headers.get("content-disposition")).toBeNull();
    expect(await response.json()).toMatchObject({ error: { code: "ESCALA_VACATION_FONT_UNSUPPORTED", message: expect.not.stringContaining("😉") } });
  });
});

describe("vacation report unexpected failures", () => {
  it("records only the error class and code, never the message", async () => {
    const log = vi.spyOn(console, "error").mockImplementation(() => undefined);
    mocks.get.mockRejectedValue(Object.assign(new TypeError("Maria Souza 0007"), { kind: "sql_query", sqlState: "57014" }));
    try {
      const response = await GET(request());
      expect(response.status).toBe(500);
      expect(log).toHaveBeenCalledExactlyOnceWith(JSON.stringify({ event: "escalas_vacation_report_failure", name: "TypeError", code: "57014" }));
    } finally {
      log.mockRestore();
    }
  });
});
