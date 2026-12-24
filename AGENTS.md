# Workbench Foundation v2（工作台基座）· AGENTS.md

## 1. 项目北极星目标与原则
- **核心定位**：纯无头通用设备接口基座（`packages/protocol` + `packages/node-sdk` + `packages/transport-iroh` + `packages/dsh-gateway` + `nodes/*`）及顶层独立 DSH 插件（`plugins/dsh-task-board`）；**严禁与 DeepSeek Harness（`dsh 0.3.0+`）重复造平行微内核或前端壳**。
- **终局与节奏**：终局为去中心化设备网格（平等直连、互为主从），近期为单中枢星型；坚持「存在必要性原则」，只在现成工具真卡脖子的缺口上写代码。
- **SSOT 文档导航**（改动前按需查阅，勿凭猜测）：
  - 总规范与安全边界：[docs/SPEC.md](docs/SPEC.md)
  - 包分层与单向依赖：[docs/architecture.md](docs/architecture.md)
  - 协议与接口契约：[docs/interfaces.md](docs/interfaces.md)
  - 里程碑、长期需求（场景 1–6）与观察清单：[TODO.md](TODO.md)
  - 任务看板专项设计与台账：[docs/plans/2026-12-21-dsh-task-board-design.md](docs/plans/2026-12-21-dsh-task-board-design.md)

## 2. 代码与架构硬红线
- **单向依赖**：`packages/protocol` 零外部/Node/DSH 依赖；`packages/*` 与 `nodes/*` 严禁反向依赖 `plugins/*`；受 `scripts/check-arch.mjs` 与 `.devflow/config.json` 强制校验。
- **代码质量**：单源码/测试文件 `<= 800` 行；生产代码严禁 `@ts-ignore` / `@ts-expect-error` / `@ts-nocheck`；ESM（`"type": "module"`）+ TypeScript 严格模式。
- **DSH 0.3.x 插件与安全红线**：
  - 插件 `package.json` 必须 `engines.dsh: "^0.3.0-rc.1 || ^0.4.0-alpha.1"` 且 `dependencies: {}`（esbuild 打包）。
  - 禁止顶层 `export const inject`，统一通过 `ctx.inject(..., subCtx => ...)` 懒注入并配 `subCtx.effect` 可逆清理。
  - `connection.admit` 必须 Fail-Closed（显式判别 `{ rejection: 401 | 403 }` 真值对象陷阱）。
  - 跨进程剥离 `DSH_*` 与各类凭据环境变量；Windows 用 `taskkill /PID <pid> /T /F` 回收进程树。
  - 严禁 URL Query 传递 Token；大模型工具仅对 `exposeToAgent: true` 且命中白名单的命令按需暴露。
- **真实数据保护**：本机 `~/.dsh/task-board/board.sqlite` 存有用户真实账本，写入/破坏性 E2E 测试必须在独立临时 `DSH_HOME` 中执行。

## 3. 常用构建与验收命令
- **全仓验收**（本机无 `cargo` 时加 `WORKBENCH_SKIP_NATIVE_REBUILD=1`）：
  ```powershell
  $env:WORKBENCH_SKIP_NATIVE_REBUILD='1'; pnpm run build; pnpm run check:arch; pnpm run typecheck; pnpm run test
  ```
- **仅改任务看板插件**：先 `pnpm --filter @workbench/dsh-task-board build`，再跑 `check:arch` / `typecheck` / `test`（`antigravity-bridge.spec.ts` 直接运行构建产物 `lib/antigravity-mcp.js`）。

## 4. UI/UX 设计与视觉交付规范（前端生效；纯后端/CLI/文档豁免）

### 4.1 强执行 5 步设计流程（按规模裁剪）
- **全新独立页面 / 复杂交互流**：必须顺序完成全部 5 步，禁止跳过原型直接写生产代码。
- **已有界面的局部弹窗 / 增量模块**：浓缩为「≤15 行字符线框 + 5 态表 → 继承宿主样式编码 → 真机截图验收」。
- **纯文案 / 间距 / 配色微调**：直接修改并截图确认。

1. **先做减法与信息架构（不碰配色）**：先写清 4 项再画图——① 首屏 3 秒唯一核心任务；② 首屏密度上限（标题状态 + 1 句结论 + ≤3 指标 + 1 个主动作，列表每行 ≤3 项信息、严禁行内堆按钮组）；③ 默认折叠进抽屉/二级页的次级信息；④ 明确砍掉不做的内容。
2. **锚定真实标杆与 Token**：禁止依赖“高级/现代/科技感”等抽象词。优先继承宿主原生中性色、细分割线与主题 CSS 变量；独立产品须先锁定 1 套克制色板（底色/表面/细线/主次文字灰度/唯一主强调色）与 8px 间距基准。
3. **低成本探索与真实数据原型**：复杂新页先给 2–3 个版式方向或单页静态可点击 HTML 原型（原型切换条包在 `<!-- MOCK-ONLY: STATE-SWITCHER -->` 中，严禁进生产）；**必须填入真实长度的中文业务文案与真实数据量**，禁用假短词占位。
4. **5 态边界体检（进生产前必过）**：逐一明确「空态 / 加载与重连态 / 正常态（1–100 条）/ 异常报错与断网态 / 极端边界态（超长中文、窄屏手机、浅深双主题）」。
5. **生产实现 + 真机截图减噪闭环**：落地后必须实际渲染并审视真实截图（覆盖桌面 + 手机 / 浅 + 深主题），至少完成 1 轮自查收光：砍掉多余边框与阴影、拉开主次字重灰度对比、将非主路径按钮降级为文字/幽灵按钮、验证真实点击与键盘交互。

### 4.2 反“AI 味”负面清单（硬禁令）
- **禁止**紫蓝渐变背景、霓虹发光、多重厚阴影、无节制玻璃拟态。
- **禁止**“卡片套卡片”、用高饱和彩色胶囊充当装饰、强行在顶部塞一排无意义的 4 格 KPI 统计卡。
- **禁止**用 Emoji 替代 UI 图标（统一使用同线宽极简 SVG 图标）。
- **语义色严格克制**：状态色仅表达明确业务语义且全站一致，绝不作装饰。

### 4.3 协作分工红线
- 涉及版式方向、信息删减或视觉取舍时，向人类给出带视觉/体验影响的选项拍板，不替人类做无依据的审美臆测。
