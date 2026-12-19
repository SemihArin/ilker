// RoomScan 3D — nesne modu işçisi: fotoğraflardan ayrıntılı 3D model (mvs.js).
// İki rol: "ana" (konum düzeltme, birleştirme, renk) ve "yardımcı" (derinlik haritası hesaplar; ana işçi MessagePort ile iş dağıtır).
if (typeof ScanCore === "undefined") { importScripts("scan-core.js", "mvs.js", "sfm.js"); } // yerel uygulamada işçi tek parça kurulur (bu satır silinir)
const post = (m, t) => self.postMessage(m, t || []);
let helperV = null;

function viewForHelper(v) { return { gray: v.gray, w: v.w, h: v.h, fx: v.fx, fy: v.fy, cx: v.cx, cy: v.cy, M: v.M, Minv: v.Minv }; }

// yardımcı: kendisine gelen işleri hesaplar
function serveHelper(port, opts) {
  port.onmessage = (e) => {
    const m = e.data;
    if (m.type === "views") helperV = m.V;
    else if (m.type === "job") {
      try {
        const r = MVS.depthMapJob(helperV, m.job, opts);
        port.postMessage({ type: "map", i: m.job.i, depth: r.depth, conf: r.conf }, [r.depth.buffer, r.conf.buffer]);
      } catch (err) { port.postMessage({ type: "map", i: m.job.i, error: String(err && err.stack || err) }); }
    }
  };
}

async function runMain(m) {
  // aşama verisi (görselleştirme): konumlar + eşleşen noktalar, her derinlik haritasının kabartması, tutarlılık
  const onStage = (name, d) => {
    if (name === "relief") post({ type: "stage", name, d }, [d.pts.buffer, d.col.buffer, d.img.buffer]);
    else post({ type: "stage", name, d });
  };
  const opts = Object.assign({}, m.opts, { progress: (msg, f) => post({ type: "progress", msg, f }), onStage });
  const views = m.views.map((v) => Object.assign({}, v, { rgba: new Uint8Array(v.rgba), M: new Float32Array(v.M) }));
  const st = MVS.stages(views, opts);
  const poseStats = st.poses();
  post({ type: "poses", poses: st.V.map((v) => Array.from(v.M)), stats: poseStats });
  const jobs = st.mapJobs(), ports = m.ports || [];
  let maps;
  if (!ports.length) maps = st.depthMaps();
  else {
    // işler sırayla boşalan yardımcıya verilir; ana işçi de hesaplar
    maps = new Array(jobs.length);
    const V = st.V.map(viewForHelper);
    ports.forEach((p) => p.postMessage({ type: "views", V }));
    let next = 0, done = 0;
    const from = opts.refinePoses !== false ? 0.15 : 0.02;
    const tick = () => opts.progress(`Derinlik haritası ${done}/${jobs.length} (${ports.length + 1} iş parçacığı)`, from + ((0.82 - from) * done) / jobs.length);
    await new Promise((resolve, reject) => {
      const give = (p) => { if (next < jobs.length) p.postMessage({ type: "job", job: jobs[next++] }); };
      ports.forEach((p) => {
        p.onmessage = (e) => {
          const r = e.data; if (r.type !== "map") return;
          if (r.error) { reject(new Error(r.error)); return; }
          const ref = st.V[r.i];
          maps[r.i] = { depth: r.depth, conf: r.conf, w: ref.w, h: ref.h, fx: ref.fx, fy: ref.fy, cx: ref.cx, cy: ref.cy, M: ref.M, Minv: ref.Minv };
          onStage("relief", MVS.reliefOf(maps[r.i], ref, r.i));
          done++; tick(); if (done === jobs.length) resolve(); else give(p);
        };
        give(p);
      });
      // ana işçi de iş alır (yardımcılar beklerken boş durmasın)
      const self_ = () => {
        if (next >= jobs.length) return;
        const j = jobs[next++]; maps[j.i] = MVS.depthMapJob(st.V, j, opts); onStage("relief", MVS.reliefOf(maps[j.i], st.V[j.i], j.i)); done++; tick();
        if (done === jobs.length) resolve(); else setTimeout(self_, 0);
      };
      setTimeout(self_, 0);
    });
  }
  const res = st.finish(maps);
  const mesh = res.mesh, ob = res.object;
  const bufs = (q) => (q && q.vcount ? [q.pos.buffer, q.nor.buffer, q.col.buffer, q.idx.buffer] : []);
  post({ type: "done", mesh, object: ob ? { mesh: ob.mesh, planeY: ob.planeY, tiltDeg: ob.tiltDeg, size: ob.size, parts: ob.parts, removedTris: ob.removedTris } : null, stats: res.stats, bounds: res.bounds, voxel: res.voxel, poses: res.poses.map((M) => Array.from(M)) }, bufs(mesh).concat(bufs(ob && ob.mesh)));
}

self.onmessage = (e) => {
  const m = e.data;
  if (m.type === "helper") { serveHelper(m.port, m.opts || {}); return; }
  if (m.type === "sfm") { // ARCore'suz kayıt: fotoğraf konumları yalnızca kimlikli noktalardan
    try {
      const r = SFM.solve(m.views, m.tracks, Object.assign({}, m.opts, { progress: (msg, f) => post({ type: "progress", msg, f }) }));
      post({ type: "sfm", r: Object.assign({}, r, { poses: (r.poses || []).map((M) => (M ? Array.from(M) : null)), points: undefined, idTracks: undefined }) });
    } catch (err) { post({ type: "error", error: String(err && err.stack || err) }); }
    return;
  }
  if (m.type === "start") runMain(m).catch((err) => post({ type: "error", error: String(err && err.stack || err) }));
};
