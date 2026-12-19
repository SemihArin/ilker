// RoomScan 3D — TSDF füzyon işçisi: AR döngüsünü (ana iş parçacığı) bloklamadan derinliği birleştirir.
// Anahtar kareler (yüksek çözünürlüklü kamera görüntüsü + derinlik + poz) JPEG olarak saklanır; bitişte
// birleştirilmiş yüzeye ışın izlenerek renkli splatlar (fotogerçekçi model) üretilir.
/* global ScanCore */
importScripts("scan-core.js");
let vol = null, tracker = null, depthFix = null;
// Paralel füzyon (kayıt içe aktarımı): bloklar işçilere paylaştırılır; bu işçi parça 0'ı tutar, diğerlerine
// kareleri MessagePort ile iletir. Sanal oda modunda takip ayrı ve biraz daha kaba (≥4 cm) bir hacimde yürür.
let tvol = null, shards = [], doneWait = null;
// Paralel modda bu işçi vokselleri kendisi güncellemez: karenin blok planını (hangi blok hangi parçada +
// kenar maskesi) bir kez çıkarır, parçalara dağıtır; bitişte blokları birleştirip mesh'i üretir.
function fuse(f) {
  if (!shards.length) return vol.integrate(f);
  const pl = vol.planFrame(f, shards.length), g = Object.assign({}, f);
  delete g.key; // anahtar kare (JPEG) yalnızca burada gerekir
  let nb = 0;
  shards.forEach((s, i) => { g.plan = { blocks: pl.lists[i], pw: pl.pw }; nb += pl.lists[i].length / 3; s.port.postMessage({ type: "frame", frame: g }); s.out++; });
  vol.frames++; vol.addTrajectory(f.M);
  return { blocks: nb };
}
async function drain(max) {
  while (shards.some((s) => s.out > max)) await new Promise((res) => (doneWait = res));
}
function shardPort(port) {
  // bu işçi bir parça: kareleri ana işçiden alır, bitişte bloklarını aktarır
  let q = Promise.resolve();
  port.onmessage = (e) => { q = q.then(() => {
    const d = e.data;
    if (d.type === "frame") { const t0 = performance.now(); vol.integrate(d.frame); port.postMessage({ type: "done", ms: performance.now() - t0 }); }
    else if (d.type === "export") { const x = vol.exportBlocks(); port.postMessage({ type: "blocks", x }, [x.xyz.buffer, x.t.buffer, x.w.buffer, x.rgb.buffer]); }
  }).catch((err) => port.postMessage({ type: "error", error: String(err && err.stack || err) })); };
}
async function gatherShards() {
  for (const s of shards) {
    await drain(0);
    const x = await new Promise((res, rej) => { s.wantBlocks = res; s.fail = rej; s.port.postMessage({ type: "export" }); });
    vol.importBlocks(x);
    s.port.close();
  }
  shards = [];
}
const keys = []; // {depth, W, H, T, Tinv, P, M, CW, CH, sharp, blob | rgba}
const canJPEG = typeof OffscreenCanvas !== "undefined" && typeof createImageBitmap !== "undefined";

async function encodeKey(k, rgba) {
  if (!canJPEG) { k.rgba = rgba; return; }
  try {
    const cv = new OffscreenCanvas(k.CW, k.CH);
    cv.getContext("2d").putImageData(new ImageData(new Uint8ClampedArray(rgba.buffer, rgba.byteOffset, rgba.length), k.CW, k.CH), 0, 0);
    k.blob = await cv.convertToBlob({ type: "image/jpeg", quality: 0.9 });
  } catch { k.rgba = rgba; }
}
async function decodeKey(k) {
  if (k.rgba) return k.rgba;
  const bm = await createImageBitmap(k.blob), cv = new OffscreenCanvas(k.CW, k.CH), cx = cv.getContext("2d");
  cx.drawImage(bm, 0, 0); bm.close && bm.close();
  return new Uint8Array(cx.getImageData(0, 0, k.CW, k.CH).data.buffer);
}

let meshCopy = null; // delik doldurma için (asıl mesh ana iş parçacığına aktarılır)
async function buildSplats() {
  if (!keys.length) { self.postMessage({ type: "splats", splats: null, keys: [] }); return; }
  const t0 = performance.now();
  // Keskinlik ağırlığı: ortancaya göre; bulanık kare rengi az etkiler ama tek görüldüğü yeri yine boyar
  const sh = keys.map((k) => k.sharp).sort((a, b) => a - b), med = sh[sh.length >> 1] || 1;
  const b = ScanCore.SplatBuilder(vol, {});
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i], color = await decodeKey(k);
    b.add({ depth: k.depth, conf: k.conf, W: k.W, H: k.H, T: k.T, P: k.P, Pc: k.Pc, M: k.M, color, CW: k.CW, CH: k.CH, colorFlip: true, sharpness: Math.min(1.5, k.sharp / med) ** 2 });
    if (i % 5 === 4) self.postMessage({ type: "splatProgress", i: i + 1, n: keys.length });
  }
  let sp = b.result();
  if (meshCopy) sp = ScanCore.fillSplatHoles(sp, meshCopy, vol.voxel);
  meshCopy = null;
  // Ana iş parçacığına: splatlar + COLMAP dışa aktarımı için anahtar kare görüntüleri ve pozları
  const out = [];
  for (const k of keys) out.push({ P: k.P, Pc: k.Pc, M: k.M, CW: k.CW, CH: k.CH, blob: k.blob || null, rgba: k.blob ? null : k.rgba });
  self.postMessage({ type: "splats", splats: sp, keys: out, ms: performance.now() - t0 }, [sp.pos.buffer, sp.nor.buffer, sp.col.buffer].concat(sp.rad ? [sp.rad.buffer] : []));
}

async function storeKey(f) {
  const kq = f.key, k = { depth: f.depth, conf: f.conf || null, W: f.W, H: f.H, T: f.T, Tinv: f.Tinv, P: f.P, M: f.M, CW: kq.CW, CH: kq.CH, Pc: kq.Pc || null };
  if (kq.blob) { k.blob = kq.blob; k.sharp = kq.sharp || 1; } // yerel uygulama: tam çözünürlüklü JPEG ve keskinlik hazır gelir
  else { k.sharp = ScanCore.sharpness(kq.rgba, kq.CW, kq.CH); await encodeKey(k, kq.rgba); }
  keys.push(k);
}

let queue = Promise.resolve();
self.onmessage = (e) => { queue = queue.then(() => handle(e.data)); };
async function handle(m) {
  try {
    if (m.type === "init") {
      vol = new ScanCore.TSDFVolume(m.opts);
      if (m.port) { shardPort(m.port); return; } // yardımcı parça işçisi
      const df = (m.opts && m.opts.depthFix) || { fix: "rules" };
      depthFix = Object.assign({}, df, { net: df.netJSON ? new ScanCore.DepthFixNet(df.netJSON) : null }); delete depthFix.netJSON;
      shards = (m.ports || []).map((port) => {
        const s = { port, out: 0 };
        port.onmessage = (e) => {
          const d = e.data;
          if (d.type === "done") { s.out--; s.busy = (s.busy || 0) + d.ms; if (doneWait) { const r = doneWait; doneWait = null; r(); } }
          else if (d.type === "blocks") s.wantBlocks(d.x);
          else if (d.type === "error") { self.postMessage({ type: "error", error: "parça işçisi: " + d.error }); if (s.fail) s.fail(new Error(d.error)); }
        };
        return s;
      });
      // Sanal oda modu: her kare önce o ana kadarki odaya hizalanır (ScanCore.RoomTracker)
      if (m.opts && m.opts.track) {
        tvol = shards.length ? new ScanCore.TSDFVolume(Object.assign({}, m.opts, { shard: null, voxel: Math.max(m.opts.voxel || 0.03, 0.04) })) : vol;
        tracker = ScanCore.RoomTracker(tvol);
      } else tracker = null;
      self.postMessage({ type: "ready", jpeg: canJPEG });
    } else if (m.type === "resume") {
      if (tracker) tracker.resume();
    } else if (m.type === "frame") {
      const t0 = performance.now();
      const f = m.frame;
      if (f.dense) ScanCore.fixDepth(f, depthFix || { fix: "rules" }); // v10.4+ kaydı: ham + yoğun derinlik burada birleşir
      let track = null, r = { blocks: 0 };
      if (tracker) {
        const res = tracker.process(f);
        // telefon yeniden bulununca bekletilen kareler bulunan konumla işlenir
        if (res.replay) for (const h of res.replay) {
          const hf = Object.assign({}, h.frame, { M: h.M, Minv: null });
          if (tvol !== vol) tvol.integrate(hf);
          fuse(hf); if (hf.key) await storeKey(hf);
        }
        track = { state: res.state, integrate: res.integrate, event: res.event, jump: res.jump || null, replayed: res.replay ? res.replay.length : 0, M: res.M, raw: f.M, stats: Object.assign({}, tracker.stats), lost: tracker.lostFrames };
        if (res.integrate) { f.M = res.M; f.Minv = null; }
        if (res.integrate) { if (tvol !== vol) tvol.integrate(f); r = fuse(f); }
      } else r = fuse(f);
      if (shards.length) await drain(6); // parçalar geride kalırsa bekle (kuyruk belleği şişmesin)
      self.postMessage({ type: "integrated", ms: performance.now() - t0, shardBusy: shards.map((x) => Math.round(x.busy || 0)), blocks: vol.blockCount, mem: vol.memoryMB, frames: vol.frames, touched: r.blocks, keys: keys.length + (f.key && (!track || track.integrate) ? 1 : 0), track });
      if (f.key && (!track || track.integrate)) await storeKey(f);
    } else if (m.type === "preview") {
      const t0 = performance.now();
      const mesh = vol.previewMesh();
      const cov = m.coverage ? vol.coverage() : null;
      self.postMessage({ type: "preview", mesh, coverage: cov, ms: performance.now() - t0 },
        [mesh.pos.buffer, mesh.nor.buffer, mesh.col.buffer, mesh.idx.buffer]);
    } else if (m.type === "finish") {
      const t0 = performance.now();
      if (shards.length) await gatherShards();
      if (tvol && tvol !== vol) tvol = null;
      const mesh = vol.extractMesh({ minWeight: m.minWeight });
      const room = ScanCore.analyzeMesh(mesh, { trajectory: vol.trajectory, voxel: vol.voxel, arPlanes: m.planes });
      if (room.grid) { delete room.grid.core; delete room.grid.shell; }
      // otomatik tamamlama: taranmamış zemin/duvar/tavan hücreleri (kapı/pencere açık)
      let fill = null; try { fill = room.ok ? ScanCore.autoComplete(room, mesh) : null; } catch (e) { console.warn(e); }
      if (keys.length) meshCopy = { pos: mesh.pos.slice(), nor: mesh.nor.slice(), col: mesh.col.slice(), vcount: mesh.vcount };
      const fb = fill && fill.mesh.vcount ? [fill.mesh.pos.buffer, fill.mesh.nor.buffer, fill.mesh.col.buffer, fill.mesh.idx.buffer] : [];
      self.postMessage({ type: "mesh", mesh, room, fill, trajectory: vol.trajectory, voxel: vol.voxel, ms: performance.now() - t0, keys: keys.length },
        [mesh.pos.buffer, mesh.nor.buffer, mesh.col.buffer, mesh.idx.buffer].concat(fb));
      await buildSplats();
    }
  } catch (err) {
    self.postMessage({ type: "error", error: String(err && err.stack || err) });
  }
}
