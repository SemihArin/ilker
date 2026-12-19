"""RoomScan3D sanal oda simülatörü.

Rastgele odalar (kutu duvarlar, kapı, pencere, mobilya) üretir; sanal bir telefon kamerasıyla
ARCore'a benzer derinlik görüntüleri çizer:
  - raw  : ham derinlik (dokulu yüzeyde var, dokusuz yüzeyde çoğunlukla yok), güven 0–255,
           mesafeyle büyüyen ilişkili gürültü, kenarlarda "uçan" pikseller, aykırı değerler
  - dense: ARCore'un yoğun derinliği gibi: güvenli ham ölçümlerden düzgünleştirerek doldurulmuş,
           nesne kenarlarında rampa, düşük frekanslı ölçek hatası
  - gt   : gerçek derinlik (optik eksen boyunca, metre)
Kamera: OpenGL (+X sağ, +Y yukarı, −Z ileri), satır 0 = üst; scan-core.nativeFrames ile aynı.
"""
import numpy as np

W, H = 160, 120


class Room:
    def __init__(self, rng):
        self.rng = rng
        A = rng.uniform(3.0, 7.0); B = rng.uniform(3.0, 6.5); Hh = rng.uniform(2.4, 3.0); T = 0.12
        self.A, self.B, self.H = A, B, Hh
        boxes = []  # (lo[3], hi[3], textured)
        def add(lo, hi, tex): boxes.append((np.array(lo, float), np.array(hi, float), tex))
        floor_tex = rng.random() < 0.6
        add([-1, -T, -1], [A + 1, 0, B + 1], floor_tex)
        add([-1, Hh, -1], [A + 1, Hh + T, B + 1], rng.random() < 0.05)
        wall_tex = rng.random() < 0.15
        # 4 duvar; biri kapılı, biri pencereli
        door_wall, win_wall = rng.choice(4, 2, replace=False)
        for w in range(4):
            along = A if w in (0, 2) else B
            def seg(s0, s1, y0, y1):
                if s1 - s0 < 1e-3: return
                if w == 0: add([s0, y0, -T], [s1, y1, 0], wall_tex)
                if w == 2: add([s0, y0, B], [s1, y1, B + T], wall_tex)
                if w == 1: add([-T, y0, s0], [0, y1, s1], wall_tex)
                if w == 3: add([A, y0, s0], [A + T, y1, s1], wall_tex)
            if w == door_wall:
                d0 = rng.uniform(0.2, along - 1.2); d1 = d0 + rng.uniform(0.8, 1.0)
                seg(-T, d0, 0, Hh); seg(d1, along + T, 0, Hh); seg(d0, d1, 2.05, Hh)
                # kapının ötesi: koridor duvarı
                o = rng.uniform(1.0, 2.5)
                if w == 0: add([d0 - 1, 0, -o - T], [d1 + 1, Hh, -o], rng.random() < 0.3)
                if w == 2: add([d0 - 1, 0, B + o], [d1 + 1, Hh, B + o + T], rng.random() < 0.3)
                if w == 1: add([-o - T, 0, d0 - 1], [-o, Hh, d1 + 1], rng.random() < 0.3)
                if w == 3: add([A + o, 0, d0 - 1], [A + o + T, Hh, d1 + 1], rng.random() < 0.3)
            elif w == win_wall:
                s0 = rng.uniform(0.3, along - 1.8); s1 = s0 + rng.uniform(1.0, 1.5)
                seg(-T, s0, 0, Hh); seg(s1, along + T, 0, Hh); seg(s0, s1, 0, 0.9); seg(s0, s1, 2.1, Hh)
                far = rng.uniform(6, 15)  # pencereden görünen karşı bina
                if w == 0: add([-5, -2, -far - 1], [A + 5, Hh + 4, -far], True)
                if w == 2: add([-5, -2, B + far], [A + 5, Hh + 4, B + far + 1], True)
                if w == 1: add([-far - 1, -2, -5], [-far, Hh + 4, B + 5], True)
                if w == 3: add([A + far, -2, -5], [A + far + 1, Hh + 4, B + 5], True)
            else:
                seg(-T, along + T, 0, Hh)
        self.n_struct = len(boxes)
        # mobilya
        for _ in range(rng.integers(2, 7)):
            kind = rng.random()
            if kind < 0.35:   # masa/sehpa
                w_, d_, h_ = rng.uniform(0.5, 1.6), rng.uniform(0.4, 0.9), rng.uniform(0.4, 0.8)
            elif kind < 0.7:  # dolap / kitaplık (duvara yaslı)
                w_, d_, h_ = rng.uniform(0.5, 1.5), rng.uniform(0.3, 0.6), rng.uniform(1.2, 2.2)
            else:             # koltuk / yatak
                w_, d_, h_ = rng.uniform(1.0, 2.0), rng.uniform(0.7, 1.6), rng.uniform(0.4, 0.9)
            x = rng.uniform(0, max(0.01, A - w_)); z = rng.uniform(0, max(0.01, B - d_))
            if kind >= 0.35 and kind < 0.7:  # duvara yasla
                if rng.random() < 0.5: z = 0 if rng.random() < 0.5 else B - d_
                else: x = 0 if rng.random() < 0.5 else A - w_
            add([x, 0, z], [x + w_, h_, z + d_], rng.random() < 0.7)
        # dünyaya döndür + kaydır
        self.rot = rng.uniform(-np.pi, np.pi); self.off = np.array([rng.uniform(-2, 2), rng.uniform(-1.6, -1.2), rng.uniform(-2, 2)])
        self.lo = np.stack([b[0] for b in boxes]); self.hi = np.stack([b[1] for b in boxes])
        self.tex = np.array([b[2] for b in boxes])
        # dokulu yüzeylerde bile doku yer yer seyrek: kutu başına doku yoğunluğu
        self.texdens = np.where(self.tex, rng.uniform(0.6, 1.0, len(boxes)), rng.uniform(0.0, 0.08, len(boxes)))

    def to_room(self, p):  # dünya → oda (N,3)
        c, s = np.cos(self.rot), np.sin(self.rot)
        q = p - self.off
        return np.stack([q[..., 0] * c + q[..., 2] * s, q[..., 1], -q[..., 0] * s + q[..., 2] * c], -1)

    def dir_to_room(self, d):
        c, s = np.cos(self.rot), np.sin(self.rot)
        return np.stack([d[..., 0] * c + d[..., 2] * s, d[..., 1], -d[..., 0] * s + d[..., 2] * c], -1)

    def to_world(self, p):
        c, s = np.cos(self.rot), np.sin(self.rot)
        return np.stack([p[..., 0] * c - p[..., 2] * s, p[..., 1], p[..., 0] * s + p[..., 2] * c], -1) + self.off

    def inside_any(self, p_room, margin=0.3):
        return np.any(np.all((p_room[None] > self.lo - margin) & (p_room[None] < self.hi + margin), -1))

    def raycast(self, o_room, d_room):
        """o: (3,), d: (N,3) birim. Dönüş: t (N,), kutu indeksi (N,), normal ekseni (N,)"""
        inv = 1.0 / np.where(np.abs(d_room) < 1e-12, 1e-12, d_room)
        t1 = (self.lo[None] - o_room) * inv[:, None]; t2 = (self.hi[None] - o_room) * inv[:, None]
        tmin = np.minimum(t1, t2); tmax = np.maximum(t1, t2)
        t0 = tmin.max(-1); tE = tmax.min(-1); axis = tmin.argmax(-1)
        ok = (t0 <= tE) & (t0 > 1e-6)
        t0 = np.where(ok, t0, np.inf)
        bi = t0.argmin(-1); t = t0[np.arange(len(d_room)), bi]
        return t, bi, axis[np.arange(len(d_room)), bi]

    def sample_pose(self, near=False):
        rng = self.rng
        for _ in range(100):
            p = np.array([rng.uniform(0.4, self.A - 0.4), rng.uniform(1.0, 1.75), rng.uniform(0.4, self.B - 0.4)])
            if not self.inside_any(p, 0.25): break
        yaw = rng.uniform(-np.pi, np.pi)
        pitch = np.clip(rng.normal(-0.15, 0.45), -1.3, 1.1)
        if near:  # duvara/mobilyaya yakın bakış: hedef noktaya doğru yaklaş
            pitch = rng.uniform(-0.9, 0.3)
        roll = rng.normal(0, 0.08)
        return self.pose_from(p, yaw, pitch, roll)

    def pose_from(self, p_room, yaw, pitch, roll=0.0):
        """kamera→dünya 4×4 (OpenGL kamera). yaw: oda +X'ten, pitch: yukarı +"""
        fwd = np.array([np.cos(pitch) * np.cos(yaw), np.sin(pitch), np.cos(pitch) * np.sin(yaw)])
        up0 = np.array([0, 1.0, 0]); right = np.cross(fwd, up0); right /= np.linalg.norm(right); up = np.cross(right, fwd)
        cr, sr = np.cos(roll), np.sin(roll)
        right, up = right * cr + up * sr, -right * sr + up * cr
        R_room = np.stack([right, up, -fwd], 1)  # sütunlar: kamera eksenleri oda koordinatında
        c, s = np.cos(self.rot), np.sin(self.rot)
        Rw = np.array([[c, 0, -s], [0, 1, 0], [s, 0, c]])
        M = np.eye(4); M[:3, :3] = Rw @ R_room; M[:3, 3] = self.to_world(p_room[None])[0]
        return M


def intrinsics(rng=None):
    f = 128.0 if rng is None else rng.uniform(118, 140)
    return f, f, W / 2 + (0 if rng is None else rng.normal(0, 1.5)), H / 2 + (0 if rng is None else rng.normal(0, 1.5))


def render(room, M, K):
    fx, fy, cx, cy = K
    cc, rr = np.meshgrid(np.arange(W) + 0.5, np.arange(H) + 0.5)
    x = (cc - cx) / fx; y = -(rr - cy) / fy
    dcam = np.stack([x, y, -np.ones_like(x)], -1).reshape(-1, 3)
    L = np.linalg.norm(dcam, axis=-1)
    dw = (M[:3, :3] @ (dcam / L[:, None]).T).T
    o = room.to_room(M[:3, 3][None])[0]; dr = room.dir_to_room(dw)
    t, bi, ax = room.raycast(o, dr)
    z = (t / L).reshape(H, W)  # optik eksen boyunca
    hit = o + dr * t[:, None]
    # yüzey normali (oda): kutu ekseni, ışına karşı
    n = np.zeros_like(dr); n[np.arange(len(dr)), ax] = -np.sign(dr[np.arange(len(dr)), ax])
    cosi = np.abs((n * dr).sum(-1)).reshape(H, W)
    # doku: kutu yoğunluğu × yüzey üstü desen (bazı bölgeler düz)
    hit = np.nan_to_num(hit, nan=0.0, posinf=0.0, neginf=0.0)
    patt = 0.5 + 0.5 * np.sin(hit[:, 0] * 3.1 + 1.7 * hit[:, 1]) * np.sin(hit[:, 2] * 2.3 - hit[:, 1] * 1.3)
    texture = (room.texdens[bi] * (0.5 + 0.5 * patt)).reshape(H, W)
    return z.astype(np.float32), bi.reshape(H, W), texture.astype(np.float32), cosi.astype(np.float32)


def smooth_noise(rng, sigma_px, shape=(H, W)):
    """düşük frekanslı gürültü (std≈1)"""
    sh = (max(2, int(shape[0] / sigma_px) + 2), max(2, int(shape[1] / sigma_px) + 2))
    g = rng.normal(0, 1, sh)
    yi = np.linspace(0, sh[0] - 1.001, shape[0]); xi = np.linspace(0, sh[1] - 1.001, shape[1])
    y0 = yi.astype(int); x0 = xi.astype(int); fy = (yi - y0)[:, None]; fx = (xi - x0)[None]
    a = g[y0][:, x0]; b = g[y0][:, x0 + 1]; c = g[y0 + 1][:, x0]; d = g[y0 + 1][:, x0 + 1]
    return (a * (1 - fx) * (1 - fy) + b * fx * (1 - fy) + c * (1 - fx) * fy + d * fx * fy) / 0.6


def gauss_blur(img, s):
    r = int(3 * s); k = np.exp(-0.5 * (np.arange(-r, r + 1) / s) ** 2); k /= k.sum()
    p = np.pad(img, ((r, r), (r, r)), mode="edge")
    p = np.apply_along_axis(lambda v: np.convolve(v, k, "valid"), 1, p)
    return np.apply_along_axis(lambda v: np.convolve(v, k, "valid"), 0, p)


def arcore_like(rng, z, bi, texture, cosi):
    """Gerçek derinlikten ARCore benzeri ham + yoğun derinlik."""
    valid = np.isfinite(z) & (z < 20)
    zz = np.where(valid, z, 20.0)
    # derinlik süreksizliği (kenar)
    gx = np.abs(np.diff(zz, axis=1, prepend=zz[:, :1])); gy = np.abs(np.diff(zz, axis=0, prepend=zz[:1]))
    edge = np.maximum(gx, gy) > 0.05 * zz
    edge = edge | np.roll(edge, 1, 0) | np.roll(edge, -1, 0) | np.roll(edge, 1, 1) | np.roll(edge, -1, 1)
    # --- ham derinlik
    p = texture * np.clip(1.25 - zz / 5.0, 0, 1) * np.clip(cosi * 2.2, 0, 1)
    p = np.where(zz < 0.9, np.maximum(p, 0.15), p)       # yakında dokusuz yüzey de az da olsa ölçülür
    p *= rng.uniform(0.7, 1.1)                             # karenin genel kalitesi (hareket, ışık)
    rawv = valid & (rng.random(z.shape) < np.clip(p, 0, 0.97)) & (zz > 0.25) & (zz < 8)
    sig = 0.004 + 0.012 * zz * zz / 4 + 0.01 * (1 - cosi)  # göreli değil mutlak (m)
    noise = sig * (0.6 * smooth_noise(rng, 6) + 0.8 * rng.normal(0, 1, z.shape))
    raw = np.where(rawv, zz + noise, 0.0)
    conf = np.clip(255 * (p * rng.uniform(0.8, 1.2, z.shape)) - 25 * np.abs(noise) / np.maximum(sig, 1e-3) + rng.normal(0, 15, z.shape), 0, 255)
    # kenarda uçan pikseller: ön ve arka yüzey arası
    fly = rawv & edge & (rng.random(z.shape) < 0.6)
    nb = np.maximum.reduce([np.roll(zz, 2, 1), np.roll(zz, -2, 1), np.roll(zz, 2, 0), np.roll(zz, -2, 0)])
    raw = np.where(fly, zz + (nb - zz) * rng.uniform(0.1, 0.9, z.shape), raw)
    conf = np.where(fly, conf * rng.uniform(0.3, 1.0, z.shape), conf)
    # aykırı değerler (tekrarlayan desen, yansıma)
    out = rawv & (rng.random(z.shape) < 0.02)
    raw = np.where(out, rng.uniform(0.4, 6, z.shape), raw); conf = np.where(out, rng.uniform(0, 120, z.shape), conf)
    conf = np.where(rawv, conf, 0).astype(np.float32); raw = raw.astype(np.float32)
    # --- yoğun derinlik: güvenli ham ölçümlerin normalize konvolüsyonu (kenar rampası), çok ölçekli doldurma
    wsrc = (raw > 0) * (conf > 90) * (conf / 255.0) ** 2
    num = np.zeros_like(raw, dtype=np.float64); den = np.zeros_like(num)
    for s, wgt in ((2.0, 1.0), (6.0, 0.15), (18.0, 0.02)):
        num += wgt * gauss_blur(raw * wsrc, s); den += wgt * gauss_blur(wsrc, s)
    dense = np.where(den > 1e-4, num / np.maximum(den, 1e-9), 0)
    # ML derinliği: dokusuz bölgede monoküler tahmin ~ gerçek + düşük frekanslı ölçek hatası, hafif bulanık
    mono = gauss_blur(zz, 1.5) * (1 + 0.06 * smooth_noise(rng, 30))
    support = np.clip(den / (den + 0.02), 0, 1)
    mix = rng.uniform(0.3, 0.8)
    dense = np.where(den > 1e-4, support * dense + (1 - support) * (mix * mono + (1 - mix) * dense), mono)
    dense = np.where((dense > 0.3) & (dense < 8) & valid, dense, 0).astype(np.float32)
    gt = np.where(valid & (zz < 8), zz, 0).astype(np.float32)
    return raw, conf, dense, gt


def sample(rng, room=None):
    room = room or Room(rng)
    M = room.sample_pose(near=rng.random() < 0.3); K = intrinsics(rng)
    z, bi, tex, cosi = render(room, M, K)
    raw, conf, dense, gt = arcore_like(rng, z, bi, tex, cosi)
    return dict(raw=raw, conf=conf, dense=dense, gt=gt, K=np.array(K, np.float32), M=M.astype(np.float32))


if __name__ == "__main__":
    import sys, time
    n = int(sys.argv[1]); out = sys.argv[2]; seed = int(sys.argv[3]) if len(sys.argv) > 3 else 0
    rng = np.random.default_rng(seed); t = time.time()
    R, C, D, G, Ks = [], [], [], [], []
    room = None
    for i in range(n):
        if i % 8 == 0: room = Room(rng)
        s = sample(rng, room)
        R.append(s["raw"]); C.append(s["conf"]); D.append(s["dense"]); G.append(s["gt"]); Ks.append(s["K"])
    np.savez_compressed(out, raw=np.stack(R), conf=np.stack(C).astype(np.uint8), dense=np.stack(D), gt=np.stack(G), K=np.stack(Ks))
    g = np.stack(G); r = np.stack(R)
    print(f"{n} kare {time.time()-t:.1f}s · ham kapsama %{100*(r>0).mean()/max(1e-9,(g>0).mean()):.1f}")
