// RoomScan 3D — çekirdek: voksel birikimi, derinlik geri-izdüşümü, PLY, oda analizi.
// Tarayıcıda window.ScanCore, Node'da require('./scan-core') olarak çalışır.
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ScanCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  // ---------- 4x4 matris yardımcıları (sütun-öncelikli, WebGL/WebXR ile aynı) ----------
  function mul4(a, b) {
    const o = new Float32Array(16);
    for (let c = 0; c < 4; c++)
      for (let r = 0; r < 4; r++)
        o[c * 4 + r] = a[r] * b[c * 4] + a[4 + r] * b[c * 4 + 1] + a[8 + r] * b[c * 4 + 2] + a[12 + r] * b[c * 4 + 3];
    return o;
  }
  function perspective(fovy, aspect, near, far) {
    const f = 1 / Math.tan(fovy / 2), nf = 1 / (near - far);
    return new Float32Array([f / aspect, 0, 0, 0, 0, f, 0, 0, 0, 0, (far + near) * nf, -1, 0, 0, 2 * far * near * nf, 0]);
  }
  function lookAt(eye, target, up) {
    let zx = eye[0] - target[0], zy = eye[1] - target[1], zz = eye[2] - target[2];
    let l = Math.hypot(zx, zy, zz) || 1; zx /= l; zy /= l; zz /= l;
    let xx = up[1] * zz - up[2] * zy, xy = up[2] * zx - up[0] * zz, xz = up[0] * zy - up[1] * zx;
    l = Math.hypot(xx, xy, xz) || 1; xx /= l; xy /= l; xz /= l;
    const yx = zy * xz - zz * xy, yy = zz * xx - zx * xz, yz = zx * xy - zy * xx;
    return new Float32Array([xx, yx, zx, 0, xy, yy, zy, 0, xz, yz, zz, 0,
      -(xx * eye[0] + xy * eye[1] + xz * eye[2]), -(yx * eye[0] + yy * eye[1] + yz * eye[2]), -(zx * eye[0] + zy * eye[1] + zz * eye[2]), 1]);
  }

  // Normalize görünüm koordinatı (nx,ny ∈ [0,1], sol-üst köken, y aşağı) + düzlem derinliği (m)
  // → görünüm uzayı noktası. P: görünümün projeksiyon matrisi.
  function unprojectToView(P, nx, ny, depth, out) {
    const ndcX = nx * 2 - 1, ndcY = 1 - ny * 2;
    out[0] = (ndcX + P[8]) * depth / P[0];
    out[1] = (ndcY + P[9]) * depth / P[5];
    out[2] = -depth;
    return out;
  }
  // Görünüm uzayı → dünya (M = view.transform.matrix, kameradan dünyaya)
  function transformPoint(M, p, out) {
    const x = p[0], y = p[1], z = p[2];
    out[0] = M[0] * x + M[4] * y + M[8] * z + M[12];
    out[1] = M[1] * x + M[5] * y + M[9] * z + M[13];
    out[2] = M[2] * x + M[6] * y + M[10] * z + M[14];
    return out;
  }

  // ---------- Voksel ızgarası: her hücrede konum/renk ortalaması ----------
  class VoxelGrid {
    constructor(size = 0.03, capacity = 1 << 16) {
      this.size = size;
      this.map = new Map();
      this.count = 0;
      this._alloc(capacity);
    }
    _alloc(cap) {
      this.pos = new Float32Array(cap * 3);
      this.col = new Float32Array(cap * 3);
      this.hits = new Uint16Array(cap);
      this.cap = cap;
    }
    _ensure() {
      if (this.count < this.cap) return;
      const cap = this.cap * 2;
      const p = new Float32Array(cap * 3); p.set(this.pos.subarray(0, this.count * 3));
      const c = new Float32Array(cap * 3); c.set(this.col.subarray(0, this.count * 3));
      const h = new Uint16Array(cap); h.set(this.hits.subarray(0, this.count));
      this.pos = p; this.col = c; this.hits = h; this.cap = cap;
    }
    static key(ix, iy, iz) {
      // Eksen başına 17 bit (±65536 hücre) → toplam 51 bit, Number için güvenli tam sayı
      return ((ix + 65536) * 131072 + (iy + 65536)) * 131072 + (iz + 65536);
    }
    add(x, y, z, r, g, b) {
      const s = this.size;
      const k = VoxelGrid.key(Math.floor(x / s), Math.floor(y / s), Math.floor(z / s));
      let i = this.map.get(k);
      if (i === undefined) {
        this._ensure();
        i = this.count++;
        this.map.set(k, i);
        this.pos[i * 3] = x; this.pos[i * 3 + 1] = y; this.pos[i * 3 + 2] = z;
        this.col[i * 3] = r; this.col[i * 3 + 1] = g; this.col[i * 3 + 2] = b;
        this.hits[i] = 1;
        return true;
      }
      const h = this.hits[i];
      if (h < 255) {
        const w = 1 / (h + 1), j = i * 3;
        this.pos[j] += (x - this.pos[j]) * w; this.pos[j + 1] += (y - this.pos[j + 1]) * w; this.pos[j + 2] += (z - this.pos[j + 2]) * w;
        this.col[j] += (r - this.col[j]) * w; this.col[j + 1] += (g - this.col[j + 1]) * w; this.col[j + 2] += (b - this.col[j + 2]) * w;
        this.hits[i] = h + 1;
      }
      return false;
    }
    clear() { this.map.clear(); this.count = 0; }
    // minHits: gürültü filtresi — en az bu kadar ölçümle doğrulanmış hücreler
    export(minHits = 2) {
      let n = 0;
      for (let i = 0; i < this.count; i++) if (this.hits[i] >= minHits) n++;
      const pos = new Float32Array(n * 3), col = new Uint8Array(n * 3);
      for (let i = 0, o = 0; i < this.count; i++) {
        if (this.hits[i] < minHits) continue;
        for (let k = 0; k < 3; k++) {
          pos[o * 3 + k] = this.pos[i * 3 + k];
          col[o * 3 + k] = Math.max(0, Math.min(255, Math.round(this.col[i * 3 + k])));
        }
        o++;
      }
      return { pos, col, count: n };
    }
  }
  // ---------- PLY (ikili, little-endian, renkli nokta bulutu) ----------
  function writePLY(cloud, comment) {
    const n = cloud.count;
    const header =
      "ply\nformat binary_little_endian 1.0\n" +
      (comment ? comment.split("\n").map((c) => "comment " + c + "\n").join("") : "") +
      `element vertex ${n}\nproperty float x\nproperty float y\nproperty float z\n` +
      "property uchar red\nproperty uchar green\nproperty uchar blue\nend_header\n";
    const hb = new TextEncoder().encode(header);
    const buf = new ArrayBuffer(hb.length + n * 15);
    new Uint8Array(buf).set(hb);
    const dv = new DataView(buf);
    let o = hb.length;
    for (let i = 0; i < n; i++) {
      dv.setFloat32(o, cloud.pos[i * 3], true);
      dv.setFloat32(o + 4, cloud.pos[i * 3 + 1], true);
      dv.setFloat32(o + 8, cloud.pos[i * 3 + 2], true);
      dv.setUint8(o + 12, cloud.col[i * 3]);
      dv.setUint8(o + 13, cloud.col[i * 3 + 1]);
      dv.setUint8(o + 14, cloud.col[i * 3 + 2]);
      o += 15;
    }
    return buf;
  }

  // Kendi yazdığımız ve yaygın PLY dosyalarını (ascii / binary_little_endian, x y z [+ rgb]) okur.
  function parsePLY(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const endTag = "end_header";
    let headerEnd = -1;
    for (let i = 0; i < Math.min(bytes.length, 65536); i++) {
      if (bytes[i] === 0x65 && String.fromCharCode(...bytes.subarray(i, i + endTag.length)) === endTag) {
        let j = i + endTag.length;
        if (bytes[j] === 0x0d) j++;
        if (bytes[j] === 0x0a) j++;
        headerEnd = j;
        break;
      }
    }
    if (headerEnd < 0) throw new Error("PLY başlığı bulunamadı");
    const header = new TextDecoder().decode(bytes.subarray(0, headerEnd)).split(/\r?\n/);
    if (header[0].trim() !== "ply") throw new Error("PLY dosyası değil");
    let format = "", n = 0, inVertex = false;
    const props = [], comments = [];
    const sizes = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
    for (const line of header) {
      const t = line.trim().split(/\s+/);
      if (t[0] === "format") format = t[1];
      else if (t[0] === "comment") comments.push(line.trim().slice(8));
      else if (t[0] === "element") { inVertex = t[1] === "vertex"; if (inVertex) n = parseInt(t[2], 10); }
      else if (t[0] === "property" && inVertex) {
        if (t[1] === "list") throw new Error("vertex içinde liste desteklenmiyor");
        props.push({ type: t[1], name: t[2], size: sizes[t[1]] });
      }
    }
    const idx = (name) => props.findIndex((p) => p.name === name);
    const ix = idx("x"), iy = idx("y"), iz = idx("z");
    const ir = idx("red") >= 0 ? idx("red") : idx("r"), ig = idx("green") >= 0 ? idx("green") : idx("g"), ib = idx("blue") >= 0 ? idx("blue") : idx("b");
    if (ix < 0 || iy < 0 || iz < 0) throw new Error("PLY x/y/z içermiyor");
    const pos = new Float32Array(n * 3), col = new Uint8Array(n * 3).fill(200);
    if (format === "ascii") {
      const lines = new TextDecoder().decode(bytes.subarray(headerEnd)).split(/\r?\n/);
      for (let i = 0, k = 0; i < n && k < lines.length; k++) {
        const v = lines[k].trim().split(/\s+/);
        if (v.length < props.length) continue;
        pos[i * 3] = +v[ix]; pos[i * 3 + 1] = +v[iy]; pos[i * 3 + 2] = +v[iz];
        if (ir >= 0) { col[i * 3] = +v[ir]; col[i * 3 + 1] = +v[ig]; col[i * 3 + 2] = +v[ib]; }
        i++;
      }
    } else if (format === "binary_little_endian") {
      const dv = new DataView(arrayBuffer, headerEnd);
      const offs = []; let stride = 0;
      for (const p of props) { offs.push(stride); stride += p.size; }
      const read = (o, p) => {
        switch (p.type) {
          case "float": case "float32": return dv.getFloat32(o, true);
          case "double": case "float64": return dv.getFloat64(o, true);
          case "uchar": case "uint8": return dv.getUint8(o);
          case "char": case "int8": return dv.getInt8(o);
          case "short": case "int16": return dv.getInt16(o, true);
          case "ushort": case "uint16": return dv.getUint16(o, true);
          case "int": case "int32": return dv.getInt32(o, true);
          default: return dv.getUint32(o, true);
        }
      };
      for (let i = 0; i < n; i++) {
        const b = i * stride;
        pos[i * 3] = read(b + offs[ix], props[ix]);
        pos[i * 3 + 1] = read(b + offs[iy], props[iy]);
        pos[i * 3 + 2] = read(b + offs[iz], props[iz]);
        if (ir >= 0) {
          col[i * 3] = read(b + offs[ir], props[ir]);
          col[i * 3 + 1] = read(b + offs[ig], props[ig]);
          col[i * 3 + 2] = read(b + offs[ib], props[ib]);
        }
      }
    } else throw new Error("Desteklenmeyen PLY biçimi: " + format);
    return { pos, col, count: n, comments };
  }

  // ---------- Oda analizi ----------
  // WebXR 'local' uzayında +Y yerçekimine ters (yukarı). Zemin/tavan, Y histogramındaki
  // yoğun yatay katmanlardan; duvarlar, aradaki noktaların XZ izdüşümünden bulunur.
  function percentile(sorted, p) {
    if (!sorted.length) return 0;
    const i = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
    return sorted[i];
  }
  function analyzeRoom(cloud, opts = {}) {
    const n = cloud.count, P = cloud.pos;
    if (n < 200) return { ok: false, reason: "Yeterli nokta yok (en az 200 gerekli)" };
    const ys = new Float32Array(n);
    for (let i = 0; i < n; i++) ys[i] = P[i * 3 + 1];
    const sortedY = Float32Array.from(ys).sort();
    const lo = percentile(sortedY, 0.005), hi = percentile(sortedY, 0.995);
    const bin = 0.04, nb = Math.max(1, Math.ceil((hi - lo) / bin) + 1);
    const hist = new Uint32Array(nb);
    for (let i = 0; i < n; i++) {
      const b = Math.floor((ys[i] - lo) / bin);
      if (b >= 0 && b < nb) hist[b]++;
    }
    // Zemin: alt 60 cm içindeki en yoğun katman; tavan: üst 60 cm içindeki en yoğun katman,
    // ancak yoğunluk ortalama katmanın belirgin üstündeyse (tavan taranmamış olabilir).
    const avg = n / nb;
    const band = Math.ceil(0.6 / bin);
    let fb = 0;
    for (let b = 0; b < Math.min(nb, band); b++) if (hist[b] > hist[fb]) fb = b;
    let cb = nb - 1;
    for (let b = nb - 1; b >= Math.max(0, nb - band); b--) if (hist[b] > hist[cb]) cb = b;
    // Katmanın kesin yüksekliği: seçilen kutunun ±1 kutu çevresindeki noktaların medyanı
    const layer = (b) => {
      const c = lo + (b + 0.5) * bin, v = [];
      for (let i = 0; i < n; i++) if (Math.abs(ys[i] - c) <= bin) v.push(ys[i]);
      v.sort((p, q) => p - q);
      return v.length ? v[v.length >> 1] : c;
    };
    const floorY = layer(fb);
    let ceilingY = layer(cb);
    const ceilingDetected = hist[cb] > avg * 1.8 && ceilingY - floorY > 1.6;
    if (!ceilingDetected) ceilingY = hi;
    const height = ceilingY - floorY;

    // Duvar noktaları: zeminin 15 cm üstü ile tavanın 15 cm altı arası
    const wx = [], wz = [];
    const fx = [], fz = [];
    for (let i = 0; i < n; i++) {
      const y = P[i * 3 + 1];
      if (y > floorY + 0.15 && y < ceilingY - 0.15) { wx.push(P[i * 3]); wz.push(P[i * 3 + 2]); }
      if (Math.abs(y - floorY) < 0.06) { fx.push(P[i * 3]); fz.push(P[i * 3 + 2]); }
    }
    const xs = wx.length > 100 ? wx : wx.concat(fx), zs = wz.length > 100 ? wz : wz.concat(fz);
    // Odanın baskın yönü: en küçük (2–98 yüzdelik) sınır kutusunu veren açı
    let best = { area: Infinity, a: 0, w: 0, l: 0, minU: 0, minV: 0 };
    const m = xs.length, us = new Float32Array(m), vs = new Float32Array(m);
    for (let deg = 0; deg < 90; deg += 1) {
      const a = (deg * Math.PI) / 180, c = Math.cos(a), s = Math.sin(a);
      for (let i = 0; i < m; i++) { us[i] = xs[i] * c + zs[i] * s; vs[i] = -xs[i] * s + zs[i] * c; }
      const su = Float32Array.from(us).sort(), sv = Float32Array.from(vs).sort();
      const u0 = percentile(su, 0.02), u1 = percentile(su, 0.98), v0 = percentile(sv, 0.02), v1 = percentile(sv, 0.98);
      const area = (u1 - u0) * (v1 - v0);
      if (area < best.area) best = { area, a, w: u1 - u0, l: v1 - v0, minU: u0, minV: v0 };
    }
    // Ölçülen zemin alanı: zemin noktası içeren 5 cm hücreler
    const cell = 0.05, cells = new Set();
    for (let i = 0; i < fx.length; i++) cells.add(Math.floor(fx[i] / cell) + "," + Math.floor(fz[i] / cell));
    const measuredFloorArea = cells.size * cell * cell;

    const width = Math.min(best.w, best.l), length = Math.max(best.w, best.l);
    return {
      ok: true,
      points: n,
      floorY, ceilingY, ceilingDetected,
      height,
      width, length,
      angle: best.a, minU: best.minU, minV: best.minV, boxW: best.w, boxL: best.l,
      boxArea: best.w * best.l,
      measuredFloorArea,
      volume: best.w * best.l * height,
      wallPointCount: wx.length,
    };
  }

  // Duvar noktalarından 2B kat planı ızgarası (odaya hizalı). Değer = hücredeki nokta sayısı.
  function floorPlanGrid(cloud, room, cell = 0.05) {
    const c = Math.cos(room.angle), s = Math.sin(room.angle);
    const P = cloud.pos, n = cloud.count;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    const pts = [];
    for (let i = 0; i < n; i++) {
      const y = P[i * 3 + 1];
      if (!(y > room.floorY + 0.15 && y < room.ceilingY - 0.15)) continue;
      const x = P[i * 3], z = P[i * 3 + 2];
      const u = x * c + z * s, v = -x * s + z * c;
      pts.push(u, v);
      if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    if (!pts.length) return null;
    const W = Math.min(800, Math.ceil((u1 - u0) / cell) + 1), H = Math.min(800, Math.ceil((v1 - v0) / cell) + 1);
    const grid = new Uint16Array(W * H);
    for (let i = 0; i < pts.length; i += 2) {
      const gx = Math.min(W - 1, Math.floor((pts[i] - u0) / cell)), gy = Math.min(H - 1, Math.floor((pts[i + 1] - v0) / cell));
      if (grid[gy * W + gx] < 65535) grid[gy * W + gx]++;
    }
    return { W, H, cell, u0, v0, grid };
  }

  return { mul4, perspective, lookAt, unprojectToView, transformPoint, VoxelGrid, writePLY, parsePLY, analyzeRoom, floorPlanGrid };
});
