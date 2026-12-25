import { redirect } from "next/navigation";
import { auth } from "@/auth";
import { JornadaExceptionsManager } from "@/components/jornada/jornada-exceptions-manager";
import { JornadaRulesManager } from "@/components/jornada/jornada-rules-manager";
import { db } from "@/lib/db";
import { requireRecord } from "@/lib/db-errors";
import { fromDbList } from "@/lib/db-values";
import type { JornadaRuleFormValues } from "@/lib/jornada/rule-schema";

export const metadata = {
  robots: { index: false, follow: false },
  title: "Regras de Jornada",
};

const diasValidos = ["util", "sabado", "domingo", "feriado"] as const;

function normalizeDiasValidos(dias: string[]) {
  return dias.filter((dia): dia is JornadaRuleFormValues["diasValidos"][number] => diasValidos.includes(dia as (typeof diasValidos)[number]));
}

export default async function RegrasPage() {
  const session = await auth();

  if (session?.user.status !== "ACTIVE" || session.user.role !== "ADMIN") {
    redirect("/dashboard");
  }

  const [rules, users, exceptions] = await Promise.all([
    // Coluna booleana não tem `desc()` no Prisma 8.
    db.orm.public.JornadaRule.orderBy([(rule, { fns }) => fns.raw`${rule.active}`.returns("pg/bool@1").desc(), rule => rule.duracaoMinutos.asc()]).all(),
    db.orm.public.User.where({ status: "ACTIVE" })
      .select("id", "name", "email")
      .orderBy([user => user.name.asc(), user => user.email.asc()])
      .limit(200)
      .all(),
    db.orm.public.JornadaException.select(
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
    )
      .include("user", user => user.select("name", "email"))
      .orderBy([(exception, { fns }) => fns.raw`${exception.active}`.returns("pg/bool@1").desc(), exception => exception.updatedAt.desc()])
      .limit(200)
      .all(),
  ]);

  return (
    <div className="space-y-4">
      <div>
        <h1 className="text-2xl font-semibold app-text">Regras</h1>
        <p className="mt-1 text-sm app-text-muted">Jornadas usadas na validação manual.</p>
      </div>

      <JornadaRulesManager
        canManage
        initialRules={rules.map(rule => ({
          ...rule,
          diasValidos: normalizeDiasValidos(fromDbList(rule.diasValidos)),
          createdAt: rule.createdAt.toISOString(),
          updatedAt: rule.updatedAt.toISOString(),
        }))}
      />
      <JornadaExceptionsManager
        users={users}
        initialExceptions={exceptions.map(exception => ({
          ...exception,
          // `userId` é obrigatório; o tipo da relação é que admite nulo.
          user: requireRecord(exception.user),
          createdAt: exception.createdAt.toISOString(),
          updatedAt: exception.updatedAt.toISOString(),
        }))}
      />
    </div>
  );
}
