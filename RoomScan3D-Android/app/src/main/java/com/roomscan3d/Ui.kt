package com.roomscan3d

import android.content.Context
import android.graphics.Canvas
import android.graphics.Paint
import android.graphics.Path
import android.view.View

/**
 * Yuvarlak flaş (fener) düğmesi: şimşek simgesi. Kapalıyken beyaz çerçeveli, açıkken sarı dolu.
 * Ekranda resim kaynağı gerektirmez; simge Path ile çizilir.
 */
class FlashButton(c: Context, private val onToggle: (Boolean) -> Boolean) : View(c) {
    var on = false; private set
    private val bg = Paint(Paint.ANTI_ALIAS_FLAG)
    private val ring = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE }
    private val bolt = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.FILL }
    private val slash = Paint(Paint.ANTI_ALIAS_FLAG).apply { style = Paint.Style.STROKE; strokeCap = Paint.Cap.ROUND }
    private val path = Path()

    init {
        isClickable = true
        contentDescription = "Flaş"
        // onToggle false dönerse (desteklenmiyor) durum değişmez
        setOnClickListener { val want = !on; if (onToggle(want)) { on = want; contentDescription = if (on) "Flaş açık" else "Flaş kapalı"; invalidate() } }
    }

    override fun onMeasure(w: Int, h: Int) {
        val s = (resources.displayMetrics.density * 52).toInt()
        setMeasuredDimension(s, s)
    }

    override fun onDraw(cv: Canvas) {
        val w = width.toFloat(); val h = height.toFloat(); val r = minOf(w, h) / 2f - 2f; val d = resources.displayMetrics.density
        bg.color = if (on) 0xFFFFC83D.toInt() else 0x99000000.toInt()
        cv.drawCircle(w / 2, h / 2, r, bg)
        ring.color = if (on) 0xFFFFE08A.toInt() else 0xCCFFFFFF.toInt(); ring.strokeWidth = 1.5f * d
        cv.drawCircle(w / 2, h / 2, r, ring)
        // şimşek: 24×24 birimlik simge, düğmenin ortasında
        val s = r * 1.1f / 24f; val ox = w / 2 - 12 * s; val oy = h / 2 - 12 * s
        path.reset()
        val p = floatArrayOf(13f, 2f, 4f, 14f, 11f, 14f, 10f, 22f, 20f, 9.5f, 13f, 9.5f)
        path.moveTo(ox + p[0] * s, oy + p[1] * s)
        for (k in 2 until p.size step 2) path.lineTo(ox + p[k] * s, oy + p[k + 1] * s)
        path.close()
        bolt.color = if (on) 0xFF1A1A1A.toInt() else 0xFFFFFFFF.toInt()
        cv.drawPath(path, bolt)
        if (!on) { // kapalı: çapraz çizgi
            slash.color = 0xFFFFFFFF.toInt(); slash.strokeWidth = 2f * d
            cv.drawLine(ox + 4 * s, oy + 3 * s, ox + 20 * s, oy + 21 * s, slash)
        }
    }
}
