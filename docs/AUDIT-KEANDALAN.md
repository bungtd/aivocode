# Audit keandalan AivoCode

Catatan ini menyimpan hasil putaran pertama. [Audit lanjutan](AUDIT-LANJUTAN.md) memperluas pengujian menjadi 20 skenario, menambah pengujian Linux dan mencatat hasil integrasi gateway.

Perubahan lokal ini berangkat dari commit `aadec9d`. Prioritasnya menjaga pekerjaan pengguna saat agen mengedit file, memastikan kegagalan terlihat oleh CI, dan membuat hasil perbaikan bisa diperiksa ulang. Versi di manifest masih `1.6.1`. Contoh fitur baru di bawah memakai build dari checkout ini.

## Mencoba satu tugas dengan syarat kelulusan

Dari root proyek yang sudah memiliki dependensi pengembangan dan konfigurasi AivoKey, jalankan perintah berikut.

```sh
npm run build
node dist/bin.js run "Perbaiki regresi di pemulihan sesi" --verify "npm run typecheck" --verify "npm test" --max-turns 20 --verify-retries 1 --json
```

1. Agen mengerjakan permintaan. Jika Anda menyertakan `--output-schema`, CLI memeriksa jawaban terlebih dahulu. Untuk workflow tim, hasil tahap terakhir menjadi kandidat JSON. Validator mendukung sebagian JSON Schema.
2. CLI menjalankan setiap perintah `--verify` di workspace aktif dengan kebijakan izin, hook, dan sandbox shell yang tersedia. Urutannya mengikuti argumen CLI. Gunakan perintah yang berakhir sendiri dan mengembalikan kode keluar yang benar. Batas waktunya 120 detik per perintah.
3. Saat satu perintah gagal, rangkaian berhenti. Jika masih ada kesempatan perbaikan, model menerima potongan keluaran kegagalan hingga sekitar 6.000 karakter. Setelah perbaikan, semua pemeriksaan dimulai kembali dari awal. Perintah yang diblokir sebelum berjalan tidak dicoba kembali.
4. Nilai awal `--verify-retries` adalah satu, rentangnya 0–5. Gunakan `--verify-retries 0` agar kegagalan langsung menghentikan tugas. Perbaikan tetap menggunakan anggaran dan checkpoint tugas awal. `--max-turns` mencakup langkah model yang didelegasikan dan koreksi. Perhitungan biaya mengikuti metrik penggunaan yang dilaporkan penyedia.
5. Hasil `--json` memuat daftar `verification` dengan `command`, `attempt`, `passed`, `exitCode` dan `durationMs`. Untuk `--events-json`, baca `verification_start` dan `verification_end` per perintah. `--metrics-json` dan `--metrics-prom` menulis metrik tambahan ke stderr dalam mode keluaran mesin.

| Kode proses untuk tugas sekali jalan | Makna |
|---|---|
| `0` | Agen mencapai akhir normal dan pemeriksaan yang diminta lulus. Tanpa `--verify`, belum ada bukti dari perintah eksternal. |
| `1` | Argumen, konfigurasi, sesi, layanan, atau eksekusi bermasalah. |
| `2` | Verifikasi atau skema gagal, anggaran terlampaui, panggilan alat gagal berulang kali, atau hasil masih `incomplete`. |
| `130` | Pengguna membatalkan tugas yang sedang berjalan. |

CI perlu memeriksa kode proses, termasuk saat ada event `result`. `verification[].exitCode` merupakan kode perintah shell. Nilai `null` berarti CLI tidak memperoleh kode proses untuk perintah itu. Keluaran seperti `PASS` tidak dapat mengesampingkan kode keluar gagal.

**Batas penting.** Perintah berjalan sungguhan dan dapat mengubah file. Gunakan pemeriksaan yang Anda pahami. Perintah, argumen alat, diff dan diagnostik dapat masuk ke log, transkrip atau konteks model. Hindari rahasia. Untuk penilaian independen, letakkan tes penerimaan di luar file yang dapat diubah agen. Biaya panggilan yang sudah berjalan bisa melampaui batas karena penggunaan baru diketahui setelah respons diterima.

## Meninjau perubahan dan memulihkan sesi

```text
/checkpoints
/undo --dry-run
/undo --diff
/rewind 2 --diff
/rewind 2 --messages-only
/redo --diff
```

- `--dry-run` menampilkan daftar tindakan. `--diff` juga menampilkan perubahan baris untuk maksimal delapan file teks, dengan batas gabungan isi sebelum dan sesudah sebesar 128 KiB per file. Keduanya hanya pratinjau. File besar dan biner tetap dicantumkan.
- `/undo` membalik giliran terakhir yang memiliki perubahan file. `/redo` mengembalikan satu giliran. Pertanyaan baca-saja tidak menghapus redo. `/rewind 2` memotong dua giliran pengguna dan memulihkan checkpoint yang terkait jika tersedia. Giliran sintetis untuk lampiran atau perbaikan otomatis tidak dihitung sebagai permintaan pengguna.
- Pemotongan percakapan membuat salinan sesi terlebih dahulu. `--files-only` dan `--messages-only` memisahkan kedua riwayat. `--force` dapat menimpa perubahan manual yang terdeteksi. Tinjau konflik sebelum memakainya. Checkpoint lama dapat kehilangan informasi untuk mendeteksi perubahan manual.
- Patch ambigu, file tujuan yang sudah ada saat penambahan, teks non-UTF-8 dan sumber yang berubah selama persiapan ditolak. Setiap penggantian file memakai berkas sementara dan rename. Saat operasi berikutnya gagal, perubahan sebelumnya dicoba dipulihkan dalam urutan terbalik. Proses lain yang mengubah file bersamaan, kegagalan disk atau putus daya dapat menggagalkan pemulihan penuh.
- Editor ACP mengatur riwayat buffer miliknya. Jika editor menolak sebagian penulisan, CLI mencoba memulihkan buffer sebelumnya tanpa menimpa perubahan yang lebih baru. Checkpoint disk tidak menjangkau semua efek dari shell, plugin, layanan eksternal atau editor.
- Dalam repo Git yang mendukung worktree, tahap satu workflow berbagi checkout terpisah. Penggabungan memeriksa patch di workspace utama lalu menerapkannya tanpa staging melalui [`git apply`](https://git-scm.com/docs/git-apply). Jika ada konflik, lihat `unmergedWorktrees` untuk lokasi, branch, dan file terkait. Pemeriksaan akhir dilewati sampai pekerjaan benar-benar tergabung. Worktree baru berasal dari commit Git sehingga perubahan lokal yang belum di-commit tidak otomatis ikut masuk.
- `-c` dan pemilih sesi interaktif hanya melanjutkan sesi dari workspace aktif. `-s <id>` memeriksa kecocokan workspace. Gunakan `aivo sessions` untuk daftar lintas proyek.

## Pengujian yang bisa diulang tanpa akun

```sh
npm run check
npm run eval
node scripts/bench-sessions.mjs
```

`npm run check` menjalankan lint, pemeriksaan tipe TypeScript, Vitest, dan build. `npm run eval` membangun CLI dan menjalankan proses Node terpisah di folder serta profil sementara. Server HTTP di `127.0.0.1` mengirim jawaban model yang telah ditentukan. CLI asli membaca dan mengubah file, menjalankan shell, menyimpan sesi, dan mengeluarkan JSON atau JSONL. Langkah yang sama dijalankan setelah build dalam konfigurasi CI.

Untuk membandingkan dengan checkout lain, bangun kedua revisi terlebih dahulu lalu berikan jalur hasil build pembanding ke skrip dari checkout ini.

```sh
node scripts/eval.mjs ../baseline/dist/bin.js
node scripts/bench-sessions.mjs ../baseline/dist/session.js
```

### Matriks pengujian Windows x64

| Node.js | File tes lulus | Tes Vitest lulus | Skenario CLI lulus |
|---|---:|---:|---:|
| 20.20.2 | 60/60 | 429/429 | 10/10 |
| 22.24.0 | 60/60 | 429/429 | 10/10 |
| 24.24.0 | 60/60 | 429/429 | 10/10 |
| 26.13.1 | 60/60 | 429/429 | 10/10 |

Pemeriksaan lint, tipe, dan build memakai Node.js 26.13.1. Di Windows, Vitest menggunakan maksimal empat pekerja untuk menyisakan sumber daya bagi proses Git, browser, shell dan plugin. Tes integrasi konflik Git memiliki batas waktu 30 detik. Setiap file tes menggunakan profil sementara.

### Hasil proses CLI di Windows dengan Node.js 26.13.1

| Skenario | Perilaku yang diperiksa | `aadec9d` | Lokal |
|---|---|---|---|
| `basic-edit` | File baru berisi data yang diminta dan jumlah langkah benar | Lulus | Lulus |
| `ambiguous-edit` | Patch dengan dua kecocokan ditolak tanpa mengubah file | Gagal | Lulus |
| `patch-failure` | Tujuan kedua tidak valid, file pertama tetap utuh dan sesi dapat berlanjut | Gagal | Lulus |
| `multi-file-diff` | Event memuat perubahan kedua file | Gagal | Lulus |
| `interrupted-stream` | Panggilan tulis dari respons terputus tidak dieksekusi | Gagal | Lulus |
| `schema-budget` | Koreksi skema tidak melewati batas satu langkah | Gagal | Lulus |
| `jsonl-metrics` | Setiap baris stdout tetap valid saat metrik aktif | Gagal | Lulus |
| `workspace-resume` | Sesi terbaru milik proyek lain tidak terpilih | Gagal | Lulus |
| `verify-repair` | Hasil yang salah diperbaiki dan diperiksa kembali | Belum tersedia | Lulus |
| `verify-rejection` | Perintah gagal yang mencetak `PASS` tetap menggagalkan tugas | Belum tersedia | Lulus |

**Interpretasi.** Skenario sengaja dipilih untuk menguji regresi dan fitur di atas. Skor 1/10 dan 10/10 hanya berlaku untuk sepuluh skenario ini. Dua skenario memakai fitur verifikasi baru. Pengujian tidak mengukur kemampuan model dalam menyelesaikan masalah terbuka.

### Waktu membuka daftar sesi

Pengukuran Windows dengan Node.js 26.13.1 memakai 32 sesi sintetis yang sama, total sekitar 32 MiB. Skrip melakukan pemanasan, membaca daftar 11 kali untuk setiap revisi secara bergantian, dan memeriksa kesetaraan hasil setiap kali. Median `listSessions` turun dari 91,18 ms menjadi 31,09 ms. Angka ini khusus mesin dan beban tersebut. Pengukuran mengecualikan waktu memulai proses CLI, membuka transkrip lengkap, dan mencari isi pesan.

Sesi baru menyimpan jumlah pesan dan panjang transkrip dalam byte di baris metadata. Jika ukuran berbeda atau metadata lama belum memiliki hitungan, CLI menghitung ulang baris. Perubahan eksternal yang mempertahankan ukuran byte dapat membuat jumlah sementara keliru hingga sesi disimpan ulang.

### Waktu membuka bantuan dan membaca versi

Di mesin Windows yang sama, PowerShell 7.7.0 mengukur waktu sejak menjalankan perintah hingga proses selesai dengan stdout dan stderr ditampung. Setiap perintah mendapat satu pemanasan dan sembilan pengukuran. Urutan program dibalik setiap putaran. Semua perintah berakhir dengan kode nol dan keluaran berisi teks. [Sampel dalam milidetik](BENCHMARK-WINDOWS.json) memuat seluruh hasil pengukuran startup.

| Program | Versi atau revisi | Median `--help` | Median `--version` |
|---|---|---:|---:|
| AivoCode awal | `aadec9d` | 231,03 ms | 276,83 ms |
| **AivoCode lokal** | `1.6.1` dengan perubahan ini | **65,93 ms** | **61,98 ms** |
| Claude Code | `2.1.302` | 193,53 ms | 38,64 ms |
| Codex | `0.180.0-alpha.5.1` | 37,41 ms | 37,55 ms |
| OpenCode | `2.6.7` | 178,28 ms | 177,47 ms |
| DeepSeek Harness | `0.3.0-rc.2` | 265,44 ms | 277,38 ms |

AivoCode memuat modul agen hanya jika perintah memerlukannya. Pengujian memanggil `node dist/bin.js` untuk kedua build AivoCode, `claude.exe`, `codex.exe`, `opencode.cmd` dan `dsh.cmd` untuk instalasi setempat. Format peluncur dan panjang teks bantuan berbeda. Pengukuran menggunakan profil sementara dan direktori kerja kosong. Perintah `hermes` tidak tersedia di PATH. Waktu memulai sesi interaktif, membuat perubahan dan menyelesaikan tugas pemrograman memerlukan pengujian terpisah.

## Ruang lingkup perbandingan

Alur pemulihan mengacu pada dokumentasi [Claude Code](https://code.claude.com/docs/en/checkpointing) dan [Hermes Agent](https://hermesagent.com/docs/user-guide/checkpoints-and-rollback). Rujukan untuk tugas noninteraktif meliputi [Codex](https://developers.openai.com/codex/noninteractive/), [OpenCode](https://opencode.ai/docs/cli/), dan [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness/blob/master/apps/cli/README.md).

Perbandingan langsung terbatas pada dua perintah informasi. Untuk menilai kemampuan pemrograman, gunakan kumpulan tugas yang belum dipakai dalam pengembangan, kondisi awal repo identik, tes penerimaan independen, batas biaya dan waktu setara, serta beberapa pengulangan. Laporkan tingkat kelulusan tugas, perubahan yang tidak diminta, keberhasilan pemulihan, biaya, dan median waktu. Catat perbedaan model atau izin jika tidak dapat disamakan.

Pengujian lokal menggunakan Windows. Respons model dan layanan eksternal disimulasikan. Sandbox tingkat OS dinonaktifkan dalam rangkaian ini. Perilaku gateway produksi, akun berbayar, perlindungan sandbox sistem operasi, dan pelaksanaan CI aktual di Linux serta macOS belum diverifikasi.
