import { isWriteConflict } from "@/lib/db-errors";

const MAX_WRITE_CONFLICT_RETRIES = 2;

export async function retryUnimedWriteConflicts<T>(operation: () => Promise<T>) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      return await operation();
    } catch (error) {
      if (!isWriteConflict(error) || attempt >= MAX_WRITE_CONFLICT_RETRIES) {
        throw error;
      }
      await new Promise(resolve => setTimeout(resolve, 20 * (attempt + 1)));
    }
  }
}
