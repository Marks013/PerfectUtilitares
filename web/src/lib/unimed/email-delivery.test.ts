import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  auditCreate: vi.fn(),
  beneficiaryFind: vi.fn(),
  createTransport: vi.fn(),
  eventCreate: vi.fn(),
  eventFind: vi.fn(),
  eventUpdateMany: vi.fn(),
  sendMail: vi.fn(),
  sequenceDelete: vi.fn(),
  sequenceUpsert: vi.fn(),
  settingFind: vi.fn(),
  transaction: vi.fn(),
}));

vi.mock("@perfectutilitares/smtp", () => ({
  default: { createTransport: mocks.createTransport },
}));

vi.mock("@/lib/prisma", () => ({
  prisma: {
    $transaction: mocks.transaction,
    auditLog: { create: mocks.auditCreate },
    unimedBeneficiary: { findFirst: mocks.beneficiaryFind },
    unimedEmailDailySequence: {
      deleteMany: mocks.sequenceDelete,
      upsert: mocks.sequenceUpsert,
    },
    unimedEmailEvent: {
      create: mocks.eventCreate,
      findUnique: mocks.eventFind,
      updateMany: mocks.eventUpdateMany,
    },
    unimedEmailSetting: { findUnique: mocks.settingFind },
  },
}));

import { Prisma } from "@/generated/prisma/client";
import { sendUnimedExclusionEmail } from "./email";

const input = {
  accessLevel: "ADMIN" as const,
  tenantId: "tenant-1",
  beneficiaryId: "beneficiary-1",
  idempotencyKey: "request-1",
  moduleSessionId: "session-1",
  operatorName: "Operador",
};

describe("Unimed SMTP delivery workflow", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    process.env.SMTP_HOST = "smtp.example.test";
    process.env.SMTP_PORT = "465";
    process.env.SMTP_SECURE = "true";
    process.env.SMTP_USER = "sender@example.test";
    process.env.SMTP_PASSWORD = "app password";
    process.env.SMTP_FROM_EMAIL = "sender@example.test";
    process.env.SMTP_FROM_NAME = "Departamento Pessoal";

    mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail });
    mocks.eventCreate.mockResolvedValue({
      id: "event-1",
      subjectSequence: null,
      attempts: 1,
    });
    mocks.settingFind.mockResolvedValue({
      enabled: true,
      recipients: ["recipient@example.test"],
    });
    mocks.beneficiaryFind.mockResolvedValue({
      fullName: "Pessoa Teste",
      cpf: "12345678901",
    });
    mocks.sequenceDelete.mockResolvedValue({ count: 0 });
    mocks.sequenceUpsert.mockResolvedValue({ count: 1 });
    mocks.eventUpdateMany.mockResolvedValue({ count: 1 });
    mocks.auditCreate.mockResolvedValue({ id: "audit-1" });
    mocks.transaction.mockImplementation((operations: Promise<unknown>[]) =>
      Promise.all(operations),
    );
    mocks.sendMail.mockResolvedValue({
      accepted: ["recipient@example.test"],
      messageId: "message-1",
    });
  });

  it("claims delivery before SMTP and persists the number of accepted recipients", async () => {
    await expect(sendUnimedExclusionEmail(input)).resolves.toEqual({
      idempotent: false,
      recipients: 1,
      rejectedRecipients: 0,
      subject: "Solicitação de Coparticipação",
    });

    expect(mocks.sendMail).toHaveBeenCalledWith(
      expect.objectContaining({
        to: ["recipient@example.test"],
        subject: "Solicitação de Coparticipação",
      }),
    );
    expect(mocks.eventUpdateMany).toHaveBeenCalledWith({
      where: { id: "event-1", attempts: 1, status: "PENDING" },
      data: { status: "SENDING", subjectSequence: 1 },
    });
    expect(mocks.eventUpdateMany.mock.invocationCallOrder[0])
      .toBeLessThan(mocks.sendMail.mock.invocationCallOrder[0]);
    expect(mocks.eventCreate).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ moduleSessionId: "session-1" }),
    }));
    expect(mocks.eventUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "event-1", attempts: 1, status: "SENDING" },
        data: expect.objectContaining({ status: "SENT", recipientCount: 1, rejectedRecipientCount: 0 }),
      }),
    );
    expect(mocks.sendMail.mock.calls[0][0]).not.toHaveProperty("attachments");
    expect(mocks.auditCreate).toHaveBeenCalledWith({
      data: expect.objectContaining({
        action: "SEND",
        metadata: expect.objectContaining({
          accessChannel: "UNIMED_MODULE_PASSWORD",
          moduleSessionId: "session-1",
        }),
      }),
    });
  });

  it("returns and replays a partial delivery with no additional SMTP submission", async () => {
    mocks.settingFind.mockResolvedValueOnce({
      enabled: true,
      recipients: ["recipient@example.test", "rejected@example.test"],
    });
    mocks.sendMail.mockResolvedValueOnce({
      accepted: ["recipient@example.test"],
      rejected: ["rejected@example.test"],
      messageId: "partial-1",
    });
    const result = await sendUnimedExclusionEmail(input);
    expect(result).toMatchObject({ idempotent: false, recipients: 1, rejectedRecipients: 1 });
    expect(mocks.eventUpdateMany).toHaveBeenCalledWith({
      where: { id: "event-1", attempts: 1, status: "SENDING" },
      data: expect.objectContaining({
        status: "PARTIAL",
        recipientCount: 1,
        rejectedRecipientCount: 1,
        recipientOutcomes: [
          { position: 1, status: "ACCEPTED" },
          { position: 2, status: "NOT_ACCEPTED" },
        ],
      }),
    });

    mocks.eventCreate.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" }),
    );
    mocks.eventFind.mockResolvedValueOnce({
      id: "event-1",
      beneficiaryId: input.beneficiaryId,
      status: "PARTIAL",
      recipientCount: 1,
      rejectedRecipientCount: 1,
      subjectSequence: 1,
    });
    await expect(sendUnimedExclusionEmail(input)).resolves.toEqual({ ...result, idempotent: true });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
  });

  it("preserves a submission in progress when SMTP accepted and the outcome write failed", async () => {
    mocks.eventUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockRejectedValueOnce(new Error("database unavailable"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(sendUnimedExclusionEmail(input)).rejects.toMatchObject({
        message: "UNIMED_EMAIL_DELIVERY_UNCERTAIN",
        eventId: "event-1",
      });
    } finally {
      log.mockRestore();
    }
    expect(mocks.eventUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.auditCreate).not.toHaveBeenCalled();
    mocks.eventCreate.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" }),
    );
    mocks.eventFind.mockResolvedValueOnce({
      id: "event-1",
      beneficiaryId: input.beneficiaryId,
      status: "SENDING",
      updatedAt: new Date(Date.now() - 10 * 60_000),
    });
    await expect(sendUnimedExclusionEmail(input)).rejects.toMatchObject({
      message: "UNIMED_EMAIL_DELIVERY_UNCERTAIN",
      eventId: "event-1",
    });
    expect(mocks.sendMail).toHaveBeenCalledTimes(1);
  });

  it("rejects an SMTP message ID without any accepted recipients", async () => {
    mocks.sendMail.mockResolvedValueOnce({ accepted: [], messageId: "no-acceptance" });
    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("SMTP_RECIPIENT_ERROR");
    expect(mocks.eventUpdateMany).not.toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "SENT" }),
    }));
  });

  it("does not overwrite the administrator's recorded result when SMTP completes late", async () => {
    mocks.eventUpdateMany
      .mockResolvedValueOnce({ count: 1 })
      .mockResolvedValueOnce({ count: 0 });

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED");
    expect(mocks.eventUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.eventUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      where: { id: "event-1", attempts: 1, status: "SENDING" },
    }));
    expect(mocks.auditCreate).not.toHaveBeenCalled();
  });

  it("does not reuse an idempotency key whose failure was confirmed by an administrator", async () => {
    mocks.eventCreate.mockRejectedValueOnce(
      new Prisma.PrismaClientKnownRequestError("duplicate", { code: "P2002", clientVersion: "test" }),
    );
    mocks.eventFind.mockResolvedValueOnce({
      id: "event-1",
      beneficiaryId: input.beneficiaryId,
      status: "FAILED",
      errorCode: "UNIMED_EMAIL_RECONCILED_NOT_DELIVERED",
    });

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED");
    expect(mocks.eventUpdateMany).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("keeps a confirmed SMTP outcome when writing the separate audit event fails", async () => {
    mocks.auditCreate.mockRejectedValueOnce(new Error("audit unavailable"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(sendUnimedExclusionEmail(input)).resolves.toMatchObject({
        recipients: 1, rejectedRecipients: 0,
      });
    } finally {
      log.mockRestore();
    }
    expect(mocks.eventUpdateMany).toHaveBeenCalledTimes(2);
    expect(mocks.eventUpdateMany).toHaveBeenCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "SENT" }),
    }));
  });

  it("persists a safe public failure when e-mail is disabled", async () => {
    mocks.settingFind.mockResolvedValueOnce({
      enabled: false,
      recipients: [],
    });

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow(
      "UNIMED_EMAIL_DISABLED",
    );
    expect(mocks.eventUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorCode: "UNIMED_EMAIL_DISABLED",
          status: "FAILED",
        }),
      }),
    );
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it.each([
    ["a socket timeout", { code: "ETIMEDOUT", command: "CONN", timeoutType: "SOCKET_TIMEOUT" }],
    ["an unexpected close", { code: "ECONNECTION", command: "CONN" }],
    ["a connection reset", { code: "ESOCKET", command: "CONN", originalCode: "ECONNRESET", syscall: "read" }],
  ])("keeps the delivery uncertain after %s", async (_label, details) => {
    mocks.sendMail.mockRejectedValueOnce(Object.assign(new Error("smtp"), details));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(sendUnimedExclusionEmail(input)).rejects.toMatchObject({
        message: "UNIMED_EMAIL_DELIVERY_UNCERTAIN",
      });
    } finally {
      log.mockRestore();
    }
    expect(mocks.eventUpdateMany).toHaveBeenCalledTimes(1);
  });

  it.each([
    ["a connection timeout", { code: "ETIMEDOUT", command: "CONN", timeoutType: "CONNECT_TIMEOUT" }],
    ["a greeting timeout", { code: "ETIMEDOUT", command: "CONN", timeoutType: "GREETING_TIMEOUT" }],
    ["a DNS failure", { code: "EDNS", command: "CONN" }],
    ["a certificate refusal", { code: "ESOCKET", command: "CONN", originalCode: "DEPTH_ZERO_SELF_SIGNED_CERT" }],
    ["a refused connection", { code: "ESOCKET", command: "CONN", originalCode: "ECONNREFUSED" }],
  ])("records a certain failure after %s", async (_label, details) => {
    mocks.sendMail.mockRejectedValueOnce(Object.assign(new Error("smtp"), details));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("SMTP_CONNECTION_ERROR");
    } finally {
      log.mockRestore();
    }
    expect(mocks.eventUpdateMany).toHaveBeenLastCalledWith(expect.objectContaining({
      data: expect.objectContaining({ status: "FAILED", errorCode: "SMTP_CONNECTION_ERROR" }),
    }));
  });

  it("classifies SMTP authentication errors without exposing credentials", async () => {
    mocks.sendMail.mockRejectedValueOnce(
      Object.assign(new Error("authentication failed"), { code: "EAUTH" }),
    );

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow(
      "SMTP_AUTH_ERROR",
    );
    expect(mocks.eventUpdateMany).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({
          errorCode: "SMTP_AUTH_ERROR",
          status: "FAILED",
        }),
      }),
    );
  });

  it("rejects incomplete SMTP configuration before network access", async () => {
    delete process.env.SMTP_USER;

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow(
      "SMTP_NOT_CONFIGURED",
    );
    expect(mocks.createTransport).not.toHaveBeenCalled();
  });
});
