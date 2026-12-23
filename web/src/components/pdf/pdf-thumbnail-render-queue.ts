const MAX_ACTIVE_THUMBNAILS = 2;
const waiting = new Set<() => Promise<void>>();
let active = 0;

function nextThumbnail() {
  while (active < MAX_ACTIVE_THUMBNAILS) {
    const render = waiting.values().next().value;
    if (!render) return;
    waiting.delete(render);
    active++;
    const complete = () => {
      active--;
      nextThumbnail();
    };
    void render().then(complete, complete);
  }
}

export function queuePdfThumbnail(render: () => Promise<void>) {
  waiting.add(render);
  nextThumbnail();
  return () => {
    waiting.delete(render);
  };
}
