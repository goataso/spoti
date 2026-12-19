import axios from './axios.ts';
export async function getLyrics(track: string, artist: string, id?: string, signal?: AbortSignal, duration?: number): Promise<any> {
    const params: Record<string, string | number | undefined> = { track, artist, id };
    if (duration && duration > 0) params.duration = Math.round(duration);
    const res = await axios.get('/api/lyrics', { params, signal });
    return res?.data;
}
