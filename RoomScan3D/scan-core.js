// RoomScan 3D — çekirdek
//  * TSDF füzyonu (seyrek 8³ bloklar, projektif güncelleme; KinectFusion / Chisel yaklaşımı)
//  * Surface Nets ile mesh çıkarımı (gradyan normalleri, küçük parça temizliği)
//  * Oda düzeni: zemin/tavan, Manhattan yönü, duvar düzlemleri, duvar poligonu, açıklıklar
//  * PLY (nokta / mesh) okuma-yazma, OBJ ve SVG kat planı
// Tarayıcıda window.ScanCore, Worker'da self.ScanCore, Node'da require('./scan-core').
(function (root, factory) {
  if (typeof module === "object" && module.exports) module.exports = factory();
  else root.ScanCore = factory();
})(typeof self !== "undefined" ? self : this, function () {
  "use strict";

  /* ================================================================
     Matris yardımcıları (sütun-öncelikli, WebGL/WebXR ile aynı)
     ================================================================ */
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
  // Katı dönüşümün tersi (R|t → Rᵀ|−Rᵀt)
  function invertRigid(M) {
    const o = new Float32Array(16);
    o[0] = M[0]; o[1] = M[4]; o[2] = M[8];
    o[4] = M[1]; o[5] = M[5]; o[6] = M[9];
    o[8] = M[2]; o[9] = M[6]; o[10] = M[10];
    o[12] = -(M[0] * M[12] + M[1] * M[13] + M[2] * M[14]);
    o[13] = -(M[4] * M[12] + M[5] * M[13] + M[6] * M[14]);
    o[14] = -(M[8] * M[12] + M[9] * M[13] + M[10] * M[14]);
    o[15] = 1;
    return o;
  }
  // Normalize görünüm koordinatı (sol-üst köken, y aşağı; WebXR depth-sensing §1.1) + düzlem derinliği → görünüm uzayı
  function unprojectToView(P, nx, ny, depth, out) {
    const ndcX = nx * 2 - 1, ndcY = 1 - ny * 2;
    out[0] = (ndcX + P[8]) * depth / P[0];
    out[1] = (ndcY + P[9]) * depth / P[5];
    out[2] = -depth;
    return out;
  }
  function transformPoint(M, p, out) {
    const x = p[0], y = p[1], z = p[2];
    out[0] = M[0] * x + M[4] * y + M[8] * z + M[12];
    out[1] = M[1] * x + M[5] * y + M[9] * z + M[13];
    out[2] = M[2] * x + M[6] * y + M[10] * z + M[14];
    return out;
  }

  /* ================================================================
     TSDF hacmi
     ================================================================ */
  const B = 8, B3 = B * B * B;
  // Eksen başına 17 bit → 51 bit tam sayı anahtar (Number için güvenli)
  const key3 = (x, y, z) => ((x + 65536) * 131072 + (y + 65536)) * 131072 + (z + 65536);

  class TSDFVolume {
    constructor(opts = {}) {
      this.voxel = opts.voxel || 0.03;
      this.trunc = opts.trunc || Math.max(0.06, this.voxel * 3.5);
      this.maxWeight = opts.maxWeight || 40;
      this.minDepth = opts.minDepth || 0.25;
      this.maxDepth = opts.maxDepth || 4;
      this.edgeFilter = opts.edgeFilter !== false;
      this.blocks = new Map();
      this.frames = 0;
      this.trajectory = []; // [x, z] — odadaki yürüyüş yolu (kat planı tohumları)
    }
    _block(bx, by, bz, create) {
      const k = key3(bx, by, bz);
      let b = this.blocks.get(k);
      if (!b && create) {
        b = { bx, by, bz, t: new Float32Array(B3).fill(1), w: new Float32Array(B3), rgb: new Uint8Array(B3 * 3), stamp: 0 };
        this.blocks.set(k, b);
      }
      return b;
    }
    get blockCount() { return this.blocks.size; }
    get memoryMB() { return (this.blocks.size * B3 * 11) / 1048576; }

    /*
     f = {
       depth: Float32Array (metre, 0 = geçersiz), W, H        — derinlik tamponu (satır-öncelikli)
       T, Tinv: normView → normDepthBuffer dönüşümü ve tersi   — XRDepthInformation.normDepthBufferFromNormView
       P: projeksiyon, M: kamera→dünya, (Minv: dünya→kamera)
       color: Uint8Array RGBA (CW×CH, normView ızgarası, satır 0 = alt), CW, CH, colorFlip
     }
    */
    integrate(f) {
      const { depth, W, H, T, Tinv, P, M } = f;
      const conf = f.conf || null, minConf = f.minConf ?? 40;
      const Minv = f.Minv || invertRigid(M);
      const vs = this.voxel, bs = vs * B, tr = this.trunc, minD = this.minDepth, maxD = this.maxDepth;
      const stamp = ++this.frames;
      const touched = [];
      const cx = M[12], cy = M[13], cz = M[14];
      const p = [0, 0, 0], w = [0, 0, 0];
      // 1) Blok tahsisi: her derinlik ölçümünün ±trunc çevresi
      for (let r = 0; r < H; r += 2) {
        for (let c = 0; c < W; c += 2) {
          const d = depth[r * W + c];
          if (!(d > minD && d < maxD) || (conf && conf[r * W + c] < minConf)) continue;
          const u = (c + 0.5) / W, v = (r + 0.5) / H;
          const nx = Tinv[0] * u + Tinv[4] * v + Tinv[12], ny = Tinv[1] * u + Tinv[5] * v + Tinv[13];
          if (nx < 0 || nx > 1 || ny < 0 || ny > 1) continue;
          unprojectToView(P, nx, ny, d, p);
          transformPoint(M, p, w);
          let dx = w[0] - cx, dy = w[1] - cy, dz = w[2] - cz;
          const l = Math.hypot(dx, dy, dz) || 1; dx /= l; dy /= l; dz /= l;
          for (let s = -tr; s <= tr + 1e-9; s += tr) {
            const b = this._block(Math.floor((w[0] + dx * s) / bs), Math.floor((w[1] + dy * s) / bs), Math.floor((w[2] + dz * s) / bs), true);
            if (b.stamp !== stamp) { b.stamp = stamp; touched.push(b); }
          }
        }
      }
      if (!this._dirty) this._dirty = new Set();
      for (const b of touched) this._dirty.add(b);
      // 1b) Kenar (uçan piksel) maskesi: komşusuyla derinlik farkı büyük olan pikseller ön/arka plan
      // karışımıdır (ToF/stereo sensörlerin hepsinde) → güncellemeye katılmaz.
      let edge = null;
      if (this.edgeFilter !== false) {
        edge = new Uint8Array(W * H);
        // güveni düşük pikseller geçersiz sayılır (yoksa her hatalı ölçüm komşularını da "kenar" yapar)
        const ok = (i) => depth[i] > 0 && (!conf || conf[i] >= minConf);
        for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
          const i = r * W + c, d = depth[i]; if (!ok(i)) continue;
          const lim = 0.04 + 0.03 * d * d;
          if ((c + 1 < W && ok(i + 1) && Math.abs(depth[i + 1] - d) > lim) || (r + 1 < H && ok(i + W) && Math.abs(depth[i + W] - d) > lim)) {
            edge[i] = 1; if (c + 1 < W) edge[i + 1] = 1; if (r + 1 < H) edge[i + W] = 1;
          }
        }
      }
      // 2) Projektif TSDF güncellemesi: her vokseli derinlik görüntüsüne izdüşür
      const color = f.color, CW = f.CW, CH = f.CH, flip = !!f.colorFlip;
      const colorBand = tr * 0.6;
      let updated = 0;
      for (const b of touched) {
        const ox = b.bx * B, oy = b.by * B, oz = b.bz * B;
        for (let z = 0; z < B; z++) for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
          const X = (ox + x + 0.5) * vs, Y = (oy + y + 0.5) * vs, Z = (oz + z + 0.5) * vs;
          const px = Minv[0] * X + Minv[4] * Y + Minv[8] * Z + Minv[12];
          const py = Minv[1] * X + Minv[5] * Y + Minv[9] * Z + Minv[13];
          const pz = Minv[2] * X + Minv[6] * Y + Minv[10] * Z + Minv[14];
          const zc = -pz;
          if (zc < minD) continue;
          const clx = P[0] * px + P[4] * py + P[8] * pz + P[12];
          const cly = P[1] * px + P[5] * py + P[9] * pz + P[13];
          const clw = P[3] * px + P[7] * py + P[11] * pz + P[15];
          const nx = (clx / clw + 1) * 0.5, ny = (1 - cly / clw) * 0.5;
          if (!(nx >= 0 && nx < 1 && ny >= 0 && ny < 1)) continue;
          const u = T[0] * nx + T[4] * ny + T[12], v = T[1] * nx + T[5] * ny + T[13];
          const col = Math.floor(u * W), row = Math.floor(v * H);
          if (col < 0 || col >= W || row < 0 || row >= H) continue;
          const d = depth[row * W + col];
          if (!(d > minD && d < maxD) || (edge && edge[row * W + col])) continue;
          // ARCore ham derinlik güveni (yalnızca yerel uygulamada; WebXR vermez): düşük güvenli ölçüm atılır, kalanı ağırlıklanır
          let cw = 1;
          if (conf) { const q = conf[row * W + col]; if (q < minConf) continue; cw = q / 255; }
          const sdf = d - zc;
          if (sdf < -tr) continue; // yüzeyin çok arkası: gözlenmedi
          const val = sdf >= tr ? 1 : sdf / tr;
          // ARCore derinlik hatası mesafeyle büyür → yakın ölçümler daha ağır
          const wm = Math.min(1, Math.max(0.1, 1.5 / (d * d))) * cw;
          const i = (z * B + y) * B + x;
          const w0 = b.w[i], nw = w0 + wm;
          b.t[i] = (b.t[i] * w0 + val * wm) / nw;
          b.w[i] = Math.min(nw, this.maxWeight);
          updated++;
          if (color && sdf < colorBand && sdf > -colorBand) {
            let ccx = Math.floor(nx * CW), ccy = flip ? Math.floor(ny * CH) : Math.floor((1 - ny) * CH);
            if (ccx >= CW) ccx = CW - 1; if (ccy >= CH) ccy = CH - 1; if (ccy < 0) ccy = 0;
            const o = (ccy * CW + ccx) * 4, a = wm / nw, j = i * 3;
            b.rgb[j] += (color[o] - b.rgb[j]) * a;
            b.rgb[j + 1] += (color[o + 1] - b.rgb[j + 1]) * a;
            b.rgb[j + 2] += (color[o + 2] - b.rgb[j + 2]) * a;
          }
        }
      }
      // Yürüyüş yolu (25 cm'de bir)
      const tl = this.trajectory[this.trajectory.length - 1];
      if (!tl || Math.hypot(tl[0] - cx, tl[1] - cz) > 0.25) this.trajectory.push([cx, cz]);
      return { blocks: touched.length, voxels: updated };
    }

    // Üç doğrusal SDF örnekleyici (metre). 8 köşenin hepsi en az minW ağırlıkla gözlenmiş olmalı; yoksa NaN.
    // grad verilirse birim olmayan gradyan (∂SDF/∂x) yazılır: serbest alana bakan yüzey normali.
    sdfAt(x, y, z, grad, minW = 1) {
      const vs = this.voxel, gx = x / vs - 0.5, gy = y / vs - 0.5, gz = z / vs - 0.5;
      const ix = Math.floor(gx), iy = Math.floor(gy), iz = Math.floor(gz), fx = gx - ix, fy = gy - iy, fz = gz - iz;
      const v = this._c8 || (this._c8 = new Float32Array(8));
      let cb = null, cbx = 1e9, cby = 1e9, cbz = 1e9;
      for (let k = 0; k < 8; k++) {
        const X = ix + (k & 1), Y = iy + ((k >> 1) & 1), Z = iz + (k >> 2), bx = X >> 3, by = Y >> 3, bz = Z >> 3;
        if (bx !== cbx || by !== cby || bz !== cbz) { cb = this.blocks.get(key3(bx, by, bz)); cbx = bx; cby = by; cbz = bz; }
        if (!cb) return NaN;
        const i = ((Z & 7) * B + (Y & 7)) * B + (X & 7);
        if (cb.w[i] < minW) return NaN;
        v[k] = cb.t[i];
      }
      const c00 = v[0] + (v[1] - v[0]) * fx, c10 = v[2] + (v[3] - v[2]) * fx, c01 = v[4] + (v[5] - v[4]) * fx, c11 = v[6] + (v[7] - v[6]) * fx;
      const c0 = c00 + (c10 - c00) * fy, c1 = c01 + (c11 - c01) * fy;
      if (grad) {
        grad[0] = (v[1] - v[0]) * (1 - fy) * (1 - fz) + (v[3] - v[2]) * fy * (1 - fz) + (v[5] - v[4]) * (1 - fy) * fz + (v[7] - v[6]) * fy * fz;
        grad[1] = (c10 - c00) * (1 - fz) + (c11 - c01) * fz;
        grad[2] = c1 - c0;
      }
      return (c0 + (c1 - c0) * fz) * this.trunc;
    }

    // AR önizlemesi: yüzeye yakın, doğrulanmış voksel merkezleri
    surfacePoints(maxAbs = 0.35, minW = 1.5) {
      let n = 0;
      for (const b of this.blocks.values()) for (let i = 0; i < B3; i++) if (b.w[i] >= minW && Math.abs(b.t[i]) < maxAbs) n++;
      const pos = new Float32Array(n * 3), col = new Uint8Array(n * 3), vs = this.voxel;
      let o = 0;
      for (const b of this.blocks.values()) {
        for (let i = 0; i < B3; i++) {
          if (!(b.w[i] >= minW && Math.abs(b.t[i]) < maxAbs)) continue;
          const x = i & 7, y = (i >> 3) & 7, z = i >> 6;
          pos[o * 3] = (b.bx * B + x + 0.5) * vs; pos[o * 3 + 1] = (b.by * B + y + 0.5) * vs; pos[o * 3 + 2] = (b.bz * B + z + 0.5) * vs;
          col[o * 3] = b.rgb[i * 3]; col[o * 3 + 1] = b.rgb[i * 3 + 1]; col[o * 3 + 2] = b.rgb[i * 3 + 2];
          o++;
        }
      }
      return { pos, col, count: n };
    }

    // Kapsama (tarama rehberi): yüzey vokselleri normal yönüne ve yüksekliğe göre sınıflanır, alanlar m²
    coverage(minW = 1) {
      const vs = this.voxel, a = vs * vs;
      const tAt = (ix, iy, iz) => {
        const b = this._block(Math.floor(ix / B), Math.floor(iy / B), Math.floor(iz / B), false);
        if (!b) return NaN;
        const i = (((iz % B) + B) % B * B + (((iy % B) + B) % B)) * B + (((ix % B) + B) % B);
        return b.w[i] > 0 ? b.t[i] : NaN;
      };
      const pts = [];
      for (const b of this.blocks.values()) {
        for (let i = 0; i < B3; i++) {
          if (!(b.w[i] >= minW && Math.abs(b.t[i]) < 0.3)) continue;
          const x = b.bx * B + (i & 7), y = b.by * B + ((i >> 3) & 7), z = b.bz * B + (i >> 6);
          const gx = tAt(x + 1, y, z) - tAt(x - 1, y, z), gy = tAt(x, y + 1, z) - tAt(x, y - 1, z), gz = tAt(x, y, z + 1) - tAt(x, y, z - 1);
          if (!(gx === gx && gy === gy && gz === gz)) continue;
          const l = Math.hypot(gx, gy, gz); if (!l) continue;
          pts.push((y + 0.5) * vs, gy / l);
        }
      }
      // zemin: yukarı bakan yüzeylerin en alçak yoğun katmanı
      const ups = []; for (let k = 0; k < pts.length; k += 2) if (pts[k + 1] > 0.8) ups.push(pts[k]);
      const pk = histPeaks(ups, 0.03, 0);
      const maxS = pk.reduce((m, p) => Math.max(m, p.support), 0);
      const fl = pk.filter((p) => p.support >= 0.25 * maxS).sort((p, q) => p.c - q.c)[0];
      const floorY = fl ? fl.c : NaN;
      let floor = 0, ceiling = 0, wallLow = 0, wallHigh = 0;
      for (let k = 0; k < pts.length; k += 2) {
        const y = pts[k], ny = pts[k + 1];
        if (fl && ny > 0.8 && Math.abs(y - floorY) < 0.06) floor += a;
        else if (fl && ny < -0.8 && y > floorY + 1.9) ceiling += a;
        else if (Math.abs(ny) < 0.3) { if (fl && y > floorY + 1.7) wallHigh += a; else wallLow += a; }
      }
      return { floorY, floor, ceiling, wallLow, wallHigh, surface: (pts.length / 2) * a };
    }

    /*
      Surface Nets: işaret değiştiren her hücreye bir köşe (kenar kesişimlerinin ortalaması),
      işaret değiştiren her ızgara kenarına bir dörtgen. Köşeler doğal olarak paylaşılır.
    */
    extractMesh(opts = {}) {
      const minW = opts.minWeight ?? 0.5;
      const vs = this.voxel;
      const cellVert = new Map();
      const P = [], N = [], Cl = [];
      const cells = []; // [gx, gy, gz, signMask-bits için köşe değerleri v0,vx,vy,vz]
      const val = new Float32Array(8), wt = new Float32Array(8), rgbs = new Float32Array(24);
      const nb = new Array(8);
      const CORN = [[0, 0, 0], [1, 0, 0], [0, 1, 0], [1, 1, 0], [0, 0, 1], [1, 0, 1], [0, 1, 1], [1, 1, 1]];
      const EDGES = [[0, 1], [2, 3], [4, 5], [6, 7], [0, 2], [1, 3], [4, 6], [5, 7], [0, 4], [1, 5], [2, 6], [3, 7]];
      // Artımlı (önizleme) kip: opts.blocks verilirse yalnızca o bloklar; yüz bağlantısı için −x/−y/−z
      // komşu blokların yalnızca sınır katmanındaki hücreleri de köşe üretir (yüz üretmez).
      let work;
      const own = opts.blocks ? new Set(opts.blocks) : null;
      if (own) {
        const m = new Map();
        for (const b of own) {
          m.set(b, null);
          for (let c = 1; c < 8; c++) {
            const dx = -(c & 1), dy = -((c >> 1) & 1), dz = -((c >> 2) & 1);
            const n2 = this._block(b.bx + dx, b.by + dy, b.bz + dz, false);
            if (n2 && !own.has(n2)) { const prev = m.get(n2); m.set(n2, prev === undefined ? [[dx, dy, dz]] : prev ? prev.concat([[dx, dy, dz]]) : null); }
          }
        }
        work = m;
      } else work = new Map([...this.blocks.values()].map((b) => [b, null]));
      const W8 = opts.weights ? [] : null;
      const cellOwner = [], triOwner = own ? [] : null;
      for (const [b, edgeOnly] of work) {
        // komşu bloklar (+x, +y, +z birleşimleri)
        for (let c = 0; c < 8; c++) nb[c] = c === 0 ? b : this._block(b.bx + (c & 1), b.by + ((c >> 1) & 1), b.bz + ((c >> 2) & 1), false);
        const isOwn = !own || own.has(b);
        for (let z = 0; z < B; z++) for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
          if (edgeOnly && !edgeOnly.some(([dx, dy, dz]) => (!dx || x === B - 1) && (!dy || y === B - 1) && (!dz || z === B - 1))) continue;
          let ok = true, neg = 0;
          for (let c = 0; c < 8 && ok; c++) {
            let X = x + CORN[c][0], Y = y + CORN[c][1], Z = z + CORN[c][2], s = 0;
            if (X === B) { X = 0; s |= 1; } if (Y === B) { Y = 0; s |= 2; } if (Z === B) { Z = 0; s |= 4; }
            const bb = nb[s];
            if (!bb) { ok = false; break; }
            const i = (Z * B + Y) * B + X;
            const w = bb.w[i], t = bb.t[i];
            if (w < minW || t >= 0.999 || t <= -0.999) { ok = false; break; }
            val[c] = t; wt[c] = w;
            rgbs[c * 3] = bb.rgb[i * 3]; rgbs[c * 3 + 1] = bb.rgb[i * 3 + 1]; rgbs[c * 3 + 2] = bb.rgb[i * 3 + 2];
            if (t < 0) neg++;
          }
          if (!ok || neg === 0 || neg === 8) continue;
          // köşe konumu: işaret değiştiren kenarlardaki sıfır geçişlerinin ortalaması
          let sx = 0, sy = 0, sz = 0, cnt = 0, r = 0, g = 0, bl = 0;
          for (const [a, c] of EDGES) {
            const va = val[a], vc = val[c];
            if ((va < 0) === (vc < 0)) continue;
            const t = va / (va - vc);
            sx += CORN[a][0] + (CORN[c][0] - CORN[a][0]) * t;
            sy += CORN[a][1] + (CORN[c][1] - CORN[a][1]) * t;
            sz += CORN[a][2] + (CORN[c][2] - CORN[a][2]) * t;
            r += rgbs[a * 3] * (1 - t) + rgbs[c * 3] * t;
            g += rgbs[a * 3 + 1] * (1 - t) + rgbs[c * 3 + 1] * t;
            bl += rgbs[a * 3 + 2] * (1 - t) + rgbs[c * 3 + 2] * t;
            cnt++;
          }
          const gx = b.bx * B + x, gy = b.by * B + y, gz = b.bz * B + z;
          // normal: TSDF gradyanı (boş alana, yani kameraya doğru)
          let nxg = (val[1] + val[3] + val[5] + val[7]) - (val[0] + val[2] + val[4] + val[6]);
          let nyg = (val[2] + val[3] + val[6] + val[7]) - (val[0] + val[1] + val[4] + val[5]);
          let nzg = (val[4] + val[5] + val[6] + val[7]) - (val[0] + val[1] + val[2] + val[3]);
          const nl = Math.hypot(nxg, nyg, nzg) || 1;
          cellVert.set(key3(gx, gy, gz), P.length / 3);
          P.push((gx + 0.5 + sx / cnt) * vs, (gy + 0.5 + sy / cnt) * vs, (gz + 0.5 + sz / cnt) * vs);
          N.push(nxg / nl, nyg / nl, nzg / nl);
          Cl.push(r / cnt, g / cnt, bl / cnt);
          if (W8) W8.push(Math.min(wt[0], wt[1], wt[2], wt[3], wt[4], wt[5], wt[6], wt[7]));
          if (isOwn) { cells.push(gx, gy, gz, val[0], val[1], val[2], val[4]); if (own) cellOwner.push(b); }
        }
      }
      // Yüzler: hücrenin alt köşesinden çıkan +x, +y, +z kenarları
      const I = [];
      const get = (x, y, z) => cellVert.get(key3(x, y, z));
      const quad = (a, b, c, d, axis, positive) => {
        if (a === undefined || b === undefined || c === undefined || d === undefined) return;
        // yönelim: yüz normali gradyanla (boş alana doğru) aynı yönde olsun
        const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
        const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
        const wx = P[c * 3] - ax, wy = P[c * 3 + 1] - ay, wz = P[c * 3 + 2] - az;
        const cr = [uy * wz - uz * wy, uz * wx - ux * wz, ux * wy - uy * wx][axis];
        if ((cr > 0) === positive) I.push(a, b, c, a, c, d); else I.push(a, c, b, a, d, c);
        if (triOwner) triOwner.push(curOwner, curOwner);
      };
      let curOwner = null;
      for (let k = 0; k < cells.length; k += 7) {
        if (triOwner) curOwner = cellOwner[k / 7];
        const gx = cells[k], gy = cells[k + 1], gz = cells[k + 2], v0 = cells[k + 3], vx = cells[k + 4], vy = cells[k + 5], vz = cells[k + 6];
        // +x kenarı: (gx,gy,gz)-(gx+1,gy,gz); paylaşan hücreler y,z yönünde -1
        if ((v0 < 0) !== (vx < 0)) quad(get(gx, gy, gz), get(gx, gy - 1, gz), get(gx, gy - 1, gz - 1), get(gx, gy, gz - 1), 0, vx > v0);
        if ((v0 < 0) !== (vy < 0)) quad(get(gx, gy, gz), get(gx, gy, gz - 1), get(gx - 1, gy, gz - 1), get(gx - 1, gy, gz), 1, vy > v0);
        if ((v0 < 0) !== (vz < 0)) quad(get(gx, gy, gz), get(gx - 1, gy, gz), get(gx - 1, gy - 1, gz), get(gx, gy - 1, gz), 2, vz > v0);
      }
      let mesh = {
        pos: Float32Array.from(P), nor: Float32Array.from(N),
        col: Uint8Array.from(Cl, (c) => Math.max(0, Math.min(255, Math.round(c)))),
        idx: Uint32Array.from(I), vcount: P.length / 3, tcount: I.length / 3,
      };
      if (W8) mesh.wgt = Float32Array.from(W8);
      if (triOwner) mesh.triOwner = triOwner;
      if (opts.clean !== false && !own) mesh = removeSmallComponents(mesh, opts.minComponent);
      return mesh;
    }

    // Canlı önizleme mesh'i: blok başına parça önbelleği; yalnızca son çağrıdan beri değişen bloklar
    // (ve köşe/yüz paylaşan −x/−y/−z komşuları) yeniden mesh'lenir. Renk: kamera; az gözlenen yüzey turuncu.
    previewMesh(opts = {}) {
      if (!this._chunks) this._chunks = new Map();
      const dirty = this._dirty || new Set();
      const redo = new Set();
      for (const b of dirty) {
        redo.add(b);
        for (let c = 1; c < 8; c++) { const n2 = this._block(b.bx - (c & 1), b.by - ((c >> 1) & 1), b.bz - ((c >> 2) & 1), false); if (n2) redo.add(n2); }
      }
      this._dirty = new Set();
      const good = opts.goodWeight || 1.2;
      for (const b of redo) this._chunks.delete(b);
      if (redo.size) {
        const m = this.extractMesh({ blocks: [...redo], clean: false, weights: true, minWeight: opts.minWeight ?? 0.5 });
        // üçgenleri sahip bloğa göre grupla; her grup kendi köşe dizisini alır
        const groups = new Map();
        for (let t = 0; t < m.tcount; t++) { const o = m.triOwner[t]; let g = groups.get(o); if (!g) groups.set(o, (g = [])); g.push(t); }
        const map = new Int32Array(m.vcount).fill(-1);
        for (const [blk, tris] of groups) {
          let nv = 0; const order = [];
          for (const t of tris) for (let k = 0; k < 3; k++) { const v = m.idx[t * 3 + k]; if (map[v] < 0) { map[v] = nv++; order.push(v); } }
          const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), col = new Uint8Array(nv * 3), idx = new Uint32Array(tris.length * 3);
          for (let j = 0; j < nv; j++) {
            const i = order[j];
            for (let k = 0; k < 3; k++) { pos[j * 3 + k] = m.pos[i * 3 + k]; nor[j * 3 + k] = m.nor[i * 3 + k]; }
            // güven: az gözlenen yüzey turuncuya karışır
            const f = Math.max(0, Math.min(1, (m.wgt[i] - 0.5) / (good - 0.5)));
            const r0 = m.col[i * 3], g0 = m.col[i * 3 + 1], b0 = m.col[i * 3 + 2];
            const lit = r0 + g0 + b0 > 15;
            col[j * 3] = (lit ? r0 : 190) * f + 255 * (1 - f); col[j * 3 + 1] = (lit ? g0 : 200) * f + 140 * (1 - f); col[j * 3 + 2] = (lit ? b0 : 215) * f + 30 * (1 - f);
          }
          tris.forEach((t, q) => { for (let k = 0; k < 3; k++) idx[q * 3 + k] = map[m.idx[t * 3 + k]]; });
          for (const v of order) map[v] = -1;
          this._chunks.set(blk, { pos, nor, col, idx });
        }
      }
      let nv = 0, ni = 0;
      for (const c of this._chunks.values()) { nv += c.pos.length / 3; ni += c.idx.length; }
      const pos = new Float32Array(nv * 3), nor = new Float32Array(nv * 3), col = new Uint8Array(nv * 3), idx = new Uint32Array(ni);
      let ov = 0, oi = 0;
      for (const c of this._chunks.values()) {
        pos.set(c.pos, ov * 3); nor.set(c.nor, ov * 3); col.set(c.col, ov * 3);
        for (let i = 0; i < c.idx.length; i++) idx[oi + i] = c.idx[i] + ov;
        ov += c.pos.length / 3; oi += c.idx.length;
      }
      return { pos, nor, col, idx, vcount: nv, tcount: ni / 3, remeshed: redo.size };
    }
  }

  // Bağlantısız küçük parçaları (uçuşan gürültü) at
  function removeSmallComponents(mesh, minVerts) {
    const n = mesh.vcount, par = new Int32Array(n);
    for (let i = 0; i < n; i++) par[i] = i;
    const find = (a) => { while (par[a] !== a) { par[a] = par[par[a]]; a = par[a]; } return a; };
    const I = mesh.idx;
    for (let t = 0; t < I.length; t += 3) {
      const a = find(I[t]), b = find(I[t + 1]), c = find(I[t + 2]);
      if (a !== b) par[a] = b;
      const bb = find(b);
      if (find(c) !== bb) par[find(c)] = bb;
    }
    const size = new Map();
    for (let i = 0; i < n; i++) { const r = find(i); size.set(r, (size.get(r) || 0) + 1); }
    let largest = 0; for (const s of size.values()) if (s > largest) largest = s;
    const thr = minVerts ?? Math.min(400, Math.max(30, largest * 0.01));
    const remap = new Int32Array(n).fill(-1);
    let m = 0;
    for (let i = 0; i < n; i++) if (size.get(find(i)) >= thr) remap[i] = m++;
    const pos = new Float32Array(m * 3), nor = new Float32Array(m * 3), col = new Uint8Array(m * 3);
    for (let i = 0; i < n; i++) {
      const j = remap[i]; if (j < 0) continue;
      for (let k = 0; k < 3; k++) { pos[j * 3 + k] = mesh.pos[i * 3 + k]; nor[j * 3 + k] = mesh.nor[i * 3 + k]; col[j * 3 + k] = mesh.col[i * 3 + k]; }
    }
    const idx = [];
    for (let t = 0; t < I.length; t += 3) if (remap[I[t]] >= 0) idx.push(remap[I[t]], remap[I[t + 1]], remap[I[t + 2]]);
    return { pos, nor, col, idx: Uint32Array.from(idx), vcount: m, tcount: idx.length / 3 };
  }

  /* ================================================================
     Oda düzeni analizi (mesh + normaller, +Y yukarı)
     ================================================================ */
  function median(a) { if (!a.length) return NaN; const s = Float64Array.from(a).sort(); return s[s.length >> 1]; }
  function percentile(sorted, p) { return sorted.length ? sorted[Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)))] : 0; }

  // Değerlerin histogram tepeleri (yumuşatılmış, yerel maksimumlar) — bin genişliği h
  function histPeaks(vals, h, minCount) {
    if (!vals.length) return [];
    let lo = Infinity, hi = -Infinity;
    for (const v of vals) { if (v < lo) lo = v; if (v > hi) hi = v; }
    const n = Math.floor((hi - lo) / h) + 3, hist = new Float32Array(n);
    for (const v of vals) hist[Math.floor((v - lo) / h) + 1]++;
    const sm = new Float32Array(n);
    for (let i = 0; i < n; i++) sm[i] = (hist[i - 1] || 0) * 0.5 + hist[i] + (hist[i + 1] || 0) * 0.5;
    const peaks = [];
    for (let i = 0; i < n; i++) {
      if (sm[i] < minCount) continue;
      if (sm[i] >= (sm[i - 1] || 0) && sm[i] > (sm[i + 1] || 0)) peaks.push({ c: lo + (i - 1 + 0.5) * h, count: sm[i] });
    }
    // tepe değerini yakın noktaların medyanıyla incelt
    for (const p of peaks) {
      const near = []; for (const v of vals) if (Math.abs(v - p.c) <= h * 1.5) near.push(v);
      p.c = median(near);
      p.support = near.length;
    }
    return peaks;
  }

  function analyzeMesh(mesh, opts = {}) {
    const { pos, nor, vcount: n } = mesh;
    const vs = opts.voxel || 0.03, cell = opts.cell || 0.05;
    const perM2 = 1 / (vs * vs); // yaklaşık köşe yoğunluğu
    if (n < 500) return { ok: false, reason: "Yeterli yüzey yok. Daha uzun tara." };

    // --- 1) Zemin ve tavan: yatay yüzeylerin Y katmanları ---
    const up = [], down = [], allY = new Float32Array(n);
    for (let i = 0; i < n; i++) {
      const y = pos[i * 3 + 1], ny = nor[i * 3 + 1];
      allY[i] = y;
      if (ny > 0.85) up.push(y); else if (ny < -0.85) down.push(y);
    }
    const upPeaks = histPeaks(up, 0.02, 0.15 * perM2 * 0.02);
    if (!upPeaks.length) return { ok: false, reason: "Zemin taranmadı. Telefonu aşağı eğerek zemini tara." };
    const maxUp = Math.max(...upPeaks.map((p) => p.support));
    const floorPk = upPeaks.filter((p) => p.support >= 0.25 * maxUp).sort((a, b) => a.c - b.c)[0];
    const floorY = floorPk.c;
    const sortedY = allY.slice().sort();
    let ceilingY, ceilingDetected = false;
    const downPeaks = histPeaks(down, 0.02, 0).filter((p) => p.c > floorY + 1.8);
    if (downPeaks.length) {
      const maxDown = Math.max(...downPeaks.map((p) => p.support));
      const ck = downPeaks.filter((p) => p.support >= 0.25 * maxDown).sort((a, b) => b.c - a.c)[0];
      if (ck.support >= 0.4 * perM2) { ceilingY = ck.c; ceilingDetected = true; }
    }
    if (!ceilingDetected) ceilingY = percentile(sortedY, 0.995);
    const height = ceilingY - floorY;
    if (height < 1.0) return { ok: false, reason: "Duvarlar yeterince taranmadı." };

    // --- 2) Baskın (Manhattan) yön: duvar normallerinin 4θ ortalaması ---
    const wallIdx = [];
    for (let i = 0; i < n; i++) {
      const y = pos[i * 3 + 1];
      if (Math.abs(nor[i * 3 + 1]) < 0.3 && y > floorY + 0.25 && y < ceilingY - 0.2) wallIdx.push(i);
    }
    if (wallIdx.length < 200) return { ok: false, reason: "Duvarlar yeterince taranmadı." };
    let angle = 0;
    for (let pass = 0; pass < 3; pass++) {
      let c4 = 0, s4 = 0;
      for (const i of wallIdx) {
        const th = Math.atan2(nor[i * 3 + 2], nor[i * 3]);
        if (pass > 0) { // yalnızca eksene yakın normaller (eğik duvar/mobilya etkisini azalt)
          let d = (((th - angle) % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2);
          if (d > Math.PI / 4) d -= Math.PI / 2;
          if (Math.abs(d) > (pass === 1 ? 0.25 : 0.12)) continue;
        }
        c4 += Math.cos(4 * th); s4 += Math.sin(4 * th);
      }
      angle = Math.atan2(s4, c4) / 4;
    }
    const ca = Math.cos(angle), sa = Math.sin(angle);
    const toU = (x, z) => x * ca + z * sa, toV = (x, z) => -x * sa + z * ca;
    const toX = (u, v) => u * ca - v * sa, toZ = (u, v) => u * sa + v * ca;

    // --- 3) Duvar düzlemleri: eksene dik normalli noktaların konum tepeleri ---
    const uVals = [], vVals = [], uSign = [], vSign = [];
    for (const i of wallIdx) {
      const x = pos[i * 3], z = pos[i * 3 + 2], nu = toU(nor[i * 3], nor[i * 3 + 2]), nv = toV(nor[i * 3], nor[i * 3 + 2]);
      if (Math.abs(nu) > 0.9) { uVals.push(toU(x, z)); uSign.push(nu); }
      else if (Math.abs(nv) > 0.9) { vVals.push(toV(x, z)); vSign.push(nv); }
    }
    const minPlane = 0.25 * perM2 * 0.02 * 3; // ~0.25 m² duvar
    const planes = (vals, signs) => {
      const pk = histPeaks(vals, 0.02, minPlane);
      for (const p of pk) { let s = 0; vals.forEach((v, k) => { if (Math.abs(v - p.c) < 0.04) s += signs[k]; }); p.normal = Math.sign(s) || 1; }
      // 10 cm içindeki tepelerden güçlü olanı tut
      pk.sort((a, b) => b.support - a.support);
      const out = [];
      for (const p of pk) if (!out.some((q) => Math.abs(q.c - p.c) < 0.1 && q.normal === p.normal)) out.push(p);
      return out;
    };
    const planesU = planes(uVals, uSign), planesV = planes(vVals, vSign);

    // --- 4) Izgaralar ---
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const i of wallIdx) {
      const u = toU(pos[i * 3], pos[i * 3 + 2]), v = toV(pos[i * 3], pos[i * 3 + 2]);
      if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const traj = (opts.trajectory || []).map(([x, z]) => [toU(x, z), toV(x, z)]);
    u0 -= 0.6; v0 -= 0.6; u1 += 0.6; v1 += 0.6;
    const GW = Math.min(1600, Math.ceil((u1 - u0) / cell)), GH = Math.min(1600, Math.ceil((v1 - v0) / cell));
    const NG = GW * GH;
    const cellOf = (u, v) => { const gx = Math.floor((u - u0) / cell), gy = Math.floor((v - v0) / cell); return gx >= 0 && gx < GW && gy >= 0 && gy < GH ? gy * GW + gx : -1; };
    // Dikey yüzey profili: hücre başına 32 yükseklik kutusunun bit maskesi (zeminden tavana)
    const HB = Math.max(0.08, (ceilingY - floorY) / 32);
    const hbin = (h) => Math.max(0, Math.min(31, Math.floor(h / HB)));
    const bits = (h0, h1) => { let m = 0; for (let k = hbin(h0); k <= hbin(h1); k++) m |= 1 << k; return m >>> 0; };
    const hmask = new Uint32Array(NG);
    // Üç bant: orta (zemin+0.3…+1.9 m; ötesi kanıtı), yüksek (zemin+1.1…+2.0; alçak mobilyanın üstü) ve
    // üst (tavanın 10–55 cm altı). Duvarlar tavana kadar uzanır; dolap/kapı/mobilya genelde uzanmaz →
    // üst bant odanın gerçek kabuğudur (RoomPlan'ın Z-dilimlerine benzer). Tavan yoksa yüksek bant.
    const obst = new Uint16Array(NG), obstHigh = new Uint16Array(NG), obstUp = new Uint16Array(NG);
    const midLo = floorY + 0.3, midHi = Math.min(floorY + 1.9, ceilingY - 0.15);
    const hiLo = floorY + 1.1, hiHi = Math.min(floorY + 2.0, ceilingY - 0.1);
    const upLo = ceilingY - 0.55, upHi = ceilingY - 0.1;
    let nHigh = 0, nUp = 0;
    for (let i = 0; i < n; i++) {
      const y = pos[i * 3 + 1];
      if (Math.abs(nor[i * 3 + 1]) > 0.5 || y < floorY + 0.05 || y > ceilingY - 0.03) continue;
      const k = cellOf(toU(pos[i * 3], pos[i * 3 + 2]), toV(pos[i * 3], pos[i * 3 + 2]));
      if (k < 0) continue;
      hmask[k] |= 1 << hbin(y - floorY);
      if (y > midLo && y < midHi && obst[k] < 65535) obst[k]++;
      if (y > hiLo && y < hiHi && obstHigh[k] < 65535) { obstHigh[k]++; nHigh++; }
      if (ceilingDetected && y > upLo && y < upHi && obstUp[k] < 65535) { obstUp[k]++; nUp++; }
    }
    const useUp = nUp > 0.3 * nHigh * ((upHi - upLo) / Math.max(0.1, hiHi - hiLo));
    // Kabuk = üst bant ∪ yüksek bant. Gerçek sensörde tavana yakın duvar az görülür (üst bant delikli);
    // yüksek bantta ise pencere ve kapı delik bırakır, üst bant (lento, pencere üstü) onları kapatır.
    // Mobilya ayıklama: hücredeki dikey yüzeyin tepesi, duvarların görünen tepesinden belirgin alçaksa
    // (bölme, raf, monitör, dolap) ve üst bantta görünmüyorsa duvar değildir.
    const ctop = new Float32Array(NG);
    for (let k = 0; k < NG; k++) if (hmask[k]) ctop[k] = (31 - Math.clz32(hmask[k]) + 1) * HB;
    // Odanın iç merkezi (yürüyüş yolu, yoksa zemin) — "arka" yönü buradan dışarı doğrudur
    let mcu = 0, mcv = 0, mcn = 0;
    for (const [u, v] of traj) { mcu += u; mcv += v; mcn++; }
    if (!mcn) for (let i = 0; i < n; i += 7) if (nor[i * 3 + 1] > 0.85 && Math.abs(pos[i * 3 + 1] - floorY) < 0.05) { mcu += toU(pos[i * 3], pos[i * 3 + 2]); mcv += toV(pos[i * 3], pos[i * 3 + 2]); mcn++; }
    if (mcn) { mcu /= mcn; mcv /= mcn; }
    const shellFull = new Uint8Array(NG), shellTall = new Uint8Array(NG);
    let wallTop = 0, removed = 0;
    for (let k = 0; k < NG; k++) if (obstUp[k] >= 2 || obstHigh[k] >= 2 || obst[k] >= 3) { shellFull[k] = shellTall[k] = 1; wallTop = Math.max(wallTop, ctop[k]); }
    if (mcn) for (let k = 0; k < NG; k++) {
      if (!shellFull[k] || obstUp[k] >= 2) continue;
      const gx = k % GW, gy = (k - gx) / GW, cu = u0 + (gx + 0.5) * cell, cv = v0 + (gy + 0.5) * cell;
      let du = cu - mcu, dv = cv - mcv; const L = Math.hypot(du, dv); if (L < 0.3) continue; du /= L; dv /= L;
      for (let s2 = 0.1; s2 <= 2.5; s2 += cell) {
        const j = cellOf(cu + du * s2, cv + dv * s2);
        if (j >= 0 && shellFull[j] && ctop[j] >= ctop[k] + 0.25) { shellTall[k] = 0; removed++; break; }
      }
    }
    if (opts.debug) opts.debug.grids = { GW, GH, isObst: shellTall, hmask, HB, obstUp, obstHigh, nUp, nHigh, useUp, wallTop };
    // Engellere uzaklık (8-komşu chamfer, hücre cinsinden)
    const distOf = (isObst) => {
    const dist = new Float32Array(NG);
    for (let k = 0; k < NG; k++) dist[k] = isObst[k] ? 0 : 1e9;
    for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
      const k = y * GW + x; let d = dist[k];
      if (x > 0) d = Math.min(d, dist[k - 1] + 1);
      if (y > 0) { d = Math.min(d, dist[k - GW] + 1); if (x > 0) d = Math.min(d, dist[k - GW - 1] + Math.SQRT2); if (x < GW - 1) d = Math.min(d, dist[k - GW + 1] + Math.SQRT2); }
      dist[k] = d;
    }
    for (let y = GH - 1; y >= 0; y--) for (let x = GW - 1; x >= 0; x--) {
      const k = y * GW + x; let d = dist[k];
      if (x < GW - 1) d = Math.min(d, dist[k + 1] + 1);
      if (y < GH - 1) { d = Math.min(d, dist[k + GW] + 1); if (x < GW - 1) d = Math.min(d, dist[k + GW + 1] + Math.SQRT2); if (x > 0) d = Math.min(d, dist[k + GW - 1] + Math.SQRT2); }
      dist[k] = d;
    }
    return dist;
    };
    const distTall = distOf(shellTall);
    let dist = distTall, distFull = null;

    // --- 5) Odalar: engeller R kadar şişirilir (kapıları kapatır) → serbest bölgenin her bileşeni bir oda adayı ---
    const trajHits = new Uint32Array(NG), floorHits = new Uint32Array(NG);
    for (const [u, v] of traj) { const k = cellOf(u, v); if (k >= 0) trajHits[k]++; }
    for (let i = 0; i < n; i++) if (nor[i * 3 + 1] > 0.85 && Math.abs(pos[i * 3 + 1] - floorY) < 0.05) {
      const k = cellOf(toU(pos[i * 3], pos[i * 3 + 2]), toV(pos[i * 3], pos[i * 3 + 2])); if (k >= 0) floorHits[k]++;
    }
    // Kapatma yarıçapı: 2R'ye kadar boşluklar (kapı) kapanır. Tavan bandı yoksa pencereler de bantta
    // delik bırakır → daha büyük yarıçap. Dar odalarda kademeli küçülür.
    // Kapatma yarıçapı: 2R'ye kadar boşluklar (kapı) kapanır. Oda kapanmazsa (kabukta delik) yarıçap büyür.
    const R0 = (opts.doorClose || 0.6) / cell;
    const radii = [R0, R0 * 1.2, R0 * 1.4, R0 * 1.8, R0 * 0.7, R0 * 0.5];
    let R = R0, comps = [], fallback = null, furnitureFiltered = true;
    for (let attempt = 0; attempt < radii.length * 2 && !comps.length; attempt++) {
      R = radii[attempt % radii.length];
      if (attempt === radii.length) { distFull = distOf(shellFull); dist = distFull; furnitureFiltered = false; }
      const label = new Int32Array(NG).fill(-1);
      const cand = [];
      for (let k0 = 0; k0 < NG; k0++) {
        if (label[k0] >= 0 || !(dist[k0] > R) || dist[k0] >= 1e8 || !(trajHits[k0] || floorHits[k0])) continue;
        let t = 0, f = 0, size = 0, border = false;
        const stack = [k0]; label[k0] = k0;
        while (stack.length) {
          const k = stack.pop(), x = k % GW, y = (k - x) / GW;
          t += trajHits[k]; f += floorHits[k]; size++;
          if (x === 0 || y === 0 || x === GW - 1 || y === GH - 1) border = true;
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= GW || Y >= GH) continue;
            const j = Y * GW + X; if (label[j] >= 0 || !(dist[j] > R) || dist[j] >= 1e8) continue;
            label[j] = k0; stack.push(j);
          }
        }
        cand.push({ id: k0, t, f, size, border });
      }
      // Oda: yürüyüş yolu geçen ya da zemini belirgin görülen, kapalı (ızgara kenarına değmeyen) bileşenler
      const floorMin = 1.0 * perM2; // ≥ ~1 m² görülmüş zemin
      let rooms = cand.filter((c) => !c.border && c.size * cell * cell > 0.2 && (c.t > 0 || c.f > floorMin));
      const mk = (c) => { const core = new Uint8Array(NG); for (let k = 0; k < NG; k++) if (label[k] === c.id) core[k] = 1; return Object.assign(c, { core, R }); };
      if (!rooms.length && !fallback) { // kapanmayan oda: en iyi aday (yol öncelikli) — son çare
        const best = cand.sort((p, q) => (q.t * 1e6 + q.f) - (p.t * 1e6 + p.f))[0];
        if (best) fallback = Object.assign(mk(best), { dist, furnitureFiltered });
      }
      comps = rooms.map(mk);
    }
    if (!comps.length && fallback) { comps = [fallback]; R = fallback.R; dist = fallback.dist; furnitureFiltered = fallback.furnitureFiltered; }
    if (!comps.length) return { ok: false, reason: "Oda iç alanı bulunamadı. Duvarları daha bütün tara." };

    // --- 6–7) Her oda: kontur → duvar çizgileri → poligon → duvarlar ve açıklıklar ---
    const offset = R * cell + cell * 0.5;
    const supportMask = (u, v) => {
      const gx = Math.floor((u - u0) / cell), gy = Math.floor((v - v0) / cell); let m = 0;
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = gx + dx, Y = gy + dy; if (X >= 0 && Y >= 0 && X < GW && Y < GH) m |= hmask[Y * GW + X];
      }
      return m >>> 0;
    };
    const beyond = (u, v, ou, ov) => { // duvar hattının ötesinde (0.3–4 m) yüzey görüldü mü?
      for (let s = 0.3; s < 4; s += cell) { const k = cellOf(u + ou * s, v + ov * s); if (k >= 0 && obst[k] >= 1) return true; }
      return false;
    };
    const H = ceilingY - floorY;
    const MID = bits(1.0, Math.min(1.6, H - 0.2)), LOW = bits(0.2, 0.75), TOP = H > 2.25 ? bits(2.1, H - 0.08) : 0;
    const popc = (x) => { x >>>= 0; let c = 0; while (x) { x &= x - 1; c++; } return c; };
    const nMid = popc(MID);
    const fcellsAll = new Set();
    for (let i = 0; i < n; i++) if (nor[i * 3 + 1] > 0.85 && Math.abs(pos[i * 3 + 1] - floorY) < 0.04) fcellsAll.add(cellOf(toU(pos[i * 3], pos[i * 3 + 2]), toV(pos[i * 3], pos[i * 3 + 2])));

    const roomsOut = [];
    for (const comp of comps) {
      const core = comp.core;
      // mobilya delikleri: dışarıdan erişilemeyen hücreler de bu odaya aittir
      const outside = new Uint8Array(NG), st = [];
      const seedOut = (k) => { if (!core[k] && !outside[k]) { outside[k] = 1; st.push(k); } };
      for (let x = 0; x < GW; x++) { seedOut(x); seedOut((GH - 1) * GW + x); }
      for (let y = 0; y < GH; y++) { seedOut(y * GW); seedOut(y * GW + GW - 1); }
      while (st.length) {
        const k = st.pop(), x = k % GW, y = (k - x) / GW;
        for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
          const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= GW || Y >= GH) continue;
          const j = Y * GW + X; if (core[j] || outside[j]) continue; outside[j] = 1; st.push(j);
        }
      }
      for (let k = 0; k < NG; k++) if (!outside[k]) core[k] = 1;
      let loop = traceOuter(core, GW, GH);
      if (!loop || loop.length < 4) continue;
      loop = loop.map(([x, y]) => [u0 + x * cell, v0 + y * cell]);
      const lines = buildWallLines(simplifyClosed(loop, 0.07), offset, planesU, planesV, opts.snap ?? 0.18);
      let polyUV = cleanPolygon(linesToPolygon(lines), 0.2);
      if (polyUV.length < 3) continue;
      polyUV = bridgeNotches(polyUV, (u, v) => supportMask(u, v) !== 0, cell);
      if (polyUV.length < 3) continue;
      // Yarık temizliği: kaydırılan duvar çizgileri ince bir engelin iki yanında üst üste binebilir →
      // poligonu ızgaraya bas, küçük kapama (r≈15 cm) uygula; alan belirgin değişirse duvarları yeniden kur.
      {
        const fine = rasterPolygon(polyUV, u0, v0, cell, GW, GH);
        const closed = morphClose(fine, GW, GH, Math.max(2, Math.round(0.15 / cell)));
        let a0 = 0, a1 = 0; for (let k = 0; k < NG; k++) { a0 += fine[k]; a1 += closed[k]; }
        if ((a1 - a0) * cell * cell > 0.08) {
          let lp = traceOuter(closed, GW, GH);
          if (lp && lp.length >= 4) {
            lp = lp.map(([x, y]) => [u0 + x * cell, v0 + y * cell]);
            const p2 = cleanPolygon(linesToPolygon(buildWallLines(simplifyClosed(lp, 0.07), 0, planesU, planesV, opts.snap ?? 0.18)), 0.2);
            if (p2.length >= 3) polyUV = bridgeNotches(p2, (u, v) => supportMask(u, v) !== 0, cell);
          }
        }
      }

      const walls = [];
      let area = 0, perimeter = 0;
      for (let i = 0; i < polyUV.length; i++) {
        const a = polyUV[i], b = polyUV[(i + 1) % polyUV.length];
        area += a[0] * b[1] - b[0] * a[1];
        const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
        perimeter += len;
        const du = (b[0] - a[0]) / len, dv = (b[1] - a[1]) / len, ou = dv, ov = -du; // dış normal (CCW)
        // Duvar hattı boyunca 5 cm'de bir dikey profil: duvar / denizlik(pencere) / zeminden açık
        const step = 0.05, samples = [];
        for (let s = step / 2; s < len; s += step) {
          const u = a[0] + du * s, v = a[1] + dv * s, m = supportMask(u, v);
          const midFill = popc(m & MID) / Math.max(1, nMid);
          const state = midFill >= 0.4 ? "wall" : (m & LOW) ? "win" : "open";
          samples.push({ s, m, state, midFill });
        }
        const openings = [];
        for (let i0 = 0; i0 < samples.length;) {
          if (samples[i0].state === "wall") { i0++; continue; }
          let i1 = i0; while (i1 + 1 < samples.length && samples[i1 + 1].state !== "wall") i1++;
          const run = samples.slice(i0, i1 + 1);
          // destek penceresi (±1 hücre) boşluğu her yandan ~1 hücre daraltır
          const from = Math.max(0, run[0].s - step / 2 - cell), to = Math.min(len, run[run.length - 1].s + step / 2 + cell), width = to - from;
          const nWin = run.filter((x) => x.state === "win").length;
          const lintel = TOP ? run.filter((x) => x.m & TOP).length / run.length : 0;
          let seen = false;
          for (let k = 0; k < run.length && !seen; k += 2) seen = beyond(a[0] + du * run[k].s, a[1] + dv * run[k].s, ou, ov);
          const hi = (m) => { for (let k = 31; k >= 0; k--) if (m & (1 << k)) return (k + 1) * HB; return 0; };
          const lo = (m, from) => { for (let k = hbin(from); k < 32; k++) if (m & (1 << k)) return k * HB; return H; };
          const med = (arr) => { const s2 = arr.slice().sort((p, q) => p - q); return s2[s2.length >> 1]; };
          const sill = med(run.map((x) => { let top = 0; for (let k = 0; k <= hbin(0.95); k++) if (x.m & (1 << k)) top = (k + 1) * HB; return top; }));
          const head = med(run.map((x) => lo(x.m, 1.65)));
          let kind = null;
          // Pencere: alt denizlik + üst lento (ya da camdan ötesi) + orta bant baştan sona boş. Kısmi
          // boşluk tarama deliğidir → "görünmeyen" (iddia yerine belirsizlik).
          const empty = run.filter((x) => x.midFill === 0).length / run.length;
          if (opts.debug && opts.debug.op) opts.debug.op.push({ nWin, n: run.length, width, lintel, seen, empty, sill, head });
          if (nWin > run.length * 0.5) {
            if (width >= 0.5 && (lintel > 0.4 || seen) && empty > 0.8 && head - sill >= 0.6) kind = "pencere";
            else if (width >= 0.5) kind = "görünmeyen";
          }
          else if (width >= 0.5) {
            // Kapı: üstte lento + içinden ötesi görülüyor. Lento var ama ötesi görünmüyorsa genelde
            // duvarın önünde uzun bir mobilya (dolap) vardır → "görünmeyen".
            if (seen && lintel > 0.4 && width <= 1.6) kind = "kapı";
            else if (seen) kind = "açıklık";
            else kind = "görünmeyen";
          }
          if (kind) openings.push({ from, to, width, kind, sill: kind === "pencere" ? sill : 0, head: kind === "görünmeyen" ? H : Math.min(H, head) });
          i0 = i1 + 1;
        }
        walls.push({ a: [toX(a[0], a[1]), toZ(a[0], a[1])], b: [toX(b[0], b[1]), toZ(b[0], b[1])], aUV: a, bUV: b, length: len, axisAligned: Math.abs(du) < 1e-6 || Math.abs(dv) < 1e-6, openings });
      }
      area = Math.abs(area) / 2;
      if (area < 1) continue;
      let pu0 = Infinity, pu1 = -Infinity, pv0 = Infinity, pv1 = -Infinity;
      for (const [u, v] of polyUV) { pu0 = Math.min(pu0, u); pu1 = Math.max(pu1, u); pv0 = Math.min(pv0, v); pv1 = Math.max(pv1, v); }
      let seenFloor = 0; for (let k = 0; k < NG; k++) if (core[k] && fcellsAll.has(k)) seenFloor++;
      const count = (kd) => walls.reduce((c, w) => c + w.openings.filter((o) => o.kind === kd).length, 0);
      roomsOut.push({
        polygon: polyUV.map(([u, v]) => [toX(u, v), toZ(u, v)]), polygonUV: polyUV, walls,
        area, perimeter, volume: area * H, wallArea: perimeter * H,
        netWallArea: perimeter * H - walls.reduce((s2, w) => s2 + w.openings.filter((o) => o.kind !== "görünmeyen").reduce((t, o) => t + o.width * (o.head - o.sill), 0), 0),
        length: Math.max(pu1 - pu0, pv1 - pv0), width: Math.min(pu1 - pu0, pv1 - pv0),
        closed: !comp.border, scannedFloorArea: seenFloor * cell * cell, visits: comp.t,
        doors: count("kapı"), windows: count("pencere"), passages: count("açıklık"),
      });
    }
    if (!roomsOut.length) return { ok: false, reason: "Oda sınırı çıkarılamadı." };
    roomsOut.sort((p, q) => q.area - p.area);
    roomsOut.forEach((r, i) => (r.name = "Oda " + (i + 1)));
    // Fiziksel açıklık sayısı: iki odanın ortak kapısı bir kez sayılır
    const uniq = { "kapı": [], "pencere": [], "açıklık": [] };
    for (const r of roomsOut) for (const w of r.walls) for (const o of w.openings) {
      if (!uniq[o.kind]) continue;
      const l = w.length, t = (o.from + o.to) / 2 / l, c = [w.a[0] + (w.b[0] - w.a[0]) * t, w.a[1] + (w.b[1] - w.a[1]) * t];
      if (!uniq[o.kind].some((q) => Math.hypot(q[0] - c[0], q[1] - c[1]) < 0.35)) uniq[o.kind].push(c);
    }
    const counts = { doors: uniq["kapı"].length, windows: uniq["pencere"].length, passages: uniq["açıklık"].length };
    const main = roomsOut[0];
    return Object.assign({}, main, {
      ok: true, floorY, ceilingY, ceilingDetected, height: H, angle,
      rooms: roomsOut, counts, totalArea: roomsOut.reduce((s2, r) => s2 + r.area, 0),
      shellBand: useUp ? "üst+yüksek" : "yüksek", closeRadius: R * cell, furnitureFiltered, wallTop,
      planes: { u: planesU.length, v: planesV.length },
      grid: { GW, GH, cell, u0, v0 },
    });
  }

  // İkili ızgaranın dış sınırı (bölge solda, CCW), kafes köşeleri olarak
  function traceOuter(g, W, H) {
    const at = (x, y) => x >= 0 && y >= 0 && x < W && y < H && g[y * W + x] === 1;
    const out = new Map(); // "x,y" → [[x2,y2], ...]
    const add = (x1, y1, x2, y2) => { const k = x1 + "," + y1; if (!out.has(k)) out.set(k, []); out.get(k).push([x2, y2]); };
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      if (!at(x, y)) continue;
      if (!at(x, y - 1)) add(x, y, x + 1, y);
      if (!at(x + 1, y)) add(x + 1, y, x + 1, y + 1);
      if (!at(x, y + 1)) add(x + 1, y + 1, x, y + 1);
      if (!at(x - 1, y)) add(x, y + 1, x, y);
    }
    let best = null, bestArea = 0;
    const used = new Set();
    for (const [k0, list0] of out) {
      for (let e0 = 0; e0 < list0.length; e0++) {
        if (used.has(k0 + ">" + e0)) continue;
        const loop = [];
        let k = k0, e = e0, prev = null, guard = 0;
        while (guard++ < 1e6) {
          used.add(k + ">" + e);
          const [x, y] = k.split(",").map(Number);
          loop.push([x, y]);
          const [nx, ny] = out.get(k)[e];
          const nk = nx + "," + ny;
          if (nk === k0 && loop.length > 2) break;
          const cand = out.get(nk) || [];
          // eyer noktasında sola dönüşü seç (bölge solda kalır)
          let pick = -1;
          const dx = nx - x, dy = ny - y;
          for (let i = 0; i < cand.length; i++) {
            if (used.has(nk + ">" + i)) continue;
            const ex = cand[i][0] - nx, ey = cand[i][1] - ny;
            const cross = dx * ey - dy * ex;
            if (pick < 0 || cross > 0) pick = i;
          }
          if (pick < 0) break;
          prev = k; k = nk; e = pick;
        }
        let a = 0;
        for (let i = 0; i < loop.length; i++) { const p = loop[i], q = loop[(i + 1) % loop.length]; a += p[0] * q[1] - q[0] * p[1]; }
        if (a > bestArea) { bestArea = a; best = loop; }
      }
    }
    return best;
  }

  // Kapalı çokgen için Douglas–Peucker
  function simplifyClosed(pts, eps) {
    // aynı doğrudaki ardışık noktaları at
    const clean = [];
    for (let i = 0; i < pts.length; i++) {
      const p = pts[(i - 1 + pts.length) % pts.length], c = pts[i], n = pts[(i + 1) % pts.length];
      if (Math.abs((c[0] - p[0]) * (n[1] - c[1]) - (c[1] - p[1]) * (n[0] - c[0])) > 1e-9) clean.push(c);
    }
    if (clean.length < 4) return clean;
    // en uzak iki noktadan böl
    let ia = 0, ib = 0, best = -1;
    for (let i = 0; i < clean.length; i++) {
      const d = Math.hypot(clean[i][0] - clean[0][0], clean[i][1] - clean[0][1]);
      if (d > best) { best = d; ib = i; }
    }
    const dp = (arr) => {
      if (arr.length < 3) return arr;
      const [a, b] = [arr[0], arr[arr.length - 1]];
      const L = Math.hypot(b[0] - a[0], b[1] - a[1]) || 1e-9;
      let im = -1, dm = -1;
      for (let i = 1; i < arr.length - 1; i++) {
        const d = Math.abs((b[0] - a[0]) * (a[1] - arr[i][1]) - (a[0] - arr[i][0]) * (b[1] - a[1])) / L;
        if (d > dm) { dm = d; im = i; }
      }
      if (dm <= eps) return [a, b];
      const l = dp(arr.slice(0, im + 1)), r = dp(arr.slice(im));
      return l.slice(0, -1).concat(r);
    };
    const first = clean.slice(ia, ib + 1), second = clean.slice(ib).concat([clean[0]]);
    return dp(first).slice(0, -1).concat(dp(second).slice(0, -1));
  }

  /*
    Sadeleştirilmiş iç bölge çokgeninden duvar doğruları:
    - Eksene 12°'den yakın kenarlar eksene oturtulur (Polycam "straightening"); gerçek eğik duvarlar korunur.
    - Erozyon yarıçapı kadar dışa kaydırılır ve aynı yöne bakan en yakın duvar düzlemine yapıştırılır.
    - Konkav köşelerde erozyondan doğan kısa eğik pahlar atılır.
  */
  function buildWallLines(poly, offset, planesU, planesV, snapTol) {
    const n = poly.length;
    let L = [];
    for (let i = 0; i < n; i++) {
      const a = poly[i], b = poly[(i + 1) % n];
      const du = b[0] - a[0], dv = b[1] - a[1], len = Math.hypot(du, dv);
      if (len < 1e-6) continue;
      const ang = Math.atan2(dv, du);
      const tol = (12 * Math.PI) / 180;
      const nearAxis = (t) => Math.abs(Math.atan2(Math.sin(ang - t), Math.cos(ang - t))) < tol;
      if (nearAxis(0) || nearAxis(Math.PI)) L.push({ kind: "h", c: (a[1] + b[1]) / 2, dir: Math.sign(du), len, a, b }); // v sabit
      else if (nearAxis(Math.PI / 2) || nearAxis(-Math.PI / 2)) L.push({ kind: "v", c: (a[0] + b[0]) / 2, dir: Math.sign(dv), len, a, b }); // u sabit
      else L.push({ kind: "d", len, a, b });
    }
    const mergePass = () => {
      let changed = true;
      while (changed && L.length > 3) {
        changed = false;
        for (let i = 0; i < L.length; i++) {
          const p = L[i], q = L[(i + 1) % L.length];
          if (p.kind !== "d" && p.kind === q.kind && p.dir === q.dir && Math.abs(p.c - q.c) < 0.12) {
            const len = p.len + q.len;
            L[i] = { kind: p.kind, dir: p.dir, c: (p.c * p.len + q.c * q.len) / len, len, a: p.a, b: q.b };
            L.splice((i + 1) % L.length, 1); changed = true; break;
          }
        }
        // iki dik eksen kenarı arasındaki kısa eğik pah (erozyon artığı)
        for (let i = 0; i < L.length && !changed; i++) {
          const p = L[(i - 1 + L.length) % L.length], d = L[i], q = L[(i + 1) % L.length];
          // (gerçek eğik duvarlar genelde bundan uzundur; kısa olanlar erozyonun yuvarlattığı köşelerdir)
          if (d.kind === "d" && d.len < offset * 2.2 && (p.kind !== "d" || q.kind !== "d")) { L.splice(i, 1); changed = true; }
        }
        // çok kısa eksen kenarları (gürültü basamakları)
        for (let i = 0; i < L.length && !changed; i++) {
          const p = L[(i - 1 + L.length) % L.length], e = L[i], q = L[(i + 1) % L.length];
          if (e.kind !== "d" && e.len < 0.12 && p.kind === q.kind && p.kind !== "d" && p.dir === q.dir) { L.splice(i, 1); changed = true; }
        }
      }
    };
    mergePass();
    // dışa kaydır + duvar düzlemine yapıştır
    for (const e of L) {
      if (e.kind === "h") {
        // yön +u ise dış normal −v (CCW); duvarın iç normali +v
        const out = e.dir > 0 ? -1 : 1;
        e.c += out * offset;
        const inward = -out;
        const cand = planesV.filter((p) => p.normal === inward && Math.abs(p.c - e.c) < snapTol).sort((p, q) => Math.abs(p.c - e.c) - Math.abs(q.c - e.c))[0];
        if (cand) { e.c = cand.c; e.snapped = true; }
      } else if (e.kind === "v") {
        const out = e.dir > 0 ? 1 : -1; // +v yönünde ilerlerken dış normal +u
        e.c += out * offset;
        const inward = -out;
        const cand = planesU.filter((p) => p.normal === inward && Math.abs(p.c - e.c) < snapTol).sort((p, q) => Math.abs(p.c - e.c) - Math.abs(q.c - e.c))[0];
        if (cand) { e.c = cand.c; e.snapped = true; }
      } else {
        const du = e.b[0] - e.a[0], dv = e.b[1] - e.a[1], l = Math.hypot(du, dv);
        const ou = dv / l, ov = -du / l;
        e.a = [e.a[0] + ou * offset, e.a[1] + ov * offset]; e.b = [e.b[0] + ou * offset, e.b[1] + ov * offset];
      }
    }
    L.forEach((e) => (e.offsetDone = true));
    // yapıştırma sonrası aynı doğruya düşen ardışık kenarları birleştir
    for (let i = 0; i < L.length && L.length > 3; i++) {
      const p = L[i], q = L[(i + 1) % L.length];
      if (p.kind !== "d" && p.kind === q.kind && p.dir === q.dir && Math.abs(p.c - q.c) < 0.03) {
        const len = p.len + q.len;
        L[i] = Object.assign({}, p, { c: (p.c * p.len + q.c * q.len) / len, len, b: q.b });
        L.splice((i + 1) % L.length, 1); i = -1;
      }
    }
    return L;
  }

  function linesToPolygon(L) {
    const line = (e) => {
      if (e.kind === "h") return { p: [0, e.c], d: [1, 0] };
      if (e.kind === "v") return { p: [e.c, 0], d: [0, 1] };
      const du = e.b[0] - e.a[0], dv = e.b[1] - e.a[1], l = Math.hypot(du, dv);
      return { p: e.a, d: [du / l, dv / l] };
    };
    const inter = (A, Bl) => {
      const den = A.d[0] * Bl.d[1] - A.d[1] * Bl.d[0];
      if (Math.abs(den) < 1e-6) return null;
      const t = ((Bl.p[0] - A.p[0]) * Bl.d[1] - (Bl.p[1] - A.p[1]) * Bl.d[0]) / den;
      return [A.p[0] + A.d[0] * t, A.p[1] + A.d[1] * t];
    };
    const out = [];
    for (let i = 0; i < L.length; i++) {
      const e = L[i], f = L[(i + 1) % L.length];
      const A = line(e), Bl = line(f);
      const x = inter(A, Bl);
      if (x) { out.push(x); continue; }
      // paralel ardışık kenarlar: geçiş noktasına dik bir bağlantı ekle
      if (e.kind === "h") { const u = (e.b[0] + f.a[0]) / 2; out.push([u, e.c], [u, f.c]); }
      else if (e.kind === "v") { const v = (e.b[1] + f.a[1]) / 2; out.push([e.c, v], [f.c, v]); }
    }
    // köşe sırası: i. köşe e_i ile e_{i+1} kesişimi → kenarlar köşeler arasında
    const res = [];
    for (const p of out) { const q = res[res.length - 1]; if (!q || Math.hypot(p[0] - q[0], p[1] - q[1]) > 0.01) res.push(p); }
    if (res.length > 1 && Math.hypot(res[0][0] - res[res.length - 1][0], res[0][1] - res[res.length - 1][1]) < 0.01) res.pop();
    // CCW garanti
    let a = 0; for (let i = 0; i < res.length; i++) { const p = res[i], q = res[(i + 1) % res.length]; a += p[0] * q[1] - q[0] * p[1]; }
    if (a < 0) res.reverse();
    return res;
  }

  // Kısa kenarları (komşuları paralel değilse) komşu doğruların kesişimine indir; doğrusal köşeleri at
  // Boşluk köprüleme: aynı duvar çizgisi üzerindeki iki köşe arasında kalan içe çentik, kenarları
  // yüzey desteği taşımıyorsa (kapatma yarıçapının açıklıklarda bıraktığı tümsek ya da ince sızıntı
  // izi) düz duvara çevrilir. Gerçek çıkıntıların (kolon, baca) yüzeyleri görüldüğü için korunur.
  function bridgeNotches(P, supported, cell) {
    let changed = true, guard = 0;
    while (changed && P.length > 4 && guard++ < 50) {
      changed = false;
      let A = 0; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; A += a[0] * b[1] - b[0] * a[1]; }
      const sgn = A > 0 ? 1 : -1; // CCW (+): iç taraf sol
      const N = P.length;
      outer: for (let i = 0; i < N; i++) for (let m = Math.min(6, N - 2); m >= 2; m--) {
        const a = P[i], b = P[(i + m) % N];
        const du = b[0] - a[0], dv = b[1] - a[1], L = Math.hypot(du, dv);
        if (L < 1e-6 || L > 2.8) continue;
        if (Math.min(Math.abs(du), Math.abs(dv)) > 0.04 * L + 0.01) continue; // eksen hizalı çizgi
        const tu = du / L, tv = dv / L, iu = -tv * sgn, iv = tu * sgn; // iç normal
        let maxIn = 0, ok = true, side = 0;
        for (let k = 1; k < m; k++) {
          const p = P[(i + k) % N], d = (p[0] - a[0]) * iu + (p[1] - a[1]) * iv, t = (p[0] - a[0]) * tu + (p[1] - a[1]) * tv;
          if (t < -0.05 || t > L + 0.05) { ok = false; break; }
          if (Math.abs(d) > 0.02) { const sd = Math.sign(d); if (side && sd !== side) { ok = false; break; } side = sd; }
          maxIn = Math.max(maxIn, Math.abs(d));
        }
        if (!ok || maxIn < 0.03) continue;
        const narrow = L < 0.3 && maxIn <= 1.6;
        if (!narrow && maxIn > 0.6) continue;
        let tot = 0, sup = 0;
        for (let k = 0; k < m; k++) {
          const p = P[(i + k) % N], q = P[(i + k + 1) % N], el = Math.hypot(q[0] - p[0], q[1] - p[1]);
          for (let s = cell / 2; s < el; s += cell) {
            const f = s / el, u = p[0] + (q[0] - p[0]) * f, v = p[1] + (q[1] - p[1]) * f;
            // çizginin kendisi değil, çentiğin iç kenarları
            if (Math.abs((u - a[0]) * iu + (v - a[1]) * iv) < cell) continue;
            tot++; if (supported(u, v)) sup++;
          }
        }
        if (!narrow && tot && sup / tot > 0.35) continue;
        const keep = [];
        for (let k = 0; k < N; k++) { const off = (k - i + N) % N; if (off === 0 || off >= m) keep.push(P[k]); }
        P = cleanPolygon(keep, 0.05); changed = true; break outer;
      }
    }
    return P;
  }
  // Poligonu hücre ızgarasına bas (hücre merkezi içerideyse 1)
  function rasterPolygon(P, u0, v0, cell, GW, GH) {
    const g = new Uint8Array(GW * GH);
    for (let y = 0; y < GH; y++) {
      const v = v0 + (y + 0.5) * cell, xs = [];
      for (let i = 0; i < P.length; i++) {
        const a = P[i], b = P[(i + 1) % P.length];
        if ((a[1] > v) !== (b[1] > v)) xs.push(a[0] + (v - a[1]) / (b[1] - a[1]) * (b[0] - a[0]));
      }
      xs.sort((p, q) => p - q);
      for (let j = 0; j + 1 < xs.length; j += 2) {
        const x0 = Math.max(0, Math.ceil((xs[j] - u0) / cell - 0.5)), x1 = Math.min(GW - 1, Math.floor((xs[j + 1] - u0) / cell - 0.5));
        for (let x = x0; x <= x1; x++) g[y * GW + x] = 1;
      }
    }
    return g;
  }
  // İkili morfolojik kapama (kare yapı elemanı yerine chamfer uzaklığı ile disk)
  function morphClose(g, GW, GH, r) {
    const dt = (src, val) => {
      const d = new Float32Array(GW * GH);
      for (let k = 0; k < d.length; k++) d[k] = src[k] === val ? 0 : 1e9;
      for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) { const k = y * GW + x; let m = d[k];
        if (x > 0) m = Math.min(m, d[k - 1] + 1); if (y > 0) { m = Math.min(m, d[k - GW] + 1); if (x > 0) m = Math.min(m, d[k - GW - 1] + 1.4142); if (x < GW - 1) m = Math.min(m, d[k - GW + 1] + 1.4142); } d[k] = m; }
      for (let y = GH - 1; y >= 0; y--) for (let x = GW - 1; x >= 0; x--) { const k = y * GW + x; let m = d[k];
        if (x < GW - 1) m = Math.min(m, d[k + 1] + 1); if (y < GH - 1) { m = Math.min(m, d[k + GW] + 1); if (x < GW - 1) m = Math.min(m, d[k + GW + 1] + 1.4142); if (x > 0) m = Math.min(m, d[k + GW - 1] + 1.4142); } d[k] = m; }
      return d;
    };
    const d1 = dt(g, 1), dil = new Uint8Array(GW * GH);
    for (let k = 0; k < dil.length; k++) dil[k] = d1[k] <= r ? 1 : 0;
    const d0 = dt(dil, 0), out = new Uint8Array(GW * GH);
    for (let k = 0; k < out.length; k++) out[k] = d0[k] > r ? 1 : 0;
    // ızgara kenarı dışarıdır
    return out;
  }
  function cleanPolygon(P, minLen) {
    P = P.slice();
    const isect = (a, b, c, d) => {
      const r = [b[0] - a[0], b[1] - a[1]], s = [d[0] - c[0], d[1] - c[1]], den = r[0] * s[1] - r[1] * s[0];
      if (Math.abs(den) < 1e-9 * Math.hypot(...r) * Math.hypot(...s)) return null;
      const t = ((c[0] - a[0]) * s[1] - (c[1] - a[1]) * s[0]) / den;
      return [a[0] + r[0] * t, a[1] + r[1] * t];
    };
    for (let guard = 0; guard < 200 && P.length > 3; guard++) {
      let changed = false;
      for (let i = 0; i < P.length && P.length > 3; i++) {
        const n = P.length, a = P[(i - 1 + n) % n], b = P[i], c = P[(i + 1) % n], d = P[(i + 2) % n];
        if (Math.hypot(c[0] - b[0], c[1] - b[1]) >= minLen) continue;
        const x = isect(a, b, c, d);
        if (!x) continue;
        P.splice(i, 1, x); P.splice((i + 1) % P.length, 1);
        changed = true; break;
      }
      for (let i = 0; i < P.length && P.length > 3 && !changed; i++) {
        const n = P.length, a = P[(i - 1 + n) % n], b = P[i], c = P[(i + 1) % n];
        const cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
        if (Math.abs(cr) < 1e-4) { P.splice(i, 1); changed = true; }
      }
      if (!changed) break;
    }
    return P;
  }

  /* ================================================================
     Dışa aktarma / içe aktarma
     ================================================================ */
  function plyHeader(comment, nv, nf, normals) {
    return "ply\nformat binary_little_endian 1.0\n" +
      (comment ? comment.split("\n").map((c) => "comment " + c + "\n").join("") : "") +
      `element vertex ${nv}\nproperty float x\nproperty float y\nproperty float z\n` +
      (normals ? "property float nx\nproperty float ny\nproperty float nz\n" : "") +
      "property uchar red\nproperty uchar green\nproperty uchar blue\n" +
      (nf ? `element face ${nf}\nproperty list uchar int vertex_indices\n` : "") + "end_header\n";
  }
  // m = {pos, col, count|vcount, [nor], [idx]}
  function writePLY(m, comment) {
    const nv = m.vcount ?? m.count, nf = m.idx ? m.idx.length / 3 : 0, hasN = !!m.nor;
    const hb = new TextEncoder().encode(plyHeader(comment, nv, nf, hasN));
    const vsz = hasN ? 27 : 15;
    const buf = new ArrayBuffer(hb.length + nv * vsz + nf * 13);
    new Uint8Array(buf).set(hb);
    const dv = new DataView(buf);
    let o = hb.length;
    for (let i = 0; i < nv; i++) {
      dv.setFloat32(o, m.pos[i * 3], true); dv.setFloat32(o + 4, m.pos[i * 3 + 1], true); dv.setFloat32(o + 8, m.pos[i * 3 + 2], true); o += 12;
      if (hasN) { dv.setFloat32(o, m.nor[i * 3], true); dv.setFloat32(o + 4, m.nor[i * 3 + 1], true); dv.setFloat32(o + 8, m.nor[i * 3 + 2], true); o += 12; }
      dv.setUint8(o, m.col[i * 3]); dv.setUint8(o + 1, m.col[i * 3 + 1]); dv.setUint8(o + 2, m.col[i * 3 + 2]); o += 3;
    }
    for (let t = 0; t < nf; t++) {
      dv.setUint8(o, 3);
      dv.setInt32(o + 1, m.idx[t * 3], true); dv.setInt32(o + 5, m.idx[t * 3 + 1], true); dv.setInt32(o + 9, m.idx[t * 3 + 2], true);
      o += 13;
    }
    return buf;
  }

  function parsePLY(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    let headerEnd = -1;
    const tag = [101, 110, 100, 95, 104, 101, 97, 100, 101, 114]; // "end_header"
    outer: for (let i = 0; i < Math.min(bytes.length, 262144); i++) {
      for (let k = 0; k < tag.length; k++) if (bytes[i + k] !== tag[k]) continue outer;
      let j = i + tag.length; if (bytes[j] === 13) j++; if (bytes[j] === 10) j++;
      headerEnd = j; break;
    }
    if (headerEnd < 0) throw new Error("PLY başlığı bulunamadı");
    const header = new TextDecoder().decode(bytes.subarray(0, headerEnd)).split(/\r?\n/);
    if (header[0].trim() !== "ply") throw new Error("PLY dosyası değil");
    const sizes = { char: 1, uchar: 1, int8: 1, uint8: 1, short: 2, ushort: 2, int16: 2, uint16: 2, int: 4, uint: 4, int32: 4, uint32: 4, float: 4, float32: 4, double: 8, float64: 8 };
    let format = "";
    const elements = [], comments = [];
    for (const line of header) {
      const t = line.trim().split(/\s+/);
      if (t[0] === "format") format = t[1];
      else if (t[0] === "comment") comments.push(line.trim().slice(8));
      else if (t[0] === "element") elements.push({ name: t[1], count: parseInt(t[2], 10), props: [] });
      else if (t[0] === "property") {
        const el = elements[elements.length - 1];
        if (t[1] === "list") el.props.push({ list: true, ct: t[2], it: t[3], name: t[4] });
        else el.props.push({ type: t[1], name: t[2], size: sizes[t[1]] });
      }
    }
    const V = elements.find((e) => e.name === "vertex");
    if (!V) throw new Error("PLY vertex içermiyor");
    const n = V.count, pos = new Float32Array(n * 3), col = new Uint8Array(n * 3).fill(200);
    const pi = (nm) => V.props.findIndex((p) => p.name === nm);
    const ix = pi("x"), iy = pi("y"), iz = pi("z");
    const ir = pi("red") >= 0 ? pi("red") : pi("r"), ig = pi("green") >= 0 ? pi("green") : pi("g"), ib = pi("blue") >= 0 ? pi("blue") : pi("b");
    const inx = pi("nx"), iny = pi("ny"), inz = pi("nz");
    const nor = inx >= 0 ? new Float32Array(n * 3) : null;
    let idx = [];
    if (format === "ascii") {
      const lines = new TextDecoder().decode(bytes.subarray(headerEnd)).split(/\r?\n/).filter((l) => l.trim());
      let li = 0;
      for (const el of elements) {
        for (let r = 0; r < el.count; r++, li++) {
          const v = lines[li].trim().split(/\s+/).map(Number);
          if (el === V) {
            pos[r * 3] = v[ix]; pos[r * 3 + 1] = v[iy]; pos[r * 3 + 2] = v[iz];
            if (ir >= 0) { col[r * 3] = v[ir]; col[r * 3 + 1] = v[ig]; col[r * 3 + 2] = v[ib]; }
            if (nor) { nor[r * 3] = v[inx]; nor[r * 3 + 1] = v[iny]; nor[r * 3 + 2] = v[inz]; }
          } else if (el.name === "face") {
            const k = v[0]; for (let j = 2; j < k; j++) idx.push(v[1], v[1 + j - 1], v[1 + j]);
          }
        }
      }
    } else if (format === "binary_little_endian") {
      const dv = new DataView(arrayBuffer);
      let o = headerEnd;
      const rd = (type) => {
        let x;
        switch (type) {
          case "float": case "float32": x = dv.getFloat32(o, true); o += 4; break;
          case "double": case "float64": x = dv.getFloat64(o, true); o += 8; break;
          case "uchar": case "uint8": x = dv.getUint8(o); o += 1; break;
          case "char": case "int8": x = dv.getInt8(o); o += 1; break;
          case "short": case "int16": x = dv.getInt16(o, true); o += 2; break;
          case "ushort": case "uint16": x = dv.getUint16(o, true); o += 2; break;
          case "int": case "int32": x = dv.getInt32(o, true); o += 4; break;
          default: x = dv.getUint32(o, true); o += 4;
        }
        return x;
      };
      for (const el of elements) {
        const vals = new Array(el.props.length);
        for (let r = 0; r < el.count; r++) {
          let face = null;
          for (let p = 0; p < el.props.length; p++) {
            const pr = el.props[p];
            if (pr.list) { const k = rd(pr.ct); const l = []; for (let j = 0; j < k; j++) l.push(rd(pr.it)); face = l; }
            else vals[p] = rd(pr.type);
          }
          if (el === V) {
            pos[r * 3] = vals[ix]; pos[r * 3 + 1] = vals[iy]; pos[r * 3 + 2] = vals[iz];
            if (ir >= 0) { col[r * 3] = vals[ir]; col[r * 3 + 1] = vals[ig]; col[r * 3 + 2] = vals[ib]; }
            if (nor) { nor[r * 3] = vals[inx]; nor[r * 3 + 1] = vals[iny]; nor[r * 3 + 2] = vals[inz]; }
          } else if (face && el.name === "face") {
            for (let j = 2; j < face.length; j++) idx.push(face[0], face[j - 1], face[j]);
          }
        }
      }
    } else throw new Error("Desteklenmeyen PLY biçimi: " + format);
    const out = { pos, col, count: n, vcount: n, comments, nor };
    if (idx.length) { out.idx = Uint32Array.from(idx); out.tcount = idx.length / 3; }
    return out;
  }

  // Üçgenlerden köşe normalleri (dosyada normal yoksa)
  function computeNormals(m) {
    const nor = new Float32Array(m.vcount * 3), P = m.pos, I = m.idx;
    for (let t = 0; t < I.length; t += 3) {
      const a = I[t] * 3, b = I[t + 1] * 3, c = I[t + 2] * 3;
      const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
      const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
      const nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx;
      for (const k of [a, b, c]) { nor[k] += nx; nor[k + 1] += ny; nor[k + 2] += nz; }
    }
    for (let i = 0; i < nor.length; i += 3) { const l = Math.hypot(nor[i], nor[i + 1], nor[i + 2]) || 1; nor[i] /= l; nor[i + 1] /= l; nor[i + 2] /= l; }
    return nor;
  }

  function writeOBJ(m, header) {
    const out = [(header || "RoomScan 3D").split("\n").map((l) => "# " + l).join("\n")];
    const f = (x) => (Math.round(x * 10000) / 10000).toString();
    for (let i = 0; i < m.vcount; i++)
      out.push(`v ${f(m.pos[i * 3])} ${f(m.pos[i * 3 + 1])} ${f(m.pos[i * 3 + 2])} ${(m.col[i * 3] / 255).toFixed(3)} ${(m.col[i * 3 + 1] / 255).toFixed(3)} ${(m.col[i * 3 + 2] / 255).toFixed(3)}`);
    if (m.nor) for (let i = 0; i < m.vcount; i++) out.push(`vn ${f(m.nor[i * 3])} ${f(m.nor[i * 3 + 1])} ${f(m.nor[i * 3 + 2])}`);
    for (let t = 0; t < m.idx.length; t += 3) {
      const a = m.idx[t] + 1, b = m.idx[t + 1] + 1, c = m.idx[t + 2] + 1;
      out.push(m.nor ? `f ${a}//${a} ${b}//${b} ${c}//${c}` : `f ${a} ${b} ${c}`);
    }
    return out.join("\n") + "\n";
  }

  // Planda bir açıklığın sembolü (SVG ve DXF ortak geometri): kapı = boşluk + kanat + 90° yay,
  // pencere = boşluk + çift ince çizgi, açıklık = boşluk, görünmeyen = kesikli işaret
  function openingSymbols(a, b, o) {
    const du = b[0] - a[0], dv = b[1] - a[1], l = Math.hypot(du, dv), tu = du / l, tv = dv / l;
    const P = (s, n) => [a[0] + tu * s + tv * n, a[1] + tv * s - tu * n]; // n>0: dış taraf (CCW poligon)
    const out = { gap: [P(o.from, 0), P(o.to, 0)], lines: [], arc: null };
    if (o.kind === "kapı") {
      const w = o.to - o.from, hinge = P(o.from, 0), tip = P(o.from, -w);
      out.lines.push([hinge, tip]);
      out.arc = { c: hinge, r: w, from: P(o.to, 0), to: tip };
    } else if (o.kind === "pencere") {
      out.lines.push([P(o.from, 0.05), P(o.to, 0.05)], [P(o.from, -0.05), P(o.to, -0.05)]);
    }
    return out;
  }
  // İki odanın ortak açıklığı (aynı kapı her iki odada bulunur) planda bir kez çizilir
  function isDup(drawn, sy, o) {
    if (o.kind === "görünmeyen") return false;
    const c = [(sy.gap[0][0] + sy.gap[1][0]) / 2, (sy.gap[0][1] + sy.gap[1][1]) / 2];
    if (drawn.some((d) => Math.hypot(d[0] - c[0], d[1] - c[1]) < 0.35)) return true;
    drawn.push(c); return false;
  }
  function roomsOf(r) { return r.rooms && r.rooms.length ? r.rooms : [r]; }
  function polyCentroid(P) {
    let A = 0, cx = 0, cy = 0;
    for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length], c = a[0] * b[1] - b[0] * a[1]; A += c; cx += (a[0] + b[0]) * c; cy += (a[1] + b[1]) * c; }
    if (Math.abs(A) < 1e-9) return P[0];
    return [cx / (3 * A), cy / (3 * A)];
  }

  // Ölçülü SVG kat planı (oda hizalı; 1 m = 100 birim). Tüm odalar, kapı/pencere sembolleri.
  function floorPlanSVG(res, title) {
    const rooms = roomsOf(res), Hh = res.height;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const r of rooms) for (const [u, v] of r.polygonUV) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const pad = 90, s = 100, W = (u1 - u0) * s + pad * 2, H = (v1 - v0) * s + pad * 2 + 70;
    const X = (u) => ((u - u0) * s + pad).toFixed(1), Y = (v) => ((v - v0) * s + pad).toFixed(1);
    const m = (x) => x.toFixed(2).replace(".", ",") + " m";
    const esc = (t) => String(t).replace(/[<&>"]/g, "");
    const parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W.toFixed(0)} ${H.toFixed(0)}" font-family="sans-serif">`,
      `<rect width="100%" height="100%" fill="#fff"/>`];
    for (const r of rooms) parts.push(`<polygon points="${r.polygonUV.map(([u, v]) => X(u) + "," + Y(v)).join(" ")}" fill="#eef6fb" stroke="#1b2a3a" stroke-width="8" stroke-linejoin="miter"/>`);
    const drawn = [];
    for (const r of rooms) {
      const P = r.polygonUV;
      let A2 = 0; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; A2 += a[0] * b[1] - b[0] * a[1]; }
      const inSign = A2 > 0 ? -1 : 1; // ölçü yazısı oda içine
      P.forEach((a, i) => {
        const b = P[(i + 1) % P.length], w = r.walls[i];
        const du = b[0] - a[0], dv = b[1] - a[1], l = Math.hypot(du, dv), ou = dv / l, ov = -du / l;
        for (const o of w.openings) {
          const sy = openingSymbols(a, b, o), [g0, g1] = sy.gap;
          if (isDup(drawn, sy, o)) { parts.push(`<line x1="${X(g0[0])}" y1="${Y(g0[1])}" x2="${X(g1[0])}" y2="${Y(g1[1])}" stroke="#fff" stroke-width="11"/>`); continue; }
          if (o.kind === "görünmeyen") { parts.push(`<line x1="${X(g0[0])}" y1="${Y(g0[1])}" x2="${X(g1[0])}" y2="${Y(g1[1])}" stroke="#f0a030" stroke-width="6" stroke-dasharray="10 8"/>`); continue; }
          parts.push(`<line x1="${X(g0[0])}" y1="${Y(g0[1])}" x2="${X(g1[0])}" y2="${Y(g1[1])}" stroke="#fff" stroke-width="11"/>`);
          for (const [p, q] of sy.lines) parts.push(`<line x1="${X(p[0])}" y1="${Y(p[1])}" x2="${X(q[0])}" y2="${Y(q[1])}" stroke="${o.kind === "pencere" ? "#2a7fc0" : "#1b2a3a"}" stroke-width="3"/>`);
          if (sy.arc) {
            const { r: rr, from: f, to: t } = sy.arc;
            // yay yönü: kanat ucundan duvardaki karşı noktaya
            const cross = (t[0] - sy.arc.c[0]) * (f[1] - sy.arc.c[1]) - (t[1] - sy.arc.c[1]) * (f[0] - sy.arc.c[0]);
            parts.push(`<path d="M ${X(t[0])} ${Y(t[1])} A ${(rr * s).toFixed(1)} ${(rr * s).toFixed(1)} 0 0 ${cross > 0 ? 1 : 0} ${X(f[0])} ${Y(f[1])}" fill="none" stroke="#1b2a3a" stroke-width="2" stroke-dasharray="6 5"/>`);
          }
        }
        const mu = (a[0] + b[0]) / 2 + ou * 0.3 * inSign, mv = (a[1] + b[1]) / 2 + ov * 0.3 * inSign;
        const ang = (Math.atan2(dv, du) * 180) / Math.PI, rot = ang > 90 || ang < -90 ? ang + 180 : ang;
        if (l >= 0.4) parts.push(`<text x="${X(mu)}" y="${Y(mv)}" font-size="${l < 1 ? 18 : 24}" text-anchor="middle" dominant-baseline="middle" fill="#0b5d80" transform="rotate(${rot.toFixed(1)} ${X(mu)} ${Y(mv)})">${m(l)}</text>`);
      });
      const [cu, cv] = polyCentroid(P);
      if (rooms.length > 1) parts.push(`<text x="${X(cu)}" y="${(+Y(cv) - 40).toFixed(1)}" font-size="24" text-anchor="middle" fill="#0b5d80">${esc(r.name || "")}</text>`);
      parts.push(`<text x="${X(cu)}" y="${Y(cv)}" font-size="34" font-weight="bold" text-anchor="middle" fill="#1b2a3a">${r.area.toFixed(1).replace(".", ",")} m²</text>`);
      parts.push(`<text x="${X(cu)}" y="${(+Y(cv) + 34).toFixed(1)}" font-size="20" text-anchor="middle" fill="#555">Tavan ${m(Hh || r.height || 0)}</text>`);
    }
    const tot = rooms.length > 1 ? ` · toplam ${rooms.reduce((t, r) => t + r.area, 0).toFixed(1).replace(".", ",")} m²` : "";
    parts.push(`<text x="20" y="${(H - 46).toFixed(0)}" font-size="20" fill="#555">${esc(title || "RoomScan 3D")}${tot}</text>`);
    parts.push(`<text x="20" y="${(H - 18).toFixed(0)}" font-size="16" fill="#777">— kapı (yay)  ═ pencere  ▭ açıklık  ┅ taranmamış · 1 m = 100 birim</text>`);
    parts.push(`<line x1="${(W - 140).toFixed(0)}" y1="${(H - 22).toFixed(0)}" x2="${(W - 40).toFixed(0)}" y2="${(H - 22).toFixed(0)}" stroke="#1b2a3a" stroke-width="6"/><text x="${(W - 90).toFixed(0)}" y="${(H - 32).toFixed(0)}" font-size="18" text-anchor="middle">1 m</text>`);
    parts.push("</svg>");
    return parts.join("\n");
  }

  // DXF (R12, ASCII) kat planı — AutoCAD, LibreCAD, QCAD, FreeCAD açar. Birim: metre.
  // Katmanlar: DUVAR, KAPI, PENCERE, ACIKLIK, YAZI. Y ekseni SVG ile aynı görünüm için ters çevrilir.
  function floorPlanDXF(res) {
    const rooms = roomsOf(res), o = [];
    const g = (code, val) => o.push(String(code), String(val));
    const f = (x) => (Math.round(x * 10000) / 10000).toString();
    const line = (layer, p, q) => { g(0, "LINE"); g(8, layer); g(10, f(p[0])); g(20, f(-p[1])); g(30, 0); g(11, f(q[0])); g(21, f(-q[1])); g(31, 0); };
    const text = (layer, p, h, t) => { g(0, "TEXT"); g(8, layer); g(10, f(p[0])); g(20, f(-p[1])); g(30, 0); g(40, f(h)); g(1, String(t).replace(/[\r\n]/g, " ")); };
    g(0, "SECTION"); g(2, "HEADER"); g(9, "$INSUNITS"); g(70, 6); g(0, "ENDSEC");
    g(0, "SECTION"); g(2, "TABLES"); g(0, "TABLE"); g(2, "LAYER"); g(70, 5);
    for (const [name, color] of [["DUVAR", 7], ["KAPI", 1], ["PENCERE", 5], ["ACIKLIK", 3], ["YAZI", 8]]) { g(0, "LAYER"); g(2, name); g(70, 0); g(62, color); g(6, "CONTINUOUS"); }
    g(0, "ENDTAB"); g(0, "ENDSEC");
    g(0, "SECTION"); g(2, "ENTITIES");
    const drawn = [];
    for (const r of rooms) {
      const P = r.polygonUV;
      P.forEach((a, i) => {
        const b = P[(i + 1) % P.length], w = r.walls[i], l = Math.hypot(b[0] - a[0], b[1] - a[1]);
        // duvar parçaları: açıklıkların arası
        const ops = w.openings.filter((x) => x.kind !== "görünmeyen").slice().sort((p, q) => p.from - q.from);
        let s0 = 0;
        const at = (s) => [a[0] + (b[0] - a[0]) * s / l, a[1] + (b[1] - a[1]) * s / l];
        for (const op of ops) { if (op.from > s0 + 1e-3) line("DUVAR", at(s0), at(op.from)); s0 = Math.max(s0, op.to); }
        if (l > s0 + 1e-3) line("DUVAR", at(s0), at(l));
        for (const op of ops) {
          const sy = openingSymbols(a, b, op), layer = op.kind === "kapı" ? "KAPI" : op.kind === "pencere" ? "PENCERE" : "ACIKLIK";
          if (isDup(drawn, sy, op)) continue;
          for (const [p, q] of sy.lines) line(layer, p, q);
          if (op.kind === "açıklık") line(layer, sy.gap[0], sy.gap[1]);
          if (sy.arc) {
            const c = sy.arc.c, ang = (p) => (Math.atan2(-(p[1] - c[1]), p[0] - c[0]) * 180) / Math.PI;
            let a0 = ang(sy.arc.from), a1 = ang(sy.arc.to);
            // DXF yayı saat yönünün tersine çizilir: 90°'lik kısa yayı seç
            if (((a1 - a0 + 360) % 360) > 180) [a0, a1] = [a1, a0];
            g(0, "ARC"); g(8, layer); g(10, f(c[0])); g(20, f(-c[1])); g(30, 0); g(40, f(sy.arc.r)); g(50, f((a0 + 360) % 360)); g(51, f((a1 + 360) % 360));
          }
        }
        if (l >= 0.4) { const mid = at(l / 2); text("YAZI", mid, 0.12, l.toFixed(2) + " m"); }
      });
      const c = polyCentroid(P);
      text("YAZI", c, 0.22, (r.name ? r.name + " " : "") + r.area.toFixed(2) + " m2");
    }
    g(0, "ENDSEC"); g(0, "EOF");
    return o.join("\n") + "\n";
  }

  // Kulak kırpma (ear clipping) üçgenleme — basit poligon
  function triangulate(P) {
    const n = P.length; if (n < 3) return [];
    let A = 0; for (let i = 0; i < n; i++) { const a = P[i], b = P[(i + 1) % n]; A += a[0] * b[1] - b[0] * a[1]; }
    const idx = []; for (let i = 0; i < n; i++) idx.push(A > 0 ? i : n - 1 - i);
    const tris = [];
    const cross = (o, a, b) => (a[0] - o[0]) * (b[1] - o[1]) - (a[1] - o[1]) * (b[0] - o[0]);
    let guard = 0;
    while (idx.length > 3 && guard++ < 10000) {
      let cut = false;
      for (let i = 0; i < idx.length; i++) {
        const i0 = idx[(i + idx.length - 1) % idx.length], i1 = idx[i], i2 = idx[(i + 1) % idx.length];
        const a = P[i0], b = P[i1], c = P[i2];
        if (cross(a, b, c) <= 1e-12) continue;
        let inside = false;
        for (const j of idx) {
          if (j === i0 || j === i1 || j === i2) continue;
          const p = P[j];
          if (cross(a, b, p) >= 0 && cross(b, c, p) >= 0 && cross(c, a, p) >= 0) { inside = true; break; }
        }
        if (inside) continue;
        tris.push([i0, i1, i2]); idx.splice(i, 1); cut = true; break;
      }
      if (!cut) break; // dejenere: kalanı yelpaze ile kapat
    }
    for (let i = 1; i + 1 < idx.length; i++) tris.push([idx[0], idx[i], idx[i + 1]]);
    return tris;
  }

  // Temiz parametrik oda modeli: zemin + (isteğe bağlı) tavan + açıklıkları kesilmiş düz duvarlar.
  // Renkler ham mesh'ten örneklenir (duvar başına ortalama). Çıktı mesh biçimi extractMesh ile aynı.
  function buildCleanModel(res, raw, opts = {}) {
    const rooms = roomsOf(res), y0 = res.floorY, y1 = res.ceilingY ?? (res.floorY + res.height), H = y1 - y0;
    const pos = [], nor = [], col = [], idx = [];
    // ham mesh'te kamera rengi var mı? (yoksa hepsi siyah/aynı)
    let hasColor = false;
    if (raw && raw.col && raw.vcount) {
      let lit = 0, var0 = 0, n0 = 0; const st = Math.max(1, Math.floor(raw.vcount / 2000));
      for (let i = 0; i < raw.vcount; i += st, n0++) { const r = raw.col[i * 3], g = raw.col[i * 3 + 1], b = raw.col[i * 3 + 2]; if (r + g + b > 30) lit++; var0 += Math.abs(r - raw.col[0]) + Math.abs(b - raw.col[2]); }
      hasColor = lit > n0 * 0.5 && var0 / n0 > 4;
    }
    const avgColor = (test, fallback) => {
      if (!hasColor) return fallback;
      let r = 0, g = 0, b = 0, c = 0;
      for (let i = 0; i < raw.vcount; i += 3) if (test(raw.pos[i * 3], raw.pos[i * 3 + 1], raw.pos[i * 3 + 2], i)) { r += raw.col[i * 3]; g += raw.col[i * 3 + 1]; b += raw.col[i * 3 + 2]; c++; }
      return c > 20 ? [r / c, g / c, b / c] : fallback;
    };
    const quad = (p0, p1, p2, p3, n, c) => { // p0..p3 dünya, saat yönünün tersi (n tarafından bakınca)
      const base = pos.length / 3;
      for (const p of [p0, p1, p2, p3]) { pos.push(p[0], p[1], p[2]); nor.push(n[0], n[1], n[2]); col.push(c[0], c[1], c[2]); }
      idx.push(base, base + 1, base + 2, base, base + 2, base + 3);
    };
    for (const r of rooms) {
      const P = r.polygon; // dünya [x, z]
      const floorC = avgColor((x, y, z, i) => Math.abs(y - y0) < 0.05 && raw.nor[i * 3 + 1] > 0.8, [170, 160, 150]);
      const ceilC = avgColor((x, y, z, i) => Math.abs(y - y1) < 0.06 && raw.nor[i * 3 + 1] < -0.8, [235, 235, 235]);
      const tris = triangulate(P);
      for (const ceil of opts.ceiling ? [false, true] : [false]) {
        const y = ceil ? y1 : y0, base = pos.length / 3, c = ceil ? ceilC : floorC;
        for (const [x, z] of P) { pos.push(x, y, z); nor.push(0, ceil ? -1 : 1, 0); col.push(c[0], c[1], c[2]); }
        for (const [a, b, d] of tris) {
          // zemin üstten bakınca CCW olmalı (normal +y): xz düzleminde (x, z) → y yukarı için ters sıra
          if (ceil) idx.push(base + a, base + b, base + d); else idx.push(base + a, base + d, base + b);
        }
      }
      let A = 0; for (let i = 0; i < P.length; i++) { const a = P[i], b = P[(i + 1) % P.length]; A += a[0] * b[1] - b[0] * a[1]; }
      const sgn = A > 0 ? 1 : -1;
      r.walls.forEach((w, i) => {
        const a = P[i], b = P[(i + 1) % P.length], l = Math.hypot(b[0] - a[0], b[1] - a[1]); if (l < 1e-3) return;
        const tx = (b[0] - a[0]) / l, tz = (b[1] - a[1]) / l;
        const nx = -tz * sgn, nz = tx * sgn; // iç normal (xz düzleminde sol taraf, A>0 için)
        const n = [nx, 0, nz];
        const wc = avgColor((x, y, z, k) => {
          const s = (x - a[0]) * tx + (z - a[1]) * tz, d = (x - a[0]) * nx + (z - a[1]) * nz;
          return s > 0 && s < l && Math.abs(d) < 0.08 && y > y0 + 0.3 && y < y1 - 0.2 && Math.abs(raw.nor[k * 3 + 1]) < 0.4;
        }, [215, 210, 200]);
        const at = (s, y) => [a[0] + tx * s, y, a[1] + tz * s];
        // iç taraftan bakınca CCW: alt-sol, üst-sol, üst-sağ, alt-sağ yönü normal tarafına göre
        const rect = (s0, s1, ya, yb) => {
          if (s1 - s0 < 1e-3 || yb - ya < 1e-3) return;
          const p0 = at(s0, ya), p1 = at(s1, ya), p2 = at(s1, yb), p3 = at(s0, yb);
          // (p1-p0)×(p3-p0) normal yönü: t × y
          const crossN = [-tz, 0, tx]; // t × ŷ
          if (crossN[0] * nx + crossN[2] * nz > 0) quad(p0, p1, p2, p3, n, wc); else quad(p0, p3, p2, p1, n, wc);
        };
        const ops = w.openings.filter((o) => o.kind !== "görünmeyen").slice().sort((p, q) => p.from - q.from);
        let s0 = 0;
        for (const o of ops) {
          const from = Math.max(s0, o.from), to = Math.min(l, o.to); if (to <= from) continue;
          rect(s0, from, y0, y1);
          if (o.sill > 0.02) rect(from, to, y0, y0 + o.sill);
          if (o.head < H - 0.02) rect(from, to, y0 + o.head, y1);
          s0 = to;
        }
        rect(s0, l, y0, y1);
      });
    }
    const vcount = pos.length / 3;
    return { pos: new Float32Array(pos), nor: new Float32Array(nor), col: new Uint8Array(col.map((x) => Math.max(0, Math.min(255, Math.round(x))))), idx: new Uint32Array(idx), vcount, tcount: idx.length / 3 };
  }


  /* ================================================================
     Renkli yüzey splatları (surfel / 2D Gaussian)
     ----------------------------------------------------------------
     FeedForward/LingBot-Map hattı: video → kamera pozları + yoğun derinlik → 3D Gaussian'lar.
     Telefonda bu ağlar çalışamaz; pozlar ve metrik derinlik zaten ARCore'dan gelir. Burada:
       1) Her anahtar karenin (yüksek çözünürlüklü kamera görüntüsü) pikselinden ışın atılır,
          ham derinlikle başlanır ve birleştirilmiş TSDF'nin sıfır yüzeyine küre izlemeyle oturtulur
          (gürültüsüz geometri + keskin renk; Newcombe 2011 ışın izleme, Whelan 2015 surfel).
       2) Aynı yüzey hücresine düşen örnekler en iyi görüşe ağırlık veren biçimde birleşir:
          w = (cosθ / max(1, d))⁴ · keskinlik  → önden, yakından, net karelerin rengi baskın.
       3) Her splat yüzeye teğet, normal yönünde ince bir Gaussian'dır (2DGS biçimi).
     ================================================================ */
  // Akışlı kurucu: anahtar kareler tek tek eklenir (telefonda hepsinin görüntüsü aynı anda bellekte durmaz)
  function SplatBuilder(vol, opts = {}) {
    const h = opts.cell || 0.015;          // yüzey örnek aralığı (m)
    const stride = opts.stride || 2;       // anahtar karede piksel adımı
    const minCos = opts.minCos ?? 0.2, maxD = opts.maxDepth || vol.maxDepth, minW = opts.minWeight ?? 1;
    const ih = 1 / h, cells = new Map();
    let n = 0, cap = 1 << 16;
    let P = new Float64Array(cap * 3), Cc = new Float64Array(cap * 3), N = new Float64Array(cap * 3), Wt = new Float64Array(cap), Hit = new Uint16Array(cap);
    const grow = () => {
      cap *= 2;
      const g = (a, k) => { const b = new a.constructor(cap * k); b.set(a); return b; };
      P = g(P, 3); Cc = g(Cc, 3); N = g(N, 3); Wt = g(Wt, 1); Hit = g(Hit, 1);
    };
    const p = [0, 0, 0], g = [0, 0, 0];
    let rays = 0, hits = 0;
    const add = (kf) => {
      const { depth, W, H, T, P: Pm, M, color, CW, CH } = kf, flip = !!kf.colorFlip;
      const Pc = kf.Pc || Pm, q0 = [0, 0, 0]; // Pc: renk görüntüsünün projeksiyonu (derinlikten farklı kırpma/en-boy olabilir)
      const sharp = kf.sharpness ?? 1;
      const ox = M[12], oy = M[13], oz = M[14];
      for (let cy = 0; cy < CH; cy += stride) for (let cx = 0; cx < CW; cx += stride) {
        const nx = (cx + 0.5) / CW, ny = flip ? (cy + 0.5) / CH : 1 - (cy + 0.5) / CH;
        // piksel ışını (görüş uzayında z = −1) → derinlik görüntüsündeki yeri
        unprojectToView(Pc, nx, ny, 1, q0);
        const clx = Pm[0] * q0[0] + Pm[4] * q0[1] + Pm[8] * q0[2] + Pm[12], cly = Pm[1] * q0[0] + Pm[5] * q0[1] + Pm[9] * q0[2] + Pm[13];
        const clw = Pm[3] * q0[0] + Pm[7] * q0[1] + Pm[11] * q0[2] + Pm[15];
        const dnx = (clx / clw + 1) * 0.5, dny = (1 - cly / clw) * 0.5;
        // ham derinlik: en yakın piksel (kenar karışımını önlemek için doğrusal değil)
        const u = T[0] * dnx + T[4] * dny + T[12], v = T[1] * dnx + T[5] * dny + T[13];
        const dc = Math.floor(u * W), dr = Math.floor(v * H);
        if (dc < 0 || dc >= W || dr < 0 || dr >= H) continue;
        const d = depth[dr * W + dc];
        if (!(d > vol.minDepth && d < maxD)) continue;
        if (kf.conf && kf.conf[dr * W + dc] < 40) continue;
        rays++;
        p[0] = q0[0] * d; p[1] = q0[1] * d; p[2] = -d;
        const vl = Math.hypot(p[0], p[1], p[2]);
        // dünya ışını
        const vx = p[0] / vl, vy = p[1] / vl, vz = p[2] / vl;
        const dx = M[0] * vx + M[4] * vy + M[8] * vz, dy = M[1] * vx + M[5] * vy + M[9] * vz, dz = M[2] * vx + M[6] * vy + M[10] * vz;
        let t = vl, s = NaN, ok = false;
        for (let it = 0; it < 10; it++) {
          s = vol.sdfAt(ox + dx * t, oy + dy * t, oz + dz * t, null, minW);
          if (s !== s) break;
          if (Math.abs(s) < 0.0015) { ok = true; break; }
          t += s * 0.9;
          if (t < vol.minDepth || t > maxD + 0.3) break;
        }
        if (!ok) continue;
        const X = ox + dx * t, Y = oy + dy * t, Z = oz + dz * t;
        if (vol.sdfAt(X, Y, Z, g, minW) !== vol.sdfAt(X, Y, Z, g, minW)) continue;
        const gl = Math.hypot(g[0], g[1], g[2]); if (gl < 1e-6) continue;
        const gx = g[0] / gl, gy = g[1] / gl, gz = g[2] / gl;
        const cos = -(gx * dx + gy * dy + gz * dz);
        if (cos < minCos) continue;
        hits++;
        const q = cos / Math.max(1, t), w = q * q * q * q * sharp;
        const o = (cy * CW + cx) * 4;
        const k = key3(Math.floor(X * ih), Math.floor(Y * ih), Math.floor(Z * ih));
        let i = cells.get(k);
        if (i === undefined) { if (n >= cap) grow(); i = n++; cells.set(k, i); }
        Wt[i] += w; Hit[i] = Math.min(65535, Hit[i] + 1);
        P[i * 3] += X * w; P[i * 3 + 1] += Y * w; P[i * 3 + 2] += Z * w;
        N[i * 3] += gx * w; N[i * 3 + 1] += gy * w; N[i * 3 + 2] += gz * w;
        Cc[i * 3] += color[o] * w; Cc[i * 3 + 1] += color[o + 1] * w; Cc[i * 3 + 2] += color[o + 2] * w;
      }
    };
    const result = () => {
    const minHits = opts.minHits ?? 2; // tek ışınla görülen hücre: büyük olasılıkla gürültü
    let m = 0;
    for (let i = 0; i < n; i++) if (Wt[i] > 0 && Hit[i] >= minHits) m++;
    const pos = new Float32Array(m * 3), nor = new Float32Array(m * 3), col = new Uint8Array(m * 3);
    let j = 0;
    for (let i = 0; i < n; i++) {
      const w = Wt[i]; if (!(w > 0) || Hit[i] < minHits) continue;
      for (let a = 0; a < 3; a++) { pos[j * 3 + a] = P[i * 3 + a] / w; col[j * 3 + a] = Math.max(0, Math.min(255, Math.round(Cc[i * 3 + a] / w))); }
      const nl = Math.hypot(N[i * 3], N[i * 3 + 1], N[i * 3 + 2]) || 1;
      for (let a = 0; a < 3; a++) nor[j * 3 + a] = N[i * 3 + a] / nl;
      j++;
    }
    return { pos, nor, col, count: m, radius: h * 1.15, cell: h, rays, hits }; // örnekler hücre içinde rastgele: boşluksuz kaplama için örtüşmeli
    };
    return { add, result, get count() { return n; } };
  }
  function buildSplats(vol, keyframes, opts = {}) {
    const b = SplatBuilder(vol, opts);
    for (const kf of keyframes) b.add(kf);
    return b.result();
  }

  // Delik doldurma: hiçbir anahtar karede (iyi açıyla) görülmemiş yüzey parçaları mesh köşelerinden (voksel rengi)
  // splat alır; böylece fotogerçekçi görünümde siyah boşluk kalmaz. Dolgu splatları daha büyük ve kaba renklidir.
  function fillSplatHoles(sp, mesh, voxel) {
    const c = sp.cell || voxel * 0.5, ic = 1 / c, occ = new Set(); // ±1 hücre: köşenin ~2 cm çevresinde splat yoksa doldur
    for (let i = 0; i < sp.count; i++) occ.add(key3(Math.floor(sp.pos[i * 3] * ic), Math.floor(sp.pos[i * 3 + 1] * ic), Math.floor(sp.pos[i * 3 + 2] * ic)));
    const add = [];
    for (let v = 0; v < mesh.vcount; v++) {
      const x = Math.floor(mesh.pos[v * 3] * ic), y = Math.floor(mesh.pos[v * 3 + 1] * ic), z = Math.floor(mesh.pos[v * 3 + 2] * ic);
      let hit = false;
      for (let dz = -1; dz <= 1 && !hit; dz++) for (let dy = -1; dy <= 1 && !hit; dy++) for (let dx = -1; dx <= 1 && !hit; dx++) if (occ.has(key3(x + dx, y + dy, z + dz))) hit = true;
      if (!hit) add.push(v);
    }
    const n = sp.count + add.length, pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Uint8Array(n * 3), rad = new Float32Array(n);
    pos.set(sp.pos); nor.set(sp.nor); col.set(sp.col); rad.fill(sp.radius, 0, sp.count);
    add.forEach((v, k) => {
      const j = sp.count + k;
      for (let a = 0; a < 3; a++) { pos[j * 3 + a] = mesh.pos[v * 3 + a]; nor[j * 3 + a] = mesh.nor[v * 3 + a]; col[j * 3 + a] = mesh.col[v * 3 + a]; }
      rad[j] = voxel * 1.0;
    });
    return Object.assign({}, sp, { pos, nor, col, rad, count: n, filled: add.length });
  }

  // Anahtar kare yoksa: mesh köşelerinden splat (voksel rengi)
  function splatsFromMesh(mesh, cell) {
    return { pos: mesh.pos, nor: mesh.nor, col: mesh.col, count: mesh.vcount, radius: (cell || 0.03) * 0.85, cell: cell || 0.03, fromMesh: true };
  }

  // Dünya (WebXR, Y yukarı) → COLMAP/3DGS alışkanlığı (Y aşağı, Z ileri): X ekseni etrafında 180°
  const toCV = (x, y, z) => [x, -y, -z];

  // Standart 3D Gaussian Splatting PLY (Kerbl 2023): SuperSplat, LichtFeld Studio, gsplat görüntüleyicileri açar.
  // Her splat: normale teğet disk (iki eksen = yarıçap, normal ekseni çok ince), SH yalnızca DC.
  function writeSplatPLY(sp, opts = {}) {
    const n = sp.count, yDown = opts.yDown !== false;
    const props = ["x", "y", "z", "nx", "ny", "nz", "f_dc_0", "f_dc_1", "f_dc_2", "opacity", "scale_0", "scale_1", "scale_2", "rot_0", "rot_1", "rot_2", "rot_3"];
    const hdr = "ply\nformat binary_little_endian 1.0\ncomment RoomScan3D yuzey splatlari (metre)\n" +
      `element vertex ${n}\n` + props.map((p) => "property float " + p + "\n").join("") + "end_header\n";
    const hb = new TextEncoder().encode(hdr);
    const f = new Float32Array(n * props.length);
    const SH0 = 0.28209479177387814, r = sp.radius || 0.01;
    const opac = Math.log(0.97 / 0.03);
    for (let i = 0, o = 0; i < n; i++, o += props.length) {
      const ri = sp.rad ? sp.rad[i] : r, sTan = Math.log(ri * 0.6), sNor = Math.log(ri * 0.05);
      let [x, y, z] = [sp.pos[i * 3], sp.pos[i * 3 + 1], sp.pos[i * 3 + 2]];
      let [a, b, c] = [sp.nor[i * 3], sp.nor[i * 3 + 1], sp.nor[i * 3 + 2]];
      if (yDown) { [x, y, z] = toCV(x, y, z); [a, b, c] = toCV(a, b, c); }
      f[o] = x; f[o + 1] = y; f[o + 2] = z; f[o + 3] = a; f[o + 4] = b; f[o + 5] = c;
      for (let k = 0; k < 3; k++) f[o + 6 + k] = (sp.col[i * 3 + k] / 255 - 0.5) / SH0;
      f[o + 9] = opac; f[o + 10] = sTan; f[o + 11] = sTan; f[o + 12] = sNor;
      // yerel z ekseni → normal: q = (1 + ẑ·n, ẑ × n) normalize (w, x, y, z)
      let qw = 1 + c, qx = -b, qy = a, qz = 0;
      if (qw < 1e-6) { qw = 0; qx = 1; qy = 0; qz = 0; }
      const ql = Math.hypot(qw, qx, qy, qz);
      f[o + 13] = qw / ql; f[o + 14] = qx / ql; f[o + 15] = qy / ql; f[o + 16] = qz / ql;
    }
    const out = new Uint8Array(hb.length + f.byteLength);
    out.set(hb); out.set(new Uint8Array(f.buffer), hb.length);
    return out.buffer;
  }

  // 3DGS PLY → görüntülenebilir splat (renk, normal); kendi dosyalarımızı yeniden açmak için
  function parseSplatPLY(arrayBuffer) {
    const bytes = new Uint8Array(arrayBuffer);
    const txt = new TextDecoder().decode(bytes.subarray(0, Math.min(bytes.length, 65536)));
    const he = txt.indexOf("end_header\n"); if (he < 0) throw new Error("PLY başlığı yok");
    const lines = txt.slice(0, he).split("\n");
    let n = 0; const props = [], types = [];
    for (const l of lines) {
      const t = l.trim().split(/\s+/);
      if (t[0] === "element" && t[1] === "vertex") n = +t[2];
      else if (t[0] === "property") { props.push(t[2]); types.push(t[1]); }
      else if (t[0] === "element" && t[1] !== "vertex") break;
    }
    const ix = (k) => props.indexOf(k);
    if (ix("f_dc_0") < 0) return null;
    if (types.some((t) => t !== "float" && t !== "float32")) throw new Error("splat PLY: yalnızca float özellikler destekleniyor");
    if (!/binary_little_endian/.test(txt.slice(0, he))) throw new Error("splat PLY: ikili (little endian) olmalı");
    const dv = new DataView(arrayBuffer, new TextEncoder().encode(txt.slice(0, he + 11)).length);
    const st = props.length * 4, SH0 = 0.28209479177387814;
    const pos = new Float32Array(n * 3), nor = new Float32Array(n * 3), col = new Uint8Array(n * 3);
    const flipY = /yuzey splatlari/.test(txt.slice(0, he));
    const hasS = ix("scale_0") >= 0, rads = new Float32Array(hasS ? n : 0);
    let rad = Infinity;
    for (let i = 0; i < n; i++) {
      const g = (k) => dv.getFloat32(i * st + ix(k) * 4, true);
      let p = [g("x"), g("y"), g("z")], q = ix("nx") >= 0 ? [g("nx"), g("ny"), g("nz")] : [0, 1, 0];
      if (flipY) { p = toCV(...p); q = toCV(...q); }
      pos.set(p, i * 3); nor.set(q, i * 3);
      for (let k = 0; k < 3; k++) col[i * 3 + k] = Math.max(0, Math.min(255, Math.round((g("f_dc_" + k) * SH0 + 0.5) * 255)));
      if (hasS) { const r = Math.exp(Math.max(g("scale_0"), g("scale_1"))) / 0.6; rads[i] = r; rad = Math.min(rad, r); }
    }
    const out = { pos, nor, col, count: n, radius: hasS && n ? rad : 0.01 };
    if (hasS) { let varies = false; for (let i = 0; i < n && !varies; i++) varies = rads[i] > rad * 1.01; if (varies) out.rad = rads; }
    return out;
  }

  // COLMAP metin modeli (Schönberger 2016): cameras.txt, images.txt, points3D.txt
  // Pozlar ARCore'dan, metre cinsinden → buradan eğitilen 3DGS gerçek ölçekte olur.
  // Görüntüler normView ızgarasında okunduğundan iç parametreler doğrudan projeksiyon matrisinden gelir.
  function colmapModel(keyframes, splats, opts = {}) {
    const cams = [], imgs = [];
    const maxPts = opts.maxPoints || 200000;
    keyframes.forEach((kf, i) => {
      const { M, CW, CH } = kf, P = kf.Pc || kf.P, Wd = kf.imgW || CW, Hd = kf.imgH || CH;
      const fx = P[0] * Wd / 2, fy = P[5] * Hd / 2, cx = (1 - P[8]) * Wd / 2, cy = (1 + P[9]) * Hd / 2;
      cams.push(`${i + 1} PINHOLE ${Wd} ${Hd} ${fx.toFixed(4)} ${fy.toFixed(4)} ${cx.toFixed(4)} ${cy.toFixed(4)}`);
      // dünya'(Y aşağı) → kamera(OpenCV): D · M⁻¹ · G⁻¹,  D = G = diag(1,−1,−1)
      const Mi = invertRigid(M);
      const R = [[0, 0, 0], [0, 0, 0], [0, 0, 0]], t = [0, 0, 0], sg = [1, -1, -1];
      for (let r = 0; r < 3; r++) { for (let c = 0; c < 3; c++) R[r][c] = sg[r] * Mi[c * 4 + r] * sg[c]; t[r] = sg[r] * Mi[12 + r]; }
      const q = rotToQuat(R);
      imgs.push(`${i + 1} ${q.map((x) => x.toFixed(9)).join(" ")} ${t.map((x) => x.toFixed(6)).join(" ")} ${i + 1} ${kf.name || "frame_" + String(i + 1).padStart(5, "0") + ".jpg"}`, "");
    });
    const pts = [];
    if (splats && splats.count) {
      const step = Math.max(1, Math.ceil(splats.count / maxPts));
      for (let i = 0, id = 1; i < splats.count; i += step, id++) {
        const [x, y, z] = toCV(splats.pos[i * 3], splats.pos[i * 3 + 1], splats.pos[i * 3 + 2]);
        pts.push(`${id} ${x.toFixed(5)} ${y.toFixed(5)} ${z.toFixed(5)} ${splats.col[i * 3]} ${splats.col[i * 3 + 1]} ${splats.col[i * 3 + 2]} 0`);
      }
    }
    const head = (k) => `# RoomScan3D (ARCore pozları, metre)\n# ${k}\n`;
    return {
      "sparse/0/cameras.txt": head("CAMERA_ID MODEL WIDTH HEIGHT fx fy cx cy") + cams.join("\n") + "\n",
      "sparse/0/images.txt": head("IMAGE_ID QW QX QY QZ TX TY TZ CAMERA_ID NAME") + imgs.join("\n") + "\n",
      "sparse/0/points3D.txt": head("POINT3D_ID X Y Z R G B ERROR TRACK[]") + pts.join("\n") + "\n",
    };
  }
  function rotToQuat(R) {
    const tr = R[0][0] + R[1][1] + R[2][2];
    let w, x, y, z;
    if (tr > 0) { const s = Math.sqrt(tr + 1) * 2; w = s / 4; x = (R[2][1] - R[1][2]) / s; y = (R[0][2] - R[2][0]) / s; z = (R[1][0] - R[0][1]) / s; }
    else if (R[0][0] > R[1][1] && R[0][0] > R[2][2]) { const s = Math.sqrt(1 + R[0][0] - R[1][1] - R[2][2]) * 2; w = (R[2][1] - R[1][2]) / s; x = s / 4; y = (R[0][1] + R[1][0]) / s; z = (R[0][2] + R[2][0]) / s; }
    else if (R[1][1] > R[2][2]) { const s = Math.sqrt(1 + R[1][1] - R[0][0] - R[2][2]) * 2; w = (R[0][2] - R[2][0]) / s; x = (R[0][1] + R[1][0]) / s; y = s / 4; z = (R[1][2] + R[2][1]) / s; }
    else { const s = Math.sqrt(1 + R[2][2] - R[0][0] - R[1][1]) * 2; w = (R[1][0] - R[0][1]) / s; x = (R[0][2] + R[2][0]) / s; y = (R[1][2] + R[2][1]) / s; z = s / 4; }
    if (w < 0) { w = -w; x = -x; y = -y; z = -z; }
    return [w, x, y, z];
  }

  // Sıkıştırmasız ZIP (stored). files: [{name, data: Uint8Array|string}]
  const CRC_T = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
  function crc32(u8) { let c = 0xffffffff; for (let i = 0; i < u8.length; i++) c = CRC_T[(c ^ u8[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
  function zipStore(files) {
    const enc = new TextEncoder(), parts = [], central = [];
    let off = 0;
    for (const f of files) {
      const name = enc.encode(f.name), data = typeof f.data === "string" ? enc.encode(f.data) : f.data, crc = crc32(data);
      const lh = new DataView(new ArrayBuffer(30));
      lh.setUint32(0, 0x04034b50, true); lh.setUint16(4, 20, true); lh.setUint16(6, 0x0800, true); lh.setUint16(8, 0, true);
      lh.setUint16(10, 0, true); lh.setUint16(12, 0x21, true); lh.setUint32(14, crc, true);
      lh.setUint32(18, data.length, true); lh.setUint32(22, data.length, true); lh.setUint16(26, name.length, true); lh.setUint16(28, 0, true);
      parts.push(new Uint8Array(lh.buffer), name, data);
      const ch = new DataView(new ArrayBuffer(46));
      ch.setUint32(0, 0x02014b50, true); ch.setUint16(4, 20, true); ch.setUint16(6, 20, true); ch.setUint16(8, 0x0800, true);
      ch.setUint16(10, 0, true); ch.setUint16(12, 0, true); ch.setUint16(14, 0x21, true); ch.setUint32(16, crc, true);
      ch.setUint32(20, data.length, true); ch.setUint32(24, data.length, true); ch.setUint16(28, name.length, true);
      ch.setUint32(42, off, true);
      central.push(new Uint8Array(ch.buffer), name);
      off += 30 + name.length + data.length;
    }
    const csize = central.reduce((t, a) => t + a.length, 0);
    const end = new DataView(new ArrayBuffer(22));
    end.setUint32(0, 0x06054b50, true); end.setUint16(8, files.length, true); end.setUint16(10, files.length, true);
    end.setUint32(12, csize, true); end.setUint32(16, off, true);
    const all = [...parts, ...central, new Uint8Array(end.buffer)];
    const out = new Uint8Array(all.reduce((t, a) => t + a.length, 0));
    let o = 0; for (const a of all) { out.set(a, o); o += a.length; }
    return out;
  }

  // Basit PNG kodlayıcı (sıkıştırmasız deflate). rgba: satır 0 = üst. Tuvalin olmadığı yerde (Node, eski işçi).
  function encodePNG(rgba, W, H) {
    const raw = new Uint8Array(H * (W * 3 + 1));
    for (let y = 0, o = 0; y < H; y++) { raw[o++] = 0; for (let x = 0; x < W; x++) { const i = (y * W + x) * 4; raw[o++] = rgba[i]; raw[o++] = rgba[i + 1]; raw[o++] = rgba[i + 2]; } }
    const blocks = [], MAXB = 65535;
    for (let i = 0; i < raw.length; i += MAXB) {
      const len = Math.min(MAXB, raw.length - i), hd = new Uint8Array(5);
      hd[0] = i + len >= raw.length ? 1 : 0; hd[1] = len & 255; hd[2] = len >> 8; hd[3] = ~len & 255; hd[4] = (~len >> 8) & 255;
      blocks.push(hd, raw.subarray(i, i + len));
    }
    let a = 1, b = 0; for (let i = 0; i < raw.length; i++) { a = (a + raw[i]) % 65521; b = (b + a) % 65521; }
    const zlen = 2 + blocks.reduce((t, x) => t + x.length, 0) + 4, z = new Uint8Array(zlen);
    z[0] = 0x78; z[1] = 0x01; let o = 2; for (const x of blocks) { z.set(x, o); o += x.length; }
    const ad = ((b << 16) | a) >>> 0; z[o] = ad >>> 24; z[o + 1] = (ad >>> 16) & 255; z[o + 2] = (ad >>> 8) & 255; z[o + 3] = ad & 255;
    const chunk = (type, data) => {
      const c = new Uint8Array(12 + data.length), dv = new DataView(c.buffer);
      dv.setUint32(0, data.length); for (let i = 0; i < 4; i++) c[4 + i] = type.charCodeAt(i);
      c.set(data, 8); dv.setUint32(8 + data.length, crc32(c.subarray(4, 8 + data.length))); return c;
    };
    const ihdr = new Uint8Array(13), dv = new DataView(ihdr.buffer);
    dv.setUint32(0, W); dv.setUint32(4, H); ihdr[8] = 8; ihdr[9] = 2;
    const parts = [new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]), chunk("IHDR", ihdr), chunk("IDAT", z), chunk("IEND", new Uint8Array(0))];
    const out = new Uint8Array(parts.reduce((t, x) => t + x.length, 0)); let p = 0; for (const x of parts) { out.set(x, p); p += x.length; }
    return out;
  }

  // Anahtar kare keskinliği: gri tonlu Laplace varyansı (Pech-Pacheco 2000)
  function sharpness(rgba, W, H) {
    let s = 0, s2 = 0, n = 0;
    const L = (i) => rgba[i] * 0.299 + rgba[i + 1] * 0.587 + rgba[i + 2] * 0.114;
    for (let y = 1; y < H - 1; y += 2) for (let x = 1; x < W - 1; x += 2) {
      const i = (y * W + x) * 4;
      const l = 4 * L(i) - L(i - 4) - L(i + 4) - L(i - W * 4) - L(i + W * 4);
      s += l; s2 += l * l; n++;
    }
    return n ? s2 / n - (s / n) ** 2 : 0;
  }


  /* ================================================================
     Yerel uygulama kaydı (Android, ARCore): frames.bin
     Her kare: 128 bayt başlık (küçük endian) + derinlik u16 (mm) W×H + güven u8 W×H + renk RGB CW×CH.
     Başlık: magic "RS3F", başlık boyu, t (f64), poz 16×f32 (kamera→dünya, OpenGL kamera, görüntü okuma yönünde),
     W, H, fx, fy, cx, cy (derinlik pikselinde), CW, CH, odak diyoptrisi, mercek durumu, AF durumu, merkez derinliği.
     Biçim Kotlin tarafındaki RecordFormat ile aynıdır (iki tarafın testleri ortak örnek dosyayla sınar).
     ================================================================ */
  function projFromIntrinsics(W, H, fx, fy, cx, cy) {
    const P = new Float32Array(16);
    P[0] = 2 * fx / W; P[8] = 1 - 2 * cx / W; P[5] = 2 * fy / H; P[9] = 2 * cy / H - 1; P[10] = -1.0002; P[11] = -1; P[14] = -0.02;
    return P;
  }
  const I4 = new Float32Array([1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1]);
  function* nativeFrames(buf) {
    const dv = new DataView(buf instanceof ArrayBuffer ? buf : buf.buffer, buf.byteOffset || 0, buf.byteLength);
    const base = buf.byteOffset || 0, ab = buf instanceof ArrayBuffer ? buf : buf.buffer;
    let o = 0, idx = 0;
    while (o + 128 <= dv.byteLength) {
      if (dv.getInt32(o, true) !== 0x52533346) throw new Error("kayıt bozuk (kare " + idx + ")");
      const hs = dv.getInt32(o + 4, true), t = dv.getFloat64(o + 8, true);
      const M = new Float32Array(16); for (let k = 0; k < 16; k++) M[k] = dv.getFloat32(o + 16 + k * 4, true);
      const W = dv.getInt32(o + 80, true), H = dv.getInt32(o + 84, true);
      const fx = dv.getFloat32(o + 88, true), fy = dv.getFloat32(o + 92, true), cx = dv.getFloat32(o + 96, true), cy = dv.getFloat32(o + 100, true);
      const CW = dv.getInt32(o + 104, true), CH = dv.getInt32(o + 108, true);
      const focusD = dv.getFloat32(o + 112, true), lensState = dv.getInt32(o + 116, true), afState = dv.getInt32(o + 120, true), centerDepth = dv.getFloat32(o + 124, true);
      const size = hs + W * H * 3 + CW * CH * 3;
      if (o + size > dv.byteLength) break; // yarım kalmış son kare
      const d16 = new Uint8Array(ab, base + o + hs, W * H * 2);
      const depth = new Float32Array(W * H), dd = new DataView(d16.buffer, d16.byteOffset, d16.byteLength);
      for (let i = 0; i < W * H; i++) depth[i] = dd.getUint16(i * 2, true) * 0.001;
      const conf = new Uint8Array(ab, base + o + hs + W * H * 2, W * H).slice();
      const rgb = new Uint8Array(ab, base + o + hs + W * H * 3, CW * CH * 3);
      const color = new Uint8Array(CW * CH * 4);
      for (let i = 0; i < CW * CH; i++) { color[i * 4] = rgb[i * 3]; color[i * 4 + 1] = rgb[i * 3 + 1]; color[i * 4 + 2] = rgb[i * 3 + 2]; color[i * 4 + 3] = 255; }
      yield { index: idx, t, M, W, H, fx, fy, cx, cy, focusD, lensState, afState, centerDepth,
        frame: { depth, conf, W, H, T: I4, Tinv: I4, P: projFromIntrinsics(W, H, fx, fy, cx, cy), M, color, CW, CH, colorFlip: true } };
      o += size; idx++;
    }
  }

  // Odak → mesafe raporu: odak sabitlenmiş karelerde mercek diyoptrisi ile merkezdeki ARCore derinliği.
  // 1/d = a·D + b modeli; kareler ikiye bölünür (çift/tek): biriyle kurulur, öbürüyle sınanır (dürüst hata).
  function focusReport(samples) {
    const ok = samples.filter((s) => s.lensState === 0 && (s.afState === 2 || s.afState === 4) && s.focusD > 0.05 && s.focusD < 20 && s.centerDepth > 0.2 && s.centerDepth < 6);
    const out = { frames: samples.length, settled: ok.length };
    if (ok.length < 20) return Object.assign(out, { ok: false, reason: "yeterli odaklı kare yok" });
    const fit = (arr) => {
      const xs = arr.map((s) => s.focusD), ys = arr.map((s) => 1 / s.centerDepth), sl = [];
      const step = Math.max(1, Math.floor(arr.length / 80));
      for (let i = 0; i < arr.length; i += step) for (let j = i + 1; j < arr.length; j += step) if (Math.abs(xs[j] - xs[i]) > 0.05) sl.push((ys[j] - ys[i]) / (xs[j] - xs[i]));
      if (sl.length < 10) return null;
      sl.sort((p, q) => p - q); const a = sl[sl.length >> 1];
      const ints = xs.map((x, k) => ys[k] - a * x).sort((p, q) => p - q);
      return { a, b: ints[ints.length >> 1] };
    };
    const xsAll = ok.map((s) => s.focusD).sort((p, q) => p - q);
    out.diopterRange = [xsAll[Math.floor(xsAll.length * 0.05)], xsAll[Math.floor(xsAll.length * 0.95)]];
    if (out.diopterRange[1] - out.diopterRange[0] < 0.15) return Object.assign(out, { ok: false, reason: "hep aynı mesafeye odaklanıldı" });
    const tr = ok.filter((_, i) => i % 2 === 0), te = ok.filter((_, i) => i % 2 === 1);
    const m = fit(tr); if (!m) return Object.assign(out, { ok: false, reason: "eğim kestirilemedi" });
    const errs = te.map((s) => { const inv = m.a * s.focusD + m.b; return inv > 0.05 ? Math.abs(1 / inv - s.centerDepth) / s.centerDepth : 1; }).sort((p, q) => p - q);
    const all = fit(ok) || m;
    return Object.assign(out, { ok: true, a: all.a, b: all.b, medRelErr: errs[errs.length >> 1], p90RelErr: errs[Math.floor(errs.length * 0.9)], tested: te.length,
      dRange: [Math.min(...ok.map((s) => s.centerDepth)), Math.max(...ok.map((s) => s.centerDepth))] });
  }

  return {
    mul4, perspective, lookAt, invertRigid, unprojectToView, transformPoint,
    TSDFVolume, removeSmallComponents, analyzeMesh, traceOuter, simplifyClosed,
    writePLY, parsePLY, computeNormals, writeOBJ, floorPlanSVG, floorPlanDXF, buildCleanModel, triangulate,
    projFromIntrinsics, nativeFrames, focusReport,
    SplatBuilder, buildSplats, fillSplatHoles, splatsFromMesh, writeSplatPLY, parseSplatPLY, colmapModel, zipStore, crc32, encodePNG, sharpness,
  };
});
