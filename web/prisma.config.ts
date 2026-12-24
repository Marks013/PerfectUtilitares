import { postgres17, postgresDriver, prisma7Schema, defineConfig as ormConfig } from "@prisma/orm-postgres/config";
import { definePrismaConfig } from "prisma/config";

/**
 * Prisma 8: emite somente o contrato usado em tempo de execução.
 *
 * Não há `db.connection` de propósito. As migrações continuam no Prisma 7
 * (`prisma7.config.ts`); `db sign/init/update` e as migrações do Prisma 8 não
 * podem ser executados contra o banco.
 *
 * O schema lido aqui é derivado de `prisma/schema.prisma` por
 * `scripts/emit-contract.mjs`.
 */
export default definePrismaConfig({
  orm: ormConfig({
    contract: prisma7Schema(".contract-build/schema.prisma", { requiredCapabilities: [...postgres17, ...postgresDriver] }),
    output: "src/generated/contract",
  }),
});
