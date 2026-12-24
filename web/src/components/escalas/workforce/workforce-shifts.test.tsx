import { isValidElement, type ReactElement, type ReactNode } from "react";
import { QueryClient } from "@tanstack/react-query";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { EscalaWorkforcePanel } from "./workforce-panel";
import { type BaseTeam, WorkforceRecord } from "./workforce-record";
import { changeWorkforce, readWorkforce, type WorkforceMutation, type WorkforceSnapshot } from "./workforce-panel-client";
import { renderWithQueries } from "../access-test-support";
import { WorkforceShifts } from "./workforce-shifts";

// Busca, paginação, conferência e cadastro são exercitados em e2e/escalas-grade-base.spec.ts.
const state = vi.hoisted(() => ({ scope: null as EscalaClientAccess | null }));
vi.mock("../access-context", async original => ({
  ...(await original<typeof import("../access-context")>()),
  useEscalaClientAccess: () => state.scope,
}));

const admin: EscalaClientAccess = { channel: "ACCOUNT", administrator: true, allBranches: true, roleLabel: "Administrador", branches: [] };
const operator: EscalaClientAccess = {
  channel: "USERNAME",
  administrator: false,
  allBranches: false,
  roleLabel: "Operador",
  branches: [{ code: "07", label: "Hiper", capabilities: ["employee.manage", "shift.manage"] }],
};
const snapshot: WorkforceSnapshot = {
  revision: 9,
  absences: [],
  catalogs: [
    {
      branchCode: "07",
      shifts: [
        {
          id: "interno-horario-123",
          name: "importado",
          segments: [
            { start: 480, end: 720, kind: "WORK" },
            { start: 720, end: 840, kind: "BREAK" },
            { start: 840, end: 1104, kind: "WORK" },
          ],
        },
      ],
    },
  ],
  people: [
    { branchCode: "07", employee: { registration: "042", name: "Pessoa A", sector: "Caixa", role: "Operador", shiftIds: [], scheduleMode: "MISSING" } },
    { branchCode: "07", employee: { registration: "043", name: "Pessoa B", sector: "Caixa", role: "Gestor", shiftIds: [], scheduleMode: "UNTIMED" } },
    { branchCode: "07", employee: { registration: "044", name: "Pessoa C", sector: "Afastados", role: "Operador" } },
  ],
};
const mutate = vi.fn(async () => true);
const render = (canEdit = true, person = snapshot.people[0], registeredClock?: WorkforceMutation["catalogEntry"]) =>
  renderWithQueries(
    <WorkforceShifts
      branchCode="07"
      canEdit={canEdit}
      disabled={false}
      person={person}
      shifts={snapshot.catalogs[0].shifts ?? []}
      absences={[]}
      mutate={mutate}
      registeredClock={registeredClock}
    />,
  );
const signal = new AbortController().signal;
type PanelProps = { canChangeShift?: boolean; canAddBranchShifts?: boolean };
function panelProps(props: Parameters<typeof EscalaWorkforcePanel>[0]) {
  const element: ReactNode = EscalaWorkforcePanel(props);
  if (!isValidElement<PanelProps>(element)) throw Error("Painel ausente.");
  return (element as ReactElement<PanelProps>).props;
}
beforeEach(() => {
  state.scope = null;
  mutate.mockClear();
});
afterEach(() => vi.unstubAllGlobals());

describe("horário padrão da base global", () => {
  it("autoriza edição a administrador ou a operador com os dois privilégios na filial selecionada", () => {
    function mayEdit(access: EscalaClientAccess, branchCode: string) {
      state.scope = access;
      return panelProps({ branchCode }).canChangeShift;
    }
    expect(mayEdit(admin, "08")).toBe(true);
    expect(mayEdit(operator, "07")).toBe(true);
    expect(mayEdit(operator, "08")).toBe(false);
    expect(mayEdit({ ...operator, branches: [{ ...operator.branches[0], capabilities: ["employee.manage"] }] }, "07")).toBe(false);
  });

  it("só permite disponibilizar definições administrativas com a opção habilitada", () => {
    state.scope = operator;
    expect(panelProps({ branchCode: "07", canAddBranchShifts: true }).canAddBranchShifts).toBe(false);
    state.scope = admin;
    expect(panelProps({ branchCode: "07", canAddBranchShifts: true }).canAddBranchShifts).toBe(true);
    expect(panelProps({ branchCode: "07" }).canAddBranchShifts).toBe(false);
  });

  it("não oferece atribuição para quem não tem controle, está no setor Afastados ou pode só consultar", () => {
    const untimed = render(true, snapshot.people[1]);
    expect(untimed).toContain("Colaborador sem controle de horário");
    expect(untimed).not.toContain("Buscar no catálogo global");
    const outside = render(true, snapshot.people[2]);
    expect(outside).toContain("Colaborador fora do planejamento");
    expect(outside).not.toContain("Buscar no catálogo global");
    expect(render(false)).not.toContain("Buscar no catálogo global");
    expect(render()).toContain("Nenhum horário definido");
    expect(render()).toContain("Sincronize os rascunhos");
    expect(mutate).not.toHaveBeenCalled();
  });

  it("explica fora do seletor por que um horário ampliaria a jornada reduzida importada", () => {
    const person = {
      ...snapshot.people[0],
      employee: {
        ...snapshot.people[0].employee,
        weeklyHours: 42 as const,
        sourceSchedule: { report: "FPRE136" as const, code: "004", description: "Jornada reduzida", weekday: "07:00-11:00", saturday: "" },
      },
    };
    const clock: NonNullable<WorkforceMutation["catalogEntry"]> = {
      code: 1510,
      name: "Horário de 8h",
      markings: ["08:00", "12:00", "13:00", "17:00"],
    };
    const html = render(true, person, clock);
    expect(html).toContain("O novo horário precisa manter a duração da jornada reduzida já cadastrada.");
    expect(html).toContain("Ver horários incompatíveis (1)");
    expect(html).not.toContain('type="radio"');
    expect(mutate).not.toHaveBeenCalled();
  });

  it("reúne os dados e os horários na ficha da pessoa selecionada", () => {
    state.scope = operator;
    const selected = {
      ...snapshot.people[0],
      employee: {
        ...snapshot.people[0].employee,
        scheduleMode: "TIMED" as const,
        shiftIds: ["interno-horario-123"],
        fixedImportedShiftId: "interno-horario-123",
        sourceSchedule: {
          report: "FPRE136" as const,
          code: "010",
          description: "RH",
          weekday: "07:30-12:00 / 14:00-17:30",
          saturday: "00:00-00:00 / 00:00-00:00",
        },
      },
    };
    const base: BaseTeam = {
      snapshot: { ...snapshot, people: [selected] },
      loading: false,
      busy: false,
      error: "",
      notice: "",
      setNotice: vi.fn(),
      registeredClock: undefined,
      refresh: vi.fn(),
      mutate,
      disabled: false,
      branchCode: "07",
      canChangeShift: true,
      canAddShifts: false,
      canEditSex: false,
    };
    const record = (section: "record" | "clock") => {
      return renderWithQueries(<WorkforceRecord base={base} registration={selected.employee.registration} section={section} />);
    };
    expect(record("record")).toMatch(/Ficha de Pessoa A.*Salvar dados do colaborador/);
    const html = record("clock");
    expect(html).toContain("Horários do colaborador");
    expect(html).toContain("Referência do RH (FPRE136)");
    expect(html).toContain("07:30-12:00 / 14:00-17:30");
    expect(html).toContain("Sábado · Sem expediente");
    expect(html).toContain("Horário padrão do colaborador");
    expect(html).toContain("08:00–12:00 / 14:00–18:24");
    expect(html).toContain("Confira a proposta do mês em Montar escala.");
    expect(html).toContain("Alterar horário padrão");
    expect(html).not.toContain("Editar cadastro de Pessoa A");

    const client = new QueryClient();
    client.setQueryData(["escalas", "workforce", "07"], { ...snapshot, people: [selected] });
    const list = renderWithQueries(<EscalaWorkforcePanel branchCode="07" />, client);
    expect(list).toMatch(/Pessoa A.*08:00–12:00.*14:00–18:24.*Ativo/);
    for (const label of ["Editar", "Horário", "Afastar", "Demitir"]) expect(list).toContain(`aria-label="${label} Pessoa A"`);
    expect(list).toContain("Incluir pessoa");
  });

  it("decodifica horários da mesma filial e envia matrícula textual e revisão no comando", async () => {
    const fetch = vi
      .fn()
      .mockResolvedValueOnce(Response.json(snapshot))
      .mockResolvedValueOnce(Response.json({ revision: 10, changed: true }))
      .mockResolvedValueOnce(Response.json({ ...snapshot, catalogs: [{ ...snapshot.catalogs[0], branchCode: "08" }] }));
    vi.stubGlobal("fetch", fetch);
    await expect(readWorkforce("07", signal)).resolves.toEqual(snapshot);
    await expect(changeWorkforce("07", 9, { action: "SET_PERSON_SHIFT", registration: "042", shiftId: "interno-horario-123" }, signal)).resolves.toEqual({
      revision: 10,
      changed: true,
    });
    expect(JSON.parse(fetch.mock.calls[1][1].body)).toEqual({
      action: "SET_PERSON_SHIFT",
      branchCode: "07",
      expectedRevision: 9,
      registration: "042",
      shiftId: "interno-horario-123",
    });
    await expect(readWorkforce("07", signal)).rejects.toThrow("filial selecionada");
  });

  it("exibe a identidade do código canônico retornado quando o horário já existe", async () => {
    const catalogEntry = { code: 1510, name: "Horário existente", markings: ["08:00", "12:00", "14:00", "18:24"] as const };
    const unchanged = { revision: 9, changed: false, clockRegistration: "ALREADY_AVAILABLE", catalogEntry };
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(unchanged)));
    await expect(changeWorkforce("07", 9, { action: "CREATE_BRANCH_SHIFT", confirm: true, markings: catalogEntry.markings }, signal)).resolves.toEqual(
      unchanged,
    );
  });
});
