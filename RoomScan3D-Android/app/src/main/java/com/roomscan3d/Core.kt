package com.roomscan3d

import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/*
 * Android'e bağımlı olmayan çekirdek (JVM birim testleriyle sınanır).
 */

/**
 * Odak → mesafe modeli.
 * Camera2 LENS_FOCUS_DISTANCE diyoptri (1/m) cinsindendir; kalibrasyon "CALIBRATED" değilse ölçek bilinmez.
 * Bu yüzden telefonun kendi ARCore derinliğiyle (görüntü merkezi) çevrimiçi kalibre edilir:
 *   1/d = a·D + b   (D: odak diyoptrisi, d: merkezdeki ölçülmüş mesafe)
 * Yalnızca odak sabitlenmiş (AF odaklandı, mercek duruyor) karelerden örnek alınır.
 * Sağlam kestirim: Theil–Sen eğimi (aykırı değerlere dayanıklı) + ortanca kesişim.
 */
class FocusModel(private val maxSamples: Int = 400) {
    private val xs = ArrayList<Float>()
    private val ys = ArrayList<Float>()
    var a = Float.NaN; private set
    var b = Float.NaN; private set
    var medRelErr = Float.NaN; private set

    val samples get() = xs.size

    fun add(diopters: Float, centerDepthM: Float) {
        if (!(diopters > 0.05f && diopters < 20f) || !(centerDepthM > 0.2f && centerDepthM < 6f)) return
        if (xs.size >= maxSamples) { xs.removeAt(0); ys.removeAt(0) }
        xs.add(diopters); ys.add(1f / centerDepthM)
    }

    /** En az 12 örnek ve yeterli diyoptri yayılımı varsa modeli kurar. */
    fun fit(): Boolean {
        val n = xs.size
        if (n < 12) return false
        val sx = xs.sorted()
        if (sx[(n * 0.9).toInt()] - sx[(n * 0.1).toInt()] < 0.15f) return false // hep aynı mesafe: eğim belirsiz
        val slopes = ArrayList<Float>()
        val step = max(1, n / 60)
        var i = 0
        while (i < n) {
            var j = i + 1
            while (j < n) {
                val dx = xs[j] - xs[i]
                if (abs(dx) > 0.05f) slopes.add((ys[j] - ys[i]) / dx)
                j += step
            }
            i += step
        }
        if (slopes.size < 10) return false
        slopes.sort()
        val aa = slopes[slopes.size / 2]
        val ints = FloatArray(n) { ys[it] - aa * xs[it] }; ints.sort()
        val bb = ints[n / 2]
        val errs = FloatArray(n) {
            val pred = 1f / (aa * xs[it] + bb); val d = 1f / ys[it]
            if (pred > 0) abs(pred - d) / d else 1f
        }
        errs.sort()
        a = aa; b = bb; medRelErr = errs[n / 2]
        return true
    }

    /** Odak diyoptrisinden metre; model yoksa ya da geçersizse NaN. */
    fun distance(diopters: Float): Float {
        if (a.isNaN()) return Float.NaN
        val inv = a * diopters + b
        return if (inv > 0.05f) 1f / inv else Float.NaN
    }
}

/** Kayıt biçimi: frames.bin — her kare sabit 128 baytlık başlık + derinlik + güven + renk. */
object RecordFormat {
    const val HEADER = 136 // 128: bayraklar (bit0 = yoğun derinlik düzlemi kaydın sonunda)
    const val MAGIC = 0x52533346 // "RS3F"

    class Frame(
        val t: Double, val pose: FloatArray, // kamera→dünya, sütun öncelikli (OpenGL kamera, görüntü okuma yönüne göre)
        val W: Int, val H: Int, val fx: Float, val fy: Float, val cx: Float, val cy: Float, // derinlik pikselinde
        val CW: Int, val CH: Int,
        val focusD: Float, val lensState: Int, val afState: Int, val centerDepth: Float,
        val depthMm: ShortArray, val conf: ByteArray, val rgb: ByteArray,
        val denseMm: ShortArray? = null, // ARCore yoğun derinliği (varsa; bayrak bit0)
    )

    fun size(f: Frame) = HEADER + f.W * f.H * 2 + f.W * f.H + f.CW * f.CH * 3 + (if (f.denseMm != null) f.W * f.H * 2 else 0)

    fun encode(f: Frame): ByteArray {
        val bb = ByteBuffer.allocate(size(f)).order(ByteOrder.LITTLE_ENDIAN)
        bb.putInt(MAGIC); bb.putInt(HEADER); bb.putDouble(f.t)
        for (k in 0 until 16) bb.putFloat(f.pose[k])
        bb.putInt(f.W); bb.putInt(f.H); bb.putFloat(f.fx); bb.putFloat(f.fy); bb.putFloat(f.cx); bb.putFloat(f.cy)
        bb.putInt(f.CW); bb.putInt(f.CH)
        bb.putFloat(f.focusD); bb.putInt(f.lensState); bb.putInt(f.afState); bb.putFloat(f.centerDepth)
        bb.putInt(if (f.denseMm != null) 1 else 0)
        bb.position(HEADER)
        for (v in f.depthMm) bb.putShort(v)
        bb.put(f.conf); bb.put(f.rgb)
        f.denseMm?.let { for (v in it) bb.putShort(v) }
        return bb.array()
    }
}

object DepthFill {
    /**
     * Ham derinliği (mm) yoğun derinlikle doldurur: ham piksel yoksa ya da güveni < 40 ise ve yoğun değer 0,3–5 m ise.
     * Bakış ışınına >75° eğik yoğun pikseller (kenar rampası) atlanır. Dönüş: atlanan rampa pikseli sayısı.
     */
    fun fill(depth: ShortArray, conf: ByteArray, dense: ShortArray, W: Int, H: Int, fx: Float, fy: Float, maxTan: Float = 3.73f): Int {
        var ramps = 0
        fun dv(r: Int, c: Int) = dense[r * W + c].toInt() and 0xffff
        for (r in 0 until H) for (c in 0 until W) {
            val i = r * W + c
            if (depth[i].toInt() != 0 && (conf[i].toInt() and 255) >= 40) continue
            val d = dv(r, c)
            if (d !in 300..5000) continue
            // ±2 piksel merkezi fark → piksel başına derinlik değişimi; eğik yüzeyde |∂d/∂u| ≈ d·tanθ / f
            var bad = false
            if (c >= 2 && c + 2 < W) { val a = dv(r, c - 2); val b = dv(r, c + 2)
                if (a == 0 || b == 0 || kotlin.math.abs(b - a) / 4f > d * maxTan / fx) bad = true }
            if (!bad && r >= 2 && r + 2 < H) { val a = dv(r - 2, c); val b = dv(r + 2, c)
                if (a == 0 || b == 0 || kotlin.math.abs(b - a) / 4f > d * maxTan / fy) bad = true }
            if (bad) { ramps++; continue }
            depth[i] = d.toShort(); conf[i] = 50
        }
        return ramps
    }
}

object ImageOps {
    /** YUV_420_888 düzlemlerinden NV21 (JPEG kodlayıcı için). Satır ve piksel adımları ne olursa olsun çalışır. */
    fun toNV21(
        w: Int, h: Int,
        y: ByteBuffer, yRow: Int, yPix: Int,
        u: ByteBuffer, v: ByteBuffer, uvRow: Int, uvPix: Int,
    ): ByteArray {
        val out = ByteArray(w * h * 3 / 2)
        var o = 0
        val yb = y.duplicate(); val vb = v.duplicate()
        // Hız: satır satır toplu kopya (piksel başına get() 2 MP'lik karede milyonlarca çağrı demek)
        if (yPix == 1) for (r in 0 until h) { yb.position(r * yRow); yb.get(out, o, w); o += w }
        else for (r in 0 until h) for (c in 0 until w) out[o++] = y.get(r * yRow + c * yPix)
        val hw = w / 2
        // Çoğu cihazda V düzlemi (adım 2) zaten V,U,V,U… sırasında, yani NV21'in kendisi: satır başına tek kopya.
        // Bu varsayım ilk satırda doğrulanır; tutmazsa güvenli yola dönülür.
        val interleaved = uvPix == 2 && hw > 1 && v.limit() >= 2 * hw - 1 &&
            (0 until hw - 1).all { c -> v.get(c * 2 + 1) == u.get(c * 2) }
        if (interleaved) for (r in 0 until h / 2) {
            val i = r * uvRow
            vb.position(i); vb.get(out, o, 2 * hw - 1)
            out[o + 2 * hw - 1] = u.get(i + 2 * (hw - 1)); o += 2 * hw
        } else for (r in 0 until h / 2) for (c in 0 until hw) {
            val i = r * uvRow + c * uvPix
            out[o++] = v.get(i); out[o++] = u.get(i)
        }
        return out
    }

    /** 16 bit tek düzlemli görüntüyü (derinlik) diziye kopyala: adımlar sıkıysa tek toplu kopya. */
    fun copyPlane16(buf: ByteBuffer, rowStride: Int, pixStride: Int, W: Int, H: Int, out: ShortArray) {
        val b = buf.duplicate().order(ByteOrder.LITTLE_ENDIAN)
        if (pixStride == 2 && rowStride == W * 2) { b.position(0); b.asShortBuffer().get(out, 0, W * H); return }
        if (pixStride == 2) { for (r in 0 until H) { b.position(r * rowStride); b.slice().order(ByteOrder.LITTLE_ENDIAN).asShortBuffer().get(out, r * W, W) }; return }
        for (r in 0 until H) for (c in 0 until W) out[r * W + c] = b.getShort(r * rowStride + c * pixStride)
    }

    /** 8 bit tek düzlemli görüntü (güven) için aynısı. */
    fun copyPlane8(buf: ByteBuffer, rowStride: Int, pixStride: Int, W: Int, H: Int, out: ByteArray) {
        val b = buf.duplicate()
        if (pixStride == 1) { for (r in 0 until H) { b.position(r * rowStride); b.get(out, r * W, W) }; return }
        for (r in 0 until H) for (c in 0 until W) out[r * W + c] = b.get(r * rowStride + c * pixStride)
    }

    /** Gri ton Laplace varyansı (keskinlik), Y düzleminden 2 piksel adımla. */
    fun sharpness(y: ByteBuffer, w: Int, h: Int, row: Int, pix: Int): Float {
        var s = 0.0; var s2 = 0.0; var n = 0
        fun L(r: Int, c: Int) = (y.get(r * row + c * pix).toInt() and 255).toDouble()
        var r = 2
        while (r < h - 2) {
            var c = 2
            while (c < w - 2) {
                val l = 4 * L(r, c) - L(r, c - 2) - L(r, c + 2) - L(r - 2, c) - L(r + 2, c)
                s += l; s2 += l * l; n++
                c += 4
            }
            r += 4
        }
        if (n == 0) return 0f
        val m = s / n
        return (s2 / n - m * m).toFloat()
    }

    /** Merkez penceresindeki geçerli derinliklerin ortancası (metre); yoksa NaN. */
    fun centerDepth(depthMm: ShortArray, conf: ByteArray, W: Int, H: Int, frac: Float = 0.1f, minConf: Int = 100): Float {
        val hw = max(1, (W * frac).toInt()); val hh = max(1, (H * frac).toInt())
        val vals = ArrayList<Int>()
        for (r in H / 2 - hh until H / 2 + hh) for (c in W / 2 - hw until W / 2 + hw) {
            val i = r * W + c
            val d = depthMm[i].toInt() and 0xffff
            if (d > 0 && (conf[i].toInt() and 255) >= minConf) vals.add(d)
        }
        if (vals.size < max(4, hw * hh)) return Float.NaN // pencerenin en az çeyreği dolu olmalı
        vals.sort()
        return vals[vals.size / 2] / 1000f
    }
}

/** Anahtar kare seçimi: yavaş hareket, yeni bakış açısı. */
class KeyframePolicy(
    val minMove: Float = 0.12f, val minAngleCos: Float = 0.985f /* 10° */,
    val minIntervalS: Double = 0.25, val maxKeys: Int = 500,
) {
    private val ps = ArrayList<FloatArray>()
    private val fs = ArrayList<FloatArray>()
    private var lastT = -1e9
    val count get() = ps.size

    /** pose: kamera→dünya (sütun öncelikli); ileri yön = −z sütunu. */
    fun isNovel(t: Double, pose: FloatArray): Boolean {
        if (ps.size >= maxKeys || t - lastT < minIntervalS) return false
        val p = floatArrayOf(pose[12], pose[13], pose[14])
        val f = floatArrayOf(-pose[8], -pose[9], -pose[10])
        for (k in ps.indices) {
            val q = ps[k]; val g = fs[k]
            val dist = sqrt((p[0] - q[0]) * (p[0] - q[0]) + (p[1] - q[1]) * (p[1] - q[1]) + (p[2] - q[2]) * (p[2] - q[2]))
            val cos = f[0] * g[0] + f[1] * g[1] + f[2] * g[2]
            if (dist <= minMove && cos >= minAngleCos) return false
        }
        return true
    }

    fun accept(t: Double, pose: FloatArray) {
        ps.add(floatArrayOf(pose[12], pose[13], pose[14])); fs.add(floatArrayOf(-pose[8], -pose[9], -pose[10])); lastT = t
    }
}

/**
 * Anahtar kare (fotoğraf) için keskinlik kapısı: kullanıcıdan durmasını beklemek yerine her yeni bakış açısında
 * kare sunulur; son karelerin ortanca keskinliğinin %70'ine ulaşan kabul edilir. Bulanık kareler gelmeye devam
 * ederse 0,8 sn sonra eşik %35'e iner (o bölge fotoğrafsız kalmasın).
 */
class SharpGate(private val window: Int = 31) {
    private val hist = ArrayDeque<Float>()
    private var since = -1.0
    fun offer(t: Double, sharp: Float): Boolean {
        if (since < 0) since = t
        val med = if (hist.isEmpty()) Float.NaN else hist.sorted()[hist.size / 2]
        hist.addLast(sharp); if (hist.size > window) hist.removeFirst()
        val ok = med.isNaN() || sharp >= med * (if (t - since > 0.8) 0.35f else 0.7f)
        if (ok) since = -1.0
        return ok
    }
    fun reset() { since = -1.0 }
}

/** İki poz arası açısal hız (rad/s) ve doğrusal hız (m/s). */
fun motion(a: FloatArray, b: FloatArray, dt: Double): Pair<Float, Float> {
    if (dt <= 0) return 0f to 0f
    // R_a^T R_b izi → açı
    var tr = 0f
    for (i in 0 until 3) for (k in 0 until 3) tr += a[i * 4 + k] * b[i * 4 + k]
    val ang = kotlin.math.acos(min(1f, max(-1f, (tr - 1f) / 2f)))
    val dx = b[12] - a[12]; val dy = b[13] - a[13]; val dz = b[14] - a[14]
    return (ang / dt).toFloat() to (sqrt(dx * dx + dy * dy + dz * dz) / dt).toFloat()
}

/** Kutulamasız (boxing) Long → Int açık adresli karma tablo: kare başına binlerce nokta eklerken çöp üretmez. */
class LongIntMap(capacity: Int) {
    private var cap = Integer.highestOneBit(max(16, capacity) * 2 - 1).coerceAtLeast(16)
    private var keys = LongArray(cap)
    private var vals = IntArray(cap)
    private var used = BooleanArray(cap)
    var size = 0; private set

    private fun slot(k: Long): Int {
        var h = (k xor (k ushr 29)) * -0x4b47d5b1b2d1f6dfL
        h = h xor (h ushr 32)
        return h.toInt() and (cap - 1)
    }
    /** Anahtarın değeri; yoksa -1. */
    fun get(k: Long): Int {
        var i = slot(k)
        while (used[i]) { if (keys[i] == k) return vals[i]; i = (i + 1) and (cap - 1) }
        return -1
    }
    fun put(k: Long, v: Int) {
        if ((size + 1) * 2 > cap) grow()
        var i = slot(k)
        while (used[i]) { if (keys[i] == k) { vals[i] = v; return }; i = (i + 1) and (cap - 1) }
        used[i] = true; keys[i] = k; vals[i] = v; size++
    }
    fun clear() { java.util.Arrays.fill(used, false); size = 0 }
    /** Anahtarı sil (doğrusal yoklamada geri kaydırmalı silme: mezar taşı bırakmaz). */
    fun remove(k: Long): Boolean {
        var i = slot(k)
        while (used[i] && keys[i] != k) i = (i + 1) and (cap - 1)
        if (!used[i]) return false
        used[i] = false; size--
        var j = (i + 1) and (cap - 1)
        while (used[j]) {
            val h = slot(keys[j])
            // j'deki girdi, boşalan i'ye taşınabilir mi? (i, h..j döngüsel aralığının dışındaysa)
            val between = if (i <= j) (h in (i + 1)..j) else (h > i || h <= j)
            if (!between) { keys[i] = keys[j]; vals[i] = vals[j]; used[i] = true; used[j] = false; i = j }
            j = (j + 1) and (cap - 1)
        }
        return true
    }
    private fun grow() {
        val ok = keys; val ov = vals; val ou = used
        cap *= 2; keys = LongArray(cap); vals = IntArray(cap); used = BooleanArray(cap); size = 0
        for (i in ok.indices) if (ou[i]) put(ok[i], ov[i])
    }
}

/**
 * Nesne modu: nesnenin çevresinde hangi açılardan fotoğraf çekildiği. Nesne merkezi ilk sağlam
 * merkez derinliğinden (ekranın ortasındaki nokta) alınır; çevre 24 yön × 3 yükseklik (0–30°, 30–60°, 60–90°).
 */
class OrbitCoverage(val azBins: Int = 24) {
    var center: FloatArray? = null; private set
    private val hit = Array(3) { BooleanArray(azBins) }
    fun setCenterFrom(pose: FloatArray, depth: Float) {
        if (center != null || depth.isNaN() || depth < 0.1f || depth > 2.5f) return
        center = floatArrayOf(pose[12] - pose[8] * depth, pose[13] - pose[9] * depth, pose[14] - pose[10] * depth)
    }
    /** Kamera konumunu kaydet; dönüş: (yön kutusu, yükseklik halkası) ya da null. */
    fun add(pose: FloatArray): IntArray? {
        val c = center ?: return null
        val dx = pose[12] - c[0]; val dy = pose[13] - c[1]; val dz = pose[14] - c[2]
        val h = sqrt(dx * dx + dz * dz); if (h + abs(dy) < 1e-3f) return null
        val el = Math.toDegrees(kotlin.math.atan2(dy.toDouble(), h.toDouble()))
        if (el < -10) return null
        val ring = min(2, max(0, (el / 30).toInt()))
        var az = kotlin.math.atan2(dx.toDouble(), dz.toDouble()); if (az < 0) az += 2 * Math.PI
        val b = min(azBins - 1, (az / (2 * Math.PI) * azBins).toInt())
        hit[ring][b] = true
        return intArrayOf(b, ring)
    }
    fun ringFraction(ring: Int) = hit[ring].count { it }.toFloat() / azBins
    /** Toplam kapsama: alt iki halka asıl, üst halka yarım ağırlık. */
    fun total() = (ringFraction(0) + ringFraction(1) + 0.5f * ringFraction(2)) / 2.5f
    fun distance(pose: FloatArray): Float { val c = center ?: return Float.NaN; return sqrt((pose[12] - c[0]).let { it * it } + (pose[13] - c[1]).let { it * it } + (pose[14] - c[2]).let { it * it }) }
}
