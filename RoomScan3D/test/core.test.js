// node test/core.test.js — sentetik oda ile çekirdek doğrulaması
const assert = require("assert");
const C = require("../scan-core.js");

// 4.2 m × 3.1 m × 2.6 m oda, 25° döndürülmüş; zemin y=-1.4 (telefon ~1.4 m yükseklikte başlar)
const W = 4.2, L = 3.1, H = 2.6, ROT = (25 * Math.PI) / 180, FLOOR = -1.4, CX = 0.3, CZ = -0.4;
const cr = Math.cos(ROT), sr = Math.sin(ROT);
// Dünya ışınını oda kutusuyla kes (oda yerel eksenlerine çevirerek)
function hitRoom(o, d) {
  const toL = (x, z) => [(x - CX) * cr + (z - CZ) * sr, -(x - CX) * sr + (z - CZ) * cr];
  const [ou, ov] = toL(o[0], o[2]);
  const du = d[0] * cr + d[2] * sr, dv = -d[0] * sr + d[2] * cr;
  let t = Infinity;
  for (const [oc, dc, lim] of [[ou, du, W / 2], [ov, dv, L / 2], [o[1] - (FLOOR + H / 2), d[1], H / 2]]) {
    if (Math.abs(dc) < 1e-9) continue;
    const tt = ((dc > 0 ? lim : -lim) - oc) / dc;
    if (tt > 0 && tt < t) t = tt;
  }
  return t;
}

const fovy = (60 * Math.PI) / 180, aspect = 4 / 3;
const P = C.perspective(fovy, aspect, 0.1, 20);
const grid = new C.VoxelGrid(0.03);
const tmp = [0, 0, 0], wp = [0, 0, 0];
let maxErr = 0;
for (let yaw = 0; yaw < 360; yaw += 12) {
  for (const pitch of [-50, -20, 10, 45]) {
    const eye = [0.2 * Math.cos(yaw), 0, 0.2 * Math.sin(yaw)];
    const y = (yaw * Math.PI) / 180, p = (pitch * Math.PI) / 180;
    const fwd = [Math.cos(p) * Math.sin(y), Math.sin(p), -Math.cos(p) * Math.cos(y)];
    const V = C.lookAt(eye, [eye[0] + fwd[0], eye[1] + fwd[1], eye[2] + fwd[2]], [0, 1, 0]);
    // Kameradan dünyaya = V'nin tersi (katı dönüşüm)
    const M = new Float32Array([V[0], V[4], V[8], 0, V[1], V[5], V[9], 0, V[2], V[6], V[10], 0, 0, 0, 0, 1]);
    M[12] = eye[0]; M[13] = eye[1]; M[14] = eye[2];
    const th = Math.tan(fovy / 2);
    for (let j = 0; j < 45; j++) for (let i = 0; i < 60; i++) {
      const nx = (i + 0.5) / 60, ny = (j + 0.5) / 45;
      // görünüm uzayı ışını (sol-üst köken, y aşağı)
      const dvx = (nx * 2 - 1) * th * aspect, dvy = (1 - ny * 2) * th;
      const dw = [M[0] * dvx + M[4] * dvy - M[8], M[1] * dvx + M[5] * dvy - M[9], M[2] * dvx + M[6] * dvy - M[10]];
      const depth = hitRoom(eye, dw); // düzlem derinliği = ışın parametresi (dz=-1)
      if (!isFinite(depth) || depth > 6) continue;
      C.unprojectToView(P, nx, ny, depth, tmp);
      C.transformPoint(M, tmp, wp);
      const ex = [eye[0] + dw[0] * depth, eye[1] + dw[1] * depth, eye[2] + dw[2] * depth];
      maxErr = Math.max(maxErr, Math.hypot(wp[0] - ex[0], wp[1] - ex[1], wp[2] - ex[2]));
      const n = 0.006; // ~6 mm sensör gürültüsü
      grid.add(wp[0] + (Math.random() - 0.5) * n, wp[1] + (Math.random() - 0.5) * n, wp[2] + (Math.random() - 0.5) * n, 200, 180, 160);
    }
  }
}
console.log("geri-izdüşüm max hata (m):", maxErr.toExponential(2));
assert(maxErr < 1e-4, "geri-izdüşüm hatalı");

const cloud = grid.export(1);
console.log("voksel:", cloud.count);
const room = C.analyzeRoom(cloud);
console.log(room);
const near = (a, b, tol, what) => { assert(Math.abs(a - b) < tol, `${what}: ${a.toFixed(3)} ≠ ${b}`); };
near(room.floorY, FLOOR, 0.015, "zemin");
near(room.height, H, 0.03, "yükseklik");
near(room.width, L, 0.1, "genişlik");
near(room.length, W, 0.1, "uzunluk");
assert(room.ceilingDetected, "tavan bulunamadı");
near(room.measuredFloorArea, W * L, 0.12 * W * L, "zemin alanı");

// PLY gidiş-dönüş
const buf = C.writePLY(cloud, "RoomScan 3D test");
const back = C.parsePLY(buf);
assert.strictEqual(back.count, cloud.count);
for (let i = 0; i < cloud.count * 3; i += 997) { assert(Math.abs(back.pos[i] - cloud.pos[i]) < 1e-6); assert.strictEqual(back.col[i], cloud.col[i]); }
assert.deepStrictEqual(back.comments, ["RoomScan 3D test"]);
// ASCII PLY
const ascii = new TextEncoder().encode("ply\nformat ascii 1.0\nelement vertex 2\nproperty float x\nproperty float y\nproperty float z\nend_header\n1 2 3\n4 5 6\n").buffer;
const a = C.parsePLY(ascii);
assert.deepStrictEqual(Array.from(a.pos), [1, 2, 3, 4, 5, 6]);

const plan = C.floorPlanGrid(cloud, room);
assert(plan && plan.W > 50 && plan.H > 50, "kat planı");
console.log("TÜM TESTLER GEÇTİ");
