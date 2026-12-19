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
  // Kenar (uçan piksel) maskesi: komşusuyla derinlik farkı büyük olan pikseller ön/arka plan karışımıdır
  // (ToF/stereo sensörlerin hepsinde) → güncellemeye katılmaz. Güveni düşük pikseller geçersiz sayılır
  // (yoksa her hatalı ölçüm komşularını da "kenar" yapar).
  function edgeMask(depth, conf, W, H, minConf) {
    const edge = new Uint8Array(W * H);
    const ok = (i) => depth[i] > 0 && (!conf || conf[i] >= minConf);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c, d = depth[i]; if (!ok(i)) continue;
      const lim = 0.04 + 0.03 * d * d;
      if ((c + 1 < W && ok(i + 1) && Math.abs(depth[i + 1] - d) > lim) || (r + 1 < H && ok(i + W) && Math.abs(depth[i + W] - d) > lim)) {
        edge[i] = 1; if (c + 1 < W) edge[i + 1] = 1; if (r + 1 < H) edge[i + W] = 1;
      }
    }
    return edge;
  }
  // Paralel füzyonda bloğun sahibi olan işçi: komşu bloklar farklı işçilere dağılır (yük dengesi)
  const blockOwner = (x, y, z, n) => (((x * 73856093) ^ (y * 19349663) ^ (z * 83492791)) >>> 0) % n;
  const key3 = (x, y, z) => ((x + 65536) * 131072 + (y + 65536)) * 131072 + (z + 65536);

  class TSDFVolume {
    constructor(opts = {}) {
      this.voxel = opts.voxel || 0.03;
      this.trunc = opts.trunc || Math.max(0.06, this.voxel * 3.5);
      this.maxWeight = opts.maxWeight || 40;
      this.minDepth = opts.minDepth || 0.25;
      this.maxDepth = opts.maxDepth || 4;
      this.edgeFilter = opts.edgeFilter !== false;
      // Geliş açısına göre ağırlık: denendi (sentetik ve TUM), doğruluğu artırmadı → varsayılan kapalı (README)
      this.angleWeight = opts.angleWeight === true;
      this.blocks = new Map();
      this.frames = 0;
      this.trajectory = []; // [x, z] — odadaki yürüyüş yolu (kat planı tohumları)
      // Paralel füzyon: { i, n } verilirse bu hacim yalnızca blockOwner(...) === i olan blokları tutar.
      // Bloklar birbirinden bağımsız güncellendiği için parçaların birleşimi tek işçinin sonucuyla birebir aynıdır.
      this.shard = opts.shard || null;
    }
    // Blokları aktarılabilir düz dizilere çevir (işçiler arası sıfır kopya). Hacim boşalır.
    exportBlocks() {
      const n = this.blocks.size, xyz = new Int32Array(n * 3), t = new Float32Array(n * B3), w = new Float32Array(n * B3), rgb = new Uint8Array(n * B3 * 3);
      let k = 0;
      for (const b of this.blocks.values()) {
        xyz[k * 3] = b.bx; xyz[k * 3 + 1] = b.by; xyz[k * 3 + 2] = b.bz;
        t.set(b.t, k * B3); w.set(b.w, k * B3); rgb.set(b.rgb, k * B3 * 3); k++;
      }
      this.blocks = new Map(); this._chunks = null; this._dirty = new Set();
      return { n, xyz, t, w, rgb };
    }
    importBlocks(e) {
      for (let k = 0; k < e.n; k++) {
        const b = this._block(e.xyz[k * 3], e.xyz[k * 3 + 1], e.xyz[k * 3 + 2], true);
        b.t = e.t.subarray(k * B3, (k + 1) * B3); b.w = e.w.subarray(k * B3, (k + 1) * B3); b.rgb = e.rgb.subarray(k * B3 * 3, (k + 1) * B3 * 3);
        if (this._dirty) this._dirty.add(b);
      }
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
    // Derinlik ölçümlerinin ±trunc çevresindeki blokları ziyaret et (tekrarlar olabilir)
    _visitBlocks(f, Minv, visit) {
      const { depth, W, H, Tinv, P, M } = f;
      const conf = f.conf || null, minConf = f.minConf ?? 40;
      const bs = this.voxel * B, tr = this.trunc, minD = this.minDepth, maxD = this.maxDepth;
      const cx = M[12], cy = M[13], cz = M[14];
      const p = [0, 0, 0], w = [0, 0, 0];
      let lqx = 1e9, lqy = 1e9, lqz = 1e9;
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
            const qx = Math.floor((w[0] + dx * s) / bs), qy = Math.floor((w[1] + dy * s) / bs), qz = Math.floor((w[2] + dz * s) / bs);
            if (qx === lqx && qy === lqy && qz === lqz) continue; // komşu pikseller çoğunlukla aynı bloğa düşer
            lqx = qx; lqy = qy; lqz = qz;
            visit(qx, qy, qz);
          }
        }
      }
    }
    // Yürüyüş yolu (25 cm'de bir)
    addTrajectory(M) {
      const cx = M[12], cz = M[14], tl = this.trajectory[this.trajectory.length - 1];
      if (!tl || Math.hypot(tl[0] - cx, tl[1] - cz) > 0.25) this.trajectory.push([cx, cz]);
    }
    // Piksel ağırlıkları (0–255; 0 = kullanma): kenar (uçan piksel) maskesi × geliş açısı ağırlığı.
    // Geliş açısı: yüzey normali (komşu piksellerin 3B noktalarından) ile bakış ışını arasındaki açının kosinüsü.
    // Yüzeye eğik bakan ölçüm hem daha gürültülü hem de voksellere yanlış dağılır; aynı yer başka bir açıdan
    // daha dik görüldüğünde o ölçüm baskın gelir — farklı açılardan gelen görüşler modeli böyle düzeltir.
    pixelWeights(f) {
      const angle = this.angleWeight === true, edgeF = this.edgeFilter !== false;
      if (!angle && !edgeF) return null;
      const { depth, W, H, P, Tinv } = f, conf = f.conf || null, minConf = f.minConf ?? 40;
      const pw = new Uint8Array(W * H);
      const edge = edgeF ? edgeMask(depth, conf, W, H, minConf) : null;
      let X = null;
      if (angle) {
        X = new Float32Array(W * H * 3); const p = [0, 0, 0];
        for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
          const i = r * W + c, d = depth[i]; if (!(d > 0)) continue;
          const u = (c + 0.5) / W, v = (r + 0.5) / H;
          unprojectToView(P, Tinv[0] * u + Tinv[4] * v + Tinv[12], Tinv[1] * u + Tinv[5] * v + Tinv[13], d, p);
          X[i * 3] = p[0]; X[i * 3 + 1] = p[1]; X[i * 3 + 2] = p[2];
        }
      }
      const minW = this.minAngleWeight ?? 0.15;
      for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
        const i = r * W + c;
        if (edge && edge[i]) continue;
        let w = 1;
        if (angle && depth[i] > 0) {
          // komşular: sağ/sol ve alt/üst (hangisi geçerliyse)
          const cx = c + 1 < W && depth[i + 1] > 0 ? i + 1 : c > 0 && depth[i - 1] > 0 ? i - 1 : -1;
          const cy = r + 1 < H && depth[i + W] > 0 ? i + W : r > 0 && depth[i - W] > 0 ? i - W : -1;
          if (cx >= 0 && cy >= 0) {
            const ax = X[cx * 3] - X[i * 3], ay = X[cx * 3 + 1] - X[i * 3 + 1], az = X[cx * 3 + 2] - X[i * 3 + 2];
            const bx = X[cy * 3] - X[i * 3], by = X[cy * 3 + 1] - X[i * 3 + 1], bz = X[cy * 3 + 2] - X[i * 3 + 2];
            const nx = ay * bz - az * by, ny = az * bx - ax * bz, nz = ax * by - ay * bx;
            const nl = Math.hypot(nx, ny, nz), rl = Math.hypot(X[i * 3], X[i * 3 + 1], X[i * 3 + 2]);
            if (nl > 0 && rl > 0) w = Math.max(minW, Math.abs(nx * X[i * 3] + ny * X[i * 3 + 1] + nz * X[i * 3 + 2]) / (nl * rl));
          }
        }
        pw[i] = Math.max(1, Math.round(w * 255));
      }
      return pw;
    }
    // Paralel füzyon planı: n parçanın her biri için bu karede güncellenecek blok listesi + ortak kenar maskesi
    planFrame(f, n) {
      const seen = new Set(), lists = Array.from({ length: n }, () => []);
      this._visitBlocks(f, null, (x, y, z) => {
        const k = key3(x, y, z); if (seen.has(k)) return; seen.add(k);
        lists[blockOwner(x, y, z, n)].push(x, y, z);
      });
      return { lists: lists.map((l) => Int32Array.from(l)), pw: this.pixelWeights(f) };
    }
    integrate(f) {
      const { depth, W, H, T, Tinv, P, M } = f;
      const conf = f.conf || null, minConf = f.minConf ?? 40;
      const Minv = f.Minv || invertRigid(M);
      const vs = this.voxel, bs = vs * B, tr = this.trunc, minD = this.minDepth, maxD = this.maxDepth;
      const stamp = ++this.frames;
      const touched = [];
      const cx = M[12], cy = M[13], cz = M[14];
      const shard = this.shard || null;
      // 1) Blok tahsisi: her derinlik ölçümünün ±trunc çevresi. Paralel füzyonda ana işçi bunu bir kez yapıp
      // her parçaya kendi blok listesini ve kenar maskesini gönderir (f.plan); parçalar yalnızca vokselleri günceller.
      if (f.plan) {
        const L = f.plan.blocks;
        for (let k = 0; k < L.length; k += 3) { const b = this._block(L[k], L[k + 1], L[k + 2], true); if (b.stamp !== stamp) { b.stamp = stamp; touched.push(b); } }
      } else this._visitBlocks(f, Minv, (qx, qy, qz) => {
        if (shard && blockOwner(qx, qy, qz, shard.n) !== shard.i) return; // paralel füzyon: bu blok başka işçinin
        const b = this._block(qx, qy, qz, true);
        if (b.stamp !== stamp) { b.stamp = stamp; touched.push(b); }
      });
      if (!this._dirty) this._dirty = new Set();
      // 1b) Piksel ağırlıkları: kenar (uçan piksel) maskesi ve geliş açısı
      const pw = f.plan ? f.plan.pw : this.pixelWeights(f);
      // 2) Projektif TSDF güncellemesi: her vokseli derinlik görüntüsüne izdüşür
      const color = f.color, CW = f.CW, CH = f.CH, flip = !!f.colorFlip;
      const colorBand = tr * 0.6;
      let updated = 0;
      // Kamera uzayı ve kırpma uzayı koordinatları x boyunca doğrusal: satır başında bir kez hesaplanıp adım adım ilerletilir
      // (voksel başına 1 bölme). Görüntü ızgarasına geçiş (T) de doğrusal olduğundan nx,ny yerine doğrudan u,v adımlanır.
      const A0 = P[0] * Minv[0] + P[4] * Minv[1] + P[8] * Minv[2], A1 = P[0] * Minv[4] + P[4] * Minv[5] + P[8] * Minv[6], A2 = P[0] * Minv[8] + P[4] * Minv[9] + P[8] * Minv[10], A3 = P[0] * Minv[12] + P[4] * Minv[13] + P[8] * Minv[14] + P[12];
      const B0 = P[1] * Minv[0] + P[5] * Minv[1] + P[9] * Minv[2], B1 = P[1] * Minv[4] + P[5] * Minv[5] + P[9] * Minv[6], B2 = P[1] * Minv[8] + P[5] * Minv[9] + P[9] * Minv[10], B3c = P[1] * Minv[12] + P[5] * Minv[13] + P[9] * Minv[14] + P[13];
      const W0 = P[3] * Minv[0] + P[7] * Minv[1] + P[11] * Minv[2], W1 = P[3] * Minv[4] + P[7] * Minv[5] + P[11] * Minv[6], W2 = P[3] * Minv[8] + P[7] * Minv[9] + P[11] * Minv[10], W3 = P[3] * Minv[12] + P[7] * Minv[13] + P[11] * Minv[14] + P[15];
      const Z0 = -Minv[2], Z1 = -Minv[6], Z2 = -Minv[10], Z3 = -Minv[14];
      const T0 = T[0], T1 = T[1], T4 = T[4], T5 = T[5], T12 = T[12], T13 = T[13];
      const dA = A0 * vs, dB = B0 * vs, dW = W0 * vs, dZ = Z0 * vs;
      for (const b of touched) {
        const ox = b.bx * B, oy = b.by * B, oz = b.bz * B, bt = b.t, bw = b.w, brgb = b.rgb;
        for (let z = 0; z < B; z++) for (let y = 0; y < B; y++) {
          const X0 = (ox + 0.5) * vs, Y = (oy + y + 0.5) * vs, Z = (oz + z + 0.5) * vs;
          let ca = A0 * X0 + A1 * Y + A2 * Z + A3, cb = B0 * X0 + B1 * Y + B2 * Z + B3c, cw = W0 * X0 + W1 * Y + W2 * Z + W3, zc = Z0 * X0 + Z1 * Y + Z2 * Z + Z3;
          for (let x = 0; x < B; x++, ca += dA, cb += dB, cw += dW, zc += dZ) {
            if (zc < minD) continue;
            const iw = 1 / cw, nx = (ca * iw + 1) * 0.5, ny = (1 - cb * iw) * 0.5;
            if (!(nx >= 0 && nx < 1 && ny >= 0 && ny < 1)) continue;
            const u = T0 * nx + T4 * ny + T12, v = T1 * nx + T5 * ny + T13;
            const col = Math.floor(u * W), row = Math.floor(v * H);
            if (col < 0 || col >= W || row < 0 || row >= H) continue;
            const pi = row * W + col, d = depth[pi];
            const pwv = pw ? pw[pi] : 255;
            if (!(d > minD && d < maxD) || pwv === 0) continue;
            // ARCore ham derinlik güveni (yalnızca yerel uygulamada; WebXR vermez): düşük güvenli ölçüm atılır, kalanı ağırlıklanır
            let cwt = 1;
            if (conf) { const q = conf[pi]; if (q < minConf) continue; cwt = 0.3 + 0.7 * q / 255; }
            const sdf = d - zc;
            if (sdf < -tr) continue; // yüzeyin çok arkası: gözlenmedi
            const val = sdf >= tr ? 1 : sdf / tr;
            // ARCore: en doğru aralık 0,5–5 m. Hata mesafeyle büyür → yakın ölçüm daha ağır, ama uzak duvarlar
            // (2–4 m) modelden düşmesin diye ağırlık 1/d ile yumuşak azalır (eski 1,5/d² gerçek veride çok seyrekti)
            const wm = Math.min(1, Math.max(0.25, 1.2 / d)) * cwt;
            // geliş açısı yalnızca ETKİYİ belirler (ortalamadaki pay); gözlem sayısı/güven (ağırlık) değişmez, böylece
            // eğik görülen yerler (kapı pervazı, uzak zemin) eşiklerin altında kalıp modelden düşmez
            const wa = wm * (pwv / 255);
            const i = (z * B + y) * B + x;
            const w0 = bw[i], nw = w0 + wm;
            bt[i] = (bt[i] * w0 + val * wa) / (w0 + wa);
            bw[i] = Math.min(nw, this.maxWeight);
            updated++;
            if (color && sdf < colorBand && sdf > -colorBand) {
              let ccx = Math.floor(nx * CW), ccy = flip ? Math.floor(ny * CH) : Math.floor((1 - ny) * CH);
              if (ccx >= CW) ccx = CW - 1; if (ccy >= CH) ccy = CH - 1; if (ccy < 0) ccy = 0;
              const o = (ccy * CW + ccx) * 4, a = wm / nw, j = i * 3;
              brgb[j] += (color[o] - brgb[j]) * a;
              brgb[j + 1] += (color[o + 1] - brgb[j + 1]) * a;
              brgb[j + 2] += (color[o + 2] - brgb[j + 2]) * a;
            }
          }
        }
        this._dirty.add(b);
      }
      this.addTrajectory(M);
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
      // Hız: köşe/üçgen dizileri büyüyen typed array; hücre→köşe eşlemesi blok başına Int32Array(512)
      // (sayısal Map anahtarları yerine), köşe okumaları blok içinde doğrudan indeksle.
      let cap = 1 << 14, nV = 0;
      let P = new Float64Array(cap * 3), N = new Float32Array(cap * 3), Cl = new Float32Array(cap * 3), W8 = opts.weights ? new Float32Array(cap) : null;
      const grow = () => {
        cap *= 2;
        const g = (a, n) => { const r = new a.constructor(n); r.set(a); return r; };
        P = g(P, cap * 3); N = g(N, cap * 3); Cl = g(Cl, cap * 3); if (W8) W8 = g(W8, cap);
      };
      const vtabs = new Map(), cb8 = new Array(8), ci8 = new Int32Array(8);
      let cells = new Float64Array(1 << 14), nC = 0;
      const cellOwner = [], triOwner = own ? [] : null;
      const CX = Int8Array.from(CORN.map((q) => q[0])), CY = Int8Array.from(CORN.map((q) => q[1])), CZ = Int8Array.from(CORN.map((q) => q[2]));
      const EA = Int8Array.from(EDGES.map((e) => e[0])), EC = Int8Array.from(EDGES.map((e) => e[1]));
      for (const [b, edgeOnly] of work) {
        // komşu bloklar (+x, +y, +z birleşimleri)
        for (let c = 0; c < 8; c++) nb[c] = c === 0 ? b : this._block(b.bx + (c & 1), b.by + ((c >> 1) & 1), b.bz + ((c >> 2) & 1), false);
        const isOwn = !own || own.has(b);
        const bt = b.t, bw = b.w;
        let vt = null;
        for (let z = 0; z < B; z++) for (let y = 0; y < B; y++) for (let x = 0; x < B; x++) {
          // hızlı ret: hücrenin ilk köşesi boş alan / gözlenmemişse hücre yüzey içermez
          const i0 = (z * B + y) * B + x, t0 = bt[i0];
          if (bw[i0] < minW || t0 >= 0.999 || t0 <= -0.999) continue;
          if (edgeOnly && !edgeOnly.some(([dx, dy, dz]) => (!dx || x === B - 1) && (!dy || y === B - 1) && (!dz || z === B - 1))) continue;
          let ok = true, neg = 0;
          const inner = x < B - 1 && y < B - 1 && z < B - 1;
          for (let c = 0; c < 8; c++) {
            let X = x + CX[c], Y = y + CY[c], Z = z + CZ[c], bb = b;
            if (!inner) {
              let s = 0;
              if (X === B) { X = 0; s |= 1; } if (Y === B) { Y = 0; s |= 2; } if (Z === B) { Z = 0; s |= 4; }
              bb = nb[s];
              if (!bb) { ok = false; break; }
            }
            const i = (Z * B + Y) * B + X;
            const w = bb.w[i], t = bb.t[i];
            if (w < minW || t >= 0.999 || t <= -0.999) { ok = false; break; }
            val[c] = t; wt[c] = w; cb8[c] = bb; ci8[c] = i;
            if (t < 0) neg++;
          }
          if (!ok || neg === 0 || neg === 8) continue;
          // renk yalnızca yüzey geçen hücrelerde okunur (bant içindeki hücrelerin çoğu işaret değiştirmez)
          for (let c = 0; c < 8; c++) { const rg = cb8[c].rgb, i3 = ci8[c] * 3; rgbs[c * 3] = rg[i3]; rgbs[c * 3 + 1] = rg[i3 + 1]; rgbs[c * 3 + 2] = rg[i3 + 2]; }
          // köşe konumu: işaret değiştiren kenarlardaki sıfır geçişlerinin ortalaması
          let sx = 0, sy = 0, sz = 0, cnt = 0, r = 0, g = 0, bl = 0;
          for (let e = 0; e < 12; e++) {
            const a = EA[e], c = EC[e], va = val[a], vc = val[c];
            if ((va < 0) === (vc < 0)) continue;
            const t = va / (va - vc);
            sx += CX[a] + (CX[c] - CX[a]) * t;
            sy += CY[a] + (CY[c] - CY[a]) * t;
            sz += CZ[a] + (CZ[c] - CZ[a]) * t;
            r += rgbs[a * 3] * (1 - t) + rgbs[c * 3] * t;
            g += rgbs[a * 3 + 1] * (1 - t) + rgbs[c * 3 + 1] * t;
            bl += rgbs[a * 3 + 2] * (1 - t) + rgbs[c * 3 + 2] * t;
            cnt++;
          }
          const gx = b.bx * B + x, gy = b.by * B + y, gz = b.bz * B + z;
          // normal: TSDF gradyanı (boş alana, yani kameraya doğru)
          const nxg = (val[1] + val[3] + val[5] + val[7]) - (val[0] + val[2] + val[4] + val[6]);
          const nyg = (val[2] + val[3] + val[6] + val[7]) - (val[0] + val[1] + val[4] + val[5]);
          const nzg = (val[4] + val[5] + val[6] + val[7]) - (val[0] + val[1] + val[2] + val[3]);
          const nl = Math.hypot(nxg, nyg, nzg) || 1;
          if (!vt) { vt = new Int32Array(B3).fill(-1); vtabs.set(key3(b.bx, b.by, b.bz), vt); }
          vt[i0] = nV;
          if (nV === cap) grow();
          const o = nV * 3;
          P[o] = (gx + 0.5 + sx / cnt) * vs; P[o + 1] = (gy + 0.5 + sy / cnt) * vs; P[o + 2] = (gz + 0.5 + sz / cnt) * vs;
          N[o] = nxg / nl; N[o + 1] = nyg / nl; N[o + 2] = nzg / nl;
          Cl[o] = r / cnt; Cl[o + 1] = g / cnt; Cl[o + 2] = bl / cnt;
          if (W8) W8[nV] = Math.min(wt[0], wt[1], wt[2], wt[3], wt[4], wt[5], wt[6], wt[7]);
          nV++;
          if (isOwn) {
            if (nC + 7 > cells.length) { const r2 = new Float64Array(cells.length * 2); r2.set(cells); cells = r2; }
            cells[nC] = gx; cells[nC + 1] = gy; cells[nC + 2] = gz; cells[nC + 3] = val[0]; cells[nC + 4] = val[1]; cells[nC + 5] = val[2]; cells[nC + 6] = val[4]; nC += 7;
            if (own) cellOwner.push(b);
          }
        }
      }
      // Yüzler: hücrenin alt köşesinden çıkan +x, +y, +z kenarları
      let I = new Uint32Array(1 << 15), nI = 0;
      let lbx = 1e9, lby = 1e9, lbz = 1e9, ltab = null;
      const get = (x, y, z) => {
        const bx = x >> 3, by = y >> 3, bz = z >> 3;
        if (bx !== lbx || by !== lby || bz !== lbz) { lbx = bx; lby = by; lbz = bz; ltab = vtabs.get(key3(bx, by, bz)) || null; }
        if (!ltab) return -1;
        return ltab[((z & 7) * B + (y & 7)) * B + (x & 7)];
      };
      const quad = (a, b, c, d, axis, positive) => {
        if (a < 0 || b < 0 || c < 0 || d < 0) return;
        // yönelim: yüz normali gradyanla (boş alana doğru) aynı yönde olsun
        const ax = P[a * 3], ay = P[a * 3 + 1], az = P[a * 3 + 2];
        const ux = P[b * 3] - ax, uy = P[b * 3 + 1] - ay, uz = P[b * 3 + 2] - az;
        const wx = P[c * 3] - ax, wy = P[c * 3 + 1] - ay, wz = P[c * 3 + 2] - az;
        const cr = axis === 0 ? uy * wz - uz * wy : axis === 1 ? uz * wx - ux * wz : ux * wy - uy * wx;
        if (nI + 6 > I.length) { const r2 = new Uint32Array(I.length * 2); r2.set(I); I = r2; }
        if ((cr > 0) === positive) { I[nI++] = a; I[nI++] = b; I[nI++] = c; I[nI++] = a; I[nI++] = c; I[nI++] = d; }
        else { I[nI++] = a; I[nI++] = c; I[nI++] = b; I[nI++] = a; I[nI++] = d; I[nI++] = c; }
        if (triOwner) triOwner.push(curOwner, curOwner);
      };
      let curOwner = null;
      for (let k = 0; k < nC; k += 7) {
        if (triOwner) curOwner = cellOwner[k / 7];
        const gx = cells[k], gy = cells[k + 1], gz = cells[k + 2], v0 = cells[k + 3], vx = cells[k + 4], vy = cells[k + 5], vz = cells[k + 6];
        // +x kenarı: (gx,gy,gz)-(gx+1,gy,gz); paylaşan hücreler y,z yönünde -1
        if ((v0 < 0) !== (vx < 0)) quad(get(gx, gy, gz), get(gx, gy - 1, gz), get(gx, gy - 1, gz - 1), get(gx, gy, gz - 1), 0, vx > v0);
        if ((v0 < 0) !== (vy < 0)) quad(get(gx, gy, gz), get(gx, gy, gz - 1), get(gx - 1, gy, gz - 1), get(gx - 1, gy, gz), 1, vy > v0);
        if ((v0 < 0) !== (vz < 0)) quad(get(gx, gy, gz), get(gx - 1, gy, gz), get(gx - 1, gy - 1, gz), get(gx, gy - 1, gz), 2, vz > v0);
      }
      const col8 = new Uint8Array(nV * 3);
      for (let i = 0; i < nV * 3; i++) { const c = Math.round(Cl[i]); col8[i] = c < 0 ? 0 : c > 255 ? 255 : c; }
      let mesh = {
        pos: Float32Array.from(P.subarray(0, nV * 3)), nor: N.slice(0, nV * 3), col: col8,
        idx: I.slice(0, nI), vcount: nV, tcount: nI / 3,
      };
      if (W8) mesh.wgt = W8.slice(0, nV);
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

  /** ARCore düzlemlerinden zemin: yukarı bakan, en az 0,5 m² düzlemlerin alan ağırlıklı en alçak kümesi. */
  function floorFromPlanes(planes) {
    if (!planes || !planes.length) return null;
    const up = planes.filter((p) => p.type === "up" && (p.area || 0) >= 0.5).sort((a, b) => a.y - b.y);
    if (!up.length) return null;
    const lo = up[0].y, grp = up.filter((p) => p.y < lo + 0.1);
    let w = 0, y = 0; for (const p of grp) { w += p.area; y += p.area * p.y; }
    return y / w;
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
    // ARCore'un tanıdığı zemin düzlemi (varsa): ağda zemin az taranmış olsa da zemin yüksekliği bilinir
    const arFloor = floorFromPlanes(opts.arPlanes);
    if (!upPeaks.length && arFloor == null) return { ok: false, reason: "Zemin taranmadı. Telefonu aşağı eğerek zemini tara." };
    let floorY, floorSource = "ağ";
    if (upPeaks.length) {
      const maxUp = Math.max(...upPeaks.map((p) => p.support));
      const cand = upPeaks.filter((p) => p.support >= 0.25 * maxUp).sort((a, b) => a.c - b.c);
      floorY = cand[0].c;
      if (arFloor != null) { // ARCore zemini ağdaki bir katmanla örtüşüyorsa onu seç (alçak mobilya/halı yerine gerçek zemin)
        const near = upPeaks.filter((p) => Math.abs(p.c - arFloor) < 0.08).sort((a, b) => b.support - a.support)[0];
        if (near) { floorY = near.c; floorSource = "ağ + ARCore"; } else if (arFloor < floorY - 0.05) { floorY = arFloor; floorSource = "ARCore"; }
      }
    } else { floorY = arFloor; floorSource = "ARCore"; }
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
    // normal açıları ve 4θ trigonometrisi bir kez hesaplanır (üç geçişte yeniden kullanılır)
    const TH = new Float64Array(wallIdx.length), C4 = new Float64Array(wallIdx.length), S4 = new Float64Array(wallIdx.length);
    wallIdx.forEach((i, k) => { const th = Math.atan2(nor[i * 3 + 2], nor[i * 3]); TH[k] = th; C4[k] = Math.cos(4 * th); S4[k] = Math.sin(4 * th); });
    for (let pass = 0; pass < 3; pass++) {
      let c4 = 0, s4 = 0;
      for (let k = 0; k < TH.length; k++) {
        const th = TH[k];
        if (pass > 0) { // yalnızca eksene yakın normaller (eğik duvar/mobilya etkisini azalt)
          let d = (((th - angle) % (Math.PI / 2)) + Math.PI / 2) % (Math.PI / 2);
          if (d > Math.PI / 4) d -= Math.PI / 2;
          if (Math.abs(d) > (pass === 1 ? 0.25 : 0.12)) continue;
        }
        c4 += C4[k]; s4 += S4[k];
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
        if (x + 1 < GW && !core[k + 1] && !outside[k + 1]) { outside[k + 1] = 1; st.push(k + 1); }
        if (x > 0 && !core[k - 1] && !outside[k - 1]) { outside[k - 1] = 1; st.push(k - 1); }
        if (y + 1 < GH && !core[k + GW] && !outside[k + GW]) { outside[k + GW] = 1; st.push(k + GW); }
        if (y > 0 && !core[k - GW] && !outside[k - GW]) { outside[k - GW] = 1; st.push(k - GW); }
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
      ok: true, floorY, floorSource, ceilingY, ceilingDetected, height: H, angle,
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
  /**
   * Otomatik tamamlama: oda düzeninden (zemin, duvarlar, tavan düzlemleri) taranmamış yüzey hücrelerini bul ve doldur.
   * Kapı / pencere / geçit boşlukları açık kalır. Dolgunun rengi, aynı yüzeyde taranmış komşu hücrelerden yayılır.
   * Dolgu yüzeyin 1 cm arkasına konur ve delik kenarında bir hücre taşar: taranmış yüzey önde kalır, çatlak kalmaz.
   */
  function autoComplete(res, mesh, opts = {}) {
    if (!res || !res.ok || !mesh || !mesh.vcount) return null;
    const cs = opts.cell ?? 0.05, back = opts.back ?? 0.01, tol = opts.tol ?? 0.06;
    const y0 = res.floorY, y1 = res.ceilingY ?? res.floorY + res.height, H = y1 - y0;
    // taranmış köşeler: 5 cm kutularda (konum + renk)
    const bins = new Map(), key = (x, y, z) => `${Math.floor(x / cs)},${Math.floor(y / cs)},${Math.floor(z / cs)}`;
    for (let i = 0; i < mesh.vcount; i++) { const k = key(mesh.pos[i * 3], mesh.pos[i * 3 + 1], mesh.pos[i * 3 + 2]); let b = bins.get(k); if (!b) bins.set(k, (b = [])); b.push(i); }
    // kamera rengi var mı? (renksiz ağda köşeler siyahtır: o zaman yüzey türüne göre varsayılan renk)
    let hasCol = false;
    if (mesh.col && mesh.col.length) { let lit = 0, n0 = 0; const st = Math.max(1, Math.floor(mesh.vcount / 3000)); for (let i = 0; i < mesh.vcount; i += st, n0++) if (mesh.col[i * 3] + mesh.col[i * 3 + 1] + mesh.col[i * 3 + 2] > 30) lit++; hasCol = lit > n0 * 0.3; }
    const pos = [], nor = [], col = [], idx = [], mark = [];
    const stats = { floor: 0, walls: 0, ceiling: 0, surface: 0, scanned: 0 };
    // bir yüzey: başlangıç O, eksenler U (uzunluk nu), V (uzunluk nv), normal N (odaya bakan); hücre maskesi `skip`
    const surface = (O, U, nu, V, nv, N, kind, skip) => {
      const W = Math.max(1, Math.round(nu / cs)), Hh = Math.max(1, Math.round(nv / cs)), du = nu / W, dv = nv / Hh;
      const cov = new Uint8Array(W * Hh), cr = new Float32Array(W * Hh * 3), valid = new Uint8Array(W * Hh);
      for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) {
        const c = j * W + i, a = (i + 0.5) * du, b = (j + 0.5) * dv;
        if (skip && skip(a, b)) continue;
        valid[c] = 1;
        const X = [O[0] + U[0] * a + V[0] * b, O[1] + U[1] * a + V[1] * b, O[2] + U[2] * a + V[2] * b];
        let r = 0, g = 0, bl = 0, n = 0;
        for (let k = -1; k <= 1; k++) {
          const P = [X[0] + N[0] * k * cs, X[1] + N[1] * k * cs, X[2] + N[2] * k * cs], L = bins.get(key(P[0], P[1], P[2])); if (!L) continue;
          for (const vi of L) {
            const dx = mesh.pos[vi * 3] - X[0], dy = mesh.pos[vi * 3 + 1] - X[1], dz = mesh.pos[vi * 3 + 2] - X[2];
            if (Math.abs(dx * N[0] + dy * N[1] + dz * N[2]) > tol) continue;
            if (Math.abs(dx * U[0] + dy * U[1] + dz * U[2]) > du * 0.75 || Math.abs(dx * V[0] + dy * V[1] + dz * V[2]) > dv * 0.75) continue;
            n++; if (hasCol) { r += mesh.col[vi * 3]; g += mesh.col[vi * 3 + 1]; bl += mesh.col[vi * 3 + 2]; }
          }
        }
        if (n) { cov[c] = 1; cr[c * 3] = r / n; cr[c * 3 + 1] = g / n; cr[c * 3 + 2] = bl / n; }
      }
      // renk yayma: taranmış hücrelerden çok kaynaklı genişlik öncelikli arama
      const have = cov.slice(), q = [];
      for (let c = 0; c < W * Hh; c++) if (have[c]) q.push(c);
      const fb = kind === "floor" ? [150, 140, 128] : kind === "ceiling" ? [225, 225, 222] : [200, 196, 188];
      if (!q.length || !hasCol) for (let c = 0; c < W * Hh; c++) if (!have[c]) { cr[c * 3] = fb[0]; cr[c * 3 + 1] = fb[1]; cr[c * 3 + 2] = fb[2]; have[c] = 1; }
      for (let h = 0; h < q.length; h++) {
        const c = q[h], i = c % W, j = (c / W) | 0;
        for (const [a, b] of [[i - 1, j], [i + 1, j], [i, j - 1], [i, j + 1]]) {
          if (a < 0 || b < 0 || a >= W || b >= Hh) continue; const e = b * W + a; if (have[e]) continue;
          // komşuların ortalaması (yumuşak geçiş)
          let r = 0, g = 0, bl = 0, n = 0;
          for (const [x, y] of [[a - 1, b], [a + 1, b], [a, b - 1], [a, b + 1]]) { if (x < 0 || y < 0 || x >= W || y >= Hh) continue; const f = y * W + x; if (!have[f]) continue; r += cr[f * 3]; g += cr[f * 3 + 1]; bl += cr[f * 3 + 2]; n++; }
          cr[e * 3] = r / n; cr[e * 3 + 1] = g / n; cr[e * 3 + 2] = bl / n; have[e] = 1; q.push(e);
        }
      }
      // doldurulacak hücreler: taranmamış ve geçerli; kenarda bir hücre taşma (çatlak kalmasın)
      const fill = new Uint8Array(W * Hh); let nf = 0, nv0 = 0, ns = 0;
      for (let c = 0; c < W * Hh; c++) if (valid[c]) { nv0++; if (cov[c]) ns++; }
      for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) {
        const c = j * W + i; if (!valid[c]) continue;
        if (!cov[c]) { fill[c] = 1; nf++; continue; }
        for (const [a, b] of [[i - 1, j], [i + 1, j], [i, j - 1], [i, j + 1]]) if (a >= 0 && b >= 0 && a < W && b < Hh && valid[b * W + a] && !cov[b * W + a]) { fill[c] = 2; break; }
      }
      const cellA = du * dv; stats[kind] += nf * cellA; stats.surface += nv0 * cellA; stats.scanned += ns * cellA;
      if (!nf) return;
      // köşe ızgarası (paylaşımlı köşe, renk = komşu hücrelerin ortalaması)
      const vid = new Int32Array((W + 1) * (Hh + 1)).fill(-1);
      const vert = (i, j) => {
        const k = j * (W + 1) + i; if (vid[k] >= 0) return vid[k];
        let r = 0, g = 0, bl = 0, n = 0;
        for (const [a, b] of [[i - 1, j - 1], [i, j - 1], [i - 1, j], [i, j]]) { if (a < 0 || b < 0 || a >= W || b >= Hh) continue; const f = b * W + a; if (!valid[f]) continue; r += cr[f * 3]; g += cr[f * 3 + 1]; bl += cr[f * 3 + 2]; n++; }
        const a = i * du, b = j * dv;
        pos.push(O[0] + U[0] * a + V[0] * b - N[0] * back, O[1] + U[1] * a + V[1] * b - N[1] * back, O[2] + U[2] * a + V[2] * b - N[2] * back);
        nor.push(N[0], N[1], N[2]); col.push(n ? r / n : 128, n ? g / n : 128, n ? bl / n : 128);
        return (vid[k] = pos.length / 3 - 1);
      };
      // üçgen yönü: U × V, N ile aynı yönde olmalı
      const cx = U[1] * V[2] - U[2] * V[1], cy = U[2] * V[0] - U[0] * V[2], cz = U[0] * V[1] - U[1] * V[0], flip = cx * N[0] + cy * N[1] + cz * N[2] < 0;
      for (let j = 0; j < Hh; j++) for (let i = 0; i < W; i++) {
        const c = j * W + i; if (!fill[c]) continue;
        const a = vert(i, j), b = vert(i + 1, j), d = vert(i + 1, j + 1), e = vert(i, j + 1);
        if (flip) idx.push(a, d, b, a, e, d); else idx.push(a, b, d, a, d, e);
        mark.push(fill[c]);
      }
    };
    const inPoly = (P, x, z) => { let ins = false; for (let i = 0, j = P.length - 1; i < P.length; j = i++) { const [xi, zi] = P[i], [xj, zj] = P[j]; if (zi > z !== zj > z && x < ((xj - xi) * (z - zi)) / (zj - zi) + xi) ins = !ins; } return ins; };
    for (const r of roomsOf(res)) {
      const P = r.polygon; let x0 = Infinity, x1 = -Infinity, z0 = Infinity, z1 = -Infinity;
      for (const [x, z] of P) { x0 = Math.min(x0, x); x1 = Math.max(x1, x); z0 = Math.min(z0, z); z1 = Math.max(z1, z); }
      const outside = (a, b) => !inPoly(P, x0 + a, z0 + b);
      surface([x0, y0, z0], [1, 0, 0], x1 - x0, [0, 0, 1], z1 - z0, [0, 1, 0], "floor", outside);
      if (opts.ceiling !== false) surface([x0, y1, z0], [1, 0, 0], x1 - x0, [0, 0, 1], z1 - z0, [0, -1, 0], "ceiling", outside);
      for (const w of r.walls) {
        const dx = w.b[0] - w.a[0], dz = w.b[1] - w.a[1], L = Math.hypot(dx, dz); if (L < 0.1) continue;
        const U = [dx / L, 0, dz / L]; let N = [-U[2], 0, U[0]];
        const mx = (w.a[0] + w.b[0]) / 2, mz = (w.a[1] + w.b[1]) / 2;
        if (!inPoly(P, mx + N[0] * 0.1, mz + N[2] * 0.1)) N = [-N[0], 0, -N[2]];
        const open = (w.openings || []).filter((o) => o.kind !== "görünmeyen");
        surface([w.a[0], y0, w.a[1]], U, L, [0, 1, 0], H, N, "walls", (a, b) => open.some((o) => a > o.from && a < o.to && b > (o.sill || 0) && b < o.head));
      }
    }
    const out = { pos: new Float32Array(pos), nor: new Float32Array(nor), col: new Uint8Array(col.map((v) => Math.max(0, Math.min(255, Math.round(v))))), idx: new Uint32Array(idx), vcount: pos.length / 3, tcount: idx.length / 3 };
    stats.filled = stats.floor + stats.walls + stats.ceiling;
    stats.coverage = stats.surface ? stats.scanned / stats.surface : 0;
    return { mesh: out, stats, cell: cs };
  }
  /** Taranmış ağ + dolgu tek ağ olarak (dışa aktarım ve görüntüleme). mark: dolguyu belirgin renkle göster. */
  function mergeFill(mesh, fill, mark) {
    if (!fill || !fill.vcount) return mesh;
    const n = mesh.vcount, m = fill.vcount, pos = new Float32Array((n + m) * 3), nor = new Float32Array((n + m) * 3), col = new Uint8Array((n + m) * 3), idx = new Uint32Array(mesh.idx.length + fill.idx.length);
    pos.set(mesh.pos.subarray(0, n * 3)); pos.set(fill.pos, n * 3); if (mesh.nor) nor.set(mesh.nor.subarray(0, n * 3)); nor.set(fill.nor, n * 3);
    if (mesh.col) col.set(mesh.col.subarray(0, n * 3)); col.set(fill.col, n * 3);
    if (mark) for (let k = n * 3; k < (n + m) * 3; k += 3) { col[k] = Math.round(col[k] * 0.35 + 80 * 0.65); col[k + 1] = Math.round(col[k + 1] * 0.35 + 220 * 0.65); col[k + 2] = Math.round(col[k + 2] * 0.35 + 200 * 0.65); }
    idx.set(mesh.idx); for (let k = 0; k < fill.idx.length; k++) idx[mesh.idx.length + k] = fill.idx[k] + n;
    return { pos, nor, col, idx, vcount: n + m, tcount: idx.length / 3, filled: m };
  }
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
    const minCos = opts.minCos ?? 0.2, maxD = opts.maxDepth || vol.maxDepth, minW = opts.minWeight ?? 0.5;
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
    // ±1 hücre: köşenin ~2 cm çevresinde splat yoksa doldur. Hücre anahtarı 30 bitlik tam sayı (V8'de hızlı "Smi"
    // anahtar; büyük kayan noktalı anahtarlara göre birkaç kat hızlı). 30 m × 7,7 m × 15 m'de bir sarar: o uzaklıkta
    // iki hücrenin karışması yalnızca bir deliğin doldurulmamasına yol açar.
    const c = sp.cell || voxel * 0.5, ic = 1 / c, occ = new Set();
    const k30 = (x, y, z) => (x & 2047) * 524288 + (y & 511) * 1024 + (z & 1023);
    for (let i = 0; i < sp.count; i++) occ.add(k30(Math.floor(sp.pos[i * 3] * ic), Math.floor(sp.pos[i * 3 + 1] * ic), Math.floor(sp.pos[i * 3 + 2] * ic)));
    const add = [];
    for (let v = 0; v < mesh.vcount; v++) {
      const x = Math.floor(mesh.pos[v * 3] * ic), y = Math.floor(mesh.pos[v * 3 + 1] * ic), z = Math.floor(mesh.pos[v * 3 + 2] * ic);
      let hit = occ.has(k30(x, y, z)); // önce kendi hücresi
      for (let dz = -1; dz <= 1 && !hit; dz++) for (let dy = -1; dy <= 1 && !hit; dy++) for (let dx = -1; dx <= 1 && !hit; dx++) if (occ.has(k30(x + dx, y + dy, z + dz))) hit = true;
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
  function* nativeFrames(buf, opts = {}) {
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
      const flags = hs >= 132 ? dv.getInt32(o + 128, true) : 0, hasDense = (flags & 1) !== 0;
      const size = hs + W * H * 3 + CW * CH * 3 + (hasDense ? W * H * 2 : 0);
      if (o + size > dv.byteLength) break; // yarım kalmış son kare
      const d16 = new Uint8Array(ab, base + o + hs, W * H * 2);
      const depth = new Float32Array(W * H), dd = new DataView(d16.buffer, d16.byteOffset, d16.byteLength);
      for (let i = 0; i < W * H; i++) depth[i] = dd.getUint16(i * 2, true) * 0.001;
      const conf = new Uint8Array(ab, base + o + hs + W * H * 2, W * H).slice();
      const rgb = new Uint8Array(ab, base + o + hs + W * H * 3, CW * CH * 3);
      // Telefon o karede kamera görüntüsünü alamadıysa renk tamamen 0'dır: renk yok sayılır (siyah lekelerle boyanmaz)
      let any = 0; for (let i = 0; i < rgb.length && !any; i++) any = rgb[i];
      let color = null;
      if (any) {
        color = new Uint8Array(CW * CH * 4);
        for (let i = 0; i < CW * CH; i++) { color[i * 4] = rgb[i * 3]; color[i * 4 + 1] = rgb[i * 3 + 1]; color[i * 4 + 2] = rgb[i * 3 + 2]; color[i * 4 + 3] = 255; }
      }
      const frame = { depth, conf, W, H, T: I4, Tinv: I4, P: projFromIntrinsics(W, H, fx, fy, cx, cy), M, color, CW, CH, colorFlip: true, fx, fy };
      if (hasDense) {
        // v10.4+: ham derinlik ve ARCore'un yoğun derinliği ayrı kaydedilir; birleştirme burada yapılır (kurallar ya da sinir ağı)
        const dd2 = new DataView(ab, base + o + hs + W * H * 3 + CW * CH * 3, W * H * 2), dense = new Float32Array(W * H);
        for (let i = 0; i < W * H; i++) dense[i] = dd2.getUint16(i * 2, true) * 0.001;
        frame.dense = dense;
        if (opts.fix !== "none") fixDepth(frame, opts);
      }
      yield { index: idx, t, M, W, H, fx, fy, cx, cy, focusD, lensState, afState, centerDepth, frame };
      o += size; idx++;
    }
  }

  // ---- Derinlik birleştirme: ham (ARCore raw) + yoğun (ARCore full) → füzyona girecek derinlik ve güven ----
  // Kurallar (v10.3, Kotlin DepthFill ile aynı): ham piksel güveni ≥ rawMin ise ham; yoksa yoğun derinlik
  // (fillMin–fillMax m) bakışa maxTan'dan dik değilse (kenar rampası değilse) güven fillConf ile doldurulur.
  const DEPTH_RULES = { rawMin: 40, fillTan: 3.73, fillMin: 0.3, fillMax: 5.0, fillConf: 50, anchor: true, anchorConf: 120, anchorCell: 20, anchorMin: 30 };
  // Çapa düzeltmesi: yoğun derinliğin (ARCore ML tahmini) düşük frekanslı ölçek hatası, aynı karedeki güvenli ham
  // ölçümlerle (çapa) giderilir. Görüntü kaba hücrelere bölünür; her hücrede ham/yoğun oranının ortancası alınır,
  // çapası olmayan hücreler komşulardan (yoksa karenin genel oranından) doldurulur, oran alanı çift doğrusal
  // ara değerlemeyle yoğun derinliğe uygulanır.
  function anchorDense(f, R) {
    const { W, H, depth, conf, dense } = f, cs = R.anchorCell, GW = Math.ceil(W / cs), GH = Math.ceil(H / cs);
    const cells = Array.from({ length: GW * GH }, () => []), all = [];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c, d = depth[i], e = dense[i];
      if (!(d > 0 && e > 0 && conf[i] >= R.anchorConf)) continue;
      const q = d / e; if (!(q > 0.7 && q < 1.4)) continue;
      cells[Math.floor(r / cs) * GW + Math.floor(c / cs)].push(q); all.push(q);
    }
    if (all.length < R.anchorMin) return 0;
    const med = (a) => { a.sort((x, y) => x - y); return a[a.length >> 1]; };
    const g = new Float32Array(GW * GH).fill(NaN), gm = med(all);
    for (let k = 0; k < cells.length; k++) if (cells[k].length >= 3) g[k] = med(cells[k]);
    // boş hücreler: komşu ortalamasıyla genişleyerek doldur, en sonda genel ortanca
    for (let it = 0; it < GW + GH; it++) {
      let changed = false; const n = g.slice();
      for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) {
        const k = y * GW + x; if (!isNaN(g[k])) continue;
        let s = 0, m = 0;
        for (let dy = -1; dy <= 1; dy++) for (let dx = -1; dx <= 1; dx++) { const yy = y + dy, xx = x + dx; if (yy < 0 || xx < 0 || yy >= GH || xx >= GW) continue; const v = g[yy * GW + xx]; if (!isNaN(v)) { s += v; m++; } }
        if (m) { n[k] = (s / m) * 0.7 + gm * 0.3; changed = true; }
      }
      g.set(n); if (!changed) break;
    }
    for (let k = 0; k < g.length; k++) if (isNaN(g[k])) g[k] = gm;
    for (let r = 0; r < H; r++) {
      const gy = Math.min(GH - 1, Math.max(0, (r + 0.5) / cs - 0.5)), y0 = Math.floor(gy), y1 = Math.min(GH - 1, y0 + 1), fy = gy - y0;
      for (let c = 0; c < W; c++) {
        const i = r * W + c; if (!(dense[i] > 0)) continue;
        const gx = Math.min(GW - 1, Math.max(0, (c + 0.5) / cs - 0.5)), x0 = Math.floor(gx), x1 = Math.min(GW - 1, x0 + 1), fx = gx - x0;
        const q = (g[y0 * GW + x0] * (1 - fx) + g[y0 * GW + x1] * fx) * (1 - fy) + (g[y1 * GW + x0] * (1 - fx) + g[y1 * GW + x1] * fx) * fy;
        dense[i] *= q;
      }
    }
    return all.length;
  }
  function fixRules(f, R) {
    const { W, H, depth, conf, dense } = f, fx = f.fx || f.P[0] * W / 2, fy = f.fy || f.P[5] * H / 2;
    if (R.anchor) f.anchors = anchorDense(f, R);
    const dv = (r, c) => dense[r * W + c];
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c;
      if (depth[i] > 0 && conf[i] >= R.rawMin) continue;
      depth[i] = 0; conf[i] = 0;
      const d = dense[i]; if (!(d >= R.fillMin && d <= R.fillMax)) continue;
      if (c >= 2 && c + 2 < W) { const a = dv(r, c - 2), b = dv(r, c + 2); if (!a || !b || Math.abs(b - a) / 4 > d * R.fillTan / fx) continue; }
      if (r >= 2 && r + 2 < H) { const a = dv(r - 2, c), b = dv(r + 2, c); if (!a || !b || Math.abs(b - a) / 4 > d * R.fillTan / fy) continue; }
      depth[i] = d; conf[i] = R.fillConf;
    }
  }
  // DepthFixNet: sanal odalarda (ml/sim.py) ARCore benzeri hatalarla eğitilmiş küçük evrişimli ağ (ml/train.py).
  // Her piksel için derinlik düzeltmesi + "bu ölçüm doğru mu" olasılığı verir; olasılık eşiği geçen pikseller
  // güven = olasılık·255 ile füzyona girer. Ağırlıklar ml/depthfix.json.
  class DepthFixNet {
    constructor(j) {
      this.j = j; this.threshold = j.threshold;
      this.layers = j.layers.map((L) => ({ cin: L.cin, cout: L.cout, k: L.k, dil: L.dil, w: Float32Array.from(L.w), b: Float32Array.from(L.b) }));
    }
    _conv(L, src, W, H, relu) {
      const N = W * H, out = new Float32Array(L.cout * N), { cin, cout, k, dil, w, b } = L, pad = ((k - 1) / 2) * dil;
      for (let co = 0; co < cout; co++) {
        const o = out.subarray(co * N, (co + 1) * N); o.fill(b[co]);
        for (let ci = 0; ci < cin; ci++) {
          const sp = src.subarray(ci * N, (ci + 1) * N);
          for (let ky = 0; ky < k; ky++) {
            const dy = ky * dil - pad, y0 = Math.max(0, -dy), y1 = Math.min(H, H - dy);
            for (let kx = 0; kx < k; kx++) {
              const wv = w[((co * cin + ci) * k + ky) * k + kx]; if (wv === 0) continue;
              const dx = kx * dil - pad, x0 = Math.max(0, -dx), x1 = Math.min(W, W - dx);
              for (let y = y0; y < y1; y++) {
                const ro = y * W, rs = (y + dy) * W + dx;
                for (let x = x0; x < x1; x++) o[ro + x] += wv * sp[rs + x];
              }
            }
          }
        }
        if (relu) for (let i = 0; i < N; i++) if (o[i] < 0) o[i] = 0;
      }
      return out;
    }
    run(raw, conf, dense, W, H) {
      const N = W * H, x = new Float32Array(5 * N);
      for (let i = 0; i < N; i++) {
        x[i] = raw[i] / 4; x[N + i] = raw[i] > 0 ? 1 : 0; x[2 * N + i] = conf[i] / 255; x[3 * N + i] = dense[i] / 4; x[4 * N + i] = dense[i] > 0 ? 1 : 0;
      }
      let h = x; const Ls = this.layers;
      for (let l = 0; l < Ls.length - 1; l++) h = this._conv(Ls[l], h, W, H, true);
      const cat = new Float32Array(h.length + x.length); cat.set(h); cat.set(x, h.length);
      return this._conv(Ls[Ls.length - 1], cat, W, H, false); // [düzeltme (log), logit]
    }
  }
  function fixDepth(f, opts = {}) {
    const net = opts.net || null, R = Object.assign({}, DEPTH_RULES, opts.rules || {});
    if (net && opts.fix === "hybrid" && net.j.kind === "laplace") {
      // Karma: kurallar derinliği seçer, ağ yalnızca hata payı büyük (b > eşik) pikselleri ayıklar
      const { W, H, depth, conf, dense } = f, N = W * H, o = net.run(depth, conf, dense, W, H), th = opts.threshold ?? 0.1;
      fixRules(f, R);
      for (let i = 0; i < N; i++) if (depth[i] > 0 && Math.exp(Math.min(2, o[N + i])) > th) { depth[i] = 0; conf[i] = 0; }
    } else if (net && opts.fix !== "rules") {
      const { W, H, depth, conf, dense } = f, N = W * H, o = net.run(depth, conf, dense, W, H), th = opts.threshold ?? net.threshold;
      if (net.j.kind === "laplace") {
        // ağ her piksel için göreli hata payı b'yi tahmin eder: b ≤ eşik olan ölçümler füzyona girer,
        // güven (ağırlık) b ile ters orantılı: b = bRef (≈%1) → 255
        const bRef = net.j.bRef || 0.01;
        for (let i = 0; i < N; i++) {
          const base = dense[i] > 0 ? dense[i] : depth[i], b = Math.exp(Math.min(2, Math.max(-6, o[N + i])));
          if (base > 0 && b <= th) { depth[i] = base * Math.exp(o[i]); conf[i] = Math.max(1, Math.min(255, Math.round((255 * bRef) / b))); }
          else { depth[i] = 0; conf[i] = 0; }
        }
        f.minConf = 1;
      } else {
        for (let i = 0; i < N; i++) {
          const base = dense[i] > 0 ? dense[i] : depth[i];
          const p = 1 / (1 + Math.exp(-o[N + i]));
          if (base > 0 && p >= th) { depth[i] = base * Math.exp(o[i]); conf[i] = Math.max(1, Math.round(p * 255)); }
          else { depth[i] = 0; conf[i] = 0; }
        }
        f.minConf = Math.max(1, Math.floor(th * 255));
      }
    } else fixRules(f, R);
    delete f.dense;
    return f;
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

  /* ================================================================
     Sanal oda takibi (RoomTracker)
     Telefonun pozu ARCore'dan gelir ama ARCore zamanla kayar, takibi kaybedip kendini yeniden
     konumlandırınca da dünya koordinatı sıçrayabilir. O zaman aynı duvar iki kez (kayık) işlenir.
     Bu takipçi her kareyi o ana kadar kurulan sanal odaya (TSDF) hizalar:
      - Yerçekimi ARCore'da güvenilir olduğundan düzeltme yalnızca 4 serbestlik: x, y, z kayması ve
        dikey eksen etrafında dönüş (sapma). Eğilme/yuvarlanma hatası modele bulaşmaz.
      - Küçük sapmalar (ölü bölge: en az 4 cm / 2°, hizalama gürültüsü büyükse daha geniş) yok sayılır.
      - Büyük fark iki karede tutarlı çıkarsa düzeltme uygulanır; doğrulanana kadar kare işlenmez.
      - Model kareyle çelişiyor ve yerel hizalama başarısızsa "kayıp": kareler işlenmez, duvar haritasında
        2B ilinti araması ile telefon odada yeniden bulunur (Cartographer'ın ilinti eşlemesi gibi).
     Hizalama, SDF'in kendisine (nokta → yüzey mesafesi) Gauss-Newton ile yapılır (Bylow ve ark. 2013).
     ================================================================ */
  function RoomTracker(vol, opts = {}) {
    const o = Object.assign({ deadT: 0.04, deadR: 2 * Math.PI / 180, maxPts: 600, minW: 0.5, warmup: 20, confirm: 3,
      lostAfter: 4, relocEvery: 0.6, goodInl: 0.62, badInl: 0.45, newArea: 0.25, minConf: 40, giveUp: Infinity, persist: 0.8 }, opts);
    let C = { yaw: 0, t: [0, 0, 0] };
    let state = "init", bad = 0, pending = null, lastReloc = -1e9, lostFrames = 0, map = null, mapFrames = -1, prev = null, lostBuf = [], heldFrames = [], noiseT = [], noiseR = [], badSince = null, now = 0, suspect = false, lostT0 = 0;
    const stats = { arJumps: 0, verifiedJumps: 0, unverifiedJumps: 0, replayed: 0, frames: 0, integrated: 0, held: 0, corrections: 0, relocs: 0, ignored: 0, maxJump: 0, maxTurn: 0, lostEvents: 0, resumed: 0 };
    const tr = vol.trunc, vs = vol.voxel, g = [0, 0, 0];
    const applyC = (c, x, y, z, out) => { const co = Math.cos(c.yaw), si = Math.sin(c.yaw); out[0] = co * x + si * z + c.t[0]; out[1] = y + c.t[1]; out[2] = -si * x + co * z + c.t[2]; return out; };
    const cmat = (c) => { const co = Math.cos(c.yaw), si = Math.sin(c.yaw); return new Float32Array([co, 0, -si, 0, 0, 1, 0, 0, si, 0, co, 0, c.t[0], c.t[1], c.t[2], 1]); };
    const wrap = (a) => Math.atan2(Math.sin(a), Math.cos(a));

    // Derinlik görüntüsünden eşit dağılımlı örnek noktalar (ARCore dünyasında) + yüzey normali
    function sample(f) {
      const { depth, W, H, Tinv, P, M } = f, conf = f.conf || null;
      const step = Math.max(2, Math.round(Math.sqrt((W * H) / (o.maxPts * 1.6))));
      const pc = [0, 0, 0], pw = [0, 0, 0], tmp = [0, 0, 0];
      const pts = [], dep = [], nor = [];
      const ok = (i) => depth[i] > vol.minDepth && depth[i] < vol.maxDepth && (!conf || conf[i] >= o.minConf);
      const world = (r, c, out) => {
        const u = (c + 0.5) / W, v = (r + 0.5) / H;
        const nx = Tinv[0] * u + Tinv[4] * v + Tinv[12], ny = Tinv[1] * u + Tinv[5] * v + Tinv[13];
        unprojectToView(P, nx, ny, depth[r * W + c], pc); return transformPoint(M, pc, out);
      };
      const a = [0, 0, 0], b = [0, 0, 0];
      for (let r = step >> 1; r + 2 < H; r += step) for (let c = step >> 1; c + 2 < W; c += step) {
        const i = r * W + c; if (!ok(i)) continue;
        const d = depth[i];
        if (!ok(i + 2) || !ok(i + 2 * W) || Math.abs(depth[i + 2] - d) > 0.05 + 0.03 * d || Math.abs(depth[i + 2 * W] - d) > 0.05 + 0.03 * d) continue; // kenar
        world(r, c, pw); world(r, c + 2, a); world(r + 2, c, b);
        const ux = a[0] - pw[0], uy = a[1] - pw[1], uz = a[2] - pw[2], wx = b[0] - pw[0], wy = b[1] - pw[1], wz = b[2] - pw[2];
        let nx = uy * wz - uz * wy, ny = uz * wx - ux * wz, nz = ux * wy - uy * wx; const l = Math.hypot(nx, ny, nz) || 1;
        pts.push(pw[0], pw[1], pw[2]); dep.push(d); nor.push(nx / l, ny / l, nz / l);
      }
      void tmp;
      return { pts: Float64Array.from(pts), dep: Float32Array.from(dep), nor: Float32Array.from(nor), n: dep.length, cam: [M[12], M[13], M[14]] };
    }
    // Kare–model uyumu. Bilinen bölgeye düşen noktalar (kf) ve onların yüzeye yakın olanları (inl).
    // Modelin bilmediği yere düşen bir nokta, kameradan ona giden ışın BİLİNEN bir yüzeyi deliyorsa çelişkidir
    // ("duvarın arkasını görüyor"): kayık/sıçramış poz böyle anlaşılır, yeni bölge sanılmaz.
    function quality(c, S) {
      const occlTest = !S.merged;
      let known = 0, inl = 0, ss = 0, occl = 0, kw = 0, iw = 0; const q = [0, 0, 0], cam = applyC(c, S.cam[0], S.cam[1], S.cam[2], [0, 0, 0]), res = [];
      for (let k = 0; k < S.n; k++) {
        applyC(c, S.pts[k * 3], S.pts[k * 3 + 1], S.pts[k * 3 + 2], q);
        const s = vol.sdfAt(q[0], q[1], q[2], null, o.minW);
        if (s !== s) {
          if (!occlTest || (k & 1)) continue; // ışın denetimi her iki noktada bir (maliyet)
          const dx = q[0] - cam[0], dy = q[1] - cam[1], dz = q[2] - cam[2], L = Math.hypot(dx, dy, dz), st = tr * 0.7;
          let prev = NaN, hit = false;
          for (let u = 0.15; u < L - tr; u += st) {
            const v = vol.sdfAt(cam[0] + (dx * u) / L, cam[1] + (dy * u) / L, cam[2] + (dz * u) / L, null, o.minW);
            if (v === v && v < -0.2 * tr && (prev !== prev || prev > 0)) { hit = true; break; }
            if (v === v) prev = v;
          }
          if (hit) { known += 2; occl += 2; res.push(tr, tr); }
          continue;
        }
        known++; const tau = 0.02 + 0.015 * S.dep[k], a = Math.min(tr, Math.abs(s)); res.push(a);
        const wall = Math.abs(S.nor[k * 3 + 1]) < 0.5; if (wall) kw++;
        if (a < tau) { inl++; ss += s * s; if (wall) iw++; }
      }
      res.sort((x, y) => x - y);
      return { n: S.n, known, occl, kf: S.n ? Math.min(1, known / S.n) : 0, inl: known ? inl / known : 0, rms: inl ? Math.sqrt(ss / inl) : NaN, med: res.length ? res[res.length >> 1] : NaN,
        wallKnown: kw, wallInl: kw ? iw / kw : 0 };
    }
    // 4×4 simetrik özdeğer (Jacobi)
    function eig4(A) {
      const a = A.slice(), V = [1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1, 0, 0, 0, 0, 1];
      for (let sweep = 0; sweep < 30; sweep++) {
        let off = 0; for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) off += a[p * 4 + q] ** 2;
        if (off < 1e-18) break;
        for (let p = 0; p < 4; p++) for (let q = p + 1; q < 4; q++) {
          const apq = a[p * 4 + q]; if (Math.abs(apq) < 1e-15) continue;
          const th = (a[q * 4 + q] - a[p * 4 + p]) / (2 * apq), t = Math.sign(th || 1) / (Math.abs(th) + Math.sqrt(th * th + 1)), c = 1 / Math.sqrt(t * t + 1), s = t * c;
          for (let k = 0; k < 4; k++) { const akp = a[k * 4 + p], akq = a[k * 4 + q]; a[k * 4 + p] = c * akp - s * akq; a[k * 4 + q] = s * akp + c * akq; }
          for (let k = 0; k < 4; k++) { const apk = a[p * 4 + k], aqk = a[q * 4 + k]; a[p * 4 + k] = c * apk - s * aqk; a[q * 4 + k] = s * apk + c * aqk; }
          for (let k = 0; k < 4; k++) { const vkp = V[k * 4 + p], vkq = V[k * 4 + q]; V[k * 4 + p] = c * vkp - s * vkq; V[k * 4 + q] = s * vkp + c * vkq; }
        }
      }
      return { val: [a[0], a[5], a[10], a[15]], vec: V }; // sütun k = özvektör k
    }
    // SDF'e Gauss-Newton hizalama (4 serbestlik). Gözlenemeyen yönler (ör. yalnız zemin görünüyorsa yatay kayma) güncellenmez.
    function icp(c0, S, iters = 10) {
      const c = { yaw: c0.yaw, t: c0.t.slice() }, q = [0, 0, 0];
      let piv = [0, 0, 0];
      { let n = 0; for (let k = 0; k < S.n; k += 3) { applyC(c, S.pts[k * 3], S.pts[k * 3 + 1], S.pts[k * 3 + 2], q); piv[0] += q[0]; piv[1] += q[1]; piv[2] += q[2]; n++; } if (n) piv = piv.map((v) => v / n); }
      let rank = 0, used = 0;
      const gs = tr / vs;
      for (let it = 0; it < iters; it++) {
        const Hm = new Float64Array(16), bv = new Float64Array(4); let sw = 0; used = 0;
        for (let k = 0; k < S.n; k++) {
          applyC(c, S.pts[k * 3], S.pts[k * 3 + 1], S.pts[k * 3 + 2], q);
          const s = vol.sdfAt(q[0], q[1], q[2], g, o.minW); if (s !== s || Math.abs(s) > 0.8 * tr) continue;
          const gx = g[0] * gs, gy = g[1] * gs, gz = g[2] * gs, gl = Math.hypot(gx, gy, gz); if (gl < 0.3 || gl > 3) continue;
          const J = [gx, gy, gz, gx * (q[2] - piv[2]) - gz * (q[0] - piv[0])];
          const hub = 0.015, w = Math.abs(s) < hub ? 1 : hub / Math.abs(s);
          for (let i = 0; i < 4; i++) { bv[i] += w * J[i] * s; for (let j = 0; j < 4; j++) Hm[i * 4 + j] += w * J[i] * J[j]; }
          sw += w; used++;
        }
        if (used < 40) return { c, ok: false, rank: 0, used };
        for (let i = 0; i < 16; i++) Hm[i] /= sw; for (let i = 0; i < 4; i++) bv[i] /= sw;
        const { val, vec } = eig4(Array.from(Hm)), lmax = Math.max(...val);
        const dx = [0, 0, 0, 0]; rank = 0;
        for (let e = 0; e < 4; e++) {
          if (val[e] < Math.max(0.03, 0.02 * lmax)) continue; rank++;
          let p = 0; for (let i = 0; i < 4; i++) p += vec[i * 4 + e] * bv[i];
          for (let i = 0; i < 4; i++) dx[i] -= (p / val[e]) * vec[i * 4 + e];
        }
        const dth = Math.max(-0.1, Math.min(0.1, dx[3])), co = Math.cos(dth), si = Math.sin(dth);
        const rx = c.t[0] - piv[0], rz = c.t[2] - piv[2];
        c.t[0] = co * rx + si * rz + piv[0] + dx[0]; c.t[1] += dx[1]; c.t[2] = -si * rx + co * rz + piv[2] + dx[2]; c.yaw = wrap(c.yaw + dth);
        if (Math.hypot(dx[0], dx[1], dx[2]) < 2e-4 && Math.abs(dth) < 2e-4) break;
      }
      return { c, ok: rank > 0, rank, used };
    }
    const delta = (a, b, cam) => { const p = applyC(a, cam[0], cam[1], cam[2], [0, 0, 0]), q = applyC(b, cam[0], cam[1], cam[2], [0, 0, 0]); return { t: Math.hypot(p[0] - q[0], p[1] - q[1], p[2] - q[2]), r: Math.abs(wrap(a.yaw - b.yaw)) }; };

    // ---- 2B duvar haritası ve ilinti araması (yeniden konumlanma) ----
    // Harita: dik yüzeylerin (duvar, dolap yanı) üstten izdüşümü → uzaklık dönüşümü; modelin "boş" gördüğü sütunlar ceza.
    // Dağınık odada alçak mobilya her yeri doldurur: zeminden 1,3 m yukarısı (duvar, raf, pencere) ayrı bir bant olarak da tutulur.
    function buildMaps() {
      const res = 0.05, tAt = (ix, iy, iz) => { const b = vol._block(Math.floor(ix / 8), Math.floor(iy / 8), Math.floor(iz / 8), false); if (!b) return NaN; const i = ((iz & 7) * 8 + (iy & 7)) * 8 + (ix & 7); return b.w[i] > 0 ? b.t[i] : NaN; };
      const wall = [], free = [], ups = [];
      let x0 = Infinity, z0 = Infinity, x1 = -Infinity, z1 = -Infinity;
      for (const b of vol.blocks.values()) for (let i = 0; i < 512; i++) {
        if (!(b.w[i] >= o.minW)) continue;
        const x = b.bx * 8 + (i & 7), y = b.by * 8 + ((i >> 3) & 7), z = b.bz * 8 + (i >> 6), X = (x + 0.5) * vs, Y = (y + 0.5) * vs, Z = (z + 0.5) * vs;
        if (b.t[i] > 0.95) { free.push(X, Y, Z); continue; }
        if (Math.abs(b.t[i]) >= 0.4) continue;
        const gx = tAt(x + 1, y, z) - tAt(x - 1, y, z), gy = tAt(x, y + 1, z) - tAt(x, y - 1, z), gz = tAt(x, y, z + 1) - tAt(x, y, z - 1);
        const l = Math.hypot(gx, gy, gz); if (!(l > 0)) continue;
        if (gy / l > 0.8) ups.push(Y);
        if (Math.abs(gy) / l > 0.5) continue;
        wall.push(X, Y, Z);
        if (X < x0) x0 = X; if (X > x1) x1 = X; if (Z < z0) z0 = Z; if (Z > z1) z1 = Z;
      }
      if (wall.length < 600) return null;
      ups.sort((p, q) => p - q);
      const floor = ups.length > 50 ? ups[Math.floor(ups.length * 0.1)] : Math.min(...wall.filter((_, k) => k % 3 === 1));
      x0 -= 0.6; z0 -= 0.6; x1 += 0.6; z1 += 0.6;
      const nx = Math.ceil((x1 - x0) / res), nz = Math.ceil((z1 - z0) / res);
      const make = (yMin) => {
        const D = new Float32Array(nx * nz).fill(1e9), occ = new Uint16Array(nx * nz), fr = new Uint16Array(nx * nz);
        let nw = 0;
        for (let k = 0; k < wall.length; k += 3) { if (wall[k + 1] < yMin) continue; const c = Math.floor((wall[k + 2] - z0) / res) * nx + Math.floor((wall[k] - x0) / res); D[c] = 0; occ[c]++; nw++; }
        if (nw < 150) return null;
        for (let k = 0; k < free.length; k += 3) {
          if (free[k + 1] < yMin || free[k + 1] > floor + 2.2) continue;
          const cx = Math.floor((free[k] - x0) / res), cz = Math.floor((free[k + 2] - z0) / res);
          if (cx >= 0 && cz >= 0 && cx < nx && cz < nz) fr[cz * nx + cx]++;
        }
        const R2 = Math.SQRT2;
        for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) { const i = z * nx + x; let d = D[i];
          if (x > 0) d = Math.min(d, D[i - 1] + 1); if (z > 0) { d = Math.min(d, D[i - nx] + 1); if (x > 0) d = Math.min(d, D[i - nx - 1] + R2); if (x + 1 < nx) d = Math.min(d, D[i - nx + 1] + R2); } D[i] = d; }
        for (let z = nz - 1; z >= 0; z--) for (let x = nx - 1; x >= 0; x--) { const i = z * nx + x; let d = D[i];
          if (x + 1 < nx) d = Math.min(d, D[i + 1] + 1); if (z + 1 < nz) { d = Math.min(d, D[i + nx] + 1); if (x + 1 < nx) d = Math.min(d, D[i + nx + 1] + R2); if (x > 0) d = Math.min(d, D[i + nx - 1] + R2); } D[i] = d; }
        // puan: yüzeye yakınlık (10 cm'de sıfır) − boş görülmüş sütun cezası
        const Sm = new Float32Array(nx * nz), Lp = new Float32Array(nx * nz);
        for (let i = 0; i < Sm.length; i++) { const v = Math.max(0, 1 - (D[i] * res) / 0.1); Lp[i] = v; Sm[i] = v - (fr[i] >= 3 && !occ[i] ? 0.7 : 0); }
        // kaba harita (20 cm): kendisi ve 8 komşusundaki ince hücrelerin en büyüğü (yuvarlama payı: gevşek üst sınır)
        const f = 4, lnx = Math.ceil(nx / f), lnz = Math.ceil(nz / f), L0 = new Float32Array(lnx * lnz), L = new Float32Array(lnx * lnz);
        for (let z = 0; z < nz; z++) for (let x = 0; x < nx; x++) { const v = Lp[z * nx + x], j = Math.floor(z / f) * lnx + Math.floor(x / f); if (v > L0[j]) L0[j] = v; }
        for (let Z = 0; Z < lnz; Z++) for (let X = 0; X < lnx; X++) {
          let m = 0; for (let dz = -1; dz <= 1; dz++) for (let dx = -1; dx <= 1; dx++) { const a = X + dx, b = Z + dz; if (a >= 0 && b >= 0 && a < lnx && b < lnz && L0[b * lnx + a] > m) m = L0[b * lnx + a]; }
          L[Z * lnx + X] = m;
        }
        return { res, x0, z0, nx, nz, S: Sm, lres: res * f, lnx, lnz, L, yMin };
      };
      return { floor, all: make(-Infinity), high: make(floor + 1.3) };
    }
    // Karenin dik yüzey noktaları (x, z) — ARCore dünyasında; 10 cm ızgarada seyreltilmiş. yMin: model yüksekliği (ty ile)
    function wallPoints(S, yMin = -Infinity, ty = 0) {
      const seen = new Set(), xs = [], zs = [];
      for (let k = 0; k < S.n; k++) {
        if (Math.abs(S.nor[k * 3 + 1]) > 0.5 || S.pts[k * 3 + 1] + ty < yMin) continue;
        const x = S.pts[k * 3], z = S.pts[k * 3 + 2], key = Math.round(x * 10) * 100003 + Math.round(z * 10);
        if (seen.has(key)) continue; seen.add(key); xs.push(x); zs.push(z);
      }
      return { xs, zs, n: xs.length };
    }
    // Aday (sapma φ, kare ağırlık merkezinin haritadaki yeri) → düzeltme
    const fromCand = (phi, px, pz, cx, cz, ty) => { const co = Math.cos(phi), si = Math.sin(phi); return { yaw: wrap(phi), t: [px - (co * cx + si * cz), ty, pz - (-si * cx + co * cz)] }; };
    function search2D(wp, around, m) {
      const n = wp.n; if (!m || n < 40) return [];
      let cx = 0, cz = 0; for (let k = 0; k < n; k++) { cx += wp.xs[k]; cz += wp.zs[k]; } cx /= n; cz /= n;
      const ty = (around || C).t[1];
      // arama aralığı: çevre (yerel) ya da tüm harita (küresel)
      let yaws = [], pos;
      if (around) {
        const y0 = around.yaw; for (let d = -20; d <= 20; d += 2) yaws.push(y0 + (d * Math.PI) / 180);
        const p = applyC(around, cx, 0, cz, [0, 0, 0]);
        pos = { x0: p[0] - 1.2, x1: p[0] + 1.2, z0: p[2] - 1.2, z1: p[2] + 1.2 };
      } else {
        for (let d = 0; d < 360; d += 3) yaws.push((d * Math.PI) / 180);
        pos = { x0: m.x0, x1: m.x0 + m.nx * m.res, z0: m.z0, z1: m.z0 + m.nz * m.res };
      }
      const cand = [];
      const lx0 = Math.max(0, Math.floor((pos.x0 - m.x0) / m.lres)), lx1 = Math.min(m.lnx - 1, Math.floor((pos.x1 - m.x0) / m.lres));
      const lz0 = Math.max(0, Math.floor((pos.z0 - m.z0) / m.lres)), lz1 = Math.min(m.lnz - 1, Math.floor((pos.z1 - m.z0) / m.lres));
      const ox = new Int32Array(n), oz = new Int32Array(n);
      for (const phi of yaws) {
        const co = Math.cos(phi), si = Math.sin(phi);
        for (let k = 0; k < n; k++) { const dx = wp.xs[k] - cx, dz = wp.zs[k] - cz; ox[k] = Math.round((co * dx + si * dz) / m.lres); oz[k] = Math.round((-si * dx + co * dz) / m.lres); }
        for (let Z = lz0; Z <= lz1; Z++) for (let X = lx0; X <= lx1; X++) {
          let s = 0;
          for (let k = 0; k < n; k++) { const x = X + ox[k], z = Z + oz[k]; if (x >= 0 && z >= 0 && x < m.lnx && z < m.lnz) s += m.L[z * m.lnx + x]; }
          s /= n; if (s > 0.5) cand.push([s, phi, m.x0 + (X + 0.5) * m.lres, m.z0 + (Z + 0.5) * m.lres]);
        }
      }
      cand.sort((a, b) => b[0] - a[0]);
      // en iyi adaylar (birbirinden ayrık), sonra ince ızgarada (5 cm, 1°) iyileştirme
      const top = [];
      for (const c of cand) { if (top.length >= (around ? 40 : 150)) break; if (top.every((t) => Math.hypot(t[2] - c[2], t[3] - c[3]) > 0.3 || Math.abs(wrap(t[1] - c[1])) > 0.12)) top.push(c); }
      const fine = (phi0, x0, z0) => {
        let best = [-1];
        for (let dp = -4; dp <= 4; dp++) {
          const phi = phi0 + (dp * Math.PI) / 180, co = Math.cos(phi), si = Math.sin(phi);
          for (let k = 0; k < n; k++) { const dx = wp.xs[k] - cx, dz = wp.zs[k] - cz; ox[k] = Math.round((co * dx + si * dz) / m.res); oz[k] = Math.round((-si * dx + co * dz) / m.res); }
          const X0 = Math.round((x0 - m.x0) / m.res), Z0 = Math.round((z0 - m.z0) / m.res);
          for (let dz = -5; dz <= 5; dz++) for (let dx = -5; dx <= 5; dx++) {
            let s = 0;
            for (let k = 0; k < n; k++) { const x = X0 + dx + ox[k], z = Z0 + dz + oz[k]; if (x >= 0 && z >= 0 && x < m.nx && z < m.nz) s += m.S[z * m.nx + x]; }
            if (s > best[0]) best = [s, phi, m.x0 + (X0 + dx) * m.res, m.z0 + (Z0 + dz) * m.res];
          }
        }
        return best;
      };
      // tüm adaylar ince ızgarada puanlanır; en iyileri 3B hizalamaya gider (kaba harita bilerek gevşek bir üst sınırdır)
      const ref = top.map((t) => { const b = fine(t[1], t[2], t[3]); return { score: b[0] / n, c: fromCand(b[1], b[2], b[3], cx, cz, ty) }; });
      ref.sort((a, b) => b.score - a.score);
      return ref.slice(0, around ? 12 : 24);
    }
    // Bir düzeltmenin son karede ne kadar inandırıcı olduğu: örtüşme × uyum (duvarlar ayrıca), duvar delen ışın olmamalı
    const trust = (q) => (q.wallKnown >= 30 && q.occl <= 0.05 * q.known ? Math.min(q.inl, q.wallInl) * Math.min(1, q.kf / 0.6) : 0);
    // Adayları 3B hizalayıp en iyisini seç; küresel aramada belirsizse (simetrik oda) reddet
    function relocalize(SM, around, S1) {
      if (!map || vol.frames - mapFrames > 30) { map = buildMaps(); mapFrames = vol.frames; }
      if (!map) return null;
      const ty = (around || C).t[1];
      // önce yüksek bant (dağınıklıktan az etkilenir), yeterli nokta yoksa tüm yükseklikler
      const pick = (S) => { const wh = map.high ? wallPoints(S, map.floor + 1.3, ty) : { n: 0 }; return wh.n >= 40 ? [wh, map.high] : [wallPoints(S), map.all]; };
      const [wp, m] = pick(SM), cands = search2D(wp, around, m);
      if (S1 && S1 !== SM && !around) { const [w1, m1] = pick(S1); for (const c of search2D(w1, null, m1)) cands.push(c); } // son kare tek başına da
      const res = [];
      for (const cd of cands) {
        const r = icp(cd.c, SM, 12), q = quality(r.c, S1 || SM);
        res.push({ c: r.c, q, score: trust(q) });
      }
      res.sort((a, b) => b.score - a.score);
      if (o.debug) o.debug({ band: m === map.high ? 'yüksek' : 'tümü', wp: wp.n, cands: cands.length, res: res.slice(0, 4).map((r) => [+r.score.toFixed(2), +r.q.kf.toFixed(2), +(r.c.yaw * 180 / Math.PI).toFixed(0), r.c.t.map((v) => +v.toFixed(2))]) });
      // mevcut hizalama (düzeltmesiz) da aday: neredeyse aynı iyilikteyse onu seç, gereksiz küçük kayma eklenmez
      { const r0 = icp(C, SM, 12), q0 = quality(r0.c, S1 || SM), s0 = trust(q0);
        if (res[0] && s0 >= 0.7 && s0 >= res[0].score - 0.05 && delta(r0.c, C, SM.cam).t < deadT() * 2) res.unshift({ c: delta(r0.c, C, SM.cam).t < deadT() && delta(r0.c, C, SM.cam).r < deadR() ? C : r0.c, q: q0, score: s0 }); }
      const best = res[0]; if (!best || best.score < 0.7) return null;
      if (!around) {
        const rival = res.find((r) => r !== best && delta(r.c, best.c, SM.cam).t > 0.5);
        if (rival && rival.score > best.score - 0.12) return null; // belirsiz
      }
      return best.c;
    }
    // Aday düzeltme ardışık karelerde tutarlı olmalı; uygulanan değer adayların ortalamasıdır (tek karenin gürültüsü kalıcı olmaz)
    function confirm(cand, S, persist = o.persist) {
      if (pending && delta(pending.c, cand, S.cam).t < 0.05 && delta(pending.c, cand, S.cam).r < 0.035) {
        pending.n++; pending.sy += Math.sin(cand.yaw); pending.cy += Math.cos(cand.yaw); for (let i = 0; i < 3; i++) pending.st[i] += cand.t[i];
        pending.c = { yaw: Math.atan2(pending.sy, pending.cy), t: pending.st.map((v) => v / pending.n) };
      } else pending = { c: cand, n: 1, t0: now, sy: Math.sin(cand.yaw), cy: Math.cos(cand.yaw), st: cand.t.slice() };
      // gerçek kayma/sıçrama kalıcıdır, hizalama gürültüsü geçicidir: hem kare sayısı hem süre şartı
      return pending.n >= o.confirm && now - pending.t0 >= persist;
    }
    // Uyarlanır ölü bölge: hizalamanın kendi gürültüsünün (yok sayılan farkların %90'lık dilimi) 1,5 katından küçük sapma düzeltilmez
    const p90 = (a) => { if (a.length < 15) return 0; const b = a.slice().sort((x, y) => x - y); return b[Math.floor(b.length * 0.9)]; };
    const deadT = () => Math.max(o.deadT, 1.5 * p90(noiseT)), deadR = () => Math.max(o.deadR, 1.5 * p90(noiseR));
    function commit(cand, S, ev) {
      const d = delta(C, cand, S.cam);
      stats.maxJump = Math.max(stats.maxJump, d.t); stats.maxTurn = Math.max(stats.maxTurn, d.r);
      C = cand; pending = null; bad = 0;
      return { ev, jump: d };
    }

    // Kayıp sırasında gelen karelerin noktaları birleştirilir: ARCore sıçradıktan sonra da kareler kendi aralarında tutarlıdır,
    // birkaç karelik geniş görüş tek karenin belirsizliğini (dik açılı odada her köşe birbirine benzer) giderir.
    function merge(list) {
      let n = 0; for (const S of list) n += S.n;
      const step = Math.max(1, Math.ceil(n / 2500)), pts = [], dep = [], nor = [];
      let j = 0;
      for (const S of list) for (let k = 0; k < S.n; k++, j++) {
        if (j % step) continue;
        pts.push(S.pts[k * 3], S.pts[k * 3 + 1], S.pts[k * 3 + 2]); dep.push(S.dep[k]); nor.push(S.nor[k * 3], S.nor[k * 3 + 1], S.nor[k * 3 + 2]);
      }
      return { pts: Float64Array.from(pts), dep: Float32Array.from(dep), nor: Float32Array.from(nor), n: dep.length, cam: list[list.length - 1].cam, merged: true };
    }
    function process(f) {
      stats.frames++;
      const S = sample(f);
      const out = (integrate, extra) => {
        if (integrate) stats.integrated++; else stats.held++;
        const Cm = cmat(C);
        return Object.assign({ integrate, state, M: mul4(Cm, f.M), C: Cm, event: null }, extra || {});
      };
      if (vol.frames < o.warmup || S.n < 40) { if (state === "init" && vol.frames >= o.warmup) state = "ok"; return out(state !== "lost"); }
      if (state === "init") state = "ok";
      // ARCore pozu fiziksel olarak imkânsız hızla değiştiyse (elde tutulan telefon 0,1 sn'de metrelerce gitmez)
      // ARCore kendini yeniden konumlandırmış demektir: kare modelle doğrulanana kadar işlenmez.
      const t = f.t ?? stats.frames / 10; now = t;
      if (prev) {
        const dt = Math.max(0.03, t - prev.t), dp = Math.hypot(S.cam[0] - prev.cam[0], S.cam[1] - prev.cam[1], S.cam[2] - prev.cam[2]);
        // Sıçrayan poz modelle zaten uyuşuyorsa (ARCore haklı, ör. kısa takip kesintisi) kayıp sayılmaz
        const qj = dp > 0.25 && dp / dt > 1.5 ? quality(C, S) : null;
        // Modelle çelişmiyorsa (görülen yer henüz bilinmiyor, bilinen yüzeyin içinden de bakmıyor) ARCore'a güvenilir:
        // aksi halde simetrik odada yanlış (ör. 180° dönük) bir eşleşmeye atlamak, hiç düzeltmemekten çok daha kötüdür.
        const contra = qj && ((qj.kf >= o.newArea && qj.inl < o.badInl) || qj.occl > Math.max(20, 0.05 * qj.n));
        if (qj && trust(qj) >= 0.75 && qj.kf >= 0.6) stats.verifiedJumps++;
        else if (qj) {
          // çelişmeyen sıçrama "şüpheli" kayıptır: bir süre çelişki çıkmazsa ARCore'a güvenilir (aşağıda)
          suspect = !contra; state = "lost"; stats.arJumps++; stats.lostEvents++; lostFrames = 0; lostT0 = t; lastReloc = -1e9; pending = null; lostBuf = []; heldFrames = []; }
      }
      prev = { t, cam: S.cam };
      const q0 = quality(C, S);
      if (state === "lost") {
        lostFrames++;
        lostBuf.push(S); if (lostBuf.length > 45) lostBuf.shift();
        heldFrames.push(f); if (heldFrames.length > 40) heldFrames.shift();
        const SM = lostBuf.length > 1 ? merge(lostBuf) : S;
        const start = pending ? pending.c : C;
        let cand = null;
        const r = icp(start, SM); const q = quality(r.c, S);
        const contra0 = (q0.kf >= o.newArea && q0.inl < o.badInl) || q0.occl > Math.max(20, 0.05 * q0.n);
        if (suspect && contra0) suspect = false; // model gerçekten çelişiyor: gerçek kayıp
        if (suspect && lostFrames >= 12 && now - lostT0 >= 1.2) {
          // 1,2 sn boyunca hiçbir kare modelle çelişmedi: ARCore pozu kabul, bekletilen kareler aynen işlenir
          suspect = false; state = "ok"; stats.unverifiedJumps++; lostFrames = 0; pending = null;
          const replay = heldFrames.slice(0, -1).map((h) => ({ frame: h, M: mul4(cmat(C), h.M) }));
          stats.replayed += replay.length; lostBuf = []; heldFrames = [];
          return out(true, { event: "accepted", q: q0, replay });
        }
        if (!pending && trust(q0) >= 0.75 && q0.kf >= 0.6 && delta(r.c, C, S.cam).t < deadT() * 3) cand = C; // ARCore pozu modelle uyuşuyor: düzeltme gerekmez
        else if (r.ok && trust(q) >= 0.7) cand = r.c;
        else {
          if (pending) pending = null;
          // önce son bilinen konumun çevresi (ARCore sıçramaları çoğunlukla orta büyüklükte), sonra tüm harita
          if (now - lastReloc >= o.relocEvery) { lastReloc = now; cand = relocalize(SM, C, S) || (suspect ? null : relocalize(SM, null, S)) || null; }
        }
        if (cand && confirm(cand, S, 0.4)) {
          const e = commit(pending.c, S, "relocalized"); state = "ok"; badSince = null; stats.relocs++; lostFrames = 0;
          // bekletilen kareler bulunan konumla geri işlenir (son kare hariç: o, dönüş değeriyle işlenir)
          const replay = heldFrames.slice(0, -1).map((h) => ({ frame: h, M: mul4(cmat(C), h.M) }));
          stats.replayed += replay.length;
          lostBuf = []; heldFrames = [];
          return out(true, { event: e.ev, jump: e.jump, q: quality(C, S), replay });
        }
        if (lostFrames > o.giveUp && q0.kf < 0.15) { state = "ok"; stats.resumed++; lostFrames = 0; pending = null; lostBuf = []; heldFrames = []; return out(true, { event: "resumed", q: q0 }); }
        return out(false, { q: q0 });
      }
      if (q0.kf < o.newArea) { pending = null; bad = 0; return out(true, { q: q0, newArea: true }); } // yeni bölge: doğrulanacak bir şey yok
      const r1 = icp(C, S), q1 = quality(r1.c, S);
      const good1 = r1.ok && q1.kf >= o.newArea && q1.inl >= o.goodInl;
      const d = delta(C, r1.c, S.cam);
      if (q0.inl >= o.badInl) {
        // kare modelle (kabaca) uyumlu: işlenir. Fark ölü bölgeyi aşıyor, hizalama gerçekten iyileştiriyor ve kalıcıysa düzeltilir.
        bad = 0; badSince = null;
        const usable = good1 && r1.used >= 150 && q1.inl >= q0.inl - 0.02;
        const over = d.t > deadT() || d.r > deadR();
        const supports = usable && pending && delta(pending.c, r1.c, S.cam).t < 0.05 && delta(pending.c, r1.c, S.cam).r < 0.035;
        if (usable && (supports || (over && q1.med < q0.med * 0.75))) {
          if (confirm(r1.c, S)) {
            // süre doldu: adayların ortalaması hâlâ ölü bölgenin dışındaysa gerçek kaymadır; değilse gürültüdür
            const dm = delta(C, pending.c, S.cam);
            if (dm.t > deadT() || dm.r > deadR()) { const e = commit(pending.c, S, "corrected"); stats.corrections++; return out(true, { event: e.ev, jump: e.jump, q: q1 }); }
            pending = null; stats.ignored++;
            return out(true, { q: q0, residual: d });
          }
          if (q0.inl >= o.goodInl && !over) { noiseT.push(d.t); noiseR.push(d.r); if (noiseT.length > 80) { noiseT.shift(); noiseR.shift(); } }
          return out(true, { q: q0, state: "pending" });
        }
        if (q0.inl >= o.goodInl && r1.used >= 150) { noiseT.push(d.t); noiseR.push(d.r); if (noiseT.length > 80) { noiseT.shift(); noiseR.shift(); } }
        if (d.t > 0.004 || d.r > 0.002) stats.ignored++;
        if (usable) pending = null;
        return out(true, { q: q0, residual: d });
      }
      // Kare modelle açıkça çelişiyor: işlenmez. Önce yerel hizalama, olmazsa çevrede 2B arama
      if (badSince === null) badSince = now;
      let cand = good1 ? r1.c : null;
      if (!cand) cand = relocalize(S, C, S);
      if (cand) {
        if (confirm(cand, S, 0.3)) { const e = commit(pending.c, S, "corrected"); stats.corrections++; badSince = null; return out(true, { event: e.ev, jump: e.jump, q: quality(C, S) }); }
        return out(false, { q: q0, state: "pending" });
      }
      if (++bad >= o.lostAfter && now - badSince >= 0.5) { state = "lost"; suspect = false; lostT0 = now; stats.lostEvents++; lostFrames = 0; lastReloc = -1e9; lostBuf = []; heldFrames = []; }
      return out(false, { q: q0 });
    }
    // Kullanıcı "yeni bölge olarak devam et" derse: kayıp durumdan çık, ARCore pozuyla (son düzeltmeyle) sürdür
    function resume() { if (state !== "lost") return false; state = "ok"; stats.resumed++; lostFrames = 0; pending = null; lostBuf = []; heldFrames = []; bad = 0; badSince = null; return true; }
    return { process, resume, stats, get state() { return state; }, get lostFrames() { return lostFrames; }, get correction() { return cmat(C); }, _qualityC: (c, f) => quality(c, sample(f)), };
  }

  return {
    mul4, perspective, lookAt, invertRigid, unprojectToView, transformPoint,
    TSDFVolume, blockOwner, removeSmallComponents, analyzeMesh, traceOuter, simplifyClosed,
    writePLY, parsePLY, computeNormals, writeOBJ, floorPlanSVG, floorPlanDXF, buildCleanModel, autoComplete, mergeFill, floorFromPlanes, triangulate,
    projFromIntrinsics, nativeFrames, focusReport, RoomTracker, DepthFixNet, fixDepth, DEPTH_RULES,
    SplatBuilder, buildSplats, fillSplatHoles, splatsFromMesh, writeSplatPLY, parseSplatPLY, colmapModel, zipStore, crc32, encodePNG, sharpness,
  };
});
