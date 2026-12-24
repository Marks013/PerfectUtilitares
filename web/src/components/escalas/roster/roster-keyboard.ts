import { useEffect, useRef, type KeyboardEvent } from "react";

const enabled = "button[data-roster-day]:enabled";

function anchor(root: HTMLElement, target: HTMLButtonElement) {
  const previous = root.querySelector<HTMLButtonElement>('button[data-roster-day][tabindex="0"]');
  if (previous && previous !== target) previous.tabIndex = -1;
  target.tabIndex = 0;
}

export function useRosterKeyboard() {
  const ref = useRef<HTMLElement>(null);

  // Re-establish one entry when paging, filtering or a bulk action disables cells.
  useEffect(() => {
    const root = ref.current;
    if (!root || root.querySelector(`${enabled}[tabindex="0"]`)) return;
    const first = root.querySelector<HTMLButtonElement>(enabled);
    if (first) anchor(root, first);
  });

  function focusCalendar() {
    const root = ref.current;
    if (!root) return;
    const day = root.querySelector<HTMLButtonElement>(`${enabled}[tabindex="0"]`) ?? root.querySelector<HTMLButtonElement>(enabled);
    (day ?? root).focus();
  }

  function move(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.altKey || event.metaKey || event.shiftKey || event.ctrlKey) return;
    const root = ref.current;
    const from = event.currentTarget;
    const cell = from.closest("td");
    const row = cell?.parentElement;
    if (!root || !cell || !(row instanceof HTMLTableRowElement)) return;
    const { key } = event;
    let next: HTMLButtonElement | null = null;
    if (key === "ArrowUp" || key === "ArrowDown") {
      const rows = row.closest("table")?.rows;
      if (!rows) return;
      const delta = key === "ArrowDown" ? 1 : -1;
      for (let i = row.rowIndex + delta; !next && i >= 0 && i < rows.length; i += delta)
        next = rows[i].cells[cell.cellIndex]?.querySelector<HTMLButtonElement>(enabled) ?? null;
    } else if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) {
      const buttons = Array.from(row.querySelectorAll<HTMLButtonElement>(enabled));
      const offset = key === "ArrowRight" ? 1 : -1;
      const index = key === "Home" ? 0 : key === "End" ? buttons.length - 1 : buttons.indexOf(from) + offset;
      next = buttons[index] ?? null;
    } else return;
    event.preventDefault();
    if (next) {
      next.focus({ preventScroll: true });
      next.scrollIntoView({ block: "nearest", inline: "nearest" });
    }
  }

  function select(day: HTMLButtonElement) {
    if (ref.current) anchor(ref.current, day);
  }
  return { ref, focusCalendar, move, select };
}
