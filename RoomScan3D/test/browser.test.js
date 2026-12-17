// node test/browser.test.js — sahte WebXR (sentetik oda derinliği) ile uçtan uca tarayıcı testi
// Gereksinim: playwright (Chromium). Sunucuyu geçici bir klasörde değil, proje klasöründe başlatır.
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");

const ROOM = { W: 5.0, L: 3.6, H: 2.7, ROT: 0.35, FLOOR: -1.45, CX: 0.2, CZ: -0.3 };

// Tarayıcıya enjekte edilen sahte WebXR: kamera odanın ortasında yavaşça döner, derinlik ışın izlemeyle üretilir
function mockXR(R) {
  const cr = Math.cos(R.ROT), sr = Math.sin(R.ROT);
  function hit(o, d) {
    const ou = (o[0] - R.CX) * cr + (o[2] - R.CZ) * sr, ov = -(o[0] - R.CX) * sr + (o[2] - R.CZ) * cr;
    const du = d[0] * cr + d[2] * sr, dv = -d[0] * sr + d[2] * cr;
    let t = Infinity;
    for (const [oc, dc, lim] of [[ou, du, R.W / 2], [ov, dv, R.L / 2], [o[1] - (R.FLOOR + R.H / 2), d[1], R.H / 2]]) {
      if (Math.abs(dc) < 1e-9) continue;
      const tt = ((dc > 0 ? lim : -lim) - oc) / dc;
      if (tt > 0 && tt < t) t = tt;
    }
    return t;
  }
  class FakeLayer { constructor() { this.framebuffer = null; } getViewport() { return { x: 0, y: 0, width: 360, height: 640 }; } }
  window.XRWebGLLayer = FakeLayer;
  let frameNo = 0;
  const listeners = {};
  const session = {
    depthUsage: "cpu-optimized", enabledFeatures: ["local", "depth-sensing", "dom-overlay", "hit-test"],
    renderState: {}, updateRenderState(s) { Object.assign(this.renderState, s); },
    async requestReferenceSpace() { return {}; },
    async requestHitTestSource() { return {}; },
    addEventListener(n, f) { listeners[n] = f; },
    end() { this.ended = true; setTimeout(() => listeners.end && listeners.end()); },
    requestAnimationFrame(cb) { if (!this.ended) setTimeout(() => { window.__xrFrame = ++frameNo; cb(frameNo * 33, makeFrame(frameNo)); }); },
  };
  function makeFrame(n) {
    const C = window.ScanCore;
    // 3 tur: göğüs hizası, zemine eğik, tavana eğik; ~0.6 rad/s
    const lap = Math.floor(n / 330), yaw = (n % 330) * 0.02, pitch = [0, -0.7, 0.75, 0][Math.min(lap, 3)];
    const eye = [0.15 * Math.sin(n * 0.01), 0, 0.15 * Math.cos(n * 0.01)];
    const fwd = [Math.cos(pitch) * Math.sin(yaw), Math.sin(pitch), -Math.cos(pitch) * Math.cos(yaw)];
    const Vm = C.lookAt(eye, [eye[0] + fwd[0], eye[1] + fwd[1], eye[2] + fwd[2]], [0, 1, 0]);
    const M = new Float32Array([Vm[0], Vm[4], Vm[8], 0, Vm[1], Vm[5], Vm[9], 0, Vm[2], Vm[6], Vm[10], 0, eye[0], eye[1], eye[2], 1]);
    // dönüşümden kuaterniyon
    const tr = M[0] + M[5] + M[10];
    let q;
    if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; q = { w: s / 4, x: (M[6] - M[9]) / s, y: (M[8] - M[2]) / s, z: (M[1] - M[4]) / s }; }
    else if (M[0] > M[5] && M[0] > M[10]) { const s = Math.sqrt(1 + M[0] - M[5] - M[10]) * 2; q = { w: (M[6] - M[9]) / s, x: s / 4, y: (M[4] + M[1]) / s, z: (M[8] + M[2]) / s }; }
    else if (M[5] > M[10]) { const s = Math.sqrt(1 + M[5] - M[0] - M[10]) * 2; q = { w: (M[8] - M[2]) / s, x: (M[4] + M[1]) / s, y: s / 4, z: (M[9] + M[6]) / s }; }
    else { const s = Math.sqrt(1 + M[10] - M[0] - M[5]) * 2; q = { w: (M[1] - M[4]) / s, x: (M[8] + M[2]) / s, y: (M[9] + M[6]) / s, z: s / 4 }; }
    const aspect = 360 / 640, fovy = 1.1, P = C.perspective(fovy, aspect, 0.1, 30), th = Math.tan(fovy / 2);
    const view = { projectionMatrix: P, transform: { matrix: M, inverse: { matrix: Vm }, orientation: q, position: { x: eye[0], y: eye[1], z: eye[2] } } };
    return {
      session,
      getViewerPose: () => ({ emulatedPosition: n < 20, views: [view] }),
      getHitTestResults: () => [],
      getDepthInformation: () => ({
        getDepthInMeters(nx, ny) {
          if (nx < 0 || nx > 1 || ny < 0 || ny > 1) throw new RangeError("aralık dışı");
          const vx = (nx * 2 - 1) * th * aspect, vy = (1 - ny * 2) * th;
          const d = [M[0] * vx + M[4] * vy - M[8], M[1] * vx + M[5] * vy - M[9], M[2] * vx + M[6] * vy - M[10]];
          const t = hit(eye, d);
          return t + (Math.random() - 0.5) * 0.01 * t; // %0.5 gürültü
        },
      }),
    };
  }
  Object.defineProperty(navigator, "xr", { value: { isSessionSupported: async () => true, requestSession: async () => session } });
}

(async () => {
  process.env.PORT = "8765";
  const server = require(path.join(__dirname, "..", "server.js"));
  await new Promise((r) => server.listening ? r() : server.once("listening", r));
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({ viewport: { width: 420, height: 900 }, deviceScaleFactor: 1 });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.addInitScript(mockXR, ROOM);
  await page.goto("http://localhost:8765/");
  await page.waitForFunction(() => !document.querySelector("#startAR").disabled);
  await page.click("#startAR");
  await page.waitForSelector("#ar:not(.hidden)");
  const shotsDir = process.env.SHOTS || path.join(__dirname, "..", "test-output");
  fs.mkdirSync(shotsDir, { recursive: true });
  // 3 tur (göğüs, zemin, tavan) = 990 kare + pay
  await page.waitForFunction(() => window.__xrFrame > 1050, null, { timeout: 120000, polling: 200 });
  await page.screenshot({ path: path.join(shotsDir, "ar-overlay.png") });
  await page.click("#arFinish");
  await page.waitForSelector("#result:not(.hidden)");
  await page.waitForTimeout(300);
  const dims = await page.$$eval("#dims .metric", (els) => Object.fromEntries(els.map((e) => [e.querySelector("small").textContent, e.querySelector("b").textContent])));
  console.log("Ölçüler:", dims);
  const num = (s) => parseFloat(s.replace(",", "."));
  const near = (a, b, tol, w) => assert(Math.abs(a - b) <= tol, `${w}: ${a} ≠ ${b}`);
  near(num(dims["Uzunluk"]), ROOM.W, 0.08, "uzunluk");
  near(num(dims["Genişlik"]), ROOM.L, 0.08, "genişlik");
  near(num(dims["Tavan yüksekliği"]), ROOM.H, 0.06, "yükseklik");
  await page.screenshot({ path: path.join(shotsDir, "result.png"), fullPage: true });

  // Sunucuya kaydet → listede görün → yeniden aç
  await page.fill("#scanName", "test salon");
  await page.click("#saveServer");
  await page.waitForFunction(() => document.querySelector("#log").textContent.startsWith("Kaydedildi"));
  const saved = (await page.textContent("#log")).match(/scans\/\S+\.ply/)[0];
  await page.click("#back");
  await page.waitForSelector("#scanList button");
  await page.click("#scanList li:first-child button");
  await page.waitForSelector("#result:not(.hidden)");
  await page.waitForTimeout(200);
  const dims2 = await page.$$eval("#dims .metric b", (els) => els.map((e) => e.textContent));
  assert.strictEqual(dims2[0], dims["Uzunluk"], "yeniden yüklenen tarama aynı ölçüyü vermeli");
  await page.click("#vTop"); await page.click("#vColor");
  await page.screenshot({ path: path.join(shotsDir, "result-top.png") });

  // Güvenlik: proje dışı ve gizli dosyalar verilmemeli
  // Ham istek: yol normalleştirilmeden sunucuya ulaşır
  const http = require("http");
  const status = (p) => new Promise((res, rej) => http.get({ host: "localhost", port: 8765, path: p }, (r) => { r.resume(); res(r.statusCode); }).on("error", rej));
  for (const u of ["/../../../etc/passwd", "/..%2f..%2f..%2fetc%2fpasswd", "/%2e%2e/%2e%2e/etc/passwd", "/.gitignore", "/key.pem"]) {
    const c = await status(u);
    assert(c === 403 || c === 404, u + " → " + c);
  }
  assert.strictEqual(await status("/scan-core.js"), 200);
  assert.deepStrictEqual(errors, [], "konsol hataları: " + errors.join("\n"));
  fs.unlinkSync(path.join(__dirname, "..", saved));
  await browser.close(); server.close();
  console.log("TARAYICI TESTİ GEÇTİ ·", shotsDir);
})().catch((e) => { console.error(e); process.exit(1); });
