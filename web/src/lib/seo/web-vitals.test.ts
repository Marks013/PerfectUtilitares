import { describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";
import { getWebVitalsSnapshot, percentile75, rateVital } from "./web-vitals";

vi.mock("@/lib/db", () => import("@/test/db-fake"));

describe("web vitals aggregation", () => {
  it("calculates the nearest-rank 75th percentile", () => {
    expect(percentile75([4, 1, 3, 2])).toBe(3);
    expect(percentile75([])).toBeNull();
  });

  it("rates core metrics using Web Vitals thresholds", () => {
    expect(rateVital("LCP", 2_500)).toBe("good");
    expect(rateVital("LCP", 3_000)).toBe("needs-improvement");
    expect(rateVital("CLS", 0.3)).toBe("poor");
    expect(rateVital("INP", null)).toBe("pending");
  });

  it("does not delete data on read and reports a truncated sample", async () => {
    const sample = { metric: "CLS", value: 0.1, path: "/dashboard" };
    const { all } = dbFake.models.SeoWebVital;
    all.mockResolvedValueOnce(Array.from({ length: 50_001 }, () => sample));
    expect(await getWebVitalsSnapshot()).toMatchObject({
      truncated: true,
      totalSamples: 50_000,
      routes: [{ path: "/dashboard", count: 50_000 }],
    });
    expect(all).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { createdAt: { gte: expect.any(Date) }, metricId: { not: null } },
        orderBy: [{ createdAt: "desc" }, { id: "desc" }],
        take: 50_001,
        select: { metric: true, value: true, path: true },
      }),
    );
    expect(dbFake.calls.map(call => call.terminal)).toEqual(["all"]);
    all.mockResolvedValueOnce([sample]);
    expect(await getWebVitalsSnapshot()).toMatchObject({ truncated: false });
  });
});
