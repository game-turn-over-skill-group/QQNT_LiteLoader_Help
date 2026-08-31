// ================================================================
// 图片内存缓存 + 缩略图 + 预览 src 初始化模块
// 作用：
//   1) Blob URL 内存缓存：把 IPC 读到的图片转成 Blob URL 缓存，
//      避免同一张图反复 IPC 读取；容量按物理内存自适应、超预算自动清理。
//   2) 原图预览缓存：与缩略图缓存分离，存原图 blob URL（hover 放大预览、GIF 会动）。
//   3) 缩略图生成：canvas 等比缩放至最长边 256px（不裁切、白底），存磁盘 _thumbnails/。
//   4) initPreviewSrc：预览 <img>/<video> 的 src 异步填充
//      （IPC 缩略图 → blob → 超时降级协议 URL 兜底）。
// ================================================================

import { getBridge } from './bridge.js';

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

// 写入缓存（统一入口：创建 Blob URL + 采样 + 刷新容量上限 + 超限清理），返回创建的 URL
export function cacheBlobForFile(filePath, blob, mime) {
    if (!filePath || !(blob && blob.size > 0)) return null;
    try {
        const url = URL.createObjectURL(blob);
        _blobUrlCache.set(filePath, { url, size: blob.size, mime });
        recordCacheSizeSample(blob.size);
        refreshBlobCacheMax();
        trimBlobCacheIfNeeded();
        trimBlobCacheByBytes();
        return url;
    } catch { return null; }
}

// 失效单张缓存（重载缩略图/文件变化时调用）
export function invalidateBlobCache(filePath) {
    const val = _blobUrlCache.get(filePath);
    if (val?.url) { try { URL.revokeObjectURL(val.url); } catch {} }
    _blobUrlCache.delete(filePath);
}

// 清空全部内存缓存（Blob 缓存 + 原图预览缓存 + 预加载队列）
export function clearBlobCaches() {
    for (const val of _blobUrlCache.values()) {
        try { if (val?.url) URL.revokeObjectURL(val.url); } catch {}
    }
    _blobUrlCache.clear();
    _preloadQueue.length = 0;
    _preloadActive = false;
    for (const url of _previewBlobCache.values()) {
        try { URL.revokeObjectURL(url); } catch {}
    }
    _previewBlobCache.clear();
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
                    const url = cacheBlobForFile(filePath, blob, mime);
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

export function requestBlobPreload(filePath, priority = 0) {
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

export function getCachedBlobUrl(filePath) {
    return _blobUrlCache.get(filePath)?.url || null;
}

// 仅供面板分批渲染的背压判断使用：当前待预加载队列长度
export function getPreloadQueueLength() {
    return _preloadQueue.length;
}

// ============ 原图预览缓存（hover 放大预览用） ============
// 与缩略图缓存（_blobUrlCache）分离：这里存的是原图 blob URL，用于鼠标悬停时显示原图（GIF 会动）
const _previewBlobCache = new Map(); // filePath -> blobUrl
const PREVIEW_BLOB_MAX = 200;

export async function getOriginalPreviewUrl(filePath) {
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

// ============ 缩略图生成与持久化 ============
const _thumbnailGenerateSet = new Set(); // 防止同一文件重复生成缩略图

// 生成缩略图并保存到磁盘缓存。
// 采用「等比缩放、不裁切」方式：保持原图宽高比缩放至最长边 256px，白底填充，
// 避免之前"强行裁成正方形 + 白边描边"导致的图片变形/丑陋问题。
export function generateAndSaveThumbnail(imgElement, originalPath) {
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
            cacheBlobForFile(originalPath, blob, 'image/jpeg');
        }
    } catch { _thumbnailGenerateSet.delete(originalPath); }
    setTimeout(() => _thumbnailGenerateSet.delete(originalPath), 30000);
}

// 用已有的 blob URL（原图）在后台生成磁盘缩略图：
// 覆盖"整组预加载时顺带补缩略图"，让没滚动到的图也有磁盘缓存
export function ensureThumbnailFromBlob(filePath, blobUrl) {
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

export function canvasToBlob(canvas) {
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
// 超时仍未命中 → 降级用原图协议 URL 兜底，但继续轮询等待 blob 就绪，
//      一旦就绪自动切回 blob URL 并清除问号/诊断标记。
//
// 超时时间说明：大分组（如 2900 张）预加载队列 32 并发，处理完需约 10~20 秒，
// 原 5000ms 太短导致中间部分贴纸来不及等 blob 就绪而降级 local://（显示问号）。
// 现改为 15000ms（首次降级） + 继续轮询最多 30000ms（降级后等 blob 修复）。
//
// 并发安全：每个 media 挂 _previewToken 令牌；每次重新初始化（如右击重载）令牌+1，
// 旧 initPreviewSrc 的轮询检测到令牌不匹配就立即退出，避免新旧轮询互相覆盖 src（修复"重载后空气图标"）。
export function initPreviewSrc(media, filePath, originalUrl, thumbUrl) {
    const MAX_WAIT = 15000;        // 首次等待 blob 就绪的上限（原 5000，大分组队列积压需要更久）
    const MAX_FALLBACK_TOTAL = 30000; // 降级后继续等待 blob 的最终总上限（从 start 算起）
    const token = ((media._previewToken || 0) + 1);
    media._previewToken = token;
    const isCurrent = () => media._previewToken === token;
    let waited = 0;
    let fellBack = false;
    // 清除 error/问号状态：当 blob 在降级后抵达时，把贴纸从问号恢复为正常显示
    const clearFailureState = () => {
        try {
            media.removeAttribute('data-load-failed');
            media.removeAttribute('data-load-failed-applied');
            media.removeAttribute('data-src-type');
            media.dataset.loadFailed = '';
            const btn = media.closest?.('.qls-sticker');
            if (btn) {
                btn.removeAttribute('data-error');
                btn.removeAttribute('data-diagnostic');
                btn.removeAttribute('data-sticker-diagnostic');
                // 重新挂载 load 监听：once:true 监听已被首次加载消费，
                // blob 真正加载完成后才标记 loaded（避免图片未加载完就显示空框）
                media.addEventListener('load', () => {
                    try {
                        btn.dataset.loaded = 'true';
                        btn.removeAttribute('data-error');
                    } catch { /* ignore */ }
                }, { once: true });
            }
        } catch { /* ignore */ }
    };
    const tick = () => {
        setTimeout(() => {
            try {
                if (media.dataset.loadFailed === 'permanent') return;
                if (!document.contains(media)) return; // 已被移除
                if (!isCurrent()) return; // 已被新的 initPreviewSrc 取代，退出
                const cached = getCachedBlobUrl(filePath);
                if (cached) {
                    media.dataset.srcType = 'blob';
                    if (media.src !== cached) {
                        media.src = cached;
                        // 如果之前已降级且显示问号，现在自动修复
                        if (fellBack) clearFailureState();
                    }
                    return;
                }
                waited += 120;
                if (!fellBack) {
                    if (waited > MAX_WAIT) {
                        fellBack = true;
                        media.dataset.srcType = 'original';
                        if (media.src !== originalUrl) media.src = originalUrl;
                        // 降级后不 return，继续轮询等 blob 修复
                    }
                } else if (waited > MAX_FALLBACK_TOTAL) {
                    return; // 最终放弃
                }
                tick();
            } catch {
                try {
                    if (!isCurrent()) return;
                    if (!fellBack) {
                        fellBack = true;
                        media.dataset.srcType = 'original';
                        media.src = originalUrl;
                    }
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