import { useState } from "react";
import { KeyRound, Loader2, Plug, Plus, Search, Sparkles, Trash2 } from "lucide-react";
import { api } from "./api";
import type { Actions, CanvasNode, ModelRoutePublic, PublicProvider } from "../../server/src/actions";
import { actionFields } from "@hatch/space-sdk/fields" with { type: "macro" };

const FIELDS = actionFields<typeof Actions>();

export type Modality = "text" | "image" | "video" | "audio";
export const MODALITY_LABEL: Record<Modality, string> = {
  text: "文本", image: "图片", video: "视频", audio: "音频",
};

export const MODALITY_TASKS: Record<Modality, string> = {
  image: "生图、批量生图、Agent 生图、角色资产图",
  video: "生视频、长视频分段、Agent 生视频",
  text: "扩写 / 分镜 / 润色、批量文本、反推提示词、参考图视觉分析、提示词扩写",
  audio: "配音 / 音频生成（Muse 原生暂不支持）",
};

/* 节点当前实际渠道：节点覆盖（providerId）优先，其次分类路由，默认 Muse */
export function effectiveRoute(
  node: CanvasNode,
  modality: Modality,
  providers: PublicProvider[],
  routes: ModelRoutePublic[],
): { isApi: boolean; label: string; source: "category" | "node"; problem: string } {
  if (node.providerId === "muse") {
    return { isApi: false, label: "Muse 原生", source: "node", problem: "" };
  }
  if (node.providerId) {
    const provider = providers.find((pr) => String(pr.id) === node.providerId);
    if (!provider) return { isApi: true, label: "所选服务商已被删除", source: "node", problem: "所选服务商已被删除，请重新选择" };
    const model = (node.providerModel ?? "").trim() || defaultModelOf(provider, modality);
    const problem = !provider.enabled
      ? `服务商「${provider.name}」已停用`
      : !provider.hasKey
        ? `服务商「${provider.name}」还没配置 API Key`
        : !model
          ? `还没设置${MODALITY_LABEL[modality]}模型名（填下方模型框或去面板设默认模型）`
          : "";
    return { isApi: true, label: `${provider.name} · ${model || "（未设模型）"}`, source: "node", problem };
  }
  const route = routes.find((r) => r.modality === modality);
  if (route?.isApi) {
    return { isApi: true, label: route.label, source: "category", problem: route.problem };
  }
  return { isApi: false, label: "Muse 原生", source: "category", problem: "" };
}

const KIND_OPTIONS: { value: PublicProvider["kind"]; label: string; base: string; note: string }[] = [
  {
    value: "openai", label: "OpenAI 兼容", base: "https://api.openai.com/v1",
    note: "文字走 /chat/completions，图片走 /images/generations，视频走 /videos 异步任务，音频走 /audio/speech。兼容 OpenAI 协议的中转与自建网关选这个。",
  },
  {
    value: "fal", label: "fal.ai", base: "https://queue.fal.run",
    note: "走 fal 队列协议：提交到 queue.fal.run/{模型} 后轮询状态。模型名填 fal 的模型路径，如 fal-ai/flux/dev（以 fal 文档为准）。",
  },
  {
    value: "replicate", label: "Replicate", base: "https://api.replicate.com/v1",
    note: "走 Replicate predictions：模型名填 owner/name 形式（官方模型）或带版本哈希的 owner/name:版本。提交后轮询 urls.get。",
  },
  {
    value: "custom", label: "自定义 HTTP", base: "",
    note: "POST Base URL，JSON 体含 model/modality/prompt/orientation/duration/image_url 等字段；同步返回 text / image_url / video_url / audio_url / url / b64_json，或异步返回 {id, status_url} 供轮询。测试连接用 GET 健康检查。",
  },
];

const MODEL_PLACEHOLDER: Record<PublicProvider["kind"], Record<Modality, string>> = {
  openai: {
    text: "点「检测可用模型」选择，或手动填写",
    image: "点「检测可用模型」选择，或手动填写",
    video: "点「检测可用模型」选择，或手动填写",
    audio: "点「检测可用模型」选择，或手动填写",
  },
  fal: {
    text: "fal 模型路径，点检测选择或手动填写",
    image: "fal 模型路径，点检测选择或手动填写",
    video: "fal 模型路径，点检测选择或手动填写",
    audio: "fal 模型路径，点检测选择或手动填写",
  },
  replicate: {
    text: "owner/name 形式，点检测选择或手动填写",
    image: "owner/name 形式，点检测选择或手动填写",
    video: "owner/name 形式，点检测选择或手动填写",
    audio: "owner/name 形式，点检测选择或手动填写",
  },
  custom: {
    text: "你的接口约定的模型名（手动填写）",
    image: "你的接口约定的模型名（手动填写）",
    video: "你的接口约定的模型名（手动填写）",
    audio: "你的接口约定的模型名（手动填写）",
  },
};

/* 官方 Base URL 快捷选项（2026-12-16 按各官方文档核对；模型列表以
   该 Key 实际返回为准，不硬编码模型名）。中转站选「中转站」后填任意
   OpenAI 兼容地址即可。 */
const OFFICIAL_PRESETS: { label: string; name: string; baseUrl: string }[] = [
  { label: "OpenAI 官方", name: "OpenAI 官方", baseUrl: "https://api.openai.com/v1" },
  { label: "DeepSeek 官方", name: "DeepSeek 官方", baseUrl: "https://api.deepseek.com" },
  { label: "阿里百炼（北京）", name: "阿里百炼", baseUrl: "https://dashscope.aliyuncs.com/compatible-mode/v1" },
  { label: "Kimi / Moonshot 官方", name: "Kimi 官方", baseUrl: "https://api.moonshot.cn/v1" },
  { label: "智谱 GLM 官方", name: "智谱 GLM 官方", baseUrl: "https://open.bigmodel.cn/api/paas/v4" },
  { label: "硅基流动", name: "硅基流动", baseUrl: "https://api.siliconflow.cn/v1" },
];

export type ModelCatalog = Awaited<ReturnType<typeof api.listProviderModels>>;
type CatalogCategory = Modality | "other";
const CATEGORY_ORDER: CatalogCategory[] = ["image", "video", "text", "audio", "other"];
const categoryLabel = (c: CatalogCategory) => (c === "other" ? "其他/未分类" : MODALITY_LABEL[c]);

/* 可用模型点选器：按分类分组、可搜索，同系列最新版标「最新」，
   每类一键「选最新」；其他/未分类可手动指定填入哪一类。 */
export function ModelCatalogPicker(props: {
  catalog: ModelCatalog;
  fixedCategory?: Modality;
  currentByCategory?: Partial<Record<Modality, string>>;
  onPick: (modelId: string, category: Modality) => void;
}) {
  const { catalog } = props;
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<CatalogCategory | "all">(props.fixedCategory ?? "all");
  const [otherTargets, setOtherTargets] = useState<Record<string, Modality>>({});
  const q = query.trim().toLowerCase();
  const visibleCats = props.fixedCategory
    ? [props.fixedCategory, "other" as const]
    : CATEGORY_ORDER;
  const filtered = catalog.models.filter((m) =>
    (tab === "all" ? visibleCats.includes(m.category) : m.category === tab)
    && (!q || m.id.toLowerCase().includes(q) || (m.ownedBy ?? "").toLowerCase().includes(q)));
  const shown = filtered.slice(0, 200);
  const countOf = (c: CatalogCategory) => catalog.models.filter((m) => m.category === c).length;
  const latestCats = (props.fixedCategory ? [props.fixedCategory] : (["image", "video", "text", "audio"] as Modality[]))
    .filter((c) => catalog.latestByCategory[c]);

  return (
    <div className="mt-2 rounded-xl bg-[#101011] px-2.5 py-2.5">
      <p className={`rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed ${catalog.ok ? "bg-emerald-950/50 text-emerald-200" : "bg-red-950/60 text-red-200"}`}>
        {catalog.message}
      </p>
      {catalog.ok && catalog.models.length > 0 && (
        <>
          {latestCats.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center gap-1.5">
              <span className="flex items-center gap-1 text-[11px] text-zinc-400">
                <Sparkles size={11} className="text-[#f5c518]" /> 使用最新模型：
              </span>
              {latestCats.map((c) => (
                <button
                  key={c}
                  type="button"
                  aria-label={`选最新${MODALITY_LABEL[c]}模型 ${catalog.latestByCategory[c]}`}
                  onClick={() => props.onPick(catalog.latestByCategory[c] ?? "", c)}
                  className="rounded-full bg-[#f5c518] px-2.5 py-1 text-[11px] font-semibold text-zinc-900 hover:bg-yellow-300"
                >
                  {MODALITY_LABEL[c]}选最新：{catalog.latestByCategory[c]}
                </button>
              ))}
            </div>
          )}
          <div className="mt-2 flex flex-wrap items-center gap-1.5">
            {!props.fixedCategory && (
              <button
                type="button"
                onClick={() => setTab("all")}
                aria-label="查看全部可用模型"
                className={`rounded-full px-2.5 py-1 text-[11px] ${tab === "all" ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-300"}`}
              >
                全部 {catalog.models.length}
              </button>
            )}
            {visibleCats.map((c) => (
              <button
                key={c}
                type="button"
                onClick={() => setTab(c)}
                aria-label={`查看${categoryLabel(c)}可用模型`}
                className={`rounded-full px-2.5 py-1 text-[11px] ${tab === c ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-300"}`}
              >
                {categoryLabel(c)} {countOf(c)}
              </button>
            ))}
            <span className="relative min-w-36 flex-1">
              <Search size={12} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-zinc-500" />
              <input
                aria-label="搜索可用模型"
                value={query}
                onChange={(e) => setQuery(e.target.value)}
                placeholder="搜索模型名…"
                className="w-full rounded-lg bg-zinc-800 py-1.5 pl-7 pr-2 text-xs text-zinc-100 outline-none placeholder:text-zinc-500"
              />
            </span>
          </div>
          <ul className="scroll-thin mt-2 max-h-64 space-y-1 overflow-y-auto pr-1">
            {shown.map((m) => {
              const target = m.category === "other"
                ? (otherTargets[m.id] ?? props.fixedCategory ?? "text")
                : m.category;
              const isCurrent = props.currentByCategory?.[target] === m.id;
              return (
                <li key={m.id} className="flex flex-wrap items-center gap-1.5 rounded-lg bg-zinc-900 px-2 py-1.5">
                  <button
                    type="button"
                    aria-label={`选择模型 ${m.id} 填入${MODALITY_LABEL[target]}`}
                    onClick={() => props.onPick(m.id, target)}
                    className="min-w-0 flex-1 break-all text-left text-xs text-zinc-100 hover:text-sky-300"
                  >
                    {m.id}
                  </button>
                  {m.isLatestInSeries && (
                    <span className="rounded-full bg-[#f5c518] px-1.5 py-0.5 text-[10px] font-bold text-zinc-900">最新</span>
                  )}
                  {isCurrent && (
                    <span className="rounded-full bg-emerald-950 px-1.5 py-0.5 text-[10px] text-emerald-300">当前已选</span>
                  )}
                  <span className="text-[10px] text-zinc-500">
                    {categoryLabel(m.category)}
                    {m.categorySource === "unknown" ? "（未推断）" : ""}
                    {m.ownedBy ? ` · ${m.ownedBy}` : ""}
                    {m.created ? ` · ${new Date(m.created * 1000).toLocaleDateString("zh-CN")}` : ""}
                  </span>
                  {m.category === "other" && !props.fixedCategory && (
                    <select
                      aria-label={`把模型 ${m.id} 指定为哪一类`}
                      value={target}
                      onChange={(e) => setOtherTargets((t) => ({ ...t, [m.id]: e.target.value as Modality }))}
                      className="rounded-lg bg-zinc-800 px-1.5 py-1 text-[11px] text-zinc-200 outline-none"
                    >
                      {(["image", "video", "text", "audio"] as Modality[]).map((c) => (
                        <option key={c} value={c}>填入{MODALITY_LABEL[c]}</option>
                      ))}
                    </select>
                  )}
                  <button
                    type="button"
                    aria-label={`填入模型 ${m.id} 到${MODALITY_LABEL[target]}`}
                    onClick={() => props.onPick(m.id, target)}
                    className="shrink-0 rounded-full bg-zinc-800 px-2.5 py-1 text-[11px] text-zinc-100 hover:bg-zinc-700"
                  >
                    选这个
                  </button>
                </li>
              );
            })}
            {shown.length === 0 && (
              <li className="px-2 py-3 text-center text-xs text-zinc-500">
                这一类没有匹配的模型。可以换个分类/搜索词，或在下方手动填写模型名。
              </li>
            )}
          </ul>
          {filtered.length > shown.length && (
            <p className="mt-1 text-[11px] text-zinc-600">共 {filtered.length} 个，只显示前 {shown.length} 个，用搜索缩小范围。</p>
          )}
          <p className="mt-1 text-[11px] leading-relaxed text-zinc-600">
            分类按服务商元数据与模型名推断，「最新」为同系列版本号最高者；点选只填入输入框，不会自动切换已保存的渠道，保存后生效。
          </p>
        </>
      )}
    </div>
  );
}

function defaultModelOf(p: PublicProvider, modality: Modality): string {
  return modality === "text" ? p.textModel
    : modality === "image" ? p.imageModel
      : modality === "video" ? p.videoModel : p.audioModel;
}

/* 节点生成面板里的渠道选择：默认跟随该分类的全局路由（分类默认 Muse
   原生，选了 API 就优先 API）；也可本节点单独覆盖。生成前明示实际渠道。 */
export function ProviderSelect(props: {
  modality: Modality;
  node: CanvasNode;
  providers: PublicProvider[];
  routes: ModelRoutePublic[];
  onUpdate: (patch: Partial<CanvasNode>) => void;
  onOpenProviders: () => void;
}) {
  const { node, providers, routes, modality } = props;
  const route = routes.find((r) => r.modality === modality);
  const effective = effectiveRoute(node, modality, providers, routes);
  const selectValue = node.providerId === undefined ? "follow" : node.providerId;
  const selected = node.providerId && node.providerId !== "muse"
    ? providers.find((pr) => String(pr.id) === node.providerId)
    : undefined;
  const defaultModel = selected ? defaultModelOf(selected, modality) : "";
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const fetchCatalog = async () => {
    if (!selected) return;
    setCatalogBusy(true);
    try {
      setCatalog(await api.listProviderModels({ id: selected.id }));
    } catch (e) {
      setCatalog({
        ok: false, latencyMs: 0,
        message: e instanceof Error ? e.message : "检测可用模型失败，可手动填写模型名",
        models: [], latestByCategory: {},
      });
    } finally { setCatalogBusy(false); }
  };
  return (
    <div className="mt-2 rounded-xl bg-[#141415] px-2.5 py-2">
      <div className="flex flex-wrap items-center gap-1.5">
        <span className="text-[11px] text-zinc-500">{MODALITY_LABEL[modality]}渠道</span>
        <select
          aria-label={`${MODALITY_LABEL[modality]}生成渠道`}
          value={selectValue}
          onChange={(e) => props.onUpdate({
            providerId: e.target.value === "follow" ? undefined : e.target.value,
            providerModel: undefined,
          })}
          className="min-w-0 max-w-full rounded-lg bg-zinc-800 px-2 py-1.5 text-xs text-zinc-200 outline-none"
        >
          <option value="follow">
            跟随{MODALITY_LABEL[modality]}分类（当前：{route?.label ?? "Muse 原生（默认）"}）
          </option>
          <option value="muse">
            Muse 原生（本节点）{modality === "audio" ? "（暂不支持音频生成）" : ""}
          </option>
          {providers.map((pr) => (
            <option key={pr.id} value={String(pr.id)} disabled={!pr.enabled}>
              {pr.name} · {KIND_OPTIONS.find((k) => k.value === pr.kind)?.label ?? pr.kind}
              {pr.enabled ? "" : "（已停用）"}{pr.hasKey ? "" : "（未填 Key）"}
            </option>
          ))}
        </select>
        {selected && (
          <input
            aria-label={`${MODALITY_LABEL[modality]}模型名（留空用默认）`}
            {...FIELDS.saveCanvas.canvas.nodes.providerModel}
            value={node.providerModel ?? ""}
            onChange={(e) => props.onUpdate({ providerModel: e.target.value || undefined })}
            placeholder={defaultModel ? `模型：${defaultModel}（可改）` : "填写模型名"}
            className="min-w-36 flex-1 rounded-lg bg-zinc-800 px-2 py-1.5 text-xs text-zinc-200 outline-none placeholder:text-zinc-500"
          />
        )}
        {selected && (
          <button
            type="button"
            disabled={catalogBusy}
            onClick={() => void fetchCatalog()}
            aria-label={`检测${selected.name}可用${MODALITY_LABEL[modality]}模型`}
            className="flex shrink-0 items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1.5 text-[11px] text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
          >
            {catalogBusy ? <Loader2 size={11} className="animate-spin" /> : <Search size={11} />} 检测可用模型
          </button>
        )}
        <button
          type="button"
          onClick={props.onOpenProviders}
          className="flex shrink-0 items-center gap-1 rounded-full bg-zinc-800 px-2.5 py-1.5 text-[11px] text-zinc-300 hover:bg-zinc-700"
        >
          <Plug size={11} /> 模型分类 / API
        </button>
      </div>
      <p className="mt-1.5 text-[11px] leading-relaxed text-zinc-400">
        本次生成走：
        <span className={effective.isApi ? "font-medium text-sky-300" : "font-medium text-zinc-200"}>
          {effective.label}
        </span>
        {effective.source === "category"
          ? `（跟随${MODALITY_LABEL[modality]}分类）`
          : "（本节点单独指定）"}
        {effective.isApi ? "，消耗服务商额度、不记 Muse 额度" : modality === "audio" ? "" : "，消耗 Muse 额度"}
      </p>
      {effective.problem && (
        <p className="mt-1 text-[11px] leading-relaxed text-amber-300">
          {effective.problem}。点「模型分类 / API」配置，或切回 Muse 原生；生成失败不会自动改走 Muse。
        </p>
      )}
      {catalog && selected && (
        <ModelCatalogPicker
          catalog={catalog}
          fixedCategory={modality}
          currentByCategory={{ [modality]: node.providerModel || defaultModel }}
          onPick={(modelId) => props.onUpdate({ providerModel: modelId })}
        />
      )}
      {!effective.isApi && providers.length === 0 && modality !== "audio" && (
        <p className="mt-1 text-[11px] text-zinc-600">默认走 Muse 原生；也可按分类接入自己的第三方 API（图片/视频/文本/音频各选各的）。</p>
      )}
    </div>
  );
}

/* ================= 服务商管理面板 ================= */

type Draft = {
  id?: number;
  name: string;
  kind: PublicProvider["kind"];
  baseUrl: string;
  apiKey: string;
  clearKey: boolean;
  hasKey: boolean;
  keyMask: string;
  textModel: string;
  imageModel: string;
  videoModel: string;
  audioModel: string;
  enabled: boolean;
};

const emptyDraft = (): Draft => ({
  name: "", kind: "openai", baseUrl: "https://api.openai.com/v1", apiKey: "",
  clearKey: false, hasKey: false, keyMask: "",
  textModel: "", imageModel: "", videoModel: "", audioModel: "", enabled: true,
});


/* 模型分类路由：图片/视频/文本/音频各选各的渠道，互不影响。
   默认全部 Muse 原生；某类选了 API 后该类任务优先走 API。 */
function ModelCategoryRoutes(props: {
  providers: PublicProvider[];
  routes: ModelRoutePublic[];
  showNotice: (msg: string) => void;
  onChanged: () => void;
}) {
  const [drafts, setDrafts] = useState<Partial<Record<Modality, { providerId: string; model: string }>>>({});
  const [busy, setBusy] = useState<Modality | null>(null);
  const [errors, setErrors] = useState<Partial<Record<Modality, string>>>({});
  const [checks, setChecks] = useState<Partial<Record<Modality, { ok: boolean; label: string; message: string; latencyMs?: number; checkedAt: string }>>>({});
  const [checking, setChecking] = useState<Partial<Record<Modality, boolean>>>({});
  const [catalogs, setCatalogs] = useState<Partial<Record<Modality, ModelCatalog>>>({});
  const [catalogBusy, setCatalogBusy] = useState<Partial<Record<Modality, boolean>>>({});
  const fetchCatalog = async (m: Modality) => {
    const draft = draftOf(m);
    if (draft.providerId === "muse") return;
    setCatalogBusy((b) => ({ ...b, [m]: true }));
    try {
      const res = await api.listProviderModels({ id: Number(draft.providerId) });
      setCatalogs((c) => ({ ...c, [m]: res }));
    } catch (e) {
      setCatalogs((c) => ({
        ...c,
        [m]: {
          ok: false, latencyMs: 0,
          message: e instanceof Error ? e.message : "检测可用模型失败，可手动填写模型名",
          models: [], latestByCategory: {},
        },
      }));
    } finally {
      setCatalogBusy((b) => ({ ...b, [m]: false }));
    }
  };
  const detect = async (m: Modality) => {
    setChecking((c) => ({ ...c, [m]: true }));
    try {
      const res = await api.testModelRoute({ modality: m });
      setChecks((c) => ({ ...c, [m]: res }));
    } catch (e) {
      setChecks((c) => ({
        ...c,
        [m]: { ok: false, label: MODALITY_LABEL[m], message: e instanceof Error ? e.message : "检测请求失败", checkedAt: new Date().toISOString() },
      }));
    } finally {
      setChecking((c) => ({ ...c, [m]: false }));
    }
  };
  const order: Modality[] = ["image", "video", "text", "audio"];
  const detectAll = async () => {
    await Promise.all(order.map((m) => detect(m)));
  };
  const inputCls = "min-w-0 rounded-lg bg-[#141415] px-2 py-1.5 text-xs text-zinc-100 outline-none placeholder:text-zinc-600";

  const draftOf = (m: Modality) => {
    const route = props.routes.find((r) => r.modality === m);
    return drafts[m] ?? {
      providerId: route?.providerId ? String(route.providerId) : "muse",
      model: route?.model ?? "",
    };
  };
  const save = async (m: Modality) => {
    const draft = draftOf(m);
    setBusy(m);
    setErrors((e) => ({ ...e, [m]: "" }));
    try {
      const res = await api.setModelRoute({
        modality: m,
        providerId: draft.providerId === "muse" ? null : Number(draft.providerId),
        model: draft.providerId === "muse" ? "" : draft.model.trim(),
      });
      if (!res.ok) throw new Error(res.error ?? "保存失败");
      const route = res.routes?.find((r) => r.modality === m);
      props.showNotice(`${MODALITY_LABEL[m]}模型已切换：${route?.label ?? draft.providerId}（只影响之后发起的${MODALITY_LABEL[m]}任务）`);
      setDrafts((d) => ({ ...d, [m]: undefined }));
      setChecks((c) => ({ ...c, [m]: undefined }));
      props.onChanged();
      // 切换后立即检测可用性（绿/红），不用再手动点
      void detect(m);
    } catch (e) {
      setErrors((er) => ({ ...er, [m]: e instanceof Error ? e.message : "保存失败" }));
    } finally {
      setBusy(null);
    }
  };

  return (
    <div className="mb-4">
      <div className="flex flex-wrap items-center gap-2">
        <p className="text-sm font-semibold text-zinc-100">模型分类 · 每类独立选择渠道</p>
        <button
          type="button"
          onClick={() => void detectAll()}
          disabled={order.some((m) => checking[m])}
          className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
        >
          {order.some((m) => checking[m]) && <Loader2 size={12} className="animate-spin" />}
          全部检测
        </button>
        <span className="text-[11px] text-zinc-600">检测只探活（拉模型列表/健康检查），不生成、不耗额度</span>
      </div>
      <p className="mt-1 text-xs leading-relaxed text-zinc-500">
        不同模型干不同的事：需要图片就调用图片模型、需要视频就调用视频模型，以此类推。
        默认全部 Muse 原生零配置；某类选了 API 后，该类任务优先走 API，其他类不受影响，随时可切回 Muse。
        API 失败会如实报错停在节点，不会悄悄改走 Muse 消耗额度。文本 API 流式收字（空闲 45 秒/总 300 秒超时），超时自动缩短提示词重试 1 次并标注上游可能已计费；账本只自动记录 Muse 消耗，API 用量在用量面板手动加入。
      </p>
      <ul className="mt-2.5 space-y-2">
        {order.map((m) => {
          const route = props.routes.find((r) => r.modality === m);
          const draft = draftOf(m);
          const selectedProvider = props.providers.find((pr) => String(pr.id) === draft.providerId);
          const dirty = draft.providerId !== (route?.providerId ? String(route.providerId) : "muse")
            || draft.model.trim() !== (route?.model ?? "");
          return (
            <li key={m} className="rounded-2xl bg-[#141415] px-3.5 py-3">
              <div className="flex flex-wrap items-center gap-1.5">
                <p className="text-sm font-semibold text-zinc-100">{MODALITY_LABEL[m]}模型</p>
                <span className={`rounded-full px-2 py-0.5 text-[11px] ${route?.isApi ? "bg-sky-950 text-sky-300" : "bg-zinc-800 text-zinc-300"}`}>
                  当前：{route?.label ?? "Muse 原生（默认）"}
                </span>
                <span
                  aria-label={`${MODALITY_LABEL[m]}模型检测状态：${checking[m] ? "检测中" : checks[m] ? (checks[m]?.ok ? "可用" : "不可用") : "未检测"}`}
                  className={`flex items-center gap-1 text-[11px] ${checking[m] ? "text-zinc-400" : checks[m] ? (checks[m]?.ok ? "text-emerald-300" : "text-red-300") : "text-zinc-500"}`}
                >
                  <span className={`inline-block h-2 w-2 rounded-full ${checking[m] ? "bg-zinc-400 generating-pulse" : checks[m] ? (checks[m]?.ok ? "bg-emerald-400" : "bg-red-400") : "bg-zinc-600"}`} />
                  {checking[m] ? "检测中…" : checks[m] ? (checks[m]?.ok ? "可用" : "不可用") : "未检测"}
                </span>
              </div>
              <p className="mt-0.5 text-[11px] leading-relaxed text-zinc-500">负责：{MODALITY_TASKS[m]}</p>
              {route?.problem && <p className="mt-1 text-[11px] text-amber-300">{route.problem}</p>}
              <div className="mt-2 flex flex-wrap items-center gap-1.5">
                <select
                  aria-label={`${MODALITY_LABEL[m]}模型渠道`}
                  value={draft.providerId}
                  onChange={(e) => setDrafts((d) => ({ ...d, [m]: { providerId: e.target.value, model: draft.model } }))}
                  className={`${inputCls} max-w-full`}
                >
                  <option value="muse">Muse 原生（默认）{m === "audio" ? "（暂不支持音频生成）" : ""}</option>
                  {props.providers.map((pr) => (
                    <option key={pr.id} value={String(pr.id)} disabled={!pr.enabled}>
                      {pr.name} · {KIND_OPTIONS.find((k) => k.value === pr.kind)?.label ?? pr.kind}
                      {defaultModelOf(pr, m) ? ` · ${defaultModelOf(pr, m)}` : "（未设默认模型）"}
                      {pr.enabled ? "" : "（已停用）"}{pr.hasKey ? "" : "（未填 Key）"}
                    </option>
                  ))}
                </select>
                {draft.providerId !== "muse" && (
                  <input
                    aria-label={`${MODALITY_LABEL[m]}分类模型名（留空用服务商默认）`}
                    {...FIELDS.setModelRoute.model}
                    value={draft.model}
                    onChange={(e) => setDrafts((d) => ({ ...d, [m]: { providerId: draft.providerId, model: e.target.value } }))}
                    placeholder={selectedProvider && defaultModelOf(selectedProvider, m)
                      ? `模型：${defaultModelOf(selectedProvider, m)}（可改）`
                      : "填写模型名"}
                    className={`${inputCls} min-w-40 flex-1`}
                  />
                )}
                <button
                  type="button"
                  disabled={busy === m || !dirty}
                  onClick={() => void save(m)}
                  aria-label={`保存${MODALITY_LABEL[m]}模型渠道`}
                  className="flex shrink-0 items-center gap-1 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-40"
                >
                  {busy === m && <Loader2 size={12} className="animate-spin" />}
                  {draft.providerId === "muse" ? "切回 Muse" : "优先用 API"}
                </button>
                <button
                  type="button"
                  disabled={!!checking[m]}
                  onClick={() => void detect(m)}
                  aria-label={`检测${MODALITY_LABEL[m]}模型`}
                  className="flex shrink-0 items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700 disabled:opacity-50"
                >
                  {checking[m] && <Loader2 size={12} className="animate-spin" />}
                  检测
                </button>
                {draft.providerId !== "muse" && (
                  <button
                    type="button"
                    disabled={!!catalogBusy[m]}
                    onClick={() => void fetchCatalog(m)}
                    aria-label={`检测${MODALITY_LABEL[m]}可用模型列表`}
                    className="flex shrink-0 items-center gap-1 rounded-full bg-sky-950 px-3 py-1.5 text-xs text-sky-200 hover:bg-sky-900 disabled:opacity-50"
                  >
                    {catalogBusy[m] ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
                    检测可用模型
                  </button>
                )}
              </div>
              {catalogs[m] && draft.providerId !== "muse" && (
                <ModelCatalogPicker
                  catalog={catalogs[m] as ModelCatalog}
                  fixedCategory={m}
                  currentByCategory={{ [m]: draft.model || (selectedProvider ? defaultModelOf(selectedProvider, m) : "") }}
                  onPick={(modelId) => setDrafts((d) => ({ ...d, [m]: { providerId: draft.providerId, model: modelId } }))}
                />
              )}
              {checks[m] && !checking[m] && (
                <p className={`mt-1.5 rounded-lg px-2.5 py-1.5 text-[11px] leading-relaxed ${checks[m]?.ok ? "bg-emerald-950/50 text-emerald-200" : "bg-red-950/60 text-red-200"}`}>
                  {checks[m]?.ok ? "可用" : "不可用"} · {checks[m]?.label}：{checks[m]?.message}
                  {checks[m]?.latencyMs !== undefined ? ` · 延迟 ${checks[m]?.latencyMs}ms` : ""}
                  {" · "}检测于 {new Date(checks[m]?.checkedAt ?? "").toLocaleTimeString("zh-CN", { hour12: false })}
                  {dirty ? "（选择已改动，保存后请重新检测）" : ""}
                </p>
              )}
              {errors[m] && (
                <p className="mt-1.5 rounded-lg bg-red-950/60 px-2.5 py-1.5 text-[11px] leading-relaxed text-red-200">{errors[m]}</p>
              )}
            </li>
          );
        })}
      </ul>
      <p className="mt-2 text-[11px] leading-relaxed text-zinc-600">
        节点上默认跟随所属分类，也可在节点面板单独覆盖某个节点。Agent 对话与画布规划本身仍走 Muse（它要调画布工具）；
        文本分类管扩写/分镜/反推等文本任务，Agent 自动生成的图片/视频按图片/视频分类走。
      </p>
    </div>
  );
}

export function ProvidersPanel(props: {
  providers: PublicProvider[];
  routes: ModelRoutePublic[];
  showNotice: (msg: string) => void;
  onChanged: () => void;
}) {
  const [draft, setDraft] = useState<Draft | null>(null);
  const [saving, setSaving] = useState(false);
  const [formError, setFormError] = useState("");
  const [testResults, setTestResults] = useState<Record<number, { ok: boolean; message: string }>>({});
  const [testingId, setTestingId] = useState<number | null>(null);
  const [confirmDeleteId, setConfirmDeleteId] = useState<number | null>(null);
  const [catalog, setCatalog] = useState<ModelCatalog | null>(null);
  const [catalogBusy, setCatalogBusy] = useState(false);
  const fetchCatalog = async (args: { id?: number; kind?: PublicProvider["kind"]; baseUrl?: string; apiKey?: string }) => {
    setCatalogBusy(true);
    try {
      setCatalog(await api.listProviderModels(args));
    } catch (e) {
      setCatalog({
        ok: false, latencyMs: 0,
        message: e instanceof Error ? e.message : "检测可用模型失败，可手动填写模型名",
        models: [], latestByCategory: {},
      });
    } finally { setCatalogBusy(false); }
  };

  const startEdit = (p: PublicProvider) => {
    setFormError("");
    setCatalog(null);
    setDraft({
      id: p.id, name: p.name, kind: p.kind, baseUrl: p.baseUrl, apiKey: "",
      clearKey: false, hasKey: p.hasKey, keyMask: p.keyMask,
      textModel: p.textModel, imageModel: p.imageModel,
      videoModel: p.videoModel, audioModel: p.audioModel, enabled: p.enabled,
    });
  };

  const save = async () => {
    if (!draft) return;
    if (!draft.name.trim()) { setFormError("请填写服务商名称"); return; }
    if (!draft.baseUrl.trim()) { setFormError("请填写 Base URL"); return; }
    setSaving(true);
    setFormError("");
    try {
      const res = await api.saveApiProvider({
        id: draft.id,
        name: draft.name.trim(),
        kind: draft.kind,
        baseUrl: draft.baseUrl.trim(),
        apiKey: draft.apiKey.trim() || undefined,
        clearKey: draft.clearKey,
        textModel: draft.textModel.trim(),
        imageModel: draft.imageModel.trim(),
        videoModel: draft.videoModel.trim(),
        audioModel: draft.audioModel.trim(),
        enabled: draft.enabled,
      });
      if (!res.ok) throw new Error(res.error ?? "保存失败");
      props.showNotice(res.warning ? `已保存。${res.warning}` : `服务商「${draft.name.trim()}」已保存`);
      setDraft(null);
      props.onChanged();
    } catch (e) {
      setFormError(e instanceof Error ? e.message : "保存失败");
    } finally {
      setSaving(false);
    }
  };

  const test = async (p: PublicProvider) => {
    setTestingId(p.id);
    try {
      const res = await api.testApiProvider({ id: p.id });
      setTestResults((m) => ({ ...m, [p.id]: { ok: res.ok, message: res.message } }));
    } catch (e) {
      setTestResults((m) => ({
        ...m,
        [p.id]: { ok: false, message: e instanceof Error ? e.message : "测试失败" },
      }));
    } finally {
      setTestingId(null);
    }
  };

  const remove = async (p: PublicProvider) => {
    try {
      const res = await api.deleteApiProvider({ id: p.id });
      if (!res.ok) throw new Error(res.error ?? "删除失败");
      props.showNotice(`服务商「${p.name}」已删除（含 API Key）`);
      setConfirmDeleteId(null);
      if (draft?.id === p.id) setDraft(null);
      props.onChanged();
    } catch (e) {
      props.showNotice(e instanceof Error ? e.message : "删除失败");
    }
  };

  const inputCls = "w-full rounded-lg bg-[#141415] px-2.5 py-2 text-sm text-zinc-100 outline-none placeholder:text-zinc-600";
  const labelCls = "mb-1 block text-xs text-zinc-500";
  const kindNote = draft ? KIND_OPTIONS.find((k) => k.value === draft.kind)?.note : "";

  return (
    <div>
      <ModelCategoryRoutes
        providers={props.providers}
        routes={props.routes}
        showNotice={props.showNotice}
        onChanged={props.onChanged}
      />
      <p className="mb-1 text-sm font-semibold text-zinc-100">第三方 API 服务商</p>
      <p className="mb-3 text-sm leading-relaxed text-zinc-400">
        先在这里接入服务商（可多个，OpenAI 兼容 / fal.ai / Replicate / 自定义 HTTP）：
        填 Base URL 与 Key 后点「检测可用模型」，用密钥拉到可用模型按图片/视频/文本/音频分类点选填入（也可手动填写），再到上方按分类选择用哪个。
      </p>
      <div className="mb-3 rounded-xl bg-[#141415] px-3 py-2.5 text-xs leading-relaxed text-zinc-500">
        <p className="flex items-center gap-1.5 text-zinc-300"><KeyRound size={13} className="text-[#f5c518]" /> API Key 安全</p>
        <p className="mt-1">
          Key 只存本 Space 服务端，界面只显示末 4 位掩码；不进画布 JSON、不进导入导出文件、不写日志，
          只发给配置的主机。Base URL 拒绝内网/本机/元数据地址，https 优先，http 会明确警告。
          第三方生成消耗服务商自己的额度，本画布不显示也不伪造第三方余额，也不自动记账——用量面板可手动加入 API 记录。
        </p>
      </div>

      {props.providers.length === 0 && !draft && (
        <p className="mb-3 text-sm text-zinc-500">还没有接入任何服务商。点下方「添加服务商」，填名称、类型、Base URL 与 API Key 即可。</p>
      )}

      <ul className="space-y-2.5">
        {props.providers.map((p) => (
          <li key={p.id} className="rounded-2xl bg-[#141415] px-3.5 py-3">
            <div className="flex flex-wrap items-center gap-1.5">
              <p className="min-w-0 flex-1 truncate text-sm font-semibold text-zinc-100">{p.name}</p>
              <span className="rounded-full bg-zinc-800 px-2 py-0.5 text-[11px] text-zinc-300">
                {KIND_OPTIONS.find((k) => k.value === p.kind)?.label ?? p.kind}
              </span>
              <span className={`rounded-full px-2 py-0.5 text-[11px] ${p.enabled ? "bg-emerald-950 text-emerald-300" : "bg-zinc-800 text-zinc-500"}`}>
                {p.enabled ? "已启用" : "已停用"}
              </span>
            </div>
            <p className="mt-1 break-all text-xs text-zinc-500">{p.baseUrl}</p>
            <p className="mt-1 text-xs text-zinc-500">
              API Key：{p.hasKey ? <span className="font-mono text-zinc-300">{p.keyMask}</span> : <span className="text-amber-300">未配置</span>}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-zinc-500">
              分类默认模型：
              图片 {p.imageModel || "—"} · 视频 {p.videoModel || "—"} · 文本 {p.textModel || "—"} · 音频 {p.audioModel || "—"}
            </p>
            {testResults[p.id] && (
              <p className={`mt-2 rounded-lg px-2.5 py-2 text-xs leading-relaxed ${testResults[p.id]?.ok ? "bg-emerald-950/60 text-emerald-200" : "bg-red-950/60 text-red-200"}`}>
                {testResults[p.id]?.message}
              </p>
            )}
            <div className="mt-2.5 flex flex-wrap gap-1.5">
              <button
                type="button"
                disabled={testingId === p.id}
                onClick={() => void test(p)}
                aria-label={`测试连接 ${p.name}`}
                className="flex items-center gap-1 rounded-full bg-white px-3 py-1.5 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
              >
                {testingId === p.id ? <Loader2 size={12} className="animate-spin" /> : <Plug size={12} />} 测试连接
              </button>
              <button
                type="button"
                disabled={catalogBusy}
                onClick={() => { startEdit(p); void fetchCatalog({ id: p.id }); }}
                aria-label={`检测可用模型 ${p.name}`}
                className="flex items-center gap-1 rounded-full bg-sky-950 px-3 py-1.5 text-xs text-sky-200 hover:bg-sky-900 disabled:opacity-50"
              >
                {catalogBusy ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />} 检测可用模型
              </button>
              <button
                type="button"
                onClick={() => startEdit(p)}
                aria-label={`编辑服务商 ${p.name}`}
                className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-100 hover:bg-zinc-700"
              >
                编辑
              </button>
              {confirmDeleteId === p.id ? (
                <>
                  <button
                    type="button"
                    onClick={() => void remove(p)}
                    aria-label={`确认删除服务商 ${p.name}`}
                    className="rounded-full bg-red-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-red-500"
                  >
                    确认删除（含 Key）
                  </button>
                  <button
                    type="button"
                    onClick={() => setConfirmDeleteId(null)}
                    className="rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-zinc-300 hover:bg-zinc-700"
                  >
                    取消
                  </button>
                </>
              ) : (
                <button
                  type="button"
                  onClick={() => setConfirmDeleteId(p.id)}
                  aria-label={`删除服务商 ${p.name}`}
                  className="flex items-center gap-1 rounded-full bg-zinc-800 px-3 py-1.5 text-xs text-red-300 hover:bg-zinc-700"
                >
                  <Trash2 size={12} /> 删除
                </button>
              )}
            </div>
          </li>
        ))}
      </ul>

      {!draft && (
        <button
          type="button"
          onClick={() => { setFormError(""); setCatalog(null); setDraft(emptyDraft()); }}
          className="mt-3 flex w-full items-center justify-center gap-1.5 rounded-full bg-white py-2.5 text-sm font-semibold text-zinc-900 hover:bg-zinc-200"
        >
          <Plus size={15} /> 添加服务商
        </button>
      )}

      {draft && (
        <form
          className="mt-3 rounded-2xl border border-zinc-800 bg-[#171718] px-3.5 py-3"
          onSubmit={(e) => { e.preventDefault(); void save(); }}
        >
          <p className="mb-3 text-sm font-semibold text-zinc-100">
            {draft.id ? `编辑服务商` : "添加服务商"}
          </p>
          <div className="space-y-3">
            {draft.kind === "openai" && (
              <div>
                <p className={labelCls}>官方 / 中转站快捷（点选填地址，再粘 Key 检测可用模型）</p>
                <div className="flex flex-wrap gap-1.5">
                  {OFFICIAL_PRESETS.map((preset) => (
                    <button
                      key={preset.label}
                      type="button"
                      aria-label={`使用${preset.label}官方地址`}
                      onClick={() => setDraft({
                        ...draft,
                        baseUrl: preset.baseUrl,
                        name: draft.name.trim() && !OFFICIAL_PRESETS.some((x) => x.name === draft.name.trim())
                          ? draft.name : preset.name,
                      })}
                      className={`rounded-full px-2.5 py-1.5 text-[11px] ${draft.baseUrl === preset.baseUrl ? "bg-white font-semibold text-zinc-900" : "bg-zinc-800 text-zinc-200 hover:bg-zinc-700"}`}
                    >
                      {preset.label}
                    </button>
                  ))}
                  <button
                    type="button"
                    aria-label="使用中转站自定义地址"
                    onClick={() => setDraft({ ...draft, baseUrl: "", name: draft.name.trim() && !OFFICIAL_PRESETS.some((x) => x.name === draft.name.trim()) ? draft.name : "中转站" })}
                    className="rounded-full bg-zinc-800 px-2.5 py-1.5 text-[11px] text-zinc-200 hover:bg-zinc-700"
                  >
                    中转站（填任意 OpenAI 兼容地址）
                  </button>
                </div>
              </div>
            )}
            <div>
              <label className={labelCls} htmlFor="provider-name">名称</label>
              <input
                id="provider-name"
                {...FIELDS.saveApiProvider.name}
                value={draft.name}
                onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                placeholder="如：我的 OpenAI / fal 主账号"
                className={inputCls}
              />
            </div>
            <div>
              <label className={labelCls} htmlFor="provider-kind">类型</label>
              <select
                id="provider-kind"
                value={draft.kind}
                onChange={(e) => {
                  const kind = e.target.value as PublicProvider["kind"];
                  const prevDefault = KIND_OPTIONS.find((k) => k.value === draft.kind)?.base ?? "";
                  const nextDefault = KIND_OPTIONS.find((k) => k.value === kind)?.base ?? "";
                  setDraft({
                    ...draft, kind,
                    baseUrl: !draft.baseUrl.trim() || draft.baseUrl.trim() === prevDefault ? nextDefault : draft.baseUrl,
                  });
                }}
                className={inputCls}
              >
                {KIND_OPTIONS.map((k) => <option key={k.value} value={k.value}>{k.label}</option>)}
              </select>
              <p className="mt-1 text-xs leading-relaxed text-zinc-500">{kindNote}</p>
            </div>
            <div>
              <label className={labelCls} htmlFor="provider-base">Base URL</label>
              <input
                id="provider-base"
                {...FIELDS.saveApiProvider.baseUrl}
                value={draft.baseUrl}
                onChange={(e) => setDraft({ ...draft, baseUrl: e.target.value })}
                placeholder={KIND_OPTIONS.find((k) => k.value === draft.kind)?.base || "https://your-api.example.com/generate"}
                inputMode="url"
                className={inputCls}
              />
              {draft.baseUrl.trim().startsWith("http://") && (
                <p className="mt-1 text-xs leading-relaxed text-amber-300">
                  警告：http 是明文传输，API Key 会明文发送。强烈建议改用 https 地址。
                </p>
              )}
            </div>
            <div>
              <label className={labelCls} htmlFor="provider-key">API Key</label>
              <input
                id="provider-key"
                type="password"
                autoComplete="off"
                {...FIELDS.saveApiProvider.apiKey}
                value={draft.apiKey}
                onChange={(e) => setDraft({ ...draft, apiKey: e.target.value, clearKey: false })}
                placeholder={draft.hasKey ? `已保存 ${draft.keyMask}，留空不改，填新值则替换` : "粘贴你的 API Key"}
                className={inputCls}
              />
              {draft.hasKey && (
                <label className="mt-1.5 flex items-center gap-2 text-xs text-zinc-400">
                  <input
                    type="checkbox"
                    checked={draft.clearKey}
                    onChange={(e) => setDraft({ ...draft, clearKey: e.target.checked, apiKey: "" })}
                    className="h-3.5 w-3.5 accent-red-500"
                  />
                  删除已保存的 Key（保存后生效）
                </label>
              )}
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-medium text-zinc-300">分类默认模型（不同模型干不同的事，只填你有的）</p>
              <button
                type="button"
                disabled={catalogBusy || !draft.baseUrl.trim() || (!draft.apiKey.trim() && !draft.hasKey && draft.kind !== "custom")}
                onClick={() => void fetchCatalog({
                  id: draft.id, kind: draft.kind, baseUrl: draft.baseUrl.trim(),
                  apiKey: draft.apiKey.trim() || undefined,
                })}
                aria-label="用当前密钥检测可用模型"
                className="flex items-center gap-1 rounded-full bg-sky-950 px-3 py-1.5 text-xs font-medium text-sky-200 hover:bg-sky-900 disabled:opacity-40"
              >
                {catalogBusy ? <Loader2 size={12} className="animate-spin" /> : <Search size={12} />}
                检测可用模型（用密钥拉列表）
              </button>
              <span className="text-[11px] text-zinc-600">只拉列表不生成；点选填入，也可手动填写</span>
            </div>
            {catalog && (
              <ModelCatalogPicker
                catalog={catalog}
                currentByCategory={{
                  image: draft.imageModel, video: draft.videoModel,
                  text: draft.textModel, audio: draft.audioModel,
                }}
                onPick={(modelId, category) => {
                  const field = category === "text" ? "textModel" : category === "image" ? "imageModel"
                    : category === "video" ? "videoModel" : "audioModel";
                  setDraft((d) => (d ? { ...d, [field]: modelId } : d));
                  props.showNotice(`${MODALITY_LABEL[category]}模型已填入：${modelId}（保存服务商后生效）`);
                }}
              />
            )}
            {(["image", "video", "text", "audio"] as Modality[]).map((m) => {
              const field = m === "text" ? "textModel" : m === "image" ? "imageModel" : m === "video" ? "videoModel" : "audioModel";
              const fieldProps = m === "text" ? FIELDS.saveApiProvider.textModel
                : m === "image" ? FIELDS.saveApiProvider.imageModel
                  : m === "video" ? FIELDS.saveApiProvider.videoModel
                    : FIELDS.saveApiProvider.audioModel;
              return (
                <div key={m}>
                  <label className={labelCls} htmlFor={`provider-model-${m}`}>{MODALITY_LABEL[m]}默认模型</label>
                  <input
                    id={`provider-model-${m}`}
                    {...fieldProps}
                    value={draft[field]}
                    onChange={(e) => setDraft({ ...draft, [field]: e.target.value })}
                    placeholder={MODEL_PLACEHOLDER[draft.kind][m]}
                    className={inputCls}
                  />
                </div>
              );
            })}
            <label className="flex items-center gap-2 text-sm text-zinc-300">
              <input
                type="checkbox"
                checked={draft.enabled}
                onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                className="h-4 w-4 accent-emerald-500"
              />
              启用这个服务商
            </label>
            {formError && (
              <p className="rounded-lg bg-red-950/60 px-2.5 py-2 text-xs leading-relaxed text-red-200">{formError}</p>
            )}
            <div className="flex flex-wrap gap-1.5">
              <button
                type="submit"
                disabled={saving}
                className="flex items-center gap-1 rounded-full bg-white px-4 py-2 text-xs font-semibold text-zinc-900 hover:bg-zinc-200 disabled:opacity-50"
              >
                {saving && <Loader2 size={12} className="animate-spin" />} 保存服务商
              </button>
              <button
                type="button"
                onClick={() => setDraft(null)}
                className="rounded-full bg-zinc-800 px-4 py-2 text-xs text-zinc-300 hover:bg-zinc-700"
              >
                取消
              </button>
            </div>
            <p className="text-xs leading-relaxed text-zinc-600">填好 Base URL 与 Key 后先点「检测可用模型」拉列表点选（官方与中转站都支持），保存后再到上方「模型分类」里把对应分类切到这个服务商，切换后会自动检测绿/红。</p>
          </div>
        </form>
      )}

      <div className="mt-5 rounded-xl bg-[#141415] px-3 py-2.5 text-xs leading-relaxed text-zinc-500">
        <p className="text-zinc-300">关于 · 参考项目与许可证</p>
        <p className="mt-1">本画布为自有实现，借鉴来源与使用方式逐项如下（均未复制代码）：</p>
        <ul className="mt-1 list-disc space-y-1 pl-4">
          <li>
            <a href="https://github.com/basketikun/infinite-canvas/blob/main/apps/docs/content/docs/overview/features.mdx" target="_blank" rel="noreferrer" className="underline decoration-zinc-700 underline-offset-2 hover:text-zinc-200">basketikun/infinite-canvas</a>
            （MIT）：借鉴 AI 创作画布形态、素材/提示词库与 Agent 组织。
          </li>
          <li>
            <a href="https://comfy.org/hub/workflows/" target="_blank" rel="noreferrer" className="underline decoration-zinc-700 underline-offset-2 hover:text-zinc-200">ComfyUI</a>
            （GPL-3.0）：仅借鉴节点/批量/队列的工作流组织；未引入其代码，也不用本地 ComfyUI 流水线，预设生成全部走云端。
          </li>
          <li>
            <a href="https://github.com/xyflow/xyflow" target="_blank" rel="noreferrer" className="underline decoration-zinc-700 underline-offset-2 hover:text-zinc-200">xyflow / React Flow</a>
            （MIT）：借鉴节点交互、小地图与框选形态，未引入其代码库。
          </li>
          <li>
            <a href="https://github.com/excalidraw/excalidraw?ref=ossgallery" target="_blank" rel="noreferrer" className="underline decoration-zinc-700 underline-offset-2 hover:text-zinc-200">Excalidraw</a>
            （MIT）：借鉴白板手感、快捷键与命令面板形态。
          </li>
          <li>未采用：tldraw（生产授权受限）、AFFiNE（非标准许可证）只可看形态思路，未复制代码；本地 GPU/本地模型/本地服务（如本地 ComfyUI、Ollama、Stable Diffusion）一律不做依赖。</li>
        </ul>
        <p className="mt-1">
          默认生成走 Muse 原生模型（图片、视频、文本与 Agent 打开即可生成，零配置，
          消耗你的 Muse 账号额度）；第三方 API 为可选云端接入，按图片/视频/文本/音频分类独立切换，
          节点也可单独覆盖。不需要在你的电脑上安装任何东西。
        </p>
      </div>
    </div>
  );
}
