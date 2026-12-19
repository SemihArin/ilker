# RoomScan 3D: telefonla gerçek ölçekli oda tarama

Android telefonda Chrome üzerinden çalışır. Odayı **metre ölçekli 3D mesh** olarak çıkarır. Sonra
**duvar duvar kat planı** çıkarır: L biçimli odalar ve kapıyla ayrılmış **birden fazla oda** dahil. Taban alanı,
çevre, tavan yüksekliği, hacim, net duvar alanı hesaplanır; **kapı, pencere** (denizlik ve üst kotuyla) ve
açıklıklar ayrılır. Sonuç PLY/OBJ mesh, **temiz parametrik model** (düz duvarlar, boşluklu), SVG ve **DXF**
kat planı ve JSON rapor olarak dışa aktarılır.

Tarama sırasında çekilen **fotoğraflardan fotogerçekçi bir 3D model** (renkli yüzey splatları) de üretilir.
Bu, FeedForward / LingBot-Map gibi "videodan 3D" sistemlerinin telefonda çalışan karşılığıdır: o sistemler kamera
pozunu ve derinliği bir sinir ağıyla tahmin eder ve güçlü NVIDIA ekran kartı ister. Burada poz ve **metre ölçekli**
derinlik zaten ARCore'dan geldiği için ağa gerek yoktur; ölçüler gerçek metredir. Sonuç standart **3DGS PLY**
(SuperSplat, LichtFeld Studio açar) ve **COLMAP veri seti** olarak da indirilebilir; bilgisayarda gerçek
3D Gaussian Splatting eğitimi bu veri setiyle doğrudan yapılabilir.

## Zemin tanıma ve otomatik tamamlama (v11.1, oda modları)

- **Zemin tanıma (telefonda, canlı):** oda modlarında ARCore'un düzlem bulması açık. Tanınan yüzeyler kamera görüntüsünün üstünde ızgaralı, yarı saydam çiziliyor: zemin yeşil, masa gibi diğer yatay yüzeyler camgöbeği, tavan açık mavi, duvarlar mor. Zemin = kameranın en az 40 cm altındaki en alçak büyük yatay yüzey. Ekranda "Zemin tanındı: 3,2 m² · telefon zeminden 1,38 m yukarıda · duvar düzlemi 4" yazıyor; zemin yoksa "Zemin aranıyor: telefonu biraz aşağı eğ". "Yüzeyler" düğmesi çizimi açıp kapatır.
- **Kayıt:** ARCore'un düzlemleri (tür, yükseklik, alan, merkez, normal, çokgen) `meta.json` içine `arPlanes` olarak yazılıyor.
- **Zemin ipucu (işlemede):** ağda birden çok yatay katman varsa ARCore'un zeminiyle örtüşen seçiliyor; zemin ağda hiç görülmediyse zemin yüksekliği doğrudan ARCore'dan alınıyor. Sentetik testte zemini silinmiş bir taramada eski yöntem masa üstünü (-0,70 m) zemin sandı; ARCore düzlemiyle zemin -1,451 m (gerçek -1,45) bulundu.
- **Otomatik tamamlama:** oda düzeninden (zemin, duvarlar, tavan) 5 cm hücreler çıkarılıyor; taranmış köşesi olmayan hücreler dolduruluyor. Kapı, pencere ve geçitler açık kalıyor. Dolgunun rengi aynı yüzeyde taranmış komşu hücrelerden yayılıyor; dolgu yüzeyin 1 cm arkasına konuyor ve deliğin kenarından bir hücre taşıyor, böylece taranmış yüzey önde kalıyor ve çatlak kalmıyor. Sonuç ekranında "Model: tamamlanmış" görünümü (varsayılan) ve dolguyu nane yeşili gösteren "Tamamlananları göster" düğmesi var. Ölçüler dolgudan etkilenmez; PLY/OBJ dışa aktarımı görünen modeli (dolgulu, işaretsiz) yazar.

Sentetik L-oda testi: zeminden 0,64 m² ve duvardan 0,60 m² kesildi; dolgu +0,61 ve +0,54 m² arttı, kapı ve pencere içinde dolgu yok, süre ~0,2 sn. Mobilya arkası ve altı da "taranmamış" sayılıp dolar (görünmez, ama dolgu alanına girer).

## Kimlikli noktalar, ortak konum çözümü ve nesneyi masadan ayırma (v11)

Gerçek v10.6 taramasında 72 fotoğrafta yalnızca 263 nokta eşleşebildi; fotoğraflar 3–4 kümeye ayrıldı ve model parça parça çıktı. Sebep: fotoğraflar arası eşleştirme ARCore'un konumuna dayanıyordu, konum kayınca eşleşme bulunamıyordu.

- **Noktaların kimliği (telefonda):** telefon artık *her kamera karesinde* köşe noktalarını bulup kareden kareye izliyor (piramitli Lucas–Kanade; ileri-geri denetimi). Her noktanın kalıcı bir kimliği var. Bir fotoğraf çekildiğinde o fotoğrafta görünen her noktanın kimliği ve pikseli kayda yazılıyor: "nokta #2320 şu fotoğrafta şu pikselde". Kareler arası hareket küçük olduğu için bu eşleşme ARCore'un konumuna hiç dayanmıyor.
- **Ortak konum çözümü:** önceki sürüm fotoğrafları teker teker düzeltiyordu; zincir boyunca biriken kaymayı dağıtamıyordu. Artık tüm fotoğraflar ve tüm noktalar aynı anda çözülüyor (Levenberg–Marquardt, Schur tamamlayıcısı; Triggs ve ark.). Her nokta için "bu nokta bu fotoğrafta bu açıdan şurada görüldü → o halde şu uzaklıkta" hesabı tüm fotoğraflarla birlikte yapılıyor.
- **Nesneyi tanıma:** nesnenin altındaki masa yüzeyi bulunuyor (yukarı bakan en büyük düzlem; tam yatay olması gerekmiyor, eğimi ölçülüyor), masa ve altı atılıyor, kameraların etrafında döndüğü merkezdeki parça nesne olarak tutuluyor. Boyutlar masaya göre; yükseklik masa yüzeyinden. Sonuç ekranındaki düğmeyle masa geri gösterilebiliyor. Telefon ARCore'un yatay düzlemini de kaydediyor; masa seçiminde ipucu olarak kullanılıyor.
- **İşlem ekranı:** fotoğrafın üstünde o fotoğrafta görülen noktalar renkli (aynı nokta her fotoğrafta aynı renk); beyaz halkalı nokta için "nokta #id N fotoğrafta görüldü → bu kameradan X cm uzakta" yazıyor.

Sentetik sonuçlar (gerçek telefonda denenmedi):

| Durum | ARCore (göreli açı hatası) | Önceki çözüm | v11 |
|---|---|---|---|
| Kayma 1,5 mm / 0,12° her foto | 0,374° | 0,120° | 0,000° |
| Kayma 4 mm / 0,4° her foto | 1,247° | 0,599° | 0,000° |
| Aynı kayma, yalnızca 60 görüntü noktası + kimlikli izler | 1,247° | — | 0,000° |

Kayma 3 mm / 0,3° her fotoğraf, 60 görüntü noktası + kimlikli izler: model medyan 0,54 mm (kendi çerçevesinde), nesne 19,1 × 22,0 × 12,4 cm (gerçek 18 × 22 × 12). Kaymasız: masa 0,4 mm hatayla bulundu, nesne 18,8 × 21,6 × 12,2 cm.

Sınır: model ARCore'un yerçekimi ve ölçek çerçevesinde kalır; kayma modeli bütün olarak 1–2° eğebilir (masa eğimi sonuç ekranında ölçülür, boyutlar masaya göre verilir).

## Nesne modu düzeltmesi ve işlem ekranı (v10.6)

- **İlk gerçek nesne taraması başarısızdı:** model 5,9 × 3,9 cm'lik birkaç parçaydı. Muhtemel sebep: nesne küresinin
  yarıçapı ekran ortasındaki ARCore derinliğinden tahmin ediliyordu; bu, eksenlerin kesiştiği nokta nesnenin ön
  yüzüne yakın olunca küreyi birkaç cm'ye küçültüp nesneyi kesiyordu. Testte bu durum yeniden üretildi.
- Artık küre cömert başlıyor (kamera uzaklığının 0,6 katı) ve fotoğraf konumları bulunduktan sonra eşleşen
  noktalardan daraltılıyor. Her fotoğrafın derinlik arama aralığı, o fotoğrafta görünen eşleşen noktaların
  derinliğinden alınıyor (COLMAP'in yöntemi). Ayrıntı (voksel) kamera uzaklığından hesaplanıyor.
- Konum düzeltmesi az eşleşmeyle ya da hatayı büyüterek biterse ARCore konumlarına dönülüyor ve sonuçta yazılıyor.
- **İşlem ekranı:** fotoğraflar çekildikleri konumda küçük resim olarak görünür (kırmızı: ARCore'un verdiği konum,
  yeşil: düzeltilmiş), eşleşen noktalar beyaz, her fotoğrafın kabartması (derinlik haritası) renkli noktalar olarak
  birikir; altta o anki fotoğraf ve kabartması, adım listesi.
- **Kayıtlı taramayı ZIP olarak dışa aktarma** (listede "ZIP"): fotoğraflar, konumlar ve ayarlar İndirilenler'e.

## Nesne modu: fotoğraflardan ayrıntılı 3D model (v10.5)

Ana ekrandaki **Nesne modelle** düğmesi. Nesneyi (desenli bir zemine) koy, ekranın ortasına al ve 30–60 cm
uzaktan **yavaşça** etrafında bir tur, sonra biraz yukarıdan ikinci bir tur dön. Ekranda "Nesne çevresi" yüzdesi
(24 yön × 3 yükseklik halkası) görünür; %85'i geçince Bitir. Telefon bu modda her ~3 cm ya da 4°'de bir keskin
fotoğraf çeker (en çok 200).

Model **fotoğrafların kendisinden** çıkar (çok görüşlü stereo, `mvs.js`):

1. **Noktalar yalnızca fotoğraf konumu için.** Her fotoğrafta köşe noktaları bulunur, komşu fotoğraflarda kutupsal
   doğru boyunca eşleştirilir (karşılıklı en iyi + oran testi), izler en az 3 fotoğrafta görülmeli (iki görüşlü
   yanlış eşleşme kutupsal doğru üstünde ayırt edilemez). Her gözlem, referans yamayla **afin yama hizalaması**yla
   (bakış açısına göre yamanın eğilmesi geometriden tahmin edilip incelenir) alt piksele oturtulur. İzler
   noktayı görmesi gereken diğer fotoğraflara uzatılır. Ardından **demet ayarı** (bundle adjustment): ARCore pozu
   başlangıç ve zayıf öncül (σ 5 mm / 0,5°; ölçek ARCore'dan), Huber ağırlıklı Gauss-Newton; iki tur (önce gevşek,
   sonra sıkı eşikler). Bu noktalar modele **girmez**.
2. **Her fotoğraf için derinlik haritası ("kabartma"):** komşu 4 fotoğrafla düzlem taraması, 7×7 NCC, en iyi 2
   komşunun ortalaması, alt-düzlem inceltme, doku ve benzersizlik kapıları.
3. **Birbirine benzeyenlerin birleşmesi:** bir derinlik pikseli en az 2 başka fotoğrafın derinliğiyle %1 içinde
   tutarlıysa kalır; tutarlı haritalar ince vokselli (nesne yarıçapı/140, ~1,3 mm) TSDF'de birleşir → mesh.
4. **Renk:** her köşe, onu görünür ve en dik gören fotoğrafların tam çözünürlüklü piksellerinden (cos⁴ ağırlık).

Derinlik haritaları telefonun çekirdeklerine dağıtılır (`mvs-worker.js`: ana işçi + en çok 3 yardımcı).
Ayarlardaki "Nesne modeli ayrıntısı": Hızlı (48 foto, 192 px harita), Dengeli (72 foto, 256 px), Çok ayrıntılı
(110 foto, 320 px). Çıktı: OBJ / PLY (köşe renkli), rapor JSON, kamera yolu.

**Sınama (sentetik nesne, 40 fotoğraf 640×480; `test/mvs.test.js`):**

| | Konum hatası yok | ARCore'a 2 mm / 0,2° hata eklenmiş, düzeltme kapalı | aynı hata, düzeltme açık |
|---|---|---|---|
| Yüzeye uzaklık, medyan | 0,53 mm | 0,84 mm | 0,54 mm |
| %90'lık dilim | 1,34 mm | 2,53 mm | 1,35 mm |
| Tamlık (3 mm içinde) | %94,3 | %77,9 | %94,3 |

Komşu fotoğraflar arası göreli açı hatası 0,144° → 0,011°. Konum düzeltmesinin çözücüsü kusursuz gözlemlerle ayrıca
sınandı (0,144° → 0,000°). Yama hizalaması: yalnız öteleme 30° bakış farkında 0,83 piksel medyan hata, afin 0,21
piksel. Daha büyük ARCore hatasında (6 mm / 0,6°) göreli açı hatası 0,434° → 0,131°'ye iner, tamamen düzelmez.

**Sınırlar:** desensiz, parlak, cam ve ince (tel, yaprak) yüzeyler fotoğraflardan çıkmaz. Nesnenin altı görünmez.
Masaüstünde 40 fotoğraf ~85 sn (tek iş parçacığı); telefonda birkaç dakika sürer. Gerçek telefonda henüz sınanmadı.

## Sanal oda simülatörü ve sinir ağı (v10.4)

`ml/` klasörü:

- `sim.py`: rastgele odalar üreten 3D simülatör. Odalarda kapı, pencere (dışarıda karşı bina), koridor ve 2–6 mobilya bulunur; dokulu ve dokusuz yüzeyler vardır. Sanal telefon kamerası (160×120) ARCore'a benzer derinlik çizer:
  - **ham derinlik:** dokusuz yüzeyde çoğunlukla yok; mesafeyle büyüyen ilişkili gürültü, kenarlarda uçan pikseller, %2 aykırı değer, güven değeri;
  - **yoğun derinlik:** güvenli ölçümlerden düzgünleştirerek doldurma (kenar rampaları) ve kare başına düşük frekanslı %6 ölçek hatası.
- `sim_seq.py`: sanal odada telefonla tarama kaydı (3 durak × 3 eğim × 360°). Kayıt, Android'in yazdığı biçimle aynıdır.
- `train.py`: DepthFixNet'i eğitir (PyTorch). Ağın 8 kanallı, 5 katmanlı, 2148 parametreli, genişletilmiş evrişimli bir yapısı vardır. Her piksel için derinlik düzeltmesi ve kendi göreli hata payını (Laplace olabilirliği) öğrenir. Eğitim 6400 sanal kareyle yapıldı. Tahmin edilen hata payı gerçeğiyle sıralı çıkıyor: tahmin %0–1 ise gerçek ortanca %0,4; %1–2 ise %0,7; %2–4 ise %1,3; %4–8 ise %4,5.
- `fusion_eval.js`: uçtan uca değerlendirme. Kayıt → birleştirme → TSDF → mesh → oda zinciri çalıştırılır ve sonuç gerçek sahneyle karşılaştırılır: hayalet yüzey (>10 cm), doğru yüzey (<3 cm), %90 hata, oda alanı.
- `tune_rules.js`: kural eşiklerini uçtan uca rastgele aramayla ayarlar. Ayar ilk 6 odada yapılır, sonuç görülmemiş 6 odada ölçülür.
- `depthfix.json`: eğitilmiş ağırlıklar. JS çıkarımı PyTorch ile aynı sonucu verir (en büyük fark 2·10⁻⁶; `test/native.test.js`).

**Sonuçlar (12 sanal oda, uçtan uca)**

| Yöntem | Doğru yüzey | Hayalet | %90 hata | Oda alanı hatası |
|---|---|---|---|---|
| v10.3 kuralları | 155,5 | %3,18 | 53 mm | %14,5 |
| Karma: kurallar + ağın ayıklaması (b > 0,1 atılır) | 152,4 | %2,97 | 52 mm | %9,2 |

- **Yalnız ağ:** derinliği tamamen ağa bıraktığımda (ilk 6 oda, b ≤ 0,1) kurallarla aynı düzeye geldi: doğru yüzey 133 / 146, hayalet %3,0 / %3,3. Daha sıkı eşikler hayaleti silse de odanın büyük kısmını da siliyordu.
- **Kural ayarı:** ayarlanan eşikler görülmemiş odalarda v10.3'ten iyi çıkmadı; ya hayaleti kesip oda ölçüsünü bozdular ya da oda alanı hatasını artırdılar. v10.3 kuralları korundu.
- **Ağın sınırı:** tek bir derinlik karesinden yoğun derinliğin kare başına ölçek hatası görülemiyor. Ağ bu yüzden derinliği belirgin biçimde düzeltemiyor; asıl katkısı hatalı pikselleri tanımak.
- **Varsayılan:** karma kip ayarlarda "Sinir ağıyla hayalet ayıklama (deneysel)" olarak kapalı geliyor. Kazanç küçük ve yalnızca simülatörde ölçüldü. İçe aktarmayı kare başına yaklaşık 65 ms (masaüstü) yavaşlatıyor.

**Kayıt biçimi:** v10.4'ten itibaren Android kayda ham derinliği ve ARCore yoğun derinliğini ayrı ayrı yazar (başlık 136 bayt, bayrak bit0). Birleştirmeyi web tarafı yapar; bu sayede aynı kayıt hem kurallarla hem ağla yeniden işlenebilir. Eski kayıtlar aynen okunur.

Yeniden üretmek için:

```
pip install torch numpy
python3 ml/sim.py 1600 /tmp/sim_tr1.npz 101    # … sim_tr2..4, sim_val (400 kare)
python3 ml/train.py /tmp ml/depthfix.json 8
python3 ml/sim_seq.py /tmp/seq/room1 501       # … room1..12
node ml/fusion_eval.js ml/depthfix.json /tmp/seq/room{1..12}
```

## İkinci gerçek tarama (v10.3)

v10.2 ile oda bütünüyle çıktı (üstten dikdörtgen oda belirgin), ama iki kusur vardı:

- **Havada eğik "perde" yüzeyler:** ARCore'un yoğun derinliği nesne kenarlarında ön ve arka yüzey arasında yumuşak bir rampa çizer (düzgünleştirme). Bu rampalar odanın dışına doğru açılan eğik yüzeyler oluşturuyordu. Artık bakışa 75°'den daha eğik dolgu pikselleri atılıyor; 60°'lik gerçek eğik yüzeyler (uzak zemin) korunuyor (birim testi). Ham derinlik pikselleri bu süzgeçten etkilenmez.
- **Duvarlardaki koyu kareler:** telefon bir karede kamera görüntüsünü veremeyince o karenin rengi tamamen siyah kalıyor ve modelin rengine karışıyordu. Artık böyle karelerin yalnızca derinliği kullanılıyor.

## Gerçek telefon verisine göre düzeltme (v10.2)

İlk gerçek tarama (Redmi Note 12 Pro) çok seyrek çıktı. ARCore belgeleri ve resmi `raw_depth_java` örneği okunup şunlar uygulandı:

- **Derinlik kipi:** her zaman `AUTOMATIC` (destekleniyorsa). Bu kipte hem ham derinlik + güven hem yoğun derinlik alınır. Belgeye göre dokusuz yüzeyler (beyaz duvar) ham derinlikte güven 0 alır; bu pikseller yoğun derinlikle (0,3–5 m) düşük güvenle (50) doldurulur.
- **Kamera pozu:** derinlik görüntüsü, alındığı karenin güncel pozuyla yerleştirilir (resmi örnekteki gibi). Yeni olmayan görüntüyü ARCore bu kareye yeniden yansıtır; eski zaman damgasının pozu kullanılmaz.
- **Füzyon ağırlığı:** eski `güven/255 × 1,5/d²` ağırlığı gerçek veride (düşük güven, 2–4 m) yüzeyleri mesh eşiğine hiç ulaştırmıyordu. Yeni: `(0,3 + 0,7·güven/255) × min(1, max(0,25, 1,2/d))`. Splat eşiği 1 → 0,5.
- **Nokta haritası:** doldurulmuş pikseller de çok açılı doğrulamaya katılır (asılı kalma yine doğrulama ve oyma ile engellenir).
- **Uyarı:** oda sınırı kapanmamış ve zeminin %35'inden azı görülmüşse ölçüler "güvenilmez" diye işaretlenir.

Ölçüm (sentetik oda, beyaz duvar benzetimi: piksellerin %80'i güven 50, ±%1 gürültü): eski ağırlıkla her 3. karede 182 köşe (oda bulunamadı), her 6. karede 0 köşe; yenisinde 61 bin / 6,6 bin köşe. Tüm karelerle eski 16,6 m² (tek oda, eksik), yeni 27,46 m² (gerçek 27,48). Gerçek Kinect kaydında (TUM) doğruluk aynı (ortanca 16,7 → 16,9 mm), kapsama %97,8 → %98,2. Yan etki: sentetik yavaş kayma testinde sanal oda düzeltmesi biraz zayıfladı (yüzey %90: 158 mm, takipsiz 232 mm).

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
| Anahtar kareler | Yavaş hareket (<0,6 rad/s) ve yeni bakış açısı (≥ 20 cm ya da ≥ 15°) olduğunda kamera görüntüsü 320 px genişlikte okunur, derinlik ve pozla birlikte saklanır (JPEG, en çok 250). Keskinlik (Laplace varyansı) ölçülür. | Anahtar kare seçimi: KinectFusion/ORB-SLAM ailesi; bulanıklık: Pech-Pacheco 2000 |
| Fotogerçekçi model | Her anahtar karenin pikselinden ışın atılır, ham derinlikle başlanıp birleştirilmiş TSDF yüzeyine **küre izlemeyle** oturtulur (gürültüsüz konum, keskin renk). Aynı 1,5 cm yüzey hücresine düşen örnekler en iyi görüşe ağırlık verilerek birleşir: w = (cosθ / mesafe)⁴ × keskinlik. Hiçbir fotoğrafta iyi görülmeyen yerler mesh renkleriyle doldurulur. | KinectFusion ışın izleme; ElasticFusion surfel; 2D Gaussian Splatting (disk biçimli Gaussian) |
| Splat çizimi | Her splat yüzeye teğet bir disk. Parça gölgelendiricide piksel ışını disk düzlemiyle kesilir (doğru derinlik); görünürlük + Gauss ağırlıklı toplama + normalleştirme ile komşu diskler yumuşakça harmanlanır, sıralama gerekmez. | Botsch ve ark. 2005, yüzey splatlama |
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

**Fotogerçekçi model** (`node test/splat.test.js`, dokulu sentetik oda; 10 cm dama + 2,5 cm ince desen):

| Ölçüt | Splat | Önceki voksel renkli mesh |
|---|---|---|
| Konum hatası, medyan / %90 | 0,9 / 3,8 mm | 0,9 / 7,8 mm |
| Renk hatası (0–255, ortalama mutlak) | **5,4** | 16,2 |
| Yüzey örnek sayısı | 426 bin | 96 bin köşe |
| Süre (88 anahtar kare, masaüstü) | 2,5 sn | |

COLMAP dışa aktarımı ayrıca sınanır: splatlar `images.txt` pozları ve `cameras.txt` iç parametreleriyle
izdüşürülünce uygulamanın kendi projeksiyonuyla 0,0002 piksel içinde aynı yere düşer.

**Gerçek veri, yeni görüş** (`tools/tum_splat.js`, TUM fr1/room, 640×480 fotoğraflar, mercek bozulması düzeltilmiş):
anahtar karelerin her 5.'si modele katılmaz; o açılardan model çizilip gerçek fotoğrafla karşılaştırılır (3DGS
makalelerindeki ölçüt). Splat ortalama **16,5 dB PSNR**, voksel renkli mesh 15,8 dB; 23 görüşün 16'sında splat
daha iyi. Mutlak değerin düşük olması bu veri kümesinden gelir: Kinect v1'de renk ve derinlik zaman uyumsuz,
pozlama otomatik ve hareket bulanıklığı var. Eğitilmiş 3DGS aynı veride çok daha yüksek değer verir; telefonda
eğitim yapılmadığı için bu bir **ön izleme kalitesidir**, eğitim için COLMAP veri seti dışa aktarılır.

> Sentetik veri gerçek ARCore'dan daha temizdir. Gerçek cihazda beklenen doğruluk, ARCore derinliğinin
> sınırıdır: 0,5–4 m'de tipik hata %1–3. Duvar düzlemlerine yapıştırma bu gürültünün çoğunu ortalar.

## Yerel Android uygulaması (önerilen)

`../RoomScan3D-Android/` aynı arayüzü bir APK içinde çalıştırır; Termux ve sunucu gerekmez. Taramayı Chrome
yerine doğrudan ARCore SDK ile yapar, bu yüzden WebXR'ın vermediği bilgilere erişir:

- **Ham derinlik + güven haritası** (`acquireRawDepthImage16Bits`, `acquireRawDepthConfidenceImage`):
  güveni düşük pikseller füzyona girmez, kalanlar güvenle ağırlıklandırılır.
- **Mercek odağı:** her karede `LENS_FOCUS_DISTANCE` okunur; odak oturmuş karelerde odak→mesafe ilişkisi
  (`1/d = a·D + b`) ARCore derinliğine göre kalibre edilir ve ayrılmış karelerde hata raporlanır
  ("Odak ile mesafe … ortanca sapma %…"). Odak, ARCore derinliğinden **daha kaba** bir ölçüdür; bağımsız bir
  sağlama olarak kullanılır, ölçünün kendisi olarak değil.
- **Tam çözünürlüklü anahtar kareler** ve kameranın **gerçek iç parametreleri** (fotoğraf modeli ve COLMAP için).
- **ToF derinlik sensörü** varsa ARCore yapılandırmasında öncelikli seçilir.
- **"Telefonun yetenekleri" ekranı:** tüm kameralar (odak uzaklığı, görüş açısı, odak kalibrasyonu, eş zamanlı
  açılabilen kamera çiftleri) ve ARCore desteği.

**Sınır:** ARCore aynı anda yalnızca bir kamerayı kullanır; tarama sırasında ikinci lens açılamaz. Geniş açı
ve makro lens yetenek ekranında görünür ama taramaya katılmaz.

Kurulum: APK'yı telefona kopyalayıp aç ("bilinmeyen kaynaklar" izni gerekir). Play Store'dan
**Google Play Services for AR** kurulu olmalı. Redmi Note 12 Pro, ARCore Depth API listesinde yer alıyor.

## ARCore'suz tarama: "Kamerayla tara" (v12)

ARCore kullanmayan ikinci bir yöntem. Telefonun kamerası doğrudan (Camera2) açılır; konum telefonda hesaplanmaz.

- **Kayıt (telefon):** her karede kimlikli noktalar izlenir (KLT). Noktalar son fotoğraftan bu yana görüntü genişliğinin %4,5'i kadar kayınca ya da çoğu kaybolunca yeni fotoğraf alınır; hızlı dönüşte (jiroskop) ve odak oynarken beklenir, bulanık kareler keskinlik kapısıyla elenir. Her fotoğrafla birlikte noktaların piksel yerleri, merceğin odak mesafesi ve yerçekimi yönü (kamera çerçevesinde) kaydedilir. Görüntü sabitleme ve bozulma düzeltmesi kapatılır ki mercek parametreleri sabit kalsın; iç parametreler `LENS_INTRINSIC_CALIBRATION`'dan alınır.
- **Konum (web, `sfm.js`):** hareketten yapı. En geniş açılı iki fotoğraftan 8 nokta yöntemi + RANSAC ile başlanır, diğer fotoğraflar bilinen noktalara göre (PnP) yerleştirilir, yeni noktalar üçgenlenir, ara ara ve sonda tüm kameralar ve noktalar birlikte ayarlanır (mvs.js `jointBA`).
- **Yukarı yön:** yerçekimi sensöründen (tutarsızsa en büyük düzlemden). **Ölçek:** görüntü merkezindeki noktaların uzaklığı ile odak mesafesinin oranı (kalibre ya da yaklaşık kalibre mercekte). Mercek kalibre değilse ölçek bilinmez; sonuç ekranındaki "Ölçeği düzelt" ile gerçek yükseklik girilerek düzeltilir.
- **Model:** konumlar çözüldükten sonra nesne modundaki hat aynen çalışır (fotoğraflardan derinlik haritaları, tutarlılık, model, masadan ayırma).

Sentetik test (60 fotoğraf, konum verilmedi, odak mesafesine %10 gürültü): 60/60 fotoğraf yerleşti, göreli açı hatası 0,000°, yukarı yön hatası 0,08°, ölçek hatası %3,1; model yüzeyi (ölçek düzeltilip hizalandıktan sonra) medyan 0,62 mm. Tarayıcıda JPEG'lerle uçtan uca: yükseklik 22,8 cm (gerçek 22), elle düzeltmeden sonra medyan 1,0 mm. Gerçek telefonda denenmedi; gerçek mercekte odak mesafesi sapması %10–20 olabilir.

Sınırlar: dokusuz, parlak ya da tekrarlayan desenli yüzeylerde nokta izlenemez. Yalnızca dönerek (yer değiştirmeden) çekilen fotoğraflardan konum çözülemez: nesnenin çevresinde yürüyerek ya da yana kayarak çek. Genişlik/derinlik eksenleri yatayda keyfî döner; yükseklik masadan ölçülür.

## Sanal oda modu (v8)

Ana ekrandaki **"Sanal oda modu"** düğmesiyle açılır (yerel uygulamada ve WebXR'da). Normal taramada telefonun konumu
tamamen ARCore'a bırakılır; ARCore yanılırsa (kayma, ani sıçrama, takibin kaybolup başka yerde yeniden başlaması)
aynı duvar ikinci kez ve yanlış yere işlenir. Sanal oda modunda taranan oda **kalıcı bir modeldir** ve telefon bu
modelin içinde ayrıca takip edilir: her kare, ARCore'un konumuyla modele işlenmeden önce o modele hizalanır.

- **Kalıcı oda + sanal telefon:** ekranın altında taranmış odanın canlı maketi ve içinde telefonun konumu, bakış
  yönü ve yürüdüğün yol görünür (Arkadan / Üstten görünüm, parmakla döndürülebilir). Yeşil: takipte, sarı: farkı
  inceleniyor, kırmızı: telefon odada bulunamadı. Kamera görüntüsündeki noktalar da artık silinmez; her 5 cm'lik
  hücrede en güvenilir nokta kalır.
- **Ufak sapmalar yok sayılır:** hizalama farkı bir ölü bölgenin (en az 4 cm / 2°, ayrıca hizalamanın kendi
  gürültüsünün 1,5 katı) altındaysa hiçbir şey değiştirilmez. Daha büyük bir fark ancak ardışık karelerde ve en az
  0,8 sn boyunca tutarlıysa, adayların ortalamasıyla düzeltilir; tek karelik gürültü kalıcı olmaz.
- **ARCore sıçramaları:** telefonun fiziksel olarak imkânsız hızla yer değiştirdiği karede yeni konum modelle
  karşılaştırılır. Model onu doğruluyorsa ya da 1,2 sn boyunca hiçbir kare modelle çelişmiyorsa ARCore'a güvenilir.
  Çelişiyorsa (görülen duvar modelde başka yerde, ya da kamera bilinen bir duvarın arkasından bakıyor) kareler
  bekletilir ve telefon odada yeniden aranır: önce son konumun çevresinde, sonra tüm odada (duvarların üstten
  haritasında 2B arama + 3B hizalama). Bulununca bekletilen kareler doğru konumla geri işlenir. Simetrik bir odada
  iki konum eşit derecede uyuyorsa hiçbiri seçilmez.
- **Daha yoğun algılama:** yerel uygulamada ARCore'un yoğun (doldurulmuş) derinliği ham derinliğin boşluklarını
  doldurur; ham ve güvenilir pikseller her zaman önceliklidir.
- **"Yeni bölge olarak devam":** telefon uzun süre bulunamazsa (ör. modelde hiç olmayan bir yere geçildiyse)
  bu düğmeyle o andan itibaren ARCore'un konumu kabul edilir.

**Doğrulama** (`test/tracker.test.js`, `tools/tum_eval.js TRACK=1`):

| Senaryo | Takipsiz | Sanal oda |
|---|---|---|
| Sentetik, ARCore 96 cm / 9° sıçrıyor: yüzey hatası %90 | 1283 mm | 7,6 mm |
| Sentetik, telefon 5,4 m / 100° "kaçırılıyor": yüzey hatası %90 | 902 mm | 8,8 mm |
| Sentetik, yavaş kayma (12 cm + 2,5°): yüzey hatası %90 | 212 mm | 125 mm |
| Gerçek Kinect kaydı (TUM fr1/room), sıçrama yok | p90 40 mm | p90 40 mm, 0 düzeltme (zarar yok) |
| Gerçek kayıt, 40 cm / 12° sıçrama: kapsama / konum hatası | 0,82 / — | 0,977 / 1,4 cm |
| Gerçek kayıt, 1,2 m / 60° sıçrama: konum hatası | 103 cm | 1,2 cm |

**Sınırlar:** modelde hiç görülmemiş bir yerde biriken kayma, ancak bilinen bir yer yeniden görüldüğünde
düzeltilebilir (yavaş kayma satırı bu yüzden yalnızca kısmen iyileşiyor). Telefonun yeniden bulunması için
haritalanmış duvarların görünmesi gerekir. Gerçek bir telefonda henüz denenmedi.

## Kesintisiz tarama ve çok açıdan doğrulanan noktalar (v10)

- **Havada asılı nokta yok:** yerel uygulamanın kamera üstündeki noktaları artık her ölçümü kalıcı tutmuyor
  (`PointMap.kt`). Her nokta aday olarak başlar; aynı yüzey **en az 5 cm öteden** (ya da yerinde dönerken
  görüntünün çeyreği kadar kaymış hâlde) yeniden ölçülünce gösterilir. Kamera bir noktanın arkasını ölçüyorsa
  (3×3 komşulukta her şey daha uzaktaysa) nokta boşlukta asılı demektir: gizlenir, iki çelişkide silinir.
  Gösterilen konum hücreye düşen tüm ölçümlerin ortalamasıdır; farklı açılar birbirini düzeltir. Kenar
  ("uçan") pikseller ve ARCore'un tahminle doldurduğu derinlik noktaya dönüşmez. Renk: turuncu = 2 konumdan,
  yeşil = 5+ konumdan doğrulandı. Sentetik odada (derinliğin %3'ü hatalı): eski yöntemde noktaların %23'ü
  duvardan 10 cm'den uzakta, yeni haritada %0.
- **Derinlik–poz eşlemesi (v10.1):** v10'da yalnızca zaman damgası kameranınkiyle birebir aynı olan derinlik
  kaydediliyordu; bir telefonda bu hiç tutmadı ve kayıt 0 karede kaldı. Artık her yeni derinlik görüntüsü alınır ve
  kendi zaman damgasındaki kamera pozuyla (son 60 karelik poz geçmişinden) eşlenir. Ham derinlik gelmezse yoğun
  derinliğe geçilir, güven görüntüsü gelmezse orta güven verilir. Kayıt 0 karede kalırsa ekranda nedeni
  (ham derinlik yok / aynı derinlik / hızlı / hareketsiz / güven yok / hata) sayılarla görünür.
- **Durmadan kayıt:** derinlik kaydı yalnızca çok hızlı dönüşte (> ~115°/sn) durur (önce 70°/sn); "çok hızlı"
  uyarısı yine 70°/sn'de çıkar. Hareketsizken kare aralığı 0,25 → 0,15 sn.
- **Durmadan fotoğraf:** anahtar kare artık telefonun yavaşlamasını ve odağın oturmasını beklemiyor: her yeni bakış
  açısında (12 cm ya da 10°; önce 20 cm / 15°) sunulur, son karelerin ortanca keskinliğinin %70'ine ulaşan alınır;
  bulanık kareler sürerse 0,8 sn sonra eşik düşer. En çok 500 foto (tarayıcıda 350).
- **Denenip varsayılan kapatılan:** TSDF'de geliş açısına göre ağırlık (eğik görülen ölçüm daha az etkili). Sentetik
  sahnede ya oda ayrımını bozdu (kapı eğik görüldüğü için) ya da yüzey hatasını artırdı (%90'lık dilim 16 → 21 mm);
  gerçek TUM kaydında fark yok. `angleWeight: true` ile açılabilir.

## Optimizasyonlar (v9)

Ölçümler `tools/bench.js` ile (sentetik iki odalı kayıt, 240 kare, 160×120 derinlik, 3 cm voksel; bu
geliştirme makinesinde; telefon birkaç kat yavaştır, oranlar benzerdir):

| Adım | v8 | v9 | Nasıl |
|---|---|---|---|
| Kare başına füzyon | 6,8 ms | 5,9 ms | izdüşüm satır boyunca adım adım (voksel başına 1 bölme), blok aramalarında önbellek |
| Canlı önizleme (10 karede bir) | 108 ms | 62 ms | hızlı mesh çıkarımı |
| Bitişte mesh çıkarımı | 565 ms | 295 ms | typed array tamponlar, blok başına köşe tablosu (sayısal Map anahtarları yerine), renk yalnızca yüzey geçen hücrede okunur |
| Splat delik doldurma | 184 ms | ~135 ms | 30 bitlik tam sayı hücre anahtarı |
| Kayıt içe aktarma (füzyon) | tek işçi | paralel işçiler | aşağıda |

**Paralel füzyon (kayıt içe aktarma):** ana işçi her kare için hangi bloğun hangi işçide güncelleneceğini ve kenar
maskesini bir kez çıkarır (`planFrame`), yardımcı işçiler (telefonda en çok 4) yalnızca kendi bloklarının vokselini
günceller; bitişte bloklar sıfır kopyayla birleştirilir. Bloklar birbirinden bağımsız olduğundan sonuç tek işçiyle
**voksel voksel aynıdır** (`test/parallel.test.js`). Kare başına süre (3 yardımcı): 5,7 ms → plan 1,0 ms + yardımcı
başına 1,6 ms. Sanal oda modunda takip ayrı bir 4 cm hacimde ana işçide yürür. Ayrıca içe aktarmada iki darboğaz
giderildi: işçi kuyruğu 5 ms'lik zamanlayıcıyla yoklanıyordu (artık iş bitince uyanır), anahtar kare JPEG'leri sırayla
okunuyordu (artık önden, aynı anda). 4 çekirdekli test makinesinin tarayıcısında kare besleme 1,19 sn → 0,78 sn.

**Android:** ekrandaki kalıcı nokta bulutu (250 bine kadar nokta) her karede baştan GPU'ya gönderiliyordu (4 MB'a
kadar); artık GPU tamponunda (VBO) duruyor ve yalnızca değişen aralık yükleniyor. Nokta hücre tablosu kutulamasız
(`LongIntMap`, çöp üretmez), derinlik/güven/yoğun derinlik görüntüleri satır başına toplu kopyalanıyor, anahtar kare
NV21 dönüşümü satır başına toplu kopya (çoğu cihazdaki V,U sıralı düzlem doğrulanarak).

## Gereksinimler (tarayıcı sürümü)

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
5. Fotogerçekçi model için yüzeylere farklı açılardan ve önden bak; durup bakmak net fotoğraf demektir. Sayaçtaki
   "foto" sayısı alınan anahtar kareleri gösterir.

## Çıktılar

- **PLY**: renkli, normalli mesh (MeshLab, CloudCompare, Blender). Yorum satırında rapor ve yürüyüş yolu saklanır;
  dosya yeniden açılınca oda analizi aynen tekrarlanır.
- **OBJ**: köşe renkli mesh.
- **Temiz model OBJ**: zemin, tavan ve düz duvarlar; kapı ve pencereler boşluk olarak kesilmiş, renkler taramadan.
  Blender, SketchUp ve Sweet Home 3D'ye aktarmak için. Görüntüleyicide "Model: ham/temiz" ile karşılaştırılır.
- **SVG**: ölçülü kat planı (1 m = 100 birim), tüm odalar, kapı yayları ve pencere sembolleri.
- **DXF**: AutoCAD/LibreCAD/QCAD için kat planı (metre). Katmanlar: DUVAR, KAPI, PENCERE, ACIKLIK, YAZI.
- **Splat PLY (3DGS)**: fotogerçekçi model, standart 3D Gaussian Splatting biçiminde (konum, normal, `f_dc` renk,
  opaklık, ölçek, dönüş). [SuperSplat](https://superspl.at/editor) (tarayıcıda), LichtFeld Studio ve diğer 3DGS
  görüntüleyicileri açar. Koordinatlar COLMAP kuralında (Y aşağı), metre. Uygulamaya geri yüklenince fotogerçekçi
  görünümle açılır. Yalnızca DC renk vardır (bakış açısına göre değişen parlama yok).
- **COLMAP veri seti (ZIP)**: `images/` (anahtar kare JPEG'leri), `sparse/0/cameras.txt`, `images.txt`
  (ARCore pozları, metre), `points3D.txt` (başlangıç noktaları). NVIDIA ekran kartlı bir bilgisayarda
  LichtFeld Studio, gsplat ya da Nerfstudio ile **gerçek 3DGS eğitimi** için doğrudan kullanılır; FeedForward
  hattının ürettiği veri setinin aynısıdır, ama pozlar tahmin değil ölçümdür ve ölçek gerçek metredir.
- **JSON**: oda oda alan, çevre, net duvar alanı, poligon köşeleri, her duvarın uzunluğu, kapı/pencere genişliği,
  denizlik ve üst kotu.

## Bilinen sınırlar

- Çok oda, tek bir taramada kapılardan geçilerek çıkarılır. Ayrı taramaları birleştirme yoktur.
- Duvar kalınlığı ölçülmez (iki oda arasındaki duvar iki ayrı çizgidir).
- Tavan ve duvarların üst kısmı taranmazsa duvara yaslı uzun mobilyalar duvar sayılabilir. Uygulama uyarır.
- Pencere için camdan ötesinin ya da üstte lentonun görülmesi gerekir; görülmezse "görünmeyen" denir.
- Gerçek dünyada oda düzeni yalnızca tek bir veri kümesinde (TUM fr1/room) denendi. Bu kayıtta referans oda
  ölçüsü yok, yani gerçek odada alan doğruluğu henüz ölçülmedi. Telefonda deneme geri bildirimi gerekiyor.
- Fotogerçekçi model eğitilmiş bir 3DGS değildir: renk her yüzey noktasında tek (bakış açısına göre değişmez),
  ince nesneler (askı, kablo) kalın ya da eksik çıkabilir. Kalite ARCore'un poz doğruluğuna bağlıdır.
- Kamera görüntüsü okunamayan cihazlarda (camera-access yok) fotogerçekçi model üretilmez; mesh renksiz kalır.
- 1,2 m'den dar koridorlarda kapatma yarıçapı otomatik küçülür, ölçü doğruluğu düşebilir.

## Dosyalar

- `index.html`: arayüz, WebXR döngüsü, mesh görüntüleyici
- `room-view.js`, `live.html`: sanal oda modunun canlı maketi (WebXR'da ve yerel uygulamanın küçük penceresinde)
- `mvs.js`, `mvs-worker.js`: nesne modu (fotoğraf konumu düzeltme, derinlik haritaları, birleştirme, renk; çok iş parçacıklı)
- `sfm.js`: ARCore'suz tarama için hareketten yapı (8 nokta + RANSAC, PnP, ortak demet ayarı; yukarı yön yerçekiminden, ölçek odaktan)
- `tsdf-worker.js`: sanal oda takibi (`RoomTracker`), TSDF füzyonu, mesh çıkarımı, anahtar kareler ve splat üretimi (Web Worker)
- `scan-core.js`: TSDF, Surface Nets, oda analizi, temiz model, splatlar, PLY/OBJ/SVG/DXF/3DGS/COLMAP/ZIP (tarayıcı, Worker ve Node'da ortak)
- `server.js`: bağımlılıksız sunucu (`/api/scan`, `/api/scans`, `/api/capture`, isteğe bağlı HTTPS)
- `test/`: sentetik sahne, çekirdek, splat, tarayıcı, yerel kayıt (`native.test.js`) ve yerel uygulama arayüzü (`native-browser.test.js`), sanal oda takibi (`tracker.test.js`), paralel füzyon (`parallel.test.js`) canlı pencere (`room-browser.test.js`), nesne modu (`mvs.test.js`, `object-browser.test.js`, sahne: `object-scene.js`) testleri
- `tools/`: performans ölçümü (`bench.js`), gerçek veri (TUM RGB-D) dönüştürücü, mesh doğrulaması (`tum_eval.js`), splat yeni görüş testi (`tum_splat.js`)

## Kaynaklar

- Çok görüşlü stereo, piksel bazında görüş seçimi ve tutarlılık süzgeci (COLMAP MVS, Schönberger ve ark. 2016): https://demuc.de/papers/schoenberger2016mvs.pdf
- Afin yama hizalaması (Lucas-Kanade 20 Years On, Baker ve Matthews): https://www.ri.cmu.edu/pub_files/pub3/baker_simon_2002_3/baker_simon_2002_3.pdf
- Demet ayarı (Bundle Adjustment — A Modern Synthesis, Triggs ve ark.): https://lear.inrialpes.fr/pubs/2000/TMHF00/Triggs-va99.pdf
- SDF'ye doğrudan hizalama ile kamera takibi (Bylow ve ark. 2013): https://www.roboticsproceedings.org/rss09/p35.pdf
- Korelasyonlu tarama eşleme, yeniden konumlama (Cartographer, Hess ve ark. 2016): https://research.google/pubs/real-time-loop-closure-in-2d-lidar-slam/
- WebXR Depth Sensing: https://immersive-web.github.io/depth-sensing/
- ARCore Raw Depth: https://developers.google.com/ar/develop/java/depth/raw-depth
- Chisel, mobilde TSDF: https://personalrobotics.cs.washington.edu/publications/dryanovski2017chisel.pdf
- ARCore + TSDF (ISPRS 2022): https://isprs-archives.copernicus.org/articles/XLIII-B2-2022/201/2022/
- ARCore desteklenen cihazlar: https://developers.google.com/ar/devices
- ARCore Camera2 / ImageMetadata: https://developers.google.com/ar/reference/java/com/google/ar/core/ImageMetadata
- TUM RGB-D veri kümesi (gerçek veri doğrulaması, `tools/`): https://cvg.cit.tum.de/data/datasets/rgbd-dataset
- 3D Gaussian Splatting (Kerbl ve ark. 2023): https://repo-sam.inria.fr/fungraph/3d-gaussian-splatting/
- 2D Gaussian Splatting (Huang ve ark. 2024): https://surfsplatting.github.io/
- Yüzey splatlama (Botsch ve ark. 2005): https://www.graphics.rwth-aachen.de/publication/0123/
- COLMAP metin biçimi: https://colmap.github.io/format.html
- LichtFeld Studio: https://github.com/MrNeRF/LichtFeld-Studio
- Apple RoomPlan: https://machinelearning.apple.com/research/roomplan
- Polycam kat planı hattı: https://poly.cam/blog/how-we-turn-raw-spatial-data-into-a-floor-plan-you-can-build-from-inside-polycams-floor-plan-pipeline
