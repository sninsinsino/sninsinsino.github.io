(() => {
  "use strict";
  if (globalThis.__obamifyLoaded) return;
  globalThis.__obamifyLoaded = true;

  const { geneticAssign, Morph } = globalThis.OBAMIFY_CORE;
  const PROXIMITY = 13; // obamify default proximity_importance
  const MIN_SIZE = 40; // skip icons / tracking pixels (rendered px)
  const RENDER_SCALE = 4; // output pixels per grid cell

  let settings = { enabled: true, quality: 64, speed: 2 };
  const state = new WeakMap(); // img -> { status, src, orig, morph, ... }
  const tracked = new Set();
  const resultCache = new Map(); // url|n -> { srcRGB, assignments }
  const queue = [];
  let busy = false;
  const animating = new Set();

  const decode = (b64) => Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const targets = {};
  const getTarget = (n) =>
    targets[n] ||
    (targets[n] = { rgb: decode(OBAMA_TARGETS[n].rgb), weights: decode(OBAMA_TARGETS[n].weights) });

  // ---------- assignment computation (worker if CSP allows, else time-sliced) ----------
  let worker = null, workerBroken = false, jobId = 0;
  const pending = new Map();
  function getWorker() {
    if (worker || workerBroken) return worker;
    try {
      const code =
        `const geneticAssign = ${geneticAssign.toString()};\n` +
        `onmessage = (e) => { const d = e.data; const it = geneticAssign(d.src, d.tgt, d.w, d.n, d.p);` +
        ` let r; while (!(r = it.next()).done); postMessage({ id: d.id, a: r.value }, [r.value.buffer]); };`;
      const url = URL.createObjectURL(new Blob([code], { type: "text/javascript" }));
      worker = new Worker(url);
      worker.onmessage = (e) => {
        const p = pending.get(e.data.id);
        if (p) { pending.delete(e.data.id); p.resolve(e.data.a); }
      };
      worker.onerror = (e) => {
        e.preventDefault?.();
        workerBroken = true; worker = null;
        // re-run anything that was waiting on the dead worker
        for (const p of pending.values()) p.fallback();
        pending.clear();
      };
    } catch (_) {
      workerBroken = true; worker = null;
    }
    return worker;
  }

  function runSliced(src, tgt, w, n) {
    return new Promise((resolve) => {
      const it = geneticAssign(src, tgt, w, n, PROXIMITY);
      const tick = () => {
        const t0 = performance.now();
        let r;
        while (!(r = it.next()).done) if (performance.now() - t0 > 12) return void setTimeout(tick, 0);
        resolve(r.value);
      };
      tick();
    });
  }

  function computeAssignments(src, n) {
    const { rgb: tgt, weights: w } = getTarget(n);
    const wk = getWorker();
    if (!wk) return runSliced(src, tgt, w, n);
    return new Promise((resolve) => {
      const id = ++jobId;
      pending.set(id, { resolve, fallback: () => runSliced(src, tgt, w, n).then(resolve) });
      wk.postMessage({ id, src, tgt, w, n, p: PROXIMITY });
    });
  }

  // ---------- pixel extraction ----------
  function cropRect(w, h) {
    const side = Math.min(w, h);
    return [(w - side) / 2, (h - side) / 2, side, side];
  }

  function toRGB(rgba) {
    const out = new Uint8Array((rgba.length / 4) * 3);
    for (let i = 0, j = 0; i < rgba.length; i += 4, j += 3) {
      out[j] = rgba[i]; out[j + 1] = rgba[i + 1]; out[j + 2] = rgba[i + 2];
    }
    return out;
  }

  async function getPixels(img, n) {
    const c = document.createElement("canvas");
    c.width = c.height = n;
    const ctx = c.getContext("2d", { willReadFrequently: true });
    ctx.fillStyle = "#fff";
    ctx.fillRect(0, 0, n, n);
    ctx.imageSmoothingQuality = "high";
    try {
      ctx.drawImage(img, ...cropRect(img.naturalWidth, img.naturalHeight), 0, 0, n, n);
      return toRGB(ctx.getImageData(0, 0, n, n).data); // throws if tainted
    } catch (_) {
      // Cross-origin without CORS: let the service worker fetch it (host permission bypasses CORS).
      const res = await chrome.runtime.sendMessage({ type: "obamify-fetch", url: img.currentSrc || img.src, n });
      if (!res || !res.ok) throw new Error(res?.error || "fetch failed");
      return toRGB(Uint8Array.from(atob(res.rgba), (ch) => ch.charCodeAt(0)));
    }
  }

  // ---------- applying frames to the <img> ----------
  // Swapping img.src keeps the page's own layout, clipping and stacking intact.
  function hijack(img, st) {
    if (st.orig) return;
    const pic = img.parentElement?.tagName === "PICTURE" ? img.parentElement : null;
    st.orig = {
      src: img.getAttribute("src"),
      srcset: img.getAttribute("srcset"),
      sizes: img.getAttribute("sizes"),
      objectFit: img.style.objectFit,
      sources: pic ? [...pic.querySelectorAll("source")].map((s) => [s, s.getAttribute("srcset")]) : [],
    };
    // Keep the original aspect ratio so the square result doesn't reflow the page.
    const r = img.getBoundingClientRect();
    st.orig.aspectRatio = img.style.aspectRatio;
    img.style.aspectRatio = `${r.width} / ${r.height}`;
    img.removeAttribute("srcset");
    img.removeAttribute("sizes");
    for (const [s] of st.orig.sources) s.removeAttribute("srcset");
    img.style.objectFit = "cover";
  }

  // Pages whose CSP img-src forbids data: URLs get the canvas itself swapped in instead.
  let canvasMode = false;
  document.addEventListener("securitypolicyviolation", (e) => {
    if (canvasMode || e.effectiveDirective !== "img-src" || !/^data/.test(e.blockedURI)) return;
    canvasMode = true;
    for (const ref of tracked) {
      const st = ref.deref() && state.get(ref.deref());
      if (st && st.orig && (st.status === "animating" || st.status === "done")) present(st, true);
    }
  });

  function mountCanvas(st) {
    const img = st.img, c = st.canvas;
    if (c.isConnected) return;
    const cs = getComputedStyle(img), r = img.getBoundingClientRect();
    c.className = img.className;
    c.style.cssText =
      `width:${r.width}px;height:${r.height}px;object-fit:cover;display:${cs.display === "inline" ? "inline-block" : cs.display};` +
      `vertical-align:${cs.verticalAlign};border-radius:${cs.borderRadius};margin:${cs.margin};`;
    st.orig.display = img.style.display;
    img.after(c);
    img.style.display = "none";
  }

  function present(st, final) {
    if (canvasMode) return mountCanvas(st);
    const url = st.canvas.toDataURL(final ? "image/png" : "image/jpeg", 0.92);
    st.ownSrc = url;
    st.img.src = url;
  }

  function restore(img) {
    const st = state.get(img);
    if (!st || !st.orig) return;
    animating.delete(st);
    const o = st.orig;
    st.ownSrc = null;
    if (st.canvas?.isConnected) { st.canvas.remove(); img.style.display = o.display; }
    const set = (a, v) => (v == null ? img.removeAttribute(a) : img.setAttribute(a, v));
    set("srcset", o.srcset); set("sizes", o.sizes); set("src", o.src);
    for (const [s, v] of o.sources) if (v != null) s.setAttribute("srcset", v);
    img.style.objectFit = o.objectFit;
    img.style.aspectRatio = o.aspectRatio;
    st.orig = null;
    st.status = "idle";
  }

  // ---------- animation loop ----------
  let rafOn = false, frameNo = 0;
  function startAnim(img, st) {
    st.morph.reset();
    if (!st.canvas) {
      st.canvas = document.createElement("canvas");
      st.canvas.width = st.canvas.height = st.morph.n * RENDER_SCALE;
      st.ctx = st.canvas.getContext("2d");
    }
    st.img = img;
    st.status = "animating";
    hijack(img, st);
    st.morph.render(st.ctx, RENDER_SCALE);
    present(st, false);
    animating.add(st);
    if (!rafOn) { rafOn = true; requestAnimationFrame(loop); }
  }

  function loop() {
    frameNo++;
    for (const st of animating) {
      let done = false;
      for (let s = 0; s < settings.speed && !done; s++) done = st.morph.step();
      if (done || st.morph.frames > 2400) {
        snapFinal(st);
        animating.delete(st);
        continue;
      }
      // Encode every other frame: data-URL swaps are the expensive part.
      if (frameNo % 2 === 0) {
        st.morph.render(st.ctx, RENDER_SCALE);
        present(st, false);
      }
    }
    if (animating.size) requestAnimationFrame(loop);
    else rafOn = false;
  }

  function snapFinal(st) {
    const m = st.morph;
    m.x.set(m.dstx); m.y.set(m.dsty);
    m.render(st.ctx, RENDER_SCALE);
    present(st, true);
    st.status = "done";
  }

  // ---------- discovery / queue ----------
  const io = new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        // Size is checked here (not at discovery) so carousels / late layout still get picked up.
        if (!e.isIntersecting || !eligible(e.target)) continue;
        io.unobserve(e.target);
        enqueue(e.target);
      }
    },
    { rootMargin: "100px" }
  );

  function eligible(img) {
    if (!img.isConnected || !img.complete || !img.naturalWidth) return false;
    if (img.naturalWidth < 16 || img.naturalHeight < 16) return false;
    const r = img.getBoundingClientRect();
    if (r.width < MIN_SIZE || r.height < MIN_SIZE) return false;
    const src = img.currentSrc || img.src;
    return !!src && !src.startsWith("data:image/svg") && !/\.svg(\?|#|$)/i.test(src);
  }

  function consider(img) {
    if (!settings.enabled || !(img instanceof HTMLImageElement)) return;
    let st = state.get(img);
    if (!st) { st = { status: "idle" }; state.set(img, st); tracked.add(new WeakRef(img)); }
    if (st.status !== "idle") return;
    if (!img.complete || !img.naturalWidth) {
      img.addEventListener("load", () => consider(img), { once: true });
      return;
    }
    if (img.naturalWidth < 16 || img.naturalHeight < 16) return;
    st.status = "watching";
    io.observe(img);
  }

  function enqueue(img) {
    const st = state.get(img);
    if (!st || st.status !== "watching") return;
    st.status = "queued";
    queue.push(img);
    pump();
  }

  async function pump() {
    if (busy) return;
    busy = true;
    while (queue.length) {
      const img = queue.shift();
      const st = state.get(img);
      if (!settings.enabled || !st || st.status !== "queued" || !img.isConnected) {
        if (st && st.status === "queued") st.status = "idle";
        continue;
      }
      try {
        const n = settings.quality;
        const url = img.currentSrc || img.src;
        const key = url + "|" + n;
        let res = resultCache.get(key);
        if (!res) {
          const srcRGB = await getPixels(img, n);
          const assignments = await computeAssignments(srcRGB, n);
          res = { srcRGB, assignments };
          if (resultCache.size > 200) resultCache.clear();
          resultCache.set(key, res);
        }
        if (!settings.enabled || st.status !== "queued") continue;
        st.morph = new Morph(n, res.srcRGB, res.assignments);
        st.canvas = null;
        startAnim(img, st);
      } catch (err) {
        st.status = "failed";
        console.debug("[obamify] skipped image:", err);
      }
    }
    busy = false;
  }

  function scan(root) {
    if (root.tagName === "IMG") consider(root);
    root.querySelectorAll?.("img").forEach(consider);
  }

  const mo = new MutationObserver((muts) => {
    if (!settings.enabled) return;
    for (const m of muts) {
      if (m.type === "childList") {
        m.addedNodes.forEach((nd) => nd.nodeType === 1 && scan(nd));
      } else if (m.target.tagName === "IMG") {
        const img = m.target, st = state.get(img);
        // The page swapped the image (lazy loaders, carousels): start over on the new one.
        if (st && st.ownSrc && img.src !== st.ownSrc && m.attributeName === "src") {
          animating.delete(st);
          st.orig = null; st.ownSrc = null; st.status = "idle";
        }
        if (!st || st.status === "idle") consider(img);
      }
    }
  });

  function start() {
    scan(document);
    mo.observe(document.documentElement, { childList: true, subtree: true, attributes: true, attributeFilter: ["src", "srcset"] });
  }

  function stopAll() {
    mo.disconnect();
    queue.length = 0;
    for (const ref of tracked) {
      const img = ref.deref();
      if (!img) { tracked.delete(ref); continue; }
      io.unobserve(img);
      const st = state.get(img);
      if (st) { restore(img); st.status = "idle"; }
    }
  }

  function replayAll() {
    for (const ref of tracked) {
      const img = ref.deref();
      const st = img && state.get(img);
      if (st && st.morph && (st.status === "done" || st.status === "animating") && img.isConnected) startAnim(img, st);
    }
  }

  chrome.storage.sync.get(settings, (s) => {
    settings = { ...settings, ...s };
    if (settings.enabled) start();
  });

  chrome.storage.onChanged.addListener((ch, area) => {
    if (area !== "sync") return;
    const was = settings.enabled, oldQ = settings.quality;
    for (const k in ch) settings[k] = ch[k].newValue;
    if (was && !settings.enabled) stopAll();
    else if (!was && settings.enabled) start();
    else if (settings.enabled && oldQ !== settings.quality) { stopAll(); start(); }
  });

  chrome.runtime.onMessage.addListener((msg) => {
    if (msg?.type === "obamify-replay") replayAll();
  });
})();
