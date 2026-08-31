// ================================================================
// 浮动诊断 Tooltip 模块
// 作用：body 级浮动提示条（不受容器裁剪），用于贴纸加载失败诊断等场景。
//   · showFloatTooltip(anchor, text) - 在元素上方显示提示
//   · hideFloatTooltip()             - 隐藏提示
//   · installTooltipDelegation()     - 安装全局委托（.qls-sticker[data-diagnostic] hover）
// 样式类 .qls-tooltip-float 定义在 local-sticker-panel.css（全局注入，与模块位置无关）。
// ================================================================

let _floatTooltipEl = null;

export function showFloatTooltip(anchor, text) {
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

export function hideFloatTooltip() {
    if (_floatTooltipEl) {
        _floatTooltipEl.dataset.visible = 'false';
    }
}

export function installTooltipDelegation() {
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
