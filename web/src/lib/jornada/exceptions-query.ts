import type { DatabaseExecutor } from "@/lib/db";

/** Campos de uma exceção de jornada na administração, com o usuário. */
export function exceptionsWithUser(executor: DatabaseExecutor) {
  return executor.orm.public.JornadaException.select(
    "id",
    "userId",
    "nome",
    "horariosOriginal",
    "horariosNormalizado",
    "sabadoOriginal",
    "sabadoNormalizado",
    "active",
    "createdAt",
    "updatedAt",
  ).include("user", user => user.select("name", "email"));
}
