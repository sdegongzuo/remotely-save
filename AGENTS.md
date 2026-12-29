# AGENTS.md

## 验证门禁

每完成一组优化，必须全部通过：
- `npm test`（`tests/**/*.ts` 与 `pro/tests/**/*.ts` 全绿，新增或修改逻辑需补齐单测）
- `npx tsc --noEmit --skipLibCheck`（零类型错误）
- `npm run build2`（esbuild 生产构建成功并输出 `main.js`，同步记录产物体积变化）

## 约定与注意事项

- 保持对已有用户配置（`data.json` 字段名及混淆格式）与 IndexedDB 历史数据格式向后兼容。
- 涉及加密格式（OpenSSL / RClone）时，只优化实现与并发，绝不改变密文格式与密钥派生算法。
- 包管理器优先使用 `pnpm`；如改动依赖，确认构建与测试均通过。
- **当前优化重心**：优先推进 **启动速度**（移动端实测基线：Android / Obsidian 1.16.2 下 `164 ms`，社区插件最慢；目标压至 `< 35 ms`）与 **S3 协议/同步性能与可靠性** 两条主线（见下方第二阶段架构路线图）。

---

## 第二阶段：启动速度与 S3 架构优化（10/10 已完成）

> 产物基线对比（`npm run build2` / `npm run build:s3`）：
> - 初始基线：`main.js` = `5,244,034 B`（5.00 MB）
> - 第一阶段后：`main.js` = `4,568,572 B`（4.36 MB）
> - 第二阶段后（全量 12 家云盘 + 懒加载）：`main.js` = `3,891,155 B`（3.71 MB，-25.8%，且启动阶段零非 S3 SDK 执行、零设置面板求值、零 `data.json` 写盘、零阻塞 IDB）
> - 第二阶段 S3 极速版（`npm run build:s3`）：`main.s3.js` = `723,463 B`（706 KB，-86.2%）

### 一、启动速度（Startup Speed）

- [x] **S1. 静态配置与 12 家云盘 SDK 解耦 + 按需懒加载架构**
  - 根因：esbuild 实测 `main.js`（4.57 MB）中仅 `box-typescript-sdk-gen` + `hash-wasm` 占 1.84 MB（40.3%）、`@azure/storage-blob` + `apache-arrow` 等占 ~700 KB（15.3%），非 S3 后端共占 ~65%，却在 `src/main.ts` / `src/fsGetter.ts` / `src/settings.ts` 中顶层静态引入并在每次启动同步解析执行。
  - 方案：拆分纯 `src/defaultConfigs.ts` 切断顶层 SDK 依赖，`src/fsGetter.ts` 与 OAuth 回调改为按需懒加载；新增 `npm run build:s3` 一键输出纯 S3 极速版（703 KB）。
  - 验收：全量包启动零非 S3 SDK 执行，`build:s3` 产物 703 KB，全部后端测试与构建通过。

- [x] **S2. 用轻量原生 Web Crypto SigV4 REST 客户端替换 `@aws-sdk/*` + `@smithy/*` + `mime-db`**
  - 根因：S3 仅使用 5 个 REST 接口，却背负 ~550 KB 的 AWS SDK / Smithy / `readable-stream` / `mime-db`（137 KB）及全局 `Buffer`/`process` polyfill。
  - 方案：实现 `src/s3Client.ts`（`crypto.subtle` HMAC-SHA256 / SHA-256 + `requestUrl` + `DOMParser`/纯 JS XML 解析 + RFC 1321 MD5）与 `src/mimeTypes.ts`，彻底移除 `@aws-sdk/*`、`@smithy/*` 与 `mime-types`。
  - 验收：SigV4 签名（含中文/特殊字符路径、query、path-style/virtual-host-style、reverseProxyNoSignUrl）与 XML 解析单测全绿，主包再减 ~527 KB。

- [x] **S3. 消除 `onload()` 串行阻塞 I/O、无条件回写磁盘与 10 表全量预建**
  - 根因：`loadSettings()` 每次启动无条件 `saveSettings()` 写盘；`onload()` 串行 `await` 配置/OAuth/IDB（一次性建 10 个 LocalForage 实例，含废弃表）/无用的 `upsertPluginVersionByVault()`。
  - 方案：`loadSettings()` 引入 dirty 标记仅在迁移/补默认值时写盘；`onload()` 仅做同步注册，通过 `onLayoutReady` 与 `ensureDBReady()` 延后 DB 初始化、状态栏回填、OAuth 过期检查与 `.gitignore` 检查；`createLazyInternalDBs()` 改为按需 getter 建表。
  - 验收：常态启动零 `data.json` 写入，`onload()` 零阻塞 IDB 事务，单测验证懒建表。

- [x] **S4. 消除顶层重求值：多语言惰性查表、原生 `RegExp(..., "u")` 与静态 SVG 图标**
  - 根因：`src/i18n.ts` 顶层对 255 KB 全部语言 JSON 做 `lodash/merge`；`xregexp`（146 KB）顶层初始化庞大 Unicode 表；`src/main.ts` / `src/settings.ts` 仅用 5 个图标却引入 `lucide` 并在启动时操作 DOM 序列化。
  - 方案：内联静态 SVG 常量移除 `lucide`；`I18n` 改为按当前语言惰性查表替代全量 `merge`；用 `compileUnicodeRegex`（原生 `RegExp(..., "u")` + 冗余转义降级）替换 `xregexp`。
  - 验收：i18n、正则过滤与 `isVaildText` 单测全绿，移除 `xregexp` 与 `lucide` 减少 ~217 KB。

- [x] **S5. 设置页与 RClone 5-Worker 池按需懒初始化**
  - 根因：`src/main.ts` 顶层静态绑定 3,029 行 `src/settings.ts` 及 8 个 Pro 设置页 + `qrcode`；`FakeFsEncrypt` 构造即同步拉起 5 个内联 Worker（73 KB × 5 份独立堆），即使 0 变更同步或仅检查密码。
  - 方案：新增极简 `src/settingsTab.ts` 外壳并在首次 `display()` 懒加载 `src/settings.ts`；`CipherRclone` 改为构造时 0 Worker、按负载弹性拉起 `1 → 5` 且 `closeResources()` 完整回收。
  - 验收：设置页功能完整，弹性 Worker 池单测验证 0 → 1 → 4 → 0 生命周期回收。

---

### 二、S3 协议、性能与可靠性

- [x] **S6. S3 大小文件分流上传 + 消除上传后冗余 `HeadObject` + 零拷贝传输**
  - 根因：`src/fsS3.ts` 对小文件也走 `@aws-sdk/lib-storage` Multipart `Upload`，上传和 `mkdir` 后又强制多发 1 次 `HeadObject`（每文件 2 RTT）；`ObsHttpHandler` 将 `ArrayBuffer` 包装进 `ReadableStream` 再 `Response.arrayBuffer()` 造成多重拷贝。
  - 方案：`< 5 MiB` 直走单次 `PutObject`，`>= 5 MiB` 走 `multipartUpload`；直接从响应头（`ETag`/`Date`）与本地元数据构造返回 `Entity` 省去上传/`mkdir` 后 `HeadObject`；`getObject` 直出 `ArrayBuffer` 零拷贝。
  - 验收：单文件上传仅产生 1 次 PUT、0 次 HEAD，大文件分片上传与小文件上传均通过单测。

- [x] **S7. 合并 `walkPartial` 与 `walk` 首帧 + 基于 ETag 的增量 `HeadObject`**
  - 根因：每次同步先 `isPasswordOk()` 调 `walkPartial()` 再从头全量 `walk()`；开启 `useAccurateMTime` 时每次对全桶 $N$ 个对象发 $N$ 次 `HeadObject`，引发严重耗时、费用与限流。
  - 方案：`walkPartial()` 预取首帧缓存供随后 `walk()` 复用；`syncer` 在 `walk()` 前提前加载 `prevSync` 并注入 `setPrevSyncHint`，开启 `useAccurateMTime` 时仅对新增或 ETag 变化对象发 `HeadObject`（$O(N) \to O(\Delta)$），同时修复 `FakeFsEncrypt` 透传 `etag`。
  - 验收：稳态同步首帧仅 1 次 `ListObjectsV2`，ETag 命中对象 `HeadObject` 降为 0，单测全绿。

- [x] **S8. 扩展批量删除接口并实现 S3 原生 `DeleteObjects`（千级对象 1 次 RTT）**
  - 根因：`FakeFs` 仅提供单条 `rm(key)`，S3 删远端目录/大量文件时逐个发 `DeleteObject`，且对未缓存的虚拟目录盲发无效 `DeleteObject`。
  - 方案：在 `FakeFs` / `FakeFsEncrypt` 扩展 `rmBatch?(keys)`，`FakeFsS3` 实现 `POST ?delete`（带 `Content-MD5`，每批 1,000 个 key，精确上报单条错误并支持 `405`/`501` 回退），`doActualSync` 自动聚合远端删除批次。
  - 验收：1,500 个对象缩减为 2 次 HTTP 请求（1,000 + 500），部分失败精确上报错误键。

- [x] **S9. ETag 变更判定、乐观锁条件写（Conditional Put）与 `synthFoldersCache` 修复**
  - 根因：仅靠秒级 `mtime + size` 无法识别同秒同长改写或时钟漂移；多端并发上传无条件写保护会导致静默覆盖；`_walkFromRoot` 未重置 `synthFoldersCache` 在重复 `walk` 时残留脏目录。
  - 方案：`isRemoteEntityEqualPrevSync` 与同步计划引入 `ETag` 变更识别；新增可选 `enableConditionalPut`（`If-Match` / `If-None-Match`，遇 `412` 触发安全冲突处理不覆盖远端）；全量 `_walkFromRoot` 入口重置 `synthFoldersCache`。
  - 验收：重复 `walk()` 不残留陈旧合成目录，ETag 变化判定与 `412` 冲突路径单测通过。

- [x] **S10. 构建 S3 弹性传输层（超时、退避重试、时钟校准、`MaxKeys=1` 连通检测与生态适配）**
  - 根因：`ObsHttpHandler` 未设置超时且未清理 timeout 定时器；`requestUrl` 默认 `throw: true` 使 `429`/`503` 绕过重试直接中断同步；`checkConnect` 不带 `MaxKeys: 1` 拉取整页 1,000 条对象。
  - 方案：`NativeS3Client` 统一 `requestUrl({ throw: false })` 封装分档超时（30s 元数据 / 120s 传输）、`AbortSignal`、`429`/`5xx` 退避+抖动+`Retry-After` 重试、`Date` 头时钟偏移自动校准与 `RequestTimeTooSkewed` 自动恢复、`checkConnect` 收敛为 `MaxKeys=1`，并内置 R2/OSS/COS/B2/MinIO/AWS 生态预设。
  - 验收：超时、退避重试、`RequestTimeTooSkewed` 时钟校准与 `MaxKeys=1` 单测全绿。

---

## 第一阶段已完成归档（10/10）

- [x] 1. `roughSizeOfObject` 改用 `Set`（$O(N^2) \to O(N)$），非 `recordSize` 模式跳过体积计算
- [x] 2. RClone Worker 批量并发加解密文件名、单飞 `initPromise` 与端口关闭
- [x] 3. OpenSSL 加密改用预分配 `Uint8Array.set()` 消除 8× 堆放大
- [x] 4. 同步过滤正则预编译与 `isVaildText` 正则顶层复用
- [x] 5. `copyFile`/`copyFolder` 支持复用源端元数据消除上传重复 `stat` 与下载端额外 RTT
- [x] 6. IndexedDB 按前缀筛 key 拉取 `prevSyncRecords`、紧凑存储 `syncPlan` 与同步时间内存缓存
- [x] 7. 6 家 OAuth2 后端接入单飞 Token 刷新锁防并发吊销
- [x] 8. `try...finally` 保护同步锁与 Worker 回收，修复 `syncOnSave` 漏触发与 `onunload` 清理
- [x] 9. 原生 Web Crypto PKCE 替换 `@azure/msal-node`，清理 5 个冗余依赖与全量 `lodash` 导入（`main.js` 5.00 MB → 4.36 MB）
- [x] 10. 表驱动收拢 8 份 OAuth2 回调/过期检查，抽取 `PQueue` 并发 `walkBreadthFirst`
