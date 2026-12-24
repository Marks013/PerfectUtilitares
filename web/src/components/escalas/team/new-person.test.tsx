import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { NewPerson } from "./new-person";
import type { BaseTeam } from "../workforce/workforce-record";

const base = (catalogs: { branchCode: string }[]): BaseTeam => ({
  snapshot: { revision: 1, people: [], absences: [], catalogs },
  loading: false,
  busy: false,
  error: "",
  notice: "",
  setNotice: vi.fn(),
  registeredClock: undefined,
  refresh: vi.fn(),
  mutate: vi.fn(),
  disabled: false,
  branchCode: "07",
  canChangeShift: false,
  canAddShifts: false,
  canEditSex: false,
});

describe("incluir pessoa", () => {
  it("fica disponível quando a filial existe na base", () => {
    const html = renderToStaticMarkup(<NewPerson base={base([{ branchCode: "07" }])} onCreated={vi.fn()} />);
    expect(html).toContain("Incluir pessoa");
    expect(html).not.toContain("disabled");
    expect(html).not.toContain("<dialog");
  });

  it("explica por que não cadastra em filial ainda sem base", () => {
    const html = renderToStaticMarkup(<NewPerson base={base([])} onCreated={vi.fn()} />);
    expect(html).toContain('disabled=""');
    expect(html).toContain("A filial precisa constar na base global antes do cadastro manual.");
  });
});
