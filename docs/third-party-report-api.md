# EchoBench 第三方测试报告上报 API 接入文档

> 协议版本：`reportVersion = 1`  
> 适用对象：需要接收 EchoBench 批量回放自动化测试结果的第三方质量平台、CI/CD 系统或业务后端研发人员。

---

## 1. 概述与接入流程

EchoBench 批量回放支持**流式实时上报**：在多设备并发执行批量 YAML 用例的过程中，**每台设备每执行完 1 条用例，EchoBench 会立即异步推送 1 条 JSON 报告**到第三方 HTTP 接口，不等待整批任务结束，也不阻塞设备继续执行后续用例。

### 对接步骤

1. **第三方开发 1 个 HTTP 接口**（例如 `POST https://your-domain.com/api/echobench/report`），接收 JSON Body。
2. **区分两类事件**：
   - `eventType = "ping"`：用户在 EchoBench 点击「测试接口连接」时发送，校验鉴权后直接返回 HTTP `200`；
   - `eventType = "case.finished"`：单条用例执行完成后发送的正式测试报告，按 `executionId` 做幂等入库后返回 HTTP `200`。
3. **在 EchoBench 批量回放界面配置**：
   - 开启「第三方 API 实时上报」；
   - 填入接口地址、请求方式（默认 `POST`）、可选鉴权请求头（Headers）与附加业务字段（`meta`）；
   - 点击「测试接口连接」确认返回 `200 OK`，即可开始批量回放并实时接收报告。

---

## 2. 传输协议与默认参数

| 配置项 | 默认值 | 说明 |
| --- | --- | --- |
| 请求方法（Method） | `POST` | 支持客户端切换为 `PUT` |
| 内容类型（Content-Type） | `application/json` | 固定 UTF-8 JSON，直接作为 HTTP Request Body 发送 |
| 自定义请求头（Headers） | 无（可选配置） | 支持在客户端配置任意鉴权头，如 `Authorization: Bearer <token>`、`X-Api-Key: <key>` |
| 单次请求超时（Timeout） | `10000 ms`（10 秒） | 可在客户端配置，建议服务端在 1~3 秒内完成响应 |
| 失败自动重试（Retries） | `2` 次（共最多 `3` 次） | 指数退避重试，间隔依次为 `1000 ms`、`2000 ms`（单次上限 `4000 ms`） |
| 手动补推 | 支持 | 自动重试全部失败后，用户可在 EchoBench 界面点击「重试上报」再次推送同一条记录 |
| 成功判定 | HTTP `2xx` | 任意 `200`~`299` 状态码均视为上报成功；非 `2xx` 或网络超时视为失败 |
| 并发特性 | 多设备并发推送 | 多台设备同时完成用例时可能并发请求同一接口，服务端需支持并发写入 |

### 请求头示例

```http
POST /api/echobench/report HTTP/1.1
Host: your-domain.com
Content-Type: application/json
Authorization: Bearer <your-token>
```

---

## 3. 接口事件定义

第三方只需提供**单个 URL**，通过请求体顶层的 `eventType` 字段区分事件类型。

### 3.1 连通性探测事件（`eventType = "ping"`）

触发时机：用户在 EchoBench 界面点击「测试接口连接」。

#### 请求 Body 示例

```json
{
  "reportVersion": 1,
  "eventType": "ping",
  "source": "echobench",
  "sentAt": "2026-12-03T15:30:00.123+08:00",
  "meta": {
    "packageId": "",
    "platform": "android",
    "batchId": "",
    "batchName": ""
  }
}
```

#### 字段说明

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `reportVersion` | `number` | 是 | 协议版本号，固定为 `1` |
| `eventType` | `string` | 是 | 固定为 `"ping"` |
| `source` | `string` | 是 | 固定为 `"echobench"` |
| `sentAt` | `string` | 是 | 发送时间，带时区偏移的 ISO 8601 字符串 |
| `meta` | `Record<string, string>` | 是 | 当前客户端配置的附加业务字段原值（未填写时可能为空字符串） |

#### 服务端处理要求

- 校验请求头鉴权（如需要）；
- 识别 `eventType === "ping"` 后直接返回 HTTP `200`，**不要写入正式测试报告表**。

---

### 3.2 单条用例执行完成事件（`eventType = "case.finished"`）

触发时机：批量回放中某台设备完成 1 条 YAML 用例（无论通过或失败）时立刻推送。

#### 请求 Body 示例（执行通过）

```json
{
  "reportVersion": 1,
  "eventType": "case.finished",
  "runId": "batch-20261203-153012-ab12",
  "executionId": "exec-001-k9p3m2",
  "dispatchMode": "matrix",
  "platform": "android",
  "caseId": "case-uuid-001",
  "title": "01-登录流程",
  "fileName": "01-login.yaml",
  "device": {
    "deviceId": "RFCW1234567",
    "name": "SM S9180",
    "platform": "android",
    "simulator": false,
    "resolution": "1080x2340"
  },
  "status": "passed",
  "startedAt": "2026-12-03T15:30:15.100+08:00",
  "finishedAt": "2026-12-03T15:30:28.450+08:00",
  "durationMs": 13350,
  "initialPage": {
    "strategy": "restart_app",
    "status": "passed",
    "durationMs": 1820,
    "message": null
  },
  "error": null,
  "steps": [
    {
      "index": 1,
      "action": "tap",
      "description": "点击登录按钮",
      "targetMode": "locator",
      "target": "id=com.example.app:id/btn_login",
      "status": "passed",
      "durationMs": 420,
      "attempts": 1,
      "retried": 0,
      "waitedMs": 0,
      "message": null
    },
    {
      "index": 2,
      "action": "input",
      "description": "输入手机号",
      "targetMode": "coordinate",
      "target": "ratio(0.5000, 0.3420)",
      "status": "passed",
      "durationMs": 860,
      "attempts": 1,
      "retried": 0,
      "waitedMs": 0,
      "message": null
    },
    {
      "index": 3,
      "action": "assertText",
      "description": "断言进入首页",
      "targetMode": "locator",
      "target": "accessibilityId=首页",
      "status": "passed",
      "durationMs": 310,
      "attempts": 1,
      "retried": 0,
      "waitedMs": 0,
      "message": null
    }
  ],
  "meta": {
    "packageId": "com.example.app",
    "platform": "android",
    "batchId": "batch-20261203-153012-ab12",
    "batchName": "每日回归批次"
  }
}
```

#### 请求 Body 示例（执行失败）

```json
{
  "reportVersion": 1,
  "eventType": "case.finished",
  "runId": "batch-20261203-153012-ab12",
  "executionId": "exec-002-x8q1n4",
  "dispatchMode": "matrix",
  "platform": "ios",
  "caseId": "case-uuid-002",
  "title": "02-下单支付",
  "fileName": "02-checkout.yaml",
  "device": {
    "deviceId": "00008101-000175502280001E",
    "name": "iPhone 12 Mini",
    "platform": "ios",
    "simulator": false,
    "resolution": "375x812"
  },
  "status": "failed",
  "startedAt": "2026-12-03T15:30:30.000+08:00",
  "finishedAt": "2026-12-03T15:30:44.210+08:00",
  "durationMs": 14210,
  "initialPage": {
    "strategy": "restart_app",
    "status": "passed",
    "durationMs": 2100,
    "message": null
  },
  "error": "未找到目标控件：accessibilityId=提交订单",
  "steps": [
    {
      "index": 1,
      "action": "tap",
      "description": "点击提交订单",
      "targetMode": "locator",
      "target": "accessibilityId=提交订单",
      "status": "failed",
      "durationMs": 10050,
      "attempts": 3,
      "retried": 2,
      "waitedMs": 10000,
      "message": "未找到目标控件：accessibilityId=提交订单"
    }
  ],
  "meta": {
    "packageId": "com.example.iosapp",
    "platform": "ios",
    "batchId": "batch-20261203-153012-ab12",
    "batchName": "batch-20261203-153012-ab12"
  }
}
```

---

## 4. 全字段数据字典（`case.finished`）

### 4.1 顶层字段

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `reportVersion` | `number` | 是 | 协议版本号，当前固定为 `1` |
| `eventType` | `string` | 是 | 固定为 `"case.finished"` |
| `runId` | `string` | 是 | 批次唯一 ID，同一次批量回放中所有设备、所有用例共享该值 |
| `executionId` | `string` | 是 | 本条用例执行记录的唯一 ID，**务必作为幂等去重主键** |
| `dispatchMode` | `string` | 是 | 分发策略：`"matrix"`（多机同测）或 `"shard"`（分片均衡） |
| `platform` | `string` | 是 | 测试平台：`"android"` 或 `"ios"` |
| `caseId` | `string` | 是 | 用例在本次队列中的标识 |
| `title` | `string` | 是 | 用例标题（来自 YAML 的 `name`，缺省为文件名） |
| `fileName` | `string` | 是 | YAML 用例文件名（例如 `01-login.yaml`） |
| `device` | `object` | 是 | 执行该用例的设备信息，见 4.2 |
| `status` | `string` | 是 | 用例最终状态：`"passed"`（通过）或 `"failed"`（失败） |
| `startedAt` | `string` | 是 | 用例开始时间（ISO 8601，含时区偏移） |
| `finishedAt` | `string` | 是 | 用例结束时间（ISO 8601，含时区偏移） |
| `durationMs` | `number` | 是 | 用例总耗时（毫秒，非负整数） |
| `initialPage` | `object` | 是 | 用例执行前「统一初始页面」复位结果，见 4.3 |
| `error` | `string \| null` | 是 | 失败时的错误摘要；通过时为 `null` |
| `steps` | `Array<object>` | 是 | 步骤级执行明细列表，见 4.4（若在初始页复位阶段就失败，可能为空数组 `[]`） |
| `meta` | `Record<string, string>` | 否 | 附加业务字段，见 4.5（若用户在客户端删除了全部 `meta` 字段，则不传该键） |

### 4.2 `device` 对象

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `deviceId` | `string` | 是 | 设备唯一标识（Android 为 `adb` 序列号，iOS 为 UDID） |
| `name` | `string` | 是 | 设备名称或型号 |
| `platform` | `string` | 是 | `"android"` 或 `"ios"` |
| `simulator` | `boolean` | 否 | 是否为模拟器（iOS 模拟器为 `true`，真机为 `false` 或省略） |
| `resolution` | `string` | 是 | 设备屏幕尺寸，格式 `"{width}x{height}"`（例如 `"1080x2340"`、`"375x812"`） |

### 4.3 `initialPage` 对象

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `strategy` | `string` | 是 | 复位策略：`"restart_app"`（默认，重启应用到首页）、`"deeplink"`、`"setup_yaml"`、`"activate_only"`、`"none"` |
| `status` | `string` | 是 | `"passed"` / `"failed"` / `"skipped"` |
| `durationMs` | `number` | 是 | 复位耗时（毫秒） |
| `message` | `string \| null` | 是 | 复位失败或跳过原因；正常时为 `null` |

### 4.4 `steps[]` 步骤明细

| 字段 | 类型 | 必填 | 说明 |
| --- | --- | --- | --- |
| `index` | `number` | 是 | 步骤序号（从 `1` 开始递增） |
| `action` | `string` | 是 | 动作类型：`tap` / `doubleTap` / `longPress` / `pinch` / `input` / `swipe` / `back` / `wait` / `waitForElement` / `assertExists` / `assertNotExists` / `assertText` |
| `description` | `string` | 是 | 步骤可读描述 |
| `targetMode` | `string` | 否 | 定位模式：`"locator"`（控件定位）、`"coordinate"`（相对比例坐标）、`"gesture"`（滑动/返回手势）；`wait` 等无目标动作会省略 |
| `target` | `string` | 否 | 目标标识：控件模式形如 `"id=xxx"` / `"accessibilityId=xxx"` / `"xpath=..."`，坐标模式形如 `"ratio(0.5000, 0.3420)"` |
| `status` | `string` | 是 | 步骤结果：`"passed"` / `"failed"` / `"skipped"` / `"stopped"` |
| `durationMs` | `number` | 是 | 步骤执行耗时（毫秒） |
| `attempts` | `number` | 是 | 实际尝试次数 |
| `retried` | `number` | 是 | 失败重试次数 |
| `waitedMs` | `number` | 是 | 等待耗时（毫秒） |
| `message` | `string \| null` | 是 | 失败错误信息或附加说明；成功时为 `null` |

### 4.5 `meta` 附加业务字段（默认预置 4 个字段）

EchoBench 默认预置以下 4 个业务字段，用户可在界面修改默认值、留空自动填充，或自由增删任意自定义键值对：

| 字段名 | 类型 | 默认行为（用户留空时的运行时自动回填规则） |
| --- | --- | --- |
| `packageId` | `string` | 自动回填目标应用包标识（Android 取 `appPackage`，iOS 取 `bundleId`；优先取「统一初始页面」配置，其次取 YAML 用例内包名） |
| `platform` | `string` | 自动与上方目标平台联动，回填 `"android"` 或 `"ios"` |
| `batchId` | `string` | 自动回填当前批次的 `runId` |
| `batchName` | `string` | 若用户在界面填写了自定义批次名（如 `"每日回归批次"`）则原样透传；留空则自动回填 `runId` |

> **兼容性提醒**：由于用户可在界面增删 `meta` 字段，服务端解析 `meta` 时请按**可选 Map/Dictionary** 处理，不要因某个键缺失或出现额外自定义键而报 `400` 错误。

---

## 5. 响应规范与错误处理

EchoBench 仅以 **HTTP 状态码**判定本次推送是否成功，对响应体格式没有强约束。

### 成功响应（推荐）

```http
HTTP/1.1 200 OK
Content-Type: application/json

{
  "code": 0,
  "message": "ok",
  "executionId": "exec-001-k9p3m2"
}
```

### 失败响应

返回 `4xx` / `5xx` 状态码时，EchoBench 会截取响应体前 `120` 个字符作为错误摘要记录并展示在界面上，便于排查问题。例如：

```http
HTTP/1.1 401 Unauthorized
Content-Type: application/json

{
  "code": 401,
  "message": "invalid bearer token"
}
```

---

## 6. 防重幂等与服务端设计最佳实践

### 6.1 如何防止重复数据（必做）

EchoBench 每执行完 1 条「设备 × 用例」会生成全局唯一的 `executionId`（例如 `exec-001-k9p3m2`）：
- 网络超时自动重试（默认最多 3 次）或用户在界面点击「重试上报」时，重发请求携带的 `executionId` **完全相同**；
- 不同设备执行同一条用例，或后续发起的新批次，都会生成新的 `executionId`，不会误判重复。

建议按以下三层策略落地防重：

1. **数据库唯一索引兜底（必做）**  
   对 `execution_id` 建 `UNIQUE` 唯一索引，写入时做幂等插入：

   **MySQL**：
   ```sql
   -- 建表时添加唯一索引
   UNIQUE KEY uk_execution_id (execution_id)

   -- 方式 A：已存在则忽略（推荐，重试报文与首次一致）
   INSERT IGNORE INTO echobench_case_reports (execution_id, run_id, status, raw_payload)
   VALUES (?, ?, ?, ?);

   -- 方式 B：已存在则覆盖更新
   INSERT INTO echobench_case_reports (execution_id, run_id, status, raw_payload)
   VALUES (?, ?, ?, ?)
   ON DUPLICATE KEY UPDATE updated_at = NOW();
   ```

   **PostgreSQL**：
   ```sql
   INSERT INTO echobench_case_reports (execution_id, run_id, status, raw_payload)
   VALUES ($1, $2, $3, $4)
   ON CONFLICT (execution_id) DO NOTHING;
   ```

2. **防止下游副作用重复触发（推荐）**  
   如果收到报告后还要触发**发送群通知、累加批次统计计数**等副作用操作，务必仅在**首次成功入库**时触发（例如判断数据库 `affected_rows == 1`，或先用 Redis `SET echobench:dedup:{executionId} 1 NX EX 86400` 抢锁）。

3. **同一用例重复执行的防重与覆盖策略（按业务场景选择）**  
   先明确识别「同一用例」的稳定字段：
   - **不要使用 `caseId` 跨批次判重**：`caseId` 是 EchoBench 每次导入队列时生成的临时 ID，重新导入后会变化；
   - **识别同一用例应使用 `fileName`**（推荐团队保持 YAML 文件名唯一，如 `01-login.yaml`）或 `title`；
   - **多机同测时必须包含 `device.deviceId`**，否则同一批次内不同手机跑同一用例会互相覆盖。

   针对「同一用例被重复执行」的 3 种常见场景，第三方可按自身平台口径选择唯一键：

   | 重复执行场景 | 推荐唯一键 | 处理方式 |
   | --- | --- | --- |
   | **① 同一批次内，同设备重跑同一用例**（例如补跑失败用例并指定了相同 `meta.batchId`） | `(batch_id, device_id, file_name)`<br>（`batch_id` 取 `meta.batchId \|\| runId`） | `UPSERT` 覆盖为最新一次执行结果（可选增加 `retry_count` 记录重跑次数，或把每次明细另存流水表） |
   | **② 跨批次重跑同一用例，但平台需要看历史趋势**（最常见） | 流水表：`execution_id`<br>汇总视图：按 `(package_id, platform, device_id, file_name)` 取最新 `finished_at` | 每次执行都完整留痕入库，前端列表默认展示最新一条，点详情可查看历次执行记录 |
   | **③ 跨批次重跑同一用例，且平台只保留最新一条** | `(package_id, platform, device_id, file_name)` | `UPSERT` 直接覆盖旧记录，仅比较 `finished_at >= existing.finished_at` 时更新，避免乱序到达的旧请求覆盖新结果 |

   **MySQL 覆盖最新结果示例（以场景 ① 同批次同设备重跑为例）**：
   ```sql
   -- 建表唯一索引
   UNIQUE KEY uk_batch_device_case (batch_id, device_id, file_name)

   -- 仅当新报文 finished_at 更晚时覆盖，防止并发乱序回滚为旧结果
   INSERT INTO echobench_case_latest (
     batch_id, device_id, file_name, execution_id, status, finished_at, run_count, raw_payload
   ) VALUES (?, ?, ?, ?, ?, ?, 1, ?)
   ON DUPLICATE KEY UPDATE
     execution_id = IF(VALUES(finished_at) >= finished_at, VALUES(execution_id), execution_id),
     status       = IF(VALUES(finished_at) >= finished_at, VALUES(status), status),
     raw_payload  = IF(VALUES(finished_at) >= finished_at, VALUES(raw_payload), raw_payload),
     finished_at  = GREATEST(finished_at, VALUES(finished_at)),
     run_count    = IF(VALUES(execution_id) <> execution_id, run_count + 1, run_count);
   ```

4. **重复请求务必返回 HTTP `200 OK`（关键）**  
   当服务端识别到 `executionId` 已处理过时，**切勿返回 `409 Conflict` 或 `500`**，应直接返回 **HTTP `200 OK`**（例如 `{"code": 0, "message": "already processed"}`）。因为 EchoBench 仅以 HTTP `2xx` 判定上报成功；若返回非 `2xx`，客户端会认为失败并继续重试。

### 6.2 聚合、响应时效与兼容性

1. **批次聚合查询**：使用 `run_id`（或 `meta.batchId`）聚合同一批次下的所有用例记录，按 `status` 统计通过/失败数，按 `device.deviceId` 展示各设备执行明细。
2. **快速响应、异步后处理**：收到报告后先完成幂等落库并尽快返回 `200`（建议 1~3 秒内，避免超过默认 10 秒超时），耗时统计或通知交由异步任务处理。
3. **向前兼容**：解析 JSON 时忽略未知新增字段，后续若协议发生破坏性升级将通过递增 `reportVersion` 区分。

### 6.3 推荐数据库表结构参考（MySQL / PostgreSQL 通用思路）

| 列名 | 类型 | 索引 | 来源字段 |
| --- | --- | --- | --- |
| `execution_id` | `VARCHAR(64)` | `UNIQUE`（幂等主键） | `executionId` |
| `run_id` | `VARCHAR(64)` | `INDEX` | `runId` |
| `batch_id` | `VARCHAR(64)` | `INDEX` | `meta.batchId ?? runId` |
| `batch_name` | `VARCHAR(128)` | — | `meta.batchName ?? runId` |
| `package_id` | `VARCHAR(128)` | `INDEX` | `meta.packageId` |
| `platform` | `VARCHAR(16)` | `INDEX` | `platform` |
| `dispatch_mode` | `VARCHAR(16)` | — | `dispatchMode` |
| `device_id` | `VARCHAR(128)` | `INDEX` | `device.deviceId` |
| `device_name` | `VARCHAR(128)` | — | `device.name` |
| `case_title` | `VARCHAR(255)` | — | `title` |
| `file_name` | `VARCHAR(255)` | — | `fileName` |
| `status` | `VARCHAR(16)` | `INDEX` | `status` |
| `duration_ms` | `INT` | — | `durationMs` |
| `error_message` | `TEXT` | — | `error` |
| `started_at` | `DATETIME` | — | `startedAt` |
| `finished_at` | `DATETIME` | — | `finishedAt` |
| `raw_payload` | `JSON` | — | 完整原始 JSON（含 `steps`、`initialPage`、`meta`） |

---

## 7. 多语言服务端参考实现

### 7.1 Node.js（Express）

```ts
import express from 'express';

const app = express();
app.use(express.json({ limit: '5mb' }));

const EXPECTED_TOKEN = process.env.ECHOBENCH_TOKEN || '';

app.post('/api/echobench/report', async (req, res) => {
  // 1. 可选鉴权校验
  if (EXPECTED_TOKEN && req.headers.authorization !== `Bearer ${EXPECTED_TOKEN}`) {
    return res.status(401).json({ code: 401, message: 'unauthorized' });
  }

  const body = req.body ?? {};

  // 2. 连通性探测事件，直接返回 200
  if (body.eventType === 'ping') {
    return res.status(200).json({ code: 0, message: 'pong' });
  }

  // 3. 正式报告校验
  if (body.eventType !== 'case.finished' || !body.executionId || !body.runId) {
    return res.status(400).json({ code: 400, message: 'invalid report payload' });
  }

  // 4. 幂等入库（按 body.executionId 做 upsert）
  // await db.upsertCaseReport(body);

  return res.status(200).json({
    code: 0,
    message: 'ok',
    executionId: body.executionId,
  });
});

app.listen(8080, () => console.log('Report receiver listening on :8080'));
```

### 7.2 Python（FastAPI）

```python
from typing import Any, Dict, Optional
from fastapi import FastAPI, Header, HTTPException
from pydantic import BaseModel

app = FastAPI()
EXPECTED_TOKEN = ""  # 按需配置


class EchoBenchPayload(BaseModel):
    reportVersion: int
    eventType: str
    runId: Optional[str] = None
    executionId: Optional[str] = None
    platform: Optional[str] = None
    status: Optional[str] = None
    meta: Optional[Dict[str, str]] = None

    class Config:
        extra = "allow"  # 保留其余字段并向前兼容


@app.post("/api/echobench/report")
async def receive_report(
    payload: EchoBenchPayload,
    authorization: Optional[str] = Header(default=None),
) -> Dict[str, Any]:
    if EXPECTED_TOKEN and authorization != f"Bearer {EXPECTED_TOKEN}":
        raise HTTPException(status_code=401, detail="unauthorized")

    if payload.eventType == "ping":
        return {"code": 0, "message": "pong"}

    if payload.eventType != "case.finished" or not payload.executionId or not payload.runId:
        raise HTTPException(status_code=400, detail="invalid report payload")

    raw_data = payload.model_dump()
    # TODO: 按 raw_data["executionId"] 幂等写入数据库
    return {"code": 0, "message": "ok", "executionId": payload.executionId}
```

### 7.3 Java（Spring Boot）

```java
@RestController
@RequestMapping("/api/echobench")
public class EchoBenchReportController {

    @PostMapping("/report")
    public ResponseEntity<Map<String, Object>> receiveReport(
            @RequestHeader(value = "Authorization", required = false) String auth,
            @RequestBody Map<String, Object> body) {

        String eventType = String.valueOf(body.getOrDefault("eventType", ""));
        if ("ping".equals(eventType)) {
            return ResponseEntity.ok(Map.of("code", 0, "message", "pong"));
        }

        if (!"case.finished".equals(eventType)
                || body.get("executionId") == null
                || body.get("runId") == null) {
            return ResponseEntity.badRequest()
                    .body(Map.of("code", 400, "message", "invalid report payload"));
        }

        String executionId = String.valueOf(body.get("executionId"));
        // TODO: 按 executionId 做幂等入库（UPSERT）

        return ResponseEntity.ok(Map.of(
                "code", 0,
                "message", "ok",
                "executionId", executionId
        ));
    }
}
```

---

## 8. 联调自测命令（`curl`）

第三方接口开发完成后，可直接运行以下两条命令验证：

### 测试 1：模拟 EchoBench「测试接口连接」（`ping`）

```bash
curl -i -X POST "https://your-domain.com/api/echobench/report" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <your-token>" \
  -d '{
    "reportVersion": 1,
    "eventType": "ping",
    "source": "echobench",
    "sentAt": "2026-12-03T15:30:00.123+08:00",
    "meta": {
      "packageId": "",
      "platform": "android",
      "batchId": "",
      "batchName": ""
    }
  }'
```

预期返回：HTTP `200 OK`。

### 测试 2：模拟单条用例上报（`case.finished`）

```bash
curl -i -X POST "https://your-domain.com/api/echobench/report" \
  -H "Content-Type: application/json" \
  -H "Authorization: Bearer <your-token>" \
  -d '{
    "reportVersion": 1,
    "eventType": "case.finished",
    "runId": "batch-20261203-153012-ab12",
    "executionId": "exec-001-k9p3m2",
    "dispatchMode": "matrix",
    "platform": "android",
    "caseId": "case-uuid-001",
    "title": "01-登录流程",
    "fileName": "01-login.yaml",
    "device": {
      "deviceId": "RFCW1234567",
      "name": "SM S9180",
      "platform": "android",
      "simulator": false,
      "resolution": "1080x2340"
    },
    "status": "passed",
    "startedAt": "2026-12-03T15:30:15.100+08:00",
    "finishedAt": "2026-12-03T15:30:28.450+08:00",
    "durationMs": 13350,
    "initialPage": {
      "strategy": "restart_app",
      "status": "passed",
      "durationMs": 1820,
      "message": null
    },
    "error": null,
    "steps": [
      {
        "index": 1,
        "action": "tap",
        "description": "点击登录按钮",
        "targetMode": "locator",
        "target": "id=com.example.app:id/btn_login",
        "status": "passed",
        "durationMs": 420,
        "attempts": 1,
        "retried": 0,
        "waitedMs": 0,
        "message": null
      }
    ],
    "meta": {
      "packageId": "com.example.app",
      "platform": "android",
      "batchId": "batch-20261203-153012-ab12",
      "batchName": "每日回归批次"
    }
  }'
```

预期返回：HTTP `200 OK`；连续执行两次该命令，数据库只应保留 1 条 `executionId = "exec-001-k9p3m2"` 的记录。
