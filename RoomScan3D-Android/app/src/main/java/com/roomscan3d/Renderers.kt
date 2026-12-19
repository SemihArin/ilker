package com.roomscan3d

import android.opengl.GLES11Ext
import android.opengl.GLES20
import com.google.ar.core.Coordinates2d
import com.google.ar.core.Frame
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.nio.FloatBuffer

private fun shader(type: Int, src: String): Int {
    val s = GLES20.glCreateShader(type)
    GLES20.glShaderSource(s, src); GLES20.glCompileShader(s)
    val ok = IntArray(1); GLES20.glGetShaderiv(s, GLES20.GL_COMPILE_STATUS, ok, 0)
    if (ok[0] == 0) throw RuntimeException("Gölgelendirici: " + GLES20.glGetShaderInfoLog(s))
    return s
}
private fun program(vs: String, fs: String): Int {
    val p = GLES20.glCreateProgram()
    GLES20.glAttachShader(p, shader(GLES20.GL_VERTEX_SHADER, vs)); GLES20.glAttachShader(p, shader(GLES20.GL_FRAGMENT_SHADER, fs))
    GLES20.glLinkProgram(p)
    val ok = IntArray(1); GLES20.glGetProgramiv(p, GLES20.GL_LINK_STATUS, ok, 0)
    if (ok[0] == 0) throw RuntimeException("Program: " + GLES20.glGetProgramInfoLog(p))
    return p
}
private fun floats(n: Int): FloatBuffer = ByteBuffer.allocateDirect(n * 4).order(ByteOrder.nativeOrder()).asFloatBuffer()

/** Kamera görüntüsü (harici OES doku) tam ekran arka plan. */
class BackgroundRenderer {
    var textureId = -1; private set
    private var prog = 0
    private val quad = floats(8).apply { put(floatArrayOf(-1f, -1f, 1f, -1f, -1f, 1f, 1f, 1f)); position(0) }
    private val uv = floats(8)

    fun create() {
        val t = IntArray(1); GLES20.glGenTextures(1, t, 0); textureId = t[0]
        GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId)
        for ((k, v) in listOf(GLES20.GL_TEXTURE_WRAP_S to GLES20.GL_CLAMP_TO_EDGE, GLES20.GL_TEXTURE_WRAP_T to GLES20.GL_CLAMP_TO_EDGE,
            GLES20.GL_TEXTURE_MIN_FILTER to GLES20.GL_LINEAR, GLES20.GL_TEXTURE_MAG_FILTER to GLES20.GL_LINEAR))
            GLES20.glTexParameteri(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, k, v)
        prog = program(
            "attribute vec2 p; attribute vec2 t; varying vec2 v; void main(){ v=t; gl_Position=vec4(p,0.,1.); }",
            "#extension GL_OES_EGL_image_external : require\nprecision mediump float; varying vec2 v; uniform samplerExternalOES s; void main(){ gl_FragColor=texture2D(s,v); }")
    }

    fun draw(frame: Frame) {
        if (frame.hasDisplayGeometryChanged()) {
            quad.position(0); uv.position(0)
            frame.transformCoordinates2d(Coordinates2d.OPENGL_NORMALIZED_DEVICE_COORDINATES, quad, Coordinates2d.TEXTURE_NORMALIZED, uv)
            quad.position(0); uv.position(0)
        }
        if (frame.timestamp == 0L) return
        GLES20.glDisable(GLES20.GL_DEPTH_TEST); GLES20.glDepthMask(false)
        GLES20.glUseProgram(prog)
        GLES20.glActiveTexture(GLES20.GL_TEXTURE0); GLES20.glBindTexture(GLES11Ext.GL_TEXTURE_EXTERNAL_OES, textureId)
        val pa = GLES20.glGetAttribLocation(prog, "p"); val ta = GLES20.glGetAttribLocation(prog, "t")
        GLES20.glEnableVertexAttribArray(pa); GLES20.glEnableVertexAttribArray(ta)
        GLES20.glVertexAttribPointer(pa, 2, GLES20.GL_FLOAT, false, 0, quad)
        GLES20.glVertexAttribPointer(ta, 2, GLES20.GL_FLOAT, false, 0, uv)
        GLES20.glDrawArrays(GLES20.GL_TRIANGLE_STRIP, 0, 4)
        GLES20.glDisableVertexAttribArray(pa); GLES20.glDisableVertexAttribArray(ta)
        GLES20.glDepthMask(true)
    }
}

/**
 * Ekrandaki noktalar: [PointMap] (çok açıdan doğrulanan, boşlukta asılı kalanları silinen harita).
 * Veri GPU tamponunda (VBO) durur; yalnızca değişen aralık yüklenir. Gizli noktalar (kalite < 0) kırpma alanı dışına atılır.
 * Renk: turuncu = iki konumdan doğrulandı, yeşil = beş ve daha fazla konumdan.
 */
class PointCloudRenderer(val map: PointMap = PointMap()) {
    private var prog = 0
    private val buf = floats(map.capacity * 4)
    private var vbo = 0
    private var aLoc = -1; private var mLoc = -1; private var sLoc = -1
    private var drawn = 0

    fun create() {
        prog = program(
            "attribute vec4 a; uniform mat4 m; uniform float s; varying float c; void main(){ c=a.w; if(a.w<0.){ gl_Position=vec4(2.,2.,2.,1.); gl_PointSize=1.; return; } gl_Position=m*vec4(a.xyz,1.); gl_PointSize=s/max(gl_Position.w,.3); }",
            "precision mediump float; varying float c; void main(){ vec2 d=gl_PointCoord-.5; if(dot(d,d)>.25) discard; gl_FragColor=vec4(mix(vec3(1.,.55,.1),vec3(.2,1.,.55),c),.85); }")
        aLoc = GLES20.glGetAttribLocation(prog, "a"); mLoc = GLES20.glGetUniformLocation(prog, "m"); sLoc = GLES20.glGetUniformLocation(prog, "s")
        val ids = IntArray(1); GLES20.glGenBuffers(1, ids, 0); vbo = ids[0]
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, vbo)
        GLES20.glBufferData(GLES20.GL_ARRAY_BUFFER, map.capacity * 16, null, GLES20.GL_DYNAMIC_DRAW)
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0)
        uploadAll = true // yüzey yeniden kurulduysa her şey yeniden yüklenir
    }
    private var uploadAll = false

    /** Gösterilen (doğrulanmış) nokta sayısı. */
    val size: Int get() = map.visible
    fun clear() { map.clear(); drawn = 0 }

    fun draw(mvp: FloatArray, size: Float) {
        if (vbo == 0) return
        val n = map.count
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, vbo)
        var lo = map.dirtyLo; var hi = map.dirtyHi
        if (uploadAll) { lo = 0; hi = n; uploadAll = false }
        if (hi > lo) {
            hi = minOf(hi, map.capacity)
            buf.position(lo * 4); buf.put(map.xyzc, lo * 4, (hi - lo) * 4); buf.position(lo * 4)
            GLES20.glBufferSubData(GLES20.GL_ARRAY_BUFFER, lo * 16, (hi - lo) * 16, buf)
        }
        map.clean()
        drawn = n
        if (n == 0) { GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0); return }
        GLES20.glEnable(GLES20.GL_BLEND); GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA)
        GLES20.glUseProgram(prog)
        GLES20.glUniformMatrix4fv(mLoc, 1, false, mvp, 0)
        GLES20.glUniform1f(sLoc, size)
        GLES20.glEnableVertexAttribArray(aLoc); GLES20.glVertexAttribPointer(aLoc, 4, GLES20.GL_FLOAT, false, 0, 0)
        GLES20.glDrawArrays(GLES20.GL_POINTS, 0, n)
        GLES20.glDisableVertexAttribArray(aLoc)
        GLES20.glBindBuffer(GLES20.GL_ARRAY_BUFFER, 0)
        GLES20.glDisable(GLES20.GL_BLEND)
    }
}

/**
 * ARCore'un tanıdığı düzlemler, kamera görüntüsünün üstünde yarı saydam ızgara olarak.
 * Renk: zemin (en alçak büyük yatay yüzey) yeşil, diğer yatay yüzeyler (masa) camgöbeği, tavan açık mavi, duvarlar mor.
 */
class PlaneRenderer {
    private var prog = 0
    private var aLoc = -1; private var mLoc = -1; private var cLoc = -1
    private var buf = floats(2 * 64)
    private val model = FloatArray(16); private val mvp = FloatArray(16)

    fun create() {
        prog = program(
            "attribute vec2 p; uniform mat4 m; varying vec2 lp; void main(){ lp=p; gl_Position=m*vec4(p.x,0.,p.y,1.); }",
            "precision mediump float; varying vec2 lp; uniform vec4 c; void main(){ vec2 g=abs(fract(lp/0.25)-0.5); float l=step(0.44,max(g.x,g.y)); gl_FragColor=vec4(c.rgb, c.a*(0.35+0.65*l)); }")
        aLoc = GLES20.glGetAttribLocation(prog, "p"); mLoc = GLES20.glGetUniformLocation(prog, "m"); cLoc = GLES20.glGetUniformLocation(prog, "c")
    }

    /** kind: 0 zemin, 1 diğer yatay, 2 tavan, 3 duvar */
    fun draw(planes: List<Pair<com.google.ar.core.Plane, Int>>, vp: FloatArray) {
        if (prog == 0 || planes.isEmpty()) return
        GLES20.glEnable(GLES20.GL_BLEND); GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA)
        GLES20.glDisable(GLES20.GL_DEPTH_TEST); GLES20.glDepthMask(false)
        GLES20.glUseProgram(prog); GLES20.glEnableVertexAttribArray(aLoc)
        for ((pl, kind) in planes) {
            val poly = pl.polygon ?: continue
            val n = poly.limit() / 2; if (n < 3) continue
            if (buf.capacity() < (n + 2) * 2) buf = floats((n + 2) * 2)
            buf.clear(); buf.put(0f); buf.put(0f) // üçgen yelpazesi: merkezden (ARCore çokgeni dışbükey)
            poly.rewind(); for (i in 0 until n) { buf.put(poly.get()); buf.put(poly.get()) }
            poly.rewind(); buf.put(poly.get(0)); buf.put(poly.get(1)); buf.position(0)
            pl.centerPose.toMatrix(model, 0); android.opengl.Matrix.multiplyMM(mvp, 0, vp, 0, model, 0)
            GLES20.glUniformMatrix4fv(mLoc, 1, false, mvp, 0)
            when (kind) {
                0 -> GLES20.glUniform4f(cLoc, 0.25f, 0.95f, 0.45f, 0.45f)
                1 -> GLES20.glUniform4f(cLoc, 0.2f, 0.85f, 0.95f, 0.35f)
                2 -> GLES20.glUniform4f(cLoc, 0.6f, 0.75f, 1f, 0.3f)
                else -> GLES20.glUniform4f(cLoc, 0.75f, 0.45f, 1f, 0.28f)
            }
            GLES20.glVertexAttribPointer(aLoc, 2, GLES20.GL_FLOAT, false, 0, buf)
            GLES20.glDrawArrays(GLES20.GL_TRIANGLE_FAN, 0, n + 2)
        }
        GLES20.glDisableVertexAttribArray(aLoc)
        GLES20.glDepthMask(true); GLES20.glDisable(GLES20.GL_BLEND)
    }
}
