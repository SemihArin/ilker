# RoomScan 3D: telefonla gerçek ölçekli oda tarama

Android telefonda Chrome üzerinden çalışır. Odayı **metre ölçekli 3D mesh** olarak çıkarır. Sonra
**duvar duvar kat planı** çıkarır: L biçimli odalar ve kapıyla ayrılmış **birden fazla oda** dahil. Taban alanı,
çevre, tavan yüksekliği, hacim, net duvar alanı hesaplanır; **kapı, pencere** (denizlik ve üst kotuyla) ve
açıklıklar ayrılır. Sonuç PLY/OBJ mesh, **temiz parametrik model** (düz duvarlar, boşluklu), SVG ve **DXF**
kat planı ve JSON rapor olarak dışa aktarılır.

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
| Oda sınırı | Duvar kabuğu üç yükseklik şeridinden kurulur (tavan altı, 1,1–2 m, 0,3–1,9 m). **Mobilya ayıklama**: bir yüzeyin arkasında (odanın içinden dışarı doğru) belirgin daha yüksek bir yüzey varsa o mobilyadır, duvar sayılmaz. Engeller 0,6 m şişirilir (kapıları kapatır); oda kapanmazsa yarıçap kademeli büyür. Kontur Douglas–Peucker ile sadeleşir, dışa kaydırılır ve ölçülmüş duvar düzlemlerine yapıştırılır. Açıklıklarda kalan tümsekler ve ince yarıklar köprülenir. | RoomPlan'ın Z-dilim yaklaşımı; Polycam duvar düzleştirme |
| Çok oda | Şişirilmiş engellerden sonra kalan her kapalı serbest bölge bir odadır (kapılar burada kapanır). Her oda ayrı poligon, ortak kapı planda bir kez çizilir ve bir kez sayılır. | |
| Açıklık türü | Duvar hattı boyunca her 5 cm'de 32 kutulu dikey yüzey profili: orta bant boş + altta denizlik + üstte lento → **pencere**; zeminden açık + lento + ötesi görülüyor → **kapı**; lentosuz → **açıklık**; ötesi görülmüyor → **görünmeyen** (mobilya arkası ya da taranmamış). Belirsiz boşluk pencere sayılmaz. | |
| Kenar filtresi | Komşusuyla derinlik farkı büyük pikseller (ön/arka plan karışımı, "uçan piksel") füzyona katılmaz. | |
| Yönlendirme | Taramada **Zemin / Üst duvar / Tavan** kapsama rozetleri ve ipuçları gösterilir. | RoomPlan tarzı kullanıcı yönlendirmesi |
| Canlı yüzey | Tarama sırasında taranan yüzey, kamera görüntüsünün üstünde yarı saydam **mesh** olarak görünür. Az gözlenen yerler **turuncu**, delikler taranmamış yerlerdir. Mesh artımlıdır: yalnızca değişen 8³ bloklar yeniden üretilir, sonuç tam mesh ile üçgeni üçgenine aynıdır (çatlaksız). | Polycam / RoomPlan canlı kapsama gösterimi |

### Doğrulama

`npm test`, L biçimli sentetik bir odayı tarar: 5×4 m, köşesi çentikli, 2,6 m tavan, 0,9 m kapı,
1,2 m pencere (denizlik 0,9 m), masa, 2 m dolap ve kapının ötesinde 4,2 × 2,38 m ikinci bir oda. Derinlik ARCore biçiminde (yatay tampon, 90° dönmüş
`normDepthBufferFromNormView`, mm, gürültü ve boşluklu) üretilir; testte TSDF → mesh → oda analizi zinciri çalışır.

| Senaryo | Sonuç |
|---|---|
| Normal tarama (%0,6 gürültü, %8 boşluk) | Alan 17,47 m² (gerçek 17,48), 6 duvarın hepsi ±5 mm, yükseklik 2,600 m |
| Kapı / pencere | Kapı 0,85 m (gerçek 0,9); pencere 1,20 m, denizlik 0,89 m, üst kot 2,11 m (gerçek 1,2 / 0,9 / 2,1) |
| İkinci oda | 9,93 m² (gerçek 10,0), 4 duvar; toplam 27,4 m²; ortak kapı tek sayılır |
| 3 kat gürültü (%1,8) + %20 boşluk, farklı açı | Alan 17,44 m², 6 duvar |
| Tavan hiç taranmamış | Alan 16,3 m², 6 duvar; uygulama "düşük doğruluk" uyarısı verir |
| Mesh yüzey hatası | Medyan 0,9 mm, %90'lık dilim 8 mm |
| Temiz model | Zemin alanı ve net duvar alanı analizle birebir; tüm normaller oda içine |

**Gerçek veri (TUM RGB-D fr1/room):** Kinect derinliği ve hareket yakalama pozlarıyla 612 kare (her 10.
kare doğrulama için ayrıldı):
- **Füzyon hızı:** 7,4 ms/kare (Node, 320×240 derinlik).
- **Mesh doğruluğu:** ayrılmış karelerin ölçümleri mesh'e medyan 17 mm, %90'lık dilim 40 mm uzaklıkta. Bunun
  çoğu Kinect gürültüsü.
- **Kapsama:** ölçülen noktaların %98'i mesh'te karşılık buluyor.
- **Oda düzeni:** gerçek ofiste 2,94 m tavan ve ~21 m² taban çıkıyor. Bu kayıtta referans oda ölçüsü olmadığı için
  alan doğrulanamadı; yalnızca görünen duvar kabuğuyla uyumlu.
- **Denenip çıkarılan: konum düzeltme.** ARCore kaymasına karşı her kareyi modele hizalayan, kayma yönü
  farkındalıklı 4 serbestlik dereceli SDF hizalaması (Bylow 2013; Zhang 2016) yazıldı. Sentetik kaymada yüzey
  hatasını 199 mm'den 33 mm'ye indirdi, ama gerçek Kinect verisinde kayma yokken konumu 12–14 cm bozdu (boş alan
  ihlali %5 → %23–26). Gerçek sensör bozulmalarına dayanıklı olmadığı için uygulamaya konmadı. Telefonda
  kayma ARCore'un kendi döngü kapatmasına bırakıldı.
- **Bulunan ve düzeltilen hatalar:** gerçek sensör tavana yakın duvarı çok az gördüğü için yalnızca tavan altı şeridine
  dayanan eski sürüm odayı 90 m² buluyordu. Bu düzeltildi; uzun mobilyaların duvar sayılması da yönlü mobilya
  ayıklamasıyla azaldı.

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
- **Temiz model OBJ**: zemin, tavan ve düz duvarlar; kapı ve pencereler boşluk olarak kesilmiş, renkler taramadan.
  Blender, SketchUp ve Sweet Home 3D'ye aktarmak için. Görüntüleyicide "Model: ham/temiz" ile karşılaştırılır.
- **SVG**: ölçülü kat planı (1 m = 100 birim), tüm odalar, kapı yayları ve pencere sembolleri.
- **DXF**: AutoCAD/LibreCAD/QCAD için kat planı (metre). Katmanlar: DUVAR, KAPI, PENCERE, ACIKLIK, YAZI.
- **JSON**: oda oda alan, çevre, net duvar alanı, poligon köşeleri, her duvarın uzunluğu, kapı/pencere genişliği,
  denizlik ve üst kotu.

## Bilinen sınırlar

- Çok oda, tek bir taramada kapılardan geçilerek çıkarılır. Ayrı taramaları birleştirme yoktur.
- Duvar kalınlığı ölçülmez (iki oda arasındaki duvar iki ayrı çizgidir).
- Tavan ve duvarların üst kısmı taranmazsa duvara yaslı uzun mobilyalar duvar sayılabilir. Uygulama uyarır.
- Pencere için camdan ötesinin ya da üstte lentonun görülmesi gerekir; görülmezse "görünmeyen" denir.
- Gerçek dünyada oda düzeni yalnızca tek bir veri kümesinde (TUM fr1/room) denendi. Bu kayıtta referans oda
  ölçüsü yok, yani gerçek odada alan doğruluğu henüz ölçülmedi. Telefonda deneme geri bildirimi gerekiyor.
- 1,2 m'den dar koridorlarda kapatma yarıçapı otomatik küçülür, ölçü doğruluğu düşebilir.

## Dosyalar

- `index.html`: arayüz, WebXR döngüsü, mesh görüntüleyici
- `tsdf-worker.js`: TSDF füzyonu ve mesh çıkarımı (Web Worker)
- `scan-core.js`: TSDF, Surface Nets, oda analizi, temiz model, PLY/OBJ/SVG/DXF (tarayıcı, Worker ve Node'da ortak)
- `server.js`: bağımlılıksız sunucu (`/api/scan`, `/api/scans`, `/api/capture`, isteğe bağlı HTTPS)
- `test/`: sentetik sahne, çekirdek testi, tarayıcı testi
- `tools/`: gerçek veri (TUM RGB-D) dönüştürücü ve doğrulama betiği

## Kaynaklar

- WebXR Depth Sensing: https://immersive-web.github.io/depth-sensing/
- ARCore Raw Depth: https://developers.google.com/ar/develop/java/depth/raw-depth
- Chisel, mobilde TSDF: https://personalrobotics.cs.washington.edu/publications/dryanovski2017chisel.pdf
- ARCore + TSDF (ISPRS 2022): https://isprs-archives.copernicus.org/articles/XLIII-B2-2022/201/2022/
- TUM RGB-D veri kümesi (gerçek veri doğrulaması, `tools/`): https://cvg.cit.tum.de/data/datasets/rgbd-dataset
- Apple RoomPlan: https://machinelearning.apple.com/research/roomplan
- Polycam kat planı hattı: https://poly.cam/blog/how-we-turn-raw-spatial-data-into-a-floor-plan-you-can-build-from-inside-polycams-floor-plan-pipeline
