#!/bin/zsh
set -eu
cd "${0:A:h}"
adb="${ANDROID_HOME:-$HOME/Library/Android/sdk}/platform-tools/adb"
apk=build/outputs/apk/debug/mate-debug.apk
[[ -x "$adb" ]] || { echo "找不到 $adb"; exit 1; }
[[ -f "$apk" ]] || { echo "请先构建 Mate 调试包"; exit 1; }
echo '请在可信 Wi-Fi 下打开手机的开发者选项 → 无线调试。'
echo '首次配对请点「使用配对码配对设备」，接下来在本机输入配对码。'
read -r 'pair?配对窗口的 IP:端口（已配对直接回车）> '
if [[ -n "$pair" ]]; then
  "$adb" pair "$pair"
fi
echo '回到无线调试主页面，查看「IP 地址和端口」，这里的端口通常与配对端口不同。'
read -r 'target?连接 IP:端口 > '
[[ "$target" == *:<1-65535> && "$target" != -* ]] || { echo '地址格式应为 IP:端口'; exit 1; }
"$adb" connect "$target"
model=$("$adb" -s "$target" shell getprop ro.product.model)
read -r "answer?确认将模拟版 Mate 安装到 $model ($target)？[y/N] "
if [[ "$answer" == [yY] ]]; then
  "$adb" -s "$target" install -r "$apk"
  "$adb" -s "$target" shell am start -n cn.superagent.mate/.MainActivity
  echo '长按手机桌面空白处，在小组件中搜索 Mate。体验完建议关闭无线调试。'
fi
