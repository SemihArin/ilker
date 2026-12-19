package com.roomscan3d

import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.sqrt

/**
 * Ekranda gösterilen, ÇOK AÇIDAN DOĞRULANAN nokta haritası (5 cm hücre başına bir nokta).
 *
 * Tek karelik ham derinlik noktaları (nesne kenarlarındaki "uçan pikseller", ARCore'un doldurduğu tahmini derinlik,
 * telefon hızlı dönerken yanlış konuma düşen ölçümler) havada asılı kalıyordu. Burada her nokta bir aday olarak
 * başlar ve her yeni karede o karenin derinliğiyle sınanır (görünürlük denetimi, "space carving"):
 *  - Aynı yüzey, ilk görüldüğü yerden en az [moveForHit] uzaktaki bir konumdan yeniden ölçülürse → doğrulama (+1).
 *    Kenar pikselleri bakış açısı değişince yer değiştirdiği için bu doğrulamayı alamaz.
 *  - Kamera noktanın İÇİNDEN geçip arkasını ölçüyorsa (3×3 komşulukta bile her şey daha uzaktaysa) → çelişki (+1).
 *    Çelişkisi doğrulamasının yarısına ulaşan nokta gizlenir, iki çelişkiden sonra silinir.
 *  - Gösterilen konum, o hücreye düşen tüm ölçümlerin (güven ağırlıklı) ortalamasıdır: farklı açılardan gelen
 *    ölçümler birbirini düzeltir.
 * Yalnızca en az iki farklı konumdan doğrulanmış ve çelişmeyen noktalar çizilir.
 */
class PointMap(val capacity: Int = 250000, private val cell: Float = 0.05f) {
    /** Çizim verisi: x, y, z, kalite (0–1; < 0 → gizli). */
    val xyzc = FloatArray(capacity * 4)
    private val sum = FloatArray(capacity * 4)      // ağırlıklı konum toplamı + ağırlık
    private val hits = IntArray(capacity)
    private val miss = IntArray(capacity)
    private val born = IntArray(capacity)
    private val lastCam = FloatArray(capacity * 3)  // son doğrulamanın kamera konumu
    private val lastPix = FloatArray(capacity * 2)  // … ve noktanın o karedeki piksel konumu (-1: bilinmiyor)
    private val keyOf = LongArray(capacity)
    private val map = LongIntMap(capacity)
    var count = 0; private set
    var visible = 0; private set
    var removed = 0L; private set
    private var frame = 0
    private var cursor = 0
    var dirtyLo = Int.MAX_VALUE; private set
    var dirtyHi = -1; private set
    fun clean() { dirtyLo = Int.MAX_VALUE; dirtyHi = -1 }
    private fun mark(i: Int) { if (i < dirtyLo) dirtyLo = i; if (i + 1 > dirtyHi) dirtyHi = i + 1 }

    var moveForHit = 0.05f          // farklı bakış noktası sayılması için kameranın yer değiştirmesi (m)
    var minConf = 50                // 50 = yoğun derinlikle doldurulan piksel (beyaz duvar); asılı kalma çok açılı doğrulamayla engellenir
    var verifyBudget = 60000        // kare başına sınanan en çok nokta (tamamı birkaç karede bir taranır)
    var candidateLife = 150         // bu kadar karede doğrulanamayan aday silinir

    private fun key(x: Float, y: Float, z: Float): Long {
        val ix = kotlin.math.floor(x / cell).toLong() + 1_000_000; val iy = kotlin.math.floor(y / cell).toLong() + 1_000_000; val iz = kotlin.math.floor(z / cell).toLong() + 1_000_000
        return (ix shl 42) or (iy shl 21) or iz
    }

    private fun quality(i: Int): Float {
        val h = hits[i]; val m = miss[i]
        if (h < 2 || m * 2 >= h) return -1f
        return min(1f, (h - 1) / 4f) // 2 görüş: turuncu … 5+ görüş: yeşil
    }
    private fun refresh(i: Int) {
        val q = quality(i); val was = xyzc[i * 4 + 3] >= 0
        if ((q >= 0) != was) visible += if (q >= 0) 1 else -1
        xyzc[i * 4 + 3] = q; mark(i)
    }

    private fun removeAt(i: Int) {
        if (xyzc[i * 4 + 3] >= 0) visible--
        map.remove(keyOf[i]); removed++
        val last = count - 1
        if (i != last) {
            System.arraycopy(xyzc, last * 4, xyzc, i * 4, 4); System.arraycopy(sum, last * 4, sum, i * 4, 4)
            System.arraycopy(lastCam, last * 3, lastCam, i * 3, 3); System.arraycopy(lastPix, last * 2, lastPix, i * 2, 2)
            hits[i] = hits[last]; miss[i] = miss[last]; born[i] = born[last]; keyOf[i] = keyOf[last]
            map.put(keyOf[i], i); mark(i)
        }
        count--; mark(count)
        xyzc[count * 4 + 3] = -1f
    }

    /**
     * Bir derinlik karesini işle. depth: mm (0 = yok), conf: 0–255 (50 = ARCore yoğun derinliğinden doldurulmuş
     * tahmin; çok açılı doğrulamadan geçerse noktaya dönüşür). pose: kamera→dünya, sütun öncelikli. fx..cy: derinlik pikseli.
     */
    fun observe(depth: ShortArray, conf: ByteArray, W: Int, H: Int, fx: Float, fy: Float, cx: Float, cy: Float, pose: FloatArray, step: Int = 3) {
        frame++
        val tx = pose[12]; val ty = pose[13]; val tz = pose[14]
        fun depthAt(r: Int, c: Int): Float {
            val i = r * W + c; val q = conf[i].toInt() and 255
            if (q < minConf) return 0f
            return (depth[i].toInt() and 0xffff) / 1000f
        }
        // 1) Görünürlük denetimi: var olan noktalar bu karenin derinliğiyle sınanır
        val n0 = count
        var budget = min(verifyBudget, n0)
        if (cursor >= n0) cursor = 0
        while (budget-- > 0 && count > 0) {
            if (cursor >= count) cursor = 0
            val i = cursor
            val px = xyzc[i * 4] - tx; val py = xyzc[i * 4 + 1] - ty; val pz = xyzc[i * 4 + 2] - tz
            val xc = pose[0] * px + pose[1] * py + pose[2] * pz
            val yc = pose[4] * px + pose[5] * py + pose[6] * pz
            val zc = pose[8] * px + pose[9] * py + pose[10] * pz
            val d = -zc
            var drop = false
            if (d > 0.25f && d < 5f) {
                val c = ((xc / d) * fx + cx - 0.5f).toInt(); val r = ((-yc / d) * fy + cy - 0.5f).toInt()
                if (c in 1 until W - 1 && r in 1 until H - 1) {
                    val tol = 0.05f + 0.02f * d
                    val D = depthAt(r, c)
                    if (D > 0f && abs(D - d) <= tol) {
                        // yeniden görüldü: yalnızca yeni bir bakış noktasından sayılır
                        // (kamera ≥ 5 cm yer değiştirdi ya da yerinde dönerken nokta görüntünün çeyreği kadar kaydı)
                        val mx = tx - lastCam[i * 3]; val my = ty - lastCam[i * 3 + 1]; val mz = tz - lastCam[i * 3 + 2]
                        val lu = lastPix[i * 2]; val lv = lastPix[i * 2 + 1]
                        val shifted = lu >= 0 && abs(c - lu) + abs(r - lv) >= 0.25f * W
                        if (sqrt(mx * mx + my * my + mz * mz) >= moveForHit || shifted) {
                            hits[i]++; lastCam[i * 3] = tx; lastCam[i * 3 + 1] = ty; lastCam[i * 3 + 2] = tz
                            lastPix[i * 2] = c.toFloat(); lastPix[i * 2 + 1] = r.toFloat(); refresh(i)
                        }
                    } else if (D > d + tol) {
                        // arkası ölçülüyor: komşulukta da öyleyse nokta boşlukta asılı demektir
                        var through = true; var valid = 0
                        for (dr in -1..1) for (dc in -1..1) { val e = depthAt(r + dr, c + dc); if (e > 0f) { valid++; if (e <= d + tol) through = false } }
                        if (through && valid >= 5) {
                            miss[i]++
                            if (miss[i] >= 2 && miss[i] * 2 >= hits[i]) drop = true else refresh(i)
                        }
                    }
                }
            }
            if (!drop && hits[i] < 2 && frame - born[i] > candidateLife) drop = true // hiç doğrulanamayan aday
            if (drop) removeAt(i) else cursor++
        }
        // 2) Yeni ölçümler: güvenilir, kenarda olmayan ham pikseller
        var r = 1
        while (r < H - 1) {
            var c = 1
            while (c < W - 1) {
                val d = depthAt(r, c)
                if (d > 0.25f && d < 5f) {
                    // uçan piksel: komşularla derinlik farkı büyükse ön/arka plan karışımıdır
                    val lim = 0.04f + 0.03f * d * d
                    val a = depthAt(r, c - 1); val b = depthAt(r, c + 1); val u = depthAt(r - 1, c); val v = depthAt(r + 1, c)
                    val edge = (a > 0 && abs(a - d) > lim) || (b > 0 && abs(b - d) > lim) || (u > 0 && abs(u - d) > lim) || (v > 0 && abs(v - d) > lim)
                    if (!edge) {
                        val xc = (c + 0.5f - cx) / fx * d; val yc = -(r + 0.5f - cy) / fy * d; val zc = -d
                        val x = pose[0] * xc + pose[4] * yc + pose[8] * zc + tx
                        val y = pose[1] * xc + pose[5] * yc + pose[9] * zc + ty
                        val z = pose[2] * xc + pose[6] * yc + pose[10] * zc + tz
                        val w = (conf[r * W + c].toInt() and 255) / 255f / max(0.25f, d * d) // yakın ve güvenli ölçüm ağır
                        val k = key(x, y, z); val i = map.get(k)
                        if (i >= 0) {
                            sum[i * 4] += x * w; sum[i * 4 + 1] += y * w; sum[i * 4 + 2] += z * w; sum[i * 4 + 3] += w
                            val sw = sum[i * 4 + 3]
                            xyzc[i * 4] = sum[i * 4] / sw; xyzc[i * 4 + 1] = sum[i * 4 + 1] / sw; xyzc[i * 4 + 2] = sum[i * 4 + 2] / sw
                            if (xyzc[i * 4 + 3] >= 0) mark(i)
                        } else if (count < capacity) {
                            val j = count++
                            map.put(k, j); keyOf[j] = k
                            xyzc[j * 4] = x; xyzc[j * 4 + 1] = y; xyzc[j * 4 + 2] = z; xyzc[j * 4 + 3] = -1f
                            sum[j * 4] = x * w; sum[j * 4 + 1] = y * w; sum[j * 4 + 2] = z * w; sum[j * 4 + 3] = w
                            hits[j] = 1; miss[j] = 0; born[j] = frame
                            lastCam[j * 3] = tx; lastCam[j * 3 + 1] = ty; lastCam[j * 3 + 2] = tz
                            lastPix[j * 2] = c.toFloat(); lastPix[j * 2 + 1] = r.toFloat()
                            mark(j)
                        }
                    }
                }
                c += step
            }
            r += step
        }
    }

    fun clear() { count = 0; visible = 0; cursor = 0; map.clear(); clean() }
}
