// Nesne modu uçtan uca (tarayıcı, yerel köprü taklidi): sentetik nesnenin çevresinde çekilmiş JPEG'ler + gürültülü
// ARCore pozları → "Nesne modelle" → JPEG çözme → mvs-worker (ana + yardımcı iş parçacıkları) → model, boyutlar, OBJ.
const assert = require("assert");
const path = require("path");
const { chromium } = require("playwright");
const C = require("../scan-core.js");
const { makeOrbit, alignToTruth } = require("./object-scene.js");

(async () => {
  const sc = makeOrbit({ poseNoise: [0.002, 0.2], poseDrift: [0.0015, 0.12] });
  // telefonun kimlikli noktaları (KLT benzetimi): her anahtar karede {id, u, v}
  const idt = sc.idTracks(1500), obsOf = sc.views.map(() => ({ id: [], u: [], v: [] }));
  for (const t of idt) for (const o of t.obs) { const q = obsOf[o.i]; q.id.push(t.id); q.u.push(+o.u.toFixed(2)); q.v.push(+o.v.toFixed(2)); }
  const id = "nesne_test", files = new Map();
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  // JPEG kodlama: tarayıcının kendisiyle (telefondaki gibi kayıplı JPEG)
  const enc = await browser.newPage();
  const keys = [];
  for (let i = 0; i < sc.views.length; i++) {
    const v = sc.views[i];
    const b64 = await enc.evaluate(({ raw, W, H }) => {
      const bin = atob(raw), px = new Uint8ClampedArray(bin.length); for (let i = 0; i < bin.length; i++) px[i] = bin.charCodeAt(i);
      const cv = document.createElement("canvas"); cv.width = W; cv.height = H;
      const g = cv.getContext("2d"), im = g.createImageData(W, H); im.data.set(px); g.putImageData(im, 0, 0);
      return cv.toDataURL("image/jpeg", 0.92).split(",")[1];
    }, { raw: Buffer.from(v.rgba).toString("base64"), W: v.W, H: v.H });
    const file = `keys/k${String(i + 1).padStart(5, "0")}.jpg`;
    files.set(file, Buffer.from(b64, "base64"));
    // merkez derinliği: v10.5'te nesne küresini birkaç cm'ye küçülten durum (ön yüz ≈ eksen kesişimi)
    keys.push({ frame: i, file, W: v.W, H: v.H, fx: v.fx, fy: v.fy, cx: v.cx, cy: v.cy, sharp: 100, pose: Array.from(v.M), centerDepth: 0.39, obs: obsOf[i] });
  }
  await enc.close();
  console.log(`  ${keys.length} JPEG hazır`);
  files.set("keys.json", Buffer.from(JSON.stringify(keys)));
  const meta = { format: "roomscan3d-native", version: 1, mode: "object", frames: 400, keys: keys.length };
  files.set("meta.json", Buffer.from(JSON.stringify(meta)));

  process.env.PORT = "8768";
  const server = require(path.join(__dirname, "..", "server.js"));
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") { errors.push(m.text()); console.log("  [konsol] " + m.text()); } });
  page.on("dialog", (d) => { console.log("  [uyarı] " + d.message()); errors.push(d.message()); d.dismiss(); });
  await page.route("**/scans/" + id + "/**", (route) => {
    const f = decodeURIComponent(new URL(route.request().url()).pathname.split("/scans/" + id + "/")[1]);
    const b = files.get(f); if (!b) return route.fulfill({ status: 404, body: "" });
    route.fulfill({ status: 200, body: b, contentType: f.endsWith(".json") ? "application/json" : "image/jpeg" });
  });
  await page.addInitScript(({ id, meta }) => {
    localStorage.setItem("rs3d", JSON.stringify({ obj: "fast" }));
    const saved = (window.__saved = []); let cur = null;
    window.RoomScanNative = {
      version: () => "test",
      startScan: (mode) => { window.__mode = mode; setTimeout(() => window.onNativeScan(id), 10); },
      listScans: () => JSON.stringify([Object.assign({ id, size: 1 << 20 }, meta)]),
      deleteScan: () => true, capabilities: () => "{}",
      saveBegin: (name, mime) => { cur = { name, mime, b64: [] }; return 1; },
      saveChunk: (i, b64) => { cur.b64.push(b64); return true; },
      saveEnd: () => { saved.push({ name: cur.name, n: cur.b64.length, head: atob(cur.b64[0] || "").slice(0, 40) }); return "İndirilenler/RoomScan3D/" + cur.name; },
    };
  }, { id, meta });
  await page.goto("http://localhost:8768/?workers=3");
  await page.waitForSelector("#startObject:not(.hidden)");
  assert((await page.textContent("#scanList")).includes("Nesne"), "kayıt listesinde nesne etiketi");
  const t0 = Date.now();
  await page.click("#startObject");
  assert.strictEqual(await page.evaluate(() => window.__mode), "object");
  let lastBusy = "";
  const poll = setInterval(async () => { try { const b = await page.textContent("#busy"); if (b !== lastBusy) { lastBusy = b; if (/haritası \d+\/\d+ \(/.test(b) || /konum/i.test(b)) process.stdout.write("  · " + b + "\n"); } } catch {} }, 4000);
  // işlem ekranı: fotoğraflar konumlarında, kabartmalar birikiyor
  await page.waitForFunction(() => typeof AR !== "undefined" && AR.procView && AR.procView.relief.length >= 10, null, { timeout: 900000, polling: 500 });
  const pv = await page.evaluate(() => ({ cams: AR.procView.cams.length, thumbs: AR.procView.thumbs.length, sparse: AR.procView.sparse ? AR.procView.sparse.length / 3 : 0, relief: AR.procView.relief.length, steps: document.querySelector("#procSteps").textContent, cap: document.querySelector("#procPhotoCap").textContent, vis: !document.querySelector("#proc").classList.contains("hidden") }));
  console.log("  işlem ekranı:", JSON.stringify(pv));
  assert(pv.vis && pv.cams === 40 && pv.thumbs === 40 && pv.sparse > 100 && pv.relief >= 10, "işlem ekranı görselleştirmesi");
  assert(/✓ Noktalar eşleştiriliyor/.test(pv.steps), "konum adımı tamamlandı olarak işaretli");
  assert(/kimlikli/.test(pv.steps), "kimlikli izler kullanılmalı: " + pv.steps);
  assert(/nokta #\d+ \d+ fotoğrafta görüldü → bu kameradan [\d.]+ cm uzakta/.test(pv.cap), "nokta kimliği ve uzaklığı gösterilmeli: " + pv.cap);
  await page.screenshot({ path: (process.env.SHOT || "/tmp/object-browser.png").replace(/\.png$/, "_proc.png") });
  await page.waitForFunction(() => !document.querySelector("#result").classList.contains("hidden") || window.__failed, null, { timeout: 1500000, polling: 2000 });
  clearInterval(poll);
  const dims = await page.textContent("#dims"), notes = await page.textContent("#dimsNote"), log = await page.textContent("#log");
  console.log("  " + dims.replace(/\s+/g, " ").trim());
  console.log("  " + log.trim());
  console.log("  " + notes.replace(/\s+/g, " ").slice(0, 400));
  assert(/cm/.test(dims) && /Üçgen/.test(dims), "boyutlar gösterilmeli");
  assert(/iş parçacığı/.test(log) && /4 iş parçacığı/.test(log), "paralel derinlik haritaları: " + log);
  assert(/eşleşen noktayla düzeltildi/.test(notes), "konum düzeltmesi raporlanmalı");
  // boyut: nesne kutusu 0.16 m genişlik civarı (masa diski dahil 0.36 m çap); yükseklik > 10 cm
  const tri = await page.evaluate(() => current.mesh.tcount);
  assert(tri > 20000, "yeterince ayrıntılı model: " + tri);
  const span = await page.evaluate(() => { const p = current.mesh.pos; let a = Infinity, b = -Infinity; for (let i = 0; i < p.length; i += 3) { a = Math.min(a, p[i]); b = Math.max(b, p[i]); } return b - a; });
  assert(span > 0.16 && span < 0.22, "nesne masadan ayrılmalı ve kesilmemeli (genişlik " + span.toFixed(3) + " m, gerçek 0.18)");
  assert(/Nesne masadan ayrıldı/.test(notes), "masa ayrımı raporlanmalı");
  assert(/noktayı kimliğiyle kareden kareye izledi/.test(notes), "kimlikli izler raporlanmalı");
  const hgt = await page.evaluate(() => [...document.querySelectorAll("#dims .metric")].find((e) => /Yükseklik/.test(e.textContent)).querySelector("b").textContent);
  console.log("  nesne yüksekliği (masadan): " + hgt);
  assert(Math.abs(parseFloat(hgt.replace(",", ".")) - 22) < 1.5, "yükseklik ≈ 22 cm: " + hgt);
  await page.screenshot({ path: (process.env.SHOT || "/tmp/object-browser.png").replace(/\.png$/, "_obj.png") });
  await page.click("#objToggle");
  const spanFull = await page.evaluate(() => { const p = current.mesh.pos; let a = Infinity, b = -Infinity; for (let i = 0; i < p.length; i += 3) { a = Math.min(a, p[i]); b = Math.max(b, p[i]); } return b - a; });
  assert(spanFull > 0.25, "masayla birlikte model geniş olmalı: " + spanFull.toFixed(3));
  await page.click("#objToggle");
  // doğruluk: köşeler gerçek yüzeye yakın mı?
  const pos = await page.evaluate(() => { const p = current.mesh.pos, out = []; const st = Math.max(1, Math.floor(p.length / 3 / 4000)); for (let i = 0; i < p.length / 3; i += st) out.push([p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]); return out; });
  // kayma benzetimi var: model ARCore'un kaymış çerçevesinde; en iyi katı hizalamadan sonra değerlendir
  const ap = alignToTruth(await page.evaluate(() => current.meta.camPoses), sc.views);
  const d = pos.map((X) => sc.surfDist(ap(X))).sort((a, b) => a - b);
  console.log(`  doğruluk (JPEG, tarayıcı): medyan ${(d[d.length >> 1] * 1000).toFixed(2)} mm, %90 ${(d[Math.floor(d.length * 0.9)] * 1000).toFixed(2)} mm`);
  assert(d[d.length >> 1] < 0.0012, "medyan < 1.2 mm");
  await page.click("#dlObj");
  await page.click("#vPath");
  const saved = await page.evaluate(() => window.__saved);
  assert(saved.some((s) => /^nesne_.*\.obj$/.test(s.name)), "OBJ köprüye kaydedilmeli: " + JSON.stringify(saved));
  await page.screenshot({ path: process.env.SHOT || "/tmp/object-browser.png" });
  assert.deepStrictEqual(errors.filter((e) => !/favicon/.test(e)), [], "sayfa hatası olmamalı");
  console.log(`NESNE MODU TARAYICI TESTİ GEÇTİ (${((Date.now() - t0) / 1000).toFixed(0)} sn)`);
  await browser.close(); server.close(); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
