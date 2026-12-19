// Nesne modu (MVS) testi: sentetik nesnenin etrafında 40 fotoğraf → derinlik haritaları → tutarlılık → model.
// Ölçüler: yüzey doğruluğu (mesh köşesinin gerçek yüzeye uzaklığı) ve tamlık (gerçek yüzey noktasının modele uzaklığı).
const assert = (c, m) => { if (!c) { console.error("✗ " + m); process.exit(1); } };
const C = require("../scan-core.js"), MVS = require("../mvs.js"), { makeOrbit } = require("./object-scene.js");
const NOISE = process.env.POSE_NOISE ? process.env.POSE_NOISE.split(",").map(Number) : null; // ör. "0.002,0.2" (m, derece)
let t = Date.now();
const sc = makeOrbit({ poseNoise: NOISE });
console.log(`✓ sentetik nesne: ${sc.views.length} foto ${sc.views[0].W}×${sc.views[0].H} (${Date.now() - t} ms)`);
const B = MVS.objectBounds(sc.views);
assert(Math.hypot(B.center[0], B.center[1] - 0.08, B.center[2]) < 0.01, "nesne merkezi " + B.center);
t = Date.now();
const res = MVS.reconstruct(sc.views, { width: +(process.env.WIDTH || 256), planes: +(process.env.PLANES || 96) });
const { mesh, stats } = res;
console.log(`  merkez ${B.center.map((v) => v.toFixed(3))} yarıçap ${B.radius.toFixed(3)} m · voksel ${(res.voxel * 1000).toFixed(1)} mm · ${stats.kept}/${stats.total} tutarlı derinlik pikseli · ${mesh.vcount} köşe, ${mesh.tcount} üçgen · ${(stats.ms / 1000).toFixed(1)} sn (derinlik ${(stats.msDepth / 1000).toFixed(1)} sn)`);
// fotoğraf konumu hatası (ARCore gürültüsü → iyileştirme sonrası), gerçek pozlara göre
const perr = (Ms) => { const e = Ms.map((M, i) => { const T = sc.views[i].Mtrue; return Math.hypot(M[12] - T[12], M[13] - T[13], M[14] - T[14]); }).sort((a, b) => a - b); return 1000 * e[e.length >> 1]; };
const aerr = (Ms) => { const e = Ms.map((M, i) => { const T = sc.views[i].Mtrue; let tr = 0; for (let a = 0; a < 3; a++) for (let b = 0; b < 3; b++) tr += M[a * 4 + b] * T[a * 4 + b]; return Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * 180 / Math.PI; }).sort((a, b) => a - b); return e[e.length >> 1]; };
console.log(`  fotoğraf konumu hatası (ortanca): ARCore ${perr(sc.views.map((v) => v.M)).toFixed(2)} mm / ${aerr(sc.views.map((v) => v.M)).toFixed(3)}° → iyileştirilmiş ${perr(res.poses).toFixed(2)} mm / ${aerr(res.poses).toFixed(3)}°`);
if (NOISE) assert(aerr(res.poses) < aerr(sc.views.map((v) => v.M)), "poz iyileştirme açı hatasını azaltmalı");
// doğruluk (masa düzlemi ve nesneler; arka plan küre dışında kalmalı)
const e = [];
for (let i = 0; i < mesh.vcount; i++) e.push(sc.surfDist([mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]]));
e.sort((a, b) => a - b);
const med = e[e.length >> 1], p90 = e[Math.floor(e.length * 0.9)], far = e.filter((x) => x > 0.01).length / e.length;
// tamlık: nesne yüzeyindeki örnek noktalara en yakın köşe (uzamsal ızgara)
const cell = 0.004, grid = new Map(), key = (x, y, z) => `${Math.floor(x / cell)},${Math.floor(y / cell)},${Math.floor(z / cell)}`;
for (let i = 0; i < mesh.vcount; i++) { const k = key(mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]); (grid.get(k) || grid.set(k, []).get(k)).push(i); }
let seed = 9; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const S = sc.surfaceSamples(3000, rng); let near = 0;
for (const p of S) {
  let best = Infinity;
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
    const L = grid.get(`${Math.floor(p[0] / cell) + dx},${Math.floor(p[1] / cell) + dy},${Math.floor(p[2] / cell) + dz}`); if (!L) continue;
    for (const i of L) best = Math.min(best, Math.hypot(mesh.pos[i * 3] - p[0], mesh.pos[i * 3 + 1] - p[1], mesh.pos[i * 3 + 2] - p[2]));
  }
  if (best < 0.003) near++;
}
const comp = near / S.length;
// renk: köşe rengi o noktadaki gerçek dokuya yakın mı (sahne gölgelemesiz → ortalama mutlak fark)
console.log(`✓ doğruluk: medyan ${(med * 1000).toFixed(2)} mm, %90 ${(p90 * 1000).toFixed(2)} mm, >1 cm köşe %${(100 * far).toFixed(2)} · tamlık (3 mm içinde) %${(100 * comp).toFixed(1)} · renkli köşe %${(100 * mesh.colored / mesh.vcount).toFixed(1)}`);
const lim = NOISE ? 3 : 1;
assert(mesh.vcount > 20000, "köşe sayısı");
assert(med < 0.001 * lim && p90 < 0.003 * lim, "yüzey doğruluğu");
assert(far < 0.02, "uzak (hayalet) köşe oranı");
assert(comp > (NOISE ? 0.6 : 0.8), "tamlık");
const obj = MVS.toOBJ(mesh); assert(obj.startsWith("# RoomScan3D") && obj.includes("\nf "), "OBJ");
console.log("NESNE MODU (MVS) TESTİ GEÇTİ");
