# DSH 工作台基座架构说明（Cordis v4 内核）

## 1. 分层架构

- **L0 Cordis 微内核**：负责 `Context` 作用域树、`Fiber` 生命周期、`Service` 依赖注入与 `ctx.effect` 逆序（LIFO）清理。
- **L1 核心基础设施服务**（`packages/kernel/src/services/`）：
  - `WorkbenchLoggerService`（`ctx.workbenchLogger`）：接管 Cordis 内部日志导出器，维护 500 条环形缓冲区并向前端实时推送日志流。
  - `StorageService`（`ctx.storage`）：基于 Node 22 原生 `node:sqlite`（WAL 模式），按命名空间隔离持久化 KV 数据。
  - `ServerService`（`ctx.server`）：基于 Hono + `@hono/node-server` + `ws`，支持可逆动态插件路由、`/ws` 控制面升级、开发态嵌入式 Vite 中间件及生产态 `/entries/:id/*` 与 SPA 托管。
- **L2 工作台控制面与桥接层**：
  - `WorkbenchService`（`ctx.workbench`）：提供调用方 Fiber 绑定的 `addEntry`、`rpc`、`provideState` 与 `broadcast`。
  - `PluginManagerService`（`ctx.pluginManager`）：管理 `workbench.yml` 声明式配置树、工作区 TS/JS 解析、`schemastery` Schema 序列化、异常隔离与开发态后端文件变更热重载。
- **L3 DSH 风格 Web 控制台**（`packages/web` + `packages/client-sdk`）：
  - 遵循 DeepSeek Harness（DSH）`--dsw-*` 与 `--dsw-alias-*` 语义令牌体系，支持零闪烁同步主题引导（`light` / `dark` / `system`）。
  - 统一 `ClientScope` 对称作用域与类型化插槽引擎（`sidebar.*`、`topbar.*`、`dashboard.widgets`、`statusbar.*`、`settings.section`）。
  - 生产态通过 `<script type="importmap">` 映射 `/vendor/{vue,vue-router,client-sdk}.js`，确保动态加载的插件共享宿主单实例 Vue 运行时。
- **L4 全栈插件生态**（`plugins/*`）：
  - `@workbench/plugin-system-monitor`：宿主机 CPU/内存/V8 堆遥测插件。
  - `@workbench/plugin-demo-hello`：覆盖 Schema 表单、SQLite KV、可逆 HTTP 路由、RPC、状态推送与前端页面/插槽/命令面板的完整示例插件。

## 2. 常用命令

```bash
# 开发模式（嵌入式 Vite + 前后端热重载，默认监听 http://127.0.0.1:3080）
pnpm dev

# 全量类型检查
pnpm typecheck

# 生产构建（shared -> client-sdk -> kernel -> web -> plugins）
pnpm build

# 生产模式启动
pnpm start

# 运行集成测试
pnpm test
```

## 3. 插件开发速查

- 后端入口：`export const name`, `export const inject`, `export const Config = Schema.object(...)`, `export function apply(ctx, config) { ... }`
- 前端入口：`export default defineClientPlugin((client) => { client.addPage(...); client.addSlot(...); client.addCommand(...); })`
- 所有通过 `ctx.workbench.*`、`ctx.server.route`、`ctx.timer.*` 与 `client.*` 注册的资源均自动绑定所属插件生命周期，停用或配置变更时零泄漏自动清理。
