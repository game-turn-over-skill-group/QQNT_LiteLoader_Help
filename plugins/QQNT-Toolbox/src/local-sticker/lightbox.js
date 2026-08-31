// ================================================================
// 全屏贴纸查看器（Lightbox）模块
// 作用：双击输入框贴纸 → 全屏查看器，支持 ←/→ 切换、滚轮缩放、
//       点击 1x/2x、R 旋转、0 还原、ESC/点击关闭。
//       DOM 全部内联样式（不依赖 CSS 文件），纯 DOM 实现。
// 设计：createStickerLightbox({ onContextMenu }) 工厂函数返回实例，
//       实例管理自己的状态与 DOM，控制器只负责把右键菜单回调传进来。
//       样式类 .qls-sticker-lightbox 未在 CSS 中定义（全部内联），
//       与模块位置无关。
// ================================================================

import { dlog } from './dlog.js';

export function createStickerLightbox({ onContextMenu } = {}) {
    let element = null;       // 根图层 DOM（null = 未打开）
    let list = [];            // 当前条目 [{ img, path }]
    let selected = 0;
    let zoom = 1;
    let rotation = 0;

    const isOpen = () => !!(element && element.isConnected);
    const contains = (node) => !!(element && node && element.contains(node));

    const applyTransform = img => {
        if (img) {
            img.style.transform = `scale(${zoom}) rotate(${rotation}deg)`;
            img.style.zIndex = '0';
        }
    };

    const render = () => {
        if (!element) return;
        const box = element.querySelector('.qlsb-lightbox-box');
        const meta = element.querySelector('.qlsb-lightbox-meta');
        const hint = element.querySelector('.qlsb-lightbox-hint');
        if (!box) return;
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
        if (meta) meta.textContent = `第 ${selected + 1} / ${list.length} 张${name ? '　·　' + name : ''}`;
        updateHint();
    };

    const updateHint = () => {
        if (!element) return;
        const hint = element.querySelector('.qlsb-lightbox-hint');
        if (hint) {
            // 始终显示当前缩放百分比（QQ 原生查看器滚轮缩放也有此提示）
            hint.textContent = `缩放 ${Math.round(zoom * 100)}% · ←/→ 切换 · 滚轮缩放 · 点击 1x/2x · R 旋转 · 0 还原 · ESC 关闭`;
        }
    };

    const step = delta => {
        if (!list.length) return;
        selected = (selected + delta + list.length) % list.length;
        zoom = 1;
        rotation = 0;
        render();
    };

    const zoomBy = factor => {
        zoom = Math.max(0.25, Math.min(8, zoom * factor));
        if (element) {
            const img = element.querySelector('img');
            if (img) applyTransform(img);
        }
        updateHint();
    };

    const rotateBy = deg => {
        rotation = (rotation + deg) % 360;
        if (element) {
            const img = element.querySelector('img');
            if (img) applyTransform(img);
        }
        updateHint();
    };

    const close = () => {
        if (element) {
            element.remove();
            element = null;
        }
        list = [];
        selected = 0;
        zoom = 1;
        rotation = 0;
    };

    // 键盘处理（查看器打开时屏蔽 QQ 全局快捷键）
    const handleKeydown = event => {
        if (!isOpen()) return;
        const key = event.key;
        if (event.key === 'Escape' || key === 'ArrowLeft' || key === 'ArrowRight' ||
            key === 'ArrowUp' || key === 'ArrowDown' || key === '+' || key === '-' ||
            key === '=' || key === '_' || key === '0' || key === 'r' || key === 'R') {
            event.preventDefault();
            event.stopPropagation();
            event.stopImmediatePropagation?.();
        }
        if (key === 'ArrowRight' || key === 'ArrowDown') { step(1); return; }
        if (key === 'ArrowLeft' || key === 'ArrowUp') { step(-1); return; }
        if (key === '+' || key === '=') { zoomBy(1.25); return; }
        if (key === '-' || key === '_') { zoomBy(0.8); return; }
        if (key === '0') { zoom = 1; rotation = 0; render(); return; }
        if (key === 'r' || key === 'R') { rotateBy(90); return; }
        if (key === 'Escape') { close(); }
    };

    const open = (entries, startIndex) => {
        close();
        list = Array.from(entries);
        selected = Math.max(0, Math.min(startIndex || 0, list.length - 1));
        zoom = 1;
        rotation = 0;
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
        const meta = document.createElement('div');
        meta.className = 'qlsb-lightbox-meta';
        const hint = document.createElement('div');
        hint.className = 'qlsb-lightbox-hint';
        hint.style.cssText = 'color:rgba(255,255,255,.45);font-size:12px;';
        const box = document.createElement('div');
        box.className = 'qlsb-lightbox-box';
        box.style.cssText = 'flex:1 1 auto;min-height:0;overflow:auto;display:grid;place-items:center;position:relative;';
        topbar.append(meta);
        layer.appendChild(topbar);
        layer.appendChild(box);
        const bottombar = document.createElement('div');
        bottombar.style.cssText = 'display:flex;align-items:center;justify-content:center;padding:10px 16px;flex:none;';
        bottombar.appendChild(hint);
        layer.appendChild(bottombar);
        // 子节点已全部挂进 layer 后再渲染首屏（render 通过 element.querySelector 找 box/meta/hint）
        element = layer;
        render();
        layer.addEventListener('click', close);
        // 左击单机：点击图片可视区域外（box 空白区/滚动条区）→ 快速关闭；
        // 点击图片本身由图片自己的 click 处理（stopPropagation + 1x/2x 切换），不会冒泡到这里
        box.addEventListener('click', e => {
            const img = box.querySelector('img');
            if (img) {
                const rect = img.getBoundingClientRect();
                const inside = e.clientX >= rect.left && e.clientX <= rect.right
                    && e.clientY >= rect.top && e.clientY <= rect.bottom;
                if (inside) {
                    e.stopPropagation();
                    return;
                }
            }
            close();
        });
        layer.addEventListener('wheel', e => {
            e.preventDefault();
            // 贴合 QQ 图片查看器习惯：滚轮直接缩放，←/→ 换上一张/下一张（Ctrl 不再区分）
            zoomBy(e.deltaY > 0 ? 0.9 : 1.1);
        }, { passive: false });
        // 查看器内右键：弹自己的菜单（复制 / 另存为 / 添加到贴纸，无批量选图）
        layer.addEventListener('contextmenu', (e) => {
            e.preventDefault();
            e.stopPropagation();
            e.stopImmediatePropagation?.();
            const entry = list[selected];
            if (entry && typeof onContextMenu === 'function') {
                onContextMenu(e.clientX, e.clientY, entry);
            }
        });
        document.body.appendChild(layer);
        element = layer;
        dlog('info', '[VIEWER-DEBUG] 🖼️ 打开本地贴纸查看器:', {
            count: list.length,
            index: selected,
            hit: list[selected] ? String(list[selected].path).split(/[\\/]/).pop() : '',
            files: list.map(e => String(e.path).split(/[\\/]/).pop())
        });
    };

    return {
        open,
        close,
        step,
        zoomBy,
        rotateBy,
        reset: () => { zoom = 1; rotation = 0; render(); },
        handleKeydown,
        isOpen,
        contains
    };
}
