# Mate Android 0.2 · 只读事项与 UU 远程

Android 8.0 起可用。包名 `cn.superagent.mate`，versionCode 2。事项、时间和离线状态均为模拟数据，无网络权限、后端、轮询或通知。**UU 入口会打开真实的远控客户端。**

## 覆盖安装和验证

用文件管理器安装 [mate-debug.apk](build/outputs/apk/debug/mate-debug.apk)。保留 0.1 的调试签名与 `MateWidget$Small`、`MateWidget$Large`。覆盖安装后由 `MY_PACKAGE_REPLACED` 重新枚举并刷新两类实例，保留场景，清除旧页码。请检查已放置的多个实例并切换系统深浅色。首次安装可在桌面小组件选择器中添加。Android 12 起提供带示例的 previewLayout，另附从 Widgets.html 渲染的深浅色 previewImage。实际尺寸、文字缩放和选择器缓存由启动器决定。

- 4×2 今日简报点标题看全部，点主句看首件详情，点底部分组看推进中或等回复。
- 4×4 事项看板固定展示前四件。点行进入详情，底部查看全部或需要你。没有需要你时隐藏对应入口。
- 右上角 Mate 或列表末尾切换当前、5 件、有进展、已处理、离线、无事项。5 件时到全部或等回复找商户对账差异。列表更新时间可从当前依次切到有进展和已处理，视频事项静默归档。离线显示 10:26 记录。切换场景同步所有实例。
- 详情含下一步和进展时间线。模拟场景切换不会清除 UU 绑定。

## UU 接入和限制

按 [UU 官方协议](https://github.com/uuyc-team/uuremote-integration-guide) 使用 4.42.0 起的 Android 客户端和 Windows/macOS 电脑。通过可解析的 VIEW Intent 定向到 `com.netease.uuremote`。无法打开时提示安装或升级。未做客户端证书固定或版本强校验，旧版可能能打开但不返回。

首次点“小窗查看电脑”或“远程接管”仅打开选机授权。绑定成功后须再次点击才连接。换绑失败或取消保留原电脑。解绑仅清除本机引用和待处理请求，停止等待也不会中断 UU 内的操作。小窗同样是真实远控，不能保证只读。全屏按协议没有回调，结果和异常在 UU 中查看。小窗返回 device_not_found 时清除失效引用。

只传协议所需字段，不传事项、人员、时间线或业务编号，不记录设备标识。设备引用使用 Android Keystore 密钥和 AES-GCM 加密后保存在应用私有存储。关闭应用备份。绑定 nonce 与小窗回调 state 使用随机 UUID，按请求类型、启动次数和单调时钟校验，10 分钟后失效。有效返回先消费再处理，过期、重复、参数冲突或非预期地址静默丢弃。自定义 scheme 可能被其他应用注册，随机状态无法证明回调来源。仅在可信环境使用调试包。进程被回收后返回可能落到列表，需重新进入详情。

## 构建与测试

在本目录运行。需要 Bash、zip、JDK（本机用 25，设置 JAVA_HOME 并将 bin 加入 PATH）、Android SDK Platform 36 和 Build Tools 36.0.0。设置 ANDROID_HOME 指向 SDK，macOS 默认使用 ~/Library/Android/sdk。

```sh
./gradlew clean build
./gradlew test
./gradlew assembleDebug
```

Gradle Wrapper 9.5.1 首次使用需下载发行包，缓存后可加 --offline。Gradle 使用 build.sh 直接调用 SDK 工具编译、对齐、签名和验证 APK，无 Android Gradle Plugin 或第三方运行时依赖。首次构建生成本地 mate-debug.keystore，仅供调试。同签名覆盖安装需保留该文件。

本机 Homebrew 可先执行 `export JAVA_HOME=/opt/homebrew/opt/openjdk@25` 和 `export PATH="$JAVA_HOME/bin:$PATH"`。Gradle 已缓存时可用 `./gradlew --offline test assembleDebug`。

JVM 测试覆盖六场景、前四件与分组、时间线、静默归档、UU 请求编码、模式、取消、错误、超时、重放和异常回调。构建脚本另验 APK 签名与对齐。尚需真机核验升级、桌面渲染、点击与返回、Keystore、进程恢复、UU 登录、换绑取消、解绑、缺失客户端、小窗权限及全屏连接。

## Mac 无线安装

手机和 Mac 连接同一可信 Wi-Fi，在 Android 11 及以上手机的开发者选项里打开无线调试。构建后双击本目录的「无线安装 Mate.command」，按提示输入配对窗口的地址及配对码，再输入无线调试主页的连接地址。核对型号确认后仅安装到指定设备。用完关闭无线调试。

0.1 旧版参考图　[组件实测](screenshots/widgets.png) · [列表](screenshots/list.png) · [详情](screenshots/detail.png)。截图来自 Android 15 模拟器的临时 AppWidgetHost，桌面留白由实际启动器决定。

### 一加 13T · ColorOS 17

长按桌面空白处 → 卡片 → 全部卡片 → 末尾的 # → 插件 → Mate。旧版升级不需要删除桌面组件。使用绑定入口时，按手机提示允许跳转到 UU，选好电脑后再次点小窗或全屏。小窗可能需要在系统设置中允许 UU 显示悬浮窗。

若系统可以解析链接但 Mate 提示无法打开 UU，检查清单中是否同时声明了 UU 包名的可见性与 uuremote 协议。Android 15 模拟器只声明协议时曾出现该问题。
