/**
 * Imports past input context sizes from SillyTavern's itemized prompts
 * (IndexedDB "SillyTavern_Prompts", key = chat id). Only generations made in
 * this browser are available, and clearing site data removes them.
 */
import { chatFileFromId, chatIdFromFile, hashText } from './util.js';
import { itemizedStore, stPromptStore } from './store.js';
import { countMessagesTokens, countTokens } from './tokens.js';

const ITEMIZED_VERSION = 2;

function num(value) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
}

/**
 * Convert one itemized prompt entry into input token information.
 * @returns {Promise<{ inputTokens: number, inputBreakdown: object, contextSize: number|null } | null>}
 */
export async function itemizedEntryToInput(entry) {
    if (!entry || typeof entry !== 'object') return null;

    const worldInfo = await countTokens(entry.worldInfoString);

    if (entry.main_api === 'openai' && entry.oaiConversationTokens !== undefined) {
        const system = num(entry.oaiStartTokens) + num(entry.oaiMainTokens) + num(entry.oaiNsfwTokens)
            + num(entry.oaiJailbreakTokens) + num(entry.oaiNudgeTokens) + num(entry.oaiImpersonateTokens)
            + num(entry.oaiBiasTokens);
        const character = num(entry.oaiPromptTokens);
        const examples = num(entry.oaiExamplesTokens);
        const history = num(entry.oaiConversationTokens);
        const known = system + character + examples + history + worldInfo;
        // oaiTotalTokens is 0 in some SillyTavern versions; use the same sum as the itemization popup.
        let total = num(entry.oaiTotalTokens) > 0 ? num(entry.oaiTotalTokens) : known;
        if (!total && Array.isArray(entry.rawPrompt)) total = await countMessagesTokens(entry.rawPrompt);
        if (!total) return null;
        return {
            inputTokens: total,
            inputBreakdown: { system, character, worldInfo, examples, history, other: Math.max(0, total - known) },
            contextSize: null,
        };
    }

    let total = 0;
    if (typeof entry.finalPrompt === 'string' && entry.finalPrompt) {
        total = await countTokens(entry.finalPrompt);
    } else if (Array.isArray(entry.rawPrompt)) {
        total = await countMessagesTokens(entry.rawPrompt);
    } else if (typeof entry.rawPrompt === 'string') {
        total = await countTokens(entry.rawPrompt);
    }
    if (!total) return null;

    const story = await countTokens(entry.storyString);
    const character = Math.max(0, story - worldInfo);
    const examples = await countTokens(entry.examplesString);
    const history = await countTokens(entry.mesSendString);
    const system = await countTokens(entry.instruction);
    const known = character + worldInfo + examples + history + system;
    return {
        inputTokens: total,
        inputBreakdown: { system, character, worldInfo, examples, history, other: Math.max(0, total - known) },
        contextSize: num(entry.this_max_context) || null,
    };
}

function signatureOf(list) {
    const last = list[list.length - 1];
    return `${ITEMIZED_VERSION}|${list.length}|${last?.mesId}|${hashText(String(last?.finalPrompt ?? '').slice(-2000))}`;
}

/**
 * Load itemized input info for the given chat files.
 * @param {string[]} chatFiles
 * @param {{ signal?: AbortSignal, onProgress?: (done: number, total: number) => void }} [options]
 * @returns {Promise<Record<string, { inputTokens: number, inputBreakdown: object, contextSize: number|null }>>}
 *   key = `${chatFile}#${mesIndex}`
 */
export async function loadItemized(chatFiles, { signal, onProgress } = {}) {
    const result = {};
    let done = 0;
    for (const chatFile of chatFiles) {
        if (signal?.aborted) break;
        const chatId = chatIdFromFile(chatFile);
        try {
            const list = await stPromptStore().getItem(chatId);
            if (Array.isArray(list) && list.length) {
                const signature = signatureOf(list);
                const cached = await itemizedStore().getItem(chatId);
                let entries;
                if (cached && cached.signature === signature) {
                    entries = cached.entries;
                } else {
                    entries = {};
                    for (const item of list) {
                        if (!Number.isInteger(item?.mesId)) continue;
                        const info = await itemizedEntryToInput(item);
                        if (info) entries[item.mesId] = info;
                    }
                    await itemizedStore().setItem(chatId, { signature, entries });
                }
                for (const [mesId, info] of Object.entries(entries)) {
                    result[`${chatFileFromId(chatId)}#${mesId}`] = info;
                }
            }
        } catch (error) {
            console.debug('[Token Analytics] itemized prompts not readable for', chatId, error);
        }
        done++;
        onProgress?.(done, chatFiles.length);
    }
    return result;
}
