# Spoti

Spoti is a Windows desktop music player built with **Tauri 2**, **React + TypeScript + Vite**, and a single in-process **Rust** backend. It searches and streams music through `yt-dlp`, shows synced lyrics, builds a radio queue from listening history, and keeps a local stream cache and offline library.

> **Status: late alpha.** Expect rough edges; features and data formats may still change.

## Screenshots

Same song, responsive layout — Olly Alexander, *Breathe*:

| Narrow window | Full screen |
|---|---|
| ![Breathe in a narrow window](assets/in-app-1.png) | ![Breathe full screen](assets/in-app-4.png) |

Spotlight lyrics mode — Christina Perri, *A Thousand Years*:

| Narrow window | Full screen |
|---|---|
| ![A Thousand Years spotlight, narrow](assets/in-app-2.png) | ![A Thousand Years spotlight, full screen](assets/in-app-3.png) |

## Features

- **Search and streaming** via `yt-dlp`, handled by a local HTTP backend inside the app process.
- **Synced lyrics** from LRCLIB (timestamped lyrics only), with Classic and Spotlight display modes, per-track offset control, and automatic responsive sizing.
- **Responsive layout**: collapsing navigation, compact player, centered lyrics, and relocated cover art as the window gets narrower.
- **Library and playlists**: liked songs, history, disliked tracks, playlists, and offline downloads stored locally in SQLite.
- **Radio / autoplay** recommendations based on listening history, separate from playlist playback.
- **Home feed searches** you can add, remove, or clear completely.
- **Stream cache** with a configurable size limit (default 300 MB, LRU eviction).
- **Backup import / export** with Merge, Overwrite, Replace, and a Custom tree picker; a pre-restore backup is offered when data exists.
- **Dynamic background** colours sampled from album art.
- **Windows taskbar thumbnail toolbar** with Previous / Play-Pause / Next buttons.

## Installation

Download from [Releases](https://github.com/goataso/spoti/releases):

- [Spoti_1.0.0_x64-setup.exe](https://github.com/goataso/spoti/releases/download/v1.0.0/Spoti_1.0.0_x64-setup.exe) — per-user installer under `%LOCALAPPDATA%\Spoti\`; no admin prompt. **Recommended.**
- [Spoti_1.0.0_x64_en-US.msi](https://github.com/goataso/spoti/releases/download/v1.0.0/Spoti_1.0.0_x64_en-US.msi) — per-machine installer; Windows asks for administrator permission (UAC).

The app is not code-signed, so Windows SmartScreen may warn on first run.

## Manual setup and building

See [SETUP.md](SETUP.md) for requirements, running from source, build commands, and project structure.

## Data locations

- App data: `%APPDATA%\com.spoti.app\` (`app.db`, `server_cache.db`, logs, temp downloads).
- Installed app (per-user install): `%LOCALAPPDATA%\Spoti\`.

## Known limitations

- Only synced lyrics are accepted; songs without a timestamped LRCLIB match show "No lyrics found".
- Off-topic filtering is a negative keyword filter and can miss unusual results.
- Search, streaming, radio, and lyrics depend on YouTube, LRCLIB, and network availability.
- Shuffle picks a random next track instead of pre-shuffling the queue.
- The app is not code-signed, so Windows SmartScreen may warn on first run.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md) and [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md). For security issues, see [SECURITY.md](SECURITY.md).

## License

MIT — see [LICENSE](LICENSE).
