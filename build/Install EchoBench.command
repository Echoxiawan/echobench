#!/bin/bash
set -u
export PATH="/usr/bin:/bin:/usr/sbin:/sbin:$PATH"

SOURCE_DIR="$(cd "$(/usr/bin/dirname "$0")" && pwd)"
SOURCE_APP="$SOURCE_DIR/EchoBench.app"
TARGET_DIR="/Applications"
TARGET_APP="$TARGET_DIR/EchoBench.app"

fail() {
  /usr/bin/osascript -e "display dialog \"$1\" buttons {\"确定\"} default button 1 with icon stop" >/dev/null 2>&1 || true
  exit 1
}

if [ ! -d "$SOURCE_APP" ]; then
  fail "未在当前磁盘映像中找到 EchoBench.app，请确认 DMG 完整挂载。"
fi

if [ ! -w "$TARGET_DIR" ]; then
  fail "没有写入“应用程序”文件夹的权限，请将 EchoBench.app 手动拖入“应用程序”文件夹。"
fi

# 退出正在运行的旧版本，等待主进程与本地服务完全退出。
if [ -e "$TARGET_APP" ]; then
  /usr/bin/osascript -e 'tell application "EchoBench" to quit' >/dev/null 2>&1 || true
  for _ in $(/usr/bin/seq 1 120); do
    /usr/bin/pgrep -f "$TARGET_APP/Contents/MacOS/" >/dev/null 2>&1 || break
    /bin/sleep 0.5
  done
  if /usr/bin/pgrep -f "$TARGET_APP/Contents/MacOS/" >/dev/null 2>&1; then
    fail "EchoBench 仍在运行，请先完全退出应用后重新运行安装脚本。"
  fi
fi

NEW_APP="$TARGET_DIR/.EchoBench.app.new.$$"
OLD_APP="$TARGET_DIR/.EchoBench.app.old.$$"
SELF_PATH="$0"

/bin/rm -rf "$NEW_APP"
if ! /usr/bin/ditto "$SOURCE_APP" "$NEW_APP"; then
  /bin/rm -rf "$NEW_APP"
  fail "安装失败：无法复制 EchoBench.app，请确认磁盘空间充足后重试。"
fi

if [ -e "$TARGET_APP" ]; then
  if ! /bin/mv "$TARGET_APP" "$OLD_APP"; then
    /bin/rm -rf "$NEW_APP"
    fail "安装失败：无法替换“应用程序”中的旧版本，请手动将 EchoBench.app 拖入“应用程序”文件夹。"
  fi
fi

if ! /bin/mv "$NEW_APP" "$TARGET_APP"; then
  if [ -e "$OLD_APP" ]; then /bin/mv "$OLD_APP" "$TARGET_APP"; fi
  /bin/rm -rf "$NEW_APP"
  fail "安装失败，已恢复旧版本。请手动将 EchoBench.app 拖入“应用程序”文件夹。"
fi

/bin/rm -rf "$OLD_APP"
/usr/bin/xattr -dr com.apple.quarantine "$TARGET_APP" >/dev/null 2>&1 || true
/usr/bin/open "$TARGET_APP"
/bin/rm -f "$SELF_PATH" 2>/dev/null || true
