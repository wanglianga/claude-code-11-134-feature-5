# 字幕工作台 · Subtitle Workbench

一个纯浏览器运行的字幕编辑工作台：**一边听看片段一边改字、拖动整数毫秒入出点**，
播放高亮、句表与 Canvas 画面始终来自同一套时间规则与同一个已确认修订；
支持本地视频导入、代码生成带时间标记的测试画面、文字/时间编辑、字素级拆分、
相邻合并、撤销重做、IndexedDB 工程恢复，以及导出本题规定的 JSON 字幕包。

**新增「双语字幕对齐台」**：导入两份本地字幕轨（源/译，SRT / WebVTT / JSON），
在只允许 1-1 / 1-2 / 2-1 / 1-0 / 0-1 的步集合上做**精确有理数费用**动态规划对齐，
支持完整 DP 表与分治三行窗口两种回溯、作者锁、候选确认、漂移待复核、已确认组同步拖时，
并导出含双轨身份与组关系的对齐包。全程**不做机器翻译、不猜语言语义**。

技术栈：**React 18 + TypeScript（strict）+ Vite 5 + Canvas 2D + HTMLMediaElement + IndexedDB + Vitest**。
无后端、无账号、无外部服务；所有数据只保存在本机浏览器。

---

## 1. 本地启动

要求：Node.js ≥ 20（开发机已验证 Node 22.14.0 / npm 10.9.2）。

```bash
# 1. 安装依赖（国内网络可使用 npmmirror；本仓库 package.json 未写死源）
npm install

# 2. 开发服务器（默认 http://localhost:5173，监听 0.0.0.0）
npm run dev

# 3. 生产构建（先 tsc 类型检查，再 vite build，输出 dist/）
npm run build

# 4. 本地预览生产包（http://localhost:4173）
npm run preview

# 5. 核心逻辑单元测试（Vitest，纯函数，101 个用例 = 单轨 58 + 对齐台 43）
npm test            # 单次运行
npm run test:watch # 监听模式

# 6. 仅类型检查
npm run typecheck
```

> 依赖安装如遇 npm 家目录权限问题，可加 `npm_config_cache=/tmp/npm-cache`。

## 2. Docker 一键启动（交付物含 Dockerfile / Compose / nginx）

```bash
docker compose up --build
# 打开 http://localhost:8080
```

- 多阶段构建：`node:22-alpine` 内 `npm ci && npm run build`，`nginx:1.27-alpine` 托管 `dist/`。
- Dockerfile 默认使用 `https://registry.npmmirror.com`（可用 build-arg `NPM_REGISTRY` 覆盖）。
- 容器内 nginx 对静态资源与视频/字体文件配置了缓存与 Range 支持，`/` 回退 `index.html`。
- 停止：`docker compose down`。

## 3. 测试账号 / 测试数据

本应用是**纯本地工具，没有登录与账号体系**，因此没有测试账号；数据全部在浏览器 IndexedDB。
题目要求的标准测试夹具已内置为一键示例：

- 打开应用 → 欢迎页点击 **「🧪 载入规范示例 A/B」**（顶栏也有同名按钮）。
- 应用会用 Canvas + MediaRecorder **代码生成一段恰好 5000ms、烧录时间戳/秒区间刻度/时间尺的 WebM**
  （首次约录制 5 秒，之后 Blob 存入 IndexedDB 复用），并载入规范字幕：

  | 句 | id | 区间 [startMs, endMs) | 原文 |
  | --- | --- | --- | --- |
  | A | `cue-A` | `[0, 1000)` | `A 句：从零毫秒开始` |
  | B | `cue-B` | `[2000, 3000)` | `B 句：两秒位置的标记` |

- 也可点击 **「🎞️ 生成测试画面」** 只生成 5000ms 标记视频；或 **「📁 导入本地视频」** 选择任意浏览器可播放的 mp4/webm/mov（视频 Blob 同样存入 IndexedDB）。
- **对齐台规范样例**：顶栏「🔗 双语对齐台」→「🧪 对齐样例」。源 3 句（首句 `[0,500)` 缺译）、
  译 3 句（`[1300,1400)`+`[1500,1600)` 合对第一源句，`[3000,4000)` 对第二源句），
  期望步序列固定为 `1-0 → 1-2 → 1-1`，用于核验「每句覆盖一次、不串序、首句缺译」。
- 自动化验证钩子：页面控制台/Playwright 内可使用 `window.__WB__`（单轨 `getState / seek / drag / split / exportPackage ...`；
  对齐台 `alignment.loadSample / solve / confirm / toggleLock / review / shift / editCue / exportPackage ...`），仅供本机验证。

## 4. 本题规则的实现位置与行为约定

### 4.1 时间与可见性（`src/core/time.ts`、`src/hooks/usePlayer.ts`）

- 媒体时间唯一来源：`Math.floor(video.currentTime * 1000)`，由 `requestAnimationFrame` 每帧读取真实 `currentTime`。
- 可见字幕严格满足 `startMs <= tMs && tMs < endMs`：**恰到出点即消失**（t=1000 时 A 不再显示）。
- 入/出点为**整数毫秒**；`start >= 0`、`end > start`、`end <= 媒体时长`；单轨、**不得重叠**，相邻端点允许（`A.end === B.start`）。
- seek 发起后置「定位中…」徽标，由媒体元素 `seeking/seeked` 事件（配合真实 `currentTime` 校验快速连续 seek）清除；
  **不使用墙钟延迟推算新媒体位置**。暂停状态下拖动时间轴同样直接赋值 `currentTime`，高亮/Canvas/句表全部由当前时间纯函数派生，跳回后不残留上一句。

### 4.2 断行与显示参数（`src/core/layout.ts`、`src/components/SubtitleCanvas.tsx`、`src/hooks/useLayouts.ts`）

- 画幅（16:9 / 9:16 / 1:1 / 4:3 / 21:9，逻辑坐标系长边基准见 `FRAME_SIZES`）、字幕框（对齐/边距/内边距/背景/圆角）、
  字体（内置思源黑体 Noto Sans SC + 系统黑体/宋体/等宽）、字号、最大行数均由用户在右侧面板给定，随工程与导出包保存。
- 字体加载后用 **Canvas 2D `measureText` 实际测量**（`document.fonts.load` + `fonts.ready` + `loadingdone`，并有 2.5s 兜底）；
  字体晚就绪时先以回退字体测量并标记 `fontReady=false`，就绪后自动重测、重绘。
- 断行固定**从左到右贪心尽量装满**；用 `Intl.Segmenter` grapheme 粒度切分，**绝不拆开显示字素**
  （`e + U+0301` 组合簇、emoji ZWJ 序列整体保留）。
- ASCII 词（连续 ASCII 非空白字素）默认整体在词边界换行；**仅当该词自身宽度超过整行可用宽度时，才按字素逐字符拆**。
- 显式 `\n`（合并产生）为硬换行；原文永不删字、缩字。
- 行数 `> maxLines` 时布局标记 `overflow`：Canvas 红框提示、句表面板与导出校验报告超限，
  **导出按钮被阻止并列出超限句**，不自动删改文字。
- Canvas  backing store 为画幅逻辑分辨率，CSS 盒按 `object-fit: contain` 计算出的视频实际矩形对齐，保证字幕与画面同位。

### 4.3 拆分 / 合并 / 来源关系（`src/core/cues.ts`、`src/components/SplitDialog.tsx`）

- 拆分必须同时满足：拆分时刻为**严格内部整数毫秒** `start < splitMs < end`；文本边界为**严格内部字素边界** `0 < g < graphemeCount`
  （对话框以字素芯片 + 间隙按钮 + 滑块选择，实时预览左右文）。
- 两个子句写入 `source: { kind:'split', parentId, rootId, splitTimeMs, graphemeIndex }`，保留来源关系；可 Ctrl+Z 撤销。
- 合并只接受**轨道连续且时间端点严格相等**的两句，合并文本为 `` `${a.text}\n${b.text}` ``（连接**原文**而非显示行），
  记录 `source: { kind:'merge', childIds }`。句表每行有「合并下句」，编辑器中有相邻合并按钮（不满足时禁用并说明）。

### 4.4 整句拖动与冲突策略（`src/core/drag.ts`、`src/components/Timeline.tsx`、`src/components/DragPreviewDialog.tsx`）

- 时间轴上拖动字幕块 = 整句移动：**保持原持续时间、只向后（时间增大）移动**；向前改时用两侧入/出点手柄或数字输入（不重叠才保存）。
- 实现者选定的**默认提交策略为「夹紧（clamp）」**：把选句起点夹到原始顺序紧邻后句允许的最近位置
  （`newEnd <= next.start`，相邻允许）并受媒体末端约束，**其他句时标完全不变**，未必到达指针目标。
- 同时完整实现并测试了题目描述的**「联动推送（cascade）」**：优先到达指针目标，把所有受碰撞后句依次推到前句结束处，
  未碰撞后句保持不动。
- 两种策略在松开拖动后都**先产出完整预演**（每一条受影响句的旧/新区间与 Δms），在确认对话框中可切换策略对比；
  用户点击「确认原子提交」后才一次性写入（单个撤销步）。**联动不是静默副作用**。
- 指针原始目标终点超出媒体末端时，所选方案**整次拒绝**（对话框/Toast 说明），不截短、不删句；提交前还有 `validateTrack` 防御校验。
- 规范样例（媒体 5000，A=[0,1000)、B=[2000,3000)，A 拖到 2500）：
  - 夹紧：**A → [1000,2000)，B 保持 [2000,3000)**；
  - 联动：**A → [2500,3500)，B → [3500,4500)**。
  两组数值均由单元测试固定（`test/drag.test.ts`），浏览器 E2E 也通过真实鼠标拖动与 `window.__WB__.drag` 核验。

### 4.5 撤销 / 恢复 / 导出一致性（`src/state/useProjectStore.ts`、`src/storage/idb.ts`、`src/core/exportPackage.ts`）

- 每次原子提交产生递增 `revision`；打字与滑块连续编辑通过 coalesceKey 合并为一步撤销；Ctrl/Cmd+Z、Ctrl+Shift+Z / Ctrl+Y、按钮均可撤销重做；Ctrl+S 立即保存。
- 文档（含全部字幕、显示参数、修订号）与媒体 Blob 存 IndexedDB（库 `subtitle-workbench`，store `kv` / `blobs`），
  编辑后 500ms 防抖自动保存；重开页面出现「恢复工程」卡片，恢复后连同媒体 Blob 一起还原。
- 导出的 `subtitle-package/v1` JSON 绑定**点击导出瞬间捕获的文档修订快照**：导出过程中继续编辑产生的新修订不会进入该包
  （`test/export.test.ts` 覆盖快照解耦）。包内保存原文（含 `\n`）、全部显示参数、测量字体说明与每句断行结果；
  重读工程/换字体会**重新测量**，包内 `measurement.note` 明确不承诺跨字体像素完全一致。
- 导出前做轨道校验 + 行数超限校验，`validation.publishable=false` 时阻止下载。

### 4.6 JSON 字幕包结构（`format: "cc-subtitle-workbench/package"`, `schemaVersion: 1`）

```jsonc
{
  "format": "cc-subtitle-workbench/package",
  "schemaVersion": 1,
  "revisionId": "rev-3",
  "revision": 3,
  "exportedAt": "2026-12-02T00:00:00.000Z",
  "media": { "name": "...webm", "durationMs": 5000, "kind": "sample", "mime": "video/webm", "width": 1280, "height": 720 },
  "display": {
    "aspect": "16:9",
    "frame": { "width": 1920, "height": 1080 },
    "fontFamilyId": "noto-sans-sc",
    "fontString": "700 46px \"Noto Sans SC\", ...",
    "fontSize": 46, "maxLines": 2, "lineHeightRatio": 1.4,
    "box": { "marginXRatio": 0.06, "align": "bottom", "paddingX": 28, "bgOpacity": 0.55, /* ... */ }
  },
  "measurement": { "engine": "canvas2d-measureText", "fontReady": true, "note": "..." },
  "timingRule": {
    "unit": "integer-ms",
    "visibleCondition": "startMs <= floor(currentTime*1000) < endMs",
    "trackCount": 1, "overlapAllowed": false, "adjacentEndpointsAllowed": true
  },
  "cues": [
    {
      "id": "cue-A", "startMs": 0, "endMs": 1000, "durationMs": 1000,
      "text": "A 句：从零毫秒开始",
      "source": { "kind": "original" },
      "layout": { "lineCount": 1, "maxLines": 2, "overflow": false,
                  "lines": [ { "text": "A 句：从零毫秒开始", "widthPx": 512.3 } ] }
    }
  ],
  "validation": { "trackIssues": [], "overflowCueIds": [], "publishable": true }
}
```

### 4.7 双语字幕对齐台（`src/core/alignment.ts` 等，入口：顶栏「🔗 双语对齐台」）

- **双轨身份独立保留**：源轨/译轨分别从本地 `.srt / .vtt / .json` 导入（`trackIO.ts`），
  各自保存 `trackId / originName / format / importedAt` 与整数毫秒时间；导入即做半开区间
  不重叠校验（相邻端点允许），失败整体拒绝。对齐只建组关系，**绝不改写两轨字幕、不翻译、不猜语言**。
- **允许的对齐步仅 1-1 / 1-2 / 2-1 / 1-0 / 0-1**：顺序保持、每句恰入一组；
  `validateAlignment` 固定「全覆盖、无重复、组内连续、全局不串序、锁合法」不变量。
- **精确费用（`rational.ts`，全程不取整）**：
  - 双侧组 = `|两侧组区间中心毫秒差| + |两侧显示字素总数差| × 长度权`；
    组中心 = `(最早入点 + 最晚出点) / 2`，半毫秒以分数 `num/den` 保留；
  - 单侧缺失（1-0 / 0-1）= 用户给定的**固定缺失罚分**；
  - 长度权与缺失罚分都是**非负整数**参数；累加与比较全部交叉相乘精确进行，浮点仅用于界面展示。
- **两种回溯（可在工具栏切换）**：
  - 完整 DP 表：保留全部 `(n+1)(m+1)` 单元格与回溯指针，回查直接，峰值占源译条数乘积空间；
  - 分治 + **固定三行代价窗口**：2-1 步从 i-2 跳来，故窗口至少保当前行与前两行；
    Hirschberg 式在译句轴中点切分，前/后向向量在格点连接——穿过分界的都是**完整对齐步**，
    1-2 / 2-1 组不会被截断；代价是分界列重复计算（`recomputedBoundaryCells`）。
  - 实测 40×40：完整表峰值槽位 1681、费用求值 8000；分治峰值 182、求值 15000、递归 15 节点。
- **确定并列规则**：候选按固定步优先级 `1-1 → 1-2 → 2-1 → 1-0 → 0-1` 评估，取第一个达到最小费用的前驱；
  分治连接点并列取最小行号。两模式总费用经单元测试断言**精确相等**。
- **作者锁（硬约束）**：锁组内各侧必须在轨上连续，锁之间同侧重叠或两侧顺序交错都**拒绝并提示冲突组**，
  不静默替换；带锁求解时锁组原样保留（id/依据/锁定标志不动），只求解锁间自由段。
- **候选 → 确认 → 关联**：求解结果默认都是未确认候选（虚线连线）；编辑者逐组「确认关联」后才建立关系，
  确认时记录逐句依据（id + 文字 + 入出点 + 时间戳）。
- **逐句试听定位**：点组上的「▶ 逐句试听定位」跳到组内最早入点；点任一句卡片跳到该句入点（真实 `currentTime`）。
- **同步拖时只对已确认组显式执行**（`sync.ts`）：组内每句按**同一整数毫秒平移量**移动、时长不变，
  移动后逐轨校验非负/end>start/半开区间不重叠；任一约束失败**整组拒绝**，轨保持原样。
- **改文字或时间 → 待复核**：受影响组置 `needsReview`，关系与旧依据保留；漂移检测按依据逐句比对，
  依据句缺失时复核直接报错，**不会把后来同号新句自动接回**；「复核通过」才刷新依据并清标记。
- 界面展示候选连线、每费用组成（中心差/长度项/缺口项/合计精确分数）、单侧缺口芯片、
  锁/确认/待复核徽标与上次求解的工作量统计；页面底部明示「费用最小≠译文语义正确」。

### 4.8 双轨对齐包（`format: "cc-subtitle-workbench/alignment-package"`, `schemaVersion: 1`）

导出/下载/重读均在 `alignmentExport.ts`：包内含双轨身份与全部整数毫秒字幕、组关系（步类型、两侧句 id、
锁/确认/待复核、确认依据、精确费用快照）、费用参数、回溯模式、缺口清单（缺译/缺源分组）与 validation。
`reloadAlignmentPackage` 重读时重跑双轨轨道校验与对齐不变量，并自动同步漂移待复核标记；
`test/alignmentExport.test.ts` 固定往返后锁、缺口、时间、来源身份与费用逐项一致。

## 5. 目录结构

```
src/
  core/            纯领域逻辑（与 React/DOM 解耦，可单测）
    types.ts       类型、默认显示参数、字体选项、画幅尺寸、font 字符串
    time.ts        currentTime→ms、可见性、轨道校验、坐标换算、时间码
    grapheme.ts    Intl.Segmenter 字素切分与边界拆分
    layout.ts      贪心断行 + ASCII 词超长逐字素拆 + 超限标记
    drag.ts        clamp / cascade 两路拖动规划与预演
    cues.ts        入出点编辑、拆分、合并、删除、新增、修订号
    exportPackage.ts  单轨 JSON 字幕包构建与下载
    sample.ts      5000ms A/B 规范示例与空白工程
    testPattern.ts Canvas 时间标记画面绘制 + MediaRecorder 生成 + Canvas 测量器
    rational.ts    精确有理数（num/den，交叉相乘比较，中心不取整）
    alignmentTypes.ts  对齐台领域类型（轨/组/依据/费用快照/统计）
    alignment.ts   费用 DP、完整表/分治三行窗口回溯、锁校验、漂移/复核
    alignmentStore.ts 对齐文档纯函数操作（求解/确认/锁定/编辑/复核）
    alignmentSample.ts 源2译3+首句缺译样例与长片夹具
    alignmentExport.ts 双轨对齐包构建/下载/重读校验
    trackIO.ts     SRT/WebVTT/JSON 本地字幕轨解析与轨身份保留
    sync.ts        已确认组同步拖时规划（统一平移、逐轨不重叠、整组拒绝）
    uid.ts
  state/useProjectStore.ts  文档状态、撤销/重做（合并）、Toast、IDB 自动保存
  hooks/usePlayer.ts        video ref、rAF 时间同步、seek 定位状态机、播放控制
  hooks/useLayouts.ts       字体就绪与布局 memo
  hooks/useAlignmentWorkbench.ts 对齐台状态、IndexedDB 自动保存、漂移巡检
  lib/layouts.ts            共享测量器 + 按文档计算布局（预览/导出同路径）
  storage/idb.ts            IndexedDB kv / blobs 存储（含对齐台文档）
  components/       Header / WelcomeOverlay / PlayerStage / SubtitleCanvas /
                    Transport / Timeline / CueList / CueEditor / SettingsPanel /
                    DragPreviewDialog / SplitDialog / ToastStack /
                    AlignmentWorkbench（双语对齐台全屏工作台）
  App.tsx          接线、快捷键、导出快照、window.__WB__ 验证钩子（含 alignment.*）
  main.tsx         入口（引入内置 Noto Sans SC 400/700）
  styles.css
test/              Vitest：time / grapheme / layout / drag / cues / export（58 用例）
                   + rational/alignment / trackIO / alignmentExport（41 用例，共 99）
e2e/browser-check.mjs       单轨工作台真实浏览器 Playwright 验证（可选）
e2e/alignment-check.mjs     双语对齐台真实浏览器 Playwright 验证（可选）
Dockerfile / docker-compose.yml / nginx.conf / .dockerignore
```

## 6. 验证方式与实际执行结论

> 以下结论均为本工作区中**实际执行**的结果（环境：Debian 12 容器，Node 22.14.0）。

### 6.1 自动化单元测试

```bash
npm test
```

实际结果：**9 个测试文件、101 个用例全部通过**（单轨 6 文件 58 用例 + 对齐台 3 文件 43 用例），单轨部分覆盖：

- `floorCurrentTimeMs` 取整与非法值；`start<=t<end` 在 999/1000/2000/3000 的可见性；
  相邻端点允许、重叠/负时间/end<=start/超媒体/非整数校验。
- 组合字符 `e+U+0301`、emoji ZWJ 字素完整性与严格边界拆分、无损拼回。
- 贪心断行装满、硬换行、ASCII 词整词换行、ASCII 词宽过整行逐字素拆、
  超长词与 CJK 混排填充、组合簇不拆、超 maxLines 标记 overflow 且不删字。
- **规范样例两路拖动数值**：夹紧 A→[1000,2000)/B 不变；联动 A→[2500,3500)/B→[3500,4500)；
  媒体末端溢出整次拒绝；只向后；联动链遇未碰撞句停止；越界链拒绝；来源字段保留。
- 拆分双约束与来源关系；合并相邻/连续性/换行连接原文；时间编辑校验；新增句夹紧。
- 导出包 schema、修订快照与后续编辑解耦、超限/重叠 `publishable=false`、JSON 稳定与字体测量说明。

对齐台 43 个新增用例（`test/alignment.test.ts`、`test/trackIO.test.ts`、`test/alignmentExport.test.ts`）覆盖：

- **精确有理数**：半毫秒中心保持 `num/den` 不取整；交叉相乘比较；加/减/乘/绝对值与非法分母防护。
- **规范样例（源 3 句含首句缺译、译 3 句）**：完整表与分治都给出 `1-0 → 1-2 → 1-1`；
  每句恰入一组、无重复、索引单调不串序；第一源句恰含前两译句；总费用等于各组精确费用之和。
- **单组费用组成**：中心差（如 1-2 组为精确 50ms）、字素差×长度权、缺失固定罚分；步类型/句数不符抛错。
- **并列确定性**：对称数据两模式同结构（优先 1-1）；步集合恰为五种允许步。
- **锁**：合法锁重解后 id/依据/锁定不变；同侧重叠、两侧顺序交错、组内非连续均拒绝并带冲突信息；冲突锁求解抛错不静默替换。
- **漂移/复核**：改文字或改时间 → 受影响组待复核、他组不变；复核刷新依据清标记；依据句缺失复核拒绝且不自动接回同号新句。
- **同步拖时**：仅已确认组可执行；统一平移量保时长；重叠/负入点/非整数整组拒绝且轨不变；平移后待复核。
- **长片工作量对比（实测输出）**：40×40 完整表峰值 1681 槽位/8000 次费用求值；
  分治峰值 182 槽位/15000 次求值/15 个递归节点/127 个分界重复格；中间拆句（25×24）两模式仍同费用同结构。
- **导入**：SRT/WebVTT/JSON 解析、轨身份与整数毫秒时间、VTT 注释与内联标签过滤、重叠/空文件/坏 JSON 拒绝。
- **导出重读**：双轨身份、组关系、锁、缺口、精确费用往返一致；漂移组重读自动待复核；破坏覆盖/轨道重叠被校验捕获。

### 6.2 类型检查与构建

```bash
npm run typecheck   # tsc -b，strict + noUnusedLocals，实际通过（exit 0）
npm run build       # tsc -b && vite build，实际成功：dist/ 产出 index.html、
                    # assets/index-*.js（约 247 kB / gzip 84 kB）、CSS 与 Noto Sans SC 子集字体
```

### 6.3 真实浏览器验证（Playwright + Chromium headless-shell）

在独立目录安装 `playwright@1.49.1` 与 chromium-headless-shell（本容器缺少的系统运行库以
`apt-get download` + `dpkg-deb -x` 解压到 `/tmp/chrome-libs` 并通过 `LD_LIBRARY_PATH` 注入；
headless-shell 二进制从 Playwright 官方 CDN 下载），对 `npm run preview`（http://127.0.0.1:4173）
运行仓库内 `e2e/browser-check.mjs`（该脚本不进入项目 dependencies）。

**实际运行记录（2026-12-02，Debian 12 容器 / Node 22.14 / Chromium 131 headless-shell）：
仓库脚本 `e2e/browser-check.mjs` 一次跑通 `46/46 PASS、退出码 0`**，截图与导出包保存在
`/tmp/wb-e2e/shots-final/`（9 张过程截图 + `export-package.json`）。覆盖结论：

- 欢迎页/一键示例：MediaRecorder 真实生成 5000ms 时间标记 WebM 并载入 A/B；字体就绪态翻转；
  t=0 Canvas 字幕非透明像素 42748，t=1000 恰好出点时 Canvas 像素归零、句表无 active 行。
- 边界与同步：990→A、1000→null（`timeMs=1000`）、2005→B、3005→null；快速 500→2500 连跳后稳定 B、
  定位徽标消失；暂停中真实鼠标拖动时间轴到 2500 高亮为 B；播放 1.6s 后 `currentTime` 前进到 1551ms。
- 拖动策略：真实鼠标拖 A 松开→预演框默认夹紧显示 `0–1000 → 1000–2000（+1000ms）`、仅 1 条受影响行，
  确认后状态精确为 A[1000,2000)/B[2000,3000)、修订 +1，顶栏撤销按钮复原；
  `window.__WB__.drag(...,2500,'clamp'|'cascade')` 精确得到题面两组数值
  （夹紧 A[1000,2000) B 不变；联动 A[2500,3500) B[3500,4500)）；
  UI 切换联动后预览两行（本环境鼠标坐标映射下目标为 2426，结果 A[2426,3426)/B[3426,4426)），
  校验时长保持/相邻/不超末端且提交结果与预览逐值一致。
- 字素拆分：写入 `café世界` 后拆分对话框显示 6 个芯片（组合簇 `é` 为一个芯片），
  边界 4 + 时刻 500 时左预览 `café`（组合记号完整）、右预览 `世界`，确认后三句为
  `[0,500)`/`[500,1000)`/B`[2000,3000)`；点「合并下句」得到 `café\n世界`。
- 导出：真实下载 JSON，`format/schemaVersion/revision` 与当前修订一致（rev=4），
  句子时间/原文逐字一致，`publishable=true`，包含 `display` 显示参数与 `measurement`，
  合并句断行布局为 `["café","世界"]`。
- 工程恢复：刷新后出现恢复卡片，恢复后字幕文本（含 `\n` 合并句）与媒体 Blob（IndexedDB）均还原、时长正确；
  恢复后新增字幕→修订 +1，撤销按钮回退条数与修订；全程浏览器控制台无未预期错误。

> 说明：E2E 首次运行曾暴露一个真实初始化缺陷——启动 loading 早返回导致 `<video>` 晚于播放器事件
> 监听挂载，`loadedmetadata/seeked` 未绑定（定位态不清除、时长不更新）。已修复为「主树常驻 + 启动屏覆盖层」，
> 并加固无 source 时的 seek 守卫；修复后上述 46 项全部通过。这也是坚持做真实浏览器验证的价值。

运行方式（在项目外或安装可选依赖后）：

```bash
# 终端 A
npm run preview
# 终端 B（可选 E2E 依赖；脚本不进入项目 dependencies）
mkdir -p /tmp/wb-e2e && cd /tmp/wb-e2e && npm i playwright@1.49.1
npx playwright install chromium          # 若官方 CDN 慢，可设 PLAYWRIGHT_DOWNLOAD_HOST 镜像
cp /workspace/134-feature-5/e2e/browser-check.mjs . && node browser-check.mjs
# 若 Chromium 缺系统库且无 root，可参考下文解压 deb + LD_LIBRARY_PATH 的方式，
# 或直接在有完整桌面库的环境 / Docker 中运行。
```

### 6.3b 双语对齐台真实浏览器验证（Playwright + headless-shell）

**实际运行记录（2026-12-02，Debian 12 容器 / Node 22.14 / Chromium 1148 headless-shell）：
`e2e/alignment-check.mjs` 一次跑通 `37/37 PASS、退出码 0`**，截图与导出包在 `/tmp/wb-e2e/shots-align/`
（4 张过程截图 + `alignment-package.json`）。覆盖结论：

- 真实文件输入导入源 SRT / 译 VTT：轨身份（文件名/格式/trackId）、整数毫秒时间与句数正确，VTT 注释与标签被过滤。
- 完整表与分治都给出 `1-0 → 1-2 → 1-1`；候选默认未确认；源 3 句、译 3 句每句恰入一组、无重复、不串序；
  首句缺译缺口芯片与「第一源句对应前两译句」结构均被断言；两模式总费用精确相等（分数 `680/1`）。
- 未确认组平移被拒；确认/锁定落库；改大缺失罚分重解后锁组原 id/依据/锁定保留，恢复默认参数结构回到样例。
- 已确认组统一平移 +200ms（两侧同量、时长不变、自动待复核）；制造重叠的 -2500ms 平移整组拒绝且轨时间不变；
  复核通过清标记并刷新依据；改文字后组待复核且旧依据保留（不自动接回）。
- 点击句卡片/组试听按钮真实驱动 `<video>.currentTime` 跳到该句/组入点（`timeMs=1000` 精确命中）。
- 真实下载对齐包：格式、双轨身份、锁、缺口、精确费用与「不代表译文语义正确」声明齐全；
  刷新后从 IndexedDB 恢复，组/锁/待复核标记、双轨时间与来源身份逐项一致；控制台无未预期错误。

> 环境注记：容器无 root 且缺 Chromium 系统库。实际用 `apt-get download` 的无 root 替代方案——
> 从 `deb.debian.org/debian/pool/main` 按 **bookworm 版本号**（避开 trixie 的 `t64` 改名与 GLIBC_2.38 依赖）
> 抓取 atk / at-spi / cairo / pango / nss / nspr / libdrm / mesa / xkbcommon / libXi / wayland 等 deb，
> `dpkg-deb -x` 解压到 `/tmp/chrome-libs`，再以 `LD_LIBRARY_PATH=<解压出的 x86_64-linux-gnu 目录>`
> 运行 `chromium_headless_shell-1148`。曾误用高版本 deb 触发 GLIBC_2.38 缺失，固定 bookworm 版本后解决。

### 6.4 人工验收清单（题目点名的易错点）

1. **恰到出点**：把播放头停在某句 `endMs`（如 A=1000）：Canvas 字幕与句表高亮同时消失；停在 999 仍显示 A。
2. **快速跳句**：连续点击不同句行/时间轴位置，最终高亮只落在最后目标句，「定位中」徽标在 `seeked` 后消失。
3. **暂停中拖时间**：暂停状态拖动时间轴，画面字幕随实际 currentTime 切换，不残留上一句。
4. **组合字符拆分**：把文字改成含 `café`（e+组合记号）或 emoji 的句子，拆分对话框中组合簇是一个芯片，拆分后两侧拼回原文。
5. **字体晚就绪**：切换到内置/系统字体时面板显示「字体加载中」，就绪后状态变绿且 Canvas 按新字体重新断行。
6. **导出期间继续编辑**：点击导出后（导出为同步快照构建 + 短字体等待）立即改字，下载的 JSON 仍属于点击时的修订。
7. **拖动冲突**：载入示例拖 A 到 2500，先看预演表；默认夹紧提交得 A[1000,2000)；重载示例再拖并切「联动推送」得 A[2500,3500)/B[3500,4500)。
8. **超限阻止发布**：把最大行数调到 1 或加长文字，Canvas 红框、导出被拦截并提示具体句；恢复后可导出。
9. **工程恢复**：编辑后刷新页面，出现恢复卡片，恢复后字幕、样式与视频都在。

### 6.5 双语对齐台人工验收清单

10. **样例结构**：对齐台点「🧪 对齐样例」→「运行对齐求解」，得到 3 组 `1-0 / 1-2 / 1-1`，第一行显示「缺译缺口」，第一源句卡片连着前两译句。
11. **精确费用**：任一双侧组的费用区显示中心差、长度项（带两侧字素数）、缺口项与合计的**分数形式**；把长度权/缺失罚分改成不同非负整数后重解，结构可随参数变化但费用始终可精确复算。
12. **双回溯一致**：在完整表与分治窗口间切换并分别求解，总费用完全相等、组结构一致；统计面板显示分治峰值槽位显著更小、分界重复计数 > 0（大尺寸时）。
13. **确认前无关联**：求解后所有组都是「候选」虚线；同步平移输入框禁用；逐组「确认关联」后才变实线并允许平移。
14. **锁冲突拒绝**：尝试构造同侧重叠或两侧顺序交错的锁（可借助不同参数重解后锁定），界面 Toast 明确报「冲突锁已拒绝」，原锁不变。
15. **同步拖时整组拒绝**：对已确认组输入会与邻句重叠的平移量，提示整组拒绝且两轨时间保持原值；合法平移后两句同量移动、组进入待复核。
16. **漂移不自动接回**：改某句文字，所在组出现「待复核」红标，组详情的确认依据仍显示旧文字；点「复核通过」才刷新；删除依据句后复核直接报错。
17. **导出往返**：导出对齐 JSON，检查包内双轨 `originName/trackId`、整数毫秒时间、锁、缺口、组依据与 `semanticNote`；刷新重开对齐台后这些状态全部恢复。

---

## 7. 已知边界（如实说明）

- 单轨工作台仍只导出本题规定的 `cc-subtitle-workbench/package` JSON；SRT/WebVTT/JSON 的**导入**用于双语对齐台双轨，
  对齐台另有独立的 `alignment-package/v1` 导出格式，不反向导出 SRT/VTT 文件。
- 对齐台只做结构对齐（时间中心 + 字素长度的用户参数费用），**不做机器翻译、不识别语言、不评判译文语义**；
  费用最小仅代表给定参数下的代价最小，关联必须人工确认。
- 单条主字幕轨的语音识别、时间轴波形不在范围；对齐台为独立双轨视图，不与主轨合并显示。
- 代码生成测试画面依赖浏览器 `Canvas.captureStream` + `MediaRecorder`（Chrome/Edge/Firefox 现代版本支持；
  本仓库验证使用 Chromium headless-shell）。
- 跨字体/跨机器的断行像素不保证一致；包内保存导出时实测宽度与字体信息，重读后按当前字体重新测量。
- 分治回溯以固定三行窗口换取峰值空间，代价是分界列重复计算（统计面板如实展示 `recomputedBoundaryCells`），
  两模式解的费用与结构由测试保证一致；超大长片建议使用分治模式。
- Docker 镜像在无 Docker 守护进程的交付环境中未实际构建；Dockerfile/compose 按标准多阶段写法提供，可在任意带 Docker 的环境一键构建。
