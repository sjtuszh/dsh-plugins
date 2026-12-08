# dsh-plugins 开发记忆（MEMORY）

> **每次开发任何 DSH 插件前先读这份记忆。** 它是本仓库两个插件（计费面板、文件浏览器）从动态版到静态化、再退回动态版的完整实战记录，里面的坑每一个都是真实踩过的。
>
> 状态：2026-08 下旬 · 计费面板与文件树面板当前均以动态插件方式使用中（`cost-1` / `file-1`）；静态版 `cost-panel-static/`（投影驱动）与 `file-panel-static/`（双包 + Typert，见 §11）已随本仓库维护，需要长期挂载时按其 README 安装。

---

## 0. 一句话架构

**DSH = DeepSeek 的开源 Agent 运行时，"一切皆插件"，底层是 Cordis。** 每个能力都是 `cordis.yml` 里的一行插件；模型适配、工具、会话日志、agent loop 全是插件，可替换可 patch。Web 界面 = `dsh web`（profile = `dsh-base` + `dsh-web-app` 两个 bundle 叠出来的插件树）。

- 数据目录：`$DSH_HOME`（默认 `~/.dsh`），profile 在 `$DSH_HOME/profiles/<name>`
- 会话日志：`$DSH_HOME/sessions/<编码后的工作区目录>/<session-id>/session.jsonl.zstd`（zstd 多帧压缩，`node:zlib` 的 `zstdDecompressSync` 可逐帧解压）
- 本机示例：`$DSH_HOME\profiles\web`（web profile），插件源码习惯放 `profiles\web\plugins\<pkg>\`

---

## 1. 动态插件 vs 静态插件 —— 第一选择

| 维度 | 动态插件（cordis_define/run） | 静态插件（profile patch 挂载） |
|---|---|---|
| 生命周期 | **只在当前进程内存，重启即全部消失**（所有会话的一起没） | 随 profile 启动自动加载，重启不丢 |
| 安装 | `cordis_define` + `cordis_run`（客户端半边要用户批准） | 写包 + `cordis.patch.yml` 的 `insert:` 行 + 重启 dsh |
| 代码格式 | 普通 JS 函数体，`return { apply(ctx) {...} }`；可用 `harness`/`host.call`/`styles.insert`/`React` 内置 | 包结构 + 浏览器 bundle 必须是 `__ModuleLoader__` 工厂格式（见 §3） |
| 适合 | 快速原型、临时工具、**已验证的最终形态** | 需要长期存在的正式插件 |
| 授权记忆 | 批准标记在 Host 内存（单勾=当前版本，双勾=未来版本），进程重启即失 | 无需批准 |

**结论**：计费面板最终选了动态版（用户偏好），代价是重启要重定义+批准。静态化代码已整理为仓库内的 `cost-panel-static/`（投影驱动，见其 README）；§4-§6 的坑都是为静态化铺的路。

---

## 2. 动态插件开发要点

- Host 半边：
  - `harness.handle('name', async (args) => ...)` 注册客户端可调 RPC
  - `harness.defineTool` / `harness.registerTool` 注册模型工具（**Host-only 工具免批准**，是调试 Host 状态的好办法：注册个 probe 工具读任何服务）
  - `ctx.get('fs'|'sessions'|'sessionProjections'|...)` 取服务，**必须判 undefined**
- Client 半边：
  - `host.call('name', args)` 调 Host RPC；`styles.insert(css)` 注入样式；`React` 全局可用（无 JSX）
  - 槽位注册：`ctx.get('slots')` → `slots.inject('槽位名', () => slots.register({name, id, order}, (props) => ...))`
  - **组件里用 `ctx` 必须通过闭包**：组件函数定义在 `apply(ctx)` 内部（或把 ctx 当 prop 传）。模块顶层没有 ctx → `ctx is not defined` 崩溃（真实踩过，见 §7）
  - 常用槽位：`conversation.session.header.actions`（头部操作行，标准 props 带 sessionId/useProjection/useSessions）、`shell.overlay`（页面级浮层，props 只有 useSessions/useWorkspaces）
- 调试手段：
  - Host-only probe 插件（注册工具读服务状态）——进程内任何服务都能读
  - 会话日志解压后全文可搜（工具调用、事件都在里面）

---

## 3. 静态插件（profile 挂载）完整套路

### 3.1 patch 语法（关键坑）

`cordis.patch.yml` 是**顶层 patch 条目列表**，两种语义：

```yaml
# ✅ 新增行：用 insert: 包一层
- insert:
    - id: cost-panel
      name: dsh-cost-panel

# ❌ 这样写是"按 id 改已有行"：行不存在会报 entry not found 被跳过
- id: cost-panel
  name: dsh-cost-panel
```

### 3.2 包结构（静态插件标准）

```
<包名>/
  package.json      # exports: "."=host main, "./client", "./typert", "./remote"
  lib/host.js       # Host 半边（ESM，可 import）
  lib/client.js     # 浏览器 bundle（工厂格式，不能 import）
  lib/typert.host.js        # TYPERT 清单（真 zod schema）
  lib/typert.remote-client.js # TYPERT_REMOTE 客户端描述符
```

package.json 关键字段：

```json
{
  "type": "module",
  "main": "lib/host.js",
  "exports": {
    ".": "./lib/host.js",
    "./typert": "./lib/typert.host.js",
    "./remote": "./lib/typert.remote-client.js",
    "./client": "./lib/client.js",
    "./package.json": "./package.json"
  },
  "dsh": { "client": { "platform": "web" } }
}
```

### 3.3 浏览器 bundle 格式（客户端半边）

```js
window.__ModuleLoader__.load({
  id: "包名",                    // 必须等于包名（图里行 id）
  factory: (require) => {
    var module = { exports: {} };
    var exports = module.exports;
    Object.defineProperty(exports, Symbol.toStringTag, { value: "Module" });
    var react = require("react");     // 只能 require 模块表里的平台模块（react、react-dom、已注册 bundle id）
    var inject = [];                  // 主插件依赖（见 §5 守卫坑）
    // CSS 直接插 DOM（没有 styles.insert）：
    // document.createElement("style") + data-plugin-css 防重
    function apply(ctx) { ... }       // 组件定义在 apply 内部以闭包捕获 ctx
    exports.apply = apply;
    exports.inject = inject;
    return module.exports;
  }
});
```

### 3.4 安装与生效

- profile 用 `nodeLinker: hoisted`：**手动把包目录复制进 `profiles/<name>/node_modules/` 即可**（无需 pnpm；zod 等依赖同样手动复制）
- `client.js` 改动：dsh 进程按文件哈希生成 rev 分发 → **刷新浏览器即可**（rev 变了会重新拉取）
- `host.js` / patch / typert 改动：**必须重启 dsh web**（web profile 的 HMR 是 disabled，不会热生效）

---

## 4. Cordis 框架特性（含三个大坑）

### 4.1 服务与 inject

- 服务按 key 提供：`ctx.provide('name', obj)`；取用 `ctx.get('name')`（可选，判 undefined）或 `inject: ['name']`（硬依赖，Cordis 等就绪才激活）
- 事件：`ctx.on('event', fn)`（返回 disposer）；`ctx.effect(fn)` 注册可逆副作用
- `ctx.timeout` / `ctx.interval` 需要 `inject: ['timer']`

### 4.2 坑①：客户端对象守卫（without inject）

**静态客户端的 ctx 是个代理，访问任何未声明的属性（含嵌套路径）都会抛 `cannot get property "remote.costPanel" without inject`。**

```js
// ❌ inject 只声明了 ["timer","remote"]，访问 ctx.remote.costPanel 会崩
// ✅ 必须在 inject 里声明点号路径：["timer","remote","remote.costPanel"]
```

### 4.3 坑②：自依赖死锁（pending waiting for service）

**不要 inject 自己 apply 里才挂出来的服务。** 例如 `ctx.remote.$mount(TYPERT_REMOTE)` 会创建名为 `remote.costPanel` 的服务——如果插件自己的 inject 声明了它，就是"等一个只有自己激活后才存在的东西"→ 插件永远 pending，UI 全无。

```js
// ❌ 死锁：inject 声明 remote.costPanel，但它是本插件 apply 里 $mount 出来的
// ✅ 解法：拆两个条目（见 §5 双条目方案）
```

### 4.4 坑③：ctx 作用域

组件函数定义在模块顶层时拿不到 `ctx`（apply 的参数不在作用域）。**组件必须定义在 apply 内部**（闭包捕获），或显式把 ctx 当 prop 传。

---

## 5. Typert 远程（静态版 Host↔Client RPC）+ 双条目方案

### 5.1 机制

- Host：`ctx.provide('explorer', { async list(path){...} })` 提供 Cordis 服务
- `lib/typert.host.js` 导出 `TYPERT` 清单（package/face:'host'/schemas/invocations/model），**typert-loader 自动加载**（只要包有 `exports["./typert"]`），gateway 自动认领 `<namespace>/<method>` 端点
- 客户端：`ctx.remote.$mount(TYPERT_REMOTE)` 挂载描述符（`TYPERT_REMOTE` 在 `lib/typert.remote-client.js`），之后 `ctx.remote.<ns>.<method>()` 可调
- **客户端描述符的 schema 可以用恒等桩** `{ parse: (v) => v }`（客户端不校验，服务端用真 zod）

### 5.2 双条目方案（绕开守卫+死锁的正式解法）

**"同一个 client 插件既挂 remote 又消费 remote"在静态框架里是无解的**（守卫要声明、声明就死锁）。必须拆：

- **A. mount 条目**：`inject: ["remote"]`，只 `ctx.remote.$mount(...)`，不渲染 UI
- **B. UI 条目**：`inject: ["timer","remote","remote.costPanel"]`，渲染 UI 并消费——Cordis 等 A 挂出服务后才激活 B，顺序由依赖保证

曾尝试"同一 bundle 内 `ctx.plugin()` 拆双子插件"（A/B 各一个子插件）——理论可行但**实测未通过**（未确认子插件 inject 解析与顶层条目是否一致）。**要静态化就用字面意义的双包/双 patch 行。**

### 5.3 服务提供原则

**Host 服务必须无条件提供，不能因依赖服务暂缺而早退**：

```js
// ❌ fs 在 apply 早期可能未就绪（没声明 inject 时插件激活很早），直接 return 会丢服务
const fs = ctx.get('fs'); if (fs === undefined) return;
// ✅ 无条件 provide，方法内部再惰性 ctx.get('fs')
ctx.provide('explorer', { async list(path) { const fs = ctx.get('fs'); ... } });
```

（真实案例：file-browser 因 `if (fs === undefined) return` 导致 `explorer` 服务缺失，typert 端点在但服务不在 → 客户端调用全挂。）

---

## 6. 会话 / 投影 / 分叉

### 6.1 会话日志与 header

- 日志：zstd 多帧 JSONL，每事件一行；`{type, seq, time, data}`
- **会话 header（持久化，随日志第一帧）**：`{version, id, createdAt, cwd, parentSession?, seedLength?, ...}`
  - `parentSession` + `seedLength` **只在真分叉时写入** → 分叉的唯一可靠判据
- **`session/end-seed` 标记：分叉和重启恢复都会追加！**（真实会话里有 124 个）——**绝不能**用它判断分叉

### 6.2 投影（sessionProjections）

- `ctx.sessionProjections.register({ key, schema, init, apply(state, event), view, stateVersion })`
- 纯折叠，客户端 `useProjection(key)` 读（槽位 props 提供）；带持久化检查点（`$DSH_HOME/storages/session_projcache.json`）
- **投影 apply 是纯函数，看不到 session header** → 依赖 header 的逻辑（分叉归零）不能放投影里
- 客户端投影交付有**基线时序坑**：列表基线/历史尾页可能缺新注册的键（costSnapshot 曾因基线缺失显示 0，等新事件帧才补上）

### 6.3 分叉归零（计费）的正确实现

```js
// 首次接触会话时读 header.seedLength 定基线，只折叠基线之后的事件
if (s.baseline === null) {
  s.baseline = (session.header.seedLength || 0);
  if (s.foldedSeq < s.baseline) s.foldedSeq = s.baseline;
}
```
- 分叉会话：基线=seedLength → 只计分叉后的事件
- 原会话（含多次重启）：基线=0 → 跨重启计全量（重启恢复追加的 end-seed 标记**不**重置）

---

## 7. UI / 层叠实战坑

- **列内 absolute 定位的悬浮卡片会被侧边栏/详情栏压住**（列有 overflow:hidden + 层叠上下文）。解法：
  - `position: fixed` + 超高 z-index（`2147483000`），用 `getBoundingClientRect()` 实测锚点元素位置贴附
  - 或注册进 `shell.overlay`（页面级浮层，天然最顶）
- 动态版浮动面板用 `shell.overlay` 没问题；静态版头部卡片用"fixed + 实测位置 + 200ms 悬停宽限期"（胶囊→卡片鼠标路径不抖）
- 弹窗用 `position: fixed; inset: 0` 全屏遮罩，`onClick` 关闭 + `stopPropagation` 防误关

---

## 8. DeepSeek API 计费/缓存知识（计费插件依赖）

- **三桶计费**（每百万 tokens）：缓存命中输入（最便宜）/ 缓存未命中输入（全价）/ 输出
- **峰谷定价**（2026-08-17 00:00 北京时间生效）：高峰 9:00–12:00、14:00–18:00（北京），空闲减半。
  - flash：高峰 0.10/3.0/9.0 元，空闲 0.05/1.5/4.5；pro：高峰 0.30/9.0/27.0，空闲 0.15/4.5/13.5
  - 此前旧价：flash 0.02/1.0/2.0，pro 0.025/3.0/6.0
- **缓存命中率** = cacheRead ÷ (uncached + cacheRead + cacheWrite) × 100%
- usage 数据在 `assistant/message` 会话事件的 `data.usage`；模型名在 `data.message.source.model`；每条调用按**它发生时刻**的价格计费
- DeepSeek 上下文硬盘缓存：服务端 KV 前缀缓存，**按请求前缀完整匹配**，跨会话基本不命中；几小时~几天自动清空；"尽力而为"

---

## 9. 环境/工具备忘

- 会话日志解压（node）：
  ```js
  const { zstdDecompressSync } = require('node:zlib');
  // 日志是多帧 zstd：循环找 magic 0x28b52ffd 逐帧解压拼文本
  ```
- 读 Host 运行时状态：定义 Host-only probe 插件（harness.registerTool，免批准）直接读 `ctx.get(...)` 任意服务
- PowerShell 5.1 读 UTF-8 文件会乱码（GBK 显示）——验证文件内容用 node，别用 Get-Content 直接比对中文
- profile `nodeLinker: hoisted` → 手动复制即可装包；`dsh plugin --profile <name>` 需要 pnpm（本机未装）
- git 仓库：`C:\Users\22320\Desktop\dsh_WS\dsh-plugins`（本仓库），远端 origin = `https://github.com/sjtuszh/dsh-plugins.git`（master 已推送）

---

## 10. 决策备忘

- 计费面板：**当前以动态版使用**（动态插件 ID 每会话不同，本会话为 `cost-1`，源码在本仓库 `cost-panel/`）；静态版 `cost-panel-static/` 可直接 profile 挂载长期使用
- 文件树面板（2026-08 新做）：动态版 `file-panel/`（本会话 `file-1`）+ 静态版 `file-panel-static/`（双包，见 §11）

---

## 11. 文件树面板静态化实录（2026-08 下旬，双包 + Typert 方案）

需求：页面右侧浮动 📁 按钮拉出文件树栏，行内 ⋯ 菜单（复制路径 / 打开文件浏览器）。
与计费面板不同，文件树是**请求/响应**（列目录、打开资源管理器），投影（cost-panel-static 的做法）不适用 → 必须走 **Typert remote**。

### 11.1 双包方案（绕开 §4.3 死锁的落地形式）

- 客户端模块系统 **一行 patch = 一个包 = 一个 `exports["./client"]` bundle**（`dsh-client-modules` 源码确认）→ "同一包两个条目"做不到，必须拆两个包：
  - `dsh-file-panel`：UI bundle（`inject: ["slots","remote","remote.filetree"]`）+ Host 服务 + typert 清单
  - `dsh-file-panel-mount`：`inject: ["remote"]`，apply 只 `return ctx.remote.$mount(TYPERT_REMOTE)`（描述符内联，避免跨包 require）
- 顺序由依赖保证：mount 包先挂出 `remote.filetree`，UI 包才激活。

### 11.2 Typert 清单（手写要点，参照生成产物 `@deepseek-ai/dsh-message-feedback/lib/typert.host.js`）

- **host 清单**：`package` 必须等于包名；`face: 'host'`；`schemas: []` 可空；invocation 的 `parameters`/`result` codec 必须 `mode: 'strict'` + `typeSymbol` + **真 zod v4 schema**（校验要求 `_zod` 标记 + `parse` 函数，`dsh-typert-loader` 的 `validateTypertManifest` 源码逐字段核对）。
- **remote 描述符**（客户端 `$mount` 用）：**schema 可用恒等桩** `{ parse: (v) => v }`（客户端不校验，服务端用真 zod）。
- **校验**：`validateTypertManifest('dsh-file-panel', TYPERT)` 可直接从 `@deepseek-ai/dsh-typert-loader` import 复用 —— 本轮静态版清单已用它跑通。
- **zod 依赖**：`typert.host.js` 要 `import { z } from 'zod'`，而 web profile 的 `node_modules` 里**没有 zod**（只有手动复制的包）→ 安装时需从 dsh 安装目录手动复制 zod（MEMORY §3.4，已确认 dsh 自带 zod v4.4.3）。node_modules 已被 .gitignore，仓库里不放。

### 11.3 调用形态

- 客户端调用：`const r = await ctx.remote.filetree.list({ path }); r.ok ? r.value : r.error`（RemoteResult 包装，参照 `dsh-client-runtime` 消费 `remote.commands.execute` 的模式）。
- 静态 bundle 里 `document`/`window`/`navigator`/`setTimeout` 都是页面全局，可直接用（动态版才有 closure traps）。
- 服务端：`ctx.provide('filetree', {...})` **无条件提供**（§5.3），方法内部惰性 `ctx.get('fs'/'subprocess')`。

### 11.4 真实踩坑：explorer /select 的 argv 引号（v3/v4 修复）

- 症状：`filetree:reveal` 点击后资源管理器打开了，但**统一跳到 `C:\Users\22320\Documents`**，没有定位到文件。
- 根因链（两层都一样）：
  1. `dsh-subprocess-local` 的 `spawn()` **没有 `windowsVerbatimArguments: true`**（源码确认），Node 默认把参数内嵌 `"` 转义成 `\"`，`explorer /select,"C:\path"` 解析失败 → 回退默认位置；
  2. **走 `shell` 服务也没用**：`dsh-pwsh-local` 把命令作为**单个 `-Command` argv 元素**传给 pwsh（源码确认），命令串里的引号同样被转义 → 一层套一层，还是错。
- 最终方案（第一版）：**命令写入临时 `.cmd` 文件（`fs.writeText` 不经 argv 序列化），再 `cmd /c <file>` 执行**。实测（node 打 argv 探针）：cmd 会剥离外层引号，但**完整保留含空格的路径**；`chcp 65001 >nul` 保证中文路径按 UTF-8 解析。脚本固定为 `C:\Users\22320\.dsh\dsh-reveal.cmd`（每次覆盖写，无累积）。
- **但 `/select,` 经 cmd 传递仍不可靠**（用户实测中文路径 `Desktop\软件\使用指南.md` 依然开错目录，v3 内嵌引号、v4 整参引号两种形式都试过）→ **v5 最终方案：放弃 `/select,`，直接打开目标目录**——文件→父目录、文件夹→自身，批量行 `explorer.exe "目标目录"`。这是 explorer 最基本操作，不可能开错目录（代价：不做文件高亮）。
- 结论：Windows 下任何**带内嵌引号**的参数都不要直接走 subprocess/shell argv；`explorer` 的 `/select,` 经 cmd 传递解析不可靠，求稳就开目录不带 `/select,`。

### 11.4b 真实踩坑：网关要求 `typertRemote` 绑定（静态版 v5 修复）

- 症状（静态版挂载后）：目录列表报 **`typert gateway: filetree/list: Service "filetree" has no visible typertRemote binding`**（清单已注册、端点被识别，但调用时服务对象不合格）。
- 根因（`dsh-api-gateway` 的 `validateBinding` 源码确认）：网关 `ctx.get(serviceKey)` 拿到服务对象后，要求对象上有 `typertRemote` 字段 = `{ service: <实例>, serviceKey, namespace }`。**普通 `ctx.provide('filetree', { 普通对象 })` 过不了**。
- 修复：服务类继承 **`@deepseek-ai/dsh-typert-protocol` 的 `TypertRemoteService`**（Cordis `Service` 子类）——构造器 `super(ctx, key)` 走 `ctx.reflect.provide(key, this)` 自动注册（随 fiber 卸载自动注销），并打上 `this.typertRemote = { service: this, serviceKey, namespace }` 绑定。`@Remote` 装饰器仅 SRC 模式需要，strict 清单不需要。
- 验证方法：假 ctx 实例化后检查 `inst.typertRemote.service === inst`（循环引用是正常的，JSON.stringify 会报 circular，这反而是绑定存在的证据）。
- 网关调用链备忘：`resolveDescriptor`（strict 优先）→ `assertExactArguments`（参数必须精确等于 wire 字段集）→ `ctx.get(service)` → `validateBinding`（typertRemote）→ 按 descriptor.parameters 解码 → `Reflect.apply(service[method], ...)` → 结果按 result codec 解码。

### 11.5 状态

- 动态版 `file-1` 已迭代到 `pkg-4`（v2 样式/刷新 → v3 临时 .cmd 方案 → v4 整参引号形式），用户已验证定位正确。
- 静态版：**单包化**（v7，用户要求"做一个包"）。已装入 `profiles/web`（单行 patch：file-panel；mount 包已从仓库/安装目录/patch 移除），组合树经 `dsh --profile web --dump-config` 验证；typert 清单过真实校验器；v5 host 改用 `TypertRemoteService`（绑定坑 §11.4b）。**重启验证中**。
- **npm-ready 改造（2026-08，对照 @会话管理器 的 cost-panel/organizer 发布经验）**：
  - `dsh-file-panel` 单包已补齐：`dsh.bundle.patch: ./cordis.patch.yml`（包内一行 insert）、`files` 白名单（lib/cordis.patch.yml/README/LICENSE）、`license`/`repository`、`dependencies: { zod: "^4" }`、**移除 `private: true`**。
  - **inject 包名坑**：`dsh.client.inject` 里 `@deepseek-ai/dsh-client-api-remotes`（不存在）已改为 **`@deepseek-ai/dsh-api-remotes`**（organizer 踩过的坑）。
  - **路径硬编码参数化**：file-panel host 的 reveal 脚本路径改为 `process.env.DSH_HOME || join(homedir(), '.dsh')`（`node:os`/`node:path`）；cost-panel-static 早已参数化。动态版 host 沙箱里 `process` 是 `undefined`（dsh-cordis-host-runner sandbox 源码确认），无法参数化——但动态版不进 npm，仅本地开发用。
  - **单包自挂载模式（v7，参照已验证的 dsh-organizer-sidebar）**：client.js 的 apply 内 fire-and-forget `ctx.remote.$mount(TYPERT_REMOTE)`（**不能 await**——$mount 经 enqueue 队列异步完成，await 会阻塞 UI 注册）；inject 只声明 `["slots","remote"]`（不声明 remote 点号路径，避免自依赖死锁）；调用走 `ctx.get("remote.filetree")`（守卫 requireDeclaration=false）+ `whenRemoteReady` 门控。
  - 验证：`npm pack --dry-run` 8 文件；`npm view dsh-file-panel` E404（名未占用）；typert 清单 + host 加载 + 绑定复验通过。
- **下次静态化前必读**：§3（包/格式）、§4（守卫/死锁/ctx）、§5（双条目）、§6（分叉/投影）

---

## 12. 侧栏会话管理器（sidebar-manager，2026-08 实验区 → 本体化）

需求：在官方侧栏会话浏览区做"对话管理"（改名/归档/分叉/排序/新建/搜索），**先实验区、验证成功再改本体**。

### 12.1 实验区机制：单槽位 priority 影子替换（关键）

- `sidebar.workspaces` 是 **single 槽位**，官方注册在 `priority: 0`；槽位系统**最低 priority 渲染**（源码：`register at a different priority to shadow it (lowest renders)`）。
- 实验插件以 `priority: -1` 注册同名槽位 → **顶掉官方、官方注册保留**；`cordis_stop` 即还原。零风险、秒级回滚。
- 槽位契约：ownerProps `{wide, expandSidebar}`（shell 折叠态），标准 props `useSessions` + `useWorkspaces`（数据全齐，无需重做 store）。
- 官方实现归属：`dsh-client-ui-sidebar`（外壳：注册 `sidebar` + 渲染 `sidebar.workspaces/settings/footer.action` 三孔）+ `dsh-client-ui-workspace`（注册 `sidebar.workspaces` 浏览区 + `directoryFlow` 子孔）。

### 12.2 数据通道

| 操作 | 客户端服务 |
|---|---|
| 打开/分叉/搜索 | `ctx.sessions`（open/fork/search） |
| 归档/排序/改名(工作区)/新建/删除注册 | `ctx.workspaces`（archiveSession/insertSessionBefore/rename/insertBefore/startSession/delete/create/pickDirectory） |
| **会话改名** | **无客户端 Remote** → Host RPC（动态 harness.handle / 静态 Typert `sessman/rename`） |
| 打开所在目录 | `ctx.workspaces.openPath(session.cwd)` |

### 12.3 冷会话改名（探针实证）

- `sessionTitle.rename` 要求 **live session**；官方 host-apiproxy 的 `session.rename` 语义是"冷会话先恢复"（走 `ctx.agents.resume`，太重）。
- 轻量等价：`sessionPersistence.load(id)` → `sessions.prepare(id, {seedSource:'persistence', seed, meta})`（`Session.fromRestore`）→ `sessions.enter`（装 append 钩子，不 announce）→ `sessionTitle.rename` → `detach()`。
- **detach 安全性**：持久化层**全局订阅** `session/event`（`dsh-session-persistence` 源码确认），title 事件已进全局总线，detach 不影响冲刷。
- **实证**：Host-only 探针 `sbm_probe_cold_rename`（`harness.defineTool`+`registerTool`，免批准）对真实冷会话跑通 before→renamed→after→restored 四段。

### 12.4 动态工具注册注意

动态 Host 工具**必须**先 `harness.defineTool(definition)` 再 `harness.registerTool(ctx, tool)`——直接 registerTool 会报 `dynamic tool registration must use a tool returned by harness.defineTool(...)`（实测踩过）。

### 12.5 状态

- 动态实验区 `sbm-1/pkg-2` 运行中（priority -1 影子生效，槽位占用已确认：dyn/sbm-1 active + x6 保留）；冷会话改名链路探针实证通过。
- 静态本体化包 `sidebar-manager-static/` 源码就绪（双包 + Typert，清单过校验器），**待实验区 UX 验收后安装**（重启由用户执行）。
- 待用户：① 实验区 UX 验收；② 拍板本体化 A（静态挂载）/ B（补丁官方 `dsh-client-ui-workspace/lib/client.js`，112KB 可读，升级会被覆盖）。
- 静态化建议路径：先只固化文件浏览器（双包分离）验证跑通，再动计费

### 12.6 子智能体管理（dsh-organizer-sidebar v1.3.1，2026-08）

功能：会话 ⋯ 菜单新增**拉起子智能体**（全新/继承 + 名称 + 任务），子代理行 ⋯ 新增**重命名 / 分叉复制 / 删除(结束)**。

- **spawnSubagent**（host）：`ctx.subagents.startContinuable({ provider, label: name, request: { prompt, parent }, signal })`——`parent` 必须是 live Agent（`ctx.agents.get(parentSessionId)`）；provider 从 `subagents.list()` 里挑支持 `prepareContinuable` 的。
- **删除(结束)流程（参照 dsh-xchat stop）**：① `interrupt` 当前 turn（user authority，失败回退 ancestor）；② **父 live 时** `drainContinuableChildren(parent,[childId])` 真正释放 Activation/AgentHandle；③ `workspaceRegistry.archiveSession(childId)` 归档会话、从侧栏表面消失（可还原）。**不要求父 live**：interrupt 用 `{kind:'user', parentSessionId}` 即可；父非 live 时跳过 drain（降级）。
- **全新 / 继承**：`inheritsParentContext` 是 provider 级属性（`spawn` false=全新；`fork` true=继承）。fork seed = `completedTurnPrefix(parent)`（父会话**已完成轮次**到最后 `turn/end`）；父无完成轮次时 seed 为空→像全新（官方行为）。
- **任务输入**：弹窗 task textarea；`spawnSubagent` 优先用 task 作初始 prompt，未填回退"确认就绪"。
- **重命名子代理（v1.3.4 修正，重要）**：descriptor label 不可变；且子代理常**未列入会话列表**，客户端 `binding(childId)` 依赖 `eligible`（在 ids 里），取不到 → 客户端 `binding.session.rename` 静默失败。必须走 **host `renameSubagent` 端点**：`_resolveAgent(sessionId)` 冷恢复拿 live Session → `ctx.sessionTitle.rename(session, name)` 写 durable title；`childName` 优先 `summary.title` 显示。⚠️ **不要用 `summary.displayTitle`**——子代理继承父 cwd，`displayTitle` 是**父工作区名**（用户看到"全部显示父会话名字"），是错误来源。
- **分叉复制子代理**：Host `forkSubagent(sourceChildId,sourceName)` 用 fork provider + `parent=源子代理 Agent`，因此是真正继承源上下文的**嵌套子代理**（公开 API 无法同级 reparent）；client `childRow` 改递归显示子代。名称算法：foo→foo 2→foo 3；源名已带尾号则递增；`listChildren(sourceId)` 去重。源子代理可能是**冷/已停** → 用 `_resolveAgent`（参照 dsh-xchat `getParentAgent`：`agents.get` 未命中则 `sessionQuery.listSessions` 查 header + `agents.resume({ resumeSessionId, setup })`）冷恢复成 live Agent 再分叉。
- **释放后从列表中消失（v1.3.1）**：`childrenOf` 最终过滤加 `!archived.has(id)`（`subagentsByParent` catalog 会保留已归档子代），使已释放/删除的子代理不再出现在「展开子智能体列表」。
- client：子代理行 ⋯ 菜单 kind 'subagent'（rename-subagent/fork-subagent/end-subagent）；调 `ctx.get("remote.organizer").spawnSubagent/forkSubagent/endSubagent`。
- 注意：host `listChildren` 是异步；fork 源子代理冷恢复依赖 `agents.resume` 支持该会话（persisted session 可恢复）。已同步安装副本 1.3.1，待重启验证。

---

## 13. DSH 0.1.5-rc.2 升级复盘（2026-09）

### 13.1 升级后的故障面：陈旧的客户端 inject

- 现象：升级后插件 UI 不加载；宿主探针 `ctx.get('clientModules').graph()` 报 `danglingDeps`。
- 根因：0.1.5 部署里**已不存在** `@deepseek-ai/dsh-client-runtime`，而 5 个插件仍把它写在 `dsh.client.inject`（以及遗留的 `dshClient.inject`）里；`dsh-lan` 还误把**服务名** `slots` 填进模块 id 位。
- 修法：只改 `"inject": [...]` 数组**内部**（不要用裸正则扫全文——`,"@deepseek-ai/dsh-client-runtime"` 会误伤 `peerDependencies` 里同名键后面的冒号），保留缩进，改完 `JSON.parse` 校验通过才落盘 → `tools/fix-client-inject.mjs`。
- **客户端模块图与 bundle 都是 `dsh web` 启动时缓存的**：改完不重启不生效（探针 rev 不变就是证据），且重启前单独刷新页面会让旧进程去取已删除的 bundle 而报 404。

### 13.2 官方 0.1.5 已经做到了什么（决定插件去留）

| 能力 | 官方现状 | 结论 |
|---|---|---|
| 文件浏览 | 右栏 Files tab（cwd 为根、懒加载）+ 文档预览（`dsh-resource://file/**`）+ 会话头 Open In...（**只收目录**） | 取代 `dsh-file-panel`（已卸载） |
| 计费 | 只有 token 计量：`dsh-token-meter` 三投影 `tokenUsage`/`contextPressure`/`contextBreakdown` + `dsh-session-stats`；README 明言「占用是参考数字，**不是计费记录**」；无货币/定价表/跨会话汇总/余额 | `dsh-cost-panel` 不可替代 |
| 会话列表 | 官方侧栏有搜索/分组/手动排序/重命名/fork/归档；**无**会话删除、回收站、批量操作、自定义分组 | organizer 增量仍真实 |
| 跨会话 | `@` 管线（`ui-input-trigger`+`ui-reference`）的 session reference 是**只读有界快照**，「没有实时链接：不是 fork、恢复、订阅」 | xchat 的 fork 问答仍独有（自绘 `@` 菜单属重复建设，可瘦身） |
| 计算机使用 | 官方 0：全包检索 `playwright\|CDP\|screenshot` 零命中；`dsh-tool-workflow` 编排的是 subagent 不是浏览器 | `dsh-computer-use` 曾不可替代（**已于 2026-10 移除，见 §13.5/§13.6**） |
| LAN | 官方**刻意拒绝** `--host 0.0.0.0`（防远程代码执行）；新增认证层（启动 token→签名 cookie，未认证 401）与 `--trusted-host` 浏览器信任围栏 | `dsh-lan` 仍必需，但需适配新认证 |

### 13.3 新增 `dsh-file-actions`：用官方档位接管官方 tab（范式）

官方「文件」tab 是 `kind:'files'` + `priority:'builtin'`。右栏 tab 注册表规定「一个 kind 最多一份 builtin + 一份 extension，**extension 生效；它离开后 builtin 恢复**」，因此：

```js
ctx.sidebarRightTabs.register({ id: 'dsh-file-actions', kind: 'files', priority: 'extension', title, guide })
ctx.slots.inject('sidebar.right.pane.tab', () => ctx.slots.register({ name: 'sidebar.right.pane.tab', key: 'dsh-file-actions' }, Body))
```

- **不碰官方任何文件**：升级不丢、卸载即恢复。这是「改官方行为」的首选范式，优于改官方包或抢 DOM。
- 「在文件管理器中显示」直接 `POST /open-in-app/open {app:'explorer', path:<绝对目录>}`（官方路由自带同源/信任围栏与认证，且只接受存在的**目录**，文件取其父目录）→ 本插件**主机半边为空**，无需自造 explorer/subprocess/Typert。
- 列目录沿用官方 `remote.workspaceFiles.list(sessionId, absPath, signal)`；文件行用**复刻**的 `fileAddressFor` 生成 `dsh-resource://file/session/...` 交给 `tab.actions.openResource`。
- 正文注册无需 `store`/`inject` 面：状态用组件内 React state（每 tab 一份），目录懒加载、展开态保留即可（官方用 Slot store 是为了跨挂载存活，代价是需要 `@deepseek-ai/dsh-client-store`）。
- 行内菜单用**视口固定定位 + 贴底翻转**，避免被面板 `overflow:auto` 裁掉。

### 13.4 真实踩坑：客户端 inject 漏声明 → `dsh web` 直接起不来

- 现象：重启失败，报 `cannot get property "remote" without inject`（cordis 反射代理）。
- 原因：`apply()` 里写了 `boundRemote = ctx.remote`，而 `inject` 只有 `['slots','sidebarRightTabs','remote.workspaceFiles']`——**漏了 `'remote'`**。官方同款是 `["slots","locale","sidebarRightTabs","remote","remote.workspaceFiles"]`。
- **二次教训（更重要）**：当时冒烟测试的桩 ctx 是普通对象，随便读什么属性都返回，所以漏声明测不出来。现在 `tools/smoke-file-actions.mjs` 用 `Proxy` 复刻 inject 门禁，并附**回归证明**（故意删掉 `'remote'`，测试必须失败）。§4.2 早就记了这个坑却仍然踩到——**「声明与访问一一对应」要当成硬检查，测试桩必须会拒绝未声明访问**。

### 13.5 状态

- 已装（profile `web`，2026-10-06）：`dsh-cost-panel@1.7.0`、`dsh-organizer-sidebar@1.0.7`(npm)、`dsh-xchat@1.0.7`、`dsh-lan@0.2.1`、`dsh-file-actions`(link)
- 已卸载：`dsh-file-panel`（官方右栏 Files tab 取代）、`dsh-computer-use`（本地 fork；npm 上该包属**上游 `jerryweizhihao`**，无法发布）。回滚：profile 的 `cordis.patch.yml.bak-before-{file-panel,computer-use}-removal` + 把包目录放回 `node_modules`
- 已删除：`dsh-agent-teams`（本地 109MB 目录 + 其 fork 仓库）——它的 npm 包已改名 `dsh-agent-squad@0.1.5` 独立存在
- 版本漂移：仓库 `lan` 0.2.0 vs npm 0.2.1（本地源码落后，发布前需对齐）

### 13.6 npm 发布：bypass-2FA token 已被收窄（2026-10 实测）

- **直接 `npm publish` 会 403 `E_STAGE_REQUIRED`**：bypass-2FA granular token 的发布面只剩「读私有包 + 暂存」，
  包必须由维护者用 **2FA 批准**才公开（见 npm changelog《Staged publishing…》与《npm install-time security
  and GAT bypass2fa deprecation》）。
- 流程：`npm stage publish`（可脚本化，token 够用）→ 记下 `stage id` → `npm stage approve <stage-id> --otp <6位码>`
  （或去 npmjs.com 的暂存队列点 Approve）。**不带 `--otp` 时 approve 返回 404 而非 401**——那个 404 是在说
  「没建立身份」，不是「版本不存在」；别去改包名。
- **新包**：npm 2026-10-02 起 staged publishing 支持创建新包（此前需要 direct-capable token）；暂存后注册表里会出现
  `0.0.0-stage` 占位版本。
- **版本号不能重发** → 每次改代码都要提版本（本次：cost-panel 1.7.1 / xchat 1.0.8 / organizer 1.3.8 / file-actions 0.1.0）。
- **归属决定「能不能发」**，与代码无关：`dsh-computer-use` 的 npm 维护者是 `jerryweizhihao`、
  `@nanmicoder/dsh-agent-teams` 属 `relakkes` → 这两个包**永远发不了**；解法是 fork 后改成自己的包名
  （如 `dsh-agent-squad`）。查归属：`curl https://registry.npmjs.org/<pkg>` 看 `maintainers`。
- 安装侧：pnpm 11 的 `minimumReleaseAge`（10 天）会拦住刚发布的版本 → 在
  `profiles/web/pnpm-workspace.yaml` 的 `minimumReleaseAgeExclude` 里按 `pkg@ver` 放行。


---

## 13.7 DSH 0.2.2-rc.5 适配（2026-12-08）

用户在 2026-11~12 把 DSH 从 `0.1.5-rc.2` 升到 **`0.2.2-rc.5`**，随后部分插件失效；本次完成全部 5 个插件的适配。

### 诊断入口（先看日志，别猜）
托盘启动会把 stdout 追加到 `dsh-tray/dsh-tray.log`，插件级失败直接写在那里：

```
typert-loader: 2 typert contributor(s) failed to register:
- dsh-cost-panel        "costglobal/snapshot" result codec has no create() factory
- dsh-organizer-sidebar "organizer/load" parameter codec has no create() factory
```

判断"插件客户端还活着没"最可靠：`cordis_inspect_query`(platform=client, provider=Slots,
method=listSubTree, root=<槽位>)，看 occupant 的 `active`。**注意 registrant 一律显示 "WC"**，
我们的插件靠 `id`/`key` 区分（我一度因此误判 organizer 没注册，实际它占着 `sidebar.workspaces` 的 priority -2）。

### 1) typert 契约：每个 codec 必须带 `create()` 工厂
0.2 的 `@deepseek-ai/dsh-typert-loader` 用其导出的 `validateTypertManifest()` 校验；每个 codec
（`result`、每个 `parameters[].codec`、以及可选 `strictCodec`）必须 `mode:'strict'` + `typeSymbol` +
**`create: () => ZodSchema`**。0.1.x 的 `schema` 字段不再被识别，报错只说"没有 create() 工厂"。

官方产物由 generator 生成：`createTypertRemoteInfo(spec, z)` 构造，codec 写 `create: <工厂>`，且
**每个参数同时给 `codec` 与 `strictCodec`**（`descriptor.input({ strict: true })` 只读 `strictCodec`）。

我们的做法：**不动声明式清单**，在两个 `lib/typert.host.js` 末尾加「后置归一化层」，把 `schema` 映射成
`create: () => schema`，并给参数补 `strictCodec` 镜像（保留 `schema` 兼容旧消费方）。
验证脚本（`dsh_WS` 根目录，未入库）：
- `_validate_typert.mjs <pkg> <manifest> <loader lib/index.js>` —— 直接调官方校验器
- `_verify_remote_info.mjs <manifest>` —— 用真实 `createTypertRemoteInfo` 演练 strict/non-strict 输入与 result

### 2) 客户端描述符
`lib/typert.remote-client.js` 与内联在 `lib/client.js` 的描述符原为 `{ mode, typeSymbol, schema: stub }`。
0.2.2 的 `ctx.remote.$mount()` 仍接受它（cost-panel 胶囊 active 即证），但已统一补 `create: () => stubSchema`
与官方形状对齐。

### 3) `ctx.subagents` 的破坏性变更（organizer / xchat 都中招）

| 0.1.x | 0.2.2 |
|---|---|
| `startContinuable({ provider, label, request:{prompt,parent}, signal })` | **`startActivation({ provider, label, delivery:'parent', prompt, parent, signal })`**（摊平；`delivery` 必填 `'parent'\|'caller'`） |
| `list()` 枚举 provider | **已移除** → `getProvider('fork')`（继承上下文）/ `getProvider('spawn')`（全新） |
| `listChildren(id)` | **已移除** → `listDescendants(id, signal)`（递归；行里仍有 `kind`/`label`） |
| `drainContinuableChildren(parent, [id])` | **已移除**；按 id 释放无替代，整树才用 `drainDescendants([root])` |
| `interrupt(id, { kind:'user', parentSessionId })` | **`interrupt(id, { kind:'user' })`**（用户授权不再带父 id） |

### 4) 兼容声明：`engines.dsh`
0.2.1-alpha.3 起 `engines.dsh` **单独**决定兼容性（忽略 peer；不写才回退 peer 规则）。5 个包统一：
`"engines": { "dsh": ">=0.2.2-rc.5 <0.3.0" }`。注意 **`^0.2.2` 不匹配 `0.2.2-rc.5` 这类预发布**，别写错。

### 5) 升级后 `dsh` 命令消失
`npm i -g` 中途失败的症状：`%APPDATA%\npm` 里只剩 `.dsh.cmd-XXXX` / `.dsh.ps1-XXXX` 临时名，没有 `dsh.cmd`
→ 命令行找不到 `dsh`（但托盘用 `node lib/bin.js` 起的服务还在跑）。修法：重跑
`npm i -g @deepseek-ai/dsh@0.2.2-rc.5` 重建 shim。

### 6) 验证方法（不动用户的 3080 会话）
开 **第二个实例**：`dsh --profile web --patch <patch.yml> --port 3099 --no-open`，
patch 内容 `- id: dsh-lan` + `disabled: true`（否则抢 4080 会让 startup 整体失败）。
判定：stdout 无 `typert-loader: ... failed to register`、无 `startup failed: N required plugins did not activate`
即全绿；验完按端口 `Stop-Process` 清理。

### 7) 版本结果（均未发布 npm）
`dsh-cost-panel` **1.8.1** / `dsh-organizer-sidebar` **1.4.0** / `dsh-xchat` **1.1.0** /
`dsh-lan` **0.2.2**（顺带修 `dsh.client.inject:["slots"]` → `[]`）/ `dsh-file-actions` **0.1.1**。
### 8) 官方定价核对（2026-12-08）

按 <https://api-docs.deepseek.com/zh-cn/quick_start/pricing> 逐项核对 `LEGACY_RATES`（元/1M tokens）：

| 费率 | 官网 空闲 | 官网 高峰 | 插件旧值(空闲/高峰) |
|---|---|---|---|
| deepseek-flash 命中 | 0.02 | 0.04 | 0.05 / 0.10 ❌ |
| deepseek-flash 未命中 | 1 | 2 | 1.5 / 3.0 ❌ |
| deepseek-flash 输出 | 4 | 8 | 4.5 / 9.0 ❌ |
| deepseek-v4-pro 命中 | 0.15 | 0.30 | 0.15 / 0.30 ✓ |
| deepseek-v4-pro 未命中 | 4.5 | 9.0 | 4.5 / 9.0 ✓ |
| deepseek-v4-pro 输出 | 13.5 | 27.0 | 13.5 / 27.0 ✓ |

→ 只有 **Flash 档过期**，已改为空闲 `0.02/1/4`、高峰 `0.04/2/8`；`old` 档只用于 2026-08-17 之前的历史事件。
峰谷规则原本就与官网一致（工作日 9–12、14–18），补了"其余时段含中国法定节假日为空闲价"的措辞；
`TIER_LABELS` 改用官网现行模型名（`deepseek-flash` / `deepseek-v4-pro`，`isLegacy` 与 pro/flash 分档逻辑都能正确命中）。

另注：官网自 **2026-11-18 12:00** 起，服务端搜索/抓取的工具调用**本身不再计费**（结果拼进上下文按 token 计费）；
本插件只按 token 记账，无需改动。Search/Fetch API（5 元/1000 次）也不在插件记账范围内。