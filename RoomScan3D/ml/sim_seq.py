"""Sanal odada telefonla tarama kaydı üretir: RS3F (Android ile aynı biçim, ham + yoğun derinlik) + sahne JSON.
Kullanım: python3 sim_seq.py <çıkış öneki> <tohum>"""
import sys, json, struct
import numpy as np
from sim import Room, render, arcore_like, intrinsics, W, H

out, seed = sys.argv[1], int(sys.argv[2])
rng = np.random.default_rng(seed)
room = Room(rng)
K = intrinsics(None)
# tarama yolu: odada 3 durak, her durakta 3 eğimde 360° (telefonu yavaşça çevirmek gibi)
stops = []
for _ in range(60):
    p = np.array([rng.uniform(0.6, room.A - 0.6), rng.uniform(1.3, 1.6), rng.uniform(0.6, room.B - 0.6)])
    if not room.inside_any(p, 0.35) and all(np.linalg.norm(p - q) > 1.0 for q in stops): stops.append(p)
    if len(stops) == 3: break
frames = []
for p in stops:
    for pitch in (-0.6, 0.0, 0.55):
        for k in range(18):
            yaw = 2 * np.pi * k / 18 + rng.normal(0, 0.03)
            frames.append(room.pose_from(p + rng.normal(0, 0.02, 3), yaw, pitch + rng.normal(0, 0.03), rng.normal(0, 0.03)))
buf = bytearray(); HEADER = 136; CW, CH = W // 2, H // 2
for i, M in enumerate(frames):
    z, bi, tex, cosi = render(room, M, K)
    raw, conf, dense, gt = arcore_like(rng, z, bi, tex, cosi)
    hdr = bytearray(HEADER)
    struct.pack_into("<iid", hdr, 0, 0x52533346, HEADER, i / 5.0)
    struct.pack_into("<16f", hdr, 16, *M.T.ravel())  # sütun öncelikli
    struct.pack_into("<ii4f", hdr, 80, W, H, *K)
    struct.pack_into("<ii", hdr, 104, CW, CH)
    struct.pack_into("<fiif", hdr, 112, 0.0, -1, -1, float("nan"))
    struct.pack_into("<i", hdr, 128, 1)
    buf += hdr
    buf += np.round(raw * 1000).clip(0, 65535).astype("<u2").tobytes()
    buf += conf.astype(np.uint8).tobytes()
    buf += bytes(CW * CH * 3)
    buf += np.round(dense * 1000).clip(0, 65535).astype("<u2").tobytes()
open(out + ".bin", "wb").write(buf)
json.dump(dict(rot=room.rot, off=room.off.tolist(), lo=room.lo.tolist(), hi=room.hi.tolist(), n_struct=room.n_struct,
               A=room.A, B=room.B, H=room.H, frames=len(frames)), open(out + ".json", "w"))
print(f"{len(frames)} kare, oda {room.A:.2f}×{room.B:.2f} m (alan {room.A*room.B:.2f} m²)")
