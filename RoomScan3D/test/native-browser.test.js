// Yerel uygulama modu (WebView + RoomScanNative köprüsü) tarayıcıda: sahte köprü, sentetik yerel kayıt.
// Kaydı okuma → güven ağırlıklı füzyon (işçi blob'dan) → oda → ayrı projeksiyonlu splat → odak raporu → dışa aktarım (köprüye).
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");
const C = require("../scan-core.js");
const { makeNativeRecording } = require("./native-rec.js");

(async () => {
  // NN=1: v10.4 kaydı (ham + yoğun derinlik ayrı) ve sinir ağı ayıklaması açık
  const NN = process.env.NN === "1";
  const rec = makeNativeRecording({ dense: NN });
  const files = new Map();
  const id = "tarama_test";
  const keys = rec.keys.map((k, i) => {
    const file = `keys/k${String(i + 1).padStart(5, "0")}.png`;
    files.set(file, Buffer.from(C.encodePNG(k.color, rec.KW, rec.KH)));
    return { frame: k.frame, file, W: rec.KW, H: rec.KH, fx: rec.kfx, fy: rec.kfy, cx: rec.kcx, cy: rec.kcy, sharp: 100 };
  });
  files.set("frames.bin", Buffer.from(rec.bin));
  files.set("keys.json", Buffer.from(JSON.stringify(keys)));
  const meta = { format: "roomscan3d-native", version: 1, device: { manufacturer: "Xiaomi", model: "Test" }, cameraConfig: { cpu: "480x270", depthSensor: false }, frames: rec.poses.length, keys: keys.length,
    // ARCore'un tanıdığı düzlemler: zemin (sahnenin zemini y=-1.45) + masa üstü
    arPlanes: [{ type: "up", floor: true, y: -1.45, area: 6.2 }, { type: "up", floor: false, y: -0.70, area: 0.9 }, { type: "vertical", y: 0, area: 4 }] };
  files.set("meta.json", Buffer.from(JSON.stringify(meta)));

  process.env.PORT = "8766";
  const server = require(path.join(__dirname, "..", "server.js"));
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") errors.push(m.text()); });
  await page.route("**/scans/" + id + "/**", (route) => {
    const f = decodeURIComponent(new URL(route.request().url()).pathname.split("/scans/" + id + "/")[1]);
    const b = files.get(f); if (!b) return route.fulfill({ status: 404, body: "" });
    route.fulfill({ status: 200, body: b, contentType: f.endsWith(".json") ? "application/json" : f.endsWith(".png") ? "image/png" : "application/octet-stream" });
  });
  if (NN) await page.addInitScript(() => localStorage.setItem("rs3d", JSON.stringify({ nn: true })));
  await page.addInitScript(({ id, meta }) => {
    const saved = (window.__saved = []); let cur = null;
    window.RoomScanNative = {
      version: () => "test",
      startScan: () => setTimeout(() => window.onNativeScan(id), 10),
      listScans: () => JSON.stringify([Object.assign({ id, size: 1 << 20 }, meta)]),
      deleteScan: () => true,
      capabilities: () => JSON.stringify({ device: "Xiaomi Test", cameras: [{ id: "0", facing: "arka", focalMm: 5.4, hfovDeg: 74, focusCalibration: "yaklaşık", minFocusDiopter: 10, depthOutput: false, logicalMulti: false }, { id: "2", facing: "arka", focalMm: 1.7, hfovDeg: 118, focusCalibration: "kalibresiz", minFocusDiopter: 0 }], concurrent: [], arcoreAvailability: "SUPPORTED_INSTALLED", arcore: { ok: true, rawDepth: true, configs: [{ cameraId: "0", cpu: "1920x1080", facing: "arka", depthSensor: false }] } }),
      saveBegin: (name, mime) => { cur = { name, mime, b64: [] }; return 1; },
      saveChunk: (i, b64) => { cur.b64.push(b64); return true; },
      saveEnd: () => { saved.push({ name: cur.name, mime: cur.mime, head: atob(cur.b64[0] || "").slice(0, 8), n: cur.b64.length }); return "İndirilenler/RoomScan3D/" + cur.name; },
    };
  }, { id, meta });
  const WORKERS = +process.env.WORKERS || 3; // paralel füzyon (sonuç işçi sayısından bağımsız olmalı)
  await page.goto("http://localhost:8766/?workers=" + WORKERS);
  await page.waitForSelector("#startNative:not(.hidden)");
  assert(await page.$eval("#startAR", (e) => e.classList.contains("hidden")), "WebXR düğmesi gizli olmalı");
  await page.click("#showCaps");
  const caps = await page.textContent("#caps");
  assert(caps.includes("118°") && caps.includes("ARCore: çalışıyor"), "yetenek paneli: " + caps);
  assert((await page.textContent("#scanList")).includes("test"), "kayıt listesi");
  await page.click("#startNative");
  await page.waitForSelector("#result:not(.hidden)", { timeout: 300000 });
  await page.waitForFunction(() => current && current.splats, null, { timeout: 300000, polling: 500 }); // eslint-disable-line no-undef
  const dims = await page.$$eval("#dims .metric", (els) => Object.fromEntries(els.map((e) => [e.querySelector("small").textContent, e.querySelector("b").textContent])));
  const notes = await page.textContent("#dimsNote");
  console.log("Ölçüler:", dims);
  const par = await page.evaluate(() => ({ n: AR.parallel, ms: Math.round(AR.importMs), feed: Math.round(AR.feedMs), worker: Math.round(AR.wms), shards: AR.shardBusy })); // eslint-disable-line no-undef
  console.log("İçe aktarma:", par);
  assert(par.n === (WORKERS >= 2 ? WORKERS : 0), "paralel işçi sayısı");
  const totKey = Object.keys(dims).find((k) => k.startsWith("Toplam taban alanı"));
  assert(totKey && totKey.includes("2 oda"), "iki oda");
  const num = (s) => parseFloat(s.replace(/\./g, "").replace(",", "."));
  assert(Math.abs(num(dims[totKey]) - 27.48) < 0.8, "toplam alan " + dims[totKey]);
  const fm = notes.match(/Odak ile mesafe[^.]*\([^)]*\): ortanca sapma %([\d.]+)/);
  console.log("Odak notu:", fm && fm[0]);
  assert(fm && +fm[1] < 5, "odak raporu notu");
  assert(notes.includes("Yerel tarama: Xiaomi Test"), "yerel tarama notu");
  // zemin tanıma + otomatik tamamlama
  assert(/Zemin yüksekliği ARCore'un tanıdığı zemin düzlemiyle doğrulandı/.test(notes), "ARCore zemini notu");
  const fm2 = notes.match(/yüzeyin %(\d+)'i tarandı; taranmamış ([\d,]+) m²/);
  console.log("  otomatik tamamlama:", fm2 && fm2[0]);
  assert(fm2 && +fm2[1] > 50 && parseFloat(fm2[2].replace(",", ".")) > 0.5, "otomatik tamamlama notu");
  const fillInfo = await page.evaluate(() => ({ modes: viewModes(), raw: current.raw.vcount, fill: current.fill.mesh.vcount, stats: current.fill.stats })); // eslint-disable-line no-undef
  assert(fillInfo.modes.includes("tamamlanmış") && fillInfo.fill > 100, "tamamlanmış görünüm: " + JSON.stringify(fillInfo.modes));
  if (NN) assert(notes.includes("sinir ağıyla ayıklandı"), "sinir ağı notu");
  const sp = await page.evaluate(() => ({ n: current.splats.count, keys: current.keys.length, view: current.view, Pc: !!current.keys[0].Pc })); // eslint-disable-line no-undef
  console.log("Splat:", sp);
  assert(sp.n > 100000 && sp.keys === keys.length && sp.view === "foto" && sp.Pc, "splatlar");
  assert(await page.$eval("#saveServer", (e) => e.classList.contains("hidden")), "sunucuya kaydet gizli");
  // tamamlanmış görünüm + işaretli dolgu; dışa aktarım işaretsiz birleşik ağı kullanır
  await page.evaluate(() => setView("tamamlanmış")); // eslint-disable-line no-undef
  await page.click("#vMark");
  const fv = await page.evaluate(() => ({ exp: current.mesh.vcount, raw: current.raw.vcount, fill: current.fill.mesh.vcount, info: document.querySelector("#viewerInfo").textContent, mark: document.querySelector("#vMark").classList.contains("on") })); // eslint-disable-line no-undef
  console.log("Tamamlanmış görünüm:", fv);
  assert(fv.mark && fv.exp === fv.raw + fv.fill && /otomatik tamamlandı/.test(fv.info), "tamamlanmış görünüm ve dışa aktarım");
  await page.evaluate(() => { V.pitch = 1.1; redraw(); }); // eslint-disable-line no-undef
  if (process.env.SHOT_FILL) {
    console.log("  ham renk ortalaması:", await page.evaluate(() => { const c = current.raw.col; let s = 0; for (let i = 0; i < c.length; i += 30) s += c[i]; return s / (c.length / 30); })); // eslint-disable-line no-undef
    await page.screenshot({ path: process.env.SHOT_FILL });
    await page.evaluate(() => { V.mode = 2; updateColorBtn(); redraw(); }); // eslint-disable-line no-undef
    await page.screenshot({ path: process.env.SHOT_FILL.replace(/\.png$/, "_golge.png") });
    await page.evaluate(() => { V.mode = 0; updateColorBtn(); redraw(); }); // eslint-disable-line no-undef
  }
  await page.click("#vMark");
  await page.screenshot({ path: path.join(__dirname, "..", "test-output", "native-foto.png") });
  await page.click("#dlColmap");
  await page.waitForFunction(() => window.__saved.length >= 1, null, { timeout: 60000 });
  await page.click("#dlSplat");
  await page.waitForFunction(() => window.__saved.length >= 2, null, { timeout: 60000 });
  const saved = await page.evaluate(() => window.__saved);
  console.log("Köprüye kaydedilen:", saved.map((s) => [s.name, s.n + " parça", JSON.stringify(s.head)]));
  assert(saved[0].name.endsWith("_colmap.zip") && saved[0].head.startsWith("PK"), "COLMAP ZIP köprüye");
  assert(saved[1].name.endsWith("_splat.ply") && saved[1].head.startsWith("ply"), "splat PLY köprüye");
  const cam = await page.evaluate(() => C.colmapModel(current.keys, current.splats)["sparse/0/cameras.txt"].split("\n")[2]); // eslint-disable-line no-undef
  assert(cam.includes("PINHOLE 480 270 384.0000 384.0000 240.0000 135.0000"), "COLMAP renk kamerası: " + cam);
  assert.deepStrictEqual(errors, [], "konsol hataları:\n" + errors.join("\n"));
  await browser.close(); server.close();
  console.log("YEREL UYGULAMA (WebView) TESTİ GEÇTİ");
})().catch((e) => { console.error(e); process.exit(1); });
