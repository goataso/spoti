import { describe, expect, it } from 'vitest';
import { CACHE_MAX_MB, CACHE_MIN_MB, cacheDisplayValue, cacheValueToMB, clampCacheMB } from './cache';

describe('cache unit conversion', () => {
    it('converts GB to MB and rounds', () => {
        expect(cacheValueToMB(100, 'MB')).toBe(100);
        expect(cacheValueToMB(0.5, 'GB')).toBe(512);
        expect(cacheValueToMB(1.5, 'GB')).toBe(1536);
        expect(cacheValueToMB(5, 'GB')).toBe(5120);
    });

    it('displays MB as MB and MB as GB', () => {
        expect(cacheDisplayValue(300, 'MB')).toBe(300);
        expect(cacheDisplayValue(512, 'GB')).toBe(0.5);
        expect(cacheDisplayValue(1536, 'GB')).toBe(1.5);
        expect(cacheDisplayValue(CACHE_MAX_MB, 'GB')).toBe(10);
    });
});

describe('clampCacheMB', () => {
    it('keeps values inside the 1 MB .. 10240 MB range', () => {
        expect(CACHE_MIN_MB).toBe(1);
        expect(CACHE_MAX_MB).toBe(10240);
        expect(clampCacheMB(300, 'MB')).toBe(300);
        expect(clampCacheMB(1, 'MB')).toBe(1);
        expect(clampCacheMB(0, 'MB')).toBe(1);
        expect(clampCacheMB(-5, 'GB')).toBe(1);
        expect(clampCacheMB(0.001, 'GB')).toBe(1); // rounds to 1 MB
        expect(clampCacheMB(99999, 'MB')).toBe(10240);
        expect(clampCacheMB(20, 'GB')).toBe(10240);
        expect(clampCacheMB(10, 'GB')).toBe(10240);
        expect(clampCacheMB(0.5, 'GB')).toBe(512);
    });
});
