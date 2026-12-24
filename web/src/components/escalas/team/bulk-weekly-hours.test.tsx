import { describe, expect, it, vi } from "vitest";
import { mount } from "@/test/mini-react";
import { BulkControls } from "../roster/bulk-controls";
import { changeBranchWeeklyHours, newEmployee, newInput } from "../workspace/workspace-model";
import { TeamList } from "./team-list";
import type { TeamRow } from "./team-table-model";

vi.mock("react", async original => ({ ...(await original<typeof import("react")>()), ...(await import("@/test/mini-react")).reactHooks }));
vi.mock("./team-table", () => ({ TeamTable: () => null }));

const employee = { ...newEmployee(44), id: "a", registration: "1", name: "Ana", sector: "Loja" };
const input = { ...newInput("02", "Centro", "2026-11", 44), employees: [employee] };
const changed = changeBranchWeeklyHours(input, 42);

describe("Carga semanal em lote depois de mudar a Jornada semanal", () => {
  it("a configuração da equipe passa a mostrar a jornada nova", () => {
    const screen = mount(<BulkControls input={input} disabled={false} onChange={vi.fn()} />);
    const select = () => screen.get(node => node.type === "select", "carga");
    expect(select().props.value).toBe(44);

    screen.update(<BulkControls input={changed} disabled={false} onChange={vi.fn()} />);
    expect(select().props.value).toBe(42);
  });

  it("mantém a escolha feita no lote enquanto a jornada da filial não muda", () => {
    const screen = mount(<BulkControls input={input} disabled={false} onChange={vi.fn()} />);
    const select = () => screen.get(node => node.type === "select", "carga");
    screen.change(select(), "36");
    screen.update(<BulkControls input={{ ...input, branchName: "Outro nome" }} disabled={false} onChange={vi.fn()} />);
    expect(select().props.value).toBe(36);
  });

  it("a ação para as pessoas selecionadas também acompanha a jornada nova", () => {
    const rows = [{ employee, dismissed: false, sector: "Loja" }] as unknown as TeamRow[];
    const list = (current: typeof input) => <TeamList rows={rows} actions={() => null} input={current} canEdit administrative onChange={vi.fn()} />;
    const screen = mount(list(input));
    screen.change(
      screen.get(node => node.type === "input" && node.props.type === "checkbox", "selecionar"),
      true,
    );
    screen.click("Carga semanal");
    const select = () => screen.get(node => node.type === "select", "carga");
    expect(select().props.value).toBe(44);

    screen.update(list(changed));
    expect(select().props.value).toBe(42);
  });
});
