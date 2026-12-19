export const CACHE_MIN_MB = 1;
export const CACHE_MAX_MB = 10240;
export type CacheUnit = 'MB' | 'GB';

export const cacheDisplayValue = (mb: number, unit: CacheUnit) => unit === 'GB' ? Math.round((mb / 1024) * 100) / 100 : Math.round(mb);
export const cacheValueToMB = (value: number, unit: CacheUnit) => Math.round(unit === 'GB' ? value * 1024 : value);
export const clampCacheMB = (value: number, unit: CacheUnit) => Math.min(CACHE_MAX_MB, Math.max(CACHE_MIN_MB, cacheValueToMB(value, unit)));
