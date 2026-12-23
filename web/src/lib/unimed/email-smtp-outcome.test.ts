import net from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auditCreate: vi.fn(),
  beneficiaryFind: vi.fn(),
  eventCreate: vi.fn(),
  eventUpdateMany: vi.fn(),
  sequenceDelete: vi.fn(),
  sequenceUpsert: vi.fn(),
  settingFind: vi.fn(),
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    auditLog: { create: mocks.auditCreate },
    unimedBeneficiary: { findFirst: mocks.beneficiaryFind },
    unimedEmailDailySequence: {
      deleteMany: mocks.sequenceDelete,
      upsert: mocks.sequenceUpsert,
    },
    unimedEmailEvent: {
      create: mocks.eventCreate,
      updateMany: mocks.eventUpdateMany,
    },
    unimedEmailSetting: { findUnique: mocks.settingFind },
  },
}));

import { sendUnimedExclusionEmail } from "./email";

const input = {
  accessLevel: "ADMIN" as const,
  tenantId: "tenant-1",
  beneficiaryId: "beneficiary-1",
  idempotencyKey: "request-1",
  moduleSessionId: "session-1",
  operatorName: "Operador",
};

type Drop = "after-data" | "before-greeting-reply";

let server: net.Server | null = null;
let bodies: string[] = [];
const sockets = new Set<net.Socket>();

/** Local plaintext SMTP server that drops the connection at a chosen point. */
async function fakeSmtp(drop: Drop) {
  const listener = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", () => {});
    if (drop === "before-greeting-reply") {
      socket.write("554 5.3.2 service unavailable\r\n");
      return;
    }
    socket.write("220 fake ESMTP\r\n");
    let data: string | null = null;
    let pending = "";
    socket.on("data", (chunk) => {
      pending += chunk.toString("utf8");
      for (;;) {
        const end = pending.indexOf("\r\n");
        if (end < 0) return;
        const line = pending.slice(0, end);
        pending = pending.slice(end + 2);
        if (data !== null) {
          if (line !== ".") {
            data += `${line}\n`;
            continue;
          }
          bodies.push(data);
          socket.destroy();
          return;
        }
        if (line.startsWith("EHLO")) socket.write("250-fake\r\n250 AUTH PLAIN\r\n");
        else if (line.startsWith("AUTH")) socket.write("235 ok\r\n");
        else if (line === "DATA") {
          data = "";
          socket.write("354 go\r\n");
        } else socket.write("250 ok\r\n");
      }
    });
  });
  server = listener;
  await new Promise<void>((resolve) => listener.listen(0, "127.0.0.1", resolve));
  return (listener.address() as net.AddressInfo).port;
}

async function freePort() {
  const probe = net.createServer();
  await new Promise<void>((resolve) => probe.listen(0, "127.0.0.1", resolve));
  const { port } = probe.address() as net.AddressInfo;
  await new Promise((resolve) => probe.close(resolve));
  return port;
}

function statusWrites() {
  return mocks.eventUpdateMany.mock.calls.map(([args]) => args.data.status);
}

describe("Unimed SMTP outcome against a local server", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    bodies = [];
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.stubEnv("SMTP_HOST", "127.0.0.1");
    vi.stubEnv("SMTP_SECURE", "false");
    vi.stubEnv("SMTP_USER", "sender@example.test");
    vi.stubEnv("SMTP_PASSWORD", "app password");
    vi.stubEnv("SMTP_FROM_EMAIL", "sender@example.test");
    mocks.eventCreate.mockResolvedValue({ id: "event-1", subjectSequence: null, attempts: 1 });
    mocks.settingFind.mockResolvedValue({ enabled: true, recipients: ["recipient@example.test"] });
    mocks.beneficiaryFind.mockResolvedValue({ fullName: "Pessoa Teste", cpf: "12345678901" });
    mocks.sequenceDelete.mockResolvedValue({ count: 0 });
    mocks.sequenceUpsert.mockResolvedValue({ count: 1 });
    mocks.eventUpdateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({ id: "audit-1" });
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    for (const socket of sockets) socket.destroy();
    sockets.clear();
    const listener = server;
    if (listener) await new Promise((resolve) => listener.close(resolve));
    server = null;
  });

  it("keeps the delivery uncertain when the connection drops after the whole body was received", async () => {
    vi.stubEnv("SMTP_PORT", String(await fakeSmtp("after-data")));

    await expect(sendUnimedExclusionEmail(input)).rejects.toMatchObject({
      message: "UNIMED_EMAIL_DELIVERY_UNCERTAIN",
      eventId: "event-1",
    });

    expect(bodies).toHaveLength(1);
    expect(statusWrites()).toEqual(["SENDING"]);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("records a certain failure when the server cannot be reached", async () => {
    vi.stubEnv("SMTP_PORT", String(await freePort()));

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("SMTP_CONNECTION_ERROR");

    expect(statusWrites()).toEqual(["SENDING", "FAILED"]);
  });

  it("records a certain failure when the greeting refuses the session", async () => {
    vi.stubEnv("SMTP_PORT", String(await fakeSmtp("before-greeting-reply")));

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow();

    expect(statusWrites()).toEqual(["SENDING", "FAILED"]);
    expect(bodies).toHaveLength(0);
  });
});
