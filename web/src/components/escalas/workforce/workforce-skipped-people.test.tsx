import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { WorkforcePendingPeople, WorkforceSkippedPeople } from "./workforce-skipped-people";

const person = {
  registration: "0007",
  name: "Pessoa Exemplo",
  date: "2026-12-19",
  dates: ["2026-12-21", "2026-12-19", "2026-12-20", "2026-12-23"],
  message: "O afastamento da base conflita com um dia bloqueado.",
  action: "Compare o afastamento.",
};

describe("pessoas mantidas como estão na atualização da equipe", () => {
  it("lista matrícula, nome, todos os dias e o motivo de cada pessoa", () => {
    const html = renderToStaticMarkup(<WorkforceSkippedPeople people={[person]} />);
    expect(html).toContain("1 pessoa(s) ficam como estão");
    expect(html).toContain("Matrícula 0007 · Pessoa Exemplo");
    expect(html).toContain("Dias: 19/12 a 21/12, 23/12");
    expect(html).toContain("Motivo: O afastamento da base conflita com um dia bloqueado. Compare o afastamento.");
  });

  it("diz que o período inteiro ficou como estava quando não há um dia específico", () => {
    const html = renderToStaticMarkup(<WorkforceSkippedPeople people={[{ registration: "8", message: "Motivo.", action: "Ação." }]} />);
    expect(html).toContain("Matrícula 8<");
    expect(html).toContain("o período inteiro da pessoa ficou como estava");
  });

  it("não mostra nada quando ninguém foi isolado", () => {
    expect(renderToStaticMarkup(<WorkforceSkippedPeople people={undefined} />)).toBe("");
    expect(renderToStaticMarkup(<WorkforceSkippedPeople people={[]} />)).toBe("");
  });

  it("mantém a lista depois de aplicar só no mesmo planejamento", () => {
    const pending = { workspaceId: "w1", people: [person] };
    const html = renderToStaticMarkup(<WorkforcePendingPeople pending={pending} workspaceId="w1" onClose={vi.fn()} />);
    expect(html).toContain("Matrícula 0007 · Pessoa Exemplo");
    expect(html).toContain("Fechar lista");
    expect(renderToStaticMarkup(<WorkforcePendingPeople pending={pending} workspaceId="w2" onClose={vi.fn()} />)).toBe("");
    expect(renderToStaticMarkup(<WorkforcePendingPeople pending={null} workspaceId="w1" onClose={vi.fn()} />)).toBe("");
  });
});
