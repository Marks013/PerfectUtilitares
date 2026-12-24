import { createHmac } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { expectMethodNotAllowed, type TestRouteHandler } from "@/test/api-route-contract";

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
const signedHeaders = {
  "content-type": "application/json",
  "svix-id": "webhook-1",
  "svix-timestamp": "1786622400",
  "svix-signature": "v1,test",
};

function streamedRequest(body: ReadableStream<Uint8Array>, headers: Record<string, string> = {}) {
  const options = { method: "POST", headers: { ...signedHeaders, ...headers }, body, duplex: "half" };
  return new Request(`http://localhost${routePath}`, options);
}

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
    const payload = JSON.stringify({ type: "email.delivered" });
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
    expect(mocks.record).toHaveBeenCalledWith(expect.objectContaining({ webhookId: "webhook-1" }));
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

  it.each([{}, { "content-length": "4" }])("caps the streamed body before signature checks even when size is unknown or understated", async headers => {
    const cancel = vi.fn();
    const request = streamedRequest(
      new ReadableStream({
        start(controller) {
          controller.enqueue(new Uint8Array(256 * 1024 + 1));
        },
        cancel,
      }),
      headers as Record<string, string>,
    );
    const response = await POST(request);
    expect(response.status).toBe(413);
    expect(mocks.verify).not.toHaveBeenCalled();
    expect(cancel).toHaveBeenCalled();
  });

  it("stops an incomplete webhook after ten seconds", async () => {
    vi.useFakeTimers();
    try {
      const cancel = vi.fn();
      const response = POST(streamedRequest(new ReadableStream({ cancel })));
      await vi.advanceTimersByTimeAsync(10_000);
      expect((await response).status).toBe(408);
      expect(mocks.verify).not.toHaveBeenCalled();
      expect(cancel).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps signed whitespace and UTF-8 split across chunks", async () => {
    const payload = ' { "nome": "José" }\n';
    const bytes = new TextEncoder().encode(payload);
    const response = await POST(
      streamedRequest(
        new ReadableStream({
          start(controller) {
            for (const byte of bytes) controller.enqueue(Uint8Array.of(byte));
            controller.close();
          },
        }),
      ),
    );
    expect(response.status).toBe(200);
    expect(mocks.verify).toHaveBeenCalledWith(expect.objectContaining({ payload }));
  });

  it("accepts a real SDK signature and refuses a modified payload", async () => {
    const secret = Buffer.alloc(32, 4);
    vi.stubEnv("RESEND_API_KEY", "re_synthetic_for_local_verification_only");
    vi.stubEnv("RESEND_WEBHOOK_SECRET", `whsec_${secret.toString("base64")}`);
    const { verifyResendWebhook } = await vi.importActual<typeof import("@/lib/email/resend")>("@/lib/email/resend");
    mocks.verify.mockImplementation(verifyResendWebhook);
    const timestamp = String(Math.floor(Date.now() / 1_000));
    const messageId = signedHeaders["svix-id"];
    const payload = ' { "type": "email.delivered", "nome": "José" }\n';
    const signature = createHmac("sha256", secret).update(`${messageId}.${timestamp}.${payload}`).digest("base64");
    function signedRequest(body: string) {
      return new Request(`http://localhost${routePath}`, {
        method: "POST",
        headers: { ...signedHeaders, "svix-timestamp": timestamp, "svix-signature": `v1,${signature}` },
        body,
      });
    }
    expect((await POST(signedRequest(payload))).status).toBe(200);
    expect((await POST(signedRequest(payload.trim()))).status).toBe(400);
    expect(mocks.record).toHaveBeenCalledTimes(1);
  });

  it.each([
    { method: "GET", handler: GET },
    { method: "PUT", handler: PUT },
    { method: "PATCH", handler: PATCH },
    { method: "DELETE", handler: DELETE },
  ])("returns 405 for unsupported $method", async ({ method, handler }) => {
    await expectMethodNotAllowed(handler as unknown as TestRouteHandler, method, routePath, "POST");
  });
});
