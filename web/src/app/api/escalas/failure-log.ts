import { errorCode } from "@/lib/db-errors";

// Only the error class and code are logged: messages can carry personal payload.
export function logEscalaFailure(event: string, error: unknown) {
  console.error(
    JSON.stringify({
      event,
      name: error instanceof Error ? error.name : typeof error,
      code: errorCode(error),
    }),
  );
}
