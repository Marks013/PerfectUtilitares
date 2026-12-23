import { describe, expect, it } from "vitest";
import { commitHistory, redoHistory, startHistory, undoHistory } from "./pdf-history";

describe("desfazer e refazer", () => {
  it("volta e refaz um passo por vez, e um novo passo descarta o que seria refeito", () => {
    const two = commitHistory(commitHistory(startHistory("a"), "b", 10), "c", 10);
    const back = undoHistory(two, 10);
    expect(back).toEqual({ past: ["a"], present: "b", future: ["c"] });
    expect(redoHistory(back, 10)).toEqual(two);
    expect(commitHistory(back, "d", 10)).toEqual({ past: ["a", "b"], present: "d", future: [] });
  });

  it("ignora o que não muda nada e guarda só os últimos passos", () => {
    const start = startHistory(0);
    expect(commitHistory(start, 0, 2)).toBe(start);
    expect(undoHistory(start, 2)).toBe(start);
    expect(redoHistory(start, 2)).toBe(start);
    const full = [1, 2, 3].reduce((history, next) => commitHistory(history, next, 2), start);
    expect(full.past).toEqual([1, 2]);
  });
});
