// RoomScan 3D — Nesne modu: fotoğraflardan ayrıntılı 3D model (çok görüşlü stereo, MVS).
// ARCore yalnızca FOTOĞRAFLARIN KONUMUNU verir. Geometri fotoğrafların kendisinden çıkar:
//   1) nesne sınırı: kameraların bakış eksenlerinin en yakın kesiştiği nokta + yarıçap
//   2) her fotoğraf için derinlik haritası ("kabartma"): komşu fotoğraflarla düzlem taraması (plane sweep),
//      7×7 normalize çapraz korelasyon (NCC), en iyi 2 komşunun ortalaması (örtüşme/kapanmaya dayanıklı),
//      parabolik alt-düzlem incelemesi
//   3) birbirine benzeyenleri bir araya getirme: her derinlik pikseli en az 2 başka fotoğrafın derinliğiyle
//      tutarlıysa (göreli fark < %1) kalır (çok görüş tutarlılığı)
//   4) tutarlı derinlik haritaları ince vokselli TSDF'de birleşir → mesh
//   5) renk: her mesh köşesi, onu en dik ve görünür biçimde gören fotoğrafın tam çözünürlüklü pikselinden alınır
// Tarayıcı, işçi (Worker) ve Node'da çalışır; ScanCore'a (scan-core.js) dayanır.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./scan-core.js"));
  else root.MVS = factory(root.ScanCore);
})(typeof self !== "undefined" ? self : this, function (C) {
  "use strict";

  // ---- küçük doğrusal cebir (M: kamera→dünya, sütun öncelikli 4×4; OpenGL kamera: +X sağ, +Y yukarı, −Z ileri)
  const camPos = (M) => [M[12], M[13], M[14]];
  const norm3 = (v) => { const L = Math.hypot(v[0], v[1], v[2]) || 1; return [v[0] / L, v[1] / L, v[2] / L]; };
  const camFwd = (M) => [-M[8], -M[9], -M[10]];
  const sub = (a, b) => [a[0] - b[0], a[1] - b[1], a[2] - b[2]];
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const norm = (a) => Math.hypot(a[0], a[1], a[2]);

  /** Nesne merkezi: tüm bakış eksenlerine en yakın nokta (en küçük kareler). Yarıçap: kameraya uzaklığın oranı ya da ipucu. */
  function objectBounds(views, opts = {}) {
    const A = [0, 0, 0, 0, 0, 0, 0, 0, 0], b = [0, 0, 0];
    for (const v of views) {
      const p = camPos(v.M), d = camFwd(v.M), n = norm(d); d[0] /= n; d[1] /= n; d[2] /= n;
      // (I − d dᵀ) x = (I − d dᵀ) p
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
        const m = (i === j ? 1 : 0) - d[i] * d[j];
        A[i * 3 + j] += m; b[i] += m * p[j];
      }
    }
    const c = solve3(A, b);
    const dists = views.map((v) => norm(sub(camPos(v.M), c))).sort((x, y) => x - y);
    const dm = dists[dists.length >> 1];
    // ipucu: ARCore'un merkez derinliği (nesnenin ön yüzü) → yarıçap ≈ kamera uzaklığı − ön yüz mesafesi
    // Yarıçap cömert başlar (nesne kesilmesin); fotoğraf konumları bulunduktan sonra eşleşen noktalardan daraltılır.
    // (v10.5: merkez derinliğinden tahmin, gerçek taramada küreyi birkaç cm'ye küçültüp nesneyi kesiyordu.)
    let radius = opts.radius || 0;
    if (!radius) {
      radius = dm * 0.6;
      if (opts.centerDepths && opts.centerDepths.length) {
        const cd = opts.centerDepths.filter((x) => x > 0.05 && isFinite(x)).sort((x, y) => x - y);
        if (cd.length) radius = Math.max(radius, (dm - cd[cd.length >> 1]) * 1.6);
      }
    }
    radius = Math.min(radius, dm * 0.85);
    return { center: c, radius, camDist: dm };
  }
  function solve3(A, b) {
    const [a, bb, c, d, e, f, g, h, i] = A;
    const det = a * (e * i - f * h) - bb * (d * i - f * g) + c * (d * h - e * g);
    if (Math.abs(det) < 1e-12) return [0, 0, 0];
    return [
      (b[0] * (e * i - f * h) - bb * (b[1] * i - f * b[2]) + c * (b[1] * h - e * b[2])) / det,
      (a * (b[1] * i - f * b[2]) - b[0] * (d * i - f * g) + c * (d * b[2] - b[1] * g)) / det,
      (a * (e * b[2] - b[1] * h) - bb * (d * b[2] - b[1] * g) + b[0] * (d * h - e * g)) / det,
    ];
  }

  /** RGBA (satır 0 = üst) → hedef genişlikte gri + RGBA (alan ortalamasıyla küçültme). İç parametreler ölçeklenir. */
  function makeView(rgba, W, H, intr, M, width) {
    const s = Math.min(1, width / W), w = Math.max(8, Math.round(W * s)), h = Math.max(8, Math.round(H * s));
    const gray = new Float32Array(w * h), col = new Uint8Array(w * h * 4);
    const sx = W / w, sy = H / h;
    for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
      const x0 = Math.floor(c * sx), x1 = Math.max(x0 + 1, Math.floor((c + 1) * sx)), y0 = Math.floor(r * sy), y1 = Math.max(y0 + 1, Math.floor((r + 1) * sy));
      let R = 0, G = 0, B = 0, n = 0;
      for (let y = y0; y < y1 && y < H; y++) for (let x = x0; x < x1 && x < W; x++) { const o = (y * W + x) * 4; R += rgba[o]; G += rgba[o + 1]; B += rgba[o + 2]; n++; }
      const o = (r * w + c) * 4; col[o] = R / n; col[o + 1] = G / n; col[o + 2] = B / n; col[o + 3] = 255;
      gray[r * w + c] = (0.299 * R + 0.587 * G + 0.114 * B) / n / 255;
    }
    return { gray, col, w, h, fx: intr.fx * w / W, fy: intr.fy * h / H, cx: intr.cx * w / W, cy: intr.cy * h / H, M: Float32Array.from(M), Minv: C.invertRigid(M) };
  }

  /** Her görüş için komşular: nesne merkezinden bakış açısı farkı [minDeg, maxDeg] aralığında, hedefe en yakın K tanesi. */
  function pickNeighbors(views, center, K = 4, minDeg = 4, maxDeg = 30, targetDeg = 12) {
    const dirs = views.map((v) => { const d = sub(camPos(v.M), center); const n = norm(d); return [d[0] / n, d[1] / n, d[2] / n]; });
    return views.map((v, i) => {
      const cand = [];
      views.forEach((u, j) => {
        if (j === i) return;
        const a = (Math.acos(Math.max(-1, Math.min(1, dot(dirs[i], dirs[j])))) * 180) / Math.PI;
        if (a >= minDeg && a <= maxDeg) cand.push({ j, s: Math.abs(a - targetDeg) });
      });
      cand.sort((x, y) => x.s - y.s);
      return cand.slice(0, K).map((c) => c.j);
    });
  }

  // kutu toplamı (yarıçap rad), iki geçişli, Float64 biriktirici
  function boxSum(src, w, h, rad, out, tmp) {
    for (let r = 0; r < h; r++) {
      const o = r * w; let s = 0;
      for (let c = 0; c <= rad && c < w; c++) s += src[o + c];
      for (let c = 0; c < w; c++) {
        tmp[o + c] = s;
        const add = c + rad + 1, rem = c - rad;
        if (add < w) s += src[o + add];
        if (rem >= 0) s -= src[o + rem];
      }
    }
    for (let c = 0; c < w; c++) {
      let s = 0;
      for (let r = 0; r <= rad && r < h; r++) s += tmp[r * w + c];
      for (let r = 0; r < h; r++) {
        out[r * w + c] = s;
        const add = r + rad + 1, rem = r - rad;
        if (add < h) s += tmp[add * w + c];
        if (rem >= 0) s -= tmp[rem * w + c];
      }
    }
    return out;
  }

  /**
   * Düzlem taraması ile derinlik haritası. ref, nbrs: makeView çıktıları. near/far: metre (−Z boyunca).
   * Dönüş: { depth (0 = yok), conf (0–1), w, h, fx, fy, cx, cy, M }
   */
  function depthMap(ref, nbrs, near, far, opts = {}) {
    const { w, h } = ref, N = w * h, rad = opts.rad ?? 3, P = opts.planes ?? 96, win = (2 * rad + 1) ** 2;
    const tmp = new Float64Array(N);
    // referans istatistikleri
    const R = ref.gray, R2 = new Float32Array(N); for (let i = 0; i < N; i++) R2[i] = R[i] * R[i];
    const Sr = boxSum(R, w, h, rad, new Float64Array(N), tmp), Srr = boxSum(R2, w, h, rad, new Float64Array(N), tmp);
    const varR = new Float32Array(N);
    for (let i = 0; i < N; i++) varR[i] = Srr[i] - (Sr[i] * Sr[i]) / win;
    // ışınlar (referans kamera): x=(c+½−cx)/fx, y=−(r+½−cy)/fy, z=−1
    const Mr = ref.M;
    const nb = nbrs.map((n) => {
      // n kamerasında X = d·(A·ışın) + B ; A = Rnᵀ Rr, B = Rnᵀ(tr − tn) = Minv_n · tr
      const Mi = n.Minv, A = new Float32Array(9);
      for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) A[i * 3 + j] = Mi[i] * Mr[j * 4] + Mi[4 + i] * Mr[j * 4 + 1] + Mi[8 + i] * Mr[j * 4 + 2];
      const B = [0, 1, 2].map((i) => Mi[i] * Mr[12] + Mi[4 + i] * Mr[13] + Mi[8 + i] * Mr[14] + Mi[12 + i]);
      const ax = new Float32Array(N), ay = new Float32Array(N), az = new Float32Array(N);
      for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
        const x = (c + 0.5 - ref.cx) / ref.fx, y = -(r + 0.5 - ref.cy) / ref.fy, i = r * w + c;
        ax[i] = A[0] * x + A[1] * y - A[2]; ay[i] = A[3] * x + A[4] * y - A[5]; az[i] = A[6] * x + A[7] * y - A[8];
      }
      return { v: n, ax, ay, az, B };
    });
    const cost = new Float32Array(P * N).fill(2);
    const Wp = new Float32Array(N), W2 = new Float32Array(N), RW = new Float32Array(N), Mk = new Float32Array(N);
    const Sw = new Float64Array(N), Sww = new Float64Array(N), Srw = new Float64Array(N), Sm = new Float64Array(N);
    const per = nb.map(() => new Float32Array(N));
    const iNear = 1 / near, iFar = 1 / far, invd = new Float32Array(P);
    for (let p = 0; p < P; p++) invd[p] = iNear + ((iFar - iNear) * p) / (P - 1);
    for (let p = 0; p < P; p++) {
      const d = 1 / invd[p];
      nb.forEach((n, k) => {
        const G = n.v.gray, nw = n.v.w, nh = n.v.h, fx = n.v.fx, fy = n.v.fy, cx = n.v.cx, cy = n.v.cy, [b0, b1, b2] = n.B;
        const ax = n.ax, ay = n.ay, az = n.az;
        for (let i = 0; i < N; i++) {
          const X = d * ax[i] + b0, Y = d * ay[i] + b1, Z = d * az[i] + b2;
          let val = 0, ok = 0;
          if (Z < -1e-4) {
            const iz = -1 / Z, u = fx * X * iz + cx - 0.5, v = cy - fy * Y * iz - 0.5;
            if (u >= 0 && v >= 0 && u < nw - 1 && v < nh - 1) {
              const x0 = u | 0, y0 = v | 0, fu = u - x0, fv = v - y0, o = y0 * nw + x0;
              val = (G[o] * (1 - fu) + G[o + 1] * fu) * (1 - fv) + (G[o + nw] * (1 - fu) + G[o + nw + 1] * fu) * fv; ok = 1;
            }
          }
          Wp[i] = val; W2[i] = val * val; RW[i] = R[i] * val; Mk[i] = ok;
        }
        boxSum(Wp, w, h, rad, Sw, tmp); boxSum(W2, w, h, rad, Sww, tmp); boxSum(RW, w, h, rad, Srw, tmp); boxSum(Mk, w, h, rad, Sm, tmp);
        const out = per[k];
        for (let i = 0; i < N; i++) {
          if (Sm[i] < win - 0.5) { out[i] = 2; continue; }
          const vw = Sww[i] - (Sw[i] * Sw[i]) / win, cov = Srw[i] - (Sr[i] * Sw[i]) / win, den = varR[i] * vw;
          out[i] = den > 1e-12 ? 1 - cov / Math.sqrt(den) : 2;
        }
      });
      // birleşik maliyet: en iyi 2 komşunun ortalaması (tek komşu varsa o)
      const base = p * N;
      for (let i = 0; i < N; i++) {
        let a = 9, b = 9;
        for (let k = 0; k < per.length; k++) { const c = per[k][i]; if (c < a) { b = a; a = c; } else if (c < b) b = c; }
        cost[base + i] = per.length >= 2 ? (b < 9 ? (a + b) / 2 : 2) : a;
      }
    }
    // seçim + parabolik inceleme + güven
    const depth = new Float32Array(N), conf = new Float32Array(N);
    const maxCost = opts.maxCost ?? 0.5, minVar = (opts.minStd ?? 0.012) ** 2 * win;
    for (let i = 0; i < N; i++) {
      if (varR[i] < minVar) continue; // dokusuz: fotoğraftan derinlik çıkarılamaz
      let bp = -1, bc = 9;
      for (let p = 0; p < P; p++) { const c = cost[p * N + i]; if (c < bc) { bc = c; bp = p; } }
      if (bp <= 0 || bp >= P - 1 || bc > maxCost) continue;
      // tekillik: komşu düzlemler dışındaki en iyi maliyet belirgin biçimde kötü olmalı
      let c2 = 9;
      for (let p = 0; p < P; p++) if (Math.abs(p - bp) > 2) { const c = cost[p * N + i]; if (c < c2) c2 = c; }
      if (c2 - bc < (opts.minMargin ?? 0.05)) continue;
      const cm = cost[(bp - 1) * N + i], cp = cost[(bp + 1) * N + i], den = cm - 2 * bc + cp;
      const off = den > 1e-6 ? Math.max(-0.5, Math.min(0.5, (0.5 * (cm - cp)) / den)) : 0;
      const id = invd[bp] + off * (invd[1] - invd[0]);
      depth[i] = 1 / id; conf[i] = Math.max(0, Math.min(1, 1 - bc));
    }
    return { depth, conf, w, h, fx: ref.fx, fy: ref.fy, cx: ref.cx, cy: ref.cy, M: ref.M, Minv: ref.Minv };
  }

  /** Çok görüş tutarlılığı: piksel, komşu derinlik haritalarından en az minAgree tanesinde aynı yüzeye düşmeli. */
  function filterConsistent(maps, nbrIdx, opts = {}) {
    const rel = opts.rel ?? 0.01, minAgree = opts.minAgree ?? 2;
    return maps.map((m, i) => {
      const { w, h, depth } = m, out = new Float32Array(w * h), M = m.M;
      let kept = 0, tot = 0;
      const others = nbrIdx[i].map((j) => maps[j]);
      for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
        const k = r * w + c, d = depth[k]; if (!d) continue; tot++;
        const xc = ((c + 0.5 - m.cx) / m.fx) * d, yc = (-(r + 0.5 - m.cy) / m.fy) * d, zc = -d;
        const X = M[0] * xc + M[4] * yc + M[8] * zc + M[12], Y = M[1] * xc + M[5] * yc + M[9] * zc + M[13], Z = M[2] * xc + M[6] * yc + M[10] * zc + M[14];
        let agree = 0;
        for (const o of others) {
          const Mi = o.Minv;
          const x = Mi[0] * X + Mi[4] * Y + Mi[8] * Z + Mi[12], y = Mi[1] * X + Mi[5] * Y + Mi[9] * Z + Mi[13], z = Mi[2] * X + Mi[6] * Y + Mi[10] * Z + Mi[14];
          if (z > -1e-4) continue;
          const dz = -z, u = Math.floor(o.fx * (x / dz) + o.cx), v = Math.floor(o.cy - o.fy * (y / dz));
          if (u < 0 || v < 0 || u >= o.w || v >= o.h) continue;
          const od = o.depth[v * o.w + u];
          if (od && Math.abs(od - dz) < rel * dz) agree++;
        }
        if (agree >= Math.min(minAgree, others.length)) { out[k] = d; kept++; }
      }
      return Object.assign({}, m, { depth: out, kept, total: tot });
    });
  }

  // ---- Fotoğraf konumu: öznitelik noktaları + demet ayarı (bundle adjustment) ----
  // 1) her fotoğrafta köşe noktaları (Harris, yerel en büyük, alt piksel)
  function harris(gray, w, h, max, border = 8) {
    const N = w * h, Ixx = new Float32Array(N), Iyy = new Float32Array(N), Ixy = new Float32Array(N), tmp = new Float64Array(N);
    for (let r = 1; r < h - 1; r++) for (let c = 1; c < w - 1; c++) {
      const i = r * w + c;
      const gx = (gray[i - w + 1] + 2 * gray[i + 1] + gray[i + w + 1] - gray[i - w - 1] - 2 * gray[i - 1] - gray[i + w - 1]) / 8;
      const gy = (gray[i + w - 1] + 2 * gray[i + w] + gray[i + w + 1] - gray[i - w - 1] - 2 * gray[i - w] - gray[i - w + 1]) / 8;
      Ixx[i] = gx * gx; Iyy[i] = gy * gy; Ixy[i] = gx * gy;
    }
    const Sxx = boxSum(Ixx, w, h, 2, new Float64Array(N), tmp), Syy = boxSum(Iyy, w, h, 2, new Float64Array(N), tmp), Sxy = boxSum(Ixy, w, h, 2, new Float64Array(N), tmp);
    const R = new Float32Array(N);
    for (let i = 0; i < N; i++) { const tr = Sxx[i] + Syy[i]; R[i] = Sxx[i] * Syy[i] - Sxy[i] * Sxy[i] - 0.05 * tr * tr; }
    const cand = [];
    for (let r = border; r < h - border; r++) for (let c = border; c < w - border; c++) {
      const i = r * w + c, v = R[i]; if (v <= 1e-7) continue;
      let mx = true;
      for (let dy = -3; dy <= 3 && mx; dy++) for (let dx = -3; dx <= 3; dx++) if ((dx || dy) && R[i + dy * w + dx] > v) { mx = false; break; }
      if (mx) cand.push(i);
    }
    cand.sort((a, b) => R[b] - R[a]);
    // ızgarada dengeli dağıt (en çok max): her 32 px hücreye en çok k nokta
    const out = [], cell = 32, per = Math.max(2, Math.ceil(max / ((w / cell) * (h / cell)) * 2)), cnt = new Map();
    for (const i of cand) {
      if (out.length >= max) break;
      const r = (i / w) | 0, c = i % w, key = ((r / cell) | 0) * 1000 + ((c / cell) | 0), n = cnt.get(key) || 0;
      if (n >= per) continue; cnt.set(key, n + 1);
      // alt piksel (parabol)
      const fx = (R[i - 1] - R[i + 1]) / (2 * (R[i - 1] - 2 * R[i] + R[i + 1]) || 1), fy = (R[i - w] - R[i + w]) / (2 * (R[i - w] - 2 * R[i] + R[i + w]) || 1);
      out.push({ u: c + 0.5 + Math.max(-0.5, Math.min(0.5, fx)), v: r + 0.5 + Math.max(-0.5, Math.min(0.5, fy)), c, r });
    }
    return out;
  }
  // 11×11 yama, ortalaması çıkarılmış ve birim normlu (NCC = iç çarpım)
  function patchDesc(gray, w, h, f, rad = 5) {
    const n = (2 * rad + 1) ** 2, d = new Float32Array(n); let k = 0, m = 0;
    for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) { const v = gray[(f.r + dy) * w + f.c + dx]; d[k++] = v; m += v; }
    m /= n; let ss = 0; for (let i = 0; i < n; i++) { d[i] -= m; ss += d[i] * d[i]; }
    const inv = ss > 1e-9 ? 1 / Math.sqrt(ss) : 0; for (let i = 0; i < n; i++) d[i] *= inv;
    return d;
  }
  const project = (Mi, v, X) => {
    const x = Mi[0] * X[0] + Mi[4] * X[1] + Mi[8] * X[2] + Mi[12], y = Mi[1] * X[0] + Mi[5] * X[1] + Mi[9] * X[2] + Mi[13], z = Mi[2] * X[0] + Mi[6] * X[1] + Mi[10] * X[2] + Mi[14];
    if (z > -1e-4) return null;
    const zn = -z; return [v.fx * (x / zn) + v.cx, v.cy - v.fy * (y / zn), x, y, z];
  };
  // iki ışının en yakın noktalarının ortası
  function triangulate2(va, fa, vb, fb) {
    const ray = (v, f) => { const x = (f.u - v.cx) / v.fx, y = -(f.v - v.cy) / v.fy, M = v.M; const d = [M[0] * x + M[4] * y - M[8], M[1] * x + M[5] * y - M[9], M[2] * x + M[6] * y - M[10]]; const n = norm(d); return [[M[12], M[13], M[14]], [d[0] / n, d[1] / n, d[2] / n]]; };
    const [p, u] = ray(va, fa), [q, v] = ray(vb, fb), w0 = sub(p, q), a = dot(u, u), b = dot(u, v), c = dot(v, v), d = dot(u, w0), e = dot(v, w0), den = a * c - b * b;
    if (den < 1e-9) return null;
    const s = (b * e - c * d) / den, t = (a * e - b * d) / den; if (s <= 0 || t <= 0) return null;
    return [(p[0] + u[0] * s + q[0] + v[0] * t) / 2, (p[1] + u[1] * s + q[1] + v[1] * t) / 2, (p[2] + u[2] * s + q[2] + v[2] * t) / 2];
  }
  // bilineer örnekleme
  const samp = (g, w, h, x, y) => {
    const x0 = Math.floor(x), y0 = Math.floor(y); if (x0 < 0 || y0 < 0 || x0 >= w - 1 || y0 >= h - 1) return NaN;
    const fx = x - x0, fy = y - y0, i = y0 * w + x0;
    return (g[i] * (1 - fx) + g[i + 1] * fx) * (1 - fy) + (g[i + w] * (1 - fx) + g[i + w + 1] * fx) * fy;
  };
  /**
   * Yama hizalama (Lucas-Kanade, öteleme + parlaklık kazancı/ofseti): referans görüşteki noktanın yamasını
   * diğer görüşte alt piksel hassasiyetinde bulur. Köşe dedektörünün görüşe göre kayan tepe noktası yerine
   * aynı yüzey parçasının konumu ölçülür. Dönüş: [u, v, ncc] ya da null.
   */
  function lkRefine(ga, wa, ha, ua, va, gb, wb, hb, ub, vb, rad = 6, iters = 12) {
    const n = (2 * rad + 1) ** 2, T = new Float64Array(n); let k = 0, mt = 0;
    for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) { const t = samp(ga, wa, ha, ua - 0.5 + dx, va - 0.5 + dy); if (!(t === t)) return null; T[k++] = t; mt += t; }
    mt /= n; let st = 0; for (let i = 0; i < n; i++) { T[i] -= mt; st += T[i] * T[i]; } st = Math.sqrt(st); if (st < 1e-6) return null;
    for (let i = 0; i < n; i++) T[i] /= st;
    const I = new Float64Array(n), Gx = new Float64Array(n), Gy = new Float64Array(n);
    let u = ub, v = vb, ncc = -1;
    for (let it = 0; it < iters; it++) {
      let mi = 0; k = 0;
      for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
        const x = u - 0.5 + dx, y = v - 0.5 + dy, c = samp(gb, wb, hb, x, y); if (!(c === c)) return null;
        I[k] = c; Gx[k] = (samp(gb, wb, hb, x + 0.5, y) - samp(gb, wb, hb, x - 0.5, y)); Gy[k] = (samp(gb, wb, hb, x, y + 0.5) - samp(gb, wb, hb, x, y - 0.5));
        if (!(Gx[k] === Gx[k]) || !(Gy[k] === Gy[k])) return null; mi += c; k++;
      }
      mi /= n; let si = 0; for (let i = 0; i < n; i++) { I[i] -= mi; si += I[i] * I[i]; } si = Math.sqrt(si); if (si < 1e-6) return null;
      // normalize edilmiş yama farkı: r = I/si − T
      let a11 = 0, a12 = 0, a22 = 0, b1 = 0, b2 = 0; ncc = 0;
      for (let i = 0; i < n; i++) {
        const gx = Gx[i] / si, gy = Gy[i] / si, r = I[i] / si - T[i]; ncc += (I[i] / si) * T[i];
        a11 += gx * gx; a12 += gx * gy; a22 += gy * gy; b1 -= gx * r; b2 -= gy * r;
      }
      const det = a11 * a22 - a12 * a12; if (det < 1e-12) return null;
      const du = (a22 * b1 - a12 * b2) / det, dv = (a11 * b2 - a12 * b1) / det;
      u += du; v += dv;
      if (Math.abs(u - ub) > 3 || Math.abs(v - vb) > 3) return null;
      if (du * du + dv * dv < 1e-4) break;
    }
    return [u, v, ncc];
  }
  /**
   * Afin yama hizalama: referans yamanın diğer fotoğraftaki görüntüsü bakış açısına göre eğilir/kısalır.
   * A0 (2×2) geometriden tahmin edilen başlangıç eğmesi; 6 parametre (A, t) Gauss-Newton ile, parlaklık normalize.
   * Dönüş: [u, v, ncc] ya da null.
   */
  function lkAffine(ga, wa, ha, ua, va, gb, wb, hb, ub, vb, A0, rad = 7, iters = 15) {
    const n = (2 * rad + 1) ** 2, T = new Float64Array(n); let k = 0, mt = 0;
    for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) { const t = samp(ga, wa, ha, ua - 0.5 + dx, va - 0.5 + dy); if (!(t === t)) return null; T[k++] = t; mt += t; }
    mt /= n; let st = 0; for (let i = 0; i < n; i++) { T[i] -= mt; st += T[i] * T[i]; } st = Math.sqrt(st); if (st < 1e-6) return null;
    for (let i = 0; i < n; i++) T[i] /= st;
    let a = A0.slice(), u = ub, v = vb, ncc = -1;
    const I = new Float64Array(n), Gx = new Float64Array(n), Gy = new Float64Array(n);
    for (let it = 0; it < iters; it++) {
      let mi = 0; k = 0;
      for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++) {
        const x = u - 0.5 + a[0] * dx + a[1] * dy, y = v - 0.5 + a[2] * dx + a[3] * dy, c = samp(gb, wb, hb, x, y);
        const gx = samp(gb, wb, hb, x + 0.5, y) - samp(gb, wb, hb, x - 0.5, y), gy = samp(gb, wb, hb, x, y + 0.5) - samp(gb, wb, hb, x, y - 0.5);
        if (!(c === c) || !(gx === gx) || !(gy === gy)) return null;
        I[k] = c; Gx[k] = gx; Gy[k] = gy; mi += c; k++;
      }
      mi /= n; let si = 0; for (let i = 0; i < n; i++) { I[i] -= mi; si += I[i] * I[i]; } si = Math.sqrt(si); if (si < 1e-6) return null;
      const H = Array.from({ length: 6 }, () => new Array(6).fill(0)), g = new Array(6).fill(0); ncc = 0; k = 0;
      for (let dy = -rad; dy <= rad; dy++) for (let dx = -rad; dx <= rad; dx++, k++) {
        const gx = Gx[k] / si, gy = Gy[k] / si, r = I[k] / si - T[k]; ncc += (I[k] / si) * T[k];
        const J = [gx * dx, gx * dy, gy * dx, gy * dy, gx, gy];
        for (let p = 0; p < 6; p++) { g[p] -= J[p] * r; for (let q = p; q < 6; q++) H[p][q] += J[p] * J[q]; }
      }
      for (let p = 0; p < 6; p++) { for (let q = 0; q < p; q++) H[p][q] = H[q][p]; H[p][p] *= 1.0001; H[p][p] += 1e-9; }
      const d = solve6(H, g); if (!d) return null;
      a = [a[0] + d[0], a[1] + d[1], a[2] + d[2], a[3] + d[3]]; u += d[4]; v += d[5];
      if (Math.abs(u - ub) > 4 || Math.abs(v - vb) > 4) return null;
      if (d[4] * d[4] + d[5] * d[5] < 1e-5) break;
    }
    // eğme makul değilse reddet
    const det = a[0] * a[3] - a[1] * a[2]; if (!(det > 0.25 && det < 4)) return null;
    return [u, v, ncc];
  }
  // fotoğraf a'daki (ua,va) noktası X derinliğindeyken, a'ya dik bir düzlemin b'deki yerel eğmesi (2×2)
  function predictAffine(va, ua, vva, X, vb) {
    const Mi = va.Minv, z = -(Mi[2] * X[0] + Mi[6] * X[1] + Mi[10] * X[2] + Mi[14]), M = va.M;
    const P = (u, v) => { const x = ((u - va.cx) / va.fx) * z, y = (-(v - va.cy) / va.fy) * z; return [M[0] * x + M[4] * y - M[8] * z + M[12], M[1] * x + M[5] * y - M[9] * z + M[13], M[2] * x + M[6] * y - M[10] * z + M[14]]; };
    const p0 = project(vb.Minv, vb, P(ua, vva)), p1 = project(vb.Minv, vb, P(ua + 1, vva)), p2 = project(vb.Minv, vb, P(ua, vva + 1));
    if (!p0 || !p1 || !p2) return null;
    return { A: [p1[0] - p0[0], p2[0] - p0[0], p1[1] - p0[1], p2[1] - p0[1]], u: p0[0], v: p0[1] };
  }
  /**
   * Demet ayarı: noktalar YALNIZCA fotoğraf konumlarını bulmak için. ARCore pozu başlangıç ve zayıf öncül
   * (σ 1 cm / 1°; ölçek ve genel konum ARCore'dan). Çözüm: kesişim–geri kesim dönüşümlü Gauss-Newton
   * (noktalar sabit → her kamera 6 serbestlik; kameralar sabit → her nokta 3 serbestlik), Huber ağırlıklı.
   */
  function bundleAdjust(V, B, opts = {}) {
    const maxF = opts.features ?? 1500, tolPx = opts.epiTol ?? (4 * V[0].w) / 640;
    const feats = V.map((v) => { const F = harris(v.gray, v.w, v.h, maxF, 8); F.forEach((f) => (f.d = patchDesc(v.gray, v.w, v.h, f))); return F; });
    // ızgara: aday araması için
    const grids = feats.map((F, i) => { const g = new Map(), cs = 16; F.forEach((f, k) => { const key = ((f.v / cs) | 0) * 4096 + ((f.u / cs) | 0); (g.get(key) || g.set(key, []).get(key)).push(k); }); return g; });
    const nbr = pickNeighbors(V, B.center, opts.baNeighbors ?? 6, 3, 40, 12);
    // union-find
    const off = []; let tot = 0; feats.forEach((F) => { off.push(tot); tot += F.length; });
    const par = new Int32Array(tot).map((_, i) => i), find = (x) => { while (par[x] !== x) { par[x] = par[par[x]]; x = par[x]; } return x; };
    let pairs = 0, matches = 0;
    const done = new Set();
    for (let i = 0; i < V.length; i++) for (const j of nbr[i]) {
      const key = i < j ? i * 10000 + j : j * 10000 + i; if (done.has(key)) continue; done.add(key); pairs++;
      const best = (a, b, Fa, Fb, va, vb, gb) => {
        // a'daki her nokta için b'de kutupsal (epipolar) doğru boyunca ve nesne derinlik aralığında aday
        const res = new Int32Array(Fa.length).fill(-1), sc = new Float32Array(Fa.length);
        const ca = camPos(va.M), dc = norm(sub(ca, B.center)), near = Math.max(0.05, dc - B.radius * 1.2), far = dc + B.radius * 1.2;
        Fa.forEach((f, k) => {
          const x = (f.u - va.cx) / va.fx, y = -(f.v - va.cy) / va.fy, M = va.M;
          const P = (d) => [M[0] * x * d + M[4] * y * d - M[8] * d + M[12], M[1] * x * d + M[5] * y * d - M[9] * d + M[13], M[2] * x * d + M[6] * y * d - M[10] * d + M[14]];
          const p0 = project(vb.Minv, vb, P(near)), p1 = project(vb.Minv, vb, P(far)); if (!p0 || !p1) return;
          const L = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]), steps = Math.max(1, Math.ceil(L / 8));
          const nx = -(p1[1] - p0[1]) / (L || 1), ny = (p1[0] - p0[0]) / (L || 1);
          let b1 = -1, s1 = -2, s2 = -2; const seen = new Set();
          for (let st = 0; st <= steps; st++) {
            const u = p0[0] + ((p1[0] - p0[0]) * st) / steps, v = p0[1] + ((p1[1] - p0[1]) * st) / steps;
            for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
              const L2 = gb.get((((v / 16) | 0) + dy) * 4096 + ((u / 16) | 0) + dx); if (!L2) continue;
              for (const m of L2) {
                if (seen.has(m)) continue; seen.add(m);
                const g = Fb[m], dist = Math.abs((g.u - p0[0]) * nx + (g.v - p0[1]) * ny); if (dist > tolPx) continue;
                const along = ((g.u - p0[0]) * (p1[0] - p0[0]) + (g.v - p0[1]) * (p1[1] - p0[1])) / ((L * L) || 1); if (along < -0.05 || along > 1.05) continue;
                let ncc = 0; const da = f.d, db = g.d; for (let q = 0; q < da.length; q++) ncc += da[q] * db[q];
                if (ncc > s1) { s2 = s1; s1 = ncc; b1 = m; } else if (ncc > s2) s2 = ncc;
              }
            }
          }
          if (b1 >= 0 && s1 > (opts.minNcc ?? 0.8) && (1 - s1) < 0.8 * (1 - s2)) { res[k] = b1; sc[k] = s1; }
        });
        return res;
      };
      const ab = best(i, j, feats[i], feats[j], V[i], V[j], grids[j]), ba = best(j, i, feats[j], feats[i], V[j], V[i], grids[i]);
      for (let k = 0; k < ab.length; k++) if (ab[k] >= 0 && ba[ab[k]] === k) {
        const ra = find(off[i] + k), rb = find(off[j] + ab[k]); if (ra !== rb) par[ra] = rb; matches++;
      }
    }
    // izler: aynı fotoğrafta iki nokta içeren izler atılır
    const tracks = new Map();
    for (let i = 0; i < V.length; i++) for (let k = 0; k < feats[i].length; k++) { const r = find(off[i] + k); (tracks.get(r) || tracks.set(r, []).get(r)).push([i, k]); }
    let T = [];
    for (const obs of tracks.values()) {
      if (obs.length < 2) continue;
      const vs = new Set(obs.map((o) => o[0])); if (vs.size !== obs.length) continue;
      T.push({ obs: obs.map(([i, k]) => ({ i, u: feats[i][k].u, v: feats[i][k].v })) });
    }
    if (opts.tracks) T = opts.tracks.map((t) => ({ obs: t.obs.map((o) => Object.assign({}, o)) }));
    // telefondaki kimlikli izler (KLT): aynı nokta ardışık karelerde aynı kimlikle izlendi → güvenilir eşleşme
    const nGuided = T.length;
    if (opts.idTracks) for (const t of opts.idTracks) if (t.obs.length >= 2) T.push({ id: t.id, kl: true, obs: t.obs.map((o) => ({ i: o.i, u: o.u, v: o.v })) });
    const M0 = V.map((v) => Float32Array.from(v.M));
    const sigT = opts.priorT ?? 0.005, sigR = ((opts.priorDeg ?? 0.5) * Math.PI) / 180, huber = opts.huberPx ?? 0.7;
    // ilk üçgenleme
    const triTrack = (t) => {
      let best = null, bang = 0;
      for (let a = 0; a < t.obs.length; a++) for (let b = a + 1; b < t.obs.length; b++) {
        const oa = t.obs[a], ob = t.obs[b], ca = camPos(V[oa.i].M), cb = camPos(V[ob.i].M);
        const X = triangulate2(V[oa.i], oa, V[ob.i], ob); if (!X) continue;
        const da = sub(ca, X), db = sub(cb, X), ang = Math.acos(Math.max(-1, Math.min(1, dot(da, db) / norm(da) / norm(db))));
        if (ang > bang) { bang = ang; best = X; }
      }
      t.X = best; t.ang = bang;
    };
    T.forEach(triTrack);
    T = T.filter((t) => t.X && t.ang > (2 * Math.PI) / 180 && norm(sub(t.X, B.center)) < B.radius * 1.5);
    // gözlemleri referans yamaya göre alt piksele oturt (afin: bakış açısıyla yamanın eğilmesi hesaba katılır)
    const refineObs = (t, o, u0, v0) => {
      const r0 = t.obs[0], va = V[r0.i], vb = V[o.i], W = predictAffine(va, r0.u, r0.v, t.X, vb); if (!W) return null;
      const q = lkAffine(va.gray, va.w, va.h, r0.u, r0.v, vb.gray, vb.w, vb.h, u0, v0, W.A);
      return q && q[2] > (opts.lkNcc ?? 0.85) ? { i: o.i, u: q[0], v: q[1] } : null;
    };
    if (opts.lk !== false && !opts.tracks) {
      T = T.filter((t) => { if (t.kl) return true; t.obs = [t.obs[0]].concat(t.obs.slice(1).map((o) => refineObs(t, o, o.u, o.v)).filter(Boolean)); return t.obs.length >= 2; });
      T.forEach(triTrack); T = T.filter((t) => t.X && t.ang > (2 * Math.PI) / 180);
    }
    // iki görüşlü izler kutupsal doğru boyunca yanlış eşleşmeyi ayırt edemez: en az minTrack görüş, hepsi < gatePx
    const minTrack = opts.minTrack ?? 3, gate = opts.gatePx ?? 2, gateKL = opts.gateKL ?? 40;
    T = T.filter((t) => {
      if (t.obs.length < minTrack) return false;
      const g = t.kl ? gateKL : gate * 2;
      t.obs = t.obs.filter((o) => { const p = project(V[o.i].Minv, V[o.i], t.X); return p && Math.hypot(p[0] - o.u, p[1] - o.v) < g; });
      return t.obs.length >= minTrack;
    });
    const rms = () => { let s = 0, n = 0; for (const t of T) for (const o of t.obs) { const p = project(V[o.i].Minv, V[o.i], t.X); if (!p) continue; const e = Math.hypot(p[0] - o.u, p[1] - o.v); s += Math.min(e, 10) ** 2; n++; } return Math.sqrt(s / Math.max(1, n)); };
    const rms0 = rms();
    const byView = V.map(() => []); T.forEach((t, ti) => t.obs.forEach((o, oi) => byView[o.i].push([ti, oi])));
    const joint = opts.joint !== false;
    for (let it = 0; it < (opts.baIters ?? 10); it++) {
      if (joint) { jointBA(V, T, M0, { R: sigR, T: sigT }, huber, it === 3 ? 1 : 2, opts.lambda); }
      else {
      // (a) noktalar: 3×3 Gauss-Newton
      for (const t of T) {
        for (let g = 0; g < 2; g++) {
          const A = [0, 0, 0, 0, 0, 0, 0, 0, 0], bb = [0, 0, 0];
          for (const o of t.obs) {
            const v = V[o.i], Mi = v.Minv, p = project(Mi, v, t.X); if (!p) continue;
            const [, , x, y, z] = p, zn = -z, ru = p[0] - o.u, rv = p[1] - o.v, e = Math.hypot(ru, rv), w = e < huber ? 1 : huber / e;
            const Ju = [v.fx / zn, 0, (v.fx * x) / (zn * zn)], Jv = [0, -v.fy / zn, (-v.fy * y) / (zn * zn)];
            // ∂Xc/∂X = Minv'in 3×3'ü
            const JU = [0, 1, 2].map((j) => Ju[0] * Mi[j * 4] + Ju[1] * Mi[j * 4 + 1] + Ju[2] * Mi[j * 4 + 2]);
            const JV = [0, 1, 2].map((j) => Jv[0] * Mi[j * 4] + Jv[1] * Mi[j * 4 + 1] + Jv[2] * Mi[j * 4 + 2]);
            for (let a = 0; a < 3; a++) { bb[a] -= w * (JU[a] * ru + JV[a] * rv); for (let b = 0; b < 3; b++) A[a * 3 + b] += w * (JU[a] * JU[b] + JV[a] * JV[b]); }
          }
          A[0] += 1e-9; A[4] += 1e-9; A[8] += 1e-9;
          const dX = solve3(A, bb); t.X = [t.X[0] + dX[0], t.X[1] + dX[1], t.X[2] + dX[2]];
        }
      }
      // (b) kameralar: 6×6 Gauss-Newton + ARCore öncülü
      V.forEach((v, vi) => {
        const A = Array.from({ length: 6 }, () => new Array(6).fill(0)), bb = new Array(6).fill(0);
        let n = 0;
        for (const [ti, oi] of byView[vi]) {
          const t = T[ti], o = t.obs[oi], p = project(v.Minv, v, t.X); if (!p) continue;
          const [, , x, y, z] = p, zn = -z, ru = p[0] - o.u, rv = p[1] - o.v, e = Math.hypot(ru, rv), w = e < huber ? 1 : huber / e;
          const Ju = [v.fx / zn, 0, (v.fx * x) / (zn * zn)], Jv = [0, -v.fy / zn, (-v.fy * y) / (zn * zn)];
          // ∂Xc/∂ω = [Xc]×, ∂Xc/∂t = −I   (M ← M·exp(ξ), kamera çerçevesinde)
          const Sx = [[0, -z, y], [z, 0, -x], [-y, x, 0]];
          const JU = [0, 1, 2].map((j) => Ju[0] * Sx[0][j] + Ju[1] * Sx[1][j] + Ju[2] * Sx[2][j]).concat([-Ju[0], -Ju[1], -Ju[2]]);
          const JV = [0, 1, 2].map((j) => Jv[0] * Sx[0][j] + Jv[1] * Sx[1][j] + Jv[2] * Sx[2][j]).concat([-Jv[0], -Jv[1], -Jv[2]]);
          for (let a = 0; a < 6; a++) { bb[a] -= w * (JU[a] * ru + JV[a] * rv); for (let b = 0; b < 6; b++) A[a][b] += w * (JU[a] * JU[b] + JV[a] * JV[b]); }
          n++;
        }
        // öncül: M0⁻¹M ≈ exp(d) → ξ'nin ardından d+ξ; artık (d+ξ)/σ
        const D = C.mul4(C.invertRigid(M0[vi]), v.M), wr = 1 / (sigR * sigR), wt = 1 / (sigT * sigT);
        const dw = [(D[6] - D[9]) / 2, (D[8] - D[2]) / 2, (D[1] - D[4]) / 2], dt = [D[12], D[13], D[14]];
        for (let a = 0; a < 3; a++) { A[a][a] += wr; bb[a] -= wr * dw[a]; A[3 + a][3 + a] += wt; bb[3 + a] -= wt * dt[a]; }
        const xi = solve6(A, bb); if (!xi || n < 6) return;
        const th = Math.hypot(xi[0], xi[1], xi[2]), R = rodrigues(xi[0], xi[1], xi[2], th);
        const E = new Float32Array([R[0], R[1], R[2], 0, R[3], R[4], R[5], 0, R[6], R[7], R[8], 0, xi[3], xi[4], xi[5], 1]);
        setPose(v, C.mul4(v.M, E));
      });
      }
      // aykırı gözlemleri at (3 turdan sonra, > 4 px)
      if (it === 3) {
        T.forEach((t) => (t.obs = t.obs.filter((o) => { const p = project(V[o.i].Minv, V[o.i], t.X); return p && Math.hypot(p[0] - o.u, p[1] - o.v) < 4; })));
        // izleri uzat: noktayı görmesi gereken diğer fotoğraflarda yamayı ara (uzun iz = sıkı bağ)
        if (opts.extend !== false) {
          const maxAng = ((opts.extendDeg ?? 30) * Math.PI) / 180;
          const cams = V.map((v) => camPos(v.M));
          for (const t of T) {
            if (t.obs.length < 2) continue;
            const r0 = t.obs[0], va = V[r0.i], d0 = sub(cams[r0.i], t.X), n0 = norm(d0), have = new Set(t.obs.map((o) => o.i));
            for (let vi = 0; vi < V.length; vi++) {
              if (have.has(vi)) continue;
              const d1 = sub(cams[vi], t.X), ang = Math.acos(Math.max(-1, Math.min(1, dot(d0, d1) / n0 / norm(d1)))); if (ang > maxAng) continue;
              const vb = V[vi], p = project(vb.Minv, vb, t.X); if (!p || p[0] < 10 || p[1] < 10 || p[0] > vb.w - 10 || p[1] > vb.h - 10) continue;
              const q = refineObs(t, { i: vi }, p[0], p[1]);
              if (q && Math.hypot(q.u - p[0], q.v - p[1]) < 3) t.obs.push(q);
            }
          }
        }
        T = T.filter((t) => t.obs.length >= 2);
        byView.forEach((a) => (a.length = 0)); T.forEach((t, ti) => t.obs.forEach((o, oi) => byView[o.i].push([ti, oi])));
      }
    }
    return { idTracks: T.filter((t) => t.kl).length, trackInfo: T.map((t) => ({ id: t.id || 0, kl: !!t.kl, obs: t.obs.map((o) => [o.i, o.u, o.v]) })), features: feats.reduce((s, F) => s + F.length, 0), pairs, matches, tracks: T.length, obs: T.reduce((s, t) => s + t.obs.length, 0), rmsBefore: rms0, rmsAfter: rms(), points: T.map((t) => t.X), reproj: [].concat(...T.map((t) => t.obs.map((o) => { const p = project(V[o.i].Minv, V[o.i], t.X); return p ? Math.hypot(p[0] - o.u, p[1] - o.v) : 99; }))) };
  }

  // 6×6 doğrusal sistem (Gauss eleme, kısmi pivot)
  function solve6(A, b) {
    const n = 6, M = A.map((row, i) => row.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-12) return null;
      [M[c], M[p]] = [M[p], M[c]];
      for (let r = 0; r < n; r++) if (r !== c) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    return M.map((row, i) => row[n] / row[i]);
  }
  /**
   * Fotoğraf konumu iyileştirme (ICP, nokta→yüzey): görüşün derinlik noktaları, TÜM görüşlerden birleşmiş modelin
   * yüzeyine (TSDF sıfır seviyesi) oturtulur. 6 serbestlik, Huber ağırlıklı Gauss-Newton. Dönüş: yeni M ve kalıntı.
   */
  function refinePose(vol, m, M0, center, opts = {}) {
    const step = opts.step ?? 2, iters = opts.iters ?? 6, huber = opts.huber ?? vol.voxel * 1.5, grad = [0, 0, 0];
    const pts = [];
    for (let r = 0; r < m.h; r += step) for (let c = 0; c < m.w; c += step) {
      const d = m.depth[r * m.w + c]; if (!d) continue;
      pts.push(((c + 0.5 - m.cx) / m.fx) * d, (-(r + 0.5 - m.cy) / m.fy) * d, -d);
    }
    if (pts.length < 300) return { M: M0, n: 0 };
    let M = Float32Array.from(M0), last = null;
    for (let it = 0; it < iters; it++) {
      const A = Array.from({ length: 6 }, () => new Array(6).fill(0)), bv = new Array(6).fill(0);
      let n = 0, sr = 0;
      for (let k = 0; k < pts.length; k += 3) {
        const x = pts[k], y = pts[k + 1], z = pts[k + 2];
        const X = M[0] * x + M[4] * y + M[8] * z + M[12], Y = M[1] * x + M[5] * y + M[9] * z + M[13], Z = M[2] * x + M[6] * y + M[10] * z + M[14];
        const sd = vol.sdfAt(X, Y, Z, grad, opts.minW ?? 1.5);
        if (!isFinite(sd) || Math.abs(sd) > vol.trunc * 0.8) continue;
        const gl = Math.hypot(grad[0], grad[1], grad[2]); if (gl < 1e-6) continue;
        const nx = grad[0] / gl, ny = grad[1] / gl, nz = grad[2] / gl;
        const px = X - center[0], py = Y - center[1], pz = Z - center[2];
        // r(ξ) ≈ sd + (p×n)·ω + n·t
        const J = [py * nz - pz * ny, pz * nx - px * nz, px * ny - py * nx, nx, ny, nz];
        const w = Math.abs(sd) < huber ? 1 : huber / Math.abs(sd);
        for (let i = 0; i < 6; i++) { bv[i] -= w * J[i] * sd; for (let j = 0; j < 6; j++) A[i][j] += w * J[i] * J[j]; }
        n++; sr += Math.abs(sd);
      }
      if (n < 200) break;
      for (let i = 0; i < 6; i++) A[i][i] += 1e-6 * n; // sönümleme
      const xi = solve6(A, bv); if (!xi) break;
      // güncelleme dünyada, nesne merkezi etrafında: M ← T(c)·exp(ξ)·T(−c)·M
      const [wx, wy, wz, tx, ty, tz] = xi, th = Math.hypot(wx, wy, wz);
      const R = rodrigues(wx, wy, wz, th), c = center;
      const tc = [tx + c[0] - (R[0] * c[0] + R[3] * c[1] + R[6] * c[2]), ty + c[1] - (R[1] * c[0] + R[4] * c[1] + R[7] * c[2]), tz + c[2] - (R[2] * c[0] + R[5] * c[1] + R[8] * c[2])];
      const G = new Float32Array([R[0], R[1], R[2], 0, R[3], R[4], R[5], 0, R[6], R[7], R[8], 0, tc[0], tc[1], tc[2], 1]);
      M = C.mul4(G, M);
      last = { n, mean: sr / n };
      if (th < 1e-5 && Math.hypot(tx, ty, tz) < 1e-5) break;
    }
    return { M, n: last ? last.n : 0, resid: last ? last.mean : NaN };
  }
  // Ortak demet ayarı: tüm kameralar ve noktalar aynı anda (Levenberg–Marquardt, Schur tamamlayıcısı).
  // Tek tek kamera düzeltmesi uzun zincirlerde kaymayı dağıtamaz; ortak çözüm hatayı tüm yola yayar.
  function jointBA(V, T, M0, sig, huber, iters, lam0) {
    const nv = V.length, nc = nv * 6, wr = 1 / (sig.R * sig.R), wt = 1 / (sig.T * sig.T), kw = (vi) => (sig.w ? sig.w[vi] : 1); // sig.w: görüş başına öncül ağırlığı
    const priorRes = (vi, M) => { const D = C.mul4(C.invertRigid(M0[vi]), M); return [(D[6] - D[9]) / 2, (D[8] - D[2]) / 2, (D[1] - D[4]) / 2, D[12], D[13], D[14]]; };
    const cost = () => {
      let c = 0;
      for (const t of T) for (const o of t.obs) { const v = V[o.i], p = project(v.Minv, v, t.X); if (!p) { c += huber * 20; continue; } const e = Math.hypot(p[0] - o.u, p[1] - o.v); c += e < huber ? e * e : huber * (2 * e - huber); }
      for (let vi = 0; vi < nv; vi++) { const d = priorRes(vi, V[vi].M); c += kw(vi) * (wr * (d[0] * d[0] + d[1] * d[1] + d[2] * d[2]) + wt * (d[3] * d[3] + d[4] * d[4] + d[5] * d[5])); }
      return c;
    };
    let lam = lam0 ?? 1e-3, cur = cost(), accepted = 0;
    for (let it = 0; it < iters; it++) {
      const S = new Float64Array(nc * nc), g = new Float64Array(nc), info = [];
      for (let vi = 0; vi < nv; vi++) { const d = priorRes(vi, V[vi].M), k = kw(vi), r1 = wr * k, t1 = wt * k; for (let a = 0; a < 3; a++) { S[(vi * 6 + a) * nc + vi * 6 + a] += r1; g[vi * 6 + a] -= r1 * d[a]; S[(vi * 6 + 3 + a) * nc + vi * 6 + 3 + a] += t1; g[vi * 6 + 3 + a] -= t1 * d[3 + a]; } }
      for (const t of T) {
        const Hpp = [0, 0, 0, 0, 0, 0, 0, 0, 0], gp = [0, 0, 0], blocks = [];
        for (const o of t.obs) {
          const v = V[o.i], Mi = v.Minv, p = project(Mi, v, t.X); if (!p) continue;
          const [, , x, y, z] = p, zn = -z, ru = p[0] - o.u, rv = p[1] - o.v, e = Math.hypot(ru, rv), w = e < huber ? 1 : huber / e;
          const Ju = [v.fx / zn, 0, (v.fx * x) / (zn * zn)], Jv = [0, -v.fy / zn, (-v.fy * y) / (zn * zn)];
          const PU = [0, 1, 2].map((j) => Ju[0] * Mi[j * 4] + Ju[1] * Mi[j * 4 + 1] + Ju[2] * Mi[j * 4 + 2]);
          const PV = [0, 1, 2].map((j) => Jv[0] * Mi[j * 4] + Jv[1] * Mi[j * 4 + 1] + Jv[2] * Mi[j * 4 + 2]);
          const Sx = [[0, -z, y], [z, 0, -x], [-y, x, 0]];
          const CU = [0, 1, 2].map((j) => Ju[0] * Sx[0][j] + Ju[1] * Sx[1][j] + Ju[2] * Sx[2][j]).concat([-Ju[0], -Ju[1], -Ju[2]]);
          const CV = [0, 1, 2].map((j) => Jv[0] * Sx[0][j] + Jv[1] * Sx[1][j] + Jv[2] * Sx[2][j]).concat([-Jv[0], -Jv[1], -Jv[2]]);
          const ci = o.i * 6, W = new Float64Array(18);
          for (let a = 0; a < 6; a++) {
            g[ci + a] -= w * (CU[a] * ru + CV[a] * rv);
            for (let b = 0; b < 6; b++) S[(ci + a) * nc + ci + b] += w * (CU[a] * CU[b] + CV[a] * CV[b]);
            for (let b = 0; b < 3; b++) W[a * 3 + b] = w * (CU[a] * PU[b] + CV[a] * PV[b]);
          }
          for (let a = 0; a < 3; a++) { gp[a] -= w * (PU[a] * ru + PV[a] * rv); for (let b = 0; b < 3; b++) Hpp[a * 3 + b] += w * (PU[a] * PU[b] + PV[a] * PV[b]); }
          blocks.push({ ci, W });
        }
        for (let a = 0; a < 3; a++) Hpp[a * 4] = Hpp[a * 4] * (1 + lam) + 1e-9;
        const Pi = inv3(Hpp); if (!Pi) { info.push(null); continue; }
        // W·P⁻¹ (6×3) her blok için
        const WP = blocks.map((B) => { const r = new Float64Array(18); for (let a = 0; a < 6; a++) for (let b = 0; b < 3; b++) r[a * 3 + b] = B.W[a * 3] * Pi[b] + B.W[a * 3 + 1] * Pi[3 + b] + B.W[a * 3 + 2] * Pi[6 + b]; return r; });
        blocks.forEach((A, ia) => {
          const X = WP[ia];
          for (let a = 0; a < 6; a++) g[A.ci + a] -= X[a * 3] * gp[0] + X[a * 3 + 1] * gp[1] + X[a * 3 + 2] * gp[2];
          blocks.forEach((Bk) => { for (let a = 0; a < 6; a++) { const row = (A.ci + a) * nc + Bk.ci; for (let b = 0; b < 6; b++) S[row + b] -= X[a * 3] * Bk.W[b * 3] + X[a * 3 + 1] * Bk.W[b * 3 + 1] + X[a * 3 + 2] * Bk.W[b * 3 + 2]; } });
        });
        info.push({ Pi, gp, blocks });
      }
      for (let k = 0; k < nc; k++) S[k * nc + k] *= 1 + lam;
      const dc = cholSolve(S, g, nc); if (!dc) { lam *= 10; continue; }
      const oldM = V.map((v) => Float32Array.from(v.M)), oldX = T.map((t) => t.X);
      V.forEach((v, vi) => { const xi = dc.subarray(vi * 6, vi * 6 + 6), th = Math.hypot(xi[0], xi[1], xi[2]), R = rodrigues(xi[0], xi[1], xi[2], th); setPose(v, C.mul4(v.M, new Float32Array([R[0], R[1], R[2], 0, R[3], R[4], R[5], 0, R[6], R[7], R[8], 0, xi[3], xi[4], xi[5], 1]))); });
      T.forEach((t, ti) => {
        const I = info[ti]; if (!I) return;
        const r = I.gp.slice();
        for (const B of I.blocks) for (let b = 0; b < 3; b++) for (let a = 0; a < 6; a++) r[b] -= B.W[a * 3 + b] * dc[B.ci + a];
        t.X = [t.X[0] + I.Pi[0] * r[0] + I.Pi[1] * r[1] + I.Pi[2] * r[2], t.X[1] + I.Pi[3] * r[0] + I.Pi[4] * r[1] + I.Pi[5] * r[2], t.X[2] + I.Pi[6] * r[0] + I.Pi[7] * r[1] + I.Pi[8] * r[2]];
      });
      const nw = cost();
      if (nw < cur) { cur = nw; lam = Math.max(1e-7, lam / 4); accepted++; }
      else { V.forEach((v, vi) => setPose(v, oldM[vi])); T.forEach((t, ti) => (t.X = oldX[ti])); lam *= 8; }
    }
    return accepted;
  }
  function inv3(A) {
    const [a, b, c, d, e, f, g, h, i] = A, co0 = e * i - f * h, co1 = f * g - d * i, co2 = d * h - e * g, det = a * co0 + b * co1 + c * co2;
    if (!(Math.abs(det) > 1e-30)) return null; const k = 1 / det;
    return [co0 * k, (c * h - b * i) * k, (b * f - c * e) * k, co1 * k, (a * i - c * g) * k, (c * d - a * f) * k, co2 * k, (b * g - a * h) * k, (a * e - b * d) * k];
  }
  function cholSolve(A, b, n) { // A simetrik pozitif tanımlı (yerinde bozulur)
    for (let j = 0; j < n; j++) {
      let s = A[j * n + j]; for (let k = 0; k < j; k++) s -= A[j * n + k] * A[j * n + k];
      if (!(s > 0)) return null; const d = Math.sqrt(s); A[j * n + j] = d;
      for (let i = j + 1; i < n; i++) { let t = A[i * n + j]; for (let k = 0; k < j; k++) t -= A[i * n + k] * A[j * n + k]; A[i * n + j] = t / d; }
    }
    const y = new Float64Array(n);
    for (let i = 0; i < n; i++) { let t = b[i]; for (let k = 0; k < i; k++) t -= A[i * n + k] * y[k]; y[i] = t / A[i * n + i]; }
    for (let i = n - 1; i >= 0; i--) { let t = y[i]; for (let k = i + 1; k < n; k++) t -= A[k * n + i] * y[k]; y[i] = t / A[i * n + i]; }
    return y;
  }
  function rodrigues(wx, wy, wz, th) { // sütun öncelikli 3×3
    if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const kx = wx / th, ky = wy / th, kz = wz / th, c = Math.cos(th), s = Math.sin(th), v = 1 - c;
    return [c + kx * kx * v, ky * kx * v + kz * s, kz * kx * v - ky * s, kx * ky * v - kz * s, c + ky * ky * v, kz * ky * v + kx * s, kx * kz * v + ky * s, ky * kz * v - kx * s, c + kz * kz * v];
  }
  function fuseMaps(maps, V, B, voxel, confOf) {
    const vol = new C.TSDFVolume({ voxel, trunc: voxel * 4, minDepth: 0.03, maxDepth: B.camDist + B.radius * 1.5, edgeFilter: false, maxWeight: 64 });
    const I4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
    const R2 = (B.radius * 1.15) ** 2, [ox, oy, oz] = B.center;
    let points = 0;
    maps.forEach((m, i) => {
      const { w, h } = m, conf = new Uint8Array(w * h), depth = new Float32Array(w * h), M = m.M;
      for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) {
        const k = r * w + c, d = m.depth[k]; if (!d) continue;
        const xc = ((c + 0.5 - m.cx) / m.fx) * d, yc = (-(r + 0.5 - m.cy) / m.fy) * d, zc = -d;
        const X = M[0] * xc + M[4] * yc + M[8] * zc + M[12] - ox, Y = M[1] * xc + M[5] * yc + M[9] * zc + M[13] - oy, Z = M[2] * xc + M[6] * yc + M[10] * zc + M[14] - oz;
        if (X * X + Y * Y + Z * Z > R2) continue; // nesne küresinin dışı (arka plan)
        depth[k] = d; conf[k] = Math.max(1, Math.round(255 * confOf(i, k))); points++;
      }
      vol.integrate({ depth, conf, minConf: 1, W: w, H: h, T: I4, Tinv: I4, P: C.projFromIntrinsics(w, h, m.fx, m.fy, m.cx, m.cy), M, color: V && V[i] ? V[i].col : null, CW: w, CH: h, colorFlip: true });
    });
    return { vol, points };
  }
  function setPose(v, M) { v.M = Float32Array.from(M); v.Minv = C.invertRigid(v.M); }

  /**
   * opts: width (derinlik haritası genişliği), planes, radius, centerDepths, voxel, progress(msg, frac)
   * Aşamalı süreç (işçide derinlik haritaları birden çok iş parçacığına bölünebilsin diye):
   *   const st = stages(views, opts); st.poses(); const maps = st.depthMaps(); return st.finish(maps);
   * st.mapJobs(): her görüş için { i, nbr, near, far }; depthMapJob(V, job, opts) bir işi hesaplar.
   */
  // görselleştirme: her fotoğrafta görülen noktalar (0..1 koordinat, kimlik, kaç fotoğrafta görüldüğü, kameraya uzaklık mm, kimlikli mi)
  function idViews(ba, Vf) {
    const per = Vf.map(() => []);
    ba.trackInfo.forEach((t, k) => {
      const X = ba.points[k]; if (!X) return;
      for (const [i, u, v] of t.obs) { const c = camPos(Vf[i].M); per[i].push([u / Vf[i].w, v / Vf[i].h, t.id || -(k + 1), t.obs.length, Math.round(norm(sub(X, c)) * 1000), t.kl ? 1 : 0]); }
    });
    return per.map((a) => { a.sort((p, q) => q[3] - p[3]); return a.slice(0, 160).flat(); });
  }
  /** Nesneyi tanı: nesnenin altındaki destek yüzeyini (masa) bul — yukarı bakan en büyük düzlem, tam yatay olması
   *  gerekmez (ARCore yerçekimi yönü 1–2° kayabilir) — düzlemi ve altını at, kalan parçalardan kameraların etrafında
   *  döndüğü merkeze en yakın olanı (ve ona değenleri) tut. Boyutlar düzleme göre (yükseklik = düzlemden). */
  function segmentObject(mesh, B, opts = {}) {
    const { pos, idx } = mesh, nt = idx.length / 3; if (!nt) return null;
    const fc = new Float32Array(nt * 3), fn = new Float32Array(nt * 3), fa = new Float32Array(nt);
    let total = 0;
    for (let t = 0; t < nt; t++) {
      const a = idx[t * 3] * 3, b = idx[t * 3 + 1] * 3, c = idx[t * 3 + 2] * 3;
      const ux = pos[b] - pos[a], uy = pos[b + 1] - pos[a + 1], uz = pos[b + 2] - pos[a + 2], vx = pos[c] - pos[a], vy = pos[c + 1] - pos[a + 1], vz = pos[c + 2] - pos[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx, L = Math.hypot(nx, ny, nz) || 1e-12;
      for (let k = 0; k < 3; k++) fc[t * 3 + k] = (pos[a + k] + pos[b + k] + pos[c + k]) / 3;
      fn[t * 3] = nx / L; fn[t * 3 + 1] = ny / L; fn[t * 3 + 2] = nz / L; fa[t] = L / 2; total += fa[t];
    }
    // 1) kaba: yukarı bakan (±25°) üçgenlerin yükseklik histogramı (1 cm); en büyüğün %35'inden büyük tepelerin, merkezin altındaki en alçağı
    const bin = 0.01, hist = new Map();
    for (let t = 0; t < nt; t++) if (fn[t * 3 + 1] > 0.9) { const k = Math.round(fc[t * 3 + 1] / bin); hist.set(k, (hist.get(k) || 0) + fa[t]); }
    const peaks = [...hist.keys()].map((k) => [k, (hist.get(k - 1) || 0) + hist.get(k) + (hist.get(k + 1) || 0)]).sort((p, q) => q[1] - p[1]);
    if (!peaks.length || peaks[0][1] < total * 0.08) return null; // belirgin yatay yüzey yok: nesne tek başına
    const big = peaks.filter((p) => p[1] >= peaks[0][1] * 0.35 && p[0] * bin < B.center[1]).sort((p, q) => p[0] - q[0]);
    if (!big.length) return null;
    let start = big[0][0] * bin;
    const hint = opts.supportY; // ARCore'un bulduğu masa düzlemi (varsa)
    if (hint != null && isFinite(hint)) { const near = big.slice().sort((p, q) => Math.abs(p[0] * bin - hint) - Math.abs(q[0] * bin - hint))[0]; if (Math.abs(near[0] * bin - hint) < 0.03) start = near[0] * bin; }
    // 2) ince: düzlemi alan ağırlıklı en küçük karelerle oturt (normal + uzaklık), bandı daraltarak (2 cm → 4 mm)
    let N = [0, 1, 0], d = -start;
    const inBand = (t, band) => fn[t * 3] * N[0] + fn[t * 3 + 1] * N[1] + fn[t * 3 + 2] * N[2] >= 0.9 && Math.abs(N[0] * fc[t * 3] + N[1] * fc[t * 3 + 1] + N[2] * fc[t * 3 + 2] + d) <= band;
    for (const band of [0.02, 0.01, 0.006, 0.004]) {
      const m = [0, 0, 0]; let w = 0;
      for (let t = 0; t < nt; t++) if (inBand(t, band)) { const q = fa[t]; w += q; m[0] += q * fc[t * 3]; m[1] += q * fc[t * 3 + 1]; m[2] += q * fc[t * 3 + 2]; }
      if (w <= 0) return null;
      const c = m.map((v) => v / w), M = [0, 0, 0, 0, 0, 0, 0, 0, 0];
      for (let t = 0; t < nt; t++) if (inBand(t, band)) { const q = fa[t], v = [fc[t * 3] - c[0], fc[t * 3 + 1] - c[1], fc[t * 3 + 2] - c[2]]; for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) M[i * 3 + j] += q * v[i] * v[j]; }
      // en küçük özdeğerin özvektörü: (M + εI)⁻¹ ile ters kuvvet yöntemi
      const tr = M[0] + M[4] + M[8], Mi = inv3(M.map((v, k) => v + (k % 4 === 0 ? tr * 1e-6 : 0))); if (!Mi) break;
      let n = N.slice(); for (let it = 0; it < 30; it++) { const q = [Mi[0] * n[0] + Mi[1] * n[1] + Mi[2] * n[2], Mi[3] * n[0] + Mi[4] * n[1] + Mi[5] * n[2], Mi[6] * n[0] + Mi[7] * n[1] + Mi[8] * n[2]], L = Math.hypot(...q); n = q.map((v) => v / L); }
      if (n[1] < 0) n = n.map((v) => -v);
      if (n[1] < 0.95) break; // 18°'den eğik: masa değil
      N = n; d = -(N[0] * c[0] + N[1] * c[1] + N[2] * c[2]);
    }
    const sd = (o) => N[0] * pos[o] + N[1] * pos[o + 1] + N[2] * pos[o + 2] + d, gap = opts.planeGap ?? 0.003;
    // 3) düzlemin üstünde kalan üçgenler, köşe paylaşımıyla bileşenlere (birleşim-bul)
    const nv = mesh.vcount, par = new Int32Array(nv).map((_, i) => i), find = (x) => { while (par[x] !== x) x = par[x] = par[par[x]]; return x; };
    const keepT = new Uint8Array(nt);
    for (let t = 0; t < nt; t++) {
      const a = idx[t * 3], b = idx[t * 3 + 1], c = idx[t * 3 + 2];
      if (sd(a * 3) < gap && sd(b * 3) < gap && sd(c * 3) < gap) continue;
      keepT[t] = 1; const ra = find(a); par[find(b)] = ra; par[find(c)] = ra;
    }
    // düzlem çerçevesi: e1, e2 yatay, N yukarı
    const e1 = norm3([1 - N[0] * N[0], -N[0] * N[1], -N[0] * N[2]]), e2 = [N[1] * e1[2] - N[2] * e1[1], N[2] * e1[0] - N[0] * e1[2], N[0] * e1[1] - N[1] * e1[0]];
    const toP = (o) => [e1[0] * pos[o] + e1[1] * pos[o + 1] + e1[2] * pos[o + 2], sd(o), e2[0] * pos[o] + e2[1] * pos[o + 1] + e2[2] * pos[o + 2]];
    const cP = [e1[0] * B.center[0] + e1[1] * B.center[1] + e1[2] * B.center[2], 0, e2[0] * B.center[0] + e2[1] * B.center[1] + e2[2] * B.center[2]];
    const comps = new Map();
    for (let t = 0; t < nt; t++) if (keepT[t]) {
      const r = find(idx[t * 3]); let q = comps.get(r); if (!q) comps.set(r, (q = { n: 0, lo: [1e9, 1e9, 1e9], hi: [-1e9, -1e9, -1e9], c: [0, 0, 0] }));
      q.n++; for (let j = 0; j < 3; j++) { const P = toP(idx[t * 3 + j] * 3); for (let a = 0; a < 3; a++) { if (P[a] < q.lo[a]) q.lo[a] = P[a]; if (P[a] > q.hi[a]) q.hi[a] = P[a]; q.c[a] += P[a] / 3; } }
    }
    if (!comps.size) return null;
    // nesne: masaya değen (alt ucu düzlemin 3 cm yakınında), yeterince büyük, merkeze yatayda en yakın parça; ona değen/üstündeki parçalar da
    const list = [...comps.entries()].map(([r, q]) => { q.c = q.c.map((x) => x / q.n); q.r = r; q.d = Math.hypot(q.c[0] - cP[0], q.c[2] - cP[2]); return q; });
    const maxN = Math.max(...list.map((q) => q.n));
    const main = list.filter((q) => q.n >= Math.max(30, maxN * 0.05) && q.lo[1] < 0.03).sort((p, q) => p.d - q.d)[0] || list.sort((p, q) => p.d - q.d)[0];
    const mg = 0.02, keepR = new Set([main.r]);
    for (const q of list) if (q !== main && q.n >= 20 && q.lo[0] < main.hi[0] + mg && q.hi[0] > main.lo[0] - mg && q.lo[2] < main.hi[2] + mg && q.hi[2] > main.lo[2] - mg && q.lo[1] < main.hi[1] + mg) keepR.add(q.r);
    const map = new Int32Array(nv).fill(-1), P = [], PP = [], Nn = [], Cc = [], I = [], lo = [1e9, 1e9, 1e9], hi = [-1e9, -1e9, -1e9];
    for (let t = 0; t < nt; t++) {
      if (!keepT[t] || !keepR.has(find(idx[t * 3]))) continue;
      for (let j = 0; j < 3; j++) {
        const v = idx[t * 3 + j];
        if (map[v] < 0) {
          map[v] = P.length / 3; P.push(pos[v * 3], pos[v * 3 + 1], pos[v * 3 + 2]);
          if (mesh.nor) Nn.push(mesh.nor[v * 3], mesh.nor[v * 3 + 1], mesh.nor[v * 3 + 2]);
          if (mesh.col) Cc.push(mesh.col[v * 3], mesh.col[v * 3 + 1], mesh.col[v * 3 + 2]);
          const q = toP(v * 3); PP.push(q[0], q[1], q[2]); for (let a = 0; a < 3; a++) { lo[a] = Math.min(lo[a], q[a]); hi[a] = Math.max(hi[a], q[a]); }
        }
        I.push(map[v]);
      }
    }
    const out = { pos: new Float32Array(P), nor: new Float32Array(Nn), col: new Uint8Array(Cc), idx: new Uint32Array(I), vcount: P.length / 3, tcount: I.length / 3, colored: mesh.colored };
    // yatay boyut: masaya değdiği yerdeki yumuşak eteği (birleştirme izi) saymamak için 1 cm'den yüksek köşelerden
    const hcut = Math.min(0.01, hi[1] * 0.2), hl = [1e9, 1e9], hh = [-1e9, -1e9];
    for (let k = 0; k < PP.length; k += 3) if (PP[k + 1] > hcut) { hl[0] = Math.min(hl[0], PP[k]); hh[0] = Math.max(hh[0], PP[k]); hl[1] = Math.min(hl[1], PP[k + 2]); hh[1] = Math.max(hh[1], PP[k + 2]); }
    if (hh[0] > hl[0]) { lo[0] = hl[0]; hi[0] = hh[0]; lo[2] = hl[1]; hi[2] = hh[1]; }
    lo[1] = 0; // nesne masaya oturur: yükseklik düzlemden
    return { mesh: out, plane: [N[0], N[1], N[2], d], planeY: -d / N[1], tiltDeg: (Math.acos(Math.min(1, N[1])) * 180) / Math.PI, size: [hi[0] - lo[0], hi[1] - lo[1], hi[2] - lo[2]], parts: keepR.size, removedTris: nt - out.tcount };
  }
  function stages(views, opts = {}) {
    const prog = opts.progress || (() => {});
    const t0 = Date.now();
    const B = objectBounds(views, opts);
    const width = opts.width ?? 256;
    prog("Fotoğraflar hazırlanıyor", 0);
    const V = views.map((v) => makeView(v.rgba, v.W, v.H, v, v.M, width));
    let poseStats = null, tPose = 0, tDepth = 0, nbr = null;
    const st = {
      B, V, t0,
      // 1) Fotoğraf konumları: öznitelik noktaları eşleştirilir, demet ayarıyla pozlar düzeltilir (noktalar modele girmez)
      poses() {
        if (opts.refinePoses !== false) {
          prog("Fotoğraf konumları: noktalar eşleştiriliyor", 0.03);
          const fw = Math.min(opts.featureWidth ?? 640, views[0].W);
          const Vf = views.map((v) => makeView(v.rgba, v.W, v.H, v, v.M, fw));
          const before = views.map((v) => Float32Array.from(v.M));
          // telefonun kimlikli izleri (KLT): her fotoğrafın kendi piksel ölçeğinden eşleştirme ölçeğine
          if (opts.idTracks) opts = Object.assign({}, opts, { idTracks: opts.idTracks.map((t) => ({ id: t.id, obs: t.obs.filter((o) => Vf[o.i]).map((o) => { const k = Vf[o.i].w / views[o.i].W; return { i: o.i, u: o.u * k, v: o.v * k }; }) })) });
          // iki tur: önce gevşek eşikler (ARCore hatası büyükse de eşleşsin), sonra düzelmiş konumlarla sıkı
          if (opts.loosePass !== false) bundleAdjust(Vf, B, Object.assign({}, opts, { epiTol: (10 * fw) / 640, gatePx: 5 }));
          prog("Fotoğraf konumları: ince ayar", 0.06);
          let ba = bundleAdjust(Vf, B, opts);
          // güvenlik: eşleşme çok azsa ya da düzeltme yansıtma hatasını büyüttüyse ARCore konumlarına dön
          if (ba.tracks < (opts.minTracks ?? 40) || !(ba.rmsAfter <= ba.rmsBefore * 1.05)) {
            Vf.forEach((v, i) => setPose(v, before[i])); ba = Object.assign(ba, { reverted: true });
          }
          // nesne küresi: eşleşen noktaların çoğunu kapsayacak kadar (masa vb. dahil), ama kameralara değmeyecek kadar
          if (!opts.radius && ba.points.length >= 30) {
            const ds = ba.points.map((X) => norm(sub(X, B.center))).sort((a, b) => a - b);
            const r = Math.min(B.camDist * 0.85, Math.max(0.04, ds[Math.floor(ds.length * 0.8)] * 1.1));
            B.radius0 = B.radius; B.radius = r;
          }
          // her fotoğrafın derinlik arama aralığı: o fotoğrafta görünen eşleşen noktaların derinliğinden (COLMAP gibi)
          if (ba.points.length >= 30) {
            B.ranges = V.map((v) => {
              const zs = [], Mi = C.invertRigid(Vf[V.indexOf(v)].M), vf = Vf[V.indexOf(v)];
              for (const X of ba.points) { const p = project(Mi, vf, X); if (p && p[0] >= 0 && p[1] >= 0 && p[0] < vf.w && p[1] < vf.h) zs.push(-p[4]); }
              if (zs.length < 20) return null;
              zs.sort((a, b) => a - b);
              return [zs[Math.floor(zs.length * 0.02)] * 0.9, zs[Math.floor(zs.length * 0.98)] * 1.1];
            });
          }
          if (opts.onStage) {
            const step = Math.max(1, Math.floor(ba.points.length / 4000)), P = [];
            for (let i = 0; i < ba.points.length; i += step) P.push(ba.points[i][0], ba.points[i][1], ba.points[i][2]);
            opts.onStage("poses", { poses: Vf.map((v) => Array.from(v.M)), before: before.map((M) => Array.from(M)), points: P, center: B.center, radius: B.radius, tracks: ba.tracks, rmsBefore: ba.rmsBefore, rmsAfter: ba.rmsAfter, reverted: !!ba.reverted, idTracks: ba.idTracks, views: idViews(ba, Vf) });
          }
          const moves = Vf.map((v, i) => 1000 * Math.hypot(v.M[12] - before[i][12], v.M[13] - before[i][13], v.M[14] - before[i][14])).sort((a, b) => a - b);
          Vf.forEach((v, i) => setPose(V[i], v.M));
          delete ba.reproj;
          poseStats = Object.assign({ medianMoveMm: moves[moves.length >> 1], maxMoveMm: moves[moves.length - 1] }, ba, { points: ba.points.length, trackInfo: undefined, reproj: undefined });
          opts.onPoses && opts.onPoses(V.map((v) => v.M));
        }
        else if (opts.onStage) opts.onStage("poses", { poses: V.map((v) => Array.from(v.M)), before: null, points: [], center: B.center, radius: B.radius, tracks: 0 });
        tPose = Date.now() - t0;
        return poseStats;
      },
      mapJobs() {
        nbr = pickNeighbors(V, B.center, opts.neighbors ?? 4);
        return V.map((ref, i) => {
          const dc = norm(sub(camPos(ref.M), B.center)); let near = Math.max(0.05, dc - B.radius), far = dc + B.radius;
          const r = B.ranges && B.ranges[i]; if (r && r[1] > r[0]) { near = Math.max(near, r[0]); far = Math.min(far, r[1]); if (far - near < 0.02) { near = Math.max(0.05, near - 0.01); far += 0.01; } }
          return { i, nbr: nbr[i], near, far };
        });
      },
      // 2) Ayrıntılı derinlik haritaları ("kabartma"), iyileştirilmiş konumlarla
      depthMaps() {
        const jobs = st.mapJobs(), from = opts.refinePoses !== false ? 0.15 : 0.02;
        return jobs.map((j, k) => { prog(`Derinlik haritası ${k + 1}/${jobs.length}`, from + ((0.82 - from) * (k + 0.5)) / jobs.length); const m = depthMapJob(V, j, opts); if (opts.onStage) opts.onStage("relief", reliefOf(m, V[j.i], j.i)); return m; });
      },
      // 3–5) birbirine benzeyenler birleşir → mesh → fotoğraflardan renk
      finish(maps) {
        tDepth = Date.now() - t0 - tPose;
        if (!nbr) nbr = pickNeighbors(V, B.center, opts.neighbors ?? 4);
        prog("Tutarlı derinlikler birleştiriliyor", 0.82);
        const consNbr = pickNeighbors(V, B.center, opts.consistNeighbors ?? 6, 3, 45, 15);
        const good = filterConsistent(maps, consNbr, opts);
        if (opts.onStage) opts.onStage("consistent", { kept: good.reduce((a, m) => a + m.kept, 0), total: good.reduce((a, m) => a + m.total, 0) });
        // ayrıntı: derinlik haritası pikselinin nesne üstündeki büyüklüğü kadar (kamera uzaklığına bağlı, küreye değil)
        const voxel = opts.voxel || Math.max(0.0008, Math.min(B.radius / 60, (B.camDist * 0.7) / V[0].fx));
        const { vol, points } = fuseMaps(good, V, B, voxel, (i, k) => maps[i].conf[k]);
        prog("Model çıkarılıyor", 0.9);
        const mesh = vol.extractMesh({ minWeight: opts.minWeight ?? 1.5, minComponent: opts.minComponent ?? 200 });
        prog("Fotoğraflardan renk", 0.95);
        const cviews = views.map((v, i) => Object.assign({}, v, { M: V[i].M }));
        if (mesh.vcount) colorize(mesh, cviews, good, opts);
        const object = opts.segment !== false && mesh.vcount ? segmentObject(mesh, B, opts) : null;
        if (object && opts.onStage) opts.onStage("object", { planeY: object.planeY, size: object.size, tris: object.mesh.tcount, removed: object.removedTris });
        return { mesh, object, bounds: B, voxel, maps: good, neighbors: nbr, poses: V.map((v) => v.M), stats: { views: views.length, width, planes: opts.planes ?? 96, points, pose: poseStats, msPose: tPose, msDepth: tDepth, ms: Date.now() - t0, kept: good.reduce((s, m) => s + m.kept, 0), total: good.reduce((s, m) => s + m.total, 0) } };
      },
    };
    return st;
  }
  /** Görselleştirme: bir derinlik haritasının ("kabartma") seyrek renkli 3D noktaları ve küçük derinlik resmi. */
  function reliefOf(m, v, i, maxPts = 2500) {
    const { w, h, depth, M } = m, n = w * h;
    let cnt = 0, lo = Infinity, hi = 0; for (let k = 0; k < n; k++) if (depth[k] > 0) { cnt++; if (depth[k] < lo) lo = depth[k]; if (depth[k] > hi) hi = depth[k]; }
    const step = Math.max(1, Math.round(Math.sqrt(cnt / maxPts))), pts = [], col = [];
    for (let r = 0; r < h; r += step) for (let c = 0; c < w; c += step) {
      const d = depth[r * w + c]; if (!(d > 0)) continue;
      const xc = ((c + 0.5 - m.cx) / m.fx) * d, yc = (-(r + 0.5 - m.cy) / m.fy) * d, zc = -d;
      pts.push(M[0] * xc + M[4] * yc + M[8] * zc + M[12], M[1] * xc + M[5] * yc + M[9] * zc + M[13], M[2] * xc + M[6] * yc + M[10] * zc + M[14]);
      const o = (r * w + c) * 4; col.push(v.col[o], v.col[o + 1], v.col[o + 2]);
    }
    // derinlik resmi: yakın = açık, boş = siyah (w×h, gri)
    const img = new Uint8Array(n), sp = Math.max(1e-6, hi - lo);
    for (let k = 0; k < n; k++) img[k] = depth[k] > 0 ? 40 + Math.round((215 * (hi - depth[k])) / sp) : 0;
    return { i, pts: new Float32Array(pts), col: new Uint8Array(col), img, w, h, filled: cnt / n };
  }
  function depthMapJob(V, job, opts = {}) {
    const ref = V[job.i];
    if (!job.nbr.length) return { depth: new Float32Array(ref.w * ref.h), conf: new Float32Array(ref.w * ref.h), w: ref.w, h: ref.h, fx: ref.fx, fy: ref.fy, cx: ref.cx, cy: ref.cy, M: ref.M, Minv: ref.Minv };
    return depthMap(ref, job.nbr.map((j) => V[j]), job.near, job.far, opts);
  }
  /** Tam süreç (eşzamanlı). views: [{ rgba, W, H, fx, fy, cx, cy, M }] (tam çözünürlüklü foto, satır 0 = üst). */
  function reconstruct(views, opts = {}) {
    const st = stages(views, opts);
    st.poses();
    return st.finish(st.depthMaps());
  }

  /**
   * Köşe renkleri tam çözünürlüklü fotoğraflardan: her köşe, görünür olduğu (derinlik haritasıyla sınanır) ve
   * yüzeyi en dik gören fotoğraflardan ağırlıklı alınır (ağırlık = cos⁴ → en iyi bakış baskın, dikişler yumuşak).
   */
  function colorize(mesh, views, maps, opts = {}) {
    const n = mesh.vcount, acc = new Float32Array(n * 3), wsum = new Float32Array(n);
    const tol = opts.visTol ?? 0.01;
    views.forEach((v, vi) => {
      const m = maps[vi], Mi = m.Minv, cp = camPos(v.M), { rgba, W, H } = v;
      for (let k = 0; k < n; k++) {
        const X = mesh.pos[k * 3], Y = mesh.pos[k * 3 + 1], Z = mesh.pos[k * 3 + 2];
        const x = Mi[0] * X + Mi[4] * Y + Mi[8] * Z + Mi[12], y = Mi[1] * X + Mi[5] * Y + Mi[9] * Z + Mi[13], z = Mi[2] * X + Mi[6] * Y + Mi[10] * Z + Mi[14];
        if (z > -1e-3) continue;
        const dz = -z;
        // görünürlük: derinlik haritasında bu pikselde daha yakın bir yüzey var mı?
        const um = Math.floor(m.fx * (x / dz) + m.cx), vm = Math.floor(m.cy - m.fy * (y / dz));
        if (um < 0 || vm < 0 || um >= m.w || vm >= m.h) continue;
        const md = m.depth[vm * m.w + um];
        if (md && md < dz - Math.max(tol * dz, 0.004)) continue;
        // yüzeye bakış açısı
        const vx = cp[0] - X, vy = cp[1] - Y, vz = cp[2] - Z, vl = Math.hypot(vx, vy, vz);
        const cos = (mesh.nor[k * 3] * vx + mesh.nor[k * 3 + 1] * vy + mesh.nor[k * 3 + 2] * vz) / vl;
        if (cos <= 0.1) continue;
        const u = v.fx * (x / dz) + v.cx - 0.5, w = v.cy - v.fy * (y / dz) - 0.5;
        if (u < 0 || w < 0 || u >= W - 1 || w >= H - 1) continue;
        const x0 = u | 0, y0 = w | 0, fu = u - x0, fv = w - y0, o = (y0 * W + x0) * 4, o2 = o + W * 4;
        const wt = cos * cos * cos * cos * (md ? 1 : 0.3);
        for (let ch = 0; ch < 3; ch++) {
          const c = (rgba[o + ch] * (1 - fu) + rgba[o + 4 + ch] * fu) * (1 - fv) + (rgba[o2 + ch] * (1 - fu) + rgba[o2 + 4 + ch] * fu) * fv;
          acc[k * 3 + ch] += wt * c;
        }
        wsum[k] += wt;
      }
    });
    let colored = 0;
    for (let k = 0; k < n; k++) if (wsum[k] > 0) { colored++; for (let ch = 0; ch < 3; ch++) mesh.col[k * 3 + ch] = Math.round(acc[k * 3 + ch] / wsum[k]); }
    mesh.colored = colored;
    return mesh;
  }

  /** OBJ (köşe renkli) dışa aktarım */
  function toOBJ(mesh) {
    const L = ["# RoomScan3D nesne modeli (köşe renkli)"];
    for (let i = 0; i < mesh.vcount; i++) L.push(`v ${mesh.pos[i * 3].toFixed(5)} ${mesh.pos[i * 3 + 1].toFixed(5)} ${mesh.pos[i * 3 + 2].toFixed(5)} ${(mesh.col[i * 3] / 255).toFixed(3)} ${(mesh.col[i * 3 + 1] / 255).toFixed(3)} ${(mesh.col[i * 3 + 2] / 255).toFixed(3)}`);
    for (let i = 0; i < mesh.vcount; i++) L.push(`vn ${mesh.nor[i * 3].toFixed(4)} ${mesh.nor[i * 3 + 1].toFixed(4)} ${mesh.nor[i * 3 + 2].toFixed(4)}`);
    for (let t = 0; t < mesh.tcount; t++) { const a = mesh.idx[t * 3] + 1, b = mesh.idx[t * 3 + 1] + 1, c = mesh.idx[t * 3 + 2] + 1; L.push(`f ${a}//${a} ${b}//${b} ${c}//${c}`); }
    return L.join("\n") + "\n";
  }

  return { stages, segmentObject, jointBA, project, triangulate2, depthMapJob, reliefOf, setPose, objectBounds, makeView, pickNeighbors, depthMap, filterConsistent, reconstruct, refinePose, bundleAdjust, harris, lkRefine, lkAffine, predictAffine, colorize, toOBJ, boxSum };
});
