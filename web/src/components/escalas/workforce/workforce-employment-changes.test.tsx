import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkforceEmploymentChanges } from "./workforce-employment-changes";

describe("prévia do ajuste por admissão e desligamento", () => {
  it("diz quem sai, o que é removido e o vínculo que fica", () => {
    const html = renderToStaticMarkup(
      <WorkforceEmploymentChanges
        people={[
          { id: "a", name: "Pessoa A" },
          { id: "b", name: "Pessoa B" },
        ]}
        changes={[
          { employeeId: "a", registration: "0001", left: true, removedDays: 19, firstDate: "2026-12-13", lastDate: "2026-12-31" },
          {
            employeeId: "b",
            registration: "0002",
            left: false,
            removedDays: 1,
            activeFrom: "2026-12-05",
            activeUntil: "2026-12-20",
            firstDate: "2026-12-21",
            lastDate: "2026-12-21",
          },
        ]}
      />,
    );
    expect(html).toContain(
      "Matrícula 0001 · Pessoa A: sai do rascunho: não está na equipe desta filial no período, por transferência, saída da lista ou datas de vínculo (19 marcações removidas, de 13/12/2026 a 31/12/2026).",
    );
    expect(html).toContain("Matrícula 0002 · Pessoa B: 1 marcação removida, de 21/12/2026 a 21/12/2026 (admissão em 05/12/2026, último dia em 20/12/2026).");
  });

  it("não mostra nada quando as datas não retiram dias", () => {
    expect(renderToStaticMarkup(<WorkforceEmploymentChanges changes={undefined} people={[]} />)).toBe("");
  });
});
