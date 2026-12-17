# 复刻提示词：Muse 画布（AI 创作画布 Space）

> 用法：把本文件整份发给你的 Muse（或任何能构建 Muse TypeScript 全栈 Space 的 AI 代理），要求它按规格从零构建并逐项核对。也可以配合本仓库源码一起给：先按源码原结构部署，再用本提示词的功能清单验收。
> 本提示词描述的是构建标识 `2026-12-17.5` 的完整规格。所有「必须」项都是实测踩坑后定下的硬约束，不要简化、不要自作主张改口径。
> 本仓库已开源，采用 MIT 许可证（见 LICENSE，文末保留借鉴来源署名）。

---

## 一、总任务

构建一个 Muse TypeScript 全栈 Space，名叫「Muse画布」：一个 AI 创作画布应用。

- 左侧工具栏、中间无限画布（图片/视频/文本/音频/配置/合成/分组节点与连线）、右侧 AI Agent 面板、顶部 Muse 额度余额显示。
- 图片、视频、文本、音频生成默认全部走部署者自己的 Muse 账号额度，零配置开箱可用，不需要任何第三方 API Key。
- 可选接入第三方云端 API（OpenAI 兼容 / fal.ai / Replicate / 自定义 HTTP），按图片/视频/文本/音频四类模态独立选渠道，用部署者自己的 Key。
- 明确排除一切本地依赖：不许要求用户电脑安装 ComfyUI / Ollama / Stable Diffusion / 本地 GPU / 本地模型 / 本地服务。全部云端生成。
- 首次打开是空画布：无预置项目、聊天、媒体、用量、余额快照（余额从 null 开始，由用户触发刷新）；不带入任何原作者数据。
- 界面语言：简体中文。深色主题。手机宽度可用（工具条换行、面板不溢出、底部控制条安全区偏移），桌面宽度为增强布局。
- 顶栏显示构建标识字符串（如 `2026-12-17.5`），客户端与服务端常量同步，方便确认打开的是哪一版。

技术形态（Muse Space 标准结构）：

```text
client/   React + TypeScript + Tailwind CSS v4
  index.html / build.mjs（委托 @hatch/space-sdk/build）/ tsconfig.json
  src/App.tsx（画布主界面） presets.tsx（预设库） provider-ui.tsx（模型/API 面板）
      api.ts（类型化 RPC 客户端，类型直引 server actions） main.tsx theme.css globals.d.ts
server/
  tsconfig.json
  src/actions.ts（全部服务端 actions） providers.ts（第三方 API 适配层）
      privileged.ts（宿主能力：ffmpeg/文件/搜图，经 definePrivilegedContracts 声明）
      schema.ts（Drizzle 表结构）
drizzle/  迁移 SQL + meta/_journal.json
space.json / package.json（bun）/ bunfig.toml / tsconfig.base.json / icon.webp
```

依赖：react、react-dom、@tanstack/react-query、drizzle-orm、zod、lucide-react、tailwindcss、tailwindcss-safe-area、typescript；`@hatch/space-sdk` 由 Muse 运行时提供。

运行时能力映射（不要用别的通道替代）：
- 生图：`ctx.tool.generate_media`
- 文本生成/视觉分析：`ctx.inference.complete`（Zod schema 约束输出）
- 生视频、读账号额度：`ctx.agent.spawnTask` 派后台 Agent，完成后经回调 action（completeVideoNode / saveBalance）回写
- 结构化数据：`ctx.db`（Drizzle）；媒体字节：`ctx.blobs`，DB 与画布 JSON 只存 blobKey
- 本机能力（ffmpeg 合成/抽帧/转码、blob 对象读取、网络搜图下载）：privileged handlers，action 经 `ctx.executePrivileged` 调用；不要在 action 代码里直接 import privileged 实现

## 二、数据模型

SQLite 八张表，迁移建表（按演进分多个迁移文件也可以，结构必须等价）：

1. `projects`：id、name、canvas_json、version、active、updated_at。节点/连线/预设实例/Skill/素材候选/版本历史/提示词收藏/长视频进度/额度开关都存 canvas_json。
2. `chat_messages`：id、role(user/assistant)、content、session_id、created_at。Agent 多会话。
3. `usage_log`：id、kind、label、cost、created_at。Muse 生成按 ✦ 计费（图 10 / 视频 60 / 文本 2），第三方 API cost=0 并标注「第三方 · 服务商 · 模型」，不伪造第三方余额。
4. `api_providers`：id、name、kind(openai/fal/replicate/custom)、base_url、api_key、text_model、image_model、video_model、audio_model、enabled、created_at、updated_at。**api_key 只存这张表**，任何 action 响应只回末 4 位掩码，不进画布 JSON / 导入导出 / 日志。
5. `api_jobs`：id、provider_id、provider_name、model、modality、node_id、project_id、external_id、status_url、response_url、status(pending/done/error)、batch_id、error、created_at、updated_at。第三方异步任务轮询推进；同一次完整生成共用 batch_id，整批最后一个终结才刷一次额度。
6. `model_routes`：modality(text/image/video/audio) 主键、provider_id（空=Muse 原生）、model（空=用服务商该分类默认模型）、updated_at。存服务端表，不进画布 JSON，导入/保存画布改不了它。
7. `balance_snapshot`：weekly_used_percent、weekly_reset_label、additional_left_label、additional_used_percent、has_subscription、updated_at。
8. `balance_refresh_state`：单行 id=1，pending_since、pending_again、last_reason、last_error、updated_at。额度自动刷新去重。

## 三、服务端 actions 清单（31 个，语义必须等价）

- 状态与项目：`getState`（恢复画布/聊天/用量/余额/路由，并做自愈推进，见额度防护）、`saveCanvas`、`createProject`（含 imported 冻结）、`switchProject`、`deleteProject`、`clearChat`
- 媒体：`uploadAsset`（校验类型，拒绝非法上传）、`getMediaChunk`（分块读取，含服务端准备的 `ref-frames/*.jpg` 参考图资产放行）
- 单节点生成：`generateImage`、`aiText`、`requestVideo`、`completeVideoNode`（后台 Agent 回调）、`generateAudio`、`batchGenerate`、`reverseImagePrompt`（反推提示词）、`mergeVideos`（合成）
- Agent：`agentChat`（理解指令、规划、直达/补齐/@引用/长视频链）、`insertMaterials`（找素材转存）
- 长视频：`resumeLongVideo`（含 dryRun 只校验不生成、confirm 两步确认）、`setAutoResume`、`reorderSegments`（分镜调序）
- 节点版本：`restoreNodeVersion`
- 额度：`refreshBalance`、`saveBalance`（后台 Agent 回写）
- 第三方 API：`saveApiProvider`、`deleteApiProvider`（删除时指向它的分类路由切回 Muse）、`testApiProvider`、`listProviderModels`、`setModelRoute`、`testModelRoute`、`pollApiJobs`

守卫（全检结论，必须实现）：
- 不存在/类型不对的节点调用 generateImage/aiText/requestVideo/reverseImagePrompt/generateAudio 明确拒绝不发起（视频不耗额度）。
- completeVideoNode 节点不存在直接返回：不落盘、不记用量、不接力。
- aiText 失败落节点标红、文本终结刷额度；batchGenerate 文本按真实成功数记用量、全失败如实报错；多角度单张失败落 error 不留假 generating。
- 所有生成路径给 generating 节点写 genStartedAt/genStage 时间戳（防僵死误判，见顺序门）。

## 四、画布与节点（客户端）

- 无限画布：平移、缩放、点阵背景、小地图（手机端也有入口）、适应视图（F 键）、框选多选、整理布局入口。
- 节点类型：image / video / text / audio / config（批量配置）/ merge（合成）/ group（分组）。节点可拖拽、连线、改名、复制、删除；连线表达参考/上下游。
- 多选工具条：批量复制/删除/分组、左/中/右/上/中/下对齐、水平/垂直等距分布（≥3 个），全部可撤销。
- 节点展开面板：提示词编辑、参考图管理、生成按钮、实际渠道与成本预估（预计 Muse ✦ 或第三方 API 次数，自动重试时最多 2 倍）、失败面板（错误原文 +「改用 Muse 原生重试」按钮，音频除外）、版本历史（最近 20 版：预览、与当前并排对比、回退；回退前先快照当前版可再回退；不重新生成不耗额度；版本只存 blobKey/提示词/来源/耗时引用，不复制媒体字节；saveCanvas 合并服务端/客户端版本防旧保存覆盖）。
- 生成进度：节点 genStage（排队/出图/出视频/出音频/出文本/合成/完成/失败）+ genStartedAt；节点遮罩/展开面板/长视频横幅显示阶段步骤、已用时、预计剩余；预计按同类历史版本 durationMs 最近 12 次均值估算并标注「估算/样本数」，无历史用默认均值（图 60s / 视频 240s / 合成 90s）；进度条生成中封顶 92%。
- 资产库：素材卡片可拖到画布任意落点，点击添加保留；Agent 素材候选同样可拖。
- 提示词库与收藏：内置提示词条目可星标收藏；收藏存 canvas.promptFavorites（≤100），节点提示词一键收藏、手动添加；收藏一键填入选中节点或 Agent 输入框（不自动发送）。
- 命令面板 Ctrl/⌘K；空画布可点 CTA（预设/新建文本/命令面板）；通知 aria-live。
- 导入/导出画布 JSON：导出文案诚实说明只含结构/提示词/资产引用、不含媒体字节与 Key；导出文件名消毒；导入缺 edges 归一；导入默认冻结（见额度防护）。
- 手机端：节点编辑面板窄屏/矮屏高度封顶+内部滚动、工具条换行、图片行换行、浮动面板不溢出右缘、底部控制条安全区偏移+可横滚、顶栏额度标签手机端收起。

### 媒体播放（硬约束，实测结论）
- 展开视频节点即经 action 分块通道（getMediaChunk）预加载并显示 MB 进度，点播放排队自动开播。**分块优先，不要直连优先**（生产 WebView 直连 `<video>` 不可靠）。
- 分块参数：1MB/块、单块 60 秒超时+自动重试 2 次、块内 2 路并发、逐块字节校验、无总时长上限。
- 分块整体失败才退直连一次；直连 20 秒无数据落本节点失败面板（重新加载/下载）。
- 暂停时不要用全屏播放按钮盖住原生控件（要能拖进度）。

## 五、预设工作流库（25 个）

- 按入门 / 图片 / 视频 / 长视频 / 角色一致性 / 剧情短片 / 电商广告 / 社媒 / 漫剧 MV 分类，搜索+分类筛选。
- 每个预设是真实节点+连线，提示词预填中文占位，媒体为空待生成；卡片标注难度、借鉴来源与许可证、节点/连线数、预计用量估算（生图 ✦10 / 生视频 ✦60 / 批量按数量，文本与第三方另计）。
- 两种一键加入：新建项目使用 / 加入当前画布（追加空白区、不覆盖、可撤销、fit view）。
- 覆盖打法至少包括：批量生图选图、图生视频多版本对比、产品图精修链、口播数字人分镜、剧情短片全流程、九宫格分镜图、姿态/构图参考生图、无缝循环短视频、提示词队列批量变体、封面 A/B 测试、角色一致性长视频等。布局高度估算要准，竖版节点不与下一行重叠。
- 预设灵感来自即梦/可灵/Runway/Luma/ComfyUI 等常见打法，标注「工作流灵感」，非官方模板；涉及 ComfyUI 像素级控制的云端语义参考实现要注明差别。

## 六、模型分类路由与第三方 API

### 分类路由
- 图片/视频/文本/音频四类独立选渠道（model_routes 表），默认全部 Muse 原生；某类选 API 后该类优先走 API、其他类不受影响，可随时切回。
- 节点 providerId 是本节点覆盖：空=跟随分类、"muse"=强制原生、数字=强制服务商。分类路由生成不把服务商钉到节点，切换分类即时生效。
- 统一入口 resolveRoute：节点生图/生视频/文本扩写/分镜润色/音频、批量生成、Agent 直达/补齐资产/@引用/规划链自动生成、长视频分段、反推提示词、参考图视觉分析、提示词扩写，全部经它决定渠道。
- 生成前明示实际渠道与额度口径；长视频横幅/确认文案按视频渠道算 Muse 预计（API 时 ✦0 并明示服务商）；开启自动续跑的预计消耗带图片渠道（图片走 API 不多算 ✦10）。
- **失败口径：API 失败如实报错停在节点/停链，绝不悄悄改走 Muse。** 节点失败面板提供「改用 Muse 原生重试」由用户点选（音频除外，原生不支持）。
- Agent 对话规划本身仍走 Muse（或文本分类渠道，按实现明示）；文本分类管文本任务，面板写清。
- 节点生成来源下拉标注「Muse 原生（默认）」。

### 服务商适配（providers.ts）
- OpenAI 兼容：`/chat/completions`、`/images/generations`、`/videos` 异步、`/audio/speech`。
- fal.ai：队列提交+轮询。Replicate：predictions+轮询。自定义 HTTP：约定 JSON，同步结果字段或 `{id, status_url}` 异步。
- 异步任务落 api_jobs，pollApiJobs 轮询推进，30 分钟超时判失败；结果媒体下载转存 blobs 回写节点。
- 测试连接真实拉模型列表/健康检查，回状态码与延迟。
- SSRF 校验：Base URL 与出站地址拒绝内网/本机/云元数据（含 IPv6 映射十六进制形式 `::ffff:7f00:1`，URL 解析器会规范化绕过，必须拦）；http 明文警告；Key 只发配置主机（fal 官方域互认），跨主机重定向与结果下载不带 Key。已知未做 DNS 解析后校验，文档如实说明。
- 失败自动降级重试：第三方图片/视频被拒/超时/5xx/审核类错误自动改写提示词（去 @引用/URL、截断、加安全后缀；角色四姿态图改更简短描述）同服务商同模型重试 1 次，含异步轮询失败/30 分钟超时；节点显示重试说明，仍失败标红并保留「改用 Muse 原生重试」。鉴权/模型不存在/配置类错误与结果落盘失败不重试（防重复计费）。Muse 原生失败不自动重试。
- 「请上传需要作为参考的角色图片」类 400（服务商把纯文生图误判为图生图）必须放行降级重试，不要被排除词（如文案里恰含「参考图」）误杀。

### 密钥检测可用模型 + 点选填入
- listProviderModels 用 Key 真实拉列表：OpenAI 兼容 `GET /models`（中转站漏 `/v1` 时 404 再试 `/v1/models` 并提醒改 Base URL）；fal 走官方模型列表接口；Replicate `GET /models` 跟分页最多 5 页；自定义 HTTP 试 `GET /models`，拉不到如实报错不编造。
- 已保存服务商传 id（Key 只存服务端、响应不回 Key）；未保存草稿可传 kind+baseUrl+apiKey 检测（不落库）。只拉列表不生成、不耗生成额度。
- 分类推断：按服务商元数据（type/category/capabilities/architecture 等）与模型名特征推断图片/视频/文本/音频，推断不出归「其他/未分类」可手动指定填入哪类。
- 同系列（去版本号同名）版本号最高标「最新」，每类给出推荐最新与一键「选最新」；版本号比较要防跨系列硬比与变体后缀（flare/pro/flash/mini/turbo/lite/max/ultra 等不算新系列）。列表以该 Key 实际返回为准，不硬编码模型名冒充最新。
- 点选只填输入框，不自动切换已保存渠道；分类保存后自动检测绿/红。手动填写入口保留。入口三处：服务商表单/卡片、模型分类行、节点渠道面板。
- 官方 Base URL 快捷：OpenAI `https://api.openai.com/v1`、DeepSeek `https://api.deepseek.com`、阿里百炼北京 `https://dashscope.aliyuncs.com/compatible-mode/v1`、Kimi/Moonshot `https://api.moonshot.cn/v1`、智谱 GLM `https://open.bigmodel.cn/api/paas/v4`、硅基流动 `https://api.siliconflow.cn/v1`；中转站填任意 OpenAI 兼容地址。
- 模型检测 testModelRoute：每分类「检测」+面板「全部检测」，真实探活（拉列表/健康检查并核对模型名在列表中，不生成不收费）；Muse 原生显示可用（音频原生不支持如实红）；绿/红/灰三态+原因+HTTP/延迟+检测时间；不落节点、不改路由、失败不自动切换。

## 七、长视频：顺序门 + 两种模式（核心硬约束）

### 严格串行顺序门
生成顺序必须是：**全部角色三视图成功 → 首帧图 → 逐段视频 → 合成**。不许并行抢跑。

- 首帧图生成时带对应三视图作参考传入；图片 API 不支持参考图时，提示词逐字锁定人物外观。
- 逐段视频：首帧/末帧作 role=first 强参考，三视图作人物参考。
- 任一阶段失败/异步未完成即停链；progress.phase/note 与横幅明示卡点、原因与重试/改用 Muse 原生选项；不静默改走 Muse。
- launchSegmentGeneration 内置硬拦截，绕不过顺序门。单图/单视频手动生成不受门影响。
- 额度确认的预计消耗含顺序门待补图片（按图片分类渠道口径）。
- 明确发起（Agent 消息/横幅确认续跑/开启自动续跑）可重试标红图片；打开画布自愈不自动重烧失败图片。

### 僵死判定与认领重发（实测故障，必须实现）
故障形态：图片节点被预标 generating 但任务从未真正发起，顺序门一直等它，整链永久卡死；对话还误报完成数。

- 规划链源头：长视频首帧只标 idle/queued 等顺序门，其余图片标 generating 必须带时间戳；被顺序暂停跳过的图片落回 idle/queued；生图循环防重复守卫（已有 blob/已被自愈认领真在生成则跳过）；回执诚实区分三视图完成数与首帧排队数。
- 僵死判定：无 genStartedAt 且无 pending api_jobs → 立即判僵死（任务从未发起）；最后进展（genStageAt）超 90 秒且无 pending job → 判僵死（任务丢失）。
- 认领重发：复核僵死态、刷新阶段/时间戳、递增尝试号、写对话说明，同渠道重新发起，不重建节点、不重做已成功三视图；顺序门串行锁防并发重复发起（进程内锁，跨进程靠认领复核+新鲜时间戳）。
- 同步生图 25 秒心跳刷新 genStageAt，慢但活着的同步生成不被误判。
- 打开画布自愈穿过僵死上游图（真在生成仍整链等待保串行）；blocked 的僵死上游也可自愈，但授权闸门仍复核；开启自动续跑不因 generating 节点放弃接力。
- 直达/补齐/规划视频/多角度/反推等所有路径补齐 generating 时间戳。

### 两种模式
- **A 分镜模式（默认）**：每段独立首帧、切镜衔接，适合多场景剧情。
- **B 连贯模式（一镜到底式）**：只预生成第 1 段首帧，后续段不预生成首帧；每段完成后抽真实末帧（结尾前约 0.08 秒）落持久资产 `tail-frames/` 并建可见节点、校验可读后作下一段首帧/强参考；提示词写明承接末尾动作/机位/光线、只写新增变化、人物锁定逐字复用；合成剪每段开头冻结头帧约 0.1 秒+硬切+整片一次转码（跳过流复制），逐接缝灰度帧差检查，seamReport 存进度、横幅与对话明示。
- 用户说「连贯/一镜到底/不要分镜」自动选 B，说「分镜/多场景」选 A，未说明默认 A 并在回执/分镜表注明；模式存 longVideoProject.mode，横幅明示。
- 连贯模式部分完成禁止调序（防打断末帧接力）。

### 参考图传递通道（实测故障，必须实现）
故障形态：参考图写到服务端临时目录，生成端 Agent 是另一个文件系统视角，看不到该文件。

- 参考图转码校验过的 JPEG 经 ctx.blobs 注册进 Space 持久资产（`ref-frames/<node>-<slot>-<uid>.jpg`），不走临时文件路径传递。
- 发起前退避重试读取+转码校验（2/4/8/15 秒），确认资产对象真实落盘（非空、格式、尺寸正常）并经分块通道可读，失败带底层细节与资产注册表状态；原图读取与临时写入错误分开报。
- 生成端指令：先定位资产文件并核对字节数，或经 getMediaChunk 分块取字节落本地校验；全部校验通过才生成；找不到禁止无参考硬生成，经 completeVideoNode 回报试过的路径。
- 参考图未就绪/发起暂时失败改为 deferred 保持 generating 并计数自动再试，连续 6 次才 blocked，用户说「继续」重置计数；客户端 blocked 后保持轮询；存量参考图类 blocked 在静默窗后自动重试；上游图片还在生成时自愈不抢跑。
- privileged 临时目录走可写目录候选链（spaceDir 可能只读）；合成在单次 privileged 调用内合并回传字节（不要跨调用留临时文件），成片超 15MB 时调用内压码率防截断。
- resumeLongVideo 续跑入口：保留分镜/图片/节点不重建，逐段接力、齐了自动合成；dryRun=true 只按真实发起链校验下一段参考图（直读+转码+退避重试+落盘校验+资产登记+分块可读），不发起生成、不改画布，响应含 refsChecked/refsReadable；顺序门暂停时 dryRun 明示卡在哪个阶段。

### 角色图提示词防误判（实测故障，必须实现）
故障形态：版式模板含 "character reference sheet / 三视图 / 设定图" 等词，图片中转站把纯文生图误判为图生图/编辑，回 400 要求上传参考图片，普通首帧图同通道却成功。

- 版式段用纯文生图画面描述：同一角色四种姿态并排在一张宽图里（左大近景+正面/侧面/背面全身），如 "FOUR POSES IN ONE PICTURE"。
- 对基础提示词同步 scrub 触发词：reference / turnaround / sheet / three-view / 三视图 / 四视图 / 设定图 / 参考图等，含存量节点旧模板整段剔除；直达链兜底、资产补齐链、客户端提示词库「角色三视图」条目同步改写。节点标题不变（不进请求体）。
- 降级重试改更简短四姿态描述（外观前 600 字+一句版式），不要保留旧模板原文、不要前置带「参考」二字的说明。

### 分镜时间轴
段落横向时间轴（海报/状态/时长/总时长/完整视频卡），拖拽或左右箭头调序（reorderSegments 服务端校验全排列、生成中拒绝、只改顺序不重生成，已有成片提示按新顺序重新合成 ✦0），点段定位预览，可折叠。

## 八、额度防护（硬约束）

背景：生成走部署者自己账号额度，无作者 Key/回连；真正风险是打开/刷新画布自愈自动续跑长视频烧额度、以及去重键失效导致重复发起重复记账。

- 自动续跑默认开（只续跑已授权批次，超授权停住报批；手动关闭保持关闭）（canvas.quotaGuard.autoResumeEnabled=false）。getState 自愈与任务链接力只推进已明确授权批次（longVideoProject.authorizedSegmentIds，Agent 消息/确认续跑/开启自动续跑时登记）或已开启自动续跑的项目；未授权停 awaiting_confirm，横幅明示本批段数与预计消耗两步确认。
- resumeLongVideo 非 dryRun 必须 confirm=true，未确认只报预计不生成；setAutoResume 开启必须 confirm=true，关闭同时撤销未发起段授权。
- 稳定去重键：视频 `video-<节点>-attempt-<尝试号>`（节点 genAttempt/genCompletedAttempt），同一尝试重复发起/重复回调忽略不重复记用量，失败后明确重试换号；requestVideo 生成中重复点击不重复发起；refreshBalance 去重键稳定（如 `balance-refresh`），不要拼时间戳。
- 导入画布（createProject imported=true）默认冻结：生成中节点落回待生成、授权名单/尝试号/第三方路由清空、自动续跑关闭；saveCanvas 的额度开关/授权/进度/尝试号一律以服务端为准，JSON 伪造无效。
- 合成/海报/看门狗不耗生成额度，不受闸门限制。
- 生成前成本预估：图片/视频/文本/音频/配置批量节点面板显示预计 Muse ✦（图 10/视频 60/文本 2）或第三方 API 次数（自动重试最多 2 倍）与实际渠道；长视频横幅显示本批与全部剩余预计、API 次数，合成 ✦0 明示。
- 长视频续推意图识别收紧：只提剧本/分镜/合成名词或问句不触发续跑烧额度。

## 九、额度自动刷新

- 顶栏 Muse 额度在每次「一次完整生成」终结后自动刷新一次：Agent 对话生图/生视频（直达/@引用/规划链/按名单补齐整批）、节点单独生图/生视频、批量生图整批、长视频整批合成完成；生成失败（含发起失败/停链/超时/合成失败）同样刷；纯第三方 API 生成同样刷（Agent 理解仍耗 Muse）。
- 同一批多段/多图只在整批终结刷：长视频分段不逐段刷；批量/Agent 多图的第三方异步任务以 api_jobs.batch_id 分组，整批最后一个终结才刷。
- 通道复用 refreshBalance（派后台 Agent 读账号额度、saveBalance 回写快照）；balance_refresh_state 单行去重：刷新在途时再次触发只置 pending_again，当前任务回写后补刷一次；手动「刷新余额」走同一通道。
- 刷新失败保留旧快照并在额度面板标注失败原因与快照更新时间，不阻塞生成结果；getState 返回 balanceRefresh.pending，客户端在途轮询、顶栏显示更新中，新快照回写后百分比/额外池/重置时间/更新时间一并更新。

## 十、Agent 面板行为

- 理解自然语言指令：直达生图/生视频、@引用画布节点作参考、规划整条工作流（剧本→分镜→三视图→首帧→逐段视频→合成）、按名单补齐缺失资产、找素材（网络搜图下载转存 blobs 并标注出处）、反推提示词、提示词扩写。
- 规划时写完整剧本与分镜表；长视频按用户给的时长拆段（每段约 30 秒，≤30 秒一段直出），剧情范围按用户要求收束，不擅自多生成。
- 回执诚实：区分已完成/排队中/被顺序门暂停的数量与原因，不误报完成；分段失败时进度 note 与对话带具体失败原因；合成后回报逐接缝帧差。
- 角色一致性：人物外观描述逐字复用到三视图、首帧、每段视频提示词；三视图成功后才推进（顺序门）。
- 台词建议（写入规划默认）：Muse 原生视频自带声音（台词/环境声/音乐）；中文长对白正脸特写效果弱，默认短台词、侧脸/背影/画外音优先；音频分类用于单独配音/配乐/音效，不承诺一键替换视频对话（口型对齐受限）。

## 十一、借鉴来源与许可证（写进「关于」面板与 README）

自有实现，未复制下列项目代码，只借鉴形态与工作流组织：

- basketikun/infinite-canvas（MIT）：AI 创作画布形态、素材/提示词库、Agent 组织。https://github.com/basketikun/infinite-canvas/blob/main/apps/docs/content/docs/overview/features.mdx
- ComfyUI（GPL-3.0）：仅借鉴节点/批量/队列/首尾帧/构图控制的工作流组织，未引入代码与本地流水线，云端语义参考实现并在预设内注明与像素级控制的差别。https://comfy.org/hub/workflows/
- xyflow / React Flow（MIT）：借鉴节点交互/小地图/框选，未引入代码库。https://github.com/xyflow/xyflow
- Excalidraw（MIT）：借鉴白板手感/快捷键/命令面板形态。https://github.com/excalidraw/excalidraw?ref=ossgallery
- 未采用：tldraw（生产授权受限）、AFFiNE（非标准许可证）不复制代码；本地依赖方案一律排除。模型/API 面板设「关于 · 参考项目与许可证」说明区。

## 十二、验收清单（构建后逐项自测并如实报告）

不消耗真实生成额度的验证（沙箱假数据/假 Key）：
1. 空画布首次打开：自动建「未命名项目」，余额为 null，无种子数据。
2. 导入伪造画布（autoResume=true+已授权+生成中）→ getState 显示冻结/awaiting_confirm/预计消耗且未发起；resumeLongVideo 与 setAutoResume 未确认均只报预计不生成/不开启；saveCanvas 伪造额度字段被服务端覆盖。
3. 分镜假项目三视图标红 → resumeLongVideo dryRun 明示顺序门暂停在三视图阶段，首帧与视频未发起。
4. 首帧还原僵死态（generating 无时间戳无任务）→ confirm=true 真认领重发（假 Key 401 诚实标红、视频段未抢跑）。
5. 连贯假项目第 1 段已有成片 → 确认续跑真实抽取末帧落 tail-frames 资产并连线到下一段；连贯两段已有成片合成成功，逐接缝帧差落进度与横幅。
6. 图片/文本/音频/视频/批量/反推假渠道失败均落节点标红、不改走 Muse；不存在节点守卫全部生效；completeVideoNode 节点不存在不落盘不记用量。
7. 分类切换/路由/失败报错/切回/用量区分；模型检测/测试连接/模型列表假 Key 如实报错；SSRF（含 IPv6 映射地址）被拒；Key 响应只回掩码。
8. 分块读取有效媒体成功、非法上传拒绝；调序非法名单拒绝/合法通过、连贯部分完成调序拒绝；版本回退无效版本拒绝。
9. 展开视频节点：分块预加载进度→播放器就绪/播放；暂停可拖进度。
10. 手机宽度：无横向滚动、面板不溢出、底部控制条不被系统栏遮挡；桌面宽度布局正常。

如实报告口径：
- 真实生成未跑就不要宣称跑通；第三方视频/音频未用真实 Key 全链验证要明说。
- 模型检测对 Muse 原生是零配置可用声明、非真实探活，要明说。
- 导出 JSON 跨空间媒体需重新生成/上传；顺序门串行锁为进程内；同步生成响应丢失重发可能产生一次重复服务商费用；SSRF 未做 DNS 解析后校验。以上限制写进 README。

## 十三、禁止事项

- 不许把任何 API Key、账号信息、原作者项目/聊天/媒体/用量数据写进源码或种子数据。
- 不许 API 失败时静默改走 Muse 扣额度；不许打开画布自动续跑未授权批次；不许去重键拼时间戳。
- 不许跳过顺序门抢跑首帧/视频；不许无参考图硬生成视频冒充带参考；不许把 generating 假状态留给顺序门等。
- 不许引入本地 GPU/本地模型/本地服务依赖；不许复制 tldraw/AFFiNE/ComfyUI 代码。
- 不许伪造第三方余额、模型列表、检测结果或生成进度百分比。

## 2026-12-17.5 更新：30 秒模型适配 + 共享视觉核心技能

- **视频单段约 30 秒一段直出**：总时长 ≤30 秒只建 1 个视频节点（60 秒=2×30、90 秒=3×30，单批上限 6 段约 180 秒）；提示词按 0–6/6–15/15–24/24–30 秒节拍写完整弧线，时长选项 5/10/15/20/30；首帧只对应开场节拍。>30 秒才走分镜/连贯分段与尾帧接力、剪冻结头帧+硬切+整片一次转码、逐接缝帧差检查。
- **图片新模型写法**：主体/构图/光线/风格/文字渲染/参考图分工分层描述；有文字逐字给出并留版式空间，无文字明确 no text, no watermark；参考图逐张注明管脸/服装/场景/构图哪一项。
- **共享视觉核心技能**（`shared-visual-core`，16 个内置 Skill 之一，默认启用、Skill 列表可停用，停用后服务端绝不注入；启用时按本轮图片/视频相关性只注入核心规则）：六段式骨架、镜头卡精选（主运镜 ≤2）、精简电影术语（技术词 ≤8）、图片写法、抽帧质检。防冲突优先级：用户本轮要求＞已有提示词优化 8 维度/角色一致性三视图逐字 RGB 锁定/长视频连贯/motion_design＞本核心补充，重叠不重复注入。
- 借鉴来源（规则自写改写、未整段复制）：Vincentwei1021/video-shotcraft（Apache-2.0，只借镜头配方，不引入 Remotion）；masonmosen/muse-video-prompt-skill（MIT，六段式）；smixs/visual-skills（CC BY 4.0，Serge Shima — github.com/smixs/visual-skills）；Rylaispirit/cinematic-video-prompt-skill（MIT，电影术语）；svenkatreddy/universal-video-skills（MIT，十件套方法）。未引入他家模型专属语法与需额外账号的技能。
- 手机面板全可折叠（默认收起不遮界面）；连线在小缩放下加亮加粗、隐藏后有恢复入口、适应视图最小缩放保底。
- 自动续跑默认开，但只续跑已授权/已批准批次，稳定去重键、导入冻结、超授权停住报批；手动关闭的项目保持关闭。
