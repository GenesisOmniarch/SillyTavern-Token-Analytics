/**
 * Pure aggregation. No SillyTavern / DOM dependency so it can run inside a Web Worker.
 *
 * Rules:
 *  - unknown input (null) is excluded from input metrics, never treated as 0
 *  - by default only the selected swipe is counted
 *  - system / hidden / narrator messages are excluded unless includeSystem
 */
import { recordCost, normalizeModelName } from './prices.js';

export const BREAKDOWN_KEYS = ['system', 'character', 'worldInfo', 'examples', 'history', 'other'];

/* ------------------------------------------------------------------ */
/* Merge sources into one list of GenerationRecords                    */
/* ------------------------------------------------------------------ */

/**
 * @param {object} input
 * @param {any[]} input.chatRecords records from chat files (source 'chatfile')
 * @param {any[]} input.liveRecords records from the recorder (source 'live')
 * @param {Record<string, any>} input.itemized `${chatFile}#${mesIndex}` -> { inputTokens, inputBreakdown, contextSize }
 * @param {string[]} input.chatFiles chat files that were scanned (scope)
 */
export function mergeRecords({ chatRecords, liveRecords, itemized, chatFiles }) {
    const scanned = new Set(chatFiles);
    const byId = new Map();
    for (const record of chatRecords) byId.set(record.id, { ...record });

    for (const live of liveRecords) {
        if (!scanned.has(live.chatFile)) continue;
        const base = byId.get(live.id);
        if (!base) continue; // message or swipe no longer exists
        byId.set(live.id, {
            ...base,
            model: live.model ?? base.model,
            api: live.api ?? base.api,
            timestamp: live.timestamp ?? base.timestamp,
            inputTokens: live.inputTokens,
            inputSource: live.inputSource,
            contextSize: live.contextSize,
            apiOutputTokens: live.apiOutputTokens,
            cacheReadTokens: live.cacheReadTokens,
            cacheWriteTokens: live.cacheWriteTokens,
            hasUsage: live.hasUsage,
            durationMs: live.durationMs,
            source: 'live',
        });
    }

    for (const record of byId.values()) {
        const info = itemized?.[`${record.chatFile}#${record.mesIndex}`];
        if (!info) continue;
        // Itemized prompts describe the latest generation of that message = the selected swipe in most cases.
        if (!record.selected) continue;
        if (record.inputTokens === null || record.inputTokens === undefined) {
            record.inputTokens = info.inputTokens;
            record.inputSource = 'itemized';
            if (record.source === 'chatfile') record.source = 'itemized';
        }
        record.inputBreakdown = info.inputBreakdown ?? record.inputBreakdown;
        if (!record.contextSize && info.contextSize) record.contextSize = info.contextSize;
    }

    return [...byId.values()];
}

/* ------------------------------------------------------------------ */
/* Filters                                                             */
/* ------------------------------------------------------------------ */

export function applyFilters(records, { includeAllSwipes, includeSystem, from, to, model }) {
    const fromTime = from ? Date.parse(from) : null;
    const toTime = to ? Date.parse(to) + 24 * 3600 * 1000 - 1 : null;
    const modelKey = model ? normalizeModelName(model) : null;
    return records.filter((r) => {
        if (!includeAllSwipes && !r.selected) return false;
        if (!includeSystem && r.isSystem) return false;
        if (fromTime || toTime) {
            const t = r.timestamp ? Date.parse(r.timestamp) : NaN;
            if (Number.isNaN(t)) return false;
            if (fromTime && t < fromTime) return false;
            if (toTime && t > toTime) return false;
        }
        if (modelKey && normalizeModelName(r.model) !== modelKey) return false;
        return true;
    });
}

/* ------------------------------------------------------------------ */
/* Basic statistics                                                    */
/* ------------------------------------------------------------------ */

function quantile(sorted, q) {
    if (!sorted.length) return null;
    const pos = (sorted.length - 1) * q;
    const lo = Math.floor(pos);
    const hi = Math.ceil(pos);
    return sorted[lo] + (sorted[hi] - sorted[lo]) * (pos - lo);
}

export function describe(values) {
    const list = values.filter(v => Number.isFinite(v));
    if (!list.length) return { count: 0, mean: null, median: null, p90: null, min: null, max: null, sum: 0 };
    const sorted = [...list].sort((a, b) => a - b);
    const sum = sorted.reduce((a, b) => a + b, 0);
    return {
        count: sorted.length,
        mean: sum / sorted.length,
        median: quantile(sorted, 0.5),
        p90: quantile(sorted, 0.9),
        min: sorted[0],
        max: sorted[sorted.length - 1],
        sum,
    };
}

const isNum = v => typeof v === 'number' && Number.isFinite(v);

function inputGrowth(records) {
    const byChat = new Map();
    for (const r of records) {
        if (!isNum(r.inputTokens) || !r.selected) continue;
        if (!byChat.has(r.chatFile)) byChat.set(r.chatFile, []);
        byChat.get(r.chatFile).push(r);
    }
    const diffs = [];
    for (const list of byChat.values()) {
        list.sort((a, b) => a.mesIndex - b.mesIndex);
        for (let i = 1; i < list.length; i++) diffs.push(list[i].inputTokens - list[i - 1].inputTokens);
    }
    return describe(diffs);
}

function costSummary(records, prices, overrides) {
    let total = 0;
    let priced = 0;
    let unpriced = 0;
    let noCacheInfo = 0;
    let inputUnknown = 0;
    const unpricedModels = new Set();
    for (const r of records) {
        const c = recordCost(r, prices, overrides);
        if (!c.priced) {
            unpriced++;
            unpricedModels.add(r.model || '(unknown)');
            continue;
        }
        priced++;
        total += c.cost;
        if (!c.withCache) noCacheInfo++;
        if (!c.inputKnown) inputUnknown++;
    }
    return { total, priced, unpriced, noCacheInfo, inputUnknown, unpricedModels: [...unpricedModels].slice(0, 20) };
}

function cacheSummary(records) {
    const withUsage = records.filter(r => r.hasUsage && isNum(r.inputTokens));
    let read = 0;
    let write = 0;
    let input = 0;
    for (const r of withUsage) {
        read += r.cacheReadTokens || 0;
        write += r.cacheWriteTokens || 0;
        input += r.inputTokens;
    }
    return {
        records: withUsage.length,
        hitRate: input > 0 ? read / input : null,
        read,
        write,
        input,
    };
}

export function overview(records, userMessages, prices, overrides) {
    const input = records.map(r => r.inputTokens).filter(isNum);
    const output = records.map(r => r.outputTokens);
    const user = userMessages.map(u => u.tokens);

    const paired = records.filter(r => isNum(r.inputTokens) && r.inputTokens > 0);
    const pairedInput = paired.reduce((a, r) => a + r.inputTokens, 0);
    const pairedOutput = paired.reduce((a, r) => a + (r.outputTokens || 0), 0);

    const usage = records
        .filter(r => isNum(r.inputTokens) && isNum(r.contextSize) && r.contextSize > 0)
        .map(r => r.inputTokens / r.contextSize);

    const sources = { live: 0, itemized: 0, chatfile: 0 };
    for (const r of records) sources[r.source] = (sources[r.source] ?? 0) + 1;

    return {
        count: records.length,
        input: describe(input),
        output: describe(output),
        user: describe(user),
        coverage: records.length ? input.length / records.length : 0,
        ioRatio: pairedInput > 0 ? pairedOutput / pairedInput : null,
        contextUsage: describe(usage),
        growth: inputGrowth(records),
        estimatedOutput: records.filter(r => r.outputEstimated).length,
        sources,
        chats: new Set(records.map(r => r.chatFile)).size,
        cache: cacheSummary(records),
        cost: costSummary(records, prices, overrides),
    };
}

/* ------------------------------------------------------------------ */
/* Trend / breakdown / compare                                         */
/* ------------------------------------------------------------------ */

export function trendByIndex(records, maxPoints = 400) {
    const buckets = new Map();
    for (const r of records) {
        const b = buckets.get(r.mesIndex) ?? { input: [], output: [] };
        if (isNum(r.inputTokens)) b.input.push(r.inputTokens);
        b.output.push(r.outputTokens);
        buckets.set(r.mesIndex, b);
    }
    let indices = [...buckets.keys()].sort((a, b) => a - b);
    // Group neighbouring indices when there are too many points
    const step = Math.max(1, Math.ceil(indices.length / maxPoints));
    const points = [];
    for (let i = 0; i < indices.length; i += step) {
        const slice = indices.slice(i, i + step);
        const inputs = slice.flatMap(k => buckets.get(k).input);
        const outputs = slice.flatMap(k => buckets.get(k).output);
        points.push({
            x: slice[0],
            input: inputs.length ? describe(inputs).mean : null,
            output: outputs.length ? describe(outputs).mean : null,
            n: outputs.length,
        });
    }
    return points;
}

export function trendByDay(records, prices, overrides) {
    const days = new Map();
    for (const r of records) {
        if (!r.timestamp) continue;
        const day = r.timestamp.slice(0, 10);
        const d = days.get(day) ?? { input: [], output: [], cost: 0, count: 0 };
        if (isNum(r.inputTokens)) d.input.push(r.inputTokens);
        d.output.push(r.outputTokens);
        const c = recordCost(r, prices, overrides);
        if (c.priced) d.cost += c.cost;
        d.count++;
        days.set(day, d);
    }
    return [...days.keys()].sort().map(day => {
        const d = days.get(day);
        return {
            day,
            input: d.input.length ? describe(d.input).mean : null,
            output: describe(d.output).mean,
            outputSum: d.output.reduce((a, b) => a + b, 0),
            inputSum: d.input.reduce((a, b) => a + b, 0),
            cost: d.cost,
            count: d.count,
        };
    });
}

export function breakdown(records) {
    const withBreakdown = records.filter(r => r.inputBreakdown);
    const sums = Object.fromEntries(BREAKDOWN_KEYS.map(k => [k, 0]));
    for (const r of withBreakdown) {
        for (const k of BREAKDOWN_KEYS) sums[k] += Number(r.inputBreakdown[k]) || 0;
    }
    const count = withBreakdown.length;
    const means = Object.fromEntries(BREAKDOWN_KEYS.map(k => [k, count ? sums[k] / count : null]));

    // Per character, for the stacked bar
    const byOwner = new Map();
    for (const r of withBreakdown) {
        const key = r.characterAvatar ?? '?';
        const o = byOwner.get(key) ?? { name: r.characterName ?? key, count: 0, sums: Object.fromEntries(BREAKDOWN_KEYS.map(k => [k, 0])) };
        o.count++;
        for (const k of BREAKDOWN_KEYS) o.sums[k] += Number(r.inputBreakdown[k]) || 0;
        byOwner.set(key, o);
    }
    const owners = [...byOwner.entries()]
        .map(([key, o]) => ({ key, name: o.name, count: o.count, means: Object.fromEntries(BREAKDOWN_KEYS.map(k => [k, o.sums[k] / o.count])) }))
        .sort((a, b) => b.count - a.count)
        .slice(0, 15);

    return { count, means, owners };
}

export function compare(records, groupBy, prices, overrides, ownerNames = {}) {
    const keyOf = {
        character: r => r.characterAvatar ?? '?',
        model: r => r.model || '(unknown)',
        chat: r => r.chatFile,
    }[groupBy];
    const groups = new Map();
    for (const r of records) {
        const key = keyOf(r);
        const g = groups.get(key) ?? { key, name: key, records: [] };
        if (groupBy === 'character') g.name = ownerNames[key] ?? r.characterName ?? key;
        if (groupBy === 'chat') g.owner = ownerNames[r.characterAvatar] ?? r.characterName ?? '';
        g.records.push(r);
        groups.set(key, g);
    }
    return [...groups.values()].map(g => {
        const input = g.records.map(r => r.inputTokens).filter(isNum);
        const output = g.records.map(r => r.outputTokens);
        const cost = costSummary(g.records, prices, overrides);
        const cache = cacheSummary(g.records);
        const times = g.records.map(r => r.timestamp).filter(Boolean).sort();
        return {
            key: g.key,
            name: g.name,
            owner: g.owner ?? '',
            count: g.records.length,
            avgInput: input.length ? describe(input).mean : null,
            avgOutput: describe(output).mean,
            medianOutput: describe(output).median,
            sumOutput: output.reduce((a, b) => a + b, 0),
            sumInput: input.reduce((a, b) => a + b, 0),
            coverage: g.records.length ? input.length / g.records.length : 0,
            cost: cost.priced ? cost.total : null,
            unpriced: cost.unpriced,
            cacheHitRate: cache.hitRate,
            last: times[times.length - 1] ?? null,
        };
    });
}

export function modelsOf(records) {
    return [...new Set(records.map(r => r.model).filter(Boolean))].sort();
}

/* ------------------------------------------------------------------ */
/* Full computation used by the dashboard                              */
/* ------------------------------------------------------------------ */

export function computeAll(payload) {
    const { chatRecords, userMessages, liveRecords, itemized, chatFiles, filters, prices, overrides, ownerNames } = payload;
    const merged = mergeRecords({ chatRecords, liveRecords, itemized, chatFiles });
    const models = modelsOf(merged);
    const records = applyFilters(merged, filters);

    const fromTime = filters.from ? Date.parse(filters.from) : null;
    const toTime = filters.to ? Date.parse(filters.to) + 24 * 3600 * 1000 - 1 : null;
    const users = userMessages.filter(u => {
        if (!filters.includeSystem && u.isSystem) return false;
        if (fromTime || toTime) {
            const t = u.timestamp ? Date.parse(u.timestamp) : NaN;
            if (Number.isNaN(t)) return false;
            if (fromTime && t < fromTime) return false;
            if (toTime && t > toTime) return false;
        }
        return true;
    });

    records.sort((a, b) => (b.timestamp ?? '').localeCompare(a.timestamp ?? '') || b.mesIndex - a.mesIndex);
    const log = records.map(r => {
        const c = recordCost(r, prices, overrides);
        return { ...r, cost: c.priced ? c.cost : null };
    });

    return {
        models,
        overview: overview(records, users, prices, overrides),
        trendIndex: trendByIndex(records),
        trendDay: trendByDay(records, prices, overrides),
        breakdown: breakdown(records),
        compare: {
            character: compare(records, 'character', prices, overrides, ownerNames),
            model: compare(records, 'model', prices, overrides, ownerNames),
            chat: compare(records, 'chat', prices, overrides, ownerNames),
        },
        log,
    };
}
