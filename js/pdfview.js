// PDF viewer built on pdf.js (bundled locally so it works offline).
// Built for big lecture files on iPhone:
// - pages are only fetched when they come near the screen
// - one page is drawn at a time, nearest to where you are first
// - pages far away are released, and the base drawing of each page is size-capped
// - when zoomed in, the part of the page on screen is redrawn at full screen
//   sharpness ("detail" layer), so text stays crisp at any zoom
// - pinch and double-tap zoom are handled here instead of by Safari, because
//   Safari's own zoom only enlarges the picture and makes it blurry
// - drawing pauses while a menu is open so the menu stays smooth

let lib;
async function pdfjs() {
  if (!lib) {
    lib = await import('../vendor/pdfjs/pdf.min.mjs');
    lib.GlobalWorkerOptions.workerSrc = new URL('../vendor/pdfjs/pdf.worker.min.mjs', import.meta.url).href;
  }
  return lib;
}

const BASE_MAX_PIXELS = 5_000_000; // per page
const DETAIL_MAX_PIXELS = 9_000_000; // on-screen sharp region
const MIN_ZOOM = 1;
const MAX_ZOOM = 5;
const clampZoom = (z) => Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, z));
const screenDpr = () => Math.min(window.devicePixelRatio || 1, 3);

export async function mountPdf(container, arrayBuffer, { onPage } = {}) {
  const { getDocument } = await pdfjs();
  // Copy: pdf.js transfers the buffer to its worker.
  const doc = await getDocument({ data: new Uint8Array(arrayBuffer.slice(0)), isEvalSupported: false }).promise;
  const total = doc.numPages;
  const first = await doc.getPage(1);
  const vp1 = first.getViewport({ scale: 1 });
  const scroller = container.parentElement; // scrolls sideways when zoomed

  let zoom = 1;
  let paused = false;
  let destroyed = false;
  let pinching = false;
  let current = 1;

  container.innerHTML = '';
  container.classList.add('pdf-pages');
  container.style.setProperty('--pdf-zoom', zoom);
  const pages = [];
  const frag = document.createDocumentFragment();
  for (let i = 1; i <= total; i++) {
    const holder = document.createElement('div');
    holder.className = 'pdf-page';
    holder.dataset.n = i;
    holder.style.aspectRatio = `${vp1.width} / ${vp1.height}`;
    holder.innerHTML = `<span class="pdf-num">${i}</span>`;
    frag.append(holder);
    pages.push({ n: i, page: i === 1 ? first : null, holder, canvas: null, stale: false, task: null, want: false, detail: null, detailTask: null });
  }
  container.append(frag);

  // ----- base drawing queue -----
  const queue = new Set();
  let busy = false;

  function next() {
    let best = null;
    for (const p of queue) if (!best || Math.abs(p.n - current) < Math.abs(best.n - current)) best = p;
    return best;
  }

  async function pump() {
    if (busy || paused || destroyed || pinching) return;
    const p = next();
    if (!p) return;
    queue.delete(p);
    busy = true;
    try { await draw(p); } catch { /* cancelled or failed page */ }
    busy = false;
    pump();
  }

  async function draw(p) {
    if (!p.want || (p.canvas && !p.stale)) return;
    p.page ||= await doc.getPage(p.n);
    if (destroyed || !p.want) return;
    const vp = p.page.getViewport({ scale: 1 });
    if (Math.abs(vp.width / vp.height - vp1.width / vp1.height) > 0.01) {
      p.holder.style.aspectRatio = `${vp.width} / ${vp.height}`;
    }
    const cssW = p.holder.clientWidth || container.clientWidth;
    let scale = (cssW / vp.width) * screenDpr();
    if (vp.width * vp.height * scale * scale > BASE_MAX_PIXELS) scale = Math.sqrt(BASE_MAX_PIXELS / (vp.width * vp.height));
    const viewport = p.page.getViewport({ scale });
    const canvas = document.createElement('canvas');
    canvas.className = 'pdf-base';
    canvas.width = Math.floor(viewport.width);
    canvas.height = Math.floor(viewport.height);
    p.task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport });
    try {
      await p.task.promise;
    } finally {
      p.task = null;
    }
    if (p.want && !destroyed) {
      // Swap in the new drawing only once it's ready, so zooming never flashes blank.
      if (p.canvas) { p.canvas.width = 0; p.canvas.remove(); }
      p.canvas = canvas;
      p.stale = false;
      p.holder.prepend(canvas);
      scheduleDetail();
    } else {
      canvas.width = 0; canvas.height = 0;
    }
  }

  function clearDetail(p) {
    if (p.detailTask) { p.detailTask.cancel(); p.detailTask = null; }
    if (p.detail) { p.detail.width = 0; p.detail.height = 0; p.detail.remove(); p.detail = null; }
  }

  function release(p) {
    if (p.task) { p.task.cancel(); p.task = null; }
    if (p.canvas) { p.canvas.width = 0; p.canvas.height = 0; p.canvas.remove(); p.canvas = null; }
    clearDetail(p);
    p.stale = false;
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
  }, { rootMargin: '600px 0px' });
  pages.forEach((p) => io.observe(p.holder));

  // ----- sharp on-screen detail layer -----
  let detailTimer;
  let detailGen = 0;
  function scheduleDetail(delay = 160) {
    clearTimeout(detailTimer);
    detailTimer = setTimeout(updateDetail, delay);
  }

  async function updateDetail() {
    if (destroyed || paused || pinching) return;
    const gen = ++detailGen;
    const vw = window.innerWidth, vh = window.innerHeight, dpr = screenDpr();
    const visible = [];
    for (const p of pages) {
      if (!p.want) { if (p.detail || p.detailTask) clearDetail(p); continue; }
      const r = p.holder.getBoundingClientRect();
      if (r.bottom > 0 && r.top < vh && r.right > 0 && r.left < vw) visible.push([p, r]);
      else clearDetail(p);
    }
    for (const [p, r] of visible) {
      if (gen !== detailGen) return;
      if (!p.page || !p.canvas || p.stale) continue; // wait for the base drawing first
      // Base drawing already sharp enough at this zoom? Then no detail layer needed.
      if (p.canvas.width / r.width >= dpr * 0.9) { clearDetail(p); continue; }
      const x0 = Math.max(0, -r.left), y0 = Math.max(0, -r.top);
      const x1 = Math.min(r.width, vw - r.left), y1 = Math.min(r.height, vh - r.top);
      const w = x1 - x0, h = y1 - y0;
      if (w <= 1 || h <= 1) continue;
      let d = dpr;
      if (w * h * d * d > DETAIL_MAX_PIXELS) d = Math.sqrt(DETAIL_MAX_PIXELS / (w * h));
      const vp = p.page.getViewport({ scale: 1 });
      const cssScale = r.width / vp.width;
      const viewport = p.page.getViewport({ scale: cssScale * d, offsetX: -x0 * d, offsetY: -y0 * d });
      const canvas = document.createElement('canvas');
      canvas.className = 'pdf-detail';
      canvas.width = Math.ceil(w * d);
      canvas.height = Math.ceil(h * d);
      // Position as a fraction of the page so it stays aligned until the next redraw.
      Object.assign(canvas.style, {
        left: `${(x0 / r.width) * 100}%`, top: `${(y0 / r.height) * 100}%`,
        width: `${(w / r.width) * 100}%`, height: `${(h / r.height) * 100}%`,
      });
      if (p.detailTask) p.detailTask.cancel();
      const task = p.page.render({ canvasContext: canvas.getContext('2d'), viewport });
      p.detailTask = task;
      try {
        await task.promise;
      } catch {
        canvas.width = 0;
        continue;
      } finally {
        if (p.detailTask === task) p.detailTask = null;
      }
      if (destroyed || !p.want || gen !== detailGen) { canvas.width = 0; continue; }
      if (p.detail) { p.detail.width = 0; p.detail.remove(); }
      p.detail = canvas;
      p.holder.append(canvas);
    }
  }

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
    scheduleDetail();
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
  scroller.addEventListener('scroll', onScroll, { passive: true });

  // Pause drawing while a menu (sheet) is open.
  const onSheet = (e) => { paused = e.detail; if (!paused) { pump(); scheduleDetail(); } };
  document.addEventListener('sheet', onSheet);

  // ----- zoom -----
  function applyZoom(z) {
    z = clampZoom(z);
    if (Math.abs(z - zoom) < 0.001) return zoom;
    zoom = z;
    container.style.setProperty('--pdf-zoom', zoom);
    for (const p of pages) {
      clearDetail(p);
      if (p.canvas) p.stale = true;
      if (p.want) queue.add(p);
    }
    pump();
    scheduleDetail(250);
    return zoom;
  }

  // Zoom so the content point under (fx, fy) on screen ends up under (tx, ty).
  function zoomAt(z, fx, fy, tx = fx, ty = fy) {
    const r0 = container.getBoundingClientRect();
    const u = (fx - r0.left) / zoom, v = (fy - r0.top) / zoom;
    const nz = applyZoom(z);
    const r1 = container.getBoundingClientRect();
    scroller.scrollLeft += r1.left + u * nz - tx;
    window.scrollBy(0, r1.top + v * nz - ty);
    onScroll();
    return nz;
  }

  // ----- pinch and double-tap -----
  let pinch = null;
  let tap = null;
  let lastTap = null;
  const dist = (a, b) => Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
  const midpoint = (a, b) => ({ x: (a.clientX + b.clientX) / 2, y: (a.clientY + b.clientY) / 2 });

  function onTouchStart(e) {
    if (e.touches.length === 2) {
      e.preventDefault();
      const [a, b] = e.touches;
      const c = midpoint(a, b);
      const r = container.getBoundingClientRect();
      pinch = { d0: dist(a, b) || 1, c0: c, c, s: 1 };
      pinching = true;
      tap = null;
      container.style.transformOrigin = `${c.x - r.left}px ${c.y - r.top}px`;
      container.style.willChange = 'transform';
    } else if (e.touches.length === 1) {
      const t = e.touches[0];
      tap = { x: t.clientX, y: t.clientY, time: Date.now() };
    }
  }

  function onTouchMove(e) {
    if (pinch && e.touches.length >= 2) {
      e.preventDefault();
      const [a, b] = e.touches;
      pinch.s = clampZoom((zoom * dist(a, b)) / pinch.d0) / zoom;
      pinch.c = midpoint(a, b);
      container.style.transform = `translate(${pinch.c.x - pinch.c0.x}px, ${pinch.c.y - pinch.c0.y}px) scale(${pinch.s})`;
    } else if (tap && e.touches.length === 1) {
      const t = e.touches[0];
      if (Math.hypot(t.clientX - tap.x, t.clientY - tap.y) > 10) tap = null;
    }
  }

  function onTouchEnd(e) {
    if (pinch) {
      if (e.touches.length >= 2) return;
      const { c0, c, s } = pinch;
      pinch = null;
      // Measure while the finger-transform is still applied, then remove it and apply the real zoom.
      container.style.transform = '';
      container.style.transformOrigin = '';
      container.style.willChange = '';
      pinching = false;
      zoomAt(zoom * s, c0.x, c0.y, c.x, c.y);
      tap = null;
      return;
    }
    if (tap && e.touches.length === 0 && Date.now() - tap.time < 300) {
      const now = Date.now();
      if (lastTap && now - lastTap.time < 320 && Math.hypot(tap.x - lastTap.x, tap.y - lastTap.y) < 40) {
        e.preventDefault();
        zoomAt(zoom > 1.05 ? 1 : 2.5, tap.x, tap.y);
        lastTap = null;
      } else {
        lastTap = { x: tap.x, y: tap.y, time: now };
      }
    }
    tap = null;
  }

  // Stop Safari's own page zoom while the viewer is open.
  const blockGesture = (e) => e.preventDefault();
  scroller.addEventListener('touchstart', onTouchStart, { passive: false });
  scroller.addEventListener('touchmove', onTouchMove, { passive: false });
  scroller.addEventListener('touchend', onTouchEnd, { passive: false });
  scroller.addEventListener('touchcancel', onTouchEnd, { passive: false });
  document.addEventListener('gesturestart', blockGesture, { passive: false });
  document.addEventListener('gesturechange', blockGesture, { passive: false });

  function goTo(n) {
    n = Math.max(1, Math.min(total, Math.round(n)));
    const top = pages[n - 1].holder.getBoundingClientRect().top + window.scrollY - topOffset();
    window.scrollTo({ top, behavior: 'auto' });
    current = n;
    onPage?.(n, total);
    scheduleDetail();
  }

  return {
    pages: total,
    get current() { return current; },
    get zoom() { return zoom; },
    goTo,
    // Menu zoom buttons: zoom around the middle of the screen.
    setZoom(z) {
      return zoomAt(z, window.innerWidth / 2, window.innerHeight / 2);
    },
    destroy() {
      destroyed = true;
      clearTimeout(detailTimer);
      window.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('scroll', onScroll);
      scroller.removeEventListener('touchstart', onTouchStart);
      scroller.removeEventListener('touchmove', onTouchMove);
      scroller.removeEventListener('touchend', onTouchEnd);
      scroller.removeEventListener('touchcancel', onTouchEnd);
      document.removeEventListener('gesturestart', blockGesture);
      document.removeEventListener('gesturechange', blockGesture);
      document.removeEventListener('sheet', onSheet);
      io.disconnect();
      pages.forEach(release);
      doc.destroy();
    },
  };
}
