# Brooks-Lint Review

**Mode:** PR Review
**Scope:** dsh-recall v0.4.0 工作区（`lib/index.js`、`lib/client.js`、`test/*.mjs`、`package.json`、`README.md`；对比基准 `v0.3.0` / 已发布 `0.4.0`）
**Health Score:** 88/100

插件在 DSH 0.2.2-rc.5 上已可用：撤回不破坏日志、刷新可重载、行隐藏与会话切换的行为一致；本次审查针对**升级路径、私有契约与测试可信度**三处残余风险。

---

### 🟡 Warning

**[R2] 变更传播 — 宿主内联的 surface 语义只能靠测试与版本上限约束漂移**

**Symptom:** `lib/index.js:55-83` 内联了框架的 `SURFACE_EVENT_TYPES`、`isAppendSurfaceEvent` 与 `deriveMessageOf` 回退逻辑。安装态 profile 里解析不到 `@deepseek-ai/*`（实测 `/tmp/dsh-plugin-check2` 的 profile `node_modules` 只有 `dsh-recall`），运行时 import 框架包会让插件加载失败，因此镜像只能内联。

**Source:** 新增契约用例 `test/smoke-host.mjs`（对 `@deepseek-ai/dsh-session/surface` 逐 `KNOWN_SESSION_EVENT_TYPES` 比对集合与 append 判定）；`package.json` 的 `engines.dsh` 把可安装范围钉在 `0.2.2-rc.1 <0.3.0`。

**Consequence:** DSH 若在 0.2.x 补丁版扩大“可产生消息”的事件集合而插件未同步，边界/消息 id 解析会漏判，回忆入口对该类消息返回 404 而非写坏日志（失败方向安全，但用户可见）。已安装副本不会自动获得仓库里的新测试。

**Remedy:** 边界判定已改为优先框架 `deriveEventMessage`（`lib/index.js:158-176`），镜像退化为旧运行时回退；契约测试并入 `npm test` 作为发布前固定校验（框架包未发布 npm，CI 暂不可行，需本机 DSH 安装与符号链接）；`engines.dsh` 上限升级时重跑契约测试与 GUI 验收清单。

**[R5] 偶然复杂性 — 客户端改写全局共享定义，并靠“第一个 user 席位”识别框架渲染器**

**Symptom:** `lib/client.js:749` 直接改写 `uiConversation.events` 全局注册表里每个定义的 `buildViewNode`（模块级 Map 记录原函数）；`lib/client.js:494-508` 用 `entry.component !== UserRecallNodeView` 加注册顺序取框架 `user` 组件，且 `frameworkUserComponentCache` 正向缓存没有失效路径。

**Source:** `ConversationDefinitionRegistry` 是 `@deepseek-ai/dsh-client-ui-conversation` 的全局单例；框架把渲染器包成 `react.memo` 对象（`$$typeof`）而非普通函数，插件同时接受两种形态。

**Consequence:** 框架对席位优先级、memo 包装或 `buildViewNode` 返回结构做重构时，插件会静默退化成无复制键/无引用标签的内联气泡（有一次性 `console.warn` 提示）；同一页面挂载多个对话实例时，最后一个卸载会提前还原定义。改的是框架私有契约，不是公开 API。

**Remedy:** 已用 `ctx.effect` 在插件卸载时还原定义与订阅（`restoreInterceptedDefinitions`），找不到席位时输出一次性诊断、新增“席位不可渲染→回退气泡且不崩溃”的用例；向 DSH 提“隐藏行投影钩子”类上游 API 建议；README 标注该私有依赖与升级复验清单。

### 🟢 Suggestion

**[R2] 变更传播 — 撤回区间记忆是模块级进程状态**

**Symptom:** `lib/client.js:207` 的 `RECALL_RANGES` 跨对话实例共享；升级前宿主写入的墓碑没有 `sessionId`，只能由首个挂载的会话“认领”（`noteConversationSession`），`recordRecalledRange` 在无挂载会话时无法打戳。`resetRecallState` 提供测试/热重载的显式复位。

**Source:** 会话内已按 `sessionId` 隔离（seq 每会话从 1 重来，串会话会误隐藏同 seq 行）；测试覆盖“未打戳→首个会话认领→切换后不再生效”。

**Consequence:** 同一标签页内切换会话安全；多标签页各开不同会话时，刷新前先打开的页面会认领旧墓碑——这是一次性迁移成本，正常使用不可见。

**Remedy:** 新墓碑由宿主持久化 `sessionId` 并从数据读取；旧墓碑无版本标记不可追溯，接受一次性认领。多标签页场景已在 README 说明。

**[T5] 覆盖率幻觉 — 客户端测试用桩件模拟 slots/definitions**

**Symptom:** `test/smoke-client.mjs` 手写定义注册表、席位与会话桩；框架真实的 `register` 重复 kind 抛错、`resolve` 的 match 表包装、`react.memo` 外层语义都没有跑。

**Source:** `definitionsStub` / `slotsStub` / `conversationEventsStub`。

**Consequence:** 框架注册/解析契约变更时测试仍绿（安慰剂），问题只在真实装配中暴露；宿主侧已对冲（真实 `Session` + 真实 `dsh-session/surface`），客户端侧没有等价物。

**Remedy:** 客户端保持“桩件单测 + GUI 手工验收”分层，验收清单写进 README；长期向上游要可注入的 conversation 装配接口，让插件测试跑真实 registry。

## Summary

撤回功能的核心协议已与 DSH 0.2.2 对齐且有真实会话级别的持久化测试兜底，剩余风险集中在两处：宿主内联的 surface 语义会随 DSH 演进而漂移，浏览器端依赖的 `buildViewNode`/席位注册是未公开的私有契约。两处都已有降级路径与契约测试，但升级 DSH 时仍必须按清单手工复验；“测试全绿”在客户端侧不等于真实装配正确。
