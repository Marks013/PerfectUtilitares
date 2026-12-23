// Only the error class and code are logged: messages can carry personal payload.
export function logEscalaFailure(event: string, error: unknown) {
  console.error(
    JSON.stringify({
      event,
      name: error instanceof Error ? error.name : typeof error,
      code: error && typeof error === "object" && "code" in error && typeof error.code === "string" ? error.code : undefined,
    }),
  );
}
