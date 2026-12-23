import { beforeEach, describe, expect, it, vi } from "vitest";
import { dbFake } from "@/test/db-fake";

const session = vi.hoisted(() => ({ auth: vi.fn() }));

vi.mock("@/auth", () => ({ auth: session.auth }));
vi.mock("@/lib/api/security", async importOriginal => ({
  ...(await importOriginal<typeof import("@/lib/api/security")>()),
  enforcePersistentRateLimit: vi.fn(async () => null),
}));
vi.mock("@/lib/db", () => import("@/test/db-fake"));

import * as categoriesRoute from "./admin/presencas/[eventId]/categorias-presentes/route";
import * as categoryRoute from "./admin/presencas/[eventId]/categorias-presentes/[categoryId]/route";

const { PresenceEvent, PresenceGiftCategory } = dbFake.models;
const context = {
  params: Promise.resolve({ eventId: "event-1", categoryId: "category-1" }),
};

describe("route-success: admin presence gift categories", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    dbFake.reset();
    session.auth.mockResolvedValue({
      user: {
        id: "admin-1",
        tenantId: "tenant-1",
        role: "ADMIN",
        status: "ACTIVE",
      },
    });
    PresenceEvent.first.mockResolvedValue({ id: "event-1" });
    PresenceEvent.updateAll.mockResolvedValue([{ publicRevision: 1 }]);
  });

  const routeCases = [
    {
      route: "src/app/api/admin/presencas/[eventId]/categorias-presentes/route.ts",
      expectedStatus: 201,
    },
    {
      route: "src/app/api/admin/presencas/[eventId]/categorias-presentes/[categoryId]/route.ts",
      expectedStatus: 200,
    },
  ] as const;

  it.each(routeCases)("returns 2xx for $route", async routeCase => {
    let response: Response;
    if (routeCase.route.endsWith("categorias-presentes/route.ts")) {
      PresenceGiftCategory.aggregate.mockResolvedValue({ position: 0 });
      PresenceGiftCategory.create.mockResolvedValue({ id: "category-1", name: "Cozinha", emoji: "🍳", position: 1 });
      response = await categoriesRoute.POST(
        new Request("http://localhost/api/admin/presencas/event-1/categorias-presentes", {
          method: "POST",
          headers: { origin: "http://localhost", "content-type": "application/json" },
          body: JSON.stringify({ name: "Cozinha", emoji: "🍳" }),
        }),
        context,
      );
    } else {
      PresenceGiftCategory.first.mockResolvedValue({ id: "category-1" });
      PresenceGiftCategory.updateFirst.mockResolvedValue({ id: "category-1", name: "Quarto", emoji: "🛏️", position: 0, gifts: 2 });
      response = await categoryRoute.PATCH(
        new Request("http://localhost/api/admin/presencas/event-1/categorias-presentes/category-1", {
          method: "PATCH",
          headers: { origin: "http://localhost", "content-type": "application/json" },
          body: JSON.stringify({ name: "Quarto", emoji: "🛏️" }),
        }),
        context,
      );
    }
    expect(response.status).toBe(routeCase.expectedStatus);
    expect((await response.json())._count).toEqual({ gifts: routeCase.expectedStatus === 201 ? 0 : 2 });
  });
});
