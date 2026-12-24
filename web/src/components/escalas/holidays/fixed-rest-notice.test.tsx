import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { fixedRestChanges, summarizeFixedRest } from "@/lib/escalas/rest/fixed-rest-summary";
import type { EscalaInput } from "@/lib/escalas/types";
import { FixedRestNotice } from "./fixed-rest-notice";

const person = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  registration: id.toUpperCase(),
  name: `Pessoa ${id}`,
  role: "Caixa",
  sector: "Frente",
  offMode: "VARIABLE",
  fixedOffDays: [],
  ...extra,
});
const input = (employees: unknown[]) => ({ employees, assignments: [] }) as unknown as EscalaInput;

describe("aviso informativo de folgas fixas", () => {
  it("mostra a mudança por pessoa, cargo e setor com a folga em feriado destacada", () => {
    const changes = fixedRestChanges(input([person("a")]), input([person("a", { offMode: "FIXED", fixedOffDays: [6], holidayRestStanding: true })]));
    const html = renderToStaticMarkup(<FixedRestNotice summary={changes} changes heading="Mudanças de folgas fixas (informativo)" />);
    expect(html).toContain("Mudanças de folgas fixas (informativo) (1)");
    expect(html).toContain("Somente informativo");
    expect(html).toContain("Folgas em feriado: 1 pessoa");
    expect(html).toContain("Caixa: 1 (1 em feriado)");
    expect(html).toContain("sem folga fixa → domingo");
    expect(html).toContain("folga em feriado liberada");
  });

  it("no resumo da publicação não lista pessoas e some quando não há folga fixa", () => {
    const html = renderToStaticMarkup(
      <FixedRestNotice
        summary={summarizeFixedRest(input([person("a", { offMode: "FIXED", fixedOffDays: [6] })]))}
        heading="Folgas fixas desta escala (informativo)"
      />,
    );
    expect(html).toContain("Folgas fixas desta escala (informativo) (1)");
    expect(html).not.toContain("<li>");
    expect(renderToStaticMarkup(<FixedRestNotice summary={summarizeFixedRest(input([person("b")]))} heading="x" />)).toBe("");
  });
});
