package com.roomscan3d

import android.app.Activity
import android.content.ContentValues
import android.content.Intent
import android.os.Build
import android.os.Bundle
import android.os.Environment
import android.provider.MediaStore
import android.util.Base64
import android.webkit.JavascriptInterface
import android.webkit.WebChromeClient
import android.webkit.WebResourceRequest
import android.webkit.WebResourceResponse
import android.webkit.WebView
import android.webkit.WebViewClient
import androidx.webkit.WebViewAssetLoader
import com.google.ar.core.ArCoreApk
import com.google.ar.core.Session
import org.json.JSONArray
import org.json.JSONObject
import java.io.File
import java.io.FileOutputStream
import java.io.OutputStream

/**
 * Uygulama kabuğu: arayüz, işleme ve görüntüleyici tarayıcı sürümüyle aynı web dosyalarıdır (assets/www).
 * Tarama yerel ScanActivity'de yapılır; kayıt https://appassets.androidplatform.net/scans/<ad>/ üzerinden
 * web tarafına verilir. İndirilen dosyalar telefonun İndirilenler klasörüne yazılır.
 */
class MainActivity : Activity() {
    private lateinit var web: WebView
    private val scansDir by lazy { File(filesDir, "scans").apply { mkdirs() } }
    private val saves = HashMap<Int, Pair<OutputStream, String>>()
    private var saveId = 0

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        val loader = WebViewAssetLoader.Builder()
            .addPathHandler("/assets/", WebViewAssetLoader.AssetsPathHandler(this))
            .addPathHandler("/scans/", WebViewAssetLoader.InternalStoragePathHandler(this, scansDir))
            .build()
        web = WebView(this)
        web.settings.javaScriptEnabled = true
        web.settings.domStorageEnabled = true
        web.settings.allowFileAccess = false
        web.webChromeClient = WebChromeClient()
        web.webViewClient = object : WebViewClient() {
            override fun shouldInterceptRequest(view: WebView, request: WebResourceRequest): WebResourceResponse? =
                loader.shouldInterceptRequest(request.url)
        }
        web.addJavascriptInterface(Bridge(), "RoomScanNative")
        setContentView(web)
        web.loadUrl("https://appassets.androidplatform.net/assets/www/index.html")
    }

    @Deprecated("Deprecated in Java")
    override fun onActivityResult(requestCode: Int, resultCode: Int, data: Intent?) {
        super.onActivityResult(requestCode, resultCode, data)
        if (requestCode != 7) return
        val id = data?.getStringExtra("scan")
        val err = data?.getStringExtra("error")
        val js = if (resultCode == RESULT_OK && id != null) "window.onNativeScan && onNativeScan(${JSONObject.quote(id)})"
        else "window.onNativeScanError && onNativeScanError(${JSONObject.quote(err ?: "Tarama iptal edildi")})"
        web.evaluateJavascript(js, null)
    }

    @Deprecated("Deprecated in Java")
    override fun onBackPressed() {
        web.evaluateJavascript("window.onNativeBack ? onNativeBack() : false") { r -> if (r != "true") @Suppress("DEPRECATION") super.onBackPressed() }
    }

    inner class Bridge {
        @JavascriptInterface fun version(): String = "12.0"

        @JavascriptInterface fun startScan() = startScan("normal")
        /** mode: "normal" (ham derinlik) ya da "room" (sanal oda: yoğun derinlik + canlı oda takibi) */
        @JavascriptInterface fun startScan(mode: String) {
            // "sfm": ARCore'suz tarama (Camera2 + sensörler); diğerleri ARCore
            val cls = if (mode == "sfm") CamScanActivity::class.java else ScanActivity::class.java
            runOnUiThread { @Suppress("DEPRECATION") startActivityForResult(Intent(this@MainActivity, cls).putExtra("mode", mode), 7) }
        }

        @JavascriptInterface fun capabilities(): String {
            val o = JSONObject()
            o.put("device", "${Build.MANUFACTURER} ${Build.MODEL} (Android ${Build.VERSION.RELEASE})")
            o.put("cameras", Capabilities.cameras(this@MainActivity))
            o.put("concurrent", Capabilities.concurrent(this@MainActivity))
            val av = try { ArCoreApk.getInstance().checkAvailability(this@MainActivity).name } catch (e: Exception) { "?" }
            o.put("arcoreAvailability", av)
            var s: Session? = null
            try { s = Session(this@MainActivity); o.put("arcore", Capabilities.arcore(s)) }
            catch (e: Exception) { o.put("arcore", JSONObject().put("ok", false).put("error", e.javaClass.simpleName)) }
            finally { s?.close() }
            return o.toString()
        }

        @JavascriptInterface fun listScans(): String {
            val arr = JSONArray()
            scansDir.listFiles()?.sortedByDescending { it.name }?.forEach { d ->
                val m = File(d, "meta.json"); if (!m.exists()) return@forEach
                val size = d.walk().filter { it.isFile }.sumOf { it.length() }
                arr.put(JSONObject(m.readText()).put("id", d.name).put("size", size))
            }
            return arr.toString()
        }

        @JavascriptInterface fun deleteScan(id: String): Boolean {
            val d = File(scansDir, id)
            if (d.parentFile?.canonicalPath != scansDir.canonicalPath) return false
            return d.deleteRecursively()
        }

        /** Büyük dosyalar parça parça gelir (base64): saveBegin → saveChunk… → saveEnd. */
        @JavascriptInterface fun saveBegin(name: String, mime: String): Int {
            val safe = name.replace(Regex("[^\\p{L}\\p{N}._-]+"), "_").take(80)
            val os: OutputStream; val where: String
            if (Build.VERSION.SDK_INT >= 29) {
                val cv = ContentValues().apply {
                    put(MediaStore.Downloads.DISPLAY_NAME, safe); put(MediaStore.Downloads.MIME_TYPE, mime)
                    put(MediaStore.Downloads.RELATIVE_PATH, Environment.DIRECTORY_DOWNLOADS + "/RoomScan3D")
                }
                val uri = contentResolver.insert(MediaStore.Downloads.EXTERNAL_CONTENT_URI, cv) ?: return -1
                os = contentResolver.openOutputStream(uri) ?: return -1
                where = "İndirilenler/RoomScan3D/$safe"
            } else {
                val d = File(getExternalFilesDir(Environment.DIRECTORY_DOWNLOADS), "RoomScan3D").apply { mkdirs() }
                val f = File(d, safe); os = FileOutputStream(f); where = f.absolutePath
            }
            val id = ++saveId; saves[id] = os to where; return id
        }

        @JavascriptInterface fun saveChunk(id: Int, b64: String): Boolean {
            val s = saves[id] ?: return false
            s.first.write(Base64.decode(b64, Base64.DEFAULT)); return true
        }

        @JavascriptInterface fun saveEnd(id: Int): String {
            val s = saves.remove(id) ?: return ""
            s.first.close(); return s.second
        }
    }
}
