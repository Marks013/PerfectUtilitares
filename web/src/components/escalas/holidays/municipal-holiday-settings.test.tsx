import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries } from "../access-test-support";
import { changeMunicipalHoliday, MunicipalHolidaySettingsPanel } from "./municipal-holiday-settings";

const admin: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
const operator: EscalaClientAccess = {
  channel: "USERNAME",
  roleLabel: "Operador",
  administrator: false,
  allBranches: false,
  branches: [{ code: "02", label: "Icaraíma", capabilities: ["workspace.read"] }],
};

// Carga, conferência de impacto, gravação e conflitos são exercitados em e2e/escalas-grade-ajustes.spec.ts.
describe("configuração administrativa dos feriados globais", () => {
  it("fica disponível apenas para o administrador e não busca nem edita durante a renderização", () => {
    const request = vi.fn<typeof fetch>();
    vi.stubGlobal("fetch", request);
    const render = (access: EscalaClientAccess) =>
      renderWithQueries(
        <EscalaAccessProvider value={access}>
          <MunicipalHolidaySettingsPanel />
        </EscalaAccessProvider>,
      );
    expect(render(admin)).toContain("Feriados e fechamentos");
    expect(render(admin)).not.toContain("Salvar calendários da empresa");
    expect(render(operator)).toBe("");
    expect(request).not.toHaveBeenCalled();
    vi.unstubAllGlobals();
  });

  it("remove somente um ajuste local e seu fechamento, preservando a outra cidade", () => {
    const settings = { UMUARAMA: { holidayDates: ["2027-04-21"], closedDates: ["2027-04-21"] }, ICARAIMA: { holidayDates: ["2027-04-21"], closedDates: [] } };
    expect(changeMunicipalHoliday(settings, "UMUARAMA", "2027-04-21", "remove")).toEqual({
      settings: { UMUARAMA: { holidayDates: [], closedDates: [] }, ICARAIMA: settings.ICARAIMA },
    });
    expect(changeMunicipalHoliday(settings, "UMUARAMA", "2027-04-21", "add")).toHaveProperty("error");
    expect(changeMunicipalHoliday(settings, "UMUARAMA", "2027-04-22", "close")).toHaveProperty("error");
  });
});
