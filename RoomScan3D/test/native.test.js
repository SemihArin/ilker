// Yerel (Android) kayıt yolu: frames.bin ayrıştırma, ARCore güven ağırlıklı füzyon, ayrı renk projeksiyonlu splat, odak raporu.
const C = require("../scan-core.js");
const fs = require("fs"), path = require("path");
const assert = (c, m) => { if (!c) { console.error("✗ " + m); process.exit(1); } };
let seed = 5; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);

// 1) Kotlin RecordFormat'ın yazdığı örnek dosya (CoreTest.recordLayout) aynı biçimde okunmalı
{
  const f = path.join(__dirname, "..", "..", "RoomScan3D-Android", "app", "build", "rs3f-sample.bin");
  if (fs.existsSync(f)) {
    const b = fs.readFileSync(f), recs = [...C.nativeFrames(new Uint8Array(b), { fix: "none" })];
    assert(recs.length === 2, "iki örnek kare");
    const r = recs[1];
    assert(r.t === 12.5 && r.M[15] === 15 && r.W === 4 && r.H === 3 && Math.abs(r.fy - 101) < 1e-6 && r.cy === 1.5, "başlık");
    assert(Math.abs(r.focusD - 0.7) < 1e-6 && r.lensState === 0 && r.afState === 4 && r.centerDepth === 1.25, "odak alanları");
    assert(Math.abs(r.frame.depth[11] - 1.1) < 1e-6 && r.frame.conf[0] === 200 && r.frame.color[5] === 4 && r.frame.color[4] === 3, "derinlik/güven/renk");
    const raw2 = [...C.nativeFrames(new Uint8Array(b), { fix: "none" })];
    assert(raw2[0].frame.dense === undefined && Math.abs(raw2[1].frame.dense[3] - 2.003) < 1e-6 && Math.abs(raw2[1].frame.depth[11] - 1.1) < 1e-6, "yoğun derinlik düzlemi (bayrak bit0)");
    console.log("✓ Kotlin kayıt biçimi ↔ scan-core.nativeFrames uyumlu (yoğun derinlik düzlemi dahil)");
  } else console.log("! Kotlin örnek dosyası yok (önce: gradle testDebugUnitTest); biçim uyumu atlandı");
}

// 1b) Sinir ağı (ml/depthfix.json): JS çıkarımı PyTorch ile aynı sonucu vermeli; karma ayıklama kuralların alt kümesi
{
  const ref = require("./depthfix-ref.json"), net = new C.DepthFixNet(require("../ml/depthfix.json"));
  const o = net.run(Float32Array.from(ref.raw), Uint8Array.from(ref.conf), Float32Array.from(ref.dense), ref.W, ref.H);
  let m = 0; for (let i = 0; i < o.length; i++) m = Math.max(m, Math.abs(o[i] - ref.out[i]));
  assert(m < 2e-4, "DepthFixNet JS ↔ PyTorch farkı " + m);
  const mk = () => ({ W: ref.W, H: ref.H, depth: Float32Array.from(ref.raw), conf: Uint8Array.from(ref.conf), dense: Float32Array.from(ref.dense), fx: 6, fy: 6 });
  const a = C.fixDepth(mk(), { fix: "rules" }), b = C.fixDepth(mk(), { fix: "hybrid", net, threshold: 0.1 });
  let na = 0, nb = 0, sub = true;
  for (let i = 0; i < a.depth.length; i++) { if (a.depth[i] > 0) na++; if (b.depth[i] > 0) { nb++; if (b.depth[i] !== a.depth[i]) sub = false; } }
  assert(na > 0 && nb <= na && sub && a.dense === undefined, "karma ayıklama");
  console.log(`✓ DepthFixNet: JS ↔ PyTorch en büyük fark ${m.toExponential(1)} · kurallar ${na} piksel, karma ${nb}`);
}

// 2) Sentetik yerel kayıt: yatay sensör (160×120, 4:3), ayrı 16:9 renk kamerası, güven görüntüsü
const { makeNativeRecording } = require("./native-rec.js");
const { scene, bin, keys, poses, KW, KH, kfx, kfy, kcx, kcy, A, total } = makeNativeRecording();
console.log(`✓ sentetik yerel kayıt: ${poses.length} kare, ${keys.length} anahtar kare, ${(total / 1048576).toFixed(1)} MB`);

function run(useConf) {
  const vol = new C.TSDFVolume({ voxel: 0.04, maxDepth: 5 }), recs = [];
  for (const r of C.nativeFrames(bin)) { recs.push(r); vol.integrate(useConf ? r.frame : Object.assign({}, r.frame, { conf: null })); }
  const mesh = vol.extractMesh(), room = C.analyzeMesh(mesh, { trajectory: vol.trajectory, voxel: vol.voxel });
  return { vol, mesh, room, recs };
}
// mesh yüzeyinin gerçek yüzeye uzaklığı
function surfErr(mesh) {
  const e = [];
  for (let k = 0; k < 3000; k++) {
    const i = Math.floor(rng() * mesh.vcount), p = [mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]], n = [mesh.nor[i * 3], mesh.nor[i * 3 + 1], mesh.nor[i * 3 + 2]];
    const t = scene.raycast([p[0] + n[0] * 0.3, p[1] + n[1] * 0.3, p[2] + n[2] * 0.3], [-n[0], -n[1], -n[2]]);
    e.push(isFinite(t) ? Math.abs(t - 0.3) : 0.3);
  }
  e.sort((a, b) => a - b); return [e[e.length >> 1], e[Math.floor(e.length * 0.9)]];
}
const withC = run(true), noC = run(false);
const [m1, p1] = surfErr(withC.mesh), [m0, p0] = surfErr(noC.mesh);
const area = (r) => (r.ok ? r.rooms ? r.rooms.reduce((s, q) => s + q.area, 0) : r.area : NaN);
console.log(`✓ güvenle:   yüzey hatası medyan ${(m1 * 1000).toFixed(1)} / %90 ${(p1 * 1000).toFixed(1)} mm · ${withC.mesh.vcount} köşe · alan ${area(withC.room).toFixed(2)} m² (${withC.room.rooms ? withC.room.rooms.length : 0} oda)`);
console.log(`  güvensiz:  yüzey hatası medyan ${(m0 * 1000).toFixed(1)} / %90 ${(p0 * 1000).toFixed(1)} mm · ${noC.mesh.vcount} köşe · alan ${area(noC.room).toFixed(2)} m²`);
assert(withC.room.ok && Math.abs(area(withC.room) - 27.48) < 0.8, "güven ağırlıklı füzyonla oda alanı");
assert(m1 < 0.004 && p1 < 0.02, "güvenle yüzey doğruluğu");
assert(withC.mesh.vcount > noC.mesh.vcount * 1.3 && m1 < m0 && Math.abs(area(withC.room) - 27.48) <= Math.abs(area(noC.room) - 27.48) + 0.02, "güven görüntüsü olmadan hatalı ölçümler kapsamayı bozmalı (güvenle daha iyi)");

// 3) Splat: renk kamerası derinlikten farklı (16:9, ayrı iç parametre)
const Pc = C.projFromIntrinsics(KW, KH, kfx, kfy, kcx, kcy);
const kfs = keys.map((k) => { const r = withC.recs[k.frame]; return Object.assign({}, r.frame, { color: k.color, CW: KW, CH: KH, colorFlip: true, Pc, imgW: KW, imgH: KH, sharpness: 1 }); });
const sp = C.buildSplats(withC.vol, kfs);
let ce = 0; for (let k = 0; k < 4000; k++) { const i = Math.floor(rng() * sp.count), g = scene.colorAt(sp.pos[i * 3], sp.pos[i * 3 + 1], sp.pos[i * 3 + 2]); ce += (Math.abs(g[0] - sp.col[i * 3]) + Math.abs(g[1] - sp.col[i * 3 + 1]) + Math.abs(g[2] - sp.col[i * 3 + 2])) / 3; }
ce /= 4000;
console.log(`✓ splat (ayrı renk kamerası): ${sp.count.toLocaleString()} splat, renk hatası ${ce.toFixed(1)}`);
assert(sp.count > 100000 && ce < 9, "ayrı projeksiyonlu splat rengi");
const cam = C.colmapModel(kfs, sp)["sparse/0/cameras.txt"].split("\n").find((l) => l && l[0] !== "#").split(" ");
assert(+cam[2] === KW && +cam[3] === KH && Math.abs(+cam[4] - kfx) < 0.01 && Math.abs(+cam[6] - kcx) < 0.01 && Math.abs(+cam[7] - kcy) < 0.01, "COLMAP iç parametreleri renk kamerasından: " + cam.join(" "));
console.log("✓ COLMAP iç parametreleri renk kamerasının:", cam.slice(1).join(" "));

// 4) Odak → mesafe
const fr = C.focusReport(withC.recs);
console.log("✓ odak raporu:", JSON.stringify({ settled: fr.settled, a: +fr.a.toFixed(3), b: +fr.b.toFixed(3), medRelErr: +fr.medRelErr.toFixed(3), p90: +fr.p90RelErr.toFixed(3) }));
assert(fr.ok && Math.abs(fr.a - A) < 0.06 && fr.medRelErr < 0.04, "odak kalibrasyonu");
console.log("YEREL KAYIT TESTLERİ GEÇTİ");
