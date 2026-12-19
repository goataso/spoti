import Database from '@tauri-apps/plugin-sql';
import { Track } from './types';
import { fixUrls } from './utils/axios';
export interface Playlist {
    id: string;
    name: string;
    tracks: Track[];
}
let _db: Database | null = null;
let _dbPromise: Promise<Database> | null = null;
export async function getDB() {
    if (_db)
        return _db;
    if (!_dbPromise) {
        _dbPromise = (async () => {
            const db = await Database.load('sqlite:app.db');
            await db.execute(`CREATE TABLE IF NOT EXISTS liked_tracks (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS playlists (id TEXT PRIMARY KEY, data TEXT NOT NULL)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS history (id TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER NOT NULL)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS downloaded_tracks (id TEXT PRIMARY KEY, data TEXT NOT NULL, audio TEXT, lyrics TEXT)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS lyrics_cache (video_id TEXT PRIMARY KEY, lyrics TEXT NOT NULL, ts INTEGER NOT NULL)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS search_cache (query TEXT PRIMARY KEY, results TEXT NOT NULL, ts INTEGER NOT NULL)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS play_events (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            track_id TEXT NOT NULL,
            data TEXT NOT NULL,
            event TEXT NOT NULL,
            position REAL,
            duration REAL,
            context TEXT,
            ts INTEGER NOT NULL
        )`);
            await db.execute(`CREATE INDEX IF NOT EXISTS idx_play_events_track ON play_events(track_id, ts)`);
            await db.execute(`CREATE TABLE IF NOT EXISTS disliked_tracks (id TEXT PRIMARY KEY, data TEXT NOT NULL, ts INTEGER NOT NULL)`);
            _db = db;
            return db;
        })().catch((err) => {
            _dbPromise = null;
            throw err;
        });
    }
    return _dbPromise;
}
export async function getLikedTracks(): Promise<Track[]> {
    const db = await getDB();
    const rows = await db.select<{
        data: string;
    }[]>('SELECT data FROM liked_tracks');
    return rows.map((r: {
        data: string;
    }) => fixUrls(JSON.parse(r.data)));
}
export async function toggleLike(track: Track): Promise<boolean> {
    const db = await getDB();
    const exists = await db.select<{
        id: string;
    }[]>('SELECT id FROM liked_tracks WHERE id = ?', [track.id]);
    if (exists.length) {
        await db.execute('DELETE FROM liked_tracks WHERE id = ?', [track.id]);
        return false;
    }
    else {
        await db.execute('INSERT INTO liked_tracks (id, data) VALUES (?, ?)', [track.id, JSON.stringify(track)]);
        return true;
    }
}
export async function updateLikedTracksOrder(tracks: Track[]) {
    const db = await getDB();
    await db.execute('DELETE FROM liked_tracks');
    for (const t of tracks) {
        await db.execute('INSERT INTO liked_tracks (id, data) VALUES (?, ?)', [t.id, JSON.stringify(t)]);
    }
}
export async function getPlaylists(): Promise<Playlist[]> {
    const db = await getDB();
    const rows = await db.select<{
        data: string;
    }[]>('SELECT data FROM playlists');
    return rows.map((r: {
        data: string;
    }) => fixUrls(JSON.parse(r.data)) as Playlist);
}
export async function savePlaylist(playlist: Playlist): Promise<void> {
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO playlists (id, data) VALUES (?, ?)', [playlist.id, JSON.stringify(playlist)]);
}
export async function deletePlaylist(playlistId: string) {
    const db = await getDB();
    await db.execute('DELETE FROM playlists WHERE id = ?', [playlistId]);
}
export async function addToPlaylist(playlistId: string, track: Track) {
    const playlists = await getPlaylists();
    const pl = playlists.find(p => p.id === playlistId);
    if (pl) {
        if (!pl.tracks.find((t: Track) => t.id === track.id)) {
            pl.tracks.push(track);
            await savePlaylist(pl);
        }
    }
}
export async function removeFromPlaylist(playlistId: string, trackId: string) {
    const playlists = await getPlaylists();
    const pl = playlists.find(p => p.id === playlistId);
    if (pl) {
        pl.tracks = pl.tracks.filter((t: Track) => t.id !== trackId);
        await savePlaylist(pl);
    }
}
export async function getFeedTags(): Promise<string[]> {
    const db = await getDB();
    const rows = await db.select<{
        value: string;
    }[]>('SELECT value FROM settings WHERE key = ?', ['feedTags']);
    return rows[0] ? JSON.parse(rows[0].value) : ['top hits 2024'];
}
export async function saveFeedTags(tags: string[]) {
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['feedTags', JSON.stringify(tags)]);
}
export async function getSmartShuffleSettings(): Promise<{
    mode: 'ai' | 'custom';
    customTargets: string[];
}> {
    const db = await getDB();
    const rows = await db.select<{
        value: string;
    }[]>('SELECT value FROM settings WHERE key = ?', ['smartShuffle']);
    return rows[0] ? JSON.parse(rows[0].value) : { mode: 'ai', customTargets: [] };
}
export async function saveSmartShuffleSettings(settings: {
    mode: 'ai' | 'custom';
    customTargets: string[];
}) {
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['smartShuffle', JSON.stringify(settings)]);
}
export async function getHistory(): Promise<Track[]> {
    const db = await getDB();
    const rows = await db.select<{
        data: string;
    }[]>('SELECT data FROM history ORDER BY ts DESC LIMIT 500');
    return rows.map((r: {
        data: string;
    }) => fixUrls(JSON.parse(r.data)));
}
export async function addToHistory(track: Track) {
    if (!track.id)
        return;
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO history (id, data, ts) VALUES (?, ?, ?)', [track.id, JSON.stringify(track), Date.now()]);
    await db.execute('DELETE FROM history WHERE id NOT IN (SELECT id FROM history ORDER BY ts DESC LIMIT 500)');
}
export async function removeFromHistory(trackId: string) {
    const db = await getDB();
    await db.execute('DELETE FROM history WHERE id = ?', [trackId]);
}
export async function clearHistory() {
    const db = await getDB();
    await db.execute('DELETE FROM history');
}
export async function getSearchHistory(): Promise<string[]> {
    const db = await getDB();
    const rows = await db.select<{
        value: string;
    }[]>('SELECT value FROM settings WHERE key = ?', ['searchHistory']);
    return rows[0] ? JSON.parse(rows[0].value) : [];
}
export async function addSearchHistory(query: string): Promise<string[]> {
    const q = query.trim();
    if (!q)
        return getSearchHistory();
    const current = await getSearchHistory();
    const next = [q, ...current.filter(item => item.toLowerCase() !== q.toLowerCase())].slice(0, 30);
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['searchHistory', JSON.stringify(next)]);
    return next;
}
export async function removeSearchHistoryItem(query: string): Promise<string[]> {
    const current = await getSearchHistory();
    const next = current.filter(item => item !== query);
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['searchHistory', JSON.stringify(next)]);
    return next;
}
export async function clearSearchHistory(): Promise<void> {
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)', ['searchHistory', JSON.stringify([])]);
}
export async function saveDownloadedTrack(track: Track, audioBase64: string, lyrics: any) {
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO downloaded_tracks (id, data, audio, lyrics) VALUES (?, ?, ?, ?)', [track.id, JSON.stringify(track), audioBase64, JSON.stringify(lyrics)]);
}
export async function deleteDownloadedTrack(trackId: string) {
    const db = await getDB();
    await db.execute('DELETE FROM downloaded_tracks WHERE id = ?', [trackId]);
}
export async function getDownloadedTrackAudio(trackId: string): Promise<string | null> {
    const db = await getDB();
    const rows = await db.select<{
        audio: string;
    }[]>('SELECT audio FROM downloaded_tracks WHERE id = ?', [trackId]);
    return rows[0]?.audio || null;
}
export async function getDownloadedTrackLyrics(trackId: string): Promise<any | null> {
    const db = await getDB();
    const rows = await db.select<{
        lyrics: string;
    }[]>('SELECT lyrics FROM downloaded_tracks WHERE id = ?', [trackId]);
    return rows[0] ? JSON.parse(rows[0].lyrics) : null;
}
export async function getOfflineTracks(): Promise<Track[]> {
    const db = await getDB();
    const rows = await db.select<{
        data: string;
    }[]>('SELECT data FROM downloaded_tracks');
    return rows.map((r: {
        data: string;
    }) => fixUrls(JSON.parse(r.data)));
}
const SEARCH_CACHE_TTL = 48 * 60 * 60 * 1000;
export async function getCachedLyrics(videoId: string): Promise<any | null> {
    const db = await getDB();
    const rows = await db.select<{
        lyrics: string;
    }[]>('SELECT lyrics FROM lyrics_cache WHERE video_id = ?', [videoId]);
    return rows[0] ? JSON.parse(rows[0].lyrics) : null;
}
export async function setCachedLyrics(videoId: string, lyrics: any): Promise<void> {
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO lyrics_cache (video_id, lyrics, ts) VALUES (?, ?, ?)', [videoId, JSON.stringify(lyrics), Date.now()]);
}
export async function clearLyricsCache(): Promise<void> {
    const db = await getDB();
    await db.execute('DELETE FROM lyrics_cache');
}
export async function getCachedSearch(query: string): Promise<any | null> {
    const db = await getDB();
    const rows = await db.select<{
        results: string;
        ts: number;
    }[]>('SELECT results, ts FROM search_cache WHERE query = ?', [query]);
    if (!rows[0])
        return null;
    if (Date.now() - rows[0].ts > SEARCH_CACHE_TTL) {
        await db.execute('DELETE FROM search_cache WHERE query = ?', [query]);
        return null;
    }
    return fixUrls(JSON.parse(rows[0].results));
}
export async function setCachedSearch(query: string, results: any): Promise<void> {
    const db = await getDB();
    await db.execute('INSERT OR REPLACE INTO search_cache (query, results, ts) VALUES (?, ?, ?)', [query, JSON.stringify(results), Date.now()]);
}
export type PlayEventName = 'play' | 'complete' | 'skip' | 'like' | 'unlike' | 'dislike';
export async function recordPlayEvent(track: Track, event: PlayEventName, position = 0, context = 'player'): Promise<void> {
    if (!track?.id)
        return;
    try {
        const db = await getDB();
        await db.execute(`INSERT INTO play_events (track_id, data, event, position, duration, context, ts)
             VALUES (?, ?, ?, ?, ?, ?, ?)`, [track.id, JSON.stringify(track), event, position, track.duration || 0, context, Date.now()]);
        await db.execute('DELETE FROM play_events WHERE id NOT IN (SELECT id FROM play_events ORDER BY ts DESC LIMIT 5000)');
    }
    catch (e) {
        console.warn('[db] recordPlayEvent failed:', e);
    }
}
export interface PlayEventRow {
    track_id: string;
    data: string;
    event: PlayEventName;
    position: number;
    duration: number;
    context: string;
    ts: number;
}
export async function getPlayEvents(limit = 1500): Promise<PlayEventRow[]> {
    const db = await getDB();
    return db.select<PlayEventRow[]>('SELECT track_id, data, event, position, duration, context, ts FROM play_events ORDER BY ts DESC LIMIT ?', [limit]);
}
export async function getDislikedTracks(): Promise<Track[]> {
    const db = await getDB();
    const rows = await db.select<{
        data: string;
    }[]>('SELECT data FROM disliked_tracks ORDER BY ts DESC');
    return rows.map((r: {
        data: string;
    }) => fixUrls(JSON.parse(r.data)));
}
export async function toggleDislike(track: Track): Promise<boolean> {
    const db = await getDB();
    const exists = await db.select<{
        id: string;
    }[]>('SELECT id FROM disliked_tracks WHERE id = ?', [track.id]);
    if (exists.length) {
        await db.execute('DELETE FROM disliked_tracks WHERE id = ?', [track.id]);
        await recordPlayEvent(track, 'unlike');
        return false;
    }
    await db.execute('INSERT OR REPLACE INTO disliked_tracks (id, data, ts) VALUES (?, ?, ?)', [track.id, JSON.stringify(track), Date.now()]);
    await recordPlayEvent(track, 'dislike');
    return true;
}
export async function hasExistingData(): Promise<boolean> {
    const db = await getDB();
    const rows = await db.select<{
        n: number;
    }[]>(`SELECT
            (SELECT COUNT(*) FROM liked_tracks) +
            (SELECT COUNT(*) FROM playlists) +
            (SELECT COUNT(*) FROM history) +
            (SELECT COUNT(*) FROM disliked_tracks) +
            (SELECT COUNT(*) FROM downloaded_tracks) AS n`);
    return (rows[0]?.n ?? 0) > 0;
}
export async function resetAllData(): Promise<void> {
    const db = await getDB();
    await db.execute('DELETE FROM liked_tracks');
    await db.execute('DELETE FROM playlists');
    await db.execute('DELETE FROM history');
    await db.execute('DELETE FROM settings');
    await db.execute('DELETE FROM downloaded_tracks');
    await db.execute('DELETE FROM lyrics_cache');
    await db.execute('DELETE FROM search_cache');
    await db.execute('DELETE FROM play_events');
    await db.execute('DELETE FROM disliked_tracks');
}
export interface BackupOptions {
    likedTracks: boolean;
    playlists: boolean;
    history: boolean;
    dislikedTracks: boolean;
    downloadedTracks: boolean;
    settings: boolean;
    queue: boolean;
    searchHistory: boolean;
    playEvents: boolean;
    restoreMode: 'merge' | 'overwrite' | 'replace';
}
export const DEFAULT_BACKUP_OPTIONS: BackupOptions = {
    likedTracks: true,
    playlists: true,
    history: true,
    dislikedTracks: true,
    downloadedTracks: false,
    settings: true,
    queue: true,
    searchHistory: true,
    playEvents: false,
    restoreMode: 'merge',
};
export async function getBackupData(options: BackupOptions): Promise<any> {
    const data: any = { version: 1, exportedAt: Date.now(), app: 'spoti' };
    if (options.likedTracks)
        data.likedTracks = await getLikedTracks();
    if (options.playlists)
        data.playlists = await getPlaylists();
    if (options.history)
        data.history = await getHistory();
    if (options.dislikedTracks)
        data.dislikedTracks = await getDislikedTracks();
    if (options.downloadedTracks) {
        const db = await getDB();
        const rows = await db.select<{
            id: string;
            data: string;
            audio: string | null;
            lyrics: string | null;
        }[]>('SELECT id, data, audio, lyrics FROM downloaded_tracks');
        data.downloadedTracks = rows.map((r) => ({
            id: r.id,
            track: JSON.parse(r.data),
            audio: r.audio || null,
            lyrics: r.lyrics ? JSON.parse(r.lyrics) : null,
        }));
    }
    if (options.settings) {
        data.settings = {
            feedTags: await getFeedTags(),
            smartShuffle: await getSmartShuffleSettings(),
        };
    }
    if (options.queue) {
        data.queue = JSON.parse(localStorage.getItem('vl_queue') || 'null');
        data.vl_last_track = localStorage.getItem('vl_last_track') || undefined;
        data.vl_last_time = localStorage.getItem('vl_last_time') || undefined;
        data.vl_last_pl = localStorage.getItem('vl_last_pl') || undefined;
        data.vl_autoplay = localStorage.getItem('vl_autoplay') || undefined;
    }
    if (options.searchHistory)
        data.searchHistory = await getSearchHistory();
    if (options.playEvents)
        data.playEvents = await getPlayEvents();
    return data;
}
export async function restoreBackupData(data: any, options: BackupOptions): Promise<void> {
    const db = await getDB();
    const mode = options.restoreMode || 'merge';
    if (mode === 'replace') {
        if (options.likedTracks)
            await db.execute('DELETE FROM liked_tracks');
        if (options.playlists)
            await db.execute('DELETE FROM playlists');
        if (options.history)
            await db.execute('DELETE FROM history');
        if (options.dislikedTracks)
            await db.execute('DELETE FROM disliked_tracks');
        if (options.downloadedTracks)
            await db.execute('DELETE FROM downloaded_tracks');
        if (options.settings)
            await db.execute('DELETE FROM settings');
        if (options.queue) {
            localStorage.removeItem('vl_queue');
            localStorage.removeItem('vl_last_track');
            localStorage.removeItem('vl_last_time');
            localStorage.removeItem('vl_last_pl');
            localStorage.removeItem('vl_autoplay');
        }
        if (options.searchHistory)
            await db.execute("DELETE FROM settings WHERE key = 'searchHistory'");
        if (options.playEvents)
            await db.execute('DELETE FROM play_events');
    }
    if (options.likedTracks && Array.isArray(data.likedTracks)) {
        for (const t of data.likedTracks) {
            if (mode === 'merge') {
                const exists = await db.select<{
                    id: string;
                }[]>('SELECT id FROM liked_tracks WHERE id = ?', [t.id]);
                if (exists.length)
                    continue;
            }
            await db.execute('INSERT OR REPLACE INTO liked_tracks (id, data) VALUES (?, ?)', [t.id, JSON.stringify(t)]);
        }
    }
    if (options.playlists && Array.isArray(data.playlists)) {
        for (const pl of data.playlists) {
            if (mode === 'merge') {
                const exists = await db.select<{
                    id: string;
                }[]>('SELECT id FROM playlists WHERE id = ?', [pl.id]);
                if (exists.length)
                    continue;
            }
            await db.execute('INSERT OR REPLACE INTO playlists (id, data) VALUES (?, ?)', [pl.id, JSON.stringify(pl)]);
        }
    }
    if (options.history && Array.isArray(data.history)) {
        let ts = Date.now();
        for (const t of data.history) {
            if (mode === 'merge') {
                const exists = await db.select<{
                    id: string;
                }[]>('SELECT id FROM history WHERE id = ?', [t.id]);
                if (exists.length) {
                    ts -= 1000;
                    continue;
                }
            }
            await db.execute('INSERT OR REPLACE INTO history (id, data, ts) VALUES (?, ?, ?)', [t.id, JSON.stringify(t), ts]);
            ts -= 1000;
        }
    }
    if (options.dislikedTracks && Array.isArray(data.dislikedTracks)) {
        let ts = Date.now();
        for (const t of data.dislikedTracks) {
            if (mode === 'merge') {
                const exists = await db.select<{
                    id: string;
                }[]>('SELECT id FROM disliked_tracks WHERE id = ?', [t.id]);
                if (exists.length) {
                    ts -= 1000;
                    continue;
                }
            }
            await db.execute('INSERT OR REPLACE INTO disliked_tracks (id, data, ts) VALUES (?, ?, ?)', [t.id, JSON.stringify(t), ts]);
            ts -= 1000;
        }
    }
    if (options.downloadedTracks && Array.isArray(data.downloadedTracks)) {
        for (const item of data.downloadedTracks) {
            if (mode === 'merge') {
                const exists = await db.select<{
                    id: string;
                }[]>('SELECT id FROM downloaded_tracks WHERE id = ?', [item.id]);
                if (exists.length)
                    continue;
            }
            await db.execute('INSERT OR REPLACE INTO downloaded_tracks (id, data, audio, lyrics) VALUES (?, ?, ?, ?)', [item.id, JSON.stringify(item.track), item.audio || null, item.lyrics ? JSON.stringify(item.lyrics) : null]);
        }
    }
    if (options.settings) {
        if (mode === 'replace' || mode === 'overwrite') {
            if (Array.isArray(data.settings?.feedTags))
                await saveFeedTags(data.settings.feedTags);
            if (data.settings?.smartShuffle)
                await saveSmartShuffleSettings(data.settings.smartShuffle);
        }
        else if (mode === 'merge') {
            const currentTags = await getFeedTags();
            if (!currentTags || currentTags.length === 0) {
                if (Array.isArray(data.settings?.feedTags))
                    await saveFeedTags(data.settings.feedTags);
            }
            const currentShuffle = await getSmartShuffleSettings();
            if (!currentShuffle || (!currentShuffle.mode && !currentShuffle.customTargets)) {
                if (data.settings?.smartShuffle)
                    await saveSmartShuffleSettings(data.settings.smartShuffle);
            }
        }
    }
    if (options.queue) {
        if (mode === 'replace' || mode === 'overwrite') {
            if (data.queue)
                localStorage.setItem('vl_queue', JSON.stringify(data.queue));
            if (data.vl_last_track !== undefined)
                localStorage.setItem('vl_last_track', data.vl_last_track);
            if (data.vl_last_time !== undefined)
                localStorage.setItem('vl_last_time', data.vl_last_time);
            if (data.vl_last_pl !== undefined)
                localStorage.setItem('vl_last_pl', data.vl_last_pl);
            if (data.vl_autoplay !== undefined)
                localStorage.setItem('vl_autoplay', data.vl_autoplay);
        }
        else if (mode === 'merge') {
            const existing = localStorage.getItem('vl_queue');
            if (!existing) {
                if (data.queue)
                    localStorage.setItem('vl_queue', JSON.stringify(data.queue));
            }
            if (data.vl_last_track !== undefined && !localStorage.getItem('vl_last_track'))
                localStorage.setItem('vl_last_track', data.vl_last_track);
            if (data.vl_last_time !== undefined && !localStorage.getItem('vl_last_time'))
                localStorage.setItem('vl_last_time', data.vl_last_time);
            if (data.vl_last_pl !== undefined && !localStorage.getItem('vl_last_pl'))
                localStorage.setItem('vl_last_pl', data.vl_last_pl);
            if (data.vl_autoplay !== undefined && !localStorage.getItem('vl_autoplay'))
                localStorage.setItem('vl_autoplay', data.vl_autoplay);
        }
    }
    if (options.searchHistory && Array.isArray(data.searchHistory)) {
        if (mode === 'replace' || mode === 'overwrite') {
            await db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", ['searchHistory', JSON.stringify(data.searchHistory)]);
        }
        else if (mode === 'merge') {
            const current = await getSearchHistory();
            if (!current || current.length === 0) {
                await db.execute("INSERT OR REPLACE INTO settings (key, value) VALUES (?, ?)", ['searchHistory', JSON.stringify(data.searchHistory)]);
            }
        }
    }
    if (options.playEvents && Array.isArray(data.playEvents)) {
        for (const ev of data.playEvents) {
            await db.execute(`INSERT INTO play_events (track_id, data, event, position, duration, context, ts)
                 VALUES (?, ?, ?, ?, ?, ?, ?)`, [ev.track_id, ev.data, ev.event, ev.position, ev.duration, ev.context, ev.ts]);
        }
    }
}
