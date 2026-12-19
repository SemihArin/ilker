// Sentetik yerel (Android) kayıt üretici: test/native.test.js ve test/native-browser.test.js ortak kullanır.
const C = require("../scan-core.js");
const { makeScene, scanPath } = require("./scene.js");
function makeNativeRecording(opts = {}) {
  let seed = opts.seed || 5; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  const scene = makeScene({ noise: 0.012, holes: 0.05 });
  const W = 160, H = 120, fx = 128, fy = 128, cx = 80.5, cy = 59.5;
  const KW = 480, KH = 270, kfx = 384, kfy = 384, kcx = 240, kcy = 135; // renk: 16:9 kırpılmış, daha geniş yatay
  const poses = scanPath(scene, 20);
  const A = 0.85, Bc = 0.03; // "gerçek" odak kalibrasyonu (1/d = A·D + B)
  function record(pose) {
    const Vm = C.lookAt(pose.eye, [pose.eye[0] + Math.cos(pose.pitch) * Math.sin(pose.yaw), pose.eye[1] + Math.sin(pose.pitch), pose.eye[2] - Math.cos(pose.pitch) * Math.cos(pose.yaw)], [0, 1, 0]);
    // Telefon dikey tutulur, sensör yatay okunur: görüntünün "yukarı"sı dünyada yataydır (90° yuvarlanma)
    const M = C.mul4(C.invertRigid(Vm), new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
    const depth = new Uint16Array(W * H), conf = new Uint8Array(W * H), dense = new Uint16Array(W * H);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const x = (c + 0.5 - cx) / fx, y = -(r + 0.5 - cy) / fy, L = Math.hypot(x, y, 1);
      const d = [(M[0] * x + M[4] * y - M[8]) / L, (M[1] * x + M[5] * y - M[9]) / L, (M[2] * x + M[6] * y - M[10]) / L];
      const t = scene.raycast(pose.eye, d), i = r * W + c;
      // opts.dense: ARCore yoğun derinliği benzeri (her pikselde, %2 ölçek hatası); ayrı rastgele dizi → diğer testler değişmez
      if (opts.dense && isFinite(t) && t < 8) dense[i] = Math.round((t / L) * (1 + (drng() - 0.5) * 0.04) * 1000);
      if (!isFinite(t) || t > 8 || rng() < scene.cfg.holes) continue;
      if (rng() < 0.12) { depth[i] = Math.round((0.4 + rng() * 5) * 1000); conf[i] = Math.floor(rng() * 30); continue; } // ARCore'un güvenmediği hatalı ölçüm
      depth[i] = Math.round((t / L) * (1 + (rng() - 0.5) * 0.02) * 1000); conf[i] = 180 + Math.floor(rng() * 75);
    }
    return { M, depth, conf, dense };
  }
  let dseed = 11; const drng = () => ((dseed = (dseed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
  function centerDepth(depth, conf) {
    const v = [];
    for (let r = H / 2 - 12; r < H / 2 + 12; r++) for (let c = W / 2 - 16; c < W / 2 + 16; c++) { const i = r * W + c; if (depth[i] && conf[i] >= 100) v.push(depth[i]); }
    v.sort((a, b) => a - b); return v.length > 100 ? v[v.length >> 1] / 1000 : NaN;
  }
  // Renk anahtar karesi: aynı (yuvarlanmış) kamera, kendi iç parametreleri; satır 0 = üst
  function renderKey(pose) {
    const Vm = C.lookAt(pose.eye, [pose.eye[0] + Math.cos(pose.pitch) * Math.sin(pose.yaw), pose.eye[1] + Math.sin(pose.pitch), pose.eye[2] - Math.cos(pose.pitch) * Math.cos(pose.yaw)], [0, 1, 0]);
    const M = C.mul4(C.invertRigid(Vm), new Float32Array([0, 1, 0, 0, -1, 0, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]));
    const img = new Uint8Array(KW * KH * 4);
    for (let r = 0; r < KH; r++) for (let c = 0; c < KW; c++) {
      const x = (c + 0.5 - kcx) / kfx, y = -(r + 0.5 - kcy) / kfy, L = Math.hypot(x, y, 1);
      const d = [(M[0] * x + M[4] * y - M[8]) / L, (M[1] * x + M[5] * y - M[9]) / L, (M[2] * x + M[6] * y - M[10]) / L];
      const t = scene.raycast(pose.eye, d), o = (r * KW + c) * 4;
      if (isFinite(t)) { const col = scene.shade(pose.eye, d, t); img[o] = col[0]; img[o + 1] = col[1]; img[o + 2] = col[2]; }
      img[o + 3] = 255;
    }
    return img;
  }
  const parts = [], keys = [];
  // Gerçekçi zaman: 0,1 sn arayla, duraklar arası 4 sn yürüme. opts.err(k): ARCore poz hatası (dünya dönüşümü, ör. sıçrama)
  let tt = 0;
  poses.forEach((pose, k) => {
    tt += k && k % 60 === 0 ? 4 : 0.1;
    const rec = record(pose), { depth, conf } = rec, M = opts.err ? C.mul4(opts.err(k), rec.M) : rec.M;
    const CW = W / 2, CH = H / 2, rgb = new Uint8Array(CW * CH * 3);
    const center = centerDepth(depth, conf), settled = rng() < 0.7;
    const focusD = isFinite(center) ? ((1 / center - Bc) / A) * (1 + (rng() - 0.5) * 0.03) : 0.5;
    const HS = opts.dense ? 136 : 128;
    const buf = new ArrayBuffer(HS + W * H * 3 + CW * CH * 3 + (opts.dense ? W * H * 2 : 0)), dv = new DataView(buf);
    dv.setInt32(0, 0x52533346, true); dv.setInt32(4, HS, true); dv.setFloat64(8, tt, true);
    for (let i = 0; i < 16; i++) dv.setFloat32(16 + i * 4, M[i], true);
    [W, H].forEach((v, i) => dv.setInt32(80 + i * 4, v, true)); [fx, fy, cx, cy].forEach((v, i) => dv.setFloat32(88 + i * 4, v, true));
    dv.setInt32(104, CW, true); dv.setInt32(108, CH, true);
    dv.setFloat32(112, focusD, true); dv.setInt32(116, settled ? 0 : 1, true); dv.setInt32(120, settled ? 4 : 1, true); dv.setFloat32(124, center, true);
    for (let i = 0; i < W * H; i++) dv.setUint16(HS + i * 2, depth[i], true);
    new Uint8Array(buf, HS + W * H * 2, W * H).set(conf);
    if (opts.dense) { dv.setInt32(128, 1, true); const o = HS + W * H * 3 + CW * CH * 3; for (let i = 0; i < W * H; i++) dv.setUint16(o + i * 2, rec.dense[i], true); }
    parts.push(new Uint8Array(buf));
    if (k % 3 === 0) {
      // renk anahtar karesi: kendi iç parametreleriyle (renderColor dikey FOV ve en-boy alır; satır 0 = alt → üstten başlat)
      const top = renderKey(pose);
      keys.push({ frame: k, color: top });
    }
  });
  const total = parts.reduce((t, p) => t + p.length, 0), bin = new Uint8Array(total);
  { let o = 0; for (const p of parts) { bin.set(p, o); o += p.length; } }

  return { scene, bin, keys, parts, poses, W, H, KW, KH, kfx, kfy, kcx, kcy, A, Bc, total };
}
module.exports = { makeNativeRecording };
