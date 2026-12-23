import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, expectOriginRequired, type TestRouteHandler } from "@/test/api-route-contract";

vi.mock("@/auth", () => ({ auth: vi.fn(async () => null) }));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { dbFake } from "@/test/db-fake";
import { GET, POST } from "./route";

const routePath = "/api/seo/web-vitals";

describe("/api/seo/web-vitals route", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
  });

  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(POST as unknown as TestRouteHandler, "POST", routePath);
  });

  it("stores a valid public metric without identity data", async () => {
    const response = await POST(
      new Request(`http://localhost:3002${routePath}`, {
        method: "POST",
        headers: {
          Origin: "http://localhost:3002",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          id: "v5-navigation-lcp",
          path: "/pdf/comprimir",
          metric: "LCP",
          value: 1240,
          rating: "good",
          navigationType: "navigate",
        }),
      }),
    );

    expect(response.status).toBe(204);
    expect(dbFake.models.SeoWebVital.upsert).toHaveBeenCalledWith({
      conflictOn: ["metricId"],
      update: {
        path: "/pdf/comprimir",
        metric: "LCP",
        value: 1240,
        rating: "good",
        navigationType: "navigate",
      },
      create: {
        metricId: "v5-navigation-lcp",
        path: "/pdf/comprimir",
        metric: "LCP",
        value: 1240,
        rating: "good",
        navigationType: "navigate",
      },
    });
  });

  it("rejects sensitive paths", async () => {
    const response = await POST(
      new Request(`http://localhost:3002${routePath}`, {
        method: "POST",
        headers: {
          Origin: "http://localhost:3002",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({
          id: "v5-sensitive-cls",
          path: "/convite/private-token",
          metric: "CLS",
          value: 0.01,
          rating: "good",
        }),
      }),
    );

    expect(response.status).toBe(400);
    expect(dbFake.calls).toEqual([]);
  });

  it("returns 405 for GET", async () => {
    await expectMethodNotAllowed(GET as unknown as TestRouteHandler, "GET", routePath, "POST");
  });
});
