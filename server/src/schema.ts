import { integer, real, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const projects = sqliteTable("projects", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull().default("未命名项目"),
  canvasJson: text("canvas_json").notNull().default("{}"),
  version: integer("version").notNull().default(1),
  active: integer("active").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const chatMessages = sqliteTable("chat_messages", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  role: text("role", { enum: ["user", "assistant"] }).notNull(),
  content: text("content").notNull(),
  sessionId: text("session_id").notNull().default("default"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 用量流水分两本账（2026-12-17 主人定）：只自动记录 Muse 消耗
// （source=muse，cost 为 ✦ 估算）；第三方 API 不再自动记账，用户可手动
// 加入（source=api-manual，amount+unit 为用户填的金额/数量，cost 恒 0、
// 不进 Muse 合计）；历史自动记录的 API 行 source=api-auto 保留不删，
// 同样不进 Muse 合计。
export const usageLog = sqliteTable("usage_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  kind: text("kind").notNull(),
  label: text("label").notNull(),
  cost: integer("cost").notNull(),
  source: text("source", { enum: ["muse", "api-auto", "api-manual"] }).notNull().default("muse"),
  amount: real("amount"),
  unit: text("unit").notNull().default(""),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 第三方 API 服务商配置。api_key 只存服务端本表，任何 action 响应都只回掩码，
// 不进画布 JSON / 导入导出 / 日志。模型字段即各模态的默认模型，节点可临时覆盖。
export const apiProviders = sqliteTable("api_providers", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  name: text("name").notNull(),
  kind: text("kind", { enum: ["openai", "fal", "replicate", "custom"] }).notNull().default("openai"),
  baseUrl: text("base_url").notNull(),
  apiKey: text("api_key").notNull().default(""),
  textModel: text("text_model").notNull().default(""),
  imageModel: text("image_model").notNull().default(""),
  videoModel: text("video_model").notNull().default(""),
  audioModel: text("audio_model").notNull().default(""),
  enabled: integer("enabled").notNull().default(1),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 第三方异步生成任务（视频为主，图片/音频/文本排队时同样落这里轮询）。
export const apiJobs = sqliteTable("api_jobs", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  providerId: integer("provider_id").notNull(),
  providerName: text("provider_name").notNull().default(""),
  model: text("model").notNull().default(""),
  modality: text("modality", { enum: ["text", "image", "video", "audio"] }).notNull(),
  nodeId: text("node_id").notNull(),
  projectId: integer("project_id").notNull().default(0),
  externalId: text("external_id").notNull().default(""),
  statusUrl: text("status_url").notNull().default(""),
  responseUrl: text("response_url").notNull().default(""),
  status: text("status", { enum: ["pending", "done", "error"] }).notNull().default("pending"),
  // 同一次完整生成（批量/Agent 多图）提交的异步任务共用一个 batch_id：
  // 整批最后一个任务终结时才自动刷新一次 Muse 额度，不逐个刷。
  batchId: text("batch_id").notNull().default(""),
  error: text("error"),
  createdAt: integer("created_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

export const balanceSnapshot = sqliteTable("balance_snapshot", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  weeklyUsedPercent: integer("weekly_used_percent"),
  weeklyResetLabel: text("weekly_reset_label"),
  additionalLeftLabel: text("additional_left_label"),
  additionalUsedPercent: integer("additional_used_percent"),
  hasSubscription: integer("has_subscription").notNull().default(0),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 模型分类路由：图片/视频/文本/音频各一行，独立选择渠道。
// provider_id 为空 = Muse 原生（默认零配置）；非空 = 该分类优先走此
// 第三方服务商+model（model 空则用服务商该分类默认模型）。存服务端表，
// 不进画布 JSON，导入/保存画布都改不了它；Key 仍只在 api_providers。
export const modelRoutes = sqliteTable("model_routes", {
  modality: text("modality", { enum: ["text", "image", "video", "audio"] }).primaryKey(),
  providerId: integer("provider_id"),
  model: text("model").notNull().default(""),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});

// 额度自动刷新状态（单行 id=1）：每次完整图片/视频生成结束后触发一次
// refreshBalance 通道；pending_since 非空表示已有读取任务在途，后续触发
// 只置 pending_again，当前任务回写后再补刷一次——去重防并发、又不漏掉
// 在途期间刚完成的生成。失败只记 last_error，旧快照保留不动。
export const balanceRefreshState = sqliteTable("balance_refresh_state", {
  id: integer("id").primaryKey(),
  pendingSince: integer("pending_since", { mode: "timestamp_ms" }),
  pendingAgain: integer("pending_again").notNull().default(0),
  lastReason: text("last_reason").notNull().default(""),
  lastError: text("last_error"),
  updatedAt: integer("updated_at", { mode: "timestamp_ms" })
    .notNull()
    .$defaultFn(() => new Date()),
});
