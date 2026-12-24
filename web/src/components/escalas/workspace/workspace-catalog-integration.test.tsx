import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "../access-context";
import { EscalasWorkspace } from "../escalas-workspace";
import { newEmployee, newInput } from "./workspace-model";

const mocked = vi.hoisted(() => ({ model: vi.fn() }));
vi.mock("./use-escalas-workspace", () => ({ useEscalasWorkspace: mocked.model }));

const branch: EscalaClientAccess = {
  channel: "USERNAME",
  administrator: false,
  allBranches: false,
  roleLabel: "Filial",
  branches: [
    {
      code: "07",
      label: "Centro",
      capabilities: ["workspace.read", "workspace.save", "employee.manage", "shift.manage", "export.schedule.pdf", "export.schedule.xlsx"],
    },
  ],
};
function plan(): EscalaWorkspace {
  const input = newInput("07", "Centro", "2026-12", 42);
  input.employees = [
    { ...newEmployee(42, input.shifts[0].id), id: "person", name: "Pessoa sintética", registration: "0007", sector: "Atendimento", role: "Operador" },
  ];
  return {
    id: "saved-plan",
    revision: 3,
    status: "DRAFT",
    input,
    canEdit: true,
    canPublish: true,
    updatedAt: "2026-11-14",
    validation: { valid: true, readyToPublish: true, issues: [], summaries: [], minimumCoverageMargin: null },
  };
}
function state(workspace: EscalaWorkspace | null = null, plans: EscalaWorkspace[] = workspace ? [workspace] : []) {
  return {
    workspace,
    input: workspace?.input ?? null,
    workspaces: plans,
    canCreate: true,
    canEdit: Boolean(workspace),
    validation: workspace?.validation ?? null,
    dirty: false,
    saveState: "saved",
    busy: "",
    notice: "",
    error: "",
    problem: null,
    localBackup: true,
    recovery: null,
    generated: null,
    conflict: null,
    outdated: false,
  };
}
const markup = (access: EscalaClientAccess | null) =>
  renderToStaticMarkup(
    <EscalaAccessProvider value={access}>
      <EscalasWorkspace />
    </EscalaAccessProvider>,
  );
const catalogCount = (html: string) => (html.match(/>Turnos e arquivos de integração<\/summary>/g) ?? []).length;

beforeEach(() => mocked.model.mockReturnValue(state()));
describe("workspace catalog entry", () => {
  it("keeps catalog and definition management out of the branch workspace while preserving assignment entry", () => {
    mocked.model.mockReturnValue(state(plan()));
    const html = markup(branch);
    expect(html).not.toContain(">Empresa</button>");
    expect(catalogCount(html)).toBe(0);
    expect(html).not.toContain("Criar ou alterar definições de turnos");
    expect(html).toContain("Pessoa sintética");
    expect(html).toMatch(/<button(?![^>]*disabled)[^>]*aria-label="Alterar horário de Pessoa sintética"/);
  });
  it("fails closed for missing context and an account that has only scoped grants", () => {
    mocked.model.mockReturnValue(state(plan()));
    expect(catalogCount(markup(null))).toBe(0);
    const scoped: EscalaClientAccess = {
      ...branch,
      channel: "ACCOUNT",
      branches: [{ ...branch.branches[0], capabilities: ["workspace.read", "settings.manage", "export.integration"] }],
    };
    const html = markup(scoped);
    expect(html).not.toContain(">Empresa</button>");
    expect(catalogCount(html)).toBe(0);
  });
});
