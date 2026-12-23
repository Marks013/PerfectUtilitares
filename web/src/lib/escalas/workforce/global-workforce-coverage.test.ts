import { describe, expect, it } from "vitest";
import { partialFileBranches } from "./global-workforce-coverage";

describe("arquivo que traz só parte da filial", () => {
  it("avisa quando muitas pessoas de uma filial somem de uma vez", () => {
    expect(
      partialFileBranches(
        new Map([
          ["07", 50],
          ["01", 2],
          ["06", 6],
        ]),
        new Map([
          ["07", 147],
          ["01", 51],
          ["06", 124],
        ]),
      ),
    ).toEqual([{ branchCode: "07", removed: 50, listedBefore: 147 }]);
  });

  it("não avisa para poucas saídas, mesmo que sejam muitas em proporção", () => {
    expect(partialFileBranches(new Map([["10", 4]]), new Map([["10", 8]]))).toEqual([]);
  });

  it("não avisa para muitas saídas em uma filial grande quando a proporção é pequena", () => {
    expect(partialFileBranches(new Map([["07", 6]]), new Map([["07", 147]]))).toEqual([]);
  });

  it("ignora filial sem pessoas listadas antes", () => {
    expect(partialFileBranches(new Map([["99", 9]]), new Map())).toEqual([]);
  });
});
