// node test/browser.test.js — sahte WebXR (ARCore biçiminde ham derinlik) ile uçtan uca tarayıcı testi.
// Gerçek kod yolunu çalıştırır: requestSession → derinlik tamponu → Worker'da TSDF → mesh → oda analizi → kayıt/yükleme.
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const http = require("http");
const { chromium } = require("playwright");

const sceneSrc = fs.readFileSync(path.join(__dirname, "scene.js"), "utf8");
const REPEAT = 3; // her poz 3 kare: ilki hızlı dönüş (atlanır), üçüncüsü bayat derinlik (atlanır)

function mockXR(REPEAT) {
  const scene = makeScene(); // eslint-disable-line no-undef
  const poses = scanPath(scene, 20); // eslint-disable-line no-undef
  window.__poses = poses.length * REPEAT;
  const listeners = {};
  let frameNo = 0, cache = { i: -1 };
  window.XRWebGLLayer = class { constructor() { this.framebuffer = null; } getViewport() { return { x: 0, y: 0, width: 360, height: 640 }; } };
  const quat = (M) => {
    const tr = M[0] + M[5] + M[10];
    if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; return { w: s / 4, x: (M[6] - M[9]) / s, y: (M[8] - M[2]) / s, z: (M[1] - M[4]) / s }; }
    if (M[0] > M[5] && M[0] > M[10]) { const s = Math.sqrt(1 + M[0] - M[5] - M[10]) * 2; return { w: (M[6] - M[9]) / s, x: s / 4, y: (M[4] + M[1]) / s, z: (M[8] + M[2]) / s }; }
    if (M[5] > M[10]) { const s = Math.sqrt(1 + M[5] - M[0] - M[10]) * 2; return { w: (M[8] - M[2]) / s, x: (M[4] + M[1]) / s, y: s / 4, z: (M[9] + M[6]) / s }; }
    const s = Math.sqrt(1 + M[10] - M[0] - M[5]) * 2; return { w: (M[1] - M[4]) / s, x: (M[8] + M[2]) / s, y: (M[9] + M[6]) / s, z: s / 4 };
  };
  // Kamera görüntüsü: sahnenin dokulu çizimi (GL dokusu, satır 0 = alt). Pozlar arasında önbellekli.
  let camCache = { i: -1, tex: null };
  window.XRWebGLBinding = class {
    constructor(s, gl) { this.gl = gl; }
    getCameraImage(cam) {
      const gl = this.gl;
      if (camCache.i !== cam.i) {
        const CW = 90, CH = 160, px = renderColor(scene, window.ScanCore, poses[cam.i], CW, CH, 1.15, 9 / 16); // eslint-disable-line no-undef
        if (!camCache.tex) camCache.tex = gl.createTexture();
        gl.bindTexture(gl.TEXTURE_2D, camCache.tex);
        gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, CW, CH, 0, gl.RGBA, gl.UNSIGNED_BYTE, px);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
        gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
        camCache.i = cam.i; window.__camImages = (window.__camImages || 0) + 1;
      }
      return camCache.tex;
    }
  };
  function frameFor(n) {
    const i = Math.min(poses.length - 1, Math.floor(n / REPEAT));
    if (cache.i !== i) {
      const r = renderDepth(scene, window.ScanCore, poses[i], 160, 90, 1.15, 9 / 16); // eslint-disable-line no-undef
      cache = { i, r, q: quat(r.M) };
    }
    const { r, q } = cache, M = r.M;
    const view = { camera: { i, width: 360, height: 640 }, projectionMatrix: r.P, transform: { matrix: M, inverse: { matrix: r.Vm }, orientation: q, position: { x: M[12], y: M[13], z: M[14] } } };
    return {
      session,
      getViewerPose: () => ({ emulatedPosition: n < 10, views: [view] }),
      getHitTestResults: () => [],
      getDepthInformation: () => ({
        width: 160, height: 90, rawValueToMeters: 0.001, data: r.data.buffer.slice(0),
        normDepthBufferFromNormView: { matrix: T_PORTRAIT, inverse: { matrix: T_PORTRAIT_INV } }, // eslint-disable-line no-undef
      }),
    };
  }
  const session = {
    depthUsage: "cpu-optimized", depthDataFormat: "luminance-alpha", depthType: "raw",
    enabledFeatures: ["local", "depth-sensing", "dom-overlay", "hit-test", "camera-access"],
    renderState: {}, updateRenderState(s) { Object.assign(this.renderState, s); },
    async requestReferenceSpace() { return {}; },
    async requestHitTestSource() { return {}; },
    addEventListener(n, f) { listeners[n] = f; },
    end() { this.ended = true; setTimeout(() => listeners.end && listeners.end()); },
    requestAnimationFrame(cb) {
      if (this.ended) return;
      setTimeout(() => { const n = ++frameNo; window.__xrFrame = n; cb(n * 150, frameFor(n)); }, 25);
    },
  };
  Object.defineProperty(navigator, "xr", { value: {
    isSessionSupported: async () => true,
    requestSession: async (mode, init) => { window.__xrInit = JSON.parse(JSON.stringify({ mode, ...init, domOverlay: !!init.domOverlay })); return session; },
  } });
}

(async () => {
  process.env.PORT = "8765";
  const server = require(path.join(__dirname, "..", "server.js"));
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const shots = process.env.SHOTS || path.join(__dirname, "..", "test-output");
  fs.mkdirSync(shots, { recursive: true });
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({ viewport: { width: 420, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (e) => { errors.push(e.message); console.error("SAYFA HATASI:", e.message); });
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript({ content: sceneSrc + "\n;(" + mockXR.toString() + ")(" + REPEAT + ");" });
  await page.goto("http://localhost:8765/");
  await page.waitForFunction(() => !document.querySelector("#startAR").disabled);
  // ROOM=1: aynı tarama "Sanal oda modu" ile (canlı oda maketi + telefon takibi)
  const ROOM = process.env.ROOM === "1";
  await page.click(ROOM ? "#startRoom" : "#startAR");
  await page.waitForSelector("#ar:not(.hidden)");

  const init = await page.evaluate(() => window.__xrInit);
  assert.deepStrictEqual(init.depthSensing.depthTypeRequest, ["raw", "smooth"], "ham derinlik istenmeli");
  assert.deepStrictEqual(init.depthSensing.usagePreference, ["cpu-optimized"]);
  assert(init.requiredFeatures.includes("depth-sensing"));

  await page.waitForFunction(() => window.__xrFrame > window.__poses + 6, null, { timeout: 240000, polling: 500 });
  await page.waitForTimeout(1500); // son önizleme/kapsama
  await page.screenshot({ path: path.join(shots, ROOM ? "ar-overlay-room.png" : "ar-overlay.png") });
  if (ROOM) {
    const tr = await page.evaluate(() => ({ state: AR.track && AR.track.state, stats: AR.track && AR.track.stats, pip: !document.querySelector("#arRoom").classList.contains("hidden"), path: AR.roomView && AR.roomView.pathLength })); // eslint-disable-line no-undef
    console.log("Sanal oda (WebXR):", JSON.stringify(tr));
    assert(tr.pip && tr.state === "ok" && tr.stats.frames > 100 && tr.stats.relocs + tr.stats.unverifiedJumps >= tr.stats.lostEvents - tr.stats.resumed && tr.stats.maxJump < 0.2 && tr.path >= 3, "WebXR sanal oda modu");
  }
  const stat = await page.evaluate(() => ({ sent: AR.sent, stale: AR.skippedStale, frames: AR.stats.frames, chips: ["#cFloor", "#cWall", "#cCeil"].map((s) => document.querySelector(s).className) })); // eslint-disable-line no-undef
  console.log("AR:", stat);
  assert(stat.stale > 40, "bayat derinlik kareleri atlanmalı");
  const liveTris = await page.evaluate(() => AR.live.count); // eslint-disable-line no-undef
  console.log("Canlı yüzey üçgeni:", liveTris);
  assert(liveTris > 5000, "tarama sırasında canlı yüzey mesh'i gösterilmeli");
  // canlı mesh'i birkaç kare çiz, WebGL hatası olmamalı ve çizim örnekleri gerçekten boyanmalı
  const glCheck = await page.evaluate(() => { /* eslint-disable no-undef */
    const gl = AR.gl; gl.getError();
    const fb = gl.createFramebuffer(), tex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, tex); gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 64, 64, 0, gl.RGBA, gl.UNSIGNED_BYTE, null);
    gl.bindFramebuffer(gl.FRAMEBUFFER, fb); gl.framebufferTexture2D(gl.FRAMEBUFFER, gl.COLOR_ATTACHMENT0, gl.TEXTURE_2D, tex, 0);
    gl.viewport(0, 0, 64, 64); gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT); gl.disable(gl.DEPTH_TEST);
    const P = C.perspective(1.2, 1, 0.05, 50), V = C.lookAt([0, 6, 0.01], [0, -1, 0], [0, 1, 0]);
    AR.live.draw(C.mul4(P, V), 1);
    const px = new Uint8Array(64 * 64 * 4); gl.readPixels(0, 0, 64, 64, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let lit = 0; for (let i = 3; i < px.length; i += 4) if (px[i] > 0) lit++;
    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    return { err: gl.getError(), lit };
  });
  console.log("Canlı mesh çizimi:", glCheck);
  assert.strictEqual(glCheck.err, 0, "WebGL hatası");
  assert(glCheck.lit > 200, "canlı mesh piksel boyamalı");
  assert(stat.frames > 100, "yeterli kare birleştirilmeli");
  assert(stat.chips.every((c) => c.includes("ok")), "kapsama rozetleri tamamlanmalı: " + stat.chips);

  await page.click("#arFinish");
  await page.waitForSelector("#result:not(.hidden)", { timeout: 120000 });
  await page.waitForFunction(() => current && current.splats, null, { timeout: 180000, polling: 500 }); // eslint-disable-line no-undef
  await page.waitForTimeout(400);
  const sp = await page.evaluate(() => ({ n: current.splats.count, keys: current.keys.length, view: current.view, info: document.querySelector("#viewerInfo").textContent, blended: viewer.splat && viewer.splat.blended })); // eslint-disable-line no-undef
  console.log("Splat:", sp);
  assert(sp.keys >= 30 && sp.keys <= 250, "anahtar kare sayısı " + sp.keys);
  assert(sp.n > 50000, "splat sayısı " + sp.n);
  assert.strictEqual(sp.view, "foto", "splatlar hazır olunca fotogerçekçi görünüm açılmalı");
  // Görüntüleyici gerçekten boyuyor mu: tuvalin ortasında arka plan dışı piksel oranı
  const painted = await page.evaluate(() => { /* eslint-disable no-undef */
    drawViewer(); const gl = viewer.gl, w = gl.drawingBufferWidth, h = gl.drawingBufferHeight, px = new Uint8Array(w * h * 4);
    gl.readPixels(0, 0, w, h, gl.RGBA, gl.UNSIGNED_BYTE, px);
    let fg = 0, tot = 0; for (let i = 0; i < px.length; i += 16) { tot++; if (Math.abs(px[i] - 5) + Math.abs(px[i + 1] - 9) + Math.abs(px[i + 2] - 15) > 30) fg++; }
    return { frac: fg / tot, err: gl.getError() };
  });
  console.log("Splat çizimi:", painted);
  assert.strictEqual(painted.err, 0, "WebGL hatası (splat)");
  assert(painted.frac > 0.2, "splat görünümü boş");
  await page.screenshot({ path: path.join(shots, "result-foto.png") });
  // Splat PLY ve COLMAP ZIP indir, doğrula
  {
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click("#dlSplat")]);
    const buf = fs.readFileSync(await dl.path()), head = buf.subarray(0, 1200).toString("latin1");
    assert(head.startsWith("ply\n") && head.includes("property float f_dc_0") && head.includes("property float rot_3"), "3DGS PLY başlığı");
    assert.strictEqual(+head.match(/element vertex (\d+)/)[1], sp.n, "splat sayısı PLY");
    const [dz] = await Promise.all([page.waitForEvent("download"), page.click("#dlColmap")]);
    const zp = await dz.path(), cp = require("child_process");
    const t = cp.spawnSync("unzip", ["-t", zp], { encoding: "utf8" });
    assert(t.status === 0 && /No errors/.test(t.stdout), "COLMAP ZIP bozuk");
    const list = cp.spawnSync("unzip", ["-l", zp], { encoding: "utf8" }).stdout;
    assert.strictEqual((list.match(/images\/frame_\d+\.jpg/g) || []).length, sp.keys, "her anahtar kare için JPEG");
    const imgs = cp.spawnSync("unzip", ["-p", zp, "sparse/0/images.txt"], { encoding: "utf8" }).stdout.split("\n").filter((l) => l && l[0] !== "#");
    const cams = cp.spawnSync("unzip", ["-p", zp, "sparse/0/cameras.txt"], { encoding: "utf8" }).stdout.split("\n").filter((l) => l && l[0] !== "#");
    assert.strictEqual(imgs.length, sp.keys); assert.strictEqual(cams.length, sp.keys);
    const c0 = cams[0].split(" ");
    assert.strictEqual(c0[1], "PINHOLE"); assert.strictEqual(+c0[2], 320, "görüntü genişliği");
    // JPEG gerçekten 320 px genişlikte mi (SOF0 işaretçisi)
    const jpg = cp.spawnSync("unzip", ["-p", zp, "images/frame_00001.jpg"], { maxBuffer: 1 << 24 }).stdout;
    let o = 2, jw = 0, jh = 0;
    while (o < jpg.length) { const mk = jpg[o + 1], len = jpg.readUInt16BE(o + 2); if (mk >= 0xc0 && mk <= 0xc2) { jh = jpg.readUInt16BE(o + 5); jw = jpg.readUInt16BE(o + 7); break; } o += 2 + len; }
    assert.strictEqual(jw, +c0[2]); assert.strictEqual(jh, +c0[3]);
    console.log("COLMAP ZIP:", { images: imgs.length, camera: cams[0], jpeg: [jw, jh] });
  }
  const dims = await page.$$eval("#dims .metric", (els) => Object.fromEntries(els.map((e) => [e.querySelector("small").textContent, e.querySelector("b").textContent])));
  const walls = await page.$$eval("#wallTable tr", (rows) => rows.map((r) => r.textContent));
  console.log("Ölçüler:", dims); console.log("Duvarlar:", walls);
  const num = (s) => parseFloat(s.replace(/\./g, "").replace(",", "."));
  const near = (a, b, tol, w) => assert(Math.abs(a - b) <= tol, `${w}: ${a} ≠ ${b}`);
  const totKey = Object.keys(dims).find((k) => k.startsWith("Toplam taban alanı"));
  assert(totKey && totKey.includes("2 oda"), "iki oda bulunmalı: " + Object.keys(dims));
  near(num(dims[totKey]), 27.48, 0.6, "toplam alan");
  near(num(dims["Tavan yüksekliği"]), 2.6, 0.05, "yükseklik");
  assert.strictEqual(dims["Kapı / pencere"], "1 / 1", "1 kapı, 1 pencere");
  const heads = walls.filter((w) => /^Oda \d/.test(w));
  assert.strictEqual(heads.length, 2, "iki oda başlığı");
  near(num(heads[0].match(/· ([\d,]+) m²/)[1]), 17.48, 0.4, "1. oda alanı");
  near(num(heads[1].match(/· ([\d,]+) m²/)[1]), 10.0, 0.4, "2. oda alanı");
  assert.strictEqual(walls.filter((w) => w.startsWith("Duvar")).length, 10, "6 + 4 duvar");
  assert(walls.some((w) => w.includes("kapı")), "kapı bulunmalı");
  assert(walls.some((w) => w.includes("pencere")), "pencere bulunmalı");
  assert(await page.$("#plan svg"), "kat planı SVG");
  assert.strictEqual(await page.$$eval("#plan svg polygon", (p) => p.length), 2, "planda iki oda");
  // Dışa aktarma: DXF ve temiz model indirilebilir
  for (const [btn, ext, head] of [["#dlDxf", ".dxf", "0\nSECTION"], ["#dlClean", ".obj", "# RoomScan"]]) {
    const [dl] = await Promise.all([page.waitForEvent("download"), page.click(btn)]);
    assert(dl.suggestedFilename().endsWith(ext), dl.suggestedFilename());
    const txt = require("fs").readFileSync(await dl.path(), "utf8");
    assert(txt.startsWith(head), btn + " içeriği");
  }
  // Görünümler: foto → ham → tamamlanmış (otomatik dolgu) → temiz → foto
  await page.click("#vModel");
  assert.strictEqual(await page.textContent("#vModel"), "Model: ham");
  await page.click("#vModel");
  assert.strictEqual(await page.textContent("#vModel"), "Model: tamamlanmış");
  assert(/otomatik tamamlandı/.test(await page.textContent("#viewerInfo")), "dolgu alanı gösterilmeli");
  assert(!(await page.$eval("#vMark", (e) => e.classList.contains("hidden"))), "tamamlananları göster düğmesi");
  await page.click("#vModel");
  assert.strictEqual(await page.textContent("#vModel"), "Model: temiz");
  assert(await page.$eval("#vMark", (e) => e.classList.contains("hidden")), "temiz modelde işaret düğmesi gizli");
  await page.screenshot({ path: path.join(shots, "result-clean.png") });
  await page.click("#vModel");
  assert.strictEqual(await page.textContent("#vModel"), "Model: foto");
  await page.click("#vPath");
  await page.screenshot({ path: path.join(shots, "result.png"), fullPage: true });

  // Kaydet → listede → yeniden aç → aynı ölçüler
  await page.fill("#scanName", "test salon");
  await page.click("#saveServer");
  await page.waitForFunction(() => document.querySelector("#log").textContent.startsWith("Kaydedildi"));
  const savedAll = (await page.textContent("#log")).match(/scans\/\S+\.ply/g), saved = savedAll[0];
  assert.strictEqual(savedAll.length, 2, "mesh + splat kaydedilmeli");
  await page.click("#back");
  await page.waitForSelector("#scanList button");
  // splat dosyası: fotogerçekçi görünümle açılmalı
  await page.click("#scanList li:has-text('_splat') button");
  await page.waitForFunction(() => current && current.view === "foto" && document.querySelector("#resultTitle").textContent.includes("_splat")); // eslint-disable-line no-undef
  await page.click("#back");
  await page.click("#scanList li:not(:has-text('_splat')) button");
  await page.waitForFunction(() => document.querySelector("#resultTitle").textContent.includes("test_salon"));
  await page.waitForTimeout(300);
  const dims2 = await page.$$eval("#dims .metric", (els) => Object.fromEntries(els.map((e) => [e.querySelector("small").textContent, e.querySelector("b").textContent])));
  assert.strictEqual(dims2[totKey], dims[totKey], "yeniden yüklenen tarama aynı alanı vermeli");
  await page.click("#vTop");
  await page.screenshot({ path: path.join(shots, "result-top.png") });
  await page.click("#vTop"); await page.click("#vReset");
  for (let i = 0; i < 2; i++) await page.click("#vColor");
  await page.screenshot({ path: path.join(shots, "result-shaded.png") });

  // Güvenlik: proje dışı ve gizli dosyalar verilmemeli
  const status = (p) => new Promise((res, rej) => http.get({ host: "localhost", port: 8765, path: p }, (r) => { r.resume(); res(r.statusCode); }).on("error", rej));
  for (const u of ["/../../../etc/passwd", "/..%2f..%2f..%2fetc%2fpasswd", "/%2e%2e/%2e%2e/etc/passwd", "/.gitignore", "/key.pem"]) {
    const c = await status(u); assert(c === 403 || c === 404, u + " → " + c);
  }
  assert.strictEqual(await status("/tsdf-worker.js"), 200);
  assert.deepStrictEqual(errors, [], "konsol hataları:\n" + errors.join("\n"));
  for (const f of savedAll) fs.unlinkSync(path.join(__dirname, "..", f));
  await browser.close(); server.close();
  console.log("TARAYICI TESTİ GEÇTİ ·", shots);
})().catch((e) => { console.error(e); process.exit(1); });
