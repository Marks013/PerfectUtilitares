import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Camera, Focus, FolderHeart, RefreshCw, Save, Trash2 } from "lucide-react";
import { useRef, useState } from "react";
import { useForm } from "react-hook-form";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { applyTemplate, templateData, templateWrite, type InvitationTemplate } from "@/lib/presence/invitation-template";
import { presenceApi, type PresenceTheme } from "./presence-admin-model";
import type { InvitationDraft } from "./presence-editor-model";
import styles from "./presence-editor.module.css";
import { Button } from "@/components/ui/button";

type Operation = { pending: (busy: boolean) => void };
const modelsUrl = "/api/admin/presencas/modelos";
const modelsKey = ["presence-templates"] as const;

async function uploadCover(file: File) {
  const response = await fetch("/api/admin/presencas/capas", {
    method: "POST",
    headers: { "Content-Type": file.type },
    body: file,
    cache: "no-store",
  }).catch(() => null);
  if (!response) throw new Error("A conexão foi interrompida. A capa anterior foi mantida.");
  const data = await response.json().catch(() => null);
  if (!response.ok || typeof data?.id !== "string") {
    throw new Error(data?.error?.message ?? "Não foi possível enviar esta foto. Tente uma imagem menor.");
  }
  return data.id as string;
}

export function CoverEditor({
  theme,
  onChange,
  pending,
}: Operation & {
  theme: PresenceTheme;
  onChange: (value: PresenceTheme) => void;
}) {
  const input = useRef<HTMLInputElement>(null);
  const [message, setMessage] = useState("");
  const [error, setError] = useState("");
  const [recentPhoto, setRecentPhoto] = useState(theme.coverPhotoId);

  function selectPhoto(id?: string) {
    onChange({ ...theme, coverPhotoId: id, focusX: undefined, focusY: undefined, zoom: undefined });
    setMessage(id ? "Foto na prévia. Salve o convite ou um modelo para mantê-la." : "");
    setError("");
  }

  const upload = useMutation({
    mutationFn: uploadCover,
    onMutate: () => {
      pending(true);
      setMessage("Preparando a foto…");
      setError("");
    },
    onSuccess: id => {
      setRecentPhoto(id);
      selectPhoto(id);
    },
    onError: reason => {
      setMessage("");
      setError(reason.message);
    },
    onSettled: () => pending(false),
  });

  function choose(file: File) {
    setMessage("");
    if (!["image/jpeg", "image/png", "image/webp"].includes(file.type) || file.size > 6 * 1024 * 1024 || !file.size) {
      setError("Escolha uma foto JPG, PNG ou WebP de até 6 MB.");
      return;
    }
    upload.mutate(file);
  }

  return (
    <section className={styles.panel} aria-label="Foto de capa">
      <div className={styles.row}>
        <input
          ref={input}
          hidden
          type="file"
          accept="image/jpeg,image/png,image/webp"
          aria-label="Arquivo de capa"
          onChange={event => {
            const file = event.currentTarget.files?.[0];
            event.currentTarget.value = "";
            if (file) choose(file);
          }}
        />
        <Button variant="plain" type="button" onClick={() => input.current?.click()}>
          <Camera aria-hidden="true" />
          {theme.coverPhotoId ? "Trocar foto" : "Enviar minha foto"}
        </Button>
        {theme.coverPhotoId ? (
          <Button variant="plain" type="button" onClick={() => selectPhoto()}>
            Voltar à capa anterior
          </Button>
        ) : (
          recentPhoto && (
            <Button variant="plain" type="button" onClick={() => selectPhoto(recentPhoto)}>
              Usar minha foto
            </Button>
          )
        )}
      </div>
      <p className={styles.note}>JPG, PNG ou WebP, até 6 MB. A imagem ficará visível para os convidados e a administração da empresa.</p>
      {message && (
        <p role="status" className={styles.note}>
          {message}
        </p>
      )}
      {error && <p role="alert">{error}</p>}
      {(theme.coverPhotoId || theme.cover !== "NONE") && (
        <details className={styles.disclosure} key={theme.coverPhotoId ?? theme.cover} open={Boolean(theme.coverPhotoId)}>
          <summary>
            <Focus aria-hidden="true" />
            Ajustar enquadramento
          </summary>
          <div className={styles.panelBody}>
            {(
              [
                ["zoom", "Ampliação", 100, 250, 100],
                ["focusX", "Posição horizontal", 0, 100, 55],
                ["focusY", "Posição vertical", 0, 100, 58],
              ] as const
            ).map(([key, label, min, max, fallback]) => (
              <label key={key}>
                <span className={styles.value}>
                  {label} <span>{theme[key] ?? fallback}%</span>
                </span>
                <input
                  type="range"
                  aria-label={label}
                  min={min}
                  max={max}
                  value={theme[key] ?? fallback}
                  onChange={event => onChange({ ...theme, [key]: event.target.valueAsNumber })}
                />
              </label>
            ))}
            <p className={styles.note}>Amplie a imagem para deslocá-la em todas as direções.</p>
            <Button variant="plain" type="button" onClick={() => onChange({ ...theme, zoom: undefined, focusX: undefined, focusY: undefined })}>
              Restaurar enquadramento
            </Button>
          </div>
        </details>
      )}
    </section>
  );
}

export function TemplateLibrary({
  draft,
  change,
  pending,
}: Operation & {
  draft: InvitationDraft;
  change: (value: Partial<InvitationDraft>) => void;
}) {
  const { confirm, dialog } = useConfirm();
  const queryClient = useQueryClient();
  const [open, setOpen] = useState(false);
  const [selected, setSelected] = useState("");
  const [note, setNote] = useState("");
  const [error, setError] = useState("");
  const { register, reset, getValues } = useForm({ defaultValues: { name: "", content: false } });

  // Loading and saving lock the editor, so the invitation cannot change under them.
  const list = useQuery({
    queryKey: modelsKey,
    enabled: open,
    queryFn: async ({ signal }) => {
      pending(true);
      try {
        return await presenceApi<InvitationTemplate[]>(modelsUrl, { signal });
      } finally {
        pending(false);
      }
    },
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
    // Another administrator may change the library: never reuse the list after this screen closes.
    gcTime: 0,
    refetchOnReconnect: false,
  });
  const models = list.data;
  const active = models?.find(model => model.id === selected);
  const loadError = list.error && !list.isFetching ? clientErrorMessage(list.error, "Não foi possível acessar seus modelos. Atualize a lista.") : "";

  function select(model?: InvitationTemplate) {
    setSelected(model?.id ?? "");
    reset({ name: model?.name ?? "", content: Boolean(model?.content) });
    setError("");
    setNote("");
  }

  const work = useMutation({
    mutationFn: ({ method, body }: { method: "POST" | "PATCH" | "DELETE"; body: object }) =>
      presenceApi<InvitationTemplate>(modelsUrl, { method, body: JSON.stringify(body) }),
    onMutate: () => {
      pending(true);
      setError("");
      setNote("");
    },
    onSuccess: (saved, { method }) => {
      if (method === "DELETE") {
        queryClient.setQueryData<InvitationTemplate[]>(modelsKey, items => items?.filter(model => model.id !== selected));
        select();
        setNote("Modelo excluído.");
        return;
      }
      queryClient.setQueryData<InvitationTemplate[]>(modelsKey, items => [saved, ...(items ?? []).filter(model => model.id !== saved.id)]);
      select(saved);
      setNote("Modelo salvo na biblioteca da empresa. O evento continua em edição.");
    },
    onError: reason => setError(clientErrorMessage(reason, "Não foi possível acessar seus modelos. Atualize a lista.")),
    onSettled: () => pending(false),
  });

  async function reload() {
    select();
    await list.refetch();
  }

  async function save(replace: boolean) {
    if (
      replace &&
      (!active ||
        !(await confirm("Substituir o modelo pelo convite em edição? Os demais eventos serão mantidos.", {
          title: "Substituir modelo?",
          confirmLabel: "Substituir",
        })))
    )
      return;
    const { name: title, content } = getValues();
    const data = templateWrite.safeParse(templateData(draft, title, content));
    if (!data.success) {
      setNote("");
      setError(
        title.trim().length < 2 ? "Dê ao modelo um nome com pelo menos duas letras." : "Confira os textos e o telefone do convite antes de salvar o modelo.",
      );
      return;
    }
    work.mutate(
      replace && active ? { method: "PATCH", body: { ...data.data, id: active.id, updatedAt: active.updatedAt } } : { method: "POST", body: data.data },
    );
  }

  async function remove() {
    if (
      !active ||
      !(await confirm("Excluir o modelo da empresa? Os convites já criados serão mantidos.", {
        title: "Excluir modelo?",
        confirmLabel: "Excluir modelo",
        danger: true,
      }))
    )
      return;
    work.mutate({ method: "DELETE", body: { id: active.id, updatedAt: active.updatedAt } });
  }

  return (
    <details className={styles.disclosure} onToggle={event => setOpen(event.currentTarget.open)}>
      <summary>
        <FolderHeart aria-hidden="true" />
        Meus modelos
      </summary>
      {dialog}
      <div className={styles.panelBody}>
        <p className={styles.note}>
          A biblioteca é compartilhada com administradores da sua empresa. Datas, respostas, convidados e presentes ficam fora do modelo.
        </p>
        <div className={styles.row}>
          <select aria-label="Modelo salvo" value={selected} onChange={event => select(models?.find(model => model.id === event.target.value))}>
            <option value="">Novo modelo</option>
            {models?.map(model => (
              <option key={model.id} value={model.id}>
                {model.name}
              </option>
            ))}
          </select>
          <Button variant="plain" type="button" aria-label="Atualizar modelos" title="Atualizar modelos" onClick={() => void reload()}>
            <RefreshCw aria-hidden="true" />
          </Button>
        </div>
        {active && (
          <div className={styles.row}>
            <Button
              variant="plain"
              type="button"
              onClick={async () => {
                if (
                  active.content &&
                  !(await confirm("Substituir o visual, os textos, o endereço e o contato deste convite pelos dados do modelo?", {
                    title: "Aplicar modelo?",
                    confirmLabel: "Aplicar modelo",
                  }))
                )
                  return;
                change(applyTemplate(draft.theme, active));
                setNote("Modelo aplicado à prévia. Salve o convite para confirmar.");
              }}
            >
              {active.content ? "Usar visual e textos" : "Aplicar visual"}
            </Button>
            <Button variant="plain" type="button" onClick={() => void remove()}>
              <Trash2 aria-hidden="true" />
              Excluir modelo
            </Button>
          </div>
        )}
        <label>
          Nome do modelo
          <input
            {...register("name")}
            maxLength={60}
            placeholder="Ex. Jardim ao entardecer"
            onKeyDown={event => {
              if (event.key === "Enter") event.preventDefault();
            }}
          />
        </label>
        <label className={styles.toggle}>
          <input type="checkbox" {...register("content")} />
          Incluir textos, local e contato do WhatsApp
        </label>
        <p className={styles.note}>O visual inclui a foto e o enquadramento. Escolha um nome diferente para salvar outra versão.</p>
        <div className={styles.row}>
          <Button variant="plain" type="button" onClick={() => void save(false)}>
            <Save aria-hidden="true" />
            Salvar como novo modelo
          </Button>
          {active && (
            <Button variant="plain" type="button" onClick={() => void save(true)}>
              Atualizar este modelo
            </Button>
          )}
        </div>
        {note && (
          <p className={styles.note} role="status">
            {note}
          </p>
        )}
        {(error || loadError) && <p role="alert">{error || loadError}</p>}
      </div>
    </details>
  );
}
