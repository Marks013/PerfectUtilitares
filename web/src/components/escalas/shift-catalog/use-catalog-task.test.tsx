import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { mount } from "@/test/mini-react";
import { resetQueryClient } from "../shared/query-test-support";
import { useCatalogTask } from "./use-catalog-task";

vi.mock("react", async original => ({ ...(await original<typeof import("react")>()), ...(await import("@/test/mini-react")).reactHooks }));
vi.mock("@tanstack/react-query", () => import("../shared/query-test-support"));

let task: ReturnType<typeof useCatalogTask>;
function Probe() {
  task = useCatalogTask();
  return (
    <p>
      {task.busy}|{task.error}
    </p>
  );
}

function pending() {
  const calls: { signal: AbortSignal; resolve: (value: string) => void; reject: (cause: Error) => void }[] = [];
  const send = vi.fn((signal: AbortSignal) => new Promise<string>((resolve, reject) => calls.push({ signal, resolve, reject })));
  return { calls, send, started: () => vi.waitFor(() => expect(send).toHaveBeenCalled()) };
}

beforeEach(() => {
  resetQueryClient();
  vi.stubGlobal("window", new EventTarget());
});
afterEach(() => vi.unstubAllGlobals());

describe("corridas dos comandos do catálogo", () => {
  it("não envia um segundo comando durante o primeiro nem repete o que falhou", async () => {
    const screen = mount(<Probe />);
    const first = pending();
    const accept = vi.fn();
    const run = task.run("Gravando", first.send, accept);
    await first.started();
    expect(await task.run("Outro", first.send, accept)).toBe(false);
    expect(screen.text()).toBe("Gravando|");

    first.calls[0].reject(new Error("O catálogo mudou."));
    expect(await run).toBe(false);
    expect(screen.text()).toBe("|O catálogo mudou.");
    expect(first.send).toHaveBeenCalledTimes(1);
    expect(accept).not.toHaveBeenCalled();
  });

  it("descarta a resposta que chega depois de cancelar e não deixa que ela encerre o comando seguinte", async () => {
    const screen = mount(<Probe />);
    const first = pending();
    const second = pending();
    const accept = vi.fn();
    const cancelled = task.run("Primeiro", first.send, accept);
    await first.started();
    task.cancel();
    expect(first.calls[0].signal.aborted).toBe(true);
    expect(screen.text()).toContain("|Espera cancelada.");

    screen.render();
    const next = task.run("Segundo", second.send, accept);
    await second.started();
    first.calls[0].resolve("atrasada");
    expect(await cancelled).toBe(false);
    expect(screen.text()).toBe("Segundo|");
    expect(accept).not.toHaveBeenCalled();

    second.calls[0].resolve("atual");
    expect(await next).toBe(true);
    expect(accept).toHaveBeenCalledExactlyOnceWith("atual");
    expect(screen.text()).toBe("|");
  });

  it.each([
    ["o acesso é bloqueado", () => window.dispatchEvent(new Event("escalas:unlock-required"))],
    ["a tela é fechada", (screen: ReturnType<typeof mount>) => screen.update(<p />)],
  ])("interrompe o pedido em andamento quando %s", async (_case, leave) => {
    const screen = mount(<Probe />);
    const command = pending();
    const accept = vi.fn();
    const run = task.run("Gravando", command.send, accept);
    await command.started();
    leave(screen);
    expect(command.calls[0].signal.aborted).toBe(true);
    command.calls[0].resolve("atrasada");
    expect(await run).toBe(false);
    expect(accept).not.toHaveBeenCalled();
  });
});
