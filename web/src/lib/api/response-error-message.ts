type ApiErrorBody = { error?: string | { message?: string } };

/** Mensagem de erro enviada pela API, ou o texto alternativo quando a resposta não traz uma. */
export async function readResponseErrorMessage(response: Response, fallback: string) {
  try {
    const { error } = (await response.json()) as ApiErrorBody;
    if (typeof error === "string") return error;
    return error?.message ?? fallback;
  } catch {
    return fallback;
  }
}
