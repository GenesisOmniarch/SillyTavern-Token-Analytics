/**
 * Records every new generation (source: 'live').
 *
 *  GENERATION_STARTED  -> start tracking (quiet / impersonate / dry runs are ignored)
 *  generate_interceptor -> context size limit
 *  GENERATE_AFTER_DATA -> count the full prompt that is sent (estimate)
 *  fetch wrapper       -> API usage (real input/output, cache read/write) when returned
 *  MESSAGE_RECEIVED    -> build and save the GenerationRecord
 *
 * Nothing here modifies the prompt, the chat or the request.
 */
import { ctx, chatFileFromId, messageText } from './util.js';
import { getSettings } from './settings.js';
import { getLiveRecord, saveLiveRecord } from './store.js';
import { countMessagesTokens, countTokens } from './tokens.js';
import { ownerKey, getCurrentOwner } from './scanner.js';

const IGNORED_GENERATION_TYPES = new Set(['quiet', 'impersonate']);
const IGNORED_MESSAGE_TYPES = new Set(['first_message', 'command', 'impersonate', 'quiet']);
const GENERATE_URL = /\/api\/(backends\/(chat-completions|text-completions|kobold|koboldhorde)\/generate|novelai\/generate)(\?|$)/;

/**
 * @typedef {object} ActiveGeneration
 * @property {string} type
 * @property {boolean} record
 * @property {number} startedAt
 * @property {number|null} contextSize
 * @property {Promise<number>|null} promptTokens
 * @property {object|null} usage
 * @property {Promise<void>|null} usagePromise
 * @property {string|null} recordId
 * @property {boolean} recorded
 */

/** @type {ActiveGeneration|null} */
let active = null;
let fetchWrapped = false;
let onRecorded = null;

/** Called whenever a live record is saved / updated. */
export function setRecordListener(listener) {
    onRecorded = listener;
}

function isEnabled() {
    const settings = getSettings();
    return settings.enabled && settings.recordLive;
}

export function onGenerationStarted(type, _options, dryRun) {
    if (dryRun) return;
    if (!isEnabled()) {
        active = null;
        return;
    }
    active = {
        type: type ?? 'normal',
        record: !IGNORED_GENERATION_TYPES.has(type),
        startedAt: Date.now(),
        contextSize: null,
        promptTokens: null,
        usage: null,
        usagePromise: null,
        recordId: null,
        recorded: false,
    };
}

/** generate_interceptor registered in manifest.json. Only reads contextSize. */
export async function interceptor(_chat, contextSize, _abort, type) {
    if (!active || IGNORED_GENERATION_TYPES.has(type)) return;
    const size = Number(contextSize);
    if (Number.isFinite(size) && size > 0) active.contextSize = size;
}

export function onGenerateAfterData(generateData, dryRun) {
    if (dryRun || !active || !active.record || active.promptTokens) return;
    const prompt = generateData?.prompt ?? generateData?.input ?? generateData?.messages;
    if (Array.isArray(prompt)) {
        active.promptTokens = countMessagesTokens(prompt).catch(() => null);
    } else if (typeof prompt === 'string') {
        active.promptTokens = countTokens(prompt).catch(() => null);
    }
}

function previousUserMessage(chat, mesId) {
    for (let i = mesId - 1; i >= 0; i--) {
        const mes = chat[i];
        if (!mes || mes.is_system) continue;
        if (mes.is_user) return mes;
        return null;
    }
    return null;
}

async function messageTokens(mes) {
    if (Number.isFinite(mes?.extra?.token_count)) return { tokens: mes.extra.token_count, estimated: false };
    return { tokens: await countTokens(messageText(mes)), estimated: true };
}

function currentModel(mes) {
    if (mes?.extra?.model) return mes.extra.model;
    try {
        const c = ctx();
        if (c.mainApi === 'openai' && typeof c.getChatCompletionModel === 'function') return c.getChatCompletionModel();
        return c.onlineStatus && c.onlineStatus !== 'no_connection' ? c.onlineStatus : null;
    } catch {
        return null;
    }
}

function applyUsage(record, usage) {
    if (!usage) return record;
    if (Number.isFinite(usage.input) && usage.input > 0) {
        record.inputTokens = usage.input;
        record.inputSource = 'api';
    }
    if (Number.isFinite(usage.output)) record.apiOutputTokens = usage.output;
    record.cacheReadTokens = Number.isFinite(usage.cacheRead) ? usage.cacheRead : 0;
    record.cacheWriteTokens = Number.isFinite(usage.cacheWrite) ? usage.cacheWrite : 0;
    record.hasUsage = true;
    return record;
}

export async function onMessageReceived(mesId, type) {
    const gen = active;
    if (!gen || !gen.record || gen.recorded || IGNORED_MESSAGE_TYPES.has(type)) return;
    if (!isEnabled()) return;
    gen.recorded = true;

    try {
        const c = ctx();
        const chat = c.chat;
        const index = Number(mesId);
        const mes = chat?.[index];
        const chatId = c.getCurrentChatId?.();
        if (!mes || mes.is_user || !chatId) return;

        const owner = getCurrentOwner();
        const chatFile = chatFileFromId(chatId);
        const swipeIndex = Number.isInteger(mes.swipe_id) ? mes.swipe_id : 0;
        const output = await messageTokens(mes);
        const userMes = previousUserMessage(chat, index);
        const userTokens = userMes ? (await messageTokens(userMes)).tokens : null;
        const promptTokens = gen.promptTokens ? await gen.promptTokens : null;

        const record = {
            id: `${chatFile}#${index}#${swipeIndex}`,
            chatFile,
            characterAvatar: owner ? ownerKey(owner) : null,
            characterName: mes.name ?? owner?.name ?? null,
            mesIndex: index,
            swipeIndex,
            selected: true,
            timestamp: new Date().toISOString(),
            model: currentModel(mes),
            api: mes.extra?.api ?? c.mainApi ?? null,
            generationType: gen.type,
            inputTokens: Number.isFinite(promptTokens) && promptTokens > 0 ? promptTokens : null,
            inputSource: Number.isFinite(promptTokens) && promptTokens > 0 ? 'estimate' : null,
            inputBreakdown: null,
            contextSize: gen.contextSize,
            outputTokens: output.tokens,
            outputEstimated: output.estimated,
            apiOutputTokens: null,
            userTokens,
            cacheReadTokens: null,
            cacheWriteTokens: null,
            hasUsage: false,
            durationMs: Date.now() - gen.startedAt,
            isSystem: false,
            source: 'live',
        };

        // On "continue", keep the original input but update the output.
        if (gen.type === 'continue') {
            const previous = await getLiveRecord(record.id);
            if (previous) {
                record.inputTokens = previous.inputTokens ?? record.inputTokens;
                record.inputSource = previous.inputSource ?? record.inputSource;
            }
        }

        applyUsage(record, gen.usage);
        gen.recordId = record.id;
        await saveLiveRecord(record);
        onRecorded?.(record);
    } catch (error) {
        console.warn('[Token Analytics] failed to record generation', error);
    }
}

/* ------------------------------------------------------------------ */
/* API usage capture                                                   */
/* ------------------------------------------------------------------ */

function n(value) {
    const x = Number(value);
    return Number.isFinite(x) ? x : undefined;
}

/**
 * Normalize a usage object from Claude / OpenAI-compatible / Gemini into
 * { input (total prompt tokens incl. cache), output, cacheRead, cacheWrite }.
 */
export function normalizeUsage(raw) {
    if (!raw || typeof raw !== 'object') return null;

    // Gemini
    if (raw.promptTokenCount !== undefined || raw.candidatesTokenCount !== undefined) {
        return {
            input: n(raw.promptTokenCount),
            output: (n(raw.candidatesTokenCount) ?? 0) + (n(raw.thoughtsTokenCount) ?? 0),
            cacheRead: n(raw.cachedContentTokenCount) ?? 0,
            cacheWrite: 0,
        };
    }

    // Anthropic: input_tokens excludes cached parts
    if (raw.input_tokens !== undefined || raw.output_tokens !== undefined || raw.cache_read_input_tokens !== undefined || raw.cache_creation_input_tokens !== undefined) {
        const read = n(raw.cache_read_input_tokens) ?? 0;
        const write = n(raw.cache_creation_input_tokens) ?? 0;
        const base = n(raw.input_tokens);
        return {
            input: base !== undefined ? base + read + write : undefined,
            output: n(raw.output_tokens),
            cacheRead: read,
            cacheWrite: write,
        };
    }

    // OpenAI compatible (incl. OpenRouter, DeepSeek)
    if (raw.prompt_tokens !== undefined || raw.completion_tokens !== undefined) {
        const details = raw.prompt_tokens_details ?? {};
        return {
            input: n(raw.prompt_tokens),
            output: n(raw.completion_tokens),
            cacheRead: n(details.cached_tokens) ?? n(raw.prompt_cache_hit_tokens) ?? 0,
            cacheWrite: n(details.cache_write_tokens) ?? n(details.cache_creation_tokens) ?? 0,
        };
    }
    return null;
}

/** Merge partial usage objects (streaming sends pieces in different chunks). */
function mergeUsage(target, partial) {
    if (!partial) return target;
    const out = { ...(target ?? {}) };
    for (const key of ['input', 'output', 'cacheRead', 'cacheWrite']) {
        if (partial[key] !== undefined && (partial[key] !== 0 || out[key] === undefined)) out[key] = partial[key];
    }
    return out;
}

function usageFromPayload(payload) {
    if (!payload || typeof payload !== 'object') return null;
    // Anthropic stream: message_start.message.usage / message_delta.usage
    const candidates = [payload.usage, payload.message?.usage, payload.usageMetadata, payload.response?.usage];
    let usage = null;
    for (const candidate of candidates) {
        if (candidate) usage = mergeUsage(usage, normalizeUsage(candidate));
    }
    return usage;
}

export async function readUsageFromResponse(response) {
    const contentType = response.headers.get('content-type') ?? '';
    if (contentType.includes('text/event-stream') || !contentType.includes('json')) {
        if (!response.body) return null;
        const reader = response.body.getReader();
        const decoder = new TextDecoder();
        let buffer = '';
        let usage = null;
        const handleLine = (line) => {
            const trimmed = line.trim();
            if (!trimmed.startsWith('data:')) return;
            const data = trimmed.slice(5).trim();
            if (!data || data === '[DONE]' || !data.includes('sage')) return; // cheap filter for "usage"/"usageMetadata"
            try {
                usage = mergeUsage(usage, usageFromPayload(JSON.parse(data)));
            } catch {
                // not JSON
            }
        };
        for (;;) {
            const { value, done } = await reader.read();
            if (done) break;
            buffer += decoder.decode(value, { stream: true });
            const lines = buffer.split('\n');
            buffer = lines.pop() ?? '';
            lines.forEach(handleLine);
        }
        handleLine(buffer);
        return usage;
    }
    const json = await response.json();
    return usageFromPayload(json);
}

async function attachUsage(gen, usage) {
    if (!usage) return;
    gen.usage = mergeUsage(gen.usage, usage);
    if (gen.recordId) {
        const record = await getLiveRecord(gen.recordId);
        if (record) {
            applyUsage(record, gen.usage);
            await saveLiveRecord(record);
            onRecorded?.(record);
        }
    }
}

/** Wrap window.fetch to read (a copy of) generation responses. The original response is untouched. */
export function installFetchWrapper() {
    if (fetchWrapped) return;
    fetchWrapped = true;
    const originalFetch = window.fetch;
    window.fetch = async function (...args) {
        const response = await originalFetch.apply(this, args);
        try {
            const input = args[0];
            const url = typeof input === 'string' ? input : (input?.url ?? String(input));
            const gen = active;
            if (gen && gen.record && GENERATE_URL.test(url) && getSettings().captureUsage && isEnabled() && response.ok) {
                const copy = response.clone();
                gen.usagePromise = readUsageFromResponse(copy)
                    .then(usage => attachUsage(gen, usage))
                    .catch(() => { /* aborted or unreadable */ });
            }
        } catch {
            // never break the original request
        }
        return response;
    };
}
