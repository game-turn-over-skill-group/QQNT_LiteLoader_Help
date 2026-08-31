const { contextBridge, ipcRenderer, webUtils } = require('electron');

const CHANNEL_GET_CONFIG = 'qqnt-toolbox:get-config';
const CHANNEL_SET_CONFIG = 'qqnt-toolbox:set-config';
const CHANNEL_CONFIG_CHANGED = 'qqnt-toolbox:config-changed';
const CHANNEL_DIAGNOSTIC_EVENT = 'qqnt-toolbox:diagnostic-event';
const CHANNEL_DIAGNOSTIC_ACTION = 'qqnt-toolbox:diagnostic-action';
const CHANNEL_OPEN_MEDIA_VIEWER = 'qqnt-toolbox:open-media-viewer';
const CHANNEL_SCAN_QR_CODE = 'qqnt-toolbox:scan-qr-code';
const CHANNEL_QR_RESULT_ACTION = 'qqnt-toolbox:qr-result-action';
const CHANNEL_OPEN_EMOJI_AS_IMAGE = 'qqnt-toolbox:open-emoji-as-image';
const CHANNEL_LOAD_MESSAGE_IMAGE_RENDERER = 'qqnt-toolbox:load-message-image-renderer';
const CHANNEL_CHOOSE_MESSAGE_IMAGE_DIRECTORY = 'qqnt-toolbox:choose-message-image-directory';
const CHANNEL_SAVE_MESSAGE_IMAGE = 'qqnt-toolbox:save-message-image';
const CHANNEL_GET_MESSAGE_IMAGE_LIBRARY = 'qqnt-toolbox:get-message-image-library';
const CHANNEL_MESSAGE_IMAGE_LIBRARY_ACTION = 'qqnt-toolbox:message-image-library-action';
const CHANNEL_GET_ONLINE_VOICE_SOURCES = 'qqnt-toolbox:get-online-voice-sources';
const CHANNEL_ONLINE_VOICE_SOURCE_ACTION = 'qqnt-toolbox:online-voice-source-action';
const CHANNEL_FORWARD_OPEN_INTENT = 'qqnt-toolbox:forward-open-intent';
const CHANNEL_REPEAT_MESSAGE = 'qqnt-toolbox:repeat-message';
const CHANNEL_STAGE_FAKE_FORWARD_IMAGE = 'qqnt-toolbox:stage-fake-forward-image';
const CHANNEL_RESOLVE_FAKE_FORWARD_SENDER_NAME = 'qqnt-toolbox:resolve-fake-forward-sender-name';
const CHANNEL_SEND_FAKE_FORWARD = 'qqnt-toolbox:send-fake-forward';
const CHANNEL_SEND_MESSAGE_PACKET = 'qqnt-toolbox:send-message-packet';
const CHANNEL_PULL_MESSAGE_PACKET = 'qqnt-toolbox:pull-message-packet';
const CHANNEL_CHOOSE_LOCAL_STICKER_DIRECTORY = 'qqnt-toolbox:choose-local-sticker-directory';
const CHANNEL_GET_LOCAL_STICKERS = 'qqnt-toolbox:get-local-stickers';
const CHANNEL_REMEMBER_LOCAL_STICKER = 'qqnt-toolbox:remember-local-sticker';
const CHANNEL_SEND_LOCAL_STICKER = 'qqnt-toolbox:send-local-sticker';
const CHANNEL_DELETE_LOCAL_STICKER = 'qqnt-toolbox:delete-local-sticker';
const CHANNEL_DELETE_LOCAL_STICKER_PACK = 'qqnt-toolbox:delete-local-sticker-pack';
const CHANNEL_OPEN_LOCAL_STICKER_DIRECTORY = 'qqnt-toolbox:open-local-sticker-directory';
const CHANNEL_OPEN_LOCAL_STICKER_FILE_DIRECTORY = 'qqnt-toolbox:open-local-sticker-file-directory';
const CHANNEL_UPDATE_LOCAL_STICKER_PACK_ORDER = 'qqnt-toolbox:update-local-sticker-pack-order';
const CHANNEL_UPDATE_LOCAL_STICKER_ORDER = 'qqnt-toolbox:update-local-sticker-order';
const CHANNEL_MOVE_LOCAL_STICKER_TO_PACK = 'qqnt-toolbox:move-local-sticker-to-pack';
const CHANNEL_RENAME_LOCAL_STICKER = 'qqnt-toolbox:rename-local-sticker';
const CHANNEL_RENAME_LOCAL_STICKER_PACK = 'qqnt-toolbox:rename-local-sticker-pack';
const CHANNEL_REMOVE_LOCAL_STICKER_FROM_RECENT = 'qqnt-toolbox:remove-local-sticker-from-recent';
const CHANNEL_CLEAR_LOCAL_STICKER_RECENT = 'qqnt-toolbox:clear-local-sticker-recent';
const CHANNEL_READ_LOCAL_STICKER_BLOB = 'qqnt-toolbox:read-local-sticker-blob';
const CHANNEL_READ_LOCAL_STICKER_THUMBNAIL = 'qqnt-toolbox:read-local-sticker-thumbnail';
const CHANNEL_COPY_LOCAL_STICKER_IMAGE = 'qqnt-toolbox:copy-local-sticker-image';
const CHANNEL_COPY_LOCAL_STICKER_PNG = 'qqnt-toolbox:copy-local-sticker-png';
const CHANNEL_EXPORT_LOCAL_STICKER_FILES = 'qqnt-toolbox:export-local-sticker-files';
const CHANNEL_DELETE_LOCAL_STICKER_THUMBNAIL = 'qqnt-toolbox:delete-local-sticker-thumbnail';
const CHANNEL_SAVE_LOCAL_STICKER_THUMBNAIL = 'qqnt-toolbox:save-local-sticker-thumbnail';
const CHANNEL_APPEND_DEBUG_LOG = 'qqnt-toolbox:append-debug-log';
const CHANNEL_ADD_LOCAL_STICKER_FROM_IMAGE = 'qqnt-toolbox:add-local-sticker-from-image';
const CHANNEL_GET_LOCAL_STICKER_ACCOUNT_INFO = 'qqnt-toolbox:get-local-sticker-account-info';
const CHANNEL_CREATE_LOCAL_STICKER_ACCOUNT_DIRECTORY = 'qqnt-toolbox:create-local-sticker-account-directory';
const CHANNEL_SET_LOCAL_STICKER_ACCOUNT_DIRECTORY = 'qqnt-toolbox:set-local-sticker-account-directory';
const CHANNEL_CLEAR_LOCAL_STICKER_ACCOUNT_DIRECTORY = 'qqnt-toolbox:clear-local-sticker-account-directory';
const CHANNEL_CHOOSE_LOCAL_STICKER_TOOL = 'qqnt-toolbox:choose-local-sticker-tool';
const CHANNEL_GET_LOCAL_STICKER_ENVIRONMENT = 'qqnt-toolbox:get-local-sticker-environment';
const CHANNEL_OPEN_LOCAL_STICKER_TOOL_DOWNLOAD = 'qqnt-toolbox:open-local-sticker-tool-download';
const CHANNEL_DOWNLOAD_TELEGRAM_STICKERS = 'qqnt-toolbox:download-telegram-stickers';
const CHANNEL_GET_REACTION_CATALOG = 'qqnt-toolbox:get-reaction-catalog';
const CHANNEL_GET_AUTO_REACTION_CATALOG = 'qqnt-toolbox:get-auto-reaction-catalog';
const CHANNEL_SET_MESSAGE_REACTION = 'qqnt-toolbox:set-message-reaction';
const CHANNEL_SEND_POKE = 'qqnt-toolbox:send-poke';
const CHANNEL_SEND_WINDOW_SHAKE = 'qqnt-toolbox:send-window-shake';
const CHANNEL_RECALL_POKE = 'qqnt-toolbox:recall-poke';
const CHANNEL_REGISTER_POKE_ACCOUNT = 'qqnt-toolbox:register-poke-account';
const CHANNEL_CLEAR_RECALL_CACHE = 'qqnt-toolbox:clear-recall-cache';
const CHANNEL_OPEN_RECALL_DIR = 'qqnt-toolbox:open-recall-dir';
const CHANNEL_OPEN_RECALL_IMAGE_DIR = 'qqnt-toolbox:open-recall-image-dir';
const CHANNEL_VIEW_RECALL_MESSAGES = 'qqnt-toolbox:view-recall-messages';
const CHANNEL_GET_RECALL_CONTACTS = 'qqnt-toolbox:get-recall-contacts';
const CHANNEL_GET_ANTI_RECALL_STATUS = 'qqnt-toolbox:get-anti-recall-status';
const CHANNEL_UNINSTALL_CLOSED_LID_HELPER = 'qqnt-toolbox:uninstall-closed-lid-helper';
const CHANNEL_ANTI_RECALL_STATUS_CHANGED = 'qqnt-toolbox:anti-recall-status-changed';
const CHANNEL_GET_UPDATE_STATE = 'qqnt-toolbox:get-update-state';
const CHANNEL_CHECK_UPDATE = 'qqnt-toolbox:check-update';
const CHANNEL_PREPARE_UPDATE = 'qqnt-toolbox:prepare-update';
const CHANNEL_RESTART_UPDATE = 'qqnt-toolbox:restart-update';
const CHANNEL_UPDATE_STATE_CHANGED = 'qqnt-toolbox:update-state-changed';

contextBridge.exposeInMainWorld('qqnt_toolbox', {
    getConfig: () => ipcRenderer.invoke(CHANNEL_GET_CONFIG),
    setConfig: config => ipcRenderer.invoke(CHANNEL_SET_CONFIG, config),
    recordDiagnosticEvent: payload => ipcRenderer.invoke(CHANNEL_DIAGNOSTIC_EVENT, payload),
    runDiagnosticAction: action => ipcRenderer.invoke(CHANNEL_DIAGNOSTIC_ACTION, action),
    markForwardOpenIntent: () => ipcRenderer.send(CHANNEL_FORWARD_OPEN_INTENT),
    repeatMessage: payload => ipcRenderer.invoke(CHANNEL_REPEAT_MESSAGE, payload),
    getPathForFile: file => webUtils?.getPathForFile?.(file) || file?.path || '',
    stageFakeForwardImage: payload => ipcRenderer.invoke(CHANNEL_STAGE_FAKE_FORWARD_IMAGE, payload),
    resolveFakeForwardSenderName: senderUin =>
        ipcRenderer.invoke(CHANNEL_RESOLVE_FAKE_FORWARD_SENDER_NAME, senderUin),
    sendFakeForward: payload => ipcRenderer.invoke(CHANNEL_SEND_FAKE_FORWARD, payload),
    sendMessagePacket: payload => ipcRenderer.invoke(CHANNEL_SEND_MESSAGE_PACKET, payload),
    pullMessagePacket: payload => ipcRenderer.invoke(CHANNEL_PULL_MESSAGE_PACKET, payload),
    chooseLocalStickerDirectory: (accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_CHOOSE_LOCAL_STICKER_DIRECTORY, accountUin),
    getLocalStickers: options => ipcRenderer.invoke(CHANNEL_GET_LOCAL_STICKERS, options),
    rememberLocalSticker: (filePath, accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_REMEMBER_LOCAL_STICKER, filePath, accountUin),
    sendLocalSticker: payload => ipcRenderer.invoke(CHANNEL_SEND_LOCAL_STICKER, payload),
    deleteLocalSticker: (filePath, accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_DELETE_LOCAL_STICKER, filePath, accountUin),
    deleteLocalStickerPack: (packPath, accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_DELETE_LOCAL_STICKER_PACK, packPath, accountUin),
    openLocalStickerDirectory: (accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_OPEN_LOCAL_STICKER_DIRECTORY, accountUin),
    openLocalStickerFileDirectory: filePath =>
        ipcRenderer.invoke(CHANNEL_OPEN_LOCAL_STICKER_FILE_DIRECTORY, filePath),
    updateLocalStickerPackOrder: (packPaths, accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_UPDATE_LOCAL_STICKER_PACK_ORDER, packPaths, accountUin),
    updateLocalStickerOrder: payload =>
        ipcRenderer.invoke(CHANNEL_UPDATE_LOCAL_STICKER_ORDER, payload),
    moveLocalStickerToPack: payload =>
        ipcRenderer.invoke(CHANNEL_MOVE_LOCAL_STICKER_TO_PACK, payload),
    renameLocalSticker: payload =>
        ipcRenderer.invoke(CHANNEL_RENAME_LOCAL_STICKER, payload),
    renameLocalStickerPack: (packPath, newName, accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_RENAME_LOCAL_STICKER_PACK, packPath, newName, accountUin),
    removeLocalStickerFromRecent: (filePath, accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_REMOVE_LOCAL_STICKER_FROM_RECENT, filePath, accountUin),
    clearLocalStickerRecent: (accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_CLEAR_LOCAL_STICKER_RECENT, accountUin),
    readLocalStickerBlob: filePath => ipcRenderer.invoke(CHANNEL_READ_LOCAL_STICKER_BLOB, filePath),
    readLocalStickerThumbnail: filePath => ipcRenderer.invoke(CHANNEL_READ_LOCAL_STICKER_THUMBNAIL, filePath),
    copyLocalStickerImage: filePath => ipcRenderer.invoke(CHANNEL_COPY_LOCAL_STICKER_IMAGE, filePath),
    copyLocalStickerPng: args => ipcRenderer.invoke(CHANNEL_COPY_LOCAL_STICKER_PNG, args),
    exportLocalStickerFiles: filePaths => ipcRenderer.invoke(CHANNEL_EXPORT_LOCAL_STICKER_FILES, filePaths),
    saveLocalStickerFileAs: payload => ipcRenderer.invoke('qqnt-toolbox:save-sticker-image-as', payload),
    ensureImageOriginal: payload => ipcRenderer.invoke('qqnt-toolbox:ensure-image-original', payload),
    checkImageOriginalsExist: paths => ipcRenderer.invoke('qqnt-toolbox:check-image-originals-exist', paths),
    getNetCapture: () => ipcRenderer.invoke('qqnt-toolbox:get-net-capture'),
    watchImageDir: dir => ipcRenderer.invoke('qqnt-toolbox:watch-image-dir', dir),
    onImageDirCreated: (cb) => {
        ipcRenderer.on('qqnt-toolbox:image-dir-created', (_event, payload) => {
            try { if (typeof cb === 'function') cb(payload); } catch { /* ignore */ }
        });
    },
    deleteLocalStickerThumbnail: filePath => ipcRenderer.invoke(CHANNEL_DELETE_LOCAL_STICKER_THUMBNAIL, filePath),
    saveLocalStickerThumbnail: (originalPath, thumbnailBase64) =>
        ipcRenderer.invoke(CHANNEL_SAVE_LOCAL_STICKER_THUMBNAIL, originalPath, thumbnailBase64),
    appendDebugLog: lines => ipcRenderer.invoke(CHANNEL_APPEND_DEBUG_LOG, lines),
    addLocalStickerFromImage: payload =>
        ipcRenderer.invoke(CHANNEL_ADD_LOCAL_STICKER_FROM_IMAGE, payload),
    getLocalStickerAccountInfo: (accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_GET_LOCAL_STICKER_ACCOUNT_INFO, accountUin),
    setLocalStickerAccountDirectory: (accountUin, dirPath) =>
        ipcRenderer.invoke(CHANNEL_SET_LOCAL_STICKER_ACCOUNT_DIRECTORY, accountUin, dirPath),
    clearLocalStickerAccountDirectory: (accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_CLEAR_LOCAL_STICKER_ACCOUNT_DIRECTORY, accountUin),
    createLocalStickerAccountDirectory: (accountUin = '') =>
        ipcRenderer.invoke(CHANNEL_CREATE_LOCAL_STICKER_ACCOUNT_DIRECTORY, accountUin),
    chooseLocalStickerTool: tool => ipcRenderer.invoke(CHANNEL_CHOOSE_LOCAL_STICKER_TOOL, tool),
    getLocalStickerEnvironment: () => ipcRenderer.invoke(CHANNEL_GET_LOCAL_STICKER_ENVIRONMENT),
    openLocalStickerToolDownload: tool =>
        ipcRenderer.invoke(CHANNEL_OPEN_LOCAL_STICKER_TOOL_DOWNLOAD, tool),
    downloadTelegramStickers: url => ipcRenderer.invoke(CHANNEL_DOWNLOAD_TELEGRAM_STICKERS, url),
    getReactionEmojiCatalog: () => ipcRenderer.invoke(CHANNEL_GET_REACTION_CATALOG),
    getAutoReactionEmojiCatalog: () => ipcRenderer.invoke(CHANNEL_GET_AUTO_REACTION_CATALOG),
    setMessageReaction: payload => ipcRenderer.invoke(CHANNEL_SET_MESSAGE_REACTION, payload),
    sendPoke: payload => ipcRenderer.invoke(CHANNEL_SEND_POKE, payload),
    sendWindowShake: payload => ipcRenderer.invoke(CHANNEL_SEND_WINDOW_SHAKE, payload),
    recallPoke: payload => ipcRenderer.invoke(CHANNEL_RECALL_POKE, payload),
    registerPokeAccount: selfUin => ipcRenderer.invoke(CHANNEL_REGISTER_POKE_ACCOUNT, selfUin),
    clearRecallCache: () => ipcRenderer.invoke(CHANNEL_CLEAR_RECALL_CACHE),
    openRecallDir: () => ipcRenderer.invoke(CHANNEL_OPEN_RECALL_DIR),
    openRecallImageDir: () => ipcRenderer.invoke(CHANNEL_OPEN_RECALL_IMAGE_DIR),
    viewRecallMessages: () => ipcRenderer.invoke(CHANNEL_VIEW_RECALL_MESSAGES),
    getRecallContacts: () => ipcRenderer.invoke(CHANNEL_GET_RECALL_CONTACTS),
    getAntiRecallStatus: () => ipcRenderer.invoke(CHANNEL_GET_ANTI_RECALL_STATUS),
    uninstallClosedLidHelper: () => ipcRenderer.invoke(CHANNEL_UNINSTALL_CLOSED_LID_HELPER),
    getUpdateState: () => ipcRenderer.invoke(CHANNEL_GET_UPDATE_STATE),
    checkForUpdates: options => ipcRenderer.invoke(CHANNEL_CHECK_UPDATE, options),
    prepareUpdate: () => ipcRenderer.invoke(CHANNEL_PREPARE_UPDATE),
    restartForUpdate: () => ipcRenderer.invoke(CHANNEL_RESTART_UPDATE),
    openMediaViewer: payload => ipcRenderer.invoke(CHANNEL_OPEN_MEDIA_VIEWER, payload),
    scanQrCode: payload => ipcRenderer.invoke(CHANNEL_SCAN_QR_CODE, payload),
    qrResultAction: payload => ipcRenderer.invoke(CHANNEL_QR_RESULT_ACTION, payload),
    openEmojiAsImage: payload => ipcRenderer.invoke(CHANNEL_OPEN_EMOJI_AS_IMAGE, payload),
    loadMessageImageRenderer: () => ipcRenderer.invoke(CHANNEL_LOAD_MESSAGE_IMAGE_RENDERER),
    chooseMessageImageDirectory: () => ipcRenderer.invoke(CHANNEL_CHOOSE_MESSAGE_IMAGE_DIRECTORY),
    saveMessageImage: payload => ipcRenderer.invoke(CHANNEL_SAVE_MESSAGE_IMAGE, payload),
    getMessageImageLibrary: () => ipcRenderer.invoke(CHANNEL_GET_MESSAGE_IMAGE_LIBRARY),
    runMessageImageLibraryAction: payload =>
        ipcRenderer.invoke(CHANNEL_MESSAGE_IMAGE_LIBRARY_ACTION, payload),
    getOnlineVoiceSources: () => ipcRenderer.invoke(CHANNEL_GET_ONLINE_VOICE_SOURCES),
    runOnlineVoiceSourceAction: payload =>
        ipcRenderer.invoke(CHANNEL_ONLINE_VOICE_SOURCE_ACTION, payload),
    onConfigChanged: callback => {
        const listener = (_event, config) => callback(config);
        ipcRenderer.on(CHANNEL_CONFIG_CHANGED, listener);
        return () => ipcRenderer.removeListener(CHANNEL_CONFIG_CHANGED, listener);
    },
    onAntiRecallStatusChanged: callback => {
        const listener = (_event, status) => callback(status);
        ipcRenderer.on(CHANNEL_ANTI_RECALL_STATUS_CHANGED, listener);
        return () => ipcRenderer.removeListener(CHANNEL_ANTI_RECALL_STATUS_CHANGED, listener);
    },
    onUpdateStateChanged: callback => {
        const listener = (_event, state) => callback(state);
        ipcRenderer.on(CHANNEL_UPDATE_STATE_CHANGED, listener);
        return () => ipcRenderer.removeListener(CHANNEL_UPDATE_STATE_CHANGED, listener);
    }
});
