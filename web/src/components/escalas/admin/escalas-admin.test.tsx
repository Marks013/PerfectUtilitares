import { renderWithQueries as renderToStaticMarkup } from "../access-test-support";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import { adminNavGroups } from "@/components/admin/admin-nav-groups";
import { AdminNav } from "@/components/admin/admin-nav";
import { EscalaAccessProvider } from "../access-context";
import { renderWithQueries } from "../access-test-support";
import { ScheduleReports } from "../shift-catalog/schedule-reports";
import type { WorkspaceSummary } from "../workspace/use-escalas-workspace";
import { EscalasAdmin, type EscalasAdminSection } from "./escalas-admin";

vi.mock("next/navigation", () => ({ usePathname: () => "/admin/escalas/feriados" }));

const administrator: EscalaClientAccess = { channel: "ACCOUNT", roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
const operator: EscalaClientAccess = {
  channel: "USERNAME",
  roleLabel: "Operador",
  administrator: false,
  allBranches: false,
  branches: [{ code: "02", label: "Icaraíma", capabilities: ["workspace.read"] }],
};
const as = (access: EscalaClientAccess, children: ReactNode) => renderWithQueries(<EscalaAccessProvider value={access}>{children}</EscalaAccessProvider>);
const section = (name: EscalasAdminSection, access = administrator) => as(access, <EscalasAdmin section={name} />);

describe("Administração do Escalas", () => {
  it("lista os quatro arquivos da folha, cada um com o seu botão de importar", () => {
    const html = section("equipe");
    expect(html).toContain("Equipe e importações");
    expect(html).toMatch(/<button[^>]*aria-pressed="true"[^>]*>Importar arquivos<\/button>/);
    for (const [name, code] of [
      ["Colaboradores", "FPRE136"],
      ["Afastamentos", "FPHI105"],
      ["Sexo cadastral", "FPRE129"],
      ["Códigos da folha", "FPRE113"],
    ]) {
      expect(html).toContain(`aria-label="Importar ${name} (${code})"`);
    }
    expect(html).not.toContain("<dialog");
  });

  it("abre cada assunto direto na sua tela, sem gavetas fechadas", () => {
    expect(section("turnos")).toContain("Turnos e códigos");
    const holidays = section("feriados");
    expect(holidays).toContain("Feriados e fechamentos");
    expect(holidays).not.toContain("<details");
    expect(section("operadores")).toContain("Operadores e acessos");
    expect(section("relatorios")).toContain("Carregando planejamentos…");
  });

  it("não mostra as telas da empresa para quem entra por nome", () => {
    for (const name of ["feriados", "operadores"] as const) expect(section(name, operator)).not.toContain("<h1");
    expect(section("turnos", operator)).not.toContain("<form");
  });

  it("baixa os relatórios de horários do mês salvo mais recente", () => {
    const plans: WorkspaceSummary[] = [
      {
        id: "plano",
        revision: 2,
        status: "DRAFT",
        updatedAt: "2026-12-01T10:00:00Z",
        input: { branchCode: "02", branchName: "Icaraíma", startDate: "2026-12-01", endDate: "2026-12-31" },
      },
    ];
    const html = renderToStaticMarkup(<ScheduleReports plans={plans} />);
    expect(html).toMatch(/<h1[^>]*>Relatórios de horários<\/h1>/);
    expect(html).toContain('value="2026-12"');
    expect(html).toMatch(/<button(?![^>]*\sdisabled(?:=|\s|>))[^>]*>Alterações de horário \(PDF\)<\/button>/);
  });

  it("agrupa as telas do administrador no menu lateral e marca a aberta", () => {
    const groups = adminNavGroups({ tenant: true, events: true });
    expect(groups.map(group => group.label)).toEqual(["Escalas", "Sistema"]);
    expect(adminNavGroups({ tenant: false, events: true }).flatMap(group => group.items.map(item => item.href))).toEqual(["/admin/usuarios", "/admin/seo"]);
    const html = renderToStaticMarkup(<AdminNav groups={groups} />);
    expect(html).toMatch(/<a[^>]*aria-current="page"[^>]*href="\/admin\/escalas\/feriados"/);
    expect(html.match(/aria-current="page"/g)).toHaveLength(1);
    expect(html).toContain('href="/admin/presencas"');
  });
});
