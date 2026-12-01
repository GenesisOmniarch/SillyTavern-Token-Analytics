/**
 * Price table lookup and cost calculation (pure; used in the Web Worker too).
 * Cost is never stored: it is recalculated from token counts on every render
 * so that an updated price table re-prices past records as well.
 */

/**
 * Normalize a model name for matching:
 *  - lower case, provider prefix removed ("anthropic/claude-..." -> "claude-...")
 *  - variant / snapshot suffixes removed (":free", ":thinking", "@20250514", "-20250514", "-2025-05-14", "-v1:0")
 *  - dots converted to hyphens ("claude-3.5-sonnet" -> "claude-3-5-sonnet", "gpt-4.1" -> "gpt-4-1")
 */
export function normalizeModelName(model) {
    let s = String(model ?? '').trim().toLowerCase();
    if (!s) return '';
    s = s.split('/').pop();
    s = s.replace(/:[a-z0-9-]+$/, '');
    s = s.replace(/@[0-9a-z-]+$/, '');
    s = s.replace(/-v\d+$/, '');                  // bedrock style "-v1:0" (":0" removed above)
    s = s.replace(/-(\d{8}|\d{4}-\d{2}-\d{2})$/, '');
    s = s.replace(/^(us|eu|apac|global)\.anthropic\./, '').replace(/^anthropic\./, '');
    s = s.replace(/\./g, '-');
    return s;
}

/**
 * Find the price entry for a model.
 * @param {object} table prices.json content
 * @param {object} overrides user overrides { normalizedName: price }
 * @param {string} model raw model name
 * @returns {{ key: string, price: object } | null}
 */
export function findPrice(table, overrides, model) {
    const name = normalizeModelName(model);
    if (!name) return null;
    if (overrides && overrides[name]) return { key: name, price: overrides[name] };
    const models = table?.models ?? {};
    const aliases = table?.aliases ?? {};
    const aliasTarget = aliases[name] ?? aliases[normalizeModelName(name)];
    if (aliasTarget && models[aliasTarget]) return { key: aliasTarget, price: models[aliasTarget] };
    if (models[name]) return { key: name, price: models[name] };
    // Exact match only: an unlisted model is shown as "price unknown" rather than guessed.
    return null;
}

/**
 * Apply scheduled list-price changes ("changes": [{ "from": "2027-01-01", ...fields }])
 * whose start date has passed. Prices are always those in effect today, so the
 * whole history is converted with one yardstick.
 */
export function priceInEffect(price, now = new Date()) {
    let current = price;
    if (Array.isArray(price?.changes)) {
        const today = now.toISOString().slice(0, 10);
        const due = price.changes.filter(c => c.from && c.from <= today).sort((a, b) => a.from.localeCompare(b.from));
        for (const change of due) {
            const { from, ...fields } = change;
            current = { ...current, ...fields };
        }
    }
    return current;
}

function rateFor(basePrice, inputTokens) {
    const price = priceInEffect(basePrice);
    let rate = price;
    if (Array.isArray(price.tiers)) {
        for (const tier of price.tiers) {
            if (inputTokens > Number(tier.above)) rate = { ...price, ...tier };
        }
    }
    return {
        input: Number(rate.input) || 0,
        output: Number(rate.output) || 0,
        cacheRead: Number(rate.cacheRead ?? rate.input) || 0,
        cacheWrite: Number(rate.cacheWrite ?? rate.input) || 0,
    };
}

/**
 * Cost of a record in USD.
 * @returns {{ cost: number|null, priced: boolean, inputKnown: boolean, withCache: boolean }}
 */
export function recordCost(record, table, overrides) {
    const found = findPrice(table, overrides, record.model);
    if (!found) return { cost: null, priced: false, inputKnown: record.inputTokens !== null, withCache: false };
    const input = Number.isFinite(record.inputTokens) ? record.inputTokens : 0;
    const output = Number.isFinite(record.apiOutputTokens) ? record.apiOutputTokens : (record.outputTokens || 0);
    const read = Number.isFinite(record.cacheReadTokens) ? record.cacheReadTokens : 0;
    const write = Number.isFinite(record.cacheWriteTokens) ? record.cacheWriteTokens : 0;
    const normal = Math.max(0, input - read - write);
    const rate = rateFor(found.price, input);
    const cost = (normal * rate.input + read * rate.cacheRead + write * rate.cacheWrite + output * rate.output) / 1_000_000;
    return { cost, priced: true, inputKnown: Number.isFinite(record.inputTokens), withCache: !!record.hasUsage };
}
