import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { readUnimedEmailFailure } from "@/lib/unimed/email-feedback";
import { UnimedEmailFeedback } from "./unimed-email-feedback";

describe("UnimedEmailFeedback", () => {
  it("shows server-confirmed delivery as an accessible status", () => {
    const html = renderToStaticMarkup(<UnimedEmailFeedback sent error={null} />);

    expect(html).toContain('role="status"');
    expect(html).toContain('aria-live="polite"');
    expect(html).toContain("E-mail enviado com sucesso");
  });

  it("stays hidden before delivery", () => {
    expect(renderToStaticMarkup(<UnimedEmailFeedback sent={false} error={null} />)).toBe("");
  });

  it("distinguishes partial delivery from failure", () => {
    const partial = renderToStaticMarkup(<UnimedEmailFeedback sent error={{ message: "Envio parcial." }} />);
    const failed = renderToStaticMarkup(<UnimedEmailFeedback sent={false} error={{ message: "Não foi possível enviar." }} />);
    expect(partial).toContain('role="status"');
    expect(partial).toContain("Envio parcial.");
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("Não foi possível enviar.");
  });

  it("renders only an allowlisted administrative diagnostic, never server text", async () => {
    const response = (diagnosticCode: string) =>
      Response.json(
        {
          error: {
            code: "UNIMED_EMAIL_ACCESS_REJECTED",
            message: "raw message with private@example.com",
            details: { diagnosticCode, instruction: "untrusted instruction" },
          },
        },
        { status: 503 },
      );

    const known = await readUnimedEmailFailure(response("SMTP_AUTH_ERROR"));
    const html = renderToStaticMarkup(<UnimedEmailFeedback sent={false} error={known} />);
    expect(html).toContain("Diagnóstico administrativo");
    expect(html).toContain("SMTP_AUTH_ERROR");
    expect(html).toContain("Autenticação no serviço");
    expect(html).not.toContain("private@example.com");
    expect(html).not.toContain("untrusted instruction");

    const unexpected = await readUnimedEmailFailure(response("SMTP_RECIPIENT_ERROR"));
    expect(unexpected).toEqual({ message: expect.stringContaining("recusou o acesso") });
  });
});
