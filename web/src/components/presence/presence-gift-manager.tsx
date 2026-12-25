"use client";

import { useMutation } from "@tanstack/react-query";
import { ChevronDown, ChevronUp, Eye, EyeOff, FolderOpen, Gift, Pencil, Plus, RotateCcw, Search, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
  AlertDialogTrigger,
} from "@/components/ui/alert-dialog";
import { clientErrorMessage } from "@/lib/api/client-error-message";
import { type PresenceEventDetail, type PresenceGiftAdmin, presenceApi } from "./presence-admin-model";
import { CategoryForm, CategoryOptions, type CategoryValues, GiftForm } from "./presence-gift-forms";
import styles from "./presence-gift-manager.module.css";
import { type GiftCategory, type GiftValues, giftGroups, giftIsAvailable, giftPayload } from "./presence-gift-model";
import { Button } from "@/components/ui/button";

type Change = { key: string; url: string; method: "POST" | "PATCH" | "DELETE"; message: string; body?: object };

function ReorderButtons({
  name,
  first,
  last,
  disabled,
  onMove,
}: {
  name: string;
  first: boolean;
  last: boolean;
  disabled: boolean;
  onMove: (delta: number) => void;
}) {
  return (
    <div className={styles.reorder}>
      <Button
        variant="plain"
        type="button"
        className={styles.iconButton}
        aria-label={`Mover ${name} para cima`}
        disabled={disabled || first}
        onClick={() => onMove(-1)}
      >
        <ChevronUp aria-hidden="true" />
      </Button>
      <Button
        variant="plain"
        type="button"
        className={styles.iconButton}
        aria-label={`Mover ${name} para baixo`}
        disabled={disabled || last}
        onClick={() => onMove(1)}
      >
        <ChevronDown aria-hidden="true" />
      </Button>
    </div>
  );
}

function ConfirmAction({
  action,
  title,
  description,
  disabled,
  onConfirm,
}: {
  action: "Excluir" | "Liberar";
  title: string;
  description: string;
  disabled: boolean;
  onConfirm: () => void;
}) {
  const Icon = action === "Excluir" ? Trash2 : RotateCcw;
  return (
    <AlertDialog>
      <AlertDialogTrigger asChild>
        <Button variant="plain" type="button" className={styles.button} disabled={disabled} aria-label={`${action} ${title}`}>
          <Icon aria-hidden="true" /> {action}
        </Button>
      </AlertDialogTrigger>
      <AlertDialogContent>
        <AlertDialogHeader>
          <AlertDialogTitle>
            {action} {title}?
          </AlertDialogTitle>
          <AlertDialogDescription>{description}</AlertDialogDescription>
        </AlertDialogHeader>
        <AlertDialogFooter>
          <AlertDialogCancel className={styles.button}>Cancelar</AlertDialogCancel>
          <AlertDialogAction className={`${styles.button} ${action === "Excluir" ? styles.danger : styles.primary}`} onClick={onConfirm}>
            {action}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

export function PresenceGiftManager({
  detail,
  onRefresh,
  onError,
}: {
  detail: PresenceEventDetail;
  onRefresh: () => Promise<void>;
  onError: (message: string) => void;
}) {
  const [query, setQuery] = useState("");
  const [statusFilter, setStatusFilter] = useState("ALL");
  const [categoryFilter, setCategoryFilter] = useState("ALL");
  const [giftEditor, setGiftEditor] = useState<string | null>(null);
  const [categoryEditor, setCategoryEditor] = useState<string | null>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const editorTrigger = useRef<HTMLButtonElement | null>(null);
  const categoryTrigger = useRef<HTMLButtonElement | null>(null);
  const focusBack = useRef<HTMLButtonElement | null>(null);
  const giftUrl = `/api/admin/presencas/${detail.id}/presentes`;
  const categoryUrl = `/api/admin/presencas/${detail.id}/categorias-presentes`;

  const change = useMutation({
    mutationFn: async ({ url, method, body }: Change) => {
      await presenceApi(url, { method, ...(body && { body: JSON.stringify(body) }) });
      await onRefresh();
    },
    onError: error => onError(clientErrorMessage(error, "Não foi possível atualizar a lista de presentes.")),
  });
  const busy = change.isPending ? change.variables.key : null;
  const notice = change.isSuccess ? change.variables.message : "";

  // A button stays disabled while its change is saved, so focus returns after that render.
  useEffect(() => {
    const trigger = focusBack.current;
    if (!trigger || change.isPending) return;
    focusBack.current = null;
    if (trigger.isConnected && !trigger.disabled) trigger.focus();
    else searchInput.current?.focus();
  });

  async function run(key: string, url: string, method: Change["method"], message: string, body?: object) {
    if (change.isPending) return false;
    return change.mutateAsync({ key, url, method, message, body }).then(
      () => true,
      () => false,
    );
  }

  function openGiftEditor(key: string, trigger: HTMLButtonElement) {
    editorTrigger.current = trigger;
    setGiftEditor(key);
  }

  function closeGiftEditor() {
    focusBack.current = editorTrigger.current;
    setGiftEditor(null);
  }

  function toggleCategoryEditor(key: string, trigger: HTMLButtonElement) {
    categoryTrigger.current = trigger;
    setCategoryEditor(categoryEditor === key ? null : key);
  }

  function closeCategoryEditor() {
    focusBack.current = categoryTrigger.current;
    setCategoryEditor(null);
  }

  async function saveGift(values: GiftValues, gift?: PresenceGiftAdmin) {
    const payload = giftPayload(values, detail.giftCategories);
    const saved = gift
      ? await run(gift.id, `${giftUrl}/${gift.id}`, "PATCH", "Presente atualizado.", payload)
      : await run("new-gift", giftUrl, "POST", "Presente adicionado.", { ...payload, active: true });
    if (saved) closeGiftEditor();
  }

  async function saveCategory(values: CategoryValues, category?: GiftCategory) {
    const payload = { name: values.name, emoji: values.emoji || "🏠" };
    const saved = category
      ? await run(category.id, `${categoryUrl}/${category.id}`, "PATCH", "Categoria atualizada.", payload)
      : await run("new-category", categoryUrl, "POST", "Categoria adicionada.", payload);
    if (saved) closeCategoryEditor();
  }

  async function deleteCategory(category: GiftCategory) {
    if (await run(category.id, `${categoryUrl}/${category.id}`, "DELETE", "Categoria excluída.")) {
      if (categoryFilter === category.id) setCategoryFilter("ALL");
      if (categoryEditor === category.id) setCategoryEditor(null);
    }
  }

  function moveCategory(index: number, delta: number) {
    const orderedIds = detail.giftCategories.map(({ id }) => id);
    const target = index + delta;
    if (target < 0 || target >= orderedIds.length) return;
    [orderedIds[index], orderedIds[target]] = [orderedIds[target], orderedIds[index]];
    void run("category-order", categoryUrl, "PATCH", "Ordem das categorias atualizada.", { orderedIds });
  }

  function moveGift(gift: PresenceGiftAdmin, delta: number) {
    const peers = detail.gifts.filter(item => item.categoryId === gift.categoryId);
    const target = peers[peers.findIndex(item => item.id === gift.id) + delta];
    if (!target) return;
    const orderedIds = detail.gifts.map(({ id }) => (id === gift.id ? target.id : id === target.id ? gift.id : id));
    void run("gift-order", giftUrl, "PATCH", "Ordem dos presentes atualizada.", { orderedIds });
  }

  function clearFilters() {
    setQuery("");
    setStatusFilter("ALL");
    setCategoryFilter("ALL");
    searchInput.current?.focus();
  }

  const hasFilters = Boolean(query.trim()) || statusFilter !== "ALL" || categoryFilter !== "ALL";
  const groups = giftGroups(detail.gifts, detail.giftCategories, { query, status: statusFilter, category: categoryFilter });
  const filteredCount = groups.reduce((total, group) => total + group.gifts.length, 0);
  const available = detail.gifts.filter(giftIsAvailable).length;
  const reserved = detail.gifts.reduce((total, gift) => total + gift.reservedCount, 0);

  const categoryForm = (category?: GiftCategory) => (
    <CategoryForm
      category={category}
      busy={Boolean(busy)}
      saving={busy === (category?.id ?? "new-category")}
      onCancel={closeCategoryEditor}
      onSubmit={values => void saveCategory(values, category)}
    />
  );

  return (
    <section className={styles.manager} aria-label="Lista de presentes">
      <header className={styles.header}>
        <div className={styles.heading}>
          <span className={styles.headingIcon}>
            <Gift aria-hidden="true" />
          </span>
          <div>
            <h2>Lista de presentes</h2>
            <p className={styles.counts}>
              <span>
                {detail.gifts.length} {detail.gifts.length === 1 ? "presente" : "presentes"}
              </span>
              <span>
                {available} {available === 1 ? "item disponível" : "itens disponíveis"}
              </span>
              <span>
                {reserved} {reserved === 1 ? "escolha" : "escolhas"}
              </span>
            </p>
          </div>
        </div>
        <Button
          variant="plain"
          type="button"
          className={`${styles.button} ${styles.primary}`}
          aria-expanded={giftEditor === "new"}
          disabled={Boolean(busy)}
          onClick={event => (giftEditor === "new" ? closeGiftEditor() : openGiftEditor("new", event.currentTarget))}
        >
          <Plus aria-hidden="true" /> Novo presente
        </Button>
      </header>

      {giftEditor === "new" && (
        <GiftForm detail={detail} busy={Boolean(busy)} saving={busy === "new-gift"} onCancel={closeGiftEditor} onSubmit={values => void saveGift(values)} />
      )}

      <details className={styles.categories}>
        <summary className={styles.categorySummary}>
          <FolderOpen aria-hidden="true" />
          <span>Categorias</span>
          <span className={styles.muted}>({detail.giftCategories.length})</span>
          <ChevronDown className={styles.chevron} aria-hidden="true" />
        </summary>
        <div className={styles.categoryList}>
          <Button
            variant="plain"
            type="button"
            className={styles.button}
            aria-expanded={categoryEditor === "new"}
            disabled={Boolean(busy)}
            onClick={event => toggleCategoryEditor("new", event.currentTarget)}
          >
            <Plus aria-hidden="true" /> Nova categoria
          </Button>
          {categoryEditor === "new" && categoryForm()}
          {detail.giftCategories.map((category, index) => (
            <div key={category.id} className={styles.categoryItem}>
              <div className={styles.row}>
                <div className={styles.itemIdentity}>
                  <span className={styles.emoji} aria-hidden="true">
                    {category.emoji}
                  </span>
                  <div>
                    <p className={styles.itemName}>{category.name}</p>
                    <p className={styles.detail}>
                      {category._count.gifts} {category._count.gifts === 1 ? "presente" : "presentes"}
                    </p>
                  </div>
                </div>
                <div className={styles.actions}>
                  <ReorderButtons
                    name={category.name}
                    first={index === 0}
                    last={index === detail.giftCategories.length - 1}
                    disabled={Boolean(busy)}
                    onMove={delta => moveCategory(index, delta)}
                  />
                  <Button
                    variant="plain"
                    type="button"
                    className={styles.button}
                    aria-expanded={categoryEditor === category.id}
                    aria-label={`Editar categoria ${category.name}`}
                    disabled={Boolean(busy)}
                    onClick={event => toggleCategoryEditor(category.id, event.currentTarget)}
                  >
                    <Pencil aria-hidden="true" /> Editar
                  </Button>
                  <ConfirmAction
                    action="Excluir"
                    title={`a categoria ${category.name}`}
                    description="Os presentes da categoria serão mantidos e movidos para “Sem categoria”."
                    disabled={Boolean(busy)}
                    onConfirm={() => void deleteCategory(category)}
                  />
                </div>
              </div>
              {categoryEditor === category.id && categoryForm(category)}
            </div>
          ))}
        </div>
      </details>

      <div className={styles.filters}>
        <label className={styles.field}>
          Buscar presente
          <span className={styles.search}>
            <Search aria-hidden="true" />
            <input ref={searchInput} type="search" value={query} onChange={event => setQuery(event.target.value)} placeholder="Nome ou descrição" />
          </span>
        </label>
        <label className={styles.field}>
          Categoria
          <select value={categoryFilter} onChange={event => setCategoryFilter(event.target.value)}>
            <option value="ALL">Todas as categorias</option>
            <option value="UNCATEGORIZED">Sem categoria</option>
            <CategoryOptions categories={detail.giftCategories} />
          </select>
        </label>
        <label className={styles.field}>
          Situação
          <select value={statusFilter} onChange={event => setStatusFilter(event.target.value)}>
            <option value="ALL">Todas as situações</option>
            <option value="AVAILABLE">Disponíveis</option>
            <option value="RESERVED">Escolhidos</option>
            <option value="HIDDEN">Ocultos</option>
          </select>
        </label>
        {hasFilters && (
          <Button variant="plain" type="button" className={styles.button} onClick={clearFilters}>
            Limpar filtros
          </Button>
        )}
      </div>

      <p className={styles.status} role="status">
        {busy ? "Atualizando lista…" : notice}
        {hasFilters && (
          <span>
            {filteredCount} {filteredCount === 1 ? "resultado" : "resultados"}
          </span>
        )}
      </p>

      {groups.map(group => (
        <section key={group.id ?? "uncategorized"} className={styles.group}>
          <h3>
            {group.emoji && <span aria-hidden="true">{group.emoji}</span>} {group.name}
          </h3>
          <ul className={styles.gifts}>
            {group.gifts.map((gift, index) => (
              <li key={gift.id}>
                <div className={styles.row}>
                  <div className={styles.itemIdentity}>
                    <span className={styles.emoji} aria-hidden="true">
                      {gift.emoji}
                    </span>
                    <div>
                      <div className={styles.itemTitle}>
                        <p className={styles.itemName}>{gift.title}</p>
                        {gift.reservedCount > 0 && <span className={styles.chosen}>Escolhido</span>}
                        {!gift.active && <span className={styles.hiddenBadge}>Oculto</span>}
                      </div>
                      <p className={styles.detail}>
                        {gift.quantity === null
                          ? `Ilimitado · ${gift.reservedCount} ${gift.reservedCount === 1 ? "escolha" : "escolhas"}`
                          : `${gift.reservedCount} de ${gift.quantity} · ${gift.availableCount ?? 0} ${gift.availableCount === 1 ? "disponível" : "disponíveis"}`}
                      </p>
                      {gift.description && <p className={styles.description}>{gift.description}</p>}
                    </div>
                  </div>
                  <div className={styles.actions}>
                    {!hasFilters && (
                      <ReorderButtons
                        name={gift.title}
                        first={index === 0}
                        last={index === group.gifts.length - 1}
                        disabled={Boolean(busy)}
                        onMove={delta => moveGift(gift, delta)}
                      />
                    )}
                    <Button
                      variant="plain"
                      type="button"
                      className={styles.button}
                      aria-expanded={giftEditor === gift.id}
                      aria-label={`Editar ${gift.title}`}
                      disabled={Boolean(busy)}
                      onClick={event => (giftEditor === gift.id ? closeGiftEditor() : openGiftEditor(gift.id, event.currentTarget))}
                    >
                      <Pencil aria-hidden="true" /> Editar
                    </Button>
                    <Button
                      variant="plain"
                      type="button"
                      className={styles.button}
                      aria-label={`${gift.active ? "Ocultar" : "Exibir"} ${gift.title}`}
                      disabled={Boolean(busy)}
                      onClick={() =>
                        void run(gift.id, `${giftUrl}/${gift.id}`, "PATCH", gift.active ? "Presente ocultado." : "Presente exibido.", { active: !gift.active })
                      }
                    >
                      {gift.active ? <EyeOff aria-hidden="true" /> : <Eye aria-hidden="true" />}
                      {gift.active ? "Ocultar" : "Exibir"}
                    </Button>
                    {gift.reservedCount > 0 ? (
                      <ConfirmAction
                        action="Liberar"
                        title={gift.title}
                        description="Todas as escolhas deste presente serão liberadas."
                        disabled={Boolean(busy)}
                        onConfirm={() => void run(gift.id, `${giftUrl}/${gift.id}`, "PATCH", "Escolhas liberadas.", { clearReservation: true })}
                      />
                    ) : (
                      <ConfirmAction
                        action="Excluir"
                        title={gift.title}
                        description="O presente será removido da lista."
                        disabled={Boolean(busy)}
                        onConfirm={() => void run(gift.id, `${giftUrl}/${gift.id}`, "DELETE", "Presente excluído.")}
                      />
                    )}
                  </div>
                </div>
                {giftEditor === gift.id && (
                  <GiftForm
                    key={gift.id}
                    detail={detail}
                    gift={gift}
                    busy={Boolean(busy)}
                    saving={busy === gift.id}
                    onCancel={closeGiftEditor}
                    onSubmit={values => void saveGift(values, gift)}
                  />
                )}
              </li>
            ))}
          </ul>
        </section>
      ))}
      {!groups.length && (
        <div className={styles.empty}>
          {hasFilters ? <Search aria-hidden="true" /> : <Gift aria-hidden="true" />}
          <p>{hasFilters ? "Nenhum presente corresponde aos filtros." : "A lista ainda não tem presentes."}</p>
        </div>
      )}
    </section>
  );
}
