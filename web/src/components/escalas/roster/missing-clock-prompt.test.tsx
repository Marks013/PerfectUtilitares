import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { RestOnlyClockContext } from "@/lib/escalas/rest/rest-only-clock-error";
import type { EscalaWorkspace } from "@/lib/escalas/types";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import { visibleMissingClock } from "./missing-clock-model";
import { MissingClockPanel, MissingClockPrompt } from "./missing-clock-prompt";
import { newEmployee, newInput } from "../workspace/workspace-model";

const access: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };

function fixture(status: EscalaWorkspace["status"] = "DRAFT") {
  const input = newInput("07", "Filial 07", "2026-12", 42);
  const employee = { ...newEmployee(42, input.shifts[0].id), id: "ana", registration: "10", name: "Ana Souza", activeFrom: "2026-12-01" };
  const workspace = {
    id: "plan",
    revision: 3,
    status,
    canEdit: true,
    canPublish: true,
    updatedAt: "2026-12-01T10:00:00Z",
    input: { ...input, employees: [employee] },
  } as unknown as EscalaWorkspace;
  const clock: RestOnlyClockContext = {
    employeeId: "ana",
    registration: "10",
    name: "Ana Souza",
    requiredMinutes: [504],
    availableMinutes: [440],
    fixedWeekend: false,
  };
  return { workspace, clock };
}
const render = (props: Partial<Parameters<typeof MissingClockPrompt>[0]> = {}) => {
  const { workspace, clock } = fixture();
  return renderToStaticMarkup(
    <EscalaAccessProvider value={access}>
      <MissingClockPrompt workspace={workspace} clock={clock} allowed disabled={false} onApplied={vi.fn()} onContinue={vi.fn()} {...props} />
    </EscalaAccessProvider>,
  );
};

describe("missing clock prompt", () => {
  it("asks the person's four marks and says what the journey requires", () => {
    const html = render();
    expect(html).toContain("Informe um horário válido");
    expect(html).toContain("10 · Ana Souza");
    expect(html).toContain("08:24");
    expect(html).toContain("07:20");
    for (const label of ["Entrada", "Saída para o intervalo", "Volta do intervalo", "Saída final"]) expect(html).toContain(label);
    expect(html).toContain("Conferir e salvar horário");
    expect(html).toContain("Vale a partir de 01/12/2026");
  });

  it("is hidden for someone who may not change clocks and for a published plan", () => {
    expect(render({ allowed: false })).toBe("");
    const { workspace } = fixture("PUBLISHED");
    expect(render({ workspace })).toBe("");
  });

  it("keeps the list after the first saved clock clears the problem, until something replaces it", () => {
    const { workspace, clock } = fixture();
    const other = { ...clock, employeeId: "bia" };
    expect(visibleMissingClock(clock, null, false)).toBe(clock);
    expect(visibleMissingClock(undefined, clock, false)).toBe(clock);
    expect(visibleMissingClock(undefined, clock, true)).toBeNull();
    expect(visibleMissingClock(other, clock, false)).toBe(other);
    const panel = (value: RestOnlyClockContext | undefined) =>
      renderToStaticMarkup(
        <EscalaAccessProvider value={access}>
          <MissingClockPanel workspace={workspace} clock={value} superseded={false} allowed disabled={false} onApplied={vi.fn()} onContinue={vi.fn()} />
        </EscalaAccessProvider>,
      );
    expect(panel(undefined)).toBe("");
    expect(panel(clock)).toContain("Informe um horário válido");
  });
});
