import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { renderToStaticMarkup } from "react-dom/server";
import type { EscalaInput, EscalaWorkspace } from "@/lib/escalas/types";
import type { EscalaCandidateReceipt } from "@/lib/escalas/solver/candidate-reference";
import type { GeneratedProposal } from "./generated-proposal";
import { newEmployee, newInput } from "./workspace-model";
import { useEscalasWorkspace } from "./use-escalas-workspace";
import { EscalaAccessProvider } from "../access-context";
import { resetQueryClient } from "../shared/query-test-support";
import type { EscalaClientAccess } from "@/lib/escalas/access/access-view";
import type { EscalaWorkspaceAccessMetadata } from "@/lib/escalas/access/access-contracts";

vi.mock("@tanstack/react-query", () => import("../shared/query-test-support"));

// Run the real hook, queue, requests and generation helper with stateful hook primitives.
// This exercises async lifecycles without installing a DOM/browser test dependency.
const hooks = vi.hoisted(() => ({
  slots: [] as unknown[],
  deps: [] as (readonly unknown[] | undefined)[],
  cursor: 0,
  changed: false,
  effects: [] as (() => void)[],
  cleanup: [] as ((() => void) | undefined)[],
}));
vi.mock("react", async importOriginal => {
  const actual = await importOriginal<typeof import("react")>();
  const changed = (slot: number, deps?: readonly unknown[]) =>
    !deps || !hooks.deps[slot] || deps.length !== hooks.deps[slot]?.length || deps.some((value, index) => !Object.is(value, hooks.deps[slot]?.[index]));
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const slot = hooks.cursor++;
      if (!(slot in hooks.slots)) hooks.slots[slot] = typeof initial === "function" ? (initial as () => T)() : initial;
      return [
        hooks.slots[slot] as T,
        (next: T | ((previous: T) => T)) => {
          hooks.slots[slot] = typeof next === "function" ? (next as (previous: T) => T)(hooks.slots[slot] as T) : next;
          hooks.changed = true;
        },
      ];
    },
    useRef<T>(initial: T) {
      const slot = hooks.cursor++;
      if (!(slot in hooks.slots)) hooks.slots[slot] = { current: initial };
      return hooks.slots[slot];
    },
    useCallback<T>(callback: T, deps: readonly unknown[]) {
      const slot = hooks.cursor++;
      if (changed(slot, deps)) {
        hooks.slots[slot] = callback;
        hooks.deps[slot] = deps;
      }
      return hooks.slots[slot];
    },
    useEffect(effect: () => unknown, deps?: readonly unknown[]) {
      const slot = hooks.cursor++;
      if (changed(slot, deps)) {
        hooks.deps[slot] = deps;
        hooks.effects.push(() => {
          hooks.cleanup[slot]?.();
          const cleanup = effect();
          hooks.cleanup[slot] = typeof cleanup === "function" ? (cleanup as () => void) : undefined;
        });
      }
    },
  };
});

const validation = { valid: true, readyToPublish: false, issues: [], summaries: [], minimumCoverageMargin: null };
function workspace(id = "plan-08", branch = "08"): EscalaWorkspace {
  const input = newInput(branch, "Filial sintética", "2026-12", 42);
  input.policy.limitContinuousWorkBlocks = false;
  input.employees = [
    { ...newEmployee(42, "day"), id: "person", registration: "1", name: "Pessoa sintética", sector: "Caixa", role: "Operador", activeFrom: "2020-01-01" },
  ];
  input.shifts = [
    {
      id: "day",
      name: "Dia",
      segments: [
        { start: 480, end: 720, kind: "WORK" },
        { start: 720, end: 840, kind: "BREAK" },
        { start: 840, end: 1104, kind: "WORK" },
      ],
    },
  ];
  input.assignments = [{ employeeId: "person", date: "2026-12-01", kind: "OFF" }];
  return { id, revision: 2, status: "DRAFT", input, validation, canEdit: true, canPublish: true, updatedAt: "2026-11-14T00:00:00Z" };
}
function candidate(source: EscalaWorkspace, sequence: number): GeneratedProposal {
  const proposalInput = structuredClone(source.input);
  if (proposalInput.generationMode !== "HOURS_ONLY") proposalInput.assignments = [{ employeeId: "person", date: "2026-12-01", kind: "WORK", shiftId: "day" }];
  const candidateReceipt: EscalaCandidateReceipt = {
    version: 1,
    workspaceId: source.id,
    revision: source.revision,
    issuedAt: Date.now(),
    expiresAt: Date.now() + 60_000,
    baseHash: "base",
    contextHash: "context",
    inputHash: `candidate-${sequence}`,
    signature: `opaque-private-${sequence}`,
  };
  return {
    result: { status: "FEASIBLE", assignments: proposalInput.assignments, message: "Proposta", wallTimeSeconds: 1 },
    proposalInput,
    validation,
    candidateReceipt,
    proposalProof: `opaque-application-proof-${sequence}`,
  };
}
function deferred<T>() {
  let resolve: (value: T) => void = () => {
    throw new Error("Deferred not initialized");
  };
  let reject: (cause: unknown) => void = () => {
    throw new Error("Deferred not initialized");
  };
  const promise = new Promise<T>((yes, no) => {
    resolve = yes;
    reject = no;
  });
  return { promise, resolve, reject };
}
type Reply = { status: number; body: unknown };
let current: ReturnType<typeof useEscalasWorkspace>;
let sources: Map<string, EscalaWorkspace>;
let calls: Record<string, unknown>[];
let generation: (body: Record<string, unknown>, sequence: number) => Promise<Reply>;
let count: number;
let pendingSave: Promise<Reply> | null;
let pendingSync: Promise<Reply> | null;
const workforcePreview = {
  proof: "workforce-review-proof",
  addedEmployees: 1,
  removedEmployees: 0,
  updatedEmployees: 2,
  addedAbsences: 0,
  removedAbsences: 1,
  changedDays: 3,
  pendingDays: 2,
};
let createReply: Reply;
let indexPlans: EscalaWorkspace[] | null;
let reads: Array<string | null>;
/** Segura a leitura de um planejamento (ou da lista, com null) para testar respostas atrasadas. */
let pendingReads: Map<string | null, Promise<Reply>>;
let access: EscalaClientAccess | null;

function Harness() {
  current = useEscalasWorkspace();
  return null;
}
function render() {
  hooks.cursor = 0;
  hooks.changed = false;
  renderToStaticMarkup(
    <EscalaAccessProvider value={access}>
      <Harness />
    </EscalaAccessProvider>,
  );
  const effects = hooks.effects.splice(0);
  for (const effect of effects) effect();
}
async function settle() {
  for (let index = 0; index < 50; index++) {
    if (hooks.changed) render();
    await Promise.resolve();
  }
  if (hooks.changed) render();
}
async function open(id = "plan-08") {
  current.open(id);
  await settle();
}
async function generate() {
  current.generate();
  await settle();
}
async function remountAccessScope() {
  for (const cleanup of hooks.cleanup) cleanup?.();
  hooks.slots = [];
  hooks.deps = [];
  hooks.cleanup = [];
  hooks.effects = [];
  hooks.cursor = 0;
  hooks.changed = false;
  render();
  await settle();
}
function generations() {
  return calls.filter(body => body.action === "GENERATE");
}

beforeEach(async () => {
  resetQueryClient();
  hooks.slots = [];
  hooks.deps = [];
  hooks.cleanup = [];
  hooks.effects = [];
  hooks.cursor = 0;
  hooks.changed = false;
  access = { channel: "ACCOUNT", recoveryScope: "a".repeat(64), roleLabel: "Administrador", administrator: true, allBranches: true, branches: [] };
  vi.useFakeTimers();
  vi.setSystemTime(new Date("2026-11-14T10:00:00Z"));
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("sessionStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
  vi.stubGlobal("localStorage", { getItem: vi.fn(() => null), setItem: vi.fn(), removeItem: vi.fn() });
  sources = new Map([
    ["plan-08", workspace()],
    ["plan-07", workspace("plan-07", "07")],
  ]);
  calls = [];
  count = 0;
  pendingSave = null;
  pendingSync = null;
  indexPlans = null;
  reads = [];
  pendingReads = new Map();
  createReply = { status: 409, body: { error: { code: "ESCALA_ALREADY_EXISTS", message: "Detalhe privado do servidor" } } };
  generation = async (body, sequence) => {
    const source = sources.get(String(body.id));
    if (!source) throw new Error("Unknown synthetic workspace");
    return { status: 200, body: candidate(source, sequence) };
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (url: string, init?: RequestInit) => {
      let reply: Reply;
      if (!init?.method) {
        const id = new URL(url, "https://synthetic.invalid").searchParams.get("id");
        reads.push(id);
        const held = pendingReads.get(id);
        pendingReads.delete(id);
        reply = held
          ? await held
          : {
              status: 200,
              body: url.includes("/export")
                ? { downloaded: true }
                : id
                  ? sources.get(id)
                  : { workspaces: indexPlans ?? [...sources.values()], canCreate: true },
            };
      } else {
        const body = JSON.parse(String(init.body)) as Record<string, unknown>;
        calls.push(body);
        if (body.action === "CREATE" || body.action === "CREATE_MONTH") reply = createReply;
        else if (body.action === "GENERATE" || body.action === "UPGRADE_CALENDAR") reply = await generation(body, ++count);
        else if (body.action === "SAVE") {
          const previous = sources.get(String(body.id));
          if (!previous) throw new Error("Unknown synthetic workspace");
          if (pendingSave) reply = await pendingSave;
          else {
            const saved = { ...previous, revision: previous.revision + 1, input: structuredClone(body.input as EscalaInput) };
            sources.set(saved.id, saved);
            reply = { status: 200, body: saved };
          }
        } else if (body.action === "PREVIEW_WORKFORCE_SYNC") {
          const previous = sources.get(String(body.id));
          if (!previous || previous.revision !== body.expectedRevision) throw new Error("Unexpected workforce preview target");
          reply = { status: 200, body: { preview: workforcePreview } };
        } else if (body.action === "SYNC_WORKFORCE") {
          const previous = sources.get(String(body.id));
          if (!previous || previous.revision !== body.expectedRevision || body.previewProof !== workforcePreview.proof) {
            throw new Error("Unexpected workforce sync target or proof");
          }
          if (pendingSync) reply = await pendingSync;
          else {
            const saved = { ...previous, revision: previous.revision + 1, workforce: { needsSync: false } };
            sources.set(saved.id, saved);
            reply = { status: 200, body: saved };
          }
        } else if (body.action === "APPLY_PROPOSAL") {
          const previous = sources.get(String(body.id));
          if (!previous) throw new Error("Unknown synthetic workspace");
          const saved = { ...previous, revision: previous.revision + 1, input: structuredClone(body.input as EscalaInput) };
          sources.set(saved.id, saved);
          reply = { status: 200, body: saved };
        } else
          reply = {
            status: 200,
            body: {
              operationId: "a3dfb1bc-a1d3-4fe8-aab9-3d527490a62c",
              state: body.action === "CANCEL_GENERATION" ? "CANCELLED" : "CREATED",
              expiresAt: "2026-11-15T10:00:00Z",
            },
          };
      }
      return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, headers: new Headers(), json: async () => structuredClone(reply.body) };
    }),
  );
  render();
  await settle();
  await open();
});
afterEach(() => {
  for (const cleanup of hooks.cleanup) cleanup?.();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

function januaryBig() {
  const saved = workspace("january-big", "06");
  saved.revision = 5;
  Object.assign(saved.input, {
    branchName: "BIG",
    startDate: "2027-01-01",
    endDate: "2027-01-31",
    visibleMonth: "2027-01",
    assignments: [{ employeeId: "person", date: "2027-01-04", kind: "OFF" }],
  });
  sources.set(saved.id, saved);
  return saved;
}

it("keeps the automatic opening preview separate from a manually requested proposal", async () => {
  const saved = januaryBig();
  saved.input.needsRegeneration = true;
  await open(saved.id);
  expect(current.generated?.automatic).toBe(true);
  expect(current.generated?.candidateReceipt?.workspaceId).toBe(saved.id);
  expect(generations()).toHaveLength(1);
  expect(calls.some(({ action }) => action === "APPLY_PROPOSAL" || action === "SAVE")).toBe(false);

  current.dismissProposals();
  await settle();
  expect(current.generated).toBeNull();
  await generate();
  expect(current.generated?.automatic).toBeUndefined();
  expect(current.generated?.candidateReceipt?.workspaceId).toBe(saved.id);
  expect(generations()).toHaveLength(2);
});

it("applies the first proposal of a planning just created without asking for confirmation", async () => {
  const saved = januaryBig();
  saved.input.needsRegeneration = true;
  createReply = { status: 200, body: saved };
  generation = async (_body, sequence) => {
    const proposal = candidate(saved, sequence);
    proposal.proposalInput.assignments = [{ employeeId: "person", date: "2027-01-04", kind: "WORK", shiftId: "day" }];
    return { status: 200, body: proposal };
  };
  current.createMonth("06", "2027-01");
  await settle();
  expect(calls.map(call => call.action)).toEqual(["CREATE_MONTH", "START_GENERATION", "GENERATE", "APPLY_PROPOSAL"]);
  expect(calls.at(-1)).toMatchObject({ id: saved.id, expectedRevision: 5, proposalProof: "opaque-application-proof-1" });
  expect(current.workspace?.revision).toBe(6);
  expect(current.generated).toBeNull();
  expect(current.busy).toBe("");
  expect(current.notice).toContain("Proposta aplicada e salva na revisão 6");
});

it("keeps the confirmation when the month already existed", async () => {
  const saved = januaryBig();
  saved.input.needsRegeneration = true;
  createReply = { status: 200, body: { ...saved, openedExisting: true } };
  current.createMonth("06", "2027-01");
  await settle();
  expect(calls.map(call => call.action)).toEqual(["CREATE_MONTH", "START_GENERATION", "GENERATE"]);
  expect(current.generated?.automatic).toBe(true);
  expect(current.workspace?.revision).toBe(5);
});

it("opens the exact saved branch and period after a duplicate create response", async () => {
  const saved = januaryBig();
  const near = { ...saved, id: "near", input: { ...saved.input, startDate: "2026-12-27" } };
  const otherBranch = { ...saved, id: "other", input: { ...saved.input, branchCode: "07" } };
  indexPlans = [near, otherBranch, saved];
  reads = [];
  current.create(newInput("006", "BIG", "2027-01", 40));
  await settle();
  expect(reads).toEqual([null, saved.id]);
  expect(calls.map(call => call.action)).toEqual(["CREATE"]);
  expect(current.workspace).toEqual(saved);
  expect(current.error).toBe("");
  expect(current.notice).toContain("Planejamento existente aberto");
});

it("offers the selector instead of guessing if the refreshed list has multiple exact matches", async () => {
  const saved = januaryBig();
  indexPlans = [saved, { ...saved, id: "duplicate" }];
  reads = [];
  current.create(newInput("06", "BIG", "2027-01", 40));
  await settle();
  expect(reads).toEqual([null]);
  expect(current.workspace?.id).toBe("plan-08");
  expect(current.problem).toMatchObject({ action: "select-plan", actionLabel: "Selecionar planejamento existente" });
});

it("requires the authorized GET to confirm the same period before opening a duplicate", async () => {
  const saved = januaryBig();
  indexPlans = [{ ...saved, input: { ...saved.input } }];
  saved.input.branchCode = "07";
  reads = [];
  current.create(newInput("06", "BIG", "2027-01", 40));
  await settle();
  expect(reads).toEqual([null, saved.id]);
  expect(current.workspace?.id).toBe("plan-08");
  expect(current.problem?.action).toBe("select-plan");
});

it("keeps the saved January roster through a preview conflict and requires a fresh confirmation", async () => {
  const saved = januaryBig();
  saved.workforce = { needsSync: true };
  const rejected = deferred<Reply>();
  pendingSync = rejected.promise;
  await open(saved.id);
  expect(current.workspace).toEqual(saved);
  expect(calls).toHaveLength(0);
  expect(current.busy).toBe("");
  current.previewWorkforceUpdate();
  await settle();
  expect(current.workforcePreview).toMatchObject(workforcePreview);
  expect(calls.map(call => call.action)).toEqual(["PREVIEW_WORKFORCE_SYNC"]);
  current.applyWorkforceUpdate();
  await settle();
  expect(current.busy).not.toBe("");

  rejected.resolve({ status: 409, body: { error: { code: "ESCALA_WORKFORCE_PREVIEW_STALE", message: "Detalhe privado do servidor" } } });
  await settle();
  expect(current.workspace).toEqual(saved);
  expect(current.input?.assignments).toEqual(saved.input.assignments);
  expect(current.busy).toBe("");
  expect(current.error).toBe("");
  expect(current.problem).toMatchObject({
    tone: "warning",
    action: "reload",
    actionLabel: "Conferir revisão atual",
    diagnostic: { operation: "Atualizar somente o necessário", code: "ESCALA_WORKFORCE_PREVIEW_STALE" },
  });
  expect(current.workforcePreview).toBeNull();
  expect(current.canEdit).toBe(false);

  pendingSync = null;
  sources.set(saved.id, { ...saved, revision: 6 });
  await open(saved.id);
  current.previewWorkforceUpdate();
  await settle();
  current.applyWorkforceUpdate();
  await settle();
  expect(calls.map(({ action, id, expectedRevision }) => [action, id, expectedRevision])).toEqual([
    ["PREVIEW_WORKFORCE_SYNC", saved.id, 5],
    ["SYNC_WORKFORCE", saved.id, 5],
    ["PREVIEW_WORKFORCE_SYNC", saved.id, 6],
    ["SYNC_WORKFORCE", saved.id, 6],
  ]);
  expect(current.workspace).toMatchObject({ id: saved.id, revision: 7, workforce: { needsSync: false } });
  expect(current.problem).toBeNull();
});

it("keeps the people left for manual adjustment on screen after applying", async () => {
  const person = { registration: "0007", name: "Pessoa sintética", dates: ["2027-01-04"], message: "Motivo.", action: "Ação." };
  const saved = januaryBig();
  saved.workforce = { needsSync: true };
  await open(saved.id);
  Object.assign(workforcePreview, { skippedPeople: [person] });
  try {
    current.previewWorkforceUpdate();
    await settle();
    expect(current.workforcePending).toBeNull();
    current.applyWorkforceUpdate();
    await settle();
    expect(current.workforcePreview).toBeNull();
    expect(current.workforcePending).toEqual({ workspaceId: saved.id, people: [person] });
    current.dismissWorkforcePending();
    await settle();
    expect(current.workforcePending).toBeNull();
  } finally {
    Reflect.deleteProperty(workforcePreview, "skippedPeople");
  }
});

it("accepts an idempotent workforce update without announcing a new revision", async () => {
  const saved = januaryBig();
  saved.workforce = { needsSync: true };
  await open(saved.id);
  current.previewWorkforceUpdate();
  await settle();
  pendingSync = Promise.resolve({ status: 200, body: { ...saved, workforce: { needsSync: false } } });
  current.applyWorkforceUpdate();
  await settle();
  expect(current.workspace).toMatchObject({ id: saved.id, revision: saved.revision, workforce: { needsSync: false } });
  expect(current.notice).toBe("A equipe já está atualizada nesta revisão.");
  expect(current.problem).toBeNull();
});

it("opens an existing month for a scoped operator without updating it until confirmation", async () => {
  const saved = januaryBig();
  saved.workforce = { needsSync: true };
  access = {
    channel: "USERNAME",
    administrator: false,
    allBranches: false,
    roleLabel: "Filial BIG",
    branches: [{ code: "06", label: "BIG", capabilities: ["workspace.read", "workspace.create", "workspace.save"] }],
  };
  createReply = { status: 200, body: { ...saved, openedExisting: true } };
  pendingSync = Promise.resolve({ status: 503, body: { error: { code: "ESCALA_INTERNAL_ERROR", message: "Detalhe privado do servidor" } } });
  current.createMonth("06", "2027-01");
  await settle();
  expect(calls.map(call => call.action)).toEqual(["CREATE_MONTH"]);
  current.previewWorkforceUpdate();
  await settle();
  current.dismissWorkforceUpdate();
  await settle();
  current.applyWorkforceUpdate();
  await settle();
  expect(calls.map(call => call.action)).toEqual(["CREATE_MONTH", "PREVIEW_WORKFORCE_SYNC"]);
  current.previewWorkforceUpdate();
  await settle();
  current.applyWorkforceUpdate();
  await settle();
  expect(calls.map(call => call.action)).toEqual(["CREATE_MONTH", "PREVIEW_WORKFORCE_SYNC", "PREVIEW_WORKFORCE_SYNC", "SYNC_WORKFORCE"]);
  expect(current.workspace).toMatchObject({ id: saved.id, revision: 5, workforce: { needsSync: true } });
  expect(current.problem?.tone).toBe("warning");
  expect(current.error).toBe("");
});

it("accepts the same revision when the base is already up to date", async () => {
  const saved = januaryBig();
  saved.workforce = { needsSync: true };
  await open(saved.id);
  current.previewWorkforceUpdate();
  await settle();
  pendingSync = Promise.resolve({ status: 200, body: { ...saved, workforce: { needsSync: false } } });
  current.applyWorkforceUpdate();
  await settle();
  expect(current.workspace).toMatchObject({ id: saved.id, revision: saved.revision, workforce: { needsSync: false } });
  expect(current.input?.assignments).toEqual(saved.input.assignments);
  expect(current.problem).toBeNull();
  expect(current.notice).toContain("já está atualizada");
});

it("flushes local changes before opening a different draft and discards an abandoned preview", async () => {
  const destination = sources.get("plan-07");
  if (!destination || !current.input) throw new Error("Expected synthetic drafts");
  destination.workforce = { needsSync: true };
  const edited = { ...current.input, employees: current.input.employees.map(person => ({ ...person, name: "Alteração local sintética" })) };
  current.update(edited);
  await settle();
  current.open(destination.id);
  await settle();
  expect(current.pendingOpen).toBe(destination.id);
  current.saveAndOpen(destination.id);
  await settle();
  expect(calls.map(({ action, id, expectedRevision }) => [action, id, expectedRevision])).toEqual([["SAVE", "plan-08", 2]]);
  expect(sources.get("plan-08")?.input.employees[0]?.name).toBe(edited.employees[0]?.name);
  expect(current.workspace).toMatchObject({ id: destination.id, revision: 2, workforce: { needsSync: true } });
  expect(current.pendingOpen).toBeNull();
  current.previewWorkforceUpdate();
  await settle();
  await open();
  expect(current.workforcePreview).toBeNull();
  current.applyWorkforceUpdate();
  await settle();
  expect(calls.map(({ action, id, expectedRevision }) => [action, id, expectedRevision])).toEqual([
    ["SAVE", "plan-08", 2],
    ["PREVIEW_WORKFORCE_SYNC", destination.id, 2],
    ["START_GENERATION", "plan-08", 3],
    ["GENERATE", "plan-08", 3],
  ]);
  expect(current.generated?.candidateReceipt).toMatchObject({ workspaceId: "plan-08", revision: 3 });
});

describe("workspace list and protected local drafts", () => {
  it("retries only the index after an invalid list without losing existing plans", async () => {
    const before = current.workspaces;
    indexPlans = [null as unknown as EscalaWorkspace];
    await remountAccessScope();
    expect(current.indexFailed).toBe(true);
    expect(current.workspaces).toEqual([]);
    indexPlans = null;
    current.retryIndex();
    await settle();
    expect(current.indexFailed).toBe(false);
    expect(current.workspaces).toHaveLength(before.length);
    expect(calls).toEqual([]);
  });

  it("keeps local recovery out of read-only workspaces, even if there is a copy in this tab", async () => {
    const plan = sources.get("plan-08");
    if (!plan) throw new Error("Missing test workspace");
    plan.status = "PUBLISHED";
    plan.canEdit = false;
    vi.mocked(sessionStorage.getItem).mockReturnValue(
      JSON.stringify({
        input: { ...plan.input, branchName: "Cópia local" },
        baseRevision: 1,
        savedAt: Date.now(),
      }),
    );
    await open();
    expect(current.deferredRecovery).toBe(true);
    expect(current.recovery).toBeNull();
    current.recoverDraft();
    await settle();
    expect(current.input?.branchName).toBe(plan.input.branchName);
    expect(current.dirty).toBe(false);
    expect(sessionStorage.removeItem).not.toHaveBeenCalled();
  });
});

describe("scoped preview and independent application authority", () => {
  const previewAccess = (): EscalaClientAccess => ({
    channel: "USERNAME",
    administrator: false,
    allBranches: false,
    roleLabel: "Filial",
    branches: [{ code: "08", label: "Filial 08", capabilities: ["workspace.read", "schedule.generate"] }],
  });

  it("generates twice from a clean saved revision without SAVE and sends its candidate receipt, without granting edit or apply", async () => {
    const source = sources.get("plan-08");
    if (!source) throw new Error("Workspace not found");
    source.canEdit = false;
    source.canPublish = false;
    access = previewAccess();
    (source as EscalaWorkspace & EscalaWorkspaceAccessMetadata).approvedPolicyVersionId = null;
    await open();
    const original = structuredClone(source);
    expect(current.canEdit).toBe(false);
    expect(current.canGenerate).toBe(true);
    await generate();
    const first = current.generated;
    await generate();
    expect(generations()).toHaveLength(2);
    expect(generations()[1].comparisonReference).toEqual({ input: first?.proposalInput, receipt: first?.candidateReceipt });
    current.applyGenerated();
    current.save();
    const attemptedEdit = structuredClone(source.input);
    attemptedEdit.employees[0].name = "Edição sem permissão";
    current.update(attemptedEdit);
    await settle();
    expect(current.dirty).toBe(false);
    expect(current.input).toEqual(original.input);
    expect(sources.get("plan-08")).toEqual(original);
    expect(calls.some(body => ["SAVE", "APPLY_PROPOSAL", "PUBLISH"].includes(String(body.action)))).toBe(false);
  });

  it("shows the reason and does not generate when the linked configuration is revoked", async () => {
    const source = sources.get("plan-08");
    if (!source) throw new Error("Workspace not found");
    Object.assign(source, { canEdit: false, canPublish: false, approvedPolicyVersionId: "synthetic-approval", approvedPolicyRevoked: true });
    access = previewAccess();
    await open();
    expect(current.canGenerate).toBe(false);
    expect(current.generationBlockedReason).toContain("revogada");
    await generate();
    expect(calls.some(body => body.action === "START_GENERATION" || body.action === "GENERATE")).toBe(false);
  });

  it("does not send a dirty draft after SAVE permission is removed", async () => {
    const draft = structuredClone(current.input);
    if (!draft) throw new Error("Workspace not open");
    draft.employees[0].name = "Rascunho autorizado antes da mudança";
    current.update(draft);
    await settle();
    access = previewAccess();
    render();
    await settle();
    expect(current.dirty).toBe(true);
    expect(current.canGenerate).toBe(false);
    current.generate();
    current.save();
    await settle();
    await expect(current.flushDraft()).rejects.toMatchObject({ status: 403, code: "ESCALA_PROTECTED_INPUT" });
    await vi.advanceTimersByTimeAsync(1100);
    await settle();
    expect(calls.some(body => body.action === "SAVE" || body.action === "START_GENERATION")).toBe(false);
  });

  const noticeCases: { label: string; warnings: boolean; comparison?: GeneratedProposal["comparison"]; expected?: string }[] = [
    { label: "simple", warnings: false },
    { label: "simple with warnings", warnings: true },
    {
      label: "retained",
      warnings: false,
      comparison: { admission: "ADMITTED", selection: "REFERENCE_RETAINED" },
      expected: "mantida para preservar a cobertura",
    },
    {
      label: "retained with warnings",
      warnings: true,
      comparison: { admission: "ADMITTED", selection: "REFERENCE_RETAINED" },
      expected: "mantida para preservar a cobertura",
    },
    { label: "expired", warnings: false, comparison: { admission: "EXPIRED", selection: "NOT_USED" }, expected: "comparação anterior expirou" },
    { label: "expired with warnings", warnings: true, comparison: { admission: "EXPIRED", selection: "NOT_USED" }, expected: "comparação anterior expirou" },
    { label: "changed", warnings: true, comparison: { admission: "SCENARIO_CHANGED", selection: "NOT_USED" }, expected: "não pôde ser usada neste cenário" },
    { label: "incompatible", warnings: true, comparison: { admission: "INCOMPATIBLE", selection: "NOT_USED" }, expected: "não pôde ser usada neste cenário" },
  ];
  it.each((["preview", "apply"] as const).flatMap(authority => noticeCases.map(testCase => ({ ...testCase, authority }))))(
    "gives $authority an available next action for $label",
    async ({ authority, warnings, comparison, expected }) => {
      const source = sources.get("plan-08");
      if (!source) throw new Error("Workspace not found");
      if (authority === "preview") {
        source.canEdit = false;
        source.canPublish = false;
        access = previewAccess();
        await open();
      }
      generation = async (_body, sequence) => {
        const proposal = candidate(source, sequence);
        if (warnings)
          proposal.validation = { ...proposal.validation, issues: [{ code: "SYNTHETIC_WARNING", message: "Aviso sintético", severity: "WARNING" }] };
        if (comparison) proposal.comparison = comparison;
        return { status: 200, body: proposal };
      };
      await generate();
      expect(current.generated).not.toBeNull();
      if (expected) expect(current.notice).toContain(expected);
      if (warnings) expect(current.notice).toContain("concluída com avisos");
      else expect(current.notice).not.toContain("concluída com avisos");
      if (authority === "preview") {
        expect(current.notice).toContain("Confira a proposta.");
        expect(current.notice).toContain("pessoa autorizada nesta filial");
        expect(current.notice).not.toMatch(/Confira e aplique|antes de aplicar/);
      } else expect(current.notice).toMatch(/Confira e aplique|antes de aplicar/);
      expect(current.notice).not.toMatch(/ótim|aprovad|opaque-private/i);
      expect(calls.some(body => ["SAVE", "APPLY_PROPOSAL", "PUBLISH"].includes(String(body.action)))).toBe(false);
    },
  );

  it.each(["workspace.save", "schedule.apply"] as const)("does not suggest application when %s is missing", async missing => {
    access = {
      ...previewAccess(),
      branches: [
        {
          code: "08",
          label: "Filial 08",
          capabilities: ["workspace.read", "schedule.generate", ...(missing === "workspace.save" ? ["schedule.apply" as const] : ["workspace.save" as const])],
        },
      ],
    };
    render();
    await settle();
    await generate();
    expect(current.workspace?.canEdit).toBe(true);
    expect(current.notice).toContain("Confira a proposta.");
    expect(current.notice).not.toMatch(/Confira e aplique|antes de aplicar/);
  });

  it("uses current permissions for the notice when access changes while awaiting generation", async () => {
    const pending = deferred<Reply>();
    generation = () => pending.promise;
    current.generate();
    await settle();
    access = previewAccess();
    render();
    await settle();
    pending.resolve({ status: 200, body: candidate(workspace(), 1) });
    await settle();
    expect(current.generated).not.toBeNull();
    expect(current.notice).toContain("Confira a proposta.");
    expect(current.notice).not.toMatch(/Confira e aplique|antes de aplicar/);
  });

  it("discards a dirty draft after SAVE is removed by reading the saved revision, with only one plan and no write", async () => {
    sources.delete("plan-07");
    await remountAccessScope();
    await open();
    expect(current.workspaces).toHaveLength(1);
    const draft = structuredClone(current.input);
    if (!draft) throw new Error("Workspace not open");
    draft.employees[0].name = "Edição local ainda não salva";
    current.update(draft);
    await settle();
    access = previewAccess();
    render();
    await settle();
    expect(current.dirty).toBe(true);
    expect(current.canGenerate).toBe(false);
    const source = sources.get("plan-08");
    if (!source) throw new Error("Workspace not found");
    const saved = { ...source, revision: 3, canEdit: false, canPublish: false, input: structuredClone(source.input) };
    saved.input.branchName = "Revisão salva no servidor";
    sources.set(saved.id, saved);
    calls = [];
    const before = vi.mocked(fetch).mock.calls.length;
    current.discard();
    await settle();
    await vi.advanceTimersByTimeAsync(1100);
    await settle();
    expect(current.workspace?.revision).toBe(3);
    expect(current.input).toEqual(saved.input);
    expect(current.dirty).toBe(false);
    expect(current.generated).toBeNull();
    expect(current.canGenerate).toBe(true);
    expect(current.workspaces).toHaveLength(1);
    expect(calls).toEqual([]);
    const requests = vi.mocked(fetch).mock.calls.slice(before);
    expect(requests).toHaveLength(1);
    expect(requests[0][0]).toBe("/api/escalas?id=plan-08");
    expect(requests[0][1]?.method).toBeUndefined();
    expect(sources.get("plan-08")).toEqual(saved);
  });

  it("keeps the local draft when discard cannot read the saved revision, without writing", async () => {
    const draft = structuredClone(current.input);
    if (!draft) throw new Error("Workspace not open");
    draft.employees[0].name = "Edição local preservada";
    current.update(draft);
    await settle();
    expect(current.input).toEqual({ ...draft, needsRegeneration: true });
    const pendingDraft = structuredClone(current.input);
    access = previewAccess();
    render();
    await settle();
    calls = [];
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 503,
      json: async () => ({ error: { code: "UNAVAILABLE", message: "Tente novamente." } }),
    } as Response);
    current.discard();
    await settle();
    await vi.advanceTimersByTimeAsync(1100);
    await settle();
    expect(current.dirty).toBe(true);
    expect(current.input).toEqual(pendingDraft);
    expect(current.workspace?.revision).toBe(2);
    expect(current.error).not.toBe("");
    expect(calls).toEqual([]);
  });

  it.each([
    { status: 409, code: "ESCALA_CONFIG_REVOKED" },
    { status: 409, code: "ESCALA_CONFIG_APPROVAL_REQUIRED" },
    { status: 403, code: "ESCALA_ACCESS_REQUIRED" },
    { status: 400, code: "ESCALA_COMPARISON_REFERENCE_INVALID" },
  ])("never restores a prior applicable preview after $code with the same workspace revision", async ({ status, code }) => {
    await generate();
    expect(current.generated?.proposalProof).toBeTruthy();
    generation = async () => ({ status, body: { error: { code, message: "Acesso ou configuração alterados." } } });
    await generate();
    expect(current.workspace?.revision).toBe(2);
    expect(current.generated).toBeNull();
    current.applyGenerated();
    await settle();
    expect(calls.some(body => body.action === "APPLY_PROPOSAL" || body.action === "SAVE")).toBe(false);
  });

  it("clears both artifacts on lock and does not carry them into the boundary's fresh hook instance", async () => {
    await generate();
    expect(current.generated?.candidateReceipt).toBeTruthy();
    window.dispatchEvent(new Event("escalas:unlock-required"));
    await settle();
    expect(current.generated).toBeNull();
    expect(current.canGenerate).toBe(false);
    for (const cleanup of hooks.cleanup) cleanup?.();
    hooks.slots = [];
    hooks.deps = [];
    hooks.cleanup = [];
    hooks.effects = [];
    hooks.cursor = 0;
    hooks.changed = false;
    render();
    await settle();
    await open();
    await generate();
    expect(generations().at(-1)).not.toHaveProperty("comparisonReference");
  });

  it("applies the exact final input and r2 proof while never using the comparison receipt as application authority", async () => {
    await generate();
    const selected = structuredClone(current.generated);
    if (!selected) throw new Error("Candidate missing");
    current.applyGenerated();
    await settle();
    expect(calls.find(body => body.action === "APPLY_PROPOSAL")).toEqual({
      action: "APPLY_PROPOSAL",
      id: "plan-08",
      expectedRevision: 2,
      input: selected.proposalInput,
      proposalProof: selected.proposalProof,
    });
    expect(current.workspace?.revision).toBe(3);
    expect(current.generated).toBeNull();
    expect(calls.some(body => body.action === "SAVE")).toBe(false);
  });
});

describe("trusted candidate lifecycle in the real workspace hook", () => {
  describe("explicit weekly calendar upgrade", () => {
    async function legacy() {
      const source = workspace();
      delete source.input.planningWeekStartsOn;
      source.input.startDate = "2026-11-30";
      source.input.endDate = "2027-01-03";
      sources.set(source.id, source);
      await open(source.id);
      return source;
    }
    it("uses the saved revision, prevents duplicate clicks and selects only the returned new draft", async () => {
      const source = await legacy(),
        previous = structuredClone(source);
      const pending = deferred<Reply>();
      generation = async () => pending.promise;
      current.upgradeCalendar();
      current.upgradeCalendar();
      await settle();
      const requests = calls.filter(body => body.action === "UPGRADE_CALENDAR");
      expect(requests).toEqual([{ action: "UPGRADE_CALENDAR", id: source.id, expectedRevision: 2 }]);
      expect(current.busy).toContain("domingo a sábado");
      const upgraded = workspace("sunday-copy");
      upgraded.input.planningCalendarSource = { workspaceId: source.id, revision: 2 };
      pending.resolve({ status: 200, body: upgraded });
      await settle();
      expect(current.workspace?.id).toBe("sunday-copy");
      expect(current.input?.planningWeekStartsOn).toBe("SUNDAY");
      expect(current.notice).toContain("O planejamento original foi preservado");
      expect(current.generated).toBeNull();
      expect(generations()).toEqual([]);
      expect(calls.some(body => ["SAVE", "PUBLISH"].includes(String(body.action)))).toBe(false);
      expect(sources.get(source.id)).toEqual(previous);
    });
    it("does not request a calendar upgrade for a branch operator who can create and save", async () => {
      await legacy();
      access = {
        channel: "USERNAME",
        roleLabel: "Operador",
        administrator: false,
        allBranches: false,
        branches: [{ code: "08", label: "Filial 08", capabilities: ["workspace.read", "workspace.save", "workspace.create"] }],
      };
      render();
      await settle();
      expect(current.canCreate).toBe(true);
      current.upgradeCalendar();
      await settle();
      expect(calls.some(body => body.action === "UPGRADE_CALENDAR")).toBe(false);
    });
    it("preserves the selected plan and provides the server error when an upgrade fails", async () => {
      const source = await legacy(),
        before = structuredClone(current.input),
        original = structuredClone(source);
      generation = async () => ({ status: 409, body: { code: "ESCALA_STALE_REVISION", error: "O planejamento mudou. Recarregue a revisão atual." } });
      current.upgradeCalendar();
      await settle();
      expect(current.workspace?.id).toBe(source.id);
      expect(current.input).toEqual(before);
      expect(sources.get(source.id)).toEqual(original);
      expect(current.error).not.toBe("");
      expect(current.notice).toBe("");
      expect(current.busy).toBe("");
      expect(generations()).toEqual([]);
    });
    it("flushes local edits before requesting the explicit upgrade", async () => {
      await legacy();
      const draft = structuredClone(current.input);
      if (!draft) throw new Error("Legacy plan missing");
      draft.branchName = "Edição preservada";
      current.update(draft);
      await settle();
      generation = async () => ({ status: 200, body: workspace("new-copy") });
      current.upgradeCalendar();
      await settle();
      expect(calls.map(body => body.action)).toEqual(["SAVE", "UPGRADE_CALENDAR"]);
      expect(calls[1].expectedRevision).toBe(3);
      expect(sources.get("plan-08")?.input.branchName).toBe("Edição preservada");
    });
  });

  describe("generation intent epoch", () => {
    it("does not flush or start generation while a revision conflict is open", async () => {
      const server = workspace();
      server.revision = 7;
      server.input.defaultWeeklyHours = 40;
      sources.set(server.id, server);
      current.compareLatest();
      await settle();
      const edited = structuredClone(current.input);
      if (!edited) throw new Error("Workspace not open");
      edited.employees[0].name = "Edição em conflito";
      current.update(edited);
      await settle();
      expect(current.conflict?.revision).toBe(7);
      expect(current.canGenerate).toBe(false);
      await generate();
      expect(calls).toEqual([]);
    });

    async function pendingDraftWithConflict() {
      await generate();
      const selected = workspace();
      selected.revision = 7;
      selected.input.defaultWeeklyHours = 40;
      sources.set(selected.id, selected);
      current.compareLatest();
      await settle();
      expect(current.conflict?.revision).toBe(7);
      // Simulate a server-selection handler retained from the conflict UI.
      // The live UI blocks generation until the conflict panel is closed.
      const selectServerRevision = current.acceptServerRevision;
      current.closeConflict();
      await settle();
      const edited = structuredClone(current.input);
      if (!edited) throw new Error("Workspace not open");
      edited.employees[0].name = "Edição antes da geração";
      current.update(edited);
      await settle();
      const queuedDraft = current.input;
      expect(queuedDraft?.employees[0].name).toBe("Edição antes da geração");
      const pending = deferred<Reply>();
      pendingSave = pending.promise;
      expect(current.canGenerate).toBe(true);
      current.generate();
      await settle();
      expect(calls.filter(body => body.action === "SAVE")).toEqual([{ action: "SAVE", id: selected.id, expectedRevision: 2, input: queuedDraft }]);
      expect(generations()).toHaveLength(1);
      return { pending, queuedDraft, selectServerRevision };
    }

    it("does not redirect generation after a successful old SAVE when the server revision was selected during the flush", async () => {
      const { pending, queuedDraft, selectServerRevision } = await pendingDraftWithConflict();
      selectServerRevision();
      await settle();
      pending.resolve({ status: 200, body: { ...workspace(), revision: 3, input: queuedDraft } });
      await settle();
      expect(current.workspace?.revision).toBe(7);
      expect(current.input?.defaultWeeklyHours).toBe(40);
      expect(current.generated).toBeNull();
      expect(current.error).toBe("");
      expect(current.busy).toBe("");
      expect(calls.filter(body => body.action === "START_GENERATION")).toHaveLength(1);
      expect(generations()).toHaveLength(1);
    });

    it("ignores a rejected old SAVE without showing its error or restoring a proposal in the newly selected context", async () => {
      const { pending, selectServerRevision } = await pendingDraftWithConflict();
      selectServerRevision();
      await settle();
      const notice = current.notice;
      pending.reject(new TypeError("Falha do SAVE antigo"));
      await settle();
      expect(current.workspace?.revision).toBe(7);
      expect(current.input?.defaultWeeklyHours).toBe(40);
      expect(current.generated).toBeNull();
      expect(current.error).toBe("");
      expect(current.problem).toBeNull();
      expect(current.notice).toBe(notice);
      expect(current.busy).toBe("");
      expect(calls.filter(body => body.action === "START_GENERATION")).toHaveLength(1);
      expect(generations()).toHaveLength(1);
    });

    it("allows the new revision returned by this generation's own SAVE to proceed to solving", async () => {
      const edited = structuredClone(current.input);
      if (!edited) throw new Error("Workspace not open");
      edited.employees[0].name = "Edição salva pelo próprio fluxo";
      current.update(edited);
      await settle();
      const pending = deferred<Reply>();
      pendingSave = pending.promise;
      current.generate();
      await settle();
      expect(generations()).toHaveLength(0);
      const saved = { ...workspace(), revision: 3, input: edited };
      sources.set(saved.id, saved);
      pending.resolve({ status: 200, body: saved });
      await settle();
      expect(current.workspace?.revision).toBe(3);
      expect(current.generated?.candidateReceipt?.revision).toBe(3);
      expect(calls.find(body => body.action === "START_GENERATION")).toMatchObject({ id: saved.id, expectedRevision: 3 });
      expect(generations()).toHaveLength(1);
      expect(generations()[0]).toMatchObject({ id: saved.id, expectedRevision: 3 });
      expect(generations()[0]).not.toHaveProperty("comparisonReference");
      expect(current.error).toBe("");
      expect(current.busy).toBe("");
    });
  });

  it("captures the previous candidate before clearing the preview and sends only its full input and matching receipt", async () => {
    await generate();
    const previous = structuredClone(current.generated);
    expect(previous?.proposalInput.assignments[0].kind).toBe("WORK");
    expect(current.input?.assignments[0].kind).toBe("OFF");
    await generate();
    expect(generations()[0]).not.toHaveProperty("comparisonReference");
    expect(generations()[1].comparisonReference).toEqual({ input: previous?.proposalInput, receipt: previous?.candidateReceipt });
    expect(generations()[1].comparisonReference).not.toHaveProperty("validation");
    expect(current.input?.assignments[0].kind).toBe("OFF");
    expect(sessionStorage.setItem).not.toHaveBeenCalled();
    expect(localStorage.setItem).not.toHaveBeenCalled();
  });

  it.each(["edit", "period", "mode", "hours", "save", "branch"])("invalidates the previous comparison after %s", async action => {
    await generate();
    if (action === "save") {
      current.save();
      await settle();
    } else if (action === "branch") {
      const previous = current.generated;
      await open("plan-07");
      expect(current.pendingOpen).toBe("plan-07");
      expect(current.workspace?.id).toBe("plan-08");
      expect(current.generated).toBe(previous);
      current.open("plan-07", true);
      await settle();
    } else {
      const input = structuredClone(current.input);
      if (!input) throw new Error("Workspace not open");
      if (action === "period") {
        const period = newInput(input.branchCode, input.branchName, "2027-01", 42);
        input.visibleMonth = period.visibleMonth;
        input.startDate = period.startDate;
        input.endDate = period.endDate;
        input.policy = period.policy;
        input.assignments = [];
      } else if (action === "mode") input.generationMode = "REST_ONLY";
      else if (action === "hours") input.defaultWeeklyHours = 40;
      else input.employees[0].name = "Pessoa editada";
      current.update(input);
      await settle();
    }
    expect(current.generated).toBeNull();
    await generate();
    expect(generations()[1]).not.toHaveProperty("comparisonReference");
    if (action === "branch") expect(generations()[1].id).toBe("plan-07");
  });

  it("restores a usable previous proposal on a transport failure and blocks duplicate clicks while waiting", async () => {
    await generate();
    const previous = current.generated;
    const pending = deferred<Reply>();
    generation = () => pending.promise;
    current.generate();
    current.generate();
    await settle();
    expect(generations()).toHaveLength(2);
    expect(current.generated).toBeNull();
    pending.resolve({ status: 503, body: { error: { code: "UNAVAILABLE", message: "Tente novamente em instantes." } } });
    await settle();
    expect(current.generated).toBe(previous);
    expect(current.error).not.toBe("");
    expect(calls.filter(body => body.action === "CANCEL_GENERATION")).toHaveLength(1);
  });

  it("keeps the existing payload error handling and restores the previous proposal on HTTP 413", async () => {
    await generate();
    const previous = current.generated;
    generation = async () => ({ status: 413, body: { error: { code: "BODY_TOO_LARGE", message: "O conteúdo enviado excede o limite permitido." } } });
    await generate();
    expect(current.generated).toBe(previous);
    expect(current.problem?.message).toBe("Este planejamento ficou grande demais para o cálculo.");
    expect(current.problem?.explanation).toContain("não apague colaboradores, ausências ou históricos");
    expect(current.error).not.toContain("opaque-private");
  });

  it("also restores the usable previous proposal when fetch rejects before an HTTP response", async () => {
    await generate();
    const previous = current.generated;
    generation = async () => {
      throw new Error("Conexão interrompida.");
    };
    await generate();
    expect(current.generated).toBe(previous);
    expect(current.error).not.toBe("");
  });

  it("does not use or restore a candidate whose validation was not usable", async () => {
    generation = async (body, sequence) => ({
      status: 200,
      body: { ...candidate(sources.get(String(body.id)) ?? workspace(), sequence), validation: { ...validation, valid: false } },
    });
    await generate();
    generation = async () => ({ status: 503, body: { error: { code: "UNAVAILABLE", message: "Tente novamente." } } });
    await generate();
    expect(generations()[1]).not.toHaveProperty("comparisonReference");
    expect(current.generated).toBeNull();
  });

  it("ignores a successful reply from the previous revision after the user chooses the server context", async () => {
    await generate();
    const server = workspace();
    server.revision = 3;
    server.input.defaultWeeklyHours = 40;
    sources.set(server.id, server);
    current.compareLatest();
    await settle();
    expect(current.conflict?.revision).toBe(3);
    const selectServerRevision = current.acceptServerRevision;
    current.closeConflict();
    await settle();
    const pending = deferred<Reply>();
    generation = () => pending.promise;
    current.generate();
    await settle();
    expect(generations()[1]).toMatchObject({ id: server.id, expectedRevision: 2 });
    selectServerRevision();
    await settle();
    pending.resolve({ status: 200, body: candidate(workspace(), 2) });
    await settle();
    expect(current.workspace?.revision).toBe(3);
    expect(current.input?.defaultWeeklyHours).toBe(40);
    expect(current.generated).toBeNull();
  });

  it("does not restore a failed old candidate into another selected context", async () => {
    await generate();
    const server = workspace("plan-07", "07");
    sources.set("plan-08", { ...server, id: "plan-08", revision: 3 });
    current.compareLatest();
    await settle();
    expect(current.conflict?.revision).toBe(3);
    const selectServerRevision = current.acceptServerRevision;
    current.closeConflict();
    await settle();
    const pending = deferred<Reply>();
    generation = () => pending.promise;
    current.generate();
    await settle();
    expect(generations()[1]).toMatchObject({ id: "plan-08", expectedRevision: 2 });
    selectServerRevision();
    await settle();
    pending.resolve({ status: 503, body: { error: { code: "UNAVAILABLE", message: "Tente novamente." } } });
    await settle();
    expect(current.input?.branchCode).toBe("07");
    expect(current.generated).toBeNull();
    expect(current.error).toBe("");
  });

  it.each(["EXPIRED", "SCENARIO_CHANGED", "INCOMPATIBLE"] as const)("continues generating with plain feedback when comparison is %s", async admission => {
    await generate();
    generation = async (body, sequence) => ({
      status: 200,
      body: {
        ...candidate(sources.get(String(body.id)) ?? workspace(), sequence),
        comparison: { admission, selection: "NOT_USED", reason: "opaque-private-internal-reason" },
      },
    });
    await generate();
    expect(current.generated).not.toBeNull();
    expect(current.notice).toContain("comparação anterior");
    expect(current.notice).not.toContain(admission);
    expect(current.notice).not.toContain("opaque-private");
  });

  it("explains retained coverage without presenting the previous candidate as optimal or approved", async () => {
    await generate();
    generation = async (body, sequence) => ({
      status: 200,
      body: { ...candidate(sources.get(String(body.id)) ?? workspace(), sequence), comparison: { admission: "ADMITTED", selection: "REFERENCE_RETAINED" } },
    });
    await generate();
    expect(current.notice).toBe("A proposta anterior foi mantida para preservar a cobertura. Confira antes de aplicar.");
    expect(current.notice).not.toMatch(/ótim|conform|aprovad/i);
  });

  it("keeps repeated downloads independent of receipt expiration without renewing or mutating the candidate", async () => {
    await generate();
    const previous = current.generated,
      snapshot = structuredClone(previous);
    const outdated = current.outdated;
    vi.setSystemTime(new Date("2026-11-14T10:02:00Z"));
    const saved = await current.flushDraft();
    await settle();
    if (!saved) throw new Error("Workspace not open");
    expect(current.isCurrentRevision(saved)).toBe(true);
    await fetch("/api/escalas/export?id=plan-08&revision=2&format=xlsx");
    await settle();
    await fetch("/api/escalas/export?id=plan-08&revision=2&format=xlsx");
    await settle();
    expect(current.generated).toBe(previous);
    expect(current.generated).toEqual(snapshot);
    expect(current.outdated).toBe(outdated);
    expect(generations()).toHaveLength(1);
    expect(calls.some(body => body.action === "SAVE")).toBe(false);
    await generate();
    expect(generations()[1].comparisonReference).toEqual({ input: snapshot?.proposalInput, receipt: snapshot?.candidateReceipt });
  });

  it("keeps HOURS_ONLY free of comparison references and never applies or creates rest assignments", async () => {
    const source = sources.get("plan-08");
    if (!source) throw new Error("Workspace not found");
    source.input.generationMode = "HOURS_ONLY";
    source.input.assignments = [];
    await open();
    await generate();
    await generate();
    expect(generations().every(body => !("comparisonReference" in body))).toBe(true);
    expect(current.input?.assignments).toEqual([]);
    expect(current.generated?.proposalInput.assignments).toEqual([]);
    expect(calls.some(body => body.action === "SAVE" || body.action === "PUBLISH")).toBe(false);
  });
});

describe("workspace access recovery", () => {
  it("never recreates a confirmed recovery or overwrites a newer backup from a delayed timer", async () => {
    const timer = vi.spyOn(globalThis, "setTimeout");
    const saveBackup = vi.mocked(sessionStorage.setItem);
    const pendingBackup = () => {
      const callback = timer.mock.calls
        .slice()
        .reverse()
        .find(([, milliseconds]) => milliseconds === 250)?.[0];
      if (typeof callback !== "function") throw new Error("No backup timer was scheduled");
      return callback;
    };
    try {
      if (!current.input) throw new Error("Workspace not loaded");
      current.update({ ...current.input, branchName: "Edição já confirmada" });
      await settle();
      // Model a callback already queued by the browser despite effect cleanup.
      const delayed = pendingBackup();
      const saved = await current.flushDraft();
      await settle();
      expect(saved?.revision).toBe(3);
      expect(current.dirty).toBe(false);
      delayed();
      await settle();
      expect(saveBackup).not.toHaveBeenCalled();

      if (!current.input) throw new Error("Saved workspace not loaded");
      const newer = { ...current.input, branchName: "Nova edição ainda pendente" };
      current.update(newer);
      await settle();
      pendingBackup()();
      delayed();
      await settle();
      expect(saveBackup).toHaveBeenCalledOnce();
      const [, stored] = saveBackup.mock.calls[0];
      expect(JSON.parse(stored)).toMatchObject({ baseRevision: 3, input: { branchName: newer.branchName } });
    } finally {
      timer.mockRestore();
    }
  });

  it("reloads the initial list after unlocking without a previously selected workspace", async () => {
    for (const cleanup of hooks.cleanup) cleanup?.();
    hooks.slots = [];
    hooks.deps = [];
    hooks.cleanup = [];
    hooks.effects = [];
    hooks.cursor = 0;
    hooks.changed = false;
    const fetcher = vi.mocked(fetch);
    fetcher.mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => ({ error: { code: "ESCALA_ACCESS_REQUIRED", message: "Acesso expirado" } }),
    } as Response);
    render();
    await settle();
    expect(current.workspace).toBeNull();
    expect(current.workspaces).toEqual([]);
    expect(current.canCreate).toBe(false);
    window.dispatchEvent(new Event("escalas:unlocked"));
    await remountAccessScope();
    expect(current.workspace).toBeNull();
    expect(current.workspaces.map(item => item.id)).toEqual(["plan-08", "plan-07"]);
    expect(current.canCreate).toBe(true);
    expect(current.busy).toBe("");
    expect(current.error).toBe("");
    expect(calls.filter(item => ["SAVE", "CREATE", "PUBLISH"].includes(String(item.action)))).toEqual([]);
  });
  it("blocks a stale editing callback immediately after locking and restores only after reloading", async () => {
    const previous = structuredClone(current.input),
      staleUpdate = current.update;
    if (!previous) throw new Error("Workspace not loaded");
    window.dispatchEvent(new Event("escalas:unlock-required"));
    staleUpdate({ ...previous, branchName: "Rejected while locked" });
    await settle();
    expect(current.canEdit).toBe(false);
    expect(current.dirty).toBe(false);
    expect(current.input).toEqual(previous);
    window.dispatchEvent(new Event("escalas:unlocked"));
    await remountAccessScope();
    await open();
    expect(current.canEdit).toBe(true);
    expect(current.input).toEqual(previous);
  });
  it("does not queue a write for a read-only workspace even if a stale control invokes update", async () => {
    const source = sources.get("plan-08");
    if (!source) throw new Error("Workspace not found");
    sources.set("plan-08", { ...source, canEdit: false, canPublish: false });
    await open();
    const previous = structuredClone(current.input);
    if (!previous) throw new Error("Workspace not loaded");
    current.update({ ...previous, branchName: "Not permitted" });
    await settle();
    expect(current.canEdit).toBe(false);
    expect(current.dirty).toBe(false);
    expect(current.input).toEqual(previous);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(calls.filter(item => item.action === "SAVE")).toEqual([]);
  });
  it("requests unlock on a non-JSON 401 instead of leaving the editing controls enabled", async () => {
    vi.mocked(fetch).mockResolvedValueOnce({
      ok: false,
      status: 401,
      json: async () => {
        throw new SyntaxError("synthetic expired response");
      },
    } as unknown as Response);
    await open();
    expect(current.canEdit).toBe(false);
    expect(current.workspace?.id).toBe("plan-08");
    expect(current.error).not.toBe("");
  });
});

describe("locked proposal protection", () => {
  it("does not apply a prepared proposal through a stale callback while the session is locked", async () => {
    await generate();
    const previous = structuredClone(current.input),
      apply = current.applyGenerated;
    expect(current.generated).not.toBeNull();
    window.dispatchEvent(new Event("escalas:unlock-required"));
    apply();
    await settle();
    expect(current.input).toEqual(previous);
    expect(current.dirty).toBe(false);
    await vi.advanceTimersByTimeAsync(1000);
    await settle();
    expect(calls.filter(item => item.action === "SAVE")).toEqual([]);
  });
});

describe("races between replies, autosave and plan switching", () => {
  const indexReply = (): Reply => ({ status: 200, body: { workspaces: [...sources.values()], canCreate: true } });
  const saves = () => calls.filter(body => body.action === "SAVE");
  async function editAndStartAutosave(branchName = "Edição local") {
    if (!current.input) throw new Error("Workspace not loaded");
    current.update({ ...current.input, branchName });
    await settle();
    await vi.advanceTimersByTimeAsync(850);
    await settle();
  }

  it("does not let the autosave reply of the previous plan reach the one opened meanwhile", async () => {
    const reply = deferred<Reply>();
    pendingSave = reply.promise;
    await editAndStartAutosave();
    expect(saves()).toHaveLength(1);
    current.open("plan-07", true);
    await settle();
    reply.resolve({ status: 200, body: { ...workspace(), revision: 3, input: saves()[0].input } });
    await settle();
    expect(current.workspace?.id).toBe("plan-07");
    expect(current.input?.branchCode).toBe("07");
    expect(current.workspace?.revision).toBe(2);
    expect(current.dirty).toBe(false);
    expect(current.saveState).toBe("saved");
    expect(current.error).toBe("");
  });

  it("waits for the autosave in flight before switching and never writes the same edit twice", async () => {
    const reply = deferred<Reply>();
    pendingSave = reply.promise;
    await editAndStartAutosave();
    current.saveAndOpen("plan-07");
    await settle();
    expect(current.workspace?.id).toBe("plan-08");
    const saved = { ...workspace(), revision: 3, input: saves()[0].input as EscalaInput };
    sources.set("plan-08", saved);
    reply.resolve({ status: 200, body: saved });
    await settle();
    expect(saves()).toHaveLength(1);
    expect(current.workspace?.id).toBe("plan-07");
    expect(current.busy).toBe("");
  });

  it("keeps the local edit on a revision conflict and never writes over the newer revision", async () => {
    const newer = workspace();
    newer.revision = 5;
    newer.input.branchName = "Alterado em outro computador";
    sources.set("plan-08", newer);
    pendingSave = Promise.resolve({ status: 409, body: { error: { code: "ESCALA_STALE_REVISION", message: "Outra revisão" } } });
    await editAndStartAutosave();
    expect(current.saveState).toBe("conflict");
    expect(current.input?.branchName).toBe("Edição local");
    expect(current.dirty).toBe(true);
    await editAndStartAutosave("Mais uma edição");
    await vi.advanceTimersByTimeAsync(5_000);
    await settle();
    expect(saves()).toHaveLength(1);
    current.compareLatest();
    await settle();
    expect(current.conflict?.revision).toBe(5);
    expect(current.input?.branchName).toBe("Mais uma edição");
    expect(saves()).toHaveLength(1);
  });

  it("never repeats a failed command by itself", async () => {
    pendingSave = null;
    createReply = { status: 500, body: { error: { code: "INTERNAL_ERROR", message: "Falha do servidor" } } };
    current.createMonth("06", "2027-01");
    await settle();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(calls.filter(body => body.action === "CREATE_MONTH")).toHaveLength(1);
    expect(current.error).toBe("Não foi possível concluir esta ação.");
    expect(current.busy).toBe("");
  });

  it("ignores the plan that arrives after the session was locked", async () => {
    const reply = deferred<Reply>();
    pendingReads.set("plan-07", reply.promise);
    await open("plan-07");
    window.dispatchEvent(new Event("escalas:unlock-required"));
    reply.resolve({ status: 200, body: sources.get("plan-07") });
    await settle();
    expect(current.workspace?.id).toBe("plan-08");
    expect(current.error).toContain("Sua sessão terminou");
  });

  it("ignores the list that arrives after the session was locked", async () => {
    const reply = deferred<Reply>();
    pendingReads.set(null, reply.promise);
    await remountAccessScope();
    window.dispatchEvent(new Event("escalas:unlock-required"));
    reply.resolve(indexReply());
    await settle();
    expect(current.workspaces).toEqual([]);
    expect(current.indexFailed).toBe(false);
    expect(current.error).toContain("Sua sessão terminou");
  });

  it("never shows the list read by the previous access scope while the new one loads", async () => {
    expect(current.workspaces).toHaveLength(2);
    const reply = deferred<Reply>();
    pendingReads.set(null, reply.promise);
    await remountAccessScope();
    expect(current.workspaces).toEqual([]);
    expect(current.canCreate).toBe(false);
    expect(current.busy).toBe("Carregando planejamentos…");
    reply.resolve(indexReply());
    await settle();
    expect(current.workspaces).toHaveLength(2);
    expect(current.busy).toBe("");
  });

  it("clears the list and asks for access again when the list is refused", async () => {
    const locked = vi.fn();
    window.addEventListener("escalas:unlock-required", locked);
    pendingReads.set(null, Promise.resolve({ status: 403, body: { error: { code: "FORBIDDEN", message: "Sem acesso" } } }));
    await remountAccessScope();
    expect(current.workspaces).toEqual([]);
    expect(current.canCreate).toBe(false);
    expect(current.indexFailed).toBe(false);
    expect(locked).toHaveBeenCalled();
    expect(current.error).toContain("Sua sessão terminou");
  });

  it("reports a failed list with its operation and reads it again only when asked", async () => {
    pendingReads.set(null, Promise.resolve({ status: 500, body: { error: { code: "INTERNAL_ERROR", message: "Falha do servidor" } } }));
    reads = [];
    await remountAccessScope();
    await vi.advanceTimersByTimeAsync(60_000);
    await settle();
    expect(reads).toEqual([null]);
    expect(current.indexFailed).toBe(true);
    expect(current.problem?.diagnostic?.operation).toBe("Listar planejamentos");
    current.retryIndex();
    await settle();
    expect(current.indexFailed).toBe(false);
    expect(current.workspaces).toHaveLength(2);
    expect(current.error).toBe("");
  });
});
