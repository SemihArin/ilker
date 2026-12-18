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
 * Taranan noktalar KALICI tutulur: dünya 5 cm'lik hücrelere bölünür, her hücrede tek nokta (en güvenilir ölçüm).
 * Böylece eski bölgeler unutulmaz; kullanıcı neresi tarandı, neresi eksik görür. Renk güvene göre
 * (yeşil: güvenilir, turuncu: düşük güven).
 */
class PointCloudRenderer(private val capacity: Int = 250000, private val cell: Float = 0.05f) {
    private var prog = 0
    private val buf = floats(capacity * 4) // x, y, z, güven(0–1)
    private val slot = HashMap<Long, Int>(capacity * 2)
    private var count = 0

    fun create() {
        prog = program(
            "attribute vec4 a; uniform mat4 m; uniform float s; varying float c; void main(){ gl_Position=m*vec4(a.xyz,1.); gl_PointSize=s/max(gl_Position.w,.3); c=a.w; }",
            "precision mediump float; varying float c; void main(){ vec2 d=gl_PointCoord-.5; if(dot(d,d)>.25) discard; gl_FragColor=vec4(mix(vec3(1.,.55,.1),vec3(.2,1.,.55),c),.85); }")
    }

    private fun key(x: Float, y: Float, z: Float): Long {
        val ix = kotlin.math.floor(x / cell).toLong() + 1_000_000; val iy = kotlin.math.floor(y / cell).toLong() + 1_000_000; val iz = kotlin.math.floor(z / cell).toLong() + 1_000_000
        return (ix shl 42) or (iy shl 21) or iz
    }

    fun add(xyzc: FloatArray, n: Int) {
        for (i in 0 until n) {
            val x = xyzc[i * 4]; val y = xyzc[i * 4 + 1]; val z = xyzc[i * 4 + 2]; val c = xyzc[i * 4 + 3]
            val k = key(x, y, z)
            val s = slot[k]
            if (s != null) { if (buf.get(s * 4 + 3) < c) { buf.put(s * 4, x); buf.put(s * 4 + 1, y); buf.put(s * 4 + 2, z); buf.put(s * 4 + 3, c) } }
            else if (count < capacity) { slot[k] = count; buf.position(count * 4); buf.put(xyzc, i * 4, 4); count++ }
        }
    }

    val size: Int get() = count
    fun clear() { count = 0; slot.clear() }

    fun draw(mvp: FloatArray, size: Float) {
        if (count == 0) return
        GLES20.glEnable(GLES20.GL_BLEND); GLES20.glBlendFunc(GLES20.GL_SRC_ALPHA, GLES20.GL_ONE_MINUS_SRC_ALPHA)
        GLES20.glUseProgram(prog)
        val a = GLES20.glGetAttribLocation(prog, "a")
        GLES20.glUniformMatrix4fv(GLES20.glGetUniformLocation(prog, "m"), 1, false, mvp, 0)
        GLES20.glUniform1f(GLES20.glGetUniformLocation(prog, "s"), size)
        buf.position(0)
        GLES20.glEnableVertexAttribArray(a); GLES20.glVertexAttribPointer(a, 4, GLES20.GL_FLOAT, false, 0, buf)
        GLES20.glDrawArrays(GLES20.GL_POINTS, 0, count)
        GLES20.glDisableVertexAttribArray(a)
        GLES20.glDisable(GLES20.GL_BLEND)
    }
}
