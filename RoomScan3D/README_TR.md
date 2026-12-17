# RoomScan 3D: telefonla gerçek ölçekli oda tarama

Android telefonda Chrome üzerinden çalışır. Odanın **metre ölçekli** 3D nokta bulutunu çıkarır,
oda ölçülerini (en, boy, tavan yüksekliği, alan, hacim) ve kat planını hesaplar. Sonucu PLY olarak kaydeder.

## Nasıl çalışıyor (önceki sürümden farkı)

Önceki sürüm, görüntünün **parlaklığından** sahte bir derinlik efekti üretiyordu. Bu sürüm gerçek ölçüm yapar:

| Bileşen | Kaynak |
|---|---|
| Derinlik (metre) | **ARCore Depth API**, WebXR `depth-sensing` (her karede derinlik haritası) |
| Kamera konumu / yönü | **ARCore SLAM**, WebXR `local` referans uzayı (6 serbestlik derecesi takip) |
| Renk | WebXR `camera-access` (kamera görüntüsü, derinlikle hizalı) |
| Ölçüm artısı | WebXR `hit-test` |

Her derinlik pikseli, projeksiyon matrisi ve kamera pozuyla dünya koordinatına çevrilir. Sonra
voksel ızgarasında (2/3/5 cm) birleştirilir. Aynı hücreye düşen ölçümlerin ortalaması alınır.
Derinlik süreksizliklerindeki "uçan pikseller" ve hızlı dönüşte çekilen bulanık kareler atılır.
Dışa aktarırken yalnızca en az iki kez gözlenmiş hücreler tutulur.

Oda analizi: Y histogramındaki yoğun yatay katmanlardan zemin ve tavan bulunur. Duvar
noktalarının üstten izdüşümü 0–90° döndürülür ve en küçük dikdörtgeni veren açı, odanın yönü kabul edilir.

## Gereksinimler

- **ARCore Depth API destekli** bir Android telefon ([liste](https://developers.google.com/ar/devices)).
  Çoğu orta ve üst segment cihaz, ToF sensörü olmasa da hareketten derinlik ile destekler.
- **Google Play Services for AR** (Play Store'dan) ve güncel **Chrome**.
- Termux + Node.js (`pkg install nodejs`). Başka bağımlılık yok.

## Çalıştırma (Termux)

```sh
cd RoomScan3D
node server.js
```

Aynı telefonda Chrome ile **http://localhost:8080** adresini aç. WebXR ve kamera yalnızca güvenli bağlamda çalışır;
`localhost` güvenli sayılır.

### Başka cihazdan erişim (HTTPS)

LAN IP'si (`http://192.168…`) güvenli sayılmaz, AR açılmaz. Klasöre sertifika koyarsan sunucu kendiliğinden HTTPS'e geçer:

```sh
pkg install openssl-tool
openssl req -x509 -newkey rsa:2048 -nodes -keyout key.pem -out cert.pem -days 365 -subj "/CN=roomscan"
node server.js        # → https://TELEFON_IP:8080 (tarayıcıdaki sertifika uyarısını kabul et)
```

## Kullanım

1. **AR ile odayı tara** → telefonu yavaşça gezdir; takip "iyi" olunca noktalar birikmeye başlar.
2. Odanın ortasında **yavaşça** kendi etrafında dön: önce göğüs hizası, sonra zemine eğik, sonra tavana eğik.
   Taranan yüzeyler ekranda nokta olarak görünür; boş kalan yerlere yönel.
3. **Ölç**: artıyı A noktasına tut, bas; B noktasına tut, bas. Mesafe kaydedilir.
4. **Bitir** → 3D görüntüleyici, ölçüler, kat planı.
   **Sunucuya kaydet** (`scans/` klasörü), **PLY indir** veya **Rapor (JSON)**.

PLY dosyası MeshLab, CloudCompare ve Blender ile açılır. Yüzey (mesh) için MeshLab'de
*Filters → Remeshing → Screened Poisson* uygulanabilir. Koordinatlar metre cinsindendir, +Y yukarıdır.

### AR derinliği olmayan cihazlar

**Fotoğraf modu** kareleri `captures/` klasörüne toplar (elle ya da saniyede bir). Bu karelerden bilgisayarda
Meshroom veya COLMAP ile 3D mesh üretilebilir. Fotogrametrinin ölçeği keyfidir; bilinen bir mesafeyle ölçeklenmelidir.

## Doğruluk ve sınırlar

- ARCore derinliğinin tipik hatası 0,5–4 m aralığında **%1–3**'tür. 4–5 m'den uzaktaki yüzeyler gürültülüdür
  (ayardan "En uzak derinlik" seçilir).
- Düz beyaz duvar, cam, ayna ve karanlık ortam hatayı artırır. Bol ışık ve yavaş hareket önemlidir.
- Uzun taramada SLAM kayması olabilir; tek odayı 1–3 dakikada taramak en iyisidir.
- Oda kutusu ölçüleri dikdörtgen varsayar. L biçimli odalarda kat planına bak; "Taranan zemin" gerçek taranmış alandır.
- Tavan taranmazsa yükseklik, taranan en yüksek noktaya göre verilir ve uygulama bunu belirtir.

## Dosyalar

- `index.html`: arayüz, WebXR tarama döngüsü, WebGL 3D görüntüleyici, kat planı
- `scan-core.js`: geri izdüşüm, voksel ızgarası, PLY okuma/yazma, oda analizi (tarayıcı + Node)
- `server.js`: bağımlılıksız sunucu (`/api/scan`, `/api/scans`, `/api/capture`, isteğe bağlı HTTPS)
- `test/core.test.js`: sentetik odayla çekirdek doğrulaması (`npm test`)
- `test/browser.test.js`: sahte WebXR ile uçtan uca tarayıcı testi (Playwright gerekir)

## Gizlilik

Görüntü ve derinlik telefonda işlenir. Yalnızca "Sunucuya kaydet"e basınca nokta bulutu yerel sunucuya
(aynı telefondaki Termux) gönderilir. Hiçbir veri internete çıkmaz.
