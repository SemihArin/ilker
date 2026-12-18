# RoomScan3D Android

`../RoomScan3D` web arayüzünü WebView içinde çalıştıran, taramayı ARCore SDK ile yapan yerel uygulama.

- `ScanActivity.kt`: ARCore oturumu (AUTO odak, ham derinlik), kare kaydı (`frames.bin`, `Core.kt` içindeki `RecordFormat`), anahtar kareler (JPEG), odak kalibrasyonu, `meta.json`.
- `MainActivity.kt`: WebView + `RoomScanNative` köprüsü (tarama başlat, kayıt listesi, yetenekler, İndirilenler'e kaydetme).
- `Capabilities.kt`: kameraların ve ARCore yapılandırmalarının dökümü.
- Web dosyaları derlemede `../RoomScan3D/` klasöründen kopyalanır.

Derleme (JDK 17+, Android SDK 36):

    gradle testDebugUnitTest assembleRelease

Çıktı: `app/build/outputs/apk/release/app-release.apk`. İmzada depodaki herkese açık hata ayıklama anahtarı
(`app/debug.keystore`) kullanılır; yalnızca yan yükleme içindir, Play Store'a uygun değildir.
