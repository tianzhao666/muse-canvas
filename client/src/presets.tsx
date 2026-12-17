import { useMemo, useState } from "react";
import { FolderPlus, LayoutTemplate, Plus, Search } from "lucide-react";
import type { CanvasData, CanvasEdge, CanvasNode } from "../../server/src/actions";

/* 预设画布库：借鉴 GitHub 成熟方案的工作流组织形态（basketikun/infinite-canvas MIT、
   ComfyUI GPL-3.0 仅借鉴节点/批量/队列组织、xyflow React Flow MIT 借鉴节点交互、
   Excalidraw MIT 借鉴白板手感与快捷键），本画布自有实现，未复制受限代码，
   不是任何厂商的官方模板。全部预设只用 Muse 原生生成（默认零配置）或可选
   第三方云端 API，不依赖本地 GPU/本地模型/本地服务（如本地 ComfyUI/Ollama/SD）。
   每个预设都是真实节点+连线：提示词预填可编辑中文占位，媒体节点为空待生成。 */

export const PRESET_SOURCES = {
  basketikun: {
    label: "basketikun/infinite-canvas（MIT）· 借鉴 AI 创作画布/素材与提示词库组织",
    url: "https://github.com/basketikun/infinite-canvas/blob/main/apps/docs/content/docs/overview/features.mdx",
  },
  comfyui: {
    label: "ComfyUI（GPL-3.0）· 仅借鉴节点/批量/队列组织，未引入代码与本地流水线",
    url: "https://comfy.org/hub/workflows/",
  },
  xyflow: {
    label: "xyflow / React Flow（MIT）· 借鉴节点交互/小地图/框选",
    url: "https://github.com/xyflow/xyflow",
  },
  excalidraw: {
    label: "Excalidraw（MIT）· 借鉴白板手感/快捷键",
    url: "https://github.com/excalidraw/excalidraw?ref=ossgallery",
  },
} as const;
export type PresetSourceKey = keyof typeof PRESET_SOURCES;

type NodeSpec = {
  key: string;
  type: CanvasNode["type"];
  col: number;
  title: string;
  /** text 节点正文 / image·video·config 节点提示词 / audio 节点说明 */
  content?: string;
  ratio?: CanvasNode["ratio"];
  camera?: string;
  duration?: number;
  genMode?: CanvasNode["genMode"];
  count?: number;
  refFirstKey?: string;
  refLastKey?: string;
};

export type BuiltinPreset = {
  id: string;
  name: string;
  category: string;
  level: "入门" | "进阶";
  source: PresetSourceKey;
  inspiration: string;
  desc: string;
  scene: string;
  nodes: NodeSpec[];
  edges: [string, string][];
};

const T = (key: string, col: number, title: string, content: string): NodeSpec => ({ key, type: "text", col, title, content });
const I = (key: string, col: number, title: string, content: string, extra: Partial<NodeSpec> = {}): NodeSpec =>
  ({ key, type: "image", col, title, content, ratio: "landscape", ...extra });
const V = (key: string, col: number, title: string, content: string, extra: Partial<NodeSpec> = {}): NodeSpec =>
  ({ key, type: "video", col, title, content, ratio: "landscape", camera: "无", duration: 30, ...extra });
const C = (key: string, col: number, title: string, content: string, extra: Partial<NodeSpec> = {}): NodeSpec =>
  ({ key, type: "config", col, title, content, genMode: "image", count: 2, ratio: "landscape", ...extra });
const A = (key: string, col: number, title: string, content: string): NodeSpec => ({ key, type: "audio", col, title, content });

export const BUILTIN_PRESETS: BuiltinPreset[] = [
  {
    id: "jimeng-text2img2video",
    name: "文生图 → 图生视频",
    category: "入门",
    level: "入门",
    source: "basketikun",
    inspiration: "即梦式工作流灵感",
    desc: "先把想法扩写成画面提示词，生一张定格图，再以它为参考图生成视频，最后补封面与文案。",
    scene: "日常短视频、氛围感片段、第一次上手先跑通全流程",
    nodes: [
      T("idea", 0, "1 · 想法", "在这里写你的想法：一句话即可。例如「雨夜便利店门口，女孩撑伞回头」。点下方「AI 扩写」可扩成完整大纲。"),
      T("prompt", 1, "2 · 画面提示词", "主体+动作+场景+光线+镜头+风格。例：年轻女孩站在雨夜便利店门口，透明雨伞，霓虹灯倒影在湿地面，电影感，浅景深。"),
      I("still", 2, "3 · 定格图（待生成）", "年轻女孩站在雨夜便利店门口，透明雨伞，霓虹倒影，电影感光线，浅景深，16:9。改成你的画面后点「生成」。"),
      V("clip", 3, "4 · 图生视频（待生成）", "参考 @图片1 的画面，一条约 30 秒单段直出：0–8 秒女孩撑伞站在便利店门口、雨丝飘落；8–18 秒缓缓回头看向镜头，霓虹灯轻微闪烁，镜头缓慢推近；18–30 秒浅笑停留，氛围安静治愈，音乐连续。生成前先把定格图连线进来并在提示词里 @ 它。"),
      I("cover", 4, "5 · 封面图（待生成）", "竖版短视频封面：同一女孩撑伞回头的特写，高对比，画面上方留标题空白。", { ratio: "portrait" }),
      T("copy", 4, "6 · 发布文案", "标题：\n正文：\n话题标签：#氛围感 #治愈系"),
    ],
    edges: [["idea", "prompt"], ["prompt", "still"], ["still", "clip"], ["still", "cover"], ["clip", "copy"]],
  },
  {
    id: "kling-first-last-frame",
    name: "首尾帧视频",
    category: "视频",
    level: "入门",
    source: "comfyui",
    inspiration: "可灵式首尾帧灵感",
    desc: "先定首帧和尾帧两张图，再生成中间过渡：变装、昼夜交替、季节流转这类「从 A 到 B」最稳。",
    scene: "变装转场、昼夜/四季变化、产品前后对比",
    nodes: [
      T("plan", 0, "1 · 变化设计", "写清起点与终点：同一主体、同一机位，只让一个变量变化。例：同一间卧室，清晨→深夜，窗外光线与台灯状态变化，家具位置不变。"),
      I("first", 1, "2 · 首帧图（待生成）", "清晨的卧室，阳光从窗帘缝隙洒入，床铺整洁，固定机位全景。"),
      I("last", 1, "3 · 尾帧图（待生成）", "同一间卧室同一机位，深夜，台灯暖光，窗外月色，家具位置与首帧完全一致。"),
      V("clip", 2, "4 · 首尾帧视频（待生成）", "一条约 30 秒固定机位延时感过渡：0–10 秒清晨阳光渐暗，10–20 秒台灯亮起、窗外由昼转夜，20–30 秒落到尾帧的深夜画面停留；家具位置保持不变，变化平滑自然。生成前在下方下拉里把首帧/尾帧分别选为节点 2 和节点 3。", { refFirstKey: "first", refLastKey: "last" }),
    ],
    edges: [["plan", "first"], ["plan", "last"], ["first", "clip"], ["last", "clip"]],
  },
  {
    id: "runway-camera-control",
    name: "镜头控制单镜",
    category: "视频",
    level: "进阶",
    source: "basketikun",
    inspiration: "Runway 式镜头控制灵感",
    desc: "一张参考图配四种运镜各生成一条，横向对比挑最合适的镜头语言。",
    scene: "广告镜头测试、运镜选型、同一画面多版本备选",
    nodes: [
      I("ref", 0, "1 · 参考图（待生成或上传）", "山顶观景台上的旅行者背影，云海日出，电影感。也可以上传你自己的图替换。"),
      V("push", 1, "2 · 缓慢推近", "参考 @图片1：镜头从全景缓慢推近到旅行者肩部特写，云海流动，金色晨光。", { camera: "缓慢推近" }),
      V("orbit", 1, "3 · 环绕主体", "参考 @图片1：镜头以旅行者为中心缓慢环绕 90 度，背景云海与山脊随之转动。", { camera: "环绕主体" }),
      V("lift", 1, "4 · 升降拉远", "参考 @图片1：镜头从人物近景升起并拉远，露出整片云海与山脉全貌。", { camera: "升降镜头" }),
      V("handheld", 1, "5 · 手持跟随", "参考 @图片1：手持镜头跟随旅行者向前走两步，轻微晃动，真实临场感。", { camera: "手持跟随" }),
      T("pick", 2, "6 · 选片记录", "对比四条运镜后记录：哪条最稳、哪条有漂移、最终采用哪条。"),
    ],
    edges: [["ref", "push"], ["ref", "orbit"], ["ref", "lift"], ["ref", "handheld"], ["push", "pick"], ["orbit", "pick"], ["lift", "pick"], ["handheld", "pick"]],
  },
  {
    id: "luma-keyframe-extend",
    name: "关键帧延展续写",
    category: "长视频",
    level: "进阶",
    source: "comfyui",
    inspiration: "Luma 式关键帧延展灵感",
    desc: "单段最长约 30 秒；超过 30 秒的叙事抽尾帧作下一段首帧逐段延展（60 秒=2 段），每段只写一个新变化、段内按时间轴写节拍。",
    scene: "30 秒不够用、想把单镜延展成 60 秒以上连续叙事",
    nodes: [
      I("start", 0, "1 · 起始画面（待生成）", "小机器人在废弃车站站台上，晨雾，暖色信号灯，电影感。"),
      V("seg1", 1, "2 · 第 1 段 · 约 30 秒（待生成）", "参考 @图片1，一条约 30 秒：0–8 秒小机器人站在站台望向远方，8–20 秒沿站台缓慢向前走、雾气流动、镜头跟拍，20–30 秒脚步放缓、以易承接的姿态收尾。生成后选中它点工具条「抽帧」得到尾帧图。", { refFirstKey: "start" }),
      I("tail1", 2, "3 · 第 1 段尾帧（抽帧后替换）", "把第 1 段的抽帧结果放到这个节点（上传替换），作为下一段首帧。"),
      V("seg2", 3, "4 · 第 2 段 · 约 30 秒（待生成）", "从尾帧画面继续约 30 秒：0–10 秒承接上段姿态继续前行，10–22 秒停下抬头看向远处驶来的列车灯光、镜头缓慢推近，22–30 秒列车灯光照亮面部定格收尾。只写这一个新变化，主体与场景保持一致。", { refFirstKey: "tail1" }),
      T("merge", 4, "5 · 合成说明", "两段（共约 60 秒）都生成后，框选两个视频节点点「合成」，按顺序拼成一条完整视频。接缝卡顿先检查尾帧与下一段首帧是否一致。30 秒内不用本预设，直接单段直出。"),
    ],
    edges: [["start", "seg1"], ["seg1", "tail1"], ["tail1", "seg2"], ["seg1", "merge"], ["seg2", "merge"]],
  },
  {
    id: "comfyui-batch",
    name: "节点批量工作流",
    category: "图片",
    level: "进阶",
    source: "comfyui",
    inspiration: "ComfyUI 式节点批量灵感",
    desc: "文本定风格、配置节点批量出图、再批量出文案：一次产出多张候选挑图。",
    scene: "海报候选、电商主图多版本、风格探索",
    nodes: [
      T("style", 0, "1 · 风格与主体", "主体：一只戴围巾的橘猫。风格：日系水彩、柔和配色、留白。约束：无文字、无水印。"),
      I("ref", 0, "2 · 风格参考图（可选）", "日系水彩插画，戴红围巾的橘猫坐在窗台，柔和光线。生成或上传一张作风格锚点，连入配置节点。", { ratio: "square" }),
      C("batchImg", 1, "3 · 批量生图配置", "基于上游风格与参考图，生成不同姿态/场景的同风格画面：窗台、雪地、书店、屋顶。", { count: 4, ratio: "square" }),
      C("batchText", 1, "4 · 批量文案配置", "为这组插画写 3 个版本的配文：治愈向、幽默向、诗意向，各 30 字内。", { genMode: "text", count: 3 }),
      T("pick", 2, "5 · 挑图记录", "记录入选的图与文案组合，以及淘汰原因（构图/一致性/文字错误）。"),
    ],
    edges: [["style", "batchImg"], ["ref", "batchImg"], ["style", "batchText"], ["batchImg", "pick"], ["batchText", "pick"]],
  },
  {
    id: "character-consistency",
    name: "角色一致性：三视图 → 定格图 → 视频",
    category: "角色一致性",
    level: "进阶",
    source: "basketikun",
    inspiration: "角色定妆工作流灵感",
    desc: "先写角色锁定词并生成三视图定妆，后续每张定格图与每条 30 秒视频都引用它，脸和服装不漂移。",
    scene: "原创角色短片、IP 形象、系列视频同一主角",
    nodes: [
      T("lock", 0, "1 · 角色锁定词", "逐字复用、不要缩写：脸型→眼睛→眉鼻唇→头发→左右特征→上身→下身→鞋→材质，颜色写具体色值范围。例：圆脸，杏眼，黑色长直发及腰，左耳一颗小痣，米白针织开衫，浅蓝直筒牛仔裤，白色帆布鞋。"),
      I("sheet", 1, "2 · 角色三视图（待生成）", "按左侧锁定词生成角色三视图设定图：同一角色大近景+正面/侧面/背面全身，浅色纯背景，无文字。生成后核对脸、发型、服装是否与锁定词一致。", { ratio: "landscape" }),
      I("still1", 2, "3 · 定格图 A（待生成）", "参考 @图片1 的同一角色（锁定词全文复述）：站在图书馆书架前回头微笑，暖光，浅景深。"),
      I("still2", 2, "4 · 定格图 B（待生成）", "参考 @图片1 的同一角色（锁定词全文复述）：湖边伸手接落叶，逆光，微风吹动发梢。"),
      V("clip1", 3, "5 · 视频 A · 约 30 秒（待生成）", "参考 @图片1 的角色与场景，一条约 30 秒：0–8 秒她在书架前回头，8–20 秒转身走向镜头轻轻挥手、镜头缓慢推近，20–30 秒近景浅笑停留，表情自然，锁定词全文复述。", { refFirstKey: "still1" }),
      V("clip2", 3, "6 · 视频 B · 约 30 秒（待生成）", "参考 @图片1 的角色与场景，一条约 30 秒：0–10 秒湖边落叶飘落，10–22 秒她伸手接住一片，22–30 秒低头浅笑定格，镜头固定，锁定词全文复述。", { refFirstKey: "still2" }),
    ],
    edges: [["lock", "sheet"], ["sheet", "still1"], ["sheet", "still2"], ["still1", "clip1"], ["still2", "clip2"]],
  },
  {
    id: "long-video-60s",
    name: "长视频多片段分镜（60/90 秒）",
    category: "长视频",
    level: "进阶",
    source: "comfyui",
    inspiration: "多片段拼接成片灵感",
    desc: "总时长>30 秒才用：分镜表先行、逐段生成、最后合成。单段最长约 30 秒，60 秒=2 段、90 秒=3 段；只要 30 秒就一段直出、不用本预设。",
    scene: "60–90 秒完整短片、校园/旅行/产品长叙事",
    nodes: [
      T("script", 0, "1 · 剧本大纲", "主题：\n总时长：60 秒（2 段×约30秒）/ 90 秒（3 段×约30秒）；30 秒内一段直出不用本预设。\n起承转合：开场钩子→推进→高潮→收尾引导。每段承担一个完整节拍组，段内再按 0–6/6–15/15–24/24–30 秒写小节拍。"),
      T("board", 1, "2 · 分镜表", "逐段写：场景/动作/机位/接点判定（续/切/匹配/搭桥）/声音/首帧图。\n第1段（0–30秒）：\n第2段（30–60秒）：\n第3段（60–90秒，90 秒版才需要）："),
      I("hero", 2, "3 · 主角三视图（待生成）", "主角定妆三视图：锁定词全文写在这里生成，后续每段提示词逐字复述。顺序：三视图成功→首帧图→逐段视频。"),
      V("s1", 3, "4 · 第 1 段 · 约 30 秒（待生成）", "三段式提示词：参考图清单（@图片1 三视图）/保留项（锁定词全文+禁止清单）/本段新变化按 0–6/6–15/15–24/24–30 秒节拍写（开场钩子→推进），段尾动作放缓易承接。"),
      V("s2", 3, "5 · 第 2 段 · 约 30 秒（待生成）", "同上三段式，段内 0–30 秒节拍写转折/高潮；接点判定写明续/切，上一段尾帧只是软参考、不是首帧锁定。60 秒版到此段结束，合成前 2 段。"),
      V("s3", 3, "6 · 第 3 段 · 约 30 秒（90 秒版，待生成）", "同上三段式，段内节拍写收尾与引导，结尾画面停留。60 秒版删掉本节点。"),
      T("merge", 4, "7 · 合成与验收", "框选全部片段点「合成」按顺序拼接；逐接缝检查卡顿/脸漂移/音乐变化，问题段单独重生成再合成。"),
    ],
    edges: [["script", "board"], ["board", "hero"], ["hero", "s1"], ["board", "s1"], ["s1", "s2"], ["s2", "s3"], ["s3", "merge"], ["s2", "merge"]],
  },
  {
    id: "comic-drama",
    name: "漫剧故事短片",
    category: "漫剧MV",
    level: "进阶",
    source: "basketikun",
    inspiration: "漫剧流水线灵感",
    desc: "剧本拆格、逐格出图、配旁白文案、再逐格动起来：竖屏漫剧的标准流水线。",
    scene: "竖屏漫剧、小说推文、剧情号",
    nodes: [
      T("script", 0, "1 · 漫剧剧本", "题材：\n钩子（前3秒）：\n冲突推进：\n反转/悬念结尾：\n台词单句不超过 20 字，标注每格画面。"),
      I("hero", 1, "2 · 主角设定图（待生成）", "漫剧主角设定：动漫风，标志性发型与服装写死，后续每格引用保持一致。", { ratio: "portrait" }),
      I("panel1", 2, "3 · 第 1 格（待生成）", "参考 @图片1 同一角色，竖屏漫画格：开场冲突画面，表情夸张，留白放字幕。", { ratio: "portrait" }),
      I("panel2", 2, "4 · 第 2 格（待生成）", "参考 @图片1 同一角色，竖屏漫画格：冲突升级，近景特写。", { ratio: "portrait" }),
      I("panel3", 2, "5 · 第 3 格（待生成）", "参考 @图片1 同一角色，竖屏漫画格：反转揭晓，留悬念。", { ratio: "portrait" }),
      A("voice", 3, "6 · 旁白文案", "逐格旁白（语气/停顿标注）：\n第1格：\n第2格：\n第3格：\n配置了第三方音频模型时可在此节点直接生成配音。"),
      V("clip", 3, "7 · 动效视频 · 约 30 秒（待生成）", "参考 @图片1 的漫画格画面，一条约 30 秒竖屏漫剧动效：0–8 秒开场冲突定格推近，8–20 秒人物表情与发丝微动、旁白推进，20–30 秒反转表情特写留悬念。", { ratio: "portrait", refFirstKey: "panel1" }),
    ],
    edges: [["script", "hero"], ["hero", "panel1"], ["hero", "panel2"], ["hero", "panel3"], ["script", "voice"], ["panel1", "clip"]],
  },
  {
    id: "product-ad",
    name: "产品广告 / 电商",
    category: "电商广告",
    level: "入门",
    source: "basketikun",
    inspiration: "电商素材流水线灵感",
    desc: "卖点提炼→主图→场景图→产品视频→详情文案，一套电商素材一次搭好。",
    scene: "电商主图、详情页、投流素材",
    nodes: [
      T("selling", 0, "1 · 产品与卖点", "产品：\n核心卖点（3个）：\n目标人群：\n禁用词/合规约束：不夸大功效、不出现竞品商标。"),
      I("heroImg", 1, "2 · 主图（待生成或上传）", "产品居中悬浮，干净渐变背景，戏剧性轮廓光，广告级质感，无文字。真实产品建议上传实拍图替换。", { ratio: "square" }),
      I("sceneImg", 2, "3 · 场景图（待生成）", "参考 @图片1 的同一产品：放入真实使用场景，自然光，生活气息，产品清晰可辨。"),
      V("adClip", 3, "4 · 产品视频 · 约 30 秒（待生成）", "参考 @图片1 的产品，一条约 30 秒：0–8 秒产品入画定格，8–20 秒镜头环绕产品一周、卖点部位特写，20–30 秒回到主图角度定格收尾，节奏明快，产品外观不变。", { camera: "环绕主体", refFirstKey: "heroImg" }),
      C("batch", 2, "5 · 批量主图变体", "基于上游卖点与主图，批量生成不同背景色/构图的主图候选。", { count: 4, ratio: "square" }),
      T("detail", 4, "6 · 详情文案", "标题：\n卖点短句×3：\n使用场景：\n售后/保障："),
    ],
    edges: [["selling", "heroImg"], ["heroImg", "sceneImg"], ["heroImg", "adClip"], ["selling", "batch"], ["heroImg", "batch"], ["adClip", "detail"]],
  },
  {
    id: "xiaohongshu",
    name: "小红书图文 + 短视频",
    category: "社媒",
    level: "入门",
    source: "basketikun",
    inspiration: "图文笔记流水线灵感",
    desc: "选题→封面→内页图组→配套短视频→标题正文，图文和视频一次备齐。",
    scene: "小红书笔记、种草图文、账号日更",
    nodes: [
      T("topic", 0, "1 · 选题与钩子", "选题：\n目标人群痛点：\n封面钩子句（大字）：\n内页结构：痛点→方法→效果→总结。"),
      I("cover", 1, "2 · 封面图（待生成）", "竖版 3:4 封面：主体突出、高对比、上方留大标题空白，真实感不要过度精修。", { ratio: "portrait" }),
      C("pages", 2, "3 · 内页图组批量", "基于封面风格批量生成内页图：步骤图/对比图/细节图，统一色调与构图。", { count: 4, ratio: "portrait" }),
      V("clip", 3, "4 · 配套短视频 · 约 30 秒（待生成）", "参考 @图片1 的封面画面，一条约 30 秒竖屏短视频：0–3 秒出钩子，3–22 秒主体动作演示核心方法，22–30 秒效果展示加引导收尾。", { ratio: "portrait", refFirstKey: "cover" }),
      T("copy", 4, "5 · 标题与正文", "标题（带数字/痛点）：\n正文（分段+emoji 适量）：\n话题标签："),
    ],
    edges: [["topic", "cover"], ["cover", "pages"], ["cover", "clip"], ["topic", "copy"]],
  },
  {
    id: "mv-dance",
    name: "MV / 舞蹈视频",
    category: "漫剧MV",
    level: "进阶",
    source: "basketikun",
    inspiration: "舞蹈 MV 工作流灵感",
    desc: "定妆→舞台图→舞蹈段落→副歌特写，配 BGM 说明；每段约 30 秒，两段可合成约 60 秒 MV。",
    scene: "舞蹈视频、MV 片段、舞台氛围片",
    nodes: [
      T("concept", 0, "1 · MV 概念", "曲风/情绪：\n服装与舞台：\n舞蹈动作关键词：转身、wave、定点 pose。\n卡点位置：副歌进入时切特写。"),
      I("look", 1, "2 · 造型定妆图（待生成）", "舞者全身定妆：服装、发型、妆容写死，纯色背景，后续段落引用保持一致。", { ratio: "portrait" }),
      I("stage", 2, "3 · 舞台画面（待生成）", "参考 @图片1 同一舞者：霓虹舞台，追光，烟雾，竖屏构图。", { ratio: "portrait" }),
      V("dance1", 3, "4 · 主歌舞蹈段 · 约 30 秒（待生成）", "参考 @图片1，一条约 30 秒：舞者完成一整组连贯舞蹈动作（起势→wave→转身→定点 pose），镜头固定全景，动作干净卡点，服装与脸保持一致。", { ratio: "portrait", refFirstKey: "stage" }),
      V("dance2", 3, "5 · 副歌特写段 · 约 30 秒（待生成）", "参考 @图片1，一条约 30 秒：副歌高潮，镜头推近上半身特写，表情与手势动作卡点，灯光随节拍变化，结尾定点 pose 停留。", { ratio: "portrait", camera: "缓慢推近", refFirstKey: "stage" }),
      A("bgm", 4, "6 · BGM 说明", "曲风：\nBPM 与卡点：\n版权提醒：发布时用平台曲库或已授权音乐。"),
    ],
    edges: [["concept", "look"], ["look", "stage"], ["stage", "dance1"], ["stage", "dance2"], ["concept", "bgm"]],
  },
  {
    id: "pet-drama",
    name: "宠物拟人短剧",
    category: "社媒",
    level: "入门",
    source: "basketikun",
    inspiration: "宠物拟人短剧灵感",
    desc: "宠物设定图锁毛色花纹，逐幕出图加对白，做拟人小剧场。",
    scene: "宠物号、拟人短剧、治愈日常",
    nodes: [
      T("pet", 0, "1 · 宠物设定", "物种/品种：\n毛色花纹（写具体位置）：\n性格与口头禅：\n标志性配饰：如红色小围巾，每幕都戴。"),
      I("sheet", 1, "2 · 宠物设定图（待生成）", "按左侧设定生成宠物三视图：头部大近景+正面/侧面/背面全身，毛色花纹完全一致，浅色纯背景。"),
      I("scene1", 2, "3 · 第 1 幕画面（待生成）", "参考 @图片1 同一宠物：拟人坐在小餐桌前，面前一碗面，表情期待，暖光。"),
      I("scene2", 2, "4 · 第 2 幕画面（待生成）", "参考 @图片1 同一宠物：发现碗里只有一根面条，震惊表情特写。"),
      T("lines", 3, "5 · 对白脚本", "第1幕对白：\n第2幕对白：\n字幕与音效："),
      V("clip", 3, "6 · 短剧视频 · 约 30 秒（待生成）", "参考 @图片1 的画面，一条约 30 秒：0–8 秒宠物期待地看着面碗，8–20 秒低头吃面，20–30 秒抬头震惊/满足表情特写收尾，镜头固定，治愈日常感，配饰每幕都在。", { refFirstKey: "scene1" }),
    ],
    edges: [["pet", "sheet"], ["sheet", "scene1"], ["sheet", "scene2"], ["scene1", "lines"], ["scene1", "clip"]],
  },
  {
    id: "campus-tour",
    name: "校园介绍视频",
    category: "长视频",
    level: "入门",
    source: "basketikun",
    inspiration: "校园宣传片灵感",
    desc: "林荫道→图书馆→湖边写进一条约 30 秒单段视频的时间轴，一段直出不拆段，人物一致；要更长再扩到 60 秒两段。",
    scene: "校园宣传、招生介绍、毕业纪念",
    nodes: [
      T("plan", 0, "1 · 路线与解说（30 秒单段）", "路线写进一条约 30 秒视频的时间轴：0–8 秒林荫道→8–18 秒图书馆→18–30 秒湖边收尾（可选校门替换湖边）。\n每处一句解说词：\n林荫道：\n图书馆：\n湖边："),
      I("hero", 1, "2 · 主角三视图（待生成）", "校园主角定妆三视图：服装发型写死（例：米白露肩毛衣+牛仔裤），视频提示词逐字复述锁定词。顺序：三视图→首帧图→单段视频。"),
      V("seg1", 2, "3 · 校园介绍 · 约 30 秒单段（待生成）", "参考 @图片1 同一主角（锁定词全文复述），一条约 30 秒竖屏一段直出：0–8 秒沿林荫道向镜头走来、阳光透过树叶、镜头后退跟拍；8–18 秒切到图书馆书架间取书翻看抬头微笑、暖光缓慢推近；18–30 秒切到湖边伸手接落叶、逆光浅笑定格收尾。每处一句解说，音乐全程连续，青春明亮。"),
      T("merge", 3, "4 · 配音与验收", "单段直出不用合成。验收：三处场景切换是否顺、脸与服装是否漂移、解说与画面是否对齐。解说词可在音频节点用第三方音频模型生成，或后期配音压低原音乐作底乐。要 60 秒版：再建第 2 段（校门+操场）与本段框选合成。"),
    ],
    edges: [["plan", "hero"], ["hero", "seg1"], ["seg1", "merge"]],
  },
  {
    id: "prompt-optimize-single",
    name: "提示词优化 · 单镜头",
    category: "入门",
    level: "入门",
    source: "basketikun",
    inspiration: "电影分镜级提示词灵感",
    desc: "一句想法先扩写成 8 维度电影级提示词（含 30 秒时间轴节拍），确认后再生成单段视频，不浪费生成次数。",
    scene: "高质量单镜、提示词打磨、生成前先确认",
    nodes: [
      T("idea", 0, "1 · 原始想法", "一句话写想法。例：女孩在天台看日落，风吹头发。"),
      T("optimized", 1, "2 · 优化后提示词（8 维度）", "点左侧文本的「AI 扩写」或让 Agent 按 8 维度扩写：主体细节/动作起止/场景/光线/镜头语言/氛围/节奏（按 0–6/6–15/15–24/24–30 秒起承转合时间轴）/硬性约束（无文字、无水印、脸不漂移）。扩写结果回填到这里，确认后再生成。"),
      I("still", 2, "3 · 首帧定格图（待生成）", "按优化提示词生成首帧定格图，先确认构图与人物，再动起来。"),
      V("clip", 3, "4 · 单段视频 · 约 30 秒（待生成）", "参考 @图片1，一条约 30 秒一镜到底：0–6 秒起始画面建立，6–15 秒主体运动推进，15–24 秒镜头运动转折，24–30 秒结束画面停留，不切镜。", { refFirstKey: "still" }),
      T("review", 4, "5 · 复盘", "记录：哪句提示词起作用、哪里漂移、下次改哪一维。"),
    ],
    edges: [["idea", "optimized"], ["optimized", "still"], ["still", "clip"], ["clip", "review"]],
  },
  {
    id: "multi-ref-fusion",
    name: "多图参考融合",
    category: "图片",
    level: "进阶",
    source: "comfyui",
    inspiration: "多参考图融合灵感",
    desc: "人物+场景+风格三张参考图融合生成新画面，再延展成视频。",
    scene: "换装换景、风格迁移、IP 联名画面",
    nodes: [
      I("person", 0, "1 · 人物参考（上传或生成）", "人物参考图：上传照片或生成。融合时负责脸与服装。", { ratio: "portrait" }),
      I("scene", 0, "2 · 场景参考（上传或生成）", "场景参考图：负责环境与光线。"),
      I("style", 0, "3 · 风格参考（上传或生成）", "风格参考图：负责色调与画风。", { ratio: "square" }),
      T("fusion", 1, "4 · 融合说明", "写清每张参考图负责什么、什么不能变：\n@图片1 人物：脸与服装不变\n@图片2 场景：环境与光线\n@图片3 风格：色调与笔触\n禁止：多出人物、文字、水印。"),
      I("merged", 2, "5 · 融合图（待生成）", "融合三张参考：@图片1 的人物站在 @图片2 的场景里，整体采用 @图片3 的色调与画风，人物脸与服装保持不变。生成前确认三张参考都已连线进来。"),
      V("clip", 3, "6 · 融合视频 · 约 30 秒（待生成）", "参考 @图片1 的融合画面，一条约 30 秒：0–10 秒人物静立场景光线流动，10–22 秒缓缓转身看向镜头，22–30 秒浅笑定格，风格保持一致。", { refFirstKey: "merged" }),
    ],
    edges: [["person", "fusion"], ["scene", "fusion"], ["style", "fusion"], ["fusion", "merged"], ["person", "merged"], ["scene", "merged"], ["style", "merged"], ["merged", "clip"]],
  },
  {
    id: "batch-image-select",
    name: "批量生图选图",
    category: "图片",
    level: "入门",
    source: "comfyui",
    inspiration: "批量队列 + 选图记录（云端实现）",
    desc: "一个配置节点一次出 4 张候选，按构图/一致性/细节三栏记录淘汰原因，入选图再延展成视频。借鉴批量组织，生成走 Muse 原生，不需要本地流水线。",
    scene: "海报/封面挑图、风格探索、一次多看几个方向",
    nodes: [
      T("brief", 0, "1 · 画面需求", "主体：\n场景与光线：\n风格：\n禁止：无文字、无水印、不要多余人物。"),
      C("batch", 1, "2 · 批量生图（4 张）", "基于上游需求生成 4 个不同构图的候选：远景/中景/特写/俯拍，主体与风格保持一致。", { count: 4, ratio: "square" }),
      T("pick", 2, "3 · 选图记录", "入选：\n淘汰原因（构图/一致性/细节/文字错误）：\n下一轮只改哪一维："),
      V("clip", 3, "4 · 入选图延展视频 · 约 30 秒（待生成）", "把入选图连线进来并在提示词里 @ 它，一条约 30 秒：0–10 秒画面建立，10–22 秒主体做一个完整小动作、镜头缓慢推近，22–30 秒收尾停留，风格与入选图一致。"),
    ],
    edges: [["brief", "batch"], ["batch", "pick"], ["pick", "clip"]],
  },
  {
    id: "img2video-compare",
    name: "图生视频多版本对比",
    category: "视频",
    level: "进阶",
    source: "basketikun",
    inspiration: "同一参考图多版本并排对比",
    desc: "同一张定格图生成稳妥版/动感版/氛围版三条视频，并排对比动作幅度与漂移，挑一条定稿。",
    scene: "拿不准动作幅度、给客户多版本、测试提示词强度",
    nodes: [
      I("still", 0, "1 · 定格图（待生成或上传）", "先生成或上传一张满意的定格图，三条视频都以它为参考，保证对比公平。"),
      V("safe", 1, "2 · 稳妥版（小动作）", "参考 @图片1：主体只做小幅度自然动作（眨眼、呼吸、发丝微动），镜头固定，画面与参考图几乎一致。", { camera: "固定机位", refFirstKey: "still" }),
      V("dynamic", 1, "3 · 动感版（大动作）", "参考 @图片1，一条约 30 秒：主体完成一整套连贯动作（转身→挥手→向前走→回头定格），镜头跟拍，节奏明快，脸与服装保持一致。", { camera: "跟拍主体", refFirstKey: "still" }),
      V("mood", 1, "4 · 氛围版（光影流动）", "参考 @图片1：主体基本不动，光线与环境流动（云影/水波/灯光变化），镜头缓慢环绕，氛围优先。", { camera: "环绕主体", refFirstKey: "still" }),
      T("pick", 2, "5 · 对比结论", "稳妥版：\n动感版：\n氛围版：\n定稿采用：\n漂移最严重的一条及原因："),
    ],
    edges: [["still", "safe"], ["still", "dynamic"], ["still", "mood"], ["safe", "pick"], ["dynamic", "pick"], ["mood", "pick"]],
  },
  {
    id: "product-retouch-chain",
    name: "产品图精修链",
    category: "电商广告",
    level: "进阶",
    source: "comfyui",
    inspiration: "图生图精修流水线（云端实现）",
    desc: "实拍原图→精修图→换背景批量→场景图→详情文案。真实产品外观以原图为准，精修只动光线与背景。",
    scene: "电商主图精修、换背景、白底图转场景图",
    nodes: [
      I("raw", 0, "1 · 产品原图（上传实拍）", "上传产品实拍图替换本节点。后续每一步都引用它，产品形状/颜色/Logo 不得改变。", { ratio: "square" }),
      I("retouch", 1, "2 · 精修图（待生成）", "参考 @图片1 的同一产品：只做精修——提亮、去杂乱背景、干净渐变底、轮廓光，产品本体与 Logo 完全不变，无文字。", { ratio: "square" }),
      C("backgrounds", 2, "3 · 换背景批量", "基于精修图批量生成不同背景版本：纯白/浅灰/品牌色/生活场景，产品位置与大小一致。", { count: 4, ratio: "square" }),
      I("scene", 2, "4 · 使用场景图（待生成）", "参考 @图片1 的同一产品：放入真实使用场景，自然光，产品清晰可辨、比例真实。"),
      T("copy", 3, "5 · 详情页文案", "主图标题：\n卖点短句×3：\n规格/材质：\n合规检查：不夸大功效、无竞品商标。"),
    ],
    edges: [["raw", "retouch"], ["retouch", "backgrounds"], ["retouch", "scene"], ["scene", "copy"]],
  },
  {
    id: "talking-head-storyboard",
    name: "口播数字人分镜",
    category: "社媒",
    level: "进阶",
    source: "basketikun",
    inspiration: "口播分镜流水线",
    desc: "口播稿按 30 秒写、人物定妆、一条竖屏视频一段直出、字幕文案与封面。注意：原生生成不保证逐字口型同步，重要口播建议真人出镜或后期配音对齐；超过 30 秒才拆段。",
    scene: "知识口播、带货讲解、课程切片",
    nodes: [
      T("script", 0, "1 · 口播稿（30 秒单段）", "总字数约 110–130 字，口语化短句：\n0–3 秒钩子：\n3–24 秒核心观点（只讲一个点）：\n24–30 秒总结+行动引导："),
      I("host", 1, "2 · 出镜人物定妆（待生成或上传）", "竖屏半身定妆：人物正对镜头，背景简洁，服装发型写死，视频引用保持一致。真人照片建议上传。", { ratio: "portrait" }),
      V("seg1", 2, "3 · 口播视频 · 约 30 秒单段（待生成）", "参考 @图片1 同一人物，一条约 30 秒竖屏一段直出：正对镜头自然说话，0–3 秒钩子句表情抓人，3–24 秒讲解核心观点、轻微点头与手势，24–30 秒总结微笑点头收尾停留一秒；固定机位，背景与服装全程不变。", { ratio: "portrait", camera: "固定机位", refFirstKey: "host" }),
      A("voice", 3, "4 · 配音/字幕文案", "字幕文本（与口播稿一致，按 0–3/3–24/24–30 秒分三行）：\n配置第三方音频模型时可在此生成配音，后期与画面对齐。"),
      I("cover", 3, "5 · 封面图（待生成）", "竖版封面：同一人物半身，上方留大标题空白，高对比。", { ratio: "portrait" }),
    ],
    edges: [["script", "host"], ["host", "seg1"], ["script", "voice"], ["host", "cover"]],
  },
  {
    id: "drama-short-full",
    name: "剧情短片全流程",
    category: "剧情短片",
    level: "进阶",
    source: "basketikun",
    inspiration: "剧本→设定→分镜→逐镜生成→合成",
    desc: "从一句话故事到成片的完整骨架：剧本、双角色设定、场景设定、分镜表、逐段首帧与视频（每段约 30 秒）、合成验收。30 秒版只留第 1 段一段直出。",
    scene: "30–60 秒剧情短片、双人对手戏、故事号",
    nodes: [
      T("story", 0, "1 · 故事与剧本", "一句话故事：\n钩子（前3秒）：\n冲突：\n反转/结尾：\n台词单句≤20字，标注每镜画面。"),
      I("heroA", 1, "2 · 主角 A 设定图（待生成）", "主角 A 三视图定妆：脸/发型/服装锁定词写死，后续每镜逐字复述。"),
      I("heroB", 1, "3 · 主角 B 设定图（待生成）", "主角 B 三视图定妆：与 A 明显区分（发型/服装颜色），锁定词写死。"),
      I("set", 1, "4 · 主场景设定图（待生成）", "主场景空镜：空间布局、光线方向、标志性道具写死，每镜背景以它为准。"),
      T("board", 2, "5 · 分镜表", "逐段写（每段约 30 秒，段内再分节拍）：段号/景别/动作/台词/机位/接点（续/切）。\n第1段（0–30秒，钩子+冲突）：\n第2段（30–60秒，反转+结尾；30 秒版删本段）："),
      V("shot1", 3, "6 · 第 1 段视频 · 约 30 秒（待生成）", "参考 @图片1 主角A 与场景，一条约 30 秒：0–6 秒开场钩子，6–18 秒冲突建立，18–30 秒冲突升级以悬念姿态收尾；动作明确，台词短句情绪到位。生成前把相关设定图连线进来并 @ 引用，锁定词逐字复述。"),
      V("shot2", 3, "7 · 第 2 段视频 · 约 30 秒（待生成）", "参考设定图，一条约 30 秒：0–12 秒承接冲突双人同框（左右站位与上一段一致），12–24 秒反转揭晓特写反应，24–30 秒结尾落点停留。30 秒版删本节点。"),
      T("merge", 4, "8 · 合成与验收", "60 秒版框选两段视频点「合成」，检查接缝站位/脸漂移/光线，问题段单独重生成；30 秒版单段直出不用合成，只验节拍与人物一致。"),
    ],
    edges: [["story", "heroA"], ["story", "heroB"], ["story", "set"], ["story", "board"], ["board", "shot1"], ["heroA", "shot1"], ["set", "shot1"], ["board", "shot2"], ["heroB", "shot2"], ["shot1", "merge"], ["shot2", "merge"]],
  },
  {
    id: "storyboard-grid-9",
    name: "九宫格分镜图",
    category: "长视频",
    level: "进阶",
    source: "comfyui",
    inspiration: "分镜表先行 + 宫格总览",
    desc: "先把故事拆成 9 格分镜说明，生成一张九宫格总览图核对叙事，再按每 3 格一段延展成约 30 秒视频段（共约 90 秒）。宫格图只作总览核对，逐段生成仍用单格首帧更稳。",
    scene: "长叙事预演、分镜评审、90 秒故事规划（30 秒只取格1–格3一段直出）",
    nodes: [
      T("beats", 0, "1 · 九格节拍表", "逐格写一句话画面+动作：\n格1 开场：\n格2：\n格3：\n格4 推进：\n格5：\n格6：\n格7 高潮：\n格8：\n格9 收尾："),
      I("grid", 1, "2 · 九宫格总览图（待生成）", "按左侧节拍表生成 3×3 九宫格分镜总览图：同一主角、同一画风，每格一个节拍，格间有细分隔线，无文字。先核对叙事顺序与人物一致性。", { ratio: "square" }),
      I("frame1", 2, "3 · 第 1 段首帧（待生成）", "按格1画面单独生成首帧图（不要直接裁宫格图，清晰度不够）：主角锁定词全文复述。"),
      V("seg1", 3, "4 · 第 1 段视频 · 约 30 秒（待生成）", "参考 @图片1 首帧，一条约 30 秒完成格1–格3：0–10 秒格1开场，10–20 秒格2推进，20–30 秒格3落点，结尾画面与格3一致；一镜或切镜写明。", { refFirstKey: "frame1" }),
      T("plan", 3, "5 · 后续段落计划", "第2段覆盖格4–格6、第3段覆盖格7–格9，每段约 30 秒（共约 90 秒）；每段先出首帧图再生成视频，段间接点判定（续/切）写在这里。只要 30 秒就只做第 1 段。"),
    ],
    edges: [["beats", "grid"], ["beats", "frame1"], ["frame1", "seg1"], ["grid", "plan"]],
  },
  {
    id: "pose-composition-reference",
    name: "姿态 / 构图参考生图",
    category: "图片",
    level: "进阶",
    source: "comfyui",
    inspiration: "构图控制工作流（云端语义参考实现）",
    desc: "姿态参考图定构图、人物参考图定长相服装、文字定场景，三路参考融合。说明：本画布是语义参考传入，不是本地 ControlNet 像素级控制，姿态还原是近似的。",
    scene: "指定姿态出图、构图复刻、舞蹈/动作定格",
    nodes: [
      I("pose", 0, "1 · 姿态/构图参考（上传）", "上传姿态或构图参考图替换本节点：它只负责姿势与构图，不负责长相。", { ratio: "portrait" }),
      I("person", 0, "2 · 人物参考（上传或生成）", "人物参考图：负责脸、发型与服装。", { ratio: "portrait" }),
      T("rule", 1, "3 · 分工说明", "@图片1 姿态参考：只取姿势/构图/机位\n@图片2 人物参考：脸与服装不变\n场景与光线：\n禁止：多出人物、文字、水印、肢体畸形。"),
      I("result", 2, "4 · 融合生图（待生成）", "融合两张参考：@图片2 的人物摆出 @图片1 的姿势与构图，场景与光线按左侧说明，脸与服装保持不变。生成前确认两张参考都已连线。", { ratio: "portrait" }),
      V("clip", 3, "5 · 延展视频 · 约 30 秒（待生成）", "参考 @图片1 的画面，一条约 30 秒：从该姿态开始完成一整套连贯动作再回到定格，镜头固定，人物一致。", { ratio: "portrait", refFirstKey: "result" }),
    ],
    edges: [["pose", "rule"], ["person", "rule"], ["rule", "result"], ["pose", "result"], ["person", "result"], ["result", "clip"]],
  },
  {
    id: "seamless-loop-video",
    name: "无缝循环短视频",
    category: "视频",
    level: "入门",
    source: "comfyui",
    inspiration: "首尾同帧循环动画",
    desc: "首帧与尾帧用同一张图，中间做一个可回到起点的周期动作，播起来无缝循环，适合动态壁纸与氛围背景。",
    scene: "动态壁纸、直播背景、氛围循环、产品旋转展示",
    nodes: [
      I("frame", 0, "1 · 循环帧图（待生成）", "一张适合循环的画面：主体居中、动作可周期往返（呼吸/水波/灯光/旋转）。例：窗边猫咪打盹，暖光。"),
      V("loop", 1, "2 · 循环视频 · 约 15 秒（待生成）", "首帧与尾帧都选节点 1（下方下拉分别选同一张图）：画面做一个完整周期后回到起始状态，动作匀速、无突然变化，镜头固定。循环片 15 秒足够，想更长在节点上改时长（最长 30 秒）。", { camera: "固定机位", duration: 15, refFirstKey: "frame", refLastKey: "frame" }),
      T("check", 2, "3 · 循环验收", "检查：结尾与开头是否同一画面、动作速度是否均匀、有没有跳帧感。不合格就减小动作幅度重生成。"),
    ],
    edges: [["frame", "loop"], ["loop", "check"]],
  },
  {
    id: "prompt-queue-variants",
    name: "提示词队列批量变体",
    category: "图片",
    level: "进阶",
    source: "comfyui",
    inspiration: "提示词队列 + 批量变体（云端实现）",
    desc: "把多条提示词排成队列，一次批量出图再逐条对号选图。借鉴队列组织，执行走云端批量生成，不需要本地服务。",
    scene: "系列海报、同一 IP 多场景、选题池批量验证",
    nodes: [
      T("queue", 0, "1 · 提示词队列", "每行一条，主体与风格保持一致，只变场景/动作：\n1. \n2. \n3. \n4. \n统一约束：无文字、无水印。"),
      C("batch", 1, "2 · 批量生图（按队列）", "按上游队列逐条生成：每条提示词一张图，主体与风格一致，场景按队列变化。", { count: 4, ratio: "landscape" }),
      C("captions", 1, "3 · 批量配文", "为队列里每条画面写一句配文，风格统一，每句 20 字内。", { genMode: "text", count: 4 }),
      T("pick", 2, "4 · 对号选图记录", "队列1→图：\n队列2→图：\n队列3→图：\n队列4→图：\n入选与淘汰原因："),
    ],
    edges: [["queue", "batch"], ["queue", "captions"], ["batch", "pick"], ["captions", "pick"]],
  },
  {
    id: "cover-ab-test",
    name: "封面 A/B 测试",
    category: "社媒",
    level: "入门",
    source: "basketikun",
    inspiration: "封面多版本对比",
    desc: "同一选题出两版封面（大字钩子版 vs 画面冲击版）加配套标题，发布后记录数据，下次照赢家做。",
    scene: "小红书/抖音封面、标题党验证、账号复盘",
    nodes: [
      T("topic", 0, "1 · 选题与钩子", "选题：\n目标人群：\n钩子句 A（数字/痛点）：\n钩子句 B（悬念/反差）："),
      I("coverA", 1, "2 · 封面 A · 大字钩子版（待生成）", "竖版封面：主体偏下、上方大面积留白放标题，高对比，真实感。", { ratio: "portrait" }),
      I("coverB", 1, "3 · 封面 B · 画面冲击版（待生成）", "竖版封面：主体特写占满画面，表情/动作有冲击力，只留底部小标题区。", { ratio: "portrait" }),
      T("titles", 2, "4 · 配套标题", "标题 A（配封面A）：\n标题 B（配封面B）：\n话题标签："),
      T("result", 3, "5 · 数据复盘", "发布后记录：曝光/点击/完播。\n赢家：\n下次沿用什么："),
    ],
    edges: [["topic", "coverA"], ["topic", "coverB"], ["topic", "titles"], ["coverA", "result"], ["coverB", "result"]],
  },
];

const NODE_W: Record<string, number> = { text: 340, image: 320, video: 340, audio: 300, config: 340 };
function specHeight(s: NodeSpec): number {
  if (s.type === "image" || s.type === "video") {
    return s.ratio === "portrait" ? 620 : s.ratio === "square" ? 380 : 250;
  }
  if (s.type === "text") return 230;
  if (s.type === "config") return 170;
  return 170;
}

/** 把预设展开成相对坐标的节点+连线（左到右分层），id 由调用方生成器提供。 */
export function buildPresetGraph(
  preset: BuiltinPreset,
  idGen: (prefix: string) => string,
): { nodes: CanvasNode[]; edges: CanvasEdge[] } {
  const idByKey = new Map<string, string>();
  const colY = new Map<number, number>();
  const nodes: CanvasNode[] = preset.nodes.map((s) => {
    const id = idGen("n");
    idByKey.set(s.key, id);
    const y = colY.get(s.col) ?? 60;
    colY.set(s.col, y + specHeight(s) + 56);
    const node: CanvasNode = {
      id,
      type: s.type,
      x: 60 + s.col * 480,
      y,
      w: NODE_W[s.type] ?? 320,
      title: s.title,
      text: s.type === "text" || s.type === "audio" ? (s.content ?? "") : "",
      prompt: s.type === "image" || s.type === "video" || s.type === "config" ? (s.content ?? "") : "",
      status: "idle",
      ratio: s.ratio ?? "landscape",
      camera: s.camera ?? "无",
      duration: s.duration ?? 30,
      color: "#facc15",
      clips: [],
      genMode: s.genMode,
      count: s.count,
    };
    return node;
  });
  // 首/尾帧引用在 id 全部生成后回填
  preset.nodes.forEach((s, i) => {
    const node = nodes[i];
    if (!node) return;
    if (s.refFirstKey) node.refFirst = idByKey.get(s.refFirstKey);
    if (s.refLastKey) node.refLast = idByKey.get(s.refLastKey);
  });
  const edges: CanvasEdge[] = preset.edges
    .map(([from, to]) => ({ id: idGen("e"), from: idByKey.get(from) ?? "", to: idByKey.get(to) ?? "" }))
    .filter((e) => e.from && e.to);
  return { nodes, edges };
}

export function presetCanvasData(preset: BuiltinPreset, idGen: (prefix: string) => string): CanvasData {
  const { nodes, edges } = buildPresetGraph(preset, idGen);
  return {
    nodes, edges, presets: [], skills: [], background: "dots",
    materialCandidates: [], materialQuery: "", sessionStates: [], promptFavorites: [], quotaGuard: { autoResumeEnabled: true, autoResumeExplicit: false, autoResumeUpdatedAt: 0, frozen: false },
  };
}

/** 预计用量估算：全部媒体节点都生成一次时（生图 ✦10 / 生视频 ✦60 / 批量按数量）。
    文本扩写（✦2/次）与第三方 API 不计入，界面明示为估算。 */
export function presetCostEstimate(preset: BuiltinPreset): number {
  return preset.nodes.reduce((sum, n) => {
    if (n.type === "image") return sum + 10;
    if (n.type === "video") return sum + 60;
    if (n.type === "config") return sum + (n.count ?? 2) * (n.genMode === "text" ? 2 : 10);
    return sum;
  }, 0);
}

const CATEGORY_ORDER = ["全部", "入门", "图片", "视频", "长视频", "角色一致性", "剧情短片", "电商广告", "社媒", "漫剧MV"];

/* ================= 预设画廊面板 ================= */

export function PresetGallery(props: {
  onAddToCurrent: (preset: BuiltinPreset) => void;
  onNewProject: (preset: BuiltinPreset) => void;
  busyId?: string | null;
}) {
  const [query, setQuery] = useState("");
  const [category, setCategory] = useState("全部");
  const categories = useMemo(
    () => CATEGORY_ORDER.filter((c) => c === "全部" || BUILTIN_PRESETS.some((p) => p.category === c)),
    [],
  );
  const countOf = (c: string) => (c === "全部" ? BUILTIN_PRESETS.length : BUILTIN_PRESETS.filter((p) => p.category === c).length);
  const list = BUILTIN_PRESETS.filter((p) =>
    (category === "全部" || p.category === category)
    && (!query || `${p.name}${p.category}${p.level}${p.desc}${p.scene}${p.inspiration}${PRESET_SOURCES[p.source].label}`.toLowerCase().includes(query.toLowerCase())));
  return (
    <div>
      <p className="mb-3 text-sm leading-relaxed text-zinc-400">
        {BUILTIN_PRESETS.length} 个开箱即用的工作流画布，借鉴 GitHub 成熟方案的工作流组织（非官方模板，来源与许可证标在每张卡上）。
        每个预设都是真实节点+连线，提示词预填可编辑，媒体节点为空待生成；生成走 Muse 原生（零配置）或可选第三方云端 API，不依赖本地 GPU/本地模型/本地服务。
      </p>
      <div className="relative mb-2.5">
        <Search size={14} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-zinc-500" />
        <input
          aria-label="搜索预设画布"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索预设：如 首尾帧、漫剧、电商…"
          className="w-full rounded-lg bg-[#141415] py-2 pl-8 pr-3 text-sm outline-none placeholder:text-zinc-600"
        />
      </div>
      <div className="mb-3 flex flex-wrap gap-1.5" role="group" aria-label="按类型筛选预设">
        {categories.map((c) => (
          <button
            key={c}
            type="button"
            aria-pressed={category === c}
            onClick={() => setCategory(c)}
            className={`rounded-full px-3 py-1 text-xs ${category === c ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
          >
            {c} · {countOf(c)}
          </button>
        ))}
      </div>
      {list.length === 0 && <p className="text-sm text-zinc-500">没有匹配的预设，换个关键词或类型试试。</p>}
      <ul className="space-y-2.5">
        {list.map((preset) => (
          <li key={preset.id} className="rounded-2xl bg-[#141415] px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <LayoutTemplate size={15} className="shrink-0 text-[#f5c518]" />
              <p className="min-w-0 flex-1 truncate text-sm font-semibold text-zinc-100">{preset.name}</p>
              <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">{preset.category}</span>
              <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-400">{preset.level}</span>
            </div>
            <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
              工作流灵感 · {preset.inspiration} · 借鉴来源：
              <a href={PRESET_SOURCES[preset.source].url} target="_blank" rel="noreferrer" className="text-zinc-400 underline decoration-zinc-700 underline-offset-2 hover:text-zinc-200">
                {PRESET_SOURCES[preset.source].label}
              </a>
            </p>
            <p className="mt-1.5 text-xs leading-relaxed text-zinc-400">{preset.desc}</p>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500">适合：{preset.scene}</p>
            <p className="mt-2 flex flex-wrap items-center gap-1 text-[11px] text-zinc-500">
              <span className="rounded bg-zinc-800 px-1.5 py-0.5">{preset.nodes.length} 个节点 · {preset.edges.length} 条连线</span>
              <span className="rounded bg-zinc-800 px-1.5 py-0.5" title="全部媒体节点都生成一次的估算；文本扩写与第三方 API 另计">预计用量约 ✦{presetCostEstimate(preset)}</span>
              {preset.nodes.slice(0, 5).map((n) => (
                <span key={n.key} className="max-w-[130px] truncate rounded bg-zinc-800/70 px-1.5 py-0.5">{n.title.replace(/^\d+ · /, "")}</span>
              ))}
              {preset.nodes.length > 5 && <span>…</span>}
            </p>
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={props.busyId === preset.id}
                onClick={() => props.onNewProject(preset)}
                aria-label={`新建项目使用预设 ${preset.name}`}
                className="flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
              >
                <FolderPlus size={13} /> 新建项目使用
              </button>
              <button
                type="button"
                disabled={props.busyId === preset.id}
                onClick={() => props.onAddToCurrent(preset)}
                aria-label={`把预设 ${preset.name} 加入当前画布`}
                className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
              >
                <Plus size={13} /> 加入当前画布
              </button>
            </div>
          </li>
        ))}
      </ul>
    </div>
  );
}
