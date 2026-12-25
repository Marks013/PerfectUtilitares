import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import NotFound from "@/app/not-found";
import { renderWithQueries } from "@/components/escalas/access-test-support";
import { AccountProfilePanel } from "../account/account-profile-panel";
import { JornadaHistoryTable } from "../jornada/jornada-history-table";
import { JornadaRulesManager } from "../jornada/jornada-rules-manager";
import { ReajusteSalarialWorkspace } from "../reajuste-salarial/reajuste-salarial-workspace";

vi.mock("next/navigation", () => ({ useRouter: () => ({ refresh: () => undefined, replace: () => undefined, push: () => undefined }) }));
// O formulário de senha já chega com erro; os demais usam o react-hook-form de verdade.
vi.mock("react-hook-form", async original => {
  const real = await original<typeof import("react-hook-form")>();
  const error = { message: "Revise a senha." };
  return {
    ...real,
    useForm: (options: Parameters<typeof real.useForm>[0]) => {
      const form = real.useForm(options);
      if (!options?.defaultValues || !("currentPassword" in options.defaultValues)) return form;
      return { ...form, formState: { errors: { currentPassword: error, newPassword: error, confirmPassword: error } } };
    },
  };
});

const account = { name: "Ana", email: "ana@example.com", role: "ADMIN" as const };

describe("leitor de tela e teclado", () => {
  it("anuncia os erros dos campos de senha e os liga aos campos", () => {
    const html = renderWithQueries(<AccountProfilePanel {...account} />);
    for (const field of ["currentPassword", "newPassword", "confirmPassword"]) {
      const input = html.match(new RegExp(`<input[^>]*name="${field}"[^>]*>`))?.[0] ?? "";
      expect(input).toContain('aria-invalid="true"');
      const id = input.match(/aria-describedby="([^"]+)"/)?.[1];
      expect(html).toMatch(new RegExp(`<p id="${id}" role="alert"`));
    }
  });

  it("não aponta aria-controls para um bloco que ainda não existe", () => {
    const html = renderWithQueries(<ReajusteSalarialWorkspace />);
    expect(html).toContain("Incluir diferenças de bônus e domingos");
    expect(html).not.toContain('aria-controls="advance-optional-events"');
  });

  it("dá foco de teclado às tabelas da Jornada que rolam", () => {
    const region = (label: string) => new RegExp(`<section(?=[^>]*aria-label="${label}")(?=[^>]*tabindex="0")[^>]*>\\s*<table`, "i");
    expect(renderToStaticMarkup(<JornadaHistoryTable items={[]} />)).toMatch(region("Histórico de validações"));
    expect(renderWithQueries(<JornadaRulesManager canManage initialRules={[]} />)).toMatch(region("Regras de jornada"));
  });

  it("o botão da página 404 usa a classe que vence a cor herdada dos links", () => {
    const html = renderToStaticMarkup(<NotFound />);
    expect(html).toMatch(/<a[^>]*class="[^"]*\bapp-button-primary\b[^"]*"/);
  });
});
