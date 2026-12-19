// ARCore'suz tarama uçtan uca (tarayıcı, yerel köprü taklidi): sentetik nesnenin çevresinde JPEG'ler + kimlikli noktalar +
// yerçekimi + odak mesafesi; KONUM YOK → "Kamerayla tara" → SfM (işçide) → nesne hattı → model, ölçek düzeltme, OBJ.
const assert = require("assert");
const path = require("path");
const { chromium } = require("playwright");
const C = require("../scan-core.js");
const { makeOrbit, alignToTruth } = require("./object-scene.js");

(async () => {
  const sc = makeOrbit({ rings: [[28, 36], [52, 24]] });
  let seed = 9; const rng = () => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) / 0x7fffffff), gauss = () => { let s = 0; for (let k = 0; k < 6; k++) s += rng(); return (s - 3) / Math.sqrt(0.5); };
  // telefonun kimlikli noktaları (KLT benzetimi): her anahtar karede {id, u, v}
  const idt = sc.idTracks(1500), obsOf = sc.views.map(() => ({ id: [], u: [], v: [] }));
  for (const t of idt) for (const o of t.obs) { const q = obsOf[o.i]; q.id.push(t.id); q.u.push(+o.u.toFixed(2)); q.v.push(+o.v.toFixed(2)); }
  const id = "kamera_test", files = new Map();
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
    const M = v.Mtrue, fwd = [-M[8], -M[9], -M[10]], z = sc.raycast([M[12], M[13], M[14]], fwd).t;
    keys.push({ frame: i, file, W: v.W, H: v.H, fx: v.fx, fy: v.fy, cx: v.cx, cy: v.cy, sharp: 100, t: i * 0.3, up: [M[1], M[5], M[9]].map((x) => x + gauss() * 0.01), focusD: 1 / (z * (1 + gauss() * 0.1)), obs: obsOf[i] });
  }
  await enc.close();
  console.log(`  ${keys.length} JPEG hazır`);
  files.set("keys.json", Buffer.from(JSON.stringify(keys)));
  const meta = { format: "roomscan3d-native", version: 1, mode: "sfm", frames: 900, keys: keys.length, camera: { id: "0", sensorOrientation: 90, intrinsics: "lens-calibration", focusCalibration: "calibrated" } };
  files.set("meta.json", Buffer.from(JSON.stringify(meta)));

  process.env.PORT = "8769";
  const server = require(path.join(__dirname, "..", "server.js"));
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  page.on("console", (m) => { if (m.type() === "error") { errors.push(m.text()); console.log("  [konsol] " + m.text()); } });
  page.on("dialog", (d) => { console.log("  [uyarı] " + d.message()); if (d.type() === "prompt") return d.accept("22"); errors.push(d.message()); d.dismiss(); });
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
  await page.goto("http://localhost:8769/?workers=3");
  await page.waitForSelector("#startCam:not(.hidden)");
  assert((await page.textContent("#scanList")).includes("ARCore'suz"), "kayıt listesinde etiket");
  const t0 = Date.now();
  await page.click("#startCam");
  assert.strictEqual(await page.evaluate(() => window.__mode), "sfm");
  let lastBusy = "";
  const poll = setInterval(async () => { try { const b = await page.textContent("#busy"); if (b !== lastBusy) { lastBusy = b; process.stdout.write("  · " + b + "\n"); } } catch {} }, 3000);
  await page.waitForFunction(() => !document.querySelector("#result").classList.contains("hidden") || window.__failed, null, { timeout: 1500000, polling: 2000 });
  clearInterval(poll);
  const dims = await page.textContent("#dims"), notes = await page.textContent("#dimsNote"), log = await page.textContent("#log");
  console.log("  " + dims.replace(/\s+/g, " ").trim());
  console.log("  " + log.trim());
  console.log("  " + notes.replace(/\s+/g, " ").slice(0, 600));
  assert(/60\/60 fotoğrafın konumu yalnızca/.test(notes), "tüm fotoğrafların konumu noktalardan çözülmeli");
  assert(/ARCore kullanılmadı/.test(notes) && /odak mesafesinden/.test(notes), "ARCore'suz yöntem ve ölçek kaynağı raporlanmalı");
  const width = () => page.evaluate(() => parseFloat([...document.querySelectorAll("#dims .metric")].find((e) => /Yükseklik/.test(e.textContent)).querySelector("b").textContent.replace(",", ".")));
  const w0 = await width();
  console.log("  yükseklik (odak ölçeğiyle): " + w0 + " cm (gerçek 22)");
  assert(Math.abs(w0 - 22) < 22 * 0.12, "odaktan ölçek ±%12: " + w0);
  await page.screenshot({ path: (process.env.SHOT || "/tmp/sfm-browser.png").replace(/\.png$/, "_obj.png") });
  // elle ölçek düzeltme: gerçek yükseklik 22 cm
  await page.click("#scaleFix");
  await page.waitForFunction(() => /elle/.test(document.querySelector("#dimsNote").textContent));
  const w1 = await width();
  console.log("  yükseklik (elle düzeltme sonrası): " + w1 + " cm");
  assert(Math.abs(w1 - 22) < 0.15, "elle ölçek düzeltmesi: " + w1);
  // doğruluk: köşeler gerçek yüzeye yakın mı?
  const pos = await page.evaluate(() => { const p = current.mesh.pos, out = []; const st = Math.max(1, Math.floor(p.length / 3 / 4000)); for (let i = 0; i < p.length / 3; i += st) out.push([p[i * 3], p[i * 3 + 1], p[i * 3 + 2]]); return out; });
  // model kendi çerçevesinde (SfM): elle düzeltilmiş ölçekte katı hizalama
  const cp = await page.evaluate(() => [current.meta.camPoses, current.meta.camFrames]);
  const ap = alignToTruth(cp[0], cp[1].map((f) => sc.views[f]));
  const d = pos.map((X) => sc.surfDist(ap(X))).sort((a, b) => a - b);
  console.log(`  doğruluk (JPEG, tarayıcı): medyan ${(d[d.length >> 1] * 1000).toFixed(2)} mm, %90 ${(d[Math.floor(d.length * 0.9)] * 1000).toFixed(2)} mm`);
  assert(d[d.length >> 1] < 0.002, "medyan < 2 mm (ölçek elle düzeltildi)");
  await page.click("#dlObj");
  await page.click("#vPath");
  const saved = await page.evaluate(() => window.__saved);
  assert(saved.some((s) => /^kamera_.*\.obj$/.test(s.name)), "OBJ köprüye kaydedilmeli: " + JSON.stringify(saved));
  await page.screenshot({ path: process.env.SHOT || "/tmp/sfm-browser.png" });
  assert.deepStrictEqual(errors.filter((e) => !/favicon/.test(e)), [], "sayfa hatası olmamalı");
  console.log(`ARCORE'SUZ TARAMA TARAYICI TESTİ GEÇTİ (${((Date.now() - t0) / 1000).toFixed(0)} sn)`);
  await browser.close(); server.close(); process.exit(0);
})().catch((e) => { console.error(e); process.exit(1); });
