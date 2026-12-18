// Performans ölçümü: kare başına füzyon, sanal oda takibi, canlı önizleme ve bitiş adımları.
// Kullanım: node tools/bench.js [scan-core.js yolu]   (telefon bu makineden ~3-5 kat yavaştır)
const path = require("path");
const C = require(path.resolve(process.argv[2] || path.join(__dirname, "../scan-core.js")));
const { makeNativeRecording } = require("../test/native-rec.js");
const { bin } = makeNativeRecording();
const recs = [...C.nativeFrames(bin)];
const now = () => Number(process.hrtime.bigint()) / 1e6;
const T = { parse: 0, integrate: 0, track: 0, preview: 0, nPrev: 0 };
let t = now(); const again = [...C.nativeFrames(bin)]; T.parse = (now() - t) / again.length;
const vol = new C.TSDFVolume({ voxel: 0.03, maxDepth: 4 }), tk = C.RoomTracker(vol);
recs.forEach((r, k) => {
  const f = Object.assign({}, r.frame, { t: k * 0.1 + Math.floor(k / 60) * 4 });
  t = now(); const res = tk.process(f); T.track += now() - t;
  t = now();
  if (res.replay) for (const h of res.replay) vol.integrate(Object.assign({}, h.frame, { M: h.M }));
  if (res.integrate) vol.integrate(Object.assign(f, { M: res.M, Minv: null }));
  T.integrate += now() - t;
  if (k % 10 === 9) { t = now(); vol.previewMesh(); T.preview += now() - t; T.nPrev++; }
});
const n = recs.length, out = { frames: n, depthPx: recs[0].frame.W + "x" + recs[0].frame.H, blocks: vol.blockCount };
out.parse_ms = +T.parse.toFixed(2); out.integrate_ms = +(T.integrate / n).toFixed(2); out.track_ms = +(T.track / n).toFixed(2); out.preview_ms = +(T.preview / T.nPrev).toFixed(1);
t = now(); const mesh = vol.extractMesh(); out.extract_ms = Math.round(now() - t);
t = now(); const room = C.analyzeMesh ? C.analyzeMesh(mesh) : null; out.analyze_ms = Math.round(now() - t);
out.tris = mesh.tcount ?? (mesh.idx ? mesh.idx.length / 3 : 0); out.area = room && room.ok ? +(room.rooms ? room.rooms.reduce((s, q) => s + q.area, 0) : room.area).toFixed(2) : null;
console.log(JSON.stringify(out));
// Fotogerçekçi model (splat) adımı: her 8. kare anahtar kare sayılır
t = now(); const sb = C.SplatBuilder(vol, {});
recs.forEach((r, k) => { if (k % 8 === 0) sb.add(Object.assign({}, r.frame, { sharpness: 1 })); });
const sp = sb.result(); const tsb = now() - t;
t = now(); const filled = C.fillSplatHoles(sp, mesh, vol.voxel); const tfh = now() - t;
console.log(JSON.stringify({ splat_ms: Math.round(tsb), fillHoles_ms: Math.round(tfh), splats: filled.count ?? (filled.pos.length / 3) }));
