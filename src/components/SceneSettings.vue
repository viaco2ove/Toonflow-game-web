<script setup lang="ts">
import { computed, onMounted, reactive, ref, watch } from "vue";
import { useToonflowStore } from "../composables/useToonflowStore";
import SettingsModelManagerDialog from "./SettingsModelManagerDialog.vue";
import SettingsModelGroupBar from "./SettingsModelGroupBar.vue";
import SettingsPluginManagerDialog from "./SettingsPluginManagerDialog.vue";
import { storyPromptMeta } from "../utils/storyPromptCatalog";

// 版本号：web 版本从 .env 内联，app 版本运行时从后端获取
let env_version = import.meta.env.VITE_APP_VERSION ;
if(!env_version){
  console.error("webVersion 版本错误:", env_version);
}else {
 console.log("webVersion 版本错误:", env_version);
}
const webVersion = import.meta.env.VITE_APP_VERSION || "1.0.1";
const appVersion = ref("");
onMounted(async () => {
  try {
    const base = store.state.baseUrl.replace(/\/$/, "");
    const res = await fetch(`${base}/other/version`);
    if (res.ok) {
      const data = await res.json() as { version?: string };
      appVersion.value = data.version || "";
    }
  } catch { /* 忽略，后端不在线时 appVersion 为空 */ }
});

const store = useToonflowStore();

type AccountDialogMode = "login" | "register" | "changePassword";

const showAccountDialog = ref(false);
const accountDialogMode = ref<AccountDialogMode>("login");
const revealLoginPassword = ref(false);
const revealRegisterPassword = ref(false);
const revealRegisterConfirm = ref(false);
const revealOldPassword = ref(false);
const revealNewPassword = ref(false);
const dialogUsername = ref(store.state.loginUsername);
const dialogPassword = ref(store.state.loginPassword);
const registerUsername = ref("");
const registerPassword = ref("");
const registerConfirmPassword = ref("");
const oldPassword = ref("");
const newPassword = ref("");
const confirmNewPassword = ref("");
const promptDrafts = reactive<Record<string, string>>({});
const showModelManager = ref(false);
const activeModelKey = ref<string>("");
const showTokenUsageDialog = ref(false);
const tokenUsageStartTime = ref("");
const tokenUsageEndTime = ref("");
const tokenUsageType = ref("");
const tokenUsageGranularity = ref<"hour" | "day" | "month">("day");

const modelRows = computed(() =>
  store.GAME_MODEL_SLOTS.map((slot) => {
    const binding = store.settingsModelBinding(slot.key);
    const recommendation = store.settingsRecommendedModel(slot.key);
    const advisory = store.settingsModelAdvisory(slot.key);
    return {
      ...slot,
      binding,
      recommendation,
      advisory,
      payloadMode: slot.key === "storyOrchestratorModel"
          ? store.storyOrchestratorPayloadMode()
          : slot.key === "storyMemoryModel"
            ? store.storyMemoryPayloadMode()
            : null,
      options: store.settingsConfigOptions(slot.configType),
    };
  }),
);

const storyPrompts = computed(() => store.state.storyPrompts);
const activeOrchestratorPromptCode = computed(() => (
  store.storyOrchestratorPayloadMode() === "advanced"
    ? "story-orchestrator-advanced"
    : "story-orchestrator-compact"
));
const storyPromptRows = computed(() =>
  store.state.storyPrompts.map((prompt) => {
    const meta = storyPromptMeta(prompt.code);
    const isCustom = String(prompt.customValue || "").trim().length > 0;
    const isCurrentOrchestratorPrompt = prompt.code === activeOrchestratorPromptCode.value;
    const inactiveOrchestratorPrompt = (
      prompt.code === "story-orchestrator-compact" || prompt.code === "story-orchestrator-advanced"
    ) && !isCurrentOrchestratorPrompt;
    return {
      ...prompt,
      meta,
      isCustom,
      isCurrentOrchestratorPrompt,
      inactiveOrchestratorPrompt,
      statusLabel: isCustom ? "自定义" : "默认值",
      tipText: variantInactiveTip(prompt.code)
        || (inactiveOrchestratorPrompt
          ? "*当前未生效；切换编排师运行模式后才会使用这条提示词"
          : isCustom
            ? "*当前使用自定义提示词，点击重置将恢复默认值"
            : "*当前使用默认值，编辑后将保存为自定义值"),
    };
  }),
);
const miniGamePromptCodes = new Set([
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
]);
const taskPromptCodes = new Set([
  "intent-analyzer",
  "task-progress-agent",
  "task-director-agent",
  "task-speaker-agent",
  "task-completion-agent",
]);
const baseStoryPromptRows = computed(() => storyPromptRows.value.filter((prompt) => !miniGamePromptCodes.has(prompt.code) && !taskPromptCodes.has(prompt.code)));
const miniGameStoryPromptRows = computed(() => storyPromptRows.value.filter((prompt) => miniGamePromptCodes.has(prompt.code)));
const taskStoryPromptRows = computed(() => storyPromptRows.value.filter((prompt) => taskPromptCodes.has(prompt.code)));
const isAdmin = computed(() => store.isAdminAccount());

// 标签页状态
type PromptTab = "system" | "mini-game" | "task" | "model";
const activePromptTab = ref<PromptTab>("system");

// ============== 模型调整 · AI 提示参数 ==============
/**
 * AI 提示参数草稿。
 *
 * 默认值 = 程序当前设置：
 * - 温度/topP/思考强度/重试留空（null）表示跟随模型配置或程序默认值，
 *   界面上用 placeholder 提示实际默认值，而不是塞一个假数字。
 */
const aiPromptDraft = reactive({
  aiTemperature: null as number | null,
  aiTopP: null as number | null,
  aiReasoningEffort: "" as "" | "none" | "minimal" | "low" | "medium" | "high",
  aiMaxRetries: null as number | null,
});

/**
 * 参数模式（提示词配置页「模型调整」→ AI 提示参数-上下文与接口速度）。
 *
 * 这组参数只作用于「玩家行动提示器」(play_tip)：
 * - unset：不设置，跟随「使用公共配置」勾选状态；没勾时 play_tip 走代码原配置。
 * - fast：极速，play_tip 走快模型槽位 + 本模块自己填的参数。
 * - personalized：个性化，play_tip 走编排师模型，但上下文与接口速度用本模块自己填的参数。
 */
type AiParamMode = "unset" | "fast" | "personalized";

/** 当前参数模式是否为「极速」 */
const aiPromptFastEnabled = computed(() => fastContextSpeedDraft.aiParamMode === "fast");

/** 本模块参数是否生效（极速 / 个性化）；不设置时跟随「使用公共配置」 */
const moduleParamsActive = computed(() => fastContextSpeedDraft.aiParamMode !== "unset");

/** AI 提示参数卡片是否展开，默认折叠 */
const aiPromptExpanded = ref(false);

/** 切换 AI 提示参数卡片的展开/折叠状态 */
function toggleAiPromptParams() {
  aiPromptExpanded.value = !aiPromptExpanded.value;
}

const REASONING_EFFORT_OPTIONS: Array<{ value: string; label: string }> = [
  { value: "", label: "跟随模型配置" },
  { value: "none", label: "无（none）" },
  { value: "minimal", label: "最低（minimal）" },
  { value: "low", label: "低（low）" },
  { value: "medium", label: "中（medium）" },
  { value: "high", label: "高（high）" },
];

/** 把后端运行时配置同步到草稿 */
function syncAiPromptDraft() {
  const settings = store.state.storyRuntimeSettings;
  aiPromptDraft.aiTemperature = settings.aiTemperature ?? null;
  aiPromptDraft.aiTopP = settings.aiTopP ?? null;
  aiPromptDraft.aiReasoningEffort = settings.aiReasoningEffort ?? "";
  aiPromptDraft.aiMaxRetries = settings.aiMaxRetries ?? null;
}

/** 把输入框的值转成 number 或 null（清空输入框时 v-model 会给空字符串，语义是"跟随默认"） */
function toNumberOrNull(value: unknown): number | null {
  if (value === null || value === undefined || value === "") return null;
  const num = Number(value);
  return Number.isFinite(num) ? num : null;
}

/** 保存 AI 提示参数 */
async function saveAiPromptParams() {
  await store.saveAiPromptParams({
    aiTemperature: toNumberOrNull(aiPromptDraft.aiTemperature),
    aiTopP: toNumberOrNull(aiPromptDraft.aiTopP),
    aiReasoningEffort: aiPromptDraft.aiReasoningEffort || null,
    aiMaxRetries: toNumberOrNull(aiPromptDraft.aiMaxRetries),
  });
  syncAiPromptDraft();
}

/** 恢复默认：全部回到程序当前设置（其余跟随模型配置） */
async function resetAiPromptParams() {
  await store.saveAiPromptParams({
    aiTemperature: null,
    aiTopP: null,
    aiReasoningEffort: null,
    aiMaxRetries: null,
  });
  syncAiPromptDraft();
}

// ============== 模型调整 · 上下文与接口速度 ==============
/**
 * 上下文与接口速度草稿。
 *
 * 默认值 = 程序当前设置（null 表示沿用程序默认值）：
 * - 发言上下文 5 条 / 520 字，同场角色 4 个，世界书预算 2000 字；
 * - 接口超时 0 秒（不限制），流式分片 12 字 / 30ms。
 */
const contextSpeedDraft = reactive({
  /** 是否启用公共配置（默认不打勾 = 各 Agent 仍用程序原始默认值） */
  usePublicContextSpeed: false,
  ctxSpeakerTurns: null as number | null,
  ctxSpeakerChars: null as number | null,
  ctxOtherRoleCount: null as number | null,
  ctxWorldBookBudget: null as number | null,
  speedTimeoutSeconds: null as number | null,
  speedChunkSize: null as number | null,
  speedChunkDelayMs: null as number | null,
});

/** 上下文与接口速度卡片是否展开，默认折叠 */
const contextSpeedExpanded = ref(false);

/** 「?」说明面板是否展开，默认收起 */
const contextHelpVisible = ref(false);

/** 切换「?」说明面板 */
function toggleContextHelp() {
  contextHelpVisible.value = !contextHelpVisible.value;
}

/** 切换上下文与接口速度卡片的展开/折叠状态 */
function toggleContextSpeed() {
  contextSpeedExpanded.value = !contextSpeedExpanded.value;
}

/**
 * 未勾选「使用公共配置」时，公共组参数不下发到 Agent（后端同样忽略）。
 *
 * 注：公共组与模块组互不覆盖——公共组管角色发言器 / 编排师 / 记忆管理，
 * 模块组管玩家行动提示器 (play_tip)，所以这里不再受参数模式影响。
 */
const publicConfigDisabled = computed(() => !contextSpeedDraft.usePublicContextSpeed);

/** 把后端运行时配置同步到上下文草稿 */
function syncContextSpeedDraft() {
  const settings = store.state.storyRuntimeSettings;
  contextSpeedDraft.usePublicContextSpeed = Boolean(settings.usePublicContextSpeed);
  contextSpeedDraft.ctxSpeakerTurns = settings.ctxSpeakerTurns ?? null;
  contextSpeedDraft.ctxSpeakerChars = settings.ctxSpeakerChars ?? null;
  contextSpeedDraft.ctxOtherRoleCount = settings.ctxOtherRoleCount ?? null;
  contextSpeedDraft.ctxWorldBookBudget = settings.ctxWorldBookBudget ?? null;
  contextSpeedDraft.speedTimeoutSeconds = settings.speedTimeoutSeconds ?? null;
  contextSpeedDraft.speedChunkSize = settings.speedChunkSize ?? null;
  contextSpeedDraft.speedChunkDelayMs = settings.speedChunkDelayMs ?? null;
}

/** 保存上下文与接口速度参数 */
async function saveContextSpeedParams() {
  await store.saveContextSpeedParams({
    usePublicContextSpeed: contextSpeedDraft.usePublicContextSpeed,
    ctxSpeakerTurns: toNumberOrNull(contextSpeedDraft.ctxSpeakerTurns),
    ctxSpeakerChars: toNumberOrNull(contextSpeedDraft.ctxSpeakerChars),
    ctxOtherRoleCount: toNumberOrNull(contextSpeedDraft.ctxOtherRoleCount),
    ctxWorldBookBudget: toNumberOrNull(contextSpeedDraft.ctxWorldBookBudget),
    speedTimeoutSeconds: toNumberOrNull(contextSpeedDraft.speedTimeoutSeconds),
    speedChunkSize: toNumberOrNull(contextSpeedDraft.speedChunkSize),
    speedChunkDelayMs: toNumberOrNull(contextSpeedDraft.speedChunkDelayMs),
  });
  syncContextSpeedDraft();
}

/** 恢复默认：全部回到程序当前设置 */
async function resetContextSpeedParams() {
  await store.saveContextSpeedParams({
    usePublicContextSpeed: false,
    ctxSpeakerTurns: null,
    ctxSpeakerChars: null,
    ctxOtherRoleCount: null,
    ctxWorldBookBudget: null,
    speedTimeoutSeconds: null,
    speedChunkSize: null,
    speedChunkDelayMs: null,
  });
  syncContextSpeedDraft();
}

// ============== 模型调整 · AI 提示参数-上下文与接口速度 ==============
/**
 * 「AI 提示参数-上下文与接口速度」模块的草稿。
 *
 * 含参数模式（不设置 / 极速 / 个性化）：
 * - 不设置：跟随「使用公共配置」，本模块这组参数不生效；
 * - 极速：角色发言走快模型 + 本模块这组参数（未填回落快档默认）；
 * - 个性化：模型与采样参数照常，上下文与接口速度用本模块这组参数。
 */
const fastContextSpeedDraft = reactive({
  aiParamMode: "unset" as AiParamMode,
  fastCtxSpeakerTurns: null as number | null,
  fastCtxSpeakerChars: null as number | null,
  fastCtxOtherRoleCount: null as number | null,
  fastCtxWorldBookBudget: null as number | null,
  fastSpeedTimeoutSeconds: null as number | null,
  fastSpeedChunkSize: null as number | null,
  fastSpeedChunkDelayMs: null as number | null,
});

/** 把后端运行时配置同步到本模块草稿 */
function syncFastContextSpeedDraft() {
  const settings = store.state.storyRuntimeSettings;
  const mode: AiParamMode = settings.aiParamMode ?? "unset";
  fastContextSpeedDraft.aiParamMode = mode;
  fastContextSpeedDraft.fastCtxSpeakerTurns = settings.fastCtxSpeakerTurns ?? null;
  fastContextSpeedDraft.fastCtxSpeakerChars = settings.fastCtxSpeakerChars ?? null;
  fastContextSpeedDraft.fastCtxOtherRoleCount = settings.fastCtxOtherRoleCount ?? null;
  fastContextSpeedDraft.fastCtxWorldBookBudget = settings.fastCtxWorldBookBudget ?? null;
  fastContextSpeedDraft.fastSpeedTimeoutSeconds = settings.fastSpeedTimeoutSeconds ?? null;
  fastContextSpeedDraft.fastSpeedChunkSize = settings.fastSpeedChunkSize ?? null;
  fastContextSpeedDraft.fastSpeedChunkDelayMs = settings.fastSpeedChunkDelayMs ?? null;
}

/** 保存本模块的参数（参数模式 + 上下文与接口速度） */
async function saveFastContextSpeedParams() {
  await store.saveFastContextSpeedParams({
    aiParamMode: fastContextSpeedDraft.aiParamMode,
    fastCtxSpeakerTurns: toNumberOrNull(fastContextSpeedDraft.fastCtxSpeakerTurns),
    fastCtxSpeakerChars: toNumberOrNull(fastContextSpeedDraft.fastCtxSpeakerChars),
    fastCtxOtherRoleCount: toNumberOrNull(fastContextSpeedDraft.fastCtxOtherRoleCount),
    fastCtxWorldBookBudget: toNumberOrNull(fastContextSpeedDraft.fastCtxWorldBookBudget),
    fastSpeedTimeoutSeconds: toNumberOrNull(fastContextSpeedDraft.fastSpeedTimeoutSeconds),
    fastSpeedChunkSize: toNumberOrNull(fastContextSpeedDraft.fastSpeedChunkSize),
    fastSpeedChunkDelayMs: toNumberOrNull(fastContextSpeedDraft.fastSpeedChunkDelayMs),
  });
  syncFastContextSpeedDraft();
}

/** 恢复默认：参数模式回到「不设置」，其余全部回到程序当前设置 */
async function resetFastContextSpeedParams() {
  await store.saveFastContextSpeedParams({
    aiParamMode: "unset",
    fastCtxSpeakerTurns: null,
    fastCtxSpeakerChars: null,
    fastCtxOtherRoleCount: null,
    fastCtxWorldBookBudget: null,
    fastSpeedTimeoutSeconds: null,
    fastSpeedChunkSize: null,
    fastSpeedChunkDelayMs: null,
  });
  syncFastContextSpeedDraft();
}

// ============== 模型调整 · 编排请求参数 ==============
/**
 * 「编排请求参数」模块的草稿。
 *
 * 覆盖四个编排 Agent：事件进度检测 / 编排阶段意图分析 / 章节判定 / 编排师。
 * 每组一个参数模式（不设置 / 极速 / 均衡 / 自定义）+ 一组「上下文与接口速度」。
 */
type AgentParamMode = "unset" | "fast" | "balanced" | "custom";

/** 四个编排 Agent 的展示配置（key 与后端字段一一对应）。 */
const ORCHESTRATION_AGENT_GROUPS = [
  {
    key: "eventProgress" as const,
    label: "事件进度参数",
    modeKey: "eventProgressParamMode" as const,
    paramsKey: "eventProgressParams" as const,
    hint: "判断当前事件是否结束、进行到哪一步的那一步 AI。",
  },
  {
    key: "intentAnalysis" as const,
    label: "编排阶段意图分析参数",
    modeKey: "intentAnalysisParamMode" as const,
    paramsKey: "intentAnalysisParams" as const,
    hint: "编排阶段识别「创建任务」等意图的那一步 AI。",
  },
  {
    key: "chapterJudge" as const,
    label: "章节判定参数",
    modeKey: "chapterJudgeParamMode" as const,
    paramsKey: "chapterJudgeParams" as const,
    hint: "判断章节成功 / 失败 / 继续的那一步 AI。",
  },
  {
    key: "orchestrator" as const,
    label: "编排师参数",
    modeKey: "orchestratorParamMode" as const,
    paramsKey: "orchestratorParams" as const,
    hint: "决定本轮由谁发言、为什么说的那一步 AI。",
  },
];

/**
 * 角色发言器的参数组配置。
 *
 * ★ 不塞进 ORCHESTRATION_AGENT_GROUPS 的原因：字段结构不同
 * （角色发言有对话条数 / 字符上限 / 其他角色数量 / 关键信息条数 / 召回预算档位），
 * 塞进通用循环会让网格渲染错位，所以单独一张卡片、单独一段模板。
 */
const SPEAKER_PARAM_GROUP = {
  key: "speaker" as const,
  label: "角色发言参数",
  modeKey: "speakerParamMode" as const,
  paramsKey: "speakerParams" as const,
  hint: "决定「这一轮谁说、说什么」的那一步 AI，也就是真正生成台词的那次调用。",
};

/** 编排请求参数的草稿（每组：参数模式 + 上下文与接口速度）。 */
const orchestrationRequestDraft = reactive({
  eventProgressParamMode: "unset" as AgentParamMode,
  eventProgressParams: {
    ctxWorldBookBudget: null as number | null,
    ctxRecentTurns: null as number | null,
    speedTimeoutSeconds: null as number | null,
    speedMaxRetries: null as number | null,
  },
  intentAnalysisParamMode: "unset" as AgentParamMode,
  intentAnalysisParams: {
    ctxWorldBookBudget: null as number | null,
    ctxRecentTurns: null as number | null,
    speedTimeoutSeconds: null as number | null,
    speedMaxRetries: null as number | null,
  },
  /** 意图分类时机（用户说话 / 编排 / 双重，默认用户说话） */
  intentAnalysisTiming: "userSpeech" as "userSpeech" | "orchestration" | "both",
  chapterJudgeParamMode: "unset" as AgentParamMode,
  chapterJudgeParams: {
    ctxWorldBookBudget: null as number | null,
    ctxRecentTurns: null as number | null,
    speedTimeoutSeconds: null as number | null,
    speedMaxRetries: null as number | null,
  },
  orchestratorParamMode: "unset" as AgentParamMode,
  orchestratorParams: {
    ctxWorldBookBudget: null as number | null,
    ctxRecentTurns: null as number | null,
    speedTimeoutSeconds: null as number | null,
    speedMaxRetries: null as number | null,
  },
  /** 角色发言参数：参数模式 */
  speakerParamMode: "unset" as AgentParamMode,
  /** 角色发言参数：上下文与接口速度 + 其他角色关键信息条数 + 召回预算档位 */
  speakerParams: {
    ctxSpeakerTurns: null as number | null,
    ctxSpeakerChars: null as number | null,
    ctxOtherRoleCount: null as number | null,
    ctxOtherRoleKeyInfoCount: null as number | null,
    ctxWorldBookBudget: null as number | null,
    speakerRecallBudget: null as "off" | "onCompact" | "onStandard" | null,
    speedTimeoutSeconds: null as number | null,
    speedMaxRetries: null as number | null,
  },
  /** 中间 agent 异常静默（默认不勾选 = 出错时前端能看见提示） */
  silentAgentErrors: false,
});

/**
 * 极速 / 均衡档专用提示词的「当前未生效」提示。
 *
 * 背景：极速版、均衡版正文是**同一 Agent 的另一种写法**，只有对应参数组切到
 * 极速 / 均衡时才被读取（见后端 NarrativeOrchestrator 的 resolve*PromptVariant）；
 * 参数组为 unset（不设参数）时用的是通用提示词。若不提示，用户改了极速正文
 * 却在 unset 下试玩，会以为改动没生效。
 *
 * 判定依据是页面里的参数草稿：用户改了下拉但没保存时，提示也随之变化，符合直觉。
 *
 * @param code 提示词 code
 * @returns 需要提示时返回文案，否则返回空串
 */
function variantInactiveTip(code: string): string {
  // 提示词 code → [参数模式字段, 该正文生效所需模式, 模式中文名]
  const variantMap: Record<string, [keyof typeof orchestrationRequestDraft, AgentParamMode, string]> = {
    "story-orchestrator-fast": ["orchestratorParamMode", "fast", "极速"],
    "story-orchestrator-balanced": ["orchestratorParamMode", "balanced", "均衡"],
    "story-speaker-fast": ["speakerParamMode", "fast", "极速"],
    "story-speaker-balanced": ["speakerParamMode", "balanced", "均衡"],
  };
  const entry = variantMap[code];
  if (!entry) return "";
  const [modeKey, requiredMode, modeLabel] = entry;
  const currentMode = String((orchestrationRequestDraft as any)[modeKey] || "unset");
  if (currentMode === requiredMode) return "";
  return `*当前未生效；只有对应参数组选择「${modeLabel}」时才会使用这条提示词`;
}

/** 把后端运行时配置同步到编排请求参数草稿 */
function syncOrchestrationRequestDraft() {
  const settings = store.state.storyRuntimeSettings;
  for (const group of ORCHESTRATION_AGENT_GROUPS) {
    const mode = (settings as any)[group.modeKey] ?? "unset";
    (orchestrationRequestDraft as any)[group.modeKey] = mode;
    const params = (settings as any)[group.paramsKey] || {};
    const target = (orchestrationRequestDraft as any)[group.paramsKey];
    target.ctxWorldBookBudget = params.ctxWorldBookBudget ?? null;
    target.ctxRecentTurns = params.ctxRecentTurns ?? null;
    target.speedTimeoutSeconds = params.speedTimeoutSeconds ?? null;
    target.speedMaxRetries = params.speedMaxRetries ?? null;
  }
  orchestrationRequestDraft.intentAnalysisTiming = (settings as any).intentAnalysisTiming || "userSpeech";
  orchestrationRequestDraft.silentAgentErrors = Boolean(settings.silentAgentErrors);
  // ★ 角色发言参数单独同步：字段与编排 Agent 不同构，不能塞进上面的循环
  const speakerSettings = settings as any;
  orchestrationRequestDraft.speakerParamMode = speakerSettings.speakerParamMode ?? "unset";
  const speakerParams = speakerSettings.speakerParams || {};
  orchestrationRequestDraft.speakerParams.ctxSpeakerTurns = speakerParams.ctxSpeakerTurns ?? null;
  orchestrationRequestDraft.speakerParams.ctxSpeakerChars = speakerParams.ctxSpeakerChars ?? null;
  orchestrationRequestDraft.speakerParams.ctxOtherRoleCount = speakerParams.ctxOtherRoleCount ?? null;
  orchestrationRequestDraft.speakerParams.ctxOtherRoleKeyInfoCount = speakerParams.ctxOtherRoleKeyInfoCount ?? null;
  orchestrationRequestDraft.speakerParams.ctxWorldBookBudget = speakerParams.ctxWorldBookBudget ?? null;
  orchestrationRequestDraft.speakerParams.speakerRecallBudget = speakerParams.speakerRecallBudget ?? null;
  orchestrationRequestDraft.speakerParams.speedTimeoutSeconds = speakerParams.speedTimeoutSeconds ?? null;
  orchestrationRequestDraft.speakerParams.speedMaxRetries = speakerParams.speedMaxRetries ?? null;
}

/**
 * 判断某组参数当前是否生效。
 *
 * - 不设置：跟随公共组的「使用公共配置」，本组参数不生效；
 * - 极速 / 均衡：使用内置档位 + 本组填的自定义值（自定义值优先）；
 * - 自定义：只用本组填的值。
 */
function agentParamsActive(mode: AgentParamMode): boolean {
  return mode !== "unset";
}

/** 保存编排请求参数 */
async function saveOrchestrationRequestParams() {
  await store.saveOrchestrationRequestParams({
    eventProgressParamMode: orchestrationRequestDraft.eventProgressParamMode,
    eventProgressParams: {
      ctxWorldBookBudget: toNumberOrNull(orchestrationRequestDraft.eventProgressParams.ctxWorldBookBudget),
      ctxRecentTurns: toNumberOrNull(orchestrationRequestDraft.eventProgressParams.ctxRecentTurns),
      speedTimeoutSeconds: toNumberOrNull(orchestrationRequestDraft.eventProgressParams.speedTimeoutSeconds),
      speedMaxRetries: toNumberOrNull(orchestrationRequestDraft.eventProgressParams.speedMaxRetries),
    },
    intentAnalysisParamMode: orchestrationRequestDraft.intentAnalysisParamMode,
    intentAnalysisParams: {
      ctxWorldBookBudget: toNumberOrNull(orchestrationRequestDraft.intentAnalysisParams.ctxWorldBookBudget),
      ctxRecentTurns: toNumberOrNull(orchestrationRequestDraft.intentAnalysisParams.ctxRecentTurns),
      speedTimeoutSeconds: toNumberOrNull(orchestrationRequestDraft.intentAnalysisParams.speedTimeoutSeconds),
      speedMaxRetries: toNumberOrNull(orchestrationRequestDraft.intentAnalysisParams.speedMaxRetries),
    },
    intentAnalysisTiming: orchestrationRequestDraft.intentAnalysisTiming,
    chapterJudgeParamMode: orchestrationRequestDraft.chapterJudgeParamMode,
    chapterJudgeParams: {
      ctxWorldBookBudget: toNumberOrNull(orchestrationRequestDraft.chapterJudgeParams.ctxWorldBookBudget),
      ctxRecentTurns: toNumberOrNull(orchestrationRequestDraft.chapterJudgeParams.ctxRecentTurns),
      speedTimeoutSeconds: toNumberOrNull(orchestrationRequestDraft.chapterJudgeParams.speedTimeoutSeconds),
      speedMaxRetries: toNumberOrNull(orchestrationRequestDraft.chapterJudgeParams.speedMaxRetries),
    },
    orchestratorParamMode: orchestrationRequestDraft.orchestratorParamMode,
    orchestratorParams: {
      ctxWorldBookBudget: toNumberOrNull(orchestrationRequestDraft.orchestratorParams.ctxWorldBookBudget),
      ctxRecentTurns: toNumberOrNull(orchestrationRequestDraft.orchestratorParams.ctxRecentTurns),
      speedTimeoutSeconds: toNumberOrNull(orchestrationRequestDraft.orchestratorParams.speedTimeoutSeconds),
      speedMaxRetries: toNumberOrNull(orchestrationRequestDraft.orchestratorParams.speedMaxRetries),
    },
    // ★ 角色发言参数：只有本档位真的生效才提交数值，否则一律 null（=沿用程序默认）
    speakerParamMode: orchestrationRequestDraft.speakerParamMode,
    speakerParams: {
      ctxSpeakerTurns: toNumberOrNull(orchestrationRequestDraft.speakerParams.ctxSpeakerTurns),
      ctxSpeakerChars: toNumberOrNull(orchestrationRequestDraft.speakerParams.ctxSpeakerChars),
      ctxOtherRoleCount: toNumberOrNull(orchestrationRequestDraft.speakerParams.ctxOtherRoleCount),
      ctxOtherRoleKeyInfoCount: toNumberOrNull(orchestrationRequestDraft.speakerParams.ctxOtherRoleKeyInfoCount),
      ctxWorldBookBudget: toNumberOrNull(orchestrationRequestDraft.speakerParams.ctxWorldBookBudget),
      speakerRecallBudget: orchestrationRequestDraft.speakerParams.speakerRecallBudget || null,
      speedTimeoutSeconds: toNumberOrNull(orchestrationRequestDraft.speakerParams.speedTimeoutSeconds),
      speedMaxRetries: toNumberOrNull(orchestrationRequestDraft.speakerParams.speedMaxRetries),
    },
    silentAgentErrors: orchestrationRequestDraft.silentAgentErrors,
  });
  syncOrchestrationRequestDraft();
}

/** 恢复默认：四个 Agent 全部回到「不设置」，静默开关回到默认（不勾选） */
async function resetOrchestrationRequestParams() {
  await store.saveOrchestrationRequestParams({
    eventProgressParamMode: "unset",
    eventProgressParams: {
      ctxWorldBookBudget: null,
      ctxRecentTurns: null,
      speedTimeoutSeconds: null,
      speedMaxRetries: null,
    },
    intentAnalysisParamMode: "unset",
    intentAnalysisParams: {
      ctxWorldBookBudget: null,
      ctxRecentTurns: null,
      speedTimeoutSeconds: null,
      speedMaxRetries: null,
    },
    intentAnalysisTiming: "userSpeech",
    chapterJudgeParamMode: "unset",
    chapterJudgeParams: {
      ctxWorldBookBudget: null,
      ctxRecentTurns: null,
      speedTimeoutSeconds: null,
      speedMaxRetries: null,
    },
    orchestratorParamMode: "unset",
    orchestratorParams: {
      ctxWorldBookBudget: null,
      ctxRecentTurns: null,
      speedTimeoutSeconds: null,
      speedMaxRetries: null,
    },
    // 角色发言参数回到「不设置」：全部留空 = 完全沿用程序原始默认值
    speakerParamMode: "unset",
    speakerParams: {
      ctxSpeakerTurns: null,
      ctxSpeakerChars: null,
      ctxOtherRoleCount: null,
      ctxOtherRoleKeyInfoCount: null,
      ctxWorldBookBudget: null,
      speakerRecallBudget: null,
      speedTimeoutSeconds: null,
      speedMaxRetries: null,
    },
    silentAgentErrors: false,
  });
  syncOrchestrationRequestDraft();
}

/** 编排请求参数卡片是否展开，默认折叠 */
const orchestrationRequestExpanded = ref(false);

/** 五个参数组各自的展开状态（默认全部折叠，点击组标题展开） */
const agentGroupExpanded = reactive<Record<string, boolean>>({
  eventProgress: false,
  intentAnalysis: false,
  chapterJudge: false,
  orchestrator: false,
  speaker: false,
});

/** 切换某个参数组的展开/折叠状态 */
function toggleAgentGroup(key: string) {
  agentGroupExpanded[key] = !agentGroupExpanded[key];
}

/**
 * 该组标题旁的角标文案（空字符串 = 不显示角标）。
 *
 * ★ 语义按「参数模式」区分，避免把预设档误标成「已自定义」：
 * - 极速 → 「极速」（若又手动改了参数值 → 「极速·已改」）
 * - 均衡 → 「均衡」（若又手动改了参数值 → 「均衡·已改」）
 * - 自定义 → 「已自定义」
 * - 不设置 → 只有手动填了参数值才显示「已自定义」，否则不显示（= 跟随默认）
 */
function agentGroupBadge(key: string): string {
  // 角色发言组不在 ORCHESTRATION_AGENT_GROUPS 里，这里一起查
  const group = [...ORCHESTRATION_AGENT_GROUPS, SPEAKER_PARAM_GROUP].find((item) => item.key === key);
  if (!group) return "";
  const draft = orchestrationRequestDraft as any;
  const mode = String(draft[group.modeKey] || "unset");
  const params = draft[group.paramsKey] || {};
  const hasCustomValue = Object.values(params).some(
    (value) => value !== null && value !== undefined && value !== "",
  );
  // 预设档：用户在预设基础上又改了具体数值时，角标要体现出来（否则「极速」会盖住自定义）。
  if (mode === "fast") return hasCustomValue ? "极速·已改" : "极速";
  if (mode === "balanced") return hasCustomValue ? "均衡·已改" : "均衡";
  if (mode === "custom") return "已自定义";
  return hasCustomValue ? "已自定义" : "";
}

/** 切换编排请求参数卡片的展开/折叠状态 */
function toggleOrchestrationRequestParams() {
  orchestrationRequestExpanded.value = !orchestrationRequestExpanded.value;
}

function syncPromptDrafts() {
  for (const item of store.state.storyPrompts) {
    promptDrafts[item.code] = store.currentStoryPromptValue(item.code);
  }
}

function openAccountDialog(mode: AccountDialogMode) {
  accountDialogMode.value = mode;
  dialogUsername.value = store.state.loginUsername;
  dialogPassword.value = "";
  registerUsername.value = "";
  registerPassword.value = "";
  registerConfirmPassword.value = "";
  oldPassword.value = "";
  newPassword.value = "";
  confirmNewPassword.value = "";
  showAccountDialog.value = true;
}

async function submitAccountDialog() {
  if (accountDialogMode.value === "login") {
    store.state.loginUsername = dialogUsername.value.trim();
    store.state.loginPassword = dialogPassword.value;
    await store.loginAndSaveToken();
    if (store.state.token) {
      await store.ensureSettingsPanelData(true);
      syncPromptDrafts();
      showAccountDialog.value = false;
    }
    return;
  }

  if (accountDialogMode.value === "register") {
    if (registerPassword.value !== registerConfirmPassword.value) {
      store.state.notice = "两次输入的密码不一致";
      return;
    }
    await store.registerAndLogin(registerUsername.value.trim(), registerPassword.value);
    if (store.state.token) {
      await store.ensureSettingsPanelData(true);
      syncPromptDrafts();
      showAccountDialog.value = false;
    }
    return;
  }

  if (newPassword.value !== confirmNewPassword.value) {
    store.state.notice = "两次输入的新密码不一致";
    return;
  }
  await store.changePassword(oldPassword.value, newPassword.value);
  showAccountDialog.value = false;
}

async function openModelManager(key: string) {
  await store.ensureSettingsPanelData(true);
  activeModelKey.value = key;
  showModelManager.value = true;
}

async function applyRecommendedModel(key: string) {
  await store.bindRecommendedGameModel(key);
}

const showPluginManager = ref(false);

function onPluginManagerChanged() {
  // 插件增删/启停后，强制 ScenePlay 重新加载命令面板
  store.state.pluginRuntimeVersion = (store.state.pluginRuntimeVersion || 0) + 1;
}

async function changeStoryOrchestratorPayloadMode(value: string) {
  await store.saveStoryOrchestratorPayloadMode(value === "advanced" ? "advanced" : "compact");
}

async function changeStoryMemoryPayloadMode(value: string) {
  await store.saveStoryMemoryPayloadMode(value === "advanced" ? "advanced" : "compact");
}

function onModelManagerConfirmed() {
  activeModelKey.value = "";
}

async function savePrompt(code: string) {
  await store.saveStoryPrompt(code, String(promptDrafts[code] || ""));
}

async function resetPrompt(code: string) {
  await store.resetStoryPrompt(code);
  syncPromptDrafts();
}

function checkUpdate() {
  store.state.notice = "当前为开发版，暂未接入在线更新";
}

function formatTokenUsageTime(input: number | string | undefined) {
  if (typeof input === "number" && Number.isFinite(input) && input > 0) {
    return new Date(input).toLocaleString();
  }
  return String(input || "").trim() || "-";
}

function formatTokenUsageAmount(amount: number | undefined, currency?: string) {
  const value = Number(amount || 0);
  if (!Number.isFinite(value) || value <= 0) return `${currency || "CNY"} 0`;
  return `${currency || "CNY"} ${value.toFixed(6).replace(/\.?0+$/, "")}`;
}

function stringifyTokenUsageMeta(input: unknown) {
  if (!input || typeof input !== "object") return "";
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input || "");
  }
}

function tokenUsageMetaValue(row: { meta?: Record<string, unknown> | null }, path: string[]) {
  let current: unknown = row.meta || null;
  for (const key of path) {
    if (!current || typeof current !== "object") return "";
    current = (current as Record<string, unknown>)[key];
  }
  return typeof current === "string" ? current : "";
}

async function loadTokenUsagePanel() {
  await store.loadAiTokenUsagePanel({
    startTime: tokenUsageStartTime.value,
    endTime: tokenUsageEndTime.value,
    type: tokenUsageType.value,
    granularity: tokenUsageGranularity.value,
  });
}

async function openTokenUsageDialog() {
  showTokenUsageDialog.value = true;
  await loadTokenUsagePanel();
}

onMounted(async () => {
  if (store.state.token) {
    await store.ensureSettingsPanelData();
    syncPromptDrafts();
    syncAiPromptDraft();
    syncContextSpeedDraft();
    syncFastContextSpeedDraft();
    syncOrchestrationRequestDraft();
  }
});

watch(
  () => store.state.storyPrompts,
  () => syncPromptDrafts(),
  { deep: true },
);

// 运行时配置变化（保存后 / 重新拉取）时同步「模型调整」草稿
watch(
  () => store.state.storyRuntimeSettings,
  () => {
    syncAiPromptDraft();
    syncContextSpeedDraft();
    syncFastContextSpeedDraft();
    syncOrchestrationRequestDraft();
  },
  { deep: true },
);
</script>

<template>
  <main class="settings-page">
    <section class="settings-header">
      <div class="settings-page-title">设置</div>
      <button class="settings-back-btn" type="button" @click="store.setTab('my')">返回</button>
    </section>



    <section class="surface section-block settings-card settings-card--plain">
      <div class="section-title settings-section-title">请求地址配置</div>
      <div class="field">
        <label>API 地址</label>
        <input v-model="store.state.baseUrl" class="input" type="text" placeholder="http://127.0.0.1:60002" />
      </div>
      <div class="settings-action-row">
        <button class="button primary settings-solid-btn" type="button" @click="store.saveConnection">保存连接</button>
      </div>
      <div class="settings-action-row">
        <span>App:<span v-if="appVersion" class="settings-version-row"> v{{ appVersion }}</span></span> |
         <span>Web:<span v-if="webVersion" class="settings-version-row"> v{{ webVersion }}</span></span>
      </div>
    </section>

    <section class="surface section-block settings-card settings-card--plain">
      <div class="section-title settings-section-title">账号设置</div>
      <div class="settings-status-row">登录状态：{{ store.state.token ? `已登录（${store.state.userName || '未知账号'}）` : '未登录' }}</div>
      <div class="subtle" v-if="store.state.token">当前账号的头像、模型配置、AI 故事提示词与 ai 漫剧资源完全隔离。</div>
      <div class="settings-action-row" v-if="!store.state.token">
        <button class="button primary settings-solid-btn" type="button" @click="openAccountDialog('login')">登录 / 注册</button>
      </div>
      <div class="settings-action-row" v-else>
        <button class="button settings-outline-btn" type="button" @click="openAccountDialog('changePassword')">修改密码</button>
        <button class="button settings-danger-btn" type="button" @click="store.clearToken">退出登录</button>
      </div>
    </section>

    <section class="surface section-block settings-card settings-card--plain">
      <div class="section-title settings-section-title">插件管理</div>
      <div class="subtle">安装 / 卸载 / 启用 / 禁用小游戏等扩展插件（.tpg 或 .zip 包）。</div>
      <div class="settings-action-row">
        <button
          class="button primary settings-solid-btn"
          type="button"
          :disabled="!store.state.token"
          @click="showPluginManager = true"
        >
          打开插件管理
        </button>
      </div>
    </section>

    <section v-if="store.state.token" class="surface section-block settings-card settings-card--plain">
      <div class="section-title settings-section-title">模型配置</div>
      <!-- 模型组操作条：可搜索下拉快速切换 + 保存当前全部模型配置为模型组 -->
      <SettingsModelGroupBar />
      <div class="settings-model-list">
        <div v-for="row in modelRows" :key="row.key" class="settings-model-row">
          <div class="settings-model-copy">
            <div class="settings-model-label">{{ row.label }}</div>
            <div class="settings-model-meta">{{ row.binding?.manufacturer || '未绑定' }} {{ row.binding?.model || '' }}</div>
            <div v-if="row.key === 'storyOrchestratorModel'" class="settings-model-inline-option">
              <span class="settings-model-inline-label">编排师运行模式</span>
              <select
                class="input settings-model-inline-select"
                :value="row.payloadMode || 'compact'"
                @change="changeStoryOrchestratorPayloadMode(String(($event.target as HTMLSelectElement | null)?.value || 'compact'))"
              >
                <option
                  v-for="item in store.STORY_ORCHESTRATOR_PAYLOAD_OPTIONS"
                  :key="item.value"
                  :value="item.value"
                >
                  {{ item.label }}
                </option>
              </select>
            </div>
            <div v-if="row.key === 'storyMemoryModel'" class="settings-model-inline-option">
              <span class="settings-model-inline-label">记忆管理运行模式</span>
              <select
                class="input settings-model-inline-select"
                :value="row.payloadMode || 'compact'"
                @change="changeStoryMemoryPayloadMode(String(($event.target as HTMLSelectElement | null)?.value || 'compact'))"
              >
                <option
                  v-for="item in store.STORY_ORCHESTRATOR_PAYLOAD_OPTIONS"
                  :key="item.value"
                  :value="item.value"
                >
                  {{ item.label }}
                </option>
              </select>
            </div>
            <div
              v-if="row.recommendation"
              class="settings-model-recommend"
            >
              推荐：{{ row.recommendation.manufacturer || '未知厂商' }} {{ row.recommendation.model || '' }}
            </div>
            <div
              v-if="row.advisory"
              class="settings-model-advisory"
              :class="`settings-model-advisory--${row.advisory.tone}`"
            >
              {{ row.advisory.text }}
            </div>
          </div>
          <div class="settings-model-actions">
            <button
              v-if="row.recommendation && row.binding?.configId !== row.recommendation.id"
              class="button settings-outline-btn settings-picker-btn"
              type="button"
              @click="applyRecommendedModel(row.key)"
            >
              用推荐
            </button>
            <button class="button primary settings-picker-btn settings-solid-btn" type="button" @click="openModelManager(row.key)">
              配置接口
            </button>
          </div>
        </div>
      </div>
    </section>

    <section v-if="store.state.token && isAdmin" class="surface section-block settings-card settings-card--plain">
      <div class="section-title settings-section-title">提示词配置</div>
      <div class="settings-prompt-tabs">
        <button
          class="button settings-prompt-tab"
          :class="{ active: activePromptTab === 'system' }"
          type="button"
          @click="activePromptTab = 'system'"
        >
          系统Agent
        </button>
        <button
          class="button settings-prompt-tab"
          :class="{ active: activePromptTab === 'mini-game' }"
          type="button"
          @click="activePromptTab = 'mini-game'"
        >
          小游戏Agent
        </button>
        <button
          class="button settings-prompt-tab"
          :class="{ active: activePromptTab === 'task' }"
          type="button"
          @click="activePromptTab = 'task'"
        >
          任务Agent
        </button>
        <button
          class="button settings-prompt-tab"
          :class="{ active: activePromptTab === 'model' }"
          type="button"
          @click="activePromptTab = 'model'"
        >
          模型调整
        </button>
      </div>
      <div class="settings-prompt-list">
        <!-- 系统Agent 标签页 -->
        <template v-if="activePromptTab === 'system'">
          <div v-for="prompt in baseStoryPromptRows" :key="prompt.code" class="settings-prompt-card">
            <div class="settings-prompt-head">
              <div class="settings-prompt-heading">
                <div class="settings-prompt-title">{{ prompt.name || prompt.code }}</div>
                <span class="settings-prompt-status" :class="{ custom: prompt.isCustom }">{{ prompt.statusLabel }}</span>
                <span
                  v-if="prompt.code === 'story-orchestrator-compact' || prompt.code === 'story-orchestrator-advanced'"
                  class="settings-prompt-status"
                  :class="{ custom: prompt.isCurrentOrchestratorPrompt }"
                >
                  {{ prompt.isCurrentOrchestratorPrompt ? '当前生效' : '未生效' }}
                </span>
              </div>
              <div class="settings-prompt-actions">
                <button class="button small settings-prompt-secondary-btn" type="button" @click="resetPrompt(prompt.code)">重置提示词</button>
                <button class="button small settings-solid-btn settings-prompt-save-btn" type="button" @click="savePrompt(prompt.code)">保存</button>
              </div>
            </div>
            <div class="settings-prompt-inline-meta">
              <span class="settings-prompt-pill settings-prompt-pill--label">Agent</span>
              <span class="settings-prompt-pill settings-prompt-pill--value">{{ prompt.meta.agentLabel }}</span>
              <span class="settings-prompt-pill settings-prompt-pill--label">TS</span>
              <span class="settings-prompt-pill settings-prompt-pill--value settings-prompt-pill--path">{{ prompt.meta.tsLabel }}</span>
            </div>
            <textarea
              v-model="promptDrafts[prompt.code]"
              class="input settings-prompt-textarea"
              rows="6"
              :placeholder="prompt.defaultValue || '请输入提示词'"
            />
            <div class="settings-prompt-tip">{{ prompt.tipText }}</div>
          </div>
        </template>
        <!-- 小游戏Agent 标签页 -->
        <template v-if="activePromptTab === 'mini-game'">
          <div v-for="prompt in miniGameStoryPromptRows" :key="prompt.code" class="settings-prompt-card">
            <div class="settings-prompt-head">
              <div class="settings-prompt-heading">
                <div class="settings-prompt-title">{{ prompt.name || prompt.code }}</div>
                <span class="settings-prompt-status" :class="{ custom: prompt.isCustom }">{{ prompt.statusLabel }}</span>
              </div>
              <div class="settings-prompt-actions">
                <button class="button small settings-prompt-secondary-btn" type="button" @click="resetPrompt(prompt.code)">重置提示词</button>
                <button class="button small settings-solid-btn settings-prompt-save-btn" type="button" @click="savePrompt(prompt.code)">保存</button>
              </div>
            </div>
            <div class="settings-prompt-inline-meta">
              <span class="settings-prompt-pill settings-prompt-pill--label">Agent</span>
              <span class="settings-prompt-pill settings-prompt-pill--value">{{ prompt.meta.agentLabel }}</span>
              <span class="settings-prompt-pill settings-prompt-pill--label">TS</span>
              <span class="settings-prompt-pill settings-prompt-pill--value settings-prompt-pill--path">{{ prompt.meta.tsLabel }}</span>
            </div>
            <textarea
              v-model="promptDrafts[prompt.code]"
              class="input settings-prompt-textarea"
              rows="6"
              :placeholder="prompt.defaultValue || '请输入提示词'"
            />
            <div class="settings-prompt-tip">{{ prompt.tipText }}</div>
          </div>
        </template>
        <!-- 任务Agent 标签页 -->
        <template v-if="activePromptTab === 'task'">
          <div v-for="prompt in taskStoryPromptRows" :key="prompt.code" class="settings-prompt-card">
            <div class="settings-prompt-head">
              <div class="settings-prompt-heading">
                <div class="settings-prompt-title">{{ prompt.name || prompt.code }}</div>
                <span class="settings-prompt-status" :class="{ custom: prompt.isCustom }">{{ prompt.statusLabel }}</span>
              </div>
              <div class="settings-prompt-actions">
                <button class="button small settings-prompt-secondary-btn" type="button" @click="resetPrompt(prompt.code)">重置提示词</button>
                <button class="button small settings-solid-btn settings-prompt-save-btn" type="button" @click="savePrompt(prompt.code)">保存</button>
              </div>
            </div>
            <div class="settings-prompt-inline-meta">
              <span class="settings-prompt-pill settings-prompt-pill--label">Agent</span>
              <span class="settings-prompt-pill settings-prompt-pill--value">{{ prompt.meta.agentLabel }}</span>
              <span class="settings-prompt-pill settings-prompt-pill--label">TS</span>
              <span class="settings-prompt-pill settings-prompt-pill--value settings-prompt-pill--path">{{ prompt.meta.tsLabel }}</span>
            </div>
            <textarea
              v-model="promptDrafts[prompt.code]"
              class="input settings-prompt-textarea"
              rows="6"
              :placeholder="prompt.defaultValue || '请输入提示词'"
            />
            <div class="settings-prompt-tip">{{ prompt.tipText }}</div>
          </div>
        </template>
        <!-- 模型调整 标签页 -->
        <template v-if="activePromptTab === 'model'">
          <div class="settings-prompt-card">
            <div class="settings-prompt-head">
              <div class="settings-prompt-heading">
                <button
                  class="settings-ai-params-toggle"
                  type="button"
                  :aria-expanded="aiPromptExpanded"
                  @click="toggleAiPromptParams"
                >
                  <span class="settings-ai-params-toggle__chevron" :class="{ 'is-open': aiPromptExpanded }">▸</span>
                  <span class="settings-prompt-title">AI 提示参数</span>
                </button>
                <span class="settings-prompt-status" :class="{ custom: aiPromptFastEnabled }">
                  {{ aiPromptFastEnabled ? "提示器极速" : fastContextSpeedDraft.aiParamMode === "personalized" ? "提示器个性化" : "标准模式" }}
                </span>
              </div>
              <div class="settings-prompt-actions">
                <button class="button small settings-prompt-secondary-btn" type="button" @click="resetAiPromptParams">恢复默认</button>
                <button class="button small settings-solid-btn settings-prompt-save-btn" type="button" @click="saveAiPromptParams">保存</button>
              </div>
            </div>

            <div v-show="aiPromptExpanded" class="settings-ai-params-body">

            <!-- AI 提示参数-上下文与接口速度 -->
            <div class="settings-ai-params-module">
              <div class="settings-ai-params-module-head">
                <div class="settings-ai-params-group-title">AI 提示参数-上下文与接口速度</div>
                <div class="settings-prompt-actions">
                  <button class="button small settings-prompt-secondary-btn" type="button" @click="resetFastContextSpeedParams">恢复默认</button>
                  <button class="button small settings-solid-btn settings-prompt-save-btn" type="button" @click="saveFastContextSpeedParams">保存</button>
                </div>
              </div>

              <label class="settings-ai-params-item settings-ai-params-item--mode">
                <span class="settings-ai-params-item__label">参数模式</span>
                <select v-model="fastContextSpeedDraft.aiParamMode" class="input">
                  <option value="unset">不设置（跟随「使用公共配置」）</option>
                  <option value="fast">极速</option>
                  <option value="personalized">个性化</option>
                </select>
                <span class="settings-ai-params-hint">
                  这组参数只作用于<b>玩家行动提示器</b>（点击 play-tip-fab 时生成的那 3 条行动提示），不影响角色发言器、编排师与记忆管理。
                  不设置：跟随「公共上下文与接口速度」里的「使用公共配置」勾选状态，没勾选时提示器走代码里的原始配置。
                  极速：提示器走「快速角色发言模型」槽位 + 最紧裁剪，并使用下面这组参数。
                  个性化：提示器仍走编排师模型，但上下文与接口速度使用下面这组参数。
                </span>
              </label>

              <div class="settings-ai-params-hint">
                下面这组参数在参数模式为「极速」或「个性化」时生效；参数模式为「不设置」时置灰，实际生效的是「公共上下文与接口速度」。
              </div>

              <div class="settings-ai-params-group-title">上下文（提示器 prompt 大小）</div>
              <div class="settings-ai-params-grid" :class="{ 'is-disabled': !moduleParamsActive }">
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">发言上下文轮数</span>
                  <input
                    v-model.number="fastContextSpeedDraft.fastCtxSpeakerTurns"
                    class="input"
                    type="number"
                    min="1"
                    max="20"
                    step="1"
                    placeholder="默认 2 条"
                    :disabled="!moduleParamsActive"
                  />
                  <span class="settings-ai-params-hint">带进 prompt 的最近对话条数，越少越省 token</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">发言上下文字符上限</span>
                  <input
                    v-model.number="fastContextSpeedDraft.fastCtxSpeakerChars"
                    class="input"
                    type="number"
                    min="0"
                    max="8000"
                    step="20"
                    placeholder="默认 180 字"
                    :disabled="!moduleParamsActive"
                  />
                  <span class="settings-ai-params-hint">上述对话的总字符上限（最新一条始终完整保留）</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">同场角色数量上限</span>
                  <input
                    v-model.number="fastContextSpeedDraft.fastCtxOtherRoleCount"
                    class="input"
                    type="number"
                    min="0"
                    max="20"
                    step="1"
                    placeholder="默认 0 个（不列其他角色）"
                    :disabled="!moduleParamsActive"
                  />
                  <span class="settings-ai-params-hint">台词里最多出现几个其他角色</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">世界书注入预算</span>
                  <input
                    v-model.number="fastContextSpeedDraft.fastCtxWorldBookBudget"
                    class="input"
                    type="number"
                    min="0"
                    max="20000"
                    step="100"
                    placeholder="默认 800 字"
                    :disabled="!moduleParamsActive"
                  />
                  <span class="settings-ai-params-hint">本轮最多注入多少 token 的设定资料（常驻条目不计入预算）</span>
                </label>
              </div>

              <div class="settings-ai-params-group-title">接口速度</div>
              <div class="settings-ai-params-grid" :class="{ 'is-disabled': !moduleParamsActive }">
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">接口超时（秒）</span>
                  <input
                    v-model.number="fastContextSpeedDraft.fastSpeedTimeoutSeconds"
                    class="input"
                    type="number"
                    min="0"
                    max="600"
                    step="5"
                    placeholder="默认 0（不限制）"
                    :disabled="!moduleParamsActive"
                  />
                  <span class="settings-ai-params-hint">文本模型请求超时上限，超时按失败重试</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">流式分片字数</span>
                  <input
                    v-model.number="fastContextSpeedDraft.fastSpeedChunkSize"
                    class="input"
                    type="number"
                    min="1"
                    max="200"
                    step="1"
                    placeholder="默认 12 字"
                    :disabled="!moduleParamsActive"
                  />
                  <span class="settings-ai-params-hint">每次推给前端的字数，越大越省往返</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">流式分片间隔（毫秒）</span>
                  <input
                    v-model.number="fastContextSpeedDraft.fastSpeedChunkDelayMs"
                    class="input"
                    type="number"
                    min="0"
                    max="2000"
                    step="10"
                    placeholder="默认 30ms"
                    :disabled="!moduleParamsActive"
                  />
                  <span class="settings-ai-params-hint">控制出字速度，12 字 / 30ms ≈ 400 字每秒</span>
                </label>
              </div>
            </div>

            <div class="settings-ai-params-grid">
              <label class="settings-ai-params-item">
                <span class="settings-ai-params-item__label">温度 temperature</span>
                <input
                  v-model.number="aiPromptDraft.aiTemperature"
                  class="input"
                  type="number"
                  min="0.1"
                  max="2"
                  step="0.1"
                  placeholder="跟随模型配置（默认 0.3）"
                />
                <span class="settings-ai-params-hint">越高越发散，越低越发稳</span>
              </label>
              <label class="settings-ai-params-item">
                <span class="settings-ai-params-item__label">topP</span>
                <input
                  v-model.number="aiPromptDraft.aiTopP"
                  class="input"
                  type="number"
                  min="0.1"
                  max="1"
                  step="0.05"
                  placeholder="跟随模型配置（默认 0.5）"
                />
                <span class="settings-ai-params-hint">核采样范围，与温度配合</span>
              </label>
              <label class="settings-ai-params-item">
                <span class="settings-ai-params-item__label">思考强度</span>
                <select
                  v-model="aiPromptDraft.aiReasoningEffort"
                  class="input"
                >
                  <option v-for="option in REASONING_EFFORT_OPTIONS" :key="option.value" :value="option.value">
                    {{ option.label }}
                  </option>
                </select>
                <span class="settings-ai-params-hint">越高越慢但越稳，适合关键剧情</span>
              </label>
              <label class="settings-ai-params-item">
                <span class="settings-ai-params-item__label">失败重试次数</span>
                <input
                  v-model.number="aiPromptDraft.aiMaxRetries"
                  class="input"
                  type="number"
                  min="0"
                  max="5"
                  step="1"
                  placeholder="默认 0（不重试）"
                />
                <span class="settings-ai-params-hint">角色发言生成失败时的重试次数</span>
              </label>
            </div>

            <div class="settings-prompt-tip">
              *默认值均为程序当前设置；留空表示跟随模型配置。这组采样参数对全部文本模型调用生效。
            </div>
            </div>
          </div>

          <!-- 上下文与接口速度 -->
          <div class="settings-prompt-card">
            <div class="settings-prompt-head">
              <div class="settings-prompt-heading">
                <button
                  class="settings-ai-params-toggle"
                  type="button"
                  :aria-expanded="contextSpeedExpanded"
                  @click="toggleContextSpeed"
                >
                  <span class="settings-ai-params-toggle__chevron" :class="{ 'is-open': contextSpeedExpanded }">▸</span>
                  <span class="settings-prompt-title">公共上下文与接口速度</span>
                </button>
                <button
                  class="settings-ai-params-help"
                  type="button"
                  :aria-expanded="contextHelpVisible"
                  title="这组参数控制哪些 Agent"
                  @click="toggleContextHelp"
                >?</button>
                <span class="settings-prompt-status" :class="{ custom: contextSpeedDraft.usePublicContextSpeed && !publicConfigDisabled }">
                  {{ publicConfigDisabled ? "未启用" : "已启用" }}
                </span>
              </div>
              <div class="settings-prompt-actions">
                <button class="button small settings-prompt-secondary-btn" type="button" @click="resetContextSpeedParams">恢复默认</button>
                <button class="button small settings-solid-btn settings-prompt-save-btn" type="button" @click="saveContextSpeedParams">保存</button>
              </div>
            </div>

            <div v-show="contextHelpVisible" class="settings-ai-params-helpbox">
              <div class="settings-ai-params-helpbox__title">这组「公共」参数控制哪些 Agent</div>
              <ul class="settings-ai-params-helpbox__list">
                <li><b>发言上下文轮数 / 发言上下文字符上限 / 同场角色数量上限</b>：只作用于<b>角色发言器</b>（storySpeakerModel / storyFastSpeakerModel）送进 prompt 的上下文。</li>
                <li><b>世界书注入预算</b>：作用于<b>角色发言器</b>、<b>记忆管理</b>（storyMemoryModel），以及<b>编排师</b>（storyOrchestratorModel）的世界书注入。</li>
                <li><b>接口超时</b>：作用于<b>全部文本模型调用</b>——编排师、记忆管理、角色发言、任务模式台词、意图识别、游玩提示等。</li>
                <li><b>流式分片字数 / 分片间隔</b>：只作用于<b>角色发言</b>的流式输出（/game/streamlines）。</li>
                <li>「AI 提示参数-上下文与接口速度」那组参数只作用于<b>玩家行动提示器</b>（play_tip），与本组互不覆盖。</li>
                <li>「编排请求参数」里各 Agent 的参数模式为<b>极速 / 均衡 / 自定义</b>时，该 Agent 使用<b>自己的</b>上下文与接口速度（自己的档位优先于本组），互不影响其它 Agent。</li>
                <li>不勾选「使用公共配置」时，本组参数一格都不会下发到 Agent，各 Agent 保持程序原始默认值。</li>
              </ul>
            </div>

            <div v-show="contextSpeedExpanded" class="settings-ai-params-body">
              <label class="settings-ai-params-switch">
                <input v-model="contextSpeedDraft.usePublicContextSpeed" type="checkbox" />
                <span class="settings-ai-params-switch__label">使用公共配置</span>
                <span class="settings-ai-params-hint">
                  默认不打勾：不勾选时各 Agent 一律沿用程序代码里的原始默认值，下面这组参数不会下发到任何 Agent；勾选后才会真正生效。
                </span>
              </label>

              <div class="settings-ai-params-group-title">上下文（决定送进模型的 prompt 大小）</div>
              <div class="settings-ai-params-grid" :class="{ 'is-disabled': publicConfigDisabled }">
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">发言上下文轮数</span>
                  <input
                    v-model.number="contextSpeedDraft.ctxSpeakerTurns"
                    class="input"
                    type="number"
                    min="1"
                    max="20"
                    step="1"
                    placeholder="默认 5 条（紧凑档 3 / 快档 2）"
                    :disabled="publicConfigDisabled"
                  />
                  <span class="settings-ai-params-hint">带进 prompt 的最近对话条数，越少越省 token</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">发言上下文字符上限</span>
                  <input
                    v-model.number="contextSpeedDraft.ctxSpeakerChars"
                    class="input"
                    type="number"
                    min="0"
                    max="8000"
                    step="20"
                    placeholder="默认 520 字（紧凑档 240 / 快档 180）"
                    :disabled="publicConfigDisabled"
                  />
                  <span class="settings-ai-params-hint">上述对话的总字符上限（最新一条始终完整保留）</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">同场角色数量上限</span>
                  <input
                    v-model.number="contextSpeedDraft.ctxOtherRoleCount"
                    class="input"
                    type="number"
                    min="0"
                    max="20"
                    step="1"
                    placeholder="默认 4 个（紧凑档 3 / 快档 0）"
                    :disabled="publicConfigDisabled"
                  />
                  <span class="settings-ai-params-hint">台词里最多出现几个其他角色</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">世界书注入预算</span>
                  <input
                    v-model.number="contextSpeedDraft.ctxWorldBookBudget"
                    class="input"
                    type="number"
                    min="0"
                    max="20000"
                    step="100"
                    placeholder="默认 2000 字（紧凑档 800）"
                    :disabled="publicConfigDisabled"
                  />
                  <span class="settings-ai-params-hint">本轮最多注入多少 token 的设定资料（常驻条目不计入预算）</span>
                </label>
              </div>

              <div class="settings-ai-params-group-title">接口速度</div>
              <div class="settings-ai-params-grid" :class="{ 'is-disabled': publicConfigDisabled }">
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">接口超时（秒）</span>
                  <input
                    v-model.number="contextSpeedDraft.speedTimeoutSeconds"
                    class="input"
                    type="number"
                    min="0"
                    max="600"
                    step="5"
                    placeholder="默认 0（不限制）"
                    :disabled="publicConfigDisabled"
                  />
                  <span class="settings-ai-params-hint">文本模型请求超时上限，超时按失败重试</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">流式分片字数</span>
                  <input
                    v-model.number="contextSpeedDraft.speedChunkSize"
                    class="input"
                    type="number"
                    min="1"
                    max="200"
                    step="1"
                    placeholder="默认 12 字"
                    :disabled="publicConfigDisabled"
                  />
                  <span class="settings-ai-params-hint">每次推给前端的字数，越大越省往返</span>
                </label>
                <label class="settings-ai-params-item">
                  <span class="settings-ai-params-item__label">流式分片间隔（毫秒）</span>
                  <input
                    v-model.number="contextSpeedDraft.speedChunkDelayMs"
                    class="input"
                    type="number"
                    min="0"
                    max="2000"
                    step="10"
                    placeholder="默认 30ms"
                    :disabled="publicConfigDisabled"
                  />
                  <span class="settings-ai-params-hint">控制出字速度，12 字 / 30ms ≈ 400 字每秒</span>
                </label>
              </div>

              <div class="settings-prompt-tip">
                *默认值均为程序当前设置（与改动前完全一致），留空表示沿用程序默认值。默认不打勾「使用公共配置」，此时本组参数不会影响任何 Agent；勾选后才生效。开启极速后本组整体不生效，改用「AI 提示参数」里的「AI 提示参数-上下文与接口速度」那组参数。
              </div>
            </div>
          </div>

          <!-- 编排请求参数 -->
          <div class="settings-prompt-card">
            <div class="settings-prompt-head">
              <div class="settings-prompt-heading">
                <button
                  class="settings-ai-params-toggle"
                  type="button"
                  :aria-expanded="orchestrationRequestExpanded"
                  @click="toggleOrchestrationRequestParams"
                >
                  <span class="settings-ai-params-toggle__chevron" :class="{ 'is-open': orchestrationRequestExpanded }">▸</span>
                  <span class="settings-prompt-title">编排请求参数</span>
                </button>
                <span class="settings-prompt-status" :class="{ custom: orchestrationRequestExpanded }">
                  {{ orchestrationRequestExpanded ? "已展开" : "默认折叠" }}
                </span>
              </div>
              <div class="settings-prompt-actions">
                <button class="button small settings-prompt-secondary-btn" type="button" @click="resetOrchestrationRequestParams">恢复默认</button>
                <button class="button small settings-solid-btn settings-prompt-save-btn" type="button" @click="saveOrchestrationRequestParams">保存</button>
              </div>
            </div>

            <div v-show="orchestrationRequestExpanded" class="settings-ai-params-body">
              <label class="settings-ai-params-switch">
                <input v-model="orchestrationRequestDraft.silentAgentErrors" type="checkbox" />
                <span class="settings-ai-params-switch__label">中间 agent 异常静默</span>
                <span class="settings-ai-params-hint">
                  默认<b>不勾选</b>：事件进度检测、编排阶段意图分析、章节判定、编排师 任一环节出错，前端都能看见提示；
                  勾选后这些中间环节的异常一律静默吞掉，不打扰用户。
                </span>
              </label>

              <div v-for="group in ORCHESTRATION_AGENT_GROUPS" :key="group.key" class="settings-ai-params-module">
                <div class="settings-ai-params-module-head">
                  <button
                    class="settings-ai-params-toggle"
                    type="button"
                    :aria-expanded="agentGroupExpanded[group.key]"
                    @click="toggleAgentGroup(group.key)"
                  >
                    <span class="settings-ai-params-toggle__chevron" :class="{ 'is-open': agentGroupExpanded[group.key] }">▸</span>
                    <span class="settings-ai-params-group-title">{{ group.label }}</span>
                  </button>
                  <span v-if="agentGroupBadge(group.key)" class="settings-prompt-status custom">{{ agentGroupBadge(group.key) }}</span>
                </div>

                <div v-show="agentGroupExpanded[group.key]">
                <label class="settings-ai-params-item settings-ai-params-item--mode">
                  <span class="settings-ai-params-item__label">参数模式</span>
                  <select v-model="orchestrationRequestDraft[group.modeKey]" class="input">
                    <option value="unset">不设置（跟随「使用公共配置」）</option>
                    <option value="fast">极速</option>
                    <option value="balanced">均衡</option>
                    <option value="custom">自定义</option>
                  </select>
                  <span class="settings-ai-params-hint">
                    {{ group.hint }}
                    不设置：该 Agent 沿用程序里的原始设置（上下文条数、世界书预算、重试次数都不下发），与改动前完全一致。
                    极速：最紧的上下文 + 最短超时 + 不重试，出错时仍走原有兜底分支，主流程不会断。
                    均衡：上下文与超时取中间值，比极速稳、比原版快。
                    自定义：完全用下面这组参数；留空表示沿用程序原始默认值。
                  </span>
                </label>

                <!-- ★ 意图分类时机：只在「编排阶段意图分析参数」组出现；不受参数模式影响，始终可调 -->
                <label v-if="group.key === 'intentAnalysis'" class="settings-ai-params-item settings-ai-params-item--mode">
                  <span class="settings-ai-params-item__label">意图分类时机</span>
                  <select v-model="orchestrationRequestDraft.intentAnalysisTiming" class="input">
                    <option value="userSpeech">用户说话（默认）</option>
                    <option value="orchestration">编排</option>
                    <option value="both">双重</option>
                  </select>
                  <span class="settings-ai-params-hint">
                    控制 AI 意图分类（识别「创建任务」等意图）在哪条链路执行，避免同一条消息被分类两遍。
                    用户说话：只在用户发言落库时分类，编排阶段跳过（默认，最省时间）。
                    编排：只在编排阶段分类，用户发言落库时跳过。
                    双重：两条链路都分类（与新增此配置前的行为一致）。
                    「#」命令快路径不受此开关影响，始终执行。
                  </span>
                </label>

                <div class="settings-ai-params-group-title">上下文与接口速度</div>
                <div class="settings-ai-params-grid" :class="{ 'is-disabled': !agentParamsActive(orchestrationRequestDraft[group.modeKey]) }">
                  <label class="settings-ai-params-item">
                    <span class="settings-ai-params-item__label">世界书注入预算</span>
                    <input
                      v-model.number="orchestrationRequestDraft[group.paramsKey].ctxWorldBookBudget"
                      class="input"
                      type="number"
                      min="0"
                      max="200000"
                      step="100"
                      placeholder="默认沿用程序原始预算"
                      :disabled="!agentParamsActive(orchestrationRequestDraft[group.modeKey])"
                    />
                    <span class="settings-ai-params-hint">本轮最多注入多少 token 的设定资料（常驻条目不计入预算）</span>
                  </label>
                  <label class="settings-ai-params-item">
                    <span class="settings-ai-params-item__label">最近对话条数</span>
                    <input
                      v-model.number="orchestrationRequestDraft[group.paramsKey].ctxRecentTurns"
                      class="input"
                      type="number"
                      min="1"
                      max="50"
                      step="1"
                      placeholder="默认沿用程序原始条数"
                      :disabled="!agentParamsActive(orchestrationRequestDraft[group.modeKey])"
                    />
                    <span class="settings-ai-params-hint">带进 prompt 的最近对话条数，越少越省 token</span>
                  </label>
                  <label class="settings-ai-params-item">
                    <span class="settings-ai-params-item__label">接口超时（秒）</span>
                    <input
                      v-model.number="orchestrationRequestDraft[group.paramsKey].speedTimeoutSeconds"
                      class="input"
                      type="number"
                      min="0"
                      max="600"
                      step="5"
                      placeholder="默认 0（不限制）"
                      :disabled="!agentParamsActive(orchestrationRequestDraft[group.modeKey])"
                    />
                    <span class="settings-ai-params-hint">这一步的模型请求超时上限</span>
                  </label>
                  <label class="settings-ai-params-item">
                    <span class="settings-ai-params-item__label">失败重试次数</span>
                    <input
                      v-model.number="orchestrationRequestDraft[group.paramsKey].speedMaxRetries"
                      class="input"
                      type="number"
                      min="0"
                      max="5"
                      step="1"
                      placeholder="默认沿用程序原始值"
                      :disabled="!agentParamsActive(orchestrationRequestDraft[group.modeKey])"
                    />
                    <span class="settings-ai-params-hint">这一步失败后重试几次（0 = 不重试，直接走兜底）</span>
                  </label>
                </div>
                </div>
              </div>

              <!-- ★ 角色发言参数（单独一张卡片：字段结构与四个编排 Agent 不同） -->
              <div class="settings-ai-params-module">
                <div class="settings-ai-params-module-head">
                  <button
                    class="settings-ai-params-toggle"
                    type="button"
                    :aria-expanded="agentGroupExpanded.speaker"
                    @click="toggleAgentGroup('speaker')"
                  >
                    <span class="settings-ai-params-toggle__chevron" :class="{ 'is-open': agentGroupExpanded.speaker }">▸</span>
                    <span class="settings-ai-params-group-title">{{ SPEAKER_PARAM_GROUP.label }}</span>
                  </button>
                  <span v-if="agentGroupBadge('speaker')" class="settings-prompt-status custom">{{ agentGroupBadge('speaker') }}</span>
                </div>

                <div v-show="agentGroupExpanded.speaker">
                  <label class="settings-ai-params-item settings-ai-params-item--mode">
                    <span class="settings-ai-params-item__label">参数模式</span>
                    <select v-model="orchestrationRequestDraft.speakerParamMode" class="input">
                      <option value="unset">不设置（跟随「使用公共配置」）</option>
                      <option value="fast">极速</option>
                      <option value="balanced">均衡</option>
                      <option value="custom">自定义</option>
                    </select>
                    <span class="settings-ai-params-hint">
                      {{ SPEAKER_PARAM_GROUP.hint }}
                      不设置：完全沿用程序原始设置（含原有提示词），与改动前逐字节一致。
                      极速：最紧的上下文 + 专用极速提示词 + 删纯冗余段落，追求更快；不确定谁说话时仍会自动路由，不影响高风险角色。
                      均衡：只删纯冗余、保留完整角色档案与用户参数，速度基本不变，更准；深度回忆需在会话内开启「查历史」。
                      自定义：完全用下面这组参数；留空表示沿用程序原始默认值。
                    </span>
                  </label>

                  <div class="settings-ai-params-group-title">上下文与接口速度</div>
                  <div
                    class="settings-ai-params-grid"
                    :class="{ 'is-disabled': !agentParamsActive(orchestrationRequestDraft.speakerParamMode) }"
                  >
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">最近对话条数</span>
                      <input
                        v-model.number="orchestrationRequestDraft.speakerParams.ctxSpeakerTurns"
                        class="input"
                        type="number"
                        min="1"
                        max="20"
                        step="1"
                        placeholder="默认沿用程序原始条数"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      />
                      <span class="settings-ai-params-hint">带进 prompt 的最近对话条数，越少越省 token（别小于 2，否则角色接不上话）</span>
                    </label>
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">每轮对话字符上限</span>
                      <input
                        v-model.number="orchestrationRequestDraft.speakerParams.ctxSpeakerChars"
                        class="input"
                        type="number"
                        min="40"
                        max="2000"
                        step="20"
                        placeholder="默认沿用程序原始上限"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      />
                      <span class="settings-ai-params-hint">每条历史对话最多保留多少字，超出截断</span>
                    </label>
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">同场其他角色数量</span>
                      <input
                        v-model.number="orchestrationRequestDraft.speakerParams.ctxOtherRoleCount"
                        class="input"
                        type="number"
                        min="0"
                        max="20"
                        step="1"
                        placeholder="默认沿用程序原始数量"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      />
                      <span class="settings-ai-params-hint">[其他可见角色] 列表里最多列几个名字</span>
                    </label>
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">其他角色关键信息条数</span>
                      <input
                        v-model.number="orchestrationRequestDraft.speakerParams.ctxOtherRoleKeyInfoCount"
                        class="input"
                        type="number"
                        min="0"
                        max="20"
                        step="1"
                        placeholder="默认 8 条"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      />
                      <span class="settings-ai-params-hint">[其他角色关键信息] 最多给几条角色的完整档案（极速档超出部分只留一句话）</span>
                    </label>
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">世界书注入预算</span>
                      <input
                        v-model.number="orchestrationRequestDraft.speakerParams.ctxWorldBookBudget"
                        class="input"
                        type="number"
                        min="0"
                        max="200000"
                        step="100"
                        placeholder="默认沿用程序原始预算"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      />
                      <span class="settings-ai-params-hint">本轮最多注入多少 token 的设定资料</span>
                    </label>
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">角色记忆召回预算</span>
                      <select
                        v-model="orchestrationRequestDraft.speakerParams.speakerRecallBudget"
                        class="input"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      >
                        <option :value="null">默认（跟随原有路由档位）</option>
                        <option value="off">最小档（3 条 / 200 字）</option>
                        <option value="onCompact">紧凑档（3 条 / 200 字 / 400 预算）</option>
                        <option value="onStandard">标准档（5 条 / 300 字 / 500 预算）</option>
                      </select>
                      <span class="settings-ai-params-hint">
                        只是召回配额档位，不代表开关：是否真召回仍由会话内「查历史」开关决定。
                      </span>
                    </label>
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">接口超时（秒）</span>
                      <input
                        v-model.number="orchestrationRequestDraft.speakerParams.speedTimeoutSeconds"
                        class="input"
                        type="number"
                        min="0"
                        max="600"
                        step="5"
                        placeholder="留空 = 不覆盖"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      />
                      <span class="settings-ai-params-hint">只作「别无限等」的兜底，压太小会把本来能拿到的台词判成失败</span>
                    </label>
                    <label class="settings-ai-params-item">
                      <span class="settings-ai-params-item__label">失败重试次数</span>
                      <input
                        v-model.number="orchestrationRequestDraft.speakerParams.speedMaxRetries"
                        class="input"
                        type="number"
                        min="0"
                        max="5"
                        step="1"
                        placeholder="默认沿用程序原始值"
                        :disabled="!agentParamsActive(orchestrationRequestDraft.speakerParamMode)"
                      />
                      <span class="settings-ai-params-hint">这一步失败后重试几次（0 = 不重试，直接走兜底）</span>
                    </label>
                  </div>
                </div>
              </div>

              <div class="settings-prompt-tip">
                *默认值均为程序当前设置（与改动前完全一致），留空表示沿用程序原始默认值。五个参数组各自独立，互不覆盖。
              </div>
            </div>
          </div>

        </template>
      </div>
    </section>

    <section v-if="store.state.token && !isAdmin" class="surface section-block settings-card settings-card--plain">
      <div class="section-title settings-section-title">提示词配置</div>
      <div class="subtle">只有 admin 账号可以编辑 AI 故事提示词。</div>
    </section>

    <section class="surface section-block settings-card settings-card--plain">
      <div class="section-title settings-section-title">其他</div>
      <div class="settings-action-row">
        <span>App:<span v-if="appVersion" class="settings-version-row"> v{{ appVersion }}</span></span> |
        <span>Web:<span v-if="webVersion" class="settings-version-row"> v{{ webVersion }}</span></span>
        <div>
          <button v-if="store.state.token" class="button settings-outline-btn" type="button"
                  @click="openTokenUsageDialog">token消耗
          </button>
          <button class="button settings-outline-btn" type="button" @click="checkUpdate">检查更新</button>

        </div>

      </div>
    </section>
  </main>

  <div v-if="showAccountDialog" class="modal-backdrop" @click.self="showAccountDialog = false">
    <section class="modal-panel settings-account-modal">
      <div class="modal-header settings-modal-header">
        <div class="modal-title">{{ accountDialogMode === 'changePassword' ? '修改密码' : '账号登录' }}</div>
        <button class="icon-btn settings-close-x" type="button" aria-label="关闭" @click="showAccountDialog = false">×</button>
      </div>
      <div class="modal-body settings-account-body">
        <div class="settings-auth-tabs">
          <button class="settings-auth-tab" :class="{ active: accountDialogMode === 'login' }" type="button" @click="accountDialogMode = 'login'">登录</button>
          <button class="settings-auth-tab" :class="{ active: accountDialogMode === 'register' }" type="button" @click="accountDialogMode = 'register'">注册</button>
          <button v-if="store.state.token" class="settings-auth-tab" :class="{ active: accountDialogMode === 'changePassword' }" type="button" @click="accountDialogMode = 'changePassword'">改密</button>
        </div>

        <div class="field">
          <label>API 地址</label>
          <input v-model="store.state.baseUrl" class="input" type="text" placeholder="http://127.0.0.1:60002" />
        </div>

        <template v-if="accountDialogMode === 'login'">
          <div class="field">
            <label>账号</label>
            <input v-model="dialogUsername" class="input" type="text" placeholder="请输入账号" />
          </div>
          <div class="field">
            <label>密码</label>
            <div class="settings-password-row">
              <input v-model="dialogPassword" class="input" :type="revealLoginPassword ? 'text' : 'password'" placeholder="请输入密码" />
              <button class="button settings-outline-btn" type="button" @click="revealLoginPassword = !revealLoginPassword">{{ revealLoginPassword ? '隐藏' : '显示' }}</button>
            </div>
          </div>
        </template>

        <template v-else-if="accountDialogMode === 'register'">
          <div class="field">
            <label>账号</label>
            <input v-model="registerUsername" class="input" type="text" placeholder="请输入新账号" />
          </div>
          <div class="field">
            <label>密码</label>
            <div class="settings-password-row">
              <input v-model="registerPassword" class="input" :type="revealRegisterPassword ? 'text' : 'password'" placeholder="请输入密码" />
              <button class="button settings-outline-btn" type="button" @click="revealRegisterPassword = !revealRegisterPassword">{{ revealRegisterPassword ? '隐藏' : '显示' }}</button>
            </div>
          </div>
          <div class="field">
            <label>确认密码</label>
            <div class="settings-password-row">
              <input v-model="registerConfirmPassword" class="input" :type="revealRegisterConfirm ? 'text' : 'password'" placeholder="请再次输入密码" />
              <button class="button settings-outline-btn" type="button" @click="revealRegisterConfirm = !revealRegisterConfirm">{{ revealRegisterConfirm ? '隐藏' : '显示' }}</button>
            </div>
          </div>
        </template>

        <template v-else>
          <div class="field">
            <label>原密码</label>
            <div class="settings-password-row">
              <input v-model="oldPassword" class="input" :type="revealOldPassword ? 'text' : 'password'" placeholder="请输入原密码" />
              <button class="button settings-outline-btn" type="button" @click="revealOldPassword = !revealOldPassword">{{ revealOldPassword ? '隐藏' : '显示' }}</button>
            </div>
          </div>
          <div class="field">
            <label>新密码</label>
            <div class="settings-password-row">
              <input v-model="newPassword" class="input" :type="revealNewPassword ? 'text' : 'password'" placeholder="请输入新密码" />
              <button class="button settings-outline-btn" type="button" @click="revealNewPassword = !revealNewPassword">{{ revealNewPassword ? '隐藏' : '显示' }}</button>
            </div>
          </div>
          <div class="field">
            <label>确认新密码</label>
            <input v-model="confirmNewPassword" class="input" type="password" placeholder="请再次输入新密码" />
          </div>
        </template>
      </div>
      <div class="modal-footer">
        <button class="button primary settings-solid-btn settings-solid-btn-login" type="button" @click="submitAccountDialog">
          {{ accountDialogMode === 'login' ? '登录' : accountDialogMode === 'register' ? '注册' : '确认修改' }}
        </button>
      </div>
    </section>
  </div>

  <SettingsModelManagerDialog
    v-if="store.GAME_MODEL_SLOTS.find((item) => item.key === activeModelKey)"
    v-model="showModelManager"
    :slot-key="store.GAME_MODEL_SLOTS.find((item) => item.key === activeModelKey)?.key || ''"
    :slot-label="store.GAME_MODEL_SLOTS.find((item) => item.key === activeModelKey)?.label || '模型配置'"
    :config-type="store.GAME_MODEL_SLOTS.find((item) => item.key === activeModelKey)?.configType || 'text'"
    :selected-id="store.settingsModelBinding(activeModelKey)?.configId || null"
    @confirmed="onModelManagerConfirmed"
  />

  <SettingsPluginManagerDialog
    v-model="showPluginManager"
    @changed="onPluginManagerChanged"
  />

  <div v-if="showTokenUsageDialog" class="modal-backdrop" @click.self="showTokenUsageDialog = false">
    <section class="modal-panel settings-account-modal">
      <div class="modal-header settings-modal-header">
        <div class="modal-title">token消耗</div>
        <button class="icon-btn settings-close-x" type="button" aria-label="关闭" @click="showTokenUsageDialog = false">×</button>
      </div>
      <div class="modal-body settings-account-body">
        <div class="field">
          <label>开始时间</label>
          <input v-model="tokenUsageStartTime" class="input" type="datetime-local" />
        </div>
        <div class="field">
          <label>结束时间</label>
          <input v-model="tokenUsageEndTime" class="input" type="datetime-local" />
        </div>
        <div class="field">
          <label>业务类型</label>
          <input v-model="tokenUsageType" class="input" type="text" placeholder="如：编排师 / 角色发言 / 记忆管理" />
        </div>
        <div class="field">
          <label>统计类型</label>
          <select v-model="tokenUsageGranularity" class="input">
            <option value="hour">按时</option>
            <option value="day">按日</option>
            <option value="month">按月</option>
          </select>
        </div>
        <div class="settings-action-row">
          <button class="button primary settings-solid-btn" type="button" @click="loadTokenUsagePanel">
            {{ store.state.settingsTokenUsageLoading ? '加载中...' : '查询' }}
          </button>
        </div>
        <div class="section-title settings-section-title">日志明细</div>
        <div class="subtle" v-if="!store.state.settingsTokenUsageLogs.length">暂无 token 消耗日志</div>
        <div v-for="row in store.state.settingsTokenUsageLogs" :key="row.id" class="surface section-block settings-card settings-card--plain">
          <div><strong>时间：</strong>{{ formatTokenUsageTime(row.createTime) }}</div>
          <div><strong>业务类型：</strong>{{ row.type || '-' }}</div>
          <div><strong>模型：</strong>{{ row.model || '-' }}</div>
          <div><strong>渠道：</strong>{{ row.channel || row.manufacturer || '-' }}</div>
          <div><strong>输入 tokens：</strong>{{ row.inputTokens || 0 }}</div>
          <div><strong>输出 tokens：</strong>{{ row.outputTokens || 0 }}</div>
          <div><strong>推理 tokens：</strong>{{ row.reasoningTokens || 0 }}</div>
          <div><strong>缓存读取 tokens：</strong>{{ row.cacheReadTokens || 0 }}</div>
          <div><strong>总 tokens：</strong>{{ row.totalTokens || 0 }}</div>
          <div><strong>金额：</strong>{{ formatTokenUsageAmount(row.amount, row.currency) }}</div>
          <div><strong>备注：</strong>{{ row.remark || '-' }}</div>
          <div><strong>推理强度：</strong>{{ tokenUsageMetaValue(row, ['reasoningEffort']) || '-' }}</div>
          <div><strong>阶段：</strong>{{ tokenUsageMetaValue(row, ['stage']) || '-' }}</div>
          <details v-if="row.meta" class="settings-token-meta">
            <summary>查看调用审计</summary>
            <div class="subtle">这里包含请求提示词快照、返回内容快照和 usage 拆分。</div>
            <pre class="settings-token-meta-pre">{{ stringifyTokenUsageMeta(row.meta) }}</pre>
          </details>
        </div>
        <div class="section-title settings-section-title">统计</div>
        <div class="subtle" v-if="!store.state.settingsTokenUsageStats.length">暂无 token 统计数据</div>
        <div
          v-for="row in store.state.settingsTokenUsageStats"
          :key="`${row.bucketTime}-${row.type}-${row.model}-${row.channel}`"
          class="surface section-block settings-card settings-card--plain"
        >
          <div><strong>时间：</strong>{{ formatTokenUsageTime(row.bucketTime) }}</div>
          <div><strong>业务类型：</strong>{{ row.type || '-' }}</div>
          <div><strong>模型：</strong>{{ row.model || '-' }}</div>
          <div><strong>渠道：</strong>{{ row.channel || row.manufacturer || '-' }}</div>
          <div><strong>输入 tokens：</strong>{{ row.inputTokens || 0 }}</div>
          <div><strong>输出 tokens：</strong>{{ row.outputTokens || 0 }}</div>
          <div><strong>推理 tokens：</strong>{{ row.reasoningTokens || 0 }}</div>
          <div><strong>缓存读取 tokens：</strong>{{ row.cacheReadTokens || 0 }}</div>
          <div><strong>总 tokens：</strong>{{ row.totalTokens || 0 }}</div>
          <div><strong>调用次数：</strong>{{ row.callCount || 0 }}</div>
          <div><strong>金额：</strong>{{ formatTokenUsageAmount(row.amount, row.currency) }}</div>
          <div><strong>备注：</strong>{{ row.remark || '-' }}</div>
        </div>
      </div>
    </section>
  </div>
</template>
