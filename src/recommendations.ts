import axios from './utils/axios';
import { Track } from './types';
import { getLikedTracks, getHistory, getDislikedTracks, getPlayEvents, getFeedTags, } from './db';
export interface RecommendOptions {
    seed?: Track | null;
    excludeIds?: Set<string>;
    limit?: number;
}
interface TasteProfile {
    artists: Map<string, number>;
    tags: Map<string, number>;
    dislikedIds: Set<string>;
    dislikedArtists: Map<string, number>;
    playedAt: Map<string, number>;
    likedIds: Set<string>;
}
const DAY = 86400000;
const normalize = (value?: string) => (value || '')
    .normalize('NFKD')
    .toLowerCase()
    .replace(/&/g, ' and ')
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .replace(/\s+/g, ' ')
    .trim();
// Mirrors server.rs OFF_TOPIC_TITLE: a negative-only keyword blocklist for
// uploads that look like off-topic video content, not a music classifier.
const OFF_TOPIC_TITLE = /\b(?:tr[aá]ilers?|teasers?|promos?|previews?|pvs?|cms?|commercials?|announcements?|lineups?|game\s+vault|reviews?|reactions?|interviews?|behind\s+the\s+scenes|making\s+of|full\s+movie|movie\s+clips?|episodes?|scenes?|recaps?|explained|unboxing|first\s+look|opening\s+ceremony|worth\s+it|season\s+\d+|cour\s+\d+|manga|how\s+to|tutorials?|tips?\b|itching|itchy|rashes?|symptoms?|treatments?|diagnos(?:is|ed)|medical|medicine|healthcare|health\s+tips|skincare|skin\s+care|makeup|workout|weight\s+loss|recipes?|cooking|vlogs?|podcasts?|asmr|relief\s+[-–—|]\s+\w)\b/i;
export const isOffTopicTrack = (track: {
    name?: string;
} | null | undefined) => !!track && OFF_TOPIC_TITLE.test(track.name || '');
const artistKey = (artist?: string) => normalize(artist)
    .replace(/\s*-\s*topic$/, '')
    .replace(/\s*(vevo|official|music|records|channel)$/, '')
    .trim();
const titleKey = (title?: string) => normalize(title)
    .replace(/\b(official|video|audio|lyrics?|lyric|visualizer|remaster(ed)?|hd|hq|mv|m v|explicit|clean)\b/g, ' ')
    .replace(/\b(feat|ft)\b.*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
const clamp = (n: number, min: number, max: number) => Math.max(min, Math.min(max, n));
async function buildProfile(): Promise<TasteProfile> {
    const [liked, history, disliked, events] = await Promise.all([
        getLikedTracks(),
        getHistory(),
        getDislikedTracks(),
        getPlayEvents(1500),
    ]);
    const profile: TasteProfile = {
        artists: new Map(),
        tags: new Map(),
        dislikedIds: new Set(disliked.map(t => t.id)),
        dislikedArtists: new Map(),
        playedAt: new Map(history.map(t => [t.id, Date.now() - DAY])),
        likedIds: new Set(liked.map(t => t.id)),
    };
    const bump = (map: Map<string, number>, key: string, weight: number) => {
        if (!key)
            return;
        map.set(key, (map.get(key) || 0) + weight);
    };
    for (const track of liked) {
        if (isOffTopicTrack(track))
            continue;
        const artist = artistKey(track.artist);
        bump(profile.artists, artist, 6);
        for (const tag of track.tags || [])
            bump(profile.tags, normalize(tag), 3);
    }
    for (const event of events) {
        let track: Track;
        try {
            track = JSON.parse(event.data);
        }
        catch {
            continue;
        }
        if (isOffTopicTrack(track))
            continue;
        const artist = artistKey(track.artist);
        if (event.event === 'dislike')
            bump(profile.dislikedArtists, artist, 1);
        if (event.ts > (profile.playedAt.get(track.id) || 0))
            profile.playedAt.set(track.id, event.ts);
        if (event.event === 'like' || event.event === 'unlike')
            continue;
        const weight = event.event === 'complete' ? 1.2 :
            event.event === 'play' ? 0.4 :
                event.event === 'skip' ? -1.4 :
                    event.event === 'dislike' ? -6 : 0;
        if (!weight)
            continue;
        bump(profile.artists, artist, weight);
        for (const tag of track.tags || [])
            bump(profile.tags, normalize(tag), weight * 0.5);
    }
    return profile;
}
function scoreCandidate(track: Track, profile: TasteProfile, seed: Track | null | undefined, now: number): number {
    const artist = artistKey(track.artist);
    let score = 0.5;
    const artistWeight = profile.artists.get(artist) || 0;
    score += clamp(artistWeight * 0.55, -6, 6);
    for (const tag of track.tags || []) {
        score += clamp((profile.tags.get(normalize(tag)) || 0) * 0.35, -2, 3);
    }
    if (seed && artistKey(seed.artist) === artist)
        score += 2.5;
    score -= (profile.dislikedArtists.get(artist) || 0) * 4;
    const played = profile.playedAt.get(track.id);
    if (played && !profile.likedIds.has(track.id)) {
        const days = (now - played) / DAY;
        if (days < 1)
            score -= 5;
        else if (days < 3)
            score -= 3;
        else if (days < 7)
            score -= 1.5;
        else if (days < 30)
            score -= 0.5;
    }
    if (!track.duration || track.duration < 45 || track.duration > 900)
        score -= 4;
    score += Math.random() * 0.8;
    return score;
}
async function collectCandidates(seed: Track | null | undefined, profile: TasteProfile): Promise<Track[]> {
    const requests: Promise<any>[] = [];
    if (seed?.id && !isOffTopicTrack(seed))
        requests.push(axios.get(`/api/radio/${seed.id}`));
    const topArtists = [...profile.artists.entries()]
        .filter(([artist, weight]) => artist && weight > 0 && (profile.dislikedArtists.get(artist) || 0) < 2)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 3)
        .map(([artist]) => artist);
    const topTags = [...profile.tags.entries()]
        .filter(([, weight]) => weight > 0)
        .sort((a, b) => b[1] - a[1])
        .slice(0, 2)
        .map(([tag]) => tag);
    for (const artist of topArtists)
        requests.push(axios.get('/api/search', { params: { q: artist } }));
    for (const tag of topTags)
        requests.push(axios.get('/api/search', { params: { q: tag } }));
    if (!topArtists.length && !topTags.length) {
        try {
            const feeds = await getFeedTags();
            for (const tag of feeds.slice(0, 2))
                requests.push(axios.get('/api/search', { params: { q: tag } }));
        }
        catch { }
    }
    if (!requests.length)
        return [];
    const settled = await Promise.allSettled(requests);
    const candidates: Track[] = [];
    for (const result of settled) {
        if (result.status !== 'fulfilled')
            continue;
        const results = result.value?.data?.results;
        if (Array.isArray(results))
            candidates.push(...results);
    }
    return candidates;
}
export async function getRecommendations(options: RecommendOptions = {}): Promise<Track[]> {
    const { seed = null, excludeIds = new Set<string>(), limit = 16 } = options;
    const profile = await buildProfile();
    const candidates = await collectCandidates(seed, profile);
    const now = Date.now();
    const seen = new Set<string>();
    const ranked: {
        track: Track;
        score: number;
    }[] = [];
    for (const track of candidates) {
        if (!track?.id)
            continue;
        if (isOffTopicTrack(track))
            continue;
        if (track.id === seed?.id)
            continue;
        if (excludeIds.has(track.id))
            continue;
        if (profile.dislikedIds.has(track.id))
            continue;
        const artist = artistKey(track.artist);
        if (profile.dislikedArtists.get(artist) >= 2)
            continue;
        if (!track.duration || track.duration < 45 || track.duration > 900)
            continue;
        const key = `${artist}|${titleKey(track.name)}`;
        if (!titleKey(track.name) || seen.has(key))
            continue;
        seen.add(key);
        ranked.push({ track, score: scoreCandidate(track, profile, seed, now) });
    }
    ranked.sort((a, b) => b.score - a.score);
    const positive = ranked.filter(r => r.score > 0);
    const pool = positive.length >= limit ? positive : ranked;
    return pool.slice(0, limit).map(r => r.track);
}
