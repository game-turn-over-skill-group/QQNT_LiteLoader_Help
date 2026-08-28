import {
    bindNativeChatToolbarAction,
    createNativeChatToolbarEntry,
    findNativeChatToolbar
} from './chat-toolbar-entry.js';
import { matchesControlLabelValue } from './control-label-match.js';

// ============ Blob URL 缓存系统 ============
// 缓存通过 IPC 读取文件后生成的 Blob URL，避免重复 IPC 调用
const _blobUrlCache = new Map(); // filePath -> { url, size, mime }
const _preloadQueue = []; // 待预加载的文件路径队列
let _preloadActive = false;
const PRELOAD_CONCURRENCY = 32;

// 自适应缓存容量：
// 真正决定能缓存多少张的是「内存预算 ÷ 每张实际字节数」，而不是拍脑袋的"每GB多少张"。
// 依据：navigator.deviceMemory（Chromium 近似物理内存，单位 GB）
//   内存预算 = 物理内存 GB × 600MB（阈值，超了才清理，缩略图小所以可以给得宽松些）
//   每张平均字节 = 最近写入的 N 张的平均 size（动态跟踪实际图大小）
//   缓存张数上限 = max( 内存预算 / 平均单张字节, 最低兜底 )
function resolveMemoryBudget() {
    try {
        let memGB = 4; // 兜底假设
        if (navigator && typeof navigator.deviceMemory === 'number' && navigator.deviceMemory > 0) {
            memGB = navigator.deviceMemory;
        }
        return Math.round(memGB * 600 * 1024 * 1024);
    } catch { return 2 * 1024 * 1024 * 1024; }
}
const BLOB_CACHE_BYTE_BUDGET = resolveMemoryBudget();

// 跟踪最近写入缓存的实际字节，用于估算"平均单张大小"来反推可缓存张数
let _cacheSizeSamples = []; // { size }
const SAMPLE_LIMIT = 64;

function recordCacheSizeSample(size) {
    if (!(size > 0)) return;
    _cacheSizeSamples.push(size);
    if (_cacheSizeSamples.length > SAMPLE_LIMIT) {
        _cacheSizeSamples.shift();
    }
}

function getAvgCacheEntrySize() {
    if (!_cacheSizeSamples.length) return 0;
    const sum = _cacheSizeSamples.reduce((a, b) => a + b, 0);
    return Math.max(1, Math.round(sum / _cacheSizeSamples.length));
}

// 由字节预算反推的"最多可缓存张数"（随平均单张大小动态变化，实现真正的自适应）
let BLOB_CACHE_MAX = 4000; // 初始值，随采样动态更新
function resolveBlobCacheMax() {
    const avg = getAvgCacheEntrySize();
    if (!avg) return 4000; // 尚未采样到实际大小前给一个充裕初始值
    const byBytes = Math.floor(BLOB_CACHE_BYTE_BUDGET / avg);
    // 下限 600 张、上限 50000 张，避免极端值
    return Math.max(600, Math.min(50000, byBytes));
}
// 每次采样后动态更新上限（让缓存容量真正跟随实际图大小自适应）
function refreshBlobCacheMax() {
    const next = resolveBlobCacheMax();
    if (next !== BLOB_CACHE_MAX) {
        BLOB_CACHE_MAX = next;
    }
}

// 达到缓存上限时自动清理最旧的一批（释放内存，相当于"峰值自动清理"）
function trimBlobCacheIfNeeded() {
    if (_blobUrlCache.size <= BLOB_CACHE_MAX) return;
    // 一次清理掉超出部分 + 额外 10%，批量释放避免频繁触发
    const over = _blobUrlCache.size - BLOB_CACHE_MAX;
    const removeCount = Math.max(1, Math.min(over + Math.round(BLOB_CACHE_MAX * 0.1), 600));
    for (let i = 0; i < removeCount && _blobUrlCache.size > 0; i++) {
        const oldestKey = _blobUrlCache.keys().next().value;
        const old = _blobUrlCache.get(oldestKey);
        if (old?.url) { try { URL.revokeObjectURL(old.url); } catch {} }
        _blobUrlCache.delete(oldestKey);
    }
}

// 字节预算保护：累计 blob 大小超预算时，清理最旧部分直到降到 80% 预算
function trimBlobCacheByBytes() {
    let total = 0;
    for (const val of _blobUrlCache.values()) {
        total += val?.size || 0;
    }
    if (total <= BLOB_CACHE_BYTE_BUDGET) return;
    const target = Math.round(BLOB_CACHE_BYTE_BUDGET * 0.8);
    while (_blobUrlCache.size > 0) {
        const oldestKey = _blobUrlCache.keys().next().value;
        const old = _blobUrlCache.get(oldestKey);
        total -= old?.size || 0;
        if (old?.url) { try { URL.revokeObjectURL(old.url); } catch {} }
        _blobUrlCache.delete(oldestKey);
        if (total <= target) break;
    }
}

async function _preloadNextBatch() {
    if (_preloadActive) return;
    _preloadActive = true;
    const batch = [];
    for (let i = 0; i < PRELOAD_CONCURRENCY && _preloadQueue.length; i++) {
        batch.push(_preloadQueue.shift());
    }
    if (!batch.length) {
        _preloadActive = false;
        return;
    }
    const bridge = getBridge();
    if (typeof bridge?.readLocalStickerBlob !== 'function') {
        _preloadActive = false;
        return;
    }
    const tasks = batch.map(async (filePath) => {
        if (_blobUrlCache.has(filePath)) return;
        const bridge = getBridge();
        try {
            // 优先级：内存已在上面判断 → 磁盘缩略图（小、快） → 原图（兜底保证能显示）
            // 先试缩略图：磁盘有 _thumbnails/xxx.thumb.jpg 就直接用它，绕开 local:/// 协议
            let raw = null;
            let wasThumbnail = false;
            if (typeof bridge?.readLocalStickerThumbnail === 'function') {
                try {
                    raw = await bridge.readLocalStickerThumbnail(filePath);
                    wasThumbnail = !!(raw?.ok && raw.size > 0);
                } catch { raw = null; }
            }
            if (!(raw?.ok && raw.size > 0) && typeof bridge?.readLocalStickerBlob === 'function') {
                raw = await bridge.readLocalStickerBlob(filePath);
            }
            if (raw?.ok && raw.size > 0) {
                const mime = raw.mime || 'image/jpeg';
                let blob = null;
                if (raw.base64) {
                    const binary = atob(raw.base64);
                    const bytes = new Uint8Array(binary.length);
                    for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
                    blob = new Blob([bytes], { type: mime });
                } else if (raw.data instanceof Uint8Array) {
                    blob = new Blob([raw.data], { type: mime });
                } else if (raw.data instanceof ArrayBuffer) {
                    blob = new Blob([raw.data], { type: mime });
                }
                if (blob && blob.size > 0) {
                    const url = URL.createObjectURL(blob);
                    _blobUrlCache.set(filePath, { url, size: blob.size, mime });
                    // 采样实际字节 + 动态刷新容量上限（自适应）
                    recordCacheSizeSample(blob.size);
                    refreshBlobCacheMax();
                    // 达到缓存峰值自动清理最旧的一批 + 字节预算保护
                    trimBlobCacheIfNeeded();
                    trimBlobCacheByBytes();
                    // 读取的是原图（磁盘无缩略图）→ 后台顺带生成磁盘缩略图，
                    // 让整组图（含未滚动到的）都有缩略图缓存，下次打开直接命中磁盘
                    if (!wasThumbnail && mime !== 'video/webm' && url) {
                        ensureThumbnailFromBlob(filePath, url);
                    }
                }
            }
        } catch { /* ignore */ }
    });
    await Promise.allSettled(tasks);
    _preloadActive = false;
    if (_preloadQueue.length) {
        // 缩短批次间隔，配合更高并发更快消化队列（缩略图 IPC 轻量，无压力）
        setTimeout(() => _preloadNextBatch(), 30);
    }
}

function requestBlobPreload(filePath, priority = 0) {
    if (!filePath || _blobUrlCache.has(filePath)) return;
    const index = _preloadQueue.indexOf(filePath);
    if (index >= 0) {
        // 已在队列：若本次要求高优先级（视口内的贴纸），则移到队首插队
        if (priority > 0 && index > 0) {
            _preloadQueue.splice(index, 1);
            _preloadQueue.unshift(filePath);
        }
        return;
    }
    if (priority > 0) {
        _preloadQueue.unshift(filePath); // 高优先级：视口可见区域优先加载
    } else {
        _preloadQueue.push(filePath);
    }
    if (!_preloadActive) {
        setTimeout(() => _preloadNextBatch(), 30);
    }
}

function getCachedBlobUrl(filePath) {
    return _blobUrlCache.get(filePath)?.url || null;
}

// ============ 原图预览缓存（hover 放大预览用） ============
// 与缩略图缓存（_blobUrlCache）分离：这里存的是原图 blob URL，用于鼠标悬停时显示原图（GIF 会动）
const _previewBlobCache = new Map(); // filePath -> blobUrl
const PREVIEW_BLOB_MAX = 200;

async function getOriginalPreviewUrl(filePath) {
    if (!filePath) return null;
    if (_previewBlobCache.has(filePath)) return _previewBlobCache.get(filePath);
    const bridge = getBridge();
    if (typeof bridge?.readLocalStickerBlob !== 'function') return null;
    try {
        const raw = await bridge.readLocalStickerBlob(filePath);
        if (!(raw?.ok && raw.size > 0)) return null;
        const mime = raw.mime || 'image/png';
        let blob = null;
        if (raw.base64) {
            const binary = atob(raw.base64);
            const bytes = new Uint8Array(binary.length);
            for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
            blob = new Blob([bytes], { type: mime });
        } else if (raw.data instanceof Uint8Array) {
            blob = new Blob([raw.data], { type: mime });
        } else if (raw.data instanceof ArrayBuffer) {
            blob = new Blob([raw.data], { type: mime });
        }
        if (blob && blob.size > 0) {
            const url = URL.createObjectURL(blob);
            _previewBlobCache.set(filePath, url);
            // LRU 限制数量，释放旧 URL 防内存泄漏
            if (_previewBlobCache.size > PREVIEW_BLOB_MAX) {
                const oldestKey = _previewBlobCache.keys().next().value;
                const old = _previewBlobCache.get(oldestKey);
                if (old) { try { URL.revokeObjectURL(old); } catch {} }
                _previewBlobCache.delete(oldestKey);
            }
            return url;
        }
    } catch { /* ignore */ }
    return null;
}

// ============ END 原图预览缓存 ============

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
    alwaysShowReloadOption: false
});

// 模块级桥接口兜底：
// 1) insertLocalStickerIntoComposer / tryInsertDomImageFallback 等模块级函数会直接调用 getBridge()
// 2) createLocalStickerController 内部也有同名 const（现在改为 bridgeGetter，优先 options.getBridge）
// 所以这里先用 preload 暴露的全局桥，保证任何调用位置都能拿到桥对象。
const getBridge = () => {
    if (typeof window !== 'undefined' && window.qqnt_toolbox) return window.qqnt_toolbox;
    if (typeof globalThis !== 'undefined' && globalThis.qqnt_toolbox) return globalThis.qqnt_toolbox;
    return null;
};

// ============ 调试日志工具（同时写 console 和文件） ============
// 简化版：始终可用，不依赖 bridge 可用性
let _debugLogBuffer = [];
let _debugLogTimer = 0;
let _debugLogSentCount = 0;
let _debugLogEnabled = true;
// 默认日志文件只写入 [error]；排查需要时把它改成 true，[info]（成功/动作）也一起落盘
let _debugFileLogInfo = false;
const _warnedKeys = new Set();
// 全局诊断对象 - 任何代码可通过 window.__qqntToolboxDiagnostic 读取
if (typeof window !== 'undefined') {
    window.__qqntToolboxDiagnostic = window.__qqntToolboxDiagnostic || {
        logs: [],
        lastError: null,
        insertCount: 0,
        insertLastTime: 0,
        bridgeAvailable: false,
        lastBridgeCheck: 0
    };
}

function dlog(level, ...args) {
    try {
        // "未找到右键菜单容器" 是已知良性提示 → 归入 info（不进文件），且只提示一次
        if (args.length > 0) {
            const key = String(args[0]);
            if (key.includes('未找到右键菜单容器')) {
                level = 'info';
                if (_warnedKeys.has('未找到右键菜单容器')) return;
                _warnedKeys.add('未找到右键菜单容器');
            }
        }
        const prefix = '[QQNT-Toolbox]';
        const msg = args.map(a => {
            if (typeof a === 'object' && a !== null) {
                try {
                    const str = JSON.stringify(a, null, 0);
                    // 截断 data URL / base64 等超长字符串
                    if (str.length > 500) return str.slice(0, 500) + '...(truncated)';
                    return str;
                } catch { return String(a); }
            }
            let s = String(a);
            if (s.length > 300) s = s.slice(0, 300) + '...(truncated)';
            return s;
        }).join(' ');
        // info/warn/error 进入内存缓冲（诊断面板可见）；文件落盘由 _debugFileLogInfo 控制
        if (level === 'info' || level === 'warn' || level === 'error') {
            _debugLogBuffer.push(`${new Date().toISOString()} [${level.toUpperCase()}] ${prefix} ${msg}`);
            if (_debugLogBuffer.length > 2000) _debugLogBuffer.splice(0, _debugLogBuffer.length - 2000);
            if (typeof window !== 'undefined' && window.__qqntToolboxDiagnostic) {
                window.__qqntToolboxDiagnostic.logs = _debugLogBuffer.slice(-500);
            }
            if (!_debugLogTimer) {
                _debugLogTimer = setTimeout(() => {
                    _debugLogTimer = 0;
                    // 只发送"自上次以来新增"的行，避免旧日志被反复重发（旧逻辑 slice(-50)
                    // 会把历史整包重发到文件，导致日志翻倍/重放）
                    if (_debugLogSentCount > _debugLogBuffer.length) _debugLogSentCount = 0;
                    const newLines = _debugLogBuffer.slice(_debugLogSentCount);
                    _debugLogSentCount = _debugLogBuffer.length;
                    if (!newLines.length) return;
                    // 默认只把 [ERROR] 写进文件；_debugFileLogInfo=true 时 info/error 全写
                    const sendLines = _debugFileLogInfo ? newLines : newLines.filter(l => l.includes('[ERROR]'));
                    if (!sendLines.length) return;
                    const bridge = getBridge();
                    if (typeof bridge?.appendDebugLog === 'function') {
                        try { bridge.appendDebugLog(sendLines); } catch { /* ignore */ }
                    }
                }, 500);
            }
        }
        console[level]?.(prefix, ...args);
    } catch { /* dlog 自身不能抛异常 */ }
}

function createElement(tag, className = '', text = '') {
    const element = document.createElement(tag);
    if (className) {
        element.className = className;
    }
    if (text) {
        element.textContent = text;
    }
    return element;
}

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
        viewerEnabled: source.viewerEnabled === true
    };
}

function isDirectSendGesture(config, event) {
    return config.directSendMode === 'click' ? !event.altKey : event.altKey;
}

export function localStickerFileUrl(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const encoded = encodeURIComponent(normalized);
    return 'local:///' + encoded;
}

function isVideoStickerPath(filePath) {
    return /\.webm$/i.test(String(filePath || ''));
}

const _thumbnailGenerateSet = new Set(); // 防止同一文件重复生成缩略图

function getThumbnailDiskPath(filePath) {
    if (!filePath) return '';
    const normalized = String(filePath).replace(/\\/g, '/');
    const lastSlash = normalized.lastIndexOf('/');
    const dir = lastSlash >= 0 ? normalized.slice(0, lastSlash) : '';
    const fileName = lastSlash >= 0 ? normalized.slice(lastSlash + 1) : normalized;
    const dotIdx = fileName.lastIndexOf('.');
    const baseName = dotIdx >= 0 ? fileName.slice(0, dotIdx) : fileName;
    const thumbDir = dir ? dir + '/_thumbnails' : '_thumbnails';
    return thumbDir + '/' + baseName + '.thumb.jpg';
}

function getThumbnailUrl(filePath) {
    const thumbPath = getThumbnailDiskPath(filePath);
    return localStickerFileUrl(thumbPath);
}

// 生成缩略图并保存到磁盘缓存。
// 采用「等比缩放、不裁切」方式：保持原图宽高比缩放至最长边 256px，白底填充，
// 避免之前"强行裁成正方形 + 白边描边"导致的图片变形/丑陋问题。
function generateAndSaveThumbnail(imgElement, originalPath) {
    if (!(imgElement instanceof HTMLImageElement) || !originalPath) return;
    if (_thumbnailGenerateSet.has(originalPath)) return;
    _thumbnailGenerateSet.add(originalPath);
    try {
        const naturalW = imgElement.naturalWidth || imgElement.width;
        const naturalH = imgElement.naturalHeight || imgElement.height;
        if (naturalW <= 0 || naturalH <= 0) { _thumbnailGenerateSet.delete(originalPath); return; }
        const MAX_SIZE = 256;
        const scale = Math.min(1, MAX_SIZE / Math.max(naturalW, naturalH));
        const w = Math.round(naturalW * scale);
        const h = Math.round(naturalH * scale);
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d');
        if (!ctx) { _thumbnailGenerateSet.delete(originalPath); return; }
        // 白底（JPG 无透明通道），等比绘制整个图片，不裁切
        ctx.fillStyle = '#ffffff';
        ctx.fillRect(0, 0, w, h);
        ctx.drawImage(imgElement, 0, 0, w, h);
        const dataUrl = canvas.toDataURL('image/jpeg', 0.75);
        const base64 = dataUrl.split(',')[1];
        const bridge = getBridge();
        if (typeof bridge?.saveLocalStickerThumbnail === 'function') {
            bridge.saveLocalStickerThumbnail(originalPath, base64).catch(() => {});
        }
        const blob = canvasToBlob(canvas);
        if (blob) {
            const url = URL.createObjectURL(blob);
            _blobUrlCache.set(originalPath, { url, size: blob.size, mime: 'image/jpeg' });
            recordCacheSizeSample(blob.size);
            refreshBlobCacheMax();
            trimBlobCacheIfNeeded();
            trimBlobCacheByBytes();
        }
    } catch { _thumbnailGenerateSet.delete(originalPath); }
    setTimeout(() => _thumbnailGenerateSet.delete(originalPath), 30000);
}

// 用已有的 blob URL（原图）在后台生成磁盘缩略图：
// 覆盖"整组预加载时顺带补缩略图"，让没滚动到的图也有磁盘缓存
function ensureThumbnailFromBlob(filePath, blobUrl) {
    try {
        if (!filePath || !blobUrl) return;
        if (_thumbnailGenerateSet.has(filePath)) return;
        const imgEl = new Image();
        imgEl.decoding = 'async';
        imgEl.onload = () => {
            try {
                generateAndSaveThumbnail(imgEl, filePath);
            } catch { /* ignore */ }
        };
        imgEl.onerror = () => { /* ignore */ };
        imgEl.src = blobUrl;
    } catch { /* ignore */ }
}

function canvasToBlob(canvas) {
    try {
        const dataUrl = canvas.toDataURL('image/jpeg', 0.75);
        const base64 = dataUrl.split(',')[1] || '';
        const binary = atob(base64);
        const bytes = new Uint8Array(binary.length);
        for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
        return new Blob([bytes], { type: 'image/jpeg' });
    } catch { return null; }
}

// 异步初始化贴纸预览 src（绕开不可靠的 local:/// 协议）：
// 请求预加载（IPC 优先读缩略图）→ 轮询等待内存缓存命中 → 命中用 blob URL；
// 超时仍未命中 → 降级用原图协议 URL 兜底（能显示最好，不能则交给 error 监听标记失败）
//
// 并发安全：每个 media 挂 _previewToken 令牌；每次重新初始化（如右击重载）令牌+1，
// 旧 initPreviewSrc 的轮询检测到令牌不匹配就立即退出，避免新旧轮询互相覆盖 src（修复"重载后空气图标"）。
function initPreviewSrc(media, filePath, originalUrl, thumbUrl) {
    const token = ((media._previewToken || 0) + 1);
    media._previewToken = token;
    const isCurrent = () => media._previewToken === token;
    let waited = 0;
    const tick = () => {
        setTimeout(() => {
            try {
                if (media.dataset.loadFailed === 'permanent') return;
                if (!document.contains(media)) return; // 已被移除
                if (!isCurrent()) return; // 已被新的 initPreviewSrc 取代，退出
                const cached = getCachedBlobUrl(filePath);
                if (cached) {
                    media.dataset.srcType = 'blob';
                    if (media.src !== cached) media.src = cached;
                    return;
                }
                waited += 120;
                if (waited > 5000) {
                    media.dataset.srcType = 'original';
                    if (media.src !== originalUrl) media.src = originalUrl;
                    return;
                }
                tick();
            } catch {
                try {
                    if (!isCurrent()) return;
                    media.dataset.srcType = 'original';
                    media.src = originalUrl;
                } catch { /* ignore */ }
            }
        }, 120);
    };
    try {
        requestBlobPreload(filePath);
        tick();
    } catch {
        try {
            if (!isCurrent()) return;
            media.dataset.srcType = 'original';
            media.src = originalUrl;
        } catch { /* ignore */ }
    }
}

function createStickerPreview(filePath) {
    const media = document.createElement(isVideoStickerPath(filePath) ? 'video' : 'img');
    media.dataset.stickerPath = filePath;
    media.draggable = false;
    media.dataset.retryCount = '0';
    media.dataset.loadFailed = '';
    media.dataset.srcType = 'loading';
    const thumbUrl = getThumbnailUrl(filePath);
    const originalUrl = localStickerFileUrl(filePath);
    // 加载策略（修复版）:
    // 1. 优先使用内存 Blob 缓存（瞬时命中）
    // 2. 若无 Blob 缓存，先尝试磁盘缩略图（小图、加载快）
    // 3. 缩略图失败则直接用 HTTP 原图（保证能显示）
    // 4. 所有方案都失败才标记错误
    const cachedBlob = getCachedBlobUrl(filePath);
    if (cachedBlob) {
        media.src = cachedBlob;
        media.dataset.srcType = 'blob';
    } else {
        // 不设置空 src（会被解析成 app://./ 触发加载失败），保持 loading 态等待异步填充
        media.dataset.srcType = 'loading';
        // 异步初始化：先走 IPC 读缩略图（最可靠），成功→blob；失败→原图协议兜底；都没有→标记失败
        initPreviewSrc(media, filePath, originalUrl, thumbUrl);
    }
    media.dataset.thumbUrl = thumbUrl;
    media.dataset.originalUrl = originalUrl;
    if (media instanceof HTMLVideoElement) {
        media.muted = true;
        media.defaultMuted = true;
        media.loop = true;
        media.autoplay = true;
        media.playsInline = true;
        media.preload = 'auto';
    } else {
        media.alt = '';
        media.decoding = 'async';
        media.loading = 'eager';
        media.referrerPolicy = 'no-referrer';
    }
    function markFailed(lastSrc) {
        const currentSrc = (media instanceof HTMLImageElement ? media.currentSrc || media.src : media.src) || lastSrc || originalUrl;
        media.dataset.loadFailed = 'true';
        media.dataset.failTitle = '';
        function applyParentIfReady() {
            if (media.parentElement instanceof HTMLElement) {
                try {
                    const parent = media.parentElement;
                    parent.setAttribute('data-error', 'true');
                    if (!parent.getAttribute('data-diagnostic')) {
                        parent.setAttribute('data-diagnostic', '图片加载失败，请右击重试');
                    }
                    if (parent.hasAttribute('title')) {
                        parent.removeAttribute('title');
                    }
                } catch { /* ignore */ }
                return true;
            }
            return false;
        }
        if (!applyParentIfReady()) {
            setTimeout(applyParentIfReady, 0);
            setTimeout(applyParentIfReady, 50);
            setTimeout(applyParentIfReady, 200);
        }
    }
    media.addEventListener('load', () => {
        // 加载成功，清除错误状态
        if (media.parentElement instanceof HTMLElement) {
            media.parentElement.removeAttribute('data-error');
            media.parentElement.removeAttribute('data-diagnostic');
            const normalHint = media.parentElement.dataset.normalHint;
            if (normalHint && !media.parentElement.hasAttribute('title')) {
                media.parentElement.setAttribute('title', normalHint);
            }
        }
        media.removeAttribute('data-load-failed');
        // 任何非缩略图来源加载成功（blob/原图），都自动补生成缩略图到磁盘缓存
        // （缩略图自身加载成功 = 磁盘已有缓存，无需重复生成）
        if (media.dataset.srcType !== 'thumbnail' && !(media instanceof HTMLVideoElement)) {
            generateAndSaveThumbnail(media, filePath);
        }
    });
    media.addEventListener('error', async () => {
        if (media.dataset.loadFailed === 'permanent') return;
        const srcType = media.dataset.srcType;
        const retryCount = parseInt(media.dataset.retryCount || '0', 10);
        // 防止无限循环
        if (retryCount > 5) {
            media.dataset.loadFailed = 'permanent';
            markFailed(media.src);
            return;
        }
        media.dataset.retryCount = String(retryCount + 1);
        // 降级链：thumbnail → blob → original → fail
        if (srcType === 'thumbnail') {
            // 缩略图失败 → 等待 Blob 预加载完成
            requestBlobPreload(filePath);
            const cached = getCachedBlobUrl(filePath);
            if (cached && cached !== media.src) {
                media.dataset.srcType = 'blob';
                media.src = cached;
                return;
            }
            let waited = 0;
            while (waited < 2000) {
                await new Promise(r => setTimeout(r, 100));
                waited += 100;
                const nowCached = getCachedBlobUrl(filePath);
                if (nowCached && nowCached !== media.src) {
                    media.dataset.srcType = 'blob';
                    media.src = nowCached;
                    return;
                }
            }
            // Blob 也没有，降级到 HTTP 原图
            media.dataset.srcType = 'original';
            if (media.src !== originalUrl) {
                media.src = originalUrl;
            }
            return;
        }
        if (srcType === 'blob') {
            // Blob URL 也失败（罕见），降级到 HTTP 原图
            media.dataset.srcType = 'original';
            if (media.src !== originalUrl) {
                media.src = originalUrl;
            }
            return;
        }
        if (srcType === 'original') {
            // 原图也失败了
            markFailed(media.src);
            return;
        }
        // loading 状态直接用原图
        media.dataset.srcType = 'original';
        media.src = originalUrl;
    });
    return media;
}

function getControlLabelValues(element) {
    return [
        element?.getAttribute?.('aria-label'),
        element?.getAttribute?.('data-title'),
        element?.getAttribute?.('title'),
        element?.getAttribute?.('data-text')
    ].filter(Boolean);
}

function getDirectToolbarChild(toolbar, element) {
    let current = element;
    while (current && current.parentElement !== toolbar) {
        current = current.parentElement;
    }
    return current?.parentElement === toolbar ? current : null;
}

export function findNativeEmojiToolbarEntry(toolbar = findNativeChatToolbar()) {
    if (!toolbar) {
        return null;
    }
    const labeled = Array.from(toolbar.querySelectorAll(
        '[aria-label], [data-title], [title], [data-text]'
    ));
    for (const element of labeled) {
        if (element.closest?.(`.${ENTRY_CLASS}`)) {
            continue;
        }
        if (getControlLabelValues(element).some(value =>
            matchesControlLabelValue(value, NATIVE_EMOJI_LABEL))) {
            return getDirectToolbarChild(toolbar, element);
        }
    }
    for (const child of Array.from(toolbar.children)) {
        if (child.classList.contains(ENTRY_CLASS)) {
            continue;
        }
        const iconValues = Array.from(child.querySelectorAll('[data-icon], [icon]')).flatMap(element => [
            element.getAttribute('data-icon'),
            element.getAttribute('icon')
        ]).filter(Boolean);
        if (iconValues.some(value => /^(?:expression|expression_add|emoji)$/i.test(value))) {
            return child;
        }
        const tooltipText = Array.from(child.querySelectorAll(
            '.q-tooltips__content, .q-tooltips-v2, [class*="tooltip"]'
        )).map(element => element.textContent?.trim()).find(value =>
            matchesControlLabelValue(value, NATIVE_EMOJI_LABEL)
        );
        if (tooltipText) {
            return child;
        }
    }
    return null;
}

function applyLocalStickerEntryGlyph(svg) {
    const namespace = 'http://www.w3.org/2000/svg';
    svg.replaceChildren();
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    const outline = document.createElementNS(namespace, 'path');
    outline.setAttribute('d', 'M5 3.75h8.8L19.5 9.5V19A1.5 1.5 0 0 1 18 20.5H5A1.5 1.5 0 0 1 3.5 19V5.25A1.5 1.5 0 0 1 5 3.75Z');
    outline.setAttribute('stroke', 'currentColor');
    outline.setAttribute('stroke-width', '1.6');
    outline.setAttribute('stroke-linejoin', 'round');
    const fold = document.createElementNS(namespace, 'path');
    fold.setAttribute('d', 'M13.5 4v4.2c0 .72.58 1.3 1.3 1.3H19');
    fold.setAttribute('stroke', 'currentColor');
    fold.setAttribute('stroke-width', '1.6');
    fold.setAttribute('stroke-linejoin', 'round');
    const face = document.createElementNS(namespace, 'path');
    face.setAttribute('d', 'M7.25 14.1c1.05 1.45 2.37 2.15 3.95 2.15s2.9-.7 3.95-2.15M8.25 10.9h.01M14.15 10.9h.01');
    face.setAttribute('stroke', 'currentColor');
    face.setAttribute('stroke-width', '1.6');
    face.setAttribute('stroke-linecap', 'round');
    svg.append(outline, fold, face);
}

function createSvgIcon(pathData, viewBox = '0 0 24 24') {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', viewBox);
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    for (const data of pathData) {
        const pathElement = document.createElementNS(namespace, 'path');
        pathElement.setAttribute('d', data);
        pathElement.setAttribute('stroke', 'currentColor');
        pathElement.setAttribute('stroke-width', '1.7');
        pathElement.setAttribute('stroke-linecap', 'round');
        pathElement.setAttribute('stroke-linejoin', 'round');
        svg.append(pathElement);
    }
    return svg;
}

function createIconButton(className, label, iconPaths) {
    const button = createElement('button', className);
    button.type = 'button';
    button.setAttribute('aria-label', label);
    button.title = label;
    button.append(createSvgIcon(iconPaths));
    return button;
}

export function findProseMirrorEditor() {
    const editorElement = document.querySelector('.qq-msg-editor');
    for (const instance of new Set(editorElement?.__VUE__ || [])) {
        try {
            const getter = instance?.proxy?.getEditor;
            const value = typeof getter === 'function' ? getter.call(instance.proxy) : getter;
            const editor = value?.editor || value?.value?.editor || value;
            if (editor?.view && editor?.schemaInstance) {
                return editor;
            }
        } catch {
        }
    }
    return null;
}

function findMessageComposer() {
    const PANEL_ID_LOCAL = PANEL_ID;
    const knownCandidates = document.querySelectorAll([
        '.qq-msg-editor',
        '.ck.ck-content.ck-editor__editable',
        '[contenteditable="true"]',
        '.ck-editor__editable',
        '[role="textbox"]',
        '[role="combobox"]',
        '.composer',
        '.chat-input',
        '.input-area',
        '.prosemirror'
    ].join(','));
    const seen = new Set();
    const scored = [];
    for (const element of knownCandidates) {
        if (!(element instanceof HTMLElement)) continue;
        if (seen.has(element)) continue;
        seen.add(element);
        const rects = element.getClientRects();
        if (!rects || rects.length === 0) continue;
        const id = String(element.id || '');
        if (id === PANEL_ID_LOCAL || element.closest(`#${PANEL_ID_LOCAL}`)) continue;
        const rect = element.getBoundingClientRect();
        if (rect.width < 80 || rect.height < 30) continue;
        let score = 0;
        const klass = String(element.className || '');
        const role = String(element.getAttribute?.('role') || '');
        if (/qq-msg-editor/i.test(klass)) score += 50;
        if (/ck-editor__editable|ck-content/i.test(klass)) score += 40;
        if (/(?:composer|chat-input|input-area|prosemirror|editor)/i.test(klass)) score += 30;
        if (/textbox|combobox/i.test(role)) score += 20;
        if (element.isContentEditable) score += 15;
        // Bigger area more likely to be the chat composer.
        score += Math.min(10, Math.round((rect.width * rect.height) / 20000));
        scored.push({ element, score, area: rect.width * rect.height });
    }
    if (scored.length) {
        scored.sort((a, b) => b.score - a.score || b.area - a.area);
        return scored[0].element;
    }
    // Last fallback: search for largest visible contentEditable in the document
    const allEditable = document.body?.querySelectorAll?.('[contenteditable="true"]') || [];
    let largest = null;
    let largestArea = 0;
    for (const element of allEditable) {
        if (!(element instanceof HTMLElement)) continue;
        const id = String(element.id || '');
        if (id === PANEL_ID_LOCAL || element.closest(`#${PANEL_ID_LOCAL}`)) continue;
        const rect = element.getBoundingClientRect();
        const area = rect.width * rect.height;
        if (rect.width < 80 || rect.height < 30) continue;
        if (area > largestArea) {
            largestArea = area;
            largest = element;
        }
    }
    return largest;
}

function resolveAbsoluteStickerPath(filePath) {
    if (!filePath) return '';
    let resolved = String(filePath || '').replace(/\\/g, '/');
    const encoded = resolved.split('/').map(part =>
        encodeURIComponent(part)
    ).join('/');
    return 'local:///' + encoded;
}

async function pasteFileToComposer(file, diskPath) {
    const composer = findMessageComposer();
    if (!composer || typeof ClipboardItem !== 'function' || typeof navigator?.clipboard?.write !== 'function') {
        return false;
    }
    try {
        // Preserve user's current clipboard content (best-effort): read text, restore later
        let previousText = '';
        try { previousText = await navigator.clipboard.readText(); } catch { /* ignore */ }
        const itemPayload = { [file.type || 'image/png']: file };
        const clipboardItem = new ClipboardItem(itemPayload);
        await navigator.clipboard.write([clipboardItem]);
        composer.focus();
        // Dispatch paste event in the composer
        const beforeFocus = document.activeElement;
        try { composer.focus(); } catch { /* ignore */ }
        const ok = document.execCommand?.('paste');
        if (!ok) {
            const pasteEvent = new ClipboardEvent('paste', {
                bubbles: true,
                cancelable: true,
                clipboardData: new DataTransfer()
            });
            try {
                pasteEvent.clipboardData.items.add(file);
            } catch { /* ignore */ }
            composer.dispatchEvent(pasteEvent);
        }
        // Restore previous clipboard text (best effort)
        if (previousText) {
            setTimeout(() => {
                navigator.clipboard.writeText(previousText).catch(() => {});
            }, 400);
        }
        console.debug('[QQNT-Toolbox] pasteFileToComposer done (execCommand=', ok, ')', { fileName: file.name });
        return true;
    } catch (error) {
        console.warn('[QQNT-Toolbox] pasteFileToComposer 失败:', error?.message || error, { diskPath });
        return false;
    }
}

async function dropFileOnComposer(file, diskPath) {
    const composer = findMessageComposer();
    if (!composer) {
        console.warn('[QQNT-Toolbox] dropFileOnComposer: 找不到 composer 元素 (findMessageComposer 返回 null)');
        return { ok: false, reason: 'no-composer' };
    }
    if (typeof DataTransfer !== 'function' || typeof DragEvent !== 'function') {
        console.warn('[QQNT-Toolbox] dropFileOnComposer: 浏览器不支持 DataTransfer/DragEvent');
        return { ok: false, reason: 'no-datatransfer-support' };
    }
    try {
        const transfer = new DataTransfer();
        transfer.items.add(file);
        composer.focus();
        const rect = composer.getBoundingClientRect();
        const x = Math.max(rect.left + 8, rect.left + rect.width / 2);
        const y = Math.max(rect.top + 8, rect.top + rect.height / 2);
        const common = {
            bubbles: true,
            cancelable: true,
            composed: true,
            clientX: x,
            clientY: y,
            screenX: x,
            screenY: y,
            buttons: 0,
            dataTransfer: transfer
        };
        composer.dispatchEvent(new DragEvent('dragenter', common));
        composer.dispatchEvent(new DragEvent('dragover', { ...common, dataTransfer: transfer }));
        const dropEvent = new DragEvent('drop', { ...common, dataTransfer: transfer });
        composer.dispatchEvent(dropEvent);
        // Drop 事件被忽略的常见原因是 event.isTrusted=false（QQ 校验可信事件）。
        // 用 Clipboard Paste 作为二次注入（更可能成功），但只在 composer DOM 没出现新子节点时再执行
        const childrenBefore = Array.from(composer.querySelectorAll('msg-img, img, [data-element-type]')).length;
        await new Promise(resolve => setTimeout(resolve, 50));
        const childrenAfter = Array.from(composer.querySelectorAll('msg-img, img, [data-element-type]')).length;
        const dropWorked = childrenAfter > childrenBefore;
        if (!dropWorked) {
            const pasteOk = await pasteFileToComposer(file, diskPath);
            console.debug('[QQNT-Toolbox] drop 未产生新节点 → fallback pasteFileToComposer:', pasteOk);
            if (!pasteOk) {
                return { ok: false, reason: 'drop+paste 都未成功', composer: composer.className || composer.tagName };
            }
        }
        console.debug('[QQNT-Toolbox] dropFileOnComposer success:',
            composer.className || composer.tagName, { fileName: file.name, size: file.size, dropWorked, pasteFallback: !dropWorked });
        return { ok: true, dropWorked };
    } catch (error) {
        console.warn('[QQNT-Toolbox] dropFileOnComposer 异常:', error?.message || error);
        return { ok: false, reason: error?.message || 'drop-exception' };
    }
}

function tryInsertViaEditorSchemas(filePath, picSubType, stickerUrl, fileUrl) {
    // schema 里的 src/thumbUrl 使用 file:/// URL 或 Blob URL（stickerUrl 参数已经在 insertLocalStickerIntoComposer 里处理好了：内存 blob→file:///→fallback）
    const absoluteDiskPath = String(filePath || '').replace(/\\/g, '/');
    // 提供 QQ 可解析的本地文件引用：fileUrl 用真实磁盘路径的 file:/// URL（data: URL 无法映射回文件）。
    // 这样原生查看器/复制能识别贴纸对应的磁盘文件；src/thumbUrl 仍用 data URL 保证显示不回归。
    let resolvableFileUrl = '';
    try {
        if (absoluteDiskPath) {
            const encodedPath = absoluteDiskPath.split('/').map(part => encodeURIComponent(part)).join('/');
            resolvableFileUrl = 'file:///' + encodedPath;
        }
    } catch { /* ignore */ }
    const fileUrlRef = resolvableFileUrl || (fileUrl && !/^data:/i.test(String(fileUrl)) ? fileUrl : '');
    const payload = {
        type: 'pic',
        src: fileUrl || stickerUrl,
        thumbUrl: fileUrl || stickerUrl,
        picSubType,
        summary: '',
        path: String(filePath || ''),
        localPath: String(filePath || ''),
        md5: '',
        fileUrl: fileUrlRef,
        url: fileUrl || stickerUrl
    };
    const ckeditor = document.querySelector(
        '.ck.ck-content.ck-editor__editable'
    )?.ckeditorInstance;
    if (ckeditor?.model) {
        try {
            let inserted = false;
            ckeditor.model.change(writer => {
                try {
                    const selection = ckeditor.model.document.selection;
                    // 全选/多选（非折叠且非单个元素选中）时：先删除选中内容再插入，实现"清空后添加"。
                    // 单个图片被点击选中（getSelectedElement() 有值）不删除，避免"点一下旧图再添加新图"误删旧图。
                    if (!selection.isCollapsed && !selection.getSelectedElement()) {
                        writer.removeSelection();
                    }
                    const position = selection.getFirstPosition();
                    const image = writer.createElement('msg-img', {
                        data: JSON.stringify(payload)
                    });
                    writer.insert(image, position);
                    writer.setSelection(writer.createPositionAt(image, 'after'));
                    inserted = true;
                } catch (inner) {
                    inserted = false;
                    console.warn('[QQNT-Toolbox] CKEditor writer 插入失败:', inner?.message || inner);
                }
            });
            if (inserted) return true;
        } catch (error) {
            console.warn('[QQNT-Toolbox] CKEditor model.change 异常:', error?.message || error);
        }
    }
    const editor = findProseMirrorEditor();
    if (editor?.view && editor?.schemaInstance) {
        try {
            const { view, schemaInstance: schema } = editor;
            const image = schema.nodeFromJSON({
                type: 'msgPic',
                attrs: { item: payload }
            });
            const state = view.state;
            // 全选/多选（非折叠且非单个元素选中）时：先删除选中内容再插入，实现"清空后添加"。
            // 单个图片被点击选中（selection.node 有值）不删除，避免误删旧图。
            const transaction = state.tr;
            if (!state.selection.empty && !state.selection.node) {
                transaction.deleteSelection();
            }
            transaction.insert(transaction.selection.head, image);
            view.dispatch(transaction);
            view.focus();
            return true;
        } catch (error) {
            console.warn('[QQNT-Toolbox] ProseMirror 插入失败:', error?.message || error);
        }
    }
    return false;
}

function tryInsertDomImageFallback(fileUrl, stickerUrl, filePath) {
    const composer = findMessageComposer();
    if (!composer) return false;
    try {
        const img = document.createElement('img');
        const primary = fileUrl || stickerUrl || '';
        const fallback = stickerUrl && stickerUrl !== fileUrl ? stickerUrl : '';
        img.src = primary;
        img.alt = '';
        img.setAttribute('data-sticker-injected', '1');
        img.setAttribute('data-local-path', filePath || '');
        img.setAttribute('data-file-url', fileUrl || '');
        img.setAttribute('data-sticker-url', stickerUrl || '');
        img.style.maxWidth = '200px';
        img.style.maxHeight = '200px';
        if (fallback) {
            img.addEventListener('error', function onImgError() {
                img.removeEventListener('error', onImgError);
                try { if (img.src !== fallback) img.src = fallback; } catch { /* ignore */ }
            });
        }
        let inserted = false;
        if (typeof window.getSelection === 'function') {
            const sel = window.getSelection();
            if (sel && sel.rangeCount > 0) {
                try {
                    const range = sel.getRangeAt(0);
                    if (composer.contains(range.commonAncestorContainer)) {
                        range.deleteContents();
                        range.insertNode(img);
                        range.setStartAfter(img);
                        range.setEndAfter(img);
                        sel.removeAllRanges();
                        sel.addRange(range);
                        inserted = true;
                    }
                } catch { /* ignore */ }
            }
        }
        if (!inserted) {
            composer.appendChild(img);
        }
        try {
            const events = ['input', 'change', 'textInput'];
            events.forEach(evtName => {
                try {
                    const e = new Event(evtName, { bubbles: true, cancelable: true });
                    composer.dispatchEvent(e);
                } catch { /* ignore */ }
            });
            setTimeout(() => {
                try {
                    composer.dispatchEvent(new Event('input', { bubbles: true }));
                } catch { /* ignore */ }
            }, 120);
        } catch { /* ignore */ }
        return true;
    } catch (error) {
        console.warn('[QQNT-Toolbox] tryInsertDomImageFallback 失败:', error?.message || error);
        return false;
    }
}

let _insertingLock = false;
// 最近成功插入的贴纸路径队列（复制拦截兜底：DOM 解析不到时回退用它）。
// 记录最近 12 张、30 秒内，可覆盖"连续插入多张 → 全选 → Ctrl+C"的场景。
const _RECENT_INSERTED_MAX = 12;
const _RECENT_INSERTED_TTL = 30000;
const _lastInsertedStickerPaths = []; // [{path, at}]

function rememberInsertedSticker(filePath) {
    const path = String(filePath || '').trim();
    if (!path) return;
    _lastInsertedStickerPaths.push({ path, at: Date.now() });
    if (_lastInsertedStickerPaths.length > _RECENT_INSERTED_MAX) {
        _lastInsertedStickerPaths.shift();
    }
}

function recentInsertedStickerPaths() {
    const now = Date.now();
    return _lastInsertedStickerPaths
        .filter(entry => now - entry.at < _RECENT_INSERTED_TTL)
        .map(entry => entry.path);
}

// ===== 贴纸路径 → DOM 打标 =====
// QQ 编辑器把贴纸渲染成 <img class="editor-el__pic" data-url="data:...">，数据里不含磁盘路径，
// 无法从 DOM 反查。因此在插入成功后把路径写到该 img 的 data-sticker-path 属性上，
// 复制拦截直接读标记即可，彻底摆脱"最近插入"兜底的时效性。
const _pendingStickerDomPaths = []; // 待绑定路径队列（顺序 = 插入顺序）

function flushStickerDomMarks() {
    if (!_pendingStickerDomPaths.length) return;
    const composer = findMessageComposer();
    if (!composer) return;
    const imgs = Array.from(composer.querySelectorAll('img.editor-el__pic, img[data-sticker-path]'));
    // 只对"能精确反查到贴纸路径"的 img 打标：优先用 data-url/src 反查 _stickerPathByDataUrl。
    // 绝不能按"未标记 img 的顺序"盲目绑定——否则输入框里已有拖入的消息图（同为
    // editor-el__pic 且无 data-sticker-path）时，会把贴纸路径错误绑到拖入消息图上，
    // 导致混合场景拖入表情被当成贴纸（丢失/错位）。
    for (const img of imgs) {
        if (String(img.getAttribute('data-sticker-path') || '').trim()) continue;
        // 只标记"纯 data URL 贴纸"：data-url 与 src 必须都是 data: URL。
        // 拖入的消息图即使瞬间 data-url 是 data:，src 也必然是 appimg:///本地路径 →
        // 绝不能打标（否则会把贴纸路径错误绑到消息图上，导致混合场景拖拽/复制错位）。
        const dataUrl = String(img.getAttribute('data-url') || '').trim();
        const src = String(img.getAttribute('src') || '').trim();
        if (!dataUrl.startsWith('data:')) continue;
        if (!src.startsWith('data:')) continue;
        const mapped = _stickerPathByDataUrl.get(dataUrl);
        if (!mapped) continue;
        const p = String(mapped).trim();
        if (!p) continue;
        img.setAttribute('data-sticker-path', p);
        const idx = _pendingStickerDomPaths.indexOf(p);
        if (idx >= 0) _pendingStickerDomPaths.splice(idx, 1);
    }
    // 兜底：仍有待绑定路径且确实有未标记且可反查的 img（data: URL 贴纸）时继续尝试（由下一次 flush 处理）
}

function markStickerDomAsync(filePath) {
    const p = String(filePath || '').trim();
    if (!p) return;
    _pendingStickerDomPaths.push(p);
    // 多次延时 flush 覆盖 QQ 的异步渲染
    [120, 500, 1500].forEach(delay => {
        setTimeout(() => {
            try { flushStickerDomMarks(); } catch { /* ignore */ }
        }, delay);
    });
}

// ===== 复制用的 data URL 缓存 =====
// 插入成功后把该贴纸的 data URL 缓存到 Map（路径 → {dataUrl, fileName}），
// Ctrl+C 时同步构造 File/ClipboardItem 写入剪贴板 —— 不经过 IPC，没有
// transient activation 失效问题（与浏览器多选复制图片行为一致）。
const _stickerDataUrlCache = new Map(); // path -> {dataUrl, fileName}
// dataUrl -> path 反向索引（拖拽/复制时精确反查被拖的那张贴纸）
const _stickerPathByDataUrl = new Map();
const _COPY_CACHE_MAX = 64;

function cacheStickerDataUrl(filePath, dataUrl) {
    const p = String(filePath || '').trim();
    if (!p || typeof dataUrl !== 'string' || !dataUrl.startsWith('data:')) return;
    const fileName = String(p).split(/[\\/]/).pop() || 'sticker.png';
    _stickerDataUrlCache.set(p, { dataUrl, fileName });
    _stickerPathByDataUrl.set(dataUrl, p);
    if (_stickerDataUrlCache.size > _COPY_CACHE_MAX) {
        const oldest = _stickerDataUrlCache.keys().next().value;
        if (oldest !== undefined) {
            const removed = _stickerDataUrlCache.get(oldest);
            _stickerDataUrlCache.delete(oldest);
            if (removed) _stickerPathByDataUrl.delete(removed.dataUrl);
        }
    }
}

// 从 img 元素反查贴纸磁盘路径：data-sticker-path 属性 → data-url/src 反向索引
function resolveStickerPathFromImg(imgElement) {
    if (!(imgElement instanceof Element)) return '';
    // ① img 自身的真实磁盘路径最可靠（拖入的消息图：data-url = 本地路径 / src = appimg:// 或本地路径）。
    //    必须优先于 data-sticker-path —— 否则消息图被误打标时会把贴纸路径错当成消息图真实路径。
    const dataUrl = String(imgElement.getAttribute('data-url') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(dataUrl)) return dataUrl;
    const src = String(imgElement.getAttribute('src') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(src)) return src;
    // appimg://<urlencoded 本地路径>：拖入的消息图 src 格式
    if (/^appimg:\/\//i.test(src)) {
        try {
            const prefixIdx = src.indexOf('appimg://');
            const raw = prefixIdx >= 0 ? src.slice(prefixIdx + 'appimg://'.length) : src;
            const decoded = decodeURIComponent(raw);
            const candidate = decoded.replace(/\//g, '\\');
            if (/^[a-zA-Z]:\\/.test(candidate)) return candidate;
        } catch { /* ignore */ }
    }
    // ② 我们注入的标记（data: URL 贴纸需要；拖入消息图在 ① 已命中，不会走到这里）
    const direct = String(imgElement.getAttribute('data-sticker-path') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(direct)) return direct;
    const localPath = String(imgElement.getAttribute('data-local-path') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(localPath)) return localPath;
    // ③ data: URL 反向索引（贴纸标记丢失时的兜底）
    for (const attr of ['data-url', 'src']) {
        const url = String(imgElement.getAttribute(attr) || '').trim();
        if (url.startsWith('data:')) {
            const mapped = _stickerPathByDataUrl.get(url);
            if (mapped) return mapped;
        }
    }
    return '';
}

export async function insertLocalStickerIntoComposer(filePath, picSubType) {
    if (_insertingLock) {
        dlog('warn', 'insertLocalStickerIntoComposer: 防重入锁触发，跳过');
        return { ok: false, reason: 'already-inserting' };
    }
    _insertingLock = true;
    try {
    if (!filePath) {
        console.warn('[QQNT-Toolbox] insertLocalStickerIntoComposer: filePath 空');
        return { ok: false, reason: 'empty-path' };
    }
    dlog('log', 'insertLocalStickerIntoComposer start:', { filePath, picSubType });
    const localUrl = localStickerFileUrl(filePath);
    let bridgeObj = null;
    try {
        bridgeObj = (typeof window !== 'undefined' && window.qqnt_toolbox)
            ? window.qqnt_toolbox
            : ((typeof globalThis !== 'undefined' && globalThis.qqnt_toolbox) ? globalThis.qqnt_toolbox : null);
    } catch { bridgeObj = null; }

    // 步骤1: 优先用 IPC 读取文件，生成 data URL（最可靠的插入方式）
    let lastReason = '';
    let fetchError = null;
    let file = null;
    let useFilePipelines = false;
    let dataImgUrl = '';
    const readRaw = bridgeObj?.readLocalStickerBlob;
    if (typeof readRaw === 'function') {
        try {
            const raw = await readRaw(filePath);
            if (raw?.ok === true && raw.size > 0) {
                const fName = raw.fileName || String(filePath || '').split(/[\\/]/).pop() || 'sticker.png';
                const mime = raw.mime || guessImageMime(fName);
                let blob = null;
                if (raw.base64) {
                    dataImgUrl = `data:${mime};base64,${raw.base64}`;
                    const binaryString = atob(raw.base64);
                    const bytes = new Uint8Array(binaryString.length);
                    for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
                    blob = new Blob([bytes], { type: mime });
                    console.log('[QQNT-Toolbox] base64解码成功:', { name: fName, size: blob.size });
                } else if (raw.data instanceof Uint8Array) {
                    blob = new Blob([raw.data], { type: mime });
                    const binary = Array.from(raw.data, b => String.fromCharCode(b)).join('');
                    dataImgUrl = `data:${mime};base64,${btoa(binary)}`;
                    console.log('[QQNT-Toolbox] Uint8Array解码成功:', { name: fName, size: blob.size });
                } else if (raw.data instanceof ArrayBuffer) {
                    blob = new Blob([raw.data], { type: mime });
                    const u8 = new Uint8Array(raw.data);
                    const binary = Array.from(u8, b => String.fromCharCode(b)).join('');
                    dataImgUrl = `data:${mime};base64,${btoa(binary)}`;
                    console.log('[QQNT-Toolbox] ArrayBuffer解码成功:', { name: fName, size: blob.size });
                }
                if (blob && blob.size > 0) {
                    file = new File([blob], fName, { type: mime, lastModified: Date.now() });
                    useFilePipelines = true;
                    fetchError = null;
                    dlog('log', '文件解码成功', { name: file.name, size: file.size, type: file.type });
                } else {
                    lastReason = `blob 构造失败，raw.size=${raw.size}`;
                }
            } else if (raw?.ok === false) {
                lastReason = `读取本地文件失败：${raw.reason || ''}${raw.detail ? ' (' + raw.detail + ')' : ''}`;
                fetchError = new Error(lastReason);
            }
        } catch (error) {
            fetchError = error;
            lastReason = `readLocalStickerBlob 异常: ${error?.message || error}`;
            console.warn('[QQNT-Toolbox] insertLocalStickerIntoComposer read blob:', lastReason, { filePath });
        }
    } else {
        lastReason = 'readLocalStickerBlob bridge 不可用';
        dlog('error', 'readLocalStickerBlob bridge 不可用');
    }

    // 如果 IPC 读取失败，降级用 local:/// URL
    if (!dataImgUrl) {
        dataImgUrl = localUrl;
        dlog('warn', 'IPC 不可用，降级使用 local:/// URL');
    } else {
        dlog('log', 'IPC 读取成功，生成 data URL');
    }

    // 方案 1（最可靠）：CKEditor / ProseMirror schema 节点写入
    // QQ 用的是自定义 CKEditor，execCommand 不工作，直接操作内部模型才是正解
    const schemaOk = tryInsertViaEditorSchemas(filePath, picSubType, dataImgUrl, dataImgUrl);
    if (schemaOk) {
        dlog('log', '✅ 插入成功 (schema)');
        console.log('[QQNT-Toolbox] ✅ 插入成功 (schema)');
        rememberInsertedSticker(filePath);
        markStickerDomAsync(filePath);
        cacheStickerDataUrl(filePath, dataImgUrl);
        try { if (typeof setNotice === 'function') setNotice('已插入', false); } catch {}
        return { ok: true, method: 'schema' };
    }
    console.debug('[QQNT-Toolbox] schema 注入失败');

    // 方案 2：Drop + Clipboard Paste（需要 File.size > 0）
    if (useFilePipelines && file && file.size > 0) {
        console.log('[QQNT-Toolbox] 尝试 Drop/Paste，File size:', file.size);
        const dropResult = await dropFileOnComposer(file, filePath);
        if (dropResult.ok) {
            const methodName = dropResult.dropWorked ? 'drop' : 'paste';
            console.log('[QQNT-Toolbox] ✅ 插入成功:', methodName);
            rememberInsertedSticker(filePath);
            markStickerDomAsync(filePath);
            cacheStickerDataUrl(filePath, dataImgUrl);
            try { if (typeof setNotice === 'function') setNotice(`已插入（${methodName}）`, false); } catch {}
            return { ok: true, method: methodName };
        }
        console.debug('[QQNT-Toolbox] Drop/Paste 失败:', dropResult.reason);
        lastReason = lastReason || dropResult.reason || 'drop-file-failed';
    } else {
        console.debug('[QQNT-Toolbox] 跳过 Drop/Paste (file.size=', file?.size, ')');
    }

    // 方案 3：DOM 直接注入 <img>
    const domOk = tryInsertDomImageFallback(dataImgUrl, dataImgUrl, filePath);
    if (domOk) {
        console.log('[QQNT-Toolbox] ✅ 插入成功 (DOM)');
        rememberInsertedSticker(filePath);
        markStickerDomAsync(filePath);
        cacheStickerDataUrl(filePath, dataImgUrl);
        try { if (typeof setNotice === 'function') setNotice('已插入', false); } catch {}
        return { ok: true, method: 'dom-img' };
    }
    console.debug('[QQNT-Toolbox] DOM 注入失败');

    // 所有方案均失败
    const composer = findMessageComposer();
    console.warn('[QQNT-Toolbox] ❌ 所有插入方案均失败', { lastReason, filePath, composerFound: Boolean(composer), fileSize: file?.size });
    dlog('warn', '❌ 所有插入方案均失败', { lastReason, filePath, composerFound: Boolean(composer), fileSize: file?.size });
    try { if (typeof setNotice === 'function') setNotice('无法插入聊天框', true); } catch {}
    return { ok: false, reason: lastReason || 'all-methods-failed' };
    } finally {
        _insertingLock = false;
    }
}

async function insertLocalVideoIntoComposer(filePath) {
    if (!filePath) return false;
    try {
        let bridgeObj = null;
        try {
            bridgeObj = (typeof window !== 'undefined' && window.qqnt_toolbox)
                ? window.qqnt_toolbox
                : ((typeof globalThis !== 'undefined' && globalThis.qqnt_toolbox) ? globalThis.qqnt_toolbox : null);
        } catch { bridgeObj = null; }
        if (typeof bridgeObj?.readLocalStickerBlob === 'function') {
            const raw = await bridgeObj.readLocalStickerBlob(filePath);
            if (raw?.ok && raw.size > 0) {
                const mime = raw.mime || 'video/webm';
                let blob = null;
                if (raw.base64) {
                    const binaryString = atob(raw.base64);
                    const bytes = new Uint8Array(binaryString.length);
                    for (let i = 0; i < binaryString.length; i++) bytes[i] = binaryString.charCodeAt(i);
                    blob = new Blob([bytes], { type: mime });
                } else if (raw.data instanceof Uint8Array) {
                    blob = new Blob([raw.data], { type: mime });
                } else if (raw.data instanceof ArrayBuffer) {
                    blob = new Blob([raw.data], { type: mime });
                }
                if (blob && blob.size > 0) {
                    const fileName = String(filePath || '').split(/[\\/]/).pop() || 'sticker.webm';
                    const file = new File([blob], fileName, { type: mime, lastModified: Date.now() });
                    return await dropFileOnComposer(file, filePath);
                }
            }
        }
        // 降级：使用 local:/// URL
        const response = await fetch(localStickerFileUrl(filePath), { cache: 'no-store' });
        if (!response.ok) return false;
        const fileName = String(filePath || '').split(/[\\/]/).pop() || 'sticker.webm';
        const blob = await response.blob();
        const file = new File([blob], fileName, {
            type: blob.type || 'video/webm',
            lastModified: Date.now()
        });
        return await dropFileOnComposer(file, filePath);
    } catch (error) {
        console.warn('[QQNT-Toolbox] insertLocalVideoIntoComposer 异常:', error?.message || error, { filePath });
        return false;
    }
}

function guessImageMime(fileName) {
    const name = String(fileName || '').toLowerCase();
    if (name.endsWith('.webp')) return 'image/webp';
    if (name.endsWith('.png')) return 'image/png';
    if (name.endsWith('.gif')) return 'image/gif';
    if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
    if (name.endsWith('.bmp')) return 'image/bmp';
    if (name.endsWith('.svg')) return 'image/svg+xml';
    return 'image/png';
}

function countComposerMedia(composer) {
    if (!composer) {
        return 0;
    }
    const media = new Set();
    const wrapperSelector = [
        'msg-img',
        '[data-type="pic"]',
        '[data-type="image"]',
        '[data-type="marketFace"]',
        '[data-element-type="pic"]'
    ].join(',');
    for (const element of composer.querySelectorAll([
        'img',
        'msg-img',
        '[data-type="pic"]',
        '[data-type="image"]',
        '[data-type="marketFace"]',
        '[data-element-type="pic"]'
    ].join(','))) {
        const wrapper = element.closest?.(wrapperSelector);
        media.add(wrapper && composer.contains(wrapper) ? wrapper : element);
    }
    return media.size;
}

function isVisibleControl(element) {
    return element instanceof HTMLElement &&
        element.getClientRects().length > 0 &&
        !element.disabled &&
        element.getAttribute('aria-disabled') !== 'true';
}

function findNativeSendButton() {
    return Array.from(document.querySelectorAll('button, [role="button"], .q-button')).find(element => {
        if (!isVisibleControl(element)) {
            return false;
        }
        return [
            element.getAttribute('aria-label'),
            element.getAttribute('data-title'),
            element.getAttribute('title'),
            element.textContent
        ].some(value => matchesControlLabelValue(value, '发送'));
    }) || null;
}

function findNativeEmojiPanel(target) {
    for (let candidate = target; candidate && candidate !== document.body; candidate = candidate.parentElement) {
        if (!(candidate instanceof HTMLElement) || candidate.id === PANEL_ID) {
            continue;
        }
        const className = String(candidate.className || '');
        const knownFloatingPanel = /(?:q-float-card|popover|popup|emoji.*panel|emoticon.*panel|face.*panel|sticker.*panel|expression.*panel|panel.*(?:emoji|emoticon|face|sticker|expression))/i.test(className);
        const positionedPanel = /panel/i.test(className) &&
            ['absolute', 'fixed'].includes(getComputedStyle(candidate).position);
        if ((!knownFloatingPanel && !positionedPanel) || candidate.closest('.qq-msg-editor')) {
            continue;
        }
        const rect = candidate.getBoundingClientRect();
        if (rect.width >= 220 && rect.height >= 160 &&
            candidate.querySelectorAll('img, svg').length >= 4) {
            return candidate;
        }
    }
    return null;
}

function isNativeDefaultEmojiPanel(panel) {
    const labeled = Array.from(panel?.querySelectorAll?.(
        '[aria-label], [data-title], [title], [data-text]'
    ) || []);
    let explicitlyInactive = false;
    for (const element of labeled) {
        const isDefault = [
            element.getAttribute('aria-label'),
            element.getAttribute('data-title'),
            element.getAttribute('title'),
            element.getAttribute('data-text')
        ].some(value => matchesControlLabelValue(value, '默认表情'));
        if (!isDefault) {
            continue;
        }
        for (let control = element; control && control !== panel; control = control.parentElement) {
            if (control.getAttribute('aria-selected') === 'true' ||
                control.getAttribute('aria-pressed') === 'true' ||
                control.getAttribute('data-active') === 'true' ||
                /(?:^|[-_\s])(active|selected|current)(?:$|[-_\s])/i.test(String(control.className || ''))) {
                return true;
            }
            explicitlyInactive ||= control.getAttribute('aria-selected') === 'false' ||
                control.getAttribute('aria-pressed') === 'false' ||
                control.getAttribute('data-active') === 'false';
        }
    }
    if (explicitlyInactive) {
        return false;
    }
    const visibleText = String(panel?.innerText || '');
    return visibleText.includes('最近表情') &&
        visibleText.includes('超级表情');
}

function packIdentity(pack) {
    return `${pack?.recent === true ? 'recent' : 'pack'}:${pack?.dirPath || ''}:${pack?.label || ''}`;
}

function consumeEvent(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
}

export function createLocalStickerController(options = {}) {
    let root = null;
    let headerTitle = null;
    let content = null;
    let packBar = null;
    let separateEntry = null;
    let anchor = null;
    let store = null;
    let storeConfigKey = '';
    // store 数据被外部改动（添加/删除/移动贴纸）后置 true，下次打开面板强制重建 DOM
    let _storeDirty = false;
    let activePackKey = '';
    let requestRevision = 0;
    let noticeTimer = 0;
    let noticeEl = null;
    let lastNativePointerActivation = 0;
    let nativeStickerSendObserver = null;
    let nativeStickerSendTimer = 0;
    let nativeStickerSendRevision = 0;
    let installed = false;
    let configSignature = '';
    let currentPack = null;
    let pointerSession = null;
    let suppressNextClick = false;
    let suppressClickTimer = 0;
    let reorderFrame = 0;
    let contextMenu = null;
    let _lastActivationTime = 0;
    let _lastActivationPath = null;
    // 刷新按钮触发前的滚动位置（-1 表示未记录）；renderPack 原位刷新时优先用它恢复
    let _refreshScrollTop = -1;
    // 当前分组的贴纸网格（renderPack 时赋值），用于"移至最前"时直接移动 DOM 而不整组重渲染
    let _currentGrid = null;
    // ===== 批量选取 =====
    let _batchMode = false;          // 是否处于批量选取模式
    let _batchSelected = new Set();  // 已选贴纸路径
    let _batchOrder = [];            // 保持点选顺序的路径数组
    let _batchBar = null;            // 批量操作条 DOM（面板内容区顶部）
    let _batchRangeAnchor = '';      // SHIFT 范围选取锚点（最后一次普通点击的贴纸路径）

    const getConfig = () => normalizeLocalStickerPanelConfig(
        options.getConfig?.()?.localStickers
    );
    const getBridge = () => options.getBridge?.() || window.qqnt_toolbox || null;
    const getAccountUin = () => String(options.getAccountUin?.() || '').trim();

    function getStoreConfigKey(config = getConfig()) {
        return [
            config.path,
            config.stickersPerRow,
            config.recentEnabled,
            config.recentRows
        ].join('|');
    }

    function ensureStyle() {
        const existing = document.getElementById(STYLE_ID);
        if (existing) {
            return existing;
        }
        const link = document.createElement('link');
        link.id = STYLE_ID;
        link.rel = 'stylesheet';
        link.href = new URL('./local-sticker-panel.css', import.meta.url).href;
        document.head.append(link);
        return link;
    }

    function close() {
        if (!root) {
            return;
        }
        cancelPointerSession();
        closeContextMenu();
        // 记忆滚动位置已禁用（见 renderPack），不写 _scrollMemory
        root.hidden = true;
        root.removeAttribute('data-loading');
        anchor = null;
        requestRevision += 1;
    }

    function cancelPointerSession() {
        if (reorderFrame) {
            cancelAnimationFrame(reorderFrame);
            reorderFrame = 0;
        }
        const session = pointerSession;
        pointerSession = null;
        if (session?.mode === 'reorder') {
            session.ghost?.remove();
            session.stickerButton?.removeAttribute('data-dragging');
            session.grid?.removeAttribute('data-dragging');
            try {
                session.grid?.releasePointerCapture?.(session.pointerId);
            } catch {
            }
        }
    }

    function closeContextMenu() {
        contextMenu?.remove();
        contextMenu = null;
    }

    function setNotice(message, error = false) {
        if (!headerTitle) {
            return;
        }
        window.clearTimeout(noticeTimer);
        // 右侧独立提示条：不替换 headerTitle（避免遮挡左上角分组名/数量），
        // 在 header 右侧用 margin-left:auto 显示，绿/蓝表示成功、红表示错误。
        try {
            if (!noticeEl || !noticeEl.isConnected) {
                noticeEl = createElement('div', 'qls-notice');
                headerTitle.parentElement?.append(noticeEl);
            }
            noticeEl.textContent = message;
            noticeEl.dataset.notice = error ? 'error' : 'success';
            noticeEl.style.opacity = '1';
            noticeTimer = window.setTimeout(() => {
                noticeEl.style.opacity = '0';
            }, error ? 5000 : 2500);
        } catch { /* 忽略 */ }
    }

    function createEmptyState(message, action = '') {
        const empty = createElement('div', 'qls-empty');
        empty.append(createElement('div', 'qls-empty-text', message));
        if (action) {
            const button = createElement(
                'button',
                'qls-empty-action',
                action === 'open-directory' ? '\u6253\u5f00\u8d34\u7eb8\u76ee\u5f55' : '\u9009\u62e9\u76ee\u5f55'
            );
            button.type = 'button';
            button.dataset.action = action;
            empty.append(button);
        }
        return empty;
    }

    const RENDER_BATCH = 250; // 每次渲染/追加的贴纸数量（懒加载）
    let _renderBatchIndex = 0;   // 当前已渲染到第几张
    let _renderBatchTimer = 0;
    let _lazyStickers = [];      // 当前分组的全部贴纸（懒加载源）
    let _batchScrollListener = null;
    const _scrollMemory = new Map(); // packKey -> scrollTop（记住每个分组最后浏览位置）
    let _lastRowH = 0; // 单行高度（含 gap），用于估算已渲染高度占位

    function renderPack(pack) {
        cancelPointerSession();
        closeContextMenu();
        // 切换分组时自动退出批量选取模式（选中集不属于新分组）
        if (_batchMode || _batchSelected.size) {
            exitBatchMode();
        }
        // 原位刷新（同分组重渲染，如"移至最前"/拖拽排序/刷新按钮）时保留滚动位置，
        // 避免长目录刷新后 content.replaceChildren() 把 scrollTop 钳制回顶部。
        // 刷新按钮会先清空 content（renderLoading），content.scrollTop 已归零，
        // 此时用 _refreshScrollTop（刷新前记录的位置）恢复。
        const isSamePack = currentPack && packIdentity(currentPack) === packIdentity(pack);
        const restoreTop = isSamePack
            ? (_refreshScrollTop >= 0 ? _refreshScrollTop : content.scrollTop)
            : 0;
        if (isSamePack) {
            _refreshScrollTop = -1;
        }
        currentPack = pack;
        activePackKey = packIdentity(pack);
        // 清理上一次面板的分批状态
        if (_batchScrollListener) {
            content.removeEventListener('scroll', _batchScrollListener);
            _batchScrollListener = null;
        }
        if (_renderBatchTimer) { clearTimeout(_renderBatchTimer); _renderBatchTimer = 0; }
        headerTitle.textContent = pack.label || '\u672c\u5730\u8d34\u7eb8';
        const count = createElement('span', 'qls-pack-count', String(pack.stickers?.length || 0));
        headerTitle.append(count);
        content.replaceChildren();
        const grid = createElement('div', 'qls-grid');
        _currentGrid = grid;
        const columns = Number(getConfig().stickersPerRow) || 6;
        grid.style.setProperty('--qls-columns', String(columns));
        grid.dataset.reorderable = String(Boolean(pack.dirPath && pack.recent !== true));
        _lazyStickers = Array.isArray(pack.stickers) ? pack.stickers : [];
        _renderBatchIndex = 0;
        _lastRowH = 0;
        // 滚动条占位（标准无限滚动方案）：
        // 不用 min-height（会拉伸 grid 行高、错乱行距），改用 grid 的 padding-bottom
        // 把"剩余未渲染部分"的高度放进 padding-bottom，滚动条从一开始就反映全量长度，行高保持正常。
        const updateGridPadding = () => {
            try {
                const total = _lazyStickers.length;
                if (!total || !grid.isConnected) return;
                const firstSticker = grid.querySelector('.qls-sticker');
                let cellW = 0;
                if (firstSticker instanceof HTMLElement) {
                    cellW = firstSticker.offsetWidth;
                }
                if (cellW > 0) {
                    _lastRowH = cellW + 7; // gap 7px（与 CSS .qls-grid gap 一致）
                } else if (!_lastRowH) {
                    // 尚无实测格宽：按容器宽度估算列宽
                    // 用 grid/content 的实际宽度（可能为 0 时退回面板 CSS 宽度），避免误用 600 导致占位偏移
                    const measW = content.clientWidth || Number(getConfig().panelWidth) || 350;
                    const availW = Math.max(1, measW - 20); // padding 10*2
                    const colW = Math.max(1, (availW - 7 * (columns - 1)) / columns);
                    _lastRowH = colW + 7;
                }
                const renderedRows = Math.ceil(_renderBatchIndex / columns);
                const totalRows = Math.ceil(total / columns);
                const remainingRows = Math.max(0, totalRows - renderedRows);
                const padBottom = remainingRows * _lastRowH;
                grid.style.paddingBottom = `${Math.round(padBottom)}px`;
            } catch { /* ignore */ }
        };
        content.append(grid);
        // 首帧后校准占位（此时面板已布局，能测到真实格宽）
        requestAnimationFrame(() => { try { updateGridPadding(); } catch { /* ignore */ } });
        setTimeout(() => { try { updateGridPadding(); } catch { /* ignore */ } }, 60);

        const createStickerButton = (sticker) => {
            const button = createElement('button', 'qls-sticker');
            button.type = 'button';
            button.dataset.stickerPath = sticker.path;
            button.setAttribute('aria-label', sticker.label || '本地贴纸');
            button.draggable = false;
            button.dataset.stickerLabel = String(sticker.label || '');
            const media = createStickerPreview(sticker.path);
            media.draggable = false;
            media.addEventListener(
                media instanceof HTMLVideoElement ? 'loadeddata' : 'load',
                () => button.dataset.loaded = 'true',
                { once: true }
            );
            media.addEventListener('error', () => button.dataset.error = 'true', { once: true });
            button.append(media);
            const stickerFileName = String(sticker.path || '').split(/[\\/]/).pop() || sticker.path || '';
            // 初始提示：正常情况下 hover 只显示备注（或文件名）
            const normalHint = sticker.label || stickerFileName || '';
            button.dataset.normalHint = normalHint;
            button.title = normalHint;
            const applyFailureDiagnostic = (reasonText, detailText) => {
                try {
                    button.dataset.error = 'true';
                    button.removeAttribute('data-loaded');
                    const diagnosticText = [
                        '贴纸缩略图加载失败',
                        reasonText ? `原因：${reasonText}` : '',
                        detailText ? `详情：${detailText}` : '',
                        `文件路径：${sticker.path || ''}`,
                        `文件名：${stickerFileName}`,
                        `协议地址：${media.currentSrc || media.src || ''}`
                    ].filter(Boolean).join('\n');
                    const fullText = (sticker.label ? `${sticker.label}\n\n` : '') + diagnosticText;
                    // ✅ 关键：只写 data-diagnostic（CSS ::before 多行 tooltip），移除原生 title！
                    // 原生 title 是系统级单行黄色框，会覆盖/混淆我们自定义的深色多行诊断信息。
                    button.setAttribute('data-diagnostic', fullText);
                    try { button.removeAttribute('title'); } catch {}
                    button.setAttribute('data-sticker-diagnostic', '1');
                } catch { /* ignore */ }
            };
            const onErrorNow = () => {
                if (media.getAttribute('data-load-failed-applied') === '1') return;
                media.setAttribute('data-load-failed-applied', '1');
                const failReason = media.dataset.failTitle || (media.error ? `code ${media.error.code}` : 'media onerror');
                applyFailureDiagnostic('图片加载失败', failReason);
            };
            media.addEventListener('error', onErrorNow, { once: true });
            [0, 60, 260, 700, 1500].forEach(delay => {
                setTimeout(() => {
                    try {
                        if (media.getAttribute('data-load-failed-applied') === '1') return;
                        // loading 态：src 还没填充（异步 initPreviewSrc 进行中），此时 complete/naturalWidth 不可信，跳过诊断
                        if (media.dataset.srcType === 'loading') return;
                        if (media instanceof HTMLVideoElement) {
                            if (media.readyState === 0 && !media.currentSrc) {
                                applyFailureDiagnostic('视频未加载', 'readyState=0');
                            }
                            return;
                        }
                        if (media.complete) {
                            if (media.naturalWidth === 0 || media.naturalHeight === 0) {
                                onErrorNow();
                            }
                        }
                    } catch { /* ignore */ }
                }, delay);
            });
            // MutationObserver 最后防线：防止 QQ 其他脚本/框架在渲染后把 button.title / data-* 清掉（QQ 有全局的 DOM 扫描）
            try {
                const obs = new MutationObserver(() => {
                    try {
                        // 有 data-diagnostic 时：确保 data-error="true"，且确保没有原生 title（避免冲突）
                        if (button.getAttribute('data-diagnostic')) {
                            if (!button.hasAttribute('data-error') || button.dataset.error !== 'true') {
                                button.setAttribute('data-error', 'true');
                            }
                            if (button.hasAttribute('title')) {
                                button.removeAttribute('title');
                            }
                        }
                    } catch { /* ignore */ }
                });
                obs.observe(button, { attributes: true, attributeFilter: ['data-error', 'data-diagnostic', 'title', 'class'] });
                setTimeout(() => { try { obs.disconnect(); } catch {}; }, 5000);
            } catch { /* ignore */ }
            // 鼠标悬停预览：放大显示原图（GIF 会动），移出恢复缩略图
            let previewActive = false;
            let previewRequestId = 0;
            const onHoverEnter = () => {
                if (previewActive) return;
                previewActive = true;
                button.dataset.previewing = 'true';
                // 先放大（立即反馈），同时异步加载原图，加载完替换 src
                const reqId = ++previewRequestId;
                getOriginalPreviewUrl(sticker.path).then(originalUrl => {
                    if (!previewActive || reqId !== previewRequestId || !originalUrl) return;
                    try {
                        if (media instanceof HTMLVideoElement) return; // 视频保持 autoplay，不换 src
                        if (media.src !== originalUrl) {
                            media.dataset.previewOriginalUrl = originalUrl;
                            media.src = originalUrl;
                        }
                    } catch { /* ignore */ }
                }).catch(() => {});
            };
            const onHoverLeave = () => {
                previewActive = false;
                previewRequestId += 1;
                delete button.dataset.previewing;
                try {
                    if (!(media instanceof HTMLVideoElement)) {
                        // 恢复缩略图（内存缓存或协议）
                        const thumbUrl = getCachedBlobUrl(sticker.path) || getThumbnailUrl(sticker.path);
                        if (thumbUrl && media.src !== thumbUrl) {
                            media.src = thumbUrl;
                        }
                        delete media.dataset.previewOriginalUrl;
                    }
                } catch { /* ignore */ }
            };
            button.addEventListener('mouseenter', onHoverEnter);
            button.addEventListener('mouseleave', onHoverLeave);
            grid.append(button);
        };

        // 分批渲染：每次渲染 RENDER_BATCH 张，滚动接近底部时追加下一批
        // 队列背压：预加载队列积压过多时暂停追加，避免快速拖动把上千张贴纸一次性塞进 IPC 队列
        let _batchBackoffTimer = 0;
        let _batchRaf = 0;
        const appendBatch = () => {
            if (_renderBatchIndex >= _lazyStickers.length) return false;
            // 队列背压：只根据「待预加载的队列长度」判断（队列本身会快速消化），
            // 不能用缓存大小当背压信号——缓存是常驻内存会一直保留，用它会卡死后续追加
            if (_preloadQueue.length >= 800) {
                // 队列还没消化完，稍后再试
                if (!_batchBackoffTimer) {
                    _batchBackoffTimer = setTimeout(() => {
                        _batchBackoffTimer = 0;
                        appendBatch();
                    }, 200);
                }
                return false;
            }
            const batchCount = Math.min(RENDER_BATCH, _lazyStickers.length - _renderBatchIndex);
            for (let i = 0; i < batchCount; i += 1) {
                const sticker = _lazyStickers[_renderBatchIndex];
                _renderBatchIndex += 1;
                createStickerButton(sticker);
            }
            // 每批渲染后同步 padding-bottom 占位（滚动条长度随加载进度精确收缩）
            updateGridPadding();
            return _renderBatchIndex < _lazyStickers.length;
        };
        // 已渲染内容的真实高度（只算已渲染行，不含 padding-bottom 占位）：
        // 已渲染行数 × 单行高 + 上下 padding
        const getRenderedHeight = () => {
            if (!_lastRowH) return 0;
            const rows = Math.ceil(_renderBatchIndex / columns);
            return rows * _lastRowH + 20; // padding 10*2
        };
        // 视口优先预加载：把当前可见区域（含上下各两行）的贴纸插到预加载队列最前面，
        // 解决"大分组恢复位置后缓存图标从头加载、视口空白"的问题
        const preloadViewport = () => {
            try {
                if (!_lastRowH || !content.clientHeight) return;
                const columnsNow = Number(getConfig().stickersPerRow) || 6;
                const firstIndex = Math.max(0, Math.floor(content.scrollTop / _lastRowH) * columnsNow);
                const rows = Math.ceil(content.clientHeight / _lastRowH) + 4;
                const end = Math.min(_lazyStickers.length, firstIndex + rows * columnsNow);
                for (let i = firstIndex; i < end; i += 1) {
                    const sticker = _lazyStickers[i];
                    if (sticker?.path) requestBlobPreload(sticker.path, 1);
                }
            } catch { /* ignore */ }
        };
        // 显式渲染到当前视口（不依赖滚动事件）：恢复滚动位置后逐批补齐，直到视口行已渲染。
        // 单次最多渲染 12 批（3000 张），避免大分组一次性同步创建大量 DOM 卡顿；
        // 未补齐的部分由恢复重试循环/下一次滚动继续。
        const renderToViewport = () => {
            if (_renderBatchIndex >= _lazyStickers.length) return;
            const scrollBottom = content.scrollTop + content.clientHeight;
            let guard = 0;
            while (_renderBatchIndex < _lazyStickers.length && guard < 12) {
                const renderedH = getRenderedHeight();
                if (renderedH >= scrollBottom) break;
                const batchCount = Math.min(RENDER_BATCH, _lazyStickers.length - _renderBatchIndex);
                for (let i = 0; i < batchCount; i += 1) {
                    const sticker = _lazyStickers[_renderBatchIndex];
                    _renderBatchIndex += 1;
                    createStickerButton(sticker);
                }
                guard += 1;
            }
            updateGridPadding();
            preloadViewport();
        };
        const onBatchScroll = () => {
            if (_batchRaf) return;
            _batchRaf = requestAnimationFrame(() => {
                _batchRaf = 0;
                if (_renderBatchIndex >= _lazyStickers.length) {
                    preloadViewport();
                    return;
                }
                const renderedH = getRenderedHeight();
                const scrollBottom = content.scrollTop + content.clientHeight;
                if (scrollBottom >= renderedH - 600) {
                    // 拖到已渲染内容末尾 → 追加一批
                    appendBatch();
                } else if (scrollBottom > renderedH) {
                    // 快速拖动跳转/恢复位置：渲染到视口并优先加载视口缓存
                    renderToViewport();
                    return;
                }
                preloadViewport();
            });
        };
        _batchScrollListener = onBatchScroll;
        content.addEventListener('scroll', onBatchScroll, { passive: true });
        appendBatch();
        preloadViewport();
        // 打开面板后给一个追加窗口，让首屏内容尽量填满（拖动滚动条跳转也能补上视口）
        _renderBatchTimer = setTimeout(() => { appendBatch(); preloadViewport(); }, 300);

        // 原位刷新恢复滚动位置（安全实现：有界重试，到达即停，不循环锁死用户滚动）。
        // 重渲染后滚动条高度依赖 padding-bottom 占位（rAF 布局后才有实测行高），
        // 等两帧布局稳定（_lastRowH 用真实格宽校准）后再开始恢复，避免估算行高导致位置偏移；
        // 之后每隔 60ms 重试，直到到达目标或 ~1.2s 上限。
        // 每次设置后同步 renderToViewport（补渲染视口行）+ preloadViewport（视口缓存优先）。
        // 注意：必须"滚动位置到位 且 视口行已渲染"才算完成，否则大分组会出现空白（需滚一下才出来）。
        if (restoreTop > 0) {
            let attempts = 0;
            const tryRestoreScroll = () => {
                attempts += 1;
                if (attempts > 20) return;
                try {
                    if (!content.isConnected) return;
                    const max = Math.max(0, content.scrollHeight - content.clientHeight);
                    if (content.scrollTop < restoreTop - 2) {
                        content.scrollTop = Math.min(restoreTop, max);
                    }
                    renderToViewport();
                    const renderedH = getRenderedHeight();
                    const viewportCovered = _renderBatchIndex >= _lazyStickers.length
                        || renderedH >= content.scrollTop + content.clientHeight;
                    if (content.scrollTop >= restoreTop - 2 && viewportCovered) return;
                } catch {
                    return;
                }
                setTimeout(tryRestoreScroll, 60);
            };
            // 先等两帧布局：首帧已渲染（offsetWidth 可测），第二帧 updateGridPadding 用实测行高校准占位
            requestAnimationFrame(() => {
                requestAnimationFrame(() => {
                    try { updateGridPadding(); } catch { /* ignore */ }
                    try { renderToViewport(); } catch { /* ignore */ }
                    tryRestoreScroll();
                });
            });
        }

        for (const button of packBar.querySelectorAll('.qls-pack')) {
            const selected = button.dataset.packKey === activePackKey;
            button.dataset.active = String(selected);
            button.setAttribute('aria-pressed', String(selected));
            if (selected) {
                button.scrollIntoView({ block: 'nearest', inline: 'nearest' });
            }
        }
    }

    function renderPackBar(packs) {
        const actions = packBar.querySelector('.qls-actions');
        packBar.querySelector('.qls-pack-list')?.remove();
        const list = createElement('div', 'qls-pack-list');
        for (const pack of packs) {
            const button = createElement('button', 'qls-pack');
            button.type = 'button';
            button.dataset.packKey = packIdentity(pack);
            button.dataset.packLabel = String(pack.label || '').slice(0, 40);
            button.setAttribute('aria-label', pack.label || '\u8d34\u7eb8\u5305');
            button.title = pack.label || '\u8d34\u7eb8\u5305';
            if (pack.icon) {
                const media = createStickerPreview(pack.icon);
                media.addEventListener('error', () => {
                    media.remove();
                    button.dataset.fallback = (pack.label || '?').slice(0, 1);
                }, { once: true });
                button.append(media);
            } else {
                button.dataset.fallback = (pack.label || '?').slice(0, 1);
            }
            list.append(button);
        }
        packBar.insertBefore(list, actions);
    }

    let stickerKeywordIndex = [];
    function rebuildStickerKeywordIndex() {
        const index = [];
        const packs = Array.isArray(store?.stickerPacks)
            ? store.stickerPacks
            : (Array.isArray(store?.packs) ? store.packs : []);
        let withLabelCount = 0;
        let withFileNameOnlyCount = 0;
        for (const pack of packs) {
            if (!Array.isArray(pack.stickers)) continue;
            for (const sticker of pack.stickers) {
                const label = String(sticker.label || '').trim();
                if (label) {
                    withLabelCount += 1;
                    index.push({
                        label,
                        labelLower: label.toLowerCase(),
                        path: sticker.path,
                        packLabel: String(pack.label || ''),
                        from: 'label'
                    });
                }
                const fileName = String(sticker.path ? sticker.path.replace(/^.*[\\/]/, '').replace(/\.[^.]+$/, '') : '').trim();
                if (fileName && fileName !== label) {
                    withFileNameOnlyCount += 1;
                    index.push({
                        label: fileName,
                        labelLower: fileName.toLowerCase(),
                        path: sticker.path,
                        packLabel: String(pack.label || ''),
                        from: 'filename'
                    });
                }
            }
        }
        stickerKeywordIndex = index;
        // 强 DEBUG 信息：打印前 25 条有备注的索引样本 + 10 条文件名样本 + 总数
        if (console.debug) {
            const labelSamples = index.filter(x => x.from === 'label').slice(0, 25)
                .map(x => `  · ${x.label} (${x.labelLower}) → ${String(x.path || '').split(/[\\/]/).pop() || x.path}`);
            const fileSamples = index.filter(x => x.from === 'filename').slice(0, 10)
                .map(x => `  · ${x.label} → ${String(x.path || '').split(/[\\/]/).pop() || x.path}`);
            console.debug(
                `[QQNT-Toolbox] rebuildStickerKeywordIndex 完成: 共 ${index.length} 条索引 (备注:${withLabelCount}, 文件名:${withFileNameOnlyCount})`
                + `\n【备注样本 ${labelSamples.length}/${withLabelCount}】:\n${labelSamples.join('\n')}`
                + `\n【文件名样本 ${fileSamples.length}】:\n${fileSamples.join('\n')}`
            );
        }
    }

    function renderStore(nextStore, preferredKey = activePackKey) {
        store = nextStore;
        root?.removeAttribute('data-loading');
        rebuildStickerKeywordIndex();
        if (nextStore?.status !== 'success' || !nextStore.stickerPacks?.length) {
            headerTitle.textContent = '\u672c\u5730\u8d34\u7eb8';
            packBar.querySelector('.qls-pack-list')?.replaceChildren();
            content.replaceChildren(createEmptyState(
                String(nextStore?.msg || '\u672c\u5730\u8d34\u7eb8\u52a0\u8f7d\u5931\u8d25'),
                getConfig().path ? 'open-directory' : 'choose-directory'
            ));
            return;
        }
        const packs = nextStore.stickerPacks;
        renderPackBar(packs);
        const selected = packs.find(pack => packIdentity(pack) === preferredKey) || packs[0];
        renderPack(selected);
    }

    function renderLoading() {
        root.dataset.loading = 'true';
        headerTitle.textContent = '\u672c\u5730\u8d34\u7eb8';
        content.replaceChildren(createEmptyState('\u6b63\u5728\u52a0\u8f7d\u8d34\u7eb8'));
        packBar.querySelector('.qls-pack-list')?.replaceChildren();
    }

    async function loadStore(force = false, showLoading = true, silent = false) {
        const revision = ++requestRevision;
        const nextStoreConfigKey = getStoreConfigKey();
        if (showLoading || !store || storeConfigKey !== nextStoreConfigKey) {
            renderLoading();
        }
        const bridge = getBridge();
        if (typeof bridge?.getLocalStickers !== 'function') {
            if (revision === requestRevision) {
                renderStore({ status: 'failed', msg: '\u672c\u5730\u8d34\u7eb8\u63a5\u53e3\u4e0d\u53ef\u7528' });
            }
            return null;
        }
        try {
            const result = await bridge.getLocalStickers({
                force,
                accountUin: getAccountUin()
            });
            if (revision === requestRevision) {
                storeConfigKey = nextStoreConfigKey;
                if (silent) {
                    // 静默刷新：只更新 store 数据与关键词索引，不重建 DOM，
                    // 避免"每次打开面板都整组重渲染"导致的滚动位置/视口缓存偏移
                    store = result;
                    rebuildStickerKeywordIndex();
                } else {
                    renderStore(result);
                }
            }
            return result;
        } catch (error) {
            if (revision === requestRevision) {
                renderStore({ status: 'failed', msg: '\u672c\u5730\u8d34\u7eb8\u52a0\u8f7d\u5931\u8d25' });
            }
            options.onError?.(error);
            return null;
        }
    }

    async function chooseDirectory() {
        const bridge = getBridge();
        if (typeof bridge?.chooseLocalStickerDirectory !== 'function') {
            setNotice('\u76ee\u5f55\u9009\u62e9\u4e0d\u53ef\u7528', true);
            return;
        }
        const uin = getAccountUin();
        const result = await bridge.chooseLocalStickerDirectory(uin);
        if (!result?.ok || !result.path) {
            return;
        }
        if (uin) {
            const current = options.getConfig?.()?.localStickers || {};
            await options.setConfigValue?.('localStickers', {
                ...current,
                accountPaths: {
                    ...(current.accountPaths && typeof current.accountPaths === 'object'
                        ? current.accountPaths
                        : {}),
                    [uin]: result.path
                }
            });
        } else {
            await options.setConfigValue?.('localStickers.path', result.path);
        }
    }

    async function rememberSticker(stickerPath) {
        const remember = getBridge()?.rememberLocalSticker;
        if (typeof remember !== 'function' || !getConfig().recentEnabled) {
            return;
        }
        try {
            const result = await remember(stickerPath, getAccountUin());
            if (!root.hidden && result?.store?.status === 'success') {
                renderStore(result.store, activePackKey);
            }
        } catch {
        }
    }

    async function activateSticker(stickerPath, event) {
        const now = Date.now();
        if (now - _lastActivationTime < 300 && stickerPath === _lastActivationPath) return;
        _lastActivationTime = now;
        _lastActivationPath = stickerPath;
        const config = getConfig();
        const picSubType = config.sendAsImage ? 0 : 1;
        let stickerUsed = false;
        try {
            if (isDirectSendGesture(config, event)) {
                const peer = options.getPeer?.();
                const send = getBridge()?.sendLocalSticker;
                if (!peer || typeof send !== 'function') {
                    setNotice('当前会话无法直接发送（sendLocalSticker 接口不可用）', true);
                    return;
                }
                root.dataset.busy = 'true';
                try {
                    const result = await send({
                        path: stickerPath,
                        peer,
                        accountUin: getAccountUin()
                    });
                    if (result?.ok !== true) {
                        setNotice(result?.msg || result?.reason || '贴纸发送失败', true);
                        return;
                    }
                    stickerUsed = true;
                    setNotice('已发送（直接发送）', false);
                } catch (error) {
                    options.onError?.(error);
                    setNotice('贴纸发送异常：' + (error?.message || String(error)), true);
                    return;
                } finally {
                    root.removeAttribute('data-busy');
                }
            } else {
                // 先找一次 composer，找不见直接告诉用户
                const composerBefore = findMessageComposer();
                if (!composerBefore) {
                    console.warn('[QQNT-Toolbox] activateSticker 找不到 composer。当前 selector 候选得分列表为空，聊天窗口可能没聚焦。请先点击聊天编辑区域再重试。', { stickerPath });
                    setNotice('找不到聊天输入框：请先把光标放到聊天框里再点贴纸', true);
                    return;
                }
                const result = isVideoStickerPath(stickerPath)
                    ? await insertLocalVideoIntoComposer(stickerPath)
                    : await insertLocalStickerIntoComposer(stickerPath, picSubType);
                const ok = Boolean(result && (typeof result === 'boolean' ? result : result.ok));
                if (!ok) {
                    const diagnostic = typeof result === 'object' && result ? result : { unknown: true };
                    console.warn('[QQNT-Toolbox] activateSticker 插入失败诊断：', diagnostic, { stickerPath, composerClass: composerBefore.className ? String(composerBefore.className) : composerBefore.tagName });
                    if (typeof result === 'boolean' || !result?.ok) {
                        setNotice(
                            result && typeof result !== 'boolean' && result?.reason
                                ? `无法插入聊天框（${result.reason}）`
                                : '无法插入当前输入框（composer=' + (composerBefore.className ? String(composerBefore.className) : composerBefore.tagName) + '）',
                            true
                        );
                    }
                    return;
                }
                stickerUsed = true;
            }
        } catch (error) {
            console.error('[QQNT-Toolbox] activateSticker 致命异常:', error?.message || error, { stickerPath });
            options.onError?.(error);
            setNotice('激活贴纸异常：' + (error?.message || String(error)), true);
            return;
        } finally {
            // 无论插入成功与否（只要用户真点击了贴纸且不是异常中断）都记入最近使用
            if (stickerUsed || (config && !event?.defaultPrevented)) {
                rememberSticker(stickerPath);
            }
        }
        if (!event.ctrlKey) {
            close();
        }
    }

    function cancelNativeStickerSend() {
        nativeStickerSendRevision += 1;
        nativeStickerSendObserver?.disconnect();
        nativeStickerSendObserver = null;
        window.clearTimeout(nativeStickerSendTimer);
        nativeStickerSendTimer = 0;
    }

    function watchNativeStickerInsertion(composer, directSendMode) {
        cancelNativeStickerSend();
        const revision = nativeStickerSendRevision;
        const mediaCount = countComposerMedia(composer);
        const observedRoot = composer.parentElement || composer;
        const finish = () => {
            if (revision !== nativeStickerSendRevision) {
                return;
            }
            const currentComposer = findMessageComposer();
            if (!currentComposer || countComposerMedia(currentComposer) <= mediaCount) {
                return;
            }
            cancelNativeStickerSend();
            const sendRevision = nativeStickerSendRevision;
            window.requestAnimationFrame(() => {
                window.requestAnimationFrame(() => {
                    if (sendRevision === nativeStickerSendRevision &&
                        getConfig().directSendMode === directSendMode) {
                        findNativeSendButton()?.click();
                    }
                });
            });
        };
        nativeStickerSendObserver = new MutationObserver(finish);
        nativeStickerSendObserver.observe(observedRoot, {
            childList: true,
            subtree: true,
            attributes: true,
            attributeFilter: ['src', 'data']
        });
        nativeStickerSendTimer = window.setTimeout(cancelNativeStickerSend, 1200);
        queueMicrotask(finish);
    }

    function handleNativeStickerDirectSend(event) {
        const config = getConfig();
        const target = event.target instanceof Element ? event.target : event.target?.parentElement;
        if (!config.enabled || !isDirectSendGesture(config, event) || event.button !== 0 || !target ||
            event.ctrlKey || event.metaKey || event.shiftKey ||
            target.closest?.('[id^="qqnt-toolbox-"]')) {
            return;
        }
        const nativePanel = findNativeEmojiPanel(target);
        if (!nativePanel || isNativeDefaultEmojiPanel(nativePanel)) {
            return;
        }
        const composer = findMessageComposer();
        if (composer) {
            watchNativeStickerInsertion(composer, config.directSendMode);
        }
    }

    function handlePanelClick(event) {
        const sticker = event.target.closest?.('.qls-sticker[data-sticker-path]');
        if (sticker && root.contains(sticker)) {
            consumeEvent(event);
            if (_batchMode) {
                if (event.shiftKey) {
                    // SHIFT+点击：从上次普通点击的贴纸到这个贴纸，按当前顺序整段选中
                    rangeSelectInBatch(sticker.dataset.stickerPath);
                } else {
                    toggleBatchSelect(sticker.dataset.stickerPath);
                    _batchRangeAnchor = sticker.dataset.stickerPath; // 更新范围锚点
                }
                return;
            }
            activateSticker(sticker.dataset.stickerPath, event);
            return;
        }
        const packButton = event.target.closest?.('.qls-pack[data-pack-key]');
        if (packButton && root.contains(packButton)) {
            const pack = store?.stickerPacks?.find(item =>
                packIdentity(item) === packButton.dataset.packKey
            );
            if (pack) {
                renderPack(pack);
            }
            return;
        }
        const action = event.target.closest?.('[data-action]')?.dataset.action;
        if (action === 'choose-directory') {
            chooseDirectory();
        } else if (action === 'refresh') {
            // 刷新：重扫目录 + 清空内存 Blob 缓存（强制重扫后旧缓存路径可能失效，重建干净缓存）。
            // 先记录当前滚动位置，重扫后 renderPack 原位刷新恢复到该位置（视口缓存优先加载）。
            _refreshScrollTop = content.scrollTop || 0;
            clearStickerBlobCache();
            loadStore(true);
        } else if (action === 'open-directory') {
            Promise.resolve(getBridge()?.openLocalStickerDirectory?.(getAccountUin())).then(result => {
                if (result?.ok === false) {
                    setNotice('\u65e0\u6cd5\u6253\u5f00\u8d34\u7eb8\u76ee\u5f55', true);
                }
            }).catch(error => options.onError?.(error));
        }
    }

    function markSuppressNextClick() {
        suppressNextClick = true;
        window.clearTimeout(suppressClickTimer);
        suppressClickTimer = window.setTimeout(() => {
            suppressNextClick = false;
        }, 500);
    }

    function handlePanelPointerDown(event) {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
            return;
        }
        pointerSession = {
            pointerId: event.pointerId,
            startX: event.clientX,
            startY: event.clientY,
            lastX: event.clientX,
            lastY: event.clientY,
            inContent: Boolean(event.target?.closest?.('.qls-content')),
            stickerButton: event.target?.closest?.('.qls-sticker[data-sticker-path]') || null,
            mode: 'none',
            ghost: null,
            grid: null
        };
    }

    function startPanelScroll() {
        const session = pointerSession;
        if (!session || !content) {
            return;
        }
        session.mode = 'scroll';
        markSuppressNextClick();
        try {
            content.setPointerCapture?.(session.pointerId);
        } catch {
        }
    }

    function startStickerReorder(event) {
        const session = pointerSession;
        if (!session?.stickerButton || !currentPack?.dirPath || currentPack.recent === true) {
            return;
        }
        const grid = session.stickerButton.parentElement;
        if (!grid) {
            return;
        }
        // 开始拖拽：取消 hover 预览放大（保持正常尺寸，便于感知位移）+ 恢复缩略图 src
        const dragButton = session.stickerButton;
        dragButton.removeAttribute('data-previewing');
        const dragMedia = dragButton.querySelector('img, video');
        if (dragMedia && !(dragMedia instanceof HTMLVideoElement)) {
            try {
                const filePath = dragButton.dataset.stickerPath;
                const thumbUrl = getCachedBlobUrl(filePath) || getThumbnailUrl(filePath);
                if (thumbUrl && dragMedia.src !== thumbUrl) {
                    dragMedia.src = thumbUrl;
                }
                delete dragMedia.dataset.previewOriginalUrl;
            } catch { /* ignore */ }
        }
        const rect = session.stickerButton.getBoundingClientRect();
        const ghost = session.stickerButton.cloneNode(true);
        ghost.classList.add('qls-reorder-ghost');
        ghost.setAttribute('aria-hidden', 'true');
        Object.assign(ghost.style, {
            left: `${rect.left}px`,
            top: `${rect.top}px`,
            width: `${rect.width}px`,
            height: `${rect.height}px`
        });
        document.body.append(ghost);
        session.mode = 'reorder';
        session.ghost = ghost;
        session.grid = grid;
        session.stickerButton.dataset.dragging = 'true';
        grid.dataset.dragging = 'true';
        markSuppressNextClick();
        // 批量拖拽落点去抖状态：只有连续两帧落到同一位置才真正移动（防相邻 slot 边界抖动）
        session.batchGap = -1;
        session.batchPendingGap = null;
        try {
            grid.setPointerCapture?.(event.pointerId);
        } catch {
        }
        reorderFrame = requestAnimationFrame(runReorderAutoScroll);
    }

    function updateStickerReorder(x, y) {
        const session = pointerSession;
        if (!session?.ghost || !session.grid) {
            return;
        }
        session.ghost.style.transform =
            `translate3d(${x - session.startX}px, ${y - session.startY}px, 0)`;
        // 检测拖拽悬停到的目标分组按钮（用于跨分组移动）
        let targetPackButton = null;
        try {
            const elementAtPoint = document.elementFromPoint(x, y);
            if (elementAtPoint instanceof Element) {
                targetPackButton = elementAtPoint.closest?.('.qls-pack[data-pack-key]') || null;
            }
        } catch { /* ignore */ }
        const currentTarget = session.targetPackButton;
        if (targetPackButton !== currentTarget) {
            // 取消旧的高亮
            if (currentTarget instanceof Element) {
                currentTarget.removeAttribute('data-drop-target');
                currentTarget.removeAttribute('data-drop-label');
            }
            session.targetPackButton = targetPackButton;
            if (targetPackButton instanceof Element) {
                targetPackButton.setAttribute('data-drop-target', 'true');
                const targetLabel = String(targetPackButton.dataset.packLabel
                    || targetPackButton.title
                    || targetPackButton.getAttribute('aria-label')
                    || '该分组').slice(0, 20);
                targetPackButton.setAttribute('data-drop-label', `松开移到「${targetLabel}」`);
            }
        }
        const grid = session.grid;
        const sourceButton = session.stickerButton;
        // 批量模式下拖拽已选中的贴纸 → 整组移动；目标计算需排除所有已选贴纸
        const dragPath = String(sourceButton?.dataset?.stickerPath || '');
        const batchDrag = _batchMode && Boolean(dragPath) && _batchSelected.has(dragPath);
        const buttons = Array.from(grid.querySelectorAll('.qls-sticker'))
            .filter(button => button !== sourceButton
                && (!batchDrag || !_batchSelected.has(button.dataset.stickerPath)));
        if (!buttons.length) {
            return;
        }
        const items = buttons.map(button => ({
            button,
            rect: button.getBoundingClientRect()
        }));
        const rows = [];
        for (const item of items) {
            const top = item.rect.top;
            const bottom = item.rect.bottom;
            const midY = (top + bottom) / 2;
            let matched = null;
            for (const row of rows) {
                if (midY >= row.top && midY <= row.bottom
                    || top <= row.midY && bottom >= row.midY) {
                    matched = row;
                    break;
                }
            }
            if (matched) {
                matched.items.push(item);
                matched.top = Math.min(matched.top, top);
                matched.bottom = Math.max(matched.bottom, bottom);
                matched.midY = (matched.top + matched.bottom) / 2;
            } else {
                rows.push({
                    items: [item],
                    top, bottom, midY
                });
            }
        }
        rows.sort((a, b) => a.top - b.top);
        let targetRow = rows[0];
        if (y <= rows[0].midY) {
            targetRow = rows[0];
        } else if (y >= rows[rows.length - 1].midY) {
            targetRow = rows[rows.length - 1];
        } else {
            let bestDy = Infinity;
            for (const row of rows) {
                const dy = Math.abs(y - row.midY);
                if (dy < bestDy) {
                    bestDy = dy;
                    targetRow = row;
                }
            }
        }
        targetRow.items.sort((a, b) => a.rect.left - b.rect.left);
        let insertBefore = null;
        let decided = false;
        for (const item of targetRow.items) {
            const midX = item.rect.left + item.rect.width / 2;
            if (x < midX) {
                insertBefore = item.button;
                decided = true;
                break;
            }
            insertBefore = item.button.nextSibling;
        }
        if (!decided) {
            const prevRowIndex = rows.indexOf(targetRow) - 1;
            const nextRowIndex = rows.indexOf(targetRow) + 1;
            if (y < targetRow.top && prevRowIndex >= 0) {
                const prevRow = rows[prevRowIndex];
                prevRow.items.sort((a, b) => a.rect.left - b.rect.left);
                let placed = false;
                for (const item of prevRow.items) {
                    const midX = item.rect.left + item.rect.width / 2;
                    if (x < midX) {
                        insertBefore = item.button;
                        placed = true;
                        break;
                    }
                    insertBefore = item.button.nextSibling;
                }
                if (!placed) insertBefore = null;
            } else if (y > targetRow.bottom && nextRowIndex < rows.length) {
                const nextRow = rows[nextRowIndex];
                nextRow.items.sort((a, b) => a.rect.left - b.rect.left);
                if (nextRow.items.length) {
                    const first = nextRow.items[0];
                    const midX = first.rect.left + first.rect.width / 2;
                    insertBefore = x < midX ? first.button : first.button.nextSibling;
                }
            } else if (!targetRow.items.length) {
                insertBefore = null;
            }
        }
        const gridRect = grid.getBoundingClientRect();
        const insidePanel = x >= gridRect.left - 24 && x <= gridRect.right + 24
            && y >= gridRect.top - 24 && y <= gridRect.bottom + 24;
        if (insidePanel) {
            if (batchDrag) {
                // 批量整组移动：先只做几何计算（不碰 DOM），落点连续两帧一致才真正移动
                applyBatchDragMove(grid, buttons, insertBefore, session);
            } else if (insertBefore) {
                grid.insertBefore(sourceButton, insertBefore);
            } else {
                grid.append(sourceButton);
            }
        }
    }

    // 把原算法的 insertBefore 节点换算成"非选中贴纸列表"中的落点下标（gap ∈ [0, others.length]）
    function batchGapIndex(others, insertBefore) {
        if (!insertBefore) return others.length;
        const direct = others.indexOf(insertBefore);
        if (direct >= 0) return direct;
        if (insertBefore.nodeType === Node.TEXT_NODE) {
            const next = insertBefore.nextElementSibling;
            if (next) {
                const mapped = others.indexOf(next);
                if (mapped >= 0) return mapped;
            }
        }
        return others.length;
    }

    // 批量拖拽落位：双帧确认 + DOM 最小改动，消除"两张图之间来回横跳"的抽搐
    function applyBatchDragMove(grid, others, insertBefore, session) {
        const gap = batchGapIndex(others, insertBefore);
        if (gap === session.batchGap) {
            session.batchPendingGap = null;
            return;
        }
        if (session.batchPendingGap === gap) {
            // 连续两帧同一落点 → 落位
            session.batchGap = gap;
            session.batchPendingGap = null;
            const moveButtons = Array.from(grid.querySelectorAll('.qls-sticker'))
                .filter(button => _batchSelected.has(button.dataset.stickerPath));
            const anchor = others[gap] || null;
            for (const btn of moveButtons) {
                btn.remove();
            }
            if (anchor && anchor.isConnected) {
                for (const btn of moveButtons) {
                    grid.insertBefore(btn, anchor);
                }
            } else {
                for (const btn of moveButtons) {
                    grid.append(btn);
                }
            }
        } else {
            // 只记录候选，等待下一帧确认
            session.batchPendingGap = gap;
        }
    }

    function runReorderAutoScroll() {
        if (pointerSession?.mode !== 'reorder' || !content) {
            reorderFrame = 0;
            return;
        }
        const rect = content.getBoundingClientRect();
        const edge = 56;
        const y = pointerSession.lastY;
        let delta = 0;
        if (y < rect.top + edge) {
            delta = -Math.ceil((rect.top + edge - y) / 4);
        } else if (y > rect.bottom - edge) {
            delta = Math.ceil((y - rect.bottom + edge) / 4);
        }
        if (delta) {
            content.scrollTop += Math.max(-20, Math.min(20, delta));
            updateStickerReorder(pointerSession.lastX, y);
        }
        reorderFrame = requestAnimationFrame(runReorderAutoScroll);
    }

    function persistStickerOrder(packPath, orderedStickerPaths, onSuccess) {
        const update = getBridge()?.updateLocalStickerOrder;
        if (typeof update !== 'function') {
            setNotice('排序保存接口不可用（桥接未初始化，请确认 preload.js 已同步）', true);
            return;
        }
        Promise.resolve(update({
            packPath,
            orderedStickerPaths,
            accountUin: getAccountUin()
        }))
            .then(result => {
                if (result?.ok === true) {
                    if (!root.hidden) {
                        setNotice('排序已保存', false);
                    }
                    // 同步 store 与本地内存顺序，保证后续切分组/重开面板读到新顺序
                    if (result?.store?.status === 'success') {
                        store = result.store;
                        storeConfigKey = getStoreConfigKey();
                    }
                    try { applyLocalOrderToPack(orderedStickerPaths); } catch { /* ignore */ }
                    try { onSuccess?.(result); } catch { /* ignore */ }
                    // 不再整组重渲染（renderStore）：避免大分组刷新空白/丢滚动位置。
                    // 置顶/拖拽的 DOM 已在此处直接同步，保存失败则下方回滚到磁盘顺序。
                } else {
                    if (!root.hidden) {
                        setNotice('排序保存失败：' + (result?.msg || result?.reason || String(result || '')), true);
                    }
                    options.onError?.({ message: 'update order failed: ' + (result?.reason || '') });
                    loadStore(true, false); // 回滚显示到磁盘顺序，避免"显示顺序与保存不一致"
                }
            })
            .catch(error => {
                options.onError?.(error);
                if (!root.hidden) {
                    setNotice('排序保存异常：' + (error?.message || String(error)), true);
                }
                loadStore(true, false);
            });
    }

    // 把指定顺序同步到当前分组的本地内存列表（_lazyStickers / currentPack.stickers），不重建 DOM
    function applyLocalOrderToPack(orderedPaths) {
        const list = Array.isArray(orderedPaths) ? orderedPaths.map(p => String(p || '')) : [];
        if (!list.length) return;
        const byPath = new Map((_lazyStickers || []).map(s => [String(s?.path || ''), s]));
        const next = [];
        for (const p of list) {
            const s = byPath.get(p);
            if (s) next.push(s);
        }
        const seen = new Set(list);
        for (const s of _lazyStickers || []) {
            if (s && !seen.has(String(s?.path || ''))) next.push(s);
        }
        if (next.length) {
            _lazyStickers = next;
        }
        if (currentPack && Array.isArray(currentPack.stickers)) {
            const cpMap = new Map(currentPack.stickers.map(s => [String(s?.path || ''), s]));
            currentPack.stickers = list.map(p => cpMap.get(p)).filter(Boolean);
        }
    }

    // 重新计算当前网格的 padding-bottom 占位高度（删除/移动贴纸后收缩滚动条长度）
    function syncGridPlaceholder() {
        try {
            const grid = _currentGrid;
            if (!(grid instanceof HTMLElement)) return;
            const col = Number(grid.style.getPropertyValue('--qls-columns')) || 6;
            const firstSticker = grid.querySelector('.qls-sticker');
            const rowH = firstSticker instanceof HTMLElement && firstSticker.offsetWidth > 0
                ? firstSticker.offsetWidth + 7
                : (_lastRowH || 60);
            const cells = grid.children.length;
            const total = (_lazyStickers || []).length;
            const renderedRows = Math.ceil(cells / col);
            const totalRows = Math.ceil(total / col);
            grid.style.paddingBottom = `${Math.max(0, totalRows - renderedRows) * rowH}px`;
        } catch { /* ignore */ }
    }

    // 从当前视图局部移除一张贴纸（删除/移动到其他分组），并同步 store 引用与关键词索引。
    // 不做整组重渲染，避免大分组刷新空白/丢滚动位置。
    function removeStickerFromCurrentView(filePath, resultStore) {
        const grid = _currentGrid;
        if (grid instanceof HTMLElement) {
            try {
                const targetButton = grid.querySelector(`.qls-sticker[data-sticker-path="${CSS.escape(String(filePath || ''))}"]`);
                targetButton?.remove();
            } catch { /* ignore */ }
        }
        _lazyStickers = (_lazyStickers || []).filter(s => String(s?.path || '') !== String(filePath));
        if (currentPack && Array.isArray(currentPack.stickers)) {
            currentPack.stickers = currentPack.stickers.filter(s => String(s?.path || '') !== String(filePath));
            if (currentPack.count !== undefined) {
                currentPack.count = currentPack.stickers.length;
            }
        }
        if (resultStore?.status === 'success') {
            store = resultStore;
            storeConfigKey = getStoreConfigKey();
        }
        rebuildStickerKeywordIndex();
        syncGridPlaceholder();
        // 更新标题栏计数（删除后贴纸数量减少）
        try {
            const countEl = headerTitle?.querySelector('.qls-pack-count');
            if (countEl) countEl.textContent = String(_lazyStickers.length);
        } catch { /* ignore */ }
    }

    function finishStickerReorder(skipPersist = false) {
        const session = pointerSession;
        if (!session || session.mode !== 'reorder') {
            return;
        }
        if (reorderFrame) {
            cancelAnimationFrame(reorderFrame);
            reorderFrame = 0;
        }
        session.ghost?.remove();
        session.stickerButton?.removeAttribute('data-dragging');
        session.grid?.removeAttribute('data-dragging');
        if (session.targetPackButton instanceof Element) {
            session.targetPackButton.removeAttribute('data-drop-target');
            session.targetPackButton.removeAttribute('data-drop-label');
        }
        try {
            session.grid?.releasePointerCapture?.(session.pointerId);
        } catch {
        }
        if (skipPersist) return;
        const packPath = currentPack?.dirPath || '';
        const grid = session.grid;
        if (packPath && grid) {
            // 懒加载下 grid 可能只渲染了部分贴纸：
            // 已渲染的按 DOM 新顺序（拖拽调整过），未渲染的按原列表顺序接在后面，避免丢贴纸
            const domOrdered = Array.from(grid.querySelectorAll('.qls-sticker[data-sticker-path]'))
                .map(button => button.dataset.stickerPath)
                .filter(Boolean);
            const seen = new Set(domOrdered);
            const rest = Array.isArray(_lazyStickers) && _lazyStickers.length
                ? _lazyStickers.map(s => String(s.path || '')).filter(p => p && !seen.has(p))
                : [];
            const ordered = domOrdered.concat(rest);
            persistStickerOrder(packPath, ordered);
        }
    }

    function handlePanelPointerMove(event) {
        const session = pointerSession;
        if (!session || session.pointerId !== event.pointerId) {
            return;
        }
        const deltaX = event.clientX - session.startX;
        const deltaY = event.clientY - session.startY;
        if (session.mode === 'none' && Math.hypot(deltaX, deltaY) >= 5) {
            if (session.stickerButton && currentPack?.dirPath && currentPack.recent !== true) {
                startStickerReorder(event);
            } else if (session.inContent && !session.stickerButton) {
                startPanelScroll();
            } else if (!session.stickerButton) {
                session.mode = 'suppress';
                markSuppressNextClick();
            }
        }
        const scrollStep = session.mode === 'scroll' ? event.clientY - session.lastY : 0;
        session.lastX = event.clientX;
        session.lastY = event.clientY;
        if (session.mode === 'scroll') {
            if (content && scrollStep) {
                content.scrollTop -= scrollStep;
            }
            event.preventDefault();
        } else if (session.mode === 'reorder') {
            updateStickerReorder(event.clientX, event.clientY);
            event.preventDefault();
        }
    }

    function handlePanelPointerUp(event) {
        const session = pointerSession;
        if (!session || session.pointerId !== event.pointerId) {
            return;
        }
        if (session.mode === 'scroll' && content) {
            try {
                content.releasePointerCapture?.(event.pointerId);
            } catch {
            }
        }
        const stickerPath = session.stickerButton?.dataset?.stickerPath;
        const composer = findMessageComposer();
        const composerRect = composer ? composer.getBoundingClientRect() : null;
        const x = typeof event.clientX === 'number' ? event.clientX : -1;
        const y = typeof event.clientY === 'number' ? event.clientY : -1;
        const pointInComposerRect = composerRect
            ? x >= composerRect.left && x <= composerRect.right && y >= composerRect.top && y <= composerRect.bottom
            : false;
        const elementAtPoint = (typeof event.clientX === 'number' && typeof event.clientY === 'number')
            ? document.elementFromPoint(event.clientX, event.clientY)
            : (event.target instanceof Element ? event.target : null);
        const insideComposer = isInsideComposer(elementAtPoint) || (pointInComposerRect && isInsideComposer(composer));
        const movedOutside = session.mode === 'reorder'
            && root
            && !root.contains(elementAtPoint);
        const dragOutToComposer = session.mode === 'reorder'
            && Boolean(stickerPath)
            && movedOutside
            && insideComposer;
        // 跨分组移动：松手时悬停在某个分组按钮上 → 把贴纸移到该分组
        const targetPackButton = session.targetPackButton instanceof Element
            ? session.targetPackButton
            : null;
        const targetPackKey = targetPackButton?.dataset?.packKey || '';
        const targetPack = targetPackKey && Array.isArray(store?.stickerPacks)
            ? store.stickerPacks.find(pack => packIdentity(pack) === targetPackKey)
            : null;
        const shouldMoveToPack = session.mode === 'reorder'
            && Boolean(stickerPath)
            && targetPack
            && currentPack
            && targetPack.dirPath !== currentPack.dirPath;
        finishStickerReorder(Boolean(shouldMoveToPack));
        pointerSession = null;
        if (shouldMoveToPack && targetPack) {
            event.preventDefault?.();
            // 批量模式下拖拽已选中的贴纸 → 整组移动到目标分组
            if (_batchMode && _batchSelected.has(stickerPath)) {
                moveStickersToPack(selectedBatchPaths(), targetPack.dirPath);
            } else {
                moveStickerToPack(stickerPath, targetPack.dirPath);
            }
            return { movedOutside: true, dragOutToComposer: false, movedToPack: true };
        }
        if (dragOutToComposer) {
            event.preventDefault?.();
            console.debug('[QQNT-Toolbox] drag out drop to composer detected → activateSticker:', { stickerPath });
            setTimeout(() => activateSticker(stickerPath, event), 0);
        }
        return { movedOutside, dragOutToComposer };
    }

    function removeStickerFromRecent(stickerPath) {
        const remove = getBridge()?.removeLocalStickerFromRecent;
        const pack = currentPack;
        if (!pack || pack.recent !== true) {
            return;
        }
        if (typeof remove === 'function') {
            Promise.resolve(remove(stickerPath, getAccountUin()))
                .then(result => {
                    if (!root.hidden && result?.store?.status === 'success') {
                        renderStore(result.store, activePackKey);
                    } else if (!root.hidden) {
                        loadStore(true, false);
                    }
                })
                .catch(error => options.onError?.(error));
            return;
        }
        const store = getBridge()?.getLocalStickers;
        if (typeof store === 'function') {
            loadStore(true, false);
        }
    }

    function clearStickerBlobCache() {
        for (const [key, val] of _blobUrlCache) {
            try { if (val?.url) URL.revokeObjectURL(val.url); } catch {}
        }
        _blobUrlCache.clear();
        _preloadQueue.length = 0;
        _preloadActive = false;
        dlog('log', '贴纸 Blob 缓存已清理');
    }

    function openContextMenu(event, actions) {
        closeContextMenu();
        const menu = createElement('div', 'qls-sticker-menu');
        menu.setAttribute('role', 'menu');
        const list = Array.isArray(actions) ? actions : [];
        for (const action of list) {
            if (!action || typeof action.label !== 'string') continue;
            const run = typeof action.run === 'function' ? action.run
                : (typeof action.onClick === 'function' ? action.onClick : null);
            const item = createElement(
                'button',
                `qls-sticker-menu-item${action.danger ? ' qls-danger' : ''}`,
                action.label
            );
            item.type = 'button';
            item.setAttribute('role', 'menuitem');
            item.addEventListener('click', () => {
                closeContextMenu();
                try {
                    run?.();
                } catch (error) {
                    options.onError?.(error);
                }
            });
            menu.append(item);
        }
        const menuHeight = 40 + list.length * 32;
        menu.style.left = `${Math.max(8, Math.min(event.clientX || 0, window.innerWidth - 200))}px`;
        menu.style.top = `${Math.max(8, Math.min(event.clientY || 0, window.innerHeight - menuHeight - 8))}px`;
        document.body.append(menu);
        contextMenu = menu;
    }

    function reloadStickerThumbnail(button, filePath) {
        if (!button || !filePath) return;
        const media = button.querySelector('img, video');
        button.removeAttribute('data-error');
        button.removeAttribute('data-diagnostic');
        button.removeAttribute('data-loaded');
        if (media) {
            media.removeAttribute('data-load-failed');
            media.removeAttribute('data-load-failed-applied');
            media.removeAttribute('data-src-type');
            media.removeAttribute('data-retry-count');
            media.dataset.loadFailed = '';
            media.dataset.retryCount = '0';
            media.dataset.srcType = 'loading';
            _blobUrlCache.delete(filePath);
            media.removeAttribute('src');
            // 重新挂载一次性加载/失败监听：
            // createStickerPreview 里 button 的 load 监听是 once:true，首次加载时已被消费；
            // 若这里不重新挂载，重载成功后 button 不会被重新标 data-loaded，图标将永远透明（空气图标）
            const onReloadLoaded = () => {
                button.dataset.loaded = 'true';
                button.removeAttribute('data-error');
                button.removeAttribute('data-diagnostic');
            };
            const onReloadFailed = () => {
                button.removeAttribute('data-loaded');
                button.dataset.error = 'true';
            };
            media.addEventListener('load', onReloadLoaded, { once: true });
            media.addEventListener('error', onReloadFailed, { once: true });
            // 删除该图对应的磁盘缩略图 → 强制重新生成（修复坏图/丑图）
            // 删完后再走加载链，读取原图后 generateAndSaveThumbnail 会重建规范缩略图
            const bridge = getBridge();
            if (typeof bridge?.deleteLocalStickerThumbnail === 'function') {
                bridge.deleteLocalStickerThumbnail(filePath).catch(() => {});
            }
            // 复用 initPreviewSrc 的加载链：IPC 缩略图/原图 → blob；超时兜底协议 URL
            const originalUrl = localStickerFileUrl(filePath);
            const thumbUrl = getThumbnailUrl(filePath);
            initPreviewSrc(media, filePath, originalUrl, thumbUrl);
        }
    }

    // ===== 批量选取 =====
    function selectedBatchPaths() {
        return _batchOrder.filter(p => _batchSelected.has(p));
    }
    function updateBatchHighlights() {
        const buttons = content
            ? Array.from(content.querySelectorAll('.qls-sticker[data-sticker-path]'))
            : [];
        for (const btn of buttons) {
            const selected = _batchMode && _batchSelected.has(btn.dataset.stickerPath);
            if (selected) btn.setAttribute('data-selected', 'true');
            else btn.removeAttribute('data-selected');
        }
    }
    function updateBatchBar() {
        if (!_batchBar) return;
        const countEl = _batchBar.querySelector('[data-role="count"]');
        if (countEl) countEl.textContent = `已选 ${_batchSelected.size} 张`;
        const moveBtn = _batchBar.querySelector('[data-role="move"]');
        if (moveBtn) moveBtn.textContent = `移动到…（${_batchSelected.size}）`;
        _batchBar.style.display = _batchMode ? '' : 'none';
        const clearBtn = _batchBar.querySelector('[data-role="clear"]');
        if (clearBtn) clearBtn.style.display = _batchSelected.size > 0 ? '' : 'none';
    }
    function ensureBatchBar() {
        if (_batchBar || !content) return;
        const bar = document.createElement('div');
        bar.className = 'qls-batch-bar';
        bar.style.cssText = [
            'position:sticky',
            'top:0',
            'z-index:20',
            'display:flex',
            'align-items:center',
            'gap:8px',
            'padding:6px 10px',
            'border-bottom:1px solid var(--qls-border, rgba(127,127,127,.18))',
            'background:var(--qls-bg, #ffffff)',
            'color:var(--qls-text, #1f2329)',
            'font:12px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif'
        ].join(';');
        const count = document.createElement('span');
        count.dataset.role = 'count';
        count.style.cssText = 'font-weight:600;flex:none;';
        const selectAll = document.createElement('button');
        selectAll.type = 'button';
        selectAll.textContent = '全选';
        selectAll.style.cssText = 'height:24px;padding:0 10px;border:1px solid var(--qls-border, rgba(127,127,127,.18));border-radius:4px;background:transparent;color:inherit;cursor:pointer;';
        selectAll.addEventListener('click', () => {
            const showAll = _batchSelected.size === 0;
            _batchSelected.clear();
            _batchOrder = [];
            const buttons = content.querySelectorAll('.qls-sticker[data-sticker-path]');
            for (const btn of buttons) {
                const p = btn.dataset.stickerPath;
                if (p && !_batchSelected.has(p)) {
                    _batchSelected.add(p);
                    _batchOrder.push(p);
                }
            }
            updateBatchHighlights();
            updateBatchBar();
            if (!showAll && !_batchSelected.size) setNotice('已清空选择', false);
        });
        const move = document.createElement('button');
        move.type = 'button';
        move.dataset.role = 'move';
        move.textContent = '移动到…';
        move.style.cssText = 'height:24px;padding:0 10px;border:0;border-radius:4px;background:var(--qls-accent, #12b7f5);color:#fff;cursor:pointer;font-weight:500;';
        move.addEventListener('click', () => {
            const paths = selectedBatchPaths();
            if (!paths.length) {
                setNotice('请先选择要移动的贴纸', true);
                return;
            }
            openStickerMoveDialog(paths);
        });
        const clear = document.createElement('button');
        clear.type = 'button';
        clear.dataset.role = 'clear';
        clear.textContent = '清除选择';
        clear.style.cssText = 'height:24px;padding:0 10px;border:1px solid var(--qls-border, rgba(127,127,127,.18));border-radius:4px;background:transparent;color:inherit;cursor:pointer;';
        clear.addEventListener('click', () => {
            _batchSelected.clear();
            _batchOrder = [];
            updateBatchHighlights();
            updateBatchBar();
        });
        const cancel = document.createElement('button');
        cancel.type = 'button';
        cancel.textContent = '退出';
        cancel.style.cssText = 'height:24px;padding:0 10px;border:1px solid var(--qls-border, rgba(127,127,127,.18));border-radius:4px;background:transparent;color:inherit;cursor:pointer;';
        cancel.addEventListener('click', () => exitBatchMode());
        bar.append(count, selectAll, move, clear, cancel);
        content.prepend(bar);
        _batchBar = bar;
    }
    function enterBatchMode(initialPath) {
        if (!currentPack?.dirPath || currentPack.recent === true) {
            return;
        }
        _batchMode = true;
        _batchSelected.clear();
        _batchOrder = [];
        _batchRangeAnchor = '';
        if (initialPath) {
            _batchSelected.add(initialPath);
            _batchOrder.push(initialPath);
        }
        root.dataset.batchMode = 'true';
        ensureBatchBar();
        updateBatchHighlights();
        updateBatchBar();
        if (initialPath) setNotice('批量选取：点击贴纸可多选', false);
    }
    function exitBatchMode() {
        if (!_batchMode && !_batchSelected.size && !_batchBar) return;
        _batchMode = false;
        _batchSelected.clear();
        _batchOrder = [];
        _batchRangeAnchor = '';
        delete root.dataset.batchMode;
        updateBatchHighlights();
        if (_batchBar) {
            _batchBar.remove();
            _batchBar = null;
        }
        updateBatchBar();
    }
    function toggleBatchSelect(path) {
        if (!path) return;
        if (_batchSelected.has(path)) {
            _batchSelected.delete(path);
            _batchOrder = _batchOrder.filter(p => p !== path);
        } else {
            _batchSelected.add(path);
            _batchOrder.push(path);
        }
        updateBatchHighlights();
        updateBatchBar();
    }
    // SHIFT 范围选取：从锚点贴纸到目标贴纸，按当前 DOM 顺序整段加入选中（并集）
    function rangeSelectInBatch(targetPath) {
        if (!_batchMode || !targetPath) return;
        const grid = _currentGrid || (content ? content.querySelector('.qls-grid') : null);
        if (!grid) {
            toggleBatchSelect(targetPath);
            return;
        }
        const buttons = Array.from(grid.querySelectorAll('.qls-sticker[data-sticker-path]'));
        const paths = buttons.map(button => button.dataset.stickerPath);
        const toIdx = paths.indexOf(targetPath);
        if (toIdx < 0) {
            toggleBatchSelect(targetPath);
            return;
        }
        const fromIdx = _batchRangeAnchor ? paths.indexOf(_batchRangeAnchor) : -1;
        if (fromIdx < 0) {
            // 无锚点：本次点击作为锚点起点
            _batchRangeAnchor = targetPath;
            toggleBatchSelect(targetPath);
            return;
        }
        const start = Math.min(fromIdx, toIdx);
        const end = Math.max(fromIdx, toIdx);
        let added = 0;
        for (let i = start; i <= end; i += 1) {
            const p = buttons[i]?.dataset?.stickerPath;
            if (p && !_batchSelected.has(p)) {
                _batchSelected.add(p);
                _batchOrder.push(p);
                added += 1;
            }
        }
        updateBatchHighlights();
        updateBatchBar();
        if (added) setNotice(`已选中 ${_batchSelected.size} 张`, false);
    }
    function selectAllInPack() {
        if (!_batchMode) return;
        _batchSelected.clear();
        _batchOrder = [];
        const buttons = content ? content.querySelectorAll('.qls-sticker[data-sticker-path]') : [];
        for (const btn of buttons) {
            const p = btn.dataset.stickerPath;
            if (p && !_batchSelected.has(p)) {
                _batchSelected.add(p);
                _batchOrder.push(p);
            }
        }
        updateBatchHighlights();
        updateBatchBar();
        setNotice(`已全选 ${_batchSelected.size} 张`, false);
    }
    // 批量移动到目标分组：逐张调用桥接，成功后局部移出当前视图（保留滚动位置）
    function moveStickersToPack(paths, targetPackPath) {
        const list = Array.from(paths || []).filter(Boolean);
        if (!list.length || !targetPackPath) return;
        const move = getBridge()?.moveLocalStickerToPack;
        if (typeof move !== 'function') {
            setNotice('跨分组移动接口不可用（桥接未初始化）', true);
            return;
        }
        const sourcePackPath = currentPack?.dirPath || '';
        const errors = [];
        let index = 0;
        const runNext = () => {
            if (index >= list.length) {
                if (errors.length) {
                    setNotice(`移动完成（${list.length - errors.length}/${list.length} 成功），${errors.length} 张失败`, true);
                } else {
                    setNotice('已移动到目标分组', false);
                }
                if (_batchMode) exitBatchMode();
                if (list.some(p => !errors.includes(p))) {
                    if (errors.length) loadStore(true, false);
                }
                return;
            }
            const currentPath = list[index];
            index += 1;
            Promise.resolve(move({
                packPath: sourcePackPath,
                stickerPath: currentPath,
                targetPackPath,
                accountUin: getAccountUin()
            }))
                .then(result => {
                    if (result?.ok === true) {
                        try { removeStickerFromCurrentView(currentPath, result.store); } catch { /* ignore */ }
                    } else {
                        errors.push(currentPath);
                    }
                    runNext();
                })
                .catch(err => {
                    errors.push(currentPath);
                    runNext();
                });
        };
        runNext();
    }

    function showStickerContextMenu(event, stickerButton, stickerPath) {
        const actions = [];
        const isRecent = currentPack?.recent === true;
        const hasError = stickerButton.hasAttribute('data-error');
        const isLoaded = stickerButton.hasAttribute('data-loaded');
        // 有错误 / 未加载完成 时始终显示"重新加载缩略图"；
        // 若配置开启"始终显示重新加载"，则正常图标也显示（默认关闭，用于排查）
        const alwaysReload = getConfig().alwaysShowReloadOption === true;
        if (hasError || !isLoaded || alwaysReload) {
            actions.push({
                label: '重新加载缩略图',
                run: () => reloadStickerThumbnail(stickerButton, stickerPath)
            });
        }
        if (currentPack?.dirPath && !isRecent) {
            actions.push({
                label: _batchMode && _batchSelected.has(stickerPath) && _batchSelected.size > 1
                    ? `移至最前（${_batchSelected.size}）`
                    : '移至最前',
                run: () => {
                    if (_batchMode && _batchSelected.has(stickerPath)) {
                        moveStickersToFront(selectedBatchPaths());
                    } else {
                        moveStickerToFront(stickerPath);
                    }
                }
            });
            actions.push({
                label: '修改备注',
                run: () => renameStickerFromMenu(stickerPath)
            });
            actions.push({
                label: '打开文件所在目录',
                run: () => openStickerFileDirectory(stickerPath)
            });
            actions.push({
                label: '批量选取',
                run: () => enterBatchMode(stickerPath)
            });
            actions.push({
                label: '移动到…',
                run: () => openStickerMoveDialog(stickerPath)
            });
        }
        if (isRecent) {
            actions.push({
                label: '从最近移除',
                danger: true,
                run: () => removeStickerFromRecent(stickerPath)
            });
        } else {
            actions.push({
                label: '删除贴纸',
                danger: true,
                run: () => deleteStickerFromMenu(stickerPath)
            });
        }
        openContextMenu(event, actions);
    }

    function handlePanelContextMenu(event) {
        if (!root?.contains?.(event.target)) {
            return;
        }
        const stickerButton = event.target.closest?.('.qls-sticker[data-sticker-path]');
        consumeEvent(event);
        if (stickerButton && root.contains(stickerButton)) {
            showStickerContextMenu(event, stickerButton, stickerButton.dataset.stickerPath);
            return;
        }
        // 批量选取模式下，空白处右击：全选 / 退出
        if (_batchMode) {
            openContextMenu(event, [
                {
                    label: '全选当前分组',
                    run: () => selectAllInPack()
                },
                {
                    label: '退出批量选取',
                    run: () => exitBatchMode()
                }
            ]);
            return;
        }
        if (currentPack?.recent === true) {
            openContextMenu(event, [{
                label: '清空最近表情',
                danger: true,
                run: async () => {
                    const list = content.querySelector('.qls-grid');
                    if (list) {
                        list.dataset.busy = 'true';
                    }
                    try {
                        const uin = options.getAccountUin?.() || '';
                        console.debug('[QQNT-Toolbox] clearRecentSticker request (uin):', uin || '(空)');
                        const bridge = options.getBridge?.();
                        const result = await bridge?.clearLocalStickerRecent?.(uin);
                        console.debug('[QQNT-Toolbox] clearRecentSticker result:', result || null);
                        if (result?.ok === true) {
                            setNotice('已清空最近表情', false);
                            if (result?.store?.status === 'success') {
                                renderStore(result.store, activePackKey);
                            }
                            await loadStore(true, false);
                        } else {
                            const reasonCode = [
                                result?.reason,
                                result?.detail ? `(${result.detail})` : '',
                                result?.code ? `[${result.code}]` : ''
                            ].filter(Boolean).join(' ') || '未知错误';
                            const debug = result?.debug;
                            if (debug) {
                                console.warn('[QQNT-Toolbox] 清空最近失败 debug:', debug);
                            }
                            setNotice(`清空最近表情失败：${reasonCode}`, true);
                        }
                    } catch (error) {
                        console.warn('[QQNT-Toolbox] clearRecentSticker exception:', error?.message || error);
                        options.onError?.(error);
                        setNotice('清空最近表情异常：' + (error?.message || String(error)), true);
                    } finally {
                        if (list) {
                            delete list.dataset.busy;
                        }
                    }
                }
            }]);
            return;
        }
        const actions = [];
        actions.push({
            label: '清理缓存内存',
            run: () => {
                clearStickerBlobCache();
                loadStore(true, false);
                setNotice('缓存已清理', false);
            }
        });
        openContextMenu(event, actions);
    }

    function moveStickerToFront(stickerPath) {
        const pack = currentPack;
        if (!pack?.dirPath || !Array.isArray(pack.stickers)) {
            return;
        }
        const ordered = [
            stickerPath,
            ...pack.stickers.map(sticker => sticker.path).filter(path => path !== stickerPath)
        ];
        // 直接移动该贴纸 DOM 到网格最前（不整组重渲染，避免大分组刷新空白/丢滚动位置），
        // 保存成功后内存顺序也会同步；失败时 persistStickerOrder 会回滚到磁盘顺序
        const grid = _currentGrid;
        if (grid instanceof HTMLElement) {
            try {
                const targetButton = grid.querySelector(`.qls-sticker[data-sticker-path="${CSS.escape(stickerPath)}"]`);
                if (targetButton) {
                    grid.insertBefore(targetButton, grid.firstElementChild);
                }
            } catch { /* ignore */ }
        }
        persistStickerOrder(pack.dirPath, ordered);
    }

    // 批量"移至最前"：把选中的贴纸（按当前 DOM 顺序）整体移到网格最前
    function moveStickersToFront(paths) {
        const pack = currentPack;
        const list = Array.from(paths || []).filter(Boolean);
        if (!pack?.dirPath || !Array.isArray(pack.stickers) || !list.length) {
            return;
        }
        const listed = new Set(list);
        let ordered = [];
        const grid = _currentGrid;
        if (grid instanceof HTMLElement) {
            const gridButtons = Array.from(grid.querySelectorAll('.qls-sticker[data-sticker-path]'));
            const selectedInDom = gridButtons
                .map(button => button.dataset.stickerPath)
                .filter(path => listed.has(path));
            const movedSet = new Set(selectedInDom);
            ordered = [
                ...selectedInDom,
                ...pack.stickers.map(sticker => sticker.path).filter(path => !movedSet.has(path))
            ];
            // DOM：按顺序整体前移（逆序逐个 insertBefore(first) 保持原顺序）
            const selectedButtons = gridButtons.filter(button => listed.has(button.dataset.stickerPath));
            for (let i = selectedButtons.length - 1; i >= 0; i -= 1) {
                grid.insertBefore(selectedButtons[i], grid.firstElementChild);
            }
        } else {
            ordered = [
                ...list,
                ...pack.stickers.map(sticker => sticker.path).filter(path => !listed.has(path))
            ];
        }
        persistStickerOrder(pack.dirPath, ordered);
    }

    function openStickerFileDirectory(stickerPath) {
        if (!stickerPath) return;
        Promise.resolve(getBridge()?.openLocalStickerFileDirectory?.(stickerPath))
            .then(result => {
                if (result?.ok === false) {
                    setNotice(result.msg || '无法打开文件所在目录', true);
                }
            })
            .catch(error => options.onError?.(error));
    }

    function moveStickerToPack(stickerPath, targetPackPath) {
        if (!stickerPath || !targetPackPath) return;
        const move = getBridge()?.moveLocalStickerToPack;
        if (typeof move !== 'function') {
            setNotice('跨分组移动接口不可用（桥接未初始化，请确认 preload.js 已同步）', true);
            return;
        }
        Promise.resolve(move({
            packPath: currentPack?.dirPath || '',
            stickerPath,
            targetPackPath,
            accountUin: getAccountUin()
        }))
            .then(result => {
                if (result?.ok === true) {
                    setNotice('已移动到目标分组', false);
                    if (result?.store?.status === 'success') {
                        // 局部移除该贴纸（DOM + 内存 + store 引用），不做整组重渲染，
                        // 避免大分组移动后刷新空白/丢滚动位置
                        try { removeStickerFromCurrentView(stickerPath, result.store); } catch { /* ignore */ }
                    } else {
                        loadStore(true, false);
                    }
                } else {
                    setNotice('移动失败：' + (result?.msg || result?.reason || String(result || '')), true);
                    options.onError?.({ message: 'move sticker to pack failed: ' + (result?.reason || '') });
                    loadStore(true, false);
                }
            })
            .catch(error => {
                options.onError?.(error);
                setNotice('移动异常：' + (error?.message || String(error)), true);
                loadStore(true, false);
            });
    }

    function openStickerRenameDialog(currentLabel, onConfirm, onCancel) {
        const layer = document.createElement('div');
        layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.4);display:grid;place-items:center;font:13px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;';
        const themeBg = 'var(--bg_top_light, var(--background-05, #ffffff))';
        const themeFg = 'var(--text-primary, var(--text-01, #1f2329))';
        const themeMuted = 'var(--text-secondary, #8a8f99)';
        const themeBorder = 'var(--border-level-1-color, rgba(127,127,127,.18))';
        const dialog = document.createElement('div');
        dialog.style.cssText = `width:min(360px,calc(100vw - 32px));padding:18px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:8px;background:${themeBg};color:${themeFg};box-shadow:0 14px 42px rgba(0,0,0,.24);`;
        dialog.innerHTML = `
            <div style="font-weight:600;margin-bottom:10px;">修改贴纸备注</div>
            <div style="font-size:12px;color:${themeMuted};margin-bottom:6px;">留空将恢复为文件名</div>
            <input type="text" data-role="input" placeholder="请输入备注名" style="width:100%;height:32px;padding:0 10px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:4px;background:transparent;color:inherit;font:inherit;outline:none;">
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:16px;">
                <button type="button" data-role="cancel" style="height:28px;padding:0 12px;border:1px solid ${themeBorder};border-radius:4px;background:transparent;color:inherit;cursor:pointer;">取消</button>
                <button type="button" data-role="confirm" style="height:28px;padding:0 14px;border:0;border-radius:4px;background:var(--brand_theme, #12b7f5);color:#fff;cursor:pointer;font-weight:500;">确定</button>
            </div>
        `;
        layer.appendChild(dialog);
        document.body.appendChild(layer);
        const input = dialog.querySelector('input[data-role="input"]');
        input.value = currentLabel || '';
        setTimeout(() => input.focus(), 0);
        input.setSelectionRange(0, input.value.length);
        const close = () => layer.remove();
        dialog.querySelector('[data-role="cancel"]').addEventListener('click', () => {
            close();
            onCancel?.();
        });
        layer.addEventListener('click', e => {
            if (e.target === layer) {
                close();
                onCancel?.();
            }
        });
        dialog.querySelector('[data-role="confirm"]').addEventListener('click', () => {
            const value = String(input.value || '');
            close();
            onConfirm?.(value);
        });
        input.addEventListener('keydown', e => {
            if (e.key === 'Enter') {
                const value = String(input.value || '');
                close();
                onConfirm?.(value);
            } else if (e.key === 'Escape') {
                close();
                onCancel?.();
            }
        });
    }

    // 弹出"移动到分组"选择对话框：列出除当前分组外的所有分组，点击即移动（支持单张/批量）
    function openStickerMoveDialog(stickerPathOrPaths) {
        const paths = Array.isArray(stickerPathOrPaths)
            ? stickerPathOrPaths.filter(Boolean)
            : (stickerPathOrPaths ? [stickerPathOrPaths] : []);
        if (!paths.length) return;
        const batch = paths.length > 1;
        const sourcePack = currentPack;
        const packs = Array.isArray(store?.stickerPacks) ? store.stickerPacks : [];
        const candidates = packs.filter(pack =>
            pack.recent !== true
            && pack.dirPath
            && (!sourcePack?.dirPath || pack.dirPath !== sourcePack.dirPath)
        );
        if (!candidates.length) {
            setNotice('没有可移动到的其他分组', true);
            return;
        }
        const layer = document.createElement('div');
        layer.className = 'qls-dialog-layer qls-move-layer';
        layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.4);display:grid;place-items:center;font:13px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;';
        // 从面板 root 读出真实主题色值（跟随系统深浅），用具体色值设置，彻底避免 CSS 变量 fallback 成白色
        let themeBg = '#ffffff';
        let themeFg = '#1f2329';
        let themeMuted = '#8a8f99';
        let themeBorder = 'rgba(127,127,127,.18)';
        let themeAccent = '#12b7f5';
        try {
            if (root && root.isConnected) {
                const computed = getComputedStyle(root);
                const getVar = (name, fallback) => {
                    const value = computed.getPropertyValue(name).trim();
                    return value || fallback;
                };
                themeBg = getVar('--qls-bg', themeBg);
                themeFg = getVar('--qls-text', themeFg);
                themeMuted = getVar('--qls-muted', themeMuted);
                themeBorder = getVar('--qls-border', themeBorder);
                themeAccent = getVar('--qls-accent', themeAccent);
            }
        } catch { /* ignore */ }
        const dialog = document.createElement('div');
        dialog.style.cssText = `width:min(340px,calc(100vw - 32px));padding:18px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:8px;background:${themeBg};color:${themeFg};box-shadow:0 14px 42px rgba(0,0,0,.24);max-height:70vh;display:flex;flex-direction:column;`;
        dialog.innerHTML = `
            <div style="font-weight:600;margin-bottom:10px;">移动到分组${batch ? `（${paths.length} 张）` : ''}</div>
            <div style="font-size:12px;color:${themeMuted};margin-bottom:8px;">选择目标分组（原备注将保留）</div>
            <div data-role="list" style="overflow-y:auto;flex:1;min-height:0;display:flex;flex-direction:column;gap:2px;"></div>
            <div style="display:flex;justify-content:flex-end;gap:8px;margin-top:14px;">
                <button type="button" data-role="cancel" style="height:28px;padding:0 12px;border:1px solid ${themeBorder};border-radius:4px;background:${themeBg};color:${themeFg};cursor:pointer;">取消</button>
            </div>
        `;
        layer.appendChild(dialog);
        // 挂到面板 root 内（跟随主题），失败才退回 body
        const mountTarget = root?.isConnected ? root : document.body;
        mountTarget.appendChild(layer);
        const list = dialog.querySelector('[data-role="list"]');
        for (const pack of candidates) {
            const item = createElement('button', 'qls-move-pack-item');
            item.type = 'button';
            item.style.cssText = `display:flex;align-items:center;gap:8px;width:100%;height:34px;padding:0 10px;border:0;border-radius:5px;background:${themeBg};color:${themeFg};cursor:pointer;text-align:left;`;
            item.textContent = pack.label || '\u672a\u547d\u540d\u5206\u7ec4';
            item.title = pack.dirPath;
            // hover 选中感知：青蓝色（跟随主题 accent）；离开恢复弹窗背景色（跟随系统，不白）
            item.addEventListener('mouseenter', () => {
                item.style.background = themeAccent;
                item.style.color = '#ffffff';
            });
            item.addEventListener('mouseleave', () => {
                item.style.background = themeBg;
                item.style.color = themeFg;
            });
            item.addEventListener('click', () => {
                layer.remove();
                moveStickersToPack(paths, pack.dirPath);
            });
            list.append(item);
        }
        const close = () => layer.remove();
        dialog.querySelector('[data-role="cancel"]').addEventListener('click', close);
        layer.addEventListener('click', e => { if (e.target === layer) close(); });
        layer.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }, true);
        setTimeout(() => layer.focus(), 0);
    }

    function renameStickerFromMenu(stickerPath) {
        const pack = currentPack;
        const sticker = pack?.stickers?.find(value => value.path === stickerPath);
        if (!pack?.dirPath) {
            return;
        }
        const rename = getBridge()?.renameLocalSticker;
        if (typeof rename !== 'function') {
            setNotice('备注接口不可用', true);
            return;
        }
        openStickerRenameDialog(
            sticker?.label || '',
            label => {
                Promise.resolve(rename({
                    packPath: pack.dirPath,
                    stickerPath,
                    label: String(label || '').trim(),
                    accountUin: getAccountUin()
                }))
                    .then(result => {
                        let updated = false;
                        if (!root.hidden && result?.store?.status === 'success') {
                            renderStore(result.store, activePackKey);
                            updated = true;
                        }
                        if (!updated) {
                            // 即使主刷新未生效，也强制重建索引（保证备注打字可以命中）
                            rebuildStickerKeywordIndex();
                        }
                        if (result?.ok !== true && !root.hidden) {
                            setNotice(result?.msg || result?.reason || '备注修改失败', true);
                        } else if (result?.ok === true && !root.hidden) {
                            setNotice('备注已更新', false);
                        }
                    })
                    .catch(error => {
                        options.onError?.(error);
                        rebuildStickerKeywordIndex();
                    });
            }
        );
    }

    function deleteStickerFromMenu(stickerPath) {
        const sticker = currentPack?.stickers?.find(value => value.path === stickerPath);
        if (!window.confirm(
            `\u786e\u5b9a\u4ece\u78c1\u76d8\u5220\u9664\u8d34\u7eb8\u201c${sticker?.label || ''}\u201d\u5417\uff1f`
        )) {
            return;
        }
        const remove = getBridge()?.deleteLocalSticker;
        if (typeof remove !== 'function') {
            setNotice('\u5220\u9664\u63a5\u53e3\u4e0d\u53ef\u7528', true);
            return;
        }
        Promise.resolve(remove(stickerPath, getAccountUin()))
            .then(result => {
                if (!root.hidden && result?.store?.status === 'success') {
                    // 局部移除该贴纸（DOM + 内存 + store 引用），不做整组重渲染，
                    // 避免大分组删除后刷新空白/丢滚动位置
                    try { removeStickerFromCurrentView(stickerPath, result.store); } catch { /* ignore */ }
                } else if (result?.ok === false && !root.hidden) {
                    setNotice('删除失败：' + (result?.msg || result?.reason || ''), true);
                }
            })
            .catch(error => options.onError?.(error));
    }

    function ensurePanel() {
        if (root?.isConnected) {
            return root;
        }
        ensureStyle();
        root = createElement('section', 'qls-panel');
        root.id = PANEL_ID;
        root.hidden = true;
        root.style.position = 'fixed';
        root.style.visibility = 'hidden';
        root.setAttribute('role', 'dialog');
        root.setAttribute('aria-label', '\u672c\u5730\u8d34\u7eb8');

        const header = createElement('header', 'qls-header');
        headerTitle = createElement('div', 'qls-title', '\u672c\u5730\u8d34\u7eb8');
        header.append(headerTitle);
        content = createElement('div', 'qls-content qqnt-toolbox-scrollable');
        packBar = createElement('footer', 'qls-bar');
        packBar.append(createElement('div', 'qls-pack-list'));
        const actions = createElement('div', 'qls-actions');
        const refresh = createIconButton('qls-tool', '\u5237\u65b0\u8d34\u7eb8', [
            'M20 11a8.1 8.1 0 0 0-15.5-2M4 4v5h5',
            'M4 13a8.1 8.1 0 0 0 15.5 2M20 20v-5h-5'
        ]);
        refresh.dataset.action = 'refresh';
        const folder = createIconButton('qls-tool', '\u6253\u5f00\u8d34\u7eb8\u76ee\u5f55', [
            'M3.5 6.5A1.5 1.5 0 0 1 5 5h5l2 2h7A1.5 1.5 0 0 1 20.5 8.5v9A1.5 1.5 0 0 1 19 19H5a1.5 1.5 0 0 1-1.5-1.5v-11Z'
        ]);
        folder.dataset.action = 'open-directory';
        actions.append(refresh, folder);
        // 诊断按钮
        const diag = createIconButton('qls-tool', '导出诊断日志', [
            'M12 2L2 7l10 5 10-5-10-5zM2 17l10 5 10-5M2 12l10 5 10-5'
        ]);
        diag.dataset.action = 'export-diagnostic';
        diag.style.display = 'none'; // 默认隐藏，右键刷新按钮显示
        actions.append(diag);
        packBar.append(actions);
        root.append(header, content, packBar);
        root.addEventListener('click', handlePanelClick);
        root.addEventListener('contextmenu', handlePanelContextMenu, true);
        root.addEventListener('pointerdown', handlePanelPointerDown, true);
        root.addEventListener('pointermove', handlePanelPointerMove, true);
        document.addEventListener('pointerup', handlePanelPointerUp, true);
        document.addEventListener('pointercancel', handlePanelPointerUp, true);
        // ⚠ 注意：以下 6 个全局监听器已移动到 install() 函数中（提前注册，不依赖打开面板）
        // document.addEventListener('input', handleComposerInput, true);
        // document.addEventListener('compositionupdate', handleComposerComposition, true);
        // document.addEventListener('compositionend', handleComposerInput, true);
        // document.addEventListener('keydown', handleComposerKeydown, true);
        // document.addEventListener('click', closeSuggestionPopup, true);
        // document.addEventListener('contextmenu', handleChatMessageImageContextMenu, true);
        try {
            window.__qqnt_toolbox_openAddToSticker = function openAddToStickerFromNativeMenu(payload) {
                if (!payload || typeof payload !== 'object') return false;
                try {
                    const srcUrl = String(payload.srcUrl || '').trim();
                    if (!srcUrl) return false;
                    if (typeof normalizeImageSrcFromAnyUrl !== 'function') {
                        console.warn('[QQNT-Toolbox]  normalizeImageSrcFromAnyUrl 尚未就绪');
                        return false;
                    }
                    const info = normalizeImageSrcFromAnyUrl(srcUrl);
                    if (!info) return false;
                    if (typeof openAddToStickerDialog === 'function') openAddToStickerDialog(info);
                    return true;
                } catch (e) {
                    console.warn('[QQNT-Toolbox] __qqnt_toolbox_openAddToSticker 异常:', e?.message || e);
                    return 'ERR:' + String(e && e.message || e);
                }
            };
            // 浮动小按钮：Electron 原生菜单与 QQ DOM 自定义菜单冲突（遮挡），所以此处不 popup 原生菜单，
            // 而是在鼠标 (x, y) 附近画一个高 z-index 的浮动按钮“✙ 添加到本地贴纸”，5s 后自动消失。
            let floatingAddEl = null;
            let floatingAddHideTimer = 0;
            window.__qqnt_toolbox_showStickerAddFloatingButton = function showStickerAddFloatingButton(payload) {
                try {
                    if (!payload || typeof payload !== 'object') return false;
                    const srcUrl = String(payload.srcUrl || '').trim();
                    if (!srcUrl) return false;
                    // 先移除旧的，避免同一位置重叠
                    if (floatingAddEl && floatingAddEl.parentNode) {
                        try { floatingAddEl.parentNode.removeChild(floatingAddEl); } catch {}
                    }
                    if (floatingAddHideTimer) { try { clearTimeout(floatingAddHideTimer); } catch {}; floatingAddHideTimer = 0; }
                    const button = document.createElement('button');
                    button.type = 'button';
                    button.className = 'qls-sticker-add-floating';
                    button.setAttribute('role', 'button');
                    button.setAttribute('aria-label', '添加到本地贴纸');
                    const icon = document.createElement('span');
                    icon.className = 'qls-sticker-add-floating-icon';
                    icon.textContent = '✙';
                    icon.setAttribute('aria-hidden', 'true');
                    const label = document.createElement('span');
                    label.textContent = '添加到本地贴纸';
                    button.append(icon, label);
                    // 初始定位
                    const viewW = window.innerWidth || document.documentElement.clientWidth || 800;
                    const viewH = window.innerHeight || document.documentElement.clientHeight || 600;
                    let x = Number(payload.x || 0);
                    let y = Number(payload.y || 0);
                    if (!x && !y) {
                        x = Math.max(20, Math.round(viewW / 2 - 80));
                        y = Math.max(20, Math.round(viewH / 2 - 30));
                    }
                    // 估算尺寸（先挂上去再测量），再根据边界调整
                    button.style.top = '0px';
                    button.style.left = '0px';
                    document.body.appendChild(button);
                    const rect = button.getBoundingClientRect();
                    const bw = rect.width || 150;
                    const bh = rect.height || 36;
                    let left = Math.min(Math.max(12, x + 18), Math.max(12, viewW - bw - 12));
                    let top = Math.min(Math.max(12, y - bh - 10), Math.max(12, viewH - bh - 12));
                    button.style.left = `${Math.round(left)}px`;
                    button.style.top = `${Math.round(top)}px`;
                    // 点击后：立即开“添加到贴纸”对话框
                    const handleTrigger = (ev) => {
                        ev.preventDefault();
                        ev.stopPropagation();
                        try {
                            if (typeof normalizeImageSrcFromAnyUrl !== 'function') {
                                setNotice('本地贴纸面板尚未初始化完成', true);
                                dismiss();
                                return;
                            }
                            const info = normalizeImageSrcFromAnyUrl(srcUrl);
                            if (info && typeof openAddToStickerDialog === 'function') openAddToStickerDialog(info);
                        } catch (e) {
                            console.warn('[QQNT-Toolbox] openAddToStickerDialog 异常:', e?.message || e);
                            setNotice('打开“添加到本地贴纸”失败：' + (e?.message || String(e)), true);
                        }
                        dismiss();
                    };
                    button.addEventListener('click', handleTrigger, true);
                    button.addEventListener('contextmenu', (e) => { e.preventDefault(); e.stopPropagation(); }, true);
                    const dismiss = () => {
                        if (floatingAddHideTimer) { try { clearTimeout(floatingAddHideTimer); } catch {}; floatingAddHideTimer = 0; }
                        if (!button.parentNode) return;
                        try {
                            button.setAttribute('data-leaving', 'true');
                            button.removeAttribute('data-visible');
                            setTimeout(() => { try { button.parentNode && button.parentNode.removeChild(button); } catch {}; }, 200);
                            if (floatingAddEl === button) floatingAddEl = null;
                        } catch { /* ignore */ }
                    };
                    // 点击页面任何位置、滚动、ESC 都立即关闭
                    window.addEventListener('mousedown', dismiss, { once: true, capture: true });
                    window.addEventListener('scroll', dismiss, { once: true, capture: true });
                    window.addEventListener('resize', dismiss, { once: true, capture: true });
                    window.addEventListener('keydown', (e) => { if (e.key === 'Escape') dismiss(); }, { once: true, capture: true });
                    floatingAddEl = button;
                    // 下一帧显示 → 触发过渡动画
                    requestAnimationFrame(() => {
                        try { button.setAttribute('data-visible', 'true'); } catch {}
                    });
                    floatingAddHideTimer = setTimeout(dismiss, 5000);
                    return true;
                } catch (e) {
                    console.warn('[QQNT-Toolbox] showStickerAddFloatingButton 异常:', e?.message || e);
                    return 'ERR:' + String((e && e.message) || e);
                }
            };
            window.__qqnt_toolbox_showStickerAddHint = function showStickerAddHint(payload) {
                try {
                    // 面板尚未加载时的兜底：先打开一次本地贴纸面板（加载完后再弹按钮）
                    const btn = document.getElementById('qqnt-toolbox-local-sticker-btn');
                    if (btn instanceof Element) {
                        btn.click();
                        setTimeout(() => {
                            if (typeof window.__qqnt_toolbox_showStickerAddFloatingButton === 'function') {
                                window.__qqnt_toolbox_showStickerAddFloatingButton(payload);
                            } else {
                                setNotice('请先打开一次本地贴纸面板，再在聊天图片上右键选择添加', true);
                            }
                        }, 500);
                        return true;
                    }
                    setNotice('请先打开一次本地贴纸面板，再在聊天图片上右键选择添加', true);
                    return 'NO_BTN';
                } catch (e) {
                    return 'ERR:' + String((e && e.message) || e);
                }
            };
        } catch (e) { /* ignore */ }
        document.body.append(root);
        return root;
    }

    function normalizeImageSrcFromAnyUrl(rawSrc) {
        try {
            const src = String(rawSrc || '').trim();
            if (!src) return null;
            const lower = src.toLowerCase();
            if (lower.startsWith('file:')) {
                try {
                    let decoded = decodeURIComponent(src.replace(/^file:[\\/]{2,}/i, ''));
                    if (/^\/[a-zA-Z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
                    return { imagePath: decoded, imageUrl: '', fileHint: '' };
                } catch {
                    return { imagePath: '', imageUrl: src, fileHint: '' };
                }
            }
            if (lower.startsWith('data:')) {
                return { imagePath: '', imageUrl: src, fileHint: '' };
            }
            if (/^[a-zA-Z]:[\\/]/.test(src) || lower.startsWith('/')) {
                return { imagePath: src, imageUrl: '', fileHint: '' };
            }
            return { imagePath: '', imageUrl: src, fileHint: '' };
        } catch (e) {
            console.warn('[QQNT-Toolbox] normalizeImageSrcFromAnyUrl 异常:', e?.message || e);
            return null;
        }
    }

    function extractImageSourceFromElement(target) {
        if (!(target instanceof Element)) return null;
        let img = null;
        let searchTarget = target;
        // 遍历 Shadow DOM 和常规 DOM 查找图片元素
        for (let depth = 0; depth < 3; depth++) {
            if (searchTarget.tagName === 'IMG') {
                img = searchTarget;
                break;
            }
            img = searchTarget.querySelector?.('img');
            if (img) break;
            // 检查 Shadow Root
            if (searchTarget.shadowRoot) {
                img = searchTarget.shadowRoot.querySelector?.('img');
                if (img) break;
            }
            const parent = searchTarget.parentElement;
            if (!parent || parent === document.body) break;
            searchTarget = parent;
        }
        if (!img || !(img instanceof HTMLImageElement)) {
            // 也检查是否有 data-* 属性包含图片信息的元素
            const dataEl = target.closest?.('[data-image-url], [data-local-path], [data-sticker-path], [src*="chat-image"]');
            if (dataEl) {
                const dataUrl = dataEl.getAttribute('data-image-url') || dataEl.getAttribute('data-local-path') || dataEl.getAttribute('data-sticker-path') || '';
                if (dataUrl) {
                    return normalizeImageSrcFromAnyUrl(dataUrl);
                }
            }
            return null;
        }
        const getAttr = (name, el = img) => String(el.getAttribute(name) || el[name] || '').trim();
        // 检查图片本身及父元素上的各种本地路径属性
        const localPath = getAttr('data-local-path')
            || getAttr('data-sticker-path')
            || getAttr('data-url')
            || getAttr('data-original')
            || getAttr('data-src')
            || getAttr('data-file-path')
            || getAttr('data-path')
            || getAttr('data-md5')
            || getAttr('localpath', img.parentElement)
            || getAttr('path', img.parentElement)
            || getAttr('src-path', img.parentElement)
            || getAttr('data-path', img.parentElement)
            || getAttr('data-sticker-path', img.parentElement)
            || getAttr('data-image-path', img.parentElement)
            || getAttr('data-original', img.parentElement)
            || getAttr('data-src', img.parentElement)
            || getAttr('data-file-path', img.parentElement)
            || getAttr('data-md5', img.parentElement);
        if (localPath && !/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(localPath)) {
            return { imagePath: localPath, imageUrl: '', fileHint: '' };
        }
        // data-path 也可能是 appimg:// 原图路径 → 直接解码当本地路径（原始属性不受 currentSrc 规范化影响）
        if (/^appimg:\/\//i.test(localPath)) {
            try {
                const prefixIdx = localPath.indexOf('appimg://');
                const raw = prefixIdx >= 0 ? localPath.slice(prefixIdx + 'appimg://'.length) : localPath;
                const decoded = decodeURIComponent(raw);
                const candidate = decoded.replace(/\//g, '\\');
                if (/^[a-zA-Z]:\\/.test(candidate)) {
                    return { imagePath: normalizeToOriginal(candidate), imageUrl: '', fileHint: '' };
                }
            } catch { /* ignore */ }
        }
        const src = String(img.getAttribute('src') || img.currentSrc || img.src || '').trim();
        if (!src) return null;
        if (/^file:[\\/]{2,}/i.test(src)) {
            try {
                let decoded = decodeURIComponent(src.replace(/^file:[\\/]{2,}/i, ''));
                if (/^\/[a-zA-Z]:[\\/]/.test(decoded)) decoded = decoded.slice(1);
                return { imagePath: decoded, imageUrl: '', fileHint: '' };
            } catch {
            }
        }
        // appimg://<urlencoded 本地路径> ：QQ 的图片内部协议，解码后就是磁盘路径。
        // 用 indexOf+slice 精确去前缀（不能用 replace(/^appimg:\/\/+/i)，贪婪会吞掉
        // "//M:" 里盘符冒号前的斜杠，剩 "M/..." 导致盘符正则失配）。
        if (/^appimg:\/\//i.test(src)) {
            try {
                const prefixIdx = src.indexOf('appimg://');
                const raw = prefixIdx >= 0 ? src.slice(prefixIdx + 'appimg://'.length) : src.replace(/^appimg:\/\//i, '');
                const decoded = decodeURIComponent(raw);
                const candidate = decoded.replace(/\//g, '\\');
                dlog('info', '🔎 appimg 解析: raw=', String(raw).slice(0, 80), ' decoded=', String(decoded).slice(0, 80), ' matchDisk=', /^[a-zA-Z]:\\/.test(candidate));
                if (/^[a-zA-Z]:\\/.test(candidate)) {
                    return { imagePath: normalizeToOriginal(candidate), imageUrl: '', fileHint: '' };
                }
            } catch {
            }
        }
        return { imagePath: '', imageUrl: src, fileHint: img.getAttribute('alt') || img.getAttribute('title') || '' };
    }

    // 把 QQ 消息图路径里的 Thumb 段归一化为 Ori（同一图片两个目录文件名一致，取原图）
    function normalizeToOriginal(p) {
        try {
            const text = String(p || '');
            if (!/^[a-zA-Z]:\\/.test(text)) return text;
            const parts = text.split(/[\\/]/);
            for (let i = 0; i < parts.length; i++) {
                if (/^thumb$/i.test(parts[i])) {
                    parts[i] = 'Ori';
                    break;
                }
            }
            return parts.join('\\');
        } catch { return p; }
    }

    function openAddToStickerDialog(srcInfo, imgEl = null) {
        if (!srcInfo) {
            setNotice('未识别图片来源', true);
            return;
        }
        const packsFromStore = Array.isArray(store?.stickerPacks)
            ? store.stickerPacks.filter(p => !(p && p.recent))
            : (Array.isArray(store?.packs) ? store.packs.filter(p => !(p && p.recent)) : []);
        let packs = packsFromStore;
        let listLoaded = packsFromStore.length > 0;
        // 弹窗打开时从主进程现拉一份最新分组（聊天窗口里 store 可能是空的 → 以前弹窗空白）
        setTimeout(() => {
            try {
                const bridge = getBridge();
                if (typeof bridge?.getLocalStickers === 'function') {
                    bridge.getLocalStickers({ force: false, accountUin: getAccountUin() })
                        .then(res => {
                            if (res?.status === 'success' && Array.isArray(res.stickerPacks) && res.stickerPacks.length) {
                                packs = res.stickerPacks.filter(p => !(p && p.recent));
                            }
                            listLoaded = true;
                            renderList();
                        })
                        .catch(() => { listLoaded = true; renderList(); });
                } else {
                    listLoaded = true;
                    renderList();
                }
            } catch { /* ignore */ }
        }, 0);
        const layer = document.createElement('div');
        layer.className = 'qls-dialog-layer qls-add-layer';
        layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.4);display:grid;place-items:center;font:13px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;';
        const themeBg = 'var(--bg_top_light, var(--background-05, #ffffff))';
        const themeFg = 'var(--text-primary, var(--text-01, #1f2329))';
        const themeMuted = 'var(--text-secondary, #8a8f99)';
        const themeBorder = 'var(--border-level-1-color, rgba(127,127,127,.18))';
        const dialog = document.createElement('div');
        dialog.style.cssText = `width:min(520px,calc(100vw - 32px));max-height:min(72vh,640px);display:flex;flex-direction:column;padding:18px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:8px;background:${themeBg};color:${themeFg};box-shadow:0 14px 42px rgba(0,0,0,.24);overflow:hidden;`;
        dialog.innerHTML = `
            <div style="font-weight:600;margin-bottom:8px;">添加到本地贴纸</div>
            <div style="font-size:12px;color:${themeMuted};margin-bottom:10px;">选择一个贴纸分组（点“新建分组”可创建新分组），可选填写备注名（用于打字快捷筛选）。</div>
            <div style="display:flex;gap:8px;margin-bottom:10px;flex-wrap:wrap;">
                <input type="text" data-role="new-pack" placeholder="新分组名（留空则不新建）" style="flex:1 1 220px;min-width:180px;height:30px;padding:0 10px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:4px;background:transparent;color:inherit;font:inherit;outline:none;">
                <button type="button" data-role="create" style="height:30px;padding:0 12px;border:1px solid ${themeBorder};border-radius:4px;background:transparent;color:inherit;cursor:pointer;">新建分组</button>
                <input type="text" data-role="label" placeholder="备注名（可选，用于打字候选）" style="flex:1 1 200px;min-width:160px;height:30px;padding:0 10px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:4px;background:transparent;color:inherit;font:inherit;outline:none;">
            </div>
            <div data-role="list" style="flex:1 1 auto;overflow:auto;border:1px solid ${themeBorder};border-radius:4px;padding:4px;"></div>
            <div style="display:flex;justify-content:space-between;align-items:center;gap:8px;margin-top:12px;">
                <div data-role="status" style="font-size:12px;color:${themeMuted};"></div>
                <div style="display:flex;gap:8px;">
                    <button type="button" data-role="cancel" style="height:28px;padding:0 12px;border:1px solid ${themeBorder};border-radius:4px;background:transparent;color:inherit;cursor:pointer;">取消</button>
                </div>
            </div>
        `;
        layer.appendChild(dialog);
        document.body.appendChild(layer);
        const listEl = dialog.querySelector('[data-role="list"]');
        const newPackEl = dialog.querySelector('[data-role="new-pack"]');
        const labelEl = dialog.querySelector('[data-role="label"]');
        const statusEl = dialog.querySelector('[data-role="status"]');
        const close = () => layer.remove();
        dialog.querySelector('[data-role="cancel"]').addEventListener('click', close);
        layer.addEventListener('click', e => { if (e.target === layer) close(); });
        dialog.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); close(); } }, true);
        const renderList = () => {
            listEl.innerHTML = '';
            if (!packs.length) {
                const empty = document.createElement('div');
                empty.style.cssText = `padding:18px;text-align:center;color:${themeMuted};`;
                empty.textContent = listLoaded ? '还没有贴纸分组，请先新建分组。' : '正在加载贴纸分组…';
                listEl.appendChild(empty);
                return;
            }
            packs.forEach(pack => {
                const item = document.createElement('div');
                const count = Array.isArray(pack.stickers) ? pack.stickers.length : 0;
                item.style.cssText = `display:flex;align-items:center;gap:10px;padding:8px 10px;border-radius:4px;cursor:pointer;`;
                const thumb = document.createElement('div');
                thumb.style.cssText = `width:36px;height:36px;border-radius:4px;background:rgba(127,127,127,.1);flex:0 0 36px;background-size:cover;background-position:center;`;
                const first = pack.stickers?.[0];
                if (first?.previewUrl) thumb.style.backgroundImage = `url("${String(first.previewUrl).replace(/"/g, '\\"')}")`;
                // 分组图标补位：previewUrl 常缺失，用贴纸面板同款 IPC 缩略图加载
                const thumbPath = first && (first.path || first.filePath || first.absolutePath || '');
                if (thumbPath) {
                    (() => {
                        const bridge = getBridge();
                        if (typeof bridge?.readLocalStickerThumbnail !== 'function') return;
                        bridge.readLocalStickerThumbnail(thumbPath).then(r => {
                            if (r?.ok && r.base64 && thumb.isConnected) {
                                thumb.style.backgroundImage = `url("data:${r.mime || 'image/jpeg'};base64,${r.base64}")`;
                            }
                        }).catch(() => {});
                    })();
                }
                const meta = document.createElement('div');
                meta.style.cssText = 'flex:1 1 auto;min-width:0;';
                const title = document.createElement('div');
                title.style.cssText = `font-weight:500;color:${themeFg};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
                title.textContent = pack.label || pack.dirName || '未命名分组';
                const sub = document.createElement('div');
                sub.style.cssText = `font-size:12px;color:${themeMuted};white-space:nowrap;overflow:hidden;text-overflow:ellipsis;`;
                sub.textContent = `${count} 张贴纸`;
                meta.append(title, sub);
                const btn = document.createElement('button');
                btn.type = 'button';
                btn.textContent = '添加到这里';
                btn.style.cssText = 'height:28px;padding:0 12px;border:0;border-radius:4px;background:var(--brand_theme, #12b7f5);color:#fff;cursor:pointer;font-weight:500;';
                btn.addEventListener('click', () => handleAdd(pack));
                item.addEventListener('mouseenter', () => { item.style.background = 'rgba(18,183,245,.08)'; });
                item.addEventListener('mouseleave', () => { item.style.background = ''; });
                item.addEventListener('click', () => handleAdd(pack));
                item.append(thumb, meta, btn);
                listEl.appendChild(item);
            });
        };
        const handleAdd = async (targetPack) => {
            const packObj = targetPack && typeof targetPack === 'object' ? targetPack : null;
            const safePackName = String(packObj ? (packObj.label || packObj.dirName || '') : (String(targetPack || '') || newPackEl.value || '')).trim();
            const packDir = packObj ? String(packObj.dirPath || packObj.path || '').trim() : '';
            if (!safePackName) {
                statusEl.style.color = '#ff5a5f';
                statusEl.textContent = '请先选择或新建分组';
                return;
            }
            const fn = getBridge()?.addLocalStickerFromImage;
            if (typeof fn !== 'function') {
                statusEl.style.color = '#ff5a5f';
                statusEl.textContent = '添加贴纸接口不可用';
                return;
            }
            statusEl.style.color = themeMuted;
            statusEl.textContent = '正在保存...';
            try {
                const label = String(labelEl.value || '').trim().slice(0, 80);
                // 图片来源归一化：优先本地路径；imageUrl 是 data:/http/file/local 直接用；
                // 其余（app:// blob: 等渲染器内部地址）→ 画布转 PNG data URL 兜底
                let imagePath = String(srcInfo.imagePath || '').trim();
                let imageUrl = String(srcInfo.imageUrl || '').trim();
                if (!imagePath && !/^(https?|data:|file:|local:)/i.test(imageUrl)) {
                    const png = await renderElementToDataUrl(imgEl);
                    if (png) imageUrl = png;
                }
                const result = await fn({
                    imagePath,
                    imageUrl,
                    packName: safePackName,
                    packDir,
                    fileName: srcInfo.fileHint || '',
                    label,
                    accountUin: getAccountUin()
                });
                if (!result || result.ok !== true) {
                    statusEl.style.color = '#ff5a5f';
                    statusEl.textContent = result?.msg || result?.reason || '添加失败';
                    setNotice(`添加到贴纸失败：${result?.msg || result?.reason || '未知原因'}`, true);
                    return;
                }
                statusEl.style.color = result?.alreadyExists ? '#ff5a5f' : '#0aa344';
                statusEl.textContent = result?.alreadyExists ? '已存在，该表情 跳过添加' : '已添加 ✓';
                if (result?.alreadyExists) {
                    // 已存在：磁盘/store 都没变，不触发重建（否则会卡在"正在加载贴纸"）
                    rebuildStickerKeywordIndex();
                    setNotice(`「${safePackName}」中已存在该贴纸`, false);
                    setTimeout(close, 320);
                    return;
                }
                _storeDirty = true;
                // 添加成功后刷新贴纸面板：走和"点刷新按钮"完全一样的 force 重拉 + 完整渲染链路，
                // 避免手动拼 store 结构不匹配导致 UI 不更新（要手动刷新才见新图）。
                try {
                    const bridge = getBridge();
                    if (typeof bridge?.getLocalStickers === 'function') {
                        const fresh = await bridge.getLocalStickers({ force: true, accountUin: getAccountUin() });
                        if (fresh?.status === 'success' && Array.isArray(fresh.stickerPacks)) {
                            store = fresh;
                        }
                    }
                } catch { /* ignore */ }
                try {
                    if (root && !root.hidden) {
                        renderStore(store, activePackKey);
                    }
                } catch { /* 聊天窗口可能没有贴纸面板根元素，忽略 */ }
                rebuildStickerKeywordIndex();
                setNotice(`已添加到「${safePackName}」${label ? '（备注：' + label + '）' : ''}`, false);
                setTimeout(close, 320);
            } catch (e) {
                statusEl.style.color = '#ff5a5f';
                statusEl.textContent = e && e.message ? e.message : String(e);
            }
        };
        dialog.querySelector('[data-role="create"]').addEventListener('click', () => {
            const name = String(newPackEl.value || '').trim();
            if (!name) {
                statusEl.style.color = '#ff5a5f';
                statusEl.textContent = '请输入分组名';
                return;
            }
            handleAdd(name);
        });
        renderList();
        setTimeout(() => labelEl.focus(), 0);
    }

    let pendingAddToStickerAnchor = null;
    let pendingAddToStickerImgEl = null;
    let pendingAddToStickerObs = null;
    let pendingAddToStickerCleanupAt = 0;
    // 注入冷却：抑制"我们注入→MutationObserver→再注入"的自我触发风暴（曾导致右击卡死）
    let _menuInjectCooldownAt = 0;
    const ADD_TO_EMOJI_TEXT = '添加到表情';
    function walkAllRoots(root = document, result = []) {
        result.push(root);
        const hosts = root.querySelectorAll?.('*');
        if (hosts && hosts.forEach) {
            hosts.forEach(el => {
                if (el.shadowRoot) walkAllRoots(el.shadowRoot, result);
            });
        }
        return result;
    }
    function findElementByText(root, text, maxDepth = 8) {
        const needles = Array.isArray(text) ? text.filter(Boolean) : [text];
        if (!root) return null;
        let found = null;
        const visit = (node, depth) => {
            if (found) return;
            if (depth > maxDepth) return;
            if (node.nodeType === 3) {
                const v = node.nodeValue || '';
                for (const needle of needles) {
                    if (typeof needle === 'string' && needle && v.includes(needle)) {
                        found = node.parentElement;
                        return;
                    }
                    if (needle instanceof RegExp && needle.test(v)) {
                        found = node.parentElement;
                        return;
                    }
                }
                return;
            }
            if (node.nodeType === 1) {
                const el = node;
                const title = (el.getAttribute?.('title') || el.getAttribute?.('aria-label') || '').trim();
                for (const needle of needles) {
                    if (typeof needle === 'string' && needle && title.includes(needle)) { found = el; return; }
                    if (needle instanceof RegExp && needle.test(title)) { found = el; return; }
                }
            }
            let child = node.firstChild;
            while (child && !found) {
                visit(child, depth + 1);
                child = child.nextSibling;
            }
        };
        visit(root, 0);
        return found;
    }
    function findMenuItemByText(text) {
        const roots = walkAllRoots(document);
        for (const root of roots) {
            const el = findElementByText(root, text);
            if (el) return el;
        }
        return null;
    }
    function findMenuContainerFromItem(anyItem) {
        if (!anyItem) return null;
        // 安全：上限 60 层 + 已访问集合，防止异常 DOM 出现 parentNode 环导致死循环卡死 UI
        const seen = new Set();
        let guard = 0;
        for (let el = anyItem; el && el instanceof Node && guard < 60; el = el.parentNode, guard++) {
            if (seen.has(el)) break;
            seen.add(el);
            if (!(el instanceof Element)) continue;
            if (el === document || el === document.documentElement || el === document.body) {
                break;
            }
            // 菜单容器特征：包含多个 role=menuitem 或 宽度有限+高度有限+距离右键点近
            const items = el.querySelectorAll?.('[role="menuitem"], li, div, span');
            if (items && items.length >= 3) {
                const r = el.getBoundingClientRect();
                if (r.width >= 100 && r.width <= 600 && r.height >= 60 && r.height <= 1400) return el;
            }
            const tag = el.tagName;
            const cls = typeof el.className === 'string' ? el.className : '';
            if (/(?:^|\s)(menu|context-menu|ctx-menu|popover|dropdown-menu|nt-menu|q-ctx-menu)(?:\s|$)/i.test(cls)) return el;
            if (tag === 'UL' || tag === 'OL' || tag === 'MENU') return el;
            if (el.getAttribute?.('role') === 'menu') return el;
        }
        return null;
    }
    function insertAddToStickerIntoMenu(anchorInfo, fallbackX, fallbackY) {
        try {
        dlog('log', 'insertAddToStickerIntoMenu 调用, anchorInfo:', { imagePath: anchorInfo?.imagePath, imageUrl: anchorInfo?.imageUrl });
        // 第一步：找“添加到表情”菜单项（文本匹配），这个最稳，群/私聊不同版本都有
        const addEmojiItem = findMenuItemByText([ADD_TO_EMOJI_TEXT, /添加.*表情/]);
        dlog('info', '🔎 注入排查: 找到"添加到表情"=', !!addEmojiItem, ', 右键点=', Math.round(fallbackX), ',', Math.round(fallbackY));
        let menuEl = null;
        if (addEmojiItem) {
            // 幂等注入：不在这里做"已有就跳过"——QQ 复用菜单容器/React 重渲染时，
            // 旧的"已注入"判定会导致"明明注入了却不显示"（日志里一条注入记录都没有）。
            // 改为每次强制重注入（先清旧项再插入，见下面"幂等清理"）。
            menuEl = findMenuContainerFromItem(addEmojiItem) || addEmojiItem.parentElement;
        }
        if (!menuEl) {
            // 第二步：fallback 找最近弹出的大容器（右键菜单没有"添加到表情"时，比如输入框菜单）。
            // 注意：不再用永久标记判断（QQ 可能复用同一容器，永久标记会让"添加一次后选项消失"）。
            const roots = walkAllRoots(document);
            let best = null;
            let bestScore = Infinity;
            for (const root of roots) {
                const all = root.querySelectorAll?.(
                    'div[role="menu"], ul, ol, [class*="menu"], [class*="ctx-menu"], [class*="popover"], [class*="dropdown-menu"], [role="menu"]'
                );
                if (!all || !all.forEach) continue;
                all.forEach(el => {
                    if (el.querySelector?.('[data-qlsb-item="add-to-sticker"]')) { best = el; bestScore = 0; return; }
                    const r = el.getBoundingClientRect();
                    if (r.width < 120 || r.width > 600 || r.height < 80 || r.height > 1600) return;
                    const cx = r.left + r.width / 2;
                    const cy = r.top + r.height / 2;
                    const dist = Math.hypot(cx - fallbackX, cy - fallbackY);
                    if (dist < bestScore && dist < 420) {
                        bestScore = dist;
                        best = el;
                    }
                });
            }
            menuEl = best;
        }
        dlog('info', '🔎 注入排查: menuEl 来源 =', addEmojiItem ? '添加到表情容器' : (menuEl ? 'fallback扫描' : '空'));
        // 过滤死容器：0x0 或不在视口内的容器（菜单已关闭/被移除后的残留），注入进去无效
        if (menuEl) {
            try {
                const r = menuEl.getBoundingClientRect();
                if (r.width < 10 || r.height < 10) {
                    dlog('info', '🔎 注入跳过：容器不可见（宽', Math.round(r.width), 'x高', Math.round(r.height), '）');
                    return false;
                }
            } catch { /* 忽略 */ }
        }
        if (!menuEl) { dlog('info', '未找到右键菜单容器'); return false; }
        // 幂等清理：先移除当前容器里残留的旧项/旧分隔线，确保每次注入都干净、位置正确
        if (menuEl.querySelectorAll) {
            menuEl.querySelectorAll?.('[data-qlsb-item="add-to-sticker"], [data-qlsb-sep]').forEach(n => { try { n.remove(); } catch {} });
        }
        dlog('info', '🔎 注入排查: 容器已确定, 类名=', String((menuEl.className || menuEl.tagName || '').slice(0, 60)), ', 尺寸=', Math.round(menuEl.getBoundingClientRect().width), 'x', Math.round(menuEl.getBoundingClientRect().height));
        const themeBg = 'var(--bg_top_light, var(--background-05, #ffffff))';
        const themeFg = 'var(--text-primary, var(--text-01, #1f2329))';
        const themeBorder = 'var(--border-level-1-color, rgba(127,127,127,.18))';
        const divider = document.createElement('div');
        divider.setAttribute('role', 'separator');
        divider.setAttribute('data-qlsb-sep', '1');
        divider.style.cssText = `height:1px;margin:4px 8px;background:${themeBorder};`;
        const btn = document.createElement('div');
        btn.setAttribute('role', 'menuitem');
        btn.setAttribute('data-qlsb-item', 'add-to-sticker');
        // 与原生菜单项一致：小图标 + 文字，图标固定宽度让文字对齐，padding 紧凑
        btn.style.cssText = `display:flex;align-items:center;gap:6px;padding:7px 12px;margin:0;cursor:pointer;color:${themeFg};font-size:13px;line-height:1.4;font-weight:400;font-family:"Microsoft YaHei UI","Microsoft YaHei",sans-serif;white-space:nowrap;user-select:none;-webkit-user-select:none;`;
        const iconSpan = document.createElement('span');
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:0 0 16px;';
        iconSpan.innerHTML = `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>`;
        const textSpan = document.createElement('span');
        textSpan.textContent = '添加到贴纸';
        btn.append(iconSpan, textSpan);
        btn.addEventListener('mouseenter', () => { try { btn.style.background = 'var(--brand_theme, rgba(127,127,127,.10))'; } catch {} });
        btn.addEventListener('mouseleave', () => { try { btn.style.background = ''; } catch {} });
        btn.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation();
            const captured = pendingAddToStickerAnchor || anchorInfo;
            // 不能 menuEl.remove()：那是删除整个右键菜单容器（QQ 复用实例），
            // 会导致"添加一次后，下次右键容器已被移除 → 选项消失"。
            // 只清理我们自己注入的项即可。
            try { menuEl.querySelectorAll?.('[data-qlsb-item="add-to-sticker"], [data-qlsb-sep]').forEach(n => n.remove()); } catch {}
            openAddToStickerDialog(captured, pendingAddToStickerImgEl);
        });
        // 注入位置：固定放在菜单容器末尾（"添加到表情"下方），避免选项只在右侧、
        // 鼠标悬停到"添加到贴纸"时事件穿透命中父级"添加到表情" → 双向添加（会占用收藏表情上限）。
        menuEl.append(divider, btn);
        dlog('info', '✅ "添加到贴纸"菜单项已注入（追加到容器末尾下方）');
        return true;
        } catch (e) {
            dlog('error', '❌ 插入"添加到贴纸"菜单项异常:', e?.message || e);
            return false;
        }
    }
    let _lastRightClickImgTarget = null;
    let _lastRightClickImgTime = 0;
    function handleChatMessageImageContextMenu(event) {
        if (!event || !(event.target instanceof Node)) return;
        if (root && root.contains(event.target)) return;
        const target = event.target instanceof Element ? event.target : null;
        if (!target) return;
        console.debug('[QQNT-Toolbox] handleChatMessageImageContextMenu 触发, tagName:', target.tagName);
        dlog('info', '🔎 消息区右键触发, tagName:', target.tagName, ', class:', String((target.className || '').slice(0, 60)));
        const isMsgImg = target.tagName === 'IMG'
            || target.closest?.('[class*="msg-"] img')
            || target.closest?.('img')
            || target.querySelector?.('img');
        if (!isMsgImg) { dlog('info', '🔎 右键目标不是图片，跳过'); return; }
        const info = extractImageSourceFromElement(target);
        if (!info) { dlog('info', '🔎 extractImageSourceFromElement 返回 null'); return; }
        // 锁定右键到的 img 元素（弹窗画布兜底要用）
        const hitImgEl = target.tagName === 'IMG'
            ? target
            : (target.querySelector?.('img') || target.closest?.('img') || null);
        pendingAddToStickerImgEl = hitImgEl;
        // 增强解析：extract 只认属性/file: 前缀；再补一层贴纸缓存/打标路径
        // （我们插入的贴纸，含拖拽插入的——它们可能只有 data: src + 缓存）
        if (!info.imagePath && hitImgEl) {
            const cachedPath = resolveStickerPathFromImg(hitImgEl);
            if (cachedPath) {
                info.imagePath = cachedPath;
                info.imageUrl = '';
            }
        }
        // 显示区域取不到本地路径时的 DOM 探针：打印 img 全部属性，用于定位取原图方式
        if (!info.imagePath && hitImgEl) {
            try {
                const attrs = {};
                for (const a of Array.from(hitImgEl.attributes || [])) {
                    const v = a.value || '';
                    attrs[a.name] = v.length > 160 ? v.slice(0, 160) + '…' : v;
                }
                dlog('info', '🔎 显示区图片 DOM 探针: tag=', hitImgEl.tagName, ' attrs=', attrs);
            } catch { /* ignore */ }
        }
        dlog('info', '🔎 右键图片解析: imagePath=', String(info.imagePath || '').slice(0, 90) || '(空)', ', imageUrl=', info.imageUrl ? '有' : '无');
        pendingAddToStickerAnchor = info;
        const x = typeof event.clientX === 'number' ? event.clientX : 0;
        const y = typeof event.clientY === 'number' ? event.clientY : 0;
        // 清理旧的 MutationObserver
        if (pendingAddToStickerObs) {
            try { pendingAddToStickerObs.disconnect(); } catch {}
            pendingAddToStickerObs = null;
        }
        window.clearTimeout(pendingAddToStickerCleanupAt);
        const tryInsert = () => {
            try {
                const now = Date.now();
                // 冷却 250ms：过滤掉"我们注入造成的自身突变"，同时保留对 QQ 真正重渲染的响应
                if (now - _menuInjectCooldownAt < 250) return;
                _menuInjectCooldownAt = now;
                insertAddToStickerIntoMenu(info, x, y);
            } catch (e) { /* ignore */ }
        };
        // 立即 + 20/120/260ms 各尝试一次（React 菜单弹出有延迟）
        [0, 20, 120, 260, 420].forEach(t => setTimeout(tryInsert, t));
        // 同时观察整棵 DOM + shadow roots（menu 插入不冒泡）
        try {
            pendingAddToStickerObs = new MutationObserver(() => tryInsert());
            pendingAddToStickerObs.observe(document.documentElement, {
                childList: true,
                subtree: true
            });
            const roots = walkAllRoots(document);
            for (const r of roots) {
                if (r instanceof ShadowRoot) {
                    try {
                        const o = new MutationObserver(() => tryInsert());
                        o.observe(r, { childList: true, subtree: true });
                        setTimeout(() => { try { o.disconnect(); } catch {}; }, 900);
                    } catch { /* ignore */ }
                }
            }
        } catch { /* ignore */ }
        pendingAddToStickerCleanupAt = window.setTimeout(() => {
            if (pendingAddToStickerObs) {
                try { pendingAddToStickerObs.disconnect(); } catch {}
                pendingAddToStickerObs = null;
            }
            pendingAddToStickerAnchor = null;
        }, 1000);
    }

    function isImageElement(target) {
        if (!(target instanceof Element)) return false;
        if (target.tagName === 'IMG') return true;
        if (target.tagName === 'MSG-IMG' || target.tagName === 'MSG_PIC') return true;
        if (target.classList?.contains('msg-img')) return true;
        if (target.hasAttribute?.('data-sticker-path')) return true;
        if (target.querySelector?.('img')) return true;
        if (target.closest?.('img')) return true;
        if (target.closest?.('msg-img')) return true;
        if (target.closest?.('[data-sticker-path]')) return true;
        return false;
    }

    function isInsideComposer(target) {
        if (!(target instanceof Node)) {
            return false;
        }
        const composer = findMessageComposer();
        if (composer && target instanceof Node && composer.contains(target)) {
            return true;
        }
        for (let node = target; node instanceof Element || node instanceof Node; node = node.parentNode) {
            if (node instanceof Element) {
                const role = node.getAttribute?.('role');
                const cls = typeof node.className === 'string' ? node.className : '';
                if (role === 'textbox' || role === 'combobox'
                    || /(?:ck-editor|ck-content|prosemirror|composer|input-area|chat-input|qq-msg-editor|editor)/i.test(cls)
                    || node.contentEditable === 'true' || node.isContentEditable) {
                    return true;
                }
            }
            if (!node.parentNode) break;
        }
        return false;
    }

    let suggestionPopup = null;
    let suggestionItems = [];
    let suggestionTarget = null;
    let suggestionTokenText = '';
    let debounceSuggestionTimer = 0;
    function closeSuggestionPopup() {
        if (suggestionPopup && suggestionPopup.parentNode) {
            suggestionPopup.remove();
        }
        suggestionPopup = null;
        suggestionItems = [];
        suggestionTarget = null;
        suggestionTokenText = '';
        window.clearTimeout(debounceSuggestionTimer);
    }
    function openSuggestionPopup(target, matches, tokenText) {
        if (!target || !matches.length) {
            closeSuggestionPopup();
            return;
        }
        if (!suggestionPopup) {
            const popup = document.createElement('div');
            popup.className = 'qls-suggestion-popup';
            popup.style.cssText = [
                'position:fixed',
                'z-index:2147483640',
                'display:flex',
                'flex-direction:row',
                'gap:6px',
                'padding:6px',
                'border-radius:10px',
                'border:1px solid var(--border-level-1-color, rgba(0,0,0,.08))',
                'background:var(--bg_top_light, #ffffff)',
                'color:var(--text-primary, #1f2329)',
                'box-shadow:0 8px 24px rgba(0,0,0,.18)',
                'font:12px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif',
                'max-width:calc(100vw - 32px)',
                'overflow-x:auto'
            ].join(';');
            suggestionPopup = popup;
            popup.addEventListener('mousedown', ev => ev.preventDefault());
            document.body.appendChild(popup);
        }
        suggestionItems = matches.slice(0, 8);
        suggestionTarget = target;
        suggestionTokenText = tokenText;
        suggestionPopup.innerHTML = '';
        suggestionItems.forEach((entry, idx) => {
            const item = document.createElement('button');
            item.type = 'button';
            item.title = entry.label + (entry.packLabel ? `（${entry.packLabel}）` : '');
            item.style.cssText = [
                'flex:none',
                'display:grid',
                'place-items:center',
                'gap:2px',
                'width:58px',
                'padding:4px',
                'border:none',
                'background:transparent',
                'color:inherit',
                'border-radius:8px',
                'cursor:pointer'
            ].join(';');
            item.addEventListener('mouseenter', () => {
                item.style.background = 'var(--overlay_hover, rgba(0,0,0,.06))';
            });
            item.addEventListener('mouseleave', () => {
                if (idx !== getActiveSuggestionIndex()) {
                    item.style.background = 'transparent';
                }
            });
            item.addEventListener('click', () => {
                // 先快照条目再关闭：document 捕获阶段的"点击外部关闭"会先清空 suggestionItems，
                // 若在这里才读 suggestionItems[idx] 会拿到 undefined 导致点选无效。
                const hit = suggestionItems[idx];
                closeSuggestionPopup();
                if (hit) {
                    activateSticker(hit.path, { type: 'suggestion' });
                }
            });
            const media = createStickerPreview(entry.path);
            media.style.cssText = 'width:46px;height:46px;object-fit:contain;';
            if (media instanceof HTMLImageElement) {
                media.referrerPolicy = 'no-referrer';
            }
            const label = document.createElement('div');
            label.textContent = entry.label.length > 6 ? entry.label.slice(0, 6) + '…' : entry.label;
            label.style.cssText = 'font-size:11px;color:var(--text-primary, #1f2329);max-width:52px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;';
            item.append(media, label);
            if (idx === 0) {
                item.style.background = 'var(--overlay_hover, rgba(0,0,0,.06))';
            }
            suggestionPopup.appendChild(item);
        });
        const rect = typeof target.getBoundingClientRect === 'function'
            ? target.getBoundingClientRect()
            : { left: window.innerWidth / 2, top: window.innerHeight / 2, bottom: window.innerHeight / 2, width: 0 };
        const popupRect = suggestionPopup.getBoundingClientRect();
        let top = rect.top - popupRect.height - 6;
        if (top < 8) {
            top = rect.bottom + 6;
        }
        let left = Math.min(
            Math.max(8, rect.left),
            window.innerWidth - popupRect.width - 8
        );
        suggestionPopup.style.left = `${left}px`;
        suggestionPopup.style.top = `${top}px`;
    }
    function getActiveSuggestionIndex() {
        if (!suggestionPopup) return -1;
        const children = Array.from(suggestionPopup.children);
        for (let i = 0; i < children.length; i += 1) {
            if (children[i].style.background && children[i].style.background !== 'transparent') return i;
        }
        return 0;
    }
    function showFloatingMenu(anchorInfo, x, y) {
        const themeBg = 'var(--bg_top_light, var(--background-05, #ffffff))';
        const themeFg = 'var(--text-primary, var(--text-01, #1f2329))';
        const themeBorder = 'var(--border-level-1-color, rgba(127,127,127,.18))';
        const existing = document.getElementById('qlsb-floating-menu');
        if (existing) existing.remove();
        const menu = document.createElement('div');
        menu.id = 'qlsb-floating-menu';
        menu.style.cssText = `position:fixed;z-index:2147483647;min-width:168px;padding:4px 0;background:${themeBg};border:1px solid ${themeBorder};border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.18);font:13px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;color:${themeFg};user-select:none;`;
        const item = document.createElement('div');
        item.setAttribute('role', 'menuitem');
        item.style.cssText = `display:flex;align-items:center;gap:8px;padding:8px 14px;cursor:pointer;white-space:nowrap;`;
        item.innerHTML = `<span aria-hidden="true" style="display:inline-grid;place-items:center;width:16px;height:16px;flex:0 0 16px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg></span><span>添加到本地贴纸…</span>`;
        item.addEventListener('mouseenter', () => { item.style.background = 'rgba(18,183,245,.12)'; });
        item.addEventListener('mouseleave', () => { item.style.background = ''; });
        item.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            const captured = pendingAddToStickerAnchor || anchorInfo;
            menu.remove();
            if (typeof openAddToStickerDialog === 'function') openAddToStickerDialog(captured, pendingAddToStickerImgEl);
        });
        menu.appendChild(item);
        document.body.appendChild(menu);
        const rect = menu.getBoundingClientRect();
        const menuW = rect.width || 168;
        const menuH = rect.height || 40;
        const vw = window.innerWidth || document.documentElement.clientWidth || 800;
        const vh = window.innerHeight || document.documentElement.clientHeight || 600;
        let posX = x || 0;
        let posY = y || 0;
        if (posX + menuW > vw - 8) posX = Math.max(8, vw - menuW - 8);
        if (posY + menuH > vh - 8) posY = Math.max(8, vh - menuH - 8);
        if (posX < 8) posX = 8;
        if (posY < 8) posY = 8;
        menu.style.left = `${posX}px`;
        menu.style.top = `${posY}px`;
        const closeOnOutside = (ev) => {
            if (!menu.contains(ev.target)) {
                menu.remove();
                document.removeEventListener('mousedown', closeOnOutside, true);
            }
        };
        setTimeout(() => {
            document.addEventListener('mousedown', closeOnOutside, true);
        }, 0);
        return true;
    }
    function handleRightClickMousedown(event) {
        if (!event || event.button !== 2) return;
        if (!event.target || !(event.target instanceof Element)) return;
        if (root && root.contains(event.target)) return;
        const target = event.target;
        if (!isImageElement(target)) return;
        let imgEl = target;
        if (target.tagName !== 'IMG') {
            imgEl = target.querySelector?.('img') || target.closest?.('img') || target;
        }
        if (imgEl) {
            _lastRightClickImgTarget = imgEl;
            _lastRightClickImgTime = Date.now();
            dlog('log', 'mousedown 缓存图片目标成功');
        }
    }
    function setActiveSuggestionIndex(idx) {
        if (!suggestionPopup) return;
        const children = Array.from(suggestionPopup.children);
        const len = children.length;
        const next = ((idx % len) + len) % len;
        children.forEach((child, i) => {
            child.style.background = i === next ? 'var(--overlay_hover, rgba(0,0,0,.06))' : 'transparent';
        });
    }
    function confirmSuggestionIndex(idx) {
        const entry = suggestionItems[idx];
        if (!entry) {
            closeSuggestionPopup();
            return;
        }
        activateSticker(entry.path, { type: 'suggestion' });
        closeSuggestionPopup();
    }
    function extractTokenFromEditor(targetOrText, overrideText) {
        try {
            let text = '';
            if (typeof overrideText === 'string') {
                text = overrideText;
            } else if (typeof targetOrText === 'string') {
                // 直接传入文本字符串（来自 IME compositionupdate 等）
                text = targetOrText;
            } else {
                // 获取真正的 composer 容器 (target 可能是 composer 内的某个 span/div)
                const composer = (targetOrText instanceof Element && (targetOrText.closest?.('.ck-content, .qq-msg-editor, [contenteditable="true"]') || (targetOrText.isContentEditable ? targetOrText : null)))
                    || (findMessageComposer() && targetOrText && findMessageComposer().contains(targetOrText) ? findMessageComposer() : targetOrText);
                text = (composer?.innerText || composer?.textContent || targetOrText?.innerText || targetOrText?.textContent || '')
                    .replace(/\u200b|\u2060|\ufeff|\xa0/g, '');
            }
            // 去掉 IME 拼音分隔符（中文输入法常见）：gao'k'd → gaokd
            const normalized = text.replace(/['"`´·]/g, '');
            const trimmed = normalized.trimEnd();
            if (!trimmed) return '';
            // 支持中英文数字下划线+谚假名；也保留按空白取最后一个词的宽松模式
            const greedyMatch = trimmed.match(/[A-Za-z0-9_\u4e00-\u9fa5\u3040-\u30ff\uac00-\ud7af]+$/)?.[0] || '';
            if (greedyMatch && greedyMatch.length >= 1 && greedyMatch.length <= 30) {
                return greedyMatch;
            }
            const parts = normalized.split(/\s+/).filter(Boolean);
            const last = parts[parts.length - 1] || '';
            if (!last || last.length < 1 || last.length > 30) return '';
            return last;
        } catch (error) {
            console.warn('[QQNT-Toolbox] extractTokenFromEditor 异常:', error?.message || error);
            return '';
        }
    }
    function runSuggestionEngine(token, anchorEl) {
        // 索引贴纸表情开关：关闭 → 不弹候选列表（保留聊天输入原始行为）
        if (getConfig().suggestionEnabled !== true) {
            closeSuggestionPopup();
            return;
        }
        if (!token) {
            closeSuggestionPopup();
            return;
        }
        const tokenLower = token.toLowerCase();
        console.debug('[QQNT-Toolbox] suggestion token:', token,
            '| keywordIndex size:', stickerKeywordIndex.length);
        const matches = [];
        const seen = new Set();
        for (const entry of stickerKeywordIndex) {
            if (seen.has(entry.path)) continue;
            // 同时匹配：贴纸备注(label)、文件名(label)、所属表情包名称(packLabel)——
            // 输入"表情包名称/备注/文件名"任一都能弹出该包/该贴纸的候选。
            const packLabelLower = String(entry.packLabel || '').toLowerCase();
            const hit = entry.labelLower.includes(tokenLower) || packLabelLower.includes(tokenLower);
            if (!hit) continue;
            let score = 0;
            if (entry.labelLower.startsWith(tokenLower)) score += 2;
            if (entry.labelLower === tokenLower) score += 3;
            if (packLabelLower === tokenLower) score += 1;
            matches.push({ ...entry, score });
            seen.add(entry.path);
        }
        matches.sort((a, b) => b.score - a.score || a.label.length - b.label.length);
        if (!matches.length) {
            if (console.debug) {
                const sample = stickerKeywordIndex.slice(0, 5).map(e => `${e.label}(${e.labelLower})`).join(', ');
                console.debug('[QQNT-Toolbox] suggestion 0 matches. 前5条索引条目：', sample || '(空)');
            }
            closeSuggestionPopup();
            return;
        }
        if (anchorEl instanceof Node) {
            openSuggestionPopup(anchorEl, matches.slice(0, 12), token);
        }
    }
    function handleComposerInput(event) {
        const target = event.target;
        try {
            if (!isInsideComposer(target)) return;
        } catch (error) {
            console.warn('[QQNT-Toolbox] handleComposerInput isInsideComposer 异常:', error?.message || error);
            return;
        }
        console.debug('[QQNT-Toolbox] handleComposerInput 触发，索引条目:', stickerKeywordIndex.length, 'target:', target?.tagName);
        dlog('log', 'handleComposerInput 触发，索引条目:', stickerKeywordIndex.length);
        window.clearTimeout(debounceSuggestionTimer);
        debounceSuggestionTimer = window.setTimeout(() => {
            const token = extractTokenFromEditor(target);
            console.debug('[QQNT-Toolbox] handleComposerInput token:', JSON.stringify(token));
            runSuggestionEngine(token, target);
        }, 120);
    }
    function handleComposerComposition(event) {
        const target = event?.target;
        try {
            if (!isInsideComposer(target)) return;
        } catch {
            return;
        }
        const compositionText = typeof event?.data === 'string' ? event.data : '';
        if (!compositionText) return;
        window.clearTimeout(debounceSuggestionTimer);
        debounceSuggestionTimer = window.setTimeout(() => {
            const token = extractTokenFromEditor(null, compositionText);
            runSuggestionEngine(token, target);
        }, 90);
    }
    function handleComposerKeydown(event) {
        if (!suggestionPopup) return;
        if (event.key === 'Escape') {
            event.preventDefault();
            closeSuggestionPopup();
            return;
        }
        if (event.key === 'ArrowRight' || event.key === 'ArrowDown') {
            event.preventDefault();
            setActiveSuggestionIndex(getActiveSuggestionIndex() + 1);
            return;
        }
        if (event.key === 'ArrowLeft' || event.key === 'ArrowUp') {
            event.preventDefault();
            setActiveSuggestionIndex(getActiveSuggestionIndex() - 1);
            return;
        }
        if (event.key === 'Enter' || event.key === 'Tab') {
            event.preventDefault();
            event.stopImmediatePropagation();
            confirmSuggestionIndex(getActiveSuggestionIndex());
            return;
        }
    }

    function positionPanel(nextAnchor = anchor) {
        if (!root || root.hidden || !nextAnchor?.isConnected) {
            return;
        }
        anchor = nextAnchor;
        const config = getConfig();
        root.style.setProperty('--qls-width', `${config.panelWidth}px`);
        root.style.setProperty('--qls-height', `${config.panelHeight}px`);
        root.style.setProperty('--qls-columns', String(config.stickersPerRow));
        const anchorRect = nextAnchor.getBoundingClientRect();
        const panelRect = root.getBoundingClientRect();
        const margin = 8;
        const left = Math.min(
            window.innerWidth - panelRect.width - margin,
            Math.max(margin, anchorRect.left - 8)
        );
        const above = anchorRect.top - panelRect.height - margin;
        const top = above >= margin
            ? above
            : Math.min(window.innerHeight - panelRect.height - margin, anchorRect.bottom + margin);
        root.style.left = `${Math.max(margin, left)}px`;
        root.style.top = `${Math.max(margin, top)}px`;
    }

    function revealPanel(nextAnchor) {
        const style = ensureStyle();
        const reveal = () => {
            if (!root || root.hidden || anchor !== nextAnchor) {
                return;
            }
            positionPanel(nextAnchor);
            root.style.removeProperty('visibility');
            root.style.removeProperty('position');
        };
        if (style?.sheet) {
            reveal();
        } else {
            style?.addEventListener('load', () => window.requestAnimationFrame(reveal), { once: true });
        }
    }

    function open(nextAnchor, force = false) {
        if (!nextAnchor) {
            return;
        }
        ensurePanel();
        root.style.visibility = 'hidden';
        root.hidden = false;
        anchor = nextAnchor;
        revealPanel(nextAnchor);
        const canReuse = !force && store && storeConfigKey === getStoreConfigKey();
        const hasRenderedGrid = Boolean(content.querySelector('.qls-grid'));
        // store 被外部改过（如添加贴纸成功）→ 强制重建 DOM，否则复用旧 DOM 会看不到新图。
        // 重建期间显示"正在加载"占位，避免渲染慢时面板空白。
        if (_storeDirty) {
            _storeDirty = false;
            renderLoading();
        }
        if (canReuse && hasRenderedGrid) {
            // DOM 仍保留上次渲染的内容（close 不清空）：直接复用，不重建 DOM，
            // 避免"反复开关面板整组重渲染"导致滚动位置偏移 / 视口缓存加载错位。
            // 仅静默刷新 store 数据与关键词索引。
            loadStore(false, false, true);
        } else {
            loadStore(force);
        }
    }

    function toggle(nextAnchor) {
        ensurePanel();
        if (!root.hidden && anchor === nextAnchor) {
            close();
        } else {
            open(nextAnchor);
        }
    }

    function removeSeparateEntries() {
        document.querySelectorAll(`.${ENTRY_CLASS}`).forEach(entry => entry.remove());
        separateEntry = null;
    }

    function findSeparateEntryTarget(nativeToolbar, iconOnLeft) {
        const selectors = iconOnLeft ? LEFT_ENTRY_TARGET_SELECTORS : RIGHT_ENTRY_TARGET_SELECTORS;
        for (const selector of selectors) {
            const target = document.querySelector(selector);
            if (target) {
                return target;
            }
        }
        return nativeToolbar;
    }

    function syncSeparateEntry(toolbar, config) {
        const target = findSeparateEntryTarget(toolbar, config.iconOnLeft);
        if (!config.enabled || config.entryMode !== 'separate' || !toolbar || !target) {
            removeSeparateEntries();
            return;
        }
        const entries = Array.from(document.querySelectorAll(`.${ENTRY_CLASS}`));
        separateEntry = entries.find(entry => entry.parentElement === target) || null;
        entries.filter(entry => entry !== separateEntry).forEach(entry => entry.remove());
        const entrySide = config.iconOnLeft ? 'left' : 'right';
        if (separateEntry?.dataset.entrySide === entrySide) {
            return;
        }
        separateEntry?.remove();
        separateEntry = createNativeChatToolbarEntry(toolbar, {
            className: ENTRY_CLASS,
            label: '\u672c\u5730\u8d34\u7eb8',
            renderIcon: applyLocalStickerEntryGlyph
        });
        if (!separateEntry) {
            return;
        }
        separateEntry.dataset.entrySide = entrySide;
        bindNativeChatToolbarAction(separateEntry, () => toggle(separateEntry));
        separateEntry.addEventListener('contextmenu', event => {
            consumeEvent(event);
            toggle(separateEntry);
        });
        const nativeEmoji = findNativeEmojiToolbarEntry(toolbar);
        if (config.iconOnLeft) {
            target.insertBefore(separateEntry, target.firstChild);
        } else if (nativeEmoji?.parentElement === target && nativeEmoji.nextSibling) {
            target.insertBefore(separateEntry, nativeEmoji.nextSibling);
        } else if (target !== toolbar) {
            target.insertBefore(separateEntry, target.firstChild);
        } else {
            target.append(separateEntry);
        }
    }

    function getNativeEntryFromEvent(event) {
        const toolbar = findNativeChatToolbar();
        const nativeEntry = findNativeEmojiToolbarEntry(toolbar);
        const target = event.target instanceof Element ? event.target : event.target?.parentElement;
        return nativeEntry && target && nativeEntry.contains(target) ? nativeEntry : null;
    }

    function handleContextMenu(event) {
        const config = getConfig();
        if (!config.enabled || !['contextmenu', 'replace'].includes(config.entryMode)) {
            return;
        }
        const nativeEntry = getNativeEntryFromEvent(event);
        if (!nativeEntry) {
            return;
        }
        consumeEvent(event);
        toggle(nativeEntry);
    }

    function handlePointerDown(event) {
        const target = event.target instanceof Element ? event.target : null;
        const onFloatingUi = Boolean(target && (
            target.closest('#qqnt-toolbox-scrollbar-overlay') ||
            target.closest('.qls-sticker-menu')
        ));
        if (contextMenu && !contextMenu.contains(event.target)) {
            closeContextMenu();
        }
        const config = getConfig();
        const nativeEntry = config.enabled && config.entryMode === 'replace' && event.button === 0
            ? getNativeEntryFromEvent(event)
            : null;
        if (nativeEntry) {
            consumeEvent(event);
            lastNativePointerActivation = performance.now();
            toggle(nativeEntry);
            return;
        }
        if (!root?.hidden && !root.contains(event.target) && !anchor?.contains?.(event.target) &&
            !onFloatingUi) {
            close();
        }
    }

    function suppressReplacedNativeEntry(event) {
        const config = getConfig();
        if (!config.enabled || config.entryMode !== 'replace' || event.button !== 0) {
            return;
        }
        const nativeEntry = getNativeEntryFromEvent(event);
        if (!nativeEntry) {
            return;
        }
        consumeEvent(event);
        if (event.type === 'click' && performance.now() - lastNativePointerActivation > 500) {
            toggle(nativeEntry);
        }
    }

    function handleKeyDown(event) {
        if (event.key === 'Escape' && contextMenu) {
            consumeEvent(event);
            closeContextMenu();
            return;
        }
        // 批量选取模式下：ESC 先退出批量模式（不关面板、不冒泡给 QQ）
        if (event.key === 'Escape' && _batchMode) {
            consumeEvent(event);
            exitBatchMode();
            return;
        }
        // 有子弹窗（移动到/重命名/添加贴纸对话框）打开时，ESC 应关闭该弹窗并拦截事件，
        // 不关主面板、不冒泡给 QQ 全局（否则 ESC 会直接关掉整个 QQ 窗口）。
        if (event.key === 'Escape') {
            const activeDialog = document.querySelector('.qls-dialog-layer:not([hidden])');
            if (activeDialog && activeDialog.isConnected) {
                consumeEvent(event);
                activeDialog.remove();
                return;
            }
        }
        if (event.key === 'Escape' && root && !root.hidden && root.isConnected &&
            root.getClientRects().length > 0) {
            consumeEvent(event);
            close();
            return;
        }
        const config = getConfig();
        if (!config.enabled || config.entryMode !== 'replace' || !['Enter', ' '].includes(event.key)) {
            return;
        }
        const nativeEntry = getNativeEntryFromEvent(event);
        if (nativeEntry) {
            consumeEvent(event);
            toggle(nativeEntry);
        }
    }

    function sync() {
        const config = getConfig();
        const signature = [
            config.enabled,
            config.path,
            config.entryMode,
            config.iconOnLeft,
            config.stickersPerRow,
            config.panelWidth,
            config.panelHeight,
            config.recentEnabled,
            config.recentRows
        ].join('|');
        const previousSignature = configSignature;
        configSignature = signature;
        const toolbar = findNativeChatToolbar();
        syncSeparateEntry(toolbar, config);
        if (!config.enabled) {
            cancelNativeStickerSend();
        }
        if (!config.enabled) {
            close();
            return;
        }
        if (!root?.hidden) {
            if (!anchor?.isConnected || previousSignature && previousSignature !== signature) {
                if (anchor?.isConnected) {
                    positionPanel(anchor);
                    loadStore(true);
                } else {
                    close();
                }
            } else {
                positionPanel(anchor);
            }
        }
    }

    // ============ 浮动诊断 Tooltip 系统（body 级，不受容器裁剪） ============
    let _floatTooltipEl = null;
    function showFloatTooltip(anchor, text) {
        if (!text) return;
        if (!_floatTooltipEl) {
            _floatTooltipEl = document.createElement('div');
            _floatTooltipEl.className = 'qls-tooltip-float';
            document.body.appendChild(_floatTooltipEl);
        }
        _floatTooltipEl.textContent = text;
        _floatTooltipEl.dataset.visible = 'true';
        requestAnimationFrame(() => {
            try {
                const rect = anchor.getBoundingClientRect();
                const vw = window.innerWidth;
                const vh = window.innerHeight;
                const ttRect = _floatTooltipEl.getBoundingClientRect();
                let left = rect.left + rect.width / 2;
                let top = rect.top - ttRect.height - 10;
                if (top < 8) {
                    top = rect.bottom + 10;
                }
                if (left < 8) left = 8;
                if (left + ttRect.width > vw - 8) left = vw - ttRect.width - 8;
                _floatTooltipEl.style.left = left + 'px';
                _floatTooltipEl.style.top = top + 'px';
                _floatTooltipEl.style.transform = 'translateX(-50%)';
            } catch { /* ignore */ }
        });
    }
    function hideFloatTooltip() {
        if (_floatTooltipEl) {
            _floatTooltipEl.dataset.visible = 'false';
        }
    }
    function installTooltipDelegation() {
        document.addEventListener('mouseover', (e) => {
            const target = e.target;
            if (target instanceof Element) {
                const sticker = target.closest('.qls-sticker[data-diagnostic]');
                if (sticker) {
                    const text = sticker.getAttribute('data-diagnostic') || '';
                    if (text) showFloatTooltip(sticker, text);
                    return;
                }
            }
            hideFloatTooltip();
        }, true);
        document.addEventListener('mouseout', (e) => {
            const target = e.target;
            if (target instanceof Element && target.classList?.contains('qls-sticker')) {
                hideFloatTooltip();
            }
        }, true);
        document.addEventListener('scroll', hideFloatTooltip, true);
        window.addEventListener('resize', hideFloatTooltip, true);
    }

    // ============ BUG2：复制输入框内的本地贴纸 ============
    // QQ 对 data: URL 的贴纸做复制时无法解析到本地文件，会提示"文件不存在"。
    // 这里在 copy 事件（捕获阶段）拦截：确认复制的确是我们注入的本地贴纸后，
    // 阻止 QQ 的默认处理，改用 IPC 读原文件写入剪贴板（真实文件），
    // 这样就能直接粘贴到其他窗口。非贴纸复制（文字/普通图片）不拦截。
    function resolveLocalStickerPathFromElement(element) {
        if (!(element instanceof Element)) return '';
        // ① msg-img[data] 的 data JSON（schema 注入的贴纸 / 拖入的消息图都带 localPath）→ 权威来源
        if (element.tagName?.toLowerCase?.() === 'msg-img') {
            const data = element.getAttribute('data');
            if (data) {
                try {
                    const parsed = JSON.parse(data);
                    const p = String(parsed?.localPath || parsed?.path || '').trim();
                    if (/^[a-zA-Z]:[\\/]/.test(p)) return p;
                } catch { /* ignore */ }
            }
            // msg-img 内部可能有 <img> 子元素 → 用 img 解析（data-url / appimg://）
            const innerImg = element.querySelector?.('img');
            if (innerImg) {
                const innerPath = resolveStickerPathFromImg(innerImg);
                if (innerPath) return innerPath;
            }
        }
        // ② img 自身的真实磁盘路径最可靠（拖入消息图：data-url 本地路径 / src appimg:// 或本地路径）。
        //    必须优先于 data-sticker-path —— 防止被误打的贴纸路径盖过消息图真实路径。
        const dataUrlRaw = String(element.getAttribute('data-url') || '').trim();
        if (/^[a-zA-Z]:[\\/]/.test(dataUrlRaw)) return dataUrlRaw;
        const srcRaw = String(element.getAttribute('src') || '').trim();
        if (/^[a-zA-Z]:[\\/]/.test(srcRaw)) return srcRaw;
        if (/^appimg:\/\//i.test(srcRaw)) {
            try {
                const raw = srcRaw.slice(srcRaw.indexOf('appimg://') + 'appimg://'.length);
                const decoded = decodeURIComponent(raw);
                const candidate = decoded.replace(/\//g, '\\');
                if (/^[a-zA-Z]:\\/.test(candidate)) return candidate;
            } catch { /* ignore */ }
        }
        // ③ 我们注入的标记（data: URL 贴纸需要）
        for (const attr of ['data-sticker-path', 'data-local-path']) {
            const value = String(element.getAttribute(attr) || '').trim();
            if (/^[a-zA-Z]:[\\/]/.test(value)) return value;
        }
        // ④ data: URL 反向索引兜底
        const imgPath = resolveStickerPathFromImg(element);
        if (imgPath) return imgPath;
        return '';
    }

    function isLocalStickerPath(p) {
        const pathText = String(p || '');
        if (!/^[a-zA-Z]:[\\/]/.test(pathText)) return false;
        // 只要是绝对路径且是图片/视频扩展名就接受——覆盖两类：
        // 1) 贴纸目录下的贴纸（stickers/...）；2) 从聊天显示区拖入输入框的消息图
        // （Pic\...\Ori\xxx.jpg，不在贴纸目录，但同样需要支持复制/拖拽）。
        // 普通文本复制不产生 img 路径，不会误拦。
        const imgExt = /\.(png|jpe?g|gif|webp|bmp|apng|avif|tiff?|svg|ico|webm|mp4|mov)$/i;
        if (imgExt.test(pathText)) return true;
        const config = getConfig();
        const bases = [
            config?.path,
            ...(config?.accountPaths && typeof config.accountPaths === 'object'
                ? Object.values(config.accountPaths)
                : [])
        ]
            .filter(Boolean)
            .map(base => String(base).replace(/\\/g, '/').replace(/\/+$/, '') + '/');
        if (!bases.length) return false;
        const normalized = pathText.replace(/\\/g, '/');
        return bases.some(base => normalized.toLowerCase().startsWith(base.toLowerCase()));
    }

    // 收集选区/附近的所有本地贴纸路径（去重）。返回数组（可为空）。
    // 顺序：编辑器"选中态"widget class → 选区范围裁剪 → event.target 附近 → 最近插入兜底。
    function findCopiedLocalStickerPaths(event) {
        const composer = findMessageComposer();
        const collected = [];
        const pushPath = p => {
            if (p && isLocalStickerPath(p) && !collected.includes(p)) collected.push(p);
        };
        if (!composer) return collected;
        // 0) 全量贴纸元素（输入框内所有我们认识的贴纸 + 拖入的消息图 img[data-url]）
        const allStickerEls = Array.from(composer.querySelectorAll(
            'msg-img[data], img[data-sticker-injected], [data-local-path], [data-sticker-path], img[data-url], img[src*="appimg"]'
        ));
        // 1) 主信号：编辑器"选中态" widget class（QQ 用来高亮被点击/选中的图片）。
        //    单点=1，批量=多个——这是区分"单张选中"与"批量选中"最可靠的信号。
        //    （之前用选区起止节点裁剪，QQ 会把"单图点击"的选区拉到整个段落 →
        //    单独复制第 4 张贴纸会误收第 3 张；而 Ctrl+A 时选区公共祖先=编辑器根节点
        //    又会让所有贴纸被判"不在选区后"→ 全部漏收。所以选区裁剪只作兜底。）
        const selectedPaths = collectMultiSelectedStickerPaths();
        for (const p of selectedPaths) pushPath(p);
        if (collected.length) {
            const seen = new Set();
            return collected.filter(p => (seen.has(p) ? false : (seen.add(p), true)));
        }
        // 2) 兜底：选区范围裁剪（覆盖 Ctrl+A 全选等"选中态 class 缺失"的场景）。
        //    用选区起止节点的 DOM 顺序裁剪，且必须兼容"起止节点是贴纸祖先"
        //    （否则 Ctrl+A 选区公共祖先=编辑器根节点，所有贴纸都被判定为"不在选区后"→ 全部漏收）。
        const selection = document.getSelection?.();
        const range = selection && selection.rangeCount > 0 ? selection.getRangeAt(0) : null;
        if (range && !range.collapsed) {
            const inComposer = composer.contains(range.commonAncestorContainer);
            if (inComposer) {
                const selStartNode = (selection.anchorNode && selection.anchorNode.nodeType === 3
                    ? selection.anchorNode.parentElement : selection.anchorNode);
                const selEndNode = (selection.focusNode && selection.focusNode.nodeType === 3
                    ? selection.focusNode.parentElement : selection.focusNode);
                for (const el of allStickerEls) {
                    try {
                        const afterStart = selStartNode
                            ? (selStartNode === el || (selStartNode.compareDocumentPosition(el) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINED_BY)))
                            : true;
                        const beforeEnd = selEndNode
                            ? (el === selEndNode || (el.compareDocumentPosition(selEndNode) & (Node.DOCUMENT_POSITION_FOLLOWING | Node.DOCUMENT_POSITION_CONTAINS)))
                            : true;
                        if (afterStart && beforeEnd) {
                            pushPath(resolveLocalStickerPathFromElement(el));
                        }
                    } catch { /* ignore */ }
                }
            }
            if (collected.length) {
                const seen = new Set();
                return collected.filter(p => (seen.has(p) ? false : (seen.add(p), true)));
            }
        }
        // 3) 选区无效（collapsed/无选区）→ 回退 event.target 附近的贴纸元素
        const targetEl = event.target instanceof Element ? event.target : null;
        if (targetEl && composer.contains(targetEl)) {
            const direct = targetEl.closest?.('msg-img[data], img[data-sticker-injected], [data-local-path], [data-sticker-path]');
            pushPath(resolveLocalStickerPathFromElement(direct));
        }
        // 4) 兜底：composer 中处于选中态（ck-widget_selected）的贴纸
        if (!collected.length) {
            const selected = composer.querySelector(
                '.ck-widget_selected msg-img[data], img[data-selected], .ck-widget_selected img[data-sticker-injected]'
            );
            if (selected) {
                pushPath(resolveLocalStickerPathFromElement(selected));
            }
        }
        // 5) 兜底：最近通过本地贴纸面板插入的贴纸（30 秒内）——QQ 编辑器对选区/DOM 的解析方式多变，
        //    解析不到路径时回退到"刚插入的那些"，覆盖"连续插入多张 → 全选 → Ctrl+C"的主流场景。
        //    仅当选区确实在输入框内才回退（避免误拦普通文本复制）。
        const sel = document.getSelection?.();
        const inComposerSelection = sel?.rangeCount > 0 && composer.contains(sel.getRangeAt(0).commonAncestorContainer);
        if (!collected.length && inComposerSelection) {
            for (const recent of recentInsertedStickerPaths()) {
                pushPath(recent);
            }
        }
        // 去重后保留插入顺序
        const seen = new Set();
        return collected.filter(p => (seen.has(p) ? false : (seen.add(p), true)));
    }

    // 兼容旧调用：返回第一个路径（单数）
    function findCopiedLocalStickerPath(event) {
        const paths = findCopiedLocalStickerPaths(event);
        return paths.length ? paths[0] : '';
    }

    // 把本地贴纸原文件写入剪贴板（复制成功的核心动作）。支持单张或多张。
    // 全部走主进程"系统剪贴板 API"（模拟资源管理器 Ctrl+C 文件，QQ/资源管理器都能贴）。
    // 渲染进程 navigator.clipboard 在 QQ 渲染权限下不可用（NotAllowedError），不再尝试。
    // 单张图片 nativeImage 解码失败时兜底：用 Chromium 画布把图片转成 PNG 再写剪贴板。
    // 文件本身 QQ 能正常显示 → Chromium 一定能解码，只是 nativeImage 的 GIF 解码器不认它。
    function renderDataUrlToPngBase64(dataUrl) {
        return new Promise(resolve => {
            try {
                const img = new Image();
                img.onload = () => {
                    try {
                        const canvas = document.createElement('canvas');
                        canvas.width = img.naturalWidth || img.width || 64;
                        canvas.height = img.naturalHeight || img.height || 64;
                        const ctx = canvas.getContext('2d');
                        if (ctx) {
                            ctx.clearRect(0, 0, canvas.width, canvas.height);
                            ctx.drawImage(img, 0, 0);
                        }
                        const out = canvas.toDataURL('image/png');
                        const b64 = String(out || '').split(',')[1];
                        resolve(b64 || null);
                    } catch { resolve(null); }
                };
                img.onerror = () => resolve(null);
                img.src = dataUrl;
            } catch { resolve(null); }
        });
    }

    // 把指定的 img 元素绘制到画布 → PNG data URL（app:// blob: 等渲染器内部地址的兜底）
    function renderElementToDataUrl(imgEl) {
        return new Promise(resolve => {
            try {
                if (!imgEl || !(imgEl instanceof HTMLImageElement)) return resolve('');
                const canvas = document.createElement('canvas');
                canvas.width = imgEl.naturalWidth || imgEl.width || 64;
                canvas.height = imgEl.naturalHeight || imgEl.height || 64;
                const ctx = canvas.getContext('2d');
                if (!ctx) return resolve('');
                ctx.clearRect(0, 0, canvas.width, canvas.height);
                ctx.drawImage(imgEl, 0, 0);
                resolve(canvas.toDataURL('image/png'));
            } catch { resolve(''); }
        });
    }

    async function copyLocalStickerFile(stickerPathOrPaths) {
        const paths = Array.isArray(stickerPathOrPaths)
            ? stickerPathOrPaths
            : (String(stickerPathOrPaths || '').trim() ? [String(stickerPathOrPaths).trim()] : []);
        if (!paths.length) return false;
        const bridge = getBridge();
        if (typeof bridge?.copyLocalStickerImage !== 'function') return false;
        try {
            const result = await bridge.copyLocalStickerImage(paths);
            if (result?.ok === true) {
                dlog('info', '[COPY-DEBUG] ✅ 剪贴板写入成功:', { count: result.count || 1, source: result.source || 'unknown', files: result.files });
                return true;
            }
            // 单张 nativeImage 解码失败（个别 GIF）→ 画布转 PNG 兜底，让 QQ 仍能粘成图片
            if (result?.reason === 'decode-failed' && paths.length === 1) {
                try {
                    const raw = await bridge.readLocalStickerBlob(paths[0]);
                    if (raw?.ok && raw.base64) {
                        const mime = String(raw.mime || '').trim() || 'image/png';
                        const dataUrl = `data:${mime};base64,${raw.base64}`;
                        const pngBase64 = await renderDataUrlToPngBase64(dataUrl);
                        if (pngBase64 && typeof bridge.copyLocalStickerPng === 'function') {
                            // html 带原始文件 data:URL（GIF 动画），位图槽位放静态 PNG 兜底
                            const res2 = await bridge.copyLocalStickerPng({ base64: pngBase64, html: `<img src="${dataUrl}" />` });
                            if (res2?.ok === true) {
                                dlog('info', '[COPY-DEBUG] ✅ 单图解码失败，画布转 PNG 写入成功:', { fileName: result.fileName });
                                return true;
                            }
                            dlog('error', '[COPY-DEBUG] ❌ 画布转 PNG 写入失败:', String(res2?.reason || 'unknown'));
                        }
                    }
                } catch (error) {
                    dlog('error', '[COPY-DEBUG] ❌ 画布转 PNG 兜底异常:', error?.message || error);
                }
            }
            dlog('error', '[COPY-DEBUG] ❌ 剪贴板写入失败:', String(result?.reason || 'unknown'), result?.detail ? String(result.detail).slice(0, 200) : '');
            return false;
        } catch (error) {
            dlog('error', '[COPY-DEBUG] ❌ 剪贴板 IPC 异常:', error?.message || error);
            return false;
        }
    }

    async function handleComposerCopy(event) {
        try {
            if (!isInsideComposer(event.target)) return;
            // 与 keydown 一致：选中态 class 为主，选区裁剪兜底（findCopiedLocalStickerPaths 内部处理）
            const stickerPathsFinal = findCopiedLocalStickerPaths(event);
            if (!stickerPathsFinal.length) return;
            // 阻止 QQ 的默认复制处理（会报"文件不存在"），改为写入真实文件
            event.preventDefault();
            event.stopImmediatePropagation();
            const copied = await copyLocalStickerFile(stickerPathsFinal);
            if (!copied && !root.hidden) {
                setNotice('复制贴纸失败', true);
            }
        } catch (error) {
            dlog('error', 'handleComposerCopy 异常:', error?.message || error);
        }
    }

    // === 消息记录区（非输入框）复制含图消息的修复 ===
    // QQ 对聊天记录里的富文本消息做原生复制时，若消息含图片且本地解析不到，就弹
    // "文件不存在"。这里在消息记录区发现"选区含可解析本地图片"时接管复制，走同一个
    // 系统剪贴板（文件列表）。纯文本/无图复制一律放行，不干扰 QQ 原生行为。
    function collectMessageListImagePaths() {
        try {
            const sel = document.getSelection?.();
            if (!sel || sel.rangeCount === 0) return [];
            const range = sel.getRangeAt(0);
            const root = range.commonAncestorContainer;
            const box = root && root.nodeType === 1 ? root : (root ? root.parentElement : null);
            if (!box) return [];
            const paths = new Set();
            const pushPath = el => {
                try {
                    const srcInfo = extractImageSourceFromElement(el);
                    const p = String(srcInfo?.imagePath || '').trim();
                    if (/^[a-zA-Z]:[\\/]/.test(p)) paths.add(p);
                } catch { /* ignore */ }
            };
            box.querySelectorAll?.('img, msg-img, [data-local-path], [data-sticker-path], [data-image-url], [src*="chat-image"]').forEach(pushPath);
            // 若公共祖先自身就是图片元素
            if (box.matches?.('img, msg-img, [data-local-path], [data-sticker-path], [data-image-url]')) pushPath(box);
            return Array.from(paths);
        } catch { return []; }
    }

    function handleMessageCopyKeydown(event) {
        try {
            if (!(event.ctrlKey || event.metaKey)) return;
            if (event.key !== 'c' && event.key !== 'C') return;
            if (event.altKey || event.shiftKey) return;
            const target = event.target instanceof Element ? event.target : null;
            if (!target) return;
            if (isInsideComposer(target)) return; // 输入框交给 composer 的处理
            const paths = collectMessageListImagePaths();
            if (!paths.length) return; // 无图 → 放行 QQ
            dlog('info', '[COPY-DEBUG] 📋 消息记录区复制含图消息，接管:', paths.map(p => String(p).split(/[\\/]/).pop()));
            event.preventDefault();
            event.stopImmediatePropagation();
            copyLocalStickerFile(paths);
        } catch (error) {
            dlog('error', 'handleMessageCopyKeydown 异常:', error?.message || error);
        }
    }

    async function handleMessageCopy(event) {
        try {
            const target = event.target instanceof Element ? event.target : null;
            if (!target) return;
            if (isInsideComposer(target)) return;
            const paths = collectMessageListImagePaths();
            if (!paths.length) return;
            event.preventDefault();
            event.stopImmediatePropagation();
            const copied = await copyLocalStickerFile(paths);
            if (!copied && !root.hidden) {
                setNotice('复制消息图片失败', true);
            }
        } catch (error) {
            dlog('error', 'handleMessageCopy 异常:', error?.message || error);
        }
    }

    // keydown 拦截：QQ 在 Ctrl+C 的 keydown 流程里就可能触发"文件不存在"，
    // 收集编辑器中"正处于选中态"的贴纸路径（多个 widget 带选中 class 时 = 批量选中）。
    // 这是区分"单张选中"和"批量选中"的可靠信号；document 选区在拖拽/点击时总是横跨
    // 所有图片，不能用作批量判断（否则"复制{选中}1 张"会变成把所有图都复制/拖出去）。
    function collectMultiSelectedStickerPaths() {
        try {
            const composer = findMessageComposer();
            if (!composer) return [];
            const wrappers = Array.from(composer.querySelectorAll(
                '.ck-widget_selected, .ck-widget_wrapper_selected, .ProseMirror-selectednode, .selectednode, [data-selected]'
            ));
            const paths = new Set();
            for (const el of wrappers) {
                const imgs = el.matches?.('img, msg-img, [data-local-path], [data-sticker-path]')
                    ? [el]
                    : Array.from(el.querySelectorAll?.('img, msg-img, [data-local-path], [data-sticker-path]') || []);
                for (const img of imgs) {
                    const p = resolveLocalStickerPathFromElement(img);
                    if (p && isLocalStickerPath(p)) paths.add(p);
                }
            }
            return Array.from(paths);
        } catch { return []; }
    }

    // 需要比 copy 事件更早接管。仅当确认选区是本地贴纸时才 preventDefault。
    function handleComposerCopyKeydown(event) {
        try {
            if (event.key !== 'c' && event.key !== 'C') return;
            if (!(event.ctrlKey || event.metaKey)) return;
            if (event.altKey) return;
            if (event.shiftKey) return;
            dlog('info', '[COPY-DEBUG] keydown Ctrl+C 命中, target:', (event.target instanceof Element ? event.target.tagName + '.' + String((event.target.className || '')).slice(0, 80) : String(event.target)));
            if (!isInsideComposer(event.target)) {
                dlog('info', '[COPY-DEBUG] keydown: not inside composer, 放弃');
                return;
            }
            // 主信号 = 编辑器"选中态"widget class（单点=1、批量=多个，QQ 高亮选中的权威信号）；
            // findCopiedLocalStickerPaths 内部已用它做主，选区裁剪只作兜底（覆盖 Ctrl+A 全选等场景）。
            const selectedClassProbe = collectMultiSelectedStickerPaths();
            const stickerPathsFinal = findCopiedLocalStickerPaths(event);
            dlog('info', '[COPY-DEBUG] keydown: 选中态class =', selectedClassProbe.length ? selectedClassProbe : '(空)', '| 最终收集 =', stickerPathsFinal.length ? stickerPathsFinal : '(空)');
            // DOM 探针：每次 keydown 都打印输入框内所有图片类元素的真实结构（排查混合场景拖入表情丢失）
            try {
                const sel = document.getSelection?.();
                const composer = findMessageComposer();
                if (composer) {
                    const probes = [];
                    const probeNode = node => {
                        if (node.nodeType !== 1 || !(node instanceof Element)) return;
                        if (node.tagName === 'IMG' || node.tagName === 'MSG-IMG' || /img|pic|sticker|face/i.test(String(node.className || ''))) {
                            const attrs = {};
                            for (const name of Array.from(node.attributes || [])) {
                                const value = name.value || '';
                                attrs[name.name] = typeof value === 'string' && value.length > 160 ? value.slice(0, 160) + '…' : value;
                            }
                            probes.push({ tag: node.tagName, cls: String(node.className || '').slice(0, 100), attrs });
                        }
                    };
                    composer.querySelectorAll('*').forEach(probeNode);
                    dlog('info', '[COPY-DEBUG] 🧪 DOM探针(每次): 图片元素数=', probes.length, probes);
                }
            } catch { /* ignore */ }
            if (!stickerPathsFinal.length) {
                // 无贴纸路径：记录选区信息便于定位问题
                try {
                    const sel = document.getSelection?.();
                    dlog('info', '[COPY-DEBUG] keydown: 选区 rangeCount =', sel?.rangeCount, ', 公共祖先 =', sel?.rangeCount ? String(sel.getRangeAt(0).commonAncestorContainer?.parentElement?.className || sel.getRangeAt(0).commonAncestorContainer?.nodeName) : '(无)');
                } catch { /* ignore */ }
                return;
            }
            // 找到本地贴纸：接管复制，阻止 QQ 的 keydown 复制流程
            event.preventDefault();
            event.stopImmediatePropagation();
            // 统一走主进程"系统剪贴板 API"（模拟资源管理器 Ctrl+C 文件）
            copyLocalStickerFile(stickerPathsFinal).then(ok => {
                if (ok) {
                    dlog('info', '[COPY-DEBUG] ✅ keydown 剪贴板写入成功:', { count: stickerPathsFinal.length });
                }
            }).catch(() => {});
        } catch (error) {
            dlog('error', 'handleComposerCopyKeydown 异常:', error?.message || error);
        }
    }

    // === 批量拖拽：pointerdown（按下瞬间）抢在 QQ 重置选区前记录"拖前多选" ===
    // ProseMirror 在按住图片开始拖拽时会立刻把选区重置成单节点——等 dragstart 再判断，
    // "用户之前已全选/多选"的信息早就丢了（实测全选后拖拽 rangeImgCount=1）。
    // 所以按下瞬间采样：若此刻存在覆盖 ≥2 张贴纸的非折叠选区，暂存这批路径供拖拽使用。
    let _pendingDragBatch = null;
    let _pendingDragBatchAt = 0;
    function handleStickerDragPrep(event) {
        // 重要：任何"本次不构成批量拖拽"的情况都必须清空 _pendingDragBatch，
        // 否则旧缓存残留 → 下次拖拽命中过期 batch（删掉贴纸后仍拖出历史贴纸的"后遗症"）。
        const clearBatch = () => { _pendingDragBatch = null; };
        try {
            if (!(event.target instanceof Element)) { clearBatch(); return; }
            const composer = findMessageComposer();
            if (!composer) { clearBatch(); return; }
            if (!composer.contains(event.target)) { clearBatch(); return; }
            // 用宽选择器覆盖拖入的消息图（可能只有 data-url / msg-img[data]，不一定有 data-sticker-path）
            const imgs = Array.from(composer.querySelectorAll(
                'msg-img[data], img[data-sticker-injected], [data-local-path], [data-sticker-path], img[data-url]'
            ));
            if (imgs.length < 2) { clearBatch(); return; }
            const sel = document.getSelection?.();
            const r = sel?.rangeCount ? sel.getRangeAt(0) : null;
            if (!r || r.collapsed) { clearBatch(); return; }
            const batch = [];
            let count = 0;
            for (const img of imgs) {
                if (r.intersectsNode && r.intersectsNode(img)) {
                    count++;
                    const p = resolveLocalStickerPathFromElement(img);
                    if (p && isLocalStickerPath(p) && !batch.includes(p)) batch.push(p);
                }
            }
            if (count >= 2 && batch.length >= 2) {
                _pendingDragBatch = batch;
                _pendingDragBatchAt = Date.now();
                dlog('info', '[COPY-DEBUG] 🏷️ 拖前多选采样成功（', batch.length, '）张');
            } else {
                clearBatch();
            }
        } catch { clearBatch(); }
    }

    // 拖拽贴纸到桌面/其他窗口 = 导出真实文件（Electron 主进程 startDrag 多文件）
    let _lastDragAttemptAtMs = 0;
    function handleStickerDragStart(event) {
        try {
            const composer = findMessageComposer();
            if (!composer) return;
            const targetEl = event.target instanceof Element ? event.target : null;
            if (!targetEl) return;
            if (!composer.contains(targetEl)) return;
            const bridge = getBridge();
            if (typeof bridge?.exportLocalStickerFiles !== 'function') return;
            // 精确反查被拖的那张贴纸路径（宽选择器覆盖：贴纸 img / 拖入的消息图 msg-img / img[data-url]）
            const dragImg = targetEl.closest?.(
                'img.editor-el__pic, img[data-sticker-path], img[data-local-path], img[data-url], msg-img[data], [data-local-path]'
            );
            const exactPath = dragImg ? resolveLocalStickerPathFromElement(dragImg) : '';
            if (!exactPath || !isLocalStickerPath(exactPath)) return;
            // === 批量选中检测 ===
            // 只有编辑器层面确实选中了多张贴纸（widget 带选中 class）才整组导出；
            // 否则恒为被拖的那张。不能靠 document 选区（拖拽时总是横跨所有图片）。
            let awaitPaths = [exactPath];
            // 1) 优先"拖前多选"：pointerdown 瞬间采样到的批量（ProseMirror 拖拽时会把
            // 选区重置成单节点，多选信息只在按下瞬间还存在）
            if (_pendingDragBatch && Array.isArray(_pendingDragBatch)
                && _pendingDragBatch.length > 1
                && _pendingDragBatch.includes(exactPath)
                && (Date.now() - _pendingDragBatchAt) < 2000) {
                // 存在性校验：batch 里的路径必须仍在输入框 DOM（防止删掉贴纸后旧缓存残留，
                // 仍拖出历史贴纸的"后遗症"）
                const stillPaths = new Set();
                composer.querySelectorAll(
                    'img[data-sticker-path], img[data-local-path], img[data-url], msg-img[data]'
                ).forEach(el => {
                    const p = resolveLocalStickerPathFromElement(el);
                    if (p) stillPaths.add(p);
                });
                const validBatch = _pendingDragBatch.filter(p => stillPaths.has(p));
                if (validBatch.length > 1 && validBatch.includes(exactPath)) {
                    awaitPaths = Array.from(new Set(validBatch));
                    dlog('info', '[COPY-DEBUG] 🏷️ 命中拖前多选（', awaitPaths.length, '）张，整组导出');
                } else {
                    _pendingDragBatch = null;
                }
            } else {
                // 2) 编辑器当前选中态（多个 widget 带选中 class 时 = 批量）
                const multiSelected = collectMultiSelectedStickerPaths();
                if (multiSelected.length > 1 && multiSelected.includes(exactPath)) {
                    awaitPaths = multiSelected;
                    dlog('info', '[COPY-DEBUG] 🏷️ 检测到批量选中（', multiSelected.length, '）张，整组拖拽导出');
                } else if (composer.querySelectorAll('img[data-sticker-path], [data-local-path]').length >= 2) {
                // 🏷️ 调试探针：输入框里 ≥2 张贴纸却未识别为批量 → 记录选区圈住的贴纸数等
                // 关键信息，用于区分"点选 1 张"与"全选/多选"。下一次实测后据数据定规则。
                try {
                    const sel = document.getSelection?.();
                    const r = sel?.rangeCount ? sel.getRangeAt(0) : null;
                    let rangeImgCount = 0;
                    let draggedInRange = false;
                    const allImgs = Array.from(composer.querySelectorAll('img[data-sticker-path], [data-local-path]'));
                    if (r) {
                        for (const img of allImgs) {
                            if (r.intersectsNode && r.intersectsNode(img)) {
                                rangeImgCount++;
                                if (img === dragImg) draggedInRange = true;
                            }
                        }
                    }
                    dlog('info', '[COPY-DEBUG] 🏷️ 拖拽批量探针:', {
                        selectednode: composer.querySelectorAll('.ProseMirror-selectednode, .selectednode, .ck-widget_selected, [data-selected]').length,
                        rangeCollapsed: !!r && !!r.collapsed,
                        rangeImgCount,
                        draggedInRange,
                        totalImgs: allImgs.length,
                        dragged: String(exactPath).split(/[\\/]/).pop()
                    });
                } catch { /* ignore */ }
                }
            }
            _pendingDragBatch = null;
            // 去重锁：QQ 编辑器渲染时可能对一次拖拽重复触发 dragstart，800ms 内只发一次
            const nowMs = Date.now();
            if (nowMs - _lastDragAttemptAtMs < 800) return;
            _lastDragAttemptAtMs = nowMs;
            if (event.dataTransfer) {
                try { event.dataTransfer.effectAllowed = 'copy'; } catch { /* ignore */ }
            }
            // 必须 preventDefault：取消浏览器对图片本身的默认拖拽，保证只有一个拖拽会话，
            // 否则会和我们主进程的 startDrag 并发抢占 → QQ 直接崩溃（已实测）。
            // 主进程端 startDrag 已全同步执行、无 await，接管时机够快（早期可用版本即此组合：
            // preventDefault + 同步 startDrag + files 数组）。同时 stopImmediatePropagation
            // 拦掉 QQ 自己的拖拽处理（我们是 document 捕获阶段，能拦住所有后续监听器）。
            event.preventDefault();
            event.stopImmediatePropagation();
            dlog('info', '[COPY-DEBUG] ✋ 拖拽贴纸导出文件:', {
                count: awaitPaths.length,
                exact: exactPath,
                files: awaitPaths.map(p => String(p).split(/[\\/]/).pop())
            });
            bridge.exportLocalStickerFiles(awaitPaths).then(result => {
                if (result?.ok !== true) {
                    dlog('error', '[COPY-DEBUG] ❌ 拖拽导出失败:', String(result?.reason || 'unknown'));
                }
            }).catch(() => {});
        } catch (error) {
            dlog('error', 'handleStickerDragStart 异常:', error?.message || error);
        }
    }

    // ===== BUG3：双击输入框贴纸 → 全屏查看器，左右键切换 =====
    // 实测（9.9.33 渲染层已无 openMediaViewer 原生命令）：这版 QQ 的原生查看器对输入框
    // data: URL 贴纸只显示单张、左右键无效，而且没有可用的原生调用可注入完整列表。
    // 改成自建全屏查看器：直接克隆输入框里同一张 img（保留 GIF 动画/正是所见），
    // ←/→ 切换、ESC/点击/双击关闭，纯 DOM 实现不依赖 QQ 内部机制。
    let stickerLightbox = null;
    function closeStickerLightbox() {
        if (!stickerLightbox) return;
        stickerLightbox.remove();
        stickerLightbox = null;
    }
    function openStickerLightbox(entries, startIndex) {
        closeStickerLightbox();
        const list = Array.from(entries);
        let selected = Math.max(0, Math.min(startIndex, list.length - 1));
        let zoom = 1;
        let rotation = 0;
        const layer = document.createElement('div');
        layer.className = 'qls-sticker-lightbox';
        layer.style.cssText = [
            'position:fixed',
            'inset:0',
            'z-index:2147483646',
            'display:flex',
            'flex-direction:column',
            'align-items:stretch',
            'justify-content:space-between',
            'background:rgba(0,0,0,.92)',
            'font:13px/1.5 "Microsoft YaHei UI","Microsoft YaHei",sans-serif',
            'user-select:none'
        ].join(';');
        const topbar = document.createElement('div');
        topbar.style.cssText = 'display:flex;align-items:center;gap:10px;padding:10px 16px;color:rgba(255,255,255,.85);flex:none;';
        const box = document.createElement('div');
        box.style.cssText = 'flex:1 1 auto;min-height:0;overflow:auto;display:grid;place-items:center;position:relative;';
        const meta = document.createElement('div');
        const hint = document.createElement('div');
        hint.style.cssText = 'color:rgba(255,255,255,.45);font-size:12px;';
        const applyTransform = img => {
            if (img) {
                img.style.transform = `scale(${zoom}) rotate(${rotation}deg)`;
                img.style.zIndex = '0';
            }
        };
        const render = () => {
            box.replaceChildren();
            const entry = list[selected];
            if (!entry) return;
            const origin = entry.img || entry.clone;
            let clone = null;
            if (origin && origin.nodeType === 1) {
                clone = origin.cloneNode(true);
            }
            if (clone) {
                clone.removeAttribute('style');
                clone.removeAttribute('width');
                clone.removeAttribute('height');
                clone.style.cssText = 'max-width:88vw;max-height:80vh;width:auto;height:auto;object-fit:contain;transform-origin:center center;transition:transform .15s ease;cursor:zoom-in;';
                box.appendChild(clone);
                applyTransform(clone);
                // 点击图片：切换 1x <-> 2x（再按 Ctrl+滚轮 精细缩放）
                clone.addEventListener('click', e => {
                    e.stopPropagation();
                    zoom = zoom > 1 ? 1 : 2;
                    applyTransform(clone);
                    updateHint();
                });
                clone.addEventListener('dblclick', e => {
                    e.stopPropagation();
                    close();
                });
            } else {
                const holder = document.createElement('div');
                holder.textContent = String(entry.path || '').split(/[\\/]/).pop() || '（无法预览）';
                holder.style.cssText = 'color:rgba(255,255,255,.8);';
                box.appendChild(holder);
            }
            const name = String(entry.path || '').split(/[\\/]/).pop() || '';
            meta.textContent = `第 ${selected + 1} / ${list.length} 张${name ? '　·　' + name : ''}`;
            updateHint();
        };
        const updateHint = () => {
            hint.textContent = zoom > 1
                ? `已放大 ${Math.round(zoom * 100)}% · Ctrl+滚轮缩放 · 滚轮切换 · R 旋转 · 0 还原 · ESC/双击 关闭`
                : '←/→ 上一张/下一张 · 滚轮切换 · 点击图片放大 · Ctrl+滚轮缩放 · R 旋转 · ESC 关闭';
        };
        const step = delta => {
            selected = (selected + delta + list.length) % list.length;
            zoom = 1;
            rotation = 0;
            render();
        };
        const zoomBy = factor => {
            zoom = Math.max(0.25, Math.min(8, zoom * factor));
            const img = box.querySelector('img');
            if (img) applyTransform(img);
            updateHint();
        };
        const rotateBy = deg => {
            rotation = (rotation + deg) % 360;
            const img = box.querySelector('img');
            if (img) applyTransform(img);
            updateHint();
        };
        const close = () => closeStickerLightbox();
        render();
        topbar.append(meta);
        layer.appendChild(topbar);
        layer.appendChild(box);
        const bottombar = document.createElement('div');
        bottombar.style.cssText = 'display:flex;align-items:center;justify-content:center;padding:10px 16px;flex:none;';
        bottombar.appendChild(hint);
        layer.appendChild(bottombar);
        layer.addEventListener('click', close);
        box.addEventListener('click', e => e.stopPropagation());
        layer.addEventListener('wheel', e => {
            e.preventDefault();
            if (e.ctrlKey) {
                zoomBy(e.deltaY > 0 ? 0.9 : 1.1);
            } else {
                step(e.deltaY > 0 ? 1 : -1);
            }
        }, { passive: false });
        document.body.appendChild(layer);
        stickerLightbox = layer; // 存图层元素（close 时 .remove() 用）
        stickerLightbox.step = step;
        stickerLightbox.zoomBy = zoomBy;
        stickerLightbox.rotateBy = rotateBy;
        stickerLightbox.reset = () => { zoom = 1; rotation = 0; render(); };
        stickerLightbox.close = close;
        dlog('info', '[VIEWER-DEBUG] 🖼️ 打开本地贴纸查看器:', {
            count: list.length,
            index: selected,
            hit: list[selected] ? String(list[selected].path).split(/[\\/]/).pop() : '',
            files: list.map(e => String(e.path).split(/[\\/]/).pop())
        });
    }
    function handleLightboxKeydown(event) {
        if (!stickerLightbox) return;
        const key = event.key;
        // 查看器打开时，屏蔽 QQ 的全局快捷键（如 ← 切窗口），不冒泡
        if (event.key === 'Escape' || key === 'ArrowLeft' || key === 'ArrowRight' ||
            key === 'ArrowUp' || key === 'ArrowDown' || key === '+' || key === '-' ||
            key === '=' || key === '_' || key === '0' || key === 'r' || key === 'R') {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
        }
        if (key === 'ArrowRight' || key === 'ArrowDown') { stickerLightbox.step(1); return; }
        if (key === 'ArrowLeft' || key === 'ArrowUp') { stickerLightbox.step(-1); return; }
        if (key === '+' || key === '=') { stickerLightbox.zoomBy(1.25); return; }
        if (key === '-' || key === '_') { stickerLightbox.zoomBy(0.8); return; }
        if (key === '0') { stickerLightbox.reset?.(); return; }
        if (key === 'r' || key === 'R') { stickerLightbox.rotateBy(90); return; }
        if (key === 'Escape') { stickerLightbox.close(); }
    }
    function handleComposerStickerViewerOpen(event) {
        try {
            // 开关：默认关闭（未开启时保留 QQ 自带图片播放器的原始行为）
            if (getConfig().viewerEnabled !== true) return;
            const composer = findMessageComposer();
            if (!composer) return;
            const targetEl = event.target instanceof Element ? event.target : null;
            if (!targetEl || !composer.contains(targetEl)) return;
            const hitEl = targetEl.closest?.(
                'msg-img[data], img.editor-el__pic, img[data-sticker-path], img[data-local-path], img[data-url], img[src*="appimg"], img.editor-el__pic img'
            );
            if (!hitEl) return;
            const hitPath = resolveLocalStickerPathFromElement(hitEl);
            if (!hitPath || !isLocalStickerPath(hitPath)) return;
            // 视频贴纸（webm/mp4）交给 QQ 原生视频查看器，不接管
            if (/\.(webm|mp4|mov)$/i.test(hitPath)) return;
            // 收集输入框内所有可解析本地路径的图片（DOM 顺序）
            const allEls = Array.from(composer.querySelectorAll(
                'msg-img[data], img.editor-el__pic, img[data-sticker-path], img[data-local-path], img[data-url], img[src*="appimg"]'
            ));
            const entries = [];
            let hitIndex = -1;
            for (const el of allEls) {
                const p = resolveLocalStickerPathFromElement(el);
                if (!p || !isLocalStickerPath(p)) continue;
                const isHit = el === hitEl
                    || (el.contains ? el.contains(hitEl) : false)
                    || (hitEl.contains ? hitEl.contains(el) : false);
                if (isHit && hitIndex < 0) {
                    hitIndex = entries.length;
                }
                // img 优先克隆 img 元素本身（有画面/有动画）；wrapper 里取第一个 img
                const img = el.tagName === 'IMG' ? el : (el.querySelector?.('img') || el);
                entries.push({ img, path: p });
            }
            if (hitIndex < 0) return; // 双击的图解析不到本地路径 → 交给 QQ
            // 阻止 QQ 默认的单张查看器，改开我们的全屏查看器
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
            openStickerLightbox(entries, hitIndex);
        } catch (error) {
            dlog('error', 'handleComposerStickerViewerOpen 异常:', error?.message || error);
        }
    }

    function install() {
        if (installed) {
            return;
        }
        installed = true;
        // 检查 bridge 可用性
        const bridge = getBridge();
        const diag = window.__qqntToolboxDiagnostic;
        if (diag) {
            diag.bridgeAvailable = !!(bridge && typeof bridge.readLocalStickerBlob === 'function');
            diag.lastBridgeCheck = Date.now();
        }
        console.log('[QQNT-Toolbox] local-sticker install() 开始执行，bridge可用:', diag?.bridgeAvailable);
        dlog('log', 'install() 开始执行, bridge可用:', diag?.bridgeAvailable);
        // 临时探测：右键图片后 1.2s 检查我们的菜单项是否真的进了 DOM（用于排查消息区不显示）
        if (typeof window !== 'undefined') {
            window.__qlsbMenuProbe = () => {
                try {
                    const roots = walkAllRoots(document);
                    let total = 0;
                    const hits = [];
                    for (const r of roots) {
                        r.querySelectorAll?.('[data-qlsb-item="add-to-sticker"]').forEach(el => {
                            total++;
                            hits.push(`<${el.tagName}>.${String(el.className || '').slice(0, 30)} in ${r === document ? 'document' : 'shadow'}`);
                        });
                    }
                    dlog('info', '🔎 [PROBE] DOM 中"添加到贴纸"菜单项数量=', total, hits.slice(0, 3));
                    return { total, hits: hits.slice(0, 5) };
                } catch { return null; }
            };
        }
        ensureStyle();
        installTooltipDelegation();
        document.addEventListener('contextmenu', handleContextMenu, true);
        document.addEventListener('pointerdown', handlePointerDown, true);
        document.addEventListener('mousedown', suppressReplacedNativeEntry, true);
        document.addEventListener('mouseup', suppressReplacedNativeEntry, true);
        document.addEventListener('click', suppressReplacedNativeEntry, true);
        document.addEventListener('click', handleNativeStickerDirectSend, true);
        document.addEventListener('keydown', handleKeyDown, true);
        window.addEventListener('resize', () => positionPanel());
        // ✅ 提前注册：不依赖打开本地贴纸面板就能工作
        // （打字备注筛选候选栏 + 右键聊天图片弹“添加到本地贴纸”浮动按钮）
        document.addEventListener('input', handleComposerInput, true);
        document.addEventListener('compositionupdate', handleComposerComposition, true);
        document.addEventListener('compositionend', handleComposerInput, true);
        document.addEventListener('keydown', handleComposerKeydown, true);
        // 双击输入框贴纸 → 全屏查看器左右切换（BUG3）
        document.addEventListener('keydown', handleLightboxKeydown, true);
        document.addEventListener('dblclick', handleComposerStickerViewerOpen, true);
        // 点击候选列表外部才关闭（点击列表项本身要交给 item 的 click 处理插入贴纸）
        document.addEventListener('click', (event) => {
            if (suggestionPopup && (!(event.target instanceof Node) || !suggestionPopup.contains(event.target))) {
                closeSuggestionPopup();
            }
        }, true);
        document.addEventListener('contextmenu', handleChatMessageImageContextMenu, true);
        // ✅ 复制输入框内本地贴纸：QQ 默认复制 data: URL 会报"文件不存在"，改为写入真实文件。
        // keydown 拦截优先（QQ 在 Ctrl+C 的 keydown 流程就可能弹"文件不存在"），copy 事件兜底。
        // （原生对比测试已结束：QQ 原生不支持拖拽出文件/复制贴纸，必须由本插件接管。）
        document.addEventListener('keydown', handleComposerCopyKeydown, true);
        document.addEventListener('copy', handleComposerCopy, true);
        // 消息记录区（聊天记录）复制含图消息 → 走同一系统剪贴板，避免 QQ"文件不存在"
        document.addEventListener('keydown', handleMessageCopyKeydown, true);
        document.addEventListener('copy', handleMessageCopy, true);
        // 拖拽贴纸到桌面/其他窗口 → 导出真实文件
        document.addEventListener('dragstart', handleStickerDragStart, true);
        // 拖前多选采样：mousedown 捕获阶段（早于 QQ 的 ProseMirror 重置选区，也早于 pointerdown），
        // 在全选状态下按住图片时，QQ 会在 mousedown 处理里清空选区，必须在此前采样
        document.addEventListener('mousedown', handleStickerDragPrep, true);
        // ✅ 关键修复：install 时预加载 store 数据填充 stickerKeywordIndex
        // 否则用户打字筛选时索引为空（store 还没加载），找不到任何匹配 → 候选栏不弹
        try {
            const config = getConfig();
            dlog('log', 'install 预加载 store, config.enabled:', config.enabled, 'path:', config.path);
            if (config.enabled && config.path) {
                const bridge = getBridge();
                if (typeof bridge?.getLocalStickers === 'function') {
                    dlog('log', '调用 bridge.getLocalStickers');
                    bridge.getLocalStickers({ force: false, accountUin: getAccountUin() })
                        .then(result => {
                            dlog('log', 'getLocalStickers 返回:', { status: result?.status, packCount: result?.stickerPacks?.length || 0 });
                            if (result?.status === 'success' && result.stickerPacks?.length) {
                                store = result;
                                storeConfigKey = getStoreConfigKey();
                                rebuildStickerKeywordIndex();
                                dlog('log', 'install 预加载 store 成功，索引条目数:', stickerKeywordIndex.length);
                            }
                        })
                        .catch(err => { dlog('warn', 'getLocalStickers 失败:', err?.message || err); });
                } else {
                    dlog('warn', 'bridge.getLocalStickers 不可用');
                }
            }
        } catch (e) { dlog('warn', 'install 预加载异常:', e?.message || e); }
        sync();
    }

    async function refresh(force = true) {
        if (root && !root.hidden) {
            return await loadStore(force);
        }
        const bridge = getBridge();
        const result = typeof bridge?.getLocalStickers === 'function'
            ? await bridge.getLocalStickers({ force, accountUin: getAccountUin() })
            : null;
        if (result) {
            store = result;
            storeConfigKey = getStoreConfigKey();
        }
        return result;
    }

    function releasePreview(filePath) {
        for (const video of root?.querySelectorAll?.('video[data-sticker-path]') || []) {
            if (video.dataset.stickerPath === filePath) {
                video.pause();
                video.removeAttribute('src');
                video.load();
            }
        }
    }

    return {
        close,
        install,
        open,
        refresh,
        releasePreview,
        sync
    };
}
