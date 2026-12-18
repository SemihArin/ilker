// Splat hattı testi: dokulu sentetik oda → TSDF + anahtar kareler → splat; konum/renk hatası, PLY, COLMAP, ZIP
const C = require("../scan-core.js");
const { makeScene, scanPath, renderDepth, renderColor, T_PORTRAIT, T_PORTRAIT_INV } = require("./scene.js");
const fs = require("fs"), path = require("path");
const assert = (c, m) => { if (!c) { console.error("✗ " + m); process.exit(1); } };
let seed = 7; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

const scene = makeScene();
const vol = new C.TSDFVolume({ voxel: 0.04, maxDepth: 5 });
const W = 160, H = 90, fovy = 1.15, aspect = 9 / 16;
const KW = 270, KH = 480; // anahtar kare (portre)
const poses = scanPath(scene, 22);
const kfs = [];
let t0 = Date.now();
poses.forEach((pose, i) => {
  const { data, M, P } = renderDepth(scene, C, pose, W, H, fovy, aspect, rng);
  const depth = new Float32Array(W * H); for (let k = 0; k < depth.length; k++) depth[k] = data[k] * 0.001;
  const CW = 54, CH = 96, color = renderColor(scene, C, pose, CW, CH, fovy, aspect);
  vol.integrate({ depth, W, H, T: T_PORTRAIT, Tinv: T_PORTRAIT_INV, P, M, color, CW, CH });
  if (i % 3 === 0) {
    const img = renderColor(scene, C, pose, KW, KH, fovy, aspect);
    kfs.push({ depth, W, H, T: T_PORTRAIT, Tinv: T_PORTRAIT_INV, P, M, color: img, CW: KW, CH: KH, sharpness: 1 });
  }
});
console.log(`✓ ${poses.length} kare, ${kfs.length} anahtar kare · ${Date.now() - t0} ms`);

t0 = Date.now();
const sp = C.buildSplats(vol, kfs);
const tSplat = Date.now() - t0;
console.log(`✓ ${sp.count.toLocaleString()} splat · ${sp.rays.toLocaleString()} ışın, %${(100 * sp.hits / sp.rays).toFixed(0)} isabet · ${tSplat} ms`);
assert(sp.count > 100000, "splat sayısı az");

// Konum hatası: splat normali boyunca yüzeye ışın
function posErr(pos, nor, n) {
  const e = [];
  for (let k = 0; k < 3000; k++) {
    const i = Math.floor(rng() * n), p = [pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]], q = [nor[i * 3], nor[i * 3 + 1], nor[i * 3 + 2]];
    const o = [p[0] + q[0] * 0.3, p[1] + q[1] * 0.3, p[2] + q[2] * 0.3], t = scene.raycast(o, [-q[0], -q[1], -q[2]]);
    if (isFinite(t)) e.push(Math.abs(t - 0.3));
  }
  e.sort((a, b) => a - b); return [e[e.length >> 1], e[Math.floor(e.length * 0.9)]];
}
// Renk hatası: gerçek doku rengine ortalama mutlak fark (0–255), dama kenarına 1 cm'den yakın olmayanlar
function colErr(pos, col, n) {
  let s = 0, c = 0;
  for (let k = 0; k < 4000; k++) {
    const i = Math.floor(rng() * n);
    const g = scene.colorAt(pos[i * 3], pos[i * 3 + 1], pos[i * 3 + 2]);
    s += (Math.abs(g[0] - col[i * 3]) + Math.abs(g[1] - col[i * 3 + 1]) + Math.abs(g[2] - col[i * 3 + 2])) / 3; c++;
  }
  return s / c;
}
const mesh = vol.extractMesh();
const [sm, s90] = posErr(sp.pos, sp.nor, sp.count), [mm, m90] = posErr(mesh.pos, mesh.nor, mesh.vcount);
const ce = colErr(sp.pos, sp.col, sp.count), me = colErr(mesh.pos, mesh.col, mesh.vcount);
console.log(`✓ konum hatası  splat: medyan ${(sm * 1000).toFixed(1)} mm, %90 ${(s90 * 1000).toFixed(1)} mm · mesh: ${(mm * 1000).toFixed(1)} / ${(m90 * 1000).toFixed(1)} mm`);
console.log(`✓ renk hatası   splat: ${ce.toFixed(1)} · voksel rengi (mesh): ${me.toFixed(1)}  (0–255 ort. mutlak fark)`);
console.log(`  yoğunluk      splat: ${sp.count.toLocaleString()} · mesh köşesi: ${mesh.vcount.toLocaleString()}`);
assert(sm < 0.006 && s90 < 0.02, "splat konumu yüzeyden uzak");
assert(ce < me * 0.7, "splat rengi voksel renginden belirgin iyi değil");

// Delik doldurma: dolgu splatları yalnızca splatsız yerlere
{
  const f = C.fillSplatHoles(sp, mesh, vol.voxel);
  console.log(`✓ delik doldurma: ${f.filled.toLocaleString()} dolgu splatı (mesh köşesi ${mesh.vcount.toLocaleString()})`);
  assert(f.filled > 0 && f.filled < mesh.vcount * 0.3, "dolgu oranı");
  const back = C.parseSplatPLY(C.writeSplatPLY(f));
  assert(back.count === f.count && back.rad && Math.abs(back.rad[f.count - 1] - vol.voxel * 1.0) < 1e-4 && Math.abs(back.rad[0] - sp.radius) < 1e-4, "dolgu yarıçapları PLY'de korunmalı");
}
// 3DGS PLY yaz → oku
const ply = C.writeSplatPLY(sp);
const back = C.parseSplatPLY(ply);
let dmax = 0, cmax = 0;
for (let i = 0; i < sp.count; i += 101) {
  for (let a = 0; a < 3; a++) { dmax = Math.max(dmax, Math.abs(back.pos[i * 3 + a] - sp.pos[i * 3 + a])); cmax = Math.max(cmax, Math.abs(back.col[i * 3 + a] - sp.col[i * 3 + a])); }
}
assert(back.count === sp.count && dmax < 1e-5 && cmax <= 1, "splat PLY gidiş-dönüş");
assert(Math.abs(back.radius - sp.radius) < 1e-4, "splat yarıçapı " + back.radius);
// 3DGS kovaryansı: ince eksen (scale_2, yerel z) normal yönünde mi?
{
  const txt = new TextDecoder().decode(new Uint8Array(ply, 0, 800)), he = txt.indexOf("end_header\n") + 11;
  const f = new Float32Array(ply.slice(he)), st = 17; // slice → hizalı kopya
  let worst = 1;
  for (let i = 0; i < sp.count; i += 997) {
    const [w, x, y, z] = [f[i * st + 13], f[i * st + 14], f[i * st + 15], f[i * st + 16]];
    // R·ẑ = 3. sütun
    const zc = [2 * (x * z + w * y), 2 * (y * z - w * x), 1 - 2 * (x * x + y * y)];
    const dot = zc[0] * f[i * st + 3] + zc[1] * f[i * st + 4] + zc[2] * f[i * st + 5];
    worst = Math.min(worst, dot);
  }
  assert(worst > 0.999, "splat dönüşü normale uymuyor " + worst);
}
console.log(`✓ 3DGS PLY: ${(ply.byteLength / 1048576).toFixed(1)} MB, gidiş-dönüş ve kovaryans yönü doğru`);

// COLMAP: images.txt pozu + cameras.txt iç parametreleri ile bir splatı izdüşür → anahtar karedeki piksel rengi
{
  const model = C.colmapModel(kfs, sp);
  const cams = model["sparse/0/cameras.txt"].split("\n").filter((l) => l && l[0] !== "#").map((l) => l.split(" "));
  const imgs = model["sparse/0/images.txt"].split("\n").filter((l) => l && l[0] !== "#").map((l) => l.split(" "));
  assert(cams.length === kfs.length && imgs.length === kfs.length, "COLMAP satır sayısı");
  let agree = 0, tot = 0, maxPx = 0;
  for (let k = 0; k < 20000; k++) {
    const j = Math.floor(rng() * kfs.length), i = Math.floor(rng() * sp.count);
    const [, qw, qx, qy, qz, tx, ty, tz] = imgs[j].map(Number), [, , w, h, fx, fy, cx, cy] = cams[j].map((v, a) => (a > 1 ? Number(v) : v));
    const X = [sp.pos[i * 3], -sp.pos[i * 3 + 1], -sp.pos[i * 3 + 2]];
    const R = [[1 - 2 * (qy * qy + qz * qz), 2 * (qx * qy - qz * qw), 2 * (qx * qz + qy * qw)], [2 * (qx * qy + qz * qw), 1 - 2 * (qx * qx + qz * qz), 2 * (qy * qz - qx * qw)], [2 * (qx * qz - qy * qw), 2 * (qy * qz + qx * qw), 1 - 2 * (qx * qx + qy * qy)]];
    const c = R.map((r, a) => r[0] * X[0] + r[1] * X[1] + r[2] * X[2] + [tx, ty, tz][a]);
    if (c[2] < 0.3) continue;
    const u = fx * c[0] / c[2] + cx, v = fy * c[1] / c[2] + cy;
    if (u < 2 || v < 2 || u > w - 2 || v > h - 2) continue;
    // beklenen piksel: kendi projeksiyonumuzla (P · M⁻¹), satır üstten
    const Mi = C.invertRigid(kfs[j].M), Pm = kfs[j].P, wp = [sp.pos[i * 3], sp.pos[i * 3 + 1], sp.pos[i * 3 + 2]];
    const vc = C.transformPoint(Mi, wp, [0, 0, 0]);
    const cx_ = Pm[0] * vc[0] + Pm[8] * vc[2] + Pm[12], cy_ = Pm[5] * vc[1] + Pm[9] * vc[2] + Pm[13], cw_ = -vc[2];
    const eu = (cx_ / cw_ + 1) / 2 * w, ev = (1 - cy_ / cw_) / 2 * h;
    const err = Math.hypot(eu - u, ev - v);
    tot++; if (err < 0.01) agree++; maxPx = Math.max(maxPx, err);
  }
  console.log(`✓ COLMAP izdüşümü: ${tot} örnekte en büyük piksel farkı ${maxPx.toExponential(1)}`);
  assert(tot > 500 && agree === tot, "COLMAP pozları/iç parametreleri görüntüyle uyuşmuyor");

  // ZIP + PNG: sistem unzip ile doğrula
  const files = [];
  kfs.slice(0, 3).forEach((kf, i) => {
    const top = new Uint8Array(kf.CW * kf.CH * 4);
    for (let r = 0; r < kf.CH; r++) top.set(kf.color.subarray((kf.CH - 1 - r) * kf.CW * 4, (kf.CH - r) * kf.CW * 4), r * kf.CW * 4);
    files.push({ name: `images/frame_${String(i + 1).padStart(5, "0")}.png`, data: C.encodePNG(top, kf.CW, kf.CH) });
  });
  for (const [k, v] of Object.entries(model)) files.push({ name: k, data: v });
  const zip = C.zipStore(files);
  const out = path.join(__dirname, "..", "test-output"); fs.mkdirSync(out, { recursive: true });
  fs.writeFileSync(path.join(out, "colmap_test.zip"), zip);
  const r = require("child_process").spawnSync("unzip", ["-t", path.join(out, "colmap_test.zip")], { encoding: "utf8" });
  assert(r.status === 0 && /No errors/.test(r.stdout), "ZIP bozuk: " + r.stdout + r.stderr);
  fs.writeFileSync(path.join(out, "kf0.png"), files[0].data);
  console.log(`✓ ZIP (${files.length} dosya) ve PNG geçerli`);
}
fs.writeFileSync(path.join(__dirname, "..", "test-output", "splats.ply"), Buffer.from(ply));
console.log("SPLAT TESTLERİ GEÇTİ");
