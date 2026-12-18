package com.roomscan3d

import android.Manifest
import android.app.Activity
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Rect
import android.graphics.YuvImage
import android.media.Image
import android.opengl.GLES20
import android.opengl.GLSurfaceView
import android.opengl.Matrix
import android.os.Build
import android.os.Bundle
import android.view.Gravity
import android.view.Surface
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import com.google.ar.core.ArCoreApk
import com.google.ar.core.Camera
import com.google.ar.core.Config
import com.google.ar.core.Frame
import com.google.ar.core.ImageMetadata
import com.google.ar.core.Session
import com.google.ar.core.TrackingFailureReason
import com.google.ar.core.TrackingState
import com.google.ar.core.exceptions.NotYetAvailableException
import com.google.ar.core.exceptions.UnavailableException
import org.json.JSONArray
import org.json.JSONObject
import java.io.BufferedOutputStream
import java.io.ByteArrayOutputStream
import java.io.File
import java.io.FileOutputStream
import java.nio.ByteOrder
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import javax.microedition.khronos.egl.EGLConfig
import javax.microedition.khronos.opengles.GL10
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Yerel ARCore taraması. Tarayıcıdaki (WebXR) sürümün erişemediği her şeyi kaydeder:
 *  - ham derinlik + ARCore GÜVEN görüntüsü (WebXR'de yok): füzyon güvenle ağırlıklandırılır
 *  - kameranın gerçek iç parametreleri (odak uzaklığı, ana nokta) ve tam çözünürlüklü CPU görüntüsü
 *  - her karede mercek odak mesafesi (Camera2 LENS_FOCUS_DISTANCE), mercek ve AF durumu
 *  - otomatik odak açık (ARCore varsayılanı sabit odaktır → yakın çekimler bulanık)
 *  - ToF derinlik sensörü varsa onu kullanan kamera yapılandırması
 * Kayıt, uygulama içindeki web arayüzünde (scan-core.js) işlenir: TSDF, mesh, oda, splat.
 */
class ScanActivity : Activity(), GLSurfaceView.Renderer {
    private lateinit var glView: GLSurfaceView
    private lateinit var hud: TextView
    private lateinit var warn: TextView
    private lateinit var pauseBtn: Button
    private var session: Session? = null
    private var installRequested = false
    private val bg = BackgroundRenderer()
    private val cloud = PointCloudRenderer()
    private val io = Executors.newSingleThreadExecutor()

    private lateinit var dir: File
    private var out: BufferedOutputStream? = null
    private var bytes = 0L
    private var frames = 0
    private val keys = JSONArray()
    private val policy = KeyframePolicy()
    private val focus = FocusModel()
    @Volatile private var scanning = true
    @Volatile private var finishing = false

    private var lastDepthTs = 0L
    private var lastRecPose: FloatArray? = null
    private var lastRecT = 0.0
    private var prevPose: FloatArray? = null
    private var prevT = 0.0
    private var omega = 0f
    private var lastFocusD = Float.NaN
    private var lastCenter = Float.NaN
    private var trackMsg = ""
    private var viewW = 1; private var viewH = 1
    private var configInfo: JSONObject? = null
    private var depthModeName = ""
    private var imageIntr: JSONObject? = null
    private var firstFrameDims: IntArray? = null
    private var hudTick = 0
    private var lensInfo: JSONObject? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val id = "tarama_" + SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(Date())
        dir = File(File(filesDir, "scans"), id).apply { mkdirs() }
        File(dir, "keys").mkdirs()

        val root = FrameLayout(this)
        glView = GLSurfaceView(this).apply {
            preserveEGLContextOnPause = true
            setEGLContextClientVersion(2)
            setEGLConfigChooser(8, 8, 8, 8, 16, 0)
            setRenderer(this@ScanActivity)
            renderMode = GLSurfaceView.RENDERMODE_CONTINUOUSLY
        }
        root.addView(glView)
        val top = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 48, 24, 12); setBackgroundColor(0x88000000.toInt()) }
        hud = TextView(this).apply { setTextColor(Color.WHITE); textSize = 13f }
        warn = TextView(this).apply { setTextColor(0xFFFFC14D.toInt()); textSize = 15f }
        top.addView(hud); top.addView(warn)
        root.addView(top, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))
        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER; setPadding(12, 12, 12, 48) }
        pauseBtn = Button(this).apply { text = "Duraklat"; setOnClickListener { scanning = !scanning; text = if (scanning) "Duraklat" else "Devam et" } }
        val clearBtn = Button(this).apply { text = "Noktaları gizle"; setOnClickListener { cloud.clear() } }
        val finishBtn = Button(this).apply { text = "Bitir"; setOnClickListener { finishScan() } }
        bar.addView(pauseBtn); bar.addView(clearBtn); bar.addView(finishBtn)
        root.addView(bar, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        setContentView(root)
        out = BufferedOutputStream(FileOutputStream(File(dir, "frames.bin")), 1 shl 20)
    }

    override fun onResume() {
        super.onResume()
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), 1); return
        }
        if (session == null) {
            try {
                when (ArCoreApk.getInstance().requestInstall(this, !installRequested)) {
                    ArCoreApk.InstallStatus.INSTALL_REQUESTED -> { installRequested = true; return }
                    else -> {}
                }
                val s = Session(this)
                Capabilities.pickConfig(s)?.let { s.cameraConfig = it; configInfo = Capabilities.describe(it) }
                val cfg = Config(s)
                depthModeName = when {
                    s.isDepthModeSupported(Config.DepthMode.RAW_DEPTH_ONLY) -> { cfg.depthMode = Config.DepthMode.RAW_DEPTH_ONLY; "raw" }
                    s.isDepthModeSupported(Config.DepthMode.AUTOMATIC) -> { cfg.depthMode = Config.DepthMode.AUTOMATIC; "automatic" }
                    else -> ""
                }
                if (depthModeName.isEmpty()) { fail("Bu cihaz ARCore Depth API'yi desteklemiyor."); return }
                cfg.focusMode = Config.FocusMode.AUTO
                cfg.updateMode = Config.UpdateMode.LATEST_CAMERA_IMAGE
                cfg.lightEstimationMode = Config.LightEstimationMode.DISABLED
                cfg.planeFindingMode = Config.PlaneFindingMode.DISABLED
                s.configure(cfg)
                session = s
            } catch (e: UnavailableException) { fail("ARCore kullanılamıyor: ${e.javaClass.simpleName}"); return }
            catch (e: Exception) { fail("ARCore başlatılamadı: ${e.message}"); return }
        }
        try { session?.resume() } catch (e: Exception) { fail("Kamera açılamadı: ${e.message}"); return }
        glView.onResume()
    }

    override fun onPause() {
        super.onPause()
        glView.onPause()
        session?.pause()
    }

    override fun onDestroy() {
        super.onDestroy()
        session?.close(); session = null
        io.shutdown()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (grantResults.isEmpty() || grantResults[0] != PackageManager.PERMISSION_GRANTED) fail("Kamera izni gerekli.")
    }

    private fun fail(msg: String) {
        setResult(RESULT_CANCELED, Intent().putExtra("error", msg)); dir.deleteRecursively(); finish()
    }

    // ---------------- GL ----------------
    override fun onSurfaceCreated(gl: GL10?, config: EGLConfig?) {
        GLES20.glClearColor(0f, 0f, 0f, 1f)
        bg.create(); cloud.create()
    }

    override fun onSurfaceChanged(gl: GL10?, width: Int, height: Int) {
        GLES20.glViewport(0, 0, width, height); viewW = width; viewH = height
        val rot = if (Build.VERSION.SDK_INT >= 30) display?.rotation ?: Surface.ROTATION_0 else @Suppress("DEPRECATION") windowManager.defaultDisplay.rotation
        session?.setDisplayGeometry(rot, width, height)
    }

    override fun onDrawFrame(gl: GL10?) {
        GLES20.glClear(GLES20.GL_COLOR_BUFFER_BIT or GLES20.GL_DEPTH_BUFFER_BIT)
        val s = session ?: return
        s.setCameraTextureName(bg.textureId)
        val frame = try { s.update() } catch (e: Exception) { return }
        bg.draw(frame)
        val cam = frame.camera
        if (cam.trackingState != TrackingState.TRACKING) {
            trackMsg = when (cam.trackingFailureReason) {
                TrackingFailureReason.INSUFFICIENT_LIGHT -> "Ortam çok karanlık"
                TrackingFailureReason.EXCESSIVE_MOTION -> "Çok hızlı. Yavaşla"
                TrackingFailureReason.INSUFFICIENT_FEATURES -> "Desensiz yüzey. Ayrıntılı bir yere bak"
                else -> "Takip başlatılıyor. Telefonu yavaşça gezdir"
            }
        } else {
            trackMsg = ""
            if (scanning && !finishing) try { process(frame, cam) } catch (e: Exception) { trackMsg = "Hata: ${e.message}" }
            val proj = FloatArray(16); val view = FloatArray(16); val mvp = FloatArray(16)
            cam.getProjectionMatrix(proj, 0, 0.05f, 50f); cam.getViewMatrix(view, 0)
            Matrix.multiplyMM(mvp, 0, proj, 0, view, 0)
            cloud.draw(mvp, viewH * 0.006f)
        }
        if (++hudTick % 10 == 0) runOnUiThread { updateHud() }
    }

    private fun updateHud() {
        val fd = if (lastFocusD > 0) focus.distance(lastFocusD) else Float.NaN
        val sb = StringBuilder()
        sb.append("${if (scanning) "Kayıt" else "Duraklatıldı"} · $frames kare · ${policy.count} foto · ${"%.0f".format(bytes / 1048576.0)} MB\n")
        sb.append("Derinlik (merkez): ${fmtM(lastCenter)}")
        sb.append("   Odak: ${if (lastFocusD > 0) "%.2f D".format(lastFocusD) else "—"}")
        if (!fd.isNaN()) sb.append(" → ${fmtM(fd)} (sapma ±${(focus.medRelErr * 100).roundToInt()}%, ${focus.samples} örnek)")
        else sb.append(" (kalibrasyon: ${focus.samples}/12 örnek)")
        hud.text = sb.toString()
        warn.text = when {
            trackMsg.isNotEmpty() -> trackMsg
            omega > 1.2f -> "Çok hızlı. Daha yavaş dön"
            else -> ""
        }
    }

    private fun fmtM(v: Float) = if (v.isNaN()) "—" else "%.2f m".format(v)

    // ---------------- Kayıt ----------------
    private fun process(frame: Frame, cam: Camera) {
        val t = frame.timestamp / 1e9
        val pose = FloatArray(16); cam.pose.toMatrix(pose, 0)
        prevPose?.let { omega = motion(it, pose, t - prevT).first }
        prevPose = pose; prevT = t

        // Odak meta verisi (her karede)
        var lensState = -1; var afState = -1
        try {
            val md = frame.imageMetadata
            lastFocusD = md.getFloat(ImageMetadata.LENS_FOCUS_DISTANCE)
            if (lensInfo == null) try {
                lensInfo = JSONObject().apply {
                    put("radialDistortion", JSONArray(md.getFloatArray(ImageMetadata.LENS_RADIAL_DISTORTION).map { it.toDouble() }))
                    put("focalLengthMm", md.getFloat(ImageMetadata.LENS_FOCAL_LENGTH).toDouble())
                    put("aperture", md.getFloat(ImageMetadata.LENS_APERTURE).toDouble())
                }
            } catch (_: Exception) { lensInfo = JSONObject() }
            lensState = md.getByte(ImageMetadata.LENS_STATE).toInt()
            afState = md.getByte(ImageMetadata.CONTROL_AF_STATE).toInt()
        } catch (_: Exception) {}

        val depthImg = try { frame.acquireRawDepthImage16Bits() } catch (e: NotYetAvailableException) { return }
        try {
            if (depthImg.timestamp == lastDepthTs) return // bayat derinlik
            lastDepthTs = depthImg.timestamp
            if (omega > 1.2f) return
            // Hareketsizken aynı görüntüyü tekrar tekrar yazma: 2 cm, 2° ya da 0,25 sn
            lastRecPose?.let { lp ->
                val (ang, _) = motion(lp, pose, 1.0)
                val mv = kotlin.math.sqrt((pose[12] - lp[12]) * (pose[12] - lp[12]) + (pose[13] - lp[13]) * (pose[13] - lp[13]) + (pose[14] - lp[14]) * (pose[14] - lp[14]))
                if (mv < 0.02f && ang < 0.035f && t - lastRecT < 0.25) return
            }
            val confImg = try { frame.acquireRawDepthConfidenceImage() } catch (e: NotYetAvailableException) { return }
            confImg.use { record(frame, cam, t, pose, depthImg, it, lensState, afState) }
        } finally { depthImg.close() }
    }

    private fun record(frame: Frame, cam: Camera, t: Double, pose: FloatArray, depthImg: Image, confImg: Image, lensState: Int, afState: Int) {
        val W = depthImg.width; val H = depthImg.height
        val dp = depthImg.planes[0]; val dbuf = dp.buffer.order(ByteOrder.LITTLE_ENDIAN)
        val depth = ShortArray(W * H)
        for (r in 0 until H) for (c in 0 until W) depth[r * W + c] = dbuf.getShort(r * dp.rowStride + c * dp.pixelStride)
        val cp = confImg.planes[0]; val cbuf = cp.buffer
        val conf = ByteArray(W * H)
        for (r in 0 until H) for (c in 0 until W) conf[r * W + c] = cbuf.get(r * cp.rowStride + c * cp.pixelStride)

        // Derinlik görüntüsü GPU doku görüntüsüyle hizalı: doku iç parametreleri derinlik çözünürlüğüne ölçeklenir
        val ti = cam.textureIntrinsics
        val tdim = ti.imageDimensions; val tf = ti.focalLength; val tp = ti.principalPoint
        val sx = W.toFloat() / tdim[0]; val sy = H.toFloat() / tdim[1]
        val fx = tf[0] * sx; val fy = tf[1] * sy; val cx = tp[0] * sx; val cy = tp[1] * sy

        val center = ImageOps.centerDepth(depth, conf, W, H)
        lastCenter = center
        val settled = lensState == 0 && (afState == 2 || afState == 4) // mercek duruyor, AF odaklandı
        if (settled && lastFocusD > 0 && !center.isNaN()) { focus.add(lastFocusD, center); if (focus.samples % 10 == 0) focus.fit() }

        // CPU görüntüsü: kare başına küçük renk (voksel rengi) + gerekirse tam çözünürlüklü anahtar kare
        val CW = W / 2; val CH = H / 2
        val rgb = ByteArray(CW * CH * 3)
        var keyJob: (() -> Unit)? = null
        try {
            frame.acquireCameraImage().use { img ->
                val ii = cam.imageIntrinsics
                val ifl = ii.focalLength; val ipp = ii.principalPoint
                val yP = img.planes[0]; val uP = img.planes[1]; val vP = img.planes[2]
                val y = yP.buffer; val u = uP.buffer; val v = vP.buffer
                val iw = img.width; val ih = img.height
                for (r in 0 until CH) for (c in 0 until CW) {
                    val xn = ((c + 0.5f) * 2 - cx) / fx; val yn = ((r + 0.5f) * 2 - cy) / fy
                    val ic = min(iw - 1, max(0, (ifl[0] * xn + ipp[0]).toInt())); val ir = min(ih - 1, max(0, (ifl[1] * yn + ipp[1]).toInt()))
                    val Y = (y.get(ir * yP.rowStride + ic * yP.pixelStride).toInt() and 255).toFloat()
                    val uvi = (ir / 2) * uP.rowStride + (ic / 2) * uP.pixelStride
                    val U = (u.get(uvi).toInt() and 255) - 128f; val V = (v.get((ir / 2) * vP.rowStride + (ic / 2) * vP.pixelStride).toInt() and 255) - 128f
                    val o = (r * CW + c) * 3
                    rgb[o] = clamp(Y + 1.402f * V); rgb[o + 1] = clamp(Y - 0.344f * U - 0.714f * V); rgb[o + 2] = clamp(Y + 1.772f * U)
                }
                val afOk = afState < 0 || afState == 2 || afState == 4
                val lensOk = lensState <= 0
                if (omega < 0.6f && afOk && lensOk && policy.isNovel(t, pose)) {
                    val sharp = ImageOps.sharpness(y, iw, ih, yP.rowStride, yP.pixelStride)
                    val nv21 = ImageOps.toNV21(iw, ih, y, yP.rowStride, yP.pixelStride, u, v, uP.rowStride, uP.pixelStride)
                    policy.accept(t, pose)
                    val idx = keys.length() + 1
                    val name = "keys/k%05d.jpg".format(idx)
                    val entry = JSONObject().apply {
                        put("frame", frames); put("file", name); put("W", iw); put("H", ih)
                        put("fx", ifl[0].toDouble()); put("fy", ifl[1].toDouble()); put("cx", ipp[0].toDouble()); put("cy", ipp[1].toDouble())
                        put("sharp", sharp.toDouble()); put("focusD", lastFocusD.toDouble()); put("t", t)
                        put("pose", JSONArray(pose.map { it.toDouble() }))
                    }
                    keys.put(entry)
                    if (imageIntr == null) imageIntr = JSONObject().apply { put("W", iw); put("H", ih); put("fx", ifl[0].toDouble()); put("fy", ifl[1].toDouble()); put("cx", ipp[0].toDouble()); put("cy", ipp[1].toDouble()) }
                    keyJob = {
                        val bo = ByteArrayOutputStream()
                        YuvImage(nv21, ImageFormat.NV21, iw, ih, null).compressToJpeg(Rect(0, 0, iw, ih), 92, bo)
                        File(dir, name).writeBytes(bo.toByteArray()); bytes += bo.size()
                    }
                }
            }
        } catch (_: NotYetAvailableException) {} catch (_: Exception) {}

        val rec = RecordFormat.Frame(t, pose, W, H, fx, fy, cx, cy, CW, CH, lastFocusD, lensState, afState, center, depth, conf, rgb)
        if (firstFrameDims == null) firstFrameDims = intArrayOf(W, H)
        frames++
        lastRecPose = pose; lastRecT = t
        val enc = RecordFormat.encode(rec)
        io.execute { out?.write(enc); bytes += enc.size }
        keyJob?.let { io.execute(it) }

        // Ekrandaki nokta bulutu: 4 pikselde bir, dünya koordinatında
        val step = 4; val pts = FloatArray((W / step + 1) * (H / step + 1) * 4); var n = 0
        for (r in 0 until H step step) for (c in 0 until W step step) {
            val i = r * W + c; val d = (depth[i].toInt() and 0xffff) / 1000f
            if (d <= 0.2f || d > 5f) continue
            val cf = (conf[i].toInt() and 255) / 255f
            if (cf < 0.15f) continue
            val xc = (c + 0.5f - cx) / fx * d; val yc = -(r + 0.5f - cy) / fy * d; val zc = -d
            pts[n * 4] = pose[0] * xc + pose[4] * yc + pose[8] * zc + pose[12]
            pts[n * 4 + 1] = pose[1] * xc + pose[5] * yc + pose[9] * zc + pose[13]
            pts[n * 4 + 2] = pose[2] * xc + pose[6] * yc + pose[10] * zc + pose[14]
            pts[n * 4 + 3] = cf; n++
        }
        if (frames % 2 == 0) cloud.add(pts, n)
    }

    private fun clamp(v: Float): Byte = min(255f, max(0f, v)).toInt().toByte()

    private fun finishScan() {
        if (finishing) return
        finishing = true; scanning = false
        warn.text = "Kaydediliyor…"
        focus.fit()
        io.execute {
            try { out?.flush(); out?.close() } catch (_: Exception) {}
            out = null
            val meta = JSONObject().apply {
                put("format", "roomscan3d-native"); put("version", 1)
                put("device", JSONObject().apply { put("manufacturer", Build.MANUFACTURER); put("model", Build.MODEL); put("sdk", Build.VERSION.SDK_INT) })
                put("cameraConfig", configInfo ?: JSONObject()); put("depthMode", depthModeName)
                put("frames", frames); put("keys", keys.length()); put("bytes", bytes)
                put("image", imageIntr ?: JSONObject()); put("lens", lensInfo ?: JSONObject())
                put("focus", JSONObject().apply {
                    put("samples", focus.samples)
                    if (!focus.a.isNaN()) { put("a", focus.a.toDouble()); put("b", focus.b.toDouble()); put("medRelErr", focus.medRelErr.toDouble()) }
                })
                put("created", SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).format(Date()))
            }
            File(dir, "keys.json").writeText(keys.toString())
            File(dir, "meta.json").writeText(meta.toString(1))
            runOnUiThread {
                if (frames == 0) { fail("Derinlik verisi toplanamadı. Daha uzun ve yavaş tara."); return@runOnUiThread }
                setResult(RESULT_OK, Intent().putExtra("scan", dir.name)); finish()
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() { finishScan() }
}
