import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@/test/mini-react";
import { UnimedConfigurationManager } from "./unimed-configuration-manager";

vi.mock("react", async original => ({ ...(await original<typeof import("react")>()), ...(await import("@/test/mini-react")).reactHooks }));
vi.mock("react-hook-form", () => import("@/test/mini-form"));
vi.mock("./unimed-configuration-manager-sections", () => ({
  UnimedConfigurationAddonsSection: () => null,
  UnimedConfigurationCalculationSection: () => null,
  UnimedConfigurationEmailSection: () => null,
  UnimedConfigurationReasonsSection: () => null,
}));
vi.mock("./unimed-configuration-manager-unimed-configuration-plans-section", () => ({ UnimedConfigurationPlansSection: () => null }));
vi.mock("./unimed-configuration-manager-price-history", () => ({ UnimedConfigurationPriceHistory: () => null }));
vi.mock("./unimed-notice-toast", () => ({ UnimedNoticeToast: () => null }));

const server = vi.hoisted(() => ({ reloading: false, pending: Promise.resolve<unknown>(undefined) }));
vi.mock("@tanstack/react-query", () => ({
  useQueryClient: () => ({ getQueryData: () => undefined, setQueryData: () => undefined }),
  useQuery: ({ queryKey }: { queryKey: readonly string[] }) => ({
    data: queryKey[0] === "unimed-excel-devices" ? { devices: [], canIssueFullScope: false } : undefined,
    isFetching: queryKey[0] === "unimed" && server.reloading,
    isError: false,
    isPending: false,
    errorUpdatedAt: 0,
    refetch: async () => ({ isError: false }),
  }),
  useMutation: (options: { mutationFn: (sent: unknown) => Promise<unknown>; onSuccess?: (answer: unknown, sent: unknown) => void }) => ({
    isPending: false,
    mutate(sent: unknown) {
      server.pending = options.mutationFn(sent).then(answer => options.onSuccess?.(answer, sent));
    },
  }),
}));

const writeText = vi.fn();
beforeEach(() => {
  server.reloading = false;
  writeText.mockReset();
  vi.stubGlobal("navigator", { clipboard: { writeText } });
  vi.stubGlobal("fetch", async () => Response.json({ device: { id: "d1" }, token: "codigo-unico" }));
});
afterEach(() => vi.unstubAllGlobals());

async function issueCode() {
  const screen = mount(<UnimedConfigurationManager />);
  screen.click("Autorizar planilha");
  await server.pending;
  expect(screen.text()).toContain("codigo-unico");
  return screen;
}

describe("código da planilha de apoio", () => {
  it("continua na tela depois de salvar ou recarregar as configurações", async () => {
    const screen = await issueCode();
    server.reloading = true;
    expect(screen.text()).toContain("Carregando configurações");
    server.reloading = false;
    expect(screen.text()).toContain("codigo-unico");
  });

  it("avisa quando não dá para copiar, sem marcar como copiado", async () => {
    writeText.mockRejectedValue(new Error("negado"));
    const screen = await issueCode();
    screen.click("Copiar");
    await new Promise(resolve => setTimeout(resolve));
    expect(screen.text()).toContain("Não foi possível copiar");
    expect(screen.text()).not.toContain("Copiado");
  });
});
