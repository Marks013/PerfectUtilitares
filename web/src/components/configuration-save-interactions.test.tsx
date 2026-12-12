import { isValidElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { jornadaRuleSchema, type JornadaRuleFormInput } from "@/lib/jornada/rule-schema";
import { JornadaRulesManager } from "./jornada-rules-manager";
import { useUnimedConfigurationManagerController } from "./unimed/unimed-configuration-manager";
import type { ConfigurationResponse } from "./unimed/unimed-configuration-manager-model";
import { UnimedConfigurationManagerView } from "./unimed/unimed-configuration-manager-view";

const harness = vi.hoisted(() => ({
  slots: [] as unknown[],
  cursor: 0,
  values: null as JornadaRuleFormInput | null,
  pending: Promise.resolve<unknown>(undefined),
}));
vi.mock("react", async (original) => ({
  ...await original<typeof import("react")>(),
  useState<T>(initial: T | (() => T)) {
    const index = harness.cursor++;
    if (!(index in harness.slots)) {
      harness.slots[index] = typeof initial === "function" ? (initial as () => T)() : initial;
    }
    return [harness.slots[index], (next: T | ((current: T) => T)) => {
      harness.slots[index] = typeof next === "function"
        ? (next as (current: T) => T)(harness.slots[index] as T)
        : next;
    }] as const;
  },
  useRef<T>(initial: T) {
    const index = harness.cursor++;
    harness.slots[index] ??= { current: initial };
    return harness.slots[index];
  },
  useMemo: <T,>(read: () => T) => read(),
  useCallback: <T,>(callback: T) => callback,
  useEffect: vi.fn(),
}));
vi.mock("react-hook-form", () => ({
  useForm({ defaultValues }: { defaultValues: JornadaRuleFormInput }) {
    harness.values ??= structuredClone(defaultValues);
    return {
      watch: (key: keyof JornadaRuleFormInput) => harness.values?.[key],
      getValues: () => harness.values,
      reset: (values: JornadaRuleFormInput) => {
        harness.values = structuredClone(values);
      },
      register: () => ({}),
      formState: { errors: {} },
      handleSubmit: (submit: (values: unknown) => void) => () =>
        submit(jornadaRuleSchema.parse(harness.values)),
    };
  },
}));
vi.mock("@tanstack/react-query", () => ({
  useMutation<T, R>({ mutationFn, onSuccess }: {
    mutationFn: (variables: T) => Promise<R>;
    onSuccess: (result: R, variables: T) => void;
  }) {
    return {
      mutate(variables: T) {
        harness.pending = mutationFn(variables).then((result) => onSuccess(result, variables));
      },
    };
  },
}));

type ElementProps = {
  children?: ReactNode;
  disabled?: boolean;
  onClick?: () => void;
  onSubmit?: () => void;
};

function elements(node: ReactNode, tag: string): ElementProps[] {
  if (Array.isArray(node)) return node.flatMap((item) => elements(item, tag));
  if (!isValidElement<ElementProps>(node)) return [];
  const nested = elements(node.props.children, tag);
  return node.type === tag ? [node.props, ...nested] : nested;
}

function text(node: ReactNode): string {
  if (Array.isArray(node)) return node.map(text).join("");
  if (isValidElement<ElementProps>(node)) return text(node.props.children);
  return typeof node === "string" ? node : "";
}

function button(node: ReactNode, name: string, index = 0) {
  const control = elements(node, "button")
    .filter(({ children }) => text(children).trim() === name)[index];
  if (!control) throw new Error(`Botão ausente: ${name} (${index})`);
  return control;
}

const read = vi.fn<typeof fetch>();

beforeEach(() => {
  harness.cursor = 0;
  harness.slots.length = 0;
  harness.values = null;
  read.mockReset();
  vi.stubGlobal("fetch", read);
});
afterEach(() => vi.unstubAllGlobals());

const rule = {
  id: "a", nome: "Regra A", duracaoMinutos: 480, horasSemanais: 44,
  horasMensais: 220, intervaloMin: 60, intervaloMax: 120,
  limitePeriodoMinutos: 240, diasValidos: ["util" as const], active: true,
  createdAt: "2026-08-01", updatedAt: "2026-08-01",
};

function renderRules() {
  harness.cursor = 0;
  return JornadaRulesManager({
    canManage: true,
    initialRules: [rule, { ...rule, id: "b", nome: "Regra B" }],
  });
}

describe("Jornada rule save ownership", () => {
  it.each([
    { change: "another rule", nextId: "b" },
    { change: "the same rule", nextId: "a" },
  ])("preserves later edits to $change", async ({ nextId }) => {
    let respond!: (response: Response) => void;
    read.mockImplementationOnce(() => new Promise((resolve) => { respond = resolve; }));
    button(renderRules(), "Editar", 0).onClick?.();
    elements(renderRules(), "form")[0].onSubmit?.();
    expect(read).toHaveBeenCalledWith("/api/jornada/regras/a", expect.objectContaining({ method: "PATCH" }));
    if (nextId === "b") button(renderRules(), "Editar", 1).onClick?.();
    if (!harness.values) throw new Error("Formulário ausente");
    harness.values.nome = "Edição ainda não salva";
    respond(Response.json({ ...rule, nome: "A salva" }));
    await harness.pending;

    const current = renderRules();
    expect(text(current)).toContain("A salva");
    expect(harness.values.nome).toBe("Edição ainda não salva");
    read.mockResolvedValueOnce(Response.json({ ...rule, id: nextId, nome: harness.values.nome }));
    elements(current, "form")[0].onSubmit?.();
    await harness.pending;
    expect(read).toHaveBeenLastCalledWith(
      `/api/jornada/regras/${nextId}`,
      expect.objectContaining({ body: expect.stringContaining("Edição ainda não salva") }),
    );
    expect(harness.values.nome).toBe("");
  });
});

const unimed: ConfigurationResponse = {
  ageBrackets: [{ code: "ALL", label: "Todas", minAge: 0, maxAge: null, sortOrder: 1 }],
  planPrices: [{
    planCode: "UNIFIED", ageBracketCode: "ALL", companyAmount: "100.00",
    employeeAmount: "80.00", validFrom: "2026-08-01", validTo: null,
  }],
  addonPrices: [],
  reasons: [{ code: 1, label: "Desligamento", documentKind: "NONE" }],
  priceHistory: [],
  billing: { closure: "OPEN", closingDay: null, validFrom: "2026-08-01", validTo: null },
  rules: { annualAdjustmentPercent: 10, differencePercent: 5, validFrom: "2026-08-01", validTo: null },
  email: { enabled: true, recipients: ["unimed@example.test"], subjectTemplate: "Unimed" },
};

function renderController<T>(controller: () => T) {
  harness.cursor = 0;
  return controller();
}

const renderUnimed = () => renderController(useUnimedConfigurationManagerController);

describe("Unimed configuration save feedback", () => {
  it("confirms both operations after a successful save and reload", async () => {
    read.mockResolvedValueOnce(Response.json(unimed));
    await renderUnimed().loadConfiguration();
    read.mockResolvedValueOnce(Response.json({ validFrom: "2026-08-01" }));
    read.mockResolvedValueOnce(Response.json(unimed));
    await renderUnimed().saveConfiguration();
    expect(renderUnimed().feedback).toEqual({
      type: "success",
      message: "Configurações salvas e recarregadas.",
    });
    expect(renderUnimed().savedReloadPending).toBe(false);
  });

  it("reports a saved configuration with a failed reload and retries only the GET", async () => {
    read.mockResolvedValueOnce(Response.json(unimed));
    await renderUnimed().loadConfiguration();
    read.mockResolvedValueOnce(Response.json({ validFrom: "2026-08-01" }));
    read.mockResolvedValueOnce(Response.json({ error: { message: "Indisponível" } }, { status: 503 }));
    await renderUnimed().saveConfiguration();
    const pending = renderUnimed();
    const view = UnimedConfigurationManagerView({ model: pending });
    expect(pending.feedback).toBeNull();
    expect(text(view)).toContain("Configurações salvas, mas não foi possível atualizar a tela.");
    expect(button(view, "Salvar configurações").disabled).toBe(true);
    await pending.saveConfiguration();
    expect(read).toHaveBeenCalledTimes(3);

    read.mockResolvedValueOnce(Response.json(unimed));
    button(view, "Recarregar").onClick?.();
    await vi.waitFor(() => expect(renderUnimed().savedReloadPending).toBe(false));
    expect(read.mock.calls.map(([, init]) => init?.method ?? "GET")).toEqual(["GET", "PUT", "GET", "GET"]);
  });
});
