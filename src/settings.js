import { ctx, MODULE_NAME } from './util.js';

export const defaultSettings = Object.freeze({
    enabled: true,
    recordLive: true,          // record each new generation
    captureUsage: true,        // read API usage (cache / real token counts) from generation responses
    defaultScope: 'character', // 'chat' | 'character' | 'all'
    includeAllSwipes: false,
    includeSystem: false,      // include system / hidden / narrator messages
    useStoredTokenCount: true, // prefer extra.token_count stored in messages
    importItemized: true,      // import past input context from itemized prompts (this browser only)
    scanConcurrency: 4,
    priceOverrides: {},        // { normalizedModel: { input, output, cacheRead, cacheWrite } } USD / 1M tokens
});

export function getSettings() {
    const { extensionSettings } = ctx();
    if (!extensionSettings[MODULE_NAME]) {
        extensionSettings[MODULE_NAME] = structuredClone(defaultSettings);
    }
    const settings = extensionSettings[MODULE_NAME];
    for (const [key, value] of Object.entries(defaultSettings)) {
        if (settings[key] === undefined) settings[key] = structuredClone(value);
    }
    return settings;
}

export function saveSettings() {
    ctx().saveSettingsDebounced();
}
