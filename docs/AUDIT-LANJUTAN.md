# Audit lanjutan AivoCode

Pada 26 Desember 2026, paket pratinjau sebelumnya lolos **11 dari 20** skenario lokal dan versi kerja lolos **20 dari 20** di Windows dengan Node.js 26.13.1. Keduanya menjalankan `scripts/eval.mjs` dari versi kerja. [Data per skenario](REGRESI-CLI.json) memisahkan hasil kedua versi. Kedua pratinjau memakai nomor versi dasar v1.6.1 saat pengujian. Perubahan ini masuk dalam rilis v1.7.0.

## Menjalankan pengujian

Jalankan dari direktori sumber dengan dependensi pengembangan terpasang.

```sh
npm run check
node scripts/eval.mjs
npm run check:package
node dist/bin.js doctor --offline --self-test --json
```

- `check` menjalankan lint, pemeriksaan tipe TypeScript, Vitest dan build. `eval.mjs` memanggil CLI yang sudah dibangun. Gunakan `npm run eval` untuk membangun ulang sebelum evaluasi.
- `check:package` memakai npm untuk membuat arsip sementara, memeriksa isinya, memasang arsip secara offline, menguji `aivo` dan `aivocode`, lalu menjalankan semua skenario pada hasil instalasi. Perintah ini tidak memasang paket secara global.
- Untuk menguji pembanding, jalankan `node scripts/eval.mjs ../pembanding/dist/bin.js`. Kode keluar `1` berarti setidaknya satu skenario gagal. Gunakan versi skrip dan lingkungan yang sama untuk kedua pengujian.
- Profil pengguna, proyek, akun dan jawaban server dalam evaluasi CLI bersifat sementara atau sintetis. Server HTTP hanya mendengarkan di `127.0.0.1`. Pembacaan dan penulisan file, proses anak, Git dalam tes integrasi, serta pemeriksaan shell berjalan sungguhan. Tes biasa menonaktifkan sandbox OS agar tidak mengubah ACL pada proyek yang dipakai bersama. Jalankan uji sandbox terpisah pada host yang mendukungnya.

### Matriks pengujian

| Sistem | Node.js | Vitest lulus | Dilewati | Skenario CLI lulus |
|---|---|---:|---:|---:|
| Windows x64 | 20.20.2 | 476 | 0 | 20/20 |
| Windows x64 | 22.24.0 | 476 | 0 | 20/20 |
| Windows x64 | 24.24.0 | 476 | 0 | 20/20 |
| Windows x64 | 26.13.1 | 476 | 0 | 20/20 |
| Ubuntu 26.04.1 LTS x64 di WSL2 | 24.22.2 | 473 | 3 | 20/20 |

Setiap lingkungan menjalankan 63 berkas tes. Tiga tes yang dilewati di Linux khusus untuk Windows. Pemeriksaan terpisah pada paket terpasang lulus 20/20 di Windows dengan Node.js 26 dan di Ubuntu dengan Node.js 24. Uji browser Linux memakai Chrome for Testing dengan pustaka pendukung di direktori sementara. Uji ini tidak memasang pustaka sistem.

### Hasil per kelompok

| Kelompok | Skenario | Sebelumnya | Versi kerja |
|---|---|---:|---:|
| Edit file | `basic-edit`, `ambiguous-edit`, `patch-failure`, `multi-file-diff` | 4/4 | 4/4 |
| Aliran jawaban dan metrik | `interrupted-stream`, `partial-answer`, `jsonl-metrics`, `late-input-usage`, `unicode-pipe` | 2/5 | 5/5 |
| Sesi | `workspace-resume`, `concurrent-resume` | 1/2 | 2/2 |
| Validasi JSON dan anggaran | `schema-budget`, `schema-local-ref`, `invalid-schema` | 1/3 | 3/3 |
| Perbaikan berbasis tes | `verify-repair`, `verify-rejection`, `project-tests` | 3/3 | 3/3 |
| Diagnostik dan koneksi | `offline-diagnostics`, `model-discovery`, `wire-recovery` | 0/3 | 3/3 |

Pada `project-tests`, sebuah modul kecil menghitung subtotal dengan penjumlahan. CLI menjalankan `node --test`, memasukkan kegagalan ke konteks, menerapkan patch yang mengubahnya menjadi perkalian lalu menjalankan tes kembali. Jawaban model, termasuk patch, telah ditentukan oleh skrip. Skenario ini menguji alur kerja agen. Penilaian kemampuan model menyelesaikan tugas baru secara mandiri memerlukan tugas terpisah dengan tes penerimaan di luar jangkauan agen.

## Diagnostik lokal

```sh
aivo doctor --offline --json
aivo doctor --offline --self-test --json
aivo doctor --json
aivo models --tools --json
aivo models --free --json
aivo status -c --json
```

`doctor --offline` melewati permintaan katalog dan autentikasi. Nilai `skipped` menyatakan bahwa pemeriksaan tersebut tidak berjalan. `--self-test` membuat dua folder sementara dan menguji mode berikut.

| Mode | Hasil yang diwajibkan |
|---|---|
| `workspace` | Baca berhasil, tulis berhasil, proses anak mengembalikan kode `7` yang sengaja diminta. |
| `read-only` | Baca berhasil, tulis gagal, berkas tujuan tidak dibuat, perintah pemeriksaan mengembalikan `0`. |

Jika keduanya berjalan sesuai harapan, perintah utama keluar dengan `0`. Ketika sandbox OS dinonaktifkan, tidak tersedia atau gagal memenuhi pemeriksaan, `--self-test` mengembalikan `1`. Ketersediaan Git, lokasi browser dan konfigurasi LSP bersifat informatif. `sandbox.enforced` menggambarkan konfigurasi aktif. `sandbox.checks` menguji dua mode terisolasi secara terpisah. Pengujian ini tidak mencakup seluruh kebijakan jaringan atau semua kemungkinan izin file.

Pada Windows, pemeriksaan memakai profil AppContainer sementara. Pada Linux, Bubblewrap memasang kembali direktori proyek sementara di atas `/tmp` privat dan mempertahankan kebijakan baca-saja. Pada mesin tanpa instalasi browser standar, arahkan `AIVO_BROWSER_PATH` ke jalur absolut berkas eksekusi Chromium atau Chrome yang Anda percaya. Indikator browser di `doctor` memeriksa keberadaan berkas. Uji browser terpisah memeriksa peluncuran dan interaksi.

Dalam uji tambahan di Linux, proyek sementara juga berfungsi sebagai direktori pengguna. Kedua mode Bubblewrap bisa membaca berkas biasa dan tidak melihat berkas uji di dalam `.aivokey`. Satu tugas lain memakai `--verify "node --test total.test.cjs"` dengan sandbox OS aktif dan empat langkah model simulasi. Kode keluar tes berubah dari `1` menjadi `0` sesudah perbaikan. Berkas dan perintah pada kedua uji ini berada di direktori sementara.

`doctor --json` menampilkan asal URL, status kunci dan jumlah model. Nama pengguna, sandi, jalur URL, kunci mentah dan saldo tidak diperlukan dalam keluaran ini. `models --json` hanya mengembalikan katalog yang berhasil diambil. `--free` memerlukan informasi kuota akun dan memeriksa token gratis yang tersisa per model. `status --json` berisi saldo dan kuota, sehingga perlu diperlakukan sebagai data privat. Harga dalam mikro-USD dan angka kuota besar disajikan sebagai string desimal untuk menjaga presisi. Tambahkan `-c` atau `-s <id>` untuk menyertakan penggunaan sesi.

## Keandalan gateway

```sh
aivo run "Tinjau perubahan" --mode plan --wire messages --fallback-wire chat --json
```

- Protokol cadangan harus dipilih secara eksplisit. Jika gateway mengembalikan kegagalan layanan HTTP 502, 503 atau 504 yang dikenali, atau menolak protokol dengan kode yang didukung pada HTTP 404, 405 atau 501, CLI dapat membentuk ulang permintaan untuk protokol kedua di gateway yang sama. ID model dan sesi tetap. Opsi ini berlaku untuk `run`, `-p` dan `workflow`.
- Penolakan kredensial, kuota, `no_supply`, `Retry-After` yang aktif, pembatalan dan aliran HTTP 200 yang sudah dimulai tidak memicu pergantian protokol. Pengulangan biasa pada protokol yang sama masih dapat berjalan jika belum ada teks jawaban yang dikirim ke konsumen.
- Setelah beralih, langkah berikutnya untuk model yang sama dalam tugas itu memakai protokol kedua. Pergantian dicatat di `wireFallbacks` pada hasil JSON dan JSONL. Perubahan ini tidak menulis ulang konfigurasi. `--max-turns` menghitung langkah logis model. Satu langkah dapat memiliki lebih dari satu permintaan HTTP. Biaya perkiraan bergantung pada metrik yang diterima dari gateway.
- Koneksi langsung pada pengujian ini memakai model `glm-5.3-flash`, pertanyaan sintetis dan kuota gratis. `chat` dan `responses` mengembalikan teks yang diminta. `messages` sempat mengembalikan HTTP 503 `model_service_unavailable`, kemudian berhasil menghasilkan panggilan alat sintetis berisi `42` untuk 19 + 23. Tidak ada alat model yang dijalankan pada proyek. Pergantian otomatis saat 503 diuji dengan server lokal yang sengaja menolak jalur pertama.
- Pada satu respons, `message_start` berisi nol token input dan `message_delta` menyertakan 36 token input serta 5 token output. Penghitungan kini mempertahankan metrik kumulatif. Uji ulang dengan spesifikasi alat mencatat 181 input + 19 output, sesuai selisih kuota 200 token. Seluruh pengujian langsung putaran ini memakai 546 token gratis. Saldo berbayar yang diamati sebelum dan sesudah pengujian tetap sama.

## Keluaran terstruktur

Simpan contoh ini ke `hasil.schema.json`.

```json
{
  "type": "array",
  "minItems": 1,
  "uniqueItems": true,
  "items": { "$ref": "#/$defs/task" },
  "$defs": {
    "task": {
      "type": "object",
      "required": ["file", "passed"],
      "additionalProperties": false,
      "properties": {
        "file": { "type": "string", "minLength": 1 },
        "passed": { "type": "boolean" }
      }
    }
  }
}
```

```sh
aivo run "Laporkan hasil setiap file tes" --verify "npm test" --output-schema hasil.schema.json --schema-retries 1 --json
```

- Skema akar berupa objek. Validator mendukung tipe tunggal dan gabungan, `enum`, `const`, batas numerik, `multipleOf`, panjang teks dalam titik kode Unicode, `pattern`, `properties`, `required`, `additionalProperties`, `propertyNames`, batas jumlah properti dan elemen, `items`, `prefixItems`, `uniqueItems`, `contains`, `minContains`, `maxContains`, `anyOf`, `oneOf`, `allOf`, `not` dan `if/then/else`.
- `$ref` dibatasi pada JSON Pointer lokal yang menunjuk ke subskema. `$defs` dan `definitions` dapat dipakai. Referensi jarak jauh dan rekursi tanpa turun ke nilai anak ditolak. `format` diperlakukan sebagai anotasi. Gunakan `pattern` atau pemeriksaan terpisah jika bentuk data harus divalidasi. Nilai numerik mengikuti presisi JSON di JavaScript.
- Skema tidak valid atau kata kunci yang tidak dikenali menghasilkan `invalid_schema` dan kode keluar `1` sebelum gateway dipanggil. Keluaran model yang tetap gagal setelah kesempatan koreksi menghasilkan `schema_validation_failed` dan kode keluar `2`. Validasi struktur tidak menjamin isi jawaban benar. Gunakan perintah `--verify` untuk pemeriksaan yang dapat dijalankan.

## Dua terminal dalam satu sesi

Satu proses memegang hak tulis pada transkrip lokal selama satu tugas, termasuk langkah alat dan koreksi. Terminal lain masih bisa membaca atau membuat cabang dari versi terakhir yang sudah tersimpan. Perintah sekali jalan yang bertabrakan mengembalikan kode `2` dan `session_busy`. Jika salinan lama berubah di disk, muat ulang sesi untuk mengatasi `session_changed`. Proses akan mencoba mengambil kembali kunci milik proses lokal yang sudah berakhir. Kunci dengan identitas host berbeda atau penanda tidak dikenal dibiarkan utuh.

Perlindungan ini mencakup sesi yang sama pada penyimpanan lokal. Dua sesi berbeda masih dapat mengubah file proyek yang sama. Gunakan Git worktree terpisah untuk pekerjaan paralel. Hindari menjalankan versi CLI lama yang belum mengenal mekanisme penguncian pada transkrip yang sama.

## Penutupan proses

Server LSP yang baru mulai langsung terdaftar pada pengelola proses. Jika inisialisasi dibatalkan, hasil lama tidak dapat mengambil alih server pengganti. Saat proses CLI selesai, pengelola menunggu penutupan saluran proses LSP hingga lima detik. Uji regresi memeriksa penghentian saat inisialisasi, mulai ulang, permintaan diagnostik baru dan penolakan permintaan sesudah pengelola ditutup.

Pada plugin subprocess, batas waktu untuk memulai proses bisa diatur terpisah dari batas waktu pemanggilan alat. Pengujian mempertahankan batas 400 milidetik untuk alat yang sengaja macet dan memberi proses baru waktu lima detik untuk memuat modul.

## Batas kesimpulan

Hasil di sini menunjukkan perbaikan terhadap paket lokal sebelumnya. Belum ada pengujian setara terhadap Claude Code, Codex, OpenCode, Hermes atau DeepSeek Harness pada kumpulan tugas independen. Pengujian sistem operasi mencakup Windows dan Linux di WSL2. macOS belum dijalankan langsung. Lihat [audit awal](AUDIT-KEANDALAN.md) untuk waktu pembukaan bantuan, versi dan daftar sesi serta metode pembandingan.
