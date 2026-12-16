import assert from 'node:assert/strict';
import test from 'node:test';
import { parseScript, stringifyExportScript, stringifyScript, validateScript } from '../electron/script.js';
import { defaultReplaySettings } from '../src/types.js';

const legacyYaml = `version: 1
name: 旧脚本
platform: android
capabilities:
  udid: emulator-5554
steps:
  - id: step-1
    action: tap
    description: 点击登录
    target:
      locator:
        strategy: accessibility id
        value: 登录
      coordinate:
        xRatio: 0.5
        yRatio: 0.8
`;

test('旧版 v1 YAML 无需新字段即可解析', () => {
  const script = parseScript(legacyYaml);
  assert.equal(script.steps.length, 1);
  assert.equal(script.replay, undefined);
  assert.equal(defaultReplaySettings.locatorFallback, true);
});

test('新手势、断言与候选定位器可往返序列化', () => {
  const yaml = `version: 1
name: 新脚本
platform: ios
capabilities:
  bundleId: com.demo.app
replay:
  locatorFallback: false
steps:
  - id: s1
    action: doubleTap
    description: 双击
    note: 关键步骤
    target:
      locator:
        strategy: accessibility id
        value: item
      warning: 页面重复元素
      candidates:
        - locator:
            strategy: accessibility id
            value: item
          matches: 1
          unique: true
          score: 100
          role: recommended
          source: attribute
          verified: true
  - id: s2
    action: longPress
    description: 长按
    duration: 800
    target:
      locator:
        strategy: id
        value: item
  - id: s3
    action: pinch
    description: 放大
    direction: out
    scale: 2
    duration: 600
  - id: s4
    action: wait
    description: 等待选中
    condition: checked
    timeout: 3000
    target:
      locator:
        strategy: xpath
        value: //*[@name="check"]
`;
  const script = parseScript(yaml);
  assert.equal(script.steps.length, 4);
  assert.equal(script.replay?.locatorFallback, false);
  assert.equal(script.steps[0].note, '关键步骤');
  assert.equal(script.steps[0].target.candidates?.[0].role, 'recommended');
  assert.equal(script.steps[0].target.candidates?.[0].verified, true);
  assert.equal(script.steps[0].target.warning, '页面重复元素');
  const roundTrip = parseScript(stringifyScript(script));
  assert.deepEqual(roundTrip, script);
});

test('密码输入步骤的 secret 字段可往返', () => {
  const yaml = `version: 1
name: 密码
platform: android
capabilities: {}
steps:
  - id: pwd
    action: input
    description: 输入密码
    value: s3cret
    clearFirst: true
    secret: true
    target:
      locator:
        strategy: id
        value: com.demo:id/editPwd
`;
  const script = parseScript(yaml);
  const step = script.steps[0];
  assert.equal(step.action, 'input');
  if (step.action === 'input') {
    assert.equal(step.secret, true);
    assert.equal(step.value, 's3cret');
  }
  assert.deepEqual(parseScript(stringifyScript(script)), script);
});

test('导出 YAML 只保留选定的定位方式和显式断言', () => {
  const yaml = `version: 1
name: 导出脚本
platform: android
capabilities: {}
replay:
  timeout: 5000
  locatorFallback: true
  coordinateFallback: true
steps:
  - id: s1
    action: tap
    description: 点击登录
    policy:
      timeout: 3000
      locatorFallback: true
      coordinateFallback: true
    target:
      label: 登录
      locator:
        strategy: accessibility id
        value: 登录
      coordinate:
        xRatio: 0.5
        yRatio: 0.8
      bounds:
        x: 10
        y: 20
        width: 30
        height: 40
      warning: 页面存在重复元素
      verifiedAt: 1730000000000
      candidates:
        - locator:
            strategy: id
            value: com.demo:id/login
          matches: 1
          unique: true
          score: 90
          role: alternative
          source: resource-id
  - id: s2
    action: wait
    description: 等待登录完成
    timeout: 3000
    target:
      locator:
        strategy: id
        value: com.demo:id/home
`;
  const exported = parseScript(stringifyExportScript(parseScript(yaml)));
  const target = exported.steps[0].target;
  assert.deepEqual(target, { label: '登录', locator: { strategy: 'accessibility id', value: '登录' } });
  assert.equal(exported.steps[0].policy?.timeout, 3000);
  assert.equal(exported.steps[0].policy?.locatorFallback, undefined);
  assert.equal(exported.steps[0].policy?.coordinateFallback, undefined);
  assert.equal(exported.replay?.timeout, 5000);
  assert.equal(exported.replay?.locatorFallback, undefined);
  assert.equal(exported.replay?.coordinateFallback, undefined);
  const assertion = exported.steps[1];
  assert.equal(assertion.action, 'wait');
  if (assertion.action === 'wait') {
    assert.equal(assertion.condition, 'exists');
    assert.equal(assertion.expect, undefined);
    assert.equal(assertion.match, undefined);
  }
});

test('文本断言缺少期望值时不生成导出 YAML', () => {
  const script = parseScript(`version: 1
name: 无效断言
platform: android
capabilities: {}
steps:
  - id: s1
    action: wait
    description: 等待文案
    condition: text
    timeout: 3000
    target:
      locator:
        strategy: id
        value: com.demo:id/title
`);
  assert.throws(() => stringifyExportScript(script), /必须填写期望值/);
});

test('只有坐标的步骤保留坐标，缺少定位方式的步骤拒绝导出', () => {
  const coordinateScript = parseScript(`version: 1
name: 坐标步骤
platform: android
capabilities: {}
steps:
  - id: s1
    action: tap
    description: 点击画布
    target:
      label: 画布
      coordinate:
        xRatio: 0.25
        yRatio: 0.75
      candidates:
        - locator:
            strategy: xpath
            value: //*[@bounds="[1,2][3,4]"]
          matches: 1
          unique: false
          score: 20
          role: brittle
          source: xpath
`);
  const exported = parseScript(stringifyExportScript(coordinateScript));
  assert.deepEqual(exported.steps[0].target, { label: '画布', coordinate: { xRatio: 0.25, yRatio: 0.75 } });

  const missingTarget = parseScript(`version: 1
name: 缺少定位
platform: android
capabilities: {}
steps:
  - id: s1
    action: tap
    description: 点击未知目标
    target: {}
`);
  assert.throws(() => stringifyExportScript(missingTarget), /没有选定的定位方式/);
});

test('未知定位策略与未知动作被拒绝', () => {
  assert.throws(() => parseScript(`version: 1
name: bad
platform: android
capabilities: {}
steps:
  - id: s1
    action: tap
    description: 点击
    target:
      locator:
        strategy: magic
        value: x
`));
  assert.throws(() => parseScript(`version: 1
name: bad
platform: android
capabilities: {}
steps:
  - id: s1
    action: explode
    description: 未知
`));
});

test('相对坐标模式与比例滑动可往返并导出确定性 YAML', () => {
  const yaml = `version: 1
name: 坐标脚本
platform: android
capabilities:
  appPackage: com.demo
steps:
  - id: s1
    action: tap
    description: 坐标点击
    target:
      mode: coordinate
      label: 画布按钮
      locator:
        strategy: id
        value: ignored
      coordinate:
        xRatio: 0.5
        yRatio: 0.8
  - id: s2
    action: input
    description: 坐标输入
    value: abc
    clearFirst: true
    target:
      mode: coordinate
      coordinate:
        xRatio: 0.4
        yRatio: 0.6
  - id: s3
    action: swipe
    description: 相对滑动
    direction: up
    duration: 400
    startRatio:
      xRatio: 0.5
      yRatio: 0.8
    endRatio:
      xRatio: 0.5
      yRatio: 0.2
`;
  const parsed = parseScript(yaml);
  const exported = parseScript(stringifyExportScript(parsed));
  assert.deepEqual(exported.steps[0].target, { label: '画布按钮', mode: 'coordinate', coordinate: { xRatio: 0.5, yRatio: 0.8 } });
  assert.deepEqual(exported.steps[1].target, { mode: 'coordinate', coordinate: { xRatio: 0.4, yRatio: 0.6 } });
  const swipeStep = exported.steps[2];
  assert.equal(swipeStep.action, 'swipe');
  if (swipeStep.action === 'swipe') {
    assert.deepEqual(swipeStep.startRatio, { xRatio: 0.5, yRatio: 0.8 });
    assert.deepEqual(swipeStep.endRatio, { xRatio: 0.5, yRatio: 0.2 });
  }
});

test('带元素锚点的滑动步骤通过 schema 校验并保留 target', () => {
  const parsed = validateScript({
    version: 1,
    name: '滑动锚定',
    platform: 'android',
    capabilities: { appPackage: 'com.demo.app' },
    steps: [
      {
        id: 's1',
        action: 'swipe',
        description: '右滑条目',
        direction: 'right',
        duration: 1455,
        start: { x: 107, y: 814 },
        end: { x: 546, y: 819 },
        startRatio: { xRatio: 0.0991, yRatio: 0.3358 },
        endRatio: { xRatio: 0.5056, yRatio: 0.3379 },
        target: { locator: { strategy: 'id', value: 'com.demo.app:id/row' }, bounds: { x: 0, y: 780, width: 1080, height: 140 } },
      },
    ],
  });
  const step = parsed.steps[0];
  assert.equal(step.action, 'swipe');
  if (step.action === 'swipe') {
    assert.equal(step.target?.locator?.value, 'com.demo.app:id/row');
    assert.deepEqual(step.target?.bounds, { x: 0, y: 780, width: 1080, height: 140 });
  }
});

test('delayBefore 校验：合法值保留、超范围拒绝、缺省兼容旧 YAML', () => {
  const base = {
    version: 1 as const,
    name: '延迟',
    platform: 'android' as const,
    capabilities: { appPackage: 'com.demo.app' },
  };
  const swipe = { id: 's1', action: 'swipe' as const, description: '滑', direction: 'up' as const, duration: 520, startRatio: { xRatio: 0.5, yRatio: 0.8 }, endRatio: { xRatio: 0.5, yRatio: 0.2 } };
  // 合法值
  const withDelay = validateScript({ ...base, steps: [{ ...swipe, delayBefore: 1500 }] });
  assert.equal(withDelay.steps[0].delayBefore, 1500);
  // 0 等价于不等待
  const withZero = validateScript({ ...base, steps: [{ ...swipe, delayBefore: 0 }] });
  assert.equal(withZero.steps[0].delayBefore, 0);
  // 缺省（旧 YAML）通过且为 undefined
  const withoutDelay = validateScript({ ...base, steps: [swipe] });
  assert.equal(withoutDelay.steps[0].delayBefore, undefined);
  // 超范围拒绝
  assert.throws(() => validateScript({ ...base, steps: [{ ...swipe, delayBefore: 10001 }] }));
  assert.throws(() => validateScript({ ...base, steps: [{ ...swipe, delayBefore: -1 }] }));
});
