import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@/test/mini-react";
import { UnimedCalculationWorkspace } from "./unimed-calculation-workspace";

vi.mock("react", async original => ({ ...(await original<typeof import("react")>()), ...(await import("@/test/mini-react")).reactHooks }));
vi.mock("react-hook-form", () => import("@/test/mini-form"));
vi.mock("@tanstack/react-query", () => ({
  queryOptions: <T,>(options: T) => options,
  useQuery: () => ({ data: undefined, isFetching: false, isError: false, refetch: async () => undefined }),
  useMutation: () => ({ isPending: false, mutate: () => undefined, mutateAsync: async () => undefined, reset: () => undefined }),
}));
vi.mock("./unimed-calculation-movement-section", () => ({ UnimedCalculationMovementSection: () => null }));
vi.mock("./unimed-calculation-values-section", () => ({ UnimedCalculationValuesSection: () => null }));
vi.mock("./unimed-calculation-result-panel", () => ({ UnimedCalculationResultPanel: () => null }));
vi.mock("./unimed-calculation-feedback", () => ({ UnimedCalculationFeedback: () => null }));
vi.mock("./unimed-calculation-email", () => ({ UnimedCalculationEmailDialog: () => null, UnimedCalculationEmailPanel: () => null }));
vi.mock("./unimed-print-summary", () => ({ UnimedPrintSummary: () => null }));

beforeEach(() => vi.stubGlobal("window", { setTimeout, clearTimeout }));
afterEach(() => vi.unstubAllGlobals());

describe("Limpar formulário", () => {
  it("limpa também a busca de beneficiário", () => {
    const screen = mount(<UnimedCalculationWorkspace />);
    screen.change(
      screen.get(node => node.type === "input" && node.props.type === "search", "busca"),
      "Maria de Souza",
    );
    expect(screen.text()).toContain("Pesquisa identificada: nome");

    screen.click("Limpar formulário");

    expect(screen.text()).not.toContain("Pesquisa identificada");
  });
});
