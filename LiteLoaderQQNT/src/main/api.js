const path = require("path");
const electron = require("electron");
const store = require("./store.js");

const LiteLoader = Object.create(null);

LiteLoader.plugins = Object.create(null);

LiteLoader.path = Object.create(null);
LiteLoader.path.root = path.dirname(path.dirname(__dirname));
LiteLoader.path.profile = process.env.LITELOADERQQNT_PROFILE ?? (globalThis.qwqnt ?
    path.join(globalThis.qwqnt.framework.paths.data, "LiteLoader") :
    LiteLoader.path.root
);
LiteLoader.path.data = path.join(LiteLoader.path.profile, "data");
LiteLoader.path.plugins = path.join(LiteLoader.path.profile, "plugins");

LiteLoader.package = Object.create(null);
LiteLoader.package.liteloader = require(path.join(LiteLoader.path.root, "package.json"));
LiteLoader.package.qqnt = require(path.join(process.resourcesPath, "app", "package.json"));

LiteLoader.versions = Object.create(null);
LiteLoader.versions.liteloader = LiteLoader.package.liteloader.version;
LiteLoader.versions.qqnt = LiteLoader.package.qqnt.version;
LiteLoader.versions.electron = process.versions.electron;
LiteLoader.versions.node = process.versions.node;
LiteLoader.versions.chrome = process.versions.chrome;

LiteLoader.os = Object.create(null);
LiteLoader.os.platform = process.platform;

LiteLoader.api = Object.create(null);
LiteLoader.api.openExternal = (url) => (electron.shell.openExternal(url), true);
LiteLoader.api.openPath = (path) => (electron.shell.openPath(path), true);

LiteLoader.api.config = Object.create(null);
LiteLoader.api.config.set = store.setPluginConfig;
LiteLoader.api.config.get = store.getPluginConfig;

LiteLoader.api.plugin = Object.create(null);
LiteLoader.api.plugin.install = store.installPlugin;
LiteLoader.api.plugin.delete = store.deletePlugin;
LiteLoader.api.plugin.disable = store.disablePlugin;
LiteLoader.api.plugin.refresh = () => {
    require("./loader.js").loadAllPlugins();
    return JSON.parse(JSON.stringify(LiteLoader.plugins));
};

// 重载插件界面：只刷新"发起调用"的窗口（设置页），重新执行渲染层/preload 注入，不退出登录。
// 注意：不能刷新所有窗口 —— QQ 主聊天窗口被 reload 会导致界面白屏/卡死。
// 渲染层、样式、preload 改动即时生效；
// 主进程 require 的改动需重启 QQ（加载器架构限制，插件 main 的全局 IPC 注册无法安全重复执行）。
let lastReloadSender = null;
LiteLoader.api.plugin.reload = () => {
    const sender = lastReloadSender;
    try {
        if (sender && !sender.isDestroyed?.()) sender.reload();
    } catch { /* ignore */ }
    return true;
};
Object.defineProperty(globalThis, "LiteLoader", {
    get() {
        const stack = new Error().stack.split("\n")[2];
        const allowed = [LiteLoader.path.root, LiteLoader.path.profile];
        return allowed.some((item) => stack.includes(item)) ? LiteLoader : null;
    }
});

electron.ipcMain.on("LiteLoader.LiteLoader.LiteLoader", (event, method, args) => {
    try { lastReloadSender = event.sender; } catch { /* ignore */ }
    event.returnValue = method.length ?
        method.reduce((obj, key) => obj?.[key], LiteLoader)?.(...args) :
        JSON.parse(JSON.stringify(LiteLoader));
});

electron.protocol.registerSchemesAsPrivileged([
    {
        scheme: "local",
        privileges: {
            standard: false,
            allowServiceWorkers: true,
            corsEnabled: false,
            supportFetchAPI: true,
            stream: true,
            bypassCSP: true
        }
    }
]);

electron.app.on("ready", () => {
    const schemes = ["local"];
    const old_schemes = electron.app.commandLine.getSwitchValue("fetch-schemes");
    const new_schemes = [old_schemes, ...schemes].join(",");
    electron.app.commandLine.appendSwitch("fetch-schemes", new_schemes);
});

exports.protocolRegister = (protocol) => {
    if (!protocol.isProtocolRegistered("local")) {
        protocol.handle("local", (req) => {
            const { host, pathname } = new URL(decodeURI(req.url));
            const filepath = path.normalize(pathname.slice(1));
            switch (host) {
                case "root": return electron.net.fetch(`file:///${LiteLoader.path.root}/${filepath}`);
                case "profile": return electron.net.fetch(`file:///${LiteLoader.path.profile}/${filepath}`);
                default: return electron.net.fetch(`file://${host}/${filepath}`);
            }
        });
    }
}