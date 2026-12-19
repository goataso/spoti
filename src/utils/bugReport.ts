import { invoke } from '@tauri-apps/api/core';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import { isTauri } from './axios';

export const BUG_REPORT_URL = 'https://bug-report-relay.spoti.workers.dev/report';
const BUG_REPORT_KEY = '4e4c4713b0a61053274a2f1d10379a82dccf907965c6a276';
export const MAX_BUG_REPORT_IMAGES = 5;

/** Merge newly picked images into the existing selection, keeping the first `max`. */
export function mergeReportImages(existing: File[], picked: File[], max = MAX_BUG_REPORT_IMAGES): {
    images: File[];
    truncated: boolean;
} {
    const merged = [...existing, ...picked];
    return { images: merged.slice(0, max), truncated: merged.length > max };
}

interface BugReportLogs {
    serverLog: string;
    errorLog: string;
}

async function readLogs(): Promise<BugReportLogs> {
    if (!isTauri)
        return { serverLog: '', errorLog: '' };
    try {
        return await invoke<BugReportLogs>('read_bug_report_logs');
    }
    catch (err) {
        console.warn('[BugReport] Could not read log files:', err);
        return { serverLog: '', errorLog: '' };
    }
}

export async function compressImageToWebp(file: File, maxDimension = 1920, quality = 0.82): Promise<Blob> {
    const bitmap = await createImageBitmap(file);
    try {
        const scale = Math.min(1, maxDimension / Math.max(bitmap.width, bitmap.height));
        const width = Math.max(1, Math.round(bitmap.width * scale));
        const height = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx)
            throw new Error('Could not create image canvas');
        ctx.drawImage(bitmap, 0, 0, width, height);
        return await new Promise<Blob>((resolve, reject) => {
            canvas.toBlob((blob) => {
                if (blob)
                    resolve(blob);
                else
                    reject(new Error('WebP encoding failed'));
            }, 'image/webp', quality);
        });
    }
    finally {
        bitmap.close();
    }
}

export async function submitBugReport(options: {
    message: string;
    version: string;
    images: File[];
}): Promise<any> {
    const logs = await readLogs();
    const form = new FormData();
    form.append('message', options.message);
    form.append('version', options.version);
    if (logs.serverLog)
        form.append('log', new Blob([logs.serverLog], { type: 'text/plain' }), 'server-log.txt');
    if (logs.errorLog)
        form.append('log', new Blob([logs.errorLog], { type: 'text/plain' }), 'server-errors-log.txt');
    for (let i = 0; i < options.images.length; i++) {
        const webp = await compressImageToWebp(options.images[i]);
        form.append('image', webp, `image-${i + 1}.webp`);
    }
    const doFetch = isTauri ? tauriFetch : fetch;
    const res = await doFetch(BUG_REPORT_URL, {
        method: 'POST',
        headers: { 'X-App-Key': BUG_REPORT_KEY },
        body: form,
    });
    let data: any = null;
    try {
        data = await res.json();
    }
    catch { }
    if (!res.ok || data?.ok === false) {
        throw new Error(data?.error || data?.message || `Request failed (${res.status})`);
    }
    return data;
}
