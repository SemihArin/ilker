// RoomScan 3D — Termux / Node.js yerel sunucusu (bağımlılık yok)
// - Statik dosyalar (index.html, scan-core.js)
// - POST /api/scan     : PLY nokta bulutu kaydı  → scans/
// - GET  /api/scans    : kayıtlı taramaların listesi
// - POST /api/capture  : tek JPEG kare (fotogrametri modu) → captures/
// - cert.pem + key.pem varsa HTTPS (başka cihazdan kamera/WebXR erişimi için gerekli)
"use strict";
const http = require("http");
const https = require("https");
const fs = require("fs");
const path = require("path");
const os = require("os");

const PORT = Number(process.env.PORT || 8080);
const ROOT = __dirname;
const DIRS = { captures: path.join(ROOT, "captures"), scans: path.join(ROOT, "scans") };
for (const d of Object.values(DIRS)) fs.mkdirSync(d, { recursive: true });

const TYPES = {
  ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8", ".css": "text/css; charset=utf-8",
  ".json": "application/json", ".jpg": "image/jpeg", ".ply": "application/octet-stream", ".txt": "text/plain; charset=utf-8",
};
const MAX_SCAN = 256 * 1024 * 1024, MAX_IMAGE = 16 * 1024 * 1024;

function json(res, code, obj) {
  res.writeHead(code, { "Content-Type": "application/json", "Cache-Control": "no-store" });
  res.end(JSON.stringify(obj));
}
function readBody(req, res, limit, cb) {
  const chunks = []; let size = 0, aborted = false;
  req.on("data", (c) => {
    if (aborted) return;
    size += c.length;
    if (size > limit) { aborted = true; json(res, 413, { ok: false, error: "Dosya çok büyük" }); req.destroy(); return; }
    chunks.push(c);
  });
  req.on("end", () => { if (!aborted) cb(Buffer.concat(chunks)); });
}
function stamp() { return new Date().toISOString().replace(/[:.]/g, "-").replace("T", "_").slice(0, 19); }
function safeName(s) { return String(s || "").replace(/[^\p{L}\p{N}_-]+/gu, "_").slice(0, 40).replace(/^_+|_+$/g, ""); }

function handler(req, res) {
  const url = new URL(req.url || "/", "http://x");

  if (req.method === "POST" && url.pathname === "/api/scan") {
    return readBody(req, res, MAX_SCAN, (buf) => {
      if (buf.length < 16 || buf.subarray(0, 4).toString() !== "ply\n") return json(res, 400, { ok: false, error: "Geçerli bir PLY değil" });
      const label = safeName(url.searchParams.get("name"));
      const name = `oda_${stamp()}${label ? "_" + label : ""}.ply`;
      fs.writeFile(path.join(DIRS.scans, name), buf, (err) => {
        if (err) return json(res, 500, { ok: false, error: err.message });
        console.log(`[tarama] scans/${name} (${(buf.length / 1048576).toFixed(1)} MB)`);
        json(res, 200, { ok: true, file: `scans/${name}`, bytes: buf.length });
      });
    });
  }

  if (req.method === "GET" && url.pathname === "/api/scans") {
    return fs.readdir(DIRS.scans, (err, files) => {
      if (err) return json(res, 500, { ok: false, error: err.message });
      const list = files.filter((f) => f.endsWith(".ply")).map((f) => {
        const st = fs.statSync(path.join(DIRS.scans, f));
        return { file: `scans/${f}`, bytes: st.size, mtime: st.mtimeMs };
      }).sort((a, b) => b.mtime - a.mtime);
      json(res, 200, { ok: true, scans: list });
    });
  }

  if (req.method === "POST" && url.pathname === "/api/capture") {
    return readBody(req, res, MAX_IMAGE, (buf) => {
      try {
        const body = JSON.parse(buf.toString());
        if (typeof body.image !== "string" || !body.image.startsWith("data:image/jpeg;base64,")) throw new Error("Geçersiz görüntü");
        const data = Buffer.from(body.image.split(",")[1], "base64");
        const name = `kare_${stamp()}_${Date.now() % 1000}.jpg`;
        fs.writeFileSync(path.join(DIRS.captures, name), data);
        json(res, 200, { ok: true, file: `captures/${name}`, bytes: data.length });
      } catch (e) { json(res, 400, { ok: false, error: e.message }); }
    });
  }

  if (req.method !== "GET" && req.method !== "HEAD") { res.writeHead(405); return res.end(); }
  let p;
  try { p = decodeURIComponent(url.pathname); } catch { res.writeHead(400); return res.end(); }
  if (p === "/") p = "/index.html";
  const target = path.normalize(path.join(ROOT, p));
  const rel = path.relative(ROOT, target);
  // Yalnızca proje klasörü içi; gizli dosyalar (.git, key.pem…) ve sunucu kaynağı dışarı verilmez
  if (rel.startsWith("..") || path.isAbsolute(rel) || rel.split(path.sep).some((s) => s.startsWith(".")) || /\.pem$/.test(rel)) {
    res.writeHead(403); return res.end("Yasak");
  }
  fs.stat(target, (err, st) => {
    if (err || !st.isFile()) { res.writeHead(404); return res.end("Bulunamadı"); }
    res.writeHead(200, { "Content-Type": TYPES[path.extname(target)] || "application/octet-stream", "Content-Length": st.size, "Cache-Control": "no-store" });
    if (req.method === "HEAD") return res.end();
    fs.createReadStream(target).pipe(res);
  });
}

const certFile = path.join(ROOT, "cert.pem"), keyFile = path.join(ROOT, "key.pem");
const useTLS = fs.existsSync(certFile) && fs.existsSync(keyFile);
const server = useTLS
  ? https.createServer({ cert: fs.readFileSync(certFile), key: fs.readFileSync(keyFile) }, handler)
  : http.createServer(handler);

server.listen(PORT, "0.0.0.0", () => {
  const proto = useTLS ? "https" : "http";
  console.log(`RoomScan 3D çalışıyor:\n  Bu telefonda: ${proto}://localhost:${PORT}`);
  for (const list of Object.values(os.networkInterfaces()))
    for (const a of list || []) if (a.family === "IPv4" && !a.internal) console.log(`  Ağda:         ${proto}://${a.address}:${PORT}${useTLS ? "" : "  (kamera/AR için HTTPS gerekir)"}`);
});
module.exports = server;
