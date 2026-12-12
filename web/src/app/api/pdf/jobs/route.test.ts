import { describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  expectOriginRequired,
  type TestRouteHandler,
} from "@/test/api-route-contract";
import { DELETE, GET, PATCH, POST, PUT } from "./route";

const mocks = vi.hoisted(() => ({
  createDraft: vi.fn(),
  setCookie: vi.fn(),
}));

vi.mock("@/auth", () => ({
  auth: vi.fn(async () => null),
}));
vi.mock("next/headers", () => ({
  cookies: vi.fn(async () => ({
    get: () => ({ value: "guest-owner-token" }),
    set: mocks.setCookie,
  })),
}));
vi.mock("@/lib/pdf/capacity", () => ({
  createPdfDraftWithCapacity: mocks.createDraft,
  PdfPublicCapacityError: class PdfPublicCapacityError extends Error {},
}));
vi.mock("@/lib/api/security", async (original) => ({
  ...await original<typeof import("@/lib/api/security")>(),
  enforceSharedRateLimit: vi.fn().mockResolvedValue(null),
}));

const routePath = "/api/pdf/jobs";

describe("/api/pdf/jobs route", () => {
  it("creates the guest draft and refreshes rather than changing its owner token", async () => {
    mocks.createDraft.mockResolvedValue({
      id: "pdf-job-1", operation: "WORD_TO_PDF", status: "DRAFT",
      inputBytes: 0n, outputBytes: 0n,
    });
    const response = await POST(new Request(`http://localhost${routePath}`, {
      method: "POST",
      headers: { origin: "http://localhost", "content-type": "application/json" },
      body: JSON.stringify({ operation: "WORD_TO_PDF" }),
    }));

    expect(response.status).toBe(201);
    expect(await response.json()).toMatchObject({ job: { id: "pdf-job-1", status: "DRAFT" } });
    expect(mocks.createDraft).toHaveBeenCalledWith(expect.objectContaining({
      userId: null, ownerSessionHash: expect.stringMatching(/^[a-f0-9]{64}$/),
    }));
    expect(mocks.setCookie).toHaveBeenCalledWith("perfectutilitares.pdf-owner", "guest-owner-token",
      expect.objectContaining({ httpOnly: true }));
  });
  it("rejects POST requests without a trusted origin", async () => {
    await expectOriginRequired(
      POST as unknown as TestRouteHandler,
      "POST",
      routePath,
    );
  });

  it.each([
    { method: "GET", handler: GET, allow: "POST" },
    { method: "PUT", handler: PUT, allow: "POST" },
    { method: "PATCH", handler: PATCH, allow: "POST" },
    { method: "DELETE", handler: DELETE, allow: "POST" },
  ])("returns 405 for unsupported $method requests", async ({ method, handler, allow }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      allow,
    );
  });
});
