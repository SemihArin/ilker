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
        // Web tarafının ayrıştırıcısı (scan-core.js nativeFrames) aynı dosyayla sınanır: test/native.test.js
        java.io.File("build").mkdirs(); java.io.File("build/rs3f-sample.bin").writeBytes(bytes + bytes)
        val b = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
        assertEquals(RecordFormat.size(f), b.capacity())
        assertEquals(RecordFormat.MAGIC, b.getInt(0)); assertEquals(128, b.getInt(4)); assertEquals(12.5, b.getDouble(8), 0.0)
        assertEquals(15f, b.getFloat(16 + 15 * 4), 0f)
        assertEquals(W, b.getInt(80)); assertEquals(H, b.getInt(84)); assertEquals(101f, b.getFloat(92), 0f)
        assertEquals(2, b.getInt(104)); assertEquals(1, b.getInt(108)); assertEquals(0.7f, b.getFloat(112), 0f)
        assertEquals(4, b.getInt(120)); assertEquals(1.25f, b.getFloat(124), 0f)
        assertEquals(1100.toShort(), b.getShort(128 + 11 * 2))
        assertEquals(200.toByte(), b.get(128 + W * H * 2))
        assertEquals(5.toByte(), b.get(128 + W * H * 3 + 5))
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
}
