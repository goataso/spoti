import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { isTauri, normalizeApiUrl } from './axios';
export type RGB = [
    number,
    number,
    number
];
export interface Palette {
    primary: RGB;
    secondary: RGB;
    tertiary: RGB;
}
const cache = new Map<string, Palette | null>();
const inFlight = new Map<string, Promise<Palette | null>>();
const SAMPLE_SIZE = 32;
const MAX_CACHE = 120;
export const rgba = (c: RGB, a: number) => `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${a})`;
export const mix = (a: RGB, b: RGB, t: number): RGB => [
    a[0] + (b[0] - a[0]) * t,
    a[1] + (b[1] - a[1]) * t,
    a[2] + (b[2] - a[2]) * t,
];
const WHITE: RGB = [255, 255, 255];
const BLACK: RGB = [8, 8, 8];
const clamp01 = (v: number) => (v < 0 ? 0 : v > 1 ? 1 : v);
function fromHsl(h: number, s: number, l: number): RGB {
    const c = (1 - Math.abs(2 * l - 1)) * s;
    const hp = ((h % 360) + 360) % 360 / 60;
    const x = c * (1 - Math.abs((hp % 2) - 1));
    let r = 0, g = 0, b = 0;
    if (hp < 1)
        [r, g, b] = [c, x, 0];
    else if (hp < 2)
        [r, g, b] = [x, c, 0];
    else if (hp < 3)
        [r, g, b] = [0, c, x];
    else if (hp < 4)
        [r, g, b] = [0, x, c];
    else if (hp < 5)
        [r, g, b] = [x, 0, c];
    else
        [r, g, b] = [c, 0, x];
    const m = l - c / 2;
    return [(r + m) * 255, (g + m) * 255, (b + m) * 255];
}
export function vivid(c: RGB): RGB {
    const { h, s, l } = toHsl(c[0], c[1], c[2]);
    const outS = hoverS(s);
    return fromHsl(h, outS, 0.58);
}
const hoverS = (s: number) => Math.min(0.92, 0.62 + s * 0.35);
export interface Oklch {
    L: number;
    C: number;
    H: number;
}
const srgbToLinear = (v: number) => (v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4));
export function rgbToOklch([r, g, b]: RGB): Oklch {
    const lr = srgbToLinear(r / 255), lg = srgbToLinear(g / 255), lb = srgbToLinear(b / 255);
    const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
    const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
    const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
    const L = 0.2104542553 * l + 0.793617785 * m - 0.0040720468 * s;
    const A = 1.9779984951 * l - 2.428592205 * m + 0.4505937099 * s;
    const B = 0.0259040371 * l + 0.7827717662 * m - 0.808675766 * s;
    const C = Math.hypot(A, B);
    let H = (Math.atan2(B, A) * 180) / Math.PI;
    if (H < 0)
        H += 360;
    return { L, C, H };
}
export const oklchCss = ({ L, C, H }: Oklch, alpha = 1) => alpha >= 1
    ? `oklch(${(L * 100).toFixed(1)}% ${C.toFixed(3)} ${H.toFixed(1)})`
    : `oklch(${(L * 100).toFixed(1)}% ${C.toFixed(3)} ${H.toFixed(1)} / ${alpha})`;
function toHsl(r: number, g: number, b: number) {
    const rn = r / 255, gn = g / 255, bn = b / 255;
    const max = Math.max(rn, gn, bn), min = Math.min(rn, gn, bn);
    const l = (max + min) / 2;
    const d = max - min;
    const s = d === 0 ? 0 : d / (1 - Math.abs(2 * l - 1));
    let h = 0;
    if (d !== 0) {
        if (max === rn)
            h = ((gn - bn) / d) % 6;
        else if (max === gn)
            h = (bn - rn) / d + 2;
        else
            h = (rn - gn) / d + 4;
        h *= 60;
        if (h < 0)
            h += 360;
    }
    return { h, s: clamp01(s), l: clamp01(l) };
}
function hueDistance(a: number, b: number) {
    const d = Math.abs(a - b) % 360;
    return d > 180 ? 360 - d : d;
}
function extractPalette(data: Uint8ClampedArray): Palette | null {
    const buckets = new Map<number, {
        r: number;
        g: number;
        b: number;
        n: number;
    }>();
    for (let i = 0; i < data.length; i += 4) {
        if (data[i + 3] < 200)
            continue;
        const r = data[i], g = data[i + 1], b = data[i + 2];
        const key = ((r >> 4) << 8) | ((g >> 4) << 4) | (b >> 4);
        const cur = buckets.get(key);
        if (cur) {
            cur.r += r;
            cur.g += g;
            cur.b += b;
            cur.n += 1;
        }
        else {
            buckets.set(key, { r, g, b, n: 1 });
        }
    }
    if (!buckets.size)
        return null;
    const scored = Array.from(buckets.values())
        .map(({ r, g, b, n }) => {
        const cr = r / n, cg = g / n, cb = b / n;
        const { h, s, l } = toHsl(cr, cg, cb);
        if (l < 0.12 || l > 0.94 || s < 0.12)
            return null;
        const score = n * (0.35 + Math.min(s, 0.95) * 1.6);
        return { c: [cr, cg, cb] as RGB, h, s, l, score };
    })
        .filter(Boolean) as {
        c: RGB;
        h: number;
        s: number;
        l: number;
        score: number;
    }[];
    if (!scored.length)
        return null;
    scored.sort((a, b) => b.score - a.score);
    const picked: typeof scored = [];
    for (const cand of scored) {
        if (picked.length >= 3)
            break;
        const tooClose = picked.some(p => hueDistance(p.h, cand.h) < 26 ||
            (Math.abs(p.c[0] - cand.c[0]) + Math.abs(p.c[1] - cand.c[1]) + Math.abs(p.c[2] - cand.c[2])) < 60);
        if (!tooClose)
            picked.push(cand);
    }
    while (picked.length < 3) {
        const base = picked[0]?.c ?? [70, 110, 190] as RGB;
        const variant = picked.length === 1
            ? mix(base, WHITE, 0.35)
            : mix(base, BLACK, 0.35);
        picked.push({ c: variant, h: 0, s: 0, l: 0, score: 0 });
    }
    const [primary, secondary, tertiary] = picked.map(p => vivid(p.c));
    return { primary, secondary, tertiary };
}
async function loadImage(src: string): Promise<HTMLImageElement> {
    return new Promise((resolve, reject) => {
        const img = new Image();
        const timer = window.setTimeout(() => reject(new Error('cover timeout')), 8000);
        img.onload = () => {
            window.clearTimeout(timer);
            resolve(img);
        };
        img.onerror = () => {
            window.clearTimeout(timer);
            reject(new Error('cover failed'));
        };
        img.src = src;
    });
}
async function coverBlob(url: string): Promise<string | null> {
    try {
        const full = normalizeApiUrl(url);
        const doFetch = isTauri ? tauriFetch : window.fetch.bind(window);
        const res = await doFetch(full);
        if (!res.ok)
            return null;
        const type = res.headers.get('content-type') || 'image/jpeg';
        if (!type.startsWith('image/'))
            return null;
        let blob: Blob;
        try {
            const bytes = await res.arrayBuffer();
            if (!bytes.byteLength)
                return null;
            blob = new Blob([bytes], { type });
        }
        catch {
            blob = await res.blob();
        }
        if (!blob.size)
            return null;
        return URL.createObjectURL(blob);
    }
    catch {
        return null;
    }
}
async function compute(url: string): Promise<Palette | null> {
    const objectUrl = await coverBlob(url);
    if (!objectUrl)
        return null;
    try {
        const img = await loadImage(objectUrl);
        const canvas = document.createElement('canvas');
        canvas.width = SAMPLE_SIZE;
        canvas.height = SAMPLE_SIZE;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx)
            return null;
        const iw = img.naturalWidth || img.width;
        const ih = img.naturalHeight || img.height;
        ctx.drawImage(img, iw * 0.12, ih * 0.16, iw * 0.76, ih * 0.62, 0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        const { data } = ctx.getImageData(0, 0, SAMPLE_SIZE, SAMPLE_SIZE);
        return extractPalette(data);
    }
    catch {
        return null;
    }
    finally {
        URL.revokeObjectURL(objectUrl);
    }
}
export function getPalette(url: string | undefined | null): Promise<Palette | null> {
    if (!url)
        return Promise.resolve(null);
    if (cache.has(url))
        return Promise.resolve(cache.get(url) ?? null);
    const pending = inFlight.get(url);
    if (pending)
        return pending;
    const task = compute(url)
        .then(palette => {
        if (palette) {
            if (cache.size >= MAX_CACHE) {
                const oldest = cache.keys().next().value;
                if (oldest !== undefined)
                    cache.delete(oldest);
            }
            cache.set(url, palette);
        }
        return palette;
    })
        .finally(() => inFlight.delete(url));
    inFlight.set(url, task);
    return task;
}
export function ambientBase(p: Palette, strength: number): RGB {
    const blended = mix(p.primary, p.secondary, 0.4);
    return mix(BLACK, blended, 0.10 + 0.22 * strength);
}
if (typeof window !== 'undefined') {
    (window as any).__getPalette = getPalette;
}
