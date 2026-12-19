# Contributing to Spoti

Thanks for helping! Spoti is a late alpha desktop app; small, focused changes are easiest to review.

## Setup

Follow [SETUP.md](SETUP.md) for requirements, install, run, and build steps. Before opening a PR, run `npx tsc --noEmit -p tsconfig.json` and `cargo check --manifest-path src-tauri/Cargo.toml`; for Rust changes, also run `npx tauri build --no-bundle`.

## Conventions

- **Server logic goes in `server.rs`.** `server.ts` / `server_db.ts` are legacy reference files only.
- **Never commit `.env`, keys, cookies, tokens, personal databases, logs, or build output** (`dist/`, `target/`, `yt-dlp*.exe`, `src-tauri/bin/`).
- Use the existing stack: React + TypeScript + Tailwind, and Rust (Axum, rusqlite, reqwest).
- **Off-topic filtering is negative-only and global.** Don't hardcode channels, artists, or videos, and don't strip real title words.
- **Background colours come only from cover art.** Keep one continuous background without extra panels or dividers.
- **Lyrics:** only timestamped/synced lyrics are accepted; plain-only results are a miss.
- **Playback modes:** playlist playback and radio are separate. Repeat is temporary, defaults to `none`, resets on manual Next/Previous, and repeat-one clears after one replay.
- **Keep settings rows normally sized**, and keep database changes compatible with existing local databases.

## Pull requests and bugs

Keep PRs focused and describe what changed, why, and how you tested it. For bugs, include steps to reproduce, expected vs. actual behaviour, whether it happens on a fresh profile, app version/commit, Windows version, and relevant log lines — never `.env` contents or tokens.
