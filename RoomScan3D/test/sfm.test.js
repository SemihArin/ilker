// node test/sfm.test.js — ARCore'suz tarama: konum VERİLMEDEN, yalnızca kimlikli izler + odak + yerçekiminden
// fotoğraf konumları (SfM), sonra fotoğraflardan model (MVS). Gerçek konumlarla karşılaştırılır.
const assert = (c, m) => { if (!c) { console.error("✗ " + m); process.exit(1); } };
const C = require("../scan-core.js"), MVS = require("../mvs.js"), SFM = require("../sfm.js"), { makeOrbit, alignToTruth } = require("./object-scene.js");
const FULL = !!process.env.FULL;
let seed = 21; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const gauss = () => { let s = 0; for (let k = 0; k < 6; k++) s += rng(); return (s - 3) / Math.sqrt(0.5); };
let t = Date.now();
const sc = makeOrbit({ rings: [[28, 36], [52, 24]] });
console.log(`✓ sentetik nesne: ${sc.views.length} foto (${Date.now() - t} ms)`);
const FN = +(process.env.FOCUS_NOISE ?? 0.1);
// telefonun kaydettiği: iç parametreler, yerçekimi (kamera çerçevesinde yukarı), odak mesafesi (gürültülü), kimlikli izler
const views = sc.views.map((v) => {
  const M = v.Mtrue, up = [M[1], M[5], M[9]]; // Rᵀ·(0,1,0) = R'nin 2. satırı
  // odak: görüntü merkezindeki yüzeye (optik eksen boyunca ilk çarpma) uzaklık
  const fwd = [-M[8], -M[9], -M[10]], z = sc.raycast([M[12], M[13], M[14]], fwd).t;
  return { W: v.W, H: v.H, fx: v.fx, fy: v.fy, cx: v.cx, cy: v.cy, up: up.map((x) => x + gauss() * 0.01), focusM: z * (1 + gauss() * FN) };
});
const tracks = sc.idTracks(1500);
t = Date.now();
const r = SFM.solve(views, tracks, {});
assert(r.ok, "SfM: " + r.reason);
console.log(`✓ SfM: ${r.registered}/${r.total} foto, ${r.tracks} nokta, yansıtma hatası ${r.rms.toFixed(2)} px, başlangıç ${r.init.i}–${r.init.j} (${r.init.deg.toFixed(1)}°) · ${Date.now() - t} ms`);
console.log(`  ölçek: ${r.scale.source} (${r.scale.views} foto, dağılım %${((r.scale.spread || 0) * 100).toFixed(0)}) · yukarı: ${r.up.source} (%90 sapma ${r.up.spreadDeg?.toFixed(2)}°)`);
assert(r.registered >= r.total * 0.95, "fotoğrafların hepsine yakını kaydedilmeli");
// göreli konum hatası (çerçeveden bağımsız) ve ölçek hatası
const ids = r.poses.map((M, i) => (M ? i : -1)).filter((i) => i >= 0);
let ea = [], es = [];
for (let a = 0; a < ids.length; a++) for (let b = a + 1; b < ids.length; b++) {
  const i = ids[a], j = ids[b], A = C.mul4(C.invertRigid(r.poses[i]), r.poses[j]), B = C.mul4(C.invertRigid(sc.views[i].Mtrue), sc.views[j].Mtrue);
  let tr = 0; for (let x = 0; x < 3; x++) for (let y = 0; y < 3; y++) tr += A[x * 4 + y] * B[x * 4 + y];
  ea.push((Math.acos(Math.max(-1, Math.min(1, (tr - 1) / 2))) * 180) / Math.PI);
  const da = Math.hypot(A[12], A[13], A[14]), db = Math.hypot(B[12], B[13], B[14]); if (db > 0.1) es.push(da / db);
}
ea.sort((a, b) => a - b); es.sort((a, b) => a - b);
const scaleErr = es[es.length >> 1] - 1;
// yukarı yön: dünya +Y gerçek yukarıyla ne kadar örtüşüyor (gerçek sahnede +Y yukarı)
const Rt = r.poses[ids[0]], Tt = sc.views[ids[0]].Mtrue, upEst = [Rt[1], Rt[5], Rt[9]], upTrue = [Tt[1], Tt[5], Tt[9]];
const upErr = (Math.acos(Math.max(-1, Math.min(1, upEst[0] * upTrue[0] + upEst[1] * upTrue[1] + upEst[2] * upTrue[2]))) * 180) / Math.PI;
console.log(`  göreli açı hatası ortanca ${ea[ea.length >> 1].toFixed(3)}°, %90 ${ea[Math.floor(ea.length * 0.9)].toFixed(3)}° · ölçek hatası %${(scaleErr * 100).toFixed(1)} · yukarı yön hatası ${upErr.toFixed(2)}°`);
assert(ea[ea.length >> 1] < 0.1, "göreli açı");
assert(Math.abs(scaleErr) < 0.06, "odak mesafesinden ölçek (±%6)");
assert(upErr < 1, "yukarı yön");
// gerçek telefona benzer: izlerde ~0.7 piksel gürültü (KLT) → yine çözülmeli
{
  const noisy = tracks.map((t) => ({ id: t.id, obs: t.obs.map((o) => ({ i: o.i, u: o.u + gauss() * 0.7, v: o.v + gauss() * 0.7 })) }));
  const rn = SFM.solve(views, noisy, {});
  assert(rn.ok && rn.registered >= rn.total * 0.95, "gürültülü izlerle de çözülmeli");
  console.log(`✓ 0.7 px gürültülü izler: ${rn.registered}/${rn.total} foto, yansıtma hatası ${rn.rms.toFixed(2)} px`);
}
// yerinde dönme (konum değişmiyor): başlangıç bulunamaz → çökme yok, anlaşılır neden + boş konum listesi
{
  const Mc = sc.views[0].Mtrue, P = [];
  for (let k = 0; k < 300; k++) { const d = [rng() * 2 - 1, rng() * 2 - 1, -1 - rng()], z = 0.5 + rng() * 2; P.push([Mc[12] + d[0] * z, Mc[13] + d[1] * z, Mc[14] + d[2] * z]); }
  const rv = [], rt = new Map();
  for (let i = 0; i < 30; i++) {
    const a = (i * 1.5 * Math.PI) / 180, M = C.mul4(Mc, Float32Array.from([Math.cos(a), 0, -Math.sin(a), 0, 0, 1, 0, 0, Math.sin(a), 0, Math.cos(a), 0, 0, 0, 0, 1]));
    const v = { W: 640, H: 480, fx: 520, fy: 520, cx: 320, cy: 240 }; rv.push(v);
    const Mi = C.invertRigid(M);
    P.forEach((X, k) => { const p = MVS.project(Mi, v, X); if (p && p[0] > 0 && p[0] < 640 && p[1] > 0 && p[1] < 480) { if (!rt.has(k)) rt.set(k, []); rt.get(k).push({ i, u: p[0], v: p[1] }); } });
  }
  const rr = SFM.solve(rv, [...rt].map(([id, obs]) => ({ id, obs })), {});
  assert(!rr.ok && Array.isArray(rr.poses) && /yürü/.test(rr.reason), "yerinde dönmede açıklayıcı hata");
  console.log("✓ yerinde dönme: " + rr.reason.slice(0, 110) + "…");
}
if (FULL) {
  // fotoğraflardan model: SfM konumlarıyla
  t = Date.now();
  const mv = sc.views.map((v, i) => Object.assign({}, v, { M: r.poses[i] })).filter((v) => v.M);
  const res = MVS.reconstruct(mv, { width: 192, planes: 80, idTracks: r.idTracks });
  // ölçek hatası boyuta yansır; yüzey doğruluğu için ölçek düzeltilip katı hizalanır (konumlar da aynı ölçekle)
  const s = 1 / (1 + scaleErr);
  const sp = res.poses.map((M) => { const q = Float32Array.from(M); q[12] *= s; q[13] *= s; q[14] *= s; return q; });
  const ap = alignToTruth(sp, sc.views.filter((v, i) => r.poses[i]));
  const m = res.mesh, e = [];
  for (let i = 0; i < m.vcount; i += 7) { const q = ap([m.pos[i * 3] * s, m.pos[i * 3 + 1] * s, m.pos[i * 3 + 2] * s]); e.push(sc.surfDist(q)); }
  e.sort((a, b) => a - b);
  console.log(`✓ model: ${m.tcount} üçgen · yüzey hatası (ölçek düzeltilmiş) medyan ${(e[e.length >> 1] * 1000).toFixed(2)} mm · ${(Date.now() - t) / 1000} sn` + (res.object ? ` · nesne ${res.object.size.map((x) => (x * 100).toFixed(1)).join(" × ")} cm (gerçek 18 × 22 × 12)` : ""));
  assert(e[e.length >> 1] < 0.002, "model doğruluğu");
}
console.log("ARCORE'SUZ TARAMA (SfM) TESTİ GEÇTİ");
