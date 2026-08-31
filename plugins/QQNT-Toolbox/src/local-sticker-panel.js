// ================================================================
// 本地贴纸功能模块加载清单（本文件是渲染端模块，由 renderer.js 引入；
// 各子模块的用途说明见每个文件头部的注释）：
//   ./local-sticker/config.js        - 贴纸面板配置常量与归一化
//   ./local-sticker/bridge.js        - 桥接口获取（window.qqnt_toolbox，IPC 转发）
//   ./local-sticker/dlog.js          - 调试日志（console + 内存缓冲 + 文件）
//   ./local-sticker/path-utils.js    - 贴纸/缩略图路径、URL、协议判断工具
//   ./local-sticker/image-cache.js   - 图片内存缓存 + 缩略图生成 + 预览 src 填充
//   ./local-sticker/svg-icons.js     - SVG 图标工厂
//   ./local-sticker/composer-utils.js - 编辑器交互工具（查找/粘贴/拖拽/schema注入等纯函数）
//   ./local-sticker/image-source.js   - 图片源解析（DOM → 磁盘路径/远程 URL）
//   ./local-sticker/tooltip.js        - 浮动诊断 Tooltip（body 级，不受容器裁剪）
//   ./local-sticker/lightbox.js       - 全屏贴纸查看器（双击输入框贴纸，左右切换/缩放/旋转）
//   ./chat-toolbar-entry.js          - 原生聊天工具栏入口（贴纸面板挂载点）
//   ./control-label-match.js         - 工具栏控件标签匹配（由 composer-utils.js 间接使用）
// ================================================================
import {
    bindNativeChatToolbarAction,
    createNativeChatToolbarEntry,
    findNativeChatToolbar
} from './chat-toolbar-entry.js';
import {
    PANEL_ID,
    STYLE_ID,
    ENTRY_CLASS,
    LEFT_ENTRY_TARGET_SELECTORS,
    RIGHT_ENTRY_TARGET_SELECTORS,
    normalizeLocalStickerPanelConfig
} from './local-sticker/config.js';
import { getBridge } from './local-sticker/bridge.js';
import { dlog } from './local-sticker/dlog.js';
import {
    localStickerFileUrl,
    isVideoStickerPath,
    isDirectSendGesture,
    getThumbnailDiskPath,
    getThumbnailUrl,
    normalizeThumbToOri,
    resolveStickerPathFromImg,
    cacheStickerDataUrl,
    getStickerPathByDataUrl
} from './local-sticker/path-utils.js';
import {
    normalizeImageSrcFromAnyUrl,
    extractImageSourceFromElement,
    normalizeToOriginal
} from './local-sticker/image-source.js';
import {
    showFloatTooltip,
    hideFloatTooltip,
    installTooltipDelegation
} from './local-sticker/tooltip.js';
import { createStickerLightbox } from './local-sticker/lightbox.js';
import {
    requestBlobPreload,
    getCachedBlobUrl,
    getPreloadQueueLength,
    getOriginalPreviewUrl,
    invalidateBlobCache,
    clearBlobCaches,
    generateAndSaveThumbnail,
    initPreviewSrc
} from './local-sticker/image-cache.js';
import {
    createIconButton,
    applyLocalStickerEntryGlyph
} from './local-sticker/svg-icons.js';
// 编辑器交互工具（编辑器查找 / 粘贴 / 拖拽 / schema 注入 / DOM 兜底 / 预览构建等纯函数）
// 已独立到 local-sticker/composer-utils.js，本文件从这里引入
import {
    createElement,
    createStickerPreview,
    findNativeEmojiToolbarEntry,
    findProseMirrorEditor,
    findMessageComposer,
    pasteFileToComposer,
    dropFileOnComposer,
    tryInsertViaEditorSchemas,
    tryInsertDomImageFallback,
    guessImageMime,
    countComposerMedia,
    findNativeSendButton,
    findNativeEmojiPanel,
    isNativeDefaultEmojiPanel,
    packIdentity,
    consumeEvent
} from './local-sticker/composer-utils.js';

// 向后兼容导出（local-sticker-manager.js 等仍从本文件引用）
export { localStickerFileUrl, normalizeLocalStickerPanelConfig };
// 向后兼容导出：findProseMirrorEditor 现实现于 composer-utils.js，这里再导出给 renderer.js 使用
export { findProseMirrorEditor };

// 模块级基础设施（桥接口 / 调试日志 / 配置 / 图片缓存 / 图标 / 编辑器交互工具）
// 已独立到 local-sticker/ 子目录，详见顶部「功能模块加载清单」。
// 以下是仍留在本文件的贴纸插入状态机 / 复制导出 / 面板控制器实现（后续可继续拆分）：
//   贴纸插入结果追踪（最近插入、DOM 打标、data URL 缓存）、
//   insertLocalStickerIntoComposer / insertLocalVideoIntoComposer、
//   以及 createLocalStickerController 面板控制器。

// ================================================================
// 贴纸插入结果追踪系统
// ================================================================

let _insertingLock = false;
// 最近成功插入的贴纸路径队列（复制拦截兜底：DOM 解析不到时回退用它）。
// 记录最近 12 张、30 秒内，可覆盖"连续插入多张 → 全选 → Ctrl+C"的场景。
const _RECENT_INSERTED_MAX = 12;
const _RECENT_INSERTED_TTL = 30000;
const _lastInsertedStickerPaths = []; // [{path, at}]

/** 记录最近插入的贴纸路径 */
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
        const mapped = getStickerPathByDataUrl(dataUrl);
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

// ===== 复制用的 data URL 缓存（已抽离到 local-sticker/path-utils.js：cacheStickerDataUrl /
//      getStickerPathByDataUrl / normalizeThumbToOri / resolveStickerPathFromImg） =====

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

// ================================================================
// 本地贴纸面板控制器（核心 UI 逻辑）
// 作用：负责贴纸面板的渲染、与编辑器/工具栏的交互、右键菜单注入、
//       批量选图导出、复制/拖拽导出、贴纸查看器、联想输入等全部
//       面板端功能。内部按功能划分若干子函数，各子段见函数名注释。
// ================================================================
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
    let activePackKey = '';         // 当前显示内容的分组（真正切换进去的分组）
    let highlightedPackKey = '';    // 分组栏高亮选择（滚轮/方向键导航，Enter 才真正切换）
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
    let _batchInsertActive = false;   // 批量拖入输入框进行中（静默 remember，避免面板闪空白）
    let _batchSelected = new Set();  // 已选贴纸路径
    let _batchOrder = [];            // 保持点选顺序的路径数组
    let _batchBar = null;            // 批量操作条 DOM（面板内容区顶部）
    let _batchRangeAnchor = '';      // SHIFT 范围选取锚点（最后一次普通点击的贴纸路径）
    // ===== 分组拖拽排序 =====
    let packDrag = null;            // 分组拖拽会话（pointerId / button / 起始坐标 / 是否移动过 / ghost）
    let _lastPackDragEnd = 0;       // 最近一次分组拖拽结束时间戳（用于抑制松手后的误点击切分组）
    let packDragAutoScrollFrame = 0; // 分组拖拽边缘自动滚动 rAF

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
        highlightedPackKey = activePackKey; // 真正切换后高亮跟随（导航仅移动高亮，不触发这里）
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
            if (getPreloadQueueLength() >= 800) {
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
                if (scrollBottom > renderedH) {
                    // 视口超出已渲染内容（快速跳转/End/恢复位置）：
                    // 渲染到覆盖视口为止，避免"只追加一批后无后续 scroll 事件 → 视口空白卡住"
                    renderToViewport();
                    return;
                }
                if (scrollBottom >= renderedH - 600) {
                    // 拖到已渲染内容末尾 → 追加一批
                    appendBatch();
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

        updatePackBarHighlight();
        // 聚焦当前分组按钮，打开面板后左右键可直接激活预选
        if (activePackKey) focusPackButton(activePackKey);
    }

    function renderPackBar(packs) {
        const actions = packBar.querySelector('.qls-actions');
        const prevList = packBar.querySelector('.qls-pack-list');
        // 重建前保存分组栏横向滚动位置（排序/重排后视野不丢失）
        const prevScrollLeft = prevList instanceof HTMLElement ? prevList.scrollLeft : 0;
        prevList?.remove();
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
            // 分组拖拽排序：pointer 事件实现横向拖拽换位（拖完松手才落盘保存）。
            // 注意：move/up/cancel 委托绑定在 list 容器上（capture 也设在 list 上），
            // 因为拖拽中按钮会被 insertBefore 移动，把 capture 设在容器上更稳定，
            // 能保证 pointer 事件流不中断，支持连续拖拽多格
            button.addEventListener('pointerdown', e => startPackDrag(e, button));
            list.append(button);
        }
        packBar.insertBefore(list, actions);
        // 恢复分组栏横向滚动位置
        if (prevScrollLeft > 0) {
            list.scrollLeft = prevScrollLeft;
        }
        // 分组栏滚轮：只移动高亮选择 + 视野（不真正切换分组，Enter 才切换）
        list.addEventListener('wheel', e => {
            const delta = e.deltaY || e.deltaX;
            if (!delta) return;
            e.preventDefault();
            navigatePackHighlight(delta > 0 ? 1 : -1);
        }, { passive: false });
        // 拖拽事件委托在容器上：capture 设在 list（拖拽期间不会被 insertBefore 移动），
        // 事件流稳定不中断，支持连续拖拽多格
        list.addEventListener('pointermove', updatePackDrag);
        list.addEventListener('pointerup', endPackDrag);
        list.addEventListener('pointercancel', cancelPackDrag);
    }

    // 分组栏高亮导航（滚轮/左右方向键）：只移动高亮选择 + 滚动视野，
    // 不调用 renderPack（不切换分组内容、不触发大量表情加载）
    // 起始点：当前高亮 → 当前分组 → 第一个分组（打开面板后直接按左右键即可激活）
    function navigatePackHighlight(dir) {
        const packs = store?.stickerPacks;
        if (!Array.isArray(packs) || packs.length < 2) return;
        let idx = packs.findIndex(p => packIdentity(p) === highlightedPackKey);
        if (idx < 0) idx = packs.findIndex(p => packIdentity(p) === activePackKey);
        if (idx < 0) idx = 0;
        const next = idx + dir;
        if (next < 0 || next >= packs.length) return;
        highlightedPackKey = packIdentity(packs[next]);
        updatePackBarHighlight();
        // 把焦点移到高亮按钮（focus outline 跟随预选，用户看到"选中框"跟着导航走）
        focusPackButton(highlightedPackKey);
    }

    // 让分组栏状态跟随 highlightedPackKey（预选条）和 activePackKey（当前分组框）
    // data-preview  = 预选条（下划线），跟随导航但不切换内容
    // data-active   = 当前分组框（背景高亮），标记真正进入的分组
    function updatePackBarHighlight() {
        const list = packBar.querySelector('.qls-pack-list');
        if (!(list instanceof HTMLElement)) return;
        for (const button of list.querySelectorAll('.qls-pack')) {
            const isPreview = button.dataset.packKey === highlightedPackKey;
            const isCurrent = button.dataset.packKey === activePackKey;
            button.dataset.preview = String(isPreview);
            button.dataset.active = String(isCurrent);
            // aria-pressed 反映当前分组（回车确认后），而非预选
            button.setAttribute('aria-pressed', String(isCurrent));
        }
        scrollPackIntoView(highlightedPackKey);
    }

    // 聚焦到指定分组按钮（让 focus outline 选中框跟随）
    function focusPackButton(packKey) {
        const list = packBar.querySelector('.qls-pack-list');
        if (!(list instanceof HTMLElement)) return;
        const button = list.querySelector(`.qls-pack[data-pack-key="${CSS.escape(String(packKey || ''))}"]`);
        if (button instanceof HTMLElement) {
            button.focus({preventScroll: true});
        }
    }

    // ===== 分组拖拽排序（横向一行，按 x 坐标相邻交换 + ghost 跟手 + 边缘自动滚动） =====
    function startPackDrag(event, button) {
        if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) {
            return;
        }
        if (packDrag) {
            return;
        }
        const list = button?.parentElement;
        if (!(list instanceof HTMLElement)) {
            return;
        }
        // 注意：这里不创建 ghost、不启动自动滚动——只有真正拖动（updatePackDrag 里 moved=true）才创建，
        // 保证"点一下 = 正常切换分组"，"按住拖动 = 拖拽排序"
        packDrag = {
            pointerId: event.pointerId,
            button,
            list,
            ghost: null,
            startX: event.clientX,
            startY: event.clientY,
            lastX: event.clientX,
            lastY: event.clientY,
            moved: false
        };
        // 注意：这里不 setPointerCapture——一旦在每次 pointerdown（包括普通点击）时 capture，
        // 后续 click 事件会被重定向到 list 容器，handlePanelClick 里 closest('.qls-pack')
        // 找不到按钮，导致"点击分组进不去"。capture 只在真正开始拖动时才设置（见 activatePackDragVisuals）。
        // 这里也不 preventDefault，避免阻断正常的"点击切分组"；
        // 只有真正拖拽过（endPackDrag 里 moved=true）才抑制后续 click
    }

    // 真正开始拖动时才调用：设置 pointer capture（保证事件流稳定）+ 创建跟手 ghost + 启动边缘自动滚动 rAF
    function activatePackDragVisuals() {
        const drag = packDrag;
        if (!drag || !(drag.button instanceof HTMLElement) || !(drag.list instanceof HTMLElement)) {
            return;
        }
        // capture 设在 list 容器上（拖拽期间 list 不会被 insertBefore 移动），
        // 事件流稳定，保证 pointermove/pointerup 持续派发到 list 的委托监听器。
        // 仅在此处（真正拖动时）设置，普通点击不 capture，click 才能正常命中分组按钮
        try {
            drag.list.setPointerCapture?.(drag.pointerId);
        } catch { /* ignore */ }
        try {
            const rect = drag.button.getBoundingClientRect();
            const ghost = drag.button.cloneNode(true);
            ghost.classList.add('qls-reorder-ghost');
            ghost.setAttribute('aria-hidden', 'true');
            ghost.style.left = `${rect.left}px`;
            ghost.style.top = `${rect.top}px`;
            ghost.style.width = `${rect.width}px`;
            ghost.style.height = `${rect.height}px`;
            document.body.append(ghost);
            drag.ghost = ghost;
        } catch { /* ignore */ }
        packDragAutoScrollFrame = requestAnimationFrame(runPackDragAutoScroll);
    }

    function runPackDragAutoScroll() {
        const drag = packDrag;
        if (!drag || !(drag.list instanceof HTMLElement)) {
            packDragAutoScrollFrame = 0;
            return;
        }
        const rect = drag.list.getBoundingClientRect();
        const edge = 40;
        const x = drag.lastX;
        let delta = 0;
        if (x < rect.left + edge) {
            delta = -Math.ceil((rect.left + edge - x) / 4);
        } else if (x > rect.right - edge) {
            delta = Math.ceil((x - rect.right + edge) / 4);
        }
        if (delta) {
            const step = Math.max(-20, Math.min(20, delta));
            drag.list.scrollLeft += step;
        }
        packDragAutoScrollFrame = requestAnimationFrame(runPackDragAutoScroll);
    }

    function updatePackDrag(event) {
        const drag = packDrag;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        drag.lastX = event.clientX;
        drag.lastY = event.clientY;
        if (!drag.moved && Math.hypot(event.clientX - drag.startX, event.clientY - drag.startY) < 5) {
            return;
        }
        if (!drag.moved) {
            // 首次越过阈值：真正开始拖动，此时才创建 ghost / 启动自动滚动
            drag.moved = true;
            activatePackDragVisuals();
        }
        // ghost 跟手
        if (drag.ghost instanceof HTMLElement) {
            drag.ghost.style.transform =
                `translate3d(${event.clientX - drag.startX}px, ${event.clientY - drag.startY}px, 0)`;
        }
        const button = drag.button;
        const list = drag.list;
        if (!(button instanceof HTMLElement) || !(list instanceof HTMLElement)) {
            return;
        }
        // 越过下一个分组中点 → 往后换；越过上一个分组中点 → 往前换（避免来回横跳）
        const next = button.nextElementSibling;
        if (next instanceof HTMLElement && next.classList.contains('qls-pack')) {
            const rect = next.getBoundingClientRect();
            if (event.clientX > rect.left + rect.width / 2) {
                list.insertBefore(button, next.nextElementSibling);
                return;
            }
        }
        const prev = button.previousElementSibling;
        if (prev instanceof HTMLElement && prev.classList.contains('qls-pack')) {
            const rect = prev.getBoundingClientRect();
            if (event.clientX < rect.left + rect.width / 2) {
                list.insertBefore(button, prev);
            }
        }
    }

    function endPackDrag(event) {
        const drag = packDrag;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        packDrag = null;
        if (packDragAutoScrollFrame) {
            cancelAnimationFrame(packDragAutoScrollFrame);
            packDragAutoScrollFrame = 0;
        }
        if (drag.ghost instanceof HTMLElement) {
            drag.ghost.remove();
        }
        const list = drag.button?.parentElement;
        try {
            list?.releasePointerCapture?.(event.pointerId);
        } catch { /* ignore */ }
        if (!drag.moved) {
            // 未拖拽（普通点击）：不 preventDefault——取消 pointerup 会抑制后续 click，
            // 导致"点击分组进不去"。仅真正拖拽过才阻止误触发的 click。
            return;
        }
        event.preventDefault?.();
        _lastPackDragEnd = performance.now();
        // 从 DOM 顺序收集新分组顺序 → 落盘保存
        if (!(list instanceof HTMLElement)) {
            return;
        }
        const orderedKeys = Array.from(list.querySelectorAll('.qls-pack[data-pack-key]'))
            .map(b => String(b.dataset.packKey || ''));
        if (orderedKeys.length >= 2) {
            persistPackOrder(orderedKeys);
        }
    }

    function cancelPackDrag(event) {
        const drag = packDrag;
        if (!drag || drag.pointerId !== event.pointerId) {
            return;
        }
        packDrag = null;
        if (packDragAutoScrollFrame) {
            cancelAnimationFrame(packDragAutoScrollFrame);
            packDragAutoScrollFrame = 0;
        }
        if (drag.ghost instanceof HTMLElement) {
            drag.ghost.remove();
        }
        try {
            drag.button?.parentElement?.releasePointerCapture?.(event.pointerId);
        } catch { /* ignore */ }
    }

    // 保存分组顺序：把 packKey 数组映射成 dirPath 数组后调桥接接口，成功后用返回 store 重排分组栏
    function persistPackOrder(orderedPackKeys) {
        const packs = Array.isArray(store?.stickerPacks) ? store.stickerPacks : [];
        const byKey = new Map(packs.map(p => [packIdentity(p), p]));
        const orderedPaths = orderedPackKeys
            .map(key => byKey.get(key)?.dirPath)
            .filter(Boolean);
        if (!orderedPaths.length) {
            return;
        }
        const update = getBridge()?.updateLocalStickerPackOrder;
        if (typeof update !== 'function') {
            if (!root.hidden) {
                setNotice('分组排序接口不可用（桥接未初始化）', true);
            }
            return;
        }
        Promise.resolve(update(orderedPaths, getAccountUin()))
            .then(result => {
                if (result?.ok === true) {
                    if (!root.hidden) {
                        setNotice('分组排序已保存', false);
                    }
                    if (result?.store?.status === 'success') {
                        store = result.store;
                        storeConfigKey = getStoreConfigKey();
                        renderPackBar(store.stickerPacks || []);
                        // 重排后保持当前选中分组高亮
                        for (const b of packBar.querySelectorAll('.qls-pack')) {
                            const selected = b.dataset.packKey === activePackKey;
                            b.dataset.active = String(selected);
                            b.setAttribute('aria-pressed', String(selected));
                        }
                    }
                } else {
                    if (!root.hidden) {
                        setNotice('分组排序保存失败：' + (result?.msg || result?.reason || String(result || '')), true);
                    }
                    options.onError?.({ message: 'update pack order failed: ' + (result?.reason || '') });
                    loadStore(true, false); // 回滚显示到磁盘顺序
                }
            })
            .catch(error => {
                options.onError?.(error);
                loadStore(true, false);
            });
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
            // 批量插入（一次拖入多张）时静默：不逐张整组重渲染，避免面板闪空白
            if (!root.hidden && result?.store?.status === 'success' && !_batchInsertActive) {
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
            // 非批量模式：CTRL/Command/SHIFT + 左击 → 快速进入批量选择状态并选中该贴纸。
            // 进入后无需再按住修饰键：左击=单选切换，SHIFT+左击=范围选择
            if (event.ctrlKey || event.metaKey || event.shiftKey) {
                enterBatchMode(sticker.dataset.stickerPath);
                return;
            }
            activateSticker(sticker.dataset.stickerPath, event);
            return;
        }
        const packButton = event.target.closest?.('.qls-pack[data-pack-key]');
        if (packButton && root.contains(packButton)) {
            // 拖拽排序刚结束：抑制本次点击（防止松手后误切分组）
            if (performance.now() - _lastPackDragEnd < 250) {
                return;
            }
            const pack = store?.stickerPacks?.find(item =>
                packIdentity(item) === packButton.dataset.packKey
            );
            if (pack) {
                // 点击相同分组：不强制刷新（避免重复渲染卡顿），只同步高亮/焦点
                if (packIdentity(pack) === activePackKey) {
                    updatePackBarHighlight();
                    return;
                }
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
            // 行"右端"（x 超过当前行最后一个元素、y 仍在本行内）：目标是"本行行尾"，
            // 等价于插到下一行第一个元素之前；而不是 append 到整组末尾——
            // append 会把被拖贴纸从行中间瞬间甩到最底部 → 几何每帧翻转 →
            // 双帧确认在"行尾/下一行首"来回横跳 → 右端/窗口边缘疯狂抽搐。
            if (!decided && nextRowIndex >= 0 && nextRowIndex < rows.length) {
                const nextRow = rows[nextRowIndex];
                nextRow.items.sort((a, b) => a.rect.left - b.rect.left);
                if (nextRow.items.length) {
                    insertBefore = nextRow.items[0].button;
                    decided = true;
                }
            }
        }
        const gridRect = grid.getBoundingClientRect();
        const insidePanel = x >= gridRect.left - 24 && x <= gridRect.right + 24
            && y >= gridRect.top - 24 && y <= gridRect.bottom + 24;
        // 底部+右侧"空白区"（指针在最后一行下方 或 超出网格右界）：
        // 该区域没有可落位的格子，唯一目标是"末尾插入"。用 endZone 标记（滞后）——
        // 一旦进入整区就固定为末尾落点，指针在区内微动不再于"append/换行中点"之间横跳 → 不再抽搐；
        // 移出该区后自动恢复正常落点。
        try {
            const lastRow = rows[rows.length - 1];
            const lastItem = lastRow && lastRow.items.length ? lastRow.items[lastRow.items.length - 1] : null;
            const lastRowBottom = lastRow ? lastRow.bottom : gridRect.bottom;
            const lastItemRight = lastItem ? lastItem.rect.right : gridRect.right;
            session.endZone = (
                (x > gridRect.right - 4) ||                                     // 超出网格右边界
                (y > lastRowBottom - 6) ||                                      // 低于最后一行元素底部（整个网格下方空白区）
                (y > lastRowBottom - 12 && x > lastItemRight - 40)              // 最后一行下方右侧空白
            );
        } catch { session.endZone = false; }
        if (insidePanel) {
            // 单张与批量统一走"双帧确认"落位：消除上下两行贴纸之间的来回横跳，
            // 拖拽过程依旧即时跟手（仅要求连续两帧同一落点才真正移动 DOM）
            if (batchDrag) {
                // 批量整组移动：先只做几何计算（不碰 DOM），落点连续两帧一致才真正移动
                applyBatchDragMove(grid, buttons, insertBefore, session);
            } else {
                applySingleDragMove(grid, buttons, insertBefore, session);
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
        // 底部/右侧空白区：固定末尾落点（稳定），其余区域走双帧确认
        const gap = session.endZone ? others.length : batchGapIndex(others, insertBefore);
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

    // 单张拖拽落位：与批量一致的双帧确认
    // （消除"两个贴纸之间/上下行之间"落点每帧横跳导致的抖动；
    //  只有连续两帧同一落点才移动 DOM，拖拽因此跟手且稳定）
    function applySingleDragMove(grid, others, insertBefore, session) {
        const source = session.stickerButton;
        if (!source) return;
        // 底部/右侧空白区：固定末尾落点（稳定）
        const gap = session.endZone ? others.length : batchGapIndex(others, insertBefore);
        if (gap === session.batchGap) { session.batchPendingGap = null; return; }
        if (session.batchPendingGap === gap) {
            // 连续两帧同一落点 → 落位
            session.batchGap = gap;
            session.batchPendingGap = null;
            const anchor = others[gap] || null;
            if (anchor && anchor.isConnected) grid.insertBefore(source, anchor);
            else grid.append(source);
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
            // 滚动跟随：滚动时也重算落点，贴纸跟手滚动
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
            // 批量模式下拖拽已选中的贴纸 → 整组插入输入框（逐张错峰插入，避免打断 ProseMirror 提交）
            if (_batchMode && _batchSelected.has(stickerPath)) {
                const groupPaths = selectedBatchPaths();
                if (groupPaths.length > 1) {
                    dlog('log', '批量拖拽整组插入输入框:', groupPaths.length, '张');
                    // 构造与"点击插入"等价的假事件：ctrlKey=true 保持面板不关、按实际 dragout 手势判定
                    const dragEv = {
                        ctrlKey: true,
                        altKey: event && 'altKey' in event ? !!event.altKey : true,
                        type: 'drag'
                    };
                    _batchInsertActive = true;
                    groupPaths.forEach((p, idx) => {
                        window.setTimeout(() => {
                            try { activateSticker(p, dragEv); } catch { /* ignore */ }
                        }, idx * 140);
                    });
                    const doneAt = groupPaths.length * 140 + 160;
                    // 结束后退出静默并关面板
                    window.setTimeout(() => { _batchInsertActive = false; try { close(); } catch {} }, doneAt);
                    return { movedOutside: true, dragOutToComposer: true, batchInsert: groupPaths.length };
                }
            }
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
        clearBlobCaches();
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
            invalidateBlobCache(filePath);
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
        _batchRangeAnchor = initialPath || ''; // 初始点击的表情作为锚点，SHIFT+左击下一个可直接范围选择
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
                const okCount = list.length - errors.length;
                if (errors.length) {
                    setNotice(`移动完成（${okCount}/${list.length} 成功），${errors.length} 张失败`, true);
                } else if (list.length > 1) {
                    setNotice(`已移动到目标分组（${okCount}/${list.length} 成功）`, false);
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
            // 放到最后：与"移至最前"对称，把贴纸移到分组末尾（支持批量）
            actions.push({
                label: _batchMode && _batchSelected.has(stickerPath) && _batchSelected.size > 1
                    ? `放到最后（${_batchSelected.size}）`
                    : '放到最后',
                run: () => {
                    if (_batchMode && _batchSelected.has(stickerPath)) {
                        moveStickersToBack(selectedBatchPaths());
                    } else {
                        moveStickerToBack(stickerPath);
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
                label: _batchMode && _batchSelected.has(stickerPath) && _batchSelected.size > 1
                    ? `移动到…（${_batchSelected.size}）`
                    : '移动到…',
                run: () => {
                    if (_batchMode && _batchSelected.has(stickerPath) && _batchSelected.size > 1) {
                        openStickerMoveDialog(selectedBatchPaths());
                    } else {
                        openStickerMoveDialog(stickerPath);
                    }
                }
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
        // 分组右键：显示排序菜单（🢢最左 / 左移🢦 / 右移🢧 / 最右🢣）
        const packButton = event.target.closest?.('.qls-pack[data-pack-key]');
        if (packButton && root.contains(packButton)) {
            showPackContextMenu(event, packButton);
            return;
        }
        // 标题栏右键：显示"重命名分组"（等同于双击标题编辑）
        if (currentPack?.dirPath && currentPack.recent !== true && event.target.closest?.('.qls-header')) {
            openContextMenu(event, [
                {
                    label: '重命名分组',
                    run: () => openPackRenameDialog()
                }
            ]);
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
            label: '清理内存缓存',
            run: () => {
                clearStickerBlobCache();
                loadStore(true, false);
                setNotice('缓存已清理', false);
            }
        });
        openContextMenu(event, actions);
    }

    // 分组右键菜单：提供分组排序操作（🢢最左 / 左移🢦 / 右移🢧 / 最右🢣）
    function showPackContextMenu(event, packButton) {
        const packKey = String(packButton.dataset.packKey || '');
        const packs = Array.isArray(store?.stickerPacks) ? store.stickerPacks : [];
        const index = packs.findIndex(p => packIdentity(p) === packKey);
        if (index < 0) {
            return;
        }
        const total = packs.length;
        const actions = [
            {
                label: '🢢 最左',
                run: () => movePackToEdge(packKey, 'start')
            },
            {
                label: '左移🢦',
                run: () => movePackBy(packKey, -1)
            },
            {
                label: '右移🢧',
                run: () => movePackBy(packKey, 1)
            },
            {
                label: '最右🢣',
                run: () => movePackToEdge(packKey, 'end')
            }
        ];
        openContextMenu(event, actions);
    }

    // 分组排序：把某个分组左移/右移一位（移动后把该分组滚动进可视区域，方便确认移动成功）
    function movePackBy(packKey, delta) {
        const packs = Array.isArray(store?.stickerPacks) ? [...store.stickerPacks] : [];
        const index = packs.findIndex(p => packIdentity(p) === packKey);
        if (index < 0) {
            return;
        }
        const target = index + delta;
        if (target < 0 || target >= packs.length) {
            return;
        }
        const [item] = packs.splice(index, 1);
        packs.splice(target, 0, item);
        renderPackBar(packs);
        scrollPackIntoView(packKey);
        persistPackOrder(packs.map(p => packIdentity(p)));
    }

    // 分组排序：把某个分组移到最左 / 最右（移动后把该分组滚动进可视区域，方便确认移动成功）
    function movePackToEdge(packKey, edge) {
        const packs = Array.isArray(store?.stickerPacks) ? [...store.stickerPacks] : [];
        const index = packs.findIndex(p => packIdentity(p) === packKey);
        if (index < 0) {
            return;
        }
        const [item] = packs.splice(index, 1);
        if (edge === 'start') {
            packs.unshift(item);
        } else {
            packs.push(item);
        }
        renderPackBar(packs);
        scrollPackIntoView(packKey);
        persistPackOrder(packs.map(p => packIdentity(p)));
    }

    // 把某个分组按钮滚动进分组栏可视区域（只滚分组栏自己的 scrollLeft，不动页面其他滚动容器）
    function scrollPackIntoView(packKey) {
        try {
            const list = packBar.querySelector('.qls-pack-list');
            const button = list?.querySelector(`.qls-pack[data-pack-key="${CSS.escape(String(packKey || ''))}"]`);
            if (!(list instanceof HTMLElement) || !(button instanceof HTMLElement)) {
                return;
            }
            const listRect = list.getBoundingClientRect();
            const btnRect = button.getBoundingClientRect();
            if (btnRect.left < listRect.left) {
                list.scrollLeft += btnRect.left - listRect.left;
            } else if (btnRect.right > listRect.right) {
                list.scrollLeft += btnRect.right - listRect.right;
            }
        } catch { /* ignore */ }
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

    // 把贴纸移到分组末尾（与 moveStickerToFront 对称）
    function moveStickerToBack(stickerPath) {
        const pack = currentPack;
        if (!pack?.dirPath || !Array.isArray(pack.stickers)) {
            return;
        }
        const ordered = [
            ...pack.stickers.map(sticker => sticker.path).filter(path => path !== stickerPath),
            stickerPath
        ];
        const grid = _currentGrid;
        if (grid instanceof HTMLElement) {
            try {
                const targetButton = grid.querySelector(`.qls-sticker[data-sticker-path="${CSS.escape(stickerPath)}"]`);
                if (targetButton) {
                    grid.appendChild(targetButton);
                }
            } catch { /* ignore */ }
        }
        persistStickerOrder(pack.dirPath, ordered);
    }

    // 批量"放到最后"：把选中的贴纸（按当前 DOM 顺序）整体移到网格末尾
    function moveStickersToBack(paths) {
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
                ...pack.stickers.map(sticker => sticker.path).filter(path => !movedSet.has(path)),
                ...selectedInDom
            ];
            const selectedButtons = gridButtons.filter(button => listed.has(button.dataset.stickerPath));
            for (const button of selectedButtons) {
                grid.appendChild(button);
            }
        } else {
            ordered = [
                ...pack.stickers.map(sticker => sticker.path).filter(path => !listed.has(path)),
                ...list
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

    function openStickerRenameDialog(currentLabel, onConfirm, onCancel, dialogTitle) {
        const layer = document.createElement('div');
        layer.className = 'qls-dialog-layer qls-rename-layer';
        layer.style.cssText = 'position:fixed;inset:0;z-index:2147483647;background:rgba(0,0,0,.4);display:grid;place-items:center;font:13px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;';
        const themeBg = 'var(--bg_top_light, var(--background-05, #ffffff))';
        const themeFg = 'var(--text-primary, var(--text-01, #1f2329))';
        const themeMuted = 'var(--text-secondary, #8a8f99)';
        const themeBorder = 'var(--border-level-1-color, rgba(127,127,127,.18))';
        const dialog = document.createElement('div');
        dialog.style.cssText = `width:min(360px,calc(100vw - 32px));padding:18px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:8px;background:${themeBg};color:${themeFg};box-shadow:0 14px 42px rgba(0,0,0,.24);`;
        const isPackRename = dialogTitle === '修改分组名称(文件夹名称)';
        const hint = isPackRename
            ? '输入新名称，文件夹与分组名将同步更名'
            : '留空将恢复为文件名';
        dialog.innerHTML = `
            <div style="font-weight:600;margin-bottom:10px;">${dialogTitle || '修改贴纸备注'}</div>
            <div style="font-size:12px;color:${themeMuted};margin-bottom:6px;">${hint}</div>
            <input type="text" data-role="input" placeholder="${isPackRename ? '请输入新名称' : '请输入备注名'}" style="width:100%;height:32px;padding:0 10px;box-sizing:border-box;border:1px solid ${themeBorder};border-radius:4px;background:transparent;color:inherit;font:inherit;outline:none;">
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

    // 打开"重命名分组"对话框：改名 = 重命名文件夹 + 更新 sticker.json label（同步磁盘）
    function openPackRenameDialog() {
        const pack = currentPack;
        if (!pack?.dirPath || pack.recent === true) {
            return;
        }
        const rename = getBridge()?.renameLocalStickerPack;
        if (typeof rename !== 'function') {
            setNotice('分组重命名接口不可用（桥接未初始化）', true);
            return;
        }
        const oldDirPath = pack.dirPath;
        const oldLabel = pack.label || '';
        openStickerRenameDialog(
            oldLabel,
            label => {
                const newLabel = String(label || '').trim();
                if (!newLabel) {
                    setNotice('分组名称不能为空', true);
                    return;
                }
                Promise.resolve(rename(oldDirPath, newLabel, getAccountUin()))
                    .then(result => {
                        const ok = result?.ok === true;
                        if (ok && !root.hidden && result?.store?.status === 'success') {
                            store = result.store;
                            storeConfigKey = getStoreConfigKey();
                            const packs = Array.isArray(store?.stickerPacks) ? store.stickerPacks : [];
                            const renamed = packs.find(p =>
                                p.recent !== true && p.dirPath === result.dirPath
                            );
                            if (renamed) {
                                renderStore(result.store, packIdentity(renamed));
                            } else {
                                renderStore(result.store, activePackKey);
                            }
                        }
                        if (!ok && !root.hidden) {
                            // 优先显示中文 detail（如"目标名称已存在"），没有再用 reason 兜底
                            setNotice(result?.detail || result?.msg || result?.reason || '分组重命名失败', true);
                        } else if (ok && !root.hidden) {
                            setNotice('分组已重命名', false);
                        }
                    })
                    .catch(error => {
                        options.onError?.(error);
                        setNotice('分组重命名异常：' + (error?.message || String(error)), true);
                    });
            },
            undefined,
            '修改分组名称(文件夹名称)'
        );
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
                        const newLabel = String(label || '').trim();
                        const ok = result?.ok === true;
                        if (!root.hidden && ok && result?.store?.status === 'success') {
                            // 局部生效：只更新内存 store（供后续读取/索引），
                            // 不整组重渲染（renderStore），避免大分组刷新空白/丢滚动位置
                            store = result.store;
                            storeConfigKey = getStoreConfigKey();
                        }
                        if (ok) {
                            // 成功才乐观更新：局部更新该贴纸按钮的 hover 提示（title/aria-label），
                            // 鼠标移动查看备注立即生效
                            updateStickerLabelInView(stickerPath, newLabel);
                            // 重建关键词索引（备注打字快速命中立即生效）
                            rebuildStickerKeywordIndex();
                        }
                        if (!ok && !root.hidden) {
                            setNotice(result?.msg || result?.reason || '备注修改失败', true);
                        } else if (ok && !root.hidden) {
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

    // 局部更新单个贴纸按钮的备注提示（title / aria-label / data 属性），
    // 不改动整个网格，配合 rebuildStickerKeywordIndex 实现"改完备注立即生效"
    function updateStickerLabelInView(stickerPath, newLabel) {
        if (!content || !stickerPath) {
            return;
        }
        try {
            const button = content.querySelector(`.qls-sticker[data-sticker-path="${CSS.escape(stickerPath)}"]`);
            if (!button) {
                return;
            }
            const fileName = String(stickerPath).split(/[\\/]/).pop() || stickerPath || '';
            const hint = String(newLabel || '').trim() || fileName || '';
            button.setAttribute('aria-label', hint);
            button.dataset.stickerLabel = String(newLabel || '');
            button.dataset.normalHint = hint;
            button.title = hint;
        } catch { /* ignore */ }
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
        headerTitle.title = '双击重命名分组';
        headerTitle.addEventListener('dblclick', (event) => {
            if (currentPack?.dirPath && currentPack.recent !== true) {
                event.stopPropagation();
                event.preventDefault();
                openPackRenameDialog();
            }
        });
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

    function openAddToStickerDialog(srcInfo, imgEl = null) {
        if (!srcInfo) {
            setNotice('未识别图片来源', true);
            return;
        }
        // 防止连点/多事件并发触发叠加多个弹层：打开前先清掉已存在的"添加到贴纸"弹窗
        try { document.querySelectorAll?.('.qls-dialog-layer.qls-add-layer').forEach(el => el.remove()); } catch {}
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
    // 持久备份：折叠消息等场景下右键锚点在用户点击菜单项前可能已被清理，兜底用这份备份
    let lastAddToStickerAnchor = null;
    let pendingAddToStickerImgEl = null;
    let pendingAddToStickerObs = null;
    let pendingAddToStickerCleanupAt = 0;
    // 注入冷却：抑制"我们注入→MutationObserver→再注入"的自我触发风暴（曾导致右击卡死）
    let _menuInjectCooldownAt = 0;
    // 本次右键是否已成功注入到 QQ 菜单里（用于"注入失败→改用独立浮层菜单"的兜底判定）
    let _addToStickerInjectedOk = false;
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
    // 创建"我们注入的菜单项"（小图标 + 文字，与原生项风格一致）
    function createInjectedMenuItem(kind, innerSvg, text, themeFg, inline = false) {
        const el = document.createElement('div');
        el.setAttribute('role', 'menuitem');
        el.setAttribute('data-qlsb-item', kind);
        el.style.cssText = `display:${inline ? 'inline-flex' : 'flex'};align-items:center;align-self:center;gap:6px;padding:6px 12px;margin:0;cursor:pointer;color:${themeFg};font-size:13px;line-height:1.4;font-weight:400;font-family:"Microsoft YaHei UI","Microsoft YaHei",sans-serif;white-space:nowrap;user-select:none;-webkit-user-select:none;${inline ? 'vertical-align:middle;' : ''}`;
        const iconSpan = document.createElement('span');
        iconSpan.setAttribute('aria-hidden', 'true');
        iconSpan.style.cssText = 'display:inline-flex;align-items:center;justify-content:center;width:16px;height:16px;flex:0 0 16px;';
        iconSpan.innerHTML = innerSvg;
        const textSpan = document.createElement('span');
        textSpan.textContent = text;
        el.append(iconSpan, textSpan);
        el.addEventListener('mouseenter', () => { try { el.style.background = 'var(--brand_theme, rgba(127,127,127,.10))'; } catch {} });
        el.addEventListener('mouseleave', () => { try { el.style.background = ''; } catch {} });
        // 折叠/React 菜单点击瞬间可能销毁容器 → pointerdown/mousedown/click 三连兜底
        el.addEventListener('pointerdown', e => handleInjectedMenuItemPress(e, kind));
        el.addEventListener('mousedown', e => handleInjectedMenuItemPress(e, kind));
        el.addEventListener('click', e => handleInjectedMenuItemPress(e, kind));
        return el;
    }
    // 菜单项动作统一分发（幂等：三连事件 + document 捕获层共用 600ms 去重）
    let _menuActionFired = 0;
    // 最近一次成功注入的菜单容器（点击后手动关闭菜单用）
    let _injectedMenuEl = null;
    function fireInjectedMenuAction(kind) {
        if (kind === 'add-to-sticker' || kind === 'add-to-sticker-menu') {
            openAddToStickerDialog(pendingAddToStickerAnchor || lastAddToStickerAnchor, pendingAddToStickerImgEl);
        } else if (kind === 'msg-batch-select') {
            fireMsgBatchSelect();
        }
    }
    // 我们拦截了菜单项的点击（preventDefault+stopImmediatePropagation）→ QQ 不会自己关菜单。
    // 必须手动关掉，否则菜单残留：批量工具条和 QQ 菜单重叠、"下一次右键"注入定位到旧菜单导致新菜单没选项。
    // 做法：
    //   1) 遍历所有根（含 shadow），清掉全部我们注入的菜单项/分隔线；
    //   2) 从本次注入容器向上找【第一个菜单特征容器】整体移除（role=menu / UL / 类名含 menu 等，
    //      不判 position，避免把页面其它 fixed 层误当菜单壳）；
    //   3) 找不到特征容器时，直接移除注入容器本身。
    function closeInjectedContextMenu(fromElement) {
        try {
            // 1) 全根清扫：document + 所有 shadow root 里我们注入的项全部删掉
            const roots = (typeof walkAllRoots === 'function' ? walkAllRoots(document) : [document, document.documentElement]);
            for (const root of roots) {
                try { root.querySelectorAll?.('[data-qlsb-item], [data-qlsb-sep]').forEach(n => { try { n.remove(); } catch {} }); } catch {}
            }
            const isMenuShell = el => {
                if (!(el instanceof Element)) return false;
                try {
                    const role = el.getAttribute?.('role') || '';
                    const cls = typeof el.className === 'string' ? el.className : '';
                    const tag = el.tagName || '';
                    if (role === 'menu' || tag === 'UL' || tag === 'MENU') return true;
                    // 类名特征：xxx-menu / context-menu / q-context-menu / menu-container 等
                    if (/(?:^|[^a-z0-9])(?:ctx|context|q-ctx)?menu(?:[^a-z0-9]|$)/i.test(cls)) return true;
                    if (/(?:^|[^a-z0-9])(popover|dropdown|ctx-menu)(?:[^a-z0-9]|$)/i.test(cls)) return true;
                    return false;
                } catch { return false; }
            };
            // 2) 从本次注入容器向上找第一个菜单特征容器移除（确定性，不再用 position 判据）
            const target = (_injectedMenuEl && _injectedMenuEl.isConnected) ? _injectedMenuEl : null;
            if (target && target !== document.body && target !== document.documentElement) {
                let shell = target;
                let guard = 0;
                while (shell && shell !== document.body && shell !== document.documentElement && guard++ < 16) {
                    if (isMenuShell(shell)) { shell.remove(); return; }
                    shell = shell.parentElement;
                }
                target.remove();
                return;
            }
            // 3) 兜底：从点击元素向上找菜单特征容器
            if (fromElement instanceof Element) {
                let cursor = fromElement.parentElement;
                for (let i = 0; cursor && i < 24; i++, cursor = cursor.parentElement) {
                    if (cursor === document.documentElement || cursor === document.body) break;
                    if (isMenuShell(cursor)) { cursor.remove(); return; }
                }
            }
        } catch { /* ignore */ }
    }
    // 菜单动作执行后，断开本次右键的注入观察与重试，防止 QQ 渲染把按钮重新塞回残留菜单
    function disablePendingMenuReinjection() {
        try {
            window.clearTimeout(pendingAddToStickerCleanupAt);
            if (pendingAddToStickerObs) {
                try { pendingAddToStickerObs.disconnect(); } catch {}
                pendingAddToStickerObs = null;
            }
        } catch { /* ignore */ }
    }
    function handleInjectedMenuItemPress(event, kind) {
        try {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            const now = Date.now();
            if (now - _menuActionFired < 600) return; // pointerdown/mousedown/click 三连防重
            _menuActionFired = now;
            fireInjectedMenuAction(kind);
            closeInjectedContextMenu(event.target);
            disablePendingMenuReinjection();
        } catch (err) {
            dlog('error', '❌ 触发右键注入菜单项异常:', String(kind || ''), err?.message || err);
            try { event.preventDefault(); event.stopPropagation(); event.stopImmediatePropagation(); } catch {}
            if (!_menuActionFired) {
                _menuActionFired = Date.now();
                fireInjectedMenuAction(kind);
                closeInjectedContextMenu(event.target);
                disablePendingMenuReinjection();
            }
        }
    }
    // 右键"批量选图"：以被右键图片所在的消息容器进入批量模式
    function fireMsgBatchSelect() {
        try {
            const cfg = getConfig();
            if (cfg.msgBatchSelectEnabled === false) { showMsgToast('批量选图已关闭（设置里可开启）', true); return; }
            const imgEl = pendingAddToStickerImgEl;
            const container = imgEl instanceof Element ? findMsgImageContainer(imgEl) : null;
            if (!container) { showMsgToast('当前区域没有可导出的消息图片', true); return; }
            if (enterMsgImageBatch(container)) {
                showMsgToast('已进入批量选图：框选或点选，复制 / Ctrl+C / 拖拽导出（ESC 或「退出」结束）', false);
            }
        } catch (e) { dlog('error', '❌ 右键"批量选图"触发异常:', e?.message || e); }
    }

    // 收集并定位"右键菜单原生文本项"：遍历所有根（含 shadow），按文本匹配 + 靠近右键点 + 容器正常大小筛选。
    // 每项记录 { el(文本叶子), menu(该项所在最近的【正常大小】容器), text, dist }。
    // 关键点：菜单容器一律取"该项向上第一个宽 10..600、高 10..1400 的祖先"——这样即使外层是
    // 残留的"全窗口灰底壳"（660x720），也只会命中包裹该项的真实小菜单，注入不会落到屏幕外。
    let _menuCollectCache = null; // { k: 右键点分桶, t: 时间, v: 完整结果 }：同一右键 350ms 内命中直接复用，避免注入重试时反复扫全树
    function collectMenuTextItems(patterns, x, y, cap) {
        const k = Math.round(x / 4) + ':' + Math.round(y / 4);
        if (_menuCollectCache && _menuCollectCache.k === k && Date.now() - _menuCollectCache.t < 350) {
            return _menuCollectCache.v.slice(0, cap || 30);
        }
        const out = [];
        try {
            const isMatch = t => (Array.isArray(patterns) ? patterns : [patterns]).some(p =>
                typeof p === 'string' ? t.includes(p) : p.test(t)
            );
            const roots = (typeof walkAllRoots === 'function' ? walkAllRoots(document) : [document]);
            const vw = window.innerWidth || document.documentElement.clientWidth || 0;
            const vh = window.innerHeight || document.documentElement.clientHeight || 0;
            const scan = (allowNonLeaf) => {
                for (const root of roots) {
                    const all = root.querySelectorAll?.('*');
                    if (!all || !all.length) continue;
                    for (const el of all) {
                        if (!(el instanceof Element)) continue;
                        if (el.children && el.children.length && !allowNonLeaf) continue; // 第一轮只要叶子文本
                        const t = (el.textContent || '').trim();
                        if (!t || t.length > 20) continue;
                        if (!isMatch(t)) continue;
                        // 向上的第一个"正常大小"祖先 = 该项所在菜单容器
                        let anc = el.parentElement;
                        let menuNode = null;
                        for (let i = 0; anc && anc !== document.body && anc !== document.documentElement && i < 20; anc = anc.parentElement, i++) {
                            const r = anc.getBoundingClientRect();
                            if (r.width >= 10 && r.width <= 600 && r.height >= 10 && r.height <= 1400) { menuNode = anc; break; }
                        }
                        if (!menuNode) continue;
                        const r = menuNode.getBoundingClientRect();
                        if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue; // 视口外（隐藏/残留模板）
                        if (r.width >= vw * 0.5 || r.height >= vh * 0.5) continue; // 视口级灰底壳
                        const cx = r.left + r.width / 2;
                        const cy = r.top + r.height / 2;
                        const dist = Math.hypot(cx - x, cy - y);
                        if (dist > 500) continue; // 离右键点太远（另一处残留）
                        if (out.some(o => o.el === el)) continue;
                        out.push({ el, menu: menuNode, text: t, dist });
                        if (out.length >= 60) return;
                    }
                    if (out.length >= 60) return;
                }
            };
            scan(false);              // 第一轮：叶子文本
            if (!out.length) scan(true); // 第二轮兜底：带图标(icon+文本)的菜单项叶子可能不是文本 → 允许非叶子短文本
        } catch { /* ignore */ }
        out.sort((a, b) => a.dist - b.dist);
        _menuCollectCache = { k, t: Date.now(), v: out };
        return out.slice(0, cap || 30);
    }

    function insertAddToStickerIntoMenu(anchorInfo, fallbackX, fallbackY) {
        try {
        dlog('log', 'insertAddToStickerIntoMenu 调用, anchorInfo:', { imagePath: anchorInfo?.imagePath, imageUrl: anchorInfo?.imageUrl });
        // 1) 原生锚点采集（就近 + 正常大小容器，见 collectMenuTextItems）：
        //    聊天显示区有"添加到表情/多选"；折叠消息/聊天记录只有"复制/另存为/转发"。
        const addEmojiList = collectMenuTextItems([ADD_TO_EMOJI_TEXT, /添加.*表情/], fallbackX, fallbackY, 10);
        const multiList = collectMenuTextItems([/多选/], fallbackX, fallbackY, 10);
        const rawList = collectMenuTextItems([/复制/, /另存为/, /转发/], fallbackX, fallbackY, 20);
        const addEmojiItem = addEmojiList[0] ? addEmojiList[0].el : null;
        const multiItem = multiList[0] ? multiList[0].el : null;
        // 折叠/记录菜单：优先插在最后一个原生项（转发 > 另存为 > 复制）下面
        let rawEntry = rawList.find(r => r.text.indexOf('转发') >= 0);
        if (!rawEntry) rawEntry = rawList.find(r => r.text.indexOf('另存为') >= 0);
        if (!rawEntry) rawEntry = rawList[0] || null;
        const rawItem = rawEntry ? rawEntry.el : null;
        // 锚定"菜单项行"而非文本叶子：QQ 菜单项 = 行容器(图标+文本)。直接插在文本叶子后面会
        // 变成"同一行内联"（跑到图标/文字右边）——必须先升到该菜单项所在的行容器再 after()。
        const rowOf = el => {
            try {
                const row = el.closest?.('[role="menuitem"], [role="menuitemcheckbox"], [role="menuitemradio"], [class*="menu-item"], li');
                return (row instanceof Element) ? row : ((el.parentElement instanceof Element) ? el.parentElement : el);
            } catch { return el; }
        };
        const addEmojiAnchor = addEmojiList[0] ? rowOf(addEmojiList[0].el) : null;
        const multiAnchor = multiList[0] ? rowOf(multiList[0].el) : null;
        const rawAnchor = rawEntry ? rowOf(rawEntry.el) : null;
        const anchorEntry = addEmojiList[0] || multiList[0] || rawEntry;
        const nativeAnchor = addEmojiItem || multiItem || rawItem;
        dlog('info', '🔎 注入排查: 找到"添加表情"=', !!addEmojiItem, ', "多选"=', !!multiItem, ', 原生锚点=', !!nativeAnchor, ', 右键点=', Math.round(fallbackX), ',', Math.round(fallbackY));
        let menuEl = anchorEntry ? anchorEntry.menu : null;
        if (menuEl) {
            try {
                const r = menuEl.getBoundingClientRect();
                const vw = window.innerWidth || document.documentElement.clientWidth || 0;
                const vh = window.innerHeight || document.documentElement.clientHeight || 0;
                if ((vw && r.width >= vw * 0.5) || (vh && r.height >= vh * 0.5)) {
                    dlog('info', '🔎 注入跳过：视口级容器（', Math.round(r.width), 'x', Math.round(r.height), '）— 非菜单');
                    menuEl = null;
                }
            } catch { /* ignore */ }
        }
        if (!menuEl) {
            // 兜底：找不到任何原生文本菜单项时，扫描最近弹出的大容器（视口内）
            const roots = walkAllRoots(document);
            let best = null;
            let bestScore = Infinity;
            for (const root of roots) {
                const all = root.querySelectorAll?.(
                    'div[role="menu"], ul, ol, [class*="menu"], [class*="ctx-menu"], [class*="popover"], [class*="dropdown-menu"], [role="menu"]'
                );
                if (!all || !all.forEach) continue;
                all.forEach(el => {
                    if (el.querySelector?.('[data-qlsb-item]')) { best = el; bestScore = 0; return; }
                    const r = el.getBoundingClientRect();
                    if (r.width < 120 || r.width > 600 || r.height < 80 || r.height > 1600) return;
                    // 视口外/残留模板（常被渲染在左上角等错误位置的隐藏菜单）一律不注入
                    const vw = window.innerWidth || document.documentElement.clientWidth || 0;
                    const vh = window.innerHeight || document.documentElement.clientHeight || 0;
                    if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) return;
                    // 视口级容器（灰底壳/整窗壳）也不是菜单
                    if (r.width >= vw * 0.5 || r.height >= vh * 0.5) return;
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
        dlog('info', '🔎 注入排查: menuEl 来源 =', nativeAnchor ? '原生项锚定' : (menuEl ? 'fallback扫描' : '空'));
        // 过滤死容器：0x0、不在视口内或仍在左上角模板残骸的容器（菜单已关闭/被移除后的残留），注入进去无效
        if (menuEl) {
            try {
                const r = menuEl.getBoundingClientRect();
                const vw = window.innerWidth || document.documentElement.clientWidth || 0;
                const vh = window.innerHeight || document.documentElement.clientHeight || 0;
                if (r.width < 10 || r.height < 10
                    || r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) {
                    dlog('info', '🔎 注入跳过：容器不可见（宽', Math.round(r.width), 'x高', Math.round(r.height), '）');
                    return false;
                }
            } catch { /* 忽略 */ }
        }
        if (!menuEl) { dlog('info', '未找到右键菜单容器'); return false; }
        // 幂等清理：先移除当前容器里我们自己注入的旧项/旧分隔线，确保每次注入都干净、位置正确
        if (menuEl.querySelectorAll) {
            menuEl.querySelectorAll?.('[data-qlsb-item], [data-qlsb-sep]').forEach(n => { try { n.remove(); } catch {} });
        }
        dlog('info', '🔎 注入排查: 容器已确定, 尺寸=', Math.round(menuEl.getBoundingClientRect().width), 'x', Math.round(menuEl.getBoundingClientRect().height));
        const themeFg = 'var(--text-primary, var(--text-01, #1f2329))';
        const themeBorder = 'var(--border-level-1-color, rgba(127,127,127,.18))';
        const divider = document.createElement('div');
        divider.setAttribute('role', 'separator');
        divider.setAttribute('data-qlsb-sep', '1');
        divider.style.cssText = `height:1px;margin:4px 8px;background:${themeBorder};`;
        const cfg = getConfig();
        const btnSticker = createInjectedMenuItem('add-to-sticker',
            `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg>`,
            '添加到贴纸', themeFg);
        const btnBatch = createInjectedMenuItem('msg-batch-select',
            `<svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 12h8M12 8v8"/></svg>`,
            '批量选图', themeFg);
        if (cfg.msgBatchSelectEnabled === false) { btnBatch.style.display = 'none'; }
        // 位置：
        //   聊天显示区（有"添加到表情/多选"）→ 按你定的版式同行动态：
        //      多选    批量选图
        //      添加到表情 添加到贴纸
        //   折叠消息/聊天记录（只有 复制/另存为/转发）→ 已经在上游 isRecordImg 分支走浮层，
        //   不会走到这里；此处一律只做"显示区行内注入"（杜绝"跑到菜单底部"的不稳定布局）。
        let inserted = false;
        try {
            {
                // 聊天显示区：直接插在"文本叶子"后面 → 与原生项同一行、紧跟其右侧。
                // 使用 inline-flex 确保即使原生行容器不是 flex 也能保持同行。
                const addEmojiText = (addEmojiList[0] && addEmojiList[0].el) || null;
                const multiText = (multiList[0] && multiList[0].el) || null;
                let inlineOk = false;
                if (addEmojiText) {
                    btnSticker.style.display = 'inline-flex';
                    btnSticker.style.verticalAlign = 'middle';
                    addEmojiText.after(btnSticker);
                    inlineOk = inlineOk || !!btnSticker.isConnected;
                }
                if (multiText) {
                    if (cfg.msgBatchSelectEnabled !== false) {
                        btnBatch.style.display = 'inline-flex';
                        btnBatch.style.verticalAlign = 'middle';
                    }
                    multiText.after(btnBatch);
                    inlineOk = inlineOk || !!btnBatch.isConnected;
                } else if (addEmojiText) {
                    // 没有"多选"项时：批量选图堆在"添加到贴纸"之后
                    if (cfg.msgBatchSelectEnabled !== false) {
                        btnBatch.style.display = 'inline-flex';
                        btnBatch.style.verticalAlign = 'middle';
                    }
                    btnSticker.after(btnBatch);
                    inlineOk = inlineOk || !!btnBatch.isConnected;
                }
                inserted = inlineOk;
                if (!inserted) {
                    // 显示区必须行内注入：行内锚点还没渲染出来（React 延迟/缓存失效）时
                    // 绝不追加到底部（否则会出现"在下面"的不稳定布局）——返回失败，
                    // 让后续重试继续等锚点；最终仍失败则交给 450ms 的独立浮层兜底。
                    dlog('info', '🔎 注入跳过：显示区行内锚点未就绪，等待重试');
                    return false;
                }
            }
        } catch (e) { dlog('error', '❌ 注入位置异常:', e?.message || e); }
        if (!inserted) {
            dlog('info', '🔎 注入失败：位置未落地，走浮层兜底');
            return false;
        }
        dlog('info', '✅ 右键菜单注入完成（添加贴纸=', !!btnSticker.isConnected, ', 批量选图=', !!btnBatch.isConnected, '）');
        _addToStickerInjectedOk = true;
        _injectedMenuEl = menuEl;
        return true;
        } catch (e) {
            dlog('error', '❌ 插入"添加到贴纸/批量选图"菜单项异常:', e?.message || e);
            return false;
        }
    }
    // === 折叠消息右键菜单防"点击无反应" ===
    // 折叠消息里的右键菜单是 React 动态渲染的：点击菜单项瞬间容器可能被销毁，
    // 只靠菜单项自身的事件监听，在部分版本会"点了没反应/菜单立即消失"。
    // 这里再加一层 document 捕获级拦截：只要 pointerdown/mousedown/click 落在
    // 我们注入的菜单项上，就在任何 React 清理逻辑之前立即执行对应动作。
    function handleAddToStickerMenuCapture(event) {
        try {
            const target = event.target instanceof Element ? event.target : null;
            if (!target) return;
            const item = target.closest?.('[data-qlsb-item]');
            if (!item) return;
            const kind = item.getAttribute?.('data-qlsb-item') || '';
            if (kind !== 'add-to-sticker' && kind !== 'msg-batch-select') return;
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation();
            const now = Date.now();
            if (now - _menuActionFired < 600) return; // pointerdown/mousedown/click 三连防重
            _menuActionFired = now;
            fireInjectedMenuAction(kind);
            closeInjectedContextMenu(item);
            disablePendingMenuReinjection();
        } catch { /* ignore */ }
    }
    let _lastRightClickImgTarget = null;
    let _lastRightClickImgTime = 0;
    // ==================== 聊天消息图片 鼠标框选批量导出 ====================
    // 在聊天记录 / 折叠消息窗口里，按住鼠标左键拖动圈选图片 → 选中高亮；
    // 底部工具条 复制(N) 或直接拖拽任一选中图片 = 整组原图导出；Ctrl+C 也可复制。
    // 开关：config.msgBatchSelectEnabled (默认 true)。
    let _msgBatch = null;  // { entries:[{img,path}], selected:Set, bar, countEl, copyBtn, allBtn, dragCb, keyCb, clickCb, downCb, moveCb, upCb }
    let _msgBoxSelect = null; // { down:bool, active:bool, startX,startY, boxEl, container }
    // 全局 toast（聊天窗口里贴纸面板可能未打开，setNotice 依赖面板 header → 改用独立提示条）
    let _msgToastEl = null;
    let _msgToastTimer = 0;
    function showMsgToast(message, isError = false) {
        try {
            if (!_msgToastEl || !_msgToastEl.isConnected) {
                _msgToastEl = document.createElement('div');
                _msgToastEl.style.cssText = 'position:fixed;z-index:2147483646;left:50%;top:16px;transform:translateX(-50%);background:' + (isError ? 'rgba(214,69,69,.95)' : 'rgba(0,0,0,.82)') + ';color:#fff;border-radius:8px;padding:8px 16px;font:13px/1.5 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;box-shadow:0 4px 14px rgba(0,0,0,.3);pointer-events:none;transition:opacity .25s;user-select:none;';
                document.body.appendChild(_msgToastEl);
            }
            _msgToastEl.textContent = message;
            _msgToastEl.style.background = isError ? 'rgba(214,69,69,.95)' : 'rgba(0,0,0,.82)';
            _msgToastEl.style.opacity = '1';
            window.clearTimeout(_msgToastTimer);
            _msgToastTimer = window.setTimeout(() => { try { _msgToastEl.style.opacity = '0'; } catch {} }, isError ? 4200 : 2400);
        } catch { /* ignore */ }
    }
    // 从元素向上找"消息容器"（包含 ≥2 张可解析图片的最近滚动祖先）
    function findMsgImageContainer(el) {
        let cursor = el instanceof Element ? el.parentElement : null;
        let container = null;
        let bestValid = 0;
        for (let depth = 0; cursor && depth < 12; depth++, cursor = cursor.parentElement) {
            const list = Array.from(cursor.querySelectorAll?.('img') || []).filter(i => {
                try {
                    if (!(i instanceof HTMLImageElement)) return false;
                    const src = String(i.getAttribute('src') || i.currentSrc || i.src || '');
                    const isDataOrBlocked = /^(data:|blob:|app:\/\/|https?:|javascript:|file:)/i.test(src);
                    if (isDataOrBlocked && !/^appimg:\/\//i.test(src)) return false;
                    const info2 = extractImageSourceFromElement(i);
                    return !!(info2 && (info2.imagePath || info2.imageUrl));
                } catch { return false; }
            });
            if (list.length > bestValid) { bestValid = list.length; container = cursor; }
            if (bestValid >= 4) break;
            if (cursor.scrollHeight > cursor.clientHeight + 40) break;
            if (cursor === document.body || cursor === document.documentElement) break;
        }
        return container;
    }
    function collectMsgImgEntries(container) {
        const entries = Array.from(container?.querySelectorAll?.('img') || []).map(img => {
            try {
                const info = extractImageSourceFromElement(img);
                let path = (info && info.imagePath) ? info.imagePath : '';
                if (path) path = String(path).trim();
                if (path && /Thumb[\\/]/.test(path)) path = normalizeToOriginal(path);
                return { img, path, url: resolveImageOriginalUrlHint(img) };
            } catch { return null; }
        }).filter(Boolean);
        const seen = new Set();
        const uniq = [];
        for (const e of entries) {
            if (uniq.length >= 200) break;
            if (!e.path || seen.has(e.path)) continue;
            seen.add(e.path);
            uniq.push(e);
        }
        return uniq;
    }
    // 从消息图元素上尽力取"原图的远程 URL"（原图未下载时用于自动补下）
    function resolveImageOriginalUrlHint(el) {
        try {
            if (!(el instanceof Element)) return '';
            const pick = v => {
                const s = String(v || '').trim();
                if (/^https?:\/\//i.test(s)) return s;
                if (/^appimg:\/\//i.test(s)) return s; // appimg:// 交给主进程转 https 下载
                return '';
            };
            if (el.tagName?.toLowerCase?.() === 'msg-img') {
                const data = el.getAttribute('data');
                if (data) {
                    try {
                        const o = JSON.parse(data);
                        for (const k of ['picUrl', 'originalUrl', 'originalPath', 'bigUrl', 'url', 'thumbUrl']) {
                            const hit = pick(o?.[k]);
                            if (hit) return hit;
                        }
                    } catch { /* ignore */ }
                }
            }
            for (const k of ['data-original-url', 'data-original', 'data-pic-url', 'data-url', 'data-src', 'src', 'currentSrc']) {
                const hit = pick(el.getAttribute(k) || el[k]);
                if (hit) return hit;
            }
            const parent = el.parentElement;
            if (parent) {
                for (const k of ['data-original-url', 'data-pic-url', 'data-image-url']) {
                    const hit = pick(parent.getAttribute(k));
                    if (hit) return hit;
                }
            }
        } catch { /* ignore */ }
        return '';
    }
    // ⚠️【自动下载原图】判定不可行（2026-08-29）——已全局禁用，代码保留（按启用态写）以便日后可恢复。
// 不可行的原因（实测证据）：
//   1. QQ 消息图的加载走自研 appimg:// 协议/内部网络层，不过 Chromium webRequest →
//      "原图下载请求"在渲染网络栈一条都捕获不到（webRequest 挂 default + 所有 webContents session，0 条）；
//   2. 消息元素上拿不到远程原图 URL（右键解析 imageUrl=无；msg-img data 无 picUrl/originalUrl/url 字段）；
//      appimg:// 转 https 直连全部超时挂起（2.5s 内无响应），无法仿写 QQ 的请求；
//   3. 不存在可通过 DOM 触发的"自动下载原图"入口：双击可触发是因为 QQ 原生查看器内部
//      才持有原图下载通道，DOM 无法模拟；目录监视也只能看到落盘、无法触发下载。
//   4. 同理，聊天记录/折叠消息的原生右键菜单渲染在独立窗口层，渲染进程读不到它的尺寸/位置，
//      浮层只能按点击点估算间距，且 QQ 菜单会随点击位置左右自适应翻侧 → 出现时左时右/空白/重叠。
// 结论：沿用"手动双击打开 → QQ 自行缓存原图 → 右键批量复制/拖拽导出"。
// 若日后 QQ 暴露可用的原图协议/接口，把本开关改回 false 即可重新启用。
const ORIG_AUTO_DOWNLOAD_DISABLED = true;
    // ============ 消息原图"展开即自动确认/下载"（已禁用，见 ORIG_AUTO_DOWNLOAD_DISABLED 说明） ============
    // 触发：折叠消息 / 聊天记录图片插入 DOM 的瞬间（而不是等右键/复制才下载）；
    // 逻辑：批量 stat 本地已有原图 → 列出待下载队列 → 串行下载并 toast 进度 → 结束汇总。
    // 已确认过的路径 5 分钟内不重复检查（滚动/重复展开不会反复下载）。开关 ensureOriginalOnCopy（默认开）。
    const _origCheckState = {
        paths: new Map(),      // path → { exists:bool, checkedAt:number }
        running: false,
        toastSeq: 0
    };
    async function runMessageOriginalsAutoCheck(entries) {
        try {
            if (ORIG_AUTO_DOWNLOAD_DISABLED) return; // 已禁用（原因见 ORIG_AUTO_DOWNLOAD_DISABLED 注释）
            const cfg = getConfig();
            if (cfg.ensureOriginalOnCopy === false) return;
            const bridge = getBridge();
            if (typeof bridge?.checkImageOriginalsExist !== 'function'
                || typeof bridge?.ensureImageOriginal !== 'function') return;
            if (_origCheckState.running) return; // 上一轮进行中，等结束再扫新批次
            if (!entries || !entries.length) return;
            _origCheckState.running = true;
            const fresh = [];
            for (const e of entries) {
                if (!e || !e.path) continue;
                const st = _origCheckState.paths.get(e.path);
                if (st && Date.now() - st.checkedAt < 5 * 60 * 1000) continue; // 5 分钟内已确认
                fresh.push(e);
            }
            if (!fresh.length) { _origCheckState.running = false; return; }
            // 监视这些图片所在的原图目录：QQ 自行下载（如双击查看）落盘时立即可见（诊断用）
            try {
                const watchBridge = getBridge();
                if (typeof watchBridge?.watchImageDir === 'function') {
                    for (const e of fresh) {
                        const dir = String(e.path || '').replace(/[^\\/]+$/, '');
                        if (/Ori[\\/]$/i.test(dir)) watchBridge.watchImageDir({ dir });
                    }
                }
            } catch { /* ignore */ }
            // 1) 先批量确认：本地已有哪些原图（纯本地 stat，快）
            const existsRes = await Promise.race([
                bridge.checkImageOriginalsExist(fresh.map(e => e.path)).catch(() => null),
                new Promise(res => setTimeout(() => res(null), 2500))
            ]);
            const existsMap = (existsRes && existsRes.ok && existsRes.exists) ? existsRes.exists : {};
            let have = 0, noUrl = 0;
            const queue = [];
            for (const e of fresh) {
                const exists = !!existsMap[e.path];
                _origCheckState.paths.set(e.path, { exists, checkedAt: Date.now() });
                if (exists) { have++; continue; }
                if (e.url) queue.push(e); else noUrl++;
            }
            if (!queue.length) {
                _origCheckState.running = false;
                dlog('info', `🔎 原图确认: 共${fresh.length} 已有${have} 缺${fresh.length - have} 无源${noUrl}（无需下载）`);
                return;
            }
            dlog('info', `🔎 原图确认: 共${fresh.length} 已有${have} 待下载${queue.length} 无源${noUrl}`);
            // URL 采样：把真正要下载的远程地址写进日志，用于分析"为什么连不上"
            for (let si = 0; si < Math.min(2, queue.length); si++) {
                dlog('info', '🔎 待下载URL采样:', String(queue[si].url).slice(0, 180), '→', String(queue[si].path).split(/[\\/]/).pop());
            }
            showMsgToast(`正在补齐原图… 总 ${fresh.length} 张 · 已有 ${have} · 待下载 ${queue.length}`, false);
            const seq = ++_origCheckState.toastSeq;
            let okCount = 0, failCount = 0, failLog = [];
            // 2) 串行队列下载，直到所有缺原图的都处理完（每张 ≤2.5s 超时）
            for (let qi = 0; qi < queue.length; qi++) {
                const e = queue[qi];
                const r = await Promise.race([
                    bridge.ensureImageOriginal({ path: e.path, url: e.url }).catch(() => ({ ok: false })),
                    new Promise(res => setTimeout(() => res({ ok: false, timeout: true }), 2500))
                ]);
                if (r && r.ok) okCount++;
                else {
                    failCount++;
                    if (failLog.length < 3) {
                        const name = String(e.path).split(/[\\/]/).pop();
                        failLog.push(`${name} ${r?.reason || 'unknown'}${r?.detail ? ' (' + String(r.detail).slice(0, 70) + ')' : ''}`);
                    }
                }
                _origCheckState.paths.set(e.path, { exists: !!(r && r.ok), checkedAt: Date.now() });
                if (seq === _origCheckState.toastSeq) {
                    showMsgToast(`原图确认 ${qi + 1}/${queue.length}（成功 ${okCount}）…`, false);
                }
            }
            dlog('info', `🔎 原图确认: 待下载${queue.length} 成功${okCount} 失败${failCount}` + (failLog.length ? ' 失败示例: ' + failLog.join(' | ') : ''));
            // 失败时拉取主进程的"图片网络请求捕获"，把 QQ 最近的图请求写入日志，
            // 用于照抄 QQ 真实的原图下载 URL/域名
            if (failCount > 0) {
                try {
                    const capBridge = getBridge();
                    const cap = await Promise.race([
                        capBridge.getNetCapture().catch(() => null),
                        new Promise(res => setTimeout(() => res(null), 1500))
                    ]);
                    if (cap && cap.ok && cap.items && cap.items.length) {
                        const samples = cap.items.slice(-8).map(i =>
                            `${i.type}${i.status ? ' [' + i.status + ']' : (i.error ? ' <' + i.error + '>' : '')} ${i.url}`
                        );
                        dlog('info', '🔎 网络捕获采样(QQ 最近图请求):\n' + samples.join('\n'));
                    }
                } catch { /* ignore */ }
            }
            if (seq !== _origCheckState.toastSeq) { _origCheckState.running = false; return; }
            _origCheckState.running = false;
            const tail = failCount ? `，失败 ${failCount}（走缩略图兜底）` : '';
            showMsgToast(`原图确认完成：总 ${fresh.length} 张（已有 ${have} · 下载成功 ${okCount}${tail}）`, failCount > 0);
        } catch (e) {
            _origCheckState.running = false;
            dlog('error', '❌ 自动原图检查异常:', e?.message || e);
        }
    }
    // 复制/导出前的兜底确认（主体已由"展开即自动检查"覆盖）：只处理从未检查过的路径，
    // 一次快速 stat + 对缺失且带 url 的补下（带超时）。本地已确认的路径直接跳过 → 复制不再被拖慢。
    async function ensureBatchOriginalFiles(entries) {
        try {
            if (ORIG_AUTO_DOWNLOAD_DISABLED) return; // 已禁用（原因见 ORIG_AUTO_DOWNLOAD_DISABLED 注释）
            const cfg = getConfig();
            if (cfg.ensureOriginalOnCopy === false) return;
            const bridge = getBridge();
            if (typeof bridge?.checkImageOriginalsExist !== 'function'
                || typeof bridge?.ensureImageOriginal !== 'function') return;
            const fresh = (entries || []).filter(e => e && e.path && !_origCheckState.paths.has(e.path));
            if (!fresh.length) return; // 自动检查已覆盖，直接复制
            const existsRes = await Promise.race([
                bridge.checkImageOriginalsExist(fresh.map(e => e.path)).catch(() => null),
                new Promise(res => setTimeout(() => res(null), 2000))
            ]);
            const existsMap = (existsRes && existsRes.ok && existsRes.exists) ? existsRes.exists : {};
            const tasks = [];
            for (const e of fresh) {
                const exists = !!existsMap[e.path];
                if (exists) continue;
                if (!e.url) continue;
                tasks.push(Promise.race([
                    bridge.ensureImageOriginal({ path: e.path, url: e.url }).catch(() => ({ ok: false })),
                    new Promise(res => setTimeout(() => res({ ok: false, timeout: true }), 2000))
                ]));
            }
            if (tasks.length) await Promise.allSettled(tasks);
            for (const e of fresh) {
                if (_origCheckState.paths.has(e.path)) continue;
                _origCheckState.paths.set(e.path, { exists: !!existsMap[e.path], checkedAt: Date.now() });
            }
        } catch { /* ignore */ }
    }
    // === 批量模式保活 ===
    // QQ 在鼠标悬停/滚动时可能重渲染消息区并替换 <img> 节点：贴在内联样式上的选中 outline
    // 会直接丢失，视觉上就是"点了批量选图，框框鼠标移过去就没了"。
    // 用 MutationObserver 监听消息容器，DOM 变化后按路径重新收集图片引用并重涂选中高亮，
    // 保证批量界面常驻；批量模式仍只由 ESC / 「退出」按钮 / 复制或拖拽完成 退出。
    let _msgBatchKeepAliveTimer = 0;
    let _msgBatchKeepAliveObs = null;
    function scheduleMsgBatchKeepAlive() {
        if (!_msgBatch) return;
        window.clearTimeout(_msgBatchKeepAliveTimer);
        _msgBatchKeepAliveTimer = window.setTimeout(() => {
            try {
                if (!_msgBatch || !_msgBatch.container?.isConnected) return;
                const fresh = collectMsgImgEntries(_msgBatch.container);
                if (!fresh.length) return;
                // 旧节点清 outline，避免残留高亮
                for (const e of _msgBatch.entries) {
                    try { e.img.style.outline = ''; e.img.style.outlineOffset = ''; } catch {}
                }
                _msgBatch.entries = fresh;
                // 按路径恢复选中高亮（选中集合以 path 为准）
                const sel = _msgBatch.selected;
                for (const e of fresh) {
                    const on = sel.has(e.path);
                    e.img.style.outline = on ? 'var(--brand_theme, #3d9bff)' : '';
                    e.img.style.outlineOffset = on ? '2px' : '';
                }
                updateMsgBatchBar();
            } catch { /* ignore */ }
        }, 160);
    }
    function startMsgBatchKeepAlive() {
        stopMsgBatchKeepAlive();
        try {
            if (!_msgBatch?.container?.isConnected) return;
            _msgBatchKeepAliveObs = new MutationObserver(scheduleMsgBatchKeepAlive);
            _msgBatchKeepAliveObs.observe(_msgBatch.container, { childList: true, subtree: true });
        } catch { /* ignore */ }
    }
    function stopMsgBatchKeepAlive() {
        window.clearTimeout(_msgBatchKeepAliveTimer);
        if (_msgBatchKeepAliveObs) {
            try { _msgBatchKeepAliveObs.disconnect(); } catch {}
            _msgBatchKeepAliveObs = null;
        }
    }
    function exitMsgImageBatch() {
        stopMsgBatchKeepAlive();
        const s = _msgBatch;
        _msgBatch = null;
        if (_msgBoxSelect) {
            try { if (_msgBoxSelect.boxEl?.parentNode) _msgBoxSelect.boxEl.remove(); } catch {}
            _msgBoxSelect = null;
        }
        if (!s) return;
        try { if (s.dragCb) document.removeEventListener('dragstart', s.dragCb, true); } catch {}
        try { if (s.keyCb) document.removeEventListener('keydown', s.keyCb, true); } catch {}
        try { if (s.clickCb) document.removeEventListener('click', s.clickCb, true); } catch {}
        try { if (s.downCb) document.removeEventListener('mousedown', s.downCb, true); } catch {}
        try { if (s.moveCb) document.removeEventListener('mousemove', s.moveCb, true); } catch {}
        try { if (s.upCb) document.removeEventListener('mouseup', s.upCb, true); } catch {}
        for (const e of s.entries) {
            try { e.img.style.outline = ''; e.img.style.outlineOffset = ''; } catch {}
        }
        if (s.bar && s.bar.parentNode) { try { s.bar.remove(); } catch {} }
    }
    function updateMsgBatchBar() {
        const s = _msgBatch;
        if (!s || !s.bar) return;
        const n = s.selected.size;
        s.countEl.textContent = n ? `已选 ${n} 张` : '未选中';
        s.copyBtn.textContent = n ? `复制(${n})` : '复制';
        s.copyBtn.style.opacity = n ? '1' : '.5';
        s.allBtn.textContent = s.selected.size === s.entries.length ? '取消全选' : '全选';
    }
    function setMsgEntrySelected(entry, on) {
        if (!_msgBatch) return;
        if (on) _msgBatch.selected.add(entry.path);
        else _msgBatch.selected.delete(entry.path);
        entry.img.style.outline = on ? 'var(--brand_theme, #3d9bff)' : '';
        entry.img.style.outlineOffset = on ? '2px' : '';
    }
    // 画选择框并实时选中相交图片（用容器内相对坐标计算更贴近视觉，这里直接用 fixed 覆盖选区）
    function updateMsgBoxSelection(sel) {
        if (!_msgBatch || !_msgBoxSelect) return;
        const box = _msgBoxSelect.boxEl;
        if (box) {
            const left = Math.min(sel.startX, sel.curX);
            const top = Math.min(sel.startY, sel.curY);
            box.style.left = left + 'px';
            box.style.top = top + 'px';
            box.style.width = Math.abs(sel.curX - sel.startX) + 'px';
            box.style.height = Math.abs(sel.curY - sel.startY) + 'px';
        }
        const rect = {
            left: Math.min(sel.startX, sel.curX),
            top: Math.min(sel.startY, sel.curY),
            right: Math.max(sel.startX, sel.curX),
            bottom: Math.max(sel.startY, sel.curY)
        };
        for (const e of _msgBatch.entries) {
            try {
                const r = e.img.getBoundingClientRect();
                if (!r.width || !r.height) continue;
                const hit = r.left < rect.right && r.right > rect.left && r.top < rect.bottom && r.bottom > rect.top;
                setMsgEntrySelected(e, hit);
            } catch { /* ignore */ }
        }
        updateMsgBatchBar();
    }
    function startMsgBoxSelectOnDown(event) {
        if (!_msgBatch) return;
        if (event.button !== 0) return;
        if (event.target === _msgBatch.bar || (_msgBatch.bar && _msgBatch.bar.contains(event.target))) return;
        const t = event.target;
        // 起点需要落在消息容器内（图片或图片的祖先），不拦截输入框/面板自身
        if (root && root.contains(t)) return;
        if (isInsideComposer(t)) return;
        if (findMsgImageContainer(t) !== _msgBatch.container) return;
        // 关键：按下的是【已选中】图片 → 不进入框选（这通常是"拖拽导出整组"的手势）。
        // 保留 selected，交给原生 dragstart → dragCb 整组导出。否则框选会重算覆盖 selection。
        const entry = (t && t.tagName === 'IMG')
            ? _msgBatch.entries.find(e => e.img === t)
            : null;
        if (entry && _msgBatch.selected.has(entry.path)) {
            _msgBoxSelect = null;
            return;
        }
        _msgBoxSelect = { down: true, active: false, startX: event.clientX, startY: event.clientY, curX: event.clientX, curY: event.clientY, boxEl: null };
    }
    function moveMsgBoxSelect(event) {
        if (!_msgBatch || !_msgBoxSelect || !_msgBoxSelect.down) return;
        // 框选激活后阻止浏览器默认文本选择/图片拖动，防止与画框打架
        try {
            if (event.cancelable) {
                event.preventDefault();
                event.stopPropagation();
            }
        } catch { /* ignore */ }
        _msgBoxSelect.curX = event.clientX;
        _msgBoxSelect.curY = event.clientY;
        if (!_msgBoxSelect.active) {
            const dist = Math.hypot(event.clientX - _msgBoxSelect.startX, event.clientY - _msgBoxSelect.startY);
            if (dist < 6) return;   // 防误触：移动足够大才进入框选
            _msgBoxSelect.active = true;
            const box = document.createElement('div');
            box.style.cssText = 'position:fixed;z-index:999998;pointer-events:none;border:1.5px dashed var(--brand_theme,#3d9bff);background:var(--brand_theme,rgba(61,155,255,.16));border-radius:3px;';
            document.body.appendChild(box);
            _msgBoxSelect.boxEl = box;
            // 进入框选后禁止 QQ 原生图片拖拽（在 dragstart capture 里拦截）
            dlog('info', '🔎 消息图片框选激活');
        }
        updateMsgBoxSelection(_msgBoxSelect);
    }
    function upMsgBoxSelect() {
        if (!_msgBatch || !_msgBoxSelect) return;
        _msgBoxSelect.down = false;
        _msgBoxSelect.active = false;
        // 松手后移除选框虚线框（选中高亮的 outline 保留在图片上）
        try { if (_msgBoxSelect.boxEl?.parentNode) _msgBoxSelect.boxEl.remove(); } catch {}
        _msgBoxSelect.boxEl = null;
    }
    function enterMsgImageBatch(container) {
        const s = enterMsgImageBatchView(container || null, null);
        return !!s;
    }
    // 创建批量模式的视图与监听（不自动开始框选），返回 _msgBatch 状态
    function enterMsgImageBatchView(container, preComputedEntries) {
        try {
            exitMsgImageBatch();
            container = container || null;
            if (!container) {
                setNotice('未找到可批量选中的图片', true);
                return null;
            }
            const uniq = preComputedEntries || collectMsgImgEntries(container);
            if (!uniq.length) {
                setNotice('图片路径无法解析，无法批量导出', true);
                return null;
            }
            const s = _msgBatch = {
                container, entries: uniq,
                selected: new Set(),
                bar: null, countEl: null, allBtn: null, copyBtn: null,
                dragCb: null, keyCb: null, clickCb: null, downCb: null, moveCb: null, upCb: null
            };
            // 底部工具条
            try {
                const bar = s.bar = document.createElement('div');
                bar.dataset.qlsbMsgbatchBar = '1';
                bar.style.cssText = 'position:fixed;z-index:999999;left:50%;transform:translateX(-50%);bottom:16px;display:flex;align-items:center;gap:8px;background:var(--bg_top_light,#22262b);color:var(--text-primary,#c9cdd4);border:1px solid var(--border-level-1-color,rgba(127,127,127,.3));border-radius:10px;padding:8px 12px;font-size:13px;line-height:1.4;box-shadow:0 6px 20px rgba(0,0,0,.3);user-select:none;';
                const countEl = s.countEl = document.createElement('span');
                countEl.style.cssText = 'min-width:64px;color:var(--text-primary,#c9cdd4);';
                const allBtn = s.allBtn = document.createElement('button');
                allBtn.type = 'button';
                allBtn.textContent = '全选';
                allBtn.style.cssText = 'border:0;background:transparent;color:#3d9bff;cursor:pointer;font-size:13px;padding:4px 8px;border-radius:6px;';
                const copyBtn = s.copyBtn = document.createElement('button');
                copyBtn.type = 'button';
                copyBtn.textContent = '复制';
                copyBtn.style.cssText = 'border:0;background:#3d9bff;color:#fff;cursor:pointer;font-size:13px;padding:5px 14px;border-radius:8px;';
                const closeBtn = document.createElement('button');
                closeBtn.type = 'button';
                closeBtn.textContent = '退出';
                closeBtn.style.cssText = allBtn.style.cssText;
                bar.append(countEl, allBtn, copyBtn, closeBtn);
                document.body.appendChild(bar);
                allBtn.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    ev.stopImmediatePropagation();
                    try {
                        const selectAll = s.selected.size !== s.entries.length;
                        for (const e of s.entries) setMsgEntrySelected(e, selectAll);
                        s.selected.clear();
                        if (selectAll) for (const e of s.entries) s.selected.add(e.path);
                        updateMsgBatchBar();
                        dlog('info', '🔎 批量栏「全选」点击, entries=', s.entries.length, '→selected=', s.selected.size, 'selectAll=', selectAll);
                    } catch (err) {
                        dlog('error', '🔎 批量栏「全选」异常:', err?.message || err);
                    }
                });
                copyBtn.addEventListener('click', async (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    ev.stopImmediatePropagation();
                    const paths = Array.from(s.selected);
                    if (!paths.length) { showMsgToast('请先框选或点选要复制的图片', true); return; }
                    dlog('info', '🔎 批量栏「复制」点击, selected=', paths.length);
                    // 复制前先确保原图下载（聊天记录/折叠消息未打开过的图片可能只有缩略图）
                    await ensureBatchOriginalFiles(s.entries);
                    copyLocalStickerFileWithResult(paths).then(result => {
                        const ok = result?.ok === true;
                        if (ok) {
                            const count = result.count || result.files?.length || paths.length;
                            // 复制成功后不自动退出批量模式：按用户要求本模式只由 ESC / 「退出」关闭，
                            // 便于继续框选/复制其他图片
                            showMsgToast(`已复制 ${count} 张图片到剪贴板（ESC 或「退出」结束）`);
                        } else {
                            showMsgToast(`复制失败：${result?.reason || '未知原因'}`, true);
                        }
                    }).catch(() => showMsgToast('复制失败', true));
                });
                closeBtn.addEventListener('click', (ev) => {
                    ev.preventDefault();
                    ev.stopPropagation();
                    ev.stopImmediatePropagation();
                    exitMsgImageBatch();
                });
            } catch {}
            // Ctrl+C 复制选中（capture 阶段拦截）
            s.keyCb = async (ev) => {
                if (!_msgBatch) return;
                if (ev.ctrlKey && (ev.key === 'c' || ev.key === 'C')) {
                    const paths = Array.from(_msgBatch.selected);
                    if (paths.length) {
                        ev.preventDefault();
                        ev.stopPropagation();
                        ev.stopImmediatePropagation();
                        await ensureBatchOriginalFiles(_msgBatch.entries);
                        copyLocalStickerFileWithResult(paths).then(result => {
                            if (result?.ok === true) {
                                const count = result.count || result.files?.length || paths.length;
                                showMsgToast(`已复制 ${count} 张图片到剪贴板（ESC 或「退出」结束）`);
                            } else {
                                showMsgToast(`复制失败：${result?.reason || '未知原因'}`, true);
                            }
                        }).catch(() => showMsgToast('复制失败', true));
                    }
                } else if (ev.key === 'Escape') {
                    ev.preventDefault();
                    ev.stopPropagation();
                    ev.stopImmediatePropagation();
                    exitMsgImageBatch();
                }
            };
            document.addEventListener('keydown', s.keyCb, true);
            // 拖动框选（capture 阶段）
            s.downCb = startMsgBoxSelectOnDown;
            s.moveCb = moveMsgBoxSelect;
            s.upCb = upMsgBoxSelect;
            document.addEventListener('mousedown', s.downCb, true);
            document.addEventListener('mousemove', s.moveCb, true);
            document.addEventListener('mouseup', s.upCb, true);
            // 拖拽导出：拖拽任一选中图片 = 整组导出
            s.dragCb = (ev) => {
                if (!_msgBatch) return;
                const t = ev.target;
                if (!(t && t.tagName === 'IMG')) return;
                const entry = _msgBatch.entries.find(e => e.img === t);
                if (!entry) return;
                const paths = Array.from(_msgBatch.selected);
                if (paths.length && _msgBatch.selected.has(entry.path)) {
                    ev.preventDefault();
                    ev.stopPropagation();
                    ev.stopImmediatePropagation();
                    const bridge = getBridge();
                    if (typeof bridge?.exportLocalStickerFiles === 'function') {
                        // 拖出前先确保原图下载（聊天记录/折叠消息未打开过的图片可能只有缩略图）
                        ensureBatchOriginalFiles(_msgBatch.entries).then(() => {
                            bridge.exportLocalStickerFiles(paths).then(result => {
                                // 拖拽导出成功后不自动退出批量模式（只由 ESC / 「退出」关闭），
                                // 支持"先拖 1 张 → 再框选/拖另一张"的连续操作
                                showMsgToast(result?.ok === true ? `已拖出 ${paths.length} 张原图（ESC 或「退出」结束）` : `拖拽失败：${result?.reason || 'unknown'}`, result?.ok !== true);
                            }).catch(() => showMsgToast('拖拽失败', true));
                        });
                    } else {
                        showMsgToast('拖拽通道不可用', true);
                    }
                }
            };
            document.addEventListener('dragstart', s.dragCb, true);
            // 单击图片 = 切换选中（批量模式下拦截 QQ 打开大图；未选中→选中，已选中→取消）
            s.clickCb = (ev) => {
                if (!_msgBatch) return;
                const t = ev.target;
                if (!(t && t.tagName === 'IMG')) return;
                const entry = _msgBatch.entries.find(e => e.img === t);
                if (!entry) return;
                ev.preventDefault();
                ev.stopPropagation();
                ev.stopImmediatePropagation();
                setMsgEntrySelected(entry, !_msgBatch.selected.has(entry.path));
                updateMsgBatchBar();
            };
            document.addEventListener('click', s.clickCb, true);
            updateMsgBatchBar();
            dlog('info', '🔎 进入图片框选批量导出模式, 图片数=', uniq.length);
            setNotice(`鼠标拖动框选图片，复制(${uniq.length}张)或 Ctrl+C / 拖拽导出`, false);
            startMsgBatchKeepAlive();
            return s;
        } catch (e) {
            exitMsgImageBatch();
            dlog('error', '❌ 进入图片框选批量导出模式异常:', e?.message || e);
            setNotice('批量导出初始化失败', true);
            return null;
        }
    }
    function handleChatMessageImageContextMenu(event) {
        if (!event || !(event.target instanceof Node)) return;
        if (root && root.contains(event.target)) return;
        // 在本地贴纸查看器内右键：交给查看器自己的菜单（复制/另存为/添加到贴纸），
        // 不再注入/弹出"添加到贴纸、批量选图"（查看器里不需要批量选图）
        if (stickerLightbox && stickerLightbox.isOpen() && stickerLightbox.contains(event.target)) return;
        // 每次右键前先清掉可能残留在旧菜单里的注入项（防止旧菜单误导下一次注入定位）
        try { document.querySelectorAll?.('[data-qlsb-item], [data-qlsb-sep]').forEach(n => { try { n.remove(); } catch {} }); } catch {}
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
        lastAddToStickerAnchor = info;
        const x = typeof event.clientX === 'number' ? event.clientX : 0;
        const y = typeof event.clientY === 'number' ? event.clientY : 0;
        // 记录/折叠消息图（image-content）与输入框贴纸图（editor-el）右键：
        //   记录/折叠的右键菜单由 QQ 在独立窗口层渲染，DOM 摸不到 → 注入必失败（日志证实）；
        //   输入框贴纸图注入虽成功，但菜单末端常落在窗口底部被发送栏遮挡、按钮点了没反应。
        // 聊天显示区：注入虽可成功，但会与浮层兜底"先浮层后按钮"同时出现（不稳定）。
        // 所有消息图片右键【一律直接弹右侧浮层】（添加到贴纸 / 批量选图），不再往原生菜单注入按钮。
        const isRecordImg = target.classList?.contains?.('image-content') || !!target.closest?.('[class*="image-content"]');
        const isComposerImg = /editor-el/i.test(String(target.className || '')) || !!target.closest?.('msg-img[class*="editor-el"]');
        window.clearTimeout(pendingAddToStickerCleanupAt);
        window.setTimeout(() => {
            try {
                if (document.querySelector?.('[data-qlsb-item="add-to-sticker"]')) return;
                // 按场景传偏移（= 原生菜单实测宽度 + 0px 空隙）：
                //   输入区原生菜单 ≈165px，实测仍有 ~10px 重叠 → 190
                //   聊天记录原生菜单 ≈140px → 148；折叠消息原生菜单 ≈150px → 158
                //   聊天显示区原生菜单（含多选/添加表情/删除等）较宽 → 180
                // showFloatingMenu 内部会先尝试动态测量原生菜单，测量失败才用这里的预设兜底。
                let hint = 158; // 默认按折叠消息宽度
                if (isComposerImg) {
                    hint = 190;
                } else if (isRecordImg) {
                    // 聊天记录窗口（#/record 或 record 容器）宽度较窄 ≈140px；主聊天里的折叠消息 ≈150px
                    const recordHash = /^#\/record($|\?)/.test(String(location.hash || ''));
                    const recordScope = !!target.closest?.('.chat-record-list, .msg-record-container, .record-msg-panel, .message-panel');
                    hint = (recordHash || recordScope) ? 148 : 158;
                } else {
                    hint = 180; // 聊天显示区原生菜单（多选/添加表情/删除等）实测较宽
                }
                if (showFloatingMenu(info, x, y, hint)) {
                    dlog('info', '🔎 消息图片右键 → 直接右侧浮层（右键点=', Math.round(x), ',', Math.round(y), '，偏移预设=', hint, '）');
                }
            } catch { /* ignore */ }
        }, 120);
        return;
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
    let suggestionItems = [];       // 全部匹配结果（最多 SUGGESTION_MAX_ITEMS 条）
    let suggestionPage = 0;         // 当前页（每页 SUGGESTION_PAGE_SIZE 个）
    let suggestionTarget = null;
    let suggestionTokenText = '';
    let debounceSuggestionTimer = 0;
    const SUGGESTION_PAGE_SIZE = 10;   // 每页显示的候选数（一屏一行）
    const SUGGESTION_MAX_ITEMS = 100;  // 最多收录的结果数（最多翻 10 页），防索引库量级过大爆内存
    function closeSuggestionPopup() {
        if (suggestionPopup && suggestionPopup.parentNode) {
            suggestionPopup.remove();
        }
        suggestionPopup = null;
        suggestionItems = [];
        suggestionPage = 0;
        suggestionTarget = null;
        suggestionTokenText = '';
        window.clearTimeout(debounceSuggestionTimer);
    }
    function openSuggestionPopup(target, matches, tokenText) {
        if (!target || !matches.length) {
            closeSuggestionPopup();
            return;
        }
        // 创建弹窗（仅首次）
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
            // 鼠标滚轮：翻页（上一页/下一页），每页 10 个表情，不会动高亮选择
            popup.addEventListener('wheel', ev => {
                ev.preventDefault();
                if (!suggestionItems.length) return;
                const delta = ev.deltaY || ev.deltaX;
                if (!delta) return;
                const totalPages = Math.max(1, Math.ceil(suggestionItems.length / SUGGESTION_PAGE_SIZE));
                const dir = delta > 0 ? 1 : -1;
                const next = Math.min(totalPages - 1, Math.max(0, suggestionPage + dir));
                if (next !== suggestionPage) {
                    suggestionPage = next;
                    renderSuggestionPage();
                }
            }, { passive: false });
            document.body.appendChild(popup);
        }
        suggestionItems = matches.slice(0, SUGGESTION_MAX_ITEMS);
        suggestionPage = 0;
        suggestionTarget = target;
        suggestionTokenText = tokenText;
        renderSuggestionPage();
    }

    // 渲染当前页（suggestionPage）的候选，并定位弹窗
    function renderSuggestionPage() {
        const popup = suggestionPopup;
        if (!popup) return;
        popup.innerHTML = '';
        const totalPages = Math.max(1, Math.ceil(suggestionItems.length / SUGGESTION_PAGE_SIZE));
        suggestionPage = Math.min(suggestionPage, totalPages - 1);
        const start = suggestionPage * SUGGESTION_PAGE_SIZE;
        const pageItems = suggestionItems.slice(start, start + SUGGESTION_PAGE_SIZE);
        pageItems.forEach((entry, idx) => {
            const globalIdx = start + idx;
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
                // 若在这里才读 suggestionItems[globalIdx] 会拿到 undefined 导致点选无效。
                const hit = suggestionItems[globalIdx];
                closeSuggestionPopup();
                if (hit) {
                    activateSticker(hit.path, { type: 'suggestion' });
                }
            });
            const media = createStickerPreview(entry.path);
            media.style.cssText = 'width:46px;height:46px;object-fit:contain;';
            if (media instanceof HTMLImageElement) {
                media.referrerPolicy = 'no-referrer';
                // 默认加载原图（GIF 动图），失败时保留缩略图。鼠标悬停也保持原图不切换
                getOriginalPreviewUrl(entry.path).then(originalUrl => {
                    if (originalUrl && media.isConnected && media.src !== originalUrl) {
                        media.src = originalUrl;
                    }
                }).catch(() => {});
            }
            const label = document.createElement('div');
            label.textContent = entry.label.length > 6 ? entry.label.slice(0, 6) + '…' : entry.label;
            label.style.cssText = 'font-size:11px;color:var(--text-primary, #1f2329);max-width:52px;overflow:hidden;white-space:nowrap;text-overflow:ellipsis;';
            item.append(media, label);
            if (idx === 0) {
                item.style.background = 'var(--overlay_hover, rgba(0,0,0,.06))';
            }
            popup.appendChild(item);
        });
        // 页码指示（仅当有多页时）
        if (totalPages > 1) {
            const indicator = document.createElement('div');
            indicator.style.cssText = 'flex:none;align-self:center;font-size:11px;color:var(--text-secondary, #888);padding:0 4px;user-select:none;';
            indicator.textContent = `${suggestionPage + 1}/${totalPages}`;
            popup.appendChild(indicator);
        }
        // 定位弹窗
        if (suggestionTarget instanceof Node) {
            const rect = typeof suggestionTarget.getBoundingClientRect === 'function'
                ? suggestionTarget.getBoundingClientRect()
                : { left: window.innerWidth / 2, top: window.innerHeight / 2, bottom: window.innerHeight / 2, width: 0 };
            const popupRect = popup.getBoundingClientRect();
            let top = rect.top - popupRect.height - 6;
            if (top < 8) {
                top = rect.bottom + 6;
            }
            let left = Math.min(
                Math.max(8, rect.left),
                window.innerWidth - popupRect.width - 8
            );
            popup.style.left = `${left}px`;
            popup.style.top = `${top}px`;
        }
    }

    function getActiveSuggestionIndex() {
        if (!suggestionPopup) return -1;
        // 只统计 item 按钮（排除页码指示器 div）
        const children = Array.from(suggestionPopup.children).filter(
            child => child instanceof HTMLButtonElement
        );
        for (let i = 0; i < children.length; i += 1) {
            if (children[i].style.background && children[i].style.background !== 'transparent') return i;
        }
        return 0;
    }
    function showFloatingMenu(anchorInfo, x, y, offsetHint) {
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
        item.style.cssText = `display:flex;align-items:center;gap:8px;padding:6px 14px;cursor:pointer;white-space:nowrap;`;
        item.innerHTML = `<span aria-hidden="true" style="display:inline-grid;place-items:center;width:16px;height:16px;flex:0 0 16px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 5v14M5 12h14"/></svg></span><span>添加到本地贴纸…</span>`;
        const itemLinkStyle = i => {
            i.addEventListener('mouseenter', () => { i.style.background = 'rgba(18,183,245,.12)'; });
            i.addEventListener('mouseleave', () => { i.style.background = ''; });
        };
        itemLinkStyle(item);
        item.addEventListener('click', e => {
            e.preventDefault();
            e.stopPropagation();
            const captured = pendingAddToStickerAnchor || lastAddToStickerAnchor || anchorInfo;
            menu.remove();
            if (typeof openAddToStickerDialog === 'function') openAddToStickerDialog(captured, pendingAddToStickerImgEl);
        });
        menu.appendChild(item);
        // 独立的"批量选图"浮层项（设置里关闭则不显示）
        try {
            if (getConfig().msgBatchSelectEnabled !== false) {
                const batchItem = document.createElement('div');
                batchItem.setAttribute('role', 'menuitem');
                batchItem.style.cssText = item.style.cssText;
                batchItem.innerHTML = `<span aria-hidden="true" style="display:inline-grid;place-items:center;width:16px;height:16px;flex:0 0 16px;"><svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="2"/><path d="M8 12h8M12 8v8"/></svg></span><span>批量选图</span>`;
                itemLinkStyle(batchItem);
                batchItem.addEventListener('click', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    menu.remove();
                    if (typeof fireMsgBatchSelect === 'function') fireMsgBatchSelect();
                });
                menu.appendChild(batchItem);
            }
        } catch { /* ignore */ }
        document.body.appendChild(menu);
        const rect = menu.getBoundingClientRect();
        const menuW = rect.width || 168;
        const menuH = rect.height || 40;
        const vw = window.innerWidth || document.documentElement.clientWidth || 800;
        const vh = window.innerHeight || document.documentElement.clientHeight || 600;
        // 浮层放在右键弹出（QQ 原生日菜单）的【右侧】，不再与原生菜单重叠。
        // 优先动态测量当前打开的原生右键菜单：聊天输入区等场景菜单在 DOM 里可测到，
        // 直接用"原生菜单右边缘 + 0px"贴住（严丝合缝）；测量失败（聊天记录/折叠消息的
        // 原生菜单在独立窗口层，DOM 摸不到）才回退到调用方传入的 offsetHint 预设。
        // 各场景原生菜单实测宽度（QQ 截图量取）：聊天输入区≈165px、聊天记录≈140px、折叠消息≈150px。
        // offsetHint 由调用方按场景传入（菜单宽 + 0px 空隙）；未传时默认 150。
        const gap = 0;
        let nativeRight = null;
        let nativeLeft = null;
        let nativeTop = null;
        try {
            const candidates = document.querySelectorAll('[role="menu"], [class*="context-menu"], [class*="ctx-menu"], .q-context-menu, .menu-container');
            let best = null;
            let bestDist = Infinity;
            for (const el of candidates) {
                if (!(el instanceof Element)) continue;
                if (el.id === 'qlsb-floating-menu' || el.contains(menu) || menu.contains(el)) continue;
                const r = el.getBoundingClientRect();
                if (r.width < 50 || r.height < 30) continue;
                if (r.right <= 0 || r.bottom <= 0 || r.left >= vw || r.top >= vh) continue;
                if (r.width >= vw * 0.5 || r.height >= vh * 0.5) continue; // 视口级灰底壳
                const cx = r.left + r.width / 2;
                const cy = r.top + r.height / 2;
                const dist = Math.hypot(cx - x, cy - y);
                if (dist < bestDist && dist < 500) { bestDist = dist; best = el; }
            }
            if (best) {
                const br = best.getBoundingClientRect();
                nativeRight = br.right;
                nativeLeft = br.left;
                nativeTop = br.top;
            }
        } catch { /* ignore */ }
        let posX = (x || 0);
        let side = 'right';
        if (nativeRight != null) {
            // 动态测量成功：紧贴原生菜单右侧（0px 空隙，严丝合缝）
            posX = nativeRight + gap;
            if (posX + menuW > vw - 8) {
                posX = Math.max(8, nativeLeft - menuW - gap); // 右侧放不下 → 原生菜单左侧，同样 0px 空隙
                side = 'left';
            }
        } else {
            // 回退：按点击点 + 预设宽度估算（两侧空隙统一 0px）
            const nativeMenuW = (typeof offsetHint === 'number' && offsetHint > 0) ? offsetHint : 150;
            posX = (x || 0) + nativeMenuW + gap;
            if (posX + menuW > vw - 8) {
                posX = Math.max(8, (x || 0) - menuW - gap);
                side = 'left';
            }
        }
        // 高度对齐：能测到原生菜单时直接对齐其顶部；测不到则对齐右键点击点的 y
        let posY = nativeTop != null ? nativeTop : (y || 0);
        if (posY + menuH > vh - 8) posY = Math.max(8, vh - menuH - 8);
        if (posX < 8) posX = 8;
        if (posY < 8) posY = 8;
        dlog('info', `🔎 浮层定位: 侧=${side} x=${Math.round(posX)} y=${Math.round(posY)}（点击=${Math.round(x)},${Math.round(y)} 视口=${Math.round(vw)}x${Math.round(vh)} 菜单宽=${Math.round(menuW)} 原生菜单测量=${nativeRight != null ? '成功' : '失败'}）`);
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
        // 只操作 item 按钮（排除页码指示器 div）
        const children = Array.from(suggestionPopup.children).filter(
            child => child instanceof HTMLButtonElement
        );
        const len = children.length;
        const next = ((idx % len) + len) % len;
        children.forEach((child, i) => {
            child.style.background = i === next ? 'var(--overlay_hover, rgba(0,0,0,.06))' : 'transparent';
        });
    }
    function confirmSuggestionIndex(idx) {
        const entry = suggestionItems[suggestionPage * SUGGESTION_PAGE_SIZE + idx];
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
            openSuggestionPopup(anchorEl, matches.slice(0, SUGGESTION_MAX_ITEMS), token);
        }
    }
    // 统一的建议索引触发：防抖后提取 token 并运行搜索引擎（input / paste / keyup 共用）
    function scheduleComposerSuggest(target) {
        window.clearTimeout(debounceSuggestionTimer);
        debounceSuggestionTimer = window.setTimeout(() => {
            const token = extractTokenFromEditor(target);
            console.debug('[QQNT-Toolbox] handleComposerInput token:', JSON.stringify(token));
            runSuggestionEngine(token, target);
        }, 120);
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
        scheduleComposerSuggest(target);
    }

    // 粘贴兜底：QQ 编辑器（ProseMirror）粘贴时可能不派发标准 input 事件，
    // 用 paste 事件延时到 DOM 更新后再触发索引，保证 Ctrl+V 粘贴的文字能命中备注
    function handleComposerPaste(event) {
        const target = event.target;
        try {
            if (!isInsideComposer(target)) return;
        } catch {
            return;
        }
        // 粘贴后内容尚未写入 DOM，下一帧再走统一防抖提取
        window.setTimeout(() => scheduleComposerSuggest(target), 0);
    }

    // 删除 / 英文输入兜底：Backspace/Delete 删除文字时可能不触发 input 事件，
    // 直接输入英文（字母/数字）时 ProseMirror 也可能不派发标准 input 事件，
    // 用 keyup 兜底触发索引（中文输入法由 compositionend → input 事件处理）
    function handleComposerKeyup(event) {
        if (event.isComposing) return;
        const key = event.key;
        // Backspace/Delete 删除，以及单字符键（英文/数字）→ 触发索引
        if (key !== 'Backspace' && key !== 'Delete' && (typeof key !== 'string' || key.length !== 1)) {
            return;
        }
        const target = event.target;
        try {
            if (!isInsideComposer(target)) return;
        } catch {
            return;
        }
        scheduleComposerSuggest(target);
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
        // 无论复用还是重建，都让焦点进入面板（聚焦当前分组按钮），
        // 否则焦点留在聊天输入框 → isFocusInEditable() 拦截左右键，预选无法激活。
        // 渲染是异步的，等面板可见后下一帧再聚焦，确保分组按钮已渲染。
        requestAnimationFrame(() => {
            if (root && !root.hidden && activePackKey) {
                focusPackButton(activePackKey);
            }
        });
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
        // 有子弹窗（备注/移动/添加贴纸对话框）打开时，点击弹窗内部/遮罩不关闭面板，
        // 由弹窗自身的 click 处理（e.target === layer）负责关闭弹窗
        const openDialog = document.querySelector('.qls-dialog-layer:not([hidden])');
        const insideDialog = openDialog instanceof Element
            && openDialog.isConnected
            && openDialog.contains(event.target);
        // 查看器打开时，点击查看器内部也不关闭面板（查看器关闭后面板仍保留）
        const insideLightbox = !!(stickerLightbox && stickerLightbox.isOpen()
            && stickerLightbox.contains(event.target));
        if (!root?.hidden && !root.contains(event.target) && !anchor?.contains?.(event.target) &&
            !onFloatingUi && !insideDialog && !insideLightbox) {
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

    // 判断当前焦点是否在可编辑区域（聊天输入框等），是则热键让位，避免干扰打字
    function isFocusInEditable() {
        const el = document.activeElement;
        if (!(el instanceof Element)) return false;
        if (el instanceof HTMLInputElement || el instanceof HTMLTextAreaElement || el instanceof HTMLSelectElement) {
            return true;
        }
        if (el.isContentEditable) return true;
        // 兜底：向上找 contenteditable / composer 容器
        try {
            const composer = el.closest?.('.ck-content, .qq-msg-editor, [contenteditable="true"], textarea, input, [role="textbox"]');
            return Boolean(composer);
        } catch {
            return false;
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
        // 分组栏键盘导航：左右方向键只移动高亮选择（不切换分组内容），回车才真正切换。
        // 左右键：面板打开即可用，不依赖焦点落在面板内（焦点在聊天输入框也能激活预选）。
        // 但有弹窗（重命名/移动对话框）打开时让位，避免干扰对话框输入框的光标移动。
        const dialogOpen = document.querySelector('.qls-dialog-layer')?.contains?.(document.activeElement);
        if (root && !root.hidden && root.isConnected && !dialogOpen &&
            (event.key === 'ArrowLeft' || event.key === 'ArrowRight' || !isFocusInEditable())) {
            if (event.key === 'ArrowLeft' || event.key === 'ArrowRight') {
                const dir = event.key === 'ArrowRight' ? 1 : -1;
                consumeEvent(event);
                navigatePackHighlight(dir);
                return;
            }
            // Enter：把高亮的分组真正切换进去（只在高亮 ≠ 当前内容时才渲染）
            if (event.key === 'Enter' && highlightedPackKey && highlightedPackKey !== activePackKey) {
                const packs = store?.stickerPacks;
                const pack = Array.isArray(packs)
                    ? packs.find(p => packIdentity(p) === highlightedPackKey)
                    : null;
                if (pack) {
                    consumeEvent(event);
                    renderPack(pack);
                    return;
                }
            }
        }
        // 内容区视野热键：↑/↓ 逐行、PgUp/PgDn 翻页、Home/End 置顶/置底。
        // 只改变视野，不修改表情位置；面板打开即可用（焦点不在可编辑区域）
        if (['ArrowUp', 'ArrowDown', 'PageUp', 'PageDown', 'Home', 'End'].includes(event.key) &&
            root && !root.hidden && root.isConnected &&
            !isFocusInEditable()) {
            const scrollTarget = content;
            if (scrollTarget instanceof HTMLElement) {
                if (event.key === 'Home') {
                    scrollTarget.scrollTop = 0;
                    consumeEvent(event);
                    return;
                }
                if (event.key === 'End') {
                    scrollTarget.scrollTop = scrollTarget.scrollHeight;
                    consumeEvent(event);
                    return;
                }
                const dir = (event.key === 'ArrowDown' || event.key === 'PageDown') ? 1 : -1;
                if (event.key === 'PageUp' || event.key === 'PageDown') {
                    // 翻页：按一屏滚动（留 12% 重叠，方便连贯阅读）
                    const page = Math.max(120, scrollTarget.clientHeight * 0.88);
                    scrollTarget.scrollTop += dir * page;
                } else {
                    // 逐行：步长 ≈ 一行贴纸高度（接近滚轮一格的手感），按住方向键可连续滚动
                    const step = Math.max(48, Math.round((scrollTarget.clientHeight || 320) / 6));
                    scrollTarget.scrollTop += dir * step;
                }
                consumeEvent(event);
                return;
            }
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

    // 浮动诊断 Tooltip 系统已抽离到 local-sticker/tooltip.js
    // （showFloatTooltip / hideFloatTooltip / installTooltipDelegation）

    // ============ BUG2：复制输入框内的本地贴纸 ============
    // QQ 对 data: URL 的贴纸做复制时无法解析到本地文件，会提示"文件不存在"。
    // 这里在 copy 事件（捕获阶段）拦截：确认复制的确是我们注入的本地贴纸后，
    // 阻止 QQ 的默认处理，改用 IPC 读原文件写入剪贴板（真实文件），
    // 这样就能直接粘贴到其他窗口。非贴纸复制（文字/普通图片）不拦截。
    function resolveLocalStickerPathFromElement(element) {
        if (!(element instanceof Element)) return '';
        // 统一出口：任何反查出的路径都先把 Thumb 段归一成 Ori（【原图】优先）。
        // 复制/拖拽/批量导出都走这里，保证出来的都是原图；没有原图时才退回 Thumb。
        const ori = p => normalizeToOriginal(p);
        // ① msg-img[data] 的 data JSON（schema 注入的贴纸 / 拖入的消息图都带 localPath）→ 权威来源
        if (element.tagName?.toLowerCase?.() === 'msg-img') {
            const data = element.getAttribute('data');
            if (data) {
                try {
                    const parsed = JSON.parse(data);
                    const p = String(parsed?.localPath || parsed?.path || '').trim();
                    if (/^[a-zA-Z]:[\\/]/.test(p)) return ori(p);
                } catch { /* ignore */ }
            }
            // msg-img 内部可能有 <img> 子元素 → 用 img 解析（data-url / appimg://）
            const innerImg = element.querySelector?.('img');
            if (innerImg) {
                const innerPath = resolveStickerPathFromImg(innerImg);
                if (innerPath) return ori(innerPath);
            }
        }
        // ② img 自身的真实磁盘路径最可靠（拖入消息图：data-url 本地路径 / src appimg:// 或本地路径）。
        //    必须优先于 data-sticker-path —— 防止被误打的贴纸路径盖过消息图真实路径。
        const dataUrlRaw = String(element.getAttribute('data-url') || '').trim();
        if (/^[a-zA-Z]:[\\/]/.test(dataUrlRaw)) return ori(dataUrlRaw);
        const srcRaw = String(element.getAttribute('src') || '').trim();
        if (/^[a-zA-Z]:[\\/]/.test(srcRaw)) return ori(srcRaw);
        if (/^appimg:\/\//i.test(srcRaw)) {
            try {
                const raw = srcRaw.slice(srcRaw.indexOf('appimg://') + 'appimg://'.length);
                const decoded = decodeURIComponent(raw);
                const candidate = decoded.replace(/\//g, '\\');
                if (/^[a-zA-Z]:\\/.test(candidate)) return ori(candidate);
            } catch { /* ignore */ }
        }
        // ③ 我们注入的标记（data: URL 贴纸需要）
        for (const attr of ['data-sticker-path', 'data-local-path']) {
            const value = String(element.getAttribute(attr) || '').trim();
            if (/^[a-zA-Z]:[\\/]/.test(value)) return ori(value);
        }
        // ④ data: URL 反向索引兜底
        const imgPath = resolveStickerPathFromImg(element);
        if (imgPath) return ori(imgPath);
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

    async function copyLocalStickerFileWithResult(stickerPathOrPaths) {
        const paths = Array.isArray(stickerPathOrPaths)
            ? stickerPathOrPaths
            : (String(stickerPathOrPaths || '').trim() ? [String(stickerPathOrPaths).trim()] : []);
        if (!paths.length) return { ok: false, reason: 'empty', count: 0 };
        const bridge = getBridge();
        if (typeof bridge?.copyLocalStickerImage !== 'function') return { ok: false, reason: 'no-bridge', count: 0 };
        try {
            const result = await bridge.copyLocalStickerImage(paths);
            if (result?.ok === true) {
                dlog('info', '[COPY-DEBUG] ✅ 剪贴板写入成功:', { count: result.count || result.files?.length || 1, source: result.source || 'unknown', files: result.files });
                return result;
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
                            const res2 = await bridge.copyLocalStickerPng({ base64: pngBase64, html: `<img src="${dataUrl}" />` });
                            if (res2?.ok === true) {
                                dlog('info', '[COPY-DEBUG] ✅ 单图解码失败，画布转 PNG 写入成功:', { fileName: result.fileName });
                                return res2;
                            }
                            dlog('error', '[COPY-DEBUG] ❌ 画布转 PNG 写入失败:', String(res2?.reason || 'unknown'));
                        }
                    }
                } catch (error) {
                    dlog('error', '[COPY-DEBUG] ❌ 画布转 PNG 兜底异常:', error?.message || error);
                }
            }
            dlog('error', '[COPY-DEBUG] ❌ 剪贴板写入失败:', String(result?.reason || 'unknown'), result?.detail ? String(result.detail).slice(0, 200) : '');
            return result || { ok: false, reason: 'unknown', count: 0 };
        } catch (error) {
            dlog('error', '[COPY-DEBUG] ❌ 剪贴板 IPC 异常:', error?.message || error);
            return { ok: false, reason: 'ipc-error', count: 0 };
        }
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
            // 用宽选择器覆盖输入框里所有图片（贴纸 / 拖入的消息图 msg-img / img[data-url] 等）：
            // 早期只认特定 data 属性，拖入的消息图缺属性时会被漏掉 → "全选后拖拽只导出 1 张"
            const imgs = Array.from(composer.querySelectorAll('img, msg-img'));
            if (imgs.length < 2) { clearBatch(); return; }
            const sel = document.getSelection?.();
            const r = sel?.rangeCount ? sel.getRangeAt(0) : null;
            const batchSet = new Set();
            let count = 0;
            if (r) {
                for (const img of imgs) {
                    if (r.intersectsNode && r.intersectsNode(img)) {
                        count++;
                        const p = resolveLocalStickerPathFromElement(img);
                        if (p && isLocalStickerPath(p)) batchSet.add(p);
                    }
                }
            }
            // 兼容"点击多选/全选（DOM 选区可能被折叠）"：补充收集编辑器"选中态"widget 里的贴纸
            if (batchSet.size < 2) {
                try {
                    const wrappers = Array.from(composer.querySelectorAll(
                        '.ck-widget_selected, .ck-widget_wrapper_selected, .ProseMirror-selectednode, .selectednode, [data-selected]'
                    ));
                    for (const el of wrappers) {
                        const imgs2 = el.matches?.('img, msg-img, [data-local-path], [data-sticker-path]')
                            ? [el]
                            : Array.from(el.querySelectorAll?.('img, msg-img, [data-local-path], [data-sticker-path]') || []);
                        for (const img of imgs2) {
                            const p = resolveLocalStickerPathFromElement(img);
                            if (p && isLocalStickerPath(p)) batchSet.add(p);
                        }
                    }
                    if (batchSet.size >= 2) count = batchSet.size;
                } catch { /* ignore */ }
            }
            if (count >= 2 && batchSet.size >= 2) {
                _pendingDragBatch = Array.from(batchSet);
                _pendingDragBatchAt = Date.now();
                dlog('info', '[COPY-DEBUG] 🏷️ 拖前多选采样成功（', batchSet.size, '）张');
            } else {
                clearBatch();
            }
        } catch { clearBatch(); }
    }

    // 判断是否为"未打标的 data: URL 贴纸"（刚插入、data-sticker-path 标记还没 flush），
    // 用于拖拽导出的保守兜底：只有这种 img 才可能按"最近插入路径"导出。
    function isUnboundDataUrlPic(el) {
        try {
            if (!(el instanceof Element)) return false;
            if (el.hasAttribute?.('data-sticker-path') || el.hasAttribute?.('data-local-path')) return false;
            const dataUrl = String(el.getAttribute?.('data-url') || '').trim();
            const src = String(el.getAttribute?.('src') || '').trim();
            if (!dataUrl.startsWith('data:')) return false;
            if (!src.startsWith('data:')) return false;
            return true;
        } catch { return false; }
    }

    // 拖拽贴纸到桌面/其他窗口 = 导出真实文件（Electron 主进程 startDrag 多文件）
    let _lastDragAttemptAtMs = 0;
    let _lastDragAttemptPath = ''; // 去重按"同一目标路径"判断，连续拖不同图片不被误吞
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
                'img.editor-el__pic, img[data-sticker-path], img[data-local-path], img[data-url], img[src*="appimg"], msg-img, msg-img[data], [data-local-path]'
            );
            let exactPath = dragImg ? resolveLocalStickerPathFromElement(dragImg) : '';
            // 贴纸刚插入、data-sticker-path 标记还没 flush 时路径会解不出 → 保守兜底：
            // 仅当（被拖的是未打标的 data: URL 贴纸）且（最近恰好只插入过 1 张贴纸）时，
            // 按最近插入路径导出；存在多张歧义时宁可停在原样也不导错文件。
            if (!exactPath && dragImg && isUnboundDataUrlPic(dragImg)) {
                const recent = recentInsertedStickerPaths();
                if (recent.length === 1) exactPath = recent[0];
            }
            if (!exactPath || !isLocalStickerPath(exactPath)) {
                // 诊断：拖拽导出中止时打印参数，便于下次测试定位
                dlog('error', '[COPY-DEBUG] ❌ 拖拽导出中止：路径无法解析', {
                    tag: dragImg?.tagName || '',
                    marked: dragImg?.hasAttribute?.('data-sticker-path') || false,
                    dataUrl: String(dragImg?.getAttribute?.('data-url') || '').slice(0, 50),
                    src: String(dragImg?.getAttribute?.('src') || '').slice(0, 70),
                    recentCount: recentInsertedStickerPaths().length,
                    target: String(targetEl.tagName || '')
                });
                return;
            }
            // === 批量选中检测 ===
            // 只有编辑器层面确实选中了多张贴纸（widget 带选中 class）才整组导出；
            // 否则恒为被拖的那张。不能靠 document 选区（拖拽时总是横跨所有图片）。
            let awaitPaths = [exactPath];
            // 1) 优先"拖前多选"：pointerdown 瞬间采样到的批量（ProseMirror 拖拽时会把
            // 选区重置成单节点，多选信息只在按下瞬间还存在）
            if (_pendingDragBatch && Array.isArray(_pendingDragBatch)
                && _pendingDragBatch.length > 1
                && _pendingDragBatch.includes(exactPath)
                && (Date.now() - _pendingDragBatchAt) < 6000) {
                // 存在性校验：batch 里的路径必须仍在输入框 DOM（防止删掉贴纸后旧缓存残留，
                // 仍拖出历史贴纸的"后遗症"）。选择器取全部图片元素，避免只认 data 属性
                // 而漏掉"拖入的消息图"（它们可能只有 src=appimg:// 没有 data 属性）
                const stillPaths = new Set();
                composer.querySelectorAll('img, msg-img').forEach(el => {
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
            // 去重锁：QQ 编辑器渲染时可能对一次拖拽重复触发 dragstart——只对"同一路径"去重，
            // 连续拖拽不同图片不被误吞（否则"拖第 1 张后 800ms 内拖第 2 张"会无反应）
            const nowMs = Date.now();
            if (nowMs - _lastDragAttemptAtMs < 800 && exactPath === _lastDragAttemptPath) return;
            _lastDragAttemptAtMs = nowMs;
            _lastDragAttemptPath = exactPath;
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
    // 查看器实现已抽离到 local-sticker/lightbox.js（createStickerLightbox 工厂，
    // 右键菜单通过 onContextMenu 回调注入，见 showStickerLightboxContextMenu）。
    let stickerLightbox = createStickerLightbox({
        onContextMenu: (x, y, entry) => showStickerLightboxContextMenu(x, y, entry)
    });
    const openStickerLightbox = (entries, startIndex) => stickerLightbox.open(entries, startIndex);
    const closeStickerLightbox = () => stickerLightbox.close();
    const handleLightboxKeydown = event => stickerLightbox.handleKeydown(event);
    // 查看器右键菜单：复制 / 另存为 / 添加到贴纸（顺序固定，无批量选图）
    function showStickerLightboxContextMenu(x, y, entry) {
        try {
            document.getElementById('qlsb-lightbox-menu')?.remove();
            const themeBg = 'var(--bg_top_light, var(--background-05, #ffffff))';
            const themeFg = 'var(--text-primary, var(--text-01, #1f2329))';
            const themeBorder = 'var(--border-level-1-color, rgba(127,127,127,.18))';
            const menu = document.createElement('div');
            menu.id = 'qlsb-lightbox-menu';
            menu.style.cssText = `position:fixed;z-index:2147483647;min-width:152px;padding:4px 0;background:${themeBg};border:1px solid ${themeBorder};border-radius:6px;box-shadow:0 6px 20px rgba(0,0,0,.24);font:13px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;color:${themeFg};user-select:none;`;
            const mk = (text, onClick) => {
                const d = document.createElement('div');
                d.style.cssText = 'display:block;padding:7px 14px;cursor:pointer;white-space:nowrap;';
                d.textContent = text;
                d.addEventListener('mouseenter', () => { d.style.background = 'rgba(18,183,245,.12)'; });
                d.addEventListener('mouseleave', () => { d.style.background = ''; });
                d.addEventListener('click', e => {
                    e.preventDefault();
                    e.stopPropagation();
                    menu.remove();
                    try { onClick(); } catch (err) { dlog('error', '❌ 查看器菜单动作异常:', err?.message || err); }
                });
                return d;
            };
            const path = String(entry.path || '').trim();
            menu.append(
                mk('复制', () => {
                    if (!path) return;
                    copyLocalStickerFileWithResult(path).then(r => {
                        showMsgToast(r?.ok === true ? '已复制原图到剪贴板' : `复制失败：${r?.reason || '未知原因'}`, r?.ok !== true);
                    }).catch(() => showMsgToast('复制失败', true));
                }),
                mk('另存为', () => {
                    if (!path) return;
                    const bridge = getBridge();
                    if (typeof bridge?.saveLocalStickerFileAs !== 'function') { showMsgToast('另存为接口不可用', true); return; }
                    bridge.saveLocalStickerFileAs({ path }).then(r => {
                        if (r?.ok !== true) showMsgToast(`另存为失败：${r?.reason || '未知原因'}`, true);
                    }).catch(() => showMsgToast('另存为失败', true));
                }),
                mk('添加到贴纸', () => {
                    if (!path) return;
                    openAddToStickerDialog({ imagePath: path, imageUrl: '' }, entry.img || null);
                })
            );
            const vw = window.innerWidth || document.documentElement.clientWidth || 800;
            const vh = window.innerHeight || document.documentElement.clientHeight || 600;
            const rect = { width: 152, height: menu.offsetHeight || 112 };
            let posX = x || 0;
            let posY = y || 0;
            if (posX + rect.width > vw - 8) posX = Math.max(8, vw - rect.width - 8);
            if (posY + rect.height > vh - 8) posY = Math.max(8, vh - rect.height - 8);
            menu.style.left = `${posX}px`;
            menu.style.top = `${posY}px`;
            document.body.appendChild(menu);
            const close = ev => {
                if (!menu.contains(ev.target)) {
                    try { menu.remove(); } catch {}
                    document.removeEventListener('mousedown', close, true);
                }
            };
            setTimeout(() => document.addEventListener('mousedown', close, true), 0);
        } catch (err) {
            dlog('error', '❌ 查看器右键菜单异常:', err?.message || err);
        }
    }
    function handleComposerStickerViewerOpen(event) {
        try {
            // 双击输入框里的本地贴纸 → 我们的全屏查看器（左右切换 / 缩放 / 旋转）。
            // 不再受"图片查看器"开关限制：该开关只负责本地贴纸管理面板的查看方式，
            // 输入框贴纸双击始终走我们的查看器（解析不到本地路径时自动交还 QQ）。
            const composer = findMessageComposer();
            if (!composer) return;
            const targetEl = event.target instanceof Element ? event.target : null;
            if (!targetEl || !composer.contains(targetEl)) return;
            const hitEl = targetEl.closest?.(
                'msg-img, msg-img[data], img.editor-el__pic, img[data-sticker-path], img[data-local-path], img[data-url], img[src*="appimg"], img.editor-el__pic img'
            );
            if (!hitEl) return;
            const hitPath = resolveLocalStickerPathFromElement(hitEl);
            if (!hitPath || !isLocalStickerPath(hitPath)) return;
            // 视频贴纸（webm/mp4）交给 QQ 原生视频查看器，不接管
            if (/\.(webm|mp4|mov)$/i.test(hitPath)) return;
            // 收集输入框内所有可解析本地路径的图片（DOM 顺序）
            const allEls = Array.from(composer.querySelectorAll(
                'msg-img, msg-img[data], img.editor-el__pic, img[data-sticker-path], img[data-local-path], img[data-url], img[src*="appimg"]'
            ));
            const entries = [];
            const seenPaths = new Set();
            let hitIndex = -1;
            for (const el of allEls) {
                const p = resolveLocalStickerPathFromElement(el);
                if (!p || !isLocalStickerPath(p)) continue;
                if (seenPaths.has(p)) continue; // msg-img 与其内层 img 会命中两次 → 按路径去重
                seenPaths.add(p);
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
        // 粘贴 / 删除 兜底触发备注索引（QQ 编辑器部分场景不派发标准 input 事件）
        document.addEventListener('paste', handleComposerPaste, true);
        document.addEventListener('keyup', handleComposerKeyup, true);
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
        // 折叠消息里右键"添加到贴纸"防"点击无反应/立即消失"：document 捕获级兜底触发（见 handleAddToStickerMenuCapture）
        document.addEventListener('pointerdown', handleAddToStickerMenuCapture, true);
        document.addEventListener('mousedown', handleAddToStickerMenuCapture, true);
        document.addEventListener('click', handleAddToStickerMenuCapture, true);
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
        // ✅ 消息原图"展开即自动确认/下载"：折叠消息/聊天记录图片插入 DOM 的瞬间，
        // 自动批量统计"已存在/待下载"并入队补齐，避免"等右键/复制时才开始"拖垮操作。
        // 节流 600ms；已确认路径 5 分钟缓存防重复（见 runMessageOriginalsAutoCheck）。
        // 自动下载原图已禁用（原因见 ORIG_AUTO_DOWNLOAD_DISABLED 注释）→ 不再挂图片插入观察器
        if (ORIG_AUTO_DOWNLOAD_DISABLED) { dlog('log', '自动下载原图已禁用（原因见 ORIG_AUTO_DOWNLOAD_DISABLED 注释）'); } else try {
            let origScanTimer = 0;
            const pendingImgs = [];
            const origObserver = new MutationObserver((muts) => {
                try {
                    let anyImg = false;
                    for (const m of muts) {
                        if (m.type !== 'childList') continue;
                        const added = m.addedNodes;
                        for (let i = 0; i < (added?.length || 0); i++) {
                            const n = added[i];
                            if (!(n instanceof Element)) continue;
                            if (n.matches?.('img, msg-img')) { anyImg = true; pendingImgs.push(n); }
                            else if (n.querySelectorAll && n.querySelectorAll('img, msg-img').length) {
                                anyImg = true;
                                n.querySelectorAll('img, msg-img').forEach(el => pendingImgs.push(el));
                            }
                        }
                        if (anyImg) break;
                    }
                    if (!anyImg) return;
                    window.clearTimeout(origScanTimer);
                    origScanTimer = window.setTimeout(() => {
                        try {
                            const cfg = getConfig();
                            if (cfg.ensureOriginalOnCopy === false) return;
                            const seen = new Set();
                            const containers = new Set();
                            for (const im of pendingImgs) {
                                if (!im.isConnected) continue;
                                // 排除：我们的贴纸面板 / 全屏查看器 / 输入框里的贴纸图
                                if (root && root.contains(im)) continue;
                                if (stickerLightbox && stickerLightbox.isOpen() && stickerLightbox.contains(im)) continue;
                                const inComposer = (() => {
                                    try { return im.closest?.('.qq-msg-editor, .editor-root, .qlsb-composer, [class*="editor-el"]') != null; } catch { return false; }
                                })();
                                if (inComposer) continue;
                                const container = findMsgImageContainer(im);
                                if (container && !seen.has(container)) { seen.add(container); containers.add(container); }
                            }
                            pendingImgs.length = 0;
                            for (const c of containers) {
                                const entries = collectMsgImgEntries(c);
                                runMessageOriginalsAutoCheck(entries);
                            }
                        } catch { /* ignore */ }
                    }, 600);
                } catch { /* ignore */ }
            });
            try { origObserver.observe(document.body, { childList: true, subtree: true }); } catch { /* ignore */ }
        } catch { /* ignore */ }
        // 原图目录落盘监听：QQ 自行下载原图（如双击查看大图）后立刻写日志，便于对照捕获
        try {
            const dWatchBridge = getBridge();
            if (typeof dWatchBridge?.onImageDirCreated === 'function') {
                dWatchBridge.onImageDirCreated((payload) => {
                    try {
                        const files = (payload && payload.files) || [];
                        if (files.length) {
                            dlog('info', '🔎 检测到原图目录落盘:', String(payload.dir || ''), '→', files.slice(0, 6).join(','));
                        }
                    } catch { /* ignore */ }
                });
            }
        } catch { /* ignore */ }
        // 拖前多选采样：mousedown 捕获阶段（早于 QQ 的 ProseMirror 重置选区，也早于 pointerdown），
        // 在全选状态下按住图片时，QQ 会在 mousedown 处理里清空选区，必须在此前采样
        document.addEventListener('mousedown', handleStickerDragPrep, true);
        // ✅ 消息图片批量导出（右键触发）：聊天窗口/折叠消息记录里对图片右键，
        // 右键菜单注入「批量选图」项 → 进入批量选择 → 复制或拖拽导出原图。
        // （曾用右下角常驻悬浮按钮，会遮挡贴纸面板/在非聊天窗口乱弹，已改为统一右键触发。）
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
