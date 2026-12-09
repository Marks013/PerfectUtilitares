import { afterEach, expect, it, vi } from "vitest";
import { newLegacyInput } from "./legacy-calendar-test-fixture";
import { requestSolver } from "./solver-transport";

vi.mock("node:fs", async original => ({
  ...await original<typeof import("node:fs")>(),
  openSync: () => 12,
  fstatSync: () => ({ isFile: () => true, mode: 0o600, size: 64 }),
  readFileSync: () => "a".repeat(64),
  closeSync: () => undefined,
}));

afterEach(() => { vi.unstubAllEnvs(); vi.unstubAllGlobals(); });

it("envia apenas as chaves de exclusão do treinamento no protocolo privado", async () => {
  vi.stubEnv("ESCALAS_SOLVER_URL", "http://solver.invalid:8080");
  const input = newLegacyInput("01", "Origem", "2026-11", 40);
  input.employees = [
    { id: "e1", registration: "0001", name: "Pessoa teste", sector: "Loja", role: "Cargo teste", weeklyHours: 40,
      shiftIds: ["day"], activeFrom: "2020-01-01", offMode: "VARIABLE", fixedOffDays: [], offPattern: "ANY", maxConsecutiveSundays: 2,
      preferredOffDays: [], historyKnown: false, history: [] },
  ];
  const date = input.startDate;
  input.assignments = [{ employeeId: "e1", date, kind: "WORK", shiftId: "day", locked: true }];
  input.trainingTransfers = [{ id: "training-1", direction: "OUTBOUND", peerWorkspaceId: "destino", peerBranchCode: "02",
    employeeId: "e1", registration: "0001", employeeName: "Pessoa teste", startDate: date, endDate: date, days: [{ date, kind: "WORK" }] }];
  const fetch = vi.fn(async (_url: unknown, _options: RequestInit) => Response.json({ status: "FEASIBLE" }));
  vi.stubGlobal("fetch", fetch);
  await expect(requestSolver(input)).resolves.toEqual({ status: "FEASIBLE" });
  const body = JSON.parse(String(fetch.mock.calls[0][1].body)).input;
  expect(body).not.toHaveProperty("trainingTransfers");
  expect(body._trainingCoverageExclusions).toEqual([{ employeeId: "e1", date }]);
  expect(body.assignments).toEqual(input.assignments);
});
