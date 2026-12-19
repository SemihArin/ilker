// Sanal oda kayıtlarında uçtan uca değerlendirme: kayıt → derinlik birleştirme (kurallar / sinir ağı) → TSDF → mesh → oda.
// Ölçüler gerçek sahne kutularına göre: hayalet (yüzeyden >10 cm uzak mesh), doğru yüzey alanı (<3 cm), %90 hata, oda alanı.
// Kullanım: node ml/fusion_eval.js <ağ.json|-> <kayıt öneki>... [MODES="rules,tuned,net"] [TH=eşik]
const fs = require("fs"), path = require("path");
const C = require(path.join(__dirname, "..", "scan-core.js"));
function sceneDist(sc) {
  const c = Math.cos(sc.rot), s = Math.sin(sc.rot), [ox, oy, oz] = sc.off;
  return (x, y, z) => {
    const qx = x - ox, qy = y - oy, qz = z - oz, a = qx * c + qz * s, b = -qx * s + qz * c, p = [a, qy, b];
    let best = Infinity;
    for (let k = 0; k < sc.lo.length; k++) {
      const lo = sc.lo[k], hi = sc.hi[k]; let out = 0, inside = Infinity, isIn = true;
      for (let j = 0; j < 3; j++) {
        const d = Math.max(lo[j] - p[j], 0, p[j] - hi[j]); out += d * d;
        if (d > 0) isIn = false; else inside = Math.min(inside, p[j] - lo[j], hi[j] - p[j]);
      }
      const dist = isIn ? inside : Math.sqrt(out);
      if (dist < best) best = dist;
    }
    return best;
  };
}
function evalOne(buf, sc, opts) {
  const dist = sceneDist(sc), vol = new C.TSDFVolume({ voxel: 0.03, maxDepth: 5 });
  let fixMs = 0;
  for (const r of C.nativeFrames(buf, { fix: "none" })) { const f = r.frame, t1 = Date.now(); C.fixDepth(f, opts); fixMs += Date.now() - t1; f.color = null; vol.integrate(f); }
  const mesh = vol.extractMesh(), room = C.analyzeMesh(mesh, { trajectory: vol.trajectory, voxel: vol.voxel });
  let ghost = 0, good = 0; const e = [];
  for (let i = 0; i < mesh.vcount; i++) { const d = dist(mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]); e.push(d); if (d > 0.1) ghost++; else if (d < 0.03) good++; }
  e.sort((a, b) => a - b);
  const area = room.ok ? (room.rooms ? room.rooms.reduce((s, q) => s + q.area, 0) : room.area) : NaN;
  const A = 0.03 * 0.03 * 1.5;
  return { verts: mesh.vcount, good: good * A, ghostArea: ghost * A, ghostPct: (100 * ghost) / Math.max(1, mesh.vcount), p90: e[Math.floor(e.length * 0.9)], area, trueArea: sc.A * sc.B, fixMs: fixMs / sc.frames };
}
module.exports = { evalOne, sceneDist };
if (require.main !== module) return;
const [netFile, ...prefixes] = process.argv.slice(2);
const net = netFile && netFile !== "-" ? new C.DepthFixNet(JSON.parse(fs.readFileSync(netFile))) : null;
const tuned = process.env.RULES ? JSON.parse(fs.readFileSync(process.env.RULES)) : null;
const modes = (process.env.MODES || "rules,tuned,net").split(",").filter((m) => (m !== "net" && m !== "hybrid") || net).filter((m) => m !== "tuned" || tuned);
const rows = [];
for (const pre of prefixes) {
  const buf = fs.readFileSync(pre + ".bin"), sc = JSON.parse(fs.readFileSync(pre + ".json")), dist = sceneDist(sc);
  for (const mode of modes) {
    const t0 = Date.now(), vol = new C.TSDFVolume({ voxel: 0.03, maxDepth: 5 });
    let fixMs = 0;
    const opts = mode === "hybrid" ? { net, fix: "hybrid", threshold: process.env.TH ? +process.env.TH : undefined } : mode === "net" ? { net, fix: "net", threshold: process.env.TH ? +process.env.TH : undefined } : mode === "tuned" ? { fix: "rules", rules: tuned } : mode === "anchor" ? { fix: "rules", rules: { anchor: true, anchorCell: +(process.env.CELL || 20) } } : { fix: "rules" };
    for (const r of C.nativeFrames(buf, Object.assign({ fix: "none" }, {}))) {
      const f = r.frame; const t1 = Date.now(); C.fixDepth(f, opts); fixMs += Date.now() - t1;
      f.color = null; vol.integrate(f);
    }
    const mesh = vol.extractMesh(), room = C.analyzeMesh(mesh, { trajectory: vol.trajectory, voxel: vol.voxel });
    let ghost = 0, good = 0; const e = [];
    for (let i = 0; i < mesh.vcount; i++) { const d = dist(mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]); e.push(d); if (d > 0.1) ghost++; else if (d < 0.03) good++; }
    e.sort((a, b) => a - b);
    const area = room.ok ? (room.rooms ? room.rooms.reduce((s, q) => s + q.area, 0) : room.area) : NaN;
    rows.push({ kayıt: path.basename(pre), yöntem: mode, köşe: mesh.vcount, "doğru yüzey m²": +(good * 0.03 * 0.03 * 1.5).toFixed(1), "hayalet %": +(100 * ghost / Math.max(1, mesh.vcount)).toFixed(2),
      "%90 hata mm": +(1000 * (e[Math.floor(e.length * 0.9)] || NaN)).toFixed(0), "oda alanı": +(area).toFixed(2), "gerçek alan": +(sc.A * sc.B).toFixed(2), "ms/kare birleştirme": +(fixMs / sc.frames).toFixed(0), sn: ((Date.now() - t0) / 1000).toFixed(0) });
  }
}
console.table(rows);
const agg = {};
for (const r of rows) { const a = agg[r.yöntem] || (agg[r.yöntem] = { n: 0, good: 0, ghost: 0, p90: 0, areaErr: 0, fail: 0 }); a.n++; a.good += r["doğru yüzey m²"]; a.ghost += r["hayalet %"]; a.p90 += r["%90 hata mm"]; if (isFinite(r["oda alanı"])) a.areaErr += Math.abs(r["oda alanı"] - r["gerçek alan"]) / r["gerçek alan"]; else a.fail++; }
for (const [k, a] of Object.entries(agg)) console.log(`${k.padEnd(6)} doğru yüzey ort ${(a.good / a.n).toFixed(1)} m² · hayalet ort %${(a.ghost / a.n).toFixed(2)} · %90 hata ort ${(a.p90 / a.n).toFixed(0)} mm · oda alanı hatası ort %${(100 * a.areaErr / Math.max(1, a.n - a.fail)).toFixed(1)} (${a.fail} başarısız)`);
