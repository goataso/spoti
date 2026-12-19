import { afterEach, describe, expect, it, vi } from 'vitest';
import { fixUrls, isTauri, normalizeApiUrl } from './axios';

afterEach(() => {
    delete (globalThis as any).window;
    vi.resetModules();
});

describe('normalizeApiUrl (browser)', () => {
    it('leaves local API paths and remote URLs unchanged', () => {
        expect(isTauri).toBe(false);
        expect(normalizeApiUrl('/api/cover/abc')).toBe('/api/cover/abc');
        expect(normalizeApiUrl('https://lrclib.net/api/get')).toBe('https://lrclib.net/api/get');
    });

    it('strips a local dev origin from /api URLs', () => {
        expect(normalizeApiUrl('http://localhost:23984/api/lyrics?track=Perfect')).toBe('/api/lyrics?track=Perfect');
        expect(normalizeApiUrl('http://127.0.0.1:57432/api/cover/abc')).toBe('/api/cover/abc');
        expect(normalizeApiUrl('http://tauri.localhost/api/lyrics')).toBe('/api/lyrics');
    });

    it('leaves non-/api URLs on other origins alone', () => {
        const external = 'http://localhost:8080/other/path';
        expect(normalizeApiUrl(external)).toBe(external);
    });
});

describe('normalizeApiUrl (Tauri)', () => {
    it('prefixes local API paths with the sidecar host', async () => {
        (globalThis as any).window = { __TAURI_INTERNALS__: {} };
        vi.resetModules();
        const mod = await import('./axios');
        expect(mod.isTauri).toBe(true);
        expect(mod.host).toBe('http://127.0.0.1:57432');
        expect(mod.normalizeApiUrl('/api/cover/abc')).toBe('http://127.0.0.1:57432/api/cover/abc');
        expect(mod.normalizeApiUrl('http://localhost:23984/api/lyrics')).toBe('http://127.0.0.1:57432/api/lyrics');
    });
});

describe('fixUrls', () => {
    it('normalizes only known URL fields, recursively', () => {
        const input = {
            previewUrl: '/api/audio/one',
            imageUrl: '/api/cover/two',
            url: 'http://localhost:23984/api/stream/three',
            avatar: 'https://example.com/a.png',
            name: '/api/not-a-url-field',
            nested: { previewUrl: '/api/audio/four', duration: 123 },
            list: [{ imageUrl: '/api/cover/five' }],
        };
        const out = fixUrls(input);
        expect(out.previewUrl).toBe('/api/audio/one');
        expect(out.imageUrl).toBe('/api/cover/two');
        expect(out.url).toBe('/api/stream/three');
        expect(out.avatar).toBe('https://example.com/a.png');
        expect(out.name).toBe('/api/not-a-url-field');
        expect(out.nested).toEqual({ previewUrl: '/api/audio/four', duration: 123 });
        expect(out.list[0].imageUrl).toBe('/api/cover/five');
        expect(input.previewUrl).toBe('/api/audio/one');
        expect(fixUrls(null)).toBeNull();
        expect(fixUrls('text')).toBe('text');
    });
});
