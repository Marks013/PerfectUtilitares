import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  expectMethodNotAllowed,
  type TestRouteHandler,
} from "@/test/api-route-contract";

const mocks = vi.hoisted(() => ({ verify: vi.fn(), record: vi.fn() }));

vi.mock("@/auth", () => ({ auth: vi.fn() }));
vi.mock("@/lib/email/resend", () => ({
  verifyResendWebhook: mocks.verify,
}));
vi.mock("@/lib/presence/webhook", () => ({
  isResendEmailEvent: () => true,
  recordPresenceResendEvent: mocks.record,
}));

import { DELETE, GET, PATCH, POST, PUT } from "./route";

const routePath = "/api/webhooks/resend";

describe(routePath, () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.verify.mockReturnValue({
      type: "email.delivered",
      created_at: "2026-08-13T12:00:00.000Z",
      data: { email_id: "provider-1" },
    });
    mocks.record.mockResolvedValue({ kind: "RECORDED" });
  });

  it("verifies and records a signed email event", async () => {
    const payload = '{ "type": "email.delivered", "label": "Confirmação" }';
    const response = await POST(
      new Request(`http://localhost${routePath}`, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          "svix-id": "webhook-1",
          "svix-timestamp": "1786622400",
          "svix-signature": "v1,test",
        },
        body: payload,
      }),
    );

    expect(response.status).toBe(200);
    expect(mocks.verify).toHaveBeenCalledWith({
      payload,
      id: "webhook-1",
      timestamp: "1786622400",
      signature: "v1,test",
    });
    expect(mocks.record).toHaveBeenCalledWith(
      expect.objectContaining({ webhookId: "webhook-1" }),
    );
  });

  it("limits streamed bytes before calling the signature verifier", async () => {
    const cancelled = vi.fn();
    const body = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new Uint8Array(256 * 1024));
        controller.enqueue(new Uint8Array(1));
      },
      cancel: cancelled,
    });
    const init = {
      method: "POST",
      headers: {
        "content-type": "application/json",
        "svix-id": "webhook-1",
        "svix-timestamp": "1786622400",
        "svix-signature": "v1,test",
      },
      body,
      duplex: "half" as const,
    };
    const request = new Request(`http://localhost${routePath}`, init);
    expect(request.headers.has("content-length")).toBe(false);

    const response = await POST(request);

    expect(response.status).toBe(413);
    expect(await response.json()).toMatchObject({
      error: { code: "PAYLOAD_TOO_LARGE" },
    });
    expect(cancelled).toHaveBeenCalledOnce();
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(mocks.record).not.toHaveBeenCalled();
  });

  it("rejects unsigned requests", async () => {
    const response = await POST(
      new Request(`http://localhost${routePath}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: "{}",
      }),
    );
    expect(response.status).toBe(400);
    expect(mocks.verify).not.toHaveBeenCalled();
  });

  it.each([
    { method: "GET", handler: GET },
    { method: "PUT", handler: PUT },
    { method: "PATCH", handler: PATCH },
    { method: "DELETE", handler: DELETE },
  ])("returns 405 for unsupported $method", async ({ method, handler }) => {
    await expectMethodNotAllowed(
      handler as unknown as TestRouteHandler,
      method,
      routePath,
      "POST",
    );
  });
});
