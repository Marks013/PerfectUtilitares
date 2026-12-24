import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@/test/mini-react";
import { BranchTeam } from "./branch-team";

vi.mock("react", async original => ({ ...(await original<typeof import("react")>()), ...(await import("@/test/mini-react")).reactHooks }));
vi.mock("./use-admin-plans", () => {
  const plans = [{ input: { branchCode: "02", branchName: "Icaraíma" } }];
  return { useAdminPlans: () => ({ plans, error: "", retry: () => undefined }) };
});
const consulted = vi.hoisted(() => [] as string[]);
vi.mock("../workforce/workforce-panel", () => ({
  EscalaWorkforcePanel: ({ branchCode }: { branchCode: string }) => {
    if (consulted.at(-1) !== branchCode) consulted.push(branchCode);
    return null;
  },
}));

beforeEach(() => {
  consulted.length = 0;
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe("Filial para consultar", () => {
  it("abre a primeira filial sem esperar e só consulta o código digitado depois da pausa", () => {
    const screen = mount(<BranchTeam />);
    expect(consulted).toEqual(["02"]);
    const field = () => screen.get(node => node.type === "input", "filial");

    for (const typed of ["1", "11", "110"]) {
      screen.change(field(), typed);
      vi.advanceTimersByTime(100);
    }
    expect(field().props.value).toBe("110");
    expect(consulted).toEqual(["02"]);

    vi.advanceTimersByTime(500);
    screen.render();
    expect(consulted).toEqual(["02", "110"]);
  });
});
