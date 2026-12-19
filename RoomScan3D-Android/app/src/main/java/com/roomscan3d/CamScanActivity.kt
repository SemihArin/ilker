package com.roomscan3d

import android.Manifest
import android.app.Activity
import android.content.Context
import android.content.Intent
import android.content.pm.PackageManager
import android.graphics.Canvas
import android.graphics.Color
import android.graphics.ImageFormat
import android.graphics.Paint
import android.graphics.Rect
import android.graphics.SurfaceTexture
import android.graphics.YuvImage
import android.hardware.Sensor
import android.hardware.SensorEvent
import android.hardware.SensorEventListener
import android.hardware.SensorManager
import android.hardware.camera2.CameraCaptureSession
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraDevice
import android.hardware.camera2.CameraManager
import android.hardware.camera2.CaptureRequest
import android.hardware.camera2.CaptureResult
import android.hardware.camera2.TotalCaptureResult
import android.media.ImageReader
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.HandlerThread
import android.util.Size
import android.view.Gravity
import android.view.Surface
import android.view.TextureView
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import org.json.JSONArray
import org.json.JSONObject
import java.io.ByteArrayOutputStream
import java.io.File
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors
import kotlin.math.max
import kotlin.math.roundToInt
import kotlin.math.sqrt

/**
 * ARCore'suz tarama ("Kamera + sensör"): telefonun kamerası doğrudan Camera2 ile açılır.
 * Konum telefonda hesaplanmaz. Her karede kimlikli noktalar izlenir (KLT); anahtar karelerde fotoğraf, noktaların
 * görüntüdeki yerleri, odak mesafesi ve yerçekimi yönü kaydedilir. Fotoğrafların konumu web tarafında
 * yalnızca bu noktalardan çözülür (sfm.js: hareketten yapı), ölçek odak mesafesinden, yukarı yön yerçekiminden gelir.
 */
class CamScanActivity : Activity(), SensorEventListener {
    private lateinit var dir: File
    private lateinit var texture: TextureView
    private lateinit var overlay: PointsView
    private lateinit var hud: TextView
    private lateinit var warn: TextView
    private var pauseBtn: Button? = null

    private val camThread = HandlerThread("cam").apply { start() }
    private val camHandler = Handler(camThread.looper)
    private val io = Executors.newSingleThreadExecutor()
    private var device: CameraDevice? = null
    private var session: CameraCaptureSession? = null
    private var reader: ImageReader? = null
    private var request: CaptureRequest.Builder? = null
    private var captureCb: CameraCaptureSession.CaptureCallback? = null
    private var hasFlash = false
    private var distortion = "none"

    @Volatile private var torch = false

    private var camId = ""
    private var sensorOrientation = 90
    private var imgSize = Size(1440, 1080)
    private var intr = FloatArray(4)
    private var intrSource = ""
    private var focusCal = 0
    private var minFocusD = 0f

    @Volatile private var focusD = Float.NaN
    @Volatile private var afState = 0
    @Volatile private var lensState = 0
    @Volatile private var omega = 0f
    private val grav = floatArrayOf(Float.NaN, 0f, 0f)
    private var sensors: SensorManager? = null

    private val tracker = FeatureTracker()
    private val policy = FlowKeyPolicy()
    private val sharpGate = SharpGate()
    private val keys = JSONArray()
    @Volatile private var scanning = true
    @Volatile private var finishing = false
    private var frames = 0
    private var bytes = 0L
    private var t0 = -1L
    @Volatile private var pendingJpeg = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        val id = "kamera_" + SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(Date())
        dir = File(File(filesDir, "scans"), id).apply { mkdirs() }
        File(dir, "keys").mkdirs()

        val root = FrameLayout(this).apply { setBackgroundColor(Color.BLACK) }
        texture = TextureView(this)
        overlay = PointsView(this)
        val dm = resources.displayMetrics
        val pw = dm.widthPixels; val ph = pw * 4 / 3 // dik ekranda 4:3 sensör → 3:4 önizleme
        val plp = FrameLayout.LayoutParams(pw, ph, Gravity.CENTER)
        root.addView(texture, plp); root.addView(overlay, FrameLayout.LayoutParams(pw, ph, Gravity.CENTER))
        val top = LinearLayout(this).apply { orientation = LinearLayout.VERTICAL; setPadding(24, 48, 24, 12); setBackgroundColor(0x88000000.toInt()) }
        hud = TextView(this).apply { setTextColor(Color.WHITE); textSize = 13f; text = "Kamera açılıyor…" }
        warn = TextView(this).apply { setTextColor(0xFFFFC14D.toInt()); textSize = 15f }
        top.addView(hud); top.addView(warn)
        root.addView(top, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.TOP))
        val bar = LinearLayout(this).apply { orientation = LinearLayout.HORIZONTAL; gravity = Gravity.CENTER; setPadding(12, 12, 12, 48) }
        pauseBtn = Button(this).apply { text = "Duraklat"; setOnClickListener { scanning = !scanning; text = if (scanning) "Duraklat" else "Devam et" } }
        bar.addView(FlashButton(this) { want -> setTorch(want) }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { rightMargin = 12 })
        bar.addView(pauseBtn)
        bar.addView(Button(this).apply { text = "Bitir"; setOnClickListener { finishScan() } })
        root.addView(bar, FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.WRAP_CONTENT, Gravity.BOTTOM))
        setContentView(root)
        sensors = getSystemService(Context.SENSOR_SERVICE) as SensorManager
    }

    override fun onResume() {
        super.onResume()
        if (checkSelfPermission(Manifest.permission.CAMERA) != PackageManager.PERMISSION_GRANTED) {
            requestPermissions(arrayOf(Manifest.permission.CAMERA), 1); return
        }
        sensors?.let { sm ->
            (sm.getDefaultSensor(Sensor.TYPE_GRAVITY) ?: sm.getDefaultSensor(Sensor.TYPE_ACCELEROMETER))?.let { sm.registerListener(this, it, SensorManager.SENSOR_DELAY_GAME) }
            sm.getDefaultSensor(Sensor.TYPE_GYROSCOPE)?.let { sm.registerListener(this, it, SensorManager.SENSOR_DELAY_GAME) }
        }
        if (texture.isAvailable) openCamera() else texture.surfaceTextureListener = object : TextureView.SurfaceTextureListener {
            override fun onSurfaceTextureAvailable(s: SurfaceTexture, w: Int, h: Int) { openCamera() }
            override fun onSurfaceTextureSizeChanged(s: SurfaceTexture, w: Int, h: Int) {}
            override fun onSurfaceTextureDestroyed(s: SurfaceTexture) = true
            override fun onSurfaceTextureUpdated(s: SurfaceTexture) {}
        }
    }

    override fun onPause() {
        super.onPause()
        sensors?.unregisterListener(this)
        closeCamera()
    }

    override fun onDestroy() {
        super.onDestroy()
        closeCamera(); camThread.quitSafely(); io.shutdown()
    }

    override fun onRequestPermissionsResult(requestCode: Int, permissions: Array<out String>, grantResults: IntArray) {
        if (grantResults.isEmpty() || grantResults[0] != PackageManager.PERMISSION_GRANTED) fail("Kamera izni gerekli.")
    }

    private fun fail(msg: String) {
        runOnUiThread { setResult(RESULT_CANCELED, Intent().putExtra("error", msg)); dir.deleteRecursively(); finish() }
    }

    // ---- sensörler ----
    override fun onSensorChanged(e: SensorEvent) {
        when (e.sensor.type) {
            Sensor.TYPE_GRAVITY -> { grav[0] = e.values[0]; grav[1] = e.values[1]; grav[2] = e.values[2] }
            Sensor.TYPE_ACCELEROMETER -> { // yerçekimi sensörü yoksa alçak geçiren süzgeç
                if (grav[0].isNaN()) { grav[0] = e.values[0]; grav[1] = e.values[1]; grav[2] = e.values[2] }
                else for (k in 0 until 3) grav[k] = grav[k] * 0.9f + e.values[k] * 0.1f
            }
            Sensor.TYPE_GYROSCOPE -> omega = sqrt(e.values[0] * e.values[0] + e.values[1] * e.values[1] + e.values[2] * e.values[2])
        }
    }
    override fun onAccuracyChanged(s: Sensor?, a: Int) {}

    // ---- kamera ----
    private fun openCamera() {
        if (device != null) return
        val cm = getSystemService(Context.CAMERA_SERVICE) as CameraManager
        try {
            camId = cm.cameraIdList.firstOrNull { cm.getCameraCharacteristics(it).get(CameraCharacteristics.LENS_FACING) == CameraCharacteristics.LENS_FACING_BACK }
                ?: run { fail("Arka kamera bulunamadı."); return }
            val ch = cm.getCameraCharacteristics(camId)
            sensorOrientation = ch.get(CameraCharacteristics.SENSOR_ORIENTATION) ?: 90
            val map = ch.get(CameraCharacteristics.SCALER_STREAM_CONFIGURATION_MAP)!!
            // 4:3, genişliği ≤1920 olan en büyük YUV boyutu (fotoğraflar hem konum hem model için kullanılır)
            imgSize = map.getOutputSizes(ImageFormat.YUV_420_888).filter { it.width <= 1920 && it.width * 3 == it.height * 4 }.maxByOrNull { it.width }
                ?: map.getOutputSizes(ImageFormat.YUV_420_888).filter { it.width <= 1920 }.maxByOrNull { it.width * it.height } ?: Size(1280, 960)
            focusCal = ch.get(CameraCharacteristics.LENS_INFO_FOCUS_DISTANCE_CALIBRATION) ?: 0
            minFocusD = ch.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE) ?: 0f
            hasFlash = ch.get(CameraCharacteristics.FLASH_INFO_AVAILABLE) == true
            computeIntrinsics(ch)
            reader = ImageReader.newInstance(imgSize.width, imgSize.height, ImageFormat.YUV_420_888, 3).apply {
                setOnImageAvailableListener({ r -> onImage(r) }, camHandler)
            }
            @Suppress("MissingPermission")
            cm.openCamera(camId, object : CameraDevice.StateCallback() {
                override fun onOpened(d: CameraDevice) { device = d; startSession(ch) }
                override fun onDisconnected(d: CameraDevice) { d.close(); device = null }
                override fun onError(d: CameraDevice, error: Int) { d.close(); device = null; fail("Kamera hatası: $error") }
            }, camHandler)
        } catch (e: Exception) { fail("Kamera açılamadı: ${e.message}") }
    }

    private fun computeIntrinsics(ch: CameraCharacteristics) {
        val W = imgSize.width; val H = imgSize.height
        val pre = ch.get(CameraCharacteristics.SENSOR_INFO_PRE_CORRECTION_ACTIVE_ARRAY_SIZE)
        val act = ch.get(CameraCharacteristics.SENSOR_INFO_ACTIVE_ARRAY_SIZE)
        val cal = ch.get(CameraCharacteristics.LENS_INTRINSIC_CALIBRATION)
        if (cal != null && cal.size >= 4 && cal[0] > 0 && (act ?: pre) != null) {
            // LENS_INTRINSIC_CALIBRATION düzeltme öncesi dizinin pikselindedir. Bozulma düzeltmesi açık: çıktı düzeltilmiş
            // (iğne deliği modeline uyan) görüntüdür ve etkin diziden kırpılır → merkez, iki dizi arasındaki kayma kadar ötelenir.
            val a = act ?: pre!!; val dx = if (pre != null && act != null) (act.left - pre.left).toFloat() else 0f; val dy = if (pre != null && act != null) (act.top - pre.top).toFloat() else 0f
            intr = CamMath.mapIntrinsics(cal[0], cal[1], cal[2] - dx, cal[3] - dy, a.width(), a.height(), W, H); intrSource = "lens-calibration"
        } else {
            val fl = ch.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)?.firstOrNull() ?: 4.5f
            val phys = ch.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE)
            val px = ch.get(CameraCharacteristics.SENSOR_INFO_PIXEL_ARRAY_SIZE)
            val a = act ?: Rect(0, 0, px?.width ?: W, px?.height ?: H)
            val fArr = if (phys != null && px != null) CamMath.focalPixels(fl, phys.width, px.width) else 0.8f * a.width()
            intr = CamMath.mapIntrinsics(fArr, fArr, a.width() / 2f, a.height() / 2f, a.width(), a.height(), W, H); intrSource = "focal-length"
        }
    }

    private fun startSession(ch: CameraCharacteristics) {
        val d = device ?: return
        val st = texture.surfaceTexture ?: return
        st.setDefaultBufferSize(imgSize.width, imgSize.height)
        val prev = Surface(st); val rs = reader!!.surface
        try {
            @Suppress("DEPRECATION")
            d.createCaptureSession(listOf(prev, rs), object : CameraCaptureSession.StateCallback() {
                override fun onConfigured(s: CameraCaptureSession) {
                    session = s
                    val rb = d.createCaptureRequest(CameraDevice.TEMPLATE_RECORD).apply {
                        addTarget(prev); addTarget(rs)
                        set(CaptureRequest.CONTROL_AF_MODE, CaptureRequest.CONTROL_AF_MODE_CONTINUOUS_VIDEO)
                        // Geometriyi bozan görüntü sabitleme kapalı (iç parametreler sabit kalsın)
                        set(CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE, CaptureRequest.CONTROL_VIDEO_STABILIZATION_MODE_OFF)
                        if (ch.get(CameraCharacteristics.LENS_INFO_AVAILABLE_OPTICAL_STABILIZATION)?.contains(CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_OFF) == true)
                            set(CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE, CaptureRequest.LENS_OPTICAL_STABILIZATION_MODE_OFF)
                        // Mercek bozulması düzeltilsin: konum hesabı ve model iğne deliği kamera varsayar (kenarlarda birkaç piksellik eğrilik
                        // gerçek verideki eşleşmeleri bozar)
                        if (Build.VERSION.SDK_INT >= 28) ch.get(CameraCharacteristics.DISTORTION_CORRECTION_AVAILABLE_MODES)?.let { m ->
                            val want = if (m.contains(CaptureRequest.DISTORTION_CORRECTION_MODE_HIGH_QUALITY)) CaptureRequest.DISTORTION_CORRECTION_MODE_HIGH_QUALITY else if (m.contains(CaptureRequest.DISTORTION_CORRECTION_MODE_FAST)) CaptureRequest.DISTORTION_CORRECTION_MODE_FAST else -1
                            if (want >= 0) { set(CaptureRequest.DISTORTION_CORRECTION_MODE, want); distortion = if (want == CaptureRequest.DISTORTION_CORRECTION_MODE_HIGH_QUALITY) "corrected-hq" else "corrected-fast" }
                        }
                    }
                    request = rb
                    captureCb = object : CameraCaptureSession.CaptureCallback() {
                        override fun onCaptureCompleted(s: CameraCaptureSession, r: CaptureRequest, res: TotalCaptureResult) {
                            res.get(CaptureResult.LENS_FOCUS_DISTANCE)?.let { focusD = it }
                            afState = res.get(CaptureResult.CONTROL_AF_STATE) ?: 0
                            lensState = res.get(CaptureResult.LENS_STATE) ?: 0
                        }
                    }
                    rb.set(CaptureRequest.FLASH_MODE, if (torch) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF)
                    try { s.setRepeatingRequest(rb.build(), captureCb, camHandler) } catch (e: Exception) { fail("Önizleme başlatılamadı: ${e.message}") }
                }
                override fun onConfigureFailed(s: CameraCaptureSession) { fail("Kamera oturumu kurulamadı.") }
            }, camHandler)
        } catch (e: Exception) { fail("Kamera oturumu kurulamadı: ${e.message}") }
    }

    /** Fener: tekrarlanan isteği FLASH_MODE_TORCH ile yeniden kurar (oturum yeniden açılınca da korunur). */
    private fun setTorch(on: Boolean): Boolean {
        if (!hasFlash) { warn.text = "Bu kamerada flaş yok"; return false }
        torch = on
        camHandler.post {
            val s = session; val rb = request ?: return@post
            try { rb.set(CaptureRequest.FLASH_MODE, if (on) CaptureRequest.FLASH_MODE_TORCH else CaptureRequest.FLASH_MODE_OFF); s?.setRepeatingRequest(rb.build(), captureCb, camHandler) } catch (_: Exception) {}
        }
        return true
    }

    private fun closeCamera() {
        try { session?.close() } catch (_: Exception) {}
        session = null
        try { device?.close() } catch (_: Exception) {}
        device = null
        try { reader?.close() } catch (_: Exception) {}
        reader = null
    }

    // ---- her kare: izle, gerekirse anahtar kare ----
    private fun onImage(r: ImageReader) {
        val img = try { r.acquireLatestImage() } catch (_: Exception) { null } ?: return
        img.use {
            if (finishing) return
            if (t0 < 0) t0 = img.timestamp
            val t = (img.timestamp - t0) / 1e9
            val iw = img.width; val ih = img.height
            val yP = img.planes[0]; val uP = img.planes[1]; val vP = img.planes[2]
            val f = max(1, iw / 640)
            val g = FeatureTracker.grayFromY(yP.buffer, yP.rowStride, yP.pixelStride, iw, ih, f)
            val n = try { tracker.track(g.first, g.second, g.third) } catch (_: Exception) { 0 }
            frames++
            val ids = tracker.ids; val xs = tracker.xs; val ys = tracker.ys
            var keyMsg = ""
            if (scanning && keys.length() < policy.maxKeys) {
                val want = policy.want(t, ids, xs, ys, g.second, omega)
                val lensOk = lensState == 0 // mercek hareket etmiyor
                if (!want || !lensOk) sharpGate.reset()
                else {
                    val sharp = ImageOps.sharpness(yP.buffer, iw, ih, yP.rowStride, yP.pixelStride)
                    if (sharpGate.offer(t, sharp)) {
                        policy.accept(t, ids, xs, ys)
                        saveKey(t, iw, ih, sharp, ids, xs, ys, f, yP, uP, vP)
                        keyMsg = "+"
                    }
                }
            }
            overlay.update(ids, xs, ys, g.second, g.third, sensorOrientation)
            val sb = StringBuilder()
            sb.append(if (scanning) "Kayıt" else "Duraklatıldı").append(" · ").append(keys.length()).append(" fotoğraf $keyMsg · ").append(n).append(" izlenen nokta (toplam ${tracker.born})")
            sb.append("\nKayma: %").append(((policy.lastFlow.takeIf { it.isFinite() } ?: 0f) / policy.minFlow * 100).roundToInt().coerceAtMost(999)).append(" (100'de yeni fotoğraf)")
            val fd = focusD
            if (fd > 0.01f) sb.append(" · Odak: ").append(if (focusCal == 0) "%.2f diyoptri (kalibre değil)".format(fd) else "%.0f cm".format(100f / fd))
            if (!grav[0].isNaN()) { val up = CamMath.upInCamera(grav, sensorOrientation); sb.append(" · Eğim: %.0f°".format(Math.toDegrees(kotlin.math.acos(up[1].coerceIn(-1f, 1f).toDouble())))) }
            sb.append("\nYöntem: ARCore yok · konum fotoğraflardaki noktalardan hesaplanacak")
            val w = when {
                omega > policy.maxOmega -> "Çok hızlı dönüyorsun: yavaşla"
                n < 60 && frames > 10 -> "Az nokta: desenli bir yüzeye bak ya da ışığı artır"
                keys.length() >= policy.maxKeys -> "Fotoğraf sınırı doldu (${policy.maxKeys}): Bitir'e bas"
                keys.length() < 8 -> "Nesnenin/odanın çevresinde yavaşça yürü; dönmek yerine yana kay"
                else -> ""
            }
            runOnUiThread { hud.text = sb.toString(); warn.text = w; overlay.invalidate() }
        }
    }

    private fun saveKey(t: Double, iw: Int, ih: Int, sharp: Float, ids: IntArray, xs: FloatArray, ys: FloatArray, f: Int,
                        yP: android.media.Image.Plane, uP: android.media.Image.Plane, vP: android.media.Image.Plane) {
        val nv21 = ImageOps.toNV21(iw, ih, yP.buffer, yP.rowStride, yP.pixelStride, uP.buffer, vP.buffer, uP.rowStride, uP.pixelStride)
        val idx = keys.length() + 1
        val name = "keys/k%05d.jpg".format(idx)
        val oi = JSONArray(); val ou = JSONArray(); val ov = JSONArray()
        // izleyici küçültülmüş görüntüde (piksel merkezi i+0.5) çalışır → tam çözünürlüğe ölçekle
        for (k in ids.indices) { oi.put(ids[k]); ou.put(Math.round(xs[k] * f * 100) / 100.0); ov.put(Math.round(ys[k] * f * 100) / 100.0) }
        val entry = JSONObject().apply {
            put("frame", frames); put("file", name); put("W", iw); put("H", ih)
            put("fx", intr[0].toDouble()); put("fy", intr[1].toDouble()); put("cx", intr[2].toDouble()); put("cy", intr[3].toDouble())
            put("sharp", sharp.toDouble()); put("t", t); put("omega", omega.toDouble())
            if (focusD.isFinite()) put("focusD", focusD.toDouble())
            if (!grav[0].isNaN()) put("up", JSONArray(CamMath.upInCamera(grav, sensorOrientation).map { it.toDouble() }))
            put("obs", JSONObject().apply { put("id", oi); put("u", ou); put("v", ov) })
        }
        keys.put(entry)
        pendingJpeg++
        io.execute {
            try {
                val bo = ByteArrayOutputStream()
                YuvImage(nv21, ImageFormat.NV21, iw, ih, null).compressToJpeg(Rect(0, 0, iw, ih), 92, bo)
                File(dir, name).writeBytes(bo.toByteArray()); bytes += bo.size()
            } finally { pendingJpeg-- }
        }
    }

    private fun finishScan() {
        if (finishing) return
        finishing = true; scanning = false
        warn.text = "Kaydediliyor…"
        camHandler.post {
            closeCamera()
            io.execute {
                val meta = JSONObject().apply {
                    put("format", "roomscan3d-native"); put("version", 1); put("mode", "sfm")
                    put("device", JSONObject().apply { put("manufacturer", Build.MANUFACTURER); put("model", Build.MODEL); put("sdk", Build.VERSION.SDK_INT) })
                    put("camera", JSONObject().apply {
                        put("id", camId); put("sensorOrientation", sensorOrientation); put("intrinsics", intrSource); put("distortion", distortion)
                        put("focusCalibration", when (focusCal) { 2 -> "calibrated"; 1 -> "approximate"; else -> "uncalibrated" })
                        put("minFocusDiopters", minFocusD.toDouble())
                    })
                    put("image", JSONObject().apply { put("W", imgSize.width); put("H", imgSize.height); put("fx", intr[0].toDouble()); put("fy", intr[1].toDouble()); put("cx", intr[2].toDouble()); put("cy", intr[3].toDouble()) })
                    put("frames", frames); put("keys", keys.length()); put("bytes", bytes)
                    put("tracker", JSONObject().apply { put("frames", tracker.frames); put("points", tracker.born); put("scale", "full-res pixels, center i+0.5") })
                    put("created", SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss", Locale.US).format(Date()))
                }
                File(dir, "keys.json").writeText(keys.toString())
                File(dir, "meta.json").writeText(meta.toString(1))
                runOnUiThread {
                    if (keys.length() < 6) { fail("Yeterli fotoğraf toplanamadı (${keys.length()}). Daha uzun ve yavaş tara."); return@runOnUiThread }
                    setResult(RESULT_OK, Intent().putExtra("scan", dir.name)); finish()
                }
            }
        }
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() { finishScan() }

    /** İzlenen noktaları önizlemenin üstüne çizer (kimliğe göre renk; aynı nokta her karede aynı renk). */
    class PointsView(c: Context) : View(c) {
        private val p = Paint().apply { isAntiAlias = true; style = Paint.Style.FILL }
        @Volatile private var pts = FloatArray(0)
        @Volatile private var cols = IntArray(0)
        fun update(ids: IntArray, xs: FloatArray, ys: FloatArray, w: Int, h: Int, so: Int) {
            val vw = width.toFloat(); val vh = height.toFloat(); if (vw <= 0) return
            val a = FloatArray(ids.size * 2); val c = IntArray(ids.size)
            for (k in ids.indices) {
                val u = xs[k] / w; val v = ys[k] / h // sensör görüntüsü (yatay) → dik ekran
                when (so) {
                    270 -> { a[k * 2] = v * vw; a[k * 2 + 1] = (1 - u) * vh }
                    0 -> { a[k * 2] = u * vw; a[k * 2 + 1] = v * vh }
                    180 -> { a[k * 2] = (1 - u) * vw; a[k * 2 + 1] = (1 - v) * vh }
                    else -> { a[k * 2] = (1 - v) * vw; a[k * 2 + 1] = u * vh }
                }
                c[k] = Color.HSVToColor(floatArrayOf((ids[k] * 137.508f) % 360f, 0.8f, 1f))
            }
            pts = a; cols = c
        }
        override fun onDraw(cv: Canvas) {
            val a = pts; val c = cols
            for (k in c.indices) { p.color = c[k]; cv.drawCircle(a[k * 2], a[k * 2 + 1], 5f, p) }
        }
    }
}
