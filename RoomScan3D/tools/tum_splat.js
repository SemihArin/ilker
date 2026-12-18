// Gerçek veride splat doğrulaması (TUM RGB-D fr1/room): yeni görüş sentezi.
//   python3 tools/tum_convert.py <veri> /tmp/tum_room 2 6      (6 karede bir 640×480 anahtar kare)
//   node tools/tum_splat.js /tmp/tum_room ./scan-core.js [çıktı.png]
// Anahtar karelerin her 5.'si splat yapımına katılmaz; o görüşler splatlardan ve voksel renkli mesh'ten
// çizilip gerçek fotoğrafla karşılaştırılır (PSNR, 3DGS makalelerindeki ölçüt).
const fs = require("fs"), path = require("path");
const [prefix, corePath, pngOut] = process.argv.slice(2);
const C = require(path.resolve(corePath));
const meta = JSON.parse(fs.readFileSync(prefix + ".json"));
const { W, H, CW, CH, fx, fy, cx, cy, keys, KW, KH } = meta;
const dep = new Float32Array(fs.readFileSync(prefix + ".depth").buffer.slice(0));
const rgb = new Uint8Array(fs.readFileSync(prefix + ".rgb"));
const krgb = new Uint8Array(fs.readFileSync(prefix + ".krgb"));
const P = new Float32Array(16);
P[0] = 2 * fx / W; P[8] = 1 - 2 * cx / W; P[5] = 2 * fy / H; P[9] = 2 * cy / H - 1; P[11] = -1; P[10] = -1.0002; P[14] = -0.02;
const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function pose(f) {
  const R = f.R, t = f.t3, Wm = [[1, 0, 0], [0, 0, 1], [0, -1, 0]], S = [1, -1, -1], M = new Float32Array(16);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) { let s = 0; for (let k = 0; k < 3; k++) s += Wm[i][k] * R[k][j]; M[j * 4 + i] = s * S[j]; }
  for (let i = 0; i < 3; i++) M[12 + i] = Wm[i][0] * t[0] + Wm[i][1] * t[1] + Wm[i][2] * t[2];
  M[15] = 1; return M;
}
const toRGBA = (src, off, n) => { const o = new Uint8Array(n * 4); for (let k = 0; k < n; k++) { o[k * 4] = src[(off + k) * 3]; o[k * 4 + 1] = src[(off + k) * 3 + 1]; o[k * 4 + 2] = src[(off + k) * 3 + 2]; o[k * 4 + 3] = 255; } return o; };

const vol = new C.TSDFVolume({ voxel: 0.03, maxDepth: 4 });
const N = meta.frames.length;
let t0 = Date.now();
for (let i = 0; i < N; i++) {
  const depth = dep.subarray(i * W * H, (i + 1) * W * H);
  vol.integrate({ depth, W, H, T: I, Tinv: I, P, M: pose(meta.frames[i]), color: toRGBA(rgb, i * CW * CH, CW * CH), CW, CH, colorFlip: true });
}
const msFuse = Date.now() - t0;
const kfs = [], held = [];
keys.forEach((fi, k) => {
  const img = toRGBA(krgb, k * KW * KH, KW * KH);
  const kf = { depth: dep.subarray(fi * W * H, (fi + 1) * W * H), W, H, T: I, P, M: pose(meta.kposes ? meta.kposes[k] : meta.frames[fi]), color: img, CW: KW, CH: KH, colorFlip: true };
  kf.sharpness = C.sharpness(img, KW, KH);
  (k % 5 === 2 ? held : kfs).push(kf);
  if (process.env.INSAMPLE && k % 5 === 2) kfs.push(kf);
});
// Keskinlik ağırlığı: ortancaya göre (bulanık kare rengini az etkiler)
const sh = kfs.map((k) => k.sharpness).sort((a, b) => a - b), shMed = sh[sh.length >> 1];
for (const k of kfs) k.sharpness = Math.min(1.5, k.sharpness / shMed) ** 2;
t0 = Date.now();
const mesh = vol.extractMesh();
const sp = C.fillSplatHoles(C.buildSplats(vol, kfs, {}), mesh, vol.voxel);
const msSplat = Date.now() - t0;

// --- CPU çiziciler (RW×RH, satır 0 = üst) ---
const RW = 320, RH = 240, rfx = fx, rfy = fy, rcx = cx, rcy = cy;
function view(M) { return C.invertRigid(M); }
function renderSplats(M) {
  const Mi = view(M), zb = new Float32Array(RW * RH).fill(Infinity), acc = new Float32Array(RW * RH * 4);
  const pass = (accum) => {
    for (let i = 0; i < sp.count; i++) {
      const X = sp.pos[i * 3], Y = sp.pos[i * 3 + 1], Z = sp.pos[i * 3 + 2];
      const x = Mi[0] * X + Mi[4] * Y + Mi[8] * Z + Mi[12], y = Mi[1] * X + Mi[5] * Y + Mi[9] * Z + Mi[13], z = -(Mi[2] * X + Mi[6] * Y + Mi[10] * Z + Mi[14]);
      if (z < 0.2) continue;
      const r = sp.rad ? sp.rad[i] : sp.radius;
      const nx0 = sp.nor[i * 3], ny0 = sp.nor[i * 3 + 1], nz0 = sp.nor[i * 3 + 2];
      const nx = Mi[0] * nx0 + Mi[4] * ny0 + Mi[8] * nz0, ny = Mi[1] * nx0 + Mi[5] * ny0 + Mi[9] * nz0, nz = Mi[2] * nx0 + Mi[6] * ny0 + Mi[10] * nz0;
      // görüş koordinatı: kamera −z'ye bakar; nokta c = (x, y, −z)
      if (nx * x + ny * y + nz * -z > 0) continue; // arka yüz
      const u0 = rfx * x / z + rcx, v0 = -rfy * y / z + rcy, rp = Math.ceil(r * rfx / z) + 1;
      for (let v = Math.max(0, Math.floor(v0 - rp)); v <= Math.min(RH - 1, Math.ceil(v0 + rp)); v++)
        for (let u = Math.max(0, Math.floor(u0 - rp)); u <= Math.min(RW - 1, Math.ceil(u0 + rp)); u++) {
          // piksel ışını ile disk düzlemi kesişimi
          const dx = (u + 0.5 - rcx) / rfx, dy = -(v + 0.5 - rcy) / rfy, dz = -1;
          const den = nx * dx + ny * dy + nz * dz; if (Math.abs(den) < 1e-4) continue;
          const t = (nx * x + ny * y + nz * -z) / den; if (t <= 0) continue;
          const qx = dx * t - x, qy = dy * t - y, qz = dz * t + z, d2 = (qx * qx + qy * qy + qz * qz) / (r * r);
          if (d2 > 1) continue;
          const k = v * RW + u;
          if (!accum) { if (t < zb[k]) zb[k] = t; continue; }
          if (t > zb[k] + r * 1.2) continue;
          const w = Math.exp(-2 * d2);
          acc[k * 4] += sp.col[i * 3] * w; acc[k * 4 + 1] += sp.col[i * 3 + 1] * w; acc[k * 4 + 2] += sp.col[i * 3 + 2] * w; acc[k * 4 + 3] += w;
        }
    }
  };
  pass(false); pass(true);
  const out = new Uint8Array(RW * RH * 4), mask = new Uint8Array(RW * RH);
  for (let k = 0; k < RW * RH; k++) if (acc[k * 4 + 3] > 0) { mask[k] = 1; for (let a = 0; a < 3; a++) out[k * 4 + a] = acc[k * 4 + a] / acc[k * 4 + 3]; out[k * 4 + 3] = 255; }
  return { img: out, mask };
}
function renderMesh(M) {
  const Mi = view(M), zb = new Float32Array(RW * RH).fill(Infinity), out = new Uint8Array(RW * RH * 4), mask = new Uint8Array(RW * RH);
  const n = mesh.vcount, su = new Float32Array(n), sv = new Float32Array(n), sz = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const X = mesh.pos[i * 3], Y = mesh.pos[i * 3 + 1], Z = mesh.pos[i * 3 + 2];
    const x = Mi[0] * X + Mi[4] * Y + Mi[8] * Z + Mi[12], y = Mi[1] * X + Mi[5] * Y + Mi[9] * Z + Mi[13], z = -(Mi[2] * X + Mi[6] * Y + Mi[10] * Z + Mi[14]);
    sz[i] = z; su[i] = rfx * x / z + rcx; sv[i] = -rfy * y / z + rcy;
  }
  for (let t = 0; t < mesh.idx.length; t += 3) {
    const a = mesh.idx[t], b = mesh.idx[t + 1], c = mesh.idx[t + 2];
    if (sz[a] < 0.2 || sz[b] < 0.2 || sz[c] < 0.2) continue;
    const minU = Math.max(0, Math.floor(Math.min(su[a], su[b], su[c]))), maxU = Math.min(RW - 1, Math.ceil(Math.max(su[a], su[b], su[c])));
    const minV = Math.max(0, Math.floor(Math.min(sv[a], sv[b], sv[c]))), maxV = Math.min(RH - 1, Math.ceil(Math.max(sv[a], sv[b], sv[c])));
    const area = (su[b] - su[a]) * (sv[c] - sv[a]) - (su[c] - su[a]) * (sv[b] - sv[a]); if (Math.abs(area) < 1e-9) continue;
    for (let v = minV; v <= maxV; v++) for (let u = minU; u <= maxU; u++) {
      const pu = u + 0.5, pv = v + 0.5;
      const w0 = ((su[b] - pu) * (sv[c] - pv) - (su[c] - pu) * (sv[b] - pv)) / area, w1 = ((su[c] - pu) * (sv[a] - pv) - (su[a] - pu) * (sv[c] - pv)) / area, w2 = 1 - w0 - w1;
      if (w0 < 0 || w1 < 0 || w2 < 0) continue;
      const iz = w0 / sz[a] + w1 / sz[b] + w2 / sz[c], z = 1 / iz, k = v * RW + u;
      if (z >= zb[k]) continue; zb[k] = z; mask[k] = 1;
      for (let ch = 0; ch < 3; ch++) out[k * 4 + ch] = (w0 * mesh.col[a * 3 + ch] / sz[a] + w1 * mesh.col[b * 3 + ch] / sz[b] + w2 * mesh.col[c * 3 + ch] / sz[c]) * z;
      out[k * 4 + 3] = 255;
    }
  }
  return { img: out, mask };
}
function downGT(img) { // 640×480 → 320×240 kutu filtresi
  const o = new Uint8Array(RW * RH * 4);
  for (let v = 0; v < RH; v++) for (let u = 0; u < RW; u++) for (let ch = 0; ch < 4; ch++) {
    let s = 0; for (const [dv, du] of [[0, 0], [0, 1], [1, 0], [1, 1]]) s += img[((v * 2 + dv) * KW + u * 2 + du) * 4 + ch];
    o[(v * RW + u) * 4 + ch] = s / 4;
  }
  return o;
}
const psnr = (a, b, mask) => { let s = 0, n = 0; for (let k = 0; k < RW * RH; k++) if (mask[k]) { for (let ch = 0; ch < 3; ch++) { const d = a[k * 4 + ch] - b[k * 4 + ch]; s += d * d; } n += 3; } return 10 * Math.log10(255 * 255 / (s / n)); };
const res = [];
let shot = null;
t0 = Date.now();
for (const [j, kf] of held.entries()) {
  const gt = downGT(kf.color), S = renderSplats(kf.M), Mr = renderMesh(kf.M);
  const both = new Uint8Array(RW * RH); let cov = 0;
  for (let k = 0; k < RW * RH; k++) { both[k] = S.mask[k] & Mr.mask[k]; cov += both[k]; }
  if (cov < RW * RH * 0.3) continue;
  res.push({ splat: psnr(S.img, gt, both), mesh: psnr(Mr.img, gt, both), cov: cov / (RW * RH) });
  if (!shot && j >= 6) shot = { gt, S: S.img, Mr: Mr.img };
}
const avg = (k) => res.reduce((s, r) => s + r[k], 0) / res.length;
console.log(JSON.stringify({ frames: N, keyframesUsed: kfs.length, heldViews: res.length, msFuse, msSplat, splats: sp.count, filled: sp.filled, rays: sp.rays, hits: sp.hits, meshVerts: mesh.vcount,
  psnrSplat: +avg("splat").toFixed(2), psnrMesh: +avg("mesh").toFixed(2), wins: res.filter((r) => r.splat > r.mesh).length, msRender: Date.now() - t0 }, null, 1));
if (pngOut && shot) {
  const G = 6, OW = RW * 3 + G * 2, o = new Uint8Array(OW * RH * 4).fill(255);
  [shot.gt, shot.S, shot.Mr].forEach((im, p) => { for (let v = 0; v < RH; v++) o.set(im.subarray(v * RW * 4, (v + 1) * RW * 4), (v * OW + p * (RW + G)) * 4); });
  fs.writeFileSync(pngOut, C.encodePNG(o, OW, RH));
}
fs.writeFileSync(prefix + "_splats.ply", Buffer.from(C.writeSplatPLY(sp)));
