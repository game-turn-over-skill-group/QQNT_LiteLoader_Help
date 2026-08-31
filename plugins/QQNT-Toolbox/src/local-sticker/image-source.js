// ================================================================
// 图片源解析模块
// 作用：从任意 URL / DOM 元素解析图片的磁盘路径与远程 URL。
//   · normalizeImageSrcFromAnyUrl  - 从任意 src 字符串解析（file:/data:/本地路径/远程）
//   · extractImageSourceFromElement - 从元素/祖先/Shadow DOM 反查图片信息
//   · normalizeToOriginal          - 路径 Thumb 段归一成 Ori（原图）
// 纯函数/纯 DOM 解析，不依赖运行时状态，供各功能模块复用。
// ================================================================

import { dlog } from './dlog.js';
import { normalizeThumbToOri } from './path-utils.js';

export function normalizeImageSrcFromAnyUrl(rawSrc) {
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

// 把消息图路径里的 Thumb 段归一化为 Ori（同一图片两个目录，取原图）。
// 直接复用 path-utils 的 normalizeThumbToOri：Thumb→Ori 时同时去掉文件名 _0 后缀
// （QQ 缩略图叫 xxx_0.jpg、原图叫 xxx.jpg，不去后缀拼出的 Ori 路径不存在）。
export function normalizeToOriginal(p) {
    return normalizeThumbToOri(p);
}

export function extractImageSourceFromElement(target) {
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
