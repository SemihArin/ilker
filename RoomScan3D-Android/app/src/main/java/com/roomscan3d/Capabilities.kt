package com.roomscan3d

import android.content.Context
import android.hardware.camera2.CameraCharacteristics
import android.hardware.camera2.CameraManager
import android.os.Build
import com.google.ar.core.CameraConfig
import com.google.ar.core.CameraConfigFilter
import com.google.ar.core.Config
import com.google.ar.core.Session
import org.json.JSONArray
import org.json.JSONObject
import kotlin.math.atan

/**
 * Telefonun kamera ve AR yetenekleri: tüm arka kameralar (lensler), odak kalibrasyonu, eşzamanlı kamera desteği,
 * ARCore derinlik kipleri ve kamera yapılandırmaları (ToF derinlik sensörü kullanımı dahil).
 */
object Capabilities {
    fun cameras(ctx: Context): JSONArray {
        val cm = ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager
        val arr = JSONArray()
        for (id in cm.cameraIdList) {
            val ch = try { cm.getCameraCharacteristics(id) } catch (e: Exception) { continue }
            val o = JSONObject()
            o.put("id", id)
            o.put("facing", when (ch.get(CameraCharacteristics.LENS_FACING)) {
                CameraCharacteristics.LENS_FACING_BACK -> "arka"; CameraCharacteristics.LENS_FACING_FRONT -> "ön"; else -> "harici" })
            val fl = ch.get(CameraCharacteristics.LENS_INFO_AVAILABLE_FOCAL_LENGTHS)
            val ss = ch.get(CameraCharacteristics.SENSOR_INFO_PHYSICAL_SIZE)
            if (fl != null && fl.isNotEmpty()) {
                o.put("focalMm", fl[0].toDouble())
                if (ss != null) o.put("hfovDeg", Math.toDegrees(2 * atan(ss.width / (2.0 * fl[0]))))
            }
            o.put("minFocusDiopter", (ch.get(CameraCharacteristics.LENS_INFO_MINIMUM_FOCUS_DISTANCE) ?: 0f).toDouble())
            o.put("hyperfocalDiopter", (ch.get(CameraCharacteristics.LENS_INFO_HYPERFOCAL_DISTANCE) ?: 0f).toDouble())
            o.put("focusCalibration", when (ch.get(CameraCharacteristics.LENS_INFO_FOCUS_DISTANCE_CALIBRATION)) {
                CameraCharacteristics.LENS_INFO_FOCUS_DISTANCE_CALIBRATION_CALIBRATED -> "kalibre"
                CameraCharacteristics.LENS_INFO_FOCUS_DISTANCE_CALIBRATION_APPROXIMATE -> "yaklaşık"
                else -> "kalibresiz" })
            val caps = ch.get(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES) ?: IntArray(0)
            o.put("depthOutput", caps.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_DEPTH_OUTPUT))
            o.put("logicalMulti", caps.contains(CameraCharacteristics.REQUEST_AVAILABLE_CAPABILITIES_LOGICAL_MULTI_CAMERA))
            if (Build.VERSION.SDK_INT >= 28) o.put("physicalIds", JSONArray(ch.physicalCameraIds.toList()))
            arr.put(o)
        }
        return arr
    }

    fun concurrent(ctx: Context): JSONArray {
        val arr = JSONArray()
        if (Build.VERSION.SDK_INT >= 30) {
            val cm = ctx.getSystemService(Context.CAMERA_SERVICE) as CameraManager
            try { for (set in cm.concurrentCameraIds) arr.put(JSONArray(set.toList())) } catch (_: Exception) {}
        }
        return arr
    }

    /** ARCore: derinlik kipleri ve kamera yapılandırmaları. Oturum açılamazsa hata metni. */
    fun arcore(session: Session?): JSONObject {
        val o = JSONObject()
        if (session == null) { o.put("ok", false); return o }
        o.put("ok", true)
        o.put("rawDepth", session.isDepthModeSupported(Config.DepthMode.RAW_DEPTH_ONLY))
        o.put("depth", session.isDepthModeSupported(Config.DepthMode.AUTOMATIC))
        val arr = JSONArray()
        for (c in session.getSupportedCameraConfigs(CameraConfigFilter(session))) arr.put(describe(c))
        o.put("configs", arr)
        return o
    }

    fun describe(c: CameraConfig): JSONObject = JSONObject().apply {
        put("cameraId", c.cameraId)
        put("cpu", "${c.imageSize.width}x${c.imageSize.height}")
        put("gpu", "${c.textureSize.width}x${c.textureSize.height}")
        put("fps", "${c.fpsRange.lower}-${c.fpsRange.upper}")
        put("depthSensor", c.depthSensorUsage == CameraConfig.DepthSensorUsage.REQUIRE_AND_USE)
        put("facing", if (c.facingDirection == CameraConfig.FacingDirection.BACK) "arka" else "ön")
    }

    /** Tarama için en iyi yapılandırma: arka kamera, ToF varsa kullan, en büyük CPU görüntüsü, 30 fps. */
    fun pickConfig(session: Session): CameraConfig? {
        val list = session.getSupportedCameraConfigs(CameraConfigFilter(session))
            .filter { it.facingDirection == CameraConfig.FacingDirection.BACK }
        return list.sortedWith(compareByDescending<CameraConfig> { it.depthSensorUsage == CameraConfig.DepthSensorUsage.REQUIRE_AND_USE }
            .thenByDescending { if (it.fpsRange.upper >= 30) 1 else 0 }
            .thenByDescending { it.imageSize.width.toLong() * it.imageSize.height })
            .firstOrNull()
    }
}
