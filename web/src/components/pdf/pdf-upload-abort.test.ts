import { afterEach, describe, expect, it, vi } from "vitest";
import { discardPdfDraft, uploadPdfInput } from "./pdf-upload-abort";

function upload(
  jobId: string,
  file: File,
  onProgress: (progress: number) => void,
  signal?: AbortSignal,
  claimedArtifactIds?: Set<string>,
) {
  return uploadPdfInput({
    claimedArtifactIds,
    contentType: "application/pdf",
    file,
    jobId,
    onProgress,
    signal,
  });
}

class UploadRequest extends EventTarget {
  static latest: UploadRequest;
  upload = new EventTarget();
  status = 200;
  responseText = '{"artifactId":"input-1"}';
  open = vi.fn();
  setRequestHeader = vi.fn();
  send = vi.fn();
  abort = vi.fn(() => this.dispatchEvent(new Event("loadend")));

  constructor() {
    super();
    UploadRequest.latest = this;
  }
}

afterEach(() => vi.unstubAllGlobals());

describe("cancelamento do envio", () => {
  it("interrompe o envio pendente quando o trabalho é limpo", async () => {
    vi.stubGlobal("XMLHttpRequest", UploadRequest);
    const controller = new AbortController();
    const file = new File(["%PDF"], "documento.pdf", { type: "application/pdf" });
    const pending = upload("job-1", file, vi.fn(), controller.signal);
    controller.abort();
    await expect(pending).rejects.toMatchObject({ name: "AbortError" });
    expect(UploadRequest.latest.abort).toHaveBeenCalledOnce();
  });

  it("não inicia outro envio após o cancelamento", async () => {
    vi.stubGlobal("XMLHttpRequest", UploadRequest);
    const controller = new AbortController();
    controller.abort();
    await expect(upload("job-1", new File(["%PDF"], "outro.pdf"), vi.fn(), controller.signal))
      .rejects.toMatchObject({ name: "AbortError" });
    expect(UploadRequest.latest.send).not.toHaveBeenCalled();
  });

  it("libera o listener após concluir o envio", async () => {
    vi.stubGlobal("XMLHttpRequest", UploadRequest);
    const controller = new AbortController();
    const pending = upload("job-1", new File(["%PDF"], "documento.pdf"), vi.fn(), controller.signal);
    const request = UploadRequest.latest;
    request.dispatchEvent(new Event("load"));
    request.dispatchEvent(new Event("loadend"));
    await pending;
    controller.abort();
    expect(request.abort).not.toHaveBeenCalled();
  });
});

describe("falha sem corpo JSON", () => {
  const instances: UploadRequest[] = [];

  class TrackedRequest extends UploadRequest {
    constructor() {
      super();
      instances.push(this);
    }
  }

  afterEach(() => {
    instances.length = 0;
    vi.useRealTimers();
  });

  it("informa o código HTTP quando a resposta não traz mensagem", async () => {
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], "a.pdf"), vi.fn());
    instances[0].status = 500;
    instances[0].responseText = "Internal Server Error";
    instances[0].dispatchEvent(new Event("load"));

    await expect(result).rejects.toThrow(/\(erro 500\)/);
  });

  it("explica quando o navegador não leu o arquivo (status 0)", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], "a.pdf"), vi.fn());
    const rejected = expect(result).rejects.toThrow(/movido, renomeado/);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      instances[attempt].status = 0;
      instances[attempt].responseText = "";
      instances[attempt].dispatchEvent(new Event("load"));
    }
    await rejected;
  });
});

describe("reenvio de falha transitória", () => {
  const instances: UploadRequest[] = [];

  class TrackedRequest extends UploadRequest {
    constructor() {
      super();
      instances.push(this);
    }
  }

  afterEach(() => {
    instances.length = 0;
    vi.useRealTimers();
  });

  it("tenta de novo quando o proxy corta o envio com 499", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], "a.pdf"), vi.fn());

    instances[0].status = 499;
    instances[0].responseText = "";
    instances[0].dispatchEvent(new Event("load"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(instances).toHaveLength(2);
    instances[1].status = 201;
    instances[1].dispatchEvent(new Event("load"));
    await expect(result).resolves.not.toThrow();
  });

  it("não repete quando o servidor recusa o arquivo com mensagem", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], "a.pdf"), vi.fn());
    const rejected = expect(result).rejects.toThrow("PDF inválido");

    instances[0].status = 400;
    instances[0].responseText = '{"error":{"message":"PDF inválido"}}';
    instances[0].dispatchEvent(new Event("load"));
    await vi.advanceTimersByTimeAsync(5_000);

    await rejected;
    expect(instances).toHaveLength(1);
  });

  it("desiste depois de três tentativas e informa o erro", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], "a.pdf"), vi.fn());
    const rejected = expect(result).rejects.toThrow(/499/);

    for (let attempt = 0; attempt < 3; attempt += 1) {
      await vi.advanceTimersByTimeAsync(1_000);
      instances[attempt].status = 499;
      instances[attempt].responseText = "";
      instances[attempt].dispatchEvent(new Event("load"));
    }
    await vi.advanceTimersByTimeAsync(1_000);

    await rejected;
    expect(instances).toHaveLength(3);
  });
});

describe("envio gravado pelo servidor mas relatado como 499", () => {
  const instances: UploadRequest[] = [];

  class TrackedRequest extends UploadRequest {
    constructor() {
      super();
      instances.push(this);
    }
  }

  const jobWith = (artifacts: object[]) =>
    Response.json({ job: { artifacts } });

  afterEach(() => {
    instances.length = 0;
    vi.useRealTimers();
  });

  it("adota o artefato gravado em vez de reenviar o PDF", async () => {
    const fetcher = vi.fn().mockResolvedValue(
      jobWith([
        { id: "antigo", kind: "INPUT", originalName: "a.pdf", sizeBytes: "4" },
        { id: "novo", kind: "INPUT", originalName: "a.pdf", sizeBytes: "4" },
        { id: "saida", kind: "OUTPUT", originalName: "a.pdf", sizeBytes: "4" },
      ]),
    );
    vi.stubGlobal("fetch", fetcher);
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload(
      "job-1",
      new File(["%PDF"], "a.pdf"),
      vi.fn(),
      undefined,
      new Set(["antigo"]),
    );

    instances[0].status = 499;
    instances[0].responseText = "";
    instances[0].dispatchEvent(new Event("load"));

    await expect(result).resolves.toBe("novo");
    expect(instances).toHaveLength(1);
    expect(fetcher).toHaveBeenCalledWith(
      "/api/pdf/jobs/job-1",
      expect.objectContaining({ cache: "no-store" }),
    );
  });

  it("reenvia quando o servidor não gravou o arquivo", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn().mockResolvedValue(jobWith([])));
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], "a.pdf"), vi.fn());

    instances[0].status = 499;
    instances[0].responseText = "";
    instances[0].dispatchEvent(new Event("load"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(instances).toHaveLength(2);
    instances[1].status = 201;
    instances[1].responseText = '{"artifactId":"ok"}';
    instances[1].dispatchEvent(new Event("load"));
    await expect(result).resolves.toBe("ok");
  });

  it("também adota quando a resposta de sucesso chega ilegível", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        jobWith([{ id: "x", kind: "INPUT", originalName: "a.pdf", sizeBytes: "4" }]),
      ),
    );
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], "a.pdf"), vi.fn());

    instances[0].status = 200;
    instances[0].responseText = "";
    instances[0].dispatchEvent(new Event("load"));

    await expect(result).resolves.toBe("x");
    expect(instances).toHaveLength(1);
  });

  it("não adota o arquivo de mesmo tamanho que pertence a outro item", async () => {
    vi.useFakeTimers();
    vi.stubGlobal("fetch", vi.fn(async () =>
      jobWith([{ id: "a", kind: "INPUT", originalName: "a.jpg", sizeBytes: "4" }])));
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const claimed = new Set<string>();
    const result = upload("job-1", new File(["%PDF"], "b.jpg"), vi.fn(), undefined, claimed);

    instances[0].status = 499;
    instances[0].responseText = "";
    instances[0].dispatchEvent(new Event("load"));
    await vi.advanceTimersByTimeAsync(1_000);

    expect(instances).toHaveLength(2);
    instances[1].status = 201;
    instances[1].responseText = '{"artifactId":"b"}';
    instances[1].dispatchEvent(new Event("load"));
    await expect(result).resolves.toBe("b");
    expect([...claimed]).toEqual(["b"]);
  });

  it.each([
    [`${"Relatório ".repeat(20)}.pdf`, `${"Relatório ".repeat(20).slice(0, 176)}.pdf`],
    ["foto.jpeg", "foto.jpg"],
  ])("reconhece o nome que o servidor normalizou: %s", async (sent, stored) => {
    vi.stubGlobal("fetch", vi.fn(async () =>
      jobWith([{ id: "gravado", kind: "INPUT", originalName: stored, sizeBytes: "4" }])));
    vi.stubGlobal("XMLHttpRequest", TrackedRequest);
    const result = upload("job-1", new File(["%PDF"], sent), vi.fn());

    instances[0].status = 499;
    instances[0].responseText = "";
    instances[0].dispatchEvent(new Event("load"));

    await expect(result).resolves.toBe("gravado");
  });
});

describe("rascunho sem uso", () => {
  it("pede a exclusão e tolera o servidor fora do ar", async () => {
    const fetcher = vi.fn().mockRejectedValue(new TypeError("offline"));
    vi.stubGlobal("fetch", fetcher);
    await expect(discardPdfDraft("job-1")).resolves.toBeUndefined();
    expect(fetcher).toHaveBeenCalledWith("/api/pdf/jobs/job-1", { keepalive: true, method: "DELETE" });
  });
});
