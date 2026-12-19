package com.roomscan3d

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Kimlikli nokta takibi (piramitli Lucas-Kanade, KLT). Her kamera karesinde noktalar bir önceki kareden izlenir;
 * kareler arası hareket küçük olduğu için aynı nokta güvenle tanınır ve KİMLİĞİNİ korur. İleri-geri denetimi:
 * nokta yeni kareden eski kareye geri izlendiğinde başladığı yere dönmezse (> fbMax piksel) bırakılır.
 * Seyrekleşen bölgelere (ızgara hücreleri) yeni köşe noktaları (Shi-Tomasi) eklenir.
 * Koordinatlar: sürekli piksel; i. pikselin merkezi i+0.5 (web tarafıyla aynı kural).
 */
class FeatureTracker(
    val maxPts: Int = 600, val cell: Int = 32, val win: Int = 7, val levels: Int = 4,
    val fbMax: Float = 0.6f, val minEig: Float = 2e-4f,
) {
    class Pyr(val w: IntArray, val h: IntArray, val img: Array<FloatArray>)
    private var prev: Pyr? = null
    var ids = IntArray(0); private set
    var xs = FloatArray(0); private set
    var ys = FloatArray(0); private set
    private var nextId = 1
    var frames = 0; private set
    var lostFB = 0; private set
    var born = 0; private set

    /** gray: 0..1, satır 0 = üst. Dönüş: bu karedeki nokta sayısı. */
    fun track(gray: FloatArray, w: Int, h: Int): Int {
        val cur = pyramid(gray, w, h)
        val p = prev
        if (p != null && ids.isNotEmpty() && p.w[0] == w && p.h[0] == h) {
            val nIds = IntArray(ids.size); val nx = FloatArray(ids.size); val ny = FloatArray(ids.size); var n = 0
            val out = FloatArray(2); val back = FloatArray(2)
            for (k in ids.indices) {
                if (!lk(p, cur, xs[k], ys[k], xs[k], ys[k], out)) continue
                // ileri-geri denetimi
                if (!lk(cur, p, out[0], out[1], xs[k], ys[k], back)) continue
                if (abs(back[0] - xs[k]) + abs(back[1] - ys[k]) > fbMax) { lostFB++; continue }
                if (out[0] < win + 1 || out[1] < win + 1 || out[0] > w - win - 1 || out[1] > h - win - 1) continue
                nIds[n] = ids[k]; nx[n] = out[0]; ny[n] = out[1]; n++
            }
            ids = nIds.copyOf(n); xs = nx.copyOf(n); ys = ny.copyOf(n)
        }
        if (ids.size < maxPts * 0.85f || frames % 5 == 0) detect(gray, w, h)
        prev = cur; frames++
        return ids.size
    }

    fun reset() { prev = null; ids = IntArray(0); xs = FloatArray(0); ys = FloatArray(0) }

    // ---- piramit: her düzey 2×2 ortalama ----
    private fun pyramid(g: FloatArray, w: Int, h: Int): Pyr {
        val W = IntArray(levels); val H = IntArray(levels); val I = arrayOfNulls<FloatArray>(levels)
        W[0] = w; H[0] = h; I[0] = g
        for (l in 1 until levels) {
            val pw = W[l - 1]; val ph = H[l - 1]; val src = I[l - 1]!!
            val nw = pw / 2; val nh = ph / 2; val dst = FloatArray(nw * nh)
            for (r in 0 until nh) for (c in 0 until nw) {
                val i = 2 * r * pw + 2 * c
                dst[r * nw + c] = 0.25f * (src[i] + src[i + 1] + src[i + pw] + src[i + pw + 1])
            }
            W[l] = nw; H[l] = nh; I[l] = dst
        }
        @Suppress("UNCHECKED_CAST")
        return Pyr(W, H, I as Array<FloatArray>)
    }

    private fun samp(img: FloatArray, w: Int, h: Int, x: Float, y: Float): Float {
        val fx = x - 0.5f; val fy = y - 0.5f
        // kenarda kenar pikseli tekrarlanır (kaba piramit düzeylerinde pencere taşabilir)
        val cx = min(w - 1.001f, max(0f, fx)); val cy = min(h - 1.001f, max(0f, fy))
        if (w < 2 || h < 2 || fx < -w || fy < -h || fx > 2 * w || fy > 2 * h) return Float.NaN
        val x0 = cx.toInt(); val y0 = cy.toInt()
        val ax = cx - x0; val ay = cy - y0; val i = y0 * w + x0
        return (img[i] * (1 - ax) + img[i + 1] * ax) * (1 - ay) + (img[i + w] * (1 - ax) + img[i + w + 1] * ax) * ay
    }

    /**
     * a'daki (x,y) noktasını b'de bul; (gx,gy) tahmin. Piramit, ters bileşimsel LK (öteleme).
     * Dönüş: bulunduysa true, sonuç out'ta.
     */
    fun lk(a: Pyr, b: Pyr, x: Float, y: Float, gx: Float, gy: Float, out: FloatArray): Boolean {
        val n = (2 * win + 1) * (2 * win + 1)
        val T = FloatArray(n); val Gx = FloatArray(n); val Gy = FloatArray(n)
        var dx = (gx - x) / (1 shl (levels - 1)); var dy = (gy - y) / (1 shl (levels - 1))
        for (l in levels - 1 downTo 0) {
            val s = 1f / (1 shl l)
            val px = x * s; val py = y * s
            val aw = a.w[l]; val ah = a.h[l]; val ai = a.img[l]; val bw = b.w[l]; val bh = b.h[l]; val bi = b.img[l]
            // şablon ve eğimleri (referans karede, bir kez)
            var k = 0; var h11 = 0f; var h12 = 0f; var h22 = 0f
            for (j in -win..win) for (i in -win..win) {
                val xx = px + i; val yy = py + j
                val t = samp(ai, aw, ah, xx, yy)
                val ex = samp(ai, aw, ah, xx + 1, yy) - samp(ai, aw, ah, xx - 1, yy)
                val ey = samp(ai, aw, ah, xx, yy + 1) - samp(ai, aw, ah, xx, yy - 1)
                if (t.isNaN() || ex.isNaN() || ey.isNaN()) return false
                T[k] = t; Gx[k] = 0.5f * ex; Gy[k] = 0.5f * ey
                h11 += Gx[k] * Gx[k]; h12 += Gx[k] * Gy[k]; h22 += Gy[k] * Gy[k]; k++
            }
            val det = h11 * h22 - h12 * h12
            if (det < 1e-10f) return false
            for (it in 0 until 20) {
                var b1 = 0f; var b2 = 0f; k = 0
                for (j in -win..win) for (i in -win..win) {
                    val v = samp(bi, bw, bh, px + dx + i, py + dy + j)
                    if (v.isNaN()) return false
                    val e = v - T[k]; b1 += Gx[k] * e; b2 += Gy[k] * e; k++
                }
                val ux = (h22 * b1 - h12 * b2) / det; val uy = (h11 * b2 - h12 * b1) / det
                dx -= ux; dy -= uy
                if (ux * ux + uy * uy < 1e-4f) break
            }
            if (l > 0) { dx *= 2; dy *= 2 }
        }
        out[0] = x + dx; out[1] = y + dy
        return true
    }

    // ---- yeni noktalar: boş ızgara hücrelerinde en güçlü köşe (Shi-Tomasi en küçük özdeğer) ----
    private fun detect(g: FloatArray, w: Int, h: Int) {
        val gw = (w + cell - 1) / cell; val gh = (h + cell - 1) / cell
        val occ = BooleanArray(gw * gh)
        for (k in ids.indices) occ[min(gh - 1, (ys[k] / cell).toInt()) * gw + min(gw - 1, (xs[k] / cell).toInt())] = true
        val room = maxPts - ids.size; if (room <= 0) return
        val bestV = FloatArray(gw * gh); val bestI = IntArray(gw * gh) { -1 }
        val b = win + 2
        for (r in b until h - b step 2) for (c in b until w - b step 2) {
            val cellK = (r / cell) * gw + (c / cell); if (occ[cellK]) continue
            var sxx = 0f; var syy = 0f; var sxy = 0f
            for (j in -2..2) for (i in -2..2) {
                val q = (r + j) * w + c + i
                val ex = 0.5f * (g[q + 1] - g[q - 1]); val ey = 0.5f * (g[q + w] - g[q - w])
                sxx += ex * ex; syy += ey * ey; sxy += ex * ey
            }
            val tr = 0.5f * (sxx + syy); val e = tr - sqrt(max(0f, tr * tr - (sxx * syy - sxy * sxy)))
            if (e > bestV[cellK]) { bestV[cellK] = e; bestI[cellK] = r * w + c }
        }
        val cand = (0 until gw * gh).filter { bestI[it] >= 0 && bestV[it] > minEig }.sortedByDescending { bestV[it] }.take(room)
        if (cand.isEmpty()) return
        val nIds = ids.copyOf(ids.size + cand.size); val nx = xs.copyOf(ids.size + cand.size); val ny = ys.copyOf(ids.size + cand.size)
        var n = ids.size
        for (k in cand) { val i = bestI[k]; nIds[n] = nextId++; nx[n] = (i % w) + 0.5f; ny[n] = (i / w) + 0.5f; n++; born++ }
        ids = nIds; xs = nx; ys = ny
    }

    companion object {
        /** Kamera Y düzleminden küçültülmüş gri görüntü (tam sayı kat f ile kutu ortalaması), 0..1. */
        fun grayFromY(y: java.nio.ByteBuffer, rowStride: Int, pixStride: Int, iw: Int, ih: Int, f: Int): Triple<FloatArray, Int, Int> {
            val w = iw / f; val h = ih / f; val g = FloatArray(w * h); val inv = 1f / (255f * f * f)
            for (r in 0 until h) for (c in 0 until w) {
                var s = 0
                for (j in 0 until f) { val row = (r * f + j) * rowStride; for (i in 0 until f) s += y.get(row + (c * f + i) * pixStride).toInt() and 255 }
                g[r * w + c] = s * inv
            }
            return Triple(g, w, h)
        }
    }
}
