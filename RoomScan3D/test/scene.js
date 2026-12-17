// Sentetik test sahnesi: L biçimli oda + kapı + masa + dolap, katı kutularla ışın izleme.
// Node'da require, tarayıcıda (Playwright addInitScript) fonksiyon kaynağı olarak kullanılır.
function makeScene(cfg) {
  cfg = Object.assign({ ROT: 0.4, OX: 0.3, OZ: -0.2, FLOOR: -1.45, H: 2.6, noise: 0.012, holes: 0.08 }, cfg || {});
  const F = cfg.FLOOR, C = F + cfg.H, T = 0.12;
  // Oda yerel koordinatları (a, b); duvarlar iç yüzeyleri ölçüyü tanımlar
  // L: 5.0 × 4.0 dikdörtgenden a∈[3.2,5], b∈[2.6,4] köşesi çıkarılmış → alan 20 − 1.8·1.4 = 17.48 m²
  const box = (a0, a1, y0, y1, b0, b1) => ({ a0, a1, y0, y1, b0, b1 });
  const boxes = [
    box(-1, 7, F - T, F, -1, 8),            // zemin
    box(-1, 7, C, C + T, -1, 8),            // tavan
    box(-T, 5 + T, F, C, -T, 0),            // b=0 duvarı
    // a=5 duvarı, b∈[0.8,2.0] arasında pencere (denizlik 0.9 m, üst 2.1 m)
    box(5, 5 + T, F, C, -T, 0.8), box(5, 5 + T, F, C, 2.0, 2.6 + T),
    box(5, 5 + T, F, F + 0.9, 0.8, 2.0), box(5, 5 + T, F + 2.1, C, 0.8, 2.0),
    box(8.5, 8.7, F - 1, C + 1, -3, 6),     // pencereden görülen dış yüzey (karşı bina)
    box(3.2, 5 + T, F, C, 2.6, 2.6 + T),    // b=2.6 (çentik)
    box(3.2, 3.2 + T, F, C, 2.6, 4 + T),    // a=3.2 (çentik)
    box(-T, 1.0, F, C, 4, 4 + T),           // b=4, kapının solu
    box(1.9, 3.2 + T, F, C, 4, 4 + T),      // b=4, kapının sağı
    box(1.0, 1.9, F + 2.05, C, 4, 4 + T),   // kapı üstü (lento)
    box(-T, 0, F, C, -T, 4 + T),            // a=0
    box(-1, 4.5, F, C, 6.5, 6.6),           // kapının ötesindeki odanın duvarı
    box(-1, -0.9, F, C, 4, 6.6), box(3.3, 4.5, F, C, 4, 6.6),
    box(0.9, 2.1, F, F + 0.75, 0.9, 1.7),   // masa (dolu kutu)
    box(0, 0.6, F, F + 2.0, 2.4, 3.6),      // dolap (2 m, tavana değmiyor)
  ];
  const cr = Math.cos(cfg.ROT), sr = Math.sin(cfg.ROT);
  // dünya → oda: a = R(x−OX), b = …
  const toRoom = (x, z) => [(x - cfg.OX) * cr + (z - cfg.OZ) * sr, -(x - cfg.OX) * sr + (z - cfg.OZ) * cr];
  const toWorld = (a, b) => [cfg.OX + a * cr - b * sr, cfg.OZ + a * sr + b * cr];
  function raycast(o, d) {
    const [oa, ob] = toRoom(o[0], o[2]);
    const da = d[0] * cr + d[2] * sr, db = -d[0] * sr + d[2] * cr, dy = d[1];
    let best = Infinity;
    for (const bx of boxes) {
      let t0 = -Infinity, t1 = Infinity;
      for (const [oo, dd, lo, hi] of [[oa, da, bx.a0, bx.a1], [o[1], dy, bx.y0, bx.y1], [ob, db, bx.b0, bx.b1]]) {
        if (Math.abs(dd) < 1e-12) { if (oo < lo || oo > hi) { t0 = Infinity; break; } continue; }
        let ta = (lo - oo) / dd, tb = (hi - oo) / dd;
        if (ta > tb) { const s = ta; ta = tb; tb = s; }
        if (ta > t0) t0 = ta; if (tb < t1) t1 = tb;
      }
      if (t0 <= t1 && t0 > 1e-6 && t0 < best) best = t0;
    }
    return best;
  }
  // Tarama yolu (oda koordinatlarında): dört durak (sonuncusu kapının ötesindeki 2. oda); her durakta 3 eğimde 360°
  const stops = [[1.4, 1.4], [3.6, 1.3], [1.6, 3.0], [1.2, 5.3]].map(([a, b]) => toWorld(a, b));
  // 2. oda: a∈[−0.9, 3.3], b∈[4.12, 6.5] → 4.2 × 2.38 = 9.996 m²
  return { cfg, raycast, toWorld, toRoom, stops, expected: { area: 17.48, area2: 4.2 * 2.38, height: cfg.H, perimeter: 2 * (5 + 4), walls: 6 } };
}

// Kamera pozları: [eye, yaw, pitch]
function scanPath(scene, yawSteps = 20, pitches = [0, -0.75, 0.75]) {
  const out = [];
  for (const [x, z] of scene.stops)
    for (const p of pitches)
      for (let k = 0; k < yawSteps; k++) out.push({ eye: [x, 0, z], yaw: (k / yawSteps) * Math.PI * 2, pitch: p });
  return out;
}

// Portre görünüm + yatay (landscape) derinlik tamponu: normDepthBufferFromNormView 90° döner
// (nx, ny) → (u, v) = (ny, 1 − nx)
const T_PORTRAIT = new Float32Array([0, -1, 0, 0, 1, 0, 0, 0, 0, 0, 1, 0, 0, 1, 0, 1]);
const T_PORTRAIT_INV = new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 1, 0, 0, 1]);

// Bir poz için ARCore benzeri ham derinlik üret (mm, Uint16; %0.6 gürültü, %8 boşluk)
function renderDepth(scene, C, pose, W, H, fovy, aspect, rng) {
  const Vm = C.lookAt(pose.eye, [pose.eye[0] + Math.cos(pose.pitch) * Math.sin(pose.yaw), pose.eye[1] + Math.sin(pose.pitch), pose.eye[2] - Math.cos(pose.pitch) * Math.cos(pose.yaw)], [0, 1, 0]);
  const M = C.invertRigid(Vm), P = C.perspective(fovy, aspect, 0.1, 30), th = Math.tan(fovy / 2);
  const data = new Uint16Array(W * H), Ti = T_PORTRAIT_INV;
  rng = rng || Math.random;
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const u = (c + 0.5) / W, v = (r + 0.5) / H;
    const nx = Ti[0] * u + Ti[4] * v + Ti[12], ny = Ti[1] * u + Ti[5] * v + Ti[13];
    const vx = (nx * 2 - 1) * th * aspect, vy = (1 - ny * 2) * th;
    const d = [M[0] * vx + M[4] * vy - M[8], M[1] * vx + M[5] * vy - M[9], M[2] * vx + M[6] * vy - M[10]];
    const t = scene.raycast(pose.eye, d);
    if (!isFinite(t) || t > 8 || rng() < scene.cfg.holes) continue;
    data[r * W + c] = Math.round(t * (1 + (rng() - 0.5) * scene.cfg.noise) * 1000);
  }
  return { data, M, Vm, P };
}

if (typeof module === "object" && module.exports) module.exports = { makeScene, scanPath, renderDepth, T_PORTRAIT, T_PORTRAIT_INV };
