// node test/autofill.test.js — otomatik tamamlama: taranmamış zemin/duvar/tavan delikleri dolar, kapı/pencere açık kalır.
const assert = require("assert");
const C = require("../scan-core.js");
const { makeScene, scanPath, renderDepth, T_PORTRAIT, T_PORTRAIT_INV } = require("./scene.js");

// 1) Elle kurulmuş oda + renkli düz yüzeyler: delik dolar, renk komşudan gelir, kapı açık kalır
{
  const pos = [], col = [], idx = [];
  const grid = (O, U, V, nu, nv, c, hole) => { // 2 cm aralıklı köşeler (üçgensiz yeter: kapsama köşelerden)
    for (let i = 0; i <= nu / 0.02; i++) for (let j = 0; j <= nv / 0.02; j++) {
      const a = i * 0.02, b = j * 0.02; if (hole && hole(a, b)) continue;
      pos.push(O[0] + U[0] * a + V[0] * b, O[1] + U[1] * a + V[1] * b, O[2] + U[2] * a + V[2] * b); col.push(...c);
    }
  };
  grid([0, 0, 0], [1, 0, 0], [0, 0, 1], 4, 3, [200, 40, 40], (a, b) => a > 1 && a < 2 && b > 1 && b < 2); // zemin, 1 m² delik
  grid([0, 0, 0], [1, 0, 0], [0, 1, 0], 4, 2.5, [40, 40, 200], (a, b) => (a > 2.5 && a < 3 && b > 1 && b < 1.5) || (a > 0.5 && a < 1.4 && b < 2)); // z=0 duvarı: 0,25 m² delik + kapı
  grid([0, 2.5, 0], [1, 0, 0], [0, 0, 1], 4, 3, [230, 230, 230]); // tavan (tam)
  for (const [O, U] of [[[4, 0, 0], [0, 0, 1]], [[4, 0, 3], [-1, 0, 0]], [[0, 0, 3], [0, 0, -1]]]) grid(O, U, [0, 1, 0], U[0] ? 4 : 3, 2.5, [180, 180, 160]);
  const mesh = { pos: new Float32Array(pos), col: new Uint8Array(col), idx: new Uint32Array(idx), vcount: pos.length / 3 };
  const res = { ok: true, floorY: 0, ceilingY: 2.5, height: 2.5, rooms: [{ polygon: [[0, 0], [4, 0], [4, 3], [0, 3]], walls: [
    { a: [0, 0], b: [4, 0], openings: [{ from: 0.5, to: 1.4, sill: 0, head: 2.0, kind: "kapı" }] },
    { a: [4, 0], b: [4, 3], openings: [] }, { a: [4, 3], b: [0, 3], openings: [] }, { a: [0, 3], b: [0, 0], openings: [] }] }] };
  const f = C.autoComplete(res, mesh);
  console.log(`  dolgu: zemin ${f.stats.floor.toFixed(2)} m², duvar ${f.stats.walls.toFixed(2)} m², tavan ${f.stats.ceiling.toFixed(2)} m² · kapsama %${(f.stats.coverage * 100).toFixed(1)} · ${f.mesh.tcount} üçgen`);
  assert(Math.abs(f.stats.floor - 1) < 0.15, "zemin deliği ≈ 1 m²");
  assert(Math.abs(f.stats.walls - 0.25) < 0.08, "duvar deliği ≈ 0,25 m² (kapı açık kalmalı)");
  assert(f.stats.ceiling < 0.02, "tam taranan tavan dolmamalı");
  // dolgu köşeleri: kapı içinde olmamalı; zemin deliği kırmızı, duvar deliği mavi
  let inDoor = 0, fr = [0, 0, 0, 0], wb = [0, 0, 0, 0];
  for (let i = 0; i < f.mesh.vcount; i++) {
    const x = f.mesh.pos[i * 3], y = f.mesh.pos[i * 3 + 1], z = f.mesh.pos[i * 3 + 2], c = [f.mesh.col[i * 3], f.mesh.col[i * 3 + 1], f.mesh.col[i * 3 + 2]];
    if (z < 0.05 && x > 0.6 && x < 1.3 && y > 0.1 && y < 1.9) inDoor++;
    if (y < 0.05 && x > 1.2 && x < 1.8 && z > 1.2 && z < 1.8) { fr[0] += c[0]; fr[1] += c[1]; fr[2] += c[2]; fr[3]++; }
    if (z < 0.05 && x > 2.6 && x < 2.9 && y > 1.1 && y < 1.4) { wb[0] += c[0]; wb[1] += c[1]; wb[2] += c[2]; wb[3]++; }
  }
  assert(inDoor === 0, "kapı boşluğu dolmamalı: " + inDoor);
  assert(fr[3] > 50 && fr[0] / fr[3] > 150 && fr[2] / fr[3] < 90, "zemin dolgusu komşu renkte (kırmızı)");
  assert(wb[3] > 10 && wb[2] / wb[3] > 150 && wb[0] / wb[3] < 90, "duvar dolgusu komşu renkte (mavi)");
  const mg = C.mergeFill(mesh, f.mesh, false);
  assert(mg.vcount === mesh.vcount + f.mesh.vcount && mg.idx.length === f.mesh.idx.length, "birleşik ağ");
  console.log("✓ elle kurulmuş oda: delikler doldu, renk komşudan, kapı açık");
}

// 2) Sentetik L-oda taraması: zeminden ve duvardan parça kesilir; dolgu kesilen alanı karşılamalı, kapı/pencere açık kalmalı
{
  let seed = 7; const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const scene = makeScene(), cfg = { ROT: 0.4, OX: 0.3, OZ: -0.2, F: -1.45 };
  const vol = new C.TSDFVolume({ voxel: 0.04, maxDepth: 5 });
  const W = 160, H = 90;
  for (const pose of scanPath(scene, 22)) {
    const { data, M, P } = renderDepth(scene, C, pose, W, H, 1.15, 9 / 16, rng);
    const depth = new Float32Array(W * H); for (let i = 0; i < depth.length; i++) depth[i] = data[i] * 0.001;
    vol.integrate({ depth, W, H, T: T_PORTRAIT, Tinv: T_PORTRAIT_INV, P, M });
  }
  const full = vol.extractMesh(); if (!full.nor) full.nor = C.computeNormals(full);
  const room = C.analyzeMesh(full, { trajectory: vol.trajectory, voxel: 0.04 });
  assert(room.ok, "oda bulunmalı");
  const cr = Math.cos(cfg.ROT), sr = Math.sin(cfg.ROT), toRoom = (x, z) => [(x - cfg.OX) * cr + (z - cfg.OZ) * sr, -(x - cfg.OX) * sr + (z - cfg.OZ) * cr];
  const fromRoom = (a, b) => [cfg.OX + a * cr - b * sr, cfg.OZ + a * sr + b * cr];
  // kesilecek bölgeler: zemin a∈[2.2,3.0] b∈[0.4,1.2] (0,64 m²), b=0 duvarı a∈[2.0,3.0] y∈[F+1.0,F+1.6] (0,6 m²)
  const cutFloor = (a, b, y) => y < cfg.F + 0.1 && a > 2.2 && a < 3.0 && b > 0.4 && b < 1.2;
  const cutWall = (a, b, y) => b < 0.1 && a > 2.0 && a < 3.0 && y > cfg.F + 1.0 && y < cfg.F + 1.6;
  const keep = new Uint8Array(full.vcount); for (let i = 0; i < full.vcount; i++) { const [a, b] = toRoom(full.pos[i * 3], full.pos[i * 3 + 2]), y = full.pos[i * 3 + 1]; keep[i] = cutFloor(a, b, y) || cutWall(a, b, y) ? 0 : 1; }
  const I = []; for (let t = 0; t < full.idx.length; t += 3) if (keep[full.idx[t]] && keep[full.idx[t + 1]] && keep[full.idx[t + 2]]) I.push(full.idx[t], full.idx[t + 1], full.idx[t + 2]);
  const cut = Object.assign({}, full, { idx: new Uint32Array(I), tcount: I.length / 3 });
  // kesilen köşeler de kaldırılmalı (kapsama köşelerden bakar)
  const map = new Int32Array(full.vcount).fill(-1), P2 = [], N2 = [], C2 = [];
  for (let i = 0; i < full.vcount; i++) if (keep[i]) { map[i] = P2.length / 3; P2.push(full.pos[i * 3], full.pos[i * 3 + 1], full.pos[i * 3 + 2]); N2.push(full.nor[i * 3], full.nor[i * 3 + 1], full.nor[i * 3 + 2]); if (full.col) C2.push(full.col[i * 3], full.col[i * 3 + 1], full.col[i * 3 + 2]); }
  const cutMesh = { pos: new Float32Array(P2), nor: new Float32Array(N2), col: full.col ? new Uint8Array(C2) : null, idx: new Uint32Array(I.map((v) => map[v])), vcount: P2.length / 3 };
  const t0 = Date.now();
  const f0 = C.autoComplete(room, full), f1 = C.autoComplete(room, cutMesh);
  const ms = (Date.now() - t0) / 2;
  console.log(`  tam tarama: dolgu zemin ${f0.stats.floor.toFixed(2)}, duvar ${f0.stats.walls.toFixed(2)}, tavan ${f0.stats.ceiling.toFixed(2)} m² · kapsama %${(f0.stats.coverage * 100).toFixed(1)}`);
  console.log(`  kesilmiş:   dolgu zemin ${f1.stats.floor.toFixed(2)}, duvar ${f1.stats.walls.toFixed(2)}, tavan ${f1.stats.ceiling.toFixed(2)} m² · kapsama %${(f1.stats.coverage * 100).toFixed(1)} · ${ms.toFixed(0)} ms`);
  const dF = f1.stats.floor - f0.stats.floor, dW = f1.stats.walls - f0.stats.walls;
  console.log(`  fark: zemin +${dF.toFixed(2)} m² (kesilen 0,64), duvar +${dW.toFixed(2)} m² (kesilen 0,60)`);
  assert(Math.abs(dF - 0.64) < 0.2 && Math.abs(dW - 0.6) < 0.2, "kesilen alan dolmalı");
  // dolgu kapı ve pencere boşluğuna girmemeli
  let door = 0, win = 0, inFloorCut = 0;
  for (let i = 0; i < f1.mesh.vcount; i++) {
    const [a, b] = toRoom(f1.mesh.pos[i * 3], f1.mesh.pos[i * 3 + 2]), y = f1.mesh.pos[i * 3 + 1];
    if (Math.abs(b - 4) < 0.08 && a > 1.15 && a < 1.75 && y > cfg.F + 0.2 && y < cfg.F + 1.85) door++;
    if (Math.abs(a - 5) < 0.08 && b > 0.95 && b < 1.85 && y > cfg.F + 1.05 && y < cfg.F + 1.95) win++;
    if (y < cfg.F + 0.05 && a > 2.4 && a < 2.8 && b > 0.6 && b < 1.0) inFloorCut++;
  }
  console.log(`  kapı içi dolgu köşesi ${door}, pencere içi ${win}, kesilen zemin ortasında ${inFloorCut}`);
  assert(door === 0 && win === 0, "kapı/pencere açık kalmalı");
  assert(inFloorCut > 20, "kesilen zemin dolmalı");
  assert(ms < 3000, "hız");
  console.log("✓ sentetik L-oda: kesilen zemin ve duvar doldu, kapı ve pencere açık");
  // 3) zemin hiç taranmamış (zemin köşeleri silindi): ağdan zemin bulunamaz; ARCore'un zemin düzlemiyle oda yine çıkar ve zemin dolar
  const noFloor = (() => {
    const k = new Uint8Array(full.vcount), mp = new Int32Array(full.vcount).fill(-1), P = [], N = [], I2 = [];
    for (let i = 0; i < full.vcount; i++) k[i] = full.pos[i * 3 + 1] > cfg.F + 0.08 ? 1 : 0;
    for (let i = 0; i < full.vcount; i++) if (k[i]) { mp[i] = P.length / 3; P.push(full.pos[i * 3], full.pos[i * 3 + 1], full.pos[i * 3 + 2]); N.push(full.nor[i * 3], full.nor[i * 3 + 1], full.nor[i * 3 + 2]); }
    for (let t = 0; t < full.idx.length; t += 3) if (k[full.idx[t]] && k[full.idx[t + 1]] && k[full.idx[t + 2]]) I2.push(mp[full.idx[t]], mp[full.idx[t + 1]], mp[full.idx[t + 2]]);
    return { pos: new Float32Array(P), nor: new Float32Array(N), col: null, idx: new Uint32Array(I2), vcount: P.length / 3, tcount: I2.length / 3 };
  })();
  const r0 = C.analyzeMesh(noFloor, { trajectory: vol.trajectory, voxel: 0.04 });
  const planes = [{ type: "up", y: -1.452, area: 3.1 }, { type: "up", y: -1.447, area: 1.2 }, { type: "up", y: -0.70, area: 0.96 }, { type: "down", y: 1.15, area: 2 }];
  assert(Math.abs(C.floorFromPlanes(planes) + 1.45) < 0.005, "ARCore düzlemlerinden zemin");
  const r1 = C.analyzeMesh(noFloor, { trajectory: vol.trajectory, voxel: 0.04, arPlanes: planes });
  console.log(`  zeminsiz ağ: ARCore'suz ${r0.ok ? "oda bulundu (zemin " + r0.floorY.toFixed(3) + ")" : "başarısız: " + r0.reason} · ARCore ile ${r1.ok ? `zemin ${r1.floorY.toFixed(3)} (${r1.floorSource}), alan ${r1.totalArea.toFixed(2)} m²` : r1.reason}`);
  assert(r1.ok && r1.floorSource === "ARCore" && Math.abs(r1.floorY + 1.45) < 0.01, "ARCore zemini kullanılmalı");
  const f2 = C.autoComplete(r1, noFloor);
  console.log(`  zeminsiz ağda dolgu: zemin ${f2.stats.floor.toFixed(2)} m²`);
  assert(f2.stats.floor > 15, "zemin tamamen dolmalı");
  console.log("✓ zemin taranmasa da ARCore zemin düzlemiyle oda çıkar ve zemin dolar");
}
console.log("OTOMATİK TAMAMLAMA TESTLERİ GEÇTİ");
