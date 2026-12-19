package com.roomscan3d

import kotlin.math.hypot
import kotlin.math.sqrt

/** ARCore'suz tarama (Camera2 + sensörler) için saf hesaplar: birim testleri JVM'de çalışır. */
object CamMath {
    /**
     * Yerçekimi sensörü (cihaz çerçevesi, durağanken "yukarı" yönü gösterir) → kamera görüntüsü çerçevesi
     * (+X görüntüde sağ, +Y görüntüde yukarı, +Z ekrandan kullanıcıya; arka kamera −Z'ye bakar).
     * Arka kamera görüntüsü sensör yönündedir (yatay); dik ekranda görüntü sensorOrientation kadar saat yönünde döndürülerek gösterilir.
     */
    fun upInCamera(g: FloatArray, sensorOrientation: Int): FloatArray {
        // görüntünün sağ ve yukarı eksenleri, cihaz çerçevesinde
        val (right, up) = when (((sensorOrientation % 360) + 360) % 360) {
            90 -> floatArrayOf(0f, -1f, 0f) to floatArrayOf(1f, 0f, 0f)
            180 -> floatArrayOf(-1f, 0f, 0f) to floatArrayOf(0f, -1f, 0f)
            270 -> floatArrayOf(0f, 1f, 0f) to floatArrayOf(-1f, 0f, 0f)
            else -> floatArrayOf(1f, 0f, 0f) to floatArrayOf(0f, 1f, 0f)
        }
        val x = g[0] * right[0] + g[1] * right[1] + g[2] * right[2]
        val y = g[0] * up[0] + g[1] * up[1] + g[2] * up[2]
        val z = g[2]
        val n = sqrt(x * x + y * y + z * z).takeIf { it > 1e-6f } ?: 1f
        return floatArrayOf(x / n, y / n, z / n)
    }

    /**
     * Mercek iç parametreleri (etkin dizi pikselinde fx, fy, cx, cy) → çıktı görüntüsü pikseli.
     * Çıktı, etkin dizinin ortadan en-boy oranına göre kırpılıp ölçeklenmesiyle oluşur.
     */
    fun mapIntrinsics(fx: Float, fy: Float, cx: Float, cy: Float, arrayW: Int, arrayH: Int, outW: Int, outH: Int): FloatArray {
        val outA = outW.toFloat() / outH; val arrA = arrayW.toFloat() / arrayH
        val cropW: Float; val cropH: Float
        if (arrA > outA) { cropH = arrayH.toFloat(); cropW = cropH * outA } else { cropW = arrayW.toFloat(); cropH = cropW / outA }
        val ox = (arrayW - cropW) / 2; val oy = (arrayH - cropH) / 2; val s = outW / cropW
        return floatArrayOf(fx * s, fy * s, (cx - ox) * s, (cy - oy) * s)
    }

    /** Odak uzaklığı (mm) ve sensör genişliğinden (mm) etkin dizi pikselinde fx (kalibrasyon yoksa) */
    fun focalPixels(focalMm: Float, sensorWmm: Float, arrayW: Int) = focalMm / sensorWmm * arrayW
}

/**
 * Konum (ARCore) olmadan anahtar kare seçimi: izlenen noktaların son anahtar kareden bu yana kayması.
 * Ortanca kayma görüntü genişliğinin `minFlow` katını aşınca ya da son anahtar karedeki noktaların `keepFrac`'ından
 * azı kalınca (sahne değişiyor) yeni anahtar kare. Dönüş hızı yüksekse (bulanık) beklenir.
 */
class FlowKeyPolicy(val minFlow: Float = 0.045f, val keepFrac: Float = 0.6f, val maxOmega: Float = 0.6f, val minIntervalS: Double = 0.15, val maxKeys: Int = 250) {
    private var refIds = IntArray(0); private var refX = FloatArray(0); private var refY = FloatArray(0)
    private var lastT = -1e9
    var count = 0; private set
    var lastFlow = 0f; private set

    /** ids/xs/ys: bu karede izlenen noktalar (aynı ölçek); w: görüntü genişliği */
    fun want(t: Double, ids: IntArray, xs: FloatArray, ys: FloatArray, w: Int, omega: Float): Boolean {
        if (count >= maxKeys || t - lastT < minIntervalS || ids.size < 20) return false
        if (count == 0) return omega < maxOmega
        val pos = HashMap<Int, Int>(refIds.size * 2); for (k in refIds.indices) pos[refIds[k]] = k
        val d = ArrayList<Float>(); for (k in ids.indices) { val j = pos[ids[k]] ?: continue; d.add(hypot(xs[k] - refX[j], ys[k] - refY[j])) }
        val kept = d.size.toFloat() / refIds.size.coerceAtLeast(1)
        d.sort(); lastFlow = if (d.isEmpty()) Float.POSITIVE_INFINITY else d[d.size / 2] / w
        if (omega >= maxOmega) return false
        return lastFlow > minFlow || kept < keepFrac
    }
    fun accept(t: Double, ids: IntArray, xs: FloatArray, ys: FloatArray) { refIds = ids.copyOf(); refX = xs.copyOf(); refY = ys.copyOf(); lastT = t; count++ }
}
