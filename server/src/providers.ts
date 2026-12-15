// 第三方 API 适配层：OpenAI 兼容 / fal.ai / Replicate / 自定义 HTTP。
// 只做协议翻译与安全校验，不碰数据库与画布；编排（落节点、用量、任务表）在 actions.ts。
// 安全纪律：
// - Base URL 与一切出站地址先过 SSRF 校验（拒绝内网/回环/链路本地/元数据地址与 .local）；
// - API Key 只发给配置主机（fal 官方 queue/api 域互认），跨主机重定向与结果下载一律不带 Key；
// - 错误信息里永不回显 Key（scrub），也不把 Key 写进任何日志。
export type ProviderKind = "openai" | "fal" | "replicate" | "custom";
export type Modality = "text" | "image" | "video" | "audio";

export type ProviderConfig = {
  id: number;
  name: string;
  kind: ProviderKind;
  baseUrl: string;
  apiKey: string;
  textModel: string;
  imageModel: string;
  videoModel: string;
  audioModel: string;
  enabled: boolean;
};

export const PROVIDER_KIND_LABEL: Record<ProviderKind, string> = {
  openai: "OpenAI 兼容",
  fal: "fal.ai",
  replicate: "Replicate",
  custom: "自定义 HTTP",
};

export const MODALITY_LABEL: Record<Modality, string> = {
  text: "文字",
  image: "图片",
  video: "视频",
  audio: "音频",
};

export function defaultBaseUrl(kind: ProviderKind): string {
  switch (kind) {
    case "openai": return "https://api.openai.com/v1";
    case "fal": return "https://queue.fal.run";
    case "replicate": return "https://api.replicate.com/v1";
    case "custom": return "";
  }
}

export function modelFor(p: ProviderConfig, modality: Modality, override?: string): string {
  const o = (override ?? "").trim();
  if (o) return o;
  switch (modality) {
    case "text": return p.textModel.trim();
    case "image": return p.imageModel.trim();
    case "video": return p.videoModel.trim();
    case "audio": return p.audioModel.trim();
  }
}

/* ================= SSRF / 地址校验 ================= */

function isPrivateIp(host: string): boolean {
  // IPv6（含 ::1、fe80::、fc00::/7、::ffff:a.b.c.d）
  const h = host.replace(/^\[|\]$/g, "").toLowerCase();
  if (h.includes(":")) {
    if (h === "::1" || h === "::") return true;
    if (h.startsWith("fe8") || h.startsWith("fe9") || h.startsWith("fea") || h.startsWith("feb")) return true;
    if (h.startsWith("fc") || h.startsWith("fd")) return true;
    const mapped = h.match(/::ffff:(\d+\.\d+\.\d+\.\d+)$/);
    if (mapped?.[1]) return isPrivateIp(mapped[1]);
    // URL 解析器会把 ::ffff:127.0.0.1 规范化成十六进制 ::ffff:7f00:1，
    // 只认点分形式会被绕过（2026-12-16 全检实测）。
    const mappedHex = h.match(/::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/);
    if (mappedHex?.[1] && mappedHex?.[2]) {
      const hi = parseInt(mappedHex[1], 16);
      const lo = parseInt(mappedHex[2], 16);
      return isPrivateIp(`${hi >> 8}.${hi & 255}.${lo >> 8}.${lo & 255}`);
    }
    return false;
  }
  const parts = h.split(".");
  if (parts.length !== 4 || parts.some((x) => !/^\d{1,3}$/.test(x))) return false;
  const [a = 0, b = 0] = parts.map(Number);
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a === 169 && b === 254) return true; // 链路本地 / 云元数据 169.254.169.254
  if (a === 100 && b >= 64 && b <= 127) return true; // CGNAT
  if (a >= 224) return true; // 组播/保留
  return false;
}

export type UrlCheck = { ok: boolean; error?: string; warning?: string; url?: URL };

export function checkOutboundUrl(raw: string, opts: { allowHttp?: boolean } = {}): UrlCheck {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    return { ok: false, error: "地址格式不正确，请填写完整的 URL（如 https://api.example.com/v1）" };
  }
  if (url.protocol !== "https:" && url.protocol !== "http:") {
    return { ok: false, error: "只支持 http/https 地址" };
  }
  if (url.username || url.password) {
    return { ok: false, error: "地址里不能带用户名/密码，请把密钥填到 API Key 栏" };
  }
  const host = url.hostname.toLowerCase();
  if (
    host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local")
    || host.endsWith(".internal") || host === "metadata.google.internal" || isPrivateIp(host)
  ) {
    return { ok: false, error: `已拒绝内网/本机/元数据地址（${host}），第三方 API 必须填公网地址` };
  }
  if (!host.includes(".") && !/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    return { ok: false, error: "主机名不完整，请填写公网域名" };
  }
  const warning = url.protocol === "http:"
    ? "警告：这是 http 明文地址，API Key 与内容会明文传输，强烈建议改用 https"
    : undefined;
  if (url.protocol === "http:" && opts.allowHttp === false) {
    return { ok: false, error: "该地址必须使用 https" };
  }
  return { ok: true, url, warning };
}

/* ================= 安全 fetch ================= */

function scrub(text: string, key: string): string {
  if (!key) return text;
  return text.split(key).join("•••");
}

export class ProviderError extends Error {
  status?: number;
  constructor(message: string, status?: number) {
    super(message);
    this.status = status;
  }
}

function httpErrorMessage(status: number, bodyText: string, key: string): string {
  let detail = "";
  try {
    const j = JSON.parse(bodyText) as Record<string, unknown>;
    const err = j.error as Record<string, unknown> | string | undefined;
    detail = typeof err === "string" ? err
      : typeof err?.message === "string" ? err.message
        : typeof j.detail === "string" ? j.detail
          : typeof j.message === "string" ? j.message : "";
  } catch { /* 非 JSON 错误体 */ }
  detail = scrub(detail || bodyText.replace(/\s+/g, " ").slice(0, 200), key).slice(0, 240);
  const head = status === 401 || status === 403
    ? "鉴权失败：API Key 无效或没有该模型权限"
    : status === 402
      ? "额度不足：服务商账户余额/配额不足"
      : status === 404
        ? "模型或接口不存在：请核对模型名与 Base URL 路径"
        : status === 429
          ? "被限流或额度耗尽：请稍后重试或检查服务商配额"
          : status >= 500
            ? "服务商服务端错误"
            : "请求被服务商拒绝";
  return `${head}（HTTP ${status}${detail ? `：${detail}` : ""}）`;
}

type SafeFetchOpts = {
  timeoutMs?: number;
  // 只有目标主机与配置主机一致（或 fal 官方域）时才允许带 Key
  authHeaders?: Record<string, string>;
  authHost?: string;
  kind?: ProviderKind;
};

function hostAllowedForAuth(host: string, authHost: string | undefined, kind: ProviderKind | undefined): boolean {
  if (!authHost) return false;
  if (host === authHost) return true;
  if (kind === "fal") {
    const falHosts = ["queue.fal.run", "api.fal.ai", "fal.run"];
    return falHosts.includes(host) && falHosts.includes(authHost);
  }
  return false;
}

async function safeFetch(rawUrl: string, init: RequestInit, opts: SafeFetchOpts = {}): Promise<Response> {
  let current = rawUrl;
  let method = init.method ?? "GET";
  let body = init.body;
  for (let hop = 0; hop <= 3; hop++) {
    const check = checkOutboundUrl(current);
    if (!check.ok || !check.url) throw new ProviderError(check.error ?? "地址不合法");
    const headers = new Headers(init.headers);
    const sendAuth = opts.authHeaders && hostAllowedForAuth(check.url.hostname.toLowerCase(), opts.authHost, opts.kind);
    if (sendAuth) {
      for (const [k, v] of Object.entries(opts.authHeaders ?? {})) headers.set(k, v);
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), opts.timeoutMs ?? 60_000);
    let res: Response;
    try {
      res = await fetch(current, { method, body, headers, redirect: "manual", signal: controller.signal });
    } catch (e) {
      const name = e instanceof Error ? e.name : "";
      if (name === "AbortError") {
        throw new ProviderError(`请求超时（${Math.round((opts.timeoutMs ?? 60_000) / 1000)} 秒无响应），可重试`);
      }
      const msg = e instanceof Error ? e.message : String(e);
      const code = msg.match(/\b(ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|CERT_[A-Z_]+|ERR_[A-Z_]+)\b/)?.[1];
      throw new ProviderError(`连不上服务商${code ? `（网络错误 ${code}）` : ""}，请核对 Base URL 与网络后重试`);
    } finally {
      clearTimeout(timer);
    }
    if (res.status >= 300 && res.status < 400) {
      const loc = res.headers.get("location");
      if (!loc) return res;
      current = new URL(loc, current).toString();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === "POST")) {
        method = "GET";
        body = undefined;
      }
      continue;
    }
    return res;
  }
  throw new ProviderError("服务商重定向次数过多，已停止");
}

function authHeadersFor(p: ProviderConfig): Record<string, string> {
  if (!p.apiKey) return {};
  if (p.kind === "fal") return { Authorization: `Key ${p.apiKey}` };
  return { Authorization: `Bearer ${p.apiKey}` };
}

function baseHost(p: ProviderConfig): string {
  try { return new URL(p.baseUrl).hostname.toLowerCase(); } catch { return ""; }
}

function joinUrl(base: string, path: string): string {
  return `${base.replace(/\/+$/, "")}/${path.replace(/^\/+/, "")}`;
}

async function fetchJson(
  p: ProviderConfig,
  url: string,
  init: RequestInit,
  timeoutMs = 60_000,
): Promise<{ status: number; json: Record<string, unknown> }> {
  const res = await safeFetch(url, {
    ...init,
    headers: { "Content-Type": "application/json", ...(init.headers as Record<string, string> | undefined) },
  }, { timeoutMs, authHeaders: authHeadersFor(p), authHost: baseHost(p), kind: p.kind });
  const text = await res.text().catch(() => "");
  if (!res.ok) throw new ProviderError(httpErrorMessage(res.status, text, p.apiKey), res.status);
  try {
    const json = JSON.parse(text) as unknown;
    if (!json || typeof json !== "object" || Array.isArray(json)) {
      throw new ProviderError("服务商返回格式异常：不是 JSON 对象");
    }
    return { status: res.status, json: json as Record<string, unknown> };
  } catch (e) {
    if (e instanceof ProviderError) throw e;
    throw new ProviderError(`服务商返回格式异常：不是有效 JSON（${scrub(text.replace(/\s+/g, " ").slice(0, 120), p.apiKey)}）`);
  }
}

/* ================= 结果提取 ================= */

export type ProviderResult = {
  text?: string;
  mediaUrl?: string;
  mediaB64?: string;
  contentType?: string;
};

export type SubmitOutcome =
  | { state: "done"; result: ProviderResult }
  | { state: "pending"; externalId: string; statusUrl: string; responseUrl: string };

function asRecord(v: unknown): Record<string, unknown> | undefined {
  return v && typeof v === "object" && !Array.isArray(v) ? v as Record<string, unknown> : undefined;
}
function asString(v: unknown): string | undefined {
  return typeof v === "string" && v.trim() ? v : undefined;
}
function firstUrl(v: unknown): string | undefined {
  if (typeof v === "string" && /^https?:\/\//.test(v)) return v;
  if (Array.isArray(v)) {
    for (const item of v) {
      const u = firstUrl(item);
      if (u) return u;
    }
    return undefined;
  }
  const r = asRecord(v);
  if (r) return asString(r.url) ?? asString(r.uri) ?? asString(r.href);
  return undefined;
}

// 从各家五花八门的返回里提取结果。提取不到返回 null，由调用方报「返回格式异常」并附字段名线索。
export function extractResult(modality: Modality, json: Record<string, unknown>): ProviderResult | null {
  const data = json.data;
  if (modality === "text") {
    const choices = json.choices;
    if (Array.isArray(choices)) {
      const msg = asRecord(asRecord(choices[0])?.message);
      const t = asString(msg?.content) ?? asString(asRecord(choices[0])?.text);
      if (t) return { text: t };
    }
    const direct = asString(json.output_text) ?? asString(json.text) ?? asString(json.result_text)
      ?? asString(asRecord(json.output)?.text) ?? asString(asRecord(json.result)?.text);
    if (direct) return { text: direct };
    if (typeof json.output === "string" && json.output.trim()) return { text: json.output };
    if (Array.isArray(json.output) && json.output.every((x) => typeof x === "string")) {
      const joined = (json.output as string[]).join("");
      if (joined.trim()) return { text: joined };
    }
    if (typeof json.result === "string" && json.result.trim()) return { text: json.result };
    return null;
  }
  // 媒体模态
  const buckets: unknown[] = [
    json.images, json.image, json.video, json.videos, json.audio, json.audios,
    json.output, json.result, json.data, json,
  ];
  for (const bucket of buckets) {
    if (Array.isArray(bucket)) {
      for (const item of bucket) {
        const r = asRecord(item);
        const b64 = asString(r?.b64_json) ?? asString(r?.base64);
        if (b64) return { mediaB64: b64, contentType: asString(r?.content_type) ?? asString(r?.mime_type) };
        const u = firstUrl(item);
        if (u) return { mediaUrl: u, contentType: asString(r?.content_type) ?? asString(r?.mime_type) };
      }
      continue;
    }
    const r = asRecord(bucket);
    if (!r) {
      const u = firstUrl(bucket);
      if (u) return { mediaUrl: u };
      continue;
    }
    const b64 = asString(r.b64_json) ?? asString(r.base64) ?? asString(r.data_base64);
    if (b64 && bucket !== json) return { mediaB64: b64, contentType: asString(r.content_type) ?? asString(r.mime_type) };
    const u = asString(r.url) ?? asString(r.uri);
    if (u && bucket !== json) return { mediaUrl: u, contentType: asString(r.content_type) ?? asString(r.mime_type) };
  }
  void data;
  const topUrl = asString(json.url) ?? asString(json.media_url) ?? asString(json.result_url);
  if (topUrl) return { mediaUrl: topUrl };
  return null;
}

function statusOf(json: Record<string, unknown>): string {
  return String(json.status ?? json.state ?? "").toLowerCase();
}
function isFailedStatus(s: string): boolean {
  return ["failed", "error", "canceled", "cancelled", "rejected"].includes(s);
}
function isDoneStatus(s: string): boolean {
  return ["completed", "complete", "succeeded", "success", "done", "finished"].includes(s);
}
function errorOf(json: Record<string, unknown>, key: string): string {
  const err = json.error;
  const msg = typeof err === "string" ? err
    : asString(asRecord(err)?.message) ?? asString(json.detail) ?? asString(json.message) ?? "";
  return scrub(msg, key).slice(0, 240);
}

/* ================= 提交生成 ================= */

export type GenerateParams = {
  prompt: string;
  orientation?: "landscape" | "portrait" | "square";
  duration?: number;
  camera?: string;
  resolution?: string;
  // 参考图 data URI（服务端原图转 JPEG 后拼的），首/尾帧单独给
  refImageDataUris?: string[];
  firstFrameDataUri?: string;
  lastFrameDataUri?: string;
};

function aspectOf(o?: string): string {
  return o === "portrait" ? "9:16" : o === "square" ? "1:1" : "16:9";
}
function openAiImageSize(o?: string): string {
  return o === "portrait" ? "1024x1536" : o === "square" ? "1024x1024" : "1536x1024";
}
function openAiVideoSize(o?: string): string {
  return o === "portrait" ? "720x1280" : o === "square" ? "1024x1024" : "1280x720";
}

export async function submitGeneration(
  p: ProviderConfig,
  modality: Modality,
  model: string,
  params: GenerateParams,
): Promise<SubmitOutcome> {
  if (!p.enabled) throw new ProviderError(`服务商「${p.name}」已停用，请在「模型分类 / API」里启用或改选 Muse 原生`);
  if (!p.apiKey) throw new ProviderError(`服务商「${p.name}」还没配置 API Key，请到「模型分类 / API」面板填写后再生成`);
  if (!model) throw new ProviderError(`服务商「${p.name}」还没设置${MODALITY_LABEL[modality]}模型名，请在「模型分类 / API」面板填写默认模型，或在节点里临时填模型名`);
  const baseCheck = checkOutboundUrl(p.baseUrl);
  if (!baseCheck.ok) throw new ProviderError(baseCheck.error ?? "Base URL 不合法");
  const base = p.baseUrl.replace(/\/+$/, "");
  const refs = params.refImageDataUris ?? [];
  const firstRef = params.firstFrameDataUri ?? refs[0];

  if (p.kind === "openai") {
    if (modality === "text") {
      const { json } = await fetchJson(p, joinUrl(base, "chat/completions"), {
        method: "POST",
        body: JSON.stringify({
          model,
          messages: [
            { role: "system", content: "你是短视频编剧助手，输出简体中文，不要解释过程。" },
            {
              role: "user",
              // 带参考图时走视觉输入（反推提示词/参考图分析）：文本模型需支持视觉，
              // 不支持时服务商会如实报错，不悄悄改走 Muse。
              content: refs.length
                ? [
                    { type: "text", text: params.prompt },
                    ...refs.map((url) => ({ type: "image_url", image_url: { url } })),
                  ]
                : params.prompt,
            },
          ],
          temperature: 0.7,
        }),
      }, 120_000);
      const result = extractResult("text", json);
      if (!result) throw new ProviderError("服务商返回格式异常：chat/completions 响应里没有 choices 文本");
      return { state: "done", result };
    }
    if (modality === "image") {
      const { json } = await fetchJson(p, joinUrl(base, "images/generations"), {
        method: "POST",
        body: JSON.stringify({
          model, prompt: params.prompt, n: 1, size: openAiImageSize(params.orientation),
          ...(firstRef ? { image_url: firstRef } : {}),
          ...(refs.length > 1 ? { image_urls: refs } : {}),
        }),
      }, 180_000);
      const result = extractResult("image", json);
      if (!result) throw new ProviderError("服务商返回格式异常：images/generations 响应里没有 data 图片（url 或 b64_json）");
      return { state: "done", result };
    }
    if (modality === "audio") {
      const res = await safeFetch(joinUrl(base, "audio/speech"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ model, input: params.prompt.slice(0, 4000), voice: "alloy", response_format: "mp3" }),
      }, { timeoutMs: 120_000, authHeaders: authHeadersFor(p), authHost: baseHost(p), kind: p.kind });
      if (!res.ok) throw new ProviderError(httpErrorMessage(res.status, await res.text().catch(() => ""), p.apiKey), res.status);
      const buf = new Uint8Array(await res.arrayBuffer());
      if (!buf.length) throw new ProviderError("服务商返回了空音频");
      let bin = "";
      for (let i = 0; i < buf.length; i += 0x8000) bin += String.fromCharCode(...buf.subarray(i, i + 0x8000));
      return { state: "done", result: { mediaB64: btoa(bin), contentType: res.headers.get("content-type") ?? "audio/mpeg" } };
    }
    // video：OpenAI 风格异步 /videos
    const { json } = await fetchJson(p, joinUrl(base, "videos"), {
      method: "POST",
      body: JSON.stringify({
        model,
        prompt: params.prompt,
        seconds: String(Math.max(1, Math.min(30, Math.round(params.duration ?? 10)))),
        size: openAiVideoSize(params.orientation),
        ...(firstRef ? { image_url: firstRef } : {}),
      }),
    }, 60_000);
    const doneNow = extractResult("video", json);
    if (doneNow && isDoneStatus(statusOf(json))) return { state: "done", result: doneNow };
    const id = asString(json.id) ?? asString(json.task_id);
    if (!id) throw new ProviderError("服务商返回格式异常：/videos 响应里没有任务 id，无法轮询（该服务商可能不是 OpenAI 风格视频接口，可改用 fal.ai / Replicate / 自定义 HTTP 类型）");
    return { state: "pending", externalId: id, statusUrl: joinUrl(base, `videos/${encodeURIComponent(id)}`), responseUrl: "" };
  }

  if (p.kind === "fal") {
    const input: Record<string, unknown> = { prompt: params.prompt };
    if (modality === "text" && firstRef) input.image_url = firstRef;
    if (modality !== "text") {
      input.aspect_ratio = aspectOf(params.orientation);
      if (firstRef) input.image_url = firstRef;
      if (refs.length > 1) input.image_urls = refs;
      if (params.lastFrameDataUri) input.tail_image_url = params.lastFrameDataUri;
      if (modality === "video" && params.duration) input.duration = String(Math.round(params.duration));
    }
    const { json } = await fetchJson(p, joinUrl(base, model), {
      method: "POST",
      body: JSON.stringify(input),
    }, 60_000);
    const statusUrl = asString(json.status_url) ?? "";
    const responseUrl = asString(json.response_url) ?? "";
    const requestId = asString(json.request_id) ?? asString(json.id) ?? "";
    if (statusUrl || responseUrl) {
      return { state: "pending", externalId: requestId, statusUrl, responseUrl };
    }
    const result = extractResult(modality, json);
    if (result) return { state: "done", result };
    throw new ProviderError("服务商返回格式异常：fal 队列响应里没有 status_url/response_url，也没有直接结果");
  }

  if (p.kind === "replicate") {
    const input: Record<string, unknown> = { prompt: params.prompt };
    if (modality === "text" && firstRef) input.image = firstRef;
    if (modality !== "text") {
      input.aspect_ratio = aspectOf(params.orientation);
      if (firstRef) input.image = firstRef;
      if (params.lastFrameDataUri) input.last_frame_image = params.lastFrameDataUri;
      if (modality === "video" && params.duration) input.duration = Math.round(params.duration);
    }
    const colon = model.lastIndexOf(":");
    const isVersion = colon > 0 && /^[a-f0-9]{32,}$/i.test(model.slice(colon + 1));
    const url = isVersion ? joinUrl(base, "predictions") : joinUrl(base, `models/${model}/predictions`);
    const payload = isVersion ? { version: model.slice(colon + 1), input } : { input };
    const { json } = await fetchJson(p, url, { method: "POST", body: JSON.stringify(payload) }, 60_000);
    const st = statusOf(json);
    if (isFailedStatus(st)) throw new ProviderError(`Replicate 任务失败：${errorOf(json, p.apiKey) || st}`);
    if (isDoneStatus(st)) {
      const result = extractResult(modality, json);
      if (result) return { state: "done", result };
      throw new ProviderError("服务商返回格式异常：Replicate 已完成但 output 里没有可用结果");
    }
    const getUrl = asString(asRecord(json.urls)?.get) ?? "";
    const id = asString(json.id) ?? "";
    if (!getUrl && !id) throw new ProviderError("服务商返回格式异常：Replicate 响应里没有 urls.get / id，无法轮询");
    return {
      state: "pending",
      externalId: id,
      statusUrl: getUrl || joinUrl(base, `predictions/${encodeURIComponent(id)}`),
      responseUrl: "",
    };
  }

  // custom：约定 JSON。POST Base URL {model, modality, prompt, ...}；
  // 同步返回 {text} / {image_url|video_url|audio_url|url} / {b64_json}；
  // 异步返回 {id, status_url}，轮询 status_url 直到 status=completed 并带结果字段。
  const { json } = await fetchJson(p, base, {
    method: "POST",
    body: JSON.stringify({
      model,
      modality,
      prompt: params.prompt,
      orientation: params.orientation ?? "landscape",
      aspect_ratio: aspectOf(params.orientation),
      duration: params.duration,
      camera: params.camera,
      resolution: params.resolution,
      image_url: firstRef,
      image_urls: refs.length ? refs : undefined,
      first_frame_url: params.firstFrameDataUri,
      last_frame_url: params.lastFrameDataUri,
    }),
  }, modality === "video" ? 60_000 : 180_000);
  const st = statusOf(json);
  if (isFailedStatus(st)) throw new ProviderError(`自定义接口任务失败：${errorOf(json, p.apiKey) || st}`);
  const result = extractResult(modality, json)
    ?? (modality === "image" && asString(json.image_url) ? { mediaUrl: asString(json.image_url) } : null)
    ?? (modality === "video" && asString(json.video_url) ? { mediaUrl: asString(json.video_url) } : null)
    ?? (modality === "audio" && asString(json.audio_url) ? { mediaUrl: asString(json.audio_url) } : null);
  if (result && (!st || isDoneStatus(st))) return { state: "done", result };
  const statusUrl = asString(json.status_url) ?? asString(json.poll_url) ?? asString(json.statusUrl) ?? "";
  const id = asString(json.id) ?? asString(json.task_id) ?? "";
  if (statusUrl) return { state: "pending", externalId: id, statusUrl, responseUrl: "" };
  throw new ProviderError("自定义接口返回格式异常：既没有结果字段（text / image_url / video_url / audio_url / url / b64_json），也没有 status_url 可轮询。请按面板里的约定调整接口返回");
}

/* ================= 轮询异步任务 ================= */

export async function pollGeneration(
  p: ProviderConfig,
  modality: Modality,
  job: { externalId: string; statusUrl: string; responseUrl: string },
): Promise<SubmitOutcome> {
  if (!job.statusUrl && !job.responseUrl) throw new ProviderError("任务缺少轮询地址，无法继续查询，请重新生成");
  if (p.kind === "fal") {
    if (job.statusUrl) {
      const { json } = await fetchJson(p, job.statusUrl, { method: "GET" }, 30_000);
      const st = statusOf(json);
      if (isFailedStatus(st)) throw new ProviderError(`fal 任务失败：${errorOf(json, p.apiKey) || st}`);
      if (!isDoneStatus(st)) return { state: "pending", ...job };
    }
    const target = job.responseUrl || job.statusUrl;
    const { json } = await fetchJson(p, target, { method: "GET" }, 30_000);
    const result = extractResult(modality, json);
    if (!result) throw new ProviderError("服务商返回格式异常：fal 任务已完成，但结果里没有可用字段");
    return { state: "done", result };
  }
  const { json } = await fetchJson(p, job.statusUrl, { method: "GET" }, 30_000);
  const st = statusOf(json);
  if (isFailedStatus(st)) {
    throw new ProviderError(`第三方任务失败：${errorOf(json, p.apiKey) || st}`);
  }
  if (st && !isDoneStatus(st)) return { state: "pending", ...job };
  const result = extractResult(modality, json)
    ?? (modality === "video" && asString(json.video_url) ? { mediaUrl: asString(json.video_url) } : null)
    ?? (modality === "image" && asString(json.image_url) ? { mediaUrl: asString(json.image_url) } : null)
    ?? (modality === "audio" && asString(json.audio_url) ? { mediaUrl: asString(json.audio_url) } : null);
  if (result) return { state: "done", result };
  if (p.kind === "openai" && modality === "video" && job.externalId) {
    // OpenAI /videos 完成后从 /videos/{id}/content 下载成片
    const contentUrl = `${job.statusUrl.replace(/\/+$/, "")}/content`;
    return { state: "done", result: { mediaUrl: contentUrl, contentType: "video/mp4" } };
  }
  if (!st) return { state: "pending", ...job };
  throw new ProviderError("服务商返回格式异常：任务已完成，但结果里没有可用字段");
}

/* ================= 下载结果媒体（不带 Key） ================= */

export async function downloadMedia(
  url: string,
  p: ProviderConfig,
  maxBytes: number,
): Promise<{ bytes: Uint8Array; contentType: string }> {
  // OpenAI /videos/{id}/content 在配置主机上，需要鉴权；其余结果地址（CDN）不带 Key。
  const isOwnHost = (() => {
    try { return new URL(url).hostname.toLowerCase() === baseHost(p); } catch { return false; }
  })();
  const res = await safeFetch(url, { method: "GET" }, {
    timeoutMs: 120_000,
    authHeaders: isOwnHost ? authHeadersFor(p) : undefined,
    authHost: baseHost(p),
    kind: p.kind,
  });
  if (!res.ok) {
    throw new ProviderError(`下载生成结果失败（HTTP ${res.status}），可重试生成`);
  }
  const len = Number(res.headers.get("content-length") ?? 0);
  if (len > maxBytes) throw new ProviderError(`生成结果文件过大（约 ${Math.round(len / 1048576)}MB），超过本画布接收上限`);
  const buf = new Uint8Array(await res.arrayBuffer());
  if (!buf.length) throw new ProviderError("下载到的生成结果是空文件");
  if (buf.length > maxBytes) throw new ProviderError(`生成结果文件过大（约 ${Math.round(buf.length / 1048576)}MB），超过本画布接收上限`);
  return { bytes: buf, contentType: res.headers.get("content-type") ?? "application/octet-stream" };
}

/* ================= 测试连接 ================= */

export type TestResult = {
  ok: boolean;
  status?: number;
  latencyMs: number;
  message: string;
  modelCount?: number;
};

export async function testConnection(p: ProviderConfig, modelId?: string): Promise<TestResult> {
  const started = Date.now();
  const baseCheck = checkOutboundUrl(p.baseUrl);
  if (!baseCheck.ok) {
    return { ok: false, latencyMs: 0, message: baseCheck.error ?? "Base URL 不合法" };
  }
  const base = p.baseUrl.replace(/\/+$/, "");
  let url: string;
  let what: string;
  if (p.kind === "openai") { url = joinUrl(base, "models"); what = "模型列表 GET /models"; }
  else if (p.kind === "replicate") { url = joinUrl(base, "models"); what = "模型列表 GET /models"; }
  else if (p.kind === "fal") {
    const host = baseHost(p);
    if (host === "queue.fal.run" || host === "fal.run" || host === "api.fal.ai") {
      url = "https://api.fal.ai/v1/models";
      what = "fal 模型列表 GET api.fal.ai/v1/models";
    } else {
      url = joinUrl(base, "models");
      what = "模型列表 GET /models";
    }
  } else { url = base; what = "健康检查 GET Base URL"; }
  try {
    const res = await safeFetch(url, { method: "GET" }, {
      timeoutMs: 15_000,
      authHeaders: authHeadersFor(p),
      authHost: p.kind === "fal" && url.startsWith("https://api.fal.ai") ? "api.fal.ai" : baseHost(p),
      kind: p.kind,
    });
    const latencyMs = Date.now() - started;
    const text = await res.text().catch(() => "");
    if (!res.ok) {
      return { ok: false, status: res.status, latencyMs, message: `${what} 失败：${httpErrorMessage(res.status, text, p.apiKey)}` };
    }
    let modelCount: number | undefined;
    let modelFound: boolean | undefined;
    try {
      const j = JSON.parse(text) as Record<string, unknown>;
      const arr = Array.isArray(j.data) ? j.data : Array.isArray(j.models) ? j.models : Array.isArray(j.results) ? j.results : undefined;
      if (arr) {
        modelCount = arr.length;
        if (modelId) {
          const ids = arr.flatMap((item) => {
            if (!item || typeof item !== "object") return [];
            const o = item as Record<string, unknown>;
            return [o.id, o.name, o.slug, o.endpoint_id]
              .filter((v): v is string => typeof v === "string");
          });
          if (ids.length) modelFound = ids.includes(modelId);
        }
      }
    } catch { /* 健康检查可能返回纯文本，能通即可 */ }
    if (modelId && modelFound === false) {
      return {
        ok: false, status: res.status, latencyMs, modelCount,
        message: `连接通（${what}，HTTP ${res.status}，${latencyMs}ms），但模型列表（${modelCount ?? 0} 个）里没有模型「${modelId}」，模型名可能写错或该 Key 无此模型权限`,
      };
    }
    return {
      ok: true,
      status: res.status,
      latencyMs,
      modelCount,
      message: `连接成功（${what}，HTTP ${res.status}，${latencyMs}ms${modelCount !== undefined ? `，返回 ${modelCount} 个模型` : ""}${modelId && modelFound ? `，模型「${modelId}」在列表中` : ""}）${baseCheck.warning ? `。${baseCheck.warning}` : ""}`,
    };
  } catch (e) {
    return {
      ok: false,
      latencyMs: Date.now() - started,
      message: e instanceof Error ? scrub(e.message, p.apiKey) : "连接失败",
    };
  }
}

/* ================= 检测可用模型（用 Key 拉模型列表） ================= */
// 只拉列表、不生成、不产生生成费用。列表以该 Key 实际返回为准，不硬编码
// 任何「最新模型」名单；分类按元数据+模型名特征推断，推断不出归 other，
// 由用户在界面手动指定。Key 只发配置主机（fal 官方域互认），SSRF 校验同前。

export type ModelCategory = Modality | "other";

export type ProviderModel = {
  id: string;
  category: ModelCategory;
  categorySource: "metadata" | "name" | "unknown";
  ownedBy?: string;
  created?: number; // 秒级时间戳（服务商返回时）
  isLatestInSeries: boolean;
};

export type ModelListResult = {
  ok: boolean;
  status?: number;
  latencyMs: number;
  message: string;
  models: ProviderModel[];
  latestByCategory: Partial<Record<Modality, string>>;
};

const VIDEO_NAME = /(sora|veo|kling|runway|pika|luma|hailuo|seedance|cogvideo|hunyuan[-_ ]?video|wan\d*[-_.]?\d*[-_ ]?(video|t2v|i2v)|video|t2v|i2v|mochi|ltx[-_ ]?video|minimax[-_/]video|vidu|pixverse|animate)/i;
const IMAGE_NAME = /(gpt[-_ ]?image|dall[-_ ]?e|imagen|flux|stable[-_ ]?diffusion|sdxl|sd3|midjourney|ideogram|recraft|qwen[-_ ]?image|cogview|kolors|seedream|nano[-_ ]?banana|novelai|image[-_ ]?(gen|edit|turbo|pro|model)|text[-_ ]?to[-_ ]?image|wan\d*[-_.]?\d*[-_ ]?image|hunyuan[-_ ]?image|ernie[-_ ]?image|z[-_ ]?image)/i;
const AUDIO_NAME = /(tts|whisper|speech|audio|bark|elevenlabs|cosyvoice|suno|music|voice|transcri|paraformer|sensevoice|chattts|fish[-_ ]?speech)/i;
const TEXT_NAME = /(gpt[-_ ]?\d|chatgpt|claude|gemini|deepseek|qwen|llama|glm|kimi|moonshot|mistral|mixtral|command|grok|ernie|hunyuan(?![-_ ]?(video|image))|doubao|yi[-_ ]?\d|o[134]([-_ ]|$)|chat|instruct|reasoner|thinking|codex|coder)/i;
const OTHER_NAME = /(embedding|embed|rerank|moderation|guard|classifier|ocr|detection|segment|upscal|background[-_ ]?remov)/i;

function classifyModel(id: string, metaText: string): { category: ModelCategory; source: ProviderModel["categorySource"] } {
  const meta = metaText.toLowerCase();
  if (meta) {
    if (/(text[-_ ]?to[-_ ]?video|image[-_ ]?to[-_ ]?video|video[-_ ]?generation|"video"|\bvideo\b)/.test(meta) && !/vision/.test(meta)) return { category: "video", source: "metadata" };
    if (/(text[-_ ]?to[-_ ]?image|image[-_ ]?generation|image[-_ ]?edit)/.test(meta)) return { category: "image", source: "metadata" };
    if (/(text[-_ ]?to[-_ ]?speech|speech[-_ ]?synthesis|audio[-_ ]?generation|music[-_ ]?generation)/.test(meta)) return { category: "audio", source: "metadata" };
    if (/(chat|text[-_ ]?generation|language[-_ ]?model|llm)/.test(meta) && !IMAGE_NAME.test(id) && !VIDEO_NAME.test(id)) return { category: "text", source: "metadata" };
  }
  if (OTHER_NAME.test(id)) return { category: "other", source: "name" };
  if (VIDEO_NAME.test(id)) return { category: "video", source: "name" };
  if (IMAGE_NAME.test(id)) return { category: "image", source: "name" };
  if (AUDIO_NAME.test(id)) return { category: "audio", source: "name" };
  if (TEXT_NAME.test(id)) return { category: "text", source: "name" };
  return { category: "other", source: "unknown" };
}

// 版本分：取模型名里的数字段（日期型 8 位数单独放大权重），同系列比高低。
function versionScore(id: string): number {
  const nums = id.match(/\d+(?:\.\d+)?/g) ?? [];
  let score = 0;
  for (const n of nums.slice(0, 4)) {
    const v = Number(n);
    if (!Number.isFinite(v)) continue;
    // 20251216 这类日期快照：按年月折算，避免压过主版本号太多
    score = score * 100 + (v > 10000 ? Math.min(99, Math.floor(v / 10000) % 100) : Math.min(99, v));
  }
  return score;
}

function seriesKey(id: string): string {
  return id.toLowerCase()
    .replace(/[-_ ]?(20\d{6}|20\d{2}[-_]\d{2}[-_]\d{2})/g, "")
    // 变体后缀不算新系列：example-image-2.6-flare 与 example-image-2.6 同系列比版本
    .replace(/[-_ ](flare|sunburst|pro|flash|mini|turbo|lite|max|ultra|超分|高清|快速|无限制|完全无限制)+$/g, "")
    .replace(/^(无限制|完全无限制)[-_ ]/g, "")
    .replace(/v?\d+(?:\.\d+)*/g, "#")
    .replace(/[#\-_/ ]+/g, "-")
    .replace(/^-|-$/g, "");
}

function finalizeModels(raw: { id: string; ownedBy?: string; created?: number; metaText: string }[]): {
  models: ProviderModel[]; latestByCategory: Partial<Record<Modality, string>>;
} {
  const seen = new Set<string>();
  const models: ProviderModel[] = [];
  for (const r of raw) {
    const id = r.id.trim().slice(0, 200);
    if (!id || seen.has(id)) continue;
    seen.add(id);
    const { category, source } = classifyModel(id, r.metaText);
    models.push({
      id, category, categorySource: source,
      ownedBy: r.ownedBy?.slice(0, 80), created: r.created,
      isLatestInSeries: false,
    });
    if (models.length >= 1000) break;
  }
  // 同系列（去版本号后同名）里版本最高者标「最新」；同版本取 created 新者。
  const groups = new Map<string, ProviderModel[]>();
  for (const m of models) {
    const key = `${m.category}:${seriesKey(m.id)}`;
    groups.set(key, [...(groups.get(key) ?? []), m]);
  }
  for (const group of groups.values()) {
    if (group.length < 2) continue;
    const best = [...group].sort((a, b) =>
      versionScore(b.id) - versionScore(a.id) || (b.created ?? 0) - (a.created ?? 0)
      || a.id.length - b.id.length)[0];
    if (best) best.isLatestInSeries = true;
  }
  const rank = (m: ProviderModel) =>
    (m.isLatestInSeries ? 1e15 : 0) + (m.created ?? 0) * 1000 + versionScore(m.id);
  models.sort((a, b) => rank(b) - rank(a) || a.id.localeCompare(b.id));
  // 每类「选最新」：优先主系列（同系列变体最多）的最新版，避免跨系列
  // 版本号硬比（如 Nano-banana-3 与 example-image-2.6 不可比）选错家族。
  const groupSize = new Map<string, number>();
  for (const [key, group] of groups) groupSize.set(key, group.length);
  const latestByCategory: Partial<Record<Modality, string>> = {};
  for (const cat of ["image", "video", "text", "audio"] as Modality[]) {
    const inCat = models.filter((m) => m.category === cat);
    if (!inCat.length) continue;
    const pool = inCat.filter((m) => m.isLatestInSeries);
    const best = [...(pool.length ? pool : inCat)].sort((a, b) =>
      (groupSize.get(`${cat}:${seriesKey(b.id)}`) ?? 0) - (groupSize.get(`${cat}:${seriesKey(a.id)}`) ?? 0)
      || (b.created ?? 0) - (a.created ?? 0)
      || versionScore(b.id) - versionScore(a.id)
      || a.id.length - b.id.length)[0];
    if (best) latestByCategory[cat] = best.id;
  }
  return { models, latestByCategory };
}

function metaTextOf(item: Record<string, unknown>): string {
  const parts: string[] = [];
  for (const key of ["type", "category", "modality", "task", "pipeline_tag", "description", "display_name", "name"]) {
    const v = item[key];
    if (typeof v === "string") parts.push(v);
  }
  for (const key of ["capabilities", "supported_endpoints", "modalities", "input_modalities", "output_modalities", "tags"]) {
    const v = item[key];
    if (Array.isArray(v)) parts.push(v.filter((x) => typeof x === "string").join(" "));
    else if (v && typeof v === "object") parts.push(Object.keys(v).join(" "));
  }
  const arch = asRecord(item.architecture);
  if (arch) {
    for (const key of ["modality", "input_modalities", "output_modalities"]) {
      const v = arch[key];
      if (typeof v === "string") parts.push(v);
      else if (Array.isArray(v)) parts.push(v.filter((x) => typeof x === "string").join(" "));
    }
  }
  return parts.join(" ").slice(0, 600);
}

function parseModelItems(json: Record<string, unknown>): { id: string; ownedBy?: string; created?: number; metaText: string }[] {
  const arr = Array.isArray(json.data) ? json.data
    : Array.isArray(json.models) ? json.models
      : Array.isArray(json.results) ? json.results
        : Array.isArray(json.items) ? json.items : [];
  const out: { id: string; ownedBy?: string; created?: number; metaText: string }[] = [];
  for (const item of arr) {
    if (typeof item === "string") { out.push({ id: item, metaText: "" }); continue; }
    const o = asRecord(item);
    if (!o) continue;
    const owner = asString(o.owner);
    const name = asString(o.name);
    const id = asString(o.id) ?? asString(o.endpoint_id) ?? asString(o.slug)
      ?? (owner && name ? `${owner}/${name}` : name);
    if (!id) continue;
    const createdRaw = typeof o.created === "number" ? o.created
      : typeof o.created_at === "string" ? Math.floor(Date.parse(o.created_at) / 1000) : undefined;
    out.push({
      id,
      ownedBy: asString(o.owned_by) ?? owner,
      created: createdRaw && Number.isFinite(createdRaw) ? createdRaw : undefined,
      metaText: metaTextOf(o),
    });
  }
  return out;
}

export async function listProviderModels(p: ProviderConfig): Promise<ModelListResult> {
  const started = Date.now();
  const fail = (message: string, status?: number): ModelListResult => ({
    ok: false, status, latencyMs: Date.now() - started, message, models: [], latestByCategory: {},
  });
  const baseCheck = checkOutboundUrl(p.baseUrl);
  if (!baseCheck.ok) return fail(baseCheck.error ?? "Base URL 不合法");
  if (!p.apiKey && p.kind !== "custom") {
    return fail(`服务商「${p.name}」还没填 API Key：先填 Key 再检测可用模型（Key 只发给配置的主机）`);
  }
  const base = p.baseUrl.replace(/\/+$/, "");
  const candidates: { url: string; what: string; authHost: string }[] = [];
  if (p.kind === "openai") {
    candidates.push({ url: joinUrl(base, "models"), what: "GET /models", authHost: baseHost(p) });
    // 中转站常只填域名漏了 /v1：主地址 404 时再试 /v1/models 并在结果里提醒
    if (!/\/v\d+$/.test(base)) {
      candidates.push({ url: joinUrl(base, "v1/models"), what: "GET /v1/models", authHost: baseHost(p) });
    }
  } else if (p.kind === "replicate") {
    candidates.push({ url: joinUrl(base, "models"), what: "GET /models", authHost: baseHost(p) });
  } else if (p.kind === "fal") {
    const host = baseHost(p);
    if (host === "queue.fal.run" || host === "fal.run" || host === "api.fal.ai") {
      candidates.push({ url: "https://api.fal.ai/v1/models", what: "GET api.fal.ai/v1/models", authHost: "api.fal.ai" });
    } else {
      candidates.push({ url: joinUrl(base, "models"), what: "GET /models", authHost: baseHost(p) });
    }
  } else {
    candidates.push({ url: joinUrl(base, "models"), what: "GET /models", authHost: baseHost(p) });
  }

  let lastError = "";
  let lastStatus: number | undefined;
  for (const cand of candidates) {
    try {
      const raw: { id: string; ownedBy?: string; created?: number; metaText: string }[] = [];
      let url: string | undefined = cand.url;
      let status = 0;
      // Replicate 等分页列表最多跟 5 页，next 仍过 SSRF 校验、只对配置主机带 Key
      for (let page = 0; page < 5 && url; page++) {
        const res = await safeFetch(url, { method: "GET" }, {
          timeoutMs: 45_000,
          authHeaders: authHeadersFor(p),
          authHost: cand.authHost,
          kind: p.kind,
        });
        status = res.status;
        const text = await res.text().catch(() => "");
        if (!res.ok) throw new ProviderError(httpErrorMessage(res.status, text, p.apiKey), res.status);
        let json: Record<string, unknown>;
        try {
          const parsed = JSON.parse(text) as unknown;
          if (Array.isArray(parsed)) json = { data: parsed };
          else if (parsed && typeof parsed === "object") json = parsed as Record<string, unknown>;
          else throw new Error("not object");
        } catch {
          throw new ProviderError(`${cand.what} 返回的不是 JSON 模型列表（${scrub(text.replace(/\s+/g, " ").slice(0, 100), p.apiKey)}）`);
        }
        raw.push(...parseModelItems(json));
        const next = asString(json.next);
        url = next && page < 4 ? next : undefined;
      }
      if (raw.length === 0) {
        lastError = `${cand.what} 通了（HTTP ${status}）但没返回任何模型：该 Key 可能没有模型权限，或该接口不提供模型列表。可以手动填写模型名。`;
        lastStatus = status;
        continue;
      }
      const { models, latestByCategory } = finalizeModels(raw);
      const counts = (["image", "video", "text", "audio", "other"] as ModelCategory[])
        .map((c) => `${c === "other" ? "其他" : c === "text" ? "文本" : MODALITY_LABEL[c]} ${models.filter((m) => m.category === c).length}`)
        .join(" · ");
      const v1Hint = cand.what === "GET /v1/models"
        ? "注意：模型列表是在 /v1/models 拉到的，你的 Base URL 可能少了 /v1，生成前请把 Base URL 改成带 /v1 的地址。"
        : "";
      return {
        ok: true, status, latencyMs: Date.now() - started,
        message: `已用该 Key 拉到 ${models.length} 个可用模型（${cand.what}，${Date.now() - started}ms；${counts}）。点选即可填入对应分类，也可手动填写。${v1Hint}${baseCheck.warning ? ` ${baseCheck.warning}` : ""}`,
        models, latestByCategory,
      };
    } catch (e) {
      lastStatus = e instanceof ProviderError ? e.status : undefined;
      lastError = e instanceof Error ? scrub(e.message, p.apiKey) : "拉取模型列表失败";
      // 鉴权/额度类错误换地址也一样，直接报；只有 404 才试下一个候选地址
      if (lastStatus !== 404) break;
    }
  }
  return fail(
    p.kind === "custom"
      ? `拉不到模型列表：${lastError}。自定义 HTTP 没有标准模型列表协议，可手动填写模型名，或让接口支持 GET /models 返回 {data:[{id}]}。`
      : `拉不到模型列表：${lastError}。请核对 Base URL 与 API Key 后重试，或手动填写模型名。`,
    lastStatus,
  );
}
