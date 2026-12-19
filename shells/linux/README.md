# Tedcub Linux Native Shell (`shells/linux`)

`shells/linux/` 是面向 Linux 桌面的 **原生轻量 GTK 3.0 + WebKit2 4.1 桌面壳**，与 `shells/macos/`（Swift `WKWebView`）和 `shells/windows/`（C# `WebView2`）保持一致的原生桥接与进程托管协议。它直接调用 Ubuntu / GNOME 桌面自带的 `python3-gi`、`gir1.2-gtk-3.0` 与 `gir1.2-webkit2-4.1` 运行时，无需 Electron 打包体积，也无需安装 `-dev` C 编译头文件。

## 环境要求

- **操作系统**：Linux Desktop（X11 / Wayland，如 Ubuntu 22.04 / 24.04 / 26.04）
- **Node.js**：**22+**（内置 `node:sqlite`）
- **Python**：**3.10+**
- **系统桌面库**（Ubuntu 桌面默认已包含）：`python3-gi`、`gir1.2-gtk-3.0`、`gir1.2-webkit2-4.1`（兼容 `4.0`）

## 快速构建与启动

在仓库根目录执行：

```bash
# 构建前端、预编译核心服务并生成 dist/linux/Tedcub
npm run build:linux:app

# 构建并立即启动桌面窗口
npm run desktop:linux

# 仅更新桌面壳脚本而不重编 JS（开发调试用）
bash shells/linux/build-app.sh --skip-js
```

构建产物位于 `dist/linux/`：

- **`Tedcub`**：Linux 原生桌面启动器（自动检测或拉起本地核心服务，托管 `TEDCUB_SHELL_SUPERVISED=1`）
- **`tedcub.desktop`**：XDG 桌面快捷方式（可按需复制到 `~/.local/share/applications/tedcub.desktop` 加入应用启动器）
- **`start-tedcub-web.sh`**：浏览器模式快捷启动脚本

启动器默认执行 `TEDCUB_PROTOTYPE_DIR` 下的 `shells/linux/tedcub_linux_shell.py`。
源码文件缺失或设置 `TEDCUB_LINUX_SHELL_USE_DIST=1` 时，启动器执行随包分发的副本。
已有桌面快捷方式首次升级时，在仓库根目录运行一次 `bash shells/linux/build-app.sh --skip-js`，
然后关闭并重新打开桌面窗口。之后的源码改动在下次打开窗口时生效。

## 原生桌面能力

- **`window.TedcubNativeShell` 桥接**：
  - 原生 GTK 目录选择（`pickDirectory`）与多文件选择（`pickLocalPaths`）
  - 文件管理器定位高亮（`revealInFileManager`，优先调用 `org.freedesktop.FileManager1.ShowItems`，回退 `xdg-open`）
  - 实时跟随 GNOME `org.gnome.desktop.interface color-scheme` 深浅色切换
  - `reloadApp` 绕过缓存刷新界面
- **受控托管与零孤儿进程**：
  - 拉起核心服务时注入 `TEDCUB_SHELL_SUPERVISED=1`，支持后端自迭代安全重启（退出码 `75` 自动拉起）
  - 通过独立进程组与 Linux `prctl(PR_SET_PDEATHSIG, SIGTERM)` 绑定子进程生命周期，关闭窗口或壳进程退出时自动回收核心服务

## 环境变量与日志路径

| 环境变量 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `PORT` | 本地核心服务监听端口（也支持 `--port` 参数） | `3789` |
| `TEDCUB_DATA_DIR` | 聊天数据库（SQLite）与附件目录 | 若存在 `<root>/../data` 则复用，否则 `~/.local/share/tedcub/data` |
| `TEDCUB_NODE_BIN` | 指定 `node` 可执行文件绝对路径 | 自动从 `PATH` 与常见路径查找 |
| `TEDCUB_PROTOTYPE_DIR` | 指定 Tedcub 仓库根目录 | 自动定位 |
| `TEDCUB_LINUX_SHELL_USE_DIST` | 启动器设为 `1` 时强制使用打包的桌面壳 | `0` |
| `TEDCUB_APP_URL` | 自定义加载地址（如连接 Vite 开发服） | `http://127.0.0.1:<PORT>/` |
| `TEDCUB_DEVTOOLS` | 设为 `1` 开启 WebKit Inspector（`F12` / `Ctrl+Shift+I`） | 关闭 |

- **核心服务日志**：`~/.local/state/tedcub/logs/core.log`
- **桌面壳日志**：`~/.local/state/tedcub/logs/shell.log`

设置 `XDG_STATE_HOME` 时，日志写入 `$XDG_STATE_HOME/tedcub/logs/`。
`shell.log` 中的 `Linux shell entry=` 记录实际执行路径、版本和构建号。打包副本与源码存在代码差异时，
日志会提示重新构建。其他端口和非入口资源加载失败时，Tedcub 不会显示核心连接重试页。
主文档加载失败时，WebKit 可能显示自己的默认错误页。
