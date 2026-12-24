import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { AbsencesSyncPanel } from "./absences-sync-panel";
import type { BoundWorkforcePreview } from "../workspace/workspace-workforce-actions";

const preview = (scope?: "ALL" | "ABSENCES"): BoundWorkforcePreview => ({
  proof: "p",
  addedEmployees: 0,
  removedEmployees: 0,
  updatedEmployees: 0,
  addedAbsences: 3,
  removedAbsences: 1,
  changedDays: 4,
  pendingDays: 0,
  target: { id: "w1", revision: 2 },
  ...(scope ? { scope } : {}),
});
const render = (value: BoundWorkforcePreview | null, disabled = false) =>
  renderToStaticMarkup(<AbsencesSyncPanel preview={value} disabled={disabled} onPreview={vi.fn()} onApply={vi.fn()} onCancel={vi.fn()} />);

describe("atualização só dos afastamentos", () => {
  it("oferece conferir os afastamentos sem mostrar a prévia da equipe inteira", () => {
    const html = render(preview("ALL"));
    expect(html).toContain("Atualizar só os afastamentos");
    expect(html).toContain("Conferir afastamentos");
    expect(html).not.toContain("Aplicar afastamentos");
  });

  it("mostra inclusões e retiradas e o botão de aplicar quando a prévia é de afastamentos", () => {
    const html = render(preview("ABSENCES"));
    expect(html).toContain("3 inclusões e 1 retiradas");
    expect(html).toContain("Aplicar afastamentos");
    expect(html).toContain("Voltar");
  });

  it("desabilita as ações com edição pendente", () => {
    expect(render(null, true)).toMatch(/<button[^>]*disabled=""[^>]*>Conferir afastamentos/);
  });
});
