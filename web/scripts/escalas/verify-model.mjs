/** Run with <python-executable>, or --docker <existing-local-image> for an isolated processor. */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { validateEscala } from "../../src/lib/escalas/validation/validation.ts";
import { dateRange, dayOfWeek, visibleDates } from "../../src/lib/escalas/dates.ts";
import { prepareGeneration } from "../../src/lib/escalas/generation/generation.ts";

const runtime = process.argv[2];
const image = process.argv[3];
const properties = process.argv.includes("--properties");
if (!runtime || (runtime === "--docker" && !image)) {
  throw new Error("Informe o Python com OR-Tools instalado ou --docker <imagem local>.");
}

function saturdayParityInput() {
  const oldShift = {
    id: "parity-old-42",
    name: "Synthetic 42h",
    segments: [
      { start: 480, end: 720, kind: "WORK" },
      { start: 720, end: 780, kind: "BREAK" },
      { start: 780, end: 1044, kind: "WORK" },
    ],
  };
  const preparedShift = structuredClone(oldShift);
  preparedShift.id = "parity-prepared-40";
  preparedShift.name = "Synthetic 40h";
  preparedShift.segments[2].end = 1020;
  const input = {
    schemaVersion: 1,
    branchCode: "PARITY",
    branchName: "Synthetic parity",
    startDate: "2026-10-26",
    endDate: "2026-12-06",
    visibleMonth: "2026-11",
    defaultWeeklyHours: 40,
    generationMode: "DAYS_AND_HOURS",
    timeZone: "America/Sao_Paulo",
    policy: {
      source: "Synthetic reference",
      validFrom: "2026-01-01",
      validUntil: "2026-12-31",
      reviewed: true,
      reviewedBy: "Synthetic",
      weeklyLimit: 44,
      dailyLimitMinutes: 528,
      compensationAuthorized: true,
      minInterShiftMinutes: 660,
      minWeeklyRestMinutes: 2100,
      minMealMinutes: 60,
      maxConsecutiveWorkDays: 5,
      closedDates: [],
      holidayDates: [],
      authorizedHolidayDates: [],
      holidayRestAllowed: false,
      nightWorkReviewed: false,
    },
    shifts: [oldShift, preparedShift],
    demands: [],
    employees: [
      {
        id: "parity-person",
        registration: "001",
        name: "Synthetic person",
        sector: "Synthetic sector",
        role: "Repositor",
        weeklyHours: 40,
        weeklyHoursMode: "BRANCH",
        shiftIds: [preparedShift.id],
        activeFrom: "",
        planningEnabled: true,
        offMode: "VARIABLE",
        fixedOffDays: [],
        offPattern: "ANY",
        maxConsecutiveSundays: 1,
        sundayRestRule: "PROTECTIVE",
        preferredOffDays: [],
        historyKnown: false,
        history: [],
      },
    ],
    assignments: dateRange("2026-10-26", "2026-12-06").map(date => ({
      employeeId: "parity-person",
      date,
      ...(dayOfWeek(date) >= 1 && dayOfWeek(date) <= 5 ? { kind: "WORK", shiftId: oldShift.id } : { kind: "OFF" }),
    })),
  };
  const before = structuredClone(input);
  const prepared = prepareGeneration(input).input;
  assert.deepEqual(input, before, "Preparation must preserve the saved synthetic draft");
  assert.equal(prepared.restRulesVersion, 3);
  assert(prepared.assignments.some(day => day.kind === "WORK" && day.shiftId === oldShift.id));
  assert(!prepared.employees[0].shiftIds.includes(oldShift.id));
  assert(prepared.demands.every(demand => demand.estimated === true));
  return prepared;
}
const directory = fileURLToPath(new URL("../../ops/escalas/", import.meta.url));
const source =
  `
import json, calendar, copy
from datetime import date, timedelta
from test_solver import fixture, make_untimed
from ` +
  `solver import solve, days_between

scenarios = []
data = fixture(42, people=4, ` +
  `weeks=2)
data["policy"]["maxConsecutiveWorkDays"] = 5
data["demands"] = [{"id": f"day-{index}", "date": day, "sector": ` +
  `"Reposição",
                    "start": 480, "end": 720, "minimum": 1}
                   for index, day in ` +
  `enumerate(days_between(data["startDate"], data["endDate"]))]
scenarios.append(("timed-42h-confirmed-coverage", data, ` +
  `{"publishable": True}))

data = fixture(40, people=3, weeks=2)
for person in data["employees"]:
    ` +
  `make_untimed(person)
    person["scheduleMode"] = "MISSING"
data["shifts"] = ` +
  `[]
scenarios.append(("missing-clock-presence-only", data, {"missing": True}))

data = fixture(40, people=1, ` +
  `weeks=4)
make_untimed(data["employees"][0])
data["employees"][0].update(history=[], historyKnown=False, ` +
  `sundayRestRule="PROTECTIVE")
scenarios.append(("single-leader-protective-rotation", data, {}))

data = ` +
  `fixture(40)
make_untimed(data["employees"][0])
data["employees"][0]["scheduleMode"] = "MISSING"
for entry in ` +
  `data["employees"][0]["history"][-6:]:
    entry["kind"] = "DUTY"
scenarios.append(("history-six-duties-boundary-rest", ` +
  `data, {"firstOff": True, "missing": True}))

for month, expected_days in [("2026-02", 28), ("2024-02", 29), ("2026-11", ` +
  `30), ("2026-10", 31)]:
    year, number = map(int, month.split("-"))
    first = date(year, number, 1)
    last = ` +
  `date(year, number, calendar.monthrange(year, number)[1])
    start = first - timedelta(days=first.weekday())
    end = ` +
  `last + timedelta(days=6 - last.weekday())
    data = fixture(40, people=2, weeks=((end - start).days + 1) // 7, ` +
  `start_date=start.isoformat())
    data["visibleMonth"] = month
    data["policy"].update(validFrom="2020-01-01", ` +
  `validUntil="2030-12-31")
    for person in data["employees"]:
        person.update(history=[], historyKnown=False, ` +
  `sundayRestRule="PROTECTIVE")
    scenarios.append((f"civil-month-{expected_days}-days", data, {"visibleDays": ` +
  `expected_days}))

data = fixture(40)
for entry in data["employees"][0]["history"][-6:]:
    entry.update(kind="WORK", ` +
  `shiftId="day")
data["assignments"] = [{"employeeId": "p0", "date": data["startDate"], "kind": "WORK",
                  ` +
  `      "shiftId": "day", "locked": True}]
scenarios.append(("infeasible-seven-day-streak", data, {"infeasible": ` +
  `"WORK_STREAK"}))

data = fixture(40)
make_untimed(data["employees"][0])
data["employees"][0]["scheduleMode"] = ` +
  `"MISSING"
data["demands"] = [{"id": "confirmed", "date": data["startDate"], "sector": "Reposição",
                    ` +
  `"start": 480, "end": 720, "minimum": 1}]
scenarios.append(("missing-clock-cannot-fill-hourly-minimum", data, ` +
  `{"infeasible": "COVERAGE_DEFICIT"}))

data = fixture(40)
person = ` +
  `data["employees"][0]
make_untimed(person)
person["scheduleMode"] = "MISSING"
person["planningFuture"] = [{"employeeId": ` +
  `"p0", "date": (date.fromisoformat(data["endDate"]) + timedelta(days=offset)).isoformat(),
                             ` +
  `"kind": "DUTY"} for offset in range(1, 7)]
scenarios.append(("future-six-duties-preserve-boundary-rest", data, ` +
  `{"missing": True, "lastOff": True, "currentDays": 7}))
blocked = copy.deepcopy(data)
blocked["assignments"] = ` +
  `[{"employeeId": "p0", "date": data["endDate"], "kind": "DUTY", "locked": ` +
  `True}]
scenarios.append(("future-six-duties-reject-locked-work", blocked, {"infeasible": "WORK_STREAK"}))

data = ` +
  `fixture(40)
person = data["employees"][0]
make_untimed(person)
person["sundayRestRule"] = ` +
  `"PROTECTIVE"
person["planningFuture"] = [{"employeeId": "p0", "date": "2026-11-15", "kind": ` +
  `"DUTY"}]
scenarios.append(("future-sunday-preserves-current-rest", data, {"lastOff": True, "currentDays": 7}))
blocked ` +
  `= copy.deepcopy(data)
blocked["assignments"] = [{"employeeId": "p0", "date": data["endDate"], "kind": "DUTY", "locked": ` +
  `True}]
scenarios.append(("future-sunday-rejects-locked-work", blocked, {"infeasible": "SUNDAY_ROTATION"}))

data = ` +
  `fixture(40)
person = data["employees"][0]
data["shifts"].append({"id": "late", "name": "Tarde", "segments": [
    ` +
  `{"start": 780, "end": 1020, "kind": "WORK"}, {"start": 1020, "end": 1080, "kind": "BREAK"},
    {"start": 1080, "end": ` +
  `1320, "kind": "WORK"}]})
person["shiftIds"] = ["day", "late"]
person["planningFuture"] = [{"employeeId": "p0", "date": ` +
  `"2026-11-09", "kind": "WORK", "shiftId": "day"}]
scenarios.append(("future-shift-preserves-intershift-rest", data, ` +
  `{"lastNotShift": "late", "totalMinutes": 2400, "currentDays": 7}))
blocked = copy.deepcopy(data)
blocked["assignments"] ` +
  `= [{"employeeId": "p0", "date": data["endDate"], "kind": "WORK", "shiftId": "late", "locked": ` +
  `True}]
scenarios.append(("future-shift-rejects-short-locked-rest", blocked, {"infeasible": ` +
  `"INTER_SHIFT_REST"}))
blocked = copy.deepcopy(data)
blocked["employees"][0]["planningFuture"] = [{"employeeId": "p0", ` +
  `"date": "2026-11-09", "kind": "OFF"},
                                           {"employeeId": "p0", "date": ` +
  `"2026-11-10", "kind": "WORK", "shiftId": "day"}]
blocked["assignments"] = [{"employeeId": "p0", "date": ` +
  `data["endDate"], "kind": "WORK", "shiftId": "late", "locked": ` +
  `True}]
scenarios.append(("future-rest-rejects-short-weekly-interval", blocked, {"infeasible": "WEEKLY_REST"}))

data = ` +
  `fixture(40)
person = data["employees"][0]
make_untimed(person)
person["offPattern"] = ` +
  `"CONSECUTIVE"
person["planningFuture"] = [{"employeeId": "p0", "date": "2026-11-09", "kind": "OFF"},
                   ` +
  `          {"employeeId": "p0", "date": "2026-11-10", "kind": "DUTY"}]
# A weekly pair can adjoin a known OFF on the ` +
  `other side of either boundary.
boundary = copy.deepcopy(data)
boundary["restRulesVersion"] = 1
boundary["assignments"] ` +
  `= [{"employeeId": "p0", "date": day, "kind": "OFF" if index < 2 else "DUTY"}
                           for index, day ` +
  `in enumerate(days_between(data["startDate"], ` +
  `data["endDate"]))]
scenarios.append(("future-consecutive-rest-warns-on-three-off-boundary", boundary,
                  ` +
  `{"restBoundaryWarning": [["2026-10-31", "2026-11-02"], ["2026-11-07", "2026-11-09"]], "currentDays": 7}))

# Clock-only ` +
  `generation cannot redistribute the OFFs to escape a forbidden run.
four_across = ` +
  `copy.deepcopy(boundary)
four_across["generationMode"] = ` +
  `"HOURS_ONLY"
scenarios.append(("future-consecutive-rest-rejects-four-off-boundary", four_across, {"infeasible": ` +
  `"CONSECUTIVE_REST_LIMIT"}))
same_week = copy.deepcopy(four_across)
same_week["assignments"][2]["kind"] = ` +
  `"OFF"
next(entry for entry in same_week["employees"][0]["history"] if entry["date"] == "2026-11-01")["kind"] = ` +
  `"ABSENCE"
scenarios.append(("future-consecutive-rest-rejects-three-off-in-one-week", same_week, {"infeasible": ` +
  `"CONSECUTIVE_REST_LIMIT"}))
# Match the viable Python regression: absence is not OFF, allowing the boundary ` +
  `pair.
next(entry for entry in person["history"] if entry["date"] == "2026-10-31")["kind"] = ` +
  `"ABSENCE"
scenarios.append(("future-consecutive-rest-preserves-current-neighbor", data, {"lastOff": True, ` +
  `"currentDays": 7}))
blocked = copy.deepcopy(data)
blocked["assignments"] = [{"employeeId": "p0", "date": day, "kind": ` +
  `"OFF" if index < 2 else "DUTY",
                           **({"locked": True} if day == data["endDate"] else {})}
     ` +
  `                     for index, day in enumerate(days_between(data["startDate"], ` +
  `data["endDate"]))]
scenarios.append(("future-consecutive-rest-rejects-locked-work", blocked, {"infeasible": ` +
  `"CONSECUTIVE_OFF"}))

data = fixture(40)
person = ` +
  `data["employees"][0]
make_untimed(person)
person.update(offMode="FIXED", fixedOffDays=[0, 6], ` +
  `offPattern="CONSECUTIVE")
person["planningFuture"] = [{"employeeId": "p0", "date": "2026-11-09", "kind": ` +
  `"DUTY"}]
data["assignments"] = [{"employeeId": "p0", "date": day, "kind": "OFF" if index in (0, 6) else "DUTY"}
        ` +
  `               for index, day in enumerate(days_between(data["startDate"], ` +
  `data["endDate"]))]
scenarios.append(("future-work-overrides-inferred-rest-reservation", data, {"infeasible": ` +
  `"CONSECUTIVE_OFF"}))

data = fixture(40)
person = data["employees"][0]
data["shifts"].append({"id": "night", "name": ` +
  `"Noturno", "segments": [
    {"start": 1200, "end": 1440, "kind": "WORK"}, {"start": 1440, "end": 1500, "kind": ` +
  `"BREAK"},
    {"start": 1500, "end": 1740, "kind": ` +
  `"WORK"}]})
person["shiftIds"].append("night")
person["planningFuture"] = [{"employeeId": "p0", "date": "2026-11-09", ` +
  `"kind": "OFF"}]
data["assignments"] = [{"employeeId": "p0", "date": data["endDate"], "kind": "WORK", "shiftId": ` +
  `"night", "locked": True}]
scenarios.append(("current-overnight-cannot-occupy-future-rest", data, {"infeasible": ` +
  `"OFF_OCCUPIED"}))

${
  properties
    ? ""
    : `data = json.loads(${JSON.stringify(JSON.stringify(saturdayParityInput()))})
scenarios.append(("saturday-v3-full-horizon-42-to-40", data, {"saturdayParity": True}))
`
}` +
  `

${
  properties
    ? `from property_cases import cases
scenarios = []  # Base scenarios already run separately; generated checks must not repeat them.
generated = cases()
assert len(generated) == 30, 'All deterministic property cases must be generated'
for index, generated_input in enumerate(generated):
    scenarios.append((f"generated-property-{index}", generated_input, {}))
`
    : ""
}` +
  `

${
  properties
    ? ""
    : 'from test_sunday_week_integration import locked_roster\ndata = fixture(40, weeks=2, start_date="2026-11-01")\n' +
      'data["planningWeekStartsOn"] = "SUNDAY"\nlocked_roster(data, {"2026-11-02", "2026-11-05", "2026-11-08", "2026-11-11"})\n' +
      'scenarios.append(("sunday-week-timed-no-previous-week-credit", data, {"sundayWeeks": True}))\nuntimed = ' +
      'copy.deepcopy(data)\nmake_untimed(untimed["employees"][0])\nlocked_roster(untimed, {"2026-11-02", "2026-11-05", ' +
      '"2026-11-08", "2026-11-11"})\nscenarios.append(("sunday-week-untimed-no-fictitious-hours", untimed, {"sundayWeeks": ' +
      'True}))\ninvalid = copy.deepcopy(data)\nlocked_roster(invalid, {"2026-11-01", "2026-11-02", "2026-11-05", ' +
      '"2026-11-11"})\nscenarios.append(("sunday-week-rejects-borrowed-sunday", invalid, {"infeasible": "FIVE_BY_TWO"}))\n\n'
}` +
  `

${
  properties
    ? ""
    : `from test_explicit_rest_solver import scenario as explicit_rest_scenario

data = explicit_rest_scenario()
make_untimed(data["employees"][1])
scenarios.append(("branch02-closed-sunday-variable-second-rest", data, {"sundayWeeks": True, "explicitRest": True}))
data = explicit_rest_scenario()
first, second = data["employees"]
first.update(offMode="FIXED", fixedOffDays=[2, 6], fixedRestSlots=[{"enabled": True, "weekday": 2}, {"enabled": True, "weekday": 6}])
second.update(offMode="VARIABLE", fixedOffDays=[], fixedRestSlots=[{"enabled": False, "weekday": 2}, {"enabled": False, "weekday": 6}])
scenarios.append(("explicit-fixed-slots-and-disabled-dates", data, {"sundayWeeks": True, "explicitRest": True}))
data = explicit_rest_scenario(weeks=2)
data["assignments"] = [{"employeeId": "p0", "date": data["startDate"], "kind": "ABSENCE"}]
scenarios.append(("branch02-absence-is-not-sunday-off-credit", data, {"explicitRest": True}))
`
}` +
  `

for name, data, expectations in scenarios:
    before = copy.deepcopy(data) if expectations.get("saturdayParity") or ` +
  `expectations.get("explicitRest") else None
    solved = solve(data)
    if before is not None:
        assert data == ` +
  `before, 'Solver must preserve original assignments and continuity records'
    print(json.dumps({"name": name, "input": ` +
  `data, "result": solved, "expectations": expectations}))
`;
const command = runtime === "--docker" ? "docker" : runtime;
const args =
  runtime === "--docker"
    ? [
        "run",
        "--rm",
        "-i",
        "--pull=never",
        "--network",
        "none",
        "--read-only",
        "--cpus=1",
        "--memory=1536m",
        "--mount",
        `type=bind,src=${directory},dst=/model,readonly`,
        "--workdir",
        "/model",
        "--env",
        "PYTHONDONTWRITEBYTECODE=1",
        "--entrypoint",
        "python",
        image,
        "-",
      ]
    : ["-"];
const result = spawnSync(command, args, {
  cwd: directory,
  input: source,
  encoding: "utf8",
  timeout: 120_000,
  maxBuffer: 8 * 1024 * 1024,
});
if (result.error || result.status !== 0) {
  throw new Error("A execução dos cenários sintéticos no processador falhou.");
}
let passed = 0;
for (const line of result.stdout.trim().split("\n")) {
  const { name, input, result: solved, expectations } = JSON.parse(line);
  if (expectations.infeasible) {
    assert.equal(solved.status, "INFEASIBLE", name);
    assert.deepEqual(solved.assignments, [], name);
    const validation = validateEscala(input);
    assert(
      validation.issues.some(issue => issue.code === expectations.infeasible && issue.severity === "ERROR"),
      name,
    );
  } else {
    assert(["FEASIBLE", "OPTIMAL"].includes(solved.status), name);
    const expected = input.employees
      .filter(person => person.planningEnabled !== false)
      .flatMap(person =>
        dateRange(input.startDate, input.endDate)
          .filter(day => day >= person.activeFrom && (!person.activeUntil || day <= person.activeUntil))
          .map(day => `${person.id}\0${day}`),
      )
      .sort();
    const actual = solved.assignments.map(entry => `${entry.employeeId}\0${entry.date}`).sort();
    assert.deepEqual(actual, expected, `${name}: resposta completa, sem datas ausentes ou duplicadas`);
    for (const previous of input.assignments.filter(entry => entry.locked || entry.kind === "ABSENCE")) {
      const proposed = solved.assignments.find(entry => entry.employeeId === previous.employeeId && entry.date === previous.date);
      assert.equal(proposed?.kind, previous.kind, name);
      assert.equal(proposed?.shiftId, previous.shiftId, name);
      if (previous.locked) assert(proposed?.locked, name);
    }
    const validation = validateEscala({ ...input, assignments: solved.assignments });
    if (expectations.explicitRest) {
      for (const person of input.employees) {
        const records = solved.assignments.filter(day => day.employeeId === person.id);
        assert(
          records.filter(day => dayOfWeek(day.date) === 6).every(day => ["OFF", "ABSENCE", "HOLIDAY"].includes(day.kind)),
          name,
        );
        for (const weekday of person.fixedOffDays)
          assert(
            records.filter(day => dayOfWeek(day.date) === weekday).every(day => ["OFF", "ABSENCE", "HOLIDAY"].includes(day.kind)),
            name,
          );
      }
      // An independently forged recurring pair must be rejected, not accepted as fixed.
      const repeated = structuredClone(input);
      repeated.assignments = input.employees.flatMap(person =>
        dateRange(input.startDate, input.endDate).map(date => ({
          employeeId: person.id,
          date,
          ...(dayOfWeek(date) === 2 || dayOfWeek(date) === 6
            ? { kind: "OFF" }
            : person.scheduleMode === "UNTIMED"
              ? { kind: "DUTY" }
              : { kind: "WORK", shiftId: person.shiftIds[0] }),
        })),
      );
      const rejection = validateEscala(repeated, { solverProposal: true });
      assert(
        rejection.issues.some(issue => issue.code === "VARIABLE_REST_PATTERN_FIXED" && issue.severity === "ERROR"),
        name,
      );
    }
    assert(
      validation.valid,
      `${name}: ${validation.issues
        .filter(issue => issue.severity === "ERROR")
        .map(issue => issue.code)
        .join(", ")}`,
    );
    if (expectations.restBoundaryWarning) {
      const warnings = validation.issues.filter(issue => issue.code === "CONSECUTIVE_REST_WEEK_BOUNDARY");
      assert.equal(warnings.length, 1, name);
      assert.equal(warnings[0].severity, "WARNING", name);
      assert(
        expectations.restBoundaryWarning.some(([first, last]) => warnings[0].date === first && warnings[0].periodEnd === last),
        name,
      );
      assert(!validation.issues.some(issue => issue.code === "CONSECUTIVE_REST_LIMIT"), name);
    }
    if (expectations.sundayWeeks) {
      const dates = dateRange(input.startDate, input.endDate);
      assert.equal(dayOfWeek(dates[0]), 6, name);
      for (let offset = 0; offset < dates.length; offset += 7) {
        const week = new Set(dates.slice(offset, offset + 7));
        for (const person of input.employees) {
          const records = solved.assignments.filter(day => day.employeeId === person.id && week.has(day.date));
          assert.equal(records.filter(day => day.kind === "OFF").length, 2, name);
          assert.equal(records.filter(day => day.kind === "WORK" || day.kind === "DUTY").length, 5, name);
        }
      }
    }
    if (expectations.saturdayParity) {
      const saturdays = dateRange(input.startDate, input.endDate).filter(day => dayOfWeek(day) === 5);
      assert.deepEqual(saturdays, ["2026-10-31", "2026-11-07", "2026-11-14", "2026-11-21", "2026-11-28", "2026-12-05"]);
      for (const date of saturdays) {
        assert.equal(solved.assignments.find(day => day.date === date)?.kind, "WORK", `${name}: Saturday ${date}`);
      }
      assert(
        solved.assignments.every(day => day.kind !== "WORK" || day.shiftId !== "parity-old-42"),
        name,
      );
    }
    if (expectations.publishable)
      assert(
        validation.readyToPublish,
        `${name}: ${[...new Set(validation.issues.filter(issue => issue.severity !== "WARNING").map(issue => issue.code))].join(", ")}`,
      );
    if (expectations.missing) {
      assert(!validation.readyToPublish, name);
      assert(
        validation.issues.some(issue => issue.code === "MISSING_SCHEDULE"),
        name,
      );
      assert(
        solved.assignments.every(entry => entry.kind !== "WORK" && !entry.shiftId),
        name,
      );
      assert(
        validation.summaries.every(summary => summary.workedMinutes === 0),
        name,
      );
    }
    if (expectations.firstOff) {
      assert(
        solved.assignments.filter(entry => entry.date === input.startDate).every(entry => entry.kind === "OFF"),
        name,
      );
    }
    if (expectations.lastOff) {
      assert(
        solved.assignments.filter(entry => entry.date === input.endDate).every(entry => entry.kind === "OFF"),
        name,
      );
    }
    if (expectations.lastNotShift) {
      assert(
        solved.assignments.filter(entry => entry.date === input.endDate).every(entry => entry.shiftId !== expectations.lastNotShift),
        name,
      );
    }
    if (expectations.currentDays) {
      assert(
        validation.summaries.every(summary => summary.workDays + summary.offDays === expectations.currentDays),
        name,
      );
    }
    if (expectations.totalMinutes) {
      assert.equal(
        validation.summaries.reduce((sum, summary) => sum + summary.workedMinutes, 0),
        expectations.totalMinutes,
        name,
      );
    }
    if (expectations.visibleDays) {
      assert.equal(visibleDates(input).length, expectations.visibleDays, name);
      assert(
        validation.summaries.every(summary => summary.workDays + summary.offDays === expectations.visibleDays),
        name,
      );
    }
  }
  passed++;
  console.log(JSON.stringify({ scenario: name, verified: true, status: solved.status, seconds: solved.wallTimeSeconds }));
}
assert.equal(passed, properties ? 30 : 31, "Todos os cenários devem ter sido executados.");
console.log(JSON.stringify({ verified: true, scenarios: passed, processor: "CP-SAT", verifier: "TypeScript independent" }));
