// ================================================================
// 贴纸编辑器交互工具模块
// 作用：查找聊天框编辑器、原生发送按钮、表情面板；处理粘贴/拖拽
//       插入图片到编辑器；通过 CKEditor / ProseMirror schema 注入
//       贴纸节点；提供 DOM 兜底插入方案。全部为纯函数，无模块级状态。
// ================================================================
import { findNativeChatToolbar } from '../chat-toolbar-entry.js';
import { matchesControlLabelValue } from '../control-label-match.js';
import {
    PANEL_ID,
    NATIVE_EMOJI_LABEL,
    ENTRY_CLASS
} from './config.js';
import {
    isVideoStickerPath,
    getThumbnailUrl,
    localStickerFileUrl
} from './path-utils.js';
import {
    getCachedBlobUrl,
    requestBlobPreload,
    initPreviewSrc,
    generateAndSaveThumbnail
} from './image-cache.js';

// ================================================================
// 辅助 DOM 创建工具
// ================================================================

/**
 * 创建带类名和文本的 DOM 元素
 * @param {string} tag - HTML 标签名
 * @param {string} className - CSS 类名
 * @param {string} text - 文本内容
 */
export function createElement(tag, className = '', text = '') {
    const element = document.createElement(tag);
    if (className) {
        element.className = className;
    }
    if (text) {
        element.textContent = text;
    }
    return element;
}

// ================================================================
// 贴纸预览 <img>/<video> 创建
// 采用多级降级加载策略：Blob 缓存 → 磁盘缩略图 → HTTP 原图 → 标记失败
// ================================================================

/**
 * 创建贴纸预览媒体元素（img 或 video）
 * @param {string} filePath - 贴纸磁盘路径
 * @returns {HTMLImageElement|HTMLVideoElement}
 */
export function createStickerPreview(filePath) {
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

// ================================================================
// 编辑器查找工具
// ================================================================

/**
 * 获取工具栏控件的 aria-label / title 等文本标签值列表
 */
function getControlLabelValues(element) {
    return [
        element?.getAttribute?.('aria-label'),
        element?.getAttribute?.('data-title'),
        element?.getAttribute?.('title'),
        element?.getAttribute?.('data-text')
    ].filter(Boolean);
}

/**
 * 获取工具栏中某元素的直接子级（而非深层嵌套的孙级）
 */
function getDirectToolbarChild(toolbar, element) {
    let current = element;
    while (current && current.parentElement !== toolbar) {
        current = current.parentElement;
    }
    return current?.parentElement === toolbar ? current : null;
}

/**
 * 查找原生聊天工具栏中的"表情"入口按钮
 * @param {HTMLElement} toolbar - 原生聊天工具栏 DOM
 * @returns {HTMLElement|null}
 */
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

/**
 * 查找 ProseMirror 富文本编辑器实例（QQ 新版编辑器）
 * 从 .qq-msg-editor 元素的 Vue 实例中提取 editor 对象
 * @returns {object|null} ProseMirror editor 对象 { view, schemaInstance }
 */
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

/**
 * 查找聊天框输入区（编辑器 DOM 元素）
 * 通过多条件评分选出最可能的聊天输入框
 * @returns {HTMLElement|null}
 */
export function findMessageComposer() {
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

// ================================================================
// 粘贴 / 拖拽插入工具
// ================================================================

/**
 * 通过 Clipboard API 把 File 粘贴到聊天框
 * 先保存用户剪贴板，操作后恢复
 * @param {File} file - 要插入的文件对象
 * @param {string} diskPath - 磁盘路径（仅用于日志）
 * @returns {boolean} 是否成功
 */
export async function pasteFileToComposer(file, diskPath) {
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

/**
 * 通过 DragEvent 把文件拖入聊天框
 * 兼容未受信的 drop 事件（QQ 校验 event.isTrusted），
 * 若 drop 无效则自动 fallback 到 pasteFileToComposer
 * @param {File} file - 文件对象
 * @param {string} diskPath - 磁盘路径
 * @returns {{ok: boolean, reason?: string, dropWorked?: boolean}}
 */
export async function dropFileOnComposer(file, diskPath) {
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

// ================================================================
// 编辑器内联插入工具（CKEditor / ProseMirror schema 写入）
// ================================================================

/**
 * 通过 CKEditor 或 ProseMirror 的模型 API 插入贴纸节点
 * 最可靠的插入方式，直接操作编辑器内部文档模型
 * @param {string} filePath - 贴纸磁盘路径
 * @param {number} picSubType - 图片子类型（QQ 协议）
 * @param {string} stickerUrl - 贴纸 data URL 或协议 URL
 * @param {string} fileUrl - 文件 URL（给 QQ 可解析的本地 file:/// 引用）
 * @returns {boolean} 是否成功插入
 */
export function tryInsertViaEditorSchemas(filePath, picSubType, stickerUrl, fileUrl) {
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

/**
 * DOM 兜底：直接往聊天框插入 <img> 元素
 * 当 schema 注入和 Drop/Paste 都失败时使用
 * @param {string} fileUrl - 图片 URL
 * @param {string} stickerUrl - 备选 URL
 * @param {string} filePath - 磁盘路径
 * @returns {boolean} 是否成功
 */
export function tryInsertDomImageFallback(fileUrl, stickerUrl, filePath) {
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

// ================================================================
// 其他辅助工具
// ================================================================

/**
 * 根据文件名猜测图片 MIME 类型
 */
export function guessImageMime(fileName) {
    const name = String(fileName || '').toLowerCase();
    if (name.endsWith('.webp')) return 'image/webp';
    if (name.endsWith('.png')) return 'image/png';
    if (name.endsWith('.gif')) return 'image/gif';
    if (name.endsWith('.jpg') || name.endsWith('.jpeg')) return 'image/jpeg';
    if (name.endsWith('.bmp')) return 'image/bmp';
    if (name.endsWith('.svg')) return 'image/svg+xml';
    return 'image/png';
}

/**
 * 统计聊天框中的媒体元素数量（去重）
 */
export function countComposerMedia(composer) {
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

/**
 * 判断控件是否可见且可用
 */
function isVisibleControl(element) {
    return element instanceof HTMLElement &&
        element.getClientRects().length > 0 &&
        !element.disabled &&
        element.getAttribute('aria-disabled') !== 'true';
}

/**
 * 查找原生聊天框的"发送"按钮
 * @returns {HTMLElement|null}
 */
export function findNativeSendButton() {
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

/**
 * 从目标元素向上查找原生表情面板（浮层）
 * @param {HTMLElement} target - 点击的 DOM 元素
 * @returns {HTMLElement|null}
 */
export function findNativeEmojiPanel(target) {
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

/**
 * 判断浮层面板是否为 QQ 原生默认表情面板
 * 检查是否包含"默认表情"标签且处于选中状态
 */
export function isNativeDefaultEmojiPanel(panel) {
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

/**
 * 为贴纸包生成唯一标识串
 */
export function packIdentity(pack) {
    return `${pack?.recent === true ? 'recent' : 'pack'}:${pack?.dirPath || ''}:${pack?.label || ''}`;
}

/**
 * 消费事件：阻止默认行为 + 阻止冒泡 + 阻止同一事件的其他监听器
 */
export function consumeEvent(event) {
    event.preventDefault();
    event.stopPropagation();
    event.stopImmediatePropagation?.();
}