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
import android.net.Uri
import android.os.Bundle
import android.util.Base64
import android.view.Gravity
import android.view.Surface
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.Button
import android.widget.FrameLayout
import android.widget.LinearLayout
import android.widget.TextView
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebMessage
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import com.google.ar.core.ArCoreApk
import com.google.ar.core.Camera
import com.google.ar.core.Config
import com.google.ar.core.Frame
import com.google.ar.core.Plane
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
 *
 * "room" (sanal oda) modunda ayrıca:
 *  - yoğun derinlik (ARCore AUTOMATIC): ham derinliğin boş/güvensiz pikselleri düzgünleştirilmiş derinlikle,
 *    düşük ağırlıkla doldurulur → algılanan yüzey çok daha fazla
 *  - ekranın altındaki pencerede (live.html) canlı sanal oda: kareler oraya da gider; RoomTracker telefonu
 *    o ana kadar kurulan odaya hizalar (küçük sapma yok sayılır, sıçrama düzeltilir, kaybolunca yeniden bulunur)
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
    private val planeR = PlaneRenderer()
    private val io = Executors.newSingleThreadExecutor()
    // nesne modu: kimlikli nokta takibi her karede ayrı iş parçacığında (meşgulse ara kare atlanır, anahtar kare atlanmaz)
    private val trackExec = Executors.newSingleThreadExecutor()
    private val tracker = FeatureTracker()
    private val trackBusy = java.util.concurrent.atomic.AtomicInteger(0)
    private val keyObs = java.util.concurrent.ConcurrentHashMap<Int, JSONObject>()
    @Volatile private var trackCount = 0

    private lateinit var dir: File
    private var out: BufferedOutputStream? = null
    private var bytes = 0L
    private var frames = 0
    private val keys = JSONArray()
    private var policy = KeyframePolicy()
    private val orbit = OrbitCoverage()
    private val sharpGate = SharpGate()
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
    private var mode = "normal"
    private val room get() = mode == "room"
    private val objectMode get() = mode == "object"
    private var live: WebView? = null
    @Volatile private var liveReady = false
    @Volatile private var liveState = ""
    @Volatile private var liveLost = 0
    @Volatile private var liveInfo = ""
    private var resumeBtn: Button? = null

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        mode = intent.getStringExtra("mode") ?: "normal"
        // nesne modu: sık ve keskin fotoğraf (her ~3 cm ya da 4°), en çok 200; noktalar yalnızca konum için
        if (objectMode) policy = KeyframePolicy(minMove = 0.03f, minAngleCos = 0.99756f, minIntervalS = 0.2, maxKeys = 200)
        val id = (if (room) "oda_" else if (objectMode) "nesne_" else "tarama_") + SimpleDateFormat("yyyy-MM-dd_HH-mm-ss", Locale.US).format(Date())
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
        val clearBtn = Button(this).apply { text = "Noktaları sil"; setOnClickListener { glView.queueEvent { cloud.clear() } } }
        val finishBtn = Button(this).apply { text = "Bitir"; setOnClickListener { finishScan() } }
        // flaş (fener): ARCore oturumunun yapılandırmasıyla; karanlık ortamda nokta izlemeye ve renge yardımcı olur
        bar.addView(FlashButton(this) { want ->
            val ss = session ?: return@FlashButton false
            glView.queueEvent { try { val c = ss.config; c.flashMode = if (want) Config.FlashMode.TORCH else Config.FlashMode.OFF; ss.configure(c) } catch (_: Exception) {} }
            true
        }, LinearLayout.LayoutParams(ViewGroup.LayoutParams.WRAP_CONTENT, ViewGroup.LayoutParams.WRAP_CONTENT).apply { rightMargin = 12 })
        bar.addView(pauseBtn); bar.addView(clearBtn); bar.addView(finishBtn)
        if (!objectMode) bar.addView(Button(this).apply { text = "Yüzeyler: açık"; setOnClickListener { showPlanes = !showPlanes; text = if (showPlanes) "Yüzeyler: açık" else "Yüzeyler: kapalı" } })
        if (room) {
            resumeBtn = Button(this).apply { text = "Yeni bölge"; visibility = android.view.View.GONE; setOnClickListener { live?.evaluateJavascript("liveResume()", null); visibility = android.view.View.GONE } }
            bar.addView(resumeBtn)
            // Canlı sanal oda penceresi: ekranın alt üçte biri, düğmelerin üstünde
            val loader = WebViewAssetLoader.Builder().addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this)).build()
            live = WebView(this).apply {
                settings.javaScriptEnabled = true; settings.domStorageEnabled = true; settings.allowFileAccess = false
                webChromeClient = WebChromeClient()
                webViewClient = object : WebViewClient() {
                    override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? = loader.shouldInterceptRequest(request.url)
                }
                addJavascriptInterface(LiveBridge(), "RoomScanLive")
                setBackgroundColor(0xFF0B0D12.toInt())
                loadUrl("https://appassets.androidplatform.net/assets/www/live.html")
            }
            val lp = FrameLayout.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, (resources.displayMetrics.heightPixels * 0.32).toInt(), Gravity.BOTTOM)
            lp.bottomMargin = (resources.displayMetrics.density * 76).toInt(); lp.leftMargin = 16; lp.rightMargin = 16
            root.addView(live, lp)
        }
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
                    // AUTOMATIC kipinde hem ham derinlik + güven hem de yoğun derinlik alınır (ARCore belgesi). Ham derinlik
                    // dokusuz yüzeyde (beyaz duvar) güven 0 verir; o pikseller yoğun derinlikle doldurulur → her iki kipte de
                    s.isDepthModeSupported(Config.DepthMode.AUTOMATIC) -> { cfg.depthMode = Config.DepthMode.AUTOMATIC; "automatic+raw" }
                    s.isDepthModeSupported(Config.DepthMode.RAW_DEPTH_ONLY) -> { cfg.depthMode = Config.DepthMode.RAW_DEPTH_ONLY; "raw" }
                    s.isDepthModeSupported(Config.DepthMode.AUTOMATIC) -> { cfg.depthMode = Config.DepthMode.AUTOMATIC; "automatic" }
                    else -> ""
                }
                if (depthModeName.isEmpty()) { fail("Bu cihaz ARCore Depth API'yi desteklemiyor."); return }
                cfg.focusMode = Config.FocusMode.AUTO
                cfg.updateMode = Config.UpdateMode.LATEST_CAMERA_IMAGE
                cfg.lightEstimationMode = Config.LightEstimationMode.DISABLED
                // nesne modunda masa/zemin yüzeyini ARCore'un kendisi de bulsun (nesneyi masadan ayırmak için)
                cfg.planeFindingMode = if (objectMode) Config.PlaneFindingMode.HORIZONTAL else Config.PlaneFindingMode.HORIZONTAL_AND_VERTICAL // oda: zemin, masa, tavan ve duvar düzlemlerini ARCore da tanısın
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
        live?.destroy(); live = null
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
        bg.create(); cloud.create(); planeR.create()
    }

    override fun onSurfaceChanged(gl: GL10?, width: Int, height: Int) {
        GLES20.glViewport(0, 0, width, height); viewW = width; viewH = height
        val rot = if (Build.VERSION.SDK_INT >= 30) display?.rotation ?: Surface.ROTATION_0 else @Suppress("DEPRECATION") windowManager.defaultDisplay.rotation
        session?.setDisplayGeometry(rot, width, height)
    }

    private val proj = FloatArray(16); private val view = FloatArray(16); private val mvp = FloatArray(16) // kare başına yeniden ayrılmaz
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
            // hata kalıcı tutulur ve ekranda gösterilir (eskiden bir sonraki karede siliniyordu, görünmüyordu)
            if (scanning && !finishing) try { process(frame, cam) } catch (e: Exception) { diag[D_ERR]++; lastErr = "${e.javaClass.simpleName}: ${e.message ?: ""} @ ${e.stackTrace.firstOrNull()?.let { "${it.fileName}:${it.lineNumber}" } ?: ""}" }
            cam.getProjectionMatrix(proj, 0, 0.05f, 50f); cam.getViewMatrix(view, 0)
            Matrix.multiplyMM(mvp, 0, proj, 0, view, 0)
            if (!objectMode) {
                if (hudTick % 15 == 0 || planeList.isEmpty()) updatePlanes(s, cam)
                if (showPlanes) planeR.draw(planeList, mvp)
            }
            cloud.draw(mvp, viewH * 0.006f)
        }
        if (++hudTick % 10 == 0) runOnUiThread { updateHud() }
    }

    // ---- Zemin tanıma: ARCore düzlemleri (oda modları) ----
    @Volatile private var planeList: List<Pair<Plane, Int>> = emptyList()
    @Volatile private var floorY = Float.NaN
    @Volatile private var floorArea = 0f
    @Volatile private var camAboveFloor = Float.NaN
    @Volatile private var nWalls = 0
    @Volatile private var nTables = 0
    @Volatile private var ceilingSeen = false
    @Volatile private var planeJson = JSONArray()
    @Volatile private var showPlanes = true

    private fun polyArea(p: Plane): Float {
        val poly = p.polygon ?: return 0f; val n = poly.limit() / 2; if (n < 3) return 0f
        var a = 0f; for (i in 0 until n) { val j = (i + 1) % n; a += poly.get(i * 2) * poly.get(j * 2 + 1) - poly.get(j * 2) * poly.get(i * 2 + 1) }
        return kotlin.math.abs(a) / 2
    }

    /** Düzlemleri sınıflandır: zemin = kameranın en az 40 cm altındaki en alçak büyük yatay yüzey (±10 cm kümesi). */
    private fun updatePlanes(s: Session, cam: Camera) {
        val camY = cam.pose.ty()
        val all = s.getAllTrackables(Plane::class.java).filter { it.trackingState == TrackingState.TRACKING && it.subsumedBy == null }
        val ups = all.filter { it.type == Plane.Type.HORIZONTAL_UPWARD_FACING }.map { it to polyArea(it) }
        val floorCands = ups.filter { it.second >= 0.3f && it.first.centerPose.ty() < camY - 0.4f }
        val lowest = floorCands.minOfOrNull { it.first.centerPose.ty() }
        val floorSet = if (lowest == null) emptyList() else floorCands.filter { it.first.centerPose.ty() < lowest + 0.1f }
        var fa = 0f; var fy = 0f; for ((p, a) in floorSet) { fa += a; fy += a * p.centerPose.ty() }
        val out = ArrayList<Pair<Plane, Int>>(); val js = JSONArray()
        var walls = 0; var tables = 0; var ceil = false
        for (p in all) {
            val a = polyArea(p)
            val kind = when (p.type) {
                Plane.Type.HORIZONTAL_UPWARD_FACING -> if (floorSet.any { it.first == p }) 0 else { if (a >= 0.1f) tables++; 1 }
                Plane.Type.HORIZONTAL_DOWNWARD_FACING -> { ceil = true; 2 }
                else -> { if (a >= 0.3f) walls++; 3 }
            }
            out.add(p to kind)
            // kayıt: dünya koordinatlarında düzlem (merkez, normal, alan, çokgen)
            val pose = p.centerPose; val poly = p.polygon; val n = (poly?.limit() ?: 0) / 2
            val pts = JSONArray(); val step = maxOf(1, n / 32)
            if (poly != null) for (i in 0 until n step step) { val w = pose.transformPoint(floatArrayOf(poly.get(i * 2), 0f, poly.get(i * 2 + 1))); pts.put(JSONArray(listOf(w[0].toDouble(), w[1].toDouble(), w[2].toDouble()))) }
            val ny = pose.getTransformedAxis(1, 1f)
            js.put(JSONObject().apply {
                put("type", when (p.type) { Plane.Type.HORIZONTAL_UPWARD_FACING -> "up"; Plane.Type.HORIZONTAL_DOWNWARD_FACING -> "down"; else -> "vertical" })
                put("floor", kind == 0); put("y", pose.ty().toDouble()); put("area", a.toDouble())
                put("center", JSONArray(listOf(pose.tx().toDouble(), pose.ty().toDouble(), pose.tz().toDouble())))
                put("normal", JSONArray(listOf(ny[0].toDouble(), ny[1].toDouble(), ny[2].toDouble())))
                put("polygon", pts)
            })
        }
        planeList = out; planeJson = js; nWalls = walls; nTables = tables; ceilingSeen = ceil
        if (fa > 0f) { floorY = fy / fa; floorArea = fa; camAboveFloor = camY - floorY } else camAboveFloor = Float.NaN
    }

    private fun updateHud() {
        val fd = if (lastFocusD > 0) focus.distance(lastFocusD) else Float.NaN
        val sb = StringBuilder()
        sb.append("${if (scanning) "Kayıt" else "Duraklatıldı"} · $frames kare · ${policy.count} foto · ${"%.0f".format(bytes / 1048576.0)} MB\n")
        sb.append("Derinlik (merkez): ${fmtM(lastCenter)}")
        sb.append("   Odak: ${if (lastFocusD > 0) "%.2f D".format(lastFocusD) else "—"}")
        if (!fd.isNaN()) sb.append(" → ${fmtM(fd)} (sapma ±${(focus.medRelErr * 100).roundToInt()}%, ${focus.samples} örnek)")
        else sb.append(" (kalibrasyon: ${focus.samples}/12 örnek)")
        if (room) sb.append("\nSanal oda: ${when (liveState) { "ok" -> "takipte"; "pending" -> "fark doğrulanıyor"; "lost" -> "KONUM KAYBOLDU"; "init" -> "oda kuruluyor"; else -> "hazırlanıyor" }} $liveInfo · ${cloud.size} nokta")
        else if (objectMode) {
            val c = orbit.center
            if (c == null) sb.append("\nNesneyi ekranın ortasına al (0,2–2,5 m)")
            else sb.append("\nİzlenen nokta: $trackCount (kimlikli, toplam ${tracker.born}) · Nesne çevresi: %${(orbit.total() * 100).roundToInt()} · alt %${(orbit.ringFraction(0) * 100).roundToInt()} · orta %${(orbit.ringFraction(1) * 100).roundToInt()} · üst %${(orbit.ringFraction(2) * 100).roundToInt()} · uzaklık ${fmtM(orbit.distance(lastRecPose ?: FloatArray(16)))}")
        }
        else sb.append("\n${cloud.size} doğrulanmış nokta (${cloud.map.count - cloud.size} aday, ${cloud.map.removed} boşlukta kalan silindi)")
        if (!objectMode) {
            sb.append(if (floorY.isNaN()) "\nZemin aranıyor: telefonu biraz aşağı eğ"
                else "\nZemin tanındı: ${"%.1f".format(floorArea)} m² · telefon zeminden ${fmtM(camAboveFloor)} yukarıda")
            sb.append(" · duvar düzlemi $nWalls" + (if (nTables > 0) " · masa/yüzey $nTables" else "") + (if (ceilingSeen) " · tavan görüldü" else ""))
        }
        if (scanning && frames == 0) {
            sb.append("\nTanı (kip ${depthModeName.ifEmpty { "?" }}): ham derinlik yok ${diag[D_NORAW]} · aynı derinlik ${diag[D_STALE]} · hızlı ${diag[D_FAST]} · hareketsiz ${diag[D_STILL]} · güven yok ${diag[D_NOCONF]} · hata ${diag[D_ERR]} · renk yok ${diag[D_NOCOLOR]} · kenar rampası ${diag[D_RAMP]}")
        }
        if (lastErr.isNotEmpty() && (frames == 0 || diag[D_ERR] > 0)) sb.append("\nHata: $lastErr")
        hud.text = sb.toString()
        resumeBtn?.visibility = if (liveState == "lost" && liveLost > 25) android.view.View.VISIBLE else android.view.View.GONE
        warn.text = when {
            trackMsg.isNotEmpty() -> trackMsg
            room && liveState == "lost" -> "Konum kayboldu: telefonu daha önce taradığın bir duvara çevir"
            objectMode && omega > 0.6f -> "Yavaş: nesne modunda fotoğraflar keskin olmalı"
            objectMode && orbit.center != null && policy.count >= 200 -> "Fotoğraf sınırı (200) doldu: Bitir'e bas"
            objectMode && orbit.center != null && orbit.total() > 0.85f -> "Çevre tamam: istersen Bitir'e bas"
            omega > 1.2f -> "Çok hızlı. Daha yavaş dön"
            else -> ""
        }
    }

    private fun fmtM(v: Float) = if (v.isNaN()) "—" else "%.2f m".format(v)

    // ---------------- Kayıt ----------------
    // ---- Nesne modu: kimlikli nokta takibi (her kamera karesi; FIFO tek iş parçacığı) ----
    private var lastGray: Triple<FloatArray, Int, Int>? = null
    private var lastGrayT = -1.0
    private var lastGrayF = 1
    private var trackedT = -1.0
    /** Nesnenin altındaki yukarı bakan yatay yüzey (ARCore düzlemi): masanın yüksekliği. */
    @Volatile private var supportY = Float.NaN
    @Volatile private var supportArea = 0f
    private fun findSupport() {
        val c = orbit.center ?: return
        val s = session ?: return
        var bestY = Float.NaN; var bestA = 0f
        for (p in s.getAllTrackables(Plane::class.java)) {
            if (p.trackingState != TrackingState.TRACKING || p.type != Plane.Type.HORIZONTAL_UPWARD_FACING || p.subsumedBy != null) continue
            val y = p.centerPose.ty(); if (y > c[1] + 0.01f || y < c[1] - 0.6f) continue
            val probe = com.google.ar.core.Pose.makeTranslation(c[0], y, c[2])
            val a = p.extentX * p.extentZ
            if (!p.isPoseInPolygon(probe) && a < 0.25f) continue
            if (a > bestA) { bestA = a; bestY = y }
        }
        if (!bestY.isNaN()) { supportY = bestY; supportArea = bestA }
    }

    private fun trackFrame(frame: Frame, t: Double) {
        try {
            frame.acquireCameraImage().use { img ->
                val yP = img.planes[0]; val f = max(1, img.width / 640)
                lastGray = FeatureTracker.grayFromY(yP.buffer, yP.rowStride, yP.pixelStride, img.width, img.height, f); lastGrayT = t; lastGrayF = f
            }
        } catch (_: Exception) { return }
        if (trackBusy.get() < 2) submitTrack(t)
    }
    private fun submitTrack(t: Double) {
        val g = lastGray ?: return; if (lastGrayT != t) return
        trackBusy.incrementAndGet(); trackedT = t
        trackExec.execute { try { trackCount = tracker.track(g.first, g.second, g.third) } catch (_: Exception) {} finally { trackBusy.decrementAndGet() } }
    }
    private fun saveKeyObs(keyIdx: Int, t: Double) {
        if (trackedT != t) submitTrack(t) // meşgul olduğu için atlanmışsa anahtar kare yine izlenir
        if (trackedT != t) return
        val f = lastGrayF
        trackExec.execute { // FIFO: bu karenin takibinden hemen sonra çalışır
            val ids = JSONArray(); val us = JSONArray(); val vs = JSONArray()
            for (k in tracker.ids.indices) { ids.put(tracker.ids[k]); us.put(Math.round(tracker.xs[k] * f * 100) / 100.0); vs.put(Math.round(tracker.ys[k] * f * 100) / 100.0) }
            keyObs[keyIdx] = JSONObject().apply { put("id", ids); put("u", us); put("v", vs) }
        }
    }

    private fun process(frame: Frame, cam: Camera) {
        val t = frame.timestamp / 1e9
        val pose = FloatArray(16); cam.pose.toMatrix(pose, 0)
        prevPose?.let { omega = motion(it, pose, t - prevT).first }
        prevPose = pose; prevT = t
        if (objectMode && scanning) { trackFrame(frame, t); if (frames % 30 == 0) findSupport() }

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

        // Ham derinlik; yoksa (yoğun kipte) ARCore'un yoğun derinliği. Atlanan her karenin nedeni sayılır (ekranda tanı).
        var dense = false
        var depthImg: Image? = try { frame.acquireRawDepthImage16Bits() }
            catch (e: NotYetAvailableException) { diag[D_NORAW]++; null }
            catch (e: Exception) { diag[D_ERR]++; lastErr = "ham derinlik: ${e.javaClass.simpleName} ${e.message ?: ""}"; null }
        if (depthImg == null && depthModeName.startsWith("automatic")) {
            depthImg = try { frame.acquireDepthImage16Bits() } catch (_: Exception) { null }
            dense = depthImg != null
        }
        if (depthImg == null) return
        try {
            // Aynı derinlik görüntüsü bir daha yazılmaz (ARCore belgesi: zaman damgası öncekiyle aynıysa yeni veri yoktur).
            // Görüntü bu kareye hizalı verilir (yeni değilse ARCore cihaz hareketine göre bu kareye yeniden yansıtır);
            // ARCore'un raw_depth örneği de noktaları o karenin kamera pozuyla yerleştirir → güncel poz kullanılır.
            if (depthImg.timestamp == lastDepthTs) { diag[D_STALE]++; return }
            lastDepthTs = depthImg.timestamp
            val dpose = pose
            if (omega > 2.0f) { diag[D_FAST]++; return } // çok hızlı dönüş (~115°/sn)
            // Hareketsizken aynı görüntüyü tekrar tekrar yazma: 2 cm, 2° ya da 0,15 sn
            lastRecPose?.let { lp ->
                val (ang, _) = motion(lp, dpose, 1.0)
                val mv = kotlin.math.sqrt((dpose[12] - lp[12]) * (dpose[12] - lp[12]) + (dpose[13] - lp[13]) * (dpose[13] - lp[13]) + (dpose[14] - lp[14]) * (dpose[14] - lp[14]))
                if (mv < 0.02f && ang < 0.035f && t - lastRecT < 0.15) { diag[D_STILL]++; return }
            }
            val confImg = if (dense) null else try { frame.acquireRawDepthConfidenceImage() } catch (_: Exception) { diag[D_NOCONF]++; null }
            val full = if (!dense && depthModeName == "automatic+raw") try { frame.acquireDepthImage16Bits() } catch (_: Exception) { null } else null
            try { record(frame, cam, t, dpose, depthImg, confImg, lensState, afState, full, dense) }
            finally { full?.close(); confImg?.close() }
        } finally { depthImg.close() }
    }


    // Tanı sayaçları: kayıt neden ilerlemiyor?
    private val diag = IntArray(8)
    private val D_NORAW = 0; private val D_STALE = 1; private val D_FAST = 2; private val D_STILL = 3; private val D_NOCONF = 4; private val D_ERR = 5; private val D_RAMP = 6; private val D_NOCOLOR = 7
    @Volatile private var lastErr = ""

    private fun record(frame: Frame, cam: Camera, t: Double, pose: FloatArray, depthImg: Image, confImg: Image?, lensState: Int, afState: Int, full: Image? = null, dense: Boolean = false) {
        val W = depthImg.width; val H = depthImg.height
        val dp = depthImg.planes[0]
        val depth = ShortArray(W * H)
        ImageOps.copyPlane16(dp.buffer, dp.rowStride, dp.pixelStride, W, H, depth) // toplu kopya (piksel başına çağrı yok)
        val conf = ByteArray(W * H)
        if (confImg != null && confImg.width == W && confImg.height == H) {
            val cp = confImg.planes[0]; ImageOps.copyPlane8(cp.buffer, cp.rowStride, cp.pixelStride, W, H, conf)
        } else {
            // güven görüntüsü yok (yoğun derinlik ya da cihaz vermiyor): geçerli piksellere orta güven
            val q: Byte = if (dense) 120 else (200).toByte()
            for (i in 0 until W * H) if (depth[i].toInt() != 0) conf[i] = q
        }
        // Derinlik görüntüsü GPU doku görüntüsüyle hizalı: doku iç parametreleri derinlik çözünürlüğüne ölçeklenir
        val ti = cam.textureIntrinsics
        val tdim = ti.imageDimensions; val tf = ti.focalLength; val tp = ti.principalPoint
        val sx = W.toFloat() / tdim[0]; val sy = H.toFloat() / tdim[1]
        val fx = tf[0] * sx; val fy = tf[1] * sy; val cx = tp[0] * sx; val cy = tp[1] * sy

        // Ham derinliğin boş ya da güvensiz pikselleri (dokusuz yüzey) ARCore'un yoğun derinliğiyle doldurulur (güven 50 →
        // düşük ağırlık). Yoğun derinlik nesne kenarlarında ön ve arka yüzey arasında yumuşak bir RAMPA çizer: bu rampalar
        // odada havada duran eğik "perde" yüzeyler üretiyordu → bakışa neredeyse paralel (>75°) eğimli dolgu atılır.
        // Kayda HAM derinlik ve yoğun derinlik ayrı ayrı yazılır (birleştirmeyi web tarafı yapar: kurallar ya da sinir ağı).
        // Ekrandaki canlı noktalar ve merkez mesafesi için birleşik kopya burada kurallarla üretilir.
        var denseRec: ShortArray? = null
        var depthLive = depth; var confLive = conf
        if (full != null && full.width == W && full.height == H) {
            val fp = full.planes[0]
            val dense = ShortArray(W * H); ImageOps.copyPlane16(fp.buffer, fp.rowStride, fp.pixelStride, W, H, dense)
            denseRec = dense
            depthLive = depth.copyOf(); confLive = conf.copyOf()
            diag[D_RAMP] += DepthFill.fill(depthLive, confLive, dense, W, H, fx, fy)
        }

        val center = ImageOps.centerDepth(depthLive, confLive, W, H)
        lastCenter = center
        if (objectMode) orbit.setCenterFrom(pose, center)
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
                // Fotoğraf: durmayı beklemeden her yeni bakış açısında; bulanıklık keskinlik kapısıyla elenir
                val afOk = afState != 3 // etkin odak taraması sürmüyor
                val lensOk = lensState <= 0
                val novel = omega < 1.0f && afOk && lensOk && policy.isNovel(t, pose)
                if (!novel) sharpGate.reset()
                val sharp = if (novel) ImageOps.sharpness(y, iw, ih, yP.rowStride, yP.pixelStride) else 0f
                if (novel && sharpGate.offer(t, sharp)) {
                    val nv21 = ImageOps.toNV21(iw, ih, y, yP.rowStride, yP.pixelStride, u, v, uP.rowStride, uP.pixelStride)
                    policy.accept(t, pose)
                    if (objectMode) orbit.add(pose)
                    val idx = keys.length() + 1
                    val name = "keys/k%05d.jpg".format(idx)
                    val entry = JSONObject().apply {
                        put("frame", frames); put("file", name); put("W", iw); put("H", ih)
                        put("fx", ifl[0].toDouble()); put("fy", ifl[1].toDouble()); put("cx", ipp[0].toDouble()); put("cy", ipp[1].toDouble())
                        put("sharp", sharp.toDouble()); put("focusD", lastFocusD.toDouble()); put("t", t)
                        if (!center.isNaN()) put("centerDepth", center.toDouble())
                        put("pose", JSONArray(pose.map { it.toDouble() }))
                        if (objectMode) orbit.center?.let { c -> put("objectCenter", JSONArray(c.map { it.toDouble() })) }
                    }
                    keys.put(entry)
                    if (imageIntr == null) imageIntr = JSONObject().apply { put("W", iw); put("H", ih); put("fx", ifl[0].toDouble()); put("fy", ifl[1].toDouble()); put("cx", ipp[0].toDouble()); put("cy", ipp[1].toDouble()) }
                    keyJob = {
                        val bo = ByteArrayOutputStream()
                        YuvImage(nv21, ImageFormat.NV21, iw, ih, null).compressToJpeg(Rect(0, 0, iw, ih), 92, bo)
                        File(dir, name).writeBytes(bo.toByteArray()); bytes += bo.size()
                    }
                }
                // nesne modu: bu anahtar karede izlenen noktalar (kimlik, konum) kaydedilir
                if (objectMode && keyJob != null) saveKeyObs(keys.length() - 1, t)
            }
        } catch (_: NotYetAvailableException) { diag[D_NOCOLOR]++ } catch (_: Exception) { diag[D_NOCOLOR]++ }
        // Kamera görüntüsü alınamazsa renk tamamen 0 kalır: web tarafı bunu "renk yok" sayar (siyah karelerle boyamaz)

        val rec = RecordFormat.Frame(t, pose, W, H, fx, fy, cx, cy, CW, CH, lastFocusD, lensState, afState, center, depth, conf, rgb, denseRec)
        if (firstFrameDims == null) firstFrameDims = intArrayOf(W, H)
        frames++
        lastRecPose = pose; lastRecT = t
        val enc = RecordFormat.encode(rec)
        io.execute { out?.write(enc); bytes += enc.size }
        // canlı sanal oda: pencere hazırsa kareyi oraya da gönder (meşgulse atla: kayıt eksiksiz, canlı görünüm seyrekleşir)
        if (room && liveReady) {
            liveReady = false
            io.execute {
                val b64 = Base64.encodeToString(enc, Base64.NO_WRAP)
                runOnUiThread { try { live?.postWebMessage(WebMessage(b64), Uri.parse("*")) } catch (_: Exception) { liveReady = true } }
            }
        }
        keyJob?.let { io.execute(it) }

        // Ekrandaki noktalar: çok açıdan doğrulanan harita (havada asılı kalan ölçümler silinir; PointMap.kt)
        cloud.map.observe(depthLive, confLive, W, H, fx, fy, cx, cy, pose)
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
                put("format", "roomscan3d-native"); put("version", 1); put("mode", mode)
                if (objectMode) orbit.center?.let { c -> put("objectCenter", JSONArray(c.map { it.toDouble() })); put("orbitCoverage", orbit.total().toDouble()) }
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
            if (!objectMode && planeJson.length() > 0) meta.put("arPlanes", planeJson)
            if (objectMode) {
                trackExec.shutdown(); try { trackExec.awaitTermination(5, java.util.concurrent.TimeUnit.SECONDS) } catch (_: Exception) {}
                for (k in 0 until keys.length()) keyObs[k]?.let { keys.getJSONObject(k).put("obs", it) }
                if (!supportY.isNaN()) meta.put("supportPlane", JSONObject().apply { put("y", supportY.toDouble()); put("area", supportArea.toDouble()); put("source", "arcore") })
                meta.put("tracker", JSONObject().apply { put("frames", tracker.frames); put("points", tracker.born); put("scale", "full-res pixels, center i+0.5") })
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

    /** live.html → yerel: sonraki kareyi iste, takip durumunu bildir */
    inner class LiveBridge {
        @JavascriptInterface fun ready() { liveReady = true }
        @JavascriptInterface fun status(json: String) {
            try {
                val o = JSONObject(json); liveState = o.optString("state"); liveLost = o.optInt("lost")
                val st = o.optJSONObject("stats")
                if (st != null) liveInfo = "· ${st.optInt("corrections")} düzeltme · ${st.optInt("relocs")} yeniden bulma"
            } catch (_: Exception) {}
        }
    }
}
