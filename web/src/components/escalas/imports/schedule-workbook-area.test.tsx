import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { ScheduleWorkbookArea } from "./schedule-workbook-area";
import { ScheduleWorkbookImport, type AppliedWorkbook } from "./schedule-workbook-import";

const ui = vi.hoisted(() => ({ state: undefined as unknown }));
vi.mock("react", async original => ({
  ...(await original<typeof import("react")>()),
  useState: () => [ui.state, (next: unknown) => (ui.state = next)],
}));

type Importer = ReactElement<{ onImported(applied: AppliedWorkbook | undefined): void }>;

function render(revision: number) {
  const tree = ScheduleWorkbookArea({ workspace: { id: "draft", revision }, disabled: false, onApplied: () => true });
  const children = (tree.props as { children: ReactNode[] }).children;
  const importer = children.find((child): child is Importer => isValidElement(child) && child.type === ScheduleWorkbookImport);
  if (!importer) throw new Error("Importação ausente.");
  return { importer, notices: renderToStaticMarkup(<>{children.filter(child => child !== importer)}</>) };
}

describe("aviso depois de aplicar a planilha", () => {
  it("continua na tela quando o rascunho muda de revisão pela própria importação", () => {
    const before = render(5);
    before.importer.props.onImported({ revision: 6, leftOut: ["Pessoa sintética"] });

    const after = render(6);

    expect(after.importer.key).not.toBe(before.importer.key);
    expect(after.notices).toContain("Planilha aplicada ao rascunho.");
    expect(after.notices).toContain("1 colaborador não veio na planilha.");
    expect(after.notices).toContain("Pessoa sintética");
  });

  it("sai da tela na alteração seguinte do rascunho", () => {
    expect(render(7).notices).toBe("");
  });
});
