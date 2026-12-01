/**
 * Persistence in IndexedDB through SillyTavern's bundled localforage.
 *
 *  - live:      GenerationRecord (source: 'live'), key = record.id
 *  - scan:      per chat file cache { key, chatFile, owner, lastMes, size, records }
 *  - tokens:    token count cache keyed by text hash + tokenizer
 *  - itemized:  per chat cache of records derived from itemized prompts
 */

function lf() {
    return SillyTavern.libs?.localforage ?? window.localforage;
}

const instances = {};

function store(name) {
    if (!instances[name]) {
        instances[name] = lf().createInstance({ name: 'TokenAnalytics', storeName: name });
    }
    return instances[name];
}

export const liveStore = () => store('live');
export const scanStore = () => store('scan');
export const tokenStore = () => store('tokens');
export const itemizedStore = () => store('itemized');

/** SillyTavern's own itemized prompts storage (read only). */
let stPrompts = null;
export function stPromptStore() {
    if (!stPrompts) stPrompts = lf().createInstance({ name: 'SillyTavern_Prompts' });
    return stPrompts;
}

export async function getAll(instance) {
    const out = [];
    await instance.iterate((value) => {
        out.push(value);
    });
    return out;
}

export async function saveLiveRecord(record) {
    await liveStore().setItem(record.id, record);
}

export async function getLiveRecord(id) {
    return await liveStore().getItem(id);
}

export async function getLiveRecords() {
    return await getAll(liveStore());
}

export async function clearLiveRecords() {
    await liveStore().clear();
}

export async function clearCaches() {
    await Promise.all([scanStore().clear(), tokenStore().clear(), itemizedStore().clear()]);
}
