const path = require("path");
const fs = require("fs");
const electron = require("electron");
const default_config = require("../common/static/config.json");

const AdmZip = (() => {
    const major_node = path.join(process.resourcesPath, "./app/major.node");
    require(major_node).load("internal_admzip", module);
    return module.exports.admZip.default;
})();

function showErrorDialog(title, message) {
    const showDialog = () => electron.dialog.showMessageBox(null, {
        type: "error",
        title: "LiteLoaderQQNT",
        message: `${title}\n${message}`
    });
    electron.app.isReady() ? showDialog() : electron.app.once("ready", showDialog);
}

function getDestPath(manifest_text) {
    const { slug } = JSON.parse(manifest_text);
    let dest_path = path.join(LiteLoader.path.plugins, slug);
    if (slug in LiteLoader.plugins) LiteLoader.api.plugin.delete(slug, [true, true], false);
    if (fs.existsSync(dest_path)) dest_path += `_${Date.now()}`;
    return dest_path;
}

exports.installPlugin = (plugin_path) => {
    const extname = path.extname(plugin_path);
    const basename = path.basename(plugin_path);
    const dirname = path.dirname(plugin_path);
    try {
        let manifest_text;
        if (extname.toLowerCase() == ".zip") {
            const plugin_zip = new AdmZip(plugin_path);
            const manifest_entry = plugin_zip.getEntry("manifest.json");
            manifest_text = plugin_zip.readAsText(manifest_entry);
            plugin_zip.extractAllTo(getDestPath(manifest_text));
        }
        else if (basename.toLowerCase() == "manifest.json") {
            manifest_text = fs.readFileSync(plugin_path, "utf-8");
            fs.cpSync(dirname, getDestPath(manifest_text), { recursive: true });
        }
        else return false;
        // 新安装的插件默认停用：需在「管理」中手动启用（下次启动生效），避免安装即加载
        const { slug, dependencies } = JSON.parse(manifest_text);
        if (slug) {
            const config = LiteLoader.api.config.get("LiteLoader", default_config);
            if (!config.disabled_plugins.includes(slug)) config.disabled_plugins.push(slug);
            LiteLoader.api.config.set("LiteLoader", config);
        }
        // 依赖检查：缺少依赖时给出提示（如 lite-tools 依赖 ipc_interceptor）
        const missing = (dependencies ?? []).filter(dep => !fs.existsSync(path.join(LiteLoader.path.plugins, dep, "manifest.json")));
        if (missing.length) showErrorDialog("缺少依赖", `「${slug}」依赖以下插件，请先安装再启用：\n${missing.join("、")}`);
        return true;
    }
    catch (err) { showErrorDialog("安装插件时报错，请检查并手动安装", err.message); }
    return false;
}

exports.deletePlugin = (slug, [self, data], now) => {
    const config = LiteLoader.api.config.get("LiteLoader", default_config);
    const recorded = config.deleting_plugins[slug] ?? {};
    const paths = {
        self: LiteLoader.plugins[slug]?.path?.plugin ?? recorded.self ?? null,
        data: LiteLoader.plugins[slug]?.path?.data ?? recorded.data ?? null
    };
    if (now) {
        // 注意：此函数通过 LiteLoader 同步 IPC（sendSync + event.returnValue）返回，
        // 不能是 async（Promise 无法序列化会导致设置页卡死）。
        // 回收站操作改为后台异步执行（fire-and-forget），失败时降级为永久删除。
        const targets = [];
        if (self && paths.self) targets.push(paths.self);
        if (data && paths.data) targets.push(paths.data);
        for (const target of targets) {
            // 先同步把目录改名为临时名（立即从原路径消失，随后 refresh() 重扫磁盘就扫不到该插件，避免"卸载后列表残留"）
            const temp = `${target}.trash-${Date.now()}`;
            try {
                fs.renameSync(target, temp);
            } catch {
                // 改名失败（目标已不存在等）：直接尝试删除
                try { fs.rmSync(target, { recursive: true, force: true }); } catch { /* ignore */ }
                continue;
            }
            // 异步移入回收站（可恢复），失败时降级为永久删除
            try {
                if (typeof electron.shell.trashItem === "function") {
                    electron.shell.trashItem(temp).catch(() => {
                        try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ }
                    });
                } else {
                    fs.rmSync(temp, { recursive: true, force: true });
                }
            } catch {
                try { fs.rmSync(temp, { recursive: true, force: true }); } catch { /* ignore */ }
            }
        }
        delete config.deleting_plugins[slug];
    } else {
        config.deleting_plugins[slug] = {
            self: self ? paths.self : null,
            data: data ? paths.data : null
        };
        if (!(self || data)) delete config.deleting_plugins[slug];
    }
    LiteLoader.api.config.set("LiteLoader", config);
}

exports.disablePlugin = (slug, disabled) => {
    const config = LiteLoader.api.config.get("LiteLoader", default_config);
    config.disabled_plugins = disabled ?
        config.disabled_plugins.filter(item => item != slug) :
        config.disabled_plugins.concat(slug);
    LiteLoader.api.config.set("LiteLoader", config);
}

exports.setPluginConfig = (slug, config) => {
    try {
        const config_path = path.join(LiteLoader.path.data, slug, "config.json");
        fs.mkdirSync(path.dirname(config_path), { recursive: true });
        fs.writeFileSync(config_path, JSON.stringify(config, null, 4), "utf-8");
        return true;
    }
    catch { return false; }
}

exports.getPluginConfig = (slug, config) => {
    try {
        const config_path = path.join(LiteLoader.path.data, slug, "config.json");
        if (fs.existsSync(config_path)) {
            const content = fs.readFileSync(config_path, "utf-8");
            return Object.assign({}, config, JSON.parse(content));
        }
        else {
            exports.setConfig(slug, config);
            return Object.assign({}, config, {});
        }
    }
    catch { return config; }
}

exports.scanPluginDirectory = () => {
    const pluginsDir = LiteLoader.path.plugins;
    fs.mkdirSync(pluginsDir, { recursive: true });
    return fs.readdirSync(pluginsDir, { withFileTypes: true })
        .map(dirent => path.join(pluginsDir, dirent.name, "manifest.json"))
        .filter(manifest => fs.existsSync(manifest))
        .map(manifest => ({
            path: path.dirname(manifest),
            manifest: JSON.parse(fs.readFileSync(manifest, "utf-8"))
        }));
}
