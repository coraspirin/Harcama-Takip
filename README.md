# Harcama Takip

Çok kullanıcılı ev muhasebesi uygulaması: gelir/gider, bekleyen ödemeler, bütçe
ve raporlar. Her kullanıcının verisi
tamamen izoledir; ayrıca yalnızca hesap yönetimi yapan, **hiçbir finansal veriye
erişemeyen** bir süper admin rolü vardır.

## Özellikler

| Alan | Kapsam |
| --- | --- |
| Özet | Bu ay gelir/gider · serbest para · günlük harcanabilir · yaklaşan ödemeler · borç özeti |
| İşlemler | Gelir/gider CRUD · tarih, kategori, tutar aralığı ve açıklama filtreleri · toplu silme · açıklamadan kategori önerisi (geçmiş işlemlere göre) |
| Hızlı ekleme | Her sayfada sağ alttaki "+" butonu · tutar + son kullanılan kategori chip'leri · "Kaydet ve yeni" · PWA kısayolu (`/hizli-ekle`) |
| Kategoriler | Varsayılan iskelet · sabit/değişken ayrımı · kullanımdaysa arşivleme |
| Bekleyen ödemeler | Planlanan ödeme/alacak · fatura · abonelik · taksit (3/12 ilerleme) · yıllık giderlerin aylık payı · tekrar eden ödeme önerileri |
| Bütçe | Genel ve kategori bazlı aylık limit · günlük harcanabilir tutar · ay sonu tahmini · serbest para |
| Borçlar | Kredi, kredi kartı, kişilere borç/alacak · bitme tahmini (KKDF + BSMV dahil faiz) · fazladan ödeme etkisi · çığ/kartopu |
| Birikimler | Hedefler · aylık gereken tutar · ulaşma tahmini · acil durum fonu önerisi |
| Takvim | Gün gün gelir ve ödemeler · nakdin sıkıştığı günler |
| Raporlar | Aylık özet · yıllık özet (önceki yıl karşılaştırması, aylık grafik, kategori listesi, sabit/değişken gider) · kategori kırılımı · 12 aylık trend · gidişat tahmini ("ayda X az harcarsam") · ay kapanışları |
| Uyarılar | Vade hatırlatma · limit %80/%100 · anormal harcama · ay kapanış özeti (uygulama içi + Home Assistant) |
| Veri | JSON dışa/içe aktarım (birleştir veya üzerine yaz) · onaylı sıfırlama |
| Süper admin | Kullanıcı yönetimi · şifre sıfırlama · işlem günlüğü |
| Opsiyonel | PWA (ana ekrana ekleme) · Home Assistant bildirimleri |

## Teknoloji

| Katman | Kullanılan |
| --- | --- |
| Frontend | React 18 + Vite + TypeScript + Tailwind CSS v4 + recharts + lucide-react |
| Backend | Node.js + Express + TypeScript |
| Veritabanı | SQLite (`node:sqlite` — yerleşik, native derleme yok) |
| Kimlik doğrulama | JWT (access + refresh), httpOnly cookie, bcrypt |
| Zamanlanmış görev | node-cron |
| Deploy | Docker Compose — tek container |

## Kurulum (geliştirme)

Gereksinim: **Node.js 26 (LTS)** (`node:sqlite` ve TypeScript'in doğrudan
çalıştırılması için). `node:sqlite` deneysel olduğundan sürüm bilinçli olarak
sabit tutulur (`.nvmrc`, `engines`, Dockerfile ve CI aynı sürümü kullanır).

```bash
cp .env.example .env      # değerleri doldurun (aşağıya bakın)
npm install               # kök bağımlılıkları
npm run install:all       # server + client bağımlılıkları
npm run dev               # server :4000, client :5173
```

Tarayıcıda `http://localhost:5173`. Vite, `/api` isteklerini `:4000` adresine
yönlendirir; böylece geliştirmede de her şey aynı origin'den görünür ve httpOnly
cookie'ler CORS ayarı gerektirmeden çalışır.

## Docker ile çalıştırma

```bash
cp .env.example .env      # JWT_* ve ENCRYPTION_KEY değerlerini MUTLAKA değiştirin
docker compose up -d --build
```

`http://SUNUCU_IP:4000` adresinde yayına girer. Veritabanı `harcama-data`
volume'ünde kalıcıdır.

**Eski (hesap/OCR içeren) sürümden geçiş:** Veritabanı şeması baştan yazıldı ve
eski veri taşınmaz. Eski bir volume ile açılırsa uygulama başlamaz ve
veritabanının sıfırlanmasını ister. Sunucuda bir kez:

```bash
docker compose down
docker volume ls | grep harcama-data          # tam adı bulun (<proje>_harcama-data)
docker volume rm <proje>_harcama-data
docker compose up -d --build                  # /kurulum ekranı yeniden açılır
```

**Root olmayan kullanıcıya geçiş (tek seferlik):** Container artık `node`
kullanıcısıyla (uid/gid 1000) çalışır. Yeni kurulumlarda bir işlem gerekmez;
ancak bu değişiklikten önce oluşmuş bir volume root sahiplidir ve veritabanına
yazılamaz. Mevcut sunucuda güncellemeden önce bir kez:

```bash
docker compose down
docker volume ls | grep harcama-data          # tam adı doğrulayın (<proje>_harcama-data)
docker run --rm -v harcama-takip_harcama-data:/data alpine chown -R 1000:1000 /data
docker compose up -d --build
```

Volume adı compose proje adına (genellikle klasör adı) bağlıdır; yukarıdaki
`harcama-takip_harcama-data` yerine `docker volume ls` çıktısındaki adı yazın.

Sunucuda 4000 portu doluysa `docker-compose.yml`'i düzenlemeyin (her `git pull`'da
çakışır) — `.env` içine `HOST_PORT=4001` yazmanız yeterlidir. Ağ oluşturulurken
"Pool overlaps" hatası alırsanız aynı şekilde `.env` içine boş bir aralık yazın:
`DOCKER_SUBNET=172.31.7.0/24`.

`.env` içindeki `DATA_DIR` ve `CLIENT_DIR` satırları
**yalnızca yerel geliştirme içindir**; Docker'da compose bunları container içi
değerlerle ezer. Bırakmanız zararsızdır.

Sırları sunucuda üretmek için:

```bash
openssl rand -base64 48 | tr -d '\n=+/'   # JWT_ACCESS_SECRET (ve ayrıca REFRESH)
openssl rand -base64 32                   # ENCRYPTION_KEY (32 bayt olmalı)
chmod 600 .env
```

## Sunucuya yayın

Güncellemeler `scripts/deploy.sh` ile yapılır (geliştirme makinesinden; Git Bash
veya Linux). Script seçilen commit'i `git archive | ssh` ile sunucuya kopyalar,
`docker compose up -d --build` çalıştırır ve container `healthy` olana kadar bekler.

**Kurulum (bir kez):** Sunucudaki ilk kurulum yukarıdaki "Docker ile çalıştırma"
bölümüne göre elle yapılır (`.env` sunucuda hazır olmalıdır). Sonra repo kökünde
`.deploy.env` oluşturun (`.deploy.env.example`'dan kopyalayın; gitignore'ludur):

```bash
DEPLOY_TARGET=kullanici@sunucu-adresi   # ssh hedefi (anahtar ile giriş önerilir)
DEPLOY_PATH=/opt/harcama-takip          # sunucudaki dizin (tek tırnak içermemeli)
DEPLOY_HEALTH_URL=http://sunucu-adresi:4001/api/health   # opsiyonel
```

Aynı değişkenler ortam değişkeni olarak da verilebilir.

**Kullanım:**

```bash
npm run deploy                                  # HEAD: lint + typecheck + test, sonra yayın
bash scripts/deploy.sh --dry-run --skip-checks  # yalnızca ne yapılacağını yazdırır
bash scripts/deploy.sh --ref v1.2.0 --yes       # belirli tag/commit, sorusuz
```

| Bayrak | Anlamı |
| --- | --- |
| `--ref <commit\|tag>` | Yayınlanacak ref (varsayılan `HEAD`) |
| `--skip-checks` | Yerel lint/typecheck/test adımını atlar |
| `--dry-run` | Hiçbir uzak komut çalıştırmaz (ssh çağrılmaz) |
| `--yes` | Onay sorularını (ör. commit `origin/main`'de değil) otomatik kabul eder |
| `--help` | Yardım |

**Yaptıkları:** takipli dosyalarda değişiklik yoksa devam eder; commit
`origin/main`'de değilse uyarıp onay ister; dosyaları kopyalar (sunucudaki `.env`,
logo ve `harcama-data` volume'üne dokunmaz); sunucuda `.env` yoksa durur; en fazla
~120 sn health bekler, başarısızlıkta son 50 satır logu gösterir; başarıda
`$DEPLOY_PATH/.deployed-commit` dosyasına commit hash'ini yazar ve `memory.md`
için bir satır önerir.

**Yapmadıkları:** `memory.md`'yi otomatik değiştirmez; ilk kurulumu yapmaz;
volume `chown` geçişini yapmaz (yukarıdaki "Root olmayan kullanıcıya geçiş" adımı
elle yapılır; sunucuda `.deployed-commit` yoksa script bunu hatırlatır); sunucuda
silinmiş dosyaları temizlemez.

## İlk süper admin hesabının oluşturulması

Seed script'i veya ortam değişkeniyle şifre **yoktur**. Uygulama ilk kez
açıldığında `/kurulum` ekranı gösterilir; burada kullanıcı adı ve şifre
belirleyerek ilk süper admin hesabı oluşturulur. Kurulum tamamlandıktan sonra bu
ekran kalıcı olarak kapanır — ikinci bir süper admin buradan oluşturulamaz.

Normal kullanıcılar için **açık kayıt ekranı yoktur**; kullanıcıları yalnızca
süper admin oluşturur (`/admin/kullanicilar`).

## Ortam değişkenleri

Tümü ve açıklamaları için [.env.example](.env.example). Üretimde mutlaka
değiştirilmesi gerekenler:

| Değişken | Açıklama |
| --- | --- |
| `JWT_ACCESS_SECRET` | Access token imzalama sırrı (min. 32 karakter) |
| `JWT_REFRESH_SECRET` | Refresh token sırrı (access'ten farklı olmalı) |
| `ENCRYPTION_KEY` | Home Assistant token'ının AES-256-GCM anahtarı, base64 32 bayt |
| `COOKIE_SECURE` | HTTPS arkasındaysanız `true` |
| `HA_ALLOWED_HOSTS` | Home Assistant için izinli host listesi, virgülle ayrılmış (örn. `homeassistant.local,192.168.61.10,ha.example.com:8123,*.example.org`). Girdiler küçük harfe çevrilir; port yazılmışsa host+port, yazılmamışsa yalnız host eşleşir (her port). Joker yalnızca başta `*.` olabilir ve yalnız alt alan adlarını kapsar (`*.example.org`, `example.org`'un kendisini kapsamaz). Geçersiz girdi açılışta hata verir. Boş/tanımsız = kısıtlama yok. Adreste kullanıcı adı/parola her durumda reddedilir ve yönlendirmeler (3xx) izlenmez. Özel IP / DNS rebinding engelleme kapsam dışıdır. |
| `LOG_LEVEL` | Log seviyesi: `fatal`, `error`, `warn`, `info` (varsayılan), `debug`, `trace`, `silent` |

Üretim modunda (`NODE_ENV=production`) bu değerler varsayılanda bırakılırsa
uygulama **açılmaz**. `.env` `.gitignore` içindedir.

## Proje yapısı

```
server/src/
  config/env.ts          ortam değişkeni doğrulama (zod)
  db/                    SQLite bağlantısı, migration'lar ve repository modülleri
  lib/                   money (kuruş aritmetiği), date, errors, validation
  middleware/            auth (rol kontrolü), rate limit, hata yönetimi
  routes/                API uçları
  routes/admin/          süper admin uçları (diğerlerinden tamamen ayrı)
  services/              tahminler (borç, birikim, gidişat, limit hızı), uyarılar, zamanlanmış görev,
                         tekrar tespiti, veri aktarımı, kripto, Home Assistant
client/src/
  components/            yeniden kullanılabilir UI + grafikler
  pages/ · pages/admin/  kullanıcı ve süper admin sayfaları
  context/AuthContext    oturum ve rol yönetimi
  services/              backend API çağrıları
```

## Testler

```bash
npm test                  # server (node --test) + client (Vitest)
npm test --prefix server  # yalnızca sunucu
npm test --prefix client  # yalnızca arayüz (Vitest + Testing Library)
```

Sunucu testleri ayrı bir koşucu veya derleme adımı gerektirmez. Sunucu kapsamı: kuruş aritmetiği ve
taksit bölme, faiz senaryoları, **veri izolasyonu** (her kullanıcı yalnızca kendi
verisi), rol ayrımı, token rotasyonu ve yeniden kullanım tespiti, rate limit,
zamanlanmış görev idempotency'si, eski kurulumdan migration,
export→reset→import round-trip.

Arayüz testleri (`client/src/**/*.test.ts(x)`): `lib/format.ts` biçimleyicileri,
`MoneyInput` (imleç/tutar bozulması regresyonu) ve `App.tsx` rol bazlı yönlendirme.

## Tasarım kuralları

- **Tüm parasal tutarlar kuruş (integer) cinsinden saklanır.** Float, faiz ve
  taksit hesabında yuvarlama hatası biriktirir. Taksit bölmede artan kuruş ilk
  taksitlere dağıtılır; toplam daima korunur.
- Tarihler veritabanında `YYYY-MM-DD` metni; ekranda `gg.aa.yyyy`. Tarih
  aritmetiği metin üzerinden yapılır — saat dilimi kaynaklı gün kaymaları olmaz.
- **Borç ödemesi ve birikim gider değildir.** Ayrı tablolarda tutulur; nakit
  akışında (serbest para, gidişat) ayrı satır olarak düşülür.
- **Tahminler "tahmini"dir.** Borç faizi aylık işletilir (bankalar günlük
  işletir), gidişat geçmiş ayların ortalamasını ileri taşır. Ekranda her zaman
  belirtilir.
- **İşlem bir hesaba bağlı değildir.** Banka, hesap ve kart ekstresi takibi
  yoktur; işlem tarih + tutar + gelir/gider + kategori + açıklamadan ibarettir.
- **Harcama, yapıldığı anda gider olarak girilir** (kartla da olsa). Kart
  borcunu ya da krediyi ödemek ikinci bir gider değildir; çift sayımı önlemek
  için borç ödemeleri gelir/gider tablosuna yazılmaz.
- Her tablo `user_id` içerir ve **her sorgu** oturum sahibinin id'siyle
  filtrelenir. Başkasının kaydına erişim 403 değil **404** döner — kaydın var
  olup olmadığı sızdırılmaz.
- Kullanımdaki kategori silinmez, **arşivlenir** (geçmiş işlemlerin izi
  kaybolmasın). Kullanıcı silinince tüm verisi de silinir; etkisi önceden
  gösterilip onaylanır.
- Uygulama ilk açıldığında örnek/demo veri **oluşturulmaz**; boş durum ekranları
  gösterilir. Yeni kullanıcıda yalnızca varsayılan kategori iskeleti kurulur.

## Güvenlik notları

- Şifreler bcrypt (cost 12) ile hash'lenir; refresh token'lar veritabanında
  SHA-256 hash'li tutulur ve her yenilemede döndürülür. İptal edilmiş bir token
  tekrar kullanılırsa o oturumun tüm zinciri kapatılır.
- Kullanıcı her istekte veritabanından tazelenir: pasife alınan hesap, elindeki
  geçerli token ile de işlem yapamaz.
- Süper admin bir şifreyi sıfırlayıp o kullanıcı olarak giriş yapabilir — bu, rol
  ayrımının kaçınılmaz sınırıdır. Mitigasyon: işlem audit log'a yazılır ve
  kullanıcı ilk girişte şifresini değiştirmek zorundadır.

## Opsiyonel özellikler

**PWA** — Ana ekrana eklenip uygulama gibi açılır; uygulama kabuğu önbelleğe
alınır. Tam offline veri senkronizasyonu kapsam dışıdır ve `/api` yanıtları asla
önbelleğe alınmaz (bayat veri göstermek, hiç göstermemekten kötüdür). Kurulum
HTTPS gerektirir (`localhost` istisna).

**Home Assistant** — Ayarlar → Home Assistant bölümünden sunucu adresi, uzun
ömürlü erişim token'ı ve bildirim hedefi tanımlanır; "Test bildirimi gönder" ile
doğrulanır. Açıkken günlük tarama (08:00), yaklaşan ödeme uyarılarını telefona da
gönderir; gönderilemeyenler 09:00–20:00 arası saatlik yeniden denenir ve bugün
ödenmemiş kayıtlar için 21:00'de bir akşam hatırlatması gider. Geri sayımdan
yalnızca "bugün" uyarısı dış kanala gider; "N gün sonra" uyarıları uygulama
içinde kalır. Gecikmiş kayıtlar sabah uyarısıyla dış kanala gitmeye devam eder;
21:00 hatırlatması yalnızca bugün vadeli, ödenmemiş kayıtlara gider. Kapalı veya erişilemez olsa da uyarılar uygulama içindeki bildirim
zilinde görünmeye devam eder. Sunucu adresi değiştirilirse güvenlik gereği
erişim token'ı yeniden girilmelidir (kayıtlı token yalnızca aynı adrese gönderilir).
