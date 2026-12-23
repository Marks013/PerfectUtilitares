import { expect, it, vi } from "vitest";
import type { Prisma } from "@/generated/prisma/client";
import { readLatestFpre113Confirmation } from "./payroll-reference-confirmation";

vi.mock("@/lib/prisma", () => ({ prisma: {} }));

it("lê a última confirmação da empresa e mantém a geometria de cada código", async () => {
  const findFirst = vi
    .fn()
    .mockResolvedValue({ id: "latest", metadata: { tenantId: "t1", confirmedCodes: [1500], confirmedMarkings: { "1500": "08:00 12:00 13:00 17:00" } } });
  const db = { auditLog: { findFirst } } as unknown as Pick<Prisma.TransactionClient, "auditLog">;
  const latest = await readLatestFpre113Confirmation("t1", db);
  expect(latest).toEqual({ id: "latest", confirmedCodes: new Set([1500]), markingsByCode: new Map([[1500, "08:00 12:00 13:00 17:00"]]) });
  expect(findFirst).toHaveBeenCalledExactlyOnceWith({
    where: { action: "CREATE", entity: "EscalaFpre113Confirmation", metadata: { path: ["tenantId"], equals: "t1" } },
    orderBy: [{ createdAt: "desc" }, { id: "desc" }],
    select: { id: true, metadata: true },
  });
});

it("distingue uma conferência vazia de uma confirmação com geometria incompleta", async () => {
  const findFirst = vi
    .fn()
    .mockResolvedValueOnce(null)
    .mockResolvedValueOnce({ id: "empty", metadata: { confirmedCodes: [], confirmedMarkings: {} } })
    .mockResolvedValueOnce({ id: "invalid", metadata: { confirmedCodes: [1500], confirmedMarkings: {} } });
  const db = { auditLog: { findFirst } } as unknown as Pick<Prisma.TransactionClient, "auditLog">;
  expect(await readLatestFpre113Confirmation("t1", db)).toBeUndefined();
  expect(await readLatestFpre113Confirmation("t1", db)).toEqual({ id: "empty", confirmedCodes: new Set(), markingsByCode: new Map() });
  await expect(readLatestFpre113Confirmation("t1", db)).rejects.toMatchObject({ code: "TURNO_FPRE113_CONFIRMATION_INVALID" });
});
