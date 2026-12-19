// Sentetik nesne sahnesi (nesne modu testleri): masada dokulu kutu + küre + küçük kutu, uzakta dokulu duvar.
// Kamera nesnenin etrafında iki halkada döner. Fotoğraf: RGBA (satır 0 = üst), kamera→dünya pozu (OpenGL).
const C = require("../scan-core.js");
function hash(x, y, z) { let h = (x * 374761393 + y * 668265263 + z * 1274126177) | 0; h = Math.imul(h ^ (h >>> 13), 1274126177); return ((h ^ (h >>> 16)) >>> 0) / 4294967295; }
function vnoise(x, y, z) {
  const xi = Math.floor(x), yi = Math.floor(y), zi = Math.floor(z), fx = x - xi, fy = y - yi, fz = z - zi;
  const s = (t) => t * t * (3 - 2 * t), u = s(fx), v = s(fy), w = s(fz);
  let r = 0;
  for (let k = 0; k < 8; k++) { const dx = k & 1, dy = (k >> 1) & 1, dz = k >> 2; r += hash(xi + dx, yi + dy, zi + dz) * (dx ? u : 1 - u) * (dy ? v : 1 - v) * (dz ? w : 1 - w); }
  return r;
}
const shapes = [
  { kind: "box", lo: [-0.06, 0, -0.05], hi: [0.06, 0.1, 0.05], col: [200, 120, 60] },
  { kind: "sphere", c: [0, 0.16, 0], r: 0.06, col: [70, 130, 200] },
  { kind: "box", lo: [0.075, 0, -0.02], hi: [0.12, 0.04, 0.06], col: [90, 170, 90] },
  { kind: "plane", y: 0, col: [190, 190, 180] },               // masa
  { kind: "box", lo: [-3, -1, -2.2], hi: [3, 3, -2.1], col: [160, 150, 200] }, // arka duvar
];
function raycast(o, d) {
  let best = Infinity, hit = null;
  for (const s of shapes) {
    let t = Infinity;
    if (s.kind === "sphere") {
      const oc = [o[0] - s.c[0], o[1] - s.c[1], o[2] - s.c[2]], b = oc[0] * d[0] + oc[1] * d[1] + oc[2] * d[2], cc = oc[0] ** 2 + oc[1] ** 2 + oc[2] ** 2 - s.r * s.r, D = b * b - cc;
      if (D >= 0) { t = -b - Math.sqrt(D); if (t < 1e-6) t = Infinity; }
    } else if (s.kind === "plane") { if (Math.abs(d[1]) > 1e-9) { t = (s.y - o[1]) / d[1]; if (t < 1e-6 || Math.hypot(o[0] + d[0] * t, o[2] + d[2] * t) > 0.6) t = Infinity; } }
    else {
      let t0 = -Infinity, t1 = Infinity;
      for (let k = 0; k < 3; k++) {
        if (Math.abs(d[k]) < 1e-12) { if (o[k] < s.lo[k] || o[k] > s.hi[k]) { t0 = Infinity; break; } continue; }
        let a = (s.lo[k] - o[k]) / d[k], b = (s.hi[k] - o[k]) / d[k]; if (a > b) [a, b] = [b, a];
        t0 = Math.max(t0, a); t1 = Math.min(t1, b);
      }
      if (t0 <= t1 && t0 > 1e-6) t = t0;
    }
    if (t < best) { best = t; hit = s; }
  }
  return { t: best, s: hit };
}
function shade(p, s) {
  const n1 = vnoise(p[0] * 60, p[1] * 60, p[2] * 60), n2 = vnoise(p[0] * 220 + 7, p[1] * 220, p[2] * 220), n3 = vnoise(p[0] * 15, p[1] * 15 + 3, p[2] * 15);
  const k = 0.45 + 0.35 * n1 + 0.25 * n2 + 0.15 * n3;
  return s.col.map((c) => Math.max(0, Math.min(255, Math.round(c * k))));
}
// gerçek yüzeye uzaklık (doğruluk ölçüsü; arka duvar hariç)
function surfDist(p) {
  let best = Infinity;
  for (const s of shapes.slice(0, 4)) {
    let d;
    if (s.kind === "sphere") d = Math.abs(Math.hypot(p[0] - s.c[0], p[1] - s.c[1], p[2] - s.c[2]) - s.r);
    else if (s.kind === "plane") d = Math.abs(p[1] - s.y);
    else {
      let out = 0, inside = Infinity, isIn = true;
      for (let k = 0; k < 3; k++) { const e = Math.max(s.lo[k] - p[k], 0, p[k] - s.hi[k]); out += e * e; if (e > 0) isIn = false; else inside = Math.min(inside, p[k] - s.lo[k], s.hi[k] - p[k]); }
      d = isIn ? inside : Math.sqrt(out);
    }
    best = Math.min(best, d);
  }
  return best;
}
// nesne yüzeyinden örnek noktalar (tamlık ölçüsü): küre üst yarısı + kutuların üst ve yan yüzleri
function surfaceSamples(n, rng) {
  const out = [];
  while (out.length < n) {
    const k = rng();
    if (k < 0.4) { const u = rng() * 2 * Math.PI, v = Math.acos(1 - rng() * 1.6), s = shapes[1]; out.push([s.c[0] + s.r * Math.sin(v) * Math.cos(u), s.c[1] + s.r * Math.cos(v), s.c[2] + s.r * Math.sin(v) * Math.sin(u)]); }
    else {
      const s = rng() < 0.8 ? shapes[0] : shapes[2], f = Math.floor(rng() * 5), p = [0, 1, 2].map((j) => s.lo[j] + rng() * (s.hi[j] - s.lo[j]));
      if (f === 0) p[1] = s.hi[1]; else if (f === 1) p[0] = s.lo[0]; else if (f === 2) p[0] = s.hi[0]; else if (f === 3) p[2] = s.lo[2]; else p[2] = s.hi[2];
      // küre/kutu altında kalan ya da öbür kutuya gömülü noktalar atlanır
      if (surfDist(p) > 1e-6 || (s === shapes[0] && f === 0 && Math.hypot(p[0], p[2]) < 0.055) || (s === shapes[0] && f === 2 && p[1] < 0.04 && p[2] > -0.02)) continue;
      out.push(p);
    }
  }
  return out;
}
function makeOrbit(opts = {}) {
  const W = opts.W || 640, H = opts.H || 480, f = opts.f || 520, cx = W / 2, cy = H / 2, R = opts.radius || 0.4, target = [0, 0.08, 0];
  let seed = opts.seed || 3; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const rings = opts.rings || [[25, 24], [50, 16]], views = [];
  for (const [elev, n] of rings) for (let k = 0; k < n; k++) {
    const az = (2 * Math.PI * k) / n + elev * 0.01, el = (elev * Math.PI) / 180;
    const eye = [target[0] + R * Math.cos(el) * Math.sin(az), target[1] + R * Math.sin(el), target[2] + R * Math.cos(el) * Math.cos(az)];
    let M = C.invertRigid(C.lookAt(eye, target, [0, 1, 0]));
    if (opts.poseNoise) { // ARCore poz hatası: ~ konum mm, açı derece
      const [tn, an] = opts.poseNoise, a = (rng() - 0.5) * 2 * an * Math.PI / 180, ax = rng() * 2 * Math.PI;
      const c = Math.cos(a), s = Math.sin(a), ux = Math.cos(ax), uy = Math.sin(ax);
      const Rn = new Float32Array([c + ux * ux * (1 - c), ux * uy * (1 - c), -uy * s, 0, ux * uy * (1 - c), c + uy * uy * (1 - c), ux * s, 0, uy * s, -ux * s, c, 0, (rng() - 0.5) * 2 * tn, (rng() - 0.5) * 2 * tn, (rng() - 0.5) * 2 * tn, 1]);
      M = C.mul4(M, Rn);
    }
    // fotoğrafı ideal (gürültüsüz) pozdan çiz, uygulamaya gürültülü pozu ver
    const Mtrue = C.invertRigid(C.lookAt(eye, target, [0, 1, 0]));
    const rgba = new Uint8Array(W * H * 4);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const x = (c + 0.5 - cx) / f, y = -(r + 0.5 - cy) / f, L = Math.hypot(x, y, 1);
      const d = [(Mtrue[0] * x + Mtrue[4] * y - Mtrue[8]) / L, (Mtrue[1] * x + Mtrue[5] * y - Mtrue[9]) / L, (Mtrue[2] * x + Mtrue[6] * y - Mtrue[10]) / L];
      const { t, s } = raycast(eye, d), o = (r * W + c) * 4;
      if (isFinite(t)) { const col = shade([eye[0] + d[0] * t, eye[1] + d[1] * t, eye[2] + d[2] * t], s); for (let j = 0; j < 3; j++) rgba[o + j] = Math.max(0, Math.min(255, col[j] + Math.round((rng() - 0.5) * 6))); }
      rgba[o + 3] = 255;
    }
    views.push({ rgba, W, H, fx: f, fy: f, cx, cy, M, Mtrue });
  }
  return { views, target, surfDist, surfaceSamples, shapes };
}
module.exports = { makeOrbit };
