import { describe, expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import type { TurnoTxtRow } from "./domain";
import { readTurnoExportCheckpoints, storeTurnoExportCheckpoints, turnoIssueLines } from "./export-checkpoints";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

const row: TurnoTxtRow = {
  registration: "0007",
  branchCode: "01",
  code: 1500,
  markings: ["08:00", "12:00", "13:00", "17:24"],
};

describe("issued shift export checkpoints", () => {
  it("identifies a catalog entry by its permanent code and records its exact geometry once", () => {
    const rows = [row, { ...row, registration: "0012" }, { ...row, code: 1509, catalogConfirmed: true as const },
      { ...row, code: 1499, fromValidator: true as const, validatorCodeText: "1499" }];
    expect(turnoIssueLines("CADASTRO", rows, "company")).toEqual(turnoIssueLines("CADASTRO", [row], "company"));
    const [line] = turnoIssueLines("CADASTRO", rows, "company");
    expect(line).toEqual({ subject: "1500", signature: expect.stringMatching(/^[0-9a-f]{64}$/) });
    const changed: TurnoTxtRow = { ...row, markings: ["08:00", "12:00", "13:00", "17:30"] };
    expect(turnoIssueLines("CADASTRO", [changed], "company")[0]).not.toEqual(line);
    expect(() => turnoIssueLines("CADASTRO", [row, changed], "company"))
      .toThrow(expect.objectContaining({ code: "TURNO_EXPORT_LINE_CONFLICT" }));
  });

  it("tracks the exact textual registration within the tenant and ignores plan metadata that is absent from the TXT", () => {
    const [line] = turnoIssueLines("VINCULOS", [row], "company");
    const otherBranch = { ...row, branchCode: "02", workspaceId: "new-month", revision: 3 };
    expect(turnoIssueLines("VINCULOS", [otherBranch], "company")).toEqual([line]);
    expect(line.subject).toMatch(/^[0-9a-f]{64}$/);
    expect(turnoIssueLines("VINCULOS", [{ ...row, registration: "7" }], "company")[0].subject).not.toBe(line.subject);
    expect(turnoIssueLines("VINCULOS", [row], "other-company")[0].subject).not.toBe(line.subject);
    const [linked] = turnoIssueLines("VINCULOS", [{ ...row, code: 1501 }], "company");
    expect(linked).toEqual({ ...line, signature: expect.any(String) });
    expect(linked.signature).not.toBe(line.signature);
    const [differentClock] = turnoIssueLines("VINCULOS", [{ ...row, markings: ["08:00", "12:00", "13:00", "17:30"] }], "company");
    expect(differentClock.signature).not.toBe(line.signature);
  });

  it("recognizes a zero-padded payroll code exactly as it is serialized", () => {
    const legacy: TurnoTxtRow = { ...row, code: 7, fromValidator: true, validatorCodeText: "0007" };
    const [padded] = turnoIssueLines("VINCULOS", [legacy], "company");
    const [unformatted] = turnoIssueLines("VINCULOS", [{ ...legacy, validatorCodeText: undefined }], "company");
    expect(padded.subject).toBe(unformatted.subject);
    expect(padded.signature).not.toBe(unformatted.signature);
    expect(turnoIssueLines("VINCULOS", [{ ...row, catalogConfirmed: true }], "company"))
      .toEqual(turnoIssueLines("VINCULOS", [row], "company"));
  });

  it("reads only the selected subjects for the requested tenant and file format", async () => {
    const emittedAt = new Date("2026-12-10T15:00:00Z");
    const findMany = vi.fn().mockResolvedValue([{ subject: "1500", signature: "digest", batchId: "batch", emittedAt }]);
    const db = { escalaTurnoExportCheckpoint: { findMany } } as unknown as NonNullable<Parameters<typeof readTurnoExportCheckpoints>[3]>;
    expect(await readTurnoExportCheckpoints("company", "CADASTRO", [], db)).toEqual(new Map());
    expect(findMany).not.toHaveBeenCalled();
    const result = await readTurnoExportCheckpoints("company", "CADASTRO", ["1500", "1500", "1501"], db);
    expect(findMany).toHaveBeenCalledWith({
      where: { tenantId: "company", format: "CADASTRO", subject: { in: ["1500", "1501"] } },
      select: { subject: true, signature: true, batchId: true, emittedAt: true },
    });
    expect(result).toEqual(new Map([["1500", { signature: "digest", batchId: "batch", emittedAt }]]));
  });

  it("writes parameterized batches and guards against older emissions and identical reissues", async () => {
    const write = vi.fn(async (_query: Prisma.Sql) => 0);
    const tx = { $executeRaw: write } as unknown as Parameters<typeof storeTurnoExportCheckpoints>[0];
    const batchId = "7c51cac3-299a-4cd6-81c2-3cc955f5b9ce";
    const emittedAt = new Date("2026-12-10T15:00:00Z");
    const [line] = turnoIssueLines("VINCULOS", [row], "company");
    const lines = Array.from({ length: 1001 }, (_, i) => ({ ...line, subject: String(i) }));
    const meta = { tenantId: "company", format: "VINCULOS" as const, batchId, emittedAt };
    await storeTurnoExportCheckpoints(tx, { ...meta, lines: [] });
    expect(write).not.toHaveBeenCalled();
    await storeTurnoExportCheckpoints(tx, { ...meta, lines });
    expect(write).toHaveBeenCalledTimes(2);
    const [first, second] = write.mock.calls.map(([query]) => query);
    expect(first.values).toHaveLength(6000);
    expect(first.text).toContain('ON CONFLICT ("tenantId", "format", "subject") DO UPDATE');
    expect(first.text).toContain('"signature" <> EXCLUDED."signature"');
    expect(first.text).toContain('"emittedAt" <= EXCLUDED."emittedAt"');
    expect(second.values).toEqual(["company", "VINCULOS", "1000", line.signature, batchId, emittedAt]);
  });
});
