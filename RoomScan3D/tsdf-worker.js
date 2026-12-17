// RoomScan 3D — TSDF füzyon işçisi: AR döngüsünü (ana iş parçacığı) bloklamadan derinliği birleştirir.
/* global ScanCore */
importScripts("scan-core.js");
let vol = null;
self.onmessage = (e) => {
  const m = e.data;
  try {
    if (m.type === "init") {
      vol = new ScanCore.TSDFVolume(m.opts);
      self.postMessage({ type: "ready" });
    } else if (m.type === "frame") {
      const t0 = performance.now();
      const r = vol.integrate(m.frame);
      self.postMessage({ type: "integrated", ms: performance.now() - t0, blocks: vol.blockCount, mem: vol.memoryMB, frames: vol.frames, touched: r.blocks });
    } else if (m.type === "preview") {
      const t0 = performance.now();
      const mesh = vol.previewMesh();
      const cov = m.coverage ? vol.coverage() : null;
      self.postMessage({ type: "preview", mesh, coverage: cov, ms: performance.now() - t0 },
        [mesh.pos.buffer, mesh.nor.buffer, mesh.col.buffer, mesh.idx.buffer]);
    } else if (m.type === "finish") {
      const t0 = performance.now();
      const mesh = vol.extractMesh({ minWeight: m.minWeight });
      const room = ScanCore.analyzeMesh(mesh, { trajectory: vol.trajectory, voxel: vol.voxel });
      if (room.grid) { delete room.grid.core; delete room.grid.shell; }
      self.postMessage({ type: "mesh", mesh, room, trajectory: vol.trajectory, voxel: vol.voxel, ms: performance.now() - t0 },
        [mesh.pos.buffer, mesh.nor.buffer, mesh.col.buffer, mesh.idx.buffer]);
    }
  } catch (err) {
    self.postMessage({ type: "error", error: String(err && err.stack || err) });
  }
};
