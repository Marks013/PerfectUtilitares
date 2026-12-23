export type SmtpErrorLike = Error & {
  code?: string;
  command?: string;
  errors?: unknown[];
  originalCode?: string;
  responseCode?: number;
  syscall?: string;
  timeoutType?: string;
};

export function smtpFailureCode(error: unknown) {
  const smtpError = error as SmtpErrorLike;
  if (
    smtpError?.code === "EAUTH" ||
    smtpError?.responseCode === 534 ||
    smtpError?.responseCode === 535
  ) {
    return "SMTP_AUTH_ERROR";
  }
  if (
    ["ECONNECTION", "ECONNREFUSED", "EDNS", "ESOCKET", "ETIMEDOUT"].includes(
      smtpError?.code ?? "",
    )
  ) {
    return "SMTP_CONNECTION_ERROR";
  }
  if (
    smtpError?.command === "RCPT TO" ||
    [550, 551, 552, 553, 554].includes(smtpError?.responseCode ?? 0)
  ) {
    return "SMTP_RECIPIENT_ERROR";
  }
  return "UNIMED_EMAIL_DELIVERY_FAILED";
}

/**
 * True only when the server cannot have accepted the message. Nodemailer also
 * reports a timeout or a close in the middle of the session as command "CONN",
 * including after the whole body was sent, so the command alone proves nothing.
 */
export function smtpRejectedForSure(error: SmtpErrorLike | undefined) {
  const responseCode = error?.responseCode ?? 0;
  if (responseCode >= 400 && responseCode < 600) return true;
  if (
    ["EHLO", "HELO", "STARTTLS", "MAIL FROM", "RCPT TO"].includes(error?.command ?? "")
  ) {
    return true;
  }
  // Failures while connecting, securing the connection or awaiting the greeting.
  return (
    ["CONNECT_TIMEOUT", "GREETING_TIMEOUT"].includes(error?.timeoutType ?? "") ||
    ["EDNS", "ETLS"].includes(error?.code ?? "") ||
    error?.originalCode === "ECONNREFUSED" ||
    error?.syscall === "connect" ||
    // Aggregate of every address attempted by net.connect.
    Array.isArray(error?.errors) ||
    /CERT|SELF_SIGNED|UNABLE_TO_/.test(error?.originalCode ?? "")
  );
}
