import { localStickerFileUrl } from './local-sticker-panel.js';

const EDITOR_ID = 'qqnt-toolbox-local-sticker-manager';
const STYLE_ID = 'qqnt-toolbox-local-sticker-manager-style';

function normalizeText(value) {
    return String(value ?? '').trim();
}

function createElement(tag, className = '', content = '') {
    const element = document.createElement(tag);
    if (className) {
        element.className = className;
    }
    if (content !== '') {
        element.textContent = content;
    }
    return element;
}

export function normalizeLocalStickerManagerPacks(store) {
    const packs = new Map();
    for (const value of Array.isArray(store?.stickerPacks) ? store.stickerPacks : []) {
        const dirPath = normalizeText(value?.dirPath);
        if (!dirPath || value?.recent === true || packs.has(dirPath)) {
            continue;
        }
        const stickers = (Array.isArray(value?.stickers) ? value.stickers : [])
            .map(sticker => ({
                label: normalizeText(sticker?.label) || '本地贴纸',
                path: normalizeText(sticker?.path)
            }))
            .filter(sticker => sticker.path);
        packs.set(dirPath, {
            dirPath,
            label: normalizeText(value?.label) || '未命名贴纸集',
            icon: normalizeText(value?.icon),
            count: stickers.length,
            stickers,
            index: Number.isFinite(Number(value?.index)) ? Math.trunc(Number(value.index)) : 0
        });
    }
    return Array.from(packs.values()).sort((left, right) =>
        left.index - right.index || left.label.localeCompare(right.label, 'zh-CN', {
            numeric: true,
            sensitivity: 'base'
        })
    );
}

export function getLocalStickerPackInsertionIndex(rowMidpoints, pointerY) {
    const y = Number(pointerY);
    if (!Number.isFinite(y)) {
        return 0;
    }
    const points = Array.isArray(rowMidpoints) ? rowMidpoints : [];
    const index = points.findIndex(point => y < Number(point));
    return index < 0 ? points.length : index;
}

function parseCssColor(value) {
    const match = String(value || '').match(/^rgba?\(\s*(\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)\D+(\d+(?:\.\d+)?)(?:\D+(\d*(?:\.\d+)?))?\s*\)$/i);
    return match ? {
        red: Number(match[1]),
        green: Number(match[2]),
        blue: Number(match[3]),
        alpha: match[4] === undefined || match[4] === '' ? 1 : Number(match[4])
    } : null;
}

function resolveOpaqueSurface(themeRoot, textColor) {
    for (let element = themeRoot; element instanceof Element; element = element.parentElement) {
        const parsed = parseCssColor(getComputedStyle(element).backgroundColor);
        if (parsed?.alpha >= 0.98) {
            return `rgb(${parsed.red}, ${parsed.green}, ${parsed.blue})`;
        }
    }
    const text = parseCssColor(textColor);
    return text && text.red + text.green + text.blue > 420 ? '#1f1f1f' : '#ffffff';
}

function getBridge() {
    try {
        return window.qqnt_toolbox || globalThis.qqnt_toolbox || null;
    } catch {
        return null;
    }
}

function rawToBlob(raw) {
    try {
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
        return blob && blob.size > 0 ? blob : null;
    } catch {
        return null;
    }
}

function createStickerMedia(filePath, className) {
    const video = /\.webm$/i.test(String(filePath || ''));
    const media = createElement(video ? 'video' : 'img', className);
    media.dataset.stickerPath = filePath;
    media.dataset.retryCount = '0';
    const originalSrc = localStickerFileUrl(filePath);
    // 不直接挂 local:/// 协议（中文路径/沙箱环境下不可靠，会导致透明空白）：
    // 异步走 IPC 缩略图 → 原图 链路，命中后换成 blob URL（与贴纸面板一致的可靠方案）
    media.dataset.srcType = 'loading';
    const token = (media._previewToken || 0) + 1;
    media._previewToken = token;
    const isCurrent = () => media._previewToken === token && document.contains(media);
    const applyBlob = blob => {
        if (!isCurrent()) return;
        const url = URL.createObjectURL(blob);
        media.src = url;
        media.dataset.srcType = 'blob';
    };
    const applyOriginal = () => {
        if (!isCurrent()) return;
        media.dataset.srcType = 'original';
        media.src = originalSrc;
    };
    (async () => {
        const bridge = getBridge();
        if (typeof bridge?.readLocalStickerThumbnail === 'function') {
            try {
                const raw = await bridge.readLocalStickerThumbnail(filePath);
                const blob = raw?.ok ? rawToBlob(raw) : null;
                if (blob) { applyBlob(blob); return; }
            } catch { /* ignore */ }
        }
        if (typeof bridge?.readLocalStickerBlob === 'function') {
            try {
                const raw = await bridge.readLocalStickerBlob(filePath);
                const blob = raw?.ok ? rawToBlob(raw) : null;
                if (blob) { applyBlob(blob); return; }
            } catch { /* ignore */ }
        }
        applyOriginal();
    })();
    if (video) {
        media.muted = true;
        media.defaultMuted = true;
        media.loop = true;
        media.autoplay = true;
        media.playsInline = true;
        media.preload = 'metadata';
    } else {
        media.alt = '';
        media.decoding = 'async';
        media.loading = 'lazy';
        media.referrerPolicy = 'no-referrer';
        media.addEventListener('error', () => {
            const count = Number(media.dataset.retryCount || '0');
            if (count < 3) {
                media.dataset.retryCount = String(count + 1);
                setTimeout(() => {
                    const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
                    const separator = originalSrc.includes('?') ? '&' : '?';
                    if (count === 2) {
                        try {
                            media.src = encodeURI(originalSrc) + separator + '_retry=' + stamp + '&_enc=uri';
                        } catch {
                            media.src = `${originalSrc}${separator}_retry=${stamp}`;
                        }
                    } else {
                        media.src = `${originalSrc}${separator}_retry=${stamp}`;
                    }
                }, 60 * count + 40);
            } else {
                console.warn('[QQNT-Toolbox] 管理器贴纸缩略图加载失败（显示问号）:', {
                    filePath,
                    originalSrc,
                    mediaCurrentSrc: media.currentSrc || media.src,
                    readyState: media.readyState,
                    networkState: media.networkState
                });
            }
        });
    }
    return media;
}

function createTrashIcon() {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    for (const data of ['M3 6h18', 'M8 6V4h8v2', 'M19 6l-1 14H6L5 6', 'M10 10v6', 'M14 10v6']) {
        const path = document.createElementNS(namespace, 'path');
        path.setAttribute('d', data);
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.8');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        svg.append(path);
    }
    return svg;
}

function createRenameIcon() {
    const namespace = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(namespace, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    svg.setAttribute('fill', 'none');
    svg.setAttribute('aria-hidden', 'true');
    for (const data of [
        'M16.9 4.1l3 3L8.4 18.6 4.5 19.5l.9-3.9L16.9 4.1Z',
        'M14.5 6.5l3 3'
    ]) {
        const path = document.createElementNS(namespace, 'path');
        path.setAttribute('d', data);
        path.setAttribute('stroke', 'currentColor');
        path.setAttribute('stroke-width', '1.7');
        path.setAttribute('stroke-linecap', 'round');
        path.setAttribute('stroke-linejoin', 'round');
        svg.append(path);
    }
    return svg;
}

function ensureStyle() {
    const existing = document.getElementById(STYLE_ID);
    if (existing) {
        return existing.dataset.ready === 'true'
            ? Promise.resolve()
            : new Promise(resolve => {
                existing.addEventListener('load', resolve, { once: true });
                existing.addEventListener('error', resolve, { once: true });
            });
    }
    const link = document.createElement('link');
    link.id = STYLE_ID;
    link.rel = 'stylesheet';
    link.href = new URL('./local-sticker-manager.css', import.meta.url).href;
    return new Promise(resolve => {
        const complete = () => {
            link.dataset.ready = 'true';
            resolve();
        };
        link.addEventListener('load', complete, { once: true });
        link.addEventListener('error', complete, { once: true });
        document.head.append(link);
    });
}

export function createLocalStickerManager(options = {}) {
    let previousFocus = null;
    let cleanup = null;
    let openRevision = 0;

    function close() {
        openRevision += 1;
        cleanup?.();
        cleanup = null;
        document.getElementById(EDITOR_ID)?.remove();
        if (previousFocus?.isConnected) {
            previousFocus.focus({ preventScroll: true });
        }
        previousFocus = null;
    }

    async function open(initialTab = 'packs', themeSource = null) {
        close();
        const revision = openRevision;
        await ensureStyle();
        if (revision !== openRevision) {
            return;
        }
        previousFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
        let activeTab = ['packs', 'panel', 'telegram'].includes(initialTab) ? initialTab : 'packs';
        let managerPacks = [];
        let expandedPackPath = '';
        let pointerDrag = null;
        let autoScrollFrame = 0;
        let stickerDrag = null;
        let stickerAutoScrollFrame = 0;
        let disposed = false;

        const layer = createElement('div');
        layer.id = EDITOR_ID;
        layer.tabIndex = -1;
        layer.setAttribute('role', 'dialog');
        layer.setAttribute('aria-modal', 'true');
        layer.setAttribute('aria-label', '本地贴纸管理');
        const themeRoot = themeSource?.closest?.('#qqnt-toolbox-settings, #qqnt-toolbox-panel');
        if (themeRoot instanceof Element) {
            const textColor = getComputedStyle(themeRoot).color;
            if (textColor) {
                layer.style.setProperty('--qlsm-text', textColor);
            }
            layer.style.setProperty('--qlsm-surface', resolveOpaqueSurface(themeRoot, textColor));
            layer.style.colorScheme = parseCssColor(textColor)?.red > 160 ? 'dark' : 'light';
        }

        const page = createElement('section', 'qlsm-page');
        const header = createElement('header', 'qlsm-header');
        const title = createElement('h2', 'qlsm-title', '本地贴纸管理');
        const closeButton = createElement('button', 'qlsm-close', '×');
        closeButton.type = 'button';
        closeButton.setAttribute('aria-label', '关闭');
        header.append(title, closeButton);

        const tabs = createElement('div', 'qlsm-tabs');
        tabs.setAttribute('role', 'tablist');
        for (const [tabId, label] of [
            ['packs', '贴纸集'],
            ['panel', '面板'],
            ['telegram', 'Telegram']
        ]) {
            const tab = createElement('button', 'qlsm-tab', label);
            tab.type = 'button';
            tab.dataset.tab = tabId;
            tab.setAttribute('role', 'tab');
            tabs.append(tab);
        }

        const content = createElement('div', 'qlsm-content');
        const createConfigRow = (label, description, controlElement) => {
            const row = createElement('div', 'qlsm-config-row');
            const main = createElement('div', 'qlsm-config-main');
            const meta = createElement('div', 'qlsm-config-meta', description);
            main.append(
                createElement('div', 'qlsm-config-name', label),
                meta
            );
            const control = createElement('div', 'qlsm-config-control');
            control.append(controlElement);
            row.append(main, control);
            return { row, control, meta };
        };
        const createNumberControl = (label, minimum, maximum, suffix) => {
            const wrap = createElement('div', 'qlsm-number-control');
            const input = createElement('input', 'qlsm-input qlsm-number-input');
            input.type = 'number';
            input.min = String(minimum);
            input.max = String(maximum);
            input.step = '1';
            input.setAttribute('aria-label', label);
            wrap.append(input, createElement('span', 'qlsm-number-suffix', suffix));
            return { wrap, input };
        };

        const packPane = createElement('section', 'qlsm-pane qlsm-pack-pane');
        packPane.dataset.pane = 'packs';
        packPane.setAttribute('role', 'tabpanel');
        const directoryRow = createElement('div', 'qlsm-directory-row');
        const directoryMain = createElement('div', 'qlsm-directory-main');
        const directoryPath = createElement('div', 'qlsm-directory-path');
        directoryPath.textContent = '尚未配置目录';
        // 标题行：贴纸目录 + 目录模式徽章（独立/共享，保留状态颜色）+ 当前 QQ 号
        const directoryTitle = createElement('div', 'qlsm-pane-title', '贴纸目录');
        const accountBadge = createElement('span', 'qlsm-account-badge');
        accountBadge.dataset.state = 'unknown';
        accountBadge.textContent = '未识别';
        const accountUin = createElement('span', 'qlsm-account-uin');
        accountUin.textContent = '';
        directoryTitle.append(accountBadge, accountUin);
        directoryMain.append(
            directoryTitle,
            directoryPath
        );
        const directoryActions = createElement('div', 'qlsm-directory-actions');
        const openDirectory = createElement('button', 'qlsm-secondary', '打开');
        openDirectory.type = 'button';
        const changeDirectory = createElement('button', 'qlsm-secondary', '更改');
        changeDirectory.type = 'button';
        const refreshPacks = createElement('button', 'qlsm-secondary', '刷新');
        refreshPacks.type = 'button';
        const unbindDirectory = createElement('button', 'qlsm-secondary', '切换共享');
        unbindDirectory.type = 'button';
        unbindDirectory.title = '取消当前账号的专属目录绑定，改用全局共享目录';
        unbindDirectory.style.display = 'none';
        directoryActions.append(
            openDirectory,
            changeDirectory,
            refreshPacks,
            unbindDirectory
        );
        directoryRow.append(directoryMain, directoryActions);
        const packList = createElement('div', 'qlsm-pack-list qqnt-toolbox-scrollable');
        packList.setAttribute('role', 'list');
        const packFooter = createElement('footer', 'qlsm-pane-footer');
        const packStatus = createElement('div', 'qlsm-status');
        const saveOrder = createElement('button', 'qlsm-primary', '保存排序');
        saveOrder.type = 'button';
        saveOrder.disabled = true;
        packFooter.append(packStatus, saveOrder);
        packPane.append(directoryRow, packList, packFooter);

        const panelPane = createElement('section', 'qlsm-pane qlsm-panel-pane');
        panelPane.dataset.pane = 'panel';
        panelPane.setAttribute('role', 'tabpanel');
        const panelForm = createElement(
            'form',
            'qlsm-form qlsm-panel-form qqnt-toolbox-scrollable'
        );
        const layoutSection = createElement('section', 'qlsm-form-section');
        layoutSection.append(createElement('div', 'qlsm-form-title', '面板布局'));
        const perRow = createNumberControl('每行贴纸', 3, 10, '个');
        const panelWidth = createNumberControl('面板宽度', 280, 520, 'px');
        const panelHeight = createNumberControl('面板高度', 260, 640, 'px');
        const layoutGrid = createElement('div', 'qlsm-layout-grid');
        for (const [label, range, control] of [
            ['每行贴纸', '3–10', perRow],
            ['面板宽度', '280–520', panelWidth],
            ['面板高度', '260–640', panelHeight]
        ]) {
            const field = createElement('div', 'qlsm-layout-field');
            const heading = createElement('div', 'qlsm-layout-heading');
            heading.append(
                createElement('span', 'qlsm-layout-label', label),
                createElement('span', 'qlsm-layout-range', range)
            );
            field.append(heading, control.wrap);
            layoutGrid.append(field);
        }
        layoutSection.append(layoutGrid);
        const behaviorSection = createElement('section', 'qlsm-form-section');
        behaviorSection.append(createElement('div', 'qlsm-form-title', '使用方式'));
        const sendMode = createElement('div', 'qlsm-segmented');
        sendMode.setAttribute('role', 'radiogroup');
        sendMode.setAttribute('aria-label', '发送形式');
        for (const [value, label] of [['sticker', '贴纸'], ['image', '图片']]) {
            const button = createElement('button', 'qlsm-segment', label);
            button.type = 'button';
            button.dataset.sendMode = value;
            button.setAttribute('role', 'radio');
            sendMode.append(button);
        }
        const recentToggle = createElement('button', 'qlsm-toggle');
        recentToggle.type = 'button';
        recentToggle.setAttribute('role', 'switch');
        recentToggle.setAttribute('aria-label', '显示最近使用');
        const directSendMode = createElement('div', 'qlsm-segmented');
        directSendMode.setAttribute('role', 'radiogroup');
        directSendMode.setAttribute('aria-label', '直接发送方式');
        for (const [value, label] of [['alt', 'Alt + 单击'], ['click', '单击']]) {
            const button = createElement('button', 'qlsm-segment', label);
            button.type = 'button';
            button.dataset.directSendMode = value;
            button.setAttribute('role', 'radio');
            directSendMode.append(button);
        }
        const recentRows = createNumberControl('最近使用行数', 1, 6, '行');
        const recentControls = createElement('div', 'qlsm-recent-controls');
        recentControls.append(recentRows.wrap, recentToggle);
        // 开关：即使图标已正常加载，右键菜单也显示"重新加载缩略图"（默认关闭，方便排查问题）
        const alwaysReloadToggle = createElement('button', 'qlsm-toggle');
        alwaysReloadToggle.type = 'button';
        alwaysReloadToggle.setAttribute('role', 'switch');
        alwaysReloadToggle.setAttribute('aria-label', '正常图标也可重新加载缩略图');
        const alwaysReloadControls = createElement('div', 'qlsm-recent-controls');
        alwaysReloadControls.append(alwaysReloadToggle);
        // 开关：打字输入时是否弹出"索引贴纸表情"候选列表（默认开启）
        const suggestionToggle = createElement('button', 'qlsm-toggle');
        suggestionToggle.type = 'button';
        suggestionToggle.setAttribute('role', 'switch');
        suggestionToggle.setAttribute('aria-label', '索引贴纸表情');
        // 开关：双击输入框图片时是否用"可左右切换"的全屏查看器（默认关闭，关闭时保留 QQ 自带播放器）
        const viewerToggle = createElement('button', 'qlsm-toggle');
        viewerToggle.type = 'button';
        viewerToggle.setAttribute('role', 'switch');
        viewerToggle.setAttribute('aria-label', '输入框图片查看器');
        // 开关：折叠消息记录 / 聊天记录图片右键"批量导出图片"（默认开启）
        const msgBatchToggle = createElement('button', 'qlsm-toggle');
        msgBatchToggle.type = 'button';
        msgBatchToggle.setAttribute('role', 'switch');
        msgBatchToggle.setAttribute('aria-label', '折叠消息图片批量选中');
        // 开关：复制/拖拽导出前自动下载原图（聊天记录/折叠消息未打开过的图片可能只有缩略图；默认开启）
        const ensureOriginalToggle = createElement('button', 'qlsm-toggle');
        ensureOriginalToggle.type = 'button';
        ensureOriginalToggle.setAttribute('role', 'switch');
        ensureOriginalToggle.setAttribute('aria-label', '自动下载原图');
        const panelStatus = createElement('div', 'qlsm-status qlsm-panel-status');
        behaviorSection.append(
            createConfigRow('发送形式', '贴纸消息或普通图片', sendMode).row,
            createConfigRow('直接发送方式', '本地贴纸与 QQ 非默认表情', directSendMode).row,
            createConfigRow('最近使用', '在贴纸包栏显示最近使用', recentControls).row,
            createConfigRow('始终显示重新加载', '即使图标已正常加载，右键菜单也显示"重新加载缩略图"（用于排查）', alwaysReloadControls).row,
            createConfigRow('索引贴纸表情', '输入表情包名称或备注时，弹出贴纸候选列表便于快速插入', suggestionToggle).row,
            createConfigRow('图片查看器', '双击输入框内图片时用全屏查看器（可左右切换/缩放旋转；关闭时用 QQ 自带播放器）', viewerToggle).row,
            createConfigRow('折叠消息图片批量选中', '聊天记录/折叠消息图片右键"批量导出图片"，可批量选中后复制或拖拽导出原图', msgBatchToggle).row,
            createConfigRow('自动下载原图（已停用）', 'QQ 不提供原图下载地址，自动补齐不可用。请手动双击查看（QQ 会自行缓存原图），再右键批量复制/导出', ensureOriginalToggle).row,
            panelStatus
        );
        panelForm.append(layoutSection, behaviorSection);
        panelPane.append(panelForm);

        const telegramPane = createElement('section', 'qlsm-pane qlsm-telegram-pane');
        telegramPane.dataset.pane = 'telegram';
        telegramPane.setAttribute('role', 'tabpanel');
        const form = createElement('form', 'qlsm-form qqnt-toolbox-scrollable');
        const downloadSection = createElement('section', 'qlsm-form-section');
        downloadSection.append(
            createElement('div', 'qlsm-form-title', '下载贴纸包'),
            createElement('div', 'qlsm-form-meta', '支持 t.me/addstickers 链接；下载后直接加入当前贴纸目录')
        );
        const urlRow = createElement('div', 'qlsm-download-row');
        const urlInput = createElement('input', 'qlsm-input');
        urlInput.type = 'url';
        urlInput.placeholder = 'https://t.me/addstickers/...';
        urlInput.autocomplete = 'off';
        urlInput.spellcheck = false;
        urlInput.setAttribute('aria-label', 'Telegram 贴纸包链接');
        const downloadButton = createElement('button', 'qlsm-primary', '下载');
        downloadButton.type = 'submit';
        urlRow.append(urlInput, downloadButton);
        const downloadStatus = createElement('div', 'qlsm-status qlsm-download-status');
        downloadSection.append(urlRow, downloadStatus);

        const configSection = createElement('section', 'qlsm-form-section qlsm-config-section');
        const tokenInput = createElement('input', 'qlsm-input qlsm-config-input');
        tokenInput.type = 'password';
        tokenInput.autocomplete = 'off';
        tokenInput.maxLength = 256;
        tokenInput.setAttribute('aria-label', 'Telegram Bot Token');
        const tokenRow = createConfigRow('Bot Token', '在 Telegram 中通过 @BotFather 获取，仅保存在本地', tokenInput);

        const ffmpegInput = createElement('input', 'qlsm-input qlsm-path-input');
        ffmpegInput.type = 'text';
        ffmpegInput.placeholder = '自动检测 PATH';
        ffmpegInput.autocomplete = 'off';
        ffmpegInput.spellcheck = false;
        ffmpegInput.setAttribute('aria-label', 'FFmpeg 路径');
        const ffmpegRow = createConfigRow('FFmpeg 路径', '留空时自动从 PATH 查找；用于透明视频贴纸转换和 WebM 预览图', ffmpegInput);
        const chooseFfmpeg = createElement('button', 'qlsm-secondary', '选择');
        chooseFfmpeg.type = 'button';
        chooseFfmpeg.dataset.chooseTool = 'ffmpeg';
        const downloadFfmpeg = createElement('button', 'qlsm-secondary', '下载');
        downloadFfmpeg.type = 'button';
        downloadFfmpeg.dataset.downloadTool = 'ffmpeg';
        ffmpegRow.control.append(chooseFfmpeg, downloadFfmpeg);

        const tgsInput = createElement('input', 'qlsm-input qlsm-path-input');
        tgsInput.type = 'text';
        tgsInput.placeholder = '自动检测 PATH';
        tgsInput.autocomplete = 'off';
        tgsInput.spellcheck = false;
        tgsInput.setAttribute('aria-label', 'tgsToGif 路径');
        const tgsRow = createConfigRow('tgsToGif 路径', '留空时自动从 PATH 查找；仅用于 TGS 动画贴纸', tgsInput);
        const chooseTgs = createElement('button', 'qlsm-secondary', '选择');
        chooseTgs.type = 'button';
        chooseTgs.dataset.chooseTool = 'tgsToGif';
        const downloadTgs = createElement('button', 'qlsm-secondary', '下载');
        downloadTgs.type = 'button';
        downloadTgs.dataset.downloadTool = 'tgsToGif';
        tgsRow.control.append(chooseTgs, downloadTgs);

        const toolSection = createElement('section', 'qlsm-tool-section');
        const toolTitle = createElement('h3', 'qlsm-tool-title', '转换工具');
        const toolBody = createElement('div', 'qlsm-tool-body');
        toolBody.append(ffmpegRow.row, tgsRow.row);
        toolSection.append(toolTitle, toolBody);
        configSection.append(tokenRow.row, toolSection);
        form.append(downloadSection, configSection);
        telegramPane.append(form);

        content.append(packPane, panelPane, telegramPane);
        page.append(header, tabs, content);
        layer.append(page);
        document.body.append(layer);

        const setStatus = (element, message = '', state = '') => {
            element.textContent = normalizeText(message);
            if (state) {
                element.dataset.state = state;
            } else {
                delete element.dataset.state;
            }
        };

        const syncTabs = () => {
            tabs.querySelectorAll('.qlsm-tab[data-tab]').forEach(tab => {
                const selected = tab.dataset.tab === activeTab;
                tab.dataset.active = String(selected);
                tab.setAttribute('aria-selected', String(selected));
                tab.tabIndex = selected ? 0 : -1;
            });
            content.querySelectorAll('.qlsm-pane[data-pane]').forEach(pane => {
                pane.hidden = pane.dataset.pane !== activeTab;
            });
        };

        const readConfig = () => {
            const config = options.getConfig?.() || {};
            const stickerPath = normalizeText(config.path);
            directoryPath.textContent = stickerPath || '尚未配置目录';
            directoryPath.title = stickerPath;
            perRow.input.value = String(config.stickersPerRow ?? 6);
            panelWidth.input.value = String(config.panelWidth ?? 350);
            panelHeight.input.value = String(config.panelHeight ?? 420);
            sendMode.querySelectorAll('.qlsm-segment[data-send-mode]').forEach(button => {
                const selected = button.dataset.sendMode === (config.sendAsImage ? 'image' : 'sticker');
                button.dataset.active = String(selected);
                button.setAttribute('aria-checked', String(selected));
            });
            const selectedDirectSendMode = config.directSendMode === 'click' ? 'click' : 'alt';
            directSendMode.querySelectorAll('.qlsm-segment[data-direct-send-mode]').forEach(button => {
                const selected = button.dataset.directSendMode === selectedDirectSendMode;
                button.dataset.active = String(selected);
                button.setAttribute('aria-checked', String(selected));
            });
            const recentEnabled = config.recentEnabled !== false;
            recentToggle.dataset.checked = String(recentEnabled);
            recentToggle.setAttribute('aria-checked', String(recentEnabled));
            recentRows.input.value = String(config.recentRows ?? 2);
            recentRows.input.disabled = !recentEnabled;
            recentRows.wrap.dataset.disabled = String(!recentEnabled);
            const alwaysReload = config.alwaysShowReloadOption === true;
            alwaysReloadToggle.dataset.checked = String(alwaysReload);
            alwaysReloadToggle.setAttribute('aria-checked', String(alwaysReload));
            const suggestionEnabled = config.suggestionEnabled !== false;
            suggestionToggle.dataset.checked = String(suggestionEnabled);
            suggestionToggle.setAttribute('aria-checked', String(suggestionEnabled));
            const viewerEnabled = config.viewerEnabled === true;
            viewerToggle.dataset.checked = String(viewerEnabled);
            viewerToggle.setAttribute('aria-checked', String(viewerEnabled));
            const msgBatchEnabled = config.msgBatchSelectEnabled !== false;
            msgBatchToggle.dataset.checked = String(msgBatchEnabled);
            msgBatchToggle.setAttribute('aria-checked', String(msgBatchEnabled));
            const ensureOriginalEnabled = config.ensureOriginalOnCopy !== false;
            ensureOriginalToggle.dataset.checked = String(ensureOriginalEnabled);
            ensureOriginalToggle.setAttribute('aria-checked', String(ensureOriginalEnabled));
            // 自动下载原图已停用：开关置灰并禁用（原因见 local-sticker-panel.js ORIG_AUTO_DOWNLOAD_DISABLED 注释）
            ensureOriginalToggle.disabled = true;
            ensureOriginalToggle.setAttribute('aria-disabled', 'true');
            ensureOriginalToggle.style.opacity = '.45';
            ensureOriginalToggle.style.cursor = 'not-allowed';
            tokenInput.value = normalizeText(config.telegramBotToken);
            ffmpegInput.value = normalizeText(config.ffmpegPath);
            tgsInput.value = normalizeText(config.tgsToGifPath);
        };

        let accountInfo = null;
        let accountInfoRevision = 0;
        const getAccountUin = () => String(options.getAccountUin?.() || '').trim();
        const refreshAccountInfo = async (force = false) => {
            const revision = ++accountInfoRevision;
            if (force || !accountInfo) {
                const result = await options.getAccountInfo?.(getAccountUin()).catch(() => null);
                if (disposed || revision !== accountInfoRevision) {
                    return;
                }
                accountInfo = result?.ok ? result : null;
            }
            if (accountInfo?.effectivePath) {
                directoryPath.textContent = accountInfo.effectivePath;
                directoryPath.title = accountInfo.effectivePath;
            }
            const uin = accountInfo?.uin || '';
            accountUin.textContent = uin ? `${uin}` : '';
            if (!uin) {
                accountBadge.dataset.state = 'unknown';
                accountBadge.textContent = '未识别';
                unbindDirectory.style.display = 'none';
                return;
            }
            // 目录模式徽章（取两字：独立/共享/默认），颜色由 data-state 控制保持不变
            if (accountInfo.isIndependent) {
                accountBadge.dataset.state = 'isolated';
                accountBadge.textContent = '独立';
                // 文件制独立（stickers/<uin>/local-sticker-dir.txt）或旧版 accountPaths 绑定均可切换回共享
                unbindDirectory.style.display = 'inline-flex';
            } else if (accountInfo.isShared || accountInfo.usesSharedGlobal) {
                accountBadge.dataset.state = 'shared';
                accountBadge.textContent = '共享';
                unbindDirectory.style.display = 'none';
            } else {
                accountBadge.dataset.state = 'default';
                accountBadge.textContent = '默认';
                unbindDirectory.style.display = 'none';
            }
            changeDirectory.title = `更改账号 ${uin} 的贴纸目录（保存为该账号的独立目录）`;
        };

        let environmentRevision = 0;
        const describeTool = (row, tool, configured, fallback) => {
            row.meta.title = normalizeText(tool?.path);
            if (configured) {
                row.meta.textContent = tool?.available === false
                    ? '所选路径不可用'
                    : '使用所选的可执行文件';
                return;
            }
            if (tool?.available) {
                const fileName = normalizeText(tool.path).split(/[\\/]/).pop() || tool.label || '可执行文件';
                row.meta.textContent = `已从 PATH 检测到 ${fileName}`;
                return;
            }
            row.meta.textContent = fallback;
        };

        const inspectEnvironment = async () => {
            const revision = ++environmentRevision;
            const result = await options.inspectEnvironment?.();
            if (disposed || revision !== environmentRevision || result?.ok !== true) {
                return;
            }
            describeTool(
                ffmpegRow,
                result.tools?.ffmpeg,
                Boolean(ffmpegInput.value.trim()),
                '未在 PATH 中检测到；透明视频贴纸将保留为 WebM'
            );
            describeTool(
                tgsRow,
                result.tools?.tgsToGif,
                Boolean(tgsInput.value.trim()),
                '未在 PATH 中检测到；仅影响 TGS 动画贴纸'
            );
        };

        const renderPackStickerGrid = (grid, pack) => {
            grid.replaceChildren();
            const stickers = Array.isArray(pack?.stickers) ? pack.stickers : [];
            const fragment = document.createDocumentFragment();
            for (const sticker of stickers) {
                const item = createElement('div', 'qlsm-sticker-item');
                item.dataset.stickerPath = sticker.path;
                item.setAttribute('role', 'listitem');
                item.title = sticker.label;
                const media = createStickerMedia(sticker.path, 'qlsm-sticker-media');
                media.addEventListener('error', () => item.dataset.error = 'true', { once: true });
                const renameButton = createElement('button', 'qlsm-sticker-rename');
                renameButton.type = 'button';
                renameButton.dataset.renameSticker = 'true';
                renameButton.setAttribute('aria-label', `修改备注 ${sticker.label}`);
                renameButton.title = '修改备注';
                renameButton.append(createRenameIcon());
                const deleteButton = createElement('button', 'qlsm-sticker-delete');
                deleteButton.type = 'button';
                deleteButton.dataset.deleteSticker = 'true';
                deleteButton.setAttribute('aria-label', `删除贴纸 ${sticker.label}`);
                deleteButton.title = '删除贴纸';
                deleteButton.append(createTrashIcon());
                item.append(media, renameButton, deleteButton);
                fragment.append(item);
            }
            grid.append(fragment);
            grid.dataset.reorderable = String(Boolean(pack?.dirPath));
        };

        const setPackExpanded = (group, pack, expanded) => {
            group.dataset.expanded = String(expanded);
            const button = group.querySelector('.qlsm-pack-expand');
            button?.setAttribute('aria-expanded', String(expanded));
            button?.setAttribute('aria-label', `${expanded ? '收起' : '展开'} ${pack.label}`);
            group.querySelector('.qlsm-pack-stickers')?.remove();
            if (expanded) {
                const grid = createElement('div', 'qlsm-pack-stickers');
                grid.setAttribute('role', 'list');
                renderPackStickerGrid(grid, pack);
                group.append(grid);
            }
        };

        const renderPacks = packs => {
            packList.replaceChildren();
            managerPacks = packs;
            if (!packs.some(pack => pack.dirPath === expandedPackPath)) {
                expandedPackPath = '';
            }
            if (!packs.length) {
                packList.append(createElement('div', 'qlsm-empty', '当前目录中没有可排序的贴纸集'));
                saveOrder.disabled = true;
                setStatus(packStatus, '0 个贴纸集');
                return;
            }
            const fragment = document.createDocumentFragment();
            for (const pack of packs) {
                const group = createElement('div', 'qlsm-pack-group');
                group.dataset.packPath = pack.dirPath;
                group.setAttribute('role', 'listitem');
                const row = createElement('div', 'qlsm-pack-row');
                const handle = createElement('button', 'qlsm-drag-handle');
                handle.type = 'button';
                handle.setAttribute('aria-label', `${pack.label} 拖动排序`);
                const media = createStickerMedia(pack.icon, 'qlsm-pack-image');
                media.addEventListener('error', () => media.dataset.error = 'true', { once: true });
                const details = createElement('div', 'qlsm-pack-details');
                const name = createElement('div', 'qlsm-pack-name', pack.label);
                const meta = createElement('div', 'qlsm-pack-meta', `${pack.count} 个贴纸`);
                meta.title = pack.dirPath;
                details.append(name, meta);
                const expand = createElement('button', 'qlsm-pack-expand');
                expand.type = 'button';
                expand.append(createElement('span', 'qlsm-pack-expand-icon'));
                const deletePack = createElement('button', 'qlsm-pack-delete');
                deletePack.type = 'button';
                deletePack.dataset.deletePack = 'true';
                deletePack.setAttribute('aria-label', `删除贴纸集 ${pack.label}`);
                deletePack.title = '删除贴纸集';
                deletePack.append(createTrashIcon());
                const actions = createElement('div', 'qlsm-pack-actions');
                actions.append(deletePack, expand);
                row.append(handle, media, details, actions);
                group.append(row);
                setPackExpanded(group, pack, pack.dirPath === expandedPackPath);
                fragment.append(group);
            }
            packList.append(fragment);
            saveOrder.disabled = true;
            setStatus(packStatus, `${packs.length} 个贴纸集`);
        };

        const loadPacks = async () => {
            packList.replaceChildren(createElement('div', 'qlsm-empty', '正在读取贴纸集'));
            try {
                const store = await options.getStore?.({ force: true, accountUin: getAccountUin() });
                if (disposed) {
                    return;
                }
                renderPacks(normalizeLocalStickerManagerPacks(store));
                if (store?.status !== 'success') {
                    setStatus(packStatus, store?.msg || '贴纸集读取失败', 'error');
                }
            } catch (error) {
                if (!disposed) {
                    renderPacks([]);
                    setStatus(packStatus, error?.message || '贴纸集读取失败', 'error');
                }
            }
        };

        const orderPacksByPaths = (packs, orderedPaths) => {
            const byPath = new Map(packs.map(value => [value.dirPath, value]));
            const ordered = orderedPaths.map(value => byPath.get(value)).filter(Boolean);
            const known = new Set(orderedPaths);
            for (const pack of packs) {
                if (!known.has(pack.dirPath)) {
                    ordered.push(pack);
                }
            }
            return ordered;
        };

        const releaseVideoPreviews = stickerPaths => {
            const paths = new Set(stickerPaths);
            for (const video of layer.querySelectorAll('video[data-sticker-path]')) {
                if (paths.has(video.dataset.stickerPath)) {
                    video.pause();
                    video.removeAttribute('src');
                    video.load();
                }
            }
        };

        packList.addEventListener('click', async event => {
            const deletePackButton = event.target.closest?.('.qlsm-pack-delete[data-delete-pack]');
            const deletePackGroup = deletePackButton?.closest?.('.qlsm-pack-group[data-pack-path]');
            const deletePack = managerPacks.find(value => value.dirPath === deletePackGroup?.dataset.packPath);
            if (deletePackButton && deletePackGroup && deletePack && !deletePackButton.disabled) {
                if (!window.confirm(`确定删除贴纸集“${deletePack.label}”及其中 ${deletePack.count} 个贴纸吗？`)) {
                    return;
                }
                const orderDirty = !saveOrder.disabled;
                const currentOrder = Array.from(packList.querySelectorAll('.qlsm-pack-group[data-pack-path]'))
                    .map(value => value.dataset.packPath);
                deletePackButton.disabled = true;
                deletePackGroup.dataset.busy = 'true';
                setStatus(packStatus, '正在删除贴纸集', 'pending');
                releaseVideoPreviews(deletePack.stickers.map(sticker => sticker.path));
                try {
                    const result = await options.deletePack?.(
                        deletePack.dirPath,
                        deletePack.stickers.map(sticker => sticker.path),
                        getAccountUin()
                    );
                    if (result?.ok !== true) {
                        throw new Error(result?.reason || '贴纸集删除失败');
                    }
                    if (expandedPackPath === deletePack.dirPath) {
                        expandedPackPath = '';
                    }
                    renderPacks(orderPacksByPaths(
                        normalizeLocalStickerManagerPacks(result.store),
                        currentOrder
                    ));
                    saveOrder.disabled = !orderDirty;
                    setStatus(
                        packStatus,
                        orderDirty ? `已删除 ${deletePack.label}；排序尚未保存` : `已删除 ${deletePack.label}`,
                        orderDirty ? 'pending' : 'success'
                    );
                } catch (error) {
                    renderPacks(orderPacksByPaths(managerPacks, currentOrder));
                    saveOrder.disabled = !orderDirty;
                    setStatus(packStatus, error?.message || '贴纸集删除失败', 'error');
                }
                return;
            }

            const button = event.target.closest?.('.qlsm-sticker-delete[data-delete-sticker]');
            const item = button?.closest?.('.qlsm-sticker-item[data-sticker-path]');
            if (button && item && !button.disabled) {
                const group = item.closest('.qlsm-pack-group[data-pack-path]');
                const pack = managerPacks.find(value => value.dirPath === group?.dataset.packPath);
                const sticker = pack?.stickers.find(value => value.path === item.dataset.stickerPath);
                if (!sticker || !window.confirm(`确定从磁盘删除“${sticker.label}”吗？`)) {
                    return;
                }
                const orderDirty = !saveOrder.disabled;
                const currentOrder = Array.from(packList.querySelectorAll('.qlsm-pack-group[data-pack-path]'))
                    .map(value => value.dataset.packPath);
                button.disabled = true;
                group.dataset.busy = 'true';
                setStatus(packStatus, '正在删除贴纸', 'pending');
                releaseVideoPreviews([sticker.path]);
                try {
                    const result = await options.deleteSticker?.(sticker.path, getAccountUin());
                    if (result?.ok !== true) {
                        throw new Error(result?.reason || '贴纸删除失败');
                    }
                    renderPacks(orderPacksByPaths(
                        normalizeLocalStickerManagerPacks(result.store),
                        currentOrder
                    ));
                    saveOrder.disabled = !orderDirty;
                    setStatus(
                        packStatus,
                        orderDirty ? `已删除 ${sticker.label}；排序尚未保存` : `已删除 ${sticker.label}`,
                        orderDirty ? 'pending' : 'success'
                    );
                } catch (error) {
                    const grid = group.querySelector('.qlsm-pack-stickers');
                    if (grid) {
                        renderPackStickerGrid(grid, pack);
                    }
                    group.removeAttribute('data-busy');
                    setStatus(packStatus, error?.message || '贴纸删除失败', 'error');
                }
                return;
            }

            const renameButton = event.target.closest?.('.qlsm-sticker-rename[data-rename-sticker]');
            const renameItem = renameButton?.closest?.('.qlsm-sticker-item[data-sticker-path]');
            if (renameButton && renameItem && !renameButton.disabled) {
                const group = renameItem.closest('.qlsm-pack-group[data-pack-path]');
                const pack = managerPacks.find(value => value.dirPath === group?.dataset.packPath);
                const sticker = pack?.stickers.find(value => value.path === renameItem.dataset.stickerPath);
                if (!pack || !sticker) {
                    return;
                }
                const runRename = async labelText => {
                    renameButton.disabled = true;
                    group.dataset.busy = 'true';
                    setStatus(packStatus, '正在修改备注', 'pending');
                    try {
                        const result = await options.renameSticker?.({
                            packPath: pack.dirPath,
                            stickerPath: sticker.path,
                            label: String(labelText || '').trim(),
                            accountUin: getAccountUin()
                        });
                        if (result?.ok !== true) {
                            throw new Error(result?.reason || '备注修改失败');
                        }
                        const grid = group.querySelector('.qlsm-pack-stickers');
                        if (grid) {
                            const nextPack = normalizeLocalStickerManagerPacks(result.store)
                                .find(value => value.dirPath === pack.dirPath);
                            if (nextPack) {
                                renderPackStickerGrid(grid, nextPack);
                            }
                        }
                        group.removeAttribute('data-busy');
                        setStatus(packStatus, '备注已修改', 'success');
                    } catch (error) {
                        const grid = group.querySelector('.qlsm-pack-stickers');
                        if (grid) {
                            renderPackStickerGrid(grid, pack);
                        }
                        group.removeAttribute('data-busy');
                        setStatus(packStatus, error?.message || '备注修改失败', 'error');
                    }
                };
                const layer = document.createElement('div');
                layer.style.cssText = 'position:fixed;inset:0;z-index:7100;background:rgba(0,0,0,.4);display:grid;place-items:center;font:13px/1.4 "Microsoft YaHei UI","Microsoft YaHei",sans-serif;';
                const themeBg = 'var(--qlsm-bg, #ffffff)';
                const themeFg = 'var(--qlsm-text, #1f2329)';
                const themeMuted = 'var(--qlsm-muted, #8a8f99)';
                const themeBorder = 'var(--qlsm-border, rgba(127,127,127,.18))';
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
                input.value = sticker.label || '';
                setTimeout(() => input.focus(), 0);
                input.setSelectionRange(0, input.value.length);
                const close = () => layer.remove();
                dialog.querySelector('[data-role="cancel"]').addEventListener('click', close);
                layer.addEventListener('click', e => { if (e.target === layer) close(); });
                dialog.querySelector('[data-role="confirm"]').addEventListener('click', () => {
                    const value = String(input.value || '');
                    close();
                    runRename(value);
                });
                input.addEventListener('keydown', e => {
                    if (e.key === 'Enter') {
                        const value = String(input.value || '');
                        close();
                        runRename(value);
                    } else if (e.key === 'Escape') {
                        close();
                    }
                });
                return;
            }

            const expandButton = event.target.closest?.('.qlsm-pack-expand');
            const rowTarget = event.target.closest?.('.qlsm-pack-details, .qlsm-pack-image');
            const group = (expandButton || rowTarget)?.closest?.('.qlsm-pack-group[data-pack-path]');
            const pack = managerPacks.find(value => value.dirPath === group?.dataset.packPath);
            if (!group || !pack) {
                return;
            }
            const expanding = group.dataset.expanded !== 'true';
            for (const other of packList.querySelectorAll('.qlsm-pack-group[data-expanded="true"]')) {
                const otherPack = managerPacks.find(value => value.dirPath === other.dataset.packPath);
                if (other !== group && otherPack) {
                    setPackExpanded(other, otherPack, false);
                }
            }
            expandedPackPath = expanding ? pack.dirPath : '';
            setPackExpanded(group, pack, expanding);
            group.scrollIntoView?.({ block: 'nearest' });
        });

        openDirectory.addEventListener('click', async () => {
            openDirectory.disabled = true;
            try {
                const result = await options.openDirectory?.(getAccountUin());
                if (result?.ok !== true) {
                    throw new Error(result?.msg || result?.reason || '贴纸目录打开失败');
                }
                setStatus(packStatus, '已打开贴纸目录', 'success');
            } catch (error) {
                setStatus(packStatus, error?.message || '贴纸目录打开失败', 'error');
            } finally {
                openDirectory.disabled = false;
            }
        });

        changeDirectory.addEventListener('click', async () => {
            changeDirectory.disabled = true;
            try {
                const uin = getAccountUin();
                const result = await options.chooseDirectory?.(uin);
                if (!result?.ok || !result.path) {
                    if (!result?.canceled) {
                        throw new Error(result?.reason || '贴纸目录更改失败');
                    }
                    return;
                }
                // 目录路径（规范化后）的末尾段是否包含当前 QQ 号 → 独立目录；否则按共享目录处理
                const pathSegments = String(result.path).split(/[\\/]+/).filter(Boolean);
                const pathContainsUin = uin && pathSegments.some(segment => segment.includes(uin));
                if (uin && pathContainsUin) {
                    // 文件制账号独立目录：写入 stickers/<uin>/local-sticker-dir.txt
                    const scoped = await options.setAccountDirectory?.(uin, result.path);
                    if (scoped?.ok !== true) {
                        throw new Error(scoped?.msg || scoped?.reason || '账号贴纸目录设置失败');
                    }
                } else {
                    // 不包含 QQ 号 → 设为全局共享目录（config.json 的 localStickers.path），
                    // 并清除该账号的独立目录配置（如有）
                    await options.saveSettings?.({ path: result.path });
                    if (uin) {
                        try { await options.clearAccountDirectory?.(uin); } catch { /* ignore */ }
                    }
                }
                await refreshAccountInfo(true);
                await loadPacks();
                setStatus(
                    packStatus,
                    uin && pathContainsUin
                        ? `已设置为账号 ${uin} 的独立贴纸目录：${result.path}`
                        : `已设置为全局共享贴纸目录：${result.path}`,
                    'success'
                );
            } catch (error) {
                setStatus(packStatus, error?.msg || error?.message || '贴纸目录更改失败', 'error');
            } finally {
                changeDirectory.disabled = false;
            }
        });

        refreshPacks.addEventListener('click', async () => {
            refreshPacks.disabled = true;
            try {
                await loadPacks();
                await refreshAccountInfo(true);
            } finally {
                refreshPacks.disabled = false;
            }
        });

        unbindDirectory.addEventListener('click', async () => {
            const uin = getAccountUin();
            if (!uin) {
                setStatus(packStatus, '无法识别当前账号，不能切换目录模式', 'error');
                return;
            }
            unbindDirectory.disabled = true;
            try {
                // 清除文件制账号独立目录配置（stickers/<uin>/local-sticker-dir.txt），恢复全局共享目录
                const scoped = await options.clearAccountDirectory?.(uin);
                if (scoped?.ok !== true) {
                    throw new Error(scoped?.msg || scoped?.reason || '切换目录模式失败');
                }
                await refreshAccountInfo(true);
                await loadPacks();
                setStatus(packStatus, `账号 ${uin} 已切换到全局共享目录模式`, 'success');
            } catch (error) {
                setStatus(packStatus, error?.msg || error?.message || '切换目录模式失败', 'error');
            } finally {
                unbindDirectory.disabled = false;
            }
        });

        const moveRow = (group, direction) => {
            if (direction === 'up') {
                group.previousElementSibling?.before(group);
            } else {
                group.nextElementSibling?.after(group);
            }
            saveOrder.disabled = false;
            setStatus(packStatus, '排序尚未保存', 'pending');
            group.scrollIntoView?.({ block: 'nearest' });
        };

        const updatePointerDrag = clientY => {
            if (!pointerDrag?.started) {
                return;
            }
            pointerDrag.clientY = clientY;
            pointerDrag.ghost.style.transform = `translate3d(0, ${clientY - pointerDrag.startY}px, 0)`;
            const groups = Array.from(packList.querySelectorAll('.qlsm-pack-group'))
                .filter(group => group !== pointerDrag.group);
            const insertionIndex = getLocalStickerPackInsertionIndex(groups.map(group => {
                const rect = group.getBoundingClientRect();
                return rect.top + rect.height / 2;
            }), clientY);
            const target = groups[insertionIndex] || null;
            if (target && pointerDrag.group.nextElementSibling !== target) {
                packList.insertBefore(pointerDrag.group, target);
            } else if (!target && pointerDrag.group !== packList.lastElementChild) {
                packList.append(pointerDrag.group);
            }
        };

        const runAutoScroll = () => {
            if (!pointerDrag?.started) {
                autoScrollFrame = 0;
                return;
            }
            const rect = packList.getBoundingClientRect();
            const edge = 48;
            let delta = 0;
            if (pointerDrag.clientY < rect.top + edge) {
                delta = -Math.ceil((rect.top + edge - pointerDrag.clientY) / 4);
            } else if (pointerDrag.clientY > rect.bottom - edge) {
                delta = Math.ceil((pointerDrag.clientY - rect.bottom + edge) / 4);
            }
            if (delta) {
                packList.scrollTop += Math.max(-18, Math.min(18, delta));
                updatePointerDrag(pointerDrag.clientY);
            }
            autoScrollFrame = requestAnimationFrame(runAutoScroll);
        };

        const startPointerDrag = () => {
            if (!pointerDrag || pointerDrag.started) {
                return;
            }
            for (const group of packList.querySelectorAll('.qlsm-pack-group[data-expanded="true"]')) {
                const pack = managerPacks.find(value => value.dirPath === group.dataset.packPath);
                if (pack) {
                    setPackExpanded(group, pack, false);
                }
            }
            expandedPackPath = '';
            const rect = pointerDrag.row.getBoundingClientRect();
            const ghost = pointerDrag.row.cloneNode(true);
            ghost.classList.add('qlsm-drag-ghost');
            ghost.setAttribute('aria-hidden', 'true');
            ghost.querySelectorAll('button').forEach(button => button.tabIndex = -1);
            Object.assign(ghost.style, {
                left: `${rect.left}px`,
                top: `${rect.top}px`,
                width: `${rect.width}px`,
                height: `${rect.height}px`
            });
            layer.append(ghost);
            pointerDrag.started = true;
            pointerDrag.ghost = ghost;
            pointerDrag.group.dataset.dragging = 'true';
            packList.dataset.dragging = 'true';
            autoScrollFrame = requestAnimationFrame(runAutoScroll);
        };

        const finishPointerDrag = () => {
            const drag = pointerDrag;
            pointerDrag = null;
            if (!drag) {
                return;
            }
            drag.handle.releasePointerCapture?.(drag.pointerId);
            if (autoScrollFrame) {
                cancelAnimationFrame(autoScrollFrame);
                autoScrollFrame = 0;
            }
            drag.ghost?.remove();
            drag.group.removeAttribute('data-dragging');
            packList.removeAttribute('data-dragging');
            if (drag.started) {
                saveOrder.disabled = false;
                setStatus(packStatus, '排序尚未保存', 'pending');
            }
        };

        packList.addEventListener('pointerdown', event => {
            const handle = event.target.closest?.('.qlsm-drag-handle');
            const row = handle?.closest?.('.qlsm-pack-row');
            const group = row?.closest?.('.qlsm-pack-group');
            if (!handle || !row || !group || event.button !== 0 || pointerDrag) {
                return;
            }
            pointerDrag = {
                pointerId: event.pointerId,
                handle,
                row,
                group,
                startX: event.clientX,
                startY: event.clientY,
                clientY: event.clientY,
                started: false,
                ghost: null
            };
            handle.setPointerCapture?.(event.pointerId);
            event.preventDefault();
        });
        packList.addEventListener('pointermove', event => {
            if (!pointerDrag || pointerDrag.pointerId !== event.pointerId) {
                return;
            }
            if (!pointerDrag.started && Math.hypot(
                event.clientX - pointerDrag.startX,
                event.clientY - pointerDrag.startY
            ) >= 4) {
                startPointerDrag();
            }
            if (pointerDrag.started) {
                updatePointerDrag(event.clientY);
                event.preventDefault();
            }
        });
        packList.addEventListener('pointerup', event => {
            if (pointerDrag?.pointerId === event.pointerId) {
                finishPointerDrag();
            }
        });
        packList.addEventListener('pointercancel', event => {
            if (pointerDrag?.pointerId === event.pointerId) {
                finishPointerDrag();
            }
        });
        packList.addEventListener('keydown', event => {
            const handle = event.target.closest?.('.qlsm-drag-handle');
            const row = handle?.closest?.('.qlsm-pack-row');
            const group = row?.closest?.('.qlsm-pack-group');
            if (!handle || !group || !['ArrowUp', 'ArrowDown'].includes(event.key)) {
                return;
            }
            event.preventDefault();
            moveRow(group, event.key === 'ArrowUp' ? 'up' : 'down');
            handle.focus({ preventScroll: true });
        });

        const cancelStickerDrag = () => {
            if (stickerAutoScrollFrame) {
                cancelAnimationFrame(stickerAutoScrollFrame);
                stickerAutoScrollFrame = 0;
            }
            const drag = stickerDrag;
            stickerDrag = null;
            if (!drag) {
                return;
            }
            drag.ghost?.remove();
            drag.item?.removeAttribute('data-dragging');
            drag.grid?.removeAttribute('data-dragging');
            try {
                drag.grid?.releasePointerCapture?.(drag.pointerId);
            } catch {
            }
        };

        const updateStickerDragPosition = (clientX, clientY) => {
            if (!stickerDrag?.started || !stickerDrag.grid) {
                return;
            }
            stickerDrag.lastY = clientY;
            stickerDrag.ghost.style.transform =
                `translate3d(${clientX - stickerDrag.startX}px, ${clientY - stickerDrag.startY}px, 0)`;
            const sourceItem = stickerDrag.item;
            const itemList = Array.from(stickerDrag.grid.querySelectorAll('.qlsm-sticker-item'))
                .filter(item => item !== sourceItem);
            if (!itemList.length) {
                return;
            }
            const items = itemList.map(item => ({ item, rect: item.getBoundingClientRect() }));
            const rows = [];
            for (const data of items) {
                const top = data.rect.top;
                const bottom = data.rect.bottom;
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
                    matched.items.push(data);
                    matched.top = Math.min(matched.top, top);
                    matched.bottom = Math.max(matched.bottom, bottom);
                    matched.midY = (matched.top + matched.bottom) / 2;
                } else {
                    rows.push({ items: [data], top, bottom, midY });
                }
            }
            rows.sort((a, b) => a.top - b.top);
            let targetRow = rows[0];
            if (clientY <= rows[0].midY) {
                targetRow = rows[0];
            } else if (clientY >= rows[rows.length - 1].midY) {
                targetRow = rows[rows.length - 1];
            } else {
                let bestDy = Infinity;
                for (const row of rows) {
                    const dy = Math.abs(clientY - row.midY);
                    if (dy < bestDy) {
                        bestDy = dy;
                        targetRow = row;
                    }
                }
            }
            targetRow.items.sort((a, b) => a.rect.left - b.rect.left);
            let insertBefore = null;
            let decided = false;
            for (const data of targetRow.items) {
                const midX = data.rect.left + data.rect.width / 2;
                if (clientX < midX) {
                    insertBefore = data.item;
                    decided = true;
                    break;
                }
                insertBefore = data.item.nextSibling;
            }
            if (!decided) {
                const targetIndex = rows.indexOf(targetRow);
                const prevRowIndex = targetIndex - 1;
                const nextRowIndex = targetIndex + 1;
                if (clientY < targetRow.top && prevRowIndex >= 0) {
                    const prevRow = rows[prevRowIndex];
                    prevRow.items.sort((a, b) => a.rect.left - b.rect.left);
                    let placed = false;
                    for (const data of prevRow.items) {
                        const midX = data.rect.left + data.rect.width / 2;
                        if (clientX < midX) {
                            insertBefore = data.item;
                            placed = true;
                            break;
                        }
                        insertBefore = data.item.nextSibling;
                    }
                    if (!placed) insertBefore = null;
                } else if (clientY > targetRow.bottom && nextRowIndex < rows.length) {
                    const nextRow = rows[nextRowIndex];
                    nextRow.items.sort((a, b) => a.rect.left - b.rect.left);
                    if (nextRow.items.length) {
                        const first = nextRow.items[0];
                        const midX = first.rect.left + first.rect.width / 2;
                        insertBefore = clientX < midX ? first.item : first.item.nextSibling;
                    }
                } else if (!targetRow.items.length) {
                    insertBefore = null;
                }
            }
            if (insertBefore) {
                stickerDrag.grid.insertBefore(sourceItem, insertBefore);
            } else {
                stickerDrag.grid.append(sourceItem);
            }
        };

        const runStickerAutoScroll = () => {
            if (!stickerDrag?.started) {
                stickerAutoScrollFrame = 0;
                return;
            }
            const rect = packList.getBoundingClientRect();
            const edge = 48;
            const clientX = stickerDrag.lastX ?? stickerDrag.startX;
            const clientY = stickerDrag.lastY;
            let delta = 0;
            if (clientY < rect.top + edge) {
                delta = -Math.ceil((rect.top + edge - clientY) / 4);
            } else if (clientY > rect.bottom - edge) {
                delta = Math.ceil((clientY - rect.bottom + edge) / 4);
            }
            if (delta) {
                packList.scrollTop += Math.max(-18, Math.min(18, delta));
                updateStickerDragPosition(clientX, clientY);
            }
            stickerAutoScrollFrame = requestAnimationFrame(runStickerAutoScroll);
        };

        const startStickerDrag = event => {
            const item = event.target.closest?.('.qlsm-sticker-item');
            if (!item || event.target.closest?.('.qlsm-sticker-delete, .qlsm-sticker-rename')) {
                return;
            }
            const grid = item.closest('.qlsm-pack-stickers');
            const group = item.closest('.qlsm-pack-group[data-pack-path]');
            if (!grid || !group || grid.dataset.reorderable !== 'true' || stickerDrag || event.button !== 0) {
                return;
            }
            stickerDrag = {
                pointerId: event.pointerId,
                item,
                grid,
                group,
                startX: event.clientX,
                startY: event.clientY,
                lastX: event.clientX,
                lastY: event.clientY,
                started: false,
                ghost: null
            };
        };

        packList.addEventListener('pointerdown', startStickerDrag);
        packList.addEventListener('pointermove', event => {
            const drag = stickerDrag;
            if (!drag || drag.pointerId !== event.pointerId) {
                return;
            }
            drag.lastX = event.clientX;
            drag.lastY = event.clientY;
            if (!drag.started && Math.hypot(
                event.clientX - drag.startX,
                event.clientY - drag.startY
            ) >= 5) {
                const rect = drag.item.getBoundingClientRect();
                const ghost = drag.item.cloneNode(true);
                ghost.classList.add('qlsm-sticker-ghost');
                ghost.setAttribute('aria-hidden', 'true');
                ghost.querySelectorAll('button').forEach(button => button.tabIndex = -1);
                Object.assign(ghost.style, {
                    left: `${rect.left}px`,
                    top: `${rect.top}px`,
                    width: `${rect.width}px`,
                    height: `${rect.height}px`
                });
                layer.append(ghost);
                drag.started = true;
                drag.ghost = ghost;
                drag.item.dataset.dragging = 'true';
                drag.grid.dataset.dragging = 'true';
                try {
                    drag.grid.setPointerCapture?.(event.pointerId);
                } catch {
                }
                stickerAutoScrollFrame = requestAnimationFrame(runStickerAutoScroll);
            }
            if (drag.started) {
                updateStickerDragPosition(event.clientX, event.clientY);
                event.preventDefault();
            }
        });
        packList.addEventListener('pointerup', event => {
            const drag = stickerDrag;
            if (!drag || drag.pointerId !== event.pointerId) {
                return;
            }
            const group = drag.group;
            const started = drag.started;
            cancelStickerDrag();
            if (!started || !group) {
                return;
            }
            const packPath = group.dataset.packPath;
            const ordered = Array.from(group.querySelectorAll('.qlsm-sticker-item[data-sticker-path]'))
                .map(item => item.dataset.stickerPath)
                .filter(Boolean);
            setStatus(packStatus, '正在保存贴纸排序', 'pending');
            Promise.resolve(options.updateStickerOrder?.({
                packPath,
                orderedStickerPaths: ordered,
                accountUin: getAccountUin()
            }))
                .then(result => {
                    if (result?.ok !== true) {
                        throw new Error(result?.reason || '贴纸排序保存失败');
                    }
                    const grid = group.querySelector('.qlsm-pack-stickers');
                    if (grid) {
                        const pack = normalizeLocalStickerManagerPacks(result.store)
                            .find(value => value.dirPath === packPath);
                        if (pack) {
                            renderPackStickerGrid(grid, pack);
                        }
                    }
                    setStatus(packStatus, '贴纸排序已保存', 'success');
                })
                .catch(error => {
                    setStatus(packStatus, error?.message || '贴纸排序保存失败', 'error');
                });
        });
        packList.addEventListener('pointercancel', event => {
            if (stickerDrag?.pointerId === event.pointerId) {
                cancelStickerDrag();
            }
        });

        saveOrder.addEventListener('click', async () => {
            finishPointerDrag();
            saveOrder.disabled = true;
            setStatus(packStatus, '正在保存排序', 'pending');
            try {
                const packPaths = Array.from(packList.querySelectorAll('.qlsm-pack-group[data-pack-path]'))
                    .map(group => group.dataset.packPath)
                    .filter(Boolean);
                const result = await options.saveOrder?.(packPaths, getAccountUin());
                if (result?.ok !== true) {
                    throw new Error(result.msg || result.reason || '排序保存失败');
                }
                renderPacks(normalizeLocalStickerManagerPacks(result?.store));
                setStatus(packStatus, '排序已保存', 'success');
            } catch (error) {
                saveOrder.disabled = false;
                setStatus(packStatus, error?.message || '排序保存失败', 'error');
            }
        });

        const saveSettings = patch => options.saveSettings?.(patch);
        const savePanelSettings = async patch => {
            setStatus(panelStatus, '正在保存', 'pending');
            try {
                await saveSettings(patch);
                readConfig();
                setStatus(panelStatus, '已保存', 'success');
            } catch (error) {
                setStatus(panelStatus, error?.message || '面板设置保存失败', 'error');
            }
        };
        for (const [input, key, minimum, maximum] of [
            [perRow.input, 'stickersPerRow', 3, 10],
            [panelWidth.input, 'panelWidth', 280, 520],
            [panelHeight.input, 'panelHeight', 260, 640],
            [recentRows.input, 'recentRows', 1, 6]
        ]) {
            input.addEventListener('change', () => {
                const value = Math.min(maximum, Math.max(minimum, Math.round(Number(input.value)) || minimum));
                input.value = String(value);
                savePanelSettings({ [key]: value });
            });
        }
        sendMode.addEventListener('click', event => {
            const button = event.target.closest?.('.qlsm-segment[data-send-mode]');
            if (!button) {
                return;
            }
            savePanelSettings({ sendAsImage: button.dataset.sendMode === 'image' });
        });
        directSendMode.addEventListener('click', event => {
            const button = event.target.closest?.('.qlsm-segment[data-direct-send-mode]');
            if (!button) {
                return;
            }
            savePanelSettings({ directSendMode: button.dataset.directSendMode });
        });
        recentToggle.addEventListener('click', () => {
            savePanelSettings({ recentEnabled: recentToggle.dataset.checked !== 'true' });
        });
        alwaysReloadToggle.addEventListener('click', () => {
            savePanelSettings({ alwaysShowReloadOption: alwaysReloadToggle.dataset.checked !== 'true' });
        });
        suggestionToggle.addEventListener('click', () => {
            savePanelSettings({ suggestionEnabled: suggestionToggle.dataset.checked !== 'true' });
        });
        viewerToggle.addEventListener('click', () => {
            savePanelSettings({ viewerEnabled: viewerToggle.dataset.checked !== 'true' });
        });
        msgBatchToggle.addEventListener('click', () => {
            savePanelSettings({ msgBatchSelectEnabled: msgBatchToggle.dataset.checked !== 'true' });
        });
        ensureOriginalToggle.addEventListener('click', () => {
            savePanelSettings({ ensureOriginalOnCopy: ensureOriginalToggle.dataset.checked !== 'true' });
        });
        panelForm.addEventListener('submit', event => event.preventDefault());

        for (const [input, key] of [
            [tokenInput, 'telegramBotToken'],
            [ffmpegInput, 'ffmpegPath'],
            [tgsInput, 'tgsToGifPath']
        ]) {
            input.addEventListener('change', async () => {
                try {
                    await saveSettings?.({ [key]: input.value.trim() });
                    if (input !== tokenInput) {
                        await inspectEnvironment();
                    }
                } catch (error) {
                    setStatus(downloadStatus, error?.message || '下载配置保存失败', 'error');
                }
            });
        }

        configSection.addEventListener('click', async event => {
            const downloadToolButton = event.target.closest?.('.qlsm-secondary[data-download-tool]');
            if (downloadToolButton && !downloadToolButton.disabled) {
                downloadToolButton.disabled = true;
                try {
                    const result = await options.openToolDownload?.(downloadToolButton.dataset.downloadTool);
                    if (result?.ok === false) {
                        throw new Error(result.reason || '下载页面打开失败');
                    }
                } catch (error) {
                    setStatus(downloadStatus, error?.message || '下载页面打开失败', 'error');
                } finally {
                    downloadToolButton.disabled = false;
                }
                return;
            }
            const toolButton = event.target.closest?.('.qlsm-secondary[data-choose-tool]');
            if (!toolButton || toolButton.disabled) {
                return;
            }
            toolButton.disabled = true;
            try {
                const result = await options.chooseTool?.(toolButton.dataset.chooseTool);
                if (result?.ok && result.path) {
                    const input = toolButton.dataset.chooseTool === 'ffmpeg' ? ffmpegInput : tgsInput;
                    const key = toolButton.dataset.chooseTool === 'ffmpeg' ? 'ffmpegPath' : 'tgsToGifPath';
                    input.value = result.path;
                    await saveSettings?.({ [key]: result.path });
                    await inspectEnvironment();
                }
            } catch (error) {
                setStatus(downloadStatus, error?.message || '工具路径选择失败', 'error');
            } finally {
                toolButton.disabled = false;
            }
        });

        form.addEventListener('submit', async event => {
            event.preventDefault();
            if (downloadButton.disabled) {
                return;
            }
            downloadButton.disabled = true;
            setStatus(downloadStatus, '正在下载并转换贴纸，请稍候', 'pending');
            try {
                await saveSettings?.({
                    telegramBotToken: tokenInput.value.trim(),
                    ffmpegPath: ffmpegInput.value.trim(),
                    tgsToGifPath: tgsInput.value.trim()
                });
                const result = await options.download?.(urlInput.value.trim());
                if (result?.ok !== true) {
                    throw new Error(result.msg || result.reason || '贴纸包下载失败');
                }
                setStatus(downloadStatus, `${result?.packName || '贴纸包'}：${result?.msg || '下载完成'}`, 'success');
            } catch (error) {
                setStatus(downloadStatus, error?.message || '贴纸包下载失败', 'error');
            } finally {
                downloadButton.disabled = false;
            }
        });

        tabs.addEventListener('click', event => {
            const tab = event.target.closest?.('.qlsm-tab[data-tab]');
            if (!tab) {
                return;
            }
            activeTab = tab.dataset.tab;
            syncTabs();
            if (activeTab === 'telegram') {
                inspectEnvironment().catch(() => {});
            }
        });
        tabs.addEventListener('keydown', event => {
            const tab = event.target.closest?.('.qlsm-tab[data-tab]');
            if (!tab || !['ArrowLeft', 'ArrowRight'].includes(event.key)) {
                return;
            }
            const tabButtons = Array.from(tabs.querySelectorAll('.qlsm-tab[data-tab]'));
            const direction = event.key === 'ArrowRight' ? 1 : -1;
            const next = tabButtons[(tabButtons.indexOf(tab) + direction + tabButtons.length) % tabButtons.length];
            event.preventDefault();
            next?.click();
            next?.focus();
        });
        closeButton.addEventListener('click', close);
        layer.addEventListener('keydown', event => {
            if (event.key === 'Escape') {
                event.preventDefault();
                close();
            }
        });
        cleanup = () => {
            disposed = true;
            finishPointerDrag();
            cancelStickerDrag();
        };
        readConfig();
        syncTabs();
        refreshAccountInfo().catch(() => {});
        if (activeTab === 'telegram') {
            inspectEnvironment().catch(() => {});
        }
        loadPacks().catch(() => {});
        layer.focus({ preventScroll: true });
    }

    return Object.freeze({ close, open });
}
