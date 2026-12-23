import { describe, expect, it, vi } from "vitest";
import { getWebVitalsSnapshot, percentile75, rateVital } from "./web-vitals";

const { findMany, deleteMany } = vi.hoisted(() => ({
  findMany: vi.fn(),
  deleteMany: vi.fn(),
}));
vi.mock("@/lib/prisma", () => ({ prisma: { seoWebVital: { findMany, deleteMany } } }));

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
    findMany.mockResolvedValueOnce(Array.from({ length: 50_001 }, () => sample));
    expect(await getWebVitalsSnapshot()).toMatchObject({
      truncated: true,
      totalSamples: 50_000,
      routes: [{ path: "/dashboard", count: 50_000 }],
    });
    expect(findMany).toHaveBeenCalledWith(
      expect.objectContaining({
        take: 50_001,
        select: { metric: true, value: true, path: true },
      }),
    );
    expect(deleteMany).not.toHaveBeenCalled();
    findMany.mockResolvedValueOnce([sample]);
    expect(await getWebVitalsSnapshot()).toMatchObject({ truncated: false });
  });
});
