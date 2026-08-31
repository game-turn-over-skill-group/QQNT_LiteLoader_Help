'use strict';

// Sticker pack conventions are adapted from xiyuesaves/lite-tools (AGPL-3.0-only).

const fs = require('fs').promises;
const path = require('path');

const SUPPORTED_STICKER_EXTENSIONS = new Set([
    '.png', '.jpg', '.jpeg', '.gif', '.webp', '.webm',
    '.bmp', '.apng', '.tif', '.tiff'
]);
const LOCAL_STICKER_ENTRY_MODES = new Set(['contextmenu', 'replace', 'separate']);
const LOCAL_STICKER_DIRECT_SEND_MODES = new Set(['alt', 'click']);
const RECENT_STICKERS_FILE = 'recentStickers.json';
const MAX_ACCOUNT_PATHS = 64;
const DEFAULT_LOCAL_STICKER_CONFIG = Object.freeze({
    enabled: false,
    path: '',
    accountPaths: {},
    entryMode: 'contextmenu',
    iconOnLeft: false,
    stickersPerRow: 6,
    panelWidth: 350,
    panelHeight: 420,
    sendAsImage: false,
    directSendMode: 'alt',
    recentEnabled: true,
    recentRows: 2,
    alwaysShowReloadOption: false,
    suggestionEnabled: true,
    viewerEnabled: false,
    msgBatchSelectEnabled: true,
    ensureOriginalOnCopy: true,
    telegramBotToken: '',
    ffmpegPath: '',
    tgsToGifPath: ''
});
const DEFAULT_SCAN_LIMITS = Object.freeze({
    maxDepth: 8,
    maxDirectories: 4096,
    maxPacks: 1024,
    maxStickers: 200000,
    // 1000+ 贴纸的 sticker.json 可能超过 64KB（每条约 50-80 字节）
    // 增大到 4MB 确保大文件夹的排序/备注信息不会被截断
    maxMetadataBytes: 4 * 1024 * 1024
});

function clampInteger(value, minimum, maximum, fallback) {
    const number = Math.trunc(Number(value));
    return Number.isFinite(number)
        ? Math.min(maximum, Math.max(minimum, number))
        : fallback;
}

function normalizeLocalStickerConfig(value, options = {}) {
    const source = value && typeof value === 'object' ? value : {};
    const configuredPath = String(source.path || '').trim();
    const accountPaths = {};
    const sourceAccountPaths = source.accountPaths &&
        typeof source.accountPaths === 'object' &&
        !Array.isArray(source.accountPaths)
        ? source.accountPaths
        : {};
    for (const [uin, accountPath] of Object.entries(sourceAccountPaths)) {
        const normalizedUin = String(uin || '').trim();
        const normalizedAccountPath = String(accountPath || '').trim().slice(0, 4096);
        if (normalizedUin && normalizedAccountPath && Object.keys(accountPaths).length < MAX_ACCOUNT_PATHS) {
            accountPaths[normalizedUin] = normalizedAccountPath;
        }
    }
    return {
        enabled: source.enabled === true,
        path: (configuredPath || String(options.defaultPath || '').trim()).slice(0, 4096),
        accountPaths,
        entryMode: LOCAL_STICKER_ENTRY_MODES.has(source.entryMode)
            ? source.entryMode
            : DEFAULT_LOCAL_STICKER_CONFIG.entryMode,
        iconOnLeft: source.iconOnLeft === true,
        stickersPerRow: clampInteger(source.stickersPerRow, 3, 10, DEFAULT_LOCAL_STICKER_CONFIG.stickersPerRow),
        panelWidth: clampInteger(source.panelWidth, 280, 520, DEFAULT_LOCAL_STICKER_CONFIG.panelWidth),
        panelHeight: clampInteger(source.panelHeight, 260, 640, DEFAULT_LOCAL_STICKER_CONFIG.panelHeight),
        sendAsImage: source.sendAsImage === true,
        directSendMode: LOCAL_STICKER_DIRECT_SEND_MODES.has(source.directSendMode)
            ? source.directSendMode
            : DEFAULT_LOCAL_STICKER_CONFIG.directSendMode,
        recentEnabled: source.recentEnabled !== false,
        recentRows: clampInteger(source.recentRows, 1, 6, DEFAULT_LOCAL_STICKER_CONFIG.recentRows),
        alwaysShowReloadOption: source.alwaysShowReloadOption === true,
        suggestionEnabled: source.suggestionEnabled !== false,
        viewerEnabled: source.viewerEnabled === true,
        msgBatchSelectEnabled: source.msgBatchSelectEnabled !== false,
        ensureOriginalOnCopy: source.ensureOriginalOnCopy !== false,
        telegramBotToken: String(source.telegramBotToken || '').trim().slice(0, 256),
        ffmpegPath: String(source.ffmpegPath || '').trim().slice(0, 4096),
        tgsToGifPath: String(source.tgsToGifPath || '').trim().slice(0, 4096),
        // 调试日志配置（透传，renderer 侧实时控制 dlog）
        debugLogEnabled: source.debugLogEnabled !== false,
        debugLogLevel: source.debugLogLevel === 'info' ? 'info' : 'error'
    };
}

function isPathInside(rootPath, candidatePath) {
    const root = path.resolve(String(rootPath || ''));
    const candidate = path.resolve(String(candidatePath || ''));
    const relative = path.relative(root, candidate);
    return relative === '' || (
        relative !== '..' &&
        !relative.startsWith(`..${path.sep}`) &&
        !path.isAbsolute(relative)
    );
}

function normalizePathKey(filePath) {
    const normalized = path.normalize(String(filePath || ''));
    return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function isSupportedStickerPath(filePath) {
    const fileName = String(filePath || '');
    // 排除缩略图缓存文件
    if (fileName.endsWith('.thumb.jpg') || fileName.endsWith('.thumb.png')) return false;
    return SUPPORTED_STICKER_EXTENSIONS.has(path.extname(fileName).toLowerCase());
}

async function collectStickersRecursively(directory, remaining, maxDepth) {
    const results = [];
    const seen = new Set();
    const stack = [{ directory, depth: 0 }];
    while (stack.length && results.length < remaining) {
        const current = stack.pop();
        if (current.depth > maxDepth) continue;
        let entries;
        try {
            entries = await fs.readdir(current.directory, { withFileTypes: true });
        } catch {
            continue;
        }
        const dirs = [];
        for (const entry of entries) {
            const entryPath = path.join(current.directory, entry.name);
            const key = normalizePathKey(entryPath);
            if (seen.has(key)) continue;
            seen.add(key);
            if ((entry.isFile() || entry.isSymbolicLink()) && isSupportedStickerPath(entry.name)) {
                try {
                    const stat = await fs.stat(entryPath).catch(() => null);
                    if (!stat || (stat.isFile && !stat.isFile())) {
                        // Sometimes symlinks to dirs report as symbolic links in readdir.
                    }
                    if (stat && (stat.isFile() || stat.isSymbolicLink())) {
                        results.push({
                            label: path.basename(entry.name, path.extname(entry.name)).slice(0, 160),
                            path: entryPath
                        });
                    }
                } catch { /* ignore */ }
            } else if (entry.isDirectory() || entry.isSymbolicLink()) {
                try {
                    const stat = await fs.stat(entryPath).catch(() => null);
                    if (stat && stat.isDirectory()) {
                        // 跳过缩略图缓存目录
                        if (entry.name === '_thumbnails') continue;
                        dirs.push(entryPath);
                    }
                } catch { /* ignore */ }
            }
        }
        for (let i = dirs.length - 1; i >= 0; i -= 1) {
            stack.push({ directory: dirs[i], depth: current.depth + 1 });
        }
    }
    return results.slice(0, remaining);
}

async function readBoundedJson(filePath, maxBytes) {
    try {
        const stat = await fs.stat(filePath);
        if (!stat.isFile() || stat.size <= 0 || stat.size > maxBytes) {
            return null;
        }
        return JSON.parse(await fs.readFile(filePath, 'utf8'));
    } catch {
        return null;
    }
}

function normalizePackMetadata(value, fallbackLabel) {
    const source = value && typeof value === 'object' && !Array.isArray(value) ? value : {};
    const label = String(source.label || '').trim().slice(0, 80) || fallbackLabel;
    const stickerOrder = [];
    const stickerLabels = new Map();
    const seenNames = new Set();
    for (const entry of Array.isArray(source.stickers) ? source.stickers : []) {
        const entryName = typeof entry === 'string'
            ? String(entry).trim()
            : String(entry?.name || '').trim();
        if (!entryName || seenNames.has(normalizePathKey(entryName))) {
            continue;
        }
        seenNames.add(normalizePathKey(entryName));
        stickerOrder.push(entryName);
        const entryLabel = typeof entry === 'object' && entry
            ? String(entry.label || '').trim().slice(0, 80)
            : '';
        if (entryLabel) {
            stickerLabels.set(normalizePathKey(entryName), entryLabel);
        }
    }
    return {
        label,
        index: clampInteger(source.index, -10000, 10000, 0),
        icon: String(source.icon || '').trim().slice(0, 260),
        stickerOrder,
        stickerLabels
    };
}

function compareLabels(left, right) {
    return String(left || '').localeCompare(String(right || ''), 'zh-CN', {
        numeric: true,
        sensitivity: 'base'
    });
}

async function scanLocalStickerPacks(rootPath, options = {}) {
    const limits = {
        ...DEFAULT_SCAN_LIMITS,
        ...(options && typeof options === 'object' ? options : {})
    };
    const configuredRoot = String(rootPath || '').trim();
    if (!configuredRoot) {
        return { status: 'failed', msg: '请选择本地贴纸目录' };
    }

    let root;
    try {
        root = await fs.realpath(path.resolve(configuredRoot));
        const stat = await fs.stat(root);
        if (!stat.isDirectory()) {
            return { status: 'failed', msg: '本地贴纸目录无效' };
        }
    } catch {
        return { status: 'failed', msg: '本地贴纸目录不存在或无法访问' };
    }

    const queue = [{ directory: root, depth: 0 }];
    const packs = [];
    const addedPackDirs = new Set();
    const candidatesWithoutDirectStickers = [];
    let visitedDirectories = 0;
    let stickerCount = 0;

    async function normalizeAndAppendPack(dirPath, stickers) {
        if (!Array.isArray(stickers) || !stickers.length) return false;
        if (packs.length >= limits.maxPacks) return false;
        const relativeName = path.relative(root, dirPath);
        const fallbackLabel = relativeName || path.basename(root) || '本地贴纸';
        let rawMetadata = null;
        try {
            rawMetadata = await readBoundedJson(path.join(dirPath, 'sticker.json'), limits.maxMetadataBytes);
        } catch {
            rawMetadata = null;
        }
        const metadata = normalizePackMetadata(rawMetadata, fallbackLabel);
        const stickerByKey = new Map(stickers.map(sticker => [
            normalizePathKey(path.basename(sticker.path)),
            sticker
        ]));
        const orderedStickers = [];
        const seenKeys = new Set();
        const staleEntries = []; // 手动删除后 sticker.json 里残留的条目（磁盘已不存在）
        for (const entryName of metadata.stickerOrder) {
            const key = normalizePathKey(entryName);
            const sticker = stickerByKey.get(key);
            if (!sticker || seenKeys.has(key)) {
                // metadata 引用了磁盘上不存在的文件 → 记录为残留，稍后自愈清理
                if (!seenKeys.has(key) && entryName && typeof entryName === 'string') {
                    staleEntries.push(entryName);
                }
                continue;
            }
            seenKeys.add(key);
            const label = metadata.stickerLabels.get(key);
            orderedStickers.push(label ? { ...sticker, label } : sticker);
        }
        // 自愈：sticker.json 里有、但磁盘文件已被手动删除的条目 → 从 metadata 移除并回写，
        // 避免"手动删文件后，右键添加/刷新仍引用到已删文件"的脏数据残留。
        if (staleEntries.length) {
            try {
                const metaPath = path.join(dirPath, 'sticker.json');
                const currentMeta = await readBoundedJson(metaPath, limits.maxMetadataBytes);
                if (currentMeta && typeof currentMeta === 'object' && !Array.isArray(currentMeta)) {
                    const staleKeys = new Set(staleEntries.map(e => normalizePathKey(e)));
                    const newStickers = (Array.isArray(currentMeta.stickers) ? currentMeta.stickers : [])
                        .filter(entry => {
                            const name = typeof entry === 'string'
                                ? String(entry).trim()
                                : String(entry?.name || '').trim();
                            return name && !staleKeys.has(normalizePathKey(name));
                        });
                    await writeJsonAtomic(metaPath, {
                        ...currentMeta,
                        stickers: newStickers
                    });
                }
            } catch { /* 自愈失败不影响扫描结果 */ }
        }
        for (const sticker of stickers) {
            const key = normalizePathKey(path.basename(sticker.path));
            if (!seenKeys.has(key)) {
                seenKeys.add(key);
                const label = metadata.stickerLabels.get(key);
                orderedStickers.push(label ? { ...sticker, label } : sticker);
            }
        }
        let icon = orderedStickers[0]?.path || '';
        if (metadata.icon) {
            const iconPath = path.resolve(dirPath, metadata.icon);
            icon = stickerByKey.get(normalizePathKey(path.basename(iconPath)))?.path || icon;
        }
        packs.push({
            label: metadata.label,
            icon,
            index: metadata.index,
            dirPath,
            stickers: orderedStickers
        });
        addedPackDirs.add(dirPath);
        stickerCount += orderedStickers.length;
        return true;
    }

    while (queue.length && visitedDirectories < limits.maxDirectories) {
        const current = queue.shift();
        visitedDirectories += 1;
        let entries;
        try {
            entries = await fs.readdir(current.directory, { withFileTypes: true });
        } catch {
            continue;
        }
        entries.sort((left, right) => compareLabels(left.name, right.name));

        const hasSubDirs = entries.some(e => e.isDirectory() || e.isSymbolicLink());

        if (current.depth < limits.maxDepth) {
            for (const entry of entries) {
                if (queue.length + visitedDirectories >= limits.maxDirectories) break;
                if (entry.isDirectory()) {
                    queue.push({
                        directory: path.join(current.directory, entry.name),
                        depth: current.depth + 1
                    });
                } else if (entry.isSymbolicLink()) {
                    try {
                        const resolved = await fs.stat(path.join(current.directory, entry.name)).catch(() => null);
                        if (resolved && resolved.isDirectory()) {
                            queue.push({
                                directory: path.join(current.directory, entry.name),
                                depth: current.depth + 1
                            });
                        }
                    } catch { /* ignore */ }
                }
            }
        }

        if (packs.length >= limits.maxPacks) {
            continue;
        }

        const stickerEntries = entries.filter(entry => {
            if (isSupportedStickerPath(entry.name)) {
                if (entry.isFile()) return true;
                if (entry.isSymbolicLink()) {
                    // We'll verify below when building stickers list
                    return true;
                }
            }
            return false;
        });

        if (!stickerEntries.length) {
            if (hasSubDirs && current.directory !== root && current.depth <= 2) {
                candidatesWithoutDirectStickers.push(current.directory);
            }
            continue;
        }

        // 全局贴纸上限到达后不再加新贴纸（但仍继续扫描 pack，pack 若有老 sticker 不影响）
        if (stickerCount >= limits.maxStickers) {
            if (hasSubDirs && current.directory !== root && current.depth <= 2) {
                candidatesWithoutDirectStickers.push(current.directory);
            }
            continue;
        }
        const remaining = Math.max(0, limits.maxStickers - stickerCount);
        const stickers = [];
        for (const entry of stickerEntries.slice(0, remaining)) {
            const filePath = path.join(current.directory, entry.name);
            try {
                if (entry.isSymbolicLink()) {
                    const stat = await fs.stat(filePath).catch(() => null);
                    if (!stat || !stat.isFile()) continue;
                }
            } catch {
                continue;
            }
            stickers.push({
                label: path.basename(entry.name, path.extname(entry.name)).slice(0, 160),
                path: filePath
            });
        }
        if (!stickers.length) {
            if (hasSubDirs && current.directory !== root && current.depth <= 2) {
                candidatesWithoutDirectStickers.push(current.directory);
            }
            continue;
        }
        await normalizeAndAppendPack(current.directory, stickers);
    }

    // Fallback: 对没有直接贴纸但有子目录的候选（depth<=2 避免大目录全递归），
    // 尝试递归收集该目录下所有贴纸，合并成一个"总包"呈现。
    if (candidatesWithoutDirectStickers.length && packs.length < limits.maxPacks && stickerCount < limits.maxStickers) {
        for (const candidate of candidatesWithoutDirectStickers) {
            if (addedPackDirs.has(candidate)) continue;
            if (packs.length >= limits.maxPacks || stickerCount >= limits.maxStickers) break;
            // 避免候选里出现已添加包的父目录（防止贴纸重复）
            if ([...addedPackDirs].some(added => added.startsWith(candidate))) continue;
            const remaining = Math.max(0, limits.maxStickers - stickerCount);
            const found = await collectStickersRecursively(candidate, remaining, limits.maxDepth);
            if (found.length) await normalizeAndAppendPack(candidate, found);
        }
    }

    packs.sort((left, right) =>
        left.index - right.index || compareLabels(left.label, right.label)
    );
    return packs.length
        ? { status: 'success', rootPath: root, stickerPacks: packs }
        : { status: 'failed', rootPath: root, msg: '目录中没有可用贴纸' };
}

function getRecentStickerFilePath(rootPath) {
    return path.join(path.resolve(String(rootPath || '')), RECENT_STICKERS_FILE);
}

async function readRecentStickerPaths(rootPath, limit = 256) {
    const data = await readBoundedJson(getRecentStickerFilePath(rootPath), 512 * 1024);
    if (!Array.isArray(data)) {
        return [];
    }
    const paths = [];
    const seen = new Set();
    for (const item of data) {
        const filePath = String(typeof item === 'string' ? item : item?.path || '').trim();
        const key = normalizePathKey(filePath);
        if (!filePath || seen.has(key)) {
            continue;
        }
        seen.add(key);
        paths.push(filePath);
        if (paths.length >= limit) {
            break;
        }
    }
    return paths;
}

function getStickerMap(packs) {
    const result = new Map();
    for (const pack of Array.isArray(packs) ? packs : []) {
        for (const sticker of Array.isArray(pack?.stickers) ? pack.stickers : []) {
            if (sticker?.path) {
                result.set(normalizePathKey(sticker.path), sticker);
            }
        }
    }
    return result;
}

function buildLocalStickerStore(scanResult, recentPaths, configValue) {
    if (scanResult?.status !== 'success') {
        return {
            status: 'failed',
            msg: String(scanResult?.msg || '本地贴纸加载失败')
        };
    }
    const config = normalizeLocalStickerConfig(configValue);
    const stickerPacks = scanResult.stickerPacks.map(pack => ({
        ...pack,
        stickers: pack.stickers.map(sticker => ({ ...sticker }))
    }));
    if (config.recentEnabled) {
        const stickerMap = getStickerMap(stickerPacks);
        const recent = [];
        const seen = new Set();
        const maximum = config.stickersPerRow * config.recentRows;
        for (const filePath of Array.isArray(recentPaths) ? recentPaths : []) {
            const key = normalizePathKey(filePath);
            const sticker = stickerMap.get(key);
            if (!sticker || seen.has(key)) {
                continue;
            }
            seen.add(key);
            recent.push({ ...sticker });
            if (recent.length >= maximum) {
                break;
            }
        }
        if (recent.length) {
            stickerPacks.unshift({
                label: '最近使用',
                icon: recent[0].path,
                index: -1,
                dirPath: '',
                recent: true,
                stickers: recent
            });
        }
    }
    return {
        status: 'success',
        rootPath: scanResult.rootPath,
        stickerPacks
    };
}

async function resolveLocalStickerPath(rootPath, candidatePath) {
    const root = String(rootPath || '').trim();
    const candidate = String(candidatePath || '').trim();
    if (!root || !candidate || !isSupportedStickerPath(candidate)) {
        return '';
    }
    try {
        const [realRoot, realCandidate] = await Promise.all([
            fs.realpath(path.resolve(root)),
            fs.realpath(path.resolve(candidate))
        ]);
        if (!isPathInside(realRoot, realCandidate)) {
            return '';
        }
        const stat = await fs.stat(realCandidate);
        return stat.isFile() ? realCandidate : '';
    } catch {
        return '';
    }
}

async function writeRecentStickerPaths(rootPath, stickerPaths) {
    const targetPath = getRecentStickerFilePath(rootPath);
    const temporaryPath = path.join(
        path.dirname(targetPath),
        `.qqnt-toolbox-recent-${process.pid}-${Date.now()}.tmp`
    );
    const payload = stickerPaths.map(filePath => ({
        label: path.basename(filePath, path.extname(filePath)),
        path: filePath
    }));
    try {
        await fs.mkdir(path.dirname(targetPath), { recursive: true });
    } catch (error) {
        return { ok: false, reason: 'mkdir-failed', detail: error?.message || String(error), targetPath };
    }
    try {
        await fs.writeFile(temporaryPath, JSON.stringify(payload, null, 2), 'utf8');
        try {
            await fs.rename(temporaryPath, targetPath);
        } catch {
            await fs.unlink(targetPath).catch(() => {});
            await fs.rename(temporaryPath, targetPath);
        }
        return { ok: true, targetPath };
    } catch (error) {
        await fs.unlink(temporaryPath).catch(() => {});
        return {
            ok: false,
            reason: 'write-failed',
            detail: error?.message || String(error),
            targetPath,
            code: error?.code || undefined
        };
    }
}

async function rememberRecentSticker(rootPath, candidatePath, maximum = 60) {
    const stickerPath = await resolveLocalStickerPath(rootPath, candidatePath);
    if (!stickerPath) {
        return { ok: false, reason: 'invalid-sticker-path' };
    }
    const current = await readRecentStickerPaths(rootPath);
    const stickerKey = normalizePathKey(stickerPath);
    const next = [
        stickerPath,
        ...current.filter(filePath => normalizePathKey(filePath) !== stickerKey)
    ].slice(0, clampInteger(maximum, 1, 256, 60));
    return await writeRecentStickerPaths(rootPath, next)
        .then(result => result.ok
            ? { ok: true, paths: next }
            : { ok: false, reason: result.reason || 'recent-history-write-failed', detail: result.detail, code: result.code, paths: next });
}

// 删除到回收站（优先）：走 Electron shell.trashItem，文件/文件夹都能进回收站；
// 环境无 electron（如独立测试）或回收站失败时回退永久删除，保证删除一定成功。
// 返回 true 表示目标已被删除（无论进回收站还是永久删除），false 表示删除失败。
async function trashPath(targetPath) {
    try {
        const electron = require('electron');
        if (electron && typeof electron.shell?.trashItem === 'function') {
            await electron.shell.trashItem(targetPath);
            return true;
        }
    } catch { /* 回退永久删除 */ }
    try {
        const stat = await fs.lstat(targetPath);
        if (stat.isDirectory()) {
            await fs.rm(targetPath, { recursive: true, force: true });
        } else {
            await fs.unlink(targetPath);
        }
        return true;
    } catch {
        return false;
    }
}

async function deleteLocalSticker(rootPath, candidatePath) {
    const configuredRoot = String(rootPath || '').trim();
    const candidate = String(candidatePath || '').trim();
    if (!configuredRoot || !candidate || !isSupportedStickerPath(candidate)) {
        return { ok: false, reason: 'invalid-sticker-path' };
    }
    let root;
    let filePath;
    try {
        root = await fs.realpath(path.resolve(configuredRoot));
        const absoluteCandidate = path.resolve(candidate);
        const stat = await fs.lstat(absoluteCandidate);
        if (!stat.isFile() || stat.isSymbolicLink()) {
            return { ok: false, reason: 'invalid-sticker-path' };
        }
        filePath = await fs.realpath(absoluteCandidate);
        if (!isPathInside(root, filePath)) {
            return { ok: false, reason: 'invalid-sticker-path' };
        }
        await trashPath(absoluteCandidate);
    } catch {
        return { ok: false, reason: 'delete-failed' };
    }

    const current = await readRecentStickerPaths(root);
    const deletedKey = normalizePathKey(filePath);
    const next = current.filter(value => normalizePathKey(value) !== deletedKey);
    if (next.length !== current.length) {
        await writeRecentStickerPaths(root, next);
    }
    return { ok: true };
}

async function deleteLocalStickerPack(rootPath, candidatePackPath) {
    const configuredRoot = String(rootPath || '').trim();
    const candidate = String(candidatePackPath || '').trim();
    if (!configuredRoot || !candidate) {
        return { ok: false, reason: 'invalid-sticker-pack' };
    }
    const scanResult = await scanLocalStickerPacks(configuredRoot);
    if (scanResult.status !== 'success') {
        return { ok: false, reason: 'invalid-sticker-pack' };
    }
    const packKey = normalizePathKey(path.resolve(candidate));
    const pack = scanResult.stickerPacks.find(value => normalizePathKey(value.dirPath) === packKey);
    if (!pack || !isPathInside(scanResult.rootPath, pack.dirPath)) {
        return { ok: false, reason: 'invalid-sticker-pack' };
    }

    const deletedPaths = [];
    let deletionFailed = false;
    // 优先：整个分组文件夹进回收站（一次操作，保留缩略图缓存等，可恢复）
    // 仅当文件夹不是根目录本身时才走回收站
    if (normalizePathKey(pack.dirPath) !== normalizePathKey(scanResult.rootPath)) {
        // 删除前先收集贴纸绝对路径用于清理 recent（进回收站后 fs.stat 会失败）
        for (const sticker of pack.stickers) {
            const stickerPath = await resolveLocalStickerPath(scanResult.rootPath, sticker.path);
            if (stickerPath) deletedPaths.push(stickerPath);
        }
        const trashed = await trashPath(pack.dirPath);
        if (!trashed) {
            deletionFailed = true;
        }
    } else {
        // 分组目录就是根目录（防御）：回退逐个永久删除
        try {
            for (const sticker of pack.stickers) {
                const stickerPath = await resolveLocalStickerPath(scanResult.rootPath, sticker.path);
                if (!stickerPath || path.dirname(stickerPath) !== pack.dirPath) {
                    throw new Error('invalid sticker path');
                }
                await fs.unlink(stickerPath);
                deletedPaths.push(stickerPath);
            }
            const metadataPath = path.join(pack.dirPath, 'sticker.json');
            try {
                const metadataStat = await fs.lstat(metadataPath);
                if (metadataStat.isFile() && !metadataStat.isSymbolicLink()) {
                    await fs.unlink(metadataPath);
                }
            } catch (error) {
                if (error?.code !== 'ENOENT') {
                    throw error;
                }
            }
            if (normalizePathKey(pack.dirPath) !== normalizePathKey(scanResult.rootPath)) {
                await fs.rmdir(pack.dirPath).catch(() => {});
            }
        } catch {
            deletionFailed = true;
        }
    }

    const deletedKeys = new Set(deletedPaths.map(normalizePathKey));
    const recent = await readRecentStickerPaths(scanResult.rootPath);
    const nextRecent = recent.filter(value => !deletedKeys.has(normalizePathKey(value)));
    if (nextRecent.length !== recent.length) {
        await writeRecentStickerPaths(scanResult.rootPath, nextRecent);
    }
    return deletionFailed
        ? { ok: false, reason: 'delete-failed', deleted: deletedPaths.length }
        : { ok: true, deleted: deletedPaths.length };
}

async function writeJsonAtomic(filePath, value) {
    const temporaryPath = path.join(
        path.dirname(filePath),
        `.qqnt-toolbox-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`
    );
    try {
        await fs.writeFile(temporaryPath, JSON.stringify(value, null, 2), 'utf8');
        try {
            await fs.rename(temporaryPath, filePath);
        } catch {
            await fs.unlink(filePath).catch(() => {});
            await fs.rename(temporaryPath, filePath);
        }
    } catch (error) {
        await fs.unlink(temporaryPath).catch(() => {});
        throw error;
    }
}

async function updateLocalStickerPackOrder(rootPath, orderedPackPaths, options = {}) {
    const scanResult = await scanLocalStickerPacks(rootPath, options);
    if (scanResult.status !== 'success') {
        return { ok: false, reason: 'no-sticker-packs', msg: scanResult.msg };
    }

    const knownPacks = new Map(scanResult.stickerPacks.map(pack => [
        normalizePathKey(pack.dirPath),
        pack
    ]));
    const requested = [];
    const seen = new Set();
    for (const value of Array.isArray(orderedPackPaths) ? orderedPackPaths : []) {
        const key = normalizePathKey(value);
        if (!key || seen.has(key)) {
            continue;
        }
        const pack = knownPacks.get(key);
        if (!pack) {
            return { ok: false, reason: 'unknown-sticker-pack' };
        }
        seen.add(key);
        requested.push(pack);
    }
    for (const pack of scanResult.stickerPacks) {
        const key = normalizePathKey(pack.dirPath);
        if (!seen.has(key)) {
            seen.add(key);
            requested.push(pack);
        }
    }

    let updated = 0;
    for (let index = 0; index < requested.length; index += 1) {
        const pack = requested[index];
        if (pack.index === index) {
            continue;
        }
        const metadataPath = path.join(pack.dirPath, 'sticker.json');
        const current = await readBoundedJson(metadataPath, DEFAULT_SCAN_LIMITS.maxMetadataBytes);
        const metadata = current && typeof current === 'object' && !Array.isArray(current)
            ? current
            : {};
        await writeJsonAtomic(metadataPath, {
            ...metadata,
            label: String(metadata.label || pack.label).slice(0, 80),
            index
        });
        updated += 1;
    }
    return {
        ok: true,
        updated,
        order: requested.map(pack => pack.dirPath)
    };
}

async function updateLocalStickerOrder(rootPath, packDirPath, orderedStickerPaths) {
    const configuredRoot = String(rootPath || '').trim();
    const candidate = String(packDirPath || '').trim();
    if (!configuredRoot || !candidate) {
        return { ok: false, reason: 'invalid-sticker-pack: empty-path' };
    }
    const scanResult = await scanLocalStickerPacks(configuredRoot);
    if (scanResult.status !== 'success') {
        return { ok: false, reason: 'invalid-sticker-pack', msg: scanResult.msg };
    }
    // 统一用 realpath 规范化（扫描时 root 走了 realpath，这里 packDirPath 也要走一次，
    // 否则中文目录/symlink 导致 path.resolve 字符串与 dirPath 不一致，pack.find 会静默失败 → 看起来像“刷新后还原”）
    let resolvedCandidate = path.resolve(candidate);
    try {
        const rp = await fs.realpath(resolvedCandidate);
        if (rp) resolvedCandidate = rp;
    } catch { /* realpath 失败就用 path.resolve 兜底 */ }
    const packKey = normalizePathKey(resolvedCandidate);
    const pack = scanResult.stickerPacks.find(value => normalizePathKey(value.dirPath) === packKey);
    if (!pack || !isPathInside(scanResult.rootPath, pack.dirPath)) {
        // 找不到 pack 时把候选 key 与所有 scan 结果的 key 一并返回，方便排错
        const allKeys = scanResult.stickerPacks.map(p => `  · ${normalizePathKey(p.dirPath)}  (raw: ${p.dirPath})`).join('\n');
        const diagnostic = `[updateLocalStickerOrder] 找不到匹配的贴纸包：\n`
            + `  packKey  =${packKey}  (candidate=${candidate}, resolved=${resolvedCandidate})\n`
            + `  根目录  =${scanResult.rootPath}\n`
            + `  当前扫描到的 pack dirPath 列表：\n${allKeys || '  （空）'}`;
        console.warn('[QQNT-Toolbox] ' + diagnostic);
        return { ok: false, reason: 'invalid-sticker-pack', diagnostic };
    }
    const stickerByName = new Map(pack.stickers.map(sticker => [
        normalizePathKey(path.basename(sticker.path)),
        sticker.path
    ]));
    const requested = [];
    const seen = new Set();
    for (const value of Array.isArray(orderedStickerPaths) ? orderedStickerPaths : []) {
        const filePath = String(value || '').trim();
        const key = normalizePathKey(path.basename(filePath));
        if (!key || seen.has(key)) {
            continue;
        }
        if (!stickerByName.has(key)) {
            return { ok: false, reason: 'unknown-sticker' };
        }
        seen.add(key);
        requested.push(filePath);
    }
    for (const sticker of pack.stickers) {
        const key = normalizePathKey(path.basename(sticker.path));
        if (!seen.has(key)) {
            seen.add(key);
            requested.push(sticker.path);
        }
    }
    const metadataPath = path.join(pack.dirPath, 'sticker.json');
    const current = await readBoundedJson(metadataPath, DEFAULT_SCAN_LIMITS.maxMetadataBytes);
    const metadata = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    const labelsByName = new Map();
    for (const entry of Array.isArray(metadata.stickers) ? metadata.stickers : []) {
        const entryName = typeof entry === 'string'
            ? String(entry).trim()
            : String(entry?.name || '').trim();
        if (!entryName) {
            continue;
        }
        const entryLabel = typeof entry === 'object' && entry
            ? String(entry.label || '').trim().slice(0, 80)
            : '';
        labelsByName.set(normalizePathKey(entryName), entryLabel);
    }
    const nextStickers = requested.map(filePath => {
        const name = path.basename(filePath);
        const label = labelsByName.get(normalizePathKey(name));
        return label ? { name, label } : { name };
    });
    await writeJsonAtomic(metadataPath, {
        ...metadata,
        label: String(metadata.label || pack.label).slice(0, 80),
        index: Number.isFinite(Number(metadata.index)) ? Number(metadata.index) : pack.index,
        stickers: nextStickers
    });
    return { ok: true, updated: requested.length, order: requested };
}

async function renameLocalSticker(rootPath, packDirPath, stickerPath, newLabel) {
    const configuredRoot = String(rootPath || '').trim();
    const candidatePack = String(packDirPath || '').trim();
    const candidateSticker = String(stickerPath || '').trim();
    const label = String(newLabel || '').trim().slice(0, 80);
    if (!configuredRoot || !candidatePack || !candidateSticker) {
        return { ok: false, reason: 'invalid-sticker' };
    }
    const scanResult = await scanLocalStickerPacks(configuredRoot);
    if (scanResult.status !== 'success') {
        return { ok: false, reason: 'invalid-sticker-pack', msg: scanResult.msg };
    }
    const packKey = normalizePathKey(path.resolve(candidatePack));
    const pack = scanResult.stickerPacks.find(value => normalizePathKey(value.dirPath) === packKey);
    if (!pack || !isPathInside(scanResult.rootPath, pack.dirPath)) {
        return { ok: false, reason: 'invalid-sticker-pack' };
    }
    const sticker = pack.stickers.find(value => normalizePathKey(value.path) === normalizePathKey(path.resolve(candidateSticker)));
    if (!sticker) {
        return { ok: false, reason: 'invalid-sticker' };
    }
    const metadataPath = path.join(pack.dirPath, 'sticker.json');
    const current = await readBoundedJson(metadataPath, DEFAULT_SCAN_LIMITS.maxMetadataBytes);
    const metadata = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
    const name = path.basename(sticker.path);
    const entries = [];
    const seenNames = new Set();
    let updated = false;
    for (const entry of Array.isArray(metadata.stickers) ? metadata.stickers : []) {
        const entryName = typeof entry === 'string'
            ? String(entry).trim()
            : String(entry?.name || '').trim();
        if (!entryName || seenNames.has(normalizePathKey(entryName))) {
            continue;
        }
        seenNames.add(normalizePathKey(entryName));
        if (normalizePathKey(entryName) === normalizePathKey(name)) {
            entries.push(label ? { name: entryName, label } : { name: entryName });
            updated = true;
        } else {
            const entryLabel = typeof entry === 'object' && entry
                ? String(entry.label || '').trim().slice(0, 80)
                : '';
            entries.push(entryLabel ? { name: entryName, label: entryLabel } : { name: entryName });
        }
    }
    if (!seenNames.has(normalizePathKey(name))) {
        entries.push(label ? { name, label } : { name });
        updated = true;
    }
    if (updated) {
        await writeJsonAtomic(metadataPath, {
            ...metadata,
            label: String(metadata.label || pack.label).slice(0, 80),
            index: Number.isFinite(Number(metadata.index)) ? Number(metadata.index) : pack.index,
            stickers: entries
        });
    }
    return { ok: true, label };
}

// 重命名分组：修改文件夹名 + 同步更新 sticker.json 的 label
async function renameLocalStickerPack(rootPath, packDirPath, newName) {
    const configuredRoot = String(rootPath || '').trim();
    const candidatePack = String(packDirPath || '').trim();
    const name = String(newName || '').trim().slice(0, 80);
    if (!configuredRoot || !candidatePack || !name) {
        return { ok: false, reason: 'invalid-pack' };
    }
    // 新名称不能包含路径分隔符
    if (/[/\\:*?"<>|]/.test(name)) {
        return { ok: false, reason: 'invalid-name', detail: '名称不能包含路径分隔符或特殊字符' };
    }
    const scanResult = await scanLocalStickerPacks(configuredRoot);
    if (scanResult.status !== 'success') {
        return { ok: false, reason: 'invalid-sticker-pack', msg: scanResult.msg };
    }
    const packKey = normalizePathKey(path.resolve(candidatePack));
    const pack = scanResult.stickerPacks.find(value => normalizePathKey(value.dirPath) === packKey);
    if (!pack || !isPathInside(scanResult.rootPath, pack.dirPath)) {
        return { ok: false, reason: 'invalid-sticker-pack' };
    }
    const parentDir = path.dirname(pack.dirPath);
    const newDirPath = path.join(parentDir, name);
    // 检查新路径是否已存在
    try {
        await fs.stat(newDirPath);
        return { ok: false, reason: 'target-exists', detail: '目标名称已存在，请换一个名称' };
    } catch { /* 不存在，正常 */ }
    // 重命名文件夹
    try {
        await fs.rename(pack.dirPath, newDirPath);
    } catch (error) {
        return { ok: false, reason: 'rename-failed', detail: error?.message || String(error) };
    }
    // 缩略图缓存可能因并发写入在旧路径重建目录，尝试清理残留
    try {
        await fs.rm(pack.dirPath, { recursive: true, force: true });
    } catch { /* 旧目录已空或不存在则忽略 */ }
    // 更新 sticker.json 的 label
    const metadataPath = path.join(newDirPath, 'sticker.json');
    try {
        const current = await readBoundedJson(metadataPath, DEFAULT_SCAN_LIMITS.maxMetadataBytes);
        const metadata = current && typeof current === 'object' && !Array.isArray(current) ? current : {};
        await writeJsonAtomic(metadataPath, {
            ...metadata,
            label: name,
            index: Number.isFinite(Number(metadata.index)) ? Number(metadata.index) : 0
        });
    } catch { /* 更新 label 失败返回 ok 但通知 */ }
    return { ok: true, dirPath: newDirPath, label: name };
}

// 跨分组移动贴纸文件：把 stickerPath 从源分组移动到目标分组，
// 并同步更新源/目标两个分组的 sticker.json（移除/追加对应条目）
async function moveLocalStickerToPack(rootPath, packDirPath, stickerPath, targetPackDirPath) {
    const configuredRoot = String(rootPath || '').trim();
    const sourceCandidate = String(packDirPath || '').trim();
    const targetCandidate = String(targetPackDirPath || '').trim();
    const candidateSticker = String(stickerPath || '').trim();
    if (!configuredRoot || !sourceCandidate || !targetCandidate || !candidateSticker) {
        return { ok: false, reason: 'invalid-input' };
    }
    if (normalizePathKey(path.resolve(sourceCandidate)) === normalizePathKey(path.resolve(targetCandidate))) {
        return { ok: false, reason: 'same-pack' };
    }
    const scanResult = await scanLocalStickerPacks(configuredRoot);
    if (scanResult.status !== 'success') {
        return { ok: false, reason: 'invalid-sticker-pack', msg: scanResult.msg };
    }
    let resolvedSource = path.resolve(sourceCandidate);
    try { resolvedSource = await fs.realpath(resolvedSource) || resolvedSource; } catch {}
    let resolvedTarget = path.resolve(targetCandidate);
    try { resolvedTarget = await fs.realpath(resolvedTarget) || resolvedTarget; } catch {}
    const sourcePack = scanResult.stickerPacks.find(value => normalizePathKey(value.dirPath) === normalizePathKey(resolvedSource));
    const targetPack = scanResult.stickerPacks.find(value => normalizePathKey(value.dirPath) === normalizePathKey(resolvedTarget));
    if (!sourcePack || !targetPack || !isPathInside(scanResult.rootPath, sourcePack.dirPath) || !isPathInside(scanResult.rootPath, targetPack.dirPath)) {
        return { ok: false, reason: 'invalid-sticker-pack' };
    }
    const sticker = sourcePack.stickers.find(value => normalizePathKey(value.path) === normalizePathKey(path.resolve(candidateSticker)));
    if (!sticker) {
        return { ok: false, reason: 'invalid-sticker' };
    }
    const sourceFilePath = path.resolve(sticker.path);
    const fileName = path.basename(sourceFilePath);
    const targetFilePath = path.join(path.resolve(targetPack.dirPath), fileName);
    if (normalizePathKey(sourceFilePath) === normalizePathKey(targetFilePath)) {
        return { ok: false, reason: 'same-file' };
    }
    if (await fs.stat(targetFilePath).then(() => true).catch(() => false)) {
        return { ok: false, reason: 'target-exists', msg: `目标分组已存在同名文件：${fileName}` };
    }
    // 1) 移动原文件（fs.rename 同盘瞬间完成）
    try {
        await fs.rename(sourceFilePath, targetFilePath);
    } catch (error) {
        return { ok: false, reason: 'move-failed', detail: error?.message || String(error) };
    }
    // 2) 顺带移动缩略图缓存（_thumbnails/xxx.thumb.jpg，存在才移）
    try {
        const sourceExt = path.extname(sourceFilePath).toLowerCase();
        const sourceThumb = path.join(path.dirname(sourceFilePath), '_thumbnails', path.basename(sourceFilePath, sourceExt) + '.thumb.jpg');
        const targetExt = path.extname(targetFilePath).toLowerCase();
        const targetThumb = path.join(path.dirname(targetFilePath), '_thumbnails', path.basename(targetFilePath, targetExt) + '.thumb.jpg');
        const thumbExists = await fs.stat(sourceThumb).then(() => true).catch(() => false);
        if (thumbExists) {
            await fs.mkdir(path.dirname(targetThumb), { recursive: true });
            await fs.rename(sourceThumb, targetThumb);
        }
    } catch { /* 缩略图移动失败不影响主文件 */ }
    // 3) 源分组 sticker.json 移除该条目
    const sourceMetaPath = path.join(sourcePack.dirPath, 'sticker.json');
    const sourceMeta = await readBoundedJson(sourceMetaPath, DEFAULT_SCAN_LIMITS.maxMetadataBytes)
        .then(v => v && typeof v === 'object' && !Array.isArray(v) ? v : {})
        .catch(() => ({}));
    const removedKey = normalizePathKey(fileName);
    const sourceStickers = [];
    const sourceSeen = new Set();
    for (const entry of Array.isArray(sourceMeta.stickers) ? sourceMeta.stickers : []) {
        const entryName = typeof entry === 'string' ? String(entry).trim() : String(entry?.name || '').trim();
        if (!entryName || sourceSeen.has(normalizePathKey(entryName))) continue;
        sourceSeen.add(normalizePathKey(entryName));
        if (normalizePathKey(entryName) === removedKey) continue; // 移除被移动的贴纸
        const entryLabel = typeof entry === 'object' && entry ? String(entry.label || '').trim().slice(0, 80) : '';
        sourceStickers.push(entryLabel ? { name: entryName, label: entryLabel } : { name: entryName });
    }
    await writeJsonAtomic(sourceMetaPath, {
        ...sourceMeta,
        label: String(sourceMeta.label || sourcePack.label).slice(0, 80),
        index: Number.isFinite(Number(sourceMeta.index)) ? Number(sourceMeta.index) : sourcePack.index,
        stickers: sourceStickers
    });
    // 4) 目标分组 sticker.json 追加该条目（带原备注）
    const targetMetaPath = path.join(targetPack.dirPath, 'sticker.json');
    const targetMeta = await readBoundedJson(targetMetaPath, DEFAULT_SCAN_LIMITS.maxMetadataBytes)
        .then(v => v && typeof v === 'object' && !Array.isArray(v) ? v : {})
        .catch(() => ({}));
    let moveLabel = '';
    for (const entry of Array.isArray(sourceMeta.stickers) ? sourceMeta.stickers : []) {
        const entryName = typeof entry === 'string' ? String(entry).trim() : String(entry?.name || '').trim();
        if (normalizePathKey(entryName) === removedKey) {
            moveLabel = typeof entry === 'object' && entry ? String(entry.label || '').trim().slice(0, 80) : '';
            break;
        }
    }
    const targetStickers = [];
    const targetSeen = new Set();
    for (const entry of Array.isArray(targetMeta.stickers) ? targetMeta.stickers : []) {
        const entryName = typeof entry === 'string' ? String(entry).trim() : String(entry?.name || '').trim();
        if (!entryName || targetSeen.has(normalizePathKey(entryName))) continue;
        targetSeen.add(normalizePathKey(entryName));
        const entryLabel = typeof entry === 'object' && entry ? String(entry.label || '').trim().slice(0, 80) : '';
        targetStickers.push(entryLabel ? { name: entryName, label: entryLabel } : { name: entryName });
    }
    if (!targetSeen.has(removedKey)) {
        targetStickers.push(moveLabel ? { name: fileName, label: moveLabel } : { name: fileName });
    }
    await writeJsonAtomic(targetMetaPath, {
        ...targetMeta,
        label: String(targetMeta.label || targetPack.label).slice(0, 80),
        index: Number.isFinite(Number(targetMeta.index)) ? Number(targetMeta.index) : targetPack.index,
        stickers: targetStickers
    });
    return { ok: true, from: sourcePack.dirPath, to: targetPack.dirPath, fileName };
}

async function removeRecentSticker(rootPath, candidatePath) {
    const configuredRoot = String(rootPath || '').trim();
    const candidate = String(candidatePath || '').trim();
    if (!configuredRoot || !candidate) {
        return { ok: false, reason: 'invalid-path' };
    }
    try {
        const realRoot = await fs.realpath(path.resolve(configuredRoot));
        const stickerPath = await resolveLocalStickerPath(realRoot, candidate);
        if (!stickerPath) {
            return { ok: false, reason: 'invalid-sticker-path' };
        }
        const current = await readRecentStickerPaths(realRoot);
        const targetKey = normalizePathKey(stickerPath);
        const next = current.filter(filePath => normalizePathKey(filePath) !== targetKey);
        if (next.length === current.length) {
            return { ok: true, removed: false };
        }
        const written = await writeRecentStickerPaths(realRoot, next);
        return written && written.ok
            ? { ok: true, removed: true, paths: next }
            : {
                ok: false,
                reason: written?.reason || 'recent-history-write-failed',
                detail: written?.detail,
                code: written?.code,
                targetPath: written?.targetPath
            };
    } catch (error) {
        return {
            ok: false,
            reason: 'remove-failed',
            detail: error?.message || String(error),
            code: error?.code
        };
    }
}

async function clearRecentStickers(rootPath) {
    const configuredRoot = String(rootPath || '').trim();
    if (!configuredRoot) {
        return { ok: false, reason: 'invalid-path', detail: 'rootPath empty' };
    }
    let realRoot;
    try {
        realRoot = await fs.realpath(path.resolve(configuredRoot));
        const rootStat = await fs.stat(realRoot);
        if (!rootStat.isDirectory()) {
            return { ok: false, reason: 'path-not-directory', rootPath: configuredRoot, realRoot };
        }
    } catch (error) {
        return {
            ok: false,
            reason: 'root-inaccessible',
            detail: error?.message || String(error),
            code: error?.code,
            rootPath: configuredRoot
        };
    }
    const written = await writeRecentStickerPaths(realRoot, []);
    return written.ok
        ? { ok: true, cleared: true, rootPath: realRoot, targetPath: written.targetPath }
        : {
            ok: false,
            reason: written.reason || 'clear-failed',
            detail: written.detail,
            code: written.code,
            rootPath: realRoot,
            targetPath: written.targetPath
        };
}

module.exports = {
    DEFAULT_LOCAL_STICKER_CONFIG,
    DEFAULT_SCAN_LIMITS,
    LOCAL_STICKER_ENTRY_MODES,
    RECENT_STICKERS_FILE,
    SUPPORTED_STICKER_EXTENSIONS,
    buildLocalStickerStore,
    deleteLocalSticker,
    deleteLocalStickerPack,
    isPathInside,
    isSupportedStickerPath,
    normalizeLocalStickerConfig,
    normalizePathKey,
    clearRecentStickers,
    readRecentStickerPaths,
    rememberRecentSticker,
    removeRecentSticker,
    renameLocalSticker,
    renameLocalStickerPack,
    resolveLocalStickerPath,
    scanLocalStickerPacks,
    updateLocalStickerOrder,
    updateLocalStickerPackOrder,
    moveLocalStickerToPack
};
