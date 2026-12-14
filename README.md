# Soul 聊天助手

在 Windows 上通过 USB 操作已登录 Soul 的 Android 手机。支持自动文字匹配、匹配成功后打招呼，以及读取未读会话并结合上下文生成回复。作者 QQ：**230154231**。

本项目为独立的免授权版。安装后即可打开，无需激活码。启动时会显示作者联系方式，主界面右上角也能打开联系窗口并复制 QQ。

## 下载和使用

1. 打开 [GitHub Releases](https://github.com/TTTAAXXTTT/soul-chat-assistant/releases)，下载 `Soul-Chat-Assistant-Setup-*-x64.exe` 并安装。
2. 在 Android 手机上开启「开发者选项」和「USB 调试」，使用支持传输数据的 USB 线连接电脑，在手机上同意这台电脑的调试请求。
3. 在手机上打开已登录的 Soul。在电脑上启动助手，在「Soul 自动会话」中选择已授权的设备。切换设备或重新插线后可点击「刷新设备」。
4. 根据需要选择「只匹配」或「开始自动会话」。启动前可设置任务时长、数量上限和招呼语。

## 功能

| 功能 | 使用方式 |
| --- | --- |
| 只匹配并招呼 | 独立运行 Soul 文字匹配，匹配成功后发送设定的打招呼文本，无需配置 AI。 |
| 会话监控与自动回复 | 扫描消息列表前两页，也可按昵称指定要处理的会话。先处理未读，再根据原会话和近期上下文生成回复。 |
| 空闲时自动匹配 | 在「开始自动会话」中启用，处理完当前待回复队列后再发起匹配。 |
| 奇遇铃 | 在「开始自动会话」中启用后，可识别奇遇铃弹窗、接受邀请并发送招呼。 |
| 语音消息 | 尝试用 Soul 自带的转文字功能读取语音，再将可核对的文字用于回复。 |
| 运行恢复 | 操作出错时可重启手机上的 Soul 并继续当前任务，仍按本次设置的时限和数量上限运行。 |
| 会话工作台 | 查阅会话记录、从文本或截图导入内容，也可先查看建议，再决定是否发送。 |

## 系统与模型要求

- 电脑运行 Windows x64，手机运行已登录的 Android 版 Soul。当前桥接适配 **Soul 6.12.0**，同一个版本的界面也可能因账号或页面更新而有所不同。
- 自动生成回复需在「AI 设置」填写自己的模型地址、模型名和所需 API Key，并先测试连接。界面提供本地或 OpenAI 兼容接口，以及 DeepSeek、火山方舟等可选配置。
- 成功连接后，可先用较小的任务上限确认工作流程。自动回复和招呼会通过手机上的 Soul 账号实际发出。

## 聊天数据和隐私

会话记录、个人设置和 API Key 保存在本机应用数据目录，并使用 Windows 提供的加密能力保护。选择在线模型且授权后，用于生成回复的会话上下文会发送给所选模型服务。导出的 JSON 备份是明文文件，应自行妥善保存。

## 本地开发

在 Windows x64 上安装 Node.js 24 和 Python 3.14，使用 PowerShell 运行以下命令。

```powershell
npm ci
./scripts/prepare-android-runtime.ps1
npm start
```

测试与打包。

```powershell
npm test
python -B -m unittest discover -s tests -p '*bridge_test.py'
npm run test:ui
npm run dist
```

打包输出在 `dist/`。开发用的 Android 回环测试 APK 可用 `android-fixture-src/build.ps1` 构建，普通运行和打包均无需该 APK。

## 反馈

作者 QQ：**230154231**。也可以在 [GitHub Issues](https://github.com/TTTAAXXTTT/soul-chat-assistant/issues) 反馈，附上 Windows 版本、Soul 版本、所用模式及错误提示。提交日志和截图前，请遮盖聊天内容、账号信息和 API Key。

这是独立项目，与 Soul 官方无关联。
