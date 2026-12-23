import { beforeEach, describe, expect, it, vi } from "vitest";
import "@/test/unimed-route-rate-limit.mock";

const mocks = vi.hoisted(() => ({
  authenticate: vi.fn(),
  createSnapshot: vi.fn(),
  version: vi.fn(),
}));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

vi.mock("@/lib/unimed/excel-device", () => ({
  authenticateUnimedExcelDevice: mocks.authenticate,
}));

vi.mock("@/lib/unimed/excel-snapshot", () => ({
  createUnimedExcelSnapshot: mocks.createSnapshot,
  getUnimedExcelSnapshotVersion: mocks.version,
}));

import { GET, POST } from "@/app/api/unimed/excel/v1/snapshot/route";
import { dbFake } from "@/test/db-fake";

const snapshot = {
  schemaVersion: 1,
  branches: [],
  competencies: [{ year: 2026, month: 8, beneficiaries: [] }],
  configuration: { priceHistory: [] },
  snapshotVersion: "abc123",
};

beforeEach(() => {
  vi.clearAllMocks();
  dbFake.reset();
  mocks.authenticate.mockResolvedValue({
    ok: true,
    deviceId: "device-1",
    tenantId: "tenant-1",
    label: "Planilha DP",
    snapshotScope: "CALCULATION",
  });
  mocks.createSnapshot.mockResolvedValue(snapshot);
  mocks.version.mockResolvedValue(snapshot.snapshotVersion);
});

describe("Unimed Excel snapshot API", () => {
  it("returns a versioned private snapshot for an authorized device", async () => {
    const response = await GET(
      new Request("http://localhost/api/unimed/excel/v1/snapshot", {
        headers: {
          authorization: "Bearer pu_unimed_test",
          "x-forwarded-for": "127.2.0.3",
        },
      }),
    );

    expect(response.status).toBe(200);
    expect(response.headers.get("etag")).toBe('"abc123"');
    expect(response.headers.get("cache-control")).toBe("private, max-age=0, must-revalidate");
    await expect(response.json()).resolves.toEqual(snapshot);
    expect(mocks.createSnapshot).toHaveBeenCalledWith("tenant-1", {
      executor: expect.objectContaining({ orm: dbFake.db.orm }),
      scope: "CALCULATION",
      asOf: expect.any(Date),
      version: "abc123",
    });
    expect(dbFake.transaction).toHaveBeenCalledWith(expect.any(Function), { isolationLevel: "RepeatableRead", timeout: 30_000 });
  });

  it("returns 304 when the local cache is current", async () => {
    const response = await GET(
      new Request("http://localhost/api/unimed/excel/v1/snapshot", {
        headers: {
          authorization: "Bearer pu_unimed_test",
          "if-none-match": '"expired", W/"abc123"',
          "x-forwarded-for": "127.2.0.4",
        },
      }),
    );

    expect(response.status).toBe(304);
    expect(response.headers.get("etag")).toBe('"abc123"');
    expect(mocks.version).toHaveBeenCalledOnce();
    expect(mocks.createSnapshot).not.toHaveBeenCalled();
  });

  it("rejects writes", () => {
    const response = POST();
    expect(response.status).toBe(405);
    expect(response.headers.get("allow")).toBe("GET");
  });
});
