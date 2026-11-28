// PDF viewer built on pdf.js (bundled locally so it works offline).
// Built for big lecture files on iPhone:
// - pages are only fetched when they come near the screen
// - one page is drawn at a time, nearest to where you are first
// - pages far away are released, and resolution is capped, to keep memory low
// - drawing pauses while a menu is open so the menu stays smooth

let lib;
async function pdfjs() {
  if (!lib) {
    lib = await import('../vendor/pdfjs/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  }
  return lib;
}

const MAX_PIXELS = 4_000_000; // per page canvas
const MAX_DPR = 2;

export async function mountPdf(container, arrayBuffer, { onPage } = {}) {
  const { getDocument } = await pdfjs();
  // Copy: pdf.js transfers the buffer to its worker.
  const doc = await getDocument({ data: new Uint8Array(arrayBuffer.slice(0)), isEvalSupported: false }).promise;
  const total = doc.numPages;
  const first = await doc.getPage(1);
  const vp1 = first.getViewport({ scale: 1 });

  let zoom = 1;
  let paused = false;
  let destroyed = false;
  let current = 1;

  container.innerHTML = '';
  container.classList.add('pdf-pages');
  const pages = [];
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= total; i++) {
    const holder = document.createElement('div');
    holder.className = 'pdf-page';
    holder.dataset.n = i;
    holder.style.aspectRatio = `${vp1.width} / ${vp1.height}`;
    holder.innerHTML = `<span class="pdf-num">${i}</span>`;
    frag.append(holder);
    pages.push({ n: i, page: i === 1 ? first : null, holder, canvas: null, task: null, want: false });
  }
  container.append(frag);

  // ----- drawing queue -----
  const queue = new Set();
  let busy = false;

  function next() {
    let best = null;
    for (const p of queue) if (!best || Math.abs(p.n - current) < Math.abs(best.n - current)) best = p;
    return best;
  }

  async function pump() {
    if (busy || paused || destroyed) return;
    const p = next();
    if (!p) return;
    queue.delete(p);
    busy = true;
    try { await draw(p); } catch { /* cancelled or failed page */ }
    busy = false;
    pump();
  }

  async function draw(p) {
    if (!p.want || p.canvas) return;
    p.page ||= await doc.getPage(p.n);
    if (destroyed || !p.want) return;
    const vp = p.page.getViewport({ scale: 1 });
    if (Math.abs(vp.width / vp.height - vp1.width / vp1.height) > 0.01) {
      p.holder.style.aspectRatio = `${vp.width} / ${vp.height}`;
    }
    const cssW = p.holder.clientWidth || container.clientWidth;
    let scale = (cssW / vp.width) * Math.min(window.devicePixelRatio || 1, MAX_DPR);
    if (vp.width * vp.height * scale * scale > MAX_PIXELS) scale = Math.sqrt(MAX_PIXELS / (vp.width * vp.height));
    const viewport = p.page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    p.task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport });
    try {
      await p.task.promise;
    } finally {
      p.task = null;
    }
    if (p.want && !destroyed) {
      p.canvas = canvas;
      p.holder.append(canvas);
    } else {
      canvas.width = 0; canvas.height = 0;
    }
  }

  function release(p) {
    if (p.task) { p.task.cancel(); p.task = null; }
    if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; p.canvas.remove(); p.canvas = null; }
    // Let pdf.js free the page's parsed data too.
    if (p.page && p.n !== 1) { p.page.cleanup(); p.page = null; }
  }

  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      const p = pages[e.target.dataset.n - 1];
      if (e.isIntersecting) { p.want = true; queue.add(p); }
      else { p.want = false; queue.delete(p); release(p); }
    }
    pump();
  }, { rootMargin: '700px 0px' });
  pages.forEach((p) => io.observe(p.holder));

  // ----- current page tracking -----
  function topOffset() {
    return (document.getElementById('topbar')?.getBoundingClientRect().bottom || 0) + 8;
  }
  function findCurrent() {
    const mid = window.innerHeight / 2;
    let lo = 0, hi = pages.length - 1;
    while (lo < hi) {
      const m = (lo + hi + 1) >> 1;
      if (pages[m].holder.getBoundingClientRect().top <= mid) lo = m; else hi = m - 1;
    }
    return lo + 1;
  }
  let ticking = false;
  const onScroll = () => {
    if (ticking) return;
    ticking = true;
    requestAnimationFrame(() => {
      ticking = false;
      if (destroyed) return;
      current = findCurrent();
      onPage?.(current, total);
    });
  };
  window.addEventListener('scroll', onScroll, { passive: true });

  // Pause drawing while a menu (sheet) is open.
  const onSheet = (e) => { paused = e.detail; if (!paused) pump(); };
  document.addEventListener('sheet', onSheet);

  function goTo(n) {
    n = Math.max(1, Math.min(total, Math.round(n)));
    const top = pages[n - 1].holder.getBoundingClientRect().top + window.scrollY - topOffset();
    window.scrollTo({ top, behavior: 'auto' });
    current = n;
    onPage?.(n, total);
  }

  return {
    pages: total,
    get current() { return current; },
    get zoom() { return zoom; },
    goTo,
    setZoom(z) {
      const keep = current;
      zoom = Math.max(1, Math.min(3, Math.round(z * 4) / 4));
      container.style.setProperty('--pdf-zoom', zoom);
      pages.forEach((p) => { p.want = false; release(p); });
      queue.clear();
      // Re-observe so visible pages redraw at the new size, and stay on the same page.
      pages.forEach((p) => { io.unobserve(p.holder); io.observe(p.holder); });
      goTo(keep);
      return zoom;
    },
    destroy() {
      destroyed = true;
      window.removeEventListener('scroll', onScroll);
      document.removeEventListener('sheet', onSheet);
      io.disconnect();
      pages.forEach(release);
      doc.destroy();
    },
  };
}
