# RoomScan3D Android

`../RoomScan3D` web arayüzünü WebView içinde çalıştıran, taramayı ARCore SDK ile yapan yerel uygulama.

- `PointMap.kt`: ekrandaki noktalar; çok açıdan doğrulama, boşlukta asılı noktaları silme (görünürlük denetimi).
- `ScanActivity.kt`: ARCore oturumu (AUTO odak, ham derinlik), kare kaydı (`frames.bin`, `Core.kt` içindeki `RecordFormat`), anahtar kareler (JPEG), odak kalibrasyonu, `meta.json`.
- Sanal oda modu (`startScan("room")`): ARCore yoğun + ham derinlik, ekranın altında `live.html` (WebView) ile canlı oda maketi ve telefon takibi (`RoomScanLive` köprüsü, kareler `postWebMessage` ile), "Yeni bölge" düğmesi. `Renderers.kt` içindeki nokta katmanı kalıcıdır (5 cm hücre başına en güvenilir nokta, 250 bin nokta).
- `MainActivity.kt`: WebView + `RoomScanNative` köprüsü (tarama başlat, kayıt listesi, yetenekler, İndirilenler'e kaydetme).
- `Capabilities.kt`: kameraların ve ARCore yapılandırmalarının dökümü.
- Web dosyaları derlemede `../RoomScan3D/` klasöründen kopyalanır.

Derleme (JDK 17+, Android SDK 36):

    gradle testDebugUnitTest assembleRelease

Çıktı: `app/build/outputs/apk/release/app-release.apk`. İmzada depodaki herkese açık hata ayıklama anahtarı
(`app/debug.keystore`) kullanılır; yalnızca yan yükleme içindir, Play Store'a uygun değildir.
