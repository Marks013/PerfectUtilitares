import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  createTransport: vi.fn(),
  sendMail: vi.fn(),
}));

vi.mock("@perfectutilitares/smtp", () => ({
  default: { createTransport: mocks.createTransport },
}));

vi.mock("@/lib/db", () => import("@/test/db-fake"));

import { dbFake, uniqueViolation } from "@/test/db-fake";
import { sendUnimedExclusionEmail } from "./email";

const { AuditLog, UnimedBeneficiary, UnimedEmailDailySequence, UnimedEmailEvent, UnimedEmailSetting } = dbFake.models;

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
    dbFake.reset();
    process.env.SMTP_HOST = "smtp.example.test";
    process.env.SMTP_PORT = "465";
    process.env.SMTP_SECURE = "true";
    process.env.SMTP_USER = "sender@example.test";
    process.env.SMTP_PASSWORD = "app password";
    process.env.SMTP_FROM_EMAIL = "sender@example.test";
    process.env.SMTP_FROM_NAME = "Departamento Pessoal";

    mocks.createTransport.mockReturnValue({ sendMail: mocks.sendMail });
    UnimedEmailEvent.create.mockResolvedValue({
      id: "event-1",
      subjectSequence: null,
      attempts: 1,
    });
    UnimedEmailSetting.first.mockResolvedValue({
      enabled: true,
      recipients: ["recipient@example.test"],
    });
    UnimedBeneficiary.first.mockResolvedValue({
      fullName: "Pessoa Teste",
      cpf: "12345678901",
    });
    UnimedEmailDailySequence.deleteAndCount.mockResolvedValue(0);
    dbFake.query.mockResolvedValue([{ count: 1 }]);
    UnimedEmailEvent.updateAndCount.mockResolvedValue(1);
    AuditLog.create.mockResolvedValue({ id: "audit-1" });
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
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledWith({
      where: { id: "event-1", attempts: 1, status: "PENDING" },
      data: { status: "SENDING", subjectSequence: 1 },
    });
    expect(UnimedEmailEvent.updateAndCount.mock.invocationCallOrder[0]).toBeLessThan(mocks.sendMail.mock.invocationCallOrder[0]);
    expect(UnimedEmailEvent.create).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ moduleSessionId: "session-1" }),
      }),
    );
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        where: { id: "event-1", attempts: 1, status: "SENDING" },
        data: expect.objectContaining({ status: "SENT", recipientCount: 1, rejectedRecipientCount: 0 }),
      }),
    );
    expect(mocks.sendMail.mock.calls[0]?.[0]).not.toHaveProperty("attachments");
    // A sequência diária é um único ON CONFLICT: o valor devolvido é o que vai no assunto.
    expect(dbFake.query).toHaveBeenCalledWith({
      sql: expect.stringContaining('ON CONFLICT ("tenantId", "day") DO UPDATE'),
      values: expect.arrayContaining(["tenant-1"]),
    });
    expect(AuditLog.create).toHaveBeenCalledWith({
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
    UnimedEmailSetting.first.mockResolvedValueOnce({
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
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledWith({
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

    UnimedEmailEvent.create.mockRejectedValueOnce(uniqueViolation());
    UnimedEmailEvent.first.mockResolvedValueOnce({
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
    UnimedEmailEvent.updateAndCount.mockResolvedValueOnce(1).mockRejectedValueOnce(new Error("database unavailable"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(sendUnimedExclusionEmail(input)).rejects.toMatchObject({
        message: "UNIMED_EMAIL_DELIVERY_UNCERTAIN",
        eventId: "event-1",
      });
    } finally {
      log.mockRestore();
    }
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledTimes(2);
    expect(AuditLog.create).not.toHaveBeenCalled();
    UnimedEmailEvent.create.mockRejectedValueOnce(uniqueViolation());
    UnimedEmailEvent.first.mockResolvedValueOnce({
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
    expect(UnimedEmailEvent.updateAndCount).not.toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT" }),
      }),
    );
  });

  it("does not overwrite the administrator's recorded result when SMTP completes late", async () => {
    UnimedEmailEvent.updateAndCount.mockResolvedValueOnce(1).mockResolvedValueOnce(0);

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED");
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledTimes(2);
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        where: { id: "event-1", attempts: 1, status: "SENDING" },
      }),
    );
    expect(AuditLog.create).not.toHaveBeenCalled();
  });

  it("does not reuse an idempotency key whose failure was confirmed by an administrator", async () => {
    UnimedEmailEvent.create.mockRejectedValueOnce(uniqueViolation());
    UnimedEmailEvent.first.mockResolvedValueOnce({
      id: "event-1",
      beneficiaryId: input.beneficiaryId,
      status: "FAILED",
      errorCode: "UNIMED_EMAIL_RECONCILED_NOT_DELIVERED",
    });

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED");
    expect(UnimedEmailEvent.updateAndCount).not.toHaveBeenCalled();
    expect(mocks.sendMail).not.toHaveBeenCalled();
  });

  it("keeps a confirmed SMTP outcome when writing the separate audit event fails", async () => {
    AuditLog.create.mockRejectedValueOnce(new Error("audit unavailable"));
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      await expect(sendUnimedExclusionEmail(input)).resolves.toMatchObject({
        recipients: 1,
        rejectedRecipients: 0,
      });
    } finally {
      log.mockRestore();
    }
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledTimes(2);
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "SENT" }),
      }),
    );
  });

  it("persists a safe public failure when e-mail is disabled", async () => {
    UnimedEmailSetting.first.mockResolvedValueOnce({
      enabled: false,
      recipients: [],
    });

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("UNIMED_EMAIL_DISABLED");
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledWith(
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
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledTimes(1);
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
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenLastCalledWith(
      expect.objectContaining({
        data: expect.objectContaining({ status: "FAILED", errorCode: "SMTP_CONNECTION_ERROR" }),
      }),
    );
  });

  it("classifies SMTP authentication errors without exposing credentials", async () => {
    mocks.sendMail.mockRejectedValueOnce(Object.assign(new Error("authentication failed"), { code: "EAUTH" }));

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("SMTP_AUTH_ERROR");
    expect(UnimedEmailEvent.updateAndCount).toHaveBeenCalledWith(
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

    await expect(sendUnimedExclusionEmail(input)).rejects.toThrow("SMTP_NOT_CONFIGURED");
    expect(mocks.createTransport).not.toHaveBeenCalled();
  });
});
