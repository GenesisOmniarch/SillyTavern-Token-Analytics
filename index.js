/**
 * SillyTavern Token Analytics
 * Aggregates input-context / output token counts across past chats and new generations.
 */
import { ctx, EXTENSION_NAME, tr, trf } from './src/util.js';
import { getSettings, saveSettings } from './src/settings.js';
import {
    installFetchWrapper,
    interceptor,
    onGenerateAfterData,
    onGenerationStarted,
    onMessageReceived,
    setRecordListener,
} from './src/recorder.js';
import { clearCaches, clearLiveRecords, liveStore } from './src/store.js';
import { collect, analyze } from './src/analytics.js';
import { openDashboard } from './ui/dashboard.js';

// generate_interceptor declared in manifest.json. Only reads contextSize; never touches the chat.
globalThis.tokenAnalyticsInterceptor = async function (chat, contextSize, abort, type) {
    try {
        if (getSettings().enabled) await interceptor(chat, contextSize, abort, type);
    } catch (error) {
        console.debug('[Token Analytics] interceptor', error);
    }
};

async function updateLogCount() {
    const el = document.getElementById('token_analytics_log_count');
    if (!el) return;
    try {
        const count = await liveStore().length();
        el.textContent = trf('${0} generations recorded', count);
    } catch {
        el.textContent = '';
    }
}

function bindCheckbox(id, key) {
    const settings = getSettings();
    const el = document.getElementById(id);
    if (!el) return;
    el.checked = !!settings[key];
    el.addEventListener('change', () => {
        settings[key] = el.checked;
        saveSettings();
    });
}

async function renderSettingsPanel() {
    const { renderExtensionTemplateAsync, Popup } = ctx();
    const html = await renderExtensionTemplateAsync(EXTENSION_NAME, 'ui/settings');
    const container = document.getElementById('extensions_settings2') ?? document.getElementById('extensions_settings');
    container?.insertAdjacentHTML('beforeend', html);

    const settings = getSettings();
    bindCheckbox('token_analytics_enabled', 'enabled');
    bindCheckbox('token_analytics_all_swipes', 'includeAllSwipes');
    bindCheckbox('token_analytics_system', 'includeSystem');
    bindCheckbox('token_analytics_stored', 'useStoredTokenCount');
    bindCheckbox('token_analytics_itemized', 'importItemized');
    bindCheckbox('token_analytics_record', 'recordLive');
    bindCheckbox('token_analytics_usage', 'captureUsage');

    const scope = document.getElementById('token_analytics_scope');
    scope.value = settings.defaultScope;
    scope.addEventListener('change', () => {
        settings.defaultScope = scope.value;
        saveSettings();
    });

    document.getElementById('token_analytics_open').addEventListener('click', () => {
        openDashboard().catch(error => {
            console.error('[Token Analytics]', error);
            toastr.error(String(error?.message ?? error), tr('Token Analytics'));
        });
    });

    document.getElementById('token_analytics_clear_log').addEventListener('click', async () => {
        const ok = await Popup.show.confirm(tr('Delete generation log'), tr('Delete all recorded generations? This cannot be undone.'));
        if (!ok) return;
        await clearLiveRecords();
        await updateLogCount();
        toastr.success(tr('Generation log deleted.'));
    });

    document.getElementById('token_analytics_clear_cache').addEventListener('click', async () => {
        await clearCaches();
        toastr.success(tr('Scan cache cleared.'));
    });

    const prices = document.getElementById('token_analytics_prices');
    const status = document.getElementById('token_analytics_prices_status');
    const overrides = settings.priceOverrides ?? {};
    prices.value = Object.keys(overrides).length ? JSON.stringify(overrides, null, 2) : '';
    prices.addEventListener('change', () => {
        const text = prices.value.trim();
        if (!text) {
            settings.priceOverrides = {};
            status.textContent = '';
            saveSettings();
            return;
        }
        try {
            const parsed = JSON.parse(text);
            if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('object expected');
            const normalized = {};
            for (const [model, price] of Object.entries(parsed)) {
                normalized[model.toLowerCase().split('/').pop().replace(/\./g, '-')] = price;
            }
            settings.priceOverrides = normalized;
            status.textContent = trf('${0} overrides saved.', Object.keys(normalized).length);
            saveSettings();
        } catch (error) {
            status.textContent = `${tr('Invalid JSON:')} ${error.message}`;
        }
    });

    await updateLogCount();
}

/* ------------------------------------------------------------------ */
/* /tokenstats                                                         */
/* ------------------------------------------------------------------ */

function fmt(v) {
    return v === null || v === undefined || !Number.isFinite(v) ? '—' : Math.round(v).toLocaleString();
}

async function tokenStatsSummary(scope) {
    const data = await collect(scope);
    const { overview: o } = await analyze(data, {});
    const lines = [
        `${tr('Token Analytics')} — ${tr(scope === 'chat' ? 'Current chat' : scope === 'all' ? 'All characters' : 'All chats of current character')}`,
        `${tr('Output (AI messages)')}: ${tr('avg')} ${fmt(o.output.mean)} / ${tr('Median')} ${fmt(o.output.median)} / ${tr('Max')} ${fmt(o.output.max)} / ${tr('Total')} ${fmt(o.output.sum)} (${fmt(o.output.count)})`,
        `${tr('Input context')}: ${tr('avg')} ${fmt(o.input.mean)} / ${tr('Median')} ${fmt(o.input.median)} / ${tr('Max')} ${fmt(o.input.max)} — ${tr('Coverage')} ${(o.coverage * 100).toFixed(0)}%`,
        `${tr('User messages')}: ${tr('avg')} ${fmt(o.user.mean)} / ${tr('Total')} ${fmt(o.user.sum)}`,
    ];
    if (o.cache.hitRate !== null) lines.push(`${tr('Cache hit rate')}: ${(o.cache.hitRate * 100).toFixed(1)}%`);
    if (o.cost.priced) lines.push(`${tr('Estimated cost')}: $${o.cost.total.toFixed(4)}`);
    return lines.join('\n');
}

function registerSlashCommand() {
    const { SlashCommandParser, SlashCommand, SlashCommandNamedArgument, SlashCommandEnumValue, ARGUMENT_TYPE } = ctx();
    if (!SlashCommandParser?.addCommandObject || !SlashCommand?.fromProps) return;
    SlashCommandParser.addCommandObject(SlashCommand.fromProps({
        name: 'tokenstats',
        helpString: tr('Show token statistics (output / input context averages) for the current chat. Use scope=character or scope=all for wider ranges.'),
        returns: 'summary text',
        namedArgumentList: [
            SlashCommandNamedArgument.fromProps({
                name: 'scope',
                description: 'chat | character | all',
                typeList: [ARGUMENT_TYPE.STRING],
                defaultValue: 'chat',
                enumList: ['chat', 'character', 'all'].map(v => new SlashCommandEnumValue(v)),
            }),
            SlashCommandNamedArgument.fromProps({
                name: 'quiet',
                description: 'do not show a popup, only return the text',
                typeList: [ARGUMENT_TYPE.BOOLEAN],
                defaultValue: 'false',
                enumList: ['true', 'false'],
            }),
        ],
        callback: async (args) => {
            const scope = ['chat', 'character', 'all'].includes(String(args.scope)) ? String(args.scope) : 'chat';
            const text = await tokenStatsSummary(scope);
            if (String(args.quiet) !== 'true') {
                const { callGenericPopup, POPUP_TYPE } = ctx();
                const html = `<pre class="token-analytics-summary">${text.replace(/[&<>]/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]))}</pre>`;
                callGenericPopup(html, POPUP_TYPE.TEXT, '', { allowVerticalScrolling: true });
            }
            return text;
        },
    }));
}

/* ------------------------------------------------------------------ */
/* Init                                                                */
/* ------------------------------------------------------------------ */

(async function init() {
    const { eventSource, eventTypes } = ctx();
    getSettings();

    installFetchWrapper();
    setRecordListener(() => updateLogCount());

    eventSource.on(eventTypes.GENERATION_STARTED, (type, options, dryRun) => {
        if (getSettings().enabled) onGenerationStarted(type, options, dryRun);
    });
    eventSource.on(eventTypes.GENERATE_AFTER_DATA, (data, dryRun) => {
        if (getSettings().enabled) onGenerateAfterData(data, dryRun);
    });
    eventSource.on(eventTypes.MESSAGE_RECEIVED, (mesId, type) => {
        if (getSettings().enabled) onMessageReceived(mesId, type);
    });

    try {
        await renderSettingsPanel();
    } catch (error) {
        console.error('[Token Analytics] settings panel failed', error);
    }
    try {
        registerSlashCommand();
    } catch (error) {
        console.error('[Token Analytics] slash command registration failed', error);
    }
})();
