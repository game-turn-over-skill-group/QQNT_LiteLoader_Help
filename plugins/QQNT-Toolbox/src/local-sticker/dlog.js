// ================================================================
// 调试日志模块
// 作用：dlog(level, ...args) 同时写 console + 内存缓冲（诊断面板可见）
//       + 文件（经桥 appendDebugLog 落盘）。
//   · 开关 _debugLogEnabled：关闭后 dlog 完全静默（console/缓冲/文件都不写）；
//   · 级别 _debugLogLevel：
//       - 'info'  → info/warn/error 全部写入日志文件（排查用）
//       - 'error' → 只把 [ERROR] 写进日志文件（日常用，避免日志过大）
//   二者均可通过 configureDebugLog({ enabled, level }) 在运行时修改
//   （由设置面板"本地贴纸 → 调试日志"开关与级别选择实时驱动）。
// ================================================================

import { getBridge } from './bridge.js';

let _debugLogBuffer = [];
let _debugLogTimer = 0;
let _debugLogSentCount = 0;
let _debugLogEnabled = true;
let _debugLogLevel = 'error'; // 'info' | 'error'
const _warnedKeys = new Set();

/**
 * 运行时更新调试日志配置（由设置面板调用，实时生效）
 * @param {{enabled?: boolean, level?: string}} options
 */
function configureDebugLog(options = {}) {
    if (typeof options.enabled === 'boolean') {
        _debugLogEnabled = options.enabled;
    }
    if (options.level === 'info' || options.level === 'error') {
        _debugLogLevel = options.level;
    }
}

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
        // 调试日志总开关：关闭后直接静默（不写 console / 缓冲 / 文件）
        if (!_debugLogEnabled) {
            return;
        }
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
        // info/warn/error 进入内存缓冲（诊断面板可见）；文件落盘由 _debugLogLevel 控制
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
                    // 级别过滤：'info' 全写；'error' 只写 [ERROR]
                    const sendLines = _debugLogLevel === 'info'
                        ? newLines
                        : newLines.filter(l => l.includes('[ERROR]'));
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

export { dlog, configureDebugLog };