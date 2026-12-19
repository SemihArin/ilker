// Sanal oda takibi (RoomTracker): ARCore poz hatalarına karşı (titreşim, yavaş kayma, sıçrama, kaçırılma).
// Gerçek pozu bilinen sentetik yerel kayıt; ARCore pozu = E_k · gerçek poz. Takipçi modeli kendi ilk
// koordinatında tutmalı: küçük hataları yok saymalı, büyükleri düzeltmeli, kaybolunca yeniden bulmalı.
const C = require("../scan-core.js");
const { makeNativeRecording } = require("./native-rec.js");
const assert = (c, m) => { if (!c) { console.error("✗ " + m); process.exit(1); } };
let seed = 11; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
const gauss = () => Math.sqrt(-2 * Math.log(rng() + 1e-12)) * Math.cos(2 * Math.PI * rng());

const { scene, bin } = makeNativeRecording();
const recs = [...C.nativeFrames(bin)];
const N = recs.length;
// Gerçekçi zaman: kareler 0,1 sn arayla; duraklar arası yürüme 4 sn (sentetik yol durak değiştirirken ışınlanır)
{ let t = 0; recs.forEach((r, k) => { t += k && k % 60 === 0 ? 4 : 0.1; r.t = t; r.frame.t = t; }); }
const E = (yaw, tx, ty, tz) => { const c = Math.cos(yaw), s = Math.sin(yaw); return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, tx, ty, tz, 1]); };
const deg = Math.PI / 180;
const scenarios = {
  temiz: () => E(0, 0, 0, 0),
  titreşim: () => E(gauss() * 0.3 * deg, gauss() * 0.005, gauss() * 0.003, gauss() * 0.005),
  kayma: (k) => E((k / N) * 2.5 * deg, (k / N) * 0.1, (k / N) * 0.02, (k / N) * -0.06), // ~12 cm + 2,5° (ARCore'un tipik %1'lik kaymasından kötü)
  sıçrama: (k) => (k < 100 ? E(0, 0, 0, 0) : E(9 * deg, 0.32, 0.02, -0.18)),
  kaçırılma: (k) => (k < 130 ? E(0, 0, 0, 0) : E(100 * deg, 1.4, 0.05, 0.6)),
};
function surfErr(mesh) {
  const e = [];
  for (let k = 0; k < 3000; k++) {
    const i = Math.floor(rng() * mesh.vcount), p = [mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]], n = [mesh.nor[i * 3], mesh.nor[i * 3 + 1], mesh.nor[i * 3 + 2]];
    const t = scene.raycast([p[0] + n[0] * 0.3, p[1] + n[1] * 0.3, p[2] + n[2] * 0.3], [-n[0], -n[1], -n[2]]);
    e.push(isFinite(t) ? Math.abs(t - 0.3) : 0.3);
  }
  e.sort((a, b) => a - b); return { med: e[e.length >> 1], p90: e[Math.floor(e.length * 0.9)] };
}
const area = (r) => (r.ok ? (r.rooms ? r.rooms.reduce((s, q) => s + q.area, 0) : r.area) : NaN);
function run(name, track) {
  seed = 11 + name.length; // aynı senaryo → aynı titreşim
  const vol = new C.TSDFVolume({ voxel: +process.env.TVOX || 0.04, maxDepth: 5, angleWeight: process.env.ANGLE === "1" }), tk = track ? C.RoomTracker(vol) : null;
  const perr = [], events = []; let t0 = Date.now();
  recs.forEach((r, k) => {
    const Ek = scenarios[name](k), f = Object.assign({}, r.frame, { M: C.mul4(Ek, r.frame.M) });
    let M = f.M, integ = true;
    if (tk) { const res = tk.process(f); integ = res.integrate; M = res.M; if (res.replay) for (const h of res.replay) vol.integrate(Object.assign({}, h.frame, { M: h.M })); if (res.event) events.push(`${k}:${res.event}(${(res.jump ? res.jump.t * 100 : 0).toFixed(0)}cm)`); }
    if (!integ) return;
    vol.integrate(Object.assign(f, { M }));
    perr.push(Math.hypot(M[12] - r.frame.M[12], M[13] - r.frame.M[13], M[14] - r.frame.M[14])); // işlenen karenin konum hatası
  });
  const ms = (Date.now() - t0) / N;
  const mesh = vol.extractMesh(), room = C.analyzeMesh(mesh, { trajectory: vol.trajectory, voxel: vol.voxel }), se = surfErr(mesh);
  perr.sort((a, b) => a - b);
  return { se, area: area(room), rooms: room.rooms ? room.rooms.length : 0, used: perr.length, pmed: perr[perr.length >> 1], pmax: perr[perr.length - 1], stats: tk && tk.stats, events, ms };
}
const mm = (v) => (v * 1000).toFixed(1);
const R = {};
for (const name of Object.keys(scenarios)) {
  const a = run(name, false), b = run(name, true); R[name] = { a, b };
  console.log(`\n[${name}]`);
  console.log(`  takipsiz:  yüzey %90 ${mm(a.se.p90)} mm · alan ${a.area.toFixed(2)} m² (${a.rooms} oda) · kare konum hatası ortanca ${mm(a.pmed)} / maks ${mm(a.pmax)} mm`);
  console.log(`  sanal oda: yüzey %90 ${mm(b.se.p90)} mm · alan ${b.area.toFixed(2)} m² (${b.rooms} oda) · kare konum hatası ortanca ${mm(b.pmed)} / maks ${mm(b.pmax)} mm · ${b.used}/${N} kare işlendi · ${b.ms.toFixed(1)} ms/kare`);
  const s = b.stats;
  console.log(`  olaylar: ${b.events.join(" ") || "—"} | yok sayılan küçük sapma ${s.ignored}, düzeltme ${s.corrections}, yeniden bulma ${s.relocs}, kayıp ${s.lostEvents}, bekletilen ${s.held}`);
}
const TA = 27.48;
// 1) Temiz: takipçi zarar vermemeli
assert(R.temiz.b.stats.corrections === 0 && R.temiz.b.stats.relocs === 0, "temiz veride düzeltme olmamalı");
assert(R.temiz.b.se.p90 <= R.temiz.a.se.p90 * 1.1 + 0.001 && Math.abs(R.temiz.b.area - TA) < 0.8, "temiz veride kalite korunmalı");
// 2) Titreşim: küçük sapmalar yok sayılır
assert(R.titreşim.b.stats.corrections <= 2 && R.titreşim.b.stats.relocs === 0, "titreşim yok sayılmalı");
assert(R.titreşim.b.se.p90 <= R.titreşim.a.se.p90 * 1.15 + 0.001, "titreşimde kalite korunmalı");
// 3) Yavaş kayma: ölü bölgeyi aşınca düzeltilir → konum hatası ölü bölge mertebesinde kalır
// (bilinmeyen bölgede biriken kayma fiziksel olarak ölçülemez; bilinen yere bakınca düzeltilir)
assert(R.kayma.b.stats.corrections >= 2 && R.kayma.b.pmed < R.kayma.a.pmed * 0.75, "kayma (kısmen) düzeltilmeli");
assert(R.kayma.b.se.p90 < R.kayma.a.se.p90 * 0.7, "kaymada yüzey daha doğru olmalı");
// 4) Sıçrama: iki karede doğrulanıp düzeltilir
assert(R.sıçrama.b.stats.corrections + R.sıçrama.b.stats.relocs >= 1 && R.sıçrama.b.pmax < 0.06, "sıçrama düzeltilmeli");
assert(R.sıçrama.b.se.p90 < R.sıçrama.a.se.p90 * 0.6 && Math.abs(R.sıçrama.b.area - TA) < 1.0, "sıçramada model sağlam kalmalı");
// 5) Kaçırılma (1,5 m + 100°): yerel hizalama tutmaz → kayıp → 2B aramayla yeniden bulunur
assert(R.kaçırılma.b.stats.relocs >= 1 && R.kaçırılma.b.pmax < 0.06, "kaçırılmadan sonra yeniden bulunmalı");
assert(R.kaçırılma.b.se.p90 < R.kaçırılma.a.se.p90 * 0.6 && Math.abs(R.kaçırılma.b.area - TA) < 1.0, "kaçırılmada model sağlam kalmalı");
console.log("\nSANAL ODA TAKİBİ TESTLERİ GEÇTİ");
