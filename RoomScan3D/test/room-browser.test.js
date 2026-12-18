// Sanal oda modu tarayıcıda: (A) yerel tarama ekranındaki canlı pencere (live.html) ve (B) bitişte içe aktarma (index.html).
// Sentetik yerel kayıt, 100. karede ARCore sıçraması (32 cm + 9°) ile. Takip doğruysa telefon yeniden bulunur,
// canlı penceredeki telefon gerçek konumda olur ve sonuç odası sıçramasız tarama kadar doğru çıkar.
const assert = require("assert");
const path = require("path");
const fs = require("fs");
const { chromium } = require("playwright");
const C = require("../scan-core.js");
const { makeNativeRecording } = require("./native-rec.js");

const OUT = path.join(__dirname, "..", "test-output"); fs.mkdirSync(OUT, { recursive: true });
const E = (yaw, tx, ty, tz) => { const c = Math.cos(yaw), s = Math.sin(yaw); return new Float32Array([c, 0, -s, 0, 0, 1, 0, 0, s, 0, c, 0, tx, ty, tz, 1]); };
const JUMP = E((9 * Math.PI) / 180, 0.32, 0.02, -0.18);
(async () => {
  const rec = makeNativeRecording({ err: (k) => (k < 100 ? E(0, 0, 0, 0) : JUMP) });
  const truth = [...C.nativeFrames(makeNativeRecording().bin)].map((r) => r.M);
  process.env.PORT = "8767";
  const server = require(path.join(__dirname, "..", "server.js"));
  await new Promise((r) => (server.listening ? r() : server.once("listening", r)));
  const browser = await chromium.launch({ args: ["--use-gl=angle", "--use-angle=swiftshader", "--enable-unsafe-swiftshader"] });
  const errors = [];

  // ---- A) canlı sanal oda penceresi ----
  {
    const page = await browser.newPage({ viewport: { width: 400, height: 280 }, deviceScaleFactor: 2 });
    page.on("pageerror", (e) => errors.push("live: " + e.message));
    page.on("console", (m) => { if (m.type() === "error") errors.push("live: " + m.text()); });
    await page.addInitScript(() => {
      window.__ready = 0; window.__st = [];
      window.RoomScanLive = { ready: () => { window.__ready++; }, status: (j) => { window.__st.push(JSON.parse(j)); } };
    });
    await page.goto("http://localhost:8767/live.html");
    await page.waitForFunction(() => window.__ready >= 1);
    let sent = 0, shot = false;
    for (const part of rec.parts) {
      await page.evaluate((b64) => window.liveFrame(b64), Buffer.from(part).toString("base64"));
      sent++;
      await page.waitForFunction((n) => window.__ready >= n + 1, sent, { timeout: 60000, polling: 10 });
      if (!shot && sent >= 140) {
        await page.waitForTimeout(1800); // önizleme mesh'i gelsin
        await page.screenshot({ path: path.join(OUT, "live-room-follow.png") }); shot = true;
      }
    }
    await page.click("#vw"); await page.waitForTimeout(2500);
    await page.screenshot({ path: path.join(OUT, "live-room-top.png") });
    const st = await page.evaluate(() => window.__st);
    const evs = st.map((s, i) => [i, s.event]).filter((x) => x[1]);
    const last = st[st.length - 1], Mt = truth[truth.length - 1];
    const perr = Math.hypot(last.M[12] - Mt[12], last.M[13] - Mt[13], last.M[14] - Mt[14]);
    const lostN = st.filter((s) => s.state === "lost").length;
    console.log(`A) canlı pencere: ${st.length} kare, olaylar ${JSON.stringify(evs)}, kayıp karede ${lostN}, son telefon konumu hatası ${(perr * 100).toFixed(1)} cm`);
    assert(evs.some((e) => e[1] === "relocalized") && last.state === "ok", "canlı pencerede telefon yeniden bulunmalı");
    assert(perr < 0.05, "canlı pencerede telefon gerçek yerinde olmalı");
    await page.close();
  }

  // ---- B) bitişte içe aktarma (yerel uygulama, meta.mode = room) ----
  {
    const id = "oda_test", files = new Map();
    const keys = rec.keys.map((k, i) => { const file = `keys/k${String(i + 1).padStart(5, "0")}.png`; files.set(file, Buffer.from(C.encodePNG(k.color, rec.KW, rec.KH))); return { frame: k.frame, file, W: rec.KW, H: rec.KH, fx: rec.kfx, fy: rec.kfy, cx: rec.kcx, cy: rec.kcy, sharp: 100 }; });
    const meta = { format: "roomscan3d-native", version: 1, mode: "room", device: { manufacturer: "Xiaomi", model: "Test" }, cameraConfig: { cpu: "480x270" }, frames: rec.poses.length, keys: keys.length };
    files.set("frames.bin", Buffer.from(rec.bin)); files.set("keys.json", Buffer.from(JSON.stringify(keys))); files.set("meta.json", Buffer.from(JSON.stringify(meta)));
    const page = await browser.newPage({ viewport: { width: 420, height: 900 } });
    page.on("pageerror", (e) => errors.push("index: " + e.message));
    page.on("console", (m) => { if (m.type() === "error") errors.push("index: " + m.text()); });
    await page.route("**/scans/" + id + "/**", (route) => {
      const f = decodeURIComponent(new URL(route.request().url()).pathname.split("/scans/" + id + "/")[1]), b = files.get(f);
      route.fulfill(b ? { status: 200, body: b, contentType: f.endsWith(".json") ? "application/json" : "application/octet-stream" } : { status: 404, body: "" });
    });
    await page.addInitScript(({ id, meta }) => {
      window.__mode = null;
      window.RoomScanNative = { version: () => "test", startScan: (mode) => { window.__mode = mode; setTimeout(() => window.onNativeScan(id), 10); },
        listScans: () => JSON.stringify([Object.assign({ id, size: 1 << 20 }, meta)]), deleteScan: () => true, capabilities: () => "{}",
        saveBegin: () => 1, saveChunk: () => true, saveEnd: () => "x" };
    }, { id, meta });
    await page.goto("http://localhost:8767/");
    await page.waitForSelector("#startRoom:not(.hidden)");
    await page.click("#startRoom");
    await page.waitForSelector("#result:not(.hidden)", { timeout: 300000 });
    assert.strictEqual(await page.evaluate(() => window.__mode), "room", "sanal oda modu yerel taramayı room kipinde başlatmalı");
    const dims = await page.$$eval("#dims .metric", (els) => Object.fromEntries(els.map((e) => [e.querySelector("small").textContent, e.querySelector("b").textContent])));
    const notes = await page.textContent("#dimsNote");
    const totKey = Object.keys(dims).find((k) => k.startsWith("Toplam taban alanı"));
    const area = parseFloat(dims[totKey].replace(",", "."));
    const tn = notes.match(/Sanal oda takibi:[^.]*\./);
    console.log(`B) içe aktarma: ${totKey} = ${dims[totKey]} · ${tn && tn[0]}`);
    assert(totKey.includes("2 oda") && Math.abs(area - 27.48) < 0.8, "sıçramalı kayıtta oda doğru çıkmalı");
    assert(tn && /1 kez telefon yeniden bulundu/.test(tn[0]), "takip özeti");
    await page.close();
  }
  // karşılaştırma: aynı kayıt sanal oda takibi olmadan
  {
    const vol = new C.TSDFVolume({ voxel: 0.03, maxDepth: 4 });
    for (const r of C.nativeFrames(rec.bin)) vol.integrate(r.frame);
    const room = C.analyzeMesh(vol.extractMesh(), { trajectory: vol.trajectory, voxel: vol.voxel });
    const a = room.ok ? (room.rooms ? room.rooms.reduce((s, q) => s + q.area, 0) : room.area) : NaN;
    console.log(`   (takipsiz aynı kayıt: ${a.toFixed(2)} m², ${room.rooms ? room.rooms.length : 0} oda)`);
  }
  assert.deepStrictEqual(errors, [], "konsol hataları:\n" + errors.join("\n"));
  await browser.close(); server.close();
  console.log("SANAL ODA (canlı pencere + içe aktarma) TESTİ GEÇTİ");
})().catch((e) => { console.error(e); process.exit(1); });
