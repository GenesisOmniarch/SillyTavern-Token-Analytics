/**
 * Token counting with a cache keyed by (tokenizer, text hash).
 * Re-counting thousands of messages is slow, so results are kept in memory
 * and in IndexedDB (tokens store).
 */
import { ctx, hashText } from './util.js';
import { tokenStore } from './store.js';

const memory = new Map();
const pendingWrites = new Map();
let flushTimer = null;

function tokenizerKey() {
    try {
        const { getTokenizerModel, mainApi } = ctx();
        const model = typeof getTokenizerModel === 'function' ? getTokenizerModel() : '';
        return `${mainApi ?? ''}:${model ?? ''}`;
    } catch {
        return 'default';
    }
}

function scheduleFlush() {
    if (flushTimer) return;
    flushTimer = setTimeout(async () => {
        flushTimer = null;
        const entries = [...pendingWrites.entries()];
        pendingWrites.clear();
        const store = tokenStore();
        for (const [key, value] of entries) {
            try {
                await store.setItem(key, value);
            } catch {
                // cache only, ignore
            }
        }
    }, 2000);
}

/**
 * Count tokens of a text with the current tokenizer.
 * @param {string} text
 * @returns {Promise<number>}
 */
export async function countTokens(text) {
    const s = String(text ?? '');
    if (!s) return 0;
    const key = `${tokenizerKey()}|${hashText(s)}`;
    if (memory.has(key)) return memory.get(key);

    try {
        const cached = await tokenStore().getItem(key);
        if (typeof cached === 'number') {
            memory.set(key, cached);
            return cached;
        }
    } catch {
        // ignore cache errors
    }

    const { getTokenCountAsync } = ctx();
    const count = Number(await getTokenCountAsync(s, 0)) || 0;
    memory.set(key, count);
    pendingWrites.set(key, count);
    scheduleFlush();
    return count;
}

/**
 * Approximate token count of a chat-completion message array.
 * Content tokens + a small per-message overhead (role / separators).
 * @param {Array<{role?: string, content?: any, name?: string}>} messages
 */
export async function countMessagesTokens(messages) {
    if (!Array.isArray(messages)) return 0;
    let total = 0;
    for (const message of messages) {
        let content = message?.content;
        if (Array.isArray(content)) {
            content = content.map(part => (typeof part === 'string' ? part : part?.text ?? '')).join('\n');
        } else if (typeof content !== 'string') {
            content = content ? JSON.stringify(content) : '';
        }
        total += await countTokens(content);
        if (message?.name) total += await countTokens(message.name);
        total += 3;
    }
    return total + 3;
}
