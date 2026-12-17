import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
AlignCenterHorizontal, AlignCenterVertical, AlignEndHorizontal, AlignEndVertical,
AlignHorizontalSpaceBetween, AlignStartHorizontal, AlignStartVertical, AlignVerticalSpaceBetween,
ArrowDown, ArrowUp, AudioLines, Box, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Clapperboard, Copy, Download, Eye, EyeOff, GripVertical,
FolderOpen, Globe, Hand, History, Image as ImageIcon, Keyboard, Layers, LayoutGrid, LayoutTemplate, Loader2, LocateFixed,
Map as MapIcon, Maximize2, MessageSquarePlus, Minimize2, MoreHorizontal, MousePointer2, Music, PanelBottom, PanelRight, PanelTop, Plug,
Pause, Play, Plus, Redo2, RotateCcw, Search, Send, SlidersHorizontal, Sparkles,
Settings2, Star, StickyNote, Trash2, Type, Undo2, Upload, UserRound, Video, Wand2, X
} from "lucide-react";
import { api } from "./api";
import type { Actions, CanvasData, CanvasEdge, CanvasNode, CanvasNodeVersion, MaterialCandidate, ModelRoutePublic, PromptFavorite, PublicProvider } from "../../server/src/actions";
import { PresetGallery, buildPresetGraph, presetCanvasData, type BuiltinPreset } from "./presets";
import { ProviderSelect, ProvidersPanel, effectiveRoute, type Modality } from "./provider-ui";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };

const FIELDS = actionFields<typeof Actions>();

// 与服务端 BUILD_STAMP（server/src/actions.ts）保持一致的构建标识：
// getState 返回的 buildStamp 与此不一致，说明当前页面是缓存的旧版 bundle，
// 顶栏会明确提示关闭重开——避免用户拿旧页面重试、再对着旧错误猜原因。
const CLIENT_BUILD_STAMP = "2026-12-17.5";

/* ================= 媒体通道（直连默认 + action 分块兜底） =================
   新旧对比定性（2026-12-10.1，逐项实测，区分已证实与推断）：
   【已证实·媒体/地址/生成路径都没变】生产资产逐个 ffprobe+原子
   扫描：早期能直连播的（12-06 异兽、12-09 上午奥特曼/外星人）与
   近期被报不能播的宠物 6 段全部同为 H.264 High yuv420p 1280×720
   + AAC-LC、10.0 秒、moov 在 mdat 前（faststart）、原子结构同构；
   blobKey（videos/v_*.mp4）、直连地址（./blobs/<base64(存储键)>，
   无签名无过期、与图片/海报同一路由）、contentType、落库路径
   （completeVideoNode 统一回写）、poster 字段新旧一致。
   【已证实·变的是播放判定代码】.13 前原生直连实播正常；.13 引入
   「waiting 后 6 秒 readyState<3 即判直连失败」把加载慢误判成
   直连失败（截图「直接播放失败，正在换用兼容模式」即此误判）；
   .14 的 fetch 兜底无超时卡死；.15 删掉直连只剩分块通道——
   「不能直连」是播放器自己不再尝试直连，不是环境单方面变坏。
   【2026-12-16.3 修正·分块通道优先】直连优先上线后用户再次实报
   「生成完去查看加载不成功」：生产 WebView 里直连本就不可靠
   （privileged readBlobChunk 注释记有两轮实报），直连优先等于
   每次查看先在坏通道上等 30–60 秒看门狗，再切分块、还套
   120 秒总上限，14.5MB 合成片极易被判加载失败。沙箱里直连
   能播不代表生产能播，不再拿沙箱结论压生产实报。现改为：
   点开（选中展开）视频节点即经 action 分块通道预加载并显示
   MB 进度，点播放只等剩余分块；分块 1MB/块（base64 约
   1.33MB，避免大响应被网关截断）、单块失败自动重试 2 次、
   块内 2 路并发、无总时长上限（只认单块 60 秒超时）；分块
   通道整体失败才退直连一次，直连再无数据才落本节点失败面板
   （重新加载/下载）。资源纪律：不同视频的分块搬运全画布串行
   排队、object URL 缓存最多 3 个（LRU 淘汰 revoke），不挤占
   getState 同步通道；播放失败只落本节点。 */
const MEDIA_CHUNK_BYTES = 1_000_000;
const MEDIA_CHUNK_CONCURRENCY = 2;
const MEDIA_CACHE_MAX = 3;
const mediaObjectUrlCache = new Map<string, Promise<string>>();
// 图片/海报单独缓存：画布常同时显示多张图，不能被视频的 3 个 LRU 挤掉。
const imageObjectUrlCache = new Map<string, Promise<string>>();
const IMAGE_CACHE_MAX = 24;
// 全局串行闸：同一时刻只允许一个视频在分块搬运，后来的排队等待。
// 分块请求和画布状态同步（getState）走同一条 action 通道，多路并发
// 曾把通道挤到 getState 失败、整页被失败态接管；串行后通道压力
// 恒定为一路，播放失败也只影响发起播放的那个节点。
let mediaLoadGate: Promise<void> = Promise.resolve();

function base64ToUint8(b64: string): Uint8Array {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const t = window.setTimeout(() => reject(new Error(`${label}超时（${Math.round(ms / 1000)} 秒）`)), ms);
    p.then(
      (v) => { window.clearTimeout(t); resolve(v); },
      (e) => { window.clearTimeout(t); reject(e instanceof Error ? e : new Error(String(e))); },
    );
  });
}

// 经 action 通道逐块取回媒体字节并拼成本地 object URL（按 blobKey 缓存，
// 同一视频多处渲染/重复点播只搬一次；缓存最多留 MEDIA_CACHE_MAX 个，
// 淘汰最久未用的并 revoke 其 object URL，避免整页生命周期里攒下多个
// 完整视频的内存副本）。不同视频的搬运经全局串行闸排队，同一视频内
// 2 路并发取块；每块 60 秒超时、失败自动重试 2 次，不设总时长上限
// （大文件慢网下进度在涨就不判死）；每块字节数与服务端声明逐块核对，
// 对不上直接判失败，不拼残缺文件。拼完即释放分块数组引用，字节只
// 留在 Blob 里一份。
async function loadMediaObjectUrl(
  blobKey: string,
  fallbackContentType: string,
  onProgress?: (loaded: number, total: number) => void,
  cacheKind: "video" | "image" = "video",
): Promise<string> {
  const cache = cacheKind === "image" ? imageObjectUrlCache : mediaObjectUrlCache;
  const cacheMax = cacheKind === "image" ? IMAGE_CACHE_MAX : MEDIA_CACHE_MAX;
  const cached = cache.get(blobKey);
  if (cached) {
    // LRU 触碰：移到队尾，成为最近使用
    cache.delete(blobKey);
    cache.set(blobKey, cached);
    return cached;
  }
  const task = (async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const prev = mediaLoadGate;
    mediaLoadGate = prev.then(() => gate);
    await prev;
    try {
      const fetchChunk = async (offset: number) => {
        let lastError: unknown = null;
        for (let attempt = 0; attempt < 3; attempt++) {
          try {
            return await withTimeout(
              api.getMediaChunk({ blobKey, offset, length: MEDIA_CHUNK_BYTES }),
              60_000,
              "读取视频数据",
            );
          } catch (e) {
            lastError = e;
            if (attempt < 2) await new Promise((r) => window.setTimeout(r, 800 * (attempt + 1)));
          }
        }
        throw lastError instanceof Error ? lastError : new Error("读取视频数据失败");
      };
      const first = await fetchChunk(0);
      const total = first.totalBytes;
      if (total <= 0) throw new Error("视频文件为空（服务端声明 0 字节）");
      const count = Math.ceil(total / MEDIA_CHUNK_BYTES);
      const chunks: (Uint8Array | undefined)[] = new Array<Uint8Array | undefined>(count);
      let loaded = 0;
      const place = (index: number, dataBase64: string) => {
        const bytes = base64ToUint8(dataBase64);
        const expected = Math.min(MEDIA_CHUNK_BYTES, total - index * MEDIA_CHUNK_BYTES);
        if (bytes.length !== expected) {
          throw new Error(`视频数据分块不完整（第 ${index + 1}/${count} 块收到 ${bytes.length} / ${expected} 字节）`);
        }
        chunks[index] = bytes;
        loaded += bytes.length;
        onProgress?.(loaded, total);
      };
      place(0, first.dataBase64);
      let next = 1;
      const workers = Array.from(
        { length: Math.min(MEDIA_CHUNK_CONCURRENCY, Math.max(0, count - 1)) },
        async () => {
          while (next < count) {
            const index = next;
            next += 1;
            const part = await fetchChunk(index * MEDIA_CHUNK_BYTES);
            place(index, part.dataBase64);
          }
        },
      );
      await Promise.all(workers);
      if (loaded !== total || chunks.some((c) => c === undefined)) {
        throw new Error(`视频数据不完整（收到 ${loaded} / ${total} 字节）`);
      }
      const blob = new Blob(chunks as BlobPart[], { type: fallbackContentType || "video/mp4" });
      chunks.length = 0;
      return URL.createObjectURL(blob);
    } finally {
      release();
    }
  })();
  cache.set(blobKey, task);
  while (cache.size > cacheMax) {
    const oldest = cache.keys().next().value as string | undefined;
    if (oldest === undefined || oldest === blobKey) break;
    const evicted = cache.get(oldest);
    cache.delete(oldest);
    if (evicted) void evicted.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
  task.catch(() => { if (cache.get(blobKey) === task) cache.delete(blobKey); });
  return task;
}

function invalidateMediaObjectUrl(blobKey: string) {
  for (const cache of [mediaObjectUrlCache, imageObjectUrlCache]) {
    const cached = cache.get(blobKey);
    cache.delete(blobKey);
    if (cached) void cached.then((u) => URL.revokeObjectURL(u)).catch(() => undefined);
  }
}

// 下载走同一条分块通道：先取本地 object URL 再触发下载；通道失败时退回
// 直连地址（浏览器原生下载对 Range 的要求比在线播放低，是最后兜底）。
async function downloadMediaFile(node: { blobKey?: string; url?: string; contentType?: string; title: string }) {
  const ext = node.contentType?.includes("mp4") ? "mp4"
    : node.contentType?.includes("jpeg") || node.contentType?.includes("jpg") ? "jpg"
      : node.contentType?.includes("png") ? "png"
        : node.contentType?.includes("webp") ? "webp"
          : node.contentType?.startsWith("audio/") ? "mp3"
            : (node.blobKey?.split(".").pop() ?? "bin");
  const filename = `${node.title.replace(/[\\/:*?"<>|]/g, "_")}.${ext}`;
  const trigger = (href: string) => {
    const a = document.createElement("a");
    a.href = href;
    a.download = filename;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };
  if (node.blobKey) {
    try {
      trigger(await loadMediaObjectUrl(node.blobKey, node.contentType ?? "video/mp4"));
      return;
    } catch { /* 通道失败 → 直连兜底 */ }
  }
  if (node.url) trigger(node.url);
}

/* 图片/视频海报双通道显示：直连地址先试，报错或 6 秒仍无画面时自动改走
   action 分块通道取回字节。生产 WebView/Windows 端直连媒体不可靠时，
   旧版只剩黑框且无任何提示，用户会误以为图片丢了或网络不好；现在加载、
   换通道、失败重试都明示在本节点内。 */
function RobustMediaImage(props: {
  src?: string;
  blobKey?: string;
  contentType?: string;
  alt: string;
  className?: string;
  onAspect?: (aspect: number) => void;
}) {
  const [mode, setMode] = useState<"direct" | "chunk" | "failed">("direct");
  const [objectSrc, setObjectSrc] = useState<string | null>(null);
  const [loaded, setLoaded] = useState(false);
  const [note, setNote] = useState("图片加载中…");
  const loadedRef = useRef(false);
  const attemptRef = useRef(0);

  const startChunk = useCallback(() => {
    if (!props.blobKey) { setMode("failed"); setNote("图片文件引用缺失，无法加载"); return; }
    const attempt = ++attemptRef.current;
    setMode("chunk");
    setLoaded(false);
    loadedRef.current = false;
    setNote("直连无画面，正在换用兼容通道加载图片…");
    void loadMediaObjectUrl(props.blobKey, props.contentType ?? "image/png", undefined, "image")
      .then((url) => {
        if (attemptRef.current !== attempt) return;
        setObjectSrc(url);
      })
      .catch((e: unknown) => {
        if (attemptRef.current !== attempt) return;
        setMode("failed");
        setNote(`图片加载失败：${e instanceof Error ? e.message : "未知错误"}`);
      });
  }, [props.blobKey, props.contentType]);

  useEffect(() => {
    attemptRef.current += 1;
    loadedRef.current = false;
    setLoaded(false);
    setObjectSrc(null);
    setMode(props.src ? "direct" : "chunk");
    setNote("图片加载中…");
    if (!props.src && props.blobKey) {
      const t = window.setTimeout(() => startChunk(), 0);
      return () => window.clearTimeout(t);
    }
    if (props.src && props.blobKey) {
      const t = window.setTimeout(() => {
        if (!loadedRef.current) startChunk();
      }, 6000);
      return () => window.clearTimeout(t);
    }
    return undefined;
    // startChunk 随 blobKey/contentType 变化；src/blobKey 是本图身份。
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [props.src, props.blobKey]);

  const activeSrc = mode === "chunk" ? objectSrc : mode === "direct" ? props.src : null;
  return (
    <>
      {activeSrc && (
        <img
          src={activeSrc}
          alt={props.alt}
          draggable={false}
          className={props.className ?? "h-full w-full object-cover"}
          onLoad={(e) => {
            loadedRef.current = true;
            setLoaded(true);
            const img = e.currentTarget;
            if (img.naturalWidth && img.naturalHeight) props.onAspect?.(img.naturalWidth / img.naturalHeight);
          }}
          onError={() => {
            if (mode === "direct" && props.blobKey) startChunk();
            else {
              if (props.blobKey) invalidateMediaObjectUrl(props.blobKey);
              setMode("failed");
              setNote("图片加载失败，文件可能仍在服务端，可重试");
            }
          }}
        />
      )}
      {!loaded && mode !== "failed" && (
        <span className="pointer-events-none absolute inset-0 flex items-center justify-center bg-[#141415]/55 px-3 text-center">
          <span className="flex items-center gap-1.5 rounded bg-black/70 px-2 py-1 text-[11px] text-zinc-200">
            <Loader2 size={11} className="animate-spin" /> {note}
          </span>
        </span>
      )}
      {mode === "failed" && (
        <span className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-[#141415]/92 px-3 text-center">
          <span className="text-[11px] leading-relaxed text-zinc-400">{note}</span>
          {props.blobKey && (
            <button
              type="button"
              aria-label={`重新加载图片《${props.alt}》`}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => {
                e.stopPropagation();
                invalidateMediaObjectUrl(props.blobKey as string);
                startChunk();
              }}
              className="rounded-full bg-zinc-100 px-3 py-1 text-[11px] font-medium text-zinc-900"
            >
              重新加载图片
            </button>
          )}
        </span>
      )}
    </>
  );
}

type NodeType = CanvasNode["type"];
type Panel = "assets" | "layers" | "toolbox" | "search" | "history" | "usage" | "prompts" | "shortcuts" | "projects" | "presets" | "providers" | null;

const PANEL_TITLES: Record<Exclude<Panel, null>, string> = {
  assets: "资产库", layers: "图层编辑", toolbox: "工具箱", search: "搜索节点",
  history: "生成历史", usage: "账号额度与用量", prompts: "提示词库",
  shortcuts: "快捷键", projects: "项目管理", presets: "预设画布", providers: "模型分类 / API",
};

// 全界面统一的收起/展开小按钮样式：手机默认收起、桌面默认展开，
// 收起后只留这颗小药丸，不遮画布；展开面板内用同款「收起」按钮。
const COLLAPSE_PILL_CLASS =
  "flex items-center gap-1.5 rounded-full border border-zinc-700/80 bg-[#1e1e20]/95 px-3 py-2 text-xs font-medium text-zinc-100 shadow-2xl backdrop-blur hover:bg-zinc-800";
const COLLAPSE_BTN_CLASS =
  "flex shrink-0 items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1.5 text-[11px] font-medium text-zinc-200 hover:bg-zinc-700";

const CAMERAS = ["无", "固定机位", "缓慢推近", "缓慢拉远", "左右摇移", "环绕主体", "跟拍主体", "升降镜头", "手持跟随"];
const SKILLS: { name: string; template: string }[] = [
  { name: "/找素材", template: "/找素材 " },
  { name: "/视频反解", template: "帮我反解一条参考视频的创作方法：拆出它的钩子、镜头语言、节奏和可复用的提示词结构，整理成文本节点放到画布上。" },
  { name: "/创作分镜", template: "根据我的想法创作分镜：先写分镜脚本文本节点，再为每个镜头生成分镜图节点并连线。我的想法是：" },
  { name: "/剧本开发", template: "帮我开发一个短视频剧本：包含开场钩子、冲突推进、结尾反转或引导，写成文本节点放到画布上。题材是：" },
  { name: "/剧情短片", template: "帮我做一条剧情短片的完整方案：剧本、角色参考图、分镜图和视频节点依次建好并连线。故事想法是：" },
];
const NODE_META: Record<NodeType, { label: string; icon: typeof Type; w: number }> = {
  text: { label: "文本", icon: Type, w: 340 },
  image: { label: "图片", icon: ImageIcon, w: 320 },
  video: { label: "视频", icon: Video, w: 340 },
  audio: { label: "音频", icon: AudioLines, w: 300 },
  subject: { label: "图片", icon: UserRound, w: 300 },
  note: { label: "文本", icon: StickyNote, w: 220 },
  timeline: { label: "文本", icon: Clapperboard, w: 380 },
  config: { label: "生成配置", icon: Settings2, w: 340 },
  panorama: { label: "图片", icon: Globe, w: 360 },
  director: { label: "文本", icon: Box, w: 340 },
  group: { label: "分组", icon: Layers, w: 520 },
};

// 浮动菜单定位：优先放在点击点右下方；下方/右方放不下时翻转到点击点上方/收进视口，始终留 8px 边距不被裁切
function clampMenuPos(sx: number, sy: number, w: number, h: number) {
  const vw = typeof window !== "undefined" ? window.innerWidth : 1200;
  const vh = typeof window !== "undefined" ? window.innerHeight : 800;
  let top = sy;
  if (top + h > vh - 8) top = sy - h;
  if (top + h > vh - 8) top = vh - h - 8;
  return {
    left: Math.max(8, Math.min(sx, vw - w - 8)),
    top: Math.max(8, top),
  };
}

// ---- 整理画布：按连线关系从左到右分层布局（与服务端 actions.ts 的同名实现保持一致） ----
// 规则：无上游的源节点在最左列，下游按最长路径深度逐列向右；互不相连的工作流
// （连通分量）上下分块、块间留大间隔；列内按邻居重心（barycenter）多轮排序减少
// 连线交叉，并向邻居重心对齐 y；无连线的孤立节点单独成块排在所有工作流下方；
// 分组节点与成员作为一个整体单元平移，内部相对位置不变。
function estimateNodeHeight(n: CanvasNode): number {
  if (n.type === "group") return 460;
  if (n.type === "image" || n.type === "video" || n.type === "subject" || n.type === "panorama") {
    const aspect = n.ratio === "portrait" ? 9 / 16 : n.ratio === "square" ? 1 : 16 / 9;
    return 24 + Math.round(n.w / aspect) + 12;
  }
  if (n.type === "text" || n.type === "note" || n.type === "timeline" || n.type === "director") return 180;
  return 110; // audio / config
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

  // 分组：成员与分组框归为同一单元
  const unitKeyOf = new Map<string, string>();
  for (const n of nodes) {
    if (n.type !== "group") continue;
    try {
      const members = JSON.parse(n.sceneJson ?? "[]") as string[];
      for (const mid of members) unitKeyOf.set(mid, n.id);
    } catch { /* sceneJson 损坏时按独立节点处理 */ }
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

  // 单元级边（去掉组内边与自环、去重）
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

  // 连通分量（无向）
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
  // 保持大致原有上下顺序：按分量当前最小 y 排序
  components.sort((a, b) => {
    const minY = (keys: string[]) => Math.min(...keys.map((k) => units.get(k)?.minY ?? 0));
    return minY(a) - minY(b);
  });

  let cursorY = ORIGIN_Y;
  let contentMaxX = ORIGIN_X;

  for (const comp of components) {
    // 深度 = 最长路径（迭代松弛，环路时以单元数封顶）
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
    // 初始列内顺序：按当前重心 y
    const centerY = (k: string) => (units.get(k)?.minY ?? 0) + (units.get(k)?.h ?? 0) / 2;
    for (const col of columns) col.sort((a, b) => centerY(a) - centerY(b));
    // barycenter 多轮迭代（左右交替扫描），减少连线交叉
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
    // 列 x：按每列最大单元宽累计
    const colX: number[] = [];
    {
      let x = ORIGIN_X;
      for (const col of columns) {
        colX.push(x);
        x += Math.max(...col.map((k) => units.get(k)?.w ?? 0)) + COL_GAP;
      }
      contentMaxX = Math.max(contentMaxX, x - COL_GAP);
    }
    // 列内 y：先顺序堆叠，再多轮向邻居重心对齐 + 去重叠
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

  // 孤立单元：单独成块，排在所有工作流下方，整齐网格排列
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

const CAMERA_BODIES = ["ARRI Alexa 35", "RED V-Raptor", "Sony Venice 2", "Canon EOS R5", "iPhone 16 Pro", "胶片机 35mm"];
const LENSES = ["定焦镜头", "变焦镜头", "广角镜头", "长焦镜头", "微距镜头", "变形宽银幕镜头"];
const FOCALS = ["14mm", "24mm", "35mm", "50mm", "85mm", "135mm"];
const APERTURES = ["f/1.4", "f/2.8", "f/4", "f/5.6", "f/8", "f/11"];
export function cameraPromptSuffix(node: CanvasNode): string {
  if (!node.cameraOn) return "";
  return `, shot on ${node.cameraBody ?? CAMERA_BODIES[0]}, ${node.lens ?? LENSES[0]}, ${node.focal ?? "35mm"} focal length, aperture ${node.aperture ?? "f/2.8"}, cinematic depth of field`;
}

const PROMPT_LIBRARY: { title: string; tag: string; prompt: string }[] = [
  { title: "电影感人像", tag: "人像", prompt: "cinematic portrait, soft window light, shallow depth of field, 85mm lens, natural skin texture, muted teal and orange grade" },
  { title: "赛博朋克夜景", tag: "场景", prompt: "cyberpunk city street at night, neon signs reflecting on wet pavement, rain haze, cinematic wide shot" },
  { title: "产品广告图", tag: "产品", prompt: "premium product photography on clean studio background, dramatic rim lighting, floating composition, advertising quality" },
  { title: "国风水墨", tag: "风格", prompt: "Chinese ink wash painting style, misty mountains, lone figure on a boat, lots of negative space, elegant brush strokes" },
  { title: "治愈田园", tag: "场景", prompt: "cozy countryside cottage at golden hour, wildflower field, warm sunlight, storybook illustration style" },
  { title: "科技发布会", tag: "产品", prompt: "futuristic tech product launch stage, dark background, single spotlight, holographic UI elements, sleek minimal design" },
  { title: "美食特写", tag: "美食", prompt: "overhead food photography, steam rising, vibrant colors, rustic wooden table, natural light, magazine quality" },
  { title: "角色三视图", tag: "角色", prompt: "FOUR POSES IN ONE PICTURE (exactly this composition): one wide horizontal picture showing the same character four times side by side in a row, left to right: (1) a large close-up portrait taking about one third of the picture width — for a human character a front-facing face close-up, for a pet or animal character a large front-facing head-and-face close-up with the head big and clearly visible; (2) the full body standing and facing forward; (3) the full body standing in strict side profile; (4) the full body standing seen from behind. All four are the same individual character: identical face and facial features, identical fur or hair color and pattern, identical outfit design and colors, identical accessories. Neutral standing pose, limbs relaxed and hanging naturally at the sides, the whole body fully visible, feet and paws not cropped. Plain clean light-gray to white background, even soft lighting, no scenery, no props. No text, no labels, no watermark, no extra characters. Style follows the character description (anime or photorealistic as described)" },
  { title: "短视频封面", tag: "封面", prompt: "eye-catching vertical cover image, bold composition, subject looking at camera, high contrast, space at top for title text" },
  { title: "30 秒单段叙事", tag: "视频", prompt: "一条约 30 秒单段视频、一段直出不拆段，按时间轴节拍推进：0–6 秒起（开场钩子，主体与场景建立，镜头缓慢推近）、6–15 秒承（主体动作推进，镜头跟拍，信息展开）、15–24 秒转（变化或高潮，景别切换或环绕主体）、24–30 秒合（收尾落点，结尾画面稳定停留）。人物长相/服装/关键配件全程锁定不变，音乐与环境声全程连续不断。把主体、场景、动作换成你的内容。" },
  { title: "30 秒校园介绍", tag: "视频", prompt: "一条约 30 秒竖屏校园介绍、一段直出：0–8 秒林荫道向镜头走来（阳光透过树叶，镜头后退跟拍）、8–18 秒图书馆书架间取书翻看抬头微笑（暖光，缓慢推近）、18–30 秒湖边伸手接落叶逆光浅笑定格收尾。同一主角服装发型全程一致，每处一句解说词，音乐连续。" },
  { title: "30 秒口播", tag: "视频", prompt: "一条约 30 秒竖屏口播、一段直出：人物正对镜头半身固定机位，背景简洁不变。0–3 秒钩子句抓注意力，3–24 秒讲清一个核心观点（短句、自然手势与点头），24–30 秒总结加行动引导微笑收尾。台词约 110–130 字，服装发型全程一致。" },
];

// 共享视觉核心（与服务端 SHARED_VISUAL_CORE_CONTENT 同步）：只补已有
// 8 维度/角色一致性/长视频连贯/motion_design 没有的镜头卡、电影术语与
// 六段式骨架；默认启用为推荐套，用户可在 Skill 列表停用，停用不注入。
const SHARED_VISUAL_CORE_ID = "builtin-shared-visual-core";
const RECOMMENDED_SKILL_IDS = [SHARED_VISUAL_CORE_ID];
const SKILL_PREFS_KEY = "muse-canvas-skill-prefs-v1";
const SHARED_VISUAL_CORE_CONTENT = "适配 Muse 自家最新模型，按本轮模态只取相关段，不整包复述。防冲突优先级：用户本轮要求＞已有提示词优化 8 维度 / 角色一致性三视图逐字 RGB 锁定 / 长视频连贯 / motion_design＞本核心补充；重叠处不重复注入。视频：单条约 30 秒一段直出，总时长>30 秒才分段。六段式骨架：①时长与画幅 ②主体锁定（外观/服装/左右特征逐字复用）③场景三层（前景/主体层/背景）④0–30 节拍 0–6/6–15/15–24/24–30 秒（更短等比缩放）⑤镜头语言 ⑥声音/对白与硬约束。镜头卡按功能选：开场推近、跟随、环绕、拉远收尾、卡点转场、特写情绪；每段主运镜≤2 种、一个主动作清晰，动作起止与方向连续。电影术语精简：景别/角度、dolly/arc/crane、rim light/golden hour/volumetric light、三分法/引导线/负空间、teal-orange 等；技术词≤8，光线与时段天气一致，风格/色彩/情绪同向，不堆同义词。图片（新模型同样适用）：按主体/构图/光线/风格/文字渲染/参考图分工写；有文字逐字给出并留版式空间，无文字明确 no text, no watermark；参考图逐张注明管脸/服装/场景/构图哪一项；三视图保留系统四联防误判模板，不改版式。质检：抽帧查脸/手/道具/文字/左右特征，段内连贯优先于炫技运镜，发现漂移只改一个变量重做。借鉴来源（规则自写、未整段复制）：video-shotcraft（Apache-2.0，只借镜头配方，不引入 Remotion）；muse-video-prompt-skill（MIT，六段式）；smixs/visual-skills（CC BY 4.0，Serge Shima — github.com/smixs/visual-skills）；cinematic-video-prompt-skill（MIT，电影术语）；universal-video-skills（MIT，十件套方法）。";

function loadSkillPrefs(): { active: string[]; disabled: string[] } {
  try {
    const raw = localStorage.getItem(SKILL_PREFS_KEY);
    if (!raw) return { active: [...RECOMMENDED_SKILL_IDS], disabled: [] };
    const parsed = JSON.parse(raw) as { active?: unknown; disabled?: unknown };
    const clean = (v: unknown) => Array.isArray(v)
      ? [...new Set(v.filter((x): x is string => typeof x === "string" && x.length <= 64))].slice(0, 15)
      : [];
    const disabled = clean(parsed.disabled);
    const active = clean(parsed.active).filter((id) => !disabled.includes(id)).slice(0, 5);
    return { active, disabled };
  } catch {
    return { active: [...RECOMMENDED_SKILL_IDS], disabled: [] };
  }
}

const BUILTIN_SKILLS: { id: string; name: string; desc: string; content: string }[] = [
  { id: SHARED_VISUAL_CORE_ID, name: "shared-visual-core · 共享视觉核心", desc: "推荐 · 默认启用：六段式/镜头卡/电影术语/图片写法/质检，适配 Muse 30 秒模型", content: SHARED_VISUAL_CORE_CONTENT },
  { id: "builtin-core", name: "core · 通用创作", desc: "通用总控：判断产物类型，选最短路径落节点", content: "先判断要文本、图片还是视频，再选最短路径：每个产物一个节点、标题可引用、上下游连线；提示词按「主体+动作+场景+光线+镜头+风格」结构写。" },
  { id: "builtin-workflow", name: "workflow · 创作工作流", desc: "端到端链路：想法→剧本→角色图→分镜图→视频", content: "顺序：想法 → 剧本/分镜（先在聊天里完整给出，不建文本节点）→ 角色参考图 → 首帧图片 → 视频，媒体节点逐级连线，标题带步骤序号。单条视频最长约 30 秒：30 秒内只建 1 个视频节点一段直出，>30 秒才分段；超出单次生成上限的节点先建好待生成。" },
  { id: "builtin-script", name: "script · 剧本开发", desc: "短视频剧本：钩子、冲突、反转，口语化台词", content: "默认按 30 秒单段写起承转合时间轴：0–6 秒钩子、6–15 秒冲突推进/信息增量、15–24 秒转折、24–30 秒结尾反转或引导；台词单句不超过 20 字，标注每个节拍的时间段与画面；>30 秒才拆段（每段≤30 秒）。完整剧本直接在聊天里给出，不建文本节点（除非用户明确要求放到画布）。" },
  { id: "builtin-image", name: "image · 图片生成", desc: "单图生成：结构化英文生图提示词", content: "提示词结构：主体细节、场景、光线、构图/景别、风格、画质词，负面约束（no text, no watermark）写尾部；建图片节点并自动生成。" },
  { id: "builtin-image-storyboard", name: "image-storyboard · 分镜图", desc: "分镜脚本 + 逐镜分镜图，角色场景连贯", content: "先在聊天里给出分镜脚本（镜号/景别/画面/台词/运镜），再逐镜建图片节点并连线，提示词重复角色与场景关键特征。" },
  { id: "builtin-image-character-sheet", name: "image-character-sheet · 角色设定图", desc: "角色定妆：设定在聊天给出 + 三视图参考图", content: "角色外观设定先在聊天里写清，再建三视图图片节点：四联版式——横版宽图从左到右为左侧约三分之一宽的大近景照（人物为正面面部特写、宠物为头部/面部大近景）、正面全身、正侧面全身、背面全身，同一角色外观特征完全一致，中性站姿、全身完整不裁切，浅色纯背景、无道具、无文字标签，风格跟随描述不写死动漫风；版式模板由系统逐字注入实际生图提示词；后续镜头引用三视图保持一致。" },
  { id: "builtin-video", name: "video · 视频生成", desc: "视频生成总控：单段最长 30 秒 · 时间轴节拍提示词", content: "单条一次可生成约 30 秒，默认 30 秒一段直出、只建 1 个视频节点。中文提示词按「人物锁定+场景+起承转合时间轴（0–6/6–15/15–24/24–30 秒）+镜头运动+音频连续+硬性约束」写；有固定角色先三视图→首帧→单段视频；有参考图时连线并可设首帧。>30 秒走长视频分段。" },
  { id: "builtin-video-single-shot", name: "video-single-shot · 单镜头视频", desc: "一镜到底：单段最长 30 秒 · 起止画面与运镜路径明确", content: "一个连续镜头完成叙事（最长约 30 秒）：按 0–6/6–15/15–24/24–30 秒节拍写起始画面、主体运动轨迹、镜头运动、结束画面，不切镜，只建 1 个视频节点；超过 30 秒的连续叙事走长视频连贯模式末帧接力。" },
  { id: "builtin-video-multi-shot", name: "video-multi-shot · 多镜头视频", desc: "多镜头写进一条 30 秒时间轴，一段直出", content: "30 秒内的多镜头优先写进同一条视频的提示词时间轴（0–6/6–15/15–24/24–30 秒节拍内切镜，注明景别/动作/运镜），只建 1 个视频节点，角色/场景/光线一致；明确要逐镜独立节点对比时才拆节点。分工：总时长超过 30 秒、需要多片段逐段生成再拼接的，走 video-long-form 长视频生成 Skill。" },
  { id: "builtin-video-long-form", name: "video-long-form · 长视频生成", desc: "总时长>30 秒才分段：三视图定角色+分镜表+逐段生成+自动合成", content: "长视频成片流程（总时长>30 秒、多片段拼接；30 秒内一段直出不用本 Skill）：硬限制先说明（单条一次可生成约 30 秒，每段≤30 秒、末段取余数，如 60 秒=2 段、90 秒=3 段、45 秒=30+15；每条消息最多 6 条/单批约 180 秒，超 180 秒分批、等用户说继续）；开工先换算总时长→条数/批次。先生成主角三视图定角色（四联版式），角色锁定词逐字复用不缩写（脸→眼睛→眉鼻唇→头发→左右特征→上身→下身→鞋→材质，颜色写RGB范围）。先在聊天里完整给出分镜表（每段：场景/动作/机位/接点判定 续/切/匹配/搭桥/路线/声音/首帧图状态）并存入项目状态，不自动建分镜文本节点，确认后逐段生成。默认每段先生成分镜首帧图（第 1 段用三视图+原始参考，第 2 段起加上段尾帧，尾帧只是软参考、不是首帧，禁止声称首帧锁定），核对过关才生成视频；同场景同机位续走可无首帧图。每段提示词三段式：参考图清单/保留项（角色全文逐字复述+禁止清单）/本段新变化按时间轴节拍写（30 秒段 0–6/6–15/15–24/24–30 秒）。严格按段顺序逐条生成不并行，全部片段完成后自动按顺序合成一个完整视频新节点（标注总时长与段数）；多批每批先合成、全部完成再合成总片。汇报用结构化 Markdown：段次与接点判定、规格、每段传图清单、漂移与修复、自检结果、已知限制。用户表达长视频意图时 Agent 会自动调用本 Skill，无需手动勾选。" },
  { id: "builtin-video-extension", name: "video-extension · 视频延展", desc: "基于选中节点续写下一段，保持衔接", content: "引用选中节点与上游，续写下一段（单段最长约 30 秒，按 0–30 秒时间轴写节拍）动作或换角度重拍同一主体，新视频节点从原节点连线；未选中时先请用户选中。" },
  { id: "builtin-video-editing", name: "video-editing · 视频剪辑", desc: "复用已有片段编排顺序与转场", content: "把已有图片/视频按叙事顺序整理连线，给出时长与转场建议；优先复用已有媒体，缺镜头才补建。" },
  { id: "builtin-audio", name: "audio · 音频", desc: "对白/旁白文案与 BGM、音效方案", content: "台词旁白（语气/停顿/时长）与 BGM、音效需求直接在聊天里给出；音频文件需上传到音频节点。" },
  { id: "builtin-organize", name: "organize · 画布整理", desc: "重新排布节点、补连线、规范标题", content: "按连线关系从左到右分层排布节点（必然执行整理）：源节点在左、下游逐列向右，不同工作流上下分块，孤立节点单独成块；补齐明显缺失连线；只整理不生成、不删除。" },
  { id: "builtin-materials", name: "materials · 找素材", desc: "检索资产库/项目节点/网络图片，候选点选插入画布", content: "找现成素材而不是生成：三路检索列出带来源的候选，点选或说「都放上去/前3张放上去」插入；网络图片下载转存并标注来源，搜不到如实说，不用生成图冒充。" },
];

let uidCounter = 0;
function uid(prefix: string): string {
  uidCounter += 1;
  return `${prefix}_${Date.now().toString(36)}${uidCounter}${Math.random().toString(36).slice(2, 6)}`;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.includes(",") ? (result.split(",")[1] ?? "") : result);
    };
    reader.onerror = () => reject(new Error("文件读取失败"));
    reader.readAsDataURL(file);
  });
}

// 在页面端加载一张图。不要用 img.decode()：它在部分客户端 WebView 里
// 会对能正常显示的图也直接拒绝，抛出浏览器原始英文报错
// "The source image cannot be decoded."——这个报错曾被原样写进节点，
// 看起来像生成服务解码失败，实际上请求根本没发到服务端。用与缩略图
// 渲染相同的 load 事件路径：缩略图能显示出来，这里就能加载出来。
// 失败时抛中文错误并点名图片，明确是页面端读取失败、还没发给服务端。
function loadImageElement(url: string, title?: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = setTimeout(() => {
      reject(new Error(`页面端读取图片${title ? `《${title}》` : ""}超时（图片没有加载出来），请刷新页面后重试；这一步在页面本地，图片还没有发给服务端`));
    }, 20000);
    img.onload = () => { clearTimeout(timer); resolve(img); };
    img.onerror = () => {
      clearTimeout(timer);
      reject(new Error(`页面端读取图片${title ? `《${title}》` : ""}失败（图片没有加载出来），请刷新页面或重新生成这张图后再试；这一步在页面本地，图片还没有发给服务端`));
    };
    img.src = url;
  });
}

async function imageUrlToJpegBase64(url: string, title?: string): Promise<string> {
  const img = await loadImageElement(url, title);
  // 守卫：图片未真正解码出画面（尺寸异常）时宁可在这里报错，也不要把
  // 1x1/空画布之类的坏数据发给服务端，最后变成一句看不懂的解码失败。
  if (img.naturalWidth < 64 || img.naturalHeight < 64) {
    throw new Error(`参考图${title ? `《${title}》` : ""}加载异常（图片未完整加载或尺寸过小），请刷新页面或重新生成这张图后再试`);
  }
  const scale = Math.min(1, 1280 / Math.max(img.naturalWidth, img.naturalHeight, 1));
  const c = document.createElement("canvas");
  c.width = Math.max(1, Math.round(img.naturalWidth * scale));
  c.height = Math.max(1, Math.round(img.naturalHeight * scale));
  const g = c.getContext("2d");
  if (!g) throw new Error("参考图处理失败");
  g.drawImage(img, 0, 0, c.width, c.height);
  const b64 = c.toDataURL("image/jpeg", 0.85).split(",")[1] ?? "";
  if (b64.length < 2000) {
    throw new Error(`参考图${title ? `《${title}》` : ""}处理异常（导出的数据不完整），请重新生成或更换这张图后再试`);
  }
  return b64;
}

// 参考图的发送方式：节点有服务端原图（blobKey）时只报节点 id、不传
// 字节（dataBase64 传空串），服务端按 blobKey 直读原图转码——页面端
// 导出既慢又脆弱（decode/画布导出在部分 WebView 里会失败），不该成为
// 生成的必经之路。没有 blobKey 的少数节点才回退到页面端导出兜底。
async function refPayloadForNode(n: CanvasNode): Promise<{ nodeId: string; title: string; dataBase64: string }> {
  if (n.blobKey) return { nodeId: n.id, title: n.title, dataBase64: "" };
  if (!n.url) throw new Error(`《${n.title}》还没有图片可用作参考`);
  return { nodeId: n.id, title: n.title, dataBase64: await imageUrlToJpegBase64(n.url, n.title) };
}

/* ================= @ 艾特参考：引用序列、编号与解析 =================
   引用序列 = 连入本节点的上游可引用节点（按连线顺序），视频节点再补选定的首/尾帧；
   按类型分别编号：图片1/图片2、视频1、音频1、文本1。提示词里的 @标签 与序列一一对应，
   生成时按编号真实映射（图片作参考图、视频抽关键帧、音频仅文字说明、文本拼入上下文）。
   @ 只能引用这条序列里的节点：未连入本节点的画布节点不出现在 @ 选择器里、没有编号，
   断开连线后对应 @标签随即失效。参考行、@ 选择器与生成映射共用同一条序列。 */

type MentionKind = "image" | "video" | "audio" | "text";
const MENTION_KIND_LABEL: Record<MentionKind, string> = { image: "图片", video: "视频", audio: "音频", text: "文本" };

export type MentionRef = {
  node: CanvasNode;
  kind: MentionKind;
  index: number;
  label: string;
  upstream: boolean;
};

function mentionKindOf(node: CanvasNode): MentionKind | null {
  if (node.type === "image" || node.type === "subject" || node.type === "panorama") return node.url ? "image" : null;
  if (node.type === "video") return node.url ? "video" : null;
  if (node.type === "audio") return node.url ? "audio" : null;
  if (node.type === "text" || node.type === "note" || node.type === "timeline" || node.type === "director") {
    return (node.text ?? "").trim() || (node.prompt ?? "").trim() ? "text" : null;
  }
  return null;
}

function buildMentionRefs(target: CanvasNode, allNodes: CanvasNode[], edges: CanvasEdge[]): MentionRef[] {
  const seq: CanvasNode[] = [];
  const push = (n?: CanvasNode) => {
    if (n && mentionKindOf(n) && !seq.some((x) => x.id === n.id)) seq.push(n);
  };
  for (const e of edges) {
    if (e.to === target.id) push(allNodes.find((n) => n.id === e.from));
  }
  if (target.type === "video") {
    push(allNodes.find((n) => n.id === target.refFirst));
    push(allNodes.find((n) => n.id === target.refLast));
  }
  const counters: Record<string, number> = {};
  return seq.map((node) => {
    const kind = mentionKindOf(node) as MentionKind;
    counters[kind] = (counters[kind] ?? 0) + 1;
    const index = counters[kind] as number;
    return {
      node,
      kind,
      index,
      label: `${MENTION_KIND_LABEL[kind]}${index}`,
      upstream: edges.some((e) => e.from === node.id && e.to === target.id),
    };
  });
}

const MENTION_TOKEN_RE = /@(图片|视频|音频|文本)(\d+)/g;

function parseMentionTokens(prompt: string): { label: string; kind: MentionKind; index: number }[] {
  const out: { label: string; kind: MentionKind; index: number }[] = [];
  for (const m of prompt.matchAll(MENTION_TOKEN_RE)) {
    const kindWord = m[1] ?? "";
    const kind = (Object.keys(MENTION_KIND_LABEL) as MentionKind[]).find((k) => MENTION_KIND_LABEL[k] === kindWord);
    if (!kind) continue;
    out.push({ label: `${kindWord}${m[2] ?? ""}`, kind, index: Number(m[2] ?? 0) });
  }
  return out;
}

/* 浮层点外关闭 hook：open 时监听文档 pointerdown 与 Esc，点击 root 外或按 Esc 调 onClose */
// 窄屏判定（与 Agent 面板的 lg 断点一致）：<1024 视为手机/小平板，
// 顶栏、底部控制条、Agent、节点编辑、长视频横幅与分镜时间轴默认收起为
// 小按钮；桌面默认展开。用户手动展开/收起后以用户选择为准（override），
// 旋转/缩放跨断点时未手动改过的面板跟随新断点的默认。
function useIsNarrowViewport(): boolean {
  const [narrow, setNarrow] = useState(
    () => typeof window !== "undefined" && window.matchMedia("(max-width: 1023px)").matches,
  );
  useEffect(() => {
    const mq = window.matchMedia("(max-width: 1023px)");
    const onChange = () => setNarrow(mq.matches);
    onChange();
    mq.addEventListener("change", onChange);
    return () => mq.removeEventListener("change", onChange);
  }, []);
  return narrow;
}

function useOutsideClose<T extends HTMLElement>(open: boolean, onClose: () => void) {
  const ref = useRef<T>(null);
  const closeRef = useRef(onClose);
  closeRef.current = onClose;
  useEffect(() => {
    if (!open) return;
    const onDown = (e: PointerEvent) => {
      if (ref.current && !ref.current.contains(e.target as Node)) closeRef.current();
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") closeRef.current();
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open ]);
  return ref;
}

/* 生成面板提示词输入框：输入 @ 弹出参考选择器，只列已连入本节点的上游参考
   （与参考行、生成映射同一条引用序列），键盘可选；未连入的节点不出现、不会自动连线。
   已插入的 @标签 在输入框内高亮显示，失效标签标红并在下方给出引用状态条。 */
function MentionPromptInput(props: {
  value: string;
  onChange: (value: string) => void;
  target: CanvasNode;
  allNodes: CanvasNode[];
  edges: CanvasEdge[];
  ariaLabel: string;
  placeholder: string;
  rows?: number;
}) {
  const { value, target } = props;
  const refs = useMemo(() => buildMentionRefs(target, props.allNodes, props.edges), [target, props.allNodes, props.edges]);
  const refByLabel = useMemo(() => new Map(refs.map((r) => [r.label, r])), [refs]);
  const [menu, setMenu] = useState<{ query: string; start: number } | null>(null);
  const [active, setActive] = useState(0);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const backdropRef = useRef<HTMLDivElement>(null);
  const rootRef = useOutsideClose<HTMLDivElement>(Boolean(menu), () => setMenu(null));

  // @ 候选严格等于引用序列本身：只有已连线（或视频已选定首/尾帧）的参考才有编号、才能被 @；
  // 画布上未连入的节点一律不出现，也不再有「选中自动连线」。
  const candidates = useMemo(() => {
    if (!menu) return [];
    const q = menu.query.trim().toLowerCase();
    return refs
      .filter((r) => !q || r.node.title.toLowerCase().includes(q) || r.label.toLowerCase().includes(q) || MENTION_KIND_LABEL[r.kind].includes(q))
      .slice(0, 12);
  }, [menu, refs]);

  useEffect(() => { setActive(0); }, [menu?.query]);

  const syncMenuFromCaret = (text: string, caret: number) => {
    const before = text.slice(0, caret);
    const at = before.lastIndexOf("@");
    if (at < 0) { setMenu(null); return; }
    const seg = before.slice(at + 1);
    if (seg.length > 16 || /[\s@《》]/.test(seg)) { setMenu(null); return; }
    setMenu({ query: seg, start: at });
  };

  const pick = (cand: (typeof candidates)[number]) => {
    if (!menu) return;
    const ta = taRef.current;
    const caret = ta?.selectionStart ?? value.length;
    const insert = `@${cand.label} `;
    const next = value.slice(0, menu.start) + insert + value.slice(caret);
    props.onChange(next);
    setMenu(null);
    requestAnimationFrame(() => {
      const el = taRef.current;
      if (el) {
        const pos = menu.start + insert.length;
        el.focus();
        el.setSelectionRange(pos, pos);
      }
    });
  };

  const tokens = parseMentionTokens(value);
  const tokenChips = tokens.filter((t, i) => tokens.findIndex((x) => x.label === t.label) === i);

  // 高亮背板：与 textarea 同字体/内边距，@标签渲染为高亮块，其余文字与 textarea 同色
  const segments: { text: string; label?: string; valid?: boolean }[] = [];
  {
    let last = 0;
    for (const m of value.matchAll(MENTION_TOKEN_RE)) {
      const idx = m.index ?? 0;
      if (idx > last) segments.push({ text: value.slice(last, idx) });
      const label = `${m[1] ?? ""}${m[2] ?? ""}`;
      segments.push({ text: `@${label}`, label, valid: refByLabel.has(label) });
      last = idx + (m[0]?.length ?? 0);
    }
    if (last < value.length) segments.push({ text: value.slice(last) });
  }

  return (
    <div ref={rootRef} className="relative">
      <div className="relative overflow-hidden rounded-xl bg-[#141415]">
        <div
          ref={backdropRef}
          aria-hidden="true"
          className="pointer-events-none absolute inset-0 overflow-hidden whitespace-pre-wrap break-words px-3 py-2.5 text-sm leading-relaxed text-zinc-100"
        >
          {segments.map((s, i) => s.label
            ? (
              <span key={i} className={`rounded px-0.5 ${s.valid ? "bg-sky-500/35 text-sky-100" : "bg-red-500/35 text-red-200"}`}>{s.text}</span>
            )
            : <span key={i}>{s.text}</span>)}
          {"\n"}
        </div>
        <textarea
          ref={taRef}
          aria-label={props.ariaLabel}
          {...FIELDS.saveCanvas.canvas.nodes.prompt}
          value={value}
          rows={props.rows ?? 3}
          placeholder={props.placeholder}
          onChange={(e) => {
            props.onChange(e.target.value);
            syncMenuFromCaret(e.target.value, e.target.selectionStart ?? e.target.value.length);
          }}
          onClick={(e) => syncMenuFromCaret(value, e.currentTarget.selectionStart ?? 0)}
          onScroll={(e) => {
            if (backdropRef.current) backdropRef.current.scrollTop = e.currentTarget.scrollTop;
          }}
          onKeyDown={(e) => {
            if (!menu) return;
            if (e.key === "ArrowDown") { e.preventDefault(); setActive((a) => Math.min(candidates.length - 1, a + 1)); }
            else if (e.key === "ArrowUp") { e.preventDefault(); setActive((a) => Math.max(0, a - 1)); }
            else if (e.key === "Enter" || e.key === "Tab") {
              const cand = candidates[active];
              if (cand) { e.preventDefault(); e.stopPropagation(); pick(cand); }
            } else if (e.key === "Escape") { e.stopPropagation(); setMenu(null); }
          }}
          className="relative w-full resize-none bg-transparent px-3 py-2.5 text-sm leading-relaxed text-transparent caret-zinc-100 outline-none selection:bg-sky-500/25 placeholder:text-zinc-600"
        />
      </div>

      {menu && (
        <div data-popover className="absolute inset-x-0 bottom-full z-50 mb-1.5 max-h-64 overflow-y-auto rounded-xl border border-zinc-700 bg-[#262628] p-1.5 shadow-2xl" role="listbox" aria-label="选择要引用的参考素材">
          <p className="px-2 pb-1 pt-1 text-[11px] text-zinc-500">引用已连线的参考内容（按连线顺序编号）</p>
          {candidates.length === 0 && (
            <p className="px-2 py-2 text-xs text-zinc-500">
              {refs.length === 0 ? "暂无已连线的参考节点，先把素材节点连线到这里" : "没有匹配的已连线参考节点"}
            </p>
          )}
          {candidates.map((cand, i) => (
            <button
              key={cand.node.id}
              type="button"
              role="option"
              aria-selected={i === active}
              onMouseEnter={() => setActive(i)}
              onClick={() => pick(cand)}
              className={`flex w-full items-center gap-2.5 rounded-lg px-2 py-1.5 text-left ${i === active ? "bg-zinc-700" : ""}`}
            >
              {cand.kind === "image" && cand.node.url
                ? <img src={cand.node.url} alt="" className="h-9 w-9 shrink-0 rounded-md object-cover" />
                : cand.kind === "video" && cand.node.url
                  ? <video src={cand.node.url} muted playsInline preload="metadata" className="h-9 w-9 shrink-0 rounded-md bg-black object-cover" />
                  : (
                    <span className="flex h-9 w-9 shrink-0 items-center justify-center rounded-md bg-zinc-800 text-zinc-400">
                      {cand.kind === "audio" ? <Music size={15} /> : <Type size={15} />}
                    </span>
                  )}
              <span className="min-w-0 flex-1">
                <span className="flex items-center gap-1.5">
                  <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-300">{MENTION_KIND_LABEL[cand.kind]}</span>
                  <span className="min-w-0 truncate text-sm text-zinc-100">{cand.node.title}</span>
                </span>
                <span className="mt-0.5 block truncate text-[11px] text-zinc-500">
                  {cand.kind === "video" && "以关键帧作参考，动作模仿为提示词约束 · "}
                  {cand.kind === "audio" && "仅作文字说明参考，不支持音色克隆 / 对口型 · "}
                  {`已连入 · 插入为 @${cand.label}`}
                </span>
              </span>
            </button>
          ))}
        </div>
      )}

      {tokenChips.length > 0 && (
        <div className="mt-1.5 flex flex-wrap gap-1.5">
          {tokenChips.map((t) => {
            const ref = refByLabel.get(t.label);
            if (!ref) {
              return (
                <span key={t.label} className="rounded-full bg-red-950/70 px-2 py-0.5 text-[11px] text-red-300">
                  @{t.label} 已失效：素材未连入本节点，生成时将忽略
                </span>
              );
            }
            return (
              <span key={t.label} className="rounded-full bg-sky-950/70 px-2 py-0.5 text-[11px] text-sky-200">
                @{t.label}《{ref.node.title}》
                {ref.kind === "video" && " · 关键帧参考"}
                {ref.kind === "audio" && " · 仅文字说明"}
                {ref.kind === "text" && " · 内容拼入提示词"}
              </span>
            );
          })}
        </div>
      )}
    </div>
  );
}

/* ================= 生成进度 / 成本预估 / 版本历史 =================
   阶段来自服务端 genStage（排队/出图/出视频/合成/完成/失败），旧节点
   无阶段时按类型推断；已用时按 genStartedAt 实时走，预计剩余按本画布
   历史版本 durationMs 均值估算（无历史时用经验默认值），一律标注估算。 */
type GenStage = NonNullable<CanvasNode["genStage"]>;
const GEN_STAGE_LABEL: Record<GenStage, string> = {
  queued: "排队", image: "出图", video: "出视频", audio: "出音频",
  text: "出文本", merge: "合成", done: "完成", error: "失败",
};
const GEN_DEFAULT_MS: Record<string, number> = {
  image: 60_000, video: 360_000, merge: 90_000, audio: 60_000, text: 30_000, queued: 60_000,
};

function genStageOf(node: CanvasNode): GenStage {
  if (node.status === "error") return "error";
  if (node.genStage && node.status === "generating") return node.genStage;
  if (node.status === "generating") {
    if ((node.clips?.length ?? 0) >= 2) return "merge";
    if (node.type === "video") return "video";
    if (node.type === "audio") return "audio";
    if (node.type === "text") return "text";
    if (node.type === "config") return node.genMode === "text" ? "text" : "image";
    return "image";
  }
  if (node.genStage === "done" || node.genStage === "error") return node.genStage;
  return node.blobKey || node.url ? "done" : "queued";
}

function avgGenMs(allNodes: CanvasNode[], kind: string): { ms: number; samples: number } {
  const samples: number[] = [];
  for (const n of allNodes) {
    for (const v of n.versions ?? []) {
      if (v.kind === kind && v.durationMs && v.durationMs > 1000) samples.push(v.durationMs);
    }
  }
  if (!samples.length) return { ms: GEN_DEFAULT_MS[kind] ?? 60_000, samples: 0 };
  const recent = samples.slice(-12);
  return { ms: recent.reduce((a, b) => a + b, 0) / recent.length, samples: recent.length };
}

function formatElapsed(ms: number): string {
  const sec = Math.max(0, Math.round(ms / 1000));
  if (sec < 60) return `${sec} 秒`;
  return `${Math.floor(sec / 60)} 分 ${String(sec % 60).padStart(2, "0")} 秒`;
}

function useNowTick(active: boolean): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    if (!active) return;
    setNow(Date.now());
    const t = window.setInterval(() => setNow(Date.now()), 1000);
    return () => window.clearInterval(t);
  }, [active]);
  return now;
}

function GenProgress({ node, allNodes, compact }: { node: CanvasNode; allNodes: CanvasNode[]; compact?: boolean }) {
  const stage = genStageOf(node);
  const generating = node.status === "generating";
  const now = useNowTick(generating);
  if (!generating && stage !== "error") return null;
  const startedAt = node.genStartedAt ?? node.genStageAt;
  const elapsed = startedAt ? Math.max(0, now - startedAt) : null;
  const kind = stage === "queued" ? (node.type === "video" ? "video" : "image") : stage;
  const avg = avgGenMs(allNodes, kind);
  const remain = elapsed !== null ? avg.ms - elapsed : null;
  const pct = stage === "error" ? 100
    : elapsed !== null ? Math.min(92, Math.max(4, (elapsed / avg.ms) * 100))
      : 12;
  const steps: GenStage[] = ["queued", kind === "merge" ? "merge" : (kind as GenStage), "done"];
  return (
    <div className={compact ? "w-full px-3" : "mt-2 rounded-lg bg-[#141415] px-2.5 py-2"} role="status" aria-label={`生成进度：${GEN_STAGE_LABEL[stage]}`}>
      <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] leading-relaxed">
        <span className={stage === "error" ? "font-semibold text-red-300" : "font-semibold text-zinc-100"}>
          {stage === "error" ? "失败" : GEN_STAGE_LABEL[stage]}
        </span>
        {steps.map((step, i) => (
          <span key={step} className="flex items-center gap-2">
            {i > 0 && <span aria-hidden="true" className="text-zinc-600">→</span>}
            <span className={step === stage ? "text-[#f5c518]" : "text-zinc-500"}>{GEN_STAGE_LABEL[step]}</span>
          </span>
        ))}
        {elapsed !== null && generating && <span className="text-zinc-400">已用时 {formatElapsed(elapsed)}</span>}
        {generating && remain !== null && (
          <span className="text-zinc-500">
            {remain > 3000
              ? `预计还需约 ${formatElapsed(remain)}（估算${avg.samples ? `，按最近 ${avg.samples} 次均值` : ""}）`
              : `已超过平均时长，仍在生成（估算${avg.samples ? `，均值约 ${formatElapsed(avg.ms)}` : ""}）`}
          </span>
        )}
      </div>
      <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-800" aria-hidden="true">
        <div
          className={`h-full rounded-full transition-[width] duration-1000 ${stage === "error" ? "bg-red-500" : "bg-[#f5c518]"}`}
          style={{ width: `${pct}%` }}
        />
      </div>
      {node.autoRetryNote && generating && (
        <p className="mt-1 text-[11px] leading-relaxed text-sky-300">{node.autoRetryNote}</p>
      )}
    </div>
  );
}

/* 生成前成本预估：Muse 原生按 ✦ 估算（生图 10 / 生视频 60 / 文本 2），
   第三方 API 按调用次数（失败自动降级重试时最多 2 次），Muse ✦0。 */
function CostEstimate(props: {
  isApi: boolean; routeLabel: string; modality: Modality; count?: number; note?: string;
}) {
  const count = props.count ?? 1;
  const unit = props.modality === "image" ? 10 : props.modality === "video" ? 60 : props.modality === "text" ? 2 : 0;
  const label = { image: "生图", video: "生视频", text: "文本生成", audio: "音频生成" }[props.modality];
  return (
    <p className="mt-2 rounded-lg bg-[#141415] px-2.5 py-1.5 text-[11px] leading-relaxed text-zinc-400" aria-label="生成前成本预估">
      生成前预估：
      {props.isApi ? (
        <>第三方 API <span className="font-mono font-semibold text-sky-300">{count} 次</span>（{props.routeLabel}，失败自动降级重试时最多 {count * 2} 次）· Muse <span className="font-mono font-semibold text-[#f5c518]">✦0</span></>
      ) : props.modality === "audio" ? (
        <>Muse 原生暂不支持音频生成，需把音频分类切到第三方 API</>
      ) : (
        <>Muse <span className="font-mono font-semibold text-[#f5c518]">✦{unit * count}</span>（{count} 次原生{label}{count > 1 ? `，✦${unit}/次` : ""}{props.modality === "video" ? "，单段最长 30 秒" : ""}）· 第三方 API 0 次</>
      )}
      {props.note ? <span className="text-zinc-500"> · {props.note}</span> : null}
    </p>
  );
}

/* 节点版本历史：缩略图列表 + 点选预览与当前对比 + 回退（不重新生成）。 */
function VersionHistory(props: {
  node: CanvasNode;
  onRestore: (versionId: string) => void;
  restoring: boolean;
}) {
  const versions = [...(props.node.versions ?? [])].reverse();
  const [pickedId, setPickedId] = useState<string | null>(null);
  if (!versions.length) return null;
  const picked = versions.find((v) => v.id === pickedId) ?? versions[0];
  const thumb = (v: CanvasNodeVersion) => (
    v.posterUrl || (v.kind === "image" ? v.url : undefined)
  );
  return (
    <div className="mt-2.5 rounded-lg bg-[#141415] px-2.5 py-2" aria-label="节点版本历史">
      <p className="flex items-center gap-1.5 text-[11px] font-medium text-zinc-300">
        <History size={12} className="text-zinc-500" /> 版本历史（{versions.length} 份，重新生成不覆盖旧版）
      </p>
      <div className="scroll-thin mt-1.5 flex gap-1.5 overflow-x-auto pb-1">
        {versions.map((v, i) => (
          <button
            key={v.id}
            type="button"
            aria-label={`预览版本 ${versions.length - i}（${v.source ?? "生成"}）`}
            aria-pressed={picked?.id === v.id}
            onClick={() => setPickedId(v.id)}
            className={`relative h-12 w-16 shrink-0 overflow-hidden rounded-md bg-zinc-900 ring-2 ${picked?.id === v.id ? "ring-[#f5c518]" : "ring-transparent hover:ring-zinc-600"}`}
          >
            {thumb(v) ? (
              <img src={thumb(v)} alt="" className="h-full w-full object-cover" draggable={false} />
            ) : (
              <span className="flex h-full w-full items-center justify-center px-1 text-center text-[9px] leading-tight text-zinc-500">
                {v.kind === "text" ? (v.text ?? "").slice(0, 24) : v.kind === "audio" ? "音频" : "视频"}
              </span>
            )}
            <span className="absolute bottom-0 left-0 rounded-tr bg-black/70 px-1 text-[9px] text-zinc-200">v{versions.length - i}</span>
          </button>
        ))}
      </div>
      {picked && (
        <div className="mt-1.5">
          <div className="flex gap-2">
            <figure className="min-w-0 flex-1">
              <span className="mb-0.5 block text-[10px] text-zinc-500">所选版本</span>
              {picked.kind === "image" && (picked.url || picked.blobKey) ? (
                <span className="relative block aspect-video w-full overflow-hidden rounded-md bg-black"><RobustMediaImage src={picked.url} blobKey={picked.blobKey} contentType={picked.contentType} alt="所选历史版本" /></span>
              ) : (picked.kind === "video" || picked.kind === "merge") && (picked.posterUrl || picked.posterBlobKey) ? (
                <span className="relative block aspect-video w-full overflow-hidden rounded-md bg-black"><RobustMediaImage src={picked.posterUrl} blobKey={picked.posterBlobKey} contentType="image/jpeg" alt="所选历史版本海报" /></span>
              ) : picked.kind === "text" ? (
                <span className="line-clamp-4 block rounded-md bg-zinc-900 px-2 py-1.5 text-[11px] leading-relaxed text-zinc-300">{picked.text}</span>
              ) : (
                <span className="flex aspect-video w-full items-center justify-center rounded-md bg-zinc-900 text-[11px] text-zinc-500">{picked.kind === "audio" ? "音频版本" : "无海报帧"}</span>
              )}
            </figure>
            <figure className="min-w-0 flex-1">
              <span className="mb-0.5 block text-[10px] text-zinc-500">当前版本</span>
              {props.node.type === "image" && (props.node.url || props.node.blobKey) ? (
                <span className="relative block aspect-video w-full overflow-hidden rounded-md bg-black"><RobustMediaImage src={props.node.url} blobKey={props.node.blobKey} contentType={props.node.contentType} alt="当前版本" /></span>
              ) : props.node.posterUrl || props.node.posterBlobKey ? (
                <span className="relative block aspect-video w-full overflow-hidden rounded-md bg-black"><RobustMediaImage src={props.node.posterUrl} blobKey={props.node.posterBlobKey} contentType="image/jpeg" alt="当前版本海报" /></span>
              ) : props.node.type === "text" ? (
                <span className="line-clamp-4 block rounded-md bg-zinc-900 px-2 py-1.5 text-[11px] leading-relaxed text-zinc-300">{props.node.text}</span>
              ) : (
                <span className="flex aspect-video w-full items-center justify-center rounded-md bg-zinc-900 text-[11px] text-zinc-500">暂无产物</span>
              )}
            </figure>
          </div>
          <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
            {new Date(picked.at).toLocaleString("zh-CN")}{picked.source ? ` · ${picked.source}` : ""}
            {picked.durationMs ? ` · 生成用时约 ${formatElapsed(picked.durationMs)}` : ""}
            {picked.prompt ? ` · 提示词：${picked.prompt.slice(0, 80)}` : ""}
          </p>
          <button
            type="button"
            disabled={props.restoring || props.node.status === "generating" || picked.blobKey === props.node.blobKey && picked.kind !== "text"}
            onClick={() => props.onRestore(picked.id)}
            className="mt-1.5 rounded-full bg-zinc-100 px-3 py-1.5 text-[11px] font-semibold text-zinc-900 hover:bg-white disabled:opacity-40"
          >
            {picked.blobKey && picked.blobKey === props.node.blobKey ? "这就是当前版本" : "回退到这个版本（不重新生成）"}
          </button>
        </div>
      )}
    </div>
  );
}

/* 分镜时间轴：长视频段落横向排布，拖拽（或左右箭头）调序、点段定位预览、
   显示每段状态/时长与总时长；调序后可按新顺序重新合成（不耗生成额度）。 */
function StoryboardTimeline(props: {
  title: string;
  segments: CanvasNode[];
  mergedNode?: CanvasNode;
  open: boolean;
  bottomBarOpen: boolean;
  onToggle: () => void;
  onLocate: (node: CanvasNode) => void;
  onReorder: (ids: string[]) => void;
  reordering: boolean;
  onRemerge: () => void;
  merging: boolean;
}) {
  const [dragId, setDragId] = useState<string | null>(null);
  const [overId, setOverId] = useState<string | null>(null);
  const totalSec = props.segments.reduce((sum, n) => sum + (n.duration ?? 0), 0);
  const doneCount = props.segments.filter((n) => n.blobKey).length;
  const move = (index: number, dir: -1 | 1) => {
    const ids = props.segments.map((n) => n.id);
    const target = index + dir;
    if (target < 0 || target >= ids.length) return;
    const tmp = ids[index]; ids[index] = ids[target] ?? ""; ids[target] = tmp ?? "";
    props.onReorder(ids);
  };
  const dropOn = (targetId: string) => {
    if (!dragId || dragId === targetId) return;
    const ids = props.segments.map((n) => n.id).filter((id) => id !== dragId);
    const at = ids.indexOf(targetId);
    ids.splice(at < 0 ? ids.length : at, 0, dragId);
    props.onReorder(ids);
    setDragId(null); setOverId(null);
  };
  return (
    <div
      data-ui
      aria-label="分镜时间轴"
      className={`absolute left-3 right-3 z-20 rounded-2xl border border-zinc-800 bg-[#1e1e20]/95 shadow-2xl sm:left-1/2 sm:right-auto sm:w-fit sm:max-w-[min(940px,calc(100%-1.5rem))] sm:-translate-x-1/2 ${props.bottomBarOpen ? "bottom-40 lg:bottom-safe-offset-16" : "bottom-safe-offset-16"} ${props.open ? "" : "sm:rounded-full"}`}
    >
      <div className="flex flex-wrap items-center gap-x-2 gap-y-1 px-3 py-2">
        <button
          type="button"
          aria-expanded={props.open}
          aria-label={props.open ? "收起分镜时间轴" : "展开分镜时间轴"}
          title={props.open ? "收起分镜时间轴" : "展开分镜时间轴"}
          onClick={props.onToggle}
          className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-zinc-100 hover:text-white"
        >
          <Clapperboard size={14} className="shrink-0 text-[#f5c518]" />
          <span className="max-w-[46vw] truncate sm:max-w-[320px]">分镜时间轴 · {props.title}</span>
          {props.open ? <ChevronDown size={14} className="shrink-0" /> : <ChevronUp size={14} className="shrink-0" />}
          <span className="shrink-0 text-[11px] text-zinc-400">{props.open ? "收起" : "展开"}</span>
        </button>
        <span className="shrink-0 text-[11px] text-zinc-400">
          {doneCount}/{props.segments.length} 段完成 · 总时长约 {totalSec} 秒
        </span>
        <span className="hidden text-[11px] text-zinc-500 lg:inline">拖拽段落调序 · 点段预览</span>
        <div className="flex-1" />
        {props.open && props.segments.length >= 2 && doneCount === props.segments.length && (
          <button
            type="button"
            disabled={props.merging || props.reordering}
            onClick={props.onRemerge}
            className="rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
            title="按当前时间轴顺序重新拼接完整视频（服务端合成，不耗生成额度 ✦0）"
          >
            {props.merging ? "合成中…" : props.mergedNode ? "按新顺序重新合成 ✦0" : "合成完整视频 ✦0"}
          </button>
        )}
      </div>
      {props.open && (
        <div className="scroll-thin flex gap-2 overflow-x-auto px-3 pb-3" role="list" aria-label="分镜段落顺序">
          {props.segments.map((node, i) => {
            const stage = genStageOf(node);
            return (
              <div
                key={node.id}
                role="listitem"
                draggable={!props.reordering && node.status !== "generating"}
                onDragStart={(e) => {
                  setDragId(node.id);
                  e.dataTransfer.setData("application/x-muse-segment", node.id);
                  e.dataTransfer.effectAllowed = "move";
                }}
                onDragEnd={() => { setDragId(null); setOverId(null); }}
                onDragOver={(e) => { e.preventDefault(); setOverId(node.id); }}
                onDrop={(e) => { e.preventDefault(); e.stopPropagation(); dropOn(node.id); }}
                className={`w-[132px] shrink-0 rounded-xl bg-[#141415] p-1.5 ring-2 ${overId === node.id && dragId !== node.id ? "ring-[#f5c518]" : "ring-transparent"} ${dragId === node.id ? "opacity-50" : ""}`}
              >
                <button
                  type="button"
                  aria-label={`预览第 ${i + 1} 段 ${node.title}`}
                  onClick={() => props.onLocate(node)}
                  className="block w-full text-left"
                >
                  <span className="relative flex aspect-video items-center justify-center overflow-hidden rounded-lg bg-black">
                    {node.posterUrl || node.posterBlobKey ? (
                      <RobustMediaImage src={node.posterUrl} blobKey={node.posterBlobKey} contentType="image/jpeg" alt={node.title} />
                    ) : (
                      <Video size={20} className="text-zinc-600" />
                    )}
                    <span className="absolute left-1 top-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] font-semibold text-zinc-100">{i + 1}</span>
                    <span className={`absolute bottom-1 right-1 rounded px-1.5 py-0.5 text-[10px] ${stage === "done" ? "bg-emerald-900/85 text-emerald-200" : stage === "error" ? "bg-red-950/85 text-red-200" : node.status === "generating" ? "bg-[#f5c518] font-semibold text-zinc-900" : "bg-zinc-800/90 text-zinc-300"}`}>
                      {node.status === "generating" ? GEN_STAGE_LABEL[stage] : stage === "done" ? "完成" : stage === "error" ? "失败" : "待生成"}
                    </span>
                  </span>
                  <span className="mt-1 block truncate text-[11px] text-zinc-200" title={node.title}>{node.title}</span>
                  <span className="block text-[10px] text-zinc-500">{node.duration ? `约 ${node.duration} 秒` : "时长未知"}</span>
                </button>
                <span className="mt-0.5 flex items-center justify-between">
                  <button
                    type="button"
                    aria-label={`第 ${i + 1} 段前移`}
                    disabled={i === 0 || props.reordering}
                    onClick={() => move(i, -1)}
                    className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-30"
                  >
                    <ChevronLeft size={13} />
                  </button>
                  <GripVertical size={13} className="cursor-grab text-zinc-600" aria-hidden="true" />
                  <button
                    type="button"
                    aria-label={`第 ${i + 1} 段后移`}
                    disabled={i === props.segments.length - 1 || props.reordering}
                    onClick={() => move(i, 1)}
                    className="rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-white disabled:opacity-30"
                  >
                    <ChevronRight size={13} />
                  </button>
                </span>
              </div>
            );
          })}
          {props.mergedNode && (
            <div className="w-[132px] shrink-0 rounded-xl bg-[#141415] p-1.5 ring-1 ring-[#f5c518]/50">
              <button
                type="button"
                aria-label={`预览完整视频 ${props.mergedNode.title}`}
                onClick={() => props.mergedNode && props.onLocate(props.mergedNode)}
                className="block w-full text-left"
              >
                <span className="relative flex aspect-video items-center justify-center overflow-hidden rounded-lg bg-black">
                  {props.mergedNode.posterUrl || props.mergedNode.posterBlobKey ? (
                    <RobustMediaImage src={props.mergedNode.posterUrl} blobKey={props.mergedNode.posterBlobKey} contentType="image/jpeg" alt={props.mergedNode.title} />
                  ) : (
                    <Clapperboard size={20} className="text-zinc-600" />
                  )}
                  <span className="absolute left-1 top-1 rounded bg-[#f5c518] px-1.5 py-0.5 text-[10px] font-semibold text-zinc-900">完整视频</span>
                </span>
                <span className="mt-1 block truncate text-[11px] text-zinc-200" title={props.mergedNode.title}>{props.mergedNode.title}</span>
                <span className="block text-[10px] text-zinc-500">{props.mergedNode.duration ? `共 ${props.mergedNode.duration} 秒` : "合成产物"}</span>
              </button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

export function App() {
  const queryClient = useQueryClient();
  const isNarrow = useIsNarrowViewport();
  const stateQuery = useQuery({
    queryKey: ["state"],
    queryFn: () => api.getState({}),
    // 瞬时失败（服务端忙、通道被占）先在查询层退避重试，别一次失败
    // 就把状态打成 error；配合下面的渲染隔离，同步失败永远不接管
    // 已经加载好的画布。
    retry: 4,
    retryDelay: (attempt) => Math.min(1000 * 2 ** attempt, 8000),
    refetchInterval: (query) => {
      const data = query.state.data;
      if (!data) return false;
      // 服务端有本地还没采用的新版本（生成完成回写常发生在本地编辑期间）时保持轮询，
      // 否则生成中→完成的最后一次状态变化可能永远等不到下一次刷新。
      if (data.version !== versionRef.current || data.projectId !== projectIdRef.current) return 2000;
      if ((data.pendingApiJobs ?? 0) > 0) return 5000;
      if (data.canvas.nodes.some((n) => n.status === "generating")) return 3000;
      // 生成完成/失败后服务端自动刷新额度：刷新在途时保持轮询，
      // 新快照一回写顶栏就更新，不用手动点刷新。
      if (data.balanceRefresh?.pending) return 4000;
      // 长视频批次未完成时低频轮询，但额度防护后只有已授权批次/已开启
      // 自动续跑才需要靠轮询接力；待确认（awaiting_confirm）不轮询、
      // 不自动生成，等用户在横幅确认预计消耗。
      const lvp = data.canvas.longVideoProject;
      const guardAllows = data.quotaGuard.autoResumeEnabled && data.quotaGuard.authorizedSegments > 0;
      const lvpRetryable = lvp && guardAllows && !data.quotaGuard.frozen && (
        lvp.status === "generating" || lvp.status === "planning"
        || (lvp.status === "blocked" && (lvp.launchRetryCount ?? 0) < 6
          && /参考图|无法从服务端读取|等待参考图|发起未成功|没能发起/.test(lvp.note ?? ""))
      );
      if (
        lvp && lvpRetryable
        && lvp.segmentNodeIds.some((id) => {
          const n = data.canvas.nodes.find((x) => x.id === id);
          return n && !n.blobKey;
        })
      ) return 5000;
      return false;
    },
  });
  const server = stateQuery.data;
  // 同步失败自动恢复：只要 stateQuery 处于 error，就每 4 秒自动重拉
  // 一次，直到成功为止——不管是首屏失败还是后台同步中断，用户都不
  // 用手动点「重新加载」，画布数据也不会因为一次失败被清掉。
  const stateRefetchRef = useRef(stateQuery.refetch);
  stateRefetchRef.current = stateQuery.refetch;
  const stateIsError = stateQuery.isError;
  useEffect(() => {
    if (!stateIsError) return;
    const t = window.setInterval(() => { void stateRefetchRef.current(); }, 4000);
    return () => window.clearInterval(t);
  }, [stateIsError]);

  const [canvas, setCanvas] = useState<CanvasData>({ nodes: [], edges: [], presets: [], skills: [], background: "dots", materialCandidates: [], materialQuery: "", sessionStates: [], promptFavorites: [], quotaGuard: { autoResumeEnabled: true, autoResumeExplicit: false, autoResumeUpdatedAt: 0, frozen: false } });
  const canvasStateRef = useRef(canvas);
  const [syncTick, setSyncTick] = useState(0);
  useEffect(() => { canvasStateRef.current = canvas; }, [canvas]);
  const [projectName, setProjectName] = useState("未命名项目");
  const versionRef = useRef(0);
  const projectIdRef = useRef(0);
  const dirtyRef = useRef(false);
  const saveTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const [saveState, setSaveState] = useState<"saved" | "saving" | "error">("saved");

  const [view, setView] = useState({ x: 40, y: 20, scale: 1 });
  const [selected, setSelected] = useState<string[]>([]);
  const [hideEdges, setHideEdges] = useState(false);
  const [showMinimap, setShowMinimap] = useState(false);
  const [panel, setPanel] = useState<Panel>(null);
  // 浮动面板收起态：收起后只留一颗带面板名的小按钮，点击再展开；
  // 与关闭（panel=null）区分，关闭后小按钮一并消失。
  const [panelCollapsed, setPanelCollapsed] = useState(false);
  // 节点编辑面板的用户选择（只记当前节点）：未选择时手机默认收起、桌面默认展开。
  const [nodeEditorOverride, setNodeEditorOverride] = useState<{ id: string; open: boolean } | null>(null);
  const [contextMenu, setContextMenu] = useState<{ sx: number; sy: number; wx: number; wy: number } | null>(null);
  const [createMenu, setCreateMenu] = useState<{ sx: number; sy: number; wx: number; wy: number } | null>(null);
  const pendingInsertRef = useRef<{ x: number; y: number } | null>(null);
  const [connectMenu, setConnectMenu] = useState<{ fromId: string; sx: number; sy: number; wx: number; wy: number } | null>(null);
  const [selectedEdge, setSelectedEdge] = useState<string | null>(null);
  const [moreOpen, setMoreOpen] = useState<{ x: number; y: number } | null>(null);
  const [railTip, setRailTip] = useState<{ label: string; x: number; y: number } | null>(null);
  // 顶栏 / 底部控制条 / Agent：手机默认收起为小按钮、桌面默认展开；
  // override 为空时跟随断点默认，用户点过展开/收起后以用户选择为准。
  const [topBarOverride, setTopBarOverride] = useState<boolean | null>(null);
  const topBarOpen = topBarOverride ?? !isNarrow;
  const [bottomBarOverride, setBottomBarOverride] = useState<boolean | null>(null);
  const bottomBarOpen = bottomBarOverride ?? !isNarrow;
  const [agentOpenOverride, setAgentOpenOverride] = useState<boolean | null>(null);
  const agentOpen = agentOpenOverride ?? !isNarrow;
  const setAgentOpen = useCallback(
    (next: boolean | ((open: boolean) => boolean)) => {
      setAgentOpenOverride((cur) => {
        const current = cur ?? !isNarrow;
        return typeof next === "function" ? next(current) : next;
      });
    },
    [isNarrow],
  );
  const [notice, setNotice] = useState<string | null>(null);
  const [boxSelect, setBoxSelect] = useState<{ x1: number; y1: number; x2: number; y2: number } | null>(null);
  const [toolMode, setToolMode] = useState<"select" | "hand">("select");
  const [spaceHeld, setSpaceHeld] = useState(false);
  const [panning, setPanning] = useState(false);
  const [mergePanel, setMergePanel] = useState<{ ids: string[] } | null>(null);
  const [mergeDurations, setMergeDurations] = useState<Record<string, number>>({});
  const [refMenuOpen, setRefMenuOpen] = useState(false);
  const [snapGuide, setSnapGuide] = useState<{ x?: number; y?: number }>({});
  const clipboardRef = useRef<{ nodes: CanvasNode[]; edges: CanvasEdge[] } | null>(null);
  const importInputRef = useRef<HTMLInputElement>(null);
  const replaceTargetRef = useRef<string | null>(null);
  const refUploadTargetRef = useRef<CanvasNode | null>(null);
  const refFileInputRef = useRef<HTMLInputElement>(null);
  const canvasRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const historyRef = useRef<{ past: string[]; future: string[] }>({ past: [], future: [] });
  const [, setHistoryTick] = useState(0);

  const showNotice = useCallback((msg: string) => {
    setNotice(msg);
    setTimeout(() => setNotice(null), 4200);
  }, []);

  // 第三方异步任务轮询：画布上有生成中节点时每 8 秒推进一次 api_jobs
  // （原生生成时服务端无待办任务，返回 pending=0，无副作用）。
  const hasGeneratingNode = canvas.nodes.some((n) => n.status === "generating")
    || (server?.pendingApiJobs ?? 0) > 0;
  useEffect(() => {
    if (!hasGeneratingNode) return;
    let stopped = false;
    const tick = async () => {
      try {
        const res = await api.pollApiJobs({});
        if (!stopped && (res.completed > 0 || res.failed > 0)) {
          await queryClient.invalidateQueries({ queryKey: ["state"] });
        }
      } catch { /* 通道忙时下一轮再试 */ }
    };
    const t = window.setInterval(() => { void tick(); }, 8000);
    const first = window.setTimeout(() => { void tick(); }, 2500);
    return () => { stopped = true; window.clearInterval(t); window.clearTimeout(first); };
  }, [hasGeneratingNode, queryClient]);

  const knownIdsRef = useRef<Set<string> | null>(null);

  const fitToContent = useCallback((nodes: CanvasNode[]) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || nodes.length === 0) return;
    // 包围盒要算上节点左右连线端口的外伸（约 14px）与安全边距，否则窄屏
    // fit 后最左/右列节点的端口仍会被画布边缘裁掉、点不到；缩放下限也要
    // 足够小，否则节点 spread 很宽时 fit 不下、必然溢出。
    const minX = Math.min(...nodes.map((n) => n.x)) - 28;
    const minY = Math.min(...nodes.map((n) => n.y));
    const maxX = Math.max(...nodes.map((n) => n.x + n.w)) + 28;
    const maxY = Math.max(...nodes.map((n) => n.y + 380));
    const fitScale = Math.min(1, (rect.width - 96) / Math.max(1, maxX - minX), (rect.height - 96) / Math.max(1, maxY - minY));
    // 窄屏（手机）不把整条工作流硬压进屏幕：节点 spread 很宽时 fit 会小到
    // 6% 上下，节点与连线缩成一小团等于看不见。窄屏设 18% 下限、锚定
    // 工作流起点（最左上），其余靠平移/双指缩放看；桌面保持真 fit 全部。
    const minScale = rect.width < 700 ? 0.18 : 0.02;
    const clamped = Math.max(minScale, fitScale);
    const overflowX = (maxX - minX) * clamped > rect.width;
    setView({
      scale: clamped,
      x: overflowX ? 16 - minX * clamped : (rect.width - (maxX - minX) * clamped) / 2 - minX * clamped,
      y: Math.max(16, (rect.height - (maxY - minY) * clamped) / 2 - minY * clamped),
    });
  }, []);

  // 采用服务端状态（Agent/生成完成后），本地有未保存编辑时不覆盖；
  // 但本地编辑只是暂缓采用：保存完成后必须重试采用，否则生成完成回写会被
  // 「当时正好在编辑」永久挡住（生成中→完成的状态变化还会同时停掉轮询），
  // 表现为生成完不显示、刷新才出现。
  useEffect(() => {
    if (!server) return;
    if (server.version === versionRef.current && server.projectId === projectIdRef.current) return;
    if (dirtyRef.current) {
      const t = setTimeout(() => setSyncTick((x) => x + 1), 700);
      return () => clearTimeout(t);
    }
    {
      versionRef.current = server.version;
      projectIdRef.current = server.projectId;
      canvasStateRef.current = server.canvas;
      setCanvas(server.canvas);
      setProjectName(server.name);
      const ids = new Set(server.canvas.nodes.map((n) => n.id));
      if (knownIdsRef.current === null) {
        // 首次打开：适配全部节点到可见区域
        requestAnimationFrame(() => fitToContent(server.canvas.nodes));
        setTimeout(() => fitToContent(server.canvas.nodes), 350);
      } else {
        // Agent 新建的节点：自动定位过去，确保立刻可见
        const fresh = server.canvas.nodes.filter((n) => !knownIdsRef.current?.has(n.id));
        const first = fresh[0];
        if (first) {
          requestAnimationFrame(() => {
            const rect = canvasRef.current?.getBoundingClientRect();
            if (!rect) return;
            setView((v) => ({
              ...v,
              x: rect.width / 2 - (first.x + first.w / 2) * v.scale,
              y: rect.height / 2 - (first.y + 160) * v.scale,
            }));
            setSelected(fresh.map((n) => n.id));
          });
        }
      }
      knownIdsRef.current = ids;
    }
  }, [server, fitToContent, syncTick]);

  const scheduleSave = useCallback(
    (next: CanvasData, name: string) => {
      dirtyRef.current = true;
      setSaveState("saving");
      if (saveTimer.current) clearTimeout(saveTimer.current);
      saveTimer.current = setTimeout(async () => {
        // 这份待保存画布已被更新的本地状态（尤其是刚采用的服务端状态）取代时，
        // 绝不能再用它覆盖服务端——否则会把刚生成完成的节点 url/blobKey 冲掉。
        if (canvasStateRef.current !== next) {
          dirtyRef.current = false;
          setSaveState("saved");
          return;
        }
        try {
          const res = await api.saveCanvas({ name, version: versionRef.current, projectId: projectIdRef.current || undefined, canvas: next });
          if (res.ok) {
            versionRef.current = res.version;
            dirtyRef.current = false;
            setSaveState("saved");
          } else {
            // 版本冲突：以服务端为准重新同步
            dirtyRef.current = false;
            versionRef.current = 0;
            await queryClient.invalidateQueries({ queryKey: ["state"] });
            setSaveState("saved");
          }
        } catch {
          setSaveState("error");
          dirtyRef.current = false;
        }
      }, 600);
    },
    [queryClient],
  );

  const commit = useCallback(
    (next: CanvasData, opts?: { history?: boolean; name?: string }) => {
      if (opts?.history !== false) {
        historyRef.current.past.push(JSON.stringify(canvas));
        if (historyRef.current.past.length > 60) historyRef.current.past.shift();
        historyRef.current.future = [];
        setHistoryTick((t) => t + 1);
      }
      canvasStateRef.current = next;
      setCanvas(next);
      scheduleSave(next, opts?.name ?? projectName);
    },
    [canvas, projectName, scheduleSave],
  );

  const updateNode = useCallback(
    (id: string, patch: Partial<CanvasNode>, history = false) => {
      commit(
        { ...canvas, nodes: canvas.nodes.map((n) => (n.id === id ? { ...n, ...patch } : n)) },
        { history },
      );
    },
    [canvas, commit],
  );

  const undo = useCallback(() => {
    const prev = historyRef.current.past.pop();
    if (!prev) return;
    historyRef.current.future.push(JSON.stringify(canvas));
    const restored = JSON.parse(prev) as CanvasData;
    setCanvas(restored);
    scheduleSave(restored, projectName);
    setHistoryTick((t) => t + 1);
  }, [canvas, projectName, scheduleSave]);

  const redo = useCallback(() => {
    const next = historyRef.current.future.pop();
    if (!next) return;
    historyRef.current.past.push(JSON.stringify(canvas));
    const restored = JSON.parse(next) as CanvasData;
    setCanvas(restored);
    scheduleSave(restored, projectName);
    setHistoryTick((t) => t + 1);
  }, [canvas, projectName, scheduleSave]);

  const screenToWorld = useCallback(
    (sx: number, sy: number) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      const cx = rect ? sx - rect.left : sx;
      const cy = rect ? sy - rect.top : sy;
      return { x: (cx - view.x) / view.scale, y: (cy - view.y) / view.scale };
    },
    [view],
  );

  const centerWorld = useCallback(() => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return { x: 200, y: 160 };
    return screenToWorld(rect.left + rect.width / 2, rect.top + rect.height / 2);
  }, [screenToWorld]);

  // 右键菜单与双击菜单共用的打开逻辑：同时记录屏幕坐标（菜单定位）与换算后的画布坐标（节点落点）
  const openCreateMenu = useCallback(
    (clientX: number, clientY: number) => {
      const w = screenToWorld(clientX, clientY);
      return { sx: clientX, sy: clientY, wx: w.x, wy: w.y };
    },
    [screenToWorld],
  );

  const addNode = useCallback(
    (type: NodeType, at?: { x: number; y: number }, patch?: Partial<CanvasNode>) => {
      const pos = at ?? centerWorld();
      const count = canvas.nodes.filter((n) => n.type === type).length;
      const node: CanvasNode = {
        id: uid("n"),
        type,
        x: Math.round(pos.x - NODE_META[type].w / 2 + (count % 5) * 28),
        y: Math.round(pos.y - 90 + (count % 5) * 28),
        w: NODE_META[type].w,
        title: `${NODE_META[type].label}${count + 1}`,
        text: "",
        prompt: "",
        status: "idle",
        ratio: "landscape",
        camera: "无",
        duration: patch?.blobKey ? undefined : 30,
        color: "#facc15",
        clips: [],
        ...patch,
      };
      knownIdsRef.current?.add(node.id);
      commit({ ...canvas, nodes: [...canvas.nodes, node] });
      setSelected([node.id]);
      return node;
    },
    [canvas, centerWorld, commit],
  );

  // 从「新建节点」菜单建节点：精确落在菜单打开时的画布坐标（覆盖 addNode 的级联偏移），
  // 建后自动选中并聚焦节点内的编辑框，等于打开它的生成/编辑面板
  const createNodeAtPoint = useCallback(
    (type: NodeType, at: { x: number; y: number }) => {
      const node = addNode(type, at, {
        x: Math.round(at.x - NODE_META[type].w / 2),
        y: Math.round(at.y - 90),
      });
      // 明确新建 = 马上要编辑：手机上也直接展开编辑面板并聚焦输入框
      setNodeEditorOverride({ id: node.id, open: true });
      setTimeout(() => {
        const el = document.querySelector<HTMLTextAreaElement>(`[data-node-id="${node.id}"] textarea`)
          ?? document.querySelector<HTMLInputElement>(`[data-node-id="${node.id}"] input`);
        el?.focus();
      }, 80);
      return node;
    },
    [addNode],
  );


  const addNodesBatch = useCallback(
    (specs: { type: NodeType; at: { x: number; y: number }; patch?: Partial<CanvasNode> }[]) => {
      const nodes: CanvasNode[] = specs.map((spec, i) => {
        const count = canvas.nodes.filter((n) => n.type === spec.type).length + i;
        return {
          id: uid("n"),
          type: spec.type,
          x: Math.round(spec.at.x - NODE_META[spec.type].w / 2),
          y: Math.round(spec.at.y - 90),
          w: NODE_META[spec.type].w,
          title: `${NODE_META[spec.type].label}${count + 1}`,
          text: "",
          prompt: "",
          status: "idle",
          ratio: "landscape",
          camera: "无",
          // 上传/插入的已有媒体不虚标时长（实际时长以播放器为准）；
          // 新建生成型视频节点默认 30 秒单段。
          duration: spec.patch?.blobKey ? undefined : 30,
          color: "#facc15",
          clips: [],
          ...spec.patch,
        };
      });
      for (const n of nodes) knownIdsRef.current?.add(n.id);
      commit({ ...canvas, nodes: [...canvas.nodes, ...nodes] });
      setSelected(nodes.map((n) => n.id));
      return nodes;
    },
    [canvas, commit],
  );

  const createDownstream = useCallback(
    (fromId: string, type: NodeType, at: { x: number; y: number }, patch?: Partial<CanvasNode>) => {
      const count = canvas.nodes.filter((n) => n.type === type).length;
      const node: CanvasNode = {
        id: uid("n"),
        type,
        x: Math.round(at.x),
        y: Math.round(at.y),
        w: NODE_META[type].w,
        title: patch?.title ?? `${NODE_META[type].label}${count + 1}`,
        text: "",
        prompt: "",
        status: "idle",
        ratio: "landscape",
        camera: "无",
        duration: 30,
        color: "#facc15",
        clips: [],
        ...patch,
      };
      knownIdsRef.current?.add(node.id);
      commit({
        ...canvas,
        nodes: [...canvas.nodes, node],
        edges: [...canvas.edges, { id: uid("e"), from: fromId, to: node.id }],
      });
      setSelected([node.id]);
      setConnectMenu(null);
      setNodeEditorOverride({ id: node.id, open: true });
      setTimeout(() => {
        document.querySelector<HTMLTextAreaElement>(`[data-node-id="${node.id}"] textarea`)?.focus();
      }, 80);
      return node;
    },
    [canvas, commit],
  );

  const extractFrameDownstream = useCallback(
    async (source: CanvasNode, at: { x: number; y: number }) => {
      if (!source.url && !source.blobKey) { showNotice("视频还没有画面可抽帧"); return; }
      try {
        const video = document.createElement("video");
        // 直连地址在生产 WebView 媒体管线里加载不了，抽帧同样走分块通道。
        video.src = source.blobKey
          ? await loadMediaObjectUrl(source.blobKey, source.contentType ?? "video/mp4")
          : (source.url as string);
        video.muted = true;
        video.playsInline = true;
        await new Promise<void>((resolve, reject) => {
          video.onloadeddata = () => resolve();
          video.onerror = () => reject(new Error("视频加载失败"));
        });
        video.currentTime = Math.min(0.5, (video.duration || 1) / 2);
        await new Promise<void>((resolve) => { video.onseeked = () => resolve(); });
        const c = document.createElement("canvas");
        c.width = video.videoWidth || 1280;
        c.height = video.videoHeight || 720;
        const g = c.getContext("2d");
        if (!g) throw new Error("抽帧失败");
        g.drawImage(video, 0, 0, c.width, c.height);
        const res = await api.uploadAsset({
          dataBase64: c.toDataURL("image/png").split(",")[1] ?? "",
          mimeType: "image/png",
          filename: `${source.title}-抽帧.png`,
        });
        if (!res.ok || !res.kind) throw new Error(res.error ?? "抽帧保存失败");
        createDownstream(source.id, "image", at, {
          title: `${source.title} 抽帧`,
          blobKey: res.blobKey,
          url: res.url,
          contentType: res.contentType,
          prompt: source.prompt,
        });
        showNotice("已抽帧生成图片节点并连线");
      } catch (e) {
        showNotice(e instanceof Error ? e.message : "抽帧失败");
      }
    },
    [createDownstream, showNotice],
  );

  const deleteNodes = useCallback(
    (ids: string[]) => {
      commit({
        ...canvas,
        nodes: canvas.nodes.filter((n) => !ids.includes(n.id)),
        edges: canvas.edges.filter((e) => !ids.includes(e.from) && !ids.includes(e.to)),
      });
      setSelected([]);
    },
    [canvas, commit],
  );

  const duplicateNodes = useCallback(
    (ids: string[]) => {
      const copies: CanvasNode[] = [];
      for (const id of ids) {
        const src = canvas.nodes.find((n) => n.id === id);
        if (src) copies.push({ ...src, id: uid("n"), x: src.x + 36, y: src.y + 36, title: `${src.title} 副本`, status: "idle" });
      }
      if (copies.length) {
        commit({ ...canvas, nodes: [...canvas.nodes, ...copies] });
        setSelected(copies.map((c) => c.id));
      }
    },
    [canvas, commit],
  );

  const copySelected = useCallback(() => {
    const nodes = canvas.nodes.filter((n) => selected.includes(n.id));
    if (!nodes.length) return;
    clipboardRef.current = {
      nodes: JSON.parse(JSON.stringify(nodes)) as CanvasNode[],
      edges: canvas.edges.filter((e) => selected.includes(e.from) && selected.includes(e.to)),
    };
    showNotice(`已复制 ${nodes.length} 个节点`);
  }, [canvas, selected, showNotice]);

  const pasteClipboard = useCallback(() => {
    const clip = clipboardRef.current;
    if (!clip?.nodes.length) return;
    const idMap = new Map<string, string>();
    const nodes = clip.nodes.map((n) => {
      const id = uid("n");
      idMap.set(n.id, id);
      knownIdsRef.current?.add(id);
      return { ...n, id, x: n.x + 44, y: n.y + 44, status: "idle" as const };
    });
    const edges = clip.edges
      .map((e) => ({ id: uid("e"), from: idMap.get(e.from) ?? "", to: idMap.get(e.to) ?? "" }))
      .filter((e) => e.from && e.to);
    commit({ ...canvas, nodes: [...canvas.nodes, ...nodes], edges: [...canvas.edges, ...edges] });
    setSelected(nodes.map((n) => n.id));
  }, [canvas, commit]);

  const arrange = useCallback(() => {
    if (!canvas.nodes.length) return;
    const positions = layoutCanvasByEdges(canvas.nodes, canvas.edges);
    const nextNodes = canvas.nodes.map((n) => {
      const p = positions.get(n.id);
      return p ? { ...n, x: p.x, y: p.y } : n;
    });
    commit({ ...canvas, nodes: nextNodes });
    // 整理后 fit view：用估算高度算真实包围盒，缩放/平移到看全画布
    const rect = canvasRef.current?.getBoundingClientRect();
    if (rect) {
      const minX = Math.min(...nextNodes.map((n) => n.x)) - 28;
      const minY = Math.min(...nextNodes.map((n) => n.y));
      const maxX = Math.max(...nextNodes.map((n) => n.x + n.w)) + 28;
      const maxY = Math.max(...nextNodes.map((n) => n.y + estimateNodeHeight(n)));
      // 与 fitToContent 同口径：窄屏不压到看不见（18% 下限、锚定起点）
      const scale = Math.max(rect.width < 700 ? 0.18 : 0.02, Math.min(1, (rect.width - 96) / Math.max(1, maxX - minX), (rect.height - 96) / Math.max(1, maxY - minY)));
      setView({
        scale,
        x: (maxX - minX) * scale > rect.width ? 16 - minX * scale : (rect.width - (maxX - minX) * scale) / 2 - minX * scale,
        y: Math.max(12, (rect.height - (maxY - minY) * scale) / 2 - minY * scale),
      });
    }
    showNotice("已按连线关系从左到右整理（Ctrl+Z 可撤销）");
  }, [canvas, commit, showNotice]);

  const locateNode = useCallback(
    (node: CanvasNode) => {
      const rect = canvasRef.current?.getBoundingClientRect();
      if (!rect) return;
      setView((v) => ({
        ...v,
        x: rect.width / 2 - (node.x + node.w / 2) * v.scale,
        y: rect.height / 2 - (node.y + 140) * v.scale,
      }));
      setSelected([node.id]);
      setPanel(null);
    },
    [],
  );

  // ---- 框选多选：对齐 / 等距分布（可撤销） ----
  const nodeHeightOf = useCallback((node: CanvasNode) => {
    const el = document.querySelector<HTMLElement>(`[data-node-id="${node.id}"]`);
    return el?.offsetHeight ?? estimateNodeHeight(node);
  }, []);
  const alignSelected = useCallback((mode: "left" | "centerX" | "right" | "top" | "centerY" | "bottom") => {
    const sel = canvas.nodes.filter((n) => selected.includes(n.id));
    if (sel.length < 2) return;
    const minX = Math.min(...sel.map((n) => n.x));
    const maxX = Math.max(...sel.map((n) => n.x + n.w));
    const minY = Math.min(...sel.map((n) => n.y));
    const maxY = Math.max(...sel.map((n) => n.y + nodeHeightOf(n)));
    const pos = new Map<string, { x: number; y: number }>();
    for (const n of sel) {
      const h = nodeHeightOf(n);
      pos.set(n.id, {
        x: mode === "left" ? minX : mode === "right" ? maxX - n.w : mode === "centerX" ? Math.round((minX + maxX) / 2 - n.w / 2) : n.x,
        y: mode === "top" ? minY : mode === "bottom" ? maxY - h : mode === "centerY" ? Math.round((minY + maxY) / 2 - h / 2) : n.y,
      });
    }
    commit({ ...canvas, nodes: canvas.nodes.map((n) => (pos.has(n.id) ? { ...n, ...pos.get(n.id) } : n)) });
    showNotice(`已对齐 ${sel.length} 个节点（Ctrl+Z 可撤销）`);
  }, [canvas, commit, nodeHeightOf, selected, showNotice]);
  const distributeSelected = useCallback((axis: "x" | "y") => {
    const sel = canvas.nodes.filter((n) => selected.includes(n.id));
    if (sel.length < 3) { showNotice("等距分布需要至少选中 3 个节点"); return; }
    const sorted = [...sel].sort((a, b) => (axis === "x" ? a.x - b.x : a.y - b.y));
    const sizeOf = (n: CanvasNode) => (axis === "x" ? n.w : nodeHeightOf(n));
    const startOf = (n: CanvasNode) => (axis === "x" ? n.x : n.y);
    const first = sorted[0]; const last = sorted[sorted.length - 1];
    if (!first || !last) return;
    const span = startOf(last) + sizeOf(last) - startOf(first);
    const totalSize = sorted.reduce((sum, n) => sum + sizeOf(n), 0);
    const gap = (span - totalSize) / (sorted.length - 1);
    const pos = new Map<string, { x: number; y: number }>();
    let cursor = startOf(first);
    for (const n of sorted) {
      pos.set(n.id, axis === "x" ? { x: Math.round(cursor), y: n.y } : { x: n.x, y: Math.round(cursor) });
      cursor += sizeOf(n) + gap;
    }
    commit({ ...canvas, nodes: canvas.nodes.map((n) => (pos.has(n.id) ? { ...n, ...pos.get(n.id) } : n)) });
    showNotice(`已等距分布 ${sel.length} 个节点（Ctrl+Z 可撤销）`);
  }, [canvas, commit, nodeHeightOf, selected, showNotice]);

  // ---- 提示词收藏 ----
  const addPromptFavorite = useCallback((title: string, prompt: string, tag?: string) => {
    const text = prompt.trim();
    if (!text) { showNotice("提示词为空，先写点内容再收藏"); return; }
    if ((canvas.promptFavorites ?? []).some((f) => f.prompt === text)) {
      showNotice("这条提示词已经在收藏里了");
      return;
    }
    const fav: PromptFavorite = {
      id: uid("fav"), title: (title.trim() || text.slice(0, 24)).slice(0, 80),
      prompt: text.slice(0, 4000), tag, createdAt: Date.now(),
    };
    commit({ ...canvas, promptFavorites: [fav, ...(canvas.promptFavorites ?? [])].slice(0, 100) });
    showNotice(`已收藏提示词「${fav.title}」，在提示词库里可一键套用到节点或 Agent`);
  }, [canvas, commit, showNotice]);
  const insertPromptToAgent = useCallback((prompt: string) => {
    setAgentDraft({ text: prompt, nonce: Date.now() });
    setAgentOpen(true);
    setPanel(null);
    showNotice("提示词已填入 Agent 输入框，确认后发送");
  }, [showNotice]);

  // ---- 版本回退 / 分镜调序（服务端为准） ----
  const restoreVersion = useCallback(async (nodeId: string, versionId: string) => {
    setRestoringVersion(true);
    try {
      const res = await api.restoreNodeVersion({ nodeId, versionId });
      showNotice(res.ok ? (res.message ?? "已回退到历史版本") : (res.error ?? "回退失败"));
      versionRef.current = 0;
      dirtyRef.current = false;
      await queryClient.invalidateQueries({ queryKey: ["state"] });
    } catch (e) {
      showNotice(e instanceof Error ? e.message : "回退失败");
    } finally {
      setRestoringVersion(false);
    }
  }, [queryClient, showNotice]);
  const reorderSegments = useCallback(async (ids: string[]) => {
    const prev = canvas.longVideoProject;
    if (!prev) return;
    // 乐观更新本地顺序，服务端确认后以 getState 为准；失败自动回滚刷新
    setCanvas((c) => (c.longVideoProject
      ? { ...c, longVideoProject: { ...c.longVideoProject, segmentNodeIds: ids } }
      : c));
    setReordering(true);
    try {
      const res = await api.reorderSegments({ segmentNodeIds: ids });
      showNotice(res.ok ? (res.message ?? "分镜顺序已更新") : (res.error ?? "调序失败"));
    } catch (e) {
      showNotice(e instanceof Error ? e.message : "调序失败");
    } finally {
      setReordering(false);
      versionRef.current = 0;
      dirtyRef.current = false;
      await queryClient.invalidateQueries({ queryKey: ["state"] });
    }
  }, [canvas.longVideoProject, queryClient, showNotice]);

  // ---- 素材拖拽入画布 ----
  const insertAssetAt = useCallback((node: CanvasNode, pos: { x: number; y: number }) => {
    addNode(node.type, pos, {
      x: Math.round(pos.x - NODE_META[node.type].w / 2),
      y: Math.round(pos.y - 90),
      title: node.title, blobKey: node.blobKey, url: node.url,
      posterBlobKey: node.posterBlobKey, posterUrl: node.posterUrl,
      contentType: node.contentType, prompt: node.prompt, text: node.text,
      duration: node.duration, ratio: node.ratio,
      sourceUrl: node.sourceUrl, sourceLabel: node.sourceLabel,
    });
    showNotice(`素材《${node.title}》已拖入画布`);
  }, [addNode, showNotice]);
  const insertCandidateAt = useCallback((candidate: MaterialCandidate, pos: { x: number; y: number }) => {
    const type: NodeType = candidate.kind;
    const node: CanvasNode = {
      id: uid("n"), type,
      x: Math.round(pos.x - NODE_META[type].w / 2),
      y: Math.round(pos.y - 90),
      w: NODE_META[type].w,
      title: candidate.title, blobKey: candidate.blobKey, url: candidate.url,
      contentType: candidate.contentType, prompt: candidate.prompt, text: candidate.text ?? "",
      sourceUrl: candidate.sourceUrl, sourceLabel: candidate.sourceLabel,
      status: "idle", ratio: "landscape", camera: "无", clips: [],
    };
    knownIdsRef.current?.add(node.id);
    // 节点与候选已插入标记同一次 commit 保存，避免防抖保存被后续状态取代
    commit({
      ...canvas,
      nodes: [...canvas.nodes, node],
      materialCandidates: canvas.materialCandidates.map((x) => (x.id === candidate.id ? { ...x, insertedNodeId: node.id } : x)),
    });
    setSelected([node.id]);
    showNotice(`素材《${candidate.title}》已拖入画布`);
  }, [canvas, commit, showNotice]);

  // ---- 上传 ----
  const uploadFiles = useCallback(
    async (files: FileList | File[], at?: { x: number; y: number }, replaceNodeId?: string) => {
      const list = Array.from(files);
      const specs: { type: NodeType; at: { x: number; y: number }; patch?: Partial<CanvasNode> }[] = [];
      let offset = 0;
      for (const file of list) {
        if (file.size > 18 * 1024 * 1024) {
          showNotice(`「${file.name}」超过 18MB，已跳过`);
          continue;
        }
        try {
          const dataBase64 = await fileToBase64(file);
          const res = await api.uploadAsset({ dataBase64, mimeType: file.type, filename: file.name });
          if (!res.ok || !res.kind) {
            showNotice(res.error ?? "上传失败");
            continue;
          }
          if (replaceNodeId) {
            const target = canvas.nodes.find((n) => n.id === replaceNodeId);
            if (target && target.type !== res.kind) {
              showNotice(`该节点是${NODE_META[target.type].label}节点，请上传${NODE_META[target.type].label}文件`);
              continue;
            }
            // 上传替换同样入版本历史：旧产物可回退，不被覆盖丢失
            const oldVersions = target?.versions ?? [];
            const versions = target?.blobKey && oldVersions[oldVersions.length - 1]?.blobKey !== target.blobKey
              ? [...oldVersions, {
                  id: uid("v"), at: Date.now(),
                  kind: (target.type === "video" ? "video" : target.type === "audio" ? "audio" : "image") as CanvasNodeVersion["kind"],
                  blobKey: target.blobKey, url: target.url,
                  posterBlobKey: target.posterBlobKey, posterUrl: target.posterUrl,
                  contentType: target.contentType, prompt: target.prompt,
                  source: "上传替换前版本",
                }].slice(-20)
              : oldVersions;
            updateNode(replaceNodeId, {
              blobKey: res.blobKey, url: res.url, contentType: res.contentType,
              posterBlobKey: undefined, posterUrl: undefined,
              status: "idle", error: undefined, genStage: "done", genStageAt: Date.now(),
              versions: versions.length ? versions : undefined,
            });
            showNotice("已替换该节点的素材");
            return;
          }
          const pos = at ?? centerWorld();
          specs.push({
            type: res.kind,
            at: { x: pos.x + offset, y: pos.y + offset },
            patch: {
              title: file.name.replace(/\.[^.]+$/, "").slice(0, 40) || NODE_META[res.kind].label,
              blobKey: res.blobKey,
              url: res.url,
              contentType: res.contentType,
            },
          });
          offset += 40;
        } catch (e) {
          showNotice(e instanceof Error ? e.message : "上传失败");
        }
      }
      if (specs.length) {
        addNodesBatch(specs);
        if (specs.length > 1) showNotice(`已上传 ${specs.length} 个素材节点`);
      }
    },
    [addNodesBatch, canvas.nodes, centerWorld, showNotice, updateNode],
  );

  // 生成面板「+ 添加参考图」：上传图片 → 在目标节点左侧生成图片节点并连线进来，
  // 只作参考图传入，不自动设为首帧（首帧只能由用户在面板下拉里手动选）。
  const addReferenceFromFile = useCallback(
    async (file: File, target: CanvasNode) => {
      if (file.size > 18 * 1024 * 1024) {
        showNotice(`「${file.name}」超过 18MB，已跳过`);
        return;
      }
      try {
        const dataBase64 = await fileToBase64(file);
        const res = await api.uploadAsset({ dataBase64, mimeType: file.type, filename: file.name });
        if (!res.ok || !res.kind) {
          showNotice(res.error ?? "参考图上传失败");
          return;
        }
        if (res.kind !== "image") {
          showNotice("参考素材请选择图片文件");
          return;
        }
        const node: CanvasNode = {
          id: uid("n"),
          type: "image",
          x: Math.round(target.x - NODE_META.image.w - 80),
          y: Math.round(target.y),
          w: NODE_META.image.w,
          title: file.name.replace(/\.[^.]+$/, "").slice(0, 40) || "参考图",
          text: "",
          prompt: "",
          status: "idle",
          ratio: "landscape",
          camera: "无",
          color: "#facc15",
          clips: [],
          blobKey: res.blobKey,
          url: res.url,
          contentType: res.contentType,
        };
        knownIdsRef.current?.add(node.id);
        commit({
          ...canvas,
          nodes: [...canvas.nodes, node],
          edges: [...canvas.edges, { id: uid("e"), from: node.id, to: target.id }],
        });
        showNotice("参考图已添加并连线到该节点（只作参考图，不会自动设为首帧）");
      } catch (e) {
        showNotice(e instanceof Error ? e.message : "参考图上传失败");
      }
    },
    [canvas, commit, showNotice, updateNode],
  );

  // 立即把指定画布状态保存到服务端（等待防抖保存来不及时用，如关键帧节点要先落库才能被生成接口引用）
  const flushSave = useCallback(
    async (next: CanvasData) => {
      if (saveTimer.current) clearTimeout(saveTimer.current);
      const res = await api.saveCanvas({ name: projectName, version: versionRef.current, projectId: projectIdRef.current || undefined, canvas: next });
      if (res.ok) {
        versionRef.current = res.version;
        dirtyRef.current = false;
        setSaveState("saved");
      } else {
        versionRef.current = 0;
        dirtyRef.current = false;
        await queryClient.invalidateQueries({ queryKey: ["state"] });
        throw new Error("画布刚被更新，本次生成已取消，请重试");
      }
    },
    [projectName, queryClient],
  );

  // 参考行移除素材时同步清掉提示词里的 @ 标签（@ 只能引用已连线节点，不再有选中自动连线）
  const removeRefFromNode = useCallback(
    (targetId: string, refNodeId: string, label: string) => {
      const nextEdges = canvas.edges.filter((e) => !(e.from === refNodeId && e.to === targetId));
      const nodes = canvas.nodes.map((n) => {
        if (n.id !== targetId) return n;
        const prompt = (n.prompt ?? "").replace(new RegExp(`@${label}\\s?`, "g"), "").replace(/\s{2,}/g, " ").trim();
        return {
          ...n,
          prompt,
          refFirst: n.refFirst === refNodeId ? undefined : n.refFirst,
          refLast: n.refLast === refNodeId ? undefined : n.refLast,
        };
      });
      commit({ ...canvas, nodes, edges: nextEdges });
      showNotice(`已移除参考并同步清掉提示词里的 @${label}`);
    },
    [canvas, commit, showNotice],
  );

  // 抽取视频关键帧并落成图片节点（供 @视频 引用作参考图）：返回新节点与更新后的画布
  const extractKeyframeForMention = useCallback(
    async (videoNode: CanvasNode, target: CanvasNode, base: CanvasData, yOffset: number) => {
      if (!videoNode.url && !videoNode.blobKey) throw new Error(`《${videoNode.title}》还没有视频可抽帧`);
      const video = document.createElement("video");
      // 同抽帧：走分块通道取本地 object URL，不用直连地址。
      video.src = videoNode.blobKey
        ? await loadMediaObjectUrl(videoNode.blobKey, videoNode.contentType ?? "video/mp4")
        : (videoNode.url as string);
      video.muted = true;
      video.playsInline = true;
      await new Promise<void>((resolve, reject) => {
        video.onloadeddata = () => resolve();
        video.onerror = () => reject(new Error(`《${videoNode.title}》加载失败，无法抽关键帧`));
      });
      video.currentTime = Math.min(0.6, (video.duration || 1) / 2);
      await new Promise<void>((resolve) => { video.onseeked = () => resolve(); });
      const scale = Math.min(1, 1280 / Math.max(video.videoWidth || 1280, 1));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round((video.videoWidth || 1280) * scale));
      c.height = Math.max(1, Math.round((video.videoHeight || 720) * scale));
      const g = c.getContext("2d");
      if (!g) throw new Error("关键帧抽取失败");
      g.drawImage(video, 0, 0, c.width, c.height);
      const res = await api.uploadAsset({
        dataBase64: c.toDataURL("image/jpeg", 0.85).split(",")[1] ?? "",
        mimeType: "image/jpeg",
        filename: `${videoNode.title}-关键帧.jpg`,
      });
      if (!res.ok || !res.kind) throw new Error(res.error ?? "关键帧保存失败");
      const imgNode: CanvasNode = {
        id: uid("n"),
        type: "image",
        x: Math.round(target.x - NODE_META.image.w - 90),
        y: Math.round(target.y + yOffset),
        w: NODE_META.image.w,
        title: `${videoNode.title} 关键帧`.slice(0, 40),
        text: "",
        prompt: "",
        status: "idle",
        ratio: "landscape",
        camera: "无",
        color: "#facc15",
        clips: [],
        blobKey: res.blobKey,
        url: res.url,
        contentType: res.contentType,
      };
      knownIdsRef.current?.add(imgNode.id);
      const next: CanvasData = {
        ...base,
        nodes: [...base.nodes, imgNode],
        edges: [...base.edges, { id: uid("e"), from: imgNode.id, to: target.id }],
      };
      return { imgNode, next };
    },
    [],
  );

  // ---- 生成动作 ----
  const generateImage = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const prompt = (node.prompt ?? "").trim();
      if (!prompt) throw new Error("先在节点里写生图提示词");
      // @ 引用映射：被 @ 到的图片按编号作参考图（服务端视觉分析后并入提示词）；
      // @视频 先抽关键帧落成图片节点再作参考图；@文本 内容拼入；@音频 仅文字说明。
      const seq = buildMentionRefs(node, canvas.nodes, canvas.edges);
      const byLabel = new Map(seq.map((r) => [r.label, r]));
      const tokens = parseMentionTokens(prompt);
      const valid = tokens.filter((t) => byLabel.has(t.label));
      const stale = tokens.filter((t) => !byLabel.has(t.label));
      if (stale.length) showNotice(`提示词里的 ${stale.map((t) => `@${t.label}`).join("、")} 已失效（素材未连入），本次生成将忽略`);
      let working = canvas;
      const keyframeByVideoId = new Map<string, CanvasNode>();
      for (const t of valid.filter((x) => x.kind === "video")) {
        const ref = byLabel.get(t.label);
        if (!ref || keyframeByVideoId.has(ref.node.id)) continue;
        const made = await extractKeyframeForMention(ref.node, node, working, keyframeByVideoId.size * 300);
        keyframeByVideoId.set(ref.node.id, made.imgNode);
        working = made.next;
      }
      const hasKeyframes = working !== canvas;
      if (hasKeyframes) {
        // 状态更新并入同一份画布一起提交，避免用旧闭包画布覆盖刚建的关键帧节点
        working = { ...working, nodes: working.nodes.map((n) => (n.id === node.id ? { ...n, status: "generating" as const, error: undefined, genStage: "image" as const, genStageAt: Date.now(), genStartedAt: Date.now(), autoRetryCount: 0, autoRetryNote: undefined } : n)) };
        commit(working, { history: false });
        await flushSave(working);
      }
      const refImages: { nodeId: string; title: string; label: string; dataBase64: string }[] = [];
      const appendix: string[] = [];
      const seenImg = new Set<string>();
      for (const t of valid) {
        const ref = byLabel.get(t.label);
        if (!ref) continue;
        if (ref.kind === "image" && !seenImg.has(ref.node.id)) {
          seenImg.add(ref.node.id);
          refImages.push({ nodeId: ref.node.id, title: ref.node.title, label: ref.label, dataBase64: (await refPayloadForNode(ref.node)).dataBase64 });
        } else if (ref.kind === "video") {
          const kf = keyframeByVideoId.get(ref.node.id);
          if (kf && !seenImg.has(kf.id)) {
            seenImg.add(kf.id);
            refImages.push({ nodeId: kf.id, title: kf.title, label: t.label, dataBase64: (await refPayloadForNode(kf)).dataBase64 });
            appendix.push(`@${t.label}《${ref.node.title}》以关键帧图《${kf.title}》作参考（动作模仿为提示词约束）`);
          }
        } else if (ref.kind === "text") {
          appendix.push(`参考文本 @${t.label}《${ref.node.title}》：${(ref.node.text || ref.node.prompt || "").slice(0, 500)}`);
        } else if (ref.kind === "audio") {
          appendix.push(`@音频${t.index}《${ref.node.title}》仅作文字说明参考${ref.node.text ? `：${ref.node.text.slice(0, 200)}` : "（无文字说明）"}；不支持音频输入`);
        }
      }
      if (!hasKeyframes) updateNode(node.id, { status: "generating", error: undefined, genStage: "image" as const, genStageAt: Date.now(), genStartedAt: Date.now(), autoRetryCount: 0, autoRetryNote: undefined });
      const fullPrompt = [prompt, ...appendix].filter(Boolean).join("\n") + cameraPromptSuffix(node);
      const res = await api.generateImage({
        nodeId: node.id,
        prompt: fullPrompt.slice(0, 4000),
        promptDisplay: prompt,
        orientation: node.ratio ?? "landscape",
        refImages: refImages.slice(0, 4),
        providerId: node.providerId,
        providerModel: node.providerModel,
      });
      if (!res.ok) throw new Error(res.error ?? "生图失败");
      return res;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["state"] }),
    onError: (e) => {
      showNotice(e instanceof Error ? e.message : "生图失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const requestVideo = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const prompt = (node.prompt ?? "").trim();
      if (!prompt) throw new Error("先在节点里写视频提示词");
      // @ 引用映射：提示词里出现 @ 标签时，参考图严格按引用序列编号传入，
      // 并在发给模型的提示词里写明「参考图K = @标签《标题》」对应关系；
      // @视频 先抽关键帧落成图片节点作参考图；@音频 仅文字说明；@文本 内容拼入。
      const seq = buildMentionRefs(node, canvas.nodes, canvas.edges);
      const byLabel = new Map(seq.map((r) => [r.label, r]));
      const tokens = parseMentionTokens(prompt);
      const valid = tokens.filter((t) => byLabel.has(t.label));
      const stale = tokens.filter((t) => !byLabel.has(t.label));
      if (stale.length) showNotice(`提示词里的 ${stale.map((t) => `@${t.label}`).join("、")} 已失效（素材未连入），本次生成将忽略`);
      const hasMentions = valid.length > 0;

      let working = canvas;
      const keyframeByVideoId = new Map<string, CanvasNode>();
      for (const t of valid.filter((x) => x.kind === "video")) {
        const ref = byLabel.get(t.label);
        if (!ref || keyframeByVideoId.has(ref.node.id)) continue;
        const made = await extractKeyframeForMention(ref.node, node, working, keyframeByVideoId.size * 300);
        keyframeByVideoId.set(ref.node.id, made.imgNode);
        working = made.next;
      }
      const hasKeyframes = working !== canvas;
      if (hasKeyframes) {
        working = { ...working, nodes: working.nodes.map((n) => (n.id === node.id ? { ...n, status: "generating" as const, error: undefined, genStage: "video" as const, genStageAt: Date.now(), genStartedAt: Date.now(), autoRetryCount: 0, autoRetryNote: undefined } : n)) };
        commit(working, { history: false });
        await flushSave(working);
      } else {
        updateNode(node.id, { status: "generating", error: undefined, genStage: "video" as const, genStageAt: Date.now(), genStartedAt: Date.now(), autoRetryCount: 0, autoRetryNote: undefined });
      }
      const workNodes = working.nodes;
      const workEdges = working.edges;

      const toRef = async (n?: CanvasNode) => {
        if (!n?.url) return undefined;
        return refPayloadForNode(n);
      };

      let firstNode: CanvasNode | undefined;
      let lastNode: CanvasNode | undefined;
      let extraRefNodes: CanvasNode[] = [];
      let finalPrompt = prompt;
      if (hasMentions) {
        // 传入顺序 = 引用序列中的图片顺序，全部只作参考图传入；只有用户在
        // 面板下拉里手动选定的首帧/尾帧才分别占用首帧/尾帧槽位，关键帧随后
        const seqImages = seq.filter((r) => r.kind === "image").map((r) => r.node);
        const labelOfImage = new Map(seq.filter((r) => r.kind === "image").map((r) => [r.node.id, r.label]));
        firstNode = node.refFirst ? seqImages.find((n) => n.id === node.refFirst) : undefined;
        const lastRef = node.refLast ? seqImages.find((n) => n.id === node.refLast) : undefined;
        lastNode = lastRef && lastRef.id !== firstNode?.id ? lastRef : undefined;
        extraRefNodes = seqImages.filter((n) => n.id !== firstNode?.id && n.id !== lastNode?.id);
        const keyframes = [...keyframeByVideoId.values()];
        extraRefNodes = [...extraRefNodes, ...keyframes].slice(0, 4);
        // 对应关系按实际传入顺序编号：手动选定的首帧排第一、尾帧排最后，其余按引用顺序依次编号
        const passList: { n: CanvasNode; note: string }[] = [];
        if (firstNode) passList.push({ n: firstNode, note: `@${labelOfImage.get(firstNode.id) ?? ""}《${firstNode.title}》` });
        for (const n of extraRefNodes) {
          const kfVideo = [...keyframeByVideoId.entries()].find(([, kf]) => kf.id === n.id);
          if (kfVideo) {
            const vRef = seq.find((r) => r.node.id === kfVideo[0]);
            passList.push({ n, note: `@${vRef?.label ?? "视频"}《${vRef?.node.title ?? ""}》的关键帧（动作模仿为提示词约束，原生生成不能直接读取视频文件）` });
          } else {
            passList.push({ n, note: `@${labelOfImage.get(n.id) ?? ""}《${n.title}》` });
          }
        }
        if (lastNode) passList.push({ n: lastNode, note: `@${labelOfImage.get(lastNode.id) ?? ""}《${lastNode.title}》（尾帧）` });
        const lines = passList.map((p, i) => `参考图${i + 1} = ${p.note}`);
        const seenAux = new Set<string>();
        for (const t of valid) {
          if (t.kind !== "text" && t.kind !== "audio") continue;
          if (seenAux.has(t.label)) continue;
          seenAux.add(t.label);
          const ref = byLabel.get(t.label);
          if (!ref) continue;
          if (t.kind === "text") lines.push(`参考文本 @${t.label}《${ref.node.title}》：${(ref.node.text || ref.node.prompt || "").slice(0, 500)}`);
          else lines.push(`@${t.label}《${ref.node.title}》仅作文字说明参考${ref.node.text ? `：${ref.node.text.slice(0, 200)}` : "（该音频节点无文字说明）"}；原生生成不支持音频输入、音色克隆与对口型`);
        }
        if (lines.length) finalPrompt = `${prompt}\n\n【参考对应关系】\n${lines.join("\n")}`;
      } else {
        // 无 @ 时：连线图片全部只作参考图；只有用户在下拉里手动选定的
        // 首帧/尾帧才占用首帧/尾帧槽位，不再把连线第一张图自动当首帧
        const upstreamImages = workEdges
          .filter((e) => e.to === node.id)
          .map((e) => workNodes.find((n) => n.id === e.from))
          .filter((n): n is CanvasNode => Boolean(n && n.type === "image" && n.url));
        firstNode = workNodes.find((n) => n.id === node.refFirst && n.url);
        lastNode = workNodes.find((n) => n.id === node.refLast && n.url);
        extraRefNodes = upstreamImages
          .filter((n) => n.id !== firstNode?.id && n.id !== lastNode?.id)
          .slice(0, 4);
      }
      const refImages = [];
      for (const n of extraRefNodes) {
        const ref = await toRef(n);
        if (ref) refImages.push(ref);
      }
      // 运镜选「无」（默认）时不传任何运镜措辞：camera 传空串，服务端不注入
      // 运镜句；摄像机参数是用户单独开启的明确选择，仍照常拼入。
      const cameraBase = node.camera ?? "无";
      const cameraSuffix = node.cameraOn ? `${node.cameraBody ?? ""} ${node.lens ?? ""} ${node.focal ?? ""} ${node.aperture ?? ""}`.trim() : "";
      const cameraArg = [cameraBase === "无" ? "" : cameraBase, cameraSuffix].filter(Boolean).join("，");
      const res = await api.requestVideo({
        nodeId: node.id,
        prompt: finalPrompt.slice(0, 4000),
        promptDisplay: prompt,
        camera: cameraArg,
        duration: Math.min(30, node.duration ?? 30),
        resolution: node.resolution ?? "1080p",
        refFirst: await toRef(firstNode),
        refLast: await toRef(lastNode),
        refImages,
        providerId: node.providerId,
        providerModel: node.providerModel,
      });
      if (!res.ok) throw new Error(res.error ?? "视频任务启动失败");
      return res;
    },
    onSuccess: (res) => {
      showNotice(res.genInfo ? `视频生成中：${res.genInfo}` : "视频生成中，完成后会自动出现在节点里（约需几分钟）");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e, node) => {
      updateNode(node.id, { status: "error", error: e instanceof Error ? e.message : "视频生成失败", errorAt: Date.now() });
      showNotice(e instanceof Error ? e.message : "视频生成失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const aiText = useMutation({
    mutationFn: async (args: { node: CanvasNode; mode: "expand" | "storyboard" | "polish" }) => {
      const text = (args.node.text ?? "").trim();
      if (!text) throw new Error("先在文本节点里写点内容");
      const res = await api.aiText({
        nodeId: args.node.id, mode: args.mode, text,
        providerId: args.node.providerId, providerModel: args.node.providerModel,
      });
      if (!res.ok) throw new Error(res.error ?? "AI 生成失败");
      return res;
    },
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["state"] }),
    onError: (e) => showNotice(e instanceof Error ? e.message : "AI 生成失败"),
  });

  const generateAudio = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const text = (node.text ?? "").trim();
      if (!text) throw new Error("先在音频节点写要生成的对白/旁白文本");
      updateNode(node.id, { status: "generating", error: undefined, genStage: "audio" as const, genStageAt: Date.now(), genStartedAt: Date.now(), autoRetryCount: 0, autoRetryNote: undefined });
      const res = await api.generateAudio({
        nodeId: node.id, text,
        providerId: node.providerId, providerModel: node.providerModel,
      });
      if (!res.ok) throw new Error(res.error ?? "音频生成失败");
      return res;
    },
    onSuccess: (res) => {
      showNotice(res.genInfo ?? "音频已生成到节点");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e, node) => {
      updateNode(node.id, { status: "error", error: e instanceof Error ? e.message : "音频生成失败", errorAt: Date.now() });
      showNotice(e instanceof Error ? e.message : "音频生成失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const batchGenerate = useMutation({
    mutationFn: async (node: CanvasNode) => {
      const upstream = canvas.edges.filter((e) => e.to === node.id)
        .map((e) => canvas.nodes.find((n) => n.id === e.from))
        .filter((n): n is CanvasNode => Boolean(n));
      const upstreamText = upstream
        .filter((n) => n.type === "text" || n.type === "config")
        .map((n) => n.text || n.prompt || "").filter(Boolean).join("\n");
      const upstreamImagePrompts = upstream
        .filter((n) => n.type === "image" && n.prompt)
        .map((n) => n.prompt ?? "").join("\n");
      const prompt = [upstreamText, upstreamImagePrompts, (node.prompt ?? "").trim()].filter(Boolean).join("\n").trim();
      if (!prompt && !upstream.some((n) => n.type === "image" && n.url)) {
        throw new Error("先在配置节点写提示词，或连线一个有内容的文本/图片节点");
      }
      const upstreamImages = [];
      for (const img of upstream.filter((n) => n.type === "image" && n.url).slice(0, 3)) {
        upstreamImages.push(await refPayloadForNode(img));
      }
      const res = await api.batchGenerate({
        nodeId: node.id,
        prompt: (prompt || "基于上游参考图生成同风格画面") + cameraPromptSuffix(node),
        mode: node.genMode === "text" ? "text" : "image",
        count: Math.min(4, node.count ?? 2),
        orientation: node.ratio ?? "landscape",
        upstreamImages,
        providerId: node.providerId,
        providerModel: node.providerModel,
      });
      if (!res.ok) throw new Error(res.error ?? "批量生成失败");
      return res;
    },
    onSuccess: (res) => { showNotice(res.genInfo ?? `已生成 ${res.created} 个结果节点`); queryClient.invalidateQueries({ queryKey: ["state"] }); },
    onError: (e) => showNotice(e instanceof Error ? e.message : "批量生成失败"),
  });

  // ---- 多视频合成 / 多图参考 ----
  const mergeVideos = useMutation({
    mutationFn: async (args: { nodes: CanvasNode[]; targetNodeId?: string }) => {
      const clips = [];
      let totalBytes = 0;
      for (const node of args.nodes) {
        if (!node.url) throw new Error(`《${node.title}》还没有成片，不能合成`);
        const resp = await fetch(node.url);
        if (!resp.ok) throw new Error(`读取《${node.title}》失败`);
        const blob = await resp.blob();
        totalBytes += blob.size;
        if (totalBytes > 64 * 1024 * 1024) {
          throw new Error("所选视频总大小超过 64MB，请减少片段或先下载后用剪辑软件合成");
        }
        const dataBase64 = await new Promise<string>((resolve, reject) => {
          const reader = new FileReader();
          reader.onload = () => resolve(String(reader.result ?? "").split(",")[1] ?? "");
          reader.onerror = () => reject(new Error("视频读取失败"));
          reader.readAsDataURL(blob);
        });
        clips.push({ nodeId: node.id, title: node.title, dataBase64 });
      }
      const maxX = Math.max(...args.nodes.map((n) => n.x + n.w));
      const minY = Math.min(...args.nodes.map((n) => n.y));
      const res = await api.mergeVideos({
        clips,
        at: { x: maxX + 120, y: minY },
        targetNodeId: args.targetNodeId,
      });
      if (!res.ok) throw new Error(res.error ?? "视频合成失败");
      return res;
    },
    onSuccess: (res) => {
      setMergePanel(null);
      showNotice(`合成完成：一条约 ${res.durationSec ?? "?"} 秒的视频已落到画布新节点，可直接播放/下载`);
      if (res.nodeId) setSelected([res.nodeId]);
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => {
      showNotice(e instanceof Error ? `合成失败：${e.message}` : "合成失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const selectedVideoClips = canvas.nodes
    .filter((n) => selected.includes(n.id) && n.type === "video" && n.url && n.blobKey)
    .sort((a, b) => a.x - b.x || a.y - b.y);
  const selectedImages = canvas.nodes
    .filter((n) => selected.includes(n.id) && n.type === "image" && n.url)
    .sort((a, b) => a.x - b.x || a.y - b.y);

  const createMultiRefNode = (kind: "image" | "video") => {
    const imgs = selectedImages;
    if (imgs.length < 2) return;
    setRefMenuOpen(false);
    const maxX = Math.max(...imgs.map((n) => n.x + n.w));
    const minY = Math.min(...imgs.map((n) => n.y));
    const node: CanvasNode = {
      id: uid("n"),
      type: kind === "image" ? "config" : "video",
      x: Math.round(maxX + 140),
      y: Math.round(minY),
      w: 340,
      title: kind === "image" ? `多图参考生图（${imgs.length} 张）` : `多图参考生视频（${imgs.length} 张）`,
      text: "",
      prompt: kind === "image"
        ? `参考所选 ${imgs.length} 张图片的主体与风格，生成新画面：`
        : `参考所选 ${imgs.length} 张图片的主体与场景，生成一段视频：`,
      status: "idle",
      ratio: "landscape",
      camera: "无",
      duration: 30,
      color: "#facc15",
      clips: [],
      genMode: "image",
      count: 2,
    };
    knownIdsRef.current?.add(node.id);
    commit({
      ...canvas,
      nodes: [...canvas.nodes, node],
      edges: [...canvas.edges, ...imgs.map((n) => ({ id: uid("e"), from: n.id, to: node.id }))],
    });
    setSelected([node.id]);
    showNotice(kind === "image"
      ? `已建生成配置并连入 ${imgs.length} 张参考图，补充提示词后点「批量生成」（会先视觉分析参考图）`
      : `已建视频节点并连入 ${imgs.length} 张参考图（全部作参考图，不自动设首帧），填提示词后点生成`);
  };

  // ---- 画布手势 ----
  const gestureRef = useRef<{
    kind: "pan" | "drag-node" | "connect" | "pinch" | "box" | "resize";
    startX: number; startY: number;
    viewX: number; viewY: number;
    nodeIds: string[];
    nodeStarts: Map<string, { x: number; y: number }>;
    fromId?: string;
    pinchDist?: number;
    pinchScale?: number;
    baseSelected?: string[];
    nodeHeights?: Map<string, number>;
  } | null>(null);
  const [connectLine, setConnectLine] = useState<{ fromId: string; x: number; y: number } | null>(null);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());

  const startPanGesture = (clientX: number, clientY: number) => {
    gestureRef.current = {
      kind: "pan", startX: clientX, startY: clientY,
      viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(),
    };
    setPanning(true);
  };

  // 中键平移：在画布任意位置（空白或节点上）按住鼠标中键拖动都平移画布。
  // 用捕获阶段抢在节点/端口/连线/工具条自身的 pointerdown 之前处理：
  // preventDefault 阻止浏览器中键默认行为（自动滚动圆圈、链接新标签页等），
  // stopPropagation 让中键不触发选中、拖节点、连线、播放等其它动作。
  const onMiddlePanPointerDownCapture = (e: React.PointerEvent) => {
    if (e.pointerType !== "mouse" || e.button !== 1) return;
    e.preventDefault();
    e.stopPropagation();
    setContextMenu(null);
    setCreateMenu(null);
    setConnectMenu(null);
    setSelectedEdge(null);
    setMoreOpen(null);
    startPanGesture(e.clientX, e.clientY);
  };

  const onCanvasPointerDown = (e: React.PointerEvent) => {
    if ((e.target as HTMLElement).closest("[data-node-id], [data-ui]")) return;
    // 手机上点画布空白：Agent 与节点编辑面板收起回小按钮，画布让出来操作
    if (isNarrow) {
      setAgentOpen(false);
      setNodeEditorOverride(null);
    }
    setContextMenu(null);
    setCreateMenu(null);
    setConnectMenu(null);
    setSelectedEdge(null);
    setMoreOpen(null);
    pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
    if (pointersRef.current.size === 2) {
      const pts = Array.from(pointersRef.current.values());
      const a = pts[0]; const b = pts[1];
      if (a && b) {
        gestureRef.current = {
          kind: "pinch", startX: e.clientX, startY: e.clientY,
          viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(),
          pinchDist: Math.hypot(a.x - b.x, a.y - b.y), pinchScale: view.scale,
        };
      }
      return;
    }
    // 手势分工（对标 LibTV/TapNow）：选择模式左键拖空白 = 框选多选；
    // 抓手模式 / 空格+拖动 / 中键 = 平移画布；Ctrl/⌘+拖动任意模式都框选；
    // Shift+框选 = 在已有选择上追加。
    const wantBox = e.button === 0 && !spaceHeld && (toolMode === "select" || e.ctrlKey || e.metaKey);
    if (wantBox) {
      const w = screenToWorld(e.clientX, e.clientY);
      const heights = new Map<string, number>();
      document.querySelectorAll<HTMLElement>("[data-node-id]").forEach((el) => {
        const id = el.getAttribute("data-node-id");
        if (id) heights.set(id, el.offsetHeight);
      });
      gestureRef.current = {
        kind: "box", startX: w.x, startY: w.y,
        viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(),
        baseSelected: e.shiftKey ? [...selected] : [],
        nodeHeights: heights,
      };
      setBoxSelect({ x1: w.x, y1: w.y, x2: w.x, y2: w.y });
      return;
    }
    if (e.button === 0 || e.button === 1) {
      if (e.button === 1) e.preventDefault();
      startPanGesture(e.clientX, e.clientY);
    }
  };

  const boxHitIds = useCallback((g: NonNullable<typeof gestureRef.current>, wx: number, wy: number) => {
    const minX = Math.min(g.startX, wx); const maxX = Math.max(g.startX, wx);
    const minY = Math.min(g.startY, wy); const maxY = Math.max(g.startY, wy);
    return canvas.nodes
      .filter((n) => {
        const h = g.nodeHeights?.get(n.id) ?? 300;
        return n.x + n.w > minX && n.x < maxX && n.y + h > minY && n.y < maxY;
      })
      .map((n) => n.id);
  }, [canvas.nodes]);

  const onNodePointerDown = (e: React.PointerEvent, node: CanvasNode) => {
    if (e.button !== 0) return; // 中键走画布平移（捕获处理），不选中/不拖节点
    if ((e.target as HTMLElement).closest("button, textarea, input, select, video, audio, a, [data-port]")) return;
    e.stopPropagation();
    let ids = e.shiftKey || e.ctrlKey || e.metaKey
      ? selected.includes(node.id) ? selected.filter((s) => s !== node.id) : [...selected, node.id]
      : selected.includes(node.id) ? selected : [node.id];
    if (node.type === "group" && node.sceneJson) {
      try {
        const members = JSON.parse(node.sceneJson) as string[];
        ids = Array.from(new Set([node.id, ...members.filter((id) => canvas.nodes.some((n) => n.id === id))]));
      } catch { /* 忽略损坏的分组数据 */ }
    }
    setSelected(ids);
    historyRef.current.past.push(JSON.stringify(canvas));
    historyRef.current.future = [];
    const starts = new Map<string, { x: number; y: number }>();
    for (const id of ids) {
      const n = canvas.nodes.find((x) => x.id === id);
      if (n) starts.set(id, { x: n.x, y: n.y });
    }
    gestureRef.current = {
      kind: "drag-node", startX: e.clientX, startY: e.clientY,
      viewX: view.x, viewY: view.y, nodeIds: ids, nodeStarts: starts,
    };
  };

  const onResizePointerDown = (e: React.PointerEvent, node: CanvasNode) => {
    if (e.button !== 0) return;
    e.stopPropagation();
    historyRef.current.past.push(JSON.stringify(canvas));
    historyRef.current.future = [];
    gestureRef.current = {
      kind: "resize", startX: e.clientX, startY: e.clientY,
      viewX: node.w, viewY: 0, nodeIds: [node.id], nodeStarts: new Map(),
    };
  };

  const onPortPointerDown = (e: React.PointerEvent, node: CanvasNode) => {
    if (e.button !== 0) return; // 中键不连线，走画布平移
    e.stopPropagation();
    const w = screenToWorld(e.clientX, e.clientY);
    gestureRef.current = {
      kind: "connect", startX: e.clientX, startY: e.clientY,
      viewX: view.x, viewY: view.y, nodeIds: [], nodeStarts: new Map(), fromId: node.id,
    };
    setConnectLine({ fromId: node.id, x: w.x, y: w.y });
  };

  useEffect(() => {
    const move = (e: PointerEvent) => {
      if (pointersRef.current.has(e.pointerId)) {
        pointersRef.current.set(e.pointerId, { x: e.clientX, y: e.clientY });
      }
      const g = gestureRef.current;
      if (!g) return;
      if (g.kind === "pan") {
        setView((v) => ({ ...v, x: g.viewX + (e.clientX - g.startX), y: g.viewY + (e.clientY - g.startY) }));
      } else if (g.kind === "pinch" && pointersRef.current.size >= 2) {
        const pts = Array.from(pointersRef.current.values());
        const a = pts[0]; const b = pts[1];
        if (a && b && g.pinchDist && g.pinchScale) {
          const dist = Math.hypot(a.x - b.x, a.y - b.y);
          const scale = Math.min(2.5, Math.max(0.05, (g.pinchScale * dist) / g.pinchDist));
          setView((v) => ({ ...v, scale }));
        }
      } else if (g.kind === "drag-node") {
        let dx = (e.clientX - g.startX) / view.scale;
        let dy = (e.clientY - g.startY) / view.scale;
        // 对齐吸附：与其它节点左/中/右、上/中线接近时吸附并显示辅助线
        const firstId = g.nodeIds[0];
        const firstStart = firstId ? g.nodeStarts.get(firstId) : undefined;
        const firstNode = firstId ? canvas.nodes.find((n) => n.id === firstId) : undefined;
        const guide: { x?: number; y?: number } = {};
        if (firstStart && firstNode) {
          const candX = [firstStart.x + dx, firstStart.x + dx + firstNode.w / 2, firstStart.x + dx + firstNode.w];
          const candY = [firstStart.y + dy, firstStart.y + dy + 60];
          for (const other of canvas.nodes) {
            if (g.nodeIds.includes(other.id)) continue;
            for (const ox of [other.x, other.x + other.w / 2, other.x + other.w]) {
              const hit = candX.findIndex((cx) => Math.abs(cx - ox) < 8);
              if (hit >= 0) { dx += ox - (candX[hit] ?? ox); guide.x = ox; }
            }
            for (const oy of [other.y, other.y + 60]) {
              const hit = candY.findIndex((cy) => Math.abs(cy - oy) < 8);
              if (hit >= 0) { dy += oy - (candY[hit] ?? oy); guide.y = oy; }
            }
          }
        }
        setSnapGuide(guide);
        const fdx = dx; const fdy = dy;
        setCanvas((c) => ({
          ...c,
          nodes: c.nodes.map((n) => {
            const start = g.nodeStarts.get(n.id);
            return start ? { ...n, x: Math.round(start.x + fdx), y: Math.round(start.y + fdy) } : n;
          }),
        }));
        dirtyRef.current = true;
      } else if (g.kind === "box") {
        const w = screenToWorld(e.clientX, e.clientY);
        setBoxSelect({ x1: g.startX, y1: g.startY, x2: w.x, y2: w.y });
        // 拖动中实时高亮框中节点（Shift 追加时保留原有选择）
        setSelected(Array.from(new Set([...(g.baseSelected ?? []), ...boxHitIds(g, w.x, w.y)])));
      } else if (g.kind === "resize") {
        const dw = (e.clientX - g.startX) / view.scale;
        const targetId = g.nodeIds[0];
        setCanvas((c) => ({
          ...c,
          nodes: c.nodes.map((n) => (n.id === targetId ? { ...n, w: Math.round(Math.min(900, Math.max(180, g.viewX + dw))) } : n)),
        }));
        dirtyRef.current = true;
      } else if (g.kind === "connect" && g.fromId) {
        const w = screenToWorld(e.clientX, e.clientY);
        setConnectLine({ fromId: g.fromId, x: w.x, y: w.y });
      }
    };
    const up = (e: PointerEvent) => {
      pointersRef.current.delete(e.pointerId);
      const g = gestureRef.current;
      gestureRef.current = null;
      setPanning(false);
      if (!g) return;
      setSnapGuide({});
      if (g.kind === "drag-node" || g.kind === "resize") {
        setCanvas((c) => {
          scheduleSave(c, projectName);
          return c;
        });
      } else if (g.kind === "box") {
        const w = screenToWorld(e.clientX, e.clientY);
        const dragged = Math.abs(w.x - g.startX) > 4 / view.scale || Math.abs(w.y - g.startY) > 4 / view.scale;
        if (dragged) {
          setSelected(Array.from(new Set([...(g.baseSelected ?? []), ...boxHitIds(g, w.x, w.y)])));
        } else if (!(g.baseSelected && g.baseSelected.length)) {
          // 点空白（没拖动）取消选择
          setSelected([]);
        }
        setBoxSelect(null);
      } else if (g.kind === "connect" && g.fromId) {
        setConnectLine(null);
        const el = document.elementFromPoint(e.clientX, e.clientY)?.closest("[data-node-id]");
        const toId = el?.getAttribute("data-node-id");
        if (toId && toId !== g.fromId) {
          setCanvas((c) => {
            if (c.edges.some((edge) => edge.from === g.fromId && edge.to === toId)) return c;
            const next = { ...c, edges: [...c.edges, { id: uid("e"), from: g.fromId as string, to: toId }] };
            historyRef.current.past.push(JSON.stringify(c));
            scheduleSave(next, projectName);
            return next;
          });
          showNotice("已连线：上一步产出将作为下一步参考");
        } else if (!toId || toId === g.fromId) {
          const w = screenToWorld(e.clientX, e.clientY);
          setConnectMenu({ fromId: g.fromId, sx: e.clientX, sy: e.clientY, wx: w.x, wy: w.y });
        }
      }
    };
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
    return () => {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    };
  }, [view.scale, screenToWorld, scheduleSave, projectName, showNotice, canvas, boxHitIds]);

  const onWheel = (e: React.WheelEvent) => {
    if ((e.target as HTMLElement).closest("[data-ui], textarea")) return;
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const cx = e.clientX - rect.left;
    const cy = e.clientY - rect.top;
    setView((v) => {
      const scale = Math.min(2.5, Math.max(0.05, v.scale * (e.deltaY < 0 ? 1.1 : 0.9)));
      const wx = (cx - v.x) / v.scale;
      const wy = (cy - v.y) / v.scale;
      return { scale, x: cx - wx * scale, y: cy - wy * scale };
    });
  };

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement;
      const typing = target.closest("textarea, input, select, [contenteditable]");
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setCommandOpen((o) => !o);
        setCommandQuery("");
      } else if (!typing && !mod && e.key.toLowerCase() === "f" && canvas.nodes.length) {
        fitToContent(canvas.nodes);
      } else if (mod && e.key.toLowerCase() === "z") {
        if (typing) return;
        e.preventDefault();
        if (e.shiftKey) redo(); else undo();
      } else if (mod && e.key.toLowerCase() === "y" && !typing) {
        e.preventDefault(); redo();
      } else if (mod && e.key.toLowerCase() === "a" && !typing) {
        e.preventDefault(); setSelected(canvas.nodes.map((n) => n.id));
      } else if (mod && e.key.toLowerCase() === "c" && !typing && selected.length) {
        copySelected();
      } else if (mod && e.key.toLowerCase() === "v" && !typing && clipboardRef.current) {
        e.preventDefault(); pasteClipboard();
      } else if (e.key === " " && !typing && !target.closest("button")) {
        e.preventDefault();
        setSpaceHeld(true);
      } else if (!typing && !mod && e.key.toLowerCase() === "v") {
        setToolMode("select");
      } else if (!typing && !mod && e.key.toLowerCase() === "h") {
        setToolMode("hand");
      } else if (e.key === "Escape") {
        setSelected([]); setPanel(null); setContextMenu(null); setCreateMenu(null); setConnectMenu(null); setSelectedEdge(null); setMoreOpen(null); setMergePanel(null); setRefMenuOpen(false); setCommandOpen(false);
      } else if ((e.key === "Delete" || e.key === "Backspace") && !typing && selectedEdge) {
        commit({ ...canvas, edges: canvas.edges.filter((edge) => edge.id !== selectedEdge) });
        setSelectedEdge(null);
        showNotice("连线已删除");
      } else if ((e.key === "Delete" || e.key === "Backspace") && !typing && selected.length) {
        deleteNodes(selected);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === " ") setSpaceHeld(false);
    };
    const onBlur = () => setSpaceHeld(false);
    window.addEventListener("keydown", onKey);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKey);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [undo, redo, deleteNodes, selected, canvas, copySelected, pasteClipboard, selectedEdge, commit, showNotice, fitToContent]);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement;
      if (target.closest("textarea, input, select, [contenteditable]")) return;
      const files = Array.from(e.clipboardData?.files ?? []);
      if (files.length) { void uploadFiles(files); return; }
      const text = e.clipboardData?.getData("text/plain")?.trim();
      if (text && !clipboardRef.current) addNode("text", undefined, { text, title: text.slice(0, 24) });
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [uploadFiles, addNode]);

  // 浮层统一行为：同一时间只开一个；点浮层外任意处，菜单类浮层关闭，
  // 侧边面板收起为小按钮（不直接消失，再点小按钮展开；Esc 才彻底关闭）。
  // 浮层本体标记 data-popover、开关按钮标记 data-popover-toggle，这两处点击不触发收起。
  const closeAllPopovers = useCallback(() => {
    setPanelCollapsed(true);
    setMoreOpen(null);
    setContextMenu(null);
    setCreateMenu(null);
    setConnectMenu(null);
    setMergePanel(null);
    setRefMenuOpen(false);
  }, []);

  // 打开某个浮动面板（展开态）；所有直接打开面板的入口都走这里，
  // 保证从收起态打开时一定是展开的，不会打开了还藏着。
  const openPanel = useCallback((p: Exclude<Panel, null>) => {
    setPanel(p);
    setPanelCollapsed(false);
  }, []);

  const togglePanel = useCallback(
    (p: Exclude<Panel, null>) => {
      setMoreOpen(null);
      setContextMenu(null);
      setCreateMenu(null);
      setConnectMenu(null);
      setMergePanel(null);
      setRefMenuOpen(false);
      if (panel === p) {
        // 同一个面板再点一次：在展开/收起之间切换（不彻底关闭，
        // 收起后留小按钮，点小按钮或原入口再展开）
        setPanelCollapsed((c) => !c);
      } else {
        openPanel(p);
      }
    },
    [panel, openPanel],
  );

  useEffect(() => {
    const onDocPointerDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("[data-popover], [data-popover-toggle]")) return;
      closeAllPopovers();
    };
    document.addEventListener("pointerdown", onDocPointerDown, true);
    return () => document.removeEventListener("pointerdown", onDocPointerDown, true);
  }, [closeAllPopovers]);

  const relatedIds = useMemo(() => {
    if (!selected.length) return null;
    const set = new Set<string>(selected);
    for (const e of canvas.edges) {
      if (selected.includes(e.from)) set.add(e.to);
      if (selected.includes(e.to)) set.add(e.from);
    }
    return set;
  }, [selected, canvas.edges]);

  const nodeById = useMemo(() => new Map(canvas.nodes.map((n) => [n.id, n])), [canvas.nodes]);
  const mediaNodes = canvas.nodes.filter((n) => n.url && (n.type === "image" || n.type === "video" || n.type === "audio"));
  const usageTotal = server?.usage.total ?? 0;
  // 手机节点编辑展开期间暂时隐藏长视频横幅/分镜时间轴（含收起小按钮），
  // 避免它们盖住编辑面板；收起编辑后自动回来。
  const mobileNodeEditorOpen = isNarrow && selected.length === 1
    && nodeEditorOverride?.id === selected[0] && nodeEditorOverride?.open === true;
  const providers: PublicProvider[] = server?.providers ?? [];
  const modelRoutes: ModelRoutePublic[] = server?.modelRoutes ?? [];
  const [presetBusyId, setPresetBusyId] = useState<string | null>(null);
  const [commandOpen, setCommandOpen] = useState(false);
  const [commandQuery, setCommandQuery] = useState("");
  const [resumeBusy, setResumeBusy] = useState(false);
  const [resumeConfirmOpen, setResumeConfirmOpen] = useState(false);
  const [timelineOpenOverride, setTimelineOpenOverride] = useState<boolean | null>(null);
  const timelineOpen = timelineOpenOverride ?? !isNarrow;
  const [longVideoBannerOverride, setLongVideoBannerOverride] = useState<boolean | null>(null);
  const longVideoBannerOpen = longVideoBannerOverride ?? !isNarrow;
  const [agentDraft, setAgentDraft] = useState<{ text: string; nonce: number } | null>(null);
  const [restoringVersion, setRestoringVersion] = useState(false);
  const [reordering, setReordering] = useState(false);

  // 预设画布一键加入（两种方式）：加入当前画布追加到已有内容右侧空白区、不覆盖、
  // 可撤销并 fit 到新节点；新建项目使用则创建一个新项目载入预设，原项目原样保留。
  const applyBuiltinPreset = async (preset: BuiltinPreset, mode: "current" | "newProject") => {
    if (mode === "newProject") {
      setPresetBusyId(preset.id);
      try {
        const data = presetCanvasData(preset, uid);
        const res = await api.createProject({ name: preset.name.slice(0, 80), canvas: data });
        if (!res.ok) throw new Error("新建项目失败");
        versionRef.current = 0;
        dirtyRef.current = false;
        knownIdsRef.current = new Set(data.nodes.map((n) => n.id));
        await queryClient.invalidateQueries({ queryKey: ["state"] });
        setPanel(null);
        setSelected(data.nodes.map((n) => n.id));
        setTimeout(() => fitToContent(data.nodes), 500);
        showNotice(`已新建项目并载入预设「${preset.name}」（${data.nodes.length} 个节点），原项目未改动`);
      } catch (e) {
        showNotice(e instanceof Error ? e.message : "新建项目失败");
      } finally {
        setPresetBusyId(null);
      }
      return;
    }
    const { nodes, edges } = buildPresetGraph(preset, uid);
    const minX = Math.min(...nodes.map((n) => n.x));
    const minY = Math.min(...nodes.map((n) => n.y));
    const targetX = canvas.nodes.length
      ? Math.max(...canvas.nodes.map((n) => n.x + n.w)) + 200
      : 60;
    const targetY = canvas.nodes.length
      ? Math.min(...canvas.nodes.map((n) => n.y))
      : 60;
    const placed = nodes.map((n) => ({
      ...n,
      x: Math.round(n.x - minX + targetX),
      y: Math.round(n.y - minY + targetY),
    }));
    for (const n of placed) knownIdsRef.current?.add(n.id);
    commit({ ...canvas, nodes: [...canvas.nodes, ...placed], edges: [...canvas.edges, ...edges] });
    setSelected(placed.map((n) => n.id));
    setPanel(null);
    requestAnimationFrame(() => fitToContent(placed));
    setTimeout(() => fitToContent(placed), 350);
    showNotice(`预设「${preset.name}」已加入当前画布右侧（${placed.length} 个节点），已有内容未覆盖，可撤销`);
  };

  const edgePath = (edge: CanvasEdge) => {
    const from = nodeById.get(edge.from);
    const to = nodeById.get(edge.to);
    if (!from || !to) return null;
    const x1 = from.x + from.w;
    const y1 = from.y + 60;
    const x2 = to.x;
    const y2 = to.y + 60;
    const bend = Math.max(50, Math.abs(x2 - x1) / 2);
    return `M ${x1} ${y1} C ${x1 + bend} ${y1}, ${x2 - bend} ${y2}, ${x2} ${y2}`;
  };

  const groupSelected = () => {
    const sel = canvas.nodes.filter((n) => selected.includes(n.id) && n.type !== "group");
    if (sel.length < 2) {
      showNotice("先拖空白框选（或 Shift 点击）至少 2 个节点，再点分组");
      return;
    }
    const minX = Math.min(...sel.map((n) => n.x)) - 24;
    const minY = Math.min(...sel.map((n) => n.y)) - 44;
    const maxX = Math.max(...sel.map((n) => n.x + n.w)) + 24;
    const group: CanvasNode = { id: uid("n"), type: "group", x: minX, y: minY, w: Math.min(900, maxX - minX), title: `分组 ${canvas.nodes.filter((n) => n.type === "group").length + 1}`, status: "idle", sceneJson: JSON.stringify(sel.map((n) => n.id)) };
    knownIdsRef.current?.add(group.id);
    commit({ ...canvas, nodes: [group, ...canvas.nodes] });
    showNotice("已分组，拖动分组框可整体移动组内节点");
  };

  const railItems: { label: string; icon: typeof Type; action: () => void }[] = [
    { label: "图片", icon: ImageIcon, action: () => addNode("image") },
    { label: "文本", icon: Type, action: () => addNode("text") },
    { label: "生成配置", icon: Settings2, action: () => addNode("config") },
    { label: "视频", icon: Video, action: () => addNode("video") },
    { label: "音频", icon: AudioLines, action: () => addNode("audio") },
    { label: "分组", icon: Layers, action: groupSelected },
  ];

  // 双击「新建节点」菜单只放真实可用的节点类型（已删除的导演台/主体/时间线等不出现）
  const createMenuItems: { label: string; icon: typeof Type; type: NodeType }[] = [
    { label: "文本", icon: Type, type: "text" },
    { label: "图片", icon: ImageIcon, type: "image" },
    { label: "视频", icon: Video, type: "video" },
    { label: "音频", icon: AudioLines, type: "audio" },
    { label: "生成配置", icon: Settings2, type: "config" },
  ];

  const contextItems: { label: string; icon: typeof Type; action: (at: { x: number; y: number }) => void }[] = [
    { label: "文本", icon: Type, action: (at) => addNode("text", at) },
    { label: "图片", icon: ImageIcon, action: (at) => addNode("image", at) },
    { label: "视频", icon: Video, action: (at) => addNode("video", at) },
    { label: "音频", icon: AudioLines, action: (at) => addNode("audio", at) },
    { label: "生成配置", icon: Settings2, action: (at) => addNode("config", at) },
    { label: "工具箱", icon: LayoutGrid, action: () => openPanel("toolbox") },
    { label: "图层编辑", icon: Layers, action: () => openPanel("layers") },
  ];

  if (stateQuery.isPending) {
    return (
      <div className="flex h-dvh items-center justify-center bg-[#0a0a0b] text-sm text-zinc-400">
        <Loader2 className="mr-2 animate-spin" size={18} /> 正在打开画布…
      </div>
    );
  }
  if (stateQuery.isError && !server) {
    // 全屏失败只允许出现在「从未成功加载过」时：画布一旦有数据，
    // 后台同步再失败也只是顶部一条自动重试提示（见主渲染末尾），
    // 绝不整页接管——单个视频的播放/加载问题更不可能冒泡到这里。
    return (
      <div className="flex h-dvh flex-col items-center justify-center gap-3 bg-[#0a0a0b] px-6 text-center">
        <p className="text-sm text-zinc-300">画布加载失败，正在自动重试…</p>
        <button
          type="button"
          onClick={() => stateQuery.refetch()}
          className="rounded-lg bg-zinc-800 px-4 py-2 text-sm text-white"
        >
          重新加载
        </button>
      </div>
    );
  }

  return (
    <div className="relative flex h-dvh flex-col overflow-hidden bg-[#0a0a0b] text-zinc-100">
      {/* ===== 顶部栏（手机默认收起为左上角小按钮，桌面默认展开） ===== */}
      {!topBarOpen && (
        <button
          type="button"
          data-ui
          aria-expanded={false}
          aria-label="展开顶栏"
          title="展开顶栏（项目、搜索、额度）"
          onClick={() => setTopBarOverride(true)}
          className={`${COLLAPSE_PILL_CLASS} absolute left-2 top-2 z-40`}
        >
          <PanelTop size={14} /> 顶栏 <ChevronDown size={14} />
        </button>
      )}
      {topBarOpen && (
      <header data-ui className="z-30 flex h-12 shrink-0 items-center gap-2 px-3 sm:gap-4 sm:px-4">
        <input
          aria-label="项目名称"
          {...FIELDS.saveCanvas.name}
          value={projectName}
          onChange={(e) => {
            setProjectName(e.target.value);
            scheduleSave(canvas, e.target.value || "未命名项目");
          }}
          className="w-28 min-w-0 rounded-md bg-transparent px-1 text-sm font-medium outline-none hover:bg-zinc-800 focus:bg-zinc-800 sm:w-36"
        />
        <button type="button" aria-label="切换或管理项目" data-popover-toggle onClick={() => togglePanel("projects")} className="shrink-0 rounded-md p-1 text-zinc-500 hover:bg-zinc-800">
          <ChevronDown size={14} />
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("assets")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 sm:flex"
        >
          <LayoutGrid size={15} /> 资产管理
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("projects")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 sm:flex"
        >
          <FolderOpen size={15} /> 项目列表
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("prompts")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 md:flex"
        >
          <Sparkles size={15} /> 提示词库
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("presets")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 md:flex"
        >
          <LayoutTemplate size={15} /> 预设画布
        </button>
        <button
          type="button"
          data-popover-toggle onClick={() => togglePanel("providers")}
          className="hidden items-center gap-1.5 rounded-md px-2 py-1 text-sm text-zinc-300 hover:bg-zinc-800 lg:flex"
        >
          <Plug size={15} /> 模型 / API
        </button>
        <span className="hidden text-xs text-zinc-600 md:block">
          {saveState === "saving" ? "保存中…" : saveState === "error" ? "保存失败" : "已保存"}
        </span>
        {server?.buildStamp && server.buildStamp !== CLIENT_BUILD_STAMP ? (
          <button
            type="button"
            className="shrink-0 rounded-md bg-amber-950/70 px-2 py-1 text-xs text-amber-300 hover:bg-amber-900/70"
            onClick={() => showNotice(`页面版本（${CLIENT_BUILD_STAMP}）与服务版本（${server.buildStamp}）不一致：当前页面是更新前缓存的旧版，生成行为可能还是旧逻辑。请完全关闭这个画布页面后重新打开，再重试生成；节点上已有的失败提示是旧版留下的，不代表新版又失败了。`)}
          >
            页面是旧版，点此看说明
          </button>
        ) : (
          <span className="hidden shrink-0 font-mono text-[10px] text-zinc-700 lg:block" title="页面/服务构建版本（两边一致才是最新版）">
            {CLIENT_BUILD_STAMP}
          </span>
        )}
        <div className="flex-1" />
        <div className="flex items-center rounded-full bg-[#1e1e20] px-1 py-0.5">
          <button type="button" aria-label="搜索节点" data-popover-toggle onClick={() => togglePanel("search")} className="rounded-full p-1.5 text-zinc-300 hover:bg-zinc-700">
            <Search size={16} />
          </button>
          <button type="button" aria-label="生成历史" data-popover-toggle onClick={() => togglePanel("history")} className="rounded-full p-1.5 text-zinc-300 hover:bg-zinc-700">
            <History size={16} />
          </button>
        </div>
        <button
          type="button"
          aria-label="查看账号额度与用量明细"
          data-popover-toggle onClick={() => togglePanel("usage")}
          className="flex items-center gap-1.5 rounded-full bg-[#1e1e20] px-3 py-1.5 text-sm font-medium hover:bg-zinc-800"
          title={`账号额度与本画布消耗（点击看明细，可手动刷新）${server?.balance ? ` · 额度 ${new Date(server.balance.updatedAt).toLocaleString("zh-CN")} 更新` : ""}${server?.balanceRefresh?.pending ? " · 正在刷新额度…" : " · 每次图片/视频生成完成后自动刷新"}`}
        >
          {server?.balanceRefresh?.pending
            ? <Loader2 size={14} className="animate-spin text-[#f5c518]" />
            : <Sparkles size={14} className="text-[#f5c518]" />}
          {server?.balance ? (
            <span className="whitespace-nowrap text-xs">
              <span className="hidden text-zinc-400 sm:inline">周额度剩 </span>
              <span className="font-mono font-semibold">{server.balance.weeklyUsedPercent != null ? `${100 - server.balance.weeklyUsedPercent}%` : "—"}</span>
              {server.balance.additionalLeftLabel && (
                <><span className="text-zinc-400 sm:hidden"> · +</span><span className="hidden text-zinc-400 sm:inline"> + 额外 </span><span className="font-mono font-semibold">{server.balance.additionalLeftLabel}</span></>
              )}
              {server.balanceRefresh?.pending && <span className="hidden text-zinc-500 sm:inline"> · 更新中</span>}
            </span>
          ) : (
            <span className="whitespace-nowrap text-xs"><span className="text-zinc-400">已消耗 </span><span className="font-mono">{usageTotal}</span></span>
          )}
        </button>
        <button
          type="button"
          aria-expanded={true}
          aria-label="收起顶栏"
          title="收起顶栏，只留小按钮"
          onClick={() => setTopBarOverride(false)}
          className={`${COLLAPSE_BTN_CLASS} shrink-0`}
        >
          <ChevronUp size={14} /> <span className="hidden sm:inline">收起</span>
        </button>
      </header>
      )}

      <div className="relative flex min-h-0 flex-1">
        {/* ===== 左侧功能模块 ===== */}
        <nav data-ui aria-label="功能模块" className={`z-20 flex shrink-0 items-start gap-1 px-2 sm:px-3 ${topBarOpen ? "pt-6" : "pt-14"}`}>
          <div className="scroll-thin flex max-h-[calc(100dvh-5rem)] flex-col items-center gap-1 overflow-y-auto rounded-2xl bg-[#171718] p-1.5">
            {railItems.map((item) => (
              <button
                key={item.label}
                type="button"
                aria-label={`新建${item.label}`}
                onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: item.label, x: r.right + 10, y: r.top + r.height / 2 }); }}
                onMouseLeave={() => setRailTip(null)}
                onClick={item.action}
                className="flex h-10 w-10 items-center justify-center rounded-xl text-zinc-300 hover:bg-zinc-800 hover:text-white"
              >
                <item.icon size={19} />
              </button>
            ))}
            <div className="relative">
              <button
                type="button"
                aria-label="更多功能"
                onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "更多", x: r.right + 10, y: r.top + r.height / 2 }); }}
                onMouseLeave={() => setRailTip(null)}
                data-popover-toggle onClick={(e) => { const r = e.currentTarget.getBoundingClientRect(); setPanel(null); setContextMenu(null); setCreateMenu(null); setConnectMenu(null); setMergePanel(null); setRefMenuOpen(false); setMoreOpen((o) => (o ? null : { x: r.right + 8, y: r.top })); }}
                className="flex h-10 w-10 items-center justify-center rounded-xl text-zinc-300 hover:bg-zinc-800 hover:text-white"
              >
                <MoreHorizontal size={19} />
              </button>
              {moreOpen && (
                <div data-ui data-popover className="fixed z-40 w-44 rounded-xl border border-zinc-800 bg-[#262628] p-1.5 shadow-2xl" style={{ left: moreOpen.x, top: Math.max(8, Math.min(moreOpen.y, window.innerHeight - 390)) }}>
                  {[
                    { label: "预设画布", icon: LayoutTemplate, fn: () => openPanel("presets") },
                    { label: "模型分类 / API", icon: Plug, fn: () => openPanel("providers") },
                    { label: "图层编辑", icon: Layers, fn: () => openPanel("layers") },
                    { label: "工具箱", icon: LayoutGrid, fn: () => openPanel("toolbox") },
                    { label: "整理画布", icon: RotateCcw, fn: arrange },
                    { label: "提示词库", icon: Sparkles, fn: () => openPanel("prompts") },
                    { label: "项目管理", icon: FolderOpen, fn: () => openPanel("projects") },
                    { label: "快捷键", icon: Keyboard, fn: () => openPanel("shortcuts") },
                  ].map((m) => (
                    <button
                      key={m.label}
                      type="button"
                      onClick={() => { m.fn(); setMoreOpen(null); }}
                      className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-200 hover:bg-zinc-700"
                    >
                      <m.icon size={16} /> {m.label}
                    </button>
                  ))}
                </div>
              )}
            </div>
            <div className="my-1 h-px w-7 bg-zinc-800" />
            <button
              type="button"
              aria-label="预设画布"
              onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "预设画布", x: r.right + 10, y: r.top + r.height / 2 }); }}
              onMouseLeave={() => setRailTip(null)}
              data-popover-toggle onClick={() => togglePanel("presets")}
              className={`flex h-10 w-10 items-center justify-center rounded-xl hover:bg-zinc-800 hover:text-white ${panel === "presets" ? "bg-zinc-800 text-white" : "text-zinc-300"}`}
            >
              <LayoutTemplate size={19} />
            </button>
            <button
              type="button"
              aria-label="模型分类 / API"
              onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "模型 / API", x: r.right + 10, y: r.top + r.height / 2 }); }}
              onMouseLeave={() => setRailTip(null)}
              data-popover-toggle onClick={() => togglePanel("providers")}
              className={`flex h-10 w-10 items-center justify-center rounded-xl hover:bg-zinc-800 hover:text-white ${panel === "providers" ? "bg-zinc-800 text-white" : "text-zinc-300"}`}
            >
              <Plug size={19} />
            </button>
            <button
              type="button"
              aria-label="资产库"
              onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "资产库", x: r.right + 10, y: r.top + r.height / 2 }); }}
              onMouseLeave={() => setRailTip(null)}
              data-popover-toggle onClick={() => togglePanel("assets")}
              className={`flex h-10 w-10 items-center justify-center rounded-xl hover:bg-zinc-800 hover:text-white ${panel === "assets" ? "bg-zinc-800 text-white" : "text-zinc-300"}`}
            >
              <FolderOpen size={19} />
            </button>
            <button
              type="button"
              aria-label="上传本地文件"
              onMouseEnter={(e) => { const r = e.currentTarget.getBoundingClientRect(); setRailTip({ label: "上传", x: r.right + 10, y: r.top + r.height / 2 }); }}
              onMouseLeave={() => setRailTip(null)}
              onClick={() => { replaceTargetRef.current = null; fileInputRef.current?.click(); }}
              className="flex h-10 w-10 items-center justify-center rounded-xl text-zinc-300 hover:bg-zinc-800 hover:text-white"
            >
              <Upload size={19} />
            </button>
          </div>
        </nav>
        {railTip && (
          <div
            aria-hidden="true"
            className="pointer-events-none fixed z-50 -translate-y-1/2 whitespace-nowrap rounded-lg border border-zinc-700 bg-[#262628] px-2.5 py-1.5 text-xs text-zinc-100 shadow-2xl"
            style={{ left: railTip.x, top: railTip.y }}
          >
            {railTip.label}
          </div>
        )}

        {/* ===== 中央画布 ===== */}
        <main
          ref={canvasRef}
          aria-label="画布区"
          className={`${canvas.background === "dots" ? "canvas-dots" : ""} relative min-w-0 flex-1 touch-none overflow-hidden`}
          style={{
            cursor: panning ? "grabbing" : spaceHeld || toolMode === "hand" ? "grab" : "default",
            // 背景格距设 12px 下限：缩放很小时 26*scale 会小到 1-2px，
            // 点阵糊成整片灰底、网格线消失，看起来像画布坏了。
            ...(canvas.background === "grid"
              ? { backgroundColor: "#0a0a0b", backgroundImage: "linear-gradient(#232324 1px, transparent 1px), linear-gradient(90deg, #232324 1px, transparent 1px)", backgroundSize: `${Math.max(12, 26 * view.scale)}px ${Math.max(12, 26 * view.scale)}px`, backgroundPosition: `${view.x}px ${view.y}px` }
              : canvas.background === "blank"
                ? { backgroundColor: "#0a0a0b" }
                : { backgroundSize: `${Math.max(12, 26 * view.scale)}px ${Math.max(12, 26 * view.scale)}px`, backgroundPosition: `${view.x}px ${view.y}px` }),
          }}
          onPointerDownCapture={onMiddlePanPointerDownCapture}
          onMouseDownCapture={(e) => { if (e.button === 1) e.preventDefault(); }}
          onAuxClick={(e) => { if (e.button === 1) e.preventDefault(); }}
          onPointerDown={onCanvasPointerDown}
          onWheel={onWheel}
          onContextMenu={(e) => {
            if ((e.target as HTMLElement).closest("[data-node-id], [data-ui]")) return;
            e.preventDefault();
            setCreateMenu(null);
            setPanel(null); setMergePanel(null); setRefMenuOpen(false); setMoreOpen(null);
            setContextMenu(openCreateMenu(e.clientX, e.clientY));
          }}
          onDoubleClick={(e) => {
            // 双击已有节点/UI 不触发（节点自身的编辑行为优先）；双击空白在双击位置弹出「新建节点」菜单
            if ((e.target as HTMLElement).closest("[data-node-id], [data-ui]")) return;
            setContextMenu(null);
            setConnectMenu(null);
            setPanel(null); setMergePanel(null); setRefMenuOpen(false); setMoreOpen(null);
            setCreateMenu(openCreateMenu(e.clientX, e.clientY));
          }}
          onDragOver={(e) => { e.preventDefault(); e.dataTransfer.dropEffect = "copy"; }}
          onDrop={(e) => {
            e.preventDefault();
            const w = screenToWorld(e.clientX, e.clientY);
            // 素材库 / 素材候选拖拽入画布：按落点建节点（复制资产引用）
            const assetId = e.dataTransfer.getData("application/x-muse-asset");
            if (assetId) {
              const asset = canvas.nodes.find((n) => n.id === assetId);
              if (asset) { insertAssetAt(asset, w); return; }
            }
            const candidateId = e.dataTransfer.getData("application/x-muse-candidate");
            if (candidateId) {
              const candidate = canvas.materialCandidates.find((c) => c.id === candidateId);
              if (candidate) { insertCandidateAt(candidate, w); return; }
            }
            void uploadFiles(e.dataTransfer.files, w);
          }}
        >
          <div
            className="absolute left-0 top-0 origin-top-left"
            style={{ transform: `translate(${view.x}px, ${view.y}px) scale(${view.scale})` }}
          >
            {!hideEdges && (
              <svg className="pointer-events-none absolute overflow-visible" width="1" height="1" aria-hidden="true">
                {canvas.edges.map((edge) => {
                  const d = edgePath(edge);
                  if (!d) return null;
                  const isSelEdge = selectedEdge === edge.id;
                  return (
                    <g key={edge.id}>
                      <path
                        d={d} fill="none" stroke="transparent" strokeWidth={16 / view.scale}
                        style={{ pointerEvents: "stroke", cursor: "pointer" }}
                        onPointerDown={(e) => { if (e.button !== 0) return; e.stopPropagation(); setSelectedEdge(edge.id); setSelected([]); }}
                      >
                        <title>点击选中连线，Delete 删除</title>
                      </path>
                      <path d={d} fill="none" stroke={isSelEdge ? "#f87171" : relatedIds && (selected.includes(edge.from) || selected.includes(edge.to)) ? "#f5c518" : "#60a5fa"} strokeWidth={(isSelEdge ? 3.6 : 2.4) / view.scale + 0.6} opacity={relatedIds && !(selected.includes(edge.from) || selected.includes(edge.to)) && !isSelEdge ? 0.3 : 0.95} />
                      <circle cx={nodeById.get(edge.to)?.x ?? 0} cy={(nodeById.get(edge.to)?.y ?? 0) + 60} r={Math.min(18, Math.max(4, 3.2 / view.scale))} fill={isSelEdge ? "#f87171" : "#60a5fa"} />
                    </g>
                  );
                })}
                {connectLine && nodeById.get(connectLine.fromId) && (
                  <path
                    d={`M ${(nodeById.get(connectLine.fromId)?.x ?? 0) + (nodeById.get(connectLine.fromId)?.w ?? 0)} ${(nodeById.get(connectLine.fromId)?.y ?? 0) + 60} L ${connectLine.x} ${connectLine.y}`}
                    fill="none" stroke="#f5c518" strokeWidth={2.4 / view.scale} strokeDasharray={`${6 / view.scale} ${4 / view.scale}`}
                  />
                )}
              </svg>
            )}
            {(snapGuide.x !== undefined || snapGuide.y !== undefined) && (
              <svg className="pointer-events-none absolute overflow-visible" width="1" height="1" aria-hidden="true">
                {snapGuide.x !== undefined && <line x1={snapGuide.x} y1={-4000} x2={snapGuide.x} y2={4000} stroke="#f5c518" strokeWidth={1 / view.scale} strokeDasharray="6 4" />}
                {snapGuide.y !== undefined && <line x1={-4000} y1={snapGuide.y} x2={4000} y2={snapGuide.y} stroke="#f5c518" strokeWidth={1 / view.scale} strokeDasharray="6 4" />}
              </svg>
            )}
            {boxSelect && (
              <div className="pointer-events-none absolute border border-[#3b82f6] bg-[#3b82f6]/10" style={{
                left: Math.min(boxSelect.x1, boxSelect.x2), top: Math.min(boxSelect.y1, boxSelect.y2),
                width: Math.abs(boxSelect.x2 - boxSelect.x1), height: Math.abs(boxSelect.y2 - boxSelect.y1),
              }} />
            )}
            {canvas.nodes.map((node) => (
              <NodeCard
                key={node.id}
                node={node}
                allNodes={canvas.nodes}
                edges={canvas.edges}
                selected={selected.includes(node.id)}
                expanded={selected.length === 1 && selected[0] === node.id}
                editorOpen={nodeEditorOverride?.id === node.id ? nodeEditorOverride.open : !isNarrow}
                compactEditor={isNarrow}
                viewScale={view.scale}
                onToggleEditor={() => {
                  const nextOpen = !(nodeEditorOverride?.id === node.id ? nodeEditorOverride.open : !isNarrow);
                  setNodeEditorOverride({ id: node.id, open: nextOpen });
                  // 手机展开编辑时顺手收起横幅/时间轴，避免它们盖住编辑面板
                  if (nextOpen && isNarrow) {
                    setTimelineOpenOverride(false);
                    setLongVideoBannerOverride(false);
                  }
                }}
                viewSig={`${view.x}|${view.y}|${view.scale}`}
                onPointerDown={onNodePointerDown}
                onPortPointerDown={onPortPointerDown}
                onUpdate={(patch) => updateNode(node.id, patch)}
                onGenerateImage={() => generateImage.mutate(node)}
                onGenerateVideo={() => requestVideo.mutate(node)}
                onAiText={(mode) => aiText.mutate({ node, mode })}
                onGenerateAudio={() => generateAudio.mutate(node)}
                providers={providers}
                modelRoutes={modelRoutes}
                onRetryWithMuse={() => {
                  const museNode: CanvasNode = { ...node, providerId: "muse", providerModel: undefined, status: "idle", error: undefined, errorAt: undefined };
                  updateNode(node.id, { providerId: "muse", providerModel: undefined, status: "idle", error: undefined, errorAt: undefined });
                  if (node.type === "image") generateImage.mutate(museNode);
                  else if (node.type === "video") requestVideo.mutate(museNode);
                  else if (node.type === "config") batchGenerate.mutate(museNode);
                  else showNotice("已把本节点切到 Muse 原生，点上方生成按钮重试（音频 Muse 原生暂不支持生成）");
                }}
                onOpenProviders={() => openPanel("providers")}
                onUpload={() => { replaceTargetRef.current = node.id; fileInputRef.current?.click(); }}
                generating={generateImage.isPending || requestVideo.isPending || aiText.isPending || batchGenerate.isPending || generateAudio.isPending}
                dimmed={relatedIds !== null && !relatedIds.has(node.id)}
                onResizePointerDown={onResizePointerDown}
                onBatchGenerate={() => batchGenerate.mutate(node)}
                onCropToNew={(items) => {
                  void (async () => {
                    const specs: { type: NodeType; at: { x: number; y: number }; patch?: Partial<CanvasNode> }[] = [];
                    for (const [i, item] of items.entries()) {
                      const res = await api.uploadAsset({ dataBase64: item.dataUrl.split(",")[1] ?? "", mimeType: "image/png", filename: `${node.title}-${item.suffix}.png` });
                      if (res.ok && res.kind) {
                        specs.push({
                          type: "image",
                          at: { x: node.x + node.w + 220 + (i % 2) * 380, y: node.y + 120 + Math.floor(i / 2) * 440 },
                          patch: { title: `${node.title} ${item.suffix}`, blobKey: res.blobKey, url: res.url, contentType: res.contentType, prompt: node.prompt },
                        });
                      } else showNotice(res.error ?? "保存失败");
                    }
                    if (specs.length) {
                      addNodesBatch(specs);
                      showNotice(specs.length > 1 ? `已生成 ${specs.length} 个图片节点` : `${items[0]?.suffix ?? "处理"}结果已生成新节点`);
                    }
                  })();
                }}
                onMultiAngle={() => {
                  const angles = ["front view", "side profile view", "back view", "three-quarter view"];
                  const labels = ["正面", "侧面", "背面", "四分之三"];
                  const created = addNodesBatch(angles.map((angle, i) => ({
                    type: "image" as NodeType,
                    at: { x: node.x + node.w + 220 + (i % 2) * 380, y: node.y + 120 + Math.floor(i / 2) * 440 },
                    patch: {
                      title: `${node.title} ${labels[i]}`,
                      prompt: `${node.prompt || node.title}, same subject, ${angle}, consistent appearance and outfit, plain background`,
                      status: "generating" as const,
                      genStage: "queued" as const,
                      genStageAt: Date.now(),
                      genStartedAt: Date.now(),
                    },
                  })));
                  showNotice("多角度生成中：依次生成正面/侧面/背面/四分之三共 4 张");
                  void (async () => {
                    // 等新节点落库后再逐个生成，避免服务端找不到节点
                    await new Promise((r) => setTimeout(r, 1000));
                    let okCount = 0;
                    for (const target of created) {
                      try {
                        const res = await api.generateImage({ nodeId: target.id, prompt: target.prompt ?? "", orientation: target.ratio ?? "landscape" });
                        if (res.ok) okCount += 1;
                        else updateNode(target.id, { status: "error", error: res.error ?? "多角度生成失败", errorAt: Date.now(), genStage: "error", genStageAt: Date.now(), genStartedAt: undefined });
                      } catch (e) {
                        updateNode(target.id, { status: "error", error: e instanceof Error ? e.message : "多角度生成失败", errorAt: Date.now(), genStage: "error", genStageAt: Date.now(), genStartedAt: undefined });
                      }
                    }
                    showNotice(okCount === created.length ? "多角度 4 张已生成" : `多角度生成完成 ${okCount}/${created.length} 张，失败的可在节点内重试`);
                    void queryClient.invalidateQueries({ queryKey: ["state"] });
                  })();
                }}
                onRetryMerge={() => {
                  const sources = (node.clips ?? [])
                    .map((id) => nodeById.get(id))
                    .filter((n): n is CanvasNode => Boolean(n && n.url));
                  if (sources.length >= 2) {
                    mergeVideos.mutate({ nodes: sources, targetNodeId: node.id });
                  } else {
                    showNotice("原片段节点已不在画布上，无法重新合成");
                  }
                }}
                onExtractFrame={() => { void extractFrameDownstream(node, { x: node.x + node.w + 220, y: node.y + 120 }); }}
                onAddReference={() => { refUploadTargetRef.current = node; refFileInputRef.current?.click(); }}
                onRemoveRef={(refNodeId, label) => removeRefFromNode(node.id, refNodeId, label)}
                onDelete={() => deleteNodes([node.id])}
                onDuplicate={() => duplicateNodes([node.id])}
                onRestoreVersion={(versionId) => void restoreVersion(node.id, versionId)}
                restoringVersion={restoringVersion}
                onFavoritePrompt={() => addPromptFavorite(node.title, node.prompt ?? "")}
                promptFavorited={(canvas.promptFavorites ?? []).some((f) => f.prompt === (node.prompt ?? "").trim() && Boolean((node.prompt ?? "").trim()))}
              />
            ))}
          </div>

          {canvas.nodes.length === 0 && (
            <div className="pointer-events-none absolute inset-0 flex items-center justify-center px-6">
              <div className="max-w-xl text-center">
                <p className="text-lg font-medium leading-relaxed text-zinc-300">从预设工作流开始，或双击画布空白处新建节点</p>
                <p className="mt-2 text-sm leading-relaxed text-zinc-500">预设是真实节点+连线，提示词改成你的内容即可生成；也可以打开 Agent 面板直接告诉它你想做什么，产物会自动落到画布上。拖空白框选、空格/中键拖动平移、拖节点右侧蓝点连线。</p>
                <div className="pointer-events-auto mt-4 flex flex-wrap items-center justify-center gap-2">
                  <button type="button" data-popover-toggle onClick={() => togglePanel("presets")} className="flex items-center gap-1.5 rounded-full bg-white px-4 py-2 text-sm font-semibold text-zinc-900 hover:bg-zinc-200">
                    <LayoutTemplate size={15} /> 打开预设画布
                  </button>
                  <button type="button" onClick={() => addNode("text")} className="rounded-full bg-zinc-800 px-4 py-2 text-sm text-zinc-100 hover:bg-zinc-700">新建文本节点</button>
                  <button type="button" onClick={() => setCommandOpen(true)} className="rounded-full bg-zinc-800 px-4 py-2 text-sm text-zinc-100 hover:bg-zinc-700">命令面板 Ctrl/⌘ K</button>
                </div>
              </div>
            </div>
          )}

          {!mobileNodeEditorOpen && canvas.longVideoProject && (canvas.longVideoProject.status !== "complete" || canvas.longVideoProject.seamReport) && canvas.longVideoProject.segmentNodeIds.length > 0 && (() => {
            const lvp = canvas.longVideoProject;
            const guard = server?.quotaGuard;
            const done = lvp.segmentNodeIds.filter((id) => nodeById.get(id)?.blobKey).length;
            const total = lvp.segmentNodeIds.length;
            const pending = guard?.pendingSegments ?? Math.max(0, total - done);
            const batchCount = guard?.batchPendingSegments ?? Math.min(pending, 6);
            const batchCost = guard?.estimatedBatchCost ?? batchCount * 60;
            const anyGenerating = lvp.segmentNodeIds.some((id) => nodeById.get(id)?.status === "generating");
            // 任务链阶段：出图（资产图生成中）→ 出视频（分段生成中）→ 合成 → 完成/失败/排队
            const assetGenerating = (lvp.assetNodeIds ?? []).some((id) => nodeById.get(id)?.status === "generating");
            const mergedNode = lvp.mergedNodeId ? nodeById.get(lvp.mergedNodeId) : undefined;
            const segError = lvp.segmentNodeIds.some((id) => nodeById.get(id)?.status === "error" && !nodeById.get(id)?.blobKey);
            const chainStage: GenStage = mergedNode?.status === "generating" ? "merge"
              : anyGenerating ? "video"
                : assetGenerating ? "image"
                  : segError || lvp.status === "blocked" ? "error"
                    : pending === 0 ? "done" : "queued";
            const generatingNode = [...lvp.segmentNodeIds, ...(lvp.assetNodeIds ?? []), ...(lvp.mergedNodeId ? [lvp.mergedNodeId] : [])]
              .map((id) => nodeById.get(id))
              .find((n) => n?.status === "generating");
            const chainElapsed = generatingNode?.genStartedAt ? Date.now() - generatingNode.genStartedAt : null;
            const avgVideo = avgGenMs(canvas.nodes, "video");
            const avgMerge = avgGenMs(canvas.nodes, "merge");
            const chainEtaMs = chainStage === "merge"
              ? Math.max(0, avgMerge.ms - (chainElapsed ?? 0))
              : Math.max(0, pending * avgVideo.ms - (chainElapsed ?? 0)) + (pending > 0 ? avgMerge.ms : 0);
            const runResume = async (dryRun: boolean) => {
              setResumeBusy(true);
              try {
                const res = await api.resumeLongVideo({ dryRun, confirm: !dryRun });
                showNotice(res.message || (dryRun ? "参考图校验完成" : "长视频续跑已发起"));
                setResumeConfirmOpen(false);
                await queryClient.invalidateQueries({ queryKey: ["state"] });
              } catch (e) {
                showNotice(e instanceof Error ? e.message : "长视频续跑失败，可稍后再试");
              } finally {
                setResumeBusy(false);
              }
            };
            const setAutoResume = async (enabled: boolean) => {
              setResumeBusy(true);
              try {
                const res = await api.setAutoResume({ enabled, confirm: enabled });
                showNotice(res.message);
                await queryClient.invalidateQueries({ queryKey: ["state"] });
              } catch (e) {
                showNotice(e instanceof Error ? e.message : "额度防护开关设置失败");
              } finally {
                setResumeBusy(false);
              }
            };
            const statusLabel = lvp.status === "complete"
              ? "已完成"
              : guard?.frozen
              ? "导入画布已冻结"
              : anyGenerating
                ? "生成中（已授权批次自动接力）"
                : guard?.needsConfirm
                  ? "已暂停，等待确认"
                  : guard?.autoResumeEnabled
                    ? "自动续跑已开启"
                    : lvp.status;
            if (!longVideoBannerOpen) {
              return (
                <button
                  type="button"
                  data-ui
                  aria-expanded={false}
                  aria-label="展开长视频任务链"
                  title="展开长视频任务链详情"
                  onClick={() => setLongVideoBannerOverride(true)}
                  className={`${COLLAPSE_PILL_CLASS} absolute left-3 z-20 max-w-[calc(100%-1.5rem)] ${topBarOpen ? "top-3" : "top-14"}`}
                >
                  <Clapperboard size={14} className="shrink-0 text-[#f5c518]" />
                  <span className="truncate">长视频 {done}/{total} 段 · {statusLabel} · 自动续跑{guard?.autoResumeEnabled ? "开" : "关"}</span>
                  <ChevronDown size={14} className="shrink-0" /> 展开
                </button>
              );
            }
            return (
              <div data-ui className={`scroll-thin absolute left-3 z-20 max-h-[calc(100%-5rem)] w-[min(360px,calc(100%-1.5rem))] overflow-y-auto rounded-2xl border border-zinc-800 bg-[#1e1e20]/95 p-3 shadow-2xl ${topBarOpen ? "top-3" : "top-14"}`}>
                <div className="flex items-center justify-between gap-2">
                  <p className="min-w-0 text-sm font-medium text-zinc-100">长视频任务链 · {done}/{total} 段已完成</p>
                  <button
                    type="button"
                    aria-expanded={true}
                    aria-label="收起长视频任务链"
                    title="收起长视频任务链，只留小按钮"
                    onClick={() => setLongVideoBannerOverride(false)}
                    className={COLLAPSE_BTN_CLASS}
                  >
                    <ChevronUp size={14} /> 收起
                  </button>
                </div>
                <div className="mt-2 flex flex-wrap items-center gap-1.5">
                  <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${guard?.autoResumeEnabled ? "bg-[#f5c518] text-zinc-900" : "bg-zinc-800 text-zinc-300"}`}>
                    自动续跑：{guard?.autoResumeEnabled ? "开启（默认）" : "已关闭"}
                  </span>
                  <span className="text-[11px] text-zinc-400">阶段：{GEN_STAGE_LABEL[chainStage]} · {done}/{total} 段</span>
                  <button
                    type="button"
                    disabled={resumeBusy}
                    aria-pressed={Boolean(guard?.autoResumeEnabled)}
                    onClick={() => void setAutoResume(!guard?.autoResumeEnabled)}
                    className="rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    {guard?.autoResumeEnabled ? "一键关闭并暂停" : "一键开启"}
                  </button>
                </div>
                <p className="mt-1 text-xs leading-relaxed text-zinc-300">
                  {guard?.modeLabel ?? (lvp.mode === "continuous" ? "连贯模式（一镜到底式·末帧接力）" : "分镜模式（每段独立首帧·切镜衔接）")}
                  {lvp.modeNote ? ` · ${lvp.modeNote}` : ""}
                </p>
                <p className="mt-1 text-[11px] leading-relaxed text-zinc-500">
                  严格顺序：①全部角色三视图成功 → ②{lvp.mode === "continuous" ? "第 1 段首帧/后续真实末帧接力" : "各段首帧图（带三视图参考）"} → ③逐段视频 → ④合成；前一步失败会暂停后面，不抢跑。
                </p>
                <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                  {statusLabel}{lvp.note ? ` · ${lvp.note}` : ""}
                </p>
                {guard?.gateMessage && (
                  <p className="mt-1.5 rounded-lg border border-red-400/30 bg-red-400/10 px-2.5 py-1.5 text-xs leading-relaxed text-red-100" role="alert">
                    {guard.gateMessage}
                  </p>
                )}
                {(guard?.seamReport || lvp.seamReport) && (
                  <p className="mt-1.5 rounded-lg bg-zinc-800/70 px-2.5 py-1.5 text-xs leading-relaxed text-zinc-200">
                    逐接缝帧差检查：{guard?.seamReport || lvp.seamReport}
                  </p>
                )}
                <div className="mt-2" role="status" aria-label={`长视频进度：${GEN_STAGE_LABEL[chainStage]}，${done}/${total} 段`}>
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[11px] text-zinc-400">
                    {(["queued", "image", "video", "merge", "done"] as GenStage[]).map((step, i) => (
                      <span key={step} className="flex items-center gap-2">
                        {i > 0 && <span aria-hidden="true" className="text-zinc-600">→</span>}
                        <span className={step === chainStage ? "font-semibold text-[#f5c518]" : chainStage === "error" && step === "video" ? "font-semibold text-red-300" : "text-zinc-500"}>
                          {chainStage === "error" && step === "video" ? "失败" : GEN_STAGE_LABEL[step]}
                        </span>
                      </span>
                    ))}
                    {chainElapsed !== null && <span>本段已用时 {formatElapsed(chainElapsed)}</span>}
                    {(chainStage === "video" || chainStage === "image" || chainStage === "merge") && chainEtaMs > 0 && (
                      <span className="text-zinc-500">预计剩余约 {formatElapsed(chainEtaMs)}（估算{avgVideo.samples ? `，按最近 ${avgVideo.samples} 段均值` : ""}）</span>
                    )}
                  </div>
                  <div className="mt-1.5 h-1.5 overflow-hidden rounded-full bg-zinc-800" aria-hidden="true">
                    <div
                      className={`h-full rounded-full transition-[width] duration-1000 ${chainStage === "error" ? "bg-red-500" : "bg-[#f5c518]"}`}
                      style={{ width: `${total ? Math.round((done / total) * 100) : 0}%` }}
                    />
                  </div>
                </div>
                {pending > 0 && (
                  <p className="mt-1.5 rounded-lg bg-zinc-800/70 px-2.5 py-1.5 text-xs leading-relaxed text-zinc-200">
                    额度防护：还剩 {pending} 段，本批 {batchCount} 段走{guard?.videoRouteLabel ?? "Muse 原生"}，预计 Muse 消耗 <span className="font-mono font-semibold text-[#f5c518]">✦{batchCost}</span>{guard?.videoRouteIsApi ? "（第三方消耗服务商自己的额度）" : "（Muse 原生生视频 ✦60/段）"}。
                    {guard?.autoResumeEnabled ? "自动续跑开启（默认）：本批确认/代批后打开画布自动逐段接力，不用逐次点击；未授权批次不会擅自生成。" : "自动续跑已关闭：确认后才生成，未发起段授权已撤销。"}
                    {pending > batchCount && (
                      <> 全部 {pending} 段预计 Muse 消耗 <span className="font-mono font-semibold text-[#f5c518]">✦{guard?.estimatedTotalCost ?? pending * 60}</span>{guard?.videoRouteIsApi ? `（第三方 API ${pending} 次，失败自动重试时最多 ${pending * 2} 次）` : ""}，合成不耗生成额度。</>
                    )}
                  </p>
                )}
                {resumeConfirmOpen && pending > 0 && !anyGenerating && (
                  <div className="mt-2 rounded-lg border border-[#f5c518]/40 bg-[#f5c518]/10 px-2.5 py-2 text-xs leading-relaxed text-zinc-100">
                    确认生成本批 {batchCount} 段？预计消耗 ✦{batchCost}{(guard?.pendingSequenceImages ?? 0) > 0 ? `（含顺序门待补 ${guard?.pendingSequenceImages} 张三视图/首帧图走${guard?.imageRouteLabel ?? "图片渠道"}预计 ✦${guard?.estimatedSequenceImageCost ?? 0}，图片全部成功后才发起视频）` : ""}，同批逐段自动接力、齐了自动合成；下一批仍需再确认。
                    <div className="mt-2 flex flex-wrap gap-1.5">
                      <button type="button" disabled={resumeBusy} onClick={() => void runResume(false)} className="rounded-full bg-[#f5c518] px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d] disabled:opacity-50">
                        {resumeBusy ? "发起中…" : `确认生成本批（预计 ✦${batchCost}）`}
                      </button>
                      <button type="button" disabled={resumeBusy} onClick={() => setResumeConfirmOpen(false)} className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50">取消</button>
                    </div>
                  </div>
                )}
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {pending > 0 && !anyGenerating && !resumeConfirmOpen && (
                    <button type="button" disabled={resumeBusy} onClick={() => setResumeConfirmOpen(true)} className="flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50">
                      <Play size={13} /> 确认续跑本批（预计 ✦{batchCost}）
                    </button>
                  )}
                  <button type="button" disabled={resumeBusy} onClick={() => void runResume(true)} className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50">
                    先校验参考图（不生成）
                  </button>
                  {guard?.autoResumeEnabled ? (
                    <button type="button" disabled={resumeBusy} onClick={() => void setAutoResume(false)} className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50">
                      关闭自动续跑并暂停
                    </button>
                  ) : (
                    <button type="button" disabled={resumeBusy} onClick={() => void setAutoResume(true)} className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50">
                      开启自动续跑
                    </button>
                  )}
                </div>
              </div>
            );
          })()}

          {!mobileNodeEditorOpen && canvas.longVideoProject && canvas.longVideoProject.segmentNodeIds.length > 0 && (
            <StoryboardTimeline
              title={canvas.longVideoProject.title}
              segments={canvas.longVideoProject.segmentNodeIds
                .map((id) => nodeById.get(id))
                .filter((n): n is CanvasNode => Boolean(n))}
              mergedNode={canvas.longVideoProject.mergedNodeId
                ? nodeById.get(canvas.longVideoProject.mergedNodeId)
                : undefined}
              open={timelineOpen}
              bottomBarOpen={bottomBarOpen}
              onToggle={() => setTimelineOpenOverride(!timelineOpen)}
              onLocate={locateNode}
              onReorder={(ids) => void reorderSegments(ids)}
              reordering={reordering}
              merging={mergeVideos.isPending}
              onRemerge={() => {
                const segs = (canvas.longVideoProject?.segmentNodeIds ?? [])
                  .map((id) => nodeById.get(id))
                  .filter((n): n is CanvasNode => Boolean(n && n.url && n.blobKey));
                if (segs.length < 2) { showNotice("分段还没有全部生成完成，不能合成"); return; }
                mergeVideos.mutate({
                  nodes: segs,
                  targetNodeId: canvas.longVideoProject?.mergedNodeId,
                });
              }}
            />
          )}

          {/* 多选批量操作条（单选时用节点自身的浮动工具条 + 生成面板） */}
          {selected.length > 1 && (
            <div data-ui className="absolute left-1/2 top-3 z-20 flex max-w-[94%] -translate-x-1/2 flex-wrap items-center justify-center gap-1 rounded-2xl border border-zinc-800 bg-[#262628] px-2 py-1 shadow-2xl">
              <span className="px-1 text-xs text-zinc-400">已选 {selected.length}</span>
              {selectedVideoClips.length >= 2 && (
                <button
                  type="button"
                  disabled={mergeVideos.isPending}
                  onClick={() => { setPanel(null); setMoreOpen(null); setContextMenu(null); setCreateMenu(null); setConnectMenu(null); setMergeDurations({}); setMergePanel({ ids: selectedVideoClips.map((n) => n.id) }); }}
                  className="flex items-center gap-1 rounded-full bg-[#f5c518] px-2.5 py-1 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d] disabled:opacity-50"
                >
                  <Clapperboard size={14} /> 合成一条视频（{selectedVideoClips.length} 段）
                </button>
              )}
              {selectedImages.length >= 2 && (
                <span className="relative">
                  <button
                    type="button"
                    aria-expanded={refMenuOpen}
                    data-popover-toggle
                    onClick={() => setRefMenuOpen((o) => !o)}
                    className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                  >
                    <Sparkles size={14} className="text-[#f5c518]" /> 一起作参考生成（{selectedImages.length} 张）
                  </button>
                  {refMenuOpen && (
                    <span data-popover className="absolute left-0 top-full z-30 mt-1 block w-52 rounded-xl border border-zinc-700 bg-[#262628] p-1.5 shadow-2xl">
                      <button type="button" onClick={() => createMultiRefNode("image")} className="block w-full rounded-lg px-2.5 py-2 text-left text-xs text-zinc-100 hover:bg-zinc-700">
                        参考生图<span className="block text-[11px] text-zinc-500">建生成配置，全部图片连线作参考</span>
                      </button>
                      <button type="button" onClick={() => createMultiRefNode("video")} className="block w-full rounded-lg px-2.5 py-2 text-left text-xs text-zinc-100 hover:bg-zinc-700">
                        参考生视频<span className="block text-[11px] text-zinc-500">全部图片作参考图，不自动设首帧</span>
                      </button>
                    </span>
                  )}
                </span>
              )}
              {selected.length === 1 && nodeById.get(selected[0] ?? "")?.url && (
                <button
                  type="button"
                  aria-label="下载选中素材"
                  onClick={() => {
                    const target = nodeById.get(selected[0] ?? "");
                    if (target) void downloadMediaFile(target);
                  }}
                  className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
                >
                  <Download size={14} /> 下载
                </button>
              )}
              <button type="button" onClick={() => duplicateNodes(selected)} className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700">
                <Copy size={14} /> 复制
              </button>
              <button
                type="button"
                onClick={() => {
                  const sel = canvas.nodes.filter((n) => selected.includes(n.id));
                  const preset = {
                    id: uid("p"),
                    name: `工具组 ${canvas.presets.length + 1}（${sel.map((n) => n.title).join("、").slice(0, 24)}）`,
                    nodes: sel.map((n) => ({ ...n, x: n.x - Math.min(...sel.map((s) => s.x)), y: n.y - Math.min(...sel.map((s) => s.y)) })),
                    edges: canvas.edges.filter((e) => selected.includes(e.from) && selected.includes(e.to)),
                  };
                  commit({ ...canvas, presets: [...canvas.presets, preset] });
                  showNotice("已存入工具箱，可在「更多 → 工具箱」复用");
                }}
                className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                <LayoutGrid size={14} /> 存工具箱
              </button>
              <button
                type="button"
                onClick={() => {
                  const sel = canvas.nodes.filter((n) => selected.includes(n.id));
                  if (!sel.length) return;
                  const minX = Math.min(...sel.map((n) => n.x)) - 24;
                  const minY = Math.min(...sel.map((n) => n.y)) - 44;
                  const maxX = Math.max(...sel.map((n) => n.x + n.w)) + 24;
                  const group: CanvasNode = { id: uid("n"), type: "group", x: minX, y: minY, w: Math.min(900, maxX - minX), title: `分组 ${canvas.nodes.filter((n) => n.type === "group").length + 1}`, status: "idle", sceneJson: JSON.stringify(sel.map((n) => n.id)) };
                  knownIdsRef.current?.add(group.id);
                  commit({ ...canvas, nodes: [group, ...canvas.nodes] });
                  showNotice("已分组，拖动分组框可整体移动组内节点");
                }}
                className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-200 hover:bg-zinc-700"
              >
                <Layers size={14} /> 分组
              </button>
              <span className="mx-0.5 h-4 w-px bg-zinc-700" aria-hidden="true" />
              <span className="flex items-center gap-0.5" role="group" aria-label="对齐与分布">
                {([
                  ["left", AlignStartVertical, "左对齐"],
                  ["centerX", AlignCenterVertical, "水平居中对齐"],
                  ["right", AlignEndVertical, "右对齐"],
                  ["top", AlignStartHorizontal, "上对齐"],
                  ["centerY", AlignCenterHorizontal, "垂直居中对齐"],
                  ["bottom", AlignEndHorizontal, "下对齐"],
                ] as const).map(([mode, Icon, label]) => (
                  <button
                    key={mode}
                    type="button"
                    aria-label={label}
                    title={label}
                    onClick={() => alignSelected(mode)}
                    className="rounded-full p-1.5 text-zinc-200 hover:bg-zinc-700"
                  >
                    <Icon size={14} />
                  </button>
                ))}
                <button
                  type="button"
                  aria-label="水平等距分布"
                  title="水平等距分布（至少 3 个）"
                  disabled={selected.length < 3}
                  onClick={() => distributeSelected("x")}
                  className="rounded-full p-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-30"
                >
                  <AlignHorizontalSpaceBetween size={14} />
                </button>
                <button
                  type="button"
                  aria-label="垂直等距分布"
                  title="垂直等距分布（至少 3 个）"
                  disabled={selected.length < 3}
                  onClick={() => distributeSelected("y")}
                  className="rounded-full p-1.5 text-zinc-200 hover:bg-zinc-700 disabled:opacity-30"
                >
                  <AlignVerticalSpaceBetween size={14} />
                </button>
              </span>
              <button type="button" onClick={() => deleteNodes(selected)} className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-red-300 hover:bg-zinc-700">
                <Trash2 size={14} /> 删除
              </button>
              <button type="button" aria-label="取消选择" onClick={() => { setSelected([]); setRefMenuOpen(false); }} className="flex items-center gap-1 rounded-full px-2 py-1 text-xs text-zinc-300 hover:bg-zinc-700">
                <X size={14} /> 取消选择
              </button>
            </div>
          )}

          {/* 多视频合成面板 */}
          {mergePanel && (
            <div data-ui data-popover className="absolute left-1/2 top-16 z-30 w-[min(420px,94%)] -translate-x-1/2 rounded-2xl border border-zinc-700 bg-[#262628] p-3 shadow-2xl" role="dialog" aria-label="合成一条视频">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold">合成一条视频</h2>
                <button type="button" aria-label="关闭合成面板" onClick={() => setMergePanel(null)} className="rounded-full p-1 text-zinc-400 hover:bg-zinc-700 hover:text-white">
                  <X size={15} />
                </button>
              </div>
              <p className="mt-1 text-xs text-zinc-400">按下面顺序首尾拼接成一个文件（服务端拼接转码）。用上下箭头调整顺序。生成前预估：合成不耗生成额度，Muse ✦0 · 第三方 API 0 次。</p>
              <ul className="scroll-thin mt-2 max-h-[46vh] space-y-1.5 overflow-y-auto">
                {mergePanel.ids.map((id, i) => {
                  const node = nodeById.get(id);
                  if (!node) return null;
                  const dur = mergeDurations[id];
                  return (
                    <li key={id} className="flex items-center gap-2 rounded-xl bg-[#1e1e20] px-2 py-1.5">
                      <span className="w-5 shrink-0 text-center font-mono text-xs text-zinc-400">{i + 1}</span>
                      {node.posterUrl ? (
                        // 缩略图用海报帧静态图：直连视频在生产 WebView 里
                        // 连元数据都读不出来（时长会永远卡在读取中），
                        // 时长直接用节点已存的 duration。
                        <img
                          src={node.posterUrl}
                          alt={`片段 ${node.title}`}
                          draggable={false}
                          className="h-9 w-16 shrink-0 rounded-md bg-black object-cover"
                        />
                      ) : node.url ? (
                        <span className="flex h-9 w-16 shrink-0 items-center justify-center rounded-md bg-black">
                          <Video size={14} className="text-zinc-600" />
                        </span>
                      ) : null}
                      <span className="min-w-0 flex-1">
                        <span className="block truncate text-xs text-zinc-100">{node.title}</span>
                        <span className="block text-[11px] text-zinc-500">{(dur ?? node.duration) != null ? `约 ${dur ?? node.duration} 秒` : "时长未知"}</span>
                      </span>
                      <button
                        type="button"
                        aria-label={`上移片段 ${node.title}`}
                        disabled={i === 0}
                        onClick={() => setMergePanel((p) => {
                          if (!p) return p;
                          const ids = [...p.ids];
                          const tmp = ids[i - 1]; ids[i - 1] = ids[i] ?? ""; ids[i] = tmp ?? "";
                          return { ids };
                        })}
                        className="rounded-md p-1 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                      >
                        <ArrowUp size={14} />
                      </button>
                      <button
                        type="button"
                        aria-label={`下移片段 ${node.title}`}
                        disabled={i === mergePanel.ids.length - 1}
                        onClick={() => setMergePanel((p) => {
                          if (!p) return p;
                          const ids = [...p.ids];
                          const tmp = ids[i + 1]; ids[i + 1] = ids[i] ?? ""; ids[i] = tmp ?? "";
                          return { ids };
                        })}
                        className="rounded-md p-1 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30"
                      >
                        <ArrowDown size={14} />
                      </button>
                    </li>
                  );
                })}
              </ul>
              <div className="mt-3 flex items-center justify-between gap-2">
                <span className="text-xs text-zinc-400">
                  共 {mergePanel.ids.length} 段
                  {mergePanel.ids.every((id) => (mergeDurations[id] ?? nodeById.get(id)?.duration) != null)
                    ? ` · 总时长约 ${Math.round(mergePanel.ids.reduce((sum, id) => sum + (mergeDurations[id] ?? nodeById.get(id)?.duration ?? 0), 0) * 10) / 10} 秒`
                    : ""}
                </span>
                <button
                  type="button"
                  disabled={mergeVideos.isPending}
                  onClick={() => {
                    const nodes = mergePanel.ids
                      .map((id) => nodeById.get(id))
                      .filter((n): n is CanvasNode => Boolean(n));
                    if (nodes.length >= 2) mergeVideos.mutate({ nodes });
                  }}
                  className="flex items-center gap-1.5 rounded-full bg-[#f5c518] px-4 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d] disabled:opacity-50"
                >
                  {mergeVideos.isPending ? <Loader2 size={13} className="animate-spin" /> : <Clapperboard size={13} />}
                  {mergeVideos.isPending ? "合成中，服务端拼接转码…" : "确认合成 ✦0"}
                </button>
              </div>
            </div>
          )}

          {/* 右键新建菜单 */}
          {contextMenu && (
            <div
              data-ui
              data-popover
              className="scroll-thin fixed z-40 max-h-[calc(100dvh-16px)] w-56 overflow-y-auto rounded-2xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl"
              style={clampMenuPos(contextMenu.sx, contextMenu.sy, 224, 400)}
            >
              <p className="px-2.5 pb-1.5 pt-1 text-xs text-zinc-500">新建节点</p>
              {contextItems.map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => { item.action({ x: contextMenu.wx, y: contextMenu.wy }); setContextMenu(null); }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
                >
                  <item.icon size={16} className="text-zinc-400" /> {item.label}
                </button>
              ))}
              <div className="my-1.5 h-px bg-zinc-700" />
              <button
                type="button"
                onClick={() => { pendingInsertRef.current = { x: contextMenu.wx, y: contextMenu.wy }; openPanel("assets"); setContextMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <FolderOpen size={16} className="text-zinc-400" /> 从资产库选择
              </button>
              <button
                type="button"
                onClick={() => { pendingInsertRef.current = { x: contextMenu.wx, y: contextMenu.wy }; replaceTargetRef.current = null; fileInputRef.current?.click(); setContextMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <Upload size={16} className="text-zinc-400" /> 本地上传
              </button>
            </div>
          )}

          {/* 双击空白：新建节点菜单（样式对标即梦双击菜单） */}
          {createMenu && (
            <div
              data-ui
              data-popover
              role="menu"
              aria-label="新建节点菜单"
              className="scroll-thin fixed z-40 max-h-[calc(100dvh-16px)] w-56 overflow-y-auto rounded-2xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl"
              style={clampMenuPos(createMenu.sx, createMenu.sy, 224, 330)}
            >
              <p className="px-2.5 pb-1.5 pt-1 text-xs text-zinc-500">新建节点</p>
              {createMenuItems.map((item) => (
                <button
                  key={item.type}
                  type="button"
                  role="menuitem"
                  aria-label={`新建${item.label}节点`}
                  onClick={() => { createNodeAtPoint(item.type, { x: createMenu.wx, y: createMenu.wy }); setCreateMenu(null); }}
                  className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
                >
                  <item.icon size={16} className="text-zinc-400" /> {item.label}
                </button>
              ))}
              <div className="my-1.5 h-px bg-zinc-700" />
              <button
                type="button"
                role="menuitem"
                aria-label="从资产库选择"
                onClick={() => { pendingInsertRef.current = { x: createMenu.wx, y: createMenu.wy }; openPanel("assets"); setCreateMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <FolderOpen size={16} className="text-zinc-400" /> 从资产库选择
              </button>
              <button
                type="button"
                role="menuitem"
                aria-label="本地上传"
                onClick={() => { pendingInsertRef.current = { x: createMenu.wx, y: createMenu.wy }; replaceTargetRef.current = null; fileInputRef.current?.click(); setCreateMenu(null); }}
                className="flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-100 hover:bg-zinc-700"
              >
                <Upload size={16} className="text-zinc-400" /> 本地上传
              </button>
            </div>
          )}

          {/* 拖连线到空白：创建下一个节点 */}
          {connectMenu && nodeById.get(connectMenu.fromId) && (() => {
            const source = nodeById.get(connectMenu.fromId) as CanvasNode;
            const at = { x: connectMenu.wx, y: connectMenu.wy - 60 };
            type Opt = { label: string; desc: string; icon: typeof Type; run: () => void };
            const opts: Opt[] = source.type === "image" ? [
              { label: "视频生成（图生视频）", desc: "这张图连线作参考图传入，不自动设首帧", icon: Video, run: () => createDownstream(source.id, "video", at, { title: `${source.title} 动起来`, prompt: "" }) },
              { label: "图片变体（重新生成）", desc: "继承原提示词重新生成，不带原图参考", icon: ImageIcon, run: () => createDownstream(source.id, "image", at, { title: `${source.title} 变体`, prompt: source.prompt ?? "" }) },
              { label: "文本（反推提示词）", desc: "视觉分析这张图，反推可复用提示词", icon: Type, run: () => {
                const target = createDownstream(source.id, "text", at, { title: `${source.title} 反推提示词`, text: "正在视觉分析图片并反推提示词…", status: "generating", genStage: "text", genStageAt: Date.now(), genStartedAt: Date.now() });
                void (async () => {
                  try {
                    if (!source.url) throw new Error("这张图还没有画面可分析");
                    const payload = await refPayloadForNode(source);
                    await new Promise((r) => setTimeout(r, 1000));
                    const res = await api.reverseImagePrompt({ nodeId: target.id, title: source.title, imageNodeId: source.id, dataBase64: payload.dataBase64, providerId: target.providerId, providerModel: target.providerModel });
                    if (!res.ok) throw new Error(res.error ?? "反推失败");
                    showNotice("提示词已反推到文本节点");
                  } catch (e) {
                    showNotice(e instanceof Error ? e.message : "反推失败");
                  }
                  void queryClient.invalidateQueries({ queryKey: ["state"] });
                })();
              } },
              { label: "音频（配音参考）", desc: "为这张图配旁白/BGM 说明", icon: AudioLines, run: () => createDownstream(source.id, "audio", at, { title: `${source.title} 配音`, text: "" }) },
            ] : source.type === "text" ? [
              { label: "图片生成", desc: "文本自动填入生图提示词", icon: ImageIcon, run: () => createDownstream(source.id, "image", at, { prompt: source.text ?? "" }) },
              { label: "视频生成", desc: "文本自动填入视频提示词", icon: Video, run: () => createDownstream(source.id, "video", at, { prompt: source.text ?? "" }) },
              { label: "生成配置（批量）", desc: "汇总上游文本批量生成", icon: Settings2, run: () => createDownstream(source.id, "config", at, { prompt: "" }) },
              { label: "文本改写", desc: "复制文本继续改写/扩写", icon: Type, run: () => createDownstream(source.id, "text", at, { text: source.text ?? "" }) },
            ] : source.type === "video" ? [
              { label: "视频延长（续写）", desc: "继承提示词继续下一段", icon: Video, run: () => createDownstream(source.id, "video", at, { title: `${source.title} 续写`, prompt: source.prompt ?? "" }) },
              { label: "文本（记录提示词）", desc: "把这条视频的生成提示词存成文本", icon: Type, run: () => createDownstream(source.id, "text", at, { title: `${source.title} 提示词`, text: source.prompt ?? "" }) },
              { label: "图片（抽帧）", desc: "抽取视频画面成图片节点", icon: ImageIcon, run: () => { setConnectMenu(null); void extractFrameDownstream(source, at); } },
              { label: "音频（配音参考）", desc: "为这条视频配旁白/BGM", icon: AudioLines, run: () => createDownstream(source.id, "audio", at, { title: `${source.title} 配音`, text: "" }) },
            ] : source.type === "audio" ? [
              { label: "视频生成（按音频说明）", desc: "音频说明填入视频提示词，不带音频文件", icon: Video, run: () => createDownstream(source.id, "video", at, { prompt: source.text ?? "" }) },
              { label: "文本（记录台词）", desc: "把台词/旁白写成文本", icon: Type, run: () => createDownstream(source.id, "text", at, { text: source.text ?? "" }) },
            ] : [
              { label: "图片生成", desc: "新建图片节点并连线", icon: ImageIcon, run: () => createDownstream(source.id, "image", at, { prompt: source.prompt ?? source.text ?? "" }) },
              { label: "视频生成", desc: "新建视频节点并连线", icon: Video, run: () => createDownstream(source.id, "video", at, { prompt: source.prompt ?? source.text ?? "" }) },
              { label: "文本", desc: "新建文本节点并连线", icon: Type, run: () => createDownstream(source.id, "text", at, { text: source.text ?? "" }) },
            ];
            return (
              <div
                data-ui
                data-popover
                className="fixed z-40 w-64 rounded-2xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl"
                style={{ left: Math.min(connectMenu.sx, window.innerWidth - 272), top: Math.min(connectMenu.sy, window.innerHeight - 340) }}
              >
                <p className="px-2.5 pb-1.5 pt-1 text-xs text-zinc-500">创建下一个节点（来自《{source.title}》）</p>
                {opts.map((opt) => (
                  <button
                    key={opt.label}
                    type="button"
                    onClick={opt.run}
                    className="flex w-full items-start gap-2.5 rounded-lg px-2.5 py-2 text-left hover:bg-zinc-700"
                  >
                    <opt.icon size={16} className="mt-0.5 shrink-0 text-zinc-400" />
                    <span className="min-w-0">
                      <span className="block text-sm text-zinc-100">{opt.label}</span>
                      <span className="block text-[11px] text-zinc-500">{opt.desc}</span>
                    </span>
                  </button>
                ))}
                <button type="button" onClick={() => setConnectMenu(null)} className="mt-1 w-full rounded-lg px-2.5 py-1.5 text-left text-xs text-zinc-500 hover:bg-zinc-700">
                  取消（Esc）
                </button>
              </div>
            );
          })()}

          {selectedEdge && (
            <div data-ui className="absolute left-1/2 top-3 z-20 flex -translate-x-1/2 items-center gap-2 rounded-full border border-zinc-800 bg-[#262628] px-3 py-1.5 shadow-2xl">
              <span className="text-xs text-zinc-300">已选中连线</span>
              <button
                type="button"
                onClick={() => { commit({ ...canvas, edges: canvas.edges.filter((edge) => edge.id !== selectedEdge) }); setSelectedEdge(null); }}
                className="flex items-center gap-1 rounded-full px-2 py-0.5 text-xs text-red-300 hover:bg-zinc-700"
              >
                <Trash2 size={13} /> 删除连线
              </button>
            </div>
          )}

          {selected.length === 0 && canvas.nodes.length > 0 && !canvas.longVideoProject?.segmentNodeIds.length && (
            <div data-ui className="pointer-events-none absolute bottom-3 left-1/2 z-10 hidden -translate-x-1/2 whitespace-nowrap rounded-full border border-zinc-800 bg-[#1e1e20]/90 px-3 py-1 text-[11px] text-zinc-400 lg:block">
              {toolMode === "select"
                ? "选择模式：拖空白框选多个节点 · Shift+点击追加 · 空格/中键+拖动平移画布"
                : "抓手模式：拖空白平移画布 · 中键拖动任意位置也可平移 · 切到「选择」可框选多个节点"}
            </div>
          )}

          {/* 左下视图控制（手机默认收起为小按钮，桌面默认展开，均可收起/展开） */}
          <div data-ui className="absolute bottom-safe-offset-3 left-3 z-20 flex max-w-[calc(100%-1.5rem)] flex-col gap-2">
            {hideEdges && (
              <button
                type="button"
                aria-label="连线已隐藏，点击显示连线"
                title="连线已隐藏，点击显示"
                onClick={() => setHideEdges(false)}
                className="flex items-center gap-1.5 self-start rounded-full border border-[#f5c518]/60 bg-[#1e1e20] px-3 py-1.5 text-xs font-medium text-[#f5c518] shadow-lg"
              >
                <EyeOff size={14} /> 连线已隐藏 · 点击显示
              </button>
            )}
            {showMinimap && bottomBarOpen && (
              <Minimap nodes={canvas.nodes} onJump={(node) => locateNode(node)} />
            )}
            {!bottomBarOpen && (
              <button
                type="button"
                aria-expanded={false}
                aria-label="展开底部控制条"
                title="展开底部控制条（选择/抓手、撤销、缩放）"
                onClick={() => setBottomBarOverride(true)}
                className={COLLAPSE_PILL_CLASS}
              >
                <PanelBottom size={14} /> 视图控制 <span className="font-mono text-zinc-400">{Math.round(view.scale * 100)}%</span> <ChevronUp size={14} />
              </button>
            )}
            {bottomBarOpen && (
            <div className="flex max-w-full flex-wrap items-center gap-0.5 rounded-xl border border-zinc-800 bg-[#1e1e20] px-1.5 py-1">
              <button
                type="button"
                aria-label="选择模式：拖空白框选多个节点"
                aria-pressed={toolMode === "select"}
                title="选择模式（V）：拖空白框选多个节点"
                onClick={() => setToolMode("select")}
                className={`flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs ${toolMode === "select" ? "bg-[#3b82f6] font-semibold text-white" : "text-zinc-300 hover:bg-zinc-700"}`}
              >
                <MousePointer2 size={14} /> <span className="hidden sm:inline">选择</span>
              </button>
              <button
                type="button"
                aria-label="抓手模式：拖空白平移画布"
                aria-pressed={toolMode === "hand"}
                title="抓手模式（H）：拖空白平移画布；任意模式下空格+拖动或按住鼠标中键拖动也可平移"
                onClick={() => setToolMode("hand")}
                className={`flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs ${toolMode === "hand" ? "bg-[#3b82f6] font-semibold text-white" : "text-zinc-300 hover:bg-zinc-700"}`}
              >
                <Hand size={14} /> <span className="hidden sm:inline">抓手</span>
              </button>
              <div className="mx-0.5 h-4 w-px bg-zinc-700" />
              <button type="button" aria-label="撤销" onClick={undo} disabled={!historyRef.current.past.length} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30">
                <Undo2 size={15} />
              </button>
              <button type="button" aria-label="重做" onClick={redo} disabled={!historyRef.current.future.length} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700 disabled:opacity-30">
                <Redo2 size={15} />
              </button>
              <div className="mx-0.5 h-4 w-px bg-zinc-700" />
              <button type="button" aria-label="适应视图" title="适应视图（F）：缩放至看清节点与连线（桌面收进全部节点，手机锚定工作流起点）" onClick={() => fitToContent(canvas.nodes)} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700">
                <Maximize2 size={15} />
              </button>
              <button type="button" aria-label="重置视图" title="重置视图" onClick={() => setView({ x: 40, y: 20, scale: 1 })} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700">
                <LocateFixed size={15} />
              </button>
              <button type="button" aria-label={hideEdges ? "显示连线" : "隐藏连线"} aria-pressed={hideEdges} title={hideEdges ? "连线已隐藏，点击显示" : "隐藏连线"} onClick={() => setHideEdges((h) => !h)} className={`rounded-lg p-1.5 hover:bg-zinc-700 ${hideEdges ? "bg-[#f5c518]/20 text-[#f5c518]" : "text-zinc-300"}`}>
                {hideEdges ? <EyeOff size={15} /> : <Eye size={15} />}
              </button>
              <button type="button" aria-label="整理画布" title="整理画布" onClick={arrange} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700">
                <LayoutGrid size={15} />
              </button>
              <button type="button" aria-label="画布小地图" title="小地图" onClick={() => setShowMinimap((s) => !s)} className={`rounded-lg p-1.5 hover:bg-zinc-700 ${showMinimap ? "text-white" : "text-zinc-300"}`}>
                <MapIcon size={15} />
              </button>
              <div className="mx-0.5 h-4 w-px bg-zinc-700" />
              <button
                type="button" aria-label="切换画布背景" title="背景：点阵/网格/空白"
                onClick={() => commit({ ...canvas, background: canvas.background === "dots" ? "grid" : canvas.background === "grid" ? "blank" : "dots" }, { history: false })}
                className="hidden rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-700 sm:block"
              >
                <Layers size={15} />
              </button>
              <input
                type="range" aria-label="缩放滑杆" min={5} max={250} value={Math.round(view.scale * 100)}
                onChange={(e) => setView((v) => ({ ...v, scale: Number(e.target.value) / 100 }))}
                className="hidden w-20 accent-zinc-400 sm:block"
              />
              <button type="button" aria-label="缩小" onClick={() => setView((v) => ({ ...v, scale: Math.max(0.05, v.scale * 0.85) }))} className="rounded-lg px-1.5 py-1 text-sm text-zinc-300 hover:bg-zinc-700">−</button>
              <span className="w-11 text-center font-mono text-xs text-zinc-400">{Math.round(view.scale * 100)}%</span>
              <button type="button" aria-label="放大" onClick={() => setView((v) => ({ ...v, scale: Math.min(2.5, v.scale * 1.18) }))} className="rounded-lg px-1.5 py-1 text-sm text-zinc-300 hover:bg-zinc-700">+</button>
              <div className="mx-0.5 h-4 w-px bg-zinc-700" />
              <button
                type="button"
                aria-expanded={true}
                aria-label="收起底部控制条"
                title="收起底部控制条，只留小按钮"
                onClick={() => setBottomBarOverride(false)}
                className="flex items-center gap-1 rounded-lg px-2 py-1.5 text-xs text-zinc-300 hover:bg-zinc-700"
              >
                <ChevronDown size={14} /> 收起
              </button>
            </div>
            )}
          </div>
        </main>

        {/* ===== 浮动面板（资产/提示词/预设/模型API/历史等，收起后留小按钮） ===== */}
        {panel && panelCollapsed && (
          <button
            type="button"
            data-ui
            data-popover-toggle
            aria-expanded={false}
            aria-label={`展开${PANEL_TITLES[panel]}面板`}
            title={`展开${PANEL_TITLES[panel]}面板`}
            onClick={() => setPanelCollapsed(false)}
            className={`${COLLAPSE_PILL_CLASS} absolute left-16 z-30 sm:left-40 ${topBarOpen ? "top-14" : "top-24"}`}
          >
            {PANEL_TITLES[panel]} <ChevronRight size={14} /> 展开
          </button>
        )}
        {panel && !panelCollapsed && (
          <SidePanel
            panel={panel}
            topBarOpen={topBarOpen}
            onCollapse={() => setPanelCollapsed(true)}
            canvas={canvas}
            mediaNodes={mediaNodes}
            usage={server?.usage}
            quotaGuard={server?.quotaGuard}
            selectedNode={selected.length === 1 ? nodeById.get(selected[0] ?? "") : undefined}
            onClose={() => setPanel(null)}
            onLocate={locateNode}
            onAddFromAsset={(node) => {
              // 从双击/右键菜单打开资产库时，插入到菜单打开的位置；否则落到当前视图中心
              const pos = pendingInsertRef.current ?? centerWorld();
              pendingInsertRef.current = null;
              addNode(node.type, pos, {
                x: Math.round(pos.x - NODE_META[node.type].w / 2),
                y: Math.round(pos.y - 90),
                title: node.title, blobKey: node.blobKey, url: node.url,
                posterBlobKey: node.posterBlobKey, posterUrl: node.posterUrl,
                contentType: node.contentType, prompt: node.prompt, text: node.text,
                duration: node.duration, ratio: node.ratio,
                sourceUrl: node.sourceUrl, sourceLabel: node.sourceLabel,
              });
              showNotice("已添加到画布");
            }}
            onApplyPreset={(presetId) => {
              const preset = canvas.presets.find((p) => p.id === presetId);
              if (!preset) return;
              const pos = centerWorld();
              const idMap = new Map<string, string>();
              const nodes = preset.nodes.map((n) => {
                const id = uid("n");
                idMap.set(n.id, id);
                return { ...n, id, x: Math.round(pos.x + n.x - 160), y: Math.round(pos.y + n.y - 120), status: "idle" as const };
              });
              const edges = preset.edges
                .map((e) => ({ id: uid("e"), from: idMap.get(e.from) ?? "", to: idMap.get(e.to) ?? "" }))
                .filter((e) => e.from && e.to);
              commit({ ...canvas, nodes: [...canvas.nodes, ...nodes], edges: [...canvas.edges, ...edges] });
              setSelected(nodes.map((n) => n.id));
              setPanel(null);
              showNotice("工具组已应用到画布，补上提示词即可生成");
            }}
            onDeletePreset={(presetId) => commit({ ...canvas, presets: canvas.presets.filter((p) => p.id !== presetId) })}
            onUpdateNode={updateNode}
            showNotice={showNotice}
            balance={server?.balance ?? null}
            balanceRefresh={server?.balanceRefresh ?? null}
            projects={server?.projects ?? []}
            projectId={server?.projectId ?? 0}
            onProjectsChanged={() => { versionRef.current = 0; dirtyRef.current = false; void queryClient.invalidateQueries({ queryKey: ["state"] }); }}
            onInsertPrompt={(prompt) => {
              const target = selected.map((id) => nodeById.get(id)).find((n) => n && (n.type === "image" || n.type === "video" || n.type === "config" || n.type === "text"));
              if (target?.type === "text") { updateNode(target.id, { text: prompt }); showNotice(`提示词已填入文本节点「${target.title}」`); }
              else if (target) { updateNode(target.id, { prompt }); showNotice(`提示词已填入「${target.title}」`); }
              else { addNode("image", undefined, { prompt, title: "提示词生图" }); showNotice("已新建图片节点并填入提示词"); }
              setPanel(null);
            }}
            promptFavorites={canvas.promptFavorites ?? []}
            onAddPromptFavorite={addPromptFavorite}
            onDeletePromptFavorite={(id) => commit({ ...canvas, promptFavorites: (canvas.promptFavorites ?? []).filter((f) => f.id !== id) })}
            onInsertPromptToAgent={insertPromptToAgent}
            providers={providers}
            modelRoutes={modelRoutes}
            presetBusyId={presetBusyId}
            onAddPresetToCurrent={(preset) => void applyBuiltinPreset(preset, "current")}
            onNewProjectFromPreset={(preset) => void applyBuiltinPreset(preset, "newProject")}
            onProvidersChanged={() => { void queryClient.invalidateQueries({ queryKey: ["state"] }); }}
            onExportProject={() => {
              const blob = new Blob([JSON.stringify({ name: projectName, canvas }, null, 2)], { type: "application/json" });
              const a = document.createElement("a");
              a.href = URL.createObjectURL(blob);
              a.download = `${projectName.replace(/[\\/:*?"<>|]/g, "_") || "canvas"}.canvas.json`;
              a.click();
              URL.revokeObjectURL(a.href);
            }}
            onImportProject={() => importInputRef.current?.click()}
          />
        )}

        {/* ===== 右侧 Agent（手机默认收起为右上角小按钮，桌面默认展开） ===== */}
        {!agentOpen && (
          <button
            type="button"
            data-ui
            aria-expanded={false}
            aria-label="展开 Agent 面板"
            title="展开 Agent 面板"
            onClick={() => setAgentOpen(true)}
            className={`${COLLAPSE_PILL_CLASS} absolute right-3 top-3 z-30`}
          >
            <PanelRight size={14} /> Agent <ChevronLeft size={14} /> 展开
          </button>
        )}
        <AgentPanel
          open={agentOpen}
          onClose={() => setAgentOpen(false)}
          chat={server?.chat ?? []}
          nodes={canvas.nodes}
          selectedNode={selected.length === 1 ? nodeById.get(selected[0] ?? "") : undefined}
          onUpload={() => { replaceTargetRef.current = null; fileInputRef.current?.click(); }}
          showNotice={showNotice}
          skills={[...BUILTIN_SKILLS, ...canvas.skills]}
          onSaveSkill={(skill) => commit({ ...canvas, skills: [...canvas.skills.filter((x) => x.id !== skill.id), skill] })}
          onDeleteSkill={(id) => commit({ ...canvas, skills: canvas.skills.filter((x) => x.id !== id) })}
          materialCandidates={canvas.materialCandidates}
          materialQuery={canvas.materialQuery}
          draftPrompt={agentDraft}
          preferredSessionId={canvas.longVideoProject?.sessionId}
          onInsertTextNode={(text) => { addNode("text", undefined, { text, title: text.slice(0, 24) || "Agent 文本" }); showNotice("已插入画布文本节点"); }}
          onPasteImage={(file) => void uploadFiles([file])}
        />
      </div>

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*,video/*,audio/*"
        multiple
        className="hidden"
        aria-label="上传本地文件"
        onChange={(e) => {
          if (e.target.files?.length) {
            void uploadFiles(
              e.target.files,
              replaceTargetRef.current ? undefined : pendingInsertRef.current ?? undefined,
              replaceTargetRef.current ?? undefined,
            );
          }
          replaceTargetRef.current = null;
          pendingInsertRef.current = null;
          e.target.value = "";
        }}
      />
      <input
        ref={refFileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        aria-label="添加参考图"
        onChange={(e) => {
          const file = e.target.files?.[0];
          const target = refUploadTargetRef.current;
          e.target.value = "";
          refUploadTargetRef.current = null;
          if (file && target) void addReferenceFromFile(file, target);
        }}
      />
      <input
        ref={importInputRef}
        type="file"
        accept="application/json,.json"
        className="hidden"
        aria-label="导入画布 JSON"
        onChange={(e) => {
          const file = e.target.files?.[0];
          e.target.value = "";
          if (!file) return;
          void (async () => {
            try {
              const parsed = JSON.parse(await file.text()) as { name?: string; canvas?: CanvasData };
              if (!parsed.canvas || !Array.isArray(parsed.canvas.nodes)) throw new Error("不是有效的画布 JSON");
              const res = await api.createProject({ imported: true, name: (parsed.name ?? file.name.replace(/\.json$/, "")).slice(0, 80) || "导入项目", canvas: { ...parsed.canvas, edges: Array.isArray(parsed.canvas.edges) ? parsed.canvas.edges : [], presets: parsed.canvas.presets ?? [], skills: parsed.canvas.skills ?? [], background: parsed.canvas.background ?? "dots", materialCandidates: parsed.canvas.materialCandidates ?? [], materialQuery: parsed.canvas.materialQuery ?? "", sessionStates: parsed.canvas.sessionStates ?? [], promptFavorites: parsed.canvas.promptFavorites ?? [], quotaGuard: { autoResumeEnabled: true, autoResumeExplicit: false, autoResumeUpdatedAt: 0, frozen: true } } });
              if (res.ok) { versionRef.current = 0; dirtyRef.current = false; await queryClient.invalidateQueries({ queryKey: ["state"] }); showNotice(res.quotaFrozen ? "项目已导入并切换：自动续跑已冻结，确认预计消耗后才生成" : "项目已导入并切换（自动续跑默认开启、未授权批次仍需确认）"); }
            } catch (err) {
              showNotice(err instanceof Error ? err.message : "导入失败");
            }
          })();
        }}
      />
      {commandOpen && (() => {
        const commands: { label: string; hint: string; fn: () => void }[] = [
          { label: "打开预设画布", hint: "25 个工作流预设", fn: () => togglePanel("presets") },
          { label: "新建图片节点", hint: "画布中心", fn: () => addNode("image") },
          { label: "新建文本节点", hint: "剧本/分镜/设定", fn: () => addNode("text") },
          { label: "新建视频节点", hint: "单段最长 30 秒 · 默认 30 秒", fn: () => addNode("video") },
          { label: "新建生成配置节点", hint: "批量生图/文本", fn: () => addNode("config") },
          { label: "新建音频节点", hint: "配音/BGM 说明", fn: () => addNode("audio") },
          { label: "上传本地文件", hint: "图片/视频/音频", fn: () => { replaceTargetRef.current = null; fileInputRef.current?.click(); } },
          { label: "适应视图", hint: "F", fn: () => fitToContent(canvas.nodes) },
          { label: "整理画布", hint: "按连线从左到右", fn: arrange },
          { label: "撤销", hint: "Ctrl/⌘ Z", fn: undo },
          { label: "重做", hint: "Ctrl/⌘ Shift Z", fn: redo },
          { label: "资产库", hint: "已生成/上传媒体", fn: () => togglePanel("assets") },
          { label: "提示词库", hint: "可填入节点", fn: () => togglePanel("prompts") },
          { label: "模型分类 / API", hint: "图片/视频/文本/音频各选渠道，默认 Muse", fn: () => togglePanel("providers") },
          { label: "项目管理", hint: "导入/导出 JSON", fn: () => togglePanel("projects") },
          { label: "生成历史", hint: "用量流水", fn: () => togglePanel("history") },
          { label: "快捷键", hint: "全部快捷键", fn: () => togglePanel("shortcuts") },
          { label: "打开/关闭 Agent 面板", hint: "右侧对话", fn: () => setAgentOpen((o) => !o) },
        ];
        const q = commandQuery.trim().toLowerCase();
        const list = commands.filter((c) => !q || `${c.label}${c.hint}`.toLowerCase().includes(q));
        return (
          <div data-ui className="fixed inset-0 z-[60] flex items-start justify-center bg-black/50 px-3 pt-[12dvh]" onPointerDown={() => setCommandOpen(false)}>
            <div
              role="dialog" aria-label="命令面板"
              className="w-full max-w-md rounded-2xl border border-zinc-700 bg-[#1e1e20] p-2 shadow-2xl"
              onPointerDown={(e) => e.stopPropagation()}
            >
              <input
                aria-label="搜索命令"
                autoFocus
                value={commandQuery}
                onChange={(e) => setCommandQuery(e.target.value)}
                placeholder="搜索命令：预设、节点、整理、资产…（Esc 关闭）"
                className="w-full rounded-xl bg-[#141415] px-3 py-2.5 text-sm outline-none placeholder:text-zinc-600"
              />
              <ul className="scroll-thin mt-1.5 max-h-[52dvh] overflow-y-auto">
                {list.map((c) => (
                  <li key={c.label}>
                    <button
                      type="button"
                      onClick={() => { setCommandOpen(false); c.fn(); }}
                      className="flex w-full items-center gap-2 rounded-lg px-3 py-2 text-left text-sm text-zinc-200 hover:bg-zinc-800"
                    >
                      <span className="min-w-0 flex-1 truncate">{c.label}</span>
                      <span className="shrink-0 text-xs text-zinc-500">{c.hint}</span>
                    </button>
                  </li>
                ))}
                {list.length === 0 && <li className="px-3 py-2 text-sm text-zinc-500">没有匹配的命令</li>}
              </ul>
            </div>
          </div>
        );
      })()}
      {notice && (
        <div data-ui role="status" aria-live="polite" className="fixed bottom-safe-offset-5 left-1/2 z-50 max-w-[90vw] -translate-x-1/2 rounded-full bg-zinc-100 px-4 py-2 text-center text-sm text-zinc-900 shadow-2xl">
          {notice}
        </div>
      )}
      {stateQuery.isError && server && (
        <div data-ui className="pointer-events-none fixed left-1/2 top-14 z-50 flex max-w-[90vw] -translate-x-1/2 items-center gap-2 rounded-full bg-zinc-800/95 px-4 py-2 text-center text-xs text-zinc-200 shadow-2xl">
          <Loader2 size={13} className="animate-spin" />
          画布同步暂时中断，正在自动重试（本地画布不受影响）
        </div>
      )}
    </div>
  );
}

/* ================= 节点卡片 =================
   常态（未单选）：只显示标题行 + 媒体缩略图/内容摘要 + 左右连接点，画布保持干净；
   单选时才在节点上方浮出工具条、下方浮出生成面板（浮层不改变节点尺寸、不挤动其他节点）。 */
// 视频画面区（2026-12-10.1）：直连恢复为默认播放路径。
// 新旧对比定性（本轮实测，区分已证实与推断）：
// 【已证实·媒体没变】对生产资产逐个 ffprobe+原子扫描对比：早期能直连
// 播的（12-06 异兽、12-09 上午奥特曼/外星人/小女孩）与近期被报不能播
// 的宠物 6 段（12-09 15:01–15:21 生成）全部同为 H.264 High yuv420p
// 1280×720 + AAC-LC、10.0 秒、moov 在 mdat 之前（faststart）、
// ftyp/uuid/moov/free/mdat 同构，大小 3.2–9.4MB、码率 4.8–7.5Mbps
// 无系统性差异；blobKey 形式（videos/v_*.mp4）、直连地址形式
// （./blobs/<base64(存储键)>）、contentType、生成落库路径（面板/
// Agent/任务链都走 completeVideoNode 同一回写）新旧一致，poster
// 字段新旧都有。变的不是媒体、不是地址、不是生成路径。
// 【已证实·变的是播放代码】.13 之前播放器是原生直连 <video src>
// + controls，用户实播正常；.13 引入「waiting 后 6 秒 readyState<3
// 即判直连失败」——慢网关下 7–9MB 文件 6 秒内 readyState 到不了 3
// 是常态，这是把「加载慢」误判成「直连失败」，用户截图里的「直接
// 播放失败，正在换用兼容模式」就是这个误判的产物；.14 的 fetch
// 兜底同走网关且无超时，卡死在 0:00；.15 索性删掉直连、只剩分块
// 通道——「不能直连」从此变成播放器自己不再尝试直连。同期画布
// 状态轮询（getState）不打断 video 加载：VideoFrame 复位只依赖
// [url, blobKey] 两个稳定字符串，轮询换节点对象引用不触发复位。
// 【2026-12-16.3 方案·分块优先】直连优先被用户再次实报「查看
// 加载不成功」后推翻（见文件头媒体通道注释）：展开节点即经
// action 分块通道预加载（MB 进度可见），点播放只等剩余分块、
// 加载中点播放会排队自动开播；分块整体失败才退直连一次，
// 直连 20 秒恒无数据或 error 才落本节点失败面板（重新加载/
// 下载后本地播放）。未展开时不挂 <video>、只显示服务端海报帧，
// 画布上几十个视频节点不并发发请求。原生 controls 在 CSS
// transform 缩放容器里命中不可靠（.13 定性），故保留真实 DOM
// 播放按钮 + 点画面切换播放/暂停与原生控件并存。
function VideoFrame(props: { node: CanvasNode; expanded: boolean; onAspect: (a: number) => void }) {
  const { node } = props;
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const [mode, setMode] = useState<"idle" | "direct" | "chunk" | "failed">("idle");
  const [objectSrc, setObjectSrc] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [loadNote, setLoadNote] = useState("");
  const [failReason, setFailReason] = useState("");
  const attemptRef = useRef(0);
  const wantPlayRef = useRef(false);
  const progressRef = useRef(false);
  const directStartRef = useRef(0);
  const chunkReloadedRef = useRef(false);
  const chunkLoadingRef = useRef(false);
  const directTriedRef = useRef(false);
  useEffect(() => {
    attemptRef.current += 1;
    wantPlayRef.current = false;
    progressRef.current = false;
    chunkReloadedRef.current = false;
    chunkLoadingRef.current = false;
    directTriedRef.current = false;
    setMode("idle"); setObjectSrc(null); setPlaying(false);
    setLoadNote(""); setFailReason("");
  }, [node.url, node.blobKey]);
  const failWith = useCallback((reason: string) => {
    chunkLoadingRef.current = false;
    setLoadNote("");
    setFailReason(reason);
    setMode("failed");
  }, []);
  // 最后兜底：直连地址挂 <video src>。生产 WebView 里直连不可靠
  // （两轮实报），只在分块通道整体失败后才试一次。
  const startDirect = useCallback((reason?: string) => {
    if (!node.url || directTriedRef.current) {
      failWith(reason ?? "视频加载失败");
      return;
    }
    directTriedRef.current = true;
    attemptRef.current += 1;
    progressRef.current = false;
    setObjectSrc(null);
    setFailReason("");
    setLoadNote("正在直连加载视频…");
    setMode("direct");
  }, [node.url, failWith]);
  // 主通道：action 分块取字节 → 本地 object URL（字节已逐块校验）。
  // 展开节点即预加载；重复调用（预加载+点播放）只搬一次。
  const startChunkLoad = useCallback((force = false) => {
    if (!node.blobKey) { startDirect("这段视频缺少服务端文件引用，无法加载"); return; }
    if (chunkLoadingRef.current && !force) return;
    chunkLoadingRef.current = true;
    const attempt = ++attemptRef.current;
    setMode("chunk");
    setFailReason("");
    setLoadNote("正在加载视频…");
    const task = loadMediaObjectUrl(node.blobKey, node.contentType ?? "video/mp4", (loaded, total) => {
      if (attemptRef.current !== attempt) return;
      setLoadNote(`正在加载视频… ${(loaded / 1048576).toFixed(1)} / ${(total / 1048576).toFixed(1)} MB`);
    });
    void task
      .then((url) => {
        if (attemptRef.current !== attempt) return;
        chunkLoadingRef.current = false;
        setLoadNote("");
        setObjectSrc(url);
      })
      .catch((e) => {
        if (attemptRef.current !== attempt) return;
        chunkLoadingRef.current = false;
        startDirect(`视频加载失败：${e instanceof Error ? e.message : "未知错误"}`);
      });
  }, [node.blobKey, node.contentType, startDirect]);
  // 展开（选中查看）即预加载：用户点播放时通常已就绪或只剩尾块，
  // 不再点完播放才开始等。未展开不预加载，画布多节点不并发搬运。
  useEffect(() => {
    if (props.expanded && mode === "idle" && node.blobKey) startChunkLoad();
  }, [props.expanded, mode, node.blobKey, startChunkLoad]);
  // 直连看门狗（仅兜底路径）：20 秒恒无数据即判直连失败，
  // 落本节点失败面板，不再让用户对着转圈猜。
  useEffect(() => {
    if (mode !== "direct") return;
    directStartRef.current = Date.now();
    const t = window.setInterval(() => {
      const v = videoRef.current;
      if (!v || progressRef.current) return;
      if (v.readyState >= 2 || (v.buffered.length > 0 && v.buffered.end(0) > 0)) {
        progressRef.current = true;
        return;
      }
      if (Date.now() - directStartRef.current > 20_000) {
        window.clearInterval(t);
        failWith("直连加载超时（20 秒无数据）");
      }
    }, 2000);
    return () => window.clearInterval(t);
  }, [mode, failWith]);
  const retryAll = () => {
    if (node.blobKey) invalidateMediaObjectUrl(node.blobKey);
    chunkReloadedRef.current = false;
    chunkLoadingRef.current = false;
    directTriedRef.current = false;
    wantPlayRef.current = true;
    startChunkLoad(true);
  };
  const togglePlay = () => {
    if (mode === "failed") { retryAll(); return; }
    const v = videoRef.current;
    if (!v) {
      // 还没有 <video>（分块加载中或未开始）：排队，数据到齐自动播。
      wantPlayRef.current = true;
      if (mode === "idle") startChunkLoad();
      return;
    }
    if (v.paused || v.ended) {
      wantPlayRef.current = true;
      void v.play().catch((e: unknown) => {
        // play() 被拒：只有「不支持/无源」类才算真实失败；
        // AbortError（被暂停打断）/NotAllowedError 不判死。
        const name = e instanceof Error ? e.name : "";
        if (name === "NotSupportedError" && !progressRef.current) {
          if (mode === "chunk") startDirect("视频数据已取回但仍无法解码播放");
          else failWith("当前环境不支持播放这段视频");
        }
      });
    } else {
      wantPlayRef.current = false;
      v.pause();
    }
  };
  const markProgress = () => {
    progressRef.current = true;
    setLoadNote("");
  };
  const handleVideoError = () => {
    const v = videoRef.current;
    const code = v?.error?.code ?? 0;
    if (mode === "chunk") {
      // object URL 被缓存淘汰 revoke 后再播会报错：清掉重走一次
      // 通道；重走后仍报错则退直连一次，再不行落失败面板。
      if (!chunkReloadedRef.current && node.blobKey) {
        chunkReloadedRef.current = true;
        invalidateMediaObjectUrl(node.blobKey);
        setObjectSrc(null);
        chunkLoadingRef.current = false;
        startChunkLoad(true);
        return;
      }
      startDirect("视频数据已取回但仍无法解码播放");
      return;
    }
    if (mode === "direct") {
      if (progressRef.current) {
        failWith("播放中断（视频数据读取出错），可重新加载或下载后本地播放");
        return;
      }
      // 真实 error 事件（带 code）才判直连失败；无 code 的空 error
      // 多为挂载/卸载竞态，交给看门狗按 readyState 复核，不误杀。
      if (code) failWith("直连播放失败");
    }
  };
  const activeSrc = mode === "direct" ? node.url : mode === "chunk" ? objectSrc : null;
  return (
    <>
      {activeSrc ? (
        <video
          ref={videoRef}
          src={activeSrc}
          poster={node.posterUrl}
          controls={props.expanded}
          playsInline
          preload="auto"
          className={`h-full w-full object-cover ${props.expanded ? "" : "pointer-events-none"}`}
          onClick={props.expanded ? () => togglePlay() : undefined}
          onPlay={() => setPlaying(true)}
          onPause={() => setPlaying(false)}
          onPlaying={() => { setPlaying(true); markProgress(); }}
          onCanPlay={markProgress}
          onTimeUpdate={(e) => { if (e.currentTarget.currentTime > 0) markProgress(); }}
          onLoadedMetadata={(e) => {
            const v = e.currentTarget;
            if (v.videoWidth && v.videoHeight) props.onAspect(v.videoWidth / v.videoHeight);
          }}
          onLoadedData={() => {
            markProgress();
            if (wantPlayRef.current) {
              const v = videoRef.current;
              if (v && v.paused) void v.play().catch(() => undefined);
            }
          }}
          onError={handleVideoError}
        />
      ) : node.posterUrl || node.posterBlobKey ? (
        <RobustMediaImage
          src={node.posterUrl}
          blobKey={node.posterBlobKey}
          contentType="image/jpeg"
          alt={node.title}
          onAspect={props.onAspect}
        />
      ) : (
        <span className="absolute inset-0 flex items-center justify-center bg-[#141415]">
          <Video size={26} className="text-zinc-700" />
        </span>
      )}
      {props.expanded && !playing && (mode === "idle" || (mode === "chunk" && !objectSrc)) && (
        <button
          type="button"
          aria-label="播放视频"
          title="播放"
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); togglePlay(); }}
          className="absolute inset-0 z-10 flex items-center justify-center bg-black/25"
        >
          <span className="flex h-14 w-14 items-center justify-center rounded-full bg-black/65 text-white">
            <Play size={24} className="ml-1" />
          </span>
        </button>
      )}
      {props.expanded && loadNote && mode !== "failed" && (
        <span className="pointer-events-none absolute inset-x-0 top-1.5 z-10 flex justify-center">
          <span className="flex items-center gap-1.5 rounded bg-black/70 px-2 py-0.5 text-[11px] text-zinc-200">
            <Loader2 size={11} className="animate-spin" /> {loadNote}
          </span>
        </span>
      )}
      {props.expanded && mode === "failed" && (
        <span className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-[#141415]/92 px-3 text-center">
          <span className="text-[11px] leading-relaxed text-zinc-400">
            视频播放失败{failReason ? `（${failReason}）` : ""}。文件本身还在，可下载后本地播放。
          </span>
          <span className="flex items-center gap-2">
            <button
              type="button"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); retryAll(); }}
              className="rounded-full bg-zinc-700 px-3 py-1 text-[11px] font-medium text-zinc-100"
            >
              重新加载
            </button>
            <button
              type="button"
              aria-label="下载视频"
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); void downloadMediaFile(node); }}
              className="rounded-full bg-zinc-100 px-3 py-1 text-[11px] font-medium text-zinc-900"
            >
              下载视频
            </button>
          </span>
        </span>
      )}
    </>
  );
}

function NodeCard(props: {
  node: CanvasNode;
  allNodes: CanvasNode[];
  edges: CanvasEdge[];
  selected: boolean;
  expanded: boolean;
  // 编辑面板展开态：手机默认收起（只留「展开编辑」小按钮）、桌面默认展开，
  // 均可点按钮切换；compactEditor 时面板按屏幕尺寸反缩放，不随画布缩放变小。
  editorOpen: boolean;
  compactEditor: boolean;
  viewScale: number;
  onToggleEditor: () => void;
  viewSig: string;
  generating: boolean;
  onPointerDown: (e: React.PointerEvent, node: CanvasNode) => void;
  onPortPointerDown: (e: React.PointerEvent, node: CanvasNode) => void;
  onUpdate: (patch: Partial<CanvasNode>) => void;
  onGenerateImage: () => void;
  onGenerateVideo: () => void;
  onAiText: (mode: "expand" | "storyboard" | "polish") => void;
  onGenerateAudio: () => void;
  providers: PublicProvider[];
  modelRoutes: ModelRoutePublic[];
  onRetryWithMuse: () => void;
  onOpenProviders: () => void;
  onUpload: () => void;
  dimmed?: boolean;
  onResizePointerDown: (e: React.PointerEvent, node: CanvasNode) => void;
  onBatchGenerate: () => void;
  onCropToNew: (items: { dataUrl: string; suffix: string }[]) => void;
  onMultiAngle: () => void;
  onRetryMerge: () => void;
  onExtractFrame: () => void;
  onAddReference: () => void;
  onRemoveRef: (refNodeId: string, label: string) => void;
  onDelete: () => void;
  onDuplicate: () => void;
  onRestoreVersion: (versionId: string) => void;
  restoringVersion: boolean;
  onFavoritePrompt: () => void;
  promptFavorited: boolean;
}) {
  const { node } = props;
  const meta = NODE_META[node.type];
  const Icon = meta.icon;
  const isGenerating = node.status === "generating";
  const expanded = props.expanded;
  const showEditor = expanded && props.editorOpen;
  // 手机上编辑浮层反缩放回屏幕尺寸：画布 fit 到 16% 时面板文字/按钮仍可读可点
  const editorCounterScale = props.compactEditor ? 1 / Math.max(0.05, props.viewScale) : 1;

  const rootRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [adj, setAdj] = useState<{ shift: number; above: boolean }>({ shift: 0, above: false });
  const [panelW, setPanelW] = useState(560);
  const [panelMaxH, setPanelMaxH] = useState(640);
  const [aspect, setAspect] = useState<number | null>(null);

  useEffect(() => { setAspect(null); }, [node.url]);

  // 展开的工具条/面板贴近视口边缘时自动收进可见区：水平平移让面板不出左右界，
  // 节点下方空间不足且上方更宽裕时把面板翻到节点上方（工具条随之换到下方）。
  useLayoutEffect(() => {
    if (!showEditor) {
      setAdj((p) => (p.shift === 0 && !p.above ? p : { shift: 0, above: false }));
      return;
    }
    const root = rootRef.current;
    const panel = panelRef.current;
    if (!root || !panel) return;
    const rr = root.getBoundingClientRect();
    const pr = panel.getBoundingClientRect();
    const scale = rr.width / Math.max(1, node.w) || 1;
    // 面板在画布区（main）内渲染、会被其 overflow 裁切，钳制范围以画布区
    // 为准而不是整个窗口，否则手机上左半截会被左侧工具栏挡住。
    const mainRect = root.closest("main")?.getBoundingClientRect();
    const boundLeft = mainRect?.left ?? 0;
    const boundRight = mainRect?.right ?? window.innerWidth;
    // 手机反缩放模式下面板宽高直接用屏幕像素（transform 再放大回屏幕尺寸）；
    // 桌面保持画布坐标换算。两种模式都封顶不超画布区、内部滚动。
    const fitW = props.compactEditor
      ? Math.min(560, Math.max(260, boundRight - boundLeft - 16))
      : Math.min(560, Math.max(300, (boundRight - boundLeft - 16) / scale));
    setPanelW((p) => (Math.abs(p - fitW) < 1 ? p : Math.round(fitW)));
    const fitH = props.compactEditor
      ? Math.max(240, Math.min(640, window.innerHeight - 120))
      : Math.max(240, (window.innerHeight - 96) / scale);
    setPanelMaxH((p) => (Math.abs(p - fitH) < 1 ? p : Math.round(fitH)));
    const baseCenter = rr.left + rr.width / 2;
    const half = pr.width / 2;
    let clamped = baseCenter + adj.shift * scale;
    if (clamped - half < boundLeft + 8) clamped = boundLeft + half + 8;
    if (clamped + half > boundRight - 8) clamped = boundRight - 8 - half;
    const shift = (clamped - baseCenter) / scale;
    const above = window.innerHeight - rr.bottom < pr.height + 16 && rr.top > window.innerHeight - rr.bottom;
    setAdj((p) => (Math.abs(p.shift - shift) < 0.5 && p.above === above ? p : { shift, above }));
  });

  if (node.type === "group") {
    let memberCount = 0;
    try { memberCount = (JSON.parse(node.sceneJson ?? "[]") as string[]).length; } catch { memberCount = 0; }
    return (
      <div
        data-node-id={node.id}
        onPointerDown={(e) => props.onPointerDown(e, node)}
        className={`absolute cursor-grab rounded-2xl border-2 border-dashed bg-[#3b82f6]/5 active:cursor-grabbing ${props.selected ? "border-[#3b82f6]" : "border-zinc-700"}`}
        style={{ left: node.x, top: node.y, width: node.w, height: 460 }}
      >
        <div className="flex items-center gap-2 px-3 py-2">
          <Layers size={14} className="text-zinc-400" />
          <input
            aria-label="分组名称"
            {...FIELDS.saveCanvas.canvas.nodes.title}
            value={node.title}
            onChange={(e) => props.onUpdate({ title: e.target.value })}
            className="min-w-0 flex-1 bg-transparent text-sm font-medium text-zinc-200 outline-none"
          />
          <span className="text-[11px] text-zinc-500">{memberCount} 个节点 · 拖动整体移动</span>
        </div>
        <Port onPointerDown={(e) => props.onPortPointerDown(e, node)} />
      </div>
    );
  }

  const fallbackAspect = node.ratio === "portrait" ? 9 / 16 : node.ratio === "square" ? 1 : 16 / 9;
  const mediaAspect = aspect && Number.isFinite(aspect) && aspect > 0.05 ? aspect : fallbackAspect;
  // @ 引用序列（媒体部分进参考行，带编号角标，与提示词 @标签一一对应）
  const mentionRefs = buildMentionRefs(node, props.allNodes, props.edges);
  const mediaRefs = mentionRefs.filter((r) => r.kind === "image" || r.kind === "video" || r.kind === "audio");
  const upstreamCount = props.edges.filter((e) => e.to === node.id).length;
  const firstRefNode = props.allNodes.find((n) => n.id === node.refFirst && n.url);
  const lastRefNode = props.allNodes.find((n) => n.id === node.refLast && n.url);
  const hasError = node.status === "error" && Boolean(node.error);

  const toolBtn = "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700";
  const iconToolBtn = "flex shrink-0 items-center justify-center whitespace-nowrap rounded-full p-1.5 text-zinc-200 hover:bg-zinc-700";
  const frameRing = props.selected ? "ring-2 ring-[#3b82f6]" : "ring-1 ring-zinc-800";
  const boxRing = props.selected ? "border-[#3b82f6]" : "border-zinc-800";

  const errorBadge = hasError ? (
    <span className="absolute bottom-1.5 left-1.5 z-10 max-w-[85%] truncate rounded bg-red-950/85 px-1.5 py-0.5 text-[10px] text-red-200" title={node.error}>
      生成失败，点击节点查看
    </span>
  ) : null;

  const sourceLine = node.sourceLabel ? (
    <p className="mb-2 flex items-center gap-1 text-[11px] leading-relaxed text-zinc-500" title={node.sourceUrl ?? node.sourceLabel}>
      <span className="min-w-0 truncate">素材来源：{node.sourceLabel}</span>
      {node.sourceUrl && (
        <>
          <span aria-hidden="true">·</span>
          <a
            href={node.sourceUrl}
            target="_blank"
            rel="noreferrer"
            className="shrink-0 text-zinc-300 underline decoration-zinc-600 underline-offset-2 hover:text-white"
            onPointerDown={(e) => e.stopPropagation()}
            onClick={(e) => e.stopPropagation()}
          >
            来源页面
          </a>
        </>
      )}
    </p>
  ) : null;

  // 失败提示按错误类型给下一步：参考图/解码类错误改提示词没用，明确指向素材；
  // 错误文案本身已带处理指引（含「请」）时不再叠加后缀。
  const errorText = node.error ?? "";
  const errorHint = errorText.includes("请")
    ? ""
    : /参考图|解码|decoded/i.test(errorText)
      ? "（参考图有问题：请重新生成或更换参考图后再试，不是提示词的问题）"
      : "（可修改提示词后重试）";
  // 失败时间随错误一起展示：修复前留下的旧错误与刚刚的新失败一眼可辨，
  // 不会再把旧错误误当成「修了还失败」。
  const errorTime = node.errorAt
    ? (() => {
        const d = new Date(node.errorAt);
        const pad = (n: number) => String(n).padStart(2, "0");
        return `${d.getMonth() + 1}月${d.getDate()}日 ${pad(d.getHours())}:${pad(d.getMinutes())}`;
      })()
    : "";
  const nodeModality: Modality | null = node.type === "image" ? "image"
    : node.type === "video" ? "video"
      : node.type === "text" ? "text"
        : node.type === "audio" ? "audio"
          : node.type === "config" ? (node.genMode === "text" ? "text" : "image")
            : null;
  const nodeRoute = nodeModality
    ? effectiveRoute(node, nodeModality, props.providers, props.modelRoutes)
    : null;
  const errorBlock = hasError ? (
    <div className="mt-2 rounded-lg bg-red-950/60 px-2.5 py-2 text-xs leading-relaxed text-red-300">
      <p>生成失败{errorTime ? `（${errorTime}）` : ""}：{errorText}{errorHint}</p>
      {nodeRoute?.isApi && node.type !== "audio" && (
        <button
          type="button"
          onClick={props.onRetryWithMuse}
          className="mt-1.5 rounded-full bg-zinc-100 px-3 py-1.5 text-[11px] font-semibold text-zinc-900 hover:bg-white"
        >
          改用 Muse 原生重试{node.type === "text" ? "（切换后点上方按钮）" : ""}
        </button>
      )}
      {nodeRoute?.isApi && (
        <span className="ml-2 text-[11px] text-red-300/70">刚才走的是 {nodeRoute.label}，没有自动改走 Muse</span>
      )}
      {node.autoRetryNote && (
        <p className="mt-1 text-[11px] leading-relaxed text-sky-300">{node.autoRetryNote}</p>
      )}
    </div>
  ) : null;

  return (
    <div
      ref={rootRef}
      data-node-id={node.id}
      onPointerDown={(e) => props.onPointerDown(e, node)}
      className={`absolute transition-opacity ${props.dimmed ? "opacity-40" : ""}`}
      style={{ left: node.x, top: node.y, width: node.w, zIndex: expanded ? 40 : props.selected ? 20 : undefined }}
    >
      {/* 标题行：常态小字标题；展开后可直接改名 */}
      <div className="flex h-6 cursor-grab items-center gap-1.5 px-0.5 active:cursor-grabbing">
        <Icon size={13} className="shrink-0 text-zinc-500" />
        {showEditor ? (
          <input
            aria-label="节点名称"
            {...FIELDS.saveCanvas.canvas.nodes.title}
            value={node.title}
            onChange={(e) => props.onUpdate({ title: e.target.value })}
            className="min-w-0 flex-1 bg-transparent text-xs font-medium text-zinc-100 outline-none"
          />
        ) : (
          <span className="min-w-0 flex-1 truncate text-xs text-zinc-400">{node.title}</span>
        )}
        {hasError && !expanded && (
          <span className="shrink-0 rounded bg-red-950/80 px-1.5 py-0.5 text-[10px] text-red-300">失败</span>
        )}
      </div>

      {/* ===== 常态内容：只有缩略图 / 内容摘要 ===== */}
      {node.type === "image" && (
        <div className={`relative overflow-hidden rounded-xl bg-[#141415] ${frameRing}`} style={{ aspectRatio: String(mediaAspect) }}>
          {node.url || node.blobKey ? (
            <>
              <RobustMediaImage
                src={node.url}
                blobKey={node.blobKey}
                contentType={node.contentType}
                alt={node.title}
                onAspect={setAspect}
              />
              {node.overlay && (
                <span className="absolute bottom-2 left-0 right-0 text-center text-lg font-bold text-white [text-shadow:0_1px_6px_rgba(0,0,0,0.9)]">
                  {node.overlay}
                </span>
              )}
            </>
          ) : (
            <div className="flex h-full w-full items-center justify-center">
              <ImageIcon size={30} className="text-zinc-700" />
            </div>
          )}
          {isGenerating && <GeneratingOverlay node={node} allNodes={props.allNodes} />}
          {errorBadge}
        </div>
      )}

      {node.type === "video" && (
        <div className={`relative overflow-hidden rounded-xl bg-[#141415] ${frameRing}`} style={{ aspectRatio: String(mediaAspect) }}>
          {node.url ? (
            <>
              {(node.posterUrl || node.posterBlobKey) && !expanded ? (
                // 常态优先渲染服务端海报帧；直连失败自动走分块通道。
                // 展开后换成真正的 <video> 播放器（带 controls 与 poster）。
                <RobustMediaImage
                  src={node.posterUrl}
                  blobKey={node.posterBlobKey}
                  contentType="image/jpeg"
                  alt={node.title}
                  onAspect={setAspect}
                />
              ) : (
                <VideoFrame node={node} expanded={expanded} onAspect={setAspect} />
              )}
              {!expanded && !isGenerating && (
                <span className="pointer-events-none absolute inset-0 flex items-center justify-center">
                  <span className="flex h-11 w-11 items-center justify-center rounded-full bg-black/55 text-white">
                    <Play size={18} className="ml-0.5" />
                  </span>
                </span>
              )}
              {!expanded && node.duration ? (
                <span className="absolute bottom-1.5 right-1.5 rounded bg-black/65 px-1.5 py-0.5 text-[10px] text-zinc-100">
                  {(node.clips?.length ?? 0) >= 2 ? `共 ${node.duration} 秒` : `${node.duration} 秒`}
                </span>
              ) : null}
            </>
          ) : (
            <div className="flex h-full w-full flex-col items-center justify-center gap-1.5">
              <Video size={30} className="text-zinc-700" />
              {/* 待生成必须明示：只有摄像机图标的黑底占位曾被误读成
                  「视频不见了」。生成中/失败另有覆盖层与角标。 */}
              {!isGenerating && !hasError && (
                <span className="rounded bg-zinc-800/90 px-1.5 py-0.5 text-[10px] text-zinc-300">待生成</span>
              )}
            </div>
          )}
          {isGenerating && <GeneratingOverlay node={node} allNodes={props.allNodes} />}
          {errorBadge}
        </div>
      )}

      {node.type === "text" && (
        <div className={`rounded-xl border bg-[#1e1e20] p-3 ${boxRing}`}>
          {node.text ? (
            <p className="line-clamp-6 whitespace-pre-wrap text-sm leading-relaxed text-zinc-200">{node.text}</p>
          ) : (
            <p className="text-sm text-zinc-600">空文本节点，点击展开编辑</p>
          )}
        </div>
      )}

      {node.type === "audio" && <AudioSummary node={node} selected={props.selected} />}
      {isGenerating && node.type !== "image" && node.type !== "video" && (
        <GenProgress node={node} allNodes={props.allNodes} />
      )}

      {node.type === "config" && (
        <div className={`rounded-xl border bg-[#1e1e20] p-3 ${boxRing}`}>
          <p className="flex items-center gap-1.5 text-sm text-zinc-200">
            <Settings2 size={14} className="shrink-0 text-zinc-400" />
            {node.genMode === "text" ? "批量文本" : "批量生图"} · {node.count ?? 2} 个 · 上游 {upstreamCount} 个
          </p>
          {node.prompt ? (
            <p className="mt-1 line-clamp-2 text-xs leading-relaxed text-zinc-500">{node.prompt}</p>
          ) : (
            <p className="mt-1 text-xs text-zinc-600">点击展开配置提示词与批量生成</p>
          )}
          {node.genInfo && <p className="mt-1 line-clamp-2 text-[11px] leading-relaxed text-zinc-500">{node.genInfo}</p>}
        </div>
      )}

      {hasError && !expanded && node.type !== "image" && node.type !== "video" && (
        <p className="mt-1.5 truncate text-[11px] text-red-300" title={node.error}>生成失败，点击节点查看详情</p>
      )}

      {/* 左右连接点（+ 号圆点），与连线锚点同高 */}
      <span aria-hidden="true" className="absolute -left-2.5 top-[50px] z-10 flex h-5 w-5 items-center justify-center rounded-full border-2 border-[#0a0a0b] bg-[#3a3a3c] text-zinc-200">
        <Plus size={12} strokeWidth={3} />
      </span>
      <Port onPointerDown={(e) => props.onPortPointerDown(e, node)} />
      {props.selected && (
        <button
          type="button"
          data-port
          aria-label="拖拽调整节点宽度"
          title="拖拽缩放节点"
          onPointerDown={(e) => props.onResizePointerDown(e, node)}
          className="absolute -bottom-1.5 -right-1.5 z-10 h-4 min-h-0 w-4 cursor-nwse-resize rounded-full border-2 border-[#0a0a0b] bg-zinc-500 hover:bg-zinc-300"
        />
      )}

      {/* ===== 编辑面板收起态：只留一颗展开小按钮（手机默认、桌面手动收起后） ===== */}
      {expanded && !showEditor && (
        <button
          type="button"
          data-ui
          aria-expanded={false}
          aria-label="展开节点编辑"
          title={`展开「${node.title}」的编辑面板`}
          onPointerDown={(e) => e.stopPropagation()}
          onClick={(e) => { e.stopPropagation(); props.onToggleEditor(); }}
          className={`${COLLAPSE_PILL_CLASS} absolute left-1/2 top-full z-40 whitespace-nowrap`}
          style={{
            transform: `translateX(-50%) scale(${editorCounterScale})`,
            transformOrigin: "50% 0",
            marginTop: 8 * editorCounterScale,
          }}
        >
          <Maximize2 size={14} /> 展开编辑 <ChevronDown size={14} />
        </button>
      )}

      {/* ===== 选中浮层：上方工具条 ===== */}
      {showEditor && (
        <div
          onPointerDown={(e) => e.stopPropagation()}
          className={`absolute left-1/2 z-40 flex flex-wrap items-center justify-center gap-0.5 rounded-2xl border border-zinc-700/70 bg-[#262628]/95 px-1.5 py-1 shadow-2xl ${adj.above ? "top-full" : "bottom-full"}`}
          style={{
            transform: `translateX(calc(-50% + ${adj.shift}px)) scale(${editorCounterScale})`,
            transformOrigin: adj.above ? "50% 0" : "50% 100%",
            maxWidth: props.compactEditor ? Math.max(260, window.innerWidth - 88) : "calc(100vw - 1rem)",
            marginTop: adj.above ? 10 * editorCounterScale : undefined,
            marginBottom: adj.above ? undefined : 10 * editorCounterScale,
          }}
        >
          {node.type === "image" && node.url && (
            <CropControls node={node} onCropToNew={props.onCropToNew} onMultiAngle={props.onMultiAngle} />
          )}
          {(node.type === "image" || node.type === "video" || node.type === "config") && (
            <CameraControls node={node} onUpdate={props.onUpdate} />
          )}
          {node.type === "video" && node.url && (
            <button type="button" onClick={props.onExtractFrame} className={toolBtn} title="抽取视频当前画面生成图片节点并连线">
              <ImageIcon size={13} /> 截取帧
            </button>
          )}
          {(node.type === "image" || node.type === "video" || node.type === "audio") && node.url && (
            <button
              type="button"
              aria-label="下载素材"
              title="下载素材"
              className={iconToolBtn}
              onPointerDown={(e) => e.stopPropagation()}
              onClick={(e) => { e.stopPropagation(); void downloadMediaFile(node); }}
            >
              <Download size={14} />
            </button>
          )}
          <button type="button" onClick={props.onDuplicate} aria-label="复制节点" title="复制节点" className={iconToolBtn}>
            <Copy size={14} />
          </button>
          <button type="button" onClick={props.onDelete} aria-label="删除节点" title="删除节点" className={`${iconToolBtn} text-red-300 hover:text-red-200`}>
            <Trash2 size={14} />
          </button>
        </div>
      )}

      {/* ===== 选中浮层：下方生成面板 ===== */}
      {showEditor && (
        <div
          ref={panelRef}
          onPointerDown={(e) => e.stopPropagation()}
          className={`scroll-thin absolute left-1/2 z-40 overflow-y-auto overscroll-contain rounded-3xl border border-zinc-700/70 bg-[#1e1e20] p-3.5 shadow-2xl ${adj.above ? "bottom-full" : "top-full"}`}
          style={{
            transform: `translateX(calc(-50% + ${adj.shift}px)) scale(${editorCounterScale})`,
            transformOrigin: adj.above ? "50% 100%" : "50% 0",
            width: panelW,
            maxHeight: panelMaxH,
            marginTop: adj.above ? undefined : 10 * editorCounterScale,
            marginBottom: adj.above ? 10 * editorCounterScale : undefined,
          }}
        >
          <div className="sticky -top-3.5 z-10 -mx-3.5 -mt-3.5 mb-3 flex items-center justify-between gap-2 border-b border-zinc-800 bg-[#1e1e20] px-3.5 py-2.5">
            <span className="min-w-0 truncate text-xs font-medium text-zinc-200">{meta.label}节点 · {node.title}</span>
            <button
              type="button"
              aria-expanded={true}
              aria-label="收起节点编辑"
              title="收起编辑面板，只留小按钮"
              onClick={props.onToggleEditor}
              className={COLLAPSE_BTN_CLASS}
            >
              <Minimize2 size={13} /> 收起编辑
            </button>
          </div>
          {node.type === "image" && (
            <>
              <RefThumbRow refs={mediaRefs} onAddReference={props.onAddReference} onRemoveRef={props.onRemoveRef} />
              {sourceLine}
              <MentionPromptInput
                value={node.prompt ?? ""}
                onChange={(v) => props.onUpdate({ prompt: v })}
                target={node}
                allNodes={props.allNodes}
                edges={props.edges}
                ariaLabel="生图提示词"
                placeholder="使用 @ 快速调用参考内容，例如：@图片1 的人物换一个场景…"
                rows={3}
              />
              <ProviderSelect modality="image" node={node} providers={props.providers} routes={props.modelRoutes} onUpdate={props.onUpdate} onOpenProviders={props.onOpenProviders} />
              <CostEstimate isApi={nodeRoute?.isApi ?? false} routeLabel={nodeRoute?.label ?? "Muse 原生"} modality="image" note={mediaRefs.length ? "参考图视觉分析另走文本渠道" : undefined} />
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <select
                  aria-label="图片比例"
                  value={node.ratio ?? "landscape"}
                  onChange={(e) => props.onUpdate({ ratio: e.target.value as CanvasNode["ratio"] })}
                  className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none"
                >
                  <option value="landscape">横版 16:9</option>
                  <option value="portrait">竖版 9:16</option>
                  <option value="square">方形 1:1</option>
                </select>
                <button type="button" onClick={props.onUpload} className="rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700">
                  上传替换
                </button>
                <button
                  type="button"
                  aria-label={props.promptFavorited ? "提示词已收藏" : "收藏这条提示词"}
                  title={props.promptFavorited ? "已在提示词收藏里" : "收藏这条提示词，之后一键套用"}
                  disabled={props.promptFavorited || !(node.prompt ?? "").trim()}
                  onClick={props.onFavoritePrompt}
                  className="flex items-center gap-1 rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                >
                  <Star size={13} className={props.promptFavorited ? "fill-[#f5c518] text-[#f5c518]" : ""} /> {props.promptFavorited ? "已收藏" : "收藏提示词"}
                </button>
                <div className="flex-1" />
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={props.onGenerateImage}
                  className="flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
                >
                  {isGenerating ? <Loader2 size={13} className="animate-spin" /> : <Wand2 size={13} />}
                  生成 {effectiveRoute(node, "image", props.providers, props.modelRoutes).isApi ? <span className="text-zinc-500">API</span> : <span className="font-mono text-zinc-500">✦10</span>}
                </button>
              </div>
              {node.genInfo && (
                <p className="mt-2 rounded-lg bg-[#141415] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400">最近一次生成记录：{node.genInfo}</p>
              )}
              {errorBlock}
            </>
          )}

          {node.type === "video" && (
            <>
              <RefThumbRow refs={mediaRefs} onAddReference={props.onAddReference} onRemoveRef={props.onRemoveRef} />
              {sourceLine}
              <MentionPromptInput
                value={node.prompt ?? ""}
                onChange={(v) => props.onUpdate({ prompt: v })}
                target={node}
                allNodes={props.allNodes}
                edges={props.edges}
                ariaLabel="视频提示词"
                placeholder="使用 @ 快速调用参考内容，例如：@图片1 的人物，模仿 @视频1 的动作，音色参考 @音频1"
                rows={3}
              />
              <ProviderSelect modality="video" node={node} providers={props.providers} routes={props.modelRoutes} onUpdate={props.onUpdate} onOpenProviders={props.onOpenProviders} />
              <CostEstimate isApi={nodeRoute?.isApi ?? false} routeLabel={nodeRoute?.label ?? "Muse 原生"} modality="video" />
              <div className="mt-2.5 flex flex-wrap items-center gap-2">
                <select
                  aria-label="运镜方式"
                  value={node.camera || "无"}
                  onChange={(e) => props.onUpdate({ camera: e.target.value })}
                  className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none"
                >
                  {CAMERAS.map((c) => <option key={c} value={c}>{c}</option>)}
                </select>
                {(node.clips?.length ?? 0) >= 2 ? (
                  <span className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300">
                    由 {node.clips?.length} 段合成{node.duration ? ` · 总时长约 ${node.duration} 秒` : ""}
                  </span>
                ) : (
                  <select
                    aria-label="视频时长（单段最长 30 秒）"
                    title="单条视频一次可生成约 30 秒；30 秒内一段直出，超过 30 秒在 Agent 里说总时长会自动分段"
                    value={node.duration ?? 30}
                    onChange={(e) => props.onUpdate({ duration: Number(e.target.value) })}
                    className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none"
                  >
                    {[...new Set([node.duration ?? 30, 5, 10, 15, 20, 30])].sort((a, b) => a - b).map((d) => (
                      <option key={d} value={d}>{d} 秒{d === 30 ? "（单段上限）" : ""}</option>
                    ))}
                  </select>
                )}
                {(node.clips?.length ?? 0) >= 2 && node.status === "error" && (
                  <button type="button" onClick={props.onRetryMerge} className="rounded-lg bg-[#f5c518] px-2.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d]">
                    重新合成
                  </button>
                )}
                <select aria-label="视频清晰度（提示词约束）" title="原生视频生成无清晰度参数，此选择作为提示词约束传入" value={node.resolution ?? "1080p"} onChange={(e) => props.onUpdate({ resolution: e.target.value })} className="rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none">
                  {["480p", "720p", "1080p", "2K", "4K"].map((r) => <option key={r} value={r}>{r}</option>)}
                </select>
                <select aria-label="首帧参考图" value={node.refFirst ?? ""} onChange={(e) => props.onUpdate({ refFirst: e.target.value || undefined })} className="max-w-[130px] rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none">
                  <option value="">首帧：无</option>
                  {props.allNodes.filter((n) => n.type === "image" && n.url).map((n) => (
                    <option key={n.id} value={n.id}>首帧：{n.title}</option>
                  ))}
                </select>
                <select aria-label="尾帧参考图" value={node.refLast ?? ""} onChange={(e) => props.onUpdate({ refLast: e.target.value || undefined })} className="max-w-[130px] rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none">
                  <option value="">尾帧：无</option>
                  {props.allNodes.filter((n) => n.type === "image" && n.url).map((n) => (
                    <option key={n.id} value={n.id}>尾帧：{n.title}</option>
                  ))}
                </select>
                <button type="button" onClick={props.onUpload} className="rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700">
                  上传视频
                </button>
                <button
                  type="button"
                  aria-label={props.promptFavorited ? "提示词已收藏" : "收藏这条提示词"}
                  title={props.promptFavorited ? "已在提示词收藏里" : "收藏这条提示词，之后一键套用"}
                  disabled={props.promptFavorited || !(node.prompt ?? "").trim()}
                  onClick={props.onFavoritePrompt}
                  className="flex items-center gap-1 rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                >
                  <Star size={13} className={props.promptFavorited ? "fill-[#f5c518] text-[#f5c518]" : ""} /> {props.promptFavorited ? "已收藏" : "收藏提示词"}
                </button>
                <div className="flex-1" />
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={props.onGenerateVideo}
                  className="flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
                >
                  {isGenerating ? <Loader2 size={13} className="animate-spin" /> : <Play size={13} />}
                  生成 {effectiveRoute(node, "video", props.providers, props.modelRoutes).isApi ? <span className="text-zinc-500">API</span> : <span className="font-mono text-zinc-500">✦60</span>}
                </button>
              </div>
              <div className="mt-2 space-y-1.5">
                <div className="flex flex-wrap items-center gap-1.5 text-[11px] leading-relaxed text-zinc-400">
                  {firstRefNode ? (
                    <span className="flex items-center gap-1.5 rounded-full bg-zinc-800 py-0.5 pl-0.5 pr-2">
                      <img src={firstRefNode.url} alt="" className="h-5 w-8 rounded-full object-cover" />
                      首帧参考：《{firstRefNode.title}》（选定），生成时作为首帧参考图真实传入
                    </span>
                  ) : (
                    <span className="rounded-full bg-zinc-800 px-2 py-1">首帧参考：无（连入的图片只作参考图，需要首帧时在上方下拉里手动选）</span>
                  )}
                  {lastRefNode && (
                    <span className="flex items-center gap-1.5 rounded-full bg-zinc-800 py-0.5 pl-0.5 pr-2">
                      <img src={lastRefNode.url} alt="" className="h-5 w-8 rounded-full object-cover" />
                      尾帧参考：《{lastRefNode.title}》，原生生成无尾帧参数，作为第二张参考图传入并要求结尾过渡到该画面
                    </span>
                  )}
                  <span className="rounded-full bg-zinc-800 px-2 py-1">清晰度 {node.resolution ?? "1080p"}：提示词约束（原生生成无此参数）</span>
                </div>
                {node.genInfo && (
                  <p className="rounded-lg bg-[#141415] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400">
                    最近一次生成记录：{node.genInfo}
                  </p>
                )}
              </div>
              {errorBlock}
            </>
          )}

          {node.type === "text" && (
            <>
              <textarea
                aria-label="文本内容"
                {...FIELDS.saveCanvas.canvas.nodes.text}
                value={node.text ?? ""}
                onChange={(e) => props.onUpdate({ text: e.target.value })}
                placeholder="写剧本、人物设定、分镜描述或对白…连线到图片/视频节点可作参考"
                rows={6}
                className="w-full resize-y rounded-xl bg-[#141415] px-3 py-2.5 text-sm leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-600"
              />
              <ProviderSelect modality="text" node={node} providers={props.providers} routes={props.modelRoutes} onUpdate={props.onUpdate} onOpenProviders={props.onOpenProviders} />
              <CostEstimate isApi={nodeRoute?.isApi ?? false} routeLabel={nodeRoute?.label ?? "Muse 原生"} modality="text" note="每次点击扩写/分镜/润色各计 1 次" />
              <div className="mt-2 flex flex-wrap gap-1.5">
                {([
                  ["expand", "AI 扩写"],
                  ["storyboard", "生成分镜"],
                  ["polish", "润色文案"],
                ] as const).map(([mode, label]) => (
                  <button
                    key={mode}
                    type="button"
                    disabled={props.generating}
                    onClick={() => props.onAiText(mode)}
                    className="flex items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50"
                  >
                    <Sparkles size={12} className="text-[#f5c518]" /> {label} {effectiveRoute(node, "text", props.providers, props.modelRoutes).isApi ? <span className="text-zinc-500">API</span> : <span className="font-mono text-zinc-500">✦2</span>}
                  </button>
                ))}
              </div>
              {errorBlock}
            </>
          )}

          {node.type === "audio" && (
            <>
              {node.url && <audio src={node.url} controls className="mb-2 w-full" aria-label={node.title} />}
              <textarea
                aria-label="音频说明"
                {...FIELDS.saveCanvas.canvas.nodes.text}
                value={node.text ?? ""}
                onChange={(e) => props.onUpdate({ text: e.target.value })}
                placeholder="对白 / 旁白文本（第三方音频模型按此生成配音）/ BGM 说明…"
                rows={2}
                className="w-full resize-none rounded-xl bg-[#141415] px-3 py-2.5 text-sm leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-600"
              />
              <ProviderSelect modality="audio" node={node} providers={props.providers} routes={props.modelRoutes} onUpdate={props.onUpdate} onOpenProviders={props.onOpenProviders} />
              <CostEstimate isApi={nodeRoute?.isApi ?? false} routeLabel={nodeRoute?.label ?? "Muse 原生"} modality="audio" />
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <button type="button" onClick={props.onUpload} className="rounded-lg bg-zinc-800 px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700">
                  上传音频
                </button>
                <div className="flex-1" />
                <button
                  type="button"
                  disabled={isGenerating}
                  onClick={props.onGenerateAudio}
                  className="flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
                >
                  {isGenerating ? <Loader2 size={13} className="animate-spin" /> : <AudioLines size={13} />}
                  生成配音 <span className="text-zinc-500">{effectiveRoute(node, "audio", props.providers, props.modelRoutes).isApi ? "API" : "需 API"}</span>
                </button>
              </div>
              {node.genInfo && (
                <p className="mt-2 rounded-lg bg-[#141415] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400">最近一次生成记录：{node.genInfo}</p>
              )}
              {errorBlock}
            </>
          )}

          {node.type === "config" && (
            <ConfigBody node={node} allNodes={props.allNodes} edges={props.edges} onUpdate={props.onUpdate} onBatchGenerate={props.onBatchGenerate} generating={props.generating} providers={props.providers} modelRoutes={props.modelRoutes} onOpenProviders={props.onOpenProviders} />
          )}
          {isGenerating && <GenProgress node={node} allNodes={props.allNodes} />}
          <VersionHistory node={node} onRestore={props.onRestoreVersion} restoring={props.restoringVersion} />
        </div>
      )}
    </div>
  );
}

/* 生成面板顶部的参考素材行：引用序列中的媒体素材，带 @编号角标（与提示词 @标签一一对应）；
   × 移除素材（断开连线）并同步清掉提示词里的对应 @标签；+ 上传新图片作参考节点并连线 */
function RefThumbRow(props: { refs: MentionRef[]; onAddReference: () => void; onRemoveRef: (refNodeId: string, label: string) => void }) {
  return (
    <div className="mb-2.5 flex flex-wrap items-center gap-1.5">
      <span className="shrink-0 text-[11px] text-zinc-500">参考</span>
      {props.refs.map((r) => (
        <span key={r.node.id} className="group/ref relative block h-9 w-9 shrink-0" title={`@${r.label}《${r.node.title}》`}>
          {r.kind === "image" && r.node.url
            ? <img src={r.node.url} alt={r.node.title} className="h-9 w-9 rounded-lg object-cover" />
            : r.kind === "video" && r.node.url
              ? <video src={r.node.url} muted playsInline preload="metadata" className="h-9 w-9 rounded-lg bg-black object-cover" />
              : (
                <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-zinc-800 text-zinc-400">
                  <Music size={14} />
                </span>
              )}
          <span className="absolute bottom-0 left-0 rounded-br-lg rounded-tl-lg bg-black/70 px-1 text-[9px] leading-3.5 text-sky-200">
            {r.label}
          </span>
          <button
            type="button"
            aria-label={`移除参考 @${r.label}《${r.node.title}》`}
            title={`移除参考 @${r.label}（同步清掉提示词里的 @${r.label}）`}
            onClick={() => props.onRemoveRef(r.node.id, r.label)}
            className="absolute -right-1 -top-1 flex h-4 w-4 items-center justify-center rounded-full bg-zinc-700 text-zinc-200 opacity-80 shadow hover:bg-red-800 hover:text-white group-hover/ref:opacity-100"
          >
            <X size={10} />
          </button>
        </span>
      ))}
      <button
        type="button"
        onClick={props.onAddReference}
        aria-label="添加参考图"
        title="上传一张图片，生成参考节点并连线到此节点"
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-lg bg-zinc-800 text-zinc-300 hover:bg-zinc-700 hover:text-white"
      >
        <Plus size={16} />
      </button>
      {props.refs.length === 0 && <span className="text-[11px] text-zinc-600">暂无参考素材，可上传或把素材节点连线进来；连线后在提示词里输入 @ 即可引用</span>}
    </div>
  );
}

/* 音频节点常态摘要：播放/暂停 + 说明摘要，不常驻编辑区 */
function AudioSummary({ node, selected }: { node: CanvasNode; selected: boolean }) {
  const audioRef = useRef<HTMLAudioElement>(null);
  const [playing, setPlaying] = useState(false);
  useEffect(() => { setPlaying(false); }, [node.url]);
  return (
    <div className={`flex items-center gap-3 rounded-xl border bg-[#1e1e20] p-3 ${selected ? "border-[#3b82f6]" : "border-zinc-800"}`}>
      {node.url && <audio ref={audioRef} src={node.url} preload="metadata" onEnded={() => setPlaying(false)} className="hidden" />}
      <button
        type="button"
        disabled={!node.url}
        aria-label={playing ? `暂停 ${node.title}` : `播放 ${node.title}`}
        onClick={() => {
          const a = audioRef.current;
          if (!a) return;
          if (playing) { a.pause(); setPlaying(false); }
          else { void a.play().then(() => setPlaying(true)).catch(() => setPlaying(false)); }
        }}
        className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white text-zinc-900 hover:bg-zinc-200 disabled:opacity-40"
      >
        {playing ? <Pause size={15} /> : <Play size={15} className="ml-0.5" />}
      </button>
      <span className="min-w-0">
        <span className="flex items-center gap-1.5 text-sm text-zinc-200">
          <Music size={14} className="shrink-0 text-zinc-400" />
          {node.url ? "音频素材" : "暂无音频"}
        </span>
        <span className="mt-0.5 block truncate text-xs text-zinc-500">
          {node.text ? node.text : node.url ? "点击节点展开编辑说明" : "点击节点展开后上传音频"}
        </span>
      </span>
    </div>
  );
}

function CameraControls({ node, onUpdate }: { node: CanvasNode; onUpdate: (patch: Partial<CanvasNode>) => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useOutsideClose<HTMLDivElement>(open, () => setOpen(false));
  const sel = "rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none";
  return (
    <div ref={rootRef} className="relative shrink-0">
      <button
        type="button"
        aria-label="摄像机控制"
        aria-expanded={open}
        onClick={() => setOpen((o) => !o)}
        className={`flex items-center gap-1.5 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs ${node.cameraOn ? "bg-[#f5c518] font-semibold text-zinc-900" : "text-zinc-200 hover:bg-zinc-700"}`}
      >
        <Video size={12} /> 摄像机{node.cameraOn ? ` · ${node.focal ?? "35mm"} ${node.aperture ?? "f/2.8"}` : ""}
      </button>
      {open && (
        <div className="absolute left-1/2 top-full z-50 mt-2 grid w-72 -translate-x-1/2 grid-cols-2 gap-1.5 rounded-2xl border border-zinc-700 bg-[#262628] p-2.5 shadow-2xl">
          <label className="col-span-2 flex items-center gap-2 text-xs text-zinc-300">
            <input type="checkbox" checked={Boolean(node.cameraOn)} onChange={(e) => onUpdate({ cameraOn: e.target.checked })} className="h-4 w-4 accent-[#f5c518]" />
            把摄像机参数写入生成提示词
          </label>
          <select aria-label="相机" value={node.cameraBody ?? CAMERA_BODIES[0]} onChange={(e) => onUpdate({ cameraBody: e.target.value })} className={sel}>
            {CAMERA_BODIES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="镜头" value={node.lens ?? LENSES[0]} onChange={(e) => onUpdate({ lens: e.target.value })} className={sel}>
            {LENSES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="焦距" value={node.focal ?? "35mm"} onChange={(e) => onUpdate({ focal: e.target.value })} className={sel}>
            {FOCALS.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
          <select aria-label="光圈" value={node.aperture ?? "f/2.8"} onChange={(e) => onUpdate({ aperture: e.target.value })} className={sel}>
            {APERTURES.map((c) => <option key={c} value={c}>{c}</option>)}
          </select>
        </div>
      )}
    </div>
  );
}

function CropControls({ node, onCropToNew, onMultiAngle }: { node: CanvasNode; onCropToNew: (items: { dataUrl: string; suffix: string }[]) => void; onMultiAngle: () => void }) {
  const [open, setOpen] = useState(false);
  const rootRef = useOutsideClose<HTMLDivElement>(open, () => setOpen(false));
  const [inset, setInset] = useState(15);
  const crop = async () => {
    if (!node.url) return;
    const img = await loadImageElement(node.url, node.title);
    const mx = (img.naturalWidth * inset) / 100;
    const my = (img.naturalHeight * inset) / 100;
    const c = document.createElement("canvas");
    c.width = Math.max(1, Math.round(img.naturalWidth - mx * 2));
    c.height = Math.max(1, Math.round(img.naturalHeight - my * 2));
    const g = c.getContext("2d");
    if (!g) return;
    g.drawImage(img, mx, my, c.width, c.height, 0, 0, c.width, c.height);
    onCropToNew([{ dataUrl: c.toDataURL("image/png"), suffix: "裁剪" }]);
    setOpen(false);
  };
  const loadImg = async () => loadImageElement(node.url ?? "", node.title);
  const splitGrid = async () => {
    const img = await loadImg();
    const hw = Math.floor(img.naturalWidth / 2);
    const hh = Math.floor(img.naturalHeight / 2);
    const names = ["左上", "右上", "左下", "右下"];
    const items: { dataUrl: string; suffix: string }[] = [];
    for (let i = 0; i < 4; i++) {
      const c = document.createElement("canvas");
      c.width = hw; c.height = hh;
      const g = c.getContext("2d");
      if (!g) continue;
      g.drawImage(img, (i % 2) * hw, Math.floor(i / 2) * hh, hw, hh, 0, 0, hw, hh);
      items.push({ dataUrl: c.toDataURL("image/png"), suffix: `切分${names[i]}` });
    }
    if (items.length) onCropToNew(items);
  };
  const upscale = async () => {
    const img = await loadImg();
    const c = document.createElement("canvas");
    c.width = img.naturalWidth * 2;
    c.height = img.naturalHeight * 2;
    const g = c.getContext("2d");
    if (!g) return;
    g.imageSmoothingEnabled = true;
    g.imageSmoothingQuality = "high";
    g.drawImage(img, 0, 0, c.width, c.height);
    onCropToNew([{ dataUrl: c.toDataURL("image/png"), suffix: "放大2倍" }]);
  };
  const toolBtn = "flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full px-2.5 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700";
  return (
    <div ref={rootRef} className="relative flex shrink-0 items-center gap-0.5">
      <button type="button" onClick={() => setOpen((o) => !o)} aria-expanded={open} aria-label="裁剪图片" className={toolBtn}>裁剪</button>
      <button type="button" onClick={() => void splitGrid()} aria-label="切分四宫格" className={toolBtn}>切分</button>
      <button type="button" onClick={() => void upscale()} title="像素插值放大到 2 倍尺寸，非 AI 超分" aria-label="放大 2 倍（插值）" className={toolBtn}>放大2倍</button>
      <button type="button" onClick={onMultiAngle} title="生成正面/侧面/背面/四分之三共 4 张" aria-label="多角度生成 4 张" className={toolBtn}>多角度</button>
      {open && (
        <div className="absolute left-0 top-full z-50 mt-2 flex w-80 items-center gap-2 rounded-2xl border border-zinc-700 bg-[#262628] p-2.5 shadow-2xl">
          <label className="shrink-0 text-xs text-zinc-400" htmlFor={`crop-${node.id}`}>四边裁掉 {inset}%</label>
          <input id={`crop-${node.id}`} type="range" min={0} max={40} value={inset} onChange={(e) => setInset(Number(e.target.value))} className="min-w-0 flex-1 accent-zinc-300" />
          <button type="button" onClick={() => void crop()} className="shrink-0 rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900">生成裁剪节点</button>
        </div>
      )}
    </div>
  );
}

function ConfigBody(props: {
  node: CanvasNode;
  allNodes: CanvasNode[];
  edges: CanvasEdge[];
  generating: boolean;
  onUpdate: (patch: Partial<CanvasNode>) => void;
  onBatchGenerate: () => void;
  providers: PublicProvider[];
  modelRoutes: ModelRoutePublic[];
  onOpenProviders: () => void;
}) {
  const { node } = props;
  const upstream = props.edges.filter((e) => e.to === node.id)
    .map((e) => props.allNodes.find((n) => n.id === e.from))
    .filter((n): n is CanvasNode => Boolean(n));
  const sel = "rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-300 outline-none";
  return (
    <div>
      <p className="text-xs leading-relaxed text-zinc-500">
        汇总上游文本与图片（图片经视觉分析并入提示词），统一配置后批量生成，结果自动建节点并连线。
        {upstream.length ? ` 当前上游：${upstream.map((n) => `《${n.title}》`).join("、")}` : " 暂无上游，可直接写下方提示词。"}
      </p>
      {node.genInfo && (
        <p className="mt-2 rounded-lg bg-[#141415] px-2.5 py-2 text-[11px] leading-relaxed text-zinc-400">最近一次生成记录：{node.genInfo}</p>
      )}
      {node.status === "error" && node.error && (
        <p className="mt-2 rounded-lg bg-red-950/60 px-2.5 py-2 text-xs leading-relaxed text-red-300">生成失败：{node.error}</p>
      )}
      <textarea
        aria-label="生成配置提示词"
        {...FIELDS.saveCanvas.canvas.nodes.prompt}
        value={node.prompt ?? ""}
        onChange={(e) => props.onUpdate({ prompt: e.target.value })}
        placeholder="补充提示词（会与上游文本合并）…"
        rows={2}
        className="mt-2 w-full resize-none rounded-lg bg-[#141415] px-2.5 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600"
      />
      <CostEstimate
        isApi={effectiveRoute(node, node.genMode === "text" ? "text" : "image", props.providers, props.modelRoutes).isApi}
        routeLabel={effectiveRoute(node, node.genMode === "text" ? "text" : "image", props.providers, props.modelRoutes).label}
        modality={node.genMode === "text" ? "text" : "image"}
        count={Math.min(4, node.count ?? 2)}
        note={upstream.some((n) => n.type === "image" && n.url) ? "上游图片视觉分析另走文本渠道" : undefined}
      />
      <ProviderSelect
        modality={node.genMode === "text" ? "text" : "image"}
        node={node}
        providers={props.providers}
        routes={props.modelRoutes}
        onUpdate={props.onUpdate}
        onOpenProviders={props.onOpenProviders}
      />
      <div className="mt-2 flex flex-wrap items-center gap-1.5">
        <select aria-label="生成类型" value={node.genMode ?? "image"} onChange={(e) => props.onUpdate({ genMode: e.target.value as CanvasNode["genMode"] })} className={sel}>
          <option value="image">批量生图</option>
          <option value="text">批量文本</option>
        </select>
        <select aria-label="生成数量" value={node.count ?? 2} onChange={(e) => props.onUpdate({ count: Number(e.target.value) })} className={sel}>
          {[1, 2, 3, 4].map((n) => <option key={n} value={n}>{n} 个</option>)}
        </select>
        <select aria-label="结果比例" value={node.ratio ?? "landscape"} onChange={(e) => props.onUpdate({ ratio: e.target.value as CanvasNode["ratio"] })} className={sel}>
          <option value="landscape">横版 16:9</option>
          <option value="portrait">竖版 9:16</option>
          <option value="square">方形 1:1</option>
        </select>
        <div className="flex-1" />
        <button type="button" disabled={props.generating} onClick={props.onBatchGenerate} className="flex items-center gap-1.5 rounded-full bg-white px-3.5 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50">
          <Wand2 size={13} /> 批量生成 <span className="text-zinc-500">{effectiveRoute(node, node.genMode === "text" ? "text" : "image", props.providers, props.modelRoutes).isApi ? "API" : node.genMode === "text" ? `✦${2 * (node.count ?? 2)}` : `✦${10 * (node.count ?? 2)}`}</span>
        </button>
      </div>
    </div>
  );
}

function Port({ onPointerDown }: { onPointerDown: (e: React.PointerEvent) => void }) {
  return (
    <button
      type="button"
      data-port
      aria-label="拖拽连线到其他节点"
      title="拖到其他节点上连线，拖到空白处创建下一个节点"
      onPointerDown={onPointerDown}
      className="absolute -right-2.5 top-[50px] z-10 flex h-5 min-h-0 w-5 items-center justify-center rounded-full border-2 border-[#0a0a0b] bg-[#3b82f6] text-white hover:scale-125"
    >
      <Plus size={12} strokeWidth={3} />
    </button>
  );
}

function GeneratingOverlay({ node, allNodes }: { node: CanvasNode; allNodes: CanvasNode[] }) {
  return (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-black/60 py-2">
      <Loader2 size={20} className="generating-pulse shrink-0 animate-spin text-white" />
      <GenProgress node={node} allNodes={allNodes} compact />
    </div>
  );
}

/* ================= 小地图 ================= */
function Minimap({ nodes, onJump }: { nodes: CanvasNode[]; onJump: (node: CanvasNode) => void }) {
  if (!nodes.length) return null;
  const minX = Math.min(...nodes.map((n) => n.x));
  const minY = Math.min(...nodes.map((n) => n.y));
  const maxX = Math.max(...nodes.map((n) => n.x + n.w));
  const maxY = Math.max(...nodes.map((n) => n.y + 300));
  const scale = Math.min(180 / Math.max(1, maxX - minX), 120 / Math.max(1, maxY - minY));
  return (
    <div className="relative h-[120px] w-[180px] overflow-hidden rounded-xl border border-zinc-800 bg-[#141415]/95" aria-label="画布小地图">
      {nodes.map((n) => (
        <button
          key={n.id}
          type="button"
          aria-label={`定位到 ${n.title}`}
          title={n.title}
          onClick={() => onJump(n)}
          className="absolute rounded-sm bg-zinc-600 hover:bg-[#3b82f6]"
          style={{
            left: (n.x - minX) * scale,
            top: (n.y - minY) * scale,
            width: Math.max(8, n.w * scale),
            height: Math.max(6, 200 * scale),
          }}
        />
      ))}
    </div>
  );
}

/* ================= 浮动面板 ================= */
function SidePanel(props: {
  panel: Exclude<Panel, null>;
  topBarOpen: boolean;
  onCollapse: () => void;
  canvas: CanvasData;
  mediaNodes: CanvasNode[];
  usage?: UsageData;
  quotaGuard?: { autoResumeEnabled: boolean; frozen: boolean; needsConfirm: boolean; pendingSegments: number; batchPendingSegments: number; authorizedSegments: number; estimatedCostPerSegment: number; estimatedBatchCost: number; estimatedTotalCost: number; nextSegmentTitle: string; videoRouteLabel?: string; videoRouteIsApi?: boolean };
  selectedNode?: CanvasNode;
  onClose: () => void;
  onLocate: (node: CanvasNode) => void;
  onAddFromAsset: (node: CanvasNode) => void;
  onApplyPreset: (presetId: string) => void;
  onDeletePreset: (presetId: string) => void;
  onUpdateNode: (id: string, patch: Partial<CanvasNode>) => void;
  showNotice: (msg: string) => void;
  balance: { weeklyUsedPercent: number | null; weeklyResetLabel: string | null; additionalLeftLabel: string | null; additionalUsedPercent: number | null; hasSubscription: boolean; updatedAt: string } | null;
  balanceRefresh: { pending: boolean; pendingSince: string | null; lastReason: string; lastError: string | null } | null;
  projects: { id: number; name: string; updatedAt: string }[];
  projectId: number;
  onProjectsChanged: () => void;
  onInsertPrompt: (prompt: string) => void;
  promptFavorites: PromptFavorite[];
  onAddPromptFavorite: (title: string, prompt: string, tag?: string) => void;
  onDeletePromptFavorite: (id: string) => void;
  onInsertPromptToAgent: (prompt: string) => void;
  onExportProject: () => void;
  onImportProject: () => void;
  providers: PublicProvider[];
  modelRoutes: ModelRoutePublic[];
  presetBusyId: string | null;
  onAddPresetToCurrent: (preset: BuiltinPreset) => void;
  onNewProjectFromPreset: (preset: BuiltinPreset) => void;
  onProvidersChanged: () => void;
}) {
  const [query, setQuery] = useState("");
  const [assetFilter, setAssetFilter] = useState<"all" | "image" | "video" | "audio">("all");
  const titles = PANEL_TITLES;
  const searchResults = props.canvas.nodes.filter(
    (n) => !query || n.title.includes(query) || (n.text ?? "").includes(query) || (n.prompt ?? "").includes(query),
  );
  const assets = props.mediaNodes.filter((n) => assetFilter === "all" || n.type === assetFilter);
  const layerNode = props.selectedNode?.type === "image" && props.selectedNode.url ? props.selectedNode : undefined;

  const exportComposite = async () => {
    if (!layerNode?.url) return;
    try {
      const img = await loadImageElement(layerNode.url, layerNode.title);
      const c = document.createElement("canvas");
      c.width = img.naturalWidth;
      c.height = img.naturalHeight;
      const ctx2d = c.getContext("2d");
      if (!ctx2d) throw new Error("导出失败");
      ctx2d.drawImage(img, 0, 0);
      if (layerNode.overlay) {
        ctx2d.font = `bold ${Math.round(c.width / 18)}px sans-serif`;
        ctx2d.textAlign = "center";
        ctx2d.shadowColor = "rgba(0,0,0,0.9)";
        ctx2d.shadowBlur = 12;
        ctx2d.fillStyle = "#fff";
        ctx2d.fillText(layerNode.overlay, c.width / 2, c.height - c.height / 14);
      }
      const a = document.createElement("a");
      a.href = c.toDataURL("image/png");
      a.download = `${layerNode.title}-图层合成.png`;
      a.click();
      props.showNotice("已导出合成图");
    } catch {
      props.showNotice("导出失败，可直接下载原图");
    }
  };

  return (
    <aside
      data-ui
      data-popover
      aria-label={titles[props.panel]}
      className={`absolute bottom-safe-offset-3 left-16 z-30 flex flex-col rounded-2xl border border-zinc-800 bg-[#1e1e20] shadow-2xl sm:left-40 ${props.topBarOpen ? "top-3" : "top-14"} ${props.panel === "presets" || props.panel === "providers" ? "w-[min(560px,calc(100vw-5rem))] sm:w-[min(560px,calc(100vw-11rem))]" : "w-[min(340px,calc(100vw-5rem))] sm:w-[min(340px,calc(100vw-11rem))]"}`}
    >
      <div className="flex items-center justify-between gap-2 px-4 pb-2 pt-3.5">
        <h2 className="min-w-0 truncate text-sm font-semibold">{titles[props.panel]}</h2>
        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            aria-expanded={true}
            aria-label={`收起${titles[props.panel]}面板`}
            title="收起面板，只留小按钮"
            onClick={props.onCollapse}
            className={COLLAPSE_BTN_CLASS}
          >
            <ChevronLeft size={14} /> 收起
          </button>
          <button type="button" aria-label="关闭面板" title="关闭面板（小按钮一并消失）" onClick={props.onClose} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800">
            <X size={16} />
          </button>
        </div>
      </div>
      <div className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 pb-4">
        {props.panel === "assets" && (
          <>
            <div className="mb-3 flex gap-1.5">
              {([["all", "全部"], ["image", "图片"], ["video", "视频"], ["audio", "音频"]] as const).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setAssetFilter(key)}
                  className={`rounded-full px-3 py-1 text-xs ${assetFilter === key ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}
                >
                  {label}
                </button>
              ))}
            </div>
            <p className="mb-2 text-[11px] leading-relaxed text-zinc-500">点击添加到画布，或按住拖到画布任意位置落点。</p>
            {assets.length === 0 ? (
              <p className="text-sm leading-relaxed text-zinc-500">还没有资产。生成或上传图片、视频、音频后，会自动汇集到这里，点击或拖拽即可再次添加到画布。</p>
            ) : (
              <div className="grid grid-cols-2 gap-2">
                {assets.map((node) => (
                  <button
                    key={node.id}
                    type="button"
                    draggable
                    onDragStart={(e) => {
                      e.dataTransfer.setData("application/x-muse-asset", node.id);
                      e.dataTransfer.setData("text/plain", node.title);
                      e.dataTransfer.effectAllowed = "copy";
                    }}
                    onClick={() => props.onAddFromAsset(node)}
                    className="group cursor-grab overflow-hidden rounded-xl bg-[#141415] text-left active:cursor-grabbing"
                    aria-label={`把资产 ${node.title} 添加到画布（可拖拽）`}
                    title="点击添加，或拖到画布任意位置"
                  >
                    <span className="relative flex aspect-video items-center justify-center overflow-hidden">
                      {node.type === "video" ? (
                        node.posterUrl || node.posterBlobKey ? (
                          <RobustMediaImage src={node.posterUrl} blobKey={node.posterBlobKey} contentType="image/jpeg" alt={node.title} />
                        ) : (
                          <Video size={22} className="text-zinc-600" />
                        )
                      ) : node.type === "audio" ? (
                        <Music size={22} className="text-zinc-600" />
                      ) : (
                        <RobustMediaImage src={node.url} blobKey={node.blobKey} contentType={node.contentType} alt={node.title} />
                      )}
                    </span>
                    <span className="block truncate px-2 py-1.5 text-xs text-zinc-300 group-hover:text-white">{node.title}</span>
                  </button>
                ))}
              </div>
            )}
          </>
        )}

        {props.panel === "search" && (
          <>
            <input
              aria-label="搜索节点名称或内容"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="输入节点名称或文本内容"
              autoFocus
              className="mb-3 w-full rounded-lg bg-[#141415] px-3 py-2 text-sm outline-none placeholder:text-zinc-600"
            />
            {searchResults.length === 0 ? (
              <p className="text-sm text-zinc-500">没有匹配的节点</p>
            ) : (
              <ul className="space-y-1">
                {searchResults.map((node) => (
                  <li key={node.id}>
                    <button
                      type="button"
                      onClick={() => props.onLocate(node)}
                      className="flex w-full items-center gap-2 rounded-lg px-2.5 py-2 text-left text-sm text-zinc-200 hover:bg-zinc-800"
                    >
                      <span className="rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">{NODE_META[node.type].label}</span>
                      <span className="min-w-0 flex-1 truncate">{node.title}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {props.panel === "history" && (
          <>
            {(props.usage?.items.length ?? 0) === 0 ? (
              <p className="text-sm leading-relaxed text-zinc-500">还没有生成记录。生图、生视频和 Agent 操作都会记录在这里。</p>
            ) : (
              <ul className="space-y-1">
                {props.usage?.items.map((item) => (
                  <li key={item.id} className="rounded-lg bg-[#141415] px-3 py-2">
                    <p className="truncate text-sm text-zinc-200">{item.label}</p>
                    <p className="mt-0.5 text-xs text-zinc-500">
                      {new Date(item.createdAt).toLocaleString("zh-CN")} · {item.source === "muse" ? "Muse" : item.source === "api-manual" ? "API 手动" : "API 历史"} · {usageAmountLabel(item)}
                    </p>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}

        {props.panel === "usage" && (
          <>
            <BalanceSection balance={props.balance} balanceRefresh={props.balanceRefresh} showNotice={props.showNotice} />
            <QuotaGuardSection quotaGuard={props.quotaGuard} showNotice={props.showNotice} />
            <UsageLedgerSection usage={props.usage} showNotice={props.showNotice} />
          </>
        )}

        {props.panel === "layers" && (
          <>
            {layerNode ? (
              <>
                <p className="mb-3 text-sm leading-relaxed text-zinc-400">
                  正在编辑「{layerNode.title}」的文字图层，叠加在图片底部，可导出合成图。
                </p>
                <img src={layerNode.url} alt={layerNode.title} className="mb-3 aspect-video w-full rounded-xl object-cover" />
                <label className="mb-1 block text-xs text-zinc-500" htmlFor="overlay-text">文字图层</label>
                <input
                  id="overlay-text"
                  value={layerNode.overlay ?? ""}
                  onChange={(e) => props.onUpdateNode(layerNode.id, { overlay: e.target.value })}
                  placeholder="如：普通人也能用上满血版 AI"
                  className="w-full rounded-lg bg-[#141415] px-3 py-2 text-sm outline-none placeholder:text-zinc-600"
                />
                <button
                  type="button"
                  onClick={() => void exportComposite()}
                  className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-full bg-white py-2.5 text-sm font-semibold text-zinc-900 hover:bg-zinc-200"
                >
                  <Download size={15} /> 导出合成图
                </button>
              </>
            ) : (
              <p className="text-sm leading-relaxed text-zinc-500">
                先在画布上选中一个已有图片的图片节点，再打开图层编辑添加文字图层。
              </p>
            )}
          </>
        )}

        {props.panel === "presets" && (
          <PresetGallery
            onAddToCurrent={props.onAddPresetToCurrent}
            onNewProject={props.onNewProjectFromPreset}
            busyId={props.presetBusyId}
          />
        )}
        {props.panel === "providers" && (
          <ProvidersPanel
            providers={props.providers}
            routes={props.modelRoutes}
            showNotice={props.showNotice}
            onChanged={props.onProvidersChanged}
          />
        )}
        {props.panel === "prompts" && (
          <PromptLibrary
            onInsert={props.onInsertPrompt}
            onInsertToAgent={props.onInsertPromptToAgent}
            favorites={props.promptFavorites}
            onAddFavorite={props.onAddPromptFavorite}
            onDeleteFavorite={props.onDeletePromptFavorite}
            showNotice={props.showNotice}
          />
        )}
        {props.panel === "shortcuts" && <ShortcutsPanel />}
        {props.panel === "projects" && (
          <ProjectsPanel
            projects={props.projects}
            projectId={props.projectId}
            onChanged={props.onProjectsChanged}
            onExport={props.onExportProject}
            onImport={props.onImportProject}
            showNotice={props.showNotice}
          />
        )}
        {props.panel === "toolbox" && (
          <>
            <p className="mb-3 text-sm leading-relaxed text-zinc-400">
              把常用节点组存成工具组复用：在画布上选中节点（Shift 多选）后点顶部「存工具箱」。
            </p>
            {props.canvas.presets.length === 0 ? (
              <p className="text-sm text-zinc-500">工具箱还是空的</p>
            ) : (
              <ul className="space-y-2">
                {props.canvas.presets.map((preset) => (
                  <li key={preset.id} className="rounded-xl bg-[#141415] px-3 py-2.5">
                    <p className="truncate text-sm text-zinc-200">{preset.name}</p>
                    <p className="mt-0.5 text-xs text-zinc-500">{preset.nodes.length} 个节点 · {preset.edges.length} 条连线</p>
                    <div className="mt-2 flex gap-1.5">
                      <button
                        type="button"
                        onClick={() => props.onApplyPreset(preset.id)}
                        className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900 hover:bg-zinc-200"
                      >
                        应用到画布
                      </button>
                      <button
                        type="button"
                        onClick={() => props.onDeletePreset(preset.id)}
                        className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700"
                      >
                        删除
                      </button>
                    </div>
                  </li>
                ))}
              </ul>
            )}
          </>
        )}
      </div>
    </aside>
  );
}


type UsageItem = {
  id: number; kind: string; label: string; cost: number;
  source: "muse" | "api-auto" | "api-manual";
  amount: number | null; unit: string; createdAt: string;
};
type UsageData = { total: number; items: UsageItem[] };

function usageAmountLabel(item: UsageItem): string {
  if (item.source === "muse") return `✦${item.cost}`;
  if (item.source === "api-manual") return `${item.amount ?? 0}${item.unit ? ` ${item.unit}` : ""}`;
  return "历史记录";
}

// 账本分两本（2026-12-17 主人定）：Muse 消耗自动记录、合计只算它；
// 第三方 API 不再自动记账，用户可手动加入（可加可不加），历史自动
// 记录保留展示但不进合计。手动记录可删，自动记录不删。
function UsageLedgerSection(props: { usage?: UsageData; showNotice: (msg: string) => void }) {
  const queryClient = useQueryClient();
  const [label, setLabel] = useState("");
  const [amount, setAmount] = useState("");
  const [unit, setUnit] = useState("¥");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const items = props.usage?.items ?? [];
  const museItems = items.filter((i) => i.source === "muse").slice(0, 30);
  const apiItems = items.filter((i) => i.source !== "muse").slice(0, 30);
  const manualByUnit = new Map<string, number>();
  for (const i of items) {
    if (i.source === "api-manual" && i.amount != null) {
      manualByUnit.set(i.unit || "（无单位）", (manualByUnit.get(i.unit || "（无单位）") ?? 0) + i.amount);
    }
  }
  const addEntry = async () => {
    const amt = Number(amount);
    if (!label.trim()) { setError("请填写说明，如「中转站图片 API · 雪落无伤三视图」"); return; }
    if (!amount.trim() || !Number.isFinite(amt) || amt < 0) { setError("请填写金额/数量（数字，可为 0）"); return; }
    setBusy(true);
    setError("");
    try {
      await api.addApiUsageEntry({ label: label.trim(), amount: amt, unit: unit.trim() });
      setLabel("");
      setAmount("");
      props.showNotice("已手动加入 API 账本（不计入 Muse 合计）");
      await queryClient.invalidateQueries({ queryKey: ["state"] });
    } catch (e) {
      setError(e instanceof Error ? e.message : "加入失败，请重试");
    } finally {
      setBusy(false);
    }
  };
  const deleteEntry = async (id: number) => {
    setBusy(true);
    try {
      await api.deleteApiUsageEntry({ id });
      props.showNotice("已删除这条手动 API 记录");
      await queryClient.invalidateQueries({ queryKey: ["state"] });
    } catch (e) {
      props.showNotice(e instanceof Error ? e.message : "删除失败，请重试");
    } finally {
      setBusy(false);
    }
  };
  return (
    <>
      <div className="mt-3 rounded-xl bg-[#141415] px-4 py-3">
        <p className="text-xs text-zinc-500">Muse 消耗（自动记录 · 本画布估算）</p>
        <p className="mt-1 flex items-center gap-1.5 text-2xl font-semibold">
          <Sparkles size={20} className="text-[#f5c518]" />
          <span className="font-mono">{props.usage?.total ?? 0}</span>
        </p>
        <p className="mt-2 text-xs leading-relaxed text-zinc-500">
          合计只算 Muse：生图 ✦10 / 生视频 ✦60 / Agent 与文本 AI ✦2，实际消耗你的 Muse 账号额度，此处为估算累计。
        </p>
      </div>
      {museItems.length > 0 && (
        <ul className="mt-2 space-y-1">
          {museItems.map((item) => (
            <li key={item.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800">
              <span className="shrink-0 rounded-full bg-zinc-800 px-1.5 py-0.5 text-[10px] text-zinc-400">Muse</span>
              <span className="min-w-0 flex-1 truncate">{item.label}</span>
              <span className="font-mono text-xs text-zinc-500">✦{item.cost}</span>
            </li>
          ))}
        </ul>
      )}
      <div className="mt-4 rounded-xl bg-[#141415] px-4 py-3">
        <p className="text-xs text-zinc-500">第三方 API 账本（手动加入）</p>
        <p className="mt-2 text-xs leading-relaxed text-zinc-500">
          API 生成消耗服务商自己的额度，不再自动记账，也不计入上面的 Muse 合计。想记的话在这里手动加入，不加也可以；以前自动留下的 API 记录保留在下方，同样不进合计。
        </p>
        {manualByUnit.size > 0 && (
          <p className="mt-2 text-sm text-zinc-200">
            手动合计：{[...manualByUnit.entries()].map(([u, v]) => `${Math.round(v * 100) / 100} ${u}`).join(" · ")}
          </p>
        )}
        <div className="mt-3 space-y-2">
          <label className="block text-xs text-zinc-500" htmlFor="api-usage-label">说明</label>
          <input
            id="api-usage-label"
            aria-label="API 记录说明"
            value={label}
            onChange={(e) => setLabel(e.target.value)}
            placeholder="如：中转站图片 API · 三视图+首帧"
            {...FIELDS.addApiUsageEntry.label}
            className="w-full rounded-lg bg-zinc-800/70 px-3 py-2 text-sm outline-none placeholder:text-zinc-600"
          />
          <div className="flex gap-2">
            <div className="min-w-0 flex-1">
              <label className="block text-xs text-zinc-500" htmlFor="api-usage-amount">金额/数量</label>
              <input
                id="api-usage-amount"
                aria-label="API 记录金额或数量"
                value={amount}
                onChange={(e) => setAmount(e.target.value)}
                placeholder="如 1.20"
                inputMode="decimal"
                {...FIELDS.addApiUsageEntry.amount}
                className="mt-1 w-full rounded-lg bg-zinc-800/70 px-3 py-2 text-sm outline-none placeholder:text-zinc-600"
              />
            </div>
            <div className="w-24 shrink-0">
              <label className="block text-xs text-zinc-500" htmlFor="api-usage-unit">单位</label>
              <input
                id="api-usage-unit"
                aria-label="API 记录单位"
                value={unit}
                onChange={(e) => setUnit(e.target.value)}
                placeholder="¥ / $ / 次"
                {...FIELDS.addApiUsageEntry.unit}
                className="mt-1 w-full rounded-lg bg-zinc-800/70 px-3 py-2 text-sm outline-none placeholder:text-zinc-600"
              />
            </div>
          </div>
          {error && <p className="text-xs text-red-300" role="alert">{error}</p>}
          <button
            type="button"
            disabled={busy}
            onClick={() => void addEntry()}
            className="w-full rounded-full bg-white py-2 text-sm font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
          >
            手动加入 API 账本
          </button>
        </div>
      </div>
      {apiItems.length > 0 && (
        <ul className="mt-2 space-y-1">
          {apiItems.map((item) => (
            <li key={item.id} className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-sm text-zinc-300 hover:bg-zinc-800">
              <span className="shrink-0 rounded-full bg-sky-950 px-1.5 py-0.5 text-[10px] text-sky-300">
                {item.source === "api-manual" ? "API · 手动" : "API · 历史"}
              </span>
              <span className="min-w-0 flex-1 truncate" title={item.label}>{item.label}</span>
              <span className="shrink-0 font-mono text-xs text-zinc-500">{usageAmountLabel(item)}</span>
              {item.source === "api-manual" && (
                <button
                  type="button"
                  disabled={busy}
                  aria-label={`删除手动 API 记录 ${item.label}`}
                  title="删除这条手动记录"
                  onClick={() => void deleteEntry(item.id)}
                  className="shrink-0 rounded-lg p-1 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200 disabled:opacity-50"
                >
                  <X size={13} />
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </>
  );
}


function QuotaGuardSection(props: {
  quotaGuard?: { autoResumeEnabled: boolean; frozen: boolean; needsConfirm: boolean; pendingSegments: number; batchPendingSegments: number; authorizedSegments: number; estimatedCostPerSegment: number; estimatedBatchCost: number; estimatedTotalCost: number; nextSegmentTitle: string; videoRouteLabel?: string; videoRouteIsApi?: boolean };
  showNotice: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const [busy, setBusy] = useState(false);
  const g = props.quotaGuard;
  const setAutoResume = async (enabled: boolean) => {
    setBusy(true);
    try {
      const res = await api.setAutoResume({ enabled, confirm: enabled });
      props.showNotice(res.message);
      await queryClient.invalidateQueries({ queryKey: ["state"] });
    } catch (e) {
      props.showNotice(e instanceof Error ? e.message : "额度防护开关设置失败");
    } finally {
      setBusy(false);
    }
  };
  return (
    <div className="mt-3 rounded-xl bg-[#141415] px-4 py-3">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs text-zinc-500">额度防护 · 自动续跑</p>
        <span className={`rounded-full px-2 py-0.5 text-[11px] ${g?.autoResumeEnabled ? "bg-[#f5c518]/15 text-[#f5c518]" : "bg-zinc-800 text-zinc-300"}`}>
          {g?.frozen ? "导入已冻结" : g?.autoResumeEnabled ? "已开启（默认）" : "已关闭"}
        </span>
      </div>
      <p className="mt-2 text-xs leading-relaxed text-zinc-400">
        自动续跑默认开启：打开/刷新画布自动接力已确认/已代批批次内待生成段，不用逐次点击；未授权批次仍在横幅明示渠道与预计消耗（Muse 原生 ✦60/段、第三方走服务商额度，同批最多 6 段），确认后才生成，绝不擅自新开批次。导入他人画布先冻结未确认批次。一键关闭会撤销未发起段授权。重复发起与重复回调自动去重。
        {g && g.pendingSegments > 0 ? ` 当前还剩 ${g.pendingSegments} 段，本批走${g.videoRouteLabel ?? "Muse 原生"}，预计 Muse 消耗 ✦${g.estimatedBatchCost}。` : ""}
      </p>
      {g?.autoResumeEnabled ? (
        <button type="button" disabled={busy} onClick={() => void setAutoResume(false)} className="mt-2 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50">
          一键关闭自动续跑并暂停未发起分段
        </button>
      ) : (
        <button type="button" disabled={busy} onClick={() => void setAutoResume(true)} className="mt-2 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50">
          一键开启自动续跑
        </button>
      )}
    </div>
  );
}

function BalanceSection(props: {
  balance: { weeklyUsedPercent: number | null; weeklyResetLabel: string | null; additionalLeftLabel: string | null; additionalUsedPercent: number | null; hasSubscription: boolean; updatedAt: string } | null;
  balanceRefresh: { pending: boolean; pendingSince: string | null; lastReason: string; lastError: string | null } | null;
  showNotice: (msg: string) => void;
}) {
  const queryClient = useQueryClient();
  const [starting, setStarting] = useState(false);
  const pending = Boolean(props.balanceRefresh?.pending);
  const refreshing = starting || pending;
  const refresh = async () => {
    setStarting(true);
    try {
      const res = await api.refreshBalance({});
      if (!res.ok) throw new Error(res.error ?? "刷新启动失败");
      props.showNotice("正在读取账号额度，完成后顶栏自动更新");
      // 拉一次状态拿到 pending 标记，之后靠 getState 轮询等新快照回写
      await queryClient.invalidateQueries({ queryKey: ["state"] });
    } catch (e) {
      props.showNotice(e instanceof Error ? e.message : "刷新失败");
    } finally {
      setStarting(false);
    }
  };
  const b = props.balance;
  return (
    <div className="rounded-xl bg-[#141415] px-4 py-3">
      <div className="flex items-center justify-between">
        <p className="text-xs text-zinc-500">账号额度{b ? ` · ${new Date(b.updatedAt).toLocaleString("zh-CN")} 更新` : ""}{pending ? " · 正在刷新…" : ""}</p>
        <button type="button" onClick={() => void refresh()} disabled={refreshing} className="flex shrink-0 items-center gap-1 whitespace-nowrap rounded-full bg-zinc-800 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-50">
          {refreshing ? <Loader2 size={12} className="animate-spin" /> : <RotateCcw size={12} />} {pending ? "刷新中" : "刷新余额"}
        </button>
      </div>
      <p className="mt-1.5 text-xs leading-relaxed text-zinc-500">
        每次图片/视频完整生成后（Agent 对话、节点、批量整批、长视频整批合成；失败也算）会自动刷新一次，同一批只刷一次；也可以点「刷新余额」手动刷新。
      </p>
      {!pending && props.balanceRefresh?.lastError && (
        <p className="mt-1.5 text-xs leading-relaxed text-amber-300/90">
          上次额度刷新失败（{props.balanceRefresh.lastError}），已保留{b ? ` ${new Date(b.updatedAt).toLocaleString("zh-CN")} 的` : "旧"}快照，生成结果不受影响。
        </p>
      )}
      {b ? (
        <>
          <div className="mt-3 space-y-3">
            <div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-zinc-300">每周额度{b.hasSubscription ? "" : "（免费）"}</span>
                <span className="font-mono font-semibold">{b.weeklyUsedPercent != null ? `剩余 ${100 - b.weeklyUsedPercent}%` : "—"}</span>
              </div>
              <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-zinc-800" role="progressbar" aria-label="每周额度剩余" aria-valuenow={b.weeklyUsedPercent != null ? 100 - b.weeklyUsedPercent : 0} aria-valuemin={0} aria-valuemax={100}>
                <div className="h-full rounded-full bg-[#f5c518]" style={{ width: `${b.weeklyUsedPercent != null ? 100 - b.weeklyUsedPercent : 0}%` }} />
              </div>
              {b.weeklyResetLabel && <p className="mt-1 text-xs text-zinc-500">{b.weeklyResetLabel}</p>}
            </div>
            <div>
              <div className="flex items-baseline justify-between text-sm">
                <span className="text-zinc-300">额外 token 余额</span>
                <span className="font-mono font-semibold">{b.additionalLeftLabel ?? "—"}</span>
              </div>
              {b.additionalUsedPercent != null && (
                <div className="mt-1.5 h-2 overflow-hidden rounded-full bg-zinc-800" role="progressbar" aria-label="额外 token 剩余" aria-valuenow={100 - b.additionalUsedPercent} aria-valuemin={0} aria-valuemax={100}>
                  <div className="h-full rounded-full bg-[#3b82f6]" style={{ width: `${100 - b.additionalUsedPercent}%` }} />
                </div>
              )}
            </div>
          </div>
          <p className="mt-3 rounded-lg bg-zinc-800/70 px-3 py-2 text-sm text-zinc-200">
            账号总余额 = 周额度剩余 {b.weeklyUsedPercent != null ? `${100 - b.weeklyUsedPercent}%` : "—"} + 额外 token {b.additionalLeftLabel ?? "—"}
          </p>
          <p className="mt-2 text-xs leading-relaxed text-zinc-500">
            每周额度平台只给百分比、不公布精确 token 数，所以合计只能这样并列呈现，无法精确折算成一个 token 总数。生成与 Agent 实际消耗账号额度。
          </p>
        </>
      ) : (
        <p className="mt-2 text-sm leading-relaxed text-zinc-400">还没有读取过账号额度，点「刷新余额」读取每周额度与额外 token 剩余。</p>
      )}
    </div>
  );
}

function PromptLibrary(props: {
  onInsert: (prompt: string) => void;
  onInsertToAgent: (prompt: string) => void;
  favorites: PromptFavorite[];
  onAddFavorite: (title: string, prompt: string, tag?: string) => void;
  onDeleteFavorite: (id: string) => void;
  showNotice: (m: string) => void;
}) {
  const [q, setQ] = useState("");
  const [tag, setTag] = useState("全部");
  const [draftTitle, setDraftTitle] = useState("");
  const [draftPrompt, setDraftPrompt] = useState("");
  const tags = ["全部", ...Array.from(new Set(PROMPT_LIBRARY.map((x) => x.tag)))];
  const list = PROMPT_LIBRARY.filter((x) => (tag === "全部" || x.tag === tag) && (!q || x.title.includes(q) || x.prompt.toLowerCase().includes(q.toLowerCase())));
  const favs = props.favorites.filter((f) => !q || f.title.includes(q) || f.prompt.toLowerCase().includes(q.toLowerCase()));
  const copy = (prompt: string) => {
    void (async () => {
      try { await navigator.clipboard.writeText(prompt); props.showNotice("提示词已复制"); }
      catch { props.showNotice("复制失败，请长按选中提示词手动复制"); }
    })();
  };
  const actions = (prompt: string) => (
    <div className="mt-2 flex flex-wrap gap-1.5">
      <button type="button" onClick={() => props.onInsert(prompt)} className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900 hover:bg-zinc-200">填入节点</button>
      <button type="button" onClick={() => props.onInsertToAgent(prompt)} className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-700">填入 Agent</button>
      <button type="button" onClick={() => copy(prompt)} className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700">复制</button>
    </div>
  );
  return (
    <>
      <input aria-label="搜索提示词" value={q} onChange={(e) => setQ(e.target.value)} placeholder="搜索提示词标题或内容" className="mb-3 w-full rounded-lg bg-[#141415] px-3 py-2 text-sm outline-none placeholder:text-zinc-600" />
      <p className="mb-1.5 flex items-center gap-1.5 text-xs font-medium text-zinc-200">
        <Star size={13} className="fill-[#f5c518] text-[#f5c518]" /> 我的收藏（{props.favorites.length}）
      </p>
      {favs.length === 0 ? (
        <p className="mb-3 text-xs leading-relaxed text-zinc-500">
          还没有收藏。在节点面板点「收藏提示词」，或在下方手动添加；收藏后可一键套用到选中节点或 Agent 输入框。
        </p>
      ) : (
        <ul className="mb-3 space-y-2">
          {favs.map((fav) => (
            <li key={fav.id} className="rounded-xl bg-[#141415] px-3 py-2.5 ring-1 ring-[#f5c518]/30">
              <p className="flex items-center gap-1 text-sm text-zinc-100">
                <span className="min-w-0 flex-1 truncate">{fav.title}</span>
                {fav.tag && <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">{fav.tag}</span>}
                <button
                  type="button"
                  aria-label={`删除收藏 ${fav.title}`}
                  onClick={() => props.onDeleteFavorite(fav.id)}
                  className="shrink-0 rounded-md p-1 text-zinc-500 hover:bg-zinc-800 hover:text-red-300"
                >
                  <Trash2 size={13} />
                </button>
              </p>
              <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-zinc-500">{fav.prompt}</p>
              {actions(fav.prompt)}
            </li>
          ))}
        </ul>
      )}
      <div className="mb-4 rounded-xl bg-[#141415] px-3 py-2.5">
        <p className="text-xs font-medium text-zinc-200">手动收藏一条提示词</p>
        <input
          aria-label="收藏提示词标题"
          value={draftTitle}
          onChange={(e) => setDraftTitle(e.target.value)}
          placeholder="标题（可空，自动取提示词开头）"
          className="mt-2 w-full rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs outline-none placeholder:text-zinc-600"
        />
        <textarea
          aria-label="收藏提示词内容"
          value={draftPrompt}
          onChange={(e) => setDraftPrompt(e.target.value)}
          placeholder="粘贴或写下要收藏的提示词…"
          rows={3}
          className="mt-1.5 w-full resize-none rounded-lg bg-zinc-900 px-2.5 py-1.5 text-xs leading-relaxed outline-none placeholder:text-zinc-600"
        />
        <button
          type="button"
          disabled={!draftPrompt.trim()}
          onClick={() => {
            props.onAddFavorite(draftTitle, draftPrompt);
            setDraftTitle(""); setDraftPrompt("");
          }}
          className="mt-1.5 flex items-center gap-1 rounded-full bg-[#f5c518] px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-[#ffd83d] disabled:opacity-40"
        >
          <Star size={13} /> 加入收藏
        </button>
      </div>
      <p className="mb-1.5 text-xs font-medium text-zinc-200">内置提示词库</p>
      <div className="mb-3 flex flex-wrap gap-1.5">
        {tags.map((t) => (
          <button key={t} type="button" onClick={() => setTag(t)} className={`rounded-full px-3 py-1 text-xs ${tag === t ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-300 hover:bg-zinc-700"}`}>{t}</button>
        ))}
      </div>
      <ul className="space-y-2">
        {list.map((item) => {
          const favorited = props.favorites.some((f) => f.prompt === item.prompt);
          return (
            <li key={item.title} className="rounded-xl bg-[#141415] px-3 py-2.5">
              <p className="flex items-center gap-1 text-sm text-zinc-100">
                <span className="min-w-0 flex-1 truncate">{item.title}</span>
                <span className="shrink-0 rounded bg-zinc-800 px-1.5 py-0.5 text-[11px] text-zinc-400">{item.tag}</span>
                <button
                  type="button"
                  aria-label={favorited ? `${item.title} 已收藏` : `收藏 ${item.title}`}
                  title={favorited ? "已在收藏里" : "收藏这条提示词"}
                  disabled={favorited}
                  onClick={() => props.onAddFavorite(item.title, item.prompt, item.tag)}
                  className="shrink-0 rounded-md p-1 text-zinc-400 hover:bg-zinc-800 hover:text-[#f5c518] disabled:opacity-60"
                >
                  <Star size={14} className={favorited ? "fill-[#f5c518] text-[#f5c518]" : ""} />
                </button>
              </p>
              <p className="mt-1 line-clamp-3 text-xs leading-relaxed text-zinc-500">{item.prompt}</p>
              {actions(item.prompt)}
            </li>
          );
        })}
        {list.length === 0 && <li className="text-sm text-zinc-500">没有匹配的提示词</li>}
      </ul>
    </>
  );
}

function ShortcutsPanel() {
  const rows: [string, string][] = [
    ["选择模式拖空白", "框选多个节点（实时高亮）"], ["抓手模式 / 空格 + 拖动", "平移画布"],
    ["鼠标中键 + 拖动", "在画布任意位置（节点上也可以）平移画布，任何模式下生效"],
    ["V / H", "切换选择 / 抓手模式"], ["滚轮 / 双指", "缩放画布"], ["右键空白", "新建节点菜单"],
    ["双击空白", "在双击位置弹出新建节点菜单"], ["Ctrl/⌘ + 拖动", "任意模式框选"], ["Shift + 框选", "在已有选择上追加"],
    ["Shift / Ctrl / ⌘ + 点击", "追加/取消选择单个节点"], ["点空白 / Esc", "取消选择"],
    ["Ctrl/⌘ + A", "全选节点"], ["Ctrl/⌘ + C / V", "复制 / 粘贴节点（含连线）"],
    ["粘贴图片/文本", "从系统剪贴板导入画布"], ["Ctrl/⌘ + Z", "撤销"], ["Ctrl/⌘ + Shift + Z / Ctrl + Y", "重做"],
    ["Delete / Backspace", "删除选中节点"], ["Esc", "取消选择并关闭浮层"], ["拖节点右下角", "缩放节点宽度"],
    ["拖节点右侧蓝点", "连线到其他节点"], ["Ctrl/⌘ + K", "命令面板（搜索并执行常用操作）"], ["F", "适应视图（全部节点收进屏幕）"],
    ["框选后工具条", "左/中/右/上/中/下对齐、水平/垂直等距分布、批量复制/删除"],
    ["拖资产/素材候选", "从资产库或 Agent 素材候选拖到画布任意位置落点"],
    ["分镜时间轴", "底部横向段落：拖拽或左右箭头调序、点段预览、按新顺序重新合成"],
    ["节点版本历史", "展开节点底部查看历史版本，预览对比并回退（不重新生成）"],
  ];
  return (
    <ul className="space-y-1">
      {rows.map(([k, v]) => (
        <li key={k} className="flex items-center justify-between gap-3 rounded-lg bg-[#141415] px-3 py-2 text-sm">
          <span className="font-mono text-xs text-zinc-200">{k}</span>
          <span className="text-right text-zinc-400">{v}</span>
        </li>
      ))}
    </ul>
  );
}

function ProjectsPanel(props: {
  projects: { id: number; name: string; updatedAt: string }[];
  projectId: number;
  onChanged: () => void;
  onExport: () => void;
  onImport: () => void;
  showNotice: (m: string) => void;
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [forceDeleteId, setForceDeleteId] = useState<number | null>(null);
  const act = async (fn: () => Promise<{ ok: boolean; error?: string }>, msg: string) => {
    try {
      const res = await fn();
      if (!res.ok) throw new Error(res.error ?? "操作失败");
      props.onChanged();
      props.showNotice(msg);
    } catch (e) { props.showNotice(e instanceof Error ? e.message : "操作失败"); }
  };
  return (
    <>
      <div className="mb-3 flex flex-wrap gap-1.5">
        <button type="button" onClick={() => void act(() => api.createProject({ name: "未命名项目" }), "已新建项目")} className="flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200"><Plus size={13} /> 新建项目</button>
        <button type="button" onClick={props.onExport} className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"><Download size={13} /> 导出 JSON</button>
        <button type="button" onClick={props.onImport} className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700"><Upload size={13} /> 导入 JSON</button>
      </div>
      <ul className="space-y-2">
        {props.projects.map((pr) => (
          <li key={pr.id} className={`rounded-xl px-3 py-2.5 ${pr.id === props.projectId ? "bg-zinc-800" : "bg-[#141415]"}`}>
            <p className="truncate text-sm text-zinc-100">{pr.name}{pr.id === props.projectId && <span className="ml-2 rounded bg-[#f5c518] px-1.5 py-0.5 text-[11px] font-semibold text-zinc-900">当前</span>}</p>
            <p className="mt-0.5 text-xs text-zinc-500">更新于 {new Date(pr.updatedAt).toLocaleString("zh-CN")}</p>
            <div className="mt-2 flex gap-1.5">
              {pr.id !== props.projectId && (
                <button type="button" onClick={() => void act(() => api.switchProject({ projectId: pr.id }), `已切换到「${pr.name}」`)} className="rounded-full bg-white px-3 py-1 text-xs font-semibold text-zinc-900 hover:bg-zinc-200">打开</button>
              )}
              {confirmDeleteId === pr.id ? (
                <>
                  <button type="button" onClick={() => {
                    const force = forceDeleteId === pr.id;
                    void (async () => {
                      try {
                        const res = await api.deleteProject({ projectId: pr.id, force });
                        if (!res.ok) {
                          if (!force && /生成中|未完成/.test(res.error ?? "")) setForceDeleteId(pr.id);
                          throw new Error(res.error ?? "删除失败");
                        }
                        setConfirmDeleteId(null); setForceDeleteId(null);
                        props.onChanged(); props.showNotice("项目已删除");
                      } catch (e) { props.showNotice(e instanceof Error ? e.message : "删除失败"); }
                    })();
                  }} className="rounded-full bg-red-600 px-3 py-1 text-xs font-semibold text-white hover:bg-red-500">{forceDeleteId === pr.id ? "仍要强制删除" : "确认删除"}</button>
                  <button type="button" onClick={() => { setConfirmDeleteId(null); setForceDeleteId(null); }} className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-zinc-300 hover:bg-zinc-700">取消</button>
                </>
              ) : (
                <button type="button" onClick={() => setConfirmDeleteId(pr.id)} className="rounded-full bg-zinc-800 px-3 py-1 text-xs text-red-300 hover:bg-zinc-700">删除</button>
              )}
            </div>
          </li>
        ))}
      </ul>
      <p className="mt-3 text-xs leading-relaxed text-zinc-500">项目名在顶部直接修改。导出 JSON 备份的是节点结构、提示词与资产引用（不含媒体文件本身、也不含 API Key），在本空间内导入可继续引用已有资产，换到别处媒体需重新生成或上传；导入会新建一个项目，自动续跑默认冻结，确认预计消耗后才生成，不会打开就自动消耗额度。</p>
    </>
  );
}

/* ================= 右侧 Agent ================= */
// 聊天内 Markdown 轻量渲染：选题/剧本/分镜等文本成果直接在对话框里完整
// 呈现，需要可读排版（标题/加粗/列表/分段），而不是一整块纯文本。
// 只做安全的行内/块级子集，全部渲染为 React 节点，不用 innerHTML。
function renderInlineRich(text: string, keyPrefix: string): ReactNode[] {
  const parts = text.split(/(\*\*[^*]+\*\*)/g);
  return parts.map((part, i) => {
    if (part.startsWith("**") && part.endsWith("**") && part.length > 4) {
      return <strong key={`${keyPrefix}-${i}`} className="font-semibold text-white">{part.slice(2, -2)}</strong>;
    }
    return <span key={`${keyPrefix}-${i}`}>{part}</span>;
  });
}

function RichChatText({ content }: { content: string }) {
  const lines = content.split("\n");
  const blocks: ReactNode[] = [];
  let listBuf: { ordered: boolean; items: string[] } | null = null;
  const flushList = () => {
    if (!listBuf) return;
    const buf = listBuf;
    listBuf = null;
    const key = `list-${blocks.length}`;
    blocks.push(
      buf.ordered ? (
        <ol key={key} className="list-decimal space-y-0.5 pl-5">
          {buf.items.map((item, i) => <li key={i}>{renderInlineRich(item, `${key}-${i}`)}</li>)}
        </ol>
      ) : (
        <ul key={key} className="list-disc space-y-0.5 pl-5">
          {buf.items.map((item, i) => <li key={i}>{renderInlineRich(item, `${key}-${i}`)}</li>)}
        </ul>
      ),
    );
  };
  lines.forEach((raw, idx) => {
    const line = raw.trimEnd();
    const heading = line.match(/^(#{1,4})\s+(.*)$/);
    if (heading) {
      flushList();
      const level = (heading[1] ?? "#").length;
      blocks.push(
        <p key={`h-${idx}`} className={level <= 2 ? "pt-1.5 text-[15px] font-semibold text-white" : "pt-1 text-sm font-semibold text-zinc-100"}>
          {renderInlineRich(heading[2] ?? "", `h-${idx}`)}
        </p>,
      );
      return;
    }
    if (/^\s*(-{3,}|\*{3,})\s*$/.test(line)) {
      flushList();
      blocks.push(<hr key={`hr-${idx}`} className="border-zinc-700" />);
      return;
    }
    const ul = line.match(/^\s*[-•*]\s+(.*)$/);
    const ol = line.match(/^\s*\d{1,2}[.、)]\s*(.*)$/);
    if (ul || ol) {
      const ordered = Boolean(ol);
      const item = (ul?.[1] ?? ol?.[1] ?? "").trim();
      if (!listBuf || listBuf.ordered !== ordered) { flushList(); listBuf = { ordered, items: [] }; }
      const buf = listBuf;
      if (buf) buf.items.push(item);
      return;
    }
    flushList();
    if (!line.trim()) {
      blocks.push(<div key={`sp-${idx}`} className="h-1.5" />);
      return;
    }
    blocks.push(<p key={`p-${idx}`}>{renderInlineRich(line.replace(/^>\s?/, ""), `p-${idx}`)}</p>);
  });
  flushList();
  return <div className="space-y-1">{blocks}</div>;
}

function AgentPanel(props: {
  open: boolean;
  onClose: () => void;
  chat: { id: number; role: "user" | "assistant"; content: string; sessionId: string }[];
  nodes: CanvasNode[];
  selectedNode?: CanvasNode;
  onUpload: () => void;
  showNotice: (msg: string) => void;
  skills: { id: string; name: string; desc?: string; content: string }[];
  onSaveSkill: (skill: { id: string; name: string; content: string }) => void;
  onDeleteSkill: (id: string) => void;
  onInsertTextNode: (text: string) => void;
  onPasteImage: (file: File) => void;
  materialCandidates: MaterialCandidate[];
  materialQuery: string;
  draftPrompt: { text: string; nonce: number } | null;
  preferredSessionId?: string;
}) {
  const queryClient = useQueryClient();
  const [input, setInput] = useState("");
  const [pending, setPending] = useState<string[]>([]);
  const [mentionOpen, setMentionOpen] = useState(false);
  // @ 选择器绑定：选中的节点按 id 绑定（同名节点靠 id 区分），发送时随消息
  // 一起给服务端解析；手打的 @《标题》服务端按标题匹配。
  const [mentionBindings, setMentionBindings] = useState<{ id: string; title: string }[]>([]);
  const [mentionFilter, setMentionFilter] = useState("");
  const mentionStartRef = useRef<number | null>(null);
  const [sessionId, setSessionId] = useState("default");
  const manualSessionRef = useRef(false);
  // 公司转接/长视频进度写在项目 sessionId 下；面板默认停在 default 会让
  // 用户看不到本项目进度、还看到旧项目对话。未手动切换时自动跟随当前项目会话。
  useEffect(() => {
    if (!manualSessionRef.current && props.preferredSessionId && props.preferredSessionId !== sessionId) {
      setSessionId(props.preferredSessionId);
    }
  }, [props.preferredSessionId, sessionId]);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [skillOpen, setSkillOpen] = useState(false);
  // Skill 开关：首次默认启用推荐套（共享视觉核心）；启用/停用选择记在
  // 本机，停用的 Skill 随请求以 disabledSkillIds 告知服务端、绝不注入
  // （含长视频 Skill 的自动激活，用户明确停用后也不再自动注入）。
  const [activeSkillIds, setActiveSkillIds] = useState<string[]>(() => loadSkillPrefs().active);
  const [disabledSkillIds, setDisabledSkillIds] = useState<string[]>(() => loadSkillPrefs().disabled);
  useEffect(() => {
    try {
      localStorage.setItem(SKILL_PREFS_KEY, JSON.stringify({ active: activeSkillIds, disabled: disabledSkillIds }));
    } catch { /* 本机存储不可用时只在本会话内生效 */ }
  }, [activeSkillIds, disabledSkillIds]);
  const [autoGenerate, setAutoGenerate] = useState(true);
  const [width, setWidth] = useState(380);
  const [skillDetailId, setSkillDetailId] = useState<string | null>(null);
  const [pickedMaterials, setPickedMaterials] = useState<string[]>([]);
  const [materialsOpen, setMaterialsOpen] = useState(true);
  const candidateKey = props.materialCandidates.map((c) => c.id).join(",");
  useEffect(() => { setPickedMaterials([]); setMaterialsOpen(true); }, [candidateKey]);
  // 提示词收藏一键套用到 Agent：追加进输入框（不自动发送，用户确认后再发）
  const draftNonce = props.draftPrompt?.nonce;
  useEffect(() => {
    if (!props.draftPrompt) return;
    const text = props.draftPrompt.text;
    setInput((v) => (v.trim() ? `${v.trim()}\n${text}` : text));
    inputRef.current?.focus();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [draftNonce]);
  const [skillDraft, setSkillDraft] = useState<{ name: string; content: string } | null>(null);
  const scrollRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLTextAreaElement>(null);

  // 面板内浮层（Skill 选择 / 历史会话 / @引用列表）统一行为：点浮层外关闭、Esc 关闭
  useEffect(() => {
    if (!skillOpen && !historyOpen && !mentionOpen) return;
    const onDown = (e: PointerEvent) => {
      const t = e.target as HTMLElement;
      if (t.closest("[data-agent-popover], [data-agent-popover-toggle]")) return;
      setSkillOpen(false);
      setHistoryOpen(false);
      setMentionOpen(false);
      setMentionFilter("");
      mentionStartRef.current = null;
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setSkillOpen(false);
        setHistoryOpen(false);
        setMentionOpen(false);
        setMentionFilter("");
        mentionStartRef.current = null;
      }
    };
    document.addEventListener("pointerdown", onDown, true);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("pointerdown", onDown, true);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [skillOpen, historyOpen, mentionOpen]);

  const sessions = useMemo(() => {
    const map = new Map<string, { id: string; title: string; count: number }>();
    for (const m of props.chat) {
      const cur = map.get(m.sessionId);
      if (!cur) map.set(m.sessionId, { id: m.sessionId, title: m.role === "user" ? m.content.slice(0, 28) : "会话", count: 1 });
      else cur.count += 1;
    }
    return Array.from(map.values()).reverse();
  }, [props.chat]);
  const messages = props.chat.filter((m) => m.sessionId === sessionId);
  const lastUser = [...messages].reverse().find((m) => m.role === "user");
  const contextChars = messages.reduce((sum, m) => sum + m.content.length, 0) + input.length;

  const send = useMutation({
    mutationFn: async (inputArg: string | { message: string; bindings: { id: string; title: string }[] }) => {
      const message = typeof inputArg === "string" ? inputArg : inputArg.message;
      const bindings = typeof inputArg === "string" ? [] : inputArg.bindings;
      const res = await api.agentChat({
        message,
        sessionId,
        skillIds: activeSkillIds,
        disabledSkillIds,
        selectedNodeId: props.selectedNode?.id,
        autoGenerate,
        mentionBindings: bindings,
      });
      if (!res.ok) throw new Error(res.error ?? "Agent 响应失败");
      return res;
    },
    onMutate: (inputArg) => setPending((p) => [...p, typeof inputArg === "string" ? inputArg : inputArg.message]),
    onSuccess: () => {
      setPending([]);
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => {
      setPending([]);
      props.showNotice(e instanceof Error ? e.message : "Agent 响应失败");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  const [elapsed, setElapsed] = useState(0);
  useEffect(() => {
    if (!send.isPending) { setElapsed(0); return; }
    const t = setInterval(() => setElapsed((s) => s + 1), 1000);
    return () => clearInterval(t);
  }, [send.isPending]);

  const insertMaterials = useMutation({
    mutationFn: async (candidateIds: string[]) => {
      const res = await api.insertMaterials({ candidateIds, sessionId });
      if (!res.ok) throw new Error(res.error ?? "插入素材失败");
      return res;
    },
    onSuccess: (res) => {
      setPickedMaterials([]);
      props.showNotice(res.inserted ? `已插入 ${res.inserted} 个素材到画布` : "这些素材已在画布上");
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
    onError: (e) => props.showNotice(e instanceof Error ? e.message : "插入素材失败"),
  });

  const deleteSession = useMutation({
    mutationFn: (id: string) => api.clearChat({ sessionId: id }),
    onSuccess: (_res, id) => {
      if (id === sessionId) { manualSessionRef.current = true; setSessionId(uid("s")); }
      queryClient.invalidateQueries({ queryKey: ["state"] });
    },
  });

  useEffect(() => {
    scrollRef.current?.scrollTo({ top: scrollRef.current.scrollHeight, behavior: "smooth" });
  }, [messages.length, pending.length, send.isPending]);

  const submit = () => {
    const message = input.trim();
    if (!message || send.isPending) return;
    // 只带走输入里还存在的 @ 绑定（用户删掉标记的绑定不发送）
    const bindings = mentionBindings.filter((b) => message.includes(`@《${b.title}》`));
    setInput("");
    setMentionBindings([]);
    setMentionOpen(false);
    setMentionFilter("");
    mentionStartRef.current = null;
    send.mutate({ message, bindings });
  };

  // 从 @ 选择器选中节点：插入 @《标题》标记并按 id 绑定；输入中正在打的
  // @片段会被整段替换，按钮触发时追加到末尾。
  const insertMention = (node: CanvasNode) => {
    setMentionBindings((b) => [...b.filter((x) => x.id !== node.id), { id: node.id, title: node.title }]);
    const token = `@《${node.title}》 `;
    setInput((v) => {
      if (mentionStartRef.current !== null) {
        const start = mentionStartRef.current;
        return v.slice(0, start) + token + v.slice(start + 1 + mentionFilter.length);
      }
      return `${v}${token}`;
    });
    setMentionOpen(false);
    setMentionFilter("");
    mentionStartRef.current = null;
    inputRef.current?.focus();
  };

  const removeMentionBinding = (b: { id: string; title: string }) => {
    setMentionBindings((list) => list.filter((x) => x.id !== b.id));
    setInput((v) => v.replace(`@《${b.title}》 `, "").replace(`@《${b.title}》`, ""));
  };

  const activeBindings = mentionBindings.filter((b) => input.includes(`@《${b.title}》`));
  const mentionCandidates = props.nodes.filter((n) => {
    if (n.type === "group" || n.type === "config") return false;
    if (!mentionFilter.trim()) return true;
    const q = mentionFilter.trim().toLowerCase();
    return n.title.toLowerCase().includes(q) || NODE_META[n.type].label.includes(q);
  });

  const toggleSkill = (id: string) => {
    if (activeSkillIds.includes(id)) {
      setActiveSkillIds(activeSkillIds.filter((x) => x !== id));
      setDisabledSkillIds((list) => [...new Set([...list, id])].slice(0, 15));
      return;
    }
    if (activeSkillIds.length >= 5) { props.showNotice("最多同时启用 5 个 Skill"); return; }
    setActiveSkillIds([...activeSkillIds, id]);
    setDisabledSkillIds((list) => list.filter((x) => x !== id));
  };

  return (
    <aside
      data-ui
      aria-label="Agent 面板"
      style={{ "--agent-panel-width": `${width}px` } as React.CSSProperties}
      className={`${props.open ? "flex" : "hidden"} absolute bottom-safe-offset-2 left-2 right-2 z-30 h-[min(78dvh,720px)] flex-col rounded-3xl border border-zinc-800 bg-[#171718] shadow-2xl sm:left-auto sm:w-[min(420px,calc(100vw-1rem))] lg:relative lg:bottom-auto lg:left-auto lg:right-auto lg:top-auto lg:mb-2 lg:mr-2 lg:h-auto lg:w-[var(--agent-panel-width)] lg:shrink-0`}
    >
      <div
        role="separator"
        aria-label="拖动调整 Agent 面板宽度"
        className="absolute -left-1 top-0 z-10 hidden h-full w-2 cursor-ew-resize lg:block"
        onPointerDown={(e) => {
          const startX = e.clientX;
          const startW = width;
          const move = (ev: PointerEvent) => setWidth(Math.min(560, Math.max(300, startW + (startX - ev.clientX))));
          const up = () => { window.removeEventListener("pointermove", move); window.removeEventListener("pointerup", up); };
          window.addEventListener("pointermove", move);
          window.addEventListener("pointerup", up);
        }}
      />
      <div className="flex items-center justify-between px-4 pb-1 pt-3.5">
        <h2 className="min-w-0 truncate text-sm font-medium">
          {messages.length ? (sessions.find((x) => x.id === sessionId)?.title ?? "会话") : "新会话"}
        </h2>
        <div className="flex shrink-0 items-center gap-1">
          <button type="button" data-agent-popover-toggle onClick={() => { setHistoryOpen(false); setMentionOpen(false); setSkillOpen((o) => !o); }} aria-expanded={skillOpen} className="rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700" title="Skill 开关：共享视觉核心为推荐套、默认启用；可停用，停用的 Skill 不会注入 Agent">
            {props.skills.length} Skills{activeSkillIds.length ? ` · 已启用 ${activeSkillIds.length}` : " · 未启用"}
          </button>
          <button type="button" data-agent-popover-toggle aria-label="历史会话" title="历史会话" onClick={() => { setSkillOpen(false); setMentionOpen(false); setHistoryOpen((o) => !o); }} className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800">
            <History size={16} />
          </button>
          <button
            type="button"
            aria-label="开始新会话"
            title="新会话"
            onClick={() => { manualSessionRef.current = true; setSessionId(uid("s")); setHistoryOpen(false); }}
            className="rounded-lg p-1.5 text-zinc-400 hover:bg-zinc-800"
          >
            <MessageSquarePlus size={16} />
          </button>
          <button
            type="button"
            aria-expanded={true}
            aria-label="收起 Agent 面板"
            title="收起 Agent 面板，只留小按钮"
            onClick={props.onClose}
            className={COLLAPSE_BTN_CLASS}
          >
            <ChevronRight size={14} /> 收起
          </button>
        </div>
      </div>

      {historyOpen && (
        <div data-agent-popover className="mx-3 mb-2 max-h-52 overflow-y-auto rounded-xl border border-zinc-800 bg-[#1e1e20] p-1.5">
          {sessions.length === 0 ? (
            <p className="px-2 py-2 text-sm text-zinc-500">还没有历史会话</p>
          ) : sessions.map((sess) => (
            <div key={sess.id} className={`flex items-center gap-1 rounded-lg px-2 py-1.5 ${sess.id === sessionId ? "bg-zinc-800" : ""}`}>
              <button type="button" onClick={() => { manualSessionRef.current = true; setSessionId(sess.id); setHistoryOpen(false); }} className="min-w-0 flex-1 truncate text-left text-sm text-zinc-200">
                {sess.title} <span className="text-xs text-zinc-500">· {sess.count} 条</span>
              </button>
              <button type="button" aria-label={`删除会话 ${sess.title}`} onClick={() => deleteSession.mutate(sess.id)} className="shrink-0 rounded p-1 text-zinc-500 hover:bg-zinc-700 hover:text-red-300">
                <Trash2 size={14} />
              </button>
            </div>
          ))}
        </div>
      )}

      <div ref={scrollRef} className="scroll-thin min-h-0 flex-1 overflow-y-auto px-4 py-2">
        {messages.length === 0 && pending.length === 0 ? (
          <div className="flex h-full flex-col items-center justify-center pb-10">
            <p className="text-center text-xl font-medium leading-relaxed">探索更多专业创作模式</p>
            <div className="mt-5 flex max-w-[300px] flex-wrap justify-center gap-2">
              {SKILLS.map((skill) => (
                <button
                  key={skill.name}
                  type="button"
                  onClick={() => { setInput(skill.template); inputRef.current?.focus(); }}
                  className="rounded-full bg-zinc-800 px-4 py-2 text-sm text-zinc-100 hover:bg-zinc-700"
                >
                  {skill.name}
                </button>
              ))}
            </div>
            <p className="mt-6 max-w-[280px] text-center text-xs leading-relaxed text-zinc-500">
              直接说需求：选题、剧本、分镜等方案会先在对话里完整给出，确认后生成的图片、视频等资产才落到左边画布并连线；说「帮我找一些 XX 素材放到画布」会检索资产库、项目节点与网络图片，候选点选插入；选中节点会自动作为引用（含上游）
            </p>
          </div>
        ) : (
          <div className="space-y-3 py-2">
            {messages.map((m) => (
              <div key={m.id} className={m.role === "user" ? "flex justify-end" : "flex flex-col items-start"}>
                <div
                  className={`${m.role === "assistant" ? "w-full max-w-[96%]" : "max-w-[88%] whitespace-pre-wrap"} rounded-2xl px-3.5 py-2.5 text-sm leading-relaxed ${
                    m.role === "user" ? "bg-zinc-700 text-white" : "bg-[#262628] text-zinc-100"
                  }`}
                >
                  {m.role === "assistant" ? <RichChatText content={m.content} /> : m.content}
                </div>
                {m.role === "assistant" && (
                  <button type="button" onClick={() => props.onInsertTextNode(m.content)} className="mt-1 rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700">
                    插入画布为文本节点
                  </button>
                )}
              </div>
            ))}
            {pending.map((m, i) => (
              <div key={`p-${i}`} className="flex justify-end">
                <div className="max-w-[88%] whitespace-pre-wrap rounded-2xl bg-zinc-700 px-3.5 py-2.5 text-sm leading-relaxed text-white">
                  {m}
                </div>
              </div>
            ))}
            {send.isPending && (
              <div className="flex items-center gap-2 px-1 py-1 text-sm text-zinc-400">
                <Loader2 size={15} className="animate-spin" />
                <span>Agent 正在处理…已等待 {elapsed} 秒（生图通常需要 30–90 秒；处理失败会自动在对话里报错，可点「重试上一条」）</span>
              </div>
            )}
            {!send.isPending && lastUser && (
              <button type="button" onClick={() => send.mutate(lastUser.content)} className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-700">
                <RotateCcw size={12} /> 重试上一条
              </button>
            )}
          </div>
        )}
      </div>

      {props.materialCandidates.length > 0 && (
        <div className="mx-3 mb-2 rounded-2xl border border-zinc-800 bg-[#1e1e20] p-2.5">
          <div className="flex items-center gap-2 px-0.5 pb-2">
            <p className="min-w-0 flex-1 truncate text-xs font-medium text-zinc-200">
              素材候选{props.materialQuery ? `「${props.materialQuery}」` : ""} · {props.materialCandidates.length} 个
            </p>
            <button
              type="button"
              aria-expanded={materialsOpen}
              onClick={() => setMaterialsOpen((o) => !o)}
              className="shrink-0 rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-300 hover:bg-zinc-700"
            >
              {materialsOpen ? "收起" : "展开"}
            </button>
          </div>
          {materialsOpen && (
            <>
              <div className="scroll-thin grid max-h-64 grid-cols-3 gap-2 overflow-y-auto pr-0.5">
                {props.materialCandidates.map((candidate, index) => {
                  const picked = pickedMaterials.includes(candidate.id);
                  const inserted = Boolean(candidate.insertedNodeId);
                  return (
                    <div
                      key={candidate.id}
                      draggable={!inserted}
                      onDragStart={(e) => {
                        e.dataTransfer.setData("application/x-muse-candidate", candidate.id);
                        e.dataTransfer.setData("text/plain", candidate.title);
                        e.dataTransfer.effectAllowed = "copy";
                      }}
                      title={inserted ? undefined : "可拖到画布任意位置落点"}
                      className={`overflow-hidden rounded-xl bg-[#141415] ring-1 ${picked ? "ring-[#f5c518]" : "ring-transparent"} ${inserted ? "" : "cursor-grab active:cursor-grabbing"}`}
                    >
                      <button
                        type="button"
                        disabled={inserted}
                        aria-pressed={picked}
                        aria-label={`${picked ? "取消选择" : "选择"}素材 ${index + 1} ${candidate.title}`}
                        onClick={() =>
                          setPickedMaterials((list) =>
                            list.includes(candidate.id) ? list.filter((x) => x !== candidate.id) : [...list, candidate.id],
                          )
                        }
                        className="block w-full text-left disabled:cursor-default"
                      >
                        <span className="relative flex aspect-video items-center justify-center overflow-hidden bg-zinc-900">
                          {candidate.kind === "image" && candidate.url ? (
                            <img src={candidate.url} alt={candidate.title} className="h-full w-full object-cover" />
                          ) : candidate.kind === "video" && candidate.url ? (
                            <video src={candidate.url} muted playsInline className="h-full w-full object-cover" />
                          ) : candidate.kind === "audio" ? (
                            <Music size={20} className="text-zinc-600" />
                          ) : (
                            <span className="line-clamp-3 px-2 text-[11px] leading-relaxed text-zinc-400">
                              {candidate.text || candidate.prompt || candidate.title}
                            </span>
                          )}
                          <span className="absolute left-1 top-1 rounded bg-black/70 px-1.5 py-0.5 text-[10px] text-zinc-100">
                            {index + 1} · {{ image: "图片", video: "视频", audio: "音频", text: "文本" }[candidate.kind]}
                          </span>
                          {inserted && (
                            <span className="absolute bottom-1 right-1 rounded bg-[#f5c518] px-1.5 py-0.5 text-[10px] font-semibold text-zinc-900">
                              已在画布
                            </span>
                          )}
                          {picked && !inserted && (
                            <span className="absolute bottom-1 right-1 rounded bg-[#f5c518] px-1.5 py-0.5 text-[10px] font-semibold text-zinc-900">
                              已选
                            </span>
                          )}
                        </span>
                        <span className="block truncate px-2 pt-1.5 text-[11px] text-zinc-200" title={candidate.title}>
                          {candidate.title}
                        </span>
                      </button>
                      <p className="flex items-center gap-1 px-2 pb-1.5 text-[10px] text-zinc-500" title={candidate.sourceLabel}>
                        <span className="min-w-0 truncate">{candidate.sourceLabel}</span>
                        {candidate.sourceUrl && (
                          <>
                            <span aria-hidden="true">·</span>
                            <a
                              href={candidate.sourceUrl}
                              target="_blank"
                              rel="noreferrer"
                              className="shrink-0 text-zinc-300 underline decoration-zinc-600 underline-offset-2 hover:text-white"
                              aria-label={`查看素材 ${index + 1} 来源页面`}
                            >
                              来源
                            </a>
                          </>
                        )}
                      </p>
                    </div>
                  );
                })}
              </div>
              <div className="flex flex-wrap gap-1.5 pt-2">
                <button
                  type="button"
                  disabled={pickedMaterials.length === 0 || insertMaterials.isPending}
                  onClick={() => insertMaterials.mutate(pickedMaterials)}
                  className="rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-40"
                >
                  {insertMaterials.isPending ? "插入中…" : `插入所选（${pickedMaterials.length}）`}
                </button>
                <button
                  type="button"
                  disabled={insertMaterials.isPending}
                  onClick={() => insertMaterials.mutate(props.materialCandidates.map((c) => c.id))}
                  className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                >
                  全部插入
                </button>
                {props.materialCandidates.length > 3 && (
                  <button
                    type="button"
                    disabled={insertMaterials.isPending}
                    onClick={() => insertMaterials.mutate(props.materialCandidates.slice(0, 3).map((c) => c.id))}
                    className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-200 hover:bg-zinc-700 disabled:opacity-40"
                  >
                    前 3 张插入
                  </button>
                )}
              </div>
            </>
          )}
        </div>
      )}

      <div className="px-3 pb-3">
        {activeSkillIds.length > 0 && (
          <div className="mb-2 flex flex-wrap gap-1.5">
            {props.skills.filter((sk) => activeSkillIds.includes(sk.id)).map((sk) => (
              <button key={sk.id} type="button" onClick={() => toggleSkill(sk.id)} aria-label={`停用 Skill ${sk.name}`} title="已启用，点击停用；停用后不注入 Agent" className="rounded-full bg-[#f5c518] px-2.5 py-1 text-xs font-semibold text-zinc-900">
                Skill · {sk.name} ×
              </button>
            ))}
          </div>
        )}
        {props.selectedNode && (
          <p className="mb-2 truncate text-xs text-zinc-500">引用选中节点：《{props.selectedNode.title}》（含其上游节点）</p>
        )}
        {activeBindings.length > 0 && (
          <div className="mb-2 flex flex-wrap items-center gap-1.5">
            <span className="text-[11px] text-zinc-500">已 @ 引用（将连线到新节点作参考）：</span>
            {activeBindings.map((b) => (
              <span key={b.id} className="flex items-center gap-1 rounded-full bg-sky-500/20 px-2 py-0.5 text-[11px] text-sky-200">
                @{b.title}
                <button type="button" aria-label={`移除引用 ${b.title}`} onClick={() => removeMentionBinding(b)} className="rounded-full p-0.5 hover:bg-sky-500/30">
                  <X size={11} />
                </button>
              </span>
            ))}
          </div>
        )}
        <div className="relative rounded-2xl border border-zinc-800 bg-[#1e1e20] p-3">
          {mentionOpen && (
            <div data-agent-popover className="scroll-thin absolute bottom-full left-0 mb-2 max-h-56 w-72 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-zinc-800 bg-[#262628] p-1.5 shadow-2xl">
              <p className="px-2 pb-1 pt-1 text-[11px] text-zinc-500">引用画布节点作参考输入：发送后，被 @ 的节点会连线到新建节点</p>
              {mentionCandidates.length === 0 ? (
                <p className="px-2 py-2 text-sm text-zinc-500">{props.nodes.length === 0 ? "画布上还没有节点可引用" : "没有标题匹配的节点"}</p>
              ) : mentionCandidates.map((n) => (
                <button
                  key={n.id}
                  type="button"
                  onClick={() => insertMention(n)}
                  className="flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-sm text-zinc-200 hover:bg-zinc-700"
                >
                  {n.url && (n.type === "image" || n.type === "subject" || n.type === "panorama") ? (
                    <img src={n.url} alt="" className="h-9 w-12 shrink-0 rounded object-cover" />
                  ) : n.url && n.type === "video" ? (
                    <video src={n.url} muted playsInline preload="metadata" aria-hidden="true" className="h-9 w-12 shrink-0 rounded object-cover" />
                  ) : (
                    <span className="flex h-9 w-12 shrink-0 items-center justify-center rounded bg-zinc-800 text-[11px] text-zinc-400">{NODE_META[n.type].label}</span>
                  )}
                  <span className="min-w-0 flex-1">
                    <span className="block truncate">{n.title}</span>
                    <span className="block text-[11px] text-zinc-500">
                      {NODE_META[n.type].label}
                      {(n.type === "image" || n.type === "video" || n.type === "audio") && !n.url ? " · 还没有媒体，引用后无法作参考传入" : ""}
                    </span>
                  </span>
                </button>
              ))}
            </div>
          )}
          {skillOpen && (
            <div data-agent-popover className="scroll-thin absolute bottom-full left-0 mb-2 max-h-[min(600px,72vh)] w-80 max-w-[calc(100vw-2rem)] overflow-y-auto rounded-xl border border-zinc-800 bg-[#262628] p-2 shadow-2xl">
              <p className="px-1 pb-1.5 text-xs leading-relaxed text-zinc-500">Skill 开关（最多同时启用 5 个）：共享视觉核心为推荐套、默认启用；只注入已启用 Skill 的核心规则，停用的不注入。</p>
              {props.skills.map((sk) => (
                <div key={sk.id}>
                <div className="flex items-center gap-1">
                  <button type="button" onClick={() => toggleSkill(sk.id)} aria-pressed={activeSkillIds.includes(sk.id)} aria-label={`Skill ${sk.name}`} title={activeSkillIds.includes(sk.id) ? "已启用，点击停用" : "未启用，点击启用"} className={`min-w-0 flex-1 rounded-lg px-2.5 py-2 text-left hover:bg-zinc-700 ${activeSkillIds.includes(sk.id) ? "bg-zinc-700 text-white" : "text-zinc-200"}`}>
                    <span className="block truncate text-sm">{activeSkillIds.includes(sk.id) ? "✓ 已启用 · " : ""}{sk.name}</span>
                    {sk.desc && <span className="block truncate text-[11px] text-zinc-500">{sk.desc}</span>}
                  </button>
                  <button type="button" aria-label={`查看 Skill ${sk.name} 详情`} aria-expanded={skillDetailId === sk.id} onClick={() => setSkillDetailId(skillDetailId === sk.id ? null : sk.id)} className="shrink-0 rounded p-1.5 text-zinc-500 hover:bg-zinc-700 hover:text-zinc-200">
                    <ChevronDown size={14} className={skillDetailId === sk.id ? "rotate-180" : ""} />
                  </button>
                  {!sk.id.startsWith("builtin-") && (
                    <button type="button" aria-label={`删除 Skill ${sk.name}`} onClick={() => { props.onDeleteSkill(sk.id); setActiveSkillIds((l) => l.filter((x) => x !== sk.id)); setDisabledSkillIds((l) => l.filter((x) => x !== sk.id)); }} className="shrink-0 rounded p-1 text-zinc-500 hover:text-red-300">
                      <Trash2 size={14} />
                    </button>
                  )}
                </div>
                {skillDetailId === sk.id && (
                  <p className="mx-1 mb-1.5 whitespace-pre-wrap break-words rounded-lg bg-[#141415] px-2.5 py-2 text-xs leading-relaxed text-zinc-400">{sk.content}</p>
                )}
                </div>
              ))}
              {skillDraft ? (
                <div className="mt-2 space-y-1.5 border-t border-zinc-700 pt-2">
                  <input aria-label="Skill 名称" {...FIELDS.saveCanvas.canvas.skills.name} value={skillDraft.name} onChange={(e) => setSkillDraft({ ...skillDraft, name: e.target.value })} placeholder="Skill 名称" className="w-full rounded-lg bg-[#141415] px-2.5 py-2 text-sm outline-none placeholder:text-zinc-600" />
                  <textarea aria-label="Skill 内容" {...FIELDS.saveCanvas.canvas.skills.content} value={skillDraft.content} onChange={(e) => setSkillDraft({ ...skillDraft, content: e.target.value })} placeholder="写这个 Skill 的创作规则、提示词结构与输出格式…" rows={4} className="w-full resize-none rounded-lg bg-[#141415] px-2.5 py-2 text-sm outline-none placeholder:text-zinc-600" />
                  <div className="flex gap-1.5">
                    <button type="button" disabled={!skillDraft.name.trim() || !skillDraft.content.trim()} onClick={() => {
                      const skill = { id: uid("sk"), name: skillDraft.name.trim(), content: skillDraft.content.trim() };
                      props.onSaveSkill(skill);
                      setActiveSkillIds((l) => [...l.slice(-4), skill.id]);
                      setDisabledSkillIds((l) => l.filter((x) => x !== skill.id));
                      setSkillDraft(null);
                      props.showNotice("Skill 已保存并启用");
                    }} className="rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 disabled:opacity-40">保存 Skill</button>
                    <button type="button" onClick={() => setSkillDraft(null)} className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300">取消</button>
                  </div>
                </div>
              ) : (
                <button type="button" onClick={() => setSkillDraft({ name: "", content: "" })} className="mt-1.5 w-full rounded-lg px-2.5 py-2 text-left text-sm text-zinc-300 hover:bg-zinc-700">
                  + 新建我的 Skill
                </button>
              )}
            </div>
          )}
          <textarea
            ref={inputRef}
            aria-label="给 Agent 的需求"
            {...FIELDS.agentChat.message}
            value={input}
            onChange={(e) => {
              const v = e.target.value;
              setInput(v);
              // 输入 @ 即弹出节点选择器：光标前最近的 @ 片段作为过滤词，
              // 片段里出现空格/书名号（已插入完整标记）时关闭。
              const caret = e.target.selectionStart ?? v.length;
              const before = v.slice(0, caret);
              const at = before.lastIndexOf("@");
              if (at >= 0) {
                const seg = before.slice(at + 1);
                if (seg.length <= 16 && !/[\s@《》]/.test(seg)) {
                  mentionStartRef.current = at;
                  setMentionFilter(seg);
                  setMentionOpen(true);
                  return;
                }
              }
              if (mentionOpen) {
                setMentionOpen(false);
                setMentionFilter("");
                mentionStartRef.current = null;
              }
            }}
            onPaste={(e) => {
              const file = Array.from(e.clipboardData.files)[0];
              if (file && file.type.startsWith("image/")) {
                e.preventDefault();
                props.onPasteImage(file);
                props.showNotice("参考图已插入画布");
              }
            }}
            onKeyDown={(e) => {
              if (e.key === "Enter" && !e.shiftKey) {
                e.preventDefault();
                // @ 选择器打开时回车先选中第一个候选，不直接发送
                if (mentionOpen && mentionCandidates.length > 0) {
                  const first = mentionCandidates[0];
                  if (first) { insertMention(first); return; }
                }
                submit();
              }
            }}
            placeholder="输入想法、剧本或上传参考；输入 @ 引用画布节点作参考（如 @《角色三视图》生成打架的视频）；找素材说「帮我找 3 张 XX 图片素材放到画布」"
            rows={3}
            className="w-full resize-none bg-transparent text-sm leading-relaxed text-zinc-100 outline-none placeholder:text-zinc-500"
          />
          <div className="mt-1 flex items-center gap-1">
            <button type="button" aria-label="上传参考素材" title="上传参考" onClick={props.onUpload} className="rounded-lg p-1.5 text-zinc-300 hover:bg-zinc-800">
              <Plus size={17} />
            </button>
            <button
              type="button"
              aria-label="选择 Skill"
              title="选择 Skill"
              data-agent-popover-toggle
              aria-expanded={skillOpen}
              onClick={() => { setHistoryOpen(false); setMentionOpen(false); setSkillOpen((o) => !o); }}
              className={`rounded-lg p-1.5 hover:bg-zinc-800 ${activeSkillIds.length ? "text-[#f5c518]" : "text-zinc-300"}`}
            >
              <SlidersHorizontal size={16} />
            </button>
            <button
              type="button"
              aria-label="引用画布节点"
              title="@ 引用节点"
              data-agent-popover-toggle
              onClick={() => {
                if (props.selectedNode) insertMention(props.selectedNode);
                else if (props.nodes.length) {
                  mentionStartRef.current = null;
                  setMentionFilter("");
                  setMentionOpen((o) => !o);
                } else props.showNotice("画布上还没有节点可引用");
              }}
              className="rounded-lg px-1.5 py-1 text-base text-zinc-300 hover:bg-zinc-800"
            >
              @
            </button>
            <label className="flex cursor-pointer items-center gap-1 text-[11px] text-zinc-400" title="开启后 Agent 建的图片/视频节点会直接生成；关闭则只建节点">
              <input type="checkbox" aria-label="自动生成（生图约✦10、生视频约✦60）" checked={autoGenerate} onChange={(e) => setAutoGenerate(e.target.checked)} className="h-3.5 w-3.5 accent-[#f5c518]" />
              自动生成
            </label>
            <div className="flex-1" />
            <span className="hidden text-[11px] text-zinc-600 sm:block" title="本会话上下文估算字符数">上下文约 {contextChars} 字</span>
            <span className="text-sm text-zinc-300">Muse</span>
            <button
              type="button"
              aria-label="发送给 Agent"
              disabled={!input.trim() || send.isPending}
              onClick={submit}
              className="ml-1 flex h-8 w-8 items-center justify-center rounded-full bg-zinc-600 text-white hover:bg-zinc-500 disabled:opacity-40"
            >
              {send.isPending ? <Loader2 size={15} className="animate-spin" /> : <Send size={15} />}
            </button>
          </div>
        </div>
        <p className="pt-2 text-center text-[11px] text-zinc-600">以上内容由 AI 生成 · 生成消耗账号额度</p>
      </div>
    </aside>
  );
}
