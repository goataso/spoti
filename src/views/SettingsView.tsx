import React, { useState, useEffect } from 'react';
import { createPortal } from 'react-dom';
import { invoke } from '@tauri-apps/api/core';
import axios from '../utils/axios.ts';
import { Trash2, Plus, Settings, Download, Play, RefreshCw, Upload, Save, AlertTriangle, HelpCircle, HardDrive, RotateCcw, Sparkles, ChevronDown, Check, Minus, ChevronRight, Folder, FolderOpen, Music2, X, Info, Bug, ExternalLink, Send, ImagePlus } from 'lucide-react';
import { Track } from '../types';
import { getOfflineTracks, resetAllData, getBackupData, restoreBackupData, hasExistingData, DEFAULT_BACKUP_OPTIONS, getFeedTags, saveFeedTags, type BackupOptions } from '../db';
import { cn } from '../utils/cn';
import { submitBugReport, MAX_BUG_REPORT_IMAGES } from '../utils/bugReport';
import pkg from '../../package.json';
const APP_VERSION = pkg.version;
interface SettingsProps {
    downloadedIds: Set<string>;
    refreshDownloads: () => void;
    onPlay: (t: Track) => void;
    onDeleteOffline: (t: Track) => void;
}
type SettingsTab = 'config' | 'offline' | 'backup' | 'info';
const TABS: {
    id: SettingsTab;
    label: string;
    icon: React.ComponentType<{
        className?: string;
    }>;
}[] = [
    { id: 'config', label: 'Config', icon: Settings },
    { id: 'offline', label: 'Offline Library', icon: HardDrive },
    { id: 'backup', label: 'Backup & Restore', icon: Save },
    { id: 'info', label: 'Info', icon: Info },
];
type RestoreChoice = BackupOptions['restoreMode'] | 'custom';
const RESTORE_CHOICES: {
    value: RestoreChoice;
    label: string;
    desc: string;
}[] = [
    { value: 'merge', label: 'Merge', desc: 'Add new, keep existing' },
    { value: 'overwrite', label: 'Overwrite', desc: 'Replace matching items' },
    { value: 'replace', label: 'Replace', desc: 'Wipe selected data first' },
    { value: 'custom', label: 'Custom', desc: 'Pick exactly what to import' },
];
const RESTORE_MODE_HINTS: Record<RestoreChoice, string> = {
    merge: 'Adds items that are not in your library yet and keeps everything you already have.',
    overwrite: 'Replaces items with the same ID using the backup version. Nothing is deleted.',
    replace: 'Deletes the backed-up data categories first, then imports the backup, so only the backup remains.',
    custom: 'Imports only the checked items. Selected items replace matching ones; nothing else is deleted.',
};
const PRE_RESTORE_BACKUP_OPTIONS: BackupOptions = {
    ...DEFAULT_BACKUP_OPTIONS,
    likedTracks: true,
    playlists: true,
    history: true,
    dislikedTracks: true,
    downloadedTracks: false,
    settings: true,
    queue: true,
    searchHistory: true,
    playEvents: true,
};
type BackupLeaf = {
    type: 'leaf';
    key: string;
    label: string;
    sub?: string;
    image?: string;
};
type BackupFolder = {
    type: 'folder';
    key: string;
    label: string;
    hint?: string;
    children: BackupNode[];
};
type BackupNode = BackupLeaf | BackupFolder;
const nodeLeaves = (node: BackupNode): string[] => node.type === 'leaf' ? [node.key] : node.children.flatMap(nodeLeaves);
const collectLeafKeys = (nodes: BackupNode[]): string[] => nodes.flatMap(nodeLeaves);
const leafState = (keys: string[], selected: Set<string>): 'all' | 'some' | 'none' => {
    if (keys.length === 0)
        return 'none';
    const count = keys.reduce((acc, k) => acc + (selected.has(k) ? 1 : 0), 0);
    return count === 0 ? 'none' : count === keys.length ? 'all' : 'some';
};
const trackLeaf = (key: string, track: any, fallback: string): BackupLeaf => ({
    type: 'leaf',
    key,
    label: track?.name || fallback,
    sub: track?.artist || undefined,
    image: track?.imageUrl || undefined,
});
const buildBackupTree = (data: any): BackupNode[] => {
    const nodes: BackupNode[] = [];
    if (Array.isArray(data.playlists) && data.playlists.length > 0) {
        const children: BackupNode[] = data.playlists.map((pl: any) => {
            const tracks: any[] = Array.isArray(pl.tracks) ? pl.tracks : [];
            if (tracks.length === 0) {
                return { type: 'leaf', key: `playlist:${pl.id}`, label: pl.name || 'Untitled playlist', sub: 'Empty playlist' };
            }
            return {
                type: 'folder',
                key: `pl:${pl.id}`,
                label: pl.name || 'Untitled playlist',
                hint: `${tracks.length} ${tracks.length === 1 ? 'song' : 'songs'}`,
                children: tracks.map((t, i) => trackLeaf(`pl:${pl.id}:${i}`, t, 'Untitled track')),
            };
        });
        nodes.push({
            type: 'folder',
            key: 'root:playlists',
            label: 'Playlists',
            hint: `${data.playlists.length}`,
            children,
        });
    }
    const addTrackFolder = (key: string, label: string, items: any[] | undefined) => {
        if (!Array.isArray(items) || items.length === 0)
            return;
        nodes.push({
            type: 'folder',
            key: `root:${key}`,
            label,
            hint: `${items.length}`,
            children: items.map((t, i) => trackLeaf(`${key}:${i}`, t, 'Untitled track')),
        });
    };
    addTrackFolder('liked', 'Liked Songs', data.likedTracks);
    addTrackFolder('history', 'Listening History', data.history);
    addTrackFolder('disliked', 'Disliked Tracks', data.dislikedTracks);
    if (Array.isArray(data.downloadedTracks) && data.downloadedTracks.length > 0) {
        nodes.push({
            type: 'folder',
            key: 'root:downloads',
            label: 'Offline Downloads',
            hint: `${data.downloadedTracks.length}`,
            children: data.downloadedTracks.map((d: any, i: number) => trackLeaf(`download:${i}`, d?.track, 'Untitled track')),
        });
    }
    const appChildren: BackupNode[] = [];
    if (data.settings)
        appChildren.push({ type: 'leaf', key: 'app:settings', label: 'Settings', sub: 'Feed tags & smart shuffle' });
    if (data.queue)
        appChildren.push({ type: 'leaf', key: 'app:queue', label: 'Playback queue', sub: 'Queue & last played track' });
    if (Array.isArray(data.searchHistory) && data.searchHistory.length > 0) {
        appChildren.push({ type: 'leaf', key: 'app:searchHistory', label: 'Search history', sub: `${data.searchHistory.length} searches` });
    }
    if (Array.isArray(data.playEvents) && data.playEvents.length > 0) {
        appChildren.push({ type: 'leaf', key: 'app:playEvents', label: 'Play events', sub: `${data.playEvents.length} events` });
    }
    if (appChildren.length > 0) {
        nodes.push({ type: 'folder', key: 'root:app', label: 'App Data', hint: `${appChildren.length}`, children: appChildren });
    }
    return nodes;
};
const takeSelected = <T,>(items: T[] | undefined, prefix: string, selected: Set<string>): T[] => (items ?? []).filter((_, i) => selected.has(`${prefix}:${i}`));
const hasQueueData = (data: any) => data.queue != null ||
    ['vl_last_track', 'vl_last_time', 'vl_last_pl', 'vl_autoplay'].some((k) => data[k] !== undefined);
const restoreOptionsFromData = (data: any, mode: BackupOptions['restoreMode']): BackupOptions => ({
    likedTracks: Array.isArray(data.likedTracks) && data.likedTracks.length > 0,
    playlists: Array.isArray(data.playlists) && data.playlists.length > 0,
    history: Array.isArray(data.history) && data.history.length > 0,
    dislikedTracks: Array.isArray(data.dislikedTracks) && data.dislikedTracks.length > 0,
    downloadedTracks: Array.isArray(data.downloadedTracks) && data.downloadedTracks.length > 0,
    settings: data.settings != null,
    queue: hasQueueData(data),
    searchHistory: Array.isArray(data.searchHistory) && data.searchHistory.length > 0,
    playEvents: Array.isArray(data.playEvents) && data.playEvents.length > 0,
    restoreMode: mode,
});
const buildCustomRestore = (data: any, selected: Set<string>): {
    data: any;
    options: BackupOptions;
} => {
    const has = (key: string) => selected.has(key);
    const out: any = { ...data };
    out.likedTracks = takeSelected(data.likedTracks, 'liked', selected);
    out.history = takeSelected(data.history, 'history', selected);
    out.dislikedTracks = takeSelected(data.dislikedTracks, 'disliked', selected);
    out.downloadedTracks = takeSelected(data.downloadedTracks, 'download', selected);
    if (Array.isArray(data.playlists)) {
        out.playlists = data.playlists
            .map((pl: any) => ({
            ...pl,
            tracks: (Array.isArray(pl.tracks) ? pl.tracks : []).filter((_: any, i: number) => has(`pl:${pl.id}:${i}`)),
        }))
            .filter((pl: any) => has(`playlist:${pl.id}`) || pl.tracks.length > 0);
    }
    out.settings = has('app:settings') ? data.settings : undefined;
    out.queue = has('app:queue') ? data.queue : undefined;
    if (!has('app:queue')) {
        for (const k of ['vl_last_track', 'vl_last_time', 'vl_last_pl', 'vl_autoplay'])
            delete out[k];
    }
    out.searchHistory = has('app:searchHistory') ? data.searchHistory : undefined;
    out.playEvents = has('app:playEvents') ? data.playEvents : undefined;
    return {
        data: out,
        options: { ...restoreOptionsFromData(out, 'overwrite'), queue: has('app:queue') && hasQueueData(data) },
    };
};
const MAX_IMPORT_BYTES = 250 * 1024 * 1024;
const BACKUP_EXT = 'spotibak';
const CACHE_LIMIT_KEY = 'vl_stream_cache_mb';
const CACHE_UNIT_KEY = 'vl_stream_cache_unit';
const CACHE_MIN_MB = 1;
const CACHE_WARN_MB = 20;
const CACHE_MAX_MB = 10240;
const CACHE_PRESETS: Record<'MB' | 'GB', number[]> = {
    MB: [100, 300, 500, 1000, 2000, 5000, 10000],
    GB: [0.5, 1, 2, 3, 5, 10],
};
const cacheDisplayValue = (mb: number, unit: 'MB' | 'GB') => unit === 'GB' ? Math.round((mb / 1024) * 100) / 100 : Math.round(mb);
const cacheValueToMB = (value: number, unit: 'MB' | 'GB') => Math.round(unit === 'GB' ? value * 1024 : value);
export const SettingsView: React.FC<SettingsProps> = ({ downloadedIds, refreshDownloads, onPlay, onDeleteOffline }) => {
    const [tab, setTab] = useState<SettingsTab>(() => {
        try {
            const saved = localStorage.getItem('vl_settings_tab');
            if (saved === 'reset')
                return 'info';
            if (saved && TABS.some(t => t.id === saved))
                return saved as SettingsTab;
        }
        catch { }
        return 'config';
    });
    const changeTab = (next: SettingsTab) => {
        setTab(next);
        try {
            localStorage.setItem('vl_settings_tab', next);
        }
        catch { }
    };
    const [downloads, setDownloads] = useState<Track[]>([]);
    const [ytdlpEnabled, setYtdlpEnabled] = useState(true);
    const [ytdlpFrequency, setYtdlpFrequency] = useState(24);
    const [ytdlpLastChecked, setYtdlpLastChecked] = useState<number>(0);
    const [ytdlpStatus, setYtdlpStatus] = useState<string>('');
    const [updatingYtdlp, setUpdatingYtdlp] = useState(false);
    const [confirmReset, setConfirmReset] = useState(false);
    const [resetting, setResetting] = useState(false);
    const [reportMessage, setReportMessage] = useState('');
    const [reportImages, setReportImages] = useState<File[]>([]);
    const [sendingReport, setSendingReport] = useState(false);
    const [reportStatus, setReportStatus] = useState<{
        ok: boolean;
        message: string;
    } | null>(null);
    const [backupOptions, setBackupOptions] = useState<BackupOptions>(DEFAULT_BACKUP_OPTIONS);
    const [showRestoreHelp, setShowRestoreHelp] = useState(false);
    const [exporting, setExporting] = useState(false);
    const [importing, setImporting] = useState(false);
    const [importResult, setImportResult] = useState<{
        ok: boolean;
        message: string;
    } | null>(null);
    const [exportNote, setExportNote] = useState<string | null>(null);
    const [pendingBackup, setPendingBackup] = useState<{
        name: string;
        data: any;
    } | null>(null);
    const [pendingMode, setPendingMode] = useState<RestoreChoice>('merge');
    const [customSelected, setCustomSelected] = useState<Set<string>>(new Set());
    const [customExpanded, setCustomExpanded] = useState<Set<string>>(new Set());
    const [backupSuggestion, setBackupSuggestion] = useState(false);
    const [backupNote, setBackupNote] = useState<string | null>(null);
    const [backingUp, setBackingUp] = useState(false);
    const [backupDoneForPending, setBackupDoneForPending] = useState(false);
    const backupTree = React.useMemo(() => (pendingBackup ? buildBackupTree(pendingBackup.data) : []), [pendingBackup]);
    const backupLeafKeys = React.useMemo(() => collectLeafKeys(backupTree), [backupTree]);
    const customSelectedCount = backupLeafKeys.reduce((acc, k) => acc + (customSelected.has(k) ? 1 : 0), 0);
    const toggleLeaves = (keys: string[], on: boolean) => {
        setCustomSelected((prev) => {
            const next = new Set(prev);
            for (const k of keys) {
                if (on)
                    next.add(k);
                else
                    next.delete(k);
            }
            return next;
        });
    };
    const toggleCustomExpanded = (key: string) => {
        setCustomExpanded((prev) => {
            const next = new Set(prev);
            if (next.has(key))
                next.delete(key);
            else
                next.add(key);
            return next;
        });
    };
    const closeRestoreDialog = () => {
        if (importing || backingUp)
            return;
        setPendingBackup(null);
        setBackupSuggestion(false);
        setBackupNote(null);
        setBackupDoneForPending(false);
    };
    const [ambient, setAmbient] = useState<boolean>(() => localStorage.getItem('vl_ambient') !== 'off');
    const [feedTags, setFeedTags] = useState<string[]>([]);
    const [feedTagDraft, setFeedTagDraft] = useState('');
    useEffect(() => {
        getFeedTags().then(setFeedTags).catch(() => { });
    }, []);
    const persistFeedTags = async (tags: string[]) => {
        setFeedTags(tags);
        await saveFeedTags(tags);
        window.dispatchEvent(new Event('vl-feed-tags-changed'));
    };
    const addFeedTag = async () => {
        const term = feedTagDraft.trim();
        if (!term)
            return;
        setFeedTagDraft('');
        const current = await getFeedTags();
        if (current.some((t) => t.toLowerCase() === term.toLowerCase()))
            return;
        await persistFeedTags([...current, term]);
    };
    const removeFeedTag = async (term: string) => {
        const current = await getFeedTags();
        await persistFeedTags(current.filter((t) => t !== term));
    };
    const applyAppearance = (nextAmbient: boolean) => {
        setAmbient(nextAmbient);
        try {
            localStorage.setItem('vl_ambient', nextAmbient ? 'on' : 'off');
        }
        catch { }
        window.dispatchEvent(new Event('vl-ambient-changed'));
    };
    const [cacheLimitMB, setCacheLimitMB] = useState<number>(() => {
        const raw = Number(localStorage.getItem(CACHE_LIMIT_KEY));
        return Number.isFinite(raw) && raw >= CACHE_MIN_MB ? raw : 300;
    });
    const [cacheUsage, setCacheUsage] = useState<{
        usedMB: number;
        fileCount: number;
    } | null>(null);
    const [cacheUnit, setCacheUnit] = useState<'MB' | 'GB'>(() => (localStorage.getItem(CACHE_UNIT_KEY) === 'GB' ? 'GB' : 'MB'));
    const [cacheDraft, setCacheDraft] = useState('');
    const [cacheMenuOpen, setCacheMenuOpen] = useState(false);
    const applyCacheSettings = (data: any) => {
        const mb = Number(data?.maxSizeMB);
        if (Number.isFinite(mb) && mb > 0) {
            setCacheLimitMB(mb);
            try {
                localStorage.setItem(CACHE_LIMIT_KEY, String(mb));
            }
            catch { }
        }
        setCacheUsage({ usedMB: Number(data?.usedMB) || 0, fileCount: Number(data?.fileCount) || 0 });
    };
    const saveCacheLimit = async (mb: number) => {
        setCacheLimitMB(mb);
        try {
            localStorage.setItem(CACHE_LIMIT_KEY, String(mb));
        }
        catch { }
        try {
            const res = await axios.post('/api/cache/settings', { maxSizeMB: mb });
            applyCacheSettings(res?.data);
        }
        catch { }
    };
    useEffect(() => {
        setCacheDraft(String(cacheDisplayValue(cacheLimitMB, cacheUnit)));
    }, [cacheLimitMB, cacheUnit]);
    const commitCacheDraft = (raw: string = cacheDraft) => {
        const value = Number(raw.replace(',', '.'));
        if (!Number.isFinite(value) || value <= 0) {
            setCacheDraft(String(cacheDisplayValue(cacheLimitMB, cacheUnit)));
            return;
        }
        const mb = Math.min(CACHE_MAX_MB, Math.max(CACHE_MIN_MB, cacheValueToMB(value, cacheUnit)));
        setCacheDraft(String(cacheDisplayValue(mb, cacheUnit)));
        if (mb !== cacheLimitMB)
            saveCacheLimit(mb);
    };
    const changeCacheUnit = (unit: 'MB' | 'GB') => {
        setCacheUnit(unit);
        setCacheMenuOpen(false);
        try {
            localStorage.setItem(CACHE_UNIT_KEY, unit);
        }
        catch { }
    };
    useEffect(() => {
        axios.get('/api/cache/settings').then(res => {
            if (res?.data)
                applyCacheSettings(res.data);
        }).catch(() => { });
    }, []);
    useEffect(() => {
        getOfflineTracks().then(setDownloads).catch(err => {
            console.error('[Settings] Failed to load offline tracks:', err);
        });
        axios.get('/api/ytdlp/settings').then(res => {
            if (res?.data) {
                setYtdlpEnabled(res.data.enabled ?? true);
                setYtdlpFrequency(res.data.frequencyHours ?? 24);
                setYtdlpLastChecked(res.data.lastChecked ?? 0);
                setYtdlpStatus(res.data.lastStatus ?? '');
            }
        }).catch(() => { });
    }, [downloadedIds]);
    const saveYtdlpConfig = async (enabled: boolean, frequencyHours: number) => {
        setYtdlpEnabled(enabled);
        setYtdlpFrequency(frequencyHours);
        try {
            await axios.post('/api/ytdlp/settings', { enabled, frequencyHours });
        }
        catch { }
    };
    const handleCheckYtdlpNow = async () => {
        if (updatingYtdlp)
            return;
        setUpdatingYtdlp(true);
        try {
            const res = await axios.post('/api/ytdlp/update');
            if (res?.data?.settings) {
                setYtdlpLastChecked(res.data.settings.lastChecked ?? Date.now());
                setYtdlpStatus(res.data.settings.lastStatus || res.data.output || 'Checked');
            }
            else if (res?.data) {
                setYtdlpLastChecked(res.data.lastChecked ?? Date.now());
                setYtdlpStatus(res.data.lastStatus || res.data.output || 'Checked');
            }
        }
        catch {
            setYtdlpStatus('Failed to check for updates');
        }
        finally {
            setUpdatingYtdlp(false);
        }
    };
    const handleResetApp = async () => {
        if (!confirmReset) {
            setConfirmReset(true);
            return;
        }
        setResetting(true);
        try {
            await resetAllData();
            await axios.post('/api/reset').catch(() => { });
            localStorage.clear();
            window.location.href = '/';
        }
        catch (err) {
            console.error('[Settings] Reset failed:', err);
            alert('Reset failed: ' + ((err as Error)?.message || String(err)));
        }
        finally {
            setResetting(false);
        }
    };
    const handleOpenRepo = async () => {
        try {
            await invoke('open_repo');
        }
        catch (err) {
            console.warn('[Settings] Could not open repository link:', err);
            window.open('https://github.com/goataso/spoti', '_blank', 'noopener,noreferrer');
        }
    };
    const handleReportImages = (e: React.ChangeEvent<HTMLInputElement>) => {
        const input = e.target;
        const picked = Array.from(input.files || []).filter((f) => f.type.startsWith('image/'));
        input.value = '';
        if (picked.length === 0)
            return;
        const merged = [...reportImages, ...picked];
        if (merged.length > MAX_BUG_REPORT_IMAGES) {
            setReportImages(merged.slice(0, MAX_BUG_REPORT_IMAGES));
            setReportStatus({ ok: false, message: `You can attach up to ${MAX_BUG_REPORT_IMAGES} images.` });
        }
        else {
            setReportImages(merged);
            setReportStatus(null);
        }
    };
    const removeReportImage = (index: number) => {
        setReportImages((prev) => prev.filter((_, i) => i !== index));
    };
    const handleSendBugReport = async () => {
        const message = reportMessage.trim();
        if (!message) {
            setReportStatus({ ok: false, message: 'Please describe the problem first.' });
            return;
        }
        if (sendingReport)
            return;
        setSendingReport(true);
        setReportStatus(null);
        try {
            await submitBugReport({ message, version: APP_VERSION, images: reportImages });
            setReportMessage('');
            setReportImages([]);
            setReportStatus({ ok: true, message: 'Bug report sent. Thank you!' });
        }
        catch (err: any) {
            console.error('[Settings] Bug report failed:', err);
            setReportStatus({ ok: false, message: 'Could not send report: ' + (err?.message || String(err)) });
        }
        finally {
            setSendingReport(false);
        }
    };
    const saveBackupFile = async (data: any): Promise<string | null> => {
        const json = JSON.stringify(data, null, 2);
        const fileName = `spoti-backup-${new Date().toISOString().slice(0, 10)}.${BACKUP_EXT}`;
        if ('__TAURI_INTERNALS__' in window) {
            const path = await invoke<string | null>('save_backup_file', {
                defaultName: fileName,
                contents: json,
            });
            return path || null;
        }
        const blob = new Blob([json], { type: 'application/json' });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        document.body.appendChild(a);
        a.click();
        document.body.removeChild(a);
        URL.revokeObjectURL(url);
        return fileName;
    };
    const handleExportBackup = async () => {
        setExporting(true);
        setExportNote(null);
        try {
            const data = await getBackupData(backupOptions);
            const path = await saveBackupFile(data);
            if (path)
                setExportNote(`Saved to ${path}`);
        }
        catch (e) {
            alert('Backup export failed: ' + (e as Error)?.message);
        }
        finally {
            setExporting(false);
        }
    };
    const handleImportBackup = async (e: React.ChangeEvent<HTMLInputElement>) => {
        const input = e.target;
        const file = input.files?.[0];
        if (!file)
            return;
        setImportResult(null);
        if (file.size > MAX_IMPORT_BYTES) {
            const mb = Math.round(file.size / (1024 * 1024));
            setImportResult({
                ok: false,
                message: `Backup file is too large to import safely (${mb} MB). Export again without "Offline downloads".`,
            });
            input.value = '';
            return;
        }
        try {
            const text = await file.text();
            const data = JSON.parse(text);
            if (!data || data.app !== 'spoti') {
                setImportResult({ ok: false, message: 'Not a valid Spoti backup file.' });
                return;
            }
            const tree = buildBackupTree(data);
            setPendingMode('merge');
            setCustomSelected(new Set(collectLeafKeys(tree)));
            setCustomExpanded(new Set(tree.filter((n): n is BackupFolder => n.type === 'folder').map((n) => n.key)));
            setBackupSuggestion(false);
            setBackupNote(null);
            setBackupDoneForPending(false);
            setPendingBackup({ name: file.name, data });
        }
        catch (err: any) {
            console.error('[Settings] Could not read backup file:', err);
            setImportResult({ ok: false, message: 'Could not read backup file: ' + (err?.message || String(err)) });
        }
        finally {
            input.value = '';
        }
    };
    const handleConfirmRestore = async (withoutBackup = false) => {
        if (!pendingBackup || importing)
            return;
        if (pendingMode === 'custom' && customSelectedCount === 0)
            return;
        if (!withoutBackup && !backupDoneForPending) {
            setImporting(true);
            let existing = false;
            try {
                existing = await hasExistingData();
            }
            catch { }
            setImporting(false);
            if (existing) {
                setBackupSuggestion(true);
                setBackupNote(null);
                return;
            }
        }
        setImporting(true);
        setImportResult(null);
        try {
            let dataToRestore = pendingBackup.data;
            let options: BackupOptions;
            if (pendingMode === 'custom') {
                if (customSelectedCount === 0)
                    return;
                const custom = buildCustomRestore(pendingBackup.data, customSelected);
                dataToRestore = custom.data;
                options = custom.options;
            }
            else {
                options = restoreOptionsFromData(pendingBackup.data, pendingMode);
            }
            await restoreBackupData(dataToRestore, options);
            setPendingBackup(null);
            setImportResult({ ok: true, message: 'Data imported successfully. The app will reload.' });
            setTimeout(() => window.location.reload(), 1500);
        }
        catch (err: any) {
            console.error('[Settings] Import failed:', err);
            setImportResult({ ok: false, message: 'Import failed: ' + (err?.message || String(err)) });
        }
        finally {
            setImporting(false);
        }
    };
    const handleBackupBeforeRestore = async () => {
        if (backingUp)
            return;
        setBackingUp(true);
        setBackupNote(null);
        try {
            const data = await getBackupData(PRE_RESTORE_BACKUP_OPTIONS);
            const path = await saveBackupFile(data);
            if (!path) {
                setBackupNote('Backup cancelled. Nothing was changed — back up again or restore without a backup.');
                return;
            }
            setBackupDoneForPending(true);
            setBackupSuggestion(false);
            setBackupNote(`Backup saved to ${path}. Your picks are still here — click Restore to continue.`);
        }
        catch (e: any) {
            console.error('[Settings] Pre-restore backup failed:', e);
            setBackupNote('Backup failed: ' + (e?.message || String(e)));
        }
        finally {
            setBackingUp(false);
        }
    };
    const handleDelete = async (trackId: string, e: React.MouseEvent) => {
        e.stopPropagation();
        const track = downloads.find(t => t.id === trackId);
        if (track)
            onDeleteOffline(track);
    };
    const renderBackupNode = (node: BackupNode, depth: number): React.ReactNode => {
        const state = node.type === 'leaf'
            ? (customSelected.has(node.key) ? 'all' : 'none')
            : leafState(nodeLeaves(node), customSelected);
        const checked = state === 'all';
        const mixed = state === 'some';
        const isFolder = node.type === 'folder';
        const open = isFolder && customExpanded.has(node.key);
        const toggleCheck = () => toggleLeaves(isFolder ? nodeLeaves(node) : [node.key], !checked);
        return (<div key={node.key}>
                <div className="flex items-center gap-0.5 rounded-lg pr-2 hover:bg-white/5 transition-colors" style={{ paddingLeft: depth * 16 + 2 }}>
                    {isFolder ? (<button type="button" onClick={() => toggleCustomExpanded(node.key)} className="p-1 text-gray-500 hover:text-white rounded-md transition-colors shrink-0" aria-label={open ? `Collapse ${node.label}` : `Expand ${node.label}`} aria-expanded={open}>
                            <ChevronRight className={cn("size-3.5 transition-transform", open && "rotate-90")}/>
                        </button>) : (<span className="w-[22px] shrink-0"/>)}
                    <button type="button" role="checkbox" aria-checked={mixed ? 'mixed' : checked} onClick={toggleCheck} className="flex items-center gap-2 flex-1 min-w-0 py-1.5 text-left cursor-pointer select-none">
                        <span className={cn("size-4 rounded-[5px] border flex items-center justify-center shrink-0 transition-colors", checked || mixed
                ? "bg-blue-500 border-blue-500 text-white"
                : "border-white/25 bg-black/20")}>
                            {checked
                ? <Check className="size-3" strokeWidth={3}/>
                : mixed
                    ? <Minus className="size-3" strokeWidth={3}/>
                    : null}
                        </span>
                        {isFolder ? (open
                ? <FolderOpen className="size-3.5 text-blue-300 shrink-0"/>
                : <Folder className="size-3.5 text-blue-300/80 shrink-0"/>) : node.image ? (<img src={node.image} alt="" className="size-5 rounded object-cover shrink-0"/>) : (<Music2 className="size-3.5 text-gray-500 shrink-0"/>)}
                        <span className={cn("truncate text-xs", isFolder ? "font-semibold text-gray-100" : "text-gray-300")}>
                            {node.label}
                        </span>
                        {isFolder && node.hint ? (<span className="text-[10px] text-gray-500 shrink-0">({node.hint})</span>) : !isFolder && node.sub ? (<span className="text-[10px] text-gray-500 truncate">{node.sub}</span>) : null}
                    </button>
                </div>
                {isFolder && open && node.children.map((child) => renderBackupNode(child, depth + 1))}
            </div>);
    };
    return (<div className="mx-auto w-full max-w-3xl space-y-5 pt-2 pb-16">
            <div className="flex items-center gap-2.5">
                <Settings className="size-5 text-gray-400"/>
                <h1 className="text-2xl font-semibold text-white">Settings</h1>
            </div>

            
            <div role="tablist" aria-label="Settings sections" className="flex flex-wrap items-center gap-1 border-b border-white/10 sticky top-0 z-20 bg-[#0b0b0d]/90 backdrop-blur-sm">
                {TABS.map(({ id, label, icon: Icon }) => {
            const active = tab === id;
            return (<button key={id} type="button" role="tab" aria-selected={active} aria-controls={`settings-panel-${id}`} onClick={() => changeTab(id)} className={cn("flex items-center gap-2 px-3 py-2.5 text-xs font-medium border-b-2 -mb-px transition-colors", active
                    ? "border-white text-white"
                    : "border-transparent text-gray-400 hover:text-white")}>
                            <Icon className="size-3.5 shrink-0"/>
                            <span className="whitespace-nowrap">{label}</span>
                            {id === 'offline' && downloads.length > 0 && (<span className="text-[10px] leading-none text-gray-500">
                                    {downloads.length}
                                </span>)}
                        </button>);
        })}
            </div>

            
            {tab === 'config' && (<div id="settings-panel-config" role="tabpanel" className="bg-white/[0.02] border border-white/10 rounded-xl p-5 sm:p-6 space-y-5">
                    <div className="pb-1">
                        <h2 className="text-base font-semibold text-white">Config</h2>
                        <p className="text-gray-500 text-xs mt-0.5">Appearance and engine settings for this device.</p>
                    </div>

                    
                    <div className="flex items-center justify-between gap-4 pt-4 border-t border-white/5">
                        <div className="flex items-center gap-3">
                            <Sparkles className="size-4 text-gray-400"/>
                            <div>
                                <p className="text-sm font-semibold text-white">Dynamic background</p>
                                <p className="text-xs text-gray-500">Extracted from the album art, changes with each track.</p>
                            </div>
                        </div>
                        <button type="button" role="switch" aria-checked={ambient} onClick={() => applyAppearance(!ambient)} className={cn("w-12 h-6 rounded-full transition-colors relative shrink-0", ambient ? "bg-blue-500" : "bg-white/15")} title={ambient ? "Turn ambient background off" : "Turn ambient background on"}>
                            <div className={cn("size-5 bg-white rounded-full absolute top-0.5 transition-transform", ambient ? "translate-x-6" : "translate-x-0.5")}/>
                        </button>
                    </div>

                    <div className="rounded-xl bg-black/30 px-4 py-3 text-xs text-gray-400">
                        Colours are sampled from the current cover art on this device — nothing is uploaded.
                        Very grey or monochrome covers fall back to a soft neutral tint.
                    </div>

                    
                    <div className="pt-4 border-t border-white/5 space-y-3">
                        <div className="flex items-center gap-3">
                            <Settings className="size-4 text-gray-400"/>
                            <div>
                                <p className="text-sm font-semibold text-white">Home feed searches</p>
                                <p className="text-xs text-gray-500">Search terms used to build Home recommendations. Pick or edit them.</p>
                            </div>
                        </div>
                        <div className="flex flex-wrap items-center gap-1.5">
                            {feedTags.map((tag) => (<span key={tag} className="inline-flex items-center gap-1 rounded-full bg-white/6 border border-white/10 pl-3 pr-1 py-1 text-xs text-gray-300">
                                    <span>{tag}</span>
                                    <button type="button" onClick={() => removeFeedTag(tag)} className="p-0.5 rounded-full text-gray-500 hover:text-red-400 hover:bg-red-500/10 transition-colors" title="Remove search term" aria-label={`Remove ${tag}`}>
                                        <X className="size-3"/>
                                    </button>
                                </span>))}
                        </div>
                        <form className="flex items-center gap-2 max-w-sm" onSubmit={(e) => {
                e.preventDefault();
                addFeedTag();
            }}>
                            <input value={feedTagDraft} onChange={(e) => setFeedTagDraft(e.target.value)} placeholder="Add a search term…" className="flex-1 min-w-0 bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs text-white outline-none focus:border-white/25 placeholder:text-gray-600"/>
                            <button type="submit" disabled={!feedTagDraft.trim()} className="px-3 py-2 rounded-xl bg-white/10 hover:bg-white/15 text-xs font-bold text-white transition-colors disabled:opacity-40">Add</button>
                        </form>
                    </div>

                    
                    <div className="flex items-center justify-between gap-4 pt-4 border-t border-white/5">
                        <div className="flex items-center gap-3">
                            <HardDrive className="size-4 text-gray-400"/>
                            <div>
                                <p className="text-sm font-semibold text-white">Stream cache</p>
                                <p className="text-xs text-gray-500">
                                    {cacheUsage
                ? `${cacheUsage.usedMB} MB used · ${cacheUsage.fileCount} files`
                : 'Downloaded audio kept on disk for instant replays.'}
                                </p>
                            </div>
                        </div>
                        <div className="relative flex items-center gap-1.5" onBlur={(e) => {
                if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                    setCacheMenuOpen(false);
                }
            }}>
                            <div className="flex items-center bg-black/40 border border-white/10 rounded-xl overflow-hidden focus-within:border-white/25">
                                <input type="text" inputMode="decimal" value={cacheDraft} onChange={(e) => setCacheDraft(e.target.value)} onFocus={() => setCacheMenuOpen(true)} onBlur={() => commitCacheDraft()} onKeyDown={(e) => {
                if (e.key === 'Enter') {
                    commitCacheDraft();
                    setCacheMenuOpen(false);
                    e.currentTarget.blur();
                }
                else if (e.key === 'Escape') {
                    setCacheMenuOpen(false);
                    e.currentTarget.blur();
                }
            }} className="w-14 bg-transparent pl-3 pr-1 py-2 text-xs text-white outline-none" aria-label="Stream cache limit"/>
                                <button type="button" onClick={() => setCacheMenuOpen((open) => !open)} className="px-1.5 py-2 text-gray-400 hover:text-white transition-colors" aria-label="Show cache size presets" aria-expanded={cacheMenuOpen}>
                                    <ChevronDown className={cn("size-3.5 transition-transform", cacheMenuOpen && "rotate-180")}/>
                                </button>
                            </div>

                            <select value={cacheUnit} onChange={(e) => changeCacheUnit(e.target.value as 'MB' | 'GB')} className="bg-black/40 border border-white/10 rounded-xl px-2 py-2 text-xs text-white outline-none" aria-label="Stream cache unit">
                                <option value="MB">MB</option>
                                <option value="GB">GB</option>
                            </select>

                            {cacheMenuOpen && (<div className="absolute right-0 top-full z-30 mt-2 w-28 overflow-hidden rounded-xl border border-white/10 bg-[#141418]/95 p-1 shadow-[0_18px_50px_rgba(0,0,0,0.6)] backdrop-blur-xl">
                                    {CACHE_PRESETS[cacheUnit].map((value) => (<button key={value} type="button" onMouseDown={(e) => e.preventDefault()} onClick={() => {
                        setCacheMenuOpen(false);
                        commitCacheDraft(String(value));
                    }} className={cn("w-full text-left px-2.5 py-1.5 rounded-lg text-xs transition-colors", value === cacheDisplayValue(cacheLimitMB, cacheUnit)
                        ? "text-white bg-white/10 font-semibold"
                        : "text-gray-400 hover:text-white hover:bg-white/5")}>
                                            {value} {cacheUnit}
                                        </button>))}
                                </div>)}
                        </div>
                    </div>

                    {cacheLimitMB < CACHE_WARN_MB && (<div className="flex items-start gap-2.5 rounded-xl bg-amber-500/10 px-4 py-3 text-xs text-amber-200/90 ring-1 ring-inset ring-amber-400/20">
                            <AlertTriangle className="mt-0.5 size-3.5 shrink-0 text-amber-300/90"/>
                            <span>
                                Below {CACHE_WARN_MB} MB the cache fits only a few songs, so older ones are evicted and
                                must be downloaded again. If the limit is smaller than one song, only the song you just
                                played is kept. Raise the limit if music stops starting.
                            </span>
                        </div>)}

                    <div className="rounded-xl bg-black/30 px-4 py-3 text-xs text-gray-400">
                        Least recently played tracks are removed automatically once the limit is reached.
                    </div>

                    
                    <div className="flex items-center justify-between gap-4 pt-4 border-t border-white/5">
                        <div className="flex items-center gap-3">
                            <RefreshCw className={cn("size-4 text-gray-400", updatingYtdlp && "animate-spin")}/>
                            <div>
                                <p className="text-sm font-semibold text-white">yt-dlp Auto-Update</p>
                                <p className="text-xs text-gray-500">Keep the streaming & download engine up to date.</p>
                            </div>
                        </div>
                        <button type="button" role="switch" aria-checked={ytdlpEnabled} onClick={() => saveYtdlpConfig(!ytdlpEnabled, ytdlpFrequency)} className={cn("w-12 h-6 rounded-full transition-colors relative shrink-0", ytdlpEnabled ? "bg-green-500" : "bg-white/15")} title={ytdlpEnabled ? "Disable auto-update" : "Enable auto-update"}>
                            <div className={cn("size-5 bg-white rounded-full absolute top-0.5 transition-transform", ytdlpEnabled ? "translate-x-6" : "translate-x-0.5")}/>
                        </button>
                    </div>

                    <div className="flex flex-wrap items-center justify-between gap-4">
                        <div className="flex items-center gap-3">
                            <span className="text-xs font-semibold text-gray-400">Check Frequency</span>
                            <select value={ytdlpFrequency} disabled={!ytdlpEnabled} onChange={(e) => saveYtdlpConfig(ytdlpEnabled, Number(e.target.value))} className="bg-black/40 border border-white/10 rounded-xl px-3 py-2 text-xs text-white outline-none disabled:opacity-40">
                                <option value={12}>Every 12 hours</option>
                                <option value={24}>Daily (24h)</option>
                                <option value={72}>Every 3 days</option>
                                <option value={168}>Weekly</option>
                            </select>
                        </div>

                        <button type="button" onClick={handleCheckYtdlpNow} disabled={updatingYtdlp} className="px-4 py-2 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-colors disabled:opacity-50">
                            {updatingYtdlp ? 'Checking…' : 'Check Now'}
                        </button>
                    </div>

                    {(ytdlpStatus || ytdlpLastChecked > 0) && (<div className="text-xs text-gray-400 bg-black/30 rounded-xl px-4 py-2.5 flex items-center justify-between gap-4">
                            <span className="truncate">{ytdlpStatus || 'Ready'}</span>
                            {ytdlpLastChecked > 0 && (<span className="text-gray-500 shrink-0">
                                    Last checked: {new Date(ytdlpLastChecked).toLocaleString()}
                                </span>)}
                        </div>)}
                </div>)}

            
            {tab === 'offline' && (<div id="settings-panel-offline" role="tabpanel" className="bg-white/[0.02] border border-white/10 rounded-xl p-5 sm:p-6 space-y-5">
                    <div className="pb-1">
                        <h2 className="text-base font-semibold text-white">Offline Library</h2>
                        <p className="text-gray-500 text-xs mt-0.5">{downloads.length} tracks stored locally.</p>
                    </div>

                    {downloads.length === 0 ? (<div className="py-12 text-center bg-black/40 rounded-2xl border border-white/5 border-dashed">
                            <p className="text-gray-500 text-sm">Your offline vault is empty.</p>
                        </div>) : (<div className="flex flex-col gap-2 max-h-[420px] overflow-y-auto pr-2 custom-scrollbar">
                            {downloads.map((track) => (<div key={track.id} onClick={() => onPlay(track)} className="flex items-center gap-4 bg-black/20 hover:bg-white/5 border border-white/5 rounded-2xl px-4 py-3 group cursor-pointer transition-all">
                                    <img src={track.imageUrl} alt={track.name} className="size-11 rounded-xl object-cover shadow-lg"/>
                                    <div className="flex-1 min-w-0">
                                        <p className="text-white text-sm font-bold truncate">{track.name}</p>
                                        <p className="text-gray-500 text-xs truncate">{track.artist}</p>
                                    </div>
                                    <div className="flex items-center gap-1 opacity-0 group-hover:opacity-100 transition-all">
                                        <button type="button" onClick={(e) => handleDelete(track.id, e)} className="p-2.5 text-gray-500 hover:text-red-500 hover:bg-red-500/10 rounded-xl transition-all" title="Delete offline track">
                                            <Trash2 className="size-4"/>
                                        </button>
                                        <div className="p-2.5 text-white bg-white/10 rounded-xl">
                                            <Play className="size-4 fill-current"/>
                                        </div>
                                    </div>
                                </div>))}
                        </div>)}
                </div>)}

            
            {tab === 'backup' && (<div id="settings-panel-backup" role="tabpanel" className="bg-white/[0.02] border border-white/10 rounded-xl p-5 sm:p-6 space-y-5">
                    <div className="pb-1">
                        <h2 className="text-base font-semibold text-white">Data Backup</h2>
                        <p className="text-gray-500 text-xs mt-0.5">Export or import your liked tracks, playlists, history, and settings to move your data between devices.</p>
                    </div>

                    <div>
                        <p className="text-xs font-semibold text-gray-400 uppercase tracking-wider mb-3">What to export</p>
                        <div className="grid grid-cols-1 md:grid-cols-2 gap-2 text-sm">
                            {([
                ['likedTracks', 'Liked tracks'],
                ['playlists', 'Playlists'],
                ['history', 'Listening history'],
                ['dislikedTracks', 'Disliked tracks'],
                ['settings', 'Settings (tags, shuffle)'],
                ['queue', 'Playback queue'],
                ['searchHistory', 'Search history'],
                ['downloadedTracks', 'Offline downloads (audio included, larger file)'],
            ] as [
                keyof BackupOptions,
                string
            ][]).map(([key, label]) => (<label key={key} className="flex items-center gap-3 bg-black/30 rounded-xl px-3 py-2.5 cursor-pointer hover:bg-white/5 transition-colors">
                                    <input type="checkbox" checked={Boolean(backupOptions[key])} onChange={(e) => setBackupOptions({ ...backupOptions, [key]: e.target.checked })} className="size-4 accent-blue-500"/>
                                    <span className="text-gray-300 text-xs">{label}</span>
                                </label>))}
                        </div>
                    </div>

                    <div className="flex flex-wrap items-center gap-3">
                        <button type="button" onClick={handleExportBackup} disabled={exporting} className="px-4 py-2 rounded-lg bg-white text-black hover:bg-gray-200 text-xs font-semibold transition-colors disabled:opacity-50 flex items-center gap-2">
                            <Download className="size-4"/>
                            {exporting ? 'Exporting…' : 'Export backup'}
                        </button>

                        <label className={cn("cursor-pointer px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-gray-200 text-xs font-medium transition-colors flex items-center gap-2", importing && "opacity-50 pointer-events-none")}>
                            <Upload className="size-4"/>
                            <span>Restore backup</span>
                            <input type="file" accept={`.${BACKUP_EXT},.json,application/json`} onChange={handleImportBackup} disabled={importing} className="hidden"/>
                        </label>
                    </div>

                    {exportNote && (<div className="rounded-xl px-3 py-2.5 text-xs font-semibold bg-green-500/10 border border-green-500/20 text-green-400 break-all">
                            {exportNote}
                        </div>)}

                    {importResult && (<div className={cn("rounded-xl px-3 py-2.5 text-xs font-semibold flex items-center gap-2", importResult.ok
                    ? "bg-green-500/10 border border-green-500/20 text-green-400"
                    : "bg-red-500/10 border border-red-500/20 text-red-400")}>
                            {importResult.ok
                    ? <span>✓ {importResult.message}</span>
                    : <><AlertTriangle className="size-4 shrink-0"/><span>{importResult.message}</span></>}
                        </div>)}
                </div>)}

            
            {tab === 'info' && (<div id="settings-panel-info" role="tabpanel" className="bg-white/[0.02] border border-white/10 rounded-xl p-5 sm:p-6 space-y-5">
                    <div className="pb-1">
                        <h2 className="text-base font-semibold text-white">Info</h2>
                        <p className="text-gray-500 text-xs mt-0.5">Application details, bug reports, and local data reset.</p>
                    </div>

                    <div className="divide-y divide-white/5 text-sm">
                        <div className="flex items-center justify-between gap-4 py-2.5">
                            <span className="text-gray-500">Application</span>
                            <span className="text-gray-200 font-medium">Spoti <span className="text-amber-300/80 text-xs">(Late Alpha)</span></span>
                        </div>
                        <div className="flex items-center justify-between gap-4 py-2.5">
                            <span className="text-gray-500">Version</span>
                            <span className="font-mono text-xs text-gray-300">{APP_VERSION}</span>
                        </div>
                        <div className="flex items-center justify-between gap-4 py-2.5">
                            <span className="text-gray-500">Repository</span>
                            <button type="button" onClick={handleOpenRepo} className="inline-flex items-center gap-1.5 text-xs font-medium text-blue-400 hover:text-blue-300 transition-colors">
                                github.com/goataso/spoti
                                <ExternalLink className="size-3"/>
                            </button>
                        </div>
                    </div>

                    <div className="pt-5 border-t border-white/10 space-y-3">
                        <div className="flex items-start gap-2.5">
                            <Bug className="mt-0.5 size-4 text-gray-400 shrink-0"/>
                            <div>
                                <h3 className="text-sm font-semibold text-white">Bug report</h3>
                                <p className="text-xs text-gray-500 mt-0.5">Describe what happened. Server logs are attached automatically, and images are converted to WebP before sending.</p>
                            </div>
                        </div>
                        <textarea value={reportMessage} onChange={(e) => setReportMessage(e.target.value)} rows={4} placeholder="What happened? Steps to reproduce…" disabled={sendingReport} className="w-full resize-y bg-black/30 border border-white/10 rounded-lg px-3 py-2 text-sm text-white outline-none focus:border-white/25 placeholder:text-gray-600 disabled:opacity-60"/>
                        <div className="flex flex-wrap items-center gap-2">
                            <label className={cn("cursor-pointer inline-flex items-center gap-1.5 px-3 py-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-xs font-medium text-gray-200 transition-colors", sendingReport && "opacity-50 pointer-events-none")}>
                                <ImagePlus className="size-3.5"/>
                                Add images
                                <input type="file" accept="image/*" multiple className="hidden" onChange={handleReportImages} disabled={sendingReport}/>
                            </label>
                            <span className="text-[11px] text-gray-500">{reportImages.length}/{MAX_BUG_REPORT_IMAGES} images</span>
                            {reportImages.map((file, index) => (<span key={`${file.name}-${index}`} className="inline-flex items-center gap-1 rounded-md bg-white/5 border border-white/10 pl-2 pr-1 py-1 text-[11px] text-gray-300 max-w-[200px]">
                                    <span className="truncate">{file.name}</span>
                                    <button type="button" onClick={() => removeReportImage(index)} disabled={sendingReport} className="p-0.5 text-gray-500 hover:text-white rounded transition-colors" aria-label={`Remove ${file.name}`}>
                                        <X className="size-3"/>
                                    </button>
                                </span>))}
                        </div>
                        <div className="flex flex-wrap items-center justify-between gap-3">
                            <span className="text-[11px] text-gray-500">Includes server.log and server-errors.log.</span>
                            <button type="button" onClick={handleSendBugReport} disabled={sendingReport || !reportMessage.trim()} className="inline-flex items-center gap-1.5 px-4 py-2 rounded-lg bg-white text-black hover:bg-gray-200 text-xs font-semibold transition-colors disabled:opacity-40">
                                <Send className="size-3.5"/>
                                {sendingReport ? 'Sending…' : 'Send report'}
                            </button>
                        </div>
                        {reportStatus && (<div className={cn("rounded-lg px-3 py-2.5 text-xs font-medium flex items-start gap-2", reportStatus.ok
                    ? "bg-emerald-500/10 border border-emerald-500/20 text-emerald-300"
                    : "bg-red-500/10 border border-red-500/20 text-red-300")}>
                                {reportStatus.ok ? <Check className="mt-0.5 size-3.5 shrink-0"/> : <AlertTriangle className="mt-0.5 size-3.5 shrink-0"/>}
                                <span className="break-words">{reportStatus.message}</span>
                            </div>)}
                    </div>

                    <div className="pt-5 border-t border-white/10">
                        <div className="flex items-start gap-2.5">
                            <RotateCcw className="mt-0.5 size-4 text-red-400/80 shrink-0"/>
                            <div>
                                <h3 className="text-sm font-semibold text-white">Reset app</h3>
                                <p className="text-xs text-gray-500 mt-0.5">Delete all local and cached data, including offline music, lyrics, playlists, history, and settings.</p>
                            </div>
                        </div>
                        <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
                            {confirmReset && (<button type="button" onClick={() => setConfirmReset(false)} disabled={resetting} className="px-4 py-2 rounded-lg bg-white/5 hover:bg-white/10 border border-white/10 text-gray-200 text-xs font-medium transition-colors">
                                    Cancel
                                </button>)}
                            <button type="button" onClick={handleResetApp} disabled={resetting} className="px-4 py-2 rounded-lg border border-red-500/40 text-red-300 hover:bg-red-500/10 text-xs font-medium transition-colors disabled:opacity-50">
                                {resetting ? 'Resetting…' : (confirmReset ? 'Confirm Reset Everything' : 'Reset App')}
                            </button>
                        </div>
                    </div>
                </div>)}

            
            {pendingBackup && createPortal((<div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 pb-28" onClick={closeRestoreDialog}>
                    <div role="dialog" aria-modal="true" aria-label="Restore backup" className="w-full max-w-2xl rounded-2xl bg-[#121212] border border-white/10 shadow-2xl max-h-full flex flex-col" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-start gap-3 p-5 pb-4 border-b border-white/5">
                            <div className="size-10 rounded-xl bg-blue-500/10 flex items-center justify-center text-blue-400 shrink-0">
                                <Upload className="size-5"/>
                            </div>
                            <div className="min-w-0 flex-1">
                                <h3 className="text-white font-bold text-lg">Restore backup</h3>
                                <p className="text-xs text-gray-500 truncate">{pendingBackup.name}</p>
                            </div>
                            <button type="button" onClick={() => setShowRestoreHelp(true)} className="p-1.5 hover:bg-white/10 rounded-lg text-gray-400 hover:text-white transition-colors shrink-0" title="What do these modes do?">
                                <HelpCircle className="size-4"/>
                            </button>
                        </div>

                        <div className="p-5 space-y-4 overflow-y-auto custom-scrollbar">
                            <div role="radiogroup" aria-label="Restore mode" className="grid grid-cols-2 sm:grid-cols-4 gap-2">
                                {RESTORE_CHOICES.map((m) => {
                const active = pendingMode === m.value;
                return (<button key={m.value} type="button" role="radio" aria-checked={active} onClick={() => setPendingMode(m.value)} className={cn("text-left cursor-pointer rounded-xl border px-3 py-2.5 text-xs transition-colors", active
                        ? "border-blue-500 bg-blue-500/10 text-blue-300"
                        : "border-white/10 text-gray-400 hover:border-white/30 hover:text-white")}>
                                            <span className={cn("block font-bold", active && "text-blue-400")}>{m.label}</span>
                                            <span className={cn("block text-[10px] mt-0.5", active ? "opacity-100" : "opacity-70")}>{m.desc}</span>
                                        </button>);
            })}
                            </div>

                            <p className="text-xs text-gray-400 leading-relaxed">{RESTORE_MODE_HINTS[pendingMode]}</p>

                            {pendingMode === 'custom' && (<div className="rounded-xl border border-white/10 bg-black/30 overflow-hidden">
                                    <div className="flex flex-wrap items-center justify-between gap-2 px-3 py-2 border-b border-white/5">
                                        <span className="text-xs text-gray-400">
                                            <span className="text-white font-semibold">{customSelectedCount}</span>
                                            {' / '}{backupLeafKeys.length} items selected
                                        </span>
                                        <div className="flex items-center gap-1.5">
                                            <button type="button" onClick={() => toggleLeaves(backupLeafKeys, true)} className="px-2.5 py-1 rounded-lg bg-white/10 hover:bg-white/20 text-[11px] font-semibold text-white transition-colors">
                                                Select all
                                            </button>
                                            <button type="button" onClick={() => toggleLeaves(backupLeafKeys, false)} className="px-2.5 py-1 rounded-lg bg-white/5 hover:bg-white/10 text-[11px] font-semibold text-gray-300 transition-colors">
                                                Clear
                                            </button>
                                        </div>
                                    </div>
                                    {backupLeafKeys.length === 0 ? (<p className="px-3 py-6 text-xs text-gray-500 text-center">This backup file has no data to pick.</p>) : (<div className="max-h-[320px] overflow-y-auto custom-scrollbar p-1.5">
                                            {backupTree.map((node) => renderBackupNode(node, 0))}
                                        </div>)}
                                </div>)}

                            {backupSuggestion && (<div className="flex items-start gap-2.5 rounded-xl bg-amber-500/10 px-4 py-3 ring-1 ring-inset ring-amber-400/20">
                                    <AlertTriangle className="mt-0.5 size-4 shrink-0 text-amber-300"/>
                                    <div>
                                        <p className="text-sm font-semibold text-amber-100">You already have data in Spoti</p>
                                        <p className="text-xs text-amber-200/80 mt-1 leading-relaxed">
                                            Restoring can overwrite it. Make a full backup first — everything except offline
                                            downloads. After saving, this window stays open with your picks so you can continue.
                                        </p>
                                    </div>
                                </div>)}

                            {backupNote && (<div className={cn("rounded-xl px-3 py-2.5 text-xs font-semibold break-all", backupNote.startsWith('Backup saved')
                    ? "bg-green-500/10 border border-green-500/20 text-green-400"
                    : "bg-amber-500/10 border border-amber-500/20 text-amber-200")}>
                                    {backupNote}
                                </div>)}
                        </div>

                        <div className="flex flex-wrap items-center justify-end gap-2 p-5 pt-4 border-t border-white/5">
                            {backupSuggestion ? (<>
                                    <button type="button" onClick={closeRestoreDialog} disabled={backingUp} className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-colors disabled:opacity-50">
                                        Cancel
                                    </button>
                                    <button type="button" onClick={() => handleConfirmRestore(true)} disabled={backingUp || importing} className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-colors disabled:opacity-50">
                                        Restore without backup
                                    </button>
                                    <button type="button" onClick={handleBackupBeforeRestore} disabled={backingUp} className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition-colors disabled:opacity-50 flex items-center gap-2">
                                        <Download className="size-4"/>
                                        {backingUp ? 'Saving backup…' : 'Back up first'}
                                    </button>
                                </>) : (<>
                                    <button type="button" onClick={closeRestoreDialog} disabled={importing} className="px-4 py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-colors disabled:opacity-50">
                                        Cancel
                                    </button>
                                    <button type="button" onClick={() => handleConfirmRestore()} disabled={importing || (pendingMode === 'custom' && customSelectedCount === 0)} className="px-5 py-2.5 rounded-xl bg-blue-600 hover:bg-blue-500 text-white text-xs font-bold transition-colors disabled:opacity-50">
                                        {importing ? 'Restoring…' : 'Restore'}
                                    </button>
                                </>)}
                        </div>
                    </div>
                </div>), document.body)}

            
            {showRestoreHelp && createPortal((<div className="fixed inset-0 z-[100] flex items-center justify-center bg-black/70 backdrop-blur-sm p-4 pb-28" onClick={() => setShowRestoreHelp(false)}>
                    <div className="w-full max-w-md rounded-2xl bg-[#121212] border border-white/10 shadow-2xl p-6 max-h-full overflow-y-auto" onClick={(e) => e.stopPropagation()}>
                        <div className="flex items-center gap-2 mb-4">
                            <HelpCircle className="size-5 text-blue-400"/>
                            <h3 className="text-white font-bold text-lg">Restore modes explained</h3>
                        </div>
                        <div className="space-y-4 text-sm text-gray-300">
                            <div className="flex gap-3">
                                <div className="w-16 shrink-0 text-blue-400 font-bold text-xs pt-0.5">Merge</div>
                                <div>
                                    <p className="text-white font-semibold">Add new data, keep what you already have.</p>
                                    <p className="text-gray-500 text-xs mt-1">Existing tracks, playlists, and history stay untouched. Only items not already in your library are added. Safest option — nothing is deleted.</p>
                                </div>
                            </div>
                            <div className="flex gap-3">
                                <div className="w-16 shrink-0 text-amber-400 font-bold text-xs pt-0.5">Overwrite</div>
                                <div>
                                    <p className="text-white font-semibold">Replace matching items, keep the rest.</p>
                                    <p className="text-gray-500 text-xs mt-1">If a track or playlist with the same ID exists, the backup version overwrites it. Anything not in the backup stays as-is. Nothing is deleted.</p>
                                </div>
                            </div>
                            <div className="flex gap-3">
                                <div className="w-16 shrink-0 text-red-400 font-bold text-xs pt-0.5">Replace</div>
                                <div>
                                    <p className="text-white font-semibold">Wipe everything, then import.</p>
                                    <p className="text-gray-500 text-xs mt-1">All selected data (liked tracks, playlists, history, etc.) is deleted first, then replaced with the backup. Only the imported data remains. Use with care.</p>
                                </div>
                            </div>
                            <div className="flex gap-3">
                                <div className="w-16 shrink-0 text-emerald-400 font-bold text-xs pt-0.5">Custom</div>
                                <div>
                                    <p className="text-white font-semibold">Pick exactly what to import.</p>
                                    <p className="text-gray-500 text-xs mt-1">Shows the backup contents in folders — playlists, their songs, liked tracks, history and more. Check what you want. A playlist is created with only the songs you checked, and selected items replace matching ones without deleting anything else.</p>
                                </div>
                            </div>
                        </div>
                        <p className="text-[11px] text-gray-500 mt-4">Pick a backup file first, then choose one of these modes in the restore window.</p>
                        <div className="mt-6">
                            <button type="button" onClick={() => setShowRestoreHelp(false)} className="w-full py-2.5 rounded-xl bg-white/10 hover:bg-white/20 text-white text-xs font-bold transition-colors">
                                Got it
                            </button>
                        </div>
                    </div>
                </div>), document.body)}
        </div>);
};
