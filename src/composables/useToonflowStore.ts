import {reactive, watch} from "vue";
import {OrchestrationApiError, ToonflowApi} from "../api/toonflow";
import {
  AiModelListMap,
  AiModelMapItem,
  AiTokenUsageLogItem,
  AiTokenUsageStatsItem,
  AppTab,
  ChapterExtra,
  ChapterItem,
  ChapterJudgePanelState,
  createDefaultNarratorRole,
  createDefaultPlayerRole,
  createEmptyChapter,
  DebugNarrativePlan,
  DebugOrchestrationResult,
  DebugStepResult,
  EventChainPanelState,
  ImportableRoleListResult,
  ImportWorldRoleResult,
  LocalAvatarMattingStatus,
  MemoryPanelState,
  MessageItem,
  ModelConfigItem,
  ModelConfigPayload,
  ModelGroupItem,
  ModelTestResult,
  OrchestrationPanelState,
  ProjectItem,
  PromptItem,
  RoleAvatarTaskResult,
  RuntimeEventDigestItem,
  RuntimeRetryMessageMeta,
  SessionDetail,
  SessionItem,
  SessionNarrativeResult,
  SessionOrchestrationResult,
  StoryInfoResult,
  StoryInitResult,
  StoryRole,
  StoryRuntimeConfig,
  StoryRuntimeSettings,
  VoiceBindingDraft,
  VoiceMixItem,
  VoiceModelConfig,
  VoicePresetItem,
  WorldItem,
} from "../types/toonflow";
import {fileToBase64Payload, fileToDataUrl} from "../utils/file";
import {manufacturerLabel} from "../utils/modelConfigCatalog";
import {WebDebugLogUtil} from "../utils/WebDebugLogUtil";
import {startTypewriter} from "./orchestrationVoiceFlow/state";
import {OrchestrationError} from "./orchestrationVoiceFlow/resolveSessionOrchestration";

type Loadable<T> = T | null;
const RUNTIME_RETRY_EVENT = "on_runtime_retry_error";
const RUNTIME_STREAM_EVENT = "on_streaming_reply";
const RUNTIME_STREAM_PLACEHOLDER_TEXT = "获取台词中";

type RuntimeRetryTask = {
  token: string;
  run: () => Promise<void>;
};

type RuntimeLineStatus =
  | "sending"
  | "orchestrated"
  | "streaming"
  | "generated"
  | "revealing"
  | "voicing"
  | "waiting_next"
  | "waiting_player"
  | "auto_advancing"
  | "ended"
  | "error";

type RuntimeStreamMeta = {
  kind: "runtime_stream";
  streaming: boolean;
  sentences?: string[];
  lineIndex?: number;
  status?: RuntimeLineStatus;
  nextRole?: string;
  nextRoleType?: string;
};

type RuntimeChatTraceItem = {
  conversationId: string;
  messageId: number;
  lineIndex: number;
  currentRole: string;
  currentRoleType: string;
  currentStatus: RuntimeLineStatus | "";
  nextRole: string;
  nextRoleType: string;
  updateTime: number;
};

type PendingSessionOrchestrationPrefetch = {
  sessionId: string;
  triggerMessageId: number;
  interruptSpeech: boolean;
  promise: Promise<SessionOrchestrationResult>;
};

const RUNTIME_CHAT_STORAGE_KEY = "toonflow.chat";
const RUNTIME_CHAT_STORAGE_LIMIT = 24;
const DEBUG_REVISIT_STORAGE_KEY = "toonflow.debugRevisit";
const PLAY_AUTO_VOICE_STORAGE_KEY = "toonflow.playAutoVoice";
// 调试回溯快照：纯内存存储，无数量上限；localStorage 仅作页面刷新后的恢复缓存（写入时不截断）

type DebugRevisitSnapshot = {
  conversationId: string;
  messageId: number;
  messageCount: number;
  chapterId: number | null;
  chapterTitle: string;
  endDialog: string | null;
  endDialogDetail: string;
  capturedAt: number;
  state: Record<string, unknown>;
  messages: MessageItem[];
};

function storageGet(key: string, fallback = ""): string {
  try {
    return window.localStorage.getItem(key) ?? fallback;
  } catch {
    return fallback;
  }
}

/**
 * 安全写入 localStorage，并返回是否写入成功。
 *
 * 用途：
 * - 之前这里静默吞掉异常，导致配额打满时调试面板和运行态 trace 停在旧值；
 * - 现在至少返回布尔值并打印告警，方便定位"接口成功但前端状态没更新"的问题。
 */
function storageSet(key: string, value: string): boolean {
  try {
    window.localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.warn("[toonflow:web] localStorage 写入失败", {
      key,
      size: value.length,
      error,
    });
    return false;
  }
}

function storageRemove(key: string): void {
  try {
    window.localStorage.removeItem(key);
  } catch {
    // noop
  }
}

/**
 * 读取播放页的自动语音偏好。
 *
 * 用途：
 * - opening 的启动链发生在 store，不能依赖 ScenePlay 组件内的局部 ref；
 * - 这里直接复用同一个 localStorage 键，决定 opening 至少该等待多久。
 */
function readPlayAutoVoicePreference(): boolean {
  if (typeof window === "undefined") return true;
  return window.localStorage.getItem(PLAY_AUTO_VOICE_STORAGE_KEY) !== "0";
}

/**
 * 估算 opening 最少展示时长。
 *
 * 用途：
 * - 静音时至少停 2 秒，避免开场白刚出现就被首章正文顶掉；
 * - 自动语音开启时按字数估算一个接近语音播放时长的等待值，让 opening 先完整播完再进第一章。
 */
function estimateOpeningPresentationMs(text: string): number {
  const normalized = String(text || "").trim();
  if (!normalized) return 2000;
  if (!readPlayAutoVoicePreference()) {
    return 2000;
  }
  const estimated = normalized.length * 180 + 1200;
  return Math.max(2000, Math.min(12000, estimated));
}

function asMiniRecord(value: unknown): Record<string, any> {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return {};
  }
  return { ...(value as Record<string, any>) };
}

function scalarText(value: unknown): string {
  if (typeof value === "string") {
    return value.trim();
  }
  if (value === null || value === undefined) {
    return "";
  }
  return String(value).trim();
}

function isBenignRuntimeCancellation(error: unknown): boolean {
  if (error instanceof DOMException && error.name === "AbortError") {
    return true;
  }
  const message = String((error as any)?.message || error || "").trim().toLowerCase();
  return message.includes("aborterror")
    || message.includes("the operation was aborted")
    || message.includes("scope left the composition");
}

function normalizeBaseUrl(input: string): string {
  return String(input || "").trim().replace(/\/+$/, "");
}

function normalizeAliyunDirectConfigFields(manufacturer: string, modelType: string, model: string, baseUrl: string) {
  if (manufacturer !== "aliyun_direct") {
    return { model, baseUrl };
  }
  return {
    model: model.trim() || (modelType === "asr" ? "qwen3-asr-flash" : "cosyvoice-v3-flash"),
    baseUrl: modelType === "asr" ? "https://dashscope.aliyuncs.com/compatible-mode" : "https://dashscope.aliyuncs.com",
  };
}

const AVATAR_STD_SIZE = 512;
const AVATAR_BG_SIZE = 768;
const COVER_STD_WIDTH = 1280;
const COVER_STD_HEIGHT = 720;
const COVER_BG_WIDTH = 1536;
const COVER_BG_HEIGHT = 864;
const ROLE_AVATAR_TASK_POLL_INTERVAL_MS = 1000;
const ROLE_AVATAR_TASK_TIMEOUT_MS = 180000;
const AVATAR_VIDEO_TASK_TIMEOUT_MS = 30 * 60 * 1000;
const AVATAR_VIDEO_TASK_POLL_INTERVAL_MS = 2000;

type EditorImageTarget = "account" | "user" | "npc" | "cover" | "chapter";

function buildSafeUploadBaseName(input: string, fallback: string): string {
  const normalized = String(input || "")
    .trim()
    .replace(/\.[a-z0-9]+$/i, "")
    .replace(/[^a-zA-Z0-9._-]+/g, "_")
    .replace(/_+/g, "_")
    .replace(/^_+|_+$/g, "");
  return normalized || fallback;
}

function fileNameFromSource(source: File | string, fallback: string): string {
  if (source instanceof File) {
    return String(source.name || "").trim() || fallback;
  }
  const raw = String(source || "").trim();
  if (!raw) return fallback;
  const clean = raw.split("#")[0]?.split("?")[0] || raw;
  const tail = clean.split("/").pop() || "";
  return tail.trim() || fallback;
}

function looksLikeGifName(input: string): boolean {
  const raw = String(input || "").trim();
  if (!raw) return false;
  const clean = raw.split("#")[0]?.split("?")[0] || raw;
  return /\.gif$/i.test(clean);
}

function looksLikeMp4Name(input: string): boolean {
  const raw = String(input || "").trim();
  if (!raw) return false;
  const clean = raw.split("#")[0]?.split("?")[0] || raw;
  return /\.mp4$/i.test(clean);
}

/**
 * 把视频头像任务状态转换成明确的界面提示，避免后端排队时用户以为按钮卡死。
 */
function buildAvatarVideoProgressMessage(task: RoleAvatarTaskResult): string {
  const status = String(task.status || "").trim().toLowerCase();
  const rawMessage = String(task.message || "").trim();
  const progress = Number(task.progress ?? 0);
  const progressText = Number.isFinite(progress) && progress > 0 ? ` ${Math.round(progress)}%` : "";
  const queuePosition = Number(task.queuePosition || 0);
  if (status === "queued") {
    return queuePosition > 0 ? `排队中，第 ${queuePosition} 个` : "排队中";
  }
  if (status === "running") {
    const frameMatch = rawMessage.match(/第\s*(\d+)\s*\/\s*(\d+)\s*帧/);
    return frameMatch
      ? `生成中${progressText}，第 ${frameMatch[1]}/${frameMatch[2]} 帧`
      : `生成中${progressText}`;
  }
  if (status === "success") {
    return "生成完成 100%";
  }
  if (status === "failed") {
    return String(task.errorMessage || task.message || "生成失败").trim() || "生成失败";
  }
  return String(task.message || "头像任务处理中").trim() || "头像任务处理中";
}

function cropRectForTarget(sourceWidth: number, sourceHeight: number, targetWidth: number, targetHeight: number) {
  const sourceRatio = sourceWidth / Math.max(sourceHeight, 1);
  const targetRatio = targetWidth / Math.max(targetHeight, 1);
  if (sourceRatio > targetRatio) {
    const width = sourceHeight * targetRatio;
    return {
      sx: (sourceWidth - width) / 2,
      sy: 0,
      sw: width,
      sh: sourceHeight,
    };
  }
  const height = sourceWidth / targetRatio;
  return {
    sx: 0,
    sy: (sourceHeight - height) / 2,
    sw: sourceWidth,
    sh: height,
  };
}

async function loadHtmlImageFromBlob(blob: Blob): Promise<HTMLImageElement> {
  const objectUrl = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const image = new Image();
      image.onload = () => resolve(image);
      image.onerror = () => reject(new Error("图片解码失败"));
      image.src = objectUrl;
    });
  } finally {
    URL.revokeObjectURL(objectUrl);
  }
}

async function loadImageSourceAsset(
  baseUrl: string,
  source: File | string,
  fallbackName: string,
): Promise<{ blob: Blob; image: HTMLImageElement; isGif: boolean }> {
  const binary = await loadBinaryImageAsset(baseUrl, source, fallbackName);
  const image = await loadHtmlImageFromBlob(binary.blob);
  return { blob: binary.blob, image, isGif: binary.isGif };
}

async function loadBinaryImageAsset(
  baseUrl: string,
  source: File | string,
  fallbackName: string,
): Promise<{ blob: Blob; fileName: string; isGif: boolean }> {
  const sourceName = fileNameFromSource(source, fallbackName);
  let blob: Blob;
  let isGif = looksLikeGifName(sourceName);
  if (source instanceof File) {
    blob = source;
    isGif = isGif || String(source.type || "").trim().toLowerCase() === "image/gif";
  } else {
    const resolved = resolveMediaUrl(baseUrl, source);
    if (!resolved) {
      throw new Error("未找到可处理的图片资源");
    }
    const response = await fetch(resolved);
    if (!response.ok) {
      throw new Error(`图片下载失败: HTTP ${response.status}`);
    }
    blob = await response.blob();
    isGif = isGif || String(blob.type || "").trim().toLowerCase() === "image/gif" || looksLikeGifName(source);
  }
  return { blob, fileName: sourceName, isGif };
}

function renderCroppedPngDataUrl(image: HTMLImageElement, targetWidth: number, targetHeight: number): string {
  const canvas = document.createElement("canvas");
  canvas.width = targetWidth;
  canvas.height = targetHeight;
  const ctx = canvas.getContext("2d");
  if (!ctx) {
    throw new Error("当前浏览器不支持图片标准化");
  }
  const sourceWidth = image.naturalWidth || image.width;
  const sourceHeight = image.naturalHeight || image.height;
  if (!sourceWidth || !sourceHeight) {
    throw new Error("图片尺寸无效");
  }
  const { sx, sy, sw, sh } = cropRectForTarget(sourceWidth, sourceHeight, targetWidth, targetHeight);
  ctx.drawImage(image, sx, sy, sw, sh, 0, 0, targetWidth, targetHeight);
  return canvas.toDataURL("image/png");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

function isAliyunDirectCosyVoiceInferred(model?: string | null): boolean {
  const normalized = String(model || "").trim().toLowerCase();
  return normalized.startsWith("cosyvoice") || normalized.startsWith("qwen");
}

function isAliyunDirectQwenVoiceCloneInferred(model?: string | null): boolean {
  const normalized = String(model || "").trim().toLowerCase();
  return normalized.startsWith("qwen3-tts-vc") || normalized.startsWith("qwen-tts-vc");
}

function isAliyunDirectQwenVoiceDesignInferred(model?: string | null): boolean {
  const normalized = String(model || "").trim().toLowerCase();
  return normalized.startsWith("qwen3-tts-vd") || normalized.startsWith("qwen-tts-vd");
}

/**
 * 推断 aliyun_direct 模型的 modes（如果后端没返回）
 */
function inferAliyunDirectModes(modelName?: string | null): string[] {
  const normalized = String(modelName || "").trim().toLowerCase();
  if (normalized.startsWith("cosyvoice-v3.5")) {
    return ["clone", "mix", "prompt_voice"];
  }
  if (normalized.startsWith("cosyvoice")) {
    return ["text", "clone", "mix", "prompt_voice"];
  }
  if (isAliyunDirectQwenVoiceCloneInferred(modelName)) {
    return ["clone", "mix"];
  }
  if (isAliyunDirectQwenVoiceDesignInferred(modelName)) {
    return ["prompt_voice"];
  }
  return ["text"];
}

function inferXiaomiMimoModes(modelName?: string | null): string[] {
  const normalized = String(modelName || "").trim().toLowerCase();
  if (normalized === "mimo-v2.5-tts-voicedesign") return ["prompt_voice"];
  if (normalized === "mimo-v2.5-tts-voiceclone") return ["clone"];
  if (normalized === "mimo-v2.5-tts" || normalized === "mimo-v2-tts") return ["text"];
  return ["text"];
}

function normalizeVoiceModelConfig(input: VoiceModelConfig): VoiceModelConfig {
  const manufacturer = String(input.manufacturer || "").trim();
  const modelType = String(input.modelType || "").trim().toLowerCase();
  const existingModes = Array.isArray(input.modes) ? input.modes.filter(Boolean) : [];
  if (manufacturer === "xiaomimimo") {
    return {
      ...input,
      modes: existingModes.length ? existingModes : inferXiaomiMimoModes(input.model),
    };
  }
  if (manufacturer !== "aliyun_direct") return input;
  const normalized = normalizeAliyunDirectConfigFields(manufacturer, modelType, String(input.model || "").trim(), String(input.baseUrl || "").trim());
  // 后端返回的 voiceModels 通常不带 modes 字段，按 model 名称补上推断的 modes，
  // 保证 VoiceBindingDialog 的"克隆/混合/提示词音色"按钮能正确启用或禁用。
  const finalModes = existingModes.length ? existingModes : inferAliyunDirectModes(normalized.model);
  return {
    ...input,
    model: normalized.model,
    baseUrl: normalized.baseUrl,
    modes: finalModes,
  };
}

function normalizeModelConfigItem(input: ModelConfigItem): ModelConfigItem {
  const manufacturer = String(input.manufacturer || "").trim();
  const modelType = String(input.modelType || "").trim().toLowerCase();
  if (manufacturer !== "aliyun_direct") return input;
  const normalized = normalizeAliyunDirectConfigFields(manufacturer, modelType, String(input.model || "").trim(), String(input.baseUrl || "").trim());
  return {
    ...input,
    model: normalized.model,
    baseUrl: normalized.baseUrl,
  };
}

function resolveMediaUrl(baseUrl: string, input: string): string {
  const raw = String(input || "").trim();
  if (!raw) return "";
  if (/^(https?:|data:|blob:|file:)/i.test(raw)) return raw;
  const base = normalizeBaseUrl(baseUrl);
  if (!base) return raw;
  if (raw.startsWith("/")) return `${base}${raw}`;
  return `${base}/${raw}`;
}

function asUiErrorMessage(error: unknown, fallback = "未知错误"): string {
  if (error instanceof Error) {
    const text = String(error.message || "").trim();
    if (text) {
      if (/^(编排师|角色发言|记忆管理)对接的模型异常[:：]/.test(text)) {
        return text;
      }
      const normalized = text.toLowerCase();
      if (
        normalized.includes("insufficient account balance")
        || normalized.includes("insufficient_balance")
        || normalized.includes("insufficient_user_quota")
        || normalized.includes("quota exceeded")
        || normalized.includes("余额不足")
        || normalized.includes("额度不足")
        || normalized.includes("配额不足")
        || normalized.includes("剩余额度")
      ) {
        return "当前模型余额不足，请充值或切换模型。";
      }
      return text;
    }
  }
  const text = String(error || "").trim();
  if (/^(编排师|角色发言|记忆管理)对接的模型异常[:：]/.test(text)) {
    return text;
  }
  const normalized = text.toLowerCase();
  if (
    normalized.includes("insufficient account balance")
    || normalized.includes("insufficient_balance")
    || normalized.includes("insufficient_user_quota")
    || normalized.includes("quota exceeded")
    || normalized.includes("余额不足")
    || normalized.includes("额度不足")
    || normalized.includes("配额不足")
    || normalized.includes("剩余额度")
  ) {
    return "当前模型余额不足，请充值或切换模型。";
  }
  return text || fallback;
}

function isRuntimeRetryMeta(input: unknown): input is RuntimeRetryMessageMeta {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const meta = input as Record<string, unknown>;
  return meta.kind === "runtime_retry" && typeof meta.token === "string";
}

function isRuntimeStreamMeta(input: unknown): input is RuntimeStreamMeta {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return false;
  const meta = input as Record<string, unknown>;
  return meta.kind === "runtime_stream" && typeof meta.streaming === "boolean";
}

function isRuntimeRetryMessage(message: MessageItem | null | undefined): message is MessageItem & { meta: RuntimeRetryMessageMeta } {
  return Boolean(message && message.eventType === RUNTIME_RETRY_EVENT && isRuntimeRetryMeta(message.meta));
}

function isStreamingRuntimeMessage(message: MessageItem | null | undefined): boolean {
  return Boolean(message && isRuntimeStreamMeta(message.meta) && message.meta.streaming);
}

function stripRuntimeRetryMessages(messages: MessageItem[]): MessageItem[] {
  return messages.filter((message) => !isRuntimeRetryMessage(message));
}

function safeJsonParse<T>(text: string, fallback: T): T {
  if (!text.trim()) return fallback;
  try {
    return JSON.parse(text) as T;
  } catch {
    return fallback;
  }
}

function cloneDebugSnapshotState<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value ?? null)) as T;
  } catch {
    return value;
  }
}

function normalizeRuntimeChatTraceItem(input: unknown): RuntimeChatTraceItem | null {
  if (typeof input !== "object" || input === null || Array.isArray(input)) return null;
  const record = input as Record<string, unknown>;
  const conversationId = String(record["conversationId"] || "").trim();
  if (!conversationId) return null;
  const messageId = Number(record["messageId"] || 0);
  const lineIndex = Number(record["lineIndex"] || 0);
  const updateTime = Number(record["updateTime"] || 0);
  const currentStatus = (String(record["currentStatus"] || "").trim() as RuntimeLineStatus | "");
  const rawNextRole = String(record["nextRole"] || "").trim();
  const rawNextRoleType = String(record["nextRoleType"] || "").trim();
  const waitingPlayer = currentStatus === "waiting_player" || rawNextRoleType === "player";
  return {
    conversationId,
    messageId: Number.isFinite(messageId) ? messageId : 0,
    lineIndex: Number.isFinite(lineIndex) ? lineIndex : 0,
    currentRole: String(record["currentRole"] || "").trim(),
    currentRoleType: String(record["currentRoleType"] || "").trim(),
    currentStatus,
    nextRole: waitingPlayer ? "用户" : rawNextRole,
    nextRoleType: waitingPlayer ? "player" : rawNextRoleType,
    updateTime: Number.isFinite(updateTime) ? updateTime : 0,
  };
}

function readRuntimeChatTraceStorage(): RuntimeChatTraceItem[] {
  const raw = storageGet(RUNTIME_CHAT_STORAGE_KEY, "[]");
  const parsed = safeJsonParse<unknown>(raw, []);
  if (!Array.isArray(parsed)) return [];
  const rows = parsed
    .map((item) => normalizeRuntimeChatTraceItem(item))
    .filter((item): item is RuntimeChatTraceItem => Boolean(item));
  if (!rows.length) return [];
  const latestByConversation = new Map<string, RuntimeChatTraceItem>();
  rows.forEach((item) => {
    const previous = latestByConversation.get(item.conversationId);
    if (!previous || item.updateTime >= previous.updateTime) {
      latestByConversation.set(item.conversationId, item);
    }
  });
  const normalized = Array.from(latestByConversation.values()).sort((left, right) => left.updateTime - right.updateTime);
  const normalizedJson = JSON.stringify(normalized);
  if (normalizedJson !== raw) {
    storageSet(RUNTIME_CHAT_STORAGE_KEY, normalizedJson);
  }
  return normalized;
}

function normalizeScalarEditorText(input: unknown): string {
  if (input === null || input === undefined) return "";
  const raw = String(input);
  const trimmed = raw.trim();
  if (!trimmed) return "";
  if (["null", "undefined", "\"\"", "''", "\"null\"", "\"undefined\""].includes(trimmed)) return "";
  return raw;
}

function extractSimpleConditionText(input: unknown): string {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "";
  const node = input as Record<string, unknown>;
  const allowedKeys = new Set(["type", "op", "field", "left", "value", "right"]);
  if (Object.keys(node).some((key) => !allowedKeys.has(key))) return "";
  const op = String(node.type ?? node.op ?? "contains").trim().toLowerCase();
  const field = String(node.field ?? node.left ?? "message").trim().toLowerCase();
  const value = normalizeScalarEditorText(node.value ?? node.right).trim();
  if (!value) return "";
  if (!["contains", "equals", "eq"].includes(op)) return "";
  if (!["message", "message.content", "latest", "latest_message"].includes(field)) return "";
  return value;
}

function normalizeConditionEditorText(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") {
    const scalar = normalizeScalarEditorText(input).trim();
    if (!scalar) return "";
    try {
      const parsed = JSON.parse(scalar) as unknown;
      if (parsed === null || parsed === undefined || parsed === "") return "";
      if (typeof parsed === "string") return normalizeScalarEditorText(parsed).trim();
      const simple = extractSimpleConditionText(parsed);
      if (simple) return simple;
      return JSON.stringify(parsed, null, 2);
    } catch {
      return scalar;
    }
  }
  const simple = extractSimpleConditionText(input);
  if (simple) return simple;
  return JSON.stringify(input, null, 2);
}

function normalizeRuntimeOutlineEditorText(input: unknown): string {
  if (input === null || input === undefined || input === "") return "";
  if (typeof input === "string") {
    const scalar = normalizeScalarEditorText(input).trim();
    if (!scalar) return "";
    try {
      return JSON.stringify(JSON.parse(scalar), null, 2);
    } catch {
      return scalar;
    }
  }
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return "";
  }
}

function parseRuntimeOutlineEditorText(input: string): Record<string, unknown> | null {
  const text = normalizeScalarEditorText(input).trim();
  if (!text) return null;
  try {
    const parsed = JSON.parse(text) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      throw new Error("章节 Phase Graph 配置必须是 JSON 对象");
    }
    return parsed as Record<string, unknown>;
  } catch {
    throw new Error("章节 Phase Graph 配置不是有效 JSON");
  }
}

function formatRuntimeOutlineEditorText(input: string): string {
  const parsed = parseRuntimeOutlineEditorText(input);
  if (!parsed) return "";
  return `${JSON.stringify(parsed, null, 2)}\n`;
}

function extractOpeningContentParts(input: unknown): { role: string; line: string; body: string } | null {
  const text = normalizeScalarEditorText(input);
  if (!text) return null;
  const match = text.match(/^开场白(?:\[(.+?)\]|([^\[\]:：\r\n]+))\s*[:：]\s*([^\r\n]*)(?:\r?\n)*/);
  if (!match) return null;
  const role = String(match[1] || match[2] || "").trim();
  const line = String(match[3] || "").trim();
  const body = text.slice(match[0].length).replace(/^\s*[\r\n]+/, "");
  if (!role && !line) return null;
  return { role, line, body };
}

function stripLeadingOpeningBlocks(input: unknown): string {
  let text = normalizeScalarEditorText(input);
  if (!text) return "";
  for (let i = 0; i < 8; i += 1) {
    const extracted = extractOpeningContentParts(text);
    if (!extracted) break;
    text = extracted.body.replace(/^\s*[\r\n]+/, "");
  }
  return text;
}

function normalizeDisplayChapterTitle(input: unknown, sort?: unknown): string {
  const raw = normalizeScalarEditorText(input).trim();
  if (raw && !/^章节\s*\d{10,}$/u.test(raw)) return raw;
  const chapterSort = Number(sort || 0);
  if (Number.isFinite(chapterSort) && chapterSort > 0) {
    return `第 ${chapterSort} 章`;
  }
  return raw;
}

function splitParagraphs(input: string): string[] {
  return String(input || "")
    .replace(/\r\n/g, "\n")
    .split(/\n\s*\n+/)
    .map((item) => item.trim())
    .filter(Boolean);
}

function escapeRegExp(input: string): string {
  return String(input || "").replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function stripOpeningHeader(input: unknown, openingRole: string): string {
  const text = normalizeScalarEditorText(input).trimStart();
  if (!text) return "";
  const role = normalizeScalarEditorText(openingRole).trim();
  const header = role
    ? new RegExp(`^开场白(?:\\[${escapeRegExp(role)}\\]|${escapeRegExp(role)})?\\s*[:：]\\s*`)
    : /^开场白(?:\[(.+?)\]|([^\[\]:：\r\n]+))?\s*[:：]\s*/;
  return text.replace(header, "").replace(/^\s*[\r\n]+/, "");
}

function stripLeadingOpeningParagraphs(input: string, openingLine: string): string {
  const openingParagraphs = splitParagraphs(openingLine);
  if (!openingParagraphs.length) return input.trim();
  const openingSet = new Set(openingParagraphs);
  const contentParagraphs = splitParagraphs(input);
  while (contentParagraphs.length && openingSet.has(contentParagraphs[0])) {
    contentParagraphs.shift();
  }
  return contentParagraphs.join("\n\n").trim();
}

function normalizeOpeningEditorFields(openingRole: string, openingLine: string, content: string): {
  openingRole: string;
  openingLine: string;
  content: string;
} {
  const role = normalizeScalarEditorText(openingRole).trim() || "旁白";
  let line = normalizeScalarEditorText(openingLine).trim();
  let body = normalizeScalarEditorText(content).trim();
  const openingParagraphs = splitParagraphs(line);
  if (openingParagraphs.length > 1) {
    line = openingParagraphs[0];
    const remainder = openingParagraphs.slice(1).join("\n\n").trim();
    if (remainder) {
      const remainderParagraphs = splitParagraphs(remainder);
      const contentParagraphs = splitParagraphs(body);
      const alreadyPrefixed = remainderParagraphs.every((item, index) => contentParagraphs[index] === item);
      if (!alreadyPrefixed) {
        body = [remainder, body].filter(Boolean).join("\n\n").trim();
      }
    }
  }
  return { openingRole: role, openingLine: line, content: body };
}

function stripLeadingOpeningArtifacts(input: unknown, openingRole: string, openingLine: string): string {
  let text = normalizeScalarEditorText(input);
  if (!text) return "";
  const expectedRole = normalizeScalarEditorText(openingRole).trim();
  const expectedLine = normalizeScalarEditorText(openingLine).trim();
  const expectedParagraphs = splitParagraphs(expectedLine).sort((a, b) => b.length - a.length);
  for (let i = 0; i < 64; i += 1) {
    const before = text;
    text = stripOpeningHeader(text, expectedRole);
    const extracted = extractOpeningContentParts(text);
    if (extracted) {
      const roleMatches = !expectedRole || !extracted.role || extracted.role === expectedRole;
      const lineMatches = !expectedLine || !extracted.line || expectedLine.startsWith(extracted.line) || extracted.line === expectedLine;
      if (roleMatches && lineMatches) {
        text = extracted.body.replace(/^\s*[\r\n]+/, "");
      }
    }
    if (expectedLine && text.startsWith(expectedLine)) {
      text = text.slice(expectedLine.length).replace(/^\s*[\r\n]+/, "");
    }
    const paragraphMatch = expectedParagraphs.find((item) => item && text.startsWith(item));
    if (paragraphMatch) {
      text = text.slice(paragraphMatch.length).replace(/^\s*[\r\n]+/, "");
    }
    if (text === before) break;
  }
  if (expectedLine) {
    text = stripLeadingOpeningParagraphs(text, expectedLine);
  }
  return text.trim();
}

function stripOpeningPrefix(input: unknown, openingRole: string, openingLine: string): string {
  return stripLeadingOpeningArtifacts(input, openingRole, openingLine);
}

function dedupeSessionsByWorld<T extends { worldId?: number | null; updateTime?: number | null }>(rows: T[]): T[] {
  const latestByWorld = new Map<number, T>();
  for (const row of rows || []) {
    const worldId = Number(row?.worldId || 0);
    if (worldId <= 0) continue;
    const current = latestByWorld.get(worldId);
    const nextTime = Number(row?.updateTime || 0);
    const currentTime = Number(current?.updateTime || 0);
    if (!current || nextTime >= currentTime) {
      latestByWorld.set(worldId, row);
    }
  }
  return Array.from(latestByWorld.values()).sort((a, b) => Number(b.updateTime || 0) - Number(a.updateTime || 0));
}

function buildPersistedChapterContent(input: unknown, openingRole: string, openingLine: string, fallbackRole = "旁白"): string {
  const role = normalizeScalarEditorText(openingRole).trim() || fallbackRole;
  const line = normalizeScalarEditorText(openingLine).trim();
  return stripLeadingOpeningArtifacts(input, role, line);
}

function createEmptyWorldState() {
  return {
    worldId: 0,
    worldName: "",
    intro: "",
    worldGlobalBackground: "",
    worldCoverPath: "",
    worldCoverBgPath: "",
    playerName: "用户",
    playerDesc: "",
    playerImagePrompt: "", // AI生图形象描述，独立于角色设定
    playerVoice: "",
    playerVoicePresetId: "",
    playerVoiceMode: "text",
    playerVoiceReferenceAudioPath: "",
    playerVoiceReferenceAudioName: "",
    playerVoiceReferenceText: "",
    playerVoicePromptText: "",
    playerVoiceMixVoices: [] as VoiceMixItem[],
    playerVoiceGeneratedDownloadUrl: "",
    narratorName: "旁白",
    narratorVoice: "混合（清朗温润）",
    narratorVoicePresetId: "",
    narratorVoiceMode: "text",
    narratorVoiceReferenceAudioPath: "",
    narratorVoiceReferenceAudioName: "",
    narratorVoiceReferenceText: "",
    narratorVoicePromptText: "",
    narratorVoiceMixVoices: [] as VoiceMixItem[],
    narratorVoiceGeneratedDownloadUrl: "",
    globalBackground: "",
    allowRoleView: true,
    allowChatShare: true,
    worldPublishStatus: "draft",
  };
}

function createEmptyEditorState(sort = 1) {
  return createEmptyChapter(sort);
}

interface StoryEditorSnapshot {
  createStep: 0 | 1;
  worldId: number;
  worldName: string;
  intro: string;
  worldGlobalBackground: string;
  worldCoverPath: string;
  worldCoverBgPath: string;
  playerName: string;
  playerDesc: string;
  playerImagePrompt: string;
  playerVoice: string;
  playerVoicePresetId: string;
  playerVoiceMode: string;
  playerVoiceReferenceAudioPath: string;
  playerVoiceReferenceAudioName: string;
  playerVoiceReferenceText: string;
  playerVoicePromptText: string;
  playerVoiceMixVoices: VoiceMixItem[];
  playerVoiceGeneratedDownloadUrl: string;
  narratorName: string;
  narratorVoice: string;
  narratorVoicePresetId: string;
  narratorVoiceMode: string;
  narratorVoiceReferenceAudioPath: string;
  narratorVoiceReferenceAudioName: string;
  narratorVoiceReferenceText: string;
  narratorVoicePromptText: string;
  narratorVoiceMixVoices: VoiceMixItem[];
  narratorVoiceGeneratedDownloadUrl: string;
  globalBackground: string;
  allowRoleView: boolean;
  allowChatShare: boolean;
  worldPublishStatus: string;
  npcRoles: StoryRole[];
  chapters: ChapterItem[];
  selectedChapterId: number | null;
  chapterTitle: string;
  chapterContent: string;
  chapterEntryCondition: string;
  chapterCondition: string;
  chapterOpeningRole: string;
  chapterOpeningLine: string;
  chapterBackground: string;
  chapterMusic: string;
  chapterMusicAutoPlay: boolean;
  chapterConditionVisible: boolean;
  chapterRuntimeOutlineAutoGenerate: boolean;
  chapterRuntimeOutlineText: string;
}

type SaveWorldStatusMode = "preserve" | "draft" | "published";

type ToonflowStore = ReturnType<typeof createToonflowStore>;
type DebugChapterResult = "continue" | "success" | "failed";

let singletonStore: ToonflowStore | null = null;

const GAME_MODEL_SLOTS = [
  { key: "storyOrchestratorModel", label: "编排师", configType: "text" },
  { key: "storyChapterJudgeModel", label: "章节判定", configType: "text" },
  { key: "storyEventProgressModel", label: "事件进度检测", configType: "text" },
  { key: "storyMiniGameModel", label: "小游戏动作解析", configType: "text" },
  { key: "storyFastSpeakerModel", label: "快速角色发言", configType: "text" },
  { key: "storySpeakerModel", label: "角色发言", configType: "text" },
  { key: "storyMemoryModel", label: "记忆管理", configType: "text" },
  { key: "intentClassifierModel", label: "意图分析师", configType: "text" },
  { key: "embeddingModel", label: "向量模型", configType: "embedding" },
  { key: "storyImageModel", label: "AI生图", configType: "image" },
  { key: "storyAvatarMattingModel", label: "头像分离", configType: "image" },
  { key: "storyVoiceDesignModel", label: "语音设计", configType: "voice_design" },
  { key: "storyVoiceCloneModel", label: "语音克隆", configType: "voice_clone" },
  { key: "storyVoiceModel", label: "语音生成", configType: "voice" },
  { key: "storyAsrModel", label: "语音识别", configType: "voice" },
] as const;

const STORY_ORCHESTRATOR_PAYLOAD_OPTIONS = [
  { label: "精简版", value: "compact" as const },
  { label: "高级版", value: "advanced" as const },
] as const;

const STORY_PROMPT_CODES = [
  "story-orchestrator-compact",
  "story-orchestrator-advanced",
  // 极速 / 均衡档专用正文：与上面的 compact/advanced 一样属于同一 Agent 的不同写法，
  // 只有「模型调整 → 对应参数组」选到极速/均衡时才生效。漏登记会导致后端返回了也被前端过滤掉。
  "story-orchestrator-fast",
  "story-orchestrator-balanced",
  "story-speaker",
  "story-speaker-fast",
  "story-speaker-balanced",
  "story-memory",
  "story-chapter",
  "story-event-progress",
  "story-mini-game",
  "story-mini-game-speech",
  "story-mini-game-battle",
  "story-mini-game-fishing",
  "story-mini-game-werewolf",
  "story-mini-game-cultivation",
  "story-mini-game-mining",
  "story-mini-game-research-skill",
  "story-mini-game-alchemy",
  "story-mini-game-upgrade-equipment",
  "story-sell-item",
  "story-safety",
  "intent-analyzer",
  "task-progress-agent",
  "task-director-agent",
  "task-speaker-agent",
  "task-completion-agent",
] as const;

function stripRoleVoiceConfig(role: StoryRole): StoryRole {
  const cloned = JSON.parse(JSON.stringify(role || {})) as StoryRole & { voiceConfigId?: number | null };
  delete cloned.voiceConfigId;
  cloned.voiceMixVoices = (cloned.voiceMixVoices || []).map((item) => ({
    voiceId: String(item?.voiceId || ""),
    weight: Number.isFinite(Number(item?.weight)) ? Number(item.weight) : 0.7,
  }));
  return cloned;
}

function createToonflowStore() {
  const state = reactive({
    baseUrl: storageGet("toonflow.baseUrl", "http://127.0.0.1:60002"),
    token: storageGet("toonflow.token", ""),
    loginUsername: storageGet("toonflow.loginUsername", "admin"),
    loginPassword: storageGet("toonflow.loginPassword", "admin123"),
    notice: "",
    worldIntro: "",
    activeTab: "home" as AppTab,
    loading: false,
    timeWeatherMode: (storageGet("toonflow.timeWeatherMode", "tick") as "tick" | "narrative" | "realtime" | "manual"),
    timeOfDayLabel: "清晨",
    weatherLabel: "晴",
    userName: storageGet("toonflow.userName", ""),
    userId: Number(storageGet("toonflow.userId", "0")) || 0,
    accountAvatarPath: storageGet("toonflow.accountAvatarPath", ""),
    accountAvatarBgPath: storageGet("toonflow.accountAvatarBgPath", ""),
    accountAvatarSourcePath: storageGet("toonflow.accountAvatarSourcePath", ""),
    userAvatarPath: "",
    userAvatarBgPath: "",
    userAvatarSourcePath: "",
    userAvatarVideoPath: "",
    /** 动画第一帧静态图（由后端生成） */
    userAvatarFirstFramePath: "",
    /** 动画时长毫秒（由后端计算） */
    userAvatarDurationMs: 0,
    projects: [] as ProjectItem[],
    selectedProjectId: Number(storageGet("toonflow.selectedProjectId", "-1")) || -1,
    selectedProjectNameCache: storageGet("toonflow.selectedProjectNameCache", ""),
    worlds: [] as WorldItem[],
    /** ★ 2026-11-16 分模块加载态：各接口独立上屏，骨架屏按键显示（谁先回来谁先显示） */
    mainTabLoading: {
      user: false,
      projects: false,
      worlds: false,
      sessions: false,
    } as Record<"user" | "projects" | "worlds" | "sessions", boolean>,
    homeRecommendWorldId: Number(storageGet("toonflow.homeRecommendWorldId", "0")) || 0,
    hallKeyword: "",
    hallCategory: "all",
    createStep: 0 as 0 | 1,
    ...createEmptyWorldState(),
    npcRoles: [] as StoryRole[],
    voiceModels: [] as VoiceModelConfig[],
    voicePresetsCache: {} as Record<number, VoicePresetItem[]>,
    voiceLoading: false,
    settingsPanelLoading: false,
    settingsPanelLoaded: false,
    settingsTextConfigs: [] as ModelConfigItem[],
    settingsImageConfigs: [] as ModelConfigItem[],
    settingsVoiceDesignConfigs: [] as ModelConfigItem[],
    settingsVoiceCloneConfigs: [] as ModelConfigItem[],
    /** 向量模型配置（type=embedding） */
    settingsEmbeddingConfigs: [] as ModelConfigItem[],
    settingsVoiceConfigs: [] as VoiceModelConfig[],
    settingsAiModelMap: [] as AiModelMapItem[],
    /** 运行时配置（提示词配置页「模型调整」标签页用） */
    storyRuntimeSettings: {
      storyOrchestratorPayloadMode: "compact",
      storyMemoryPayloadMode: "compact",
      aiParamMode: "unset",
      usePublicContextSpeed: false,
      aiTemperature: null,
      aiTopP: null,
      aiReasoningEffort: null,
      aiMaxRetries: null,
      ctxSpeakerTurns: null,
      ctxSpeakerChars: null,
      ctxOtherRoleCount: null,
      ctxWorldBookBudget: null,
      speedTimeoutSeconds: null,
      speedChunkSize: null,
      speedChunkDelayMs: null,
      fastCtxSpeakerTurns: null,
      fastCtxSpeakerChars: null,
      fastCtxOtherRoleCount: null,
      fastCtxWorldBookBudget: null,
      fastSpeedTimeoutSeconds: null,
      fastSpeedChunkSize: null,
      fastSpeedChunkDelayMs: null,
    } as StoryRuntimeSettings,
    /** 模型组列表（设置页保存/切换用） */
    settingsModelGroups: [] as ModelGroupItem[],
    /** 当前应用的模型组 id（保存按钮默认覆盖对象） */
    settingsActiveModelGroupId: null as number | null,
    settingsTextModelList: {} as AiModelListMap,
    settingsTokenUsageLogs: [] as AiTokenUsageLogItem[],
    settingsTokenUsageStats: [] as AiTokenUsageStatsItem[],
    settingsTokenUsageLoading: false,
    storyPrompts: [] as PromptItem[],
    /** 插件运行时版本号：插件安装/卸载/启停后 +1，触发 ScenePlay 重载插件列表 */
    pluginRuntimeVersion: 0,
    aiGenerating: false,
    avatarProcessingTarget: "" as "" | "account" | "user" | "npc",
    avatarProcessingNpcIndex: null as number | null,
    avatarProcessingMessage: "",
    avatarProcessingFlags: {} as Record<string, boolean>,
    avatarProcessingMessages: {} as Record<string, string>,
    chapters: [] as ChapterItem[],
    selectedChapterId: null as number | null,
    chapterTitle: "",
    chapterContent: "",
    chapterEntryCondition: "",
    chapterCondition: "",
    chapterOpeningRole: "旁白",
    chapterOpeningLine: "",
    chapterBackground: "",
    chapterMusic: "",
    chapterMusicAutoPlay: true,
    chapterConditionVisible: true,
    chapterRuntimeOutlineAutoGenerate: true,
    chapterRuntimeOutlineText: "",
    sessions: [] as SessionItem[],
    sessionListError: "",
    currentSessionId: "",
    sessionViewMode: "live" as "live" | "playback",
    sessionPlaybackStartIndex: 0,
    sessionResumeLatestOnOpen: false,
    sessionHasMoreHistory: false as boolean, // 回放/历史模式下是否还有更早的消息可加载
    sessionHistoryLoading: false as boolean, // 加载更多历史中
    sessionStartupPriming: false,
    sessionOpening: false,
    sessionOpeningStage: "",
    sessionOpenError: "",
    sessionRuntimeStage: "",
    sessionEndDialog: null as string | null,
    sessionEndDialogDetail: "",
    sessionFailedAcknowledged: false,
    sessionFreeMode: false, // 最后一章完成后进入自由模式，继续编排
    sessionAwaitUserPending: false,
    sessionAwaitUserSessionId: "",
    sendPending: false,
    runtimeProcessingPending: false,
    // ★ 插嘴状态：用户点了插嘴按钮后为 true，随每次编排请求携带 interruptSpeech 参数，
    //   后端该轮编排强制安排用户发言；用户发言成功后清除。
    interruptSpeechPending: false,
    // ★ 深度回忆开关（会话级）：开启后角色发言会翻查更早的角色专属记忆。
    //   真值以会话 state.vars.speakerRecall 为准，切换会话时从目标会话重读，不能清成 false。
    speakerRecallEnabled: false,
    // 揭示流程进行中标志：waitForMessageReveal 期间为 true，防止 Watch 在 reveal 完成前提前触发
    runtimeRevealPending: false,
    sessionDetail: null as Loadable<SessionDetail>,
    messages: [] as MessageItem[],
    quickInput: "",
    sendText: "",
    debugMode: false,
    debugSessionTitle: "",
    debugWorldName: "",
    debugWorldGlobalBackground: "",
    debugChapterId: null as number | null,
    debugChapterTitle: "",
    debugRuntimeState: {} as Record<string, unknown>,
    debugLatestPlan: null as DebugNarrativePlan | null,
    // ★ 阶段2 debug:本轮编排激活的世界书条目，由 /game/storyInfo 返回，面板展示用
    activatedWorldBook: [] as { title: string; category: string; constant: boolean; content: string; sticky?: number }[],
    // ★ #打开商城 等命令回包的商城数据，由 appendStreamedMessage 写入，ScenePlay 商城面板展示
    shopPanel: null as null | {
      categories: Array<{ key: string; label: string; sampleItems?: string[] }>;
      items: Array<{ category: string; name: string; price: number; desc?: string }>;
      narration: string;
      source: string;
    },
    debugStatePreview: "{}",
    debugEndDialog: null as string | null,
    debugEndDialogDetail: "",
    debugRevisitConversationId: "",
    debugRevisitSnapshots: [] as DebugRevisitSnapshot[],
    debugLoading: false,
    debugLoadingStage: "",
    messageReactions: safeJsonParse(storageGet("toonflow.messageReactions", "{}"), {} as Record<string, string>),
    // 小游戏模式语音等待：记录上一句台词落库时间戳，用于等待语音播放完成后再继续编排
    miniGameVoiceWaitEnd: 0 as number,
    // 小游戏模式最小语音等待时间（秒），从后端 storyInfo 获取，默认3秒
    miniGameAudioProxyMinSec: 3 as number,
    // 正式会话"继续编排"按钮显示控制：
    // - sessionLastOrchestrationExceptionlDetectedAt: 最后一次检测到编排异常的时间戳
    // - sessionContinueNarrativeClickedAt: 用户点击"继续编排"按钮的时间戳
    // - sessionOrchestrationException: 编排异常标志（检测到重试消息时设为 true）
    // 按钮显示条件：(isStalled && sessionContinueNarrativeClickedAt < sessionLastOrchestrationExceptionlDetectedAt) || sessionOrchestrationException
    sessionLastOrchestrationExceptionlDetectedAt: 0 as number,
    sessionLastStallDetectedAt: 0 as number,
    sessionContinueNarrativeClickedAt: 0 as number,
    sessionOrchestrationException: false as boolean,
    // ★ 事件链 v2：事件状态面板
    //   - eventPanelOpen: 面板是否展开（点击顶部【事件】按钮切换）
    //   - eventPanelTab: 当前选中的 tab（事件 / 章节 / 编排 / 记忆）
    //   - 四块面板数据由 storyInfo 顺带刷新，不新增独立轮询
    eventPanelOpen: false as boolean,
    eventPanelTab: "event" as "event" | "chapter" | "orchestration" | "memory",
    eventChainPanel: null as EventChainPanelState | null,
    chapterJudgePanel: null as ChapterJudgePanelState | null,
    orchestrationPanel: null as OrchestrationPanelState | null,
    memoryPanel: null as MemoryPanelState | null,
  });
  let runtimeRetryTask: RuntimeRetryTask | null = null;
  let runtimeRetrySeed = 0;
  let runtimeRetrying = false;
  let refreshSessionListPromise: Promise<SessionItem[]> | null = null;
  // 正式游玩链的"继续编排"必须做单飞控制。
  // 这里如果用 Promise.resolve() 反复链式 then，会把多次触发排成串行队列，
  // 结果就是同一轮恢复里连续打出两个 /game/orchestration。
  let continueSessionNarrativePromise: Promise<boolean> | null = null;
  let continueDebugNarrativePromise: Promise<boolean> | null = null;
  let pendingSessionOrchestrationPrefetch: PendingSessionOrchestrationPrefetch | null = null;
  // 每次点击插嘴递增一次。用于区分"发送前已有的插嘴标记"与"本轮处理期间新点的插嘴"，
  // 避免 sendMessage 结束时把处理中途新点的插嘴误清掉。
  let interruptSpeechClickSeq = 0;
  /**
   * 编排检测器：每 n 秒检查一次编排状态，发现停摆时自动恢复。
   *
   * 检测项：
   * - 最新编排结果（pendingPlan / pendingNarrativePlan）
   * - 编排是否被消费（pendingPlan 已应用）
   * - 是否在请求编排中（runtimeProcessingPending）
   * - 是否处于用户输入回合（canPlayerSpeak）
   * - 是否处于停摆中（无请求、无编排、无用户回合） 不包括接口报错且已经在界面提示了 重试。
   *
   * 停摆恢复：
   * - 检测到停摆时，立即触发 scheduleContinueSessionNarrative()
   */
  let orchestrationCheckerTimer: ReturnType<typeof setInterval> | null = null;
  let orchestrationCheckerLastState: {
    isUserTurn: boolean;
    isStalled: boolean;
    prefetchResolvedRole: string | null;
    prefetchConsumed: boolean;
  } | null = null;
  /**
   * 跟踪预编排 promise 的解析结果，用于检测器打印"最新的编排结果"。
   * - resolvedRole: 预编排返回的 role（如果是预编排且已解析）
   * - consumed: 该预编排是否已被消费（await 过）
   */
  let lastPrefetchSnapshot: {
    role: string | null;
    roleType: string | null;
    motive: string | null;
    consumed: boolean;
  } | null = null;

  function startOrchestrationChecker() {
    if (orchestrationCheckerTimer !== null) return;
    orchestrationCheckerTimer = setInterval(() => {
      runOrchestrationChecker();
    }, 5000);
    WebDebugLogUtil.log("[orchestrateSessionChecker] 编排检测器已启动");
  }

  function stopOrchestrationChecker() {
    if (orchestrationCheckerTimer !== null) {
      clearInterval(orchestrationCheckerTimer);
      orchestrationCheckerTimer = null;
      WebDebugLogUtil.log("[orchestrateSessionChecker] 编排检测器已停止");
    }
  }

  function runOrchestrationChecker() {
    if (!state.currentSessionId) return;
    if (state.runtimeProcessingPending) return; // 编排进行中，跳过

    // ★ 检测到会话已失败或章节已完结（除非已进入自由模式），决定是否继续编排
    const sessionStatus = state.sessionDetail?.status || "";
    const isFreeMode = state.sessionFreeMode;
    if (sessionStatus === "failed") {
      WebDebugLogUtil.log("[orchestrateSessionChecker] 会话已失败，停止轮询", { sessionStatus });
      return;
    }
    if (sessionStatus === "chapter_completed" && !isFreeMode) {
      WebDebugLogUtil.log("[orchestrateSessionChecker] 章节已完结但未进入自由模式，停止轮询", { sessionStatus, isFreeMode });
      return;
    }

    const latest = conversationMessages().slice(-1)[0] || null;
    const latestStatus = latest ? runtimeMessageStatus(latest) : null;
    const canPlayerSpeakNow = sessionCanPlayerSpeak();
    const pendingPrefetch = pendingSessionOrchestrationPrefetch;
    const revealPending = state.runtimeRevealPending;

    const isUserTurn = canPlayerSpeakNow || latestStatus === "waiting_player";
    const isProcessing = state.runtimeProcessingPending;

    // ★ 判定编排流程是否"应该消费预编排但没消费"
    // 应消费条件：
    // 1. 不是用户回合（NPC 该说话）
    // 2. 没在请求编排中
    // 3. 预编排存在（promise 在飞或已就绪）
    // 4. 预编排已解析出结果（lastPrefetchSnapshot 存在）
    // 5. 预编排未被消费
    // 6. 揭示流程未在进行（reveal 完成才消费）
    // 7. 最新消息状态不是 streaming/generated（台词还没准备好，不能消费）
    // 8. 静音模式提示：`runtimeMessageStatus='waiting_next'` 且非 reveal 中 = 静音模式等待结束，可以消费
    const isMessageReadyForConsumption =
      latestStatus !== "streaming"
      && latestStatus !== "generated"
      && latestStatus !== "revealing"
      && !revealPending;
    // ★ 只在"有未消费的预编排"时才自动恢复，其他情况让用户手动点击"继续编排"
    // isStalled = 有预编排 + 已解析 + 未消费 + 消息就绪 + 非用户回合
    const isStalled =
      !!pendingPrefetch
      && !!lastPrefetchSnapshot
      && !lastPrefetchSnapshot.consumed
      && isMessageReadyForConsumption
      && !isUserTurn;

    const isOrchestrationException =
      !!latest
      && isRuntimeRetryMessage(latest);

    // ★ 当预编排已被清空但快照还在，标记为已消费
    if (!pendingPrefetch && lastPrefetchSnapshot && !lastPrefetchSnapshot.consumed) {
      lastPrefetchSnapshot = { ...lastPrefetchSnapshot, consumed: true };
    }

    // ★ 1) 最新的编排结果
    WebDebugLogUtil.log("[orchestrateSessionChecker] 最新的编排结果：", {
      hasPrefetch: !!pendingPrefetch,
      prefetchTriggerId: pendingPrefetch?.triggerMessageId,
      prefetchRole: lastPrefetchSnapshot?.role,
      prefetchRoleType: lastPrefetchSnapshot?.roleType,
      prefetchMotive: lastPrefetchSnapshot?.motive,
    });
    // ★ 2) 这个编排是否被消费了
    WebDebugLogUtil.log("[orchestrateSessionChecker] 这个编排是否被消费了：", {
      consumed: lastPrefetchSnapshot?.consumed || false,
      pendingPrefetchExists: !!pendingPrefetch,
    });
    WebDebugLogUtil.log("[orchestrateSessionChecker] 最新消息状态：", {
      latestStatus,
      latestRole: latest?.role,
      latestId: latest?.id,
    });
    WebDebugLogUtil.log("[orchestrateSessionChecker] 是否在请求编排中：", { isProcessing });
    WebDebugLogUtil.log("[orchestrateSessionChecker] 是否处于用户输入回合：", { isUserTurn, canPlayerSpeakNow });
    WebDebugLogUtil.log("[orchestrateSessionChecker] 是否处于停摆中，没有预编排、没有请求、也不是用户回合：", { isStalled });

    // 状态发生变化时打印
    const curPrefetchKey = lastPrefetchSnapshot
      ? `${lastPrefetchSnapshot.role || "none"}#${lastPrefetchSnapshot.consumed}`
      : "none";
    const lastPrefetchKey = orchestrationCheckerLastState
      ? `${orchestrationCheckerLastState.prefetchResolvedRole || "none"}#${orchestrationCheckerLastState.prefetchConsumed}`
      : null;
    if (
      orchestrationCheckerLastState === null
      || orchestrationCheckerLastState.isUserTurn !== isUserTurn
      || orchestrationCheckerLastState.isStalled !== isStalled
      || lastPrefetchKey !== curPrefetchKey
    ) {
      WebDebugLogUtil.log("[orchestrateSessionChecker] 状态变化：", {
        from: orchestrationCheckerLastState,
        to: {
          isUserTurn,
          isProcessing,
          isStalled,
          prefetchResolvedRole: lastPrefetchSnapshot?.role,
          prefetchConsumed: lastPrefetchSnapshot?.consumed,
        },
      });
    }
    orchestrationCheckerLastState = {
      isUserTurn,
      isStalled,
      prefetchResolvedRole: lastPrefetchSnapshot?.role || null,
      prefetchConsumed: lastPrefetchSnapshot?.consumed || false,
    };

    // 停摆.需要消费预编排,立即消费编排
    if (isStalled) {
      state.sessionLastStallDetectedAt = Date.now();
      WebDebugLogUtil.log("[orchestrateSessionChecker] ⚠️ 检测到停摆，需要消费预编排，立即消费编排");
      void scheduleContinueSessionNarrative();
    }
    // 编排异常（重试消息）时也显示"继续编排"按钮
    if (isOrchestrationException) {
      state.sessionLastOrchestrationExceptionlDetectedAt = Date.now();
      state.sessionOrchestrationException = true;
      WebDebugLogUtil.log("[orchestrateSessionChecker] ⚠️ 检测到停摆，检测到编排异常（重试消息），包括用户不可输入和且无编排，显示继续编排按钮");
    }
  }

  const latestSessionByWorldPromise = new Map<number, Promise<SessionItem | null>>();

  const api = new ToonflowApi(() => ({ baseUrl: state.baseUrl, token: state.token }));
  let debugMessageSeed = Date.now();

  function nextDebugMessageId() {
    debugMessageSeed += 1;
    return debugMessageSeed;
  }

  function loadAllDebugRevisitStorage() {
    return safeJsonParse<Record<string, DebugRevisitSnapshot[]>>(
      storageGet(DEBUG_REVISIT_STORAGE_KEY, "{}"),
      {},
    );
  }

  function persistAllDebugRevisitStorage(input: Record<string, DebugRevisitSnapshot[]>) {
    const raw = JSON.stringify(input);
    if (storageSet(DEBUG_REVISIT_STORAGE_KEY, raw)) {
      return;
    }
    // 调试回溯快照过大时，优先裁剪旧快照，避免把运行态 trace 的 localStorage 一起挤爆。
    const trimmedEntries = Object.entries(input)
      .map(([conversationId, snapshots]) => {
        const normalized = Array.isArray(snapshots) ? [...snapshots] : [];
        normalized.sort((left, right) => Number(left.capturedAt || 0) - Number(right.capturedAt || 0));
        return [conversationId, normalized.slice(-6)] as const;
      })
      .sort((left, right) => {
        const leftLast = Number(left[1][left[1].length - 1]?.capturedAt || 0);
        const rightLast = Number(right[1][right[1].length - 1]?.capturedAt || 0);
        return leftLast - rightLast;
      })
      .slice(-10);
    const trimmedPayload = Object.fromEntries(trimmedEntries);
    storageSet(DEBUG_REVISIT_STORAGE_KEY, JSON.stringify(trimmedPayload));
  }

  /**
   * 后台刷新正式会话 storyInfo，并把异常限定在日志里。
   *
   * 用途：
   * - 当编排已经明确交还用户输入时，不能再因为 storyInfo 慢一拍或报错而继续锁住输入框；
   * - 因此这里提供一个后台刷新兜底，让"交还用户输入"和"同步服务端权威状态"解耦。
   */
  function refreshSessionStoryInfoInBackground(reason: string) {
    void refreshSessionStoryInfo().catch((error) => {
      console.warn("[toonflow:web] 后台刷新 storyInfo 失败", {
        reason,
        error,
      });
    });
  }

  function loadDebugRevisitSnapshots(conversationId: string) {
    const key = String(conversationId || "").trim();
    if (!key) return [] as DebugRevisitSnapshot[];
    const stored = loadAllDebugRevisitStorage()[key];
    if (!Array.isArray(stored)) return [] as DebugRevisitSnapshot[];
    return stored
      .map((item) => ({
        conversationId: key,
        messageId: Number(item?.messageId || 0),
        messageCount: Math.max(0, Number(item?.messageCount || 0)),
        chapterId: Number.isFinite(Number(item?.chapterId)) ? Number(item?.chapterId) : null,
        chapterTitle: String(item?.chapterTitle || "").trim(),
        endDialog: String(item?.endDialog || "").trim() || null,
        endDialogDetail: String(item?.endDialogDetail || "").trim(),
        capturedAt: Number(item?.capturedAt || 0),
        state: cloneDebugSnapshotState(item?.state || {}) as Record<string, unknown>,
        messages: Array.isArray(item?.messages)
          ? cloneDebugSnapshotState(item.messages).filter((message): message is MessageItem =>
            Boolean(message && typeof message === "object" && !Array.isArray(message)))
          : [],
      }))
      .filter((item) => item.messageId > 0 && item.messages.length > 0 && item.conversationId)
      .sort((left, right) => Number(left.capturedAt || 0) - Number(right.capturedAt || 0));
  }

  function persistDebugRevisitSnapshots(conversationId: string, snapshots: DebugRevisitSnapshot[]) {
    const key = String(conversationId || "").trim();
    if (!key) return;
    const next = loadAllDebugRevisitStorage();
    if (!snapshots.length) {
      delete next[key];
    } else {
    next[key] = snapshots.map((item) => ({
        ...item,
        conversationId: key,
        state: cloneDebugSnapshotState(item.state || {}) as Record<string, unknown>,
        messages: cloneDebugSnapshotState(item.messages || []),
      }));
    }
    persistAllDebugRevisitStorage(next);
  }

  function syncDebugRevisitSnapshotsFromStorage() {
    if (!state.debugMode) {
      state.debugRevisitConversationId = "";
      state.debugRevisitSnapshots = [];
      return;
    }
    const conversationId = runtimeConversationId();
    state.debugRevisitConversationId = conversationId;
    state.debugRevisitSnapshots = loadDebugRevisitSnapshots(conversationId);
  }

  function clearDebugRevisitSnapshots() {
    if (state.debugRevisitConversationId) {
      persistDebugRevisitSnapshots(state.debugRevisitConversationId, []);
    }
    state.debugRevisitConversationId = "";
    state.debugRevisitSnapshots = [];
  }

  function normalizeDebugIncomingMessages(messages: MessageItem[], existingMessages: MessageItem[] = []) {
    const usedIds = new Set<number>(
      existingMessages
        .map((item) => Number(item.id || 0))
        .filter((id) => Number.isFinite(id) && id > 0),
    );
    const existingStableCount = existingMessages.length;
    return messages.map((message, index) => {
      const next = cloneDebugSnapshotState(message);
      let messageId = Number(next?.id || 0);
      if (!Number.isFinite(messageId) || messageId <= 0 || usedIds.has(messageId)) {
        messageId = nextDebugMessageId();
      }
      usedIds.add(messageId);
      const nextRevisitData = (() => {
        const raw = next?.revisitData;
        if (raw && typeof raw === "object" && !Array.isArray(raw)) {
          return raw;
        }
        return {
          messageCount: existingStableCount + index + 1,
        };
      })();
      return {
        ...next,
        id: messageId,
        createTime: Number(next?.createTime || 0) || Date.now(),
        revisitData: nextRevisitData,
      } as MessageItem;
    });
  }

  function recordDebugRevisitSnapshot(message: MessageItem | null | undefined) {
    if (!state.debugMode || !message) return;
    const messageId = Number(message.id || 0);
    if (!Number.isFinite(messageId) || messageId <= 0) return;
    syncDebugRevisitSnapshotsFromStorage();
    const conversationId = state.debugRevisitConversationId || runtimeConversationId();
    if (!conversationId) return;
    const snapshotMessages = normalizeDebugIncomingMessages(
      stripRuntimeRetryMessages(state.messages)
        .filter((item) => !isStreamingRuntimeMessage(item))
        .map((item) => cloneDebugSnapshotState(item)),
    );
    const nextSnapshot: DebugRevisitSnapshot = {
      conversationId,
      messageId,
      messageCount: snapshotMessages.length,
      chapterId: typeof state.debugChapterId === "number" ? state.debugChapterId : null,
      chapterTitle: String(state.debugChapterTitle || "").trim(),
      endDialog: state.debugEndDialog || null,
      endDialogDetail: String(state.debugEndDialogDetail || "").trim(),
      capturedAt: Date.now(),
      state: cloneDebugSnapshotState(state.debugRuntimeState || {}) as Record<string, unknown>,
      messages: snapshotMessages,
    };
    const nextSnapshots = [
      ...state.debugRevisitSnapshots.filter((item) => Number(item.messageId || 0) !== messageId),
      nextSnapshot,
    ]
      .sort((left, right) => Number(left.capturedAt || 0) - Number(right.capturedAt || 0));
    state.debugRevisitConversationId = conversationId;
    state.debugRevisitSnapshots = nextSnapshots;
    persistDebugRevisitSnapshots(conversationId, nextSnapshots);
  }

  function canRevisitDebugMessage(message: MessageItem | null | undefined) {
    if (!state.debugMode || !message || isRuntimeRetryMessage(message) || isStreamingRuntimeMessage(message)) return false;
    const messageId = Number(message.id || 0);
    return Number.isFinite(messageId) && messageId > 0;
  }

  function canRevisitSessionMessage(message: MessageItem | null | undefined) {
    if (state.debugMode || state.sessionViewMode === "playback" || !state.currentSessionId || !message) return false;
    if (isRuntimeRetryMessage(message) || isStreamingRuntimeMessage(message)) return false;
    const messageId = Number(message.id || 0);
    return Number.isFinite(messageId) && messageId > 0;
  }

  async function revisitDebugMessage(messageId: number) {
    if (!state.debugMode) {
      throw new Error("当前不是章节调试模式");
    }
    const debugRuntimeKey = String(state.debugRuntimeState?.["debugRuntimeKey"] || "").trim();
    if (!debugRuntimeKey) {
      throw new Error("当前调试环境缺少回溯标识");
    }
    const stableMessages = stripRuntimeRetryMessages(state.messages).filter((item) => !isStreamingRuntimeMessage(item));
    const targetMessage = stableMessages.find((item) => Number(item.id || 0) === Number(messageId || 0));
    if (!targetMessage) {
      throw new Error("没有找到这句台词的回溯位置");
    }
    const revisitData = targetMessage.revisitData as Record<string, unknown> | null | undefined;
    const targetIndex = stableMessages.findIndex((item) => Number(item.id || 0) === Number(messageId || 0));
    const messageCount = Number(revisitData?.messageCount || 0) || (targetIndex >= 0 ? targetIndex + 1 : 0);
    if (!Number.isFinite(messageCount) || messageCount <= 0) {
      throw new Error("当前台词缺少回溯锚点");
    }
    const revisitResult = await api.debugRevisitMessage(debugRuntimeKey, messageCount);
    const backendMessages = normalizeDebugIncomingMessages(
      cloneDebugSnapshotState(Array.isArray(revisitResult?.messages) ? revisitResult.messages : []),
    );
    if (!backendMessages.length) {
      throw new Error("后端未返回可恢复的调试消息");
    }
    state.debugRuntimeState = cloneDebugSnapshotState(revisitResult?.state || {}) as Record<string, unknown>;
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
    state.debugLatestPlan = null;
    if (typeof revisitResult?.chapterId === "number" && revisitResult.chapterId > 0) {
      state.debugChapterId = revisitResult.chapterId;
    }
    state.debugEndDialog = null;
    state.debugEndDialogDetail = "";
    state.messages = backendMessages;
    await refreshDebugStoryInfo(state.chapters.find((item) => item.id === state.debugChapterId) || null);
    state.notice = "已回溯到这句台词，可继续调试编排";
    state.runtimeProcessingPending = false;
    state.sessionRuntimeStage = "";
    // 回溯成功后，如果当前并没有轮到用户发言，说明这句台词之后还存在应继续推进的编排。
    // 这里直接续跑一轮，避免只恢复到开场白后卡住。
    if (!state.debugEndDialog && !debugCanPlayerSpeakFromState()) {
      state.sessionRuntimeStage = "回溯后继续编排";
      try {
        await continueDebugNarrative();
      } finally {
        if (state.sessionRuntimeStage === "回溯后继续编排") {
          state.sessionRuntimeStage = "";
        }
      }
    }
  }

  async function revisitSessionMessage(messageId: number) {
    if (!state.currentSessionId) {
      throw new Error("当前没有可回溯的会话");
    }
    const result = await api.revisitMessage(state.currentSessionId, messageId);
    // ★ 复用 openSession 的流式路径：先拉 meta 渲染骨架，再流式拉 messages。
    //   之前用 refreshCurrentSession 只取 meta，导致 messages 为空 → ScenePlay
    //   永远显示"正在等待首句内容..."。
    // openSession 内部已经会调 scheduleSessionNarrativeIfSystemTurn，
    // 这里不需要重复触发。
    await openSession(state.currentSessionId);
    // ★ 回溯到用户消息时，把原内容回填到输入框，方便用户直接修改/重发
    const revisitedRoleType = String((result as any)?.revisitedRoleType || "").trim();
    const revisitedContent = String((result as any)?.revisitedContent || "");
    if (revisitedRoleType === "player" && revisitedContent) {
      state.sendText = revisitedContent;
      state.notice = "已回溯到这句话之前，原内容已填入输入框";
    } else {
      state.notice = "已回溯到这句台词，可继续编排";
    }
  }

  async function requestSessionList(worldId?: number): Promise<SessionItem[]> {
    try {
      const rows = await api.listSession(undefined, worldId);
      state.sessionListError = "";
      return rows;
    } catch (error) {
      state.sessionListError = asUiErrorMessage(error);
      throw error;
    }
  }

  async function fetchLatestSessionForWorld(worldId: number): Promise<SessionItem | null> {
    const targetWorldId = Number(worldId || 0);
    if (!Number.isFinite(targetWorldId) || targetWorldId <= 0) return null;
    const cached = latestSessionByWorldPromise.get(targetWorldId);
    if (cached) {
      return cached;
    }
    const task = requestSessionList(targetWorldId)
      .then((rows) => {
        const [latest] = dedupeSessionsByWorld(rows || []);
        return (latest as SessionItem | undefined) || null;
      })
      .catch(() => null)
      .finally(() => {
        latestSessionByWorldPromise.delete(targetWorldId);
      });
    latestSessionByWorldPromise.set(targetWorldId, task);
    return task;
  }

  async function refreshSessionListState() {
    if (refreshSessionListPromise) {
      const sessions = await refreshSessionListPromise;
      state.sessions = dedupeSessionsByWorld(sessions || []);
      return;
    }
    // Avoid firing duplicated /game/listSession requests when multiple flows
    // (session open, autosave, continue, reload) refresh the same sidebar state.
    refreshSessionListPromise = requestSessionList(undefined)
      .catch(() => state.sessions)
      .finally(() => {
        refreshSessionListPromise = null;
      });
    const sessions = await refreshSessionListPromise;
    state.sessions = dedupeSessionsByWorld(sessions || []);
  }

  function scheduleContinueSessionNarrative() {
    if (continueSessionNarrativePromise) {
      return continueSessionNarrativePromise;
    }
    continueSessionNarrativePromise = (async () => {
      return continueSessionNarrative();
    })().finally(() => {
      continueSessionNarrativePromise = null;
    });
    return continueSessionNarrativePromise;
  }

  /**
   * 清理正式游玩链里"上一句台词播报期间预取的下一轮编排"。
   *
   * 用途：
   * - 切换会话、用户发言、重开故事时，旧的预取结果已经不可信；
   * - 这里统一清空，避免把上一轮的 plan 错喂到当前会话。
   */
  function clearPendingSessionOrchestrationPrefetch() {
    if (pendingSessionOrchestrationPrefetch) {
      // 标记为已消费（让检测器知道编排结果已被消费/丢弃）
      lastPrefetchSnapshot = lastPrefetchSnapshot
        ? { ...lastPrefetchSnapshot, consumed: true }
        : null;
    }
    pendingSessionOrchestrationPrefetch = null;
  }

  /**
   * 判断当前最后一条正式台词是否仍需要继续预取下一轮编排。
   *
   * 用途：
   * - `/game/streamlines` 结束后，服务端 `storyInfo.turnState` 可能会慢一拍才切到用户回合；
   * - 这时如果只看旧的 `turnState.canPlayerSpeak`，前端会把已经在等待用户回应的句子误判成"系统还要继续说"；
   * - 这里同时结合本地 awaitUser 兜底和最后一条消息状态，避免把已进入用户回合的句子继续拿去预取下一轮 `/game/orchestration`。
   */
  function shouldPrefetchNextSessionOrchestration(latestMessage: MessageItem | null): boolean {
    if (!latestMessage || isRuntimeRetryMessage(latestMessage) || isStreamingRuntimeMessage(latestMessage)) {
      return false;
    }
    const latestRoleType = String(latestMessage.roleType || "").trim().toLowerCase();
    if (!latestRoleType || latestRoleType === "player") {
      return false;
    }
    const latestStatus = runtimeMessageStatus(latestMessage);
    if (latestStatus === "waiting_player") {
      return false;
    }
    return !sessionCanPlayerSpeak();
  }

  /**
   * 在当前台词已经生成完成后，后台预取下一轮 `/game/orchestration`。
   *
   * 用途：
   * - 恢复"语音播放中就开始准备下一轮编排"的节奏；
   * - 但只做预取，不在这里直接改 UI 或改回合状态。
   */
  function prefetchNextSessionOrchestration(triggerMessageId: number) {
    WebDebugLogUtil.log("[voice时序] prefetchNextSessionOrchestration 触发", {
      triggerMessageId,
      timestamp: Date.now(),
    });
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId || !Number.isFinite(Number(triggerMessageId)) || Number(triggerMessageId) <= 0) {
      return;
    }
    // 正式首开阶段会按"开场白 -> 首章编排"顺序显式串起两步。
    // 这段期间如果再后台预取一次编排，就会和 startFromWorld 的首章编排撞成双请求。
    if (state.sessionStartupPriming) {
      clearPendingSessionOrchestrationPrefetch();
      return;
    }
    const turnState = runtimeTurnStateRecord();
    if (turnState["canPlayerSpeak"] !== false) {
      clearPendingSessionOrchestrationPrefetch();
      return;
    }
    if (
      pendingSessionOrchestrationPrefetch
      && pendingSessionOrchestrationPrefetch.sessionId === sessionId
      && pendingSessionOrchestrationPrefetch.triggerMessageId === Number(triggerMessageId)
    ) {
      return;
    }
    const interruptSpeech = state.interruptSpeechPending;
    const promise = api.orchestrateSession(sessionId, { interruptSpeech });
    WebDebugLogUtil.log("[orchestrateSession] promise", promise);
    // 异步打印结果，同时记录到 lastPrefetchSnapshot 供检测器读取
    promise.then(data => {
      WebDebugLogUtil.log("[orchestrateSession] resolved result data", data);
      const planRole = (data as any)?.role
        || (data as any)?.plan?.role
        || null;
      const planRoleType = (data as any)?.roleType
        || (data as any)?.plan?.roleType
        || null;
      const planMotive = (data as any)?.motive
        || (data as any)?.plan?.motive
        || null;
      lastPrefetchSnapshot = {
        role: planRole ? String(planRole) : null,
        roleType: planRoleType ? String(planRoleType) : null,
        motive: planMotive ? String(planMotive) : null,
        consumed: false,
      };
    }).catch(() => {
      // 预编排失败时清空快照，避免误判
      lastPrefetchSnapshot = null;
    });
    pendingSessionOrchestrationPrefetch = {
      sessionId,
      triggerMessageId: Number(triggerMessageId),
      interruptSpeech,
      promise,
    };
  }

  /**
   * 正式会话恢复后按运行态决定是否继续自动编排。
   *
   * 用途：
   * - 二次进入或回溯后，如果当前仍不是用户回合，就继续 `/orchestration -> /streamlines`；
   * - 不能只在"消息为空"时推进，因为已有旁白但等待下一句生成也是常态。
   */
  function scheduleSessionNarrativeIfSystemTurn() {
    if (!state.currentSessionId || state.sessionViewMode === "playback") return;
    if (state.runtimeProcessingPending || state.sessionStartupPriming) return;
    // ★ 会话已失败或章节已完结（除非已进入自由模式），不再主动请求编排
    const sessionStatus = state.sessionDetail?.status || "";
    const isFreeMode = state.sessionFreeMode;
    if (sessionStatus === "failed" || (sessionStatus === "chapter_completed" && !isFreeMode)) {
      WebDebugLogUtil.log("[orchestrateSession] scheduleSessionNarrativeIfSystemTurn 会话已失败/完结，不编排", { sessionStatus, isFreeMode });
      return;
    }
    const canPlayerSpeakNow = runtimeTurnStateRecord()["canPlayerSpeak"] !== false;
    const hasStreamingMessage = conversationMessages().some((item) => runtimeMessageStatus(item) === "streaming");
    if (!canPlayerSpeakNow && !hasStreamingMessage) {
      void scheduleContinueSessionNarrative();
    }
  }

  /**
   * 把后端"最小编排返回"规范成统一的前端编排结果。
   *
   * 用途：
   * - `/game/orchestration` 现在可能只返回顶层 `role/motive`；
   * - 正式链和调试链后续仍然统一消费 `result.plan`，因此这里负责做一次包装。
   */
  function normalizeSessionOrchestrationResult(result: SessionOrchestrationResult): SessionOrchestrationResult {
    const raw = result as unknown as Record<string, unknown>;

    // 如果有 plan，直接返回
    if (result.plan) {
      return result;
    }

    // 检查 result 本身有没有 role/roleType/motive（即使是空字符串）
    const hasTopLevelRoleMotive =
      raw.role !== undefined ||
      raw.roleType !== undefined ||
      raw.motive !== undefined;

    // 如果顶层有这些字段，包装成 plan
    if (hasTopLevelRoleMotive) {
      const role = String(raw.role || "").trim();
      const roleType = String(raw.roleType || "").trim() || "narrator";
      const motive = String(raw.motive || "").trim();
      // 当 roleType 为 player 时，必须设置 awaitUser: true，确保玩家回合正确生效
      const normalizedRoleType = roleType.toLowerCase();
      const awaitUser = Boolean(raw.awaitUser) || normalizedRoleType === "player";

      // 如果顶层字段都空，但 result.plan 不存在，看看能不能从 expectedRole 等推断
      if (!role && !motive && result.expectedRole) {
        return {
          ...result,
          plan: {
            role: result.expectedRole,
            roleType: result.expectedRoleType || "player",
            motive: "等待用户输入",
            awaitUser: true,
          },
        };
      }

      return {
        ...result,
        plan: {
          role,
          roleType,
          motive,
          awaitUser,
        },
      };
    }

    // 兜底：如果有 expectedRole，就用它构造一个 plan
    if (result.expectedRole) {
      return {
        ...result,
        plan: {
          role: result.expectedRole,
          roleType: result.expectedRoleType || "player",
          motive: "等待用户输入",
          awaitUser: true,
        },
      };
    }

    return result;
  }

  /**
   * 读取当前会话可用的编排结果；优先消费已预取结果，避免语音播完后再白等一轮。
   *
   * 用途：
   * - 只有当前最新台词对应的预取结果才允许复用；
   * - 一旦用户中途发言或会话切换，就强制回退到实时请求；
   * - 统一兼容后端只返回顶层 `role/motive` 的最小响应。
   */
  async function resolveSessionOrchestration(triggerMessageId: number): Promise<SessionOrchestrationResult> {
    const sessionId = String(state.currentSessionId || "").trim();
    const pending = pendingSessionOrchestrationPrefetch;
    let result: SessionOrchestrationResult;
    // 优先消费预取编排：只要是同一个会话的预取就消费
    if (pending && pending.sessionId === sessionId && pending.interruptSpeech === state.interruptSpeechPending) {
      WebDebugLogUtil.log("[orchestrateSession] 消费预取编排", {
        prefetchTriggerId: pending.triggerMessageId,
        currentTriggerId: Number(triggerMessageId),
      });
      clearPendingSessionOrchestrationPrefetch();
      try {
        result = await pending.promise;
      } catch (err) {
        // 预取返回 HTTP 500 → 转成 OrchestrationError，走编排失败重试分支
        if (err instanceof OrchestrationApiError) {
          throw new OrchestrationError(err.orchestrationError);
        }
        throw err;
      }
      WebDebugLogUtil.log("[orchestrateSession] pending.promise result", result);
      // 插嘴可能发生在上面 await 旧预取之后；此时旧结果已不能代表当前请求意图。
      if (pending.interruptSpeech !== state.interruptSpeechPending) {
        WebDebugLogUtil.log("[orchestrateSession] 丢弃插嘴状态变化前的预取结果");
        try {
          result = await api.orchestrateSession(sessionId, { interruptSpeech: state.interruptSpeechPending });
        } catch (err) {
          if (err instanceof OrchestrationApiError) {
            throw new OrchestrationError(err.orchestrationError);
          }
          throw err;
        }
      }
    } else {
      clearPendingSessionOrchestrationPrefetch();
      try {
        result = await api.orchestrateSession(sessionId, { interruptSpeech: state.interruptSpeechPending });
      } catch (err) {
        if (err instanceof OrchestrationApiError) {
          throw new OrchestrationError(err.orchestrationError);
        }
        throw err;
      }
      WebDebugLogUtil.log("[orchestrateSession] result", result);
    }
    WebDebugLogUtil.log("[orchestrateSession] resolveSessionOrchestration result", result);
    const normalized = normalizeSessionOrchestrationResult(result);
    // ★ 中间 Agent 异常提示（事件进度 / 编排阶段意图分析 / 章节判定 / 编排师）。
    //   后端只有在用户没勾「中间 agent 异常静默」时才会带上这些提示。
    const agentWarnings = Array.isArray(normalized.agentWarnings) ? normalized.agentWarnings.filter(Boolean) : [];
    if (agentWarnings.length) {
      state.notice = agentWarnings.join("；");
    }
    return normalized;
  }

  /**
   * 小游戏编排专用接口：调用 /game/orchestration/minigame 获取下一个 plan。
   * 返回完整 plan（含 eventType、presetContent 等），不走 buildMinimalOrchestrationResponse 的裁剪。
   */
  async function resolveMinigameOrchestration(): Promise<SessionOrchestrationResult> {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) {
      throw new Error("当前没有活跃会话");
    }
    let result: SessionOrchestrationResult;
    try {
      result = await api.orchestrateMinigameSession(sessionId);
    } catch (err) {
      if (err instanceof OrchestrationApiError) {
        throw new OrchestrationError(err.orchestrationError);
      }
      throw err;
    }
    WebDebugLogUtil.log("[orchestrateMinigame] resolveMinigameOrchestration result", result);
    return normalizeSessionOrchestrationResult(result);
  }


  let editorAutoPersistTimer: number | null = null;
  let editorPersistMuted = false;
  let storyEditorContextToken = 0;
  let lastPersistedEditorSnapshot: StoryEditorSnapshot | null = null;
  let lastPersistedEditorSignature = "";
  let undoEditorSnapshot: StoryEditorSnapshot | null = null;

  function bumpStoryEditorContextToken() {
    storyEditorContextToken += 1;
    return storyEditorContextToken;
  }

  function runtimeMetaRecord(meta: unknown): Record<string, unknown> | null {
    if (typeof meta !== "object" || meta === null || Array.isArray(meta)) return null;
    return meta as Record<string, unknown>;
  }

  function runtimeConversationId(): string {
    const runtimeState = runtimeStateRecord();
    const debugRuntimeKey = String(runtimeState?.["debugRuntimeKey"] || "").trim();
    if (debugRuntimeKey) return debugRuntimeKey;
    const sessionId = state.currentSessionId.trim();
    if (sessionId) return `session:${sessionId}`;
    return `world:${state.worldId || 0}:chapter:${state.debugChapterId || 0}`;
  }

  function runtimeStateRecord(): Record<string, unknown> {
    const source = state.debugMode
      ? state.debugRuntimeState
      : (state.sessionDetail?.state || state.sessionDetail?.latestSnapshot?.state || null);
    return typeof source === "object" && source !== null && !Array.isArray(source)
      ? (source as Record<string, unknown>)
      : {};
  }

  function runtimeTurnStateRecord(): Record<string, unknown> {
    const turnState = runtimeStateRecord()["turnState"];
    return typeof turnState === "object" && turnState !== null && !Array.isArray(turnState)
      ? (turnState as Record<string, unknown>)
      : {};
  }

  /**
   * 判断当前正式会话是否正处于"等待用户输入"的本地兜底态。
   *
   * 用途：
   * - 仅保留给旧会话缓存兼容使用；
   * - 正式 `/game/orchestration` 响应已经不再对外返回 awaitUser，因此新链路主要依赖服务端 storyInfo.turnState；
   * - 这里只认当前会话自己的 pending 标记，避免会话切换时串线。
   */
  function hasPendingSessionAwaitUser(sessionId: string = String(state.currentSessionId || "").trim()): boolean {
    const normalizedSessionId = String(sessionId || "").trim();
    if (!normalizedSessionId) return false;
    return state.sessionAwaitUserPending && state.sessionAwaitUserSessionId === normalizedSessionId;
  }

  /**
   * 清除当前正式会话"等待用户输入"的本地兜底标记。
   *
   * 用途：
   * - 用户一旦再次发言，或系统已经真正开始生成下一句台词，就不能继续保留 awaitUser 的前端强信号；
   * - 否则后续系统回合会被错误渲染成"仍轮到用户"。
   */
  function clearPendingSessionAwaitUser(sessionId: string = String(state.currentSessionId || "").trim()) {
    const normalizedSessionId = String(sessionId || "").trim();
    if (!normalizedSessionId || !hasPendingSessionAwaitUser(normalizedSessionId)) return;
    state.sessionAwaitUserPending = false;
    state.sessionAwaitUserSessionId = "";
  }

  /**
   * 读取正式会话当前是否允许用户发言。
   *
   * 用途：
   * - 正式链以服务端 `storyInfo.turnState` 为准；
   * - 仅在仍残留旧本地兜底标记时，才临时放行用户输入，避免兼容期旧缓存串线。
   */
  function sessionCanPlayerSpeak(): boolean {
    if (hasPendingSessionAwaitUser()) return true;
    const latestMessage = conversationMessages().filter((message) => !isRuntimeRetryMessage(message)).slice(-1)[0] || null;
    if (isRuntimeReplyPromptMessage(latestMessage)) return true;
    return runtimeTurnStateRecord()["canPlayerSpeak"] !== false;
  }

  function cloneDebugRuntimeRecord(input: unknown): Record<string, unknown> {
    return typeof input === "object" && input !== null && !Array.isArray(input)
      ? { ...(input as Record<string, unknown>) }
      : {};
  }

  function normalizeDebugPlayerProfileGender(input: unknown): string {
    const text = normalizeScalarEditorText(input).trim();
    if (!text) return "";
    if (["男", "男性", "男生"].includes(text)) return "男";
    if (["女", "女性", "女生"].includes(text)) return "女";
    return "";
  }

  function normalizeDebugPlayerProfileAge(input: unknown): number | null {
    const text = normalizeScalarEditorText(input).trim();
    if (!text) return null;
    const matched = text.match(/(\d{1,3})/);
    if (!matched) return null;
    const value = Number(matched[1]);
    if (!Number.isFinite(value) || value <= 0 || value > 150) return null;
    return value;
  }

  function parseDebugPlayerProfileDraft(message: string, currentName: string): {
    name?: string;
    gender?: string;
    age?: number;
  } {
    const text = normalizeScalarEditorText(message)
      .replace(/[。！？!?\r\n]+/g, " ")
      .replace(/\s+/g, " ")
      .trim();
    if (!text) return {};

    const result: { name?: string; gender?: string; age?: number } = {};
    const compact = text.match(/^([A-Za-z\u4e00-\u9fa5·•]{1,12}?)(男|女)(?:性|生)?(?:[，,、/\s]+(\d{1,3})(?:岁)?)?$/u);
    if (compact) {
      result.name = normalizeScalarEditorText(compact[1]);
      result.gender = normalizeDebugPlayerProfileGender(compact[2]);
      const age = normalizeDebugPlayerProfileAge(compact[3]);
      if (age !== null) result.age = age;
      return result;
    }

    const explicitName = text.match(/(?:我叫|我是|姓名(?:是|[:：])?|名字(?:是|[:：])?)\s*([A-Za-z\u4e00-\u9fa5·•]{1,16})/u);
    if (explicitName) {
      result.name = normalizeScalarEditorText(explicitName[1]);
    }

    const explicitGender = text.match(/(?:性别(?:是|[:：])?\s*)?(男|女|男性|女性|男生|女生)/u);
    const gender = normalizeDebugPlayerProfileGender(explicitGender?.[1]);
    if (gender) {
      result.gender = gender;
    }

    const explicitAge = text.match(/(?:年龄(?:是|[:：])?\s*|我今年|今年)\s*(\d{1,3})\s*岁?/u);
    const age = normalizeDebugPlayerProfileAge(explicitAge?.[1] || "");
    if (age !== null) {
      result.age = age;
    }

    if (!result.name && text.length <= 24) {
      const segments = text
        .split(/[，,、/|｜]/)
        .map((item) => item.trim())
        .filter(Boolean);
      const hasProfileSegment = segments.some((item) => Boolean(normalizeDebugPlayerProfileGender(item)) || normalizeDebugPlayerProfileAge(item) !== null);
      if (segments.length >= 2 && segments.length <= 4 && hasProfileSegment) {
        const nameCandidate = segments.find((item) => /^[A-Za-z\u4e00-\u9fa5·•]{1,16}$/u.test(item) && !normalizeDebugPlayerProfileGender(item) && normalizeDebugPlayerProfileAge(item) === null);
        if (nameCandidate) {
          result.name = normalizeScalarEditorText(nameCandidate);
        }
        if (!result.gender) {
          const segmentGender = segments.map((item) => normalizeDebugPlayerProfileGender(item)).find(Boolean);
          if (segmentGender) result.gender = segmentGender;
        }
        if (result.age == null) {
          const segmentAge = segments.map((item) => normalizeDebugPlayerProfileAge(item)).find((item) => item != null) ?? null;
          if (segmentAge !== null) result.age = segmentAge;
        }
      }
    }

    if (result.name === currentName) {
      delete result.name;
    }
    return result;
  }

  function normalizeDebugPlayerStringList(input: unknown): string[] {
    if (!Array.isArray(input)) return [];
    return input
      .map((item) => normalizeScalarEditorText(item))
      .filter(Boolean);
  }

  function applyLocalDebugPlayerProfile(content: string) {
    if (!state.debugMode) return;
    const root = cloneDebugRuntimeRecord(state.debugRuntimeState);
    const currentPlayer = cloneDebugRuntimeRecord(root.player);
    const displayName = normalizeScalarEditorText(currentPlayer.name || state.playerName || "用户") || "用户";
    const currentCard = cloneDebugRuntimeRecord(currentPlayer.parameterCardJson);
    const nextCard: Record<string, unknown> = {
      ...currentCard,
      name: normalizeScalarEditorText(currentCard.name ?? displayName) || displayName,
      raw_setting: normalizeScalarEditorText(currentCard.raw_setting ?? currentCard.rawSetting),
      gender: normalizeScalarEditorText(currentCard.gender),
      age: normalizeDebugPlayerProfileAge(currentCard.age),
      personality: normalizeScalarEditorText(currentCard.personality),
      appearance: normalizeScalarEditorText(currentCard.appearance),
      voice: normalizeScalarEditorText(currentCard.voice ?? currentPlayer.voice ?? state.playerVoice),
      skills: normalizeDebugPlayerStringList(currentCard.skills),
      items: normalizeDebugPlayerStringList(currentCard.items),
      equipment: normalizeDebugPlayerStringList(currentCard.equipment),
      hp: Number.isFinite(Number(currentCard.hp)) ? Number(currentCard.hp) : undefined,
      mp: Number.isFinite(Number(currentCard.mp)) ? Number(currentCard.mp) : undefined,
      money: Number.isFinite(Number(currentCard.money)) ? Number(currentCard.money) : undefined,
      other: normalizeDebugPlayerStringList(currentCard.other),
    };
    const parsed = parseDebugPlayerProfileDraft(content, normalizeScalarEditorText(nextCard.name || displayName) || displayName);
    if (!parsed.name && !parsed.gender && parsed.age == null) return;
    nextCard.name = normalizeScalarEditorText(parsed.name || nextCard.name || displayName) || displayName;
    if (parsed.gender) {
      nextCard.gender = parsed.gender;
    }
    if (parsed.age != null) {
      nextCard.age = parsed.age;
    }
    Object.keys(nextCard).forEach((key) => {
      const value = nextCard[key];
      if (value === undefined || value === null || value === "") {
        delete nextCard[key];
      } else if (Array.isArray(value) && value.length === 0) {
        delete nextCard[key];
      }
    });
    root.player = {
      ...currentPlayer,
      id: normalizeScalarEditorText(currentPlayer.id || "player") || "player",
      roleType: "player",
      name: displayName,
      avatarPath: normalizeScalarEditorText(currentPlayer.avatarPath || state.userAvatarPath),
      avatarBgPath: normalizeScalarEditorText(currentPlayer.avatarBgPath || state.userAvatarBgPath),
      description: normalizeScalarEditorText(currentPlayer.description) || "用户在故事中的主视角角色",
      voice: normalizeScalarEditorText(currentPlayer.voice || state.playerVoice),
      voiceMode: normalizeScalarEditorText(currentPlayer.voiceMode || state.playerVoiceMode || "text") || "text",
      voicePresetId: normalizeScalarEditorText(currentPlayer.voicePresetId || state.playerVoicePresetId),
      voiceReferenceAudioPath: normalizeScalarEditorText(currentPlayer.voiceReferenceAudioPath || state.playerVoiceReferenceAudioPath),
      voiceReferenceAudioName: normalizeScalarEditorText(currentPlayer.voiceReferenceAudioName || state.playerVoiceReferenceAudioName),
      voiceReferenceText: normalizeScalarEditorText(currentPlayer.voiceReferenceText || state.playerVoiceReferenceText),
      voicePromptText: normalizeScalarEditorText(currentPlayer.voicePromptText || state.playerVoicePromptText),
      voiceMixVoices: Array.isArray(currentPlayer.voiceMixVoices) ? currentPlayer.voiceMixVoices : state.playerVoiceMixVoices,
      sample: normalizeScalarEditorText(currentPlayer.sample),
      parameterCardJson: nextCard,
    };
    const turnState = cloneDebugRuntimeRecord(root.turnState);
    if ((normalizeScalarEditorText(turnState.expectedRoleType || "player") || "player").toLowerCase() === "player") {
      root.turnState = {
        ...turnState,
        expectedRole: displayName,
      };
    }
    state.debugRuntimeState = root;
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
  }

  function runtimeMessageStatus(message: MessageItem | null | undefined): RuntimeLineStatus | "" {
    if (!message) return "";
    if (isRuntimeRetryMessage(message)) return "error";
    const meta = runtimeMetaRecord(message.meta);
    return (String(meta?.["status"] || "").trim() as RuntimeLineStatus | "") || "";
  }

  /**
   * 判断最后一条正式台词是否已经明确在等待用户回应。
   *
   * 用途：
   * - 服务端 turnState 在部分链路里会短暂滞后，仍给出 waiting_next；
   * - 如果最后一条非用户台词本身已经是明确问句，前端继续锁住输入框只会制造假状态；
   * - 这里只做保守兜底：仅识别已落地、非流式、非用户的问句消息。
   */
  function isRuntimeReplyPromptMessage(message: MessageItem | null | undefined): boolean {
    if (!message || isRuntimeRetryMessage(message) || isStreamingRuntimeMessage(message)) return false;
    if (String(message.roleType || "").trim().toLowerCase() === "player") return false;
    const content = String(message.content || "").trim();
    if (!content) return false;
    if (/[?？]\s*$/.test(content)) return true;
    return /(有何事|什么事|怎么了|你是谁|你怎么来了|寻我有何事|说吧|是否|要不要|还是选择|你打算|有什么事)/.test(content);
  }

  function syncRuntimeChatTrace() {
    const conversationId = runtimeConversationId();
    const turnState = runtimeTurnStateRecord();
    const history = conversationMessages().filter((message) => !isRuntimeRetryMessage(message));
    const latestMessage = history.slice(-1)[0] || null;
    const nextRows = readRuntimeChatTraceStorage().filter((item) => item.conversationId !== conversationId);
    if (!latestMessage) {
      if (!nextRows.length) {
        storageRemove(RUNTIME_CHAT_STORAGE_KEY);
        return;
      }
      storageSet(RUNTIME_CHAT_STORAGE_KEY, JSON.stringify(nextRows.slice(-RUNTIME_CHAT_STORAGE_LIMIT)));
      return;
    }
    const latestMeta = runtimeMetaRecord(latestMessage.meta);
    const latestLineIndex = Number(latestMeta?.["lineIndex"]);
    const currentStatus = runtimeMessageStatus(latestMessage);
    const canPlayerSpeakNow = turnState["canPlayerSpeak"] !== false || isRuntimeReplyPromptMessage(latestMessage);
    const latestRoleType = String(latestMessage.roleType || "").trim().toLowerCase();
    // 用户刚发完言而系统仍在处理时，面板不应提前回退成"等待用户"。
    // 这时最新消息还是用户消息，但下一步其实是系统继续编排/生成台词。
    const waitingSystemContinuation = latestRoleType === "player" && state.runtimeProcessingPending;
    const latestRow: RuntimeChatTraceItem = {
      conversationId,
      messageId: Number(latestMessage.id || 0),
      lineIndex: Number.isFinite(latestLineIndex) && latestLineIndex > 0 ? latestLineIndex : history.length,
      currentRole: String(latestMessage.role || "").trim(),
      currentRoleType: String(latestMessage.roleType || "").trim(),
      currentStatus: waitingSystemContinuation
        ? "waiting_next"
        : (currentStatus || (canPlayerSpeakNow ? "waiting_player" : "waiting_next")),
      // 编排结果只负责当前发言角色和动机，不在前端缓存里提前写"下一位是谁"。
      nextRole: "",
      nextRoleType: "",
      updateTime: Date.now(),
    };
    storageSet(
      RUNTIME_CHAT_STORAGE_KEY,
      JSON.stringify([...nextRows.slice(-(RUNTIME_CHAT_STORAGE_LIMIT - 1)), latestRow]),
    );
  }

  function buildRuntimeStreamMeta(current: unknown, patch: Partial<RuntimeStreamMeta>): RuntimeStreamMeta {
    const record = runtimeMetaRecord(current);
    const next: RuntimeStreamMeta = {
      kind: "runtime_stream",
      streaming: false,
    };
    if (record) {
      if (Array.isArray(record["sentences"])) {
        next.sentences = (record["sentences"] as unknown[]).map((item) => String(item || "").trim()).filter(Boolean);
      }
      const lineIndex = Number(record["lineIndex"]);
      if (Number.isFinite(lineIndex) && lineIndex > 0) next.lineIndex = lineIndex;
      const status = String(record["status"] || "").trim() as RuntimeLineStatus | "";
      if (status) next.status = status;
      if (typeof record["streaming"] === "boolean") {
        next.streaming = Boolean(record["streaming"]);
      }
    }
    if (patch.sentences) next.sentences = patch.sentences;
    if (typeof patch.lineIndex === "number") next.lineIndex = patch.lineIndex;
    if (typeof patch.streaming === "boolean") next.streaming = patch.streaming;
    if (patch.status) next.status = patch.status;
    return next;
  }

  function setTimeWeatherMode(mode: "tick" | "narrative" | "realtime"| 'manual') {
    state.timeWeatherMode = mode;
    storageSet("toonflow.timeWeatherMode", mode);
    WebDebugLogUtil.log("play-head:timeWeatherMode", mode);
  }

  /** 从后端 worldClock 同步到 store 显示字段（realtime 模式前端本地算） */
  function syncWorldClockDisplay(payload: { timeOfDay: string; weather: string }) {
    state.timeOfDayLabel = payload.timeOfDay;
    state.weatherLabel = payload.weather;
  }

  function setRuntimeMessageStatus(messageId: number, status: RuntimeLineStatus) {
    updateMessageById(messageId, (message) => ({
      ...message,
      meta: buildRuntimeStreamMeta(message.meta, {
        status,
      }),
    }), true);
  }

  function syncLatestRuntimeTurnStatusWithState() {
    const latest = conversationMessages().filter((message) => !isRuntimeRetryMessage(message)).slice(-1)[0] || null;
    if (!latest) return;
    if (String(latest.roleType || "").trim() === "player") return;
    if (isStreamingRuntimeMessage(latest)) return;
    const turnState = runtimeTurnStateRecord();
    const canPlayerSpeakNow = turnState["canPlayerSpeak"] !== false || isRuntimeReplyPromptMessage(latest);
    // 小游戏模式下，旁白/敌方回合的消息即使 canPlayerSpeak 为 true，也应保持 waiting_next，
    // 确保自动推进能继续触发下一轮编排（敌方回合等）。
    const isMiniGameMessage = String(latest.eventType || "").includes("on_mini_game") && String(latest.eventType || "") !== "on_mini_game_finish";
    const miniGameShouldContinue = hasActiveMiniGameInCurrentSession() && isMiniGameMessage;
    const nextStatus: RuntimeLineStatus = (canPlayerSpeakNow && !miniGameShouldContinue) ? "waiting_player" : "waiting_next";
    if (state.sessionDetail?.state && typeof state.sessionDetail.state === "object" && !Array.isArray(state.sessionDetail.state)) {
      const sessionState = state.sessionDetail.state as Record<string, unknown>;
      const nextTurnState = asMiniRecord(sessionState.turnState);
      // 正式会话一旦已经轮到用户输入，就地把 turnState.expectedRole 改成"用户"。
      // 否则旧角色名会继续污染调试面板和输入框提示，表现成"下一位 纳兰嫣然"等假状态。
      if (canPlayerSpeakNow) {
        nextTurnState.canPlayerSpeak = true;
        nextTurnState.expectedRoleType = "player";
        nextTurnState.expectedRole = state.playerName || "用户";
      }
      sessionState.turnState = nextTurnState;
      if (state.sessionDetail.latestSnapshot && typeof state.sessionDetail.latestSnapshot === "object") {
        state.sessionDetail.latestSnapshot = {
          ...state.sessionDetail.latestSnapshot,
          state: {
            ...(asMiniRecord(state.sessionDetail.latestSnapshot.state)),
            turnState: nextTurnState,
          },
        };
      }
    }
    const currentMeta = runtimeMetaRecord(latest.meta);
    const currentStatus = runtimeMessageStatus(latest);
    if (
      currentStatus === nextStatus
    ) {
      return;
    }
    updateMessageById(latest.id, (message) => ({
      ...message,
      meta: buildRuntimeStreamMeta(message.meta, {
        streaming: false,
        status: nextStatus,
      }),
    }), true);
  }

  function createRuntimeRetryToken() {
    runtimeRetrySeed += 1;
    return `runtime_retry_${Date.now()}_${runtimeRetrySeed}`;
  }

  function clearRuntimeRetryMessage() {
    const nextMessages = stripRuntimeRetryMessages(state.messages);
    if (nextMessages.length !== state.messages.length) {
      state.messages = nextMessages;
      syncRuntimeChatTrace();
    }
  }

  function clearRuntimeRetryState() {
    runtimeRetryTask = null;
    clearRuntimeRetryMessage();
  }

  function isLocalPendingPlayerMessage(message: MessageItem | null | undefined): boolean {
    if (!message || String(message.roleType || "").trim() !== "player") return false;
    const meta = runtimeMetaRecord(message.meta);
    return meta?.["kind"] === "runtime_stream"
      && Number(message.id || 0) < 0
      && ["sending", "error"].includes(String(meta?.["status"] || "").trim());
  }

  function conversationMessages(): MessageItem[] {
    return stripRuntimeRetryMessages(state.messages);
  }

  function appendLocalPendingPlayerMessage(content: string): MessageItem {
    const now = Date.now();
    const lineIndex = conversationMessages().length + 1;
    const message: MessageItem = {
      id: -now,
      role: state.playerName || "用户",
      roleType: "player",
      eventType: "on_message",
      content,
      createTime: now,
      meta: buildRuntimeStreamMeta(null, {
        lineIndex,
        streaming: false,
        status: "sending",
        nextRole: "",
        nextRoleType: "",
      }),
    };
    state.messages = [...conversationMessages(), message];
    syncRuntimeChatTrace();
    return message;
  }

  function removeLocalPendingPlayerMessage(messageId: number, syncTrace = true) {
    const index = state.messages.findIndex((item) => Number(item.id || 0) === Number(messageId || 0));
    if (index < 0) return;
    state.messages.splice(index, 1);
    if (syncTrace) syncRuntimeChatTrace();
  }

  function markLocalPendingPlayerMessageFailed(messageId: number) {
    updateMessageById(messageId, (message) => ({
      ...message,
      meta: buildRuntimeStreamMeta(message.meta, {
        streaming: false,
        status: "error",
      }),
    }), true);
  }

  function commitLocalPendingPlayerMessage(messageId: number) {
    updateMessageById(messageId, (message) => ({
      ...message,
      meta: buildRuntimeStreamMeta(message.meta, {
        streaming: false,
        status: "generated",
      }),
    }), true);
  }

  function restoreDebugPlayerTurnAfterDeletion() {
    const root = asMiniRecord(state.debugRuntimeState);
    const turnState = asMiniRecord(root.turnState);
    const history = conversationMessages();
    const previous = history.slice(-1)[0] || null;
    const playerName = scalarText(asMiniRecord(root.player).name) || state.playerName || "用户";
    turnState.canPlayerSpeak = true;
    turnState.expectedRoleType = "player";
    turnState.expectedRole = playerName;
    turnState.lastSpeakerRoleType = scalarText(previous?.roleType);
    turnState.lastSpeaker = scalarText(previous?.role);
    root.turnState = turnState;
    const round = Number(root.round || 0);
    root.round = Number.isFinite(round) ? Math.max(0, round - 1) : 0;
    if (Array.isArray(root.recentEvents) && root.recentEvents.length) {
      root.recentEvents = root.recentEvents.slice(0, -1);
    }
    state.debugRuntimeState = root;
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
  }

  function updateMessageById(
    messageId: number,
    updater: (message: MessageItem) => MessageItem | null,
    syncTrace = false,
  ) {
    const index = state.messages.findIndex((item) => item.id === messageId);
    if (index < 0) return;
    const current = state.messages[index];
    const next = updater(current);
    if (!next) {
      state.messages.splice(index, 1);
      if (syncTrace) syncRuntimeChatTrace();
      return;
    }
    Object.assign(current, next);
    state.messages.splice(index, 1, current);
    if (syncTrace) syncRuntimeChatTrace();
  }

  function createStreamingMessage(plan: DebugNarrativePlan, lineIndex: number): MessageItem {
    const now = Date.now();
    return {
      id: now,
      role: String(plan.role || "旁白"),
      roleType: String(plan.roleType || "narrator"),
      eventType: String(plan.eventType || RUNTIME_STREAM_EVENT),
      // 编排接口一返回就先渲染占位台词框，避免用户看到一段时间的空白聊天区。
      // 首个流式 delta 到来后会直接覆盖成真实台词，不会长期保留这段文案。
      content: RUNTIME_STREAM_PLACEHOLDER_TEXT,
      createTime: now,
      meta: {
        kind: "runtime_stream",
        streaming: true,
        sentences: [],
        lineIndex,
        status: "orchestrated",
      } satisfies RuntimeStreamMeta,
    };
  }

  /**
   * 解析流式 `done` 事件里的最终正文。
   *
   * 用途：
   * - `data.content` 是后端流接口明确返回的完整正文，应当作为最高优先级来源；
   * - `accumulated` 是前端按 delta 拼接出的完整正文，可作为第二优先级兜底；
   * - `message.content` 只作为兼容旧链路的最后兜底，避免某些调试结构里被摘要化后误提交入库。
   */
  function resolveStreamDoneContent(
    eventData: Record<string, unknown> | null | undefined,
    finalMessage: Record<string, unknown> | null | undefined,
    accumulated: string,
  ): string {
    const directContent = String(eventData?.content || "").trim();
    if (directContent) return directContent;
    const accumulatedContent = String(accumulated || "").trim();
    if (accumulatedContent) return accumulatedContent;
    return String(finalMessage?.content || "");
  }

  function runtimeMessageIdentity(message: MessageItem | null | undefined): string {
    if (!message) return "";
    return `${Number(message.id || 0)}_${Number(message.createTime || 0)}`;
  }

  function mergeConversationMessages(base: MessageItem[], incoming: MessageItem[]): MessageItem[] {
    const next = [...base];
    for (const message of incoming) {
      const identity = runtimeMessageIdentity(message);
      if (!identity) continue;
      const index = next.findIndex((item) => runtimeMessageIdentity(item) === identity);
      if (index >= 0) {
        next[index] = {
          ...next[index],
          ...message,
        };
      } else {
        next.push(message);
      }
    }
    return next;
  }

  function normalizeSessionRuntimeMessage(
    message: MessageItem,
    lineIndex: number,
    turnState: Record<string, unknown>,
  ): MessageItem {
    if (isRuntimeRetryMessage(message) || scalarText(message.roleType).toLowerCase() === "player") {
      return message;
    }
    const canPlayerSpeakNow = turnState["canPlayerSpeak"] !== false;
    return {
      ...message,
      meta: buildRuntimeStreamMeta(message.meta, {
        lineIndex,
        streaming: false,
        status: "generated",
      }),
    };
  }

  function sessionTurnState(detail: SessionDetail | null | undefined): Record<string, unknown> {
    const latestState = asMiniRecord(detail?.latestSnapshot?.state);
    const currentState = asMiniRecord(detail?.state);
    return asMiniRecord(latestState.turnState || currentState.turnState);
  }

  function normalizeLoadedSessionMessages(detail: SessionDetail | null | undefined): MessageItem[] {
    const source = Array.isArray(detail?.messages) ? detail!.messages! : [];
    if (!source.length) return [];
    const turnState = sessionTurnState(detail);
    if (!Object.keys(turnState).length) return [...source];
    const normalized = source.map((message, index) => normalizeSessionRuntimeMessage(message, index + 1, turnState));
    const latestIndex = normalized.map((message) => !isRuntimeRetryMessage(message)).lastIndexOf(true);
    if (latestIndex < 0) return normalized;
    const latestMessage = normalized[latestIndex]!;
    const canPlayerSpeakNow = turnState["canPlayerSpeak"] !== false;
    normalized[latestIndex] = {
      ...latestMessage,
      meta: buildRuntimeStreamMeta(latestMessage.meta, {
        streaming: false,
        lineIndex: latestIndex + 1,
        status: canPlayerSpeakNow ? "waiting_player" : "waiting_next",
      }),
    };
    return normalized;
  }

  function applyLoadedSessionDetail(detail: SessionDetail) {
    clearPendingSessionOrchestrationPrefetch();
    const normalizedMessages = normalizeLoadedSessionMessages(detail);
    state.sessionRuntimeStage = "";
    state.sessionOpenError = "";
    state.sessionDetail = {
      ...detail,
      currentEventDigest: detail.currentEventDigest || null,
      eventDigestWindow: Array.isArray(detail.eventDigestWindow) ? detail.eventDigestWindow : [],
      eventDigestWindowText: String(detail.eventDigestWindowText || ""),
      messages: normalizedMessages,
    };
    state.messages = normalizedMessages;
    syncRuntimeChatTrace();
  }

  /**
   * 流式打开会话：先填 meta（含 state/world/chapter），让前端立即渲染骨架，
   * messages 仍在传输中，留空数组；后续逐条通过 appendStreamedMessage 追加。
   */
  /**
   * 从会话 state 读取「深度回忆」开关（state.vars.speakerRecall.enabled）。
   * 缺失一律按关闭处理，保证老会话/导入会话行为与改造前一致。
   */
  function readSpeakerRecallFromState(rawState: unknown): boolean {
    const root = (rawState && typeof rawState === "object" ? rawState : {}) as Record<string, any>;
    const vars = root.vars && typeof root.vars === "object" ? root.vars : {};
    const recall = vars.speakerRecall && typeof vars.speakerRecall === "object" ? vars.speakerRecall : {};
    return recall.enabled === true;
  }

  function applyLoadedSessionMeta(meta: SessionDetail) {
    clearPendingSessionOrchestrationPrefetch();
    state.sessionRuntimeStage = "";
    state.sessionOpenError = "";
    // ★ 深度回忆开关是会话属性：切会话必须从目标会话重读，不能沿用上一个会话的值
    state.speakerRecallEnabled = readSpeakerRecallFromState((meta as any)?.state);
    state.sessionDetail = {
      ...meta,
      messages: [],
    };
    state.messages = [];
    syncRuntimeChatTrace();
  }

  /**
   * 流式打开会话：每收到一条 message 就调用一次，append 到 messages。
   * 同时触发 syncRuntimeChatTrace，让 UI 增量刷新。
   */
  function appendStreamedMessage(msg: MessageItem) {
    const turnState = sessionTurnState(state.sessionDetail || null);
    const normalized = Object.keys(turnState).length
      ? normalizeSessionRuntimeMessage(msg, state.messages.length + 1, turnState)
      : msg;
    state.messages = [...state.messages, normalized];
    // ★ #打开商城 / 商城小游戏 中：把 meta.miniGame.publicState 同步到顶层 state.shopPanel
    const meta = (normalized as any).meta;
    if (meta && meta.miniGame && meta.miniGame.gameType === "shop") {
      const ps = meta.miniGame.publicState || {};
      state.shopPanel = {
        categories: Array.isArray(ps.categories) ? ps.categories : [],
        items: Array.isArray(ps.items) ? ps.items : [],
        narration: typeof ps.narration === "string" ? ps.narration : "",
        source: "ai",
      };
      // ★ 关键：同步到 sessionDetail.state.miniGame.session.public_state，
      //   让 play-mini-game-panel（基于 activeMiniGame computed）能读到最新数据
      if (state.sessionDetail) {
        const nextState = (state.sessionDetail.state || {}) as Record<string, unknown>;
        const miniGameRoot = asMiniRecord(nextState.miniGame);
        const sessionRoot = asMiniRecord(miniGameRoot.session);
        sessionRoot.public_state = ps;
        miniGameRoot.session = sessionRoot;
        nextState.miniGame = miniGameRoot;
        state.sessionDetail = {
          ...state.sessionDetail,
          state: nextState,
        };
      }
    } else if (normalized && (normalized as any).eventType === "on_shop_open" && meta?.shop) {
      // 兼容旧 one-shot 命令的回包
      state.shopPanel = meta.shop;
    }
    if (state.sessionDetail) {
      state.sessionDetail = {
        ...state.sessionDetail,
        messages: state.messages,
      };
    }
    syncRuntimeChatTrace();
  }

  function applyInitializedSessionDetail(world: WorldItem, result: StoryInitResult) {
    clearPendingSessionOrchestrationPrefetch();
    const initialState = ((result.state || {}) as Record<string, unknown>) || {};
    const chapterId = Number(result.chapterId || 0) || null;
    const chapterTitle = String(result.chapterTitle || "").trim();
    state.currentSessionId = String(result.sessionId || "").trim();
    state.sessionDetail = {
      sessionId: state.currentSessionId,
      title: world.name || "会话",
      status: "active",
      chapterId,
      state: initialState,
      latestSnapshot: {
        state: initialState,
      },
      world,
      chapter: chapterId
        ? {
          id: chapterId,
          worldId: world.id,
          title: chapterTitle || `第 ${Math.max(1, Number(result.chapterId || 1))} 章`,
        }
        : null,
      messages: [],
      currentEventDigest: result.currentEventDigest || null,
      eventDigestWindow: Array.isArray(result.eventDigestWindow) ? result.eventDigestWindow : [],
      eventDigestWindowText: String(result.eventDigestWindowText || ""),
    };
    state.messages = [];
    state.sessionRuntimeStage = "";
    state.sessionOpenError = "";
    syncRuntimeChatTrace();
  }

  /**
   * 把 `/game/storyInfo` 返回的正式会话信息合并进当前会话详情。
   *
   * 用途：
   * - 让"故事设定 / 当前章节事件"统一吃 storyInfo，而不是依赖 orchestration/streamlines 的附带返回；
   * - 保留当前已显示的消息列表，只覆盖服务端权威运行态和事件摘要。
   */
  function applySessionStoryInfoResult(result: StoryInfoResult) {
    const existingDetail = state.sessionDetail || null;
    let nextState = cloneDebugSnapshotState(
      mergeVisibleMiniGameState(
        (result.state || null) as Record<string, unknown> | null,
        (existingDetail?.state || null) as Record<string, unknown> | null,
      ),
    ) as Record<string, unknown>;
    if (isMiniGameSessionFinished(nextState)) {
       WebDebugLogUtil.log("[aiGame][miniGame] applySessionStoryInfoResult MiniGameSessionFinished");
      nextState = clearVisibleMiniGameState(nextState);
    }
    if (state.sessionAwaitUserPending && state.sessionAwaitUserSessionId === String(state.currentSessionId || "").trim()) {
      // 兼容旧本地 pending 标记：如果这时 storyInfo 还没追上，就先维持用户回合，避免旧缓存短暂锁住输入框。
      const root = asMiniRecord(nextState);
      const turnState = asMiniRecord(root.turnState);
      const displayName = scalarText(asMiniRecord(root.player).name) || state.playerName || "用户";
      root.turnState = {
        ...turnState,
        canPlayerSpeak: true,
        expectedRoleType: "player",
        expectedRole: displayName,
      };
      nextState = root;
    }
    const nextChapter = result.chapter || existingDetail?.chapter || null;
    const nextWorld = result.world || existingDetail?.world || null;
    const nextEndDialog = String(result.endDialog || "").trim() || null;
    const nextEndDialogDetail = String(result.endDialogDetail || "").trim();
    WebDebugLogUtil.log("[sessionEndDialog] storyInfo返回", {
      sessionStatus: String(result.status || "").trim(),
      nextEndDialog,
      nextEndDialogDetail,
      acknowledged: state.sessionFailedAcknowledged,
    });
    state.sessionDetail = {
      ...(existingDetail || {}),
      sessionId: existingDetail?.sessionId || state.currentSessionId,
      status: String(result.status || existingDetail?.status || "").trim(),
      endDialog: nextEndDialog,
      endDialogDetail: nextEndDialogDetail,
      chapterId: result.chapterId ?? existingDetail?.chapterId ?? null,
      state: nextState,
      world: nextWorld,
      chapter: nextChapter,
      latestSnapshot: {
        ...(existingDetail?.latestSnapshot || {}),
        state: nextState,
      },
      currentEventDigest: result.currentEventDigest || existingDetail?.currentEventDigest || null,
      eventDigestWindow: Array.isArray(result.eventDigestWindow) ? result.eventDigestWindow : (existingDetail?.eventDigestWindow || []),
      eventDigestWindowText: String(result.eventDigestWindowText || existingDetail?.eventDigestWindowText || ""),
      messages: existingDetail?.messages || state.messages,
      // 从 storyInfo 同步 stage 进度数据
      allEventStageProgress: result.allEventStageProgress || existingDetail?.allEventStageProgress || null,
    };
    // ★ 阶段2 debug:从 storyInfo 同步本轮激活的世界书条目（后端编排时写入 state.vars，storyInfo 读出返回）
    state.activatedWorldBook = Array.isArray(result.activatedWorldBook) ? result.activatedWorldBook : [];
    // ★ 事件链 v2：同步事件状态面板的四块数据。
    //   面板数据随 storyInfo 一起回来，不新增独立轮询，避免额外请求压力。
    if (result.eventChainPanel) {
      state.eventChainPanel = result.eventChainPanel;
    }
    if (result.chapterJudgePanel) {
      state.chapterJudgePanel = result.chapterJudgePanel;
    }
    if (result.orchestrationPanel) {
      state.orchestrationPanel = result.orchestrationPanel;
    }
    if (result.memoryPanel) {
      state.memoryPanel = result.memoryPanel;
    }
    // 从 storyInfo 提取小游戏配置（语音等待时间等）
    // 后端返回 audioProxyMinSec，默认3秒
    const miniGameAudioProxyMinSec = Number(result.miniGameConfig?.audioProxyMinSec || 3);
    if (state.miniGameAudioProxyMinSec !== miniGameAudioProxyMinSec) {
      state.miniGameAudioProxyMinSec = miniGameAudioProxyMinSec;
      WebDebugLogUtil.log("[aiGame][miniGame] 更新语音等待配置", { miniGameAudioProxyMinSec });
    }
    state.sessionEndDialog = (!state.sessionFailedAcknowledged) ? nextEndDialog : state.sessionEndDialog;
    state.sessionEndDialogDetail = (!state.sessionFailedAcknowledged) ? nextEndDialogDetail : state.sessionEndDialogDetail;
    WebDebugLogUtil.log("[sessionEndDialog] state已更新", {
      sessionEndDialog: state.sessionEndDialog,
      sessionEndDialogDetail: state.sessionEndDialogDetail,
      acknowledged: state.sessionFailedAcknowledged,
    });
    if (nextChapter) {
      const chapterIndex = state.chapters.findIndex((item) => Number(item.id || 0) === Number(nextChapter.id || 0));
      if (chapterIndex >= 0) {
        state.chapters.splice(chapterIndex, 1, nextChapter);
      } else {
        state.chapters = [...state.chapters, nextChapter];
      }
    }
    // storyInfo 已经是正式会话的权威 turnState。
    // 这里需要立刻把最后一条已落地台词从"generated"规范成 waiting_player / waiting_next，
    // 否则输入区会继续把已结束的本轮台词误显示为"正在生成下一句内容..."。
    syncLatestRuntimeTurnStatusWithState();
    syncRuntimeChatTrace();
  }

  /**
   * 读取正式会话的统一运行信息。
   *
   * 用途：
   * - 在编排、台词流、回溯等动作后重新同步服务端权威状态；
   * - 避免前端继续从大杂烩接口结果里拼故事设定和事件面板。
   */
  async function refreshSessionStoryInfo() {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) return null;
    const result = await api.storyInfo({ sessionId });
    applySessionStoryInfoResult(result);
    return result;
  }

  /**
   * ★ 事件链 v2：切换事件状态面板的展开/收起。
   *
   * 用途：
   * - 顶部【事件】按钮的点击处理；
   * - 展开时会立刻刷新一次面板数据，保证打开瞬间看到的是最新结论。
   */
  function toggleEventPanel() {
    state.eventPanelOpen = !state.eventPanelOpen;
    if (state.eventPanelOpen) {
      void refreshSessionStoryInfo().catch(() => null);
    }
  }

  /**
   * ★ 事件链 v2：切换事件状态面板的 tab（事件 / 章节 / 编排 / 记忆）。
   *
   * @param tab 目标 tab
   */
  function setEventPanelTab(tab: "event" | "chapter" | "orchestration" | "memory") {
    state.eventPanelTab = tab;
    if (state.eventPanelOpen) {
      void refreshSessionStoryInfo().catch(() => null);
    }
  }

  /**
   * ★ 事件链 v2：单独刷新某一块面板数据（走独立的只读接口）。
   *
   * 用途：
   * - 事件链 v2 把四块面板数据拆成独立只读接口，这里按需单拉，
   *   不必为了看章节判定而重新拉整个 storyInfo；
   * - 三个接口都是只读的，可以与主链并发调用，不会互相抢写。
   *
   * @param target 要刷新的面板
   */
  async function refreshEventPanelSnapshot(
    target: "event" | "chapter" | "memory",
  ): Promise<void> {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) return;
    try {
      if (target === "event") {
        state.eventChainPanel = await api.storyEventProgress(sessionId);
      } else if (target === "chapter") {
        state.chapterJudgePanel = await api.storyChapter(sessionId);
      } else {
        state.memoryPanel = await api.storyMemory(sessionId);
      }
    } catch (err) {
      // 面板数据刷新失败不应该影响主流程，只记日志
      WebDebugLogUtil.log("[eventPanel] 面板刷新失败", { target, error: String(err) });
    }
  }

  function applySessionOrchestrationResult(result: SessionOrchestrationResult) {
    const existingDetail = state.sessionDetail || null;
    // 优先使用编排返回的 state（含最新的 executing_task），其次才是旧 state
    const mergedState = (result.state && typeof result.state === "object")
      ? { ...(existingDetail?.state || {}), ...(result.state as Record<string, unknown>) }
      : (existingDetail?.state || {});
    state.sessionDetail = {
      ...(existingDetail || {}),
      sessionId: result.sessionId || existingDetail?.sessionId || state.currentSessionId,
      status: result.status || existingDetail?.status || "",
      endDialog: existingDetail?.endDialog || null,
      endDialogDetail: String(existingDetail?.endDialogDetail || "").trim(),
      chapterId: result.chapterId ?? existingDetail?.chapterId ?? null,
      state: mergedState,
      chapter: existingDetail?.chapter || null,
      world: existingDetail?.world || null,
      latestSnapshot: existingDetail?.latestSnapshot || null,
      currentEventDigest: result.currentEventDigest || existingDetail?.currentEventDigest || null,
      eventDigestWindow: Array.isArray(result.eventDigestWindow) ? result.eventDigestWindow : (existingDetail?.eventDigestWindow || []),
      eventDigestWindowText: String(result.eventDigestWindowText || existingDetail?.eventDigestWindowText || ""),
      messages: existingDetail?.messages || state.messages,
    };
    // 正式会话的用户回合与切章都改由服务端 state + storyInfo 驱动，
    // orchestration 响应只保留最小的 role/roleType/motive，不再在这里本地改 turnState。
    clearPendingSessionAwaitUser(String(result.sessionId || state.currentSessionId || "").trim());
    state.sessionRuntimeStage = "";
    syncRuntimeChatTrace();
  }

  function shouldStreamSessionPlanFromPlan(plan: DebugNarrativePlan | null | undefined) {
    if (!plan) return false;
    // 小游戏场景：eventType 包含 on_mini_game
    const eventType = String(plan.eventType || "").trim();
    if (eventType.includes("on_mini_game")) {
      return true;
    }
    const roleType = String(plan.roleType || "").trim().toLowerCase();
    return Boolean(String(plan.role || "").trim()) && roleType !== "player";
  }

  /**
   * 等待 opening 至少完成一次可感知展示，再进入第一章正文编排。
   *
   * 用途：
   * - 防止开场白刚落库就被首章正文立刻顶掉，形成"一闪而过"；
   * - 静音模式至少停 2 秒；
   * - 自动语音开启时，按 opening 长度估算一段接近朗读时长的等待窗口。
   */
  async function waitForSessionOpeningPresentation(text: string) {
    await sleep(estimateOpeningPresentationMs(text));
  }

  /**
   * 判断编排结果是否要求前端先显式初始化下一章节。
   *
   * 用途：
   * - 正式游玩不再根据 chapterId 猜测是否切章；
   * - 只有后端明确返回 `init_chapter` 命令时，才允许进入下一章初始化接口。
   */
  function isInitChapterCommand(command: unknown): command is {
    type: "init_chapter";
    chapterId: number;
    chapterTitle?: string;
  } {
    if (!command || typeof command !== "object" || Array.isArray(command)) return false;
    return String((command as Record<string, unknown>).type || "").trim() === "init_chapter"
      && Number((command as Record<string, unknown>).chapterId || 0) > 0;
  }

  /**
   * 按后端显式命令初始化下一章节，并刷新故事运行信息。
   *
   * 用途：
   * - 章节结束后先切换章节事件图，再进行下一次编排；
   * - 避免 `/orchestration` 在旧章节状态下直接串到下一章。
   */
  async function initCurrentSessionChapter(command: {
    chapterId: number;
  }) {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) return null;
    const result = await api.initChapter(sessionId, Number(command.chapterId || 0) || undefined);
    await refreshSessionStoryInfo();
    return result;
  }

  /**
   * 对"没有后续台词可播"的 await_user 结果做前端兜底。
   *
   * 用途：
   * - 正式游玩必须先走完"编排 -> 台词流"这一轮，不能在台词还没生成前就把下一位改成用户；
   * - 因此这里只在 plan 本身不会继续走 streamlines 时，才本地切成用户回合。
   */
  function applyAwaitUserTurnFromPlan(plan?: DebugNarrativePlan | null) {
    const currentPlan = plan || null;
    // 正式链只接受"是否交还用户输入"的最小信号，不消费"下一位是谁"这种预编排字段。
    // 但当 plan.roleType === 'player' 时，后端明确表示轮到用户，必须设置玩家回合标记。
    const planRoleType = String(currentPlan?.roleType || "").trim().toLowerCase();
    const shouldYieldToUser = Boolean(currentPlan?.awaitUser) || planRoleType === "player";
    // 如果后端不需要交还用户输入（awaitUser=false）且不需要流式生成（roleType 非 player），则跳过
    if (!shouldYieldToUser || shouldStreamSessionPlanFromPlan(currentPlan)) return;
    WebDebugLogUtil.log("[voice时序] applyAwaitUserTurnFromPlan 设置玩家回合", {
      planRoleType,
      awaitUser: currentPlan?.awaitUser,
      role: currentPlan?.role,
      motive: currentPlan?.motive,
    });
    state.sessionAwaitUserPending = true;
    state.sessionAwaitUserSessionId = String(state.currentSessionId || "").trim();
    const detail = state.sessionDetail || null;
    const root = asMiniRecord(detail?.state);
    if (!Object.keys(root).length) return;
    const turnState = asMiniRecord(root.turnState);
    const displayName = scalarText(asMiniRecord(root.player).name) || state.playerName || "用户";
    turnState.canPlayerSpeak = true;
    turnState.expectedRoleType = "player";
    turnState.expectedRole = displayName;
    turnState.lastSpeakerRoleType = scalarText(currentPlan?.roleType) || scalarText(turnState.lastSpeakerRoleType);
    turnState.lastSpeaker = scalarText(currentPlan?.role) || scalarText(turnState.lastSpeaker);
    root.turnState = turnState;
    state.sessionDetail = {
      ...(detail || {}),
      state: root,
      latestSnapshot: {
        ...(detail?.latestSnapshot || {}),
        state: root,
      },
    };
    const latest = conversationMessages().slice(-1)[0] || null;
    if (latest && !isRuntimeRetryMessage(latest) && !isStreamingRuntimeMessage(latest)) {
      updateMessageById(
        latest.id,
        (current) => ({
          ...current,
          meta: buildRuntimeStreamMeta(current.meta, {
            status: "waiting_player",
            streaming: false,
          }),
        }),
        true,
      );
    }
    syncLatestRuntimeTurnStatusWithState();
  }

  /**
   * 当最新正式台词本身已经是明确问句时，立即把回合交还给用户。
   *
   * 用途：
   * - 部分会话里服务端 `turnState.canPlayerSpeak` 会慢一拍才追上最新台词；
   * - 如果这里不先本地让出用户回合，播放页 watcher 会把这句问句误判成 `waiting_next`，
   *   继而继续触发下一轮自动编排；
   * - 这里仅对"已落地、非用户、明确问句"的正式台词生效，避免把普通系统续写错误打断。
   */
  function applyAwaitUserTurnFromNarrativeMessage(message: MessageItem | null | undefined): boolean {
    if (!message || !isRuntimeReplyPromptMessage(message)) {
      return false;
    }
    state.sessionAwaitUserPending = true;
    state.sessionAwaitUserSessionId = String(state.currentSessionId || "").trim();
    const detail = state.sessionDetail || null;
    const root = asMiniRecord(detail?.state);
    if (Object.keys(root).length) {
      const turnState = asMiniRecord(root.turnState);
      const displayName = scalarText(asMiniRecord(root.player).name) || state.playerName || "用户";
      turnState.canPlayerSpeak = true;
      turnState.expectedRoleType = "player";
      turnState.expectedRole = displayName;
      turnState.lastSpeakerRoleType = scalarText(message.roleType);
      turnState.lastSpeaker = scalarText(message.role);
      root.turnState = turnState;
      state.sessionDetail = {
        ...(detail || {}),
        state: root,
        latestSnapshot: {
          ...(detail?.latestSnapshot || {}),
          state: root,
        },
      };
    }
    updateMessageById(
      message.id,
      (current) => ({
        ...current,
        meta: buildRuntimeStreamMeta(current.meta, {
          streaming: false,
          status: "waiting_player",
        }),
      }),
      true,
    );
    clearPendingSessionOrchestrationPrefetch();
    syncLatestRuntimeTurnStatusWithState();
    return true;
  }

  function applySessionNarrativeResult(
    result: SessionNarrativeResult,
    options?: {
      forceClearMiniGame?: boolean;
    },
  ) {
    const existingDetail = state.sessionDetail || null;
    // ★ addMessage 现在不再返回完整 state（响应体积优化）。如果 result.state 不存在，
    //   保持现有 state 不动（让后端 storyInfo 接力刷新），不要走 mergeVisibleMiniGameState
    //   否则 fallbackRoot 没有 miniGame 状态时会把 state 清空。
    const hasIncomingState = result.state && typeof result.state === "object" && !Array.isArray(result.state);
    let nextState: Record<string, unknown> = hasIncomingState
      ? mergeVisibleMiniGameState(
          result.state as Record<string, unknown>,
          (existingDetail?.state || null) as Record<string, unknown> | null,
        )
      : ((existingDetail?.state || {}) as Record<string, unknown>);
    const incoming = [
      result.message || null,
      ...(Array.isArray(result.generatedMessages) ? result.generatedMessages : []),
    ].filter(Boolean) as MessageItem[];
    WebDebugLogUtil.log("[voice lifecycle] ② 编排结果合并，消息入 state.messages", {
      sessionId: result.sessionId,
      incomingCount: incoming.length,
      incomingRoles: incoming.map(m => `${m.role}(${m.id}|${m.roleType})`),
      firstContent: incoming[0]?.content?.slice(0, 60),
      lastContent: incoming[incoming.length - 1]?.content?.slice(0, 60),
    });
    const shouldForceClearMiniGame = options?.forceClearMiniGame === true || shouldForceClearMiniGameStateFromMessages(incoming);
    if (shouldForceClearMiniGame) {
      WebDebugLogUtil.log("[aiGame][miniGame] shouldForceClearMiniGame");
      nextState = clearVisibleMiniGameState(nextState);
    } else if (isMiniGameSessionFinished(nextState)) {
      WebDebugLogUtil.log("[aiGame][miniGame] isMiniGameSessionFinished");
      nextState = clearVisibleMiniGameState(nextState);
    }
    const existingMessages = conversationMessages();
    const turnState = typeof nextState === "object" && nextState !== null && !Array.isArray(nextState)
      ? ((nextState as Record<string, unknown>).turnState as Record<string, unknown> | undefined) || {}
      : {};
    const lineStart = existingMessages.length;
    const normalizedIncoming = incoming.map((message, index) => normalizeSessionRuntimeMessage(message, lineStart + index + 1, turnState));
    const mergedMessages = mergeConversationMessages(existingMessages, normalizedIncoming);
    if (normalizedIncoming.some((message) => String(message.roleType || "").trim().toLowerCase() !== "player")) {
      clearPendingSessionAwaitUser(result.sessionId || existingDetail?.sessionId || state.currentSessionId);
    }

    state.sessionDetail = {
      ...(existingDetail || {}),
      sessionId: result.sessionId || existingDetail?.sessionId || state.currentSessionId,
      status: result.status || existingDetail?.status || "",
      chapterId: result.chapterId ?? existingDetail?.chapterId ?? null,
      state: nextState,
      chapter: result.chapter || existingDetail?.chapter || null,
      world: existingDetail?.world || null,
      latestSnapshot: {
        ...(existingDetail?.latestSnapshot || {}),
        state: nextState,
      },
      currentEventDigest: result.currentEventDigest || existingDetail?.currentEventDigest || null,
      eventDigestWindow: Array.isArray(result.eventDigestWindow) ? result.eventDigestWindow : (existingDetail?.eventDigestWindow || []),
      eventDigestWindowText: String(result.eventDigestWindowText || existingDetail?.eventDigestWindowText || ""),
      messages: mergedMessages,
    };
    state.messages = mergedMessages;
    // 问句一旦已经正式落地，就地把回合切给用户。
    // 这样可以在 storyInfo 慢一拍时，先阻止自动续编排继续往后跑。
    applyAwaitUserTurnFromNarrativeMessage(normalizedIncoming.slice(-1)[0] || null);
    if (result.chapter) {
      const index = state.chapters.findIndex((item) => Number(item.id || 0) === Number(result.chapter?.id || 0));
      if (index >= 0) {
        state.chapters.splice(index, 1, result.chapter);
      } else {
        state.chapters = [...state.chapters, result.chapter];
      }
    }
    state.sessionRuntimeStage = "";
    // commitNarrativeTurn / addMessage 返回的新 state 可能已经切换了正式回合。
    // 这里先按最新 turnState 规范最后一条台词状态，避免 UI 在 storyInfo 刷新前长时间停在 generated。
    syncLatestRuntimeTurnStatusWithState();
    syncRuntimeChatTrace();
  }

  /**
   * 判断指定小游戏类型是否会真正接管输入，从而阻塞主线编排继续执行。
   *
   * 说明：
   * - `task` 只复用小游戏面板展示任务信息，普通输入仍应继续走主线事件进度检测与编排；
   * - 其他传统小游戏（战斗、钓鱼、修炼等）仍会真正接管输入，需要阻塞主线续写；
   * - 这里集中维护"哪些小游戏会阻塞"的规则，避免发送消息和自动续编排各写一套判断。
   */
  function isBlockingMiniGameType(gameType: string): boolean {
    // 任务（task）也是小游戏的一种，走 /game/orchestration/minigame 链路
    // 必须返回 true 让前端走小游戏编排接口，否则任务内的发言会被主线条目遮挡
    return Boolean(gameType);
  }

  /**
   * 判断某份正式会话运行态里的小游戏面板当前是否仍应显示。
   * - 这里统一维护"仍可见小游戏"的判定，为状态合并与阻塞判断提供依据。
   */
  function hasVisibleMiniGameState(runtimeState: Record<string, unknown> | null | undefined): boolean {
    const stateRoot = asMiniRecord(runtimeState);
    const root = asMiniRecord(stateRoot.miniGame);
    const session = asMiniRecord(root.session);
    const status = scalarText(session.status);
    const phase = scalarText(session.phase);
    const gameType = scalarText(session.game_type) || scalarText(session.gameType) || scalarText(asMiniRecord(root.rulebook).gameType);
    if (!gameType) return false;
    const pendingExit = session.pending_exit === true;
    return ["preparing", "active", "settling", "suspended"].includes(status) || pendingExit;
  }

  /**
   * 判断用户本轮输入是否为"强制退出小游戏"命令。
   *
   * 用途：
   * - 用户输入 `#退出` 时，无论后端当前是否仍持有小游戏状态，前端都应立即关闭面板；
   * - 这样可以避免旧小游戏面板因为一次中间态响应继续残留在页面上。
   */
  function isMiniGamePanelCloseCommand(content: string | null | undefined): boolean {
    return String(content || "").trim() === "#退出";
  }

  /**
   * ★ 2026-10-10 fix：# 前缀的系统指令（#野外生存 / #退出 等）必须无视轮转模式立刻执行。
   *   原行为：narrative 模式下用户消息被后端 LLM 编排，#野外生存 被当成普通对话，插件不启动
   *   → 角色列表空。修复：识别为系统指令后，自动切到「手动」模式 + 继续提交（addMessage 已设 orchestrate:false，
   *   tick/manual 模式后端不再经 LLM，直接落库触发 on_mini_game_start）。
   */
  function isPluginSystemCommand(content: string | null | undefined): boolean {
    const t = String(content || "").trim();
    return t.startsWith("#") && t.length > 1;
  }

  /**
   * 判断服务端返回的消息里，是否已经明确告知"当前没有进行中的小游戏"。
   *
   * 用途：
   * - 后端虽然会返回普通对话消息，但文字已经表达小游戏不存在；
   * - 这时如果前端继续保留旧 `miniGame`，就会出现"旁白说没有小游戏，但面板还挂着"的错觉。
   */
  function shouldForceClearMiniGameStateFromMessages(messages: MessageItem[] | null | undefined): boolean {
    if (!Array.isArray(messages) || messages.length <= 0) {
      return false;
    }
    return messages.some((message) => String(message.content || "").includes("当前没有进行中的小游戏"));
  }

  /**
   * 从运行态里移除小游戏面板状态。
   *
   * 用途：
   * - `#退出` 或服务端明确提示"当前没有进行中的小游戏"时，需要强制清空旧面板；
   * - 这里返回新对象，避免直接修改原始运行态引用。
   */
  function clearVisibleMiniGameState(runtimeState: Record<string, unknown> | null | undefined): Record<string, unknown> {
    const root = asMiniRecord(runtimeState);
    if (!("miniGame" in root)) {
      return root;
    }
    const nextState = { ...root };
    delete nextState.miniGame;
    WebDebugLogUtil.log("[aiGame][miniGame] clearVisibleMiniGameState remove stale miniGame", {
      before: root,
    });
    return nextState;
  }

  /**
   * 在正式会话的中间响应临时缺失 `miniGame` 时，保留上一拍仍可见的小游戏状态。
   *
   * 用途：
   * - 只在"新状态没有小游戏，但旧状态里小游戏仍应显示"时兜底；
   * - 避免用户刚输入战斗/钓鱼/修炼指令后，面板被一次中间态响应瞬间清空。
   */
  function mergeVisibleMiniGameState(
    preferredState: Record<string, unknown> | null | undefined,
    fallbackState: Record<string, unknown> | null | undefined,
  ): Record<string, unknown> {
    const preferredRoot = asMiniRecord(preferredState);
    const fallbackRoot = asMiniRecord(fallbackState);
    if (!hasVisibleMiniGameState(fallbackRoot)) {
      return preferredRoot;
    }
    const fallbackMiniGame = asMiniRecord(fallbackRoot.miniGame);
    if (!Object.keys(fallbackMiniGame).length) {
      return preferredRoot;
    }
    const preferredMiniGame = asMiniRecord(preferredRoot.miniGame);
    const preferredSession = asMiniRecord(preferredMiniGame.session);
    const preferredGameType = scalarText(preferredSession.game_type) || scalarText(preferredSession.gameType) || scalarText(asMiniRecord(preferredMiniGame.rulebook).gameType);
    if (preferredGameType) {
      return preferredRoot;
    }
    WebDebugLogUtil.log("[aiGame][miniGame] mergeVisibleMiniGameState retain fallback miniGame", {
      preferredState: preferredRoot,
      fallbackMiniGame,
    });
    return {
      ...preferredRoot,
      miniGame: fallbackMiniGame,
    };
  }

  /**
   * 判断指定运行态是否仍被"阻塞型小游戏"接管。
   *
   * 用途：
   * - 正式会话的小游戏同样会产出旁白/NPC 台词；
   * - 这些台词不能触发主线 `/game/orchestration` 自动续写；
   * - `task` 面板虽然也会显示，但不应阻塞主线任务编排。
   */
  function hasActiveMiniGameInRuntimeState(runtimeState: Record<string, unknown> | null | undefined): boolean {
    const stateRoot = asMiniRecord(runtimeState);
    const miniGameRoot = asMiniRecord(stateRoot.miniGame);
    const miniGameSession = asMiniRecord(miniGameRoot.session);
    const status = scalarText(miniGameSession.status);
    const gameType = scalarText(miniGameSession.game_type) || scalarText(asMiniRecord(miniGameRoot.rulebook).gameType);
    if (!isBlockingMiniGameType(gameType)) {
      return false;
    }
    const phase = scalarText(miniGameSession.phase);
    const pendingExit = miniGameSession.pending_exit === true;
    const active = ["preparing", "active", "settling", "suspended"].includes(status) || pendingExit;
    if (active) {
      WebDebugLogUtil.log("[aiGame][miniGame] blocking miniGame active", {
        gameType,
        status,
        phase,
        pendingExit,
      });
    }
    return active;
  }

  /**
   * 判断本轮正式会话消息提交是否已经切入"会阻塞主线"的小游戏。
   *
   * 用途：
   * - `#战斗`、`#钓鱼` 等指令会直接由小游戏控制器接管后续输入；
   * - 一旦阻塞型小游戏已激活，前端就不能再继续调用主线 `storyInfo -> continueSessionNarrative`；
   * - `task` 虽然也会显示面板，但它本质上仍是主线任务推进，不应阻塞编排。
   */
  /**
   * 检测小游戏 session 是否已经结束（finished/aborted）
   * 用途：编排通道结束后，正确清除面板
   */
  function isMiniGameSessionFinished(runtimeState: Record<string, unknown> | null | undefined): boolean {
    const root = asMiniRecord(asMiniRecord(runtimeState).miniGame);
    const miniGameSession = asMiniRecord(root.session);
    const status = scalarText(miniGameSession.status);
    return status === "finished" || status === "aborted";
  }

  function hasActiveMiniGameInSessionResult(result: SessionNarrativeResult | null | undefined): boolean {
    return hasActiveMiniGameInRuntimeState(
      mergeVisibleMiniGameState(
        (result?.state || null) as Record<string, unknown> | null,
        (state.sessionDetail?.state || null) as Record<string, unknown> | null,
      ),
    );
  }

  /**
   * 判断当前会话是否仍被"阻塞型小游戏"接管。
   *
   * 作用：
   * - 语音播放结束、重试或其他自动推进入口可能绕过 `addMessage` 的即时返回判断；
   * - 只要阻塞型小游戏仍处于活动状态，就不能再调用主线 `/game/orchestration`；
   * - `task` 任务面板不算阻塞态，否则用户在任务中发言后就永远不会再触发角色编排。
   */
  function hasActiveMiniGameInCurrentSession(): boolean {
    return hasActiveMiniGameInRuntimeState((state.sessionDetail?.state || {}) as Record<string, unknown>);
  }

  /**
   * 读取当前正式会话里待继续消费的小游戏编排计划。
   *
   * 用途：
   * - 战斗等小游戏会先提交"旁白播报"一句，再把敌方回合作为 next plan 提升到 state.pendingNarrativePlan；
   * - web 端在 refreshSessionStoryInfo 之后需要显式把这条链接上，否则只会停在旁白播报，不会继续进入敌方回合；
   * - 这里只返回小游戏相关 plan，避免误把普通主线的 pendingNarrativePlan 当成小游戏链继续执行。
   */
  function getPendingMiniGameNarrativePlan(): DebugNarrativePlan | null {
    const stateRoot = asMiniRecord((state.sessionDetail?.state || null) as Record<string, unknown> | null);
    const pendingPlan = asMiniRecord(stateRoot.pendingNarrativePlan);
    const eventType = scalarText(pendingPlan.eventType);
    if (!eventType.startsWith("on_mini_game")) {
      return null;
    }
    if (eventType === "on_mini_game_finish") {
      return null;
    }
    return pendingPlan as unknown as DebugNarrativePlan;
  }

  function showRuntimeRetryMessage(message: string, run: () => Promise<void>, retryLabel = "重试") {
    const token = createRuntimeRetryToken();
    const now = Date.now();
    const retryMessage: MessageItem = {
      id: -now,
      role: "系统",
      roleType: "system",
      eventType: RUNTIME_RETRY_EVENT,
      content: message,
      createTime: now,
      meta: {
        kind: "runtime_retry",
        token,
        retryLabel,
      } satisfies RuntimeRetryMessageMeta,
    };
    runtimeRetryTask = { token, run };
    state.notice = "";
    state.activeTab = "play";
    state.messages = [...conversationMessages(), retryMessage];
  }

  function createRuntimeRetryRunner(
    task: () => Promise<void>,
    options?: {
      retryLabel?: string;
      formatErrorMessage?: (message: string) => string;
    },
  ) {
    const retryLabel = options?.retryLabel || "重试";
    const formatErrorMessage = options?.formatErrorMessage;
    return async () => {
      try {
        await task();
      } catch (error) {
        if (isBenignRuntimeCancellation(error)) {
          return;
        }
        const message = asUiErrorMessage(error);
        showRuntimeRetryMessage(
          formatErrorMessage ? formatErrorMessage(message) : message,
          createRuntimeRetryRunner(task, options),
          retryLabel,
        );
      }
    };
  }

  async function retryRuntimeFailure() {
    if (!runtimeRetryTask || runtimeRetrying) return;
    const task = runtimeRetryTask;
    runtimeRetrying = true;
    clearRuntimeRetryState();
    try {
      await task.run();
    } finally {
      runtimeRetrying = false;
    }
  }

  function saveSettings() {
    storageSet("toonflow.baseUrl", state.baseUrl.trim());
    storageSet("toonflow.token", state.token.trim());
    storageSet("toonflow.loginUsername", state.loginUsername.trim());
    storageSet("toonflow.loginPassword", state.loginPassword);
    storageSet("toonflow.userName", state.userName.trim());
    storageSet("toonflow.userId", String(state.userId || 0));
    storageSet("toonflow.accountAvatarPath", state.accountAvatarPath);
    storageSet("toonflow.accountAvatarBgPath", state.accountAvatarBgPath);
  }

  async function persistAccountAvatar() {
    if (!state.token.trim() || state.userId <= 0) return;
    await api.saveUser({
      avatarPath: state.accountAvatarPath,
      avatarBgPath: state.accountAvatarBgPath,
      avatarSourcePath: state.accountAvatarSourcePath,
    });
  }

  function clearRuntime() {
    clearRuntimeRetryState();
    clearDebugRevisitSnapshots();
    state.userName = "";
    state.userId = 0;
    state.projects = [];
    state.selectedProjectId = -1;
    state.worlds = [];
    state.sessions = [];
    state.sessionListError = "";
    state.sessionDetail = null;
    state.messages = [];
    state.currentSessionId = "";
    state.sessionOpening = false;
    state.sessionOpeningStage = "";
    state.sessionOpenError = "";
    state.sessionEndDialog = null;
    state.sessionEndDialogDetail = "";
    state.settingsPanelLoaded = false;
    state.settingsTextConfigs = [];
    state.settingsImageConfigs = [];
    state.settingsVoiceDesignConfigs = [];
    state.settingsVoiceConfigs = [];
    state.settingsEmbeddingConfigs = [];
    state.settingsAiModelMap = [];
    state.settingsTextModelList = {};
    state.storyPrompts = [];
    state.debugLoading = false;
    state.debugLoadingStage = "";
    state.notice = "";
    state.activeTab = "settings";
  }

  /**
   * 进入正式会话前统一清理章节调试态，避免播放页 watcher 误把正式会话当成调试链继续推进。
   */
  function resetDebugSessionState(options?: { clearRevisitSnapshots?: boolean }) {
    const shouldClearRevisitSnapshots = options?.clearRevisitSnapshots !== false;
    if (shouldClearRevisitSnapshots) {
      clearDebugRevisitSnapshots();
    }
    state.debugMode = false;
    state.debugLoading = false;
    state.debugLoadingStage = "";
    state.debugSessionTitle = "";
    state.debugWorldName = "";
    state.debugWorldGlobalBackground = "";
    state.debugChapterId = null;
    state.debugChapterTitle = "";
    state.debugRuntimeState = {};
    state.debugLatestPlan = null;
    state.debugStatePreview = "{}";
    state.debugEndDialog = null;
    state.debugEndDialogDetail = "";
    state.debugRevisitConversationId = "";
  }

  function resetStoryEditor() {
    Object.assign(state, createEmptyWorldState());
    state.chapters = [];
    state.selectedChapterId = null;
    state.chapterTitle = "";
    state.chapterContent = "";
    state.chapterEntryCondition = "";
    state.chapterCondition = "";
    state.chapterOpeningRole = "旁白";
    state.chapterOpeningLine = "";
    state.chapterBackground = "";
    state.chapterMusic = "";
    state.chapterMusicAutoPlay = true;
    state.chapterConditionVisible = true;
    state.chapterRuntimeOutlineAutoGenerate = true;
    state.npcRoles = [];
    state.createStep = 0;
    primeStoryEditorPersistState();
  }

  function cloneStoryEditorSnapshot(snapshot: StoryEditorSnapshot): StoryEditorSnapshot {
    return JSON.parse(JSON.stringify(snapshot)) as StoryEditorSnapshot;
  }

  function captureStoryEditorSnapshot(): StoryEditorSnapshot {
    return {
      narratorVoiceGeneratedDownloadUrl: "", playerVoiceGeneratedDownloadUrl: "",
      createStep: state.createStep,
      worldId: state.worldId,
      worldName: state.worldName,
      worldGlobalBackground: state.worldGlobalBackground,
      worldCoverPath: state.worldCoverPath,
      worldCoverBgPath: state.worldCoverBgPath,
      playerName: state.playerName,
      playerDesc: state.playerDesc,
      playerImagePrompt: state.playerImagePrompt,
      playerVoice: state.playerVoice,
      playerVoicePresetId: state.playerVoicePresetId,
      playerVoiceMode: state.playerVoiceMode,
      playerVoiceReferenceAudioPath: state.playerVoiceReferenceAudioPath,
      playerVoiceReferenceAudioName: state.playerVoiceReferenceAudioName,
      playerVoiceReferenceText: state.playerVoiceReferenceText,
      playerVoicePromptText: state.playerVoicePromptText,
      playerVoiceMixVoices: JSON.parse(JSON.stringify(state.playerVoiceMixVoices || [])) as VoiceMixItem[],
      narratorName: state.narratorName,
      narratorVoice: state.narratorVoice,
      narratorVoicePresetId: state.narratorVoicePresetId,
      narratorVoiceMode: state.narratorVoiceMode,
      narratorVoiceReferenceAudioPath: state.narratorVoiceReferenceAudioPath,
      narratorVoiceReferenceAudioName: state.narratorVoiceReferenceAudioName,
      narratorVoiceReferenceText: state.narratorVoiceReferenceText,
      narratorVoicePromptText: state.narratorVoicePromptText,
      narratorVoiceMixVoices: JSON.parse(JSON.stringify(state.narratorVoiceMixVoices || [])) as VoiceMixItem[],
      intro: state.intro,
      globalBackground: state.globalBackground,
      allowRoleView: state.allowRoleView,
      allowChatShare: state.allowChatShare,
      worldPublishStatus: state.worldPublishStatus,
      npcRoles: JSON.parse(JSON.stringify(state.npcRoles || [])) as StoryRole[],
      chapters: JSON.parse(JSON.stringify(state.chapters || [])) as ChapterItem[],
      selectedChapterId: state.selectedChapterId,
      chapterTitle: state.chapterTitle,
      chapterContent: state.chapterContent,
      chapterEntryCondition: state.chapterEntryCondition,
      chapterCondition: state.chapterCondition,
      chapterOpeningRole: state.chapterOpeningRole,
      chapterOpeningLine: state.chapterOpeningLine,
      chapterBackground: state.chapterBackground,
      chapterMusic: state.chapterMusic,
      chapterMusicAutoPlay: state.chapterMusicAutoPlay,
      chapterConditionVisible: state.chapterConditionVisible,
      chapterRuntimeOutlineAutoGenerate: state.chapterRuntimeOutlineAutoGenerate,
      chapterRuntimeOutlineText: state.chapterRuntimeOutlineText
    };
  }

  function applyStoryEditorSnapshot(snapshot: StoryEditorSnapshot) {
    editorPersistMuted = true;
    const extractedOpening = extractOpeningContentParts(snapshot.chapterContent);
    const snapshotOpeningRole =
      normalizeScalarEditorText(snapshot.chapterOpeningRole).trim() ||
      extractedOpening?.role ||
      snapshot.narratorName ||
      "旁白";
    const snapshotOpeningLine =
      normalizeScalarEditorText(snapshot.chapterOpeningLine).trim() ||
      extractedOpening?.line ||
      "";
    const normalizedChapter = normalizeOpeningEditorFields(
      snapshotOpeningRole,
      snapshotOpeningLine,
      stripOpeningPrefix(snapshot.chapterContent, snapshotOpeningRole, snapshotOpeningLine),
    );
    state.createStep = snapshot.createStep;
    state.worldId = snapshot.worldId;
    state.worldName = snapshot.worldName;
    state.worldGlobalBackground = snapshot.worldGlobalBackground;
    state.worldCoverPath = snapshot.worldCoverPath;
    state.worldCoverBgPath = snapshot.worldCoverBgPath;
    state.playerName = snapshot.playerName;
    state.playerDesc = snapshot.playerDesc;
    state.playerImagePrompt = snapshot.playerImagePrompt || "";
    state.playerVoice = snapshot.playerVoice;
    state.playerVoicePresetId = snapshot.playerVoicePresetId;
    state.playerVoiceMode = snapshot.playerVoiceMode;
    state.playerVoiceReferenceAudioPath = snapshot.playerVoiceReferenceAudioPath;
    state.playerVoiceReferenceAudioName = snapshot.playerVoiceReferenceAudioName;
    state.playerVoiceReferenceText = snapshot.playerVoiceReferenceText;
    state.playerVoicePromptText = snapshot.playerVoicePromptText;
    state.playerVoiceMixVoices = JSON.parse(JSON.stringify(snapshot.playerVoiceMixVoices || [])) as VoiceMixItem[];
    state.narratorName = snapshot.narratorName;
    state.narratorVoice = snapshot.narratorVoice;
    state.narratorVoicePresetId = snapshot.narratorVoicePresetId;
    state.narratorVoiceMode = snapshot.narratorVoiceMode;
    state.narratorVoiceReferenceAudioPath = snapshot.narratorVoiceReferenceAudioPath;
    state.narratorVoiceReferenceAudioName = snapshot.narratorVoiceReferenceAudioName;
    state.narratorVoiceReferenceText = snapshot.narratorVoiceReferenceText;
    state.narratorVoicePromptText = snapshot.narratorVoicePromptText;
    state.narratorVoiceMixVoices = JSON.parse(JSON.stringify(snapshot.narratorVoiceMixVoices || [])) as VoiceMixItem[];
    state.intro = snapshot.intro || "";
    state.globalBackground = snapshot.globalBackground;
    state.allowRoleView = snapshot.allowRoleView;
    state.allowChatShare = snapshot.allowChatShare;
    state.worldPublishStatus = snapshot.worldPublishStatus;
    state.npcRoles = (JSON.parse(JSON.stringify(snapshot.npcRoles || [])) as StoryRole[]).map(stripRoleVoiceConfig);
    state.chapters = JSON.parse(JSON.stringify(snapshot.chapters || [])) as ChapterItem[];
    state.selectedChapterId = snapshot.selectedChapterId;
    const selectedSort = state.selectedChapterId
      ? Number(state.chapters.find((item) => item.id === state.selectedChapterId)?.sort || 0)
      : 0;
    state.chapterTitle = normalizeDisplayChapterTitle(snapshot.chapterTitle, selectedSort);
    state.chapterContent = normalizedChapter.content;
    state.chapterEntryCondition = normalizeConditionEditorText(snapshot.chapterEntryCondition);
    state.chapterCondition = normalizeConditionEditorText(snapshot.chapterCondition);
    state.chapterOpeningRole = normalizedChapter.openingRole;
    state.chapterOpeningLine = normalizedChapter.openingLine;
    state.chapterBackground = snapshot.chapterBackground;
    state.chapterMusic = snapshot.chapterMusic;
    state.chapterMusicAutoPlay = snapshot.chapterMusicAutoPlay ?? true;
    state.chapterConditionVisible = snapshot.chapterConditionVisible;
    state.chapterRuntimeOutlineAutoGenerate = snapshot.chapterRuntimeOutlineAutoGenerate ?? true;
    state.chapterRuntimeOutlineText = normalizeRuntimeOutlineEditorText(snapshot.chapterRuntimeOutlineText);
    window.setTimeout(() => {
      editorPersistMuted = false;
    }, 0);
  }

  function hasPersistableStoryEditorContent(snapshot = captureStoryEditorSnapshot()): boolean {
    if (snapshot.worldId > 0) return true;
    if (snapshot.worldName.trim() || snapshot.worldGlobalBackground.trim()) return true;
    if (snapshot.worldCoverPath.trim() || snapshot.playerDesc.trim() || snapshot.globalBackground.trim()) return true;
    if (snapshot.chapterTitle.trim() || snapshot.chapterContent.trim() || snapshot.chapterOpeningLine.trim()) return true;
    if (snapshot.chapterEntryCondition.trim() || snapshot.chapterCondition.trim()) return true;
    if (snapshot.chapterRuntimeOutlineAutoGenerate !== true) return true;
    if (snapshot.chapterRuntimeOutlineText.trim()) return true;
    if (snapshot.chapterBackground.trim() || snapshot.chapterMusic.trim()) return true;
    if (snapshot.chapterMusicAutoPlay !== true) return true;
    return snapshot.npcRoles.some((role) =>
      [
        role.name,
        role.description,
        role.avatarPath,
        role.avatarBgPath,
        role.voice,
        role.sample,
      ].some((value) => String(value || "").trim().length > 0),
    );
  }

  function cancelStoryEditorAutoPersist() {
    if (editorAutoPersistTimer) {
      window.clearTimeout(editorAutoPersistTimer);
      editorAutoPersistTimer = null;
    }
  }

  function primeStoryEditorPersistState(clearUndo = true) {
    cancelStoryEditorAutoPersist();
    lastPersistedEditorSnapshot = captureStoryEditorSnapshot();
    lastPersistedEditorSignature = JSON.stringify(lastPersistedEditorSnapshot);
    if (clearUndo) {
      undoEditorSnapshot = null;
    }
  }

  function canUndoStoryAutoPersist(): boolean {
    return !!undoEditorSnapshot;
  }

  async function autoPersistStoryEditor() {
    if (editorPersistMuted || state.loading || state.activeTab !== "create" || state.selectedProjectId <= 0) return;
    const current = captureStoryEditorSnapshot();
    if (!hasPersistableStoryEditorContent(current)) return;
    const currentSignature = JSON.stringify(current);
    if (currentSignature === lastPersistedEditorSignature) return;
    const previous = lastPersistedEditorSnapshot ? cloneStoryEditorSnapshot(lastPersistedEditorSnapshot) : null;
    editorPersistMuted = true;
    try {
      await saveStoryEditor(null, false, null);
      lastPersistedEditorSnapshot = captureStoryEditorSnapshot();
      lastPersistedEditorSignature = JSON.stringify(lastPersistedEditorSnapshot);
      undoEditorSnapshot = previous;
    } finally {
      editorPersistMuted = false;
    }
  }

  function scheduleStoryEditorAutoPersist(delayMs = 900) {
    if (editorPersistMuted || state.loading || state.activeTab !== "create") return;
    const snapshot = captureStoryEditorSnapshot();
    if (!hasPersistableStoryEditorContent(snapshot)) return;
    if (JSON.stringify(snapshot) === lastPersistedEditorSignature) return;
    cancelStoryEditorAutoPersist();
    editorAutoPersistTimer = window.setTimeout(() => {
      void autoPersistStoryEditor();
    }, delayMs);
  }

  async function undoStoryAutoPersist() {
    if (!undoEditorSnapshot) return;
    const target = cloneStoryEditorSnapshot(undoEditorSnapshot);
    undoEditorSnapshot = null;
    applyStoryEditorSnapshot(target);
    editorPersistMuted = true;
    try {
      await saveStoryEditor(null, false, "已撤回到上一次自动保存前");
      lastPersistedEditorSnapshot = captureStoryEditorSnapshot();
      lastPersistedEditorSignature = JSON.stringify(lastPersistedEditorSnapshot);
    } finally {
      editorPersistMuted = false;
    }
  }

  function worldPublishStatus(world: WorldItem | null | undefined): string {
    return String(world?.publishStatus || world?.settings?.publishStatus || "draft").trim().toLowerCase();
  }

  function isWorldPublished(world: WorldItem): boolean {
    return worldPublishStatus(world) === "published";
  }

  // "我的作品"需要把发布过程中的故事放在已发布分区里，而大厅/推荐仍只认真正已发布。
  function isWorldInPublishedLane(world: WorldItem): boolean {
    return ["published", "publishing", "publish_failed"].includes(worldPublishStatus(world));
  }

  function worldPublishStatusLabel(world: WorldItem): string {
    switch (worldPublishStatus(world)) {
      case "publishing":
        return "发布中";
      case "publish_failed":
        return "发布失败";
      case "published":
        return "已发布";
      default:
        return "草稿";
    }
  }

  function worldCoverPath(world: WorldItem | null | undefined): string {
    if (!world) return "";
    return resolveMediaUrl(
      state.baseUrl,
      String(world.coverPath || world.settings?.coverPath || world.settings?.coverBgPath || "").trim(),
    );
  }

  function resolveMediaPath(path: string): string {
    return resolveMediaUrl(state.baseUrl, path);
  }

  function selectedProjectName(): string {
    const current = state.projects.find((item) => item.id === state.selectedProjectId);
    if (current?.name) return current.name;
    if (state.selectedProjectNameCache.trim()) return state.selectedProjectNameCache.trim();
    return state.projects[0]?.name || "";
  }

  function selectedProjectIntro(): string {
    const current = state.projects.find((item) => item.id === state.selectedProjectId);
    return current?.intro || state.projects[0]?.intro || "";
  }

  function worldsForSelectedProject(): WorldItem[] {
    if (state.selectedProjectId <= 0) return state.worlds;
    return state.worlds.filter((item) => item.projectId === state.selectedProjectId);
  }

  /**
   * "我的"页只能展示当前账号真正拥有的故事。
   * 全局 worlds 里会混入大厅/推荐需要的公开已发布故事，所以这里必须再按可编辑权限过滤一层，
   * 避免别人的公开作品误出现在"我的作品"里。
   */
  function ownedWorldsForSelectedProject(): WorldItem[] {
    return worldsForSelectedProject().filter((item) => canEditWorld(item));
  }

  function publishedWorldsForSelectedProject(): WorldItem[] {
    return ownedWorldsForSelectedProject().filter((item) => isWorldInPublishedLane(item));
  }

  function draftWorldsForSelectedProject(): WorldItem[] {
    return ownedWorldsForSelectedProject().filter((item) => !isWorldInPublishedLane(item));
  }

  function allPublishedWorlds(): WorldItem[] {
    return state.worlds.filter((item) => isWorldPublished(item));
  }

  function playablePublishedWorlds(): WorldItem[] {
    return allPublishedWorlds().filter((item) => (item.chapterCount || 0) > 0);
  }

  function canEditWorld(world: WorldItem | null | undefined): boolean {
    if (!world) return false;
    const projectId = Number(world.projectId || 0);
    if (!Number.isFinite(projectId) || projectId <= 0) return false;
    return state.projects.some((item) => Number(item.id || 0) === projectId);
  }

  function refreshRecommendedWorld() {
    const pool = playablePublishedWorlds();
    if (!pool.length) {
      state.homeRecommendWorldId = 0;
      storageSet("toonflow.homeRecommendWorldId", "0");
      return;
    }
    const currentId = Number(state.homeRecommendWorldId || 0);
    const candidates = pool.filter((item) => Number(item.id || 0) !== currentId);
    const source = candidates.length ? candidates : pool;
    const picked = source[Math.floor(Math.random() * source.length)] || pool[0];
    state.homeRecommendWorldId = Number(picked?.id || 0);
    storageSet("toonflow.homeRecommendWorldId", String(state.homeRecommendWorldId || 0));
  }

  function recommendedWorld(): WorldItem | null {
    const list = playablePublishedWorlds();
    if (!list.length) return null;
    const picked = list.find((item) => Number(item.id || 0) === Number(state.homeRecommendWorldId || 0));
    return picked || list[0] || null;
  }

  function filteredHallWorlds(): WorldItem[] {
    const keyword = state.hallKeyword.trim().toLowerCase();
    const base = allPublishedWorlds();
    return base.filter((item) => {
      const matchesKeyword =
        !keyword ||
        [item.name, item.intro, item.settings?.globalBackground || ""].some((text) => String(text || "").toLowerCase().includes(keyword));
      const hasChapter = (item.chapterCount || 0) > 0;
      if (state.hallCategory === "hasChapter" && !hasChapter) return false;
      if (state.hallCategory === "noChapter" && hasChapter) return false;
      return matchesKeyword;
    });
  }

  function mentionRoleNames(): string[] {
    const names = [state.playerName || "用户", state.narratorName || "旁白", ...state.npcRoles.map((item) => item.name)];
    return Array.from(new Set(names.filter(Boolean)));
  }

  function appendGlobalMention(role: string) {
    const trimmed = role.trim();
    if (!trimmed) return;
    const prefix = state.globalBackground.trim().length ? " " : "";
    state.globalBackground = `${state.globalBackground}${prefix}@${trimmed} `;
  }

  function appendChapterMention(role: string) {
    const trimmed = role.trim();
    if (!trimmed) return;
    const prefix = state.chapterContent.trim().length ? " " : "";
    state.chapterContent = `${state.chapterContent}${prefix}@${trimmed} `;
  }

  function orderedChapters(): ChapterItem[] {
    return [...state.chapters].sort((a, b) => {
      const sortA = Number(a.sort || 0);
      const sortB = Number(b.sort || 0);
      if (sortA !== sortB) return sortA - sortB;
      return Number(a.id || 0) - Number(b.id || 0);
    });
  }

  function buildEditorChapterSnapshot(): ChapterItem | null {
    const normalizedTitle = normalizeScalarEditorText(state.chapterTitle).trim();
    const normalizedBody = stripOpeningPrefix(
      state.chapterContent,
      state.chapterOpeningRole,
      state.chapterOpeningLine,
    ).trim();
    const normalizedOpeningRole =
      normalizeScalarEditorText(state.chapterOpeningRole).trim() ||
      state.narratorName ||
      "旁白";
    const normalizedOpeningLine = normalizeScalarEditorText(state.chapterOpeningLine).trim();
    const normalizedConditionText = normalizeConditionEditorText(state.chapterCondition);
    const normalizedEntryConditionText = normalizeConditionEditorText(state.chapterEntryCondition);
    const draftSort = state.selectedChapterId
      ? state.chapters.find((item) => item.id === state.selectedChapterId)?.sort || 0
      : Math.max(0, ...state.chapters.map((item) => Number(item.sort || 0))) + 1;
    const hasContent =
      normalizedTitle.length > 0 ||
      normalizedBody.length > 0 ||
      normalizedOpeningLine.length > 0 ||
      normalizedConditionText.length > 0 ||
      normalizedEntryConditionText.length > 0 ||
      normalizeScalarEditorText(state.chapterBackground).trim().length > 0 ||
      normalizeScalarEditorText(state.chapterMusic).trim().length > 0;
    if (!hasContent || draftSort <= 0) return null;
    return {
      id: state.selectedChapterId || -Date.now(),
      worldId: state.worldId || undefined,
      title: normalizedTitle || `第 ${draftSort} 章`,
      content: buildPersistedChapterContent(
        normalizedBody,
        normalizedOpeningRole,
        normalizedOpeningLine,
        state.narratorName || "旁白",
      ),
      entryCondition: safeJsonParse(normalizedEntryConditionText, normalizedEntryConditionText || null),
      completionCondition: safeJsonParse(normalizedConditionText, normalizedConditionText || null),
      sort: draftSort,
      status: state.worldPublishStatus || "draft",
      backgroundPath: normalizeScalarEditorText(state.chapterBackground).trim(),
      openingRole: normalizedOpeningRole,
      openingText: normalizedOpeningLine,
      bgmPath: normalizeScalarEditorText(state.chapterMusic).trim(),
      // 调试启动前会先把编辑器中的章节草稿重新塞回 state.chapters；
      // 这里必须带上 bgmAutoPlay，否则未勾选会被覆盖成 undefined，
      // 播放页再按"未配置=默认开启"处理，导致章节调试里背景音乐被错误自动播放。
      bgmAutoPlay: state.chapterMusicAutoPlay,
      showCompletionCondition: state.chapterConditionVisible,
    };
  }

  function getDebugChapterIndex(): number {
    const list = orderedChapters();
    if (!list.length) return -1;
    if (state.debugChapterId) {
      const found = list.findIndex((item) => item.id === state.debugChapterId);
      if (found >= 0) return found;
    }
    if (state.selectedChapterId) {
      const found = list.findIndex((item) => item.id === state.selectedChapterId);
      if (found >= 0) return found;
    }
    return 0;
  }

  function syncDebugChapter(index: number): ChapterItem | null {
    const list = orderedChapters();
    const chapter = list[index] || null;
    if (!chapter) {
      state.debugChapterId = null;
      state.debugChapterTitle = "当前章节";
      state.debugRuntimeState = {
        worldId: state.worldId,
        chapterId: null,
        player: state.playerName,
        narrator: state.narratorName,
      };
      state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
      return null;
    }
    state.debugEndDialog = null;
    state.debugChapterId = chapter.id;
    state.debugChapterTitle = normalizeDisplayChapterTitle(chapter.title, chapter.sort || index + 1) || "当前章节";
    state.debugRuntimeState = {
      ...state.debugRuntimeState,
      worldId: state.worldId,
      chapterId: chapter.id,
      chapterTitle: normalizeDisplayChapterTitle(chapter.title, chapter.sort || index + 1),
      player: state.playerName,
      narrator: state.narratorName,
    };
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
    return chapter;
  }

  function buildDebugChapterSummary(chapter: ChapterItem): string {
    const extractedOpening = extractOpeningContentParts(chapter.content);
    const openingRole = normalizeScalarEditorText(chapter.openingRole).trim() || extractedOpening?.role || state.narratorName || "旁白";
    const openingLine = normalizeScalarEditorText(chapter.openingText).trim() || extractedOpening?.line || "";
    if (openingLine) {
      return openingLine;
    }
    const chapterBody = stripLeadingOpeningArtifacts(chapter.content, openingRole, openingLine).trim();
    if (chapterBody) {
      return chapterBody.split(/\r?\n+/).map((item) => item.trim()).filter(Boolean)[0] || chapterBody.slice(0, 80);
    }
    return "";
  }

  function debugChapterContent(): ChapterItem | null {
    const list = orderedChapters();
    const index = getDebugChapterIndex();
    return list[index] || null;
  }

  function hasEffectiveCondition(input: unknown): boolean {
    if (input === null || input === undefined) return false;
    if (typeof input === "string") return input.trim().length > 0;
    if (Array.isArray(input)) return input.length > 0;
    if (typeof input === "object") return Object.keys(input as Record<string, unknown>).length > 0;
    return true;
  }

  function readConditionValue(source: Record<string, unknown>, fieldRaw: unknown): unknown {
    const field = String(fieldRaw || "").trim();
    if (!field) return undefined;
    if (field === "message" || field === "message.content") return source.messageContent;
    if (field === "event" || field === "eventType") return source.eventType;
    if (field.startsWith("state.")) {
      return field.slice("state.".length).split(".").reduce((acc: unknown, key) => {
        if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
        return undefined;
      }, source.state);
    }
    if (field.startsWith("meta.")) {
      return field.slice("meta.".length).split(".").reduce((acc: unknown, key) => {
        if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
        return undefined;
      }, source.meta);
    }
    return field.split(".").reduce((acc: unknown, key) => {
      if (acc && typeof acc === "object") return (acc as Record<string, unknown>)[key];
      return undefined;
    }, source.state);
  }

  function compareConditionValue(left: unknown, right: unknown, op: string): boolean {
    if (op === "contains") {
      if (Array.isArray(left)) return left.some((item) => String(item).includes(String(right)));
      return String(left ?? "").includes(String(right ?? ""));
    }
    if (op === "equals") {
      if (Array.isArray(left)) return left.some((item) => String(item) === String(right));
      return String(left ?? "") === String(right ?? "");
    }
    if (op === "in") {
      if (Array.isArray(right)) return right.some((item) => String(item) === String(left));
      return String(right ?? "").includes(String(left ?? ""));
    }
    const leftNum = Number(left);
    const rightNum = Number(right);
    if (!Number.isFinite(leftNum) || !Number.isFinite(rightNum)) return false;
    if (op === "gt") return leftNum > rightNum;
    if (op === "gte") return leftNum >= rightNum;
    if (op === "lt") return leftNum < rightNum;
    if (op === "lte") return leftNum <= rightNum;
    return false;
  }

  function evaluateDebugCondition(input: unknown, ctx: { state: Record<string, unknown>; messageContent: string; eventType: string; meta: Record<string, unknown> }): boolean {
    if (input === null || input === undefined) return true;
    if (typeof input === "boolean") return input;
    if (typeof input === "string") {
      const text = input.trim();
      if (!text) return true;
      return ctx.messageContent.includes(text);
    }
    if (Array.isArray(input)) {
      return input.every((item) => evaluateDebugCondition(item, ctx));
    }
    if (typeof input !== "object") return false;
    const condition = input as Record<string, unknown>;
    const op = String(condition.type || condition.op || "equals").trim().toLowerCase();
    if (op === "always") return true;
    if (op === "and") {
      const list = Array.isArray(condition.conditions) ? condition.conditions : [];
      return list.every((item) => evaluateDebugCondition(item, ctx));
    }
    if (op === "or") {
      const list = Array.isArray(condition.conditions) ? condition.conditions : [];
      return list.some((item) => evaluateDebugCondition(item, ctx));
    }
    if (op === "not") {
      const child = condition.condition ?? (Array.isArray(condition.conditions) ? condition.conditions[0] : null);
      return !evaluateDebugCondition(child, ctx);
    }
    const left = readConditionValue({ state: ctx.state, messageContent: ctx.messageContent, eventType: ctx.eventType, meta: ctx.meta }, condition.field ?? condition.left);
    const right = condition.value ?? condition.right;
    return compareConditionValue(left, right, op);
  }

  function extractDebugOutcome(input: unknown): DebugChapterResult {
    if (!input || typeof input !== "object" || Array.isArray(input)) return "success";
    const raw = String(
      (input as Record<string, unknown>).result ??
        (input as Record<string, unknown>).status ??
        (input as Record<string, unknown>).outcome ??
        (input as Record<string, unknown>).onMatched ??
        "success",
    ).trim().toLowerCase();
    return ["failed", "fail", "failure", "lose", "dead"].includes(raw) ? "failed" : "success";
  }

  function extractDebugNextChapterId(input: unknown): number | null {
    if (!input || typeof input !== "object" || Array.isArray(input)) return null;
    const raw = (input as Record<string, unknown>).nextChapterId ?? (input as Record<string, unknown>).nextChapter;
    const id = Number(raw);
    return Number.isFinite(id) && id > 0 ? id : null;
  }

  function evaluateDebugConditionNode(input: unknown, latestMessage: string, currentChapter: ChapterItem): boolean {
    if (input === null || input === undefined) return false;
    if (Array.isArray(input)) {
      if (!input.length) return false;
      return input.some((item) => evaluateDebugConditionNode(item, latestMessage, currentChapter));
    }
    if (typeof input === "string") {
      const token = input.trim();
      if (!token) return false;
      return latestMessage.toLowerCase().includes(token.toLowerCase());
    }
    if (typeof input !== "object") return false;
    const node = input as Record<string, unknown>;
    if (Array.isArray(node.all)) {
      return node.all.length > 0 && node.all.every((item) => evaluateDebugConditionNode(item, latestMessage, currentChapter));
    }
    if (Array.isArray(node.any)) {
      return node.any.length > 0 && node.any.some((item) => evaluateDebugConditionNode(item, latestMessage, currentChapter));
    }
    if (node.not !== undefined) {
      return !evaluateDebugConditionNode(node.not, latestMessage, currentChapter);
    }
    const type = String(node.type ?? "contains").trim().toLowerCase();
    const field = String(node.field ?? "message").trim().toLowerCase();
    const value = String(node.value ?? "").trim();
    const fullText = state.messages.map((item) => item.content).join("\n");
    const target = (() => {
      if (["message", "latest", "latest_message"].includes(field)) return latestMessage;
      if (["messages", "history", "full", "all"].includes(field)) return fullText;
      if (["chapter", "chapter_title"].includes(field)) return currentChapter.title || "";
      if (field === "chapter_content") return currentChapter.content || "";
      return latestMessage;
    })();
    if (!value && !["length_gte", "lengthgte", "length_lte", "lengthlte"].includes(type)) return false;
    switch (type) {
      case "contains":
        return target.toLowerCase().includes(value.toLowerCase());
      case "not_contains":
      case "notcontains":
        return !target.toLowerCase().includes(value.toLowerCase());
      case "equals":
      case "eq":
        return target.trim().toLowerCase() === value.toLowerCase();
      case "not_equals":
      case "neq":
        return target.trim().toLowerCase() !== value.toLowerCase();
      case "regex":
        try {
          return new RegExp(value, "i").test(target);
        } catch {
          return false;
        }
      case "length_gte":
      case "lengthgte":
        return target.length >= Number(value || Number.MAX_SAFE_INTEGER);
      case "length_lte":
      case "lengthlte":
        return target.length <= Number(value || Number.MIN_SAFE_INTEGER);
      default:
        return target.toLowerCase().includes(value.toLowerCase());
    }
  }

  function resolveNextDebugChapter(currentChapterId: number, explicitNextId: number | null): ChapterItem | null {
    const list = orderedChapters();
    if (explicitNextId && explicitNextId > 0) {
      const explicit = list.find((item) => item.id === explicitNextId);
      if (explicit) return explicit;
    }
    const currentIndex = list.findIndex((item) => item.id === currentChapterId);
    if (currentIndex < 0) return null;
    return list[currentIndex + 1] || null;
  }

  function evaluateDebugChapterResult(chapter: ChapterItem, latestMessage: string): { result: DebugChapterResult; nextChapterId: number | null } {
    const condition = chapter.completionCondition;
    if (!hasEffectiveCondition(condition)) {
      return { result: "continue", nextChapterId: null };
    }
    if (condition && typeof condition === "object" && !Array.isArray(condition)) {
      const node = condition as Record<string, unknown>;
      const failureNode = node.failure ?? node.failed ?? node.fail;
      if (failureNode !== undefined && evaluateDebugConditionNode(failureNode, latestMessage, chapter)) {
        return { result: "failed", nextChapterId: extractDebugNextChapterId(node) };
      }
      const successNode = node.success ?? node.pass;
      if (successNode !== undefined && evaluateDebugConditionNode(successNode, latestMessage, chapter)) {
        return { result: "success", nextChapterId: extractDebugNextChapterId(node) };
      }
    }
    const matched = evaluateDebugConditionNode(condition, latestMessage, chapter);
    if (!matched) {
      return { result: "continue", nextChapterId: null };
    }
    return {
      result: extractDebugOutcome(condition),
      nextChapterId: extractDebugNextChapterId(condition),
    };
  }

  function advanceDebugChapterIfNeeded(messageContent: string) {
    const currentChapter = debugChapterContent();
    if (!currentChapter) {
      state.debugEndDialog = "当前没有章节可调试";
      return;
    }
    const decision = evaluateDebugChapterResult(currentChapter, messageContent);
    if (decision.result === "continue") return;
    if (decision.result === "failed") {
      state.messages.push({
        id: Date.now(),
        role: state.narratorName || "旁白",
        roleType: "narrator",
        eventType: "on_debug_failed",
        content: `章节《${currentChapter.title || "当前章节"}》判定失败，调试结束。`,
        createTime: Date.now(),
      });
      state.debugEndDialog = "已失败";
      return;
    }
    const nextChapter = resolveNextDebugChapter(currentChapter.id, decision.nextChapterId);
    if (!nextChapter) {
      state.messages.push({
        id: Date.now(),
        role: state.narratorName || "旁白",
        roleType: "narrator",
        eventType: "on_debug_complete",
        content: `章节《${currentChapter.title || "当前章节"}》完成，故事已完结。`,
        createTime: Date.now(),
      });
      state.debugEndDialog = "已完结";
      return;
    }
    syncDebugChapter(orderedChapters().findIndex((item) => item.id === nextChapter.id));
    const summary = buildDebugChapterSummary(nextChapter);
    if (summary) {
      state.messages.push({
        id: Date.now(),
        role: state.narratorName || "旁白",
        roleType: "narrator",
        eventType: "on_debug_next_chapter",
        content: summary,
        createTime: Date.now(),
      });
    }
  }

  function jumpDebugChapter(step: number) {
    const list = orderedChapters();
    if (!list.length) {
      state.debugEndDialog = "当前没有章节可调试";
      return;
    }
    const currentIndex = getDebugChapterIndex();
    const nextIndex = currentIndex < 0 ? 0 : currentIndex + step;
    if (nextIndex < 0 || nextIndex >= list.length) {
      state.debugEndDialog = step > 0 ? "已完结" : "已回到起始章节";
      return;
    }
    syncDebugChapter(nextIndex);
    state.messages.push({
      id: Date.now(),
      role: state.narratorName || "旁白",
      roleType: "narrator",
      eventType: "on_debug_jump_chapter",
      content: `已切换到《${list[nextIndex].title || `章节 ${list[nextIndex].sort || nextIndex + 1}`}》。`,
      createTime: Date.now(),
    });
  }

  function normalizeMixVoices(input: VoiceMixItem[]): VoiceMixItem[] {
    return input
      .filter((item) => item.voiceId.trim())
      .map((item) => ({
        voiceId: item.voiceId,
        weight: Number.isFinite(Number(item.weight)) ? Number(item.weight) : 0.7,
      }));
  }

  function setPlayerVoiceBinding(binding: VoiceBindingDraft) {
    state.playerVoice = binding.label;
    state.playerVoicePresetId = binding.presetId || "";
    state.playerVoiceMode = binding.mode || "text";
    state.playerVoiceReferenceAudioPath = binding.referenceAudioPath || "";
    state.playerVoiceReferenceAudioName = binding.referenceAudioName || "";
    state.playerVoiceReferenceText = binding.referenceText || "";
    state.playerVoicePromptText = binding.promptText || "";
    state.playerVoiceMixVoices = normalizeMixVoices(binding.mixVoices || []);
    state.playerVoiceGeneratedDownloadUrl = binding.generatedDownloadUrl || "";
  }

  function setNarratorVoiceBinding(binding: VoiceBindingDraft) {
    state.narratorVoice = binding.label;
    state.narratorVoicePresetId = binding.presetId || "";
    state.narratorVoiceMode = binding.mode || "text";
    state.narratorVoiceReferenceAudioPath = binding.referenceAudioPath || "";
    state.narratorVoiceReferenceAudioName = binding.referenceAudioName || "";
    state.narratorVoiceReferenceText = binding.referenceText || "";
    state.narratorVoicePromptText = binding.promptText || "";
    state.narratorVoiceMixVoices = normalizeMixVoices(binding.mixVoices || []);
    state.narratorVoiceGeneratedDownloadUrl = binding.generatedDownloadUrl || "";
  }

  function setNpcRoleVoice(index: number, binding: VoiceBindingDraft) {
    const role = state.npcRoles[index];
    if (!role) return;
    role.voice = binding.label;
    role.voicePresetId = binding.presetId || "";
    role.voiceMode = binding.mode || "text";
    role.voiceReferenceAudioPath = binding.referenceAudioPath || "";
    role.voiceReferenceAudioName = binding.referenceAudioName || "";
    role.voiceReferenceText = binding.referenceText || "";
    role.voicePromptText = binding.promptText || "";
    role.voiceMixVoices = normalizeMixVoices(binding.mixVoices || []);
    role.voiceGeneratedDownloadUrl = binding.generatedDownloadUrl || "";
  }

  function setNpcRoleAvatar(index: number, avatarPath: string, avatarBgPath = "") {
    const role = state.npcRoles[index];
    if (!role) return;
    role.avatarPath = avatarPath;
    role.avatarBgPath = avatarBgPath;
  }

  function setNpcRoleName(index: number, name: string) {
    const role = state.npcRoles[index];
    if (!role) return;
    role.name = name;
  }

  function setNpcRoleDescription(index: number, description: string) {
    const role = state.npcRoles[index];
    if (!role) return;
    role.description = description;
  }

  function setNpcRoleSample(index: number, sample: string) {
    const role = state.npcRoles[index];
    if (!role) return;
    role.sample = sample;
  }

  function addNpcRole() {
    state.npcRoles.push({
      id: `npc_${Date.now()}_${Math.random().toString(16).slice(2, 8)}`,
      roleType: "npc",
      name: "新角色",
      avatarPath: "",
      avatarBgPath: "",
      description: "",
      voice: "",
      voiceMode: "text",
      voicePresetId: "",
      voiceReferenceAudioPath: "",
      voiceReferenceAudioName: "",
      voiceReferenceText: "",
      voicePromptText: "",
      voiceMixVoices: [],
      sample: "",
      parameterCardJson: null,
    });
  }

  function removeNpcRole(index: number) {
    state.npcRoles.splice(index, 1);
  }

  async function fetchVoiceModels() {
    WebDebugLogUtil.log("[voiceModels] fetchVoiceModels:",state.voiceModels);
    if (state.voiceLoading || state.voiceModels.length) return;
    state.voiceLoading = true;
    try {
      state.voiceModels = (await api.getVoiceModels()).map(normalizeVoiceModelConfig).filter((item) => {
        const modelType = String(item.modelType || "").trim();
        WebDebugLogUtil.log("[voiceModels] voiceModels:",modelType);
        return !modelType || modelType === "tts";
      });
      if (state.notice.startsWith("加载音色模型失败")) {
        state.notice = "";
      }
    } catch (err) {
      state.notice = `加载音色模型失败: ${(err as Error).message}`;
    } finally {
      state.voiceLoading = false;
    }
  }

  async function fetchVoicePresets(configId: number | null | undefined): Promise<VoicePresetItem[]> {
    const key = Number(configId || 0);
    if (!key) return [];
    if (state.voicePresetsCache[key]) return state.voicePresetsCache[key];
    try {
      const list = await api.getVoicePresets(key);
      state.voicePresetsCache[key] = list;
      if (state.notice.startsWith("加载音色列表失败")) {
        state.notice = "";
      }
      return list;
    } catch (err) {
      state.notice = `加载音色列表失败: ${(err as Error).message}`;
      return [];
    }
  }

  function voicePresetsForConfig(configId: number | null | undefined): VoicePresetItem[] {
    const key = Number(configId || 0);
    return key && state.voicePresetsCache[key] ? state.voicePresetsCache[key] : [];
  }

  // ===== 语音合成「分段」配置 =====

  /** 语音分段默认值：按标点符号、长句 100 字兜底（与未配置的存量模型行为一致） */
  const VOICE_SEGMENT_DEFAULTS = { mode: "punctuation" as "punctuation" | "chars", maxChars: 100 };

  /** 轻量拉取语音模型列表的去重句柄（避免游玩时并发重复请求） */
  let voiceSegmentConfigsInflight: Promise<void> | null = null;

  /**
   * 轻量加载语音模型配置（含分段字段），供游玩时兜底与刷新。
   * 设置面板数据（settingsVoiceConfigs / settingsAiModelMap）只在设置页/绑定弹窗加载；
   * 直接进游戏开语音时走这里补一次。
   * 注意：除语音模型列表外还需拉槽位绑定映射——角色未绑专属音色时
   * voiceSegmentConfigFor 要靠「语音生成」槽位的 configId 做回退。
   * force=true 时强制刷新（用户在设置页改过 TTS 分段配置后，游玩侧要能立即生效）。
   */
  async function ensureVoiceSegmentConfigs(force = false): Promise<void> {
    if (state.settingsPanelLoaded && !force) return;
    if (!voiceSegmentConfigsInflight) {
      voiceSegmentConfigsInflight = (async () => {
        const [voiceConfigs, aiModelMap] = await Promise.all([
          api.getVoiceModels().catch(() => [] as VoiceModelConfig[]),
          api.getAiModelMap().catch(() => [] as AiModelMapItem[]),
        ]);
        state.settingsVoiceConfigs = (voiceConfigs || [])
          .map(normalizeVoiceModelConfig)
          .filter((item) => String(item.type || "voice").trim() === "voice");
        // 面板数据未加载时补齐槽位映射；已加载则不覆盖（保持设置面板数据权威）
        if (!state.settingsAiModelMap.length && aiModelMap.length) {
          state.settingsAiModelMap = aiModelMap.filter((item) => GAME_MODEL_SLOTS.some((slot) => slot.key === item.key));
        }
      })().finally(() => {
        voiceSegmentConfigsInflight = null;
      });
    }
    await voiceSegmentConfigsInflight;
  }

  /**
   * 按语音配置 id 取「分段」配置（模式 + 字数上限），未配置时返回默认值（按标点符号/100字）。
   * 供播放链路决定逐句合成还是攒批合成。
   * 注意：角色未绑定专属音色时 binding.configId 为空，实际合成由后端回退到
   * 「语音生成」槽位绑定的模型，因此这里同样回退到槽位配置查询，保证分段配置生效。
   */
  function voiceSegmentConfigFor(configId: number | null | undefined): { mode: "punctuation" | "chars"; maxChars: number } {
    let key = Number(configId || 0);
    if (!key) {
      // 回退：取「语音生成」槽位（storyVoiceModel）绑定的语音模型配置
      const slotConfigId = Number(
        state.settingsAiModelMap.find((item: any) => item.key === "storyVoiceModel")?.configId || 0,
      );
      if (slotConfigId > 0) key = slotConfigId;
    }
    const row = state.settingsVoiceConfigs.find((item) => Number(item.id) === key);
    // 模式：仅显式配置为 chars 才按字数，其余（punctuation/空/找不到配置）都按标点符号
    const mode = row?.segmentMode === "chars" ? "chars" : "punctuation";
    const rawChars = Number(row?.segmentChars);
    const maxChars = Number.isFinite(rawChars) && rawChars > 0
      ? Math.min(500, Math.max(10, Math.round(rawChars)))
      : VOICE_SEGMENT_DEFAULTS.maxChars;
    return { mode, maxChars };
  }

  /**
   * 按语音配置 id 取「调用模式」（stream=流式 / non_stream=非流式）
   *
   * 用途：播放链路决定是走「流式 PCM 边收边播」还是老的非流式"整段音频 URL"。
   * 与 voiceSegmentConfigFor 同样的回退规则：角色没绑专属音色时，回退到
   * 「语音生成」槽位绑定的配置查询，保证设置页里改过调用模式后立即生效。
   * 另外只有真正支持的模型才返回 stream（小米 mimo-v2.5-tts），其它一律按非流式，
   * 避免老配置/其它厂商被误判后走到不支持的流式接口。
   */
  function voiceCallModeFor(configId: number | null | undefined): "stream" | "non_stream" {
    let key = Number(configId || 0);
    if (!key) {
      const slotConfigId = Number(
        state.settingsAiModelMap.find((item: any) => item.key === "storyVoiceModel")?.configId || 0,
      );
      if (slotConfigId > 0) key = slotConfigId;
    }
    const row = state.settingsVoiceConfigs.find((item) => Number(item.id) === key);
    if (!row || row.callMode !== "stream") return "non_stream";
    // 仅小米 mimo-v2.5-tts（预置音色）支持真流式，其它模型即使配了也按非流式走
    const manufacturer = String(row.manufacturer || "").trim().toLowerCase();
    const model = String(row.model || "").trim().toLowerCase();
    return manufacturer === "xiaomimimo" && model === "mimo-v2.5-tts" ? "stream" : "non_stream";
  }

  function isAdminAccount(): boolean {
    return state.userId === 1 || state.userName.trim().toLowerCase() === "admin";
  }
  function settingsConfigOptions(type: "text" | "image" | "voice" | "voice_design" | "voice_clone" | "embedding"): ModelConfigItem[] {
    if (type === "text") return state.settingsTextConfigs;
    if (type === "image") return state.settingsImageConfigs;
    if (type === "voice_design") return state.settingsVoiceDesignConfigs;
    if (type === "voice_clone") return state.settingsVoiceCloneConfigs;
    if (type === "embedding") return state.settingsEmbeddingConfigs;
    return state.settingsVoiceConfigs.map((item) => ({
      id: item.id,
      type: item.type || "voice",
      model: normalizeModelConfigItem(item).model,
      modelType: item.modelType,
      manufacturer: item.manufacturer,
      baseUrl: normalizeModelConfigItem(item).baseUrl,
      apiKey: item.apiKey,
      // 语音合成分段配置：透传给模型管理弹窗的编辑回显
      segmentMode: item.segmentMode,
      segmentChars: item.segmentChars,
      // 语音合成调用模式：透传给模型管理弹窗的编辑回显
      callMode: item.callMode,
      createTime: item.createTime,
    }));
  }

  function settingsModelBinding(key: string): AiModelMapItem | null {
     WebDebugLogUtil.log("[bindGameModel] settingsAiModelMap:", state.settingsAiModelMap);
    return state.settingsAiModelMap.find((item) => item.key === key) || null;
  }

  function storyOrchestratorPayloadMode(): "compact" | "advanced" {
    return settingsModelBinding("storyOrchestratorModel")?.payloadMode === "advanced" ? "advanced" : "compact";
  }

  function storyMemoryPayloadMode(): "compact" | "advanced" {
    return settingsModelBinding("storyMemoryModel")?.payloadMode === "advanced" ? "advanced" : "compact";
  }

  function normalizeModelHintText(value: string | null | undefined): string {
    return String(value || "").trim().toLowerCase();
  }

  function formatSettingsModelLabel(input: { manufacturer?: string | null; model?: string | null } | null | undefined): string {
    const manufacturer = manufacturerLabel(String(input?.manufacturer || "").trim());
    const model = String(input?.model || "").trim();
    return [manufacturer, model].filter(Boolean).join(" / ").trim();
  }

  function isAvatarMattingManufacturer(manufacturer: string | null | undefined): boolean {
    const normalized = String(manufacturer || "").trim().toLowerCase();
    return normalized === "bria"
      || normalized === "aliyun_imageseg"
      || normalized === "tencent_ci"
      || normalized === "local_birefnet"
      || normalized === "local_modnet";
  }

  function avatarMattingRecommendationScore(item: ModelConfigItem): number {
    const manufacturer = String(item.manufacturer || "").trim().toLowerCase();
    const model = String(item.model || "").trim().toLowerCase();
    let score = 0;
    if (manufacturer === "bria") score += 1000;
    if (manufacturer === "local_birefnet") score += 960;
    if (manufacturer === "local_modnet") score += 940;
    if (manufacturer === "tencent_ci") score += 850;
    if (manufacturer === "aliyun_imageseg") score += 700;
    if (model === "segmentcommonimage") score += 80;
    if (model === "aiportraitmatting") score += 120;
    if (model === "birefnet-portrait") score += 160;
    if (model === "modnet-photographic-portrait") score += 150;
    score += Math.min(Number(item.createTime || 0) / 1_000_000_000_000, 50);
    return score;
  }

  function storySpeakerRecommendationScore(item: ModelConfigItem, orchestratorConfigId: number | null): number {
    if (Number(item.id || 0) <= 0) return Number.NEGATIVE_INFINITY;
    if (orchestratorConfigId && Number(item.id) === orchestratorConfigId) return Number.NEGATIVE_INFINITY;
    const model = normalizeModelHintText(item.model);
    const modelType = normalizeModelHintText(item.modelType);
    let score = 0;
    if (!modelType || modelType === "text") score += 180;
    if (modelType === "deepthinkingtext") score -= 420;
    if (model.includes("flash")) score += 320;
    if (model.includes("lite")) score += 220;
    if (model.includes("mini")) score += 180;
    if (model.includes("turbo") || model.includes("instant") || model.includes("speed")) score += 120;
    if (model.includes("reason") || model.includes("think") || model.includes("deep")) score -= 260;
    if (model.includes("pro") || model.includes("max") || model.includes("ultra")) score -= 120;
    score += Math.min(Number(item.createTime || 0) / 1_000_000_000_000, 50);
    return score;
  }

  function settingsRecommendedModel(key: string): ModelConfigItem | null {
    if (key === "storyAvatarMattingModel") {
      const ranked = state.settingsImageConfigs
        .filter((item) => isAvatarMattingManufacturer(item.manufacturer))
        .sort((a, b) => avatarMattingRecommendationScore(b) - avatarMattingRecommendationScore(a) || Number(b.id || 0) - Number(a.id || 0));
      return ranked[0] || null;
    }
    if (key !== "storySpeakerModel") return null;
    const orchestratorConfigId = settingsModelBinding("storyOrchestratorModel")?.configId || null;
    const ranked = state.settingsTextConfigs
      .map((item) => ({
        item,
        score: storySpeakerRecommendationScore(item, orchestratorConfigId),
      }))
      .filter((entry) => Number.isFinite(entry.score))
      .sort((a, b) => b.score - a.score || Number(b.item.id || 0) - Number(a.item.id || 0));
    return ranked[0]?.item || null;
  }

  function settingsModelAdvisory(key: string): { tone: "info" | "warn"; text: string } | null {
    if (key === "storyVoiceCloneModel") {
      const voiceBinding = settingsModelBinding("storyVoiceModel");
      const cloneBinding = settingsModelBinding("storyVoiceCloneModel");
      const voiceModelLabel = voiceBinding ? formatSettingsModelLabel(voiceBinding) : "语音生成模型";
      const cloneModelLabel = cloneBinding ? formatSettingsModelLabel(cloneBinding) : "语音克隆模型";
      const consistencyHint = "语音合成与语音克隆必须使用相同供应商和匹配的模型。CosyVoice 音色只认该模型，换模型（包括 Qwen‑TTS）会导致音色无法使用。";
      if (!cloneBinding?.configId) {
        return {
          tone: "warn",
          text: `用于角色音色克隆。建议与语音合成（${voiceModelLabel}）使用相同供应商和模型。${consistencyHint}`,
        };
      }
      if (voiceBinding?.configId && voiceBinding.manufacturer !== cloneBinding.manufacturer) {
        return {
          tone: "warn",
          text: `当前语音合成（${voiceModelLabel}）和语音克隆（${cloneModelLabel}）不是同一家供应商，克隆音色无法在合成通道使用。${consistencyHint}`,
        };
      }
      return {
        tone: "info",
        text: `当前语音克隆模型：${cloneModelLabel}。${consistencyHint}`,
      };
    }
    if(key==="intentClassifierModel") {
      const intentClassifierModel = settingsModelBinding("intentClassifierModel");
      return {
          tone: "warn",
          text: `用于意图分类。建议绑定：${formatSettingsModelLabel(intentClassifierModel)}。`,
        };
    }
    if (key === "storyAvatarMattingModel") {
      const binding = settingsModelBinding("storyAvatarMattingModel");
      const recommendation = settingsRecommendedModel("storyAvatarMattingModel");
      const recommendationText = recommendation ? formatSettingsModelLabel(recommendation) : "Bria / RMBG-2.0";
      const credentialHint = "Bria 的 API Key 直接填 token；阿里云视觉请填 AccessKeyId|AccessKeySecret 或 JSON；腾讯云数据万象请填 SecretId|SecretKey，Base URL 填标准 COS 桶域名；本地头像分离支持独立的 BiRefNet / MODNet 配置，无需 Key，但首次选择会提示安装本地依赖和模型文件。";
      if (!binding?.configId) {
        return {
          tone: "warn",
          text: `用于角色头像的主体/背景分离。建议绑定：${recommendationText}。未配置时会回退旧的图像大模型分离链路，效果通常更差。${credentialHint}`,
        };
      }
      return {
        tone: "info",
        text: `这个槽位专门负责角色头像主体/背景分离，不参与普通生图。${credentialHint}`,
      };
    }
    if (key !== "storySpeakerModel") return null;
    const speaker = settingsModelBinding("storySpeakerModel");
    const orchestrator = settingsModelBinding("storyOrchestratorModel");
    const recommendation = settingsRecommendedModel("storySpeakerModel");
    const recommendationText = recommendation ? formatSettingsModelLabel(recommendation) : "";
    if (!speaker?.configId) {
      return recommendation
        ? {
          tone: "warn",
          text: `未单独配置。建议绑定：${recommendationText}。未配置时运行时会直接提示缺少角色发言模型。`,
        }
        : {
          tone: "warn",
          text: "未单独配置，且当前没有可直接推荐的独立文本模型。建议先新增一个更快的文本模型后再绑定。",
        };
    }
    if (orchestrator?.configId && speaker.configId === orchestrator.configId) {
      return recommendation && recommendation.id !== speaker.configId
        ? {
          tone: "warn",
          text: `当前与编排师共用同一模型，单次调试会串行调用两次。建议改绑：${recommendationText}。`,
        }
        : {
          tone: "warn",
          text: "当前与编排师共用同一模型，单次调试会串行调用两次，容易明显变慢。",
        };
    }
    return null;
  }

  async function resolveRuntimeVoiceConfigId(key: string): Promise<number | null> {
    const current = settingsModelBinding(key)?.configId;
    if (current && current > 0) return current;
    await ensureSettingsPanelData();
    const loaded = settingsModelBinding(key)?.configId;
    return loaded && loaded > 0 ? loaded : null;
  }

  function currentStoryPromptValue(code: string): string {
    const row = state.storyPrompts.find((item) => item.code === code);
    return String(row?.customValue || row?.defaultValue || "");
  }

  async function uploadVoiceReferenceAudio(file: File): Promise<{ path: string; name: string }> {
    const payload = await fileToBase64Payload(file);
    const result = await api.uploadVoiceAudio(state.selectedProjectId, payload, file.name || "reference.wav");
    return {
      path: result.filePath || result.url || "",
      name: file.name || "reference.wav",
    };
  }

  async function previewVoice(
    configId: number | null | undefined,
    text: string,
    mode: string,
    voiceId = "",
    referenceAudioPath = "",
    referenceText = "",
    promptText = "",
    mixVoices: VoiceMixItem[] = [],
    options: {
      speed?: number | null;
      format?: string | null;
      sampleRate?: number | null;
      roleId?: string | null;
    } = {},
  ): Promise<string> {
    const result = await api.previewVoice({
      configId: configId || undefined,
      roleId: String(options.roleId || "").trim() || undefined,
      text,
      mode,
      voiceId,
      referenceAudioPath,
      referenceText,
      promptText,
      mixVoices,
      speed: typeof options.speed === "number" ? options.speed : undefined,
      format: options.format || undefined,
      sampleRate: typeof options.sampleRate === "number" ? options.sampleRate : undefined,
    });
    return result.audioUrl || "";
  }

  /**
   * 按当前绑定模式生成一个可复用的参考音频文件，供后续统一走 clone 通道。
   */
  async function generateVoiceBinding(
    configId: number | null | undefined,
    mode: string,
    voiceId = "",
    referenceAudioPath = "",
    referenceText = "",
    promptText = "",
    mixVoices: VoiceMixItem[] = [],
    options: {
      sampleRate?: number | null;
      roleId?: string | null;
    } = {},
  ): Promise<{
    audioPath: string;
    audioName: string;
    audioUrl: string;
    referenceText: string;
    customVoiceId?: string;
    customVoiceMode?: string;
    requestModel?: string;
    targetModel?: string;
  }> {
    const result = await api.generateVoiceBinding({
      configId: configId || undefined,
      roleId: String(options.roleId || "").trim() || undefined,
      mode,
      voiceId,
      referenceAudioPath,
      referenceText,
      promptText,
      mixVoices,
      sampleRate: typeof options.sampleRate === "number" ? options.sampleRate : undefined,
    });
    return {
      audioPath: String(result.audioPath || "").trim(),
      audioName: String(result.audioName || "").trim(),
      audioUrl: String(result.audioUrl || "").trim(),
      referenceText: String(result.referenceText || "").trim(),
      customVoiceId: String(result.customVoiceId || "").trim() || undefined,
      customVoiceMode: String(result.customVoiceMode || "").trim() || undefined,
      requestModel: String(result.requestModel || "").trim() || undefined,
      targetModel: String(result.targetModel || "").trim() || undefined,
    };
  }

  async function streamVoice(
    configId: number | null | undefined,
    text: string,
    mode: string,
    voiceId = "",
    referenceAudioPath = "",
    referenceText = "",
    promptText = "",
    mixVoices: VoiceMixItem[] = [],
    options: {
      speed?: number | null;
      format?: string | null;
      sampleRate?: number | null;
      roleId?: string | null;
    } = {},
  ): Promise<string> {
    const result = await api.streamVoice({
      configId: configId || undefined,
      roleId: String(options.roleId || "").trim() || undefined,
      text,
      mode,
      voiceId,
      referenceAudioPath,
      referenceText,
      promptText,
      mixVoices,
      speed: typeof options.speed === "number" ? options.speed : undefined,
      format: options.format || undefined,
      sampleRate: typeof options.sampleRate === "number" ? options.sampleRate : undefined,
    });
    return result.audioUrl || "";
  }

  /**
   * 流式语音合成（调用模式=流式时使用）
   *
   * 与 streamVoice 的区别：这里不落盘、不返回 audioUrl，直接把原始 Response 交给调用方，
   * 由播放链路逐块读 PCM 边收边播。后端只对支持真流式的模型放行（小米 mimo-v2.5-tts），
   * 其它模型会返回 400，调用方据此回落非流式。
   */
  async function previewVoiceStream(
    payload: {
      configId?: number | null;
      roleId?: string | null;
      text: string;
      mode?: string;
      voiceId?: string;
    },
    signal?: AbortSignal,
  ): Promise<Response> {
    return api.previewVoiceStream(
      {
        configId: payload.configId || undefined,
        roleId: String(payload.roleId || "").trim() || undefined,
        text: payload.text,
        mode: payload.mode || "text",
        voiceId: payload.voiceId || "",
      },
      signal,
    );
  }

  /**
   * 让后端根据当前语音模式和真实语音配置选择更合适的提示词润色策略。
   */
  async function polishVoicePrompt(
    text: string,
    options: {
      configId?: number | null;
      mode?: string;
      provider?: string;
    } = {},
  ): Promise<string> {
    const result = await api.polishVoicePrompt({
      text,
      configId: options.configId,
      mode: options.mode,
      provider: options.provider,
    });
    return String(result.prompt || "").trim();
  }

  async function transcribeRuntimeVoice(audioBase64: string, sessionId = ""): Promise<string> {
    const configId = await resolveRuntimeVoiceConfigId("storyAsrModel");
    const result = await api.transcribeVoice({
      configId: configId || undefined,
      audioBase64,
      lang: "zh",
      sessionId: sessionId || undefined,
      withSegments: false,
    });
    return String(result?.text || "").trim();
  }

  async function generateImage(target: "role" | "scene", prompt: string, referenceList: string[], name: string): Promise<{ path: string; sourcePath?: string }> {
    const result = await api.generateImage({
      projectId: state.selectedProjectId,
      type: target,
      prompt,
      name,
      base64: referenceList[0] || undefined,
      base64List: referenceList,
      size: "2K",
    });
    return {
      path: result.filePath || result.path || "",
      sourcePath: result.originalPath || result.sourcePath || "",
    };
  }

  async function uploadImagePayload(target: EditorImageTarget, fileName: string, base64Data: string): Promise<string> {
    if (target !== "account" && state.selectedProjectId <= 0) {
      throw new Error("请先选择项目后再上传图片");
    }
    const result = await api.uploadImage({
      projectId: target === "account" ? undefined : state.selectedProjectId || undefined,
      type: target === "cover" || target === "chapter" ? "scene" : "role",
      fileName,
      base64Data,
    });
    return result.filePath || result.path || "";
  }

  async function convertAvatarVideoToGifPayload(target: "account" | "user" | "npc", file: File, roleIndex: number | null = null): Promise<{ path: string; bgPath: string }> {
    if (target !== "account" && state.selectedProjectId <= 0) {
      throw new Error("请先选择项目后再上传 MP4");
    }
    const isMp4 = String(file.type || "").trim().toLowerCase() === "video/mp4" || looksLikeMp4Name(file.name || "");
    if (!isMp4) {
      throw new Error("仅支持上传 MP4 视频转换 GIF");
    }
    const task = await api.convertAvatarVideoToGif({
      projectId: target === "account" ? undefined : state.selectedProjectId || undefined,
      fileName: file.name || "avatar.mp4",
      base64Data: await fileToDataUrl(file),
    });
    const taskId = Number(task.taskId || task.jobId || 0);
    if (taskId <= 0) {
      throw new Error("MP4 转 GIF 任务创建失败");
    }
    setAvatarProcessingMessage(target, roleIndex, buildAvatarVideoProgressMessage(task));
    return await waitForAvatarVideoTask(taskId, target, roleIndex);
  }

  async function uploadStandardizedImageAsset(target: EditorImageTarget, source: File | string, baseName: string): Promise<{ path: string; bgPath: string; sourcePath?: string }> {
    if (target === "account" || target === "user" || target === "npc") {
      return await separateRoleImageAsset(target, source, baseName); // separateRoleImageAsset already returns {path, bgPath, sourcePath, videoPath}
    }
    const safeBaseName = buildSafeUploadBaseName(baseName, target);
    const asset = await loadImageSourceAsset(state.baseUrl, source, safeBaseName);
    const version = Date.now();
    const isWide = target === "cover" || target === "chapter";
    const path = await uploadImagePayload(
      target,
      `${safeBaseName}_${version}_fg.png`,
      renderCroppedPngDataUrl(
        asset.image,
        isWide ? COVER_STD_WIDTH : AVATAR_STD_SIZE,
        isWide ? COVER_STD_HEIGHT : AVATAR_STD_SIZE,
      ),
    );
    if (target === "chapter") {
      return { path, bgPath: "" };
    }
    const bgPath = await uploadImagePayload(
      target,
      `${safeBaseName}_${version}_bg.png`,
      renderCroppedPngDataUrl(
        asset.image,
        isWide ? COVER_BG_WIDTH : AVATAR_BG_SIZE,
        isWide ? COVER_BG_HEIGHT : AVATAR_BG_SIZE,
      ),
    );
    return { path, bgPath };
  }

  function resolveSeparatedRolePaths(result: Pick<RoleAvatarTaskResult, "foregroundFilePath" | "foregroundPath" | "backgroundFilePath" | "backgroundPath" | "sourcePath" | "sourceFilePath" | "videoPath" | "videoFilePath" | "firstFrameFilePath" | "firstFramePath" | "durationMs">) {
    const path = String(result.foregroundFilePath || result.foregroundPath || "").trim();
    const bgPath = String(result.backgroundFilePath || result.backgroundPath || "").trim();
    const sourcePath = String(result.sourceFilePath || result.sourcePath || "").trim();
    const videoPath = String(result.videoFilePath || result.videoPath || "").trim();
    const firstFramePath = String(result.firstFrameFilePath || result.firstFramePath || "").trim();
    const durationMs = Number(result.durationMs || 0);
    if (!path || !bgPath) {
      throw new Error("图像模型分离失败，未返回主体或背景图片");
    }
    return { path, bgPath, sourcePath, videoPath, firstFramePath, durationMs };
  }

  async function waitForSeparateRoleAvatarTask(taskId: number) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < ROLE_AVATAR_TASK_TIMEOUT_MS) {
      const task = await api.getSeparateRoleAvatarTask(taskId);
      const status = String(task.status || "").trim().toLowerCase();
      if (status === "success") {
        const result = resolveSeparatedRolePaths(task);
        if (result.sourcePath) {
          const target = state.avatarProcessingTarget;
          const npcIndex = state.avatarProcessingNpcIndex;
          if (target === "user") {
            state.userAvatarSourcePath = result.sourcePath;
          } else if (target === "npc" && typeof npcIndex === "number" && state.npcRoles[npcIndex]) {
            state.npcRoles[npcIndex].avatarSourcePath = result.sourcePath;
          }
        }
        return result;
      }
      if (status === "failed") {
        throw new Error(String(task.errorMessage || task.message || "头像分离失败").trim() || "头像分离失败");
      }
      await sleep(ROLE_AVATAR_TASK_POLL_INTERVAL_MS);
    }
    throw new Error("头像分离处理超时，请稍后重试");
  }

  async function waitForAvatarVideoTask(taskId: number, target: "account" | "user" | "npc", npcIndex: number | null = null) {
    const startedAt = Date.now();
    while (Date.now() - startedAt < AVATAR_VIDEO_TASK_TIMEOUT_MS) {
      const task = await api.getAvatarVideoToGifTask(taskId);
      const status = String(task.status || "").trim().toLowerCase();
      setAvatarProcessingMessage(target, npcIndex, buildAvatarVideoProgressMessage(task));
      if (status === "success") {
        const result = resolveSeparatedRolePaths(task);
        // 保存原视频路径
        if (result.videoPath) {
          if (target === "user") {
            state.userAvatarVideoPath = result.videoPath;
            // 保存第一帧和动画时长
            state.userAvatarFirstFramePath = String(task.firstFrameFilePath || task.firstFramePath || "").trim();
            state.userAvatarDurationMs = Number(task.durationMs || 0);
          } else if (target === "npc" && typeof npcIndex === "number") {
            if (!state.npcRoles[npcIndex]) return result;
            state.npcRoles[npcIndex].avatarVideoPath = result.videoPath;
            // NPC 角色也保存第一帧和时长
            state.npcRoles[npcIndex].avatarFirstFramePath = result.firstFramePath;
            state.npcRoles[npcIndex].avatarDurationMs = result.durationMs;
          }
        }
        return result;
      }
      if (status === "failed") {
        throw new Error(String(task.errorMessage || task.message || "MP4 转 GIF 失败").trim() || "MP4 转 GIF 失败");
      }
      await sleep(AVATAR_VIDEO_TASK_POLL_INTERVAL_MS);
    }
    throw new Error("MP4 转 GIF 处理超时，请稍后重试");
  }

  async function separateRoleImageAsset(target: "account" | "user" | "npc", source: File | string, baseName: string): Promise<{ path: string; bgPath: string }> {
    if (target !== "account" && state.selectedProjectId <= 0) {
      throw new Error("请先选择项目后再上传图片");
    }
    const safeBaseName = buildSafeUploadBaseName(baseName, target);
    const asset = await loadBinaryImageAsset(state.baseUrl, source, safeBaseName);
    const task = await api.startSeparateRoleAvatarTask({
      projectId: target === "account" ? undefined : state.selectedProjectId || undefined,
      fileName: asset.fileName || `${safeBaseName}${asset.isGif ? ".gif" : ".png"}`,
      name: safeBaseName,
      base64Data: await fileToDataUrl(asset.blob),
      asyncTask: true,
    });
    const taskId = Number(task.taskId || 0);
    if (!Number.isFinite(taskId) || taskId <= 0) {
      throw new Error("头像分离任务创建失败");
    }
    return await waitForSeparateRoleAvatarTask(taskId);
  }

  /**
   * 生成头像任务的状态键。每个角色独立存储，避免多个角色排队时进度文案互相覆盖。
   */
  function avatarProcessingKey(target: "account" | "user" | "npc", npcIndex: number | null = null) {
    return target === "npc" ? `npc:${typeof npcIndex === "number" ? npcIndex : -1}` : target;
  }

  /**
   * 标记指定头像正在处理，并初始化该角色自己的进度文案。
   */
  function setAvatarProcessing(target: "account" | "user" | "npc", npcIndex: number | null = null) {
    const key = avatarProcessingKey(target, npcIndex);
    state.avatarProcessingTarget = target;
    state.avatarProcessingNpcIndex = target === "npc" && typeof npcIndex === "number" ? npcIndex : null;
    state.avatarProcessingFlags[key] = true;
    state.avatarProcessingMessages[key] = "头像任务准备中...";
    state.avatarProcessingMessage = state.avatarProcessingMessages[key];
  }

  /**
   * 更新指定角色自己的头像处理进度，不污染其他角色的进度显示。
   */
  function setAvatarProcessingMessage(target: "account" | "user" | "npc", npcIndex: number | null, message: string) {
    const key = avatarProcessingKey(target, npcIndex);
    state.avatarProcessingMessages[key] = message;
    if (state.avatarProcessingTarget === target && (target !== "npc" || state.avatarProcessingNpcIndex === npcIndex)) {
      state.avatarProcessingMessage = message;
    }
  }

  /**
   * 清理指定头像任务的处理状态；只清理当前任务，避免误清其他正在排队的角色。
   */
  function clearAvatarProcessing(target: "account" | "user" | "npc", npcIndex: number | null = null) {
    const key = avatarProcessingKey(target, npcIndex);
    delete state.avatarProcessingFlags[key];
    delete state.avatarProcessingMessages[key];
    if (state.avatarProcessingTarget === target && (target !== "npc" || state.avatarProcessingNpcIndex === npcIndex)) {
      state.avatarProcessingTarget = "";
      state.avatarProcessingNpcIndex = null;
      state.avatarProcessingMessage = "";
    }
  }

  function clearAvatarFailureNotice() {
    const current = String(state.notice || "").trim();
    if (!current) return;
    if (current.startsWith("头像分离失败")) {
      state.notice = "";
    }
  }

  function isAvatarProcessing(target: "account" | "user" | "npc", npcIndex: number | null = null) {
    return Boolean(state.avatarProcessingFlags[avatarProcessingKey(target, npcIndex)]);
  }

  /**
   * 返回当前头像任务的用户可见进度文案；普通图片分离和视频排队共用这一条状态。
   */
  function avatarProcessingMessage(target: "account" | "user" | "npc", npcIndex: number | null = null) {
    const key = avatarProcessingKey(target, npcIndex);
    return isAvatarProcessing(target, npcIndex) ? String(state.avatarProcessingMessages[key] || "").trim() : "";
  }

  async function applyImageToTarget(target: "account" | "user" | "npc" | "cover" | "chapter", prompt: string, referenceList: string[], name: string, onReady?: (path: string, bgPath?: string) => void, npcIndex?: number | null) {
    state.aiGenerating = true;
    if (target === "account" || target === "user" || target === "npc") {
      clearAvatarFailureNotice();
    }
    try {
      const { path: generatedPath, sourcePath } = await generateImage(target === "chapter" || target === "cover" ? "scene" : "role", prompt, referenceList, name);
      if (!generatedPath) {
        throw new Error("未生成图片");
      }
      // 保存原图路径（用于"原图"按钮显示）
      if (sourcePath) {
        if (target === "user") {
          state.userAvatarSourcePath = sourcePath;
        } else if (target === "account") {
          state.accountAvatarSourcePath = sourcePath;
        } else if (target === "npc") {
          const npcIdx = typeof npcIndex === "number" ? npcIndex : state.avatarProcessingNpcIndex;
          if (typeof npcIdx === "number" && state.npcRoles[npcIdx]) {
            state.npcRoles[npcIdx].avatarSourcePath = sourcePath;
          }
        }
      }
      // 保存AI生图形象描述（独立于角色设定）
      if (prompt) {
        if (target === "user") {
          state.playerImagePrompt = prompt;
        } else if (target === "account") {
          state.playerImagePrompt = prompt; // 复用同一字段
        } else if (target === "npc") {
          const npcIdx = typeof npcIndex === "number" ? npcIndex : state.avatarProcessingNpcIndex;
          if (typeof npcIdx === "number" && state.npcRoles[npcIdx]) {
            state.npcRoles[npcIdx].avatarImagePrompt = prompt;
          }
        }
      }
      // 保存分离前的原始图片路径（用于"原图"按钮显示）
      // generatedPath 是 AI 生成的原图，prepared.path 是分离后的前景图
      if (target === "user") {
        state.userAvatarSourcePath = generatedPath;
      } else if (target === "account") {
        state.accountAvatarSourcePath = generatedPath;
      } else if (target === "npc") {
        const npcIdx = typeof npcIndex === "number" ? npcIndex : state.avatarProcessingNpcIndex;
        if (typeof npcIdx === "number" && state.npcRoles[npcIdx]) {
          state.npcRoles[npcIdx].avatarSourcePath = generatedPath;
        }
      }
      // 保存参考图路径（如果有）
      if (referenceList && referenceList.length > 0 && target === "npc") {
        const npcIdx = typeof npcIndex === "number" ? npcIndex : state.avatarProcessingNpcIndex;
        if (typeof npcIdx === "number" && state.npcRoles[npcIdx]) {
          state.npcRoles[npcIdx].avatarReferringPath = referenceList[0];
        }
      }
      const prepared = await uploadStandardizedImageAsset(target, generatedPath, name || target);
      if (target === "account") {
        state.accountAvatarPath = prepared.path;
        state.accountAvatarBgPath = prepared.bgPath || prepared.path;
        await persistAccountAvatar();
      } else if (target === "user") {
        state.userAvatarPath = prepared.path;
        state.userAvatarBgPath = prepared.bgPath || prepared.path;
      } else if (target === "npc") {
        onReady?.(prepared.path, prepared.bgPath || prepared.path);
      } else if (target === "cover") {
        state.worldCoverPath = prepared.path;
        state.worldCoverBgPath = prepared.bgPath || prepared.path;
      } else if (target === "chapter") {
        state.chapterBackground = prepared.path;
      }
      if (target === "account" || target === "user" || target === "npc") {
        clearAvatarFailureNotice();
      }
      return prepared.path;
    } finally {
      state.aiGenerating = false;
    }
  }

  async function updateAvatarFromFile(target: "account" | "user" | "npc", file: File, onReady?: (path: string, bgPath?: string) => void, roleIndex?: number) {
    clearAvatarFailureNotice();
    setAvatarProcessing(target, typeof roleIndex === "number" ? roleIndex : null);
    try {
      const prepared = await uploadStandardizedImageAsset(target, file, file.name || target);
      if (target === "account") {
        state.accountAvatarPath = prepared.path;
        state.accountAvatarBgPath = prepared.bgPath;
        await persistAccountAvatar();
      } else if (target === "user") {
        state.userAvatarPath = prepared.path;
        state.userAvatarBgPath = prepared.bgPath;
        state.userAvatarSourcePath = prepared.sourcePath || "";
      } else if (target === "npc" && typeof roleIndex === "number" && state.npcRoles[roleIndex]) {
        state.npcRoles[roleIndex].avatarPath = prepared.path;
        state.npcRoles[roleIndex].avatarBgPath = prepared.bgPath;
        state.npcRoles[roleIndex].avatarSourcePath = prepared.sourcePath || "";
        onReady?.(prepared.path, prepared.bgPath);
      }
      clearAvatarFailureNotice();
    } finally {
      clearAvatarProcessing(target, typeof roleIndex === "number" ? roleIndex : null);
    }
  }

  async function updateAvatarFromMp4(target: "account" | "user" | "npc", file: File, onReady?: (path: string, bgPath?: string) => void, roleIndex?: number) {
    clearAvatarFailureNotice();
    setAvatarProcessing(target, typeof roleIndex === "number" ? roleIndex : null);
    try {
      const prepared = await convertAvatarVideoToGifPayload(target, file, typeof roleIndex === "number" ? roleIndex : null);
      if (target === "account") {
        state.accountAvatarPath = prepared.path;
        state.accountAvatarBgPath = prepared.bgPath;
        await persistAccountAvatar();
      } else if (target === "user") {
        state.userAvatarPath = prepared.path;
        state.userAvatarBgPath = prepared.bgPath;
        // userAvatarVideoPath 已在 waitForAvatarVideoTask 中保存
      } else if (target === "npc" && typeof roleIndex === "number" && state.npcRoles[roleIndex]) {
        state.npcRoles[roleIndex].avatarPath = prepared.path;
        state.npcRoles[roleIndex].avatarBgPath = prepared.bgPath;
        // npc avatarVideoPath 已在 waitForAvatarVideoTask 中保存
        onReady?.(prepared.path, prepared.bgPath);
      }
      clearAvatarFailureNotice();
    } finally {
      clearAvatarProcessing(target, typeof roleIndex === "number" ? roleIndex : null);
    }
  }

  async function updateCoverFromFile(file: File) {
    const prepared = await uploadStandardizedImageAsset("cover", file, file.name || "story_cover");
    state.worldCoverPath = prepared.path;
    state.worldCoverBgPath = prepared.bgPath || prepared.path;
  }

  async function updateChapterBackgroundFromFile(file: File) {
    const prepared = await uploadStandardizedImageAsset("chapter", file, file.name || "chapter_bg");
    state.chapterBackground = prepared.path;
  }

  async function ensureSettingsPanelData(force = false) {
    if (!state.token.trim()) return;
    if (state.settingsPanelLoading) return;
    if (state.settingsPanelLoaded && !force) return;
    state.settingsPanelLoading = true;
    try {
      const [configs, voiceConfigs, aiModelMap, prompts, textModelList, modelGroups, runtimeSettings] = await Promise.all([
        api.getModelConfigs().catch(() => []),
        api.getVoiceModels().catch(() => []),
        api.getAiModelMap().catch(() => []),
        api.getPrompts().catch(() => []),
        api.getAiModelList("text").catch(() => ({} as AiModelListMap)),
        api.getModelGroups().catch(() => [] as ModelGroupItem[]),
        api.getStoryRuntimeSettings().catch(() => null),
      ]);
      state.settingsTextConfigs = configs.filter((item) => String(item.type || "").trim() === "text");
      state.settingsImageConfigs = configs.filter((item) => String(item.type || "").trim() === "image");
      state.settingsVoiceDesignConfigs = configs.filter((item) => String(item.type || "").trim() === "voice_design");
      state.settingsVoiceCloneConfigs = configs.filter((item) => String(item.type || "").trim() === "voice_clone");
      state.settingsEmbeddingConfigs = configs.filter((item) => String(item.type || "").trim() === "embedding");
      state.settingsVoiceConfigs = (voiceConfigs || [])
        .map(normalizeVoiceModelConfig)
        .filter((item) => String(item.type || "voice").trim() === "voice");
      state.settingsAiModelMap = aiModelMap.filter((item) => GAME_MODEL_SLOTS.some((slot) => slot.key === item.key));
      state.settingsModelGroups = modelGroups || [];
      state.settingsTextModelList = textModelList || {};
      state.storyPrompts = prompts.filter((item) => STORY_PROMPT_CODES.includes(item.code as (typeof STORY_PROMPT_CODES)[number]));
      if (runtimeSettings) {
        state.storyRuntimeSettings = runtimeSettings;
      }
      state.settingsPanelLoaded = true;
    } catch (err) {
      state.notice = `加载设置失败: ${(err as Error).message}`;
    } finally {
      state.settingsPanelLoading = false;
    }
  }

  async function bindGameModel(key: string, configId: number) {
    const row = settingsModelBinding(key);
    if (!row?.id) {
      WebDebugLogUtil.log("[bindGameModel] error:", row);
      // 槽位行来自后端 t_aiModelMap，缺行通常是后端还没升级/没重启（新槽位迁移未执行）
      throw new Error(`模型槽位不存在（后端缺少槽位「${key}」，请确认后端已更新并重启）`);
    }
    await api.bindModelConfig(row.id, configId);
    await ensureSettingsPanelData(true);
    if (key === "storyAvatarMattingModel") {
      clearAvatarFailureNotice();
    }
    state.notice = "模型配置已保存";
  }

  // ===== 模型组：保存 / 切换 / 重命名 / 删除 =====

  /** 刷新模型组列表（供各操作后同步列表状态） */
  async function refreshModelGroups() {
    state.settingsModelGroups = await api.getModelGroups().catch(() => state.settingsModelGroups);
  }

  /**
   * 保存模型组：把当前全部模型配置快照保存下来。
   * - id 为空：另存为新组
   * - id 有值：覆盖保存到该组（重新快照，名称/备注一并更新）
   */
  async function saveSettingsModelGroup(payload: { id?: number; name: string; remark?: string }) {
    const result = await api.saveModelGroup(payload);
    state.settingsActiveModelGroupId = result.groupId;
    await refreshModelGroups();
    state.notice = payload.id ? `模型组「${payload.name}」已更新保存` : `模型组「${payload.name}」已保存`;
  }

  /**
   * 应用模型组：整体覆写当前模型配置并强刷设置面板。
   * 部分槽位的原模型配置已被删除时，后端会剔除并在 missingSlots 中返回，这里给出提示。
   */
  async function applySettingsModelGroup(id: number) {
    const result = await api.applyModelGroup(id);
    state.settingsActiveModelGroupId = id;
    await ensureSettingsPanelData(true);
    const missingCount = result.missingSlots?.length || 0;
    state.notice = missingCount > 0
      ? `已切换到模型组「${result.groupName}」，${missingCount} 个槽位未恢复（原模型配置已删除）`
      : `已切换到模型组「${result.groupName}」，共 ${result.appliedCount} 个槽位`;
  }

  /** 仅更新模型组名称/备注，不动快照内容 */
  async function updateSettingsModelGroupInfo(payload: { id: number; name: string; remark?: string }) {
    await api.updateModelGroupInfo(payload);
    await refreshModelGroups();
    state.notice = `模型组「${payload.name}」信息已更新`;
  }

  /** 删除模型组（只删组记录，不影响当前模型配置） */
  async function deleteSettingsModelGroup(id: number) {
    await api.deleteModelGroup(id);
    if (state.settingsActiveModelGroupId === id) {
      state.settingsActiveModelGroupId = null;
    }
    await refreshModelGroups();
    state.notice = "模型组已删除";
  }

  async function bindRecommendedGameModel(key: string) {
    const recommendation = settingsRecommendedModel(key);
    if (!recommendation?.id) {
      state.notice = key === "storySpeakerModel"
        ? "当前没有可直接推荐的独立角色发言模型，请先新增一个文本模型"
        : "当前没有可直接推荐的模型";
      return;
    }
    await bindGameModel(key, recommendation.id);
  }

  async function saveStoryOrchestratorPayloadMode(mode: "compact" | "advanced") {
    const storyOrchestratorPayloadMode = mode === "advanced" ? "advanced" : "compact";
    await api.saveStoryRuntimeConfig({
      storyOrchestratorPayloadMode,
    } satisfies StoryRuntimeConfig);
    await ensureSettingsPanelData(true);
    state.notice = `编排师运行模式已切换为${storyOrchestratorPayloadMode === "advanced" ? "高级版" : "精简版"}`;
  }

  async function saveStoryMemoryPayloadMode(mode: "compact" | "advanced") {
    const storyMemoryPayloadMode = mode === "advanced" ? "advanced" : "compact";
    await api.saveStoryRuntimeConfig({
      storyMemoryPayloadMode,
    } satisfies StoryRuntimeConfig);
    await ensureSettingsPanelData(true);
    state.notice = `记忆管理运行模式已切换为${storyMemoryPayloadMode === "advanced" ? "高级版" : "精简版"}`;
  }

  /**
   * 保存「模型调整」标签页的 AI 提示参数。
   *
   * - 极速模式开启时，其余参数不会生效（后端也会忽略），这里照常保存，方便用户关掉极速后参数还在；
   * - 传 null 表示"跟随模型配置 / 程序默认值"。
   */
  async function saveAiPromptParams(payload: StoryRuntimeConfig) {
    try {
      const saved = await api.saveStoryRuntimeConfig(payload);
      if (saved) {
        state.storyRuntimeSettings = { ...state.storyRuntimeSettings, ...saved } as StoryRuntimeSettings;
      }
      state.notice = "AI 提示参数已保存";
      return true;
    } catch (err) {
      state.notice = `保存失败：${(err as Error)?.message || String(err)}`;
      return false;
    }
  }

  /**
   * 保存「上下文与接口速度」参数。
   *
   * 传 null 表示"沿用程序默认值"。
   */
  async function saveContextSpeedParams(payload: StoryRuntimeConfig) {
    try {
      const saved = await api.saveStoryRuntimeConfig(payload);
      if (saved) {
        state.storyRuntimeSettings = { ...state.storyRuntimeSettings, ...saved } as StoryRuntimeSettings;
      }
      state.notice = "上下文与接口速度参数已保存";
      return true;
    } catch (err) {
      state.notice = `保存失败：${(err as Error)?.message || String(err)}`;
      return false;
    }
  }

  /**
   * 保存「AI 提示参数-上下文与接口速度」模块的参数（含参数模式）。
   *
   * 传 null 表示"沿用程序默认值"。
   */
  async function saveFastContextSpeedParams(payload: StoryRuntimeConfig) {
    try {
      const saved = await api.saveStoryRuntimeConfig(payload);
      if (saved) {
        state.storyRuntimeSettings = { ...state.storyRuntimeSettings, ...saved } as StoryRuntimeSettings;
      }
      state.notice = "AI 提示参数-上下文与接口速度已保存";
      return true;
    } catch (err) {
      state.notice = `保存失败：${(err as Error)?.message || String(err)}`;
      return false;
    }
  }

  /**
   * 保存「编排请求参数」模块的参数（四个编排 Agent 的参数模式 + 「上下文与接口速度」+ 静默开关）。
   *
   * 传 null 表示"沿用程序默认值"。
   */
  async function saveOrchestrationRequestParams(payload: StoryRuntimeConfig) {
    try {
      const saved = await api.saveStoryRuntimeConfig(payload);
      if (saved) {
        state.storyRuntimeSettings = { ...state.storyRuntimeSettings, ...saved } as StoryRuntimeSettings;
      }
      state.notice = "编排请求参数已保存";
      return true;
    } catch (err) {
      state.notice = `保存失败：${(err as Error)?.message || String(err)}`;
      return false;
    }
  }

  async function addManagedModelConfig(payload: ModelConfigPayload) {
    await api.addModelConfig(payload);
    await ensureSettingsPanelData(true);
    state.notice = "模型配置已新增";
  }

  async function updateManagedModelConfig(payload: ModelConfigPayload) {
    await api.updateModelConfig(payload);
    await ensureSettingsPanelData(true);
    state.notice = "模型配置已更新";
  }

  async function fetchLocalAvatarMattingStatus(manufacturer: string, model: string): Promise<LocalAvatarMattingStatus> {
    return await api.getLocalAvatarMattingStatus({
      manufacturer: manufacturer.trim(),
      model: model.trim(),
    });
  }

  async function installLocalAvatarMattingModel(manufacturer: string, model: string): Promise<LocalAvatarMattingStatus> {
    const result = await api.installLocalAvatarMatting({
      manufacturer: manufacturer.trim(),
      model: model.trim(),
    });
    clearAvatarFailureNotice();
    return result;
  }

  async function deleteManagedModelConfig(id: number) {
    await api.deleteModelConfig(id);
    await ensureSettingsPanelData(true);
    state.notice = "模型配置已删除";
  }

  async function loadAiTokenUsagePanel(filters: {
    startTime?: string;
    endTime?: string;
    type?: string;
    granularity?: "hour" | "day" | "month";
  }) {
    if (!state.token.trim()) return;
    state.settingsTokenUsageLoading = true;
    try {
      const payload = {
        ...(String(filters.startTime || "").trim() ? { startTime: String(filters.startTime).trim() } : {}),
        ...(String(filters.endTime || "").trim() ? { endTime: String(filters.endTime).trim() } : {}),
        ...(String(filters.type || "").trim() ? { type: String(filters.type).trim() } : {}),
      };
      const [logs, stats] = await Promise.all([
        api.getAiTokenUsageLog({
          ...payload,
          limit: 200,
        }),
        api.getAiTokenUsageStats({
          ...payload,
          granularity: filters.granularity || "day",
        }),
      ]);
      state.settingsTokenUsageLogs = logs || [];
      state.settingsTokenUsageStats = stats || [];
    } catch (error) {
      state.notice = `加载 token 消耗失败: ${asUiErrorMessage(error)}`;
    } finally {
      state.settingsTokenUsageLoading = false;
    }
  }

  async function testManagedModelConfig(config: ModelConfigItem): Promise<ModelTestResult> {
    const type = String(config.type || "").trim();
    const modelType = String(config.modelType || "").trim();
    if (type === "voice_design") {
      const result = await api.testVoiceDesignModel({
        modelName: String(config.model || "").trim(),
        apiKey: String(config.apiKey || "").trim(),
        baseURL: String(config.baseUrl || "").trim() || undefined,
        manufacturer: String(config.manufacturer || "").trim(),
      });
      return {
        kind: "audio",
        content: resolveMediaUrl(state.baseUrl, String(result || "").trim()),
      };
    }
    if (type === "voice_clone") {
      const result = await api.testVoiceCloneModel({
        modelName: String(config.model || "").trim(),
        apiKey: String(config.apiKey || "").trim(),
        baseURL: String(config.baseUrl || "").trim() || undefined,
        manufacturer: String(config.manufacturer || "").trim(),
      });
      return {
        kind: "audio",
        content: resolveMediaUrl(state.baseUrl, String(result || "").trim()),
      };
    }
    if (type === "text") {
      const result = await api.testTextModel({
        modelName: String(config.model || "").trim(),
        apiKey: String(config.apiKey || "").trim(),
        baseURL: String(config.baseUrl || "").trim() || undefined,
        manufacturer: String(config.manufacturer || "").trim(),
        reasoningEffort: (String(config.reasoningEffort || "minimal").trim().toLowerCase() || "minimal") as "none" | "minimal" | "low" | "medium" | "high",
      });
      return {
        kind: "text",
        content: String(result || "").trim(),
      };
    }
    if (type === "image") {
      if (isAvatarMattingManufacturer(config.manufacturer)) {
        return {
          kind: "text",
          content: "当前是头像分离专用模型，不走普通生图测试。请在角色头像上传或 AI 生成后直接验证主体/背景分离效果。",
        };
      }
      const result = await api.testImageModel({
        modelName: String(config.model || "").trim() || undefined,
        apiKey: String(config.apiKey || "").trim(),
        baseURL: String(config.baseUrl || "").trim() || undefined,
        manufacturer: String(config.manufacturer || "").trim(),
      });
      return {
        kind: "image",
        content: resolveMediaUrl(state.baseUrl, String(result || "").trim()),
      };
    }
    if (type === "embedding") {
      // 向量模型：走专用测试接口（会真实编码三句中文并给出相似度判定），
      // 不能落到下面的语音分支，否则会报「语音模型配置不存在」。
      const result = await api.testEmbeddingModel({
        model: String(config.model || "").trim() || undefined,
        dim: Number(config.dim || 0) || undefined,
      });
      return {
        kind: "text",
        content: String(result || "").trim(),
      };
    }
    if (modelType === "asr") {
      return {
        kind: "text",
        content: "当前为语音识别模型。设置页暂不内置样本音频测试，请在录音入口验证。",
      };
    }
    // 语音合成模型（voice）走专用测试接口
    if (type === "voice") {
      const result: any = await api.testVoiceSynthesisModel(config.id);
      return {
        kind: "audio",
        content: resolveMediaUrl(state.baseUrl, String(result?.audioUrl || "").trim()),
      };
    }
    const presets = await api.getVoicePresets(config.id);
    const firstVoice = presets.find((item) => item.voiceId.trim())?.voiceId || "";
    if (!firstVoice) {
      throw new Error("当前语音模型没有可用音色，无法测试");
    }
    const voice = await api.previewVoice({
      configId: config.id,
      text: "这是 AI 故事设置页的语音模型测试。",
      mode: "text",
      voiceId: firstVoice,
    });
    return {
      kind: "audio",
      content: resolveMediaUrl(state.baseUrl, String(voice.audioUrl || "").trim()),
    };
  }

  async function saveStoryPrompt(code: string, customValue: string) {
    const row = state.storyPrompts.find((item) => item.code === code);
    if (!row?.id) {
      throw new Error("提示词不存在");
    }
    await api.updatePrompt(row.id, code, customValue);
    row.customValue = customValue;
    state.notice = "提示词已保存";
  }

  async function resetStoryPrompt(code: string) {
    await saveStoryPrompt(code, "");
    state.notice = "提示词已重置为默认值";
  }

  function storySettingsObject() {
    const chapterExtras: ChapterExtra[] = state.chapters
      .map((chapter) => ({
        chapterId: chapter.id,
        sort: Number(chapter.sort || 0),
        openingRole: normalizeScalarEditorText(chapter.openingRole).trim(),
        openingLine: normalizeScalarEditorText(chapter.openingText).trim(),
        background: normalizeScalarEditorText(chapter.backgroundPath).trim(),
        music: normalizeScalarEditorText(chapter.bgmPath).trim(),
        musicAutoPlay: chapter.bgmAutoPlay ?? true,
        conditionVisible: chapter.showCompletionCondition ?? true,
      }))
      .filter((item) => item.sort > 0);
    const draftSort = state.selectedChapterId
      ? state.chapters.find((item) => item.id === state.selectedChapterId)?.sort || 0
      : Math.max(0, ...state.chapters.map((item) => Number(item.sort || 0))) + 1;
    const hasDraftExtra =
      normalizeScalarEditorText(state.chapterOpeningLine).trim().length > 0 ||
      normalizeScalarEditorText(state.chapterBackground).trim().length > 0 ||
      normalizeScalarEditorText(state.chapterMusic).trim().length > 0 ||
      state.chapterMusicAutoPlay !== true ||
      state.chapterConditionVisible !== true;
    if (hasDraftExtra && draftSort > 0) {
      const draftExtra = {
        chapterId: state.selectedChapterId || null,
        sort: draftSort,
        openingRole: normalizeScalarEditorText(state.chapterOpeningRole).trim() || state.narratorName || "旁白",
        openingLine: normalizeScalarEditorText(state.chapterOpeningLine).trim(),
        background: normalizeScalarEditorText(state.chapterBackground).trim(),
        music: normalizeScalarEditorText(state.chapterMusic).trim(),
        musicAutoPlay: state.chapterMusicAutoPlay,
        conditionVisible: state.chapterConditionVisible,
      };
      const index = chapterExtras.findIndex((item) => (draftExtra.chapterId ? item.chapterId === draftExtra.chapterId : item.sort === draftExtra.sort));
      if (index >= 0) {
        chapterExtras[index] = draftExtra;
      } else {
        chapterExtras.push(draftExtra);
      }
    }
    // DEBUG: 追踪 avatarFirstFramePath 和 avatarDurationMs 是否被正确保存
    const dbgNpcRoles = (state.npcRoles || []).map((r, i) => ({
      index: i,
      name: r.name,
      avatarFirstFramePath: r.avatarFirstFramePath,
      avatarDurationMs: r.avatarDurationMs,
    }));
    console.log("[storySettingsObject] npcRoles avatar fields:", JSON.stringify(dbgNpcRoles));
    return {
      roles: state.npcRoles.map(stripRoleVoiceConfig),
      narratorVoice: state.narratorVoice,
      narratorVoiceMode: state.narratorVoiceMode,
      narratorVoicePresetId: state.narratorVoicePresetId,
      narratorVoiceReferenceAudioPath: state.narratorVoiceReferenceAudioPath,
      narratorVoiceReferenceAudioName: state.narratorVoiceReferenceAudioName,
      narratorVoiceReferenceText: state.narratorVoiceReferenceText,
      narratorVoicePromptText: state.narratorVoicePromptText,
      narratorVoiceMixVoices: state.narratorVoiceMixVoices,
      intro: state.intro || "",
      globalBackground: state.globalBackground,
      coverPath: state.worldCoverPath,
      coverBgPath: state.worldCoverBgPath,
      allowRoleView: state.allowRoleView,
      allowChatShare: state.allowChatShare,
      publishStatus: state.worldPublishStatus,
      chapterExtras,
    };
  }

  function currentPlayerRole() {
    const pr = {
      ...createDefaultPlayerRole(),
      name: state.playerName,
      avatarPath: state.userAvatarPath,
      avatarBgPath: state.userAvatarBgPath,
      avatarSourcePath: state.userAvatarSourcePath,
      avatarFirstFramePath: state.userAvatarFirstFramePath,
      avatarDurationMs: state.userAvatarDurationMs,
      avatarImagePrompt: state.playerImagePrompt,
      avatarReferringPath: state.accountAvatarSourcePath, // 用户的参考图
      description: state.playerDesc,
      voice: state.playerVoice,
      voiceMode: state.playerVoiceMode,
      voicePresetId: state.playerVoicePresetId,
      voiceReferenceAudioPath: state.playerVoiceReferenceAudioPath,
      voiceReferenceAudioName: state.playerVoiceReferenceAudioName,
      voiceReferenceText: state.playerVoiceReferenceText,
      voicePromptText: state.playerVoicePromptText,
      voiceMixVoices: state.playerVoiceMixVoices,
      parameterCardJson: null,
    };
    WebDebugLogUtil.log("[currentPlayerRole] state.playerDesc:", state.playerDesc, "=> description:", pr.description);
    return pr;
  }

  function currentNarratorRole() {
    return {
      ...createDefaultNarratorRole(),
      name: state.narratorName,
      voice: state.narratorVoice,
      voiceMode: state.narratorVoiceMode,
      voicePresetId: state.narratorVoicePresetId,
      voiceReferenceAudioPath: state.narratorVoiceReferenceAudioPath,
      voiceReferenceAudioName: state.narratorVoiceReferenceAudioName,
      voiceReferenceText: state.narratorVoiceReferenceText,
      voicePromptText: state.narratorVoicePromptText,
      voiceMixVoices: state.narratorVoiceMixVoices,
      parameterCardJson: null,
    };
  }

  /**
   * 清理账号绑定的展示缓存，避免切换账号后短时间继续显示旧账号的数据。
   *
   * 用途：
   * - 登录新账号前，先把旧账号的作品、会话、头像等列表态清空；
   * - 后续即使刷新接口稍慢，页面也不会继续误显示上一个账号的数据。
   */
  function clearAccountBoundViewState() {
    state.projects = [];
    state.worlds = [];
    state.sessions = [];
    state.selectedProjectId = 0;
    state.homeRecommendWorldId = 0;
    state.accountAvatarPath = "";
    state.accountAvatarBgPath = "";
  }

  /**
   * 按主菜单页签刷新对应的数据。
   *
   * 用途：
   * - 点击底部主菜单时，主动拉取该页面依赖的数据，而不是只切换 activeTab；
   * - "我的/主页/创建故事"共用账号、项目、故事数据，"聊过"额外刷新会话列表。
   */
  /** ★ 2026-11-16 去重：同一轮分模块刷新进行中时不再叠加发起
   *  （tab 来回切换/快速点击会并发多轮 Promise.all，后端接口 10s+ 时请求雪崩成堆 pending） */
  let mainTabRefreshInFlight = false;
  async function refreshMainTabData(tab: AppTab) {
    if (!state.token.trim()) return;
    if (mainTabRefreshInFlight) return;
    mainTabRefreshInFlight = true;
    const needsSessionList = tab === "history" || tab === "my";
    const markLoading = (k: "user" | "projects" | "worlds" | "sessions", v: boolean) => {
      state.mainTabLoading[k] = v;
    };
    markLoading("user", true);
    markLoading("projects", true);
    markLoading("worlds", true);
    if (needsSessionList) markLoading("sessions", true);
    try {
      // ★ 分模块独立上屏：每个请求自己 then 写自己的 state，
      //   谁先回来谁先显示——不被最慢的接口（listWorlds 历史上 16s+）拖死整页。
      const userTask = api.getUser()
        .then((user: any) => {
          if (user) {
            state.userName = String((user as any).name || "");
            state.userId = Number((user as any).id || 0);
            const accountAvatarPath = String((user as any).avatarPath || "").trim();
            const accountAvatarBgPath = String((user as any).avatarBgPath || "").trim();
            state.accountAvatarPath = accountAvatarPath;
            state.accountAvatarBgPath = accountAvatarBgPath || accountAvatarPath;
          }
        })
        .catch(() => { /* 静默：下一轮 tab 切换重试 */ })
        .finally(() => markLoading("user", false));
      const projectsTask = api.getProjects()
        .then((projects: ProjectItem[]) => {
          state.projects = projects || [];
          if (!state.projects.length) {
            state.selectedProjectId = 0;
          } else if (!state.projects.find((item) => item.id === state.selectedProjectId)) {
            state.selectedProjectId = state.projects[0].id;
          }
        })
        .catch(() => { /* 静默 */ })
        .finally(() => markLoading("projects", false));
      const worldsTask = api.listWorlds(undefined, true)
        .then((worlds: WorldItem[]) => {
          state.worlds = worlds || [];
          if (tab === "home") {
            refreshRecommendedWorld();
          }
        })
        .catch(() => { /* 静默 */ })
        .finally(() => markLoading("worlds", false));
      const sessionTask = needsSessionList
        ? requestSessionList(undefined)
            .then((sessions: SessionItem[]) => {
              state.sessions = dedupeSessionsByWorld(sessions || []);
            })
            .catch(() => { /* 静默 */ })
            .finally(() => markLoading("sessions", false))
        : null;
      await Promise.all(sessionTask ? [userTask, projectsTask, worldsTask, sessionTask] : [userTask, projectsTask, worldsTask]);
    } catch (err) {
      state.notice = `刷新页面数据失败: ${(err as Error).message}`;
    } finally {
      mainTabRefreshInFlight = false;
    }
  }

  async function reloadAll() {
    saveSettings();
    if (!state.token.trim()) {
      clearRuntime();
      return;
    }
    state.loading = true;
    // ★ 2026-11-16 分模块渐进加载：冷启动（首屏）同样不阻塞整体。
    //   旧实现是一个 Promise.all 等 4 个接口全部回来才写 state —— 最慢的那个
    //   （listWorlds 历史上 16s+）会把「用户信息 / 项目 / 会话列表」一起拖到 16s 后才上屏，
    //   期间首屏只有空白。现在每个接口各自 .then() 写自己的 state，谁先回来谁先显示，
    //   并用 mainTabLoading 标志位驱动骨架屏（替代误导性的「暂无 XX」空态）。
    const markLoading = (k: "user" | "projects" | "worlds" | "sessions", v: boolean) => {
      state.mainTabLoading[k] = v;
    };
    markLoading("user", true);
    markLoading("projects", true);
    markLoading("worlds", true);
    markLoading("sessions", true);
    try {
      const userTask = api.getUser()
        .then((user: any) => {
          if (user) {
            state.userName = String((user as any).name || "");
            state.userId = Number((user as any).id || 0);
            const accountAvatarPath = String((user as any).avatarPath || "").trim();
            const accountAvatarBgPath = String((user as any).avatarBgPath || "").trim();
            state.accountAvatarPath = accountAvatarPath;
            state.accountAvatarBgPath = accountAvatarBgPath || accountAvatarPath;
          } else {
            state.userName = "";
            state.userId = 0;
            state.accountAvatarPath = "";
            state.accountAvatarBgPath = "";
          }
        })
        .catch(() => null)
        .finally(() => markLoading("user", false));

      const projectsTask = api.getProjects()
        .then((projects: ProjectItem[]) => {
          state.projects = projects || [];
          if (!state.projects.length) {
            state.selectedProjectId = 0;
          } else if (!state.projects.find((item) => item.id === state.selectedProjectId)) {
            state.selectedProjectId = state.projects[0].id;
          }
          if (state.selectedProjectId <= 0 && state.projects.length) {
            state.selectedProjectId = state.projects[0].id;
          }
          if (state.selectedProjectId > 0) {
            const currentProject = state.projects.find((item) => item.id === state.selectedProjectId) || state.projects[0];
            if (currentProject?.name) {
              state.selectedProjectNameCache = currentProject.name;
              storageSet("toonflow.selectedProjectNameCache", currentProject.name);
            }
          }
        })
        .catch(() => [])
        .finally(() => markLoading("projects", false));

      const worldsTask = api.listWorlds(undefined, true)
        .then((worlds: WorldItem[]) => {
          state.worlds = worlds || [];
          refreshRecommendedWorld();
          if (!state.worldId && state.selectedProjectId > 0) {
            const maybeWorld = worlds.find((item) => item.projectId === state.selectedProjectId && isWorldPublished(item));
            if (maybeWorld) {
              state.notice = `已加载 ${maybeWorld.name}`;
            }
          }
        })
        .catch(() => [])
        .finally(() => markLoading("worlds", false));

      const sessionsTask = requestSessionList(undefined)
        .then((sessions: SessionItem[]) => {
          state.sessions = dedupeSessionsByWorld(sessions || []);
        })
        .catch(() => [] as SessionItem[])
        .finally(() => markLoading("sessions", false));

      await Promise.all([userTask, projectsTask, worldsTask, sessionsTask]);
      if (!state.projects.length) {
        state.notice = "当前账号暂无项目";
      } else if (!state.notice) {
        state.notice = `已加载 ${state.projects.length} 个项目`;
      }
    } catch (err) {
      state.notice = `加载失败: ${(err as Error).message}`;
    } finally {
      state.loading = false;
    }
  }

  async function loginAndSaveToken() {
    if (!state.loginUsername.trim() || !state.loginPassword.trim()) {
      state.notice = "请输入用户名和密码";
      return;
    }
    state.loading = true;
    try {
      const result = await api.login(state.loginUsername.trim(), state.loginPassword);
      clearAccountBoundViewState();
      state.token = result.token;
      state.userName = result.name || state.loginUsername.trim();
      state.userId = result.id || 0;
      saveSettings();
      state.notice = "登录成功";
      await reloadAll();
      await ensureSettingsPanelData(true);
      state.activeTab = "my";
    } catch (err) {
      state.notice = `登录失败: ${(err as Error).message}`;
    } finally {
      state.loading = false;
    }
  }

  async function registerAndLogin(username: string, password: string) {
    const trimmedName = username.trim();
    if (!trimmedName || !password.trim()) {
      throw new Error("请输入账号和密码");
    }
    state.loading = true;
    try {
      const result = await api.register(trimmedName, password);
      state.loginUsername = trimmedName;
      state.loginPassword = password;
      clearAccountBoundViewState();
      state.token = result.token;
      state.userName = result.name || trimmedName;
      state.userId = result.id || 0;
      saveSettings();
      state.notice = "注册成功";
      await reloadAll();
      await ensureSettingsPanelData(true);
      state.activeTab = "my";
    } catch (err: any) {
      state.notice = `注册失败: ${err?.message || err}`;
    } finally {
      state.loading = false;
    }
  }

  async function changePassword(oldPassword: string, newPassword: string) {
    if (!state.token.trim()) throw new Error("请先登录账号");
    await api.changePassword(oldPassword, newPassword);
    state.loginPassword = newPassword;
    saveSettings();
    state.notice = "密码已更新";
  }

  function saveConnection() {
    saveSettings();
    state.notice = state.token.trim() ? "连接设置已保存" : "连接设置已保存，请先登录";
  }

  function clearToken() {
    state.token = "";
    state.userName = "";
    state.userId = 0;
    clearAccountBoundViewState();
    state.accountAvatarPath = "";
    state.accountAvatarBgPath = "";
    state.settingsPanelLoaded = false;
    state.settingsTextConfigs = [];
    state.settingsImageConfigs = [];
    state.settingsVoiceDesignConfigs = [];
    state.settingsVoiceCloneConfigs = [];
    state.settingsEmbeddingConfigs = [];
    state.settingsVoiceConfigs = [];
    state.settingsAiModelMap = [];
    state.settingsTextModelList = {};
    state.storyPrompts = [];
    saveSettings();
    clearRuntime();
    state.notice = "已退出登录";
  }

  function setTab(tab: AppTab) {
    state.activeTab = tab;
    if (tab === "settings" && state.token.trim()) {
      void ensureSettingsPanelData();
      return;
    }
    if (["home", "create", "history", "my"].includes(tab) && state.token.trim()) {
      void refreshMainTabData(tab);
    }
  }

  function selectProject(projectId: number) {
    state.selectedProjectId = projectId;
    storageSet("toonflow.selectedProjectId", String(projectId));
    const currentProject = state.projects.find((item) => item.id === projectId);
    if (currentProject?.name) {
      state.selectedProjectNameCache = currentProject.name;
      storageSet("toonflow.selectedProjectNameCache", currentProject.name);
    }
  }

  async function startNewStoryDraft() {
    cancelStoryEditorAutoPersist();
    editorPersistMuted = true;
    bumpStoryEditorContextToken();
    try {
      resetStoryEditor();
      state.createStep = 0;
      state.worldPublishStatus = "draft";
      state.activeTab = "create";
      if (!state.selectedProjectId && state.projects.length) {
        state.selectedProjectId = state.projects[0].id;
      }
      primeStoryEditorPersistState();
    } finally {
      editorPersistMuted = false;
    }
  }

  async function loadWorldForEdit(world: WorldItem) {
    cancelStoryEditorAutoPersist();
    editorPersistMuted = true;
    state.loading = true;
    const requestToken = bumpStoryEditorContextToken();
    try {
      // 切故事时先清空当前编辑指针，避免残留的 worldId/chapterId 被后续自动保存误用。
      state.worldId = 0;
      state.selectedChapterId = null;
      state.chapters = [];
      const worldDetail = await api.getWorldById(world.id);
      const chapters = await api.getChapter(world.id).catch(() => []);
      if (requestToken !== storyEditorContextToken) {
        return;
      }
      if (!worldDetail) {
        throw new Error("未找到世界观");
      }
      state.worldId = worldDetail.id;
      state.worldName = worldDetail.name || "";

      state.worldGlobalBackground = worldDetail.worldGlobalBackground || "";
      state.worldCoverPath = worldDetail.coverPath || worldDetail.settings?.coverPath || worldDetail.settings?.coverBgPath || "";
      state.worldCoverBgPath = worldDetail.settings?.coverBgPath || worldDetail.coverPath || worldDetail.settings?.coverPath || "";
      state.worldPublishStatus = worldDetail.publishStatus || worldDetail.settings?.publishStatus || "draft";
      state.intro = worldDetail.intro || "";
      state.globalBackground = worldDetail.settings?.globalBackground || "";
      state.allowRoleView = worldDetail.settings?.allowRoleView ?? true;
      state.allowChatShare = worldDetail.settings?.allowChatShare ?? true;
      state.playerName = worldDetail.playerRole?.name || "用户";
      state.playerDesc = worldDetail.playerRole?.description || "";
      state.playerImagePrompt = worldDetail.playerRole?.avatarImagePrompt || "";
      state.userAvatarPath = worldDetail.playerRole?.avatarPath || "";
      state.userAvatarBgPath = worldDetail.playerRole?.avatarBgPath || "";
      state.userAvatarSourcePath = worldDetail.playerRole?.avatarSourcePath || "";
      state.playerVoice = worldDetail.playerRole?.voice || "";
      state.playerVoiceMode = worldDetail.playerRole?.voiceMode || "text";
      state.playerVoicePresetId = worldDetail.playerRole?.voicePresetId || "";
      state.playerVoiceReferenceAudioPath = worldDetail.playerRole?.voiceReferenceAudioPath || "";
      state.playerVoiceReferenceAudioName = worldDetail.playerRole?.voiceReferenceAudioName || "";
      state.playerVoiceReferenceText = worldDetail.playerRole?.voiceReferenceText || "";
      state.playerVoicePromptText = worldDetail.playerRole?.voicePromptText || "";
      state.playerVoiceMixVoices = worldDetail.playerRole?.voiceMixVoices || [];
      state.narratorName = worldDetail.narratorRole?.name || "旁白";
      state.narratorVoice = worldDetail.narratorRole?.voice || "混合（清朗温润）";
      state.narratorVoiceMode = worldDetail.narratorRole?.voiceMode || "text";
      state.narratorVoicePresetId = worldDetail.narratorRole?.voicePresetId || "";
      state.narratorVoiceReferenceAudioPath = worldDetail.narratorRole?.voiceReferenceAudioPath || "";
      state.narratorVoiceReferenceAudioName = worldDetail.narratorRole?.voiceReferenceAudioName || "";
      state.narratorVoiceReferenceText = worldDetail.narratorRole?.voiceReferenceText || "";
      state.narratorVoicePromptText = worldDetail.narratorRole?.voicePromptText || "";
      state.narratorVoiceMixVoices = worldDetail.narratorRole?.voiceMixVoices || [];
      state.npcRoles = (worldDetail.settings?.roles || [])
        .filter((item) => item.id !== "player" && item.id !== "narrator")
        .map(stripRoleVoiceConfig);
      state.chapters = chapters || [];
      const firstChapter = state.chapters[0] || null;
      if (firstChapter) {
        await selectChapter(firstChapter.id, false);
      } else {
        resetChapterDraft();
      }
      state.createStep = 0;
      state.activeTab = "create";
      primeStoryEditorPersistState();
    } finally {
      editorPersistMuted = false;
      state.loading = false;
    }
  }

  async function openWorldForEdit(world: WorldItem) {
    if (!canEditWorld(world)) {
      state.notice = "只能编辑自己的故事";
      return;
    }
    WebDebugLogUtil.log("[openWorldForEdit] world.playerRole.description:", world?.playerRole?.description);
    // sessionDetail.world 可能是游玩开始时的旧快照，saveWorld 更新了 DB 但没有更新它。
    // 必须用 world.id 重新从 DB 拉最新数据，避免用旧快照覆盖已保存的内容。
    await loadWorldForEdit({ id: world.id } as WorldItem);
  }

  async function reopenPublishedWorldAsDraft(world: WorldItem) {
    if (!canEditWorld(world)) {
      state.notice = "只能编辑自己的故事";
      return;
    }
    await loadWorldForEdit(world);
    state.worldPublishStatus = "draft";
    await saveWorldOnly("draft");
    state.notice = "已转回草稿，可继续编辑";
  }

  /**
   * 复制一个已发布/发布中的故事为全新的草稿副本，并立即打开副本进入编辑页。
   * 复制动作必须生成独立世界，避免修改副本时影响原故事资源或发布状态。
   */
  async function copyWorldAsDraft(world: WorldItem) {
    if (!canEditWorld(world)) {
      state.notice = "只能复制自己的故事";
      return;
    }
    state.loading = true;
    try {
      const copiedWorld = await api.copyWorld(Number(world.id));
      if (Number(copiedWorld.projectId || 0) > 0 && Number(copiedWorld.projectId || 0) !== Number(state.selectedProjectId || 0)) {
        selectProject(Number(copiedWorld.projectId || 0));
      }
      // 先刷新"我的作品"列表，让新副本立刻出现在草稿箱里。
      await reloadAll();
      // 再打开副本详情，确保用户直接进入新草稿的编辑页，而不是停留在原故事卡片。
      await loadWorldForEdit(copiedWorld);
      state.worldPublishStatus = "draft";
      state.notice = `已复制为草稿：${copiedWorld.name || "未命名故事"}`;
    } catch (err) {
      state.notice = `复制故事失败: ${(err as Error).message}`;
    } finally {
      state.loading = false;
    }
  }

  /**
   * 查询其他故事里的可导入角色列表。
   * 创建页弹窗只需要分页结果，不需要把查询状态长期塞进全局 store。
   */
  async function listImportableRoles(input: {
    worldName?: string;
    roleName?: string;
    page?: number;
    pageSize?: number;
  }): Promise<ImportableRoleListResult> {
    return api.listImportableRoles({
      excludeWorldId: Number(state.worldId || 0) || undefined,
      worldName: String(input.worldName || "").trim() || undefined,
      roleName: String(input.roleName || "").trim() || undefined,
      page: Number(input.page || 1),
      pageSize: Number(input.pageSize || 20),
    });
  }

  /**
   * 把其他故事里的角色复制到当前草稿。
   * 这里追加的是后端已经复制好资源的独立角色副本，因此后续编辑不会影响源故事。
   */
  async function importRoleFromWorld(sourceWorldId: number, roleId: string): Promise<ImportWorldRoleResult> {
    const imported = await api.importWorldRole(sourceWorldId, roleId);
    state.npcRoles.push(stripRoleVoiceConfig(imported.role));
    scheduleStoryEditorAutoPersist(120);
    state.notice = `已导入角色：${imported.role.name || "新角色"}`;
    return imported;
  }

  async function deleteWorld(world: WorldItem) {
    await api.deleteWorld(Number(world.id));
    if (Number(state.worldId || 0) === Number(world.id || 0)) {
      resetStoryEditor();
    }
    await reloadAll();
    state.notice = "草稿已删除";
  }

  /**
   * 删除指定章节，并把编辑器切换到相邻章节或新的空草稿。
   * 删除后会重新保存故事设置，避免世界设置里残留已删除章节的附加配置。
   */
  async function deleteChapter(chapterId: number) {
    const targetId = Number(chapterId || 0);
    if (!Number.isFinite(targetId) || targetId <= 0) {
      throw new Error("chapterId 无效");
    }
    const beforeDelete = orderedChapters();
    const deletedIndex = beforeDelete.findIndex((item) => Number(item.id || 0) === targetId);
    if (deletedIndex < 0) {
      throw new Error("未找到章节");
    }

    await api.deleteChapter(targetId);
    const remaining = beforeDelete
      .filter((item) => Number(item.id || 0) !== targetId)
      .map((item, index) => ({
        ...item,
        // 与后端删除后的排序保持一致，避免标签显示和下一章 fallback 使用旧序号。
        sort: index + 1,
      }));
    state.chapters = remaining;

    const nextChapter = remaining[Math.min(deletedIndex, remaining.length - 1)] || null;
    if (nextChapter) {
      await selectChapter(nextChapter.id, false);
    } else {
      beginNewChapterDraft();
    }

    if (state.worldId) {
      await saveWorldOnly("preserve");
    }
    state.notice = "章节已删除";
    primeStoryEditorPersistState();
  }

  function resetChapterDraft() {
    const nextSort = Math.max(0, ...state.chapters.map((item) => Number(item.sort || 0))) + 1;
    const empty = createEmptyEditorState(nextSort);
    state.selectedChapterId = null;
    state.chapterTitle = empty.title;
    state.chapterContent = empty.content || "";
    state.chapterEntryCondition = "";
    state.chapterCondition = "";
    state.chapterOpeningRole = empty.openingRole || "旁白";
    state.chapterOpeningLine = empty.openingText || "";
    state.chapterBackground = empty.backgroundPath || "";
    state.chapterMusic = empty.bgmPath || "";
    state.chapterMusicAutoPlay = empty.bgmAutoPlay ?? true;
    state.chapterConditionVisible = empty.showCompletionCondition ?? true;
    state.chapterRuntimeOutlineAutoGenerate = true;
    state.chapterRuntimeOutlineText = normalizeRuntimeOutlineEditorText(empty.runtimeOutline);
  }

  function beginNewChapterDraft() {
    const nextSort = Math.max(0, ...state.chapters.map((item) => Number(item.sort || 0))) + 1;
    state.selectedChapterId = null;
    state.chapterTitle = `第 ${nextSort} 章`;
    state.chapterContent = "";
    state.chapterEntryCondition = "";
    state.chapterCondition = "";
    state.chapterOpeningRole = state.narratorName || "旁白";
    state.chapterOpeningLine = "";
    state.chapterBackground = "";
    state.chapterMusic = "";
    state.chapterMusicAutoPlay = true;
    state.chapterConditionVisible = true;
    state.chapterRuntimeOutlineAutoGenerate = true;
    state.chapterRuntimeOutlineText = "";
    primeStoryEditorPersistState();
  }

  async function selectChapter(chapterId: number | null, saveCurrent = true) {
    if (saveCurrent) {
      await saveChapterDraft(false);
    }
    if (chapterId === null) {
      beginNewChapterDraft();
      return;
    }
    const chapter = state.chapters.find((item) => item.id === chapterId);
    if (!chapter) {
      resetChapterDraft();
      return;
    }
    const extractedOpening = extractOpeningContentParts(chapter.content);
    const openingRole = normalizeScalarEditorText(chapter.openingRole).trim() || extractedOpening?.role || "旁白";
    const openingLine = normalizeScalarEditorText(chapter.openingText).trim() || extractedOpening?.line || "";
    const normalizedChapter = normalizeOpeningEditorFields(
      openingRole,
      openingLine,
      stripLeadingOpeningArtifacts(chapter.content, openingRole, openingLine),
    );
    state.selectedChapterId = chapter.id;
    state.chapterTitle = normalizeDisplayChapterTitle(chapter.title, chapter.sort);
    state.chapterContent = normalizedChapter.content;
    state.chapterEntryCondition = normalizeConditionEditorText(chapter.entryCondition);
    state.chapterCondition = normalizeConditionEditorText(chapter.completionCondition);
    state.chapterOpeningRole = normalizedChapter.openingRole;
    state.chapterOpeningLine = normalizedChapter.openingLine;
    state.chapterBackground = normalizeScalarEditorText(chapter.backgroundPath);
    state.chapterMusic = normalizeScalarEditorText(chapter.bgmPath);
    state.chapterMusicAutoPlay = chapter.bgmAutoPlay ?? true;
    state.chapterConditionVisible = chapter.showCompletionCondition ?? true;
    state.chapterRuntimeOutlineAutoGenerate = true;
    state.chapterRuntimeOutlineText = normalizeRuntimeOutlineEditorText(chapter.runtimeOutline);
    primeStoryEditorPersistState();
  }

  async function saveWorldOnly(statusMode: SaveWorldStatusMode = "preserve", reloadAfter = true, forceRefreshRoleCards = false) {
    const requestToken = storyEditorContextToken;
    const targetStatus = statusMode === "published"
      ? "published"
      : statusMode === "draft"
        ? "draft"
        : state.worldPublishStatus || "draft";
    const payload = {
      worldId: state.worldId || undefined,
      projectId: state.selectedProjectId,
      name: state.worldName.trim(),
      intro: state.intro.trim(),
      worldGlobalBackground: state.worldGlobalBackground.trim(),
      coverPath: state.worldCoverPath,
      publishStatus: targetStatus,
      settings: storySettingsObject(),
      playerRole: currentPlayerRole(),
      narratorRole: currentNarratorRole(),
      forceRefreshRoleCards,
    };
    const result = await api.saveWorld(payload);
    if (requestToken !== storyEditorContextToken) {
      return result;
    }
    state.worldId = result.id;
    state.worldPublishStatus = result.publishStatus || result.settings?.publishStatus || targetStatus;
    // 用 result 更新 sessionDetail.world，避免下次 loadWorldForEdit 从 DB 读到异步覆盖后的旧值
    if (state.sessionDetail && Number((state.sessionDetail as any).world?.id) === result.id) {
      (state.sessionDetail as any).world = result;
    }
    if (reloadAfter) {
      await reloadWorldsAfterSave();
    }
    return result;
  }

  async function saveChapterDraft(
    showNotice = true,
    statusOverride?: "draft" | "published",
    worldStatusMode: SaveWorldStatusMode = "preserve",
    persistWorldAfter = true,
    reloadAfterPersist = true,
  ) {
    const requestToken = storyEditorContextToken;
    if (!state.worldId) {
      const world = await saveWorldOnly("draft");
      if (requestToken !== storyEditorContextToken) {
        return world as unknown as ChapterItem;
      }
      state.worldId = world.id;
    }
    const chapterBody = stripLeadingOpeningArtifacts(state.chapterContent, state.chapterOpeningRole, state.chapterOpeningLine);
    const persistedContent = buildPersistedChapterContent(
      chapterBody,
      state.chapterOpeningRole,
      state.chapterOpeningLine,
      state.narratorName || "旁白",
    );
    const entryConditionText = normalizeConditionEditorText(state.chapterEntryCondition);
    const completionConditionText = normalizeConditionEditorText(state.chapterCondition);
    // 勾选"自动"时由后端基于正文重建 Phase Graph；关闭时才使用手写 JSON。
    const runtimeOutline = state.chapterRuntimeOutlineAutoGenerate
      ? null
      : parseRuntimeOutlineEditorText(state.chapterRuntimeOutlineText);
    state.chapterContent = chapterBody;
    state.chapterEntryCondition = entryConditionText;
    state.chapterCondition = completionConditionText;
    state.chapterOpeningLine = normalizeScalarEditorText(state.chapterOpeningLine).trim();
    state.chapterOpeningRole = normalizeScalarEditorText(state.chapterOpeningRole).trim() || state.narratorName || "旁白";
    state.chapterBackground = normalizeScalarEditorText(state.chapterBackground).trim();
    state.chapterMusic = normalizeScalarEditorText(state.chapterMusic).trim();
    const chapterSort = state.selectedChapterId
      ? state.chapters.find((item) => item.id === state.selectedChapterId)?.sort || state.chapters.length + 1
      : state.chapters.length + 1;
    const chapterTitle = normalizeDisplayChapterTitle(state.chapterTitle, chapterSort) || `第 ${chapterSort} 章`;
    const chapterPayload = {
      chapterId: state.selectedChapterId || undefined,
      worldId: state.worldId,
      chapterKey: chapterTitle,
      backgroundPath: state.chapterBackground,
      openingRole: state.chapterOpeningRole,
      openingText: state.chapterOpeningLine,
      bgmPath: state.chapterMusic,
      bgmAutoPlay: state.chapterMusicAutoPlay,
      showCompletionCondition: state.chapterConditionVisible,
      title: chapterTitle,
      content: persistedContent,
      entryCondition: safeJsonParse(entryConditionText, entryConditionText || null),
      completionCondition: safeJsonParse(completionConditionText, completionConditionText || null),
      runtimeOutline: runtimeOutline || undefined,
      sort: chapterSort,
      status: statusOverride || "draft",
    };
    const saved = await api.saveChapter(chapterPayload);
    if (requestToken !== storyEditorContextToken) {
      return saved;
    }
    const index = state.chapters.findIndex((item) => item.id === saved.id);
    if (index >= 0) {
      state.chapters[index] = saved;
    } else {
      state.chapters.push(saved);
    }
    state.selectedChapterId = saved.id;
    if (showNotice) {
      state.notice = "章节已保存";
    }
    if (persistWorldAfter) {
      await saveWorldOnly(worldStatusMode, false);
      if (reloadAfterPersist) {
        await reloadWorldsAfterSave();
      }
    }
    if (state.chapterRuntimeOutlineAutoGenerate) {
      state.chapterRuntimeOutlineText = normalizeRuntimeOutlineEditorText(saved.runtimeOutline);
    }
    primeStoryEditorPersistState();
    return saved;
  }

  function formatChapterRuntimeOutlineDraft() {
    const next = formatRuntimeOutlineEditorText(state.chapterRuntimeOutlineText);
    if (!next) {
      state.chapterRuntimeOutlineText = "";
      state.notice = "当前没有可格式化的 Phase Graph";
      return;
    }
    state.chapterRuntimeOutlineText = next;
    state.notice = "已格式化 Phase Graph";
  }

  async function generateChapterRuntimeOutlineDraft() {
    const outline = await api.previewRuntimeOutline({
      openingRole: state.chapterOpeningRole,
      openingText: state.chapterOpeningLine,
      content: state.chapterContent,
      entryCondition: state.chapterEntryCondition || undefined,
      completionCondition: state.chapterCondition || undefined,
      // "生成草稿"必须从章节正文重新构建 Phase Graph。
      // 如果把编辑框里的旧 JSON 传给后端，后端会按"作者显式配置"优先保留旧 phases，
      // 这样曾经误生成的非事件节点会一直残留。
      runtimeOutline: undefined,
    });
    state.chapterRuntimeOutlineText = `${JSON.stringify(outline || {}, null, 2)}\n`;
    state.notice = "已生成章节 Phase Graph 草稿";
  }

  async function saveStoryEditor(publish: boolean | null = null, startNextDraft = false, successNotice: string | null = "保存成功") {
    const requestToken = storyEditorContextToken;
    const targetWorldStatusMode: SaveWorldStatusMode = publish === true ? "published" : publish === false ? "draft" : "preserve";
    const targetChapterStatus = targetWorldStatusMode === "published"
      ? "published"
      : targetWorldStatusMode === "draft"
        ? "draft"
        : state.worldPublishStatus === "published"
          ? "published"
          : "draft";
    if (publish === true) {
      state.notice = "发布中，正在生成角色参数和章节快照...";
    }
    if (!state.worldId) {
      const world = await saveWorldOnly("draft");
      if (requestToken !== storyEditorContextToken) {
        return world;
      }
      state.worldId = world.id;
    }
    try {
      if (state.chapterTitle.trim() || state.chapterContent.trim() || state.chapterOpeningLine.trim()) {
        await saveChapterDraft(false, targetChapterStatus, "preserve", false);
        if (requestToken !== storyEditorContextToken) {
          return null;
        }
      }
      const world = await saveWorldOnly(targetWorldStatusMode, true, publish === false);
      if (requestToken !== storyEditorContextToken) {
        return world;
      }
      if (startNextDraft) {
        beginNewChapterDraft();
      }
      if (successNotice !== null) {
        state.notice = successNotice || (targetWorldStatusMode === "published" ? "故事已发布" : "故事已保存");
      }
      primeStoryEditorPersistState();
      return world;
    } catch (err) {
      if (requestToken === storyEditorContextToken && publish === true && state.worldId) {
        await Promise.allSettled([
          loadWorldForEdit({ id: state.worldId } as WorldItem),
          reloadWorldsAfterSave(),
        ]);
      }
      throw err;
    }
  }

  async function reloadWorldsAfterSave() {
    const [worlds, sessions] = await Promise.all([
      api.listWorlds(undefined, true).catch(() => state.worlds),
      requestSessionList(undefined).catch(() => state.sessions),
    ]);
    state.worlds = worlds;
    refreshRecommendedWorld();
    state.sessions = dedupeSessionsByWorld(sessions);
  }

  async function saveCurrentChapterAndSelect(targetChapterId: number | null) {
    await saveChapterDraft(false);
    if (targetChapterId === null) {
      beginNewChapterDraft();
    } else {
      await selectChapter(targetChapterId, false);
    }
    primeStoryEditorPersistState();
  }

  /**
   * 新开局公共尾部：应用初始化结果 → 拉开场白（流式）→ 首章编排（流式）→ 收尾。
   * startFromWorld（新建会话）与 replaySession（原地重置）共用，避免两份拷贝漂移。
   * 调用前需已设置首启独占链标记（runtimeProcessingPending / sessionStartupPriming 等）。
   */
  async function runOpeningSequenceAfterInit(world: WorldItem, initResult: any, quickText = "") {
    applyInitializedSessionDetail(world, initResult);
    await refreshSessionStoryInfo();
    state.sessionOpening = false;
    state.sessionOpeningStage = "";

    // 正式游玩和章节调试保持一致：先独立拿开场白，再独立拉第一章编排。
    const introduction = normalizeSessionOrchestrationResult(await api.introduceStory(state.currentSessionId));
    if (introduction.plan) {
      applySessionOrchestrationResult(introduction);
      await refreshSessionStoryInfo();
      if (shouldStreamSessionPlanFromPlan(introduction.plan)) {
        state.sessionRuntimeStage = "播放开场白";
        await streamSessionIntroductionPlan(introduction, []);
        if (state.sessionRuntimeStage === "播放开场白") {
          state.sessionRuntimeStage = "";
        }
      }
    }

    const firstChapterResult = normalizeSessionOrchestrationResult(await api.orchestrateSession(state.currentSessionId));
    if (firstChapterResult.plan) {
      const history = conversationMessages();
      applySessionOrchestrationResult(firstChapterResult);
      await refreshSessionStoryInfo();
      if (shouldStreamSessionPlanFromPlan(firstChapterResult.plan)) {
        state.sessionRuntimeStage = "生成第一章内容";
        await streamSessionPlan(firstChapterResult, history);
        if (state.sessionRuntimeStage === "生成第一章内容") {
          state.sessionRuntimeStage = "";
        }
      }
    }
    WebDebugLogUtil.log("[resolveSessionOrchestration] firstChapterResult 实时请求编排结果", firstChapterResult);
    void refreshSessionListState();
    state.runtimeProcessingPending = false;
    state.sessionStartupPriming = false;
    if (quickText.trim()) {
      state.sendText = quickText.trim();
      await sendMessage();
    }
  }

  async function startFromWorld(world: WorldItem, quickText = "") {
    try {
      clearPendingSessionOrchestrationPrefetch();
      // 正式游玩入口必须先清空上一轮章节调试态，避免误触发调试 streamlines。
      resetDebugSessionState();
      clearRuntimeRetryState();
      state.notice = "正在进入故事...";
      state.activeTab = "play";
      state.sessionViewMode = "live";
      state.sessionPlaybackStartIndex = 0;
      const existingSession = state.sessions.find((item) => Number(item.worldId || 0) === Number(world.id || 0))
        || await fetchLatestSessionForWorld(Number(world.id || 0))
        || null;
      if (existingSession?.sessionId) {
        state.notice = "正在继续上次故事...";
        // 继续旧会话时不能占用"首开独占链"标记。
        // 否则 openSession() 内部的自动续编排会被 runtimeProcessingPending / sessionStartupPriming 直接短路。
        state.runtimeProcessingPending = false;
        state.sessionStartupPriming = false;
        await openSession(existingSession.sessionId, { resumeLatest: true });
        if (quickText.trim()) {
          state.sendText = quickText.trim();
          await sendMessage();
        }
        return;
      }
      // 正式游玩首启阶段要独占"开场白 -> 首轮编排"这段启动链。
      // 否则播放页 watcher 会在开场白播完后把最后一条旁白误判成 waiting_next，
      // 提前触发 continueSessionNarrative()，和这里手动发起的首轮 /game/orchestration 并发撞车。
      state.runtimeProcessingPending = true;
      // 正式首开需要独占"开场白 -> 首章编排"这条启动链。
      // 否则开场白提交后触发的后台预取会和手动首章编排并发，形成双 /game/orchestration。
      state.sessionStartupPriming = true;
      state.sessionOpening = true;
      state.sessionOpeningStage = "初始化会话";
      state.sessionOpenError = "";
      state.sessionRuntimeStage = "";
      state.sessionResumeLatestOnOpen = false;
      state.sessionDetail = null;
      state.messages = [];
      state.sessionOpeningStage = "正在初始化故事...";
      state.notice = "正在初始化故事...";
      const initResult = await api.initStory({
        worldId: world.id,
        projectId: world.projectId,
        title: world.name || "会话",
        initialState: null,
        skipOpening: false,
      });
      await runOpeningSequenceAfterInit(world, initResult, quickText);
    } catch (error) {
      const message = asUiErrorMessage(error);
      state.sessionOpenError = message;
      state.notice = `进入游玩失败: ${message}`;
    } finally {
      state.sessionStartupPriming = false;
      state.runtimeProcessingPending = false;
      state.sessionOpening = false;
      state.sessionOpeningStage = "";
    }
  }

  async function continueSessionForWorld(
    worldId: number,
    fallbackSessionId = "",
    options?: { playback?: boolean; playbackIndex?: number },
  ) {
    state.notice = options?.playback ? "正在打开剧情回放..." : "正在进入故事...";
    state.sessionOpening = true;
    state.sessionOpeningStage = options?.playback ? "正在加载回放..." : "正在继续上次故事...";
    state.sessionOpenError = "";
    state.sessionRuntimeStage = "";
    const targetWorldId = Number(worldId || 0);
    const fallbackId = String(fallbackSessionId || "").trim();
    const existingSession = Number.isFinite(targetWorldId) && targetWorldId > 0
      ? state.sessions.find((item) => Number(item.worldId || 0) === targetWorldId)
        || await fetchLatestSessionForWorld(targetWorldId)
        || null
      : null;
    const sessionId = String(existingSession?.sessionId || fallbackId).trim();
    if (!sessionId) {
      state.sessionOpening = false;
      state.sessionOpeningStage = "";
      throw new Error("未找到可继续的会话");
    }
    try {
      await openSession(sessionId, {
        ...options,
        resumeLatest: !options?.playback,
      });
    } finally {
      state.sessionOpening = false;
      state.sessionOpeningStage = "";
    }
  }

  async function quickStart() {
    const world = recommendedWorld();
    if (!world) {
      state.notice = "当前没有可游玩故事";
      return;
    }
    await startFromWorld(world, state.quickInput.trim());
    state.quickInput = "";
  }

  async function openSession(sessionId: string, options?: { playback?: boolean; playbackIndex?: number; resumeLatest?: boolean }) {
    WebDebugLogUtil.log("[aiGame] openSession start", {
      sessionId,
      playback: Boolean(options?.playback),
      resumeLatest: Boolean(options?.resumeLatest),
      isResume: Boolean(options?.resumeLatest),
    });
    clearPendingSessionOrchestrationPrefetch();
    clearRuntimeRetryState();
    // 打开正式会话时同步清掉章节调试态，确保后续自动推进只走正式链。
    resetDebugSessionState();
    state.notice = options?.playback ? "正在打开剧情回放..." : "正在进入故事...";
    state.activeTab = "play";
    state.sessionViewMode = options?.playback ? "playback" : "live";
    state.sessionPlaybackStartIndex = Math.max(0, Number(options?.playbackIndex || 0));
    state.sessionResumeLatestOnOpen = Boolean(options?.resumeLatest && !options?.playback);
    state.currentSessionId = sessionId;
    state.sessionOpening = true;
    state.sessionOpeningStage = options?.playback ? "读取回放数据" : "读取记忆与角色参数";
    state.sessionOpenError = "";
    state.sessionEndDialog = null;
    state.sessionEndDialogDetail = "";
    state.sessionFailedAcknowledged = false;
    state.sessionFreeMode = false;
    // ★ 插嘴标记属于会话上下文，切换/打开会话时必须清除，避免串到其他会话
    state.interruptSpeechPending = false;
    // 开关另算：它要读目标会话的值（在 applyLoadedSessionMeta 里重读），
    // 这里先按关闭兜底，防止 meta 还没到就被误当成"沿用上一个会话的开启态"。
    state.speakerRecallEnabled = false;
    state.notice = options?.playback ? "正在读取回放数据..." : "正在读取记忆与角色参数...";
    state.sessionRuntimeStage = "";
    state.sessionDetail = null;
    state.messages = [];
    try {
      const streamStartAt = Date.now();
      let metaAt = 0;
      let firstMessageAt = 0;
      await api.openSessionStream(
        sessionId,
        {
          onMeta: async (meta) => {
            applyLoadedSessionMeta(meta);
            if (metaAt === 0) metaAt = Date.now();
            // meta 到达即可渲染骨架，不必等 messages
            state.sessionOpeningStage = options?.playback ? "同步回放进度" : "同步游戏进度";
            state.notice = options?.playback ? "正在同步回放进度..." : "正在同步游戏进度...";
          },
          onMessage: async (msg) => {
            if (firstMessageAt === 0) firstMessageAt = Date.now();
            appendStreamedMessage(msg);
            const lastMsg = msg;
            WebDebugLogUtil.log("[aiGame] openSession streamed message", {
              sessionId,
              id: Number(lastMsg.id || 0),
              role: lastMsg.role,
              roleType: lastMsg.roleType,
              contentPreview: String(lastMsg.content || "").slice(0, 60),
            });
          },
          onDone: async (summary) => {
            WebDebugLogUtil.log("[aiGame] openSession stream done", {
              sessionId,
              isResume: Boolean(options?.resumeLatest),
              total: summary.total,
              minId: summary.minId,
              hasMore: summary.hasMore,
              metaToFirstMessageMs: metaAt > 0 ? metaAt - streamStartAt : -1,
              streamTotalMs: Date.now() - streamStartAt,
            });
            state.sessionHasMoreHistory = Boolean(summary.hasMore);
          },
        },
        { messageLimit: 30 },
      );
      if (!options?.playback) {
        await refreshSessionStoryInfo();
      }
      if (!options?.playback) {
        scheduleSessionNarrativeIfSystemTurn();
      }
      // 会话打开成功，启动编排检测器
      startOrchestrationChecker();
      void refreshSessionListState();
    } catch (error) {
      const message = asUiErrorMessage(error);
      state.sessionOpenError = message;
      state.notice = `${options?.playback ? "打开回放失败" : "打开会话失败"}: ${message}`;
      throw error;
    } finally {
      state.sessionOpening = false;
      state.sessionOpeningStage = "";
    }
  }

  /** 瀑布式加载更多历史消息（向前翻页） */
  async function loadMoreSessionHistory(): Promise<void> {
    if (state.sessionHistoryLoading) return;
    const sessionId = state.currentSessionId.trim();
    if (!sessionId) return;
    const earliestId = state.messages.reduce((min, m) => {
      const id = Number(m.id || 0);
      return id > 0 && (min === 0 || id < min) ? id : min;
    }, 0);
    if (!earliestId) return;
    state.sessionHistoryLoading = true;
    try {
      await api.openSessionStream(
        sessionId,
        {
          onMessage: async (msg) => {
            // 追加到列表头部（更早的消息）
            state.messages = [msg, ...state.messages];
          },
          onDone: async (summary) => {
            state.sessionHasMoreHistory = Boolean(summary.hasMore);
          },
        },
        { beforeMessageId: earliestId },
      );
    } finally {
      state.sessionHistoryLoading = false;
    }
  }

  async function retryOpenCurrentSession() {
    const sessionId = state.currentSessionId.trim();
    if (!sessionId) {
      throw new Error("当前没有可重试的会话");
    }
    await openSession(sessionId, {
      playback: state.sessionViewMode === "playback",
      playbackIndex: state.sessionPlaybackStartIndex,
      resumeLatest: state.sessionResumeLatestOnOpen,
    });
  }

  async function deleteSession(sessionId: string) {
    const id = String(sessionId || "").trim();
    if (!id) return;
    if (state.currentSessionId === id) {
      clearPendingSessionOrchestrationPrefetch();
    }
    await api.deleteSession(id);
    state.sessions = state.sessions.filter((item) => item.sessionId !== id);
    if (state.currentSessionId === id) {
      clearRuntimeRetryState();
      stopOrchestrationChecker(); // 退出会话时停止检测器
      state.currentSessionId = "";
      state.sessionDetail = null;
      state.messages = [];
      state.sessionViewMode = "live";
      state.sessionPlaybackStartIndex = 0;
      state.activeTab = "history";
    }
  }

  /**
   * 重玩会话（原地重置，sessionId 不变）：
   * 后端重新生成角色卡等动态数据并按首章重建运行态（保留会话行），
   * 前端复用开局公共段（开场白 → 首章编排）直接进入新开局。
   * 会话记录始终存在，聊过列表不会丢失该记录。
   */
  async function replaySession(sessionId: string) {
    const id = String(sessionId || "").trim();
    if (!id) return;
    // 若重玩的是当前打开的会话，先停掉它的运行态，避免旧编排检测器继续跑
    if (state.currentSessionId === id) {
      clearPendingSessionOrchestrationPrefetch();
      stopOrchestrationChecker();
    }
    const result = await api.replaySession(id);
    const worldId = Number(result?.worldId || 0);
    const world = state.worlds.find((row) => Number(row.id || 0) === worldId) || null;
    if (!world) {
      throw new Error("未找到对应故事，无法重新开局");
    }
    // 复刻 startFromWorld 新开局段：切播放页 + 首启独占链标记（会话已由后端原地重置）
    clearPendingSessionOrchestrationPrefetch();
    resetDebugSessionState();
    clearRuntimeRetryState();
    state.activeTab = "play";
    state.sessionViewMode = "live";
    state.sessionPlaybackStartIndex = 0;
    state.currentSessionId = id;
    state.runtimeProcessingPending = true;
    state.sessionStartupPriming = true;
    state.sessionOpening = true;
    state.sessionOpeningStage = "正在重新初始化故事...";
    state.sessionOpenError = "";
    state.sessionRuntimeStage = "";
    state.sessionResumeLatestOnOpen = false;
    state.sessionDetail = null;
    state.messages = [];
    state.notice = "正在重新生成角色卡并重置开局...";
    await runOpeningSequenceAfterInit(world, result, "");
    state.notice = "角色卡已重新生成，已重新开局";
  }

  async function refreshCurrentSession() {
    if (state.debugMode || !state.currentSessionId) return;
    WebDebugLogUtil.log("[aiGame][useToonflowStore] refreshCurrentSession", {
      sessionId: state.currentSessionId,
    });
    state.sessionRuntimeStage = "加载session...";
    try {
      // 刷新只取 meta（state/world/chapter），不重新拉历史消息
      const meta = await api.getSessionMeta(state.currentSessionId);
      applyLoadedSessionDetail(meta);
      void refreshSessionListState();
    } finally {
      if (state.sessionRuntimeStage === "加载session...") {
        state.sessionRuntimeStage = "";
      }
    }
  }

  function isReadyDebugEventDigest(input: unknown) {
    if (!input || typeof input !== "object") return false;
    const record = input as Record<string, unknown>;
    const summary = String(record.eventSummary || "").trim();
    const facts = Array.isArray(record.eventFacts) ? record.eventFacts.map((item) => String(item || "").trim()).filter(Boolean) : [];
    const memorySummary = String(record.memorySummary || "").trim();
    const memoryFacts = Array.isArray(record.memoryFacts) ? record.memoryFacts.map((item) => String(item || "").trim()).filter(Boolean) : [];
    const eventKind = String(record.eventKind || "").trim();
    const eventStatus = String(record.eventStatus || "").trim();
    return Boolean(summary || facts.length || memorySummary || memoryFacts.length || (eventKind && eventKind !== "scene") || (eventStatus && eventStatus !== "idle"));
  }

  function resolveDebugEventView(result: {
    state?: Record<string, unknown> | null;
    currentEventDigest?: RuntimeEventDigestItem | null;
    eventDigestWindow?: RuntimeEventDigestItem[];
    eventDigestWindowText?: string;
  }) {
    const resultState = (result.state && typeof result.state === "object")
      ? (result.state as Record<string, unknown>)
      : {};
    const stateDigest = resultState.currentEventDigest as RuntimeEventDigestItem | null | undefined;
    const topDigest = result.currentEventDigest || null;
    const currentEventDigest = isReadyDebugEventDigest(topDigest)
      ? topDigest
      : (stateDigest || topDigest || null);
    const topWindow = Array.isArray(result.eventDigestWindow) ? result.eventDigestWindow : [];
    const stateWindow = Array.isArray(resultState.eventDigestWindow) ? resultState.eventDigestWindow as RuntimeEventDigestItem[] : [];
    const eventDigestWindow = topWindow.some((item) => isReadyDebugEventDigest(item))
      ? topWindow
      : (stateWindow.length ? stateWindow : topWindow);
    const eventDigestWindowText = String(
      result.eventDigestWindowText
      || resultState.eventDigestWindowText
      || "",
    );
    return {
      currentEventDigest,
      eventDigestWindow,
      eventDigestWindowText,
    };
  }

  /**
   * 把 `/game/storyInfo` 返回的调试运行信息覆盖到本地调试态。
   *
   * 用途：
   * - 调试链的故事设定、当前章节事件、调试锚点都统一以服务端 storyInfo 为准；
   * - orchestration/streamlines 只负责最小编排结果和台词流，不再夹带整份运行态。
   */
  function applyDebugStoryInfoResult(
    result: StoryInfoResult,
    fallbackChapter?: ChapterItem | null,
  ) {
    const eventView = resolveDebugEventView(result);
    const nextState = cloneDebugSnapshotState(result.state || {}) as Record<string, unknown>;
    state.debugRuntimeState = {
      ...nextState,
      currentEventDigest: eventView.currentEventDigest,
      eventDigestWindow: eventView.eventDigestWindow,
      eventDigestWindowText: eventView.eventDigestWindowText,
      // 从 storyInfo 同步 stage 进度数据
      allEventStageProgress: result.allEventStageProgress || null,
    };
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
    if (typeof result.chapterId === "number" && result.chapterId > 0) {
      state.debugChapterId = result.chapterId;
    }
    const activeChapter = state.chapters.find((item) => item.id === (result.chapterId ?? state.debugChapterId))
      || fallbackChapter
      || null;
    state.debugChapterTitle = normalizeDisplayChapterTitle(
      result.chapterTitle || activeChapter?.title || state.chapterTitle,
      activeChapter?.sort,
    ) || "当前章节";
    state.debugWorldName = String(result.world?.name || state.debugWorldName || "");
    state.debugWorldGlobalBackground = String(result.world?.intro || state.debugWorldGlobalBackground || "");
    if (result.chapter) {
      const chapterIndex = state.chapters.findIndex((item) => Number(item.id || 0) === Number(result.chapter?.id || 0));
      if (chapterIndex >= 0) {
        state.chapters.splice(chapterIndex, 1, result.chapter);
      } else {
        state.chapters = [...state.chapters, result.chapter];
      }
    }
    syncDebugRevisitSnapshotsFromStorage();
    syncLatestRuntimeTurnStatusWithState();
    syncRuntimeChatTrace();
  }

  /**
   * 拉取当前章节调试的统一运行信息。
   *
   * 用途：
   * - 在调试编排、台词流、回溯成功后刷新服务端权威状态；
   * - 避免继续依赖调试接口旧式的大杂烩返回。
   */
  async function refreshDebugStoryInfo(fallbackChapter?: ChapterItem | null) {
    if (!state.worldId) return null;
    const result = await api.storyInfo({
      worldId: state.worldId,
      chapterId: state.debugChapterId || fallbackChapter?.id || undefined,
      state: state.debugRuntimeState,
    });
    applyDebugStoryInfoResult(result, fallbackChapter);
    return result;
  }

  /**
   * 把调试编排接口的最小返回规范成统一的调试 plan。
   *
   * 用途：
   * - 调试链的 introduction/orchestration 现在也可能只返回顶层 role/motive；
   * - 这里统一包装成 result.plan，避免开场白和首轮正文直接被跳过。
   */
  function normalizeDebugOrchestrationResult(result: DebugOrchestrationResult): DebugOrchestrationResult {
    const raw = result as unknown as Record<string, unknown>;
    if (result.plan || (typeof raw.role !== "string" && typeof raw.motive !== "string")) {
      return result;
    }
    return {
      ...result,
      plan: {
        role: String(raw.role || "").trim(),
        roleType: String(raw.roleType || "").trim() || "narrator",
        motive: String(raw.motive || "").trim(),
      },
    };
  }

  function applyDebugOrchestrationResult(
    result: {
      role?: string | null;
      roleType?: string | null;
      motive?: string | null;
      awaitUser?: boolean | null;
      state?: Record<string, unknown> | null;
      chapterId?: number | null;
      chapterTitle?: string | null;
      endDialog?: string | null;
      endDialogDetail?: string | null;
      plan?: DebugNarrativePlan | null;
      currentEventDigest?: RuntimeEventDigestItem | null;
      eventDigestWindow?: RuntimeEventDigestItem[];
      eventDigestWindowText?: string;
    },
    fallbackChapter?: ChapterItem | null,
  ) {
    const normalizedPlan = result.plan || (
      String(result.role || "").trim()
        ? {
          role: String(result.role || "").trim(),
          roleType: String(result.roleType || "").trim() || "narrator",
          motive: String(result.motive || "").trim(),
        } as DebugNarrativePlan
        : null
    );
    const eventView = resolveDebugEventView(result);
    const incomingState = (result.state && typeof result.state === "object")
      ? (result.state as Record<string, unknown>)
      : {};
    // 调试编排接口现在只回最小状态锚点（debugRuntimeKey），不再回整份运行态。
    // 这里必须保留本地现有 state，再用服务端锚点覆盖，后续 streamlines 再从缓存拿最新态。
    state.debugRuntimeState = {
      ...(state.debugRuntimeState as Record<string, unknown>),
      ...incomingState,
      currentEventDigest: eventView.currentEventDigest,
      eventDigestWindow: eventView.eventDigestWindow,
      eventDigestWindowText: eventView.eventDigestWindowText,
    };
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
    state.debugLatestPlan = normalizedPlan;
    if (typeof result.chapterId === "number" && result.chapterId > 0) {
      state.debugChapterId = result.chapterId;
    }
    const activeChapter = state.chapters.find((item) => item.id === (result.chapterId ?? state.debugChapterId))
      || fallbackChapter
      || null;
    state.debugChapterTitle = normalizeDisplayChapterTitle(
      result.chapterTitle || activeChapter?.title || state.chapterTitle,
      activeChapter?.sort,
    ) || "当前章节";
    state.debugEndDialog = result.endDialog || null;
    state.debugEndDialogDetail = String(result.endDialogDetail || "").trim();
    state.sessionDetail = null;
    state.activeTab = "play";
    syncDebugRevisitSnapshotsFromStorage();
    syncLatestRuntimeTurnStatusWithState();
    syncRuntimeChatTrace();
  }

  function stripKnownDebugHistory(historyMessages: MessageItem[], incomingMessages: MessageItem[]) {
    if (!historyMessages.length || !incomingMessages.length) return incomingMessages;
    if (incomingMessages.length < historyMessages.length) return incomingMessages;
    const signature = (message: MessageItem) => [
      String(message.roleType || "").trim(),
      String(message.role || "").trim(),
      String(message.eventType || "").trim(),
      String(message.content || "").trim(),
    ].join("|");
    const historyPrefix = historyMessages.map(signature);
    const incomingPrefix = incomingMessages.slice(0, historyMessages.length).map(signature);
    return historyPrefix.join("\n") === incomingPrefix.join("\n")
      ? incomingMessages.slice(historyMessages.length)
      : incomingMessages;
  }

  function applyDebugStepResult(
    result: DebugStepResult,
    historyMessages: MessageItem[],
    fallbackChapter?: ChapterItem | null,
  ) {
    const eventView = resolveDebugEventView(result);
    state.debugRuntimeState = {
      ...((result.state || {}) as Record<string, unknown>),
      currentEventDigest: eventView.currentEventDigest,
      eventDigestWindow: eventView.eventDigestWindow,
      eventDigestWindowText: eventView.eventDigestWindowText,
    };
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
    state.debugLatestPlan = null;
    if (typeof result.chapterId === "number" && result.chapterId > 0) {
      state.debugChapterId = result.chapterId;
    }
    const activeChapter = state.chapters.find((item) => item.id === (result.chapterId ?? state.debugChapterId))
      || fallbackChapter
      || null;
    state.debugChapterTitle = normalizeDisplayChapterTitle(
      result.chapterTitle || activeChapter?.title || state.chapterTitle,
      activeChapter?.sort,
    ) || "当前章节";
    state.debugEndDialog = result.endDialog || null;
    state.debugEndDialogDetail = String(result.endDialogDetail || "").trim();
    const appendedMessages = normalizeDebugIncomingMessages(
      stripKnownDebugHistory(historyMessages, result.messages || []),
      historyMessages,
    );
    state.messages = [...historyMessages, ...appendedMessages];
    state.sessionDetail = null;
    state.activeTab = "play";
    syncDebugRevisitSnapshotsFromStorage();
    appendedMessages.forEach((message) => recordDebugRevisitSnapshot(message));
    syncLatestRuntimeTurnStatusWithState();
    syncRuntimeChatTrace();
  }

  function applyDebugStreamState(
    result: {
      state?: Record<string, unknown> | null;
      chapterId?: number | null;
      chapterTitle?: string | null;
      endDialog?: string | null;
      endDialogDetail?: string | null;
      currentEventDigest?: RuntimeEventDigestItem | null;
      eventDigestWindow?: RuntimeEventDigestItem[];
      eventDigestWindowText?: string;
    },
    fallbackChapter?: ChapterItem | null,
  ) {
    if (!result.state || typeof result.state !== "object") return;
    const eventView = resolveDebugEventView(result);
    state.debugRuntimeState = {
      ...((result.state || {}) as Record<string, unknown>),
      currentEventDigest: eventView.currentEventDigest,
      eventDigestWindow: eventView.eventDigestWindow,
      eventDigestWindowText: eventView.eventDigestWindowText,
    };
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
    if (typeof result.chapterId === "number" && result.chapterId > 0) {
      state.debugChapterId = result.chapterId;
    }
    const activeChapter = state.chapters.find((item) => item.id === (result.chapterId ?? state.debugChapterId))
      || fallbackChapter
      || null;
    state.debugChapterTitle = normalizeDisplayChapterTitle(
      result.chapterTitle || activeChapter?.title || state.chapterTitle,
      activeChapter?.sort,
    ) || "当前章节";
    state.debugEndDialog = result.endDialog || null;
    state.debugEndDialogDetail = String(result.endDialogDetail || "").trim();
    syncDebugRevisitSnapshotsFromStorage();
    syncLatestRuntimeTurnStatusWithState();
    syncRuntimeChatTrace();
  }

  function debugCanPlayerSpeakFromState(runtimeState: Record<string, unknown> | null | undefined = state.debugRuntimeState as Record<string, unknown>) {
    const turnState = (runtimeState && typeof runtimeState === "object"
      ? (runtimeState as Record<string, any>).turnState
      : null) as Record<string, any> | null;
    return turnState?.canPlayerSpeak !== false;
  }

  /**
   * 在调试编排结果已经明确"当前该由某个非用户角色发言"时，先把本地 turnState 锁到该角色。
   *
   * 用途：
   * - `/game/storyInfo` 在 `streamlines` 真正落文本前，可能仍返回上一拍的 `canPlayerSpeak=true`；
   * - 如果这里不先锁住，调试面板和输入框会短暂显示成"下一个 用户"，造成状态错觉；
   * - 这里只锁"当前要发这句台词的人"，不消费任何"下一位是谁"的预编排字段。
   */
  function applyPendingDebugSpeakerTurnFromPlan(plan: DebugNarrativePlan | null | undefined) {
    if (!plan || !shouldStreamDebugPlan(plan)) return;
    const root = asMiniRecord(state.debugRuntimeState);
    const turnState = asMiniRecord(root.turnState);
    turnState.canPlayerSpeak = false;
    turnState.expectedRoleType = normalizeScalarEditorText(plan.roleType || "narrator") || "narrator";
    turnState.expectedRole = normalizeScalarEditorText(plan.role || "旁白") || "旁白";
    root.turnState = turnState;
    state.debugRuntimeState = root;
    state.debugStatePreview = JSON.stringify(state.debugRuntimeState, null, 2);
    syncLatestRuntimeTurnStatusWithState();
    syncRuntimeChatTrace();
  }

  /**
   * 读取调试运行态里登记的"待进入下一章"标记。
   *
   * 用途：
   * - /game/orchestration 在章节成功时不会直接切章，只会先登记 pending chapter；
   * - 当前确认台词经 /game/streamlines 落地后，前端需要据此继续自动推进下一章开场。
   */
  function pendingDebugChapterIdFromState(runtimeState: Record<string, unknown> | null | undefined = state.debugRuntimeState as Record<string, unknown>) {
    const root = asMiniRecord(runtimeState);
    const pendingChapterId = Number(root.debugPendingChapterId || 0);
    return Number.isFinite(pendingChapterId) && pendingChapterId > 0 ? pendingChapterId : 0;
  }

  /**
   * 判断当前是否应在台词落地后立即续跑下一章。
   *
   * 用途：
   * - 第 1 章成功后，服务端只会把 pending next chapter 写进 state，不会直接切章；
   * - 如果这里不自动续跑，界面会停在"当前句已播完，但仍是旧章节"的中间态，
   *   用户还能继续对旧章节输入，进而把剧情滚乱。
   */
  function shouldAutoAdvancePendingDebugChapter() {
    return pendingDebugChapterIdFromState() > 0
      && !debugCanPlayerSpeakFromState()
      && !Boolean(String(state.debugEndDialog || "").trim());
  }

  function shouldYieldToUserFromDebugPlan(plan: DebugNarrativePlan | null | undefined) {
    if (!plan) return false;
    return plan.awaitUser === true;
  }

  function shouldStreamDebugPlan(plan: DebugNarrativePlan | null | undefined) {
    if (!plan) return false;
    const roleType = String(plan.roleType || "").trim().toLowerCase();
    return Boolean(String(plan.role || "").trim()) && roleType !== "player";
  }

  /**
   * 判断调试计划是否属于"作者写死的 opening 文案"。
   *
   * 用途：
   * - debug opening 不该再走普通 streamlines 的 speaker 改写链；
   * - 这里单独识别固定 opening，改走 `/game/streamlines/introduction`；
   * - 其余正文台词仍保持原来的 debug streamlines 流程。
   */
  function shouldUseDebugIntroductionStream(plan: DebugNarrativePlan | null | undefined) {
    if (!plan) return false;
    return String(plan.eventType || "").trim().toLowerCase() === "on_opening"
      && Boolean(String(plan.presetContent || "").trim());
  }

  async function streamDebugPlanOrFallback(
    plan: DebugNarrativePlan,
    historyMessages: MessageItem[],
    playerContent?: string | null,
  ) {
    try {
      await streamDebugPlan(plan, historyMessages, playerContent);
    } catch (error) {
      if (isBenignRuntimeCancellation(error)) {
        throw error;
      }
      const fallbackResult = await api.debugStep({
        worldId: state.worldId,
        chapterId: state.debugChapterId || undefined,
        state: state.debugRuntimeState,
        messages: historyMessages,
        playerContent: playerContent || undefined,
      });
      clearRuntimeRetryState();
      applyDebugStepResult(fallbackResult, historyMessages, state.chapters.find((item) => item.id === state.debugChapterId) || null);
      const advanced = conversationMessages().length > historyMessages.length || Boolean(state.debugEndDialog) || debugCanPlayerSpeakFromState(fallbackResult.state as Record<string, unknown>);
      if (!advanced) {
        throw error;
      }
    }
  }

  async function streamDebugPlan(
    plan: DebugNarrativePlan,
    historyMessages: MessageItem[],
    playerContent?: string | null,
  ) {
    const useIntroductionStream = shouldUseDebugIntroductionStream(plan);
    const streamingMessage = createStreamingMessage(plan, historyMessages.length + 1);
    let accumulated = "";
    let finalMessage: Record<string, unknown> | null = null;
    state.messages = [...historyMessages, streamingMessage];
    syncRuntimeChatTrace();
    let done = false;
    try {
      const streamRunner = useIntroductionStream
        ? api.streamIntroductionLines.bind(api)
        : api.streamDebugLines.bind(api);
      await streamRunner({
        worldId: state.worldId,
        chapterId: state.debugChapterId || undefined,
        state: state.debugRuntimeState,
        messages: historyMessages,
        playerContent: playerContent || undefined,
        plan,
      }, async (event) => {
        if (event.type === "delta") {
          const text = String(event.data?.text || "");
          if (!text) return;
          accumulated += text;
          // 启动打字机动画（逐字追加显示）
          startTypewriter(String(streamingMessage.id), accumulated);
          // 仍同步完整 content；UI 层在 isTyping 时优先显示 typewriterDisplayText
          updateMessageById(streamingMessage.id, (message) => ({
            ...message,
            content: accumulated,
          }));
          return;
        }
        if (event.type === "done") {
          done = true;
          const eventData = (event.data || {}) as Record<string, unknown>;
          finalMessage = (eventData.message || {}) as Record<string, unknown>;
          const finalMessageRecord = finalMessage || {};
          const finalContent = resolveStreamDoneContent(eventData, finalMessageRecord, accumulated);
          // 确保打字机动画显示完整内容
          startTypewriter(String(streamingMessage.id), finalContent);
          updateMessageById(streamingMessage.id, (message) => ({
            ...message,
            role: String(finalMessageRecord.role || message.role || ""),
            roleType: String(finalMessageRecord.roleType || message.roleType || ""),
            eventType: String(finalMessageRecord.eventType || message.eventType || RUNTIME_STREAM_EVENT),
            content: finalContent,
            meta: buildRuntimeStreamMeta(message.meta, {
              streaming: false,
              status: "generated",
            }),
          }), true);
          return;
        }
        if (event.type === "sentence") {
          const text = String(event.data?.text || "").trim();
          if (!text) return;
          updateMessageById(streamingMessage.id, (message) => {
            const metaRecord = buildRuntimeStreamMeta(message.meta, {
              streaming: true,
              status: "streaming",
            });
            const rawSentences = Array.isArray(metaRecord.sentences) ? metaRecord.sentences : [];
            const sentences = rawSentences.map((item) => String(item || "").trim()).filter(Boolean);
            if (!sentences.includes(text)) {
              sentences.push(text);
            }
            return {
              ...message,
              meta: buildRuntimeStreamMeta(metaRecord, { sentences }),
            };
          }, true);
          return;
        }
        if (event.type === "error") {
          throw new Error(String(event.data?.message || "台词流生成失败"));
        }
      });
      if (!done) {
        throw new Error("台词流未正常结束");
      }
      await refreshDebugStoryInfo(state.chapters.find((item) => item.id === state.debugChapterId) || null);
      const finalMessageRecord = (finalMessage || {}) as Record<string, unknown>;
      if (useIntroductionStream) {
        await waitForSessionOpeningPresentation(resolveStreamDoneContent(null, finalMessageRecord, accumulated));
      }
      recordDebugRevisitSnapshot({
        id: streamingMessage.id,
        role: String(finalMessageRecord["role"] || streamingMessage.role || ""),
        roleType: String(finalMessageRecord["roleType"] || streamingMessage.roleType || ""),
        eventType: String(finalMessageRecord["eventType"] || streamingMessage.eventType || RUNTIME_STREAM_EVENT),
        content: resolveStreamDoneContent(null, finalMessageRecord, accumulated),
        createTime: Number(streamingMessage.createTime || Date.now()),
        meta: buildRuntimeStreamMeta(streamingMessage.meta, {
          streaming: false,
          status: debugCanPlayerSpeakFromState() ? "waiting_player" : "waiting_next",
        }),
      });
    } catch (error) {
      updateMessageById(streamingMessage.id, () => null, true);
      throw error;
    }
  }

  // 章节调试首次进入如果只拿到 opening，不应直接停住；在仍未轮到用户时自动续一轮正文。
  function shouldAutoContinueDebugAfterStart(result: {
    plan?: DebugNarrativePlan | null;
    endDialog?: string | null;
    state?: Record<string, unknown> | null;
  }) {
    if (!result.plan || result.endDialog) return false;
    if (debugCanPlayerSpeakFromState(state.debugRuntimeState as Record<string, unknown>)) {
      return false;
    }
    if (shouldYieldToUserFromDebugPlan(result.plan)) return false;
    const eventType = String(result.plan.eventType || "").trim();
    return eventType === "on_opening" || Boolean(String(result.plan.presetContent || "").trim());
  }

  async function performStartDebugCurrentChapter() {
    if (state.selectedProjectId <= 0) {
      state.notice = "请先选择项目";
      return;
    }
    if (!state.worldId && !state.worldName.trim() && !state.chapterTitle.trim() && !state.chapterContent.trim() && !state.chapterOpeningLine.trim()) {
      state.notice = "请先填写当前章节";
      return;
    }
    state.debugMode = true;
    // 从正式游玩切回章节调试时，要立即清掉正式会话打开失败态；
    // 否则上一轮 initStory/openSession 的错误遮罩会残留到调试界面上，造成"刷新后才恢复"的假象。
    state.sessionOpening = false;
    state.sessionOpeningStage = "";
    state.sessionOpenError = "";
    state.debugLoading = true;
    state.debugLoadingStage = "正在进入调试界面...";
    state.debugEndDialog = null;
    state.currentSessionId = `debug_${Date.now()}`;
    state.debugSessionTitle = state.worldName || "调试会话";
    state.debugWorldName = state.worldName || "";
    state.debugWorldGlobalBackground = state.worldGlobalBackground || "";
    state.debugRuntimeState = {};
    state.debugLatestPlan = null;
    debugMessageSeed = Date.now();
    state.debugRevisitConversationId = "";
    state.debugRevisitSnapshots = [];
    state.messages = [];
    state.sessionRuntimeStage = "";
    syncRuntimeChatTrace();
    state.sessionDetail = null;
    state.activeTab = "play";
    state.notice = "进入调试中...";
    state.runtimeProcessingPending = true;
    let debugOverlayReleased = false;
    // 只在真正完成调试上下文初始化后再释放整屏蒙层，
    // 否则 saveWorld/saveChapter/initDebug 仍在 pending 时，界面会像"没反应"。
    const releaseDebugLoading = () => {
      if (debugOverlayReleased) return;
      state.debugLoading = false;
      state.debugLoadingStage = "";
      debugOverlayReleased = true;
    };
    try {
      state.debugLoadingStage = "正在保存草稿...";
      await saveWorldOnly("preserve", false);
      if (state.chapterTitle.trim() || state.chapterContent.trim() || state.chapterOpeningLine.trim()) {
        await saveChapterDraft(false, state.worldPublishStatus === "published" ? "published" : "draft", "preserve", false, false);
      }
      primeStoryEditorPersistState();
      state.debugLoadingStage = "正在初始化调试环境...";

      let preferredDebugChapterId: number | null = state.selectedChapterId;
      const editorChapter = buildEditorChapterSnapshot();
      if (editorChapter) {
        const index = state.chapters.findIndex((item) => item.id === editorChapter.id);
        if (index >= 0) {
          state.chapters[index] = editorChapter;
        } else {
          state.chapters = [...state.chapters, editorChapter];
        }
        preferredDebugChapterId = state.selectedChapterId || editorChapter.id;
      }
      state.debugChapterId = preferredDebugChapterId;
      const index = getDebugChapterIndex();
      const chapter = syncDebugChapter(index);
      if (!chapter) {
        state.debugEndDialog = "当前没有章节可调试";
        state.messages = [];
        state.sessionDetail = null;
        state.activeTab = "play";
        return;
      }
      state.sessionRuntimeStage = "初始化章节";

      const initResult = await api.initDebug({
        worldId: state.worldId,
        chapterId: chapter.id,
        state: state.debugRuntimeState,
        messages: [],
      });

      releaseDebugLoading();
      clearRuntimeRetryState();
      state.debugRuntimeState = (initResult.state || {}) as Record<string, unknown>;
      state.debugChapterId = Number(initResult.chapterId || chapter.id || 0) || null;
      state.debugChapterTitle = String(initResult.chapterTitle || chapter.title || "");
      await refreshDebugStoryInfo(chapter);

      state.sessionRuntimeStage = "生成开场白";
      const introResult = normalizeDebugOrchestrationResult(await api.introduceDebug({
        worldId: state.worldId,
        chapterId: Number(initResult.chapterId || chapter.id || 0) || undefined,
        state: state.debugRuntimeState,
        messages: [],
      }));
      applyDebugOrchestrationResult(introResult, chapter);
      if (introResult.plan && shouldStreamDebugPlan(introResult.plan)) {
        applyPendingDebugSpeakerTurnFromPlan(introResult.plan);
        await streamDebugPlan(introResult.plan, []);
      } else {
        await refreshDebugStoryInfo(chapter);
      }
      if (state.sessionRuntimeStage === "生成开场白") {
        state.sessionRuntimeStage = "";
      }

      state.sessionRuntimeStage = "准备剧情编排";
      const result = normalizeDebugOrchestrationResult(await api.orchestrateDebug({
        worldId: state.worldId,
        chapterId: Number(initResult.chapterId || chapter.id || 0) || undefined,
        state: state.debugRuntimeState,
        messages: conversationMessages(),
      }));
      WebDebugLogUtil.log("[orchestrateDebug] result", result);

      if (result.plan) {
        applyDebugOrchestrationResult(result, chapter);
        if (shouldStreamDebugPlan(result.plan)) {
          applyPendingDebugSpeakerTurnFromPlan(result.plan);
          state.sessionRuntimeStage = "生成首轮内容";
          // 首轮正文必须接在开场白后面流式生成；如果这里传空历史，会把刚播完的开场白整条覆盖掉。
          await streamDebugPlan(result.plan, conversationMessages());
        } else {
          await refreshDebugStoryInfo(chapter);
        }
        if (shouldStreamDebugPlan(result.plan)) {
          if (state.sessionRuntimeStage === "生成首轮内容") {
            state.sessionRuntimeStage = "";
          }
        }
        if (shouldAutoContinueDebugAfterStart(result)) {
          state.sessionRuntimeStage = "推进到用户回合";
          await continueDebugNarrative();
          if (state.sessionRuntimeStage === "推进到用户回合") {
            state.sessionRuntimeStage = "";
          }
        }
      } else {
        state.messages = [];
      }
    } finally {
      state.debugLoading = false;
      state.debugLoadingStage = "";
      state.runtimeProcessingPending = false;
      if (
        state.sessionRuntimeStage === "初始化章节"
        || state.sessionRuntimeStage === "生成开场白"
        || state.sessionRuntimeStage === "准备剧情编排"
        || state.sessionRuntimeStage === "生成首轮内容"
        || state.sessionRuntimeStage === "推进到用户回合"
      ) {
        state.sessionRuntimeStage = "";
      }
    }
  }

  async function startDebugCurrentChapter() {
    clearRuntimeRetryState();
    try {
      await performStartDebugCurrentChapter();
    } catch (error) {
      if (isBenignRuntimeCancellation(error)) {
        return;
      }
      showRuntimeRetryMessage(
        `进入调试失败：${asUiErrorMessage(error)}`,
        createRuntimeRetryRunner(performStartDebugCurrentChapter, {
          formatErrorMessage: (message) => `进入调试失败：${message}`,
        }),
      );
    }
  }

  async function performContinueDebugNarrative() {
    if (!state.debugMode || !state.worldId) return;
    let advanced = false;
    for (let step = 0; step < 3; step += 1) {
      const currentChapter = state.chapters.find((item) => item.id === state.debugChapterId) || null;
      const beforeCount = conversationMessages().length;
      const history = conversationMessages();
      const result = normalizeDebugOrchestrationResult(await api.orchestrateDebug({
        worldId: state.worldId,
        chapterId: state.debugChapterId || undefined,
        state: state.debugRuntimeState,
        messages: history,
        playerContent: null,
      }));
      WebDebugLogUtil.log("[orchestrateDebug] result", result);
      clearRuntimeRetryState();
      applyDebugOrchestrationResult(result, currentChapter);
      const shouldYieldToUser = shouldYieldToUserFromDebugPlan(result.plan);
      if (result.plan && shouldStreamDebugPlan(result.plan)) {
        applyPendingDebugSpeakerTurnFromPlan(result.plan);
        await streamDebugPlanOrFallback(result.plan, history);
      } else {
        await refreshDebugStoryInfo(currentChapter);
      }
      const canPlayerSpeak = debugCanPlayerSpeakFromState();
      if (shouldAutoAdvancePendingDebugChapter()) {
        // 当前句已经成功落地，但服务端只登记了 pending next chapter；
        // 这里继续下一轮，让 /game/orchestration 消费 pending 标记并生成新章节开场。
        advanced = true;
        continue;
      }
      if (conversationMessages().length > beforeCount || state.debugEndDialog || canPlayerSpeak || shouldYieldToUser) {
        advanced = true;
        break;
      }
    }
    if (!advanced) {
      throw new Error("自动推进没有产出新内容");
    }
  }

  async function continueDebugNarrative() {
    if (continueDebugNarrativePromise) {
      return continueDebugNarrativePromise;
    }
    continueDebugNarrativePromise = (async () => {
      clearRuntimeRetryState();
      state.runtimeProcessingPending = true;
      try {
        await performContinueDebugNarrative();
        return true;
      } catch (error) {
        if (isBenignRuntimeCancellation(error)) {
          return false;
        }
        showRuntimeRetryMessage(
          `继续调试失败：${asUiErrorMessage(error)}`,
          createRuntimeRetryRunner(performContinueDebugNarrative, {
            formatErrorMessage: (message) => `继续调试失败：${message}`,
          }),
        );
        return false;
      }
    })().finally(() => {
      state.runtimeProcessingPending = false;
      continueDebugNarrativePromise = null;
    });
    return continueDebugNarrativePromise;
  }

  async function performDebugPlayerMessage(content: string, appendPlayerMessage: boolean, optimisticMessageId?: number | null) {
    if (appendPlayerMessage) {
      const now = Date.now();
      state.messages = [
        ...conversationMessages(),
        {
          id: now,
          role: state.playerName || "用户",
          roleType: "player",
          eventType: "on_message",
          content,
          createTime: now,
        },
      ];
      syncRuntimeChatTrace();
      state.sendText = "";
    }
    applyLocalDebugPlayerProfile(content);
    const history = conversationMessages();
    const result = normalizeDebugOrchestrationResult(await api.orchestrateDebug({
      worldId: state.worldId,
      chapterId: state.debugChapterId || undefined,
      playerContent: content,
      state: state.debugRuntimeState,
      messages: history,
    }));
    WebDebugLogUtil.log("[orchestrateDebug] result", result);
    const currentChapter = state.chapters.find((item) => item.id === state.debugChapterId) || null;
    clearRuntimeRetryState();
    applyDebugOrchestrationResult(result, currentChapter);
    if (optimisticMessageId) {
      commitLocalPendingPlayerMessage(optimisticMessageId);
    }
    if (result.plan && shouldStreamDebugPlan(result.plan)) {
      applyPendingDebugSpeakerTurnFromPlan(result.plan);
      state.sessionRuntimeStage = "继续编排下一轮剧情";
      await streamDebugPlanOrFallback(result.plan, conversationMessages(), content);
      if (shouldAutoAdvancePendingDebugChapter()) {
        state.sessionRuntimeStage = "切换下一章";
        await performContinueDebugNarrative();
      }
    } else {
      await refreshDebugStoryInfo(currentChapter);
    }
    if (result.plan && shouldStreamDebugPlan(result.plan)) {
      if (state.sessionRuntimeStage === "继续编排下一轮剧情") {
        state.sessionRuntimeStage = "";
      }
      if (state.sessionRuntimeStage === "切换下一章") {
        state.sessionRuntimeStage = "";
      }
    }
  }

  async function performSessionPlayerMessage(content: string, optimisticMessageId?: number | null) {
    if (!state.currentSessionId) return;
    clearPendingSessionOrchestrationPrefetch();
    clearPendingSessionAwaitUser(state.currentSessionId);
    state.sessionRuntimeStage = "提交用户发言";
    try {
      const shouldCloseMiniGamePanel = isMiniGamePanelCloseCommand(content);
      if (shouldCloseMiniGamePanel && state.sessionDetail) {
        const clearedState = clearVisibleMiniGameState((state.sessionDetail.state || null) as Record<string, unknown> | null);
        state.sessionDetail = {
          ...state.sessionDetail,
          state: clearedState,
          latestSnapshot: {
            ...(state.sessionDetail.latestSnapshot || {}),
            state: clearedState,
          },
        };
        syncRuntimeChatTrace();
      }
      if (hasActiveMiniGameInCurrentSession()) {
        WebDebugLogUtil.log("[aiGame][miniGame] 用户发送了信息：", { content });
      }
      const result = await api.addMessage({
        sessionId: state.currentSessionId,
        roleType: "player",
        role: state.playerName || "用户",
        content,
        eventType: "on_message",
        orchestrate: false,
      });
      if (optimisticMessageId) {
        removeLocalPendingPlayerMessage(optimisticMessageId, false);
      }
      state.sendText = "";
      clearRuntimeRetryState();
      // ★ 中间 Agent 异常提示（意图分析等跑在 addMessage 链上的环节）。
      const addMessageWarnings = Array.isArray(result?.agentWarnings) ? result.agentWarnings.filter(Boolean) : [];
      if (addMessageWarnings.length) {
        state.notice = addMessageWarnings.join("；");
      }
      applySessionNarrativeResult(result, {
        forceClearMiniGame: shouldCloseMiniGamePanel,
      });
      // 小游戏编排计划不再直接走 streamSessionPlan，而是走 /game/orchestration/minigame 接口，
      // 每条消息串行处理（编排 → streamlines → 语音播放 → 编排），避免链式中断语音。
      // 检测是否有小游戏编排计划，有则走 continueSessionNarrative 让它调用 minigame 编排
      const hasMiniGamePlan = result.narrativePlan
        && result.narrativePlan.eventType
        && result.narrativePlan.eventType.startsWith("on_mini_game");
      if (hasMiniGamePlan) {
        if (hasActiveMiniGameInCurrentSession()) {
          WebDebugLogUtil.log("[aiGame][miniGame] 编排通道进行中，走 minigame 编排接口", {
            eventType: result.narrativePlan?.eventType,
          });
        }
        await refreshSessionStoryInfo();
        void refreshSessionListState();
        await continueSessionNarrative();
        return;
      }
      // 没有编排计划：正常处理
      if (hasActiveMiniGameInCurrentSession()) {
        // ★ 任务/小游戏模式：addMessage 不再 intercept，需要手动调用 /game/orchestration/minigame 编排
        // 走 continueSessionNarrative，里面会根据 isMiniGameActive 选择 resolveMinigameOrchestration
        await refreshSessionStoryInfo();
        void refreshSessionListState();
        await continueSessionNarrative();
        return;
      }
      await refreshSessionStoryInfo();
      void refreshSessionListState();
      await continueSessionNarrative();
    } finally {
      if (state.sessionRuntimeStage === "提交用户发言") {
        state.sessionRuntimeStage = "";
      }
    }
  }

  async function streamSessionPlan(
    plan: DebugNarrativePlan,
    historyMessages: MessageItem[],
  ) {
    if(WebDebugLogUtil.isEnabled()){
      WebDebugLogUtil.log("[aiGame][streamSessionPlan]", { plan });
    }
    if (hasActiveMiniGameInCurrentSession()) {
      WebDebugLogUtil.log("[aiGame][miniGame] 编排通道进行中，streamSessionPlan check",plan);
      WebDebugLogUtil.log("[aiGame][miniGame] 处于小游戏模式中");
    }
    // plan 编排计划，那么为什么为空呢？或者说怎么样才不为空
    if (!state.currentSessionId || !plan) return;
    // 根据 eventType 打 tag（只在小游戏模式中打印）
    const eventType = String(plan.eventType || "").trim();
    if (hasActiveMiniGameInCurrentSession()) {
      if (eventType.startsWith("on_mini_game")) {
        if (eventType === "on_mini_game_finish") {
          WebDebugLogUtil.log("[aiGame][miniGame] 退出小游戏", { eventType });
        } else {
          WebDebugLogUtil.log("[aiGame][miniGame] 旁白播报-编排", { eventType });
        }
      } else if (eventType.includes("enemy")) {
        WebDebugLogUtil.log("[aiGame][miniGame] 敌方回合-编排", { eventType });
      } else {
        WebDebugLogUtil.log("[aiGame][miniGame] 陪练角色回合-编排", { eventType });
      }
    }
    const streamingMessage = createStreamingMessage(plan, historyMessages.length + 1);
    let accumulated = "";
    let finalMessage: Record<string, unknown> | null = null;
    let done = false;
    state.messages = [...historyMessages, streamingMessage];
    syncRuntimeChatTrace();
    try {
      await api.streamDebugLines({
        sessionId: state.currentSessionId,
        plan: plan,
      }, async (event) => {
        if (event.type === "delta") {
          const text = String(event.data?.text || "");
          if (!text) return;
          accumulated += text;
          // 启动打字机动画（逐字追加显示）
          startTypewriter(String(streamingMessage.id), accumulated);
          // 仍同步完整 content；UI 层在 isTyping 时优先显示 typewriterDisplayText
          updateMessageById(streamingMessage.id, (message) => ({
            ...message,
            content: accumulated,
          }));
          return;
        }
        if (event.type === "done") {
          done = true;
          const eventData = (event.data || {}) as Record<string, unknown>;
          finalMessage = (eventData.message || {}) as Record<string, unknown>;
          const finalContent = resolveStreamDoneContent(eventData, finalMessage, accumulated);
          const eventType = String(finalMessage?.eventType || streamingMessage.eventType || RUNTIME_STREAM_EVENT).trim();
          const roleType = String(finalMessage?.roleType || streamingMessage.roleType || "narrator").trim();
          // 确保打字机动画显示完整内容
          startTypewriter(String(streamingMessage.id), finalContent);
          // 等待一小段时间让打字机完成
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          // 打 tag：台词生成完成（只在小游戏模式中打印）
          if (hasActiveMiniGameInCurrentSession()) {
            if (roleType === "narrator" && eventType.startsWith("on_mini_game")) {
              WebDebugLogUtil.log("[aiGame][miniGame] 旁白播报-台词", { eventType });
            } else if (roleType !== "player" && eventType.startsWith("on_mini_game")) {
              WebDebugLogUtil.log("[aiGame][miniGame] 敌方回合-台词", { eventType });
            } else if (eventType.includes("陪练")) {
              WebDebugLogUtil.log("[aiGame][miniGame] 陪练角色回合-台词", { eventType });
            }
          }
          updateMessageById(streamingMessage.id, (message) => ({
            ...message,
            role: String(finalMessage?.role || message.role || ""),
            roleType,
            eventType,
            content: finalContent,
            meta: buildRuntimeStreamMeta(message.meta, {
              streaming: false,
              status: "generated",
            }),
          }), true);
          return;
        }
        if (event.type === "sentence") {
          const text = String(event.data?.text || "").trim();
          if (!text) return;
          updateMessageById(streamingMessage.id, (message) => {
            const metaRecord = buildRuntimeStreamMeta(message.meta, {
              streaming: true,
              status: "streaming",
            });
            const rawSentences = Array.isArray(metaRecord.sentences) ? metaRecord.sentences : [];
            const sentences = rawSentences.map((item) => String(item || "").trim()).filter(Boolean);
            if (!sentences.includes(text)) {
              sentences.push(text);
            }
            return {
              ...message,
              meta: buildRuntimeStreamMeta(metaRecord, { sentences }),
            };
          }, true);
          return;
        }
        if (event.type === "error") {
          throw new Error(String(event.data?.message || "台词流生成失败"));
        }
      });
      if (!done) {
        throw new Error("台词流未正常结束");
      }
      const committedContent = resolveStreamDoneContent(null, finalMessage, accumulated);
      const committedCreateTime = Number((finalMessage as Record<string, unknown> | null)?.["createTime"] || Date.now());
      const committedRole = String((finalMessage as Record<string, unknown> | null)?.["role"] || streamingMessage.role || "旁白");
      const committedRoleType = String((finalMessage as Record<string, unknown> | null)?.["roleType"] || streamingMessage.roleType || "narrator");
      const committedEventType = String((finalMessage as Record<string, unknown> | null)?.["eventType"] || streamingMessage.eventType || RUNTIME_STREAM_EVENT);
      const committed = await api.commitNarrativeTurn({
        sessionId: state.currentSessionId,
        role: committedRole,
        roleType: committedRoleType,
        eventType: committedEventType,
        content: committedContent,
        createTime: committedCreateTime,
        saveSnapshot: true,
      });
      // commitNarrativeTurn 在部分链路下可能只回最新状态，不会回刚生成的 message。
      // 这里不能先把流式生成出来的最终台词清空，否则开场白这类第一句会直接从历史列表里消失。
      // 因此先保留"本轮最终消息"，再在 commit 结果没有 message/generatedMessages 时回填它。
      const fallbackCommittedMessage: MessageItem = {
        id: Number((finalMessage as Record<string, unknown> | null)?.["id"] || committedCreateTime),
        role: committedRole,
        roleType: committedRoleType,
        eventType: committedEventType,
        content: committedContent,
        createTime: committedCreateTime,
      };
      state.messages = [...historyMessages];
      syncRuntimeChatTrace();
      WebDebugLogUtil.log("[voice lifecycle] 编排后端完成，台词已 commit", {
        messageId: fallbackCommittedMessage.id,
        role: committedRole,
        content: String(committedContent || "").slice(0, 60),
      });
      if (!committed.message && !(Array.isArray(committed.generatedMessages) && committed.generatedMessages.length)) {
        applySessionNarrativeResult({
          ...committed,
          message: fallbackCommittedMessage,
        });
      } else {
        applySessionNarrativeResult(committed);
      }
      await refreshSessionStoryInfo();
      // 小游戏模式不再链式调用 streamSessionPlan，改为返回让 continueSessionNarrative
      // 走 /game/orchestration/minigame 接口串行处理下一条，避免语音被链式中断。

      if (hasActiveMiniGameInCurrentSession()) {
        WebDebugLogUtil.log("[aiGame][miniGame]clearPendingSessionOrchestrationPrefetch");
        clearPendingSessionOrchestrationPrefetch();
        // 设置小游戏语音等待时间，确保旁白语音播放完（或最小等待时间）后再获取下一句台词
        // 规则：开语音-》上一个语音播放完（包括失败）-》获取当前台词
        //       没开语音-》台词获取完（最小等待时间3s）-》获取当前台词
        // 使用后端配置的 audioProxyMinSec（默认3秒）
        const waitSec = state.miniGameAudioProxyMinSec || 3;
        const waitMs = waitSec * 1000;
        state.miniGameVoiceWaitEnd = Date.now() + waitMs;
        WebDebugLogUtil.log("[aiGame][miniGame] 设置语音等待时间", {
          waitEnd: state.miniGameVoiceWaitEnd,
          waitSec,
          waitMs,
        });
        return;
      }
      // 在 streamSessionPlan 完成后预取下一轮编排
      // 注意：预取创建时机在 streamSessionPlan 结束时，如果后端响应太慢可能无法在下一轮被消费
      const latestNarrativeMessage = conversationMessages().slice(-1)[0] || null;
      if (shouldPrefetchNextSessionOrchestration(latestNarrativeMessage)) {
        WebDebugLogUtil.log("[orchestrateSession] prefetchNext", {
          messageId: Number(latestNarrativeMessage?.id || 0),
        });
        prefetchNextSessionOrchestration(Number(latestNarrativeMessage?.id || 0));
      } else {
        if (pendingSessionOrchestrationPrefetch) {
          WebDebugLogUtil.log("[orchestrateSession] pending.promise clear curr user", pendingSessionOrchestrationPrefetch);
        }
        clearPendingSessionOrchestrationPrefetch();
      }
    } catch (error) {
      updateMessageById(streamingMessage.id, () => null, true);
      throw error;
    }
  }

  /**
   * 开场白专用流。
   *
   * 用途：
   * - opening 必须直接播放章节写死文案，不能再复用普通台词流的 speaker 改写链；
   * - 这里只消费 `/game/streamlines/introduction` 的 preset 分片；
   * - 提交成功后额外等待一段 opening 展示时间，避免一闪而过。
   */
  async function streamSessionIntroductionPlan(
    orchestration: SessionOrchestrationResult,
    historyMessages: MessageItem[],
  ) {
    const plan = orchestration.plan;
    if (!state.currentSessionId || !plan) return;
    const streamingMessage = createStreamingMessage(plan, historyMessages.length + 1);
    let accumulated = "";
    let finalMessage: Record<string, unknown> | null = null;
    let done = false;
    state.messages = [...historyMessages, streamingMessage];
    syncRuntimeChatTrace();
    try {
      await api.streamIntroductionLines({
        sessionId: state.currentSessionId,
        plan: plan,
      }, async (event) => {
        if (event.type === "delta") {
          const text = String(event.data?.text || "");
          if (!text) return;
          accumulated += text;
          // 启动打字机动画（逐字追加显示）
          startTypewriter(String(streamingMessage.id), accumulated);
          // 仍同步完整 content；UI 层在 isTyping 时优先显示 typewriterDisplayText
          updateMessageById(streamingMessage.id, (message) => ({
            ...message,
            content: accumulated,
          }));
          return;
        }
        if (event.type === "done") {
          done = true;
          const eventData = (event.data || {}) as Record<string, unknown>;
          finalMessage = (eventData.message || {}) as Record<string, unknown>;
          const finalContent = resolveStreamDoneContent(eventData, finalMessage, accumulated);
          // 确保打字机动画显示完整内容
          startTypewriter(String(streamingMessage.id), finalContent);
          // 等待一小段时间让打字机完成
          await new Promise<void>((resolve) => setTimeout(resolve, 100));
          updateMessageById(streamingMessage.id, (message) => ({
            ...message,
            role: String(finalMessage?.role || message.role || ""),
            roleType: String(finalMessage?.roleType || message.roleType || ""),
            eventType: String(finalMessage?.eventType || message.eventType || "on_opening"),
            content: finalContent,
            meta: buildRuntimeStreamMeta(message.meta, {
              streaming: false,
              status: "generated",
            }),
          }), true);
          return;
        }
        if (event.type === "sentence") {
          const text = String(event.data?.text || "").trim();
          if (!text) return;
          updateMessageById(streamingMessage.id, (message) => {
            const metaRecord = buildRuntimeStreamMeta(message.meta, {
              streaming: true,
              status: "streaming",
            });
            const rawSentences = Array.isArray(metaRecord.sentences) ? metaRecord.sentences : [];
            const sentences = rawSentences.map((item) => String(item || "").trim()).filter(Boolean);
            if (!sentences.includes(text)) {
              sentences.push(text);
            }
            return {
              ...message,
              meta: buildRuntimeStreamMeta(metaRecord, { sentences }),
            };
          }, true);
          return;
        }
        if (event.type === "error") {
          throw new Error(String(event.data?.message || "开场白流播放失败"));
        }
      });
      if (!done) {
        throw new Error("开场白流未正常结束");
      }
      const committedContent = resolveStreamDoneContent(null, finalMessage, accumulated);
      const committedCreateTime = Number((finalMessage as Record<string, unknown> | null)?.["createTime"] || Date.now());
      const committedRole = String((finalMessage as Record<string, unknown> | null)?.["role"] || streamingMessage.role || "旁白");
      const committedRoleType = String((finalMessage as Record<string, unknown> | null)?.["roleType"] || streamingMessage.roleType || "narrator");
      const committedEventType = String((finalMessage as Record<string, unknown> | null)?.["eventType"] || plan.eventType || "on_opening");
      const committed = await api.commitNarrativeTurn({
        sessionId: state.currentSessionId,
        role: committedRole,
        roleType: committedRoleType,
        eventType: committedEventType,
        content: committedContent,
        createTime: committedCreateTime,
        saveSnapshot: true,
      });
      const fallbackCommittedMessage: MessageItem = {
        id: Number((finalMessage as Record<string, unknown> | null)?.["id"] || committedCreateTime),
        role: committedRole,
        roleType: committedRoleType,
        eventType: committedEventType,
        content: committedContent,
        createTime: committedCreateTime,
      };
      state.messages = [...historyMessages];
      syncRuntimeChatTrace();
      WebDebugLogUtil.log("[voice lifecycle] 编排后端完成，台词已 commit", {
        messageId: fallbackCommittedMessage.id,
        role: committedRole,
        content: String(committedContent || "").slice(0, 60),
      });
      if (!committed.message && !(Array.isArray(committed.generatedMessages) && committed.generatedMessages.length)) {
        applySessionNarrativeResult({
          ...committed,
          message: fallbackCommittedMessage,
        });
      } else {
        applySessionNarrativeResult(committed);
      }
      await refreshSessionStoryInfo();
      await waitForSessionOpeningPresentation(committedContent);
      WebDebugLogUtil.log("[voice lifecycle] 编排→消息入store完成，等待自动触发watch→reveal流程");
    } catch (error) {
      updateMessageById(streamingMessage.id, () => null, true);
      throw error;
    }
  }

  async function performContinueSessionNarrative() {
    if (!state.currentSessionId) return;
    // 不再因小游戏活跃就提前退出：小游戏编排走独立的 /game/orchestration/minigame 接口，
    // 每条消息串行处理（编排 → streamlines → 语音播放 → 编排），避免链式中断语音。
    state.sessionRuntimeStage = "继续编排下一轮剧情";
    WebDebugLogUtil.log("[voice lifecycle] 编排开始", { sessionId: state.currentSessionId });
    if(WebDebugLogUtil.isEnabled()){
       WebDebugLogUtil.log("继续编排下一轮剧情")
    }

    try {
      let advanced = false;
      for (let step = 0; step < 3; step += 1) {
        const isMiniGameActive = hasActiveMiniGameInCurrentSession();
        WebDebugLogUtil.log("[voice lifecycle] 编排中，等待 API 返回", { step, isMiniGameActive });
        // 小游戏模式下走专用编排接口，获取完整的 plan（含 eventType、presetContent 等）；
        // 普通模式走标准编排接口。
        WebDebugLogUtil.log("[voice时序] performContinueSessionNarrative 开始编排", {
          step,
          isMiniGameActive,
          当前消息数: conversationMessages().length,
        });
        const orchestration = isMiniGameActive
          ? await resolveMinigameOrchestration()
          : await resolveSessionOrchestration(Number(conversationMessages().slice(-1)[0]?.id || 0));

        clearRuntimeRetryState();
        try {
          // 编排接口已经成功返回时，前端状态合并也必须显式兜底，
          // 避免响应成功但本地应用阶段抛错后，界面继续停在"处理中"。
          applySessionOrchestrationResult(orchestration);
        } catch (error) {
          throw new Error(`前端应用编排结果失败：${asUiErrorMessage(error)}`);
        }
        const shouldStreamPlan = shouldStreamSessionPlanFromPlan(orchestration.plan);
        WebDebugLogUtil.log("[voice时序] 编排结果分析", {
          shouldStreamPlan,
          planRoleType: orchestration.plan?.roleType,
          planRole: orchestration.plan?.role,
        });
        await refreshSessionStoryInfo();
        // 如果 plan.roleType === "player" 且不需要走 streamSessionPlan，
        // 说明这一轮编排明确把发言权交还给用户。前端需要主动设 awaitUser 兜底，
        // 否则 storyInfo 慢一拍时用户输入框会持续灰着。
        if (!shouldStreamPlan) {
          const planRoleType = String(orchestration.plan?.roleType || "").trim().toLowerCase();
          if (planRoleType === "player") {
            WebDebugLogUtil.log("[voice时序] orchestration 返回 player，本地兜底 awaitUser", {
              plan: orchestration.plan,
            });
            // 强制本地兜底：让 sessionCanPlayerSpeak 立即为 true
            applyAwaitUserTurnFromPlan({
              ...(orchestration.plan as any),
              awaitUser: true,
            });
          }
        }
        if (shouldStreamPlan) {
          WebDebugLogUtil.log("[voice时序] streamSessionPlan 开始", {
            step,
            消息数: conversationMessages().length,
          });
          await streamSessionPlan(orchestration.plan as DebugNarrativePlan, conversationMessages());
          WebDebugLogUtil.log("[voice时序] streamSessionPlan 完成", {
            step,
            消息数: conversationMessages().length,
            最新消息id: conversationMessages().slice(-1)[0]?.id,
          });
          WebDebugLogUtil.log("[voice lifecycle] 编排→流式生成台词完成", {
            step,
            消息数: conversationMessages().length,
            最新消息id: conversationMessages().slice(-1)[0]?.id,
            最新角色: conversationMessages().slice(-1)[0]?.role,
            nextStep: "等待Watch1触发waitForMessageReveal",
          });
        }
        const latest = conversationMessages().slice(-1)[0] || null;
        const latestStatus = runtimeMessageStatus(latest);
        // 使用 sessionCanPlayerSpeak() 而非直接读 runtimeTurnStateRecord，确保本地 awaitUser 兜底也生效
        const canPlayerSpeakNow = sessionCanPlayerSpeak();
        const hasPendingAwaitUser = hasPendingSessionAwaitUser();
        WebDebugLogUtil.log("[voice时序] break 条件检查", {
          step,
          canPlayerSpeakNow,
          hasPendingAwaitUser,
          latestStatus,
          hasPlan: !!orchestration.plan,
          planRoleType: orchestration.plan?.roleType,
        });
        if (canPlayerSpeakNow || latestStatus === "waiting_player" || !orchestration.plan) {
          advanced = true;
          break;
        }
        // 每次只处理一轮编排+发言，然后返回让前端等语音播放完成，
        // 下次 continueSessionNarrative 再走下一轮。
        // 无论普通模式还是小游戏模式都只走一轮，避免连续 NPC 台词互相打断。
        if (shouldStreamPlan) {
          WebDebugLogUtil.log("[voice时序] shouldStreamPlan=true，break 退出 for 循环", {
            step,
            canPlayerSpeakNow,
            latestStatus,
          });
          advanced = true;
          break;
        }
        // 非流式编排（如系统指令）可以继续 step，但最多3轮安全限制，
        // 防止死循环或一次产出过多消息导致前端语音互相打断。
      }
      if (!advanced) {
        throw new Error("自动推进没有产出新内容");
      }
      void refreshSessionListState();
    } finally {
      if (state.sessionRuntimeStage === "继续编排下一轮剧情") {
        state.sessionRuntimeStage = "";
      }
    }
  }

  /**
   * 强制重试继续剧情（用于用户在"正在生成"状态下点击重试按钮）。
   *
   * 与 retryRuntimeFailure 的区别：
   * - retryRuntimeFailure：用于运行时重试消息（如编排失败），基于 runtimeRetryTask
   * - retryContinueSessionNarrative：用于正在生成下一句时用户强制重试，清除编排锁后重新触发
   */
  async function retryContinueSessionNarrative() {
    // 清除编排锁和重试任务
    continueSessionNarrativePromise = null;
    clearRuntimeRetryState();
    // 重新触发编排
    await scheduleContinueSessionNarrative();
  }

  async function continueSessionNarrative() {
    clearRuntimeRetryState();
    WebDebugLogUtil.log("[voice时序] continueSessionNarrative 入口", {
      currentSessionId: state.currentSessionId,
      hasMiniGame: hasActiveMiniGameInCurrentSession(),
      miniGameVoiceWaitEnd: state.miniGameVoiceWaitEnd,
      消息数: conversationMessages().length,
    });
    // 小游戏模式下需要等待语音播放完成（或最小等待时间）后再继续编排
    // 规则：开语音-》上一个语音播放完（包括失败）-》获取当前台词
    //       没开语音-》台词获取完（最小等待时间3s）-》获取当前台词
    if (hasActiveMiniGameInCurrentSession()) {
      const waitEndTime = state.miniGameVoiceWaitEnd;
      if (waitEndTime > 0) {
        const now = Date.now();
        const remainingMs = waitEndTime - now;
        // 使用后端配置的 audioProxyMinSec（默认3秒）
        const waitSec = state.miniGameAudioProxyMinSec || 3;
        if (remainingMs > 0) {
          WebDebugLogUtil.log("[aiGame][miniGame] 等待语音播放完成", {
            waitRemainingMs: remainingMs,
            waitSec,
          });
          await sleep(remainingMs);
        }
        // 等待完成后清除标记
        state.miniGameVoiceWaitEnd = 0;
      }
    }
    // 小游戏模式下也允许继续编排，走 /game/orchestration/minigame 接口
    state.runtimeProcessingPending = true;
    try {
      await performContinueSessionNarrative();
      return true;
    } catch (error) {
      if (isBenignRuntimeCancellation(error)) {
        return false;
      }
      WebDebugLogUtil.log("[aiGame][runtimeStatus] 继续剧情失败", {
        error: error,
      });
      // ★ 编排失败（plan 实质为空）：显示明确的"编排错误"提示，重试按钮只重试编排
      if (error instanceof OrchestrationError) {
        showRuntimeRetryMessage(
          "编排失败，AI 未返回有效结果。点击【重新编排】。",
          createRuntimeRetryRunner(performContinueSessionNarrative, {
            retryLabel: "重新编排",
            formatErrorMessage: () => "编排失败，AI 未返回有效结果。点击【重新编排】。",
          }),
          "重新编排",
        );
        return false;
      }
      showRuntimeRetryMessage(
        `继续剧情失败：${asUiErrorMessage(error)}`,
        createRuntimeRetryRunner(performContinueSessionNarrative, {
          formatErrorMessage: (message) => `继续剧情失败：${message}`,
        }),
      );
      return false;
    } finally {
      state.runtimeProcessingPending = false;
    }
  }

  /**
   * 深度回忆开关（会话级）：开启后角色发言会翻查更早的角色专属记忆。
   *
   * 交互约定：
   * - 先切本地态让按钮立刻有反馈，再异步落库；
   * - 接口失败回滚本地态并提示，不让"按钮亮着但后端没存"的状态漂下去；
   * - 值以会话 state.vars.speakerRecall 为准，切会话时由 applyLoadedSessionMeta 重读。
   */
  async function toggleSpeakerRecall(): Promise<boolean> {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) {
      state.notice = "当前没有进行中的故事";
      return false;
    }
    const nextEnabled = !state.speakerRecallEnabled;
    const prevEnabled = state.speakerRecallEnabled;
    state.speakerRecallEnabled = nextEnabled;
    state.notice = nextEnabled ? "深度回忆已开启：角色会翻查更早的记忆，稍慢" : "深度回忆已关闭";
    try {
      const result = await api.updateSpeakerRecallMode({ sessionId, enabled: nextEnabled });
      // 以服务端回包为准，避免本地与库不一致
      state.speakerRecallEnabled = Boolean(result?.enabled);
      return state.speakerRecallEnabled;
    } catch (err: any) {
      state.speakerRecallEnabled = prevEnabled;
      state.notice = "开关保存失败";
      WebDebugLogUtil.log("[aiGame] toggleSpeakerRecall failed", {
        sessionId,
        message: String(err?.message || err),
      });
      return prevEnabled;
    }
  }

  /**
   * 插嘴：用户在旁白/NPC 连续推进时主动要求发言。
   * 纯前端状态方案：置 interruptSpeechPending 标记，
   * 之后每次编排请求携带 interruptSpeech=true，后端该轮强制安排用户发言；
   * 用户发言成功后标记清除（见 sendMessage）。
   * - 会话空闲时立即触发一轮编排，让"下个编排"马上安排用户发言；
   * - 正在编排/生成中时只置标记并提示，当前这轮结束后自动生效。
   */
  async function interruptSpeech(): Promise<boolean> {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) {
      state.notice = "当前没有进行中的故事";
      return false;
    }
    // 点击前预取的编排不含本次插嘴标记，不能在后续流程中被当成当前结果消费。
    // 清除本地预取引用后，下一次 resolveSessionOrchestration 会重新发带标记的请求。
    clearPendingSessionOrchestrationPrefetch();
    interruptSpeechClickSeq += 1;
    state.interruptSpeechPending = true;
    // 正在生成台词/编排中：本轮已在跑，标记随下一轮编排请求生效
    if (state.sendPending || state.runtimeProcessingPending) {
      state.notice = "已插嘴，本句结束后将安排你发言";
      return true;
    }
    state.notice = "已插嘴，正在安排你发言...";
    // 空闲：直接触发下一轮编排（复用"继续编排"链路，请求会带上插嘴标记）
    await continueSessionNarrative();
    return true;
  }

  /**
   * 玩家行动提示器：每次点 play-tip-fab 都拉新的 3 条。
   * 失败时不抛错（后端会兜底，前端 catch 仅写 notice）。
   *
   * 流式说明：
   * - 后端 /game/getPlayTips 是 NDJSON 流，模型边生成边推 tip 事件；
   * - onPartial 每收到一条就回调一次，UI 可以一条一条显示；
   * - done 事件里的 tips 是权威结果，会覆盖前面收到的增量。
   */
  async function fetchPlayTips(onPartial?: (tips: string[]) => void): Promise<string[]> {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) return [];
    const collected: string[] = [];
    const publish = (tips: string[]) => {
      onPartial?.([...tips]);
    };
    try {
      await api.streamPlayTips(sessionId, async (event) => {
        if (event.type === "tip") {
          const text = String(event.data?.text || "").trim();
          if (!text) return;
          collected.push(text);
          publish(collected);
          return;
        }
        if (event.type === "done") {
          const tips = Array.isArray(event.data?.tips)
            ? event.data.tips.map((item) => String(item || "").trim()).filter(Boolean)
            : [];
          if (tips.length) {
            collected.length = 0;
            collected.push(...tips);
            publish(collected);
          }
          return;
        }
        if (event.type === "error") {
          throw new Error(String(event.data?.message || "获取提示失败"));
        }
      });
      return collected;
    } catch (err) {
      state.notice = `获取提示失败：${err instanceof Error ? err.message : String(err)}`;
      return collected;
    }
  }

  /**
   * 方向2：AI 智能对齐。调 /game/alignSession，返回对齐结果。
   * 成功后刷新会话列表（storyUpdated 状态会更新）。
   */
  async function alignSessionWithAi(sessionId: string): Promise<{
    ok: boolean;
    source: "ai" | "deterministic" | "noop";
    message: string;
  } | null> {
    const sid = String(sessionId || "").trim();
    if (!sid) return null;
    try {
      const res = await api.alignSession(sid);
      // 对齐后刷新列表，清除 storyUpdated 标记
      await requestSessionList(undefined).catch(() => state.sessions);
      return { ok: Boolean(res?.ok), source: res?.source || "noop", message: res?.message || "" };
    } catch (err) {
      state.notice = `智能对齐失败：${err instanceof Error ? err.message : String(err)}`;
      return null;
    }
  }

  /**
   * 获取剧情/任务编排选项（每次点击 orchestrate-tio-fab 触发）
   * 返回 [{ role, motive }]，最多 3 条
   */
  async function fetchOrchestrateOptions(refresh: boolean): Promise<Array<{ role: string; motive: string }>> {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId) return [];
    try {
      const res = await api.getOrchestrateOptions(sessionId, refresh);
      const raw = Array.isArray((res as any)?.options) ? (res as any).options : [];
      return raw
        .map((item: any) => ({
          role: String(item?.role || "").trim(),
          motive: String(item?.motive || "").trim(),
        }))
        .filter((item: { role: string; motive: string }) => item.role && item.motive)
        .slice(0, 5);
    } catch (err) {
      state.notice = `编排选项生成失败：${err instanceof Error ? err.message : String(err)}`;
      return [];
    }
  }

  /**
   * 应用编排选项：直接把 { role, motive } 透传给角色发言器，跳过编排师
   */
  async function applyOrchestrateOption(option: { role: string; motive: string }): Promise<void> {
    const sessionId = String(state.currentSessionId || "").trim();
    if (!sessionId || !option?.role || !option?.motive) return;
    state.runtimeProcessingPending = true;
    try {
      // 后端构造 pending plan（指定 role+motive，跳过编排师），返回该 plan
      const plan = await api.applyOrchestrateOption(sessionId, option);
      // 直接用返回的 plan 走 streamlines 生成角色台词，不再经过编排师
      if (plan) {
        await streamSessionPlan(plan as unknown as DebugNarrativePlan, conversationMessages());
        await refreshSessionStoryInfo();
      }
    } catch (err) {
      state.notice = `触发选项失败：${err instanceof Error ? err.message : String(err)}`;
    } finally {
      state.runtimeProcessingPending = false;
    }
    // 台词落地后，若仍未轮到用户（多角色连续发言），继续推进
    scheduleSessionNarrativeIfSystemTurn();
  }

  async function sendMessage() {
    const content = state.sendText.trim();
    if (!content || state.sendPending || state.runtimeProcessingPending) return;
    clearRuntimeRetryState();
    // ★ 2026-10-10 fix：# 前缀系统指令（#野外生存 等）必须无视轮转模式立刻启动插件。
    //   narrative 模式后端会走 LLM 编排把 #野外生存 当普通对话 → 不出 on_mini_game_start
    //   → 插件 UI 不弹、角色列表空。修复：在消息提交前，临时把时间模式切到 manual（前端权威），
    //   让后端 addMessage 走 orchestrate:false 直接落库；消息发送完成（state.sendPending=false
    //   即 finally 块执行后）再切回原模式——**时间模式不永久改变**。
    const isPluginCmd = isPluginSystemCommand(content) && content !== "#退出";
    const previousMode = state.timeWeatherMode;
    if (isPluginCmd && previousMode === "narrative") {
      setTimeWeatherMode("manual");
    }
    state.sendPending = true;
    try {
      if (state.debugMode) {
        const optimistic = appendLocalPendingPlayerMessage(content);
        state.sendText = "";
        await performDebugPlayerMessage(content, false, optimistic.id);
        return;
      }
      const optimistic = appendLocalPendingPlayerMessage(content);
      state.sendText = "";
      // 发送开始时的插嘴点击序号：若本轮处理期间用户又点了插嘴，那是新的请求，不能被清掉。
      const interruptSeqAtSendStart = interruptSpeechClickSeq;
      await performSessionPlayerMessage(content, optimistic.id);
      // ★ 插嘴标记消费完成：用户已成功发言，清除插嘴状态（后端该轮编排已安排过用户发言）
      // 本轮处理期间若再次点击插嘴，保留新的插嘴请求，交给下一轮编排生效。
      if (interruptSpeechClickSeq === interruptSeqAtSendStart) {
        state.interruptSpeechPending = false;
      }
    } catch (error) {
      const message = `发送失败：${asUiErrorMessage(error)}`;
      if (!state.debugMode) {
        const pending = state.messages.find((item) => isLocalPendingPlayerMessage(item));
        if (pending) {
          markLocalPendingPlayerMessageFailed(Number(pending.id || 0));
        }
        state.sendText = content;
        state.notice = message;
        return;
      }
      const pending = state.messages.find((item) => isLocalPendingPlayerMessage(item));
      if (pending) {
        markLocalPendingPlayerMessageFailed(Number(pending.id || 0));
      }
      state.sendText = content;
      state.notice = message;
    } finally {
      state.sendPending = false;
      // ★ 2026-10-10 fix：# 系统指令后恢复时间模式（仅当之前是 narrative 模式时）
      if (isPluginCmd && previousMode === "narrative") {
        setTimeWeatherMode(previousMode);
      }
    }
  }

  async function retryFailedPlayerMessage(messageId: number) {
    const target = state.messages.find((item) => Number(item.id || 0) === Number(messageId || 0));
    if (!target || !isLocalPendingPlayerMessage(target) || runtimeMessageStatus(target) !== "error") {
      throw new Error("没有可重试的用户台词");
    }
    const content = String(target.content || "").trim();
    if (!content) {
      throw new Error("当前台词为空，无法重试");
    }
    updateMessageById(messageId, (message) => ({
      ...message,
      meta: buildRuntimeStreamMeta(message.meta, {
        streaming: false,
        status: "sending",
      }),
    }), true);
    state.sendText = "";
    if (state.sendPending || state.runtimeProcessingPending) {
      throw new Error("当前正在处理，请稍后再试");
    }
    state.sendPending = true;
    try {
      if (state.debugMode) {
        await performDebugPlayerMessage(content, false, messageId);
      } else {
        await performSessionPlayerMessage(content, messageId);
      }
    } catch (error) {
      markLocalPendingPlayerMessageFailed(messageId);
      state.sendText = content;
      const message = asUiErrorMessage(error);
      state.notice = `发送失败：${message}`;
      throw error;
    } finally {
      state.sendPending = false;
    }
  }

  function restoreFailedPlayerMessageForRewrite(messageId: number) {
    const target = state.messages.find((item) => Number(item.id || 0) === Number(messageId || 0));
    if (!target || !isLocalPendingPlayerMessage(target)) {
      throw new Error("没有可改写的用户台词");
    }
    state.sendText = String(target.content || "").trim();
    removeLocalPendingPlayerMessage(messageId);
  }

  async function deleteMessage(message: MessageItem) {
    const messageId = Number(message.id || 0);
    if (!Number.isFinite(messageId) || messageId <= 0) {
      throw new Error("消息不存在");
    }
    const latest = conversationMessages().slice(-1)[0] || null;
    if (!latest || Number(latest.id || 0) !== messageId) {
      throw new Error("当前只支持删除最后一条台词");
    }
    if (String(message.roleType || "").trim() !== "player") {
      throw new Error("当前只支持删除最后一条用户台词");
    }

    if (state.debugMode) {
      state.messages = state.messages.filter((item) => Number(item.id || 0) !== messageId);
      delete state.messageReactions[String(messageId)];
      restoreDebugPlayerTurnAfterDeletion();
      syncDebugRevisitSnapshotsFromStorage();
      const validMessageIds = new Set(state.messages.map((item) => Number(item.id || 0)).filter((id) => Number.isFinite(id) && id > 0));
      const nextSnapshots = state.debugRevisitSnapshots.filter((item) => validMessageIds.has(Number(item.messageId || 0)));
      state.debugRevisitSnapshots = nextSnapshots;
      if (state.debugRevisitConversationId) {
        persistDebugRevisitSnapshots(state.debugRevisitConversationId, nextSnapshots);
      }
      syncRuntimeChatTrace();
      state.notice = "已删除上一句用户台词";
      return;
    }

    if (!state.currentSessionId) {
      throw new Error("当前没有可删除的会话");
    }
    await api.deleteMessage(state.currentSessionId, messageId);
    delete state.messageReactions[String(messageId)];
    await refreshCurrentSession();
    state.notice = "已删除上一句用户台词";
  }

  function copyMessageText(text: string) {
    navigator.clipboard?.writeText(text).catch(() => void 0);
  }

  function reactMessage(messageId: number, kind: "like" | "dislike" | "reset") {
    const key = String(messageId);
    if (kind === "reset") {
      delete state.messageReactions[key];
    } else if (state.messageReactions[key] === kind) {
      delete state.messageReactions[key];
    } else {
      state.messageReactions[key] = kind;
    }
  }

  watch(
    () => state.messageReactions,
    () => {
      storageSet("toonflow.messageReactions", JSON.stringify(state.messageReactions));
    },
    { deep: true },
  );

  watch(
    () => [state.baseUrl, state.token, state.accountAvatarPath, state.accountAvatarBgPath, state.selectedProjectId],
    () => saveSettings(),
    { deep: true },
  );

  const apiFacade = {
    state,
    api,
    saveSettings,
    reloadAll,
    loginAndSaveToken,
    registerAndLogin,
    changePassword,
    saveConnection,
    clearToken,
    setTab,
    selectProject,
    startNewStoryDraft,
    openWorldForEdit,
    reopenPublishedWorldAsDraft,
    copyWorldAsDraft,
    listImportableRoles,
    importRoleFromWorld,
    deleteWorld,
    deleteChapter,
    saveStoryEditor,
    saveWorldOnly,
    saveChapterDraft,
    formatChapterRuntimeOutlineDraft,
    generateChapterRuntimeOutlineDraft,
    saveCurrentChapterAndSelect,
    beginNewChapterDraft,
    scheduleStoryEditorAutoPersist,
    cancelStoryEditorAutoPersist,
    canUndoStoryAutoPersist,
    undoStoryAutoPersist,
    primeStoryEditorPersistState,
    selectChapter,
    startFromWorld,
    continueSessionForWorld,
    quickStart,
    openSession,
    loadMoreSessionHistory,
    retryOpenCurrentSession,
    startOrchestrationChecker,
    stopOrchestrationChecker,
    syncRuntimeChatTraceNow: syncRuntimeChatTrace,
    deleteSession,
    refreshCurrentSession,
    startDebugCurrentChapter,
    continueDebugNarrative,
    continueSessionNarrative,
    sessionCanPlayerSpeak,
    hasActiveMiniGameInCurrentSession,
    setRuntimeMessageStatus,
    retryRuntimeFailure,
    retryContinueSessionNarrative,
    retryFailedPlayerMessage,
    restoreFailedPlayerMessageForRewrite,
    canRevisitDebugMessage,
    canRevisitSessionMessage,
    revisitDebugMessage,
    revisitSessionMessage,
    advanceDebugChapterIfNeeded,
    jumpDebugChapter,
    getDebugChapterIndex,
    syncDebugChapter,
    sendMessage,
    interruptSpeech,
    toggleSpeakerRecall,
    // ★ 事件链 v2：事件状态面板
    toggleEventPanel,
    setEventPanelTab,
    refreshEventPanelSnapshot,
    fetchPlayTips,
    alignSessionWithAi,
    fetchOrchestrateOptions,
    applyOrchestrateOption,
    deleteMessage,
    copyMessageText,
    reactMessage,
    fetchVoiceModels,
    fetchVoicePresets,
    voicePresetsForConfig,
    voiceSegmentConfigFor,
    voiceCallModeFor,
    ensureVoiceSegmentConfigs,
    ensureSettingsPanelData,
    bindGameModel,
    saveSettingsModelGroup,
    applySettingsModelGroup,
    updateSettingsModelGroupInfo,
    deleteSettingsModelGroup,
    replaySession,
    bindRecommendedGameModel,
    addManagedModelConfig,
    updateManagedModelConfig,
    fetchLocalAvatarMattingStatus,
    installLocalAvatarMattingModel,
    deleteManagedModelConfig,
    loadAiTokenUsagePanel,
    testManagedModelConfig,
    saveStoryPrompt,
    resetStoryPrompt,
    isAdminAccount,
    settingsConfigOptions,
    settingsModelBinding,
    storyOrchestratorPayloadMode,
    saveStoryOrchestratorPayloadMode,
    storyMemoryPayloadMode,
    saveStoryMemoryPayloadMode,
    saveAiPromptParams,
    saveContextSpeedParams,
    saveFastContextSpeedParams,
    saveOrchestrationRequestParams,
    settingsRecommendedModel,
    settingsModelAdvisory,
    currentStoryPromptValue,
    uploadVoiceReferenceAudio,
    previewVoice,
    generateVoiceBinding,
    streamVoice,
    previewVoiceStream,
    polishVoicePrompt,
    transcribeRuntimeVoice,
    applyImageToTarget,
    updateAvatarFromFile,
    updateAvatarFromMp4,
    isAvatarProcessing,
    avatarProcessingMessage,
    updateCoverFromFile,
    updateChapterBackgroundFromFile,
    setPlayerVoiceBinding,
    setNarratorVoiceBinding,
    setNpcRoleVoice,
    setNpcRoleAvatar,
    setNpcRoleName,
    setNpcRoleDescription,
    setNpcRoleSample,
    addNpcRole,
    removeNpcRole,
    worldPublishStatus,
    isWorldPublished,
    isWorldInPublishedLane,
    worldPublishStatusLabel,
    worldCoverPath,
    selectedProjectName,
    selectedProjectIntro,
    worldsForSelectedProject,
    publishedWorldsForSelectedProject,
    draftWorldsForSelectedProject,
    canEditWorld,
    recommendedWorld,
    filteredHallWorlds,
    mentionRoleNames,
    appendGlobalMention,
    appendChapterMention,
    resolveMediaPath,
    GAME_MODEL_SLOTS,
    STORY_ORCHESTRATOR_PAYLOAD_OPTIONS,
    STORY_PROMPT_CODES,
    setTimeWeatherMode,
    syncWorldClockDisplay,
  };

  return apiFacade;
}

export function useToonflowStore(): ToonflowStore {
  if (!singletonStore) {
    singletonStore = createToonflowStore();
  }
  return singletonStore;
}

export type { ToonflowStore };
