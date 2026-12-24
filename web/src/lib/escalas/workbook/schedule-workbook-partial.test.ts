import { describe, expect, it } from "vitest";
import { EscalaError } from "../errors";
import { ScheduleWorkbookContentError, workbookIssuesError, type WorkbookIssue } from "./schedule-workbook-errors";
import { withPartialRows } from "./schedule-workbook-partial";

const issue = (line: number, message = `erro ${line}`): WorkbookIssue => ({ line, message });

describe("withPartialRows", () => {
  it("sem allowPartial roda uma vez e deixa o erro passar", async () => {
    let calls = 0;
    await expect(
      withPartialRows(false, async () => {
        calls++;
        throw workbookIssuesError({ issues: [issue(5)] });
      }),
    ).rejects.toBeInstanceOf(ScheduleWorkbookContentError);
    expect(calls).toBe(1);
  });

  it("exclui as linhas com erro e importa o resto, entregando a lista de ignoradas", async () => {
    const seen: [number[], number[]][] = [];
    const result = await withPartialRows(true, async (excluded, ignored) => {
      seen.push([[...excluded], ignored.map(item => item.line)]);
      if (!excluded.has(7)) throw workbookIssuesError({ issues: [issue(7), issue(9)] });
      return "ok";
    });
    expect(result).toBe("ok");
    expect(seen).toEqual([
      [[], []],
      [
        [7, 9],
        [7, 9],
      ],
    ]);
  });

  it("acumula linhas novas que só aparecem depois das primeiras", async () => {
    const result = await withPartialRows(true, async (excluded, ignored) => {
      if (!excluded.has(5)) throw workbookIssuesError({ issues: [issue(5)] });
      if (!excluded.has(8)) throw new ScheduleWorkbookContentError("conflito", { issues: [issue(8)] }, "ESCALA_WORKBOOK_CONFLICT");
      return ignored.map(item => item.line);
    });
    expect(result).toEqual([5, 8]);
  });

  it("não repete a mesma linha: erro que não nomeia linha nova bloqueia", async () => {
    let calls = 0;
    await expect(
      withPartialRows(true, async () => {
        calls++;
        throw workbookIssuesError({ issues: [issue(5)] });
      }),
    ).rejects.toThrow(/linha 5/i);
    expect(calls).toBe(2);
  });

  it("erro só com diagnóstico geral e erros de outro tipo continuam bloqueando", async () => {
    let calls = 0;
    const general = new ScheduleWorkbookContentError(
      "geral",
      { issues: [], general: [{ source: "RULE", title: "t", message: "m" }] },
      "ESCALA_WORKBOOK_CONFLICT",
    );
    await expect(
      withPartialRows(true, async () => {
        calls++;
        throw general;
      }),
    ).rejects.toBe(general);
    await expect(
      withPartialRows(true, async () => {
        calls++;
        throw new EscalaError(409, "ESCALA_WORKBOOK_STALE", "mudou");
      }),
    ).rejects.toMatchObject({ code: "ESCALA_WORKBOOK_STALE" });
    expect(calls).toBe(2);
  });

  it("limita o número de passagens", async () => {
    let calls = 0;
    await expect(
      withPartialRows(true, async () => {
        calls++;
        throw workbookIssuesError({ issues: [issue(100 + calls)] });
      }),
    ).rejects.toBeInstanceOf(ScheduleWorkbookContentError);
    expect(calls).toBe(5);
  });
});
