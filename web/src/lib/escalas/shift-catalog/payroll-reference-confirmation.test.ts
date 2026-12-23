import { beforeEach, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { readLatestFpre113Confirmation } from "./payroll-reference-confirmation";

vi.mock("@/lib/db", () => import("@/test/db-fake"));
const findFirst = dbFake.models.AuditLog.first;
beforeEach(() => dbFake.reset());

it("lê a última confirmação da empresa e mantém a geometria de cada código", async () => {
  findFirst.mockResolvedValue({
    id: "latest",
    metadata: { tenantId: "t1", confirmedCodes: [1500], confirmedMarkings: { "1500": "08:00 12:00 13:00 17:00" } },
  });
  const latest = await readLatestFpre113Confirmation("t1");
  expect(latest).toEqual({ id: "latest", confirmedCodes: new Set([1500]), markingsByCode: new Map([[1500, "08:00 12:00 13:00 17:00"]]) });
  expect(findFirst).toHaveBeenCalledExactlyOnceWith({
    where: {
      action: "CREATE",
      entity: "EscalaFpre113Confirmation",
      RAW: "(? #> ?::text[] = ?::jsonb)",
      values: [{ column: "metadata" }, "{tenantId}", '"t1"'],
    },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, metadata: true },
  });
});

it("distingue uma conferência vazia de uma confirmação com geometria incompleta", async () => {
  findFirst
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: "empty", metadata: { confirmedCodes: [], confirmedMarkings: {} } })
    .mockResolvedValueOnce({ id: "invalid", metadata: { confirmedCodes: [1500], confirmedMarkings: {} } });
  expect(await readLatestFpre113Confirmation("t1")).toBeUndefined();
  expect(await readLatestFpre113Confirmation("t1")).toEqual({ id: "empty", confirmedCodes: new Set(), markingsByCode: new Map() });
  await expect(readLatestFpre113Confirmation("t1")).rejects.toMatchObject({ code: "TURNO_FPRE113_CONFIRMATION_INVALID" });
});
