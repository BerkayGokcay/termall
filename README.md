<p align="center"><picture><source media="(prefers-color-scheme: light)" srcset="build/logo-light.png"><img src="build/logo.png" alt="TermAll" width="420"></picture></p>

# TermAll

Windows ve Linux için hafif terminal çoklayıcı (Electron + xterm.js + node-pty). Kategorili sekmeler, bölünmüş
paneller, çökme/yeniden başlatma sonrası oturum geri yükleme ve AI CLI (Claude Code, Gemini CLI, Codex,
Antigravity) oturum takibi.

## Kurulum

[Releases](https://github.com/BerkayGokcay/termall/releases) sayfasından indir:

| Sistem | Dosya | |
| --- | --- | --- |
| Windows | `TermAll Setup x.y.z.exe` | Çift tıkla; kurulur, masaüstü ve Başlat menüsü kısayolu oluşur |
| Windows (kurulumsuz) | `TermAll x.y.z.exe` | Taşınabilir; doğrudan çalışır |
| Linux | `TermAll-x.y.z.AppImage` | `chmod +x TermAll-*.AppImage && ./TermAll-*.AppImage` |
| Debian / Ubuntu | `termall_x.y.z_amd64.deb` | `sudo apt install ./termall_*.deb` |

Windows imzasız olduğu için ilk açılışta SmartScreen "Yine de çalıştır" diyebilir.

**Shell'ler:** Windows'ta PowerShell 7 / Windows PowerShell / cmd / Git Bash; Linux'ta varsayılan shell'in
(`$SHELL`) ile bash, zsh, fish. Klasör takibi ve son komut PowerShell, bash, zsh ve fish'te çalışır (cmd'de yalnızca klasör).

## Geliştirme

```bash
npm install     # Electron'u da indirir
npm start       # kaynaktan çalıştır
npm test
npm run dist    # bulunduğun sistem için kurulum dosyaları → dist/
```

Yeni sürüm: `package.json` sürümünü artır, `git tag vX.Y.Z && git push --tags`. GitHub Actions Windows ve Linux
paketlerini derleyip Release'e ekler.

## Kısayollar ve Kullanım

| Kısayol / Eylem | Açıklama |
| --- | --- |
| `Ctrl+Shift+P` | Komut paleti: sekme, panel, komut, AI oturumu, snippet ara (`>` `@` `#` `!` önekleri) |
| `Ctrl+Shift+T` | Yeni sekme aç (aktif sekmenin kategorisinde) |
| `Ctrl+Shift+Z` | Kapatılan paneli/sekmeyi geri aç (klasör, çıktı ve AI oturumuyla) |
| `Ctrl+Shift+U` | Sıradaki bekleyen (dikkat isteyen) panele git |
| `Ctrl+Shift+D` | Sağdan böl (yatay bölme) |
| `Ctrl+Shift+E` | Alttan böl (dikey bölme) |
| `Ctrl+Shift+W` | Aktif paneli kapat |
| `Ctrl+Shift+B` | Dosya gezginini aç/kapat |
| `Ctrl+Shift+F` | Terminalde ara (Enter / Shift+Enter, `Aa` büyük-küçük harf, `.*` regex, Esc kapat) |
| `Alt+Ok tuşları` | O yöndeki panele geç |
| `Ctrl+Shift+Enter` / ⤢ düğmesi | Terminali tüm pencereyi kaplayan tam ekran görünümde aç; dışına tıkla ya da tekrar bas: kapat |
| `Ctrl+Shift+M` / panel başlığına çift tık | Paneli sekme içinde büyüt / geri al |
| `Ctrl+,` / ◐ düğmesi | Görünüm: tema, yazı tipi, punto, satır aralığı, yazı ve vurgu rengi, imleç |
| `Ctrl+Shift+K` / balina düğmesi | Docker paneli: konteynerler ve imajlar |
| `Ctrl` + `+` / `-` / `0`, `Ctrl+tekerlek` | Yazı boyutu büyüt / küçült / sıfırla |
| `Ctrl+tık` bağlantıya | Tarayıcıda aç |
| `Ctrl+tık` `dosya.js:42` gibi yola | VS Code'da o satırda aç (yoksa Gezgin'de göster) |
| `Ctrl+Tab` / `Ctrl+Shift+Tab` | Sekmeler arasında geçiş yap |
| `Ctrl+Shift+↑` / `Ctrl+Shift+↓` | Uzun çıktıda önceki / sonraki komuta atla (satır kısaca vurgulanır) |
| `Ctrl+Shift+C` / `Ctrl+Shift+V` | Kopyala / Yapıştır |
| Sağ tık | Seçili metin varsa kopyala, yoksa yapıştır |
| Sekmeye / terminal adına çift tık | Sekmeyi / terminali yeniden adlandır (boş bırak: klasör adına dön) |
| Panel başlığını sürükle → başka panelin kenarına bırak | Paneli o tarafa (sol/sağ/üst/alt) taşı |
| Panel başlığını sürükle → başka panelin ortasına bırak | İki panelin yerini değiştir |
| Panel başlığını sürükle → bir sekmeye / `+` düğmesine bırak | Paneli o sekmeye / yeni bir sekmeye taşı |
| Bölücü çizgiyi sürükle | Panel boyutunu ayarla |
| `≡` menüsü | Kabuk (shell) seçici, Görünüm ve **"açılışta başlat"** ayarı |

## Sekmeler ve Kategoriler

Sekmeler soldaki kenar çubuğunda durur ve kategorilere ayrılabilir: `+ Kategori ekle`, adına çift tıkla
(yeniden adlandır), renk noktasına tıkla (renk değiştir), başlığa tıkla (katla/aç). Sekmeyi başka bir sekmenin
üstüne sürükle (sırala) ya da kategori başlığına bırak (o kategoriye taşı); bir paneli kategori başlığına
bırakmak onu o kategoride kendi sekmesine taşır.

Birden fazla terminal içeren sekmelerin altında **her terminal ayrı satırda** listelenir: ad, çalışan AI ya da son
komut ve durum noktası (mavi: AI çalışıyor, sarı: seni bekliyor). Tıkla: o terminale git · üzerine gel: panel
vurgulanır · ⤢: tam ekran.

Panel başlığında klasör, **git dalı** (`⎇ main`), son komut ve AI rozeti görünür. CLI'lar OSC 9;4 ilerleme
bildirirse (ör. Claude Code) panel başlığında ve Windows görev çubuğunda ilerleme çubuğu çıkar. Çalışan bir AI
panelini kapatırken onay istenir.

**Snippet'ler:** `%APPDATA%\terminal-app\snippets.json` (Linux: `~/.config/terminal-app/snippets.json`) dosyasına `[{"name": "Test", "text": "npm test"}]`
biçiminde ekle; komut paletinden seçince odaktaki panele yapıştırılır (Enter'a basılmaz).

## Son Komut ve AI Oturumları

Her panelin başlığında o panelde çalıştırılan son komut görünür (PowerShell; cmd'de yok).

`claude`, `gemini`, `codex` veya `agy` çalıştırıldığında başlıkta bir rozet çıkar: `claude · 1a2b3c4d`.
Uygulama oturum ID'sini CLI'nin kendi kayıtlarından bulur (tıklayınca tam ID kopyalanır).
Rozet AI çalışırken nabız gibi atar. Uygulama veya bilgisayar, CLI açıkken kapanırsa sonraki açılışta o panelde
otomatik olarak devam komutu yazılır (`claude --resume <id>`, `agy --resume <id>`, `codex resume <id>`,
`gemini --resume <id>`; ID bulunamadıysa "son oturumdan devam" biçimi). Bu, açık olmayan sekmelerdeki
AI panelleri için de açılışta hemen yapılır; diğer paneller sekmeleri açılınca başlar.

**AI oturum geçmişi:** Dosya gezgininin altındaki "AI OTURUMLARI" bölümü, odaktaki terminalin klasöründe
geçmişte açılmış oturumları (en yeni üstte) listeler. Tıkla: yeni panelde kaldığı yerden açılır
(zaten açıksa o panele gider). Sağ tık: ID'yi kopyala.

**Dikkat göstergesi:** Bakmadığın bir panelde AI işini bitirip girdi beklemeye geçerse, zil çalarsa ya da CLI bir
bildirim gönderirse panel ve sekmesinde sarı nokta yanar. Pencere arka plandaysa görev çubuğu yanıp söner ve
Windows bildirimi çıkar; bildirime tıklayınca o panele gider.
İpucu: Claude Code için `claude config set --global preferredNotifChannel terminal_bell`.

## Dosya Gezgini

Sol kenar çubuğu, odaktaki terminalin klasörünü gösterir ve terminalde `cd` yaptıkça onu takip eder.

- Klasöre tıkla: aç/kapat · çift tıkla: terminal o klasöre geçer (`cd`)
- Dosyaya çift tıkla: varsayılan uygulamayla açılır
- Sağ tık: burada terminal aç (sağa böl), `cd`, yolu terminale yapıştır, Windows Gezgini'nde göster, yolu kopyala
- Bir öğeyi terminale sürükle: yolu tırnak içinde yapıştırır
- **Adres çubuğu:** yola tıkla, gitmek istediğin yolu yaz ya da yapıştır, Enter. `Ctrl+Enter`: terminal de oraya
  geçer (`cd`). Tırnaklı yollar, dosya yolları (klasörüne gider), `~`, `%USERPROFILE%` / `$HOME` ve göreli yollar olur.
- `↑` üst klasör · kopyala: yolu panoya al · ↗: klasörü sistemin dosya gezgininde aç · `⟳` yenile
- Kenarı sürükleyerek genişliği ayarla

## Docker

`Ctrl+Shift+K` ya da başlık çubuğundaki balina düğmesi. Panel **sağ kenara yerleşir** (dosya gezgini gibi; genişliği
sürükleyerek ayarlanır, terminaller kullanılmaya devam eder) ya da başlığındaki düğmeyle **pencere** olarak açılır.

- **Konteynerler:** compose projesine göre gruplu; durum, port, **CPU, bellek, ağ ve disk G/Ç**. Durum filtresi
  (Tümü / Çalışan / Durmuş / Duraklatılmış) ve sıralama (ad, tarih, CPU, bellek).
- **İmajlar:** Tümü / Kullanımda / Kullanılmıyor / Etiketsiz filtresi; tarih, boyut ya da ada göre sıralama.
- Başlat / durdur / yeniden başlat / sil (silmeden önce sorar). **Loglar** ve **Terminal** konteyner için yeni bir
  sekme açar (`docker logs -f`, `docker exec -it … bash|sh`).
- **Yenileme elle yapılır** (Yenile, F5). İstersen üst çubuktan otomatik aralık seç: 5 sn / 10 sn / 30 sn / 1 dk; seçili
  olduğu sürece kaynak kullanımının arttığını söyleyen bir uyarı görünür. Panel kapalıyken hiçbir şey çalışmaz.

## Görünüm

`Ctrl+,` ile açılan panelden: 6 tema (**Gece**, **Monokrom**, **Minimal Siyah**, Okyanus, Kehribar, Açık),
yüklü monospace yazı tipleri, punto (8–32), satır aralığı, yazı rengi ve vurgu rengi, imleç biçimi. Değişiklikler
anında uygulanır ve hatırlanır. Temalar `themes.js`, panel `settings.js` dosyasında.

**Performans:** terminal başına geri kaydırma (2.000–50.000 satır) ve donanım hızlandırma. Hızlandırma varsayılan olarak
kapalı: ölçümde ~85 MB daha az bellek (boşta toplam ~165 MB), yalnızca çok yoğun çıktıda biraz daha fazla işlemci.

**Uzun komut bildirimi:** 15 saniyeden uzun süren bir komut, sen başka bir terminale bakarken biterse o terminal
işaretlenir; pencere arka plandaysa bildirim gelir.

Onay pencereleri ve menüler (≡, gezgin sağ tık) uygulamanın kendi temasıyla çizilir.

## Oturum Geri Yükleme

- Sekme/bölme yerleşimi, her panelin son çalışma dizini ve son ~200.000 karakterlik terminal çıktısı `%APPDATA%\terminal-app\session.json` (Linux: `~/.config/terminal-app/session.json`) dosyasına `.bak` yedeğiyle atomik olarak kaydedilir.
- Uygulama yeniden açıldığında kabuklar (shell) en son bulundukları klasörde yeniden başlatılır ve önceki çıktı geri yüklenir.
- Bilgisayar yeniden başlatıldığında veya uygulama kapandığında arka planda çalışan işlemlerin kendisi hayatta kalamaz; yalnızca yerleşim, klasör konumu ve terminal çıktısı korunur.
