// Gerçek veri doğrulaması (TUM RGB-D). Kullanım:
//   1) https://cvg.cit.tum.de/data/datasets/rgbd-dataset/download → rgbd_dataset_freiburg1_room.tgz indir, aç
//   2) python3 tools/tum_convert.py <veri klasörü> /tmp/tum_room 2      (numpy + pillow gerekir)
//   3) node tools/tum_eval.js /tmp/tum_room ./scan-core.js 0.03
//      Sanal oda takibi: TRACK=1 · yapay ARCore sıçraması: JUMP="kare,metre,derece" · yapay kayma: DRIFT="metre,derece"
// Her 10. kare füzyona katılmaz; o karelerin ölçümleri ile mesh karşılaştırılır.
const fs = require("fs");
const [prefix, corePath, voxelArg] = process.argv.slice(2);
const C = require(require("path").resolve(corePath));
const meta = JSON.parse(fs.readFileSync(prefix + ".json"));
const { W, H, CW, CH, fx, fy, cx, cy } = meta;
const dep = new Float32Array(fs.readFileSync(prefix + ".depth").buffer.slice(0));
const rgb = new Uint8Array(fs.readFileSync(prefix + ".rgb"));
const P = new Float32Array(16);
P[0] = 2 * fx / W; P[8] = 1 - 2 * cx / W; P[5] = 2 * fy / H; P[9] = 2 * cy / H - 1; P[11] = -1; P[10] = -1.0002; P[14] = -0.02;
const I = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
function pose(f) { // TUM (z yukarı, optik kamera) → WebXR (y yukarı, -z ileri)
  const R = f.R, t = f.t3, Wm = [[1, 0, 0], [0, 0, 1], [0, -1, 0]], S = [1, -1, -1];
  const M = new Float32Array(16);
  for (let i = 0; i < 3; i++) for (let j = 0; j < 3; j++) {
    let s = 0; for (let k = 0; k < 3; k++) s += Wm[i][k] * R[k][j];
    M[j * 4 + i] = s * S[j];
  }
  for (let i = 0; i < 3; i++) M[12 + i] = Wm[i][0] * t[0] + Wm[i][1] * t[1] + Wm[i][2] * t[2];
  M[15] = 1; return M;
}
const voxel = +voxelArg || 0.03;
const vol = new C.TSDFVolume({ voxel, maxDepth: 4, edgeFilter: process.env.EDGE !== "0", angleWeight: process.env.ANGLE === "1" });
// İsteğe bağlı yapay sürüklenme (VIO benzeri): DRIFT="metre,derece" — sona doğru doğrusal artar + rastgele yürüyüş
const [dT, dYaw] = (process.env.DRIFT || "0,0").split(",").map(Number);
let seed = 11; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
let walk = [0, 0, 0, 0];
// İsteğe bağlı ani sıçrama (ARCore'un kendini yeniden konumlandırması gibi): JUMP="kare,metre,derece"
const [jF, jT, jY] = (process.env.JUMP || "-1,0,0").split(",").map(Number);
function drifted(M, a, i) {
  if (jF >= 0 && i >= jF) { const th = jY * Math.PI / 180, cs = Math.cos(th), sn = Math.sin(th); M = C.mul4(new Float32Array([cs, 0, -sn, 0, 0, 1, 0, 0, sn, 0, cs, 0, jT, 0.03, -0.5 * jT, 1]), M); }
  walk = walk.map((x, i) => x + (rnd() - 0.5) * (i === 3 ? dYaw * Math.PI / 180 : dT) * 0.03);
  const th = dYaw * Math.PI / 180 * a + walk[3], cs = Math.cos(th), sn = Math.sin(th);
  const D = new Float32Array([cs, 0, -sn, 0, 0, 1, 0, 0, sn, 0, cs, 0, dT * a + walk[0], 0.2 * dT * a + walk[1] * 0.3, -0.6 * dT * a + walk[2], 1]);
  return C.mul4(D, M);
}
let poseErr = 0, poseN = 0;
// TRACK=1: sanal oda takibi (RoomTracker) açık
const tk = process.env.TRACK === "1" ? C.RoomTracker(vol, process.env.TDEBUG ? { debug: (d) => console.error(JSON.stringify(d)) } : {}) : null;
const N = meta.frames.length, held = [];
let t0 = Date.now(), n = 0;
for (let i = 0; i < N; i++) {
  if (i % 10 === 5) { held.push(i); continue; }
  const depth = dep.subarray(i * W * H, (i + 1) * W * H);
  const color = new Uint8Array(CW * CH * 4);
  for (let k = 0; k < CW * CH; k++) { color[k * 4] = rgb[(i * CW * CH + k) * 3]; color[k * 4 + 1] = rgb[(i * CW * CH + k) * 3 + 1]; color[k * 4 + 2] = rgb[(i * CW * CH + k) * 3 + 2]; color[k * 4 + 3] = 255; }
  const Mt = pose(meta.frames[i]);
  const f = { depth, W, H, T: I, Tinv: I, P, M: drifted(Mt, i / N, i), color, CW, CH, colorFlip: true, t: meta.frames[i].ts ?? meta.frames[i].t ?? i / 15 };
  if (tk) {
    const res = tk.process(f);
    if (res.replay) for (const h of res.replay) vol.integrate(Object.assign({}, h.frame, { M: h.M }));
    if (!res.integrate) continue;
    f.M = res.M;
  }
  vol.integrate(f);
  poseErr += Math.hypot(f.M[12] - Mt[12], f.M[13] - Mt[13], f.M[14] - Mt[14]); poseN++;
  n++;
}
const msPer = (Date.now() - t0) / n;
t0 = Date.now();
const mesh = vol.extractMesh();
const msMesh = Date.now() - t0;
// Ayrılmış kareler: ölçülen noktaların mesh'e uzaklığı (köşe ızgarası, en yakın köşe)
const g = new Map(), cs = voxel * 2, key = (x, y, z) => x + "," + y + "," + z;
for (let i = 0; i < mesh.vcount; i++) {
  const k = key(Math.floor(mesh.pos[i * 3] / cs), Math.floor(mesh.pos[i * 3 + 1] / cs), Math.floor(mesh.pos[i * 3 + 2] / cs));
  let a = g.get(k); if (!a) g.set(k, (a = [])); a.push(i);
}
const errs = []; const p = [0, 0, 0], w = [0, 0, 0];
let miss = 0;
for (const i of held) {
  const M = pose(meta.frames[i]);
  for (let r = 3; r < H; r += 12) for (let c = 3; c < W; c += 12) {
    const d = dep[i * W * H + r * W + c]; if (!(d > 0.3 && d < 3.5)) continue;
    C.unprojectToView(P, (c + 0.5) / W, (r + 0.5) / H, d, p); C.transformPoint(M, p, w);
    const bx = Math.floor(w[0] / cs), by = Math.floor(w[1] / cs), bz = Math.floor(w[2] / cs);
    let best = Infinity;
    for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) for (let dz = -1; dz <= 1; dz++) {
      const a = g.get(key(bx + dx, by + dy, bz + dz)); if (!a) continue;
      for (const v of a) best = Math.min(best, Math.hypot(mesh.pos[v * 3] - w[0], mesh.pos[v * 3 + 1] - w[1], mesh.pos[v * 3 + 2] - w[2]));
    }
    if (best === Infinity) miss++; else errs.push(best);
  }
}
errs.sort((a, b) => a - b);
// Boş alan ihlali: ayrılmış karelerde kameranın ölçülen yüzeyden ≥10 cm önünde gördüğü mesh köşeleri
let vis = 0, viol = 0;
for (const i of held) {
  const M = pose(meta.frames[i]), Mi = C.invertRigid(M);
  for (let v = 0; v < mesh.vcount; v += 3) {
    const X = mesh.pos[v * 3], Y = mesh.pos[v * 3 + 1], Z = mesh.pos[v * 3 + 2];
    const px = Mi[0] * X + Mi[4] * Y + Mi[8] * Z + Mi[12], py = Mi[1] * X + Mi[5] * Y + Mi[9] * Z + Mi[13], pz = Mi[2] * X + Mi[6] * Y + Mi[10] * Z + Mi[14];
    const zc = -pz; if (zc < 0.4 || zc > 3.5) continue;
    const c = Math.floor(fx * px / zc + cx), r = Math.floor(-fy * py / zc + cy);
    if (c < 0 || r < 0 || c >= W || r >= H) continue;
    const d = dep[i * W * H + r * W + c]; if (!(d > 0.3)) continue;
    vis++; if (zc < d - 0.1) viol++;
  }
}

const q = (f) => errs[Math.floor(errs.length * f)];
const traj = vol.trajectory;
const t1 = Date.now();
const room = C.analyzeMesh(mesh, { trajectory: traj, voxel });
const out = { tracker: tk ? tk.stats : null, frames: n, drift: [dT, dYaw], poseErr_cm: +(100 * poseErr / poseN).toFixed(1), msPer: +msPer.toFixed(1), blocks: vol.blockCount, MB: +vol.memoryMB.toFixed(1), verts: mesh.vcount, tris: mesh.tcount, msMesh,
  heldMedian_mm: +(q(0.5) * 1000).toFixed(1), heldP90_mm: +(q(0.9) * 1000).toFixed(1), coverage: +(errs.length / (errs.length + miss)).toFixed(3), freeViolation_pct: +(100 * viol / vis).toFixed(2),
  room: { ok: room.ok, floorY: room.floorY, ceilingDetected: room.ceilingDetected, height: room.height, area: room.area, rooms: room.rooms && room.rooms.length, walls: room.walls && room.walls.length, ms: Date.now() - t1, msg: room.message } };
console.log(JSON.stringify(out, null, 1));
fs.writeFileSync(prefix + "_mesh.ply", Buffer.from(C.writePLY(mesh, "tum")));
