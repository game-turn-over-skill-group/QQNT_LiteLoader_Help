// ================================================================
// 贴纸面板配置模块
// 作用：集中维护贴纸面板的 DOM id/class、入口模式枚举、默认配置，
//       并只向外提供 normalizeLocalStickerPanelConfig() 归一化用户的
//       localStickers 配置（补默认值、钳制数值范围）。
// ================================================================

const PANEL_ID = 'qqnt-toolbox-local-sticker-panel';
const STYLE_ID = 'qqnt-toolbox-local-sticker-style';
const ENTRY_CLASS = 'qqnt-toolbox-local-sticker-entry';
const NATIVE_EMOJI_LABEL = '\u8868\u60c5';
const ENTRY_MODES = new Set(['contextmenu', 'replace', 'separate']);
const DIRECT_SEND_MODES = new Set(['alt', 'click']);
const LEFT_ENTRY_TARGET_SELECTORS = [
    '.chat-func-bar > .func-bar-native.func-bar-shortcuts:first-child',
    '.chat-func-bar > .chat-func-bar__left .func-bar-native',
    '.chat-func-bar > .chat-func-bar__left'
];
const RIGHT_ENTRY_TARGET_SELECTORS = [
    '.chat-func-bar > .func-bar-native.func-bar-shortcuts:last-child',
    '#func-bar-shortcuts-right',
    '.chat-func-bar > .chat-func-bar__right .func-bar-native',
    '.chat-func-bar > .chat-func-bar__right'
];
const DEFAULT_CONFIG = Object.freeze({
    enabled: false,
    path: '',
    entryMode: 'contextmenu',
    iconOnLeft: false,
    stickersPerRow: 6,
    panelWidth: 350,
    panelHeight: 420,
    sendAsImage: false,
    directSendMode: 'alt',
    recentEnabled: true,
    recentRows: 2,
    alwaysShowReloadOption: false,
    suggestionEnabled: true,
    viewerEnabled: false,
    msgBatchSelectEnabled: true,
    ensureOriginalOnCopy: true
});

function clampInteger(value, minimum, maximum, fallback) {
    const number = Math.trunc(Number(value));
    return Number.isFinite(number)
        ? Math.min(maximum, Math.max(minimum, number))
        : fallback;
}

export function normalizeLocalStickerPanelConfig(value) {
    const source = value && typeof value === 'object' ? value : {};
    return {
        enabled: source.enabled === true,
        path: String(source.path || '').trim(),
        entryMode: ENTRY_MODES.has(source.entryMode) ? source.entryMode : DEFAULT_CONFIG.entryMode,
        iconOnLeft: source.iconOnLeft === true,
        stickersPerRow: clampInteger(source.stickersPerRow, 3, 10, DEFAULT_CONFIG.stickersPerRow),
        panelWidth: clampInteger(source.panelWidth, 280, 520, DEFAULT_CONFIG.panelWidth),
        panelHeight: clampInteger(source.panelHeight, 260, 640, DEFAULT_CONFIG.panelHeight),
        sendAsImage: source.sendAsImage === true,
        directSendMode: DIRECT_SEND_MODES.has(source.directSendMode)
            ? source.directSendMode
            : DEFAULT_CONFIG.directSendMode,
        recentEnabled: source.recentEnabled !== false,
        recentRows: clampInteger(source.recentRows, 1, 6, DEFAULT_CONFIG.recentRows),
        alwaysShowReloadOption: source.alwaysShowReloadOption === true,
        suggestionEnabled: source.suggestionEnabled !== false,
        viewerEnabled: source.viewerEnabled === true,
        msgBatchSelectEnabled: source.msgBatchSelectEnabled !== false,
        ensureOriginalOnCopy: source.ensureOriginalOnCopy !== false,
        // 调试日志配置（透传，renderer 侧实时控制 dlog）
        debugLogEnabled: source.debugLogEnabled !== false,
        debugLogLevel: source.debugLogLevel === 'info' ? 'info' : 'error'
    };
}

export {
    PANEL_ID,
    STYLE_ID,
    ENTRY_CLASS,
    NATIVE_EMOJI_LABEL,
    ENTRY_MODES,
    DIRECT_SEND_MODES,
    LEFT_ENTRY_TARGET_SELECTORS,
    RIGHT_ENTRY_TARGET_SELECTORS,
    DEFAULT_CONFIG,
    clampInteger
};