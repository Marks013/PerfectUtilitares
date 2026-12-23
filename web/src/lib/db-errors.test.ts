import { describe, expect, it } from "vitest";
import {
  isConnectionTimeout,
  isForeignKeyViolation,
  isLockUnavailable,
  isRecordNotFound,
  isTransactionTimeout,
  isUniqueViolation,
  isWriteConflict,
  RecordNotFoundError,
  requireRecord,
  violatedConstraint,
} from "@/lib/db-errors";

const sql = (sqlState: string, constraint?: string) => Object.assign(new Error(sqlState), { kind: "sql_query", sqlState, constraint });

describe("classificação de erros do banco", () => {
  it("reconhece o SQLSTATE mesmo embrulhado por falha no COMMIT", () => {
    const wrapped = Object.assign(new Error("commit"), { code: "RUNTIME.TRANSACTION_COMMIT_FAILED", cause: sql("40001") });
    expect([isWriteConflict(wrapped), isWriteConflict(sql("40P01")), isLockUnavailable(sql("55P03")), isForeignKeyViolation(sql("23503"))]).toEqual([
      true,
      true,
      true,
      true,
    ]);
    expect(isUniqueViolation(sql("23505", "User_email_key"), "User_email_key")).toBe(true);
    expect(isUniqueViolation(sql("23505", "outra"), "User_email_key")).toBe(false);
    expect(violatedConstraint(wrapped)).toBeUndefined();
  });

  it("aceita o erro cru do pg e ignora códigos do Node", () => {
    expect(isUniqueViolation({ severity: "ERROR", code: "23505" })).toBe(true);
    expect(isUniqueViolation({ code: "23505" })).toBe(false);
    expect(isLockUnavailable({ severity: "ERROR", code: "EPIPE" })).toBe(false);
  });

  it("reconhece os códigos do Prisma 7 enquanto os dois clientes convivem", () => {
    expect([isUniqueViolation({ code: "P2002" }), isForeignKeyViolation({ code: "P2003" }), isWriteConflict({ code: "P2034" })]).toEqual([true, true, true]);
    expect([isRecordNotFound({ code: "P2025" }), isTransactionTimeout({ code: "P2028" }), isConnectionTimeout({ code: "P2024" })]).toEqual([true, true, true]);
    expect(isLockUnavailable({ code: "P2010", meta: { code: "55P03" } })).toBe(true);
  });

  it("trata ausência de registro e prazos", () => {
    expect(requireRecord(0)).toBe(0);
    expect(() => requireRecord(null)).toThrow(RecordNotFoundError);
    for (const code of ["RUNTIME.NO_ROWS", "ORM.RELATION_ROW_MISSING", "DB.RECORD_NOT_FOUND"]) expect(isRecordNotFound({ code })).toBe(true);
    expect(isTransactionTimeout({ code: "RUNTIME.TRANSACTION_TIMEOUT" })).toBe(true);
    expect(isConnectionTimeout({ kind: "sql_connection", message: "timeout exceeded when trying to connect" })).toBe(true);
    expect(isConnectionTimeout({ kind: "sql_connection", message: "ECONNREFUSED" })).toBe(false);
    expect(isUniqueViolation("texto")).toBe(false);
  });
});
