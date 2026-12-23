import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { EscalaTrainingTransfer } from "@/lib/escalas/types";
import { TrainingRosterNotice } from "./training-roster-notice";
import { trainingDayChanges } from "./training-transfer-management";
import { startTrainingRequest, TrainingPreviewSummary, WorkforceTrainingPreview } from "./workforce-training-preview";
import {
  cancelTrainingTransfer,
  confirmTrainingTransfer,
  lookupTrainingTransfer,
  previewTrainingChanges,
  previewTrainingTransfer,
  updateTrainingChanges,
  type TrainingEditableDay,
} from "./workforce-training-preview-client";
import { newInput } from "../workspace/workspace-model";

const command = { branchCode: "07", registration: "0003", destinationBranchCode: "02", startDate: "2026-12-29", endDate: "2026-12-31" };
const preview = {
  branchCode: "07",
  destinationBranchCode: "02",
  startDate: command.startDate,
  endDate: command.endDate,
  returnDate: "2027-01-01",
  sourceDrafts: 2,
  destinationDrafts: 1,
  editableAssignments: 3,
  conflicts: [],
};

afterEach(() => vi.unstubAllGlobals());

function delayedResult<T>() {
  let resolve: (value: T) => void = () => {};
  let reject: (error: Error) => void = () => {};
  const response = new Promise<T>((onSuccess, onError) => {
    resolve = onSuccess;
    reject = onError;
  });
  return { response, resolve, reject };
}

function requestCallbacks() {
  return {
    onSuccess: vi.fn(),
    onError: vi.fn(),
    onDone: vi.fn(),
    onTrainingStatus: vi.fn(),
    successMessage: () => "Recibo recebido. Recarregue os rascunhos.",
  };
}

describe("ciclo da solicitação ao trocar de ficha", () => {
  it("aborta a prévia e ignora sua resposta atrasada após desmontagem", async () => {
    const pending = delayedResult<typeof preview>();
    const calls = requestCallbacks();
    const action = vi.fn((_signal: AbortSignal) => pending.response);
    const request = startTrainingRequest("preview", action, calls);
    await Promise.resolve();
    request.detach();
    expect(action.mock.calls[0]?.[0].aborted).toBe(true);
    pending.resolve(preview);
    await request.completion;
    expect(calls.onSuccess).not.toHaveBeenCalled();
    expect(calls.onError).not.toHaveBeenCalled();
    expect(calls.onDone).not.toHaveBeenCalled();
    expect(calls.onTrainingStatus).not.toHaveBeenCalled();
  });

  it.each(["confirm", "cancel", "update"] as const)("mantém a mutação %s e entrega o recibo fora da ficha desmontada", async phase => {
    const receipt = { transferId: "transfer-sintetica", updatedDrafts: 2 };
    const pending = delayedResult<typeof receipt>();
    const calls = requestCallbacks();
    const action = vi.fn((_signal: AbortSignal) => pending.response);
    const request = startTrainingRequest(phase, action, calls);
    await Promise.resolve();
    expect(calls.onTrainingStatus).toHaveBeenNthCalledWith(1, expect.objectContaining({ phase: "pending" }));
    request.detach();
    expect(action.mock.calls[0]?.[0].aborted).toBe(false);
    pending.resolve(receipt);
    await request.completion;
    expect(calls.onTrainingStatus).toHaveBeenNthCalledWith(2, { phase: "success", message: "Recibo recebido. Recarregue os rascunhos." });
    expect(calls.onSuccess).not.toHaveBeenCalled();
    expect(calls.onError).not.toHaveBeenCalled();
    expect(calls.onDone).not.toHaveBeenCalled();
  });

  it("relata a recusa fora da ficha desmontada e pede nova prévia para cancelar", async () => {
    const pending = delayedResult<never>();
    const calls = requestCallbacks();
    const request = startTrainingRequest("cancel", () => pending.response, calls);
    await Promise.resolve();
    request.detach();
    pending.reject(new Error("A autorização expirou."));
    await request.completion;
    expect(calls.onTrainingStatus).toHaveBeenNthCalledWith(2, {
      phase: "error",
      message: "A autorização expirou. Faça uma nova prévia antes de tentar novamente.",
    });
    expect(calls.onSuccess).not.toHaveBeenCalled();
    expect(calls.onError).not.toHaveBeenCalled();
    expect(calls.onDone).not.toHaveBeenCalled();
  });
});

describe("conferência de realocação para treinamento", () => {
  it("apresenta somente a conferência quando autorizada, sem botão de gravação", () => {
    const context = { branchCode: command.branchCode, registration: command.registration, disabled: false };
    const html = renderToStaticMarkup(<WorkforceTrainingPreview {...context} allowed />);
    expect(html).toContain("Realocação temporária para treinamento");
    expect(html).toContain("Código da filial de destino");
    expect(html).toContain("Primeiro dia do treinamento");
    expect(html).toContain("Último dia do treinamento");
    expect(html).toContain("dia seguinte");
    expect(html).toContain("Conferir realocação");
    expect(html).toContain("sem registrar a realocação");
    expect(html).not.toMatch(/(Salvar|Aplicar|Confirmar) realocação/);
    expect(renderToStaticMarkup(<WorkforceTrainingPreview {...context} allowed={false} />)).toBe("");
  });

  it("mostra retorno após o último dia, contagens e bloqueio, sem afirmar movimentação", () => {
    const html = renderToStaticMarkup(
      <TrainingPreviewSummary preview={{ ...preview, conflicts: [{ code: "PUBLISHED", message: "Há marcação publicada na origem.", date: "2026-12-30" }] }} />,
    );
    expect(html).toContain("01/01/2027");
    expect(html).toContain("Rascunhos da origem no período: 2");
    expect(html).toContain("Rascunhos do destino no período: 1");
    expect(html).toContain("Marcações editáveis possivelmente afetadas: 3");
    expect(html).toContain("30/12/2026:");
    expect(html).toContain("Há marcação publicada na origem.");
    expect(html).toContain("Se a realocação for aplicada, a jornada de treinamento entra no cálculo da carga horária e na verificação dos descansos.");
    expect(html).toContain("Não conta para a cobertura mínima do setor na filial de destino.");
    expect(html).toContain("não grava a realocação nem altera rascunhos ou publicações");
    expect(html).not.toContain("Nenhum bloqueio");
  });

  it("envia exclusivamente o POST de prévia, normaliza filiais e mantém os zeros da matrícula", async () => {
    const request = vi.fn().mockResolvedValue(Response.json(preview));
    vi.stubGlobal("fetch", request);
    const signal = new AbortController().signal;
    await expect(previewTrainingTransfer({ ...command, branchCode: "7", destinationBranchCode: "002" }, signal)).resolves.toEqual(preview);
    expect(request).toHaveBeenCalledExactlyOnceWith("/api/escalas/workforce/training-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(command),
      cache: "no-store",
      signal,
    });
  });

  it("só apresenta confirmação explícita com token e prévia sem bloqueios", () => {
    const onConfirm = vi.fn();
    const prepared = { ...preview, confirmationToken: "token-sintetico" };
    const ready = renderToStaticMarkup(<TrainingPreviewSummary preview={prepared} onConfirm={onConfirm} />);
    expect(ready).toContain(">Confirmar realocação</button>");
    expect(ready).toContain("Não publica a escala.");
    expect(ready).not.toContain(prepared.confirmationToken);
    expect(onConfirm).not.toHaveBeenCalled();
    const withoutToken = renderToStaticMarkup(<TrainingPreviewSummary preview={preview} onConfirm={onConfirm} />);
    const withConflict = renderToStaticMarkup(
      <TrainingPreviewSummary preview={{ ...prepared, conflicts: [{ code: "PUBLISHED", message: "Há um dia publicado." }] }} onConfirm={onConfirm} />,
    );
    expect(withoutToken).not.toContain(">Confirmar realocação</button>");
    expect(withConflict).not.toContain(">Confirmar realocação</button>");
  });

  it("preserva o token da prévia e confirma somente com o comando explícito", async () => {
    const token = "token-sintetico";
    const saved = { transferId: "transfer-sintetica", updatedDrafts: 2 };
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json({ ...preview, confirmationToken: token }))
      .mockResolvedValueOnce(Response.json(saved));
    vi.stubGlobal("fetch", request);
    const signal = new AbortController().signal;
    const prepared = await previewTrainingTransfer(command, signal);
    expect(prepared.confirmationToken).toBe(token);
    await expect(confirmTrainingTransfer(command, token, signal)).resolves.toEqual(saved);
    expect(request).toHaveBeenNthCalledWith(2, "/api/escalas/workforce/training-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...command, action: "CONFIRM", confirmationToken: token }),
      cache: "no-store",
      signal,
    });
  });

  it("oferece desfazer só com a identificação e o token, em duas etapas", () => {
    const review = { reviewing: false, onReview: vi.fn(), onBack: vi.fn(), onUndo: vi.fn() };
    const prepared = { ...preview, cancelTransferId: "transfer-sintetica", cancellationToken: "token-cancelamento" };
    const first = renderToStaticMarkup(<TrainingPreviewSummary preview={prepared} cancellation={review} />);
    expect(first).toContain(">Desfazer realocação</button>");
    expect(first).not.toContain("Confirmar que deseja desfazer");
    expect(first).not.toContain(prepared.cancellationToken);
    expect(first).not.toContain(prepared.cancelTransferId);
    const second = renderToStaticMarkup(<TrainingPreviewSummary preview={prepared} cancellation={{ ...review, reviewing: true }} />);
    expect(second).toContain("Conferir antes de desfazer");
    expect(second).toContain("Os dias e horários registrados serão mantidos.");
    expect(second).toContain("desfeito nos dois rascunhos");
    expect(second).toContain("Nenhuma escala será publicada.");
    expect(second).toContain(">Confirmar que deseja desfazer</button>");
    expect(second).toContain(">Voltar sem desfazer</button>");
    expect(review.onUndo).not.toHaveBeenCalled();
    for (const candidate of [
      preview,
      { ...preview, cancelTransferId: prepared.cancelTransferId },
      { ...preview, cancellationToken: prepared.cancellationToken },
    ]) {
      const unavailable = renderToStaticMarkup(<TrainingPreviewSummary preview={candidate} cancellation={review} />);
      expect(unavailable).not.toContain("Desfazer realocação");
    }
  });

  it("envia o cancelamento com a seleção original, identificação e token da prévia", async () => {
    const receipt = { transferId: "transfer-sintetica", updatedDrafts: 2 };
    const token = "token-cancelamento";
    const request = vi
      .fn()
      .mockResolvedValueOnce(
        Response.json({
          ...preview,
          cancelTransferId: receipt.transferId,
          cancellationToken: token,
        }),
      )
      .mockResolvedValueOnce(Response.json(receipt));
    vi.stubGlobal("fetch", request);
    const signal = new AbortController().signal;
    const prepared = await previewTrainingTransfer(command, signal);
    expect(prepared).toMatchObject({ cancelTransferId: receipt.transferId, cancellationToken: token });
    await expect(cancelTrainingTransfer(command, receipt.transferId, token, signal)).resolves.toEqual(receipt);
    expect(request).toHaveBeenNthCalledWith(2, "/api/escalas/workforce/training-preview", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ ...command, action: "CANCEL", confirmationToken: token, transferId: receipt.transferId }),
      cache: "no-store",
      signal,
    });
  });

  it("não confirma cancelamento de outro vínculo por engano", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ transferId: "outro-vinculo", updatedDrafts: 2 })));
    await expect(cancelTrainingTransfer(command, "transfer-sintetica", "token-cancelamento", new AbortController().signal)).rejects.toThrow(
      "Não foi possível verificar se a realocação foi desfeita.",
    );
  });

  it("não trata uma resposta inválida da confirmação como gravação comprovada", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(preview)));
    await expect(confirmTrainingTransfer(command, "token-sintetico", new AbortController().signal)).rejects.toThrow(
      "Recarregue os rascunhos antes de tentar novamente.",
    );
  });

  it("ao perder a resposta de confirmação, orienta a recarregar antes de tentar novamente", async () => {
    vi.stubGlobal("fetch", vi.fn().mockRejectedValue(new Error("Failed to fetch")));
    await expect(confirmTrainingTransfer(command, "token-sintetico", new AbortController().signal)).rejects.toThrow(
      "Recarregue os rascunhos antes de tentar novamente.",
    );
  });

  it.each([
    { ...preview, destinationBranchCode: "08" },
    { ...preview, returnDate: "2026-12-31" },
    { ...preview, editableAssignments: -1 },
  ])("rejeita impacto inválido ou de outra realocação", async result => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json(result)));
    await expect(previewTrainingTransfer(command, new AbortController().signal)).rejects.toThrow("A resposta não corresponde à realocação solicitada");
  });

  it("apresenta o motivo de recusa do servidor", async () => {
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(Response.json({ error: { message: "Não autorizado a conferir esta realocação." } }, { status: 403 })));
    await expect(previewTrainingTransfer(command, new AbortController().signal)).rejects.toThrow("Não autorizado a conferir esta realocação.");
  });
});

describe("gestão de uma realocação existente", () => {
  const transferId = "transfer-sintetica";
  const selection = { ...command, transferId };
  const days: TrainingEditableDay[] = [
    {
      date: "2026-12-29",
      kind: "WORK",
      currentShiftId: "a",
      shifts: [
        { id: "a", label: "Atual" },
        { id: "b", label: "Outro" },
      ],
    },
    { date: "2026-12-30", kind: "OFF", shifts: [{ id: "c", label: "Válido para a data" }] },
  ];

  it("envia uma troca de horário ou dois dias complementares, sem aceitar opções fora da conferência", () => {
    expect(trainingDayChanges(days, "shift", days[0].date, "", "b")).toEqual([{ date: days[0].date, kind: "WORK", shiftId: "b" }]);
    expect(trainingDayChanges(days, "shift", days[0].date, "", "a")).toEqual([]);
    expect(trainingDayChanges(days, "rest", days[0].date, days[1].date, "b")).toEqual([]);
    expect(trainingDayChanges(days, "rest", days[0].date, days[1].date, "c")).toEqual([
      { date: days[0].date, kind: "OFF" },
      { date: days[1].date, kind: "WORK", shiftId: "c" },
    ]);
  });

  it("usa o segmento local só na consulta e a vigência integral na conferência e na gravação", async () => {
    const fullPreview = {
      ...preview,
      endDate: "2027-01-04",
      returnDate: "2027-01-05",
      cancelTransferId: transferId,
      cancellationToken: "undo",
      editableDays: days,
    };
    const changes = trainingDayChanges(days, "shift", days[0].date, "", "b");
    const request = vi
      .fn()
      .mockResolvedValueOnce(Response.json(fullPreview))
      .mockResolvedValueOnce(Response.json({ ...fullPreview, updateToken: "apply" }))
      .mockResolvedValueOnce(Response.json({ transferId, updatedDrafts: 3 }));
    vi.stubGlobal("fetch", request);
    const signal = new AbortController().signal;
    const result = await lookupTrainingTransfer(selection, signal);
    const integral = { ...selection, endDate: result.endDate };
    const proposed = await previewTrainingChanges(integral, changes, signal);
    expect(proposed.updateToken).toBe("apply");
    await expect(updateTrainingChanges(integral, changes, "apply", signal)).resolves.toEqual({ transferId, updatedDrafts: 3 });
    expect(request.mock.calls.map(call => JSON.parse(String(call[1].body)))).toEqual([
      { ...selection, action: "LOOKUP" },
      { ...integral, changes },
      { ...integral, changes, action: "UPDATE", confirmationToken: "apply" },
    ]);
  });

  it("recusa detalhes ou recibos pertencentes a outro vínculo", async () => {
    vi.stubGlobal(
      "fetch",
      vi
        .fn()
        .mockResolvedValueOnce(Response.json({ ...preview, cancelTransferId: "outro" }))
        .mockResolvedValueOnce(Response.json({ transferId: "outro", updatedDrafts: 2 })),
    );
    const signal = new AbortController().signal;
    await expect(lookupTrainingTransfer(selection, signal)).rejects.toThrow("não corresponde");
    await expect(updateTrainingChanges(selection, [], "apply", signal)).rejects.toThrow("Não foi possível verificar");
  });
});

describe("avisos de treinamento na grade", () => {
  const days: EscalaTrainingTransfer["days"] = [
    { date: "2026-12-30", kind: "OFF" },
    { date: "2026-12-29", kind: "WORK", clockLabel: "08:00–17:24", paidMinutes: 504, previousLocked: true },
    { date: "2026-12-31", kind: "HOLIDAY" },
    { date: "2027-01-01", kind: "DUTY" },
  ];

  it.each([
    { direction: "OUTBOUND", label: "Enviado para treinamento", branchCode: "07", peerBranchCode: "02" },
    { direction: "INBOUND", label: "Em treinamento nesta filial", branchCode: "02", peerBranchCode: "07" },
  ] as const)("mostra o vínculo $direction sem oferecer edição nem cancelamento", ({ direction, label, branchCode, peerBranchCode }) => {
    const input = {
      ...newInput(branchCode, "Filial sintética", "2026-12", 42),
      trainingTransfers: [
        {
          id: "transfer",
          direction,
          peerBranchCode,
          peerWorkspaceId: "privado-workspace",
          employeeId: "person",
          employeeName: "Pessoa sintética",
          registration: "0003",
          startDate: "2026-12-29",
          endDate: "2027-01-01",
          days,
        },
      ],
    };
    const html = renderToStaticMarkup(<TrainingRosterNotice input={input} />);
    expect(html).toContain(label);
    expect(html).toContain("Filial de origem: 07.");
    if (direction === "INBOUND") {
      const [visible, disclosure] = html.split("<details", 2);
      expect(visible).toContain('aria-label="Pessoas em treinamento nesta filial"');
      expect(visible).toContain("<strong>Pessoa sintética</strong> · matrícula 0003");
      expect(visible).toContain("Filial de origem: 07.");
      expect(visible).toContain('dateTime="2026-12-29">29/12/2026</time>');
      expect(visible).toContain('dateTime="2027-01-01">01/01/2027</time>');
      expect(visible).not.toContain("08:00–17:24");
      expect(disclosure?.split(">", 1)[0]).not.toMatch(/\bopen\b/);
      expect(disclosure).toContain("Dias e horários de treinamento de Pessoa sintética");
    } else {
      expect(html).toContain("Filial de destino: 02.");
      expect(html).not.toContain("Em treinamento nesta filial");
    }
    expect(html).toContain("29/12/2026</time> · Treinamento");
    expect(html).toContain("30/12/2026</time> · Folga");
    expect(html.indexOf("29/12/2026</time> · Treinamento")).toBeLessThan(html.indexOf("30/12/2026</time> · Folga"));
    expect(html).toContain("08:00–17:24 · 08:24 de trabalho");
    expect(html).toContain("Feriado");
    expect(html).toContain("Trabalho sem horário fixo (ENC)");
    expect(html).toContain("somente para consulta");
    expect(html).not.toMatch(/Cancelar|privado-workspace|<button/);
    const management = renderToStaticMarkup(<TrainingRosterNotice input={input} canManage />);
    expect(management).toContain('aria-label="Gerenciar treinamento de Pessoa sintética"');
    expect(management).not.toContain("Confirmar alterações");
    expect(management).not.toContain("Confirmar que deseja desfazer");
  });

  it("não altera a apresentação da grade sem realocação", () => {
    expect(renderToStaticMarkup(<TrainingRosterNotice input={newInput("07", "Filial sintética", "2026-12", 42)} />)).toBe("");
  });
});
