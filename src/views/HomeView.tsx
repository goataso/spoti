import React, { useState, useEffect, useCallback } from 'react';
import axios from '../utils/axios.ts';
import { Play, Pause, Search as SearchIcon, X, Clock, Download } from 'lucide-react';
import { Track } from '../types';
import { useNavigate } from 'react-router-dom';
import { getFeedTags, saveFeedTags, getSearchHistory, addSearchHistory, removeSearchHistoryItem, clearSearchHistory } from '../db';
import { isOffTopicTrack } from '../recommendations';
import { downloadTrackOffline } from '../utils/download';
import { motion, AnimatePresence } from 'motion/react';
import { cn } from '../utils/cn';
interface HomeProps {
    onPlay: (t: Track, queue?: Track[]) => void;
    downloadedIds: Set<string>;
    refreshDownloads: () => void;
    onDeleteOffline: (t: Track) => void;
    currentTrackId?: string;
    isPlaying?: boolean;
    setIsPlaying?: (p: boolean) => void;
}
const CATEGORIES = ['Hip Hop', 'Electronic', 'Rock', 'R&B', 'Jazz', 'Pop', 'Lo-fi', 'Classical'];
let persistedQuery = '';
let persistedResults: Track[] = [];
export const HomeView: React.FC<HomeProps> = ({ onPlay, downloadedIds, refreshDownloads, onDeleteOffline, currentTrackId, isPlaying, setIsPlaying }) => {
    const [query, setQuery] = useState(persistedQuery);
    const [results, setResults] = useState<Track[]>(persistedResults);
    const [recommendations, setRecommendations] = useState<Track[]>([]);
    const [loading, setLoading] = useState(false);
    const [isFocused, setIsFocused] = useState(false);
    const [searchHistory, setSearchHistory] = useState<string[]>([]);
    const [feedTags, setFeedTags] = useState<string[]>([]);
    const [feedTagDraft, setFeedTagDraft] = useState('');
    const [feedRev, setFeedRev] = useState(0);
    const [downloadingIds, setDownloadingIds] = useState<Set<string>>(new Set());
    const navigate = useNavigate();
    useEffect(() => {
        getSearchHistory().then(setSearchHistory);
    }, []);
    const reloadFeedTags = useCallback(async () => {
        const tags = await getFeedTags();
        setFeedTags(tags);
        return tags;
    }, []);
    useEffect(() => {
        reloadFeedTags();
        const onChanged = () => {
            reloadFeedTags();
            setFeedRev((n) => n + 1);
        };
        window.addEventListener('vl-feed-tags-changed', onChanged);
        return () => window.removeEventListener('vl-feed-tags-changed', onChanged);
    }, [reloadFeedTags]);
    const persistFeedTags = useCallback(async (tags: string[]) => {
        setFeedTags(tags);
        await saveFeedTags(tags);
        window.dispatchEvent(new Event('vl-feed-tags-changed'));
    }, []);
    const addFeedTag = useCallback(async () => {
        const term = feedTagDraft.trim();
        if (!term)
            return;
        setFeedTagDraft('');
        const current = await getFeedTags();
        if (current.some((t) => t.toLowerCase() === term.toLowerCase()))
            return;
        await persistFeedTags([...current, term]);
    }, [feedTagDraft, persistFeedTags]);
    const removeFeedTag = useCallback(async (term: string) => {
        const current = await getFeedTags();
        await persistFeedTags(current.filter((t) => t !== term));
    }, [persistFeedTags]);
    const handleDownload = async (e: React.MouseEvent, track: Track) => {
        e.stopPropagation();
        if (downloadingIds.has(track.id))
            return;
        if (downloadedIds.has(track.id)) {
            onDeleteOffline(track);
            return;
        }
        setDownloadingIds(prev => new Set(prev).add(track.id));
        try {
            await downloadTrackOffline(track);
            refreshDownloads();
        }
        catch (err) {
            console.error('[HomeView] download failed:', err);
        }
        setDownloadingIds(prev => {
            const next = new Set(prev);
            next.delete(track.id);
            return next;
        });
    };
    useEffect(() => {
        const fetchFeeds = async () => {
            const storedFeeds = await getFeedTags();
            if (!storedFeeds.length) {
                setRecommendations([]);
                setLoading(false);
                return;
            }
            setLoading(true);
            try {
                const selectedFeeds = storedFeeds.sort(() => 0.5 - Math.random()).slice(0, 3);
                const reqs = selectedFeeds.map((tag: string) => axios.get('/api/search', {
                    params: { q: /\b(music|songs?|mix|playlist|soundtrack|ost)\b/i.test(tag) ? tag : `${tag} music` },
                }));
                const responses = await Promise.allSettled(reqs);
                let combined: Track[] = [];
                responses.forEach(res => {
                    if (res.status === 'fulfilled' && res?.value?.data.results) {
                        combined = [...combined, ...res.value.data.results.filter((t: Track) => !isOffTopicTrack(t)).slice(0, 10)];
                    }
                });
                combined = combined.sort(() => 0.5 - Math.random());
                setRecommendations(combined);
            }
            catch (e) {
                console.error("[HomeView] fetchFeeds failed:", e);
            }
            finally {
                setLoading(false);
            }
        };
        fetchFeeds();
    }, [feedRev]);
    const handleSearch = useCallback(async (q: string) => {
        persistedQuery = q;
        if (!q.trim()) {
            setResults([]);
            persistedResults = [];
            return;
        }
        setLoading(true);
        try {
            const res = await axios.get('/api/search', { params: { q } });
            const nextResults = (res?.data.results || []).filter((t: Track) => !isOffTopicTrack(t));
            setResults(nextResults);
            persistedResults = nextResults;
        }
        catch (e) {
            console.error("[HomeView] handleSearch failed:", e);
        }
        finally {
            setLoading(false);
        }
    }, []);
    const rememberSearch = useCallback(() => {
        const q = query.trim();
        if (!q)
            return;
        addSearchHistory(q).then(setSearchHistory).catch(() => { });
    }, [query]);
    useEffect(() => {
        if (query === persistedQuery && persistedResults.length > 0)
            return;
        const t = setTimeout(() => handleSearch(query), 600);
        return () => clearTimeout(t);
    }, [query, handleSearch]);
    const clearSearch = () => {
        setQuery('');
        setResults([]);
        persistedQuery = '';
        persistedResults = [];
    };
    const displayTracks = query.trim() ? results : recommendations;
    const isSearching = !!query.trim();
    const trimmedQuery = query.trim().toLowerCase();
    const historyMatches = trimmedQuery
        ? searchHistory.filter(item => item.toLowerCase().includes(trimmedQuery))
        : searchHistory;
    const showHistory = isFocused && historyMatches.length > 0;
    return (<div className="flex flex-col gap-6 pt-2 pb-16">
            
            <div className="relative">
                <div className={cn("flex items-center gap-3 border rounded-xl px-4 py-3 transition-all duration-200", isFocused ? "bg-white/8 border-white/20" : "bg-white/4 border-white/8 hover:border-white/12")}>
                    {loading
            ? <div className="size-3.5 border border-gray-500 border-t-white rounded-full animate-spin shrink-0"/>
            : <SearchIcon className="size-3.5 text-gray-500 shrink-0"/>}
                    <input value={query} onChange={e => setQuery(e.target.value)} onFocus={() => setIsFocused(true)} onBlur={() => setIsFocused(false)} placeholder="Search songs, artists, albums…" className="flex-1 bg-transparent text-white text-sm focus:outline-none placeholder:text-gray-600"/>
                    {query && (<button onClick={clearSearch} className="text-gray-500 hover:text-white transition-colors shrink-0" title="Clear search">
                            <X className="size-3.5"/>
                        </button>)}
                </div>

                <AnimatePresence>
                    {showHistory && (<motion.div initial={{ opacity: 0, y: -4, scale: 0.99 }} animate={{ opacity: 1, y: 0, scale: 1 }} exit={{ opacity: 0, y: -4, scale: 0.99 }} transition={{ duration: 0.15, ease: 'easeOut' }} onMouseDown={(e) => e.preventDefault()} className="absolute left-0 right-0 top-full mt-2 z-30 overflow-hidden rounded-2xl border border-white/10 bg-[#0a0a0a]/70 backdrop-blur-2xl shadow-[0_24px_70px_-12px_rgba(0,0,0,0.85)] ring-1 ring-black/40">
                            <div className="flex items-center justify-between px-3.5 py-2 border-b border-white/[0.06] bg-white/[0.02]">
                                <div className="flex items-center gap-1.5 text-gray-500">
                                    <Clock className="size-3"/>
                                    <span className="text-[10px] font-bold uppercase tracking-[0.14em]">
                                        {trimmedQuery ? 'Matching Searches' : 'Recent Searches'}
                                    </span>
                                </div>
                                <button onClick={async () => {
                await clearSearchHistory();
                setSearchHistory([]);
            }} className="text-[10px] font-semibold text-gray-500 hover:text-red-400 transition-colors">
                                    Clear
                                </button>
                            </div>
                            <div className="max-h-52 overflow-y-auto custom-scrollbar p-1.5">
                                {historyMatches.map((item) => (<div key={item} onClick={() => {
                    setQuery(item);
                    setIsFocused(false);
                    (document.activeElement as HTMLElement | null)?.blur();
                }} className="flex items-center justify-between gap-2 rounded-lg px-2.5 py-2 hover:bg-white/[0.07] cursor-pointer transition-colors group">
                                        <div className="flex items-center gap-2.5 min-w-0">
                                            <SearchIcon className="size-3.5 text-gray-600 shrink-0 group-hover:text-gray-400 transition-colors"/>
                                            <span className="text-xs text-gray-400 group-hover:text-white truncate transition-colors">{item}</span>
                                        </div>
                                        <button onClick={async (e) => {
                    e.stopPropagation();
                    const next = await removeSearchHistoryItem(item);
                    setSearchHistory(next);
                }} className="opacity-0 group-hover:opacity-100 text-gray-500 hover:text-red-400 p-1 rounded-md hover:bg-red-500/10 transition-all shrink-0" title="Remove from history">
                                            <X className="size-3"/>
                                        </button>
                                    </div>))}
                            </div>
                        </motion.div>)}
                </AnimatePresence>

            </div>

            
            {!isSearching && (<div className="flex flex-col items-center gap-2.5 text-center">
                    <div className="flex flex-wrap items-center justify-center gap-2">
                        <span className="text-[10px] font-bold uppercase tracking-[0.14em] text-gray-600">Home feed</span>
                        {feedTags.length === 0 ? (<span className="text-xs text-gray-600">No search terms</span>) : (<div className="flex flex-wrap items-center justify-center gap-1.5">
                                {feedTags.map((tag) => (<span key={tag} className="inline-flex items-center gap-1 rounded-full bg-white/6 border border-white/10 pl-3 pr-1 py-1 text-xs text-gray-300">
                                        <button onClick={() => setQuery(tag)} className="hover:text-white transition-colors">{tag}</button>
                                        <button onClick={() => removeFeedTag(tag)} className="p-0.5 rounded-full text-gray-500 hover:text-red-400 hover:bg-red-500/10 transition-colors" title="Remove search term" aria-label={`Remove ${tag}`}>
                                            <X className="size-3"/>
                                        </button>
                                    </span>))}
                            </div>)}
                    </div>
                    <form className="flex items-center justify-center gap-2 w-full max-w-sm" onSubmit={(e) => {
                e.preventDefault();
                addFeedTag();
            }}>
                        <input value={feedTagDraft} onChange={(e) => setFeedTagDraft(e.target.value)} placeholder="Add a search term for Home…" className="flex-1 min-w-0 bg-white/4 border border-white/8 rounded-lg px-3 py-2 text-xs text-white outline-none focus:border-white/20 placeholder:text-gray-600"/>
                        <button type="submit" disabled={!feedTagDraft.trim()} className="px-3 py-2 rounded-lg bg-white/10 hover:bg-white/15 text-xs font-semibold text-white transition-colors disabled:opacity-40">Add</button>
                    </form>
                </div>)}

            
            {!isSearching && (<div className="flex flex-wrap gap-2">
                    {CATEGORIES.map(cat => (<button key={cat} onClick={() => setQuery(cat)} className="px-3.5 py-1.5 rounded-full text-xs font-semibold border border-white/10 text-gray-400 hover:text-white hover:border-white/25 transition-all">
                            {cat}
                        </button>))}
                </div>)}

            
            <div>
                <p className="text-[11px] font-bold text-gray-600 uppercase tracking-widest mb-4">
                    {isSearching ? `Results for "${query}"` : 'Recommended'}
                </p>

                
                {loading && results.length === 0 && (<div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-4">
                        {Array.from({ length: 12 }).map((_, i) => (<div key={i} className="animate-pulse">
                                <div className="aspect-square bg-white/5 rounded-xl mb-2.5"/>
                                <div className="h-2.5 bg-white/5 rounded mb-1.5 w-3/4"/>
                                <div className="h-2 bg-white/3 rounded w-1/2"/>
                            </div>))}
                    </div>)}

                {!loading && isSearching && results.length === 0 && (<p className="text-gray-600 text-sm py-10 text-center">No results for "{query}"</p>)}

                {!loading && !isSearching && feedTags.length === 0 && (<p className="text-gray-600 text-sm py-10 text-center">No Home feed searches. Add a search term above to see recommendations.</p>)}

                
                <div className="grid grid-cols-3 sm:grid-cols-4 md:grid-cols-5 lg:grid-cols-6 gap-4">
                    <AnimatePresence>
                        {displayTracks.map((track, i) => (<motion.div key={track.id} layout initial={{ opacity: 0 }} animate={{ opacity: 1 }} transition={{ delay: Math.min(i * 0.025, 0.25) }} className="group cursor-pointer" onClick={() => {
                rememberSearch();
                if (track.id !== currentTrackId)
                    onPlay(track, displayTracks);
                navigate(`/music/${track.id}`, { state: { track } });
            }}>
                                <div className="relative aspect-square mb-2.5 rounded-xl overflow-hidden bg-white/5">
                                    <img src={track.imageUrl} alt={track.name} className="size-full object-cover group-hover:scale-105 transition-transform duration-500" loading="lazy"/>
                                    
                                    <div className="absolute inset-0 bg-black/50 opacity-0 group-hover:opacity-100 transition-opacity flex flex-col items-end justify-end p-2 gap-2">
                                        <button onClick={e => handleDownload(e, track)} disabled={downloadingIds.has(track.id)} className={cn("size-8 rounded-full flex items-center justify-center shadow-lg transition-transform", downloadedIds.has(track.id) ? "bg-green-500 hover:bg-red-500" : (downloadingIds.has(track.id) ? "bg-green-500/80 animate-pulse" : "bg-black/60 hover:scale-105 active:scale-95"))} title={downloadedIds.has(track.id) ? "Delete Offline Track" : "Make Offline"}>
                                            <Download className="text-white size-3.5"/>
                                        </button>
                                        <button onClick={e => {
                e.stopPropagation();
                rememberSearch();
                if (track.id === currentTrackId)
                    setIsPlaying?.(!isPlaying);
                else
                    onPlay(track, displayTracks);
            }} className="size-8 bg-white rounded-full flex items-center justify-center shadow-lg hover:scale-105 active:scale-95 transition-transform">
                                            {track.id === currentTrackId && isPlaying ? (<Pause className="text-black fill-current size-3.5"/>) : (<Play className="text-black fill-current size-3.5 ml-0.5"/>)}
                                        </button>
                                    </div>
                                    {track.duration > 0 && (<div className="absolute top-1.5 left-1.5 px-1.5 py-0.5 bg-black/60 rounded text-[9px] text-gray-400 font-mono flex items-center gap-1">
                                            <Clock className="size-2.5"/>
                                            {Math.floor(track.duration / 60)}:{(track.duration % 60).toString().padStart(2, '0')}
                                        </div>)}
                                </div>
                                <p className="text-white text-xs font-semibold truncate leading-tight">{track.name}</p>
                                <p className="text-gray-600 text-[11px] truncate mt-0.5">{track.artist}</p>
                            </motion.div>))}
                    </AnimatePresence>
                </div>
            </div>
        </div>);
};
