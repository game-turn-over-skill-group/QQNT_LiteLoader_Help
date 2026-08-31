// ================================================================
// SVG 图标工厂模块
// 作用：创建纯 path 风格的 SVG 图标、图标按钮，以及绘制原生工具栏
//       入口用的"贴纸"glyph（与 QQ 原生菜单项风格保持一致）。
// ================================================================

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
    const button = document.createElement('button');
    button.type = 'button';
    if (className) {
        button.className = className;
    }
    button.setAttribute('aria-label', label);
    button.title = label;
    button.append(createSvgIcon(iconPaths));
    return button;
}

export { createSvgIcon, createIconButton, applyLocalStickerEntryGlyph };