import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaEmployee, EscalaManualShiftOverride, EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import { newEmployee, newInput } from "../workspace/workspace-model";
import { ShiftSwap } from "./shift-swap";
import { ShiftSwapReviewFeedback, ShiftSwapSearchFeedback } from "./shift-swap-feedback";

const administrator: EscalaClientAccess = {
  channel: "ACCOUNT",
  roleLabel: "Administrador",
  administrator: true,
  allBranches: true,
  branches: [],
};
const operator: EscalaClientAccess = {
  channel: "USERNAME",
  roleLabel: "Operador",
  administrator: false,
  allBranches: false,
  branches: [{ code: "07", label: "Filial 07", capabilities: ["workspace.read", "workspace.save", "shift.manage"] }],
};

function fixture(initialDate?: string, closedSunday = false, manualShiftOverrides?: EscalaManualShiftOverride[]) {
  const input = newInput("07", "Filial 07", "2026-12", 42);
  const employee: EscalaEmployee = {
    ...newEmployee(42, input.shifts[0].id),
    id: "employee",
    registration: "007",
    name: "Pessoa de teste",
    activeFrom: "2026-12-08",
    activeUntil: "2026-12-20",
    manualShiftOverrides,
  };
  if (closedSunday) {
    input.policy.closedDates.push("2026-12-13");
    input.assignments.push({ employeeId: employee.id, date: "2026-12-13", kind: "OFF" });
  }
  const workspace: EscalaWorkspace = {
    id: "workspace",
    revision: 3,
    status: "DRAFT",
    updatedAt: "2026-11-23T10:00:00Z",
    canEdit: true,
    canPublish: true,
    input: { ...input, employees: [employee] },
    validation: { valid: true, readyToPublish: true, issues: [], summaries: [], minimumCoverageMargin: null },
  };
  return { workspace, employee, initialDate, disabled: false, onApplied: vi.fn(), onClose: vi.fn() };
}

function render(access: EscalaClientAccess, initialDate?: string, closedSunday = false, manualShiftOverrides?: EscalaManualShiftOverride[]) {
  return renderToStaticMarkup(
    <EscalaAccessProvider value={access}>
      <ShiftSwap {...fixture(initialDate, closedSunday, manualShiftOverrides)} />
    </EscalaAccessProvider>,
  );
}

const override: EscalaManualShiftOverride = {
  catalogCode: 1512,
  shiftId: "manual",
  effectiveFrom: "2026-12-13",
  effectiveUntil: "2026-12-20",
  continues: true,
  markings: ["09:00", "13:00", "14:00", "18:24"],
};
// Busca, conferência, confirmação, recusas e cancelamento são exercitados em e2e/escalas-grade-base.spec.ts.
describe("alteração de horário a partir de uma data", () => {
  it("distingue opções do Validador indisponíveis de uma busca sem correspondência", () => {
    const unavailable = renderToStaticMarkup(<ShiftSwapSearchFeedback validatorSearchAvailable={false} empty={false} searching={false} />);
    expect(unavailable).toContain("códigos da folha estão pausadas");
    expect(unavailable).toContain("A busca consulta os turnos próprios de Escalas");
    expect(unavailable).not.toContain("Nenhum turno encontrado");
    const noMatch = renderToStaticMarkup(<ShiftSwapSearchFeedback validatorSearchAvailable empty searching />);
    expect(noMatch).toContain("mesma duração da jornada");
    expect(noMatch).toContain('role="status">Nenhum turno encontrado');
    expect(noMatch).not.toContain("não estão liberados");
    const noAvailability = renderToStaticMarkup(<ShiftSwapSearchFeedback empty searching={false} />);
    expect(noAvailability).not.toContain("Validador");
  });

  it("mostra o código da folha como consulta mesmo quando é o único resultado e a escrita está pausada", () => {
    const feedback = (
      <ShiftSwapSearchFeedback
        validatorSearchAvailable={false}
        empty
        searching
        currentPayrollReference={{ code: "0003", markings: ["13:00", "19:00", "00:00", "00:00"] }}
      />
    );
    const html = renderToStaticMarkup(feedback);
    expect(html).toContain('role="status"');
    expect(html).toContain("Código da folha do horário atual:");
    expect(html).toContain("0003 · 13:00–19:00");
    expect(html).toContain("Apenas para consulta. Nenhum horário foi alterado.");
    expect(html).toContain("Para trocar, busque outro turno.");
    expect(html).toContain("códigos da folha estão pausadas");
    expect(html).not.toMatch(/Nenhum turno encontrado|<input|<button|00:00/);
    expect(renderToStaticMarkup(<ShiftSwapSearchFeedback {...feedback.props} quiet />)).toContain("0003 · 13:00–19:00");
  });

  it("avisa sobre pendências anteriores sem apresentar um impedimento de troca", () => {
    const html = renderToStaticMarkup(<ShiftSwapReviewFeedback canApply hasRemainingPlanErrors validationIssues={[]} />);
    expect(html).toContain("pendências anteriores à troca");
    expect(html).not.toContain('role="alert"');
  });

  it("mostra o impedimento uma vez e mantém as datas consultáveis", () => {
    const message = "Descanso insuficiente entre jornadas.";
    const html = renderToStaticMarkup(
      <ShiftSwapReviewFeedback
        canApply={false}
        validationIssues={[
          { code: "INTER_SHIFT_REST", date: "2026-12-15", message },
          { code: "INTER_SHIFT_REST", date: "2026-12-16", message },
        ]}
      />,
    );
    expect(html.split(message)).toHaveLength(2);
    expect(html).toContain('role="alert"');
    expect(html).toContain("Conferir 2 datas");
    expect(html).toContain("15/12/2026, 16/12/2026");
  });
  it.each([administrator, operator])("mostra a data inicial pronta pelos limites do vínculo para $roleLabel", access => {
    const html = render(access);
    expect(html).toContain("O novo horário permanece até a próxima alteração");
    expect(html).toContain("Escolha no catálogo global");
    expect(html).toContain("Aplicar a partir de");
    expect(html).not.toContain("Aplicar até");
    expect(html).toMatch(/type="date" min="2026-12-08" max="2026-12-20"[^>]*value="2026-12-08"/);
    expect(html).toMatch(/<button[^>]*disabled=""[^>]*>Conferir troca de turno<\/button>/);
    expect(html).not.toContain("Consultar turnos permitidos novamente");
    expect(html).not.toContain("Salvar troca de turno");
  });

  it("começa pelo dia escolhido na grade, mas não usa um dia fora do vínculo", () => {
    expect(render(administrator, "2026-12-12")).toContain('value="2026-12-12"');
    expect(render(administrator, "2026-12-06")).toContain('value="2026-12-08"');
  });

  it.each([administrator, operator])("mostra a vigência a partir do domingo fechado para $roleLabel sem criar trabalho", access => {
    const html = render(access, "2026-12-13", true);
    expect(html).toContain('value="2026-12-13"');
    expect(html).toContain("Aplicar até");
    expect(html).toContain('value="2026-12-20"');
    expect(html).toContain("A folga de domingo será mantida");
  });

  it("não mostra o formulário a operador sem acesso à filial", () => {
    const [grant] = operator.branches;
    expect(render({ ...operator, branches: [{ ...grant, code: "08" }] })).toBe("");
  });

  it("mostra remoção somente para uma vigência salva e descreve o retorno à referência", () => {
    expect(render(administrator)).not.toContain("Alterações manuais salvas");
    const html = render(operator, "2026-12-17", true, [override]);
    expect(html).toContain("Alterações manuais salvas");
    expect(html).toContain("Conferir remoção de 13/12/2026 a 20/12/2026");
    expect(html).toContain("sem cadastrar ou atribuir outro código");
    expect(html).not.toContain("Confirmar remoção da alteração manual");
    const props = fixture("2026-12-17", true, [override]);
    expect(
      renderToStaticMarkup(
        <EscalaAccessProvider value={administrator}>
          <ShiftSwap {...props} workspace={{ ...props.workspace, status: "PUBLISHED" }} />
        </EscalaAccessProvider>,
      ),
    ).toMatch(/<button[^>]+disabled=""[^>]*>Conferir remoção de 13\/12\/2026 a 20\/12\/2026<\/button>/);
  });
});
