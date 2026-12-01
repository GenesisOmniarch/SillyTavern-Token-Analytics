/**
 * Dashboard popup: filters, tabs (overview / trend / breakdown / compare / log), charts and export.
 */
import { ctx, EXTENSION_NAME, EXTENSION_URL, escapeHtml, tr, trf } from '../src/util.js';
import { getSettings } from '../src/settings.js';
import { collect, analyze, getPrices } from '../src/analytics.js';
import { BREAKDOWN_KEYS } from '../src/stats.js';

/* ------------------------------------------------------------------ */
/* Formatting                                                          */
/* ------------------------------------------------------------------ */

const fmtInt = (v) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString());
const fmtPct = (v, digits = 1) => (v === null || v === undefined || !Number.isFinite(v) ? '—' : `${(v * 100).toFixed(digits)}%`);
const fmtUsd = (v) => {
    if (v === null || v === undefined || !Number.isFinite(v)) return '—';
    if (v === 0) return '$0';
    if (Math.abs(v) < 0.01) return `$${v.toFixed(4)}`;
    return `$${v.toLocaleString(undefined, { minimumFractionDigits: 2, maximumFractionDigits: 2 })}`;
};
const fmtDate = (iso) => {
    if (!iso) return '—';
    const d = new Date(iso);
    return Number.isNaN(d.getTime()) ? '—' : d.toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
};

const BREAKDOWN_LABELS = {
    system: 'System / preset',
    character: 'Character card',
    worldInfo: 'World Info',
    examples: 'Example dialogue',
    history: 'Chat history',
    other: 'Other',
};

const SOURCE_LABELS = {
    api: 'API usage',
    estimate: 'Measured at send',
    itemized: 'Prompt itemization',
};

/* ------------------------------------------------------------------ */
/* Chart.js (bundled, loaded on demand)                                */
/* ------------------------------------------------------------------ */

let chartLibPromise = null;
function loadChartLib() {
    if (window.Chart) return Promise.resolve(window.Chart);
    if (!chartLibPromise) {
        chartLibPromise = new Promise((resolve, reject) => {
            const script = document.createElement('script');
            script.src = `${EXTENSION_URL}lib/chart.umd.min.js`;
            script.onload = () => resolve(window.Chart);
            script.onerror = () => reject(new Error('Chart.js could not be loaded'));
            document.head.appendChild(script);
        });
    }
    return chartLibPromise;
}

/** Validated categorical palette (light / dark steps). Fixed order: entity -> slot. */
const PALETTE = {
    light: ['#257de0', '#f47230', '#00b894', '#f2a600', '#ee7fac', '#008a17'],
    dark: ['#338ced', '#e76624', '#00a888', '#d28e05', '#e24d8b', '#0aac23'],
};

function parseColor(value) {
    const probe = document.createElement('div');
    probe.style.color = value;
    document.body.appendChild(probe);
    const rgb = getComputedStyle(probe).color.match(/[\d.]+/g)?.map(Number) ?? [0, 0, 0];
    probe.remove();
    return rgb;
}

function theme() {
    const style = getComputedStyle(document.body);
    const text = style.getPropertyValue('--SmartThemeBodyColor').trim() || style.color;
    const surface = style.getPropertyValue('--SmartThemeBlurTintColor').trim() || style.backgroundColor;
    const [r, g, b] = parseColor(surface);
    const luminance = (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;
    const dark = luminance < 0.5;
    const [tr_, tg, tb] = parseColor(text);
    return {
        dark,
        series: dark ? PALETTE.dark : PALETTE.light,
        text,
        muted: `rgba(${tr_}, ${tg}, ${tb}, 0.7)`,
        grid: `rgba(${tr_}, ${tg}, ${tb}, 0.12)`,
        surface: dark ? '#191919' : '#ffffff',
    };
}

/* ------------------------------------------------------------------ */
/* Dashboard                                                           */
/* ------------------------------------------------------------------ */

class Dashboard {
    constructor(root) {
        this.root = root;
        this.$ = (sel) => root.querySelector(sel);
        this.charts = {};
        this.data = null;
        this.result = null;
        this.abort = null;
        this.compareSort = { key: 'count', dir: -1 };
        this.activeTab = 'overview';
    }

    async init() {
        const settings = getSettings();
        this.$('#ta_scope').value = settings.defaultScope;
        this.$('#ta_scope').addEventListener('change', () => this.load());
        this.$('#ta_rescan').addEventListener('click', () => this.load());
        this.$('#ta_stop').addEventListener('click', () => this.abort?.abort());
        for (const id of ['#ta_from', '#ta_to', '#ta_model']) {
            this.$(id).addEventListener('change', () => this.refresh());
        }
        this.$('#ta_trend_axis').addEventListener('change', () => this.renderTrend());
        this.$('#ta_compare_by').addEventListener('change', () => this.renderCompare());
        this.$('#ta_export_csv').addEventListener('click', () => this.exportCsv());
        this.$('#ta_export_json').addEventListener('click', () => this.exportJson());
        this.root.querySelectorAll('.ta-tab').forEach(button => {
            button.addEventListener('click', () => this.showTab(button.dataset.tab));
        });
        await this.load();
    }

    destroy() {
        this.abort?.abort();
        Object.values(this.charts).forEach(chart => chart?.destroy());
        this.charts = {};
    }

    showTab(tab) {
        this.activeTab = tab;
        this.root.querySelectorAll('.ta-tab').forEach(b => b.classList.toggle('active', b.dataset.tab === tab));
        this.root.querySelectorAll('.ta-panel').forEach(p => p.classList.toggle('active', p.dataset.panel === tab));
        this.renderActive();
    }

    setProgress(visible, ratio = 0, label = '') {
        this.$('#ta_progress').hidden = !visible;
        this.$('#ta_progress_fill').style.width = `${Math.round(ratio * 100)}%`;
        this.$('#ta_progress_label').textContent = label;
    }

    notice(html) {
        const el = this.$('#ta_notice');
        el.hidden = !html;
        el.innerHTML = html ?? '';
    }

    async load() {
        this.abort?.abort();
        const abort = new AbortController();
        this.abort = abort;
        const scope = this.$('#ta_scope').value;
        this.notice('');
        this.setProgress(true, 0, tr('Listing chats…'));
        try {
            const data = await collect(scope, {
                signal: abort.signal,
                onProgress: (phase, done, total) => {
                    if (this.abort !== abort) return;
                    if (phase === 'scan') {
                        this.setProgress(true, total ? done / total : 0, total ? trf('Reading chats: ${0} / ${1}', done, total) : tr('Listing chats…'));
                    } else {
                        this.setProgress(true, total ? done / total : 0, trf('Reading prompt itemization: ${0} / ${1}', done, total));
                    }
                },
            });
            if (this.abort !== abort) return;
            this.data = data;
            const notes = [];
            if (data.aborted) notes.push(tr('Scan was stopped. Results are partial.'));
            if (data.errors.length) notes.push(`${trf('${0} chats could not be read.', data.errors.length)} <small>${escapeHtml(data.errors.slice(0, 3).join(' / '))}</small>`);
            if (!data.chatFiles.length) notes.push(tr('No chats found for this scope. Open a character or group chat first.'));
            this.notice(notes.join('<br>'));
            await this.refresh();
        } catch (error) {
            console.error('[Token Analytics]', error);
            this.notice(escapeHtml(`${tr('Failed to load data.')} ${error.message}`));
        } finally {
            if (this.abort === abort) this.setProgress(false);
        }
    }

    async refresh() {
        if (!this.data) return;
        const filters = {
            from: this.$('#ta_from').value,
            to: this.$('#ta_to').value,
            model: this.$('#ta_model').value,
        };
        this.result = await analyze(this.data, filters);
        this.updateModelOptions();
        this.renderActive();
    }

    updateModelOptions() {
        const select = this.$('#ta_model');
        const current = select.value;
        const options = [`<option value="">${escapeHtml(tr('All models'))}</option>`]
            .concat(this.result.models.map(m => `<option value="${escapeHtml(m)}">${escapeHtml(m)}</option>`));
        select.innerHTML = options.join('');
        select.value = this.result.models.includes(current) ? current : '';
    }

    renderActive() {
        if (!this.result) return;
        switch (this.activeTab) {
            case 'overview': return this.renderOverview();
            case 'trend': return this.renderTrend();
            case 'breakdown': return this.renderBreakdown();
            case 'compare': return this.renderCompare();
            case 'log': return this.renderLog();
        }
    }

    /* ---------------- Overview ---------------- */

    async renderOverview() {
        const o = this.result.overview;
        const prices = await getPrices();
        const stat = (label, value, hint = '') => `<div class="ta-stat"><span class="ta-stat-label">${escapeHtml(tr(label))}</span><span class="ta-stat-value">${value}</span>${hint ? `<span class="ta-stat-hint">${hint}</span>` : ''}</div>`;
        const card = (title, hero, stats, foot = '') => `
            <div class="ta-card">
                <div class="ta-card-title">${escapeHtml(tr(title))}</div>
                <div class="ta-card-hero">${hero}</div>
                <div class="ta-card-stats">${stats.join('')}</div>
                ${foot ? `<div class="ta-card-foot">${foot}</div>` : ''}
            </div>`;

        const coverageBadge = `<span class="ta-badge" title="${escapeHtml(tr('Share of generations whose input context is known'))}">${escapeHtml(tr('Coverage'))} ${fmtPct(o.coverage, 0)} (${fmtInt(o.input.count)} / ${fmtInt(o.count)})</span>`;

        const cards = [
            card('Output (AI messages)', `${fmtInt(o.output.mean)} <small>${escapeHtml(tr('avg tokens'))}</small>`, [
                stat('Median', fmtInt(o.output.median)),
                stat('90th percentile', fmtInt(o.output.p90)),
                stat('Max', fmtInt(o.output.max)),
                stat('Min', fmtInt(o.output.min)),
                stat('Total', fmtInt(o.output.sum)),
                stat('Messages', fmtInt(o.output.count)),
            ], o.estimatedOutput ? escapeHtml(trf('${0} counts re-tokenized with the current tokenizer (estimate).', o.estimatedOutput)) : ''),
            card('Input context', `${fmtInt(o.input.mean)} <small>${escapeHtml(tr('avg tokens'))}</small> ${coverageBadge}`, [
                stat('Median', fmtInt(o.input.median)),
                stat('90th percentile', fmtInt(o.input.p90)),
                stat('Max', fmtInt(o.input.max)),
                stat('Total', fmtInt(o.input.sum)),
                stat('Context usage', fmtPct(o.contextUsage.mean), escapeHtml(trf('${0} gens', o.contextUsage.count))),
                stat('Growth per turn', o.growth.count ? `${o.growth.mean >= 0 ? '+' : ''}${fmtInt(o.growth.mean)}` : '—'),
            ], o.input.count ? '' : escapeHtml(tr('Input context is not stored in chat files. It is available for generations recorded after installing this extension, or from prompt itemization in this browser.'))),
            card('User messages', `${fmtInt(o.user.mean)} <small>${escapeHtml(tr('avg tokens'))}</small>`, [
                stat('Median', fmtInt(o.user.median)),
                stat('Max', fmtInt(o.user.max)),
                stat('Total', fmtInt(o.user.sum)),
                stat('Messages', fmtInt(o.user.count)),
            ]),
            card('Output / input ratio', o.ioRatio === null ? '—' : o.ioRatio.toFixed(3), [
                stat('Chats', fmtInt(o.chats)),
                stat('Recorded live', fmtInt(o.sources.live ?? 0)),
                stat('From itemization', fmtInt(o.sources.itemized ?? 0)),
                stat('Chat file only', fmtInt(o.sources.chatfile ?? 0)),
            ]),
            card('Cache hit rate', o.cache.hitRate === null ? escapeHtml(tr('No data')) : fmtPct(o.cache.hitRate), [
                stat('Cache read', fmtInt(o.cache.read)),
                stat('Cache write', fmtInt(o.cache.write)),
                stat('Gens with usage', fmtInt(o.cache.records)),
            ], escapeHtml(tr('Only generations whose API returned usage are counted. Others are shown as no data, not 0%.'))),
            card('Estimated cost', fmtUsd(o.cost.priced ? o.cost.total : null), [
                stat('Priced', fmtInt(o.cost.priced)),
                stat('Unknown price', fmtInt(o.cost.unpriced), o.cost.unpricedModels.length ? escapeHtml(o.cost.unpricedModels.slice(0, 3).join(', ')) : ''),
                stat('Without cache info', fmtInt(o.cost.noCacheInfo)),
                stat('Input unknown', fmtInt(o.cost.inputUnknown)),
            ], escapeHtml(trf('Converted at official list prices as of ${0}. Not the amount actually paid. Generations without cache info are priced without cache discount; generations with unknown input count output only.', prices.updatedAt ?? '?'))),
        ];
        this.$('#ta_overview_cards').innerHTML = cards.join('');
        this.$('#ta_overview_notes').innerHTML = o.count ? '' : `<p class="ta-muted">${escapeHtml(tr('No AI messages match the current filters.'))}</p>`;
    }

    /* ---------------- Charts helpers ---------------- */

    async chart(key, canvasSelector, config) {
        const Chart = await loadChartLib();
        this.charts[key]?.destroy();
        const canvas = this.$(canvasSelector);
        if (!canvas) return;
        const t = theme();
        const base = {
            responsive: true,
            maintainAspectRatio: false,
            animation: false,
            interaction: { mode: 'index', intersect: false },
            plugins: {
                legend: { labels: { color: t.text, usePointStyle: true, boxWidth: 8 } },
                tooltip: { callbacks: {} },
            },
            scales: {
                x: { ticks: { color: t.muted, maxRotation: 0, autoSkip: true }, grid: { color: t.grid }, border: { color: t.grid } },
                y: { ticks: { color: t.muted }, grid: { color: t.grid }, border: { color: t.grid }, beginAtZero: true },
            },
        };
        const options = mergeDeep(base, config.options ?? {});
        this.charts[key] = new Chart(canvas, { ...config, options });
    }

    lineDataset(label, data, colorIndex) {
        const t = theme();
        const color = t.series[colorIndex];
        return {
            label,
            data,
            borderColor: color,
            backgroundColor: color,
            borderWidth: 2,
            pointRadius: data.length > 60 ? 0 : 3,
            pointHoverRadius: 5,
            pointBorderColor: t.surface,
            pointBorderWidth: 2,
            spanGaps: true,
            tension: 0,
        };
    }

    /* ---------------- Trend ---------------- */

    async renderTrend() {
        if (!this.result) return;
        const axis = this.$('#ta_trend_axis').value;
        const t = theme();
        const tokenTooltip = { callbacks: { label: (item) => `${item.dataset.label}: ${fmtInt(item.parsed.y)}` } };

        if (axis === 'index') {
            const points = this.result.trendIndex;
            const labels = points.map(p => `#${p.x}`);
            this.$('#ta_trend_input_title').textContent = tr('Input context by message number (avg tokens)');
            this.$('#ta_trend_output_title').textContent = tr('Output by message number (avg tokens)');
            this.$('#ta_trend_cost_block').hidden = true;
            await this.chart('input', '#ta_chart_input', {
                type: 'line',
                data: { labels, datasets: [this.lineDataset(tr('Input context'), points.map(p => p.input), 0)] },
                options: { plugins: { legend: { display: false }, tooltip: tokenTooltip } },
            });
            await this.chart('output', '#ta_chart_output', {
                type: 'line',
                data: { labels, datasets: [this.lineDataset(tr('Output'), points.map(p => p.output), 1)] },
                options: { plugins: { legend: { display: false }, tooltip: tokenTooltip } },
            });
            this.charts.cost?.destroy();
            delete this.charts.cost;
            return;
        }

        const days = this.result.trendDay;
        const labels = days.map(d => d.day);
        this.$('#ta_trend_input_title').textContent = tr('Input context per day (avg tokens)');
        this.$('#ta_trend_output_title').textContent = tr('Output per day (avg tokens)');
        this.$('#ta_trend_cost_title').textContent = tr('Estimated cost per day (USD, official list prices)');
        this.$('#ta_trend_cost_block').hidden = false;
        await this.chart('input', '#ta_chart_input', {
            type: 'line',
            data: { labels, datasets: [this.lineDataset(tr('Input context'), days.map(d => d.input), 0)] },
            options: { plugins: { legend: { display: false }, tooltip: tokenTooltip }, scales: { x: { offset: true } } },
        });
        await this.chart('output', '#ta_chart_output', {
            type: 'line',
            data: { labels, datasets: [this.lineDataset(tr('Output'), days.map(d => d.output), 1)] },
            options: { plugins: { legend: { display: false }, tooltip: tokenTooltip }, scales: { x: { offset: true } } },
        });
        await this.chart('cost', '#ta_chart_cost', {
            type: 'bar',
            data: {
                labels,
                datasets: [{
                    label: tr('Estimated cost'),
                    data: days.map(d => d.cost),
                    backgroundColor: t.series[2],
                    borderRadius: 4,
                    borderSkipped: 'start',
                    maxBarThickness: 24,
                }],
            },
            options: {
                plugins: {
                    legend: { display: false },
                    tooltip: { callbacks: { label: (item) => `${item.dataset.label}: ${fmtUsd(item.parsed.y)} (${days[item.dataIndex].count} ${tr('gens')})` } },
                },
            },
        });
    }

    /* ---------------- Breakdown ---------------- */

    async renderBreakdown() {
        const b = this.result.breakdown;
        const t = theme();
        if (!b.count) {
            this.$('#ta_breakdown_summary').innerHTML = `<p class="ta-muted">${escapeHtml(tr('No input breakdown available. Breakdowns come from prompt itemization stored in this browser.'))}</p>`;
            this.charts.breakdown?.destroy();
            delete this.charts.breakdown;
            return;
        }
        const total = BREAKDOWN_KEYS.reduce((a, k) => a + (b.means[k] ?? 0), 0);
        const rows = BREAKDOWN_KEYS.map((k, i) => `
            <tr>
                <td><span class="ta-swatch" style="background:${t.series[i]}"></span>${escapeHtml(tr(BREAKDOWN_LABELS[k]))}</td>
                <td class="ta-num">${fmtInt(b.means[k])}</td>
                <td class="ta-num">${total ? fmtPct(b.means[k] / total) : '—'}</td>
            </tr>`).join('');
        this.$('#ta_breakdown_summary').innerHTML = `
            <p class="ta-muted">${escapeHtml(trf('Average over ${0} generations with a breakdown.', b.count))}</p>
            <div class="ta-table-wrap"><table class="ta-table ta-table-compact">
                <thead><tr><th>${escapeHtml(tr('Part'))}</th><th class="ta-num">${escapeHtml(tr('Avg tokens'))}</th><th class="ta-num">${escapeHtml(tr('Share'))}</th></tr></thead>
                <tbody>${rows}</tbody>
                <tfoot><tr><th>${escapeHtml(tr('Total'))}</th><th class="ta-num">${fmtInt(total)}</th><th></th></tr></tfoot>
            </table></div>`;

        const owners = b.owners;
        await this.chart('breakdown', '#ta_chart_breakdown', {
            type: 'bar',
            data: {
                labels: owners.map(o => `${o.name} (${o.count})`),
                datasets: BREAKDOWN_KEYS.map((k, i) => ({
                    label: tr(BREAKDOWN_LABELS[k]),
                    data: owners.map(o => o.means[k]),
                    backgroundColor: t.series[i],
                    borderColor: t.surface,
                    borderWidth: { right: 2 },
                    borderSkipped: false,
                    maxBarThickness: 28,
                })),
            },
            options: {
                indexAxis: 'y',
                interaction: { mode: 'nearest', intersect: true },
                scales: { x: { stacked: true }, y: { stacked: true, grid: { display: false } } },
                plugins: { tooltip: { callbacks: { label: (item) => `${item.dataset.label}: ${fmtInt(item.parsed.x)}` } } },
            },
        });
        this.$('#ta_chart_breakdown').parentElement.style.height = `${Math.max(160, owners.length * 40 + 80)}px`;
    }

    /* ---------------- Compare ---------------- */

    renderCompare() {
        if (!this.result) return;
        const by = this.$('#ta_compare_by').value;
        const rows = [...this.result.compare[by]];
        const { key, dir } = this.compareSort;
        rows.sort((a, b) => {
            const va = a[key];
            const vb = b[key];
            if (va === vb) return 0;
            if (va === null || va === undefined) return 1;
            if (vb === null || vb === undefined) return -1;
            return (typeof va === 'string' ? va.localeCompare(vb) : va - vb) * dir;
        });

        const columns = [
            { key: 'name', label: by === 'character' ? 'Character' : by === 'model' ? 'Model' : 'Chat', fmt: (v, r) => `${escapeHtml(v)}${r.owner ? `<br><small class="ta-muted">${escapeHtml(r.owner)}</small>` : ''}`, cls: '' },
            { key: 'count', label: 'Gens', fmt: fmtInt },
            { key: 'avgOutput', label: 'Avg output', fmt: fmtInt },
            { key: 'medianOutput', label: 'Median output', fmt: fmtInt },
            { key: 'avgInput', label: 'Avg input', fmt: fmtInt },
            { key: 'coverage', label: 'Coverage', fmt: (v) => fmtPct(v, 0) },
            { key: 'sumOutput', label: 'Total output', fmt: fmtInt },
            { key: 'cacheHitRate', label: 'Cache hit', fmt: (v) => fmtPct(v) },
            { key: 'cost', label: 'Est. cost', fmt: fmtUsd },
            { key: 'last', label: 'Last', fmt: (v) => escapeHtml(fmtDate(v)) },
        ];
        const head = columns.map(c => {
            const arrow = c.key === key ? (dir > 0 ? ' ▲' : ' ▼') : '';
            return `<th class="${c.cls ?? 'ta-num'} ta-sortable" data-key="${c.key}">${escapeHtml(tr(c.label))}${arrow}</th>`;
        }).join('');
        const body = rows.slice(0, 500).map(r => `<tr>${columns.map(c => `<td class="${c.cls ?? 'ta-num'}">${c.fmt(r[c.key], r)}</td>`).join('')}</tr>`).join('');
        const table = this.$('#ta_compare_table');
        table.innerHTML = `<thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${columns.length}" class="ta-muted">${escapeHtml(tr('No data'))}</td></tr>`}</tbody>`;
        table.querySelectorAll('.ta-sortable').forEach(th => th.addEventListener('click', () => {
            const k = th.dataset.key;
            this.compareSort = { key: k, dir: this.compareSort.key === k ? -this.compareSort.dir : (k === 'name' ? 1 : -1) };
            this.renderCompare();
        }));
    }

    /* ---------------- Log ---------------- */

    logColumns() {
        const names = this.data?.ownerNames ?? {};
        return [
            { key: 'timestamp', label: 'Time', get: r => r.timestamp ?? '', fmt: r => escapeHtml(fmtDate(r.timestamp)), cls: 'ta-nowrap' },
            { key: 'character', label: 'Character', get: r => names[r.characterAvatar] ?? r.characterName ?? r.characterAvatar ?? '', fmt: r => escapeHtml(names[r.characterAvatar] ?? r.characterName ?? ''), cls: '' },
            { key: 'chatFile', label: 'Chat', get: r => r.chatFile, fmt: r => `<small>${escapeHtml(r.chatFile)}</small>`, cls: '' },
            { key: 'mesIndex', label: '#', get: r => r.mesIndex, fmt: r => `${r.mesIndex}${r.swipeIndex ? `<small>/${r.swipeIndex}</small>` : ''}` },
            { key: 'swipeIndex', label: 'Swipe', get: r => r.swipeIndex, csvOnly: true },
            { key: 'model', label: 'Model', get: r => r.model ?? '', fmt: r => `<small>${escapeHtml(r.model ?? '—')}</small>`, cls: 'ta-nowrap' },
            { key: 'inputTokens', label: 'Input', get: r => r.inputTokens ?? '', fmt: r => r.inputTokens === null || r.inputTokens === undefined ? '—' : `${fmtInt(r.inputTokens)} <small class="ta-muted" title="${escapeHtml(tr(SOURCE_LABELS[r.inputSource] ?? ''))}">${r.inputSource === 'api' ? 'API' : r.inputSource === 'itemized' ? 'IP' : '≈'}</small>` },
            { key: 'inputSource', label: 'Input source', get: r => r.inputSource ?? '', csvOnly: true },
            { key: 'contextSize', label: 'Context size', get: r => r.contextSize ?? '', csvOnly: true },
            { key: 'outputTokens', label: 'Output', get: r => r.outputTokens, fmt: r => `${fmtInt(r.outputTokens)}${r.outputEstimated ? ' <small class="ta-muted">≈</small>' : ''}` },
            { key: 'apiOutputTokens', label: 'API output', get: r => r.apiOutputTokens ?? '', csvOnly: true },
            { key: 'userTokens', label: 'User', get: r => r.userTokens ?? '', fmt: r => fmtInt(r.userTokens) },
            { key: 'cacheReadTokens', label: 'Cache read', get: r => r.cacheReadTokens ?? '', fmt: r => r.hasUsage ? fmtInt(r.cacheReadTokens) : '—' },
            { key: 'cacheWriteTokens', label: 'Cache write', get: r => r.cacheWriteTokens ?? '', csvOnly: true },
            { key: 'cost', label: 'Est. cost', get: r => r.cost ?? '', fmt: r => fmtUsd(r.cost) },
            { key: 'source', label: 'Source', get: r => r.source, csvOnly: true },
        ];
    }

    renderLog() {
        const log = this.result.log;
        const limit = 500;
        const columns = this.logColumns().filter(c => !c.csvOnly);
        const head = columns.map(c => `<th class="${c.cls ?? 'ta-num'}">${escapeHtml(tr(c.label))}</th>`).join('');
        const body = log.slice(0, limit).map(r => `<tr>${columns.map(c => `<td class="${c.cls ?? 'ta-num'}">${c.fmt(r)}</td>`).join('')}</tr>`).join('');
        this.$('#ta_log_table').innerHTML = `<thead><tr>${head}</tr></thead><tbody>${body || `<tr><td colspan="${columns.length}" class="ta-muted">${escapeHtml(tr('No data'))}</td></tr>`}</tbody>`;
        this.$('#ta_log_count').textContent = log.length > limit
            ? trf('Showing ${0} of ${1}. Export to get all rows.', limit, log.length)
            : trf('${0} rows', log.length);
    }

    download(filename, content, type) {
        const blob = new Blob([content], { type });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        document.body.appendChild(a);
        a.click();
        a.remove();
        setTimeout(() => URL.revokeObjectURL(url), 1000);
    }

    fileStem() {
        const date = new Date().toISOString().slice(0, 10);
        return `token-analytics-${this.$('#ta_scope').value}-${date}`;
    }

    exportCsv() {
        if (!this.result) return;
        const columns = this.logColumns();
        const escape = (v) => {
            const s = String(v ?? '');
            return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
        };
        const lines = [columns.map(c => c.key).join(',')];
        for (const r of this.result.log) lines.push(columns.map(c => escape(c.get(r))).join(','));
        this.download(`${this.fileStem()}.csv`, '﻿' + lines.join('\r\n'), 'text/csv;charset=utf-8');
    }

    exportJson() {
        if (!this.result) return;
        const { log, ...summary } = this.result;
        const payload = {
            exportedAt: new Date().toISOString(),
            scope: this.$('#ta_scope').value,
            filters: { from: this.$('#ta_from').value || null, to: this.$('#ta_to').value || null, model: this.$('#ta_model').value || null },
            summary,
            records: log,
        };
        this.download(`${this.fileStem()}.json`, JSON.stringify(payload, null, 2), 'application/json');
    }
}

function mergeDeep(target, source) {
    const out = { ...target };
    for (const [key, value] of Object.entries(source)) {
        if (value && typeof value === 'object' && !Array.isArray(value) && typeof out[key] === 'object' && out[key] !== null && !Array.isArray(out[key])) {
            out[key] = mergeDeep(out[key], value);
        } else {
            out[key] = value;
        }
    }
    return out;
}

/** Open the dashboard popup. */
export async function openDashboard() {
    const { Popup, POPUP_TYPE, renderExtensionTemplateAsync } = ctx();
    const html = await renderExtensionTemplateAsync(EXTENSION_NAME, 'ui/dashboard');
    const popup = new Popup(html, POPUP_TYPE.TEXT, '', {
        large: true,
        wide: true,
        allowVerticalScrolling: true,
        okButton: tr('Close'),
    });
    const shown = popup.show();
    const root = popup.dlg.querySelector('#token_analytics_dashboard');
    const dashboard = new Dashboard(root);
    dashboard.init().catch(error => console.error('[Token Analytics]', error));
    try {
        await shown;
    } finally {
        dashboard.destroy();
    }
}
