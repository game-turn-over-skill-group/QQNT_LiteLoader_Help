// ================================================================
// 路径 / URL 工具模块
// 作用：贴纸与缩略图的路径 / URL / 协议判断等纯函数，
//       不依赖任何运行时状态，供各功能模块复用。
// ================================================================

// 贴纸本地文件 URL（自定义 local:/// 协议，需配合 QQNT 协议注册）
export function localStickerFileUrl(filePath) {
    const normalized = String(filePath || '').replace(/\\/g, '/');
    const encoded = encodeURIComponent(normalized);
    return 'local:///' + encoded;
}

// 视频贴纸判断（目前仅 webm）
export function isVideoStickerPath(filePath) {
    return /\.webm$/i.test(String(filePath || ''));
}

// 直接发送手势判断（alt 键 / 单击模式二选一）
export function isDirectSendGesture(config, event) {
    return config.directSendMode === 'click' ? !event.altKey : event.altKey;
}

// 缩略图在磁盘上的补丁路径（与贴纸同目录的 _thumbnails/ 子目录，避免被当成贴纸）
export function getThumbnailDiskPath(filePath) {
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

// 缩略图加载 URL
export function getThumbnailUrl(filePath) {
    const thumbPath = getThumbnailDiskPath(filePath);
    return localStickerFileUrl(thumbPath);
}

// ============ 路径归一化 ============

// 把路径里的 Thumb 段归一成 Ori（原图优先）。
// 注意 QQ 的目录命名：Thumb 目录文件名带 _0 后缀（xxx_0.jpg），Ori 原图是干净名（xxx.jpg）。
// 所以 Thumb→Ori 时还要去掉 _0 数字后缀，否则拼出的 Ori 路径不存在 → 复制/拖拽退成缩略图。
export function normalizeThumbToOri(p) {
    try {
        const text = String(p || '');
        if (!/^[a-zA-Z]:\\/.test(text)) return text;
        const parts = text.split(/[\\/]/);
        let swapped = false;
        for (let i = 0; i < parts.length; i++) {
            if (/^thumb$/i.test(parts[i])) { parts[i] = 'Ori'; swapped = true; break; }
        }
        if (swapped) {
            const last = parts[parts.length - 1];
            const m = last.match(/^(.*?)_(\d+)(\.[^.]+)$/);
            if (m) parts[parts.length - 1] = m[1] + m[3];
        }
        return parts.join('\\');
    } catch { return p; }
}

// ============ data URL → 磁盘路径 反查缓存 ============
// 插入成功后把该贴纸的 data URL 缓存（路径 → {dataUrl,fileName} 及反查索引），
// Ctrl+C / 拖拽时精确反查被操作的那张贴纸磁盘路径。
const _stickerDataUrlCache = new Map(); // path -> {dataUrl, fileName}
const _stickerPathByDataUrl = new Map(); // dataUrl -> path
const _COPY_CACHE_MAX = 64;

export function cacheStickerDataUrl(filePath, dataUrl) {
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

// 按 data URL 反查磁盘路径（无则返回空串）
export function getStickerPathByDataUrl(dataUrl) {
    return _stickerPathByDataUrl.get(String(dataUrl || '')) || '';
}

// 从 img 元素反查贴纸磁盘路径：data-sticker-path 属性 → data-url/src 反向索引
export function resolveStickerPathFromImg(imgElement) {
    if (!(imgElement instanceof Element)) return '';
    // 统一收口：反查出的路径先把 Thumb 段归一成 Ori（复制/添加到贴纸要的是原图）
    const ori = normalizeThumbToOri;
    // ① img 自身的真实磁盘路径最可靠（拖入的消息图：data-url = 本地路径 / src = appimg:// 或本地路径）。
    //    必须优先于 data-sticker-path —— 否则消息图被误打标时会把贴纸路径错当成消息图真实路径。
    const dataUrl = String(imgElement.getAttribute('data-url') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(dataUrl)) return ori(dataUrl);
    const src = String(imgElement.getAttribute('src') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(src)) return ori(src);
    // appimg://<urlencoded 本地路径>：拖入的消息图 src 格式
    if (/^appimg:\/\//i.test(src)) {
        try {
            const prefixIdx = src.indexOf('appimg://');
            const raw = prefixIdx >= 0 ? src.slice(prefixIdx + 'appimg://'.length) : src;
            const decoded = decodeURIComponent(raw);
            const candidate = decoded.replace(/\//g, '\\');
            if (/^[a-zA-Z]:\\/.test(candidate)) return ori(candidate);
        } catch { /* ignore */ }
    }
    // ② 我们注入的标记（data: URL 贴纸需要；拖入消息图在 ① 已命中，不会走到这里）
    const direct = String(imgElement.getAttribute('data-sticker-path') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(direct)) return ori(direct);
    const localPath = String(imgElement.getAttribute('data-local-path') || '').trim();
    if (/^[a-zA-Z]:[\\/]/.test(localPath)) return ori(localPath);
    // ③ data: URL 反向索引（贴纸标记丢失时的兜底）
    for (const attr of ['data-url', 'src']) {
        const url = String(imgElement.getAttribute(attr) || '').trim();
        if (url.startsWith('data:')) {
            const mapped = _stickerPathByDataUrl.get(url);
            if (mapped) return ori(mapped);
        }
    }
    return '';
}