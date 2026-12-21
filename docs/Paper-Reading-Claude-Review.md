# Paper Reading — 实现总结与 Claude Code 审查说明

核对日期：2026-10-13。代码快照：`896723e0ebff869654c4556c8ae7b619234aecd5`。本次核对工作区干净，没有修改应用代码。

## 1. 项目定位与当前阶段

面向 PhD 论文阅读的网页应用，目标是：归档论文 → 原文阅读 → 翻译 / 技术解释 / 英语积累 → 标注与互动记录 → 单篇复盘 → 跨论文看板 → Notion 长期归档。

当前已发布的是**纯前端交互原型**。文件管理、手动元数据、文本片段笔记、活动统计和人工复盘是真实本机操作；AI 回答与 AI 总结是预置教学示例。没有应用后端，没有实际模型请求，没有自动读取真实 PDF 全文。

网页：https://paper-reading-lab.azurepin64.chatgpt.site

顶层沿用统一侧边栏、任务入口、工作区与账号菜单，每篇论文作为独立阅读任务，内部承载原文、讨论、笔记与复盘。三个主入口是「我的看板」「当前阅读」「论文库」。

## 2. 代码结构与运行方式

实际工作目录：`/workspace/sites/paper-reading`。这个路径属于开发环境；Claude Code 在其他电脑上审查时，应先把源文件放到自己的工作目录，不能假设上述目录存在。

| 文件 | 当前职责 |
| --- | --- |
| `dist/index.html` | 页面框架、侧栏、账号菜单、看板、阅读器、论文库、单篇复盘、设置、dialog 与浮动工具栏 |
| `dist/app.js` | 全部应用逻辑：状态、导入、持久化、DOM 渲染、讨论、笔记、复盘、图表、事件与阅读布局 |
| `dist/style.css` | 基础样式、蓝灰 / 深青配色、暖色偏好、响应式、三种文献视图和阅读器空间优化 |
| `dist/Paper-Reading-PRD.md` | 完整目标、分阶段实施方案及历次产品修订；包含尚未实现的能力，不能据此判断代码已完成 |
| `.openai/hosting.json` | Site 身份与静态目录 `dist` 的托管声明；没有 API 密钥 |

技术栈为原生 HTML、CSS、JavaScript、浏览器 API 与 SVG。没有 React / Vue，没有 PDF.js，没有模型 SDK，没有 `package.json`，没有编译或安装依赖步骤。JavaScript 使用普通 `<script>` 加载。

从项目根目录本地运行：

```bash
python3 -m http.server 8080 --directory dist
```

打开 `http://localhost:8080`。不要以 `file://` 运行来判断文件、存储或 Crypto 行为。

静态语法检查：

```bash
node --check dist/app.js
```

源代码曾通过托管工作流提交并发布；本次仅整理交接资料，没有重新部署。

## 3. 已实现的功能与边界

| 模块 | 已实现 | 重要边界 |
| --- | --- | --- |
| 我的看板 | 26 周活动热力图、30 天操作趋势、分类统计、各篇复盘列表、技术与英语总结汇总、待理解 / 待复习、筛选与汇总导出 | 活动是保存的操作次数，不是阅读时长；知识条目是总结条目，不是掌握的概念数。教学示例可筛除 |
| 论文库 | PDF 导入、50 MB 上限、文件头校验、SHA-256 完全相同文件去重、标题 / 作者 / 年份 / 会议期刊 / URL / DOI / 分类 / 自定义多标签 / 状态、搜索、卡片 / 列表 / 紧凑视图 | 元数据手工填写；DOI 手工填写时检查重复；没有 arXiv / DOI 获取、自动解析、跨版本合并或全文搜索 |
| 当前阅读 | 浏览器原生 PDF iframe、大阅读区、窗口高度适配、侧栏 / 助手收起、助手宽度拖动和键盘调整、专注模式、窄屏助手浮层 | 原生 PDF 选区无法传给外层页面；PDF 模式禁用相应选段按钮，但支持手写笔记 |
| 文本片段 | 用户粘贴原文与完整 PDF 分开切换；文本选区工具栏、当前段落、片段全文、高亮、评论 | 每篇只保存一个当前粘贴片段；没有真实章节解析、PDF 坐标锚定和 OCR |
| 阅读助手 | 演示翻译、解释、总结、提问；保存原文、回答、反馈和时间；按论文恢复最近 20 条助手回答 | `answer()` 不调用模型；真实论文请求记录为 `unavailable`，示例为 `demo`；全部事件仍保留在本机记录中 |
| 互动图解 | Domain shift 的手工 SVG 分布示意与滑块；解释下直接显示，多张图独立操作 | 不是 AI 动态生成，不支持任意概念；图不是实验结果 |
| 笔记与标注 | 高亮、评论、手动位置 / 页码、编辑、删除、回到当前片段 | 定位依赖段落索引与字符串，无法稳定定位真实 PDF 或更换后的片段 |
| 单篇复盘 | 论文 / 技术 / 英语三个维度，示例 AI 草稿与人工总结分开保存，可补充、重生成、追加草稿、导出 | 真实论文 AI 总结未生成；人工表单需要点击保存，不是自动保存，也没有版本历史 |
| 账号与偏好 | 本机显示名称、研究兴趣、阅读文字大小、浅色 / 暖色、帮助入口 | 没有独立账号认证；退出登录只是明确标为待接入的提示；没有订阅功能 |
| 备份 | 全部记录 JSON、单篇复盘 Markdown、看板汇总 Markdown | JSON 不包含 PDF；没有导入恢复、云备份或跨设备同步 |
| Notion | 提供已有 Paper Reading 知识库链接 | 没有网页端写入、同步、幂等键或回读核验 |

快捷键仅在文本阅读区域聚焦时使用：T 翻译、E 解释、S 总结、Q 提问、H 高亮、B 笔记、V 双语、/ 问题框、? 帮助、Esc 关闭 / 退出专注。输入框与输入法组合期间停用；不拦截 Ctrl / Cmd 组合键。原生 PDF iframe 内的键盘事件不属于外层文本区域。

## 4. 状态与持久化

应用状态是一个全局 `state` 对象，保存到 `localStorage['paper-reading-v1']`。PDF Blob 保存在 IndexedDB 数据库 `paper-reading-files`、对象仓库 `pdf`，以论文 UUID 为键。显示 PDF 时创建 Object URL。

主要结构（简化，字段不代表有严格 schema 校验）：

```js
state = {
  papers: [/* Paper */],
  notes: [/* Note */],
  events: [/* InteractionEvent */],
  reviews: { /* [paperId]: Review */ },
  current: '当前操作或复盘的论文 ID',
  readingCurrent: '最后打开阅读器的论文 ID',
  libraryView: 'grid | list | compact',
  profile: { name, research },
  preferences: { theme, font },
  readerLayout: { assistantWidth, assistantVisible, sidebarCollapsed }
}
```

- `Paper`：`id, title, fileName, size, hash, authors, year, venue, sourceURL, doi, category, tags, status, demo, created, lastOpenedAt, excerpt, readerView`。部分字段只在用户填写后存在；`tags` 兼容旧字符串与新数组。
- `Note`：`id, paperId, type, quote, paragraph, anchor, text, at`。`anchor` 当前是用户位置备注，不是 PDF 坐标。
- `InteractionEvent`：`id, paperId, action, quote, paragraph, scope, at, response, feedback, demo`，可带 `question, execution, feedbackAt`。当前没有独立 `sessionId`、父子追问、模型版本或 token 用量。
- `Review`：`ai: {status, generatedAt, eventIds, paper, technical, english}` 与 `human: {paper, technical, english}`，另有 `updatedAt, humanSavedAt`。按论文分离，不是按阅读会话和版本保存。

清除浏览器数据会丢失本机资料。`save()` 每次串行 JSON 化整个状态；数据库 Blob 与状态元数据没有跨存储事务。

## 5. 关键代码路径

| 功能 | 入口 / 函数 |
| --- | --- |
| 页面切换、当前论文 | `view()`、`current()`、`openPaper()`、`openPaperReview()` |
| PDF 导入与存储 | `fileInput.onchange`、`db()`、`dbPut()`、`dbGet()` |
| 原文与选区 | `renderArticle()`、`isPdfMode()`、`textContext()`、`mouseup` 监听 |
| 操作、讨论与反馈 | `act()`、`answer()`、`appendAnswer()`、`addEvent()`、全局 click 委托 |
| 标注和评论 | `markedText()`、`noteModal()`、`renderNotes()` |
| 复盘 | `reviewData()`、`reviewRecord()`、`generateReview()`、`renderReview()`、`reviewText()` |
| 全局看板 | `dashboardData()`、`renderDashboard()`、`dashboardText()`、`activityData()`、`dashboardVisuals()` |
| 时间与统计 | `dayKey()` 使用 `Asia/Shanghai`；热力图每日来自过滤后的事件 |
| 阅读空间 | `readerWidth()`、`updateReaderLayout()`、pointer capture 拖动、body 状态类与 `100dvh` 布局 |
| 内容输出 | `escapeHTML()`、`safeURL()`、字符串 HTML 模板与 `innerHTML` |

重要行为：结束阅读会记录 `complete` 事件，生成示例总结或真实 AI 未接入状态，进入本篇复盘；人工总结保存记录 `review` 事件。AI 重生成保留人工字段。看板将人工与示例 AI 知识条目分别展示，支持来源跳转。

## 6. 验证情况

**本次执行**：当前 `app.js` 的 `node --check` 通过；Git 工作区干净，核对了文件与关键实现。

**开发过程中执行过的检查**：HTML 元素平衡与唯一 ID、相对资源存在；用 Node VM 和轻量 DOM 替身验证了选区范围、跨论文复盘隔离、人工总结重生成保留、导出、教学数据过滤、北京时间日界线、热力图数量、三种库视图字段、URL 协议检查、多个图解的独立滑块、阅读助手宽度边界和 PDF / 文本切换。

这些检查是临时执行的脚本，**没有形成提交到仓库的可重复测试套件**，也不能代替真实 DOM、iframe 或浏览器交互测试。

**尚未完成**：真实浏览器 E2E、当前阅读器布局截图验证、PDF iframe 行为、原生缩放 / 页码恢复、跨浏览器与移动端验证、可访问性审查、大量记录和存储配额测试、真实模型与 Notion 端到端测试。

## 7. Claude Code 重点审查项

以下列出静态代码中的具体关注点，不等于已经完成浏览器重现或完整缺陷评级。请依据代码和实际复现独立判断。

1. **数据保存失败是否仍显示成功。** `save()` 捕获 localStorage 错误后只 toast，不返回失败状态；部分调用随后还提示「已保存」。请模拟配额耗尽 / 存储禁用，检查是否出现误导和记录丢失。
2. **PDF 与元数据一致性。** `dbPut()` 后才写 `state`；没有跨 IndexedDB / localStorage 事务。检查导入中断、重复导入并发、数据库升级 / blocked、缺失 Blob、Object URL 清理和失败后旧 iframe 的状态。
3. **状态切换与异步竞态。** `current` 和 `readingCurrent` 含义不同；`openPaper()` 中有异步 Blob 获取，部分渲染读取可变全局 `current()`。请连续切换 A/B 论文、复盘、笔记定位、布局和助手页签，检查串内容和错论文写入。
4. **标注正确性。** `markedText()` 用首次字符串替换，并且检测已有 `<mark>` 后不再添加其他高亮，当前同段落可能只显示一个高亮。检查同词多次出现、多条高亮、跨段选择、换片段后的定位和删除。
5. **阅读完成状态语义。** 结束「本次阅读」直接把论文设为 `Completed`；当前没有 session 与「只读了一部分」状态区分。请评估这是否违背真实精读流程。
6. **未保存人工总结。** 表单不是自动保存；切换页面、刷新、退出专注或其他操作是否会丢草稿？重生成时保留的是哪一版，导出的是草稿还是已保存内容？应给出明确建议。
7. **证据与作者归属。** 导出使用 `e.demo` 来标记部分记录为「演示回答」，但示例里的手写评论和保存复盘仍是用户动作。请检查 AI / 用户记录归属、`unavailable` 操作的活动统计，以及次数被误解为掌握程度的风险。
8. **损坏状态与 schema 演进。** 初始化只有限检查 `papers` 是否数组，随后用 `??=` 补字段；没有完整字段校验、迁移或损坏数据恢复。检查空库、无效 ID、坏日期、旧 schema 和大型 events。
9. **渲染与安全。** 动态文本主要经过 `escapeHTML()`，外链由 `safeURL()` 限制协议，但整个应用大量依赖 `innerHTML`。请检查插值遗漏、文件名 / 元数据 / 笔记 / 问题输入，确认未来接入模型时不能把任意 HTML / JS 直接插进主页面。
10. **布局与可维护性。** CSS 是基础样式加多轮后置覆盖，包含重复 selector、媒体查询和 `!important`；JavaScript 函数及模板大多压缩成很长的行，事件委托集中。重点看高度分配、窄屏浮层、焦点、键盘、drag cancel、iframe 吞事件、菜单层级与长标题溢出。
11. **统计是否符合 UI 文案。** 热力图使用北京时间且按 Sunday–Saturday 排列；26 周含当前周未来的禁用日期。曲线统计操作次数而非时长；知识数量统计总结条目。请确认图表标注、筛选、导出与实际计算一致。

## 8. 未实现能力与后续方向

- PDF.js 阅读器、稳定文字层与页面坐标锚定、跨页 / 双栏解析、目录、表格 / 公式 / 图像上下文、OCR、页码和缩放恢复。
- 服务端模型网关：OpenAI、Claude、Gemini、DeepSeek 适配器，真实流式回答、取消、失败与预算；密钥不得保存到前端。
- 实际学习过程驱动的自动复盘，独立 Session、父子追问、原文引用、概念 / 英语独立条目、复习与报告版本。
- 账号认证、实际退出登录、每用户数据隔离、云文件与数据库、多设备同步、备份恢复。
- Notion Paper / Concept / Academic English 的幂等归档、冲突处理与写入后回读。
- 可重复测试、代码模块化、CSS 收敛与真实浏览器 E2E。

这些是需求 / 下一阶段工作，不应被当成已有实现。

## 9. 给 Claude Code 的审查任务

请先读取以上说明，再审查 `dist/index.html`、`dist/app.js`、`dist/style.css`，并将 PRD 仅作为需求背景。

本轮先做 review，不修改、重构、部署或接入外部服务。请：

1. 用自己的话概括实际架构与运行边界，区分真实功能、演示与规划。
2. 按严重程度列出可证实的问题；每项给出文件 / 函数、证据、触发步骤、用户影响和最小修复方向。
3. 将「确定缺陷」「需要浏览器验证」「架构建议」「需求尚未实现」分别列明，不把所有待接入功能都称为 bug。
4. 优先核查数据可靠性、跨论文隔离、原文与标注、人工草稿、统计和阅读器可用性。
5. 如果运行浏览器检查，说明环境和覆盖；无法验证则明确写未验证，不声称测试通过。
6. 给出适合从原型走向可用 MVP 的三阶段建议，保持现有可用流程，不先做无关大重构。

不要仅凭界面上的 AI 或模型名字推断已经联网；不要把已解释等同于用户已学会；不要把 App 的私有托管访问当成已实现独立账号系统。
