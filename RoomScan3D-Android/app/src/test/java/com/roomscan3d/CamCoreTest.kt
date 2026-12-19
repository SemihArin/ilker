package com.roomscan3d

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class CamCoreTest {
    @Test fun gravityPortraitUpright() {
        // telefon dik, ekran kullanıcıya: yerçekimi sensörü cihazın +Y'sini (yukarı) gösterir
        val up = CamMath.upInCamera(floatArrayOf(0f, 9.81f, 0f), 90)
        // sensör 90°: görüntünün sağı cihazın −Y'si → yukarı yön görüntüde SOLA düşer (görüntü yatay kaydedilir)
        assertEquals(-1f, up[0], 1e-4f); assertEquals(0f, up[1], 1e-4f); assertEquals(0f, up[2], 1e-4f)
    }
    @Test fun gravityLandscapeAndFlat() {
        // cihaz yatay (sol kenar aşağı → cihazın +X'i yukarı): sensör 90° görüntüde yukarı = +Y
        val a = CamMath.upInCamera(floatArrayOf(9.81f, 0f, 0f), 90)
        assertEquals(0f, a[0], 1e-4f); assertEquals(1f, a[1], 1e-4f)
        // telefon masada sırtüstü (arka kamera aşağı bakar): yukarı = kameranın +Z'si (arkaya)
        val b = CamMath.upInCamera(floatArrayOf(0f, 0f, 9.81f), 270)
        assertEquals(1f, b[2], 1e-4f)
        val c = CamMath.upInCamera(floatArrayOf(0f, 9.81f, 0f), 270)
        assertEquals(1f, c[0], 1e-4f)
    }
    @Test fun intrinsicsCropScale() {
        // 4000×3000 dizi, 4:3 çıktı 1440×1080: kırpma yok, ölçek 0.36
        val k = CamMath.mapIntrinsics(3000f, 3000f, 2000f, 1500f, 4000, 3000, 1440, 1080)
        assertEquals(1080f, k[0], 1e-2f); assertEquals(720f, k[2], 1e-2f); assertEquals(540f, k[3], 1e-2f)
        // 16:9 çıktı: üst/alt kırpılır, merkez korunur
        val q = CamMath.mapIntrinsics(3000f, 3000f, 2000f, 1500f, 4000, 3000, 1920, 1080)
        assertEquals(1440f, q[0], 1e-2f); assertEquals(960f, q[2], 1e-2f); assertEquals(540f, q[3], 1e-2f)
    }
    @Test fun flowKeyframes() {
        val p = FlowKeyPolicy()
        val n = 100; val ids = IntArray(n) { it }; val xs = FloatArray(n) { (it % 10) * 60f + 20f }; val ys = FloatArray(n) { (it / 10) * 45f + 20f }
        assertTrue(p.want(0.0, ids, xs, ys, 640, 0.1f)); p.accept(0.0, ids, xs, ys)
        // az kayma: yeni anahtar kare yok
        val x1 = FloatArray(n) { xs[it] + 10f }
        assertFalse(p.want(1.0, ids, x1, ys, 640, 0.1f))
        // %4.5'ten fazla kayma: yeni anahtar kare (ama hızlı dönüşte değil)
        val x2 = FloatArray(n) { xs[it] + 40f }
        assertFalse(p.want(1.2, ids, x2, ys, 640, 1.5f))
        assertTrue(p.want(1.4, ids, x2, ys, 640, 0.1f)); p.accept(1.4, ids, x2, ys)
        // noktaların çoğu kayboldu (sahne değişti): yeni anahtar kare
        val few = IntArray(30) { it }
        assertTrue(p.want(2.0, few, x2.copyOf(30), ys.copyOf(30), 640, 0.1f))
    }
}
