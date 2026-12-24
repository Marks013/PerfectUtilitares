import { describe, expect, it } from "vitest";
import { planTrainingDay, planTrainingWorkMark } from "./training-assignment-plan";
import { trainingPlacementSchema } from "./training-placement";
import type { EscalaAssignment, EscalaShift } from "../types";

const subject = { registration: "0007", originBranchCode: "06", employeeId: "worker-7" };
const placements = [
  trainingPlacementSchema.parse({
    id: "training-1",
    registration: subject.registration,
    fromBranchCode: "06",
    toBranchCode: "07",
    startDate: "2026-12-13",
    endDate: "2026-12-19",
  }),
];
const duty = (date: string): EscalaAssignment => ({ employeeId: subject.employeeId, date, kind: "DUTY" });
const work = (date: string, shiftId = "day"): EscalaAssignment => ({
  employeeId: subject.employeeId,
  date,
  kind: "WORK",
  shiftId,
  locked: true,
});
const dayShift: EscalaShift = {
  id: "day",
  name: "Jornada original",
  segments: [
    { start: 480, end: 720, kind: "WORK" },
    { start: 720, end: 780, kind: "BREAK" },
    { start: 780, end: 800, kind: "PAID_BREAK" },
    { start: 800, end: 980, kind: "WORK" },
  ],
};
const nightShift: EscalaShift = {
  id: "night",
  name: "Virada",
  segments: [{ start: 1320, end: 1560, kind: "WORK" }],
};

describe("training assignment plan", () => {
  it("moves only the official registration on inclusive dates and returns it to origin on the next day", () => {
    expect(planTrainingDay(placements, subject, "2026-12-12")).toEqual({
      kind: "ORIGIN",
      date: "2026-12-12",
      branchCode: "06",
      allowSectorCoverage: true,
    });
    for (const date of ["2026-12-13", "2026-12-19"]) {
      expect(planTrainingDay(placements, subject, date)).toEqual({
        kind: "TRAINING_DESTINATION",
        date,
        branchCode: "07",
        placementId: "training-1",
        allowSectorCoverage: false,
      });
    }
    expect(planTrainingDay(placements, subject, "2026-12-20")).toMatchObject({ kind: "ORIGIN", branchCode: "06" });
    expect(planTrainingDay(placements, { ...subject, registration: "7" }, "2026-12-14")).toMatchObject({ kind: "ORIGIN" });
  });

  it("admits only one branch on each date even if both attempt to assign that person", () => {
    const assignment = duty("2026-12-14");
    expect(planTrainingWorkMark(placements, subject, { branchCode: "007", assignment })).toMatchObject({
      allowSectorCoverage: false,
      paidMinutes: null,
    });
    expect(() => planTrainingWorkMark(placements, subject, { branchCode: "06", assignment })).toThrow(
      expect.objectContaining({ code: "ESCALA_TRAINING_WRONG_BRANCH", status: 409 }),
    );
    const after = duty("2026-12-20");
    expect(planTrainingWorkMark(placements, subject, { branchCode: "06", assignment: after })).toMatchObject({ allowSectorCoverage: true });
    expect(() => planTrainingWorkMark(placements, subject, { branchCode: "07", assignment: after })).toThrow(
      expect.objectContaining({ code: "ESCALA_TRAINING_WRONG_BRANCH" }),
    );
  });

  it("keeps WORK and its full paid minutes (including paid breaks) but vetoes sector coverage at the destination", () => {
    const mark = Object.freeze({ branchCode: "07", assignment: Object.freeze(work("2026-12-14")), shift: dayShift });
    const before = structuredClone(mark);
    expect(planTrainingWorkMark(placements, subject, mark)).toMatchObject({ paidMinutes: 440, allowSectorCoverage: false });
    expect(mark).toEqual(before);
    expect(mark.assignment.kind).toBe("WORK");
  });

  it("rejects a shift that crosses midnight into either change of branch", () => {
    for (const [branchCode, date, next] of [
      ["06", "2026-12-12", "2026-12-13"],
      ["07", "2026-12-19", "2026-12-20"],
    ]) {
      expect(() => planTrainingWorkMark(placements, subject, { branchCode, assignment: work(date, "night"), shift: nightShift })).toThrow(
        expect.objectContaining({ code: "ESCALA_TRAINING_WRONG_BRANCH", message: expect.stringContaining(next) }),
      );
    }
    expect(
      planTrainingWorkMark(placements, subject, {
        branchCode: "07",
        assignment: work("2026-12-18", "night"),
        shift: nightShift,
      }),
    ).toMatchObject({
      paidMinutes: 240,
      allowSectorCoverage: false,
      days: [{ date: "2026-12-18" }, { date: "2026-12-19" }],
    });
  });

  it("does not count the following date if the shift ends exactly at midnight", () => {
    const shift = { ...nightShift, segments: [{ ...nightShift.segments[0], end: 1440 }] };
    expect(
      planTrainingWorkMark(placements, subject, {
        branchCode: "07",
        assignment: work("2026-12-19", "night"),
        shift,
      }),
    ).toMatchObject({ paidMinutes: 120, days: [{ date: "2026-12-19" }] });
  });

  it("does not authorize off-days, absences, another person's mark or invented payroll hours", () => {
    for (const kind of ["OFF", "ABSENCE", "HOLIDAY"] as const) {
      expect(() =>
        planTrainingWorkMark(placements, subject, {
          branchCode: "07",
          assignment: { ...duty("2026-12-14"), kind },
        }),
      ).toThrow(expect.objectContaining({ code: "ESCALA_TRAINING_INVALID_WORK" }));
    }
    expect(() =>
      planTrainingWorkMark(placements, subject, {
        branchCode: "07",
        assignment: { ...duty("2026-12-14"), employeeId: "another-worker" },
      }),
    ).toThrow(expect.objectContaining({ code: "ESCALA_TRAINING_INVALID_WORK" }));
    expect(() =>
      planTrainingWorkMark(placements, subject, {
        branchCode: "07",
        assignment: duty("2026-12-14"),
        shift: dayShift,
      }),
    ).toThrow(expect.objectContaining({ code: "ESCALA_TRAINING_INVALID_SHIFT" }));
    expect(() =>
      planTrainingWorkMark(placements, subject, {
        branchCode: "07",
        assignment: work("2026-12-14", "another-shift"),
        shift: dayShift,
      }),
    ).toThrow(expect.objectContaining({ code: "ESCALA_TRAINING_INVALID_SHIFT" }));
  });

  it("does not silently use a training event after a permanent transfer", () => {
    expect(() => planTrainingDay(placements, { ...subject, originBranchCode: "08" }, "2026-12-14")).toThrow(
      expect.objectContaining({ code: "ESCALA_TRAINING_ORIGIN_CHANGED" }),
    );
  });
});
