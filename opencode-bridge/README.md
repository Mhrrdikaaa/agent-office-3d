# OpenCode bridge — Agent Office 3D (Jalur B, adaptor resmi)

Skrip jembatan satu file, tanpa dependensi tambahan. Ini adalah integrasi
resmi OpenCode: canonical-nya sekarang ada di
[`integrations/opencode/bridge.mjs`](../integrations/opencode/bridge.mjs);
file `opencode-bridge/bridge.mjs` di folder ini hanyalah shim yang menjalankan
file yang sama, supaya perintah Jalur A lama tetap bekerja.

```
OpenCode (opencode serve, :4096)
  └─ GET /api/event  (SSE, event asli V2)
       └─ integrations/opencode/bridge.mjs  (whitelist + konteks sesi)
            └─ POST /api/events/opencode  (payload native yang sudah dibersihkan)
                 └─ adaptor opencode (server) → NormalizedEvent
                      └─ Agent Office 3D (:4317) → karakter di kantor
```

Berbeda dengan Jalur A yang meniru payload hook Claude Code, sesi di sini
tercatat benar sebagai provider `opencode`, dan pemetaan event → state ada
di adaptor server (`server/adapters/opencode/`). Kontrak payload lengkapnya
ada di [`docs/opencode-integration.md`](../docs/opencode-integration.md).

## Cara cepat (launcher PowerShell, Windows)

Satu perintah menyalakan ketiganya (Agent Office :4317, `opencode serve`
:4096, dan bridge) — password server dibaca otomatis dari log lokalnya dan
tidak pernah dicetak:

```powershell
# Nyalakan stack, lalu langsung buka TUI untuk memberi perintah:
powershell -ExecutionPolicy Bypass -File .\opencode-bridge\start-stack.ps1 -Tui

# Tanpa TUI (stack tetap jalan di background, kantor dibuka di browser):
powershell -ExecutionPolicy Bypass -File .\opencode-bridge\start-stack.ps1

# Matikan stacknya rapi (log berisi password ikut dihapus):
powershell -ExecutionPolicy Bypass -File .\opencode-bridge\start-stack.ps1 -Stop
```

Opsi lain: `-NoBrowser` (jangan buka halaman kantor otomatis) dan `-DryRun`
(cek kesiapan + tampilkan rencana tanpa menyalakan apa pun). Log dan file
state PID launcher ada di `%TEMP%\agent-office-stack\`. Launcher hanya
mematikan proses yang ia nyalakan sendiri pada mode `-Stop`.

Cara manual tiga terminal di bawah tetap didukung bila kamu ingin melihat
output tiap proses secara terpisah.

## Prasyarat

- Node.js ≥ 20.19 (sama seperti repo ini; bridge memakai `fetch` bawaan).
- Agent Office service sudah jalan: `npm start` (default `http://127.0.0.1:4317`).
  Bridge membaca token-nya dari `~/.agent-office-3d/config.json` — token tidak
  pernah dicetak atau ditulis ke file lain.
- Server OpenCode jalan: `opencode serve --port 4096`.

## Konfigurasi (environment)

| Variabel | Default | Keterangan |
| --- | --- | --- |
| `OPENCODE_URL` | `http://localhost:4096` | URL server OpenCode. Userinfo Basic di URL ikut dihormati. |
| `OPENCODE_SERVER_PASSWORD` | *(kosong)* | Password yang dicetak `opencode serve` (di log terminal server). Dikirim sebagai HTTP Basic user `opencode`. Hanya untuk terminal bridge lokal — jangan di-commit. |
| `AGENT_OFFICE_PORT` | *(port di config)* | Override port Agent Office. |
| `AGENT_OFFICE_HOME` | `~/.agent-office-3d` | Dipakai untuk menemukan `config.json` (pola yang sama dengan hook Claude Code). |

## Cara menjalankan

Terminal 1 — Agent Office:

```sh
npm start
```

Terminal 2 — OpenCode (catat baris `server password …` yang dicetaknya):

```sh
opencode serve --hostname 127.0.0.1 --port 4096
```

Terminal 3 — bridge (PowerShell):

```powershell
$env:OPENCODE_SERVER_PASSWORD = "<password dari output opencode serve>"
node integrations/opencode/bridge.mjs
```

Terminal 3 — bash/zsh:

```sh
OPENCODE_SERVER_PASSWORD="<password>" node integrations/opencode/bridge.mjs
```

Perintah lama `node opencode-bridge/bridge.mjs` tetap bisa dipakai (shim).

Lalu jalankan tugas di OpenCode seperti biasa (TUI, `opencode run`, atau
client lain yang terhubung ke server yang sama). Satu sesi OpenCode menjadi
satu karakter; subagent (sesi anak dengan `parentID`) menjadi subagent yang
tertaut ke sesi induknya. Hentikan bridge dengan `Ctrl+C` — bridge akan
mengirim `session.deleted` untuk sesi yang masih dikenal (anak lebih dulu)
sebelum keluar.

Bridge tetap berjalan saat OpenCode belum menyala: ia mencoba menyambung
ulang ke `/api/event` tiap beberapa detik. Ia juga tidak ikut berhenti saat
Agent Office belum jalan; event yang gagal dikirim hanya dicatat singkat di
log (stderr, tanpa isi payload). Catatan: bridge Jalur B membutuhkan server
Agent Office dari repo ini yang sudah berisi adaptor `opencode`; melawan
server lama tanpa adaptor, POST akan membalas HTTP 404.

## Pemetaan event (di adaptor server)

| Event OpenCode (V2) | Normalized event | State di kantor |
| --- | --- | --- |
| `session.created` (utama) | `session.start` | available |
| `session.created` dengan `parentID` | `subagent.start` | subagent muncul (working) |
| `session.execution.started` | `prompt.submit` | working |
| `session.tool.input.started` | `tool.start` (`toolName` saja) | working |
| `session.tool.success` | `tool.end` | working (keluar dari waiting bila perlu) |
| `session.tool.failed` | `tool.error` + `error_kind` terkategori | badge gagal (bukan state error) |
| `session.execution.succeeded` | `turn.stop` / `subagent.stop` | done (lalu available / pergi) |
| `session.execution.failed` | `turn.error` + `error_kind` terkategori | error |
| `session.execution.interrupted` (`user`/`inactivity`) | `turn.stop` / `subagent.stop` | done |
| `session.execution.interrupted` (`shutdown`) | `session.end` / `subagent.stop` | disconnected |
| `session.execution.interrupted` (`superseded`) | — (eksekusi baru mengambil alih) | tetap |
| `permission.asked` | `permission.request` (+ notifikasi prompt pada induk bila subagent) | waiting |
| `permission.replied` dengan `reply: "reject"` | `permission.denied` | keluar dari waiting (working) |
| `permission.replied` dengan `reply: "once"/"always"` | — | kembali working lewat aktivitas tool/step berikutnya |
| `session.compaction.started` | `compact` | entri aktivitas |
| `session.deleted` | `session.end` / `subagent.stop` | disconnected, lalu hilang |
| stream OpenCode putus / bridge di-`Ctrl+C` | bridge mengirim `session.deleted` untuk tiap sesi yang dikenal | disconnected |

Diabaikan dengan sengaja: isi teks (`session.text.*`, `session.reasoning.*`),
`session.step.*` (kecuali dipakai cache model), `session.tool.input.ended`
dan isi `input`/`content` tool, payload inbox (prompt pengguna),
`session.instructions.updated`, `session.usage.updated`, `session.renamed`,
`session.retry.scheduled`, `session.idle`, dan semua event global
(`*.updated` lain, `server.connected`). Event juga tidak di-*replay*:
bridge hanya melihat event yang lewat sejak ia terhubung.

## Privasi (whitelist)

Yang boleh keluar dari bridge hanya metadata pendek berikut: nama event,
`sessionID`/`parentID`, `agentType` subagent, `cwd` sesi (UI hanya menampilkan
nama foldernya), `model`, nama tool, `tool_use_id`, kategori
`error_kind`/`reason`, dan — khusus izin — kata `action` bila terbentuk
seperti nama tool.

Tidak pernah diteruskan: teks prompt/pesan, isi `resources`/`message`/
`source` pada `permission.asked`, argumen dan output tool, teks error
mentah (bridge hanya mengklasifikasikannya secara lokal menjadi kategori
seperti `timeout`, `rate_limit`, `permission`, `other`; untuk kegagalan
tool, hasil klasifikasi juga bisa menandai `isInterrupt` bila pengguna
yang membatalkan), serta judul sesi (`session.renamed` diabaikan karena
judul otomatis dapat berasal dari prompt — nama karakter dibiarkan
diberikan oleh engine Agent Office). Adaptor server memvalidasi ulang
semua field dengan aturan yang sama.

## Batasan v1

- Live-only: sesi yang sedang berjalan sebelum bridge terhubung tidak
  di-backfill; bridge mulai dari event berikutnya.
- Subagent hanya dikenali lewat `parentID` pada `session.created` yang
  terlihat oleh bridge.
- Form/pertanyaan interaktif OpenCode (`form.*`) belum dipetakan.
- Persetujuan izin (`once`/`always`) tidak mengirim event khusus; kepulangan
  ke *working* bergantung pada event tool/step berikutnya.
- Status `done` untuk sesi utama dibuat dari `execution.succeeded` (atau
  `execution.interrupted` oleh pengguna/global), bukan dari `session.idle`.
