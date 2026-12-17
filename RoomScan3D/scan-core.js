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
          if (!(d > minD && d < maxD)) continue;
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
          if (!(d > minD && d < maxD)) continue;
          const sdf = d - zc;
          if (sdf < -tr) continue; // yüzeyin çok arkası: gözlenmedi
          const val = sdf >= tr ? 1 : sdf / tr;
          // ARCore derinlik hatası mesafeyle büyür → yakın ölçümler daha ağır
          const wm = Math.min(1, Math.max(0.1, 1.5 / (d * d)));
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
      for (const b of this.blocks.values()) {
        // komşu bloklar (+x, +y, +z birleşimleri)
        for (let c = 0; c < 8; c++) nb[c] = c === 0 ? b : this._block(b.bx + (c & 1), b.by + ((c >> 1) & 1), b.bz + ((c >> 2) & 1), false);
        for (let z = 0; z < B; z++) for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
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
          cells.push(gx, gy, gz, val[0], val[1], val[2], val[4]);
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
      };
      for (let k = 0; k < cells.length; k += 7) {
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
      if (opts.clean !== false) mesh = removeSmallComponents(mesh, opts.minComponent);
      return mesh;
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

    // --- 4) Izgara: duvar engelleri (dikey yüzeyler, mobilya üstü bant) ---
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const i of wallIdx) {
      const u = toU(pos[i * 3], pos[i * 3 + 2]), v = toV(pos[i * 3], pos[i * 3 + 2]);
      if (u < u0) u0 = u; if (u > u1) u1 = u; if (v < v0) v0 = v; if (v > v1) v1 = v;
    }
    const traj = (opts.trajectory || []).map(([x, z]) => [toU(x, z), toV(x, z)]);
    u0 -= 0.6; v0 -= 0.6; u1 += 0.6; v1 += 0.6;
    const GW = Math.min(1200, Math.ceil((u1 - u0) / cell)), GH = Math.min(1200, Math.ceil((v1 - v0) / cell));
    // İki bant: orta (zemin+0.3…+1.9 m; açıklık tespiti) ve üst (tavanın 10–55 cm altı; iç bölge).
    // Duvarlar tavana kadar uzanır; dolap/kapı/mobilya genelde uzanmaz → üst bant odanın gerçek kabuğudur.
    // Üç bant: orta (zemin+0.3…+1.9 m; açıklık tespiti), yüksek (zemin+1.1…+2.0 m; alçak mobilyanın üstü)
    // ve üst (tavanın 10–55 cm altı). Duvarlar tavana kadar uzanır; dolap/kapı/mobilya genelde uzanmaz →
    // üst bant odanın gerçek kabuğudur. Tavan taranmadıysa yüksek bant kullanılır.
    const obst = new Uint16Array(GW * GH), obstHigh = new Uint16Array(GW * GH), obstUp = new Uint16Array(GW * GH);
    const midLo = floorY + 0.3, midHi = Math.min(floorY + 1.9, ceilingY - 0.15);
    const hiLo = floorY + 1.1, hiHi = Math.min(floorY + 2.0, ceilingY - 0.1);
    const upLo = ceilingY - 0.55, upHi = ceilingY - 0.1;
    let nHigh = 0, nUp = 0;
    for (let i = 0; i < n; i++) {
      const y = pos[i * 3 + 1];
      if (Math.abs(nor[i * 3 + 1]) > 0.5) continue;
      const inMid = y > midLo && y < midHi, inHigh = y > hiLo && y < hiHi, inUp = ceilingDetected && y > upLo && y < upHi;
      if (!inMid && !inHigh && !inUp) continue;
      const gx = Math.floor((toU(pos[i * 3], pos[i * 3 + 2]) - u0) / cell), gy = Math.floor((toV(pos[i * 3], pos[i * 3 + 2]) - v0) / cell);
      if (gx < 0 || gx >= GW || gy < 0 || gy >= GH) continue;
      const k = gy * GW + gx;
      if (inMid && obst[k] < 65535) obst[k]++;
      if (inHigh && obstHigh[k] < 65535) { obstHigh[k]++; nHigh++; }
      if (inUp && obstUp[k] < 65535) { obstUp[k]++; nUp++; }
    }
    // Üst bant yeterince taranmışsa onu, değilse yüksek bandı kullan
    const useUp = nUp > 0.3 * nHigh * ((upHi - upLo) / Math.max(0.1, hiHi - hiLo));
    const shell = useUp ? obstUp : obstHigh;
    const isObst = new Uint8Array(GW * GH);
    for (let k = 0; k < GW * GH; k++) isObst[k] = shell[k] >= 2 ? 1 : 0;

    // Engellere uzaklık (8-komşu chamfer, hücre cinsinden)
    const dist = new Float32Array(GW * GH);
    for (let k = 0; k < GW * GH; k++) dist[k] = isObst[k] ? 0 : 1e9;
    const D1 = 1, D2 = Math.SQRT2;
    for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
      const k = y * GW + x; let d = dist[k];
      if (x > 0) d = Math.min(d, dist[k - 1] + D1);
      if (y > 0) { d = Math.min(d, dist[k - GW] + D1); if (x > 0) d = Math.min(d, dist[k - GW - 1] + D2); if (x < GW - 1) d = Math.min(d, dist[k - GW + 1] + D2); }
      dist[k] = d;
    }
    for (let y = GH - 1; y >= 0; y--) for (let x = GW - 1; x >= 0; x--) {
      const k = y * GW + x; let d = dist[k];
      if (x < GW - 1) d = Math.min(d, dist[k + 1] + D1);
      if (y < GH - 1) { d = Math.min(d, dist[k + GW] + D1); if (x < GW - 1) d = Math.min(d, dist[k + GW + 1] + D2); if (x > 0) d = Math.min(d, dist[k + GW - 1] + D2); }
      dist[k] = d;
    }

    // --- 5) İç bölge: engeller R kadar şişirilir (kapı/boşlukları kapatır), yürüyüş yolundan doldurulur ---
    let R = (opts.doorClose || 0.6) / cell; // 2R ≈ 1.2 m’ye kadar açıklık (kapı) kapanır; dar odalarda küçülür
    const cellOf = (u, v) => { const gx = Math.floor((u - u0) / cell), gy = Math.floor((v - v0) / cell); return gx >= 0 && gx < GW && gy >= 0 && gy < GH ? gy * GW + gx : -1; };
    // Tohumlar: yürüyüş yolu ve zemin görülen hücreler. Serbest bölgenin bileşenleri etiketlenir;
    // en çok yol noktası (yoksa en çok zemin) içeren ve ızgara kenarına değmeyen bileşen oda kabul edilir.
    const trajHits = new Uint32Array(GW * GH), floorHits = new Uint32Array(GW * GH);
    for (const [u, v] of traj) { const k = cellOf(u, v); if (k >= 0) trajHits[k]++; }
    for (let i = 0; i < n; i++) if (nor[i * 3 + 1] > 0.85 && Math.abs(pos[i * 3 + 1] - floorY) < 0.05) {
      const k = cellOf(toU(pos[i * 3], pos[i * 3 + 2]), toV(pos[i * 3], pos[i * 3 + 2])); if (k >= 0) floorHits[k]++;
    }
    let core, seedsUsed = 0;
    for (let attempt = 0; attempt < 3 && !seedsUsed; attempt++, R *= 0.7) {
      const label = new Int32Array(GW * GH).fill(-1);
      let best = -1, bestScore = 0;
      for (let k0 = 0; k0 < GW * GH; k0++) {
        if (label[k0] >= 0 || !(dist[k0] > R) || dist[k0] >= 1e8 || !(trajHits[k0] || floorHits[k0])) continue;
        let t = 0, f = 0, border = false;
        const stack = [k0]; label[k0] = k0;
        while (stack.length) {
          const k = stack.pop(), x = k % GW, y = (k - x) / GW;
          t += trajHits[k]; f += floorHits[k];
          if (x === 0 || y === 0 || x === GW - 1 || y === GH - 1) border = true;
          for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
            const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= GW || Y >= GH) continue;
            const j = Y * GW + X; if (label[j] >= 0 || !(dist[j] > R) || dist[j] >= 1e8) continue;
            label[j] = k0; stack.push(j);
          }
        }
        const score = (t * 1e6 + f) * (border ? 0.01 : 1);
        if (score > bestScore) { bestScore = score; best = k0; }
      }
      if (best >= 0) {
        core = new Uint8Array(GW * GH);
        for (let k = 0; k < GW * GH; k++) if (label[k] === best) core[k] = 1;
        seedsUsed = 1;
        break;
      }
    }
    if (!seedsUsed) return { ok: false, reason: "Oda iç alanı bulunamadı. Duvarları daha bütün tara." };
    // Mobilya delikleri: dışarıdan erişilemeyen hücreler de iç bölgedir
    const outside = new Uint8Array(GW * GH), st = [];
    for (let x = 0; x < GW; x++) for (const y of [0, GH - 1]) { const k = y * GW + x; if (!core[k] && !outside[k]) { outside[k] = 1; st.push(k); } }
    for (let y = 0; y < GH; y++) for (const x of [0, GW - 1]) { const k = y * GW + x; if (!core[k] && !outside[k]) { outside[k] = 1; st.push(k); } }
    while (st.length) {
      const k = st.pop(), x = k % GW, y = (k - x) / GW;
      for (const [dx, dy] of [[1, 0], [-1, 0], [0, 1], [0, -1]]) {
        const X = x + dx, Y = y + dy; if (X < 0 || Y < 0 || X >= GW || Y >= GH) continue;
        const j = Y * GW + X; if (core[j] || outside[j]) continue; outside[j] = 1; st.push(j);
      }
    }
    let touchesBorder = false;
    for (let k = 0; k < GW * GH; k++) {
      if (!outside[k]) core[k] = 1;
      if (core[k]) { const x = k % GW, y = (k - x) / GW; if (x === 0 || y === 0 || x === GW - 1 || y === GH - 1) touchesBorder = true; }
    }

    // --- 6) Kontur → sadeleştir → eksenlere oturt → R kadar dışa kaydır → duvar düzlemine yapıştır ---
    let loop = traceOuter(core, GW, GH);
    if (!loop || loop.length < 4) return { ok: false, reason: "Oda sınırı çıkarılamadı." };
    loop = loop.map(([x, y]) => [u0 + x * cell, v0 + y * cell]);
    let poly = simplifyClosed(loop, 0.07);
    const offset = R * cell + cell * 0.5;
    const lines = buildWallLines(poly, offset, planesU, planesV, opts.snap ?? 0.18);
    const polyUV = cleanPolygon(linesToPolygon(lines), 0.2);
    if (polyUV.length < 3) return { ok: false, reason: "Oda poligonu oluşturulamadı." };

    // --- 7) Duvarlar, açıklıklar ---
    const support = (u, v) => { // çizgi üzerinde duvar noktası var mı? (±10 cm)
      const gx = Math.floor((u - u0) / cell), gy = Math.floor((v - v0) / cell);
      for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) {
        const X = gx + dx, Y = gy + dy; if (X >= 0 && Y >= 0 && X < GW && Y < GH && obst[Y * GW + X] >= 1) return true;
      }
      return false;
    };
    const beyond = (u, v, ou, ov) => { // duvar çizgisinin dışında (0.3–3 m) yüzey görüldü mü?
      for (let s = 0.3; s < 4; s += cell) { const k = cellOf(u + ou * s, v + ov * s); if (k >= 0 && obst[k] >= 1) return true; }
      return false;
    };
    const walls = [];
    let area = 0, perimeter = 0;
    for (let i = 0; i < polyUV.length; i++) {
      const a = polyUV[i], b = polyUV[(i + 1) % polyUV.length];
      area += a[0] * b[1] - b[0] * a[1];
      const len = Math.hypot(b[0] - a[0], b[1] - a[1]);
      perimeter += len;
      const du = (b[0] - a[0]) / len, dv = (b[1] - a[1]) / len, ou = dv, ov = -du; // dış normal (CCW)
      const openings = [];
      let runStart = -1, runSeen = false;
      const step = 0.05;
      for (let s = 0.1; s <= len - 0.1 + 1e-9; s += step) {
        const u = a[0] + du * s, v = a[1] + dv * s;
        const has = support(u, v);
        if (!has) { if (runStart < 0) { runStart = s; runSeen = false; } if (beyond(u, v, ou, ov)) runSeen = true; }
        if ((has || s + step > len - 0.1) && runStart >= 0) {
          const end = has ? s : s + step;
          // destek penceresi (±1 hücre) boşluğu her yandan yarım hücre kadar daraltır
          const f0 = Math.max(0, runStart - cell), f1 = Math.min(len, end + cell);
          if (f1 - f0 >= 0.5) openings.push({ from: f0, to: f1, width: f1 - f0, kind: runSeen ? "açıklık" : "görünmeyen" });
          runStart = -1;
        }
      }
      walls.push({
        a: [toX(a[0], a[1]), toZ(a[0], a[1])], b: [toX(b[0], b[1]), toZ(b[0], b[1])], length: len,
        axisAligned: Math.abs(du) < 1e-6 || Math.abs(dv) < 1e-6, openings,
      });
    }
    area = Math.abs(area) / 2;
    let pu0 = Infinity, pu1 = -Infinity, pv0 = Infinity, pv1 = -Infinity;
    for (const [u, v] of polyUV) { pu0 = Math.min(pu0, u); pu1 = Math.max(pu1, u); pv0 = Math.min(pv0, v); pv1 = Math.max(pv1, v); }

    // Ölçülen zemin: yukarı bakan, zemin katmanındaki köşelerin kapladığı 5 cm hücreler
    const fcells = new Set();
    for (let i = 0; i < n; i++) if (nor[i * 3 + 1] > 0.85 && Math.abs(pos[i * 3 + 1] - floorY) < 0.04) fcells.add(Math.floor(pos[i * 3] / 0.05) * 100003 + Math.floor(pos[i * 3 + 2] / 0.05));
    const openingWidth = walls.reduce((s, w) => s + w.openings.filter((o) => o.kind === "açıklık").reduce((t, o) => t + o.width, 0), 0);

    return {
      ok: true, floorY, ceilingY, ceilingDetected, height,
      angle, polygon: polyUV.map(([u, v]) => [toX(u, v), toZ(u, v)]), polygonUV: polyUV, walls,
      area, perimeter, volume: area * height,
      wallArea: perimeter * height, // açıklıklar düşülmeden
      length: Math.max(pu1 - pu0, pv1 - pv0), width: Math.min(pu1 - pu0, pv1 - pv0),
      closed: !touchesBorder, scannedFloorArea: fcells.size * 0.0025, shellBand: useUp ? "üst" : "yüksek", closeRadius: R * cell,
      openingWidth,
      planes: { u: planesU.length, v: planesV.length },
      grid: { GW, GH, cell, u0, v0, obst, shell: isObst, core },
    };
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

  // Ölçülü SVG kat planı (oda hizalı; 1 birim = 1 cm)
  function floorPlanSVG(room, title) {
    const P = room.polygonUV;
    let u0 = Infinity, u1 = -Infinity, v0 = Infinity, v1 = -Infinity;
    for (const [u, v] of P) { u0 = Math.min(u0, u); u1 = Math.max(u1, u); v0 = Math.min(v0, v); v1 = Math.max(v1, v); }
    const pad = 90, s = 100, W = (u1 - u0) * s + pad * 2, H = (v1 - v0) * s + pad * 2 + 40;
    const X = (u) => ((u - u0) * s + pad).toFixed(1), Y = (v) => ((v - v0) * s + pad).toFixed(1);
    const m = (x) => x.toFixed(2).replace(".", ",") + " m";
    const parts = [`<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${W.toFixed(0)} ${H.toFixed(0)}" font-family="sans-serif">`,
      `<rect width="100%" height="100%" fill="#fff"/>`,
      `<polygon points="${P.map(([u, v]) => X(u) + "," + Y(v)).join(" ")}" fill="#eef6fb" stroke="#1b2a3a" stroke-width="8" stroke-linejoin="miter"/>`];
    P.forEach((a, i) => {
      const b = P[(i + 1) % P.length], w = room.walls[i];
      const du = b[0] - a[0], dv = b[1] - a[1], l = Math.hypot(du, dv), ou = dv / l, ov = -du / l;
      for (const o of w.openings) {
        const s0 = o.from / l, s1 = o.to / l;
        parts.push(`<line x1="${X(a[0] + du * s0)}" y1="${Y(a[1] + dv * s0)}" x2="${X(a[0] + du * s1)}" y2="${Y(a[1] + dv * s1)}" stroke="${o.kind === "açıklık" ? "#fff" : "#f0a030"}" stroke-width="${o.kind === "açıklık" ? 10 : 6}"${o.kind === "açıklık" ? "" : ' stroke-dasharray="10 8"'}/>`);
      }
      const mu = (a[0] + b[0]) / 2 + ou * 0.38, mv = (a[1] + b[1]) / 2 + ov * 0.38;
      const ang = (Math.atan2(dv, du) * 180) / Math.PI, rot = ang > 90 || ang < -90 ? ang + 180 : ang;
      parts.push(`<text x="${X(mu)}" y="${Y(mv)}" font-size="26" text-anchor="middle" dominant-baseline="middle" fill="#0b5d80" transform="rotate(${rot.toFixed(1)} ${X(mu)} ${Y(mv)})">${m(w.length)}</text>`);
    });
    let cu = 0, cv = 0; for (const [u, v] of P) { cu += u; cv += v; } cu /= P.length; cv /= P.length;
    parts.push(`<text x="${X(cu)}" y="${Y(cv)}" font-size="34" font-weight="bold" text-anchor="middle" fill="#1b2a3a">${room.area.toFixed(1).replace(".", ",")} m²</text>`);
    parts.push(`<text x="${X(cu)}" y="${(+Y(cv) + 38).toFixed(1)}" font-size="22" text-anchor="middle" fill="#555">Tavan ${m(room.height)}</text>`);
    parts.push(`<text x="20" y="${(H - 16).toFixed(0)}" font-size="20" fill="#555">${(title || "RoomScan 3D").replace(/[<&]/g, "")} · ölçek 1 m = 100 birim</text>`);
    parts.push(`<line x1="${(W - 140).toFixed(0)}" y1="${(H - 22).toFixed(0)}" x2="${(W - 40).toFixed(0)}" y2="${(H - 22).toFixed(0)}" stroke="#1b2a3a" stroke-width="6"/><text x="${(W - 90).toFixed(0)}" y="${(H - 32).toFixed(0)}" font-size="18" text-anchor="middle">1 m</text>`);
    parts.push("</svg>");
    return parts.join("\n");
  }

  return {
    mul4, perspective, lookAt, invertRigid, unprojectToView, transformPoint,
    TSDFVolume, removeSmallComponents, analyzeMesh, traceOuter, simplifyClosed,
    writePLY, parsePLY, computeNormals, writeOBJ, floorPlanSVG,
  };
});
