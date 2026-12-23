# Scraper Instagram — SnapInsta + Metadata Publik

Klien/scraper Instagram tidak resmi berbasis **[SnapInsta](https://snapinsta.to)** untuk media (foto/video/audio) dan halaman publik Instagram untuk metadata postingan.

- Standalone, **tanpa dependency eksternal** (cukup Node.js 18+; memakai `http2`, `zlib`, `fs`, `path`, `child_process`)
- Format ESM (`import`/`export`)
- Output CLI berupa JSON
- Bisa download semua media dan ekstrak **MP3** (butuh `ffmpeg` terpasang)
- Komentar di kode hanya ada di header penjelasan/cara penggunaan

## File

| File | Keterangan |
|---|---|
| `snapinsta.js` | Scraper + CLI + module |
| `README.md` | Dokumentasi ini |

## Kebutuhan

- **Node.js 18+** (fitur dasar: scrape metadata, media, download)
- **ffmpeg** (hanya untuk `--mp3` / `downloadMp3`)

## Data yang Di-scrape

| Field | Keterangan |
|---|---|
| `username` | Username pemilik postingan |
| `full_name` | Nama lengkap / nama tampilan |
| `user_id` | ID user Instagram |
| `is_verified`, `is_private` | Status akun |
| `profile_pic_url` | URL foto profil |
| `caption` | Caption postingan |
| `taken_at` | Waktu posting (Unix timestamp, detik) |
| `posted_at` | Waktu posting dalam ISO 8601 UTC |
| `posted_at_wib` | Waktu posting format `YYYY-MM-DD HH:mm:ss WIB` |
| `like_count` | Jumlah like |
| `comment_count` | Jumlah komentar |
| `repost_count` | Jumlah repost (jika tersedia; umumnya `null` untuk post publik) |
| `share_count` | Jumlah share (jika tersedia) |
| `play_count`, `view_count` | Jumlah play/view video (jika tersedia) |
| `pk`, `shortcode` | ID media & shortcode postingan |
| `media_type` | `1` = gambar, `2` = video, `8` = carousel |
| `product_type` | Mis. `clips`, `carousel_container`, `feed` |
| `type` | `image` / `video` / `carousel` |
| `is_video` | Boolean untuk media tunggal; `null` untuk carousel |
| `media_count` | Jumlah slide media (carousel) |
| `coauthors` | Daftar kolaborator (`username`, `full_name`, `user_id`, `is_verified`) |
| `location` | Info lokasi jika ada |
| `accessibility_caption` | Alt-text dari Instagram |
| `media` | Item siap download dari SnapInsta (`type`, `url`, `original`, `filename`) |
| `direct_media` | Media langsung dari CDN Instagram (`type`, `url`, `width`, `height`, `thumbnail`) |
| `images`, `videos` | Daftar URL CDN langsung (gambar / video dengan kualitas) |
| `audio_urls` | URL audio langsung jika tersedia |
| `source` | Sumber data: `media` (`snapinsta.to` / `instagram-cdn`) dan `metadata` (`instagram-post-page` / `instagram-oembed` / `none`) |
| `warnings` | Peringatan bila salah satu sumber gagal (mis. SnapInsta error namun fallback CDN berhasil) |

Catatan: `repost_count`, `share_count`, `play_count`, dan `view_count` hanya terisi jika ada di payload publik Instagram. Untuk postingan publik biasa, Instagram tidak mengekspos jumlah repost/share sehingga nilainya `null`.

## Pemakaian CLI

```bash
# Scrape data postingan (Reel / Post / TV / Carousel)
node snapinsta.js "https://www.instagram.com/reel/DhNOj4CyU0X/"

# Scrape + download semua media ke folder
node snapinsta.js "https://www.instagram.com/p/DRQIo8YEesO/" --download --out ./downloads

# Scrape + ekstrak MP3 dari video (butuh ffmpeg)
node snapinsta.js "https://www.instagram.com/reel/DhNOj4CyU0X/" --mp3 --out ./downloads

# Download media sekaligus MP3
node snapinsta.js "<url>" --download --mp3 --out ./downloads

# Atur timeout request (ms)
node snapinsta.js "<url>" --timeout 45000

# Bantuan
node snapinsta.js --help
```

### Opsi CLI

| Opsi | Keterangan |
|---|---|
| `--download`, `-d` | Unduh semua item di `media` ke folder `--out` |
| `--mp3` | Ekstrak audio dari video menjadi MP3 (butuh `ffmpeg`) ke folder `--out` |
| `--out DIR`, `-o DIR` | Folder tujuan download (default: `.`) |
| `--timeout MS` | Timeout request dalam milidetik (default: `30000`) |
| `--help`, `-h` | Tampilkan bantuan |

### Contoh output scrape (dipendekkan)

```json
{
  "ok": true,
  "provider": "snapinsta.to",
  "url": "https://www.instagram.com/reel/DhNOj4CyU0X",
  "kind": "reel",
  "shortcode": "DhNOj4CyU0X",
  "pk": "4056962877339815191",
  "media_type": 2,
  "product_type": "clips",
  "type": "video",
  "is_video": true,
  "media_count": 1,
  "username": "rizukirahm",
  "full_name": "リズキ",
  "user_id": "49701833608",
  "is_verified": false,
  "is_private": false,
  "caption": "Pasti stresss#motivasihariini #magangjepang ...",
  "taken_at": 1797847875,
  "posted_at": "2026-12-21T10:11:15.000Z",
  "posted_at_wib": "2026-12-21 17:11:15 WIB",
  "like_count": 26936,
  "comment_count": 21,
  "repost_count": null,
  "share_count": null,
  "coauthors": [],
  "location": null,
  "media": [
    {
      "type": "video",
      "url": "https://dl.snapcdn.app/get?token=...",
      "original": "https://instagram.fuio32-1.fna.fbcdn.net/o1/v/...",
      "filename": "SnapInsta.to_....mp4"
    }
  ],
  "direct_media": [
    {
      "type": "video",
      "url": "https://instagram.fyto3-1.fna.fbcdn.net/o1/v/...",
      "width": 720,
      "height": 1280,
      "thumbnail": "https://instagram.fyto3-1.fna.fbcdn.net/v/..."
    }
  ],
  "images": [],
  "videos": [
    {
      "url": "https://instagram.fyto3-1.fna.fbcdn.net/o1/v/...",
      "width": 720,
      "height": 1280,
      "quality_type": 101,
      "thumbnail": "https://instagram.fyto3-1.fna.fbcdn.net/v/..."
    }
  ],
  "audio_urls": [],
  "source": {
    "media": "snapinsta.to",
    "metadata": "instagram-post-page"
  },
  "warnings": []
}
```

### Contoh output `--mp3`

Field `mp3` ditambahkan ke hasil JSON:

```json
{
  "mp3": [
    {
      "type": "audio",
      "source": "video",
      "path": "./downloads/DhNOj4CyU0X_audio_1.mp3",
      "bytes": 480382,
      "url": "https://dl.snapcdn.app/get?token=..."
    }
  ]
}
```

Jika gagal, item berisi `path: null` dan `error: "..."` tanpa menggagalkan item lain.

### Contoh output `--download`

Field `downloaded` ditambahkan ke hasil JSON:

```json
{
  "downloaded": [
    {
      "type": "video",
      "path": "./downloads/SnapInsta.to_....mp4",
      "bytes": 815955,
      "url": "https://dl.snapcdn.app/get?token=..."
    }
  ]
}
```

## Pemakaian sebagai Module (ESM)

```js
import {
  scrapeInstagram,
  extractInstagramUrl,
  normalizeInstagramUrl,
  downloadMedia,
  downloadMp3,
} from './snapinsta.js';

const data = await scrapeInstagram('https://www.instagram.com/reel/DhNOj4CyU0X/');
console.log(data.username, data.full_name);
console.log(data.like_count, data.comment_count);
console.log(data.taken_at, data.posted_at, data.posted_at_wib);
console.log(data.media, data.direct_media);

await downloadMedia(data.media, { outDir: './downloads' });
const mp3 = await downloadMp3(data, { outDir: './downloads' });
console.log(mp3);

const link = extractInstagramUrl('Lihat ini https://www.instagram.com/reel/DhNOj4CyU0X/');
console.log(link);
console.log(normalizeInstagramUrl('https://instagram.com/reel/DhNOj4CyU0X/?igsh=abc'));
```

### API yang diekspor

| Export | Deskripsi |
|---|---|
| `scrapeInstagram(input, options = {})` | Scrape media + metadata. `input` bisa URL atau teks berisi URL. `options`: `timeout` (ms). Melempar `Error` jika URL tidak valid / data tidak ditemukan. |
| `extractInstagramUrl(text)` | Ambil URL Instagram pertama dari teks; `null` jika tidak ada. |
| `normalizeInstagramUrl(url)` | Normalisasi URL (https, `www.instagram.com`, tanpa query/hash/trailing slash). |
| `downloadMedia(items, options = {})` | Download item media. `options`: `outDir`, `timeout`, `referer`, `types` (filter tipe). Mengembalikan daftar `{ type, path, bytes, url }` atau `{ error }`. |
| `downloadMp3(source, options = {})` | Ekstrak audio dari video (atau audio item langsung) menjadi MP3. `source` bisa hasil `scrapeInstagram()` atau array item. `options`: `outDir`, `timeout`, `referer`, `bitrate` (default `192k`), `ffmpegPath`. |

## Cara Kerja

1. **Media (SnapInsta)**
   - `GET https://snapinsta.to/` → ambil `k_token` dan `k_exp`
   - `POST /api/userverify` (form `url`) → ambil `cftoken`
   - `POST /api/ajaxSearch` (form `k_exp`, `k_token`, `q`, `t=media`, `lang=en`, `v=v2`, `cftoken`)
   - Respons bisa berupa payload JS ter-obfuscate (`eval(function(h,u,n,t,e,r){...})`) yang di-decode, atau HTML biasa — keduanya didukung, lalu item `image`/`video`/`audio` di-parse dari HTML.
2. **Metadata (Instagram publik)**
   - Ambil halaman `https://www.instagram.com/p/<shortcode>/` dengan User-Agent Googlebot via HTTP/2.
   - Parse `<script type="application/json">`, cari objek media yang cocok dengan shortcode, lalu ambil field seperti `like_count`, `comment_count`, `taken_at`, `caption`, `user`, `carousel_media`, `video_versions`, dll.
   - Fallback ke endpoint oEmbed (`/api/v1/oembed/`) bila halaman post tidak bisa dibaca (metadata terbatas: username, caption, thumbnail).
   - Fallback ke embed captioned bila diperlukan.
3. **Fallback media**
   - Jika SnapInsta gagal / tidak mengembalikan media, URL CDN Instagram dari metadata (`direct_media`) dipakai sebagai sumber media.
4. **Rate limit**
   - Request ke SnapInsta/Instagram diantrekan dengan jeda minimal 2,5 detik per request.
5. **Download & MP3**
   - `downloadMedia` mengunduh item dengan header `Referer`/`Origin` SnapInsta.
   - `downloadMp3` mengambil video (SnapInsta atau CDN), lalu mengirimkannya ke `ffmpeg` via `stdin` untuk dikonversi ke MP3 `libmp3lame` 192 kbps.
   - Untuk audio item langsung, buffer audio juga dikonversi ke MP3; untuk carousel, setiap slide video diekstrak menjadi MP3 terpisah.

## Hasil Pengujian

URL yang sudah diuji:

| URL | Hasil |
|---|---|
| `https://www.instagram.com/reel/DKPtUL_S9Nh/` | Video; metadata lengkap; media SnapInsta; MP3 8,1 detik ✅ |
| `https://www.instagram.com/p/DRQIo8YEesO/` | Carousel 5 slide (3 gambar + 2 video); metadata lengkap ✅ |
| `https://www.instagram.com/p/DSee9RtiMJm/` | Carousel 20 slide (15 gambar + 5 video); metadata lengkap; download 20 file ✅ |
| `https://www.instagram.com/reel/DhNOj4CyU0X/?gwpx=...` | Video; metadata lengkap (`username: rizukirahm`, `full_name: リズキ`, `like_count: 26936`, `comment_count: 21`, `posted_at_wib: 2026-12-21 17:11:15 WIB`); media SnapInsta; MP3 480.382 bytes / 19,98 detik / 192 kbps ✅ |

## Catatan & Batasan

- Scraper tidak resmi; bergantung pada SnapInsta dan struktur halaman publik Instagram yang bisa berubah sewaktu-waktu.
- Postingan private atau sudah dihapus tidak bisa diambil.
- Link media SnapInsta/CDN punya masa berlaku; segera download setelah scrape.
- `repost_count`, `share_count`, `play_count`, `view_count` bisa `null` karena tidak selalu tersedia di halaman publik (logged-out).
- `--mp3` membutuhkan `ffmpeg`; gunakan env `FFMPEG_PATH` jika lokasi ffmpeg berbeda.
- Jika SnapInsta gagal, hasil tetap keluar dengan `source.media: "instagram-cdn"` dan pesan di `warnings`.
- Gunakan secara wajar dan hanya untuk tujuan yang sah (mis. mengunduh konten milik sendiri atau yang diizinkan).
