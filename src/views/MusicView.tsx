import React, { useEffect, useRef, useState, useCallback, useLayoutEffect, useMemo } from 'react';
import { useParams, useLocation } from 'react-router-dom';
import axios, { handleCoverError } from '../utils/axios.ts';
import { Track } from '../types';
import { getDownloadedTrackLyrics } from '../db';
import { getLyrics } from '../utils/lyrics';
import { Music2, Minus, Plus, ChevronDown, Check } from 'lucide-react';
import { cn } from '../utils/cn';
type LyricsMode = 'classic' | 'spotlight';
const MODES: {
    value: LyricsMode;
    label: string;
    hint: string;
}[] = [
    { value: 'classic', label: 'Classic', hint: 'Full lyrics, scrolling' },
    { value: 'spotlight', label: 'Spotlight', hint: 'Active line in focus' },
];
const STORAGE_KEY = 'lyrics_mode';
interface MusicViewProps {
    currentTrack: Track | null;
    currentTimeRef: React.RefObject<number>;
    onPlay?: (t: Track) => void;
}
interface LyricLine {
    time: number;
    text: string;
}
const clamp = (v: number, lo: number, hi: number) => Math.max(lo, Math.min(hi, v));
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const ease = (t: number) => t * t * (3 - 2 * t);
const offsetKey = (id: string) => `vl_lyric_offset_${id}`;
const readLyricOffset = (id: string) => {
    try {
        const stored = localStorage.getItem(offsetKey(id));
        return stored !== null ? parseFloat(stored) || 0 : 0;
    }
    catch {
        return 0;
    }
};
const saveLyricOffset = (id: string, value: number) => {
    try {
        localStorage.setItem(offsetKey(id), String(value));
    }
    catch { }
};
function getOffsetTopInContainer(el: HTMLElement, container: HTMLElement): number {
    let top = 0;
    let node: HTMLElement | null = el;
    while (node && node !== container) {
        top += node.offsetTop;
        node = node.offsetParent as HTMLElement | null;
    }
    return top;
}
function isRapPaced(lyrics: LyricLine[]): boolean {
    if (lyrics.length < 4)
        return false;
    const total = lyrics[lyrics.length - 1].time - lyrics[0].time;
    const avg = total / lyrics.length;
    return avg < 1.8;
}
export const MusicView: React.FC<MusicViewProps> = ({ currentTrack, currentTimeRef, onPlay }) => {
    const { id } = useParams<{
        id: string;
    }>();
    const location = useLocation();
    const routeTrack: Track | null = (location.state?.track as Track | null) ?? null;
    const [realTrack, setRealTrack] = useState<Track | null>(currentTrack ?? routeTrack ?? null);
    const [lyrics, setLyrics] = useState<LyricLine[]>([]);
    const [lyricsLoaded, setLyricsLoaded] = useState(false);
    const [fetching, setFetching] = useState(false);
    const [modeMenuOpen, setModeMenuOpen] = useState(false);
    const [mode, setMode] = useState<LyricsMode>(() => (localStorage.getItem(STORAGE_KEY) as LyricsMode | null) ?? 'classic');
    const [lyricsOffset, setLyricsOffset] = useState<number>(0);
    const offsetInputRef = useRef<HTMLInputElement>(null);
    const rawLyricsRef = useRef<LyricLine[]>([]);
    const [activeIdx, setActiveIdx] = useState(-1);
    const handleModeChange = (m: LyricsMode) => {
        setMode(m);
        setModeMenuOpen(false);
        localStorage.setItem(STORAGE_KEY, m);
        activeIdxRef.current = -1;
        isFirstFrameRef.current = true;
        scrollYRef.current = 0;
        velocityRef.current = 0;
        if (scrollRef.current)
            scrollRef.current.scrollTop = 0;
        setActiveIdx(-1);
    };
    useEffect(() => {
        if (currentTrack) {
            setRealTrack(currentTrack);
            setLyrics([]);
            setLyricsLoaded(false);
            setFetching(false);
        }
    }, [currentTrack]);
    useEffect(() => {
        if (!id)
            return;
        if (currentTrack)
            return;
        if (realTrack)
            return;
        setFetching(true);
        const fetchWithRetry = async (retries = 3) => {
            try {
                const res = await axios.get(`/api/info/${id}`);
                if (res?.data) {
                    setRealTrack(res.data);
                    if (onPlay && currentTrack?.id !== res.data.id)
                        onPlay(res.data);
                }
            }
            catch {
                if (retries > 0)
                    setTimeout(() => fetchWithRetry(retries - 1), 1000);
                else
                    setFetching(false);
            }
        };
        fetchWithRetry();
    }, [id, currentTrack, realTrack, onPlay]);
    const scrollRef = useRef<HTMLDivElement>(null);
    const lineRefs = useRef<(HTMLElement | null)[]>([]);
    const rafRef = useRef<number>(0);
    const scrollYRef = useRef(0);
    const velocityRef = useRef(0);
    const lastFrameRef = useRef<number | null>(null);
    const activeIdxRef = useRef(-1);
    const isFirstFrameRef = useRef(true);
    const modeRef = useRef<LyricsMode>(mode);
    useEffect(() => {
        modeRef.current = mode;
    }, [mode]);
    const applyClassicStyles = useCallback((idx: number) => {
        lineRefs.current.forEach((el, i) => {
            if (!el)
                return;
            if (i === idx) {
                el.style.opacity = '1';
                el.style.transform = 'scale(1.03)';
            }
            else if (i < idx) {
                el.style.opacity = '0.08';
                el.style.transform = 'scale(1)';
            }
            else {
                el.style.opacity = '0.28';
                el.style.transform = 'scale(1)';
            }
        });
    }, []);
    const getScrollTarget = useCallback((idx: number): number | null => {
        const container = scrollRef.current;
        const el = lineRefs.current[idx];
        if (!container || !el)
            return null;
        const top = getOffsetTopInContainer(el as HTMLElement, container);
        const anchor = window.matchMedia('(max-width: 1023px)').matches ? 0.3 : 0.5;
        return top - container.clientHeight * anchor + (el as HTMLElement).offsetHeight / 2;
    }, []);
    useEffect(() => {
        if (!realTrack?.id)
            return;
        setLyricsOffset(readLyricOffset(realTrack.id));
        rawLyricsRef.current = [];
        setLyrics([]);
        setLyricsLoaded(false);
        setActiveIdx(-1);
        activeIdxRef.current = -1;
        isFirstFrameRef.current = true;
        scrollYRef.current = 0;
        velocityRef.current = 0;
        if (scrollRef.current)
            scrollRef.current.scrollTop = 0;
        const controller = new AbortController();
        let disposed = false;
        const load = async () => {
            try {
                let synced: string | null = null;
                let apiDuration = 0;
                // A local DB hiccup (e.g. "database is locked" right after launch)
                // must never skip the server lookup.
                let local: any = null;
                try {
                    local = await getDownloadedTrackLyrics(realTrack.id);
                }
                catch (err) {
                    console.warn('[Lyrics] local lyrics read failed, falling back to server:', err);
                }
                if (disposed)
                    return;
                if (local?.syncedLyrics && local?.source && local.source !== 'ytdlp') {
                    synced = local.syncedLyrics;
                }
                else {
                    let r: any = null;
                    let lastErr: any = null;
                    for (let attempt = 0; attempt < 3; attempt++) {
                        if (disposed || controller.signal.aborted)
                            return;
                        try {
                            r = await getLyrics(realTrack.name, realTrack.artist, realTrack.id, controller.signal, realTrack.duration);
                            lastErr = null;
                            break;
                        }
                        catch (err: any) {
                            if (disposed || controller.signal.aborted || err?.name === 'AbortError')
                                return;
                            lastErr = err;
                            console.warn(`[Lyrics] lookup attempt ${attempt + 1}/3 failed:`, err);
                            await new Promise((resolve) => setTimeout(resolve, 600 * (attempt + 1)));
                        }
                    }
                    if (disposed || controller.signal.aborted)
                        return;
                    if (lastErr) {
                        console.error('[Lyrics] lookup failed after retries:', lastErr);
                        setLyricsLoaded(true);
                        return;
                    }
                    synced = r?.syncedLyrics || null;
                    apiDuration = Number(r?.duration || 0);
                }
                if (disposed)
                    return;
                if (!synced) {
                    setLyricsLoaded(true);
                    return;
                }
                if (synced && !synced.trim().startsWith('[00:00')) {
                    synced = `[00:00.00] ${realTrack.name}\n${synced}`;
                }
                const parsed = synced
                    .split('\n')
                    .map((l) => {
                    const m = l.match(/\[(\d+):(\d+(?:\.\d+)?)\](.*)/);
                    if (!m || !m[3].trim())
                        return null;
                    return { time: parseInt(m[1]) * 60 + parseFloat(m[2]), text: m[3].trim() };
                })
                    .filter(Boolean) as LyricLine[];
                const videoDuration = realTrack.duration || 0;
                const lyricsDuration = apiDuration || (parsed.length ? parsed[parsed.length - 1].time : 0);
                if (videoDuration > 0 && lyricsDuration > 0) {
                    const ratio = lyricsDuration / videoDuration;
                    if (ratio < 0.15) {
                        console.warn('[Lyrics] rejecting mismatched duration', {
                            videoDuration,
                            lyricsDuration,
                            ratio,
                            track: realTrack.name,
                            artist: realTrack.artist,
                        });
                        setLyricsLoaded(true);
                        return;
                    }
                }
                const offset = readLyricOffset(realTrack.id);
                setLyricsOffset(offset);
                rawLyricsRef.current = parsed;
                const adjusted = parsed.map((l, i) => ({
                    time: i === 0 ? l.time : Math.max(0, l.time + offset),
                    text: l.text,
                }));
                setLyrics(adjusted);
                setLyricsLoaded(true);
            }
            catch (err) {
                console.error('[Lyrics] failed to parse or apply lyrics:', err);
                if (!disposed)
                    setLyricsLoaded(true);
            }
        };
        const timer = window.setTimeout(() => {
            if (!disposed)
                load();
        }, 250);
        return () => {
            disposed = true;
            window.clearTimeout(timer);
            controller.abort();
        };
    }, [realTrack?.id, realTrack?.name, realTrack?.artist, realTrack?.duration]);
    useEffect(() => {
        if (rawLyricsRef.current.length === 0)
            return;
        const adjusted = rawLyricsRef.current.map((l, i) => ({
            time: i === 0 ? l.time : Math.max(0, l.time + lyricsOffset),
            text: l.text,
        }));
        setLyrics(adjusted);
    }, [lyricsOffset]);
    const updateLyricsOffset = (value: number) => {
        setLyricsOffset(value);
        if (realTrack?.id)
            saveLyricOffset(realTrack.id, value);
    };
    useLayoutEffect(() => {
        scrollYRef.current = 0;
        velocityRef.current = 0;
        lastFrameRef.current = null;
        activeIdxRef.current = -1;
        isFirstFrameRef.current = true;
        setActiveIdx(-1);
        if (scrollRef.current)
            scrollRef.current.scrollTop = 0;
    }, [lyrics]);
    useEffect(() => {
        if (!lyrics.length)
            return;
        const rap = isRapPaced(lyrics);
        const loop = (now: number) => {
            const t = currentTimeRef.current ?? 0;
            const dt = lastFrameRef.current ? clamp((now - lastFrameRef.current) / 1000, 0.001, 0.05) : 1 / 60;
            lastFrameRef.current = now;
            const idx = lyrics.findLastIndex((l) => t >= l.time);
            if (idx !== activeIdxRef.current) {
                activeIdxRef.current = idx;
                if (modeRef.current === 'classic')
                    applyClassicStyles(idx);
                else
                    setActiveIdx(idx);
            }
            if (idx >= 0 && scrollRef.current) {
                let target = getScrollTarget(idx);
                if (target === null) {
                    rafRef.current = requestAnimationFrame(loop);
                    return;
                }
                if (idx < lyrics.length - 1) {
                    const next = getScrollTarget(idx + 1);
                    if (next !== null) {
                        const start = lyrics[idx].time;
                        const end = lyrics[idx + 1].time;
                        const dur = end - start;
                        const anticipate = rap ? Math.min(0.05, dur * 0.1) : Math.min(0.18, dur * 0.25);
                        const progress = ease(clamp((t + anticipate - start) / dur, 0, 1));
                        target = lerp(target, next, progress);
                    }
                }
                if (isFirstFrameRef.current) {
                    scrollYRef.current = target;
                    velocityRef.current = 0;
                    scrollRef.current.scrollTop = target;
                    isFirstFrameRef.current = false;
                }
                else {
                    const error = target - scrollYRef.current;
                    const dist = Math.abs(error);
                    if (dist < 0.5) {
                        scrollYRef.current = target;
                        velocityRef.current = 0;
                    }
                    else {
                        const speedMult = rap ? 1.6 : 1;
                        const factor = clamp(dist / 500, 0, 1);
                        const maxSpeed = lerp(300, 1200, factor) * speedMult;
                        const stiffness = lerp(4, 9, factor) * speedMult;
                        const desired = clamp(error * stiffness, -maxSpeed, maxSpeed);
                        velocityRef.current = lerp(velocityRef.current, desired, 1 - Math.exp(-dt * 9));
                        scrollYRef.current += velocityRef.current * dt;
                    }
                    scrollRef.current.scrollTop = scrollYRef.current;
                }
            }
            rafRef.current = requestAnimationFrame(loop);
        };
        rafRef.current = requestAnimationFrame(loop);
        return () => {
            if (rafRef.current)
                cancelAnimationFrame(rafRef.current);
        };
    }, [lyrics, currentTimeRef, applyClassicStyles, getScrollTarget]);
    const rap = isRapPaced(lyrics);
    const fontSize = rap ? 'var(--lyrics-font-size-rap, clamp(11px, 2.1vw, 28px))' : 'var(--lyrics-font-size, clamp(13px, 2.6vw, 38px))';
    const lineGap = rap ? 'clamp(6px, 0.9vh, 16px)' : 'clamp(10px, 1.4vh, 26px)';
    const renderClassic = () => lyrics.map((line, i) => (<p key={i} ref={(el) => {
            lineRefs.current[i] = el;
        }} className="font-bold leading-[1.2] cursor-default select-none tracking-tight break-words max-w-full" style={{
            fontSize,
            opacity: 0.28,
            transform: 'scale(1)',
            color: 'white',
            transformOrigin: 'var(--lyrics-origin, left center)',
            transition: rap ? 'opacity 120ms ease, transform 120ms ease' : 'opacity 400ms ease, transform 400ms ease',
        }}>
                {line.text}
            </p>));
    const renderSpotlight = () => {
        const window = rap ? 3 : 2;
        return lyrics.map((line, i) => {
            const dist = i - activeIdx;
            const visible = Math.abs(dist) <= window;
            const isActive = i === activeIdx;
            const opacity = isActive ? 1 : i < activeIdx ? 0.07 : clamp(1 - Math.abs(dist) * 0.25, 0.1, 0.35);
            const scale = isActive ? 1.04 : 1;
            const blur = Math.abs(dist) > window - 1 ? `blur(${(Math.abs(dist) - window + 1) * 1.5}px)` : 'none';
            return (<p key={i} ref={(el) => {
                    lineRefs.current[i] = el;
                }} className="font-bold leading-[1.2] cursor-default select-none tracking-tight break-words max-w-full" style={{
                    fontSize,
                    opacity,
                    transform: `scale(${scale})`,
                    transformOrigin: 'var(--lyrics-origin, left center)',
                    color: 'white',
                    filter: blur,
                    transition: rap
                        ? 'opacity 130ms ease, transform 130ms ease, filter 130ms ease'
                        : 'opacity 350ms ease, transform 350ms ease, filter 350ms ease',
                    pointerEvents: visible ? 'auto' : 'none',
                }}>
                    {line.text}
                </p>);
        });
    };
    const renderSkeleton = () => (<div className="flex flex-col w-full" style={{ gap: lineGap }}>
            {[58, 44, 52, 36, 48, 40, 54].map((w, i) => (<div key={i} className="bg-white/4 animate-pulse rounded-md" style={{ height: 'clamp(14px, 2vw, 26px)', width: `${w * 4}px` }}/>))}
        </div>);
    const renderEmpty = () => (<div className="py-20">
            <h3 className="text-white/80 font-bold mb-3" style={{ fontSize: 'clamp(18px, 2.5vw, 36px)' }}>
                {realTrack?.name || 'No lyrics'}
            </h3>
            {realTrack?.artist && (<p className="text-white/40 text-sm mb-2">{realTrack.artist}</p>)}
            <p className="text-white/20 text-sm">No lyrics found for this track.</p>
        </div>);
    if (!realTrack) {
        return (<div className="h-full flex items-center justify-center flex-col gap-3">
                <div className="size-16 bg-white/3 rounded-full flex items-center justify-center">
                    <Music2 className="size-6 text-white/20"/>
                </div>
                <p className="text-white/20 text-xs tracking-widest uppercase">{fetching ? 'Loading...' : 'Track not found'}</p>
            </div>);
    }
    return (<div key={realTrack.id} className="flex h-full flex-col lg:flex-row overflow-hidden bg-transparent">
            
            <div className="shrink-0 relative flex flex-col items-center justify-center px-4 pt-14 pb-3 lg:w-[clamp(180px,22vw,320px)] lg:p-[clamp(14px,2.5vw,40px)]">
                
                <div className="hidden lg:block absolute inset-0 opacity-[0.12] blur-[80px] scale-110 transition-all duration-2000" style={{ backgroundImage: `url(${realTrack.imageUrl})`, backgroundSize: 'cover', backgroundPosition: 'center' }}/>

                <div className="relative z-10 flex flex-nowrap lg:flex-col items-center justify-center w-full gap-2.5 sm:gap-3 lg:gap-[clamp(10px,1.8vw,24px)]">
                    
                    <div className="shrink-0 size-11 lg:w-[clamp(90px,16vw,220px)] lg:h-[clamp(90px,16vw,220px)] rounded-xl lg:rounded-2xl overflow-hidden shadow-[0_24px_64px_rgba(0,0,0,0.8)] ring-1 ring-white/6">
                        <img key={realTrack.id} src={realTrack.imageUrl} alt={realTrack.name} className="size-full object-cover" onError={(e) => handleCoverError(e, realTrack.id)}/>
                    </div>

                    
                    <div className="min-w-0 flex-1 text-left lg:flex-none lg:text-center lg:w-full lg:px-1">
                        <h1 className="text-white font-bold tracking-tight leading-snug line-clamp-1 lg:line-clamp-2 mb-0.5 lg:mb-1 text-[13px] lg:text-[clamp(10px,1.3vw,18px)]">
                            {realTrack.name}
                        </h1>
                        <p className="text-white/35 font-medium tracking-widest uppercase truncate text-[10px] lg:text-[clamp(8px,0.85vw,12px)]">
                            {realTrack.artist}
                        </p>
                    </div>

                    
                    <div className="flex w-auto shrink-0 items-center justify-end lg:justify-center flex-nowrap lg:flex-wrap gap-x-2 sm:gap-x-3 lg:gap-x-4 gap-y-2 text-white/55">
                        <div className="relative">
                            <button type="button" onClick={() => setModeMenuOpen((o) => !o)} aria-haspopup="listbox" aria-expanded={modeMenuOpen} className="inline-flex items-center gap-1.5 rounded-full border border-white/10 bg-white/5 px-3 py-1.5 text-[10px] font-semibold uppercase tracking-[0.14em] text-white/70 hover:text-white hover:bg-white/10 hover:border-white/20 transition-colors">
                                {MODES.find((m) => m.value === mode)?.label ?? 'Classic'}
                                <ChevronDown className={cn('size-3 transition-transform', modeMenuOpen && 'rotate-180')}/>
                            </button>

                            {modeMenuOpen && (<>
                                    <div className="fixed inset-0 z-30" onClick={() => setModeMenuOpen(false)}/>
                                    <div role="listbox" aria-label="Lyrics style" className="absolute left-1/2 -translate-x-1/2 lg:left-0 lg:translate-x-0 top-full z-40 mt-2 w-44 overflow-hidden rounded-xl border border-white/10 bg-[#141418]/95 p-1 shadow-[0_18px_50px_rgba(0,0,0,0.6)] backdrop-blur-xl">
                                        {MODES.map((m) => {
                const active = m.value === mode;
                return (<button key={m.value} type="button" role="option" aria-selected={active} onClick={() => handleModeChange(m.value)} className={cn('flex w-full items-start justify-between gap-2 rounded-lg px-2.5 py-2 text-left transition-colors', active ? 'bg-white/12 text-white' : 'text-white/60 hover:bg-white/8 hover:text-white')}>
                                                    <span>
                                                        <span className="block text-[11px] font-bold leading-tight">{m.label}</span>
                                                        <span className={cn('block text-[9px] leading-tight mt-0.5', active ? 'text-white/45' : 'text-white/30')}>
                                                            {m.hint}
                                                        </span>
                                                    </span>
                                                    {active && <Check className="size-3.5 shrink-0 text-white/80"/>}
                                                </button>);
            })}
                                    </div>
                                </>)}
                        </div>

                            {lyricsLoaded && lyrics.length > 0 && (<div className="inline-flex items-center text-[10px] font-semibold uppercase tracking-[0.16em] text-white/45">
                                    <button type="button" onClick={() => updateLyricsOffset(Math.round((lyricsOffset - 0.5) * 10) / 10)} className="px-1 py-1 hover:text-white transition-colors" title="Lyrics 0.5s earlier" aria-label="Lyrics 0.5 seconds earlier">
                                        <Minus className="size-3"/>
                                    </button>
                                    <div className="flex items-baseline justify-center w-[34px]" title="Lyric sync offset (seconds)">
                                        <input ref={offsetInputRef} key={lyricsOffset} type="text" defaultValue={String(lyricsOffset)} onBlur={(e) => {
                const v = parseFloat(e.target.value);
                updateLyricsOffset(Number.isNaN(v) ? 0 : v);
            }} onKeyDown={(e) => {
                if (e.key === 'Enter' || e.key === 'Escape')
                    e.currentTarget.blur();
            }} className="w-full bg-transparent border-none text-[11px] font-bold text-white/85 text-center outline-none caret-white selection:bg-white/20" style={{ WebkitAppearance: 'none', MozAppearance: 'none' }} aria-label="Lyric sync offset in seconds"/>
                                        <span className="text-[9px] font-semibold text-white/25 -ml-0.5">s</span>
                                    </div>
                                    <button type="button" onClick={() => updateLyricsOffset(Math.round((lyricsOffset + 0.5) * 10) / 10)} className="px-1 py-1 hover:text-white transition-colors" title="Lyrics 0.5s later" aria-label="Lyrics 0.5 seconds later">
                                        <Plus className="size-3"/>
                                    </button>
                                </div>)}
                        </div>
                </div>
            </div>

            
            <div ref={scrollRef} className="flex-1 min-h-0 overflow-y-auto custom-scrollbar relative" style={{
            scrollBehavior: 'auto',
            ...(mode === 'spotlight'
                ? {
                    maskImage: 'linear-gradient(to bottom, transparent 0%, black 22%, black 78%, transparent 100%)',
                    WebkitMaskImage: 'linear-gradient(to bottom, transparent 0%, black 22%, black 78%, transparent 100%)',
                }
                : {}),
        }}>
                    <div className="lyrics-column flex flex-col mx-auto w-full" style={{
            paddingTop: 'var(--lyrics-pad-top, 45vh)',
            paddingBottom: '55vh',
            paddingLeft: 'clamp(18px, 4.5vw, 56px)',
            paddingRight: 'clamp(18px, 4.5vw, 56px)',
            gap: lineGap,
        }}>
                        {!lyricsLoaded
            ? renderSkeleton()
            : lyrics.length === 0
                ? renderEmpty()
                : mode === 'classic'
                    ? renderClassic()
                    : renderSpotlight()}
                    </div>
            </div>
        </div>);
};
