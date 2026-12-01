# 科研条目与 Feeds 管理

Research 科研工作台支持从聊天回复同步新增、修改、删除条目。科研条目详情中的“编辑”可修改标题、笔记、类别、状态、来源、链接和进度。

开启“任务与进度”自动状态同步后，下一条发给 Agent 的消息会附带科研条目的 ID、标题、分类、状态、进度和笔记。长笔记只在提示中展示前 3000 字并标记 `notesTruncated`；本地原文完整保留。Agent 用原有 `relay-sync` 回复格式写入，不需要新的服务器接口。

## 新增科研想法

```relay-sync
{
  "addResearch": [{
    "id": "idea-heat-treatment",
    "title": "验证热处理工艺的影响",
    "category": "idea",
    "status": "running",
    "progress": 0,
    "notes": "假设、关键变量和对照实验设计"
  }]
}
```

`category` 可选 `idea`、`experiment`、`paper`；`status` 可选 `reading`、`running`、`writing`、`archived`。进度限制为 0–100，`venueOrSource`、`url` 为可选字段。

## 修改或补充

```relay-sync
{
  "updateResearch": [{
    "id": "idea-heat-treatment",
    "appendNotes": "补充：加入未热处理的对照组，记录保温时间。",
    "progress": 25
  }]
}
```

补充笔记优先用 `appendNotes`，它保留完整原文，并避免重复追加相同内容。明确重写时可用 `notes` 替换整份笔记。其余可修改字段为 `title`、`category`、`status`、`progress`、`venueOrSource`、`url`；未提供的字段保留原值。不知道 ID 时可用 `matchTitle` 精确匹配标题；提供 ID 后不会模糊修改另一个条目。

科研想法与 Goals 目标、Feeds 文献简报分别保存，不能用创建目标或简报代替写入 Research。

## 删除科研条目

```relay-sync
{"deleteResearchIds":["idea-heat-treatment"]}
```

删除目标可为精确 ID 或完整标题，不使用部分标题批量匹配。

## Feeds 删除与恢复

- 新闻、文章和论文简报卡片右上方及阅读详情中均有删除按钮。
- 删除会同步移除收藏/归档列表中的同一条目；点击“撤销删除”可恢复最近删除的一条，保留其收藏状态。
- 本地保存删除标记，旧聊天卡片或旧 `addBriefings` 重放不会重新添加已删文章；撤销删除或从旧聊天中主动收藏文章可以恢复。
- Agent 的 `deleteBriefingIds` 也会登记删除标记。

## 回复恢复与去重

会话快照、锁屏恢复和断线补齐保留结构化 `syncPayloads`。按服务器、会话和回合记录已应用的同步消息；没有回合信息的快照使用同步载荷指纹。实时接收和恢复使用同一份写入逻辑，已处理的旧回复不会覆盖后续手动编辑。写入内容先保存，再记录处理标记。

验证命令：`npm run test:sync`。覆盖科研新增/修改/删除、长笔记追加、历史快照解析、回复去重、文章删除与撤销，以及缺少可选字段的文章卡片。
