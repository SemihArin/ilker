package com.roomscan3d

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test
import java.nio.ByteBuffer
import java.nio.ByteOrder
import kotlin.random.Random

class CoreTest {
    @Test fun focusModelRecoversCalibration() {
        // Gerçek: 1/d = 0.8·D + 0.05 (kalibresiz ölçek), gürültü ve %10 aykırı değer
        val m = FocusModel(); val rnd = Random(3)
        repeat(200) {
            val d = 0.5f + rnd.nextFloat() * 3.5f
            var D = (1f / d - 0.05f) / 0.8f
            D *= 1f + (rnd.nextFloat() - 0.5f) * 0.04f
            val meas = if (rnd.nextFloat() < 0.1f) d * 2f else d
            m.add(D, meas)
        }
        assertTrue(m.fit())
        assertEquals(0.8f, m.a, 0.05f); assertEquals(0.05f, m.b, 0.03f)
        assertEquals(2.0f, m.distance((1f / 2f - 0.05f) / 0.8f), 0.08f)
        assertTrue("medyan hata ${m.medRelErr}", m.medRelErr < 0.05f)
    }

    @Test fun focusModelRefusesNoSpread() {
        val m = FocusModel()
        repeat(50) { m.add(0.5f, 2f) }
        assertFalse(m.fit())
    }

    @Test fun recordLayout() {
        val W = 4; val H = 3
        val f = RecordFormat.Frame(12.5, FloatArray(16) { it.toFloat() }, W, H, 100f, 101f, 2f, 1.5f, 2, 1,
            0.7f, 0, 4, 1.25f, ShortArray(W * H) { (it * 100).toShort() }, ByteArray(W * H) { 200.toByte() }, ByteArray(6) { it.toByte() })
        val bytes = RecordFormat.encode(f)
        // ikinci kare yoğun derinlik düzlemiyle (bayrak bit0)
        val f2 = RecordFormat.Frame(12.5, FloatArray(16) { it.toFloat() }, W, H, 100f, 101f, 2f, 1.5f, 2, 1,
            0.7f, 0, 4, 1.25f, ShortArray(W * H) { (it * 100).toShort() }, ByteArray(W * H) { 200.toByte() }, ByteArray(6) { it.toByte() },
            ShortArray(W * H) { (2000 + it).toShort() })
        val bytes2 = RecordFormat.encode(f2)
        assertEquals(RecordFormat.size(f) + W * H * 2, bytes2.size)
        assertEquals(1, ByteBuffer.wrap(bytes2).order(ByteOrder.LITTLE_ENDIAN).getInt(128))
        // Web tarafının ayrıştırıcısı (scan-core.js nativeFrames) aynı dosyayla sınanır: test/native.test.js
        java.io.File("build").mkdirs(); java.io.File("build/rs3f-sample.bin").writeBytes(bytes + bytes2)
        val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(RecordFormat.size(f), b.capacity())
        assertEquals(RecordFormat.MAGIC, b.getInt(0)); assertEquals(RecordFormat.HEADER, b.getInt(4)); assertEquals(0, b.getInt(128)); assertEquals(12.5, b.getDouble(8), 0.0)
        assertEquals(15f, b.getFloat(16 + 15 * 4), 0f)
        assertEquals(W, b.getInt(80)); assertEquals(H, b.getInt(84)); assertEquals(101f, b.getFloat(92), 0f)
        assertEquals(2, b.getInt(104)); assertEquals(1, b.getInt(108)); assertEquals(0.7f, b.getFloat(112), 0f)
        assertEquals(4, b.getInt(120)); assertEquals(1.25f, b.getFloat(124), 0f)
        val h = RecordFormat.HEADER
        assertEquals(1100.toShort(), b.getShort(h + 11 * 2))
        assertEquals(200.toByte(), b.get(h + W * H * 2))
        assertEquals(5.toByte(), b.get(h + W * H * 3 + 5))
    }

    @Test fun nv21FromStridedPlanes() {
        val w = 4; val h = 2; val yRow = 6; val uvRow = 8; val uvPix = 2
        val y = ByteBuffer.allocate(yRow * h); for (r in 0 until h) for (c in 0 until w) y.put(r * yRow + c, (10 + r * w + c).toByte())
        val u = ByteBuffer.allocate(uvRow); val v = ByteBuffer.allocate(uvRow)
        for (c in 0 until w / 2) { u.put(c * uvPix, (50 + c).toByte()); v.put(c * uvPix, (90 + c).toByte()) }
        val out = ImageOps.toNV21(w, h, y, yRow, 1, u, v, uvRow, uvPix)
        assertEquals(listOf<Byte>(10, 11, 12, 13, 14, 15, 16, 17, 90, 50, 91, 51), out.toList())
    }

    @Test fun centerDepthIgnoresLowConfidence() {
        val W = 40; val H = 30
        val d = ShortArray(W * H) { 2000 }; val c = ByteArray(W * H) { 255.toByte() }
        for (i in 0 until W * H step 3) { d[i] = 500; c[i] = 10 }
        assertEquals(2.0f, ImageOps.centerDepth(d, c, W, H), 1e-3f)
    }

    @Test fun keyframePolicy() {
        val p = KeyframePolicy()
        val I = floatArrayOf(1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f)
        assertTrue(p.isNovel(0.0, I)); p.accept(0.0, I)
        assertFalse(p.isNovel(1.0, I))                       // aynı yer, aynı yön
        assertFalse(p.isNovel(0.1, I.copyOf().also { it[12] = 1f })) // çok kısa aralık
        assertTrue(p.isNovel(1.0, I.copyOf().also { it[12] = 0.3f }))
        val yaw = Math.toRadians(20.0); val R = I.copyOf().also { it[0] = Math.cos(yaw).toFloat(); it[2] = -Math.sin(yaw).toFloat(); it[8] = Math.sin(yaw).toFloat(); it[10] = Math.cos(yaw).toFloat() }
        assertTrue(p.isNovel(1.0, R))
        val (om, _) = motion(I, R, 0.5); assertEquals(yaw.toFloat() * 2, om, 1e-3f)
    }

    @Test fun nv21InterleavedFastPathMatchesGeneric() {
        // gerçek cihazlardaki gibi: U ve V düzlemleri aynı belleği bir bayt kaydırarak paylaşır (V,U,V,U…)
        val w = 8; val h = 4; val yRow = 10; val uvRow = 10
        val y = ByteBuffer.allocate(yRow * h); for (i in 0 until yRow * h) y.put(i, (i * 7).toByte())
        val raw = ByteArray(uvRow * h / 2 + 1) { (it * 13 + 5).toByte() }
        val v = ByteBuffer.wrap(raw, 0, raw.size - 1).slice(); val u = ByteBuffer.wrap(raw, 1, raw.size - 1).slice()
        val out = ImageOps.toNV21(w, h, y, yRow, 1, u, v, uvRow, 2)
        val exp = ArrayList<Byte>()
        for (r in 0 until h) for (c in 0 until w) exp.add(y.get(r * yRow + c))
        for (r in 0 until h / 2) for (c in 0 until w / 2) { val i = r * uvRow + c * 2; exp.add(v.get(i)); exp.add(u.get(i)) }
        assertEquals(exp, out.toList())
    }

    @Test fun planeCopiesHandlePaddingAndPacking() {
        val W = 5; val H = 3
        for (row in listOf(W * 2, W * 2 + 6)) {
            val b = ByteBuffer.allocate(row * H).order(ByteOrder.LITTLE_ENDIAN)
            for (r in 0 until H) for (c in 0 until W) b.putShort(r * row + c * 2, (r * 100 + c + 1000).toShort())
            val out = ShortArray(W * H); ImageOps.copyPlane16(b, row, 2, W, H, out)
            for (r in 0 until H) for (c in 0 until W) assertEquals((r * 100 + c + 1000).toShort(), out[r * W + c])
        }
        val b8 = ByteBuffer.allocate(8 * H); for (i in 0 until 8 * H) b8.put(i, i.toByte())
        val o8 = ByteArray(W * H); ImageOps.copyPlane8(b8, 8, 1, W, H, o8)
        for (r in 0 until H) for (c in 0 until W) assertEquals((r * 8 + c).toByte(), o8[r * W + c])
    }

    @Test fun longIntMapMatchesHashMap() {
        val m = LongIntMap(4); val ref = HashMap<Long, Int>(); val rnd = Random(3)
        repeat(20000) {
            val k = rnd.nextLong(-5000, 5000) * 1_000_003L
            if (rnd.nextBoolean()) { val v = rnd.nextInt(1_000_000); m.put(k, v); ref[k] = v }
            else assertEquals(ref[k] ?: -1, m.get(k))
        }
        assertEquals(ref.size, m.size)
        m.clear(); assertEquals(0, m.size); assertEquals(-1, m.get(ref.keys.first()))
    }

    @Test fun longIntMapRemoveKeepsOthersReachable() {
        val m = LongIntMap(8); val ref = HashMap<Long, Int>(); val rnd = Random(9)
        repeat(30000) {
            val k = rnd.nextLong(0, 3000)
            when (rnd.nextInt(3)) {
                0 -> { m.put(k, it); ref[k] = it }
                1 -> assertEquals(ref.remove(k) != null, m.remove(k))
                else -> assertEquals(ref[k] ?: -1, m.get(k))
            }
        }
        assertEquals(ref.size, m.size)
        for ((k, v) in ref) assertEquals(v, m.get(k))
    }

    /** Duvar iki farklı konumdan görülünce doğrulanır; tek karede görünen "havada asılı" leke silinir. */
    @Test fun pointMapConfirmsWallAndCarvesFloatingBlob() {
        val W = 40; val H = 30; val f = 30f; val cx = 20f; val cy = 15f
        fun frame(blob: Boolean): Pair<ShortArray, ByteArray> {
            val d = ShortArray(W * H) { 2000 }; val c = ByteArray(W * H) { 255.toByte() }
            if (blob) for (r in 12..16) for (cc in 18..22) d[r * W + cc] = 1000
            return d to c
        }
        fun pose(x: Float) = floatArrayOf(1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f, 0f, x, 0f, 0f, 1f)
        val pm = PointMap(capacity = 20000)
        val (d1, c1) = frame(true); pm.observe(d1, c1, W, H, f, f, cx, cy, pose(0f), step = 1)
        assertEquals("tek görüşte hiçbir nokta gösterilmez", 0, pm.visible)
        val blobCount = pm.count
        val (d2, c2) = frame(false)
        pm.observe(d2, c2, W, H, f, f, cx, cy, pose(0.10f), step = 1)
        assertTrue("duvar ikinci konumdan doğrulanır", pm.visible > 0)
        pm.observe(d2, c2, W, H, f, f, cx, cy, pose(0.20f), step = 1)
        assertTrue("leke silinir", pm.removed > 0)
        // gösterilen her nokta duvarda (z ≈ −2) olmalı, lekede (z ≈ −1) değil
        for (i in 0 until pm.count) if (pm.xyzc[i * 4 + 3] >= 0) assertTrue(kotlin.math.abs(pm.xyzc[i * 4 + 2] + 2f) < 0.06f)
        for (i in 0 until pm.count) assertTrue("lekeden aday kalmamalı", kotlin.math.abs(pm.xyzc[i * 4 + 2] + 1f) > 0.2f)
        assertTrue(blobCount > 0)
    }

    /** Aynı yerden tekrar tekrar bakmak doğrulama sayılmaz (kenar pikselleri de böyle doğrulanamaz). */
    @Test fun pointMapNeedsNewViewpoint() {
        val W = 40; val H = 30
        val d = ShortArray(W * H) { 2000 }; val c = ByteArray(W * H) { 255.toByte() }
        val p = floatArrayOf(1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f, 0f, 0f, 0f, 0f, 1f)
        val pm = PointMap(capacity = 20000)
        repeat(10) { pm.observe(d, c, W, H, 30f, 30f, 20f, 15f, p, step = 2) }
        assertEquals(0, pm.visible)
    }

    @Test fun sharpGateRejectsBlurButNeverStarves() {
        val g = SharpGate()
        assertTrue(g.offer(0.0, 100f))                // ilk kare: ölçü yok, kabul
        assertTrue(g.offer(0.3, 95f))                 // ortancaya yakın: kabul
        assertFalse(g.offer(0.6, 40f))                // bulanık: ret
        assertFalse(g.offer(0.9, 45f))                // hâlâ 0,8 sn dolmadı
        assertTrue(g.offer(1.5, 45f))                 // 0,8 sn sonra eşik düşer: bölge fotoğrafsız kalmaz
    }

    /**
     * Sentetik oda (4 × 3 × 2,5 m kutu), elde gezdirilen telefon: derinliğin %3'ü "uçan" hatalı ölçüm
     * (gerçek mesafenin %30–90'ı), ±1 cm gürültü. Eski yöntem (her ölçüm kalıcı) ile doğrulanan harita karşılaştırılır.
     */
    @Test fun pointMapRemovesFloatingPointsInRoom() {
        val W = 160; val H = 120; val f = 120f; val cx = 80f; val cy = 60f
        val rnd = Random(5)
        val lo = floatArrayOf(-2f, 0f, -1.5f); val hi = floatArrayOf(2f, 2.5f, 1.5f)
        fun wallDist(x: Float, y: Float, z: Float) = minOf(minOf(x - lo[0], hi[0] - x), minOf(y - lo[1], hi[1] - y), minOf(z - lo[2], hi[2] - z))
        val pm = PointMap(capacity = 250000)
        val naive = HashMap<Long, FloatArray>()
        for (k in 0 until 120) {
            val yaw = k * 0.05f; val px = 0.6f * kotlin.math.sin(k * 0.07f); val pz = 0.4f * kotlin.math.cos(k * 0.05f); val py = 1.4f
            val cs = kotlin.math.cos(yaw); val sn = kotlin.math.sin(yaw)
            // kamera→dünya: Y ekseni etrafında dönüş (sütun öncelikli), kamera −z'ye bakar
            val pose = floatArrayOf(cs, 0f, -sn, 0f, 0f, 1f, 0f, 0f, sn, 0f, cs, 0f, px, py, pz, 1f)
            val depth = ShortArray(W * H); val conf = ByteArray(W * H) { 255.toByte() }
            for (r in 0 until H) for (c in 0 until W) {
                val dx = (c + 0.5f - cx) / f; val dy = -(r + 0.5f - cy) / f; val dz = -1f
                val wx = cs * dx + sn * dz; val wy = dy; val wz = -sn * dx + cs * dz
                var t = Float.MAX_VALUE
                for ((o, d, l, h) in listOf(arrayOf(px, wx, lo[0], hi[0]), arrayOf(py, wy, lo[1], hi[1]), arrayOf(pz, wz, lo[2], hi[2]))) {
                    if (d > 1e-6f) t = minOf(t, (h - o) / d) else if (d < -1e-6f) t = minOf(t, (l - o) / d)
                }
                var dd = t * 1f + (rnd.nextFloat() - 0.5f) * 0.02f // derinlik = −z_kamera = t (ışın z bileşeni −1)
                if (rnd.nextFloat() < 0.03f) dd *= 0.3f + 0.6f * rnd.nextFloat() // uçan / hatalı ölçüm
                if (dd in 0.25f..5f) depth[r * W + c] = (dd * 1000).toInt().toShort()
            }
            pm.observe(depth, conf, W, H, f, f, cx, cy, pose)
            for (r in 0 until H step 3) for (c in 0 until W step 3) {
                val d = (depth[r * W + c].toInt() and 0xffff) / 1000f; if (d <= 0f) continue
                val xc = (c + 0.5f - cx) / f * d; val yc = -(r + 0.5f - cy) / f * d; val zc = -d
                val x = cs * xc + sn * zc + px; val y = yc + py; val z = -sn * xc + cs * zc + pz
                naive[((x / 0.05f).toInt().toLong() shl 40) or ((y / 0.05f).toInt().toLong() shl 20) or (z / 0.05f).toInt().toLong()] = floatArrayOf(x, y, z)
            }
        }
        val naiveFloat = naive.values.count { wallDist(it[0], it[1], it[2]) > 0.10f }
        var vis = 0; var floating = 0
        for (i in 0 until pm.count) if (pm.xyzc[i * 4 + 3] >= 0) { vis++; if (wallDist(pm.xyzc[i * 4], pm.xyzc[i * 4 + 1], pm.xyzc[i * 4 + 2]) > 0.10f) floating++ }
        println("Eski yöntem: ${naive.size} nokta, havada ${naiveFloat} (%${"%.1f".format(100.0 * naiveFloat / naive.size)}); doğrulanan harita: $vis nokta, havada $floating (%${"%.2f".format(100.0 * floating / maxOf(1, vis))}), silinen ${pm.removed}")
        assertTrue("eski yöntemde havada çok nokta olmalı (deneyin anlamı)", naiveFloat > naive.size / 20)
        assertTrue("doğrulanan haritada havada nokta %1'in altında", floating * 100 < vis)
        assertTrue("duvarların çoğu gösterilmeli", vis > naive.size - naiveFloat - (naive.size / 3))
    }

    @Test fun depthFillRejectsEdgeRamps() {
        // 160×120, fx=fy=130. Sol yarı 1,5 m'de düz duvar, sağ yarı 3 m; yoğun derinlik arada 6 piksellik yumuşak rampa çiziyor.
        // Alt bant: 60° eğik zemin benzeri gerçek eğik yüzey (kabul edilmeli). Ham derinlik hiç yok (beyaz duvar).
        val W = 160; val H = 120; val f = 130f
        val dense = ShortArray(W * H); val depth = ShortArray(W * H); val conf = ByteArray(W * H)
        for (r in 0 until H) for (c in 0 until W) {
            val d = if (r >= 80) 2000.0 + (c - 80) * 2000.0 * Math.tan(Math.toRadians(60.0)) / f / 4.0
                    else if (c < 77) 1500.0 else if (c > 83) 3000.0 else 1500.0 + (c - 77) * 1500.0 / 6.0
            dense[r * W + c] = d.toInt().toShort()
        }
        val ramps = DepthFill.fill(depth, conf, dense, W, H, f, f)
        var rampFilled = 0; var flatFilled = 0; var slopeFilled = 0
        for (r in 3 until 77) { for (c in 78..82) if (depth[r * W + c].toInt() != 0) rampFilled++; for (c in 10..60) if (depth[r * W + c].toInt() != 0) flatFilled++ }
        for (r in 83 until 117) for (c in 10..150) if (depth[r * W + c].toInt() != 0) slopeFilled++
        assertEquals(0, rampFilled)
        assertEquals(74 * 51, flatFilled)
        assertTrue("60° eğik yüzey korunmalı: $slopeFilled", slopeFilled > 34 * 141 * 0.95)
        assertTrue(ramps > 0)
        assertEquals(50, conf[20 * W + 20].toInt())
        // Güvenli ham piksel korunur
        depth.fill(0); conf.fill(0); depth[5] = 1234; conf[5] = 200.toByte()
        DepthFill.fill(depth, conf, dense, W, H, f, f)
        assertEquals(1234, depth[5].toInt())
    }

    @Test fun orbitCoverageCountsDirectionsAroundObject() {
        val oc = OrbitCoverage()
        // kamera (0,0.1,0.5) → −z'ye bakıyor, merkez derinliği 0.5 m → nesne merkezi (0,0.1,0)
        val pose = FloatArray(16).also { it[0] = 1f; it[5] = 1f; it[10] = 1f; it[15] = 1f; it[13] = 0.1f; it[14] = 0.5f }
        oc.setCenterFrom(pose, 0.5f)
        val c = oc.center!!
        assertEquals(0f, c[2], 1e-5f); assertEquals(0.1f, c[1], 1e-5f)
        // yatay bir tam tur (24 yön) → alt halka %100
        for (k in 0 until 48) {
            val a = 2 * Math.PI * k / 48
            val p = FloatArray(16); p[12] = (0.5 * Math.sin(a)).toFloat(); p[13] = 0.15f; p[14] = (0.5 * Math.cos(a)).toFloat()
            oc.add(p)
        }
        assertEquals(1f, oc.ringFraction(0), 1e-6f)
        assertEquals(0f, oc.ringFraction(1), 1e-6f)
        assertEquals(1f / 2.5f, oc.total(), 1e-6f)
        // merkez bir kez kurulur
        oc.setCenterFrom(pose, 1.0f); assertEquals(0f, oc.center!![2], 1e-5f)
    }
}
