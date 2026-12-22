import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi, beforeEach } from "vitest";
import type { EscalaValidation, EscalaWorkspace } from "@/lib/escalas/types";
import { Rules } from "./configuration";
import { visibleDates } from "@/lib/escalas/dates";
import { DeletePlan } from "./delete-plan";
import { Employees, EmployeeEditor } from "./employees";
import { PersonSummary } from "./person-summary";
import { EmployeeClockChoices, employeeClockGroups } from "./employee-clock-choices";
import { Coverage, ImportEmployees } from "./coverage-import";
import { LaborPolicyFields } from "./labor-policy-fields";
import { EscalasStatus } from "./escalas-workspace";
import { Proposals, Publication, ValidationResults } from "./results";
import { CellEditor, Roster } from "./roster";
import { newEmployee, newInput } from "./workspace-model";
import type { EscalaClientAccess } from "@/lib/escalas/access-view";
import { EscalaAccessProvider } from "./access-context";
import { applyRosterChanges, canEditBranchRosterDay, rosterShiftOptions, swapRosterDays } from "./roster-model";
import { addDays } from "@/lib/escalas/dates";
import { assertEscalaOperationalInput } from "@/lib/escalas/operational-input-policy";

vi.mock("./lazy-details", () => import("./lazy-details-test-support"));

const administrator: EscalaClientAccess = {
  channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [],
};
const branchOperator: EscalaClientAccess = {
  channel: "USERNAME", roleLabel: "Operador", administrator: false, allBranches: false,
  branches: [{ code: "02", label: "Centro", capabilities: ["workspace.read", "employee.manage", "workspace.save", "schedule.apply"] }],
};
const publicationViewer: EscalaClientAccess = {
  channel: "USERNAME", roleLabel: "Consulta", administrator: false, allBranches: false,
  branches: [{ code: "02", label: "Centro", capabilities: ["workspace.read", "export.schedule.pdf", "export.schedule.xlsx"] }],
};


function sample() {
  const input = newInput("2", "Centro", "2026-10", 42);
  input.employees = [
    {
      ...newEmployee(42, "turno-inicial"),
      id: "z",
      registration: "02",
      name: "Zélia",
      sundayRestRule: "CLT_386",
      sector: "Reposição",
      role: "Repositor",
      activeFrom: "2020-01-01",
    },
    {
      ...newEmployee(42, "turno-inicial"),
      id: "a",
      registration: "01",
      name: "Ana",
      sundayRestRule: "CLT_386",
      sector: "Reposição",
      role: "Repositor",
      activeFrom: "2020-01-01",
    },
  ];
  input.assignments = [{ employeeId: "a", date: visibleDates(input)[0], kind: "OFF", locked: true }];
  const validation: EscalaValidation = {
    valid: true,
    readyToPublish: true,
    issues: [],
    summaries: [],
    minimumCoverageMargin: 1,
  };
  const workspace: EscalaWorkspace = {
    id: "plan",
    revision: 4,
    status: "DRAFT",
    input,
    validation,
    canEdit: true,
    canPublish: true,
    updatedAt: "2026-10-26T00:00:00Z",
  };
  return { input, validation, workspace };
}

describe("Escalas practical accessibility and publication states", () => {
  it("offers both exports without an unsupported PDF pagination setting", () => {
    const { workspace, validation } = sample();
    const html = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><Publication workspace={workspace} validation={validation} dirty={false} busy={false} onPublish={vi.fn()} /></EscalaAccessProvider>);
    expect(html).toContain("Conteúdo do PDF e XLSX");
    expect(html).toMatch(/<button[^>]+>Gerar PDF<\/button>/);
    expect(html).toMatch(/<button[^>]+>Gerar XLSX<\/button>/);
    expect(html).not.toContain("Separar setores por página");
  });

  it("does not ask for a second weekly journey in special rules", () => {
    const { input } = sample();
    const html = renderToStaticMarkup(<Rules input={input} disabled={false} onChange={vi.fn()} />);
    expect(html).not.toContain("Carga padrão para novos colaboradores");
    expect(html).toContain("Premissas da simulação");
  });

  it("blocks stale exports with a direct regeneration action instead of exporting a previous 44h result", () => {
    const { workspace, validation } = sample();
    const html = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><Publication workspace={workspace} validation={validation} dirty={false} busy={false} outdated onPublish={vi.fn()} onRegenerate={vi.fn()} /></EscalaAccessProvider>);
    expect(html).toContain("A grade está desatualizada");
    expect(html).toContain("Ir para montar escala");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Gerar PDF/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Gerar XLSX/);
    expect(html).not.toContain("/api/escalas/export?");
  });
  it("keeps coverage shortages out of the grade and available in the dedicated review", () => {
    const { input, validation } = sample();
    const date = visibleDates(input)[0];
    input.demands = [{ id: "minimum", date, sector: "Reposição", start: 480, end: 600, minimum: 2 }];
    const roster = renderToStaticMarkup(<EscalaAccessProvider value={administrator}>
      <Roster input={input} validation={validation} disabled={false} canUnlock onChange={vi.fn()} mode="rest" />
    </EscalaAccessProvider>);
    expect(roster).not.toMatch(/Cobertura a conferir|abaixo da cobertura|escala-cobertura-/i);

    const review = renderToStaticMarkup(<EscalaAccessProvider value={administrator}>
      <ValidationResults section="coverage" input={input} validation={validation} />
    </EscalaAccessProvider>);
    expect(review).toContain("Desfalques (1)");
    expect(review).toContain("Reposição");
  });

  it("includes untimed managers in the day-off rotation and renders DUTY without inventing credited hours", () => {
    const { input, validation } = sample();
    input.employees = [{ ...input.employees[0], scheduleMode: "UNTIMED", shiftIds: [], planningEnabled: true }];
    const employee = input.employees[0];
    input.assignments = [{ employeeId: employee.id, date: visibleDates(input)[0], kind: "DUTY" }];
    validation.summaries = [{ employeeId: employee.id, workedMinutes: 0, workDays: 5, offDays: 2, maxStreak: 5, sundaysWorked: 1 }];
    const html = renderToStaticMarkup(<Roster input={input} validation={validation} disabled={false}
      canUnlock onChange={vi.fn()} />);
    expect(html).toContain("Sem horário fixo: participa das folgas");
    expect(html).toContain("Folgas planejadas · sem horário fixo");
    expect(html).toContain("5 dias trabalhados · 2 folgas");
    expect(html).not.toContain("42h por semana");
    expect(html).not.toContain("Turno não encontrado");
    const result = renderToStaticMarkup(<ValidationResults section="information" input={input} validation={validation} />);
    expect(result).toContain("Sem horário fixo");
    expect(result).not.toContain('class="p-2 tabular-nums">00:00');
  });

  it("distinguishes missing clock information from confirmed untimed status without crediting fictitious hours", () => {
    const { input, validation } = sample();
    input.employees = [{ ...input.employees[0], scheduleMode: "MISSING", shiftIds: [] }];
    input.assignments = [{ employeeId: input.employees[0].id, date: visibleDates(input)[0], kind: "DUTY" }];
    const html = renderToStaticMarkup(<Roster input={input} validation={validation} disabled={false} canUnlock onChange={vi.fn()} />);
    expect(html).toContain("Folgas planejadas · sem horário fixo");
    expect(html).toContain("presença diária planejada sem horário informado");
    expect(html).not.toContain("42h por semana");
    const editor = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><CellEditor employee={input.employees[0]} date={visibleDates(input)[0]} input={input} canUnlock onApply={vi.fn()} onCancel={vi.fn()} /></EscalaAccessProvider>);
    expect(editor).toContain("não entra na contagem por hora");
    expect(editor).not.toContain("Horário de trabalho neste dia");
  });

  it("identifies the exact planning and warns about irreversible deletion without deleting during rendering", () => {
    const { workspace } = sample();
    const onDelete = vi.fn();
    const html = renderToStaticMarkup(<DeletePlan workspace={workspace} dirty busy={false} onDelete={onDelete} />);
    expect(html).toContain("Filial 02 · Centro");
    expect(html).toContain("01/10/2026 a 31/10/2026");
    expect(html).toContain("revisão 4");
    expect(html).toContain("Não pode ser desfeita");
    expect(html).toContain("publicações anteriores de um rascunho reaberto");
    expect(html).toContain("alterações locais ainda não salvas");
    expect(html).toContain("Manter planejamento");
    expect(onDelete).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(<DeletePlan workspace={{ ...workspace, status: "PUBLISHED" }} dirty={false} busy={false} onDelete={onDelete} />))
      .toContain("Excluir esta escala publicada?");
    expect(renderToStaticMarkup(<DeletePlan workspace={{ ...workspace, canEdit: false }} dirty={false} busy={false} onDelete={onDelete} />)).toBe("");
  });

  it("offers presence to untimed people and uses the configured work clock for ordinary days", () => {
    const { input } = sample();
    const renderEditor = (untimed: boolean) => renderToStaticMarkup(<EscalaAccessProvider value={administrator}><CellEditor
      employee={{ ...input.employees[0], ...(untimed ? { scheduleMode: "UNTIMED" as const, shiftIds: [] } : {}) }}
      date={input.startDate} input={input} canUnlock onApply={vi.fn()} onCancel={vi.fn()} onEditSchedule={vi.fn()} /></EscalaAccessProvider>);
    const untimed = renderEditor(true);
    expect(untimed).toContain("Marcar presença");
    expect(untimed).toContain("Marcar folga");
    expect(untimed).not.toContain("Alterar horário a partir deste dia");
    expect(untimed).not.toContain("Horário de trabalho neste dia");
    const timed = renderEditor(false);
    expect(timed).not.toContain("Marcar presença");
    expect(timed).toContain("Marcar folga");
    expect(timed).toContain("Marcar trabalho");
    expect(timed).toContain("Alterar horário a partir deste dia");
    expect(timed).toContain("Horário neste dia");
    expect(timed).not.toContain("Horário de trabalho neste dia");
  });

  it("exposes daily shift selection only under the mixed 8h/9h rule", () => {
    const { input } = sample();
    const person = input.employees[0];
    const alternate = { ...input.shifts[0], id: "alternate", segments: input.shifts[0].segments.map(segment => ({ ...segment, start: segment.start + 10, end: segment.end + 10 })) };
    input.shifts = [...input.shifts, alternate];
    person.shiftIds.push(alternate.id);
    const markup = () => renderToStaticMarkup(<EscalaAccessProvider value={administrator}>
      <CellEditor employee={person} date={input.startDate} input={input} canUnlock onApply={vi.fn()} onCancel={vi.fn()} />
    </EscalaAccessProvider>);
    expect(markup()).not.toContain("<select");
    input.mixed42Sectors = [person.sector];
    expect(markup()).toContain("Horário de trabalho neste dia (jornada 8h/9h)");
    expect(markup()).toContain("<select");
  });

  it("makes schedule editing accessible from a readied roster even when only generating rests", () => {
    const { input, validation } = sample();
    input.generationMode = "REST_ONLY";
    const onSwap = vi.fn();
    const html = renderToStaticMarkup(<EscalaAccessProvider value={administrator}>
      <Roster input={input} validation={validation} disabled={false} canUnlock mode="rest" onChange={vi.fn()} onSwap={onSwap} />
    </EscalaAccessProvider>);
    expect(html).toContain('aria-label="Alterar horário de Ana"');
    expect(html).toContain('aria-label="Alterar horário de Zélia"');
    expect(onSwap).not.toHaveBeenCalled();
  });

  it("groups aliases in authorized shift choices by actual clock and hides internal labels", () => {
    const { input } = sample();
    const shift = { ...input.shifts[0], id: "imp-internal", name: "Horário ID interno" };
    const alias = { ...shift, id: "prep-internal", name: "Proposta ID interno" };
    const shifts = [shift, alias];
    expect(employeeClockGroups(shifts).map(group => group.clocks.map(item => item.id))).toEqual([[shift.id, alias.id]]);
    const html = renderToStaticMarkup(<EmployeeClockChoices shifts={shifts} ids={[alias.id]} onChange={vi.fn()} />);
    expect(html.match(/type="checkbox"/g)).toHaveLength(1);
    expect(html).toContain('checked=""');
    expect(html).toContain("(intervalo)");
    expect(html).not.toContain("interno");
  });

  it("makes timed shifts optional for untimed employee registration and preserves optional admission", () => {
    const { input } = sample();
    const employee = { ...input.employees[0], activeFrom: "", scheduleMode: "UNTIMED" as const, shiftIds: [] };
    const html = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><EmployeeEditor employee={employee} input={input} onSave={vi.fn()} onCancel={vi.fn()} /></EscalaAccessProvider>);
    expect(html).toContain("Sem horário fixo");
    expect(html).toContain("Incluído no rodízio 5×2");
    expect(html).toContain('value="DUTY"');
    expect(html).not.toContain("Turnos autorizados");
    expect(html).toContain("Data real de admissão (opcional)");
    expect(html).not.toMatch(/<input[^>]*required[^>]*type="date"/);
  });

  it("offers administrative file replacement and optional bulk configuration without classifying people by sex", () => {
    const { input, workspace } = sample();
    input.employees[0].sundayRestRule = "UNREVIEWED";
    input.employees[0].planningEnabled = false;
    input.employees[0].sourceSchedule = {
      report: "FPRE136", code: "0000", description: "Não subordinado a horário",
      weekday: "00:00", saturday: "00:00",
    };
    const team = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><Employees input={input} disabled={false} onChange={vi.fn()} /></EscalaAccessProvider>);
    expect(team).toContain("Configurar equipe em lote");
    expect(team).toContain("Aplicar configuração à equipe");
    expect(team).toContain("Admissão e histórico são opcionais");
    expect(team).toContain("Fora desta escala");
    expect(renderToStaticMarkup(<PersonSummary input={input} employee={input.employees[0]} />)).toContain("Referência FPRE136");
    expect(team).toMatch(/<button[^>]*>Remover<span[^>]*> [^<]+ da proposta/);
    expect(team).not.toContain("enquadramento pendente");
    const replaceImport = vi.fn(async () => null);
    const upload = renderToStaticMarkup(<EscalaAccessProvider value={administrator}>
      <ImportEmployees workspace={workspace} disabled={false} replaceImport={replaceImport} />
    </EscalaAccessProvider>);
    expect(upload).toContain("Arquivo de equipe CSV ou XLSX");
    expect(upload).toContain('accept=".csv,.xlsx"');
    expect(upload).toContain("revisão 4");
    expect(upload).toContain("Declaro que o arquivo cobre integralmente");
    expect(upload.match(/<button[^>]*>Conferir substituição de equipe<\/button>/)?.[0]).toContain("disabled");
    expect(replaceImport).not.toHaveBeenCalled();
    expect(renderToStaticMarkup(<EscalaAccessProvider value={branchOperator}>
      <ImportEmployees workspace={workspace} disabled={false} replaceImport={replaceImport} />
    </EscalaAccessProvider>)).toBe("");
  });

  it("allows a branch to review an excluded employee without offering removal", () => {
    const { input } = sample();
    input.employees[0].planningEnabled = false;
    const html = renderToStaticMarkup(<EscalaAccessProvider value={branchOperator}>
      <Employees input={input} disabled={false} onChange={vi.fn()} />
    </EscalaAccessProvider>);
    const review = html.match(/<button[^>]*>Editar<span/)?.[0];
    expect(review).toBeDefined();
    expect(review).not.toContain("disabled");
    expect(html).not.toContain("da proposta</span>");

    input.employees[0].planningEnabled = true;
    const withoutExcluded = renderToStaticMarkup(<EscalaAccessProvider value={branchOperator}>
      <Employees input={input} disabled={false} onChange={vi.fn()} />
    </EscalaAccessProvider>);
    expect(withoutExcluded).not.toContain('data-tone="muted"');
  });

  it.each([undefined, false, true])("lets the branch edit a rest manually regardless of solver protection (%s)", (locked) => {
    const { input } = sample();
    const employee = input.employees[0];
    const assignment = { employeeId: employee.id, date: input.startDate, kind: "OFF" as const, ...(locked === undefined ? {} : { locked }) };
    const html = renderToStaticMarkup(<EscalaAccessProvider value={branchOperator}>
      <CellEditor employee={employee} date={input.startDate} assignment={assignment} input={input}
        canUnlock={false} onApply={vi.fn()} onCancel={vi.fn()} />
    </EscalaAccessProvider>);
    expect(canEditBranchRosterDay(assignment)).toBe(true);
    expect(html).toContain("Marcar folga");
    expect(html).toContain("Marcar trabalho");
  });

  it("uses the effective manual shift in the editor and validates both swap destinations", () => {
    const { input } = sample();
    const [first, second] = input.employees;
    const start = addDays(input.startDate, 1);
    const end = addDays(input.startDate, 2);
    input.shifts.push({
      id: "manual", name: "Turno manual", segments: [
        { start: 480, end: 600, kind: "WORK" },
        { start: 600, end: 615, kind: "PAID_BREAK" },
        { start: 615, end: 740, kind: "WORK" },
      ],
    });
    first.manualShiftByDate = { [start]: "manual", [end]: "manual" };
    second.manualShiftByDate = { [start]: "manual" };
    const options = (day: string) => rosterShiftOptions(input.shifts, first, day).map(shift => shift.id);
    expect(options(input.startDate)).toEqual(["turno-inicial"]);
    expect(options(start)).toEqual(["manual"]);
    expect(options(end)).toEqual(["manual"]);
    expect(options(addDays(end, 1))).toEqual(["turno-inicial"]);
    const html = renderToStaticMarkup(<EscalaAccessProvider value={branchOperator}>
      <CellEditor employee={first} date={start} input={input} canUnlock={false} onApply={vi.fn()} onCancel={vi.fn()} />
    </EscalaAccessProvider>);
    expect(html).toContain("Horário neste dia");
    expect(html).not.toContain("<select");
    expect(html).toContain("pausa remunerada");
    expect(html).not.toContain('value="turno-inicial"');

    const source = { employeeId: first.id, date: start };
    const destination = { employeeId: second.id, date: start };
    const work = { ...source, kind: "WORK" as const, shiftId: "manual", locked: false };
    const off = { ...destination, kind: "OFF" as const, locked: false };
    input.assignments = [work, off];
    expect(() => applyRosterChanges(input, [{ ...work, shiftId: "turno-inicial" }])).toThrow();
    expect(applyRosterChanges(input, [work]).assignments).toContainEqual(work);
    expect(swapRosterDays(input, source, destination).assignments).toContainEqual({ ...work, employeeId: second.id, locked: false });
    const swapped = swapRosterDays(input, source, destination, { branchScoped: true });
    expect(swapped.assignments).toContainEqual({ ...work, employeeId: second.id, locked: false });
    expect(() => assertEscalaOperationalInput(input, swapped, ["schedule.apply"])).not.toThrow();

    input.assignments = [work, { employeeId: off.employeeId, date: off.date, kind: "OFF" }];
    expect(swapRosterDays(input, source, destination, { branchScoped: true }).assignments)
      .toContainEqual({ ...work, employeeId: second.id, locked: undefined });
    input.assignments = [{ ...work, locked: true }, off];
    expect(swapRosterDays(input, source, destination, { branchScoped: true }).assignments)
      .toContainEqual({ ...source, kind: "OFF", locked: true, shiftId: undefined });
    input.assignments = [work, off];
    second.manualShiftByDate = { [end]: "manual" };
    expect(swapRosterDays(input, source, destination, { branchScoped: true }).assignments)
      .toContainEqual({ ...work, employeeId: second.id, shiftId: "turno-inicial", locked: false });
  });

  it("offers automatic coverage without a mandatory administrative review or a fictitious daily staffing floor", () => {
    const { input } = sample();
    input.policy.coverageReview = "SUGGESTED";
    const html = renderToStaticMarkup(<Coverage input={input} disabled={false} onChange={vi.fn()} />);
    expect(html).toContain("Cobertura automática por setor");
    expect(html).toContain("Mínimos obrigatórios (opcional)");
    expect(html).toContain("não uma garantia de atendimento");
    expect(html).not.toContain("Conferi a cobertura sugerida");
    expect(html).not.toContain("referência é de pelo menos uma pessoa");
  });

  it("separates nonblocking verification limits from conflicts and discloses publication scope", () => {
    const { input, validation, workspace } = sample();
    validation.issues = [{ severity: "WARNING", code: "HISTORY_UNKNOWN", employeeId: "a", message: "Histórico anterior não verificado." }];
    const html = renderToStaticMarkup(<ValidationResults input={input} validation={validation} />);
    expect(html).toContain("Informações desta revisão (1)");
    expect(html).toContain("0 erro(s)");
    expect(html).toContain("0 pendência(s)");
    expect(html).toContain("Histórico anterior não verificado.");
    expect(html).not.toContain("Ana: Histórico anterior não verificado.");
    expect(html).not.toContain("HISTORY_UNKNOWN");
    expect(html).not.toContain("Referência técnica:");
    expect(html).not.toContain("Pendente ·");
    const publication = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><Publication workspace={workspace} validation={validation} dirty={false} busy={false} onPublish={vi.fn()} /></EscalaAccessProvider>);
    expect(publication).toContain("Conferi esta revisão da filial 02");
    expect(publication).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta/);
    expect(publication).toContain("O salvamento automático não publica");
  });

  it("renders only the civil month by sector and name with pending and locked states", () => {
    const { input } = sample();
    const html = renderToStaticMarkup(
      <Roster
        input={input}
        validation={null}
        disabled={false}
        canUnlock
        onChange={vi.fn()}
      />,
    );
    expect(html).toContain("Reposição");
    expect(html).toContain("Legenda da grade abaixo da tabela.");
    expect(html).not.toContain("Reposição / Repositor");
    expect((html.match(/scope="col"/g) ?? [])).toHaveLength(36);
    expect(html.indexOf('scope="row"') + html.slice(html.indexOf('scope="row"')).indexOf("Ana")).toBeLessThan(
      html.lastIndexOf("Zélia"),
    );
    expect(html).toContain("Dia não processado");
    expect(html).toContain(", bloqueado. Consultar dia");
    expect(html).toContain("rolagem horizontal");
    expect(html).toContain('aria-label="Ana, 01/10/2026: Folga, bloqueado. Consultar dia"');
    expect(html).toContain("As sugestões em massa consideram todos os colaboradores incluídos da filial");
    expect(html).not.toContain("Sugerir folgas");
  });

  it("keeps individual reconciliation collapsed and identifies unsaved validation", () => {
    const { input, validation } = sample();
    const pending = renderToStaticMarkup(<ValidationResults input={input} validation={null} />);
    expect(pending).toContain("A edição ainda não foi conferida");
    const html = renderToStaticMarkup(<ValidationResults input={input} validation={validation} />);
    expect(html).toContain("Pendências e orientações");
    expect(html).toContain("Informações (0)");
    expect(html).not.toContain("Apuração por colaborador");
    expect(html).not.toMatch(/<details[^>]*\sopen/);
  });

  it("shows explicit continuity reservations in canonical sector/cargo/name order, initially collapsed", () => {
    const { input, validation } = sample();
    input.employees.push({
      ...newEmployee(42, "turno-inicial"),
      id: "b",
      registration: "03",
      name: "Bruno",
      sector: "Açougue",
      role: "Açougueiro",
      activeFrom: "2020-01-01",
    });
    const html = renderToStaticMarkup(
      <ValidationResults section="information"
        input={input}
        validation={{
          ...validation,
          boundaryReservations: [
            { employeeId: "z", date: "2026-11-02", kind: "OFF" },
            { employeeId: "a", date: "2026-11-02", kind: "OFF" },
            { employeeId: "b", date: "2026-11-02", kind: "OFF" },
          ],
        }}
      />,
    );
    expect(html).toContain("Folgas fixas reservadas para continuidade");
    expect(html).toContain("02/11/2026");
    expect(html).toContain("03 · Bruno");
    expect(html).toContain("01 · Ana");
    expect(html).toContain("02 · Zélia");
    expect(html.indexOf("Bruno")).toBeLessThan(html.indexOf("Ana"));
    expect(html.indexOf("Ana")).toBeLessThan(html.indexOf("Zélia"));
    expect(html).not.toMatch(/<details[^>]*\sopen/);
  });

  it("does not show a reservation panel when the optional field is absent or empty", () => {
    const { input, validation } = sample();
    const withoutField = renderToStaticMarkup(<ValidationResults input={input} validation={validation} />);
    const empty = renderToStaticMarkup(
      <ValidationResults input={input} validation={{ ...validation, boundaryReservations: [] }} />,
    );
    expect(withoutField).not.toContain("Folgas fixas reservadas para continuidade");
    expect(empty).not.toContain("Folgas fixas reservadas para continuidade");
  });

  it.each([
    { dirty: true, canPublish: true, ready: true },
    { dirty: false, canPublish: false, ready: true },
    { dirty: false, canPublish: true, ready: false },
  ])("requires current saved validation and approval permission: %j", ({ dirty, canPublish, ready }) => {
    const { workspace, validation } = sample();
    const html = renderToStaticMarkup(
      <EscalaAccessProvider value={administrator}>
        <Publication
          workspace={{ ...workspace, canPublish }}
          validation={{ ...validation, readyToPublish: ready }}
          dirty={dirty}
          busy={false}
          onPublish={vi.fn()}
        />
      </EscalaAccessProvider>,
    );
    if (canPublish) {
      expect(html).toMatch(/<label[^>]*><input(?=[^>]*disabled="")[^>]*\/><span>Conferi esta revisão da filial/);
      expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Publicar proposta/);
    } else {
      expect(html).not.toContain("Conferi esta revisão da filial");
      expect(html).not.toContain("Publicar proposta");
      expect(html).toContain("Rascunho não publicado.");
    }
    if (dirty) expect(html).not.toContain("/api/escalas/export");
  });

  it("exports the exact saved revision with separate PDF and XLSX controls", () => {
    const { workspace, validation } = sample();
    const html = renderToStaticMarkup(
      <EscalaAccessProvider value={administrator}>
        <Publication workspace={workspace} validation={validation} dirty={false} busy={false} onPublish={vi.fn()} />
      </EscalaAccessProvider>,
    );
    expect(html).toContain("revisão salva 4");
    expect(html).toContain("Gerar PDF");
    expect(html).toContain("Gerar XLSX");
    expect(html).toContain("Ainda não gerado");
    expect(html).not.toContain("Baixar PDF");
    expect(html).not.toContain("/api/escalas/export");
  });

  it("identifies the saved export while a candidate waits for explicit application", () => {
    const { workspace, validation } = sample();
    const apply = vi.fn();
    const html = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><Publication workspace={workspace} validation={validation} dirty={false} busy={false} onPublish={vi.fn()} candidatePending canUseCandidate onUseCandidate={apply} /></EscalaAccessProvider>);
    expect(html).toContain("Exportação da grade atual salva · revisão 4");
    expect(html).toContain("PDF e XLSX usam a revisão salva da grade atual.");
    expect(html).toContain("Para exportar a candidata, aplique-a à grade e depois gere o arquivo.");
    expect(html).toContain("Usar proposta na grade");
    expect(apply).not.toHaveBeenCalled();
    const invalid = renderToStaticMarkup(<EscalaAccessProvider value={publicationViewer}><Publication workspace={workspace} validation={validation} dirty={false} busy={false} onPublish={vi.fn()} candidatePending canUseCandidate={false} onUseCandidate={apply} /></EscalaAccessProvider>);
    expect(invalid).toContain("aguarde a atualização da grade por uma pessoa autorizada");
    expect(invalid).toContain("Gerar PDF");
    expect(invalid).toContain("Gerar XLSX");
    expect(invalid).not.toContain("Usar proposta na grade");
    expect(invalid).not.toContain("Publicar proposta");
    expect(invalid).not.toContain("Conferi esta revisão da filial");
    expect(apply).not.toHaveBeenCalled();
    const dirty = renderToStaticMarkup(<EscalaAccessProvider value={administrator}><Publication workspace={workspace} validation={validation} dirty busy={false} onPublish={vi.fn()} /></EscalaAccessProvider>);
    expect(dirty).toContain("o salvamento será confirmado antes de gerar o arquivo");
  });

  it("shows full-plan preview changes and never applies an invalid solver result", () => {
    const { input, validation } = sample();
    const proposal = {
      ...input,
      assignments: [...input.assignments, { employeeId: "z", date: input.startDate, kind: "OFF" as const }],
    };
    const html = renderToStaticMarkup(
      <Proposals
        input={input}
        generated={{
          result: { status: "FEASIBLE", message: "Viável" },
          proposalInput: proposal,
          validation: { ...validation, valid: false },
        }}
        disabled={false}
        onGenerated={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );
    expect(html).toContain("A sugestão ainda não foi aplicada");
    expect(html).toContain("1 dias de 1 colaboradores");
    expect(html).toContain("Zélia");
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Aplicar proposta à grade/);
  });

  it("does not offer a checkbox that purports to certify night-hour accounting", () => {
    const { input } = sample();
    const html = renderToStaticMarkup(<Rules input={input} disabled={false} onChange={vi.fn()} />);
    expect(html).toContain("Você pode gerar o rascunho sem preencher documentos");
    expect(html).not.toContain("Regras específicas do trabalho noturno foram conferidas");
  });

  it("keeps documentary references in the backend without presenting duplicate authorization forms", () => {
    const input = newInput("2", "Centro", "2027-12", 42);
    const html = renderToStaticMarkup(<Rules input={input} disabled={false} onChange={vi.fn()} />);
    expect(html).toContain("Você pode gerar o rascunho sem preencher documentos");
    expect(html).not.toContain("Identificação e cláusula do instrumento coletivo");
    expect(html).not.toContain("Responsável pela revisão");
    expect(input.policy.reviewed).toBe(false);
    expect(input.policy.compensationAuthorized).toBe(false);
    expect(html).not.toMatch(/<input[^>]*checked/);
    expect(html).not.toMatch(/<details[^>]*\sopen/);
  });

  it("keeps the transition confirmation out of periods without a legal boundary", () => {
    const { input } = sample();
    const html = renderToStaticMarkup(<LaborPolicyFields input={input} onChange={vi.fn()} />);
    expect(html).not.toContain("Adotar carga menor em toda a semana de transição");
    expect(html).not.toContain("Identificação da certidão");
  });

  it("preserves an existing CCT reference without inventing certificate authorization or showing administrative fields", () => {
    const { input } = sample();
    input.policy.normativeProfile = "SINDECOMU_SUPERMARKETS_2026_2027";
    const html = renderToStaticMarkup(<LaborPolicyFields input={input} onChange={vi.fn()} />);
    expect(html).toContain("A conferência formal é separada do planejamento");
    expect(html).not.toContain("Certidão autoriza domingos");
    expect(html).not.toContain("Certidão autoriza feriados");
    expect(input.policy.normativeProfile).toBe("SINDECOMU_SUPERMARKETS_2026_2027");
    expect(input.policy.operationalCertificate).toBeUndefined();
    expect(html).not.toMatch(/<input[^>]*checked/);
  });

  it("keeps cancellation visibly pending until the server confirms it", () => {
    const pending = renderToStaticMarkup(<EscalasStatus busy="Cancelando o cálculo…" notice="" cancellable={false} onCancel={vi.fn()} />);
    expect(pending).toContain("Cancelando.");
    expect(pending).not.toContain("Concluído");
    expect(pending).not.toContain("Cancelar análise");
    const cancelled = renderToStaticMarkup(<EscalasStatus busy="" notice="Cálculo cancelado. Sua escala salva foi mantida." cancellable={false} onCancel={vi.fn()} />);
    expect(cancelled).toContain("Cancelado.");
    expect(cancelled).not.toContain("Concluído");
    const retry = renderToStaticMarkup(<EscalasStatus busy="O cancelamento ainda não foi confirmado." notice="" cancellable cancelLabel="Conferir cancelamento" onCancel={vi.fn()} />);
    expect(retry).toContain("Conferir cancelamento");
    expect(retry).not.toContain("Concluído");
  });

  it("offers cancellation for analysis but never for an in-progress write", () => {
    const analysis = renderToStaticMarkup(
      <EscalasStatus busy="Gerando proposta…" notice="" cancellable onCancel={vi.fn()} />,
    );
    expect(analysis).toContain("Cancelar análise");
    const write = renderToStaticMarkup(
      <EscalasStatus busy="Salvando revisão…" notice="" cancellable={false} onCancel={vi.fn()} />,
    );
    expect(write).not.toContain("Cancelar análise");
    expect(write).toContain('role="status"');
  });
});


describe("short imported daily references", () => {
  it("does not present the selected branch 42h as a calculated weekly journey for a four-hour daily reference", () => {
    const { input, validation } = sample();
    input.defaultWeeklyHours = 42;
    input.employees = [{ ...input.employees[0], weeklyHours: 42, simulationDailyMinutes: 240 }];
    const html = renderToStaticMarkup(<Roster input={input} validation={validation} disabled={false} canUnlock onChange={vi.fn()} />);
    expect(html).toContain("04:00 por dia · horário reduzido mantido");
    expect(html).not.toContain("42h por semana");
    expect(input.employees[0].weeklyHours).toBe(42);
    expect(input.employees[0].simulationDailyMinutes).toBe(240);
  });
});

// These cases exercise the clock-suggestion engine at 42h, which production keeps off by default.
beforeEach(() => { vi.stubEnv("ESCALAS_42H_CLOCK_SUGGESTIONS", "1"); });
