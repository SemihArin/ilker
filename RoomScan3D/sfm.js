// RoomScan 3D — ARCore'suz tarama: hareketten yapı (Structure from Motion, SfM).
// Telefon yalnızca kamera görüntüsü, kimlikli noktalar (KLT), odak mesafesi ve yerçekimi yönü kaydeder.
// Fotoğraf konumları tamamen görüntüden bulunur:
//   1) başlangıç çifti: yeterli bakış farkı olan iki fotoğraf, esas matris (8 nokta + RANSAC), dört çözümden
//      noktaları iki kameranın da önüne koyan seçilir
//   2) sırayla her fotoğraf: bilinen 3B noktalara göre konum (PnP, sağlam Gauss-Newton), yeni noktalar üçgenlenir
//   3) ara ara ve sonda ortak demet ayarı (tüm kameralar + noktalar, mvs.js jointBA)
//   4) yukarı yön: yerçekimi sensörü (tutarsızsa en büyük düzlem); ölçek: odak mesafesi (kalibre mercekte)
// Koordinat kuralı mvs.js ile aynı: M kamera→dünya, sütun öncelikli; kamera +X sağ, +Y yukarı, −Z ileri.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory(require("./scan-core.js"), require("./mvs.js"));
  else root.SFM = factory(root.ScanCore, root.MVS);
})(typeof self !== "undefined" ? self : this, function (C, MVS) {
  "use strict";
  const dot = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const cross = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
  const nrm = (a) => Math.hypot(a[0], a[1], a[2]);
  const unit = (a) => { const n = nrm(a) || 1; return [a[0] / n, a[1] / n, a[2] / n]; };
  // satır öncelikli 3×3
  const mm3 = (A, B) => { const R = new Array(9); for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) R[r * 3 + c] = A[r * 3] * B[c] + A[r * 3 + 1] * B[3 + c] + A[r * 3 + 2] * B[6 + c]; return R; };
  const tr3 = (A) => [A[0], A[3], A[6], A[1], A[4], A[7], A[2], A[5], A[8]];
  const mv3 = (A, v) => [A[0] * v[0] + A[1] * v[1] + A[2] * v[2], A[3] * v[0] + A[4] * v[1] + A[5] * v[2], A[6] * v[0] + A[7] * v[1] + A[8] * v[2]];
  const det3 = (A) => A[0] * (A[4] * A[8] - A[5] * A[7]) - A[1] * (A[3] * A[8] - A[5] * A[6]) + A[2] * (A[3] * A[7] - A[4] * A[6]);
  // kamera→dünya (R satır öncelikli, sütunları kamera eksenleri) → 4×4 sütun öncelikli
  const toM = (R, t) => Float32Array.from([R[0], R[3], R[6], 0, R[1], R[4], R[7], 0, R[2], R[5], R[8], 0, t[0], t[1], t[2], 1]);
  const fromM = (M) => ({ R: [M[0], M[4], M[8], M[1], M[5], M[9], M[2], M[6], M[10]], t: [M[12], M[13], M[14]] });

  /** Simetrik n×n Jacobi özdeğer ayrışımı → { val, vec } (vec[k] = k. özvektör) */
  function eigSym(A0, n) {
    const A = Float64Array.from(A0), V = new Float64Array(n * n); for (let i = 0; i < n; i++) V[i * n + i] = 1;
    for (let sweep = 0; sweep < 60; sweep++) {
      let off = 0; for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) off += A[p * n + q] * A[p * n + q];
      if (off < 1e-22) break;
      for (let p = 0; p < n; p++) for (let q = p + 1; q < n; q++) {
        const apq = A[p * n + q]; if (Math.abs(apq) < 1e-30) continue;
        const th = (A[q * n + q] - A[p * n + p]) / (2 * apq), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
        for (let k = 0; k < n; k++) { const akp = A[k * n + p], akq = A[k * n + q]; A[k * n + p] = c * akp - s * akq; A[k * n + q] = s * akp + c * akq; }
        for (let k = 0; k < n; k++) { const apk = A[p * n + k], aqk = A[q * n + k]; A[p * n + k] = c * apk - s * aqk; A[q * n + k] = s * apk + c * aqk; }
        for (let k = 0; k < n; k++) { const vkp = V[k * n + p], vkq = V[k * n + q]; V[k * n + p] = c * vkp - s * vkq; V[k * n + q] = s * vkp + c * vkq; }
      }
    }
    const val = [], vec = []; for (let i = 0; i < n; i++) { val.push(A[i * n + i]); const v = []; for (let k = 0; k < n; k++) v.push(V[k * n + i]); vec.push(v); }
    return { val, vec };
  }
  /** 3×3 tekil değer ayrışımı: A = U diag(s) Vᵀ (s azalan) */
  function svd3(A) {
    const { val, vec } = eigSym(mm3(tr3(A), A), 3);
    const ord = [0, 1, 2].sort((a, b) => val[b] - val[a]), s = ord.map((i) => Math.sqrt(Math.max(0, val[i])));
    const Vc = ord.map((i) => vec[i]); // sütunlar
    const U = [];
    for (let k = 0; k < 2; k++) { const u = mv3(A, Vc[k]); U.push(s[k] > 1e-12 ? u.map((x) => x / s[k]) : [0, 0, 0]); }
    U[0] = unit(U[0]); U[1] = unit(cross(cross(U[0], U[1]), U[0])); U.push(cross(U[0], U[1]));
    const Vc2 = Vc.slice(); Vc2[2] = cross(Vc2[0], Vc2[1]);
    const col = (cols) => [cols[0][0], cols[1][0], cols[2][0], cols[0][1], cols[1][1], cols[2][1], cols[0][2], cols[1][2], cols[2][2]];
    return { U: col(U), s, V: col(Vc2) };
  }

  const bearing = (v, u, w) => [(u - v.cx) / v.fx, -(w - v.cy) / v.fy, -1];
  /** 8 nokta (normalize ışınlarla) → esas matris; E[r*3+c], b2ᵀ E b1 = 0 */
  function eightPoint(P) {
    const AtA = new Float64Array(81);
    for (const [a, b] of P) {
      const row = [b[0] * a[0], b[0] * a[1], b[0] * a[2], b[1] * a[0], b[1] * a[1], b[1] * a[2], b[2] * a[0], b[2] * a[1], b[2] * a[2]];
      for (let i = 0; i < 9; i++) for (let j = 0; j < 9; j++) AtA[i * 9 + j] += row[i] * row[j];
    }
    const { val, vec } = eigSym(AtA, 9); let k = 0; for (let i = 1; i < 9; i++) if (val[i] < val[k]) k = i;
    const { U, V } = svd3(vec[k]);
    return mm3(mm3(U, [1, 0, 0, 0, 1, 0, 0, 0, 0]), tr3(V));
  }
  const sampson = (E, a, b) => {
    const Ea = mv3(E, a), Etb = mv3(tr3(E), b), e = dot(b, Ea);
    return (e * e) / (Ea[0] * Ea[0] + Ea[1] * Ea[1] + Etb[0] * Etb[0] + Etb[1] * Etb[1] + 1e-30);
  };
  /** iki ışından derinlikler: x1 = l1 a (kamera 1), x2 = R x1 + t = l2 b; en küçük kareler */
  function depths(R, t, a, b) {
    const Ra = mv3(R, a); // l1 Ra − l2 b = −t
    const A11 = dot(Ra, Ra), A12 = -dot(Ra, b), A22 = dot(b, b), r1 = -dot(Ra, t), r2 = dot(b, t), D = A11 * A22 - A12 * A12;
    if (Math.abs(D) < 1e-12) return null;
    return [(r1 * A22 - A12 * r2) / D, (A11 * r2 - A12 * r1) / D];
  }
  /** esas matris RANSAC + ayrışım: kamera 2'nin kamera 1'e göre R, t (|t| = 1) ve iç eşleşmeler */
  function relativePose(P, thr, rng, iters = 400) {
    if (P.length < 12) return null;
    let best = null, bestN = 0;
    const thr2 = thr * thr;
    for (let it = 0; it < iters; it++) {
      const S = []; const used = new Set(); while (S.length < 8) { const k = Math.floor(rng() * P.length); if (!used.has(k)) { used.add(k); S.push(P[k]); } }
      const E = eightPoint(S); let n = 0; for (const p of P) if (sampson(E, p[0], p[1]) < thr2) n++;
      if (n > bestN) { bestN = n; best = E; }
    }
    if (!best) return null;
    let inl = P.filter((p) => sampson(best, p[0], p[1]) < thr2);
    let E = eightPoint(inl); inl = P.filter((p) => sampson(E, p[0], p[1]) < thr2);
    if (inl.length >= 8) E = eightPoint(inl);
    const { U, V } = svd3(E), W = [0, -1, 0, 1, 0, 0, 0, 0, 1];
    let Ra = mm3(mm3(U, W), tr3(V)), Rb = mm3(mm3(U, tr3(W)), tr3(V));
    if (det3(Ra) < 0) Ra = Ra.map((x) => -x); if (det3(Rb) < 0) Rb = Rb.map((x) => -x);
    const u3 = [U[2], U[5], U[8]];
    let sel = null, selN = -1;
    for (const R of [Ra, Rb]) for (const sg of [1, -1]) {
      const t = u3.map((x) => x * sg); let n = 0;
      for (const p of inl) { const d = depths(R, t, p[0], p[1]); if (d && d[0] > 0 && d[1] > 0) n++; }
      if (n > selN) { selN = n; sel = { R, t }; }
    }
    return { R: sel.R, t: sel.t, inliers: inl, front: selN };
  }

  /** sağlam konum (PnP): bilinen 3B noktalar + pikseller; başlangıç M0'dan Gauss-Newton (Huber), aykırıları at */
  function solvePnP(v, M0, corr, huber = 1.5, pxk = 1) {
    let M = Float32Array.from(M0), use = corr.slice();
    for (let round = 0; round < 3; round++) {
      for (let it = 0; it < 12; it++) {
        const Mi = C.invertRigid(M), A = Array.from({ length: 6 }, () => new Array(6).fill(0)), g = new Array(6).fill(0); let n = 0;
        for (const c of use) {
          const p = MVS.project(Mi, v, c.X); if (!p) continue;
          const [, , x, y, z] = p, zn = -z, ru = p[0] - c.u, rv = p[1] - c.v, e = Math.hypot(ru, rv), w = e < huber ? 1 : huber / e;
          const Ju = [v.fx / zn, 0, (v.fx * x) / (zn * zn)], Jv = [0, -v.fy / zn, (-v.fy * y) / (zn * zn)];
          const Sx = [[0, -z, y], [z, 0, -x], [-y, x, 0]];
          const JU = [0, 1, 2].map((j) => Ju[0] * Sx[0][j] + Ju[1] * Sx[1][j] + Ju[2] * Sx[2][j]).concat([-Ju[0], -Ju[1], -Ju[2]]);
          const JV = [0, 1, 2].map((j) => Jv[0] * Sx[0][j] + Jv[1] * Sx[1][j] + Jv[2] * Sx[2][j]).concat([-Jv[0], -Jv[1], -Jv[2]]);
          for (let a = 0; a < 6; a++) { g[a] -= w * (JU[a] * ru + JV[a] * rv); for (let b = 0; b < 6; b++) A[a][b] += w * (JU[a] * JU[b] + JV[a] * JV[b]); }
          n++;
        }
        if (n < 6) return null;
        for (let a = 0; a < 6; a++) A[a][a] = A[a][a] * 1.001 + 1e-9;
        const xi = solveN(A, g); if (!xi) return null;
        const th = Math.hypot(xi[0], xi[1], xi[2]), R = rod(xi[0], xi[1], xi[2], th);
        M = C.mul4(M, Float32Array.from([R[0], R[1], R[2], 0, R[3], R[4], R[5], 0, R[6], R[7], R[8], 0, xi[3], xi[4], xi[5], 1]));
        if (th < 1e-7 && Math.hypot(xi[3], xi[4], xi[5]) < 1e-7) break;
      }
      const Mi = C.invertRigid(M), lim = [8, 4, 3][round] * pxk;
      use = corr.filter((c) => { const p = MVS.project(Mi, v, c.X); return p && Math.hypot(p[0] - c.u, p[1] - c.v) < lim; });
      if (use.length < 10) return null;
    }
    const Mi = C.invertRigid(M); let s = 0; for (const c of use) { const p = MVS.project(Mi, v, c.X); s += (p[0] - c.u) ** 2 + (p[1] - c.v) ** 2; }
    return { M, inliers: use.length, rms: Math.sqrt(s / use.length) };
  }
  function rod(wx, wy, wz, th) { // sütun öncelikli 3×3 (mvs.js ile aynı)
    if (th < 1e-12) return [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const kx = wx / th, ky = wy / th, kz = wz / th, c = Math.cos(th), s = Math.sin(th), v = 1 - c;
    return [c + kx * kx * v, ky * kx * v + kz * s, kz * kx * v - ky * s, kx * ky * v - kz * s, c + ky * ky * v, kz * ky * v + kx * s, kx * kz * v + ky * s, ky * kz * v - kx * s, c + kz * kz * v];
  }
  function solveN(A, b) {
    const n = b.length, M = A.map((r, i) => r.concat([b[i]]));
    for (let c = 0; c < n; c++) {
      let p = c; for (let r = c + 1; r < n; r++) if (Math.abs(M[r][c]) > Math.abs(M[p][c])) p = r;
      if (Math.abs(M[p][c]) < 1e-18) return null; [M[c], M[p]] = [M[p], M[c]];
      for (let r = c + 1; r < n; r++) { const f = M[r][c] / M[c][c]; for (let k = c; k <= n; k++) M[r][k] -= f * M[c][k]; }
    }
    const x = new Array(n); for (let r = n - 1; r >= 0; r--) { let s = M[r][n]; for (let k = r + 1; k < n; k++) s -= M[r][k] * x[k]; x[r] = s / M[r][r]; }
    return x;
  }

  /**
   * views: [{ W, H, fx, fy, cx, cy, up?: [x,y,z] kamera çerçevesinde yukarı (yerçekiminin tersi), focusM?: odak mesafesi (m) }]
   * tracks: [{ id, obs: [{ i, u, v }] }]  (piksel; merkez i+0.5)
   * Dönüş: { poses: [M | null], points, registered, scale: { m, source, spread }, up: { source, spreadDeg }, stats }
   */
  function solve(views, tracks, opts = {}) {
    const log = opts.progress || (() => {});
    let seed = opts.seed || 5; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
    const n = views.length, V = views.map((v) => ({ fx: v.fx, fy: v.fy, cx: v.cx, cy: v.cy, M: null, Minv: null }));
    const T = tracks.filter((t) => t.obs.length >= 2).map((t) => ({ id: t.id, obs: t.obs.slice().sort((a, b) => a.i - b.i), X: null }));
    const byView = Array.from({ length: n }, () => []); T.forEach((t, k) => t.obs.forEach((o) => byView[o.i].push([k, o])));
    const fmean = views.reduce((s, v) => s + v.fx, 0) / n;
    // piksel eşikleri görüntü boyutuyla ölçeklenir (640 piksel genişliğe göre ayarlandı; telefon 1440+ verir)
    const pxk = Math.max(1, (views.reduce((s, v) => s + v.W, 0) / n) / 640);
    // 1) başlangıç çifti: tüm dizide aranır (kullanıcı başta yerinde durmuş ya da yalnızca dönmüş olabilir);
    //    en çok tutarlı nokta × yeterli bakış farkı olan çift seçilir
    let init = null, bestScore = 0, tried = 0, maxCommon = 0, bestMed = 0;
    const step = Math.max(1, Math.floor(n / 40));
    for (let i0 = 0; i0 < n - 1; i0 += step) {
      let found = false;
      for (let j = i0 + 1; j < Math.min(n, i0 + 40) && !found; j++) {
        const common = []; let disp = [];
        for (const [k, o] of byView[i0]) { const q = T[k].obs.find((x) => x.i === j); if (q) { common.push([bearing(views[i0], o.u, o.v), bearing(views[j], q.u, q.v), k]); disp.push(Math.hypot(q.u - o.u, q.v - o.v)); } }
        maxCommon = Math.max(maxCommon, common.length);
        if (common.length < 40) break; // izler koptu: daha uzağı denemenin anlamı yok
        disp.sort((x, y) => x - y); if (disp[disp.length >> 1] < views[i0].W * 0.02) continue; // neredeyse aynı görüntü
        tried++;
        const rp = relativePose(common, (1.5 * pxk) / fmean, rng, 200); if (!rp || rp.inliers.length < 30) continue;
        const tri = []; for (const p of rp.inliers) { const d = depths(rp.R, rp.t, p[0], p[1]); if (!d || d[0] <= 0 || d[1] <= 0) continue; const X1 = p[0].map((x) => x * d[0]), c2 = mv3(tr3(rp.R), rp.t.map((x) => -x)); const a1 = unit(X1), a2 = unit([X1[0] - c2[0], X1[1] - c2[1], X1[2] - c2[2]]); tri.push(Math.acos(Math.max(-1, Math.min(1, dot(a1, a2))))); }
        tri.sort((x, y) => x - y);
        const med = tri.length ? tri[tri.length >> 1] : 0; bestMed = Math.max(bestMed, med);
        if (med > ((opts.initDeg ?? 3) * Math.PI) / 180 && rp.front > rp.inliers.length * 0.85) {
          const score = rp.inliers.length * Math.min(med, (8 * Math.PI) / 180);
          if (score > bestScore) { bestScore = score; init = { i0, j, rp, med }; }
          found = true; // bu başlangıç için ilk yeterli açılı komşu yeter
        }
      }
    }
    if (!init) {
      const lens = T.map((t) => t.obs.length).sort((x, y) => x - y);
      return { ok: false, reason: `Başlangıç için yeterli bakış farkı olan iki fotoğraf bulunamadı (${n} foto, ${T.length} nokta, nokta başına ortanca ${lens.length ? lens[lens.length >> 1] : 0} fotoğraf, iki foto arası en çok ${maxCommon} ortak nokta, ${tried} çift denendi, en büyük bakış farkı ${((bestMed * 180) / Math.PI).toFixed(1)}°). Olduğun yerde dönmek yerine nesnenin etrafında yürü ya da yana kay`, poses: views.map(() => null), registered: 0, total: n };
    }
    const I3 = [1, 0, 0, 0, 1, 0, 0, 0, 1];
    const setP = (i, M) => { V[i].M = Float32Array.from(M); V[i].Minv = C.invertRigid(V[i].M); };
    setP(init.i0, toM(I3, [0, 0, 0]));
    // kamera 2: x2 = R x1 + t → kamera→dünya: R2 = Rᵀ, t2 = −Rᵀ t
    const R2 = tr3(init.rp.R); setP(init.j, toM(R2, mv3(R2, init.rp.t).map((x) => -x)));
    const reg = new Set([init.i0, init.j]);
    // 2) üçgenleme: kayıtlı görüşlerde ≥ 2 gözlemi olan izler
    const triangulate = (t) => {
      const ob = t.obs.filter((o) => reg.has(o.i)); if (ob.length < 2) return false;
      // en geniş açılı çift
      let best = null, ba = 0;
      for (let a = 0; a < ob.length; a++) for (let b = a + 1; b < ob.length; b++) {
        const da = rayW(ob[a]), db = rayW(ob[b]), ang = Math.acos(Math.max(-1, Math.min(1, dot(da, db)))); if (ang > ba) { ba = ang; best = [ob[a], ob[b]]; }
      }
      if (ba < ((opts.triDeg ?? 1.5) * Math.PI) / 180) return false;
      const X = MVS.triangulate2(V[best[0].i], best[0], V[best[1].i], best[1]); if (!X) return false;
      for (const o of ob) { const p = MVS.project(V[o.i].Minv, V[o.i], X); if (!p || Math.hypot(p[0] - o.u, p[1] - o.v) > 4 * pxk) return false; }
      t.X = X; return true;
    };
    const rayW = (o) => { const v = V[o.i], b = bearing(v, o.u, o.v), M = v.M; return unit([M[0] * b[0] + M[4] * b[1] + M[8] * b[2], M[1] * b[0] + M[5] * b[1] + M[9] * b[2], M[2] * b[0] + M[6] * b[1] + M[10] * b[2]]); };
    for (const t of T) triangulate(t);
    const ba = (iters) => {
      const ids = [...reg].sort((a, b) => a - b), map = new Map(ids.map((v, k) => [v, k])), VV = ids.map((i) => V[i]);
      const TT = T.filter((t) => t.X).map((t) => ({ X: t.X, obs: t.obs.filter((o) => map.has(o.i)).map((o) => ({ i: map.get(o.i), u: o.u, v: o.v })), src: t })).filter((t) => t.obs.length >= 2);
      const M0 = VV.map((v) => Float32Array.from(v.M)), w = ids.map((i) => (i === init.i0 ? 1e6 : 1e-6));
      MVS.jointBA(VV, TT, M0, { R: 1, T: 1, w }, (opts.huber ?? 1.0) * pxk, iters, 1e-3);
      for (const t of TT) t.src.X = t.X;
      VV.forEach((v) => (v.Minv = C.invertRigid(v.M)));
      // aykırı gözlemler: 4 pikselden uzak olanlar izden çıkar (yalnızca kayıtlı görüşlerde)
      let drop = 0;
      for (const t of T) if (t.X) { const keep = t.obs.filter((o) => { if (!reg.has(o.i)) return true; const p = MVS.project(V[o.i].Minv, V[o.i], t.X); const ok = p && Math.hypot(p[0] - o.u, p[1] - o.v) < 4 * pxk; if (!ok) drop++; return ok; }); t.obs = keep; if (keep.filter((o) => reg.has(o.i)).length < 2) t.X = null; }
      return drop;
    };
    ba(6);
    // 3) sırayla ekle: başlangıçtan ileri, sonra geriye
    const order = []; for (let i = init.j + 1; i < n; i++) order.push([i, i - 1]); for (let i = init.j - 1; i > init.i0; i--) order.push([i, i + 1]); for (let i = init.i0 - 1; i >= 0; i--) order.push([i, i + 1]);
    let fails = 0, sinceBA = 0;
    // yerleşemeyen fotoğraflar sonda bir kez daha denenir (bu arada yeni noktalar üçgenlenmiş olur)
    for (let pass = 0; pass < 2; pass++) {
    if (pass) { ba(3); fails = 0; }
    for (const [i, nb] of order) {
      if (reg.has(i)) continue;
      const corr = []; for (const [k, o] of byView[i]) if (T[k].X) corr.push({ X: T[k].X, u: o.u, v: o.v });
      // başlangıç: en yakın kayıtlı komşunun konumu
      let near = nb; for (let d = 1; !reg.has(near) && d < n; d++) { if (reg.has(i - d)) near = i - d; else if (reg.has(i + d)) near = i + d; }
      if (corr.length < 12 || !reg.has(near)) { fails++; continue; }
      const r = solvePnP(V[i], V[near].M, corr, 1.5 * pxk, pxk);
      if (!r || r.inliers < 12 || r.rms > 2.5 * pxk) { fails++; continue; }
      setP(i, r.M); reg.add(i);
      for (const [k] of byView[i]) if (!T[k].X) triangulate(T[k]);
      if (++sinceBA >= (opts.baEvery ?? 8)) { ba(3); sinceBA = 0; }
      log(`Fotoğraf konumları (görüntüden): ${reg.size} / ${n}`, reg.size / n);
    }
    if (!fails) break;
    }
    // son: yeniden üçgenle, iki tur ortak ayar
    for (const t of T) if (!t.X) triangulate(t);
    ba(8); for (const t of T) if (!t.X) triangulate(t); ba(6);
    // yansıtma hatası
    let s2 = 0, no = 0; for (const t of T) if (t.X) for (const o of t.obs) if (reg.has(o.i)) { const p = MVS.project(V[o.i].Minv, V[o.i], t.X); if (p) { s2 += (p[0] - o.u) ** 2 + (p[1] - o.v) ** 2; no++; } }
    const rms = Math.sqrt(s2 / Math.max(1, no));
    // 4) yukarı yön: her kayıtlı görüşün yerçekimi ölçümü dünyaya döndürülür; tutarlıysa ortalaması
    let up = null, upSrc = "yok", upSpread = null;
    const ups = []; for (const i of reg) if (views[i].up) { const u = unit(views[i].up), M = V[i].M; ups.push(unit([M[0] * u[0] + M[4] * u[1] + M[8] * u[2], M[1] * u[0] + M[5] * u[1] + M[9] * u[2], M[2] * u[0] + M[6] * u[1] + M[10] * u[2]])); }
    if (ups.length >= 3) {
      const m = unit(ups.reduce((a, b) => [a[0] + b[0], a[1] + b[1], a[2] + b[2]], [0, 0, 0])), ang = ups.map((u) => (Math.acos(Math.max(-1, Math.min(1, dot(u, m)))) * 180) / Math.PI).sort((a, b) => a - b);
      upSpread = ang[Math.floor(ang.length * 0.9)];
      if (upSpread < (opts.maxUpSpread ?? 6)) { up = m; upSrc = "yerçekimi sensörü"; }
    }
    const pts = T.filter((t) => t.X).map((t) => t.X);
    if (!up) { // en büyük düzlem (masa/zemin): kameraların bulunduğu taraf yukarı
      up = dominantPlaneNormal(pts, rng); upSrc = up ? "en büyük düzlem" : "yok";
      if (up) { const cm = [...reg].reduce((a, i) => [a[0] + V[i].M[12], a[1] + V[i].M[13], a[2] + V[i].M[14]], [0, 0, 0]).map((x) => x / reg.size), pc = pts.reduce((a, p) => [a[0] + p[0], a[1] + p[1], a[2] + p[2]], [0, 0, 0]).map((x) => x / pts.length); if (dot(up, [cm[0] - pc[0], cm[1] - pc[1], cm[2] - pc[2]]) < 0) up = up.map((x) => -x); }
    }
    // 5) ölçek: odak mesafesi / görüntü merkezindeki noktaların SfM derinliği
    const ratios = [];
    for (const i of reg) {
      const f = views[i].focusM; if (!(f > 0.05 && f < (opts.maxFocusM ?? 3))) continue;
      const v = views[i], zs = [];
      // odak, görüntü merkezindeki yüzeye ayarlıdır: merkeze en yakın 6 noktanın derinlik ortancası (yarıçap ≤ %10)
      for (const [k, o] of byView[i]) { const X = T[k].X; if (!X) continue; const r = Math.hypot(o.u - v.cx, o.v - v.cy); if (r > 0.1 * Math.max(v.W, v.H)) continue; const p = MVS.project(V[i].Minv, V[i], X); if (p) zs.push([r, -p[4]]); }
      if (zs.length < 3) continue; zs.sort((a, b) => a[0] - b[0]); const near = zs.slice(0, 6).map((q) => q[1]).sort((a, b) => a - b); ratios.push(f / near[near.length >> 1]);
    }
    ratios.sort((a, b) => a - b);
    let scale, scaleSrc, spread = null;
    if (ratios.length >= (opts.minFocusViews ?? 6)) { scale = ratios[ratios.length >> 1]; spread = (ratios[Math.floor(ratios.length * 0.75)] - ratios[Math.floor(ratios.length * 0.25)]) / scale; scaleSrc = "odak mesafesi"; }
    else { // bilinmiyor: kameraların sahneye ortanca uzaklığı 0,5 m kabul edilir
      const d = []; for (const i of reg) { const c = [V[i].M[12], V[i].M[13], V[i].M[14]]; const zs = []; for (const [k] of byView[i]) if (T[k].X) { const p = MVS.project(V[i].Minv, V[i], T[k].X); if (p) zs.push(-p[4]); } if (zs.length) { zs.sort((a, b) => a - b); d.push(zs[zs.length >> 1]); } void c; }
      d.sort((a, b) => a - b); scale = 0.5 / (d[d.length >> 1] || 1); scaleSrc = "bilinmiyor (varsayılan)";
    }
    // dünya çerçevesi: yukarı = +Y, ölçek metre, başlangıç kamerası orijin
    let Rw = I3;
    if (up) { const y = up, x0 = Math.abs(y[0]) < 0.9 ? [1, 0, 0] : [0, 0, 1], z = unit(cross(x0, y)), x = cross(y, z); Rw = [x[0], x[1], x[2], y[0], y[1], y[2], z[0], z[1], z[2]]; }
    const xf = (p) => mv3(Rw, p).map((q) => q * scale);
    const poses = V.map((v, i) => { if (!reg.has(i)) return null; const { R, t } = fromM(v.M); return toM(mm3(Rw, R), xf(t)); });
    return {
      ok: true, poses, points: pts.map(xf), registered: reg.size, total: n, rms, init: { i: init.i0, j: init.j, deg: (init.med * 180) / Math.PI },
      scale: { factor: scale, source: scaleSrc, spread, views: ratios.length }, up: { source: upSrc, spreadDeg: upSpread }, tracks: pts.length, fails,
      idTracks: T.filter((t) => t.X).map((t) => ({ id: t.id, obs: t.obs.filter((o) => reg.has(o.i)) })),
    };
  }
  /** nokta bulutunda en büyük düzlemin normali (RANSAC, 2 cm göreli eşik) */
  function dominantPlaneNormal(P, rng) {
    if (P.length < 30) return null;
    const c = P.reduce((a, p) => [a[0] + p[0], a[1] + p[1], a[2] + p[2]], [0, 0, 0]).map((x) => x / P.length);
    const sc = P.map((p) => nrm([p[0] - c[0], p[1] - c[1], p[2] - c[2]])).sort((a, b) => a - b)[P.length >> 1], thr = sc * 0.03;
    let best = null, bn = 0;
    for (let it = 0; it < 300; it++) {
      const a = P[Math.floor(rng() * P.length)], b = P[Math.floor(rng() * P.length)], d = P[Math.floor(rng() * P.length)];
      const nn = cross([b[0] - a[0], b[1] - a[1], b[2] - a[2]], [d[0] - a[0], d[1] - a[1], d[2] - a[2]]); if (nrm(nn) < 1e-12) continue;
      const u = unit(nn); let k = 0; for (const p of P) if (Math.abs(dot(u, [p[0] - a[0], p[1] - a[1], p[2] - a[2]])) < thr) k++;
      if (k > bn) { bn = k; best = u; }
    }
    return best;
  }
  return { solve, relativePose, eightPoint, svd3, eigSym, solvePnP, dominantPlaneNormal };
});
