import { isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Field } from "./controls";
import { HolidayWorkHours } from "./holiday-work-hours";

const hooks = vi.hoisted(() => ({
  simulated: false, cursor: 0, slots: [] as unknown[],
  mounted: false, cleanup: undefined as (() => void) | undefined,
}));
vi.mock("react", async original => {
  const react = await original<typeof import("react")>();
  return {
    ...react,
    useState<T>(initial: T) {
      // biome-ignore lint/correctness/useHookAtTopLevel: static output uses real React; handlers use stable simulated slots.
      if (!hooks.simulated) return react.useState(initial);
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = initial;
      return [hooks.slots[index] as T, (value: T) => { hooks.slots[index] = value; }] as const;
    },
    useRef<T>(initial: T) {
      // biome-ignore lint/correctness/useHookAtTopLevel: retain the in-flight request ref across simulated renders.
      if (!hooks.simulated) return react.useRef(initial);
      const index = hooks.cursor++;
      if (!(index in hooks.slots)) hooks.slots[index] = { current: initial };
      return hooks.slots[index] as { current: T };
    },
    useId() {
      // biome-ignore lint/correctness/useHookAtTopLevel: actual Field labels are rendered by React SSR.
      if (!hooks.simulated) return react.useId();
      return "holiday-hours-test";
    },
    useCallback<T>(callback: T) { return callback; },
    useEffect(effect: import("react").EffectCallback) {
      if (!hooks.simulated || hooks.mounted) return;
      hooks.mounted = true;
      hooks.cleanup = effect() || undefined;
    },
  };
});

const scope = { workspaceId: "draft1", revision: 8, employeeId: "enc1", date: "2026-12-25" };
type Category = "ENC" | "EMPLOYEE";
const entries = [{ date: scope.date, employeeId: scope.employeeId, category: "ENC" as Category, workedMinutes: 90 as number | null, punches: null, version: 2 }];
const data = { canEdit: true, days: [{ date: scope.date, label: "Natal", entryAllowed: true,
  employees: [{ id: scope.employeeId, name: "Pessoa ENC", category: "ENC" as Category }] }], entries };
const fetcher = vi.fn<typeof fetch>();
const onSaved = vi.fn();
type ElementProps = {
  label?: string;
  value?: string;
  children?: ReactNode;
  disabled?: boolean;
  onChange?: (event: { currentTarget: { value: string } }) => void;
  onClick?: () => void;
  onSubmit?: (event: { preventDefault: () => void }) => void;
};

function body() {
  hooks.cursor = 0;
  const element = HolidayWorkHours({ ...scope, onSaved });
  hooks.simulated = true;
  try { return Reflect.apply(element.type, undefined, [element.props]) as ReactNode; }
  finally { hooks.simulated = false; }
}

function nodes(value: ReactNode): ReactElement<ElementProps>[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!isValidElement<ElementProps>(value)) return [];
  return [value, ...nodes(value.props.children)];
}

function button(label: string) {
  const result = nodes(body()).find(node => node.type === "button" && node.props.children === label)?.props;
  if (!result) throw Error(`Botão ausente: ${label}`);
  return result;
}

function field(label: string) {
  const element = nodes(body()).find(node => node.type === Field && node.props.label === label) as
    ReactElement<Parameters<typeof Field>[0]> | undefined;
  if (!element) throw Error(`Campo ausente: ${label}`);
  const input = element.props.children("test", {});
  if (!isValidElement<ElementProps>(input)) throw Error(`Controle ausente: ${label}`);
  return input.props;
}

function change(label: string, value: string) {
  const control = field(label);
  if (!control.onChange) throw Error(`Campo sem edição: ${label}`);
  control.onChange({ currentTarget: { value } });
}

function submit() {
  const form = nodes(body()).find(node => node.type === "form");
  if (!form?.props.onSubmit) throw Error("Formulário ausente.");
  form.props.onSubmit({ preventDefault: vi.fn() });
}

const markup = () => renderToStaticMarkup(body());

async function open(result = data) {
  fetcher.mockResolvedValueOnce(Response.json(result));
  body();
  await vi.waitFor(() => expect(markup()).toContain("Pessoa ENC"));
}

beforeEach(() => {
  hooks.mounted = false;
  hooks.slots = [];
  hooks.cleanup = undefined;
  onSaved.mockReset();
  fetcher.mockReset();
  vi.stubGlobal("fetch", fetcher);
});
afterEach(() => {
  hooks.cleanup?.();
  vi.unstubAllGlobals();
});

describe("horas trabalhadas no feriado da grade", () => {
  it("carrega pela revisão selecionada e salva só o total declarado", async () => {
    await open();
    expect(fetcher).toHaveBeenCalledWith("/api/escalas/holiday-work-hours?id=draft1&revision=8", expect.objectContaining({ cache: "no-store" }));
    expect(markup()).toContain("Categoria do lançamento: <strong>ENC</strong>");
    expect(markup()).toContain("Total registrado: <strong>01:30</strong>");
    change("Total trabalhado", "06:30");
    fetcher.mockResolvedValueOnce(Response.json({ ...data, entries: [{ ...entries[0], workedMinutes: 390, version: 3 }] }));
    submit();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith({ category: "ENC", workedMinutes: 390 }));
    expect(fetcher).toHaveBeenLastCalledWith("/api/escalas/holiday-work-hours", expect.objectContaining({
      body: JSON.stringify({ id: scope.workspaceId, revision: 8, date: scope.date, employeeId: scope.employeeId,
        expectedVersion: 2, value: { mode: "TOTAL", total: "06:30" } }),
    }));
    expect(markup()).toContain("Horas registradas para o relatório de 21 a 20: 06:30.");
    expect(fetcher).toHaveBeenCalledTimes(2);
  });

  it("rejeita marcações fora de ordem e grava as quatro marcações em ordem", async () => {
    await open({ ...data, entries: [] });
    change("Como informar", "PUNCHES");
    change("Entrada", "08:00");
    change("Saída para intervalo", "12:00");
    change("Retorno do intervalo", "11:00");
    change("Saída final", "16:00");
    submit();
    expect(markup()).toContain("Preencha as quatro marcações em ordem");
    expect(fetcher).toHaveBeenCalledTimes(1);
    change("Retorno do intervalo", "14:00");
    const punches = ["08:00", "12:00", "14:00", "16:00"];
    fetcher.mockResolvedValueOnce(Response.json({ ...data, entries: [{ ...entries[0], workedMinutes: 360, version: 1, punches }] }));
    submit();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith({ category: "ENC", workedMinutes: 360 }));
    expect(fetcher).toHaveBeenLastCalledWith("/api/escalas/holiday-work-hours", expect.objectContaining({
      body: JSON.stringify({ id: scope.workspaceId, revision: 8, date: scope.date, employeeId: scope.employeeId,
        expectedVersion: null, value: { mode: "PUNCHES", punches } }),
    }));
  });

  it("guarda o valor digitado em conflito e somente renova a versão após conferência explícita", async () => {
    await open();
    change("Total trabalhado", "06:00");
    fetcher.mockResolvedValueOnce(Response.json({ error: { code: "STALE", message: "Outro lançamento alterou este registro." } }, { status: 409 }));
    submit();
    await vi.waitFor(() => expect(markup()).toContain("O que você digitou foi mantido"));
    expect(field("Total trabalhado").value).toBe("06:00");
    expect(button("Salvar horas").disabled).toBe(true);
    expect(fetcher).toHaveBeenCalledTimes(2);
    fetcher.mockResolvedValueOnce(Response.json({ ...data, entries: [{ ...entries[0], workedMinutes: 120, version: 3 }] }));
    button("Conferir registro atual").onClick?.();
    await vi.waitFor(() => expect(button("Salvar horas").disabled).toBe(false));
    expect(field("Total trabalhado").value).toBe("06:00");
    expect(markup()).toContain("Total registrado: <strong>02:00</strong>");
    expect(fetcher).toHaveBeenCalledTimes(3);
  });

  it("não mostra controles de escrita quando a revisão é somente de consulta", async () => {
    await open({ ...data, canEdit: false });
    expect(markup()).toContain("Disponível somente para consulta");
    expect(markup()).not.toContain("Salvar horas");
    expect(markup()).not.toContain("Remover lançamento");
  });

  it("não oferece escrita quando a resposta não inclui a pessoa na data da célula", async () => {
    fetcher.mockResolvedValueOnce(Response.json({ ...data, entries: [],
      days: [{ ...data.days[0], employees: [{ id: "enc2", name: "Outra pessoa", category: "ENC" }] }] }));
    body();
    await vi.waitFor(() => expect(markup()).toContain("Não é possível lançar horas para este colaborador neste feriado."));
    expect(markup()).not.toContain("Salvar horas");
    expect(markup()).not.toContain("01:30");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("marca trabalho para colaborador sem campos, carga horária ou horário fictício", async () => {
    const employeeData = { ...data, entries: [],
      days: [{ ...data.days[0], employees: [{ ...data.days[0].employees[0], category: "EMPLOYEE" as const }] }] };
    await open(employeeData);
    expect(markup()).toContain("Categoria do lançamento: <strong>Colaborador</strong>");
    expect(markup()).not.toContain("Total trabalhado");
    expect(markup()).not.toContain("Quatro marcações");
    expect(button("Marcar trabalho").disabled).toBe(false);
    fetcher.mockResolvedValueOnce(Response.json({ ...employeeData, entries: [{ ...entries[0], workedMinutes: null, category: "EMPLOYEE" }] }));
    submit();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith({ category: "EMPLOYEE", workedMinutes: null }));
    expect(markup()).toContain("Trabalho registrado, sem horas informadas.");
    expect(fetcher).toHaveBeenLastCalledWith("/api/escalas/holiday-work-hours", expect.objectContaining({
      body: JSON.stringify({ id: scope.workspaceId, revision: 8, date: scope.date, employeeId: scope.employeeId,
        expectedVersion: null, value: { mode: "MARKED" } }),
    }));
    expect(markup()).not.toContain("Marcar trabalho");
    expect(markup()).toContain("Remover lançamento");
    button("Remover lançamento").onClick?.();
    fetcher.mockResolvedValueOnce(Response.json(employeeData));
    button("Confirmar remoção").onClick?.();
    await vi.waitFor(() => expect(onSaved).toHaveBeenLastCalledWith(null));
    expect(onSaved).toHaveBeenCalledTimes(2);
    expect(fetcher).toHaveBeenLastCalledWith("/api/escalas/holiday-work-hours", expect.objectContaining({
      body: JSON.stringify({ id: scope.workspaceId, revision: 8, date: scope.date, employeeId: scope.employeeId,
        expectedVersion: 2, value: null }),
    }));
  });

  it("preserva a categoria ENC de um lançamento anterior sem oferecer horas ao colaborador atual", async () => {
    await open({ ...data, days: [{ ...data.days[0], employees: [{ ...data.days[0].employees[0], category: "EMPLOYEE" }] }] });
    expect(markup()).toContain("Categoria do lançamento: <strong>ENC</strong>");
    expect(markup()).toContain("Total registrado: <strong>01:30</strong>");
    expect(markup()).toContain("Remova o lançamento anterior");
    expect(markup()).not.toContain("Quatro marcações");
    expect(markup()).not.toContain("Salvar horas");
    expect(markup()).not.toContain("Marcar trabalho");
    submit();
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("mostra lançamentos existentes, mas não permite alterá-los quando o feriado não autoriza", async () => {
    await open({ ...data, days: [{ ...data.days[0], entryAllowed: false }] });
    expect(markup()).toContain("O cadastro deste feriado não permite lançamentos.");
    expect(markup()).toContain("Total registrado: <strong>01:30</strong>");
    expect(markup()).not.toContain("Salvar horas");
    expect(markup()).not.toContain("Remover lançamento");
    expect(markup()).toContain("Trabalho no feriado");
    expect(fetcher).toHaveBeenCalledTimes(1);
  });

  it("remove o lançamento somente após confirmação explícita", async () => {
    await open();
    button("Remover lançamento").onClick?.();
    expect(markup()).toContain("As marcações da escala continuam como estão.");
    submit();
    expect(fetcher).toHaveBeenCalledTimes(1);
    fetcher.mockResolvedValueOnce(Response.json({ ...data, entries: [] }));
    button("Confirmar remoção").onClick?.();
    await vi.waitFor(() => expect(onSaved).toHaveBeenCalledExactlyOnceWith(null));
    expect(markup()).toContain("Lançamento removido.");
  });

  it("descarta resposta de gravação após fechar ou trocar o editor da célula", async () => {
    await open();
    let resolve!: (response: Response) => void;
    fetcher.mockReturnValueOnce(new Promise<Response>(done => { resolve = done; }));
    change("Total trabalhado", "06:00");
    submit();
    hooks.cleanup?.();
    resolve(Response.json({ ...data, entries: [{ ...entries[0], workedMinutes: 360, version: 3 }] }));
    await Promise.resolve();
    expect(fetcher.mock.calls.at(-1)?.[1]?.signal?.aborted).toBe(true);
    expect(onSaved).not.toHaveBeenCalled();
  });
});
