export interface Track {
    id: string;
    name: string;
    artist: string;
    previewUrl: string;
    imageUrl?: string;
    duration: number;
    tags?: string[];
    type?: string;
}
export interface PlaybackState {
    isPlaying: boolean;
    currentTrack: Track | null;
    progress: number;
    volume: number;
    isMuted: boolean;
    repeat: 'none' | 'one' | 'all';
    shuffle: boolean;
    surround: boolean;
}
export interface Playlist {
    id: string;
    name: string;
    description: string;
    tracks: Track[];
    imageUrl?: string;
}
