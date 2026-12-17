import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { WorkforceSkippedPeople } from "./workforce-skipped-people";

describe("pessoas mantidas como estão na atualização da equipe", () => {
  it("lista matrícula, dia e ação de cada pessoa", () => {
    const html = renderToStaticMarkup(<WorkforceSkippedPeople people={[
      { registration: "0007", date: "2026-12-19", message: "O afastamento da base conflita com um dia bloqueado.", action: "Compare o afastamento." },
    ]} />);
    expect(html).toContain("1 pessoa(s) ficam como estão");
    expect(html).toContain("Matrícula 0007 em 19/12/2026");
    expect(html).toContain("Compare o afastamento.");
  });

  it("não mostra nada quando ninguém foi isolado", () => {
    expect(renderToStaticMarkup(<WorkforceSkippedPeople people={undefined} />)).toBe("");
    expect(renderToStaticMarkup(<WorkforceSkippedPeople people={[]} />)).toBe("");
  });
});
