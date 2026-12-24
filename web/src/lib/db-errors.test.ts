import { describe, expect, it } from "vitest";
import {
  errorCode,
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

  it("devolve o código para o log, seja `code` ou o SQLSTATE, inclusive embrulhado em `cause`", () => {
    expect(errorCode({ kind: "sql_query", sqlState: "40P01" })).toBe("40P01");
    expect(errorCode({ code: "RUNTIME.TRANSACTION_TIMEOUT" })).toBe("RUNTIME.TRANSACTION_TIMEOUT");
    expect(errorCode(new Error("falha no commit", { cause: { sqlState: "57014" } }))).toBe("57014");
    expect(errorCode(new Error("sem código"))).toBeUndefined();
    expect(errorCode("texto")).toBeUndefined();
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
