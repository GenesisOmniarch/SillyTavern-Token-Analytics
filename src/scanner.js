/**
 * Scans chat files (JSONL) through the SillyTavern server and turns AI messages
 * into GenerationRecords (source: 'chatfile') plus user message entries.
 * Chats that did not change since the last scan are served from the cache.
 */
import { ctx, chatIdFromFile, chatFileFromId, messageText, runPool, toIsoDate } from './util.js';
import { scanStore } from './store.js';
import { countTokens } from './tokens.js';
import { getSettings } from './settings.js';

const SCAN_VERSION = 3;

/**
 * @typedef {{ type: 'character', avatar: string, name: string } | { type: 'group', id: string, name: string }} Owner
 * @typedef {{ owner: Owner, chatFile: string, signature: string }} ChatRef
 */

export function ownerKey(owner) {
    return owner.type === 'group' ? `group:${owner.id}` : owner.avatar;
}

/** Owner (character or group) of the chat that is currently open, or null. */
export function getCurrentOwner() {
    const c = ctx();
    if (c.groupId) {
        const group = c.groups.find(g => String(g.id) === String(c.groupId));
        return group ? { type: 'group', id: String(group.id), name: group.name } : null;
    }
    if (c.characterId !== undefined && c.characterId !== null && c.characters[c.characterId]) {
        const ch = c.characters[c.characterId];
        return { type: 'character', avatar: ch.avatar, name: ch.name };
    }
    return null;
}

async function post(url, body) {
    const response = await fetch(url, {
        method: 'POST',
        headers: ctx().getRequestHeaders(),
        body: JSON.stringify(body),
    });
    if (!response.ok) throw new Error(`${url}: HTTP ${response.status}`);
    return await response.json();
}

/** List the chats of one owner with a change signature. */
async function listChats(owner) {
    if (owner.type === 'character') {
        const data = await post('/api/characters/chats', { avatar_url: owner.avatar });
        if (!Array.isArray(data)) return [];
        return data.map(info => ({
            owner,
            chatFile: chatFileFromId(info.file_name ?? info.file_id),
            signature: `${info.last_mes ?? ''}|${info.file_size ?? ''}|${info.chat_items ?? ''}`,
        }));
    }

    const group = ctx().groups.find(g => String(g.id) === String(owner.id));
    const chatIds = Array.isArray(group?.chats) ? group.chats : [];
    const refs = [];
    for (const id of chatIds) {
        let signature = '';
        try {
            const info = await post('/api/chats/group/info', { id });
            signature = `${info?.last_mes ?? ''}|${info?.file_size ?? ''}|${info?.chat_items ?? ''}`;
        } catch {
            signature = `nocache-${Date.now()}`;
        }
        refs.push({ owner, chatFile: chatFileFromId(id), signature });
    }
    return refs;
}

async function fetchChat(ref) {
    let data;
    if (ref.owner.type === 'character') {
        data = await post('/api/chats/get', {
            ch_name: ref.owner.name,
            file_name: chatIdFromFile(ref.chatFile),
            avatar_url: ref.owner.avatar,
        });
    } else {
        data = await post('/api/chats/group/get', { id: chatIdFromFile(ref.chatFile) });
    }
    if (!Array.isArray(data)) return [];
    // The first line of a solo chat file is a header (user_name, character_name, chat_metadata)
    if (data.length && data[0] && (data[0].chat_metadata !== undefined || data[0].mes === undefined)) {
        return data.slice(1);
    }
    return data;
}

function isSystemMessage(mes) {
    return Boolean(mes?.is_system || mes?.extra?.type === 'narrator' || mes?.extra?.isSmallSys);
}

async function tokensOf(mes, swipeIndex, useStored) {
    const isSelected = swipeIndex === null || swipeIndex === (mes.swipe_id ?? 0);
    if (useStored && isSelected && Number.isFinite(mes?.extra?.token_count)) {
        return { tokens: mes.extra.token_count, estimated: false };
    }
    const tokens = await countTokens(messageText(mes, isSelected ? null : swipeIndex));
    return { tokens, estimated: true };
}

/**
 * Convert a chat (array of messages) into records.
 * @param {ChatRef} ref
 * @param {any[]} messages
 * @param {{ allSwipes: boolean, useStored: boolean }} options
 */
export async function chatToRecords(ref, messages, options) {
    const ownerId = ownerKey(ref.owner);
    const records = [];
    const userMessages = [];
    let lastUserTokens = null;
    let seenUser = false;

    for (let mesIndex = 0; mesIndex < messages.length; mesIndex++) {
        const mes = messages[mesIndex];
        if (!mes || typeof mes.mes !== 'string') continue;
        const isSystem = isSystemMessage(mes);

        if (mes.is_user) {
            const { tokens, estimated } = await tokensOf(mes, null, options.useStored);
            userMessages.push({
                id: `${ref.chatFile}#${mesIndex}`,
                chatFile: ref.chatFile,
                characterAvatar: ownerId,
                mesIndex,
                timestamp: toIsoDate(mes.send_date),
                tokens,
                estimated,
                isSystem,
            });
            if (!isSystem) lastUserTokens = tokens;
            seenUser = true;
            continue;
        }

        // The character's greeting (first_mes / alternate greetings) is not a generation.
        if (!seenUser && !mes.extra?.api && !mes.extra?.model && !mes.gen_started) continue;

        const swipeCount = Array.isArray(mes.swipes) && mes.swipes.length > 0 ? mes.swipes.length : 1;
        const selected = Number.isInteger(mes.swipe_id) ? mes.swipe_id : 0;
        const indices = options.allSwipes ? [...Array(swipeCount).keys()] : [selected];

        for (const swipeIndex of indices) {
            const isSelected = swipeIndex === selected;
            const info = isSelected ? mes : (mes.swipe_info?.[swipeIndex] ?? {});
            const { tokens, estimated } = await tokensOf(mes, swipeCount > 1 ? swipeIndex : null, options.useStored);
            records.push({
                id: `${ref.chatFile}#${mesIndex}#${swipeIndex}`,
                chatFile: ref.chatFile,
                characterAvatar: ownerId,
                characterName: mes.name ?? ref.owner.name,
                mesIndex,
                swipeIndex,
                selected: isSelected,
                timestamp: toIsoDate(info.gen_finished ?? info.send_date ?? mes.send_date),
                model: info.extra?.model ?? mes.extra?.model ?? null,
                api: info.extra?.api ?? mes.extra?.api ?? null,
                inputTokens: null,
                inputBreakdown: null,
                contextSize: null,
                outputTokens: tokens,
                outputEstimated: estimated,
                userTokens: lastUserTokens,
                cacheReadTokens: null,
                cacheWriteTokens: null,
                isSystem,
                source: 'chatfile',
            });
        }
        if (!isSystem) lastUserTokens = null;
    }

    return { records, userMessages };
}

/** All owners (characters and groups) for the given scope. */
export function resolveOwners(scope) {
    const c = ctx();
    if (scope === 'all') {
        const owners = c.characters
            .filter(ch => ch?.avatar)
            .map(ch => ({ type: 'character', avatar: ch.avatar, name: ch.name }));
        for (const group of c.groups ?? []) {
            owners.push({ type: 'group', id: String(group.id), name: group.name });
        }
        return owners;
    }
    const current = getCurrentOwner();
    return current ? [current] : [];
}

/**
 * Scan chats for a scope.
 * @param {'chat'|'character'|'all'} scope
 * @param {{ signal?: AbortSignal, onProgress?: (done: number, total: number, label: string) => void }} [options]
 * @returns {Promise<{ records: any[], userMessages: any[], chats: {chatFile: string, owner: Owner}[], aborted: boolean, errors: string[] }>}
 */
export async function scan(scope, { signal, onProgress } = {}) {
    const settings = getSettings();
    const owners = resolveOwners(scope);
    const errors = [];
    /** @type {ChatRef[]} */
    let refs = [];

    onProgress?.(0, 0, 'listing');
    for (const owner of owners) {
        if (signal?.aborted) break;
        try {
            refs.push(...await listChats(owner));
        } catch (error) {
            errors.push(`${owner.name}: ${error.message}`);
        }
    }

    if (scope === 'chat') {
        const currentId = ctx().getCurrentChatId?.();
        refs = refs.filter(ref => chatIdFromFile(ref.chatFile) === String(currentId));
    }

    const options = { allSwipes: !!settings.includeAllSwipes, useStored: !!settings.useStoredTokenCount };
    const optionsKey = `${SCAN_VERSION}|${options.allSwipes}|${options.useStored}`;
    const records = [];
    const userMessages = [];
    let done = 0;

    await runPool(refs, Math.max(1, Number(settings.scanConcurrency) || 4), async (ref) => {
        const cacheKey = `${ownerKey(ref.owner)}/${ref.chatFile}`;
        try {
            const cached = await scanStore().getItem(cacheKey);
            if (cached && cached.signature === ref.signature && cached.optionsKey === optionsKey) {
                records.push(...cached.records);
                userMessages.push(...cached.userMessages);
            } else {
                const messages = await fetchChat(ref);
                const result = await chatToRecords(ref, messages, options);
                records.push(...result.records);
                userMessages.push(...result.userMessages);
                await scanStore().setItem(cacheKey, { signature: ref.signature, optionsKey, ...result });
            }
        } catch (error) {
            errors.push(`${ref.chatFile}: ${error.message}`);
        }
        done++;
        onProgress?.(done, refs.length, ref.chatFile);
    }, signal);

    return {
        records,
        userMessages,
        chats: refs.map(ref => ({ chatFile: ref.chatFile, owner: ref.owner })),
        aborted: !!signal?.aborted,
        errors,
    };
}
