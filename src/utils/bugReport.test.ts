import { describe, expect, it } from 'vitest';
import { BUG_REPORT_URL, MAX_BUG_REPORT_IMAGES, mergeReportImages } from './bugReport';

const files = (...names: string[]) => names.map((name) => ({ name }) as unknown as File);
const names = (list: File[]) => list.map((f) => f.name);

describe('bug report constants', () => {
    it('posts to the relay report endpoint and caps images at 5', () => {
        expect(BUG_REPORT_URL).toBe('https://bug-report-relay.spoti.workers.dev/report');
        expect(MAX_BUG_REPORT_IMAGES).toBe(5);
    });
});

describe('mergeReportImages', () => {
    it('appends picked images after existing ones', () => {
        const result = mergeReportImages(files('a.png'), files('b.png', 'c.png'));
        expect(names(result.images)).toEqual(['a.png', 'b.png', 'c.png']);
        expect(result.truncated).toBe(false);
    });

    it('keeps exactly five images without reporting truncation', () => {
        const result = mergeReportImages(files('1', '2', '3'), files('4', '5'));
        expect(names(result.images)).toEqual(['1', '2', '3', '4', '5']);
        expect(result.truncated).toBe(false);
    });

    it('truncates to the first five and flags it', () => {
        const result = mergeReportImages(files('1', '2', '3', '4'), files('5', '6', '7'));
        expect(names(result.images)).toEqual(['1', '2', '3', '4', '5']);
        expect(result.truncated).toBe(true);
    });

    it('does not mutate the existing selection', () => {
        const existing = files('a');
        const result = mergeReportImages(existing, files('b'));
        expect(names(existing)).toEqual(['a']);
        expect(result.images).not.toBe(existing);
    });

    it('honors a custom maximum', () => {
        const result = mergeReportImages(files('a', 'b'), files('c', 'd'), 3);
        expect(names(result.images)).toEqual(['a', 'b', 'c']);
        expect(result.truncated).toBe(true);
    });
});
