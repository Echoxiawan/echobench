import assert from 'node:assert/strict';
import test from 'node:test';
import { buildAdbInputArgs, parseFocusedDisplayId, parseFocusedDisplayInfo } from '../server/android-display.js';

test('MuMu 12 多屏场景：主屏 0 停在桌面、焦点 App 跑在 display 8 时准确选择 display 8', () => {
  const dumpsys = `
WINDOW MANAGER DISPLAY CONTENTS (dumpsys window displays)
  Display: mDisplayId=0 (organized)
    init=900x1600 320dpi cur=900x1600
    mCurrentFocus=Window{a1b2c3 u0 com.netease.mumu.launcher/com.android.launcher3.Launcher}
    mFocusedApp=ActivityRecord{111 u0 com.netease.mumu.launcher/.Launcher t1}

  Display: mDisplayId=8 (organized)
    init=900x1600 320dpi cur=900x1600
    mCurrentFocus=Window{d4e5f6 u0 com.android.settings/com.android.settings.SubSettings}
    mFocusedApp=ActivityRecord{222 u0 com.android.settings/.SubSettings t12}

  Display: mDisplayId=9 (organized)
    init=900x1600 320dpi cur=900x1600
    mCurrentFocus=null
    mFocusedApp=ActivityRecord{333 u0 com.example.demo/.MainActivity t15}
`;
  const info = parseFocusedDisplayInfo(dumpsys);
  assert.equal(info.displayId, 8);
  assert.deepEqual(info.displayIds, [0, 8, 9]);
  assert.equal(info.focusedPackage, 'com.android.settings');
});

test('系统显式声明 mTopFocusedDisplayId 时精准选择该虚拟屏', () => {
  const dumpsys = `
  mTopFocusedDisplayId=9
  Display: mDisplayId=0 (organized)
    mCurrentFocus=Window{a1 u0 com.android.launcher3/.Launcher}
  Display: mDisplayId=8 (organized)
    mCurrentFocus=Window{b2 u0 com.android.settings/.SubSettings}
  Display: mDisplayId=9 (organized)
    mCurrentFocus=Window{c3 u0 com.tencent.mm/.ui.LauncherUI}
`;
  assert.equal(parseFocusedDisplayId(dumpsys), 9);
});

test('单屏普通设备或切回主屏桌面时返回 display 0', () => {
  const singleDisplay = `
  Display: mDisplayId=0 (organized)
    mCurrentFocus=Window{123 u0 com.example.app/.HomeActivity}
`;
  assert.equal(parseFocusedDisplayId(singleDisplay), 0);

  const backToHome = `
  Display: mDisplayId=0 (organized)
    mCurrentFocus=Window{a1 u0 com.android.launcher3/.Launcher}
  Display: mDisplayId=8 (organized)
    mCurrentFocus=null
    mFocusedApp=null
`;
  assert.equal(parseFocusedDisplayId(backToHome), 0);
});

test('空输出或非预期文本安全回退到 display 0', () => {
  assert.equal(parseFocusedDisplayId(''), 0);
  assert.equal(parseFocusedDisplayId('unexpected output'), 0);
});

test('adb input 参数在非 0 号虚拟屏自动附加 -d <displayId>', () => {
  assert.deepEqual(
    buildAdbInputArgs('emulator-5554', 0, ['tap', '100', '200']),
    ['-s', 'emulator-5554', 'shell', 'input', 'tap', '100', '200'],
  );
  assert.deepEqual(
    buildAdbInputArgs('emulator-5554', 8, ['tap', '100', '200']),
    ['-s', 'emulator-5554', 'shell', 'input', '-d', '8', 'tap', '100', '200'],
  );
  assert.deepEqual(
    buildAdbInputArgs('emulator-5554', 9, ['keyevent', '4']),
    ['-s', 'emulator-5554', 'shell', 'input', '-d', '9', 'keyevent', '4'],
  );
});
