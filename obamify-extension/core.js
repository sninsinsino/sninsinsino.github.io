// JS port of the core of Spu7nix/obamify (MIT, see LICENSE-obamify):
//   - geneticAssign: src/app/calculate/mod.rs  process_genetic + heuristic
//   - Morph:         src/app/morph_sim.rs     (particle sim)
//   - Morph.render:  CPU stand-in for the JFA Voronoi shaders (src/shaders/*.wgsl)
(() => {
  "use strict";

  // Generator so it can run to completion in a Worker, or one generation per
  // tick on the main thread when the page's CSP forbids blob: workers.
  // src/tgt: Uint8Array RGB (n*n*3). weights: Uint8Array (n*n).
  // Returns Int32Array assignments: assignments[targetIdx] = sourceIdx.
  function* geneticAssign(src, tgt, weights, n, proximity) {
    const N = n * n;
    // Original tuned for sidelen 128; rescale squared distances so the
    // colour/proximity trade-off is the same at our lower resolution.
    const sScale = (128 / n) * (128 / n);
    const px = new Int32Array(N), py = new Int32Array(N);
    const pr = new Int32Array(N), pg = new Int32Array(N), pb = new Int32Array(N);
    const ph = new Float64Array(N);

    const heur = (sx, sy, r, g, b, tx, ty, ti) => {
      const dx = sx - tx, dy = sy - ty;
      const spatial = (dx * dx + dy * dy) * sScale * proximity;
      const dr = r - tgt[ti * 3], dg = g - tgt[ti * 3 + 1], db = b - tgt[ti * 3 + 2];
      return (dr * dr + dg * dg + db * db) * weights[ti] + spatial * spatial;
    };

    for (let i = 0; i < N; i++) {
      const x = i % n, y = (i / n) | 0;
      px[i] = x; py[i] = y;
      pr[i] = src[i * 3]; pg[i] = src[i * 3 + 1]; pb[i] = src[i * 3 + 2];
      ph[i] = heur(x, y, pr[i], pg[i], pb[i], x, y, i);
    }

    let seed = 12345;
    const rnd = () => {
      seed ^= seed << 13; seed ^= seed >>> 17; seed ^= seed << 5;
      return (seed >>> 0) / 4294967296;
    };

    const swapsPerGen = 128 * N;
    let maxDist = n;
    let tailGens = 0;
    for (;;) {
      let swaps = 0;
      const span = 2 * maxDist + 1;
      for (let k = 0; k < swapsPerGen; k++) {
        const a = (rnd() * N) | 0;
        const ax = a % n, ay = (a / n) | 0;
        let bx = ax + ((rnd() * span) | 0) - maxDist;
        let by = ay + ((rnd() * span) | 0) - maxDist;
        bx = bx < 0 ? 0 : bx >= n ? n - 1 : bx;
        by = by < 0 ? 0 : by >= n ? n - 1 : by;
        const b = by * n + bx;

        const aOnB = heur(px[a], py[a], pr[a], pg[a], pb[a], bx, by, b);
        const bOnA = heur(px[b], py[b], pr[b], pg[b], pb[b], ax, ay, a);
        if (ph[a] - bOnA + (ph[b] - aOnB) > 0) {
          let t;
          t = px[a]; px[a] = px[b]; px[b] = t;
          t = py[a]; py[a] = py[b]; py[b] = t;
          t = pr[a]; pr[a] = pr[b]; pr[b] = t;
          t = pg[a]; pg[a] = pg[b]; pg[b] = t;
          t = pb[a]; pb[a] = pb[b]; pb[b] = t;
          ph[a] = bOnA; ph[b] = aOnB;
          swaps++;
        }
      }
      if (maxDist < 4) tailGens++;
      // Original stops at swaps < 10; cap the tail so pathological inputs can't spin.
      if (maxDist < 4 && (swaps < 10 || tailGens > 40)) break;
      yield 1 - maxDist / n;
      maxDist = Math.floor(Math.max(2, maxDist * 0.99));
    }

    const out = new Int32Array(N);
    for (let i = 0; i < N; i++) out[i] = py[i] * n + px[i];
    return out;
  }

  // ---- morph_sim.rs ----
  const SIM = 1024; // web build's DEFAULT_RESOLUTION; sim runs in these units
  const PERSONAL_SPACE = 0.95;
  const MAX_VELOCITY = 6.0;
  const ALIGNMENT_FACTOR = 0.8;
  const DST_FORCE = 0.13;

  class Morph {
    constructor(n, srcRGB, assignments) {
      const N = n * n;
      this.n = n; this.N = N;
      this.ps = SIM / n;
      this.srcx = new Float32Array(N); this.srcy = new Float32Array(N);
      this.dstx = new Float32Array(N); this.dsty = new Float32Array(N);
      this.velx = new Float32Array(N); this.vely = new Float32Array(N);
      this.accx = new Float32Array(N); this.accy = new Float32Array(N);
      this.age = new Float32Array(N);
      this.x = new Float32Array(N); this.y = new Float32Array(N);
      this.col = new Uint32Array(N);
      this.bucketStart = new Int32Array(N + 1);
      this.bucketItems = new Int32Array(N);
      this.bucketOf = new Int32Array(N);
      this.frames = 0;

      for (let i = 0; i < N; i++) {
        const r = srcRGB[i * 3], g = srcRGB[i * 3 + 1], b = srcRGB[i * 3 + 2];
        this.col[i] = (255 << 24) | (b << 16) | (g << 8) | r; // little-endian RGBA
      }
      for (let dst = 0; dst < N; dst++) {
        const s = assignments[dst];
        this.srcx[s] = ((s % n) + 0.5) * this.ps;
        this.srcy[s] = (((s / n) | 0) + 0.5) * this.ps;
        this.dstx[s] = ((dst % n) + 0.5) * this.ps;
        this.dsty[s] = (((dst / n) | 0) + 0.5) * this.ps;
      }
      this.reset();
    }

    reset() {
      this.x.set(this.srcx); this.y.set(this.srcy);
      this.velx.fill(0); this.vely.fill(0);
      this.accx.fill(0); this.accy.fill(0);
      this.age.fill(0);
      this.frames = 0;
    }

    buildGrid() {
      const { n, N, ps, x, y, bucketStart, bucketItems, bucketOf } = this;
      bucketStart.fill(0);
      for (let i = 0; i < N; i++) {
        let gx = Math.floor(x[i] / ps), gy = Math.floor(y[i] / ps);
        gx = gx < 0 ? 0 : gx > n - 1 ? n - 1 : gx;
        gy = gy < 0 ? 0 : gy > n - 1 ? n - 1 : gy;
        const k = gy * n + gx;
        bucketOf[i] = k;
        bucketStart[k + 1]++;
      }
      for (let k = 0; k < N; k++) bucketStart[k + 1] += bucketStart[k];
      const fill = this._fill || (this._fill = new Int32Array(N));
      fill.set(bucketStart.subarray(0, N));
      for (let i = 0; i < N; i++) bucketItems[fill[bucketOf[i]]++] = i;
    }

    step() {
      const { n, N, ps, x, y, velx, vely, accx, accy, age, dstx, dsty, bucketStart, bucketItems } = this;
      this.buildGrid();

      const wallPs = ps * PERSONAL_SPACE * 0.5;
      for (let i = 0; i < N; i++) {
        // apply_wall_force
        if (x[i] < wallPs) accx[i] += (wallPs - x[i]) / wallPs;
        else if (x[i] > SIM - wallPs) accx[i] -= (x[i] - (SIM - wallPs)) / wallPs;
        if (y[i] < wallPs) accy[i] += (wallPs - y[i]) / wallPs;
        else if (y[i] > SIM - wallPs) accy[i] -= (y[i] - (SIM - wallPs)) / wallPs;
        // apply_dst_force
        const e = (age[i] / 60) * DST_FORCE;
        const factor = Math.min(e * e * e, 1000);
        const dx = dstx[i] - x[i], dy = dsty[i] - y[i];
        const dist = Math.sqrt(dx * dx + dy * dy);
        accx[i] += (dx * dist * factor) / SIM;
        accy[i] += (dy * dist * factor) / SIM;
      }

      const space = ps * PERSONAL_SPACE;
      for (let i = 0; i < N; i++) {
        const xi = x[i], yi = y[i];
        const col = Math.max(0, Math.floor(xi / ps)), row = Math.max(0, Math.floor(yi / ps));
        let ax = 0, ay = 0, avx = 0, avy = 0, count = 0;
        for (let r = row - 1; r <= row + 1; r++) {
          if (r < 0 || r >= n) continue;
          for (let c = col - 1; c <= col + 1; c++) {
            if (c < 0 || c >= n) continue;
            const k = r * n + c;
            for (let q = bucketStart[k], end = bucketStart[k + 1]; q < end; q++) {
              const o = bucketItems[q];
              if (o === i) continue;
              const dx = x[o] - xi, dy = y[o] - yi;
              const dist = Math.sqrt(dx * dx + dy * dy);
              if (dist < 1e-6) {
                ax += (Math.random() - 0.5) * 0.1;
                ay += (Math.random() - 0.5) * 0.1;
                continue;
              }
              const w = (1 / dist) * (space - dist) / space;
              if (w <= 0) continue;
              // neighbour repulsion, then same-stroke attraction (all image cells share stroke 0)
              ax += -dx * w + dx * w * 0.8;
              ay += -dy * w + dy * w * 0.8;
              avx += velx[o] * w; avy += vely[o] * w; count += w;
            }
          }
        }
        if (count > 0) {
          ax += (avx / count - velx[i]) * ALIGNMENT_FACTOR;
          ay += (avy / count - vely[i]) * ALIGNMENT_FACTOR;
        }
        accx[i] += ax; accy[i] += ay;
      }

      let maxOff = 0;
      for (let i = 0; i < N; i++) {
        let vx = (velx[i] + accx[i]) * 0.97, vy = (vely[i] + accy[i]) * 0.97;
        velx[i] = vx; vely[i] = vy;
        accx[i] = 0; accy[i] = 0;
        x[i] += vx < -MAX_VELOCITY ? -MAX_VELOCITY : vx > MAX_VELOCITY ? MAX_VELOCITY : vx;
        y[i] += vy < -MAX_VELOCITY ? -MAX_VELOCITY : vy > MAX_VELOCITY ? MAX_VELOCITY : vy;
        age[i]++;
        const ox = Math.abs(x[i] - dstx[i]) + Math.abs(y[i] - dsty[i]);
        if (ox > maxOff) maxOff = ox;
      }
      this.frames++;
      this.maxOff = maxOff;
      return this.frames > 60 && maxOff < this.ps * 0.15;
    }

    // Nearest-seed (Voronoi) fill, k output pixels per grid cell.
    render(ctx, k) {
      const { n, ps, x, y, col, bucketStart, bucketItems } = this;
      const R = n * k;
      if (!this._img || this._img.width !== R) {
        this._img = ctx.createImageData(R, R);
        this._px = new Uint32Array(this._img.data.buffer);
        this._cand = new Int32Array(4096);
      }
      this.buildGrid();
      const out = this._px, cand = this._cand;
      const toSim = ps / k;
      for (let by = 0; by < n; by++) {
        for (let bx = 0; bx < n; bx++) {
          let m = 0;
          for (let rad = 1; rad <= 4 && m === 0; rad++) {
            for (let r = by - rad; r <= by + rad; r++) {
              if (r < 0 || r >= n) continue;
              for (let c = bx - rad; c <= bx + rad; c++) {
                if (c < 0 || c >= n) continue;
                const kk = r * n + c;
                for (let q = bucketStart[kk], e = bucketStart[kk + 1]; q < e && m < 4096; q++) cand[m++] = bucketItems[q];
              }
            }
          }
          for (let oy = 0; oy < k; oy++) {
            const py = by * k + oy, sy = (py + 0.5) * toSim;
            for (let ox = 0; ox < k; ox++) {
              const pxo = bx * k + ox, sx = (pxo + 0.5) * toSim;
              let best = -1, bd = Infinity;
              for (let j = 0; j < m; j++) {
                const s = cand[j], dx = x[s] - sx, dy = y[s] - sy, d = dx * dx + dy * dy;
                if (d < bd) { bd = d; best = s; }
              }
              out[py * R + pxo] = best < 0 ? 0xff000000 : col[best];
            }
          }
        }
      }
      ctx.putImageData(this._img, 0, 0);
    }
  }

  globalThis.OBAMIFY_CORE = { geneticAssign, Morph };
})();
