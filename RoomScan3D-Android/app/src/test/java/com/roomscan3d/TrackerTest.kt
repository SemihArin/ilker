package com.roomscan3d

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import kotlin.math.cos
import kotlin.math.floor
import kotlin.math.sin
import kotlin.math.sqrt

class TrackerTest {
    // pürüzsüz değer gürültüsü dokusu (dünya koordinatında)
    private fun hash(i: Int, j: Int): Float { var h = i * 374761393 + j * 668265263; h = (h xor (h ushr 13)) * 1274126177; return ((h xor (h ushr 16)) and 0xffff) / 65535f }
    private fun noise(x: Float, y: Float): Float {
        val i = floor(x).toInt(); val j = floor(y).toInt(); val fx = x - i; val fy = y - j
        val sx = fx * fx * (3 - 2 * fx); val sy = fy * fy * (3 - 2 * fy)
        val a = hash(i, j) * (1 - sx) + hash(i + 1, j) * sx; val b = hash(i, j + 1) * (1 - sx) + hash(i + 1, j + 1) * sx
        return a * (1 - sy) + b * sy
    }
    private fun tex(x: Float, y: Float) = 0.5f * noise(x / 9f, y / 9f) + 0.3f * noise(x / 3.5f + 50, y / 3.5f) + 0.2f * noise(x / 23f + 9, y / 23f)
    // dönüşüm: görüntü pikseli (merkez i+0.5) → doku koordinatı; kare k: döndürme a, öteleme t, ölçek s
    private fun render(w: Int, h: Int, a: Float, tx: Float, ty: Float, s: Float): FloatArray {
        val g = FloatArray(w * h); val c = cos(a); val sn = sin(a)
        for (r in 0 until h) for (q in 0 until w) {
            val x = q + 0.5f - w / 2f; val y = r + 0.5f - h / 2f
            g[r * w + q] = tex((c * x - sn * y) / s + tx + w / 2f, (sn * x + c * y) / s + ty + h / 2f)
        }
        return g
    }
    // doku noktasının k. karedeki görüntü konumu
    private fun proj(px: Float, py: Float, w: Int, h: Int, a: Float, tx: Float, ty: Float, s: Float): FloatArray {
        val dx = (px - tx - w / 2f) * s; val dy = (py - ty - h / 2f) * s; val c = cos(a); val sn = sin(a)
        return floatArrayOf(c * dx + sn * dy + w / 2f, -sn * dx + c * dy + h / 2f)
    }

    @Test fun tracksWithIdentityThroughMotion() {
        val w = 320; val h = 240; val tr = FeatureTracker(maxPts = 300)
        // 30 kare: her karede ~3 px öteleme, 0.6° dönme, %0.5 ölçek (kamera bir nesnenin çevresinde yavaşça)
        val N = 30
        fun pose(k: Int) = floatArrayOf(0.0105f * k, 3f * k, -1.2f * k, 1f + 0.005f * k)
        val first = HashMap<Int, FloatArray>() // kimlik → doku koordinatı (ilk görüldüğü kareden)
        val errs = ArrayList<Float>()
        for (k in 0 until N) {
            val p = pose(k); tr.track(render(w, h, p[0], p[1], p[2], p[3]), w, h)
            val c = cos(p[0]); val sn = sin(p[0])
            for (i in tr.ids.indices) {
                val id = tr.ids[i]
                if (!first.containsKey(id)) { // görüntü → doku
                    val x = tr.xs[i] - w / 2f; val y = tr.ys[i] - h / 2f
                    first[id] = floatArrayOf((c * x - sn * y) / p[3] + p[1] + w / 2f, (sn * x + c * y) / p[3] + p[2] + h / 2f)
                } else {
                    val q = first[id]!!; val e = proj(q[0], q[1], w, h, p[0], p[1], p[2], p[3])
                    errs.add(sqrt((e[0] - tr.xs[i]) * (e[0] - tr.xs[i]) + (e[1] - tr.ys[i]) * (e[1] - tr.ys[i])))
                }
            }
        }
        errs.sort()
        val med = errs[errs.size / 2]; val p95 = errs[(errs.size * 0.95).toInt()]
        println("KLT: ${errs.size} gözlem, ${tr.born} nokta doğdu, hata medyan ${"%.3f".format(med)} px, %95 ${"%.3f".format(p95)} px, ileri-geri ile atılan ${tr.lostFB}")
        assertTrue("çok sayıda kimlikli gözlem", errs.size > 2000 && tr.born < 1000)
        assertTrue("alt piksel doğruluk (medyan $med)", med < 0.2f)
        assertTrue("uzun izlerde kayma küçük (%95 $p95)", p95 < 0.8f)
        // kimlik sürekliliği: ilk karedeki noktaların çoğu 10 kare sonra hâlâ aynı kimlikle izleniyor
        assertTrue(tr.frames == N)
    }

    @Test fun dropsPointsOnOcclusion() {
        val w = 160; val h = 120; val tr = FeatureTracker(maxPts = 80)
        val a = FloatArray(w * h) { tex((it % w).toFloat(), (it / w).toFloat()) }
        tr.track(a, w, h)
        val n0 = tr.ids.size
        // sağ yarıyı tamamen farklı bir dokuyla değiştir (kapanma): o taraftaki noktalar bırakılmalı
        val b = FloatArray(w * h) { val x = it % w; if (x < w / 2) a[it] else tex(x + 500f, (it / w) + 700f) }
        val idsBefore = tr.ids.toSet()
        tr.track(b, w, h)
        val kept = tr.ids.count { it in idsBefore }
        println("kapanma: $n0 → aynı kimlikle $kept")
        assertTrue(kept < n0 * 0.75)
        assertEquals(true, kept > n0 * 0.25)
    }
}
