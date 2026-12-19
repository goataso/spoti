import React, { useState, useEffect, useRef, useCallback } from 'react';
import { BrowserRouter as Router, Routes, Route, useNavigate, useLocation } from 'react-router-dom';
import { Home, Library, Menu, PlusSquare, Heart, ListMusic, Play, Pause, ArrowUp, Check, ArrowDown, Settings, Download, ChevronDown, ChevronRight, ChevronLeft, Edit, Trash2, X, MoreVertical, CheckCircle2, AlertCircle, } from 'lucide-react';
import axios, { fixUrls } from './utils/axios.ts';
import { Track, PlaybackState } from './types';
import { cn } from './utils/cn';
import { getPalette, type Palette } from './utils/palette';
import { AuroraBackground } from './components/AuroraBackground';
import { Player } from './components/Player';
import { HomeView } from './views/HomeView';
import { MusicView } from './views/MusicView';
import { SettingsView } from './views/SettingsView';
import { PlaylistsView } from './views/PlaylistsView';
import { useParams } from 'react-router-dom';
import { getLikedTracks, toggleLike, getPlaylists, addToPlaylist, savePlaylist, updateLikedTracksOrder, deletePlaylist, removeFromPlaylist, getHistory, addToHistory, removeFromHistory, clearHistory, getOfflineTracks, deleteDownloadedTrack, getDislikedTracks, toggleDislike, recordPlayEvent, } from './db';
import { downloadTrackOffline } from './utils/download';
import { getRecommendations, isOffTopicTrack } from './recommendations';
import { AnimatePresence, motion } from 'framer-motion';
type PlaybackQueue = {
    tracks: Track[];
    index: number;
    suggested?: string[];
};
const QUEUE_KEY = 'vl_queue';
const persistQueue = (queue: PlaybackQueue) => {
    try {
        localStorage.setItem(QUEUE_KEY, JSON.stringify(queue));
    }
    catch { }
};
const readCachedQueue = (): PlaybackQueue | null => {
    try {
        const parsed = JSON.parse(localStorage.getItem(QUEUE_KEY) || 'null');
        if (!parsed || !Array.isArray(parsed.tracks))
            return null;
        const fixed = fixUrls(parsed);
        const tracks = fixed.tracks.filter((t: Track) => !isOffTopicTrack(t));
        const index = Math.max(0, Math.min(fixed.index ?? 0, tracks.length - 1));
        return { ...fixed, tracks, index };
    }
    catch {
        return null;
    }
};
const NavItem = React.memo(({ icon: Icon, label, active, onClick }: any) => (<button onClick={onClick} className={cn('flex items-center gap-3 p-2.5 rounded-lg text-sm font-bold w-full transition-all duration-200', active ? 'text-white bg-white/10' : 'text-gray-400 hover:text-white hover:bg-white/5')}>
        <Icon className={cn('size-4 shrink-0 transition-transform', active && 'scale-110')}/>
        <span className="tracking-tight truncate text-xs">{label}</span>
    </button>));
function LibraryPage({ history, setHistory, onPlay, navigate, downloadedIds, refreshDownloads, onDeleteOffline, currentTrackId, activePlaylistId, isPlaying, setIsPlaying, }: {
    history: Track[];
    setHistory: any;
    onPlay: (t: Track, pid: string) => void;
    navigate: ReturnType<typeof useNavigate>;
    downloadedIds: Set<string>;
    refreshDownloads: () => void;
    onDeleteOffline: (t: Track) => void;
    currentTrackId?: string;
    activePlaylistId?: string | null;
    isPlaying: boolean;
    setIsPlaying: (p: boolean) => void;
}) {
    useEffect(() => {
        getHistory().then(setHistory);
    }, [setHistory]);
    if (!Array.isArray(history))
        return null;
    return (<div className="py-6">
            <div className="flex items-end justify-between mb-8">
                <div>
                    <p className="text-xs text-gray-600 uppercase tracking-widest font-bold mb-1">Your Collection</p>
                    <h1 className="text-4xl font-black tracking-tighter">Library</h1>
                    <p className="text-gray-500 text-sm mt-2">Listening History · {history.length} songs</p>
                </div>
                {history.length > 0 && (<div className="flex items-center gap-3">
                        <button onClick={async () => {
                await clearHistory();
                setHistory([]);
            }} className="px-4 py-2.5 rounded-full text-xs font-bold text-red-400 border border-red-500/20 hover:bg-red-500/10 hover:text-red-300 transition-colors">
                            Clear History
                        </button>
                        <button onClick={() => {
                if (activePlaylistId === 'history')
                    setIsPlaying(!isPlaying);
                else {
                    onPlay(history[0], 'history');
                    navigate(`/music/${history[0].id}`, { state: { track: history[0] } });
                }
            }} className="flex items-center gap-2 px-5 py-2.5 bg-white text-black rounded-full text-sm font-bold hover:scale-105 active:scale-95 transition-transform">
                            {activePlaylistId === 'history' && isPlaying ? (<>
                                    <Pause className="size-4 fill-current"/> Pause
                                </>) : (<>
                                    <Play className="size-4 fill-current ml-0.5"/> Resume Listening
                                </>)}
                        </button>
                    </div>)}
            </div>
            {history.length === 0 ? (<p className="text-gray-600 text-sm">No songs in your library yet. Start listening to see them here!</p>) : (<TrackList tracks={history} onPlay={(t) => onPlay(t, 'history')} onNavigate={(t) => {
                onPlay(t, 'history');
                navigate(`/music/${t.id}`, { state: { track: t } });
            }} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={onDeleteOffline} currentTrackId={currentTrackId} activePlaylistId={activePlaylistId} listPlaylistId="history" isPlaying={isPlaying} setIsPlaying={setIsPlaying} onRemove={async (trackId) => {
                await removeFromHistory(trackId);
                setHistory((prev: Track[]) => prev.filter((t) => t.id !== trackId));
            }} removeTitle="Remove from history"/>)}
        </div>);
}
export default function App() {
    return (<Router>
            <AppContent />
        </Router>);
}
function AppContent() {
    const navigate = useNavigate();
    const location = useLocation();
    const [state, setState] = useState<PlaybackState>({
        isPlaying: false,
        currentTrack: null,
        progress: 0,
        volume: 80,
        isMuted: false,
        repeat: 'none',
        shuffle: false,
        surround: false,
    });
    const [history, setHistory] = useState<Track[]>([]);
    const [likedTracks, setLikedTracks] = useState<Track[]>([]);
    const [playlists, setPlaylists] = useState<any[]>([]);
    const [activePlaylistId, setActivePlaylistId] = useState<string | null>(null);
    const [queue, setQueue] = useState<PlaybackQueue>(() => readCachedQueue() ?? { tracks: [], index: 0 });
    const [dislikedIds, setDislikedIds] = useState<Set<string>>(new Set());
    const [autoplay, setAutoplay] = useState<boolean>(() => localStorage.getItem('vl_autoplay') !== 'false');
    const autoplayRef = useRef(autoplay);
    autoplayRef.current = autoplay;
    const globalTimeRef = useRef<number>(0);
    const prefetchedRadioRef = useRef<{
        seedId: string;
        tracks: Track[];
    } | null>(null);
    const radioInFlightRef = useRef<{
        seedId: string;
        promise: Promise<Track[] | null>;
    } | null>(null);
    const [forcePlayToken, setForcePlayToken] = useState(0);
    const [contextMenu, setContextMenu] = useState<{
        x: number;
        y: number;
        playlist: any | null;
    } | null>(null);
    const cachedTrack = useRef<Track | null>((() => {
        try {
            return JSON.parse(localStorage.getItem('vl_last_track') || 'null');
        }
        catch {
            return null;
        }
    })());
    const cachedTime = useRef<number>((() => {
        try {
            return parseFloat(localStorage.getItem('vl_last_time') || '0') || 0;
        }
        catch {
            return 0;
        }
    })());
    const cachedPlaylistId = useRef<string | null>(localStorage.getItem('vl_last_pl'));
    const [isPlaylistsExpanded, setIsPlaylistsExpanded] = useState<boolean>(() => localStorage.getItem('vl_pl_expanded') !== 'false');
    const [sidebarOpen, setSidebarOpen] = useState(false);
    const [modal, setModal] = useState<{
        type: 'delete_offline' | 'create_playlist' | 'edit_playlist' | 'delete_playlist' | null;
        data?: any;
    }>({ type: null });
    const [modalInput, setModalInput] = useState('');
    const [downloadedIds, setDownloadedIds] = useState<Set<string>>(new Set());
    const compactedCacheRef = useRef(false);
    const refreshDownloads = useCallback(async () => {
        try {
            const tracks = await getOfflineTracks();
            const ids = tracks.map((t: Track) => t.id);
            setDownloadedIds(new Set(ids));
            if (ids.length) {
                const compact = !compactedCacheRef.current;
                axios
                    .post('/api/cache/release', { ids, compact })
                    .then(() => {
                    if (compact)
                        compactedCacheRef.current = true;
                })
                    .catch(() => { });
            }
        }
        catch (e) { }
    }, []);
    useEffect(() => {
        getLikedTracks().then(setLikedTracks);
        getPlaylists().then(setPlaylists);
        getDislikedTracks().then((tracks) => setDislikedIds(new Set(tracks.map((t) => t.id))));
        refreshDownloads();
        if (cachedTrack.current) {
            setState((s) => ({ ...s, currentTrack: cachedTrack.current }));
            if (cachedPlaylistId.current)
                setActivePlaylistId(cachedPlaylistId.current);
        }
    }, [refreshDownloads]);
    useEffect(() => {
        persistQueue(queue);
    }, [queue]);
    useEffect(() => {
        const interval = setInterval(() => {
            if (globalTimeRef.current > 0) {
                localStorage.setItem('vl_last_time', globalTimeRef.current.toString());
            }
        }, 5000);
        return () => clearInterval(interval);
    }, []);
    const setIsPlaying = useCallback((p: boolean) => setState((s) => ({ ...s, isPlaying: p })), []);
    const setVolume = useCallback((v: number) => setState((s) => ({ ...s, volume: v })), []);
    const setShuffle = useCallback((sh: boolean) => setState((s) => ({ ...s, shuffle: sh })), []);
    const setSurround = useCallback((su: boolean) => setState((s) => ({ ...s, surround: su })), []);
    const setRepeat = useCallback((r: 'none' | 'one' | 'all') => setState((s) => ({ ...s, repeat: r })), []);
    const onTimeUpdateGlobal = useCallback((t: number) => {
        globalTimeRef.current = t;
    }, []);
    const refreshPlaylists = useCallback(async () => {
        setPlaylists(await getPlaylists());
    }, []);
    const togglePlaylistsExpanded = () => {
        setIsPlaylistsExpanded((prev) => {
            localStorage.setItem('vl_pl_expanded', (!prev).toString());
            return !prev;
        });
    };
    const fetchRadioBatch = useCallback(async (seed: Track, currentQueue: PlaybackQueue): Promise<Track[] | null> => {
        if (!seed?.id)
            return null;
        if (radioInFlightRef.current?.seedId === seed.id)
            return radioInFlightRef.current.promise;
        const promise = (async () => {
            try {
                const exclude = new Set(currentQueue.tracks.map((t) => t.id));
                for (const id of dislikedIds)
                    exclude.add(id);
                return await getRecommendations({ seed, excludeIds: exclude, limit: 15 });
            }
            catch (e) {
                console.error('[Radio] recommendation failed:', e);
                return null;
            }
        })();
        radioInFlightRef.current = { seedId: seed.id, promise };
        try {
            return await promise;
        }
        finally {
            if (radioInFlightRef.current?.promise === promise)
                radioInFlightRef.current = null;
        }
    }, [dislikedIds]);
    const MIN_SUGGESTIONS_AHEAD = 3;
    const PREFETCH_SUGGESTIONS_AT = 6;
    const countUpcomingSuggestions = useCallback((q: PlaybackQueue) => {
        const ids = new Set(q.suggested || []);
        let count = 0;
        for (let i = q.index + 1; i < q.tracks.length; i++) {
            if (ids.has(q.tracks[i].id))
                count++;
        }
        return count;
    }, []);
    const appendSuggestions = useCallback((batch: Track[]) => {
        if (!batch?.length)
            return;
        setQueue((prev) => {
            const existing = new Set(prev.tracks.map((t) => t.id));
            const fresh = batch.filter((t) => !existing.has(t.id));
            if (!fresh.length)
                return prev;
            return {
                ...prev,
                tracks: [...prev.tracks, ...fresh],
                suggested: [...(prev.suggested || []), ...fresh.map((t) => t.id)],
            };
        });
    }, []);
    const ensureSuggestions = useCallback(async (seed: Track, currentQueue: PlaybackQueue) => {
        if (!autoplayRef.current || !seed?.id)
            return;
        if (countUpcomingSuggestions(currentQueue) >= MIN_SUGGESTIONS_AHEAD)
            return;
        if (prefetchedRadioRef.current?.seedId === seed.id) {
            const warm = prefetchedRadioRef.current.tracks;
            prefetchedRadioRef.current = null;
            appendSuggestions(warm);
            return;
        }
        const batch = await fetchRadioBatch(seed, currentQueue);
        if (batch?.length)
            appendSuggestions(batch);
    }, [appendSuggestions, countUpcomingSuggestions, fetchRadioBatch]);
    const prefetchRadio = useCallback((seed: Track, currentQueue: PlaybackQueue) => {
        if (!autoplayRef.current)
            return;
        if (countUpcomingSuggestions(currentQueue) >= PREFETCH_SUGGESTIONS_AT)
            return;
        if (prefetchedRadioRef.current?.seedId === seed.id)
            return;
        if (radioInFlightRef.current?.seedId === seed.id)
            return;
        fetchRadioBatch(seed, currentQueue).then((tracks) => {
            if (tracks?.length)
                prefetchedRadioRef.current = { seedId: seed.id, tracks };
        });
    }, [countUpcomingSuggestions, fetchRadioBatch]);
    useEffect(() => {
        if (cachedTrack.current)
            ensureSuggestions(cachedTrack.current, queue);
    }, []);
    const startTrack = useCallback((track: Track, nextQueue: PlaybackQueue, playlistId: string | null) => {
        const isPlaylistContext = !!playlistId;
        if (isPlaylistContext) {
            if (autoplayRef.current) {
                autoplayRef.current = false;
                setAutoplay(false);
            }
            localStorage.setItem('vl_autoplay', 'false');
        }
        localStorage.setItem('vl_last_track', JSON.stringify(track));
        localStorage.setItem('vl_last_time', '0');
        setState((s) => {
            if (s.currentTrack?.id === track.id) {
                setForcePlayToken((t) => t + 1);
                return s;
            }
            globalTimeRef.current = 0;
            return { ...s, currentTrack: track };
        });
        setQueue(nextQueue);
        persistQueue(nextQueue);
        setActivePlaylistId(playlistId);
        if (playlistId)
            localStorage.setItem('vl_last_pl', playlistId);
        else
            localStorage.removeItem('vl_last_pl');
        if (!isPlaylistContext) {
            prefetchRadio(track, nextQueue);
            ensureSuggestions(track, nextQueue);
        }
    }, [prefetchRadio, ensureSuggestions]);
    const onPlay = useCallback((track: Track, playlistIdOrQueue?: string | Track[]) => {
        setState((s) => (s.repeat === 'none' ? s : { ...s, repeat: 'none' }));
        let playlistId: string | null = null;
        let tracks: Track[] = [];
        if (Array.isArray(playlistIdOrQueue)) {
            tracks = [...playlistIdOrQueue];
        }
        else {
            playlistId = typeof playlistIdOrQueue === 'string' ? playlistIdOrQueue : null;
            if (playlistId === 'liked')
                tracks = likedTracks;
            else if (playlistId === 'history')
                tracks = history;
            else if (playlistId)
                tracks = playlists.find((p) => p.id === playlistId)?.tracks || [];
        }
        let index = tracks.findIndex((t) => t.id === track.id);
        if (index === -1) {
            tracks = [track];
            index = 0;
        }
        startTrack(track, { tracks, index, suggested: [] }, playlistId);
    }, [likedTracks, history, playlists, startTrack]);
    const onNext = useCallback(async (overrideQueue?: PlaybackQueue) => {
        let working = overrideQueue && Array.isArray(overrideQueue.tracks) ? overrideQueue : queue;
        const current = working.tracks[working.index];
        const suggested = working.suggested || [];
        if (current &&
            suggested.includes(current.id) &&
            (current.duration || 0) > 30 &&
            globalTimeRef.current < (current.duration || 0) * 0.3) {
            const artist = current.artist;
            const kept = working.tracks.filter((t, i) => !(i > working.index && suggested.includes(t.id) && t.artist === artist));
            if (kept.length !== working.tracks.length) {
                const keptIds = new Set(kept.map((t) => t.id));
                working = {
                    ...working,
                    tracks: kept,
                    suggested: suggested.filter((id) => keptIds.has(id)),
                };
                setQueue(working);
                persistQueue(working);
            }
        }
        const tracks = working.tracks;
        if (!tracks.length) {
            setIsPlaying(false);
            return;
        }
        let index = working.index;
        if (state.shuffle && tracks.length > 1) {
            do {
                index = Math.floor(Math.random() * tracks.length);
            } while (index === working.index);
        }
        else {
            index += 1;
        }
        if (index >= tracks.length) {
            if (state.repeat === 'all' || (state.repeat === 'none' && activePlaylistId)) {
                index = 0;
            }
            else if (!autoplayRef.current) {
                setIsPlaying(false);
                return;
            }
            else {
                const seed = tracks[working.index];
                let recommendations = prefetchedRadioRef.current?.seedId === seed?.id ? prefetchedRadioRef.current.tracks : null;
                prefetchedRadioRef.current = null;
                if (!recommendations && seed)
                    recommendations = await fetchRadioBatch(seed, working);
                if (recommendations?.length) {
                    const merged: PlaybackQueue = {
                        tracks: [...tracks, ...recommendations],
                        index: tracks.length,
                        suggested: [...(working.suggested || []), ...recommendations.map((t) => t.id)],
                    };
                    startTrack(recommendations[0], merged, activePlaylistId);
                }
                else {
                    setIsPlaying(false);
                }
                return;
            }
        }
        const next = tracks[index];
        if (next)
            startTrack(next, { ...working, index }, activePlaylistId);
    }, [queue, state.shuffle, state.repeat, activePlaylistId, startTrack, fetchRadioBatch, setIsPlaying]);
    const onPrev = useCallback(() => {
        const tracks = queue.tracks;
        if (!tracks.length)
            return;
        let index = queue.index - 1;
        if (index < 0) {
            if (state.repeat === 'all')
                index = tracks.length - 1;
            else {
                const current = tracks[queue.index];
                if (current)
                    startTrack(current, queue, activePlaylistId);
                return;
            }
        }
        const prev = tracks[index];
        if (prev)
            startTrack(prev, { tracks, index }, activePlaylistId);
    }, [queue, state.repeat, activePlaylistId, startTrack]);
    const onJumpToQueue = useCallback((index: number) => {
        const track = queue.tracks[index];
        if (track)
            startTrack(track, { ...queue, index }, activePlaylistId);
    }, [queue, activePlaylistId, startTrack]);
    const handleToggleLike = useCallback(async (track: Track) => {
        try {
            const nowLiked = await toggleLike(track);
            recordPlayEvent(track, nowLiked ? 'like' : 'unlike');
            if (nowLiked && dislikedIds.has(track.id)) {
                await toggleDislike(track);
                setDislikedIds((prev) => {
                    const next = new Set(prev);
                    next.delete(track.id);
                    return next;
                });
                prefetchedRadioRef.current = null;
                radioInFlightRef.current = null;
            }
            setLikedTracks(await getLikedTracks());
        }
        catch (e) {
            console.error('[App] like toggle failed:', e);
        }
    }, [dislikedIds]);
    const handleToggleDislike = useCallback(async (track: Track) => {
        try {
            const nowDisliked = await toggleDislike(track);
            setDislikedIds((prev) => {
                const next = new Set(prev);
                if (nowDisliked)
                    next.add(track.id);
                else
                    next.delete(track.id);
                return next;
            });
            if (nowDisliked && likedTracks.some((t) => t.id === track.id)) {
                await toggleLike(track);
                recordPlayEvent(track, 'unlike');
                setLikedTracks(await getLikedTracks());
            }
            prefetchedRadioRef.current = null;
            radioInFlightRef.current = null;
            if (!nowDisliked)
                return;
            let working = queue;
            const suggested = queue.suggested || [];
            if (suggested.includes(track.id)) {
                const kept = queue.tracks.filter((t, i) => !(i > queue.index && suggested.includes(t.id) && t.artist === track.artist));
                const keptIds = new Set(kept.map((t) => t.id));
                working = {
                    ...queue,
                    tracks: kept,
                    suggested: suggested.filter((id) => keptIds.has(id)),
                };
            }
            if (working !== queue) {
                setQueue(working);
                persistQueue(working);
            }
        }
        catch (e) {
            console.error('[App] dislike toggle failed:', e);
        }
    }, [queue, likedTracks]);
    const handleAddToPlaylist = useCallback((track: Track) => {
        setModal({ type: 'create_playlist', data: track });
        setModalInput('');
    }, []);
    const handleToggleAutoplay = useCallback(() => {
        setAutoplay((prev) => {
            const next = !prev;
            autoplayRef.current = next;
            localStorage.setItem('vl_autoplay', String(next));
            if (next) {
                setState((s) => (s.repeat === 'none' ? s : { ...s, repeat: 'none' }));
                setActivePlaylistId(null);
                localStorage.removeItem('vl_last_pl');
                const cur = state.currentTrack;
                if (cur) {
                    const base: PlaybackQueue = { tracks: [cur], index: 0, suggested: [] };
                    setQueue(base);
                    persistQueue(base);
                    ensureSuggestions(cur, base);
                }
            }
            return next;
        });
    }, [state.currentTrack, ensureSuggestions, setState]);
    const handleSetRepeat = useCallback((r: 'none' | 'one' | 'all') => {
        setState((s) => ({ ...s, repeat: r }));
        if (r === 'all' && autoplayRef.current) {
            autoplayRef.current = false;
            setAutoplay(false);
            localStorage.setItem('vl_autoplay', 'false');
        }
    }, []);
    const handleTrackStart = useCallback(() => {
        getHistory().then(setHistory);
    }, []);
    const confirmCreatePlaylist = async () => {
        const name = modalInput.trim();
        const track = modal.data as Track;
        if (!name)
            return;
        let pl = playlists.find((p) => p.name === name);
        if (!pl) {
            pl = { id: Date.now().toString(), name, tracks: track.id ? [track] : [] };
            await savePlaylist(pl);
        }
        else if (track.id) {
            await addToPlaylist(pl.id, track);
        }
        setPlaylists(await getPlaylists());
        setModal({ type: null });
    };
    const confirmDeleteOffline = async () => {
        if (!modal.data?.id)
            return;
        await deleteDownloadedTrack(modal.data.id);
        refreshDownloads();
        setModal({ type: null });
    };
    const confirmEditPlaylist = async () => {
        const name = modalInput.trim();
        const pl = modal.data;
        if (!name || !pl)
            return;
        await savePlaylist({ ...pl, name });
        setPlaylists(await getPlaylists());
        setModal({ type: null });
    };
    const confirmDeletePlaylist = async () => {
        if (!modal.data?.id)
            return;
        await deletePlaylist(modal.data.id);
        setPlaylists(await getPlaylists());
        setModal({ type: null });
        navigate('/');
    };
    const activePath = location.pathname;
    const isMusicPage = activePath.startsWith('/music/');
    useEffect(() => {
        setSidebarOpen(false);
    }, [activePath]);
    const [palette, setPalette] = useState<Palette | null>(() => {
        try {
            const raw = JSON.parse(localStorage.getItem('vl_palette') || 'null');
            if (raw && Array.isArray(raw.primary) && Array.isArray(raw.secondary) && Array.isArray(raw.tertiary)) {
                return raw as Palette;
            }
        }
        catch { }
        return null;
    });
    const [ambientEnabled, setAmbientEnabled] = useState<boolean>(() => localStorage.getItem('vl_ambient') !== 'off');
    useEffect(() => {
        const sync = () => setAmbientEnabled(localStorage.getItem('vl_ambient') !== 'off');
        window.addEventListener('vl-ambient-changed', sync);
        return () => window.removeEventListener('vl-ambient-changed', sync);
    }, []);
    const coverUrl = state.currentTrack?.imageUrl ?? cachedTrack.current?.imageUrl;
    useEffect(() => {
        if (!ambientEnabled || !coverUrl)
            return;
        let alive = true;
        let timer: number | undefined;
        const run = (attempt: number) => {
            getPalette(coverUrl).then((p) => {
                if (!alive)
                    return;
                if (p) {
                    setPalette(p);
                    try {
                        localStorage.setItem('vl_palette', JSON.stringify(p));
                    }
                    catch { }
                    return;
                }
                if (attempt < 5) {
                    timer = window.setTimeout(() => run(attempt + 1), 700 * (attempt + 1));
                }
            });
        };
        run(0);
        return () => {
            alive = false;
            if (timer)
                window.clearTimeout(timer);
        };
    }, [coverUrl, ambientEnabled]);
    return (<div className="relative flex flex-col h-screen text-white font-sans overflow-hidden selection:bg-white/20">
            <AuroraBackground palette={palette} enabled={ambientEnabled}/>
            <div className="relative z-10 flex flex-1 min-h-0 overflow-hidden">
                <button type="button" onClick={() => setSidebarOpen((o) => !o)} aria-label={sidebarOpen ? 'Close navigation' : 'Open navigation'} aria-expanded={sidebarOpen} className="lg:hidden fixed top-3 left-3 z-[80] size-10 rounded-xl bg-black/45 backdrop-blur-xl border border-white/10 text-white/80 hover:text-white hover:bg-white/10 flex items-center justify-center transition-colors shadow-lg">
                    {sidebarOpen ? <X className="size-5"/> : <Menu className="size-5"/>}
                </button>
                <div className={cn('lg:hidden fixed inset-0 z-[65] bg-black/60 backdrop-blur-sm transition-opacity duration-300', sidebarOpen ? 'opacity-100' : 'pointer-events-none opacity-0')} onClick={() => setSidebarOpen(false)}/>

                <aside onClick={() => setSidebarOpen(false)} className={cn('w-56 flex flex-col shrink-0 px-3 py-6 fixed inset-y-0 left-0 z-[70] bg-[#0b0b0d]/95 backdrop-blur-xl transition-transform duration-300 lg:static lg:z-auto lg:bg-transparent lg:backdrop-blur-none lg:translate-x-0', sidebarOpen ? 'translate-x-0' : '-translate-x-full')}>
                    <div className="flex items-center gap-2.5 mb-8 px-2 cursor-pointer group" onClick={() => navigate('/')}>
                        <img src="/logo.webp" alt="Spoti logo" draggable={false} className="size-9 rounded-lg object-cover shadow-xl group-hover:rotate-6 transition-transform shrink-0 select-none"/>
                        <div className="flex flex-col leading-none">
                            <h1 className="text-white text-sm font-black tracking-tighter">Spoti</h1>
                            <span className="text-gray-600 text-[7px] font-black tracking-[0.15em] mt-0.5">Late Alpha</span>
                        </div>
                    </div>

                    <nav className="space-y-0.5">
                        <NavItem icon={Home} label="Home" active={activePath === '/' || isMusicPage} onClick={() => navigate('/')}/>
                        <NavItem icon={Library} label="Library" active={activePath === '/library'} onClick={() => navigate('/library')}/>
                        <NavItem icon={ListMusic} label="Playlists" active={activePath === '/playlists'} onClick={() => navigate('/playlists')}/>
                    </nav>

                    <div className="mt-6 pt-5 border-t border-white/5 space-y-0.5">
                        <NavItem icon={isPlaylistsExpanded ? ChevronDown : ChevronRight} label="Your Playlists" active={activePath === '/playlists'} onClick={(e: any) => {
            navigate('/playlists');
            if (!isPlaylistsExpanded)
                setIsPlaylistsExpanded(true);
        }}/>

                        
                        <AnimatePresence initial={false}>
                            {isPlaylistsExpanded && (<motion.div initial={{ height: 0, opacity: 0 }} animate={{ height: 'auto', opacity: 1 }} exit={{ height: 0, opacity: 0 }} className="overflow-hidden pl-4 space-y-0.5">
                                    {playlists.map((p) => (<div key={p.id} onContextMenu={(e) => {
                    e.preventDefault();
                    setContextMenu({ x: e.clientX, y: e.clientY, playlist: p });
                }}>
                                            <NavItem icon={ListMusic} label={p.name} active={activePath === `/playlist/${p.id}`} onClick={() => navigate(`/playlist/${p.id}`)}/>
                                        </div>))}
                                    <NavItem icon={PlusSquare} label="Create New" active={false} onClick={() => handleAddToPlaylist({} as Track)}/>
                                </motion.div>)}
                        </AnimatePresence>

                        <div className="pt-2">
                            <NavItem icon={Heart} label="Liked Songs" active={activePath === '/liked'} onClick={() => navigate('/liked')}/>
                            <NavItem icon={Settings} label="Settings" active={activePath === '/settings'} onClick={() => navigate('/settings')}/>
                        </div>
                    </div>
                </aside>

                
                <main className="flex-1 min-h-0 overflow-hidden flex flex-col relative bg-transparent">
                    {activePath !== '/' && (window.history.state?.idx ?? 0) > 0 && (<button onClick={() => navigate(-1)} className="absolute top-3 left-12 lg:left-3 text-white/70 hover:text-white transition-colors z-30 bg-transparent" title="Back">
                            <ChevronLeft className="size-5"/>
                        </button>)}
                    <div className={cn('flex-1 overflow-y-auto px-6 py-6 relative z-10', isMusicPage ? 'overflow-hidden p-0' : 'elegant-gradient max-lg:px-4 max-lg:pt-16 max-lg:pb-5')}>
                        <AnimatePresence mode="wait">
                            <Routes location={location} key={activePath.split('/').slice(0, 2).join('/')}>
                                <Route path="/" element={<HomeView onPlay={onPlay} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={(t) => setModal({ type: 'delete_offline', data: t })} currentTrackId={state.currentTrack?.id} isPlaying={state.isPlaying} setIsPlaying={setIsPlaying}/>}/>
                                <Route path="/search" element={<HomeView onPlay={onPlay} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={(t) => setModal({ type: 'delete_offline', data: t })} currentTrackId={state.currentTrack?.id} isPlaying={state.isPlaying} setIsPlaying={setIsPlaying}/>}/>
                                <Route path="/library" element={<LibraryPage history={history.filter(t => !isOffTopicTrack(t))} setHistory={setHistory} onPlay={onPlay} navigate={navigate} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={(t) => setModal({ type: 'delete_offline', data: t })} currentTrackId={state.currentTrack?.id} isPlaying={state.isPlaying} setIsPlaying={setIsPlaying}/>}/>
                                <Route path="/playlists" element={<PlaylistsView playlists={playlists} onPlay={onPlay} onCreatePlaylist={() => {
                setModal({ type: 'create_playlist', data: {} });
                setModalInput('');
            }} onEditPlaylist={(pl) => {
                setModal({ type: 'edit_playlist', data: pl });
                setModalInput(pl.name);
            }} onDeletePlaylist={(pl) => setModal({ type: 'delete_playlist', data: pl })} isPlaying={state.isPlaying} setIsPlaying={setIsPlaying} activePlaylistId={activePlaylistId}/>}/>

                                <Route path="/music/:id" element={<MusicView currentTrack={state.currentTrack} currentTimeRef={globalTimeRef} onPlay={onPlay}/>}/>

                                <Route path="/liked" element={<LikedPage likedTracks={likedTracks.filter(t => !isOffTopicTrack(t))} setLikedTracks={setLikedTracks} onPlay={onPlay} navigate={navigate} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={(t) => setModal({ type: 'delete_offline', data: t })} currentTrackId={state.currentTrack?.id} activePlaylistId={activePlaylistId} isPlaying={state.isPlaying} setIsPlaying={setIsPlaying}/>}/>

                                <Route path="/playlist/:id" element={<PlaylistPage playlists={playlists} setPlaylists={setPlaylists} onPlay={onPlay} activePath={activePath} navigate={navigate} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={(t) => setModal({ type: 'delete_offline', data: t })} onEditPlaylist={(pl) => {
                setModal({ type: 'edit_playlist', data: pl });
                setModalInput(pl.name);
            }} onDeletePlaylist={(pl) => setModal({ type: 'delete_playlist', data: pl })} currentTrackId={state.currentTrack?.id} activePlaylistId={activePlaylistId} isPlaying={state.isPlaying} setIsPlaying={setIsPlaying}/>}/>

                                <Route path="/settings" element={<SettingsView downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onPlay={onPlay} onDeleteOffline={(t) => setModal({ type: 'delete_offline', data: t })}/>}/>
                            </Routes>
                        </AnimatePresence>
                    </div>
                </main>
            </div>

            <Player currentTrack={state.currentTrack} isPlaying={state.isPlaying} setIsPlaying={setIsPlaying} volume={state.volume} setVolume={setVolume} shuffle={state.shuffle} setShuffle={setShuffle} surround={state.surround} setSurround={setSurround} repeat={state.repeat} setRepeat={handleSetRepeat} forcePlayToken={forcePlayToken} onNext={onNext} onPrev={onPrev} onTimeUpdateGlobal={onTimeUpdateGlobal} isLiked={!!likedTracks.find((t) => t.id === state.currentTrack?.id)} onToggleLike={handleToggleLike} isDisliked={!!state.currentTrack && dislikedIds.has(state.currentTrack.id)} onToggleDislike={handleToggleDislike} onAddToPlaylist={handleAddToPlaylist} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={(track) => setModal({ type: 'delete_offline', data: track })} onTrackStart={handleTrackStart} playlists={playlists} refreshPlaylists={refreshPlaylists} queue={queue} onJumpToQueue={onJumpToQueue} autoplay={autoplay} onToggleAutoplay={handleToggleAutoplay}/>

            
            {contextMenu && (<div className="fixed inset-0 z-50" onClick={() => setContextMenu(null)} onContextMenu={(e) => {
                e.preventDefault();
                setContextMenu(null);
            }}>
                    <div className="absolute bg-bg-card border border-white/10 rounded-xl shadow-2xl py-1.5 w-48 animate-in fade-in zoom-in-95" style={{ left: contextMenu.x, top: contextMenu.y }} onClick={(e) => e.stopPropagation()}>
                        <button onClick={() => {
                if (contextMenu.playlist.tracks?.length) {
                    onPlay(contextMenu.playlist.tracks[0], contextMenu.playlist.id);
                }
                setContextMenu(null);
            }} className="w-full flex items-center gap-3 px-4 py-2 text-sm text-gray-300 hover:text-white hover:bg-white/5 transition-colors">
                            <Play className="size-3.5 fill-current"/> Play
                        </button>
                        <button onClick={() => {
                setModal({ type: 'edit_playlist', data: contextMenu.playlist });
                setModalInput(contextMenu.playlist.name);
                setContextMenu(null);
            }} className="w-full flex items-center gap-3 px-4 py-2 text-sm text-gray-300 hover:text-white hover:bg-white/5 transition-colors">
                            <Edit className="size-3.5"/> Rename
                        </button>
                        <div className="h-px bg-white/5 my-1"/>
                        <button onClick={() => {
                setModal({ type: 'delete_playlist', data: contextMenu.playlist });
                setContextMenu(null);
            }} className="w-full flex items-center gap-3 px-4 py-2 text-sm text-red-400 hover:text-red-300 hover:bg-red-500/5 transition-colors">
                            <Trash2 className="size-3.5"/> Delete
                        </button>
                    </div>
                </div>)}

            
            <AnimatePresence>
                {modal.type && (<div className="fixed inset-0 z-50 flex items-center justify-center p-6">
                        <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} exit={{ opacity: 0 }} onClick={() => setModal({ type: null })} className="absolute inset-0 bg-black/80 backdrop-blur-sm"/>
                        <motion.div initial={{ scale: 0.9, opacity: 0, y: 20 }} animate={{ scale: 1, opacity: 1, y: 0 }} exit={{ scale: 0.9, opacity: 0, y: 20 }} className="relative w-full max-w-sm bg-bg-surface border border-white/10 rounded-3xl p-8 shadow-2xl">
                            <button onClick={() => setModal({ type: null })} className="absolute top-6 right-6 text-gray-500 hover:text-white transition-colors">
                                <X className="size-5"/>
                            </button>

                            {modal.type === 'delete_offline' && (<div className="space-y-6">
                                    <div className="size-14 bg-red-500/10 rounded-2xl flex items-center justify-center mx-auto text-red-500">
                                        <Trash2 className="size-7"/>
                                    </div>
                                    <div className="text-center">
                                        <h3 className="text-xl font-bold text-white mb-2">Delete Download?</h3>
                                        <p className="text-gray-400 text-sm leading-relaxed">
                                            This will remove "<span className="text-white font-medium">{modal.data?.name}</span>" from your
                                            local storage. You'll need internet to listen to it again.
                                        </p>
                                    </div>
                                    <div className="flex gap-3">
                                        <button onClick={() => setModal({ type: null })} className="flex-1 px-4 py-3 rounded-xl bg-white/5 text-gray-300 font-bold text-sm hover:bg-white/10 transition-colors">
                                            Keep it
                                        </button>
                                        <button onClick={confirmDeleteOffline} className="flex-1 px-4 py-3 rounded-xl bg-red-500 text-white font-bold text-sm hover:bg-red-600 transition-colors shadow-lg shadow-red-500/20">
                                            Delete
                                        </button>
                                    </div>
                                </div>)}

                            {modal.type === 'create_playlist' && (<div className="space-y-6">
                                    <div className="size-14 bg-blue-500/10 rounded-2xl flex items-center justify-center mx-auto text-blue-500">
                                        <PlusSquare className="size-7"/>
                                    </div>
                                    <div className="text-center">
                                        <h3 className="text-xl font-bold text-white mb-1">Add to Playlist</h3>
                                        <p className="text-gray-500 text-xs">Enter a name for your new or existing playlist</p>
                                    </div>
                                    <div className="relative group">
                                        <input autoFocus value={modalInput} onChange={(e) => setModalInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && confirmCreatePlaylist()} placeholder="Enter playlist name..." className="w-full bg-white/5 border border-white/10 rounded-2xl px-5 py-3.5 text-sm text-white focus:outline-none transition-all placeholder:text-gray-600"/>
                                    </div>
                                    <button onClick={confirmCreatePlaylist} disabled={!modalInput.trim()} className="w-full px-4 py-3.5 rounded-2xl bg-white text-black font-black text-sm hover:scale-[1.02] active:scale-[0.98] transition-all disabled:opacity-50 disabled:grayscale shadow-xl">
                                        ADD TRACK
                                    </button>
                                </div>)}

                            {modal.type === 'edit_playlist' && (<div className="space-y-6">
                                    <div className="size-14 bg-green-500/10 rounded-2xl flex items-center justify-center mx-auto text-green-500">
                                        <Edit className="size-7"/>
                                    </div>
                                    <div className="text-center">
                                        <h3 className="text-xl font-bold text-white mb-1">Rename Playlist</h3>
                                        <p className="text-gray-500 text-xs">Enter a new name for your playlist</p>
                                    </div>
                                    <input autoFocus value={modalInput} onChange={(e) => setModalInput(e.target.value)} onKeyDown={(e) => e.key === 'Enter' && confirmEditPlaylist()} placeholder="Playlist name..." className="w-full bg-white/5 border border-white/10 rounded-2xl px-5 py-3.5 text-sm text-white focus:outline-none focus:border-green-500/50 transition-all placeholder:text-gray-600"/>
                                    <button onClick={confirmEditPlaylist} disabled={!modalInput.trim()} className="w-full px-4 py-3.5 rounded-2xl bg-white text-black font-black text-sm hover:scale-[1.02] active:scale-[0.98] transition-all disabled:opacity-50">
                                        SAVE CHANGES
                                    </button>
                                </div>)}

                            {modal.type === 'delete_playlist' && (<div className="space-y-6">
                                    <div className="size-14 bg-red-500/10 rounded-2xl flex items-center justify-center mx-auto text-red-500">
                                        <AlertCircle className="size-7"/>
                                    </div>
                                    <div className="text-center">
                                        <h3 className="text-xl font-bold text-white mb-2">Delete Playlist?</h3>
                                        <p className="text-gray-400 text-sm leading-relaxed">
                                            Are you sure you want to delete "
                                            <span className="text-white font-medium">{modal.data?.name}</span>"? This action cannot be
                                            undone.
                                        </p>
                                    </div>
                                    <div className="flex gap-3">
                                        <button onClick={() => setModal({ type: null })} className="flex-1 px-4 py-3 rounded-xl bg-white/5 text-gray-300 font-bold text-sm hover:bg-white/10 transition-colors">
                                            Cancel
                                        </button>
                                        <button onClick={confirmDeletePlaylist} className="flex-1 px-4 py-3 rounded-xl bg-red-500 text-white font-bold text-sm hover:bg-red-600 transition-colors">
                                            Delete
                                        </button>
                                    </div>
                                </div>)}
                        </motion.div>
                    </div>)}
            </AnimatePresence>
        </div>);
}
function TrackList({ tracks, onPlay, onNavigate, renderRight, onReorder, downloadedIds, refreshDownloads, onDeleteOffline, currentTrackId, activePlaylistId, listPlaylistId, isPlaying, setIsPlaying, onRemove, removeTitle = 'Remove', }: {
    tracks: Track[];
    onPlay: (t: Track) => void;
    onNavigate: (t: Track) => void;
    renderRight?: React.ReactNode;
    onReorder?: (index: number, dir: 'up' | 'down') => void;
    downloadedIds: Set<string>;
    refreshDownloads: () => void;
    onDeleteOffline: (t: Track) => void;
    currentTrackId?: string;
    activePlaylistId?: string | null;
    listPlaylistId?: string;
    isPlaying?: boolean;
    setIsPlaying?: (p: boolean) => void;
    onRemove?: (trackId: string) => void;
    removeTitle?: string;
}) {
    const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
    const isCurrentTrack = (tid: string) => tid === currentTrackId && activePlaylistId === listPlaylistId;
    const handleDownload = async (e: React.MouseEvent, t: Track) => {
        e.stopPropagation();
        if (downloadingIds.has(t.id))
            return;
        if (downloadedIds.has(t.id)) {
            onDeleteOffline(t);
            return;
        }
        setDownloadingIds((prev) => new Set(prev).add(t.id));
        try {
            await downloadTrackOffline(t);
            refreshDownloads();
        }
        catch (err) {
            console.error('Download failed:', err);
        }
        setDownloadingIds((prev) => {
            const next = new Set(prev);
            next.delete(t.id);
            return next;
        });
    };
    return (<div className="flex flex-col gap-0.5">
            {tracks.map((t, i) => (<div key={t.id} className="flex items-center gap-4 px-3 py-2.5 rounded-lg hover:bg-white/5 transition-all cursor-pointer group" onClick={() => onNavigate(t)}>
                    <span className="w-5 text-gray-600 font-mono text-xs text-right shrink-0">{i + 1}</span>
                    <img src={t.imageUrl} className="size-10 rounded-lg object-cover shrink-0" alt={t.name}/>
                    <div className="flex-1 min-w-0">
                        <p className={`font-semibold text-sm truncate ${currentTrackId === t.id && activePlaylistId === listPlaylistId ? 'text-blue-400' : 'text-white'}`}>
                            {t.name}
                        </p>
                        <p className="text-gray-500 text-xs truncate">{t.artist}</p>
                    </div>
                    {onReorder && (<div className="flex flex-col opacity-0 group-hover:opacity-100 transition-opacity mr-2">
                            <button onClick={(e) => {
                    e.stopPropagation();
                    onReorder(i, 'up');
                }} className="p-0.5 text-gray-500 hover:text-white" disabled={i === 0}>
                                <ArrowUp className="size-3"/>
                            </button>
                            <button onClick={(e) => {
                    e.stopPropagation();
                    onReorder(i, 'down');
                }} className="p-0.5 text-gray-500 hover:text-white" disabled={i === tracks.length - 1}>
                                <ArrowDown className="size-3"/>
                            </button>
                        </div>)}
                    <button onClick={(e) => handleDownload(e, t)} disabled={downloadingIds.has(t.id)} className={cn('size-7 rounded-full flex items-center justify-center transition-colors shrink-0', downloadedIds.has(t.id)
                ? 'text-green-500 bg-green-500/10 hover:bg-red-500/20 hover:text-red-500'
                : downloadingIds.has(t.id)
                    ? 'text-green-500 animate-pulse bg-green-500/10'
                    : 'bg-white/0 group-hover:bg-white/10 text-gray-400 group-hover:text-white')} title={downloadedIds.has(t.id) ? 'Delete Offline Track' : 'Make Offline'}>
                        {downloadedIds.has(t.id) ? <Check className="size-3"/> : <Download className="size-3"/>}
                    </button>
                    {onRemove && (<button onClick={(e) => {
                    e.stopPropagation();
                    onRemove(t.id);
                }} className="size-7 rounded-full flex items-center justify-center text-red-500 hover:text-red-400 hover:bg-red-500/10 transition-colors shrink-0" title={removeTitle}>
                            <X className="size-3.5"/>
                        </button>)}
                    <button onClick={(e) => {
                e.stopPropagation();
                if (isCurrentTrack(t.id))
                    setIsPlaying?.(!isPlaying);
                else
                    onPlay(t);
            }} className="size-7 bg-white/0 group-hover:bg-white/10 rounded-full flex items-center justify-center transition-colors shrink-0">
                        {isCurrentTrack(t.id) && isPlaying ? (<Pause className="size-3 text-blue-400 fill-current"/>) : (<Play className={`size-3 ${isCurrentTrack(t.id) ? 'text-blue-400 fill-current' : 'text-gray-400 group-hover:text-white fill-current'} ml-0.5`}/>)}
                    </button>
                    {renderRight}
                </div>))}
        </div>);
}
function LikedPage({ likedTracks, setLikedTracks, onPlay, navigate, downloadedIds, refreshDownloads, onDeleteOffline, currentTrackId, activePlaylistId, isPlaying, setIsPlaying, }: {
    likedTracks: Track[];
    setLikedTracks: any;
    onPlay: (t: Track, pid: string) => void;
    navigate: ReturnType<typeof useNavigate>;
    downloadedIds: Set<string>;
    refreshDownloads: () => void;
    onDeleteOffline: (t: Track) => void;
    currentTrackId?: string;
    activePlaylistId?: string | null;
    isPlaying: boolean;
    setIsPlaying: (p: boolean) => void;
}) {
    const handleReorder = async (idx: number, dir: 'up' | 'down') => {
        const target = dir === 'up' ? idx - 1 : idx + 1;
        if (target < 0 || target >= likedTracks.length)
            return;
        const newTracks = [...likedTracks];
        [newTracks[idx], newTracks[target]] = [newTracks[target], newTracks[idx]];
        setLikedTracks(newTracks);
        await updateLikedTracksOrder(newTracks);
    };
    return (<div className="py-6">
            <div className="flex items-end justify-between mb-8">
                <div>
                    <p className="text-xs text-gray-600 uppercase tracking-widest font-bold mb-1">Playlist</p>
                    <h1 className="text-4xl font-black tracking-tighter">Liked Songs</h1>
                    <p className="text-gray-500 text-sm mt-2">{likedTracks.length} songs</p>
                </div>
                {likedTracks.length > 0 && (<button onClick={() => {
                if (activePlaylistId === 'liked')
                    setIsPlaying(!isPlaying);
                else {
                    onPlay(likedTracks[0], 'liked');
                    navigate(`/music/${likedTracks[0].id}`, { state: { track: likedTracks[0] } });
                }
            }} className="flex items-center gap-2 px-5 py-2.5 bg-white text-black rounded-full text-sm font-bold hover:scale-105 active:scale-95 transition-transform">
                        {activePlaylistId === 'liked' && isPlaying ? (<>
                                <Pause className="size-4 fill-current"/> Pause
                            </>) : (<>
                                <Play className="size-4 fill-current ml-0.5"/> Play All
                            </>)}
                    </button>)}
            </div>
            {likedTracks.length === 0 ? (<p className="text-gray-600 text-sm">No liked songs yet.</p>) : (<TrackList tracks={likedTracks} onPlay={(t) => onPlay(t, 'liked')} onNavigate={(t) => {
                onPlay(t, 'liked');
                navigate(`/music/${t.id}`, { state: { track: t } });
            }} renderRight={<Heart className="size-3.5 text-green-500 fill-current shrink-0"/>} onReorder={handleReorder} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={onDeleteOffline} currentTrackId={currentTrackId} activePlaylistId={activePlaylistId} listPlaylistId="liked" isPlaying={isPlaying} setIsPlaying={setIsPlaying} onRemove={async (trackId) => {
                const track = likedTracks.find((t) => t.id === trackId);
                if (!track)
                    return;
                await toggleLike(track);
                setLikedTracks((prev: Track[]) => prev.filter((t) => t.id !== trackId));
            }} removeTitle="Remove from Liked Songs"/>)}
        </div>);
}
function PlaylistPage({ playlists, setPlaylists, onPlay, activePath, navigate, downloadedIds, refreshDownloads, onDeleteOffline, onEditPlaylist, onDeletePlaylist, currentTrackId, activePlaylistId, isPlaying, setIsPlaying, }: {
    playlists: any[];
    setPlaylists: any;
    onPlay: (t: Track, pid: string) => void;
    activePath: string;
    navigate: ReturnType<typeof useNavigate>;
    downloadedIds: Set<string>;
    refreshDownloads: () => void;
    onDeleteOffline: (t: Track) => void;
    onEditPlaylist: (pl: any) => void;
    onDeletePlaylist: (pl: any) => void;
    currentTrackId?: string;
    activePlaylistId?: string | null;
    isPlaying: boolean;
    setIsPlaying: (p: boolean) => void;
}) {
    const { id: playlistId } = useParams<{
        id: string;
    }>();
    const pl = playlists.find((p) => p.id === playlistId);
    const [showOptions, setShowOptions] = useState(false);
    const handleReorder = async (idx: number, dir: 'up' | 'down') => {
        if (!pl)
            return;
        const target = dir === 'up' ? idx - 1 : idx + 1;
        if (target < 0 || target >= pl.tracks.length)
            return;
        const newTracks = [...pl.tracks];
        [newTracks[idx], newTracks[target]] = [newTracks[target], newTracks[idx]];
        const newPl = { ...pl, tracks: newTracks };
        await savePlaylist(newPl);
        const updated = await getPlaylists();
        setPlaylists(updated);
    };
    if (!pl)
        return <p className="text-gray-600 text-sm py-8">Playlist not found.</p>;
    return (<div className="py-6">
            <button onClick={() => navigate('/playlists')} className="flex items-center gap-2 text-xs font-bold text-gray-500 hover:text-white transition-colors mb-6 group">
                <ChevronLeft className="size-4 group-hover:-translate-x-1 transition-transform"/> Back to Playlists
            </button>

            <div className="flex items-end justify-between mb-8">
                <div className="flex-1">
                    <p className="text-xs text-gray-600 uppercase tracking-widest font-bold mb-1">Playlist</p>
                    <div className="flex items-center gap-4 group/title">
                        <h1 className="text-4xl font-black tracking-tighter">{pl.name}</h1>
                        <div className="relative">
                            <button onClick={() => setShowOptions(!showOptions)} className="p-2 text-gray-600 hover:text-white hover:bg-white/5 rounded-full transition-all">
                                <MoreVertical className="size-5"/>
                            </button>
                            {showOptions && (<>
                                    <div className="fixed inset-0 z-10" onClick={() => setShowOptions(false)}/>
                                    <div className="absolute top-full left-0 mt-2 w-48 bg-bg-card border border-white/10 rounded-xl shadow-2xl z-20 overflow-hidden py-1">
                                        <button onClick={() => {
                onEditPlaylist(pl);
                setShowOptions(false);
            }} className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-gray-300 hover:text-white hover:bg-white/5 transition-colors">
                                            <Edit className="size-4"/> Rename
                                        </button>
                                        <button onClick={() => {
                onDeletePlaylist(pl);
                setShowOptions(false);
            }} className="w-full flex items-center gap-3 px-4 py-2.5 text-sm text-red-400 hover:text-red-300 hover:bg-red-500/5 transition-colors">
                                            <Trash2 className="size-4"/> Delete
                                        </button>
                                    </div>
                                </>)}
                        </div>
                    </div>
                    <p className="text-gray-500 text-sm mt-3">{pl.tracks.length} songs</p>
                </div>
                {pl.tracks.length > 0 && (<button onClick={() => {
                if (activePlaylistId === playlistId)
                    setIsPlaying(!isPlaying);
                else {
                    onPlay(pl.tracks[0], playlistId!);
                    navigate(`/music/${pl.tracks[0].id}`, { state: { track: pl.tracks[0] } });
                }
            }} className="flex items-center gap-2 px-5 py-2.5 bg-white text-black rounded-full text-sm font-bold hover:scale-105 active:scale-95 transition-transform">
                        {activePlaylistId === playlistId && isPlaying ? (<>
                                <Pause className="size-4 fill-current"/> Pause
                            </>) : (<>
                                <Play className="size-4 fill-current ml-0.5"/> Play All
                            </>)}
                    </button>)}
            </div>
            {pl.tracks.length === 0 ? (<p className="text-gray-600 text-sm">This playlist is empty.</p>) : (<TrackList tracks={pl.tracks} onPlay={(t) => onPlay(t, playlistId!)} onNavigate={(t) => {
                onPlay(t, playlistId!);
                navigate(`/music/${t.id}`, { state: { track: t } });
            }} onReorder={handleReorder} downloadedIds={downloadedIds} refreshDownloads={refreshDownloads} onDeleteOffline={onDeleteOffline} currentTrackId={currentTrackId} activePlaylistId={activePlaylistId} listPlaylistId={playlistId} isPlaying={isPlaying} setIsPlaying={setIsPlaying} onRemove={async (trackId) => {
                if (!playlistId)
                    return;
                await removeFromPlaylist(playlistId, trackId);
                setPlaylists(await getPlaylists());
            }} removeTitle="Remove from playlist"/>)}
        </div>);
}
