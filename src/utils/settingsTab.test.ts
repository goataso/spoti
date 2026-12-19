import { describe, expect, it } from 'vitest';
import { resolveSettingsTab } from './settingsTab';

describe('resolveSettingsTab', () => {
    it('migrates the old reset tab to info', () => {
        expect(resolveSettingsTab('reset')).toBe('info');
    });

    it('keeps valid saved tabs', () => {
        expect(resolveSettingsTab('config')).toBe('config');
        expect(resolveSettingsTab('offline')).toBe('offline');
        expect(resolveSettingsTab('backup')).toBe('backup');
        expect(resolveSettingsTab('info')).toBe('info');
    });

    it('falls back to config for missing or unknown values', () => {
        expect(resolveSettingsTab(null)).toBe('config');
        expect(resolveSettingsTab(undefined)).toBe('config');
        expect(resolveSettingsTab('')).toBe('config');
        expect(resolveSettingsTab('reset ')).toBe('config');
        expect(resolveSettingsTab('RESET')).toBe('config');
        expect(resolveSettingsTab('settings')).toBe('config');
    });
});
