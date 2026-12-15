# P1 动态阅读卡片（Google A2UI 子集）：云端 Agent 接入与生成指南

> 对应客户端源码：[`src/services/a2uiProtocol.ts`](../src/services/a2uiProtocol.ts)、[`src/components/A2UIReadingCard.tsx`](../src/components/A2UIReadingCard.tsx)  
> 版本范围：**无气泡正文流 + 内嵌动态阅读卡片**（展示、标签页切换、状态表格、轻量矢量图表、本地可勾选清单、横向滑动卡片；刻意不包含滑块、动态计算器与复杂表单，保证手机端零卡顿）。

---

## 1. 排版与克制原则

- **默认输出纯文本**：AI 回复已采用无气泡平铺排版；日常问答、闲聊、短解释直接发 Markdown 正文即可。
- **直接穿插在正文流中内嵌渲染**：当回复包含多个结构化区块时，可以把 ` ```a2ui ` 代码块直接写在对应小标题和段落之间（`段落 → 卡片 → 段落 → 卡片`），手机端会自动按原始位置无缝嵌入，不再全部堆到消息最底部。
- **只在信息密度明显更适合卡片时使用**：
  1. **核心指标概览**（2×2 `Metric` 网格，设置 `"frameless": true` 直接平铺在画布上）；
  2. **多任务/状态表格**（`Table`，支持语义色状态文字与单元格迷你进度条）；
  3. **多视角/多方案对比**（`Tabs` 本地零延迟切换）；
  4. **趋势/占比小图**（`Chart` 纯 SVG 折线图或环形图，无外部图表库开销）；
  5. **可勾选行动清单**（`Checklist`，本地即时勾选并联动进度条）；
  6. **横向滑卡**（`Carousel`，设置 `"frameless": true`，避免手机端纵向过长）。

---

## 2. 可信组件目录（Trusted Catalog）

客户端只渲染以下 15 个可信组件，不执行任何 HTML 或脚本，未在白名单内的组件（如 `Slider`、`Button`、`Input`）会被安全忽略：

| 组件 | 用途 | 主要属性 |
|---|---|---|
| `Tabs` | 标签页切换（本地零延迟切换） | `tabItems: [{ title, child }]` |
| `Column` | 竖排布局 | `children: string[]` |
| `Row` | 自适应横排 / 2 列网格 | `children: string[]`, `columns?: 2` |
| `Card` | 内部分组容器 | `children: string[]` 或 `child: string` |
| `Text` | 分级阅读文本 | `text`, `usageHint?: "h1" \| "h2" \| "h3" \| "body" \| "caption" \| "meta"` |
| `Metric` | 等宽数字核心指标 | `label`, `value`, `delta?`, `caption?`, `progress?`, `tone?`, `icon?` |
| `Table` | 极简水平分割线表格 | `columns: [{ label, key?, align? }]`, `rows: [[string \| { text, tone?, progress? }]]` |
| `Checklist` | 本地可勾选任务清单 | `items: [{ id?, title, detail?, checked? }]`, `showProgress?` |
| `Carousel` | 移动端横向滑动卡片组 | `items: [{ icon?, title, description?, metric?, meta? }]` |
| `Chart` | 纯 SVG 轻量图表 | `kind?: "line" \| "donut"`, `headline?`, `caption?`, `unit?`, `data: [{ label, value, color? }]` |
| `KeyValue` | 整齐的键值对列表 | `items: [{ label, value }]` |
| `List` | 条理列表 / 只读清单 | `ordered?: boolean`, `items: [{ title, detail?, meta?, checked? }]` |
| `Progress` | 极简进度条 | `label`, `value`, `max?`, `valueText?` |
| `Image` | 图片 / 电脑截图预览（点开大图） | `url`, `alt?`, `caption?`（仅允许 `https://`、`http://`、相对路径或 `data:image/*`） |
| `Divider` | 细分割线 | 无 |

所有文本/数值属性均支持直接写字面量，或使用 Google A2UI 路径绑定（`{ "path": "/metrics/readiness" }` 或 `"@path:/metrics/readiness"`）。

---

## 3. 输出格式（正文穿插示例）

### 写法 A：紧凑单对象 + 正文内嵌（推荐，最省 Token）

````markdown
## 01. 核心运行概览

```a2ui
{
  "surfaceId": "kpi-grid",
  "frameless": true,
  "root": "grid",
  "components": [
    { "id": "grid", "type": "Row", "columns": 2, "children": ["m1", "m2"] },
    { "id": "m1", "type": "Metric", "label": "项目完成度", "value": "76%", "progress": 76, "caption": "较上周 +12%", "tone": "positive" },
    { "id": "m2", "type": "Metric", "icon": "server", "label": "服务器状态", "value": "运行正常", "caption": "内存占用 42%" }
  ]
}
```

接下来是今天的行动清单，你可以直接在聊天里点选核销：

```a2ui
{
  "surfaceId": "today-todo",
  "title": "今日行动清单",
  "root": "chk",
  "components": [
    {
      "id": "chk",
      "type": "Checklist",
      "items": [
        { "title": "确认明天组会汇报提纲", "checked": true },
        { "title": "检查实验室电脑 32K 序列跑分", "checked": false }
      ]
    }
  ]
}
```
````

### 写法 B：标准 Google A2UI JSONL 消息流

同样原生支持 Google A2UI v0.8（`surfaceUpdate` + `dataModelUpdate` + `beginRendering`）与 v0.9（`createSurface` + `updateComponents` + `updateDataModel`）逐行 JSONL 写在 ` ```a2ui ` 块内。

---

## 4. 手机端快捷预览与接入

1. **无需等云端改造就能看效果**：打开手机端 Relay 聊天页底部 `+` 面板 → 进入「卡片」子面板 → 点右上角 **「预览」**，立刻展示完整的无气泡平铺排版 + 6 种内嵌阅读卡片（2×2 仪表盘、状态表、矢量趋势图、标签页、可勾选清单、横向滑卡）。
2. **一键教给云端主 Agent**：在同一个卡片面板点 **「协议」**，或把本文档第 1–3 节放入云端主 Agent 的长期 Skill / 系统提示词即可。
