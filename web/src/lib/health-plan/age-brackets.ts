/** Faixas etárias da tabela de preços do plano de saúde, usadas pela Unimed e pelas Férias. */
import { z } from "zod";

const ageBracketSchema = z.object({
  code: z.string().trim().min(1).max(30),
  label: z.string().trim().min(1).max(80),
  minAge: z.number().int().min(0).max(150),
  maxAge: z.number().int().min(0).max(150).nullable(),
  sortOrder: z.number().int().min(0).max(100),
});

export const ageBracketSnapshotSchema = z.array(ageBracketSchema).min(1).max(30);

export type AgeBracketSnapshot = z.infer<typeof ageBracketSnapshotSchema>;

/** A foto gravada na vigência é opcional nos registros antigos. */
export function parseAgeBracketSnapshot(value: unknown): AgeBracketSnapshot | undefined {
  if (value == null) return undefined;
  return ageBracketSnapshotSchema.parse(value);
}

export function pricesWithAgeBracketSnapshot<T extends { ageBracket: { code: string } }>(prices: T[], value: unknown) {
  const snapshot = parseAgeBracketSnapshot(value);
  if (!snapshot) return prices;
  const byCode = new Map(snapshot.map(bracket => [bracket.code, bracket]));
  return prices.map(price => {
    const bracket = byCode.get(price.ageBracket.code);
    return bracket ? { ...price, ageBracket: { ...price.ageBracket, ...bracket } } : price;
  });
}
