# OpenCode bridge (Jalur A) — Agent Office 3D

Skrip jembatan satu file, tanpa dependensi tambahan:

```
OpenCode (opencode serve, :4096)
  └─ GET /api/event  (SSE, event asli V2)
       └─ opencode-bridge/bridge.mjs   (filter + petakan + whitelist)
            └─ POST /api/events/claude-code  (payload ala hook Claude Code)
                 └─ Agent Office 3D (:4317) → karakter di kantor
```

Jalur A sengaja memakai endpoint adaptor Claude Code yang sudah ada, jadi
server Agent Office tidak perlu diubah. Karena itu sesi OpenCode tercatat
sebagai provider `claude-code`. Adaptor resmi `opencode` (Jalur B) adalah
pekerjaan terpisah dan hanya dikerjakan setelah disetujui.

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
node opencode-bridge/bridge.mjs
```

Terminal 3 — bash/zsh:

```sh
OPENCODE_SERVER_PASSWORD="<password>" node opencode-bridge/bridge.mjs
```

Lalu jalankan tugas di OpenCode seperti biasa (TUI, `opencode run`, atau
client lain yang terhubung ke server yang sama). Satu sesi OpenCode menjadi
satu karakter; subagent (sesi anak dengan `parentID`) menjadi subagent yang
tertaut ke sesi induknya. Hentikan bridge dengan `Ctrl+C` — bridge akan
menandai sesi yang masih dikenal sebagai *disconnected* sebelum keluar.

Bridge tetap berjalan saat OpenCode belum menyala: ia mencoba menyambung
ulang ke `/api/event` tiap beberapa detik. Ia juga tidak ikut berhenti saat
Agent Office belum jalan; event yang gagal dikirim hanya dicatat singkat di
log (stderr, tanpa isi payload).

## Pemetaan event

| Event OpenCode (V2) | Dikirim bridge sebagai | State di kantor |
| --- | --- | --- |
| `session.created` (utama) | `SessionStart` | available |
| `session.created` dengan `parentID` | `SubagentStart` | subagent muncul |
| `session.execution.started` / `session.step.started` (pertama per eksekusi) | `UserPromptSubmit` | working |
| `session.tool.input.started` | `PreToolUse` (`tool_name` saja) | working |
| `session.tool.success` | `PostToolUse` | working |
| `session.tool.failed` | `PostToolUseFailure` + `error_kind` terkategori | badge gagal (bukan state error) |
| `session.execution.succeeded`, `session.step.ended` (`finish=stop`), `session.idle` | `Stop` / `SubagentStop` | done (deduplikasi per eksekusi) |
| `session.execution.failed` | `StopFailure` + `error_kind` terkategori | error |
| `session.execution.interrupted` (`user`/`inactivity`) | `Stop` / `SubagentStop` | done |
| `session.execution.interrupted` (`shutdown`) | `SessionEnd` / `SubagentStop` | disconnected |
| `session.execution.interrupted` (`superseded`) | — (diabaikan, eksekusi baru mengambil alih) | tetap |
| `permission.asked` | `PermissionRequest` (+ `tool_name` dari `action`) | waiting |
| `permission.replied` dengan `reply: "reject"` | `PermissionDenied` | keluar dari waiting |
| `permission.replied` dengan `reply: "once"/"always"` | — | kembali working lewat aktivitas tool/step berikutnya |
| `session.compaction.started` | `PreCompact` | entri aktivitas |
| `session.deleted` | `SessionEnd` / `SubagentStop` | disconnected, lalu hilang |
| stream OpenCode putus / bridge di-`Ctrl+C` | `SessionEnd` untuk tiap sesi utama yang dikenal | disconnected |

Diabaikan dengan sengaja: isi teks (`session.text.*`, `session.reasoning.*`),
`session.tool.input.ended` dan isi `input`/`content` tool, payload inbox
(prompt pengguna), `session.instructions.updated`, `session.usage.updated`,
`session.renamed`, `session.retry.scheduled`, dan semua event global
(`*.updated` lain, `server.connected`). Event juga tidak di-*replay*:
bridge hanya melihat event yang lewat sejak ia terhubung.

## Privasi (whitelist)

Yang boleh keluar dari bridge hanya metadata pendek berikut: nama event
hasil pemetaan, `session_id`/`agent_id` yang sudah dibersihkan, `cwd` sesi
(UI hanya menampilkan nama foldernya), `model`, nama tool, `tool_use_id`,
kategori `error_kind`/`reason`, dan — khusus izin — kata `action` bila
terbentuk seperti nama tool.

Tidak pernah diteruskan: teks prompt/pesan, isi `resources`/`message`/
`source` pada `permission.asked`, argumen dan output tool, teks error
mentah (bridge hanya mengklasifikasikannya secara lokal menjadi kategori
seperti `timeout`, `rate_limit`, `permission`, `other`; untuk kegagalan
tool, hasil klasifikasi juga bisa menandai `is_interrupt` bila pengguna
yang membatalkan), serta judul sesi (`session.renamed` diabaikan karena
judul otomatis dapat berasal dari prompt — nama karakter dibiarkan
diberikan oleh engine Agent Office).

## Batasan v1

- Live-only: sesi yang sedang berjalan sebelum bridge terhubung tidak
  di-backfill; bridge mulai dari event berikutnya.
- Subagent hanya dikenali lewat `parentID` pada `session.created` yang
  terlihat oleh bridge.
- Form/pertanyaan interaktif OpenCode (`form.*`) belum dipetakan.
- Persetujuan izin (`once`/`always`) tidak mengirim event khusus; kepulangan
  ke *working* bergantung pada event tool/step berikutnya.
- Status `done` untuk sesi utama dibuat dari `execution.succeeded` /
  `step.ended` (`finish=stop`) / `session.idle`, mana yang tiba dulu dalam
  satu eksekusi.
