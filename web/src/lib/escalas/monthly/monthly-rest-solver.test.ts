import { expect, it, vi } from "vitest";
import { newEmployee, newInput } from "../../../components/escalas/workspace/workspace-model";
import { dateRange } from "../dates";
import { solveEscala } from "../solver/solver-client";
import { requestSolver } from "../solver/solver-transport";
import { validateEscala } from "../validation/validation";

vi.mock("../solver/solver-transport", () => ({ requestSolver: vi.fn() }));

it("keeps inferred rest out of the worker and accepts a coverage-neutral exchange without another solve", async () => {
  const input = newInput("06", "BIG sintético", "2027-01", 42);
  input.startDate = "2027-01-11";
  input.endDate = "2027-01-17";
  input.visibleMonth = undefined;
  input.planningWeekStartsOn = "MONDAY";
  input.policy = {
    ...input.policy,
    validFrom: input.startDate,
    validUntil: input.endDate,
    holidayDates: [],
    closedDates: [],
    paidHolidayDates: [],
    authorizedHolidayDates: [],
  };
  const shiftId = input.shifts[0].id;
  input.employees = ["A", "B"].map(id => ({
    ...newEmployee(42, shiftId),
    id,
    name: `Pessoa ${id}`,
    registration: id,
    role: "Repositor",
    sector: "Loja",
    activeFrom: input.startDate,
  }));
  input.demands = [
    {
      id: "presença",
      date: "2027-01-14",
      minimum: 1,
      start: 540,
      end: 600,
      sector: "Loja",
      role: "Repositor",
    },
  ];
  const workerDays = input.employees.flatMap(({ id }) =>
    dateRange(input.startDate, input.endDate).map((date, index) => ({
      employeeId: id,
      date,
      ...(index === 6 || index === (id === "A" ? 1 : 3) ? { kind: "OFF" as const } : { kind: "WORK" as const, shiftId }),
    })),
  );
  expect(validateEscala({ ...input, assignments: workerDays }).issues.filter(issue => issue.severity === "ERROR")).toEqual([]);
  vi.mocked(requestSolver).mockResolvedValue({ status: "OPTIMAL", message: "Sintético", wallTimeSeconds: 1, assignments: workerDays });
  const result = await solveEscala(input, {
    monthlyHints: {
      clocks: new Map(),
      restDays: new Map([
        ["A", [3]],
        ["B", [1]],
      ]),
    },
  });
  expect(requestSolver).toHaveBeenCalledOnce();
  const [worker] = vi.mocked(requestSolver).mock.calls[0];
  expect(worker.employees.map(person => person.preferredOffDays)).toEqual([[], []]);
  expect(worker).not.toHaveProperty("monthlyHints");
  expect(result.status).toBe("FEASIBLE");
  expect(result.assignments).toContainEqual({ employeeId: "A", date: "2027-01-14", kind: "OFF", locked: false });
  expect(result.assignments).toContainEqual({ employeeId: "B", date: "2027-01-12", kind: "OFF", locked: false });
  expect(validateEscala({ ...input, assignments: result.assignments }).valid).toBe(true);
  expect(input.assignments).toEqual([]);
});
