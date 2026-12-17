// node test/core.test.js — sentetik L-oda üzerinde TSDF → mesh → oda düzeni doğrulaması
const assert = require("assert");
const C = require("../scan-core.js");
const { makeScene, scanPath, renderDepth, T_PORTRAIT, T_PORTRAIT_INV } = require("./scene.js");

let seed = 7; const rng = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
const near = (a, b, tol, what) => { assert(Math.abs(a - b) <= tol, `${what}: ${a.toFixed(3)} ≠ ${b} (±${tol})`); console.log(`  ✓ ${what}: ${a.toFixed(3)} (beklenen ${b})`); };

// 1) Geri-izdüşüm + döndürülmüş derinlik tamponu eşlemesi tutarlı mı?
{
  const scene = makeScene();
  const pose = { eye: [0, 0, 0], yaw: 0.3, pitch: -0.2 };
  const W = 64, H = 36, fovy = 1.1, aspect = 9 / 16;
  const { data, M, P } = renderDepth(scene, C, pose, W, H, fovy, aspect, () => 0.5);
  let maxErr = 0;
  const p = [0, 0, 0], w = [0, 0, 0];
  for (let r = 0; r < H; r += 3) for (let c = 0; c < W; c += 3) {
    const d = data[r * W + c] / 1000; if (!d) continue;
    const u = (c + 0.5) / W, v = (r + 0.5) / H, Ti = T_PORTRAIT_INV;
    const nx = Ti[0] * u + Ti[4] * v + Ti[12], ny = Ti[1] * u + Ti[5] * v + Ti[13];
    C.unprojectToView(P, nx, ny, d, p); C.transformPoint(M, p, w);
    const dir = [w[0] - pose.eye[0], w[1] - pose.eye[1], w[2] - pose.eye[2]], L = Math.hypot(...dir);
    const t = scene.raycast(pose.eye, dir.map((x) => x / L));
    maxErr = Math.max(maxErr, Math.abs(t - L));
  }
  assert(maxErr < 0.002, "geri-izdüşüm hatası " + maxErr);
  console.log("✓ geri-izdüşüm (döndürülmüş tampon) max hata", maxErr.toFixed(4), "m");
}

// 2) Tam tarama simülasyonu
const scene = makeScene();
const vol = new C.TSDFVolume({ voxel: 0.04, maxDepth: 5 });
const W = 160, H = 90, fovy = 1.15, aspect = 9 / 16;
const poses = scanPath(scene, 22);
const t0 = Date.now();
for (const pose of poses) {
  const { data, M, P } = renderDepth(scene, C, pose, W, H, fovy, aspect, rng);
  const depth = new Float32Array(W * H);
  for (let i = 0; i < depth.length; i++) depth[i] = data[i] * 0.001;
  vol.integrate({ depth, W, H, T: T_PORTRAIT, Tinv: T_PORTRAIT_INV, P, M });
}
const tInt = (Date.now() - t0) / poses.length;
console.log(`✓ ${poses.length} kare birleştirildi · ${tInt.toFixed(1)} ms/kare · ${vol.blockCount} blok · ${vol.memoryMB.toFixed(1)} MB`);

const t1 = Date.now();
const mesh = vol.extractMesh();
console.log(`✓ mesh: ${mesh.vcount} köşe, ${mesh.tcount} üçgen · ${Date.now() - t1} ms`);
assert(mesh.tcount > 20000, "mesh çok küçük");
// Mesh yüzeyi gerçek yüzeye yakın mı? (rastgele köşeleri yüzeye ışınla)
{
  let errs = [];
  for (let k = 0; k < 2000; k++) {
    const i = Math.floor(rng() * mesh.vcount);
    const p = [mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]], n = [mesh.nor[i * 3], mesh.nor[i * 3 + 1], mesh.nor[i * 3 + 2]];
    // normal boyunca dışarıdan içeri ışın
    const o = [p[0] + n[0] * 0.3, p[1] + n[1] * 0.3, p[2] + n[2] * 0.3];
    const t = scene.raycast(o, [-n[0], -n[1], -n[2]]);
    if (isFinite(t)) errs.push(Math.abs(t - 0.3));
  }
  errs.sort((a, b) => a - b);
  const med = errs[errs.length >> 1], p90 = errs[Math.floor(errs.length * 0.9)];
  console.log(`✓ yüzey hatası: medyan ${(med * 1000).toFixed(1)} mm, %90 ${(p90 * 1000).toFixed(1)} mm`);
  assert(med < 0.012 && p90 < 0.04, "mesh yüzeyi gerçek yüzeyden uzak");
}
// Normal yönleri: zemin köşelerinin normali yukarı bakmalı
{
  let ok = 0, tot = 0;
  for (let i = 0; i < mesh.vcount; i++) if (Math.abs(mesh.pos[i * 3 + 1] - scene.cfg.FLOOR) < 0.02) { tot++; if (mesh.nor[i * 3 + 1] > 0.8) ok++; }
  assert(ok / tot > 0.9, "zemin normalleri yanlış yönde");
  // üçgen yönelimi normallerle uyumlu mu
  let agree = 0, cnt = 0;
  for (let t = 0; t < mesh.idx.length; t += 3 * 37) {
    const [a, b, c] = [mesh.idx[t] * 3, mesh.idx[t + 1] * 3, mesh.idx[t + 2] * 3], P = mesh.pos;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2], vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    const fn = [uy * vz - uz * vy, uz * vx - ux * vz, ux * vy - uy * vx];
    if (fn[0] * mesh.nor[a] + fn[1] * mesh.nor[a + 1] + fn[2] * mesh.nor[a + 2] > 0) agree++; cnt++;
  }
  assert(agree / cnt > 0.95, "üçgen yönelimi tutarsız " + agree / cnt);
  console.log(`✓ normaller: zemin ${(100 * ok / tot).toFixed(0)}% yukarı, üçgen yönelimi ${(100 * agree / cnt).toFixed(0)}% uyumlu`);
}

// 3) Oda düzeni
const traj = vol.trajectory;
const room = C.analyzeMesh(mesh, { trajectory: traj, voxel: vol.voxel });
assert(room.ok, room.reason);
console.log("Oda:", { area: room.area.toFixed(2), perim: room.perimeter.toFixed(2), h: room.height.toFixed(3), walls: room.walls.length, band: room.shellBand, closed: room.closed });
for (const w of room.walls) console.log(`   duvar ${w.length.toFixed(2)} m`, w.openings.map((o) => `${o.kind} ${o.width.toFixed(2)}`).join(", "));
near(room.floorY, scene.cfg.FLOOR, 0.02, "zemin yüksekliği");
near(room.height, scene.cfg.H, 0.04, "tavan yüksekliği");
assert(room.ceilingDetected, "tavan bulunamadı");
near(((room.angle - scene.cfg.ROT) % (Math.PI / 2) + Math.PI / 2) % (Math.PI / 2) > Math.PI / 4 ? ((room.angle - scene.cfg.ROT) % (Math.PI / 2) + Math.PI / 2) % (Math.PI / 2) - Math.PI / 2 : ((room.angle - scene.cfg.ROT) % (Math.PI / 2) + Math.PI / 2) % (Math.PI / 2), 0, 0.01, "oda yönü (rad)");
assert.strictEqual(room.walls.length, 6, "L oda 6 duvarlı olmalı");
near(room.area, scene.expected.area, 0.35, "taban alanı (m²)");
near(room.perimeter, scene.expected.perimeter + 0 /* L'nin çevresi = dikdörtgeninki */, 0.2, "çevre (m)");
const lens = room.walls.map((w) => w.length).sort((a, b) => b - a);
[5.0, 4.0, 3.2, 2.6, 1.8, 1.4].forEach((L, i) => near(lens[i], L, 0.06, `duvar ${i + 1}`));
const ops = room.walls.flatMap((w) => w.openings);
const door = ops.filter((o) => o.kind === "kapı"), win = ops.filter((o) => o.kind === "pencere");
assert.strictEqual(door.length, 1, "kapı bulunamadı: " + JSON.stringify(ops.map((o) => o.kind)));
near(door[0].width, 0.9, 0.12, "kapı genişliği");
near(door[0].head, 2.05, 0.15, "kapı yüksekliği");
assert.strictEqual(win.length, 1, "pencere bulunamadı");
near(win[0].width, 1.2, 0.12, "pencere genişliği");
near(win[0].sill, 0.9, 0.12, "denizlik yüksekliği");
near(win[0].head, 2.1, 0.12, "pencere üst kotu");
// Çok odalı: kapının ötesindeki 2. oda
console.log("Odalar:", room.rooms.map((r) => `${r.name} ${r.area.toFixed(2)} m² (${r.walls.length} duvar, kapı ${r.doors}, pencere ${r.windows})`).join(" · "));
assert.strictEqual(room.rooms.length, 2, "iki oda bulunmalı");
near(room.rooms[1].area, scene.expected.area2, 0.3, "2. oda alanı");
assert.strictEqual(room.rooms[1].walls.length, 4, "2. oda dikdörtgen");
assert.strictEqual(room.rooms[1].doors, 1, "2. odanın kapısı");
near(room.totalArea, scene.expected.area + scene.expected.area2, 0.5, "toplam alan");

// 4) PLY gidiş-dönüş (mesh + normaller)
const buf = C.writePLY(mesh, "RoomScan 3D\nreport {}");
const back = C.parsePLY(buf);
assert.strictEqual(back.vcount, mesh.vcount); assert.strictEqual(back.tcount, mesh.tcount);
for (let i = 0; i < mesh.idx.length; i += 9973) assert.strictEqual(back.idx[i], mesh.idx[i]);
assert(back.nor && Math.abs(back.nor[30] - mesh.nor[30]) < 1e-6);
const room2 = C.analyzeMesh(back, { trajectory: traj, voxel: vol.voxel });
near(room2.area, room.area, 1e-6, "PLY'den yeniden analiz");
// Yol bilgisi olmadan da çalışmalı (en açık hücreden tohum)
const room3 = C.analyzeMesh(back, { voxel: vol.voxel });
near(room3.area, scene.expected.area, 0.4, "yol bilgisi olmadan alan");
// ASCII PLY + yüzler
const a = C.parsePLY(new TextEncoder().encode("ply\nformat ascii 1.0\nelement vertex 4\nproperty float x\nproperty float y\nproperty float z\nelement face 1\nproperty list uchar int vertex_indices\nend_header\n0 0 0\n1 0 0\n1 1 0\n0 1 0\n4 0 1 2 3\n").buffer);
assert.deepStrictEqual(Array.from(a.idx), [0, 1, 2, 0, 2, 3]);
assert(C.writeOBJ(mesh).split("\n").filter((l) => l.startsWith("f ")).length === mesh.tcount);
assert.deepStrictEqual(room.counts, { doors: 1, windows: 1, passages: 0 }, "fiziksel açıklık sayısı (ortak kapı bir kez)");
const svg = C.floorPlanSVG(room, "test");
assert(svg.startsWith("<svg") && svg.includes("m²"));
require("fs").mkdirSync(__dirname + "/../test-output", { recursive: true });
require("fs").writeFileSync(__dirname + "/../test-output/plan.svg", svg);
assert((svg.match(/<polygon/g) || []).length === room.rooms.length, "SVG her odayı çizmeli");
assert((svg.match(/ A [0-9.]+ [0-9.]+ 0 0 [01] /g) || []).length === 1, "SVG kapı yayları (ortak kapı bir kez)");
// DXF: geçerli grup kodu çiftleri, katmanlar, kapı başına bir yay
{
  const dxf = C.floorPlanDXF(room), L = dxf.trim().split("\n");
  assert(L.length % 2 === 0, "DXF çift satır");
  assert(L[L.length - 1] === "EOF");
  const ents = []; for (let i = 0; i < L.length; i += 2) if (L[i] === "0") ents.push(L[i + 1]);
  const nArc = ents.filter((e) => e === "ARC").length, nLine = ents.filter((e) => e === "LINE").length;
  assert.strictEqual(nArc, 1, "DXF kapı yayı (ortak kapı bir kez)");
  assert(nLine >= room.rooms.reduce((t, r) => t + r.walls.length, 0), "DXF duvar çizgileri");
  require("fs").writeFileSync(__dirname + "/../test-output/plan.dxf", dxf);
  console.log(`✓ DXF: ${nLine} çizgi, ${nArc} yay, ${ents.filter((e) => e === "TEXT").length} yazı`);
}
// Temiz model: zemin alanı = oda alanları, duvar alanı = net duvar alanı, normaller odaya bakar
{
  const cm = C.buildCleanModel(room, mesh, { ceiling: true });
  let floorA = 0, wallA = 0, bad = 0;
  for (let t = 0; t < cm.idx.length; t += 3) {
    const [i, j, k] = [cm.idx[t], cm.idx[t + 1], cm.idx[t + 2]];
    const p = (q) => [cm.pos[q * 3], cm.pos[q * 3 + 1], cm.pos[q * 3 + 2]];
    const A = p(i), B = p(j), Cc = p(k);
    const e1 = [B[0] - A[0], B[1] - A[1], B[2] - A[2]], e2 = [Cc[0] - A[0], Cc[1] - A[1], Cc[2] - A[2]];
    const n = [e1[1] * e2[2] - e1[2] * e2[1], e1[2] * e2[0] - e1[0] * e2[2], e1[0] * e2[1] - e1[1] * e2[0]];
    const ar = Math.hypot(...n) / 2;
    if (n[0] * cm.nor[i * 3] + n[1] * cm.nor[i * 3 + 1] + n[2] * cm.nor[i * 3 + 2] <= 0) bad++;
    if (cm.nor[i * 3 + 1] > 0.9) floorA += ar; else if (Math.abs(cm.nor[i * 3 + 1]) < 0.1) wallA += ar;
  }
  assert.strictEqual(bad, 0, "temiz model sarım yönü");
  near(floorA, room.totalArea, 1e-3, "temiz model zemin alanı");
  near(wallA, room.rooms.reduce((t, r) => t + r.netWallArea, 0), 0.05, "temiz model net duvar alanı");
  // duvar normalleri oda içine: duvar ortasından normal yönünde 10 cm, poligon içinde olmalı
  const inside = (P, x, z) => { let c = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) if ((P[i][1] > z) !== (P[j][1] > z) && x < P[i][0] + (z - P[i][1]) / (P[j][1] - P[i][1]) * (P[j][0] - P[i][0])) c = !c; return c; };
  let outN = 0;
  for (let t = 0; t < cm.idx.length; t += 3) {
    const i = cm.idx[t]; if (Math.abs(cm.nor[i * 3 + 1]) > 0.1) continue;
    const q = [cm.idx[t], cm.idx[t + 1], cm.idx[t + 2]];
    const cx = q.reduce((s2, v) => s2 + cm.pos[v * 3], 0) / 3 + cm.nor[i * 3] * 0.1, cz = q.reduce((s2, v) => s2 + cm.pos[v * 3 + 2], 0) / 3 + cm.nor[i * 3 + 2] * 0.1;
    if (!room.rooms.some((r) => inside(r.polygon, cx, cz))) outN++;
  }
  assert.strictEqual(outN, 0, "duvar normalleri odaya bakmalı");
  console.log(`✓ temiz model: ${cm.vcount} köşe, ${cm.tcount} üçgen`);
  require("fs").writeFileSync(__dirname + "/../test-output/clean.obj", C.writeOBJ(cm));
}

// 5) Sağlamlık: farklı açı + 3× gürültü; tavanı hiç taranmamış tarama
function run(cfg, pitches, voxel) {
  const sc = makeScene(cfg), v = new C.TSDFVolume({ voxel: voxel || 0.04, maxDepth: 5 });
  for (const pose of scanPath(sc, 20, pitches)) {
    const { data, M, P } = renderDepth(sc, C, pose, W, H, fovy, aspect, rng);
    const depth = new Float32Array(W * H); for (let i = 0; i < depth.length; i++) depth[i] = data[i] * 0.001;
    v.integrate({ depth, W, H, T: T_PORTRAIT, Tinv: T_PORTRAIT_INV, P, M });
  }
  return C.analyzeMesh(v.extractMesh(), { trajectory: v.trajectory, voxel: v.voxel });
}
{
  const r = run({ ROT: 1.2, noise: 0.036, holes: 0.2 });
  console.log("Gürültülü (±%1.8, %20 boşluk), 69°:", r.area.toFixed(2), "m²,", r.walls.length, "duvar, h", r.height.toFixed(3));
  near(r.area, 17.48, 0.5, "gürültülü alan"); near(r.height, 2.6, 0.06, "gürültülü yükseklik");
  assert.strictEqual(r.walls.length, 6);
}
{
  const r = run({ ROT: -0.3 }, [-0.45, -0.9]); // hep aşağı eğik: tavan görüş alanına girmez
  console.log("Tavansız tarama:", r.area.toFixed(2), "m², tavan bulundu:", r.ceilingDetected, "bant:", r.shellBand);
  assert(!r.ceilingDetected, "tavan taranmadığı halde bulundu");
  // Tavan bandı yokken 2 m'lik dolap ve dolap–duvar arasındaki dar boşluk duvar sayılır → alan biraz küçük
  // (uygulama bu durumda "tavanı ve duvarların üstünü tara" uyarısı verir)
  near(r.area, 16.8, 0.9, "tavansız alan (düşük doğruluk modu)");
}
// Canlı önizleme: artımlı blok mesh'i, tam mesh ile aynı üçgenleri vermeli (blok sınırında çatlak yok)
{
  const pv = vol.previewMesh(), full = vol.extractMesh({ clean: false });
  assert.strictEqual(pv.tcount, full.tcount, "önizleme mesh'i tam mesh ile aynı olmalı");
  assert.strictEqual(vol.previewMesh().remeshed, 0, "değişiklik yoksa yeniden mesh yok");
  console.log(`✓ canlı önizleme: ${pv.tcount} üçgen, tam mesh ile aynı`);
}
console.log("TÜM ÇEKİRDEK TESTLERİ GEÇTİ");
