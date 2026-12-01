/**
 * Collects data from the three sources and runs the aggregation in a Web Worker.
 */
import { ctx, EXTENSION_URL } from './util.js';
import { getSettings } from './settings.js';
import { scan, ownerKey } from './scanner.js';
import { loadItemized } from './itemized.js';
import { getLiveRecords } from './store.js';
import { computeAll } from './stats.js';

let prices = null;
let worker = null;
let workerFailed = false;
let requestId = 0;
const pending = new Map();

export async function getPrices() {
    if (prices) return prices;
    try {
        const response = await fetch(`${EXTENSION_URL}prices.json`, { cache: 'no-cache' });
        prices = await response.json();
    } catch (error) {
        console.warn('[Token Analytics] prices.json could not be loaded', error);
        prices = { updatedAt: null, models: {}, aliases: {} };
    }
    return prices;
}

function getWorker() {
    if (worker || workerFailed) return worker;
    try {
        worker = new Worker(new URL('./worker.js', import.meta.url), { type: 'module' });
        worker.onmessage = (event) => {
            const { id, result, error } = event.data ?? {};
            const entry = pending.get(id);
            if (!entry) return;
            pending.delete(id);
            error ? entry.reject(new Error(error)) : entry.resolve(result);
        };
        worker.onerror = (event) => {
            console.warn('[Token Analytics] worker error, falling back to main thread', event);
            workerFailed = true;
            worker?.terminate();
            worker = null;
            for (const entry of pending.values()) entry.retry();
            pending.clear();
        };
    } catch (error) {
        console.warn('[Token Analytics] worker unavailable, using main thread', error);
        workerFailed = true;
        worker = null;
    }
    return worker;
}

function compute(payload) {
    const w = getWorker();
    if (!w) return Promise.resolve(computeAll(payload));
    return new Promise((resolve, reject) => {
        const id = ++requestId;
        pending.set(id, {
            resolve,
            reject,
            retry: () => {
                try {
                    resolve(computeAll(payload));
                } catch (error) {
                    reject(error);
                }
            },
        });
        w.postMessage({ id, payload });
    });
}

/**
 * Raw data for a scope. Kept so that changing filters does not rescan.
 * @param {'chat'|'character'|'all'} scope
 */
export async function collect(scope, { signal, onProgress } = {}) {
    const settings = getSettings();
    const scanResult = await scan(scope, {
        signal,
        onProgress: (done, total, label) => onProgress?.('scan', done, total, label),
    });
    const chatFiles = scanResult.chats.map(c => c.chatFile);

    let itemized = {};
    if (settings.importItemized && !signal?.aborted) {
        itemized = await loadItemized(chatFiles, {
            signal,
            onProgress: (done, total) => onProgress?.('itemized', done, total, ''),
        });
    }

    const liveRecords = await getLiveRecords();

    const ownerNames = {};
    for (const chat of scanResult.chats) ownerNames[ownerKey(chat.owner)] = chat.owner.name;
    for (const ch of ctx().characters ?? []) if (ch?.avatar && !ownerNames[ch.avatar]) ownerNames[ch.avatar] = ch.name;

    return {
        scope,
        chatRecords: scanResult.records,
        userMessages: scanResult.userMessages,
        liveRecords,
        itemized,
        chatFiles,
        ownerNames,
        aborted: scanResult.aborted,
        errors: scanResult.errors,
    };
}

/**
 * @param {Awaited<ReturnType<typeof collect>>} data
 * @param {{ from?: string, to?: string, model?: string }} filters
 */
export async function analyze(data, filters = {}) {
    const settings = getSettings();
    const table = await getPrices();
    return await compute({
        chatRecords: data.chatRecords,
        userMessages: data.userMessages,
        liveRecords: data.liveRecords,
        itemized: data.itemized,
        chatFiles: data.chatFiles,
        ownerNames: data.ownerNames,
        prices: table,
        overrides: settings.priceOverrides ?? {},
        filters: {
            includeAllSwipes: !!settings.includeAllSwipes,
            includeSystem: !!settings.includeSystem,
            from: filters.from || null,
            to: filters.to || null,
            model: filters.model || null,
        },
    });
}
