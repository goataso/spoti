//! Spoti - sidecar API server.
//! Rust port of `server.ts` (Express + yt-dlp + SQLite cache).

use std::{
    collections::{HashMap, HashSet},
    ffi::OsStr,
    path::{Path, PathBuf},
    process::Stdio,
    sync::{
        atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering},
        Arc, LazyLock, Mutex, MutexGuard, OnceLock,
    },
    time::{Duration, SystemTime},
};

use axum::{
    body::Body,
    extract::{DefaultBodyLimit, Path as AxPath, Query, Request, State},
    http::{header, HeaderMap, HeaderValue, Method, StatusCode, Uri},
    middleware::{self, Next},
    response::Response,
    routing::{get, post},
    Router,
};
use base64::{engine::general_purpose::STANDARD as B64, Engine};
use bytes::Bytes;
use regex::{Captures, Regex};
use rusqlite::{params, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use serde_json::{json, Map, Value};
use tokio::{
    io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt},
    process::Command,
    sync::{watch, Semaphore},
};
use tokio_util::{io::ReaderStream, sync::CancellationToken};
use unicode_normalization::UnicodeNormalization;

// ═══════════════════════════════════════════════════════════════════════════
// Config / helpers
// ═══════════════════════════════════════════════════════════════════════════

struct Config {
    app_data: PathBuf,
    ytdlp: PathBuf,
    stream_dir: PathBuf,
    is_prod: bool,
}

static CFG: OnceLock<Config> = OnceLock::new();
fn cfg() -> &'static Config {
    CFG.get().expect("config not initialised")
}

const CACHE_VERSION: &str = "v3";
const TWO_DAYS_MS: i64 = 2 * 86_400_000;
const LYRICS_LOOKUP_TIMEOUT_MS: u64 = 7000;
const LYRICS_CONCURRENCY: usize = 3;
const LYRICS_NEGATIVE_TTL_MS: i64 = 6 * 3_600_000;
const PORT: u16 = 57432;

macro_rules! re {
    ($name:ident, $pat:expr) => {
        static $name: LazyLock<Regex> = LazyLock::new(|| Regex::new($pat).unwrap());
    };
}

fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

fn now_ms() -> i64 {
    chrono::Utc::now().timestamp_millis()
}

fn iso_now() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Millis, true)
}

fn head(s: &str, n: usize) -> String {
    s.chars().take(n).collect()
}

fn tail(s: &str, n: usize) -> String {
    let c: Vec<char> = s.chars().collect();
    c[c.len().saturating_sub(n)..].iter().collect()
}

fn lossy(b: Vec<u8>) -> String {
    String::from_utf8_lossy(&b).into_owned()
}

const LOG_MAX_BYTES: u64 = 5 * 1024 * 1024;

fn append_file(path: &Path, text: &str) {
    use std::io::Write;
    if let Ok(meta) = std::fs::metadata(path) {
        if meta.len() + text.len() as u64 > LOG_MAX_BYTES {
            let backup = path.with_extension("log.1");
            let _ = std::fs::remove_file(&backup);
            let _ = std::fs::rename(path, &backup);
        }
    }
    if let Ok(mut f) = std::fs::OpenOptions::new().create(true).append(true).open(path) {
        let _ = f.write_all(text.as_bytes());
    }
}

/// Write one structured log line to stderr and the app's full log file.
/// Warnings and errors are also mirrored into `server-errors.log`.
fn log_line(level: &str, category: &str, message: &str) {
    let line = format!("[{}] [{}] [{}] {}\n", iso_now(), level, category, message);
    eprint!("{line}");
    if let Some(c) = CFG.get() {
        append_file(&c.app_data.join("server.log"), &line);
        if matches!(level, "WARN" | "ERROR") {
            append_file(&c.app_data.join("server-errors.log"), &line);
        }
    }
}

fn log_info(category: &str, message: impl AsRef<str>) {
    log_line("INFO", category, message.as_ref());
}

fn log_debug(category: &str, message: impl AsRef<str>) {
    log_line("DEBUG", category, message.as_ref());
}

fn log_warn(category: &str, message: impl AsRef<str>) {
    log_line("WARN", category, message.as_ref());
}

fn log_error(context: &str, error: &str, req_info: &str) {
    let msg = format!("context={context} req={} error={error}", req_info.trim());
    log_line("ERROR", "error", &msg);
}

fn vstr<'a>(v: &'a Value, k: &str) -> &'a str {
    v.get(k).and_then(|x| x.as_str()).unwrap_or("")
}

/// JS-style truthiness for a string field.
fn truthy(v: &Value, k: &str) -> bool {
    match v.get(k) {
        None | Some(Value::Null) => false,
        Some(Value::String(s)) => !s.is_empty(),
        Some(Value::Bool(b)) => *b,
        Some(Value::Number(n)) => n.as_f64().map_or(true, |f| f != 0.0),
        Some(_) => true,
    }
}

fn parse_body(b: &Bytes) -> Value {
    serde_json::from_slice(b).unwrap_or_else(|_| json!({}))
}

/// Error type; `Aborted` mirrors the AbortError of the original.
#[derive(Debug, Clone)]
enum E {
    Aborted,
    Msg(String),
}
impl std::fmt::Display for E {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        match self {
            E::Aborted => write!(f, "Request aborted"),
            E::Msg(m) => write!(f, "{m}"),
        }
    }
}
impl From<std::io::Error> for E {
    fn from(e: std::io::Error) -> Self {
        E::Msg(e.to_string())
    }
}
fn err<T>(s: impl Into<String>) -> Result<T, E> {
    Err(E::Msg(s.into()))
}
fn throw_if_aborted(c: &CancellationToken) -> Result<(), E> {
    if c.is_cancelled() {
        Err(E::Aborted)
    } else {
        Ok(())
    }
}

fn rinfo(m: &Method, u: &Uri) -> String {
    format!(" [{} {}]", m, u)
}

fn json_resp(code: u16, v: Value) -> Response {
    Response::builder()
        .status(code)
        .header(header::CONTENT_TYPE, "application/json; charset=utf-8")
        .body(Body::from(v.to_string()))
        .unwrap()
}
fn ok(v: Value) -> Response {
    json_resp(200, v)
}
fn e500(e: impl std::fmt::Display) -> Response {
    json_resp(500, json!({ "error": e.to_string() }))
}

// ═══════════════════════════════════════════════════════════════════════════
// Shared state
// ═══════════════════════════════════════════════════════════════════════════

struct LyricsJob {
    cancel: CancellationToken,
    waiters: AtomicUsize,
    rx: watch::Receiver<Option<Result<Value, E>>>,
}

struct VersionInfo {
    current: String,
    latest: Option<String>,
    checked_at: i64,
}

struct AppState {
    db: Mutex<Connection>,
    http: reqwest::Client,
    /// Videos that no longer exist (removed / private).
    missing: Mutex<HashSet<String>>,
    /// Single-track RAM cache (repeat mode only).
    cached_track: Mutex<Option<(String, Bytes)>>,
    /// One download per video at a time.
    dl_locks: Mutex<HashMap<String, Arc<tokio::sync::Mutex<()>>>>,
    lyrics_sem: Semaphore,
    lyrics_inflight: Mutex<HashMap<String, Arc<LyricsJob>>>,
    ytdlp_version: Mutex<Option<VersionInfo>>,
    ytdlp_update_inflight: AtomicBool,
}

impl AppState {
    fn db<T>(&self, f: impl FnOnce(&Connection) -> rusqlite::Result<T>) -> Result<T, E> {
        let c = lock(&self.db);
        f(&c).map_err(|e| E::Msg(e.to_string()))
    }
}

type St = State<Arc<AppState>>;

fn open_db() -> rusqlite::Result<Connection> {
    let path = cfg().app_data.join("server_cache.db");
    let c = Connection::open(&path).inspect_err(|e| {
        log_error("open_db: open SQLite database", &e.to_string(), &format!("path={}", path.display()));
    })?;
    c.busy_timeout(Duration::from_secs(5)).inspect_err(|e| {
        log_error("open_db: set busy_timeout", &e.to_string(), &format!("path={}", path.display()));
    })?;
    c.execute_batch(
        "CREATE TABLE IF NOT EXISTS search_cache (query TEXT PRIMARY KEY, results TEXT NOT NULL, ts INTEGER NOT NULL);
         CREATE TABLE IF NOT EXISTS track_cache (videoId TEXT PRIMARY KEY, info TEXT, audio TEXT, cover TEXT, lyrics TEXT);
         CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);",
    )
    .inspect_err(|e| log_error("open_db: create schema", &e.to_string(), &format!("path={}", path.display())))?;
    log_info("db", format!("opened SQLite database at {}", path.display()));
    Ok(c)
}

// ═══════════════════════════════════════════════════════════════════════════
// Track mapping
// ═══════════════════════════════════════════════════════════════════════════

re!(GENERIC_CHANNEL, r"(?i)lyrics|topic|vevo|official|offiziell|records|music|audio|visuali|karaoke|cover|media|7clouds|netrock|rap\s*video|amvs");
re!(NOISE_TAG, r"(?i)lyrics?|official|video|audio|visuali[sz]er|\bmv\b|\bm/v\b|\bhd\b|\b4k\b|remaster|\bexplicit\b|\bclean\b|performance edit");
re!(TITLE_VIDEO_SUFFIX, r"(?i)\s*[-–—]\s*(Official\s+)?(Music\s+)?Video.*$");
re!(TITLE_TAG, r"\s*[(\[][^)\]]*[)\]]");
re!(MULTI_SPACE, r"\s{2,}");
re!(SPACE_BEFORE_CLOSE, r"\s+([)\]])");
re!(ARTIST_TITLE, r"^(.+?)\s+[-–—]\s+(.+)$");
re!(FOUR_DIGITS, r"\d{4}");
// Global negative-only title blocklist: words that mark an upload as off-topic
// video content (trailers, promos, clips, reviews, tutorials, health clips, …)
// rather than a song. It is a heuristic keyword filter, not audio classification.
re!(OFF_TOPIC_TITLE, r"(?i)\b(?:(?:movie|film|game|anime|series|tv|launch|story|character|reveal)\s+tr[aá]ilers?|tr[aá]ilers?\s+(?:reaction|breakdown|analysis)|(?:movie|show|episode|series|tv|game)\s+promos?|promo\s+clips?|(?:episode|movie|game|series|show)\s+previews?|preview\s+clips?|(?:movie|film|tv|show|episode|podcast|interview|stream|gameplay|twitch)\s+clips?|tv\s+(?:commercials?|cms?)|commercial\s+breaks?|(?:official|game|movie|anime|cast|lineup|event)\s+announcements?|announcement\s+(?:trailer|video|teaser)|(?:festival|concert|cast|event|tour|full)\s+lineups?|lineup\s+(?:announcement|reveal)|game\s+vault|(?:movie|film|game|tech|product|phone|car|book|anime|episode|food|honest|album|song|track|gear)\s+reviews?|reviews?\s*[:|–—-]\s+\w+|reactions?\s+(?:to|video)|first\s+(?:time\s+)?reactions?|reacts?\s+to|(?:full|exclusive|backstage|press|podcast|radio|tv)\s+interviews?|interviews?\s+(?:with|by|on)|behind\s+the\s+scenes|making\s+of|full\s+movies?|full\s+episodes?|episode\s+\d+\s+(?:recap|explained|review|preview)|(?:ending|plot|story|lore)\s+explained|recaps?|unboxing|first\s+look|opening\s+ceremony|manga\s+(?:chapter|review|recap|explained|panel|coloring|edit|spoilers?|news)|how\s+to\s+(?:fix|make|cook|bake|build|draw|use|install|set\s*up|remove|clean|get\s+rid|treat|cure|heal|apply|style|lose\s+weight|grow|start|stop|avoid|prevent)|tutorials?|(?:health|beauty|skincare|skin\s+care|makeup|cooking|baking|workout|gym|diet|weight\s+loss|medical)\s+tips?|skin\s*care\s+(?:routine|tips?|tutorials?|products?|guide)|makeup\s+(?:routine|tutorials?|looks?|hauls?|transformation)|(?:itching|itchy|rashes?|symptoms?|treatments?|diagnos(?:is|ed))\s+(?:of|for|with|causes?|relief|and)|(?:skin|scalp|foot|eczema|psoriasis|fungal|allergy)\s+(?:itching|itchy|rashes?|relief|treatment|symptoms?|infection)|medical\s+(?:advice|info|news|condition)|healthcare|home\s+remed(?:y|ies)|relief\s+[-–—|]\s+\w+|weight\s+loss\s+(?:journey|workout|plan|diet|drinks?|recipes?)|(?:workout|gym)\s+(?:routine|plan|tutorials?|form|guide)|(?:easy|quick|healthy|homemade|simple|best|\d+\s+minute)\s+recipes?|recipes?\s+(?:for|with|ideas?|tutorial)|cooking\s+(?:videos?|tutorials?|recipes?|hacks?|show)|vlogs?|podcasts?|asmr)\b");
fn is_off_topic_title(title: &str) -> bool {
    OFF_TOPIC_TITLE.is_match(title)
}

fn clean_title(s: &str) -> String {
    let s = TITLE_VIDEO_SUFFIX.replace_all(s, "");
    let s = TITLE_TAG.replace_all(&s, |c: &Captures| {
        if NOISE_TAG.is_match(&c[0]) {
            String::new()
        } else {
            c[0].to_string()
        }
    });
    let s = MULTI_SPACE.replace_all(&s, " ");
    let s = SPACE_BEFORE_CLOSE.replace_all(&s, "$1");
    s.trim().to_string()
}

/// YouTube uploaders are often lyric channels; prefer the title's artist part
/// whenever the channel looks like a generic uploader.
fn split_track(v: &Value) -> (String, String) {
    let raw = {
        let t = vstr(v, "title");
        if t.is_empty() { vstr(v, "fulltitle") } else { t }
    }
    .trim()
    .to_string();
    let channel = {
        let u = vstr(v, "uploader");
        if u.is_empty() { vstr(v, "channel") } else { u }
    }
    .trim()
    .to_string();
    let cleaned = clean_title(&raw);

    if let Some(m) = ARTIST_TITLE.captures(&cleaned) {
        let candidate = clean_title(&m[1]);
        let rest = clean_title(&m[2]);
        let plausible = !candidate.is_empty()
            && !rest.is_empty()
            && candidate.chars().count() <= 60
            && candidate.split_whitespace().count() <= 6
            && !FOUR_DIGITS.is_match(&candidate);
        if plausible {
            if channel.is_empty() || GENERIC_CHANNEL.is_match(&channel) {
                return (rest, candidate);
            }
            if candidate.to_lowercase() == channel.to_lowercase() {
                return (rest, candidate);
            }
            if GENERIC_CHANNEL.is_match(&candidate) {
                return (rest, channel);
            }
        }
    }

    let artist = if !channel.is_empty() && !GENERIC_CHANNEL.is_match(&channel) {
        channel
    } else if !channel.is_empty() {
        channel
    } else {
        "Unknown Artist".to_string()
    };
    (cleaned, artist)
}

/// Live broadcasts and removed/private videos have no finite duration.
fn is_unplayable_result(v: &Value) -> bool {
    if v.is_null() {
        return true;
    }
    if v.get("is_live") == Some(&Value::Bool(true)) || vstr(v, "live_status") == "is_live" {
        return true;
    }
    let dur = match v.get("duration") {
        Some(Value::Number(n)) => n.as_f64().unwrap_or(0.0),
        Some(Value::String(s)) => s.parse::<f64>().unwrap_or(f64::NAN),
        _ => return true,
    };
    !(dur > 0.0)
}

fn video_id_of(v: &Value) -> String {
    for k in ["id", "videoId"] {
        if truthy(v, k) {
            return vstr(v, k).to_string();
        }
    }
    vstr(v, "webpage_url").split("v=").nth(1).unwrap_or("").to_string()
}

fn map_yt_video(v: &Value) -> Value {
    let (name, artist) = split_track(v);
    let id = video_id_of(v);
    let duration = v.get("duration").filter(|_| truthy(v, "duration")).cloned().unwrap_or(json!(0));
    json!({
        "id": id,
        "name": if name.is_empty() { "Unknown Title".to_string() } else { name },
        "artist": artist,
        "previewUrl": format!("/api/stream/{id}"),
        "duration": duration,
        "imageUrl": format!("/api/cover/{id}"),
        "type": "track",
    })
}

fn mime_from_buffer(buf: &[u8]) -> &'static str {
    let hex: String = buf.iter().take(8).map(|b| format!("{b:02x}")).collect();
    if hex.starts_with("494433") || hex.starts_with("fffb") || hex.starts_with("fff3") {
        return "audio/mpeg";
    }
    if hex.contains("66747970") {
        return "audio/mp4";
    }
    if hex.starts_with("1a45dfa3") {
        return "audio/webm";
    }
    "audio/mp4"
}

// ═══════════════════════════════════════════════════════════════════════════
// Search cache
// ═══════════════════════════════════════════════════════════════════════════

fn cache_key(q: &str) -> String {
    format!("{CACHE_VERSION}:{q}").to_lowercase()
}

fn get_cached_search(st: &AppState, q: &str) -> Option<Vec<Value>> {
    let key = cache_key(q);
    let row: Option<(String, i64)> = match st
        .db(|c| {
            c.query_row("SELECT results, ts FROM search_cache WHERE query = ?1", [&key], |r| {
                Ok((r.get(0)?, r.get(1)?))
            })
            .optional()
        }) {
        Ok(r) => r,
        Err(e) => {
            log_error("search cache read", &e.to_string(), &format!("key={key}"));
            None
        }
    };
    let Some((results, ts)) = row else {
        log_debug("search cache", format!("miss key={key}"));
        return None;
    };
    if now_ms() - ts < TWO_DAYS_MS {
        match serde_json::from_str::<Vec<Value>>(&results) {
            Ok(v) => {
                let before = v.len();
                let filtered: Vec<Value> = v.into_iter().filter(|t| !is_off_topic_title(vstr(t, "name"))).collect();
                if filtered.len() != before {
                    log_debug("search cache", format!("key={key} filtered {} off-topic row(s)", before - filtered.len()));
                }
                log_debug("search cache", format!("hit key={key} results={}", filtered.len()));
                return Some(filtered);
            }
            Err(e) => log_error(
                "search cache JSON parse",
                &e.to_string(),
                &format!("key={key} bytes={}", results.len()),
            ),
        }
    } else {
        log_debug("search cache", format!("expired key={key} age_ms={}", now_ms() - ts));
    }
    None
}

fn save_search_cache(st: &AppState, q: &str, results: &[Value]) {
    let key = cache_key(q);
    let json = match serde_json::to_string(results) {
        Ok(j) => j,
        Err(e) => {
            log_error("search cache serialize", &e.to_string(), &format!("key={key} results={}", results.len()));
            "[]".into()
        }
    };
    let len = results.len();
    if let Err(e) = st.db(|c| {
        c.execute(
            "INSERT OR REPLACE INTO search_cache (query, results, ts) VALUES (?1, ?2, ?3)",
            params![key, json, now_ms()],
        )
    }) {
        log_error("search cache write", &e.to_string(), &format!("key={key} results={len}"));
    } else {
        log_debug("search cache", format!("saved key={key} results={len} bytes={}", json.len()));
    }
}

// ═══════════════════════════════════════════════════════════════════════════
// yt-dlp
// ═══════════════════════════════════════════════════════════════════════════

fn ytdlp_cmd<I, S>(args: I) -> Command
where
    I: IntoIterator<Item = S>,
    S: AsRef<OsStr>,
{
    let mut c = Command::new(&cfg().ytdlp);
    c.args(args).kill_on_drop(true).stdin(Stdio::null());
    #[cfg(windows)]
    c.creation_flags(0x0800_0000); // CREATE_NO_WINDOW
    c
}

fn s(v: &str) -> String {
    v.to_string()
}

fn watch_url(id: &str) -> String {
    format!("https://www.youtube.com/watch?v={id}")
}

/// Run yt-dlp to completion. Dropping the future (client disconnect, timeout,
/// cancellation) kills the child process.
async fn run_collect(
    args: Vec<String>,
    cwd: Option<&Path>,
    timeout: Duration,
    timeout_msg: &str,
    cancel: &CancellationToken,
) -> Result<std::process::Output, E> {
    throw_if_aborted(cancel)?;
    let mut cmd = ytdlp_cmd(&args);
    cmd.stdout(Stdio::piped()).stderr(Stdio::piped());
    if let Some(d) = cwd {
        cmd.current_dir(d);
    }
    log_debug("yt-dlp", format!("spawn args={args:?} cwd={:?} timeout_ms={}", cwd, timeout.as_millis()));
    let child = cmd.spawn().map_err(|e| {
        log_error(
            "yt-dlp spawn",
            &e.to_string(),
            &format!("args={args:?} exe={}", cfg().ytdlp.display()),
        );
        E::from(e)
    })?;
    tokio::select! {
        r = child.wait_with_output() => match r {
            Ok(o) => {
                log_debug(
                    "yt-dlp",
                    format!("exit={:?} stdout_bytes={} stderr_bytes={} args={args:?}", o.status.code(), o.stdout.len(), o.stderr.len()),
                );
                Ok(o)
            }
            Err(e) => {
                log_error("yt-dlp wait", &e.to_string(), &format!("args={args:?}"));
                Err(E::from(e))
            }
        },
        _ = tokio::time::sleep(timeout) => {
            log_warn("yt-dlp", format!("timed out after {}ms: {timeout_msg} args={args:?}", timeout.as_millis()));
            err(timeout_msg)
        },
        _ = cancel.cancelled() => {
            log_debug("yt-dlp", format!("cancelled args={args:?}"));
            Err(E::Aborted)
        },
    }
}

/// Never fails: returns (exit code, stdout, stderr).
async fn run_ytdlp(args: Vec<String>, timeout_ms: u64) -> (i32, String, String) {
    let nc = CancellationToken::new();
    match run_collect(args, None, Duration::from_millis(timeout_ms), "yt-dlp timed out", &nc).await {
        Ok(o) => (o.status.code().unwrap_or(-1), lossy(o.stdout), lossy(o.stderr)),
        Err(e) => (-1, String::new(), format!("\n{e}")),
    }
}

fn parse_json_lines(stdout: &str) -> Result<Vec<Value>, E> {
    stdout
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(|l| serde_json::from_str::<Value>(l).map_err(|e| E::Msg(e.to_string())))
        .collect()
}

async fn search_with_ytdlp(query: &str) -> Result<Vec<Value>, E> {
    // https:// URL instead of the ytsearch scheme (avoids "Unsupported url scheme").
    let url = format!("https://www.youtube.com/results?search_query={}", urlencoding::encode(query));
    let nc = CancellationToken::new();
    log_info("search", format!("yt-dlp search start query={query:?}"));
    let out = run_collect(
        vec![url, s("--playlist-items"), s("1-10"), s("--dump-json"), s("--flat-playlist"), s("--no-check-certificate")],
        None,
        Duration::from_secs(90),
        "yt-dlp search timed out",
        &nc,
    )
    .await
    .map_err(|e| {
        if !matches!(e, E::Aborted) {
            log_error("search: yt-dlp execution", &e.to_string(), &format!("query={query:?}"));
        }
        e
    })?;
    if !out.status.success() {
        let stderr = lossy(out.stderr);
        let msg = format!("yt-dlp search failed: {stderr}");
        log_error(
            "search: yt-dlp exit",
            &msg,
            &format!("query={query:?} exit={:?}", out.status.code()),
        );
        return err(msg);
    }
    let parsed = parse_json_lines(&lossy(out.stdout)).map_err(|e| {
        log_error("search: parse yt-dlp JSON lines", &e.to_string(), &format!("query={query:?}"));
        e
    })?;
    log_info("search", format!("yt-dlp search done query={query:?} raw_results={}", parsed.len()));
    Ok(parsed)
}

async fn get_radio_with_ytdlp(video_id: &str, limit: usize) -> Result<Vec<Value>, E> {
    let url = format!("https://www.youtube.com/watch?v={video_id}&list=RD{video_id}");
    let nc = CancellationToken::new();
    log_info("radio", format!("yt-dlp radio start video_id={video_id} limit={limit}"));
    let out = run_collect(
        vec![url, s("--playlist-items"), format!("1-{limit}"), s("--dump-json"), s("--flat-playlist"), s("--no-check-certificate")],
        None,
        Duration::from_secs(90),
        "yt-dlp radio timed out",
        &nc,
    )
    .await
    .map_err(|e| {
        if !matches!(e, E::Aborted) {
            log_error("radio: yt-dlp execution", &e.to_string(), &format!("video_id={video_id} limit={limit}"));
        }
        e
    })?;
    if !out.status.success() {
        let msg = format!("yt-dlp radio failed: {}", lossy(out.stderr));
        log_error(
            "radio: yt-dlp exit",
            &msg,
            &format!("video_id={video_id} exit={:?}", out.status.code()),
        );
        return err(msg);
    }
    let parsed = parse_json_lines(&lossy(out.stdout)).map_err(|e| {
        log_error("radio: parse yt-dlp JSON lines", &e.to_string(), &format!("video_id={video_id}"));
        e
    })?;
    log_info("radio", format!("yt-dlp radio done video_id={video_id} raw_results={}", parsed.len()));
    Ok(parsed)
}

async fn get_info_with_ytdlp(video_id: &str, cancel: &CancellationToken) -> Result<Value, E> {
    log_debug("info", format!("yt-dlp info start video_id={video_id}"));
    let out = run_collect(
        vec![s("--dump-json"), watch_url(video_id)],
        None,
        Duration::from_secs(20),
        "yt-dlp info timed out",
        cancel,
    )
    .await
    .map_err(|e| {
        if !matches!(e, E::Aborted) {
            log_error("info: yt-dlp execution", &e.to_string(), &format!("video_id={video_id}"));
        }
        e
    })?;
    if !out.status.success() {
        let msg = format!("yt-dlp info failed: {}", lossy(out.stderr));
        log_error(
            "info: yt-dlp exit",
            &msg,
            &format!("video_id={video_id} exit={:?}", out.status.code()),
        );
        return err(msg);
    }
    let parsed = serde_json::from_slice(&out.stdout).map_err(|e| {
        log_error(
            "info: parse yt-dlp JSON",
            &e.to_string(),
            &format!("video_id={video_id} stdout_bytes={}", out.stdout.len()),
        );
        E::Msg(e.to_string())
    })?;
    log_debug("info", format!("yt-dlp info done video_id={video_id}"));
    Ok(parsed)
}

fn audio_args(video_id: &str) -> Vec<String> {
    vec![
        s("-o"), s("-"),
        s("-f"), s("bestaudio[ext=m4a]/bestaudio"),
        s("--no-playlist"),
        s("--no-check-certificate"),
        s("--no-warnings"),
        s("--socket-timeout"), s("20"),
        s("--retries"), s("2"),
        watch_url(video_id),
    ]
}

/// Download the whole audio into RAM (used for repeat-mode caching).
async fn download_with_ytdlp(video_id: &str) -> Result<Vec<u8>, E> {
    let nc = CancellationToken::new();
    log_info("download", format!("yt-dlp audio download start video_id={video_id}"));
    let out = run_collect(audio_args(video_id), None, Duration::from_secs(120), "yt-dlp download timed out", &nc)
        .await
        .map_err(|e| {
            log_error("download: yt-dlp execution", &e.to_string(), &format!("video_id={video_id}"));
            e
        })?;
    if !out.status.success() {
        let msg = format!("yt-dlp download failed: {}", tail(&lossy(out.stderr), 400));
        log_error(
            "download: yt-dlp exit",
            &msg,
            &format!("video_id={video_id} exit={:?}", out.status.code()),
        );
        return err(msg);
    }
    if out.stdout.is_empty() {
        log_error(
            "download: empty audio",
            "yt-dlp returned no data",
            &format!("video_id={video_id}"),
        );
        return err("yt-dlp returned no data");
    }
    log_info("download", format!("yt-dlp audio download done video_id={video_id} bytes={}", out.stdout.len()));
    Ok(out.stdout)
}

// Tell apart this video is gone from something temporary went wrong.
re!(MISSING_RE, r"video unavailable|video is unavailable|unavailable video|private video|removed by the uploader|has been removed|does not exist|account associated with this video has been terminated|video is not available|this video has been deleted|video has been deleted|video was removed|this video is no longer available|video is not found");

fn classify_ytdlp_error(output: &str) -> &'static str {
    if MISSING_RE.is_match(&output.to_lowercase()) {
        "missing"
    } else {
        "temporary"
    }
}

/// Stream yt-dlp output straight to disk. Written to `<path>.part` and renamed
/// on success so a half-written file is never served.
async fn download_to_temp_file(video_id: &str, temp_path: &Path) -> Result<(), E> {
    let part = PathBuf::from(format!("{}.part", temp_path.display()));
    let mut child = ytdlp_cmd(audio_args(video_id))
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .map_err(|e| {
            log_error("stream download: spawn yt-dlp", &e.to_string(), &format!("video_id={video_id}"));
            E::from(e)
        })?;
    let mut stdout = child.stdout.take().ok_or_else(|| {
        log_error("stream download: missing stdout pipe", "no stdout", &format!("video_id={video_id}"));
        E::Msg("no stdout".into())
    })?;
    let mut stderr = child.stderr.take().ok_or_else(|| {
        log_error("stream download: missing stderr pipe", "no stderr", &format!("video_id={video_id}"));
        E::Msg("no stderr".into())
    })?;

    let work = async {
        let mut file = tokio::fs::File::create(&part).await?;
        let err_task = tokio::spawn(async move {
            let mut b = Vec::new();
            let _ = stderr.read_to_end(&mut b).await;
            lossy(b)
        });
        tokio::io::copy(&mut stdout, &mut file).await?;
        file.flush().await?;
        let status = child.wait().await?;
        let stderr = err_task.await.unwrap_or_default();
        Ok::<_, E>((status, stderr))
    };

    let res = tokio::time::timeout(Duration::from_secs(120), work).await;
    let outcome: Result<(), E> = match res {
        Err(_) => {
            let _ = child.start_kill();
            err("yt-dlp download timed out")
        }
        Ok(Err(e)) => {
            let _ = child.start_kill();
            Err(e)
        }
        Ok(Ok((status, stderr))) => {
            if !status.success() {
                err(format!("yt-dlp download failed: {}", tail(&stderr, 400)))
            } else if tokio::fs::metadata(&part).await.map(|m| m.len()).unwrap_or(0) == 0 {
                err("yt-dlp returned no data")
            } else {
                tokio::fs::rename(&part, temp_path).await.map_err(E::from)
            }
        }
    };
    if outcome.is_err() {
        let _ = tokio::fs::remove_file(&part).await;
    }
    match &outcome {
        Ok(()) => log_info("stream download", format!("downloaded video_id={video_id} path={}", temp_path.display())),
        Err(e) => {
            let msg = e.to_string();
            let kind = classify_ytdlp_error(&msg);
            log_error(
                &format!("stream download: yt-dlp failure ({kind})"),
                &msg,
                &format!("video_id={video_id} part={}", part.display()),
            );
        }
    }
    outcome
}

async fn file_size(p: &Path) -> u64 {
    tokio::fs::metadata(p).await.map(|m| m.len()).unwrap_or(0)
}

// ── Stream cache eviction ──────────────────────────────────────────────────
// Streamed audio is cached on disk so replays start instantly. The folder is
// kept bounded by a configurable budget (`/api/cache/settings`):
//   * anything downloaded more than `STREAM_CACHE_MAX_AGE` ago is dropped,
//   * then the least recently used files are evicted until it fits the budget,
//   * orphaned `.part` files from a crashed download are removed.
// Deletion on Windows fails while a file is being streamed, so an in-use track
// is simply skipped and evicted on a later pass.
const DEFAULT_STREAM_CACHE_MAX_MB: u64 = 300;
const STREAM_CACHE_MIN_MB: u64 = 1;
const STREAM_CACHE_MAX_MB_LIMIT: u64 = 10_240;
const STREAM_CACHE_SETTING_KEY: &str = "stream_cache_max_mb";
const STREAM_CACHE_MAX_AGE: Duration = Duration::from_secs(7 * 24 * 60 * 60);
const STREAM_CACHE_PART_MAX_AGE: Duration = Duration::from_secs(60 * 60);

/// Live budget in bytes; changed at runtime by the settings endpoint.
static STREAM_CACHE_BUDGET: AtomicU64 = AtomicU64::new(DEFAULT_STREAM_CACHE_MAX_MB * 1024 * 1024);

fn cache_budget_bytes() -> u64 {
    STREAM_CACHE_BUDGET.load(Ordering::Relaxed)
}

fn cache_max_mb_from_db(c: &Connection) -> u64 {
    c.query_row(
        "SELECT value FROM settings WHERE key = ?1",
        [STREAM_CACHE_SETTING_KEY],
        |r| r.get::<_, String>(0),
    )
    .ok()
    .and_then(|v| v.trim().parse::<u64>().ok())
    .map(|mb| mb.clamp(STREAM_CACHE_MIN_MB, STREAM_CACHE_MAX_MB_LIMIT))
    .unwrap_or(DEFAULT_STREAM_CACHE_MAX_MB)
}

/// Refresh the file's mtime so the pruner treats it as recently used. Windows
/// disables last-access timestamps by default, so this is what makes the
/// eviction order a real LRU rather than "oldest download".
async fn touch_file(path: &Path) {
    let path = path.to_path_buf();
    let _ = tokio::task::spawn_blocking(move || {
        if let Ok(f) = std::fs::OpenOptions::new().write(true).open(&path) {
            let _ = f.set_modified(SystemTime::now());
        }
    })
    .await;
}

/// `keep` is the track that was just downloaded and is about to be served; it
/// is never evicted, even when it alone exceeds the budget. That makes a
/// budget smaller than one song behave as a single-track cache instead of
/// deleting the file before playback can start.
async fn prune_stream_cache(keep: Option<&Path>) {
    let Ok(mut rd) = tokio::fs::read_dir(&cfg().stream_dir).await else {
        log_warn("stream cache prune", format!("cannot read stream dir {}", cfg().stream_dir.display()));
        return;
    };
    let mut files: Vec<(PathBuf, u64, SystemTime)> = Vec::new();
    let mut total: u64 = 0;

    while let Ok(Some(entry)) = rd.next_entry().await {
        let path = entry.path();
        let Ok(meta) = entry.metadata().await else { continue };
        if !meta.is_file() {
            continue;
        }
        let modified = meta.modified().unwrap_or(SystemTime::UNIX_EPOCH);
        let age = SystemTime::now().duration_since(modified).unwrap_or_default();

        if path.extension().and_then(OsStr::to_str) == Some("part") {
            if age > STREAM_CACHE_PART_MAX_AGE {
                let _ = tokio::fs::remove_file(&path).await;
            }
            continue;
        }
        if age > STREAM_CACHE_MAX_AGE && tokio::fs::remove_file(&path).await.is_ok() {
            continue;
        }
        total += meta.len();
        files.push((path, meta.len(), modified));
    }

    let budget = cache_budget_bytes();
    if total <= budget {
        return;
    }
    files.sort_by_key(|(_, _, modified)| *modified); // least recently used first
    for (path, len, _) in files {
        if total <= budget {
            break;
        }
        if keep.map_or(false, |k| k == path.as_path()) {
            continue;
        }
        if tokio::fs::remove_file(&path).await.is_ok() {
            total = total.saturating_sub(len);
        }
    }
}

async fn download_to_temp_file_with_retry(st: &AppState, video_id: &str, attempts: u32) -> Result<PathBuf, E> {
    let temp_path = cfg().stream_dir.join(format!("{video_id}.m4a"));
    if file_size(&temp_path).await > 0 {
        log_debug("stream download", format!("disk cache hit video_id={video_id} path={}", temp_path.display()));
        touch_file(&temp_path).await;
        return Ok(temp_path);
    }

    // Concurrent range requests for the same track share one download.
    let lk = lock(&st.dl_locks).entry(video_id.to_string()).or_default().clone();
    let _guard = lk.lock().await;
    if file_size(&temp_path).await > 0 {
        log_debug("stream download", format!("disk cache hit after wait video_id={video_id}"));
        touch_file(&temp_path).await;
        return Ok(temp_path);
    }

    let mut last: Option<E> = None;
    for i in 0..attempts {
        log_debug("stream download", format!("attempt {}/{} video_id={video_id}", i + 1, attempts));
        match download_to_temp_file(video_id, &temp_path).await {
            Ok(()) => {
                // Keep the folder bounded as it grows, not only at boot.
                prune_stream_cache(Some(&temp_path)).await;
                return Ok(temp_path);
            }
            Err(e) => {
                let msg = e.to_string();
                let kind = classify_ytdlp_error(&msg);
                if kind == "missing" {
                    log_warn("stream download", format!("video missing, not retrying video_id={video_id} error={msg}"));
                    return Err(e);
                }
                log_warn(
                    "stream download retry",
                    format!("attempt {}/{} failed video_id={video_id} kind={kind} error={msg}", i + 1, attempts),
                );
                last = Some(e);
                tokio::time::sleep(Duration::from_millis(700 * (i as u64 + 1))).await;
            }
        }
    }
    let e = last.unwrap_or_else(|| E::Msg("download failed".into()));
    log_error(
        "stream download: all attempts failed",
        &e.to_string(),
        &format!("video_id={video_id} attempts={attempts}"),
    );
    Err(e)
}

// ── Subtitles → LRC ────────────────────────────────────────────────────────

re!(BLOCK_SPLIT, r"\n\n+");
re!(TS_RE, r"(?:(\d{2}):)?(\d{2}):(\d{2})[,.](\d{3})");
re!(HTML_TAG, r"<[^>]*>");
re!(FILE_LANG_SUFFIX, r"(?i)\.[a-zA-Z-]+\.(srt|vtt)$");
re!(FILE_ID_SUFFIX, r" \[[a-zA-Z0-9_-]{11}\]$");

fn parse_srt_to_lrc(srt: &str) -> Vec<String> {
    let mut out = Vec::new();
    let mut seen: HashSet<String> = HashSet::new();
    for block in BLOCK_SPLIT.split(srt) {
        let lines: Vec<&str> = block.trim().split('\n').collect();
        if lines.len() < 2 {
            continue;
        }
        let Some(ts_idx) = lines.iter().position(|l| l.contains("-->")) else { continue };
        let Some(m) = TS_RE.captures(lines[ts_idx]) else { continue };
        let hh: u32 = m.get(1).map_or(0, |x| x.as_str().parse().unwrap_or(0));
        let mm: u32 = m[2].parse().unwrap_or(0) + hh * 60;
        let ss = &m[3];
        let ms = &m[4][..2];
        let timestamp = format!("[{mm:02}:{ss}.{ms}]");

        let joined = lines[ts_idx + 1..].join(" ");
        let text = HTML_TAG
            .replace_all(&joined, "")
            .replace("&amp;", "&")
            .replace("&lt;", "<")
            .replace("&gt;", ">")
            .trim()
            .to_string();

        if !text.is_empty()
            && !seen.contains(&text)
            && !text.starts_with("WEBVTT")
            && !text.starts_with("Kind:")
            && !text.starts_with("Language:")
        {
            seen.insert(text.clone());
            out.push(format!("{timestamp} {text}"));
        }
    }
    out
}

#[allow(dead_code)]
async fn get_lyrics_with_ytdlp(
    video_id: &str,
    fallback_title: &str,
    cancel: &CancellationToken,
) -> Result<Option<String>, E> {
    throw_if_aborted(cancel)?;
    let tmp = cfg().app_data.join(".ytdlp_tmp").join(video_id);
    log_info("lyrics:ytdlp", format!("start video_id={video_id} fallback_title={fallback_title:?} tmp={}", tmp.display()));
    tokio::fs::create_dir_all(&tmp).await.map_err(|e| {
        log_error("lyrics:ytdlp: create temp dir", &e.to_string(), &format!("video_id={video_id} tmp={}", tmp.display()));
        E::from(e)
    })?;
    let r = lyrics_ytdlp_inner(video_id, fallback_title, cancel, &tmp).await;
    let _ = tokio::fs::remove_dir_all(&tmp).await;
    match &r {
        Ok(Some(lrc)) => log_info("lyrics:ytdlp", format!("found video_id={video_id} lrc_lines={}", lrc.lines().count())),
        Ok(None) => log_info("lyrics:ytdlp", format!("no subtitles video_id={video_id}")),
        Err(E::Aborted) => log_debug("lyrics:ytdlp", format!("aborted video_id={video_id}")),
        Err(e) => log_error("lyrics:ytdlp: lookup failed", &e.to_string(), &format!("video_id={video_id}")),
    }
    r
}

#[allow(dead_code)]
async fn lyrics_ytdlp_inner(
    video_id: &str,
    fallback_title: &str,
    cancel: &CancellationToken,
    tmp: &Path,
) -> Result<Option<String>, E> {
    // Step 1: detect the original subtitle language from video metadata.
    let mut sub_langs = s("en-orig,en");
    match get_info_with_ytdlp(video_id, cancel).await {
        Ok(info) => {
            let keys = |k: &str| -> Vec<String> {
                info.get(k).and_then(|v| v.as_object()).map(|m| m.keys().cloned().collect()).unwrap_or_default()
            };
            let manual = keys("subtitles");
            let auto = keys("automatic_captions");
            let orig_key = auto.iter().find(|k| k.ends_with("-orig")).cloned();
            let orig_lang = orig_key.as_ref().map(|k| k.trim_end_matches("-orig").to_string());

            if let (Some(lang), Some(okey)) = (&orig_lang, &orig_key) {
                // Only manual subs in the original language (skip uploader translations).
                let mut langs: Vec<String> = manual
                    .iter()
                    .filter(|l| *l == lang || l.starts_with(&format!("{lang}-")))
                    .cloned()
                    .collect();
                langs.push(okey.clone());
                let mut seen = HashSet::new();
                langs.retain(|l| seen.insert(l.clone()));
                sub_langs = langs.join(",");
            } else if !manual.is_empty() {
                sub_langs = manual.join(",");
            }
            log_info(
                "lyrics:ytdlp",
                format!(
                    "video_id={video_id} original_language={orig_lang:?} manual_subs={manual:?} auto_subs_count={} chosen_sub_langs={sub_langs}",
                    auto.len()
                ),
            );
        }
        Err(E::Aborted) => return Err(E::Aborted),
        Err(e) => log_warn(
            "lyrics:ytdlp",
            format!("video_id={video_id} could not detect subtitle language ({e}); using fallback: {sub_langs}"),
        ),
    }
    throw_if_aborted(cancel)?;

    log_info("lyrics:ytdlp", format!("video_id={video_id} requesting subtitles sub_langs={sub_langs} dir={}", tmp.display()));
    let out = run_collect(
        vec![
            s("--skip-download"), s("--write-subs"), s("--write-auto-subs"),
            s("--sub-langs"), sub_langs.clone(),
            s("--convert-subs"), s("srt"),
            s("--output"), s("lyric"),
            watch_url(video_id),
        ],
        Some(tmp),
        Duration::from_secs(45),
        "yt-dlp subtitles timed out",
        cancel,
    )
    .await
    .map_err(|e| {
        if !matches!(e, E::Aborted) {
            log_error("lyrics:ytdlp: subtitle download", &e.to_string(), &format!("video_id={video_id} sub_langs={sub_langs}"));
        }
        e
    })?;
    let stdout_text = lossy(out.stdout);
    let stderr_text = lossy(out.stderr);
    log_info(
        "lyrics:ytdlp",
        format!(
            "video_id={video_id} subtitles exit={:?} stdout={:?} stderr={:?}",
            out.status.code(),
            head(&stdout_text, 1000),
            head(&stderr_text, 1000)
        ),
    );
    if !out.status.success() {
        log_warn("lyrics:ytdlp", format!("video_id={video_id} yt-dlp subtitles exited with {:?}", out.status.code()));
    }

    let mut files: Vec<String> = Vec::new();
    if let Ok(mut rd) = tokio::fs::read_dir(tmp).await {
        while let Ok(Some(e)) = rd.next_entry().await {
            files.push(e.file_name().to_string_lossy().into_owned());
        }
    }
    files.sort();
    log_info("lyrics:ytdlp", format!("video_id={video_id} files_found={files:?}"));

    let find = |p: &dyn Fn(&str) -> bool| files.iter().find(|f| p(f)).cloned();
    let target = find(&|f| !f.contains("-orig") && f.ends_with(".srt") && !f.contains(".en.srt"))
        .or_else(|| find(&|f| f.contains(".en.srt")))
        .or_else(|| find(&|f| f.contains("-orig") && f.ends_with(".srt")))
        .or_else(|| find(&|f| f.ends_with(".srt")))
        .or_else(|| find(&|f| !f.contains("-orig") && f.ends_with(".vtt") && !f.contains(".en.vtt")))
        .or_else(|| find(&|f| f.contains(".en.vtt")))
        .or_else(|| find(&|f| f.contains("-orig") && f.ends_with(".vtt")))
        .or_else(|| find(&|f| f.ends_with(".vtt")));
    let Some(target) = target else {
        log_info("lyrics:ytdlp", format!("video_id={video_id} no .srt/.vtt file among {files:?}"));
        return Ok(None);
    };
    log_info("lyrics:ytdlp", format!("video_id={video_id} selected_subtitle_file={target}"));
    log_debug("lyrics:ytdlp", format!("video_id={video_id} stdout={stdout_text:?} stderr={stderr_text:?}"));

    let bytes = match tokio::fs::read(tmp.join(&target)).await {
        Ok(b) => b,
        Err(e) => {
            log_error(
                "lyrics:ytdlp: read subtitle file",
                &e.to_string(),
                &format!("video_id={video_id} file={}", tmp.join(&target).display()),
            );
            return Err(E::from(e));
        }
    };
    let mut lrc = parse_srt_to_lrc(&String::from_utf8_lossy(&bytes));

    // Song title: prefer the provided track name, then the filename.
    let fb = if !fallback_title.is_empty() && fallback_title != "lyric" { fallback_title.to_string() } else { String::new() };
    let mut real_title = fb.clone();
    if real_title.is_empty() {
        let t = FILE_LANG_SUFFIX.replace(&target, "");
        real_title = FILE_ID_SUFFIX.replace(&t, "").into_owned();
    }
    if real_title.is_empty() || real_title == "lyric" {
        real_title = fb;
    }

    let title_line = format!("[00:00.00] {real_title}");
    if !real_title.is_empty() && real_title != "lyric" && !lrc.iter().any(|l| l.contains(&title_line)) {
        for l in lrc.iter_mut() {
            if l.starts_with("[00:00.00]") {
                *l = l.replacen("[00:00.00]", "[00:01.50]", 1);
            }
        }
        lrc.insert(0, title_line);
    }

    let result = if lrc.is_empty() { None } else { Some(lrc.join("\n")) };
    log_info(
        "lyrics:ytdlp",
        format!(
            "video_id={video_id} parsed_srt_bytes={} lrc_lines={} title={real_title:?}",
            bytes.len(),
            lrc.len()
        ),
    );
    Ok(result)
}

// ═══════════════════════════════════════════════════════════════════════════
// Lyrics lookup
// ═══════════════════════════════════════════════════════════════════════════

fn normalize_text(s: &str) -> String {
    re!(NON_ALNUM, r"[^\p{L}\p{N}\s]");
    re!(WS, r"\s+");
    if s.is_empty() {
        return String::new();
    }
    let n = s.nfkd().collect::<String>().to_lowercase().replace('&', "and");
    let n = NON_ALNUM.replace_all(&n, " ");
    WS.replace_all(&n, " ").trim().to_string()
}

// ── Title cleaner ───────────────────────────────────────────────────────────
// Strips non-music clutter from lyrics-search titles: "Official Video",
// "Official Audio", "Remix", "HD", "Remastered 2011", "Sped Up", "Live", …
// Only tag-like material is removed; real title words (even in parentheses,
// e.g. "(The One That Got Away)") are kept.

re!(
    NOISE_PHRASES,
    r"(?i)\b(?:official\s+music\s+video|official\s+lyric\s+video|official\s+lyrics?\s+video|official\s+visuali[sz]er|official\s+video|official\s+audio|lyric\s+video|lyrics\s+video|music\s+video|video\s+song|audio\s+song|full\s+video|full\s+song|radio\s+edit|original\s+mix|extended\s+mix|club\s+mix|sped\s+up|speed\s+up|slowed\s*(?:\+|and|&)\s*reverb|slowed\s+reverb|bass\s+boosted|8d\s+audio|acoustic\s+version|live\s+version|single\s+version|album\s+version|remaster(?:ed)?\s+(?:19|20)\d{2}|behind\s+the\s+scenes|making\s+of)\b"
);
re!(
    NOISE_WORDS,
    r"(?i)\b(?:official|officiel|music|videos?|audio|lyrics?|lyrical|visuali[sz]er|hd|hq|[48]k|1080p|720p|480p|remaster(?:ed|s)?|live|clip|performance|edit|radio|single|album|explicit|clean|dirty|censored|version|acoustic|instrumental|karaoke|sped|speed|slowed|reverb|nightcore|bass|boosted|extended|club|dub|mixes|mix|remix|rmx|bootleg|mashup|flip|vip|lo\s*fi|cover|piano|guitar|trailer|teaser|full|songs?|original|mv|m\s*v|tiktok|shorts|reels|status|whatsapp|sing\s*along|singalong|prod|dir|directed|feat|ft|featuring|bonus|track|soundtrack|ost|(?:19|20)\d{2})\b"
);
// First word of a bracket/suffix that marks the whole thing as metadata.
re!(
    TAG_START,
    r"(?i)^(?:official|officiel|music|videos?|audio|lyrics?|lyrical|visuali[sz]er|hd|hq|[48]k|1080p|720p|480p|remaster(?:ed|s)?|clip|performance|edit|radio|single|album|explicit|clean|dirty|censored|version|acoustic|instrumental|karaoke|sped|speed|slowed|reverb|nightcore|bass|boosted|extended|club|dub|mix(?:es)?|remix|rmx|bootleg|mashup|flip|vip|lo\s*fi|trailer|teaser|sing\s*along|singalong|prod|dir|directed|feat|ft|featuring|bonus|soundtrack|ost|from)\b"
);
// Conservative, anchored list for a bare trailing tag with no brackets/separator.
re!(
    TRAILING_TAGS,
    r"(?i)(?:\s*[-–—|:]\s*)?(?:\b(?:official\s+music\s+video|official\s+lyric\s+video|official\s+lyrics?\s+video|official\s+visuali[sz]er|official\s+video|official\s+audio|lyric\s+video|lyrics\s+video|music\s+video|video\s+song|audio\s+song|full\s+video|full\s+song|radio\s+edit|original\s+mix|extended\s+mix|club\s+mix|sped\s*up|speed\s*up|slowed\s*(?:\+|and|&)\s*reverb|slowed(?:\s+reverb)?|bass\s+boosted|8d\s+audio|8d|nightcore|remaster(?:ed)?\s+(?:19|20)\d{2}|remaster(?:ed|s)?|remix|rmx|visuali[sz]er|lyrics?|lyrical|hd|hq|4k|8k|1080p|720p|480p|mv|m/v|official|audio|video|acoustic|instrumental|karaoke|extended|bootleg|mashup|lo\s*fi|lofi|live)\b\s*)+$"
);
re!(BRACKET_GROUP, r"[(\[{]([^)\]}]*)[)\]}]\s*");
re!(SEG_SEP, r"\s+[-–—|]\s+|\s*\|\s*");
re!(WS_RE, r"\s+");
// Unambiguous single-word tags (safe to drop as a "- Tag" suffix segment).
re!(
    STRONG_TAG_ONE,
    r"(?i)^(?:hd|hq|[48]k|1080p|720p|480p|official|officiel|remix|rmx|remaster(?:ed|s)?|visuali[sz]er|lyrics?|lyrical|karaoke|instrumental|nightcore|lo\s*fi|slowed|sped|8d|extended|bootleg|mashup|trailer|teaser|explicit|censored)\b"
);

/// Text left after removing every tag phrase/word; empty = pure clutter.
fn noise_remaining(s: &str) -> String {
    let n = normalize_text(s);
    let n = NOISE_PHRASES.replace_all(&n, " ");
    let n = NOISE_WORDS.replace_all(&n, " ");
    WS_RE.replace_all(&n, " ").trim().to_string()
}

/// True when a separator-delimited tail segment is only tags. Multi-word
/// segments just need to be all tags; single words must be unambiguous tags
/// so a real one-word title like "Song", "Live" or "Cover" is never dropped.
fn is_noise_segment(seg: &str) -> bool {
    let n = normalize_text(seg);
    if n.is_empty() || !noise_remaining(&n).is_empty() {
        return false;
    }
    n.split_whitespace().count() > 1 || STRONG_TAG_ONE.is_match(&n)
}

fn is_noise_bracket(inner: &str) -> bool {
    let n = normalize_text(inner);
    n.is_empty() || TAG_START.is_match(&n) || noise_remaining(&n).is_empty()
}

fn strip_noise_brackets(s: &str) -> String {
    let mut out = String::with_capacity(s.len());
    let mut last = 0usize;
    for c in BRACKET_GROUP.captures_iter(s) {
        let m = c.get(0).unwrap();
        let inner = c.get(1).unwrap().as_str();
        if is_noise_bracket(inner) {
            out.push_str(&s[last..m.start()]);
            if !out.is_empty() && !out.ends_with(' ') {
                out.push(' ');
            }
            last = m.end();
        }
    }
    if last == 0 {
        return s.to_string();
    }
    out.push_str(&s[last..]);
    WS_RE.replace_all(&out, " ").trim().to_string()
}

fn clean_clutter(s: &str) -> String {
    let original = s.trim();
    let mut cur = strip_noise_brackets(original);
    for _ in 0..4 {
        let before = cur.clone();
        // Drop trailing "… - Official Video" / "… | Remix" style segments that
        // consist only of tags.
        loop {
            let Some(m) = SEG_SEP.find_iter(&cur).last() else { break };
            let seg = cur[m.end()..].trim();
            if !seg.is_empty() && is_noise_segment(seg) {
                cur = cur[..m.start()].trim_end().to_string();
            } else {
                break;
            }
        }
        // Drop a bare trailing tag phrase ("… Official Video", "… Remix HD").
        if let Some(m) = TRAILING_TAGS.find(&cur) {
            let cut = cur[..m.start()]
                .trim_end_matches(|c: char| c.is_whitespace() || matches!(c, '-' | '–' | '—' | '|' | ':'));
            if !cut.is_empty() {
                cur = cut.to_string();
            }
        }
        cur = WS_RE.replace_all(&cur, " ").trim().to_string();
        if cur == before {
            break;
        }
    }
    if cur.is_empty() { original.to_string() } else { cur }
}

/// Titles to match against: the cleaned upload title plus any meaningful
/// parenthetical (often the real song title, e.g.
/// "… In another life I would be your girl (The One That Got Away)").
fn title_hints(track: &str) -> (String, Vec<String>, Vec<String>) {
    let clean_track = clean_clutter(track);
    let mut hints = vec![normalize_text(&clean_track)];
    let mut alts: Vec<String> = Vec::new();
    for c in BRACKET_GROUP.captures_iter(track) {
        let inner = c.get(1).unwrap().as_str();
        if is_noise_bracket(inner) {
            continue;
        }
        let alt = clean_clutter(inner);
        let h = normalize_text(&alt);
        if h.chars().count() >= 3 && !hints.contains(&h) {
            hints.push(h);
            alts.push(alt.trim().to_string());
        }
    }
    (clean_track, hints, alts)
}

re!(UPLOADER_NOISE, r"(?i)\b(vevo|official|channel|music|records|topic|lyrics|vibes|cloud|clouds|audio)\b");

/// Normalized word tokens, used for order-independent title/artist matching.
fn tokens_of(s: &str) -> Vec<String> {
    normalize_text(s).split_whitespace().map(str::to_string).collect()
}

/// Tokens of a title after tag clutter (brackets, trailing "Lyrics"/"Official
/// Video", etc.) is removed.
fn match_title_tokens(s: &str) -> Vec<String> {
    tokens_of(&clean_clutter(s))
}

/// Artist/uploader tokens with channel noise ("VEVO", "Official", "Topic"…)
/// removed.
fn match_artist_tokens(s: &str) -> Vec<String> {
    let n = normalize_text(s);
    let n = UPLOADER_NOISE.replace_all(&n, " ");
    WS_RE.replace_all(&n, " ").split_whitespace().map(str::to_string).collect()
}

/// True when every token in `needle` appears somewhere in `hay` (any order).
fn is_token_subset(needle: &[String], hay: &[String]) -> bool {
    !needle.is_empty() && needle.iter().all(|t| hay.contains(t))
}

/// A candidate duration is compatible when it is close to the track length.
/// Unknown durations pass, and short tracks get a small absolute slack. A
/// candidate is rejected only when it is clearly a different version (e.g. a
/// 30-second preview against a 3-minute song).
const LYRICS_DURATION_MIN_RATIO: f64 = 0.65;
const LYRICS_DURATION_MAX_RATIO: f64 = 1.35;
const LYRICS_DURATION_ABS_SLACK_S: f64 = 10.0;
/// A hit within this many seconds of the track is considered exact enough to
/// stop running further LRCLIB queries.
const LYRICS_CLOSE_DURATION_S: f64 = 3.0;

fn duration_compatible(cand_duration: f64, track_duration: f64) -> bool {
    if cand_duration <= 0.0 || track_duration <= 0.0 {
        return true;
    }
    if (cand_duration - track_duration).abs() <= LYRICS_DURATION_ABS_SLACK_S {
        return true;
    }
    let ratio = cand_duration / track_duration;
    ratio >= LYRICS_DURATION_MIN_RATIO && ratio <= LYRICS_DURATION_MAX_RATIO
}

fn value_duration(v: &Value) -> f64 {
    v.get("duration").and_then(|d| d.as_f64()).unwrap_or(0.0)
}

fn verify_match(
    result: &Value,
    raw_track: &str,
    raw_artist: &str,
    hints: &[String],
    track_duration: f64,
) -> bool {
    if !truthy(result, "trackName") || !truthy(result, "artistName") {
        return false;
    }
    // Timed lyrics only — plain/untimed text is treated as a miss even when
    // its title and duration match perfectly.
    if !truthy(result, "syncedLyrics") {
        return false;
    }
    // Never pick a lyrics version that is clearly a different length.
    if !duration_compatible(value_duration(result), track_duration) {
        return false;
    }

    let result_track = match_title_tokens(vstr(result, "trackName"));
    let result_artist = match_artist_tokens(vstr(result, "artistName"));
    if result_track.is_empty() || result_artist.is_empty() {
        return false;
    }

    let raw_title = match_title_tokens(raw_track);
    let raw_artist_tokens = tokens_of(raw_artist);
    let clean_uploader = match_artist_tokens(raw_artist);
    let hint_tokens: Vec<Vec<String>> = hints.iter().map(|h| tokens_of(h)).filter(|t| !t.is_empty()).collect();

    // Everything the track title / uploader / artist tells us, as a token bag.
    let mut pool: Vec<String> = raw_title.clone();
    for h in &hint_tokens {
        pool.extend(h.iter().cloned());
    }
    pool.extend(clean_uploader.iter().cloned());
    pool.extend(raw_artist_tokens.iter().cloned());

    // Title match: candidate title equals the title, or wraps it with artist /
    // extra words ("Señorita Letra" ↔ "Shawn Mendes, Camila Cabello - Señorita
    // (Lyrics) Letra"), in any word order.
    let title_matches = is_token_subset(&result_track, &raw_title)
        || is_token_subset(&raw_title, &result_track)
        || hint_tokens
            .iter()
            .any(|h| is_token_subset(h, &result_track) || is_token_subset(&result_track, h));

    // Artist match: candidate artist fits the known names, or the candidate
    // title itself carries the uploader/artist ("Artist - Title" patterns).
    let artist_matches = is_token_subset(&result_artist, &pool)
        || is_token_subset(&clean_uploader, &result_artist)
        || is_token_subset(&raw_artist_tokens, &result_artist)
        || is_token_subset(&clean_uploader, &result_track)
        || is_token_subset(&raw_artist_tokens, &result_track);

    title_matches && artist_matches
}

/// GET → JSON. `Ok(None)` on any HTTP/parse failure, `Err(Aborted)` on cancel.
async fn http_get_json(
    st: &AppState,
    url: &str,
    query: &[(&str, &str)],
    cancel: &CancellationToken,
) -> Result<Option<Value>, E> {
    let req = st.http.get(url).query(query).timeout(Duration::from_millis(LYRICS_LOOKUP_TIMEOUT_MS));
    let ctx = format!("url={url} query={query:?}");
    let fut = async {
        let r = match req.send().await {
            Ok(r) => r,
            Err(e) => {
                log_error("lyrics: http request failed", &e.to_string(), &ctx);
                return Ok::<Option<Value>, E>(None);
            }
        };
        let status = r.status();
        if !status.is_success() {
            log_warn(
                "lyrics: http non-success status",
                format!("status={status} {ctx}"),
            );
            return Ok(None);
        }
        match r.json::<Value>().await {
            Ok(v) => Ok(Some(v)),
            Err(e) => {
                log_error("lyrics: http JSON parse failed", &e.to_string(), &ctx);
                Ok(None)
            }
        }
    };
    tokio::select! {
        v = fut => v,
        _ = cancel.cancelled() => {
            log_debug("lyrics: http request cancelled", &ctx);
            Err(E::Aborted)
        }
    }
}

async fn query_lrclib(
    st: &AppState,
    query: &str,
    raw_track: &str,
    raw_artist: &str,
    hints: &[String],
    track_duration: f64,
    cancel: &CancellationToken,
) -> Result<Vec<Value>, E> {
    let q = query.trim();
    if q.is_empty() {
        log_debug("lyrics:lrclib", "empty query skipped");
        return Ok(Vec::new());
    }
    log_info("lyrics:lrclib", format!("search q={q:?} raw_track={raw_track:?} raw_artist={raw_artist:?} hints={hints:?} track_duration={track_duration}"));
    let resp = http_get_json(st, "https://lrclib.net/api/search", &[("q", q)], cancel).await?;
    let items = match resp {
        Some(Value::Array(items)) => items,
        Some(other) => {
            log_warn(
                "lyrics:lrclib",
                format!("q={q:?} unexpected response shape: {}", head(&other.to_string(), 300)),
            );
            return Ok(Vec::new());
        }
        None => {
            log_warn("lyrics:lrclib", format!("q={q:?} no response / request failed"));
            return Ok(Vec::new());
        }
    };
    let mut accepted = Vec::new();
    let mut rejected: Vec<String> = Vec::new();
    for item in &items {
        if verify_match(item, raw_track, raw_artist, hints, track_duration) {
            accepted.push(item.clone());
        } else if rejected.len() < 8 {
            rejected.push(format!(
                "{} | {} | duration={} synced={} plain={} duration_ok={}",
                vstr(item, "trackName"),
                vstr(item, "artistName"),
                value_duration(item),
                truthy(item, "syncedLyrics"),
                truthy(item, "plainLyrics"),
                duration_compatible(value_duration(item), track_duration)
            ));
        }
    }
    log_info(
        "lyrics:lrclib",
        format!(
            "q={q:?} raw={} accepted_synced={} rejected_sample={rejected:?}",
            items.len(),
            accepted.iter().filter(|c| truthy(c, "syncedLyrics")).count()
        ),
    );
    Ok(accepted)
}

/// Higher is better. Synced lyrics always dominate (plain-only rows score 0
/// and can never win, even with a perfect duration match). Among synced
/// matches, duration closeness to the track is the main tie-breaker (up to
/// 900 points, losing 30 per second of difference); the exact title-hint bonus
/// is only 50, so it cannot override a clearly better duration match.
fn lyrics_rank(v: &Value, hints: &[String], track_duration: f64) -> i64 {
    if !truthy(v, "syncedLyrics") {
        return 0;
    }
    let mut score = 10_000;
    let t = match_title_tokens(vstr(v, "trackName"));
    if hints.iter().any(|h| {
        let ht = tokens_of(h);
        h.chars().count() >= 3 && (is_token_subset(&ht, &t) || is_token_subset(&t, &ht))
    }) {
        score += 50;
    }
    let cand_duration = value_duration(v);
    if track_duration > 0.0 && cand_duration > 0.0 {
        let diff = (cand_duration - track_duration).abs();
        let bonus = (900.0 - diff * 30.0).clamp(0.0, 900.0);
        score += bonus.round() as i64;
    }
    score
}

fn pick_lyrics(cands: Vec<Value>, hints: &[String], track_duration: f64) -> Option<Value> {
    cands
        .into_iter()
        .filter(|c| truthy(c, "syncedLyrics"))
        .max_by_key(|c| lyrics_rank(c, hints, track_duration))
}

re!(TITLE_SPLIT, r"\s*[-–—|:/]\s*");

async fn get_lyrics(
    st: &AppState,
    track: &str,
    artist: &str,
    video_id: Option<&str>,
    track_duration: f64,
    cancel: &CancellationToken,
) -> Result<Value, E> {
    throw_if_aborted(cancel)?;
    log_info(
        "lyrics",
        format!("lookup start track={track:?} artist={artist:?} video_id={video_id:?} track_duration={track_duration}"),
    );
    let (clean_track, hints, alt_titles) = title_hints(track);

    let (mut part_a, mut part_b) = (String::new(), String::new());
    if TITLE_SPLIT.is_match(&clean_track) {
        let parts: Vec<&str> = TITLE_SPLIT.split(&clean_track).collect();
        if parts.len() >= 2 {
            part_a = parts[0].trim().to_string();
            part_b = parts[1..].join(" - ").trim().to_string();
        }
    }
    let have_parts = !part_a.is_empty() && !part_b.is_empty();
    log_info(
        "lyrics",
        format!(
            "title normalized track={track:?} clean_track={clean_track:?} hints={hints:?} alt_titles={alt_titles:?} part_a={part_a:?} part_b={part_b:?}"
        ),
    );

    let mut best: Option<Value> = None;
    let mut source: Option<&str> = None;

    // Stage 1: LRCLIB with candidate queries.
    // Meaningful parentheticals are often the real title, so query them first.
    let mut queries: Vec<String> = Vec::new();
    for alt in &alt_titles {
        if alt.is_empty() {
            continue;
        }
        if have_parts {
            queries.push(format!("{part_a} {alt}"));
        }
        queries.push(alt.clone());
    }
    if have_parts {
        queries.push(format!("{part_a} {part_b}"));
        queries.push(format!("{part_b} {part_a}"));
    }
    queries.push(clean_track.clone());
    if !artist.is_empty() && !clean_track.to_lowercase().contains(&artist.to_lowercase()) {
        queries.push(format!("{clean_track} {artist}"));
    }
    let mut seen = HashSet::new();
    queries.retain(|q| seen.insert(q.to_lowercase()));
    log_info("lyrics", format!("stage1 LRCLIB queries={queries:?}"));

    // Collect verified candidates from every query and rank them globally:
    // any synced hit beats any plain one, regardless of which query found it.
    // Only stop early when the hit's duration is very close to the track;
    // otherwise keep querying so a better-length version can win.
    let mut candidates: Vec<Value> = Vec::new();
    for q in &queries {
        throw_if_aborted(cancel)?;
        let found = query_lrclib(st, q, track, artist, &hints, track_duration, cancel).await?;
        let has_close_synced = found.iter().any(|c| {
            truthy(c, "syncedLyrics") && {
                let cd = value_duration(c);
                track_duration <= 0.0 || cd <= 0.0 || (cd - track_duration).abs() <= LYRICS_CLOSE_DURATION_S
            }
        });
        let has_any_synced = found.iter().any(|c| truthy(c, "syncedLyrics"));
        candidates.extend(found);
        if has_close_synced {
            log_info("lyrics", format!("stage1 close-duration synced hit query={q:?}, stopping further LRCLIB queries"));
            break;
        }
        if has_any_synced {
            log_info("lyrics", format!("stage1 synced hit query={q:?} has no close duration match; trying remaining queries"));
        }
    }
    if let Some(v) = pick_lyrics(std::mem::take(&mut candidates), &hints, track_duration) {
        log_info(
            "lyrics",
            format!(
                "stage1 selected source=lrclib trackName={:?} artistName={:?} duration={:?} synced={}",
                vstr(&v, "trackName"),
                vstr(&v, "artistName"),
                v.get("duration").cloned().unwrap_or(Value::Null),
                truthy(&v, "syncedLyrics")
            ),
        );
        best = Some(v);
        source = Some("lrclib");
    } else {
        log_info("lyrics", "stage1 LRCLIB found no synced match");
    }

    // Stage 2: iTunes metadata resolution.
    if best.is_none() {
        throw_if_aborted(cancel)?;
        let term = if have_parts { format!("{part_a} {part_b}") } else { clean_track.clone() };
        log_info("lyrics", format!("stage2 iTunes metadata search term={term:?}"));
        match http_get_json(
            st,
            "https://itunes.apple.com/search",
            &[("term", &term), ("media", "music"), ("limit", "3")],
            cancel,
        )
        .await
        {
            Ok(Some(it)) => {
                let items = it.get("results").and_then(|r| r.as_array()).cloned().unwrap_or_default();
                log_info("lyrics", format!("stage2 iTunes results={}", items.len()));
                for t in items {
                    throw_if_aborted(cancel)?;
                    if truthy(&t, "trackName") && truthy(&t, "artistName") {
                        let q = format!("{} {}", vstr(&t, "trackName"), vstr(&t, "artistName"));
                        log_info("lyrics", format!("stage2 iTunes candidate q={q:?}"));
                        best = pick_lyrics(query_lrclib(st, &q, track, artist, &hints, track_duration, cancel).await?, &hints, track_duration);
                        if best.is_some() {
                            source = Some("lrclib (via iTunes)");
                            log_info("lyrics", format!("stage2 selected via iTunes q={q:?}"));
                            break;
                        }
                    }
                }
            }
            Ok(None) => log_warn("lyrics", format!("stage2 iTunes no response term={term:?}")),
            Err(E::Aborted) => return Err(E::Aborted),
            Err(e) => log_error("lyrics: stage2 iTunes", &e.to_string(), &format!("term={term:?}")),
        }
    }

    // Stage 3 removed: yt-dlp auto-captions produce rolling duplicate lines.
    let _ = video_id;
    log_info("lyrics", "stage3 skipped: YouTube auto-captions disabled");

    throw_if_aborted(cancel)?;

    if let Some(Value::Object(mut m)) = best {
        // Only timestamped lyrics count; plain-only text is a miss.
        if truthy(&Value::Object(m.clone()), "syncedLyrics") {
            m.insert("source".into(), source.map_or(Value::Null, |s| json!(s)));
            log_info(
                "lyrics",
                format!(
                    "lookup success track={track:?} artist={artist:?} video_id={video_id:?} source={source:?} result_track={:?} result_artist={:?}",
                    vstr(&Value::Object(m.clone()), "trackName"),
                    vstr(&Value::Object(m.clone()), "artistName")
                ),
            );
            return Ok(Value::Object(m));
        }
    }
    log_warn(
        "lyrics",
        format!("lookup miss (no synced lyrics) track={track:?} artist={artist:?} video_id={video_id:?}"),
    );
    Ok(json!({ "plainLyrics": null, "syncedLyrics": null, "source": null }))
}

// ── Dedupe / concurrency guard ─────────────────────────────────────────────

struct Detach {
    st: Arc<AppState>,
    key: String,
    job: Arc<LyricsJob>,
}
impl Drop for Detach {
    fn drop(&mut self) {
        let mut map = lock(&self.st.lyrics_inflight);
        let prev = self.job.waiters.fetch_sub(1, Ordering::SeqCst);
        if prev == 1 && !self.job.cancel.is_cancelled() {
            // No consumers left — cancel the shared upstream work.
            self.job.cancel.cancel();
            if map.get(&self.key).map_or(false, |j| Arc::ptr_eq(j, &self.job)) {
                map.remove(&self.key);
            }
        }
    }
}

async fn lookup_lyrics_coalesced(
    st: &Arc<AppState>,
    key: String,
    signal: &CancellationToken,
    track: String,
    artist: String,
    id: Option<String>,
    track_duration: f64,
) -> Result<Value, E> {
    let job = {
        let mut map = lock(&st.lyrics_inflight);
        let job = if let Some(j) = map.get(&key) {
            log_debug("lyrics:coalesce", format!("joining inflight lookup key={key}"));
            j.clone()
        } else {
            let cancel = CancellationToken::new();
            let (tx, rx) = watch::channel(None);
            let job = Arc::new(LyricsJob { cancel: cancel.clone(), waiters: AtomicUsize::new(0), rx });
            map.insert(key.clone(), job.clone());
            log_info(
                "lyrics:coalesce",
                format!("starting lookup key={key} track={track:?} artist={artist:?} video_id={id:?}"),
            );

            let (st2, key2, job2) = (st.clone(), key.clone(), job.clone());
            let (track2, artist2, id2) = (track.clone(), artist.clone(), id.clone());
            tokio::spawn(async move {
                let res = async {
                    let _permit = tokio::select! {
                        p = st2.lyrics_sem.acquire() => p.map_err(|e| {
                            log_error("lyrics: semaphore acquire", &e.to_string(), &format!("key={key2}"));
                            E::Msg(e.to_string())
                        })?,
                        _ = cancel.cancelled() => return Err(E::Aborted),
                    };
                    throw_if_aborted(&cancel)?;
                    get_lyrics(&st2, &track2, &artist2, id2.as_deref(), track_duration, &cancel).await
                }
                .await;
                match &res {
                    Ok(v) => log_debug(
                        "lyrics:coalesce",
                        format!("lookup finished key={key2} synced={} source={:?}", truthy(v, "syncedLyrics"), vstr(v, "source")),
                    ),
                    Err(E::Aborted) => log_debug("lyrics:coalesce", format!("lookup aborted key={key2}")),
                    Err(e) => log_error("lyrics:coalesce lookup failed", &e.to_string(), &format!("key={key2}")),
                }
                {
                    let mut map = lock(&st2.lyrics_inflight);
                    if map.get(&key2).map_or(false, |j| Arc::ptr_eq(j, &job2)) {
                        map.remove(&key2);
                    }
                }
                let _ = tx.send(Some(res));
            });
            job
        };
        job.waiters.fetch_add(1, Ordering::SeqCst);
        job
    };
    let _detach = Detach { st: st.clone(), key, job: job.clone() };

    let mut rx = job.rx.clone();
    let out = tokio::select! {
        _ = signal.cancelled() => Err(E::Aborted),
        r = async {
            let v = match rx.wait_for(|v| v.is_some()).await {
                Ok(g) => (*g).clone(),
                Err(_) => None,
            };
            v.unwrap_or(Err(E::Aborted))
        } => r,
    };
    match &out {
        Err(E::Aborted) => log_debug("lyrics:coalesce", "waiter cancelled/aborted"),
        Err(e) => log_error("lyrics:coalesce waiter error", &e.to_string(), ""),
        Ok(_) => {}
    }
    out
}

// ═══════════════════════════════════════════════════════════════════════════
// yt-dlp maintenance
// ═══════════════════════════════════════════════════════════════════════════

fn compare_versions(a: &str, b: &str) -> i32 {
    let p = |s: &str| s.split('.').map(|n| n.parse::<i64>().unwrap_or(0)).collect::<Vec<_>>();
    let (pa, pb) = (p(a), p(b));
    for i in 0..pa.len().max(pb.len()) {
        let d = pa.get(i).copied().unwrap_or(0) - pb.get(i).copied().unwrap_or(0);
        if d != 0 {
            return if d > 0 { 1 } else { -1 };
        }
    }
    0
}

re!(UPDATE_DISABLED_RE, r"--update\s+(no|false)|--no-update|--update=false");

fn updates_disabled_by_config() -> bool {
    let env = |k: &str| std::env::var(k).ok().filter(|v| !v.is_empty()).map(PathBuf::from);
    let mut candidates = Vec::new();
    if let Some(a) = env("APPDATA") {
        candidates.push(a.join("yt-dlp").join("config"));
    }
    if let Some(u) = env("USERPROFILE") {
        candidates.push(u.join(".config").join("yt-dlp").join("config"));
        candidates.push(u.join(".yt-dlp").join("config"));
    }
    candidates
        .iter()
        .filter_map(|p| std::fs::read_to_string(p).ok())
        .any(|t| UPDATE_DISABLED_RE.is_match(&t))
}

async fn ytdlp_status_info(st: &AppState) -> (String, Option<String>) {
    let now = now_ms();
    if let Some(v) = lock(&st.ytdlp_version).as_ref() {
        if now - v.checked_at < 10 * 60 * 1000 {
            return (v.current.clone(), v.latest.clone());
        }
    }
    let (_, out, _) = run_ytdlp(vec![s("--version")], 15_000).await;
    let current = out.split_whitespace().next().unwrap_or("").to_string();

    let latest = async {
        let r = st
            .http
            .get("https://api.github.com/repos/yt-dlp/yt-dlp/releases/latest")
            .header("User-Agent", "spoti")
            .timeout(Duration::from_secs(8))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        let v: Value = r.json().await.ok()?;
        v.get("tag_name")?.as_str().map(|t| t.trim_start_matches('v').to_string())
    }
    .await;

    *lock(&st.ytdlp_version) = Some(VersionInfo { current: current.clone(), latest: latest.clone(), checked_at: now });
    (current, latest)
}

async fn ytdlp_status_payload(st: &AppState) -> Value {
    let (current, latest) = ytdlp_status_info(st).await;
    let update_available = latest
        .as_deref()
        .map_or(false, |l| !current.is_empty() && compare_versions(l, &current) > 0);
    json!({
        "current": current,
        "latest": latest,
        "updateAvailable": update_available,
        "updatesDisabled": updates_disabled_by_config(),
    })
}

#[derive(Serialize, Deserialize, Clone)]
#[serde(rename_all = "camelCase", default)]
struct YtdlpUpdateSettings {
    enabled: bool,
    frequency_hours: f64,
    last_checked: i64,
    last_status: String,
}
impl Default for YtdlpUpdateSettings {
    fn default() -> Self {
        Self { enabled: true, frequency_hours: 24.0, last_checked: 0, last_status: String::new() }
    }
}

fn get_update_settings(st: &AppState) -> YtdlpUpdateSettings {
    st.db(|c| {
        c.query_row("SELECT value FROM settings WHERE key = 'ytdlp_update'", [], |r| r.get::<_, String>(0)).optional()
    })
    .ok()
    .flatten()
    .and_then(|v| serde_json::from_str(&v).ok())
    .unwrap_or_default()
}

fn save_update_settings(st: &AppState, s: &YtdlpUpdateSettings) {
    let v = serde_json::to_string(s).unwrap_or_default();
    let _ = st.db(|c| {
        c.execute("INSERT OR REPLACE INTO settings (key, value) VALUES ('ytdlp_update', ?1)", [v])
    });
}

struct UpdateResult {
    success: bool,
    output: String,
    settings: YtdlpUpdateSettings,
}

async fn run_ytdlp_update(st: &AppState) -> UpdateResult {
    if st.ytdlp_update_inflight.swap(true, Ordering::SeqCst) {
        return UpdateResult { success: false, output: s("Update already in progress"), settings: get_update_settings(st) };
    }
    let res = ytdlp_cmd(["-U", "--no-check-certificate"]).stdout(Stdio::piped()).stderr(Stdio::piped()).output().await;
    st.ytdlp_update_inflight.store(false, Ordering::SeqCst);

    let mut settings = get_update_settings(st);
    settings.last_checked = now_ms();
    let (success, output) = match res {
        Ok(o) => {
            let (so, se) = (lossy(o.stdout), lossy(o.stderr));
            let raw = if !so.is_empty() { so } else { se };
            let code = o.status.code().unwrap_or(-1);
            let out = raw.trim().to_string();
            let out = if out.is_empty() {
                if code == 0 { s("yt-dlp is up to date") } else { format!("Exited with code {code}") }
            } else {
                out
            };
            settings.last_status = {
                let l = out.split('\n').last().unwrap_or("").trim().to_string();
                if l.is_empty() { out.clone() } else { l }
            };
            println!("[yt-dlp update] {}", settings.last_status);
            (o.status.success(), out)
        }
        Err(e) => {
            settings.last_status = format!("Error: {e}");
            (false, e.to_string())
        }
    };
    save_update_settings(st, &settings);
    UpdateResult { success, output, settings }
}

fn start_ytdlp_auto_updater(st: Arc<AppState>) {
    tokio::spawn(async move {
        tokio::time::sleep(Duration::from_secs(5)).await;
        loop {
            let s = get_update_settings(&st);
            if s.enabled {
                let interval = s.frequency_hours.max(1.0) * 3_600_000.0;
                if (now_ms() - s.last_checked) as f64 >= interval {
                    let st2 = st.clone();
                    tokio::spawn(async move {
                        run_ytdlp_update(&st2).await;
                    });
                }
            }
            tokio::time::sleep(Duration::from_secs(3600)).await;
        }
    });
}

// ═══════════════════════════════════════════════════════════════════════════
// Range serving
// ═══════════════════════════════════════════════════════════════════════════

re!(RANGE_RE, r"bytes=(\d*)-(\d*)");

/// `None` = no (parsable) Range header → serve whole body.
/// `Some(Err)` = unsatisfiable. `Some(Ok((start, end)))` = inclusive range.
fn parse_range(headers: &HeaderMap, size: u64) -> Option<Result<(u64, u64), ()>> {
    let h = headers.get(header::RANGE)?.to_str().ok()?;
    let c = RANGE_RE.captures(h)?;
    let num = |i: usize, default: u64| match c.get(i).map(|m| m.as_str()).filter(|s| !s.is_empty()) {
        Some(s) => s.parse::<u64>().ok(),
        None => Some(default),
    };
    Some(match (num(1, 0), num(2, size.saturating_sub(1))) {
        (Some(s), Some(e)) if s <= e && s < size => Ok((s, e.min(size - 1))),
        _ => Err(()),
    })
}

fn range_416(size: u64, content_type: &str) -> Response {
    Response::builder()
        .status(416)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, content_type)
        .header(header::CONTENT_RANGE, format!("bytes */{size}"))
        .body(Body::empty())
        .unwrap()
}

/// Serve an in-memory buffer with HTTP range support (repeat-mode cache).
fn serve_buffer_with_range(headers: &HeaderMap, buf: Bytes) -> Response {
    let size = buf.len() as u64;
    let ct = mime_from_buffer(&buf);
    match parse_range(headers, size) {
        Some(Err(())) => range_416(size, ct),
        Some(Ok((start, end))) => Response::builder()
            .status(206)
            .header(header::CONTENT_RANGE, format!("bytes {start}-{end}/{size}"))
            .header(header::ACCEPT_RANGES, "bytes")
            .header(header::CONTENT_LENGTH, end - start + 1)
            .header(header::CONTENT_TYPE, ct)
            .body(Body::from(buf.slice(start as usize..=end as usize)))
            .unwrap(),
        None => Response::builder()
            .status(200)
            .header(header::CONTENT_LENGTH, size)
            .header(header::CONTENT_TYPE, ct)
            .header(header::ACCEPT_RANGES, "bytes")
            .body(Body::from(buf))
            .unwrap(),
    }
}

/// Serve a file from disk with range support — near-zero RAM usage.
async fn serve_file_with_range(headers: &HeaderMap, path: &Path) -> Response {
    const CT: &str = "audio/mp4";
    let size = match tokio::fs::metadata(path).await {
        Ok(m) => m.len(),
        Err(e) => return e500(e),
    };
    let mut file = match tokio::fs::File::open(path).await {
        Ok(f) => f,
        Err(e) => return e500(e),
    };
    let (status, start, len, content_range) = match parse_range(headers, size) {
        Some(Err(())) => return range_416(size, CT),
        Some(Ok((s, e))) => (206, s, e - s + 1, Some(format!("bytes {s}-{e}/{size}"))),
        None => (200, 0, size, None),
    };
    if start > 0 && file.seek(std::io::SeekFrom::Start(start)).await.is_err() {
        return e500("seek failed");
    }
    let mut b = Response::builder()
        .status(status)
        .header(header::ACCEPT_RANGES, "bytes")
        .header(header::CONTENT_TYPE, CT)
        .header(header::CONTENT_LENGTH, len);
    if let Some(cr) = content_range {
        b = b.header(header::CONTENT_RANGE, cr);
    }
    b.body(Body::from_stream(ReaderStream::new(file.take(len)))).unwrap()
}

// ═══════════════════════════════════════════════════════════════════════════
// Handlers
// ═══════════════════════════════════════════════════════════════════════════

async fn api_search(State(st): St, method: Method, uri: Uri, Query(q): Query<HashMap<String, String>>) -> Response {
    let q = q.get("q").cloned().unwrap_or_default();
    if q.trim().is_empty() {
        log_debug("search:api", "empty query returned no results");
        return ok(json!({ "results": [] }));
    }
    if let Some(cached) = get_cached_search(&st, &q) {
        log_info("search:api", format!("cache hit q={q:?} results={}", cached.len()));
        return ok(json!({ "results": cached }));
    }
    log_info("search:api", format!("cache miss q={q:?}; searching via yt-dlp"));
    match search_with_ytdlp(&q).await {
        Ok(videos) => {
            // Drop live / removed videos: they can never be streamed.
            let mut unplayable = 0usize;
            let mut off_topic = 0usize;
            let mut results: Vec<Value> = Vec::new();
            for v in &videos {
                if is_unplayable_result(v) {
                    unplayable += 1;
                    continue;
                }
                let title = vstr(v, "title");
                if is_off_topic_title(title) {
                    off_topic += 1;
                    log_debug("search:api", format!("filtered off-topic title={title:?}"));
                    continue;
                }
                results.push(map_yt_video(v));
            }
            log_info(
                "search:api",
                format!("q={q:?} raw={} kept={} filtered_unplayable={unplayable} filtered_off_topic={off_topic}", videos.len(), results.len()),
            );
            save_search_cache(&st, &q, &results);
            ok(json!({ "results": results }))
        }
        Err(e) => {
            log_error("search:api", &e.to_string(), &format!("{} q={q:?}", rinfo(&method, &uri)));
            e500(e)
        }
    }
}

async fn api_radio(State(st): St, method: Method, uri: Uri, AxPath(video_id): AxPath<String>) -> Response {
    let cache_key = format!("__radio__:{video_id}");
    if let Some(cached) = get_cached_search(&st, &cache_key) {
        log_info("radio:api", format!("cache hit video_id={video_id} results={}", cached.len()));
        return ok(json!({ "results": cached }));
    }
    log_info("radio:api", format!("cache miss video_id={video_id}; fetching yt-dlp radio mix"));
    let not_self = |t: &Value| !vstr(t, "id").is_empty() && vstr(t, "id") != video_id;
    let is_song_candidate = |v: &Value| !is_unplayable_result(v) && !is_off_topic_title(vstr(v, "title"));

    let videos = match get_radio_with_ytdlp(&video_id, 20).await {
        Ok(v) => v,
        Err(e) => {
            log_error("radio:api yt-dlp mix", &e.to_string(), &format!("video_id={video_id}"));
            Vec::new()
        }
    };
    let raw = videos.len();
    let mut results: Vec<Value> =
        videos.iter().filter(|v| is_song_candidate(v)).map(map_yt_video).filter(|t| not_self(t)).collect();
    log_info("radio:api", format!("video_id={video_id} yt-dlp raw={raw} kept_after_filter={}", results.len()));

    // Fallback: if YouTube's mix is empty, search around the video itself.
    if results.len() < 5 {
        let nc = CancellationToken::new();
        match get_info_with_ytdlp(&video_id, &nc).await {
            Ok(info) => {
                let up = if truthy(&info, "uploader") { vstr(&info, "uploader") } else { vstr(&info, "channel") };
                let q = format!("{} {}", up, vstr(&info, "title")).trim().to_string();
                if !q.is_empty() && !is_off_topic_title(vstr(&info, "title")) {
                    log_info("radio:api", format!("video_id={video_id} fallback search q={q:?}"));
                    match search_with_ytdlp(&q).await {
                        Ok(extra) => {
                            let before = results.len();
                            results.extend(
                                extra.iter().filter(|v| is_song_candidate(v)).map(map_yt_video).filter(|t| not_self(t)),
                            );
                            log_info("radio:api", format!("video_id={video_id} fallback added={} total={}", results.len() - before, results.len()));
                        }
                        Err(e) => log_error("radio:api fallback search", &e.to_string(), &format!("video_id={video_id} q={q:?}")),
                    }
                }
            }
            Err(e) => log_warn("radio:api fallback info", format!("video_id={video_id} error={e}")),
        }
    }

    results.truncate(25);
    if !results.is_empty() {
        save_search_cache(&st, &cache_key, &results);
    } else {
        log_warn("radio:api", format!("no recommendations produced video_id={video_id}"));
    }
    log_info("radio:api", format!("response video_id={video_id} results={}", results.len()));
    let _ = (&method, &uri);
    ok(json!({ "results": results }))
}

async fn api_info(State(st): St, method: Method, uri: Uri, AxPath(video_id): AxPath<String>) -> Response {
    let row_res: Result<Option<Option<String>>, E> = st.db(|c| {
        c.query_row("SELECT info FROM track_cache WHERE videoId = ?1", [&video_id], |r| r.get::<_, Option<String>>(0))
            .optional()
    });
    let row: Option<String> = match row_res {
        Ok(r) => r.flatten(),
        Err(e) => {
            log_error("info:api cache read", &e.to_string(), &format!("video_id={video_id}"));
            None
        }
    };
    if let Some(v) = row.and_then(|i| serde_json::from_str::<Value>(&i).ok()) {
        if is_off_topic_title(vstr(&v, "name")) {
            log_warn("info:api", format!("cached track rejected as off-topic video_id={video_id} title={:?}", vstr(&v, "name")));
            return json_resp(410, json!({ "error": "Not a music video" }));
        }
        log_debug("info:api", format!("cache hit video_id={video_id}"));
        return ok(v);
    }
    log_info("info:api", format!("cache miss video_id={video_id}; fetching yt-dlp info"));
    let nc = CancellationToken::new();
    match get_info_with_ytdlp(&video_id, &nc).await {
        Ok(info) => {
            if is_off_topic_title(vstr(&info, "title")) {
                log_warn("info:api", format!("yt-dlp track rejected as off-topic video_id={video_id} title={:?}", vstr(&info, "title")));
                return json_resp(410, json!({ "error": "Not a music video" }));
            }
            let id = video_id_of(&info);
            let track = json!({
                "id": id,
                "name": info.get("title").cloned().unwrap_or(Value::Null),
                "artist": if truthy(&info, "uploader") { vstr(&info, "uploader") } else { "Unknown Artist" },
                "previewUrl": format!("/api/stream/{id}"),
                "duration": if truthy(&info, "duration") { info["duration"].clone() } else { json!(0) },
                "imageUrl": format!("/api/cover/{id}"),
                "type": "track",
            });
            let _ = st.db(|c| {
                c.execute(
                    "INSERT INTO track_cache (videoId, info) VALUES (?1, ?2) ON CONFLICT(videoId) DO UPDATE SET info = excluded.info",
                    params![video_id, track.to_string()],
                )
            });
            log_info("info:api", format!("resolved video_id={video_id} title={:?}", vstr(&track, "name")));
            ok(track)
        }
        Err(e) => {
            log_error("info:api", &e.to_string(), &format!("{} video_id={video_id}", rinfo(&method, &uri)));
            e500(e)
        }
    }
}

async fn api_stream(State(st): St, AxPath(video_id): AxPath<String>, headers: HeaderMap) -> Response {
    let range = headers.get(header::RANGE).and_then(|v| v.to_str().ok()).unwrap_or("-");
    if lock(&st.missing).contains(&video_id) {
        log_info("stream:api", format!("rejected known-missing video_id={video_id} range={range}"));
        return json_resp(410, json!({ "error": "Video is not streamable" }));
    }

    // 1. RAM cache hit (repeat-enabled track). 2. Different track → clear it.
    let hit = {
        let mut ct = lock(&st.cached_track);
        let same = ct.as_ref().map(|(id, _)| *id == video_id);
        match same {
            Some(true) => ct.as_ref().map(|(_, b)| b.clone()),
            Some(false) => {
                *ct = None;
                None
            }
            None => None,
        }
    };
    if let Some(buf) = hit {
        log_debug("stream:api", format!("RAM cache hit video_id={video_id} bytes={} range={range}", buf.len()));
        return serve_buffer_with_range(&headers, buf);
    }

    // 3. Otherwise download to a temp file on disk and stream from there.
    log_info("stream:api", format!("serving video_id={video_id} range={range}"));
    match download_to_temp_file_with_retry(&st, &video_id, 3).await {
        Ok(path) => {
            lock(&st.missing).remove(&video_id);
            log_debug("stream:api", format!("serving from disk video_id={video_id} path={}", path.display()));
            serve_file_with_range(&headers, &path).await
        }
        Err(e) => {
            let message = e.to_string();
            let kind = classify_ytdlp_error(&message);
            log_error(
                &format!("stream:api ({kind})"),
                &message,
                &format!("video_id={video_id} range={range}"),
            );
            if kind == "missing" {
                lock(&st.missing).insert(video_id);
                json_resp(404, json!({ "error": "Video no longer exists", "status": "missing" }))
            } else {
                json_resp(503, json!({ "error": "Stream temporarily unavailable", "status": "temporary" }))
            }
        }
    }
}

fn with_status(mut payload: Value, status: &str, detail: Option<String>) -> Response {
    if let Some(m) = payload.as_object_mut() {
        m.insert("status".into(), json!(status));
        if let Some(d) = detail {
            m.insert("detail".into(), json!(d));
        }
    }
    ok(payload)
}

/// Lets the client retry instead of skipping: only "missing" means the video is gone.
async fn api_stream_status(State(st): St, AxPath(video_id): AxPath<String>) -> Response {
    let status = ytdlp_status_payload(&st).await;

    if lock(&st.missing).contains(&video_id) {
        return with_status(status, "missing", None);
    }
    if lock(&st.cached_track).as_ref().map_or(false, |(id, _)| *id == video_id) {
        return with_status(status, "ok", None);
    }
    if file_size(&cfg().stream_dir.join(format!("{video_id}.m4a"))).await > 0 {
        return with_status(status, "ok", None);
    }

    // Metadata-only probe: fast enough to run after a playback error.
    let (code, stdout, stderr) = run_ytdlp(
        vec![
            s("-J"), s("--skip-download"), s("--no-playlist"), s("--no-check-certificate"), s("--no-warnings"),
            watch_url(&video_id),
        ],
        45_000,
    )
    .await;
    if code == 0 && stdout.trim().starts_with('{') {
        log_info("stream-status:api", format!("ok video_id={video_id}"));
        return with_status(status, "ok", None);
    }
    let output = format!("{stdout}\n{stderr}");
    let kind = classify_ytdlp_error(&output);
    log_warn(
        "stream-status:api",
        format!("probe failed video_id={video_id} exit={code} kind={kind} output={:?}", tail(&output, 400)),
    );
    with_status(status, kind, Some(tail(&output, 400)))
}

async fn api_ytdlp_status(State(st): St) -> Response {
    ok(ytdlp_status_payload(&st).await)
}

async fn api_cache_release(State(st): St, method: Method, uri: Uri, body: Bytes) -> Response {
    let b = parse_body(&body);
    let ids: Vec<String> = b
        .get("ids")
        .and_then(|v| v.as_array())
        .map(|a| a.iter().filter_map(|x| x.as_str()).filter(|s| !s.is_empty()).map(String::from).collect())
        .unwrap_or_default();
    if ids.is_empty() {
        log_debug("cache:release", "no ids supplied");
        return ok(json!({ "success": true, "released": 0 }));
    }
    let compact = truthy(&b, "compact");
    log_info("cache:release", format!("ids={} compact={compact}", ids.len()));
    let r = st.db(|c| {
        let ph = vec!["?"; ids.len()].join(",");
        c.execute(
            &format!("UPDATE track_cache SET audio = NULL WHERE videoId IN ({ph})"),
            rusqlite::params_from_iter(ids.iter()),
        )?;
        if compact {
            c.execute_batch("VACUUM")?;
        }
        Ok(())
    });
    match r {
        Ok(()) => ok(json!({ "success": true, "released": ids.len() })),
        Err(e) => {
            log_error("cache:release", &e.to_string(), &format!("{} ids={}", rinfo(&method, &uri), ids.len()));
            e500(e)
        }
    }
}

/// Toggle single-track RAM caching for repeat mode. Body: `{ "enable": bool }`.
async fn api_cache_toggle(State(st): St, AxPath(video_id): AxPath<String>, body: Bytes) -> Response {
    match parse_body(&body).get("enable").and_then(|v| v.as_bool()) {
        Some(false) => {
            *lock(&st.cached_track) = None;
            log_info("cache:toggle", format!("RAM cache disabled/cleared video_id={video_id}"));
            ok(json!({ "success": true, "cached": false, "videoId": video_id }))
        }
        Some(true) => match download_with_ytdlp(&video_id).await {
            Ok(buf) => {
                let size = buf.len();
                *lock(&st.cached_track) = Some((video_id.clone(), Bytes::from(buf)));
                lock(&st.missing).remove(&video_id);
                log_info("cache:toggle", format!("RAM cache enabled video_id={video_id} bytes={size}"));
                ok(json!({ "success": true, "cached": true, "videoId": video_id, "size": size }))
            }
            Err(e) => {
                let message = e.to_string();
                let kind = classify_ytdlp_error(&message);
                log_error(
                    &format!("cache:toggle: download for RAM cache ({kind})"),
                    &message,
                    &format!("video_id={video_id}"),
                );
                if kind == "missing" {
                    lock(&st.missing).insert(video_id.clone());
                }
                json_resp(500, json!({ "error": message, "status": kind }))
            }
        },
        None => {
            log_warn("cache:toggle", "invalid body: missing boolean enable");
            json_resp(400, json!({ "error": "Body must include { enable: true|false }" }))
        }
    }
}

fn mb(bytes: u64) -> f64 {
    ((bytes as f64 / 1024.0 / 1024.0) * 100.0).round() / 100.0
}

/// Current on-disk size and file count of the stream cache.
fn stream_cache_usage() -> (u64, usize) {
    let mut total = 0u64;
    let mut count = 0usize;
    if let Ok(rd) = std::fs::read_dir(&cfg().stream_dir) {
        for entry in rd.flatten() {
            if let Ok(meta) = entry.metadata() {
                if meta.is_file() {
                    total += meta.len();
                    count += 1;
                }
            }
        }
    }
    (total, count)
}

async fn api_cache_settings_get(_st: St) -> Response {
    let (used, count) = stream_cache_usage();
    ok(json!({
        "maxSizeMB": cache_budget_bytes() / (1024 * 1024),
        "minSizeMB": STREAM_CACHE_MIN_MB,
        "maxLimitMB": STREAM_CACHE_MAX_MB_LIMIT,
        "usedMB": mb(used),
        "fileCount": count,
    }))
}

async fn api_cache_settings_post(State(st): St, body: Bytes) -> Response {
    let Some(requested) = parse_body(&body).get("maxSizeMB").and_then(Value::as_u64) else {
        log_warn("cache:settings", "invalid body: missing numeric maxSizeMB");
        return json_resp(400, json!({ "error": "Body must include { maxSizeMB: number }" }));
    };
    let max_mb = requested.clamp(STREAM_CACHE_MIN_MB, STREAM_CACHE_MAX_MB_LIMIT);

    if let Err(e) = st.db(|c| {
        c.execute(
            "INSERT OR REPLACE INTO settings (key, value) VALUES (?1, ?2)",
            [STREAM_CACHE_SETTING_KEY, &max_mb.to_string()],
        )
    }) {
        log_error("cache:settings: save budget", &e.to_string(), &format!("requested_mb={requested} clamped_mb={max_mb}"));
        return json_resp(500, json!({ "error": e.to_string() }));
    }

    STREAM_CACHE_BUDGET.store(max_mb * 1024 * 1024, Ordering::Relaxed);
    log_info("cache:settings", format!("budget updated requested_mb={requested} max_mb={max_mb}"));
    prune_stream_cache(None).await;

    let (used, count) = stream_cache_usage();
    ok(json!({
        "maxSizeMB": max_mb,
        "minSizeMB": STREAM_CACHE_MIN_MB,
        "maxLimitMB": STREAM_CACHE_MAX_MB_LIMIT,
        "usedMB": mb(used),
        "fileCount": count,
    }))
}

/// Detailed memory + server-state dump for diagnosing RAM usage.
async fn api_debug_memory(State(st): St) -> Response {
    let mem = memory_stats::memory_stats();

    let mut temp_files: Vec<(String, f64, String)> = Vec::new();
    let mut temp_total = 0.0;
    if let Ok(rd) = std::fs::read_dir(&cfg().stream_dir) {
        for e in rd.flatten() {
            if let Ok(m) = e.metadata() {
                let size = m.len() as f64 / 1024.0 / 1024.0;
                temp_total += size;
                temp_files.push((
                    e.file_name().to_string_lossy().into_owned(),
                    (size * 100.0).round() / 100.0,
                    e.path().to_string_lossy().into_owned(),
                ));
            }
        }
        temp_files.sort_by(|a, b| b.1.partial_cmp(&a.1).unwrap_or(std::cmp::Ordering::Equal));
    }

    let cached_mb = lock(&st.cached_track).as_ref().map_or(0.0, |(_, b)| mb(b.len() as u64));
    let cached_id = lock(&st.cached_track).as_ref().map(|(id, _)| id.clone());

    let database = st
        .db(|c| {
            let count = |t: &str| c.query_row(&format!("SELECT COUNT(*) FROM {t}"), [], |r| r.get::<_, i64>(0));
            let mut db = Map::new();

            let (audio_rows, audio_len): (i64, Option<i64>) = c.query_row(
                "SELECT COUNT(*), SUM(LENGTH(audio)) FROM track_cache WHERE audio IS NOT NULL AND audio != ''",
                [],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            let mut tc = json!({ "rowCount": count("track_cache")? });
            if audio_rows > 0 {
                tc["rowsWithAudio"] = json!(audio_rows);
                tc["audioApproxMB"] = json!(mb((audio_len.unwrap_or(0) as f64 * 0.75) as u64));
            }
            db.insert("track_cache".into(), tc);

            let res_len: Option<i64> = c.query_row("SELECT SUM(LENGTH(results)) FROM search_cache", [], |r| r.get(0))?;
            let mut sc = json!({ "rowCount": count("search_cache")? });
            if let Some(l) = res_len.filter(|l| *l > 0) {
                sc["resultsApproxMB"] = json!(mb(l as u64));
            }
            db.insert("search_cache".into(), sc);
            Ok(Value::Object(db))
        })
        .map(|mut v| {
            let size = std::fs::metadata(cfg().app_data.join("server_cache.db")).map(|m| mb(m.len())).unwrap_or(0.0);
            v["dbFileSizeMB"] = json!(size);
            v
        })
        .unwrap_or_else(|e| {
            log_error("debug:memory DB stats", &e.to_string(), "");
            json!({ "error": e.to_string() })
        });

    let missing: Vec<String> = lock(&st.missing).iter().cloned().collect();
    ok(json!({
        "timestamp": iso_now(),
        "runtime": "rust",
        "processMemory": {
            "rssMB": mem.map(|m| mb(m.physical_mem as u64)),
            "virtualMB": mem.map(|m| mb(m.virtual_mem as u64)),
        },
        "database": database,
        "stream": {
            "cachedTrackVideoId": cached_id,
            "cachedTrackSizeMB": cached_mb,
            "missingVideosCount": missing.len(),
            "missingVideosList": missing,
            "tempDirTotalMB": (temp_total * 100.0).round() / 100.0,
            "tempFileCount": temp_files.len(),
            "largestTempFiles": temp_files.iter().take(10)
                .map(|(n, s, p)| json!({ "name": n, "sizeMB": s, "path": p })).collect::<Vec<_>>(),
        },
        "features": {
            "streamCacheMode": "single-track-RAM + disk-streaming",
            "repeatOneCaching": "enabled via POST /api/cache/toggle/:videoId",
            "autoClearOnTrackChange": true,
            "diskStreaming": true,
            "ytdlpDownloadToDisk": true,
        },
    }))
}

async fn api_cover(State(st): St, AxPath(video_id): AxPath<String>) -> Response {
    let cover_res: Result<Option<Option<String>>, E> = st.db(|c| {
        c.query_row("SELECT cover FROM track_cache WHERE videoId = ?1", [&video_id], |r| r.get::<_, Option<String>>(0))
            .optional()
    });
    let cover: Option<String> = match cover_res {
        Ok(r) => r.flatten().filter(|c| !c.is_empty()),
        Err(e) => {
            log_error("cover:api cache read", &e.to_string(), &format!("video_id={video_id}"));
            None
        }
    };
    if let Some(bytes) = cover.and_then(|c| B64.decode(c).ok()) {
        log_debug("cover:api", format!("cache hit video_id={video_id} bytes={}", bytes.len()));
        return Response::builder().header(header::CONTENT_TYPE, "image/jpeg").body(Body::from(bytes)).unwrap();
    }
    log_debug("cover:api", format!("cache miss video_id={video_id}; redirecting to YouTube thumbnail"));
    Response::builder()
        .status(StatusCode::FOUND)
        .header(header::LOCATION, format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"))
        .body(Body::empty())
        .unwrap()
}

async fn api_download(State(st): St, AxPath(video_id): AxPath<String>, body: Bytes) -> Response {
    let b = parse_body(&body);
    let (track_name, artist_name) = (vstr(&b, "track"), vstr(&b, "artist"));

    let info: Option<String> = match b.get("trackData") {
        Some(Value::Object(m)) => {
            let mut m = m.clone();
            m.insert("imageUrl".into(), json!(format!("/api/cover/{video_id}")));
            Some(Value::Object(m).to_string())
        }
        _ => None,
    };

    let cover = async {
        let r = st
            .http
            .get(format!("https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"))
            .send()
            .await
            .ok()?
            .error_for_status()
            .ok()?;
        r.bytes().await.ok().map(|b| B64.encode(b))
    }
    .await;

    // Download audio only to verify it exists; audio is never stored in the DB.
    if download_with_ytdlp(&video_id).await.is_err() {
        return json_resp(500, json!({ "error": "Failed audio" }));
    }

    let mut lyrics: Option<String> = None;
    if !track_name.is_empty() && !artist_name.is_empty() {
        let nc = CancellationToken::new();
        if let Ok(l) = get_lyrics(&st, track_name, artist_name, Some(&video_id), 0.0, &nc).await {
            lyrics = Some(l.to_string());
        }
    }

    let r = st.db(|c| {
        c.execute(
            "INSERT INTO track_cache (videoId, info, audio, cover, lyrics) VALUES (?1, ?2, NULL, ?3, ?4)
             ON CONFLICT(videoId) DO UPDATE SET info=excluded.info, audio=NULL, cover=excluded.cover, lyrics=excluded.lyrics",
            params![video_id, info, cover, lyrics],
        )
    });
    match r {
        Ok(_) => ok(json!({ "success": true })),
        Err(e) => e500(e),
    }
}

/// A cached lyrics row may be served only when it is a trusted, timed match
/// whose duration still fits the track, or a fresh negative lookup. Rows from
/// `ytdlp` (YouTube auto-captions) and plain-only rows are treated as stale.
fn lyrics_cache_usable(cached: &Value, duration_ok: bool, age_ms: i64) -> bool {
    let has_synced = truthy(cached, "syncedLyrics");
    let trusted_source = vstr(cached, "source") != "ytdlp";
    let negative = cached.get("negative") == Some(&Value::Bool(true));
    (has_synced && duration_ok && trusted_source) || (negative && age_ms < LYRICS_NEGATIVE_TTL_MS)
}

async fn api_lyrics(State(st): St, Query(q): Query<HashMap<String, String>>) -> Response {
    // Dropping the handler future (client disconnect) cancels all upstream work.
    let cancel = CancellationToken::new();
    let _guard = cancel.clone().drop_guard();

    let id = q.get("id").filter(|s| !s.is_empty()).cloned();
    let track = q.get("track").cloned().unwrap_or_default();
    let artist = q.get("artist").cloned().unwrap_or_default();
    let track_duration = q
        .get("duration")
        .and_then(|s| s.parse::<f64>().ok())
        .filter(|d| d.is_finite() && *d > 0.0)
        .unwrap_or(0.0);
    log_info(
        "lyrics:api",
        format!("GET /api/lyrics track={track:?} artist={artist:?} video_id={id:?} track_duration={track_duration}"),
    );

    // 1. Cache: positive hits never expire; negative hits expire after TTL.
    if let Some(id) = &id {
        let row_res: Result<Option<Option<String>>, E> = st.db(|c| {
            c.query_row("SELECT lyrics FROM track_cache WHERE videoId = ?1", [id], |r| r.get::<_, Option<String>>(0))
                .optional()
        });
        let row: Option<String> = match row_res {
            Ok(r) => r.flatten().filter(|s| !s.is_empty()),
            Err(e) => {
                log_error("lyrics: cache read failed", &e.to_string(), &format!("video_id={id}"));
                None
            }
        };
        match row.and_then(|r| match serde_json::from_str::<Value>(&r) {
            Ok(v) => Some(v),
            Err(e) => {
                log_error(
                    "lyrics: cache JSON parse failed",
                    &e.to_string(),
                    &format!("video_id={id} bytes={}", r.len()),
                );
                None
            }
        }) {
            Some(cached) => {
                let has_synced = truthy(&cached, "syncedLyrics");
                let has_plain = truthy(&cached, "plainLyrics");
                let negative = cached.get("negative") == Some(&Value::Bool(true));
                // No stamp = legacy row: treat as expired so it can self-heal.
                let age = cached
                    .get("cachedAt")
                    .and_then(|v| v.as_i64())
                    .map_or(i64::MAX, |t| now_ms() - t);
                // Timed lyrics are final only when the cached duration also fits
                // the track. Plain-only rows are failures and stale, so they are
                // looked up again; negatives expire after the TTL.
                let cached_duration = value_duration(&cached);
                let duration_ok = duration_compatible(cached_duration, track_duration);
                if !duration_ok {
                    log_info(
                        "lyrics:api",
                        format!(
                            "cached lyrics duration mismatch video_id={id} cached_duration={cached_duration} track_duration={track_duration}"
                        ),
                    );
                }
                if lyrics_cache_usable(&cached, duration_ok, age) {
                    log_info(
                        "lyrics:api",
                        format!(
                            "cache hit video_id={id} synced={has_synced} plain={has_plain} negative={negative} age_ms={age} source={:?}",
                            vstr(&cached, "source")
                        ),
                    );
                    return ok(cached);
                }
                log_info(
                    "lyrics:api",
                    format!(
                        "stale/unusable cache row video_id={id} synced={has_synced} plain={has_plain} negative={negative} age_ms={age}; re-resolving"
                    ),
                );
            }
            None => log_debug("lyrics:api", format!("cache miss video_id={id}")),
        }
    }

    let key = id.clone().unwrap_or_else(|| format!("{track}|{artist}")).to_lowercase();
    match lookup_lyrics_coalesced(&st, key, &cancel, track.clone(), artist.clone(), id.clone(), track_duration).await {
        Ok(best) => {
            let found = truthy(&best, "syncedLyrics") || truthy(&best, "plainLyrics");
            let payload = if found {
                let mut b = best;
                b["cachedAt"] = json!(now_ms());
                b
            } else {
                json!({ "plainLyrics": null, "syncedLyrics": null, "source": null, "negative": true, "cachedAt": now_ms() })
            };
            if let Some(id) = &id {
                if let Err(e) = st.db(|c| {
                    c.execute(
                        "INSERT INTO track_cache (videoId, lyrics) VALUES (?1, ?2) ON CONFLICT(videoId) DO UPDATE SET lyrics=excluded.lyrics",
                        params![id, payload.to_string()],
                    )
                }) {
                    log_error("lyrics: cache write failed", &e.to_string(), &format!("video_id={id}"));
                }
            }
            log_info(
                "lyrics:api",
                format!(
                    "response video_id={:?} found={found} synced={} plain={} negative={} source={:?}",
                    id,
                    truthy(&payload, "syncedLyrics"),
                    truthy(&payload, "plainLyrics"),
                    payload.get("negative") == Some(&Value::Bool(true)),
                    vstr(&payload, "source")
                ),
            );
            ok(payload)
        }
        Err(E::Aborted) => {
            log_info("lyrics:api", format!("request aborted video_id={id:?} track={track:?} artist={artist:?}"));
            Response::new(Body::empty())
        }
        Err(e) => {
            log_error(
                "lyrics:api lookup failed",
                &e.to_string(),
                &format!("video_id={id:?} track={track:?} artist={artist:?}"),
            );
            ok(json!({ "plainLyrics": null, "syncedLyrics": null }))
        }
    }
}

async fn gone() -> Response {
    json_resp(410, json!({ "error": "Moved to Frontend" }))
}

async fn api_log_error(body: Bytes) -> Response {
    let b = parse_body(&body);
    let ctx = match b.get("context") {
        Some(Value::String(s)) => s.clone(),
        Some(v) if !v.is_null() => v.to_string(),
        _ => "undefined".into(),
    };
    let e = match b.get("error") {
        Some(Value::String(s)) => s.clone(),
        Some(v) if !v.is_null() => v.to_string(),
        _ => "undefined".into(),
    };
    log_error(&format!("CLIENT:{ctx}"), &e, "");
    ok(json!({ "success": true }))
}

async fn api_ytdlp_settings_get(State(st): St) -> Response {
    ok(serde_json::to_value(get_update_settings(&st)).unwrap_or_default())
}

async fn api_ytdlp_settings_post(State(st): St, body: Bytes) -> Response {
    let b = parse_body(&body);
    let mut next = get_update_settings(&st);
    if let Some(e) = b.get("enabled").and_then(|v| v.as_bool()) {
        next.enabled = e;
    }
    if let Some(f) = b.get("frequencyHours").and_then(|v| v.as_f64()).filter(|f| *f > 0.0) {
        next.frequency_hours = f;
    }
    save_update_settings(&st, &next);
    ok(serde_json::to_value(next).unwrap_or_default())
}

async fn api_ytdlp_update(State(st): St) -> Response {
    let r = run_ytdlp_update(&st).await;
    *lock(&st.ytdlp_version) = None;
    // Merge live version info into the shape the settings UI expects.
    let mut out = json!({
        "success": r.success,
        "output": r.output,
        "settings": r.settings,
    });
    if let (Some(o), Value::Object(status)) = (out.as_object_mut(), ytdlp_status_payload(&st).await) {
        o.extend(status);
    }
    ok(out)
}

async fn api_reset(State(st): St) -> Response {
    let r = st.db(|c| {
        c.execute_batch("DELETE FROM track_cache; DELETE FROM search_cache; DELETE FROM settings;")
    });
    match r {
        Ok(()) => ok(json!({ "success": true })),
        Err(e) => e500(e),
    }
}

async fn root() -> &'static str {
    "Spoti API is running."
}

async fn cors(req: Request, next: Next) -> Response {
    let mut res = if req.method() == Method::OPTIONS {
        Response::builder().status(200).body(Body::from("OK")).unwrap()
    } else {
        next.run(req).await
    };
    let h = res.headers_mut();
    h.insert("access-control-allow-origin", HeaderValue::from_static("*"));
    h.insert("access-control-allow-methods", HeaderValue::from_static("GET, POST, OPTIONS, PUT, PATCH, DELETE"));
    h.insert("access-control-allow-headers", HeaderValue::from_static("X-Requested-With,content-type,range"));
    h.insert("access-control-allow-credentials", HeaderValue::from_static("true"));
    res
}

// ═══════════════════════════════════════════════════════════════════════════
// Startup
// ═══════════════════════════════════════════════════════════════════════════

fn resolve_ytdlp(exe_dir: &Path, cwd: &Path, app_data: &Path) -> PathBuf {
    let override_path = std::env::var("VL_YTDLP_PATH").ok().filter(|p| !p.is_empty()).map(PathBuf::from);

    if cfg!(windows) {
        let candidates = [
            override_path,
            Some(exe_dir.join("yt-dlp.exe")),
            Some(exe_dir.join("resources").join("yt-dlp.exe")),
            Some(app_data.join("yt-dlp.exe")),
            Some(cwd.join("yt-dlp.exe")),
            // Development: <workspace>/target/<profile>/exe → workspace root.
            Some(exe_dir.join("..").join("..").join("yt-dlp.exe")),
            Some(exe_dir.join("yt-dlp-x86_64-pc-windows-msvc.exe")),
        ];
        candidates
            .into_iter()
            .flatten()
            .find(|p| p.exists())
            .unwrap_or_else(|| app_data.join("yt-dlp.exe"))
    } else {
        let candidates = [
            override_path,
            Some(exe_dir.join("yt-dlp")),
            Some(app_data.join("yt-dlp")),
            Some(cwd.join("yt-dlp")),
        ];
        candidates
            .into_iter()
            .flatten()
            .find(|p| p.exists())
            .unwrap_or_else(|| PathBuf::from("yt-dlp"))
    }
}

fn init_config() {
    let exe_dir = std::env::current_exe()
        .ok()
        .and_then(|p| p.parent().map(Path::to_path_buf))
        .unwrap_or_else(|| PathBuf::from("."));
    let cwd = std::env::current_dir().unwrap_or_else(|_| PathBuf::from("."));

    // NODE_ENV defaulted to "production" in the original, so do the same.
    let is_prod = std::env::var("NODE_ENV").map(|v| v == "production").unwrap_or(true)
        || std::env::args().any(|a| a == "--sidecar");

    let app_data = match std::env::var("APPDATA") {
        Ok(a) if !a.is_empty() => PathBuf::from(a).join("com.spoti.app"),
        _ => exe_dir.join("data"),
    };
    let _ = std::fs::create_dir_all(&app_data);

    let ytdlp = resolve_ytdlp(&exe_dir, &cwd, &app_data);

    let stream_dir = std::env::temp_dir().join("spoti-stream");
    let _ = std::fs::create_dir_all(&stream_dir);

    let _ = CFG.set(Config { app_data, ytdlp, stream_dir, is_prod });
}

/// Start the HTTP server. Runs until the process exits: called either from the
/// standalone `server` binary or in-process from the Tauri application.
pub async fn serve() {
    // Crash log (mirrors the uncaughtException handler).
    std::panic::set_hook(Box::new(|info| {
        let msg = format!("[CRASH] {info}\n");
        eprintln!("{msg}");
        let dir = PathBuf::from(std::env::var("APPDATA").unwrap_or_else(|_| ".".into())).join("com.spoti.app");
        append_file(&dir.join("crash.log"), &msg);
    }));

    let _ = dotenvy::dotenv();
    init_config();
    println!(
        "[SERVER] Running in {} mode. Data path: {}",
        if cfg().is_prod { "PROD" } else { "DEV" },
        cfg().app_data.display()
    );
    println!("[SERVER] Using yt-dlp at: {}", cfg().ytdlp.display());

    let db = open_db().expect("failed to open SQLite database");
    // Drop cached entries produced by an older track mapping.
    let _ = db.execute("DELETE FROM search_cache WHERE query NOT LIKE ?1", [format!("{CACHE_VERSION}:%")]);
    // Apply the persisted stream-cache budget, then trim before serving.
    STREAM_CACHE_BUDGET.store(cache_max_mb_from_db(&db) * 1024 * 1024, Ordering::Relaxed);
    tokio::spawn(prune_stream_cache(None));

    let st = Arc::new(AppState {
        db: Mutex::new(db),
        http: reqwest::Client::builder().user_agent("spoti/1.0").build().expect("http client"),
        missing: Mutex::new(HashSet::new()),
        cached_track: Mutex::new(None),
        dl_locks: Mutex::new(HashMap::new()),
        lyrics_sem: Semaphore::new(LYRICS_CONCURRENCY),
        lyrics_inflight: Mutex::new(HashMap::new()),
        ytdlp_version: Mutex::new(None),
        ytdlp_update_inflight: AtomicBool::new(false),
    });

    let app = Router::new()
        .route("/", get(root))
        .route("/api/search", get(api_search))
        .route("/api/radio/:video_id", get(api_radio))
        .route("/api/info/:video_id", get(api_info))
        .route("/api/stream/:video_id", get(api_stream))
        .route("/api/stream-status/:video_id", get(api_stream_status))
        .route("/api/ytdlp/status", get(api_ytdlp_status))
        .route("/api/cache/release", post(api_cache_release))
        .route("/api/cache/toggle/:video_id", post(api_cache_toggle))
        .route("/api/cache/settings", get(api_cache_settings_get).post(api_cache_settings_post))
        .route("/api/debug/memory", get(api_debug_memory))
        .route("/api/cover/:video_id", get(api_cover))
        .route("/api/download/:video_id", post(api_download))
        .route("/api/lyrics", get(api_lyrics))
        .route("/api/db", get(gone))
        .route("/api/db/like", post(gone))
        .route("/api/db/history", post(gone))
        .route("/api/db/settings", get(gone))
        .route("/api/log-error", post(api_log_error))
        .route("/api/ytdlp/settings", get(api_ytdlp_settings_get).post(api_ytdlp_settings_post))
        .route("/api/ytdlp/update", post(api_ytdlp_update))
        .route("/api/reset", post(api_reset))
        .layer(DefaultBodyLimit::max(50 * 1024 * 1024))
        .layer(middleware::from_fn(cors))
        .with_state(st.clone());

    // Production mode: API-only. Bind 127.0.0.1 for WebView2 compatibility.
    println!("[SERVER] Production mode: API-only server.");
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", PORT)).await.expect("failed to bind port");
    println!("Server running on http://127.0.0.1:{PORT}");

    // Clear any base64 audio left in track_cache and compact the DB.
    {
        let r = st.db(|c| {
            c.execute("UPDATE track_cache SET audio = NULL WHERE audio IS NOT NULL AND audio != ''", [])?;
            c.execute_batch("VACUUM")
        });
        match r {
            Ok(()) => println!("[SERVER] Cleared all cached audio from track_cache and VACUUMed database."),
            Err(e) => eprintln!("[SERVER] Failed to clear cached audio or VACUUM: {e}"),
        }
    }
    start_ytdlp_auto_updater(st.clone());

    axum::serve(listener, app).await.expect("server error");
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::sync::atomic::{AtomicU32, Ordering as AtomicOrdering};

    static NEXT_TEMP_ID: AtomicU32 = AtomicU32::new(0);

    fn temp_dir(label: &str) -> PathBuf {
        let id = NEXT_TEMP_ID.fetch_add(1, AtomicOrdering::SeqCst);
        let dir = std::env::temp_dir().join(format!("spoti-test-{label}-{}-{id}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).expect("create temp dir");
        dir
    }

    fn settings_db(value: Option<&str>) -> Connection {
        let c = Connection::open_in_memory().expect("open in-memory db");
        c.execute("CREATE TABLE settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)", [])
            .expect("create settings table");
        if let Some(v) = value {
            c.execute(
                "INSERT INTO settings (key, value) VALUES (?1, ?2)",
                params![STREAM_CACHE_SETTING_KEY, v],
            )
            .expect("insert setting");
        }
        c
    }

    #[test]
    fn off_topic_titles_are_blocked() {
        for title in [
            "Movie Trailer",
            "Game Trailer Reaction",
            "Movie Promo",
            "Movie Review: Dune",
            "Behind the Scenes",
            "Full Movie",
            "How to fix a leaking tap",
            "Easy Recipe",
            "Cooking Videos",
            "My Morning Vlog",
            "Podcast episode 12",
            "Unboxing the new phone",
            "First look at the new season",
            "Reaction video",
            "ASMR for sleep",
            "Cooking Tips",
        ] {
            assert!(is_off_topic_title(title), "expected off-topic: {title}");
        }
    }

    #[test]
    fn song_titles_are_not_off_topic() {
        for title in [
            "Perfect",
            "A Thousand Years",
            "Breathe",
            "Love Story",
            "Blank Space",
            "Shape of You",
            "Someone Like You",
            "See You Again",
            "Cruel Summer",
            "Golden Hour",
            "Die With A Smile",
        ] {
            assert!(!is_off_topic_title(title), "false positive: {title}");
        }
    }

    #[test]
    fn cache_key_is_lowercased_and_versioned() {
        assert_eq!(
            cache_key("Taylor Swift - Blank Space"),
            format!("{CACHE_VERSION}:taylor swift - blank space")
        );
        assert_eq!(cache_key("PERFECT"), cache_key("perfect"));
    }

    #[test]
    fn truthy_and_vstr_follow_js_style_rules() {
        let v = json!({
            "s": "x", "e": "", "b": true, "bf": false,
            "n": 1, "z": 0, "null": null, "arr": [], "missing": null
        });
        assert_eq!(vstr(&v, "s"), "x");
        assert_eq!(vstr(&v, "e"), "");
        assert_eq!(vstr(&v, "n"), "");
        assert_eq!(vstr(&v, "absent"), "");
        assert!(truthy(&v, "s"));
        assert!(!truthy(&v, "e"));
        assert!(truthy(&v, "b"));
        assert!(!truthy(&v, "bf"));
        assert!(truthy(&v, "n"));
        assert!(!truthy(&v, "z"));
        assert!(!truthy(&v, "null"));
        assert!(!truthy(&v, "absent"));
        assert!(truthy(&v, "arr"));
    }

    #[test]
    fn stream_cache_limit_defaults_and_clamps() {
        assert_eq!(cache_max_mb_from_db(&settings_db(None)), DEFAULT_STREAM_CACHE_MAX_MB);
        assert_eq!(cache_max_mb_from_db(&settings_db(Some("512"))), 512);
        assert_eq!(cache_max_mb_from_db(&settings_db(Some(" 512 "))), 512);
        assert_eq!(cache_max_mb_from_db(&settings_db(Some("1"))), STREAM_CACHE_MIN_MB);
        assert_eq!(cache_max_mb_from_db(&settings_db(Some("0"))), STREAM_CACHE_MIN_MB);
        assert_eq!(
            cache_max_mb_from_db(&settings_db(Some("99999"))),
            STREAM_CACHE_MAX_MB_LIMIT
        );
        assert_eq!(
            cache_max_mb_from_db(&settings_db(Some("10240"))),
            STREAM_CACHE_MAX_MB_LIMIT
        );
        assert_eq!(
            cache_max_mb_from_db(&settings_db(Some("abc"))),
            DEFAULT_STREAM_CACHE_MAX_MB
        );
        assert_eq!(
            cache_max_mb_from_db(&settings_db(Some("-5"))),
            DEFAULT_STREAM_CACHE_MAX_MB
        );
        assert_eq!(
            cache_max_mb_from_db(&settings_db(Some(""))),
            DEFAULT_STREAM_CACHE_MAX_MB
        );
    }

    #[test]
    fn append_file_rotates_log_at_limit_and_keeps_one_backup() {
        let dir = temp_dir("log-rotate");
        let log = dir.join("server.log");
        let backup = dir.join("server.log.1");
        let chunk = "a".repeat((LOG_MAX_BYTES / 2) as usize);

        append_file(&log, &chunk);
        append_file(&log, &chunk); // exactly at the limit: no rotation yet
        assert!(!backup.exists());
        assert_eq!(std::fs::metadata(&log).unwrap().len(), LOG_MAX_BYTES);

        let extra = "b".repeat(1024);
        append_file(&log, &extra); // over the limit: rotate
        assert!(backup.exists());
        assert_eq!(std::fs::metadata(&backup).unwrap().len(), LOG_MAX_BYTES);
        assert_eq!(std::fs::read_to_string(&log).unwrap(), extra);

        // A later rotation replaces the single backup rather than accumulating.
        append_file(&log, &chunk); // extra + chunk = 2.5 MB + 1 KB, still under limit
        append_file(&log, &chunk); // now over the limit: existing backup is replaced
        let tail = "c".repeat(16);
        append_file(&log, &tail);
        let backup_content = std::fs::read_to_string(&backup).unwrap();
        let log_content = std::fs::read_to_string(&log).unwrap();
        assert!(backup_content == format!("{extra}{chunk}"), "backup should hold previous active log");
        assert!(log_content == format!("{chunk}{tail}"), "active log should hold newest writes");
        assert_eq!(std::fs::read_dir(&dir).unwrap().count(), 2, "only active + one backup");
        assert!(!dir.join("server.log.2").exists());

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn cached_lyrics_require_timed_trusted_source_and_duration_fit() {
        let synced = json!({ "syncedLyrics": "[00:01.00] hi", "source": "lrclib" });
        assert!(lyrics_cache_usable(&synced, true, 0));
        assert!(!lyrics_cache_usable(&synced, false, 0));

        let ytdlp = json!({ "syncedLyrics": "[00:01.00] hi", "source": "ytdlp" });
        assert!(!lyrics_cache_usable(&ytdlp, true, 0), "ytdlp rows are stale");

        let plain = json!({ "plainLyrics": "hi", "source": "lrclib" });
        assert!(!lyrics_cache_usable(&plain, true, 0), "plain-only rows are stale");

        let negative = json!({
            "plainLyrics": null, "syncedLyrics": null,
            "negative": true, "source": null
        });
        assert!(lyrics_cache_usable(&negative, false, 0));
        assert!(lyrics_cache_usable(&negative, false, LYRICS_NEGATIVE_TTL_MS - 1));
        assert!(!lyrics_cache_usable(&negative, false, LYRICS_NEGATIVE_TTL_MS));
        assert!(!lyrics_cache_usable(&negative, false, i64::MAX));
    }

    #[test]
    fn duration_compatible_accepts_near_versions_and_rejects_previews() {
        assert!(duration_compatible(0.0, 200.0));
        assert!(duration_compatible(200.0, 0.0));
        assert!(duration_compatible(205.0, 200.0));
        assert!(duration_compatible(150.0, 200.0));
        assert!(duration_compatible(260.0, 200.0));
        assert!(!duration_compatible(30.0, 200.0));
        assert!(!duration_compatible(300.0, 200.0));
    }

    #[test]
    fn pick_lyrics_prefers_synced_close_duration_and_rejects_plain_only() {
        let plain = json!({
            "trackName": "Perfect", "artistName": "Ed Sheeran", "duration": 263.0,
            "plainLyrics": "x", "syncedLyrics": null
        });
        let synced = json!({
            "trackName": "Perfect", "artistName": "Ed Sheeran", "duration": 263.0,
            "syncedLyrics": "[00:01.00] x"
        });
        let far = json!({
            "trackName": "Perfect", "artistName": "Ed Sheeran", "duration": 400.0,
            "syncedLyrics": "[00:01.00] x"
        });
        let hints = vec!["Perfect".to_string()];

        assert!(pick_lyrics(vec![plain.clone()], &hints, 263.0).is_none());

        let picked = pick_lyrics(vec![plain, synced.clone()], &hints, 263.0).unwrap();
        assert_eq!(vstr(&picked, "syncedLyrics"), "[00:01.00] x");

        let best = pick_lyrics(vec![far, synced], &hints, 263.0).unwrap();
        assert_eq!(value_duration(&best), 263.0);
    }
}