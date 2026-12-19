// Kural ayarı (uçtan uca): sanal oda kayıtlarında rastgele arama (amaç aşağıda: yüzey, hayalet, oda alanı).
// Ayar ilk yarıdaki kayıtlarla yapılır, sonuç ikinci yarıda (görülmemiş odalar) raporlanır.
// Kullanım: node ml/tune_rules.js <kayıt öneki>...   [N=deneme sayısı]
const fs = require("fs"), path = require("path");
const C = require(path.join(__dirname, "..", "scan-core.js"));
const { evalOne } = require("./fusion_eval.js");
const pres = process.argv.slice(2), half = Math.ceil(pres.length / 2);
const load = (p) => ({ buf: fs.readFileSync(p + ".bin"), sc: JSON.parse(fs.readFileSync(p + ".json")) });
const tr = pres.slice(0, half).map(load), te = pres.slice(half).map(load);
// amaç: doğru yüzey − 20 × hayalet yüzey − 150 × oda alanı göreli hatası (oda bulunamazsa hata 1)
const obj = (rs) => rs.reduce((s, r) => s + r.good - 20 * r.ghostArea - 150 * (isFinite(r.area) ? Math.min(1, Math.abs(r.area - r.trueArea) / r.trueArea) : 1), 0) / rs.length;
const run = (set, rules) => set.map((d) => evalOne(d.buf, d.sc, { fix: "rules", rules }));
let seed = 7; const rnd = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff);
let best = { rules: Object.assign({}, C.DEPTH_RULES) }; best.score = obj(run(tr, best.rules));
console.log("v10.3 kuralları (ayar kümesi):", best.score.toFixed(1));
const N = +process.env.N || 40;
for (let k = 0; k < N; k++) {
  // en iyinin çevresinde ve rastgele (yarı yarıya)
  const near = rnd() < 0.5, b = best.rules;
  const R = near ? { rawMin: Math.round(Math.min(220, Math.max(10, b.rawMin + (rnd() - 0.5) * 60))), fillTan: Math.max(0.3, b.fillTan * (0.7 + rnd() * 0.6)),
    fillMin: 0.3, fillMax: Math.min(6, Math.max(1.5, b.fillMax + (rnd() - 0.5) * 1.2)), fillConf: Math.round(Math.min(150, Math.max(1, b.fillConf + (rnd() - 0.5) * 50))) }
    : { rawMin: Math.round(10 + rnd() * 200), fillTan: 0.3 + rnd() * 5, fillMin: 0.3, fillMax: 1.5 + rnd() * 4.5, fillConf: Math.round(1 + rnd() * 150) };
  const s = obj(run(tr, R));
  if (s > best.score) { best = { rules: R, score: s }; console.log(`  ${k}: ${s.toFixed(1)}`, JSON.stringify(R, (k2, v) => (typeof v === "number" ? +v.toFixed(3) : v))); }
}
const show = (name, rs) => console.log(`${name}: doğru yüzey ${(rs.reduce((s, r) => s + r.good, 0) / rs.length).toFixed(1)} m² · hayalet %${(rs.reduce((s, r) => s + r.ghostPct, 0) / rs.length).toFixed(2)} · %90 hata ${(1000 * rs.reduce((s, r) => s + r.p90, 0) / rs.length).toFixed(0)} mm · oda alanı hatası %${(100 * rs.reduce((s, r) => s + (isFinite(r.area) ? Math.abs(r.area - r.trueArea) / r.trueArea : 1), 0) / rs.length).toFixed(1)}`);
show("görülmemiş odalar, v10.3 kuralları", run(te, C.DEPTH_RULES));
show("görülmemiş odalar, ayarlı kurallar", run(te, best.rules));
fs.writeFileSync(process.env.OUT || "/dev/stdout", JSON.stringify(best.rules) + "\n");
