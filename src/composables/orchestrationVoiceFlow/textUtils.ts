/**
 * 文本处理工具模块
 *
 * 职责：提供文本处理相关的工具函数
 */
import type { MessageItem } from "../../types/toonflow";

const RUNTIME_VOICE_CACHE_LIMIT = 60;

/** 语音分段选项：mode=分段方式，maxChars=长句/按字数切分的字数上限 */
export interface SpeechSegmentOptions {
  /** punctuation=按标点符号切分（长句按 maxChars 兜底）；chars=仅按 maxChars 字数切分 */
  mode?: "punctuation" | "chars";
  /** 字数上限，默认 100 */
  maxChars?: number;
}

// ============== Store 延迟获取 ==============
// 避免循环依赖：useToonflowStore 在函数内部延迟获取
import { useToonflowStore } from "../useToonflowStore";

let cachedStore: ReturnType<typeof useToonflowStore> | null = null;

function getStore() {
  if (!cachedStore) {
    cachedStore = useToonflowStore();
  }
  return cachedStore;
}

// ============== 辅助函数 ==============
export function sleep(ms: number) {
  return new Promise((resolve) => window.setTimeout(resolve, ms));
}

export function messageUiKey(message: MessageItem): string {
  const store = getStore();
  return `${store.state.currentSessionId}_${message.id}_${message.createTime}_${message.roleType || ""}`;
}

export function latestMessageByKey(messageKey: string): MessageItem | null {
  const store = getStore();
  const messages = store.state.messages;
  return messages.find((message: MessageItem) => messageUiKey(message) === messageKey) || null;
}

export function messageDisplayContent(message: MessageItem): string {
  if (message.sentence) return message.sentence;
  if (message.content) return message.content;
  return "";
}

export function isStreamingRuntimeMessage(message: MessageItem): boolean {
  return message.status === "streaming";
}

export function isRuntimeRetryMessage(message: MessageItem): boolean {
  return !!(message as any).retryMeta;
}

export function runtimeStreamSentences(message: MessageItem): string[] {
  if (!message.sentences || !Array.isArray(message.sentences)) return [];
  return message.sentences.filter(Boolean);
}

export function runtimeMessageStatus(message: MessageItem): string {
  return String(message.status || "");
}

export function canPlayerSpeak(): boolean {
  const store = getStore();
  return !!store.state.canPlayerSpeak;
}

export function hasActiveMiniGame(): boolean {
  const store = getStore();
  return store.hasActiveMiniGameInCurrentSession();
}

export function isOpeningNarrativeMessage(message: MessageItem): boolean {
  return !!(message as any).isOpening;
}

// ============== 文本处理函数 ==============
export function sanitizeSpeechText(input: unknown): string {
  return String(input || "")
    .replace(/（[^）]*）/g, "")
    .replace(/\([^)]*\)/g, "")
    .replace(/【[^】]*】/g, "")
    .replace(/\[[^\]]*]/g, "")
    .replace(/《[^》]*》/g, "")
    .replace(/〈[^〉]*〉/g, "")
    .replace(/〔[^〕]*〕/g, "")
    .replace(/(^|\n)[：:，,；;、]+/g, "$1")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

export function normalizePlayableSpeechText(input: unknown): string {
  const text = sanitizeSpeechText(input).replace(/\r/g, "").trim();
  if (!text) return "";
  const compact = text.replace(/\s+/g, "");
  const meaningful = compact.replace(/[0-9０-９.,!?;:，。！？；：、…·"'""''`~!@#$%^&*()\-_=+\[\]{}<>\\/|]+/g, "");
  return meaningful ? text : "";
}

export function speakableUnitCount(input: unknown): number {
  const text = normalizePlayableSpeechText(input);
  if (!text) return 0;
  return text
    .replace(/\s+/g, "")
    .replace(/[0-9０-９.,!?;:，。！？；：、…·"'""''`~!@#$%^&*()\-_=+\[\]{}<>\\/|]+/g, "")
    .length;
}

export function isDeterministicRuntimeVoiceError(error: unknown): boolean {
  const message = String((error as any)?.message || error || "").toLowerCase();
  return [
    "detect audio failed",
    "当前语音设计模型与所选故事语音模型不兼容",
    "请先在设置里配置语音设计模型",
    "当前语音模型不支持该绑定模式",
    "克隆模式需要参考音频",
    "提示词模式需要填写提示词",
    "参考音频无法被阿里云解码",
    "语音模型配置不存在",
    "未返回试听音频",
    "http 400",
  ].some((item) => message.includes(item.toLowerCase()));
}

export function setLimitedCacheValue<T>(cache: Map<string, T>, key: string, value: T) {
  cache.delete(key);
  cache.set(key, value);
  while (cache.size > RUNTIME_VOICE_CACHE_LIMIT) {
    const oldestKey = cache.keys().next().value;
    if (!oldestKey) break;
    cache.delete(oldestKey);
  }
}

export function estimatePlaybackTimeoutMs(text: string): number {
  const normalized = sanitizeSpeechText(text);
  // 中文 TTS 实际语速约 4-6 字/秒（约 200-250ms/字），加 30% 余量后取 320ms/字。
  // 起始固定 12s 用于覆盖网络抖动 / 模型预热 / 浏览器解码。
  // 上限 180s（3 分钟），覆盖最长的旁白段落，避免被 timeout 提前打断。
  const estimated = normalized.length * 320 + 12000;
  return Math.max(15000, Math.min(180000, estimated));
}

export function estimateRevealDelayMs(text: string): number {
  const normalized = sanitizeSpeechText(text);
  const estimated = normalized.length * 90 + 1200;
  return Math.max(1400, Math.min(4800, estimated));
}

// ============== 文本分句 ==============
/**
 * 把待合成文本切成多个分段
 *
 * 分段方式由语音模型配置（t_config.segmentMode/segmentChars）驱动：
 * - mode="punctuation"：遇到句末标点切分，超长句按 maxChars 兜底
 * - mode="chars"：忽略标点，累计到 maxChars 字切分（配合流式攒批使用）
 * 未传 options 时按字数 100 切（与历史默认行为一致）。
 */
export function splitSpeechSegments(input: string, options: SpeechSegmentOptions = {}): string[] {
  const mode = options.mode === "punctuation" ? "punctuation" : "chars";
  const rawMax = Number(options.maxChars);
  const maxSegmentChars = Number.isFinite(rawMax) && rawMax > 0
    ? Math.min(500, Math.max(10, Math.round(rawMax)))
    : 100;
  const text = normalizePlayableSpeechText(input);
  if (!text) return [];
  const segments: string[] = [];
  let buffer = "";
  const push = () => {
    const value = normalizePlayableSpeechText(buffer);
    if (value && speakableUnitCount(value) >= 2) segments.push(value);
    buffer = "";
  };
  for (const char of text) {
    buffer += char;
    const length = buffer.replace(/\s/g, "").length;
    // 按标点符号模式：句末标点处切分
    if (mode === "punctuation" && /[。！？!?；;\n]/.test(char)) {
      push();
      continue;
    }
    // 字数上限兜底（chars 模式的主切分条件 / punctuation 模式的超长句保护）
    if (length >= maxSegmentChars) {
      push();
    }
  }
  push();
  return segments.filter(Boolean);
}