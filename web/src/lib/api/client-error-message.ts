const NETWORK_FAILURE = /failed to fetch|load failed|networkerror|network request failed|fetch failed|network connection was lost/i;

export const CONNECTION_FAILED_MESSAGE = "A conexão com o servidor falhou. Confira a internet e tente novamente.";
export const TIMEOUT_MESSAGE = "A operação demorou mais que o esperado. Tente novamente.";

/**
 * Texto para mostrar ao usuário depois de uma chamada que falhou no navegador.
 * Mensagens do servidor passam como estão; falhas de rede e de tempo, que os
 * navegadores escrevem em inglês, e erros de programação viram texto claro.
 */
export function clientErrorMessage(cause: unknown, fallback = "Não foi possível concluir. Tente novamente.") {
  if (!(cause instanceof Error)) return fallback;
  if (cause.name === "AbortError" || cause.name === "TimeoutError") return TIMEOUT_MESSAGE;
  if (NETWORK_FAILURE.test(cause.message)) return CONNECTION_FAILED_MESSAGE;
  if (cause instanceof TypeError) return fallback;
  return cause.message.trim() || fallback;
}
