# Windows 桌面版

纸鸢桌面版使用 Tauri 2.12.5、系统 WebView2 与内置 Node.js 24.16.0，保留现有 Studio 前端、API 和创作内核。当前提供 Windows x64 NSIS 安装包，暂未提供 macOS、Linux 或 ARM64 构建。

## 安装与使用

从[发布页](https://github.com/qiyuhuating/zhiyuan/releases)下载安装包。需要 Windows 10 1803 或更新版本及 WebView2 Runtime；如系统缺少 WebView2，安装器会尝试在线安装。不需要预装 Node.js 或 pnpm。

首次启动会在应用数据目录验证和解包运行时。默认创作工作区为 `%LOCALAPPDATA%\io.github.qiyuhuating.zhiyuan\workspace`，之后启动复用已解包的依赖。启动日志位于同一应用数据目录的 `desktop.log`。配置和作品与安装文件分离；卸载后如要移除作品，请先自行备份，再删除相应数据目录。

可在启动参数中指定其他工作区：

```powershell
& "C:\path\to\zhiyuan.exe" --project "D:\MyNovel"
```

桌面宿主仅在 IPv4 回环随机端口启动 Studio。一次性启动令牌换取 HttpOnly 会话 cookie，保留原有 Origin 检查；不开放 Tauri 前端 IPC 权限。第二次启动会聚焦已打开的窗口，关闭应用时停止本地服务。当前版本尚无数字签名，Windows 可能显示 SmartScreen 提示。

## 从源码构建

需要 PowerShell 7、Rust MSVC x64 工具链、Visual Studio C++ Build Tools（含 Windows SDK）、Node.js 和从 [Node.js 官方发行目录](https://nodejs.org/dist/v24.16.0/)取得并核验 SHA-256 的 Windows x64 Node.js 24.16.0 压缩包解压目录（包含 node.exe 和 LICENSE）。

在已配置 MSVC 环境的 PowerShell 中运行：

```powershell
pwsh -File scripts/build-desktop.ps1 -NodeDistribution "D:\node-v24.16.0-win-x64"
```

若尚未载入 MSVC 环境，另传 `-Vcvars64`，指定已安装工具链的 `vcvars64.bat`。脚本构建 workspace、部署运行时、生成可迁移的依赖归档、执行独立启动冒烟测试、锁定构建 Rust 宿主，再调用 Tauri NSIS 打包器。产物位于 `src-tauri/target/release/bundle/nsis/`。

应用资源包括 Node 许可证、项目 AGPL-3.0 许可证及部署依赖的许可文件。完整对应源码与锁文件在本仓库中。沿用上游原有图标，尚未制作最终纸鸢品牌图标。

## 验证边界

`node scripts/desktop-smoke.mjs .desktop-bundle` 在独立临时目录验证首次解包、工作区初始化、重复启动、前端静态资源与 API、未认证访问拒绝、跨站请求拒绝和运行时退出。该测试不测量 WebView2 窗口渲染和真实模型生成质量。

### 可选原生文本加速

桌面构建命令可附加 `-BuildNativeText`，编译并打包 Rust/N-API 文本扫描模块。需要预先安装与 Node.js 版本匹配的头文件与 Windows 导入库（使用 node-gyp 缓存，或设置 `NODE_INCLUDE` 和 `NODE_LIB`）。全新工作区未启用该选项时不需要 Node 开发头文件，并使用 JavaScript 实现。运行时仅加载平台、架构及 Unicode 版本均匹配的原生模块。
