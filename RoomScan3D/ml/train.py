"""Derinlik düzeltme ağı (DepthFixNet) eğitimi + kural tabanlı yöntemle karşılaştırma ve kural ayarı.

Girdi (5 kanal): ham derinlik/4, ham var mı, güven/255, yoğun derinlik/4, yoğun var mı
Çıktı (2 kanal): taban derinliğe (yoğun, yoksa ham) log-ölçek düzeltmesi, "bu piksel doğru mu" logit'i
Kullanım: python3 train.py <veri klasörü> <çıkış json> [kanal]
"""
import sys, json, time, glob
import numpy as np, torch, torch.nn as nn, torch.nn.functional as F

torch.manual_seed(0)
S = sys.argv[1]; OUT = sys.argv[2]; CH = int(sys.argv[3]) if len(sys.argv) > 3 else 8
GOOD_REL, GOOD_ABS = 0.03, 0.03   # "doğru": hata < max(%3, 3 cm)
BAD_REL, BAD_ABS = 0.08, 0.10     # "hayalet üretir": hata > max(%8, 10 cm)


def load(files):
    ds = [np.load(f) for f in files]
    return {k: np.concatenate([d[k] for d in ds]) for k in ("raw", "conf", "dense", "gt")}


def feats(raw, conf, dense):
    raw = torch.as_tensor(raw); conf = torch.as_tensor(conf).float(); dense = torch.as_tensor(dense)
    return torch.stack([raw / 4, (raw > 0).float(), conf / 255, dense / 4, (dense > 0).float()], 1)


class Net(nn.Module):
    # 3×3 genişletilmiş (dilated) evrişimler: alıcı alan ~31 piksel, az parametre (telefonda JS ile çalışır)
    def __init__(s, c=8):
        super().__init__()
        s.l = nn.ModuleList([nn.Conv2d(5, c, 3, padding=1), nn.Conv2d(c, c, 3, padding=2, dilation=2),
                             nn.Conv2d(c, c, 3, padding=4, dilation=4), nn.Conv2d(c, c, 3, padding=8, dilation=8),
                             nn.Conv2d(c + 5, 2, 1)])
    def forward(s, x):
        h = x
        for L in s.l[:-1]: h = F.relu(L(h))
        return s.l[-1](torch.cat([h, x], 1))


def apply_net(net, raw, conf, dense, bs=256):
    outs = []
    with torch.no_grad():
        for i in range(0, len(raw), bs):
            x = feats(raw[i:i + bs], conf[i:i + bs], dense[i:i + bs]); outs.append(net(x))
    o = torch.cat(outs).numpy()
    base = np.where(dense > 0, dense, raw)
    depth = np.where(base > 0, base * np.exp(o[:, 0]), 0)
    bunc = np.exp(np.clip(o[:, 1], -6, 2))
    return depth.astype(np.float32), np.where(base > 0, bunc, 9).astype(np.float32)


def rules(raw, conf, dense, K, rawMin=40, fillTan=3.73, fillMax=5.0, fillConf=50):
    """v10.3'ün kuralları (Kotlin DepthFill + JS minConf) — ayarlanabilir parametrelerle"""
    out = np.where((raw > 0) & (conf >= rawMin), raw, 0).astype(np.float32)
    oc = np.where(out > 0, conf, 0).astype(np.float32)
    d = dense
    a = np.zeros_like(d, dtype=bool)
    f = K[:, 0][:, None, None]
    gx = np.abs(np.roll(d, -2, 2) - np.roll(d, 2, 2)) / 4; gy = np.abs(np.roll(d, -2, 1) - np.roll(d, 2, 1)) / 4
    zero = (np.roll(d, -2, 2) == 0) | (np.roll(d, 2, 2) == 0) | (np.roll(d, -2, 1) == 0) | (np.roll(d, 2, 1) == 0)
    ramp = (gx > d * fillTan / f) | (gy > d * fillTan / f) | zero
    fill = (out == 0) & (d > 0.3) & (d < fillMax) & ~ramp
    return np.where(fill, d, out), np.where(fill, fillConf, oc).astype(np.float32)


def metrics(depth, conf, gt, minConf=40):
    """kapsama: doğru ölçülen piksel oranı; kötü: hayalet üreten ölçümlerin (füzyon ağırlığıyla) payı"""
    use = (depth > 0) & (conf >= minConf) & (gt > 0)
    w = np.where(use, 0.3 + 0.7 * conf / 255, 0)
    err = np.abs(depth - gt)
    good = use & (err < np.maximum(GOOD_REL * gt, GOOD_ABS))
    bad = use & (err > np.maximum(BAD_REL * gt, BAD_ABS))
    n = (gt > 0).sum()
    return dict(coverage=good.sum() / n, used=use.sum() / n, bad_w=(w * bad).sum() / max(w.sum(), 1e-9),
                bad=bad.sum() / max(use.sum(), 1), mae_cm=100 * err[use].mean() if use.any() else np.nan)


def score(m, lam=5.0): return m["coverage"] - lam * m["bad_w"]


if __name__ == "__main__":
    tr = load(sorted(glob.glob(S + "/sim_tr*.npz"))); va = load([S + "/sim_val.npz"])
    Kva = np.load(S + "/sim_val.npz")["K"]
    print(f"eğitim {len(tr['raw'])} kare, doğrulama {len(va['raw'])} kare")
    # 1) kural tabanlı (v10.3) ve kural ayarı (rastgele arama, doğrulama kümesinin yarısında ayar, öbür yarısında ölçüm)
    half = len(va["raw"]) // 2
    A = {k: v[:half] for k, v in va.items()}; Bv = {k: v[half:] for k, v in va.items()}
    def evr(d, K, **kw): return metrics(*rules(d["raw"], d["conf"], d["dense"], K, **kw), d["gt"], minConf=kw.get("minConf", 40))
    base = evr(Bv, Kva[half:])
    rng = np.random.default_rng(0); best = (score(evr(A, Kva[:half])), {})
    for it in range(60):
        p = dict(rawMin=int(rng.integers(20, 200)), fillTan=float(rng.uniform(0.5, 6)), fillMax=float(rng.uniform(2.5, 6)), fillConf=int(rng.integers(40, 120)))
        s = score(evr(A, Kva[:half], **p))
        if s > best[0]: best = (s, p)
    tuned = evr(Bv, Kva[half:], **best[1])
    print("kurallar v10.3      :", {k: round(float(v), 4) for k, v in base.items()})
    print("kurallar (ayarlı)   :", {k: round(float(v), 4) for k, v in tuned.items()}, best[1])
    # 2) ağ
    net = Net(CH); opt = torch.optim.Adam(net.parameters(), 3e-3)
    X = feats(tr["raw"], tr["conf"], tr["dense"]); G = torch.as_tensor(tr["gt"])
    baseT = torch.where(X[:, 3] > 0, X[:, 3] * 4, X[:, 0] * 4)
    m = (G > 0) & (baseT > 0)
    lab = (torch.abs(baseT - G) < 0).float()  # yer tutucu
    n = len(X); t0 = time.time(); EP = 10
    sched = torch.optim.lr_scheduler.OneCycleLR(opt, 3e-3, total_steps=EP * (n // 32 + 1))
    for ep in range(EP):
        perm = torch.randperm(n); tot = 0
        for i in range(0, n, 32):
            idx = perm[i:i + 32]; x = X[idx]; g = G[idx]; b = baseT[idx]; mm = m[idx]
            o = net(x); pred = b * torch.exp(o[:, 0])
            # Laplace olabilirlik: ağ hem düzeltmeyi hem de KENDİ göreli hata payını (lb = log b) öğrenir
            lb = torch.clamp(o[:, 1], -6, 2)
            r = torch.abs(torch.log(torch.clamp(pred, 1e-3)) - torch.log(torch.clamp(g, 1e-3)))
            loss = ((r / torch.exp(lb) + lb) * mm).sum() / mm.sum().clamp(min=1)
            opt.zero_grad(); loss.backward(); opt.step(); sched.step(); tot += loss.item() * len(idx)
        print(f"  dönem {ep + 1}/{EP} kayıp {tot / n:.4f} ({time.time() - t0:.0f} s)", flush=True)
    net.eval()
    dB, bB = apply_net(net, Bv["raw"], Bv["conf"], Bv["dense"])
    for bmax in (0.02, 0.04, 0.08):
        nm = metrics(dB, np.where(bB <= bmax, np.clip(255 * 0.01 / bB, 1, 255), 0), Bv["gt"], minConf=1)
        print(f"sinir ağı ({CH} kanal) b≤{bmax}:", {k: round(float(v), 4) for k, v in nm.items()})
    ba = np.abs(np.log(np.maximum(dB, 1e-3)) - np.log(np.maximum(Bv["gt"], 1e-3)))[(Bv["gt"] > 0) & (bB < 9)]
    bp = bB[(Bv["gt"] > 0) & (bB < 9)]
    for lo, hi in ((0, 0.01), (0.01, 0.02), (0.02, 0.04), (0.04, 0.08), (0.08, 9)):
        sel = (bp >= lo) & (bp < hi)
        print(f"  tahmini b {lo}-{hi}: piksel %{100*sel.mean():.1f}, gerçek göreli hata ortanca {np.median(ba[sel]) if sel.any() else float('nan'):.4f}")
    best_t = 0.04
    nparams = sum(p.numel() for p in net.parameters())
    layers = []
    for L in net.l:
        layers.append(dict(cin=L.in_channels, cout=L.out_channels, k=L.kernel_size[0], dil=L.dilation[0],
                           w=[round(float(v), 6) for v in L.weight.detach().numpy().ravel()], b=[round(float(v), 6) for v in L.bias.detach().numpy()]))
    json.dump(dict(name="DepthFixNet", kind="laplace", bRef=0.01, channels=CH, params=nparams, threshold=round(float(best_t), 3), layers=layers,
                   eval=dict(rules_v103=base, rules_tuned=tuned, tuned_params=best[1])), open(OUT, "w"), default=float)
    print("parametre", nparams, "→", OUT)
