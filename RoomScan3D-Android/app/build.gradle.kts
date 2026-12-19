plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
}

android {
    namespace = "com.roomscan3d"
    compileSdk = 36
    defaultConfig {
        applicationId = "com.roomscan3d"
        minSdk = 26
        targetSdk = 35
        versionCode = 19
        versionName = "12.0"
    }
    signingConfigs {
        // Sabit (paylaşılan) hata ayıklama anahtarı: yeni sürüm eskisinin üstüne kurulabilsin. Gizli değildir.
        getByName("debug") {
            storeFile = file("debug.keystore")
            storePassword = "android"; keyAlias = "androiddebugkey"; keyPassword = "android"
        }
    }
    buildTypes {
        getByName("release") {
            isMinifyEnabled = false
            signingConfig = signingConfigs.getByName("debug")
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_17
        targetCompatibility = JavaVersion.VERSION_17
    }
    kotlinOptions { jvmTarget = "17" }
    sourceSets["main"].assets.srcDir(layout.buildDirectory.dir("generated/webassets"))
    testOptions { unitTests.isReturnDefaultValues = true }
}

// Web uygulaması (tarayıcı sürümüyle aynı dosyalar) APK'ya kopyalanır: tek kaynak ../RoomScan3D
val copyWeb by tasks.registering(Copy::class) {
    from(rootProject.file("../RoomScan3D")) { include("index.html", "live.html", "scan-core.js", "tsdf-worker.js", "room-view.js", "mvs.js", "sfm.js", "mvs-worker.js", "ml/depthfix.json") }
    into(layout.buildDirectory.dir("generated/webassets/www"))
}
tasks.named("preBuild") { dependsOn(copyWeb) }

dependencies {
    implementation("com.google.ar:core:1.58.0")
    implementation("androidx.webkit:webkit:1.12.1")
    implementation("androidx.core:core-ktx:1.13.1")
    testImplementation("junit:junit:4.13.2")
}
