const fallbackFailure = {
  status: 503,
  publicCode: "UNIMED_EMAIL_FAILED",
  message: "Não conseguimos confirmar o envio. Consulte o administrador antes de iniciar outro envio.",
  diagnostic: {
    code: "UNIMED_EMAIL_FAILED",
    stage: "Confirmação do envio",
    instruction: "Confira o registro da tentativa no serviço de e-mail antes de orientar um novo envio.",
  },
} as const;

const requestFailures = [
  {
    status: 400,
    code: "INVALID_JSON",
    reason: "Os dados da solicitação não puderam ser lidos. Confira os dados antes de confirmar novamente.",
  },
  {
    status: 400,
    code: "INVALID_CONTENT_LENGTH",
    reason: "O tamanho informado para os dados é inválido. Atualize a página antes de tentar novamente.",
  },
  {
    status: 408,
    code: "REQUEST_TIMEOUT",
    reason: "A solicitação demorou demais. Confira sua conexão antes de tentar novamente.",
  },
  {
    status: 413,
    code: "PAYLOAD_TOO_LARGE",
    reason: "Os dados da solicitação ultrapassam o tamanho permitido.",
  },
  {
    status: 415,
    code: "UNSUPPORTED_MEDIA_TYPE",
    reason: "O formato dos dados da solicitação não é aceito. Atualize a página antes de tentar novamente.",
  },
] as const;

const serviceFailures = [
  {
    status: 503,
    publicCode: "UNIMED_EMAIL_SETUP_PENDING",
    message: "O envio de e-mail ainda não foi configurado. Peça ao administrador para concluir a configuração.",
    diagnostic: {
      code: "SMTP_NOT_CONFIGURED",
      stage: "Configuração do serviço de e-mail",
      instruction: "Confira as configurações de autenticação e remetente do serviço de envio.",
    },
  },
  {
    status: 503,
    publicCode: "UNIMED_EMAIL_ACCESS_REJECTED",
    message: "O serviço de e-mail recusou o acesso. Peça ao administrador para verificar a conta de envio.",
    diagnostic: {
      code: "SMTP_AUTH_ERROR",
      stage: "Autenticação no serviço de e-mail",
      instruction: "Verifique se a credencial de envio continua ativa e se a conta está autorizada.",
    },
  },
  {
    status: 503,
    publicCode: "UNIMED_EMAIL_CONNECTION_UNAVAILABLE",
    message: "O serviço de e-mail está sem conexão. Tente novamente em alguns instantes.",
    diagnostic: {
      code: "SMTP_CONNECTION_ERROR",
      stage: "Conexão com o serviço de e-mail",
      instruction: "Confira a disponibilidade do serviço, o acesso de rede e a conexão segura.",
    },
  },
  {
    status: 502,
    publicCode: "UNIMED_EMAIL_DESTINATION_REJECTED",
    message: "O serviço de e-mail recusou um destinatário. Peça ao administrador para conferir os destinatários configurados.",
    diagnostic: {
      code: "SMTP_RECIPIENT_ERROR",
      stage: "Aceitação dos destinatários",
      instruction: "Revise os destinatários configurados no módulo e confirme se aceitam mensagens.",
    },
  },
  fallbackFailure,
] as const;

type EmailDiagnostic = (typeof serviceFailures)[number]["diagnostic"];

export type UnimedEmailFeedbackError = {
  message: string;
  diagnostic?: EmailDiagnostic;
};

export function getUnimedEmailServiceFailure(code: string) {
  return serviceFailures.find(({ diagnostic }) => diagnostic.code === code) ?? fallbackFailure;
}

export async function readUnimedEmailFailure(response: Response): Promise<UnimedEmailFeedbackError> {
  const body = (await response.json().catch(() => null)) as {
    error?: { code?: unknown; details?: { diagnosticCode?: unknown; eventId?: unknown } };
  } | null;
  const code = body?.error?.code;
  const details = body?.error?.details;
  const serviceFailure = serviceFailures.find((entry) =>
    entry.publicCode === code && entry.status === response.status,
  );
  if (serviceFailure) {
    const { message, diagnostic } = serviceFailure;
    return details?.diagnosticCode === diagnostic.code ? { message, diagnostic } : { message };
  }

  if (response.status === 401) return { message: "Sua sessão do Unimed expirou. Entre novamente no módulo para continuar." };
  if (response.status === 403) return { message: "Sua sessão do Unimed não permite esse envio. Confira seu acesso ao módulo." };
  if (response.status === 429) return { message: "Houve muitas tentativas de envio. Aguarde um minuto para tentar novamente." };

  const requestFailure = requestFailures.find((entry) =>
    entry.code === code && entry.status === response.status,
  );
  if (requestFailure) {
    return { message: `O envio não foi iniciado. ${requestFailure.reason}` };
  }

  switch (code) {
    case "UNIMED_EMAIL_DELIVERY_UNCERTAIN": {
      if (response.status !== 409) return { message: fallbackFailure.message };

      const eventId = details?.eventId;
      const reference = typeof eventId === "string" && /^[\w-]{1,80}$/.test(eventId)
        ? ` Informe a referência ${eventId}.`
        : "";
      return { message: `Não conseguimos confirmar a entrega. Peça ao administrador para verificar o envio antes de tentar novamente.${reference}` };
    }
    case "UNIMED_EMAIL_IN_PROGRESS":
      return { message: "Esse envio está em andamento. Aguarde a confirmação antes de tentar novamente." };
    case "UNIMED_EMAIL_OUTCOME_ALREADY_RECORDED":
      return { message: "O resultado desse envio já foi registrado. Consulte o administrador antes de iniciar outro envio." };
    case "UNIMED_EMAIL_IDEMPOTENCY_CONFLICT":
      return { message: "Essa confirmação pertence a outro envio. Consulte o administrador antes de continuar." };
    case "UNIMED_EMAIL_CONFIRMATION_REQUIRED":
      return { message: "Selecione um beneficiário válido e confirme o envio." };
    case "UNIMED_BENEFICIARY_NOT_FOUND":
      return { message: "Confira o CPF e a competência do beneficiário antes de confirmar o envio." };
    case "UNIMED_EMAIL_DISABLED":
      return { message: "O envio está desativado ou sem destinatários. Peça ao administrador para revisar a configuração do Unimed." };
    default:
      return { message: fallbackFailure.message };
  }
}
