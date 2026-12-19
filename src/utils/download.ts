import { Track } from '../types';
import { getCachedLyrics, setCachedLyrics, saveDownloadedTrack } from '../db';
import { getLyrics } from './lyrics';
import axios, { host } from './axios';
export async function downloadTrackOffline(track: Track): Promise<void> {
    let lyrics = await getCachedLyrics(track.id);
    if (!lyrics) {
        lyrics = await getLyrics(track.name, track.artist, track.id);
        if (lyrics) {
            await setCachedLyrics(track.id, lyrics);
        }
    }
    const response = await axios.post(`/api/download/${track.id}`, {
        track: track.name,
        artist: track.artist,
        trackData: track
    });
    if (!response?.data?.success) {
        throw new Error('Server download failed');
    }
    const infoResponse = await fetch(`${host}/api/stream/${track.id}`);
    if (!infoResponse.ok)
        throw new Error('Failed to fetch audio stream for local saving');
    const arrayBuffer = await infoResponse.arrayBuffer();
    const bytes = new Uint8Array(arrayBuffer);
    let binary = '';
    const chunkSize = 0x8000;
    for (let i = 0; i < bytes.length; i += chunkSize) {
        binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
    }
    const base64 = btoa(binary);
    await saveDownloadedTrack(track, base64, lyrics ?? { plainLyrics: null, syncedLyrics: null });
    await axios.post('/api/cache/release', { ids: [track.id] }).catch(() => { });
}
