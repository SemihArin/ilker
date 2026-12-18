// Paralel füzyon: ana işçinin blok planıyla parçalara bölünen füzyon, tek işçiyle voksel voksel aynı olmalı.
// Ayrıca hızlandırılmış mesh çıkarımının ve artımlı önizlemenin tutarlılığı.
const C = require("../scan-core.js");
const { makeNativeRecording } = require("./native-rec.js");
const assert = (c, m) => { if (!c) { console.error("✗ " + m); process.exit(1); } };
const recs = [...C.nativeFrames(makeNativeRecording().bin)];
const now = () => Number(process.hrtime.bigint()) / 1e6;
const same = (x, y) => x.length === y.length && x.every((v, i) => v === y[i]);

for (const N of [2, 3, 5]) {
  const one = new C.TSDFVolume({ voxel: 0.03 }), main = new C.TSDFVolume({ voxel: 0.03 });
  const sh = Array.from({ length: N }, (_, i) => new C.TSDFVolume({ voxel: 0.03, shard: { i, n: N } }));
  let tOne = 0, tMain = 0; const tSh = new Array(N).fill(0);
  for (const r of recs) {
    let t = now(); one.integrate(Object.assign({}, r.frame)); tOne += now() - t;
    t = now(); const pl = main.planFrame(r.frame, N); main.addTrajectory(r.frame.M); tMain += now() - t;
    sh.forEach((v, i) => { t = now(); v.integrate(Object.assign({}, r.frame, { plan: { blocks: pl.lists[i], edge: pl.edge } })); tSh[i] += now() - t; });
  }
  for (const v of sh) main.importBlocks(v.exportBlocks());
  let diff = 0; for (const [k, x] of one.blocks) { const y = main.blocks.get(k); if (!y || !same(x.t, y.t) || !same(x.w, y.w) || !same(x.rgb, y.rgb)) diff++; }
  const n = recs.length, slow = Math.max(...tSh) / n;
  console.log(`${N} parça: tek işçi ${(tOne / n).toFixed(2)} ms/kare → plan ${(tMain / n).toFixed(2)} + en yavaş parça ${slow.toFixed(2)} ms/kare; farklı blok ${diff}`);
  assert(diff === 0 && main.blockCount === one.blockCount, "paralel füzyon tek işçiyle birebir aynı olmalı");
  assert(same(main.trajectory.flat(), one.trajectory.flat()), "yürüyüş yolu aynı olmalı");
  const a = one.extractMesh(), b = main.extractMesh();
  assert(a.vcount === b.vcount && a.tcount === b.tcount, "aynı mesh");
}
// Artımlı önizleme, tam mesh ile aynı yüzeyi vermeli (üçgen sayısı ve köşe kümesi)
{
  const v = new C.TSDFVolume({ voxel: 0.03 });
  recs.forEach((r, k) => { v.integrate(Object.assign({}, r.frame)); if (k % 17 === 0) v.previewMesh(); });
  const p = v.previewMesh(), m = v.extractMesh({ clean: false });
  console.log(`önizleme ${p.tcount} üçgen, tam mesh ${m.tcount} üçgen`);
  assert(p.tcount === m.tcount, "önizleme parçaları tam mesh ile aynı üçgenleri vermeli");
}
console.log("PARALEL FÜZYON TESTLERİ GEÇTİ");
