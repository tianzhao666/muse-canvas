// 视频生成画布 — server actions.
// 生图: ctx.tool.generate_media; Agent/文本 AI: ctx.inference;
// 生视频: ctx.agent.spawnTask 后台 Agent 生成后经 completeVideoNode 回写。
// 找素材: Agent 检索资产库（其他项目媒体/预设）+ 项目节点 + 公开网络搜图
// （privileged searchWebImages 下载转存到 blobs），候选落 canvas.materialCandidates，
// 点选或对话指令插入为普通节点（网络图带 sourceUrl/sourceLabel 出处标注）。
import { defineAction, z, type ActionsModule, type Ctx } from "@hatch/space-sdk";
import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import * as schema from "./schema";
import { privilegedContracts } from "@space/privileged";
import {
checkOutboundUrl, downloadMedia, listProviderModels, modelFor, pollGeneration, shortenPrompt, submitGeneration, testConnection,
MODALITY_LABEL, PROVIDER_KIND_LABEL, ProviderError,
type Modality, type ProviderConfig, type ProviderKind, type ProviderResult,
} from "./providers";

export const COSTS = { image: 10, video: 60, agent: 2, aiText: 2 } as const;

// 构建标识：服务端经 getState 返回，客户端内置同一常量比对——不一致说明
// 页面还在用缓存的旧版 bundle，界面会明确提示关闭重开，而不是让用户对着
// 旧错误猜。改动生成链路时同步更新这里与 App.tsx 的 CLIENT_BUILD_STAMP。
export const BUILD_STAMP = "2026-12-17.5";

// 共享视觉核心 Skill（与客户端 SHARED_VISUAL_CORE_CONTENT 同步）：借鉴
// 热门视频/图片 Skill 的方法自写精简规则，只补已有提示词优化 8 维度、
// 角色一致性三视图逐字 RGB、长视频连贯、motion_design 没有的镜头卡、
// 电影术语与六段式骨架，重叠处以已有规则为准、不重复注入。适配 Muse
// 自家最新模型（视频单条约 30 秒一段直出、>30 秒才分段；图片新模型
// 同样按主体/构图/光线/风格/文字/参考图分工写）。默认启用为推荐套，
// 用户停用后服务端绝不注入（含直达生图/@引用扩写链）。
export const SHARED_VISUAL_CORE_ID = "builtin-shared-visual-core";
export const SHARED_VISUAL_CORE_CONTENT = "适配 Muse 自家最新模型，按本轮模态只取相关段，不整包复述。防冲突优先级：用户本轮要求＞已有提示词优化 8 维度 / 角色一致性三视图逐字 RGB 锁定 / 长视频连贯 / motion_design＞本核心补充；重叠处不重复注入。视频：单条约 30 秒一段直出，总时长>30 秒才分段。六段式骨架：①时长与画幅 ②主体锁定（外观/服装/左右特征逐字复用）③场景三层（前景/主体层/背景）④0–30 节拍 0–6/6–15/15–24/24–30 秒（更短等比缩放）⑤镜头语言 ⑥声音/对白与硬约束。镜头卡按功能选：开场推近、跟随、环绕、拉远收尾、卡点转场、特写情绪；每段主运镜≤2 种、一个主动作清晰，动作起止与方向连续。电影术语精简：景别/角度、dolly/arc/crane、rim light/golden hour/volumetric light、三分法/引导线/负空间、teal-orange 等；技术词≤8，光线与时段天气一致，风格/色彩/情绪同向，不堆同义词。图片（新模型同样适用）：按主体/构图/光线/风格/文字渲染/参考图分工写；有文字逐字给出并留版式空间，无文字明确 no text, no watermark；参考图逐张注明管脸/服装/场景/构图哪一项；三视图保留系统四联防误判模板，不改版式。质检：抽帧查脸/手/道具/文字/左右特征，段内连贯优先于炫技运镜，发现漂移只改一个变量重做。借鉴来源（规则自写、未整段复制）：video-shotcraft（Apache-2.0，只借镜头配方，不引入 Remotion）；muse-video-prompt-skill（MIT，六段式）；smixs/visual-skills（CC BY 4.0，Serge Shima — github.com/smixs/visual-skills）；cinematic-video-prompt-skill（MIT，电影术语）；universal-video-skills（MIT，十件套方法）。";
// 直达扩写链只带对应模态的精简段，防整包注入拖慢文本 API。
const SHARED_VISUAL_CORE_IMAGE_HINT = "共享视觉核心（图片段）：按主体/构图/光线/风格/文字渲染/参考图分工分层写；电影技术词≤8，光线与时段天气一致，风格/色彩/情绪同向；有文字逐字写清并留版式空间，无文字带 no text, no watermark；三视图只写角色外观、版式由系统模板注入。";
const SHARED_VISUAL_CORE_VIDEO_HINT = "共享视觉核心（视频段）：按六段式写——时长画幅/主体锁定/场景三层（前景/主体层/背景）/0–30 节拍（0–6/6–15/15–24/24–30 秒，更短等比）/镜头语言/声音对白与硬约束；镜头卡按功能选（开场推近/跟随/环绕/拉远收尾/卡点转场/特写情绪），每段主运镜≤2 种、一个主动作清晰；电影技术词≤8，光线与时段天气一致，风格/色彩/情绪同向。";

// 单段视频时长口径（2026-12-17 主人确认新模型能力）：Muse 原生单条
// 一次可生成约 30 秒。30 秒内默认一段直出（1 个视频节点、不拆段、
// 不合成）；总时长 >30 秒才分段，每段 ≤30 秒（60 秒=2×30、90 秒=3×30），
// 单批最多 6 段（约 180 秒），超批等用户确认下一批。新建视频节点默认
// 30 秒，节点上可改选更短时长；存量节点时长不回写、不动已有成片。
export const SINGLE_CLIP_MAX_SECONDS = 30;
export const DEFAULT_VIDEO_SECONDS = 30;
export const MAX_SEGMENTS_PER_BATCH = 6;
// 30 秒单段提示词的起承转合时间轴（按目标时长等比缩放）：单段内用
// 节拍推进叙事，而不是把 30 秒拆成 3 条再拼接。
export function clipBeatTimeline(seconds: number): string {
  const t = Math.max(3, Math.min(SINGLE_CLIP_MAX_SECONDS, Math.round(seconds)));
  const a = Math.max(1, Math.round(t * 0.2));
  const b = Math.max(a + 1, Math.round(t * 0.5));
  const c = Math.max(b + 1, Math.round(t * 0.8));
  return `0–${a} 秒起（开场钩子、主体与场景建立）、${a}–${b} 秒承（动作推进、信息展开）、${b}–${c} 秒转（变化/高潮/反转）、${c}–${t} 秒合（收尾落点、结尾画面稳定停留）`;
}

// 节点版本历史：每次生成完成（及生成前已有产物）各留一份快照，
// 只存资产引用与提示词，不复制媒体字节；回退即把引用切回旧版本。
const nodeVersionSchema = z.object({
  id: z.string().max(64),
  at: z.number(),
  kind: z.enum(["image", "video", "audio", "text", "merge"]),
  blobKey: z.string().max(300).optional(),
  url: z.string().max(600).optional(),
  posterBlobKey: z.string().max(300).optional(),
  posterUrl: z.string().max(600).optional(),
  contentType: z.string().max(120).optional(),
  prompt: z.string().max(4000).optional(),
  text: z.string().max(20000).optional(),
  genInfo: z.string().max(600).optional(),
  durationMs: z.number().int().min(0).max(3600000).optional(),
  source: z.string().max(120).optional(),
});
export type CanvasNodeVersion = z.infer<typeof nodeVersionSchema>;

const promptFavoriteSchema = z.object({
  id: z.string().max(64),
  title: z.string().max(80),
  prompt: z.string().max(4000),
  tag: z.string().max(40).optional(),
  createdAt: z.number(),
});
export type PromptFavorite = z.infer<typeof promptFavoriteSchema>;

const nodeSchema = z.object({
  id: z.string().max(64),
  type: z.enum(["text", "image", "video", "audio", "subject", "note", "timeline", "config", "panorama", "director", "group"]),
  x: z.number(),
  y: z.number(),
  w: z.number().min(140).max(900),
  title: z.string().max(120),
  text: z.string().max(20000).optional(),
  prompt: z.string().max(4000).optional(),
  blobKey: z.string().max(300).optional(),
  url: z.string().max(600).optional(),
  // 视频海报帧（缩略图）：服务端从成片抽帧生成的静态图 blob。节点常态
  // 渲染它，不再指望 <video preload="metadata"> 自己画出首帧（多视频/
  // WebView 下经常只剩黑底+播放三角，看着像「视频不见了」，实则文件完好）。
  posterBlobKey: z.string().max(300).optional(),
  posterUrl: z.string().max(600).optional(),
  contentType: z.string().max(120).optional(),
  status: z.enum(["idle", "generating", "error"]).optional(),
  error: z.string().max(500).optional(),
  errorAt: z.number().optional(),
  // 本次生成发起时刻（任务链看门狗用）：generating 超过阈值仍无回调
  // 回报时判定任务丢失，标失败并落对话说明，不让整链静默停滞。
  genStartedAt: z.number().optional(),
  // 额度防护·生成尝试号：每次明确发起新生成时递增，后台任务去重键与
  // 回调都带它——同一尝试的重复发起/重复回调被去重忽略，失败后明确
  // 重试才换新号，不再用时间戳拼去重键（那等于没有去重）。
  genAttempt: z.number().int().min(0).max(9999).optional(),
  genCompletedAttempt: z.number().int().min(0).max(9999).optional(),
  ratio: z.enum(["landscape", "portrait", "square"]).optional(),
  camera: z.string().max(60).optional(),
  duration: z.number().min(1).max(3600).optional(),
  color: z.string().max(30).optional(),
  overlay: z.string().max(200).optional(),
  clips: z.array(z.string().max(64)).max(60).optional(),
  count: z.number().int().min(1).max(8).optional(),
  genMode: z.enum(["image", "text", "video"]).optional(),
  cameraOn: z.boolean().optional(),
  cameraBody: z.string().max(60).optional(),
  lens: z.string().max(60).optional(),
  focal: z.string().max(20).optional(),
  aperture: z.string().max(20).optional(),
  sceneJson: z.string().max(20000).optional(),
  refFirst: z.string().max(64).optional(),
  refLast: z.string().max(64).optional(),
  resolution: z.string().max(20).optional(),
  genInfo: z.string().max(600).optional(),
  sourceUrl: z.string().max(1000).optional(),
  sourceLabel: z.string().max(200).optional(),
  // 生成路由（本节点覆盖）：缺省/空 = 跟随该分类的全局路由（默认 Muse
  // 原生，分类选了 API 就走 API）；"muse" = 本节点强制 Muse 原生；
  // 服务商 id（字符串）= 本节点强制走该第三方 API。只存 id 与模型名，
  // API Key 永不进画布 JSON。
  providerId: z.string().max(64).optional(),
  providerModel: z.string().max(200).optional(),
  // 生成进度阶段：排队/出图/出视频/出音频/出文本/合成/完成/失败。
  // genStartedAt 是本次生成起点（算已用时），genStageAt 是进当前阶段时刻。
  genStage: z.enum(["queued", "image", "video", "audio", "text", "merge", "done", "error"]).optional(),
  genStageAt: z.number().optional(),
  // 版本历史（最近 20 份，旧的自动淘汰；媒体字节仍在资产存储里）
  versions: z.array(nodeVersionSchema).max(20).optional(),
  // 失败自动降级重试：本次生成已自动重试次数（手动新生成时清零）、
  // 说明文案（界面明示仍走同一 API、没改走 Muse）
  autoRetryCount: z.number().int().min(0).max(9).optional(),
  autoRetryNote: z.string().max(500).optional(),
});
export type CanvasNode = z.infer<typeof nodeSchema>;

const edgeSchema = z.object({
  id: z.string().max(64),
  from: z.string().max(64),
  to: z.string().max(64),
});
export type CanvasEdge = z.infer<typeof edgeSchema>;

const presetSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(80),
  nodes: z.array(nodeSchema).max(40),
  edges: z.array(edgeSchema).max(80),
});
export type CanvasPreset = z.infer<typeof presetSchema>;

const skillSchema = z.object({
  id: z.string().max(64),
  name: z.string().max(60),
  content: z.string().max(20000),
});
export type CanvasSkill = z.infer<typeof skillSchema>;

const materialCandidateSchema = z.object({
  id: z.string().max(64),
  title: z.string().max(120),
  kind: z.enum(["image", "video", "audio", "text"]),
  source: z.enum(["library", "project", "web"]),
  sourceLabel: z.string().max(200),
  sourceUrl: z.string().max(1000).optional(),
  blobKey: z.string().max(300).optional(),
  url: z.string().max(600).optional(),
  contentType: z.string().max(120).optional(),
  text: z.string().max(20000).optional(),
  prompt: z.string().max(4000).optional(),
  insertedNodeId: z.string().max(64).optional(),
});
export type MaterialCandidate = z.infer<typeof materialCandidateSchema>;

// 长视频项目进度：随画布 JSON 一起持久化。记录脚本/分镜表/资产/各段节点 id
// 与批次信息，Agent 每轮先读它续推，而不是把每条消息当新任务重新规划。
const longVideoProjectSchema = z.object({
  title: z.string().max(120).default("长视频"),
  sessionId: z.string().max(64).default("default"),
  totalSeconds: z.number().int().min(0).max(3600).default(0),
  clipCount: z.number().int().min(0).max(60).default(0),
  scriptNodeId: z.string().max(64).optional(),
  storyboardNodeId: z.string().max(64).optional(),
  assetNodeIds: z.array(z.string().max(64)).max(40).default([]),
  segmentNodeIds: z.array(z.string().max(64)).max(60).default([]),
  // 当前批次（同一批授权内最多 6 条，服务端任务链逐段接力，不靠用户反复发「继续」）
  batchSegmentIds: z.array(z.string().max(64)).max(6).default([]),
  batchIndex: z.number().int().min(1).max(20).default(1),
  mergedNodeId: z.string().max(64).optional(),
  status: z.enum(["planning", "generating", "waiting_next_batch", "complete", "blocked", "awaiting_confirm"]).default("planning"),
  // 额度防护·已授权批次：只有用户明确发起（Agent 消息/确认续跑/开启
  // 自动续跑）时才登记本批分段 id；任务链接力与打开画布自愈只允许
  // 推进已授权段，未授权段一律停在 awaiting_confirm 等确认。
  authorizedSegmentIds: z.array(z.string().max(64)).max(6).default([]),
  authorizedAt: z.number().default(0),
  authorizationSource: z.string().max(40).optional(),
  // 参考图读取/任务发起的连续自动重试次数：图片刚生成完时服务端原图
  // 对象可能还没同步到可读位置，一次读不到不许把整条长视频标 blocked
  // 永久停住——先退避重试并保持 generating，连续多次仍失败才 blocked
  // 并说明细节。成功发起一段后清零。
  launchRetryCount: z.number().int().min(0).max(99).default(0),
  // 长视频两种模式：storyboard=分镜模式（每段独立首帧图、切镜衔接）；
  // continuous=连贯模式（一镜到底式，只预生成第 1 段首帧，后续段用上一段
  // 真实末帧作首帧/强参考接力，合成剪冻结头帧+硬切+一次转码）。
  mode: z.enum(["storyboard", "continuous"]).default("storyboard"),
  modeNote: z.string().max(300).optional(),
  // 严格串行顺序门阶段：三视图 → 首帧图 → 逐段视频 → 合成。任一阶段
  // 未全部成功，后续阶段不发起；phase/note 在横幅明示卡在哪一步。
  phase: z.enum(["turnaround", "first_frames", "segments", "merge", "done"]).default("segments"),
  firstFrameNodeIds: z.array(z.string().max(64)).max(60).default([]),
  // 连贯模式每段真实末帧（抽帧落持久资产并建可见节点，下一段发起前校验）
  tailFrames: z.array(z.object({
    segmentId: z.string().max(64),
    nodeId: z.string().max(64),
    blobKey: z.string().max(300),
  })).max(60).default([]),
  seamReport: z.string().max(1200).optional(),
  note: z.string().max(500).optional(),
  updatedAt: z.number().default(0),
});
export type LongVideoProject = z.infer<typeof longVideoProjectSchema>;

// 会话项目状态：随画布 JSON 持久化、按 sessionId 区分（新会话/新项目才重置，
// 切换项目时随项目走）。记录当前主题/主体类型/已选方案/完整剧本与分镜文本/
// 角色名单（含物种与设定、对应资产节点）/场景/当前阶段。背景：用户先定
// 「宠物大乱斗」，下一句只说「设计武林决斗、把人物资产做出来」，Agent 却
// 生成了人类角色——只拼节点清单不够，必须有一份所有链路都读的项目状态，
// 用户省略主语时默认继承主题与角色名单，除非明确说换题材/换角色。
const projectCharacterSchema = z.object({
  name: z.string().max(40),
  species: z.string().max(40).default(""),
  description: z.string().max(800).default(""),
  assetNodeId: z.string().max(64).optional(),
  assetTitle: z.string().max(120).optional(),
});
export type ProjectCharacter = z.infer<typeof projectCharacterSchema>;

const projectSceneSchema = z.object({
  name: z.string().max(60),
  description: z.string().max(800).default(""),
  assetNodeId: z.string().max(64).optional(),
  assetTitle: z.string().max(120).optional(),
});
export type ProjectScene = z.infer<typeof projectSceneSchema>;

const sessionProjectStateSchema = z.object({
  sessionId: z.string().max(64),
  theme: z.string().max(120).default(""),
  subjectKind: z.string().max(20).default(""),
  selectedTitle: z.string().max(120).default(""),
  scriptText: z.string().max(20000).default(""),
  storyboardText: z.string().max(20000).default(""),
  characters: z.array(projectCharacterSchema).max(20).default([]),
  scenes: z.array(projectSceneSchema).max(20).default([]),
  stage: z.enum(["选题", "剧本", "资产", "视频", "完成", ""]).default(""),
  updatedAt: z.number().default(0),
});
export type SessionProjectState = z.infer<typeof sessionProjectStateSchema>;

const canvasSchema = z.object({
  nodes: z.array(nodeSchema).max(300),
  edges: z.array(edgeSchema).max(600),
  presets: z.array(presetSchema).max(30).default([]),
  skills: z.array(skillSchema).max(30).default([]),
  background: z.enum(["dots", "grid", "blank"]).default("dots"),
  materialCandidates: z.array(materialCandidateSchema).max(24).default([]),
  materialQuery: z.string().max(200).default(""),
  longVideoProject: longVideoProjectSchema.optional(),
  // 额度防护开关（随项目走）：2026-12-17 主人改定自动续跑默认开启，
  // 打开/刷新画布自动接力「已确认/已代批批次」内待生成段，不用逐次点击；
  // 默认开启只是偏好、不是批次授权——未授权批次仍停住报批，绝不因默认
  // 开启新开批次。autoResumeExplicit 记录主人是否明确手动开关过：存量
  // 项目无明确关闭记录时迁移为开启，明确关闭过的尊重关闭。
  // frozen=导入画布冻结态，确认前任何自动生成都不发起。开关只经
  // setAutoResume 修改，saveCanvas 与导入都会被服务端覆盖/重置。
  quotaGuard: z.object({
    autoResumeEnabled: z.boolean().default(true),
    autoResumeExplicit: z.boolean().default(false),
    autoResumeUpdatedAt: z.number().default(0),
    frozen: z.boolean().default(false),
  }).default({ autoResumeEnabled: true, autoResumeExplicit: false, autoResumeUpdatedAt: 0, frozen: false }),
  sessionStates: z.array(sessionProjectStateSchema).max(20).default([]),
  // 提示词收藏（随项目走）：一键套用到选中节点或 Agent 输入框
  promptFavorites: z.array(promptFavoriteSchema).max(100).default([]),
});
export type CanvasData = z.infer<typeof canvasSchema>;

const emptyCanvas: CanvasData = {
  nodes: [], edges: [], presets: [], skills: [], background: "dots",
  materialCandidates: [], materialQuery: "", sessionStates: [], promptFavorites: [],
  quotaGuard: { autoResumeEnabled: true, autoResumeExplicit: false, autoResumeUpdatedAt: 0, frozen: false },
};

function uid(prefix: string): string {
  return `${prefix}_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
}

// ---- 整理画布：按连线关系从左到右分层布局（与客户端 App.tsx 的同名实现保持一致） ----
// 无上游的源节点在最左列，下游按最长路径深度逐列向右；连通分量上下分块；
// 列内 barycenter 多轮排序减少交叉并向邻居重心对齐；孤立节点单独成块排在下方；
// 分组与成员作为整体单元平移，内部相对位置不变。
function estimateNodeHeight(n: CanvasNode): number {
  if (n.type === "group") return 460;
  if (n.type === "image" || n.type === "video" || n.type === "subject" || n.type === "panorama") {
    const aspect = n.ratio === "portrait" ? 9 / 16 : n.ratio === "square" ? 1 : 16 / 9;
    return 24 + Math.round(n.w / aspect) + 12;
  }
  if (n.type === "text" || n.type === "note" || n.type === "timeline" || n.type === "director") return 180;
  return 110;
}

type LayoutUnit = {
  key: string;
  memberIds: string[];
  minX: number;
  minY: number;
  w: number;
  h: number;
  newX: number;
  newY: number;
};

function layoutCanvasByEdges(nodes: CanvasNode[], edges: CanvasEdge[]): Map<string, { x: number; y: number }> {
  const result = new Map<string, { x: number; y: number }>();
  if (!nodes.length) return result;
  const COL_GAP = 140;
  const ROW_GAP = 44;
  const BLOCK_GAP = 140;
  const ORIGIN_X = 60;
  const ORIGIN_Y = 60;

  const unitKeyOf = new Map<string, string>();
  for (const n of nodes) {
    if (n.type !== "group") continue;
    try {
      const members = JSON.parse(n.sceneJson ?? "[]") as string[];
      for (const mid of members) unitKeyOf.set(mid, n.id);
    } catch { /* 按独立节点处理 */ }
  }
  const units = new Map<string, LayoutUnit>();
  for (const n of nodes) {
    const key = unitKeyOf.get(n.id) ?? n.id;
    let u = units.get(key);
    if (!u) {
      u = { key, memberIds: [], minX: n.x, minY: n.y, w: 0, h: 0, newX: 0, newY: 0 };
      units.set(key, u);
    }
    u.memberIds.push(n.id);
  }
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  for (const u of units.values()) {
    let maxX = -Infinity;
    let maxY = -Infinity;
    for (const id of u.memberIds) {
      const n = nodeById.get(id);
      if (!n) continue;
      u.minX = Math.min(u.minX, n.x);
      u.minY = Math.min(u.minY, n.y);
      maxX = Math.max(maxX, n.x + n.w);
      maxY = Math.max(maxY, n.y + estimateNodeHeight(n));
    }
    u.w = Math.max(1, maxX - u.minX);
    u.h = Math.max(1, maxY - u.minY);
  }

  const unitEdges: { from: string; to: string }[] = [];
  const seenPair = new Set<string>();
  for (const e of edges) {
    const from = unitKeyOf.get(e.from) ?? e.from;
    const to = unitKeyOf.get(e.to) ?? e.to;
    if (from === to || !units.has(from) || !units.has(to)) continue;
    const pair = `${from}->${to}`;
    if (seenPair.has(pair)) continue;
    seenPair.add(pair);
    unitEdges.push({ from, to });
  }
  const preds = new Map<string, string[]>();
  const succs = new Map<string, string[]>();
  for (const u of units.values()) { preds.set(u.key, []); succs.set(u.key, []); }
  for (const e of unitEdges) {
    preds.get(e.to)?.push(e.from);
    succs.get(e.from)?.push(e.to);
  }
  const connected = new Set<string>();
  for (const e of unitEdges) { connected.add(e.from); connected.add(e.to); }

  const compOf = new Map<string, number>();
  const components: string[][] = [];
  for (const u of units.values()) {
    if (!connected.has(u.key) || compOf.has(u.key)) continue;
    const comp: string[] = [];
    const queue = [u.key];
    compOf.set(u.key, components.length);
    while (queue.length) {
      const cur = queue.pop();
      if (!cur) break;
      comp.push(cur);
      for (const nb of [...(preds.get(cur) ?? []), ...(succs.get(cur) ?? [])]) {
        if (!compOf.has(nb)) { compOf.set(nb, components.length); queue.push(nb); }
      }
    }
    components.push(comp);
  }
  components.sort((a, b) => {
    const minY = (keys: string[]) => Math.min(...keys.map((k) => units.get(k)?.minY ?? 0));
    return minY(a) - minY(b);
  });

  let cursorY = ORIGIN_Y;
  let contentMaxX = ORIGIN_X;

  for (const comp of components) {
    const depth = new Map<string, number>(comp.map((k) => [k, 0]));
    for (let i = 0; i < comp.length; i++) {
      let changed = false;
      for (const e of unitEdges) {
        if (!depth.has(e.from) || !depth.has(e.to)) continue;
        const want = (depth.get(e.from) ?? 0) + 1;
        if (want > (depth.get(e.to) ?? 0)) { depth.set(e.to, want); changed = true; }
      }
      if (!changed) break;
    }
    const maxDepth = Math.max(...comp.map((k) => depth.get(k) ?? 0));
    const columns: string[][] = Array.from({ length: maxDepth + 1 }, () => []);
    for (const k of comp) columns[depth.get(k) ?? 0]?.push(k);
    const centerY = (k: string) => (units.get(k)?.minY ?? 0) + (units.get(k)?.h ?? 0) / 2;
    for (const col of columns) col.sort((a, b) => centerY(a) - centerY(b));
    for (let iter = 0; iter < 8; iter++) {
      const forward = iter % 2 === 0;
      const order = columns.map((_, i) => i);
      if (!forward) order.reverse();
      for (const ci of order) {
        const col = columns[ci];
        if (!col || col.length < 2) continue;
        const neighborCol = forward ? columns[ci - 1] : columns[ci + 1];
        if (!neighborCol) continue;
        const indexInNeighbor = new Map(neighborCol.map((k, i) => [k, i]));
        const keyOf = (k: string, fallback: number) => {
          const neighbors = (forward ? preds.get(k) : succs.get(k)) ?? [];
          const idx = neighbors.map((nb) => indexInNeighbor.get(nb)).filter((v): v is number => v !== undefined);
          return idx.length ? idx.reduce((s, v) => s + v, 0) / idx.length : fallback;
        };
        const keyed = col.map((k, i) => ({ k, key: keyOf(k, i), i }));
        keyed.sort((a, b) => a.key - b.key || a.i - b.i);
        columns[ci] = keyed.map((x) => x.k);
      }
    }
    const colX: number[] = [];
    {
      let x = ORIGIN_X;
      for (const col of columns) {
        colX.push(x);
        x += Math.max(...col.map((k) => units.get(k)?.w ?? 0)) + COL_GAP;
      }
      contentMaxX = Math.max(contentMaxX, x - COL_GAP);
    }
    const yOf = new Map<string, number>();
    for (const col of columns) {
      let y = 0;
      for (const k of col) {
        yOf.set(k, y);
        y += (units.get(k)?.h ?? 0) + ROW_GAP;
      }
    }
    const resolveOverlap = (col: string[]) => {
      let minY = 0;
      for (const k of col) {
        const y = Math.max(yOf.get(k) ?? 0, minY);
        yOf.set(k, y);
        minY = y + (units.get(k)?.h ?? 0) + ROW_GAP;
      }
    };
    for (let pass = 0; pass < 4; pass++) {
      for (let ci = 0; ci < columns.length; ci++) {
        const col = columns[ci];
        if (!col) continue;
        for (const k of col) {
          const ps = (preds.get(k) ?? []).filter((p) => depth.get(p) === ci - 1);
          if (!ps.length) continue;
          const target = ps.reduce((s, p) => s + (yOf.get(p) ?? 0) + (units.get(p)?.h ?? 0) / 2, 0) / ps.length - (units.get(k)?.h ?? 0) / 2;
          yOf.set(k, target);
        }
        resolveOverlap(col);
      }
      for (let ci = columns.length - 1; ci >= 0; ci--) {
        const col = columns[ci];
        if (!col) continue;
        for (const k of col) {
          const ss = (succs.get(k) ?? []).filter((s) => depth.get(s) === ci + 1);
          if (!ss.length) continue;
          const target = ss.reduce((s, p) => s + (yOf.get(p) ?? 0) + (units.get(p)?.h ?? 0) / 2, 0) / ss.length - (units.get(k)?.h ?? 0) / 2;
          const cur = yOf.get(k) ?? 0;
          yOf.set(k, cur + (target - cur) / 2);
        }
        resolveOverlap(col);
      }
    }
    // 归一化：分量整体上移到块顶，消除对齐 pass 留下的顶部空当
    let minCompY = Infinity;
    for (const col of columns) for (const k of col) minCompY = Math.min(minCompY, yOf.get(k) ?? 0);
    if (Number.isFinite(minCompY) && minCompY !== 0) {
      for (const col of columns) for (const k of col) yOf.set(k, (yOf.get(k) ?? 0) - minCompY);
    }
    let compHeight = 0;
    for (const col of columns) {
      for (const k of col) compHeight = Math.max(compHeight, (yOf.get(k) ?? 0) + (units.get(k)?.h ?? 0));
    }
    for (let ci = 0; ci < columns.length; ci++) {
      for (const k of columns[ci] ?? []) {
        const u = units.get(k);
        if (!u) continue;
        u.newX = colX[ci] ?? ORIGIN_X;
        u.newY = cursorY + (yOf.get(k) ?? 0);
      }
    }
    cursorY += compHeight + BLOCK_GAP;
  }

  const isolated = [...units.values()].filter((u) => !connected.has(u.key));
  if (isolated.length) {
    isolated.sort((a, b) => a.minY - b.minY || a.minX - b.minX);
    const maxRowW = Math.max(contentMaxX - ORIGIN_X, 900);
    let x = ORIGIN_X;
    let y = cursorY;
    let rowH = 0;
    for (const u of isolated) {
      if (x > ORIGIN_X && x + u.w > ORIGIN_X + maxRowW) {
        x = ORIGIN_X;
        y += rowH + ROW_GAP;
        rowH = 0;
      }
      u.newX = x;
      u.newY = y;
      x += u.w + ROW_GAP;
      rowH = Math.max(rowH, u.h);
    }
  }

  for (const u of units.values()) {
    const dx = u.newX - u.minX;
    const dy = u.newY - u.minY;
    for (const id of u.memberIds) {
      const n = nodeById.get(id);
      if (n) result.set(id, { x: Math.round(n.x + dx), y: Math.round(n.y + dy) });
    }
  }
  return result;
}

async function loadProject(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
  const existing = rows.find((r) => r.active === 1) ?? rows[0];
  if (existing) return existing;
  const inserted = await db
    .insert(schema.projects)
    .values({ name: "未命名项目", canvasJson: JSON.stringify(emptyCanvas), version: 1, active: 1 })
    .returning();
  const row = inserted[0];
  if (!row) throw new Error("项目初始化失败");
  return row;
}

const LEGACY_TYPE_MAP: Record<string, CanvasNode["type"]> = {
  subject: "image",
  panorama: "image",
  note: "text",
  timeline: "text",
  director: "text",
};

function normalizeCanvas(canvas: CanvasData): CanvasData {
  const fix = (node: CanvasNode): CanvasNode => {
    const mapped = LEGACY_TYPE_MAP[node.type];
    return mapped ? { ...node, type: mapped } : node;
  };
  return {
    ...canvas,
    // 存量迁移：没有明确手动开关记录的项目，自动续跑默认开启；
    // 主人明确关闭过（explicit=true 且 enabled=false）则尊重关闭。
    quotaGuard: canvas.quotaGuard.autoResumeExplicit
      ? canvas.quotaGuard
      : { ...canvas.quotaGuard, autoResumeEnabled: true },
    nodes: canvas.nodes.map(fix),
    presets: canvas.presets.map((preset) => ({ ...preset, nodes: preset.nodes.map(fix) })),
  };
}

// 画布 JSON 容错解析：任一字段超限（标题/提示词过长、节点数超限等）绝不能
// 把整个项目解析成空画布——那会表现为「项目消失」，且下一次保存会把空画布
// 写回、真把数据冲掉。先按 schema 上限截断/钳制再校验；仍失败则逐节点
// 抢救能解析的节点与连线，宁可丢坏字段也不丢整个项目。
function salvageCanvas(raw: unknown): CanvasData {
  if (!raw || typeof raw !== "object") return emptyCanvas;
  const obj = { ...(raw as Record<string, unknown>) };
  const trunc = (v: unknown, max: number) => (typeof v === "string" ? v.slice(0, max) : v);
  const fixNode = (n: unknown): unknown => {
    if (!n || typeof n !== "object") return n;
    const node = { ...(n as Record<string, unknown>) };
    node.title = trunc(node.title, 120);
    node.text = trunc(node.text, 20000);
    node.prompt = trunc(node.prompt, 4000);
    node.error = trunc(node.error, 500);
    node.genInfo = trunc(node.genInfo, 600);
    node.url = trunc(node.url, 600);
    node.posterUrl = trunc(node.posterUrl, 600);
    node.sourceUrl = trunc(node.sourceUrl, 1000);
    node.sceneJson = trunc(node.sceneJson, 20000);
    if (typeof node.w === "number") node.w = Math.min(900, Math.max(140, node.w));
    if (Array.isArray(node.versions)) node.versions = node.versions.slice(-20);
    if (Array.isArray(node.clips)) node.clips = node.clips.slice(0, 60);
    return node;
  };
  if (Array.isArray(obj.nodes)) obj.nodes = obj.nodes.slice(0, 300).map(fixNode);
  if (Array.isArray(obj.edges)) obj.edges = obj.edges.slice(0, 600);
  if (Array.isArray(obj.presets)) obj.presets = obj.presets.slice(0, 30);
  if (Array.isArray(obj.skills)) obj.skills = obj.skills.slice(0, 30);
  if (Array.isArray(obj.materialCandidates)) obj.materialCandidates = obj.materialCandidates.slice(0, 24);
  if (Array.isArray(obj.sessionStates)) obj.sessionStates = obj.sessionStates.slice(0, 20);
  if (Array.isArray(obj.promptFavorites)) obj.promptFavorites = obj.promptFavorites.slice(0, 100);
  const parsed = canvasSchema.safeParse(obj);
  if (parsed.success) return normalizeCanvas(parsed.data);
  const nodes = (Array.isArray(obj.nodes) ? obj.nodes : [])
    .map((n) => nodeSchema.safeParse(n))
    .filter((r) => r.success)
    .map((r) => (r as { data: CanvasNode }).data);
  const nodeIds = new Set(nodes.map((n) => n.id));
  const edges = (Array.isArray(obj.edges) ? obj.edges : [])
    .map((e) => edgeSchema.safeParse(e))
    .filter((r) => r.success)
    .map((r) => (r as { data: CanvasEdge }).data)
    .filter((e) => nodeIds.has(e.from) && nodeIds.has(e.to));
  return normalizeCanvas({ ...emptyCanvas, nodes, edges });
}

function parseCanvas(json: string): CanvasData {
  try {
    const raw: unknown = JSON.parse(json);
    const parsed = canvasSchema.safeParse(raw);
    return parsed.success ? normalizeCanvas(parsed.data) : salvageCanvas(raw);
  } catch {
    return emptyCanvas;
  }
}

async function loadProjectById(ctx: Ctx, projectId: number) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
  return rows[0] ?? null;
}

// 后台回调（视频生成完成/第三方轮询）按节点找它真正所属的项目：生成期间
// 主人或公司切了项目时，结果必须写回原项目，不能因「当前项目里没这个
// 节点」被丢弃，也不能写进新项目。
async function findProjectContainingNode(ctx: Ctx, nodeId: string) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
  const active = rows.find((r) => r.active === 1);
  if (active && parseCanvas(active.canvasJson).nodes.some((n) => n.id === nodeId)) return active;
  for (const row of rows) {
    if (row.id === active?.id) continue;
    if (parseCanvas(row.canvasJson).nodes.some((n) => n.id === nodeId)) return row;
  }
  return null;
}

async function writeCanvas(
  ctx: Ctx, projectId: number, canvas: CanvasData, name?: string, expectedVersion?: number,
): Promise<number | null> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.projects).where(eq(schema.projects.id, projectId)).limit(1);
  const current = rows[0];
  if (!current) return null;
  if (expectedVersion !== undefined && current.version !== expectedVersion) return null;
  const nextVersion = current.version + 1;
  // 条件更新（CAS）：版本已被并发写入推进时本次不落盘，调用方重读重试，
  // 避免两个长任务/轮询/自动保存互相覆盖整张画布（节点/成片凭空消失）。
  const updated = await db
    .update(schema.projects)
    .set({
      canvasJson: JSON.stringify(canvas),
      version: nextVersion,
      updatedAt: new Date(),
      ...(name !== undefined ? { name } : {}),
    })
    .where(and(eq(schema.projects.id, projectId), eq(schema.projects.version, current.version)))
    .returning({ id: schema.projects.id });
  if (!updated.length) return null;
  ctx.invalidateQueries();
  return nextVersion;
}

async function mutateCanvas(ctx: Ctx, fn: (canvas: CanvasData) => void, projectId?: number) {
  for (let attempt = 0; attempt < 10; attempt++) {
    const project = projectId !== undefined
      ? await loadProjectById(ctx, projectId)
      : await loadProject(ctx);
    if (!project) throw new Error("项目不存在，画布更新已取消");
    const canvas = parseCanvas(project.canvasJson);
    fn(canvas);
    const version = await writeCanvas(ctx, project.id, canvas, undefined, project.version);
    if (version !== null) return version;
    // 并发冲突：重读最新画布后重放本次修改（fn 只改内存对象，可安全重放）
    await new Promise((r) => setTimeout(r, 30 * (attempt + 1)));
  }
  throw new Error("画布并发更新冲突，请重试");
}

// 账本口径（2026-12-17 主人定）：只自动记录 Muse 消耗。第三方 API
// 生成不再自动记账（用户可在用量面板手动加入，可加可不加）；历史
// api-* 自动记录保留不删、source=api-auto，与 Muse 分开且不进合计。
async function logUsage(ctx: Ctx, kind: string, label: string, cost: number) {
  if (kind.startsWith("api-")) return; // 防御：API 永不自动入账
  const db = ctx.db<typeof schema>();
  await db.insert(schema.usageLog).values({ kind, label, cost, source: "muse" });
}

/* ================= 生成进度 / 版本历史 / 失败降级重试 =================
   阶段与版本都随画布 JSON 持久化：节点生成中界面按 genStage +
   genStartedAt 显示阶段、已用时与预计剩余（按历史版本 durationMs
   均值估算）；每次生成完成留一份版本快照，生成前已有产物先入历史，
   重新生成不覆盖旧版，可预览对比与回退。第三方 API 图片/视频被拒或
   超时时自动改写提示词降级重试 1 次（仍走同一服务商/模型，绝不
   静默改走 Muse 扣额度）；仍失败标红，界面给「改用 Muse 原生
   重试」按钮由用户点选。Muse 原生生成失败不自动重试（避免静默
   多扣 ✦），保持手动重试。 */
type GenStage = NonNullable<CanvasNode["genStage"]>;
type VersionKind = CanvasNodeVersion["kind"];

function versionKindOf(node: CanvasNode): VersionKind {
  if (node.type === "video") return (node.clips?.length ?? 0) >= 2 ? "merge" : "video";
  if (node.type === "audio") return "audio";
  if (node.type === "text" || node.type === "note" || node.type === "timeline" || node.type === "director") return "text";
  return "image";
}

function snapshotNodeVersion(node: CanvasNode, source: string, durationMs?: number): void {
  const hasMedia = Boolean(node.blobKey || node.url);
  const hasText = Boolean((node.text ?? "").trim());
  if (!hasMedia && !hasText) return;
  const versions = node.versions ?? [];
  const last = versions[versions.length - 1];
  // 同一份产物不重复入历史（生成前快照与完成快照可能撞上同一 blob）
  if (last && hasMedia && last.blobKey && last.blobKey === node.blobKey) return;
  if (last && !hasMedia && hasText && last.text === node.text) return;
  versions.push({
    id: uid("v"),
    at: Date.now(),
    kind: versionKindOf(node),
    blobKey: node.blobKey,
    url: node.url,
    posterBlobKey: node.posterBlobKey,
    posterUrl: node.posterUrl,
    contentType: node.contentType,
    prompt: node.prompt?.slice(0, 4000),
    text: node.text?.slice(0, 20000),
    genInfo: node.genInfo?.slice(0, 600),
    durationMs: durationMs !== undefined ? Math.max(0, Math.round(durationMs)) : undefined,
    source: source.slice(0, 120),
  });
  node.versions = versions.slice(-20);
}

// 生成开始：先把现有产物入历史（不覆盖旧版），再置阶段/起点。
// resetRetry=false 用于自动降级重试本身（不清零计数、不重置起点）。
function markNodeGenerating(node: CanvasNode, stage: GenStage, opts?: { resetRetry?: boolean; keepStartedAt?: boolean }): void {
  snapshotNodeVersion(node, "生成前版本");
  node.status = "generating";
  node.error = undefined;
  node.errorAt = undefined;
  node.genStage = stage;
  node.genStageAt = Date.now();
  if (!opts?.keepStartedAt || !node.genStartedAt) node.genStartedAt = Date.now();
  if (opts?.resetRetry !== false) {
    node.autoRetryCount = 0;
    node.autoRetryNote = undefined;
  }
}

function markNodeDone(node: CanvasNode, source: string): void {
  const startedAt = node.genStartedAt;
  node.status = "idle";
  node.error = undefined;
  node.errorAt = undefined;
  node.genStage = "done";
  node.genStageAt = Date.now();
  node.genStartedAt = undefined;
  snapshotNodeVersion(node, source, startedAt ? Date.now() - startedAt : undefined);
}

function markNodeError(node: CanvasNode, message: string): void {
  node.status = "error";
  // 英文 AbortError 永不原样贴给用户：翻译成中文超时并带实际耗时
  if (/operation was aborted|AbortError/i.test(message)) {
    const elapsed = node.genStartedAt ? Math.max(1, Math.round((Date.now() - node.genStartedAt) / 1000)) : null;
    message = `生成超时被中止${elapsed ? `（已等待 ${elapsed} 秒）` : ""}。没有改走其他渠道；若走的是第三方 API，上游可能已计费，请以服务商账单为准，可缩短提示词后重试`;
  }
  node.error = message.slice(0, 500);
  node.errorAt = Date.now();
  node.genStage = "error";
  node.genStageAt = Date.now();
  node.genStartedAt = undefined;
}

// 生图进展心跳：同步生图（第三方提交最长 120 秒、自动降级重试再来一次，
// Muse 原生生图时长也不定）在请求内完成、没有 api_jobs 记录可查，
// 节点 generating 期间每 25 秒刷新 genStageAt 作为「任务还活着」的
// 进展信号。顺序门僵死判定（90 秒无心跳）靠它区分真在生成与任务丢失，
// 不会把慢但活着的同步生成误判僵死、重复发起重复扣费。
const GEN_HEARTBEAT_MS = 25_000;
function startGenHeartbeat(ctx: Ctx, nodeId: string): () => void {
  const timer = setInterval(() => {
    void mutateCanvas(ctx, (canvas) => {
      const node = canvas.nodes.find((n) => n.id === nodeId);
      if (node && node.status === "generating" && !node.blobKey) {
        node.genStageAt = Date.now();
      }
    }).catch(() => undefined);
  }, GEN_HEARTBEAT_MS);
  return () => clearInterval(timer);
}

// 哪些 API 失败值得自动降级重试：内容被拒（400/审核/策略）、超时、
// 限流与服务端错误。鉴权/模型不存在/服务商配置问题改提示词没用，不重试。
function isRetryableProviderError(message: string): boolean {
  // 服务商把纯文生图误判成图生图/编辑、回 400 要求上传图片时，必须允许
  // 改写提示词重试——旧版排除词含「参考图」，这类报错文案里恰好带
  // 「如果没有参考图…」，重试被误杀、三视图一次失败就标红（2026-12-16 实证）。
  if (/请上传|上传需要|upload[^.。]{0,40}(image|photo|picture)|reference image[^.。]{0,60}(not|did not|missing|no )|did not include/i.test(message)) return true;
  if (/API Key|未配置|已被删除|已停用|模型名|不存在|401|403|unauthorized|forbidden|invalid api key|model not found|无法从服务端读取|文件过大|超过本画布接收上限/i.test(message)) return false;
  return /400|408|409|425|429|5\d\d|超时|timeout|timed out|拒绝|审核|内容|政策|policy|content|safety|moderation|rejected|refus|invalid|网络|fetch failed|ECONN|ETIMEDOUT|任务失败/i.test(message);
}

// 会让部分图片中转站把纯文生图误判为图生图/编辑请求的触发词：三视图类
// 提示词里彻底去掉，改写成「同一角色四种姿态并排在一张图里」的画面描述。
// 只改提示词措辞，不改节点标题（标题不进请求体）。
function scrubImageEditTriggers(text: string): string {
  return text
    // 旧版四联模板整段剔除（存量节点提示词里可能还带着），新版式另行注入
    .replace(/TURNAROUND LAYOUT[\s\S]*?no extra characters\./gi, " ")
    .replace(/character reference sheet/gi, "character")
    .replace(/reference sheet/gi, "picture")
    .replace(/reference images?/gi, "picture")
    .replace(/\breference\b/gi, "")
    .replace(/turnaround( layout)?/gi, "")
    .replace(/three[- ]view|four[- ]view/gi, "four poses")
    .replace(/character sheet|model sheet|setting sheet/gi, "character picture")
    .replace(/角色设定图|设定图|定妆图/g, "人物图")
    .replace(/角色设定/g, "人物外观")
    .replace(/三视图|四视图/g, "四种姿态")
    .replace(/参考图片|参考图/g, "图片")
    .replace(/参考/g, "")
    .replace(/[ \t]{2,}/g, " ")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

const TURNAROUND_SHORT_LAYOUT = "One wide horizontal picture showing the same character four times side by side in a row: first a large front-facing face close-up, then the full body standing facing forward, then the full body standing in side profile, then the full body standing seen from behind. The same face, hair, outfit and accessories in all four, plain light background, soft even light, no text, no watermark.";

// 降级改写（确定性规则，不另调模型、不多花额度）：去掉 @标记与链接、
// 压缩过长提示词、补安全收尾。三视图类降级为更简短的四姿态描述：
// 角色外观只留前 600 字 + 一句四姿态版式，触发词全部去掉——旧版保留
// 旧模板原文、还前置带「参考」二字的说明，等于把误判原因原样再送一次。
function degradePromptForRetry(prompt: string, modality: Modality): string {
  if (modality === "text" || modality === "audio") return shortenPrompt(prompt, modality);
  const isTurnaround = modality === "image"
    && /(TURNAROUND LAYOUT|FOUR POSES IN ONE PICTURE|turnaround|character reference sheet|three[- ]view|三视图|四视图|设定图)/i.test(prompt);
  let text = prompt
    .replace(/@(图片|视频|音频|文本)\d+/g, "")
    .replace(/@《[^》]*》/g, "")
    .replace(/https?:\/\/\S+/g, "")
    .replace(/\s+/g, " ")
    .trim();
  if (isTurnaround) {
    const appearance = scrubImageEditTriggers(text)
      .replace(/FOUR POSES IN ONE PICTURE[\s\S]*$/i, "")
      .trim()
      .slice(0, 600);
    if (!appearance) return TURNAROUND_SHORT_LAYOUT;
    return `${appearance}${appearance.endsWith("。") || appearance.endsWith(".") ? " " : ". "}${TURNAROUND_SHORT_LAYOUT}`.slice(0, 4000);
  }
  if (text.length > 900) text = `${text.slice(0, 900)}…`;
  const suffix = modality === "image"
    ? "画面简洁自然，主体清晰完整，光线柔和，无文字、无水印、无品牌标识。"
    : "动作简单连贯，镜头稳定，画面自然，无文字、无水印、无品牌标识。";
  return `${text}${text.endsWith("。") || text.endsWith(".") ? "" : "。"}${suffix}`.slice(0, 4000);
}

/* ================= 额度自动刷新 =================
   顶栏 Muse 额度在每次「一次完整生成」结束后自动刷新一次：Agent 对话
   生成图片/视频完成、节点单独生成完成、批量整批完成、长视频整批合成
   完成；生成失败也刷（可能已扣 Agent 额度）；纯第三方 API 生成同样刷
   （Agent 理解仍耗 Muse 额度）。同一批多段/多图只在整批终结时触发，
   各调用点负责只在终结点调用本函数。刷新走现有 refreshBalance 通道
   （派后台 Agent 读账号额度、经 saveBalance 回写快照）；去重靠
   balance_refresh_state 单行状态 + spawnTask 稳定 dedupeKey：在途期间
   的再次触发只置 pending_again，当前任务回写后补刷一次，既不并发重复
   派发，也不漏掉在途期间刚完成的生成。刷新失败保留旧快照并记
   last_error，绝不阻塞或改写生成结果。 */
const BALANCE_REFRESH_STALE_MS = 5 * 60 * 1000;

async function loadBalanceRefreshState(ctx: Ctx) {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.balanceRefreshState)
    .where(eq(schema.balanceRefreshState.id, 1)).limit(1);
  return rows[0] ?? null;
}

async function writeBalanceRefreshState(
  ctx: Ctx,
  patch: { pendingSince: Date | null; pendingAgain: number; lastReason: string; lastError: string | null },
) {
  const db = ctx.db<typeof schema>();
  const values = { id: 1, ...patch, updatedAt: new Date() };
  const existing = await loadBalanceRefreshState(ctx);
  if (existing) {
    await db.update(schema.balanceRefreshState).set(values)
      .where(eq(schema.balanceRefreshState.id, 1));
  } else {
    await db.insert(schema.balanceRefreshState).values(values);
  }
}

// 派发一次额度读取任务。返回是否真的派发成功；失败只记 last_error。
async function spawnBalanceRefreshTask(ctx: Ctx, reason: string): Promise<{ ok: boolean; error?: string }> {
  const message = [
    `为视频生成画布刷新账号额度显示。只做这一件事。（触发原因：${reason.slice(0, 80)}）`,
    "先读 subscription-status skill（/opt/muse/skills/subscription-status/SKILL.md），按其说明运行 status 命令，得到：是否有订阅、周额度已用百分比、周额度重置时间、额外 token 已用百分比与剩余量。",
    "然后调用本 Space 的 saveBalance action 回写：weeklyUsedPercent 传周额度已用百分比数字；weeklyResetLabel 传重置时间的简短中文（如「12月12日 10:19 重置」）；additionalLeftLabel 传额外 token 剩余量原文（如「30B」），没有则传 null；additionalUsedPercent 传额外 token 已用百分比，没有则 null；hasSubscription 传是否有订阅。",
    "不要编造数字；命令读不到的字段传 null。",
  ].join("\n");
  try {
    const result = await ctx.agent.spawnTask(message, {
      expectsAction: "saveBalance",
      // 稳定去重键：连点手动刷新/自动触发并发时只保留一个读取任务。
      dedupeKey: "balance-refresh",
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "额度刷新任务派发失败" };
  }
}

// 一次完整生成终结后调用：有刷新在途就排队补刷，否则立即派发。
// 全程吞错——刷新是附带动作，失败不能影响生成结果的返回与展示。
async function scheduleBalanceRefresh(ctx: Ctx, reason: string): Promise<{ ok: boolean; queued?: boolean; error?: string }> {
  try {
    const state = await loadBalanceRefreshState(ctx);
    const pendingSince = state?.pendingSince?.getTime() ?? 0;
    if (pendingSince && Date.now() - pendingSince < BALANCE_REFRESH_STALE_MS) {
      await writeBalanceRefreshState(ctx, {
        pendingSince: state?.pendingSince ?? new Date(),
        pendingAgain: 1,
        lastReason: reason.slice(0, 120),
        lastError: state?.lastError ?? null,
      });
      ctx.invalidateQueries();
      return { ok: true, queued: true };
    }
    await writeBalanceRefreshState(ctx, {
      pendingSince: new Date(),
      pendingAgain: 0,
      lastReason: reason.slice(0, 120),
      lastError: null,
    });
    ctx.invalidateQueries();
    const spawned = await spawnBalanceRefreshTask(ctx, reason);
    if (!spawned.ok) {
      await writeBalanceRefreshState(ctx, {
        pendingSince: null,
        pendingAgain: 0,
        lastReason: reason.slice(0, 120),
        lastError: (spawned.error ?? "额度刷新任务派发失败").slice(0, 300),
      });
      ctx.invalidateQueries();
      return { ok: false, error: spawned.error ?? "额度刷新任务派发失败" };
    }
    return { ok: true };
  } catch (e) {
    /* 刷新状态读写失败不影响生成主流程，旧快照保留 */
    return { ok: false, error: e instanceof Error ? e.message : "额度刷新失败" };
  }
}

/* ================= 模型分类路由 =================
   图片/视频/文本/音频四类独立选渠道，存 model_routes 表（服务端为准，
   不进画布 JSON）：provider_id 空 = Muse 原生（默认零配置）；非空 =
   该分类优先走该第三方服务商+模型，分类之间互不影响，可随时切回。
   节点 providerId 是本节点覆盖：空=跟随分类、"muse"=强制原生、数字=
   强制该服务商。所有生成入口（节点/批量/Agent 自动/长视频/文本扩写
   分镜/音频/反推）统一经 resolveRoute 决定渠道；API 失败如实报错停在
   节点，绝不悄悄改走 Muse 消耗额度（界面提供「改用 Muse 原生重试」
   由用户点选）。Agent 对话规划本身仍走 Muse（它要调画布工具），文本
   分类管扩写/分镜/润色/反推/批量文本/提示词扩写与参考图视觉分析。 */
export type ModelRoutePublic = {
  modality: Modality;
  providerId: number | null;
  model: string;
  isApi: boolean;
  label: string;
  problem: string;
};
type RouteResolution =
  | { kind: "muse"; label: string; source: "category" | "node" }
  | { kind: "api"; provider: ProviderConfig; model: string; label: string; source: "category" | "node" };

const ALL_MODALITIES: Modality[] = ["image", "video", "text", "audio"];

async function loadModelRoutes(ctx: Ctx): Promise<ModelRoutePublic[]> {
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.modelRoutes);
  const providers = await db.select().from(schema.apiProviders);
  return ALL_MODALITIES.map((modality) => {
    const row = rows.find((r) => r.modality === modality);
    if (!row || row.providerId === null) {
      return {
        modality, providerId: null, model: "", isApi: false,
        label: modality === "audio" ? "Muse 原生（暂不支持音频生成）" : "Muse 原生（默认）",
        problem: "",
      };
    }
    const provider = providers.find((pr) => pr.id === row.providerId);
    if (!provider) {
      return {
        modality, providerId: row.providerId, model: row.model, isApi: true,
        label: "所选服务商已被删除", problem: "所选服务商已被删除，请重新选择或切回 Muse 原生",
      };
    }
    const cfg = toProviderConfig(provider);
    const model = modelFor(cfg, modality, row.model);
    const problem = !cfg.enabled
      ? `服务商「${cfg.name}」已停用`
      : !cfg.apiKey
        ? `服务商「${cfg.name}」还没配置 API Key`
        : !model
          ? `还没设置${MODALITY_LABEL[modality]}模型名`
          : "";
    return {
      modality, providerId: row.providerId, model: row.model, isApi: true,
      label: `${cfg.name} · ${model || "（未设模型）"}`, problem,
    };
  });
}

async function resolveRoute(
  ctx: Ctx,
  modality: Modality,
  override?: { providerId?: string; providerModel?: string },
): Promise<RouteResolution> {
  if (override?.providerId === "muse") {
    return { kind: "muse", label: "Muse 原生（本节点）", source: "node" };
  }
  if (override?.providerId) {
    const provider = await loadProviderConfig(ctx, override.providerId);
    const model = modelFor(provider, modality, override.providerModel);
    return {
      kind: "api", provider, model, source: "node",
      label: `${provider.name} · ${model || "（未设模型）"}`,
    };
  }
  const db = ctx.db<typeof schema>();
  const rows = await db.select().from(schema.modelRoutes)
    .where(eq(schema.modelRoutes.modality, modality)).limit(1);
  const row = rows[0];
  if (!row || row.providerId === null) {
    return { kind: "muse", label: "Muse 原生（默认）", source: "category" };
  }
  const provider = await loadProviderConfig(ctx, String(row.providerId));
  const model = modelFor(provider, modality, row.model);
  return {
    kind: "api", provider, model, source: "category",
    label: `${provider.name} · ${model || "（未设模型）"}`,
  };
}

// 节点级解析：入参 providerId 明确给出时以入参为准（界面传节点当前值，
// 「改用 Muse 原生重试」传 "muse"）；未给时读节点覆盖；节点也没覆盖
// 就跟随分类路由。
async function resolveRouteForNode(
  ctx: Ctx,
  modality: Modality,
  nodeId: string | undefined,
  argOverride?: { providerId?: string; providerModel?: string },
): Promise<RouteResolution> {
  if (argOverride?.providerId !== undefined) return resolveRoute(ctx, modality, argOverride);
  if (nodeId) {
    const project = await loadProject(ctx);
    const node = parseCanvas(project.canvasJson).nodes.find((n) => n.id === nodeId);
    if (node?.providerId !== undefined) {
      return resolveRoute(ctx, modality, { providerId: node.providerId, providerModel: node.providerModel });
    }
  }
  return resolveRoute(ctx, modality);
}

// 视频分类当前渠道的 Muse 额度口径：走 API 时 Muse 预计消耗为 0，
// 额度防护横幅/确认文案据此明示，不把第三方生成说成 Muse 扣费。
async function videoRouteInfo(ctx: Ctx, nodeId?: string): Promise<{ costPerSegment: number; label: string; isApi: boolean }> {
  try {
    const route = await resolveRouteForNode(ctx, "video", nodeId);
    return route.kind === "api"
      ? { costPerSegment: 0, label: route.label, isApi: true }
      : { costPerSegment: COSTS.video, label: route.label, isApi: false };
  } catch (e) {
    return { costPerSegment: 0, label: e instanceof Error ? e.message : "视频渠道不可用", isApi: true };
  }
}

// 图片分类渠道的 Muse 额度口径（顺序门三视图/首帧图预计消耗用）。
async function imageRouteInfo(ctx: Ctx): Promise<{ costPerImage: number; label: string; isApi: boolean }> {
  try {
    const route = await resolveRoute(ctx, "image");
    return route.kind === "api"
      ? { costPerImage: 0, label: route.label, isApi: true }
      : { costPerImage: COSTS.image, label: route.label, isApi: false };
  } catch (e) {
    return { costPerImage: 0, label: e instanceof Error ? e.message : "图片渠道不可用", isApi: true };
  }
}

function parseJsonLoose(text: string): Record<string, unknown> | null {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const v = JSON.parse(text.slice(start, end + 1)) as unknown;
    return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : null;
  } catch {
    return null;
  }
}

// 文本分类走 API 时的纯文本完成（扩写/视觉分析/反推共用）：流式收字
// （OpenAI 兼容）或轮询等结果。失败抛错由调用方如实呈现，不回退
// Muse；API 生成不自动记账（账本只记 Muse，API 由用户手动加入）。
// 同题防并行：同服务商+模型+提示词+参考图的并发调用共用同一次上游
// 请求，不重复调用重复计费。超时自动缩短提示词重试 1 次（仍走同一
// 服务商/模型），最终报错明示上游可能已计费。
const inFlightTextCalls = new Map<string, Promise<string>>();
function textCallKey(route: Extract<RouteResolution, { kind: "api" }>, prompt: string, refs?: string[]): string {
  let hash = 0;
  const material = `${route.provider.id}|${route.model}|${prompt}|${(refs ?? []).map((r) => r.length).join(",")}`;
  for (let i = 0; i < material.length; i++) hash = (hash * 31 + material.charCodeAt(i)) | 0;
  return `${route.provider.id}:${route.model}:${material.length}:${hash}`;
}

async function providerTextCompleteOnce(
  route: Extract<RouteResolution, { kind: "api" }>,
  prompt: string,
  refImageDataUris?: string[],
): Promise<string> {
  const outcome = await submitGeneration(route.provider, "text", route.model, {
    prompt, refImageDataUris,
  });
  let text = outcome.state === "done" ? (outcome.result.text ?? "") : "";
  if (outcome.state === "pending") {
    const deadline = Date.now() + 240_000;
    while (Date.now() < deadline && !text) {
      await new Promise((r) => setTimeout(r, 4000));
      const polled = await pollGeneration(route.provider, "text", outcome);
      if (polled.state === "done") text = polled.result.text ?? "";
    }
    if (!text) throw new ProviderError(`第三方文本任务（${route.label}）240 秒内未返回，请求已停止等待。没有改走 Muse；上游可能已计费，请以服务商账单为准`, undefined, { timeout: true });
  }
  if (!text.trim()) throw new Error(`第三方文本模型（${route.label}）返回了空文本`);
  return text.trim();
}

async function providerTextComplete(
  ctx: Ctx,
  route: Extract<RouteResolution, { kind: "api" }>,
  prompt: string,
  opts: { refImageDataUris?: string[]; usageLabel: string },
): Promise<string> {
  void ctx;
  void opts.usageLabel;
  const key = textCallKey(route, prompt, opts.refImageDataUris);
  const existing = inFlightTextCalls.get(key);
  if (existing) return existing;
  const run = (async (): Promise<string> => {
    try {
      return await providerTextCompleteOnce(route, prompt, opts.refImageDataUris);
    } catch (e) {
      const isTimeout = e instanceof ProviderError && e.timeout;
      if (!isTimeout) throw e;
      // 超时缩短重试 1 次：提示词压到四成并要求精简输出，同一服务商/模型
      try {
        return await providerTextCompleteOnce(route, shortenPrompt(prompt, "text"), opts.refImageDataUris);
      } catch (e2) {
        const msg = e2 instanceof Error ? e2.message : "第三方文本生成失败";
        throw new Error(`首次调用超时，已自动缩短提示词重试 1 次（仍走 ${route.label}，没有改走 Muse）后仍失败：${msg}。两次请求上游都可能已计费，请以服务商账单为准`);
      }
    }
  })();
  inFlightTextCalls.set(key, run);
  try {
    return await run;
  } finally {
    if (inFlightTextCalls.get(key) === run) inFlightTextCalls.delete(key);
  }
}

/* ================= 额度防护 =================
   背景：画布来自他人源码包，生成走部署者自己的 Muse 额度。旧行为
   打开/刷新画布就会自愈续跑未完成长视频（同批最多 6 段自动接力），
   且视频任务去重键拼了时间戳、去重失效（用量流水已有同秒重复记录）。
   防护口径：①自动发起只允许两种情况——用户已开启自动续跑，或该段
   已在用户明确授权的本批名单里；其余停在 awaiting_confirm，界面明示
   预计消耗（Muse 原生生视频 ✦60/段）等用户确认。②去重键改稳定键
   video-<节点>-attempt-<尝试号>，同一尝试重复发起/回调只认一次。
   ③导入他人画布默认冻结：生成中节点落回待生成、授权名单清空、自动
   续跑关闭，确认前不发起任何生成。合成/抽海报/看门狗判失败不耗生成
   额度，不受闸门限制。 */
export type QuotaGuardSummary = {
  autoResumeEnabled: boolean;
  autoResumeExplicit: boolean;
  frozen: boolean;
  needsConfirm: boolean;
  pendingSegments: number;
  batchPendingSegments: number;
  authorizedSegments: number;
  estimatedCostPerSegment: number;
  estimatedBatchCost: number;
  estimatedTotalCost: number;
  nextSegmentTitle: string;
  // 视频分类当前渠道：走第三方 API 时 Muse 预计消耗为 0，横幅明示渠道
  videoRouteLabel: string;
  videoRouteIsApi: boolean;
  // 顺序门与模式（横幅明示）：当前模式、卡在哪个阶段、还差几张图、
  // 本批预计含顺序门图片的 Muse 消耗。
  mode: LongVideoMode;
  modeLabel: string;
  phase: string;
  gateMessage: string;
  pendingSequenceImages: number;
  estimatedSequenceImageCost: number;
  imageRouteLabel: string;
  seamReport: string;
};

function quotaGuardSummary(
  canvas: CanvasData,
  videoRoute: { costPerSegment: number; label: string; isApi: boolean } = { costPerSegment: COSTS.video, label: "Muse 原生（默认）", isApi: false },
  imageRoute: { costPerImage: number; label: string; isApi: boolean } = { costPerImage: COSTS.image, label: "Muse 原生（默认）", isApi: false },
): QuotaGuardSummary {
  const progress = canvas.longVideoProject;
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const segs = (progress?.segmentNodeIds ?? [])
    .map((id) => byId.get(id))
    .filter((n): n is CanvasNode => Boolean(n));
  const pending = segs.filter((n) => !n.blobKey);
  const batchPending = Math.min(pending.length, 6);
  const authorized = (progress?.authorizedSegmentIds ?? [])
    .filter((id) => pending.some((n) => n.id === id)).length;
  const autoResumeEnabled = canvas.quotaGuard.autoResumeEnabled;
  const frozen = canvas.quotaGuard.frozen;
  const next = pending[0];
  const needsConfirm = Boolean(
    next && progress && progress.status !== "complete"
    && !segs.some((n) => n.status === "generating")
    && (frozen || !(progress.authorizedSegmentIds ?? []).includes(next.id)),
  );
  const gate = progress && pending.length ? sequenceGate(canvas) : null;
  const pendingSequenceImages = gate && !gate.ok ? gate.pendingImages : 0;
  const estimatedSequenceImageCost = pendingSequenceImages * imageRoute.costPerImage;
  return {
    autoResumeEnabled,
    autoResumeExplicit: canvas.quotaGuard.autoResumeExplicit,
    frozen,
    needsConfirm,
    pendingSegments: pending.length,
    batchPendingSegments: batchPending,
    authorizedSegments: authorized,
    estimatedCostPerSegment: videoRoute.costPerSegment,
    estimatedBatchCost: batchPending * videoRoute.costPerSegment + estimatedSequenceImageCost,
    estimatedTotalCost: pending.length * videoRoute.costPerSegment + estimatedSequenceImageCost,
    nextSegmentTitle: next?.title ?? "",
    videoRouteLabel: videoRoute.label,
    videoRouteIsApi: videoRoute.isApi,
    mode: progress?.mode ?? "storyboard",
    modeLabel: longVideoModeLabel(progress?.mode),
    phase: gate && !gate.ok ? gate.phase : (progress?.phase ?? "segments"),
    gateMessage: gate && !gate.ok ? gate.message : "",
    pendingSequenceImages,
    estimatedSequenceImageCost,
    imageRouteLabel: imageRoute.label,
    seamReport: progress?.seamReport ?? "",
  };
}

// 批次接力闸门：该段必须在已确认/已代批批次授权名单里（且未冻结）。
// 自动续跑默认开启只是「打开画布时自动接力已授权批次」的偏好，
// 本身不构成新批次授权——未授权段永远停住报批，防无限续跑。
function canAutoLaunchSegment(canvas: CanvasData, segmentId: string): boolean {
  if (canvas.quotaGuard.frozen) return false;
  return (canvas.longVideoProject?.authorizedSegmentIds ?? []).includes(segmentId);
}

// 打开/刷新画布时的自动续跑闸门：自动续跑开启 + 下一段在已授权批次内。
function canAutoResumeOnOpen(canvas: CanvasData, segmentId: string): boolean {
  return canvas.quotaGuard.autoResumeEnabled && canAutoLaunchSegment(canvas, segmentId);
}

// 导入/新建带画布 JSON 时的生成态消毒：不信任外部 JSON 里的生成状态
// 与授权字段。生成中节点没有对应后台任务，落回待生成；第三方服务商
// 路由一并清掉，避免点生成时误走本地已配置的第三方额度。
function sanitizeImportedCanvas(canvas: CanvasData, imported: boolean): { canvas: CanvasData; frozen: boolean } {
  const cleanNode = (n: CanvasNode): CanvasNode => ({
    ...n,
    status: n.status === "generating" ? "idle" : n.status,
    genStage: n.status === "generating" ? "queued" as const : n.genStage,
    genStartedAt: undefined,
    autoRetryCount: 0,
    autoRetryNote: undefined,
    genAttempt: undefined,
    genCompletedAttempt: undefined,
    providerId: undefined,
    providerModel: undefined,
  });
  const nodes = canvas.nodes.map(cleanNode);
  const progress = canvas.longVideoProject;
  const hasPending = Boolean(progress && progress.segmentNodeIds.some(
    (id) => !nodes.find((n) => n.id === id)?.blobKey,
  ));
  const frozen = imported && hasPending;
  return {
    frozen,
    canvas: {
      ...canvas,
      nodes,
      presets: canvas.presets.map((preset) => ({ ...preset, nodes: preset.nodes.map(cleanNode) })),
      // 新建/导入项目自动续跑默认开启；导入冻结只挡未确认批次，
      // 主人确认批次后即按默认开启自动接力，不再逐次点击。
      quotaGuard: { autoResumeEnabled: true, autoResumeExplicit: false, autoResumeUpdatedAt: 0, frozen },
      longVideoProject: progress
        ? {
            ...progress,
            authorizedSegmentIds: [],
            authorizedAt: 0,
            authorizationSource: undefined,
            launchRetryCount: 0,
            status: progress.status === "complete"
              ? "complete"
              : frozen ? "awaiting_confirm" : progress.status === "generating" || progress.status === "planning"
                ? "awaiting_confirm" : progress.status,
            note: frozen
              ? "导入画布：自动续跑已冻结，确认预计消耗后才生成"
              : progress.note,
            updatedAt: Date.now(),
          }
        : undefined,
    },
  };
}

// saveCanvas 时服务端字段为准：客户端回传的额度开关/授权名单/尝试号
// 一律忽略，防止导入 JSON 或旧页面把防护字段改回去。
function preserveServerGuardFields(server: CanvasData, incoming: CanvasData): CanvasData {
  const serverNodes = new Map(server.nodes.map((n) => [n.id, n]));
  const nodes = incoming.nodes.map((n) => {
    const prev = serverNodes.get(n.id);
    // 版本历史取服务端与客户端并集（生成完成在服务端追加、上传替换在
    // 客户端追加），旧页面回传不能把新版本冲掉。
    const versionById = new Map<string, CanvasNodeVersion>();
    for (const v of [...(prev?.versions ?? []), ...(n.versions ?? [])]) versionById.set(v.id, v);
    const versions = Array.from(versionById.values()).sort((a, b) => a.at - b.at).slice(-20);
    return {
      ...n,
      genAttempt: prev?.genAttempt,
      genCompletedAttempt: prev?.genCompletedAttempt,
      versions: versions.length ? versions : undefined,
    };
  });
  return {
    ...incoming,
    nodes,
    quotaGuard: server.quotaGuard,
    // 长视频进度整体以服务端为准（客户端只是回传，从不编辑它）：防止
    // 旧页面把 awaiting_confirm 洗回 generating、反复触发确认消息。
    longVideoProject: server.longVideoProject
      ?? (incoming.longVideoProject
        ? {
            ...incoming.longVideoProject,
            authorizedSegmentIds: [],
            authorizedAt: 0,
            authorizationSource: undefined,
            status: incoming.longVideoProject.status === "complete" ? "complete" as const : "awaiting_confirm" as const,
          }
        : incoming.longVideoProject),
  };
}

// 下一次视频生成尝试号：明确新发起（无尝试/上次已失败/上次已完成
// 又重生成）才递增；发起延后重试（idle 且上次未终结）复用同一号，
// 让稳定去重键把重复发起挡在平台层。
function nextVideoAttempt(node: CanvasNode): number {
  const current = node.genAttempt ?? 0;
  if (!current) return 1;
  if (node.status === "error") return current + 1;
  if ((node.genCompletedAttempt ?? 0) >= current) return current + 1;
  return current;
}

/* ================= Agent 上下文、查重与长视频进度 =================
   背景（用户实录）：同一会话里先做剧本、再生成资产+视频、再说「生成1分钟
   的视频」时，Agent 像新任务一样重建分镜表、重做已有角色三视图、只推进
   1 段就停，还把实现限制说成方法限制。根因有三：历史只取最近 12 条且
   跨会话过滤方式有误；规划提示里没有完整的画布现状与进度；执行层对
   add_* 动作不查重、长视频没有持久化进度也没有同批接力。
   本节提供：会话历史（旧对话摘要+近期原文）、画布清单与进度摘要、
   新建节点前的确定性查重、长视频批次接力与自动合成。 */

function normalizeNodeTitle(title: string): string {
  return title.replace(/[《》「」\s·•・_\-—:：,，.。!！?？/\\|]/g, "").toLowerCase();
}

// 三视图/设定图标题 → 角色名（《林晓三视图》→「林晓」），资产查重的主键
function turnaroundCharacter(title: string): string | null {
  const m = title.match(/^(.{1,24}?)(?:三视图|四视图|设定图|角色设定图|角色设定)/);
  if (!m) return null;
  const name = (m[1] ?? "").replace(/[《》\s·•・]/g, "").trim();
  return name || null;
}

const SEGMENT_CN: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
function segmentNumberOf(title: string): number | null {
  // 同时认「第1段」与「段1视频」：规划模型两种标题都常用。只认前者时，
  // 「段1/段2/段3」整批分段登记为 0 段，任务链/看门狗/续跑全都看不见，
  // 节点却被预标 generating 排队，用户只能看到黑框和无限等待。
  const m = title.match(/(?:第\s*(\d+|[一二两三四五六七八九十])\s*(?:段|幕|集)|段\s*(\d+|[一二两三四五六七八九十]))/);
  if (!m) return null;
  const raw = m[1] ?? m[2] ?? "";
  return /^\d+$/.test(raw) ? Number(raw) : (SEGMENT_CN[raw] ?? null);
}

function isStoryboardNode(node: CanvasNode): boolean {
  if (node.type !== "text") return false;
  if (node.title.includes("分镜表")) return true;
  const text = node.text ?? "";
  return text.includes("分镜表") && /(接点|路线|首帧)/.test(text);
}
function isScriptNode(node: CanvasNode): boolean {
  if (node.type !== "text" || isStoryboardNode(node)) return false;
  return /(剧本|脚本)/.test(node.title) || (node.text ?? "").includes("剧本");
}
function isAssetNode(node: CanvasNode): boolean {
  return node.type === "image" && (turnaroundCharacter(node.title) !== null || /(资产|设定图|参考图)/.test(node.title));
}

function classifyCanvas(canvas: CanvasData) {
  const scripts = canvas.nodes.filter(isScriptNode);
  const storyboards = canvas.nodes.filter(isStoryboardNode);
  const assets = canvas.nodes.filter(isAssetNode);
  const segments = canvas.nodes
    .filter((n) => n.type === "video" && segmentNumberOf(n.title) !== null)
    .sort((a, b) => (segmentNumberOf(a.title) ?? 0) - (segmentNumberOf(b.title) ?? 0));
  return { scripts, storyboards, assets, segments };
}

// 新建节点前的确定性查重：命中已有节点就复用（连线引用/补生成），不新建。
// 规则：同类型同名；三视图按角色名；分镜表/剧本按项目内同类唯一；长视频
// 分段按段号；第 1 段可复用此前已生成、标题同系列的未编号成片。
function findReusableNode(
  canvas: CanvasData,
  type: CanvasNode["type"],
  title: string,
  opts: { longFormActive?: boolean; categoryReuse?: boolean } = {},
): CanvasNode | null {
  const sameType = canvas.nodes.filter((n) => n.type === type);
  const norm = normalizeNodeTitle(title);
  if (norm) {
    const exact = sameType.find((n) => normalizeNodeTitle(n.title) === norm);
    if (exact) return exact;
  }
  if (type === "image") {
    const ch = turnaroundCharacter(title);
    if (ch) {
      const hit = sameType.find((n) => turnaroundCharacter(n.title) === ch);
      if (hit) return hit;
    }
  }
  if (type === "text" && (opts.longFormActive || opts.categoryReuse)) {
    if (title.includes("分镜表")) {
      const hit = canvas.nodes.find(isStoryboardNode);
      if (hit) return hit;
    }
    if (/(剧本|脚本)/.test(title)) {
      const hit = canvas.nodes.find(isScriptNode);
      if (hit) return hit;
    }
  }
  if (type === "video" && (opts.longFormActive || opts.categoryReuse)) {
    const seg = segmentNumberOf(title);
    if (seg !== null) {
      const bySeg = sameType.find((n) => segmentNumberOf(n.title) === seg);
      if (bySeg) return bySeg;
      if (seg === 1 && opts.longFormActive) {
        const token = (title.split(/[·•|]/)[0] ?? "").replace(/[《》\s]/g, "");
        if (token.length >= 2) {
          const legacy = sameType.find(
            (n) => segmentNumberOf(n.title) === null && Boolean(n.blobKey) && n.title.replace(/[《》\s]/g, "").includes(token),
          );
          if (legacy) return legacy;
        }
      }
    }
  }
  return null;
}

function nodeStatusLabel(node: CanvasNode): string {
  if (node.blobKey) return "已生成";
  if (node.status === "generating") return "生成中";
  if (node.status === "error") return `失败${node.error ? `（${node.error.slice(0, 60)}）` : ""}`;
  return "待生成";
}

// 长视频进度摘要（持久化进度优先，无持久化时按画布节点推导）
function longVideoProgressText(canvas: CanvasData): string {
  const { scripts, storyboards, assets, segments } = classifyCanvas(canvas);
  const progress = canvas.longVideoProject;
  const lines: string[] = [];
  if (progress) {
    lines.push(
      `持久化进度：项目《${progress.title}》，总时长约 ${progress.totalSeconds} 秒、共 ${progress.clipCount} 段，状态 ${progress.status}，当前第 ${progress.batchIndex} 批（本批 ${progress.batchSegmentIds.length} 段）${progress.note ? `；备注：${progress.note}` : ""}。`,
    );
  }
  lines.push(`剧本节点：${scripts.length ? scripts.map((n) => `《${n.title}》`).join("、") : "无"}`);
  lines.push(`分镜表节点：${storyboards.length ? storyboards.map((n) => `《${n.title}》`).join("、") : "无"}`);
  lines.push(`角色/场景资产：${assets.length ? assets.map((n) => `《${n.title}》（${nodeStatusLabel(n)}）`).join("、") : "无"}`);
  const segIds = progress?.segmentNodeIds?.length
    ? progress.segmentNodeIds.map((id) => canvas.nodes.find((n) => n.id === id)).filter((n): n is CanvasNode => Boolean(n))
    : segments;
  lines.push(
    `分段视频进度：${segIds.length
      ? segIds.map((n) => `第${segmentNumberOf(n.title) ?? "?"}段《${n.title}》=${nodeStatusLabel(n)}`).join("；")
      : "尚无分段视频节点"}`,
  );
  return lines.join("\n");
}

// 会话历史：按 sessionId 精确取本会话全部消息；较早部分压成摘要（用户历次
// 要求 + Agent 历次结论要点），最近 30 条保留原文，保证多轮衔接不断线。
async function buildSessionHistoryText(ctx: Ctx, sessionId: string): Promise<string> {
  const db = ctx.db<typeof schema>();
  const rows = await db
    .select()
    .from(schema.chatMessages)
    .where(eq(schema.chatMessages.sessionId, sessionId))
    .orderBy(asc(schema.chatMessages.id));
  if (!rows.length) return "（本会话暂无历史）";
  const recent = rows.slice(-30);
  const older = rows.slice(0, -30);
  const parts: string[] = [];
  if (older.length) {
    const userReqs = older.filter((m) => m.role === "user").map((m) => m.content.replace(/\s+/g, " ").slice(0, 140));
    const agentNotes = older.filter((m) => m.role === "assistant").map((m) => m.content.replace(/\s+/g, " ").slice(0, 180));
    parts.push(
      `【较早对话摘要，共 ${older.length} 条】\n用户历次要求：${userReqs.join(" / ") || "无"}\nAgent 历次结论要点：${agentNotes.join(" / ").slice(0, 4000) || "无"}`,
    );
  }
  parts.push(
    `【近期对话原文】\n${recent.map((m) => `${m.role === "user" ? "用户" : "Agent"}：${m.content.slice(0, 900)}`).join("\n")}`,
  );
  return parts.join("\n\n");
}

// 给规划模型的画布现状：全部节点清单（id/标题/类型/状态/有无媒体）+ 连线 +
// 关键节点（剧本/分镜表/资产/分段）的内容摘要 + 长视频进度。
function buildCanvasContextText(canvas: CanvasData): string {
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const inventory = canvas.nodes.length
    ? canvas.nodes.map((n) => `- id=${n.id} [${n.type}] 《${n.title}》 状态=${nodeStatusLabel(n)}${n.blobKey ? " 有媒体" : ""}`).join("\n")
    : "（画布为空）";
  const edges = canvas.edges.length
    ? canvas.edges.map((e) => `${byId.get(e.from)?.title ?? e.from} → ${byId.get(e.to)?.title ?? e.to}`).slice(0, 200).join("；")
    : "（无连线）";
  const { scripts, storyboards, assets, segments } = classifyCanvas(canvas);
  const keyNodes = [...scripts, ...storyboards, ...assets, ...segments];
  const keySeen = new Set<string>();
  const details: string[] = [];
  for (const n of keyNodes) {
    if (keySeen.has(n.id)) continue;
    keySeen.add(n.id);
    const body = (n.text ?? "").trim();
    const prompt = (n.prompt ?? "").trim();
    details.push(
      `《${n.title}》[${n.type}，${nodeStatusLabel(n)}]${body ? ` 内容摘要：${body.slice(0, 1200)}` : ""}${prompt ? ` 提示词：${prompt.slice(0, 400)}` : ""}`,
    );
  }
  return [
    `全部节点清单：\n${inventory}`,
    `连线关系：${edges}`,
    `关键节点内容（剧本/分镜表/资产/分段，续做时必须先读这里再决定动作）：\n${details.join("\n") || "（无）"}`,
    `长视频进度：\n${longVideoProgressText(canvas)}`,
  ].join("\n\n");
}

/* ================= 三视图版式硬约束（统一模板） =================
   用户版式要求（人物与宠物同样适用）：横版宽图，左侧约 1/3 宽为同一角色的
   大近景照（人物=正面面部特写，宠物=头部/面部大近景），右侧依次正面全身、
   侧面全身、背面全身；四处同一角色、同一毛色/服装/配饰；中性站姿、全身
   完整不裁切、浅色纯背景、无文字标签水印、无额外角色。
   模板必须逐字出现在最终实际传入生图模型的提示词里——所有三视图路径
   （规划链 add_image、确定性直达链、Skill、资产补齐链、节点面板重生成）
   都经 enforceTurnaroundTemplate 确定性注入，不能只在回执里声称四联。 */
// 版式段必须是纯文生图画面描述：旧版含 "character reference sheet" /
// "TURNAROUND LAYOUT"，图片中转站（某图片模型 实证）据此把请求误判为
// 图生图/编辑、回 HTTP 400 要求上传图片，普通首帧图同通道却能成功。
// 新版只描述画面本身（同一角色四种姿态并排），不出现 reference /
// turnaround / sheet / 设定图等触发词。
export const TURNAROUND_TEMPLATE = "FOUR POSES IN ONE PICTURE (exactly this composition): one wide horizontal picture showing the same character four times side by side in a row, left to right: (1) a large close-up portrait taking about one third of the picture width — for a human character a front-facing face close-up, for a pet or animal character a large front-facing head-and-face close-up with the head big and clearly visible; (2) the full body standing and facing forward; (3) the full body standing in strict side profile; (4) the full body standing seen from behind. All four are the same individual character: identical face and facial features, identical fur or hair color and pattern, identical outfit design and colors, identical accessories. Neutral standing pose, limbs relaxed and hanging naturally at the sides, the whole body fully visible, feet and paws not cropped. Plain clean light-gray to white background, even soft lighting, no scenery, no props. No text, no labels, no watermark, no extra characters.";

function isTurnaroundLike(title: string, prompt?: string): boolean {
  return /(三视图|四视图|设定图|角色设定|角色资产|turnaround)/i.test(title)
    || /(turnaround|character reference sheet|three-view|FOUR POSES IN ONE PICTURE)/i.test(prompt ?? "");
}

// 把统一模板逐字注入实际生图提示词（已含模板则不重复）；主体为宠物时再加
// 一句确定性守卫，防止扩写把宠物写成人类。
function enforceTurnaroundTemplate(prompt: string, subjectKind?: string): string {
  // 基础提示词（规划模型/预设/存量节点）里也可能带触发词，一并 scrub，
  // 保证最终实际传入生图模型的整段提示词是纯文生图描述。
  let out = scrubImageEditTriggers(prompt.trim());
  if (!out.includes("FOUR POSES IN ONE PICTURE")) {
    out = `${out}\n${TURNAROUND_TEMPLATE}`;
  }
  if (subjectKind && /宠物|动物|pet|animal/i.test(subjectKind) && !/not a human/i.test(out)) {
    out = `${out}\nThe character is a pet animal, not a human person: keep the animal's species, fur color and pattern, and any pet accessories exactly as described.`;
  }
  return out.slice(0, 4000);
}

/* ================= 会话项目状态：读写、注入、资产关联 ================= */

function getSessionState(canvas: CanvasData, sessionId: string): SessionProjectState | undefined {
  return canvas.sessionStates.find((s) => s.sessionId === sessionId);
}

function ensureSessionState(canvas: CanvasData, sessionId: string): SessionProjectState {
  let st = canvas.sessionStates.find((s) => s.sessionId === sessionId);
  if (!st) {
    st = {
      sessionId, theme: "", subjectKind: "", selectedTitle: "", scriptText: "",
      storyboardText: "", characters: [], scenes: [], stage: "", updatedAt: Date.now(),
    };
    canvas.sessionStates.push(st);
    if (canvas.sessionStates.length > 20) canvas.sessionStates = canvas.sessionStates.slice(-20);
  }
  return st;
}

// 把状态里每个角色/场景与画布上的资产图片节点关联：按标题含角色名匹配
// （优先已有成片、优先三视图类）。没有对应具体角色名的泛用图（如
// 《宠物三视图设定图》）不会被算作某个角色的资产。
function linkStateAssets(canvas: CanvasData, st: SessionProjectState): void {
  const images = canvas.nodes.filter((n) => n.type === "image");
  for (const ch of st.characters) {
    const linked = ch.assetNodeId ? images.find((n) => n.id === ch.assetNodeId) : undefined;
    if (linked?.blobKey) { ch.assetTitle = linked.title; continue; }
    const candidates = images.filter((n) => n.title.includes(ch.name));
    const best = candidates.find((n) => n.blobKey && isTurnaroundLike(n.title, n.prompt))
      ?? candidates.find((n) => Boolean(n.blobKey))
      ?? candidates.find((n) => isTurnaroundLike(n.title, n.prompt))
      ?? candidates[0];
    if (best) { ch.assetNodeId = best.id; ch.assetTitle = best.title; }
  }
  for (const sc of st.scenes) {
    const linked = sc.assetNodeId ? images.find((n) => n.id === sc.assetNodeId) : undefined;
    if (linked?.blobKey) { sc.assetTitle = linked.title; continue; }
    const best = images.find((n) => n.title.includes(sc.name) && n.blobKey) ?? images.find((n) => n.title.includes(sc.name));
    if (best) { sc.assetNodeId = best.id; sc.assetTitle = best.title; }
  }
}

// 角色名单里还没有已生成资产图的角色（节点不存在，或节点还没有成片）
function missingStateCharacters(canvas: CanvasData, st: SessionProjectState): ProjectCharacter[] {
  linkStateAssets(canvas, st);
  return st.characters.filter((ch) => {
    const node = ch.assetNodeId ? canvas.nodes.find((n) => n.id === ch.assetNodeId) : undefined;
    return !node?.blobKey;
  });
}

// 给各链路读的项目状态文本：主题/主体/名单/阶段/剧本与分镜摘要
function buildProjectStateText(canvas: CanvasData, sessionId: string): string {
  const st = getSessionState(canvas, sessionId);
  if (!st || (!st.theme && !st.characters.length && !st.scriptText)) return "（本会话尚无已登记的项目状态）";
  linkStateAssets(canvas, st);
  const lines: string[] = [];
  if (st.theme) lines.push(`当前主题/题材：${st.theme}`);
  if (st.subjectKind) lines.push(`主体类型：${st.subjectKind}（用户没有明确说换题材/换角色时，所有角色与资产都必须是这个主体类型；用户口中的「人物资产」在本项目里指角色资产，不要生成与主体类型不符的角色）`);
  if (st.selectedTitle) lines.push(`已选方案：${st.selectedTitle}`);
  if (st.stage) lines.push(`当前阶段：${st.stage}（选题→剧本→资产→视频）`);
  if (st.characters.length) {
    lines.push(`角色名单（共 ${st.characters.length} 个，逐字为准）：\n${st.characters.map((c) => {
      const node = c.assetNodeId ? canvas.nodes.find((n) => n.id === c.assetNodeId) : undefined;
      return `- ${c.name}${c.species ? `（${c.species}）` : ""}：${c.description || "（无详细设定）"}；资产：${node?.blobKey ? `已有《${node.title}》` : "缺失，待生成"}`;
    }).join("\n")}`);
  }
  if (st.scenes.length) {
    lines.push(`场景名单：${st.scenes.map((s) => {
      const node = s.assetNodeId ? canvas.nodes.find((n) => n.id === s.assetNodeId) : undefined;
      return `${s.name}${node?.blobKey ? `（已有资产图《${node.title}》）` : "（缺资产图）"}`;
    }).join("、")}`);
  }
  if (st.scriptText) lines.push(`已定稿剧本（摘要，续做时以此为准，不要另起一版）：\n${st.scriptText.slice(0, 2500)}`);
  if (st.storyboardText) lines.push(`已定稿分镜（摘要）：\n${st.storyboardText.slice(0, 1500)}`);
  return lines.join("\n");
}

// 用户明确要求把文本放到画布时才建文本节点；否则文本成果只进聊天与状态
function detectExplicitTextNodeRequest(msg: string): boolean {
  return /(放到画布|放画布|放进画布|建.*文本节点|建个节点|建一个节点|插入画布|存到画布|加到画布|保存到画布|落到画布|生成.*文本节点|创建.*文本节点)/.test(msg);
}

// 「生成所有的动物/全部角色资产」类请求：按角色名单补齐，不走规划模型
function detectAllAssetsIntent(msg: string): boolean {
  if (!/(所有|全部|全都|统统|每一个|每个)/.test(msg)) return false;
  return /(动物|宠物|角色|主角|资产|三视图|设定图)/.test(msg) || /(生成|补齐|做出来|补上)/.test(msg);
}

// 同一画布可能并存多个项目（多部片子的节点混在一起）：长视频进度只能收
// 与本片剧本/分镜表同连通分量的分段，否则会把别的片子的片段算进进度、
// 甚至拼进成片。以分镜表（无则剧本）为锚点做无向连通分量过滤；分量内
// 没有分段时退回标题同系列（锚点标题首段 token）匹配。
function filterSegmentsForProject(canvas: CanvasData, segments: CanvasNode[]): CanvasNode[] {
  const { scripts, storyboards } = classifyCanvas(canvas);
  const anchor = storyboards[0] ?? scripts[0];
  if (!anchor) return segments;
  const adj = new Map<string, Set<string>>();
  for (const e of canvas.edges) {
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    if (!adj.has(e.to)) adj.set(e.to, new Set());
    adj.get(e.from)?.add(e.to);
    adj.get(e.to)?.add(e.from);
  }
  const comp = new Set<string>([anchor.id]);
  const queue = [anchor.id];
  while (queue.length) {
    const cur = queue.pop() as string;
    for (const nb of adj.get(cur) ?? []) {
      if (!comp.has(nb)) { comp.add(nb); queue.push(nb); }
    }
  }
  const inComp = segments.filter((s) => comp.has(s.id));
  if (inComp.length) return inComp;
  const token = (anchor.title.split(/[·•|]/)[0] ?? "").replace(/[《》\s]/g, "");
  if (token.length >= 2) {
    const byToken = segments.filter((s) => s.title.replace(/[《》\s]/g, "").includes(token));
    if (byToken.length) return byToken;
  }
  return segments;
}

function filterAssetsForProject(canvas: CanvasData, assets: CanvasNode[]): CanvasNode[] {
  const { scripts, storyboards } = classifyCanvas(canvas);
  const anchor = storyboards[0] ?? scripts[0];
  if (!anchor) return assets;
  const adj = new Map<string, Set<string>>();
  for (const e of canvas.edges) {
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    if (!adj.has(e.to)) adj.set(e.to, new Set());
    adj.get(e.from)?.add(e.to);
    adj.get(e.to)?.add(e.from);
  }
  const comp = new Set<string>([anchor.id]);
  const queue = [anchor.id];
  while (queue.length) {
    const cur = queue.pop() as string;
    for (const nb of adj.get(cur) ?? []) {
      if (!comp.has(nb)) { comp.add(nb); queue.push(nb); }
    }
  }
  const inComp = assets.filter((a) => comp.has(a.id));
  return inComp.length ? inComp : assets;
}

/* 长视频登记自愈（2026-12-17）：存量进度可能只有资产/首帧、segmentNodeIds
   为空（标题「段1视频」旧版不识别），分段节点又被预标 generating/queued
   且没有 genAttempt——真实任务从未派发。打开画布/续跑/Agent 继续前先
   按连线把本片分段补登记，并把无尝试号、无第三方待办任务的假排队落回
   待生成。额度纪律不变：未授权且未开自动续跑时只停 awaiting_confirm，
   不因打开页面自动烧额度；已授权/自动续跑才交给任务链立即接力。 */
async function repairLongVideoRegistration(ctx: Ctx): Promise<boolean> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress) return false;
  const cls = classifyCanvas(canvas);
  const adj = new Map<string, Set<string>>();
  for (const e of canvas.edges) {
    if (!adj.has(e.from)) adj.set(e.from, new Set());
    if (!adj.has(e.to)) adj.set(e.to, new Set());
    adj.get(e.from)?.add(e.to);
    adj.get(e.to)?.add(e.from);
  }
  const componentFrom = (seeds: string[]) => {
    const comp = new Set<string>(seeds.filter((id) => canvas.nodes.some((n) => n.id === id)));
    const queue = [...comp];
    while (queue.length) {
      const cur = queue.pop() as string;
      for (const nb of adj.get(cur) ?? []) {
        if (!comp.has(nb)) { comp.add(nb); queue.push(nb); }
      }
    }
    return comp;
  };
  const anchorComp = componentFrom([
    ...(progress.assetNodeIds ?? []),
    ...(progress.firstFrameNodeIds ?? []),
    ...(progress.segmentNodeIds ?? []),
  ]);
  const connectedSegments = cls.segments.filter((n) => anchorComp.has(n.id));
  const scopedSegments = connectedSegments.length >= 2
    ? connectedSegments
    : filterSegmentsForProject(canvas, cls.segments);
  if (scopedSegments.length < 2) return false;
  const existingIds = (progress.segmentNodeIds ?? []).filter((id) => scopedSegments.some((n) => n.id === id));
  const needsRegistration = existingIds.length !== scopedSegments.length;
  const db = ctx.db<typeof schema>();
  const pendingJobNodeIds = new Set(
    (await db.select().from(schema.apiJobs))
      .filter((j) => j.status === "pending")
      .map((j) => j.nodeId),
  );
  const fakeQueued = scopedSegments.filter((n) =>
    n.status === "generating" && !n.blobKey && !n.genAttempt
    && (n.genStage === "queued" || !n.genStage)
    && !pendingJobNodeIds.has(n.id));
  if (!needsRegistration && !fakeQueued.length) return false;

  const scopedComp = componentFrom(scopedSegments.map((n) => n.id));
  const scopedAssets = cls.assets.filter((n) => scopedComp.has(n.id));
  const firstFrames = canvas.nodes.filter((n) => isFirstFrameNode(n) && scopedComp.has(n.id));
  const pending = scopedSegments.filter((n) => !n.blobKey);
  const nextPending = pending[0];
  const authorizedNext = Boolean(nextPending && canAutoLaunchSegment(canvas, nextPending.id));
  const canAuto = Boolean(nextPending && canAutoResumeOnOpen(canvas, nextPending.id));
  const fakeTitles = fakeQueued.map((n) => `《${n.title}》`).join("、");
  await mutateCanvas(ctx, (c) => {
    if (!c.longVideoProject) return;
    for (const fake of fakeQueued) {
      const node = c.nodes.find((n) => n.id === fake.id);
      if (node && node.status === "generating" && !node.blobKey && !node.genAttempt) {
        node.status = "idle";
        node.genStage = "queued";
        node.genStageAt = Date.now();
        node.genStartedAt = undefined;
        node.error = undefined;
        node.errorAt = undefined;
      }
    }
    c.longVideoProject.segmentNodeIds = scopedSegments.map((n) => n.id);
    c.longVideoProject.assetNodeIds = [...new Set([
      ...(c.longVideoProject.assetNodeIds ?? []),
      ...scopedAssets.map((n) => n.id),
    ])];
    c.longVideoProject.firstFrameNodeIds = [...new Set([
      ...(c.longVideoProject.firstFrameNodeIds ?? []),
      ...firstFrames.map((n) => n.id),
    ])];
    c.longVideoProject.batchSegmentIds = (c.longVideoProject.batchSegmentIds ?? [])
      .filter((id) => scopedSegments.some((n) => n.id === id));
    c.longVideoProject.clipCount = Math.max(c.longVideoProject.clipCount || 0, scopedSegments.length);
    c.longVideoProject.totalSeconds = c.longVideoProject.totalSeconds || scopedSegments.reduce((sum, n) => sum + (n.duration?? DEFAULT_VIDEO_SECONDS), 0);
    if (pending.length && c.longVideoProject.status !== "complete") {
      c.longVideoProject.status = authorizedNext ? "generating" : "awaiting_confirm";
      c.longVideoProject.phase = "segments";
      c.longVideoProject.note = `已修复分段登记：识别到 ${scopedSegments.length} 段${fakeQueued.length ? `；${fakeTitles}之前只是假排队、真实任务从未派发，已落回待生成` : ""}。${canAuto ? "本批已授权且自动续跑开启，任务链将从下一段自动接力。" : authorizedNext ? "本批已授权，但自动续跑已关闭，确认续跑后从下一段接力。" : "自动续跑默认开启，但本批尚未确认/代批；确认预计消耗后从下一段开始逐段生成，不重做已有图片。"}`.slice(0, 480);
    }
    // 已授权/自动续跑时让静默窗立即通过；待确认时正常记更新时间。
    c.longVideoProject.updatedAt = canAuto ? Date.now() - 61_000 : Date.now();
  });
  await db.insert(schema.chatMessages).values({
    role: "assistant",
    content: `画布显示已修复：长视频《${progress.title}》之前漏登记了分段（进度里是 0 段），所以视频一直等不到；现在已识别并登记 ${scopedSegments.length} 段${fakeQueued.length ? `，${fakeTitles}的假排队已清除（真实任务此前从未派发，不是你的网络问题）` : ""}。已有图片都保留着；${canAuto ? "任务链会从下一段自动接力。" : "在画布顶部长视频横幅确认预计消耗后，就会从下一段开始逐段生成并自动合成。"}`,
    sessionId: progress.sessionId,
  });
  ctx.invalidateQueries();
  return true;
}

/* ================= 长视频严格串行顺序门 + 两种模式 =================
背景（2026-12-16 用户实报）：三视图还没生成出来（甚至失败标红），
后面的首帧图和视频段已经抢跑生成，人物一致性无从锁定。旧链路里
imageJobs 按规划顺序逐张生成、失败也继续下一张，视频批次更是不看
图片成败直接发起。现在顺序是硬门：
①全部角色三视图成功 → ②各段首帧图（生成时把对应三视图作参考
传入，图片 API 不支持参考时至少提示词逐字锁定人物）→ ③逐段视频
→ ④合成。任一阶段有失败/未完成，后续阶段一律不发起，进度 phase
与 note 明示卡在哪一步、怎么重试（节点重新生成/改用 Muse 原生/
横幅确认续跑），绝不静默改走 Muse 扣额度。单图/单视频手动生成
不受此门影响（只管长视频任务链与 Agent 多图批次的先后）。
两种模式：A 分镜模式（storyboard，默认）每段独立首帧图、切镜
衔接；B 连贯模式（continuous，一镜到底式）只预生成第 1 段首帧，
后续段不预生成首帧，每段完成后抽真实末帧落持久资产作下一段
首帧/强参考，提示词写明承接末尾动作/机位/光线、只写新增变化、
人物锁定逐字复用；合成剪冻结头帧+硬切+整片一次转码并报帧差。 */

export type LongVideoMode = "storyboard" | "continuous";

function detectLongVideoMode(text: string): LongVideoMode | null {
// 「不要分镜」含「分镜」二字，必须先判连贯再判分镜。
if (/(连贯|一镜到底|不要分镜|不分镜|无切镜|不切镜|连续镜头|一条到底|一气呵成)/.test(text)) return "continuous";
if (/(分镜模式|按分镜|多场景|多镜头|切镜|分镜表|三段分镜|分段分镜)/.test(text)) return "storyboard";
return null;
}

function longVideoModeLabel(mode: LongVideoMode | undefined): string {
return mode === "continuous"? "连贯模式（一镜到底式·末帧接力）": "分镜模式（每段独立首帧·切镜衔接）";
}

function isFirstFrameNode(node: CanvasNode): boolean {
return node.type === "image" && /首帧/.test(node.title);
}

function sequenceSegments(canvas: CanvasData): CanvasNode[] {
const progress = canvas.longVideoProject;
if (!progress) return [];
const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
return progress.segmentNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
}

function sequenceTurnarounds(canvas: CanvasData): CanvasNode[] {
const progress = canvas.longVideoProject;
const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
const fromAssets = (progress?.assetNodeIds?? [])
.map((id) => byId.get(id))
.filter((n): n is CanvasNode => Boolean(n && n.type === "image" && isTurnaroundLike(n.title, n.prompt)));
if (fromAssets.length) return fromAssets;
// 存量进度 assetNodeIds 可能没登记全：退回与分段同连通分量的三视图资产
const scoped = filterAssetsForProject(canvas, classifyCanvas(canvas).assets)
.filter((n) => isTurnaroundLike(n.title, n.prompt));
return scoped;
}

function firstFrameForSegment(canvas: CanvasData, segment: CanvasNode): CanvasNode | undefined {
const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
const connected = canvas.edges
.filter((e) => e.to === segment.id)
.map((e) => byId.get(e.from))
.find((n): n is CanvasNode => Boolean(n && isFirstFrameNode(n)));
if (connected) return connected;
const segNo = segmentNumberOf(segment.title);
if (segNo === null) return undefined;
const registered = (canvas.longVideoProject?.firstFrameNodeIds?? [])
.map((id) => byId.get(id))
.find((n): n is CanvasNode => Boolean(n && isFirstFrameNode(n) && segmentNumberOf(n.title) === segNo));
if (registered) return registered;
return canvas.nodes.find((n) => isFirstFrameNode(n) && segmentNumberOf(n.title) === segNo);
}

function tailFrameForSegment(canvas: CanvasData, prevSegmentId: string): CanvasNode | undefined {
const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
const rec = (canvas.longVideoProject?.tailFrames?? []).find((t) => t.segmentId === prevSegmentId);
const node = rec? byId.get(rec.nodeId): undefined;
if (node?.blobKey) return node;
return undefined;
}

// 人物锁定词：角色名单设定逐字复用（首帧图与连贯段提示词共用同一份，
// 不缩写、不改写，避免每段漂移一点）。
function characterLockText(canvas: CanvasData): string {
const progress = canvas.longVideoProject;
const st = progress? getSessionState(canvas, progress.sessionId): undefined;
const chars = st?.characters?? [];
if (chars.length) {
return chars
.map((c) => `${c.name}${c.species? `（${c.species}）`: ""}：${c.description || "外观与三视图完全一致"}`)
.join("；")
.slice(0, 1200);
}
const tas = sequenceTurnarounds(canvas);
if (tas.length) {
return tas.map((n) => `${turnaroundCharacter(n.title)?? n.title}：外观、发型/毛色、服装、配饰与《${n.title}》完全一致`).join("；").slice(0, 800);
}
return "";
}

// 首帧图对应的三视图：连线优先，其次标题/提示词点名的角色，最后
// （角色不多时）全部三视图都作参考锁定。
function turnaroundsForImage(canvas: CanvasData, node: CanvasNode, segment?: CanvasNode): CanvasNode[] {
const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
const connected = canvas.edges
.filter((e) => e.to === node.id)
.map((e) => byId.get(e.from))
.filter((n): n is CanvasNode => Boolean(n && n.type === "image" && isTurnaroundLike(n.title, n.prompt) && n.blobKey));
if (connected.length) return connected.slice(0, 4);
const all = sequenceTurnarounds(canvas).filter((n) => n.blobKey);
const hay = `${node.title}\n${node.prompt?? ""}\n${segment?.title?? ""}\n${segment?.prompt?? ""}`;
const named = all.filter((n) => {
const ch = turnaroundCharacter(n.title);
return ch? hay.includes(ch): false;
});
if (named.length) return named.slice(0, 4);
return all.slice(0, 4);
}

export type SequenceGate = {
ok: boolean;
phase: "turnaround" | "first_frames" | "segments";
hard: boolean;
message: string;
pendingImages: number;
};

// 顺序门判定（纯读，不生成）：三视图未全成功 → 首帧未全成功 → 不许
// 发起视频。segmentId 给定时只判到该段（连贯模式判上一段末帧就绪）。
function sequenceGate(canvas: CanvasData, segmentId?: string): SequenceGate {
const progress = canvas.longVideoProject;
const segments = sequenceSegments(canvas);
const pendingSegs = segments.filter((n) =>!n.blobKey);
if (!progress ||!pendingSegs.length) {
return { ok: true, phase: "segments", hard: false, message: "", pendingImages: 0};
}
const mode = progress.mode?? "storyboard";
// ① 三视图：登记的角色必须都有三视图节点且全部生成成功
const turnarounds = sequenceTurnarounds(canvas);
const st = getSessionState(canvas, progress.sessionId);
const missingChars = (st?.characters?? []).filter((c) => {
const linked = c.assetNodeId? canvas.nodes.find((n) => n.id === c.assetNodeId): undefined;
if (linked && isTurnaroundLike(linked.title, linked.prompt)) return false;
return!turnarounds.some((n) => (turnaroundCharacter(n.title)?? "") === c.name || n.title.includes(c.name));
});
const taPending = turnarounds.filter((n) =>!n.blobKey);
if (missingChars.length || taPending.length) {
const failed = taPending.filter((n) => n.status === "error");
const parts = [
...missingChars.map((c) => `角色「${c.name}」还没有三视图节点`),
...taPending.map((n) => `《${n.title}》${n.status === "error"? `生成失败（${(n.error?? "").slice(0, 120)}）`: n.status === "generating"? "生成中": "待生成"}`),
];
return {
ok: false,
phase: "turnaround",
hard: failed.length > 0,
pendingImages: missingChars.length + taPending.length,
message: `顺序门暂停在三视图阶段：${parts.join("；")}。全部角色三视图成功前，后面的首帧图和视频段不会发起（避免人物没锁定就抢跑）。${failed.length? "失败的三视图可点节点重新生成，或在节点上改用 Muse 原生重试（不会静默扣 Muse 额度）；修好后在横幅确认续跑，会从三视图接着往下走。": "三视图完成后会自动进入首帧图阶段。"}`,
};
}
// ② 首帧图：分镜模式本批每段一张；连贯模式只第 1 段预生成首帧，
// 后续段判上一段真实末帧是否就绪。
if (mode === "continuous") {
const target = segmentId
? segments.find((n) => n.id === segmentId)
: pendingSegs[0];
if (target &&!target.blobKey) {
const idx = segments.indexOf(target);
if (idx <= 0) {
const ff = firstFrameForSegment(canvas, target);
if (!ff?.blobKey) {
return {
ok: false, phase: "first_frames", hard: ff?.status === "error", pendingImages: 1,
message: `顺序门暂停在首帧图阶段（连贯模式）：第 1 段首帧图${ff? `《${ff.title}》${ff.status === "error"? `生成失败（${(ff.error?? "").slice(0, 120)}）`: "尚未生成完成"}`: "还没有节点"}。连贯模式只预生成这一张首帧，后续段用真实末帧接力；首帧成功前不发起视频。`,
};
}
} else {
const prev = segments[idx - 1];
if (prev &&!prev.blobKey) {
return {
ok: false, phase: "segments", hard: prev.status === "error", pendingImages: 0,
message: `连贯模式顺序：上一段《${prev.title}》还没生成完成，下一段要等它的真实末帧抽出来作首帧/强参考，不能抢跑。`,
};
}
if (prev &&!tailFrameForSegment(canvas, prev.id)) {
return {
ok: false, phase: "first_frames", hard: false, pendingImages: 0,
message: `连贯模式顺序：上一段《${prev.title}》的真实末帧还没抽取落盘，下一段等末帧就绪后自动发起。`,
};
}
}
}
return { ok: true, phase: "segments", hard: false, message: "", pendingImages: 0};
}
const batchIds = progress.batchSegmentIds.length? new Set(progress.batchSegmentIds): null;
const scopeSegs = segmentId
? pendingSegs.filter((n) => n.id === segmentId)
: pendingSegs.filter((n) =>!batchIds || batchIds.has(n.id)).slice(0, 6);
const ffBlockers: string[] = [];
let ffHard = false;
for (const seg of scopeSegs) {
const ff = firstFrameForSegment(canvas, seg);
if (!ff) {
ffBlockers.push(`《${seg.title}》还没有首帧图节点`);
} else if (!ff.blobKey) {
ffBlockers.push(`《${ff.title}》${ff.status === "error"? `生成失败（${(ff.error?? "").slice(0, 120)}）`: ff.status === "generating"? "生成中": "待生成"}`);
if (ff.status === "error") ffHard = true;
}
}
if (ffBlockers.length) {
return {
ok: false, phase: "first_frames", hard: ffHard, pendingImages: ffBlockers.length,
message: `顺序门暂停在首帧图阶段（分镜模式）：${ffBlockers.join("；")}。三视图已就绪，本批各段首帧图全部成功前不发起视频段。${ffHard? "失败的首帧图可点节点重新生成或改用 Muse 原生重试；修好后在横幅确认续跑。": "首帧图完成后会自动进入逐段视频阶段。"}`,
};
}
return { ok: true, phase: "segments", hard: false, message: "", pendingImages: 0};
}

async function setSequenceState(
ctx: Ctx,
phase: "turnaround" | "first_frames" | "segments" | "merge" | "done",
note: string,
status?: "planning" | "generating" | "waiting_next_batch" | "complete" | "blocked" | "awaiting_confirm",
): Promise<void> {
await mutateCanvas(ctx, (c) => {
if (!c.longVideoProject) return;
c.longVideoProject.phase = phase;
c.longVideoProject.note = note.slice(0, 500);
if (status) c.longVideoProject.status = status;
c.longVideoProject.updatedAt = Date.now();
});
}

/* 顺序门图片僵死判定与重新发起（2026-12-16 连贯模式实证）：规划链建
   节点时把首帧图预先标成 generating，却把首帧任务从本轮生图队列里
   过滤掉、留给顺序门；顺序门看到 generating 就无限等待一张从未真正
   发起的图——节点无 genStartedAt/genStage、无 api_jobs、无用量记录，
   三视图成功后整链卡在 first_frames 一动不动。判定口径：
   ①generating 但没有任何生成时间戳、也没有第三方待办任务 = 任务
   从未发起/已丢失，立即判僵死；②有时间戳但超过 90 秒没有进展
   心跳（同步生图每 25 秒打心跳，见 startGenHeartbeat）、且没有
   第三方待办任务 = 任务丢失。判僵死后先认领（刷新时间戳+尝试号，
   并发自愈只认领一次），再走 generateImageRouted 同渠道重新发起
   （节点覆盖/分类路由不变，绝不静默改走 Muse）；原任务从未发起
   时用量只记这一次，认领后其他自愈轮次看到新鲜心跳只会等待。 */
const SEQUENCE_IMAGE_STALE_MS = 90_000;

async function sequenceImageZombieReason(ctx: Ctx, node: CanvasNode): Promise<string | null> {
  if (node.blobKey || node.status !== "generating") return null;
  const db = ctx.db<typeof schema>();
  const pendingJobs = await db.select().from(schema.apiJobs)
    .where(eq(schema.apiJobs.nodeId, node.id)).limit(20);
  if (pendingJobs.some((j) => j.status === "pending")) return null;
  const lastProgress = Math.max(node.genStageAt ?? 0, node.genStartedAt ?? 0);
  if (!lastProgress) {
    return "节点只有 generating 标记、没有生成开始时间与阶段记录，也没有第三方任务记录，生成任务从未真正发起";
  }
  if (Date.now() - lastProgress > SEQUENCE_IMAGE_STALE_MS) {
    return `超过 90 秒没有任何生成进展心跳，也没有第三方任务记录，生成任务已丢失`;
  }
  return null;
}

// 认领僵死图片的重新发起权：认领成功才生成；认领时复核仍是僵死态，
// 并发轮次里只有一个能认领，其余看到新鲜时间戳后按生成中等待。
async function claimSequenceImageRelaunch(
  ctx: Ctx,
  node: CanvasNode,
  reason: string,
  phase: "turnaround" | "first_frames",
): Promise<boolean> {
  let claimed = false;
  await mutateCanvas(ctx, (c) => {
    const n = c.nodes.find((x) => x.id === node.id);
    if (!n || n.blobKey || n.status !== "generating") return;
    const lastProgress = Math.max(n.genStageAt ?? 0, n.genStartedAt ?? 0);
    if (lastProgress && Date.now() - lastProgress <= SEQUENCE_IMAGE_STALE_MS) return;
    claimed = true;
    n.genStage = "queued";
    n.genStageAt = Date.now();
    n.genStartedAt = Date.now();
    n.genAttempt = (n.genAttempt ?? 0) + 1;
    n.error = undefined;
    n.errorAt = undefined;
    if (c.longVideoProject) {
      c.longVideoProject.phase = phase;
      c.longVideoProject.status = "generating";
      c.longVideoProject.note = `检测到${phase === "turnaround" ? "三视图" : "首帧图"}《${n.title}》生成状态僵死（${reason}），已按原渠道重新发起，不重建节点、不重做已成功的图片`.slice(0, 500);
      c.longVideoProject.updatedAt = Date.now();
    }
  });
  if (claimed) {
    const canvas = parseCanvas((await loadProject(ctx)).canvasJson);
    const progress = canvas.longVideoProject;
    const db = ctx.db<typeof schema>();
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `长视频${progress ? `《${progress.title}》` : ""}顺序门自愈：${phase === "turnaround" ? "三视图" : "首帧图"}《${node.title}》之前卡在假生成中（${reason}），这就是整链不动的原因。已按原图片渠道重新发起这张图（不重建节点、不重做已成功的三视图），成功后自动逐段生成视频并合成。`,
      sessionId: progress?.sessionId ?? "default",
    }).catch(() => undefined);
    ctx.invalidateQueries();
  }
  return claimed;
}

// 顺序门执行器：按 三视图 → 首帧图（连贯模式含末帧抽取） 严格串行补齐
// 缺失/待生成图片，全部成功才返回 ok。只在已授权路径调用（Agent 消息/
// 横幅确认续跑/开启自动续跑/异步图片完成后的接力），不绕额度防护。
// retryFailed=false 时已标红的图片不自动重烧（打开画布自愈不反复扣费），
// 只报 blocked 等用户明确重试。执行器本身串行化：打开画布自愈、横幅
// 确认续跑、异步图片完成接力可能并发进来，同一张顺序门图片只允许
// 一个执行器在发起，避免重复生成重复扣费；后到者等前者终结后复核状态。
let sequenceEnsureChain: Promise<unknown> = Promise.resolve();
async function ensureLongVideoSequence(
  ctx: Ctx,
  opts: { retryFailed: boolean },
): Promise<{ ok: boolean; deferred?: string; blocked?: string; generated: string[] }> {
  const run = () => ensureLongVideoSequenceInner(ctx, opts);
  const result = sequenceEnsureChain.then(run, run);
  sequenceEnsureChain = result.catch(() => undefined);
  return result;
}

async function ensureLongVideoSequenceInner(
ctx: Ctx,
opts: { retryFailed: boolean},
): Promise<{ ok: boolean; deferred?: string; blocked?: string; generated: string[]}> {
const generated: string[] = [];
let canvas = parseCanvas((await loadProject(ctx)).canvasJson);
let progress = canvas.longVideoProject;
if (!progress ||!progress.segmentNodeIds.length) return { ok: true, generated};
const mode = progress.mode?? "storyboard";
if (!sequenceSegments(canvas).some((n) =>!n.blobKey)) return { ok: true, generated};

// 缺节点先建节点（角色三视图 / 本批首帧图），连线让参考关系可见。
await mutateCanvas(ctx, (c) => {
const prog = c.longVideoProject;
if (!prog) return;
const segs = sequenceSegments(c);
const pendingSegs = segs.filter((n) =>!n.blobKey);
const maxX = c.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
let cursorX = c.nodes.length? maxX + 80: 80;
const pushEdge = (from: string, to: string) => {
if (from!== to &&!c.edges.some((e) => e.from === from && e.to === to)) {
c.edges.push({ id: uid("e"), from, to});
}
};
const st = getSessionState(c, prog.sessionId);
const tas = sequenceTurnarounds(c);
for (const ch of st?.characters?? []) {
const has = tas.some((n) => (turnaroundCharacter(n.title)?? "") === ch.name || n.title.includes(ch.name));
if (has) continue;
const node: CanvasNode = {
id: uid("n"), type: "image", x: cursorX, y: 80, w: 380,
title: `${ch.name}三视图`.slice(0, 120),
prompt: `${ch.name}${ch.species? `, ${ch.species}`: ""}. ${ch.description || "Character appearance exactly as described in the story."}`.slice(0, 2000),
status: "idle", ratio: "landscape", camera: "无", duration: DEFAULT_VIDEO_SECONDS,
genInfo: "顺序门补建：全部角色三视图先行，成功后才生成首帧图与视频",
};
cursorX += 460;
c.nodes.push(node);
prog.assetNodeIds = [...new Set([...prog.assetNodeIds, node.id])];
ch.assetNodeId = node.id;
ch.assetTitle = node.title;
}
const batchIds = prog.batchSegmentIds.length? new Set(prog.batchSegmentIds): null;
const ffScope = mode === "continuous"
? pendingSegs.filter((n) => segs.indexOf(n) === 0)
: pendingSegs.filter((n) =>!batchIds || batchIds.has(n.id)).slice(0, 6);
const lock = characterLockText(c);
for (const seg of ffScope) {
let ff = firstFrameForSegment(c, seg);
if (!ff) {
const segNo = segmentNumberOf(seg.title)?? (segs.indexOf(seg) + 1);
ff = {
id: uid("n"), type: "image", x: cursorX, y: 420, w: 380,
title: `第${segNo}段首帧图`,
prompt: `Cinematic opening still frame of this scene, frozen at the very first moment before any motion. The segment prompt below describes a full clip with a beat timeline; depict ONLY its opening beat (the first seconds: subject, pose, scene, lighting, camera angle at the start), ignore all later beats and actions: ${(seg.prompt?? "").slice(0, 900)}${lock? `\n${lock}`: ""}\nSame characters, outfits, scene, lighting and camera angle as the video segment that follows. No text, no watermark.`.slice(0, 3000),
status: "idle", ratio: seg.ratio?? "landscape", camera: "无", duration: DEFAULT_VIDEO_SECONDS,
genInfo: mode === "continuous"
? "顺序门补建：连贯模式只预生成第 1 段首帧，后续段用真实末帧接力"
: "顺序门补建：分镜模式每段独立首帧图，三视图成功后才生成",
};
cursorX += 460;
c.nodes.push(ff);
}
prog.firstFrameNodeIds = [...new Set([...prog.firstFrameNodeIds, ff.id])];
for (const ta of sequenceTurnarounds(c)) pushEdge(ta.id, ff.id);
pushEdge(ff.id, seg.id);
}
// 三视图连到每段视频（生成时作人物参考），连贯后续段同样带三视图。
for (const seg of segs) {
for (const ta of sequenceTurnarounds(c)) pushEdge(ta.id, seg.id);
}
prog.updatedAt = Date.now();
});

// ① 三视图逐张串行生成；任一失败/异步未完成即停，后续不抢跑。
for (;;) {
canvas = parseCanvas((await loadProject(ctx)).canvasJson);
progress = canvas.longVideoProject;
if (!progress) return { ok: true, generated};
const nextTa = sequenceTurnarounds(canvas).find((n) =>!n.blobKey);
if (!nextTa) break;
let taZombieNote = "";
if (nextTa.status === "generating") {
// 真在生成（有心跳/第三方待办任务）才等待；僵死（任务从未发起或
// 90 秒无心跳）认领后落到下方同渠道重新发起，不再无限等待。
const zombieReason = await sequenceImageZombieReason(ctx, nextTa);
if (!zombieReason || !(await claimSequenceImageRelaunch(ctx, nextTa, zombieReason, "turnaround"))) {
const msg = `顺序门：三视图《${nextTa.title}》生成中，全部三视图成功前首帧图与视频段不发起；完成后自动进入下一阶段。`;
await setSequenceState(ctx, "turnaround", msg, "generating");
return { ok: false, deferred: msg, generated};
}
taZombieNote = `（检测到生成状态僵死：${zombieReason}，已同渠道重新发起）`;
}
if (nextTa.status === "error" &&!opts.retryFailed) {
const gate = sequenceGate(canvas);
await setSequenceState(ctx, "turnaround", gate.message, "blocked");
return { ok: false, blocked: gate.message, generated};
}
await setSequenceState(ctx, "turnaround", `顺序门 ① 三视图：正在生成《${nextTa.title}》${taZombieNote}（全部成功后才生成首帧图）`, "generating");
const r = await generateImageRouted(ctx, {
nodeId: nextTa.id,
prompt: (nextTa.prompt?? "").trim() || `${turnaroundCharacter(nextTa.title)?? nextTa.title} character appearance`,
promptDisplay: nextTa.prompt,
orientation: "landscape",
refImages: [],
});
if (!r.ok) {
const gate = sequenceGate(parseCanvas((await loadProject(ctx)).canvasJson));
await setSequenceState(ctx, "turnaround", gate.message, "blocked");
return { ok: false, blocked: gate.message, generated};
}
if (r.pending) {
const msg = `顺序门：三视图《${nextTa.title}》已提交第三方生成，全部三视图成功前首帧图与视频段不发起；完成后自动进入下一阶段。`;
await setSequenceState(ctx, "turnaround", msg, "generating");
return { ok: false, deferred: msg, generated};
}
generated.push(nextTa.title);
}

// ② 首帧图逐张串行生成，带对应三视图作参考 + 人物锁定逐字写入。
for (;;) {
canvas = parseCanvas((await loadProject(ctx)).canvasJson);
progress = canvas.longVideoProject;
if (!progress) return { ok: true, generated};
const segs = sequenceSegments(canvas);
const pendingSegs = segs.filter((n) =>!n.blobKey);
const batchIds = progress.batchSegmentIds.length? new Set(progress.batchSegmentIds): null;
const scope = mode === "continuous"
? pendingSegs.filter((n) => segs.indexOf(n) === 0)
: pendingSegs.filter((n) =>!batchIds || batchIds.has(n.id)).slice(0, 6);
let target: { seg: CanvasNode; ff: CanvasNode} | undefined;
for (const seg of scope) {
const ff = firstFrameForSegment(canvas, seg);
if (ff &&!ff.blobKey) { target = { seg, ff}; break;}
}
if (!target) break;
const { seg, ff} = target;
let ffZombieNote = "";
if (ff.status === "generating") {
// 同三视图：真在生成才等待；僵死认领后落到下方同渠道重新发起
// （带三视图参考），这正是连贯模式首帧假生成中卡死整链的修复点。
const zombieReason = await sequenceImageZombieReason(ctx, ff);
if (!zombieReason || !(await claimSequenceImageRelaunch(ctx, ff, zombieReason, "first_frames"))) {
const msg = `顺序门：首帧图《${ff.title}》生成中，本批首帧全部成功前视频段不发起；完成后自动逐段生成视频。`;
await setSequenceState(ctx, "first_frames", msg, "generating");
return { ok: false, deferred: msg, generated};
}
ffZombieNote = `（检测到生成状态僵死：${zombieReason}，已同渠道重新发起）`;
}
if (ff.status === "error" &&!opts.retryFailed) {
const gate = sequenceGate(canvas);
await setSequenceState(ctx, "first_frames", gate.message, "blocked");
return { ok: false, blocked: gate.message, generated};
}
const refs = turnaroundsForImage(canvas, ff, seg);
const lock = characterLockText(canvas);
const basePrompt = (ff.prompt?? "").trim() || `Cinematic opening still frame: ${(seg.prompt?? "").slice(0, 900)}`;
const prompt = basePrompt.includes("【人物锁定")
? basePrompt
: `${basePrompt}${lock? `\n${lock}`: ""}\nCharacters must match the attached character views exactly: same face, hair/fur, outfit colors and accessories. No text, no watermark.`.slice(0, 4000);
await setSequenceState(
ctx, "first_frames",
`顺序门 ② 首帧图：三视图已全部成功，正在生成《${ff.title}》${ffZombieNote}${refs.length? `（带三视图参考：${refs.map((n) => `《${n.title}》`).join("、")}）`: ""}，本批首帧齐了才逐段生成视频`,
"generating",
);
const r = await generateImageRouted(ctx, {
nodeId: ff.id,
prompt,
promptDisplay: ff.prompt,
orientation: ff.ratio?? seg.ratio?? "landscape",
refImages: refs.map((n, i) => ({ nodeId: n.id, title: n.title, label: `图片${i + 1}`, dataBase64: ""})),
});
if (!r.ok) {
const gate = sequenceGate(parseCanvas((await loadProject(ctx)).canvasJson));
await setSequenceState(ctx, "first_frames", gate.message, "blocked");
return { ok: false, blocked: gate.message, generated};
}
if (r.pending) {
const msg = `顺序门：首帧图《${ff.title}》已提交第三方生成，本批首帧全部成功前视频段不发起；完成后自动逐段生成视频。`;
await setSequenceState(ctx, "first_frames", msg, "generating");
return { ok: false, deferred: msg, generated};
}
generated.push(ff.title);
}

// ③ 连贯模式：下一段发起前抽上一段真实末帧落持久资产并建可见节点。
if (mode === "continuous") {
canvas = parseCanvas((await loadProject(ctx)).canvasJson);
const segs = sequenceSegments(canvas);
const next = segs.find((n) =>!n.blobKey);
if (next) {
const idx = segs.indexOf(next);
const prev = idx > 0? segs[idx - 1]: undefined;
if (prev?.blobKey &&!tailFrameForSegment(canvas, prev.id)) {
try {
const frame = await ctx.executePrivileged(privilegedContracts.extractBlobVideoLastFrame, {
spaceDir: ctx.spaceDir,
blobKey: prev.blobKey,
});
const key = `tail-frames/${prev.id}-${uid("t")}.jpg`;
await ctx.blobs.put(key, base64ToBytes(frame.dataBase64), { contentType: "image/jpeg"});
const url = await ctx.blobs.getUrl(key);
// 发起前校验末帧资产真实落盘可读（与参考图同一持久资产通道）
await verifyRefBlobReadable(ctx, key);
await mutateCanvas(ctx, (c) => {
const prog = c.longVideoProject;
if (!prog) return;
const prevNode = c.nodes.find((n) => n.id === prev.id);
const nextNode = c.nodes.find((n) => n.id === next.id);
const segNo = segmentNumberOf(prev.title)?? idx;
const node: CanvasNode = {
id: uid("n"), type: "image",
x: Math.round((nextNode?.x?? 80) - 460), y: Math.round((nextNode?.y?? 80) + 320), w: 320,
title: `第${segNo}段末帧（连贯接力）`,
prompt: "",
status: "idle", ratio: prev.ratio?? "landscape", camera: "无", duration: DEFAULT_VIDEO_SECONDS,
blobKey: key, url, contentType: "image/jpeg",
genInfo: `连贯模式真实末帧：从《${prev.title}》结尾约 ${frame.atSec} 秒抽取，作下一段首帧/强参考（持久资产，已校验可读）`,
};
c.nodes.push(node);
prog.tailFrames = [...(prog.tailFrames?? []).filter((t) => t.segmentId!== prev.id), { segmentId: prev.id, nodeId: node.id, blobKey: key}];
const pushEdge = (from: string, to: string) => {
if (from!== to &&!c.edges.some((e) => e.from === from && e.to === to)) {
c.edges.push({ id: uid("e"), from, to});
}
};
if (prevNode) pushEdge(prevNode.id, node.id);
if (nextNode) pushEdge(node.id, nextNode.id);
prog.phase = "segments";
prog.note = `连贯模式：已抽取《${prev.title}》真实末帧作下一段首帧/强参考，接着逐段生成`;
prog.updatedAt = Date.now();
});
generated.push(`第${segmentNumberOf(prev.title)?? idx}段末帧`);
} catch (e) {
const message = `连贯模式顺序门暂停：上一段《${prev.title}》真实末帧抽取/校验失败（${e instanceof Error? e.message: "抽帧失败"}），下一段没有无参考抢跑。说「继续」或在横幅确认续跑会重试抽帧，不重做已完成的段。`;
await setSequenceState(ctx, "first_frames", message, "blocked");
return { ok: false, blocked: message, generated};
}
}
}
}

canvas = parseCanvas((await loadProject(ctx)).canvasJson);
const gate = sequenceGate(canvas);
if (!gate.ok) {
await setSequenceState(ctx, gate.phase, gate.message, gate.hard? "blocked": "generating");
return gate.hard
? { ok: false, blocked: gate.message, generated}
: { ok: false, deferred: gate.message, generated};
}
await setSequenceState(
ctx, "segments",
`顺序门已通过：三视图与${mode === "continuous"? "第 1 段首帧/末帧接力": "本批首帧图"}全部就绪（${longVideoModeLabel(mode)}），逐段生成视频`,
"generating",
);
return { ok: true, generated};
}

// 异步图片（三视图/首帧走第三方 API）完成后的顺序门接力：仅当本批已
// 授权或已开启自动续跑时才继续下一阶段，不绕额度防护。
async function continueLongVideoSequence(ctx: Ctx): Promise<void> {
const canvas = parseCanvas((await loadProject(ctx)).canvasJson);
const progress = canvas.longVideoProject;
if (!progress || progress.status === "complete") return;
const segs = sequenceSegments(canvas);
const next = segs.find((n) =>!n.blobKey);
if (!next || segs.some((n) => n.status === "generating")) return;
if (!canAutoLaunchSegment(canvas, next.id)) return;
await startLongVideoBatch(ctx, progress.sessionId, "auto-resume").catch(() => undefined);
}

// 发起一段长视频分段的生成：连入的上游图片按连线顺序作参考图真实传入。
// 时序守卫（2026-12-16《她的一天》实证）：图片逐张生成期间，打开/轮询
// 画布的自愈链曾抢先发起第 1 段——当时参考图节点已有 blobKey，但服务端
// 原图对象还没同步到 privileged 通道可读的位置，两张图全部读不到，旧
// 逻辑一次失败就把整条长视频标 blocked 永久停住。现在：
// ①上游图片还在生成（无 blobKey）→ deferred 延后，不发起、不阻塞；
// ②参考图读取走 prepareSpawnRefs 的退避重试（等待落盘/同步并转码校验）；
// ③重试后仍有参考图不可读 → deferred 交回批次层计数自动再试，连续
// 多次仍失败才 blocked；④失败细节（哪张图、什么原因）必须带回上层
// 写进进度与对话，不再只报图名让用户猜。
export type LaunchSegmentResult = { ok: boolean; error?: string; deferred?: boolean };

async function launchSegmentGeneration(ctx: Ctx, segmentId: string): Promise<LaunchSegmentResult> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const node = canvas.nodes.find((n) => n.id === segmentId);
  if (!node) return { ok: false, error: "分段节点不存在" };
  if (node.blobKey) return { ok: true };
  // generating+queued 且无尝试号是预标假排队（任务从未派发），不能当真任务
  // 直接返回成功；继续走下方顺序门与真实发起，launchVideoRouted 会认领。
  if (node.status === "generating" && (node.genAttempt || node.genStage !== "queued")) return { ok: true };
  if (!node.prompt?.trim()) return { ok: false, error: `分段《${node.title}》还没有提示词，无法生成` };
  // 顺序门硬拦截：三视图/首帧（连贯模式含上一段末帧）未全部就绪，
  // 这一段绝不发起——哪怕调用方绕过 ensure 直接走到这里。
  const gate = sequenceGate(canvas, segmentId);
  if (!gate.ok) {
    await setSequenceState(ctx, gate.phase, gate.message, gate.hard ? "blocked" : "generating");
    return { ok: false, deferred: !gate.hard, error: gate.message.slice(0, 480) };
  }
  const progress = canvas.longVideoProject;
  const mode = progress?.mode ?? "storyboard";
  const segments = sequenceSegments(canvas);
  const segIndex = segments.indexOf(node);
  const prevSegment = segIndex > 0 ? segments[segIndex - 1] : undefined;
  // 参考图组装顺序：首帧/末帧（role=first，强参考）→ 三视图（人物锁定）
  // → 其他上游图。连贯模式第 2 段起不用预生成首帧图，只用真实末帧。
  const firstFrame = mode === "continuous" && segIndex > 0
    ? (prevSegment ? tailFrameForSegment(canvas, prevSegment.id) : undefined)
    : firstFrameForSegment(canvas, node);
  const turnarounds = sequenceTurnarounds(canvas).filter((n) => n.blobKey);
  const upstreamAll = canvas.edges
    .filter((e) => e.to === segmentId)
    .map((e) => canvas.nodes.find((n) => n.id === e.from))
    .filter((n): n is CanvasNode => Boolean(n && n.type === "image"));
  const ordered: { node: CanvasNode; role: "first" | "ref" }[] = [];
  const seen = new Set<string>();
  const pushRef = (n: CanvasNode | undefined, role: "first" | "ref") => {
    if (!n || seen.has(n.id) || ordered.length >= 5) return;
    seen.add(n.id);
    ordered.push({ node: n, role });
  };
  pushRef(firstFrame, "first");
  for (const ta of turnarounds) pushRef(ta, "ref");
  for (const up of upstreamAll) {
    // 连贯后续段排除预生成首帧图（模式定义就是不用它），其余上游照常
    if (mode === "continuous" && segIndex > 0 && isFirstFrameNode(up)) continue;
    pushRef(up, "ref");
  }
  const stillGenerating = ordered.filter(({ node: n }) => !n.blobKey && n.status === "generating");
  if (stillGenerating.length) {
    return {
      ok: false,
      deferred: true,
      error: `分段《${node.title}》的上游参考图还在生成中（${stillGenerating.map(({ node: n }) => n.title).join("、")}），等图片落盘后再自动发起`,
    };
  }
  const readyRefs = ordered.filter(({ node: n }) => Boolean(n.blobKey));
  let refs: VideoRefFrame[] = [];
  const skippedRefs: string[] = [];
  const skippedDetails: string[] = [];
  const preparedList = await Promise.all(
    readyRefs.map(async ({ node: img, role }) => ({
      img,
      prepared: await prepareSpawnRefs(ctx, segmentId, [{ node: img, role }]),
    })),
  );
  for (const { img, prepared } of preparedList) {
    if (prepared.error) {
      skippedRefs.push(img.title);
      skippedDetails.push(prepared.error);
    } else {
      refs.push(...prepared.refs);
    }
  }
  if (skippedRefs.length) {
    return {
      ok: false,
      deferred: true,
      error: `分段《${node.title}》的参考图暂时无法从服务端读取（${skippedRefs.join("、")}），已自动退避重试仍未就绪，稍后会自动再试、不重建资产。细节：${skippedDetails.join("；")}`.slice(0, 480),
    };
  }
  // 连贯段提示词：承接上一段末尾动作/机位/光线，只写新增变化，人物
  // 锁定逐字复用。只拼进实际生成提示词，节点保存的仍是原提示词。
  const lock = characterLockText(canvas);
  const continuityClause = mode === "continuous" && segIndex > 0 && prevSegment
    ? `\n【连贯模式·承接上一段】第一张参考图是上一段《${prevSegment.title}》的真实末帧：本段从这一帧的画面无缝继续——承接末尾的动作方向与姿势、机位与景别、场景与光线色温，不要跳切、不要换场景、不要重新开场；只写新增的变化，其余一切保持不变。${lock ? `【人物锁定·逐字复用】${lock}。` : ""}禁止新增人物/道具/文字标志，左右特征只在一侧。`
    : mode === "continuous"
      ? `\n【连贯模式】一镜到底式连续镜头：从首帧画面开始不间断运动，结尾停在动作可自然延续的状态（下一段会用本段真实末帧接力）。${lock ? `【人物锁定·逐字复用】${lock}。` : ""}`
      : lock
        ? `\n【人物锁定·逐字复用】${lock}。人物外观与三视图参考图完全一致。`
        : "";
  const effectivePrompt = `${node.prompt}${continuityClause}`.slice(0, 4000);
  const attempt = nextVideoAttempt(node);
  const firstRef = readyRefs.find((r) => r.role === "first");
  const extraRefs = readyRefs.filter((r) => r.role !== "first");
  const launched = await launchVideoRouted(ctx, {
    nodeId: segmentId, prompt: effectivePrompt, promptDisplay: node.prompt,
    camera: node.camera || "无", duration: Math.min(SINGLE_CLIP_MAX_SECONDS, node.duration || DEFAULT_VIDEO_SECONDS),
    orientation: node.ratio ?? "landscape",
    refFirst: firstRef ? { nodeId: firstRef.node.id, title: firstRef.node.title, dataBase64: "" } : undefined,
    refImages: extraRefs.map(({ node: n }) => ({ nodeId: n.id, title: n.title, dataBase64: "" })),
    museRefs: refs,
    museGenInfo: `长视频任务链生成（Muse 原生·${longVideoModeLabel(mode)}）：${firstRef ? `${mode === "continuous" && segIndex > 0 ? "上一段真实末帧" : "首帧图"}《${firstRef.node.title}》作首帧强参考传入` : "无首帧参考"}${extraRefs.length ? `；另带参考图 ${extraRefs.map(({ node: n }) => `《${n.title}》`).join("、")}（含三视图人物锁定）` : ""}；参考图经持久资产存储传递（发起前已转码校验并确认落盘）`.slice(0, 600),
    attempt, failureMode: "idle",
  });
  if (!launched.ok) {
    if (launched.isApi) {
      return {
        ok: false,
        error: `分段《${node.title}》走第三方 API（${launched.routeLabel}）生成失败，已停链、没有改走 Muse：${launched.error ?? "第三方视频生成失败"}。修好服务商/模型后说「继续」重试，或在节点上改用 Muse 原生重试`.slice(0, 480),
      };
    }
    return { ok: false, deferred: true, error: `分段《${node.title}》视频任务暂时没能发起（${launched.error ?? "视频任务启动失败"}），稍后会自动再试` };
  }
  if (launched.isApi && !launched.pending && !launched.already) {
    await advanceLongVideoAfterSegment(ctx, segmentId).catch(() => undefined);
  }
  return { ok: true };
}

// 本批片段全部到齐后自动合成：单批即全片时合成为完整视频；多批时先合成
// 本批，全部段齐后再合成总片。合成走服务端直读资产（mergeBlobVideos），
// 不需要客户端参与。失败如实标 blocked 并说明卡点，不冒充方法限制。
async function mergeLongVideoIfReady(ctx: Ctx): Promise<void> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress || !progress.segmentNodeIds.length) return;
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const batchNodes = progress.batchSegmentIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  if (!batchNodes.length || batchNodes.some((n) => !n.blobKey)) return;
  const allNodes = progress.segmentNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  const allDone = allNodes.length === progress.segmentNodeIds.length && allNodes.every((n) => n.blobKey);
  const isFinal = allDone;
  const mergeNodes = isFinal ? allNodes : batchNodes;
  const title = isFinal ? `${progress.title}·完整视频` : `${progress.title}·第${progress.batchIndex}批合成`;
  const existingMerged = canvas.nodes.find(
    (n) => n.type === "video" && n.title === title && Boolean(n.blobKey)
      && JSON.stringify(n.clips ?? []) === JSON.stringify(mergeNodes.map((x) => x.id)),
  );
  if (existingMerged) {
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.mergedNodeId = existingMerged.id;
      c.longVideoProject.status = isFinal ? "complete" : "waiting_next_batch";
      c.longVideoProject.updatedAt = Date.now();
    }, project.id);
    return;
  }
  if (mergeNodes.some((n) => !n.blobKey)) return;
  const blobKeys = mergeNodes.map((n) => n.blobKey).filter((k): k is string => Boolean(k));
  if (blobKeys.length !== mergeNodes.length || blobKeys.length < 2) return;
  let mergedNodeId = "";
  let alreadyMerging = false;
  await mutateCanvas(ctx, (c) => {
    const sameClips = (n: CanvasNode) => n.type === "video" && n.title === title
      && JSON.stringify(n.clips ?? []) === JSON.stringify(mergeNodes.map((x) => x.id));
    const inFlight = c.nodes.find((n) => sameClips(n) && n.status === "generating");
    if (inFlight) {
      // 合成在途且心跳新鲜：不重复发起。但合成 action 超时/进程被杀时
      // 节点会永远停在 generating——超过 8 分钟无进展（或无时间戳）判定
      // 上次合成已丢失，认领同一节点重新合成，不让整片永久假生成中。
      const startedAt = inFlight.genStartedAt ?? inFlight.genStageAt ?? 0;
      if (startedAt && Date.now() - startedAt < 8 * 60 * 1000) {
        mergedNodeId = inFlight.id;
        alreadyMerging = true;
        return;
      }
      mergedNodeId = inFlight.id;
      markNodeGenerating(inFlight, "merge");
      inFlight.genInfo = `${inFlight.genInfo ?? "长视频自动合成"}；上次合成超时未回报，已自动重新合成（片段未重做）`.slice(0, 600);
      return;
    }
    const failedBefore = c.nodes.find((n) => sameClips(n) && n.status === "error");
    if (failedBefore) {
      // 重试合成复用上次失败的合成节点，不再堆新的失败节点
      mergedNodeId = failedBefore.id;
      markNodeGenerating(failedBefore, "merge");
      return;
    }
    mergedNodeId = uid("n");
    const maxX = c.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
    c.nodes.push({
      id: mergedNodeId,
      type: "video",
      x: c.nodes.length ? maxX + 80 : 80,
      y: 80,
      w: 380,
      title,
      prompt: "",
      status: "generating",
      ratio: "landscape",
       camera: "无",
duration: mergeNodes.reduce((sum, n) => sum + (n.duration?? DEFAULT_VIDEO_SECONDS), 0),
clips: mergeNodes.map((n) => n.id),
      genStage: "merge",
      genStageAt: Date.now(),
      genStartedAt: Date.now(),
      genInfo: `长视频自动合成：由 ${mergeNodes.length} 段按顺序拼接：${mergeNodes.map((n) => `《${n.title}》`).join(" → ")}`.slice(0, 600),
    });
    for (const seg of mergeNodes) c.edges.push({ id: uid("e"), from: seg.id, to: mergedNodeId });
  }, project.id);
  if (alreadyMerging) return;
  const db = ctx.db<typeof schema>();
  try {
    // 成片单次 privileged 调用内合并并回传字节，action 再 blobs.put
    // 注册。旧 begin/chunk/end 三件套把成片留在服务端临时区跨调用取回，
    // 与参考图 /tmp 同一类故障：每次 privileged 调用是独立文件系统
    // 视角，begin 写的文件 chunk 看不到（2026-12-16 沙箱实证 ENOENT
    // merge-tmp/.../merged.mp4）。整段 base64 回传有 daemon 截断上限
    // （42MB 成片实测 truncated），故 privileged 侧对超限成片自动压
    // 码率到安全体积内再回传，单次调用内完成、不跨进程留文件。
    const key = `videos/${uid("merged")}.mp4`;
    const continuous = progress.mode === "continuous";
    const mergedResult = await ctx.executePrivileged(privilegedContracts.mergeBlobVideos, {
      spaceDir: ctx.spaceDir,
      blobKeys,
      continuous,
    });
    await ctx.blobs.put(key, base64ToBytes(mergedResult.dataBase64), { contentType: "video/mp4" });
    const merged = { durationSec: mergedResult.durationSec };
    const url = await ctx.blobs.getUrl(key);
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === mergedNodeId);
      if (node) {
        node.blobKey = key;
        node.url = url;
        node.contentType = "video/mp4";
        node.posterBlobKey = undefined;
        node.posterUrl = undefined;
        node.duration = Math.max(1, Math.round(merged.durationSec));
        node.genInfo = `${node.genInfo ?? ""}；总时长约 ${merged.durationSec} 秒${continuous ? "；连贯模式合成：剪每段开头冻结头帧+硬切+整片一次转码" : ""}${mergedResult.seamReport ? `；逐接缝帧差：${mergedResult.seamReport}` : ""}`.slice(0, 600);
        markNodeDone(node, "长视频自动合成");
      }
      // 合成成功后清掉同名同片单的历史失败合成节点（及其连线）：只复用
      // 一个失败节点重试时，另一个更早的失败副本曾与成片并存，让用户
      // 误以为合成没成功。失败历史留在聊天消息里，不留在画布上冒充现状。
      const staleFailed = c.nodes.filter(
        (n) => n.id !== mergedNodeId && n.type === "video" && n.status === "error"
          && n.title === title && JSON.stringify(n.clips ?? []) === JSON.stringify(mergeNodes.map((x) => x.id)),
      );
      if (staleFailed.length > 0) {
        const staleIds = new Set(staleFailed.map((n) => n.id));
        c.nodes = c.nodes.filter((n) => !staleIds.has(n.id));
        c.edges = c.edges.filter((e) => !staleIds.has(e.from) && !staleIds.has(e.to));
      }
      if (c.longVideoProject) {
        c.longVideoProject.mergedNodeId = mergedNodeId;
        c.longVideoProject.status = isFinal ? "complete" : "waiting_next_batch";
        c.longVideoProject.phase = isFinal ? "done" : "merge";
        if (mergedResult.seamReport) c.longVideoProject.seamReport = mergedResult.seamReport.slice(0, 1200);
        c.longVideoProject.note = isFinal
          ? `全部段已生成并合成完整视频（${longVideoModeLabel(c.longVideoProject.mode)}）`.slice(0, 500)
          : `第 ${c.longVideoProject.batchIndex} 批已合成，等下一批`;
        c.longVideoProject.updatedAt = Date.now();
      }
    }, project.id);
    await attachVideoPoster(ctx, mergedNodeId, project.id);
    await logUsage(ctx, "merge", `长视频自动合成：${mergeNodes.length} 段，总时长约 ${merged.durationSec} 秒`, 0);
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: isFinal
        ? `长视频《${progress.title}》的 ${mergeNodes.length} 段已全部生成完成，并已自动按顺序合成完整视频节点《${title}》（约 ${merged.durationSec} 秒，${longVideoModeLabel(progress.mode)}），点节点即可播放/下载。${continuous ? "连贯合成已剪掉每段开头冻结头帧、硬切、整片一次转码。" : ""}${mergedResult.seamReport ? `逐接缝帧差检查：${mergedResult.seamReport}。` : ""}`
        : `长视频《${progress.title}》第 ${progress.batchIndex} 批 ${mergeNodes.length} 段已生成并合成《${title}》（约 ${merged.durationSec} 秒）。还剩后续批次，你说「继续」我接着推进，全部齐了再合成总片。`,
      sessionId: progress.sessionId,
    });
    // 整批合成完成 = 一次完整生成终结，自动刷新一次额度（不逐段刷）
    await scheduleBalanceRefresh(ctx, isFinal ? "长视频全部段合成完成" : "长视频本批合成完成");
  } catch (e) {
    const message = e instanceof Error ? e.message : "合成失败";
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === mergedNodeId);
      if (node) markNodeError(node, `自动合成失败：${message}`);
      if (c.longVideoProject) {
        c.longVideoProject.status = "blocked";
        c.longVideoProject.note = `自动合成失败：${message}`.slice(0, 300);
        c.longVideoProject.updatedAt = Date.now();
      }
    }, project.id);
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `长视频《${progress.title}》本批片段都已生成，但自动合成这一步失败了：${message.slice(0, 200)}。片段都还在画布上没有丢，你说「继续」我会先重试合成，不会重新生成片段。`,
      sessionId: progress.sessionId,
    });
    await scheduleBalanceRefresh(ctx, "长视频自动合成失败");
  }
  ctx.invalidateQueries();
}

// 一段长视频生成完成后的接力：同批还有待生成段 → 直接发起下一段（同一批
// 授权内逐段顺序生成，不需要用户再发消息）；本批齐了 → 自动合成。
async function advanceLongVideoAfterSegment(ctx: Ctx, completedNodeId: string): Promise<void> {
  await repairLongVideoRegistration(ctx).catch(() => false);
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress || !progress.batchSegmentIds.includes(completedNodeId)) return;
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const batchNodes = progress.batchSegmentIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  if (batchNodes.some((n) => n.status === "generating")) return;
  const failed = batchNodes.find((n) => !n.blobKey && n.status === "error");
  if (failed) {
    const db = ctx.db<typeof schema>();
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.status = "blocked";
      c.longVideoProject.note = `分段《${failed.title}》生成失败，任务链暂停：${failed.error ?? ""}`.slice(0, 480);
      c.longVideoProject.updatedAt = Date.now();
    });
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `长视频《${progress.title}》推进到《${failed.title}》时生成失败，任务链已暂停（已完成的段都保留着）。失败原因：${(failed.error ?? "见该节点").slice(0, 300)}。你说「继续」我会从这一段重试，不重做已完成的段。`,
      sessionId: progress.sessionId,
    });
    await scheduleBalanceRefresh(ctx, "长视频分段生成失败");
    ctx.invalidateQueries();
    return;
  }
  const next = batchNodes.find((n) => !n.blobKey);
  if (next) {
    // 额度防护：下一段不在已授权名单、也没开启自动续跑（旧批次/导入
    // 画布/用户已暂停）→ 不接力，停在 awaiting_confirm 等确认。
    if (!canAutoLaunchSegment(canvas, next.id)) {
      const db = ctx.db<typeof schema>();
      const pendingCount = batchNodes.filter((n) => !n.blobKey).length;
      const vRoute = await videoRouteInfo(ctx, next.id);
      await mutateCanvas(ctx, (c) => {
        if (!c.longVideoProject) return;
        c.longVideoProject.status = "awaiting_confirm";
        c.longVideoProject.note = `额度防护：下一段《${next.title}》未在已授权批次内，已暂停等待确认（本批还剩 ${pendingCount} 段，渠道 ${vRoute.label}，预计 Muse 消耗 ✦${pendingCount * vRoute.costPerSegment}）`.slice(0, 480);
        c.longVideoProject.updatedAt = Date.now();
      });
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: `长视频《${progress.title}》已暂停在下一段《${next.title}》之前：这一段不在你已授权的批次内，系统没有自动生成。本批还剩 ${pendingCount} 段，视频渠道 ${vRoute.label}，预计 Muse 消耗 ✦${pendingCount * vRoute.costPerSegment}${vRoute.isApi ? "（第三方消耗服务商自己的额度）" : `（Muse 原生生视频 ✦${COSTS.video}/段）`}。在画布顶部长视频横幅点「确认续跑本批」才会接着生成。`,
        sessionId: progress.sessionId,
      });
      ctx.invalidateQueries();
      return;
    }
    // 下一段发起前先过顺序门执行器：连贯模式在此抽上一段真实末帧，
    // 分镜模式确认本批首帧齐全；未就绪不抢跑。
    const seq = await ensureLongVideoSequence(ctx, { retryFailed: false });
    if (!seq.ok) {
      const db2 = ctx.db<typeof schema>();
      await db2.insert(schema.chatMessages).values({
        role: "assistant",
        content: `长视频《${progress.title}》顺序门暂停在下一段《${next.title}》之前：${(seq.blocked ?? seq.deferred ?? "").slice(0, 400)}`,
        sessionId: progress.sessionId,
      });
      if (seq.blocked) await scheduleBalanceRefresh(ctx, "长视频顺序门暂停");
      ctx.invalidateQueries();
      return;
    }
    const launched = await launchSegmentGeneration(ctx, next.id);
    if (launched.ok) {
      await mutateCanvas(ctx, (c) => {
        if (c.longVideoProject) c.longVideoProject.launchRetryCount = 0;
      });
      // 逐段进度必须在聊天里可见：哪段刚完成、下一段已自动开始、本批
      // 还剩几段——不能只动节点状态让用户对着黑底占位猜链还活着没。
      const db = ctx.db<typeof schema>();
      const completedNode = byId.get(completedNodeId);
      const doneCount = batchNodes.filter((n) => n.blobKey).length;
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: `长视频《${progress.title}》进度：${completedNode ? `《${completedNode.title}》已生成完成` : "上一段已生成完成"}（本批 ${doneCount}/${batchNodes.length} 段），已自动开始生成下一段《${next.title}》，不用再发消息；本批全部生成完会自动合成完整视频。`,
        sessionId: progress.sessionId,
      });
      ctx.invalidateQueries();
    }
    if (!launched.ok && launched.deferred) {
      // 下一段参考图暂未就绪：不标 blocked。保持 generating 并计数，
      // 打开/轮询画布的自愈链会在静默窗后自动再试发起这一段。
      const db = ctx.db<typeof schema>();
      let retryCount = 0;
      await mutateCanvas(ctx, (c) => {
        if (!c.longVideoProject) return;
        retryCount = (c.longVideoProject.launchRetryCount ?? 0) + 1;
        c.longVideoProject.launchRetryCount = retryCount;
        c.longVideoProject.status = retryCount >= 6 ? "blocked" : "generating";
        c.longVideoProject.note = `等待参考图就绪后自动重试发起《${next.title}》（第 ${retryCount} 次延后）：${launched.error ?? ""}`.slice(0, 480);
        c.longVideoProject.updatedAt = Date.now();
      });
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: retryCount >= 6
          ? `长视频《${progress.title}》下一段《${next.title}》连续多次没能发起生成，已暂停：${(launched.error ?? "").slice(0, 300)}。已完成的段都保留着，你说「继续」我从这一段接着推，不重建资产。`
          : `长视频《${progress.title}》下一段《${next.title}》的参考图暂时还没就绪，已自动退避重试、稍后会自动再发起，不用你操作，也不会重建已有资产。细节：${(launched.error ?? "").slice(0, 300)}`,
        sessionId: progress.sessionId,
      });
      if (retryCount >= 6) await scheduleBalanceRefresh(ctx, "长视频下一段多次发起未成功");
      ctx.invalidateQueries();
    }
    if (!launched.ok && !launched.deferred) {
      const db = ctx.db<typeof schema>();
      await mutateCanvas(ctx, (c) => {
        if (!c.longVideoProject) return;
        c.longVideoProject.status = "blocked";
        c.longVideoProject.note = `分段《${next.title}》发起失败：${launched.error ?? ""}`.slice(0, 480);
        c.longVideoProject.updatedAt = Date.now();
      });
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: `长视频《${progress.title}》下一段《${next.title}》没能发起生成：${(launched.error ?? "").slice(0, 300)}。已完成的段都保留着，你说「继续」我从这一段接着推。`,
        sessionId: progress.sessionId,
      });
      await scheduleBalanceRefresh(ctx, "长视频下一段发起失败");
      ctx.invalidateQueries();
    }
    return;
  }
  await mergeLongVideoIfReady(ctx);
}

// 明确发起（主人消息/公司托管代批转接）但顺序门还在等三视图/首帧图时，
// 先登记本批授权（最多 6 段）再等图片：图片异步完成后 continueLongVideoSequence
// 凭授权自动接力视频段，不再卡在「等待确认」要主人逐次点击。
async function authorizeLongVideoBatch(
  ctx: Ctx,
  sessionId: string,
  source: "agent-message" | "resume-action",
  note: string,
): Promise<number> {
  await repairLongVideoRegistration(ctx).catch(() => false);
  const canvas = parseCanvas((await loadProject(ctx)).canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress) return 0;
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const segments = filterSegmentsForProject(
    canvas,
    progress.segmentNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n)),
  );
  const batch = segments.filter((n) => !n.blobKey).slice(0, 6);
  if (!batch.length) return 0;
  await mutateCanvas(ctx, (c) => {
    if (!c.longVideoProject) return;
    c.longVideoProject.sessionId = sessionId;
    c.longVideoProject.batchSegmentIds = batch.map((n) => n.id);
    c.longVideoProject.authorizedSegmentIds = batch.map((n) => n.id);
    c.longVideoProject.authorizedAt = Date.now();
    c.longVideoProject.authorizationSource = source;
    c.longVideoProject.status = "generating";
    c.longVideoProject.note = note.slice(0, 480);
    c.longVideoProject.updatedAt = Date.now();
    c.quotaGuard.frozen = false;
  });
  return batch.length;
}

// 开始/续推一批长视频：取进度里尚未完成的段（最多 6 条=一批），发起第一段，
// 其余由 completeVideoNode 回调接力。返回本轮动作摘要供回执使用。
async function startLongVideoBatch(
  ctx: Ctx,
  sessionId: string,
  // 授权来源：只有明确发起路径才登记新授权（Agent 消息/确认续跑/
  // 公司托管代批转接）；auto-resume 只续跑已授权批次，绝不新开批次。
  source: "agent-message" | "resume-action" | "auto-resume" = "agent-message",
): Promise<{ started: string[]; generating: string[]; remaining: number; allDone: boolean; blocked?: string; deferred?: string; batchCount: number; estimatedCost: number; routeLabel: string; routeIsApi: boolean }> {
  await repairLongVideoRegistration(ctx).catch(() => false);
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  const vRoute = await videoRouteInfo(ctx);
  const est = (n: number) => n * vRoute.costPerSegment;
  if (!progress) return { started: [], generating: [], remaining: 0, allDone: false, batchCount: 0, estimatedCost: 0, routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const allSegNodes = progress.segmentNodeIds.map((id) => byId.get(id)).filter((n): n is CanvasNode => Boolean(n));
  // 进度卫生：剔除混入的其他片子的分段（旧进度可能把同画布别的项目算进来）
  const segments = filterSegmentsForProject(canvas, allSegNodes);
  if (segments.length && segments.length !== allSegNodes.length) {
    const keep = new Set(segments.map((n) => n.id));
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.segmentNodeIds = c.longVideoProject.segmentNodeIds.filter((id) => keep.has(id));
      c.longVideoProject.batchSegmentIds = c.longVideoProject.batchSegmentIds.filter((id) => keep.has(id));
      c.longVideoProject.updatedAt = Date.now();
    });
  }
  const generating = segments.filter((n) => n.status === "generating");
  if (generating.length) {
    const pendingNow = segments.filter((n) => !n.blobKey).slice(0, 6);
    if (source !== "auto-resume") {
      // 已有段在生成时明确续推：把当前批次登记为已授权，后续接力才放行
      // （旧批次/导入批次没有授权名单时，靠这次明确动作补登记）。
      await mutateCanvas(ctx, (c) => {
        if (!c.longVideoProject) return;
        c.longVideoProject.authorizedSegmentIds = pendingNow.map((n) => n.id);
        c.longVideoProject.authorizedAt = Date.now();
        c.longVideoProject.authorizationSource = source;
        if (c.longVideoProject.status === "awaiting_confirm") c.longVideoProject.status = "generating";
        c.quotaGuard.frozen = false;
        c.longVideoProject.updatedAt = Date.now();
      });
    }
    const authorizedNow = pendingNow.filter((n) => canAutoLaunchSegment(canvas, n.id));
    return { started: [], generating: generating.map((n) => n.title), remaining: segments.filter((n) => !n.blobKey).length, allDone: false, batchCount: source === "auto-resume" ? authorizedNow.length : pendingNow.length, estimatedCost: est(source === "auto-resume" ? authorizedNow.length : pendingNow.length), routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
  }
  const pending = segments.filter((n) => !n.blobKey);
  if (!pending.length) {
    await mergeLongVideoIfReady(ctx);
    return { started: [], generating: [], remaining: 0, allDone: true, batchCount: 0, estimatedCost: 0, routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
  }
  // 自动续跑只取已授权批次内的待生成段；未授权段停住报批，不新开批次。
  const batch = source === "auto-resume"
    ? pending.filter((n) => canAutoLaunchSegment(canvas, n.id)).slice(0, 6)
    : pending.slice(0, 6);
  if (!batch.length) {
    return { started: [], generating: [], remaining: pending.length, allDone: false, batchCount: 0, estimatedCost: 0, routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
  }
  const batchIndex = progress.status === "waiting_next_batch" || progress.batchSegmentIds.some((id) => byId.get(id)?.blobKey)
    ? progress.batchIndex + (progress.batchSegmentIds.length && progress.batchSegmentIds.every((id) => byId.get(id)?.blobKey) ? 1 : 0)
    : progress.batchIndex;
  await mutateCanvas(ctx, (c) => {
    if (!c.longVideoProject) return;
    c.longVideoProject.sessionId = sessionId;
    c.longVideoProject.batchSegmentIds = batch.map((n) => n.id);
    c.longVideoProject.batchIndex = Math.max(1, batchIndex);
    c.longVideoProject.status = "generating";
    if (source !== "auto-resume") {
      c.longVideoProject.authorizedSegmentIds = batch.map((n) => n.id);
      c.longVideoProject.authorizedAt = Date.now();
      c.longVideoProject.authorizationSource = source;
      c.quotaGuard.frozen = false;
    }
    c.longVideoProject.note = `本批 ${batch.length} 段已授权生成中（视频渠道 ${vRoute.label}，预计 Muse 消耗 ✦${est(batch.length)}，自动续跑${c.quotaGuard.autoResumeEnabled ? "开启" : "关闭"}，任务链逐段接力）`;
    c.longVideoProject.updatedAt = Date.now();
  });
  const first = batch[0];
  if (!first) return { started: [], generating: [], remaining: pending.length, allDone: false, batchCount: batch.length, estimatedCost: est(batch.length), routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
  // 顺序门：三视图 → 首帧图（连贯含末帧）全部成功才发起第一段。
  // 明确发起（Agent 消息/确认续跑）允许重试已标红图片；自动续跑
  // 自愈不自动重烧失败图片，只停链明示。
  const seq = await ensureLongVideoSequence(ctx, { retryFailed: source !== "auto-resume" });
  if (!seq.ok) {
    if (seq.blocked) await scheduleBalanceRefresh(ctx, "长视频顺序门暂停");
    return {
      started: [], generating: [], remaining: pending.length, allDone: false,
      blocked: seq.blocked, deferred: seq.deferred,
      batchCount: batch.length, estimatedCost: est(batch.length),
      routeLabel: vRoute.label, routeIsApi: vRoute.isApi,
    };
  }
  const launched = await launchSegmentGeneration(ctx, first.id);
  if (!launched.ok && launched.deferred) {
    // 可重试的发起失败（参考图未就绪/上游图还在生成/任务通道暂时失败）：
    // 保持 generating 并计数，靠打开画布自愈或说「继续」自动再试；
    // 连续多次（每次内部已退避重试读取）仍失败才标 blocked 说明细节，
    // 一次失败绝不永久阻塞整条长视频。
    const MAX_LAUNCH_RETRIES = 6;
    let retryCount = 0;
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      retryCount = (c.longVideoProject.launchRetryCount ?? 0) + 1;
      c.longVideoProject.launchRetryCount = retryCount;
      c.longVideoProject.status = retryCount >= MAX_LAUNCH_RETRIES ? "blocked" : "generating";
      c.longVideoProject.note = retryCount >= MAX_LAUNCH_RETRIES
        ? `分段《${first.title}》连续 ${retryCount} 次发起未成功，已暂停：${launched.error ?? ""}`.slice(0, 480)
        : `等待参考图就绪后自动重试发起《${first.title}》（第 ${retryCount} 次延后）：${launched.error ?? ""}`.slice(0, 480);
      c.longVideoProject.updatedAt = Date.now();
    });
    if (retryCount >= MAX_LAUNCH_RETRIES) {
      await scheduleBalanceRefresh(ctx, "长视频分段多次发起未成功");
      return { started: [], generating: [], remaining: pending.length, allDone: false, blocked: launched.error, batchCount: batch.length, estimatedCost: est(batch.length), routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
    }
    return { started: [], generating: [], remaining: pending.length, allDone: false, deferred: launched.error, batchCount: batch.length, estimatedCost: est(batch.length), routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
  }
  if (!launched.ok) {
    await mutateCanvas(ctx, (c) => {
      if (!c.longVideoProject) return;
      c.longVideoProject.status = "blocked";
      c.longVideoProject.note = `分段《${first.title}》发起失败：${launched.error ?? ""}`.slice(0, 480);
      c.longVideoProject.updatedAt = Date.now();
    });
    await scheduleBalanceRefresh(ctx, "长视频分段发起失败");
    return { started: [], generating: [], remaining: pending.length, allDone: false, blocked: launched.error, batchCount: batch.length, estimatedCost: est(batch.length), routeLabel: vRoute.label, routeIsApi: vRoute.isApi };
  }
  await mutateCanvas(ctx, (c) => {
    if (c.longVideoProject) c.longVideoProject.launchRetryCount = 0;
  });
  return {
    started: [first.title],
    generating: [],
    remaining: Math.max(0, pending.length - batch.length),
    allDone: false,
    batchCount: batch.length,
    estimatedCost: est(batch.length), routeLabel: vRoute.label, routeIsApi: vRoute.isApi,
  };
}

// 任务链自愈（getState 每次读取时调用）：长视频批次的接力只挂在
// completeVideoNode 回调上——回调丢失、进程重启、用户关掉页面时链会
// 静默停住（生产实证：进度在册但没有任何机制再推它）。这里做三件事：
// ①某段 generating 超过阈值仍无回调 → 看门狗判该段失败、进度标
// blocked、对话里明确说明卡点与重试方式，绝不无声消失；
// ②链停滞（无段在生成、仍有待生成段、且距上次进度更新已超过 60
// 秒）→ 额度防护闸门先判：已授权批次/已开启自动续跑才自动接力，
// 否则只落 awaiting_confirm 等用户确认预计消耗，打开页面不烧额度；
// ③全部段已齐但合成没落 → 补合成。blocked（明确失败）与
// waiting_next_batch（等用户说继续做下一批）不在打开页面时自动
// 重试，避免反复烧额度。返回是否动过画布（getState 据此重读）。
const STALE_SEGMENT_MS = 20 * 60 * 1000;
const CHAIN_RESUME_QUIET_MS = 60 * 1000;
async function resumeLongVideoChain(ctx: Ctx): Promise<boolean> {
  const repaired = await repairLongVideoRegistration(ctx).catch(() => false);
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const progress = canvas.longVideoProject;
  if (!progress || !progress.segmentNodeIds.length) return repaired;
  if (repaired && progress.status === "awaiting_confirm") return true;
  if (progress.status === "complete" || progress.status === "waiting_next_batch") {
    // 已完成项目的一次性清扫：与成片同名同片单的历史失败合成节点若还
    // 躺在画布上，会让用户误以为合成没成功——清掉（失败历史在聊天里）。
    if (progress.status === "complete" && progress.mergedNodeId) {
      const mergedNode = canvas.nodes.find((n) => n.id === progress.mergedNodeId);
      if (mergedNode?.blobKey) {
        const stale = canvas.nodes.filter(
          (n) => n.id !== mergedNode.id && n.type === "video" && n.status === "error"
            && n.title === mergedNode.title
            && JSON.stringify(n.clips ?? []) === JSON.stringify(mergedNode.clips ?? []),
        );
        if (stale.length > 0) {
          const staleIds = new Set(stale.map((n) => n.id));
          await mutateCanvas(ctx, (c) => {
            c.nodes = c.nodes.filter((n) => !staleIds.has(n.id));
            c.edges = c.edges.filter((e) => !staleIds.has(e.from) && !staleIds.has(e.to));
          });
          return true;
        }
      }
    }
    return repaired;
  }
  const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
  const segs = progress.segmentNodeIds
    .map((id) => byId.get(id))
    .filter((n): n is CanvasNode => Boolean(n));
  if (!segs.length) return repaired;
  const db = ctx.db<typeof schema>();
  // ① 看门狗：generating 超时无回调的那一段
  const stale = segs.find(
    (n) => n.status === "generating" && n.genStartedAt && Date.now() - n.genStartedAt > STALE_SEGMENT_MS,
  );
  if (stale) {
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === stale.id);
      if (node) markNodeError(node, "生成任务超时且没有回报结果（任务链看门狗判定），可重试这一段");
      if (c.longVideoProject) {
        c.longVideoProject.status = "blocked";
        c.longVideoProject.note = `分段《${stale.title}》生成超时未回报，任务链暂停`.slice(0, 300);
        c.longVideoProject.updatedAt = Date.now();
      }
    });
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `长视频《${progress.title}》的《${stale.title}》生成任务超时且一直没有回报结果，任务链已暂停在这一段（已完成的段都保留着，没有整链消失）。点开这个节点重新生成这一段，或直接说「继续」，我会从这一段重试，不重做已完成的段。`,
      sessionId: progress.sessionId,
    });
    await scheduleBalanceRefresh(ctx, "长视频分段生成超时");
    ctx.invalidateQueries();
    return true;
  }
  if (segs.some((n) => n.status === "generating")) return repaired; // 链还活着
  // 上游参考图还在逐张生成（Agent 链正在干活）：自愈绝不能抢跑发起
  // 视频段——《她的一天》正是图片未全部落盘时自愈抢先发起、参考图
  // 读不到又被标 blocked 停死的。等图片全部落盘后，Agent 链自己会
  // 发起批次；真停滞了下一轮自愈再接力。
  const pendingSegIds = new Set(segs.filter((n) => !n.blobKey).map((n) => n.id));
  const upstreamGeneratingNodes = [...new Map(
    canvas.edges
      .filter((e) => pendingSegIds.has(e.to))
      .map((e) => byId.get(e.from))
      .filter((n): n is CanvasNode => Boolean(n && n.type === "image" && !n.blobKey && n.status === "generating"))
      .map((n) => [n.id, n] as const),
  ).values()];
  // 上游图真在生成（有心跳/第三方待办任务）时自愈不抢跑；但全部上游
  // generating 图都是僵死（任务从未发起/90 秒无心跳）时不能再无限等——
  // 落到下方授权+静默窗判定后由顺序门认领同渠道重新发起（连贯模式
  // 首帧假生成中卡死整链的自愈入口）。任一上游图还活着就整链等待，
  // 保持三视图→首帧严格串行。
  let upstreamZombie = false;
  if (upstreamGeneratingNodes.length) {
    const reasons = await Promise.all(
      upstreamGeneratingNodes.map((n) => sequenceImageZombieReason(ctx, n)),
    );
    if (reasons.some((r) => !r)) return repaired;
    upstreamZombie = true;
  }
  // blocked 分两类：参考图读取/发起延后类（旧版一次读不到就标 blocked
  // 的存量进度也算）允许在静默窗后自动重试——重试只是读图校验，不烧
  // 生成额度，读通了才真正发起；其余明确失败（生成超时、合成失败等）
  // 仍等用户说「继续」，不在打开页面时自动烧额度。
  const blockedRetryable = progress.status === "blocked"
    && (progress.launchRetryCount ?? 0) < 6
    && /参考图|无法从服务端读取|等待参考图|发起未成功|没能发起/.test(progress.note ?? "");
  // 僵死上游图例外：进度即便标了 blocked，只要本批已授权（下方闸门
  // 复核），顺序门认领重新发起僵死图不算自动重烧失败图——它从未发起过。
  if (progress.status === "blocked" && !blockedRetryable && !upstreamZombie) return repaired;
  // ③ 段全齐但没合成完：补合成（合成失败会在 merge 内标 blocked 并落对话）。
  // 必须排在 blocked 判断之后：合成失败本身就会把进度标 blocked，若不
  // 挡住，每次打开画布都会自动重试合成、重复建节点、重复落失败消息。
  if (segs.every((n) => n.blobKey)) {
    await mergeLongVideoIfReady(ctx);
    return (await loadProject(ctx)).canvasJson !== project.canvasJson;
  }
  const pending = segs.filter((n) => !n.blobKey);
  if (!pending.length) return repaired;
  if (Date.now() - (progress.updatedAt || 0) < CHAIN_RESUME_QUIET_MS) return repaired;
  // 额度防护闸门：自动续跑默认开启，但打开/刷新本身不是新批次授权。
  // 下一段在已授权批次内且自动续跑开启 → 自动接力；未授权/导入冻结/
  // 主人明确关闭自动续跑 → 只落 awaiting_confirm + 一条说明，不生成。
  const nextPending = pending[0];
  if (nextPending && !canAutoResumeOnOpen(canvas, nextPending.id)) {
    if (progress.status !== "awaiting_confirm") {
      const batchCount = Math.min(pending.length, 6);
      const vRoute = await videoRouteInfo(ctx, nextPending.id);
      await mutateCanvas(ctx, (c) => {
        if (!c.longVideoProject) return;
        c.longVideoProject.status = "awaiting_confirm";
        c.longVideoProject.note = canvas.quotaGuard.frozen
          ? `导入画布已冻结：本批 ${batchCount} 段（视频渠道 ${vRoute.label}）预计 Muse 消耗 ✦${batchCount * vRoute.costPerSegment}，确认后才生成`
          : !canvas.quotaGuard.autoResumeEnabled
            ? `自动续跑已关闭：本批 ${batchCount} 段（视频渠道 ${vRoute.label}）预计 Muse 消耗 ✦${batchCount * vRoute.costPerSegment}，确认续跑或重新开启自动续跑后才生成`
            : `额度防护：自动续跑已开启，但本批 ${batchCount} 段尚未确认/代批（视频渠道 ${vRoute.label}，预计 Muse 消耗 ✦${batchCount * vRoute.costPerSegment}），确认本批后自动逐段接力，不再逐次点击`;
        c.longVideoProject.updatedAt = Date.now();
      });
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: `长视频《${progress.title}》还有 ${pending.length} 段未生成，已暂停等待本批确认——自动续跑默认开启，但只接力已确认/已代批批次，不会擅自新开批次消耗额度。本批最多 ${batchCount} 段，视频渠道 ${vRoute.label}，预计 Muse 消耗 ✦${batchCount * vRoute.costPerSegment}${vRoute.isApi ? "（第三方消耗服务商自己的额度）" : `（Muse 原生生视频 ✦${COSTS.video}/段）`}。在画布顶部长视频横幅点「确认续跑本批」后，本批会逐段自动接力并合成，不用再逐次点击。`,
        sessionId: progress.sessionId,
      });
      ctx.invalidateQueries();
      return true;
    }
    return repaired;
  }
  // ② 静默停滞：自动接力下一段（startLongVideoBatch 内部会把错误段
  // 当待生成段重试、把已完成段跳过，本批上限 6 段不变）
  const batch = await startLongVideoBatch(ctx, progress.sessionId, "auto-resume");
  if (batch.deferred) {
    // 参考图仍未就绪：进度已保持 generating 并刷新 updatedAt，下一轮
    // 轮询过静默窗后自动再试；不落对话，避免每轮重试刷屏。
    ctx.invalidateQueries();
    return true;
  }
  if (batch.blocked) {
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `打开画布时想自动续跑《${progress.title}》，但下一段连续多次没能发起，已暂停：${batch.blocked.slice(0, 300)}。已完成的段和已有资产都保留着，你说「继续」我从这一段接着推，不重建。`,
      sessionId: progress.sessionId,
    });
    ctx.invalidateQueries();
    return true;
  }
  if (batch.started.length) {
    const doneCount = segs.filter((n) => n.blobKey).length;
    await db.insert(schema.chatMessages).values({
      role: "assistant",
      content: `打开画布时检测到《${progress.title}》的任务链之前停住了：已完成 ${doneCount}/${segs.length} 段，已自动从《${batch.started[0]}》接着生成，同一批内逐段自动接力、齐了自动合成；已完成的段和已有资产都不会重做。`,
      sessionId: progress.sessionId,
    });
    ctx.invalidateQueries();
    return true;
  }
  return repaired;
}

function base64ToBytes(b64: string): Uint8Array {
  const clean = b64.includes(",") ? (b64.split(",")[1] ?? "") : b64;
  const bin = atob(clean);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes;
}

/* ================= 视频海报帧（缩略图） =================
   诊断（2026-12-09.10）：用户报「画布的视频不见了」——截图里图片/文本
   节点正常，多个已有视频节点只剩黑底+播放三角+时长角标。逐项核查：
   节点 blobKey/url 齐全、status=idle，资产存储里的 mp4 本体完好
   （ffprobe 可完整解码，h264/aac 1280×720 10 秒，moov 在文件头）。
   结论：媒体没丢、地址没失效；缺的是海报缩略图——节点常态只放一个
   <video preload="metadata">，没有 poster、没有 seek，浏览器/WebView
   在多视频并发时不保证绘制首帧，于是只剩黑底。修复：服务端从成片
   本地抽帧（ffmpeg，不耗生成额度）存为海报 blob，节点常态渲染静态图；
   新成片在回写时即抽，存量节点在 getState 时补抽并落库（每轮最多
   4 个，打开几次补齐），抽不到（文件真损坏）时保持无海报、由前端
   seek 兜底出帧并如实显示加载失败态，不冒充恢复。 */

async function makeVideoPoster(
  ctx: Ctx,
  videoBlobKey: string,
  nodeId: string,
): Promise<{ posterBlobKey: string; posterUrl: string } | null> {
  try {
    const frame = await ctx.executePrivileged(privilegedContracts.extractBlobVideoPoster, {
      spaceDir: ctx.spaceDir,
      blobKey: videoBlobKey,
    });
    const key = `posters/${nodeId}.jpg`;
    await ctx.blobs.put(key, base64ToBytes(frame.dataBase64), { contentType: "image/jpeg" });
    return { posterBlobKey: key, posterUrl: await ctx.blobs.getUrl(key) };
  } catch {
    return null;
  }
}

// 给指定视频节点补海报（已有则跳过）：抽帧在 mutateCanvas 之外做，
// 成功后才落库；失败静默（节点保持无海报，前端有兜底），不阻塞主流程。
async function attachVideoPoster(ctx: Ctx, nodeId: string, projectId?: number): Promise<void> {
  const project = projectId !== undefined
    ? await loadProjectById(ctx, projectId)
    : await loadProject(ctx);
  if (!project) return;
  const canvas = parseCanvas(project.canvasJson);
  const node = canvas.nodes.find((n) => n.id === nodeId);
  if (!node || node.type !== "video" || !node.blobKey || node.posterBlobKey) return;
  const poster = await makeVideoPoster(ctx, node.blobKey, nodeId);
  if (!poster) return;
  await mutateCanvas(ctx, (c) => {
    const n = c.nodes.find((x) => x.id === nodeId);
    if (n && n.blobKey && !n.posterBlobKey) {
      n.posterBlobKey = poster.posterBlobKey;
      n.posterUrl = poster.posterUrl;
      // 海报帧在版本快照之后才生成：同步进同 blob 的版本，回退后仍有缩略图
      for (const v of n.versions ?? []) {
        if (v.blobKey === n.blobKey && !v.posterBlobKey) {
          v.posterBlobKey = poster.posterBlobKey;
          v.posterUrl = poster.posterUrl;
        }
      }
    }
  }, project.id);
}

// 参考图字节的首选来源是服务端资产存储里的原图（按节点 blobKey 直读并
// 转码校验），客户端 canvas 导出只作回退：旧版/缓存页面的导出字节不可控
// （历史上出现过 1x1 坏导出），是参考图解码失败反复出现的结构性来源。
// 返回的 dataBase64 已是校验过的基线 JPEG。
// 2026-12-09.4 起两条来源都拿不到时直接抛错点名：此前回退为空字节继续
// 往下走、或客户端干脆在本地 img.decode() 阶段就抛错（浏览器原始英文
// "The source image cannot be decoded." 被客户端 onError 原样写回节点，
// 请求根本没到达服务端，落盘/转码证据全无，几轮都误判成服务端问题）。
// 现在客户端对有 blobKey 的节点不传字节（传空串），本函数直读原图；
// 两条来源都为空是真异常，必须在这里明确失败，不许静默降级。
async function resolveRefImageJpeg(
  ctx: Ctx,
  node: CanvasNode | undefined,
  clientDataBase64: string,
): Promise<{ dataBase64: string; fromBlob: boolean }> {
  let blobReadError = "";
  if (node?.blobKey) {
    try {
      const r = await ctx.executePrivileged(privilegedContracts.readBlobImageJpeg, {
        spaceDir: ctx.spaceDir,
        blobKey: node.blobKey,
      });
      return { dataBase64: r.dataBase64, fromBlob: true };
    } catch (e) {
      /* 原图不可用时回退到客户端字节，下游仍有转码校验兜底；
         底层原因必须保留——只报「读不到」会让时序/通道问题无从定位 */
      blobReadError = e instanceof Error ? e.message : String(e);
    }
  }
  if (clientDataBase64) return { dataBase64: clientDataBase64, fromBlob: false };
  throw new Error(
    blobReadError
      ? `服务端原图读取失败（${blobReadError}），页面也没能提供图片数据`
      : "服务端资产存储里找不到这张原图，页面也没能提供图片数据",
  );
}

// 参考图传递通道（2026-12-16 彻底修复）：转码校验过的 JPEG 经
// ctx.blobs.put 注册进本 Space 资产存储（持久资产），再由 privileged
// verifyRefBlob 确认对象文件真实落盘，才把资产引用（blobKey + 对象
// 哈希 + 字节数）交给后台生成 Agent。旧通道把文件写进服务端临时目录
// （生产上落到 /tmp），生成端进程看不到那个路径，media.generate_video
// 直接报 No such file or directory。生成端按资产引用在自己的文件系统
// 视角定位同一对象文件、复制到自己工作区并校验存在后才生成。
export type VideoRefFrame = {
  role: "first" | "last" | "ref";
  title: string;
  blobKey: string;
  objectHash: string;
  objectPath: string;
  bytes: number;
  width?: number;
  height?: number;
};

async function materializeRefBlob(
  ctx: Ctx,
  targetNodeId: string,
  slot: string,
  role: "first" | "last" | "ref",
  title: string,
  jpegBase64: string,
): Promise<VideoRefFrame> {
  const key = `ref-frames/${targetNodeId}-${slot}-${uid("r")}.jpg`;
  await ctx.blobs.put(key, base64ToBytes(jpegBase64), { contentType: "image/jpeg" });
  // 发起前在服务端视角校验资产对象真实落盘且可解码；对象同步滞后时
  // 这里抛错，由调用方的退避重试环重新准备，绝不带着未落盘的引用发起。
  const verified = await ctx.executePrivileged(privilegedContracts.verifyRefBlob, {
    spaceDir: ctx.spaceDir,
    blobKey: key,
  });
  return {
    role,
    title,
    blobKey: key,
    objectHash: verified.objectHash,
    objectPath: verified.path,
    bytes: verified.bytes,
    width: verified.width,
    height: verified.height,
  };
}

// 校验一个已有参考图资产编号按生成端备用通道（getMediaChunk 背后的
// readBlobChunk 分块读取）可读且非空：资产注册表 head 查登记 +
// readBlobChunk 读首块核对 totalBytes。resumeLongVideo 的 dryRun 与
// 发起前校验共用（同步自 Muse无限画布，与本空间 materializeRefBlob 的
// verifyRefBlob 落盘校验互补：一个验对象文件落盘，一个验分块通道可读）。
async function verifyRefBlobReadable(ctx: Ctx, blobKey: string): Promise<number> {
  const meta = await ctx.blobs.head(blobKey).catch(() => null);
  if (!meta) throw new Error("资产注册表里查不到这张参考图");
  const probe = await ctx.executePrivileged(privilegedContracts.readBlobChunk, {
    spaceDir: ctx.spaceDir,
    blobKey,
    offset: 0,
    length: 65536,
  });
  if (probe.totalBytes <= 0 || !probe.dataBase64) {
    throw new Error(`参考图资产分块读取为空（totalBytes=${probe.totalBytes}）`);
  }
  return probe.totalBytes;
}

async function spawnVideoTask(
  ctx: Ctx,
  nodeId: string,
  prompt: string,
  camera: string,
  duration: number,
  refs: VideoRefFrame[] = [],
  resolution?: string,
  attempt = 1,
  orientation?: "landscape" | "portrait" | "square",
): Promise<{ ok: boolean; error?: string }> {
  const first = refs.find((r) => r.role === "first");
  const last = refs.find((r) => r.role === "last");
  const extraRefs = refs.filter((r) => r.role === "ref");
  const dims = (r: VideoRefFrame) => (r.width && r.height ? `（JPEG，${r.width}×${r.height}，${r.bytes} 字节）` : `（JPEG，${r.bytes} 字节）`);
  // 资产引用定位说明：对象文件在 Space 资产存储里，文件名为
  // sha256(blobKey)；生成端先在自己的文件系统视角里逐个候选路径校验
  // 存在，再复制到自己工作区（带 .jpg 后缀）并核对字节数，校验通过
  // 后才把复制件作为 image 条目传入——绝不直接传服务端临时路径。
  const refLocate = (r: VideoRefFrame, label: string) =>
    `${label}：《${r.title}》${dims(r)}。资产引用 blobKey="${r.blobKey}"，对象哈希 ${r.objectHash}。定位候选（依次用 exec 的 test -f 检查，第一个存在且大小为 ${r.bytes} 字节的即是）：① ~/workspace/ts-spaces/${ctx.slug}/blobs/objects/${r.objectHash.slice(0, 2)}/${r.objectHash}；② ${r.objectPath}；③ 若都不存在，exec 运行 find ~/workspace/ts-spaces/${ctx.slug} -name "${r.objectHash}" -type f 查找。找到后复制到 ~/workspace/imagine_media/canvas-refs/${r.blobKey.split("/").pop()}（先 mkdir -p 该目录），再用 ls -l 核对复制件存在且字节数一致；生成时把这个复制件路径作为 image 条目传入。`;
  const frameInstruction = [
    first
      ? `${refLocate(first, "首帧参考图")}必须把这张图作为 media.generate_video 提示词的第一个 image 条目传入（真实参考图输入，不是文字描述），视频从这张图的画面开始动起来，保持主体、构图与画风一致。`
      : "",
    ...extraRefs.map(
      (r, i) =>
        `${refLocate(r, `参考图 ${i + 1}`)}把这张图也作为 media.generate_video 提示词的 image 条目传入（排在文本条目之前），生成时参考它的主体、场景或风格。`,
    ),
    last
      ? `${refLocate(last, "尾帧参考图")}原生视频生成没有独立的尾帧参数：把这张图作为 media.generate_video 提示词的最后一个 image 条目传入，并在文本提示词里明确要求视频结尾过渡到这张图的画面构图。`
      : "",
  ].filter(Boolean);
  const resolutionNote = resolution
    ? `清晰度目标 ${resolution}（原生生成无清晰度参数，作为提示词约束：画面细节丰富、锐利清晰、无模糊无噪点）。`
    : "";
  // 运镜为「无」（默认）或空时不注入任何运镜措辞，让生成服务自由决定镜头
  const cameraClause = camera && camera !== "无" ? `运镜：${camera}。` : "";
  const clipSeconds = Math.max(3, Math.min(SINGLE_CLIP_MAX_SECONDS, Math.round(duration) || DEFAULT_VIDEO_SECONDS));
  const aspectClause = orientation === "portrait" ? "画幅竖屏 9:16。" : orientation === "square" ? "画幅方形 1:1。" : "画幅横屏 16:9。";
  const fullPrompt = `${prompt}。${cameraClause}${aspectClause}总时长约 ${clipSeconds} 秒，单条一次生成完整的 ${clipSeconds} 秒、不要拆成多条：按时间轴节拍推进——${clipBeatTimeline(clipSeconds)}；每个节拍的动作与镜头运动写清起止，节拍之间动作方向与光线连续，人物长相/服装/关键配件全程锁定不变。音频：音乐与环境声全程连续、随节拍推进不中断不重启；有台词时用短句、口型自然。电影感画面，主体清晰，动作连贯。${last ? "视频结尾要过渡到第二张参考图的画面构图。" : ""}${resolutionNote}`;
  const message = [
    `为视频生成画布生成一条约 ${clipSeconds} 秒的视频（新模型单条可生成约 30 秒，本条 ${clipSeconds} 秒一段直出，不要拆成多条、不要只生成 10 秒左右就停）。只生成 1 条视频，不要生成图片，不要做其他事。`,
    refs.length ? `参考图已在服务端转码为校验过的基线 JPEG 并存入本 Space 资产存储（持久资产，不是临时文件）。生成前必须先按下面每张图的资产引用定位文件、复制到你自己的工作区并校验存在与字节数，校验全部通过后才调用 media.generate_video；不要重新截图、不要改动文件格式或内容、不要用其他图片替代。若任一参考图在候选路径和 find 查找后仍不存在，改走备用通道：调用本 Space 的 getMediaChunk action 按该图资产编号 blobKey 分块取回字节（参数 {blobKey, offset, length}，length 最大 4000000，按返回 totalBytes 以 offset 递增取完、各块 dataBase64 解码后按顺序拼成完整文件），保存到 ~/workspace/imagine_media/canvas-refs/ 下同名 .jpg 文件并核对字节数与 totalBytes 一致，再作为 image 条目传入。备用通道也取不到时禁止无参考图硬生成：直接调用 completeVideoNode 回报 error，写明哪张图、试过哪些路径、getMediaChunk 报什么错。` : "",
    ...frameInstruction,
    `用 media.generate_video 工具，提示词条目按顺序组装：${first ? "先放首帧参考图的 image 条目，" : ""}${extraRefs.length ? `再依次放 ${extraRefs.length} 张参考图的 image 条目，` : ""}${last ? "再放尾帧参考图的 image 条目，" : ""}最后放文本条目，文本原文如下（不要改写、不要翻译）：`,
    `「${fullPrompt}」`,
    `生成成功后，通过本 Space 的 completeVideoNode action 回报结果：nodeId 传 "${nodeId}"，attempt 传 ${attempt}，video 字段传 {"$file": "<生成视频文件的 local_path>"}。`,
    `如果生成失败，同样调用 completeVideoNode：nodeId 传 "${nodeId}"，attempt 传 ${attempt}，error 字段写明失败原因，不要传 video。`,
  ].join("\n");
  try {
    const result = await ctx.agent.spawnTask(message, {
      expectsAction: "completeVideoNode",
      // 稳定去重键：同一节点同一次尝试的重复发起（双击/并发自愈/重试
      // 发起）只保留一个后台任务；明确重试会换尝试号，不受影响。
      dedupeKey: `video-${nodeId}-attempt-${attempt}`,
      allowParallel: true,
    });
    if (!result.ok) return { ok: false, error: result.error };
    return { ok: true };
  } catch (e) {
    return { ok: false, error: e instanceof Error ? e.message : "视频生成任务启动失败" };
  }
}

/* ================= 找素材：三路检索 + 插入 ================= */

type MaterialKind = MaterialCandidate["kind"];

function candidateKindOf(node: CanvasNode): MaterialKind | null {
  if (node.type === "image" || node.type === "subject" || node.type === "panorama") return "image";
  if (node.type === "video") return "video";
  if (node.type === "audio") return "audio";
  if (node.type === "text" || node.type === "note" || node.type === "timeline" || node.type === "director") return "text";
  return null;
}

function materialMatchScore(node: CanvasNode, query: string): number {
  const hay = `${node.title}\n${node.text ?? ""}\n${node.prompt ?? ""}\n${node.genInfo ?? ""}\n${node.sourceLabel ?? ""}`.toLowerCase();
  const q = query.trim().toLowerCase();
  if (!q) return 0;
  if (hay.includes(q)) return 100;
  const terms = q.split(/[\s,，。、;；:：/|]+/).filter((t) => t.length >= 2);
  let score = 0;
  for (const term of terms) if (hay.includes(term)) score += 40;
  // 中文无空格：二元组重合率（如「赛博朋克城市」命中「赛博朋克夜景」）
  const cjk = q.replace(/[^\u4e00-\u9fff]/g, "");
  if (cjk.length >= 3) {
    const grams = new Set<string>();
    for (let i = 0; i + 2 <= cjk.length; i++) grams.add(cjk.slice(i, i + 2));
    let hit = 0;
    for (const g of grams) if (hay.includes(g)) hit += 1;
    if (grams.size) score += Math.round((hit / grams.size) * 60);
  }
  return score;
}

async function collectLocalCandidates(
  ctx: Ctx,
  currentProjectId: number,
  currentCanvas: CanvasData,
  query: string,
  kind: MaterialKind | "any",
): Promise<{ candidates: MaterialCandidate[]; libraryHits: number; projectHits: number }> {
  const db = ctx.db<typeof schema>();
  const allProjects = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
  type Scored = { candidate: MaterialCandidate; score: number; dedupeKey: string };
  const library: Scored[] = [];
  const project: Scored[] = [];

  const consider = (
    node: CanvasNode,
    source: MaterialCandidate["source"],
    sourceLabel: string,
    dedupeKey: string,
    pool: Scored[],
  ) => {
    const nodeKind = candidateKindOf(node);
    if (!nodeKind) return;
    if (kind !== "any" && nodeKind !== kind) return;
    const usable = nodeKind === "text" ? Boolean(node.text?.trim() || node.prompt?.trim()) : Boolean(node.blobKey);
    if (!usable) return;
    const score = materialMatchScore(node, query);
    if (score < 30) return;
    pool.push({
      score,
      dedupeKey,
      candidate: {
        id: uid("m"),
        title: node.title.slice(0, 120),
        kind: nodeKind,
        source,
        sourceLabel: sourceLabel.slice(0, 200),
        sourceUrl: node.sourceUrl,
        blobKey: node.blobKey,
        url: node.url,
        contentType: node.contentType,
        text: node.text?.slice(0, 20000),
        prompt: node.prompt?.slice(0, 4000),
      },
    });
  };

  for (const proj of allProjects) {
    const projCanvas = proj.id === currentProjectId ? currentCanvas : parseCanvas(proj.canvasJson);
    const isCurrent = proj.id === currentProjectId;
    for (const node of projCanvas.nodes) {
      const dedupeKey = node.blobKey ?? `${proj.id}:${node.id}`;
      // 路2：当前/其他项目画布节点
      consider(
        node,
        isCurrent ? "project" : "library",
        isCurrent ? "当前画布节点" : `资产库 / 其他项目《${proj.name}》`,
        dedupeKey,
        project,
      );
      // 路1：资产库/历史生成（其他项目的已生成/已上传媒体与文本）
      if (!isCurrent) {
        consider(node, "library", `资产库 / 其他项目《${proj.name}》`, dedupeKey, library);
      }
    }
    if (isCurrent) {
      // 路1：当前项目资产库 = 已生成/已上传媒体汇集 + 工具箱预设里保存的素材
      for (const node of projCanvas.nodes) {
        if (node.blobKey) {
          consider(node, "library", "资产库（当前项目已生成/已上传）", node.blobKey, library);
        }
      }
      for (const preset of projCanvas.presets) {
        for (const node of preset.nodes) {
          consider(node, "library", `资产库 / 预设《${preset.name}》`, node.blobKey ?? `preset:${preset.id}:${node.id}`, library);
        }
      }
    }
  }

  const byScore = (a: Scored, b: Scored) => b.score - a.score;
  library.sort(byScore);
  project.sort(byScore);
  const seen = new Set<string>();
  const merged: MaterialCandidate[] = [];
  // 当前画布节点优先保留 project 标注，其余按分数合并去重
  for (const item of [...library, ...project].sort(byScore)) {
    if (seen.has(item.dedupeKey)) continue;
    seen.add(item.dedupeKey);
    merged.push(item.candidate);
  }
  // 刷新本地候选的 blob URL
  await Promise.all(
    merged.map(async (c) => {
      if (c.blobKey) {
        try { c.url = await ctx.blobs.getUrl(c.blobKey); } catch { /* 保留旧 url */ }
      }
    }),
  );
  return { candidates: merged, libraryHits: library.length, projectHits: project.length };
}

function insertCandidatesIntoCanvas(
  canvas: CanvasData,
  candidates: MaterialCandidate[],
): { inserted: CanvasNode[]; skipped: number; originX: number; originY: number } {
  const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const originX = canvas.nodes.length ? maxX + 80 : 80;
  const originY = 80;
  const inserted: CanvasNode[] = [];
  let skipped = 0;
  let slot = 0;
  for (const candidate of candidates) {
    if (candidate.insertedNodeId && canvas.nodes.some((n) => n.id === candidate.insertedNodeId)) {
      skipped += 1;
      continue;
    }
    const col = Math.floor(slot / 3);
    const row = slot % 3;
    slot += 1;
    const node: CanvasNode = {
      id: uid("n"),
      type: candidate.kind,
      x: originX + col * 380,
      y: originY + row * 440,
      w: candidate.kind === "text" ? 340 : 320,
      title: candidate.title,
      text: candidate.text,
      prompt: candidate.prompt ?? (candidate.kind === "image" ? "" : undefined),
      blobKey: candidate.blobKey,
      url: candidate.url,
      contentType: candidate.contentType,
      status: "idle",
      ratio: "landscape",
      camera: "无",
      // 插入的是已有媒体，真实时长未知不虚标 30 秒
      sourceUrl: candidate.sourceUrl,
      sourceLabel: candidate.sourceLabel,
      genInfo: candidate.source === "web"
        ? `网络素材，已下载转存到本空间；来源：${candidate.sourceLabel}${candidate.sourceUrl ? `（${candidate.sourceUrl}）` : ""}，版权以来源页面为准`
        : `素材来源：${candidate.sourceLabel}`,
    };
    canvas.nodes.push(node);
    candidate.insertedNodeId = node.id;
    inserted.push(node);
  }
  return { inserted, skipped, originX, originY };
}

const CN_NUMBERS: Record<string, number> = {
  一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10,
};
function parseCountToken(token: string | undefined): number | null {
  if (!token) return null;
  if (/^\d+$/.test(token)) return Number(token);
  return CN_NUMBERS[token] ?? null;
}

const KIND_LABEL: Record<MaterialKind, string> = { image: "图片", video: "视频", audio: "音频", text: "文本" };

async function handleMaterialMessage(
  ctx: Ctx,
  args: { message: string; sessionId: string; skillIds: string[] },
  projectId: number,
  canvas: CanvasData,
): Promise<{ reply: string } | null> {
  const msg = args.message.trim();
  const db = ctx.db<typeof schema>();
  const finish = async (reply: string, usageLabel: string) => {
    await writeCanvas(ctx, projectId, canvas);
    await db.insert(schema.chatMessages).values([
      { role: "user", content: args.message, sessionId: args.sessionId },
      { role: "assistant", content: reply, sessionId: args.sessionId },
    ]);
    await logUsage(ctx, "agent", usageLabel, COSTS.agent);
    ctx.invalidateQueries();
    return { reply };
  };

  const existing = canvas.materialCandidates;
  const insertAll = /(都放上去|全部放上去|全放上去|都插入|全部插入|都放到画布|全部放到画布|都放进画布)/.test(msg);
  const firstN = parseCountToken(msg.match(/前\s*(\d+|[一二两三四五六七八九十])\s*[张个条段][^，。]{0,8}(放|插入)/)?.[1]);
  const nth = parseCountToken(msg.match(/第\s*(\d+|[一二两三四五六七八九十])\s*[张个条段][^，。]{0,8}(放|插入)/)?.[1]);
  const genericPut = /(放上去|放到画布|插入画布|放进画布)/.test(msg) && !/(找|搜)/.test(msg);
  const isInsertFollowup = insertAll || firstN !== null || nth !== null || (genericPut && existing.length > 0);

  if (isInsertFollowup) {
    if (existing.length === 0) {
      return finish("现在还没有素材候选。先说「帮我找一些 XX 素材」，我检索资产库、项目节点和网络图片后列出候选，你再点选或说「都放上去」。", "Agent：插入素材（无候选）");
    }
    const selected = firstN !== null
      ? existing.slice(0, firstN)
      : nth !== null
        ? existing.slice(nth - 1, nth)
        : existing;
    if (selected.length === 0) {
      return finish(`候选只有 ${existing.length} 个，没有第 ${nth} 个。可以说「都放上去」或点选下方候选卡片插入。`, "Agent：插入素材（序号超出）");
    }
    const { inserted, skipped, originX, originY } = insertCandidatesIntoCanvas(canvas, selected);
    const reply = inserted.length
      ? `已把 ${inserted.length} 个素材放到画布右侧新区域（x≈${originX}，y≈${originY} 起排布，不与已有节点重叠）：${inserted.map((n) => `《${n.title}》`).join("、")}。${skipped ? `另有 ${skipped} 个之前已在画布上，未重复插入。` : ""}图片节点可拖线图生视频、作参考生成，视频节点可框选合成。`
      : "这些素材之前已经放到画布上了，没有重复插入。";
    return finish(reply, `Agent：插入素材 ${inserted.length} 个`);
  }

  const slash = msg.match(/\/找素材\s*(.*)/);
  const hasFindVerb = /(找|搜|搜索|查找|检索)/.test(msg);
  const hasMaterialNoun = /(素材|参考图|图片|照片|视频|音频|音乐|文本|文案|图)/.test(msg);
  const skillActive = args.skillIds.includes("builtin-materials");
  const isFind = Boolean(slash) || (hasFindVerb && hasMaterialNoun) || skillActive;
  if (!isFind) return null;

  // 参数解析：推理提取关键词/数量/类型，失败时正则兜底
  const countToken = msg.match(/(\d+|[一二两三四五六七八九十])\s*[张个条段]/)?.[1];
  const regexCount = parseCountToken(countToken);
  const putPhrase = /(放到画布|放上去|插入|放进画布|直接放)/.test(msg);
  const regexKind: MaterialKind | "any" = /视频/.test(msg)
    ? "video"
    : /(音频|音乐|配乐)/.test(msg)
      ? "audio"
      : /(文本|文案|剧本素材)/.test(msg)
        ? "text"
        : /(图片|照片|参考图|图)/.test(msg)
          ? "image"
          : "any";
  let query = (slash?.[1] ?? msg)
    .replace(/从我的资产库|从资产库|我的资产库|资产库|素材库|帮我|请|给我|找一下|找|搜一下|搜索|查找|检索|一些|几张|几个|素材|参考图|图片|照片|放到画布上?|放上去|插入画布|直接/g, " ")
    .replace(/(\d+|[一二两三四五六七八九十])\s*[张个条段]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/的$/, "");
  let kind: MaterialKind | "any" = regexKind;
  let parsedCount: number | null = regexCount;
  let sourcePref: "all" | "local" | "web" = /(我的资产|资产库|素材库|历史生成|之前生成|已有|现有的)/.test(msg)
    ? "local"
    : /(网上|网络|公开|联网)/.test(msg)
      ? "web"
      : "all";
  // 正则已提取出干净关键词时跳过推理解析，给网络下载留出请求时间预算
  const regexQueryClean = query.length >= 2 && query.length <= 14 && !/(帮我|找|搜|素材|画布|适合|想要|需要|资产库|从我)/.test(query);
  try {
    if (regexQueryClean) throw new Error("skip inference parse");
    const parsed = await ctx.inference.complete(
      `用户对视频画布 Agent 说：「${msg}」\n提取找素材参数：query 只留素材关键词本身（如「赛博朋克城市」），不要带数量、类型词和「放到画布」；count 是用户明确说的数量，没说给 null；kind 是要找的素材类型，没明确给 any；sourcePref：用户限定我的资产/已有素材给 local，限定网上/网络给 web，否则 all。`,
      {
        schema: z.object({
          query: z.string(),
          count: z.number().int().nullable(),
          kind: z.enum(["image", "video", "audio", "text", "any"]),
          sourcePref: z.enum(["all", "local", "web"]),
        }),
        system: "你只做参数提取，不创作内容。",
        timeout_secs: 60,
      },
    );
    if (parsed.query.trim()) query = parsed.query.trim().slice(0, 80);
    if (parsed.count !== null) parsedCount = parsed.count;
    if (parsed.kind !== "any") kind = parsed.kind;
    if (sourcePref === "all") sourcePref = parsed.sourcePref;
  } catch {
    /* 正则兜底 */
  }
  if (!query) {
    return finish("想找什么素材？给我一个关键词就行，比如「帮我找 3 张赛博朋克城市的图片素材放到画布」，或用「/找素材 关键词」。", "Agent：找素材（缺关键词）");
  }
  const count = Math.min(8, Math.max(1, parsedCount ?? 4));
  const directInsert = parsedCount !== null && putPhrase;

  const local = sourcePref === "web"
    ? { candidates: [] as MaterialCandidate[], libraryHits: 0, projectHits: 0 }
    : await collectLocalCandidates(ctx, projectId, canvas, query, kind);

  const webCandidates: MaterialCandidate[] = [];
  let webError = "";
  if (sourcePref !== "local" && (kind === "image" || kind === "any")) {
    try {
      const found = await ctx.executePrivileged(privilegedContracts.searchWebImages, {
        spaceDir: ctx.spaceDir,
        query,
        count: Math.min(8, directInsert ? count + 2 : Math.max(count, 6)),
      });
      for (const item of found.items) {
        const key = `materials/${uid("web")}.jpg`;
        await ctx.blobs.put(key, base64ToBytes(item.dataBase64), { contentType: item.contentType });
        const url = await ctx.blobs.getUrl(key);
        let host = "";
        try { host = new URL(item.sourceUrl).hostname; } catch { host = ""; }
        webCandidates.push({
          id: uid("m"),
          title: item.title.slice(0, 120),
          kind: "image",
          source: "web",
          sourceLabel: `网络图片${host ? ` · ${host}` : ""}`,
          sourceUrl: item.sourceUrl.slice(0, 1000),
          blobKey: key,
          url,
          contentType: item.contentType,
          text: item.description.slice(0, 2000),
        });
      }
      if (found.error && webCandidates.length === 0) webError = found.error;
    } catch (e) {
      webError = `网络搜图失败：${e instanceof Error ? e.message.slice(0, 200) : "未知错误"}`;
    }
  }

  const webFirst = sourcePref === "all" && (kind === "image" || kind === "any");
  const ordered = webFirst
    ? [...webCandidates, ...local.candidates]
    : [...local.candidates, ...webCandidates];
  const candidates = ordered.slice(0, Math.max(count, Math.min(9, ordered.length)));
  canvas.materialCandidates = candidates;
  canvas.materialQuery = query;

  const routeSummary = `资产库命中 ${local.libraryHits}、项目节点命中 ${local.projectHits}、网络图片 ${webCandidates.length} 张${webError ? `（${webError}）` : ""}${kind !== "image" && kind !== "any" ? "（网络一路只搜图片，视频/音频/文本从资产库与项目节点找）" : ""}`;
  if (candidates.length === 0) {
    return finish(
      `按「${query}」找了一圈：${routeSummary}，没有可用的候选。换个关键词再试，或先生成/上传一些素材进资产库。我不会用生成图冒充搜索结果。`,
      `Agent：找素材「${query.slice(0, 30)}」无结果`,
    );
  }
  const list = candidates
    .map((c, i) => `${i + 1}. 《${c.title}》[${KIND_LABEL[c.kind]} · ${c.sourceLabel}]${c.sourceUrl ? ` 来源：${c.sourceUrl}` : ""}`)
    .join("\n");
  let tail: string;
  if (directInsert) {
    const { inserted, originX, originY } = insertCandidatesIntoCanvas(canvas, candidates.slice(0, count));
    tail = `已按你说的把前 ${inserted.length} 个直接放到画布右侧新区域（x≈${originX}，y≈${originY} 起排布，不与已有节点重叠）：${inserted.map((n) => `《${n.title}》`).join("、")}。网络图片已下载转存到本空间并在节点上标注来源，可拖线图生视频或作参考生成；其余候选在下方卡片里可继续点选插入。`;
  } else {
    tail = "候选卡片在下方：点选几张插入，或回复「都放上去」「前3张放上去」。网络图片插入时会标注来源页面，版权以来源页面为准。";
  }
  return finish(
    `已按「${query}」找素材：${routeSummary}。候选 ${candidates.length} 个：\n${list}\n${tail}`,
    `Agent：找素材「${query.slice(0, 30)}」候选 ${candidates.length} 个`,
  );
}

/* ================= Agent 直接生图：确定性意图识别 + 直达生成链 =================
   背景：用户说「生成一个老人的三视图」时，旧链路完全依赖规划模型返回 add_image，
   模型只回文本节点/方案说明时就「生成不出来」，且失败不落对话、界面无限转圈。
   现在：明确生图意图走直达链（扩写提示词 → 建图片节点 → 真实生图 → 结果落对话），
   规划链另有兜底（见 agentChat）。 */

// 明确生图意图：有生成类动词 + 图片类名词，且不是找素材/生视频/写文本
function detectImageGenIntent(msg: string): boolean {
  if (/(找|搜|搜索|查找|检索|下载)/.test(msg)) return false;
  if (/(剧本|文案|脚本|分镜脚本|故事)/.test(msg) && !/(图|图片|三视图|四视图|海报|插画)/.test(msg)) return false;
  const verb = /(生成|画|绘制|做|制作|创建|出)/.test(msg);
  const noun = /(三视图|四视图|设定图|角色图|图片|图像|海报|插画|照片|头像|壁纸|封面图|参考图|立绘|原画|图)/.test(msg);
  if (/视频/.test(msg) && !noun) return false;
  return verb && noun;
}

function isTurnaroundRequest(msg: string): boolean {
  return /(三视图|四视图|设定图|角色设定|turnaround)/i.test(msg);
}

// 把用户原话扩写成英文生图提示词；推理失败时用本地兜底提示词，绝不因此放弃生成。
// 三视图时：扩写只负责角色外观，版式段一律由 enforceTurnaroundTemplate 在
// 返回前逐字注入最终提示词（扩写模型写没写、写成什么样都不影响版式段在场）。
// state 给定时把当前项目主体/角色设定带入扩写，用户省略主语时继承名单设定。
async function expandImagePrompt(
  ctx: Ctx,
  message: string,
  state?: SessionProjectState,
  sharedCoreEnabled = false,
): Promise<{ title: string; prompt: string }> {
  const coreHint = sharedCoreEnabled ? `\n${SHARED_VISUAL_CORE_IMAGE_HINT}` : "";
  const turnaround = isTurnaroundRequest(message);
  const fallbackTitle = message.replace(/^(帮我|请)?(生成|画|绘制|做|制作|创建)/, "").replace(/^[一个张幅]+/, "").trim().slice(0, 24) || "图片";
  const fallbackPrompt = turnaround
    ? `One wide picture of the character described in this request, shown four times side by side: "${message}". Style follows the character described in the request (anime or photorealistic as described; if unspecified, infer from the character description).`
    : `A detailed, high-quality image based on this request: "${message}". Clear main subject, coherent composition, rich detail, no text, no watermark.`;
  const matchedChar = state?.characters.find((c) => c.name && message.includes(c.name));
  const stateHint = state && (state.subjectKind || matchedChar)
    ? `\n当前项目状态：主体类型=${state.subjectKind || "未定"}${state.theme ? `，主题=${state.theme}` : ""}${matchedChar ? `；本次要画的角色是名单里的「${matchedChar.name}」${matchedChar.species ? `（${matchedChar.species}）` : ""}，设定：${matchedChar.description || "按名称与物种画"}。prompt 必须严格按这份设定画，主体类型与项目一致（主体是宠物就画宠物，绝不画成人类）` : "；扩写必须继承这个主体类型，不要把宠物写成人类、也不要把人物写成宠物"}。`
    : "";
  // 文本分类选了 API：提示词扩写走 API 文本模型，失败如实抛错不回退 Muse
  const textRoute = await resolveRoute(ctx, "text");
  if (textRoute.kind === "api") {
    const text = await providerTextComplete(ctx, textRoute,
      `用户对视频画布 Agent 说：「${message}」${stateHint}${coreHint}\n把这条生图需求扩写成 JSON，只输出 JSON 对象 {"title":"简短中文标题，10字内","prompt":"详细英文生图提示词：分层写清主体外观细节、服装/材质、场景、光线方向与氛围、构图/景别、风格、细节与画质词，避免同义词堆砌；结尾带 no text, no watermark（用户明确要画面文字时除外，文字内容逐字写清）"}。${turnaround ? "这是角色三视图/设定图需求：prompt 只写角色外观与风格，版式由系统另行注入。" : ""}`,
      { usageLabel: `生图提示词扩写：${message.slice(0, 30)}` });
    const parsed = parseJsonLoose(text);
    const prompt = typeof parsed?.prompt === "string" ? parsed.prompt.trim() : "";
    if (prompt.length < 20) throw new Error(`文本模型（${textRoute.label}）扩写返回格式异常，没有可用的 prompt，未改走 Muse`);
    const base = prompt.slice(0, 2000);
    return {
      title: (typeof parsed?.title === "string" ? parsed.title.trim().slice(0, 30) : "") || fallbackTitle,
      prompt: turnaround ? enforceTurnaroundTemplate(base, state?.subjectKind) : base,
    };
  }
  try {
    const out = await ctx.inference.complete(
      `用户对视频画布 Agent 说：「${message}」${stateHint}${coreHint}\n把这条生图需求扩写成：title（简短中文标题，概括画面主体，10 字内）和 prompt（详细英文生图提示词：主体外观细节、服装、场景、光线、构图、风格、画质词，结尾带 no text, no watermark）。${turnaround ? "这是角色三视图/设定图需求：prompt 只写角色外观与风格，版式由系统另行注入，不要在 prompt 里改写或省略系统版式段。" : ""}`,
      {
        schema: z.object({ title: z.string(), prompt: z.string() }),
        system: "你只做生图提示词扩写，不解释、不闲聊。",
        timeout_secs: 45,
      },
    );
    const prompt = out.prompt.trim();
    if (prompt.length >= 20) {
      const base = prompt.slice(0, 2000);
      return {
        title: out.title.trim().slice(0, 30) || fallbackTitle,
        prompt: turnaround ? enforceTurnaroundTemplate(base, state?.subjectKind) : base,
      };
    }
  } catch {
    /* 推理失败用兜底提示词继续生成 */
  }
  return {
    title: fallbackTitle,
    prompt: turnaround ? enforceTurnaroundTemplate(fallbackPrompt, state?.subjectKind) : fallbackPrompt,
  };
}

// 直达生成：建图片节点 → 真实生图 → 成功/失败都写入节点状态与对话，返回 reply
async function runDirectImageGeneration(
  ctx: Ctx,
  args: { message: string; sessionId: string; sharedCoreEnabled?: boolean },
  projectId: number,
  canvas: CanvasData,
): Promise<{ reply: string }> {
  const db = ctx.db<typeof schema>();
  const sessionState = getSessionState(canvas, args.sessionId);
  const { title, prompt } = await expandImagePrompt(ctx, args.message, sessionState, args.sharedCoreEnabled ?? false);
  // 直达链同样先查重：同名/同角色资产已存在就复用——已有图直接引用，
  // 只有占位节点时把生成补到原节点上，不再新建第二个同名资产。
  const redoIntent = /(重新生成|重新做|重做|换一版|再做一版|新版本|另做一版)/.test(args.message);
  const existing = redoIntent ? null : findReusableNode(canvas, "image", title, {});
  if (existing) {
    await db.insert(schema.chatMessages).values([
      { role: "user", content: args.message, sessionId: args.sessionId },
    ]);
    await logUsage(ctx, "agent", `Agent 直达生图（复用已有）：${args.message.slice(0, 40)}`, COSTS.agent);
    if (existing.blobKey) {
      const reply = `《${existing.title}》已经在画布上了，这次没有重复生成。点图片节点可以查看、下载，或从节点右侧「+」拖线继续图生视频、作参考生成；想换一版的话说「重新做一版」我再新建。`;
      await db.insert(schema.chatMessages).values([
        { role: "assistant", content: reply, sessionId: args.sessionId },
      ]);
      ctx.invalidateQueries();
      return { reply };
    }
    // 渠道按图片分类路由（节点覆盖优先），API 失败不改走 Muse
    const r = await generateImageRouted(ctx, {
      nodeId: existing.id, prompt: existing.prompt || prompt,
      orientation: "landscape", refImages: [],
    });
    if (!r.pending) await scheduleBalanceRefresh(ctx, r.ok ? "Agent 对话生图完成" : "Agent 对话生图失败");
    const reply = r.ok
      ? r.pending
        ? `已在原节点《${existing.title}》上提交生成（${r.genInfo ?? "第三方生成中"}），完成后自动落到节点，没有新建重复节点。`
        : `已在原节点《${existing.title}》上完成生成（没有新建重复节点），点图片节点可以查看、下载，或拖线继续生成视频。`
      : `这次生图失败了：${(r.error ?? "生图失败").slice(0, 200)}。失败标在原节点《${existing.title}》上，可以点节点里的重新生成（或改用 Muse 原生重试），或点下方「重试上一条」。`;
    await db.insert(schema.chatMessages).values([
      { role: "assistant", content: reply, sessionId: args.sessionId },
    ]);
    ctx.invalidateQueries();
    return { reply };
  }
  const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const node: CanvasNode = {
    id: uid("n"),
    type: "image",
    x: canvas.nodes.length ? maxX + 80 : 80,
    y: 80,
    w: 320,
    title,
    prompt,
    status: "generating",
    genStage: "queued",
    genStageAt: Date.now(),
    genStartedAt: Date.now(),
    ratio: "landscape",
    camera: "无",
    duration: DEFAULT_VIDEO_SECONDS,
  };
  canvas.nodes.push(node);
  await writeCanvas(ctx, projectId, canvas);
  await db.insert(schema.chatMessages).values([
    { role: "user", content: args.message, sessionId: args.sessionId },
  ]);
  await logUsage(ctx, "agent", `Agent 直达生图：${args.message.slice(0, 40)}`, COSTS.agent);
  const r = await generateImageRouted(ctx, {
    nodeId: node.id, prompt, orientation: "landscape", refImages: [],
  });
  if (!r.pending) await scheduleBalanceRefresh(ctx, r.ok ? "Agent 对话生图完成" : "Agent 对话生图失败");
  if (r.ok && !r.pending) {
    await mutateCanvas(ctx, (c) => {
      const st = getSessionState(c, args.sessionId);
      if (st) { linkStateAssets(c, st); st.updatedAt = Date.now(); }
    });
  }
  const reply = r.ok
    ? r.pending
      ? `已新建图片节点《${title}》并提交生成（${r.genInfo ?? "第三方生成中"}），完成后自动落到节点。`
      : `已生成《${title}》并放到画布上了${isTurnaroundRequest(args.message) ? "（三视图四联版式：左侧大近景 + 正面、侧面、背面全身，同一角色；实际传入的生图提示词已逐字包含版式模板，节点 genInfo 里可核对）" : ""}。点图片节点可以查看、下载，或从节点右侧「+」拖线继续图生视频、作参考生成。`
    : `这次生图失败了：${(r.error ?? "生图失败").slice(0, 200)}。图片节点《${title}》已建在画布上并标出了错误，你可以点节点里的重新生成（或改用 Muse 原生重试），或点下方「重试上一条」再发一次。`;
  await db.insert(schema.chatMessages).values([
    { role: "assistant", content: reply, sessionId: args.sessionId },
  ]);
  ctx.invalidateQueries();
  return { reply };
}

/* ============ 按角色名单补齐全部资产（确定性链） ============
   用户说「要生成所有的动物，只有一个吗」时，旧行为只补 1–2 张就让用户反复
   说「继续」。现在：读会话项目状态的角色名单，逐个核对已有资产（必须有
   对应具体角色名的成片，泛用图不算），缺几个就在本轮逐张顺序生成几个，
   每张落画布后立即回写状态，最后一并汇报进度；失败的点名说明，不冒充完成。 */
async function runAllCharacterAssets(
  ctx: Ctx,
  args: { message: string; sessionId: string },
  projectId: number,
  canvas: CanvasData,
): Promise<{ reply: string } | null> {
  const st = getSessionState(canvas, args.sessionId);
  if (!st || !st.characters.length) return null;
  const db = ctx.db<typeof schema>();
  const total = st.characters.length;
  const missing = missingStateCharacters(canvas, st);
  const haveCount = total - missing.length;
  await db.insert(schema.chatMessages).values([
    { role: "user", content: args.message, sessionId: args.sessionId },
  ]);
  await logUsage(ctx, "agent", `Agent 按名单补齐资产：缺 ${missing.length}/${total}`, COSTS.agent);
  if (!missing.length) {
    const reply = `按当前剧本的角色名单核对过了：${total} 个角色（${st.characters.map((c) => c.name).join("、")}）都已经有各自的资产图了，这次没有重复生成。点对应的图片节点可以查看、下载或拖线继续生成视频。`;
    await db.insert(schema.chatMessages).values([
      { role: "assistant", content: reply, sessionId: args.sessionId },
    ]);
    ctx.invalidateQueries();
    return { reply };
  }
  const isPet = /宠物|动物/.test(st.subjectKind);
  const assetsBatchId = uid("batch");
  const doneNames: string[] = [];
  const pendingNames: string[] = [];
  const failedNames: string[] = [];
  let cursorX = canvas.nodes.length ? canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0) + 80 : 80;
  let cursorY = 80;
  for (const ch of missing.slice(0, 10)) {
    const title = `${ch.name}三视图`;
    const existingNode = ch.assetNodeId ? canvas.nodes.find((n) => n.id === ch.assetNodeId) : undefined;
    const node: CanvasNode = existingNode ?? {
      id: uid("n"),
      type: "image",
      x: cursorX,
      y: cursorY,
      w: 320,
      title,
      status: "generating",
      genStage: "queued",
      genStageAt: Date.now(),
      genStartedAt: Date.now(),
      ratio: "landscape",
      camera: "无",
      duration: DEFAULT_VIDEO_SECONDS,
    };
    if (!existingNode) {
      canvas.nodes.push(node);
      cursorY += 440;
      if (cursorY > 960) { cursorY = 80; cursorX += 400; }
    } else {
      node.status = "generating";
      node.genStage = "queued";
      node.genStageAt = Date.now();
      node.genStartedAt = Date.now();
      node.error = undefined;
      node.errorAt = undefined;
    }
    const subjectLine = `A wide picture of ${ch.name}${ch.species ? `, a ${ch.species}` : ""}${isPet ? " (a pet animal character, not a human)" : ""}. ${ch.description || ""}`.trim();
    const prompt = enforceTurnaroundTemplate(
      `${subjectLine} Style follows the project theme${st.theme ? ` (${st.theme})` : ""}; consistent character design, no text, no watermark.`,
      st.subjectKind,
    );
    node.prompt = prompt;
    node.genInfo = "三视图版式模板已逐字注入实际生成提示词（左侧约1/3宽大近景+正面/侧面/背面全身）；按角色名单补齐生成";
    await writeCanvas(ctx, projectId, canvas);
    // 渠道按图片分类路由逐张生成；结果已落服务端画布，本地副本同步回来
    // 再写，避免旧副本覆盖刚生成的结果。
    const r = await generateImageRouted(ctx, {
      nodeId: node.id, prompt, orientation: "landscape", refImages: [],
      batchId: assetsBatchId,
    });
    const freshNode = parseCanvas((await loadProject(ctx)).canvasJson).nodes.find((n) => n.id === node.id);
    if (freshNode) Object.assign(node, freshNode);
    if (r.ok && !r.pending) {
      ch.assetNodeId = node.id;
      ch.assetTitle = node.title;
      st.stage = "资产";
      st.updatedAt = Date.now();
      doneNames.push(ch.name);
    } else if (r.ok && r.pending) {
      ch.assetNodeId = node.id;
      ch.assetTitle = node.title;
      pendingNames.push(ch.name);
    } else {
      failedNames.push(`${ch.name}（${(r.error ?? "生图失败").slice(0, 80)}）`);
    }
    // 每张生成完立即落库：中途失败/超时也不丢已完成的进度与状态
    await writeCanvas(ctx, projectId, canvas);
  }
  const reply = [
    `按角色名单（共 ${total} 个角色）核对：之前已有 ${haveCount} 个，本轮补生成 ${doneNames.length} 个${doneNames.length ? `：${doneNames.map((n) => `《${n}三视图》`).join("、")}` : ""}，都已落到画布上，每张都是左侧大近景 + 正面、侧面、背面全身的四联三视图（实际提示词含版式模板，可在节点 genInfo 核对）。`,
    pendingNames.length ? `有 ${pendingNames.length} 个已提交第三方生成中（${pendingNames.join("、")}），完成后自动落到节点。` : "",
    failedNames.length ? `有 ${failedNames.length} 个没生成成功：${failedNames.join("；")}。失败节点已在画布上标出错误，说「继续」我只补这几个，不重做已完成的。` : "",
    missing.length > 10 ? `名单里还有 ${missing.length - 10} 个没排上（单轮上限 10 张），说「继续」我接着补齐。` : "",
    !failedNames.length && !pendingNames.length && missing.length <= 10 ? `现在 ${total} 个角色的资产已经齐了。` : "",
  ].filter(Boolean).join("\n");
  await db.insert(schema.chatMessages).values([
    { role: "assistant", content: reply, sessionId: args.sessionId },
  ]);
  // 本轮整批补齐终结（无第三方待完成）才刷一次；有 pending 时由
  // pollPendingApiJobs 在整批最后一个任务终结时触发。
  if (!pendingNames.length) {
    await scheduleBalanceRefresh(ctx, failedNames.length ? "Agent 补齐资产部分失败" : "Agent 补齐资产完成");
  }
  ctx.invalidateQueries();
  return { reply };
}

/* ============ 生图落节点（generateImage action 与 Agent @ 引用生图链共用） ============
   参考图真实参与：原生生图只接受文本，参考图先经视觉模型逐张分析，描述按
   @ 编号对应关系并入最终提示词；参考图字节首选服务端原图（resolveRefImageJpeg）。 */
async function generateImageIntoNode(
  ctx: Ctx,
  nodeId: string,
  prompt: string,
  opts: {
    promptDisplay?: string;
    orientation: "landscape" | "portrait" | "square";
    refImages: { nodeId: string; title: string; label: string; dataBase64: string }[];
  },
): Promise<{ ok: boolean; error?: string; genInfo?: string }> {
  const project = await loadProject(ctx);
  const canvas0 = parseCanvas(project.canvasJson);
  // 三视图硬约束在这一层兜底：节点是三视图/设定图类时，最终提示词逐字注入
  // 统一版式模板（节点面板重生成、@ 引用生图、规划链带参考生图都经这里）。
  const targetNode0 = canvas0.nodes.find((n) => n.id === nodeId);
  const turnaroundNode = targetNode0 ? isTurnaroundLike(targetNode0.title, prompt) : false;
  const effectivePrompt = turnaroundNode ? enforceTurnaroundTemplate(prompt) : prompt;
  await mutateCanvas(ctx, (canvas) => {
    const node = canvas.nodes.find((n) => n.id === nodeId);
    if (node) {
      markNodeGenerating(node, "image");
      node.prompt = (opts.promptDisplay ?? effectivePrompt).slice(0, 4000);
    }
  });
  try {
    let finalPrompt = effectivePrompt;
    let genInfo: string | undefined;
    if (opts.refImages.length) {
      // 参考图先统一转码为已校验的基线 JPEG 再喂视觉模型：字节与声明的
      // mimeType 不一致会被解码端拒绝（见 .4 轮定位）。
      const normalizedRefs: { title: string; label: string; dataBase64: string }[] = [];
      for (const ref of opts.refImages) {
        try {
          const refNode = canvas0.nodes.find((n) => n.id === ref.nodeId);
          const resolved = await resolveRefImageJpeg(ctx, refNode, ref.dataBase64);
          if (resolved.fromBlob) {
            normalizedRefs.push({ title: ref.title, label: ref.label, dataBase64: resolved.dataBase64 });
          } else {
            const n = await ctx.executePrivileged(privilegedContracts.normalizeImage, {
              spaceDir: ctx.spaceDir,
              dataBase64: resolved.dataBase64,
            });
            normalizedRefs.push({ title: ref.title, label: ref.label, dataBase64: n.dataBase64 });
          }
        } catch (e) {
          throw new Error(`参考图《${ref.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。请重新生成或更换这张图后再试（这不是提示词的问题）`);
        }
      }
      // 参考图视觉分析属文本分类：选了 API 文本模型（需支持视觉）就走它，
      // 失败如实报错停在本节点，不悄悄改走 Muse 视觉。
      const textRoute = await resolveRoute(ctx, "text");
      let descriptions: string[];
      if (textRoute.kind === "api") {
        const text = await providerTextComplete(ctx, textRoute,
          `逐张分析随附的 ${normalizedRefs.length} 张参考图（顺序：${normalizedRefs.map((r, i) => `图${i + 1}=《${r.title}》`).join("、")}），按顺序为每张图输出一段英文画面描述（主体外观、服装/道具、场景、构图、光线、风格），每张一段、用空行分隔，与输入一一对应，不要合并、不要解释过程。`,
          {
            refImageDataUris: normalizedRefs.map((r) => `data:image/jpeg;base64,${r.dataBase64}`),
            usageLabel: `参考图视觉分析 x${normalizedRefs.length}`,
          });
        descriptions = text.split(/\n\s*\n/).map((d) => d.trim()).filter(Boolean);
        if (!descriptions.length) throw new Error(`文本模型（${textRoute.label}）视觉分析返回为空，未改走 Muse`);
      } else {
        const vision = await ctx.inference.complete(
          "逐张分析这些参考图，按输入顺序为每张图输出一段英文画面描述（主体外观、服装/道具、场景、构图、光线、风格），每张一段，与输入一一对应，不要合并、不要解释过程。",
          {
            schema: z.object({ descriptions: z.array(z.string().max(1200)).min(1) }),
            images: normalizedRefs.map((ref, i) => ({
              dataBase64: ref.dataBase64,
              mimeType: "image/jpeg" as const,
              filename: `${ref.title}.jpg`,
              caption: `参考图${i + 1}（@${ref.label}《${ref.title}》）`,
            })),
            timeout_secs: 120,
          },
        );
        descriptions = vision.descriptions;
      }
      const lines = opts.refImages.map((ref, i) => {
        const desc = (descriptions[i] ?? descriptions[0] ?? "").trim();
        return `Reference image ${i + 1} (@${ref.label} "${ref.title}"): ${desc}`;
      });
      finalPrompt = [effectivePrompt, ...lines].join("\n").slice(0, 6000);
      genInfo = `@参考已按编号参与生成：${opts.refImages.map((r, i) => `参考图${i + 1}=@${r.label}《${r.title}》`).join("、")}（原生生图为文本驱动，参考图经视觉分析后以描述形式并入提示词）`;
    }
    if (turnaroundNode) {
      genInfo = `${genInfo ? `${genInfo}；` : ""}三视图版式模板已逐字注入实际生成提示词（左侧约1/3宽大近景+正面/侧面/背面全身）`;
    }
    const media = await ctx.tool.generate_media(finalPrompt, { orientation: opts.orientation });
    await mutateCanvas(ctx, (canvas) => {
      const node = canvas.nodes.find((n) => n.id === nodeId);
      if (node) {
        node.blobKey = media.blobKey;
        node.url = media.url;
        node.contentType = media.contentType;
        node.posterBlobKey = undefined;
        node.posterUrl = undefined;
        if (genInfo) node.genInfo = genInfo.slice(0, 600);
        markNodeDone(node, "Muse 原生生图");
      }
    });
    await logUsage(ctx, "image", `生图：${prompt.slice(0, 40)}`, COSTS.image);
    ctx.invalidateQueries();
    return { ok: true, genInfo };
  } catch (e) {
    const message = e instanceof Error ? e.message : "生图失败";
    await mutateCanvas(ctx, (canvas) => {
      const node = canvas.nodes.find((n) => n.id === nodeId);
      if (node) markNodeError(node, message.slice(0, 300));
    });
    return { ok: false, error: message };
  }
}

/* ================= Agent 输入框 @ 引用：解析、意图与确定性生成链 =================
   背景：用户在 Agent 输入框 @《奥特曼三视图》 @《怪兽三视图》要求生成打架视频，
   旧链路把引用标题里的「三视图」当成生图意图，重新生成了一张三视图图，
   既没生成视频、被 @ 的节点也没连线到新节点。现在：
   - @《标题》是参考输入：优先按客户端选择器绑定的节点 id 解析（同名靠 id
     区分），其次按标题精确匹配；解析不到在对话里明确提示，不装作引用了。
   - 意图识别在剥离 @ 标记后的文本上做：引用标题里的关键词（「三视图」等）
     不能劫持意图；含 @引用 + 生成…视频 → 视频链，+ 生图 → 生图链。
   - 新节点建好后，所有被 @ 节点自动连线（上游→新节点）作参考输入；
     生成时图片按 @ 顺序作真实参考图传入（服务端原图通道），@视频抽关键
     帧、@音频仅文字说明、@文本拼入上下文，与节点面板的 @ 规则一致。 */

type AgentMentionKind = "image" | "video" | "audio" | "text";
type AgentMention = { node: CanvasNode; kind: AgentMentionKind };

function agentMentionKind(node: CanvasNode): AgentMentionKind | null {
  if (node.type === "image" || node.type === "subject" || node.type === "panorama") return "image";
  if (node.type === "video") return "video";
  if (node.type === "audio") return "audio";
  if (node.type === "text" || node.type === "note" || node.type === "timeline" || node.type === "director") return "text";
  return null;
}

function resolveAgentMentions(
  canvas: CanvasData,
  message: string,
  bindings: { id: string; title: string }[],
): { mentions: AgentMention[]; unresolved: string[] } {
  const titles: string[] = [];
  for (const m of message.matchAll(/@《([^》]{1,120})》/g)) titles.push((m[1] ?? "").trim());
  const usedBindings = new Set<string>();
  const usedNodes = new Set<string>();
  const mentions: AgentMention[] = [];
  const unresolved: string[] = [];
  for (const title of titles) {
    if (!title) continue;
    let node: CanvasNode | undefined;
    const binding = bindings.find((b) => b.title === title && !usedBindings.has(b.id));
    if (binding) {
      usedBindings.add(binding.id);
      node = canvas.nodes.find((n) => n.id === binding.id);
    }
    if (!node) {
      node =
        canvas.nodes.find((n) => n.title === title && !usedNodes.has(n.id)) ??
        canvas.nodes.find((n) => n.title === title);
    }
    const kind = node ? agentMentionKind(node) : null;
    if (!node || !kind) {
      if (!unresolved.includes(title)) unresolved.push(title);
      continue;
    }
    if (usedNodes.has(node.id)) continue;
    usedNodes.add(node.id);
    mentions.push({ node, kind });
  }
  return { mentions, unresolved };
}

function stripMentionTokens(msg: string): string {
  return msg.replace(/@《[^》]{1,120}》/g, " ").replace(/\s+/g, " ").trim();
}

// 生视频意图（在剥离 @ 标记后的文本上判断，引用标题不参与）
function detectVideoGenIntent(msg: string): boolean {
  if (/(找|搜|搜索|查找|检索|下载)/.test(msg)) return false;
  return /(生成|做|制作|创建|拍|出)/.test(msg) && /视频/.test(msg);
}

// 长视频意图：总时长超过单条上限（约 30 秒）、需要多片段拼接成片的
// 需求，自动激活 video-long-form 长视频 Skill（用户也可手动勾选）。
// 30 秒内默认一段直出、不进长视频链（用户明确要求拆段拼接除外）；
// >30 秒才分段，每段 ≤30 秒（60 秒=2 段、90 秒=3 段），每条用户消息
// 最多 6 条（单批约 180 秒），超过必须分批、等用户说「继续」。
function parseDurationSeconds(msg: string): number | null {
  const cn: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  if (/半分钟/.test(msg)) return 30;
  let m = msg.match(/(\d+)\s*分钟/);
  if (m) return Number(m[1]) * 60;
  m = msg.match(/([一二两三四五六七八九十])\s*分钟/);
  if (m) return (cn[m[1] ?? "一"] ?? 1) * 60;
  m = msg.match(/(\d+)\s*秒/);
  if (m) return Number(m[1]);
  return null;
}

function detectLongVideoIntent(msg: string): { active: boolean; totalSeconds: number | null; clips: number; batches: number; explicitSplit: boolean} {
  const createVerb = /(做|生成|拍|制作|来一|搞一|整一)/.test(msg);
  const secs = parseDurationSeconds(msg);
  const keyword = /(长视频|长片|多片段|分段生成|拼接成片|拼成完整视频|多幕)/.test(msg);
  // 用户明确要求拆段拼接（如「30 秒拆 3 段拼」）时尊重其拆法；
  // 只说「30 秒长视频」不算拆段，30 秒内仍一段直出。
  const explicitSplit = /(拆(成)?\s*[一二两三四五六七八九十\d]+\s*段|分段生成|多片段|逐段生成|拼接成片|拼成完整视频)/.test(msg);
  const longByDuration = secs !== null && secs > SINGLE_CLIP_MAX_SECONDS && /(视频|短片|片子)/.test(msg) && createVerb;
  const active = longByDuration
    || (keyword && createVerb && (secs === null || secs > SINGLE_CLIP_MAX_SECONDS || explicitSplit));
  const totalSeconds = active ? secs : null;
  const splitCountMatch = msg.match(/拆(?:成)?\s*([一二两三四五六七八九十]|\d+)\s*段/);
  const cnNum: Record<string, number> = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9, 十: 10 };
  const explicitClips = splitCountMatch
    ? (cnNum[splitCountMatch[1] ?? ""] ?? Number(splitCountMatch[1]) ?? 0)
    : 0;
  const clips = explicitClips > 1
    ? explicitClips
    : totalSeconds ? Math.ceil(totalSeconds / SINGLE_CLIP_MAX_SECONDS) : 0;
  const batches = clips ? Math.ceil(clips / MAX_SEGMENTS_PER_BATCH) : 0;
  return { active, totalSeconds, clips, batches, explicitSplit };
}

// 长视频 Skill 激活时确定性拼到回执最前面的说明：限制与批次换算不依赖
// 规划模型是否记得写，保证用户第一眼看到口径与本批范围。
function longVideoHeader(
  lv: { totalSeconds: number | null; clips: number; batches: number },
  mode: LongVideoMode = "storyboard",
  modeExplicit = false,
): string {
  const math = lv.totalSeconds
    ? `你的需求约 ${lv.totalSeconds} 秒 → ${lv.clips} 条片段（每条最长约 30 秒${lv.clips > 1 ? `，如 ${lv.totalSeconds} 秒按 ${Array.from({ length: lv.clips }, (_, i) => Math.min(SINGLE_CLIP_MAX_SECONDS, lv.totalSeconds! - i * SINGLE_CLIP_MAX_SECONDS)).join("+")} 秒拆` : ""}），分 ${lv.batches} 批（每批最多 6 条、约 180 秒）`
    : "你的需求属于多片段长视频，开工前先换算总时长→条数/批次（每条最长约 30 秒）";
  const tail = lv.batches > 1
    ? "本批片段生成并合成后，等你说「继续」再做下一批；全部批次完成后再合成总片。"
    : "本批片段全部生成后自动按顺序合成一个完整视频节点。";
  const modeText = mode === "continuous"
    ? "本次用【连贯模式】（一镜到底式）：只预生成第 1 段首帧，后续段不预生成首帧，每段完成后抽真实末帧作下一段首帧/强参考接力，提示词承接上一段末尾动作/机位/光线、只写新增变化；合成剪冻结头帧+硬切+一次转码并报逐接缝帧差。适合单场景连续动作；换场景/大跳切不如分镜模式稳。"
    : `本次用【分镜模式】${modeExplicit ? "" : "（未说明模式时默认，可说「连贯/一镜到底/不要分镜」切换）"}：每段独立首帧图、切镜衔接，适合多场景/剧情短片。`;
  return `已调用长视频生成 Skill（video-long-form · 长视频生成）。硬限制先说明：新模型单条视频一次可生成约 30 秒，30 秒内默认一段直出不拆段；总时长超过 30 秒才分段、每段最长约 30 秒，每条用户消息最多生成 6 条视频，不能用后台/定时绕过。${math}。${modeText}生成顺序严格串行：全部角色三视图成功 → 首帧图（带三视图参考）→ 逐段视频（每段提示词按本段时长写起承转合时间轴节拍）→ 合成；三视图或首帧失败会暂停后续并说明，不抢跑。${tail}`;
}

// 把用户的视频需求改写成中文视频提示词；推理失败用确定性兜底，绝不因此放弃生成
async function expandVideoPrompt(
  ctx: Ctx,
  intentText: string,
  mentions: AgentMention[],
  sharedCoreEnabled = false,
): Promise<{ title: string; prompt: string }> {
  const coreHint = sharedCoreEnabled ? `\n${SHARED_VISUAL_CORE_VIDEO_HINT}` : "";
  const subjects = mentions
    .filter((m) => m.kind === "image" || m.kind === "video")
    .map((m) => m.node.title)
    .join(" 与 ");
  const fallbackTitle = (
    intentText
      .replace(/生成|制作|创建/g, " ")
      .replace(/他们|它们/g, subjects || "参考主体")
      .replace(/的视频|视频/g, "")
      .replace(/\s+/g, " ")
      .trim() || `${subjects} 动起来`
  ).slice(0, 24);
  const fallbackPrompt = intentText.replace(/他们|它们/g, subjects || "参考主体");
  const wantSeconds = Math.min(SINGLE_CLIP_MAX_SECONDS, parseDurationSeconds(intentText) ?? DEFAULT_VIDEO_SECONDS);
  const beatSpec = `这是一条约 ${wantSeconds} 秒的单段视频（一段直出、不拆段），prompt 必须按时间轴节拍写：${clipBeatTimeline(wantSeconds)}；每个节拍写清主体动作起止、镜头运动（推/拉/摇/跟/固定）与光线氛围，节拍间动作方向连续、人物锁定不变`;
  const textRoute = await resolveRoute(ctx, "text");
  if (textRoute.kind === "api") {
    const text = await providerTextComplete(ctx, textRoute,
      `用户对视频画布 Agent 说：「${intentText}」，其中 @ 引用的参考节点是：${mentions.map((m) => `《${m.node.title}》`).join("、") || "无"}。${coreHint}\n把需求改写成 JSON，只输出 JSON 对象 {"title":"简短中文标题，16字内","prompt":"详细中文视频提示词：主体必须用参考节点的标题点名、动作起止状态、场景、运镜、氛围与节奏；${beatSpec}；严格按用户描述，不要编造新角色或新情节"}。`,
      { usageLabel: `视频提示词扩写：${intentText.slice(0, 30)}` });
    const parsed = parseJsonLoose(text);
    const prompt = typeof parsed?.prompt === "string" ? parsed.prompt.trim() : "";
    if (prompt.length < 10) throw new Error(`文本模型（${textRoute.label}）扩写返回格式异常，没有可用的 prompt，未改走 Muse`);
    return {
      title: (typeof parsed?.title === "string" ? parsed.title.trim().slice(0, 30) : "") || fallbackTitle,
      prompt: prompt.slice(0, 2000),
    };
  }
  try {
    const out = await ctx.inference.complete(
      `用户对视频画布 Agent 说：「${intentText}」，其中 @ 引用的参考节点是：${mentions.map((m) => `《${m.node.title}》`).join("、") || "无"}。${coreHint}\n把需求改写成：title（简短中文标题，用参考主体的名字命名，16 字内）和 prompt（详细中文视频提示词：主体必须用参考节点的标题点名、动作起止状态、场景、运镜、氛围与节奏；${beatSpec}；严格按用户描述，不要编造用户没提的新角色或新情节）。`,
      {
        schema: z.object({ title: z.string(), prompt: z.string() }),
        system: "你只做视频提示词改写，不解释、不闲聊。",
        timeout_secs: 45,
      },
    );
    const prompt = out.prompt.trim();
    if (prompt.length >= 10) {
      return { title: out.title.trim().slice(0, 30) || fallbackTitle, prompt: prompt.slice(0, 2000) };
    }
  } catch {
    /* 推理失败用兜底提示词继续生成 */
  }
  return { title: fallbackTitle, prompt: fallbackPrompt };
}

// 参考图落盘准备（Agent 链专用）：服务端原图直读 → 转码校验 → VideoRefFrame。
// 发起前等待并校验可读：图片刚生成完时，节点 blobKey 已登记、画布上也
// 能显示，但服务端原图对象同步到 privileged 通道可读位置可能滞后
// （2026-12-16《她的一天》两张参考图同时读不到的实证）。单次读不到
// 不许判死：按 2/4/8/15 秒退避重试读取+转码校验，全部尝试失败才点名
// 报错，并附资产注册表状态供定位是「未登记」还是「对象未同步」。
const REF_READ_RETRY_DELAYS_MS = [2000, 4000, 8000, 15000];
const sleepMs = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

async function prepareSpawnRefs(
  ctx: Ctx,
  targetNodeId: string,
  items: { node: CanvasNode; role: "first" | "last" | "ref" }[],
): Promise<{ refs: VideoRefFrame[]; error?: string }> {
  const refs: VideoRefFrame[] = [];
  for (const [i, item] of items.entries()) {
    let lastError: unknown = null;
    let prepared: VideoRefFrame | null = null;
    for (let attempt = 0; attempt <= REF_READ_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) await sleepMs(REF_READ_RETRY_DELAYS_MS[attempt - 1] ?? 15000);
      try {
        const resolved = await resolveRefImageJpeg(ctx, item.node, "");
        prepared = await materializeRefBlob(
          ctx, targetNodeId, `mref${i}-${attempt}`, item.role, item.node.title, resolved.dataBase64,
        );
        break;
      } catch (e) {
        lastError = e;
      }
    }
    if (!prepared) {
      let registryNote = "";
      if (item.node.blobKey) {
        try {
          const head = await ctx.blobs.head(item.node.blobKey);
          registryNote = head ? "；资产注册表里有这张图，属原图对象同步/读取通道滞后" : "；资产注册表里也没有这张图";
        } catch { /* 注册表查询失败不掩盖原始错误 */ }
      }
      return {
        refs,
        error: `参考图《${item.node.title}》无法使用：${lastError instanceof Error ? lastError.message : "图片校验失败"}（已退避重试 ${REF_READ_RETRY_DELAYS_MS.length} 次${registryNote}）`,
      };
    }
    refs.push(prepared);
  }
  return { refs };
}

// @视频 抽关键帧：服务端从视频资产抽帧存成图片节点（视频→关键帧→新节点），
// 关键帧作为参考图真实传入；抽帧失败返回 null 并由调用方在回执里说明。
async function extractMentionKeyframeNode(
  ctx: Ctx,
  canvas: CanvasData,
  videoNode: CanvasNode,
  targetNode: CanvasNode,
  yOffset: number,
): Promise<CanvasNode | null> {
  if (!videoNode.blobKey) return null;
  try {
    const frame = await ctx.executePrivileged(privilegedContracts.extractBlobVideoFrame, {
      spaceDir: ctx.spaceDir,
      blobKey: videoNode.blobKey,
    });
    const key = `uploads/${uid("f")}.jpg`;
    await ctx.blobs.put(key, base64ToBytes(frame.dataBase64), { contentType: "image/jpeg" });
    const url = await ctx.blobs.getUrl(key);
    const imgNode: CanvasNode = {
      id: uid("n"),
      type: "image",
      x: Math.max(40, Math.round(targetNode.x - 420)),
      y: Math.round(targetNode.y + yOffset),
      w: 320,
      title: `${videoNode.title} 关键帧`.slice(0, 40),
      status: "idle",
      ratio: "landscape",
      camera: "无",
      duration: DEFAULT_VIDEO_SECONDS,
      blobKey: key,
      url,
      contentType: "image/jpeg",
    };
    canvas.nodes.push(imgNode);
    canvas.edges.push({ id: uid("e"), from: videoNode.id, to: imgNode.id });
    canvas.edges.push({ id: uid("e"), from: imgNode.id, to: targetNode.id });
    return imgNode;
  } catch {
    return null;
  }
}

// @ 引用确定性生成链：建节点 → 被 @ 节点全部连线接入 → 按目标类型真实生成 → 回执说清
async function runMentionGeneration(
  ctx: Ctx,
  args: { message: string; sessionId: string; autoGenerate: boolean; sharedCoreEnabled?: boolean },
  projectId: number,
  canvas: CanvasData,
  mentions: AgentMention[],
  unresolved: string[],
  targetKind: "video" | "image",
  intentText: string,
): Promise<{ reply: string }> {
  const db = ctx.db<typeof schema>();
  const notes: string[] = [];
  const imageMentions = mentions.filter((m) => m.kind === "image");
  const videoMentions = mentions.filter((m) => m.kind === "video");
  const audioMentions = mentions.filter((m) => m.kind === "audio");
  const textMentions = mentions.filter((m) => m.kind === "text");

  let title: string;
  let basePrompt: string;
  if (targetKind === "video") {
    const exp = await expandVideoPrompt(ctx, intentText, mentions, args.sharedCoreEnabled ?? false);
    title = exp.title;
    basePrompt = exp.prompt;
  } else {
    const exp = await expandImagePrompt(ctx, intentText || args.message, getSessionState(canvas, args.sessionId), args.sharedCoreEnabled ?? false);
    title = exp.title;
    basePrompt = exp.prompt;
  }

  const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
  const node: CanvasNode = {
    id: uid("n"),
    type: targetKind,
    x: canvas.nodes.length ? maxX + 80 : 80,
    y: 80,
    w: 320,
    title,
    prompt: basePrompt,
    status: "idle",
    ratio: "landscape",
    camera: "无",
    duration: Math.min(SINGLE_CLIP_MAX_SECONDS, parseDurationSeconds(intentText) ?? DEFAULT_VIDEO_SECONDS),
  };
  canvas.nodes.push(node);
  // 连线关联：所有被 @ 的节点 → 新节点（上游作参考输入），顺序即 @ 顺序，
  // 客户端参考行按连线顺序编号，与 @ 顺序一致。
  const pushEdge = (from: string, to: string) => {
    if (from !== to && !canvas.edges.some((e) => e.from === from && e.to === to)) {
      canvas.edges.push({ id: uid("e"), from, to });
    }
  };
  for (const m of mentions) pushEdge(m.node.id, node.id);

  // @视频 先抽关键帧（关键帧节点连入新节点，作参考图传入）
  const keyframes = new Map<string, CanvasNode>();
  if (args.autoGenerate) {
    for (const [i, m] of videoMentions.entries()) {
      const kf = await extractMentionKeyframeNode(ctx, canvas, m.node, node, i * 300);
      if (kf) keyframes.set(m.node.id, kf);
      else notes.push(`《${m.node.title}》的关键帧没抽出来，这次没能把它作参考图（视频本身已连线到新节点）`);
    }
  } else if (videoMentions.length) {
    notes.push("未开启自动生成，@视频 未抽关键帧，生成时请在节点面板里处理");
  }

  await writeCanvas(ctx, projectId, canvas);
  await db.insert(schema.chatMessages).values([
    { role: "user", content: args.message, sessionId: args.sessionId },
  ]);
  await logUsage(ctx, "agent", `Agent @引用${targetKind === "video" ? "生视频" : "生图"}：${args.message.slice(0, 40)}`, COSTS.agent);

  const mentionList = mentions.map((m) => `《${m.node.title}》`).join("、");
  const unresolvedNote = unresolved.length
    ? `另外：你 @ 的${unresolved.map((t) => `《${t}》`).join("、")}在画布上没找到对应节点，这次没有作为参考——标题要和画布节点完全一致，或点输入框旁的 @ 从列表里选。`
    : "";
  const finish = async (reply: string) => {
    const full = [reply, ...notes, unresolvedNote].filter(Boolean).join("\n");
    await db.insert(schema.chatMessages).values([
      { role: "assistant", content: full, sessionId: args.sessionId },
    ]);
    ctx.invalidateQueries();
    return { reply: full };
  };

  if (!args.autoGenerate) {
    return finish(
      `已新建${targetKind === "video" ? "视频" : "图片"}节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入作参考输入。未开启「自动生成」，这次只建节点：点开节点确认提示词后点生成即可。`,
    );
  }

  if (targetKind === "video") {
    // 参考图传入顺序 = @ 顺序，全部只作参考图：@ 引用不自动指定首帧，
    // 首帧只能由用户之后在节点面板的下拉里手动选
    const passItems: { node: CanvasNode; role: "ref"; note: string }[] = [];
    imageMentions.forEach((m) => {
      if (!m.node.blobKey) {
        notes.push(`《${m.node.title}》还没有生成出图片，这次没能作参考图传入（已连线）`);
        return;
      }
      passItems.push({
        node: m.node,
        role: "ref",
        note: `《${m.node.title}》`,
      });
    });
    for (const m of videoMentions) {
      const kf = keyframes.get(m.node.id);
      if (kf) passItems.push({ node: kf, role: "ref", note: `《${m.node.title}》的关键帧（动作模仿为提示词约束，原生生成不能直接读取视频文件）` });
    }
    const capped = passItems.slice(0, 5);
    const lines = capped.map((p, i) => `参考图${i + 1} = ${p.note}`);
    for (const m of textMentions) {
      const content = (m.node.text || m.node.prompt || "").trim();
      if (content) lines.push(`参考文本 《${m.node.title}》：${content.slice(0, 500)}`);
    }
    for (const m of audioMentions) {
      lines.push(`《${m.node.title}》是音频参考，仅作文字说明${m.node.text ? `：${m.node.text.slice(0, 200)}` : "（该音频节点无文字说明）"}；原生生成不支持音频输入、音色克隆与对口型`);
    }
    const fullPrompt = lines.length ? `${basePrompt}\n\n【参考对应关系】\n${lines.join("\n")}` : basePrompt;
    const genInfo = [
      capped.length ? `由 Agent @ 引用生成：${capped.map((p, i) => `参考图${i + 1}=${p.note}`).join("、")}（已作为参考图真实传入，未设首帧）` : "由 Agent @ 引用生成：无可用参考图，按纯文本生成",
      "参考图来源：服务端原图（已转码校验）",
      `运镜 无 · 约 ${node.duration ?? DEFAULT_VIDEO_SECONDS} 秒（单段直出）`,
    ].join("；");
    const mentionAttempt = nextVideoAttempt(node);
    const prepared = await prepareSpawnRefs(ctx, node.id, capped.map((p) => ({ node: p.node, role: p.role })));
    if (prepared.error) {
      await mutateCanvas(ctx, (c) => {
        const target = c.nodes.find((n) => n.id === node.id);
        if (target) {
          target.status = "error";
          target.error = prepared.error?.slice(0, 300);
          target.errorAt = Date.now();
        }
      });
      await scheduleBalanceRefresh(ctx, "Agent 对话生视频失败");
      return finish(
        `已新建视频节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入，但参考图准备失败，没有发起生成：${prepared.error}。处理好那张图后，点开节点重新生成即可。`,
      );
    }
    // 渠道按视频分类路由：选了 API 就走 API，失败停在节点不改走 Muse
    const launched = await launchVideoRouted(ctx, {
      nodeId: node.id, prompt: fullPrompt, promptDisplay: basePrompt,
      camera: "无", duration: node.duration ?? DEFAULT_VIDEO_SECONDS,
      refImages: capped.map((p) => ({ nodeId: p.node.id, title: p.node.title, dataBase64: "" })),
      museRefs: prepared.refs, museGenInfo: genInfo, attempt: mentionAttempt,
    });
    if (!launched.ok) {
      await scheduleBalanceRefresh(ctx, "Agent 对话生视频失败");
      return finish(
        `已新建视频节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入，但视频生成失败（渠道 ${launched.routeLabel}）：${(launched.error ?? "视频任务启动失败").slice(0, 200)}。节点已在画布上标出错误，点开节点重新生成（或改用 Muse 原生重试），或点下方「重试上一条」。`,
      );
    }
    // API 同步完成在此终结；异步 pending 由 completeVideoNode/poll 终结时触发
    if (!launched.pending) await scheduleBalanceRefresh(ctx, "Agent 对话生视频完成");
    const refSummary = capped.length
      ? `参考按 @ 顺序传入：${capped.map((p, i) => `参考图${i + 1}=${p.note}`).join("、")}`
      : "这次没有可用的参考图，按纯文本生成";
    return finish(
      `已新建视频节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入作参考输入（被 @ 的节点只是参考，不会重新生成）。${refSummary}。视频走${launched.routeLabel}生成中，完成后会自动回写到这个节点里。`,
    );
  }

  // 生图链：@图片按 @ 顺序作参考图（视觉分析后按编号并入提示词），@视频用关键帧
  const refImages: { nodeId: string; title: string; label: string; dataBase64: string }[] = [];
  imageMentions.forEach((m, i) => {
    if (!m.node.blobKey) {
      notes.push(`《${m.node.title}》还没有生成出图片，这次没能作参考图传入（已连线）`);
      return;
    }
    refImages.push({ nodeId: m.node.id, title: m.node.title, label: `图片${i + 1}`, dataBase64: "" });
  });
  videoMentions.forEach((m, i) => {
    const kf = keyframes.get(m.node.id);
    if (kf) refImages.push({ nodeId: kf.id, title: kf.title, label: `视频${i + 1}`, dataBase64: "" });
  });
  const auxLines: string[] = [];
  for (const m of textMentions) {
    const content = (m.node.text || m.node.prompt || "").trim();
    if (content) auxLines.push(`参考文本 《${m.node.title}》：${content.slice(0, 500)}`);
  }
  for (const m of audioMentions) {
    auxLines.push(`《${m.node.title}》是音频参考，仅作文字说明${m.node.text ? `：${m.node.text.slice(0, 200)}` : "（该音频节点无文字说明）"}；原生生成不支持音频输入`);
  }
  for (const m of videoMentions) {
    if (keyframes.has(m.node.id)) auxLines.push(`@${`视频${videoMentions.indexOf(m) + 1}`}《${m.node.title}》以关键帧图作参考（动作模仿为提示词约束）`);
  }
  const fullPrompt = auxLines.length ? `${basePrompt}\n${auxLines.join("\n")}` : basePrompt;
  const result = await generateImageRouted(ctx, {
    nodeId: node.id, prompt: fullPrompt.slice(0, 4000),
    promptDisplay: basePrompt,
    orientation: "landscape",
    refImages: refImages.slice(0, 4),
  });
  if (!result.pending) await scheduleBalanceRefresh(ctx, result.ok ? "Agent 对话生图完成" : "Agent 对话生图失败");
  if (!result.ok) {
    return finish(
      `已新建图片节点《${title}》，并把你 @ 的 ${mentionList} 全部连线接入，但这次生图失败了：${(result.error ?? "生图失败").slice(0, 200)}。节点已在画布上标出错误，点开节点重新生成，或点下方「重试上一条」。`,
    );
  }
  return finish(result.pending
    ? `已新建图片节点《${title}》并提交生成（${result.genInfo ?? "第三方生成中"}），你 @ 的 ${mentionList} 已全部连线接入作参考输入，完成后自动落到节点。`
    : `已生成图片节点《${title}》并放到画布上，你 @ 的 ${mentionList} 已全部连线接入作参考输入${refImages.length ? `（参考图按 @ 顺序参与生成：${refImages.map((r, i) => `参考图${i + 1}=《${r.title}》`).join("、")}）` : ""}。点节点可查看、下载或继续拖线生成视频。`);
}

/* ================= 第三方 API 编排 =================
   服务商配置存 api_providers 表（Key 只在服务端，响应只回掩码）；生成路由由
   节点 providerId 决定，缺省走 Muse 原生。异步任务落 api_jobs，客户端轮询
   pollApiJobs 推进；结果媒体下载转存本 Space blobs 后回写节点，与原生同等对待。
   API 生成不自动记账（账本只自动记 Muse，API 用户手动加入）。 */

const publicProviderSchema = z.object({
  id: z.number(),
  name: z.string(),
  kind: z.enum(["openai", "fal", "replicate", "custom"]),
  baseUrl: z.string(),
  hasKey: z.boolean(),
  keyMask: z.string(),
  textModel: z.string(),
  imageModel: z.string(),
  videoModel: z.string(),
  audioModel: z.string(),
  enabled: z.boolean(),
  updatedAt: z.string(),
});
export type PublicProvider = z.infer<typeof publicProviderSchema>;

type ProviderRow = typeof schema.apiProviders.$inferSelect;

function toProviderConfig(row: ProviderRow): ProviderConfig {
  return {
    id: row.id, name: row.name, kind: row.kind as ProviderKind, baseUrl: row.baseUrl,
    apiKey: row.apiKey, textModel: row.textModel, imageModel: row.imageModel,
    videoModel: row.videoModel, audioModel: row.audioModel, enabled: row.enabled === 1,
  };
}

function toPublicProvider(row: ProviderRow): PublicProvider {
  return {
    id: row.id, name: row.name, kind: row.kind as ProviderKind, baseUrl: row.baseUrl,
    hasKey: row.apiKey.length > 0,
    keyMask: row.apiKey ? `••••${row.apiKey.slice(-4)}` : "",
    textModel: row.textModel, imageModel: row.imageModel,
    videoModel: row.videoModel, audioModel: row.audioModel,
    enabled: row.enabled === 1,
    updatedAt: row.updatedAt.toISOString(),
  };
}

async function loadProviderConfig(ctx: Ctx, providerId: string): Promise<ProviderConfig> {
  const db = ctx.db<typeof schema>();
  const id = Number(providerId);
  if (!Number.isInteger(id) || id <= 0) throw new Error("所选第三方服务商不存在，请重新选择或改用 Muse 原生");
  const rows = await db.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, id)).limit(1);
  const row = rows[0];
  if (!row) throw new Error("所选第三方服务商已被删除，请重新选择或改用 Muse 原生");
  return toProviderConfig(row);
}

async function refDataUris(
  ctx: Ctx,
  canvas: CanvasData,
  refs: { nodeId: string; title: string; dataBase64: string }[],
): Promise<string[]> {
  const out: string[] = [];
  for (const ref of refs) {
    const node = canvas.nodes.find((n) => n.id === ref.nodeId);
    const resolved = await resolveRefImageJpeg(ctx, node, ref.dataBase64);
    out.push(`data:image/jpeg;base64,${resolved.dataBase64}`);
  }
  return out;
}

function extForContentType(ct: string, modality: Modality): string {
  const c = ct.toLowerCase();
  if (c.includes("png")) return "png";
  if (c.includes("webp")) return "webp";
  if (c.includes("jpeg") || c.includes("jpg")) return "jpg";
  if (c.includes("gif")) return "gif";
  if (c.includes("webm")) return "webm";
  if (c.includes("quicktime")) return "mov";
  if (c.includes("wav")) return "wav";
  if (c.includes("ogg")) return "ogg";
  if (c.includes("mpeg") || c.includes("mp3")) return "mp3";
  return modality === "video" ? "mp4" : modality === "audio" ? "mp3" : "png";
}

async function storeProviderResult(
  ctx: Ctx,
  args: {
    provider: ProviderConfig; modality: Modality; model: string;
    nodeId: string; prompt: string; result: ProviderResult; note?: string;
    projectId?: number;
  },
): Promise<string> {
  const { provider, modality, model } = args;
  const genInfo = [
    `第三方生成：${provider.name}（${PROVIDER_KIND_LABEL[provider.kind]}）· 模型 ${model}`,
    args.note,
  ].filter(Boolean).join("；").slice(0, 600);
  if (modality === "text") {
    const text = (args.result.text ?? "").trim();
    if (!text) throw new Error("第三方返回了空文本");
    await mutateCanvas(ctx, (canvas) => {
      const node = canvas.nodes.find((n) => n.id === args.nodeId);
      if (node) {
        node.text = text.slice(0, 20000);
        node.genInfo = genInfo;
        markNodeDone(node, `第三方 API · ${provider.name} · ${model}`);
      }
    }, args.projectId);
  } else {
    const cap = modality === "video" ? 80 * 1024 * 1024 : 32 * 1024 * 1024;
    let bytes: Uint8Array;
    let contentType = args.result.contentType ?? "";
    if (args.result.mediaB64) {
      bytes = base64ToBytes(args.result.mediaB64);
      if (!bytes.length) throw new Error("第三方返回了空文件");
      if (bytes.length > cap) throw new Error(`生成结果文件过大（约 ${Math.round(bytes.length / 1048576)}MB），超过本画布接收上限`);
    } else if (args.result.mediaUrl) {
      const got = await downloadMedia(args.result.mediaUrl, provider, cap);
      bytes = got.bytes;
      if (!contentType || contentType === "application/octet-stream") contentType = got.contentType;
    } else {
      throw new Error("第三方返回里没有可用媒体结果");
    }
    if (!contentType || contentType === "application/octet-stream") {
      contentType = modality === "video" ? "video/mp4" : modality === "audio" ? "audio/mpeg" : "image/png";
    }
    const key = `api/${modality}/${uid("m")}.${extForContentType(contentType, modality)}`;
    await ctx.blobs.put(key, bytes, { contentType });
    const url = await ctx.blobs.getUrl(key);
    await mutateCanvas(ctx, (canvas) => {
      const node = canvas.nodes.find((n) => n.id === args.nodeId);
      if (node) {
        node.blobKey = key; node.url = url; node.contentType = contentType;
        node.posterBlobKey = undefined; node.posterUrl = undefined;
        node.genInfo = genInfo;
        markNodeDone(node, `第三方 API · ${provider.name} · ${model}`);
      }
    }, args.projectId);
    if (modality === "video") await attachVideoPoster(ctx, args.nodeId, args.projectId);
  }
  // API 生成不自动记账（账本只记 Muse）；渠道信息已写在节点 genInfo，
  // 用户想记可在用量面板手动加入。
  ctx.invalidateQueries();
  return genInfo;
}

async function failProviderNode(ctx: Ctx, nodeId: string, message: string, projectId?: number) {
  await mutateCanvas(ctx, (canvas) => {
    const node = canvas.nodes.find((n) => n.id === nodeId);
    if (node) markNodeError(node, message);
  }, projectId).catch(() => undefined);
  ctx.invalidateQueries();
}

// 同节点防并行重复调用：同一项目同一节点同时只跑一次第三方生成，
// 双击/多入口并发时后到者直接报「已在生成中」，不重复调用上游计费。
// 进程内登记；跨进程靠节点 generating+心跳的顺序门僵死判定兜底。
const inFlightNodeGenerations = new Set<string>();

// 提交第三方生成：同步完成直接落节点；异步排队落 api_jobs 并把节点置生成中，
// waitMs 内先在本次请求里轮询等一会儿（图片/文本/音频），超时则交给 pollApiJobs。
async function runProviderGeneration(
  ctx: Ctx,
  args: {
    provider: ProviderConfig; modality: Modality; modelOverride?: string;
    nodeId: string; prompt: string; promptDisplay?: string;
    orientation?: "landscape" | "portrait" | "square";
    duration?: number; camera?: string; resolution?: string;
    refImageDataUris?: string[]; firstFrameDataUri?: string; lastFrameDataUri?: string;
    waitMs: number; note?: string;
    // 同一次完整生成（批量/Agent 多图）的异步任务共用：整批最后一个
    // 任务终结时才自动刷新一次额度，pollPendingApiJobs 据此判断。
    batchId?: string;
    nodePatch?: Partial<CanvasNode>;
    // 分类路由时不把服务商钉到节点上（节点保持跟随分类，分类切换即时
    // 生效）；只有节点明确覆盖时才写 providerId。genInfo 始终明示实际渠道。
    pinNode?: boolean;
    // 自动降级重试的第二次提交：不清零重试计数、不重置已用时起点
    isAutoRetry?: boolean;
    projectId?: number;
  },
): Promise<{ ok: boolean; pending?: boolean; genInfo?: string; error?: string }> {
  const { provider, modality } = args;
  const model = modelFor(provider, modality, args.modelOverride);
  const project = args.projectId !== undefined
    ? await loadProjectById(ctx, args.projectId)
    : await loadProject(ctx);
  if (!project) return { ok: false, error: "所属项目不存在，没有发起生成" };
  const flightKey = `${project.id}:${args.nodeId}`;
  if (!args.isAutoRetry && inFlightNodeGenerations.has(flightKey)) {
    return {
      ok: true, pending: true,
      genInfo: `该节点已在第三方生成中（${provider.name} · ${model}），没有重复调用 API`,
    };
  }
  const ownsFlight = !inFlightNodeGenerations.has(flightKey);
  if (ownsFlight) inFlightNodeGenerations.add(flightKey);
  try {
    return await runProviderGenerationInner(ctx, args, project.id);
  } finally {
    if (ownsFlight) inFlightNodeGenerations.delete(flightKey);
  }
}

async function runProviderGenerationInner(
  ctx: Ctx,
  args: Parameters<typeof runProviderGeneration>[1],
  projectId: number,
): Promise<{ ok: boolean; pending?: boolean; genInfo?: string; error?: string }> {
  const { provider, modality } = args;
  const model = modelFor(provider, modality, args.modelOverride);
  const project = { id: projectId };
  await mutateCanvas(ctx, (canvas) => {
    const node = canvas.nodes.find((n) => n.id === args.nodeId);
    if (node) {
      markNodeGenerating(node, modality, {
        resetRetry: !args.isAutoRetry,
        keepStartedAt: Boolean(args.isAutoRetry),
      });
      if (args.promptDisplay !== undefined && modality !== "text") node.prompt = args.promptDisplay.slice(0, 4000);
      if (args.pinNode !== false) {
        node.providerId = String(provider.id);
        node.providerModel = args.modelOverride?.trim() || undefined;
      }
      if (args.nodePatch) Object.assign(node, args.nodePatch);
      node.genInfo = `第三方生成中：${provider.name}（${PROVIDER_KIND_LABEL[provider.kind]}）· 模型 ${model || "（未设置）"}`.slice(0, 600);
    }
  }, project.id);
  let submittedJobId: number | null = null;
  let phase: "submit" | "store" = "submit";
  try {
    const outcome = await submitGeneration(provider, modality, model, {
      prompt: args.prompt,
      orientation: args.orientation,
      duration: args.duration,
      camera: args.camera,
      resolution: args.resolution,
      refImageDataUris: args.refImageDataUris,
      firstFrameDataUri: args.firstFrameDataUri,
      lastFrameDataUri: args.lastFrameDataUri,
    });
    if (outcome.state === "done") {
      phase = "store";
      const genInfo = await storeProviderResult(ctx, {
        provider, modality, model, nodeId: args.nodeId, projectId: project.id,
        prompt: args.promptDisplay ?? args.prompt, result: outcome.result, note: args.note,
      });
      return { ok: true, genInfo };
    }
    const db = ctx.db<typeof schema>();
    const inserted = await db.insert(schema.apiJobs).values({
      providerId: provider.id, providerName: provider.name, model,
      modality, nodeId: args.nodeId, projectId: project.id,
      externalId: outcome.externalId, statusUrl: outcome.statusUrl,
      responseUrl: outcome.responseUrl, status: "pending",
      batchId: args.batchId ?? "",
    }).returning();
    const job = inserted[0];
    if (!job) throw new Error("第三方任务已提交，但本地任务记录创建失败");
    submittedJobId = job.id;
    // 本次请求内先等一会儿，多数图片/文本任务能直接完成
    const deadline = Date.now() + args.waitMs;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 4000));
      const polled = await pollGeneration(provider, modality, outcome).catch((e: unknown) => {
        if (e instanceof ProviderError && /任务失败|返回格式异常/.test(e.message)) throw e;
        return null; // 瞬时轮询失败：继续等，最终交给 pollApiJobs
      });
      if (polled?.state === "done") {
        phase = "store";
        const genInfo = await storeProviderResult(ctx, {
          provider, modality, model, nodeId: args.nodeId, projectId: project.id,
          prompt: args.promptDisplay ?? args.prompt, result: polled.result, note: args.note,
        });
        await db.update(schema.apiJobs).set({ status: "done", updatedAt: new Date() }).where(eq(schema.apiJobs.id, job.id));
        return { ok: true, genInfo };
      }
    }
    ctx.invalidateQueries();
    return {
      ok: true, pending: true,
      genInfo: `第三方${MODALITY_LABEL[modality]}生成中：${provider.name} · 模型 ${model}（任务 ${outcome.externalId || job.id}），完成后自动落到节点`,
    };
  } catch (e) {
    const message = e instanceof Error ? e.message : "第三方生成失败";
    // 本次提交的异步任务若已落表，先标终结，避免 poll 再对同一失败
    // 重复处理（自动重试会另建新任务）。
    if (submittedJobId !== null) {
      const db = ctx.db<typeof schema>();
      await db.update(schema.apiJobs)
        .set({ status: "error", error: message.slice(0, 500), updatedAt: new Date() })
        .where(eq(schema.apiJobs.id, submittedJobId))
        .catch(() => undefined);
    }
    // 失败自动重试（只一次）：图片/视频被拒/超时类改写提示词降级重试；
    // 文本/音频仅超时时缩短提示词重试。始终同一服务商同一模型，绝不
    // 静默改走 Muse。结果落盘阶段的失败不重试（生成可能已成功，
    // 避免重复扣 API 费用）。超时重试在节点说明里标注上游可能已计费。
    const isTimeoutError = (e instanceof ProviderError && e.timeout) || /超时/.test(message);
    if (
      !args.isAutoRetry && phase === "submit"
      && ((modality === "image" || modality === "video")
        ? isRetryableProviderError(message)
        : isTimeoutError)
    ) {
      const note = `首次生成失败（${message.slice(0, 140)}），已自动${modality === "text" || modality === "audio" ? "缩短提示词" : "改写提示词降级"}重试 1 次（仍走 ${provider.name} · ${model}，没有改走 Muse${isTimeoutError ? "；首次请求上游可能已计费，以服务商账单为准" : ""}）`;
      await mutateCanvas(ctx, (canvas) => {
        const node = canvas.nodes.find((n) => n.id === args.nodeId);
        if (node) {
          node.autoRetryCount = (node.autoRetryCount ?? 0) + 1;
          node.autoRetryNote = note.slice(0, 500);
          node.genStage = "queued";
          node.genStageAt = Date.now();
          node.status = "generating";
          node.error = undefined;
          node.errorAt = undefined;
        }
      }, project.id).catch(() => undefined);
      ctx.invalidateQueries();
      const retried = await runProviderGeneration(ctx, {
        ...args,
        prompt: degradePromptForRetry(args.prompt, modality),
        isAutoRetry: true,
        note: [args.note, "自动降级重试成功"].filter(Boolean).join("；"),
      });
      if (retried.ok) return retried;
      const finalMessage = `自动${modality === "text" || modality === "audio" ? "缩短" : "降级"}重试 1 次后仍失败：${retried.error ?? message}。没有改走 Muse${isTimeoutError ? "；两次请求上游都可能已计费，以服务商账单为准" : ""}，可点节点上的「改用 Muse 原生重试」`;
      await failProviderNode(ctx, args.nodeId, finalMessage, project.id);
      return { ok: false, error: finalMessage };
    }
    await failProviderNode(ctx, args.nodeId, message, project.id);
    return { ok: false, error: message };
  }
}

// 异步任务失败（轮询发现被拒/任务失败/30 分钟超时）时的自动降级重试：
// 与同步失败同一口径——改写提示词、同一服务商同一模型、只一次。
// 参考图按节点当前连线/首尾帧重建（服务端原图直读）。handled=false
// 表示不满足重试条件（已重试过/不可重试/文本音频），走原失败流程。
async function retryFailedApiJob(
  ctx: Ctx,
  job: typeof schema.apiJobs.$inferSelect,
  provider: ProviderConfig,
  message: string,
): Promise<{ handled: boolean; ok?: boolean; pending?: boolean; error?: string }> {
  const modality = job.modality as Modality;
  if (modality !== "image" && modality !== "video") return { handled: false };
  if (!isRetryableProviderError(message)) return { handled: false };
  const owner = await loadProjectById(ctx, job.projectId);
  if (!owner) return { handled: false };
  const canvas = parseCanvas(owner.canvasJson);
  const node = canvas.nodes.find((n) => n.id === job.nodeId);
  if (!node || (node.autoRetryCount ?? 0) >= 1) return { handled: false };
  const prompt = (node.prompt || node.text || "").trim();
  if (!prompt) return { handled: false };
  const note = `首次生成失败（${message.slice(0, 140)}），已自动改写提示词降级重试 1 次（仍走 ${provider.name} · ${job.model}，没有改走 Muse${/超时/.test(message) ? "；首次任务上游可能已计费，以服务商账单为准" : ""}）`;
  await mutateCanvas(ctx, (c) => {
    const n = c.nodes.find((x) => x.id === job.nodeId);
    if (n) {
      n.autoRetryCount = (n.autoRetryCount ?? 0) + 1;
      n.autoRetryNote = note.slice(0, 500);
      n.status = "generating";
      n.genStage = "queued";
      n.genStageAt = Date.now();
      n.error = undefined;
      n.errorAt = undefined;
    }
  }, job.projectId).catch(() => undefined);
  ctx.invalidateQueries();
  const upstreamImages = canvas.edges
    .filter((e) => e.to === node.id)
    .map((e) => canvas.nodes.find((n) => n.id === e.from))
    .filter((n): n is CanvasNode => Boolean(n && n.type === "image" && n.url));
  const toRef = (n?: CanvasNode) => (n ? { nodeId: n.id, title: n.title, dataBase64: "" } : undefined);
  let refImageDataUris: string[] = [];
  let firstFrameDataUri: string | undefined;
  let lastFrameDataUri: string | undefined;
  try {
    if (modality === "image") {
      refImageDataUris = await refDataUris(ctx, canvas, upstreamImages.slice(0, 4).map((n) => toRef(n)).filter((r): r is RefSpec => Boolean(r)));
    } else {
      const first = canvas.nodes.find((n) => n.id === node.refFirst && n.url);
      const last = canvas.nodes.find((n) => n.id === node.refLast && n.url);
      const extras = upstreamImages.filter((n) => n.id !== first?.id && n.id !== last?.id).slice(0, 4);
      [firstFrameDataUri] = first ? await refDataUris(ctx, canvas, [toRef(first) as RefSpec]) : [];
      [lastFrameDataUri] = last ? await refDataUris(ctx, canvas, [toRef(last) as RefSpec]) : [];
      refImageDataUris = await refDataUris(ctx, canvas, extras.map((n) => toRef(n)).filter((r): r is RefSpec => Boolean(r)));
    }
  } catch {
    // 参考图重建失败就不带参考图重试（降级的一部分），不因此放弃重试
    refImageDataUris = []; firstFrameDataUri = undefined; lastFrameDataUri = undefined;
  }
  const r = await runProviderGeneration(ctx, {
    provider, modality, modelOverride: job.model,
    nodeId: job.nodeId,
    prompt: degradePromptForRetry(prompt, modality),
    promptDisplay: prompt,
    orientation: node.ratio ?? "landscape",
    duration: Math.min(SINGLE_CLIP_MAX_SECONDS, node.duration ?? DEFAULT_VIDEO_SECONDS),
    camera: node.camera,
    resolution: node.resolution,
    refImageDataUris, firstFrameDataUri, lastFrameDataUri,
    waitMs: modality === "image" ? 60_000 : 0,
    batchId: job.batchId || undefined,
    pinNode: Boolean(node.providerId && node.providerId !== "muse"),
    isAutoRetry: true,
    projectId: job.projectId,
    note: "自动降级重试成功",
  });
  return { handled: true, ok: r.ok, pending: r.pending, error: r.error };
}

async function pollPendingApiJobs(ctx: Ctx): Promise<{ checked: number; completed: number; failed: number; pending: number }> {
  const db = ctx.db<typeof schema>();
  const project = await loadProject(ctx);
  // 所有项目的待办都推进：切走项目后第三方任务不能停摆，结果按
  // job.projectId 写回所属项目（长视频接力只推进当前项目）。
  const jobs = await db.select().from(schema.apiJobs).where(eq(schema.apiJobs.status, "pending"))
    .orderBy(asc(schema.apiJobs.id)).limit(12);
  let completed = 0;
  let failed = 0;
  let checked = 0;
  const terminalJobs: { modality: Modality; nodeId: string; batchId: string }[] = [];
  for (const job of jobs.slice(0, 6)) {
    if (Date.now() - job.updatedAt.getTime() < 4000) continue;
    checked += 1;
    const modality = job.modality as Modality;
    const failJob = async (message: string) => {
      await db.update(schema.apiJobs)
        .set({ status: "error", error: message.slice(0, 500), updatedAt: new Date() })
        .where(eq(schema.apiJobs.id, job.id));
      await failProviderNode(ctx, job.nodeId, message, job.projectId);
      failed += 1;
      terminalJobs.push({ modality, nodeId: job.nodeId, batchId: job.batchId });
    };
    if (Date.now() - job.createdAt.getTime() > 30 * 60 * 1000) {
      const timeoutMessage = `第三方${MODALITY_LABEL[modality]}任务超时（30 分钟未完成，服务商 ${job.providerName} · 模型 ${job.model}）`;
      const rows0 = await db.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, job.providerId)).limit(1);
      const retried = rows0[0]
        ? await retryFailedApiJob(ctx, job, toProviderConfig(rows0[0]), timeoutMessage).catch(() => ({ handled: false } as const))
        : { handled: false } as const;
      if (retried.handled && retried.ok) {
        await db.update(schema.apiJobs)
          .set({ status: "error", error: `${timeoutMessage}；已自动降级重试`.slice(0, 500), updatedAt: new Date() })
          .where(eq(schema.apiJobs.id, job.id));
        if (!retried.pending) {
          completed += 1;
          terminalJobs.push({ modality, nodeId: job.nodeId, batchId: job.batchId });
          if (modality === "video" && job.projectId === project.id) await advanceLongVideoAfterSegment(ctx, job.nodeId).catch(() => undefined);
        }
      } else if (retried.handled) {
        await failJob(`自动降级重试 1 次后仍失败：${retried.error ?? timeoutMessage}。没有改走 Muse，可点节点上的「改用 Muse 原生重试」`);
        if (modality === "video" && job.projectId === project.id) await advanceLongVideoAfterSegment(ctx, job.nodeId).catch(() => undefined);
      } else {
        await failJob(`${timeoutMessage}，请重试生成`);
      }
      continue;
    }
    const rows = await db.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, job.providerId)).limit(1);
    const row = rows[0];
    if (!row) {
      await failJob(`第三方任务的服务商「${job.providerName}」已被删除，任务无法继续，请改选服务商后重试`);
      continue;
    }
    const provider = toProviderConfig(row);
    try {
      const outcome = await pollGeneration(provider, modality, {
        externalId: job.externalId, statusUrl: job.statusUrl, responseUrl: job.responseUrl,
      });
      if (outcome.state === "pending") {
        await db.update(schema.apiJobs).set({ updatedAt: new Date() }).where(eq(schema.apiJobs.id, job.id));
        continue;
      }
      const owner = await loadProjectById(ctx, job.projectId);
      if (!owner) { await failJob("所属项目已被删除，第三方结果无处落盘"); continue; }
      const canvas = parseCanvas(owner.canvasJson);
      const node = canvas.nodes.find((n) => n.id === job.nodeId);
      // 先原子认领任务（pending→done 条件更新）：两个轮询并发时只有一个
      // 能落盘/记用量，另一个直接跳过，不重复下载与回写。
      const claimed = await db.update(schema.apiJobs)
        .set({ status: "done", updatedAt: new Date() })
        .where(and(eq(schema.apiJobs.id, job.id), eq(schema.apiJobs.status, "pending")))
        .returning({ id: schema.apiJobs.id });
      if (!claimed.length) continue;
      await storeProviderResult(ctx, {
        provider, modality, model: job.model, nodeId: job.nodeId, projectId: job.projectId,
        prompt: node?.prompt || node?.text || "", result: outcome.result,
      });
      completed += 1;
      terminalJobs.push({ modality, nodeId: job.nodeId, batchId: job.batchId });
      // 长视频分段走第三方 API 时，段完成同样接力下一段/本批齐了自动合成
      if (modality === "video" && job.projectId === project.id) await advanceLongVideoAfterSegment(ctx, job.nodeId).catch(() => undefined);
    } catch (e) {
      const message = e instanceof Error ? e.message : "第三方任务查询失败";
      const fatal = /任务失败|返回格式异常|缺少轮询地址/.test(message)
        || (e instanceof ProviderError && e.status !== undefined && e.status < 500 && e.status !== 429);
      if (fatal) {
        const retried = await retryFailedApiJob(ctx, job, provider, message)
          .catch(() => ({ handled: false } as const));
        if (retried.handled && retried.ok) {
          await db.update(schema.apiJobs)
            .set({ status: "error", error: `${message.slice(0, 400)}；已自动降级重试`, updatedAt: new Date() })
            .where(eq(schema.apiJobs.id, job.id));
          if (!retried.pending) {
            completed += 1;
            terminalJobs.push({ modality, nodeId: job.nodeId, batchId: job.batchId });
            if (modality === "video" && job.projectId === project.id) await advanceLongVideoAfterSegment(ctx, job.nodeId).catch(() => undefined);
          }
        } else if (retried.handled) {
          await failJob(`自动降级重试 1 次后仍失败：${retried.error ?? message}。没有改走 Muse，可点节点上的「改用 Muse 原生重试」`);
          if (modality === "video" && job.projectId === project.id) await advanceLongVideoAfterSegment(ctx, job.nodeId).catch(() => undefined);
        } else {
          await failJob(message);
          // 分段失败停链并说明，不悄悄改走 Muse 原生重试
          if (modality === "video" && job.projectId === project.id) await advanceLongVideoAfterSegment(ctx, job.nodeId).catch(() => undefined);
        }
      }
      else await db.update(schema.apiJobs).set({ updatedAt: new Date() }).where(eq(schema.apiJobs.id, job.id));
    }
  }
  // 顺序门接力：三视图/首帧图异步完成（或失败终结）后，已授权批次
  // 自动进入下一阶段（首帧→视频）；失败则停在顺序门明示，不抢跑。
  if (terminalJobs.some((t) => t.modality === "image")) {
    // 顺序门只推进当前项目；其他项目的图片完成切回时自愈接力
    await continueLongVideoSequence(ctx).catch(() => undefined);
  }
  // 额度自动刷新：本轮有图片/视频任务终结，且不属于长视频分段（分段由
  // 整批合成/停链时触发）、同批任务已全部终结时，整批只刷一次。
  if (terminalJobs.length) {
    const canvasNow = parseCanvas((await loadProject(ctx)).canvasJson);
    const segmentIds = new Set(canvasNow.longVideoProject?.batchSegmentIds ?? []);
    const checkedBatches = new Set<string>();
    let needRefresh = false;
    for (const term of terminalJobs) {
      if (term.modality !== "image" && term.modality !== "video") continue;
      if (segmentIds.has(term.nodeId)) continue;
      if (term.batchId) {
        if (checkedBatches.has(term.batchId)) continue;
        checkedBatches.add(term.batchId);
        const sameBatch = await db.select().from(schema.apiJobs)
          .where(eq(schema.apiJobs.batchId, term.batchId));
        if (sameBatch.some((j) => j.status === "pending")) continue;
      }
      needRefresh = true;
    }
    if (needRefresh) await scheduleBalanceRefresh(ctx, "第三方异步图片/视频生成完成");
  }
  const still = await db.select().from(schema.apiJobs).where(eq(schema.apiJobs.status, "pending"));
  return { checked, completed, failed, pending: still.length };
}

/* ---- 统一生成入口：所有调用方只报任务，渠道由分类路由决定 ---- */

type RefSpec = { nodeId: string; title: string; dataBase64: string };

async function generateImageRouted(
  ctx: Ctx,
  args: {
    nodeId: string; prompt: string; promptDisplay?: string;
    orientation: "landscape" | "portrait" | "square";
    refImages: { nodeId: string; title: string; label: string; dataBase64: string }[];
    override?: { providerId?: string; providerModel?: string };
    batchId?: string;
  },
): Promise<{ ok: boolean; pending?: boolean; error?: string; genInfo?: string }> {
  let route: RouteResolution;
  try {
    route = await resolveRouteForNode(ctx, "image", args.nodeId, args.override);
  } catch (e) {
    const message = e instanceof Error ? e.message : "图片渠道不可用";
    await failProviderNode(ctx, args.nodeId, message);
    return { ok: false, error: message };
  }
  // 同步生图全程打进展心跳（见 startGenHeartbeat）：顺序门靠心跳判僵死，
  // 没有心跳的 generating 才是任务丢失，慢生成不会被误判重复发起。
  const stopHeartbeat = startGenHeartbeat(ctx, args.nodeId);
  try {
  if (route.kind === "muse") {
    return await generateImageIntoNode(ctx, args.nodeId, args.prompt, {
      promptDisplay: args.promptDisplay,
      orientation: args.orientation,
      refImages: args.refImages,
    });
  }
  try {
    const project = await loadProject(ctx);
    const canvas = parseCanvas(project.canvasJson);
    const target = canvas.nodes.find((n) => n.id === args.nodeId);
    const prompt = target && isTurnaroundLike(target.title, args.prompt)
      ? enforceTurnaroundTemplate(args.prompt)
      : args.prompt;
    const refs = await refDataUris(ctx, canvas, args.refImages);
    const note = refs.length && route.provider.kind === "openai"
      ? "参考图已随请求以 image_url 形式附带（OpenAI 兼容 images/generations 多数实现忽略参考图，效果以服务商为准）"
      : refs.length ? `参考图 ${refs.length} 张已作为 image_url 传入` : undefined;
    return await runProviderGeneration(ctx, {
      provider: route.provider, modality: "image", modelOverride: route.model,
      nodeId: args.nodeId, prompt, promptDisplay: args.promptDisplay ?? args.prompt,
      orientation: args.orientation, refImageDataUris: refs, waitMs: 100_000, note,
      batchId: args.batchId,
      pinNode: route.source === "node",
    });
  } catch (e) {
    const message = e instanceof Error ? e.message : "第三方生图失败";
    await failProviderNode(ctx, args.nodeId, message);
    return { ok: false, error: message };
  }
  } finally {
    stopHeartbeat();
  }
}

async function launchVideoRouted(
  ctx: Ctx,
  args: {
    nodeId: string; prompt: string; promptDisplay?: string;
    camera: string; duration: number; resolution?: string;
    orientation?: "landscape" | "portrait" | "square";
    refFirst?: RefSpec; refLast?: RefSpec; refImages?: RefSpec[];
    attempt: number;
    museGenInfo?: string;
    // 调用方已退避校验并物化的参考图（长视频/Agent 链），原生路径直接用
    museRefs?: VideoRefFrame[];
    failureMode?: "error" | "idle";
    override?: { providerId?: string; providerModel?: string };
  },
): Promise<{ ok: boolean; pending?: boolean; already?: boolean; isApi: boolean; routeLabel: string; error?: string; genInfo?: string }> {
  const project = await loadProject(ctx);
  const canvas = parseCanvas(project.canvasJson);
  const target = canvas.nodes.find((n) => n.id === args.nodeId);
  let route: RouteResolution;
  try {
    route = await resolveRouteForNode(ctx, "video", args.nodeId, args.override);
  } catch (e) {
    const message = e instanceof Error ? e.message : "视频渠道不可用";
    await failProviderNode(ctx, args.nodeId, message);
    return { ok: false, isApi: true, routeLabel: "视频渠道不可用", error: message };
  }
  if (target?.status === "generating" && !target.blobKey
    && (target.genAttempt || target.genStage !== "queued")) {
    return {
      ok: true, already: true, isApi: route.kind === "api", routeLabel: route.label,
      genInfo: "该节点已在生成中，没有重复发起（额度防护：同一节点同时只跑一个视频任务）",
    };
  }
  // 原子认领本次尝试：调用方预标 generating/queued 且无尝试号时，旧守卫
  // 会误判「已在生成」直接返回，真实任务从未派发（段1/段2假排队实证）。
  // 这里写入尝试号+出视频阶段，后续重复调用才会被上面的守卫挡住。
  await mutateCanvas(ctx, (c) => {
    const node = c.nodes.find((n) => n.id === args.nodeId);
    if (node && !node.blobKey) {
      markNodeGenerating(node, "video");
      node.genAttempt = args.attempt;
      node.error = undefined;
      node.errorAt = undefined;
    }
  });
  const failClaim = async (message: string) => {
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === args.nodeId);
      if (!node || node.blobKey) return;
      if (args.failureMode === "idle") {
        node.status = "idle";
        node.genStage = "queued";
        node.genStageAt = Date.now();
        node.genStartedAt = undefined;
        node.error = undefined;
        node.errorAt = undefined;
      } else {
        markNodeError(node, message.slice(0, 300));
      }
    }).catch(() => undefined);
  };
  const refImages = args.refImages ?? [];
  if (route.kind === "api") {
    try {
      const [firstUri] = args.refFirst ? await refDataUris(ctx, canvas, [args.refFirst]) : [];
      const [lastUri] = args.refLast ? await refDataUris(ctx, canvas, [args.refLast]) : [];
      const extraUris = await refDataUris(ctx, canvas, refImages);
      const cameraNote = args.camera && args.camera !== "无" ? `运镜：${args.camera}` : "";
      const r = await runProviderGeneration(ctx, {
        provider: route.provider, modality: "video", modelOverride: route.model,
        nodeId: args.nodeId,
        prompt: [args.prompt, cameraNote].filter(Boolean).join("\n"),
        promptDisplay: args.promptDisplay ?? args.prompt,
        orientation: args.orientation ?? target?.ratio ?? "landscape",
        duration: args.duration, camera: args.camera, resolution: args.resolution,
        refImageDataUris: extraUris,
        firstFrameDataUri: firstUri, lastFrameDataUri: lastUri,
        waitMs: 0,
        note: [
          firstUri ? `首帧《${args.refFirst?.title}》已作为 image_url 传入` : "",
          lastUri ? `尾帧《${args.refLast?.title}》已传入（字段名按服务商类型适配）` : "",
          extraUris.length ? `另有 ${extraUris.length} 张参考图传入` : "",
        ].filter(Boolean).join("；") || undefined,
        pinNode: route.source === "node",
        nodePatch: {
          camera: args.camera || "无", duration: args.duration,
          resolution: args.resolution,
          refFirst: args.refFirst?.nodeId, refLast: args.refLast?.nodeId,
          genAttempt: args.attempt,
        },
      });
      if (r.ok && !r.pending) {
        await mutateCanvas(ctx, (c) => {
          const node = c.nodes.find((n) => n.id === args.nodeId);
          if (node) node.genCompletedAttempt = args.attempt;
        });
      }
      return { ...r, isApi: true, routeLabel: route.label };
    } catch (e) {
      const message = e instanceof Error ? e.message : "第三方视频生成失败";
      await failProviderNode(ctx, args.nodeId, message);
      return { ok: false, isApi: true, routeLabel: route.label, error: message };
    }
  }
  // Muse 原生：参考图逐张落盘转码校验（退避重试），再派后台 Agent 生成
  const refs: VideoRefFrame[] = args.museRefs ? [...args.museRefs] : [];
  const writeOne = async (
    role: "first" | "last" | "ref",
    ref: RefSpec,
    slot: string,
  ): Promise<{ ok: boolean; error?: string }> => {
    let lastError: unknown = null;
    for (let attempt = 0; attempt <= REF_READ_RETRY_DELAYS_MS.length; attempt++) {
      if (attempt > 0) await sleepMs(REF_READ_RETRY_DELAYS_MS[attempt - 1] ?? 15000);
      try {
        const node = canvas.nodes.find((n) => n.id === ref.nodeId);
        const resolved = await resolveRefImageJpeg(ctx, node, ref.dataBase64);
        refs.push(await materializeRefBlob(
          ctx, args.nodeId, `${slot}-${attempt}`, role, ref.title, resolved.dataBase64,
        ));
        return { ok: true };
      } catch (e) {
        lastError = e;
      }
    }
    const roleLabel = role === "first" ? "首帧参考图" : role === "last" ? "尾帧参考图" : "参考图";
    return {
      ok: false,
      error: `${roleLabel}《${ref.title}》暂时无法使用：${lastError instanceof Error ? lastError.message : "图片校验失败"}（已退避重试 ${REF_READ_RETRY_DELAYS_MS.length} 次）。未发起生成——稍后再点生成即可，系统会重新等待并校验这张图，不需要重新生成图片或改提示词`,
    };
  };
  if (!args.museRefs && args.refFirst) {
    const r = await writeOne("first", args.refFirst, "first");
    if (!r.ok) { await failClaim(r.error ?? "参考图准备失败"); return { ok: false, isApi: false, routeLabel: route.label, error: r.error }; }
  }
  if (!args.museRefs && args.refLast) {
    const r = await writeOne("last", args.refLast, "last");
    if (!r.ok) { await failClaim(r.error ?? "参考图准备失败"); return { ok: false, isApi: false, routeLabel: route.label, error: r.error }; }
  }
  for (const [i, ref] of (args.museRefs ? [] : refImages).entries()) {
    const r = await writeOne("ref", ref, `ref${i}`);
    if (!r.ok) { await failClaim(r.error ?? "参考图准备失败"); return { ok: false, isApi: false, routeLabel: route.label, error: r.error }; }
  }
  const genInfo = args.museGenInfo ?? [
    args.refFirst ? `首帧参考图：《${args.refFirst.title}》（已作为参考图传入生成）` : "首帧参考图：无",
    args.refLast ? `尾帧参考图：《${args.refLast.title}》（原生生成无尾帧参数，作为第二张参考图传入，结尾过渡到该画面）` : "尾帧参考图：无",
    refImages.length ? `另有 ${refImages.length} 张参考图（${refImages.map((r) => `《${r.title}》`).join("、")}）已作为参考图传入生成` : "",
    `运镜 ${args.camera || "无"} · 约 ${args.duration} 秒`,
  ].filter(Boolean).join("；");
  await mutateCanvas(ctx, (c) => {
    const node = c.nodes.find((n) => n.id === args.nodeId);
    if (node) {
      markNodeGenerating(node, "video");
      node.genAttempt = args.attempt;
      node.prompt = args.promptDisplay ?? args.prompt;
      node.camera = args.camera || "无";
      node.duration = args.duration;
      node.resolution = args.resolution;
      node.refFirst = args.refFirst?.nodeId;
      node.refLast = args.refLast?.nodeId;
      node.genInfo = genInfo.slice(0, 600);
    }
  });
  const spawned = await spawnVideoTask(ctx, args.nodeId, args.prompt, args.camera, args.duration, refs, args.resolution, args.attempt, args.orientation ?? target?.ratio ?? "landscape");
  if (!spawned.ok) {
    const message = spawned.error ?? "视频任务启动失败";
    await mutateCanvas(ctx, (c) => {
      const node = c.nodes.find((n) => n.id === args.nodeId);
      if (node) {
        if (args.failureMode === "idle") {
          node.status = "idle";
          node.genStage = "queued";
          node.genStageAt = Date.now();
          node.error = undefined;
          node.errorAt = undefined;
          node.genStartedAt = undefined;
        } else {
          markNodeError(node, message.slice(0, 300));
        }
      }
    });
    return { ok: false, isApi: false, routeLabel: route.label, error: message };
  }
  return { ok: true, pending: true, isApi: false, routeLabel: route.label, genInfo };
}

const balanceSchema = z.object({
  weeklyUsedPercent: z.number().nullable(),
  weeklyResetLabel: z.string().nullable(),
  additionalLeftLabel: z.string().nullable(),
  additionalUsedPercent: z.number().nullable(),
  hasSubscription: z.boolean(),
  updatedAt: z.string(),
}).nullable();

const stateResponse = z.object({
  buildStamp: z.string(),
  quotaGuard: z.object({
    autoResumeEnabled: z.boolean(),
    frozen: z.boolean(),
    needsConfirm: z.boolean(),
    pendingSegments: z.number(),
    batchPendingSegments: z.number(),
    authorizedSegments: z.number(),
    estimatedCostPerSegment: z.number(),
    estimatedBatchCost: z.number(),
    estimatedTotalCost: z.number(),
    nextSegmentTitle: z.string(),
    videoRouteLabel: z.string(),
    videoRouteIsApi: z.boolean(),
    mode: z.enum(["storyboard", "continuous"]),
    modeLabel: z.string(),
    phase: z.string(),
    gateMessage: z.string(),
    pendingSequenceImages: z.number(),
    estimatedSequenceImageCost: z.number(),
    imageRouteLabel: z.string(),
    seamReport: z.string(),
  }),
  modelRoutes: z.array(z.object({
    modality: z.enum(["image", "video", "text", "audio"]),
    providerId: z.number().nullable(),
    model: z.string(),
    isApi: z.boolean(),
    label: z.string(),
    problem: z.string(),
  })),
  name: z.string(),
  version: z.number(),
  projectId: z.number(),
  pendingApiJobs: z.number(),
  projects: z.array(z.object({ id: z.number(), name: z.string(), updatedAt: z.string() })),
  balance: balanceSchema,
  balanceRefresh: z.object({
    pending: z.boolean(),
    pendingSince: z.string().nullable(),
    lastReason: z.string(),
    lastError: z.string().nullable(),
  }),
  providers: z.array(publicProviderSchema),
  canvas: canvasSchema,
  chat: z.array(
    z.object({ id: z.number(), role: z.enum(["user", "assistant"]), content: z.string(), sessionId: z.string(), createdAt: z.string() }),
  ),
  usage: z.object({
    // total 只算 Muse 自动记录（✦ 估算）；API 不自动记账，手动加入的
    // amount+unit 与历史 api-auto 记录都在 items 里按 source 分开呈现。
    total: z.number(),
    items: z.array(
      z.object({
        id: z.number(), kind: z.string(), label: z.string(), cost: z.number(),
        source: z.enum(["muse", "api-auto", "api-manual"]),
        amount: z.number().nullable(), unit: z.string(), createdAt: z.string(),
      }),
    ),
  }),
});

export const Actions = {
  getState: defineAction({
    description: "读取画布项目、聊天记录与用量流水。",
    privileged: [
      privilegedContracts.extractBlobVideoPoster,
      privilegedContracts.verifyRefBlob,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.extractBlobVideoLastFrame,
    ],
    request: z.object({}),
    response: stateResponse,
    async handler(ctx): Promise<z.infer<typeof stateResponse>> {
      const db = ctx.db<typeof schema>();
      let project = await loadProject(ctx);
      let canvas = parseCanvas(project.canvasJson);
      // 长视频任务链自愈：打开/刷新画布（以及生成中的轮询）时检查未
      // 完成批次——链静默停滞时自动接力下一段、超时无回调的段由看门
      // 狗判失败并落对话、段齐未合成时补合成。链的推进不能只挂在
      // completeVideoNode 回调上：回调丢失或用户关掉页面后，必须有
      // 一条「回来就能续」的路。自愈动过画布时重读，保证本轮返回的
      // 就是最新状态（段已置 generating、进度消息已入对话列表）。
      const chainTouched = await resumeLongVideoChain(ctx).catch(() => false);
      if (chainTouched) {
        project = await loadProject(ctx);
        canvas = parseCanvas(project.canvasJson);
      }
      // 刷新媒体 URL（blob 地址以服务端为准）
      await Promise.all(
        [...canvas.nodes, ...canvas.materialCandidates].map(async (node) => {
          if (node.blobKey) {
            try {
              node.url = await ctx.blobs.getUrl(node.blobKey);
            } catch {
              /* 保留旧 url */
            }
          }
          if ("posterBlobKey" in node && node.posterBlobKey) {
            try {
              node.posterUrl = await ctx.blobs.getUrl(node.posterBlobKey);
            } catch {
              /* 保留旧 posterUrl */
            }
          }
        }),
      );
      // 存量视频节点补海报：有成片、无海报的节点从原片本地抽帧（不耗
      // 生成额度、不动原片与节点其他字段），每轮最多补 4 个，打开几次
      // 补齐；补上的直接落库（不升版本号，避免与客户端保存冲突）。
      // 抽帧失败（文件真损坏等）保持无海报，前端 seek 兜底并显示失败态。
      const posterMissing = canvas.nodes
        .filter((n) => n.type === "video" && n.blobKey && !n.posterBlobKey)
        .slice(0, 4);
      if (posterMissing.length) {
        const madePosters: { nodeId: string; posterBlobKey: string; posterUrl: string }[] = [];
        for (const node of posterMissing) {
          const poster = await makeVideoPoster(ctx, node.blobKey as string, node.id);
          if (poster) {
            node.posterBlobKey = poster.posterBlobKey;
            node.posterUrl = poster.posterUrl;
            madePosters.push({ nodeId: node.id, ...poster });
          }
        }
        if (madePosters.length) {
          // 只把海报字段合并进最新画布（CAS 重放）：旧实现把 getState 开头
          // 读到的整张画布写回，会冲掉期间并发完成的生成结果且不升版本。
          await mutateCanvas(ctx, (c) => {
            for (const made of madePosters) {
              const n = c.nodes.find((x) => x.id === made.nodeId);
              if (n && n.blobKey && !n.posterBlobKey) {
                n.posterBlobKey = made.posterBlobKey;
                n.posterUrl = made.posterUrl;
              }
            }
          }, project.id).catch(() => undefined);
          const fresh = await loadProjectById(ctx, project.id);
          if (fresh) { project = fresh; }
        }
      }
      // 取最近 600 条（旧实现 asc+limit 取最旧 600 条，消息超限后新进度
      // 永远看不见）；倒序取后翻回正序展示。
      const chat = (await db
        .select()
        .from(schema.chatMessages)
        .orderBy(desc(schema.chatMessages.id))
        .limit(600)).reverse();
      const usage = await db
        .select()
        .from(schema.usageLog)
        .orderBy(desc(schema.usageLog.id))
        .limit(150);
      const usageTotalRows = await db
        .select({ total: sql<number>`coalesce(sum(${schema.usageLog.cost}), 0)` })
        .from(schema.usageLog)
        .where(eq(schema.usageLog.source, "muse"));
      const allProjects = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
      const balanceRows = await db.select().from(schema.balanceSnapshot).orderBy(desc(schema.balanceSnapshot.id)).limit(1);
      const bal = balanceRows[0];
      const refreshState = await loadBalanceRefreshState(ctx).catch(() => null);
      const refreshPendingSince = refreshState?.pendingSince?.getTime() ?? 0;
      const refreshPending = Boolean(refreshPendingSince && Date.now() - refreshPendingSince < BALANCE_REFRESH_STALE_MS);
      const providerRows = await db.select().from(schema.apiProviders).orderBy(asc(schema.apiProviders.id));
      const pendingJobRows = await db
        .select({ n: sql<number>`count(*)` })
        .from(schema.apiJobs)
        .where(eq(schema.apiJobs.status, "pending"));
      return {
        buildStamp: BUILD_STAMP,
        quotaGuard: quotaGuardSummary(canvas, await videoRouteInfo(ctx), await imageRouteInfo(ctx)),
        modelRoutes: await loadModelRoutes(ctx),
        name: project.name,
        version: project.version,
        projectId: project.id,
        pendingApiJobs: pendingJobRows[0]?.n ?? 0,
        projects: allProjects.map((pr) => ({ id: pr.id, name: pr.name, updatedAt: pr.updatedAt.toISOString() })),
        balance: bal ? {
          weeklyUsedPercent: bal.weeklyUsedPercent,
          weeklyResetLabel: bal.weeklyResetLabel,
          additionalLeftLabel: bal.additionalLeftLabel,
          additionalUsedPercent: bal.additionalUsedPercent,
          hasSubscription: bal.hasSubscription === 1,
          updatedAt: bal.updatedAt.toISOString(),
        } : null,
        balanceRefresh: {
          pending: refreshPending,
          pendingSince: refreshPending && refreshState?.pendingSince ? refreshState.pendingSince.toISOString() : null,
          lastReason: refreshState?.lastReason ?? "",
          lastError: refreshState?.lastError ?? null,
        },
        providers: providerRows.map(toPublicProvider),
        canvas,
        chat: chat.map((m) => ({
          id: m.id,
          role: m.role,
          content: m.content,
          sessionId: m.sessionId,
          createdAt: m.createdAt.toISOString(),
        })),
        usage: {
          total: usageTotalRows[0]?.total ?? 0,
          items: usage.map((u) => ({
            id: u.id,
            kind: u.kind,
            label: u.label,
            cost: u.cost,
            source: u.source,
            amount: u.amount,
            unit: u.unit,
            createdAt: u.createdAt.toISOString(),
          })),
        },
      };
    },
  }),

  saveCanvas: defineAction({
    description: "保存画布节点、连线与项目名（带版本校验，冲突时返回 conflict）。",
    request: z.object({
      name: z.string().trim().min(1).max(80),
      version: z.number().int().positive(),
      // 客户端打开的是哪个项目就只能保存到哪个项目：生成期间公司/主人
      // 切了项目时，旧页面的自动保存绝不能把旧画布覆盖到新项目上。
      projectId: z.number().int().positive().optional(),
      canvas: canvasSchema,
    }),
    response: z.object({ ok: z.boolean(), version: z.number() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      if (args.projectId !== undefined && args.projectId !== project.id) {
        return { ok: false, version: project.version };
      }
      if (args.version !== project.version) {
        return { ok: false, version: project.version };
      }
      const serverCanvas = parseCanvas(project.canvasJson);
      const version = await writeCanvas(
        ctx, project.id, preserveServerGuardFields(serverCanvas, args.canvas), args.name, project.version,
      );
      if (version === null) {
        const fresh = await loadProject(ctx);
        return { ok: false, version: fresh.version };
      }
      return { ok: true, version };
    },
  }),

  uploadAsset: defineAction({
    description: "上传图片/视频/音频文件到画布资产存储，返回 blob 引用。",
    request: z.object({
      dataBase64: z.string().min(1).max(28_000_000),
      mimeType: z.string().min(1).max(120),
      filename: z.string().max(200).default("upload"),
    }),
    response: z.object({
      ok: z.boolean(),
      blobKey: z.string().optional(),
      url: z.string().optional(),
      contentType: z.string().optional(),
      kind: z.enum(["image", "video", "audio"]).optional(),
      error: z.string().optional(),
    }),
    async handler(ctx, args) {
      const kind: "image" | "video" | "audio" | null = args.mimeType.startsWith("image/")
        ? "image"
        : args.mimeType.startsWith("video/")
          ? "video"
          : args.mimeType.startsWith("audio/")
            ? "audio"
            : null;
      if (!kind) return { ok: false, error: "只支持上传图片、视频或音频文件" };
      const ext = (args.filename.split(".").pop() ?? "bin").toLowerCase().replace(/[^a-z0-9]/g, "") || "bin";
      const key = `uploads/${uid("f")}.${ext}`;
      await ctx.blobs.put(key, base64ToBytes(args.dataBase64), { contentType: args.mimeType });
      const url = await ctx.blobs.getUrl(key);
      return { ok: true, blobKey: key, url, contentType: args.mimeType, kind };
    },
  }),

  getMediaChunk: defineAction({
    description: "按块读取画布某个媒体文件（视频/图片/音频）的原始字节：blob 直连地址在部分 WebView 里无法播放视频时，客户端经本通道逐块取回字节、本地拼成 Blob 播放或下载；后台视频生成任务也经本通道按资产编号取回 ref-frames/ 参考图、落到自己本地并校验存在后再生成。只允许读取当前项目画布节点/素材候选实际引用的 blobKey，以及服务端为视频生成准备的 ref-frames/ 参考图资产。",
    privileged: [privilegedContracts.readBlobChunk],
    request: z.object({
      blobKey: z.string().min(1).max(300),
      offset: z.number().int().min(0),
      length: z.number().int().min(1).max(4_000_000),
    }),
    response: z.object({
      dataBase64: z.string(),
      totalBytes: z.number(),
      contentType: z.string(),
    }),
    async handler(ctx, args): Promise<{ dataBase64: string; totalBytes: number; contentType: string }> {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      // 只放行当前项目真实引用的媒体（节点成片/海报、素材候选），不做任意文件读取。
      let contentType: string | undefined;
      // 服务端为视频生成准备的参考图资产（转码校验后的 JPEG，键名含
      // 不可猜的随机段）：后台生成任务按资产编号经本通道取回作备用
      // 通道——服务端本地临时路径生成端看不到，文件定位失败时靠它兜底。
      let found = /^ref-frames\/[A-Za-z0-9_-]+\.jpg$/.test(args.blobKey);
      if (found) contentType = "image/jpeg";
      for (const n of canvas.nodes) {
        if (n.blobKey === args.blobKey) { found = true; contentType = n.contentType; break; }
        if (n.posterBlobKey === args.blobKey) { found = true; contentType = "image/jpeg"; break; }
        // 版本历史预览同样走双通道：旧版本媒体仍是当前项目真实引用。
        const version = (n.versions ?? []).find((v) => v.blobKey === args.blobKey || v.posterBlobKey === args.blobKey);
        if (version) {
          found = true;
          contentType = version.posterBlobKey === args.blobKey ? "image/jpeg" : version.contentType;
          break;
        }
      }
      if (!found) {
        for (const c of canvas.materialCandidates) {
          if (c.blobKey === args.blobKey) { found = true; contentType = c.contentType; break; }
        }
      }
      if (!found) throw new Error("找不到这个媒体文件（节点不存在或已被删除）");
      if (!contentType) {
        const ext = (args.blobKey.split(".").pop() ?? "").toLowerCase();
        contentType = ext === "mp4" ? "video/mp4"
          : ext === "webm" ? "video/webm"
            : ext === "mov" ? "video/quicktime"
              : ext === "jpg" || ext === "jpeg" ? "image/jpeg"
                : ext === "png" ? "image/png"
                  : ext === "webp" ? "image/webp"
                    : ext === "mp3" ? "audio/mpeg"
                      : ext === "wav" ? "audio/wav"
                        : "application/octet-stream";
      }
      const part = await ctx.executePrivileged(privilegedContracts.readBlobChunk, {
        spaceDir: ctx.spaceDir,
        blobKey: args.blobKey,
        offset: args.offset,
        length: args.length,
      });
      return { dataBase64: part.dataBase64, totalBytes: part.totalBytes, contentType };
    },
  }),

  generateImage: defineAction({
    description: "为图片节点生成一张图片并落到该节点；可带 @ 编号参考图，参考图经视觉分析按编号并入生成提示词。",
    privileged: [privilegedContracts.normalizeImage, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      prompt: z.string().trim().min(1).max(4000),
      // 用户在面板里写的原始提示词（含 @ 标记）；生成用的 prompt 是扩写版时，节点仍保存原始版
      promptDisplay: z.string().max(4000).optional(),
      orientation: z.enum(["landscape", "portrait", "square"]).default("landscape"),
      refImages: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        label: z.string().max(20),
        // 同 requestVideo：有服务端原图的节点传空，服务端直读原图
        dataBase64: z.string().max(12_000_000).default(""),
      })).max(4).default([]),
      providerId: z.string().max(64).optional(),
      providerModel: z.string().max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas0 = parseCanvas(project.canvasJson);
      const targetNode = canvas0.nodes.find((n) => n.id === args.nodeId);
      if (!targetNode || targetNode.type !== "image") {
        return { ok: false, error: "图片节点不存在或类型不对，没有发起生成" };
      }
      for (const ref of args.refImages) {
        const node = canvas0.nodes.find((n) => n.id === ref.nodeId);
        if (!node || node.type !== "image") {
          return { ok: false, error: `参考图《${ref.title}》不存在或不是图片节点` };
        }
      }
      const r = await generateImageRouted(ctx, {
        nodeId: args.nodeId, prompt: args.prompt, promptDisplay: args.promptDisplay,
        orientation: args.orientation, refImages: args.refImages,
        override: { providerId: args.providerId, providerModel: args.providerModel },
      });
      // 节点单独生图终结（成/败）刷一次；第三方 pending 由 poll 整批终结时刷
      if (!r.pending) await scheduleBalanceRefresh(ctx, r.ok ? "图片节点生成完成" : "图片节点生成失败");
      return r;
    },
  }),

  aiText: defineAction({
    description: "对文本节点做 AI 扩写、生成分镜脚本或润色，结果写回节点。",
    request: z.object({
      nodeId: z.string().max(64),
      mode: z.enum(["expand", "storyboard", "polish"]),
      text: z.string().trim().min(1).max(12000),
      providerId: z.string().max(64).optional(),
      providerModel: z.string().max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const canvas0 = parseCanvas((await loadProject(ctx)).canvasJson);
      const targetNode = canvas0.nodes.find((n) => n.id === args.nodeId);
      if (!targetNode || targetNode.type !== "text") {
        return { ok: false, error: "文本节点不存在或类型不对，没有发起生成" };
      }
      const instruction =
        args.mode === "expand"
          ? "把下面的想法扩写成一段完整的短视频剧本大纲：默认按 30 秒单段视频写（0–6 秒钩子、6–15 秒推进、15–24 秒转折/高潮、24–30 秒收尾），含开场钩子、主体内容、结尾引导，口语化，适合口播；原文写了其他总时长时按该时长等比缩放节拍，超过 30 秒才拆段（每段≤30 秒）。"
          : args.mode === "storyboard"
            ? "把下面的内容拆成分镜脚本：默认总时长 30 秒、单段直出，按 0–6/6–15/15–24/24–30 秒四个节拍逐镜列出镜号、时间段、景别、画面描述、台词/旁白、运镜；原文总时长超过 30 秒才拆成多段（每段≤30 秒，如 60 秒=2 段），并标注段号与接点判定（续/切）。每镜一行，简洁可执行。"
            : "润色下面的文案：保留原意，改得更口语、更有节奏感，适合短视频口播。直接给润色结果。";
      let textRoute: RouteResolution;
      try {
        textRoute = await resolveRouteForNode(ctx, "text", args.nodeId, {
          providerId: args.providerId, providerModel: args.providerModel,
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : "文本渠道不可用";
        await failProviderNode(ctx, args.nodeId, message);
        return { ok: false, error: message };
      }
      if (textRoute.kind === "api") {
        const r = await runProviderGeneration(ctx, {
          provider: textRoute.provider, modality: "text", modelOverride: textRoute.model,
          nodeId: args.nodeId, prompt: `${instruction}\n\n原文：\n${args.text}`,
          promptDisplay: args.text, waitMs: 90_000, pinNode: textRoute.source === "node",
        });
        if (!r.pending) await scheduleBalanceRefresh(ctx, r.ok ? "文本节点生成完成" : "文本节点生成失败");
        return r;
      }
      await mutateCanvas(ctx, (canvas) => {
        const node = canvas.nodes.find((n) => n.id === args.nodeId);
        if (node) markNodeGenerating(node, "text");
      });
      try {
        const result = await ctx.inference.complete(`${instruction}\n\n原文：\n${args.text}`, {
          schema: z.object({ text: z.string() }),
          system: "你是短视频编剧助手，输出简体中文，不要解释过程。",
        });
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) {
            snapshotNodeVersion(node, "生成前版本");
            node.text = result.text.slice(0, 20000);
            markNodeDone(node, "Muse 原生文本 AI");
          }
        });
        await logUsage(ctx, "aiText", `文本 AI：${args.mode}`, COSTS.aiText);
        await scheduleBalanceRefresh(ctx, "文本节点生成完成");
        ctx.invalidateQueries();
        return { ok: true };
      } catch (e) {
        const message = e instanceof Error ? e.message : "AI 文本生成失败";
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) markNodeError(node, message.slice(0, 300));
        }).catch(() => undefined);
        await scheduleBalanceRefresh(ctx, "文本节点生成失败");
        ctx.invalidateQueries();
        return { ok: false, error: message };
      }
    },
  }),

  requestVideo: defineAction({
    description: "为视频节点发起真实视频生成（单条最长约 30 秒、默认 30 秒一段直出，提示词自动带起承转合时间轴节拍）；用户选定的首帧/尾帧与连线参考图作为真实参考图文件传给原生视频生成（连线图不自动作首帧）。",
    privileged: [privilegedContracts.verifyRefBlob, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      prompt: z.string().trim().min(1).max(4000),
      // 用户在面板里写的原始提示词（含 @ 标记）；生成用的 prompt 可为扩写版，节点仍保存原始版
      promptDisplay: z.string().max(4000).optional(),
      camera: z.string().max(60).default("无"),
      duration: z.number().min(3).max(SINGLE_CLIP_MAX_SECONDS).default(DEFAULT_VIDEO_SECONDS),
      resolution: z.string().max(20).optional(),
      // dataBase64 允许为空：节点有服务端原图（blobKey）时客户端不传字节，
      // 服务端按 blobKey 直读原图（resolveRefImageJpeg）；传空又读不到原图
      // 会在落盘环节点名报错，不会静默用空数据发起生成。
      refFirst: z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().max(12_000_000).default(""),
      }).optional(),
      refLast: z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().max(12_000_000).default(""),
      }).optional(),
      refImages: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().max(12_000_000).default(""),
      })).max(4).default([]),
      providerId: z.string().max(64).optional(),
      providerModel: z.string().max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      // 参考图必须对应画布上真实存在的图片节点
      for (const ref of [args.refFirst, args.refLast, ...args.refImages]) {
        if (!ref) continue;
        const node = canvas.nodes.find((n) => n.id === ref.nodeId);
        if (!node || (node.type !== "image")) {
          return { ok: false, error: `参考图节点《${ref.title}》不存在或不是图片节点` };
        }
      }
      // 同一张图不要重复传入：首帧槽位与 @图片1 常是同一个节点。按节点
      // id 去重（首帧 > 尾帧 > 参考图优先保留先出现的槽位）。
      const seenRefNodeIds = new Set<string>();
      const dedupNotes: string[] = [];
      const dedup = (ref: RefSpec | undefined): RefSpec | undefined => {
        if (!ref) return undefined;
        if (seenRefNodeIds.has(ref.nodeId)) {
          dedupNotes.push(`《${ref.title}》与前面槽位是同一张图，已去重只传入一次`);
          return undefined;
        }
        seenRefNodeIds.add(ref.nodeId);
        return ref;
      };
      const refFirst = dedup(args.refFirst);
      const refLast = dedup(args.refLast);
      const refImages = args.refImages
        .map((r) => dedup(r))
        .filter((r): r is RefSpec => Boolean(r));
      const targetBefore = canvas.nodes.find((n) => n.id === args.nodeId);
      if (!targetBefore || targetBefore.type !== "video") {
        return { ok: false, error: "视频节点不存在或类型不对，没有发起生成（不消耗额度）" };
      }
      const requestAttempt = nextVideoAttempt(targetBefore);
      const museGenInfo = [
        refFirst ? `首帧参考图：《${refFirst.title}》（已作为参考图传入生成）` : "首帧参考图：无",
        refLast ? `尾帧参考图：《${refLast.title}》（原生生成无尾帧参数，作为第二张参考图传入，结尾过渡到该画面）` : "尾帧参考图：无",
        refImages.length ? `另有 ${refImages.length} 张参考图（${refImages.map((r) => `《${r.title}》`).join("、")}）已作为参考图传入生成` : "",
        ...dedupNotes,
        args.resolution ? `清晰度 ${args.resolution}（提示词约束，原生生成无此参数）` : "",
        `运镜 ${args.camera || "无"} · 约 ${args.duration} 秒`,
      ].filter(Boolean).join("；");
      const launched = await launchVideoRouted(ctx, {
        nodeId: args.nodeId, prompt: args.prompt, promptDisplay: args.promptDisplay,
        camera: args.camera, duration: args.duration, resolution: args.resolution,
        orientation: targetBefore?.ratio ?? "landscape",
        refFirst, refLast, refImages,
        attempt: requestAttempt, museGenInfo,
        override: { providerId: args.providerId, providerModel: args.providerModel },
      });
      if (!launched.already && !launched.pending) {
        await scheduleBalanceRefresh(ctx, launched.ok ? "视频节点生成完成" : "视频节点生成失败");
      }
      return { ok: launched.ok, error: launched.error, genInfo: launched.genInfo };
    },
  }),

  completeVideoNode: defineAction({
    description: "后台视频生成任务的回写入口：把生成的视频文件存入资产并更新对应视频节点；若该节点是长视频本批分段，完成后自动接力下一段，本批齐了自动合成完整视频。",
    privileged: [
      privilegedContracts.verifyRefBlob,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.extractBlobVideoPoster,
      privilegedContracts.extractBlobVideoLastFrame,
    ],
    request: z.object({
      nodeId: z.string().max(64),
      attempt: z.number().int().min(0).max(9999).optional(),
      video: z
        .object({ dataBase64: z.string().min(1).max(60_000_000), mimeType: z.string().max(120) })
        .optional(),
      error: z.string().max(500).optional(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      // 节点在哪个项目就写回哪个项目（生成期间切项目不丢成片）；所有
      // 项目都没有这个节点（已删除）才拒绝：不落盘、不记用量、不接力。
      const ownerProject = await findProjectContainingNode(ctx, args.nodeId);
      if (!ownerProject) return { ok: false };
      const activeProject = await loadProject(ctx);
      const ownerIsActive = ownerProject.id === activeProject.id;
      // 额度防护·回调去重：过期尝试（已被新尝试取代）与同一尝试的重复
      // 回调直接忽略，不重复落盘、不重复记用量、不重复接力下一段。
      {
        const canvas0 = parseCanvas(ownerProject.canvasJson);
        const node0 = canvas0.nodes.find((n) => n.id === args.nodeId);
        if (node0) {
          const currentAttempt = node0.genAttempt ?? 0;
          if (args.attempt !== undefined && currentAttempt && args.attempt !== currentAttempt) {
            return { ok: true };
          }
          const effectiveAttempt = args.attempt ?? currentAttempt;
          if (args.video && effectiveAttempt && (node0.genCompletedAttempt ?? 0) >= effectiveAttempt) {
            return { ok: true };
          }
          if (!args.video && node0.status === "error" && effectiveAttempt && currentAttempt === effectiveAttempt && node0.errorAt) {
            return { ok: true };
          }
        }
      }
      if (args.video) {
        const key = `videos/${uid("v")}.mp4`;
        await ctx.blobs.put(key, base64ToBytes(args.video.dataBase64), {
          contentType: args.video.mimeType || "video/mp4",
        });
        const url = await ctx.blobs.getUrl(key);
        let promptLabel = "生视频";
        let applied = false;
        await mutateCanvas(ctx, (canvas) => {
          applied = false;
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          // 并发重复回调：CAS 重放时复核完成尝试号，只应用一次、只记一次用量
          const effAttempt = args.attempt ?? node?.genAttempt ?? 0;
          if (node && !(effAttempt && (node.genCompletedAttempt ?? 0) >= effAttempt)) {
            applied = true;
            node.blobKey = key;
            node.url = url;
            node.contentType = args.video?.mimeType || "video/mp4";
            node.posterBlobKey = undefined;
            node.posterUrl = undefined;
            node.genCompletedAttempt = args.attempt ?? node.genAttempt ?? node.genCompletedAttempt;
            if (node.prompt) promptLabel = `生视频：${node.prompt.slice(0, 40)}${node.genInfo ? `（${node.genInfo.slice(0, 160)}）` : ""}`;
            markNodeDone(node, "Muse 原生生视频");
          }
        }, ownerProject.id);
        if (!applied) return { ok: true };
        await logUsage(ctx, "video", promptLabel, COSTS.video);
        // 成片海报帧：从刚落库的成片本地抽帧作节点缩略图（不耗额度）
        await attachVideoPoster(ctx, args.nodeId, ownerProject.id);
        // 长视频任务链接力只在所属项目为当前项目时推进；切走时成片已
        // 落回原项目，切回打开画布自愈会凭已授权批次继续接力/合成。
        const ownerAfter = await loadProjectById(ctx, ownerProject.id);
        const canvasAfter = parseCanvas(ownerAfter?.canvasJson ?? "{}");
        const isSegment = canvasAfter.longVideoProject?.batchSegmentIds.includes(args.nodeId) ?? false;
        if (ownerIsActive) await advanceLongVideoAfterSegment(ctx, args.nodeId);
        if (!isSegment || !ownerIsActive) await scheduleBalanceRefresh(ctx, "视频节点生成完成");
      } else {
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) {
            // 生成服务回传的英文解码错误翻译成准确说法：参考图在发起前已做
            // 转码校验，走到这一步的解码失败是服务侧异常，不是提示词问题。
            // errorAt 记录失败时刻：界面展示时间，用户能分辨这是刚失败的
            // 还是修复前留下的旧错误。原生视频失败不自动重试（避免静默
            // 多扣 ✦60），界面保留手动重新生成。
            const raw = args.error ?? "视频生成失败";
            markNodeError(node, (/decod/i.test(raw)
              ? "参考图在视频生成服务侧解码失败（发起前已通过格式校验，属服务侧异常），请直接重试；若多次失败请更换参考图。这不是提示词的问题，改提示词没用。"
              : raw
            ).slice(0, 300));
          }
        }, ownerProject.id);
        // 长视频分段失败：任务链暂停并落进度/对话说明，不静默断链
        const ownerAfter = await loadProjectById(ctx, ownerProject.id);
        const canvasAfter = parseCanvas(ownerAfter?.canvasJson ?? "{}");
        const isSegment = canvasAfter.longVideoProject?.batchSegmentIds.includes(args.nodeId) ?? false;
        if (ownerIsActive) await advanceLongVideoAfterSegment(ctx, args.nodeId);
        if (!isSegment || !ownerIsActive) await scheduleBalanceRefresh(ctx, "视频节点生成失败");
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  mergeVideos: defineAction({
    description: "把多选的多个视频节点按给定顺序真实拼接成一条视频（服务端 ffmpeg 拼接转码），产物落为一个新的视频节点。",
    privileged: [privilegedContracts.mergeVideos, privilegedContracts.extractBlobVideoPoster],
    request: z.object({
      clips: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        dataBase64: z.string().min(1).max(45_000_000),
      })).min(2).max(12),
      at: z.object({ x: z.number(), y: z.number() }),
      targetNodeId: z.string().max(64).optional(),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      nodeId: z.string().optional(),
      durationSec: z.number().optional(),
      clipDurations: z.array(z.number()).optional(),
    }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      for (const clip of args.clips) {
        const node = canvas.nodes.find((n) => n.id === clip.nodeId);
        if (!node || node.type !== "video" || !node.blobKey) {
          return { ok: false, error: `片段《${clip.title}》不存在或还没有成片` };
        }
      }
      const title = `合成视频（${args.clips.length} 段）`;
      const genInfo = `由 ${args.clips.length} 段合成，顺序：${args.clips.map((c) => `《${c.title}》`).join(" → ")}`.slice(0, 600);
      let nodeId = args.targetNodeId ?? "";
      await mutateCanvas(ctx, (c) => {
        const existing = nodeId ? c.nodes.find((n) => n.id === nodeId) : undefined;
        if (existing) {
          // 重新合成（分镜调序后）保留原标题与旧成片版本，不覆盖历史
          markNodeGenerating(existing, "merge");
          existing.clips = args.clips.map((clip) => clip.nodeId);
          existing.genInfo = genInfo;
        } else {
          nodeId = uid("n");
          c.nodes.push({
            id: nodeId,
            type: "video",
            x: Math.round(args.at.x),
            y: Math.round(args.at.y),
            w: 380,
            title,
            text: "",
            prompt: "",
            status: "generating",
            ratio: "landscape",
            camera: "无",
            clips: args.clips.map((clip) => clip.nodeId),
            genStage: "merge",
            genStageAt: Date.now(),
            genStartedAt: Date.now(),
            genInfo,
          });
          for (const clip of args.clips) {
            c.edges.push({ id: uid("e"), from: clip.nodeId, to: nodeId });
          }
        }
      });
      ctx.invalidateQueries();
      try {
        const merged = await ctx.executePrivileged(privilegedContracts.mergeVideos, {
          spaceDir: ctx.spaceDir,
          clips: args.clips.map((clip) => ({ dataBase64: clip.dataBase64 })),
        });
        const key = `videos/${uid("merged")}.mp4`;
        await ctx.blobs.put(key, base64ToBytes(merged.dataBase64), { contentType: "video/mp4" });
        const url = await ctx.blobs.getUrl(key);
        await mutateCanvas(ctx, (c) => {
          const node = c.nodes.find((n) => n.id === nodeId);
          if (node) {
            node.blobKey = key;
            node.url = url;
            node.contentType = "video/mp4";
            node.posterBlobKey = undefined;
            node.posterUrl = undefined;
            node.duration = Math.max(1, Math.round(merged.durationSec));
            node.genInfo = `${genInfo}；总时长约 ${merged.durationSec} 秒`.slice(0, 600);
            markNodeDone(node, "手动合成");
          }
        });
        await logUsage(ctx, "merge", `合成视频：${args.clips.length} 段拼接，总时长约 ${merged.durationSec} 秒`, 0);
        await attachVideoPoster(ctx, nodeId);
        ctx.invalidateQueries();
        return { ok: true, nodeId, durationSec: merged.durationSec, clipDurations: merged.clipDurations };
      } catch (e) {
        const message = e instanceof Error ? e.message : "视频合成失败";
        await mutateCanvas(ctx, (c) => {
          const node = c.nodes.find((n) => n.id === nodeId);
          if (node) markNodeError(node, `合成失败：${message}`);
        });
        ctx.invalidateQueries();
        return { ok: false, error: message, nodeId };
      }
    },
  }),

  agentChat: defineAction({
    description: "右侧 Agent：理解用户需求并回复。选题/方案/剧本/分镜等文本成果在聊天回复里完整给出（不自动建画布文本节点，用户明确说放到画布才建）；只有生成的图片/视频等媒体资产才落画布节点。会话项目状态（主题/主体类型/角色名单/阶段）持久化在画布里，每轮所有链路都读它继承上下文；用户说生成全部角色/动物时按名单逐个核对补齐缺失资产。三视图类生图的实际提示词逐字注入统一版式模板（左侧大近景+正/侧/背全身）。消息里的 @《标题》是引用画布已有节点作参考输入：新建节点后被 @ 节点自动连线接入，生成时按 @ 顺序作参考传入。单条视频一次可生成约 30 秒：30 秒内默认一段直出（1 个视频节点、提示词按 0–30 秒起承转合时间轴写节拍，有固定角色时先三视图→首帧→单段视频）；长视频意图（总时长>30 秒/明确多片段拼接成片）会自动激活 video-long-form 长视频生成 Skill：先说明硬限制与批次换算（60 秒=2 段、90 秒=3 段、单批最多 6 段约 180 秒）、先三视图定角色与分镜表、逐段生成后自动合成完整视频节点。Skill 只注入已启用项的核心规则：shared-visual-core 共享视觉核心（六段式/镜头卡/电影术语/图片写法/质检，适配 Muse 自家 30 秒模型）为推荐套、默认启用，用户停用（disabledSkillIds）后绝不注入，长视频自动激活同样服从停用；与已有 8 维度/角色一致性/长视频连贯重叠处以已有规则为准。",
    privileged: [
      privilegedContracts.searchWebImages,
      privilegedContracts.verifyRefBlob,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.normalizeImage,
      privilegedContracts.extractBlobVideoFrame,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.extractBlobVideoPoster,
      privilegedContracts.extractBlobVideoLastFrame,
    ],
    request: z.object({
      message: z.string().trim().min(1).max(8000),
      sessionId: z.string().max(64).default("default"),
      skillIds: z.array(z.string().max(64)).max(5).default([]),
      // 用户明确停用的 Skill：停用优先于启用名单，服务端绝不注入
      // （含长视频 Skill 的意图自动激活）。未停用也未启用的长视频
      // Skill 仍按长视频意图自动激活，保持既有行为。
      disabledSkillIds: z.array(z.string().max(64)).max(15).default([]),
      selectedNodeId: z.string().max(64).optional(),
      autoGenerate: z.boolean().default(true),
      // 输入框 @ 选择器选中时绑定的节点（id+标题）：@《标题》按 id 优先解析，
      // 同名节点靠 id 区分；手打的 @《标题》由服务端按标题匹配。
      mentionBindings: z
        .array(z.object({ id: z.string().max(64), title: z.string().max(120) }))
        .max(12)
        .default([]),
    }),
    response: z.object({ ok: z.boolean(), reply: z.string(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await repairLongVideoRegistration(ctx).catch(() => false);
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      // @ 引用先解析：被 @ 的节点是参考输入，不是生成目标。意图识别在剥离
      // @ 标记后的文本上做，引用标题里的关键词（如「三视图」）不能劫持意图。
      const { mentions, unresolved } = resolveAgentMentions(canvas, args.message, args.mentionBindings);
      const intentText = stripMentionTokens(args.message);
      const videoIntent = detectVideoGenIntent(intentText);
      const imageIntent = detectImageGenIntent(intentText);
      // Skill 开关：只注入已启用项；明确停用的绝不注入（停用优先于
      // 启用名单与意图自动激活）。共享视觉核心默认启用由客户端推荐套
      // 保证，服务端只认本轮名单——停用后直达/@引用扩写链同样不带。
      const disabledSkillIds = new Set(args.disabledSkillIds);
      const enabledSkillIds = args.skillIds.filter((id) => !disabledSkillIds.has(id));
      const sharedCoreEnabled = enabledSkillIds.includes(SHARED_VISUAL_CORE_ID);
      const agentArgs = { ...args, skillIds: enabledSkillIds, sharedCoreEnabled };
      // 长视频意图自动激活 video-long-form Skill（无需手动勾选，用户
      // 明确停用时除外）；手动启用时同样生效
      const longVideo = detectLongVideoIntent(intentText);
      const longFormActive = enabledSkillIds.includes("builtin-video-long-form")
        || (longVideo.active && !disabledSkillIds.has("builtin-video-long-form"));
      // 长视频模式：说「连贯/一镜到底/不要分镜」→连贯模式；说分镜/多场景
      // →分镜模式；未说明沿用已有进度模式，新项目默认分镜并在回执注明。
      const detectedMode = detectLongVideoMode(intentText);
      const effectiveMode: LongVideoMode = detectedMode
        ?? canvas.longVideoProject?.mode
        ?? "storyboard";
      const complexWorkflowSkill = enabledSkillIds.some((id) =>
        ["builtin-workflow", "builtin-image-storyboard", "builtin-video-multi-shot", "builtin-video-long-form"].includes(id),
      ) || longVideo.active;
      const unresolvedNote = unresolved.length
        ? `\n另外：你 @ 的${unresolved.map((t) => `《${t}》`).join("、")}在画布上没找到对应节点，这次没有作为参考——标题要和画布节点完全一致，或点输入框旁的 @ 从列表里选。`
        : "";
      // @引用 + 明确生成意图 → 确定性引用链：建新节点、被 @ 节点全部连线
      // 接入、参考按 @ 顺序真实传入。不经规划模型，避免引用对象被重生成。
      if (mentions.length && (videoIntent || imageIntent) && !complexWorkflowSkill) {
        try {
          const r = await runMentionGeneration(
            ctx, agentArgs, project.id, canvas, mentions, unresolved,
            videoIntent ? "video" : "image", intentText,
          );
          return { ok: true, reply: r.reply };
        } catch (e) {
          // 文本分类 API 扩写失败等：如实落对话，不悄悄改走 Muse
          const errText = e instanceof Error ? e.message : "生成失败";
          await db.insert(schema.chatMessages).values([
            { role: "user", content: args.message, sessionId: args.sessionId },
            { role: "assistant", content: `这次没能生成：${errText.slice(0, 300)}。没有改走其他渠道消耗额度；修好后点「重试上一条」，或在「模型分类 / API」把对应分类切回 Muse 原生。`, sessionId: args.sessionId },
          ]);
          await scheduleBalanceRefresh(ctx, "Agent 对话生成失败");
          ctx.invalidateQueries();
          return { ok: false, reply: "", error: errText };
        }
      }
      // 长视频续推：已有持久化进度且分段节点已建好时，用户说「继续 /
      // 生成完整的一分钟视频 / 做完剩下的」走确定性续推链——从进度接着
      // 推，不重新规划、不重建分镜表/资产、不重复说明整套方法。
      const existingProgress = canvas.longVideoProject;
      // 续推意图必须带明确的推进动作：只提「剧本/分镜/合成」等名词
      // （如问分镜表在哪、合成是什么意思）不能触发续跑烧额度。
      const resumeIntent = /(继续|做完|剩下的|下一批|续跑|接着(生成|做|推)|生成完整|做完整|完整的?(视频|成片)|合成(完整|成片|视频)|按(照)?(脚本|剧本|分镜)(生成|做))/.test(intentText)
        && !/^(请问|问一下|为什么|是什么|怎么回事|卡)/.test(intentText.trim());
      if (
        existingProgress && existingProgress.segmentNodeIds.length > 0
        && existingProgress.status !== "complete"
        && (longVideo.active || resumeIntent)
      ) {
        await mutateCanvas(ctx, (c) => {
          if (c.longVideoProject) {
            c.longVideoProject.launchRetryCount = 0;
            if (detectedMode && detectedMode !== c.longVideoProject.mode) {
              c.longVideoProject.mode = detectedMode;
              c.longVideoProject.modeNote = `用户本轮明确要求切换为${longVideoModeLabel(detectedMode)}`;
            }
          }
        });
        const batch = await startLongVideoBatch(ctx, args.sessionId, "agent-message");
        const freshProject = await loadProject(ctx);
        const freshCanvas = parseCanvas(freshProject.canvasJson);
        const freshProgress = freshCanvas.longVideoProject;
        const segNodes = (freshProgress?.segmentNodeIds ?? [])
          .map((id) => freshCanvas.nodes.find((n) => n.id === id))
          .filter((n): n is CanvasNode => Boolean(n));
        const doneCount = segNodes.filter((n) => n.blobKey).length;
        let reply: string;
        if (batch.allDone) {
          reply = `长视频《${existingProgress.title}》的 ${segNodes.length} 段已经全部生成完了，合成状态：${freshProgress?.status === "complete" ? "已自动合成完整视频节点，在画布上可以播放/下载" : "正在合成/已排队，合成结果会落成完整视频节点"}。本轮没有新建任何节点，也没有重复生成。`;
        } else if (batch.deferred) {
          reply = `长视频《${existingProgress.title}》续推已受理：下一段的参考图暂时还没就绪，系统已自动退避重试并会在就绪后自动发起，不用反复发消息，也不会重建分镜、图片和节点。已完成 ${doneCount}/${segNodes.length} 段。细节：${batch.deferred.slice(0, 300)}`;
        } else if (batch.blocked) {
          reply = `长视频《${existingProgress.title}》续推时卡住了：${batch.blocked.slice(0, 300)}。已完成的 ${doneCount}/${segNodes.length} 段都保留着，处理好后说「继续」我从卡住的那段接着推，不重做已完成的。`;
        } else if (batch.generating.length) {
          reply = `长视频《${existingProgress.title}》正在生成中（${batch.generating.map((t) => `《${t}》`).join("、")}），已完成 ${doneCount}/${segNodes.length} 段。任务链会自动接力下一段，本批齐了自动合成，不用反复发消息。`;
        } else {
          reply = `接着之前的进度推进《${existingProgress.title}》：已完成 ${doneCount}/${segNodes.length} 段，本轮已启动《${batch.started[0] ?? "下一段"}》，同一批 ${batch.batchCount} 段走${batch.routeLabel}，预计 Muse 消耗 ✦${batch.estimatedCost}，任务链会逐段自动接力，本批齐了自动合成完整视频${batch.remaining ? `；本批之后还剩 ${batch.remaining} 段在下一批，等你确认再生成` : ""}。没有重建分镜表，也没有重复生成已有资产。`;
        }
        await db.insert(schema.chatMessages).values([
          { role: "user", content: args.message, sessionId: args.sessionId },
          { role: "assistant", content: reply, sessionId: args.sessionId },
        ]);
        await logUsage(ctx, "agent", `Agent 长视频续推：${existingProgress.title}`, COSTS.agent);
        ctx.invalidateQueries();
        return { ok: true, reply };
      }
      // 找素材意图（区别于生成意图）：三路检索后列候选/直接插入，不走生成规划
      const material = await handleMaterialMessage(ctx, agentArgs, project.id, canvas);
      if (material) return { ok: true, reply: material.reply };
      // 「生成所有的动物/全部角色」→ 按会话项目状态的角色名单逐个核对补齐：
      // 缺几个补几个、本轮补完，不再只生 1–2 张让用户反复说「继续」。
      // 名单为空（状态还没建立）时不拦截，落到规划链先把剧本与名单定下来。
      if (detectAllAssetsIntent(intentText) && args.autoGenerate) {
        const all = await runAllCharacterAssets(ctx, args, project.id, canvas);
        if (all) return { ok: true, reply: all.reply };
      }
      // 明确生图意图（如「生成一个老人的三视图」「生成一张城市夜景图」）走确定性直达链：
      // 不依赖规划模型是否返回 add_image，保证真实生成并落图片节点；多步工作流类 Skill 除外。
      if (imageIntent && args.autoGenerate && !complexWorkflowSkill) {
        let direct: { reply: string };
        try {
          direct = await runDirectImageGeneration(ctx, agentArgs, project.id, canvas);
        } catch (e) {
          const errText = e instanceof Error ? e.message : "生图失败";
          await db.insert(schema.chatMessages).values([
            { role: "user", content: args.message, sessionId: args.sessionId },
            { role: "assistant", content: `这次没能生图：${errText.slice(0, 300)}。没有改走其他渠道消耗额度；修好后点「重试上一条」，或在「模型分类 / API」把对应分类切回 Muse 原生。`, sessionId: args.sessionId },
          ]);
          await scheduleBalanceRefresh(ctx, "Agent 对话生图失败");
          ctx.invalidateQueries();
          return { ok: false, reply: "", error: errText };
        }
        if (unresolvedNote) {
          await db.insert(schema.chatMessages).values([
            { role: "assistant", content: unresolvedNote.trim(), sessionId: args.sessionId },
          ]);
          ctx.invalidateQueries();
          return { ok: true, reply: direct.reply + unresolvedNote };
        }
        return { ok: true, reply: direct.reply };
      }
      // 上下文：本会话完整历史（旧摘要+近期原文）+ 当前项目全部节点清单、
      // 连线、关键节点内容摘要与长视频进度 + 持久化的会话项目状态（主题/
      // 主体类型/角色名单/阶段）。每轮都带入，不把新消息当新任务。
      const historyText = await buildSessionHistoryText(ctx, args.sessionId);
      const canvasSummary = buildCanvasContextText(canvas);
      const projectStateText = buildProjectStateText(canvas, args.sessionId);

      const planSchema = z.object({
        reply: z.string(),
        // 本轮更新后的项目状态：主题/主体类型/已选方案/角色名单/场景/阶段。
        // 服务端合并持久化，下一轮所有链路据此继承，不靠对话摘要猜。
        project: z
          .object({
            theme: z.string().max(120).optional(),
            subjectKind: z.string().max(20).optional(),
            selectedTitle: z.string().max(120).optional(),
            characters: z
              .array(
                z.object({
                  name: z.string().max(40),
                  species: z.string().max(40).default(""),
                  description: z.string().max(800).default(""),
                }),
              )
              .max(20)
              .optional(),
            scenes: z
              .array(
                z.object({
                  name: z.string().max(60),
                  description: z.string().max(800).default(""),
                }),
              )
              .max(20)
              .optional(),
            stage: z.string().max(20).optional(),
          })
          .optional(),
        actions: z
          .array(
            z.object({
              type: z.enum(["add_text", "add_image", "add_video", "add_config", "update_node", "delete_node", "connect", "arrange"]),
              title: z.string().max(60).optional(),
              content: z.string().max(8000).optional(),
              prompt: z.string().max(2000).optional(),
              fromTitle: z.string().max(60).optional(),
              toTitle: z.string().max(60).optional(),
            }),
          )
          .max(24),
      });

      const upstreamIds = new Set<string>();
      if (args.selectedNodeId) {
        const queue = [args.selectedNodeId];
        while (queue.length) {
          const cur = queue.pop() as string;
          for (const e of canvas.edges.filter((x) => x.to === cur)) {
            if (!upstreamIds.has(e.from)) { upstreamIds.add(e.from); queue.push(e.from); }
          }
        }
      }
      const refNodes = canvas.nodes.filter((n) => n.id === args.selectedNodeId || upstreamIds.has(n.id));
      const refText = refNodes.length
        ? refNodes.map((n) => `- [${n.type}] 《${n.title}》${n.id === args.selectedNodeId ? "（当前选中）" : "（上游）"}${n.text ? ` 文本：${n.text.slice(0, 600)}` : ""}${n.prompt ? ` 提示词：${n.prompt.slice(0, 300)}` : ""}${n.url ? "（已有媒体）" : ""}`).join("\n")
        : "（无选中引用）";
      const builtinSkills: Record<string, { name: string; content: string }> = {
        [SHARED_VISUAL_CORE_ID]: { name: "shared-visual-core · 共享视觉核心", content: SHARED_VISUAL_CORE_CONTENT },
        "builtin-core": { name: "core · 通用创作", content: "通用创作总控：先判断用户要的是文本、图片还是视频，再选最短路径落节点。执行契约：每个产物一个节点、节点标题简短可引用、上下游用 connect 连线；提示词统一按「主体+动作/状态+场景+光线+镜头+风格」结构写；不确定的细节在 reply 里说明，不编造已生成的结果。" },
        "builtin-workflow": { name: "workflow · 创作工作流", content: "端到端工作流编排：顺序是「想法 → 剧本/分镜（先在 reply 里完整给出）→ 角色参考图 → 首帧图片 → 视频」，每一步产出是下一步输入。时长口径：单条视频一次可生成约 30 秒，30 秒内只建 1 个视频节点一段直出（提示词按 0–30 秒起承转合时间轴写节拍），总时长>30 秒才分段（每段≤30 秒）。执行契约：文本成果只进 reply 与项目状态，不建文本节点（除非用户明确要求放到画布）；媒体节点逐级连线（受单次生图4张/生视频1条上限约束，长视频同批最多 6 段由任务链接力，超出的节点先建好并在 reply 说明待生成），节点标题带步骤序号。"},
        "builtin-script": { name: "script · 剧本开发", content: "短视频剧本：默认按 30 秒单段写起承转合时间轴（0–6 秒钩子、6–15 秒冲突推进/信息增量、15–24 秒转折或高潮、24–30 秒结尾反转或行动引导）；台词口语化、单句不超过 20 字，30 秒口播约 110–130 字；标注每个节拍的时间段与画面。总时长>30 秒才拆段（每段≤30 秒，如 60 秒=2 段）。执行契约：完整剧本直接写进 reply（Markdown 排版），并把全部主角登记进 project.characters、阶段推进到「剧本」；不建文本节点（除非用户明确说放到画布），不直接生图。"},
        "builtin-image": { name: "image · 图片生成", content: "单图生成：把需求扩写成英文生图提示词，结构为「主体细节、场景、光线、构图/景别、风格、画质词」，负面约束写进提示词尾部（no text, no watermark 等）。执行契约：建图片节点并自动生成；用户给了比例/风格时严格遵守，标题概括画面主体。" },
        "builtin-image-storyboard": { name: "image-storyboard · 分镜图", content: "分镜图序列：先在 reply 里完整给出分镜脚本（镜号/景别/画面/台词/运镜），再为每个镜头建图片节点，图片提示词重复同一角色与场景的关键特征保证连贯，镜头间景别有变化。执行契约：分镜图连线引用角色三视图；图多于 4 张时先建全部节点、自动生成前 4 张并说明；分镜脚本不建文本节点（除非用户明确要求放到画布）。" },
        "builtin-image-character-sheet": { name: "image-character-sheet · 角色设定图", content: "角色定妆：角色外观设定（脸型/发型或毛色花纹/服装/配饰/体型）先写进 reply 并登记进 project.characters，再建三视图图片节点。三视图版式由系统逐字注入统一模板，prompt 只写角色外观：横版宽图从左到右——(1) 左侧约三分之一宽的大近景照（人物为正面面部特写，宠物为头部/面部大近景）、(2) 正面全身站姿、(3) 正侧面全身站姿、(4) 背面全身站姿；四个形象是同一个角色，外观特征完全一致；中性站姿、全身完整入镜不裁切；浅色纯背景、无道具、无文字标签；风格跟随用户描述，没指定时按角色描述推断、不写死动漫风。执行契约：不建设定文本节点（除非用户明确要求放到画布）；后续镜头连线引用三视图图片并在提示词重复关键外观特征；多镜头时镜头方向可变、角色不变。" },
        "builtin-video": { name: "video · 视频生成", content: "视频生成总控：单条视频一次可生成约 30 秒，默认 30 秒一段直出、只建 1 个视频节点。中文视频提示词按「人物锁定（逐字复用）+场景+起承转合时间轴节拍+镜头运动+音频+硬性约束」写：0–6 秒起（钩子/建立）、6–15 秒承（推进）、15–24 秒转（变化/高潮）、24–30 秒合（收尾落点），每个节拍写清动作起止与运镜，节拍间方向与光线连续；用户给了更短时长时节拍等比缩放。总时长>30 秒才走 video-long-form 分段。执行契约：建 1 个视频节点并自动发起生成；有固定角色时先三视图→首帧图→单段视频顺序生成；有参考图片节点时连线到视频节点，并在 reply 说明可在视频节点把该图设为首帧参考图真实传入生成。"},
        "builtin-video-single-shot": { name: "video-single-shot · 单镜头视频", content: "单镜头一镜到底（单条最长约 30 秒）：一个连续镜头内完成叙事，提示词按时间轴节拍写清起始画面、主体运动轨迹、镜头运动（推/拉/摇/跟/环绕）与结束画面，不切镜；30 秒版节拍：0–6 秒建立、6–15 秒推进、15–24 秒转折、24–30 秒收尾停留。执行契约：只建 1 个视频节点（默认 30 秒），提示词包含明确的起止状态与运镜路径；超过 30 秒的连续叙事走 video-long-form 连贯模式末帧接力。"},
        "builtin-video-multi-shot": { name: "video-multi-shot · 多镜头视频", content: "多镜头剪辑式视频：单条最长约 30 秒，30 秒内的多镜头优先写进同一条视频的提示词时间轴（0–6/6–15/15–24/24–30 秒节拍内切镜，注明每镜景别/动作/运镜），只建 1 个视频节点一段直出，不逐镜拆节点。执行契约：单次自动生成这 1 条；用户明确要逐镜独立节点对比时才逐镜建节点。分工：总时长超过 30 秒、需要多片段逐段生成再拼接成一部完整长片的，走 video-long-form 长视频生成 Skill，不用本 Skill。"},
        "builtin-video-long-form": { name: "video-long-form · 长视频生成", content: [
          "多片段长视频成片流程（总时长 > 30 秒、需要多条拼接时用本 Skill；30 秒内一段直出不用本 Skill，用户明确要求拆段拼接除外）。",
          "【硬限制】单条视频一次可生成约 30 秒；30 秒内默认一段直出（1 个节点、不拆段、不合成）。总时长>30 秒才分段，每段≤30 秒（末段取余数，如 45 秒=30+15）；每条用户消息最多生成 6 条视频，单批最多约 180 秒；不能用后台/定时/旁聊绕过。超过 180 秒必须分批：每批生成并拼接后等用户发「继续」再做下一批。开工前先换算总时长→条数/批次并在 reply 开头告诉用户（例：60 秒=2 条 1 批，90 秒=3 条 1 批，180 秒=6 条 1 批，210 秒=7 条 2 批），并提前拆好全部片段的分镜提示词。每段提示词内部再按本段时长写起承转合时间轴节拍（30 秒段：0–6/6–15/15–24/24–30 秒）。",
          "【先定角色】先生成主角三视图设定图（四联：左侧大头近景约占 1/3 宽 + 正面全身 + 正侧面全身 + 背面全身，同一服装/比例/配色）；之后每条视频都带三视图作参考。角色特征描述（锁定词）逐字照用、不缩写；颜色写 RGB 范围；描述顺序：脸→眼睛→眉鼻唇→头发→左右特征（只在一侧、另一侧明确写没有任何）→上身→下身→鞋→材质。双主角各一份独立锁定词。皮肤按年龄性别分开写；妆容在视频提示词里写得比定格图更淡。小道具只做固定场景物、不手持跨段；删掉会召唤新物体的词（如腕部全息）。一致性优先动漫风，写实风格要在 reply 提示更易漂移。",
          "【分镜表】先在 reply 里完整给出分镜表（每幕列 场景/动作/机位/接点判定/路线（首帧图或无首帧）/声音/首帧图状态），并存入项目状态供续推；不自动建分镜文本节点（除非用户明确说放到画布）。用户确认后再逐段生成；用户已给完整脚本且明确直接生成时可跳过确认。动作设计遵循实测规律：站定正对镜头近景最稳，大动作拆成小步，侧背/转身/跳舞易漂移、尽量避免或拆解。",
          "【接点判定】每个接点在生成前判定并写进分镜表：续=同人同景同机位、动作未完直接续；切=动作继续但换机位，方向不反；匹配=形状/构图/动作呼应衔接；搭桥=用低信息共同状态遮住切点。不默认尾帧硬接，不保机位相同，保人物、动作方向、动作节点。",
          "【首帧图路线】默认每段先生成分镜首帧图：第 1 段输入三视图+原始参考；第 2 段起输入上一段尾帧+三视图+原始参考，传图顺序与用途在提示词里写清。首帧图提示词与视频的场景/光线/机位一致，只写开头姿势。生成后核对脸/头发/服装/道具/背景/朝向，不过关只改一个变量重生成，不过关不生成视频。尾帧里丢掉或变了的东西，要在下一段首帧图提示词里明写修回；禁止凭想象描述尾帧。例外：同场景同机位续走可无首帧图，直接用三视图+上一段尾帧生成，提示词注明尾帧是软参考、非锁定；换场景必须用首帧图。每段走哪条路线写进分镜表。尾帧只能作参考图、不是首帧，禁止声称首帧锁定；截尾帧后要打开核对景别/位置/姿势/道具/背景/光影/朝向与漂移。",
          "【每段提示词三段式】1) 参考图清单：逐项写实际看到的尾帧/首帧图内容与漂移点；2) 保留项：角色形象全文逐字复述、道具位置与状态、场景光影、具体禁止清单（眼睛不变色、无文字/标志/徽标、无额外装置、关键配件每帧都在、左右特征只在一侧）；3) 本段新变化按时间轴节拍写（30 秒段：0–6 秒起、6–15 秒承、15–24 秒转、24–30 秒合；更短段等比缩放），每节拍写动作起止+镜头运动，并写明如何承接上一段的结束状态、段尾动作放缓以易承接姿态收尾。角色词/故事/机位/质感/硬约束分块写、不混写。",
          "【两种模式·必须在分镜表注明用哪种】A 分镜模式（默认，多场景/剧情）：每段独立首帧图、切镜衔接，每段建首帧图节点并连三视图→首帧→视频。B 连贯模式（一镜到底式，用户说连贯/一镜到底/不要分镜时用）：只建第 1 段首帧图节点，后续段禁止建/生成预置首帧图——每段完成后系统抽真实末帧作下一段首帧/强参考，段提示词写明承接上一段末尾动作/机位/光线、只写新增变化、人物锁定逐字复用；合成剪冻结头帧+硬切+一次转码并报帧差。未说明模式默认 A 并在分镜表注明可切换。",
          "【严格串行顺序门】生成顺序：全部角色三视图成功 → 首帧图（生成时带对应三视图作参考，图片 API 不支持参考时提示词逐字锁定人物）→ 逐段视频 → 合成。三视图或首帧失败/未完成时后续一律不发起，系统会停链明示；规划时不要把视频段排在三视图/首帧之前，也不要声称已并行生成。画布上依次落：三视图节点、首帧图节点（连贯模式只有第 1 段）、各段视频节点，并连线关联。全部片段生成完后自动按顺序拼接成完整视频节点；多批时每批先合成，全部批次完成后再合成总片。",
          "【平台执行契约】单条消息内：分镜表先在 reply 里完整给出并存入项目状态（不建分镜文本节点，除非用户明确要求放到画布）；再建好三视图节点、本批各段的首帧图/视频节点并连线（已有同名/同角色/同段号节点一律复用、不重建）；普通图片一次最多自动生成 4 张。视频分段登记进长视频进度后，同一批（最多 6 段）由服务端任务链逐段顺序接力生成：一段完成自动发起下一段，本批齐了自动合成完整视频，不需要用户逐段发「继续」；超过 6 段的下一批才等用户说「继续」。禁止声称未生成的段已生成，禁止声称「一条消息只能生成 1 条视频」。",
          "【交片自检与汇报】抽每个接点第 1 秒与段中帧、每段约 3/10/18/27 秒帧（30 秒段的节拍中点），核对脸/头发/服装/眼睛颜色/关键配件/道具/文字标志；能自动核对的做，不能的如实说明，不许只报成功。汇报用结构化 Markdown：本批幕次与接点判定、规格（总时长/条数/批次/每段秒数）、每段实际传图清单、漂移与修复、自检结果、已知限制。",
        ].join("\n") },
        "builtin-video-extension": { name: "video-extension · 视频延展", content: "在已有视频/图片基础上延展：引用选中节点与其上游，续写下一段（单段最长约 30 秒）动作或换角度重拍同一主体，保持角色与场景一致，提示词写明与上一段的衔接点并按 0–30 秒时间轴写节拍。执行契约：新建 1 个视频节点并从原节点连线过来；无选中节点时先在 reply 请用户选中要延展的节点，不凭空新建无关内容。"},
        "builtin-video-editing": { name: "video-editing · 视频剪辑", content: "剪辑编排：把画布已有图片/视频节点按叙事顺序整理并依次连线，给出每段时长与转场建议文本节点。执行契约：优先复用已有媒体节点，不重复生成；缺镜头时才补建图片/视频节点并标注缺口。" },
        "builtin-audio": { name: "audio · 音频", content: "音频方案：对白/旁白文案、BGM 风格与音效点。执行契约：台词与旁白写成文本节点（标注语气、停顿、预计时长），BGM/音效需求写成文本节点并连线到对应视频节点；不声称已生成音频文件（音频需用户上传到音频节点）。" },
        "builtin-organize": { name: "organize · 画布整理", content: "整理画布：按连线关系从左到右分层排布（arrange 动作即按此规则执行：源节点在左、下游逐列向右，不同工作流上下分块，孤立节点单独成块）、补齐明显缺失的连线，标题不规范时用 update_node 改名。执行契约：必须包含 arrange 动作；只整理不生成新媒体，不删除任何节点（除非用户明确要求）。" },
        "builtin-materials": { name: "materials · 找素材", content: "找现成素材而不是生成：检索资产库（其他项目已生成/已上传媒体与预设）、当前/其他项目节点、公开网络图片，列出带来源的候选，用户点选或说「都放上去/前3张放上去」后插入画布；明确数量并说放到画布时直接插入。执行契约：网络图片下载转存并标注来源页面，搜不到如实说，绝不用生成图冒充搜索结果。" },
      };
      // 共享视觉核心按需注入：本轮与图片/视频/分镜/剧本/角色相关才带
      // 入规划提示，纯文本闲聊/整理/找素材不整包塞入（防文本 API 超时）；
      // 停用时 sharedCoreEnabled=false，任何链路都不注入。
      const selectedNode = args.selectedNodeId
        ? canvas.nodes.find((n) => n.id === args.selectedNodeId)
        : undefined;
      const sharedCoreRelevant = sharedCoreEnabled && (
        videoIntent || imageIntent || longVideo.active || mentions.length > 0
        || selectedNode?.type === "image" || selectedNode?.type === "video"
        || /(视频|图片|生图|分镜|剧本|脚本|镜头|角色|海报|封面|动画|短片|画面|提示词|三视图|设定图)/.test(intentText)
      );
      const activeSkills = [
        // 长视频意图自动激活：未手动启用也注入长视频 Skill 契约
        // （用户明确停用时 longFormActive=false，不注入）
        ...(longFormActive && !enabledSkillIds.includes("builtin-video-long-form")
          ? [builtinSkills["builtin-video-long-form"] as { name: string; content: string }]
          : []),
        ...enabledSkillIds
          .filter((id) => builtinSkills[id] && (id !== SHARED_VISUAL_CORE_ID || sharedCoreRelevant))
          .map((id) => builtinSkills[id] as { name: string; content: string }),
        ...canvas.skills.filter((sk) => enabledSkillIds.includes(sk.id)),
      ];
      const skillText = activeSkills.length
        ? activeSkills.map((sk) => `### Skill：${sk.name}\n${sk.content.slice(0, 6000)}`).join("\n\n")
        : "";

      const mentionText = mentions.length
        ? mentions
            .map((m) => `- [${m.kind}] 《${m.node.title}》${m.node.url ? "（已有媒体）" : ""}${m.node.text ? ` 文本：${m.node.text.slice(0, 300)}` : ""}`)
            .join("\n")
        : "（无）";
      let plan: z.infer<typeof planSchema>;
      try {
        plan = await ctx.inference.complete(
          `${skillText ? `已启用 Skill（只注入已启用项的核心规则；共享视觉核心只取本轮模态相关段，用户当前要求优先）：\n${skillText}\n\n` : ""}对话历史：\n${historyText || "（无）"}\n\n会话项目状态（持久化，必须继承）：\n${projectStateText}\n\n当前画布节点：\n${canvasSummary}\n\n引用节点（选中+上游）：\n${refText}\n\n用户 @ 引用（参考输入，不是生成目标）：\n${mentionText}\n\n用户新消息：${args.message}`,
          {
            schema: planSchema,
            system: [
              "你是视频生成画布右侧的 Agent，能直接控制画布：添加图片/视频/生成配置节点、连接节点、整理画布。",
              ...(sharedCoreRelevant
                ? ["【共享视觉核心已启用】只取与本轮模态相关段：视频按六段式骨架+镜头卡（主运镜≤2 种）+精简电影术语（技术词≤8）写 30 秒一段直出提示词；图片按主体/构图/光线/风格/文字渲染/参考图分工写。与已有 8 维度/角色一致性逐字 RGB/长视频连贯重叠处以已有规则为准，不重复堆叠。"]
                : []),
              "【方案在聊天、生成才上画布】选题、方案、剧本、脚本、分镜、角色/场景设定说明等文本成果，一律在 reply 里用 Markdown 完整给出全文（标题/列表/分段排版），不要只给摘要、不要把全文塞进画布文本节点。默认不要用 add_text 建文本节点；只有用户明确说「放到画布/建文本节点/插入画布」时才用 add_text。只有真正生成的媒体资产（角色图、场景图、图片、视频、音频）才用 add_image/add_video 落画布节点。同一句同时要脚本+资产时：reply 先给完整脚本，再给资产动作，顺序不能反。",
              "【项目状态继承，必须遵守】先读「会话项目状态」：当前主题、主体类型、角色名单、已选方案、已定稿剧本、当前阶段都是既定事实。用户后续消息省略主语时默认继承——例如项目主体是宠物时，用户说「设计武林决斗、把人物资产做出来」，做的是宠物版武林决斗、资产是名单里的宠物角色，绝不能生成人类角色；用户口中的「人物资产」在宠物项目里就是角色资产。只有用户明确说换题材/换角色/换主体时才改。每轮都要在 project 字段返回更新后的完整项目状态（主题、主体类型、已选方案、全部角色名单含物种与设定、场景、阶段）；写了剧本就把剧本里的全部主角逐个登记进 characters（名字+物种+外观/性格设定），不要漏。",
              "用户要求创作、生成、添加、修改画布内容时，给出 actions 并在 reply 里说明做了什么（文本成果给全文，见上）；只是提问聊天时 actions 给空数组，正常回答。用户没要求生成视频时不要建视频节点、不要发起视频生成（只要脚本+资产就只做脚本+资产）。",
              "消息里的 @《标题》是用户对画布已有节点的引用：被引用的节点是参考输入，禁止把引用对象本身重新生成一遍（例如引用《X三视图》不等于要生成三视图），生成目标以用户的文字描述为准；若新建了图片/视频/生成配置节点，用 connect 把引用节点连到新节点作为上游参考。",
              "add_image 的 prompt 写详细英文生图提示词（主体、场景、光线、风格）；add_video 的 prompt 写详细中文视频提示词（主体动作、场景、运镜）；角色/场景参考图用 add_image 建图片节点，prompt 写英文参考图提示词。三视图/设定图的 prompt 只写角色外观，版式由系统逐字注入统一模板（左侧大近景+正/侧/背全身），不要改写版式。",
              "connect 用 fromTitle/toTitle 引用节点标题（可以是本次新建的节点）。一次最多生成 4 张图、1 条普通视频（长视频同批最多 6 段由任务链接力）；需要更多时先建节点并在 reply 说明。",
 "单条视频一次可生成约 30 秒。用户要的视频总时长 ≤30 秒（或没说时长）时，只建 1 个视频节点一段直出，禁止拆成第1段/第2段/第3段多个节点、禁止为它建合成步骤；add_video 的 prompt 按起承转合时间轴写节拍（30 秒：0–6 秒起、6–15 秒承、15–24 秒转、24–30 秒合；更短时长等比缩放），每节拍写动作起止+镜头运动，人物锁定词逐字复用。有固定角色时顺序仍是三视图→首帧图→这 1 个视频节点。总时长>30 秒才拆段：每段≤30 秒（60 秒=2 段、90 秒=3 段、末段取余数），段标题用第N段。",
              "update_node 用 title 定位已有节点，content/prompt 为新值；delete_node 用 title 定位要删除的节点（仅用户明确要求删除时）；add_config 是生成配置节点（汇总上游批量生成）。",
              "用户要找现成素材/参考图（而非生成）时不要用 add_image 生成冒充搜索结果：actions 给空数组，reply 引导用户说「帮我找一些 XX 素材」或用 /找素材 关键词，系统会检索资产库、项目节点与网络图片。",
              "用户明确要生成图片/三视图/设定图时，actions 必须包含带英文 prompt 的 add_image 动作，不能只给 add_text 写方案、也不能只在 reply 里描述画面。",
              "【上下文与复用，必须遵守】先读对话历史与画布现状再规划：已有的剧本、分镜表、角色/场景资产（三视图等）、已生成或待生成的分段视频都必须复用——用 connect 把已有节点连到新节点、或用 update_node 补内容，禁止再用 add_* 新建同名/同角色/同段号的节点。只有确实缺失的才新建（例如已有林晓、泽塔三视图、只缺朵朵时，只补朵朵一个）。用户明确说重新做/换一版时才新建并在标题标注新版。",
              "【长视频续做】画布已有分镜表和分段节点时，用户说继续/生成完整/做完剩下的，是在已有进度上续推：不要重写分镜表、不要重建资产、不要在 reply 里重复整套方法说明，只报告本轮推进了哪几段、还剩哪几段。分段视频节点按段号一一对应已有节点，缺哪段补哪段。",
              "【批次口径】长视频（>30 秒）同一批最多 6 段（约 180 秒），6 段会在同一批内由任务链逐段顺序生成并自动合成，不要声称「一条消息只能生成 1 条视频」；30 秒内一段直出不进批次。单条消息自动生成的普通图片最多 4 张。用户说「生成所有的动物/全部角色」时按角色名单逐个核对：缺哪个补哪个，不要把已有但未对应具体角色的泛用图算作某个角色的资产。",
              longFormActive
? `本轮模式=${longVideoModeLabel(effectiveMode)}${detectedMode? "（用户明确要求）": "（未说明时默认分镜，或沿用已有进度）"}，分镜表开头必须注明模式。${effectiveMode === "continuous"? "连贯模式：只建第 1 段首帧图节点，后续段不要建首帧图节点；每段提示词写承接上一段末尾动作/机位/光线、只写新增变化、人物锁定逐字复用。": "分镜模式：本批每段建一张首帧图节点（标题含第N段首帧图），三视图连到首帧、首帧连到对应视频段。"}生成顺序严格串行：三视图→首帧→逐段视频（每段≤30 秒）→合成，actions 顺序也按此排。`
: "本轮不是长视频：总时长 ≤30 秒只建 1 个视频节点一段直出（不要第N段标题、不要合成）。有固定角色且画布上还没有三视图/首帧图时，先建三视图图片节点、再建首帧图节点、最后建这 1 个视频节点并依次连线，actions 顺序按此排；没有固定角色可直接建视频节点。",
              "reply 用简体中文：文本成果（选题/剧本/分镜/设定）给全文并用 Markdown 排版，操作说明简洁直接；不要提 JSON 或内部机制。",
            ].join("\n"),
            timeout_secs: 90,
          },
        );
      } catch (e) {
        // 规划失败不无声卡住：生图意图改走直达生成链；其他意图把失败写进对话并明确报错可重试
        if (imageIntent && args.autoGenerate) {
          try {
            const direct = await runDirectImageGeneration(ctx, agentArgs, project.id, canvas);
            return { ok: true, reply: direct.reply };
          } catch { /* 落到下方统一报错 */ }
        }
        const errText = e instanceof Error ? e.message : "Agent 响应失败";
        await db.insert(schema.chatMessages).values([
          { role: "user", content: args.message, sessionId: args.sessionId },
          { role: "assistant", content: `这次处理失败了：${errText.slice(0, 200)}。可以点下方「重试上一条」再试一次；如果反复失败，换个更短的说法试试。${unresolvedNote}`, sessionId: args.sessionId },
        ]);
        if (imageIntent || videoIntent) await scheduleBalanceRefresh(ctx, "Agent 对话生成失败");
        ctx.invalidateQueries();
        return { ok: false, reply: "", error: errText };
      }

      // 长视频 Skill 激活时，回执最前面确定性标注已调用与限制/批次换算
      if (longFormActive) {
        plan.reply = `${longVideoHeader(longVideo, effectiveMode, detectedMode !== null)}\n\n${plan.reply}`;
      }

       // 30 秒防拆段守卫（确定性，不靠规划模型自觉）：总时长 ≤30 秒且
// 用户没明确要求拆段时，规划若仍建出多个「第N段」视频节点，只保留
// 第一个、其余丢弃——30 秒一段直出，不拆 3 段、不进长视频链。
const singleClipSeconds = parseDurationSeconds(intentText);
if (
singleClipSeconds!== null && singleClipSeconds <= SINGLE_CLIP_MAX_SECONDS
&&!longVideo.explicitSplit &&!longFormActive
) {
const segVideoActions = plan.actions.filter(
(a) => a.type === "add_video" && segmentNumberOf(a.title?? "")!== null,
);
if (segVideoActions.length >= 2) {
let kept = false;
plan.actions = plan.actions.filter((a) => {
if (a.type === "add_video" && segmentNumberOf(a.title?? "")!== null) {
if (kept) return false;
kept = true;
}
return true;
});
plan.reply += `\n\n（时长口径：${singleClipSeconds} 秒在单条约 30 秒上限内，已按一段直出只建 1 个视频节点，不拆段、不合成；提示词按起承转合时间轴节拍推进。）`;
}
}
// 执行动作
const titleToId = new Map<string, string>();
      for (const n of canvas.nodes) titleToId.set(n.title, n.id);
      const maxX = canvas.nodes.reduce((m, n) => Math.max(m, n.x + n.w), 0);
      let cursorX = canvas.nodes.length ? maxX + 80 : 80;
      let cursorY = 80;
      const imageJobs: { nodeId: string; prompt: string; queuedAttempt?: number; queuedAt?: number }[] = [];
      const videoJobs: { nodeId: string; prompt: string }[] = [];
      const createdNodes: CanvasNode[] = [];
      const reusedNodes: CanvasNode[] = [];
      // 聊天优先守卫：文本成果（选题/方案/剧本/分镜/设定）默认不落画布文本
      // 节点——内容改附到 reply 全文展示，并存入会话项目状态；只有用户明确
      // 说放到画布/建文本节点时才真正建节点。
      const explicitTextNode = detectExplicitTextNodeRequest(intentText);
      const droppedTexts: { title: string; content: string }[] = [];
      // 用户明确要求重做/换一版时才允许新建同名节点，否则执行层强制查重
      const redoIntent = /(重新生成|重新做|重做|换一版|再做一版|新版本|另做一版)/.test(intentText);
      const categoryReuse = !redoIntent && (longFormActive || /(继续|对应|这个|已有|完整|续|补)/.test(intentText));
      // 分段批次识别（不依赖本条消息的措辞）：画布已有分段 + 本轮规划的
      // 分段动作合计 ≥2 时，这批分段就是一个长视频批次，必须走持久化
      // 进度 + 任务链接力，绝不能掉进普通单条 videoJobs（上限 1 条）。
      // 生产实证（2026-12-09.13）：用户说「按照脚本生成视频」——无时长、
      // 无长视频关键词，longFormActive=false——6 段只发出第 1 段（走的
      // 还是普通路径），进度从未登记，第 1 段完成后的接力因无进度立即
      // 返回，其余 5 段永远 idle、无错误无消息，静默断链；回执里「6 段
      // 同批自动合成」只是规划模型的文字，执行层从未兑现。
      const segmentBatchActive = longFormActive
        || (filterSegmentsForProject(canvas, classifyCanvas(canvas).segments).length
          + plan.actions.filter((a) => a.type === "add_video" && segmentNumberOf(a.title ?? "") !== null).length) >= 2;
      // 本轮生图任务入队时的节点状态：长视频首帧图不在本轮队列生成
      // （交给顺序门在三视图全部成功后带参考逐张生成），只能标排队
      // 待生成——旧版一律预标 generating 又把首帧任务过滤掉，顺序门
      // 便无限等待一张从未发起的图，整链假生成中卡死（2026-12-16
      // 连贯模式实证）。其余本轮真要生成的图才标 generating 并带
      // 时间戳，僵死判定才有据可依。
      const queueImageJobNode = (n: CanvasNode) => {
        if ((longFormActive || segmentBatchActive) && isFirstFrameNode(n)) {
          n.status = "idle";
          n.genStage = "queued";
          n.genStageAt = Date.now();
          n.genStartedAt = undefined;
          n.error = undefined;
          n.errorAt = undefined;
        } else {
          n.status = "generating";
          n.genStage = "queued";
          n.genStageAt = Date.now();
          n.genStartedAt = Date.now();
          n.error = undefined;
          n.errorAt = undefined;
        }
      };

      for (const action of plan.actions) {
        if (action.type === "arrange") {
          const positions = layoutCanvasByEdges(canvas.nodes, canvas.edges);
          for (const node of canvas.nodes) {
            const p = positions.get(node.id);
            if (p) { node.x = p.x; node.y = p.y; }
          }
          continue;
        }
        if (action.type === "connect") {
          const from = action.fromTitle ? titleToId.get(action.fromTitle) : undefined;
          const to = action.toTitle ? titleToId.get(action.toTitle) : undefined;
          if (from && to && from !== to && !canvas.edges.some((e) => e.from === from && e.to === to)) {
            canvas.edges.push({ id: uid("e"), from, to });
          }
          continue;
        }
        if (action.type === "update_node" && action.title) {
          const target = canvas.nodes.find((n) => n.title === action.title);
          if (target) {
            if (action.content !== undefined) target.text = action.content.slice(0, 20000);
            if (action.prompt !== undefined) target.prompt = action.prompt.slice(0, 4000);
          }
          continue;
        }
        if (action.type === "delete_node" && action.title) {
          const target = canvas.nodes.find((n) => n.title === action.title);
          if (target) {
            canvas.nodes = canvas.nodes.filter((n) => n.id !== target.id);
            canvas.edges = canvas.edges.filter((e) => e.from !== target.id && e.to !== target.id);
            titleToId.delete(action.title);
          }
          continue;
        }
        if (action.type === "update_node" || action.type === "delete_node") continue;
        if (action.type === "add_text" && !explicitTextNode) {
          // 不建节点：全文转入聊天回复（循环后统一拼接），并登记进项目状态
          if (action.content?.trim()) {
            droppedTexts.push({ title: action.title?.trim() || "文本", content: action.content.slice(0, 20000) });
          }
          continue;
        }
        const typeMap = {
          add_text: "text",
          add_image: "image",
          add_video: "video",
          add_config: "config",
        } as const;
        const nodeType = typeMap[action.type];
        const title =
          action.title?.trim() ||
          (nodeType === "text" ? "文本" : nodeType === "image" ? "图片" : nodeType === "video" ? "视频" : "生成配置");
        // 执行层查重：规划模型重复规划了已有剧本/分镜表/资产/分段时，
        // 直接复用已有节点（标题映射到已有 id，后续 connect 照常生效），
        // 已有媒体的不再生成；只是占位待生成的，按本轮提示词补生成。
        if (!redoIntent) {
          const reusable = findReusableNode(canvas, nodeType, title, { longFormActive, categoryReuse });
          if (reusable) {
            titleToId.set(title, reusable.id);
            titleToId.set(reusable.title, reusable.id);
            if (!reusedNodes.some((n) => n.id === reusable.id)) reusedNodes.push(reusable);
            const isSegment = reusable.type === "video" && segmentNumberOf(reusable.title) !== null;
            if (args.autoGenerate && reusable.type === "image" && action.prompt && !reusable.blobKey && reusable.status !== "generating" && imageJobs.length < (segmentBatchActive ? 10 : 4)) {
              queueImageJobNode(reusable);
              imageJobs.push({ nodeId: reusable.id, prompt: action.prompt, queuedAttempt: reusable.genAttempt, queuedAt: reusable.genStartedAt });
            }
            if (args.autoGenerate && reusable.type === "video" && action.prompt && !reusable.blobKey && reusable.status !== "generating" && !(isSegment && segmentBatchActive) && videoJobs.length < 1) {
              videoJobs.push({ nodeId: reusable.id, prompt: action.prompt });
              reusable.status = "generating";
              reusable.genStage = "queued";
              reusable.genStageAt = Date.now();
              reusable.genStartedAt = Date.now();
              reusable.error = undefined;
              reusable.errorAt = undefined;
            }
            // 复用的分段视频由长视频进度批次统一接力生成，这里不单独排队
            continue;
          }
        }
        const node: CanvasNode = {
          id: uid("n"),
          type: nodeType,
          x: cursorX,
          y: cursorY,
          w: nodeType === "text" || nodeType === "config" ? 340 : 320,
          title,
          text: action.content?.slice(0, 20000),
          prompt: action.prompt?.slice(0, 4000),
           status: "idle",
ratio: "landscape",
camera: "无",
// 时长按新口径落节点：长视频分段按段号分配（每段≤30 秒，
// 末段取余数，如 45 秒=30+15）；单段按用户说的时长（≤30），
// 没说默认 30 秒一段直出。
duration: (() => {
if (nodeType!== "video") return DEFAULT_VIDEO_SECONDS;
const segNo = segmentNumberOf(title);
if (segNo!== null && longVideo.totalSeconds) {
return Math.max(3, Math.min(SINGLE_CLIP_MAX_SECONDS, longVideo.totalSeconds - (segNo - 1) * SINGLE_CLIP_MAX_SECONDS));
}
return Math.min(SINGLE_CLIP_MAX_SECONDS, parseDurationSeconds(intentText)?? DEFAULT_VIDEO_SECONDS);
})(),
};
canvas.nodes.push(node);
createdNodes.push(node);
        titleToId.set(title, node.id);
        cursorY += 440;
        if (cursorY > 960) {
          cursorY = 80;
          cursorX += 400;
        }
        if (args.autoGenerate && nodeType === "image" && action.prompt && imageJobs.length < (segmentBatchActive ? 10 : 4)) {
          queueImageJobNode(node);
          imageJobs.push({ nodeId: node.id, prompt: action.prompt, queuedAttempt: node.genAttempt, queuedAt: node.genStartedAt });
        }
        if (args.autoGenerate && nodeType === "video" && action.prompt && videoJobs.length < 1) {
          // 长视频分段不走单条队列：登记进进度后由批次任务链逐段接力（同批最多 6 段）。
          // 批次识别看画布分段集合（segmentBatchActive），不看本条消息有没有
          // 说出时长/长视频关键词——「按照脚本生成视频」同样必须进批次链。
          if (segmentBatchActive && segmentNumberOf(title) !== null) {
            // 留待 startLongVideoBatch 统一发起
          } else {
            videoJobs.push({ nodeId: node.id, prompt: action.prompt });
            node.status = "generating";
            node.genStage = "queued";
            node.genStageAt = Date.now();
            node.genStartedAt = Date.now();
            node.error = undefined;
            node.errorAt = undefined;
          }
        }
      }

      if (enabledSkillIds.includes("builtin-organize") && !plan.actions.some((a) => a.type === "arrange")) {
        const positions = layoutCanvasByEdges(canvas.nodes, canvas.edges);
        for (const node of canvas.nodes) {
          const p = positions.get(node.id);
          if (p) { node.x = p.x; node.y = p.y; }
        }
      }
      // @ 连线兜底：规划链新建了生成类节点时，被 @ 的节点必须全部连线接入
      // 作参考输入（规划模型漏给 connect 动作也不能丢引用关系）。
      const mentionTargets = createdNodes.filter(
        (n) => n.type === "image" || n.type === "video" || n.type === "config",
      );
      let mentionConnectNote = "";
      if (mentions.length && mentionTargets.length) {
        let added = 0;
        for (const target of mentionTargets) {
          for (const m of mentions) {
            if (m.node.id !== target.id && !canvas.edges.some((e) => e.from === m.node.id && e.to === target.id)) {
              canvas.edges.push({ id: uid("e"), from: m.node.id, to: target.id });
              added += 1;
            }
          }
        }
        if (added) {
          mentionConnectNote = `\n已把你 @ 的${mentions.map((m) => `《${m.node.title}》`).join("、")}连线到新建的${mentionTargets.map((n) => `《${n.title}》`).join("、")}作为参考输入。`;
        }
      }
      if (mentionConnectNote || unresolvedNote) {
        plan.reply = plan.reply + mentionConnectNote + unresolvedNote;
      }
      // 兜底：用户明确要生图但规划只给了文本节点/方案（没有任何生图任务）时，
      // 补建图片节点并真实生成，避免「说了生成却只有文字」。
      if (imageIntent && args.autoGenerate && imageJobs.length === 0) {
        const { title, prompt } = await expandImagePrompt(ctx, intentText || args.message, getSessionState(canvas, args.sessionId));
        const node: CanvasNode = {
          id: uid("n"),
          type: "image",
          x: cursorX,
          y: cursorY,
          w: 320,
          title,
          prompt,
          status: "generating",
          genStage: "queued",
          genStageAt: Date.now(),
          genStartedAt: Date.now(),
          ratio: "landscape",
          camera: "无",
          duration: DEFAULT_VIDEO_SECONDS,
        };
        canvas.nodes.push(node);
        // 这张兜底图同样是本轮新建节点：被 @ 的参考一并连入
        for (const m of mentions) {
          if (!canvas.edges.some((e) => e.from === m.node.id && e.to === node.id)) {
            canvas.edges.push({ id: uid("e"), from: m.node.id, to: node.id });
          }
        }
        titleToId.set(title, node.id);
        imageJobs.push({ nodeId: node.id, prompt, queuedAttempt: node.genAttempt, queuedAt: node.genStartedAt });
      }
      if (reusedNodes.length) {
        plan.reply += `\n复用了已有节点（没有重复创建）：${reusedNodes.map((n) => `《${n.title}》`).join("、")}；本轮只补缺失的部分。`;
      }
      // 项目状态合并与文本成果落位（随本轮 writeCanvas 一起持久化）：
      // - 规划返回的 project 更新主题/主体/名单/场景/阶段（按名合并，保留
      //   已关联的资产节点 id）；用户明确换题材时 project 会给出新名单。
      // - 被守卫拦下的文本成果：全文附到 reply（已在 reply 里出现的不重复
      //   附），剧本/分镜同时存入状态，供后续轮次与长视频续推读取。
      {
        const st = ensureSessionState(canvas, args.sessionId);
        const proj = plan.project;
        if (proj) {
          if (proj.theme?.trim()) st.theme = proj.theme.trim();
          if (proj.subjectKind?.trim()) st.subjectKind = proj.subjectKind.trim();
          if (proj.selectedTitle?.trim()) st.selectedTitle = proj.selectedTitle.trim();
          if (proj.characters?.length) {
            for (const incoming of proj.characters) {
              const name = incoming.name.trim();
              if (!name) continue;
              const existing = st.characters.find((c) => c.name === name);
              if (existing) {
                if (incoming.species) existing.species = incoming.species;
                if (incoming.description) existing.description = incoming.description;
              } else {
                st.characters.push({ name, species: incoming.species ?? "", description: incoming.description ?? "" });
              }
            }
          }
          if (proj.scenes?.length) {
            for (const incoming of proj.scenes) {
              const name = incoming.name.trim();
              if (!name) continue;
              const existing = st.scenes.find((s) => s.name === name);
              if (existing) {
                if (incoming.description) existing.description = incoming.description;
              } else {
                st.scenes.push({ name, description: incoming.description ?? "" });
              }
            }
          }
          if (proj.stage && ["选题", "剧本", "资产", "视频", "完成"].includes(proj.stage)) {
            st.stage = proj.stage as SessionProjectState["stage"];
          }
        }
        for (const dropped of droppedTexts) {
          const isStoryboard = dropped.title.includes("分镜") || /(分镜表|接点判定)/.test(dropped.content);
          const isScript = /(剧本|脚本)/.test(dropped.title) || /(剧本|脚本|选题)/.test(dropped.content.slice(0, 200));
          if (isStoryboard) st.storyboardText = dropped.content;
          else if (isScript) st.scriptText = dropped.content;
          if ((isScript || isStoryboard) && (st.stage === "" || st.stage === "选题")) st.stage = "剧本";
          const probe = dropped.content.replace(/\s+/g, "").slice(0, 80);
          if (probe && !plan.reply.replace(/\s+/g, "").includes(probe)) {
            plan.reply += `\n\n## ${dropped.title}\n\n${dropped.content}`;
          }
        }
        if (imageJobs.length && (st.stage === "" || st.stage === "选题" || st.stage === "剧本")) st.stage = "资产";
        if (videoJobs.length) st.stage = "视频";
        linkStateAssets(canvas, st);
        st.updatedAt = Date.now();
      }
      // 长视频进度注册：把剧本/分镜表/资产/分段节点 id 持久化到画布，
      // 后续轮次按进度续推；分段齐了由 startLongVideoBatch 发起本批任务链。
      // 触发条件是「画布上存在 ≥2 个同片分段」（segmentBatchActive），不是
      // 本条消息有没有命中长视频意图词——否则「按照脚本生成视频」这类
      // 说法永远登记不上进度，整条链无从谈起（生产实证，见上）。
      if (longFormActive || segmentBatchActive) {
        const cls = classifyCanvas(canvas);
        const prev = canvas.longVideoProject;
        // 进度只收本片的分段/资产（同画布可能并存其他片子的节点）
        const scopedSegments = filterSegmentsForProject(canvas, cls.segments);
        const scopedAssets = filterAssetsForProject(canvas, cls.assets);
        const clipCount = longVideo.clips || scopedSegments.length || prev?.clipCount || 0;
        if (scopedSegments.length || clipCount >= 2 || prev) {
          const scriptTitle = cls.scripts[0]?.title ?? getSessionState(canvas, args.sessionId)?.theme ?? "";
          const derivedTitle = (scriptTitle.replace(/(剧本|脚本)/g, "").replace(/[·•]\s*1\s*分钟/g, "") || prev?.title || "长视频").slice(0, 60);
          canvas.longVideoProject = {
            title: derivedTitle || "长视频",
            sessionId: args.sessionId,
            totalSeconds: longVideo.totalSeconds?? prev?.totalSeconds?? scopedSegments.reduce((sum, n) => sum + (n.duration?? DEFAULT_VIDEO_SECONDS), 0)?? clipCount * SINGLE_CLIP_MAX_SECONDS,
            clipCount,
            scriptNodeId: cls.scripts[0]?.id ?? prev?.scriptNodeId,
            storyboardNodeId: cls.storyboards[0]?.id ?? prev?.storyboardNodeId,
            assetNodeIds: [...new Set([...(prev?.assetNodeIds ?? []).filter((id) => scopedAssets.some((a) => a.id === id)), ...scopedAssets.map((a) => a.id)])],
            segmentNodeIds: scopedSegments.length ? scopedSegments.map((s) => s.id) : (prev?.segmentNodeIds ?? []),
            batchSegmentIds: (prev?.batchSegmentIds ?? []).filter((id) => scopedSegments.some((s) => s.id === id)),
            batchIndex: prev?.batchIndex ?? 1,
            authorizedSegmentIds: prev?.authorizedSegmentIds ?? [],
            authorizedAt: prev?.authorizedAt ?? 0,
            authorizationSource: prev?.authorizationSource,
            mergedNodeId: prev?.mergedNodeId,
            launchRetryCount: prev?.launchRetryCount ?? 0,
            mode: effectiveMode,
            modeNote: detectedMode
              ? `用户明确要求${longVideoModeLabel(effectiveMode)}`
              : prev?.modeNote ?? "未说明模式，默认分镜模式（说「连贯/一镜到底/不要分镜」可切换）",
            phase: prev?.phase ?? "turnaround",
            firstFrameNodeIds: [...new Set([
              ...(prev?.firstFrameNodeIds ?? []),
              ...canvas.nodes.filter((n) => isFirstFrameNode(n)).map((n) => n.id),
            ])],
            tailFrames: prev?.tailFrames ?? [],
            seamReport: prev?.seamReport,
            // 已有进度是 complete/blocked/waiting_next_batch 时保留原状态：
            // 重新登记只是刷新节点清单，不能把「明确失败已暂停」洗成
            // generating——否则打开画布的自愈会把失败段当停滞链自动重试、
            // 反复烧额度。用户发消息时本轮的批次发起照常推进并改状态。
            status: prev && (prev.status === "complete" || prev.status === "blocked" || prev.status === "waiting_next_batch" || prev.status === "awaiting_confirm")
              ? prev.status
              : scopedSegments.length ? "generating" : "planning",
            note: `已登记 ${scopedSegments.length} 个分段节点，资产 ${scopedAssets.length} 个；${longVideoModeLabel(effectiveMode)}；顺序：三视图→首帧图→逐段视频→合成`,
            updatedAt: Date.now(),
          };
        }
      }
      await writeCanvas(ctx, project.id, canvas);
      await db.insert(schema.chatMessages).values([
        { role: "user", content: args.message, sessionId: args.sessionId },
        { role: "assistant", content: plan.reply, sessionId: args.sessionId },
      ]);
      await logUsage(ctx, "agent", `Agent：${args.message.slice(0, 40)}`, COSTS.agent);

      // 生图（同步执行，完成后节点更新）；成败都补一条对话消息，不让用户对着转圈猜结果
      let imgOk = 0;
      let imgPending = 0;
      let imgFail = 0;
      const agentImageBatchId = uid("batch");
      let videoPending = 0;
      let longVideoPending = false;
      let longVideoRefreshScheduled = false;
      let imgFailText = "";
      // 严格串行顺序：三视图 → 首帧图 → 其他图片。长视频批次的首帧图
      // 不在这里抢跑生成，交给顺序门执行器在三视图全部成功后带三视图
      // 参考逐张生成；连贯模式后续段首帧图直接不生成（末帧接力）。
      const jobRank = (job: { nodeId: string; prompt: string }) => {
        const n = canvas.nodes.find((x) => x.id === job.nodeId);
        if (n && isTurnaroundLike(n.title, job.prompt)) return 0;
        if (n && isFirstFrameNode(n)) return 1;
        return 2;
      };
      const orderedImageJobs = [...imageJobs].sort((a, b) => jobRank(a) - jobRank(b));
      const sequenceImageJobs = (longFormActive || segmentBatchActive)
        ? orderedImageJobs.filter((job) => jobRank(job) !== 1)
        : orderedImageJobs;
      let sequencePaused = "";
      const sequenceSkipped: string[] = [];
      const sequenceSkippedIds: string[] = [];
      for (const job of sequenceImageJobs) {
        if (sequencePaused) {
          const skippedNode = canvas.nodes.find((n) => n.id === job.nodeId);
          if (skippedNode) {
            sequenceSkipped.push(skippedNode.title);
            sequenceSkippedIds.push(skippedNode.id);
          }
          continue;
        }
        // 防重复发起：打开画布自愈可能已认领生成这张图（或它已生成
        // 完成），本轮队列再发起就是重复扣费。已完成直接计数；真在
        // 生成（非僵死）按 pending 处理并暂停后续顺序。
        {
          const freshNode = parseCanvas((await loadProject(ctx)).canvasJson)
            .nodes.find((n) => n.id === job.nodeId);
          if (freshNode?.blobKey) { imgOk += 1; continue; }
          // 本轮排队态（genStage=queued 且尝试号/排队时刻未变）正常
          // 发起；被自愈认领（尝试号递增）或已进入出图阶段的，才是
          // 别人正在生成这张图，本轮跳过防重复扣费。
          const claimedElsewhere = Boolean(freshNode && freshNode.status === "generating" && (
            freshNode.genAttempt !== job.queuedAttempt
            || freshNode.genStage !== "queued"
            || freshNode.genStartedAt !== job.queuedAt
          ));
          if (freshNode?.status === "generating" && claimedElsewhere
            && !(await sequenceImageZombieReason(ctx, freshNode))) {
            imgPending += 1;
            if (jobRank(job) === 0) {
              sequencePaused = `三视图《${freshNode.title}》已在生成中，后面的首帧图和视频段已暂停不抢跑；三视图完成后会自动进入下一阶段。`;
            }
            continue;
          }
        }
        try {
          // 三视图硬约束：规划给的 prompt 若是三视图/设定图类，最终实际传入
          // 的提示词逐字注入统一版式模板，并把最终提示词写回节点可核对。
          const jobNode = canvas.nodes.find((n) => n.id === job.nodeId);
          const jobState = getSessionState(canvas, args.sessionId);
          const finalJobPrompt = jobNode && isTurnaroundLike(jobNode.title, job.prompt)
            ? enforceTurnaroundTemplate(job.prompt, jobState?.subjectKind)
            : job.prompt;
          if (finalJobPrompt !== job.prompt) {
            await mutateCanvas(ctx, (c) => {
              const node = c.nodes.find((n) => n.id === job.nodeId);
              if (node) {
                node.prompt = finalJobPrompt;
                node.genInfo = "三视图版式模板已逐字注入实际生成提示词（左侧约1/3宽大近景+正面/侧面/背面全身）";
              }
            });
          }
          // 本轮被 @ 连入的图片参考：按 @ 顺序作参考图真实参与生图（视觉分析并入提示词）
          const mentionRefs = mentions.length && mentionTargets.some((n) => n.id === job.nodeId)
            ? mentions
                .filter((m) => m.kind === "image" && m.node.blobKey)
                .slice(0, 4)
                .map((m, i) => ({ nodeId: m.node.id, title: m.node.title, label: `图片${i + 1}`, dataBase64: "" }))
            : [];
          // 首帧图带对应三视图作参考（顺序门：三视图已先成功才轮到它）
          const freshForRefs = parseCanvas((await loadProject(ctx)).canvasJson);
          const freshJobNode = freshForRefs.nodes.find((n) => n.id === job.nodeId);
          const turnaroundRefs = freshJobNode && isFirstFrameNode(freshJobNode)
            ? turnaroundsForImage(freshForRefs, freshJobNode)
                .map((n, i) => ({ nodeId: n.id, title: n.title, label: `图片${mentionRefs.length + i + 1}`, dataBase64: "" }))
            : [];
          const jobRefImages = [...mentionRefs, ...turnaroundRefs].slice(0, 4);
          // 渠道按图片分类路由（Agent 自动生成同样优先 API，失败不改走 Muse）
          const r = await generateImageRouted(ctx, {
            nodeId: job.nodeId, prompt: finalJobPrompt, promptDisplay: finalJobPrompt,
            orientation: "landscape", refImages: jobRefImages,
            batchId: agentImageBatchId,
          });
          if (!r.ok) throw new Error(r.error ?? "生图失败");
          if (r.pending) imgPending += 1;
          else imgOk += 1;
          if (r.pending && jobRank(job) === 0) {
            sequencePaused = `三视图《${jobNode?.title ?? "角色三视图"}》已提交第三方生成、还没成功，后面的首帧图和视频段已暂停不抢跑；三视图完成后会自动进入下一阶段。`;
          }
        } catch (e) {
          const message = e instanceof Error ? e.message : "生图失败";
          imgFail += 1;
          if (!imgFailText) imgFailText = message;
          await mutateCanvas(ctx, (c) => {
            const node = c.nodes.find((n) => n.id === job.nodeId);
            if (node) markNodeError(node, message.slice(0, 300));
          });
          if (jobRank(job) === 0) {
            const failedNode = canvas.nodes.find((n) => n.id === job.nodeId);
            sequencePaused = `三视图《${failedNode?.title ?? "角色三视图"}》生成失败，后面的首帧图和视频段已暂停、没有抢跑。失败原因：${message.slice(0, 200)}。可点该节点重新生成，或在节点上改用 Muse 原生重试（不会静默扣 Muse 额度）；三视图成功后说「继续」会从首帧图接着往下走。`;
            if (canvas.longVideoProject) {
              await setSequenceState(ctx, "turnaround", sequencePaused, "blocked");
            }
          }
        }
      }
      // 被顺序暂停跳过的图从未发起：落回待生成排队态，不能留假
      // generating 让顺序门/自愈无限等待（僵死判定是兜底，这里是源头）。
      if (sequenceSkippedIds.length) {
        await mutateCanvas(ctx, (c) => {
          for (const id of sequenceSkippedIds) {
            const node = c.nodes.find((n) => n.id === id);
            if (node && !node.blobKey && node.status === "generating") {
              node.status = "idle";
              node.genStage = "queued";
              node.genStageAt = Date.now();
              node.genStartedAt = undefined;
            }
          }
        }).catch(() => undefined);
      }
      if (imageJobs.length > 0) {
        const deferredFirstFrames = orderedImageJobs.filter((job) => jobRank(job) === 1).length;
        const outcome = (imgFail === 0
          ? imgPending
            ? `图片已提交生成（完成 ${imgOk} 张、生成中 ${imgPending} 张，完成后自动落到节点），点节点可查看进度。`
            : deferredFirstFrames && (longFormActive || segmentBatchActive)
              ? `三视图等图片已生成完成（共 ${imgOk} 张）；${deferredFirstFrames} 张首帧图按顺序门排队，三视图全部成功后由任务链带参考生成，首帧齐了才逐段生成视频。`
              : `图片已生成完成并放到画布上了（共 ${imgOk} 张），点节点可查看、下载或拖线继续生成视频。`
          : `有 ${imgFail} 张图生成失败${imgOk ? `，另有 ${imgOk} 张已生成` : ""}${imgPending ? `、${imgPending} 张生成中` : ""}：${imgFailText.slice(0, 200)}。失败的图片节点已在画布上标出错误，可在节点里重新生成（或改用 Muse 原生重试），或点「重试上一条」。`)
          + (sequencePaused ? `\n顺序门：${sequencePaused}${sequenceSkipped.length ? `本轮暂停未生成的图片：${sequenceSkipped.map((t) => `《${t}》`).join("、")}（已落回待生成，不会假装生成中）。` : ""}` : "");
        await db.insert(schema.chatMessages).values([
          { role: "assistant", content: outcome, sessionId: args.sessionId },
        ]);
      }
      // 长视频批次发起：本批（最多 6 段）第一段在这里发起，其余段由
      // completeVideoNode 回调逐段接力，本批齐了自动合成——同一批内不
      // 需要用户逐段发消息。发起结果补一条对话说明本轮推进范围。
      if ((longFormActive || segmentBatchActive) && args.autoGenerate && sequencePaused) {
        // 本轮消息本身就是明确发起/代批授权：先登记本批，顺序门图片
        // 完成后自动接力视频段，不让主人再点确认。
        const authorizedCount = await authorizeLongVideoBatch(
          ctx, args.sessionId, "agent-message",
          `本批已授权，顺序门等待图片：${sequencePaused}`,
        ).catch(() => 0);
        await db.insert(schema.chatMessages).values([
          { role: "assistant", content: `长视频顺序门等待图片：${sequencePaused}本轮没有抢跑发起视频段${authorizedCount ? `；本批 ${authorizedCount} 段已登记授权，图片全部成功后自动逐段生成并合成，不用再确认` : ""}。`, sessionId: args.sessionId },
        ]);
        longVideoPending = true;
      }
      if ((longFormActive || segmentBatchActive) && args.autoGenerate && !sequencePaused) {
        const freshProject = await loadProject(ctx);
        const freshCanvas = parseCanvas(freshProject.canvasJson);
        if (freshCanvas.longVideoProject?.segmentNodeIds.length) {
          const refreshStateBefore = await loadBalanceRefreshState(ctx).catch(() => null);
          const batch = await startLongVideoBatch(ctx, args.sessionId, "agent-message");
          const refreshStateAfter = await loadBalanceRefreshState(ctx).catch(() => null);
          // 合成完成/停链已在长视频链内触发刷新时，整轮终结不再重复触发
          if (
            refreshStateAfter
            && (refreshStateAfter.updatedAt.getTime() !== refreshStateBefore?.updatedAt.getTime()
              || refreshStateAfter.pendingAgain !== (refreshStateBefore?.pendingAgain ?? 0))
          ) longVideoRefreshScheduled = true;
          const afterProject = await loadProject(ctx);
          const afterCanvas = parseCanvas(afterProject.canvasJson);
          const segNodes = (afterCanvas.longVideoProject?.segmentNodeIds ?? [])
            .map((id) => afterCanvas.nodes.find((n) => n.id === id))
            .filter((n): n is CanvasNode => Boolean(n));
          const doneCount = segNodes.filter((n) => n.blobKey).length;
          // 长视频整批由合成/停链时触发刷新；本轮只记录是否仍在途，
          // 避免图片先完成就提前刷、整批完成又刷第二次。
          if (!batch.blocked && !batch.allDone) longVideoPending = true;
          const batchNote = batch.deferred
            ? `长视频进度：本批第一段的参考图暂时还没就绪，系统已自动退避重试并会在就绪后自动发起，同一批逐段接力、齐了自动合成；已建好的分镜表、资产和分段节点都在画布上，不会重建。细节：${batch.deferred.slice(0, 300)}`
            : batch.blocked
            ? `长视频进度：本批第一段连续多次发起未成功，已暂停：${batch.blocked.slice(0, 300)}。已建好的分镜表、资产和分段节点都在画布上，说「继续」我会从失败处接着推，不重建。`
            : batch.allDone
              ? `长视频进度：${segNodes.length} 段已全部生成，正在自动合成完整视频节点。`
              : `长视频进度：共 ${segNodes.length} 段，已完成 ${doneCount} 段；本批 ${batch.batchCount} 段已授权启动任务链（视频渠道 ${batch.routeLabel}），预计 Muse 消耗 ✦${batch.estimatedCost}（逐段顺序生成，一段完成自动接力下一段，本批齐了自动合成完整视频）${batch.remaining ? `；本批之后还剩 ${batch.remaining} 段，下一批等你确认再生成` : ""}。`;
          await db.insert(schema.chatMessages).values([
            { role: "assistant", content: batchNote, sessionId: args.sessionId },
          ]);
        }
      }
      // 生视频（后台任务）：连入视频节点的上游图片（含被 @ 连入的参考图）按
      // 连线顺序作真实参考图传入，全部只作参考图、不自动指定首帧——引用关系不能只停在连线。
      for (const job of sequencePaused ? [] : videoJobs) {
        const freshProject = await loadProject(ctx);
        const freshCanvas = parseCanvas(freshProject.canvasJson);
        const upstreamImages = freshCanvas.edges
          .filter((e) => e.to === job.nodeId)
          .map((e) => freshCanvas.nodes.find((n) => n.id === e.from))
          .filter((n): n is CanvasNode => Boolean(n && n.type === "image" && n.blobKey));
        let refs: VideoRefFrame[] = [];
        let refError: string | undefined;
        if (upstreamImages.length) {
          const prepared = await prepareSpawnRefs(
            ctx,
            job.nodeId,
            upstreamImages.slice(0, 5).map((n) => ({ node: n, role: "ref" as const })),
          );
          refs = prepared.refs;
          refError = prepared.error;
          if (!refError) {
            const passed = upstreamImages.slice(0, 5);
            await mutateCanvas(ctx, (c) => {
              const node = c.nodes.find((n) => n.id === job.nodeId);
              if (node) {
                node.genInfo = `上游参考图已按连线顺序传入生成：${passed.map((n, i) => `参考图${i + 1}=《${n.title}》`).join("、")}（未设首帧）；参考图来源：服务端原图（已转码校验）`.slice(0, 600);
              }
            });
          }
        }
        if (refError) {
          await mutateCanvas(ctx, (c) => {
            const node = c.nodes.find((n) => n.id === job.nodeId);
            if (node) {
              node.status = "error";
              node.error = refError?.slice(0, 300);
              node.errorAt = Date.now();
            }
          });
          await db.insert(schema.chatMessages).values([
            { role: "assistant", content: `视频节点已建好并连入参考，但参考图准备失败，没有发起生成：${refError}。处理好那张图后点开节点重新生成。`, sessionId: args.sessionId },
          ]);
          continue;
        }
        const jobNode = freshCanvas.nodes.find((n) => n.id === job.nodeId);
        const jobAttempt = jobNode ? nextVideoAttempt(jobNode) : 1;
        // 渠道按视频分类路由：选了 API 就走 API，失败停在节点不改走 Muse
        const launched = await launchVideoRouted(ctx, {
           nodeId: job.nodeId, prompt: job.prompt, promptDisplay: job.prompt,
camera: "无", duration: Math.min(SINGLE_CLIP_MAX_SECONDS, jobNode?.duration?? DEFAULT_VIDEO_SECONDS),
          refImages: upstreamImages.slice(0, 5).map((n) => ({ nodeId: n.id, title: n.title, dataBase64: "" })),
          museRefs: refs, attempt: jobAttempt,
        });
        if (!launched.ok) {
          await db.insert(schema.chatMessages).values([
            { role: "assistant", content: `视频节点已建好，但生成失败（渠道 ${launched.routeLabel}）：${(launched.error ?? "视频任务启动失败").slice(0, 200)}。节点已标出错误，可点开节点重新生成或改用 Muse 原生重试。`, sessionId: args.sessionId },
          ]);
        } else if (launched.pending) {
          videoPending += 1;
        }
      }
      // 本轮对话的完整生成全部终结（图片/视频都无 pending、长视频未在途
      // 且未已由合成/停链触发）才刷一次；有 pending 时由其终结点触发。
      if (
        (imageJobs.length > 0 || videoJobs.length > 0)
        && imgPending === 0 && videoPending === 0
        && !longVideoPending && !longVideoRefreshScheduled
      ) {
        await scheduleBalanceRefresh(ctx, imgFail > 0 && imgOk === 0 && videoJobs.length === 0
          ? "Agent 对话生成失败"
          : "Agent 对话生成完成");
      }
      ctx.invalidateQueries();
      return { ok: true, reply: plan.reply };
    },
  }),


  resumeLongVideo: defineAction({
    description: "续跑当前长视频任务链（总时长>30 秒才分段、每段≤30 秒；额度防护：非 dryRun 必须 confirm=true，表示用户已确认本批预计消耗，Muse 原生生视频 ✦60/段、同批最多 6 段约 180 秒，另含顺序门待补三视图/首帧图预计；未确认时只返回预计消耗不生成）：严格串行顺序——全部角色三视图成功→首帧图→逐段视频→合成，三视图/首帧失败暂停后续并明示；分镜模式每段独立首帧，连贯模式只预生成第1段首帧、后续用真实末帧接力。保留已有分镜、图片资产与分段节点不重建。dryRun=true 时只校验顺序门与下一段参考图可读，不发起生成、不消耗额度。",
    privileged: [
      privilegedContracts.verifyRefBlob,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.readBlobChunk,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.extractBlobVideoPoster,
      privilegedContracts.extractBlobVideoLastFrame,
    ],
    request: z.object({
      dryRun: z.boolean().default(false),
      confirm: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      status: z.string(),
      started: z.array(z.string()),
      generating: z.array(z.string()),
      doneCount: z.number(),
      totalSegments: z.number(),
      remaining: z.number(),
      allDone: z.boolean(),
      mergedNodeId: z.string().optional(),
      deferred: z.string().optional(),
      blocked: z.string().optional(),
      refsChecked: z.number(),
      refsReadable: z.number(),
      estimatedCost: z.number(),
      batchCount: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await repairLongVideoRegistration(ctx).catch(() => false);
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      const progress = canvas.longVideoProject;
      if (!progress || !progress.segmentNodeIds.length) {
        return {
          ok: false, status: "none", started: [], generating: [], doneCount: 0,
          totalSegments: 0, remaining: 0, allDone: false, refsChecked: 0, refsReadable: 0, estimatedCost: 0, batchCount: 0,
          message: "当前画布没有登记中的长视频进度，没有可续跑的分段。",
        };
      }
      const segNodesOf = (c: CanvasData) => (c.longVideoProject?.segmentNodeIds ?? [])
        .map((id) => c.nodes.find((n) => n.id === id))
        .filter((n): n is CanvasNode => Boolean(n));
      const before = segNodesOf(canvas);
      const doneBefore = before.filter((n) => n.blobKey).length;
      if (args.dryRun) {
        // 只校验、不发起：下一段的上游参考图逐张走真实发起链
        // （prepareSpawnRefs 直读原图+转码校验+退避重试+资产落盘校验），
        // 再按生成端备用通道（verifyRefBlobReadable：资产登记 +
        // getMediaChunk 分块读取）复核引用可读。不改画布、不扣额度。
        const next = before.find((n) => !n.blobKey);
        const upstreamAll = next
          ? canvas.edges
              .filter((e) => e.to === next.id)
              .map((e) => canvas.nodes.find((n) => n.id === e.from))
              .filter((n): n is CanvasNode => Boolean(n && n.type === "image"))
          : [];
        const seenUpstream = new Set<string>();
        const deduped = upstreamAll.filter((n) => {
          if (seenUpstream.has(n.id)) return false;
          seenUpstream.add(n.id);
          return true;
        }).slice(0, 5);
        const checks = await Promise.all(deduped.map(async (img) => {
          if (!next) return { title: img.title, ok: false, detail: "没有待生成段" };
          if (!img.blobKey) {
            return {
              title: img.title, ok: false,
              detail: img.status === "generating" ? "参考图还在生成中，尚未落盘" : "参考图节点还没有图片资产",
            };
          }
          try {
            const prepared = await prepareSpawnRefs(ctx, next.id, [{ node: img, role: "ref" as const }]);
            const ref = prepared.refs[0];
            if (prepared.error || !ref) {
              return { title: img.title, ok: false, detail: (prepared.error ?? "参考图准备失败").slice(0, 240) };
            }
            await verifyRefBlobReadable(ctx, ref.blobKey);
            return { title: img.title, ok: true, detail: "" };
          } catch (e) {
            return { title: img.title, ok: false, detail: e instanceof Error ? e.message.slice(0, 240) : "读取失败" };
          }
        }));
        const readable = checks.filter((c) => c.ok).length;
        const unreadable = checks.filter((c) => !c.ok);
        return {
          ok: unreadable.length === 0,
          status: progress.status,
          started: [],
          generating: before.filter((n) => !n.blobKey && n.status === "generating").map((n) => n.title),
          doneCount: doneBefore,
          totalSegments: before.length,
          remaining: before.length - doneBefore,
          allDone: !next,
          mergedNodeId: progress.mergedNodeId,
          refsChecked: deduped.length,
          refsReadable: readable,
          estimatedCost: Math.min(before.length - doneBefore, 6) * (await videoRouteInfo(ctx)).costPerSegment
            + sequenceGate(canvas).pendingImages * (await imageRouteInfo(ctx)).costPerImage,
          batchCount: Math.min(before.length - doneBefore, 6),
          message: next
            ? `${longVideoModeLabel(progress.mode)}；顺序门：${sequenceGate(canvas).ok ? "已通过（三视图与首帧/末帧就绪）" : sequenceGate(canvas).message} 下一段《${next.title}》参考图 ${deduped.length} 张，服务端可读 ${readable} 张${unreadable.length ? `；不可读：${unreadable.map((c) => `《${c.title}》${c.detail}`).join("；")}` : ""}（dryRun，未发起生成）`
            : "全部段已生成（dryRun，未发起生成）",
        };
      }
      if (progress.status === "complete") {
        return {
          ok: true, status: progress.status, started: [], generating: [],
          doneCount: doneBefore, totalSegments: before.length, remaining: 0, allDone: true,
          mergedNodeId: progress.mergedNodeId, refsChecked: 0, refsReadable: 0, estimatedCost: 0, batchCount: 0,
          message: `长视频《${progress.title}》已完成：${doneBefore}/${before.length} 段已生成并合成完整视频节点，没有重复生成。`,
        };
      }
      // 额度防护确认门：未确认只报预计消耗，不发起任何生成。
      if (!args.confirm) {
        const pendingCount = before.length - doneBefore;
        const batchCount = Math.min(pendingCount, 6);
        const vRoute = await videoRouteInfo(ctx);
        const iRoute = await imageRouteInfo(ctx);
        const gate = sequenceGate(canvas);
        const seqImages = gate.ok ? 0 : gate.pendingImages;
        const seqCost = seqImages * iRoute.costPerImage;
        return {
          ok: false, status: "awaiting_confirm", started: [], generating: [],
          doneCount: doneBefore, totalSegments: before.length, remaining: pendingCount,
          allDone: false, mergedNodeId: progress.mergedNodeId, refsChecked: 0, refsReadable: 0,
          estimatedCost: batchCount * vRoute.costPerSegment + seqCost, batchCount,
          message: `未确认，未生成：长视频《${progress.title}》（${longVideoModeLabel(progress.mode)}）本批 ${batchCount} 段走${vRoute.label}，预计 Muse 消耗 ✦${batchCount * vRoute.costPerSegment + seqCost}${vRoute.isApi ? "（视频第三方消耗服务商自己的额度）" : `（Muse 原生生视频 ✦${COSTS.video}/段）`}${seqImages ? `，含顺序门待补 ${seqImages} 张三视图/首帧图走${iRoute.label}预计 ✦${seqCost}，图片全部成功后才发起视频` : ""}。确认后传 confirm=true 再续跑。`,
        };
      }
      // 明确续跑：重置自动重试计数，重新获得完整退避重试机会。
      await mutateCanvas(ctx, (c) => {
        if (c.longVideoProject) c.longVideoProject.launchRetryCount = 0;
      });
      const batch = await startLongVideoBatch(ctx, progress.sessionId, "resume-action");
      const freshCanvas = parseCanvas((await loadProject(ctx)).canvasJson);
      const freshProgress = freshCanvas.longVideoProject;
      const segNodes = segNodesOf(freshCanvas);
      const doneCount = segNodes.filter((n) => n.blobKey).length;
      let message: string;
      if (batch.allDone) {
        message = freshProgress?.status === "complete"
          ? `长视频《${progress.title}》续跑完成：${doneCount}/${segNodes.length} 段已全部生成，并已自动合成完整视频节点。`
          : `长视频《${progress.title}》的 ${doneCount}/${segNodes.length} 段已全部生成，自动合成已触发，合成结果会落成完整视频节点。`;
      } else if (batch.deferred) {
        message = `长视频《${progress.title}》续跑已受理：下一段参考图暂时还没就绪，系统已自动退避重试并会在就绪后自动发起，保留现有分镜、图片和节点不重建。已完成 ${doneCount}/${segNodes.length} 段。细节：${batch.deferred.slice(0, 300)}`;
      } else if (batch.blocked) {
        message = `长视频《${progress.title}》续跑仍未发起成功，已暂停：${batch.blocked.slice(0, 300)}。已完成 ${doneCount}/${segNodes.length} 段，现有分镜、图片和节点都保留着。`;
      } else if (batch.generating.length) {
        message = `长视频《${progress.title}》正在生成中（${batch.generating.map((t) => `《${t}》`).join("、")}），已完成 ${doneCount}/${segNodes.length} 段；任务链会自动接力下一段，齐了自动合成完整视频，没有重复发起。`;
      } else {
        message = `长视频《${progress.title}》已确认续跑：保留现有分镜、图片和节点，已完成 ${doneCount}/${segNodes.length} 段，本批 ${batch.batchCount} 段走${batch.routeLabel}、预计 Muse 消耗 ✦${batch.estimatedCost}，本轮已启动《${batch.started[0] ?? "下一段"}》；同一批逐段自动接力，全部段齐后自动合成完整视频节点。`;
      }
      await db.insert(schema.chatMessages).values({
        role: "assistant", content: message, sessionId: progress.sessionId,
      });
      ctx.invalidateQueries();
      return {
        ok: !batch.blocked,
        status: freshProgress?.status ?? progress.status,
        started: batch.started,
        generating: batch.generating,
        doneCount,
        totalSegments: segNodes.length,
        remaining: batch.remaining,
        allDone: batch.allDone,
        mergedNodeId: freshProgress?.mergedNodeId,
        deferred: batch.deferred,
        blocked: batch.blocked,
        refsChecked: 0,
        refsReadable: 0,
        estimatedCost: batch.estimatedCost,
        batchCount: batch.batchCount,
        message,
      };
    },
  }),

  createProject: defineAction({
    description: "新建一个画布项目并切换过去（自动续跑默认开启；可带导入的画布 JSON，imported=true 时冻结未确认批次、清空授权与生成中状态，确认预计消耗前不生成，确认后自动接力）。",
    request: z.object({
      name: z.string().trim().min(1).max(80).default("未命名项目"),
      canvas: canvasSchema.optional(),
      imported: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), projectId: z.number(), quotaFrozen: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await loadProject(ctx);
      const rows = await db.select().from(schema.projects);
      for (const r of rows) await db.update(schema.projects).set({ active: 0 }).where(eq(schema.projects.id, r.id));
      const sanitized = args.canvas
        ? sanitizeImportedCanvas(args.canvas, args.imported)
        : { canvas: emptyCanvas, frozen: false };
      const inserted = await db.insert(schema.projects).values({
        name: args.name,
        canvasJson: JSON.stringify(sanitized.canvas),
        version: 1,
        active: 1,
      }).returning();
      ctx.invalidateQueries();
      return { ok: true, projectId: inserted[0]?.id ?? 0, quotaFrozen: sanitized.frozen };
    },
  }),

  setAutoResume: defineAction({
    description: "额度防护开关：当前项目自动续跑默认开启，打开/刷新画布自动接力已确认/已代批批次内待生成段（生视频 ✦60/段、同批最多 6 段），不新开未授权批次；一键关闭会记录明确关闭并撤销未发起段授权（已在生成的那一段会完成，后续段暂停），重新开启后只接力已授权批次。",
    privileged: [
      privilegedContracts.verifyRefBlob,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.extractBlobVideoPoster,
      privilegedContracts.extractBlobVideoLastFrame,
    ],
    request: z.object({
      enabled: z.boolean(),
      confirm: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      autoResumeEnabled: z.boolean(),
      frozen: z.boolean(),
      estimatedBatchCost: z.number(),
      message: z.string(),
    }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      const summary = quotaGuardSummary(canvas, await videoRouteInfo(ctx), await imageRouteInfo(ctx));
      await mutateCanvas(ctx, (c) => {
        c.quotaGuard.autoResumeEnabled = args.enabled;
        c.quotaGuard.autoResumeExplicit = true;
        c.quotaGuard.autoResumeUpdatedAt = Date.now();
        if (args.enabled && c.longVideoProject && c.longVideoProject.status === "awaiting_confirm") {
          c.longVideoProject.note = (c.longVideoProject.authorizedSegmentIds ?? []).length
            ? "自动续跑已开启：本批已授权，打开画布自动逐段接力"
            : "自动续跑已开启（默认）：本批尚未确认/代批，确认本批后自动逐段接力，不用逐次点击";
          c.longVideoProject.updatedAt = Date.now();
        }
        if (!args.enabled && c.longVideoProject) {
          // 关闭即暂停：撤销未发起段授权，已生成中的一段完成后不再接力
          c.longVideoProject.authorizedSegmentIds = [];
          c.longVideoProject.authorizationSource = undefined;
          const anyGenerating = c.longVideoProject.segmentNodeIds.some(
            (id) => c.nodes.find((n) => n.id === id)?.status === "generating",
          );
          if (c.longVideoProject.status === "generating" && !anyGenerating) {
            c.longVideoProject.status = "awaiting_confirm";
          }
          c.longVideoProject.note = anyGenerating
            ? "自动续跑已关闭：正在生成的一段会完成，未发起段授权已撤销，后续暂停等待确认"
            : "自动续跑已关闭：未发起段授权已撤销，确认续跑或重新开启自动续跑后才生成";
          c.longVideoProject.updatedAt = Date.now();
        }
      });
      let message = args.enabled
        ? `已开启自动续跑：打开/刷新画布会自动接力已确认/已代批批次（同批最多 6 段，视频渠道 ${summary.videoRouteLabel}），未授权批次仍停住报批。`
        : "已关闭自动续跑并暂停未发起分段：已在生成的那一段会完成，未发起段授权已撤销，后续段等你确认。";
      if (args.enabled) {
        const fresh = parseCanvas((await loadProject(ctx)).canvasJson);
        const freshSummary = quotaGuardSummary(fresh, await videoRouteInfo(ctx), await imageRouteInfo(ctx));
        // 有 generating 节点也尝试接力：真在生成的段 startLongVideoBatch
        // 只登记授权不重复发起；僵死的上游图（假生成中）靠顺序门认领
        // 重新发起——旧版见 generating 就不接力，僵死图永远等不到自愈。
        if (fresh.longVideoProject?.segmentNodeIds.length && freshSummary.pendingSegments > 0 && freshSummary.authorizedSegments > 0) {
          const batch = await startLongVideoBatch(ctx, fresh.longVideoProject.sessionId, "auto-resume");
          if (batch.started.length) {
            message += ` 已立即接力本批 ${batch.batchCount} 段（预计 ✦${batch.estimatedCost}），先生成《${batch.started[0]}》。`;
          } else if (batch.deferred) {
            message += " 下一段参考图暂未就绪，就绪后会自动发起。";
          }
        } else if (freshSummary.pendingSegments > 0) {
          message += ` 当前还有 ${freshSummary.pendingSegments} 段未授权，本批预计 ✦${freshSummary.estimatedBatchCost}，确认本批后会自动逐段接力。`;
        }
      }
      const after = parseCanvas((await loadProject(ctx)).canvasJson);
      ctx.invalidateQueries();
      return {
        ok: true,
        autoResumeEnabled: after.quotaGuard.autoResumeEnabled,
        frozen: after.quotaGuard.frozen,
        estimatedBatchCost: quotaGuardSummary(after, await videoRouteInfo(ctx), await imageRouteInfo(ctx)).estimatedBatchCost,
        message,
      };
    },
  }),

  switchProject: defineAction({
    description: "切换到另一个画布项目。",
    request: z.object({ projectId: z.number().int().positive() }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.projects);
      if (!rows.some((r) => r.id === args.projectId)) return { ok: false };
      for (const r of rows) {
        await db.update(schema.projects).set({ active: r.id === args.projectId ? 1 : 0 }).where(eq(schema.projects.id, r.id));
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  deleteProject: defineAction({
    description: "删除一个画布项目（至少保留一个；同时清掉该项目未完成的第三方生成任务记录，避免孤儿任务回写或重试。清空重做时先新建空白项目再逐个删旧项目）。",
    request: z.object({
      projectId: z.number().int().positive(),
      force: z.boolean().default(false),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      activeProjectId: z.number().optional(),
      deletedJobs: z.number().optional(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
      if (rows.length <= 1) return { ok: false, error: "至少保留一个项目" };
      const target = rows.find((r) => r.id === args.projectId);
      if (!target) return { ok: false, error: "项目不存在" };
      const jobs = await db.select().from(schema.apiJobs).where(eq(schema.apiJobs.projectId, args.projectId));
      // 生成/合成进行中默认拒绝删除（项目在生产中途消失的防线）；主人
      // 明确强制删除（force=true）才放行，孤儿回调会因节点不存在被拒绝。
      if (!args.force) {
        const generating = parseCanvas(target.canvasJson).nodes.filter((n) => n.status === "generating");
        const pendingJobs = jobs.filter((j) => j.status === "pending");
        if (generating.length || pendingJobs.length) {
          return {
            ok: false,
            error: `该项目还有 ${generating.length} 个节点生成中、${pendingJobs.length} 个第三方任务未完成，已拒绝删除以免成片丢失；等生成结束再删，或确认强制删除`,
          };
        }
      }
      await db.delete(schema.apiJobs).where(eq(schema.apiJobs.projectId, args.projectId));
      await db.delete(schema.projects).where(eq(schema.projects.id, args.projectId));
      let activeProjectId = rows.find((r) => r.active === 1 && r.id !== args.projectId)?.id;
      if (target.active === 1) {
        const next = rows.find((r) => r.id !== args.projectId);
        if (next) {
          await db.update(schema.projects).set({ active: 1 }).where(eq(schema.projects.id, next.id));
          activeProjectId = next.id;
        }
      }
      ctx.invalidateQueries();
      return { ok: true, activeProjectId, deletedJobs: jobs.length };
    },
  }),

  batchGenerate: defineAction({
    description: "生成配置节点批量生成：汇总上游文本与上游图片（视觉分析后并入提示词），按数量生成图片或文本结果节点并连线。",
    privileged: [privilegedContracts.normalizeImage, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      prompt: z.string().trim().min(1).max(4000),
      mode: z.enum(["image", "text"]),
      count: z.number().int().min(1).max(4),
      orientation: z.enum(["landscape", "portrait", "square"]).default("landscape"),
      upstreamImages: z.array(z.object({
        nodeId: z.string().max(64),
        title: z.string().max(120),
        // 同 requestVideo：有服务端原图的节点传空，服务端直读原图
        dataBase64: z.string().max(12_000_000).default(""),
      })).max(3).default([]),
      providerId: z.string().max(64).optional(),
      providerModel: z.string().max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), created: z.number(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      const source = canvas.nodes.find((n) => n.id === args.nodeId);
      if (!source) return { ok: false, created: 0, error: "配置节点不存在" };
      // 上游图片必须对应画布上真实存在的图片节点，且确实连线到本配置节点
      for (const ref of args.upstreamImages) {
        const node = canvas.nodes.find((n) => n.id === ref.nodeId);
        const linked = canvas.edges.some((e) => e.from === ref.nodeId && e.to === args.nodeId);
        if (!node || node.type !== "image" || !linked) {
          return { ok: false, created: 0, error: `上游图片《${ref.title}》不存在或未连线到生成配置节点` };
        }
      }
      // 渠道按本批模式的分类路由（配置节点覆盖优先）：图片批走图片分类、
      // 文本批走文本分类，选了 API 优先 API，失败不改走 Muse。
      let route: RouteResolution;
      try {
        route = await resolveRouteForNode(ctx, args.mode, args.nodeId, {
          providerId: args.providerId, providerModel: args.providerModel,
        });
      } catch (e) {
        return { ok: false, created: 0, error: e instanceof Error ? e.message : "生成渠道不可用" };
      }
      const useProvider = route.kind === "api";
      // 上游图片真实参与：图片批走 API 时原图作 image_url 直传；其余先转码
      // 校验，再由文本分类的视觉模型分析，描述并入批量提示词。
      let imageDescription = "";
      if (args.upstreamImages.length && !(useProvider && args.mode === "image")) {
        const normalizedImages: { title: string; dataBase64: string }[] = [];
        for (const ref of args.upstreamImages) {
          try {
            // 字节首选服务端原图（已转码校验）；回退客户端字节时再转码
            const refNode = canvas.nodes.find((n) => n.id === ref.nodeId);
            const resolved = await resolveRefImageJpeg(ctx, refNode, ref.dataBase64);
            if (resolved.fromBlob) {
              normalizedImages.push({ title: ref.title, dataBase64: resolved.dataBase64 });
            } else {
              const n = await ctx.executePrivileged(privilegedContracts.normalizeImage, {
                spaceDir: ctx.spaceDir,
                dataBase64: resolved.dataBase64,
              });
              normalizedImages.push({ title: ref.title, dataBase64: n.dataBase64 });
            }
          } catch (e) {
            return { ok: false, created: 0, error: `上游图片《${ref.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。请重新生成或更换这张图后再试（这不是提示词的问题）` };
          }
        }
        try {
          const textRoute = await resolveRoute(ctx, "text");
          if (textRoute.kind === "api") {
            imageDescription = (await providerTextComplete(ctx, textRoute,
              "分析随附的参考图，输出一段可直接并入生图提示词的画面描述：主体外观、场景、构图、光线、色调与风格，英文，120 词以内，不要解释过程。",
              {
                refImageDataUris: normalizedImages.map((r) => `data:image/jpeg;base64,${r.dataBase64}`),
                usageLabel: "批量上游图片分析",
              })).slice(0, 1500);
          } else {
            const vision = await ctx.inference.complete(
              "分析这些参考图，输出一段可直接并入生图提示词的画面描述：主体外观、场景、构图、光线、色调与风格，英文，120 词以内，不要解释过程。",
              {
                schema: z.object({ description: z.string() }),
                images: normalizedImages.map((ref) => ({
                  dataBase64: ref.dataBase64,
                  mimeType: "image/jpeg" as const,
                  filename: `${ref.title}.jpg`,
                  caption: ref.title,
                })),
                timeout_secs: 120,
              },
            );
            imageDescription = vision.description.trim().slice(0, 1500);
          }
        } catch (e) {
          return { ok: false, created: 0, error: `上游图片分析失败：${e instanceof Error ? e.message : "未知错误"}` };
        }
      }
      const finalPrompt = [args.prompt, imageDescription ? `Reference image description: ${imageDescription}` : ""]
        .filter(Boolean).join("\n").slice(0, 4000);
      const genInfo = (args.upstreamImages.length
        ? `已汇总上游图片 ${args.upstreamImages.map((r) => `《${r.title}》`).join("、")}${useProvider && args.mode === "image" ? "（作 image_url 直传）" : "（视觉分析后并入提示词）"}+ 上游/配置文本，批量生成 ${args.count} 个${args.mode === "image" ? "图片" : "文本"}结果`
        : `已汇总上游/配置文本，批量生成 ${args.count} 个${args.mode === "image" ? "图片" : "文本"}结果`)
        + `；渠道：${route.label}`;
      source.genInfo = genInfo;
      const createdIds: string[] = [];
      let textOkCount = 0;
      let textLastError = "";
      for (let i = 0; i < args.count; i++) {
        const node: CanvasNode = {
          id: uid("n"),
          type: args.mode === "image" ? "image" : "text",
          x: source.x + source.w + 90,
          y: source.y + i * 440,
          w: 320,
          title: `${source.title} 结果${i + 1}`,
          prompt: finalPrompt,
          status: args.mode === "image" || useProvider ? "generating" : "idle",
          ratio: args.orientation,
          genStage: args.mode === "image" ? "image" : "text",
          genStageAt: Date.now(),
          genStartedAt: Date.now(),
          genInfo,
          // 分类路由不钉节点（保持跟随分类）；节点明确覆盖才钉
          providerId: route.kind === "api" && route.source === "node" ? String(route.provider.id) : undefined,
          providerModel: useProvider && route.source === "node" ? args.providerModel : undefined,
        };
        canvas.nodes.push(node);
        canvas.edges.push({ id: uid("e"), from: source.id, to: node.id });
        createdIds.push(node.id);
        if (args.mode === "text" && !useProvider) {
          try {
            const result = await ctx.inference.complete(
              `按下面的要求生成一段可直接使用的文本（第 ${i + 1} 个版本，与其他版本角度不同）：\n${finalPrompt}`,
              { schema: z.object({ text: z.string() }), system: "你是短视频编剧助手，输出简体中文，不要解释过程。" },
            );
            node.text = result.text.slice(0, 20000);
            markNodeDone(node, "批量文本（Muse 原生）");
            textOkCount += 1;
          } catch (e) {
            textLastError = e instanceof Error ? e.message : "文本生成失败";
            markNodeError(node, textLastError.slice(0, 300));
          }
        }
      }
      await writeCanvas(ctx, project.id, canvas);
      if (route.kind === "api") {
        try {
          const provider = route.provider;
          const refs = args.mode === "image" ? await refDataUris(ctx, canvas, args.upstreamImages) : [];
          const batchId = uid("batch");
          let okCount = 0;
          let pendingCount = 0;
          let lastError = "";
          for (const [i, targetId] of createdIds.entries()) {
            const r = await runProviderGeneration(ctx, {
              provider, modality: args.mode, modelOverride: route.model,
              pinNode: route.source === "node",
              nodeId: targetId,
              prompt: args.mode === "text"
                ? `按下面的要求生成一段可直接使用的文本（第 ${i + 1} 个版本，与其他版本角度不同）：\n${finalPrompt}`
                : finalPrompt,
              promptDisplay: finalPrompt,
              orientation: args.orientation, refImageDataUris: refs, waitMs: 90_000,
              batchId: args.mode === "image" ? batchId : undefined,
            });
            if (r.ok && r.pending) pendingCount += 1;
            if (r.ok) okCount += 1;
            else lastError = r.error ?? "第三方批量生成失败";
          }
          // 批量图片整批终结刷一次；有第三方 pending 时由 poll 整批终结时刷
          if (args.mode === "image" && pendingCount === 0) {
            await scheduleBalanceRefresh(ctx, okCount > 0 ? "批量生图完成" : "批量生图失败");
          }
          ctx.invalidateQueries();
          return {
            ok: okCount > 0, created: createdIds.length,
            error: okCount === 0 ? lastError : undefined,
            genInfo: `批量生成走${route.label}：${okCount}/${createdIds.length} 个已提交或完成${okCount < createdIds.length ? `，失败原因见节点（${lastError.slice(0, 120)}），没有改走 Muse` : ""}`,
          };
        } catch (e) {
          const message = e instanceof Error ? e.message : "第三方批量生成失败";
          for (const targetId of createdIds) await failProviderNode(ctx, targetId, message);
          if (args.mode === "image") await scheduleBalanceRefresh(ctx, "批量生图失败");
          return { ok: false, created: createdIds.length, error: message };
        }
      }
      if (args.mode === "image") {
        let okCount = 0;
        let lastError = "";
        for (const targetId of createdIds) {
          const r = await generateImageRouted(ctx, {
            nodeId: targetId, prompt: finalPrompt,
            orientation: args.orientation, refImages: [],
          });
          if (r.ok) okCount += 1;
          else lastError = r.error ?? "生图失败";
        }
        await scheduleBalanceRefresh(ctx, okCount > 0 ? "批量生图完成" : "批量生图失败");
        ctx.invalidateQueries();
        return {
          ok: okCount > 0, created: createdIds.length,
          error: okCount === 0 ? lastError : undefined,
          genInfo: `${genInfo}；完成 ${okCount}/${createdIds.length}${okCount < createdIds.length ? `，失败原因见节点（${lastError.slice(0, 120)}）` : ""}`,
        };
      } else {
        if (textOkCount > 0) {
          await logUsage(ctx, "aiText", `批量文本 x${textOkCount}`, COSTS.aiText * textOkCount);
        }
        await scheduleBalanceRefresh(ctx, textOkCount > 0 ? "批量文本生成完成" : "批量文本生成失败");
        ctx.invalidateQueries();
        return {
          ok: textOkCount > 0, created: createdIds.length,
          error: textOkCount === 0 ? (textLastError || "批量文本生成失败") : undefined,
          genInfo: `${genInfo}；完成 ${textOkCount}/${createdIds.length}${textOkCount < createdIds.length ? `，失败原因见节点（${textLastError.slice(0, 120)}）` : ""}`,
        };
      }
      ctx.invalidateQueries();
      return { ok: true, created: createdIds.length, genInfo };
    },
  }),

  reverseImagePrompt: defineAction({
    description: "视觉分析一张图片，反推出可复用的生图提示词，写回指定的文本节点。",
    privileged: [privilegedContracts.normalizeImage, privilegedContracts.readBlobImageJpeg],
    request: z.object({
      nodeId: z.string().max(64),
      title: z.string().max(120).default("图片"),
      // 被反推的图片节点；有服务端原图时客户端传空 dataBase64，服务端直读
      imageNodeId: z.string().max(64).optional(),
      dataBase64: z.string().max(12_000_000).default(""),
      providerId: z.string().max(64).optional(),
      providerModel: z.string().max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const canvasGuard = parseCanvas((await loadProject(ctx)).canvasJson);
      const targetGuard = canvasGuard.nodes.find((n) => n.id === args.nodeId);
      if (!targetGuard || targetGuard.type !== "text") {
        return { ok: false, error: "文本节点不存在或类型不对，没有发起反推" };
      }
      await mutateCanvas(ctx, (canvas) => {
        const node = canvas.nodes.find((n) => n.id === args.nodeId);
        if (node) markNodeGenerating(node, "text");
      });
      try {
        // 同其他视觉路径：字节首选服务端原图（已转码校验），回退客户端
        // 字节时先转码校验，保证喂给模型的字节与声明的 JPEG 一致
        let normalized: { dataBase64: string };
        try {
          const project = await loadProject(ctx);
          const canvas = parseCanvas(project.canvasJson);
          const srcNode = args.imageNodeId ? canvas.nodes.find((n) => n.id === args.imageNodeId) : undefined;
          const resolved = await resolveRefImageJpeg(ctx, srcNode, args.dataBase64);
          normalized = resolved.fromBlob
            ? { dataBase64: resolved.dataBase64 }
            : await ctx.executePrivileged(privilegedContracts.normalizeImage, {
                spaceDir: ctx.spaceDir,
                dataBase64: resolved.dataBase64,
              });
        } catch (e) {
          throw new Error(`图片《${args.title}》无法使用：${e instanceof Error ? e.message : "图片校验失败"}。请重新生成或更换这张图后再试（这不是提示词的问题）`);
        }
        // 反推属文本/视觉分类：选了 API 文本模型（需支持视觉）就走它，
        // 失败如实报错停在本节点，不悄悄改走 Muse。
        const textRoute = await resolveRouteForNode(ctx, "text", args.nodeId, {
          providerId: args.providerId, providerModel: args.providerModel,
        });
        const instruction = "分析这张图片，反推出一段可直接用于生图复刻的提示词。输出两部分：第一行英文提示词（主体、场景、构图、光线、色调、风格、画质词），空一行后用中文简要拆解画面构成与可复用要点。不要解释过程。";
        let resultText: string;
        let genInfo: string;
        if (textRoute.kind === "api") {
          resultText = await providerTextComplete(ctx, textRoute, instruction, {
            refImageDataUris: [`data:image/jpeg;base64,${normalized.dataBase64}`],
            usageLabel: `反推提示词：${args.title.slice(0, 40)}`,
          });
          genInfo = `反推提示词走${textRoute.label}`;
        } else {
          const vision = await ctx.inference.complete(instruction, {
            schema: z.object({ text: z.string() }),
            images: [{ dataBase64: normalized.dataBase64, mimeType: "image/jpeg" as const, filename: `${args.title}.jpg`, caption: args.title }],
            timeout_secs: 120,
          });
          resultText = vision.text;
          genInfo = "反推提示词走 Muse 原生";
          await logUsage(ctx, "aiText", `反推提示词：${args.title.slice(0, 40)}`, COSTS.aiText);
        }
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) {
            node.text = resultText.slice(0, 20000);
            node.genInfo = genInfo;
            markNodeDone(node, genInfo);
          }
        });
        ctx.invalidateQueries();
        return { ok: true, genInfo };
      } catch (e) {
        const message = e instanceof Error ? e.message : "反推提示词失败";
        await mutateCanvas(ctx, (canvas) => {
          const node = canvas.nodes.find((n) => n.id === args.nodeId);
          if (node) markNodeError(node, message.slice(0, 300));
        });
        return { ok: false, error: message };
      }
    },
  }),

  saveBalance: defineAction({
    description: "保存账号额度快照（周额度百分比与额外 token 剩余），由刷新任务或初始化调用。",
    request: z.object({
      weeklyUsedPercent: z.number().int().min(0).max(100).nullable(),
      weeklyResetLabel: z.string().max(80).nullable(),
      additionalLeftLabel: z.string().max(40).nullable(),
      additionalUsedPercent: z.number().int().min(0).max(100).nullable(),
      hasSubscription: z.boolean(),
    }),
    response: z.object({ ok: z.boolean() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      await db.insert(schema.balanceSnapshot).values({
        weeklyUsedPercent: args.weeklyUsedPercent,
        weeklyResetLabel: args.weeklyResetLabel,
        additionalLeftLabel: args.additionalLeftLabel,
        additionalUsedPercent: args.additionalUsedPercent,
        hasSubscription: args.hasSubscription ? 1 : 0,
      });
      // 刷新在途期间又有完整生成终结（pending_again）：本次快照可能读在
      // 那次生成扣费之前，立即补刷一次；否则清掉 pending 状态。
      const refreshState = await loadBalanceRefreshState(ctx).catch(() => null);
      if (refreshState?.pendingAgain) {
        await writeBalanceRefreshState(ctx, {
          pendingSince: new Date(),
          pendingAgain: 0,
          lastReason: refreshState.lastReason,
          lastError: null,
        }).catch(() => undefined);
        const spawned = await spawnBalanceRefreshTask(ctx, refreshState.lastReason || "生成完成后补刷额度");
        if (!spawned.ok) {
          await writeBalanceRefreshState(ctx, {
            pendingSince: null,
            pendingAgain: 0,
            lastReason: refreshState.lastReason,
            lastError: (spawned.error ?? "额度刷新任务派发失败").slice(0, 300),
          }).catch(() => undefined);
        }
      } else if (refreshState?.pendingSince) {
        await writeBalanceRefreshState(ctx, {
          pendingSince: null,
          pendingAgain: 0,
          lastReason: refreshState.lastReason,
          lastError: null,
        }).catch(() => undefined);
      }
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  refreshBalance: defineAction({
    description: "派后台 Agent 读取账号当前周额度与额外 token 余额并回写快照（手动刷新；与生成完成后的自动刷新共用去重通道，已有刷新在途时排队补刷一次）。",
    request: z.object({}),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx) {
      const r = await scheduleBalanceRefresh(ctx, "手动刷新额度");
      if (!r.ok) return { ok: false, error: r.error ?? "额度刷新启动失败" };
      return { ok: true };
    },
  }),

  insertMaterials: defineAction({
    description: "把 Agent 找素材的候选（资产库/项目节点/网络图片）按点选插入画布为对应类型节点，自动排布并标注来源。",
    request: z.object({
      candidateIds: z.array(z.string().max(64)).min(1).max(12),
      sessionId: z.string().max(64).default("default"),
    }),
    response: z.object({
      ok: z.boolean(),
      inserted: z.number(),
      reply: z.string(),
      error: z.string().optional(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const project = await loadProject(ctx);
      const canvas = parseCanvas(project.canvasJson);
      const selected = args.candidateIds
        .map((id) => canvas.materialCandidates.find((c) => c.id === id))
        .filter((c): c is MaterialCandidate => Boolean(c));
      if (selected.length === 0) {
        return { ok: false, inserted: 0, reply: "", error: "候选已失效，请重新找素材" };
      }
      const { inserted, skipped, originX, originY } = insertCandidatesIntoCanvas(canvas, selected);
      const reply = inserted.length
        ? `已把 ${inserted.length} 个素材放到画布右侧新区域（x≈${originX}，y≈${originY} 起排布，不与已有节点重叠）：${inserted.map((n) => `《${n.title}》`).join("、")}。${skipped ? `另有 ${skipped} 个之前已在画布上，未重复插入。` : ""}图片节点可拖线图生视频、作参考生成，视频节点可框选合成。`
        : "这些素材之前已经放到画布上了，没有重复插入。";
      await writeCanvas(ctx, project.id, canvas);
      await db.insert(schema.chatMessages).values({
        role: "assistant",
        content: reply,
        sessionId: args.sessionId,
      });
      await logUsage(ctx, "materials", `插入素材 ${inserted.length} 个`, 0);
      ctx.invalidateQueries();
      return { ok: true, inserted: inserted.length, reply };
    },
  }),

  saveApiProvider: defineAction({
    description: "新增或更新一个第三方 API 服务商配置（OpenAI 兼容/fal.ai/Replicate/自定义 HTTP）。API Key 只存服务端，响应只回掩码；更新时 apiKey 留空表示不改，clearKey=true 表示删除已存 Key。",
    request: z.object({
      id: z.number().int().positive().optional(),
      name: z.string().trim().min(1).max(60),
      kind: z.enum(["openai", "fal", "replicate", "custom"]),
      baseUrl: z.string().trim().min(1).max(500),
      apiKey: z.string().max(500).optional(),
      clearKey: z.boolean().default(false),
      textModel: z.string().trim().max(200).default(""),
      imageModel: z.string().trim().max(200).default(""),
      videoModel: z.string().trim().max(200).default(""),
      audioModel: z.string().trim().max(200).default(""),
      enabled: z.boolean().default(true),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().optional(), warning: z.string().optional(),
      provider: publicProviderSchema.optional(),
    }),
    async handler(ctx, args) {
      const check = checkOutboundUrl(args.baseUrl);
      if (!check.ok) return { ok: false, error: check.error ?? "Base URL 不合法" };
      const db = ctx.db<typeof schema>();
      const baseUrl = args.baseUrl.replace(/\/+$/, "");
      if (args.id) {
        const rows = await db.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, args.id)).limit(1);
        const existing = rows[0];
        if (!existing) return { ok: false, error: "服务商不存在，可能已被删除" };
        const nextKey = args.clearKey ? "" : (args.apiKey?.trim() ? args.apiKey.trim() : existing.apiKey);
        const updated = await db.update(schema.apiProviders).set({
          name: args.name, kind: args.kind, baseUrl, apiKey: nextKey,
          textModel: args.textModel, imageModel: args.imageModel,
          videoModel: args.videoModel, audioModel: args.audioModel,
          enabled: args.enabled ? 1 : 0, updatedAt: new Date(),
        }).where(eq(schema.apiProviders.id, args.id)).returning();
        ctx.invalidateQueries();
        const row = updated[0];
        return { ok: true, warning: check.warning, provider: row ? toPublicProvider(row) : undefined };
      }
      const inserted = await db.insert(schema.apiProviders).values({
        name: args.name, kind: args.kind, baseUrl,
        apiKey: args.clearKey ? "" : (args.apiKey?.trim() ?? ""),
        textModel: args.textModel, imageModel: args.imageModel,
        videoModel: args.videoModel, audioModel: args.audioModel,
        enabled: args.enabled ? 1 : 0,
      }).returning();
      ctx.invalidateQueries();
      const row = inserted[0];
      return { ok: true, warning: check.warning, provider: row ? toPublicProvider(row) : undefined };
    },
  }),

  deleteApiProvider: defineAction({
    description: "删除一个第三方 API 服务商配置（含其 API Key）；进行中的异步任务将无法继续轮询并在节点上标明原因。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), error: z.string().optional() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, args.id)).limit(1);
      if (!rows[0]) return { ok: false, error: "服务商不存在" };
      await db.delete(schema.apiProviders).where(eq(schema.apiProviders.id, args.id));
      // 指向它的分类路由切回 Muse 原生，避免分类悬空报错
      await db.update(schema.modelRoutes)
        .set({ providerId: null, model: "", updatedAt: new Date() })
        .where(eq(schema.modelRoutes.providerId, args.id));
      ctx.invalidateQueries();
      return { ok: true };
    },
  }),

  testApiProvider: defineAction({
    description: "真实测试一个已保存的第三方服务商连接：拉模型列表（自定义 HTTP 为 GET 健康检查），返回成功/失败、HTTP 状态码、延迟与错误信息，不伪造成功。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({
      ok: z.boolean(), status: z.number().optional(), latencyMs: z.number(),
      message: z.string(), modelCount: z.number().optional(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = await db.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, args.id)).limit(1);
      const row = rows[0];
      if (!row) return { ok: false, latencyMs: 0, message: "服务商不存在，请先保存配置再测试" };
      return testConnection(toProviderConfig(row));
    },
  }),

  listProviderModels: defineAction({
    description: "用服务商的 API Key 真实拉取可用模型列表并按图片/视频/文本/音频自动分类（推断不出归其他），标注同系列最新版与每类推荐最新模型，供点选填入不用手打。传 id 用已保存配置（Key 只存服务端、响应不回 Key）；也可传 kind+baseUrl+apiKey 检测尚未保存的草稿（apiKey 不落库）。只拉列表不生成、不耗生成额度；拉不到如实报错，可手动填写。",
    request: z.object({
      id: z.number().int().positive().optional(),
      kind: z.enum(["openai", "fal", "replicate", "custom"]).optional(),
      baseUrl: z.string().trim().max(500).optional(),
      apiKey: z.string().max(500).optional(),
    }),
    response: z.object({
      ok: z.boolean(), status: z.number().optional(), latencyMs: z.number(),
      message: z.string(),
      models: z.array(z.object({
        id: z.string(),
        category: z.enum(["image", "video", "text", "audio", "other"]),
        categorySource: z.enum(["metadata", "name", "unknown"]),
        ownedBy: z.string().optional(),
        created: z.number().optional(),
        isLatestInSeries: z.boolean(),
      })),
      latestByCategory: z.object({
        image: z.string().optional(), video: z.string().optional(),
        text: z.string().optional(), audio: z.string().optional(),
      }),
    }),
    async handler(ctx, args) {
      let cfg: ProviderConfig | undefined;
      if (args.id) {
        const db = ctx.db<typeof schema>();
        const rows = await db.select().from(schema.apiProviders).where(eq(schema.apiProviders.id, args.id)).limit(1);
        const row = rows[0];
        if (!row) {
          return { ok: false, latencyMs: 0, message: "服务商不存在，请先保存配置再检测可用模型", models: [], latestByCategory: {} };
        }
        cfg = toProviderConfig(row);
        // 安全：已存 Key 只发给已保存的配置主机。草稿改了类型/Base URL
        // 时绝不把已存 Key 发到新地址——必须重填 Key 才检测新地址。
        const nextKind = args.kind ?? cfg.kind;
        const nextBase = (args.baseUrl ?? cfg.baseUrl).replace(/\/+$/, "");
        const destinationChanged = nextKind !== cfg.kind || nextBase !== cfg.baseUrl.replace(/\/+$/, "");
        if (destinationChanged && !args.apiKey?.trim()) {
          return {
            ok: false, latencyMs: 0,
            message: "你改了服务商类型或 Base URL：为保护已保存的 API Key，它不会被发到新地址。请在 API Key 栏重新粘贴该地址对应的 Key 后再检测，或先保存配置。",
            models: [], latestByCategory: {},
          };
        }
        cfg = { ...cfg, kind: nextKind, baseUrl: nextBase };
        if (args.apiKey?.trim()) cfg = { ...cfg, apiKey: args.apiKey.trim() };
      } else if (args.kind && args.baseUrl) {
        cfg = {
          id: 0, name: "未保存的服务商", kind: args.kind,
          baseUrl: args.baseUrl.replace(/\/+$/, ""), apiKey: args.apiKey?.trim() ?? "",
          textModel: "", imageModel: "", videoModel: "", audioModel: "", enabled: true,
        };
      }
      if (!cfg) {
        return { ok: false, latencyMs: 0, message: "请先填写 Base URL 与 API Key，再检测可用模型", models: [], latestByCategory: {} };
      }
      return listProviderModels(cfg);
    },
  }),

  testModelRoute: defineAction({
    description: "检测某个模型分类（图片/视频/文本/音频）当前所选模型的可用性：API 模型发真实最小请求（拉模型列表/健康检查并核对模型名，不生成、不产生生成费用），Muse 原生返回可用状态；结果含可用与否、原因、延迟与检测时间，不改路由、不落节点、失败不自动切换渠道。",
    request: z.object({ modality: z.enum(["image", "video", "text", "audio"]) }),
    response: z.object({
      ok: z.boolean(),
      modality: z.enum(["image", "video", "text", "audio"]),
      label: z.string(),
      message: z.string(),
      status: z.number().optional(),
      latencyMs: z.number().optional(),
      checkedAt: z.string(),
    }),
    async handler(ctx, args) {
      const checkedAt = new Date().toISOString();
      let route: RouteResolution;
      try {
        route = await resolveRoute(ctx, args.modality);
      } catch (e) {
        return {
          ok: false, modality: args.modality, label: `${MODALITY_LABEL[args.modality]}分类`,
          message: e instanceof Error ? e.message : "分类渠道不可用", checkedAt,
        };
      }
      if (route.kind === "muse") {
        if (args.modality === "audio") {
          return {
            ok: false, modality: args.modality, label: "Muse 原生",
            message: "Muse 原生暂不支持音频生成：把音频模型切到带音频模型的第三方 API 后可用",
            checkedAt,
          };
        }
        return {
          ok: true, modality: args.modality, label: "Muse 原生",
          message: `Muse 原生${MODALITY_LABEL[args.modality]}模型可用（零配置，生成时消耗你的 Muse 额度；本次检测不消耗额度）`,
          checkedAt,
        };
      }
      const result = await testConnection(route.provider, route.model);
      return {
        ok: result.ok, modality: args.modality, label: route.label,
        message: result.ok
          ? `${result.message}。检测只拉模型列表/健康检查，未生成、不产生生成费用`
          : result.message,
        status: result.status, latencyMs: result.latencyMs, checkedAt,
      };
    },
  }),

  pollApiJobs: defineAction({
    description: "轮询当前项目进行中的第三方异步生成任务（视频/图片/音频/文本），完成则下载结果转存并回写节点，失败或超时在节点上标明可读原因；长视频顺序门图片（三视图/首帧）完成后在已授权批次内自动进入下一阶段。",
    privileged: [
      privilegedContracts.verifyRefBlob,
      privilegedContracts.readBlobImageJpeg,
      privilegedContracts.normalizeImage,
      privilegedContracts.mergeBlobVideos,
      privilegedContracts.extractBlobVideoPoster,
      privilegedContracts.extractBlobVideoLastFrame,
    ],
    request: z.object({}),
    response: z.object({
      ok: z.boolean(), checked: z.number(), completed: z.number(),
      failed: z.number(), pending: z.number(),
    }),
    async handler(ctx) {
      const r = await pollPendingApiJobs(ctx);
      return { ok: true, ...r };
    },
  }),

  generateAudio: defineAction({
    description: "用第三方 API 为音频节点生成配音/音频（OpenAI 兼容走 /audio/speech，其余类型按各自队列协议），结果存入资产并回写节点。Muse 原生暂无音频生成，未配置服务商时如实提示。",
    request: z.object({
      nodeId: z.string().max(64),
      text: z.string().trim().min(1).max(4000),
      providerId: z.string().max(64).optional(),
      providerModel: z.string().max(200).optional(),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), genInfo: z.string().optional() }),
    async handler(ctx, args) {
      const canvas0 = parseCanvas((await loadProject(ctx)).canvasJson);
      const targetNode = canvas0.nodes.find((n) => n.id === args.nodeId);
      if (!targetNode || targetNode.type !== "audio") {
        return { ok: false, error: "音频节点不存在或类型不对，没有发起生成" };
      }
      let route: RouteResolution;
      try {
        route = await resolveRouteForNode(ctx, "audio", args.nodeId, {
          providerId: args.providerId, providerModel: args.providerModel,
        });
      } catch (e) {
        const message = e instanceof Error ? e.message : "音频渠道不可用";
        await failProviderNode(ctx, args.nodeId, message);
        return { ok: false, error: message };
      }
      if (route.kind === "muse") {
        const message = "音频分类当前是 Muse 原生，但 Muse 原生暂不支持音频生成：请先在「模型分类 / API」里把音频模型切到一个带音频模型的第三方服务商，再生成（不会自动改走其他渠道）";
        await failProviderNode(ctx, args.nodeId, message);
        return { ok: false, error: message };
      }
      return await runProviderGeneration(ctx, {
        provider: route.provider, modality: "audio", modelOverride: route.model,
        nodeId: args.nodeId, prompt: args.text, promptDisplay: args.text, waitMs: 90_000,
        pinNode: route.source === "node",
      });
    },
  }),

  setModelRoute: defineAction({
    description: "设置某个模型分类（图片/视频/文本/音频）的生成渠道：providerId 为空切回 Muse 原生（默认零配置）；非空则该分类任务优先走该第三方服务商+模型（model 留空用服务商该分类默认模型），其他分类不受影响。切换只影响之后发起的生成，不改已有节点与成片。",
    request: z.object({
      modality: z.enum(["image", "video", "text", "audio"]),
      providerId: z.number().int().positive().nullable(),
      model: z.string().trim().max(200).default(""),
    }),
    response: z.object({
      ok: z.boolean(), error: z.string().optional(),
      routes: z.array(z.object({
        modality: z.enum(["image", "video", "text", "audio"]),
        providerId: z.number().nullable(), model: z.string(),
        isApi: z.boolean(), label: z.string(), problem: z.string(),
      })).optional(),
    }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      if (args.providerId !== null) {
        const rows = await db.select().from(schema.apiProviders)
          .where(eq(schema.apiProviders.id, args.providerId)).limit(1);
        const row = rows[0];
        if (!row) return { ok: false, error: "所选服务商不存在，请先在「模型分类 / API」添加" };
        const cfg = toProviderConfig(row);
        if (!cfg.enabled) return { ok: false, error: `服务商「${cfg.name}」已停用，先启用再设为${MODALITY_LABEL[args.modality]}分类渠道` };
        if (!cfg.apiKey) return { ok: false, error: `服务商「${cfg.name}」还没配置 API Key，先填 Key 再设为${MODALITY_LABEL[args.modality]}分类渠道` };
        if (!modelFor(cfg, args.modality, args.model)) {
          return { ok: false, error: `还没设置${MODALITY_LABEL[args.modality]}模型名：在服务商里填${MODALITY_LABEL[args.modality]}默认模型，或在分类行里填模型名` };
        }
      }
      const existing = await db.select().from(schema.modelRoutes)
        .where(eq(schema.modelRoutes.modality, args.modality)).limit(1);
      if (existing[0]) {
        await db.update(schema.modelRoutes)
          .set({ providerId: args.providerId, model: args.providerId === null ? "" : args.model, updatedAt: new Date() })
          .where(eq(schema.modelRoutes.modality, args.modality));
      } else {
        await db.insert(schema.modelRoutes).values({
          modality: args.modality,
          providerId: args.providerId,
          model: args.providerId === null ? "" : args.model,
        });
      }
      ctx.invalidateQueries();
      return { ok: true, routes: await loadModelRoutes(ctx) };
    },
  }),

  restoreNodeVersion: defineAction({
    description: "把节点回退到某个历史版本（图片/视频/音频/文本）：当前产物先入历史再切换，回退本身可逆，不重新生成、不耗额度。",
    request: z.object({
      nodeId: z.string().max(64),
      versionId: z.string().max(64),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), message: z.string().optional() }),
    async handler(ctx, args) {
      let result: { ok: boolean; error?: string; message?: string } = { ok: false, error: "节点不存在" };
      await mutateCanvas(ctx, (canvas) => {
        const node = canvas.nodes.find((n) => n.id === args.nodeId);
        if (!node) return;
        if (node.status === "generating") {
          result = { ok: false, error: "节点正在生成中，等生成结束后再回退版本" };
          return;
        }
        const version = (node.versions ?? []).find((v) => v.id === args.versionId);
        if (!version) {
          result = { ok: false, error: "该版本已不在历史列表里（只保留最近 20 份）" };
          return;
        }
        snapshotNodeVersion(node, "回退前版本");
        node.blobKey = version.blobKey;
        node.url = version.url;
        node.posterBlobKey = version.posterBlobKey;
        node.posterUrl = version.posterUrl;
        node.contentType = version.contentType;
        if (version.prompt !== undefined) node.prompt = version.prompt;
        if (version.text !== undefined) node.text = version.text;
        node.genInfo = `已回退到 ${new Date(version.at).toLocaleString("zh-CN")} 的版本${version.source ? `（${version.source}）` : ""}，回退前的产物已留在版本历史里`.slice(0, 600);
        node.status = "idle";
        node.error = undefined;
        node.errorAt = undefined;
        node.genStage = "done";
        node.genStageAt = Date.now();
        node.genStartedAt = undefined;
        result = { ok: true, message: `已回退到历史版本（${version.source ?? "生成"}）` };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  reorderSegments: defineAction({
    description: "分镜时间轴拖拽调序：按新顺序重排长视频分段（必须是现有分段的完整排列），同步合成节点的片段顺序；不重新生成任何片段，调序后完整视频需重新合成（不耗生成额度）。",
    request: z.object({
      segmentNodeIds: z.array(z.string().max(64)).min(1).max(60),
    }),
    response: z.object({ ok: z.boolean(), error: z.string().optional(), message: z.string().optional() }),
    async handler(ctx, args) {
      let result: { ok: boolean; error?: string; message?: string } = { ok: false, error: "当前项目没有长视频分镜" };
      await mutateCanvas(ctx, (canvas) => {
        const progress = canvas.longVideoProject;
        if (!progress || !progress.segmentNodeIds.length) return;
        const current = progress.segmentNodeIds;
        const next = args.segmentNodeIds;
        const sameSet = next.length === current.length
          && new Set(next).size === next.length
          && next.every((id) => current.includes(id));
        if (!sameSet) {
          result = { ok: false, error: "调序名单与当前分段不一致，已刷新时间轴，请重试" };
          return;
        }
        const byId = new Map(canvas.nodes.map((n) => [n.id, n]));
        if (next.some((id) => byId.get(id)?.status === "generating")) {
          result = { ok: false, error: "有分段正在生成中，生成结束后再调序" };
          return;
        }
        // 连贯模式部分完成时调序会打断真实末帧接力链（下一段的首帧
        // 来自上一段末帧），只允许全部完成后的重新合成调序，或未开始
        // 生成前的调序；分镜模式每段独立首帧，不受此限。
        const doneCount = current.filter((id) => byId.get(id)?.blobKey).length;
        if (progress.mode === "continuous" && doneCount > 0 && doneCount < current.length) {
          result = { ok: false, error: "连贯模式已生成一部分，调序会打断真实末帧接力；等全部段生成完后可调序重新合成" };
          return;
        }
        progress.segmentNodeIds = [...next];
        progress.batchSegmentIds = next.filter((id) => progress.batchSegmentIds.includes(id));
        progress.updatedAt = Date.now();
        const merged = progress.mergedNodeId ? byId.get(progress.mergedNodeId) : undefined;
        if (merged) {
          merged.clips = [...next];
          merged.genInfo = `分镜顺序已调整：${next.map((id) => `《${byId.get(id)?.title ?? id}》`).join(" → ")}。完整视频还是旧顺序，点时间轴「按新顺序重新合成」更新（不耗生成额度）`.slice(0, 600);
        }
        result = {
          ok: true,
          message: merged
            ? "分镜顺序已更新，完整视频需重新合成（不耗生成额度）"
            : "分镜顺序已更新",
        };
      });
      ctx.invalidateQueries();
      return result;
    },
  }),

  addApiUsageEntry: defineAction({
    description: "手动加入一条第三方 API 用量记录（账本只自动记录 Muse 消耗，API 由用户选择是否手动记）：填说明、金额/数量与单位（如 ¥ / $ / 次 / token），与 Muse 合计分开、不计入 ✦ 合计。",
    request: z.object({
      label: z.string().trim().min(1, "请填写说明").max(120),
      amount: z.number().finite().min(0).max(1_000_000_000),
      unit: z.string().trim().max(16).default(""),
    }),
    response: z.object({ ok: z.boolean(), id: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const inserted = await db.insert(schema.usageLog).values({
        kind: "api-manual",
        label: args.label,
        cost: 0,
        source: "api-manual",
        amount: args.amount,
        unit: args.unit,
      }).returning({ id: schema.usageLog.id });
      ctx.invalidateQueries();
      return { ok: true, id: inserted[0]?.id ?? 0 };
    },
  }),

  deleteApiUsageEntry: defineAction({
    description: "删除一条用户手动加入的第三方 API 用量记录（只能删手动加入的；Muse 自动记录与历史 API 自动记录不删）。",
    request: z.object({ id: z.number().int().positive() }),
    response: z.object({ ok: z.boolean(), deleted: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const deleted = await db.delete(schema.usageLog)
        .where(and(eq(schema.usageLog.id, args.id), eq(schema.usageLog.source, "api-manual")))
        .returning({ id: schema.usageLog.id });
      ctx.invalidateQueries();
      return { ok: true, deleted: deleted.length };
    },
  }),

  clearChat: defineAction({
    description: "删除右侧 Agent 会话记录：默认删指定 sessionId；all=true 时清空全部会话消息（清空重做用，不动项目、服务商、路由、额度与用量流水），返回实际删除条数。",
    request: z.object({
      sessionId: z.string().max(64).default("default"),
      all: z.boolean().default(false),
    }),
    response: z.object({ ok: z.boolean(), deleted: z.number() }),
    async handler(ctx, args) {
      const db = ctx.db<typeof schema>();
      const rows = args.all
        ? await db.select().from(schema.chatMessages)
        : await db.select().from(schema.chatMessages).where(eq(schema.chatMessages.sessionId, args.sessionId));
      if (args.all) await db.delete(schema.chatMessages);
      else await db.delete(schema.chatMessages).where(eq(schema.chatMessages.sessionId, args.sessionId));
      ctx.invalidateQueries();
      return { ok: true, deleted: rows.length };
    },
  }),

  // 定向清理（主人明确指令专用）：一次性删掉某个已取消任务的全部痕迹——
  // 指定画布项目（含节点与该项目的第三方任务记录）、指定会话的全部聊天
  // 消息、指定 id 的用量流水（Muse 自动记录与历史 API 自动记录也删，
  // 但仅限显式传入的 id）。bossApproved 必须为 true、reason 必须写主人
  // 原话，否则拒绝且不删任何东西。其他项目、服务商、模型路由、额度
  // 快照一律不动；媒体 blob 不删（可能被其他项目引用）。
  purgeproject: defineAction({
    description: "定向清理已取消任务（主人明确指令专用，bossApproved 必须为 true、reason 写主人原话）：删除指定画布项目（含节点与该项目未完成/全部第三方任务记录）、指定会话的全部聊天消息、指定 id 的用量流水条目（包括 Muse 自动记录与历史 API 自动记录，仅限显式传入的 id）；当前项目被删则切到剩余项目；其他项目、服务商、路由、额度快照不动。bossApproved 非 true 时拒绝且不删任何东西。",
    request: z.object({
      projectId: z.number().int().positive(),
      sessionIds: z.array(z.string().trim().min(1).max(64)).max(50).default([]),
      usageIds: z.array(z.number().int().positive()).max(500).default([]),
      bossApproved: z.boolean(),
      reason: z.string().trim().min(1, "reason 必须写主人原话").max(500),
    }),
    response: z.object({
      ok: z.boolean(),
      error: z.string().optional(),
      projectDeleted: z.boolean(),
      deletedJobs: z.number(),
      deletedChatMessages: z.number(),
      deletedUsageEntries: z.number(),
      activeProjectId: z.number().optional(),
    }),
    async handler(ctx, args) {
      if (args.bossApproved !== true) {
        return {
          ok: false,
          error: "purgeproject 需要主人明确指令：bossApproved 必须为 true，未删除任何数据",
          projectDeleted: false,
          deletedJobs: 0,
          deletedChatMessages: 0,
          deletedUsageEntries: 0,
        };
      }
      const db = ctx.db<typeof schema>();
      const sessionIds = [...new Set(args.sessionIds)];
      const usageIds = [...new Set(args.usageIds)];

      const rows = await db.select().from(schema.projects).orderBy(asc(schema.projects.id));
      const target = rows.find((r) => r.id === args.projectId);

      // 该项目的第三方任务记录全部删除（未完成的一并清掉，避免孤儿任务
      // 回写或重试；已完成/失败的也是该项目的记录，随项目一起清）。
      // 计数一律删除前先查（同 clearChat 口径），不依赖 delete returning。
      const jobRows = await db.select({ id: schema.apiJobs.id }).from(schema.apiJobs)
        .where(eq(schema.apiJobs.projectId, args.projectId));
      await db.delete(schema.apiJobs).where(eq(schema.apiJobs.projectId, args.projectId));

      let projectDeleted = false;
      if (target) {
        await db.delete(schema.projects).where(eq(schema.projects.id, args.projectId));
        projectDeleted = true;
      }

      // 当前项目被删（或剩余项目里没有 active）则切到剩余的第一个项目；
      // 一个项目都不剩时不新建，下次打开画布 loadProject 会自动建空白项目。
      const remaining = rows.filter((r) => r.id !== args.projectId);
      let activeProjectId = remaining.find((r) => r.active === 1)?.id;
      if (activeProjectId === undefined && remaining.length > 0) {
        const next = remaining[0];
        if (next) {
          await db.update(schema.projects).set({ active: 1 }).where(eq(schema.projects.id, next.id));
          activeProjectId = next.id;
        }
      }

      let deletedChatMessages = 0;
      if (sessionIds.length > 0) {
        const rowsToDelete = await db.select({ id: schema.chatMessages.id }).from(schema.chatMessages)
          .where(inArray(schema.chatMessages.sessionId, sessionIds));
        await db.delete(schema.chatMessages)
          .where(inArray(schema.chatMessages.sessionId, sessionIds));
        deletedChatMessages = rowsToDelete.length;
      }

      // 用量流水只删显式传入的 id，不按 source 过滤：Muse 自动记录、
      // 历史 API 自动记录、手动记录都在可删范围内，未传入的一律不动。
      let deletedUsageEntries = 0;
      if (usageIds.length > 0) {
        const rowsToDelete = await db.select({ id: schema.usageLog.id }).from(schema.usageLog)
          .where(inArray(schema.usageLog.id, usageIds));
        await db.delete(schema.usageLog)
          .where(inArray(schema.usageLog.id, usageIds));
        deletedUsageEntries = rowsToDelete.length;
      }

      ctx.invalidateQueries();
      return {
        ok: true,
        projectDeleted,
        deletedJobs: jobRows.length,
        deletedChatMessages,
        deletedUsageEntries,
        activeProjectId,
      };
    },
  }),
} satisfies ActionsModule;
