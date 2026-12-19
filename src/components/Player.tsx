import React, { useRef, useState, useEffect, useCallback } from 'react';
import { listen } from '@tauri-apps/api/event';
import { invoke } from '@tauri-apps/api/core';
import { Shuffle, SkipBack, Pause, Play, SkipForward, Volume2, Heart, Repeat, Repeat1, Plus, Check, Square, Download, ListMusic, ThumbsDown, Radio } from 'lucide-react';
import { Track } from '../types';
import { getPlaylists, addToPlaylist, removeFromPlaylist, savePlaylist, addToHistory, getDownloadedTrackAudio, recordPlayEvent } from '../db';
import { cn } from '../utils/cn';
import { Link } from 'react-router-dom';
import { downloadTrackOffline } from '../utils/download';
import { X, Search } from 'lucide-react';
import axios, { host, handleCoverError } from '../utils/axios';
interface PlayerProps {
    currentTrack: Track | null;
    isPlaying: boolean;
    setIsPlaying: (p: boolean) => void;
    volume: number;
    setVolume: (v: number) => void;
    shuffle: boolean;
    setShuffle: (s: boolean) => void;
    surround: boolean;
    setSurround: (s: boolean) => void;
    onNext: () => void;
    onPrev: () => void;
    onTimeUpdateGlobal?: (time: number) => void;
    repeat: 'none' | 'one' | 'all';
    setRepeat: (r: 'none' | 'one' | 'all') => void;
    isLiked: boolean;
    onToggleLike: (t: Track) => void;
    isDisliked?: boolean;
    onToggleDislike?: (t: Track) => void;
    onAddToPlaylist: (t: Track) => void;
    downloadedIds: Set<string>;
    refreshDownloads: () => void;
    onDeleteOffline: (t: Track) => void;
    onTrackStart?: () => void;
    initialTime?: number;
    forcePlayToken?: number;
    playlists: any[];
    refreshPlaylists: () => void;
    queue?: {
        tracks: Track[];
        index: number;
        suggested?: string[];
    };
    onJumpToQueue?: (index: number) => void;
    autoplay?: boolean;
    onToggleAutoplay?: () => void;
}
const Hint: React.FC<{
    label: string;
    children: React.ReactNode;
}> = ({ label, children }) => (<span className="relative inline-flex group/hint">
        {children}
        <span className="pointer-events-none absolute bottom-full left-1/2 z-[70] mb-2 -translate-x-1/2 whitespace-nowrap rounded-md border border-white/10 bg-black/90 px-2 py-1 text-[10px] font-semibold text-white opacity-0 shadow-lg transition-opacity duration-150 group-hover/hint:opacity-100">
            {label}
        </span>
    </span>);
export const Player = React.memo(({ currentTrack, isPlaying, setIsPlaying, volume, setVolume, shuffle, setShuffle, surround, setSurround, onNext, onPrev, onTimeUpdateGlobal, repeat, setRepeat, isLiked, onToggleLike, isDisliked, onToggleDislike, onAddToPlaylist, downloadedIds, refreshDownloads, onDeleteOffline, onTrackStart, initialTime, forcePlayToken, playlists, refreshPlaylists, queue, onJumpToQueue, autoplay, onToggleAutoplay }: PlayerProps) => {
    const audioRef = useRef<HTMLAudioElement | null>(null);
    const progressBarRef = useRef<HTMLDivElement>(null);
    const currentTimeTextRef = useRef<HTMLSpanElement>(null);
    const durationTextRef = useRef<HTMLSpanElement>(null);
    const seekInputRef = useRef<HTMLInputElement>(null);
    const onTimeUpdateGlobalRef = useRef(onTimeUpdateGlobal);
    onTimeUpdateGlobalRef.current = onTimeUpdateGlobal;
    const initialTimeApplied = useRef(false);
    const [isEditingTime, setIsEditingTime] = useState(false);
    const [editTimeValue, setEditTimeValue] = useState('');
    const [isEnded, setIsEnded] = useState(false);
    const [isDragging, setIsDragging] = useState(false);
    const [isDownloading, setIsDownloading] = useState(false);
    const lastLoggedTrackId = useRef<string | null>(null);
    const failedTracksRef = useRef<Set<string>>(new Set());
    const retryRef = useRef<{
        id: string;
        attempts: number;
        timer: any;
    }>({ id: '', attempts: 0, timer: null });
    const lastErrorHandledAtRef = useRef(0);
    const currentTrackRef = useRef<Track | null>(currentTrack);
    currentTrackRef.current = currentTrack;
    const [reconnecting, setReconnecting] = useState<string | null>(null);
    const [updatePrompt, setUpdatePrompt] = useState<{
        message: string;
        onAccept: () => void;
    } | null>(null);
    const updatePromptRef = useRef(false);
    const [showPlaylistAdd, setShowPlaylistAdd] = useState(false);
    const [playlistSearch, setPlaylistSearch] = useState('');
    const [showQueue, setShowQueue] = useState(false);
    const handleAddToPlaylistInstant = async (playlist: any) => {
        if (!currentTrack)
            return;
        await addToPlaylist(playlist.id, currentTrack);
        setShowPlaylistAdd(false);
        refreshPlaylists();
    };
    const handleRemoveFromPlaylistInstant = async (playlist: any) => {
        if (!currentTrack)
            return;
        await removeFromPlaylist(playlist.id, currentTrack.id);
        setShowPlaylistAdd(false);
        refreshPlaylists();
    };
    const handleCreateAndAdd = async () => {
        if (!currentTrack || !playlistSearch.trim())
            return;
        const newPl = {
            id: Date.now().toString(),
            name: playlistSearch.trim(),
            tracks: [currentTrack]
        };
        await savePlaylist(newPl);
        setShowPlaylistAdd(false);
        setPlaylistSearch('');
        refreshPlaylists();
    };
    const filteredPlaylists = playlists.filter(p => p.name.toLowerCase().includes(playlistSearch.toLowerCase()));
    const handleDownload = async () => {
        if (!currentTrack || isDownloading)
            return;
        if (downloadedIds.has(currentTrack.id)) {
            onDeleteOffline(currentTrack);
            return;
        }
        setIsDownloading(true);
        try {
            await downloadTrackOffline(currentTrack);
            refreshDownloads();
        }
        catch (e: any) {
            console.error('Failed to make track offline:', e?.message ?? e);
        }
        setIsDownloading(false);
    };
    const audioContextRef = useRef<AudioContext | null>(null);
    const sourceRef = useRef<MediaElementAudioSourceNode | null>(null);
    const pannerRef = useRef<StereoPannerNode | null>(null);
    const [resolvedSrc, setResolvedSrc] = useState<string>('');
    useEffect(() => {
        let url: string | null = null;
        let cancelled = false;
        const resolve = async () => {
            if (!currentTrack) {
                setResolvedSrc('');
                return;
            }
            if (downloadedIds.has(currentTrack.id)) {
                const base64 = await getDownloadedTrackAudio(currentTrack.id);
                if (cancelled)
                    return;
                if (base64) {
                    const blob = await (await fetch(`data:audio/mpeg;base64,${base64}`)).blob();
                    if (cancelled)
                        return;
                    url = URL.createObjectURL(blob);
                    setResolvedSrc(url);
                    return;
                }
            }
            if (cancelled)
                return;
            const preview = currentTrack.previewUrl
                || (currentTrack.id ? `${host}/api/stream/${currentTrack.id}` : '');
            setResolvedSrc(preview);
        };
        resolve();
        return () => { cancelled = true; if (url)
            URL.revokeObjectURL(url); };
    }, [currentTrack?.id]);
    const formatTime = (seconds: number) => {
        if (isNaN(seconds))
            return '0:00';
        const m = Math.floor(seconds / 60);
        const s = Math.floor(seconds % 60);
        return `${m}:${s.toString().padStart(2, '0')}`;
    };
    const pendingSeekRef = useRef<number>(0);
    const pendingHistoryTrackRef = useRef<Track | null>(null);
    const maxListenedRef = useRef(0);
    useEffect(() => {
        if (!currentTrack) {
            lastLoggedTrackId.current = null;
            return;
        }
        setIsEnded(false);
        retryRef.current.id = '';
        retryRef.current.attempts = 0;
        lastErrorHandledAtRef.current = 0;
        if (retryRef.current.timer) {
            clearTimeout(retryRef.current.timer);
            retryRef.current.timer = null;
        }
        setReconnecting(null);
        if (!initialTimeApplied.current && initialTime && initialTime > 0) {
            pendingSeekRef.current = initialTime;
        }
        else {
            pendingSeekRef.current = 0;
        }
        initialTimeApplied.current = true;
        if (currentTrack.id !== lastLoggedTrackId.current) {
            lastLoggedTrackId.current = currentTrack.id;
            pendingHistoryTrackRef.current = currentTrack;
        }
    }, [currentTrack?.id, initialTime]);
    useEffect(() => {
        const track = currentTrack;
        if (!track)
            return;
        maxListenedRef.current = 0;
        return () => {
            const listened = maxListenedRef.current;
            if (listened < 5 || !track.duration)
                return;
            const ratio = listened / track.duration;
            const event = ratio >= 0.85 ? 'complete' : listened >= 20 ? 'play' : 'skip';
            recordPlayEvent(track, event, listened, 'player');
        };
    }, [currentTrack?.id]);
    const playbackFailureRef = useRef<((reason: string) => void) | null>(null);
    const clearReconnecting = useCallback(() => {
        if (retryRef.current.timer) {
            clearTimeout(retryRef.current.timer);
            retryRef.current.timer = null;
        }
        retryRef.current.attempts = 0;
        setReconnecting(null);
    }, []);
    const resumeAndPlay = useCallback(async (seekTo?: number) => {
        const audio = audioRef.current;
        if (!audio)
            return;
        try {
            if (!audioContextRef.current) {
                audioContextRef.current = new AudioContext();
                sourceRef.current = audioContextRef.current.createMediaElementSource(audio);
                pannerRef.current = audioContextRef.current.createStereoPanner();
                sourceRef.current.connect(pannerRef.current);
                pannerRef.current.connect(audioContextRef.current.destination);
            }
            if (audioContextRef.current.state === 'suspended') {
                await audioContextRef.current.resume();
            }
            if (seekTo !== undefined) {
                audio.currentTime = seekTo;
            }
            await audio.play();
            setIsPlaying(true);
            clearReconnecting();
        }
        catch (err: any) {
            const mediaError = audio.error;
            console.error('[Player] resumeAndPlay failed:', {
                name: err?.name,
                message: err?.message,
                code: err?.code,
                mediaErrorCode: mediaError?.code,
                mediaErrorMessage: mediaError?.message,
                src: audio.currentSrc || audio.src,
            });
            setIsPlaying(false);
            const isMediaFailure = err?.name === 'NotSupportedError' ||
                err?.name === 'MediaError' ||
                mediaError?.code === 4 ||
                mediaError?.code === 3;
            if (isMediaFailure) {
                playbackFailureRef.current?.('play() rejected: ' + (err?.name || 'unknown'));
            }
        }
    }, [setIsPlaying]);
    const isPlayingRef = useRef(isPlaying);
    isPlayingRef.current = isPlaying;
    useEffect(() => {
        if (!resolvedSrc || !audioRef.current)
            return;
        audioRef.current.load();
        const seekTime = pendingSeekRef.current;
        pendingSeekRef.current = 0;
        if (seekTime > 0) {
            audioRef.current.addEventListener('canplay', () => {
                resumeAndPlay(seekTime);
            }, { once: true });
        }
        else {
            resumeAndPlay();
        }
        if (pendingHistoryTrackRef.current) {
            const t = pendingHistoryTrackRef.current;
            pendingHistoryTrackRef.current = null;
            addToHistory(t).then(() => onTrackStart?.());
        }
    }, [resolvedSrc]);
    useEffect(() => {
        if (!forcePlayToken)
            return;
        setIsEnded(false);
        resumeAndPlay(0);
    }, [forcePlayToken]);
    useEffect(() => {
        const audio = audioRef.current;
        if (!audio)
            return;
        if (isPlaying) {
            resumeAndPlay();
        }
        else {
            audio.pause();
        }
    }, [isPlaying]);
    useEffect(() => {
        const panner = pannerRef.current;
        const ctx = audioContextRef.current;
        if (!panner || !ctx)
            return;
        if (surround) {
            let frame: number;
            const oscillate = () => {
                panner.pan.value = Math.sin(ctx.currentTime * 0.4) * 0.6;
                frame = requestAnimationFrame(oscillate);
            };
            oscillate();
            return () => cancelAnimationFrame(frame);
        }
        else {
            panner.pan.setTargetAtTime(0, ctx.currentTime, 0.3);
        }
    }, [surround]);
    useEffect(() => {
        return () => {
            audioContextRef.current?.close();
        };
    }, []);
    const onTimeUpdate = useCallback(() => {
        const audio = audioRef.current;
        if (!audio || !audio.duration || isDragging)
            return;
        maxListenedRef.current = Math.max(maxListenedRef.current, audio.currentTime);
        const progress = (audio.currentTime / audio.duration) * 100;
        if (progressBarRef.current) {
            progressBarRef.current.style.width = `${progress}%`;
        }
        if (seekInputRef.current) {
            seekInputRef.current.value = progress.toString();
        }
        if (currentTimeTextRef.current && !isEditingTime) {
            currentTimeTextRef.current.textContent = formatTime(audio.currentTime);
        }
        if (durationTextRef.current) {
            durationTextRef.current.textContent = formatTime(audio.duration);
        }
        onTimeUpdateGlobalRef.current?.(audio.currentTime);
    }, [isEditingTime, isDragging]);
    const handleEnded = () => {
        if (repeat === 'one') {
            setRepeat('none');
            resumeAndPlay(0);
            return;
        }
        setIsEnded(true);
        setIsPlaying(false);
        onNext();
    };
    const runYtdlpUpdate = useCallback(async () => {
        try {
            const res = await axios.post('/api/ytdlp/update', {});
            console.log('[Player] yt-dlp update:', res?.data?.success ? 'success' : 'failed', res?.data?.output || '');
        }
        catch (e) {
            console.error('[Player] yt-dlp update failed:', e);
        }
    }, []);
    const scheduleRetry = useCallback((trackId: string) => {
        const retry = retryRef.current;
        if (retry.id !== trackId) {
            retry.id = trackId;
            retry.attempts = 0;
        }
        retry.attempts += 1;
        const delay = Math.min(15000, 1200 * Math.pow(2, retry.attempts - 1));
        setReconnecting(`Reconnecting… (attempt ${retry.attempts})`);
        if (retry.timer)
            clearTimeout(retry.timer);
        retry.timer = setTimeout(() => {
            const audio = audioRef.current;
            if (!audio)
                return;
            audio.load();
            resumeAndPlay();
        }, delay);
    }, [resumeAndPlay]);
    const statusAbortRef = useRef<AbortController | null>(null);
    const handleAudioError = useCallback(async (reason?: string) => {
        const track = currentTrackRef.current;
        if (!track)
            return;
        const now = Date.now();
        if (now - lastErrorHandledAtRef.current < 750)
            return;
        lastErrorHandledAtRef.current = now;
        const audio = audioRef.current;
        const mediaError = audio?.error;
        console.error('[PLAYER_AUDIO_ERROR]', {
            id: track.id,
            track: track.name,
            reason: reason || 'media element error',
            code: mediaError?.code,
            message: mediaError?.message,
            src: audio?.currentSrc || audio?.src || resolvedSrc,
        });
        let info: any = { status: 'temporary' };
        const statusController = new AbortController();
        statusAbortRef.current?.abort();
        statusAbortRef.current = statusController;
        try {
            const res = await axios.get(`/api/stream-status/${track.id}`, { signal: statusController.signal });
            if (statusController.signal.aborted)
                return;
            info = res?.data || info;
        }
        catch {
            if (statusController.signal.aborted)
                return;
        }
        if (info.status === 'missing') {
            failedTracksRef.current.add(track.id);
            setReconnecting(null);
            setIsEnded(false);
            setIsPlaying(false);
            onNext();
            return;
        }
        const attempts = retryRef.current.id === track.id ? retryRef.current.attempts : 0;
        if (attempts >= 2 && info.updateAvailable && !updatePromptRef.current) {
            updatePromptRef.current = true;
            setUpdatePrompt({
                message: info.updatesDisabled
                    ? `YouTube playback needs a newer yt-dlp (${info.current} → ${info.latest}), but updates are disabled on this machine. May I update it?`
                    : `YouTube playback needs a newer yt-dlp (${info.current} → ${info.latest}). May I update it now?`,
                onAccept: async () => {
                    updatePromptRef.current = false;
                    setUpdatePrompt(null);
                    await runYtdlpUpdate();
                    retryRef.current.attempts = 0;
                    scheduleRetry(track.id);
                },
            });
            return;
        }
        scheduleRetry(track.id);
    }, [onNext, runYtdlpUpdate, scheduleRetry, resolvedSrc]);
    useEffect(() => {
        playbackFailureRef.current = (reason: string) => { handleAudioError(reason); };
        return () => { playbackFailureRef.current = null; };
    }, [handleAudioError]);
    useEffect(() => {
        statusAbortRef.current?.abort();
        statusAbortRef.current = null;
        return () => {
            statusAbortRef.current?.abort();
            statusAbortRef.current = null;
        };
    }, [currentTrack?.id]);
    useEffect(() => {
        let cancelled = false;
        const unsubs: Array<() => void> = [];
        Promise.all([
            listen('taskbar-play-pause', () => {
                handlePlayClick();
            }),
            listen('taskbar-next', () => skipNext()),
            listen('taskbar-prev', () => skipPrev()),
        ])
            .then((fns) => {
            if (cancelled) {
                fns.forEach((fn) => fn());
            }
            else {
                unsubs.push(...fns);
            }
        })
            .catch(() => { });
        return () => {
            cancelled = true;
            unsubs.forEach((fn) => fn());
        };
    }, [onNext, onPrev, isPlaying, isEnded, repeat, setRepeat]);
    useEffect(() => {
        invoke('set_taskbar_playing', { playing: isPlaying }).catch(() => { });
    }, [isPlaying]);
    const togglePlay = () => setIsPlaying(!isPlaying);
    const handleSeek = (e: React.ChangeEvent<HTMLInputElement>) => {
        const val = parseFloat(e.target.value);
        if (progressBarRef.current) {
            progressBarRef.current.style.width = `${val}%`;
        }
        if (audioRef.current && audioRef.current.duration) {
            const newTime = (val / 100) * audioRef.current.duration;
            if (currentTimeTextRef.current)
                currentTimeTextRef.current.textContent = formatTime(newTime);
            if (!isDragging) {
                audioRef.current.currentTime = newTime;
            }
        }
    };
    const handleSeekEnd = (e: React.MouseEvent | React.TouchEvent) => {
        setIsDragging(false);
        const val = parseFloat((e.target as HTMLInputElement).value);
        if (audioRef.current && audioRef.current.duration) {
            audioRef.current.currentTime = (val / 100) * audioRef.current.duration;
        }
    };
    const handleVolume = (e: React.ChangeEvent<HTMLInputElement>) => {
        const val = parseFloat(e.target.value);
        if (audioRef.current) {
            audioRef.current.volume = val / 100;
            setVolume(val);
        }
    };
    const parseTimeToSeconds = (str: string) => {
        const parts = str.split(':').reverse();
        let seconds = 0;
        if (parts[0])
            seconds += parseInt(parts[0]);
        if (parts[1])
            seconds += parseInt(parts[1]) * 60;
        if (parts[2])
            seconds += parseInt(parts[2]) * 3600;
        return seconds;
    };
    const submitTime = () => {
        const seconds = parseTimeToSeconds(editTimeValue);
        if (audioRef.current) {
            const finalTime = Math.min(seconds, audioRef.current.duration || Infinity);
            audioRef.current.currentTime = finalTime;
            if (isEnded && finalTime < audioRef.current.duration) {
                setIsEnded(false);
                setIsPlaying(true);
            }
        }
        setIsEditingTime(false);
    };
    const toggleRepeat = async () => {
        if (repeat === 'none') {
            setRepeat('all');
            if (currentTrack?.id) {
                try {
                    await axios.post(`${host}/api/cache/toggle/${currentTrack.id}`, { enable: false });
                }
                catch { }
            }
        }
        else if (repeat === 'all') {
            setRepeat('one');
            if (currentTrack?.id) {
                try {
                    await axios.post(`${host}/api/cache/toggle/${currentTrack.id}`, { enable: true });
                }
                catch { }
            }
        }
        else {
            setRepeat('none');
            if (currentTrack?.id) {
                try {
                    await axios.post(`${host}/api/cache/toggle/${currentTrack.id}`, { enable: false });
                }
                catch { }
            }
        }
    };
    const skipNext = () => {
        if (repeat !== 'none')
            setRepeat('none');
        onNext();
    };
    const skipPrev = () => {
        if (repeat !== 'none')
            setRepeat('none');
        onPrev();
    };
    const handlePlayClick = () => {
        if (isEnded) {
            setIsEnded(false);
            resumeAndPlay(0);
        }
        else {
            setIsPlaying(!isPlaying);
        }
    };
    return (<div className="w-full bg-gradient-to-t from-black/55 via-black/20 to-transparent px-4 py-2 lg:h-24 lg:px-6 lg:py-0 grid grid-cols-[minmax(0,1fr)_auto] lg:grid-cols-[minmax(0,28%)_minmax(0,1fr)_minmax(0,30%)] items-center gap-x-3 gap-y-1.5 lg:gap-x-6 lg:gap-y-0 z-50 shrink-0">
            <audio ref={audioRef} src={resolvedSrc || undefined} crossOrigin="anonymous" onPlaying={clearReconnecting} onTimeUpdate={onTimeUpdate} onEnded={handleEnded} onError={() => { handleAudioError(); }}/>

            
            <div className="col-start-1 row-start-1 flex items-center gap-2.5 lg:gap-4 min-w-0">
                {currentTrack ? (<>
                        <Link to={`/music/${currentTrack.id}`} state={{ track: currentTrack }} className="size-11 lg:size-14 rounded-md overflow-hidden shadow-xl shrink-0">
                            <img key={currentTrack.id} src={currentTrack.imageUrl} alt={currentTrack.name} className="size-full object-cover" onError={(e) => handleCoverError(e, currentTrack.id)}/>
                        </Link>
                        <div className="flex flex-col min-w-0">
                            <Link to={`/music/${currentTrack.id}`} state={{ track: currentTrack }} className="text-white text-xs lg:text-sm font-bold truncate hover:underline">{currentTrack.name}</Link>
                            <span className="text-gray-400 text-[10px] lg:text-[11px] truncate">{currentTrack.artist}</span>
                            {reconnecting && (<span className="text-amber-400/90 text-[9px] lg:text-[10px] font-semibold truncate animate-pulse">{reconnecting}</span>)}
                        </div>
                        <div className="hidden sm:flex items-center gap-0.5 lg:gap-1 ml-1 lg:ml-2 shrink-0 relative">
                            <Hint label={isLiked ? 'Remove from liked' : 'Like this song'}>
                                <button onClick={() => onToggleLike(currentTrack)} className={cn("transition-colors p-1.5 rounded-full hover:bg-white/5", isLiked ? "text-green-500" : "text-gray-500 hover:text-white")} aria-label={isLiked ? 'Remove from liked' : 'Like this song'}>
                                    <Heart className={cn("size-4", isLiked && "fill-current")}/>
                                </button>
                            </Hint>
                            {onToggleDislike && (<Hint label={isDisliked ? 'Remove dislike' : 'Not interested'}>
                                    <button onClick={() => onToggleDislike(currentTrack)} className={cn("transition-colors p-1.5 rounded-full hover:bg-white/5", isDisliked ? "text-red-400" : "text-gray-500 hover:text-white")} aria-label={isDisliked ? 'Remove dislike' : 'Not interested'}>
                                        <ThumbsDown className={cn("size-4", isDisliked && "fill-current")}/>
                                    </button>
                                </Hint>)}
                            <Hint label="Add to playlist">
                                <button onClick={() => setShowPlaylistAdd(!showPlaylistAdd)} className={cn("transition-colors p-1.5 rounded-full hover:bg-white/5", showPlaylistAdd ? "text-white bg-white/10" : "text-gray-500 hover:text-white")} aria-label="Add to playlist">
                                    <Plus className="size-4"/>
                                </button>
                            </Hint>

                            {showPlaylistAdd && (<>
                                    <div className="fixed inset-0 z-10" onClick={() => setShowPlaylistAdd(false)}/>
                                    <div className="absolute bottom-full left-0 mb-4 w-64 max-w-[calc(100vw-2rem)] bg-bg-surface border border-white/10 rounded-2xl shadow-2xl z-20 overflow-hidden flex flex-col p-3 gap-3 animate-in fade-in slide-in-from-bottom-2">
                                        <div className="relative">
                                            <Search className="absolute left-3 top-1/2 -translate-y-1/2 size-3 text-gray-500"/>
                                            <input autoFocus value={playlistSearch} onChange={e => setPlaylistSearch(e.target.value)} placeholder="Search or create playlist..." className="w-full bg-white/5 border border-white/10 rounded-xl pl-9 pr-3 py-2 text-xs text-white outline-none focus:border-white/20 transition-colors"/>
                                        </div>

                                        <div className="max-h-48 overflow-y-auto custom-scrollbar flex flex-col gap-1">
                                            {filteredPlaylists.map(p => {
                    const isInPlaylist = !!currentTrack && Array.isArray(p.tracks) && p.tracks.some((t: any) => t.id === currentTrack.id);
                    return (<button key={p.id} onClick={() => isInPlaylist ? handleRemoveFromPlaylistInstant(p) : handleAddToPlaylistInstant(p)} className={cn("flex items-center justify-between px-3 py-2 rounded-lg transition-colors text-left group", isInPlaylist
                            ? "bg-green-500/10 hover:bg-green-500/15 ring-1 ring-inset ring-green-500/15"
                            : "hover:bg-white/5")}>
                                                        <span className={cn("text-xs truncate transition-colors", isInPlaylist ? "text-green-200/90 group-hover:text-green-100" : "text-gray-300 group-hover:text-white")}>{p.name}</span>
                                                        {isInPlaylist ? (<X className="size-3 text-red-400/90 group-hover:text-red-300 shrink-0"/>) : (<Plus className="size-3 text-gray-600 group-hover:text-white shrink-0"/>)}
                                                    </button>);
                })}

                                            {playlistSearch.trim() && !playlists.find(p => p.name.toLowerCase() === playlistSearch.toLowerCase()) && (<button onClick={handleCreateAndAdd} className="flex items-center gap-2 px-3 py-2 rounded-lg bg-white/5 hover:bg-white/10 transition-colors text-left mt-1">
                                                    <Plus className="size-3 text-green-500"/>
                                                    <span className="text-xs text-white font-bold">Create "{playlistSearch}"</span>
                                                </button>)}

                                            {playlists.length === 0 && !playlistSearch && (<span className="p-3 text-[10px] text-gray-600 text-center italic">No playlists yet</span>)}
                                        </div>
                                    </div>
                                </>)}
                        </div>
                    </>) : <div className="size-11 lg:size-14 bg-white/5 rounded-md"/>}
            </div>

            
            <div className="col-span-2 row-start-2 flex flex-col items-center gap-2 w-full min-w-0 lg:col-span-1 lg:col-start-2 lg:row-start-1">
                <div className="flex items-center justify-between lg:justify-center gap-1 sm:gap-3 lg:gap-6 w-full max-w-sm mx-auto lg:max-w-none px-1 sm:px-2 lg:px-0">
                    <Hint label={shuffle ? 'Turn shuffle off' : 'Shuffle the queue'}>
                        <button onClick={() => setShuffle(!shuffle)} className={cn("transition-colors", shuffle ? "text-green-500" : "text-gray-500 hover:text-white")} aria-label={shuffle ? 'Turn shuffle off' : 'Shuffle the queue'}><Shuffle className="size-4"/></button>
                    </Hint>
                    <Hint label="Previous track">
                        <button onClick={() => {
            if (repeat !== 'none')
                setRepeat('none');
            const audio = audioRef.current;
            if (audio && audio.currentTime > 3)
                audio.currentTime = 0;
            else
                onPrev();
        }} className="text-gray-400 hover:text-white transition-colors" aria-label="Previous track"><SkipBack className="size-5 fill-current"/></button>
                    </Hint>
                    <Hint label={isEnded ? 'Restart track' : isPlaying ? 'Pause music' : 'Play music'}>
                        <button onClick={handlePlayClick} className="size-9 bg-white rounded-full flex items-center justify-center hover:scale-105 active:scale-95 transition-all" aria-label={isEnded ? 'Restart track' : isPlaying ? 'Pause music' : 'Play music'}>
                            {isEnded ? <Square className="text-black size-4 fill-current"/> : (isPlaying ? <Pause className="text-black size-5 fill-current"/> : <Play className="text-black size-5 fill-current ml-0.5"/>)}
                        </button>
                    </Hint>
                    <Hint label="Next track">
                        <button onClick={() => skipNext()} className="text-gray-400 hover:text-white transition-colors" aria-label="Next track"><SkipForward className="size-5 fill-current"/></button>
                    </Hint>
                    <Hint label={repeat === 'one' ? 'Repeat this track once' : repeat === 'all' ? 'Repeat queue always' : 'Queue loop off'}>
                        <button onClick={toggleRepeat} className={cn("transition-colors relative", repeat !== 'none' ? "text-green-500" : "text-gray-500 hover:text-white")} aria-label={repeat === 'one' ? 'Repeat this track once' : repeat === 'all' ? 'Repeat queue always' : 'Queue loop off'}>
                            {repeat === 'one' ? <Repeat1 className="size-4"/> : <Repeat className="size-4"/>}
                            {repeat !== 'none' && <div className="absolute -bottom-1 left-1/2 -translate-x-1/2 size-1 bg-green-500 rounded-full"/>}
                        </button>
                    </Hint>
                    {onToggleAutoplay && (<Hint label={autoplay ? 'Turn radio off' : 'Start radio mode'}>
                            <button onClick={onToggleAutoplay} className={cn("transition-colors", autoplay ? "text-green-500" : "text-gray-500 hover:text-white")} aria-label={autoplay ? 'Turn radio off' : 'Start radio mode'}><Radio className="size-4"/></button>
                        </Hint>)}
                </div>

                
                <div className="flex items-center gap-2 w-full max-w-md mx-auto lg:max-w-none">
                    {isEditingTime ? (<input autoFocus className="bg-white/10 text-[10px] text-white w-10 text-center font-mono outline-none rounded" value={editTimeValue} onChange={(e) => setEditTimeValue(e.target.value)} onBlur={submitTime} onKeyDown={(e) => e.key === 'Enter' && submitTime()}/>) : (<span ref={currentTimeTextRef} onDoubleClick={() => {
                setIsEditingTime(true);
                setEditTimeValue(formatTime(audioRef.current?.currentTime || 0));
            }} className="text-[10px] text-gray-500 w-10 text-right font-mono cursor-pointer hover:text-white transition-colors">0:00</span>)}
                    <div className="flex-1 relative h-1 bg-white/10 rounded-full group">
                        <div ref={progressBarRef} className="absolute top-0 left-0 bg-green-500 h-full rounded-full transition-[width] duration-75" style={{ width: '0%' }}/>
                        <input ref={seekInputRef} type="range" min="0" max="100" step="0.01" defaultValue="0" onMouseDown={() => setIsDragging(true)} onTouchStart={() => setIsDragging(true)} onMouseUp={handleSeekEnd} onTouchEnd={handleSeekEnd} onChange={handleSeek} className="absolute top-[-4px] left-0 w-full h-[12px] opacity-100 bg-transparent custom-slider appearance-none cursor-pointer z-10"/>
                    </div>
                    <span ref={durationTextRef} className="text-[10px] text-gray-500 w-10 font-mono">0:00</span>
                </div>
            </div>

            
            <div className="col-start-2 row-start-1 flex items-center justify-end gap-2 sm:gap-3 lg:col-start-3 lg:gap-5">
                {currentTrack && queue && queue.tracks.length > 0 && (<div className="relative">
                        <Hint label="Show play queue">
                            <button onClick={() => setShowQueue(v => !v)} className={cn("transition-colors p-1.5 rounded-full hover:bg-white/5", showQueue ? "text-white bg-white/10" : "text-gray-500 hover:text-white")} aria-label="Show play queue">
                                <ListMusic className="size-4"/>
                            </button>
                        </Hint>
                        {showQueue && (<>
                                <div className="fixed inset-0 z-30" onClick={() => setShowQueue(false)}/>
                                <div className="absolute bottom-full right-0 mb-4 w-80 max-w-[calc(100vw-2rem)] max-h-[55vh] bg-bg-surface/95 backdrop-blur-xl border border-white/10 rounded-2xl shadow-2xl z-40 overflow-hidden flex flex-col">
                                    <div className="flex items-center justify-between px-4 py-2.5 border-b border-white/5">
                                        <span className="text-[11px] font-bold uppercase tracking-wider text-gray-400">Queue</span>
                                        <span className="text-[10px] text-gray-600">{queue.tracks.length} tracks</span>
                                    </div>
                                    <div className="overflow-y-auto custom-scrollbar p-1.5">
                                        {queue.tracks.map((t, i) => (<button key={`${t.id}-${i}`} onClick={() => {
                        onJumpToQueue?.(i);
                        setShowQueue(false);
                    }} className={cn("w-full flex items-center gap-2.5 px-2.5 py-2 rounded-lg text-left transition-colors", i === queue.index ? "bg-green-500/10 text-green-400" : "text-gray-300 hover:bg-white/5 hover:text-white")}>
                                                <span className="text-[10px] font-mono text-gray-600 w-4 shrink-0">{i + 1}</span>
                                                <span className="min-w-0 flex-1">
                                                    <span className="block text-xs font-semibold truncate">{t.name}</span>
                                                    <span className="block text-[10px] text-gray-500 truncate">{t.artist}</span>
                                                </span>
                                                {i === queue.index ? (<span className="text-[9px] font-bold uppercase tracking-wider shrink-0">Now</span>) : queue.suggested?.includes(t.id) ? (<span className="text-[9px] font-bold uppercase tracking-wider text-green-500/80 shrink-0">Suggested</span>) : null}
                                            </button>))}
                                    </div>
                                </div>
                            </>)}
                    </div>)}
                {currentTrack && (<Hint label={downloadedIds.has(currentTrack.id) ? 'Delete offline track' : isDownloading ? 'Downloading track offline' : 'Make track offline'}>
                        <button onClick={handleDownload} disabled={isDownloading} className={cn("transition-colors relative", downloadedIds.has(currentTrack.id) ? "text-green-500 hover:text-red-500" : (isDownloading ? "text-green-500 animate-pulse" : "text-gray-500 hover:text-white"))} aria-label={downloadedIds.has(currentTrack.id) ? 'Delete offline track' : 'Make track offline'}>
                            {downloadedIds.has(currentTrack.id) ? <Check className="size-4"/> : <Download className="size-4"/>}
                        </button>
                    </Hint>)}
                <span className="hidden sm:inline-flex">
                    <Hint label={surround ? 'Turn spatial off' : 'Turn spatial on'}>
                        <button onClick={() => setSurround(!surround)} className={cn("px-2 py-0.5 rounded border text-[9px] font-bold tracking-tight transition-all", surround ? "border-green-500 text-green-500 bg-green-500/5 shadow-[0_0_10px_rgba(30,215,96,0.2)]" : "border-white/10 text-gray-500 hover:text-white")} aria-label={surround ? 'Turn spatial off' : 'Turn spatial on'}>SPATIAL</button>
                    </Hint>
                </span>
                <div className="hidden sm:flex items-center gap-2 w-20 md:w-24 lg:w-28 group/vol">
                    <Volume2 className="size-4 text-gray-500 group-hover/vol:text-white transition-colors"/>
                    <div className="flex-1 relative h-1 bg-white/10 rounded-full">
                        <div className="absolute top-0 left-0 bg-white group-hover/vol:bg-green-500 h-full rounded-full" style={{ width: `${volume}%` }}/>
                        <input type="range" min="0" max="100" value={volume} onChange={handleVolume} className="absolute top-0 left-0 w-full h-full opacity-0 cursor-pointer z-10"/>
                    </div>
                </div>
            </div>

            
            {updatePrompt && (<div className="fixed inset-0 z-[60] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4">
                    <div className="w-full max-w-md rounded-2xl bg-[#121212] border border-white/10 shadow-2xl p-6">
                        <h3 className="text-white font-bold text-lg mb-2">Update yt-dlp?</h3>
                        <p className="text-gray-400 text-sm leading-relaxed mb-5">{updatePrompt.message}</p>
                        <div className="flex justify-end gap-3">
                            <button onClick={() => {
                updatePromptRef.current = false;
                setUpdatePrompt(null);
                scheduleRetry(currentTrackRef.current?.id || '');
            }} className="px-4 py-2 rounded-xl text-sm text-gray-300 hover:text-white hover:bg-white/5 transition-colors">Not now</button>
                            <button onClick={() => updatePrompt.onAccept()} className="px-4 py-2 rounded-xl text-sm font-semibold bg-green-500 text-black hover:bg-green-400 transition-colors">Update now</button>
                        </div>
                    </div>
                </div>)}
        </div>);
});
