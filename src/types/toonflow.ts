export interface ApiEnvelope<T> {
  code: number;
  data: T;
  message: string;
}

export interface ProjectItem {
  id: number;
  name: string;
  intro?: string | null;
}

export interface RoleParameterCard {
  name?: string;
  raw_setting?: string;
  gender?: string;
  age?: number | null;
  level?: number | null;
  exp?: number | null;
  next_level_exp?: number | null;
  level_desc?: string;
  role_key_information?: string;
  personality?: string;
  appearance?: string;
  voice?: string;
  skills?: string[];
  items?: string[];
  equipment?: string[];
  hp?: number;
  mp?: number;
  money?: number;
  other?: string[];
  executing_task?: {
    title?: string;
    category?: string;
    objective?: string;
    process?: string[];
    successConditions?: string[];
    failureConditions?: string[];
    status?: string;
    summary?: string;
  } | null;
}

export interface VoiceMixItem {
  voiceId: string;
  weight: number;
}

export interface StoryRole {
  id: string;
  roleType: string;
  name: string;
  avatarPath?: string;
  avatarBgPath?: string;
  avatarSourcePath?: string; // AI生成后分离前的原图
  avatarReferringPath?: string; // AI生图参考图
  avatarVideoPath?: string;
  avatarFirstFramePath?: string; // 动画第一帧（后端预处理）
  avatarDurationMs?: number;     // 动画时长毫秒（后端预处理）
  avatarImagePrompt?: string; // AI生图形象描述，独立于角色设定
  description?: string;
  voice?: string;
  voiceMode?: string;
  voiceConfigId?: number | null;
  voicePresetId?: string;
  voiceReferenceAudioPath?: string;
  voiceReferenceAudioName?: string;
  voiceReferenceText?: string;
  voicePromptText?: string;
  voiceMixVoices?: VoiceMixItem[];
  voiceGeneratedDownloadUrl?: string;
  sample?: string;
  parameterCardJson?: RoleParameterCard | null;
}

export interface VoiceBindingDraft {
  label: string;
  configId?: number | null;
  roleId?: string;
  presetId: string;
  mode: string;
  referenceAudioPath?: string;
  referenceAudioName?: string;
  referenceText?: string;
  promptText?: string;
  mixVoices?: VoiceMixItem[];
  generatedDownloadUrl?: string;
}

export interface ImportableRoleListItem {
  sourceWorldId: number;
  sourceWorldName: string;
  sourceWorldCoverPath?: string;
  role: StoryRole;
}

export interface ImportableRoleListResult {
  items: ImportableRoleListItem[];
  page: number;
  pageSize: number;
  total: number;
}

export interface ImportWorldRoleResult {
  role: StoryRole;
  sourceWorldId: number;
  sourceWorldName: string;
}

export interface ChapterExtra {
  chapterId?: number | null;
  sort?: number;
  openingRole?: string;
  openingLine?: string;
  background?: string;
  music?: string;
  musicAutoPlay?: boolean;
  conditionVisible?: boolean;
}

export interface WorldSettings {
  roles?: StoryRole[];
  narratorVoice?: string;
  narratorVoiceMode?: string;
  narratorVoiceConfigId?: number | null;
  narratorVoicePresetId?: string;
  narratorVoiceReferenceAudioPath?: string;
  narratorVoiceReferenceAudioName?: string;
  narratorVoiceReferenceText?: string;
  narratorVoicePromptText?: string;
  narratorVoiceMixVoices?: VoiceMixItem[];
  globalBackground?: string;
  coverPath?: string;
  coverBgPath?: string;
  allowRoleView?: boolean;
  allowChatShare?: boolean;
  publishStatus?: string;
  chapterExtras?: ChapterExtra[];
}

export interface WorldItem {
  worldGlobalBackground: string;
  id: number;
  projectId: number;
  name: string;
  intro?: string;
  coverPath?: string;
  publishStatus?: string;
  chapterCount?: number;
  sessionCount?: number;
  settings?: WorldSettings | null;
  playerRole?: StoryRole | null;
  narratorRole?: StoryRole | null;
}

/** 世界书条目（方案1全集字段，对应后端 WorldBookEntry） */
export interface WorldBookEntry {
  id?: number;
  worldId?: number;
  entryId: string;
  title: string;
  category: string;
  keys: string[];
  constant: boolean;
  probability: number;
  order: number;
  group: string;
  selectiveLogic: string;
  selectiveKeys: string[];
  content: string;
  sort: number;
  createTime?: number;
  updateTime?: number;
  /** 允许注入的 Agent Key 列表；空或含 "all" 表示全部 Agent */
  agentList?: string[];
  /**
   * 粘性轮数（被命中后保持激活的编排轮数）。
   * - 默认 3；可显式 0（命中即用，不粘）
   * - 范围 [0, 99]
   */
  stickiness?: number;
}

/** 导入世界书的批量条目结构（兼容 worldbook.json 顶层带元信息） */
export interface WorldBookImportPayload {
  worldId: number;
  entries: WorldBookEntry[] | { entries: WorldBookEntry[] };
  mode?: "replace" | "merge";
}

export interface ChapterItem {
  id: number;
  worldId?: number;
  title: string;
  content?: string;
  entryCondition?: unknown;
  sort?: number;
  status?: string;
  completionCondition?: unknown;
  chapterKey?: string;
  backgroundPath?: string;
  openingRole?: string;
  openingText?: string;
  bgmPath?: string;
  bgmAutoPlay?: boolean;
  showCompletionCondition?: boolean;
  runtimeOutline?: unknown;
}

export interface MessageItem {
  id: number;
  role?: string;
  roleType?: string;
  eventType?: string;
  content: string;
  createTime?: number;
  meta?: unknown;
  revisitData?: unknown;
}

// Stage 进度状态
// "": 未开始, "i": 进行中, "s": 完成, "f": 失败
export type StageProgressStatus = "" | "i" | "s" | "f";

export interface StageProgressItem {
  index: number;
  label: string;
  status: StageProgressStatus;
}

export interface StageProgress {
  phaseId: string;
  phaseLabel: string;
  stages: StageProgressItem[];
}

export interface RuntimeEventDigestItem {
  eventIndex?: number;
  eventKind?: string;
  eventFlowType?: string;
  eventSummary?: string;
  eventFacts?: string[];
  eventStatus?: string;
  summarySource?: string;
  memorySummary?: string;
  memoryFacts?: string[];
  updateTime?: number;
  allowedRoles?: string[];
  userNodeId?: string;
  stageProgress?: StageProgress | null;
}

export interface RuntimeRetryMessageMeta {
  kind: "runtime_retry";
  token: string;
  retryLabel?: string;
}

export interface SessionItem {
  sessionId: string;
  worldId: number;
  worldName?: string;
  worldGlobalBackground?: string;
  worldCoverPath?: string;
  worldIntro?: string;
  chapterId?: number | null;
  chapterTitle?: string;
  projectId?: number | null;
  projectName?: string;
  title?: string;
  status?: string;
  updateTime?: number;
  latestMessage?: MessageItem | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
  // 方向2：版本感知--故事已更新则前端弹框提示
  worldPublishId?: number | null;
  worldVersion?: number | null;
  storyUpdated?: boolean;
  alignReport?: ProgressAlignReport | null;
}

/** 方向2：确定性进度对齐报告（后端 progressAlign.ts 产出） */
export interface ProgressAlignReport {
  mapped: Array<{ from: string; to: string; reason: "exact" | "name" | "nearby" }>;
  fallback: Array<{ from: string; to: string }>;
  dropped: string[];
  hasUnmatchedRename?: boolean;
}

export interface SessionDetail {
  sessionId?: string;
  title?: string;
  status?: string;
  endDialog?: string | null;
  endDialogDetail?: string | null;
  chapterId?: number | null;
  state?: Record<string, unknown> | null;
  world?: WorldItem | null;
  chapter?: ChapterItem | null;
  messages?: MessageItem[];
  latestSnapshot?: { state?: Record<string, unknown> | null } | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
  /** stage 进度列表（从 storyInfo 同步） */
  allEventStageProgress?: StageProgress[] | null;
}

export interface SessionNarrativeResult {
  sessionId: string;
  status: string;
  chapterId?: number | null;
  chapter?: ChapterItem | null;
  state?: Record<string, unknown> | null;
  message?: MessageItem | null;
  chapterSwitchMessage?: MessageItem | null;
  narrativeMessage?: MessageItem | null;
  generatedMessages?: MessageItem[];
  narrativePlan?: DebugNarrativePlan | null;
  snapshotSaved?: boolean;
  snapshotReason?: string;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
  /** 中间 Agent 异常提示（事件进度 / 编排阶段意图分析 / 章节判定 / 编排师） */
  agentWarnings?: string[];
}

export interface SessionOrchestrationResult {
  state: boolean;
  role?: string;
  roleType?: string;
  motive?: string;
  sessionId: string;
  status: string;
  chapterId?: number | null;
  expectedRole?: string;
  expectedRoleType?: string;
  plan?: DebugNarrativePlan | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
  /** 编排失败标识：后端 plan 实质为空时置 "orchestration_failed"，前端提示重新编排 */
  orchestrationError?: string | null;
  /** 中间 Agent 异常提示（事件进度 / 编排阶段意图分析 / 章节判定 / 编排师） */
  agentWarnings?: string[];
}

export interface InitChapterResult {
  sessionId: string;
  status: string;
  worldId: number;
  chapterId: number | null;
  chapterTitle?: string;
  state?: Record<string, unknown> | null;
  chapter?: ChapterItem | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
}

export interface DebugStepResult {
  chapterId: number | null;
  chapterTitle?: string;
  state?: Record<string, unknown> | null;
  endDialog?: string | null;
  endDialogDetail?: string | null;
  messages?: MessageItem[];
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
}

export interface OrchestratorRuntimeMeta {
  modelKey?: string;
  manufacturer?: string;
  model?: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "";
  payloadMode?: "compact" | "advanced";
  payloadModeSource?: "explicit" | "inferred";
}

export interface DebugNarrativePlan {
  role?: string;
  roleType?: string;
  motive?: string;
  awaitUser?: boolean;
  nextRole?: string;
  nextRoleType?: string;
  source?: "ai" | "fallback";
  planSource?: string;
  triggerMemoryAgent?: boolean;
  eventType?: string;
  presetContent?: string | null;
  orchestratorRuntime?: OrchestratorRuntimeMeta | null;
  /** 阶段2 debug:本轮激活注入的世界书条目 */
  activatedWorldBook?: { title: string; category: string; constant: boolean; content: string }[];
}

export interface DebugOrchestrationResult {
  role?: string;
  roleType?: string;
  motive?: string;
  chapterId: number | null;
  chapterTitle?: string;
  state?: Record<string, unknown> | null;
  endDialog?: string | null;
  endDialogDetail?: string | null;
  plan?: DebugNarrativePlan | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
}

export interface DebugInitResult {
  worldId: number;
  chapterId: number | null;
  chapterTitle?: string;
  state?: Record<string, unknown> | null;
  endDialog?: string | null;
  endDialogDetail?: string | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
}

export interface DebugRevisitResult {
  state?: Record<string, unknown> | null;
  messages?: MessageItem[];
  round?: number;
  chapterId?: number | null;
  messageCount?: number;
}

export interface StoryInitResult {
  sessionId: string;
  worldId: number;
  chapterId: number | null;
  chapterTitle?: string;
  state?: Record<string, unknown> | null;
  opening?: DebugNarrativePlan | null;
  firstChapter?: DebugNarrativePlan | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
}

/**
 * 事件链 v2 —— 事件链面板条目。
 *
 * 用途：
 * - 承载「事件」tab 展开后的 5 行记录；
 * - displayStatus 是后端统一换算过的状态：i 进行中 / s 已完成 / f 已失败 / u 待发生，
 *   前端不再自行判断 eventStatus。
 */
export interface EventChainPanelItem {
  /** 事件序号（1 起） */
  index: number;
  /** 事件摘要 */
  summary: string;
  /** 事件类型：opening / scene / user / fixed / ending */
  kind: string;
  /** 流程类型：introduction / chapter_content / chapter_ending_check / free_runtime */
  flowType: string;
  /**
   * 显示状态（后端统一换算）：
   * - i 进行中 / s 已完成 / f 已失败 / u 待发生（尚未开始）
   */
  displayStatus: "i" | "s" | "f" | "u";
  /** 事件事实（最多 3 条） */
  facts: string[];
  /** 是否是当前正在推进的事件 */
  isCurrent: boolean;
  /** 是否是尚未发生（预览）事件 */
  isUpcoming: boolean;
}

/**
 * 事件链 v2 —— 事件链面板数据。
 */
export interface EventChainPanelState {
  current: EventChainPanelItem | null;
  /** 窗口：当前事件为倒数第 3 条，倒数 4、5 为将要发生的事件 */
  window: EventChainPanelItem[];
  progress: { current: number; total: number };
  /**
   * 是否处于自由模式。
   *
   * 自由模式（章节无完成条件，或事件已切到 free_runtime）：
   * - 不调用章节判定，也不调用事件进度判定；
   * - 事件推进完全由编排 AI 负责，事实持续写入 digest；
   * - 面板据此隐藏章节判定相关内容，并展示自由模式事实流。
   */
  isFreeMode: boolean;
  /** 自由模式下由编排 AI 持续产生的事实（仅自由模式非空） */
  freeModeFacts: string[];
}

/**
 * 事件链 v2 —— 章节判定面板数据。
 *
 * 事实（facts）与三种预测（failure/success/neutral）都是章节判定 AI 的产出，
 * 由后端写入 state.lastChapterJudgeView 后透出。
 */
export interface ChapterJudgePanelState {
  /** continue / guide / success / failed / unknown / free_mode */
  outcome: string;
  /** 自由模式下为 true：章节判定不适用，界面应显示说明文案而非空面板 */
  notApplicable: boolean;
  /** 自由模式下的说明文案 */
  notApplicableReason: string;
  reason: string;
  matchedRule: string;
  nextChapterId: number | null;
  /** 已发生的事实（最多 3 条） */
  facts: string[];
  /** 失败预测：什么行为会导致章节失败 */
  failurePrediction: string;
  /** 成功预测：什么行为会达成章节成功 */
  successPrediction: string;
  /** 缓和预测：什么行为既不失败也不成功，但能继续推进剧情 */
  neutralPrediction: string;
  guideSummary: string;
  guideFacts: string[];
  judgedAt: number;
}

/**
 * 事件链 v2 —— 编排面板数据。
 */
export interface OrchestrationPanelState {
  /** 本轮编排来源：candidate / guide_replan / final / fallback_final 等 */
  planSource: string;
  role: string;
  roleType: string;
  motive: string;
  /** 本轮章节判定结果 */
  outcome: string;
  /** 仲裁原因：reuse_candidate / judge_guide / discard_stale_candidate 等 */
  arbitrationReason: string;
  /** 本轮是否真的产生了编排产出（false 时界面显示 idleReason 而不是空白） */
  hasContent: boolean;
  /**
   * 是否为异常态。
   *
   * 正常情况下编排视图必然有内容（角色说话 / 交还用户 / 小游戏播报都算编排），
   * 所以 hasContent=false 说明写入链路出了问题，界面要显式标红而不是中性提示。
   */
  abnormal?: boolean;
  /**
   * 是否为「老会话没有编排记录」的非异常态。
   *
   * 这类会话是 v2 上线前创建的，state 里根本没有 lastOrchestrationView 字段，
   * 属于数据不适用，不是链路异常；做一次编排后就会自动补上。
   */
  legacy?: boolean;
  /** 是否处于等待用户输入状态 */
  waitingUser: boolean;
  /** 无编排产出时的说明文案（异常态时是异常说明） */
  idleReason: string;
  updatedAt: number;
}

/**
 * 事件链 v2 —— 记忆面板数据。
 */
export interface MemoryPanelState {
  summary: string;
  facts: string[];
  /** 记忆游标：已整理到的消息 id */
  lastMessageId: number;
  /** 上次整理时间戳 */
  updateTime: number;
  /** 记忆整理是否还落后于最新消息（后台异步，可能为 true） */
  pending: boolean;
}

/**
 * 故事运行信息接口的统一返回。
 *
 * 用途：
 * - 承载“故事设定 / 当前章节事件 / 调试锚点”等非台词数据；
 * - 让 orchestration 和 streamlines 回到各自职责，不再夹带整份运行态。
 */
export interface StoryInfoResult {
  worldId: number;
  status?: string;
  chapterId: number | null;
  chapterTitle?: string;
  state?: Record<string, unknown> | null;
  world?: WorldItem | null;
  chapter?: ChapterItem | null;
  currentEventDigest?: RuntimeEventDigestItem | null;
  eventDigestWindow?: RuntimeEventDigestItem[];
  eventDigestWindowText?: string;
  endDialog?: string | null;
  endDialogDetail?: string | null;
  miniGameConfig?: {
    audioProxyMinSec?: number;
  };
  allEventStageProgress?: StageProgress[];
  /** 阶段2 debug:本轮编排激活的世界书条目（后端编排时写入 state.vars，storyInfo 读出返回） */
  activatedWorldBook?: { title: string; category: string; constant: boolean; content: string }[];
  /** ★ 事件链 v2：「事件」tab 面板数据 */
  eventChainPanel?: EventChainPanelState;
  /** ★ 事件链 v2：「章节」tab 面板数据 */
  chapterJudgePanel?: ChapterJudgePanelState;
  /** ★ 事件链 v2：「编排」tab 面板数据 */
  orchestrationPanel?: OrchestrationPanelState;
  /** ★ 事件链 v2：「记忆」tab 面板数据 */
  memoryPanel?: MemoryPanelState;
}

export interface AiTokenUsageLogItem {
  id: number;
  createTime: number;
  type: string;
  manufacturer?: string;
  model?: string;
  channel?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  cacheReadPricePer1M?: number;
  amount?: number;
  currency?: string;
  remark?: string;
  meta?: Record<string, unknown> | null;
}

export interface AiTokenUsageStatsItem {
  bucketTime: string;
  type: string;
  manufacturer?: string;
  model?: string;
  channel?: string;
  inputTokens?: number;
  outputTokens?: number;
  reasoningTokens?: number;
  cacheReadTokens?: number;
  totalTokens?: number;
  amount?: number;
  currency?: string;
  callCount?: number;
  remark?: string;
}

export interface StreamLinesEvent {
  type: "start" | "delta" | "sentence" | "tip" | "done" | "error";
  data?: Record<string, unknown> | null;
}

export interface GeneratedImageResult {
  sourcePath: any;
  originalPath: any;
  path?: string;
  filePath?: string;
}

export interface SeparatedRoleImageResult {
  foregroundPath?: string;
  foregroundFilePath?: string;
  backgroundPath?: string;
  backgroundFilePath?: string;
  foregroundExt?: string;
}

export interface RoleAvatarTaskResult {
  taskId: number;
  jobId?: number;
  status: string;
  progress?: number;
  queuePosition?: number;
  message?: string;
  errorMessage?: string;
  foregroundPath?: string;
  foregroundFilePath?: string;
  backgroundPath?: string;
  backgroundFilePath?: string;
  foregroundExt?: string;
  /** 原图 OSS 地址（头像分离来源图） */
  sourcePath?: string;
  sourceFilePath?: string;
  /** 原视频 OSS 地址（MP4 转 WebP 来源视频） */
  videoPath?: string;
  videoFilePath?: string;
  /** 动画第一帧静态图（用于定格显示） */
  firstFramePath?: string;
  firstFrameFilePath?: string;
  /** 动画时长（毫秒），用于前端控制播放时长 */
  durationMs?: number;
}

export interface VoiceModelConfig {
  id: number;
  type?: string;
  model?: string;
  modelType?: string;
  manufacturer?: string;
  baseUrl?: string;
  apiKey?: string;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  cacheReadPricePer1M?: number;
  currency?: string;
  modes?: string[];
  /** 语音合成分段模式：punctuation=按标点符号 / chars=按字数（空=默认按标点符号） */
  segmentMode?: "punctuation" | "chars" | "";
  /** 按字数模式的字数上限（默认 100） */
  segmentChars?: number | null;
  /** 语音合成调用模式：stream=流式（边合成边播）/ non_stream=非流式（空=非流式） */
  callMode?: "stream" | "non_stream" | "";
  createTime?: number;
}

export interface VoicePresetItem {
  voiceId: string;
  name: string;
  provider?: string;
  modes?: string[];
  description?: string;
}

export interface UploadedVoiceAudioResult {
  filePath?: string;
  url?: string;
}

export interface ModelConfigItem {
  id: number;
  type?: string;
  model?: string;
  modelType?: string;
  manufacturer?: string;
  baseUrl?: string;
  apiKey?: string;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  cacheReadPricePer1M?: number;
  currency?: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | "";
  temperature?: number;
  topP?: number;
  remark?: string;
  /** 语音合成分段模式：punctuation=按标点符号 / chars=按字数（空=默认按标点符号） */
  segmentMode?: "punctuation" | "chars" | "";
  /** 按字数模式的字数上限（默认 100） */
  segmentChars?: number | null;
  /** 语音合成调用模式：stream=流式（边合成边播）/ non_stream=非流式（空=非流式） */
  callMode?: "stream" | "non_stream" | "";
  /** 向量模型维度（仅 type=embedding 有意义） */
  dim?: number | null;
  createTime?: number;
}

export interface ModelConfigPayload {
  id?: number;
  type: "text" | "image" | "voice" | "voice_design" | "voice_clone" | "embedding";
  model: string;
  modelType: string;
  manufacturer: string;
  baseUrl: string;
  apiKey: string;
  inputPricePer1M?: number;
  outputPricePer1M?: number;
  cacheReadPricePer1M?: number;
  currency?: string;
  reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high";
  temperature?: number;
  topP?: number;
  remark?: string;
  /** 语音合成分段模式：punctuation=按标点符号 / chars=按字数；非语音合成传 null */
  segmentMode?: "punctuation" | "chars" | null;
  /** 按字数模式的字数上限（默认 100）；非按字数传 null */
  segmentChars?: number | null;
  /** 语音合成调用模式：stream=流式（边合成边播）/ non_stream=非流式；非语音合成传 null */
  callMode?: "stream" | "non_stream" | null;
  /** 向量模型维度（仅 type=embedding 必填；其他类型不要传） */
  dim?: number | null;
}

export interface ModelTestResult {
  kind: "text" | "image" | "audio";
  content: string;
}

export interface LocalAvatarMattingStatus {
  manufacturer: string;
  model: string;
  status: "not_installed" | "installing" | "installed" | "failed";
  installed: boolean;
  canInstall: boolean;
  message: string;
}

export interface AiModelMapItem {
  id: number;
  key: string;
  name: string;
  configId?: number | null;
  model?: string | null;
  manufacturer?: string | null;
  payloadMode?: "compact" | "advanced" | null;
}

// 模型组：设置页「模型配置」全部槽位配置的快照（保存/切换用）
export interface ModelGroupItem {
  id: number;
  name: string;
  remark?: string | null;
  createTime: number;
  updateTime: number;
}

// 应用模型组的返回：appliedCount=成功恢复的槽位数，missingSlots=原配置已失效的槽位
export interface ApplyModelGroupResult {
  groupName: string;
  appliedCount: number;
  missingSlots: { key: string; configId: number }[];
}

export interface AiModelOptionItem {
  label: string;
  value: string;
}

export type AiModelListMap = Record<string, AiModelOptionItem[]>;

/* ============================ 插件系统 ============================ */

export interface PluginContributes {
  sidebar?: PluginSidebarItem[];
  minigame?: PluginMinigameContribute;
  commands?: PluginCommandContribute[];
  settings?: PluginSettingsContribute;
  [key: string]: unknown;
}

export interface PluginSidebarItem {
  id: string;
  label: string;
  icon?: string;
  command?: string;
  pluginId?: string;
  [key: string]: unknown;
}

export interface PluginMinigameContribute {
  type: string;
  title?: string;
  width?: number;
  height?: number;
  fullscreen?: boolean;
  entry: string;
  /**
   * ★ P2 协议分流（2026-11-01，网络通信机制 v2 §4）：
   *   - "realtime"（默认）：实时动作型，插件前端主动发 tick（10Hz 活跃档）
   *   - "turn-based"：回合/指令型，插件**不发 tick**，只在玩家出招时发 action
   * 宿主会把它作为 query 参数（?interaction=...）拼进 iframe src，
   * 插件端据此决定是否启动 tick 上报循环。
   */
  interaction?: "realtime" | "turn-based" | string;
  /**
   * ★ 动作协议声明（2026-12-13，通用能力）：
   *   插件自己声明动作类别，宿主据此分流——**宿主不认识任何插件业务 action 名**。
   *   - immediateActions：即时类（纯表现/输入，必须当帧响应）→ 宿主直发不排队
   *   - slowActions：慢动作（LLM/生图等耗时命令）→ 宿主排队保序，后端走独立慢锁
   *   插件未声明时，宿主按保守策略把 action 全部保序排队（等价旧行为）。
   */
  protocol?: {
    immediateActions?: string[];
    slowActions?: string[];
    [key: string]: unknown;
  };
  [key: string]: unknown;
}

export interface PluginCommandContribute {
  id: string;
  label: string;
  desc?: string;
  icon?: string;
  command?: string;
  [key: string]: unknown;
}

export interface PluginSettingsContribute {
  schema?: Array<{
    key: string;
    type: "select" | "switch" | "input" | "number";
    label: string;
    options?: string[];
    default?: unknown;
  }>;
}

export interface PluginManifest {
  specVersion?: number;
  id: string;
  name?: { $t?: string; fallback?: string } | string;
  version?: string;
  author?: string;
  description?: { $t?: string; fallback?: string } | string;
  minAppVersion?: string;
  entry?: string;
  backendEntry?: string;
  cover?: string;
  permissions?: string[];
  contributes?: PluginContributes;
  dependencies?: Record<string, string>;
  [key: string]: unknown;
}

export interface PluginListItem {
  id: number;
  pluginId: string;
  name: string;
  version: string;
  author: string;
  description: string;
  enabled: boolean;
  status: string;
  installedAt: number | null;
  updatedAt: number | null;
  entry: string | null;
  backendEntry: string | null;
  manifest: PluginManifest | null;
}

export interface PluginInstallResult {
  pluginId: string;
  version: string;
  dirName: string;
  upgraded: boolean;
}

export interface StoryRuntimeConfig {
  storyOrchestratorPayloadMode?: "compact" | "advanced";
  storyMemoryPayloadMode?: "compact" | "advanced";
  /** 上下文与接口速度的参数模式（unset 不设置 / fast 极速 / personalized 个性化） */
  aiParamMode?: "unset" | "fast" | "personalized";
  /** 是否启用「公共上下文与接口速度」这组配置（默认 false = 各 Agent 仍用程序原始默认值） */
  usePublicContextSpeed?: boolean;
  /** 温度（null = 跟随模型配置，程序默认 0.3） */
  aiTemperature?: number | null;
  /** topP（null = 跟随模型配置，程序默认 0.5） */
  aiTopP?: number | null;
  /** 思考强度（null = 跟随模型配置） */
  aiReasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" | null;
  /** 角色发言失败重试次数（null = 沿用程序默认 0） */
  aiMaxRetries?: number | null;
  /** 角色发言带进 prompt 的最近对话条数（null = 沿用程序默认 5） */
  ctxSpeakerTurns?: number | null;
  /** 角色发言上下文字符上限（null = 沿用程序默认 520） */
  ctxSpeakerChars?: number | null;
  /** 同场其他角色数量上限（null = 沿用程序默认 4） */
  ctxOtherRoleCount?: number | null;
  /** 世界书注入字符预算（null = 沿用程序默认 2000） */
  ctxWorldBookBudget?: number | null;
  /** 文本模型接口超时秒数（null = 沿用程序默认 0 = 不限制） */
  speedTimeoutSeconds?: number | null;
  /** 流式输出分片字数（null = 沿用程序默认 12） */
  speedChunkSize?: number | null;
  /** 流式输出分片间隔毫秒（null = 沿用程序默认 30） */
  speedChunkDelayMs?: number | null;
  /** 极速专属：发言上下文条数（null = 沿用快档默认 2） */
  fastCtxSpeakerTurns?: number | null;
  /** 极速专属：发言上下文字符上限（null = 沿用快档默认 180） */
  fastCtxSpeakerChars?: number | null;
  /** 极速专属：同场角色数量上限（null = 沿用快档默认 0） */
  fastCtxOtherRoleCount?: number | null;
  /** 极速专属：世界书注入预算（null = 沿用快档默认 800） */
  fastCtxWorldBookBudget?: number | null;
  /** 极速专属：接口超时秒数（null = 沿用程序默认 0 = 不限制） */
  fastSpeedTimeoutSeconds?: number | null;
  /** 极速专属：流式输出分片字数（null = 沿用程序默认 12） */
  fastSpeedChunkSize?: number | null;
  /** 极速专属：流式输出分片间隔毫秒（null = 沿用程序默认 30） */
  fastSpeedChunkDelayMs?: number | null;
  /** 编排请求参数：参数模式（unset 不设置 / fast 极速 / balanced 均衡 / custom 自定义） */
  eventProgressParamMode?: "unset" | "fast" | "balanced" | "custom";
  /** 编排请求参数：事件进度检测的「上下文与接口速度」 */
  eventProgressParams?: StoryAgentRequestParams;
  /** 编排请求参数：编排阶段意图分析的参数模式 */
  intentAnalysisParamMode?: "unset" | "fast" | "balanced" | "custom";
  /** 编排请求参数：编排阶段意图分析的「上下文与接口速度」 */
  intentAnalysisParams?: StoryAgentRequestParams;
  /**
   * 意图分类时机（默认 userSpeech = 用户说话）：
   * 控制 AI 意图分类在用户说话（addMessage）/ 编排（orchestration）哪条链路执行，
   * both = 两条链路都跑。# 命令快路径不受影响。
   */
  intentAnalysisTiming?: "userSpeech" | "orchestration" | "both";
  /** 编排请求参数：章节判定的参数模式 */
  chapterJudgeParamMode?: "unset" | "fast" | "balanced" | "custom";
  /** 编排请求参数：章节判定的「上下文与接口速度」 */
  chapterJudgeParams?: StoryAgentRequestParams;
  /** 编排请求参数：编排师的参数模式 */
  orchestratorParamMode?: "unset" | "fast" | "balanced" | "custom";
  /** 编排请求参数：编排师的「上下文与接口速度」 */
  orchestratorParams?: StoryAgentRequestParams;
  /** 角色发言参数：参数模式（unset 不设置 / fast 极速 / balanced 均衡 / custom 自定义） */
  speakerParamMode?: "unset" | "fast" | "balanced" | "custom";
  /** 角色发言参数：「上下文与接口速度」+ 其他角色关键信息条数 */
  speakerParams?: StorySpeakerRequestParams;
  /** 中间 agent 异常静默（默认 false = 不静默，出错时前端能看见提示） */
  silentAgentErrors?: boolean;
}

/**
 * 单个编排 Agent 的「上下文与接口速度」参数。
 *
 * 全部字段可传 null（表示"未设置"，沿用程序代码里的原始默认值）。
 */
export interface StoryAgentRequestParams {
  /** 世界书注入预算（null = 沿用程序默认） */
  ctxWorldBookBudget?: number | null;
  /** 带进 prompt 的最近对话条数（null = 沿用程序默认） */
  ctxRecentTurns?: number | null;
  /** 接口超时秒数（null / 0 = 不限制） */
  speedTimeoutSeconds?: number | null;
  /** 失败重试次数（null = 沿用调用点原值） */
  speedMaxRetries?: number | null;
}

/** 运行时配置（提示词配置页「模型调整」标签页读取） */
export interface StoryRuntimeSettings extends StoryRuntimeConfig {
  storyOrchestratorPayloadMode: "compact" | "advanced";
  storyMemoryPayloadMode: "compact" | "advanced";
  aiParamMode: "unset" | "fast" | "personalized";
  usePublicContextSpeed: boolean;
  aiTemperature: number | null;
  aiTopP: number | null;
  aiReasoningEffort: "none" | "minimal" | "low" | "medium" | "high" | null;
  aiMaxRetries: number | null;
  ctxSpeakerTurns: number | null;
  ctxSpeakerChars: number | null;
  ctxOtherRoleCount: number | null;
  ctxWorldBookBudget: number | null;
  speedTimeoutSeconds: number | null;
  speedChunkSize: number | null;
  speedChunkDelayMs: number | null;
  fastCtxSpeakerTurns: number | null;
  fastCtxSpeakerChars: number | null;
  fastCtxOtherRoleCount: number | null;
  fastCtxWorldBookBudget: number | null;
  fastSpeedTimeoutSeconds: number | null;
  fastSpeedChunkSize: number | null;
  fastSpeedChunkDelayMs: number | null;
  eventProgressParamMode: "unset" | "fast" | "balanced" | "custom";
  eventProgressParams: StoryAgentRequestParams;
  intentAnalysisParamMode: "unset" | "fast" | "balanced" | "custom";
  intentAnalysisParams: StoryAgentRequestParams;
  intentAnalysisTiming: "userSpeech" | "orchestration" | "both";
  chapterJudgeParamMode: "unset" | "fast" | "balanced" | "custom";
  chapterJudgeParams: StoryAgentRequestParams;
  orchestratorParamMode: "unset" | "fast" | "balanced" | "custom";
  orchestratorParams: StoryAgentRequestParams;
  speakerParamMode: "unset" | "fast" | "balanced" | "custom";
  speakerParams: StorySpeakerRequestParams;
  silentAgentErrors: boolean;
}

/**
 * 角色发言器的「请求参数」。
 *
 * 与 StoryAgentRequestParams 分开建接口的原因：
 * 多了 ctxSpeakerTurns / ctxSpeakerChars / ctxOtherRoleCount / ctxOtherRoleKeyInfoCount
 * 与召回预算档位，字段结构不同，不能塞进同一组 UI 渲染循环。
 * 所有字段可传 null（= 未设置，沿用程序原始默认值）。
 */
export interface StorySpeakerRequestParams {
  /** 带进 prompt 的最近对话条数（null = 沿用程序默认） */
  ctxSpeakerTurns?: number | null;
  /** 每轮对话的字符上限（null = 沿用程序默认） */
  ctxSpeakerChars?: number | null;
  /** 同场其他可见角色数量上限（null = 沿用程序默认） */
  ctxOtherRoleCount?: number | null;
  /** [其他角色关键信息] 条数上限（null = 沿用程序默认 8） */
  ctxOtherRoleKeyInfoCount?: number | null;
  /** 世界书注入预算（null = 沿用程序默认） */
  ctxWorldBookBudget?: number | null;
  /** 角色记忆召回预算档位（null = 沿用原有路由档位；off 仍会在会话开关打开时召回最小档） */
  speakerRecallBudget?: "off" | "onCompact" | "onStandard" | null;
  /** 接口超时秒数（null / 0 = 不限制） */
  speedTimeoutSeconds?: number | null;
  /** 失败重试次数（null = 沿用调用点原值） */
  speedMaxRetries?: number | null;
}

export interface PromptItem {
  id: number;
  code: string;
  name?: string | null;
  type?: string | null;
  parentCode?: string | null;
  defaultValue?: string | null;
  customValue?: string | null;
}

export type AppTab = "home" | "hall" | "create" | "history" | "my" | "settings" | "play";

export interface CreateStepState {
  current: 0 | 1;
}

export function createBasicRoleParameterCard(name: string, description = "", voice = ""): RoleParameterCard {
  return {
    name: name || "用户",
    raw_setting: description || "",
    gender: "",
    age: null,
    level: 1,
    level_desc: "初入此界",
    role_key_information: "",
    personality: "",
    appearance: "",
    voice: voice || "",
    skills: [],
    items: [],
    equipment: [],
    hp: 100,
    mp: 0,
    money: 0,
    other: [],
  };
}

export function createDefaultPlayerRole(): StoryRole {
  return {
    id: "player",
    roleType: "player",
    name: "用户",
    avatarPath: "",
    avatarBgPath: "",
    description: "用户在故事中的主视角角色",
    voice: "",
    voiceMode: "text",
    voicePresetId: "",
    voiceReferenceAudioPath: "",
    voiceReferenceAudioName: "",
    voiceReferenceText: "",
    voicePromptText: "",
    voiceMixVoices: [],
    voiceGeneratedDownloadUrl: "",
    sample: "",
    parameterCardJson: null,
  };
}

export function createDefaultNarratorRole(): StoryRole {
  return {
    id: "narrator",
    roleType: "narrator",
    name: "旁白",
    avatarPath: "",
    avatarBgPath: "",
    description: "负责环境推进、规则提示与节奏控制",
    voice: "混合（清朗温润）",
    voiceMode: "text",
    voicePresetId: "",
    voiceReferenceAudioPath: "",
    voiceReferenceAudioName: "",
    voiceReferenceText: "",
    voicePromptText: "",
    voiceMixVoices: [],
    voiceGeneratedDownloadUrl: "",
    sample: "",
    parameterCardJson: null,
  };
}

export function createEmptyVoiceBinding(label = "", mode = "text"): VoiceBindingDraft {
  return {
    label,
    presetId: "",
    mode,
    referenceAudioPath: "",
    referenceAudioName: "",
    referenceText: "",
    promptText: "",
    mixVoices: [],
  };
}

export function createEmptyChapter(sort = 1): ChapterItem {
  return {
    id: 0,
    title: "",
    content: "",
    sort,
    status: "draft",
    entryCondition: null,
    completionCondition: null,
    backgroundPath: "",
    openingRole: "旁白",
    openingText: "",
    bgmPath: "",
    bgmAutoPlay: true,
    showCompletionCondition: true,
    runtimeOutline: null,
  };
}
