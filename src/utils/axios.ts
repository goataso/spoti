import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
export const isTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;
export const host = isTauri ? 'http://127.0.0.1:57432' : '';
const isAbortError = (error: any) => error?.name === 'AbortError' ||
    /abort|cancel/i.test(String(error?.message || error));
const handleError = (method: string, url: string, error: any) => {
    if (!isAbortError(error)) {
        const msg = `[${method}] ${url}\n${error?.message || error}`;
        console.error(msg);
    }
    throw error;
};
export const normalizeApiUrl = (val: string): string => {
    if (val.startsWith('/api/'))
        return host + val;
    const match = val.match(/^https?:\/\/(?:localhost|127\.0\.0\.1|tauri\.localhost)(?::\d+)?(\/api\/.*)$/);
    if (match)
        return host + match[1];
    return val;
};
export const handleCoverError = (e: {
    currentTarget: HTMLImageElement;
}, trackId?: string) => {
    const img = e.currentTarget;
    const step = Number(img.dataset.coverRetry || '0');
    if (step === 0 && trackId) {
        img.dataset.coverRetry = '1';
        setTimeout(() => {
            if (!img.isConnected)
                return;
            img.src = `${host}/api/cover/${trackId}?r=${Date.now()}`;
        }, 1500);
    }
    else if (step === 1 && trackId) {
        img.dataset.coverRetry = '2';
        img.src = `https://i.ytimg.com/vi/${trackId}/hqdefault.jpg`;
    }
};
export const fixUrls = (data: any): any => {
    if (!data || typeof data !== 'object')
        return data;
    if (Array.isArray(data)) {
        return data.map(item => fixUrls(item));
    }
    if (Object.prototype.toString.call(data) === '[object Object]') {
        const result = { ...data };
        for (const key in data) {
            const val = data[key];
            if (typeof val === 'string' &&
                ['previewUrl', 'imageUrl', 'url', 'avatar'].includes(key)) {
                result[key] = normalizeApiUrl(val);
            }
            else if (val && typeof val === 'object') {
                result[key] = fixUrls(val);
            }
        }
        return result;
    }
    return data;
};
const createResponse = async (res: Response) => {
    let text = "";
    try {
        text = await res.text();
    }
    catch (e) {
        console.error("[AXIOS_TEXT_ERROR] Failed to read response text", e);
    }
    let data: any = null;
    if (res.ok) {
        try {
            if (text.trim()) {
                data = JSON.parse(text);
                data = fixUrls(data);
            }
        }
        catch (err) {
            console.warn("[AXIOS_PARSE_WARNING] Response is not JSON:", text.substring(0, 300));
        }
    }
    else {
        console.error(`[AXIOS_SERVER_ERROR] ${res.status} ${res.statusText}`, text.substring(0, 500));
    }
    return {
        data,
        status: res.status,
        statusText: res.statusText,
        headers: res.headers,
        ok: res.ok,
    };
};
const Axios = {
    get: async (url: string, config?: any) => {
        try {
            let fullUrl = host + url;
            if (config?.params) {
                const searchParams = new URLSearchParams();
                for (const key in config.params) {
                    if (config.params[key] !== undefined && config.params[key] !== null) {
                        searchParams.append(key, String(config.params[key]));
                    }
                }
                const queryString = searchParams.toString();
                if (queryString) {
                    fullUrl += (fullUrl.includes('?') ? '&' : '?') + queryString;
                }
            }
            const res = await (isTauri ? tauriFetch : fetch)(fullUrl, {
                method: 'GET',
                headers: config?.headers,
                signal: config?.signal,
            });
            return await createResponse(res);
        }
        catch (e) {
            handleError('GET', host + (url || ''), e);
        }
    },
    post: async (url: string, body?: any, config?: any) => {
        try {
            const fullUrl = host + url;
            const res = await (isTauri ? tauriFetch : fetch)(fullUrl, {
                method: 'POST',
                headers: { 'Content-Type': 'application/json', ...config?.headers },
                body: body ? JSON.stringify(body) : undefined,
                signal: config?.signal,
            });
            return await createResponse(res);
        }
        catch (e) {
            handleError('POST', host + url, e);
        }
    },
    delete: async (url: string, config?: any) => {
        try {
            const fullUrl = host + url;
            const res = await (isTauri ? tauriFetch : fetch)(fullUrl, {
                method: 'DELETE',
                headers: config?.headers,
                signal: config?.signal,
            });
            return await createResponse(res);
        }
        catch (e) {
            handleError('DELETE', host + url, e);
        }
    }
};
export default Axios;
