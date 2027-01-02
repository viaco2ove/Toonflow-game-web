<script setup lang="ts">
import {computed, ComputedRef, nextTick, onBeforeUnmount, onMounted, reactive, ref, unref, watch} from "vue";
import LayeredAvatar from "./LayeredAvatar.vue";
import { useToonflowStore } from "../composables/useToonflowStore";
import { pluginRuntime } from "../composables/usePluginRuntime";
import {estimateRevealDelayMs, useOrchestrationVoiceFlow} from "../composables/orchestrationVoiceFlow";
import { resolveRuntimeVoiceUrl } from "../composables/orchestrationVoiceFlow/voiceGenPlay";
import { useWebpAvatar } from "../composables/useWebpAvatar";
import type { MessageItem, OrchestratorRuntimeMeta, RoleParameterCard, RuntimeEventDigestItem, RuntimeRetryMessageMeta, StageProgress, StageProgressStatus, StoryRole, VoiceBindingDraft, VoiceMixItem } from "../types/toonflow";
import { fileToDataUrl } from "../utils/file";
import { PluginRealtimeChannel } from "../lib/pluginRealtime";
import { WorldClockChannel } from "../lib/worldClockChannel";
import { WebDebugLogUtil } from "../utils/WebDebugLogUtil";
import {WEBP_LOG_TAGS} from "../utils/logTagList";

const store = useToonflowStore();
const voiceFlow = useOrchestrationVoiceFlow();

// 解构语音编排流程相关函数
const {
  runtimeVoiceMessageKey,
  runtimeVoicePhase,
  runtimeVoiceIndicator,
  getRuntimeVoiceIndicatorTimer,
  setRuntimeVoiceIndicatorTimer,
  clearRuntimeVoiceIndicatorTimer,
  runtimeVoicePreviewCache,
  runtimeVoicePreviewInflight,
  runtimeVoiceBlobCache,
  runtimeVoiceFallbackBindingCache,
  runtimeVoiceWarmCache,
  clearVoiceCaches,
  clearRuntimeVoiceIndicator,
  playMessageAudio,
  stopRuntimeVoicePlayback,
  setRuntimeVoiceIndicator,
  sleep,
  messageUiKey,
  latestMessageByKey,
  hasActiveMiniGame,
  narratorVoiceBinding,
  roleVoiceBinding,
  warmVoiceBinding,
  waitForMessageReveal,
  resolveMessageVoiceBinding,
  // 打字机动画
  typewriterDisplayText,
  typewriterMessageId,
  isTyping,
} = voiceFlow;

const RUNTIME_FAST_PREVIEW_FORMAT = "mp3";
const RUNTIME_FAST_PREVIEW_SAMPLE_RATE = 16000;
const RUNTIME_VOICE_CACHE_LIMIT = 60;
const RUNTIME_CHAT_STORAGE_KEY = "toonflow.chat";
const PLAY_AUTO_VOICE_STORAGE_KEY = "toonflow.playAutoVoice";
const statePreviewExpanded = ref(false);
const runtimeEventWindowExpanded = ref(false);
const miniGamePanelExpanded = ref(false);
const messages = computed(() => store.state.messages);
const pendingDotTick = ref(0);
const session = computed(() => store.state.sessionDetail);
const currentWorld = computed(() => session.value?.world || null);
const debugChapterIndex = computed(() => store.getDebugChapterIndex());
const runtimeChapterId = computed(() => {
  if (store.state.debugMode) {
    return Number(store.state.debugChapterId || 0) || null;
  }
  const latestState = asMiniRecord(session.value?.latestSnapshot?.state);
  const currentState = asMiniRecord(session.value?.state);
  const raw = Number(latestState.chapterId || currentState.chapterId || session.value?.chapterId || 0);
  return Number.isFinite(raw) && raw > 0 ? raw : null;
});
const currentChapter = computed(() => {
  if (store.state.debugMode) {
    return store.state.chapters[debugChapterIndex.value] || null;
  }
  const activeChapterId = runtimeChapterId.value;
  const sessionChapter = session.value?.chapter || null;
  const matchedChapter = activeChapterId
    ? store.state.chapters.find((item) => Number(item.id || 0) === activeChapterId) || null
    : null;
  if (activeChapterId && Number(sessionChapter?.id || 0) === activeChapterId) {
    return matchedChapter
      ? {
        ...matchedChapter,
        ...sessionChapter,
        completionCondition: sessionChapter?.completionCondition ?? matchedChapter.completionCondition,
        showCompletionCondition: sessionChapter?.showCompletionCondition ?? matchedChapter.showCompletionCondition,
        runtimeOutline: sessionChapter?.runtimeOutline ?? matchedChapter.runtimeOutline,
      }
      : sessionChapter;
  }
  if (activeChapterId) {
    if (matchedChapter) return matchedChapter;
  }
  return sessionChapter;
});
// 章节背景音乐独立于角色发言语音，只有作者显式勾选自动播放时才会按当前章节的 bgmPath 循环播放。
const currentChapterBgmUrl = computed(() => {
  if (currentChapter.value?.bgmAutoPlay === false) return "";
  const bgmPath = scalarText(currentChapter.value?.bgmPath || "");
  return bgmPath ? store.resolveMediaPath(bgmPath) : "";
});
const debugChapter = computed(() => store.state.chapters[debugChapterIndex.value] || null);

type RuntimeChatTraceRow = {
  conversationId: string;
  messageId: number;
  lineIndex: number;
  currentRole: string;
  currentRoleType: string;
  currentStatus: string;
  nextRole: string;
  nextRoleType: string;
  updateTime: number;
};

type RuntimeBattleEnemyView = {
  enemyId: string;
  name: string;
  description: string;
  level: number;
  hp: number;
  maxHp: number;
  mp: number;
  maxMp: number;
  avatarPath: string;
  avatarBgPath: string;
  isRoleEnemy: boolean;
};
function asMiniRecord(input: unknown): Record<string, unknown> {
  if (typeof input === "object" && input !== null && !Array.isArray(input)) {
    return input as Record<string, unknown>;
  }
  return {};
}

function asMiniArray<T = unknown>(input: unknown): T[] {
  return Array.isArray(input) ? (input as T[]) : [];
}

function scalarText(input: unknown): string {
  const text = String(input ?? "").trim();
  if (!text || text === "null" || text === "undefined") return "";
  return text;
}

function normalizeRuntimeEventDigest(input: unknown): RuntimeEventDigestItem | null {
  const raw = asMiniRecord(input);
  if (!Object.keys(raw).length) return null;
  const eventFacts = asMiniArray(raw.eventFacts).map((item) => scalarText(item)).filter(Boolean);
  const memoryFacts = asMiniArray(raw.memoryFacts).map((item) => scalarText(item)).filter(Boolean);
  const allowedRoles = asMiniArray(raw.allowedRoles).map((item) => scalarText(item)).filter(Boolean);
  // 解析 stageProgress
  const stageProgressRaw = raw.stageProgress;
  let stageProgress: StageProgress | null = null;
  if (stageProgressRaw && typeof stageProgressRaw === "object") {
    const sp = stageProgressRaw as Record<string, unknown>;
    const stages = Array.isArray(sp.stages)
      ? sp.stages.map((s: any, idx: number) => ({
          index: Number(s?.index ?? idx),
          label: String(s?.label || ""),
          status: (["", "i", "s", "f"].includes(s?.status) ? s.status : "") as StageProgressStatus,
        }))
      : [];
    stageProgress = {
      phaseId: String(sp.phaseId || ""),
      phaseLabel: String(sp.phaseLabel || ""),
      stages,
    };
  }
  return {
    eventIndex: Number(raw.eventIndex || 0) || 0,
    eventKind: scalarText(raw.eventKind),
    eventFlowType: scalarText(raw.eventFlowType),
    eventSummary: scalarText(raw.eventSummary),
    eventFacts,
    eventStatus: scalarText(raw.eventStatus),
    summarySource: scalarText(raw.summarySource),
    memorySummary: scalarText(raw.memorySummary),
    memoryFacts,
    updateTime: Number(raw.updateTime || 0) || 0,
    allowedRoles,
    userNodeId: scalarText(raw.userNodeId),
    stageProgress,
  };
}

function runtimeEventStatusLabel(input: unknown): string {
  const status = scalarText(input);
  if (status === "completed") return "已完成";
  if (status === "waiting_input") return "等待用户";
  if (status === "active") return "进行中";
  if (status === "idle") return "未开始";
  return status || "未开始";
}

function runtimeEventKindLabel(input: unknown): string {
  const kind = scalarText(input);
  if (kind === "opening") return "开场";
  if (kind === "user") return "用户互动";
  if (kind === "fixed") return "固定事件";
  if (kind === "scene") return "场景事件";
  if (kind === "ending") return "结束事件";
  return kind || "事件";
}

function runtimeEventFlowLabel(item: RuntimeEventDigestItem | null | undefined): string {
  const flowType = scalarText(item?.eventFlowType).toLowerCase();
  if (flowType === "introduction") return "开场白";
  if (flowType === "chapter_ending_check") return "结束条件检查";
  if (flowType === "free_runtime") return "自由剧情";
  if (flowType === "chapter_content") return "章节内容";
  const kind = scalarText(item?.eventKind).toLowerCase();
  if (kind === "opening") return "开场白";
  if (kind === "ending") return "结束条件检查";
  if (kind === "fixed") return "固定条件";
  if (kind === "scene" || kind === "user") return "章节内容";
  return "章节事件";
}

function isChapterEventItem(item: RuntimeEventDigestItem | null | undefined): boolean {
  const flowType = scalarText(item?.eventFlowType).toLowerCase();
  const kind = scalarText(item?.eventKind).toLowerCase();
  return flowType !== "introduction" && kind !== "opening";
}

function splitCompletionConditionText(input: unknown): { successText: string; failureText: string } {
  const rawText = scalarText(input);
  if (!rawText) {
    return { successText: "", failureText: "" };
  }
  const matched = rawText.match(/^(.*?)[（(]\s*([^()（）]+?)\s*[)）]\s*$/);
  if (!matched) {
    return { successText: rawText, failureText: "" };
  }
  const successText = scalarText(matched[1]);
  const failureText = scalarText(matched[2]);
  if (!successText || !failureText || !/失败|fail|failed|failure/i.test(failureText)) {
    return { successText: rawText, failureText: "" };
  }
  return { successText, failureText };
}

function buildEndingOutlineSummary(input: {
  completionCondition: unknown;
  fixedEvents: Array<Record<string, unknown>>;
}): string {
  const completionText = scalarText(input.completionCondition);
  if (completionText) {
    return `结束条件：${completionText}`;
  }
  const labels = input.fixedEvents.map((item) => scalarText(item.label)).filter(Boolean);
  return labels.length ? `结束条件：${labels.join("；")}` : "结束条件检查";
}

function buildEndingOutlineFacts(fixedEvents: Array<Record<string, unknown>>): string[] {
  const labels = fixedEvents.map((item) => scalarText(item.label)).filter(Boolean);
  if (!labels.length) return [];
  return labels.map((label, index) => `${index === 0 ? "成功条件" : "失败条件"}：${label}`);
}

function normalizeOrchestratorRuntime(input: unknown): OrchestratorRuntimeMeta | null {
  const raw = asMiniRecord(input);
  if (!Object.keys(raw).length) return null;
  const payloadMode = scalarText(raw.payloadMode).toLowerCase();
  const payloadModeSource = scalarText(raw.payloadModeSource).toLowerCase();
  const reasoningEffort = scalarText(raw.reasoningEffort).toLowerCase();
  return {
    modelKey: scalarText(raw.modelKey),
    manufacturer: scalarText(raw.manufacturer),
    model: scalarText(raw.model),
    reasoningEffort: reasoningEffort === "none" || reasoningEffort === "minimal" || reasoningEffort === "low" || reasoningEffort === "medium" || reasoningEffort === "high"
      ? reasoningEffort
      : "",
    payloadMode: payloadMode === "advanced" ? "advanced" : "compact",
    payloadModeSource: payloadModeSource === "explicit" ? "explicit" : "inferred",
  };
}

function readPlayAutoVoicePreference(): boolean {
  if (typeof window === "undefined") return true;
  return window.localStorage.getItem(PLAY_AUTO_VOICE_STORAGE_KEY) !== "0";
}

const finishedSessionStatuses = new Set(["chapter_completed", "completed", "success", "finished"]);
const failedSessionStatuses = new Set(["failed", "dead", "lose", "loss"]);

function sessionStatusKey(input: unknown): string {
  return scalarText(input).toLowerCase();
}

/**
 * 切换"故事设定"里的原始状态快照展开状态。
 */
function toggleStatePreview(): void {
  statePreviewExpanded.value = !statePreviewExpanded.value;
}

/**
 * 切换"当前章节事件"里兜底原始事件窗口文本的展开状态。
 */
function toggleRuntimeEventWindowPreview(): void {
  runtimeEventWindowExpanded.value = !runtimeEventWindowExpanded.value;
}

function isRuntimeRetryMessage(message: MessageItem | null | undefined): message is MessageItem & { meta: RuntimeRetryMessageMeta } {
  if (!message || message.eventType !== "on_runtime_retry_error") return false;
  const meta = asMiniRecord(message.meta);
  return meta.kind === "runtime_retry" && typeof meta.token === "string";
}

function isStreamingRuntimeMessage(message: MessageItem | null | undefined): boolean {
  if (!message) return false;
  const meta = asMiniRecord(message.meta);
  return meta.kind === "runtime_stream" && meta.streaming === true;
}

function showRuntimeMessageLoading(message: MessageItem | null | undefined): boolean {
  return !!message && isStreamingRuntimeMessage(message) && !messageDisplayContent(message);
}

function runtimeMessageLoadingText(message: MessageItem | null | undefined): string {
  if (!message || !isStreamingRuntimeMessage(message) || messageDisplayContent(message)) {
    return "";
  }
  const speaker = messageTitle(message);
  const status = runtimeMessageStatus(message);
  if (["orchestrated", "auto_advancing", "waiting_next"].includes(status)) {
    return `${speaker} 正在准备下一句...`;
  }
  if (["streaming", "revealing", "voicing"].includes(status)) {
    return `${speaker} 正在生成台词...`;
  }
  return `${speaker} 正在生成内容...`;
}

/**
 * 判断是否应该在加载状态下显示重试按钮（用户可能卡住了）。
 * 条件：消息正在加载中，且不是玩家消息
 */
function showRuntimeRetryButton(message: MessageItem | null | undefined): boolean {
  if (!message) return false;
  // 只对系统消息（旁白/NPC）显示重试按钮
  const roleType = String(message.roleType || "").trim().toLowerCase();
  if (roleType === "player") return false;
  // 消息正在加载中
  return showRuntimeMessageLoading(message);
}

function runtimeStreamSentences(message: MessageItem | null | undefined): string[] {
  if (!message) return [];
  const meta = asMiniRecord(message.meta);
  return asMiniArray(meta.sentences).map((item) => scalarText(item)).filter(Boolean);
}

function messageDisplayContent(message: MessageItem | null | undefined): string {
  if (!message) return "";
  const content = scalarText(message.content);
  // 如果正在为这条消息打字，返回打字机显示的文本。
  // useToonflowStore 里启动 typewriter 时使用的是 String(message.id)，
  // ScenePlay 的 UI key 则包含 session/createTime/roleType，所以这里兼容两种 key。
  const typingKey = typewriterMessageId.value;
  if (isTyping.value && (typingKey === messageUiKey(message) || typingKey === String(message.id))) {
    return typewriterDisplayText.value;
  }
  if (content) return content;
  return runtimeStreamSentences(message).join("");
}

/**
 * 检查消息是否正在打字
 */
function isMessageTyping(message: MessageItem | null | undefined): boolean {
  if (!message) return false;
  const typingKey = typewriterMessageId.value;
  return isTyping.value && (typingKey === messageUiKey(message) || typingKey === String(message.id));
}

function runtimeMessageStatus(message: MessageItem | null | undefined): string {
  if (!message) return "";
  const meta = asMiniRecord(message.meta);
  return scalarText(meta.status);
}

function isLocalPendingPlayerMessage(message: MessageItem | null | undefined): boolean {
  if (!message || String(message.roleType || "").trim() !== "player") return false;
  const meta = asMiniRecord(message.meta);
  const status = runtimeMessageStatus(message);
  return meta.kind === "runtime_stream" && Number(message.id || 0) < 0 && ["sending", "error"].includes(status);
}

function isLocalFailedPlayerMessage(message: MessageItem | null | undefined): boolean {
  return isLocalPendingPlayerMessage(message) && runtimeMessageStatus(message) === "error";
}

function playerMessagePendingText(message: MessageItem | null | undefined): string {
  if (!isLocalPendingPlayerMessage(message)) return "";
  return isLocalFailedPlayerMessage(message) ? "发送失败" : "处理中...";
}

function runtimeRetryLabel(message: MessageItem | null | undefined): string {
  if (!isRuntimeRetryMessage(message)) return "重试";
  const label = scalarText(message.meta.retryLabel);
  return label || "重试";
}

function conversationMessages(): MessageItem[] {
  return messages.value.filter((message) => !isRuntimeRetryMessage(message));
}

function readRuntimeChatTraceRows(): RuntimeChatTraceRow[] {
  if (typeof window === "undefined") return [];
  try {
    const raw = window.localStorage.getItem(RUNTIME_CHAT_STORAGE_KEY) || "[]";
    const parsed = JSON.parse(raw);
    if (!Array.isArray(parsed)) return [];
    const rows = parsed
      .map((item) => asMiniRecord(item))
      .map((item) => {
        const currentStatus = scalarText(item.currentStatus);
        return {
          conversationId: scalarText(item.conversationId),
          messageId: Number(item.messageId || 0),
          lineIndex: Number(item.lineIndex || 0),
          currentRole: scalarText(item.currentRole),
          currentRoleType: scalarText(item.currentRoleType),
          currentStatus,
          // 禁止把旧缓存里的"下一位是谁"回放到 UI。
          nextRole: "",
          nextRoleType: "",
          updateTime: Number(item.updateTime || 0),
        };
      })
      .filter((item) => item.conversationId);
    const latestByConversation = new Map<string, RuntimeChatTraceRow>();
    rows.forEach((item) => {
      const previous = latestByConversation.get(item.conversationId);
      if (!previous || item.updateTime >= previous.updateTime) {
        latestByConversation.set(item.conversationId, item);
      }
    });
    const normalized = Array.from(latestByConversation.values()).sort((left, right) => left.updateTime - right.updateTime);
    if (normalized.length !== rows.length) {
      window.localStorage.setItem(RUNTIME_CHAT_STORAGE_KEY, JSON.stringify(normalized));
    }
    return normalized;
  } catch {
    return [];
  }
}

function shortRuntimeConversationId(input: string): string {
  const text = scalarText(input);
  if (text.length <= 12) return text || "-";
  return `${text.slice(0, 10)}…`;
}

function currentRuntimeConversationId(): string {
  const runtimeState = store.state.debugMode
    ? asMiniRecord(store.state.debugRuntimeState)
    : asMiniRecord(session.value?.state || session.value?.latestSnapshot?.state || {});
  const debugRuntimeKey = scalarText(runtimeState.debugRuntimeKey);
  if (debugRuntimeKey) return debugRuntimeKey;
  const sessionId = scalarText(store.state.currentSessionId);
  if (sessionId) return `session:${sessionId}`;
  return `world:${store.state.worldId || 0}:chapter:${store.state.debugChapterId || 0}`;
}

function stringifyMiniStateValue(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (Array.isArray(input)) {
    return input.map((item) => stringifyMiniStateValue(item)).filter(Boolean).join("、");
  }
  if (typeof input === "object") {
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }
  return String(input);
}

// sanitizeSpeechText, normalizePlayableSpeechText, speakableUnitCount, isDeterministicRuntimeVoiceError,
// setLimitedCacheValue 已移至 orchestrationVoiceFlow.ts

function normalizeChapterTitleLabel(input: unknown, sort?: unknown): string {
  const raw = scalarText(input);
  if (raw && !/^章节\s*\d{10,}$/u.test(raw)) return raw;
  const chapterSort = Number(sort || 0);
  if (Number.isFinite(chapterSort) && chapterSort > 0) {
    return `第 ${chapterSort} 章`;
  }
  return raw || "当前章节";
}

function extractOpeningContentParts(input: unknown): { role: string; line: string; body: string } | null {
  const text = String(input || "").trim();
  if (!text) return null;
  const match = text.match(/^开场白(?:\[(.+?)\]|([^\[\]:：\r\n]+))\s*[:：]\s*([^\r\n]*)(?:\r?\n)*/);
  if (!match) return null;
  return {
    role: String(match[1] || match[2] || "").trim(),
    line: String(match[3] || "").trim(),
    body: text.slice(match[0].length).replace(/^\s*[\r\n]+/, ""),
  };
}
function stripLeadingOpeningBlocks(input: unknown): string {
  let text = String(input || "").trim();
  if (!text) return "";
  for (let i = 0; i < 8; i += 1) {
    const extracted = extractOpeningContentParts(text);
    if (!extracted) break;
    text = extracted.body.replace(/^\s*[\r\n]+/, "");
  }
  return text;
}
const chapterBackgroundPath = computed(() =>
  store.resolveMediaPath(
    currentChapter.value?.backgroundPath || store.state.chapterBackground || currentWorld.value?.settings?.coverBgPath || currentWorld.value?.settings?.coverPath || "",
  ),
);
const chapterEntryText = computed(() => formatConditionText(currentChapter.value?.entryCondition));

function resolveVisibleChapterGoalText(): string {
  const configuredGoal = (formatConditionText(currentChapter.value?.completionCondition) || store.state.chapterCondition).trim();
  if (configuredGoal) return configuredGoal;
  // 底部目标只展示章节结束条件；事件目标统一放到编排信息面板。
  return "";
}

const chapterCompletionText = computed(() => {
  if (currentChapter.value?.showCompletionCondition === false) return "对用户隐藏";
  return resolveVisibleChapterGoalText() || "自由剧情";
});
// 底部目标 chip 只展示章节结束条件，避免把当前事件摘要和结束条件混在一起。
const chapterObjectiveText = computed(() => {
  // 结束条件为空时仍要展示稳定目标，避免底部目标 chip 直接消失。
  return resolveVisibleChapterGoalText() || "自由剧情";
});
const chapterObjectivePreview = computed(() => {
  // 章节作者标记"完成条件对用户不可见"时，底部目标 chip 改为星号占位
  // 避免泄漏隐藏结束条件，也避免 chip 因为空文字消失
  if (currentChapter.value?.showCompletionCondition === false) return "*****";
  const normalized = chapterObjectiveText.value.replace(/\s+/g, " ").trim();
  if (!normalized) return "";
  return normalized.length > 20 ? `${normalized.slice(0, 20)}...` : normalized;
});
// 编排信息面板单独展示当前事件目标，优先使用当前事件摘要；没有时才回退到章节结束条件。
const currentEventTargetText = computed(() => {
  const currentEventSummary = scalarText(currentEventDigest.value?.eventSummary);
  if (currentEventSummary && currentEventSummary !== "当前事件摘要待生成") {
    return currentEventSummary;
  }
  const nextSummary = eventDigestWindowItems.value.map((item) => scalarText(item.eventSummary)).find(Boolean);
  if (nextSummary && nextSummary !== "当前事件摘要待生成") {
    return nextSummary;
  }
  return chapterObjectiveText.value;
});
const chapterStatusItems = computed(() => [
  { label: "章节状态", value: currentChapter.value?.status || "draft" },
  { label: "完成条件", value: currentChapter.value?.showCompletionCondition === false ? "隐藏" : "可见" },
  { label: "游玩模式", value: store.state.debugMode ? "调试缓存" : "正式会话" },
  { label: "章节序号", value: currentChapter.value?.sort != null ? String(currentChapter.value.sort) : "1" },
]);
const chapterConditionHint = computed(() => {
  if (!currentChapter.value) return "当前没有章节，无法判定进入或结束条件。";
  const entry = chapterEntryText.value || "无";
  const completion = currentChapter.value?.showCompletionCondition === false ? "已对用户隐藏" : (chapterCompletionText.value || "无");
  const modeHint = store.state.debugMode
    ? "当前处于调试缓存，发送消息后会按完成条件自动切章，未保存内容也会参与判定。"
    : "正式会话会由服务端决定章节推进，本地仅展示当前章节状态。";
  return `进入条件：${entry}\n完成条件：${completion}\n${modeHint}`;
});
const chapterOpeningDisplay = computed(() => {
  const openingRole = currentChapter.value?.openingRole || store.state.chapterOpeningRole || "旁白";
  const openingLine = currentChapter.value?.openingText || store.state.chapterOpeningLine || "";
  if (!openingLine) return "无";
  return `${openingRole}：${openingLine}`;
});
const chapterContentText = computed(() => {
  const openingRole = currentChapter.value?.openingRole || store.state.chapterOpeningRole || "旁白";
  const openingLine = currentChapter.value?.openingText || store.state.chapterOpeningLine || "";
  const raw = currentChapter.value?.content || store.state.chapterContent || "";
  const firstPass = stripLeadingOpeningBlocks(raw);
  if (!openingLine) return firstPass || "暂无章节内容";
  const extracted = extractOpeningContentParts(raw);
  if (!extracted) return firstPass || "暂无章节内容";
  const roleMatches = !openingRole || !extracted.role || extracted.role === openingRole;
  const lineMatches = !openingLine || !extracted.line || extracted.line === openingLine;
  return (roleMatches && lineMatches ? stripLeadingOpeningBlocks(extracted.body) : firstPass) || "暂无章节内容";
});
const runtimeState = computed<Record<string, unknown>>(() => {
  if (store.state.debugMode) return asMiniRecord(store.state.debugRuntimeState);
  return asMiniRecord(session.value?.state || session.value?.latestSnapshot?.state || {});
});
const runtimeEventViewRecord = computed(() =>
  store.state.debugMode
    ? asMiniRecord(store.state.debugRuntimeState)
    : asMiniRecord(session.value),
);
const currentEventDigest = computed<RuntimeEventDigestItem | null>(() =>
  normalizeRuntimeEventDigest(runtimeEventViewRecord.value.currentEventDigest || runtimeState.value.currentEventDigest),
);
const eventDigestWindowItems = computed<RuntimeEventDigestItem[]>(() => {
  const source = asMiniArray(runtimeEventViewRecord.value.eventDigestWindow || runtimeState.value.eventDigestWindow);
  return source
    .map((item) => normalizeRuntimeEventDigest(item))
    .filter((item): item is RuntimeEventDigestItem => Boolean(item));
});
const runtimeEventWindowText = computed(() =>
  scalarText(runtimeEventViewRecord.value.eventDigestWindowText || runtimeState.value.eventDigestWindowText),
);

// Stage 进度列表（用于 UI 显示事件链进度）
const allEventStageProgress = computed(() => {
  // 调试模式：从 debugRuntimeState 读取
  if (store.state.debugMode) {
    const fromDebug = (store.state.debugRuntimeState as any)?.allEventStageProgress;
    WebDebugLogUtil.log("[ScenePlay][debug] allEventStageProgress from debugRuntimeState:", fromDebug);
    return (fromDebug || []) as StageProgress[];
  }
  // 正式模式：从 sessionDetail 读取
  const fromSession = (session.value as any)?.allEventStageProgress;
  WebDebugLogUtil.log("[ScenePlay][session] allEventStageProgress:", fromSession, "session keys:", Object.keys(session.value || {}));
  if (fromSession) return fromSession as StageProgress[];
  return [] as StageProgress[];
});

// 当前 stage 进度（用于 UI 显示当前 phase 的 stage 进度）
const currentStageProgress = computed(() => {
  const progress = runtimeChapterProgressRecord.value;
  const currentPhaseId = scalarText(progress.phaseId);
  return allEventStageProgress.value.find(p => p.phaseId === currentPhaseId) || null;
});

// 当前 phase 的 stage 进度（用于内嵌到事件项显示）
const currentPhaseStageProgress = computed(() => currentStageProgress.value);

// Stage 进度状态标签
const stageStatusLabel = (status: StageProgressStatus): string => {
  switch (status) {
    case "s": return "完成";
    case "i": return "进行中";
    case "f": return "失败";
    default: return "未开始";
  }
};

const debugOrchestratorRuntime = computed<OrchestratorRuntimeMeta | null>(() =>
  store.state.debugMode ? normalizeOrchestratorRuntime(store.state.debugLatestPlan?.orchestratorRuntime) : null,
);
const debugOrchestratorRuntimeText = computed(() => {
  const runtime = debugOrchestratorRuntime.value;
  const planSource = scalarText(store.state.debugLatestPlan?.planSource);
  const planSourceLabel = planSource === "opening_preset"
    ? "开场白预设"
    : planSource === "ai_orchestrator"
      ? "正式编排"
      : planSource === "rule_orchestrator"
        ? "规则编排"
        : planSource === "fallback_orchestrator"
          ? "兜底编排"
          : planSource === "preset"
            ? "预设流程"
            : "";
  if (!runtime && !planSourceLabel) return "";
  const modeLabel = runtime?.payloadMode === "advanced" ? "高级版" : "精简版";
  const modeSourceLabel = runtime?.payloadModeSource === "explicit" ? "显式" : "推断";
  const modelLabel = runtime ? [runtime.manufacturer, runtime.model].filter(Boolean).join(" / ") : "";
  const reasoningLabel = runtime?.reasoningEffort || "未指定";
  return [
    planSourceLabel ? `流程：${planSourceLabel}` : "",
    runtime ? `编排运行：${modeLabel}（${modeSourceLabel}）` : "",
    runtime ? `推理强度：${reasoningLabel}` : "",
    modelLabel,
  ].filter(Boolean).join(" · ");
});
// 定义类型（根据你实际字段调整）
interface StageItem {
  label?: string
  // 其他字段...
}
const chapterOutlineEventItems = computed<RuntimeEventDigestItem[]>(() => {
  const outline = asMiniRecord(currentChapter.value?.runtimeOutline);
  const phases = asMiniArray<Record<string, unknown>>(outline.phases);
  const fixedEvents = asMiniArray<Record<string, unknown>>(outline.fixedEvents);
  const completionBranches = splitCompletionConditionText(currentChapter.value?.completionCondition);
  const syntheticFixedEvents = fixedEvents.length
    ? []
    : [completionBranches.successText, completionBranches.failureText]
      .filter(Boolean)
      .map((label, index) => ({
        id: `synthetic_fixed_event_${index + 1}`,
        label,
      }));
  const allFixedEvents = fixedEvents.length ? fixedEvents : syntheticFixedEvents;
  if (!phases.length && !allFixedEvents.length) return [];
  const progress = runtimeChapterProgressRecord.value;
  const currentPhaseId = scalarText(progress.phaseId);
  const currentEventStatus = scalarText(progress.eventStatus) || "idle";
  const currentEventKind = scalarText(progress.eventKind) || scalarText(currentEventDigest.value?.eventKind);
  const currentEventFlowType = scalarText(currentEventDigest.value?.eventFlowType);
  const currentEventSummary = scalarText(currentEventDigest.value?.eventSummary);
  const completedEvents = new Set(
    asMiniArray(progress.completedEvents).map((item) => scalarText(item)).filter(Boolean),
  );
  const items: RuntimeEventDigestItem[] = [];

  phases.forEach((phase, phaseIdx) => {
    const phaseId = scalarText(phase.id);
    const phaseKind = scalarText(phase.kind) || "scene";
    const eventIndex = items.length + 1;

    // 生成带状态的 summary
    const stages : StageItem[] =asMiniArray(phase.stages);
    const currentStageIndex = Number(progress.stageIndex) || 0;
    let eventSummary: string;

    if (stages.length > 0) {
      // 根据 stage 状态生成 summary
      const isPhaseCompleted = phaseId && completedEvents.has(`phase:${phaseId}`);
      const isCurrentPhase = phaseId && currentPhaseId && phaseId === currentPhaseId;

      const stageParts = stages.map((stage, stageIdx) => {
        const stageLabel = scalarText(stage.label) || `阶段${stageIdx + 1}`;
        let status = "";
        if (isPhaseCompleted) {
          status = "s";
        } else if (isCurrentPhase) {
          if (stageIdx < currentStageIndex) {
            status = "s";
          } else if (stageIdx === currentStageIndex) {
            status = (currentEventStatus === "waiting_input" || currentEventStatus === "active") ? "i" : "s";
          } else {
            status = "";
          }
        } else {
          // 非当前 phase：根据 phaseIndex 判断
          const currentPhaseIndex = phases.findIndex((item) => scalarText(item.id) === currentPhaseId);
          if (currentPhaseIndex >= 0 && phaseIdx < currentPhaseIndex) {
            status = "s";
          } else {
            status = "";
          }
        }
        return `[${status}]${stageLabel}`;
      });
      eventSummary = stageParts.join(" → ");
    } else {
      eventSummary = scalarText(phase.targetSummary) || scalarText(phase.label) || `事件 ${eventIndex}`;
    }

    let eventStatus = "idle";
    if (phaseId && completedEvents.has(`phase:${phaseId}`)) {
      eventStatus = "completed";
    } else if (phaseId && currentPhaseId && phaseId === currentPhaseId) {
      eventStatus = currentEventStatus || "active";
    } else if (currentEventKind && currentEventKind !== "opening" && phaseId && currentPhaseId && phaseId !== currentPhaseId) {
      const currentPhaseIndex = phases.findIndex((item) => scalarText(item.id) === currentPhaseId);
      const phaseIndex = phases.findIndex((item) => scalarText(item.id) === phaseId);
      if (currentPhaseIndex >= 0 && phaseIndex >= 0 && phaseIndex < currentPhaseIndex) {
        eventStatus = "completed";
      }
    } else if (!currentPhaseId && currentEventKind === phaseKind && currentEventSummary && currentEventSummary === eventSummary) {
      eventStatus = currentEventStatus || "active";
    } else if (!currentPhaseId && currentEventKind && currentEventKind !== "opening" && items.length > 0) {
      // 自由章节动态事件模式下，根据 eventIndex 判断 phase 是否已完成
      // eventIndex 从 1 开始，phaseIndex 从 0 开始
      // 如果当前 phase 的索引小于当前事件索引 - 1，说明该 phase 的事件已结束
      const currentEventIndex = Number(progress.eventIndex) || 0;
      if (phaseIdx < currentEventIndex - 1) {
        eventStatus = "completed";
      }
    }
    items.push({
      eventIndex,
      eventKind: phaseKind,
      eventFlowType: "chapter_content",
      eventSummary,
      eventFacts: [],
      eventStatus,
      summarySource: "outline",
      memorySummary: "",
      memoryFacts: [],
      updateTime: 0,
      allowedRoles: asMiniArray(phase.allowedSpeakers).map((item) => scalarText(item)).filter(Boolean),
      userNodeId: scalarText(phase.userNodeId),
    });
  });

  if (allFixedEvents.length) {
    const anyCompleted = allFixedEvents.some((event) => {
      const eventId = scalarText(event.id);
      return eventId && completedEvents.has(eventId);
    });
    let eventStatus = "idle";
    if (currentEventFlowType === "chapter_ending_check" || currentEventKind === "fixed" || currentEventKind === "ending") {
      eventStatus = currentEventStatus || "waiting_input";
    } else if (anyCompleted) {
      eventStatus = "completed";
    }
    items.push({
      eventIndex: items.length + 1,
      eventKind: "fixed",
      eventFlowType: "chapter_ending_check",
      eventSummary: buildEndingOutlineSummary({
        completionCondition: currentChapter.value?.completionCondition,
        fixedEvents: allFixedEvents,
      }),
      eventFacts: buildEndingOutlineFacts(allFixedEvents),
      eventStatus,
      summarySource: "outline",
      memorySummary: "",
      memoryFacts: [],
      updateTime: 0,
      allowedRoles: [],
      userNodeId: "",
    });
  }

  return items;
});
const visibleEventItems = computed<RuntimeEventDigestItem[]>(() => {
  const runtimeItems = eventDigestWindowItems.value.filter((item) => isChapterEventItem(item));
  const outlineItems = chapterOutlineEventItems.value;
  const runtimeLooksReady = runtimeItems.length > 1
    || runtimeItems.some((item) => scalarText(item.eventSummary))
    || runtimeItems.some((item) => (item.eventFacts || []).length > 0);
  if (!outlineItems.length) return runtimeItems;
  if (outlineItems.length > runtimeItems.length) return outlineItems;
  return runtimeLooksReady ? runtimeItems : outlineItems;
});
function normalizeRoleParameterCard(input: unknown): RoleParameterCard | null {
  const raw = asMiniRecord(input);
  if (!Object.keys(raw).length) return null;
  const ageText = scalarText(raw.age);
  const ageValue = ageText && /^\d+$/.test(ageText) ? Number(ageText) : null;
  const levelText = scalarText(raw.level);
  const role_key_information = scalarText(raw.role_key_information);
  const levelValue = levelText && /^\d+$/.test(levelText) ? Number(levelText) : null;
  const expValue = Number(raw.exp);
  const nextLevelExpValue = Number(raw.next_level_exp ?? raw.nextLevelExp);
  const hpValue = Number(raw.hp);
  const mpValue = Number(raw.mp);
  const moneyValue = Number(raw.money);
  const card: RoleParameterCard = {
    name: scalarText(raw.name),
    raw_setting: scalarText(raw.raw_setting || raw.rawSetting),
    gender: scalarText(raw.gender),
    age: ageValue != null && Number.isFinite(ageValue) ? ageValue : null,
    level: levelValue != null && Number.isFinite(levelValue) ? levelValue : 1,
    // 参数卡里的经验值字段来自运行时 JSON，不在这里显式解析的话，
    // 详情面板就会把已有数字误判成"未设定"。
    exp: Number.isFinite(expValue) ? expValue : 0,
    role_key_information: scalarText(raw.role_key_information),
    next_level_exp: Number.isFinite(nextLevelExpValue) ? nextLevelExpValue : 100,
    level_desc: scalarText(raw.level_desc || raw.levelDesc) || "初入此界",
    personality: scalarText(raw.personality),
    appearance: scalarText(raw.appearance),
    voice: scalarText(raw.voice),
    skills: asMiniArray(raw.skills).map((item) => scalarText(item)).filter(Boolean),
    items: asMiniArray(raw.items).map((item) => scalarText(item)).filter(Boolean),
    equipment: asMiniArray(raw.equipment).map((item) => scalarText(item)).filter(Boolean),
    hp: Number.isFinite(hpValue) ? hpValue : 100,
    mp: Number.isFinite(mpValue) ? mpValue : 0,
    money: Number.isFinite(moneyValue) ? moneyValue : 0,
    other: asMiniArray(raw.other).map((item) => scalarText(item)).filter(Boolean),
  };
  return Object.values(card).some((value) => Array.isArray(value) ? value.length > 0 : value !== "" && value != null)
    ? card
    : null;
}

function normalizeRuntimeMixVoices(input: unknown): VoiceMixItem[] {
  return asMiniArray<Record<string, unknown>>(input)
    .map((item) => ({
      voiceId: scalarText(item.voiceId),
      weight: Number(item.weight || 0.7),
    }))
    .filter((item) => item.voiceId);
}

function runtimeRoleSnapshot(roleType: "player" | "narrator"): StoryRole | null {
  const raw = asMiniRecord(runtimeState.value[roleType]);
  if (!Object.keys(raw).length) return null;
  const snapshot: StoryRole = {
    id: scalarText(raw.id) || roleType,
    roleType: scalarText(raw.roleType) || roleType,
    name: scalarText(raw.name) || (roleType === "player" ? "用户" : "旁白"),
    avatarPath: scalarText(raw.avatarPath),
    avatarBgPath: scalarText(raw.avatarBgPath),
    description: scalarText(raw.description),
    voice: scalarText(raw.voice),
    voiceMode: scalarText(raw.voiceMode),
    voicePresetId: scalarText(raw.voicePresetId),
    voiceReferenceAudioPath: scalarText(raw.voiceReferenceAudioPath),
    voiceReferenceAudioName: scalarText(raw.voiceReferenceAudioName),
    voiceReferenceText: scalarText(raw.voiceReferenceText),
    voicePromptText: scalarText(raw.voicePromptText),
    voiceMixVoices: normalizeRuntimeMixVoices(raw.voiceMixVoices),
    sample: scalarText(raw.sample),
    parameterCardJson: normalizeRoleParameterCard(raw.parameterCardJson),
  };
  return snapshot;
}

function runtimeNpcSnapshot(baseRole: StoryRole): StoryRole | null {
  const npcBag = asMiniRecord(runtimeState.value.npcs);
  if (!Object.keys(npcBag).length) return null;
  const baseId = scalarText(baseRole.id);
  const baseName = scalarText(baseRole.name);
  const raw = Object.values(npcBag)
    .map((item) => asMiniRecord(item))
    .find((item) => {
      const itemId = scalarText(item.id);
      const itemName = scalarText(item.name);
      return (baseId && itemId && itemId === baseId) || (baseName && itemName && itemName === baseName);
    });
  if (!raw || !Object.keys(raw).length) return null;
  const snapshot: StoryRole = {
    id: scalarText(raw.id) || baseRole.id,
    roleType: scalarText(raw.roleType) || baseRole.roleType || "npc",
    name: scalarText(raw.name) || baseRole.name,
    avatarPath: scalarText(raw.avatarPath) || baseRole.avatarPath,
    avatarBgPath: scalarText(raw.avatarBgPath) || baseRole.avatarBgPath,
    avatarFirstFramePath: scalarText(raw.avatarFirstFramePath) || baseRole.avatarFirstFramePath,
    avatarDurationMs: Number(raw.avatarDurationMs ?? baseRole.avatarDurationMs ?? 0),
    description: scalarText(raw.description),
    voice: scalarText(raw.voice),
    voiceMode: scalarText(raw.voiceMode),
    voicePresetId: scalarText(raw.voicePresetId),
    voiceReferenceAudioPath: scalarText(raw.voiceReferenceAudioPath),
    voiceReferenceAudioName: scalarText(raw.voiceReferenceAudioName),
    voiceReferenceText: scalarText(raw.voiceReferenceText),
    voicePromptText: scalarText(raw.voicePromptText),
    voiceMixVoices: normalizeRuntimeMixVoices(raw.voiceMixVoices),
    sample: scalarText(raw.sample),
    parameterCardJson: normalizeRoleParameterCard(raw.parameterCardJson),
  };
  return snapshot;
}

function mergeRoleSnapshot(base: StoryRole, runtime: StoryRole | null): StoryRole {
  if (!runtime) return base;
  return {
    ...base,
    ...runtime,
    id: runtime.id || base.id,
    roleType: runtime.roleType || base.roleType,
    name: runtime.name || base.name,
    avatarPath: runtime.avatarPath || base.avatarPath,
    avatarBgPath: runtime.avatarBgPath || base.avatarBgPath,
    avatarFirstFramePath: runtime.avatarFirstFramePath || base.avatarFirstFramePath,
    avatarDurationMs: runtime.avatarDurationMs ?? base.avatarDurationMs,
    description: runtime.description || base.description,
    voice: runtime.voice || base.voice,
    voiceMode: runtime.voiceMode || base.voiceMode,
    voicePresetId: runtime.voicePresetId || base.voicePresetId,
    voiceReferenceAudioPath: runtime.voiceReferenceAudioPath || base.voiceReferenceAudioPath,
    voiceReferenceAudioName: runtime.voiceReferenceAudioName || base.voiceReferenceAudioName,
    voiceReferenceText: runtime.voiceReferenceText || base.voiceReferenceText,
    voicePromptText: runtime.voicePromptText || base.voicePromptText,
    voiceMixVoices: runtime.voiceMixVoices?.length ? runtime.voiceMixVoices : (base.voiceMixVoices || []),
    sample: runtime.sample || base.sample,
    parameterCardJson: runtime.parameterCardJson ?? base.parameterCardJson ?? null,
  };
}

const roleCards = computed(() => {
  const seen = new Set<string>();
  const list: StoryRole[] = [];
  const pushRole = (role?: StoryRole | null) => {
    if (!role || !role.name) return;
    const key = role.id || `${role.roleType}:${role.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    list.push(role);
  };
  if (store.state.debugMode && !currentWorld.value) {
    pushRole({
      id: "player",
      roleType: "player",
      name: store.state.playerName || "用户",
      description: store.state.playerDesc,
      voice: store.state.playerVoice,
      voiceMode: store.state.playerVoiceMode,
      voicePresetId: store.state.playerVoicePresetId,
      voiceReferenceAudioPath: store.state.playerVoiceReferenceAudioPath,
      voiceReferenceAudioName: store.state.playerVoiceReferenceAudioName,
      voiceReferenceText: store.state.playerVoiceReferenceText,
      voicePromptText: store.state.playerVoicePromptText,
      voiceMixVoices: store.state.playerVoiceMixVoices,
      avatarPath: store.state.userAvatarPath,
      avatarBgPath: store.state.userAvatarBgPath,
      avatarFirstFramePath: store.state.userAvatarFirstFramePath,
      avatarDurationMs: store.state.userAvatarDurationMs,
      sample: "",
      parameterCardJson: null,
    } as StoryRole);
    pushRole({
      id: "narrator",
      roleType: "narrator",
      name: store.state.narratorName || "旁白",
      description: "",
      voice: store.state.narratorVoice,
      voiceMode: store.state.narratorVoiceMode,
      voicePresetId: store.state.narratorVoicePresetId,
      voiceReferenceAudioPath: store.state.narratorVoiceReferenceAudioPath,
      voiceReferenceAudioName: store.state.narratorVoiceReferenceAudioName,
      voiceReferenceText: store.state.narratorVoiceReferenceText,
      voicePromptText: store.state.narratorVoicePromptText,
      voiceMixVoices: store.state.narratorVoiceMixVoices,
      avatarPath: "",
      avatarBgPath: "",
      sample: "",
      parameterCardJson: null,
    } as StoryRole);
    (store.state.npcRoles || []).forEach((role) => pushRole(role));
  } else {
    const world = currentWorld.value;
    pushRole(world?.playerRole || null);
    pushRole(world?.narratorRole || null);
    (world?.settings?.roles || []).forEach((role) => pushRole(role));
  }
  const runtimePlayer = runtimeRoleSnapshot("player");
  const runtimeNarrator = runtimeRoleSnapshot("narrator");
  return list.map((role) => {
    if (role.roleType === "player") {
      return mergeRoleSnapshot(role, runtimePlayer);
    }
    if (role.roleType === "narrator") {
      return mergeRoleSnapshot(role, runtimeNarrator);
    }
    return mergeRoleSnapshot(role, runtimeNpcSnapshot(role));
  });
});
// 调试：追踪 roleCards 是否拿到 avatarFirstFramePath
watch(
  () => roleCards.value,
  (cards) => {
    cards.forEach((r) => {
      WebDebugLogUtil.log(WEBP_LOG_TAGS.render, "roleCard", {
        id: r.id,
        name: r.name,
        avatarPath: r.avatarPath || "",
        avatarFirstFramePath: r.avatarFirstFramePath || "",
        avatarDurationMs: r.avatarDurationMs ?? 0,
      });
    });
  },
  { immediate: true, deep: true }
);
const runtimeTurnState = computed(() => asMiniRecord(runtimeState.value.turnState));
// 正式会话优先认 store 里的 awaitUser 本地兜底态，
// 避免 orchestration 已经交还用户输入，但 storyInfo 旧 turnState 还没追上时短暂锁住输入框。
const canPlayerSpeak = computed(() => store.sessionCanPlayerSpeak());
// "继续编排"按钮显示条件：检测到停摆 或 编排异常 且 用户尚未点击过（或点击时间早于停摆检测时间）
const shouldShowContinueNarrative = computed(() => {
  const { sessionLastStallDetectedAt, sessionContinueNarrativeClickedAt, sessionOrchestrationException } = store.state;
  return (sessionLastStallDetectedAt > 0 && sessionContinueNarrativeClickedAt < sessionLastStallDetectedAt) || sessionOrchestrationException;
});
const playSessionStatus = computed(() => scalarText(session.value?.status));
const expectedSpeaker = computed(() => scalarText(runtimeTurnState.value.expectedRole) || "当前角色");
const activeMiniGame = computed(() => {
  const root = asMiniRecord(runtimeState.value.miniGame);
  const sessionState = asMiniRecord(root.session);
  const ui = asMiniRecord(root.ui);
  const status = scalarText(sessionState.status);
  const gameType = scalarText(sessionState.gameType || sessionState.game_type);
  const uiStateItems = asMiniArray<Record<string, unknown>>(ui.state_items);
  const visibleStatuses = new Set(["preparing", "active", "settling", "suspended"]);
  const pendingExit = Boolean(sessionState.pending_exit);
  if (!gameType) return null;
  if (!visibleStatuses.has(status) && !pendingExit) return null;
  return {
    gameType,
    displayName: scalarText(asMiniRecord(root.rulebook).displayName) || gameType,
    status,
    phase: miniGamePhaseLabel(gameType, scalarText(sessionState.phase), scalarText(ui.phase_label)),
    round: Number(sessionState.round || 0),
    publicState: asMiniRecord(sessionState.public_state),
    ruleSummary: scalarText(ui.rule_summary),
    narration: scalarText(ui.narration),
    pendingExit,
    stateItems: miniGameStateItems(gameType, asMiniRecord(sessionState.public_state), uiStateItems),
    acceptsTextInput: Boolean(ui.accepts_text_input)
      || ((status !== "finished" && status !== "aborted") && ["research_skill", "alchemy", "upgrade_equipment", "battle"].includes(gameType)),
    inputHint: scalarText(ui.input_hint),
  };
});
const latestConversationMessage = computed(() => {
  const list = conversationMessages();
  return list.length ? list[list.length - 1] : null;
});
const currentRuntimeInputStatus = computed(() => {
  if (store.state.sessionOpening) return "session_opening";
  if (store.state.sessionOpenError) return "session_error";
  const latestStatus = runtimeMessageStatus(latestConversationMessage.value);
  if (latestStatus === "waiting_player" && canPlayerSpeak.value) return "waiting_player";
  if (latestStatus === "waiting_next" && !canPlayerSpeak.value) return "waiting_next";
  if (store.state.sendPending || store.state.runtimeProcessingPending) return "sending";
  if (activeMiniGame.value) return "waiting_player";
  if (latestStatus === "sending") return "sending";
  if (canPlayerSpeak.value && latestStatus === "auto_advancing") {
    return "waiting_player";
  }
  if (latestStatus === "orchestrated") {
    return canPlayerSpeak.value ? "waiting_player" : "waiting_next";
  }
  if (
    canPlayerSpeak.value
    && latestStatus
    && !["streaming", "generated", "revealing", "voicing", "auto_advancing", "sending", "orchestrated"].includes(latestStatus)
  ) {
    return "waiting_player";
  }
  if (latestStatus) return latestStatus;
  return canPlayerSpeak.value ? "waiting_player" : "waiting_next";
});
const canPlayerInput = computed(() => {
  if (store.state.sessionOpening) return false;
  if (store.state.sessionOpenError) return false;
  if (activeMiniGame.value) return true;
  if (canPlayerSpeak.value && currentRuntimeInputStatus.value === "waiting_player") return true;
  if (store.state.sendPending || store.state.runtimeProcessingPending) return false;
  if (sessionRuntimeStageText.value) return false;
  return canPlayerSpeak.value && currentRuntimeInputStatus.value === "waiting_player";
});
const processingDots = computed(() => ".".repeat((pendingDotTick.value % 3) + 1));
const sessionOpeningStageText = computed(() => scalarText((store.state as Record<string, unknown>).sessionOpeningStage) || "正在进入故事...");
const sessionOpenErrorText = computed(() => scalarText((store.state as Record<string, unknown>).sessionOpenError) || "");
const playOpenOverlayVisible = computed(() => (
  !store.state.debugMode
  && !store.state.messages.length
  && (store.state.sessionOpening || Boolean(sessionOpenErrorText.value))
));
const playOpenOverlayTitle = computed(() => (store.state.sessionOpening ? "进入故事中" : "打开会话失败"));
const playOpenOverlaySub = computed(() => (store.state.sessionOpening ? sessionOpeningStageText.value : sessionOpenErrorText.value));
const sessionRuntimeStageText = computed(() => scalarText((store.state as Record<string, unknown>).sessionRuntimeStage) || "");
const emptySessionHint = computed(() => {
  if (store.state.sessionOpening) return sessionOpeningStageText.value;
  if (sessionOpenErrorText.value) return "打开会话失败";
  if (store.state.currentSessionId) return "正在等待首句内容...";
  return "当前会话暂无消息";
});
const playInputPlaceholder = computed(() => {
  if (store.state.sessionOpening) return sessionOpeningStageText.value;
  if (sessionOpenErrorText.value) return "打开会话失败，请重试";
  if (activeMiniGame.value) {
    return miniGameInputPlaceholder(activeMiniGame.value, inputMode.value === "text");
  }
  const runtimeStatus = currentRuntimeInputStatus.value;
  const status = sessionStatusKey(playSessionStatus.value);
  if (runtimeStatus === "waiting_player" && canPlayerSpeak.value) {
    return inputMode.value === "text" ? "输入一句话继续故事" : "按住说话";
  }
  if (runtimeStatus === "sending") {
    return `处理中${processingDots.value}`;
  }
  if (sessionRuntimeStageText.value) return `${sessionRuntimeStageText.value}${processingDots.value}`;
  if (finishedSessionStatuses.has(status)) {
    return "当前章节已完成";
  }
  if (failedSessionStatuses.has(status)) {
    return "当前故事已失败";
  }
  // 正式会话不再消费"下一位是谁"的预编排字段。
  // 这里继续展示 expectedRole 很容易把当前说话人或旧缓存误显示成"下一位"，因此统一退回泛化提示。
  return "当前还没轮到用户发言";
});

// 本地发送中状态，解决点击发送到后端状态更新之间的空窗期
// 必须在下面的 watch 之前声明，否则 setup() 执行到 watch 时会 ReferenceError
const androidSubmitting = ref(false);

// 当系统进入编排/生成/朗读/结束等稳定处理阶段时，自动清掉本地发送状态
watch(
  () => [
    currentRuntimeInputStatus.value,
    sessionRuntimeStageText.value,
    playSessionStatus.value,
  ],
  () => {
    if (!androidSubmitting.value) return;
    const status = sessionStatusKey(playSessionStatus.value);
    const rt = currentRuntimeInputStatus.value;
    // 进入明确处理阶段，或会话结束/失败 → 清掉本地发送状态
    if (rt === "orchestrated" || rt === "streaming" || rt === "generated" || rt === "revealing" || rt === "voicing" || rt === "auto_advancing" || sessionRuntimeStageText.value) {
      androidSubmitting.value = false;
    } else if (finishedSessionStatuses.has(status) || failedSessionStatuses.has(status)) {
      androidSubmitting.value = false;
    }
  },
);

// 安卓输入区处理中提示，涵盖所有不可输入状态
const androidInputHint = computed(() => {
  if (store.state.sessionOpening) return sessionOpeningStageText.value + "...";
  if (sessionOpenErrorText.value) return "打开会话失败";
  if (activeMiniGame.value) {
    return miniGameInputPlaceholder(activeMiniGame.value, true);
  }
  const runtimeStatus = currentRuntimeInputStatus.value;
  const status = sessionStatusKey(playSessionStatus.value);
  // 明确阶段状态优先显示
  if (runtimeStatus === "orchestrated") return "编排中...";
  if (runtimeStatus === "streaming") return "台词生成中...";
  if (runtimeStatus === "generated") return "台词生成完成...";
  if (runtimeStatus === "revealing") return "台词展示中...";
  if (runtimeStatus === "voicing") return `正在朗读${expectedSpeaker.value || "台词"}...`;
  if (runtimeStatus === "auto_advancing") return "自动推进中...";
  if (sessionRuntimeStageText.value) return `${sessionRuntimeStageText.value}${processingDots.value}`;
  // 发送中：只在点击发送到进入阶段状态之间的空窗期显示
  if (androidSubmitting.value || runtimeStatus === "sending" || store.state.sendPending || store.state.runtimeProcessingPending) {
    return `处理中${processingDots.value}`;
  }
  if (finishedSessionStatuses.has(status)) return "当前章节已完成";
  if (failedSessionStatuses.has(status)) return "当前故事已失败";
  return "当前还没轮到用户发言";
});
// 编排/运行时错误时显示可重试的提示
const playTurnRetryable = computed(() => {
  const rt = currentRuntimeInputStatus.value;
  if (rt === "error") return true;
  if (isLocalFailedPlayerMessage(latestConversationMessage.value)) return true;
  return false;
});

const playTurnHint = computed(() => {
  if (store.state.sessionOpening) return sessionOpeningStageText.value;
  if (sessionOpenErrorText.value) return `打开会话失败：${sessionOpenErrorText.value}`;
  if (activeMiniGame.value) {
    return miniGameTurnHint(activeMiniGame.value);
  }
  const runtimeStatus = currentRuntimeInputStatus.value;
  const status = sessionStatusKey(playSessionStatus.value);

  if (runtimeStatus === "waiting_player" && canPlayerSpeak.value) {
    return "";
  }
  if (runtimeStatus === "sending") {
    return `正在处理${processingDots.value}`;
  }
  if (runtimeStatus === "error") {
    // 触发【重新编排】的按钮的显示
    return "编排失败，可点击【重试】";
  }
  if (sessionRuntimeStageText.value) return `${sessionRuntimeStageText.value}${processingDots.value}`;
  if (finishedSessionStatuses.has(status)) {
    return "当前章节已完成，可刷新或返回历史继续查看。";
  }
  if (failedSessionStatuses.has(status)) {
    return "当前故事已失败，可返回历史重新开始。";
  }
  if (isLocalFailedPlayerMessage(latestConversationMessage.value)) {
    return "发送失败，可重试或重新输入";
  }
  if (runtimeStatus === "voicing") {
    return `正在朗读${expectedSpeaker.value}的发言，稍后继续。`;
  }
  if (runtimeStatus === "streaming" || runtimeStatus === "generated" || runtimeStatus === "revealing" || runtimeStatus === "auto_advancing" || runtimeStatus === "orchestrated") {
       WebDebugLogUtil.log("[aiGame][runtimeStatus] status", {
          status,
          runtimeStatus,
          canPlayerSpeak: canPlayerSpeak.value,
          expectedSpeaker: expectedSpeaker.value,
        });
    return "正在生成下一句内容...";
  }
  WebDebugLogUtil.log("[aiGame][runtimeStatus] status", {
      status,
      runtimeStatus,
      canPlayerSpeak: canPlayerSpeak.value,
      expectedSpeaker: expectedSpeaker.value,
    });
  // 正式会话的下一位角色名可能滞后于最新 turnState，同样不适合作为主提示直接展示。
  // 这里统一改成泛化文案，避免出现"轮到某角色发言"但实际并非如此的误导状态。
  return "当前还没轮到用户发言，等待剧情继续。";
});


/**
 * 为小游戏输入区生成占位提示。
 *
 * 用途：
 * - 小游戏模式下，长提示应放到底部 turn hint，不应塞进输入框；
 * - 否则移动端和窄屏下输入框会被占位文本撑高，影响输入体验；
 * - 因此文本输入统一返回空串，语音模式仅保留"按住说话"。
 */
function miniGameInputPlaceholder(
  game: NonNullable<typeof activeMiniGame.value>,
  textMode: boolean,
) {
  if (!textMode) {
    return "按住说话";
  }
  return "";
}

/**
 * 为小游戏模式生成底部状态提示。
 *
 * 用途：
 * - 任务和修炼需要明确告诉用户当前处于特殊玩法中；
 * - 普通小游戏若后端已经提供 `inputHint`，这里直接复用，减少前后端文案分叉。
 */
function miniGameTurnHint(game: NonNullable<typeof activeMiniGame.value>) {
  const serverHint = game.inputHint.trim();
  if (game.gameType === "task") {
    return serverHint || "当前处于任务执行状态，直接输入行动推进任务；输入 #退出 视为放弃当前任务。";
  }
  if (game.gameType === "cultivation") {
    return serverHint || "当前处于修炼状态，直接输入修炼动作或目标；输入 #退出 结束本轮修炼。";
  }
  return serverHint;
}

function miniGamePhaseLabel(gameType: string, phase: string, uiPhaseLabel: string) {
  if (uiPhaseLabel) return uiPhaseLabel;
  if (gameType === "fishing") {
    if (phase === "prepare") return "准备中";
    if (phase === "waiting") return "等待结果";
    if (phase === "result") return "本轮结束";
    if (phase === "settling") return "已结束";
  }
  return phase || "进行中";
}

function miniGameStateItems(gameType: string, publicState: Record<string, unknown>, uiItems: Array<Record<string, unknown>>) {
  if (uiItems.length) {
    return uiItems
      .map((item) => ({
        key: scalarText(item.key),
        value: scalarText(item.value),
      }))
      .filter((item) => item.key && item.value);
  }
  if (gameType === "fishing") {
    return [
      { key: "当前水域", value: scalarText(publicState.site_name) || "当前水域" },
      { key: "当前状态", value: scalarText(publicState.current_status) || "准备抛竿" },
      { key: "本轮结果", value: scalarText(publicState.last_result) || "暂无" },
      { key: "最近收获", value: scalarText(publicState.last_reward) || "暂无" },
    ];
  }
  // ★ 任务模式：从 process_steps 数组生成带状态标记的推进过程
  if (gameType === "task") {
    const processSteps = publicState.process_steps;
    if (Array.isArray(processSteps) && processSteps.length > 0) {
      return [
        { key: "任务目标", value: scalarText(publicState.current_objective) || "" },
        {
          key: "推进过程",
          value: processSteps.map((step: unknown) => {
            const s = scalarText(step);
            // 已有 [i]/[s]/[f]/[] 标记的直接显示
            if (/^\[[isaf]\]\s*/.test(s)) return s;
            // 无标记的补上 []
            return `[] ${s}`;
          }).join("\n"),
        },
        { key: "成功条件", value: (publicState.success_conditions as unknown as string[] | undefined)?.join("；") || "" },
        { key: "失败条件", value: (publicState.failure_conditions as unknown as string[] | undefined)?.join("；") || "" },
      ].filter(item => item.value);
    }
  }
  return Object.entries(publicState)
    .map(([key, value]) => ({
      key,
      value: stringifyMiniStateValue(value),
    }))
    .filter((item) => item.value.trim().length > 0)
    .slice(0, 10);
}

/**
 * 将小游戏 public_state 里的敌人列表转换成设置面板可直接展示的结构。
 * battle 规则本会把临时敌人的头像、数值和简介都落在 enemy_list 中，前端只做轻量归一化。
 */
function battleEnemiesFromMiniGame(publicState: Record<string, unknown>): RuntimeBattleEnemyView[] {
  return asMiniArray<Record<string, unknown>>(publicState.enemy_list)
    .map((item, index) => {
      const hp = Number(item.hp || 0) || 0;
      const maxHp = Math.max(Number(item.maxHp || item.max_hp || hp || 0) || 0, hp);
      const mp = Number(item.mp || 0) || 0;
      const maxMp = Math.max(Number(item.maxMp || item.max_mp || mp || 0) || 0, mp);
      return {
        enemyId: scalarText(item.enemyId || item.enemy_id) || `enemy_${index}`,
        name: scalarText(item.name) || `敌人${index + 1}`,
        description: scalarText(item.description) || "临时敌人",
        level: Number(item.level || 1) || 1,
        hp,
        maxHp,
        mp,
        maxMp,
        avatarPath: scalarText(item.avatarPath || item.avatar_path),
        avatarBgPath: scalarText(item.avatarBgPath || item.avatar_bg_path),
        isRoleEnemy: Boolean(item.isRoleEnemy || item.is_role_enemy),
      };
    })
    .filter((item) => item.name);
}

/**
 * 计算血量/蓝量进度条百分比，统一限制在 0 到 100 之间，避免异常数值撑坏 UI。
 */
function battleGaugePercent(current: number, max: number): number {
  if (!(max > 0)) return 0;
  return Math.max(0, Math.min(100, Math.round((current / max) * 100)));
}

const miniGameSummaryItems = computed(() => {
  if (!activeMiniGame.value) return [];
  return activeMiniGame.value.stateItems || [];
});

/**
 * 插件小游戏视图：
 * - 当 activeMiniGame.gameType 命中某个插件 manifest.contributes.minigame.type 时
 *   返回该插件的元信息（pluginId/entry/width/height）和拼好的 iframe URL。
 * - 约定：插件 minigame 的 gameType 形如 `plugin:<id>` 或直接是 manifest.type。
 *   当后端不知道插件存在时，gameType 仍是裸的 `field_survival`——此时按 type 反查插件清单。
 */
/** ★ 页面级构建标记（2026-11-15）：iframe src 的 cache-busting 参数。
 *  页面加载时取一次即固定 —— src 变化会重建 iframe（:key 绑 src），
 *  固定值保证「同一页面会话内 iframe 不重建」，换页则强制拉新 game.html。 */
const PAGE_BUILD_TAG = Date.now().toString(36);

const pluginMinigameView = computed(() => {  const game = activeMiniGame.value;
  if (!game) return null;
  const gt = String(game.gameType || "");
  const ps = (game.publicState || {}) as Record<string, unknown>;
  // ★ 把当前世界名/ID/会话ID追加到 iframe URL，插件 storyMap 等模块可从 location.search 读到。
  //   /plugin/getAsset 已实测接受未识别 query 参数（curl 401 是 token 问题，不是 404）。
  //   来源优先级：sessionDetail.world.name（game 路径，loadSession 时填）→ store.worldName（编辑器路径）→ publicState 内的 worldName。
  const resolveStoryContext = (): { name: string; worldId: string; sessionId: string } => {
    try {
      const sd: any = (store as any).state?.sessionDetail;
      const w = sd?.world;
      const name =
        (w && typeof w.name === "string" && w.name) ||
        String((store.state as any).worldName || "").trim() ||
        (ps && typeof (ps as any).worldName === "string" ? (ps as any).worldName : "") ||
        (ps && (ps as any).plugin_state && typeof (ps as any).plugin_state.worldName === "string" ? (ps as any).plugin_state.worldName : "");
      const worldId =
        (w && w.id != null ? String(w.id) : "") ||
        String((store.state as any).worldId || "").trim() ||
        (ps && (ps as any).plugin_state && (ps as any).plugin_state.worldId != null ? String((ps as any).plugin_state.worldId) : "");
      const sessionId = String(sd?.sessionId || (store as any).state?.currentSessionId || "").trim();
      return {
        name: String(name || "").trim(),
        worldId: String(worldId || "").trim(),
        sessionId: String(sessionId || "").trim(),
      };
    } catch { return { name: "", worldId: "", sessionId: "" }; }
  };
  const appendStory = (base: string): string => {
    try {
      const { name, worldId, sessionId } = resolveStoryContext();
      if (!name && !worldId && !sessionId) return base;
      const u = new URL(base, location.href);
      if (name) u.searchParams.set("story", name);
      if (worldId) u.searchParams.set("worldId", worldId);
      if (sessionId) u.searchParams.set("sessionId", sessionId);
      return u.toString();
    } catch { return base; }
  };
  /**
   * ★ P2 协议分流（2026-11-01，网络通信机制 v2 §4）：
   *   manifest.contributes.minigame.interaction 决定协议形态——
   *   - "turn-based"：回合/指令型，插件端**不发 tick**，只在玩家出招时发 action（通信量 → 0）
   *   - "realtime"（默认）：实时动作型，保持 10Hz tick（+ O1-O4 优化）
   * 通过 iframe src 的 query 参数传给插件端（插件读 location.search 判定）。
   * ★ realtime 也显式拼上（而非省略）：便于排查时一眼看出协议形态，
   *   插件端对缺省值同样按 realtime 处理，行为完全兼容。
   */
  const appendInteraction = (base: string, m: any): string => {
    try {
      const it = String(m?.interaction || "realtime");
      if (!it) return base;
      const u = new URL(base, location.href);
      u.searchParams.set("interaction", it);
      // ★ 2026-11-15 cache-busting：iframe src 固定 → 浏览器复用旧 game.html
      //   （插件改完代码页面里看不到新功能，排查极耗时）。加 v 参数强制重新拉取。
      //   后端 getAsset 忽略未知 query 参数（已实测接受）。
      //   ★ v 取**页面加载时刻**的固定值（不是 Date.now()）：iframe 的 :key 绑 src，
      //     若每次 computed 重算都变 → iframe 被反复重建（游戏状态丢失、连接抖动）。
      u.searchParams.set("v", PAGE_BUILD_TAG);
      return u.toString();
    } catch { return base; }
  };
  const build = (m: any) => (m
    ? { contribute: m, iframeSrc: appendInteraction(appendStory(pluginRuntime.resolveIframeUrl(m.pluginId, m.entry)), m) }
    : null);

  // 1) 优先匹配 plugin:<id>
  if (gt.startsWith("plugin:")) {
    const id = gt.slice("plugin:".length);
    return build(pluginRuntime.minigameContributes.value.find((x) => x.pluginId === id));
  }
  // 2) 按 type 反查（后端直接用 manifest.type 如 "field_survival" 时命中）
  const byType = pluginRuntime.findMinigameByType(gt);
  if (byType) return build(byType);
  // 3) ★ 按 publicState.plugin_id 再查一次（插件清单还没加载完时 byType 会漏掉，
  //    加载完成后 publicState.plugin_id 还在，可兜底）。
  const pid2 = String(ps.plugin_id || "");
  if (pid2) {
    const byId2 = pluginRuntime.minigameContributes.value.find((x) => x.pluginId === pid2);
    if (byId2) return build(byId2);
  }
  // 4) ★ 通用 plugin rulebook 的 gameType 就是裸的 "plugin"，
  //    此时真实插件身份在 public_state.plugin_id / plugin_type 里，用它反查。
  //    没有这步，插件小游戏只会出旁白、永远不渲染 iframe。
  if (gt === "plugin") {
    const pid = String(ps.plugin_id || "");
    if (pid) {
      const byId = pluginRuntime.minigameContributes.value.find((x) => x.pluginId === pid);
      if (byId) return build(byId);
    }
    const ptype = String(ps.plugin_type || "");
    if (ptype) return build(pluginRuntime.findMinigameByType(ptype));
  }
  return null;
});

/**
 * 插件小游戏 postMessage 桥：
 * - iframe 内按钮点击 → { type: "tf_plugin_action", params: { text } }
 *   把文本填进输入框并直接发送（与用户手打一致，走 addMessage → 后端 entry.ts）
 * - activeMiniGame.publicState.plugin_state 变化 → 推送给 iframe 刷新界面
 */
const pluginIframeEl = ref<HTMLIFrameElement | null>(null);

/** 插件小游戏面板全屏状态，由 iframe 内 toonflow.minigame.setFullscreen(true/false) 触发 */
const pluginPanelFullscreen = ref(false);

/**
 * 实时 tick 镜像：iframe 每帧通过 tf_plugin_tick 让宿主代发 /plugin/tick，
 * 后端回推的最新 plugin_state 暂存到这里，优先于 activeMiniGame 推给 iframe 渲染。
 */
const pluginLiveState = ref<{ state: any; actions: string[]; response: string; rt?: { waitMs: number; execMs: number; depth: number } } | null>(null);
// ★ 2026-11-17 stale 镜像防护：pluginLiveState 必须绑定捕获时的 realtimeScopeKey
//   （pluginId|故事会话Id）。小游戏会话重建（#退出 → #野外生存）时故事会话不变，
//   但 pluginMinigameView 会 null→重建，realtimeScopeKey watch 必然触发 → 清空镜像。
//   推送时若捕获 scope ≠ 当前 scope（异步竞态：旧 tick 响应晚到 / 旧 WS push 残留），
//   一律丢弃镜像回退 publicState.plugin_state，防止 iframe 卡在旧 over 屏。
let pluginLiveStateScope = "";

/**
 * 处理 iframe 发来的实时推进请求（移动 / 技能 / 物品 / 翻页 / 开局 / 退出）。
 * iframe 与后端不同源且拿不到 JWT，必须由宿主代发 /plugin/tick。
 */
/**
 * ★ 409 连击防护：tick 失败（尤其 409「当前没有进行中的该插件小游戏」）时
 * iframe 仍会每帧重试 → 后端刷屏 + UI 冻结。这里做三件事：
 *   1. 连续失败计数，超阈值后暂停代发并通知 iframe 降频/停止；
 *   2. 查 /plugin/data 确认插件真实状态（phase）——仍 playing 说明只是 stateJson
 *      指针被编排 clobber（后端已自愈重试），恢复代发；确实 over/无数据说明
 *      游戏已结束（如用户在聊天框输入 #退出），通知 iframe 停止 tick；
 *   3. 恢复窗口内任何一次成功 tick 都会清零计数。
 */
const pluginTickFailStreak = ref(0);
const pluginTickPaused = ref(false);
const PLUGIN_TICK_FAIL_LIMIT = 5;
// ★ 2026-11-14 弱网保护：tick 在途标志 + 动作队列。
//   此前 iframe 每 100ms 发一条 tf_plugin_tick，宿主无条件代发 HTTP——慢链路
//   （WiFi RTT 100ms+ / 服务器偶发秒级阻塞）下浏览器 6 连接全被 tick 占满，
//   技能/物品点击（同一通道）排队 10s+ →「技能放不出来」、pluginData 全线超时。
//   现在：① 帧 tick（action==="tick"）在途时直接丢弃——状态由下一个 tick 带上，
//   不丢信息；② 玩家动作永不丢弃，排入队列在在途请求完成后立即发出（保序）。
//   ★ 2026-12-13：哪些动作属「即时类」由插件 manifest 声明（见 pluginImmediateActions）。
let pluginTickInFlight = false;
const pluginActionQueue: Array<{ action: string; params: Record<string, unknown> }> = [];
/**
 * ★ 2026-12-14：保序队列上限 8 → 32，且**满时不再丢弃玩家动作**。
 *   原行为：队列满 → shift() 丢最旧 → 丢掉的可能是玩家刚点的「召唤 / 接受任务 / 购买」，
 *   表现为「点了没反应」（用户 2026-12-14 实测：组队的角色点召唤不成功）。
 *   新行为：队列满 → 直接并发发出（不再丢）。
 *   为什么可以直接发：后端对同一会话的动作有**会话锁**串行执行，
 *   并发到达的顺序由锁的排队顺序决定；同会话内两条有顺序依赖的写命令极少见，
 *   且「丢动作」比「顺序轻微变化」严重得多（前者玩家永远看不到结果）。
 */
const PLUGIN_ACTION_QUEUE_MAX = 32;

/**
 * ★ 通用能力（2026-12-13）：**「即时动作」由插件自己声明**，宿主不硬编码任何插件业务 action 名。
 *
 *   插件在 manifest 里声明动作的协议类别：
 *     contributes.minigame.protocol.immediateActions —— 即时类（纯表现/输入，必须当帧响应）
 *     contributes.minigame.protocol.slowActions      —— 慢动作（LLM/生图等耗时命令）
 *
 *   宿主的通用规则（对所有插件一致，不含任何业务语义）：
 *     · immediateActions 命中的 action → 直发，不进保序队列（慢请求在途时也能立即执行）
 *     · 其余 action → 进队列保序（慢请求在途时排队，避免并发写互相覆盖）
 *     · 插件未声明 protocol → 全部按「保序队列」处理（保守，等价于旧行为）
 *
 *   为什么由插件声明：宿主若硬编码 action 名单，等于把某个插件的业务语义塞进宿主，
 *   每接一个新插件都要改宿主 —— 那是入侵，不是能力。
 */
const pluginImmediateActions = computed<Set<string>>(() => {
  const proto = pluginMinigameView.value?.contribute?.protocol;
  const list = Array.isArray(proto?.immediateActions) ? proto.immediateActions : [];
  return new Set(list.map((x: any) => String(x)));
});

/**
 * ★ 2026-12-13（批次4.3）：帧 tick 的 **latest-wins 覆写**（不再丢弃）。
 *   此前在途时直接 return 丢弃本帧 → 慢请求期间世界停止推进
 *   （特效挂着不回收、CD 不走、画面定格）。现在只记住「最新一帧参数」，
 *   在途请求返回后立刻补发一帧。
 */
let pluginLatestTick: { action: string; params: Record<string, unknown> } | null = null;

/** ★ 2026-12-13（批次4.5）：动作通道埋点（transport / queueDepth / waitMs / execMs）
 *   用途：看清玩家实际在等谁（WS 还是 HTTP 回退、排队深度、等待时长）。 */
const pluginActionMetrics: Array<Record<string, any>> = [];
const PLUGIN_ACTION_METRICS_MAX = 200;
/** 降级提示节流（30s 内不重复提示） */
let pluginDegradeNoticeAt = 0;
function recordPluginActionMetric(m: Record<string, any>): void {
  try {
    pluginActionMetrics.push(m);
    if (pluginActionMetrics.length > PLUGIN_ACTION_METRICS_MAX) pluginActionMetrics.shift();
    (window as any).__pluginActionMetrics = pluginActionMetrics;
  } catch {
    /* ignore */
  }
}

// ★ v3.1（2026-11-14）实时全双工通道：WS 就绪时动作/位姿走 /plugin/realtime，
//   状态由服务端 tick 循环推送；WS 未就绪/断线 → 自动走下方原 HTTP 路径（回退）。
//   换会话/换插件时销毁重建（握手 scope 绑定 sessionId+pluginId）。
function createRealtimeChannel(): PluginRealtimeChannel {
  const apiAny = store.api as any;
  return new PluginRealtimeChannel({
    baseUrl: () => String(apiAny["getConfig"]().baseUrl || ""),
    token: () => String(apiAny["getConfig"]().token || ""),
    getSessionId: () => String(store.state.currentSessionId || "").trim(),
    getPluginId: () => pluginMinigameView.value?.contribute.pluginId || "",
    events: {
      onState: (state, actions, response, rt) => {
        // 与 HTTP res.state 同构：直接喂既有消费路径
        pluginLiveStateScope = realtimeScopeKey.value;
        pluginLiveState.value = {
          state,
          actions: Array.isArray(actions) ? actions : [],
          response: String(response || ""),
          // ★ 2026-12-20：动作队列积压指标（延迟旁的「积压」显示用）
          rt: rt && typeof rt === "object" ? rt : undefined,
        };
        pushPluginStateToIframe();
      },
      // ★ 2026-12-13（批次4.4）：通道状态变化 → 降级时提示玩家
      //   （降级路径下动作会排队，不再让玩家误以为技能坏了）
      onChannelChange: (s: string) => {
        recordPluginActionMetric({ transport: "ws", channel: s });
        WebDebugLogUtil.log("[aiGame][plugin] 实时通道状态", { channel: s });
        if (s === "open" || s === "off") return;
        if (pluginDegradeNoticeAt > 0 && Date.now() - pluginDegradeNoticeAt < 30000) return;
        pluginDegradeNoticeAt = Date.now();
        const frame = pluginIframeEl.value;
        try {
          frame?.contentWindow?.postMessage(
            { type: "tf_plugin_notice", text: "实时通道已降级，操作可能略有延迟" },
            "*",
          );
        } catch {
          /* ignore */
        }
      },
    },
  });
}
let pluginRealtimeChannel: PluginRealtimeChannel = createRealtimeChannel();

// ★ v3.1：面板挂载/会话切换时建立实时通道（WS）；断线自动回退 HTTP 并机会性重连
const realtimeScopeKey = computed(() => {
  const v = pluginMinigameView.value;
  return v ? `${v.contribute.pluginId}|${String(store.state.currentSessionId || "")}` : "";
});
watch(realtimeScopeKey, (key) => {
  // 销毁旧通道实例并新建（destroy 是终态，实例不可复用）
  pluginRealtimeChannel.destroy();
  pluginRealtimeChannel = createRealtimeChannel();
  // ★ 2026-11-17 会话重建时清空 tick 镜像：镜像属于旧小游戏会话，不清会把
  //   旧 over/playing 屏一路优先推给新 iframe（stale pluginLiveState 死锁）。
  //   触发时机即锚点：#退出 清会话 → view=null（key=""）；#野外生存 init → view 重建（key 非空）。
  pluginLiveState.value = null;
  pluginLiveStateScope = key;
  if (key) pluginRealtimeChannel.connect();
}, { immediate: true });

async function handlePluginTick(tick: { action: string; params: Record<string, unknown> }) {
  const sessionId = String(store.state.currentSessionId || "").trim();
  const pluginId = pluginMinigameView.value?.contribute.pluginId;
  if (!sessionId || !pluginId) return;
  if (pluginTickPaused.value) return;
  // ★ v3.1：WS 实时通道就绪 → 帧tick整包上报（世界推进由服务端驱动），
  //   动作即时上行（ack 异步）；state 由服务端 push 喂 pluginLiveState（见 events.onState）。
  //   ★ 战斗断链修复（2026-11-14）：必须整包透传 tick.params——localEnemies/walkGrid/
  //   levelName/input 是 entry 侧敌怪表重建/寻路/地图权威的唯一来源，只传 player
  //   会导致野怪不刷新不打架、技能目标对不上不扣血。
  //   WS 未就绪/断线 → 继续走下方 HTTP 路径（回退），行为与本注释之前的版本一致。
  if (pluginRealtimeChannel.isOpen) {
    if (tick.action === "tick") {
      pluginRealtimeChannel.sendTickParams(tick.params);
    } else {
      pluginRealtimeChannel.sendAction(tick.action, tick.params);
      recordPluginActionMetric({ transport: "ws", action: tick.action, queued: false, queueDepth: 0 });
    }
    return;
  }
  // ★ 2026-12-13（批次4.3）：帧 tick 在途 → **不丢**，只记住最新一帧（latest-wins）
  //   旧行为是直接 return 丢弃 → 慢请求期间世界停摆（特效挂着不消、CD 不走）。
  if (tick.action === "tick" && pluginTickInFlight) {
    pluginLatestTick = { action: tick.action, params: tick.params };
    return;
  }
  // ★ 2026-12-13（批次4.2）：插件声明为「即时类」的动作**直发不排队**（类别由插件 manifest 声明，
  //   宿主不硬编码任何插件业务 action 名）；其余动作在途时排队（有上限，防极端点击风暴；超出丢最旧）。
  if (pluginTickInFlight && !pluginImmediateActions.value.has(tick.action)) {
    // ★ 2026-12-14：队列满时**不再丢动作**，改为直接并发发出（后端会话锁保证串行执行）
    if (pluginActionQueue.length >= PLUGIN_ACTION_QUEUE_MAX) {
      recordPluginActionMetric({
        transport: "http", action: tick.action, queued: false, queueFull: true, queueDepth: pluginActionQueue.length,
      });
      pluginTickInFlight = true;   // 并发直发也占一个在途位，避免同一瞬时挤爆连接
      const _tq = Date.now();
      void store.api.pluginTick({
        sessionId, pluginId,
        action: tick.action || "tick",
        params: tick.params && typeof tick.params === "object" ? tick.params : {},
      }).catch(() => { /* 忽略：与主通道同样的失败处理在主通道里 */ })
        .finally(() => { pluginTickInFlight = false; recordPluginActionMetric({ transport: "http", action: tick.action, waitMs: Date.now() - _tq, queueFull: true }); });
      return;
    }
    pluginActionQueue.push({ action: tick.action, params: tick.params });
    recordPluginActionMetric({
      transport: "http", action: tick.action, queued: true, queueDepth: pluginActionQueue.length,
    });
    return;
  }
  pluginTickInFlight = true;
  const _t0 = Date.now();
  try {
    const res: any = await store.api.pluginTick({
      sessionId,
      pluginId,
      action: tick.action || "tick",
      params: tick.params && typeof tick.params === "object" ? tick.params : {},
    });
    pluginTickFailStreak.value = 0;
    if (res && res.state) {
      pluginLiveStateScope = realtimeScopeKey.value;
      pluginLiveState.value = {
        state: res.state,
        actions: Array.isArray(res.actions) ? res.actions : [],
        response: String(res.response || ""),
        // ★ 2026-12-20：HTTP 回退通道的积压指标
        rt: res.__rt && typeof res.__rt === "object" ? res.__rt : undefined,
      };
      pushPluginStateToIframe();
    }
  } catch (err) {
    pluginTickFailStreak.value += 1;
    WebDebugLogUtil.log("[aiGame][plugin] tick 失败", {
      err: String(err),
      streak: pluginTickFailStreak.value,
    });
    if (pluginTickFailStreak.value >= PLUGIN_TICK_FAIL_LIMIT) {
      // 连续失败：先查插件真实状态再决定停还是继续
      pluginTickPaused.value = true;
      let phase = "";
      try {
        const probe: any = await store.api.pluginData({ sessionId, pluginId, op: "get", dataKey: "plugin_state" });
        phase = String(probe?.value?.phase || "");
      } catch {
        phase = "";
      }
      if (phase === "playing") {
        // 插件状态仍活跃：只是 stateJson 指针被编排复写（后端已自愈），恢复代发
        pluginTickPaused.value = false;
        pluginTickFailStreak.value = 0;
      } else {
        // 游戏确实结束/数据缺失：通知 iframe 停止 tick，避免无限 409 刷屏
        const frame = pluginIframeEl.value;
        try {
          frame?.contentWindow?.postMessage({ type: "tf_plugin_tick_halted", reason: phase || "no_state" }, "*");
        } catch {
          /* ignore */
        }
        WebDebugLogUtil.log("[aiGame][plugin] tick 已暂停（游戏结束/无活跃状态），已通知 iframe", { phase });
      }
    }
  } finally {
    pluginTickInFlight = false;
    // ★ 2026-12-13（批次4.5）：通道埋点（transport / 等待时长 / 排队深度）
    recordPluginActionMetric({
      transport: "http",
      action: tick.action || "tick",
      waitMs: Date.now() - _t0,
      queueDepth: pluginActionQueue.length,
    });
    // ★ 2026-12-13（批次4.3）：补发「最新一帧」帧 tick（latest-wins）
    if (pluginLatestTick) {
      const latest = pluginLatestTick;
      pluginLatestTick = null;
      void handlePluginTick(latest);
    }
    // 在途完成：立即补发排队的玩家动作（帧 tick 丢弃）
    while (pluginActionQueue.length) {
      const next = pluginActionQueue.shift()!;
      if (next.action !== "tick") {
        void handlePluginTick(next);
        break;
      }
    }
  }
}

function onPluginIframeMessage(event: MessageEvent) {
  const d: any = event?.data;
  if (!d || typeof d !== "object") return;
  // ★ 2026-12-21：插件就绪通知（插件在注册好 onHostState 监听后发）。
  //   插件启动期（onMounted 里一串 await）可能错过宿主的推送 → 永远停在初始画面。
  //   收到通知立刻补推一次当前状态，让插件主动对齐，不依赖"恰好赶上"某一次推送。
  if (d.type === "tf_plugin_loaded") {
    pushPluginStateToIframe();
    return;
  }
  if (d.type === "tf_plugin_tick") {
    void handlePluginTick({
      action: String(d.action || "tick"),
      params: d.params && typeof d.params === "object" ? d.params : {},
    });
    return;
  }
  // ★ toonflowJsApi.pluginData：插件 iframe 读写插件会话数据（宿主代发 /plugin/data）
  if (d.type === "tf_plugin_data") {
    void handlePluginData(d);
    return;
  }
  // ★ 插件小游戏「后端语音」：iframe 请求宿主用自己的语音模型合成台词
  if (d.type === "tf_plugin_tts") {
    void handlePluginTts(d);
    return;
  }
  // ★ 插件小游戏「语音输入」：iframe 录音后交给宿主用自己的 ASR 模型转文字
  if (d.type === "tf_plugin_asr") {
    void handlePluginAsr(d);
    return;
  }
  // ★ game.md 对话功能：插件小游戏内角色发言同步到 Toonflow-game-web 聊天框
  if (d.type === "tf_plugin_chat") {
    const speaker = String(d?.speaker || "旁白");
    const text = String(d?.text || "").trim();
    if (!text) return;
    // 中立NPC用旁白身份发言；其他角色用通用 assistant 角色类型
    const roleType = speaker === "旁白" ? "narrator" : "assistant";
    const chatMsg = {
      id: Date.now(),
      role: speaker,
      roleType,
      eventType: "narrate",
      content: text,
      createTime: Date.now(),
      meta: {
        fromPlugin: true,
        pluginChat: true,
        speaker,
        avatar: typeof d?.avatar === "string" ? d.avatar : undefined,
      } as Record<string, unknown>,
    };
    store.state.messages = [...store.state.messages, chatMsg];
    return;
  }
  // ★ toonflowJsApi.minigame.setFullscreen：插件请求切换面板全屏状态
  if (d.type === "tf_plugin_fullscreen") {
    pluginPanelFullscreen.value = d.fullscreen === true;
    return;
  }
  if (d.type !== "tf_plugin_action") return;
  // ★ toonflowJsApi.minigame.done/abort：不走文本，直接触发退出流程
  if (d.kind === "abort") {
    WebDebugLogUtil.log("[aiGame][plugin] 插件 iframe 发送 abort，强制退出小游戏");
    pluginPanelFullscreen.value = false;
    void submitMiniGameAction("#退出");
    return;
  }
  if (d.kind === "done") {
    pluginPanelFullscreen.value = false;
    // done 有 result 时可后续扩展结算展示，这里只关闭全屏并把 result 带回聊天
    void submitMiniGameAction(d.result != null ? `#done ${JSON.stringify(d.result)}` : "#退出");
    return;
  }
  const text = String(d?.params?.text || "").trim();
  if (!text) return;
  void submitMiniGameAction(text);
}

/**
 * 插件会话数据读写代理（t_plugin_session_data）。
 * iframe 无 JWT，宿主代发；结果原路 postMessage 回 iframe（带 reqId 供 Promise 对账）。
 */
async function handlePluginData(d: any) {
  // iframe 可显式指定 sessionId（读跨会话模板用 "all"），否则回退当前会话。
  const requested = String(d?.sessionId || "").trim();
  const sessionId = requested || String(store.state.currentSessionId || "").trim();
  const pluginId = pluginMinigameView.value?.contribute.pluginId;
  const reqId = String(d?.reqId || "");
  const send = (payload: Record<string, unknown>) => {
    const frame = pluginIframeEl.value;
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ type: "tf_plugin_data_result", reqId, ...payload }, "*");
    } catch {
      /* ignore */
    }
  };
  if (!sessionId || !pluginId) {
    send({ ok: false, error: "会话/插件缺失" });
    return;
  }
  try {
    const op = String(d?.op || "");
    const payload: any = { sessionId, pluginId, op };
    if (d?.dataKey != null) payload.dataKey = String(d.dataKey);
    if (d?.value !== undefined) payload.value = d.value;
    const res: any = await store.api.pluginData(payload);
    send({
      ok: true,
      value: res?.value ?? null,
      keys: Array.isArray(res?.keys) ? res.keys : [],
      updatedAt: Number(res?.updatedAt || 0),
    });
  } catch (err) {
    send({ ok: false, error: String(err) });
  }
}

/**
 * 插件小游戏请求「后端语音」：插件 iframe 无鉴权、也不该知道 TTS 配置，
 * 所以由宿主用自己的语音模型（旁白/角色音色绑定）合成，回一个 audioUrl 给 iframe 播。
 *   插件 → {type:"tf_plugin_tts", reqId, text, style:"judge|narr|role"}
 *   宿主 → {type:"tf_plugin_tts_result", reqId, ok, audioUrl, error}
 * 合成失败/未绑定音色时 ok=false，插件侧自动回落浏览器朗读，不影响对局。
 */
async function handlePluginTts(d: any) {
  const reqId = String(d?.reqId || "");
  const text = String(d?.text || "").trim();
  const style = String(d?.style || "narr");
  const send = (payload: Record<string, unknown>) => {
    const frame = pluginIframeEl.value;
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ type: "tf_plugin_tts_result", reqId, ...payload }, "*");
    } catch {
      /* ignore */
    }
  };
  if (!text) {
    send({ ok: false, error: "空文本" });
    return;
  }
  try {
    const binding =
      style === "role"
        ? roleVoiceBinding(roleCards.value.find((item) => item.roleType !== "player")) || narratorVoiceBinding()
        : narratorVoiceBinding() || roleVoiceBinding(roleCards.value.find((item) => item.roleType !== "player"));
    if (!binding) {
      send({ ok: false, error: "当前会话没有可用的语音绑定" });
      return;
    }
    const rawUrl = await resolveRuntimeVoiceUrl(binding, text.slice(0, 160));
    if (!rawUrl) {
      send({ ok: false, error: "未返回试听音频" });
      return;
    }
    // iframe 与宿主不同源/不同端口，相对路径要补成绝对地址
    let audioUrl = String(rawUrl);
    if (!/^https?:\/\//i.test(audioUrl) && !audioUrl.startsWith("data:")) {
      const base = String((store.api as any)?.getConfig?.().baseUrl || "").replace(/\/+$/, "");
      if (base) audioUrl = `${base}${audioUrl.startsWith("/") ? "" : "/"}${audioUrl}`;
    }
    WebDebugLogUtil.log("[aiGame][plugin] 后端语音合成完成", { reqId, style, len: text.length });
    send({ ok: true, audioUrl });
  } catch (err) {
    send({ ok: false, error: String(err) });
  }
}

/**
 * 插件小游戏「语音输入」：插件 iframe 无鉴权，也不该知道 ASR 配置，
 * 所以由宿主用自己的语音模型（storyAsrModel，/voice/transcribe）把录音转成文字。
 *   插件 → {type:"tf_plugin_asr", reqId, audio:"data:audio/webm;base64,…", lang:"zh"}
 *   宿主 → {type:"tf_plugin_asr_result", reqId, ok, text, error}
 * 失败时插件侧自动回落浏览器实时识别，不影响对局。
 */
async function handlePluginAsr(d: any) {
  const reqId = String(d?.reqId || "");
  const audio = String(d?.audio || "");
  const send = (payload: Record<string, unknown>) => {
    const frame = pluginIframeEl.value;
    if (!frame?.contentWindow) return;
    try {
      frame.contentWindow.postMessage({ type: "tf_plugin_asr_result", reqId, ...payload }, "*");
    } catch {
      /* ignore */
    }
  };
  if (!audio) {
    send({ ok: false, error: "没有录音" });
    return;
  }
  const t0 = Date.now();
  try {
    const text = await store.transcribeRuntimeVoice(audio, String(store.state.currentSessionId || ""));
    WebDebugLogUtil.log("[aiGame][plugin] 语音输入识别完成", { reqId, len: text.length, ms: Date.now() - t0, bytes: audio.length });
    if (!text) send({ ok: false, error: "没听出内容" });
    else send({ ok: true, text });
  } catch (err) {
    WebDebugLogUtil.log("[aiGame][plugin] 语音输入识别失败", { reqId, err: String(err) });
    send({ ok: false, error: String(err) });
  }
}

/**
 * 插件小游戏面板右上角 ✕ 按钮：强制发送 #退出 退出小游戏。
 * textarea disabled 时也能点，不依赖用户手动输入。
 */
async function exitPluginMiniGame() {
  WebDebugLogUtil.log("[aiGame][plugin] 用户点击 ✕ 关闭插件小游戏");
  void submitMiniGameAction("#退出");
}

/**
 * ★ 2026-12-13 修「watch 回调返回 undefined + immediate」：
 *   原来用 `watch(() => { window.addEventListener("message", onPluginIframeMessage); }, { immediate: true })`
 *   注册全局 message 监听，有两个问题：
 *     ① getter 返回 undefined（addEventListener 的返回值）→ 没有任何响应式依赖，
 *        watch 的「依赖变化后重跑」永远不会发生，等价于「immediate 时注册一次」；
 *        用 watch 只是为了借 immediate 跑一次 —— 类型上还 overload 不匹配（TS2769）。
 *     ② 只注册、从不注销 → 组件反复挂载会叠加多个同名监听器，
 *        同一条 iframe 消息被处理多次（重复 push 状态 / 重复处理 action）。
 *   改为标准生命周期钩子：挂载时注册、卸载时注销 —— 语义准确，且不再泄漏监听器。
 */
onMounted(() => {
  window.addEventListener("message", onPluginIframeMessage);
  // 点击「切换面板」区域之外时收起下拉菜单。
  document.addEventListener("click", handleEventPanelOutsideClick);
});
onBeforeUnmount(() => {
  window.removeEventListener("message", onPluginIframeMessage);
  document.removeEventListener("click", handleEventPanelOutsideClick);
});

/**
 * postMessage 只能传可结构化克隆的数据。
 * activeMiniGame.publicState 来自 Vue reactive Proxy，直接 postMessage 会抛
 * `Failed to execute 'postMessage': #<Object> could not be cloned`，
 * 导致插件 iframe 永远收不到状态（一直停在初始画面）。这里统一深拷贝成纯对象。
 */
function toClonable<T>(value: T): T {
  try {
    return JSON.parse(JSON.stringify(value ?? null)) as T;
  } catch {
    return null as T;
  }
}

/** 把最新插件游戏状态推送给 iframe（game.html 内部监听 tf_plugin_state）。
 * 优先用实时 tick 镜像 pluginLiveState，初始选人阶段回退到 activeMiniGame.publicState。 */
function pushPluginStateToIframe() {
  const game = activeMiniGame.value;
  // 原来只允许 gameType === "plugin"，导致 field_survival 等 manifest.type 直接下发时状态推不进去。
  // 放宽条件：有 pluginMinigameView（iframe 已挂载）时即推送，不管 gameType 是 "plugin" 还是 "field_survival"。
  if (!game || !pluginMinigameView.value) return;
  const publicState: any = game.publicState || {};
  // ★ 2026-11-17：镜像必须属于当前 scope 才可信——旧会话的 tick 镜像
  //   （如卡死的 over 屏）一律丢弃，回退 publicState.plugin_state。
  const live = pluginLiveStateScope === realtimeScopeKey.value ? pluginLiveState.value : null;
  const state = live?.state ?? publicState.plugin_state;
  const actions = live?.actions ?? publicState.plugin_actions ?? [];
  const response = live?.response ?? String(publicState.plugin_response || "");
  if (!state) return;
  const frame = pluginIframeEl.value;
  if (!frame?.contentWindow) return;
  try {
    frame.contentWindow.postMessage(
      {
        type: "tf_plugin_state",
        state: toClonable(state),
        actions: toClonable(actions),
        response,
        // ★ 2026-12-20：动作队列积压指标（waitMs / execMs / depth）→ 插件 HUD 显示「积压」
        // ★★ 2026-12-21 修复「开始游戏」20 秒超时：
        //   __rt 来自 pluginLiveState（深 ref）→ 是 Vue 响应式 Proxy，**不能结构化克隆**。
        //   原先直接透传导致每次 postMessage 抛 DataCloneError（被下面的 catch 静默吞掉），
        //   插件 iframe 永远收不到 tf_plugin_state → 选人页角色为空 + 开始游戏超时。
        //   这里和其他字段一样先深拷贝成纯对象。
        __rt: live?.rt ? toClonable(live.rt) : undefined,
      },
      "*",
    );
  } catch (err) {
    // ★ 2026-12-21：不能静默。postMessage 失败 = 插件收不到任何状态（表现为
    //   「开始超时」/ 画面永远停在初始态），必须让控制台可见，否则问题会被完全掩盖。
    console.error("[aiGame][plugin] postMessage 失败（插件将收不到状态）:", err);
    WebDebugLogUtil.log("[aiGame][plugin] postMessage 失败", { err: String(err) });
  }
}

watch(
  () => activeMiniGame.value?.publicState,
  () => pushPluginStateToIframe(),
  { deep: true, immediate: true },
);

/**
 * 监听小游戏面板视图变化，便于排查"为什么小游戏面板出现或消失"。
 */
watch(
  activeMiniGame,
  (game) => {
    WebDebugLogUtil.log("[aiGame][miniGame] activeMiniGame changed", game ? {
      gameType: game.gameType,
      status: game.status,
      phase: game.phase,
      pendingExit: game.pendingExit,
      acceptsTextInput: game.acceptsTextInput,
    } : null);
  },
  { deep: true, immediate: true },
);

interface BattleEnemy {
  enemyId: string
  name?: string
  isRoleEnemy: boolean
  description?: string
  level?: number
  hp?: number | undefined
  maxHp?: number
  mp?: number
  maxMp?: number
  avatarPath?: string
  avatarBgPath?: string
  avatarDurationMs?: number
  avatarFirstFramePath?: string
}
const battleEnemies = computed<BattleEnemy[]>(() => {
  const game = activeMiniGame.value;
  if (!game || game.gameType !== "battle") return [];
  return battleEnemiesFromMiniGame(game.publicState);
});
watch(() => activeMiniGame.value?.gameType || "", () => {
  // 小游戏面板默认折叠，用户手动点击"展开"才显示。
  miniGamePanelExpanded.value = false;
});

const playMode = ref<"live" | "history" | "tips" | "setting">("live");
const playbackCursor = ref(0);
const playbackPlaying = ref(false);
// 观看模式视图模式：list = 列表式逐条堆叠；single = 单台词大屏（只显示当前 cursor 那一条）
const playbackViewMode = ref<"list" | "single">("list");
let playbackRunId = 0;
const isSessionPlaybackMode = computed(() => !store.state.debugMode && store.state.sessionViewMode === "playback");
const inputMode = ref<"voice" | "text">("text");

// ========== @/# 触发面板 ==========
const mentionActive = ref(false);
const mentionSearch = ref("");
const mentionPosition = ref({ bottom: 0, left: 0 });
const mentionSelectedIndex = ref(0);
const mentionTriggerPos = ref(0);

// # 命令触发状态
const commandActive = ref(false);
const commandSearch = ref("");
const commandTriggerPos = ref(0);

type CommandOption = {
  id: string;
  label: string;
  desc: string;
  icon: string;
  prefix?: string; // 默认 '#'，空字符串表示不带前缀
};
// # 命令选项列表（基础内置项）
const baseCommandOptions: CommandOption[] = [
  { id: "mini_game", label: "小游戏", desc: "触发小游戏", icon: "🎮" },
  { id: "battle", label: "战斗", desc: "进入战斗", icon: "⚔️" },
  { id: "fishing", label: "钓鱼", desc: "开始钓鱼", icon: "🎣" },
  { id: "cultivation", label: "修炼", desc: "开始修炼", icon: "🧘" },
  { id: "mining", label: "挖矿", desc: "去挖矿（矿产、植物、宝物）", icon: "⛏️" },
  { id: "change_mineral", label: "改矿品", desc: "切换挖矿目标", icon: "🔄" },
  { id: "alchemy", label: "炼药", desc: "炼制药剂", icon: "🧪" },
  { id: "exit", label: "退出", desc: "退出当前小游戏", icon: "🚪" },
  { id: "sell", label: "卖出", desc: "卖出物品换钱", icon: "💰" },
  { id: "shop", label: "商城", desc: "打开系统商城", icon: "🏪" },
  { id: "inventory", label: "背包", desc: "查看背包", icon: "🎒" },
  { id: "status", label: "状态", desc: "查看状态", icon: "📊" },
  { id: "map", label: "地图", desc: "查看地图", icon: "🗺️" },
  { id: "quest", label: "任务", desc: "查看任务", icon: "📜" },
   { id: "action_input", label: "()", desc: "行为输入", icon: "🎬", prefix: ""  },
];

// 插件运行时贡献的命令（来自 manifest.contributes.sidebar）
// 协议：插件命令的 insertText 由 composable 预先拼好（已含 #前缀和尾随空格）
type PluginCommandOption = CommandOption & { insertText?: string; pluginId?: string; sourceId?: string; isPlugin?: boolean };

const commandOptions = computed<(CommandOption | PluginCommandOption)[]>(() => {
  const list: (CommandOption | PluginCommandOption)[] = [...baseCommandOptions];
  const sidebar = pluginRuntime.sidebarCommands.value;
  if (sidebar.length > 0) {
    // 插件分组用同构的 CommandOption 表示，但额外带 insertText/isPlugin 字段
    list.push({ id: "_plugin_section", label: "── 插件 ──", desc: "", icon: "🧩" });
    for (const s of sidebar) {
      list.push({
        id: s.id,
        label: s.label,
        desc: s.desc,
        icon: s.icon,
        insertText: s.insertText,
        pluginId: s.pluginId,
        sourceId: s.sourceId,
        isPlugin: true,
      } as PluginCommandOption);
    }
  }
  return list;
});

// 根据搜索词过滤命令
const filteredCommandOptions = computed(() => {
  const list = commandOptions.value;
  const search = commandSearch.value.trim().toLowerCase();
  // 分隔线永远保留
  if (!search) return list;
  return list.filter(c =>
    c.label.toLowerCase().includes(search) ||
    c.desc.toLowerCase().includes(search) ||
    c.id.toLowerCase().includes(search)
  );
});

// 可被 @ 的角色列表（排除玩家自身）
const mentionableRoles = computed(() => {
  return roleCards.value.filter((r) => r.roleType !== "player" && r.name);
});

// 根据搜索词过滤角色
const filteredMentionRoles = computed(() => {
  const search = mentionSearch.value.trim().toLowerCase();
  if (!search) return mentionableRoles.value;
  return mentionableRoles.value.filter((r) => r.name.toLowerCase().includes(search));
});

// 处理输入框的 @ / # 触发
function handleMentionInput(e: Event) {
  const textarea = e.target as HTMLTextAreaElement;
  const text = textarea.value;
  const cursorPos = textarea.selectionStart;

  const textBeforeCursor = text.substring(0, cursorPos);

  // 查找最后一个 @ 和 #
  const lastAtIndex = textBeforeCursor.lastIndexOf("@");
  const lastHashIndex = textBeforeCursor.lastIndexOf("#");

  // 检查触发符后是否有空格
  const atAfter = lastAtIndex >= 0 ? textBeforeCursor.substring(lastAtIndex + 1) : "";
  const hashAfter = lastHashIndex >= 0 ? textBeforeCursor.substring(lastHashIndex + 1) : "";
  const atValid = lastAtIndex >= 0 && !/\s/.test(atAfter);
  const hashValid = lastHashIndex >= 0 && !/\s/.test(hashAfter);

  // 隐藏所有面板
  mentionActive.value = false;
  commandActive.value = false;

  if (atValid && (!hashValid || lastAtIndex > lastHashIndex)) {
    // @ 角色提及
    mentionActive.value = true;
    mentionSearch.value = atAfter;
    mentionTriggerPos.value = lastAtIndex;
    mentionSelectedIndex.value = 0;
    showMentionDropdown(textarea);
  } else if (hashValid) {
    // # 命令
    commandActive.value = true;
    commandSearch.value = hashAfter;
    commandTriggerPos.value = lastHashIndex;
    mentionSelectedIndex.value = 0;
    showMentionDropdown(textarea);
  }
}

function showMentionDropdown(textarea: HTMLTextAreaElement) {
  nextTick(() => {
    const rect = textarea.getBoundingClientRect();
    mentionPosition.value = {
      bottom: window.innerHeight - rect.top + 8,
      left: rect.left,
    };
  });
}

// 处理键盘事件 - @/# 面板
function handleMentionKeydown(e: KeyboardEvent) {
  if (!mentionActive.value && !commandActive.value) return;

  if (e.key === "Escape") {
    mentionActive.value = false;
    commandActive.value = false;
    return;
  }

  // 上下键导航
  const isCommand = commandActive.value;
  const items = isCommand ? filteredCommandOptions.value : filteredMentionRoles.value;

  if (e.key === "ArrowDown") {
    e.preventDefault();
    mentionSelectedIndex.value = (mentionSelectedIndex.value + 1) % items.length;
  } else if (e.key === "ArrowUp") {
    e.preventDefault();
    mentionSelectedIndex.value = (mentionSelectedIndex.value - 1 + items.length) % items.length;
  } else if (e.key === "Enter" && items.length > 0) {
    e.preventDefault();
    const idx = mentionSelectedIndex.value;
    if (commandActive.value) {
      selectCommand(filteredCommandOptions.value[idx]);
    } else if (mentionActive.value) {
      selectMentionRole(filteredMentionRoles.value[idx]);
    }
  }
}

// 选择角色
function selectMentionRole(role: StoryRole) {
  const textarea = document.querySelector<HTMLTextAreaElement>(".play-textarea.mention-active");
  if (!textarea) return;

  const text = store.state.sendText;
  const cursorPos = textarea.selectionStart;

  // 找到触发 @ 的位置
  const textBeforeCursor = text.substring(0, cursorPos);
  const lastAtIndex = textBeforeCursor.lastIndexOf("@");

  // 替换 @ 及后面的搜索文字为 @角色名
  const textBeforeAt = text.substring(0, lastAtIndex);
  const textAfterCursor = text.substring(cursorPos);
  const selectedName = role.name;

  store.state.sendText = textBeforeAt + "@" + selectedName + " " + textAfterCursor;

  // 关闭面板并聚焦
  mentionActive.value = false;

  nextTick(() => {
    const newPos = lastAtIndex + selectedName.length + 2; // +2 是因为 @ 和后面的空格
    textarea.focus();
    textarea.setSelectionRange(newPos, newPos);
  });
}

function selectCommand(cmd: CommandOption | PluginCommandOption) {
  const textarea = document.querySelector<HTMLTextAreaElement>(".play-textarea.mention-active");
  if (!textarea) return;

  // 插件命令：用 prebuilt insertText 直接写入输入框 + 自动发送（与 #野外生存 同构）
  const pluginCmd = cmd as PluginCommandOption;
  if (pluginCmd.isPlugin && pluginCmd.insertText) {
    const cursorPos = textarea.selectionStart;
    store.state.sendText =
      store.state.sendText.substring(0, commandTriggerPos.value) +
      pluginCmd.insertText +
      store.state.sendText.substring(cursorPos);
    commandActive.value = false;

    // 自动发送：等下一个 tick 让 Vue 响应 sendText 变更，再走正常 submit 链路
    nextTick(() => {
      void submit();
    });
    return;
  }

  const cursorPos = textarea.selectionStart;
  const prefix = cmd.prefix ?? "#";                 // 行为类走这里 → ""
  const insert = prefix ? `${prefix}${cmd.label} ` : `${cmd.label} `;

  // 从 '#' 的位置开始整段替换，用户顺手打的搜索字也会被一起清掉
  store.state.sendText =
    store.state.sendText.substring(0, commandTriggerPos.value) +
    insert +
    store.state.sendText.substring(cursorPos);

  commandActive.value = false;

  nextTick(() => {
    const newPos = commandTriggerPos.value + insert.length;
    textarea.focus();
    textarea.setSelectionRange(newPos, newPos);
  });
}

// 点击其他地方关闭面板
function handleMentionBlur() {
  setTimeout(() => {
    mentionActive.value = false;
    commandActive.value = false;
  }, 150);
}

// ========== 安卓设备模式检测 ==========
const isAndroidDevice = ref(false);
function checkAndroidDevice() {
  const urlParams = new URLSearchParams(window.location.search);
  const deviceParam = urlParams.get("device");
  // 默认为非安卓
  isAndroidDevice.value = false;
  if (deviceParam === "pc" || deviceParam === "desktop") {
    isAndroidDevice.value = false;
    return;
  }
  if (deviceParam === "mobile") {
    isAndroidDevice.value = true;
    return;
  }
  if (typeof (window as any).Android !== "undefined") {
    isAndroidDevice.value = true;
    return;
  }
  const ua = navigator.userAgent.toLowerCase();
  if (ua.includes("android") && (ua.includes("mobile") || ua.includes("toonflow"))) {
    isAndroidDevice.value = true;
  }
}
// 复用 messageViewport（已绑定 .play-thread），监听滚动实现瀑布式加载
function setupHistoryScrollListener() {
  const el = messageViewport.value;
  if (!el) return;
  el.addEventListener("scroll", historyScrollHandler, { passive: true });
}

function cleanupHistoryScrollListener() {
  const el = messageViewport.value;
  if (historyScrollHandler && el) {
    el.removeEventListener("scroll", historyScrollHandler);
  }
}

// 滚动到顶部时触发加载更多（复用 messageViewport ref）
// 用一个"必须先向下滚动再向上滚才能触发"的策略避免死循环：
// - 加载完成后，scrollTop 自然回到接近 0，会再次触发 scroll event
// - 只有当用户曾经向下滚动（"离开过顶部"），再滚回来时，才允许触发加载
let lastTriggerAt = 0;
let hasScrolledAwayFromTop = false;
const TOP_TRIGGER_THRESHOLD = 50;
const AWAY_FROM_TOP_THRESHOLD = 120;
const historyScrollHandler = () => {
  const el = messageViewport.value;
  if (!el) return;
  if (el.scrollTop > AWAY_FROM_TOP_THRESHOLD) {
    hasScrolledAwayFromTop = true;
    return;
  }
  if (el.scrollTop > TOP_TRIGGER_THRESHOLD) {
    // 处于中间区：取消"已离开顶部"标记，但不触发加载
    return;
  }
  // 已经在顶部：只有当用户曾经离开过顶部，这次滚回来才触发
  if (!hasScrolledAwayFromTop) return;
  if (!store.state.sessionHasMoreHistory) return;
  if (store.state.sessionHistoryLoading) return;
  const now = Date.now();
  if (now - lastTriggerAt < 800) return;
  hasScrolledAwayFromTop = false; // 触发后立即重置，避免反复触发
  lastTriggerAt = now;
  store.loadMoreSessionHistory().then(() => {
    nextTick(() => {
      // 新消息已经 unshift 到列表头部，加载完成后无需调整滚动位置
    });
  });
};

onMounted(() => {
  checkAndroidDevice();
  startWorldClockPolling();
  // 加载当前用户已启用的插件（注入命令面板 / 暴露 minigame）
  void pluginRuntime.reload();
  // 监听插件版本号变化：插件管理弹窗里安装/卸载/启停后会自增
  watch(
    () => store.state.pluginRuntimeVersion,
    () => void pluginRuntime.reload(true),
  );
  // 监听原生语音识别事件
  if (isAndroidDevice.value) {
    window.addEventListener("speechstart", onNativeSpeechStart);
    window.addEventListener("speechpartial", onNativeSpeechPartial);
    window.addEventListener("speechresult", onNativeSpeechResult);
    window.addEventListener("speecherror", onNativeSpeechError);
    window.addEventListener("speechend", onNativeSpeechEnd);
    window.addEventListener("permission-granted", onPermissionGranted);
    window.addEventListener("permission-denied", onPermissionDenied);
  }
});

onBeforeUnmount(() => {
  if (isAndroidDevice.value) {
    window.removeEventListener("speechstart", onNativeSpeechStart);
    window.removeEventListener("speechpartial", onNativeSpeechPartial);
    window.removeEventListener("speechresult", onNativeSpeechResult);
    window.removeEventListener("speecherror", onNativeSpeechError);
    window.removeEventListener("speechend", onNativeSpeechEnd);
    window.removeEventListener("permission-granted", onPermissionGranted);
    window.removeEventListener("permission-denied", onPermissionDenied);
  }
  stopWorldClockPolling();
  cleanupHistoryScrollListener();
  window.removeEventListener("message", onPluginIframeMessage);
});

let pendingAndroidVoiceMode: "dialogue" | "action" | "scene" | null = null;

function onNativeSpeechStart() {
  // 已在 onAndroidVoiceStart 中设置，这里不需要重复
}

function onNativeSpeechPartial(e: Event) {
  const detail = (e as CustomEvent).detail;
  if (detail) androidVoiceText.value = detail;
}

async function onNativeSpeechResult(e: Event) {
  const detail = (e as CustomEvent).detail;
  if (detail) {
    try {
      // detail 是原生传过来的 WAV base64，传给后端转写接口
      const text = await store.transcribeRuntimeVoice(detail, store.state.currentSessionId);
      // 识别完成立刻清 UI，别等 submit()，不然会卡"识别中"
      voiceListening.value = false;
      voiceTranscribing.value = false;
      resetVoiceHoldState();
      if (!text) {
        store.state.notice = "语音识别未返回文本";
        return;
      }
      const finalText = wrapVoiceText(text, pendingAndroidVoiceMode);
      pendingAndroidVoiceMode = null;
      store.state.sendText = finalText;
      await submit();
    } catch (error: any) {
      voiceListening.value = false;
      voiceTranscribing.value = false;
      resetVoiceHoldState();
      store.state.notice = `语音识别失败: ${error?.message || "未知错误"}`;
    }
  } else {
    voiceListening.value = false;
    voiceTranscribing.value = false;
    resetVoiceHoldState();
  }
}

function onNativeSpeechError(e: Event) {
  const detail = (e as CustomEvent).detail;
  // 对常见错误给友好提示
  const msgMap: Record<string, string> = {
    too_short: "录音时间太短",
    permission: "麦克风权限未授权",
    start_failed: "无法启动录音",
    encode_failed: "音频编码失败",
    network: "网络错误，请重试"
  };
  store.state.notice = msgMap[detail] || `语音识别失败: ${detail}`;
  voiceListening.value = false;
  voiceTranscribing.value = false;
  resetVoiceHoldState();
}

function onNativeSpeechEnd() {
  voiceListening.value = false;
}

function onPermissionGranted() {
  (window as any).Android?.startSpeech();
}

function onPermissionDenied() {
  voiceListening.value = false;
  store.state.notice = "需要麦克风权限才能使用语音输入";
}

// 等待安卓麦克风权限授权完成（系统级权限，非 web 层）
function ensureMicPermission(): Promise<boolean> {
  const android = (window as any).Android;
  if (!android) {
    return Promise.resolve(true);
  }
  return new Promise((resolve) => {
    let resolved = false;
    const onGrant = () => {
      if (!resolved) {
        resolved = true;
        window.removeEventListener("permission-granted", onGrant);
        window.removeEventListener("permission-denied", onDeny);
        resolve(true);
      }
    };
    const onDeny = () => {
      if (!resolved) {
        resolved = true;
        window.removeEventListener("permission-granted", onGrant);
        window.removeEventListener("permission-denied", onDeny);
        resolve(false);
      }
    };
    window.addEventListener("permission-granted", onGrant);
    window.addEventListener("permission-denied", onDeny);
    android.requestMicPermission();
  });
}

// 安卓语音模式：dialogue(台词/黑色), action(动作/白色), scene(场景/白色)
const androidVoiceMode = ref<"dialogue" | "action" | "scene" | null>(null);
// androidSubmitting 已提前到上方声明，避免 watch 里 TDZ
const androidVoiceStartX = ref(0);
const androidVoiceStartY = ref(0);
const androidVoiceText = ref("");

const androidVoiceBtnText = computed(() => {
  if (voiceTranscribing.value) return "识别中...";
  if (voiceHoldCancelPending.value) return "松开取消";
  if (androidVoiceMode.value === "action") return "动作: (xxx)";
  if (androidVoiceMode.value === "scene") return "场景: [xxx]";
  if (voiceListening.value) return androidVoiceText.value || "松开发送";
  if (androidSubmitting.value || currentRuntimeInputStatus.value === "sending" || sessionRuntimeStageText.value) return androidInputHint.value;
  return "按住说话";
});

const androidVoiceTip = computed(() => {
  if (voiceHoldCancelPending.value) return "松开取消";
  if (androidVoiceMode.value === "action") return "动作模式：(xxx) · 上移取消，侧移输入(台词)";
  if (androidVoiceMode.value === "scene") return "场景模式：[xxx] · 上移取消，侧移输入(台词)";
  return "上移取消，侧移输入(动作、场景)";
});

function onAndroidVoiceStart(e: PointerEvent) {
  if (e.cancelable) e.preventDefault();

  if (voiceTranscribing.value) {
    store.state.notice = "上一段语音还在识别中，请稍候";
    return;
  }
  if (!canPlayerInput.value) {
    store.state.notice = runtimeProgressHint.value || "AI 正在生成，请稍候";
    return;
  }

  (e.target as HTMLElement).setPointerCapture(e.pointerId);

  androidVoiceStartX.value = e.clientX;
  androidVoiceStartY.value = e.clientY;
  androidVoiceMode.value = null;
  androidVoiceText.value = "";
  voiceHoldCancelPending.value = false;
  pendingAndroidVoiceMode = null;
  // 立即进入录音态
  voiceListening.value = true;
  // 统一使用 H5 的 WebAudio API 录音
  startVoiceRecognition();
}

function onAndroidVoiceMove(e: PointerEvent) {
  if (!voiceListening.value) return;
  const deltaX = e.clientX - androidVoiceStartX.value;
  const deltaY = androidVoiceStartY.value - e.clientY;
  const threshold = 60;

  // 上滑取消
  if (deltaY > threshold) {
    voiceHoldCancelPending.value = true;
    androidVoiceMode.value = null;
    return;
  }

  voiceHoldCancelPending.value = false;

  // 右滑 -> 动作模式
  if (deltaX > threshold) {
    androidVoiceMode.value = "action";
  }
  // 左滑 -> 场景模式
  else if (deltaX < -threshold) {
    androidVoiceMode.value = "scene";
  }
  // 中间 -> 台词模式
  else {
    androidVoiceMode.value = null;
  }
}

function onAndroidVoiceEnd(e: PointerEvent) {
  if (!voiceListening.value) return;

  (e.target as HTMLElement).releasePointerCapture(e.pointerId);

  const mode = androidVoiceMode.value;
  const cancelled = voiceHoldCancelPending.value;

  if (cancelled) {
    // 取消录音
    discardNextRecording = true;
    stopVoiceRecognition();
  } else {
    // 停止录音并发送
    pendingAndroidVoiceMode = mode;
    // 调试：显示捕获到的模式
    store.state.notice = `录音结束，模式：${mode || "台词"}`;
    stopVoiceRecordingAndTranscribe();
  }

  voiceHoldCancelPending.value = false;
  androidVoiceMode.value = null;
}

// 修改语音识别结果处理，根据模式包裹文字
function wrapVoiceText(text: string, mode: "dialogue" | "action" | "scene" | null): string {
  if (mode === "action") return `(${text})`;
  if (mode === "scene") return `[${text}]`;
  return text;
}

const autoVoice = ref(readPlayAutoVoicePreference());
const voiceListening = ref(false);
const voiceTranscribing = ref(false);
const voiceHoldActive = ref(false);
const voiceHoldCancelPending = ref(false);
const voiceHoldStartY = ref(0);
const voiceHoldPointerId = ref<number | null>(null);
const settingRoleId = ref("");
const settingModePickerOpen = ref(false);
const eventProgressOpen = ref(true);
// ★ 激活的世界书（阶段2 debug）：实时观察本轮注入了哪些世界书条目
//   数据来自 /game/storyInfo 返回（后端编排时写入 state.vars，storyInfo 读出），不走 /game/orchestration
const worldBookOpen = ref(false);
const shopPanelOpen = ref(false);
const shopPanelData = computed(() => store.state.shopPanel);
// ★ 商城面板：商品可点击购买，类别可点击筛选，"换一批"翻页
const shopItemPage = ref(1);
const SHOP_ITEM_PAGE_SIZE = 4;
const shopItemFilter = ref<string>(""); // 当前选中的类别 key；空=全部
// ★ 背包面板：物品 + 卖出/整理
const inventoryPendingName = ref<string>("");
const inventoryConsolidating = ref(false);
const inventoryLastResult = ref<{ items: string[]; money?: number; sellPrice?: number; narration?: string } | null>(null);
// 卖出数量输入框：每个物品名 → 用户输入的售出数量
const inventorySellQtys = reactive<Record<string, number>>({});

/** 解析 "银鲤×4"、"银鲤×4（备注）"、"短刀（备注）"、"短刀" → {name, amount}。
 * 与后端 miniGameInventoryAction.ts 的 parseItemName 保持一致。*/
function parseInventoryItem(raw: string): { name: string; amount: number; raw: string } {
  const s = String(raw || "").trim();
  if (!s) return { name: "", amount: 0, raw: s };
  // 名称×N + 可选括号备注
  const m = s.match(/^(.+?)\s*[×x*]\s*(\d+)\s*([（(][^）)]*[)）])?\s*$/);
  if (m) return { name: m[1].trim(), amount: Number(m[2]), raw: s };
  // 名称 + 括号备注（无 ×N）
  const m2 = s.match(/^(.+?)\s*([（(][^）)]*[)）])\s*$/);
  if (m2) return { name: m2[1].trim(), amount: 1, raw: s };
  return { name: s, amount: 1, raw: s };
}

/** 从 sessionDetail.state.player.parameterCardJson.items 读物品列表 */
const inventoryItemList = computed(() => {
  // 优先用后端最近一次返回的 items（卖出/整理后立即准确）
  if (inventoryLastResult.value?.items && inventoryLastResult.value.items.length) {
    return inventoryLastResult.value.items.map((it: string) => parseInventoryItem(it));
  }
  const stateRoot = (store.state.sessionDetail?.state as any) || {};
  const player = stateRoot.player || stateRoot.playerRole || {};
  const card = player.parameterCardJson || {};
  const items = Array.isArray(card.items) ? card.items : [];
  return items.map((it: string) => parseInventoryItem(it));
});
const inventoryMoney = computed(() => {
  // 优先用后端最近一次返回的 money
  if (typeof inventoryLastResult.value?.money === "number") {
    return inventoryLastResult.value.money;
  }
  const stateRoot = (store.state.sessionDetail?.state as any) || {};
  const player = stateRoot.player || stateRoot.playerRole || {};
  const card = player.parameterCardJson || {};
  return Number(card.money || 0);
});

function onInventoryQtyInput(name: string, ev: Event) {
  const v = Number((ev.target as HTMLInputElement).value || 0);
  inventorySellQtys[name] = v;
}

async function sellInventoryItem(item: { name: string; amount: number }) {
  if (inventoryPendingName.value) return;
  const sessionId = store.state.currentSessionId;
  if (!sessionId) {
    store.state.notice = "没有进行中的会话";
    return;
  }
  // 读取输入框数量，默认 1，上限 = 物品剩余数量
  const inputQty = Number(inventorySellQtys[item.name] || 1);
  const quantity = Math.max(1, Math.min(item.amount, Math.floor(inputQty) || 1));
  inventoryPendingName.value = item.name;
  try {
    const data = await store.api.miniGameInventoryAction({
      sessionId,
      action: { type: "sell", itemName: item.name, quantity },
    });
    if (data?.items) {
      inventoryLastResult.value = {
        items: data.items,
        money: data.money,
        sellPrice: data.sellPrice,
        narration: data.narration,
      };
      // 卖出后清空该物品的输入数量
      delete inventorySellQtys[item.name];
      // 同步刷新 session state（让其他面板也拿到新物品/金钱）
      await refreshSessionDetail();
      // narration 弹框提示
      if (data.narration) store.state.notice = data.narration;
    }
  } catch (err) {
    store.state.notice = `卖出失败：${(err as Error)?.message || err}`;
  } finally {
    setTimeout(() => {
      if (inventoryPendingName.value === item.name) inventoryPendingName.value = "";
    }, 400);
  }
}

async function consolidateInventory() {
  if (inventoryConsolidating.value) return;
  const sessionId = store.state.currentSessionId;
  if (!sessionId) return;
  inventoryConsolidating.value = true;
  try {
    const data = await store.api.miniGameInventoryAction({
      sessionId,
      action: { type: "consolidate" },
    });
    if (data?.items) {
      inventoryLastResult.value = {
        items: data.items,
        money: data.money,
        narration: data.narration,
      };
      await refreshSessionDetail();
    }
  } catch (err) {
    store.state.notice = `整理失败：${(err as Error)?.message || err}`;
  } finally {
    inventoryConsolidating.value = false;
  }
}

/** 刷新当前 session 元数据到 store（保持 messages 已有内容） */
async function refreshSessionDetail() {
  if (!store.state.currentSessionId) return;
  try {
    const meta: any = await store.api.getSessionMeta(store.state.currentSessionId);
    if (meta && meta.sessionId) {
      // 用 applyLoadedSessionMeta 保留现有 messages，避免滚动丢失
      const sd: any = store.state.sessionDetail;
      const preservedMessages = sd?.messages || [];
      store.state.sessionDetail = {
        ...(meta as any),
        messages: preservedMessages,
      } as any;
    }
  } catch {
    // 静默
  }
}
// 购买中过渡：按钮文字变 "购买中..." 防重复点击
const pendingPurchaseName = ref<string>("");

const visibleShopItems = computed(() => {
  const data = shopPanelData.value;
  if (!data) return [];
  const all = Array.isArray(data.items) ? data.items : [];
  const filtered = shopItemFilter.value
    ? all.filter((it: any) => String(it.category || "") === shopItemFilter.value)
    : all;
  const start = (shopItemPage.value - 1) * SHOP_ITEM_PAGE_SIZE;
  return filtered.slice(start, start + SHOP_ITEM_PAGE_SIZE);
});
const shopItemTotalPages = computed(() => {
  const data = shopPanelData.value;
  if (!data) return 1;
  const all = Array.isArray(data.items) ? data.items : [];
  const filtered = shopItemFilter.value
    ? all.filter((it: any) => String(it.category || "") === shopItemFilter.value)
    : all;
  return Math.max(1, Math.ceil(filtered.length / SHOP_ITEM_PAGE_SIZE));
});

function selectShopCategory(catKey: string) {
  // 点类别：调轻量查询接口（不落消息），让 AI 列该类商品
  const label = shopPanelData.value?.categories?.find((c: any) => c.key === catKey)?.label || catKey;
  shopItemPage.value = 1;
  shopItemFilter.value = catKey;
  void shopQuickQuery(`看看 ${label} 类`);
}

function shopItemNextPage() {
  if (shopItemPage.value < shopItemTotalPages.value) shopItemPage.value += 1;
}
function shopItemPrevPage() {
  if (shopItemPage.value > 1) shopItemPage.value -= 1;
}
function refreshShopItems() {
  // "换一批"：调轻量查询接口，不走 addMessage
  shopItemPage.value = 1;
  shopItemFilter.value = "";
  void shopQuickQuery("#换一批");
}

function clickShopItem(item: { name: string; price: number; category?: string; desc?: string }) {
  // ★ 直接购买：走轻量接口，不落消息、不触发 streamlines
  // 按钮立即显示"购买中..."防重复；返回后用 AI narration 刷新面板顶部"商城开场"区
  if (pendingPurchaseName.value) return;
  const sessionId = store.state.currentSessionId;
  if (!sessionId) {
    store.state.notice = "没有进行中的会话";
    return;
  }
  pendingPurchaseName.value = item.name;
  const minPurchaseMs = 600; // 最短"购买中"显示时间，避免按钮文字闪一下
  const startedAt = Date.now();
  store.api.miniGameShopPurchase({
    sessionId,
    itemName: item.name,
    itemCategory: item.category,
    expectedPrice: item.price,
  })
    .then((data) => {
      if (data?.narration) {
        // 把 AI 老板回复同步到 sessionDetail.state.miniGame.session.public_state.narration
        // 这样 play-mini-game-panel 顶部"商城开场"会显示老板这句确认语
        const sd: any = store.state.sessionDetail;
        if (sd) {
          const nextState = (sd.state || {}) as Record<string, unknown>;
          const miniGameRoot = (nextState.miniGame || {}) as Record<string, any>;
          const sessionRoot = (miniGameRoot.session || {}) as Record<string, any>;
          const ps = (sessionRoot.public_state || {}) as Record<string, any>;
          ps.narration = data.narration;
          if (Array.isArray(data.items) && data.items.length) ps.items = data.items;
          sessionRoot.public_state = ps;
          miniGameRoot.session = sessionRoot;
          nextState.miniGame = miniGameRoot;
          sd.state = nextState;
        }
        store.state.shopPanel = {
          ...(store.state.shopPanel || { categories: [], items: [], source: "" }),
          narration: data.narration,
          items: Array.isArray(data.items) && data.items.length ? data.items : (store.state.shopPanel?.items || []),
        } as any;
        // 购买失败（action=free_chat）或购买成功（action=purchased）都弹框提示
        if (data.action === "free_chat" || data.action === "purchased") {
          store.state.notice = data.narration;
          // 购买成功时刷新 sessionDetail，让角色参数卡（背包/金钱）同步更新
          if (data.action === "purchased") refreshSessionDetail();
        }
      }
    })
    .catch((err) => {
      store.state.notice = `购买失败：${(err as Error)?.message || err}`;
    })
    .finally(() => {
      const elapsed = Date.now() - startedAt;
      const wait = Math.max(0, minPurchaseMs - elapsed);
      setTimeout(() => {
        if (pendingPurchaseName.value === item.name) pendingPurchaseName.value = "";
      }, wait);
    });
}

/**
 * 商城"轻量查询"：不落消息、不触发 streamlines，直接调 AI
 *   - 用于面板"换一批" / 点类别 / 点"查看 XX 多少钱" 等即时刷新
 *   - 结果写回 state.shopPanel + sessionDetail.state.miniGame.session.public_state
 */
const shopQueryPending = ref(false);
async function shopQuickQuery(input: string) {
  if (!input) return;
  if (shopQueryPending.value) {
    store.state.notice = "商城正在响应中，请稍候";
    return;
  }
  const sessionId = store.state.currentSessionId;
  if (!sessionId) {
    store.state.notice = "没有进行中的会话";
    return;
  }
  shopQueryPending.value = true;
  try {
    const data = await store.api.miniGameShopQuery({ sessionId, input });
    if (!data) {
      store.state.notice = "商城老板没听到，请再说一次";
      return;
    }
    applyShopQueryResult(data);
  } catch (err) {
    store.state.notice = `商城查询失败：${(err as Error)?.message || err}`;
  } finally {
    shopQueryPending.value = false;
  }
}

/**
 * 把轻量查询结果同步到 state.shopPanel + sessionDetail.state.miniGame.session.public_state，
 * 触发 activeMiniGame computed 重算 → mini-game-panel 立即刷新商品/类别
 */
function applyShopQueryResult(data: { categories?: any[]; items?: any[]; narration?: string; action?: string }) {
  const categories = Array.isArray(data.categories) ? data.categories : [];
  const items = Array.isArray(data.items) ? data.items : [];
  const narration = typeof data.narration === "string" ? data.narration : "";
  const ps = { categories, items, narration, last_query: "" };
  // 顶层 state.shopPanel
  store.state.shopPanel = { categories, items, narration, source: "shop_query" };
  // sessionDetail.state.miniGame.session.public_state（activeMiniGame 来源）
  const sd: any = store.state.sessionDetail;
  if (sd) {
    const nextState = (sd.state || {}) as Record<string, unknown>;
    const miniGameRoot = (nextState.miniGame || {}) as Record<string, any>;
    const sessionRoot = (miniGameRoot.session || {}) as Record<string, any>;
    sessionRoot.public_state = ps;
    miniGameRoot.session = sessionRoot;
    nextState.miniGame = miniGameRoot;
    sd.state = nextState;
  }
}

function toggleShopPanel() {
  shopPanelOpen.value = !shopPanelOpen.value;
  // 打开面板时，若有数据，自动滚到面板位置
  if (shopPanelOpen.value) {
    nextTick(() => {
      const el = document.querySelector(".play-inline-card--shop");
      if (el) el.scrollIntoView({ behavior: "smooth", block: "nearest" });
    });
  }
}
const worldBookPage = ref(1);
const WORLD_BOOK_PAGE_SIZE = 5;
const activatedWorldBookList = computed(() => store.state.activatedWorldBook || []);
const worldBookTotalPages = computed(() => Math.max(1, Math.ceil(activatedWorldBookList.value.length / WORLD_BOOK_PAGE_SIZE)));
const visibleWorldBookItems = computed(() => {
  const start = (worldBookPage.value - 1) * WORLD_BOOK_PAGE_SIZE;
  return activatedWorldBookList.value.slice(start, start + WORLD_BOOK_PAGE_SIZE);
});
function toggleWorldBook() {
  worldBookOpen.value = !worldBookOpen.value;
  // 每次展开重置到第一页
  if (worldBookOpen.value) worldBookPage.value = 1;
}
function worldBookPrev() {
  if (worldBookPage.value > 1) worldBookPage.value -= 1;
}
function worldBookNext() {
  if (worldBookPage.value < worldBookTotalPages.value) worldBookPage.value += 1;
}
// 新一轮编排结果到来时，重置分页到第一页
watch(() => store.state.activatedWorldBook, () => { worldBookPage.value = 1; });
const helpOpen = ref(false);
const roleDetailKey = ref("");
const roleDetail = computed<StoryRole | null>(() => {
  if (!roleDetailKey.value) return null;
  return roleCards.value.find((item) => (item.id || `${item.roleType}:${item.name}`) === roleDetailKey.value) || null;
});
const roleParameterRawOpen = ref(false);
const chapterDetailOpen = ref(true);
const enemyStatusOpen = ref(false);
const roleCopyHint = ref("");
const menuOpen = ref(false);
const menuMessage = ref<MessageItem | null>(null);
const menuX = ref(0);
const menuY = ref(0);
const pressTimer = ref<number | null>(null);
const menuVisibleHint = ref("");
const currentLiveMessage = computed(() => {
  // 观看模式 + 单台词观看：currentLive 指向 cursor 那一条，让大图头像 + 单卡片 UI 复用游玩模式
  if (playMode.value === "history") {
    if (isSessionPlaybackMode.value && playbackViewMode.value === "single") {
      return playbackMessages.value[playbackCursor.value] || null;
    }
    return null;
  }
  return displayMessages.value[displayMessages.value.length - 1] || null;
});
const currentLiveFigureRole = computed(() => {
  const message = currentLiveMessage.value;
  if (!message || isRuntimeRetryMessage(message)) return null;
  return messageAvatarRole(message);
});
WebDebugLogUtil.log(WEBP_LOG_TAGS.extract, "currentLiveFigureRole：", currentLiveFigureRole);
const currentLiveFigureFgPath = computed(() => roleAvatarForeground(currentLiveFigureRole.value));
const avatarFirstFramePath = computed(() => roleAvatarForeground(currentLiveFigureRole.value));
const avatarDurationMs = computed(() => roleAvatarForeground(currentLiveFigureRole.value));
const messageViewport = ref<HTMLElement | null>(null);

let speechRecognition: any = null;
let mediaRecorder: MediaRecorder | null = null;
let mediaStream: MediaStream | null = null;
let mediaChunks: Blob[] = [];
let discardNextRecording = false;
let chapterBgmPlayer: HTMLAudioElement | null = null;
let currentChapterBgmObjectUrl = "";
// 语音播放相关变量已移至 orchestrationVoiceFlow.ts
/** 播放锁已移除：根因是 Watch2 在 voicing 状态时强制改为 waiting_next，
 *  导致语音播放期间就触发下一轮编排，新台词到达后 stopRuntimeVoicePlayback
 *  打断当前语音。修复 Watch2 后不再需要此锁。 */
const revealedMessages = ref<MessageItem[]>([]);

function resetVoiceHoldState() {
  voiceHoldActive.value = false;
  voiceHoldCancelPending.value = false;
  voiceHoldPointerId.value = null;
}

// 用 message.id 拼接，避免 message.content/meta 频繁更新触发 watcher 重启。
// 只关心"哪些消息 ID 出现在列表里"，不关心每条消息内部字段变化。
const liveMessageKeys = computed(() => messages.value.map((m) => String(m.id)).join("|"));
const liveMessageProgressFingerprint = computed(() => messages.value.map((message) => [
  messageUiKey(message),
  messageDisplayContent(message),
  isStreamingRuntimeMessage(message) ? "1" : "0",
  runtimeStreamSentences(message).join("||"),
].join("_")).join("|"));
const playbackMessages = computed(() => messages.value.filter((message) => !isRuntimeRetryMessage(message)));
const latestPendingPlayerMessage = computed(() => {
  const list = conversationMessages();
  for (let index = list.length - 1; index >= 0; index -= 1) {
    const message = list[index];
    if (isLocalPendingPlayerMessage(message)) {
      return message;
    }
  }
  return null;
});
const displayMessages = computed(() => {
  if (playMode.value === "history") {
    // 观看模式
    if (isSessionPlaybackMode.value) {
      // 单条模式：只显示 cursor 指向的那一条台词
      if (playbackViewMode.value === "single") {
        const current = playbackMessages.value[playbackCursor.value];
        return current ? [current] : [];
      }
      // 列表模式：显示从 0 到 cursor 的所有台词，让"看到的内容 = 进度条位置"
      const limit = Math.max(0, Math.min(playbackCursor.value + 1, playbackMessages.value.length));
      return playbackMessages.value.slice(0, limit);
    }
    return messages.value;
  }
  const pendingPlayerMessage = latestPendingPlayerMessage.value;
  if (pendingPlayerMessage) {
    return [pendingPlayerMessage];
  }
  return revealedMessages.value.slice(-1);
});
const latestRevealedMessage = computed(() => {
  const list = revealedMessages.value;
  return list.length ? list[list.length - 1] : null;
});

// 大头像的后端数据（avatarFirstFramePath 和精确时长）
const currentLiveFigureFirstFrame = computed(() => {
  return roleAvatarFirstFrame(currentLiveFigureRole.value);
});
const currentLiveFigureDurationMs = computed(() => {
  return roleAvatarDuration(currentLiveFigureRole.value);
});

// WebP 动画控制 - 用于大头像（动画播放 3 秒后定格）
// 注意：必须放在所有相关 computed 定义之后，避免循环依赖
const liveFigureAvatar = useWebpAvatar(currentLiveFigureFgPath, {
  playDuration: () => currentLiveFigureDurationMs.value || 3000,
  autoPlay: true,
  backendFirstFrameUrl: () => currentLiveFigureFirstFrame.value || undefined,
});


const liveFigureDisplayedPath = computed(() => unref(liveFigureAvatar.displayedPath));

const playStageStyle = computed(() => {
  // 轻微的暗角效果（四个角有淡淡的阴影）
  const vignette = "radial-gradient(circle at center, rgba(10, 21, 36, 0.05) 0%, rgba(10, 21, 36, 0.15) 70%, rgba(10, 21, 36, 0.2) 100%)";

  const layers = [];

  if (chapterBackgroundPath.value) {
    layers.push(`url("${chapterBackgroundPath.value}")`);
  } else {
    // 默认背景也使用轻微渐变
    layers.push("linear-gradient(180deg, rgba(19, 39, 69, 0.9) 0%, rgba(14, 32, 56, 0.95) 100%)");
  }

  // 暗角效果放在最上层
  layers.unshift(vignette);

  return {
    backgroundImage: layers.join(","),
    backgroundSize: "cover",
    backgroundPosition: "center",
    backgroundRepeat: "no-repeat"
  };
});
const playTitle = computed(() => currentWorld.value?.name || session.value?.title || store.state.debugSessionTitle || "当前故事");
const playSubtitle = computed(() => {
  const chapterTitle = normalizeChapterTitleLabel(
    currentChapter.value?.title || store.state.debugChapterTitle,
    currentChapter.value?.sort || undefined,
  );
  return store.state.debugMode ? `章节：${chapterTitle}（调试）` : `章节：${chapterTitle}`;
});
const playHandle = computed(() => {
  const role = roleCards.value.find((item) => item.roleType !== "player");
  return `@${role?.name || "故事角色"}`;
});
const playLikeCount = computed(() => Object.values(store.state.messageReactions).filter((item) => item === "like").length);
const statePreviewText = computed(() => {
  if (store.state.debugMode) return store.state.debugStatePreview || "{}";
  const state = session.value?.latestSnapshot?.state || session.value?.state || {};
  try {
    return JSON.stringify(state, null, 2);
  } catch {
    return String(state || "{}");
  }
});
const currentEventProgressText = computed(() => {
  const currentEvent = currentEventDigest.value;
  if (currentEvent && isChapterEventItem(currentEvent)) {
    const summary = scalarText(currentEvent.eventSummary) || "当前事件摘要待生成";
    return `事件 ${Number(currentEvent.eventIndex || 1)} · ${runtimeEventKindLabel(currentEvent.eventKind)} · ${runtimeEventStatusLabel(currentEvent.eventStatus)}：${summary}`;
  }
  const currentOutlineItem = visibleEventItems.value.find((item) => scalarText(item.eventStatus) === "active" || scalarText(item.eventStatus) === "waiting_input")
    || visibleEventItems.value[0]
    || null;
  if (!currentOutlineItem) return "当前章节事件尚未生成";
  return `事件 ${Number(currentOutlineItem.eventIndex || 1)} · ${runtimeEventKindLabel(currentOutlineItem.eventKind)} · ${runtimeEventStatusLabel(currentOutlineItem.eventStatus)}：${scalarText(currentOutlineItem.eventSummary) || "当前事件摘要待生成"}`;
});
const playbackMaxIndex = computed(() => Math.max(0, playbackMessages.value.length - 1));
const playbackCurrentMessage = computed(() => playbackMessages.value[playbackCursor.value] || null);
const playbackProgressLabel = computed(() => {
  if (!playbackMessages.value.length) return "暂无可回放台词";
  return `${playbackCursor.value + 1}/${playbackMessages.value.length} · ${messageTitle(playbackCurrentMessage.value)}`;
});
const playbackCanPlay = computed(() => playbackMessages.value.length > 0 && playbackCursor.value <= playbackMaxIndex.value);
const allowRoleView = computed(() => currentWorld.value?.settings?.allowRoleView !== false);
const canEditCurrentWorld = computed(() => store.canEditWorld(currentWorld.value));
const settingSelectedRole = computed(() => roleCards.value.find((item) => item.id === settingRoleId.value) || roleCards.value[0] || null);

/** 从 role_key_information 提取【当前行为】段（不含标签前缀） */
const settingRoleCurrentBehavior = computed(() => {
  const raw = settingSelectedRole.value?.parameterCardJson?.role_key_information || "";
  const matched = String(raw).match(/【当前行为】(.+)/);
  return matched ? (matched[1] || "").trim() : "";
});

/** role_key_information 去掉【当前行为】段后剩下的身份备注 */
const settingRoleIdentityNote = computed(() => {
  const raw = settingSelectedRole.value?.parameterCardJson?.role_key_information || "";
  return String(raw).replace(/【当前行为】.+$/, "").trim();
});

/** 走马灯速度：每字固定 0.12s，字多则久，速度恒定 */
const marqueeDuration = (text: string) => {
  const len = (text || "").length;
  return len ? Math.max(3, len * 0.05) : 8;
};

// 玩家行动提示器：动态拉取 3 条第一人称提示。
// 每次点 play-tip-fab 切到 tips 视图，或在 tips 视图下手动刷新时都会拉新的。
const tipOptions = ref<string[]>([]);
const tipsLoading = ref(false);

function defaultTipOptions(): string[] {
  const leadRole = roleCards.value.find((item) => item.roleType === "npc")?.name || currentChapter.value?.openingRole || "旁白";
  const chapterTitle = currentChapter.value?.title || "当前章节";
  return [
    `我想先观察${leadRole}在《${chapterTitle}》中的反应，再决定下一步。`,
    `直接推进当前章节目标，别再绕路。`,
    `你先给我一个稳妥方案，我按方案执行。`,
  ];
}

async function refreshPlayTips() {
  if (tipsLoading.value) return;
  tipsLoading.value = true;
  try {
    // 流式：后端每闭合一条提示就回调一次，这里一条一条显示，用户可以提前点已到的提示。
    const tips = await store.fetchPlayTips((partial) => {
      if (partial.length) tipOptions.value = partial;
    });
    tipOptions.value = tips.length ? tips : defaultTipOptions();
  } catch {
    tipOptions.value = defaultTipOptions();
  } finally {
    tipsLoading.value = false;
  }
}
const browserSpeechSupported = computed(() => {
  if (typeof window === "undefined") return false;
  return Boolean(window.MediaRecorder && navigator.mediaDevices?.getUserMedia);
});
const voiceRecordingStatusText = computed(() => {
  if (voiceTranscribing.value) return "语音识别处理中...";
  if (voiceListening.value || voiceHoldActive.value) {
    return "录音中，再次点击结束并发送";
  }
  return "";
});
const debugLoading = computed(() => store.state.debugLoading);
const debugLoadingStage = computed(() => store.state.debugLoadingStage || "正在初始化调试上下文...");
const debugAutoAdvancing = ref(false);
const runtimeConversationLabel = computed(() => currentRuntimeConversationId());
const runtimeProgressHint = computed(() => {
  if (debugAutoAdvancing.value) {
    return "正在等待编排师继续推进...";
  }
  return playTurnHint.value;
});
// runtimeVoiceMessageKey, runtimeVoicePhase, runtimeVoiceIndicator 已移至 orchestrationVoiceFlow.ts
const runtimeChatTraceRows = ref<RuntimeChatTraceRow[]>([]);
const runtimeDebugPanelOpen = ref(false);
const latestRuntimeChatTrace = computed(() => {
  const rows = runtimeChatTraceRows.value;
  const currentConversationId = runtimeConversationLabel.value;
  if (!currentConversationId) {
    return rows.length ? rows[rows.length - 1] : null;
  }
  const scopedRows = rows.filter((row) => row.conversationId === currentConversationId);
  // 当前会话还没写入 trace 时，不能退回到"所有会话最后一条"，否则会把旧会话角色串进当前 UI。
  return scopedRows.length ? scopedRows[scopedRows.length - 1] : null;
});

const runtimeStateRoot = computed(() => {
  if (store.state.debugMode) return asMiniRecord(store.state.debugRuntimeState);
  return asMiniRecord(session.value?.state || session.value?.latestSnapshot?.state || {});
});

/**
 * 判断消息是否属于固定 opening。
 *
 * 用途：
 * - opening 现在走独立 introduction 流；
 * - 首条 opening 比普通正文更早落地，自动朗读 watcher 偶发会错过它；
 * - 这里只挑出 `on_opening` 的非用户消息，给语音兜底逻辑使用。
 */
function isOpeningNarrativeMessage(message: MessageItem | null | undefined): boolean {
  if (!message || message.roleType === "player") return false;
  return String(message.eventType || "").trim().toLowerCase() === "on_opening";
}
const runtimeChapterProgressRecord = computed(() => asMiniRecord(runtimeStateRoot.value.chapterProgress));
const runtimeChapterProgressDebug = computed(() => {
  const progress = runtimeChapterProgressRecord.value;
  const phaseId = scalarText(progress.phaseId);
  const userNodeId = scalarText(progress.userNodeId);
  const outline = asMiniRecord(currentChapter.value?.runtimeOutline);
  const phases = asMiniArray<Record<string, unknown>>(outline.phases);
  const userNodes = asMiniArray<Record<string, unknown>>(outline.userNodes);
  const phase = phases.find((item) => scalarText(item.id) === phaseId) || null;
  const userNode = userNodes.find((item) => scalarText(item.id) === userNodeId) || null;
  const completedEvents = asMiniArray(progress.completedEvents).map((item) => scalarText(item)).filter(Boolean);
  return {
    phaseLabel: scalarText(phase?.label),
    phaseId,
    pendingGoal: scalarText(progress.pendingGoal),
    userNodeLabel: scalarText(userNode?.goal) || scalarText(userNode?.label),
    completedEvents,
  };
});
const runtimeDebugNextRoleLabel = computed(() => {
  if (store.state.sessionOpening) return "加载中";
  if (sessionOpenErrorText.value) return "--";
  const status = currentRuntimeInputStatus.value;
  if (status === "waiting_player" || canPlayerSpeak.value) return "用户";
  // 正式会话的 turnState.expectedRole 在部分链路里会滞后于最新台词。
  // 这里继续展示具体角色名，只会把旧缓存误显示成"下一位纳兰嫣然"。
  return "剧情继续";
});

/* ============================================================
 * ★ 事件链 v2：事件状态面板
 * ------------------------------------------------------------
 * 面板数据全部来自 store.state（后端 storyInfo 顺带返回），前端只做展示与换算：
 * - 三态 i/s/f 由后端统一算好（displayStatus），另有 u 表示"待发生"，前端不再自行判断 eventStatus；
 * - 「剧情 / 自由」标识由 flowType 换算（free_runtime → 自由）；
 * - 事件链窗口由后端保证「当前事件为倒数第 3 条，倒数 4、5 为将要发生的事件」。
 * ============================================================ */

/** 面板 tab 定义（顺序即展示顺序） */
const EVENT_PANEL_TABS = [
  { key: "event", label: "事件" },
  { key: "chapter", label: "章节" },
  { key: "orchestration", label: "编排" },
  { key: "memory", label: "记忆" },
] as const;

/**
 * 「切换面板」按钮上显示的当前面板名。
 *
 * 用途：面板顶部的四个 tab 已被收进「切换面板」下拉按钮，
 * 按钮上要能一眼看出"现在看的是哪一块"。
 */
const eventPanelCurrentTabLabel = computed(() => {
  const hit = EVENT_PANEL_TABS.find((item) => item.key === store.state.eventPanelTab);
  return hit?.label || "事件";
});

/**
 * ★ 事件面板顶部的「实时状态」。
 *
 * 设计意图（2026-12-14）：
 *   顶部这一行**不是**面板分类标签，而是一句会变的运行状态，
 *   让用户一眼看出"现在在干嘛"：
 *   - busy=true  → 状态圈持续旋转，表示系统正在干活；
 *   - busy=false → 状态圈静止，表示在等用户输入或已经空闲。
 *
 * 判定顺序按"越具体越靠前"，保证同一时刻只显示最贴切的描述。
 *
 * @returns {{ text: string; busy: boolean }} 状态文案 + 是否处于工作态
 */
const eventPanelRuntimeStatus = computed(() => {
  // 1) 会话打开失败：最需要暴露的异常。
  if (store.state.sessionOpenError) {
    return { text: "打开会话失败", busy: false };
  }
  // 2) 正在进入故事（首启会播放开场白 / 生成第一章）。
  if (store.state.sessionOpening) {
    return { text: sessionOpeningStageText.value || "正在进入故事…", busy: true };
  }
  // 3) 编排请求在途：正在决定下一个发言角色。
  if (store.state.runtimeProcessingPending) {
    return { text: "角色编排中…", busy: true };
  }
  // 4) 用户消息已发出，等待后端处理。
  if (store.state.sendPending) {
    return { text: "发送中…", busy: true };
  }
  // 5) 台词揭示中（逐字显示）。
  if (store.state.runtimeRevealPending) {
    return { text: "台词揭示中…", busy: true };
  }
  // 6) 语音链路：流式生成 / 加载音频 / 播放。
  const voicePhase = runtimeVoicePhase.value;
  if (voicePhase === "streaming") {
    return { text: "台词生成中…", busy: true };
  }
  if (voicePhase === "loading") {
    return { text: "语音加载中…", busy: true };
  }
  if (voicePhase === "playing") {
    const speaker = scalarText(latestMessageByKey(runtimeVoiceMessageKey.value)?.role || "");
    return { text: speaker ? `${speaker} 正在说话…` : "语音播放中…", busy: true };
  }
  // 7) 小游戏进行中（插件自己驱动局面）。
  if (activeMiniGame.value) {
    return { text: "小游戏进行中…", busy: true };
  }
  // 8) 后端下发的阶段文案（播放开场白 / 生成第一章内容 / 回溯后继续编排）。
  if (sessionRuntimeStageText.value) {
    return { text: `${sessionRuntimeStageText.value}…`, busy: true };
  }
  // 9) 回合状态：等用户 / 等下一轮推进。
  const inputStatus = currentRuntimeInputStatus.value;
  if (inputStatus === "waiting_player") {
    return { text: "等待用户输入", busy: false };
  }
  if (inputStatus === "sending") {
    return { text: "生成中…", busy: true };
  }
  if (inputStatus === "waiting_next") {
    return { text: "等待下一轮推进…", busy: false };
  }
  return { text: "空闲", busy: false };
});

/**
 * 「切换面板」下拉菜单的展开态。
 *
 * 用途：四个面板（事件 / 章节 / 编排 / 记忆）从顶部标签页收进这个下拉按钮，
 * 顶部腾出来的位置留给真正的运行状态。
 */
const eventPanelSwitcherOpen = ref(false);

/**
 * 「切换面板」区域的 DOM 引用。
 *
 * 用途：判断鼠标点击是否落在下拉按钮/菜单之外，用于点击外部自动收起。
 */
const eventPanelSwitcherRef = ref<HTMLElement | null>(null);

/**
 * 展开/收起「切换面板」下拉菜单。
 */
function toggleEventPanelSwitcher() {
  eventPanelSwitcherOpen.value = !eventPanelSwitcherOpen.value;
}

/**
 * 切换到指定面板，并收起下拉菜单。
 *
 * @param tab 目标面板
 */
function selectEventPanelTab(tab: "event" | "chapter" | "orchestration" | "memory") {
  eventPanelSwitcherOpen.value = false;
  store.setEventPanelTab(tab);
}

/**
 * 点击「切换面板」区域之外时收起下拉菜单。
 *
 * @param event 鼠标事件
 */
function handleEventPanelOutsideClick(event: MouseEvent) {
  if (!eventPanelSwitcherOpen.value) return;
  const root = eventPanelSwitcherRef.value;
  const target = event.target as Node | null;
  // 点在按钮或菜单内部（ref 包裹了两者）时不处理。
  if (root && target && root.contains(target)) return;
  eventPanelSwitcherOpen.value = false;
}

// 面板收起时同步收起下拉菜单，避免下次打开时菜单还挂在半空。
watch(
  () => store.state.eventPanelOpen,
  (open) => {
    if (!open) eventPanelSwitcherOpen.value = false;
  },
);

/** 事件链列表的 DOM 引用，用于"置底"滚动 */
const eventPanelListRef = ref<HTMLElement | null>(null);

/**
 * 事件 tab 的展开态。
 *
 * ★ 事件链 v2 原型要求：面板打开后默认「收起」，只显示"当前事件"一行；
 *   点【展开】才显示 5 条事件记录（可上下滚动 + 置底按钮）。
 *   因此这里独立于 store 的 eventPanelOpen，面板收起时重置为收起态。
 */
const eventPanelExpanded = ref(false);

/** 章节 tab 的事实列表 DOM 引用，用于"置底"滚动 */
const eventPanelChapterListRef = ref<HTMLElement | null>(null);

/** 事件 tab 的窗口条目 */
const eventPanelWindowItems = computed(() => store.state.eventChainPanel?.window || []);

/** 事件 tab：当前事件摘要 */
const eventPanelCurrentSummary = computed(() => {
  const current = store.state.eventChainPanel?.current;
  return current?.summary || "暂无当前事件";
});

/** 当前事件摘要的 DOM 引用，用于测量文本是否超出可视宽度 */
const eventPanelSummaryRef = ref<HTMLElement | null>(null);

/**
 * 跑马灯滚动距离（px）。
 * 0 表示摘要未溢出、保持静态；大于 0 时按该距离驱动 CSS 位移动画。
 */
const eventPanelSummaryMarqueeDistance = ref(0);

/**
 * 跑马灯内联样式：把滚动距离和时长传给 CSS 动画。
 * 时长按约 28px/s 计算，长文本不会滚得太快；最少 5s 保证可读。
 */
const eventPanelSummaryMarqueeStyle = computed<Record<string, string>>(() => {
  const distance = eventPanelSummaryMarqueeDistance.value;
  if (distance <= 0) return {};
  return {
    "--marquee-distance": `${distance}px`,
    "--marquee-duration": `${Math.max(5, Math.round(distance / 28))}s`,
  };
});

/**
 * 测量当前事件摘要是否需要跑马灯。
 *
 * 用途：
 * - scrollWidth 是文本真实宽度，clientWidth 是容器可视宽度，差值即需要滚动的距离；
 * - 减去 2px 容差，避免临界宽度下反复开启/关闭动画造成抖动。
 */
function measureEventPanelSummaryMarquee() {
  const el = eventPanelSummaryRef.value;
  if (!el) {
    eventPanelSummaryMarqueeDistance.value = 0;
    return;
  }
  eventPanelSummaryMarqueeDistance.value = Math.max(0, el.scrollWidth - el.clientWidth - 2);
}

// 摘要内容变化、面板显隐或 tab 切换后都要重新测量（元素随 v-if 挂载，时机在 nextTick 之后）
watch(
  () => [eventPanelCurrentSummary.value, store.state.eventPanelOpen, store.state.eventPanelTab].join("|"),
  () => nextTick(measureEventPanelSummaryMarquee),
);

onMounted(() => {
  window.addEventListener("resize", measureEventPanelSummaryMarquee);
  // 组件挂载时面板可能已是打开态（例如恢复了上次的展开状态），补一次初始测量
  nextTick(measureEventPanelSummaryMarquee);
});
onBeforeUnmount(() => window.removeEventListener("resize", measureEventPanelSummaryMarquee));

/** 事件 tab：当前事件的「剧情 / 自由」标识 */
const eventPanelCurrentFlowLabel = computed(() => {
  const current = store.state.eventChainPanel?.current;
  return current ? eventPanelFlowLabel(current.flowType) : "剧情";
});

/** 事件 tab：进度文案，形如 3/5 */
const eventPanelProgressText = computed(() => {
  const progress = store.state.eventChainPanel?.progress;
  if (!progress || !progress.total) return "";
  return `${progress.current}/${progress.total}`;
});

/**
 * 事件 tab：进度条填充比例（0~1）。
 *
 * 用于把"事件进度"画成可视进度条；无进度数据时按 0 处理。
 */
const eventPanelProgressRatio = computed(() => {
  const progress = store.state.eventChainPanel?.progress;
  if (!progress || !progress.total) return 0;
  const ratio = (Number(progress.current) || 0) / Number(progress.total);
  return Math.max(0, Math.min(1, ratio));
});

/** 章节 tab：面板数据 */
const eventPanelChapterPanel = computed(() => store.state.chapterJudgePanel || null);

/** 事件 tab：是否处于自由模式 */
const eventPanelIsFreeMode = computed(() => store.state.eventChainPanel?.isFreeMode === true);

/** 事件 tab：自由模式下由编排 AI 持续产生的事实 */
const eventPanelFreeModeFacts = computed(() => store.state.eventChainPanel?.freeModeFacts || []);

/**
 * 章节 tab：自由模式下的说明文案。
 *
 * 自由模式不调用章节判定（章节没有结束条件），因此没有成功/失败/缓和预测。
 */
const eventPanelChapterNotApplicableText = computed(() => {
  const panel = eventPanelChapterPanel.value;
  if (!panel?.notApplicable) return "";
  return panel.notApplicableReason || "自由模式不进行章节判定";
});

/** 章节 tab：已发生的事实（最多 3 条） */
const eventPanelChapterFacts = computed(() => eventPanelChapterPanel.value?.facts || []);

/**
 * 章节 tab：事实列表空态文案。
 * 自由模式的事实来自编排累积而非章节判定，所以空态不能写"尚未判定"。
 */
const eventPanelChapterEmptyText = computed(() =>
  eventPanelChapterPanel.value?.notApplicable ? "尚无编排事实" : "尚未判定",
);

/** 编排 tab：面板数据 */
const eventPanelOrchestrationPanel = computed(() => store.state.orchestrationPanel || null);

/** 编排 tab：仲裁分支的可读文案 */
const eventPanelArbitrationLabel = computed(() => {
  const reason = scalarText(eventPanelOrchestrationPanel.value?.arbitrationReason);
  const labelMap: Record<string, string> = {
    reuse_candidate: "复用候选编排",
    judge_guide: "章节需引导，丢弃候选后重跑",
    judge_success: "章节成功，丢弃候选",
    judge_failed: "章节失败，丢弃候选",
    judge_continue_requires_guide: "结束条件检查中，重跑编排",
    candidate_event_index_behind_state: "候选事件落后，重跑编排",
    candidate_failed: "候选失败，回退编排",
  };
  return reason ? labelMap[reason] || reason : "暂无";
});

/** 记忆 tab：面板数据 */
const eventPanelMemoryPanel = computed(() => store.state.memoryPanel || null);

/** 记忆 tab：记忆事实列表 */
const eventPanelMemoryFacts = computed(() => eventPanelMemoryPanel.value?.facts || []);

/**
 * 把运行态 flowType 换算成面板上的「剧情 / 自由」标识。
 *
 * @param flowType 后端返回的流程类型
 */
function eventPanelFlowLabel(flowType: string): string {
  return scalarText(flowType) === "free_runtime" ? "自由" : "剧情";
}

/**
 * 把事件链列表滚动到底部（最新事件）。
 *
 * 用途：
 * - 事件链 v2 要求展开面板提供"置底按钮"，方便直接跳到当前事件；
 * - 用 scrollTop 直接置底，不做平滑动画，避免打断阅读节奏。
 */
function scrollEventPanelToBottom() {
  const el = eventPanelListRef.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

/**
 * 把章节事实列表滚动到底部。
 *
 * 用途：章节判定 tab 的"发生了什么事实"是累积记录，
 * 最新一条在底部，需要置底按钮快速跳到最新判定。
 */
function scrollChapterFactsToBottom() {
  const el = eventPanelChapterListRef.value;
  if (!el) return;
  el.scrollTop = el.scrollHeight;
}

/**
 * 切换事件 tab 的展开/收起。
 *
 * ★ 默认收起（只显示当前事件），展开后显示 5 条事件记录；
 *   展开瞬间自动置底，让最新的事件记录直接可见。
 */
function toggleEventPanelExpanded() {
  eventPanelExpanded.value = !eventPanelExpanded.value;
  if (eventPanelExpanded.value) {
    nextTick(() => scrollEventPanelToBottom());
  }
}

// 面板收起时重置展开态：下次打开保持"只显示当前事件"的默认形态
watch(
  () => store.state.eventPanelOpen,
  (open) => {
    if (!open) eventPanelExpanded.value = false;
  },
);

const runtimeDebugStatusLabel = computed(() => {
  const status = currentRuntimeInputStatus.value || scalarText(latestRuntimeChatTrace.value?.currentStatus);
  if (!status && canPlayerSpeak.value) return "等待用户";
  if (!status) return store.state.sessionOpening ? "进入中" : "等待下一位";
  if (status === "session_error") return "打开失败";
  if (status === "sending") return "处理中";
  if (status === "orchestrated") return "已编排";
  if (status === "waiting_next") return "等待下一位";
  if (status === "waiting_player") return "等待用户";
  if (status === "auto_advancing") return "自动推进中";
  if (status === "revealing") return "展示中";
  if (status === "streaming") return "流式生成中";
  if (status === "generated") return "已生成";
  if (status === "voicing") return "语音中";
  if (status === "error") return "异常";
  return status;
});
const runtimeDebugConversationLabel = computed(() => shortRuntimeConversationId(latestRuntimeChatTrace.value?.conversationId || ""));
function refreshRuntimeChatTrace() {
  runtimeChatTraceRows.value = readRuntimeChatTraceRows();
}

watch(roleCards, (list) => {
  if (!list.length) {
    settingRoleId.value = "";
    roleDetailKey.value = "";
    return;
  }
  if (!list.find((item) => item.id === settingRoleId.value)) {
    settingRoleId.value = list[0].id;
  }
  if (roleDetailKey.value && !list.find((item) => (item.id || `${item.roleType}:${item.name}`) === roleDetailKey.value)) {
    roleDetailKey.value = "";
  }
}, { immediate: true });

watch(
  () => [
    store.state.currentSessionId,
    liveMessageProgressFingerprint.value,
    runtimeVoiceMessageKey.value,
    runtimeVoicePhase.value,
    debugAutoAdvancing.value ? "1" : "0",
    canPlayerSpeak.value ? "1" : "0",
    playSessionStatus.value,
  ].join("|"),
  () => {
    store.syncRuntimeChatTraceNow?.();
    refreshRuntimeChatTrace();
  },
  { immediate: true },
);

watch(
  () => [store.state.currentSessionId, playMode.value, displayMessages.value.length],
  () => {
    nextTick(() => {
      const el = messageViewport.value;
      if (!el) return;
      el.scrollTop = el.scrollHeight;
    });
  },
  { flush: "post" },
);

watch(
  () => store.state.currentSessionId,
  () => {
    playMode.value = isSessionPlaybackMode.value ? "history" : "live";
    inputMode.value = "text";
    settingModePickerOpen.value = false;
    chapterDetailOpen.value = true;
    eventProgressOpen.value = true;
    closeMenu();
    stopVoiceRecognition();
    stopRuntimeVoicePlayback();
    runtimeVoicePreviewCache.clear();
    runtimeVoicePreviewInflight.clear();
    runtimeVoiceBlobCache.clear();
    runtimeVoiceFallbackBindingCache.clear();
    runtimeVoiceWarmCache.clear();
    revealedMessages.value = [];
    debugAutoAdvancing.value = false;
    playbackCursor.value = Math.max(0, store.state.sessionPlaybackStartIndex || 0);
    playbackPlaying.value = false;
    playbackRunId += 1;
  },
  { immediate: true },
);

watch(
  () => [store.state.currentSessionId, isSessionPlaybackMode.value, playbackMessages.value.length],
  () => {
    playbackCursor.value = Math.min(
      Math.max(0, store.state.sessionPlaybackStartIndex || 0),
      Math.max(0, playbackMessages.value.length - 1),
    );
  },
  { immediate: true },
);

watch(
  () => [playMode.value, isSessionPlaybackMode.value, store.state.currentSessionId],
  ([mode, playback]) => {
    if (mode !== "history" || !playback) {
      stopPlaybackSequence();
    }
  },
);

/**
 * 把章节背景音乐的播放状态和当前"有声/静音"开关保持一致。
 * 关闭时暂停但保留播放进度，恢复时从当前位置继续播放。
 */
function syncChapterBgmAudibility() {
  if (!chapterBgmPlayer) return;
  if (!autoVoice.value) {
    chapterBgmPlayer.pause();
    return;
  }
  chapterBgmPlayer.volume = 0.35;
  void chapterBgmPlayer.play().catch(() => {});
}

/**
 * 切换播放页统一声音开关。
 * 这个开关同时控制运行时台词语音和章节背景音乐。
 */
function toggleAutoVoice() {
  autoVoice.value = !autoVoice.value;
}

watch(autoVoice, (enabled) => {
  if (typeof window !== "undefined") {
    window.localStorage.setItem(PLAY_AUTO_VOICE_STORAGE_KEY, enabled ? "1" : "0");
  }
  if (!enabled) {
    stopRuntimeVoicePlayback();
  }
  if (enabled && !chapterBgmPlayer && currentChapterBgmUrl.value) {
    void syncChapterBgmPlayback(currentChapterBgmUrl.value);
    return;
  }
  syncChapterBgmAudibility();
});

watch(
  () => [runtimeVoiceMessageKey.value, runtimeVoicePhase.value],
  ([messageKey, phase]) => {
    clearRuntimeVoiceIndicatorTimer();
    if (!messageKey || !phase) {
      runtimeVoiceIndicator.value = ".";
      return;
    }
    // streaming/generating -> 3 帧，loading/playing -> 2 帧
    const frames = phase === "streaming"
      ? [".", "..", "..."]
      : phase === "playing"
        ? [".", "。", "."]
        : [".", "。"];
    let index = 0;
    runtimeVoiceIndicator.value = frames[index];
    setRuntimeVoiceIndicatorTimer(window.setInterval(() => {
      index = (index + 1) % frames.length;
      runtimeVoiceIndicator.value = frames[index];
    }, 260));
  },
  { immediate: true },
);

watch(
  () => [store.state.currentSessionId, autoVoice.value, playMode.value],
  async () => {
    if (!autoVoice.value || playMode.value === "history" || playMode.value === "tips" || playMode.value === "setting") return;
    const binding = narratorVoiceBinding() || roleVoiceBinding(roleCards.value.find((item) => item.roleType !== "player"));
    if (!binding) return;
    await warmVoiceBinding(binding);
  },
  { immediate: true },
);

watch(
  () => [store.state.currentSessionId, liveMessageProgressFingerprint.value, playMode.value],
  async () => {
    if (playMode.value === "history") {
      WebDebugLogUtil.log("[ScenePlay Watch2] history mode");
      revealedMessages.value = [...messages.value];
      return;
    }
    const nextMessages = [...messages.value];
    if (!nextMessages.length) {
      WebDebugLogUtil.log("[ScenePlay Watch2] messages empty");
      revealedMessages.value = [];
      return;
    }
    if (playMode.value === "live" && store.state.sessionResumeLatestOnOpen) {
      revealedMessages.value = [...nextMessages];
      store.state.sessionResumeLatestOnOpen = false;
      WebDebugLogUtil.log("[voice lifecycle] 继玩进入故事：历史台词已显示", {
        messageCount: nextMessages.length,
        lastRole: nextMessages[nextMessages.length - 1]?.role,
        lastRoleType: nextMessages[nextMessages.length - 1]?.roleType,
      });
      // 找最后一条 非 player 消息，触发语音播放（继玩重听最后一条 NPC/旁白台词）
      const lastNonPlayer = [...nextMessages].reverse().find((m) => m.roleType !== "player");
      if (!lastNonPlayer) {
        WebDebugLogUtil.log("[voice lifecycle] 继玩：最后一条是用户发言，等待自动编排下一轮");
        return;
      }
      WebDebugLogUtil.log("[voice lifecycle] 继玩：对最后一条 NPC/旁白消息触发 reveal 播放语音", {
        messageId: lastNonPlayer.id,
        role: lastNonPlayer.role,
        content: String(lastNonPlayer.content || "").slice(0, 60),
      });
      const resumeKey = messageUiKey(lastNonPlayer);
      const resumeTokenAtStart = revealRunToken;
      const resumeIsCancelled = () => resumeTokenAtStart !== revealRunActive;
      void waitForMessageReveal(resumeKey, resumeIsCancelled, {
        autoVoice: () => autoVoice.value,
        canPlayerSpeak: () => canPlayerSpeak.value,
        latestMessageByKey,
        messageDisplayContent,
        isStreamingRuntimeMessage,
        isRuntimeRetryMessage,
        runtimeStreamSentences,
      });
      return;
    }
    const nextKeys = nextMessages.map((message) => messageUiKey(message));
    const revealedKeys = revealedMessages.value.map((message) => messageUiKey(message));
    const mismatched = nextKeys.length < revealedKeys.length || revealedKeys.some((key, index) => nextKeys[index] !== key);
    if (mismatched) {
      revealedMessages.value = [...nextMessages];
      return;
    }
    if (!revealedKeys.length) return;
    const syncedMessages = [...revealedMessages.value];
    let changed = false;
    for (let index = 0; index < revealedKeys.length; index += 1) {
      const latest = nextMessages[index];
      if (syncedMessages[index] !== latest) {
        syncedMessages[index] = latest;
        changed = true;
      }
    }
    if (changed) {
      revealedMessages.value = syncedMessages;
      await nextTick();
    }
  },
  { flush: "post", immediate: true },
);

// 全局递增 token：仅当 sessionId / playMode / debugLoading 真的变化时才 ++，
// 让 reveal 流程中的 cancel 判定更稳定，避免 message 内容更新触发 watcher 重启误中断。
let revealRunToken = 0;
let revealRunActive = 0; // 当前活跃 reveal 任务的 token
let revealRunGuardSessionId = "";
let revealRunGuardPlayMode = "";
let revealRunGuardDebugLoading = false;

watch(
  () => [store.state.currentSessionId, liveMessageKeys.value, autoVoice.value, playMode.value, debugLoading.value],
  async (_, __, onCleanup) => {
    // 只有真正的"上下文切换"才视为取消：sessionId、playMode、debugLoading 变化
    const sid = store.state.currentSessionId;
    const pm = playMode.value;
    const dl = debugLoading.value;
    const contextChanged = sid !== revealRunGuardSessionId || pm !== revealRunGuardPlayMode || dl !== revealRunGuardDebugLoading;
    if (contextChanged) {
      revealRunToken += 1;
      revealRunGuardSessionId = sid;
      revealRunGuardPlayMode = pm;
      revealRunGuardDebugLoading = dl;
    }
    const myToken = revealRunActive = revealRunToken;
    onCleanup(() => {
      // 仅 token 变化（真实上下文切换）时认为本次 reveal 被取消
    });
    const isCancelled = () => myToken !== revealRunActive;

    if (playMode.value === "history") {
      revealedMessages.value = [...messages.value];
      WebDebugLogUtil.log("[ScenePlay Watch1] history mode, sync all messages");
      return;
    }
    if (playMode.value === "setting" || playMode.value === "tips" || debugLoading.value) {
      WebDebugLogUtil.log("[ScenePlay Watch1] skip: setting/tips/debugLoading");
      return;
    }
    const nextMessages = [...messages.value];
    if (!nextMessages.length) {
      revealedMessages.value = [];
      WebDebugLogUtil.log("[ScenePlay Watch1] messages empty");
      return;
    }
    if (playMode.value === "live" && store.state.sessionResumeLatestOnOpen) {
      // Watch1 是后置触发，Watch2 已经处理过继玩 reveal 逻辑了
      revealedMessages.value = [...nextMessages];
      store.state.sessionResumeLatestOnOpen = false;
      WebDebugLogUtil.log("[ScenePlay Watch1] resumeLatestOnOpen=true, Watch2 already handled");
      return;
    }
    const nextKeys = nextMessages.map((message) => messageUiKey(message));
    const revealedKeys = revealedMessages.value.map((message) => messageUiKey(message));
    const mismatched = nextKeys.length < revealedKeys.length || revealedKeys.some((key, index) => nextKeys[index] !== key);
    if (mismatched) {
      revealedMessages.value = [...nextMessages];
      WebDebugLogUtil.log("[ScenePlay Watch1] mismatched, sync all");
      return;
    }
    const newMessages = nextMessages.slice(revealedKeys.length);
    if (!newMessages.length) {
      WebDebugLogUtil.log("[ScenePlay Watch1] no new messages", {
        revealedCount: revealedKeys.length,
        nextCount: nextKeys.length,
      });
      return;
    }
    WebDebugLogUtil.log("[voice时序] Watch1 检测到新消息", {
      新消息数: newMessages.length,
      新消息角色列表: newMessages.map(m => `${m.role}(${m.id})`),
      myToken,
      revealRunActive,
    });
    WebDebugLogUtil.log("[ScenePlay] new messages detected, will call waitForMessageReveal", {
      count: newMessages.length,
      roles: newMessages.map(m => `${m.role}(${m.id}|${m.roleType})`),
      lastContent: newMessages[newMessages.length - 1]?.content?.slice(0, 60),
    });
    for (const message of newMessages) {
      if (isCancelled()) return;
      if (isRuntimeRetryMessage(message)) {
        continue;
      }
      // 把流式消息也先入框（即便 content 还空），目的是让"生成中"圆点指示器
      // 能立刻挂在新消息尾部。当首个 delta 到达时内容会自然出现。
      const messageKey = messageUiKey(message);
      WebDebugLogUtil.log("[ScenePlay] waitForMessageReveal about to call", {
        messageId: message.id,
        role: message.role,
        roleType: message.roleType,
        content: message.content?.slice(0, 60),
      });
      if (!revealedMessages.value.some((existing) => messageUiKey(existing) === messageKey)) {
        revealedMessages.value = [...revealedMessages.value, latestMessageByKey(messageKey) || message];
        await nextTick();
        const viewport = messageViewport.value;
        if (viewport) viewport.scrollTop = viewport.scrollHeight;
      }
      // 播放锁已移除：根因修复在 Watch2 中——voicing 状态不再被强制改为 waiting_next，
      // 确保语音播完后才触发下一轮编排，新台词不会在语音播放期间到达。
      await waitForMessageReveal(messageKey, isCancelled, {
        autoVoice: () => autoVoice.value,
        canPlayerSpeak: () => canPlayerSpeak.value,
        latestMessageByKey,
        messageDisplayContent,
        isStreamingRuntimeMessage,
        isRuntimeRetryMessage,
        runtimeStreamSentences,
      });
    }
  },
  { flush: "post", immediate: true },
);

watch(
  () => [
    store.state.currentSessionId,
    playMode.value,
    store.state.debugMode,
    store.state.debugLoading,
    store.state.debugEndDialog,
    canPlayerSpeak.value,
    latestRevealedMessage.value ? messageUiKey(latestRevealedMessage.value) : "",
    latestRevealedMessage.value ? isStreamingRuntimeMessage(latestRevealedMessage.value) : false,
    // 必须 watch status 才能在 status 从 streaming → waiting_next 切换时触发自动推进
    latestRevealedMessage.value ? runtimeMessageStatus(latestRevealedMessage.value) : "",
    runtimeVoiceMessageKey.value,
    runtimeVoicePhase.value,
  ],
  async () => {
    WebDebugLogUtil.log("[voice时序] Watch auto_advancing 触发检查", {
      playMode: playMode.value,
      debugLoading: store.state.debugLoading,
      runtimeProcessingPending: store.state.runtimeProcessingPending,
      runtimeRevealPending: store.state.runtimeRevealPending,
      debugEndDialog: store.state.debugEndDialog,
      currentSessionId: store.state.currentSessionId,
      latestId: latestRevealedMessage.value?.id,
      latestStatus: latestRevealedMessage.value ? runtimeMessageStatus(latestRevealedMessage.value) : "",
      isStreaming: latestRevealedMessage.value ? isStreamingRuntimeMessage(latestRevealedMessage.value) : false,
    });
    if (
      playMode.value !== "live"
      || store.state.debugLoading
      || store.state.runtimeProcessingPending
      || store.state.runtimeRevealPending  // 揭示进行中，等待 reveal 完成
      || store.state.debugEndDialog
    ) {
      return;
    }
    // 正式游玩必须绑定到有效 session；调试模式则必须显式开启 debugMode，防止两条链串线。
    if (store.state.debugMode) {
      if (!store.state.debugChapterId) {
        return;
      }
    } else if (!store.state.currentSessionId) {
      return;
    }
    const latest = latestRevealedMessage.value;
    if (!latest || isRuntimeRetryMessage(latest) || isStreamingRuntimeMessage(latest)) {
      return;
    }
    const sameVoiceTarget = runtimeVoiceMessageKey.value === messageUiKey(latest);
    let status = runtimeMessageStatus(latest);
    // 小游戏模式下，即使 canPlayerSpeak 为 true，也不应该阻止自动推进，
    // 因为战斗中旁白/敌方回合后还需要继续编排下一轮。
    const isMiniGameActive = store.hasActiveMiniGameInCurrentSession();
    const isMiniGameMessage = String(latest.eventType || "").includes("on_mini_game") && String(latest.eventType || "") !== "on_mini_game_finish";
    const miniGameShouldContinue = isMiniGameActive && isMiniGameMessage;
    if (latest.roleType === "player" && (canPlayerSpeak.value || status !== "waiting_next")) {
      return;
    }
    // 语音播放中（voicing）时绝不能强制改为 waiting_next，
    // 否则 Watch2 会在语音还没播完时就触发下一轮编排，
    // 导致新台词到达后 stopRuntimeVoicePlayback 打断当前语音。
    // 注意：runtimeVoicePhase 不为空说明"有消息正在播放/加载语音"——即使在播的不是 latest，
    // 也不能把 latest 直接推进，否则会触发下一轮编排，连锁打断当前播放。
    const anyVoiceActive = !!runtimeVoicePhase.value;
    if (!miniGameShouldContinue && !anyVoiceActive && (canPlayerSpeak.value || !sameVoiceTarget) && ["", "orchestrated", "generated", "revealing"].includes(status)) {
      status = canPlayerSpeak.value ? "waiting_player" : "waiting_next";
      store.setRuntimeMessageStatus(latest.id, status as any);
    }
    if (!debugAutoAdvancing.value && status === "auto_advancing") {
      status = (canPlayerSpeak.value && !miniGameShouldContinue) ? "waiting_player" : "waiting_next";
      store.setRuntimeMessageStatus(latest.id, status as any);
    }
    if (canPlayerSpeak.value && !miniGameShouldContinue) {
      WebDebugLogUtil.log("[voice时序] Watch return: canPlayerSpeak && !miniGameShouldContinue", { canPlayerSpeak: canPlayerSpeak.value, miniGameShouldContinue });
      return;
    }
    if (status !== "waiting_next") {
      WebDebugLogUtil.log("[voice时序] Watch return: status !== waiting_next", { status });
      return;
    }
    // 如果当前还有任何消息处于语音 loading/playing/streaming 阶段，
    // 不要触发下一轮编排——必须等当前语音播完，否则新台词到达会打断当前语音。
    if (runtimeVoicePhase.value) {
      WebDebugLogUtil.log("[voice时序] Watch 检测到 waiting_next，但有语音正在播放，跳过 auto_advancing", {
        消息id: latest.id,
        当前播放消息key: runtimeVoiceMessageKey.value,
        当前播放阶段: runtimeVoicePhase.value,
      });
      return;
    }
    WebDebugLogUtil.log("[voice时序] Watch 检测到 waiting_next，准备 auto_advancing", {
      消息id: latest.id,
      消息角色: latest.role,
      消息内容: messageDisplayContent(latest)?.slice(0, 40),
      canPlayerSpeak: canPlayerSpeak.value,
      isMiniGameActive: store.hasActiveMiniGameInCurrentSession(),
    });
    const key = messageUiKey(latest);
    if (!key || debugAutoAdvancing.value) {
      return;
    }
    debugAutoAdvancing.value = true;
    store.setRuntimeMessageStatus(latest.id, "auto_advancing");
    try {
      const ok = store.state.debugMode
        ? await store.continueDebugNarrative()
        : await store.continueSessionNarrative();
      if (!ok) {
        store.setRuntimeMessageStatus(latest.id, "error");
      }
    } finally {
      debugAutoAdvancing.value = false;
    }
  },
);

watch(
  () => [
    store.state.currentSessionId,
    playMode.value,
    autoVoice.value,
    store.state.debugMode,
    store.state.debugLoading,
    latestRevealedMessage.value ? messageUiKey(latestRevealedMessage.value) : "",
    latestRevealedMessage.value ? runtimeMessageStatus(latestRevealedMessage.value) : "",
    latestRevealedMessage.value ? isStreamingRuntimeMessage(latestRevealedMessage.value) : false,
    latestRevealedMessage.value ? messageDisplayContent(latestRevealedMessage.value) : "",
    runtimeVoiceMessageKey.value,
    runtimeVoicePhase.value,
    canPlayerSpeak.value,
  ],
  async () => {
    if (!autoVoice.value || playMode.value !== "live" || store.state.debugMode || store.state.debugLoading) {
      return;
    }
    const latest = latestRevealedMessage.value;
    if (!latest || !isOpeningNarrativeMessage(latest)) {
      return;
    }
    if (isRuntimeRetryMessage(latest) || isStreamingRuntimeMessage(latest)) {
      return;
    }
    const content = messageDisplayContent(latest).trim();
    if (!content) {
      return;
    }
    const status = runtimeMessageStatus(latest);
    const messageKey = messageUiKey(latest);
    if (!messageKey || status !== "generated") {
      return;
    }
    if (runtimeVoiceMessageKey.value === messageKey || runtimeVoicePhase.value) {
      return;
    }
    // opening 在启动链里偶发会跳过通用的 reveal->voice 流程。
    // 这里补一次只针对 opening 的自动朗读，确保开场白在自动语音开启时一定会播。
    store.setRuntimeMessageStatus(latest.id, "voicing");
    const played = await playMessageAudio(latest, false, true);
    store.setRuntimeMessageStatus(latest.id, canPlayerSpeak.value ? "waiting_player" : "waiting_next");
    if (!played) {
      await sleep(estimateRevealDelayMs(content));
    }
  },
);

watch(
  () => [
    store.state.currentSessionId,
    playMode.value,
    store.state.debugMode,
    canPlayerSpeak.value,
    latestRevealedMessage.value ? messageUiKey(latestRevealedMessage.value) : "",
    latestRevealedMessage.value ? isStreamingRuntimeMessage(latestRevealedMessage.value) : false,
    latestRevealedMessage.value ? runtimeMessageStatus(latestRevealedMessage.value) : "",
    runtimeVoiceMessageKey.value,
    runtimeVoicePhase.value,
  ],
  () => {
    if (playMode.value !== "live") {
      return;
    }
    const latest = latestRevealedMessage.value;
    if (!latest || latest.roleType === "player" || isRuntimeRetryMessage(latest) || isStreamingRuntimeMessage(latest)) {
      return;
    }
    const status = runtimeMessageStatus(latest);
    const sameVoiceTarget = runtimeVoiceMessageKey.value === messageUiKey(latest);
    // 小游戏模式下，旁白/敌方回合的消息不应被 canPlayerSpeak 强制覆盖为 waiting_player
    const isMiniGameActive = store.hasActiveMiniGameInCurrentSession();
    const isMiniGameMessage = String(latest.eventType || "").includes("on_mini_game") && String(latest.eventType || "") !== "on_mini_game_finish";
    const miniGameShouldContinue = isMiniGameActive && isMiniGameMessage;
    // 语音播放中（voicing）时不能强制改为其他状态，防止打断正在播放的语音
    if (!miniGameShouldContinue && (canPlayerSpeak.value || !sameVoiceTarget) && ["", "orchestrated", "generated", "revealing"].includes(status)) {
      store.setRuntimeMessageStatus(latest.id, canPlayerSpeak.value ? "waiting_player" : "waiting_next");
    }
  },
);

watch(playMode, (mode) => {
  if (mode !== "setting") {
    settingModePickerOpen.value = false;
  }
  if (mode === "tips" || mode === "setting") {
    closeMenu();
    stopRuntimeVoicePlayback();
  }
  // 进入/退出历史模式时设置/清理瀑布式加载监听
  if (mode === "history" && !(isSessionPlaybackMode.value && playbackViewMode.value === "single")) {
    nextTick(setupHistoryScrollListener);
  } else {
    cleanupHistoryScrollListener();
  }
});

function closeMenu() {
  menuOpen.value = false;
  menuMessage.value = null;
  menuVisibleHint.value = "";
}

function openMenu(message: MessageItem, event: MouseEvent | PointerEvent) {
  if (isRuntimeRetryMessage(message) || isStreamingRuntimeMessage(message)) return;
  menuMessage.value = message;
  const stage = document.querySelector<HTMLElement>(".play-stage");
  const bounds = stage?.getBoundingClientRect();
  const menuWidth = 248;
  const menuHeight = 372;
  const gap = 12;
  const minX = bounds ? bounds.left + gap : 12;
  const maxX = bounds ? Math.max(minX, bounds.right - menuWidth - gap) : Math.max(12, window.innerWidth - menuWidth - gap);
  const minY = bounds ? bounds.top + gap : 16;
  const maxY = bounds ? Math.max(minY, bounds.bottom - menuHeight - gap) : Math.max(16, window.innerHeight - menuHeight - gap);
  const preferredX = Math.min(event.clientX, maxX);
  const preferredY = Math.min(event.clientY, maxY);
  menuX.value = Math.max(minX, preferredX);
  menuY.value = Math.max(minY, preferredY);
  menuOpen.value = true;
  menuVisibleHint.value = `${message.role || (message.roleType === "player" ? "用户" : "旁白")}`;
}

function clearPressTimer() {
  if (pressTimer.value !== null) {
    window.clearTimeout(pressTimer.value);
    pressTimer.value = null;
  }
}

function handlePressStart(message: MessageItem, event: PointerEvent) {
  if (isRuntimeRetryMessage(message) || isStreamingRuntimeMessage(message)) return;
  if (event.pointerType === "mouse") return;
  clearPressTimer();
  pressTimer.value = window.setTimeout(() => {
    openMenu(message, event);
  }, 520);
}

function handlePressEnd() {
  clearPressTimer();
}

let pendingDotsTimer: number | null = null;

/**
 * 停止并释放章节背景音乐播放器，避免章节切换后继续串音。
 */
function stopChapterBgmPlayback() {
  if (chapterBgmPlayer) {
    chapterBgmPlayer.pause();
    chapterBgmPlayer.src = "";
    chapterBgmPlayer.load();
    chapterBgmPlayer = null;
  }
  if (currentChapterBgmObjectUrl) {
    URL.revokeObjectURL(currentChapterBgmObjectUrl);
    currentChapterBgmObjectUrl = "";
  }
}

/**
 * 按当前章节更新背景音乐；没有配置时立即停止，有配置时尝试循环播放。
 */
async function syncChapterBgmPlayback(audioUrl: string) {
  stopChapterBgmPlayback();
  if (!audioUrl) return;
  try {
    const response = await fetch(audioUrl);
    if (!response.ok) {
      throw new Error(`BGM 下载失败：${response.status}`);
    }
    const blob = await response.blob();
    currentChapterBgmObjectUrl = URL.createObjectURL(blob);
    const player = new Audio(currentChapterBgmObjectUrl);
    player.loop = true;
    player.preload = "auto";
    player.volume = 0.35;
    chapterBgmPlayer = player;
    syncChapterBgmAudibility();
  } catch {
    stopChapterBgmPlayback();
  }
}

onMounted(() => {
  pendingDotsTimer = window.setInterval(() => {
    pendingDotTick.value = (pendingDotTick.value + 1) % 3;
  }, 420);
});

watch(
  currentChapterBgmUrl,
  (audioUrl) => {
    void syncChapterBgmPlayback(audioUrl);
  },
  { immediate: true },
);

async function submit() {
  if (!canPlayerInput.value) {
    store.state.notice = runtimeProgressHint.value || "当前还没轮到用户发言";
    return;
  }
  androidSubmitting.value = true;
  try {
    await store.sendMessage();
    playMode.value = "live";
  } catch {
    androidSubmitting.value = false;
  }
}

async function retryRuntimeMessage() {
  playMode.value = "live";
  // 编排失败 + 用户消息已落地时：仅触发新一轮编排（不要把同一条消息重发一次）
  if (currentRuntimeInputStatus.value === "error" && !isLocalFailedPlayerMessage(latestConversationMessage.value)) {
    try {
      await store.continueSessionNarrative();
    } catch (err) {
      store.state.notice = `重试编排失败:${(err as Error)?.message || err}`;
    }
    return;
  }
  // 发送失败：调原逻辑重发用户文本
  await store.retryRuntimeFailure();
}

async function retryContinueSession() {
  playMode.value = "live";
  await store.retryContinueSessionNarrative();
}

async function submitMiniGameAction(text: string) {
  store.state.sendText = text;
  playMode.value = "live";
  androidSubmitting.value = true;
  try {
    await store.sendMessage();
  } finally {
    androidSubmitting.value = false;
  }
}

function like(id: number) {
  store.reactMessage(id, "like");
}

function dislike(id: number) {
  store.reactMessage(id, "dislike");
}

function resetReaction(id: number) {
  store.reactMessage(id, "reset");
}

function copy(text: string) {
  store.copyMessageText(text);
  menuVisibleHint.value = "已复制";
  store.state.notice = "已复制对话内容";
}

function rewrite(content: string) {
  store.state.sendText = `请改写以下内容：\n${content}\n`;
  playMode.value = "live";
  inputMode.value = "text";
  nextTick(() => {
    const textarea = document.querySelector<HTMLTextAreaElement>(".play-textarea");
    textarea?.focus();
  });
  menuVisibleHint.value = "已填入改写内容";
}

function canDeleteMenuMessage(message: MessageItem | null | undefined) {
  if (!message || isRuntimeRetryMessage(message) || isStreamingRuntimeMessage(message)) return false;
  if (String(message.roleType || "").trim() !== "player") return false;
  return Number(latestConversationMessage.value?.id || 0) === Number(message.id || 0);
}

function formatConditionText(input: unknown): string {
  if (input === null || input === undefined) return "";
  if (typeof input === "string") {
    const text = input.trim();
    if (!text) return "";
    try {
      const parsed = JSON.parse(text) as unknown;
      return formatConditionText(parsed) || text;
    } catch {
      return text;
    }
  }
  if (typeof input === "boolean") return input ? "true" : "false";
  if (Array.isArray(input)) return input.map((item) => formatConditionText(item)).filter(Boolean).join(" 且 ");
  if (typeof input === "object") {
    const node = input as Record<string, unknown>;
    const allowedKeys = new Set(["type", "op", "field", "left", "value", "right"]);
    const op = String(node.type ?? node.op ?? "contains").trim().toLowerCase();
    const field = String(node.field ?? node.left ?? "message").trim().toLowerCase();
    const value = String(node.value ?? node.right ?? "").trim();
    if (
      value
      && Object.keys(node).every((key) => allowedKeys.has(key))
      && ["contains", "equals", "eq"].includes(op)
      && ["message", "message.content", "latest", "latest_message"].includes(field)
    ) {
      return value;
    }
    try {
      return JSON.stringify(input, null, 2);
    } catch {
      return String(input);
    }
  }
  return String(input);
}

// replayWithBrowserSpeech, messageUiKey, latestMessageByKey, sleep, estimatePlaybackTimeoutMs,
// estimateRevealDelayMs, withTimeout, waitForMessageReveal 已移至 orchestrationVoiceFlow.ts
// stopRuntimeVoicePlayback, clearRuntimeVoiceIndicator, setRuntimeVoiceIndicator 也已移至 voiceFlow

// 以下语音编排相关函数已移至 orchestrationVoiceFlow.ts:
// normalizeBindingMixVoices, splitSpeechSegments, createVoiceBindingDraft, runtimeStoryVoiceConfigId,
// inferFallbackPreset, narratorVoiceBinding, roleVoiceBinding, findMessageRole, resolveMessageVoiceBinding,
// resolveFallbackVoiceBinding, shouldDowngradeRuntimeVoiceBinding, runtimeVoiceBindingKey, runtimeVoicePreviewKey,
// ensureRuntimeCloneBinding, resolveRuntimeVoiceUrl, warmVoiceBinding, fetchRuntimeVoiceBlob,
// playRuntimeVoiceBlob, playMessageAudioWithBinding, playMessageAudio

function menuCopy() {
  const message = menuMessage.value;
  if (!message) return;
  copy(messageDisplayContent(message));
  closeMenu();
}

function menuReplay() {
  const message = menuMessage.value;
  if (!message) return;
  void playMessageAudio(message, true, true);
  closeMenu();
}

function menuLike() {
  if (!menuMessage.value) return;
  like(menuMessage.value.id);
  closeMenu();
}

function menuDislike() {
  if (!menuMessage.value) return;
  dislike(menuMessage.value.id);
  closeMenu();
}

function menuReset() {
  if (!menuMessage.value) return;
  resetReaction(menuMessage.value.id);
  closeMenu();
}

function menuRewrite() {
  const message = menuMessage.value;
  if (!message) return;
  const content = messageDisplayContent(message).trim();
  if (!content) {
    store.state.notice = "这条对话没有可改写内容";
    closeMenu();
    return;
  }
  if (String(message.roleType || "").trim() === "player") {
    const applyTextOnly = () => {
      store.state.sendText = content;
      playMode.value = "live";
      inputMode.value = "text";
      nextTick(() => {
        const textarea = document.querySelector<HTMLTextAreaElement>(".play-textarea");
        textarea?.focus();
      });
    };
    if (canDeleteMenuMessage(message)) {
      void store.deleteMessage(message).then(() => {
        applyTextOnly();
      }).catch((error) => {
        store.state.notice = `改写失败：${error instanceof Error ? error.message : "未知错误"}`;
      });
    } else {
      applyTextOnly();
      store.state.notice = "已填回原台词，可修改后重新发送";
    }
    closeMenu();
    return;
  }
  rewrite(content);
  closeMenu();
}

function menuDelete() {
  const message = menuMessage.value;
  if (!message || !canDeleteMenuMessage(message)) return;
  const confirmed = window.confirm("确认删除这条用户台词吗？删除后将回到可重新输入状态。");
  if (!confirmed) return;
  void store.deleteMessage(message).catch((error) => {
    store.state.notice = `删除失败：${error instanceof Error ? error.message : "未知错误"}`;
  });
  closeMenu();
}

function menuRevisit() {
  const message = menuMessage.value;
  if (!message) return;
  const action = store.state.debugMode
    ? store.revisitDebugMessage(Number(message.id || 0))
    : store.revisitSessionMessage(Number(message.id || 0));
  void action.catch((error) => {
    store.state.notice = `回溯失败：${error instanceof Error ? error.message : "未知错误"}`;
  });
  closeMenu();
}

function roleTypeLabel(role: StoryRole): string {
  if (role.roleType === "player") return "用户";
  if (role.roleType === "narrator") return "旁白";
  return "NPC";
}

function voiceModeLabel(mode?: string | null): string {
  if (!mode || mode === "text") return "预设音色";
  if (mode === "clone") return "克隆音色";
  if (mode === "mix") return "混合音色";
  if (mode === "prompt_voice") return "提示词音色";
  return mode;
}

function parameterCardEntries(card: RoleParameterCard | null | undefined) {
  if (!card) return [];
  const fallback = "未设定";
  const stringifyList = (items?: string[]) => items?.length ? items.join("、") : fallback;
  const stringifyExecutingTask = () => {
    const task = card.executing_task;
    if (!task) return fallback;
    return scalarText(task.summary)
      || [
        scalarText(task.title),
        scalarText(task.objective) ? `目标：${scalarText(task.objective)}` : "",
        scalarText(task.status) ? `状态：${scalarText(task.status)}` : "",
      ].filter(Boolean).join("｜")
      || fallback;
  };
  const stringifyOther = () => {
    try {
      return JSON.stringify(card.other ?? [], null, 2);
    } catch {
      return "[]";
    }
  };
  return [
    { label: "角色名", value: scalarText(card.name) || fallback },
    { label: "性别", value: scalarText(card.gender) || fallback },
    { label: "年龄", value: card.age != null ? String(card.age) : fallback },
    { label: "等级", value: card.level != null ? String(card.level) : fallback },
    { label: "经验值", value: card.exp != null ? String(card.exp) : fallback },
    { label: "下一级所需经验", value: card.next_level_exp != null ? String(card.next_level_exp) : fallback },
    { label: "等级称号", value: scalarText(card.level_desc) || fallback },
    { label: "性格", value: scalarText(card.personality) || fallback },
    { label: "外貌", value: scalarText(card.appearance) || fallback },
    { label: "音色特点", value: scalarText(card.voice) || fallback },
    { label: "技能", value: stringifyList(card.skills) },
    { label: "物品", value: stringifyList(card.items) },
    { label: "装备", value: stringifyList(card.equipment) },
    { label: "血量", value: card.hp != null ? String(card.hp) : fallback },
    { label: "蓝量", value: card.mp != null ? String(card.mp) : fallback },
    { label: "金钱", value: card.money != null ? String(card.money) : fallback },
    { label: "正在执行的任务", value: stringifyExecutingTask() },
    { label: "角色关键信息", value: scalarText(card.role_key_information) || fallback },
    { label: "其他", value: stringifyOther() },
  ];
}

function parameterCardRawSetting(card: RoleParameterCard | null | undefined) {
  if (!card) return "未设定";
  return scalarText(card.raw_setting) || "未设定";
}

function roleAvatarForeground(role?: StoryRole | null): string {
  return store.resolveMediaPath(role?.avatarPath || "");
}

function roleAvatarBackground(role?: StoryRole | null): string {
  return store.resolveMediaPath(role?.avatarBgPath || "");
}

function messageAvatarRole(message: MessageItem): StoryRole | null {
  if (isRuntimeRetryMessage(message)) return null;
  if (message.roleType === "player") {
    return roleCards.value.find((item) => item.roleType === "player") || currentWorld.value?.playerRole || null;
  }
  return roleCards.value.find((item) => item.name === message.role || item.id === message.role) || null;
}

function messageAvatarPath(message: MessageItem): string {
  return roleAvatarForeground(messageAvatarRole(message));
}

function messageAvatarBgPath(message: MessageItem): string {
  return roleAvatarBackground(messageAvatarRole(message));
}

function roleAvatarFirstFrame(role?: StoryRole | null): string {
  return store.resolveMediaPath(role?.avatarFirstFramePath || "");
}

function roleAvatarDuration(role?: StoryRole | null): number {
  return role?.avatarDurationMs ?? 0;
}

function messageAvatarFirstFrame(message: MessageItem): string {
  return roleAvatarFirstFrame(messageAvatarRole(message));
}

function messageAvatarDuration(message: MessageItem): number {
  return roleAvatarDuration(messageAvatarRole(message));
}

function messageTitle(message: MessageItem): string {
  return message.role || (message.roleType === "player" ? "用户" : "旁白");
}

function messageReactionText(message: MessageItem): string {
  const reaction = store.state.messageReactions[String(message.id)];
  if (reaction === "like") return "已点赞";
  if (reaction === "dislike") return "已点踩";
  return "";
}

function openRoleDetail(role: StoryRole) {
  roleDetailKey.value = role.id || `${role.roleType}:${role.name}`;
  roleParameterRawOpen.value = false;
  roleCopyHint.value = "";
}

function closeRoleDetail() {
  roleDetailKey.value = "";
  roleParameterRawOpen.value = false;
  roleCopyHint.value = "";
}

async function editCurrentWorld() {
  if (!currentWorld.value) return;
  await store.openWorldForEdit(currentWorld.value);
}

function buildRoleProfile(role: StoryRole): string {
  const parts = [
    `角色：${role.name || "未命名"}`,
    `类型：${roleTypeLabel(role)}`,
    `音色：${voiceModeLabel(role.voiceMode)}${role.voice ? ` / ${role.voice}` : ""}`,
    `设定：${role.description || "暂无"}`,
    `台词示例：${role.sample || "暂无"}`,
  ];
  if (role.parameterCardJson) {
    parts.push(`参数卡：${JSON.stringify(role.parameterCardJson, null, 2)}`);
  }
  return parts.join("\n");
}

function copyRoleProfile() {
  if (!roleDetail.value) return;
  store.copyMessageText(buildRoleProfile(roleDetail.value));
  roleCopyHint.value = "已复制角色资料";
}

function toggleChapterDetail() {
  chapterDetailOpen.value = !chapterDetailOpen.value;
}

function toggleEventProgress() {
  eventProgressOpen.value = !eventProgressOpen.value;
}

function toggleHelp() {
  helpOpen.value = !helpOpen.value;
}

// Markdown 原文
const helpMdContent = ref(`
# 🌟 主要功能
多角色 ai 游戏

## 特殊功能
- 在输入框输入“#小游戏” 可以进行查看钓鱼等小游戏的玩法。
#卖出 xxx
- 在输入框输入“@记忆管理 xxx” 可以要求ai 变更人物参数
如：@记忆管理 睡觉恢复，可以恢复hp mp
@记忆管理 更新全部角色的当前行为
@记忆管理 {角色名}的角色关键信息中标记是用户的舍友

- 战斗属性
### 血量和蓝的恢复（hp 和mp）：
\`\`\`
用户住宿、睡觉和吃下恢复药物等可以恢复血量和蓝到充盈满血满蓝，
要把用户参数进行修改到满血满蓝，hp 和 mp 必须直接输出数字，不能写“已恢复”“满了”“充盈”等中文状态

### 满血：基础血量100 + 等级*10 + 特殊物品或者技能加成，如物品里的血量属性点(2)
### 满蓝：基础蓝量100 + 等级*10 + 特殊物品或者技能加成，如物品里的蓝量属性点(2)
### 攻击力：基础攻击力10 + 等级*10 + 特殊物品或者技能加成，如物品里的攻击点属性点(2)
### 防御力：基础防御1 + 等级*10 + 特殊物品或者技能加成，如物品里的防御点属性点(2)
\`\`\`

- @记忆管理 下个章节
理论上可行
如：
  - @记忆管理 下个章节
  - @记忆管理 标记{角色名}的关键信息：是我的舍友
  - @记忆管理 更新记忆/更新物品/领取任务奖励
  - @记忆管理 更新所有人的当前行为
  - @记忆管理 我到达了宗门
- @事件进度检测 下个事件
理论上可行

- @角色名 xxx
可以呼叫这个角色
如:@旁白:我睡了三天才醒来,早上,阴天

### 任务系统（也是小游戏的一种）
输入：“#任务：xxx” 创建任务
也可以被意图分析师 识别为创建任务意图时拆创建任务。
过程中可以输出：提交任务，完成任务，完成并退出任务
输入：“#退出” 主动退出任务
`);

function closeDebugDialog() {
  store.state.debugEndDialog = null;
  store.state.debugEndDialogDetail = "";
}

function closeSessionEndDialog() {
  store.state.sessionEndDialog = null;
  store.state.sessionEndDialogDetail = "";
  store.state.sessionFailedAcknowledged = true;
}

function enterFreeMode() {
  store.state.sessionEndDialog = null;
  store.state.sessionEndDialogDetail = "";
  store.state.sessionFailedAcknowledged = true;
  store.state.sessionFreeMode = true;
}

function exitDebugMode() {
  stopVoiceRecognition();
  store.state.debugEndDialog = null;
  store.state.debugEndDialogDetail = "";
  store.state.debugMode = false;
  store.setTab("create");
}

function toggleHistoryMode() {
  // 切换历史模式时清除弹框，避免弹框不消失
  closeSessionEndDialog();
  if (isSessionPlaybackMode.value && playMode.value === "history") {
    stopPlaybackSequence();
    stopRuntimeVoicePlayback();
    store.state.sessionViewMode = "live";
    store.state.sessionPlaybackStartIndex = 0;
    playMode.value = "live";
    return;
  }
  playMode.value = playMode.value === "history" ? "live" : "history";
}

function toggleTipsMode() {
  if (playMode.value !== "tips") {
    // 切到 tips 模式时立刻拉新一批提示
    void refreshPlayTips();
    playMode.value = "tips";
  } else {
    playMode.value = "live";
  }
}

// 编排选项：用于 orchestrate-tio-fab 弹窗
const orchestrateOptionsVisible = ref(false);
const orchestrateOptionsLoading = ref(false);
const orchestrateOptionsList = ref<Array<{ role: string; motive: string }>>([]);

async function fetchOrchestrateOptions(refresh = false): Promise<void> {
  orchestrateOptionsLoading.value = true;
  try {
    const options = await store.fetchOrchestrateOptions(refresh);
    orchestrateOptionsList.value = Array.isArray(options) ? options : [];
  } catch (err) {
    store.state.notice = `编排选项生成失败:${(err as Error)?.message || err}`;
    orchestrateOptionsList.value = [];
  } finally {
    orchestrateOptionsLoading.value = false;
  }
}

function toggleOrchestrateOptions() {
  if (orchestrateOptionsVisible.value) {
    orchestrateOptionsVisible.value = false;
    return;
  }
  // 每次展开都重新拉取
  void fetchOrchestrateOptions(false);
  orchestrateOptionsVisible.value = true;
}

async function onOrchestrateOptionPick(option: { role: string; motive: string }): Promise<void> {
  orchestrateOptionsVisible.value = false;
  await store.applyOrchestrateOption(option);
}

async function onOrchestrateRefresh(): Promise<void> {
  await fetchOrchestrateOptions(true);
}

// 玩家跳过发言：发送 "." 给当前会话
async function onPlayerSkip(): Promise<void> {
  if (!canPlayerSpeak.value || store.state.sendPending || store.state.runtimeProcessingPending) return;
  try {
    store.state.sendText = ".";
    await store.sendMessage();
  } catch (err) {
    store.state.notice = `跳过失败:${(err as Error)?.message || err}`;
  }
}

// 手动继续编排：当没有预编排时，用户可以手动点击"继续编排"按钮触发编排
async function onContinueNarrative(): Promise<void> {
  if (store.state.sendPending || store.state.runtimeProcessingPending) return;
  try {
    // 点击时更新时间戳和清除异常标志，用于隐藏按钮
    store.state.sessionContinueNarrativeClickedAt = Date.now();
    store.state.sessionOrchestrationException = false;
    await store.continueSessionNarrative();
  } catch (err) {
    store.state.notice = `继续编排失败:${(err as Error)?.message || err}`;
  }
}

// 插嘴：旁白/NPC 连续推进时，用户主动要求发言。
// 忙碌中也不拦截——后端写标记后，正在跑的这轮结束、下一轮编排即安排用户发言。
async function onInterruptSpeech(): Promise<void> {
  await store.interruptSpeech();
}

// 深度回忆开关：会话级偏好，点一下即切换（本地立即反馈 + 异步落库，失败由 store 回滚并提示）。
async function onToggleSpeakerRecall(): Promise<void> {
  await store.toggleSpeakerRecall();
}

function stopPlaybackSequence() {
  playbackPlaying.value = false;
  playbackRunId += 1;
  stopRuntimeVoicePlayback();
}

function openChapterObjective() {
  chapterDetailOpen.value = true;
  eventProgressOpen.value = true;
  playMode.value = "setting";
}

function openSettingMode() {
  playMode.value = playMode.value === "setting" ? "live" : "setting";
}

async function startPlaybackSequence() {
  if (!playbackMessages.value.length) return;
  const runId = playbackRunId + 1;
  playbackRunId = runId;
  playbackPlaying.value = true;
  for (let index = playbackCursor.value; index < playbackMessages.value.length; index += 1) {
    if (runId !== playbackRunId) return;
    playbackCursor.value = index;
    store.state.sessionPlaybackStartIndex = index;
    await nextTick();
    const message = playbackMessages.value[index];
    if (!message) continue;
    // 观看模式下 player / narrator / NPC 都走同一套 playMessageAudio：
    // - 有绑定 → 拉服务端 TTS，await 直到播放结束
    // - 无绑定 / 失败 → 浏览器 SpeechSynthesis 兜底
    // - 静音 (autoVoice=false) → 跳过语音，仅按文本长度停留
    // 任一路径都会等"真实播放结束"或"最小阅读时间"才推进
    const startedAt = Date.now();
    if (autoVoice.value) {
      await playMessageAudio(message, true, true);
      if (runId !== playbackRunId) return;
    }
    // 兜底最小停留：静音模式 / 语音失败时，按文本长度补足"看完字"的时间，
    // 防止字幕一闪而过；正常播放时 elapsed 已超过这个值，不会有额外等待。
    const elapsed = Date.now() - startedAt;
    const speakable = messageDisplayContent(message).trim();
    const minDwellMs = Math.max(1500, Math.min(20000, speakable.length * 200 + 600));
    const remainingMs = minDwellMs - elapsed;
    if (remainingMs > 0) {
      await sleep(remainingMs);
      if (runId !== playbackRunId) return;
    }
    await sleep(120);
  }
  if (runId === playbackRunId) {
    playbackPlaying.value = false;
  }
}

function onPlaybackCursorInput() {
  stopPlaybackSequence();
  store.state.sessionPlaybackStartIndex = playbackCursor.value;
}

function continueFromPlayback() {
  stopPlaybackSequence();
  store.state.sessionViewMode = "live";
  store.state.sessionPlaybackStartIndex = 0;
  playMode.value = "live";
}

function messageVoiceTail(message: MessageItem): string {
  if (!runtimeVoicePhase.value) return "";
  const phaseKey = runtimeVoiceMessageKey.value;
  const uiKey = messageUiKey(message);
  const idKey = String(message.id);
  const idRoleKey = `${message.id}_${message.createTime}_${message.roleType || ""}`;
  // 兼容三种 key 命名：完整 sessionId-key、message.id、id_createTime_roleType
  const matched = phaseKey === uiKey || phaseKey === idKey || phaseKey === idRoleKey;
  if (matched) {
    return runtimeVoiceIndicator.value;
  }
  // 兜底：如果当前消息是最后一条非 player 消息，且 runtimeVoiceMessageKey 不为空，
  // 说明 message id 在 commit 后被替换了（临时 id → 后端 id），
  // 此时把 indicator 挂到这条最新消息上避免视觉断层。
  if (phaseKey && message.roleType !== "player") {
    const lastNonPlayer = [...messages.value].reverse().find((m) => m.roleType !== "player");
    if (lastNonPlayer && messageUiKey(lastNonPlayer) === uiKey) {
      return runtimeVoiceIndicator.value;
    }
  }
  return "";
}

function retryFailedPlayerMessage(message: MessageItem) {
  void store.retryFailedPlayerMessage(Number(message.id || 0)).catch((error) => {
    store.state.notice = `重试发送失败：${error instanceof Error ? error.message : "未知错误"}`;
  });
}

function rewriteFailedPlayerMessage(message: MessageItem) {
  try {
    store.restoreFailedPlayerMessageForRewrite(Number(message.id || 0));
    playMode.value = "live";
    inputMode.value = "text";
    nextTick(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(".play-textarea");
      textarea?.focus();
    });
  } catch (error) {
    store.state.notice = `恢复改写失败：${error instanceof Error ? error.message : "未知错误"}`;
  }
}

function toggleInputMode() {
  inputMode.value = inputMode.value === "voice" ? "text" : "voice";
  if (inputMode.value === "text") {
    nextTick(() => {
      const textarea = document.querySelector<HTMLTextAreaElement>(".play-textarea");
      textarea?.focus();
    });
  } else {
    stopVoiceRecognition();
  }
}

function openHall() {
  stopVoiceRecognition();
  store.setTab("hall");
}

function handleTopBackAction() {
  if (store.state.debugMode) {
    exitDebugMode();
    return;
  }
  openHall();
}

/** play-head 时间/天气模式切换 */
async function onTimeModeChange(event: Event) {
  const value = (event.target as HTMLSelectElement).value as "tick" | "narrative" | "realtime" | "manual";
  if (!value) return;
  const sessionId = String(store.state.currentSessionId || "").trim();
  if (!sessionId) return;
  // 先写本地 store 立即响应 UI
  store.setTimeWeatherMode(value);
  // ★ 模式切换后接续时钟通道：realtime=本地算（停 WS/轮询）；其它模式重启 WS（推送优先）
  if (value === "realtime") {
    stopWorldClockPolling();
    const hour = new Date().getHours();
    const slotMap: Array<[number, string]> = [[5, "凌晨"], [7, "清晨"], [11, "上午"], [14, "正午"], [17, "下午"], [19, "黄昏"], [22, "夜晚"], [24, "深夜"]];
    const slot = slotMap.find(([h]) => hour < h)?.[1] || "凌晨";
    store.syncWorldClockDisplay({ timeOfDay: slot, weather: slot === "下午" ? "多云" : "晴" });
  } else {
    startWorldClockPolling();
  }
  // 再同步后端
  try {
    const api = store.api as any;
    if (api && typeof api.updateWorldClockMode === "function") {
      const res = await api.updateWorldClockMode({ sessionId, timeMode: value });
      const data = (res as any)?.data || res;
      if (data?.worldClock) {
        store.syncWorldClockDisplay({ timeOfDay: data.worldClock.timeOfDay, weather: data.worldClock.weather });
      }
    }
  } catch (err) {
    WebDebugLogUtil.log("play-head:timeWeatherMode:error", String(err));
  }
}

/** manual 模式下用户手动选择 timeOfDay/weather 后落库 */
async function onManualClockChange() {
  const sessionId = String(store.state.currentSessionId || "").trim();
  if (!sessionId) return;
  const timeOfDay = String(store.state.timeOfDayLabel || "").trim();
  const weather = String(store.state.weatherLabel || "").trim();
  if (!timeOfDay) return;
  // 从当前 timeOfDay 反推 tick（取最接近的 slot）
  const slots = ["清晨", "上午", "正午", "下午", "黄昏", "夜晚", "深夜", "午夜"];
  const tick = slots.indexOf(timeOfDay);
  try {
    const api = store.api as any;
    if (api?.updateWorldClockMode) {
      await api.updateWorldClockMode({ sessionId, timeMode: "manual", worldClock: { tick, timeOfDay, weather: weather || "晴" } });
    }
  } catch (err) {
    WebDebugLogUtil.log("play-head:manualClock:error", String(err));
  }
}

/** 世界时钟同步：WS 推送优先（/game/realtimeClock，值变化才推），HTTP 轮询兜底。
 *  2026-11-16 改造：此前固定每 10s HTTP 轮询 getWorldClock，后端每次要整行读
 *  t_gameSession 并解析完整 stateJson（编排器写入后可达 MB 级）→ 高频请求 + 事件循环负担。 */
let worldClockTimer: number | null = null;
let worldClockChannel: WorldClockChannel | null = null;
/** HTTP 兜底轮询间隔（WS 正常时轮询不跑） */
const WORLD_CLOCK_FALLBACK_MS = 15000;

function applyWorldClockData(data: any): void {
  if (data?.worldClock) {
    store.syncWorldClockDisplay({ timeOfDay: data.worldClock.timeOfDay, weather: data.worldClock.weather });
    // 同步后端 mode（可能被服务端改了）
    if (data.timeMode && data.timeMode !== store.state.timeWeatherMode) {
      store.setTimeWeatherMode(data.timeMode);
    }
  }
}

function startWorldClockFallbackPolling() {
  if (worldClockTimer != null) return; // 已在跑
  worldClockTimer = window.setInterval(() => {
    void fetchWorldClockOnce();
  }, WORLD_CLOCK_FALLBACK_MS);
}

function stopWorldClockFallbackPolling() {
  if (worldClockTimer != null) {
    clearInterval(worldClockTimer);
    worldClockTimer = null;
  }
}

/** HTTP 兜底：原轮询逻辑抽成单次拉取 */
async function fetchWorldClockOnce(): Promise<void> {
  const sessionId = String(store.state.currentSessionId || "").trim();
  if (!sessionId) return;
  const api = store.api as any;
  if (!api || typeof api.getWorldClock !== "function") return;
  try {
    const res = await api.getWorldClock(sessionId);
    const data = (res as any)?.data || res;
    applyWorldClockData(data);
  } catch {
    // 静默失败，下一轮重试
  }
}

function startWorldClockChannel(): void {
  stopWorldClockChannel();
  const apiAny = store.api as any;
  const sessionId = String(store.state.currentSessionId || "").trim();
  if (!apiAny?.getConfig || !sessionId) {
    // 无会话/配置未就绪 → 直接走 HTTP 兜底
    startWorldClockFallbackPolling();
    return;
  }
  worldClockChannel = new WorldClockChannel({
    baseUrl: () => String(apiAny["getConfig"]().baseUrl || ""),
    token: () => String(apiAny["getConfig"]().token || ""),
    getSessionId: () => String(store.state.currentSessionId || "").trim(),
    events: {
      onClock: (data) => {
        applyWorldClockData(data);
        // 推送正常 → 确保轮询停着
        stopWorldClockFallbackPolling();
      },
      onStateChange: (s) => {
        if (s === "fallback") {
          // WS 放弃 → 回退 HTTP 轮询
          startWorldClockFallbackPolling();
        } else if (s === "open") {
          stopWorldClockFallbackPolling();
        }
      },
    },
  });
  worldClockChannel.connect();
}

function stopWorldClockChannel(): void {
  if (worldClockChannel) {
    worldClockChannel.destroy();
    worldClockChannel = null;
  }
}

function startWorldClockPolling() {
  stopWorldClockPolling();
  const sessionId = String(store.state.currentSessionId || "").trim();
  const mode = store.state.timeWeatherMode;
  if (mode === "realtime") {
    // 现实同步：前端本地算，不连后端
    const hour = new Date().getHours();
    const slotMap: Array<[number, string]> = [[5, "凌晨"], [7, "清晨"], [11, "上午"], [14, "正午"], [17, "下午"], [19, "黄昏"], [22, "夜晚"], [24, "深夜"]];
    const slot = slotMap.find(([h]) => hour < h)?.[1] || "凌晨";
    const weatherBySlot: Record<string, string> = { 清晨: "晴", 上午: "晴", 正午: "晴", 下午: "多云", 黄昏: "多云", 夜晚: "晴", 深夜: "阴", 凌晨: "阴" };
    store.syncWorldClockDisplay({ timeOfDay: slot, weather: weatherBySlot[slot] || "晴" });
    return;
  }
  void fetchWorldClockOnce(); // 立即拉一次当前值（不等首推）
  // WS 推送优先；WS 放弃（fallback）时由 onStateChange 自动起 HTTP 兜底轮询
  startWorldClockChannel();
}
function stopWorldClockPolling() {
  stopWorldClockFallbackPolling();
  stopWorldClockChannel();
}

function stopVoiceRecognition() {
  voiceHoldActive.value = false;
  voiceHoldCancelPending.value = false;
  voiceHoldPointerId.value = null;

  // 安卓 App 内：通知原生层直接取消，不返回文字
  if (isAndroidDevice.value && typeof (window as any).Android !== "undefined") {
    (window as any).Android.cancelSpeech();
    voiceListening.value = false;
    voiceTranscribing.value = false;
    return;
  }

  // 网页环境：清空流和实例
  if (speechRecognition) {
    try {
      speechRecognition.stop();
    } catch {
      // noop
    }
    speechRecognition = null;
  }
  if (mediaRecorder) {
    try {
      discardNextRecording = true;
      if (mediaRecorder.state !== "inactive") {
        mediaRecorder.stop();
      }
    } catch {
      // noop
    }
    mediaRecorder = null;
  }
  if (mediaStream) {
    mediaStream.getTracks().forEach((track) => track.stop());
    mediaStream = null;
  }
  mediaChunks = [];
  voiceListening.value = false;
}

async function transcribeVoiceBlob(blob: Blob) {
  voiceTranscribing.value = true;
  try {
    const audioBase64 = await fileToDataUrl(blob);
    const text = await store.transcribeRuntimeVoice(audioBase64, store.state.currentSessionId);
    if (!text) {
      store.state.notice = "语音识别未返回文本";
      return;
    }
    // 安卓模式下根据模式包裹文字
    const finalText = isAndroidDevice.value && pendingAndroidVoiceMode
      ? wrapVoiceText(text, pendingAndroidVoiceMode)
      : text;
    pendingAndroidVoiceMode = null;
    store.state.sendText = finalText;
    await submit();
  } catch (error: any) {
    store.state.notice = `语音识别失败: ${error?.message || "未知错误"}`;
  } finally {
    voiceTranscribing.value = false;
  }
}

function stopVoiceRecordingAndTranscribe() {
  // 安卓 App 内：通知原生层停止录音，原生会通过 onNativeSpeechResult 把文字传回来
  if (isAndroidDevice.value && typeof (window as any).Android !== "undefined") {
    // 先立刻清 UI 状态，别等原生回调，防止卡住
    voiceListening.value = false;
    voiceTranscribing.value = true;
    (window as any).Android.stopSpeech();
    return;
  }
  // 网页环境
  const recorder = mediaRecorder;
  if (!recorder) return;
  try {
    recorder.stop();
  } catch (error: any) {
    voiceListening.value = false;
    store.state.notice = `结束录音失败: ${error?.message || "未知错误"}`;
  }
}

/**
 * 安卓浏览器的http 的权限可能有所限制
 * chrome-138.0.7204.179.apk
 * https://files06.tchspt.com/down/chrome-138.0.7204.179.apk
 * adb install -r chrome-138.0.7204.179.apk
 *
 * chrome://flags/#unsafely-treat-insecure-origin-as-secure
 * Insecure origins treated as secure（高亮标黄的选项）
 * 填入：http://{ip}:{port}
 * 如：http://10.10.3.183:5173
 * unsafely-treat-insecure-origin-as-secure:已启用
 *
 */
async function startVoiceRecognition() {
  // 安卓 App 内：彻底走原生录音，绝不碰 H5 的 getUserMedia，避免抢麦冲突
  if (isAndroidDevice.value && typeof (window as any).Android !== "undefined") {
    const ok = await ensureMicPermission();
    if (!ok) {
      voiceListening.value = false;
      resetVoiceHoldState();
      store.state.notice = "需要麦克风权限才能录音";
    }
    // 原生已接管麦克风硬件，直接 return，绝不往下走 H5 录音！
    return;
  }

  if (!browserSpeechSupported.value) {
    if (!isAndroidDevice.value) {
      inputMode.value = "text";
      store.state.notice = "当前浏览器暂不支持语音输入，已切换文字输入";
      nextTick(() => {
        const textarea = document.querySelector<HTMLTextAreaElement>(".play-textarea");
        textarea?.focus();
      });
    } else {
      store.state.notice = "语音功能需要 App 环境，请在 Toonflow App 内使用";
    }
    return;
  }
  try {
     WebDebugLogUtil.log("getUserMedia ing");
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
     WebDebugLogUtil.log("getUserMedia ed");
    mediaStream = stream;
    mediaChunks = [];
    const mimeType = MediaRecorder.isTypeSupported("audio/webm;codecs=opus")
      ? "audio/webm;codecs=opus"
      : MediaRecorder.isTypeSupported("audio/webm")
        ? "audio/webm"
        : "";
    const recorder = mimeType ? new MediaRecorder(stream, { mimeType }) : new MediaRecorder(stream);
    mediaRecorder = recorder;
    // 立即进入录音态，避免 onstart 延迟时看起来像"没有按住效果"。
    voiceListening.value = true;
    recorder.onstart = () => {
       WebDebugLogUtil.log("recorder.onstart ");
      voiceListening.value = true;
    };
    recorder.ondataavailable = (event) => {
      WebDebugLogUtil.log(" recorder.ondataavailable ");
      if (event.data && event.data.size > 0) {
        mediaChunks.push(event.data);
      }
    };
    recorder.onerror = () => {
       WebDebugLogUtil.log(" recorder.onerror ");
      voiceListening.value = false;
      store.state.notice = "语音识别失败";
    };
    recorder.onstop = async () => {
       WebDebugLogUtil.log(" recorder.onstop ");
      const chunks = mediaChunks.slice();
      mediaChunks = [];
      voiceListening.value = false;
      mediaRecorder = null;
      if (mediaStream) {
        mediaStream.getTracks().forEach((track) => track.stop());
        mediaStream = null;
      }
      if (discardNextRecording) {
        discardNextRecording = false;
        return;
      }
      if (!chunks.length) {
        store.state.notice = "录音内容为空";
        return;
      }
      const blob = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
      await transcribeVoiceBlob(blob);
    };
    WebDebugLogUtil.log("recorder.start ing ");
    recorder.start();
    WebDebugLogUtil.log("recorder.start ed ");
  } catch (error: any) {
    WebDebugLogUtil.log("startVoiceRecognition");
    WebDebugLogUtil.log(error);
    voiceListening.value = false;
    resetVoiceHoldState();
    // 安卓设备模式下不切换到文字模式
    if (!isAndroidDevice.value) {
      inputMode.value = "text";
    }
    store.state.notice = `无法开始录音: ${error?.message || "未知错误"}`;
  }
}

function handleVoicePrimary() {
  if (!canPlayerInput.value) {
    store.state.notice = runtimeProgressHint.value || "当前还没轮到用户发言";
    return;
  }
  if (voiceTranscribing.value) return;
  if (voiceListening.value) {
    stopVoiceRecordingAndTranscribe();
    return;
  }
  startVoiceRecognition();
}

// 移动端语音输入面板事件处理
async function onMobileVoiceSend(text: string, mode: "dialogue" | "action") {
  if (!canPlayerInput.value) {
    store.state.notice = runtimeProgressHint.value || "当前还没轮到用户发言";
    return;
  }
  store.state.sendText = text;
  await submit();
}

// function onMobileVoiceStart() {
//   // 如果不是原生语音，使用 Web 录音
//   if (!hasNativeVoice.value && browserSpeechSupported.value) {
//     startVoiceRecognition();
//   }
// }
//
// function onMobileVoiceCancel() {
//   stopVoiceRecognition();
// }
//
// function onMobileVoiceModeChange(mode: "dialogue" | "action") {
//   mobileVoiceMode.value = mode;
// }

function beginVoiceHoldInteraction(target: EventTarget | null, startY: number, pointerId: number | null) {
  if (!canPlayerInput.value) {
    store.state.notice = runtimeProgressHint.value || "当前还没轮到用户发言";
    return;
  }
  if (voiceTranscribing.value || voiceListening.value || voiceHoldActive.value) {
    return;
  }
  voiceHoldActive.value = true;
  voiceHoldCancelPending.value = false;
  voiceHoldStartY.value = startY;
  voiceHoldPointerId.value = pointerId;
  if (target instanceof HTMLElement && pointerId != null) {
    try {
      target.setPointerCapture(pointerId);
    } catch {
      // noop
    }
  }
  void startVoiceRecognition().catch(() => {
    voiceListening.value = false;
    resetVoiceHoldState();
  });
}

function updateVoiceHoldInteraction(currentY: number) {
  if (!voiceHoldActive.value) return;
  voiceHoldCancelPending.value = voiceHoldStartY.value - currentY > 72;
}

function finishVoiceHoldInteraction(target: EventTarget | null, pointerId: number | null, cancel = false) {
  if (!voiceHoldActive.value) return;
  if (target instanceof HTMLElement && voiceHoldPointerId.value != null && pointerId != null) {
    try {
      target.releasePointerCapture(pointerId);
    } catch {
      // noop
    }
  }
  const shouldCancel = cancel || voiceHoldCancelPending.value;
  resetVoiceHoldState();
  if (!voiceListening.value) return;
  if (shouldCancel) {
    stopVoiceRecognition();
    return;
  }
  stopVoiceRecordingAndTranscribe();
}

function handleVoiceHoldStart(event: PointerEvent) {
  beginVoiceHoldInteraction(event.currentTarget, event.clientY, event.pointerId);
}

function handleVoiceHoldMove(event: PointerEvent) {
  if (!voiceHoldActive.value || voiceHoldPointerId.value !== event.pointerId) return;
  updateVoiceHoldInteraction(event.clientY);
}

function handleVoiceHoldEnd(event: PointerEvent) {
  finishVoiceHoldInteraction(event.currentTarget, event.pointerId, false);
}

function handleVoiceHoldCancel(event: PointerEvent) {
  finishVoiceHoldInteraction(event.currentTarget, event.pointerId, true);
}

function handleVoiceMouseDown(event: MouseEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  if (event.button !== 0) return;
  beginVoiceHoldInteraction(event.currentTarget, event.clientY, null);
}

function handleVoiceMouseMove(event: MouseEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  if (!voiceHoldActive.value) return;
  updateVoiceHoldInteraction(event.clientY);
}

function handleVoiceMouseUp(event: MouseEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  finishVoiceHoldInteraction(event.currentTarget, null, false);
}

function handleVoiceMouseLeave(event: MouseEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  finishVoiceHoldInteraction(event.currentTarget, null, true);
}

function handleVoiceTouchStart(event: TouchEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  const touch = event.touches[0];
  if (!touch) return;
  beginVoiceHoldInteraction(event.currentTarget, touch.clientY, null);
}

function handleVoiceTouchMove(event: TouchEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  const touch = event.touches[0];
  if (!touch || !voiceHoldActive.value) return;
  updateVoiceHoldInteraction(touch.clientY);
}

function handleVoiceTouchEnd(event: TouchEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  finishVoiceHoldInteraction(event.currentTarget, null, false);
}

function handleVoiceTouchCancel(event: TouchEvent) {
  if (typeof window !== "undefined" && "PointerEvent" in window) return;
  finishVoiceHoldInteraction(event.currentTarget, null, true);
}

function onMiniAction(kind: "share" | "comment") {
  if (kind === "share") {
    store.copyMessageText(`${playTitle.value} ${playSubtitle.value}`.trim());
    store.state.notice = "已复制故事标题";
    return;
  }
  store.state.notice = "评论功能待接入";
}

function toggleFavorite() {
  store.state.notice = "收藏功能待接入";
}

async function retrySessionOpen() {
  try {
    await store.retryOpenCurrentSession();
  } catch (error) {
    store.state.notice = `重试打开会话失败: ${error instanceof Error ? error.message : "未知错误"}`;
  }
}

async function pickTip(option: string) {
  if (!canPlayerInput.value) {
    store.state.notice = runtimeProgressHint.value || "当前还没轮到用户发言";
    return;
  }
  store.state.sendText = option;
  playMode.value = "live";
  await submit();
}

onBeforeUnmount(() => {
  if (pendingDotsTimer !== null) {
    window.clearInterval(pendingDotsTimer);
    pendingDotsTimer = null;
  }
  // ★ v3.1：插件实时通道随组件卸载销毁（回退 HTTP 的原有清理不受影响）
  pluginRealtimeChannel.destroy();
  // WebP 动画清理已由 useWebpAvatar 的 onBeforeUnmount 处理
  stopChapterBgmPlayback();
  clearPressTimer();
  stopVoiceRecognition();
  // 退出页面时彻底停掉回放循环 + 当前正在播放的语音 +（最关键）置位 runId
  // 防止 startPlaybackSequence 的 for 循环还在背后跑、继续触发 playMessageAudio 生成语音
  stopPlaybackSequence();
  stopRuntimeVoicePlayback();
  clearRuntimeVoiceIndicator();
});
</script>

<template>
  <section class="play-page">
    <div class="play-stage" :style="playStageStyle">
      <div class="play-stage__mask"></div>
      <div class="play-stage__shade"></div>

      <header class="play-head">
        <div class="play-head__lead">
          <button
            type="button"
            class="play-circle-btn play-circle-btn--back"
            :aria-label="store.state.debugMode ? '返回编辑' : '返回故事大厅'"
            @click="handleTopBackAction"
          >
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M15 18l-6-6 6-6"></path>
            </svg>
          </button>
          <div class="play-head__meta">
            <div class="play-head__eyebrow">{{ playTitle }}</div>
            <div class="play-head__sub">{{ playSubtitle }}</div>
            <div class="play-head__env">
              <span class="play-head__env-time">{{ store.state.timeOfDayLabel }}</span>
              <span class="play-head__env-weather">{{ store.state.weatherLabel }}</span>
              <select class="play-head__env-mode" :value="store.state.timeWeatherMode" @change="onTimeModeChange">
                <option value="tick">轮转 tick</option>
                <option value="narrative">剧情推动</option>
                <option value="realtime">现实同步</option>
                <option value="manual">手动</option>
              </select>
              <!-- manual 模式下手动选时间/天气 -->
              <select v-if="store.state.timeWeatherMode === 'manual'" class="play-head__env-time" @change="onManualClockChange" v-model="store.state.timeOfDayLabel">
                <option value="清晨">清晨</option><option value="上午">上午</option><option value="正午">正午</option>
                <option value="下午">下午</option><option value="黄昏">黄昏</option><option value="夜晚">夜晚</option>
                <option value="深夜">深夜</option><option value="午夜">午夜</option>
              </select>
              <select v-if="store.state.timeWeatherMode === 'manual'" class="play-head__env-weather" @change="onManualClockChange" v-model="store.state.weatherLabel">
                <option value="晴">晴</option><option value="多云">多云</option><option value="阴">阴</option>
                <option value="雨">雨</option><option value="雾">雾</option>
              </select>
              <!-- ★ 事件链 v2：事件状态面板开关 -->
              <button
                type="button"
                class="play-head__env-event"
                :class="{ 'play-head__env-event--active': store.state.eventPanelOpen }"
                :aria-label="store.state.eventPanelOpen ? '收起事件面板' : '展开事件面板'"
                @click="store.toggleEventPanel()"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 6h16M4 12h10M4 18h7"></path>
                </svg>
                <span>事件</span>
              </button>
            </div>
          </div>
        </div>
        <div class="play-head__actions">
          <button type="button" class="play-circle-btn" :aria-label="autoVoice ? '静音' : '开启语音'" @click="toggleAutoVoice">
            <svg v-if="autoVoice" viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 10v4h4l5 4V6l-5 4H5z"></path>
              <path d="M18 9a4 4 0 010 6"></path>
              <path d="M20 7a7 7 0 010 10"></path>
            </svg>
            <svg v-else viewBox="0 0 24 24" aria-hidden="true">
              <path d="M5 10v4h4l5 4V6l-5 4H5z"></path>
              <path d="M18 9l-6 6"></path>
              <path d="M12 9l6 6"></path>
            </svg>
          </button>
        </div>
      </header>

      <!-- ★ 事件链 v2：事件状态面板（半透明） -->
      <section v-if="store.state.eventPanelOpen" class="event-panel">
        <!--
          ★ 状态行：显示"现在在干嘛"的实时状态。
          左侧是状态标签 + 转动的圈 + 会变的状态文案；
          右侧是【切换面板】按钮（默认事件面板）与收起按钮。
          ★ 面板分类（事件/章节/编排/记忆）不再是常驻标签页，收进「切换面板」下拉里，
            顶部位置全部留给真正的运行状态。
        -->
        <div class="event-panel__statusbar">
          <span class="event-panel__status-label">状态</span>
          <!-- 转动的圈：busy 时持续旋转，表示系统正在干活；空闲时静止 -->
          <span
            class="event-panel__status-spinner"
            :class="{ 'event-panel__status-spinner--busy': eventPanelRuntimeStatus.busy }"
            aria-hidden="true"
          ></span>
          <span class="event-panel__status-text">{{ eventPanelRuntimeStatus.text }}</span>

          <!-- 面板切换：下拉按钮 + 菜单 -->
          <div ref="eventPanelSwitcherRef" class="event-panel__switcher">
            <button
              type="button"
              class="event-panel__switcher-btn"
              :aria-expanded="eventPanelSwitcherOpen"
              aria-haspopup="menu"
              @click="toggleEventPanelSwitcher()"
            >
              <span class="event-panel__switcher-btn-label">切换面板</span>
              <span class="event-panel__switcher-btn-value">{{ eventPanelCurrentTabLabel }}</span>
              <svg class="event-panel__switcher-caret" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M6 9l6 6 6-6"></path>
              </svg>
            </button>
            <div v-if="eventPanelSwitcherOpen" class="event-panel__switcher-menu" role="menu">
              <button
                v-for="tab in EVENT_PANEL_TABS"
                :key="tab.key"
                type="button"
                role="menuitem"
                class="event-panel__switcher-item"
                :class="{ 'event-panel__switcher-item--active': store.state.eventPanelTab === tab.key }"
                @click="selectEventPanelTab(tab.key)"
              >
                {{ tab.label }}
              </button>
            </div>
          </div>

          <button type="button" class="event-panel__close" aria-label="收起事件面板" @click="store.toggleEventPanel()">
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M6 6l12 12M18 6L6 18"></path>
            </svg>
          </button>
        </div>

        <!-- 事件 tab -->
        <div v-if="store.state.eventPanelTab === 'event'" class="event-panel__body">
          <!--
            ★ 当前事件行：面板默认唯一可见的内容。
            结构：当前事件 (剧情/自由) {事件摘要} {事件进度} 【展开按钮】【章节判定】
          -->
          <div class="event-panel__current">
            <span class="event-panel__current-label">当前事件</span>
            <span class="event-panel__current-flow">{{ eventPanelCurrentFlowLabel }}</span>
            <!--
              当前事件摘要：文本超出可视宽度时自动跑马灯滚动，短文本保持静态。
              - ref 用于测量 scrollWidth/clientWidth；
              - 动画只平移内部 track，不改动外层布局，避免挤压进度条与按钮。
            -->
            <span
              ref="eventPanelSummaryRef"
              class="event-panel__current-summary"
              :class="{ 'event-panel__current-summary--marquee': eventPanelSummaryMarqueeDistance > 0 }"
              :style="eventPanelSummaryMarqueeStyle"
            ><span class="event-panel__current-summary-track">{{ eventPanelCurrentSummary }}</span></span>
            <span v-if="eventPanelProgressText" class="event-panel__current-progress">
              <span class="event-panel__progress" aria-hidden="true">
                <span
                  class="event-panel__progress-fill"
                  :style="{ width: `${Math.round(eventPanelProgressRatio * 100)}%` }"
                ></span>
              </span>
              <span class="event-panel__progress-text">{{ eventPanelProgressText }}</span>
            </span>
            <button type="button" class="event-panel__link" @click="toggleEventPanelExpanded()">
              {{ eventPanelExpanded ? "收起" : "展开" }}
            </button>
            <button type="button" class="event-panel__link" @click="selectEventPanelTab('chapter')">章节判定</button>
          </div>

          <!-- ★ 展开后才显示事件记录（5 条：当前事件为倒数第 3 条，倒数 4、5 为将要发生的事件） -->
          <template v-if="eventPanelExpanded">
            <!-- 自由模式提示：自由模式不调用章节判定与事件进度判定，事件由编排 AI 推进 -->
            <div v-if="eventPanelIsFreeMode" class="event-panel__notice">
              自由模式：不进行章节判定与事件进度判定，事件由角色编排持续推进，下方事实由编排结果累积产生。
            </div>
            <!-- 自由模式事实流：编排 AI 每轮写入的事实 -->
            <div v-if="eventPanelIsFreeMode && eventPanelFreeModeFacts.length" class="event-panel__section-title">
              已累积事实
            </div>
            <div v-if="eventPanelIsFreeMode && eventPanelFreeModeFacts.length" class="event-panel__list-wrap">
              <ul class="event-panel__list event-panel__list--facts">
                <li v-for="(fact, index) in eventPanelFreeModeFacts" :key="`free-fact-${index}`" class="event-panel__fact">
                  {{ fact }}
                </li>
              </ul>
            </div>
            <div class="event-panel__list-wrap">
              <ul ref="eventPanelListRef" class="event-panel__list">
                <li
                  v-for="item in eventPanelWindowItems"
                  :key="`${item.index}-${item.summary}`"
                  class="event-panel__item"
                  :class="{
                    'event-panel__item--current': item.isCurrent,
                    'event-panel__item--upcoming': item.isUpcoming,
                  }"
                >
                  <span class="event-panel__item-flow">{{ eventPanelFlowLabel(item.flowType) }}</span>
                  <span class="event-panel__item-summary">{{ item.summary || "（未命名事件）" }}</span>
                  <!--
                    状态位只对已发生的事件有意义（i 进行中 / s 已完成 / f 已失败）。
                    倒数 4、5 条是"将要发生的事件"，后端标为 u（待发生），
                    这里显示「待」而不是 i，避免把还没发生的事件误读成已在进行。
                  -->
                  <span
                    v-if="item.isUpcoming || item.displayStatus === 'u'"
                    class="event-panel__item-status event-panel__item-status--u"
                  >
                    待
                  </span>
                  <span v-else class="event-panel__item-status" :class="`event-panel__item-status--${item.displayStatus}`">
                    ({{ item.displayStatus }})
                  </span>
                  <span v-if="item.facts.length" class="event-panel__item-facts">
                    事实：{{ item.facts.join("；") }}
                  </span>
                </li>
                <li v-if="!eventPanelWindowItems.length" class="event-panel__empty">暂无事件记录</li>
              </ul>
              <button
                v-if="eventPanelWindowItems.length > 3"
                type="button"
                class="event-panel__to-bottom"
                aria-label="滚动到最新事件"
                @click="scrollEventPanelToBottom()"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 5v14M6 13l6 6 6-6"></path>
                </svg>
              </button>
            </div>
          </template>
        </div>

        <!-- 章节 tab -->
        <div v-else-if="store.state.eventPanelTab === 'chapter'" class="event-panel__body">
          <!--
            ★ 自由模式：章节判定本身不适用（没有成功/失败/缓和预测），
              但"发生了什么事实"要照常显示 —— 事实由编排 AI 累积产生。
          -->
          <div v-if="eventPanelChapterPanel?.notApplicable" class="event-panel__notice event-panel__notice--muted">
            {{ eventPanelChapterNotApplicableText }}
          </div>
          <div class="event-panel__section-title">发生了什么事实</div>
          <div class="event-panel__list-wrap">
            <ul ref="eventPanelChapterListRef" class="event-panel__list event-panel__list--facts">
              <li v-for="(fact, index) in eventPanelChapterFacts" :key="`fact-${index}`" class="event-panel__fact">
                {{ fact }}
              </li>
              <li v-if="!eventPanelChapterFacts.length" class="event-panel__empty">{{ eventPanelChapterEmptyText }}</li>
            </ul>
            <button
              v-if="eventPanelChapterFacts.length > 3"
              type="button"
              class="event-panel__to-bottom"
              aria-label="滚动到最新事实"
              @click="scrollChapterFactsToBottom()"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5v14M6 13l6 6 6-6"></path>
              </svg>
            </button>
          </div>
          <!-- 成功/失败/缓和预测只属于剧情模式，自由模式不展示 -->
          <template v-if="!eventPanelChapterPanel?.notApplicable">
            <div class="event-panel__predict event-panel__predict--failure">
              <span class="event-panel__predict-label">失败预测</span>
              <span class="event-panel__predict-text">{{ eventPanelChapterPanel?.failurePrediction || "暂无" }}</span>
            </div>
            <div class="event-panel__predict event-panel__predict--success">
              <span class="event-panel__predict-label">成功预测</span>
              <span class="event-panel__predict-text">{{ eventPanelChapterPanel?.successPrediction || "暂无" }}</span>
            </div>
            <div class="event-panel__predict event-panel__predict--neutral">
              <span class="event-panel__predict-label">缓和预测</span>
              <span class="event-panel__predict-text">{{ eventPanelChapterPanel?.neutralPrediction || "暂无" }}</span>
            </div>
            <div v-if="eventPanelChapterPanel?.reason" class="event-panel__reason">
              判定：{{ eventPanelChapterPanel.reason }}
            </div>
          </template>
        </div>

        <!-- 编排 tab -->
        <div v-else-if="store.state.eventPanelTab === 'orchestration'" class="event-panel__body">
          <!--
            ★ 编排视图为空分两种，要区别对待：
            1) abnormal=true  → 写入链路把真实编排清空了，是异常，用警示样式标红；
            2) legacy=true    → 老会话压根没有 lastOrchestrationView 字段（数据不适用），
                                做一次编排后会自动补上，用中性提示即可，别吓人。
            正常情况必然有内容：角色说话、交还用户、小游戏播报都算编排。
          -->
          <div
            v-if="eventPanelOrchestrationPanel && !eventPanelOrchestrationPanel.hasContent"
            class="event-panel__notice"
            :class="eventPanelOrchestrationPanel.abnormal
              ? 'event-panel__notice--warning'
              : 'event-panel__notice--muted'"
          >
            {{ eventPanelOrchestrationPanel.idleReason
              || (eventPanelOrchestrationPanel.abnormal ? "异常：没有记录到编排信息" : "该会话尚无编排记录") }}
          </div>
          <template v-else>
            <div class="event-panel__kv">
              <span class="event-panel__kv-label">发言人</span>
              <span class="event-panel__kv-text">{{ eventPanelOrchestrationPanel?.role || "暂无" }}</span>
            </div>
            <div class="event-panel__kv">
              <span class="event-panel__kv-label">动机</span>
              <span class="event-panel__kv-text">{{ eventPanelOrchestrationPanel?.motive || "暂无" }}</span>
            </div>
            <div class="event-panel__kv">
              <span class="event-panel__kv-label">章节判定</span>
              <span class="event-panel__kv-text">{{ eventPanelOrchestrationPanel?.outcome || "暂无" }}</span>
            </div>
            <div class="event-panel__kv">
              <span class="event-panel__kv-label">仲裁分支</span>
              <span class="event-panel__kv-text">{{ eventPanelArbitrationLabel }}</span>
            </div>
          </template>
        </div>

        <!-- 记忆 tab -->
        <div v-else class="event-panel__body">
          <div class="event-panel__section-title">
            记忆摘要
            <span v-if="eventPanelMemoryPanel?.pending" class="event-panel__pending">整理中</span>
          </div>
          <div class="event-panel__memory-summary">
            {{ eventPanelMemoryPanel?.summary || "暂无记忆摘要" }}
          </div>
          <ul class="event-panel__list event-panel__list--facts">
            <li v-for="(fact, index) in eventPanelMemoryFacts" :key="`memory-${index}`" class="event-panel__fact">
              {{ fact }}
            </li>
            <li v-if="!eventPanelMemoryFacts.length" class="event-panel__empty">暂无记忆事实</li>
          </ul>
        </div>
      </section>

      <div class="play-ai-mark">AI</div>
      <div v-if="playMode === 'history'" class="play-mode-badge">{{ isSessionPlaybackMode ? "剧情回放" : "历史模式" }}</div>
      <div
        v-if="(playMode !== 'history' || (isSessionPlaybackMode && playbackViewMode === 'single')) && currentLiveFigureFgPath"
        class="play-figure-stage"
      >
        <div class="play-figure-stage__glow"></div>
        <div v-if="currentLiveFigureFgPath" class="play-figure play-figure--fg" :key="currentLiveFigureFgPath" :style="{ backgroundImage: `url(${liveFigureDisplayedPath})`, backgroundSize:`auto 100%`}"></div>
        <div class="play-figure-stage__fade"></div>
      </div>
      <div
        ref="messageViewport"
        class="play-thread"
        :class="{
          'play-thread--history': playMode === 'history' && !(isSessionPlaybackMode && playbackViewMode === 'single'),
          'play-thread--single-mode': playMode !== 'history' || (isSessionPlaybackMode && playbackViewMode === 'single'),
        }"
      >
        <div v-if="!displayMessages.length && !playOpenOverlayVisible" class="play-empty">{{ emptySessionHint }}<button v-if="playTurnRetryable" type="button" class="play-empty-retry" @click="retryRuntimeMessage">[重试]</button></div>
        <div v-else-if="playMode === 'history' && !(isSessionPlaybackMode && playbackViewMode === 'single')" class="play-thread__history">
          <!-- 瀑布式加载指示器 -->
          <div v-if="store.state.sessionHistoryLoading" class="play-history-loading">
            <span class="play-history-loading__dot"></span>
            <span class="play-history-loading__dot"></span>
            <span class="play-history-loading__dot"></span>
          </div>
          <template v-for="message in displayMessages" :key="message.id">
            <article
              v-if="isRuntimeRetryMessage(message)"
              class="play-runtime-retry play-runtime-retry--history"
            >
              <div class="play-runtime-retry__title">{{ messageTitle(message) }}</div>
              <div class="play-runtime-retry__content">{{ message.content || "模型调用失败" }}</div>
              <button type="button" class="play-runtime-retry__button" @click="retryRuntimeMessage">
                {{ runtimeRetryLabel(message) }}
              </button>
            </article>
            <article
              v-else
              class="play-bubble-item"
              :class="{ 'play-bubble-item--player': message.roleType === 'player' }"
              @dblclick.stop="openMenu(message, $event)"
              @contextmenu.prevent.stop="openMenu(message, $event)"
              @pointerdown="handlePressStart(message, $event)"
              @pointerup="handlePressEnd"
              @pointerleave="handlePressEnd"
              @pointercancel="handlePressEnd"
            >
              <div v-if="message.roleType !== 'player'" class="play-bubble-avatar">
                <LayeredAvatar
                  :foreground-path="messageAvatarPath(message)"
                  :background-path="messageAvatarBgPath(message)"
                  :alt="messageTitle(message)"
                  :animated="true"
                  :animation-duration="messageAvatarDuration(message)"
                  :first-frame-path="messageAvatarFirstFrame(message)"
                >
                  <span>{{ messageTitle(message).slice(0, 1) }}</span>
                </LayeredAvatar>
              </div>

              <div class="play-bubble-wrap">
                <div class="play-bubble-title">{{ messageTitle(message) }}</div>
                <div class="play-bubble" :class="{ 'play-bubble--player': message.roleType === 'player' }">
                  <template v-if="showRuntimeMessageLoading(message)">
                    <span class="play-message-loading" aria-label="正在生成内容">
                      <span class="play-message-loading__text">{{ runtimeMessageLoadingText(message) }}</span>
                      <span class="play-message-loading__dot"></span>
                      <span class="play-message-loading__dot"></span>
                      <span class="play-message-loading__dot"></span>
                      <button
                        v-if="showRuntimeRetryButton(message)"
                        type="button"
                        class="play-bubble-status__action"
                        @click.stop="retryContinueSession"
                      >
                        重试
                      </button>
                    </span>
                  </template>
                  <span v-else class="play-bubble-content">
                    {{ messageDisplayContent(message) || "（空消息）" }}<span v-if="isMessageTyping(message)" class="typing-cursor"></span>
                  </span>
                  <!-- 尾部圆点指示器：在生成中（streaming）、加载语音（loading）、播放语音（playing）阶段都显示，
                       即使消息还处于 showRuntimeMessageLoading（"获取台词中…"）也要显示 -->
                  <span
                    v-if="messageVoiceTail(message)"
                    class="play-bubble-voice-tail"
                    :class="{
                      'is-playing': runtimeVoicePhase === 'playing',
                      'is-streaming': runtimeVoicePhase === 'streaming',
                      'is-loading': runtimeVoicePhase === 'loading',
                    }"
                  >
                    {{ messageVoiceTail(message) }}
                  </span>
                </div>
                <div v-if="messageReactionText(message)" class="play-bubble-reaction">{{ messageReactionText(message) }}</div>
                <div
                  v-if="playerMessagePendingText(message)"
                  class="play-bubble-status"
                  :class="{ 'is-error': isLocalFailedPlayerMessage(message) }"
                >
                  <span>{{ playerMessagePendingText(message) }}</span>
                  <button
                    v-if="isLocalFailedPlayerMessage(message)"
                    type="button"
                    class="play-bubble-status__action"
                    @click.stop="retryFailedPlayerMessage(message)"
                  >
                    重试
                  </button>
                  <button
                    v-if="isLocalFailedPlayerMessage(message)"
                    type="button"
                    class="play-bubble-status__action"
                    @click.stop="rewriteFailedPlayerMessage(message)"
                  >
                    改写
                  </button>
                </div>
              </div>

              <div v-if="message.roleType === 'player'" class="play-bubble-avatar">
                <LayeredAvatar
                  :foreground-path="messageAvatarPath(message)"
                  :background-path="messageAvatarBgPath(message)"
                  :alt="messageTitle(message)"
                  :animated="true"
                  :animation-duration="messageAvatarDuration(message)"
                  :first-frame-path="messageAvatarFirstFrame(message)"
                >
                  <span>{{ messageTitle(message).slice(0, 1) }}</span>
                </LayeredAvatar>
              </div>
            </article>
          </template>
        </div>
        <div v-else class="play-thread__single">
          <div class="play-thread__single-stage">
            <div class="play-live-stack">
              <article
                v-if="currentLiveMessage && isRuntimeRetryMessage(currentLiveMessage)"
                class="play-live-card play-live-card--runtime-retry"
              >
                <div class="play-live-card__title">{{ messageTitle(currentLiveMessage) }}</div>
                <div class="play-runtime-retry__content">{{ currentLiveMessage.content || "模型调用失败" }}</div>
                <button type="button" class="play-runtime-retry__button" @click="retryRuntimeMessage">
                  {{ runtimeRetryLabel(currentLiveMessage) }}
                </button>
              </article>
              <article
                v-else-if="currentLiveMessage"
                class="play-live-card"
                :class="{ 'play-live-card--player': currentLiveMessage.roleType === 'player' }"
                @dblclick.stop="openMenu(currentLiveMessage, $event)"
                @contextmenu.prevent.stop="openMenu(currentLiveMessage, $event)"
                @pointerdown="handlePressStart(currentLiveMessage, $event)"
                @pointerup="handlePressEnd"
                @pointerleave="handlePressEnd"
                @pointercancel="handlePressEnd"
              >
                <div class="play-live-card__title">{{ messageTitle(currentLiveMessage) }}</div>
                <div class="play-live-card__body">
                  <template v-if="showRuntimeMessageLoading(currentLiveMessage)">
                    <span class="play-message-loading" aria-label="正在生成内容">
                      <span class="play-message-loading__text">{{ runtimeMessageLoadingText(currentLiveMessage) }}</span>
                      <span class="play-message-loading__dot"></span>
                      <span class="play-message-loading__dot"></span>
                      <span class="play-message-loading__dot"></span>
                      <button
                        v-if="showRuntimeRetryButton(currentLiveMessage)"
                        type="button"
                        class="play-bubble-status__action"
                        @click.stop="retryContinueSession"
                      >
                        重试
                      </button>
                    </span>
                  </template>
                  <span v-else>{{ messageDisplayContent(currentLiveMessage) || "（空消息）" }}</span>
                  <span
                    v-if="messageVoiceTail(currentLiveMessage)"
                    class="play-bubble-voice-tail"
                    :class="{
                      'is-playing': runtimeVoicePhase === 'playing',
                      'is-streaming': runtimeVoicePhase === 'streaming',
                      'is-loading': runtimeVoicePhase === 'loading',
                    }"
                  >
                    {{ messageVoiceTail(currentLiveMessage) }}
                  </span>
                </div>
                <div v-if="messageReactionText(currentLiveMessage)" class="play-bubble-reaction play-bubble-reaction--live">
                  {{ messageReactionText(currentLiveMessage) }}
                </div>
                <div
                  v-if="playerMessagePendingText(currentLiveMessage)"
                  class="play-bubble-status play-bubble-status--live"
                  :class="{ 'is-error': isLocalFailedPlayerMessage(currentLiveMessage) }"
                >
                  <span>{{ playerMessagePendingText(currentLiveMessage) }}</span>
                  <button
                    v-if="isLocalFailedPlayerMessage(currentLiveMessage)"
                    type="button"
                    class="play-bubble-status__action"
                    @click.stop="retryFailedPlayerMessage(currentLiveMessage)"
                  >
                    重试
                  </button>
                  <button
                    v-if="isLocalFailedPlayerMessage(currentLiveMessage)"
                    type="button"
                    class="play-bubble-status__action"
                    @click.stop="rewriteFailedPlayerMessage(currentLiveMessage)"
                  >
                    改写
                  </button>
                </div>
              </article>
              <button
                v-if="playMode !== 'history' && playMode !== 'setting' && playMode !== 'tips'"
                type="button"
                class="play-tip-fab"
                @click="toggleTipsMode"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 3l1.6 4.4L18 9l-4.4 1.6L12 15l-1.6-4.4L6 9l4.4-1.6L12 3z"></path>
                </svg>
              </button>
              <button
                v-if="playMode !== 'history' && playMode !== 'setting' && playMode !== 'tips'"
                type="button"
                class="orchestrate-tio-fab"
                :disabled="orchestrateOptionsLoading"
                @click="toggleOrchestrateOptions"
                title="编排选项"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M4 6h16v2H4zm0 5h16v2H4zm0 5h10v2H4z"></path>
                </svg>
              </button>
              <button
                v-if="playMode !== 'history' && playMode !== 'setting' && playMode !== 'tips'"
                type="button"
                class="player-skip-btn"
                :disabled="!canPlayerSpeak || store.state.sendPending || store.state.runtimeProcessingPending"
                @click="onPlayerSkip"
                title="跳过发言"
              >
                跳过
              </button>
              <!-- 插嘴：旁白/NPC 连续推进时，点击后下一轮编排强制安排用户发言 -->
              <button
                v-if="playMode !== 'history' && playMode !== 'setting' && playMode !== 'tips'"
                type="button"
                class="player-interrupt-btn"
                :class="{ 'is-active': store.state.interruptSpeechPending }"
                :disabled="canPlayerSpeak"
                @click="onInterruptSpeech"
                :title="store.state.interruptSpeechPending ? '已插嘴，下个编排将安排你发言' : '插嘴：下一轮编排安排你发言'"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M21 11.5a8.38 8.38 0 01-.9 3.8 8.5 8.5 0 01-7.6 4.7 8.38 8.38 0 01-3.8-.9L3 21l1.9-5.7a8.38 8.38 0 01-.9-3.8 8.5 8.5 0 014.7-7.6 8.38 8.38 0 013.8-.9h.5a8.48 8.48 0 018 8v.5z"></path>
                  <path d="M12 8v6"></path>
                  <path d="M9 11h6"></path>
                </svg>
              </button>
              <!-- 深度回忆：会话级开关，开启后角色发言会翻查更早的角色专属记忆（只改配额，不改说话人） -->
              <button
                v-if="playMode !== 'history' && playMode !== 'setting' && playMode !== 'tips'"
                type="button"
                class="player-deepthink-btn"
                :class="{ 'is-active': store.state.speakerRecallEnabled }"
                @click="onToggleSpeakerRecall"
                :title="store.state.speakerRecallEnabled
                  ? '深度回忆：已开启（角色会翻查更早的记忆，稍慢）'
                  : '深度回忆：关闭中（角色只看最近记忆）'"
              >
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <!-- 放大镜 + 历史弧线：表示"翻更早的记忆" -->
                  <circle cx="11" cy="11" r="6"></circle>
                  <path d="M20 20l-4.2-4.2"></path>
                  <path d="M8.5 11a2.5 2.5 0 015 0"></path>
                </svg>
              </button>
              <button
                v-if="shouldShowContinueNarrative"
                type="button"
                class="continue-narrative-btn"
                :disabled="store.state.sendPending || store.state.runtimeProcessingPending"
                @click="onContinueNarrative"
                title="继续编排"
              >
                继续编排
              </button>
            </div>
          </div>
          <div v-if="orchestrateOptionsVisible" class="orchestrate-options-panel">
            <div class="orchestrate-options-header">
              <span>编排选项</span>
              <button type="button" class="orchestrate-options-close" @click="orchestrateOptionsVisible = false">关闭</button>
            </div>
            <div v-if="orchestrateOptionsLoading" class="orchestrate-options-loading">生成中...</div>
            <div v-else class="orchestrate-options-list">
              <button
                v-for="(item, index) in orchestrateOptionsList"
                :key="`opt-${index}`"
                type="button"
                class="orchestrate-option"
                @click="onOrchestrateOptionPick(item)"
              >
                <span class="orchestrate-option-role marquee-container"><span class="marquee-content">{{ item.role }}</span></span>
                <span class="orchestrate-option-motive marquee-container"><span class="marquee-content">{{ item.motive }}</span></span>
              </button>
              <button
                type="button"
                class="orchestrate-options-refresh"
                :disabled="orchestrateOptionsLoading"
                @click="onOrchestrateRefresh"
              >
                换一换
              </button>
            </div>
          </div>
        </div>
        <div v-if="playOpenOverlayVisible" class="play-loading-mask">
          <div class="play-loading-card">
            <div v-if="store.state.sessionOpening" class="play-loading-spinner"></div>
            <div class="play-loading-title">{{ playOpenOverlayTitle }}</div>
            <div class="play-loading-sub">{{ playOpenOverlaySub }}</div>
            <button
              v-if="sessionOpenErrorText"
              type="button"
              class="play-loading-action"
              @click="retrySessionOpen"
            >
              重试打开
            </button>
          </div>
        </div>
        <div v-if="debugLoading" class="play-loading-mask">
          <div class="play-loading-card">
            <div class="play-loading-spinner"></div>
            <div class="play-loading-title">进入调试中</div>
            <div class="play-loading-sub">{{ debugLoadingStage }}</div>
          </div>
        </div>
      </div>

      <section v-if="playMode === 'setting'" class="play-sheet play-sheet--setting">
        <div class="play-sheet__head play-sheet__head--center">
          <div>
            <div class="play-sheet__title">{{ playTitle }}</div>
            <div class="play-sheet__sub">故事简介：{{ currentWorld?.intro || store.state.worldIntro || "暂无简介" }}</div>
          </div>
          <button type="button" class="play-sheet__close" @click="openSettingMode">关闭</button>
        </div>

        <div class="play-sheet__label">角色列表</div>
        <div class="play-role-strip">
          <button
            v-for="role in roleCards"
            :key="role.id"
            type="button"
            class="play-role-pill"
            :class="{ 'play-role-pill--active': settingSelectedRole?.id === role.id }"
            @click="settingRoleId = role.id"
          >
            <div class="play-role-pill__avatar">
              <LayeredAvatar
                :foreground-path="roleAvatarForeground(role)"
                :background-path="roleAvatarBackground(role)"
                :alt="role.name"
                :animated="true"
                :animation-duration="roleAvatarDuration(role)"
                :first-frame-path="roleAvatarFirstFrame(role)"
              >
                <span>{{ role.name.slice(0, 1) }}</span>
              </LayeredAvatar>
            </div>
            <span class="play-role-pill__name">{{ role.name }}</span>
          </button>
        </div>

        <div v-if="!allowRoleView" class="play-inline-card">
          创作者未开放"他人可查看角色设定"，当前仅展示基础信息。
        </div>
        <div v-else-if="settingSelectedRole" class="play-inline-card">
          <div class="play-inline-card__title">{{ settingSelectedRole.name }}</div>
          <!-- 身份备注：跑马灯 -->
          <div class="play-inline-card__text">身份备注：</div>
          <div v-if="settingRoleIdentityNote" class="play-inline-card__marquee">
            <span class="marquee-container role_key_information" style="display:inline-block;width:100%;overflow:hidden;">
              <span class="marquee-content" :style="{ '--marquee-duration': marqueeDuration(settingRoleIdentityNote) + 's' }">{{ settingRoleIdentityNote }}</span>
            </span>
          </div>
          <div v-else class="play-inline-card__text" style="color:rgba(216,230,249,0.45);font-style:italic;">暂无身份备注</div>
          <!-- 当前行为：跑马灯 -->
          <div class="play-inline-card__text">当前行为：</div>
          <div v-if="settingRoleCurrentBehavior" class="play-inline-card__marquee">
            <span class="marquee-container role_key_information" style="display:inline-block;width:100%;overflow:hidden;">
              <span class="marquee-content" :style="{ '--marquee-duration': marqueeDuration(settingRoleCurrentBehavior) + 's' }">{{ settingRoleCurrentBehavior }}</span>
            </span>
          </div>
          <div v-else class="play-inline-card__text" style="color:rgba(216,230,249,0.45);font-style:italic;">暂无当前行为</div>
          <div class="play-inline-card__text">角色类型：{{ roleTypeLabel(settingSelectedRole) }}</div>
          <div class="play-inline-card__text">角色设定：{{ settingSelectedRole.description || "暂无角色设定" }}</div>
          <div class="play-inline-card__text">角色音色：{{ settingSelectedRole.voice || "未绑定音色" }}</div>
          <div v-if="settingSelectedRole.sample" class="play-inline-card__text">台词示例：{{ settingSelectedRole.sample }}</div>
          <button type="button" class="play-link-text" @click="openRoleDetail(settingSelectedRole)">查看角色详情</button>
        </div>

        <button type="button" class="play-link-row" @click="enemyStatusOpen = !enemyStatusOpen">
          <span>敌人状态{{ battleEnemies.length ? `（${battleEnemies.length}）` : "" }}</span>
          <span>{{ enemyStatusOpen ? "收起 >" : ">" }}</span>
        </button>
        <div v-if="enemyStatusOpen" class="play-inline-card">
          <template v-if="battleEnemies.length">
            <div class="play-enemy-list">
              <div
                v-for="enemy in battleEnemies"
                :key="enemy.enemyId"
                class="play-enemy-card"
              >
                <div class="play-enemy-card__head">
                  <div class="play-enemy-card__avatar">
                    <LayeredAvatar
                      :foreground-path="enemy.avatarPath || null"
                      :background-path="enemy.avatarBgPath || null"
                      :alt="enemy.name"
                      :animated="true"
                      :animation-duration="enemy.avatarDurationMs || 0"
                      :first-frame-path="enemy.avatarFirstFramePath || null"
                    >
                      <span>{{ (enemy.name ?? "敌").slice(0, 1) }}</span>
                    </LayeredAvatar>
                  </div>
                  <div class="play-enemy-card__body">
                    <div class="play-enemy-card__name">
                      <span>{{ enemy.name }}</span>
                      <span class="play-enemy-card__tag">{{ enemy.isRoleEnemy ? "角色敌人" : "临时敌人" }}</span>
                    </div>
                    <div class="play-inline-card__text">简介：{{ enemy.description || "暂无简介" }}</div>
                    <div class="play-enemy-card__meta">等级 {{ enemy.level }} · HP {{ enemy.hp }}/{{ enemy.maxHp }} · MP {{ enemy.mp }}/{{ enemy.maxMp }}</div>
                  </div>
                </div>
                <div class="play-enemy-card__bar">
                 </div>
                <div class="play-enemy-card__bar play-enemy-card__bar--mana">
                  <div class="play-enemy-card__bar-fill play-enemy-card__bar-fill--mana" :style="{ width: `${battleGaugePercent(enemy.mp ?? 0, enemy.maxMp ?? 0)}%` }"></div>
                </div>
              </div>
            </div>
          </template>
          <div v-else class="play-inline-card__text">当前没有敌人。</div>
        </div>

        <button type="button" class="play-link-row" @click="toggleChapterDetail">
          <span>故事设定</span>
          <span>{{ chapterDetailOpen ? "收起 >" : ">" }}</span>
        </button>
        <div v-if="chapterDetailOpen" class="play-inline-card">
          <div class="play-inline-card__text">故事背景：{{ currentWorld?.settings?.globalBackground || store.state.globalBackground || "暂无世界背景" }}</div>
          <div class="play-inline-card__text">章节：{{ currentChapter?.title || "当前章节" }}</div>
          <div class="play-inline-card__text">开场白：{{ chapterOpeningDisplay }}</div>
          <div class="play-inline-card__text">章节编排：仅供编排师内部使用，游玩时不直接展示。</div>
          <div class="play-inline-card__text">章节进入条件：{{ chapterEntryText || "无" }}</div>
          <div class="play-inline-card__text">章节完成条件：{{ chapterCompletionText }}</div>
          <button type="button" class="play-inline-toggle" @click="toggleStatePreview">
            <span>运行状态快照</span>
            <span>{{ statePreviewExpanded ? "收起 >" : "展开 >" }}</span>
          </button>
          <pre v-if="statePreviewExpanded" class="play-state-pre">{{ statePreviewText }}</pre>
        </div>

        <button type="button" class="play-link-row" @click="toggleHelp">
          <span>help(?)</span>
          <span>{{ helpOpen ? "收起 >" : ">" }}</span>
        </button>
          <!-- 全局注册好的 Markdown 组件 -->
        <MarkdownView
          v-if="helpOpen"
          class="play-inline-card"
          :source="helpMdContent"
        />

                <button type="button" class="play-link-row" @click="toggleWorldBook">
          <span>激活的世界书{{ activatedWorldBookList.length ? `（${activatedWorldBookList.length}）` : "" }}</span>
          <span>{{ worldBookOpen ? "收起 >" : ">" }}</span>
        </button>
        <div v-if="worldBookOpen" class="play-inline-card">
          <div class="play-inline-card__title">激活的世界书条目</div>
          <div v-if="!visibleWorldBookItems.length" class="play-inline-card__text">
            暂无激活条目（章节模式或本轮无匹配）。
          </div>
          <template v-else>
            <div class="play-world-book-list">
              <div
                v-for="(item, idx) in visibleWorldBookItems"
                :key="`${worldBookPage}_${idx}`"
                class="play-world-book-item"
              >
                <div class="play-world-book-item__head">
                  <span class="play-world-book-item__title">{{ item.title || "(无标题)" }}</span>
                  <span class="play-world-book-tag" :data-category="item.category">{{ item.category }}</span>
                  <span v-if="item.constant" class="play-world-book-tag play-world-book-tag--const">常驻</span>
                  <span v-if="item.sticky != null && item.sticky > 0 && !item.constant" class="play-world-book-tag play-world-book-tag--sticky">粘性 {{ item.sticky }}</span>
                </div>
                <div class="play-world-book-item__content">{{ item.content }}</div>
              </div>
            </div>
            <div v-if="worldBookTotalPages > 1" class="play-world-book-pagination">
              <button type="button" class="button small" :disabled="worldBookPage <= 1" @click="worldBookPrev">上一页</button>
              <span>第 {{ worldBookPage }} / {{ worldBookTotalPages }} 页</span>
              <button type="button" class="button small" :disabled="worldBookPage >= worldBookTotalPages" @click="worldBookNext">下一页</button>
            </div>
          </template>
        </div>

        <button type="button" class="play-link-row" @click="toggleShopPanel">
          <span>系统商城</span>
          <span>{{ shopPanelOpen ? "收起 >" : ">" }}</span>
        </button>
        <div v-if="shopPanelOpen" class="play-inline-card">
          <div class="play-inline-card__title">商城面板</div>
          <div v-if="!shopPanelData" class="play-inline-card__text" style="color:rgba(216,230,249,0.45);font-style:italic;">
            输入 #打开商城 / #查看短刀多少钱 / #查看武器类 激活。
          </div>
          <template v-else>
            <div v-if="shopPanelData.narration" class="play-inline-card__text" style="margin-bottom:8px;">
              {{ shopPanelData.narration }}
            </div>
            <div v-if="shopPanelData.categories?.length" class="play-world-book-list">
              <div
                v-for="cat in shopPanelData.categories"
                :key="cat.key"
                class="play-world-book-item play-world-book-item--clickable"
                :class="{ 'play-world-book-item--active': shopItemFilter === cat.key }"
                @click="selectShopCategory(cat.key)"
              >
                <div class="play-world-book-item__head">
                  <span class="play-world-book-item__title">{{ cat.label }}</span>
                  <span class="play-world-book-tag">{{ cat.key }}</span>
                  <span v-if="shopItemFilter === cat.key" class="play-world-book-tag play-world-book-tag--sticky">已选</span>
                </div>
                <div v-if="cat.sampleItems?.length" class="play-world-book-item__content" style="opacity:0.75;">
                  示例：{{ cat.sampleItems.join("、") }}
                </div>
                <div class="play-shop-hint">{{ shopItemFilter === cat.key ? "再点一下取消筛选" : "点击只看此类别" }}</div>
              </div>
            </div>
            <div v-if="shopItemFilter" class="play-shop-filter-row">
              <span>当前筛选：<b>{{ shopPanelData.categories?.find((c: any) => c.key === shopItemFilter)?.label || shopItemFilter }}</b></span>
              <button type="button" class="button small" @click="shopItemFilter = ''; shopItemPage = 1">清除</button>
            </div>
            <div v-if="visibleShopItems.length" class="play-world-book-list" style="margin-top:8px;">
              <div
                v-for="(it, idx) in visibleShopItems"
                :key="`${it.category}_${shopItemPage}_${idx}_${it.name}`"
                class="play-world-book-item play-world-book-item--clickable"
                @click="clickShopItem(it)"
              >
                <div class="play-world-book-item__head">
                  <span class="play-world-book-item__title">{{ it.name }}</span>
                  <span class="play-world-book-tag">{{ it.category }}</span>
                  <span class="play-world-book-tag play-world-book-tag--sticky">{{ it.price }} 金</span>
                </div>
                <div v-if="it.desc" class="play-world-book-item__content">{{ it.desc }}</div>
                <div class="play-shop-hint">点击购买</div>
              </div>
            </div>
            <div v-else-if="shopPanelData.items?.length" class="play-inline-card__text" style="color:rgba(216,230,249,0.5);font-style:italic;margin-top:8px;">
              当前筛选下没有商品。<a href="#" @click.prevent="shopItemFilter = ''; shopItemPage = 1">查看全部</a>
            </div>
            <div v-if="(shopPanelData.items?.length || 0) > SHOP_ITEM_PAGE_SIZE" class="play-world-book-pagination">
              <button type="button" class="button small" :disabled="shopItemPage <= 1" @click="shopItemPrevPage">上一页</button>
              <span>第 {{ shopItemPage }} / {{ shopItemTotalPages }} 页</span>
              <button type="button" class="button small" :disabled="shopItemPage >= shopItemTotalPages" @click="shopItemNextPage">下一页</button>
              <button type="button" class="button small primary-solid" style="margin-left:8px;" @click="refreshShopItems">换一批</button>
            </div>
            <div v-else class="play-world-book-pagination">
              <button type="button" class="button small primary-solid" @click="refreshShopItems">换一批</button>
            </div>
          </template>
        </div>

        

        <button type="button" class="play-link-row" @click="toggleEventProgress">
          <span>当前章节事件</span>
          <span>{{ eventProgressOpen ? "收起 >" : ">" }}</span>
        </button>
        <div v-if="eventProgressOpen" class="play-inline-card">
          <div class="play-inline-card__title">当前事件进度</div>
          <div v-if="currentEventTargetText" class="play-inline-card__text">
            当前事件目标：{{ currentEventTargetText }}
          </div>
          <div class="play-inline-card__text">{{ currentEventProgressText }}</div>
          <div v-if="debugOrchestratorRuntimeText" class="play-inline-card__text">
            {{ debugOrchestratorRuntimeText }}
          </div>
          <div v-if="currentEventDigest?.eventFacts?.length" class="play-inline-card__text">
            当前事件事实：{{ currentEventDigest.eventFacts.join(" / ") }}
          </div>
          <div v-if="currentEventDigest?.memorySummary" class="play-inline-card__text">
            事件记忆：{{ currentEventDigest.memorySummary }}
          </div>
          <div v-if="visibleEventItems.length" class="play-event-list">
            <div
              v-for="item in visibleEventItems"
              :key="`${item.eventIndex || 0}_${item.eventKind || 'scene'}`"
              class="play-event-item"
            >
              <div class="play-event-item__head">
                <span class="play-event-item__index">事件 {{ item.eventIndex || 1 }}</span>
                <span class="play-event-item__meta">{{ runtimeEventFlowLabel(item) }} · {{ runtimeEventKindLabel(item.eventKind) }} · {{ runtimeEventStatusLabel(item.eventStatus) }}</span>
              </div>
              <div class="play-event-item__summary">{{ item.eventSummary || "当前事件摘要待生成" }}</div>
              <div v-if="item.eventFacts?.length" class="play-event-item__facts">
                事实：{{ item.eventFacts.join(" / ") }}
              </div>
              <div v-if="item.memorySummary" class="play-event-item__memory">
                记忆：{{ item.memorySummary }}
              </div>
            </div>
          </div>
          <template v-else-if="runtimeEventWindowText">
            <button type="button" class="play-inline-toggle" @click="toggleRuntimeEventWindowPreview">
              <span>原始事件窗口</span>
              <span>{{ runtimeEventWindowExpanded ? "收起 >" : "展开 >" }}</span>
            </button>
            <pre v-if="runtimeEventWindowExpanded" class="play-state-pre">{{ runtimeEventWindowText }}</pre>
          </template>
          <div v-else class="play-inline-card__text">当前章节事件尚未生成。</div>
        </div>

        <button type="button" class="play-link-row" @click="settingModePickerOpen = !settingModePickerOpen">
          <span>对话模式</span>
          <span>基础模式 &gt;</span>
        </button>
        <div v-if="settingModePickerOpen" class="play-inline-card">
          <div class="play-inline-card__title">✓ 基础模式（当前唯一）</div>
          <div class="play-inline-card__text">当前仅支持基础模式，后续可扩展其他对话模式。</div>
        </div>
      </section>

      <section v-if="playMode === 'tips'" class="play-sheet play-sheet--tips">
        <div class="play-sheet__title">
          AI 提示
          <button
            type="button"
            class="play-tip-refresh"
            :disabled="tipsLoading"
            @click="refreshPlayTips"
          >{{ tipsLoading ? "生成中…" : "换一批" }}</button>
        </div>
        <div v-if="tipsLoading && !tipOptions.length" class="play-tip-loading">正在为你生成行动建议...</div>
        <button
          v-for="option in tipOptions"
          :key="option"
          type="button"
          class="play-tip-option"
          @click="pickTip(option)"
        ><span class="marquee-container"><span class="marquee-content">{{ option }}</span></span></button>
        <button type="button" class="play-tip-back" @click="toggleTipsMode">返回</button>
      </section>

      <section v-if="activeMiniGame && !pluginMinigameView && playMode !== 'setting' && playMode !== 'tips' && !isSessionPlaybackMode" class="play-mini-game-panel">
        <div class="play-mini-game-panel__head">
          <div>
            <div class="play-mini-game-panel__title">{{ activeMiniGame.displayName }}</div>
            <div class="play-mini-game-panel__meta">第 {{ activeMiniGame.round || 1 }} 轮 · {{ activeMiniGame.phase || "进行中" }}</div>
          </div>
          <button type="button" class="play-mini-game-panel__status" @click="miniGamePanelExpanded = !miniGamePanelExpanded">
            {{ miniGamePanelExpanded ? "收起" : "展开" }}
          </button>
        </div>
        <div v-if="miniGameSummaryItems.length" class="play-mini-game-panel__summary">
          <span v-for="(item, idx) in miniGameSummaryItems.slice(0, 2)" :key="item.key" class="play-mini-game-panel__summary-item">
            {{ item.key }}: {{ item.value }}
          </span>
        </div>
        <div v-if="miniGamePanelExpanded && activeMiniGame.ruleSummary" class="play-mini-game-panel__hint">{{ activeMiniGame.ruleSummary }}</div>
        <div v-if="miniGamePanelExpanded && miniGameSummaryItems.length" class="play-mini-game-panel__state">
          <template v-if="activeMiniGame.gameType === 'inventory'">
            <div class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">提示</span>
              <span class="play-mini-game-panel__state-value">点 "卖出1" 出售1个对应物品；点 "整理物品" 合并同名堆叠。输入 #退出 关闭。</span>
            </div>
            <div v-if="inventoryItemList.length" class="play-mini-game-panel__state-item play-mini-game-panel__state-item--block">
              <span class="play-mini-game-panel__state-key">物品</span>
              <div class="play-inventory-items">
                <div v-for="(it, idx) in inventoryItemList" :key="`${it.name}_${idx}`" class="play-inventory-item">
                  <div class="play-inventory-item__info">
                    <span class="play-inventory-item__name">{{ it.name }}</span>
                    <span v-if="it.amount > 1" class="play-inventory-item__amount">×{{ it.amount }}</span>
                  </div>
                  <div class="play-inventory-item__sell-block">
                    <input
                      type="number"
                      class="play-inventory-item__qty"
                      min="1"
                      :max="it.amount"
                      :value="inventorySellQtys[it.name] ?? 1"
                      @input="onInventoryQtyInput(it.name, $event)"
                    />
                    <button
                      type="button"
                      class="play-inventory-item__sell"
                      :disabled="inventoryPendingName === it.name"
                      @click="sellInventoryItem(it)"
                    >{{ inventoryPendingName === it.name ? "卖出中..." : "卖出" }}</button>
                  </div>
                </div>
              </div>
            </div>
            <div v-else class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">物品</span>
              <span class="play-mini-game-panel__state-value">背包空空如也</span>
            </div>
            <div class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">当前金钱</span>
              <span class="play-mini-game-panel__state-value">{{ inventoryMoney }} 金</span>
            </div>
            <div class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">操作</span>
              <div class="play-inventory-actions">
                <button type="button" class="button small primary-solid" :disabled="inventoryConsolidating" @click="consolidateInventory">
                  {{ inventoryConsolidating ? "整理中..." : "整理物品" }}
                </button>
              </div>
            </div>
          </template>
          <template v-if="activeMiniGame.gameType === 'shop'">

            <div v-if="((activeMiniGame.publicState as any).categories || []).length" class="play-mini-game-panel__state-item play-mini-game-panel__state-item--block">
              <span class="play-mini-game-panel__state-key">类别</span>
              <div class="play-mini-game-shop-categories">
                <button
                  v-for="cat in (activeMiniGame.publicState as any).categories"
                  :key="cat.key"
                  type="button"
                  class="play-mini-game-shop-chip"
                  :class="{ 'play-mini-game-shop-chip--active': shopItemFilter === cat.key }"
                  @click="selectShopCategory(cat.key)"
                >{{ cat.label }} ({{ cat.key }})</button>
                <button v-if="shopItemFilter" type="button" class="play-mini-game-shop-chip play-mini-game-shop-chip--clear" @click="shopItemFilter = ''; shopItemPage = 1">清除筛选</button>
              </div>
            </div>
            <div v-if="visibleShopItems.length" class="play-mini-game-panel__state-item play-mini-game-panel__state-item--block">
              <span class="play-mini-game-panel__state-key">商品</span>
              <div class="play-mini-game-shop-items">
                <div
                  v-for="(it, idx) in visibleShopItems"
                  :key="`${it.category}_${shopItemPage}_${idx}_${it.name}`"
                  class="play-mini-game-shop-item"
                >
                  <div class="play-mini-game-shop-item__info">
                    <span class="play-mini-game-shop-item__name">{{ it.name }}</span>
                    <span class="play-mini-game-shop-item__meta">{{ it.category }} · {{ it.price }} 金</span>
                    <span v-if="it.desc" class="play-mini-game-shop-item__desc">{{ it.desc }}</span>
                  </div>
                  <button
                    type="button"
                    class="play-mini-game-shop-item__buy"
                    :disabled="pendingPurchaseName === it.name"
                    @click="clickShopItem(it)"
                  >{{ pendingPurchaseName === it.name ? "购买中..." : "购买" }}</button>
                </div>
              </div>
              <div v-if="((activeMiniGame.publicState as any).items || []).length > SHOP_ITEM_PAGE_SIZE" class="play-mini-game-shop-pager">
                <button type="button" class="button small" :disabled="shopItemPage <= 1" @click="shopItemPrevPage">上一页</button>
                <span>第 {{ shopItemPage }} / {{ shopItemTotalPages }} 页</span>
                <button type="button" class="button small" :disabled="shopItemPage >= shopItemTotalPages" @click="shopItemNextPage">下一页</button>
              </div>
            </div>
            <div v-else class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">商品</span>
              <span class="play-mini-game-panel__state-value">暂无</span>
            </div>
            <div class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">商城开场</span>
              <span class="play-mini-game-panel__state-value">{{ (activeMiniGame.publicState as any).narration || "商城已打开" }}</span>
            </div>
            <div class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">本轮查询</span>
              <span class="play-mini-game-panel__state-value">{{ (activeMiniGame.publicState as any).last_query || "浏览中" }}</span>
            </div>
            <div class="play-mini-game-panel__state-item">
              <span class="play-mini-game-panel__state-key">操作</span>
              <div class="play-mini-game-shop-actions">
                <button type="button" class="button small primary-solid" @click="refreshShopItems">换一批商品</button>
              </div>
            </div>
          </template>
          <template v-else>
            <div
              v-for="item in miniGameSummaryItems"
              :key="item.key"
              class="play-mini-game-panel__state-item"
            >
              <span class="play-mini-game-panel__state-key">{{ item.key }}</span>
              <span class="play-mini-game-panel__state-value">{{ item.value }}</span>
            </div>
          </template>
        </div>
      </section>

      <!--
        插件小游戏 iframe 容器：
        - 当 activeMiniGame.gameType 命中插件 manifest.contributes.minigame.type 时挂载
        - URL 由 usePluginRuntime.resolveIframeUrl() 拼接（带 token 的 GET 资源）
        - 关闭小游戏时由 visibleStatuses 变化自动卸载 iframe（v-if 控制）
      -->
      <section
        v-if="pluginMinigameView && playMode !== 'setting' && playMode !== 'tips' && !isSessionPlaybackMode"
        class="play-plugin-minigame-panel"
        :class="{ 'play-plugin-minigame-panel--fullscreen': pluginPanelFullscreen }"
      >
        <div class="play-plugin-minigame-panel__head">
          <div>
            <div class="play-plugin-minigame-panel__title">{{ pluginMinigameView.contribute.title }}</div>
            <div class="play-plugin-minigame-panel__meta">
              来自插件：{{ pluginMinigameView.contribute.pluginId }}
              <span v-if="activeMiniGame">· 第 {{ activeMiniGame.round || 1 }} 轮</span>
            </div>
          </div>
          <button type="button" class="play-plugin-minigame-panel__close" title="关闭小游戏" @click="exitPluginMiniGame">
            ✕
          </button>
        </div>
        <iframe
          ref="pluginIframeEl"
          class="play-plugin-minigame-panel__iframe"
          :src="pluginMinigameView.iframeSrc"
          :key="pluginMinigameView.iframeSrc"
          @load="pushPluginStateToIframe"
          :style="pluginPanelFullscreen ? {} : {
            width: (pluginMinigameView.contribute.fullscreen ? '100%' : pluginMinigameView.contribute.width + 'px'),
            height: (pluginMinigameView.contribute.fullscreen ? '560px' : pluginMinigameView.contribute.height + 'px'),
            maxWidth: '100%',
            /* 面板被 flex 挤压时（可见高度 < iframe 设计高度），若不限制高度，
               iframe 底部会溢出并被面板 overflow:hidden 裁掉，插件操作按钮点不到。
               这里给上限让 iframe 收缩，插件内部布局自适应。 */
            maxHeight: 'calc(100vh - 340px)',
          }"
          sandbox="allow-scripts allow-same-origin allow-forms allow-popups"
          referrerpolicy="no-referrer"
        />
        <div class="play-plugin-minigame-panel__hint">
          提示：插件通过 postMessage 与主界面通信，输入 #退出 可关闭小游戏。
        </div>
      </section>

      <div class="play-story-footer">
        <div class="play-story-main">
<!--          {{ chapterObjectivePreview }}{{ playMode }}-->

          <button
            v-if="chapterObjectivePreview && playMode !== 'history' && playMode !== 'setting' && playMode !== 'tips'"
            type="button"
            class="play-objective-chip play-story-objective"
            :title="chapterConditionHint"
            @click="openChapterObjective"
          >
            当前目标：{{ chapterObjectivePreview }}
          </button>
          <button type="button" class="play-story-entry" @click="openSettingMode">
            <span class="play-story-entry__label">{{ playTitle }}</span>
            <svg viewBox="0 0 24 24" aria-hidden="true">
              <path d="M9 6l6 6-6 6"></path>
            </svg>
          </button>
          <div class="play-story-subline">
            <div class="play-story-sub">{{ playHandle }}</div>
            <button
              v-if="latestRuntimeChatTrace"
              type="button"
              class="play-story-info-btn"
              :aria-label="runtimeDebugPanelOpen ? '隐藏调试状态' : '显示调试状态'"
              @click="runtimeDebugPanelOpen = !runtimeDebugPanelOpen"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="8"></circle>
                <path d="M12 10v6"></path>
                <circle cx="12" cy="7.5" r="1"></circle>
              </svg>
            </button>
          </div>
        </div>
        <div v-if="!isSessionPlaybackMode" class="play-story-actions">
          <button type="button" class="play-story-action" @click="toggleFavorite">
            <span class="play-story-action__icon">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 20s-6.7-4.4-9-8.2C1.3 8.9 2.5 5.5 5.8 4.5c2-.6 4 .1 5.2 1.7 1.2-1.6 3.2-2.3 5.2-1.7 3.3 1 4.5 4.4 2.8 7.3C18.7 15.6 12 20 12 20z"></path>
              </svg>
            </span>
            <span>{{ playLikeCount }}</span>
          </button>
          <button type="button" class="play-story-action" @click="onMiniAction('share')">
            <span class="play-story-action__icon">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M14 5h5v5"></path>
                <path d="M10 14L19 5"></path>
                <path d="M19 14v5H5V5h5"></path>
              </svg>
            </span>
            <span>分享</span>
          </button>
          <button type="button" class="play-story-action" @click="onMiniAction('comment')">
            <span class="play-story-action__icon">
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M5 6h14a2 2 0 012 2v7a2 2 0 01-2 2H9l-4 3v-3H5a2 2 0 01-2-2V8a2 2 0 012-2z"></path>
              </svg>
            </span>
            <span>评论</span>
          </button>
          <button type="button" class="play-story-action" @click="toggleHistoryMode">
            <span class="play-story-action__icon">
              <svg v-if="playMode === 'history'" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M10 7l-5 5 5 5"></path>
                <path d="M19 12H6"></path>
              </svg>
              <svg v-else viewBox="0 0 24 24" aria-hidden="true">
                <circle cx="12" cy="12" r="8"></circle>
                <path d="M12 8v5l3 2"></path>
              </svg>
            </span>
            <span>{{ playMode === "history" ? "返回" : "历史" }}</span>
          </button>
        </div>
      </div>

      <div
        class="play-input-shell"
        :class="{ 'play-input-shell--text': inputMode === 'text', 'play-input-shell--fallback': canPlayerInput && !canPlayerSpeak }"
      >
        <div v-if="latestRuntimeChatTrace && runtimeDebugPanelOpen" class="play-debug-panel">
          <div class="play-debug-panel__meta">
            <span class="play-debug-badge">会话 {{ runtimeDebugConversationLabel }}</span>
            <span class="play-debug-badge">消息 {{ latestRuntimeChatTrace.messageId || "-" }}</span>
            <span class="play-debug-badge">序号 {{ latestRuntimeChatTrace.lineIndex || "-" }}</span>
            <span class="play-debug-badge">{{ latestRuntimeChatTrace.currentRole || "未知角色" }}</span>
            <span class="play-debug-badge">状态 {{ runtimeDebugStatusLabel }}</span>
            <span class="play-debug-badge">下一位 {{ runtimeDebugNextRoleLabel }}</span>
            <span v-if="runtimeChapterProgressDebug.phaseLabel || runtimeChapterProgressDebug.phaseId" class="play-debug-badge">
              阶段 {{ runtimeChapterProgressDebug.phaseLabel || runtimeChapterProgressDebug.phaseId }}
            </span>
            <span v-if="runtimeChapterProgressDebug.userNodeLabel" class="play-debug-badge">
              用户节点 {{ runtimeChapterProgressDebug.userNodeLabel }}
            </span>
            <span v-if="runtimeChapterProgressDebug.pendingGoal" class="play-debug-badge">
              目标 {{ runtimeChapterProgressDebug.pendingGoal }}
            </span>
            <span v-if="runtimeChapterProgressDebug.completedEvents.length" class="play-debug-badge">
              已完成 {{ runtimeChapterProgressDebug.completedEvents.join(" / ") }}
            </span>
          </div>
        </div>
        <div v-if="playMode === 'history' && isSessionPlaybackMode" class="playback-panel">
          <div class="playback-panel__head">
            <span class="playback-panel__label">剧情回放</span>
            <span class="playback-panel__meta">可直接查看全部历史台词</span>
          </div>
          <div class="playback-panel__slider">
            <input
              v-model.number="playbackCursor"
              type="range"
              :min="0"
              :max="playbackMaxIndex"
              :disabled="!playbackCanPlay"
              @input="onPlaybackCursorInput"
            >
            <div class="playback-panel__progress">{{ playbackProgressLabel }}</div>
          </div>
          <div class="playback-panel__actions">
            <button
              type="button"
              class="playback-panel__btn"
              :disabled="!playbackCanPlay"
              @click="playbackPlaying ? stopPlaybackSequence() : startPlaybackSequence()"
            >
              {{ playbackPlaying ? "暂停" : (playbackCursor > 0 ? "继续播放" : "开始播放") }}
            </button>
            <button
              type="button"
              class="playback-panel__btn"
              @click="playbackViewMode = playbackViewMode === 'single' ? 'list' : 'single'"
            >
              {{ playbackViewMode === "single" ? "列表式观看" : "单台词观看" }}
            </button>
            <button type="button" class="playback-panel__btn playback-panel__btn--primary" @click="continueFromPlayback">
              退出回放·继续聊
            </button>
          </div>
        </div>
        <div v-else-if="runtimeProgressHint" class="play-turn-hint" :class="{ 'play-turn-hint--loading': debugAutoAdvancing }">{{ runtimeProgressHint }}</div>
        <template v-if="playMode === 'history' && isSessionPlaybackMode">
          <!-- 观看模式下回放面板已在上方，这里不再重复展示锁定提示，避免占位 -->
        </template>
        <!-- 安卓设备模式 -->
        <template v-else-if="isAndroidDevice">
          <template v-if="inputMode === 'text'">
            <div class="play-text-bar android-text-bar">
              <textarea
                v-if="canPlayerInput && !androidSubmitting"
                v-model="store.state.sendText"
                class="play-textarea"
                :class="{ 'mention-active': mentionActive || commandActive }"
                rows="1"
                placeholder="输入一句话继续故事"
                @keydown.enter.prevent="submit"
                @input="handleMentionInput"
                @keydown="handleMentionKeydown"
                @blur="handleMentionBlur"
              ></textarea>
              <div v-else class="play-textarea play-textarea--processing">
                {{ androidInputHint }}
              </div>
              <button v-if="playTurnRetryable" type="button" class="play-mini-round play-mini-round--retry" @click="retryRuntimeMessage">重试</button>
              <button type="button" class="play-mini-round play-mini-round--voice" :disabled="!canPlayerInput" @click="inputMode = 'voice'">
                <svg viewBox="0 0 24 24" aria-hidden="true">
                  <path d="M12 5a2.8 2.8 0 0 1 2.8 2.8v4.4a2.8 2.8 0 1 1-5.6 0V7.8A2.8 2.8 0 0 1 12 5z"></path>
                  <path d="M7.8 11.8a4.2 4.2 0 0 0 8.4 0"></path>
                  <path d="M12 16v3"></path>
                  <path d="M9.5 19h5"></path>
                </svg>
              </button>
              <button type="button" class="play-mini-round" @click="onMiniAction('comment')">＋</button>
            </div>
          </template>
          <template v-else>
            <div v-if="voiceListening" class="android-voice-tip">{{ androidVoiceTip }}</div>
            <div class="android-voice-bar">
              <button
                type="button"
                class="android-voice-btn"
                :class="{
                  'is-active': voiceListening && !voiceHoldCancelPending && !androidVoiceMode,
                  'is-action': androidVoiceMode === 'action',
                  'is-scene': androidVoiceMode === 'scene',
                  'is-cancel': voiceHoldCancelPending
                }"
                :disabled="voiceTranscribing || !canPlayerInput || currentRuntimeInputStatus === 'sending' || !!sessionRuntimeStageText"
                @pointerdown.prevent="onAndroidVoiceStart"
                @pointermove="onAndroidVoiceMove"
                @pointerup="onAndroidVoiceEnd"
                @pointercancel="onAndroidVoiceEnd"
                @pointerleave="onAndroidVoiceEnd"
                @contextmenu.prevent
              >
                {{ androidVoiceBtnText }}
              </button>
              <template v-if="!voiceListening">
                <button type="button" class="play-mini-round" @click="inputMode = 'text'">键</button>
                <button type="button" class="play-mini-round" @click="onMiniAction('comment')">＋</button>
              </template>
            </div>
          </template>
        </template>
        <!-- 网页端原有UI -->
        <template v-else-if="inputMode === 'text'">
          <div class="play-text-bar">
            <textarea
              v-model="store.state.sendText"
              class="play-textarea"
              :class="{ 'mention-active': mentionActive || commandActive }"
              rows="1"
              :placeholder="playInputPlaceholder"
              :disabled="!canPlayerInput"
              @input="handleMentionInput"
              @keydown="handleMentionKeydown"
              @blur="handleMentionBlur"
            ></textarea>
            <button
              v-if="playTurnRetryable"
              type="button"
              class="play-mini-round play-mini-round--retry"
              @click="retryRuntimeMessage"
            >
              重试
            </button>
            <button
              type="button"
              class="play-mini-round play-mini-round--voice"
              :class="{ 'is-active': voiceListening, 'is-cancel': false }"
              :disabled="voiceTranscribing || (!canPlayerInput && !voiceListening)"
              @click="handleVoicePrimary"
            >
              <svg v-if="!voiceListening" viewBox="0 0 24 24" aria-hidden="true">
                <path d="M12 5a2.8 2.8 0 0 1 2.8 2.8v4.4a2.8 2.8 0 1 1-5.6 0V7.8A2.8 2.8 0 0 1 12 5z"></path>
                <path d="M7.8 11.8a4.2 4.2 0 0 0 8.4 0"></path>
                <path d="M12 16v3"></path>
                <path d="M9.5 19h5"></path>
              </svg>
              <svg v-else viewBox="0 0 24 24" aria-hidden="true">
                <rect x="7.2" y="7.2" width="9.6" height="9.6" rx="2.2"></rect>
              </svg>
            </button>
            <button
              v-if="voiceListening"
              type="button"
              class="play-mini-round play-mini-round--cancel"
              aria-label="取消录音"
              @click="stopVoiceRecognition"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M7 7l10 10"></path>
                <path d="M17 7 7 17"></path>
              </svg>
            </button>
            <button type="button" class="play-mini-round" @click="onMiniAction('comment')">＋</button>
            <button type="button" class="play-send-btn" :class="{ 'is-processing': currentRuntimeInputStatus === 'sending' || !!sessionRuntimeStageText }" :disabled="!canPlayerInput" @click="submit">
              {{ currentRuntimeInputStatus === "sending" || sessionRuntimeStageText ? `处理中${processingDots}` : "发送" }}
            </button>
          </div>
          <div v-if="voiceRecordingStatusText" class="play-voice-status">{{ voiceRecordingStatusText }}</div>
        </template>
        <template v-else>
          <div class="play-voice-bar">
            <button
              type="button"
              class="play-voice-btn"
              :class="{ 'is-active': voiceListening, 'is-cancel': false }"
              :disabled="voiceTranscribing || (!canPlayerInput && !voiceListening)"
              @click="handleVoicePrimary"
            >
              {{ voiceTranscribing ? "识别处理中..." : voiceListening ? "结束并发送" : "点击说话" }}
            </button>
            <button
              v-if="voiceListening"
              type="button"
              class="play-mini-round play-mini-round--cancel"
              aria-label="取消录音"
              @click="stopVoiceRecognition"
            >
              <svg viewBox="0 0 24 24" aria-hidden="true">
                <path d="M7 7l10 10"></path>
                <path d="M17 7 7 17"></path>
              </svg>
            </button>
            <button type="button" class="play-mini-round" @click="toggleInputMode">键</button>
            <button type="button" class="play-mini-round" @click="onMiniAction('share')">＋</button>
          </div>
          <div v-if="voiceRecordingStatusText" class="play-voice-status">{{ voiceRecordingStatusText }}</div>
        </template>
      </div>
    </div>

    <!-- @/# 触发面板 -->
    <Teleport to="body">
      <div
        v-if="(mentionActive && filteredMentionRoles.length > 0) || (commandActive && filteredCommandOptions.length > 0)"
        class="mention-dropdown"
        :style="{
          position: 'fixed',
          bottom: mentionPosition.bottom + 'px',
          left: mentionPosition.left + 'px',
          zIndex: 9999
        }"
      >
        <div class="mention-dropdown__header">
          <span class="mention-dropdown__title">{{ commandActive ? '命令' : '选择角色' }}</span>
          <button type="button" class="mention-dropdown__close" @mousedown.prevent="mentionActive = false; commandActive = false">×</button>
        </div>
        <div class="mention-dropdown__list">
          <!-- @ 角色列表 -->
          <template v-if="!commandActive">
            <div
              v-for="(role, index) in filteredMentionRoles"
              :key="role.id || role.name"
              class="mention-dropdown__item"
              :class="{ 'is-selected': index === mentionSelectedIndex }"
              @mousedown.prevent="selectMentionRole(role)"
              @mouseenter="mentionSelectedIndex = index"
            >
              <span class="mention-dropdown__name">@{{ role.name }}</span>
              <span v-if="role.roleType === 'narrator'" class="mention-dropdown__tag">旁白</span>
            </div>
          </template>
          <!-- # 命令列表 -->
          <template v-else>
            <template v-for="(cmd, index) in filteredCommandOptions" :key="cmd.id">
              <div
                v-if="cmd.id === '_plugin_section'"
                class="mention-dropdown__divider"
              >
                {{ cmd.label }}
              </div>
              <div
                v-else
                class="mention-dropdown__item mention-dropdown__item--command"
                :class="{ 'is-selected': index === mentionSelectedIndex }"
                @mousedown.prevent="selectCommand(cmd)"
                @mouseenter="mentionSelectedIndex = index"
              >
                <span class="mention-dropdown__icon">{{ cmd.icon }}</span>
                <span class="mention-dropdown__name">{{ cmd.label }}</span>
                <span class="mention-dropdown__desc">{{ cmd.desc }}</span>
              </div>
            </template>
          </template>
        </div>
      </div>
    </Teleport>

    <div v-if="menuOpen" class="message-menu-backdrop" @click.self="closeMenu">
      <div class="message-menu play-message-menu" :style="{ left: `${menuX}px`, top: `${menuY}px` }">
        <div class="message-menu-title">{{ menuMessage?.role || "消息操作" }}</div>
        <div class="tiny" style="margin-bottom:8px; color:#c0cee3;">{{ menuVisibleHint || "请选择操作" }}</div>
        <button class="button block" type="button" @click="menuCopy">复制</button>
        <button class="button block" type="button" @click="menuReplay">重听</button>
        <button
          v-if="menuMessage && (store.canRevisitDebugMessage(menuMessage) || store.canRevisitSessionMessage(menuMessage))"
          class="button block"
          type="button"
          @click="menuRevisit"
        >
          回溯到这句
        </button>
        <button class="button block" type="button" @click="menuLike">点赞</button>
        <button class="button block" type="button" @click="menuDislike">点踩</button>
        <button class="button block" type="button" @click="menuReset">取消评价</button>
        <button v-if="menuMessage && canDeleteMenuMessage(menuMessage)" class="button danger block" type="button" @click="menuDelete">删除</button>
        <button class="button accent block" type="button" @click="menuRewrite">改写</button>
      </div>
    </div>

    <div v-if="store.state.debugEndDialog" class="modal-backdrop play-debug-end-backdrop" @click.self="closeDebugDialog">
      <div class="modal-panel play-debug-end-panel" style="width:min(100%,420px);">
        <div class="modal-header">
          <button class="button small" type="button" @click="closeDebugDialog">继续查看</button>
          <div style="font-weight:900;">章节调试结束</div>
          <span class="tiny">{{ store.state.debugEndDialog === '已失败' ? '章节失败' : store.state.debugEndDialog }}</span>
        </div>
        <div class="modal-body">
          <div class="surface section-block surface-soft">
            <div style="font-weight:900; font-size:18px;">{{ store.state.debugEndDialog === '已失败' ? '章节失败' : store.state.debugEndDialog }}</div>
            <div class="subtle" style="margin-top:8px;">
              {{ store.state.debugEndDialogDetail || (store.state.debugEndDialog === '已完结' ? '已没有下一个章节。可返回编辑继续补章节。' : store.state.debugEndDialog === '进入自由剧情' ? '当前章节已完成。继续查看后将进入自由剧情，编排师会继续推进故事。' : '当前调试已结束。') }}
            </div>
          </div>
        </div>
        <div class="modal-actions">
          <button class="button" type="button" @click="closeDebugDialog">继续查看</button>
          <button class="button primary" type="button" @click="exitDebugMode">返回编辑</button>
        </div>
      </div>
    </div>

    <div
      v-if="store.state.sessionEndDialog && !store.state.debugMode"
      class="modal-backdrop play-debug-end-backdrop"
      @click.self="closeSessionEndDialog"
    >
      <div class="modal-panel play-debug-end-panel" style="width:min(100%,420px);">
        <div class="modal-header">
          <button class="button small" type="button" @click="closeSessionEndDialog">继续查看</button>
          <div style="font-weight:900;">{{ store.state.sessionEndDialog === '已完结' ? '故事完结' : '章节失败' }}</div>
          <span class="tiny">{{ store.state.sessionEndDialog === '已完结' ? '故事已完结' : store.state.sessionEndDialog }}</span>
        </div>
        <div class="modal-body">
          <div class="surface section-block surface-soft">
            <div style="font-weight:900; font-size:18px;">{{ store.state.sessionEndDialog === '已完结' ? '故事已完结' : '章节失败' }}</div>
            <div class="subtle" style="margin-top:8px;">
              {{ store.state.sessionEndDialogDetail || (store.state.sessionEndDialog === '已完结' ? '故事已完结。可进入自由模式继续游玩，或返回历史重新开始。' : '当前章节结束条件失败。可继续查看当前记录，或返回历史重新开始。') }}
            </div>
          </div>
        </div>
        <div class="modal-actions">
          <button class="button" type="button" @click="closeSessionEndDialog">继续查看</button>
          <button v-if="store.state.sessionEndDialog === '已完结'" class="button primary" type="button" @click="enterFreeMode">进入自由模式</button>
          <button v-else class="button primary" type="button" @click="toggleHistoryMode">返回历史</button>
        </div>
      </div>
    </div>

    <div v-if="roleDetail" class="modal-backdrop" @click.self="closeRoleDetail">
      <div class="modal-panel" style="width:min(100%,560px);">
        <div class="modal-header">
          <button class="button small" type="button" @click="closeRoleDetail">关闭</button>
          <div style="font-weight:900;">角色详情</div>
          <span class="tiny">{{ roleDetail ? roleTypeLabel(roleDetail) : "" }}</span>
        </div>
        <div class="modal-body" v-if="roleDetail">
          <div class="detail-card">
            <div class="detail-avatar">
              <LayeredAvatar
                :foreground-path="roleAvatarForeground(roleDetail)"
                :background-path="roleAvatarBackground(roleDetail)"
                :alt="roleDetail.name"
                :animated="true"
                :animation-duration="roleAvatarDuration(roleDetail)"
                :first-frame-path="roleAvatarFirstFrame(roleDetail)"
              >
                <span>{{ roleDetail.name?.slice(0, 1) || "角" }}</span>
              </LayeredAvatar>
            </div>
            <div class="detail-meta">
              <div class="row" style="gap:8px; align-items:center;">
                <strong style="font-size:20px;">{{ roleDetail.name }}</strong>
                <span class="chip">{{ roleTypeLabel(roleDetail) }}</span>
              </div>
              <div class="subtle">{{ roleDetail.voice || "未绑定音色" }}</div>
              <div class="tiny" v-if="roleDetail.voiceMode">绑定模式：{{ voiceModeLabel(roleDetail.voiceMode) }}</div>
            </div>
          </div>

          <div class="dialog-stack" style="margin-top:14px;">
            <div class="surface section-block surface-soft">
              <div class="tiny">角色设定</div>
              <div style="white-space:pre-wrap; margin-top:6px;">{{ roleDetail.description || "暂无角色设定" }}</div>
            </div>
            <div class="surface section-block surface-soft">
              <div class="tiny">台词示例</div>
              <div style="white-space:pre-wrap; margin-top:6px;">{{ roleDetail.sample || "暂无台词示例" }}</div>
            </div>
            <div class="surface section-block surface-soft">
              <div class="tiny">参数卡</div>
              <div v-if="roleDetail.parameterCardJson" class="dialog-stack" style="margin-top:8px;">
                <div class="row-between">
                  <div class="tiny">已结构化展开，可切回原文核对</div>
                  <button class="button small" type="button" @click="roleParameterRawOpen = !roleParameterRawOpen">
                    {{ roleParameterRawOpen ? "收起原文" : "查看原文" }}
                  </button>
                </div>
                <div class="param-item param-item--wide">
                  <div class="tiny">原始角色设定</div>
                  <div class="param-value param-value--scroll param-value--raw-setting">{{ parameterCardRawSetting(roleDetail.parameterCardJson) }}</div>
                </div>
                <div class="param-grid">
                  <div
                    v-for="item in parameterCardEntries(roleDetail.parameterCardJson)"
                    :key="item.label"
                    class="param-item"
                  >
                    <div class="tiny">{{ item.label }}</div>
                    <div class="param-value" :class="{ 'param-value--scroll': String(item.value || '').length > 120 }">{{ item.value }}</div>
                  </div>
                </div>
                <pre v-if="roleParameterRawOpen" class="detail-pre">{{ JSON.stringify(roleDetail.parameterCardJson, null, 2) }}</pre>
              </div>
              <pre v-else class="detail-pre">无参数卡</pre>
            </div>
            <div class="surface section-block surface-soft">
              <div class="tiny">音色信息</div>
              <div class="dialog-stack" style="margin-top:6px;">
                <div class="tiny">预设：{{ roleDetail.voicePresetId || "无" }}</div>
                <div class="tiny">参考音频：{{ roleDetail.voiceReferenceAudioName || roleDetail.voiceReferenceAudioPath || "无" }}</div>
                <div class="tiny">参考文本：{{ roleDetail.voiceReferenceText || "无" }}</div>
                <div class="tiny">提示词：{{ roleDetail.voicePromptText || "无" }}</div>
                <div class="tiny">
                  混合音色：
                  {{ roleDetail.voiceMixVoices?.length ? roleDetail.voiceMixVoices.map((item) => `${item.voiceId}(${item.weight.toFixed(1)})`).join("、") : "无" }}
                </div>
              </div>
            </div>
          </div>
          <div v-if="roleCopyHint" class="tiny" style="margin-top:10px;">{{ roleCopyHint }}</div>
        </div>
        <div class="modal-actions">
          <button class="button" type="button" @click="copyRoleProfile">复制角色资料</button>
          <button v-if="canEditCurrentWorld" class="button" type="button" @click="editCurrentWorld">编辑当前故事</button>
          <button class="button primary" type="button" @click="closeRoleDetail">知道了</button>
        </div>
      </div>
    </div>
  </section>
</template>

<style scoped>
.play-enemy-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
}

.play-enemy-card {
  padding: 10px 12px;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.play-enemy-card__head {
  display: flex;
  gap: 10px;
  align-items: flex-start;
}

.play-enemy-card__avatar {
  width: 44px;
  height: 44px;
  flex: 0 0 44px;
}

.play-enemy-card__body {
  display: flex;
  flex: 1;
  min-width: 0;
  flex-direction: column;
  gap: 4px;
}

.play-enemy-card__name {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 6px;
  color: #f4f7ff;
  font-size: 13px;
  font-weight: 700;
}

.play-enemy-card__tag {
  padding: 1px 8px;
  border-radius: 999px;
  background: rgba(147, 197, 253, 0.18);
  color: rgba(223, 233, 255, 0.88);
  font-size: 11px;
  font-weight: 600;
}

.play-enemy-card__meta {
  color: rgba(223, 233, 255, 0.74);
  font-size: 12px;
  line-height: 1.5;
}

.play-enemy-card__bar {
  margin-top: 8px;
  width: 100%;
  height: 6px;
  border-radius: 999px;
  background: rgba(255, 255, 255, 0.08);
  overflow: hidden;
}

.play-enemy-card__bar--mana {
  margin-top: 6px;
}

.play-enemy-card__bar-fill {
  height: 100%;
  border-radius: inherit;
  background: linear-gradient(90deg, #ff7f6f, #ffb36f);
}

.play-enemy-card__bar-fill--mana {
  background: linear-gradient(90deg, #63b8ff, #7ee0ff);
}

.play-event-list {
  display: flex;
  flex-direction: column;
  gap: 10px;
  margin-top: 10px;
}

.play-event-item {
  padding: 10px 12px;
  border-radius: 14px;
  background: rgba(255, 255, 255, 0.05);
  border: 1px solid rgba(255, 255, 255, 0.08);
}

.play-event-item__head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 10px;
  margin-bottom: 6px;
  font-size: 12px;
  color: rgba(223, 233, 255, 0.78);
}

.play-event-item__index {
  font-weight: 700;
  color: #f4f7ff;
}

.play-event-item__summary {
  font-size: 13px;
  line-height: 1.55;
  color: #f4f7ff;
}

.play-event-item__facts,
.play-event-item__memory {
  margin-top: 6px;
  font-size: 12px;
  line-height: 1.5;
  color: rgba(223, 233, 255, 0.74);
}

.play-event-item__stages {
  margin-top: 6px;
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 4px;
  font-size: 12px;
  color: rgba(223, 233, 255, 0.7);
}

.play-event-item__phase-label {
  font-weight: 600;
  color: rgba(223, 233, 255, 0.85);
  margin-right: 4px;
}

.play-event-item__stage-chain {
  display: flex;
  flex-wrap: wrap;
  align-items: center;
  gap: 2px;
}

.play-event-item__stage-node {
  padding: 1px 4px;
  border-radius: 3px;
  font-size: 11px;
}

.play-event-item__stage-node--done {
  color: #4ade80;
}

.play-event-item__stage-node--active {
  color: #facc15;
  font-weight: 600;
}

.play-event-item__stage-node--failed {
  color: #f87171;
}

.play-event-item__stage-arrow {
  color: rgba(223, 233, 255, 0.4);
  font-size: 10px;
}

/* ========== @ 角色提及下拉列表样式 ========== */
.mention-dropdown {
  max-width: 280px;
  min-width: 160px;
  background: #ffffff;
  border-radius: 8px;
  box-shadow: 0 -2px 16px rgba(0, 0, 0, 0.15);
  overflow: hidden;
}

.mention-dropdown__header {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 8px 12px;
  border-bottom: 1px solid #e5e7eb;
}

.mention-dropdown__title {
  font-size: 13px;
  color: #666;
  font-weight: 500;
}

.mention-dropdown__close {
  width: 20px;
  height: 20px;
  border: none;
  background: #f3f4f6;
  border-radius: 50%;
  font-size: 14px;
  line-height: 1;
  color: #666;
  cursor: pointer;
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 0;
}

.mention-dropdown__close:hover {
  background: #e5e7eb;
}

.mention-dropdown__list {
  height: 220px; /* 固定5行高度 */
  overflow-y: auto;
  scrollbar-width: thin;
  scrollbar-color: #d1d5db transparent;
}

.mention-dropdown__list::-webkit-scrollbar {
  width: 4px;
}

.mention-dropdown__list::-webkit-scrollbar-track {
  background: transparent;
}

.mention-dropdown__list::-webkit-scrollbar-thumb {
  background: #d1d5db;
  border-radius: 2px;
}

.mention-dropdown__item {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 10px 14px;
  cursor: pointer;
  transition: background-color 0.15s;
  border-bottom: 1px solid #f3f4f6;
}

.mention-dropdown__item:last-child {
  border-bottom: none;
}

.mention-dropdown__item:hover,
.mention-dropdown__item.is-selected {
  background: #f0f7ff;
}

.mention-dropdown__name {
  font-size: 14px;
  color: #111827;
  font-weight: 500;
}

.mention-dropdown__tag {
  font-size: 11px;
  color: #666;
  background: #f3f4f6;
  padding: 2px 6px;
  border-radius: 4px;
}
/* 瀑布式加载指示器 */
.play-history-loading {
  display: flex;
  justify-content: center;
  align-items: center;
  gap: 6px;
  padding: 16px;
  color: #999;
  font-size: 13px;
}
.play-history-loading__dot {
  width: 6px;
  height: 6px;
  border-radius: 50%;
  background: #ccc;
  animation: play-history-loading-pulse 1.2s ease-in-out infinite;
}
.play-history-loading__dot:nth-child(2) { animation-delay: 0.2s; }
.play-history-loading__dot:nth-child(3) { animation-delay: 0.4s; }
@keyframes play-history-loading-pulse {
  0%, 100% { opacity: 0.3; transform: scale(0.8); }
  50% { opacity: 1; transform: scale(1.1); }
}
</style>
