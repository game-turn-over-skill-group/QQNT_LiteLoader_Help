// ================================================================
// 桥接口模块
// 作用：统一从 window.qqnt_toolbox / globalThis.qqnt_toolbox 获取
//       插件桥对象（渲染进程 preload 暴露的全局桥），渲染端所有
//       IPC 调用（读图、缩略图、剪贴板等）都经它转发。
// ================================================================

const getBridge = () => {
    if (typeof window !== 'undefined' && window.qqnt_toolbox) return window.qqnt_toolbox;
    if (typeof globalThis !== 'undefined' && globalThis.qqnt_toolbox) return globalThis.qqnt_toolbox;
    return null;
};

export { getBridge };