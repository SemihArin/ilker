# RoomScan 3D: telefonla gerçek ölçekli oda tarama

Android telefonda Chrome üzerinden çalışır. Odayı **metre ölçekli 3D mesh** olarak çıkarır. Sonra
**duvar duvar kat planı** (L biçimli odalar dahil), taban alanı, çevre, tavan yüksekliği, hacim, duvar alanı ve
kapı/açıklıkları hesaplar. Sonuç PLY, OBJ, SVG kat planı ve JSON rapor olarak dışa aktarılır.

## Yöntem (araştırmaya dayalı)

| Aşama | Ne yapılıyor | Dayanak |
|---|---|---|
| Derinlik | WebXR `depth-sensing` ile ARCore derinliği. Destekleyen Chrome'da **ham (raw)** derinlik istenir (`depthTypeRequest`). Tampon doğrudan okunur (`luminance-alpha` → mm). | Google: ham derinlik ölçüm ve 3D rekonstrüksiyon için önerilir; yumuşatılmış derinlik interpolasyon içerir. |
| Bayat kare | ARCore derinliği kameradan seyrek güncellenir. Aynı tampon ikinci kez katılmaz. | ARCore raw-depth rehberi: yeni derinliği zaman damgası değişiminden anla. |
| Poz | ARCore SLAM, WebXR `local` uzayı (+Y yerçekimine ters). Hızlı dönüş (>1,2 rad/s) ve takip kaybındaki kareler atılır. | |
| Füzyon | **TSDF** (işaretli mesafe alanı): seyrek 8³ voksel blokları, projektif güncelleme, ağırlık ∝ 1/d². Web Worker'da çalışır, AR döngüsü akıcı kalır. | KinectFusion; Chisel (mobilde CPU üzerinde TSDF, 2–3 cm); ARCore + TSDF (ISPRS 2022) |
| Yüzey | **Surface Nets** ile mesh. Normaller TSDF gradyanından gelir. Uçuşan küçük parçalar silinir. | Marching-cubes ailesi; köşe paylaşımlı, tablosuz |
| Zemin / tavan | Yukarı ve aşağı bakan yüzeylerin yükseklik histogramındaki katmanlar | |
| Oda yönü | Duvar normallerinin 4θ ortalaması (Manhattan varsayımı); eksene 12°'den yakın duvarlar düzleştirilir, gerçek eğik duvarlar korunur | Polycam "wall straightening"; RoomPlan |
| Oda sınırı | Tavanın 10–55 cm altındaki duvar şeridi: dolap, kapı ve mobilya tavana değmez. Engeller 0,6 m şişirilir (kapıları kapatır), yürüyüş yolundan doldurulur. Kontur Douglas–Peucker ile sadeleşir, dışa kaydırılır ve ölçülmüş duvar düzlemlerine yapıştırılır. | RoomPlan'ın Z-dilim yaklaşımından esinlenildi |
| Açıklık | Duvar hattında yüzey yoksa ve ötesinde yüzey görüldüyse **açıklık/kapı**, ötesi de görülmediyse **görünmeyen** (mobilya arkası ya da taranmamış) olarak işaretlenir. | |
| Yönlendirme | Taramada **Zemin / Üst duvar / Tavan** kapsama rozetleri ve ipuçları gösterilir. | RoomPlan tarzı kullanıcı yönlendirmesi |

### Doğrulama

`npm test`, L biçimli sentetik bir odayı tarar: 5×4 m, köşesi çentikli, 2,6 m tavan, 0,9 m kapı,
masa, 2 m dolap ve kapının ötesinde başka bir oda. Derinlik ARCore biçiminde (yatay tampon, 90° dönmüş
`normDepthBufferFromNormView`, mm, gürültü ve boşluklu) üretilir; testte TSDF → mesh → oda analizi zinciri çalışır.

| Senaryo | Sonuç |
|---|---|
| Normal tarama (%0,6 gürültü, %8 boşluk) | Alan 17,48 m² (gerçek 17,48), 6 duvarın hepsi ±1 cm, yükseklik 2,600 m, kapı 0,85 m |
| 3 kat gürültü (%1,8) + %20 boşluk, farklı açı | Alan 17,47 m², 6 duvar |
| Tavan hiç taranmamış | Alan 16,3 m² (dolap duvar sayılır); uygulama "düşük doğruluk" uyarısı verir |
| Mesh yüzey hatası | Medyan 0,7 mm, %90'lık dilim 2,5 mm |

`npm run test:browser`, sahte bir WebXR oturumuyla gerçek sayfayı uçtan uca sınar: ham derinlik isteği,
bayat kare atlama, Worker, kapsama rozetleri, sonuç ekranı, sunucuya kayıt/yükleme ve güvenlik kontrolleri.

> Sentetik veri gerçek ARCore'dan daha temizdir. Gerçek cihazda beklenen doğruluk, ARCore derinliğinin
> sınırıdır: 0,5–4 m'de tipik hata %1–3. Duvar düzlemlerine yapıştırma bu gürültünün çoğunu ortalar.

## Gereksinimler

- **ARCore Depth API destekli** Android telefon ([liste](https://developers.google.com/ar/devices)).
- **Google Play Services for AR** ve güncel **Chrome**.
- Termux + Node.js (`pkg install nodejs`). Başka bağımlılık yok.

## Çalıştırma (Termux)

```sh
cd RoomScan3D
node server.js
```

Aynı telefonda Chrome ile **http://localhost:8080** adresini aç. `localhost` güvenli bağlam sayılır.

Başka cihazdan açmak için HTTPS gerekir. Klasöre sertifika koyarsan sunucu kendiliğinden HTTPS'e geçer:

```sh
pkg install openssl-tool
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 365 -subj "/CN=roomscan"
node server.js        # → https://TELEFON_IP:8080
```

## Tarama ipuçları

1. Odanın ortasında **yavaşça** dön: göğüs hizası → zemin → duvarların üstü ve tavan. Rozetler yeşile dönsün.
2. L biçimli ya da büyük odalarda her bölümün ortasına git ve orada da dön.
3. Yüzeylere 1–3 m mesafede kal; bol ışık olsun. Düz beyaz duvar, cam ve ayna hatayı artırır.
4. Tek oda için 1–3 dakika yeterli. Uzun taramada SLAM kayması birikebilir.

## Çıktılar

- **PLY**: renkli, normalli mesh (MeshLab, CloudCompare, Blender). Yorum satırında rapor ve yürüyüş yolu saklanır;
  dosya yeniden açılınca oda analizi aynen tekrarlanır.
- **OBJ**: köşe renkli mesh.
- **SVG**: ölçülü kat planı (1 m = 100 birim).
- **JSON**: alan, çevre, yükseklik, poligon köşeleri, her duvarın uzunluğu ve açıklıkları.

## Bilinen sınırlar

- Tek oda içindir; çok odalı daire planını birleştirmez.
- Tavan taranmazsa uzun dolaplar duvar sayılabilir. Uygulama bu durumda uyarı verir.
- Pencere ve kapı tipi ayrımı yapılmaz; zeminden başlayan açıklıklar "açıklık" olarak çıkar.
- 1,2 m'den dar koridorlarda kapatma yarıçapı otomatik küçülür, ölçü doğruluğu düşebilir.

## Dosyalar

- `index.html`: arayüz, WebXR döngüsü, mesh görüntüleyici
- `tsdf-worker.js`: TSDF füzyonu ve mesh çıkarımı (Web Worker)
- `scan-core.js`: TSDF, Surface Nets, oda analizi, PLY/OBJ/SVG (tarayıcı, Worker ve Node'da ortak)
- `server.js`: bağımlılıksız sunucu (`/api/scan`, `/api/scans`, `/api/capture`, isteğe bağlı HTTPS)
- `test/`: sentetik sahne, çekirdek testi, tarayıcı testi

## Kaynaklar

- WebXR Depth Sensing: https://immersive-web.github.io/depth-sensing/
- ARCore Raw Depth: https://developers.google.com/ar/develop/java/depth/raw-depth
- Chisel, mobilde TSDF: https://personalrobotics.cs.washington.edu/publications/dryanovski2017chisel.pdf
- ARCore + TSDF (ISPRS 2022): https://isprs-archives.copernicus.org/articles/XLIII-B2-2022/201/2022/
- Apple RoomPlan: https://machinelearning.apple.com/research/roomplan
- Polycam kat planı hattı: https://poly.cam/blog/how-we-turn-raw-spatial-data-into-a-floor-plan-you-can-build-from-inside-polycams-floor-plan-pipeline
