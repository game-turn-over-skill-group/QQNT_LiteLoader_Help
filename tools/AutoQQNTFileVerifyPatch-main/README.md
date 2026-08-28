# AutoQQNTFileVerifyPatch
自动的根据特征注入QQNT.dll以跳过文件验证  
仅支持x64，不支持其他版本的QQNT.dll  


> [!WARNING]
> **免责声明**
>
> 本项目仅用于教育和研究目的。作者不提供任何支持，也不鼓励将本工具用于任何特定的商业软件。用户需自行承担使用本工具所产生的一切后果。对于因使用本工具而导致的任何账号封禁、软件损坏或法律后果，作者概不负责。​​


本工具依赖**pefile**和**capstone**，使用pip安装即可  
经测试 **9.9.32-51246**和**9.9.33_260730**可用

执行脚本自动搜索`C:\Program Files\Tencent\QQNT\versions`下的`QQNT.dll`，可手动指定`QQNT.dll`的位置

> 脚本搜索极为缓慢，大约要一分钟左右，因此请耐心等待(耐心不了就放弃罢w过了一关还有无数关)
> 如果搜索到多个特征，或者搜索不到任何特征，即代表本补丁已失效，请勿使用

注意，本脚本仅禁用`QQNT.dll`的文件检测，但是`js`内也存在文件检测，如果需要**同时禁用**`js`内的文件检测逻辑请设置文件`package.jsons`的入口脚本文件为以下内容
```javascript

const { app } = require('electron');
const { ipcMain } = require('electron');
 
// 记录是否是用户主动退出
let _userQuit = false;
 
app.on('before-quit', () => { _userQuit = true; });
 
// hook app.quit
const _realQuit = app.quit.bind(app);
app.quit = () => {
    if (_userQuit) {
        _realQuit();
        return;
    }
    _realQuit();
};


require('./application.asar/app_launcher/index.js'); // 替换成具体路径，可替换成其他插件加载器的路径
```
