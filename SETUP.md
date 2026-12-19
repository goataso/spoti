# Manual Setup

Spoti is a Windows desktop music player built with Tauri 2, React + TypeScript + Vite, and a single in-process Rust backend.

## Requirements

- Windows 10/11 with WebView2 (bundled with current Windows).
- [Node.js](https://nodejs.org/) (LTS, includes npm).
- [Rust](https://rustup.rs/) with the MSVC toolchain.
- `yt-dlp.exe` placed at `src-tauri/bin/yt-dlp.exe` (not committed; bundled as a resource at build time).

## Install and run

```bash
npm install
npx tauri dev
```

Checks:

```bash
npx tsc --noEmit -p tsconfig.json
cargo check --manifest-path src-tauri/Cargo.toml
```

## Build

```bash
npx tauri build
```

Installers are written to:

- `src-tauri/target/release/bundle/msi/Spoti_1.0.0_x64_en-US.msi` — per-machine MSI; requires UAC elevation.
- `src-tauri/target/release/bundle/nsis/Spoti_1.0.0_x64-setup.exe` — per-user NSIS setup under `%LOCALAPPDATA%`; no admin prompt (recommended).

For a local build without installers:

```bash
npx tauri build --no-bundle
```

The app executable is `src-tauri/target/release/app.exe`.

## Project structure

| Path | Purpose |
|---|---|
| `src/` | React frontend: views, player, database helpers, recommendations, styling |
| `server.rs` | Rust backend embedded in the app: HTTP API, streaming, cache, lyrics, search/radio filtering |
| `server_bin.rs` | Standalone entry point for running the Rust backend in development |
| `src-tauri/` | Tauri shell, configuration, icons, Windows taskbar integration |
| `Cargo.toml` | Root Rust library/binary configuration |

`server.ts` and `server_db.ts` are legacy Node reference files and are not used by the Tauri build.

## Data locations

- App data: `%APPDATA%\com.spoti.app\` (`app.db`, `server_cache.db`, logs, temp downloads).
- Installed app (per-user install): `%LOCALAPPDATA%\Spoti\`.
