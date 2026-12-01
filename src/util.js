/**
 * Small helpers shared by the main-thread modules.
 * Everything that touches SillyTavern goes through SillyTavern.getContext()
 * so that core updates are less likely to break the extension.
 */

export const MODULE_NAME = 'token-analytics';

/** URL of the extension folder, e.g. /scripts/extensions/third-party/SillyTavern-Token-Analytics/ */
export const EXTENSION_URL = new URL('../', import.meta.url).href;

/** Folder name relative to /scripts/extensions/, e.g. third-party/SillyTavern-Token-Analytics */
export const EXTENSION_NAME = decodeURIComponent(new URL(EXTENSION_URL).pathname)
    .replace(/^.*\/scripts\/extensions\//, '')
    .replace(/\/$/, '');

export function ctx() {
    return SillyTavern.getContext();
}

/** Translate a string through SillyTavern's i18n (falls back to the English key). */
export function tr(text) {
    try {
        const { translate } = ctx();
        return typeof translate === 'function' ? translate(text) : text;
    } catch {
        return text;
    }
}

/** Replace ${0}, ${1}… in a translated template. */
export function trf(text, ...args) {
    return tr(text).replace(/\$\{(\d+)\}/g, (_, i) => String(args[Number(i)] ?? ''));
}

/** Strip the .jsonl extension. */
export function chatIdFromFile(fileName) {
    return String(fileName ?? '').replace(/\.jsonl$/i, '');
}

/** Add the .jsonl extension if missing. */
export function chatFileFromId(chatId) {
    const id = String(chatId ?? '');
    return id.endsWith('.jsonl') ? id : `${id}.jsonl`;
}

/** Fast non-cryptographic string hash (FNV-1a 32bit, plus length) used as a cache key. */
export function hashText(text) {
    const s = String(text ?? '');
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i++) {
        h ^= s.charCodeAt(i);
        h = Math.imul(h, 0x01000193);
    }
    return `${(h >>> 0).toString(36)}_${s.length}`;
}

/** Convert a SillyTavern send_date (humanized / ISO / epoch) to an ISO string, or null. */
export function toIsoDate(value) {
    if (value === undefined || value === null || value === '') return null;
    try {
        if (typeof value === 'number') {
            const d = new Date(value);
            return Number.isNaN(d.getTime()) ? null : d.toISOString();
        }
        const { timestampToMoment } = ctx();
        if (typeof timestampToMoment === 'function') {
            const m = timestampToMoment(value);
            if (m && typeof m.isValid === 'function' && m.isValid()) return m.toDate().toISOString();
        }
        const d = new Date(value);
        return Number.isNaN(d.getTime()) ? null : d.toISOString();
    } catch {
        return null;
    }
}

/** Run async tasks with a concurrency limit. Stops picking new items when signal is aborted. */
export async function runPool(items, limit, worker, signal) {
    let next = 0;
    const runners = Array.from({ length: Math.min(limit, items.length) }, async () => {
        while (next < items.length) {
            if (signal?.aborted) return;
            const index = next++;
            await worker(items[index], index);
        }
    });
    await Promise.all(runners);
}

export function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

/** Message text that SillyTavern counts for token_count (reasoning included when present). */
export function messageText(mes, swipeIndex = null) {
    if (!mes) return '';
    if (swipeIndex !== null && Array.isArray(mes.swipes) && swipeIndex !== mes.swipe_id) {
        const text = mes.swipes[swipeIndex] ?? '';
        const reasoning = mes.swipe_info?.[swipeIndex]?.extra?.reasoning ?? '';
        return `${reasoning}${text}`;
    }
    const reasoning = mes.extra?.reasoning ?? '';
    return `${reasoning}${mes.mes ?? ''}`;
}
