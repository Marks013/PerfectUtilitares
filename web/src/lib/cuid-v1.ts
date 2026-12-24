import { z } from "zod";

// Os IDs do banco são CUID v1. O `z.cuid()` é obsoleto no Zod 4 e o `z.cuid2()` aceitaria outras formas;
// a expressão abaixo é a mesma que o Zod aplicava, então os valores aceitos e a mensagem não mudam.
const CUID_V1 = /^[cC][0-9a-z]{6,}$/;

export function cuidV1() {
  return z.stringFormat("cuid", CUID_V1);
}
