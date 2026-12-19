import React from 'react';
import { ListMusic, PlusSquare, Play, Pause, Trash2, MoreVertical } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { Track } from '../types';
interface PlaylistsViewProps {
    playlists: any[];
    onPlay: (t: Track, pid: string) => void;
    onCreatePlaylist: () => void;
    onEditPlaylist: (pl: any) => void;
    onDeletePlaylist: (pl: any) => void;
    isPlaying: boolean;
    setIsPlaying: (p: boolean) => void;
    activePlaylistId: string | null;
}
export const PlaylistsView: React.FC<PlaylistsViewProps> = ({ playlists, onPlay, onCreatePlaylist, onEditPlaylist, onDeletePlaylist, isPlaying, setIsPlaying, activePlaylistId }) => {
    const navigate = useNavigate();
    const [openMenuId, setOpenMenuId] = React.useState<string | null>(null);
    return (<div className="py-6">
            <div className="flex items-end justify-between mb-10">
                <div>
                    <p className="text-xs text-blue-400 uppercase tracking-widest font-black mb-2 px-1">Your Collection</p>
                    <h1 className="text-5xl font-black tracking-tighter">Playlists</h1>
                </div>
                <button onClick={onCreatePlaylist} className="flex items-center gap-2 px-6 py-3 bg-white text-black rounded-full text-sm font-black hover:scale-105 active:scale-95 transition-all shadow-xl shadow-white/5">
                    <PlusSquare className="size-4"/> Create New
                </button>
            </div>

            {playlists.length === 0 ? (<div className="flex flex-col items-center justify-center py-20 bg-white/2 border border-white/5 rounded-3xl">
                    <div className="size-20 bg-white/5 rounded-full flex items-center justify-center mb-6">
                        <ListMusic className="size-8 text-gray-600"/>
                    </div>
                    <h3 className="text-xl font-bold mb-2">No playlists yet</h3>
                    <p className="text-gray-500 text-sm mb-8">Create your first playlist to organize your music</p>
                    <button onClick={onCreatePlaylist} className="text-blue-400 font-bold hover:underline">
                        Start creating now
                    </button>
                </div>) : (<div className="grid grid-cols-2 md:grid-cols-3 lg:grid-cols-4 xl:grid-cols-5 gap-6">
                    {playlists.map((pl) => (<div key={pl.id} onClick={() => navigate(`/playlist/${pl.id}`)} className="group relative bg-white/3 border border-white/5 rounded-2xl p-4 hover:bg-white/6 transition-all cursor-pointer">
                            <div className="aspect-square bg-linear-to-br from-gray-800 to-gray-900 rounded-xl mb-4 overflow-hidden relative shadow-lg">
                                {pl.tracks && pl.tracks.length > 0 ? (<div className="grid grid-cols-2 size-full">
                                        {pl.tracks.slice(0, 4).map((t: any, i: number) => (<img key={i} src={t.imageUrl} className="size-full object-cover" alt=""/>))}
                                        {pl.tracks.length < 4 && (<div className="absolute inset-0 flex items-center justify-center bg-black/40">
                                                <ListMusic className="size-1/3 text-white/20"/>
                                             </div>)}
                                    </div>) : (<div className="size-full flex items-center justify-center">
                                        <ListMusic className="size-12 text-white/10"/>
                                    </div>)}
                                
                                <div className="absolute inset-x-0 bottom-0 p-3 flex justify-between items-end">
                                    <button onClick={(e) => {
                    e.stopPropagation();
                    setOpenMenuId(openMenuId === pl.id ? null : pl.id);
                }} className="size-8 bg-black/60 backdrop-blur-md text-white rounded-full flex items-center justify-center hover:bg-black/80 transition-all shadow-xl">
                                        <MoreVertical className="size-4"/>
                                    </button>

                                    <button onClick={(e) => {
                    e.stopPropagation();
                    if (activePlaylistId === pl.id) {
                        setIsPlaying(!isPlaying);
                    }
                    else if (pl.tracks?.length > 0) {
                        onPlay(pl.tracks[0], pl.id);
                    }
                }} className="size-10 bg-white text-black rounded-full flex items-center justify-center opacity-0 group-hover:opacity-100 translate-y-2 group-hover:translate-y-0 transition-all shadow-2xl hover:scale-110 active:scale-95">
                                        {activePlaylistId === pl.id && isPlaying ? (<Pause className="size-4 fill-current"/>) : (<Play className="size-4 fill-current ml-0.5"/>)}
                                    </button>
                                </div>

                                {openMenuId === pl.id && (<>
                                        <div className="fixed inset-0 z-10" onClick={(e) => { e.stopPropagation(); setOpenMenuId(null); }}/>
                                        <div className="absolute bottom-12 left-3 bg-zinc-900 border border-white/10 rounded-xl shadow-2xl z-20 py-1 w-32 overflow-hidden">
                                            <button onClick={(e) => { e.stopPropagation(); onEditPlaylist(pl); setOpenMenuId(null); }} className="w-full text-left px-3 py-2 text-xs font-bold text-gray-300 hover:bg-white/5 hover:text-white transition-colors">
                                                Rename
                                            </button>
                                            <button onClick={(e) => { e.stopPropagation(); onDeletePlaylist(pl); setOpenMenuId(null); }} className="w-full text-left px-3 py-2 text-xs font-bold text-red-400 hover:bg-red-500/10 transition-colors">
                                                Delete
                                            </button>
                                        </div>
                                    </>)}
                            </div>
                            
                            <h3 className="font-bold text-white truncate mb-1">{pl.name}</h3>
                            <p className="text-gray-500 text-[10px] uppercase tracking-tighter font-black">
                                {pl.tracks?.length || 0} TRACKS
                            </p>
                        </div>))}
                </div>)}
        </div>);
};
