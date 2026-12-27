import axios from "axios";
import type {
  ApiEnvelope,
  AiModelListMap,
  AiModelMapItem,
  AiTokenUsageLogItem,
  AiTokenUsageStatsItem,
  ApplyModelGroupResult,
  ChapterItem,
  ChapterJudgePanelState,
  DebugInitResult,
  DebugRevisitResult,
  DebugNarrativePlan,
  DebugOrchestrationResult,
  DebugStepResult,
  EventChainPanelState,
  GeneratedImageResult,
  ImportableRoleListResult,
  ImportWorldRoleResult,
  InitChapterResult,
  LocalAvatarMattingStatus,
  MessageItem,
  MemoryPanelState,
  ModelConfigItem,
  ModelConfigPayload,
  ModelGroupItem,
  OrchestrationPanelState,
  ProjectItem,
  PromptItem,
  RoleAvatarTaskResult,
  SeparatedRoleImageResult,
  SessionDetail,
  SessionNarrativeResult,
  SessionOrchestrationResult,
  StoryRuntimeConfig,
  StoryRuntimeSettings,
  StoryInitResult,
  StoryInfoResult,
  SessionItem,
  StoryRole,
  UploadedVoiceAudioResult,
  StreamLinesEvent,
  VoiceBindingDraft,
  VoiceModelConfig,
  VoicePresetItem,
  WorldItem,
  WorldBookEntry,
  WorldBookImportPayload,
  ProgressAlignReport,
  PluginListItem,
  PluginInstallResult,
} from "../types/toonflow";
import {WebDebugLogUtil} from "../utils/WebDebugLogUtil";

/**
 * ★ 插件资源 cache-busting 版本号（2026-11-15）
 * iframe src 是固定 URL → 浏览器缓存旧 game.html（后端虽发 no-store，iframe 导航仍可能复用）
 * → 插件改动后页面加载的还是旧代码。给 URL 加 v 参数强制重新拉取。
 * 取值 = 会话内递增的构建号（每次页面加载 +1，足够区分不同次部署；同一页面刷新后
 * 因为 iframe src 变化会重新拉取）。后端忽略未知 query 参数（已实测接受）。
 */
const assetVersionMap: Map<string, number> = new Map();
function pluginAssetVersion(pluginId: string, relPath: string): string {
  const key = `${pluginId}::${relPath}`;
  if (!assetVersionMap.has(key)) assetVersionMap.set(key, 1);
  const n = assetVersionMap.get(key)!;
  assetVersionMap.set(key, n + 1);
  return `${Date.now().toString(36)}${n}`;
}

/**
 * 编排层专用错误：当 /game/orchestration 返回 HTTP 500 时，
 * 后端会把 orchestrationError 信息放在响应体里，前端据此抛出带类型的编排错误。
 */
export class OrchestrationApiError extends Error {
  constructor(
    message: string,
    public readonly orchestrationError: string,
  ) {
    super(message);
    this.name = "OrchestrationApiError";
  }
}

type RequestConfig = {
  baseUrl: string;
  token: string;
};

function normalizeBaseUrl(input: string): string {
  return String(input || "").trim().replace(/\/+$/, "");
}

function normalizeToken(input: string): string {
  const token = String(input || "").trim();
  if (!token) return "";
  return token.startsWith("Bearer ") ? token : `Bearer ${token}`;
}

export class ToonflowApi {
  constructor(private getConfig: () => RequestConfig) {}

  private requestErrorMessage(err: unknown): string {
    if (axios.isAxiosError(err)) {
      const responseData = err.response?.data as Record<string, any> | undefined;
      const message = String(responseData?.message || responseData?.error || "").trim();
      if (message) return message;
    }
    return err instanceof Error ? err.message : "请求失败";
  }

  private headers() {
    const { token } = this.getConfig();
    const auth = normalizeToken(token);
    return auth ? { Authorization: auth } : {};
  }

  private url(path: string): string {
    const { baseUrl } = this.getConfig();
    return `${normalizeBaseUrl(baseUrl)}${path.startsWith("/") ? "" : "/"}${path}`;
  }

  private async post<T>(path: string, body?: unknown): Promise<T> {
    try {
      const response = await axios.post<ApiEnvelope<T>>(this.url(path), body ?? {}, {
        headers: this.headers(),
      });
      const envelope = response.data;
      if (typeof envelope?.code !== "number" || envelope.code !== 200) {
        throw new Error(envelope?.message || "请求失败");
      }
      return envelope.data;
    } catch (err) {
      const axiosErr = err as { response?: { status?: number; data?: unknown } };
      // ★ 编排失败：后端返回 HTTP 500 时，错误信息在响应体 envelope.message 里，
      //   前端需要识别它并抛 OrchestrationApiError，让上层走编排错误专用重试分支。
      if (axiosErr.response?.status === 500) {
        const data = axiosErr.response.data as ApiEnvelope<unknown> | undefined;
        const errMsg = data?.message || "编排失败";
        const orchErr = String(errMsg).includes("orchestration_failed")
          ? "orchestration_failed"
          : String(errMsg);
        throw new OrchestrationApiError(errMsg, orchErr);
      }
      throw new Error(this.requestErrorMessage(err));
    }
  }

  /**
   * 兼容旧接口直接返回裸对象的 POST 请求。
   * 当前主要给章节调试回溯使用，避免后端仍返回 `{ state, messages }`
   * 这种旧格式时，被统一信封校验误判为“请求失败”。
   */
  private async postAcceptEnvelopeOrRaw<T>(path: string, body?: unknown): Promise<T> {
    try {
      const response = await axios.post<ApiEnvelope<T> | T>(this.url(path), body ?? {}, {
        headers: this.headers(),
      });
      const payload = response.data as ApiEnvelope<T> | T;
      if (typeof (payload as ApiEnvelope<T>)?.code === "number") {
        const envelope = payload as ApiEnvelope<T>;
        if (envelope.code !== 200) {
          throw new Error(envelope.message || "请求失败");
        }
        return envelope.data;
      }
      return payload as T;
    } catch (err) {
      throw new Error(this.requestErrorMessage(err));
    }
  }

  /**
   * 公开的 POST 方法，供组件直接调用任意接口
   */
  async postPublic<T>(path: string, body?: unknown): Promise<T> {
    return this.post<T>(path, body);
  }

  private async get<T>(path: string): Promise<T> {
    try {
      const response = await axios.get<ApiEnvelope<T>>(this.url(path), {
        headers: this.headers(),
      });
      const envelope = response.data;
      if (typeof envelope?.code !== "number" || envelope.code !== 200) {
        throw new Error(envelope?.message || "请求失败");
      }
      return envelope.data;
    } catch (err) {
      throw new Error(this.requestErrorMessage(err));
    }
  }

  login(username: string, password: string) {
    return this.post<{ token: string; name: string; id: number }>("/other/login", { username, password });
  }

  register(username: string, password: string) {
    return this.post<{ token: string; name: string; id: number }>("/other/register", { username, password });
  }

  getUser() {
    return this.get<Record<string, unknown>>("/user/getUser");
  }

  saveUser(payload: Record<string, unknown>) {
    return this.post<string>("/user/saveUser", payload);
  }

  changePassword(oldPassword: string, newPassword: string) {
    return this.post<{ message: string }>("/user/changePassword", { oldPassword, newPassword });
  }

  getProjects() {
    return this.post<ProjectItem[]>("/project/getProject", {});
  }

  getWorld(projectId?: number) {
    return this.post<WorldItem | null>("/game/getWorld", {
      projectId: projectId || undefined,
      autoCreate: false,
    });
  }

  getWorldById(worldId: number) {
    return this.post<WorldItem | null>("/game/getWorld", { worldId });
  }

  listWorlds(projectId?: number, includePublicPublished = false) {
    return this.post<WorldItem[]>("/game/listWorlds", {
      projectId: projectId || undefined,
      includePublicPublished: includePublicPublished || undefined,
    });
  }

  saveWorld(payload: Record<string, unknown>) {
    return this.post<WorldItem>("/game/saveWorld", payload);
  }

  /** 列出某世界的全部世界书条目 */
  listWorldBook(worldId: number) {
    return this.post<{ entries: WorldBookEntry[] }>("/game/listWorldBook", { worldId });
  }

  /** 新建或更新世界书条目（entry.id 有值则更新，无值则新建） */
  saveWorldBookEntry(worldId: number, entry: Partial<WorldBookEntry>) {
    return this.post<{ entry: WorldBookEntry }>("/game/saveWorldBookEntry", { worldId, entry });
  }

  /** 删除世界书条目 */
  deleteWorldBookEntry(id: number) {
    return this.post<{ id: number }>("/game/deleteWorldBookEntry", { id });
  }

  /** 批量导入世界书条目（默认 replace 模式覆盖旧条目） */
  importWorldBook(payload: WorldBookImportPayload) {
    return this.post<{ imported: number; deleted: number; mode: string }>("/game/importWorldBook", payload);
  }

  /**
   * 复制一个现有故事为全新的草稿副本。
   * 后端会连同封面、章节资源一起复制，返回的新世界与原故事完全独立。
   */
  copyWorld(worldId: number) {
    return this.post<WorldItem>("/game/copyWorld", { worldId });
  }

  /**
   * 查询“其他故事角色”分页列表。
   * 创建页导入角色时只需要服务端过滤和排序好的 NPC 列表。
   */
  listImportableRoles(payload: {
    excludeWorldId?: number;
    worldName?: string;
    roleName?: string;
    page?: number;
    pageSize?: number;
  }) {
    return this.post<ImportableRoleListResult>("/game/listImportableRoles", payload);
  }

  /**
   * 从其他故事导入一个独立角色副本。
   * 后端会复制角色资源文件并返回新的角色对象。
   */
  importWorldRole(sourceWorldId: number, roleId: string) {
    return this.post<ImportWorldRoleResult>("/game/importWorldRole", { sourceWorldId, roleId });
  }

  deleteWorld(worldId: number) {
    return this.post<boolean>("/game/deleteWorld", { worldId });
  }

  getChapter(worldId: number) {
    return this.post<ChapterItem[]>("/game/getChapter", { worldId });
  }

  saveChapter(payload: Record<string, unknown>) {
    return this.post<ChapterItem>("/game/saveChapter", payload);
  }

  /**
   * 删除一个已保存章节。
   * 后端会校验当前账号是否拥有该故事，并清理章节关联的调试会话。
   */
  deleteChapter(chapterId: number) {
    return this.post<boolean>("/game/deleteChapter", { chapterId });
  }

  previewRuntimeOutline(payload: Record<string, unknown>) {
    return this.post<Record<string, unknown>>("/game/previewRuntimeOutline", payload);
  }

  startSession(payload: Record<string, unknown>) {
    return this.post<{ sessionId: string }>("/game/startSession", payload);
  }

  listSession(projectId?: number, worldId?: number) {
    return this.post<SessionItem[]>("/game/listSession", {
      projectId: projectId || undefined,
      worldId: worldId || undefined,
      limit: 60,
    });
  }

  getSession(sessionId: string) {
    return this.post<SessionDetail>("/game/getSession", {
      sessionId,
      messageLimit: 20,
    });
  }

  /**
   * 仅获取会话元数据（state + world minimal + chapter），不拉 messages。
   * 用于 refreshCurrentSession 等不需要历史消息的场景。
   */
  getSessionMeta(sessionId: string) {
    return this.post<SessionDetail>("/game/getSessionMeta", {
      sessionId,
    });
  }

  /**
   * 流式打开会话：先收 meta（前端立即渲染骨架），再逐条收 message 追加到列表。
   * 比 getSession 一次性返回快很多——meta 通常 <1s 到达，messages 边收边显示。
   */
  async openSessionStream(
    sessionId: string,
    handlers: {
      onMeta?: (meta: SessionDetail) => void | Promise<void>;
      onMessage?: (msg: MessageItem) => void | Promise<void>;
      onDone?: (summary: { total: number; minId: number; hasMore: boolean }) => void | Promise<void>;
    },
    options?: { messageLimit?: number; beforeMessageId?: number },
  ): Promise<void> {
    const controller = new AbortController();
    let idleTimer = 0;
    let timedOut = false;
    const resetIdleTimer = () => {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
      idleTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 30000);
    };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/x-ndjson",
    };
    const authHeaders = this.headers();
    if (authHeaders.Authorization) {
      headers.Authorization = authHeaders.Authorization;
    }
    try {
      const response = await fetch(this.url("/game/getSession"), {
        method: "POST",
        headers,
        body: JSON.stringify({
          sessionId,
          messageLimit: options?.messageLimit ?? 30,
          // 首次加载时用 messageLimit 截断；加载更多历史时传 beforeMessageId 向前翻页
          beforeMessageId: options?.beforeMessageId ?? undefined,
        }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        let message = `HTTP ${response.status}`;
        try {
          message = (await response.text()) || message;
        } catch {
          // noop
        }
        throw new Error(message);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      resetIdleTimer();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const text = line.trim();
          if (!text) continue;
          const event = JSON.parse(text) as { type: string; data: any };
          if (event.type === "meta" && handlers.onMeta) {
            await handlers.onMeta(event.data as SessionDetail);
          } else if (event.type === "message" && handlers.onMessage) {
            await handlers.onMessage(event.data as MessageItem);
          } else if (event.type === "done" && handlers.onDone) {
            await handlers.onDone(event.data as { total: number; minId: number; hasMore: boolean });
          } else if (event.type === "error") {
            throw new Error(String(event.data?.message || "流式加载失败"));
          }
        }
      }
      const tail = buffer.trim();
      if (tail) {
        const event = JSON.parse(tail) as { type: string; data: any };
        if (event.type === "meta" && handlers.onMeta) {
          await handlers.onMeta(event.data as SessionDetail);
        } else if (event.type === "message" && handlers.onMessage) {
          await handlers.onMessage(event.data as MessageItem);
        } else if (event.type === "done" && handlers.onDone) {
          await handlers.onDone(event.data as { total: number; minId: number; hasMore: boolean });
        }
      }
    } catch (error) {
      if (timedOut) {
        throw new Error("打开会话流空闲超时");
      }
      throw error;
    } finally {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
    }
  }

  /** 轻量读 worldClock + 模式 */
  getWorldClock(sessionId: string) {
    return this.post<{
      timeMode: "tick" | "narrative" | "realtime";
      weatherMode: "slot" | "narrative" | "manual";
      worldClock: { tick: number; timeOfDay: string; weather: string };
      serverTime: number;
      isFreeMode: boolean;
    }>("/game/getWorldClock", { sessionId });
  }

  /** 更新模式 */
  updateWorldClockMode(payload: {
    sessionId: string;
    timeMode?: "tick" | "narrative" | "realtime" | "manual";
    weatherMode?: "slot" | "narrative" | "manual";
    /** manual 模式下前端直接写 worldClock */
    worldClock?: { tick: number; timeOfDay: string; weather: string };
  }) {
    return this.post<{
      timeMode: "tick" | "narrative" | "realtime" | "manual";
      weatherMode: "slot" | "narrative" | "manual";
      worldClock: { tick: number; timeOfDay: string; weather: string };
      serverTime: number;
    }>("/game/updateWorldClockMode", payload);
  }

  /**
   * 会话级「深度回忆」开关：开启后角色发言会翻查更早的角色专属记忆。
   * 只影响"查多深"（配额/候选上限），不影响说话人与提示词结构。
   */
  updateSpeakerRecallMode(payload: { sessionId: string; enabled: boolean }) {
    return this.post<{ enabled: boolean; updatedAt: number }>(
      "/game/updateSpeakerRecallMode",
      payload,
    );
  }

  deleteSession(sessionId: string) {    return this.post<boolean>("/game/deleteSession", {
      sessionId,
    });
  }

  // 重玩会话：后端重新生成角色卡等动态数据并删档，返回 worldId 供前端走开局链路
  replaySession(sessionId: string) {
    return this.post<{ worldId: number }>("/game/replaySession", {
      sessionId,
    });
  }

  deleteMessage(sessionId: string, messageId: number) {
    return this.post<boolean>("/game/deleteMessage", {
      sessionId,
      messageId,
    });
  }

  revisitMessage(sessionId: string, messageId: number) {
    return this.post<{
      success: boolean;
      isMiniGameMode?: boolean;
      miniGameType?: string | null;
      revisitedRoleType?: string;
      revisitedContent?: string;
    }>("/game/revisitMessage", {
      sessionId,
      messageId,
    });
  }

  getMessages(sessionId: string) {
    return this.post<MessageItem[]>("/game/getMessage", {
      sessionId,
      limit: 120,
    });
  }

  addMessage(payload: Record<string, unknown>) {
    return this.post<SessionNarrativeResult>("/game/addMessage", payload);
  }

  /**
   * 商城小游戏轻量查询：不落消息、不触发 streamlines，直接调 AI 返回 narration + categories + items
   * 用作面板里"换一批" / 点类别 / 点"查看 XX 多少钱" 等即时刷新
   */
  miniGameShopQuery(payload: { sessionId: string; input: string }) {
    return this.post<{
      action: string;
      categories: Array<{ key: string; label: string; sampleItems?: string[] }>;
      items: Array<{ category: string; name: string; price: number; desc?: string }>;
      narration: string;
    }>("/game/miniGameShopQuery", payload);
  }

  /**
   * 商城小游戏轻量购买：面板"购买"按钮触发
   * 不落消息、不触发 streamlines，直接调 AI 返回 confirm_purchase 确认语
   */
  miniGameShopPurchase(payload: {
    sessionId: string;
    itemName: string;
    itemCategory?: string;
    expectedPrice?: number;
  }) {
    return this.post<{
      action: string;
      categories: Array<{ key: string; label: string; sampleItems?: string[] }>;
      items: Array<{ category: string; name: string; price: number; desc?: string }>;
      narration: string;
    }>("/game/miniGameShopPurchase", payload);
  }

  /**
   * 背包小游戏轻量操作：卖出 / 整理
   * 不落消息、不触发 streamlines，直接修改 session 物品栏
   */
  miniGameInventoryAction(payload:
    | { sessionId: string; action: { type: "sell"; itemName: string; quantity: number } }
    | { sessionId: string; action: { type: "consolidate" } }
  ) {
    return this.post<{
      items: string[];
      money: number;
      sellPrice?: number;
      narration: string;
    }>("/game/miniGameInventoryAction", payload);
  }

  orchestrateSession(sessionId: string, options: { interruptSpeech?: boolean } = {}) {
     WebDebugLogUtil.log("[prefetchOrchestration] orchestrateSession");
    // ★ interruptSpeech：插嘴标记。前端插嘴状态随编排请求携带，该轮编排强制安排用户发言
    return this.post<SessionOrchestrationResult>("/game/orchestration", {
      sessionId,
      interruptSpeech: options.interruptSpeech === true,
    });
  }

  /**
   * 小游戏编排专用接口，返回完整的 plan（含 eventType、presetContent 等）。
   * 流程：编排 → streamlines → 语音预热 → 语音播放，每条消息串行处理。
   */
  orchestrateMinigameSession(sessionId: string) {
    WebDebugLogUtil.log("[prefetchOrchestration] orchestrateMinigameSession");
    return this.post<SessionOrchestrationResult>("/game/orchestration/minigame", { sessionId });
  }

  /**
   * 显式初始化正式会话的下一章节运行态。
   */
  initChapter(sessionId: string, chapterId?: number | null) {
    return this.post<InitChapterResult>("/game/initchapter", {
      sessionId,
      chapterId: chapterId || undefined,
    });
  }

  commitNarrativeTurn(payload: Record<string, unknown>) {
    return this.post<SessionNarrativeResult>("/game/commitNarrativeTurn", payload);
  }

  /**
   * 玩家行动提示器：每次点击 play-tip-fab 都调用一次，返回 3 条第一人称行动提示。
   * 失败时后端兜底返回固定文案，前端永远拿得到非空数组。
   */
  getPlayTips(sessionId: string) {
    return this.post<{ tips: string[]; source: "ai" | "fallback"; latencyMs: number }>(
      "/game/getPlayTips",
      { sessionId },
    );
  }

  /**
   * 玩家行动提示器（流式）。
   *
   * 用途：
   * - 后端 /game/getPlayTips 已改成 NDJSON 流：模型边生成边推 tip 事件；
   * - 这里消费 tip 事件，让 UI 一条一条出现提示，不用等 3 条全部生成完；
   * - done 事件里的 tips 是权威结果，会覆盖前面收到的增量 tip。
   */
  async streamPlayTips(
    sessionId: string,
    onEvent: (event: StreamLinesEvent) => void | Promise<void>,
  ): Promise<void> {
    const controller = new AbortController();
    let idleTimer = 0;
    let timedOut = false;
    const resetIdleTimer = () => {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
      idleTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 23000);
    };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const authHeaders = this.headers();
    if (authHeaders.Authorization) {
      headers.Authorization = authHeaders.Authorization;
    }
    try {
      const response = await fetch(this.url("/game/getPlayTips"), {
        method: "POST",
        headers,
        body: JSON.stringify({ sessionId }),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        let message = `HTTP ${response.status}`;
        try {
          message = (await response.text()) || message;
        } catch {
          // noop
        }
        throw new Error(message);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      resetIdleTimer();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const text = line.trim();
          if (!text) continue;
          const event = JSON.parse(text) as StreamLinesEvent;
          await onEvent(event);
        }
      }
      const tail = buffer.trim();
      if (tail) {
        const event = JSON.parse(tail) as StreamLinesEvent;
        await onEvent(event);
      }
    } catch (error) {
      if (timedOut) {
        throw new Error("提示流空闲超时");
      }
      throw error;
    } finally {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
    }
  }

  /** 方向2：AI 智能对齐（phase 语义匹配 + 重生成 eventSummary） */
  alignSession(sessionId: string) {
    return this.post<{
      ok: boolean;
      report: ProgressAlignReport | null;
      source: "ai" | "deterministic" | "noop";
      message: string;
    }>("/game/alignSession", { sessionId });
  }

  /**
   * 获取编排选项（剧情/任务编排选项生成器）
   * refresh=true 表示"换一换"，温度略高避免重复
   */
  getOrchestrateOptions(sessionId: string, refresh: boolean) {
    return this.post<{ options: Array<{ role: string; motive: string }>; source: "ai" | "fallback" }>(
      "/game/getOrchestrateOptions",
      { sessionId, refresh },
    );
  }

  /**
   * 应用编排选项：直接把 { role, motive } 透传给角色发言器，跳过编排师
   */
  applyOrchestrateOption(sessionId: string, option: { role: string; motive: string }) {
    return this.post<SessionNarrativeResult>(
      "/game/applyOrchestrateOption",
      { sessionId, role: option.role, motive: option.motive },
    );
  }

  continueSession(sessionId: string) {
    return this.post<SessionNarrativeResult>("/game/continueSession", { sessionId });
  }

  debugStep(payload: Record<string, unknown>) {
    return this.post<DebugStepResult>("/game/debugStep", payload);
  }

  introduceDebug(payload: Record<string, unknown>) {
    return this.post<DebugOrchestrationResult>("/game/introduction", payload);
  }

  orchestrateDebug(payload: Record<string, unknown>) {
    WebDebugLogUtil.log("[prefetchOrchestration] orchestrateDebug");
    return this.post<DebugOrchestrationResult>("/game/orchestration", payload);
  }

  initDebug(payload: Record<string, unknown>) {
    return this.post<DebugInitResult>("/game/initDebug", payload);
  }

  debugRevisitMessage(debugRuntimeKey: string, messageCount: number) {
    return this.postAcceptEnvelopeOrRaw<DebugRevisitResult>("/game/debugRuntimeShared/revisit", {
      debugRuntimeKey,
      messageCount,
    });
  }

  /**
   * 统一的游玩模式初始化接口
   * 合并了 startSession + orchestration 两个接口，减少前端请求次数
   */
  initStory(payload: Record<string, unknown>) {
    return this.post<StoryInitResult>("/game/initStory", payload);
  }

  /**
   * 正式游玩开场白独立请求，避免把开场白计划继续塞回 initStory。
   */
  introduceStory(sessionId: string) {
    return this.post<SessionOrchestrationResult>("/game/introduction", { sessionId });
  }

  /**
   * 开场白专用流接口。
   *
   * 用途：
   * - opening 是章节写死文案，不能再走普通 streamlines 的 speaker 改写链；
   * - 这里直接消费后端 `/game/streamlines/introduction` 返回的 preset 分片事件。
   */
  async streamIntroductionLines(
    payload: Record<string, unknown>,
    onEvent: (event: StreamLinesEvent) => void | Promise<void>,
  ): Promise<void> {
    const controller = new AbortController();
    let idleTimer = 0;
    let timedOut = false;
    const resetIdleTimer = () => {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
      idleTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 15000);
    };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const authHeaders = this.headers();
    if (authHeaders.Authorization) {
      headers.Authorization = authHeaders.Authorization;
    }
    try {
      const response = await fetch(this.url("/game/streamlines/introduction"), {
        method: "POST",
        headers,
        body: JSON.stringify(payload || {}),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        let message = `HTTP ${response.status}`;
        try {
          message = (await response.text()) || message;
        } catch {
          // noop
        }
        throw new Error(message);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      resetIdleTimer();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const text = line.trim();
          if (!text) continue;
          const event = JSON.parse(text) as StreamLinesEvent;
          await onEvent(event);
        }
      }
      const tail = buffer.trim();
      if (tail) {
        const event = JSON.parse(tail) as StreamLinesEvent;
        await onEvent(event);
      }
    } catch (error) {
      if (timedOut) {
        throw new Error("开场白流空闲超时");
      }
      throw error;
    } finally {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
    }
  }

  /**
   * 统一读取故事运行信息。
   *
   * 用途：
   * - 正式会话和章节调试都通过它拿故事设定、当前章节事件和调试锚点；
   * - 避免继续从 orchestration/streamlines 里读取大杂烩状态。
   */
  storyInfo(payload: Record<string, unknown>) {
    return this.post<StoryInfoResult>("/game/storyInfo", payload);
  }

  /**
   * ★ 事件链 v2：读取事件进度快照（只读，不触发 AI）。
   *
   * 用途：
   * - 前端「事件」tab 展开后显示 5 行事件链（当前事件为倒数第 3 条）；
   * - 后端只从 state 推导结果，事件判定本身仍由主链触发，不会重复消耗 AI。
   */
  storyEventProgress(sessionId: string) {
    return this.post<EventChainPanelState & { generatedAt: number }>(
      "/game/storyEventProgress",
      { sessionId },
    );
  }

  /**
   * ★ 事件链 v2：读取章节判定快照（只读，不触发 AI）。
   *
   * 用途：
   * - 前端「章节」tab 显示已发生的事实 + 失败/成功/缓和三种预测；
   * - 章节判定本身仍由主链的并发仲裁触发，本接口只暴露已算好的结论。
   */
  storyChapter(sessionId: string) {
    return this.post<ChapterJudgePanelState & { sessionStatus?: string; generatedAt: number }>(
      "/game/storyChapter",
      { sessionId },
    );
  }

  /**
   * ★ 事件链 v2：读取记忆快照（只读，不触发 AI）。
   *
   * 用途：
   * - 前端「记忆」tab 显示记忆摘要、事实与整理进度；
   * - pending 标记用于提示"这一轮记忆还在后台整理中"。
   */
  storyMemory(sessionId: string) {
    return this.post<MemoryPanelState & { generatedAt: number }>(
      "/game/storyMemory",
      { sessionId },
    );
  }

  async streamDebugLines(
    payload: Record<string, unknown>,
    onEvent: (event: StreamLinesEvent) => void | Promise<void>,
  ): Promise<void> {
    const controller = new AbortController();
    let idleTimer = 0;
    let timedOut = false;
    const resetIdleTimer = () => {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
      idleTimer = window.setTimeout(() => {
        timedOut = true;
        controller.abort();
      }, 23000);
    };
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
    };
    const authHeaders = this.headers();
    if (authHeaders.Authorization) {
      headers.Authorization = authHeaders.Authorization;
    }
    try {
      const response = await fetch(this.url("/game/streamlines"), {
        method: "POST",
        headers,
        body: JSON.stringify(payload || {}),
        signal: controller.signal,
      });
      if (!response.ok || !response.body) {
        let message = `HTTP ${response.status}`;
        try {
          message = (await response.text()) || message;
        } catch {
          // noop
        }
        throw new Error(message);
      }
      const reader = response.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";
      resetIdleTimer();
      while (true) {
        const { value, done } = await reader.read();
        if (done) break;
        resetIdleTimer();
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() || "";
        for (const line of lines) {
          const text = line.trim();
          if (!text) continue;
          const event = JSON.parse(text) as StreamLinesEvent;
          await onEvent(event);
        }
      }
      const tail = buffer.trim();
      if (tail) {
        const event = JSON.parse(tail) as StreamLinesEvent;
        await onEvent(event);
      }
    } catch (error) {
      if (timedOut) {
         WebDebugLogUtil.log("[aiGame][streamDebugLines]", { error });
        throw new Error("调试台词流空闲超时");
      }
      throw error;
    } finally {
      if (idleTimer) {
        window.clearTimeout(idleTimer);
      }
    }
  }

  generateImage(payload: Record<string, unknown>) {
    return this.post<GeneratedImageResult>("/game/generateImage", payload);
  }

  uploadImage(payload: Record<string, unknown>) {
    return this.post<GeneratedImageResult>("/game/uploadImage", payload);
  }

  convertAvatarVideoToGif(payload: Record<string, unknown>) {
    return this.post<RoleAvatarTaskResult>("/game/convertAvatarVideoToGif", payload);
  }

  getAvatarVideoToGifTask(taskId: number) {
    return this.post<RoleAvatarTaskResult>("/game/convertAvatarVideoToGif/status", { taskId });
  }

  separateRoleAvatar(payload: Record<string, unknown>) {
    return this.post<SeparatedRoleImageResult>("/game/separateRoleAvatar", payload);
  }

  startSeparateRoleAvatarTask(payload: Record<string, unknown>) {
    return this.post<RoleAvatarTaskResult>("/game/separateRoleAvatar", payload);
  }

  getSeparateRoleAvatarTask(taskId: number) {
    return this.post<RoleAvatarTaskResult>("/game/separateRoleAvatar/status", { taskId });
  }

  getLocalAvatarMattingStatus(payload: {
    manufacturer?: string;
    model?: string;
  }) {
    return this.post<LocalAvatarMattingStatus>("/setting/localAvatarMatting/status", payload);
  }

  installLocalAvatarMatting(payload: {
    manufacturer?: string;
    model?: string;
  }) {
    return this.post<LocalAvatarMattingStatus>("/setting/localAvatarMatting/install", payload);
  }

  getVoiceModels() {
    return this.post<VoiceModelConfig[]>("/setting/getVoiceModelList", {});
  }

  getModelConfigs() {
    return this.post<ModelConfigItem[]>("/setting/getSetting", {});
  }

  addModelConfig(payload: ModelConfigPayload) {
    return this.post<string>("/setting/addModel", payload);
  }

  updateModelConfig(payload: ModelConfigPayload) {
    return this.post<string>("/setting/updateModel", payload);
  }

  deleteModelConfig(id: number) {
    return this.post<string>("/setting/delModel", { id });
  }

  getAiModelMap() {
    return this.post<AiModelMapItem[]>("/setting/getAiModelMap", {});
  }

  getAiModelList(type: "text" | "image" | "video" | "voice") {
    return this.post<AiModelListMap>("/setting/getAiModelList", { type });
  }

  getAiTokenUsageLog(payload: Record<string, unknown>) {
    return this.post<AiTokenUsageLogItem[]>("/setting/getAiTokenUsageLog", payload);
  }

  getAiTokenUsageStats(payload: Record<string, unknown>) {
    return this.post<AiTokenUsageStatsItem[]>("/setting/getAiTokenUsageStats", payload);
  }

  bindModelConfig(id: number, configId: number) {
    return this.post<string>("/setting/configurationModel", { id, configId });
  }

  saveStoryRuntimeConfig(payload: StoryRuntimeConfig) {
    return this.post<StoryRuntimeConfig>("/setting/saveStoryRuntimeConfig", payload);
  }

  /**
   * 读取故事运行时配置（提示词配置页「模型调整」标签页）。
   *
   * 返回里的 AI 提示参数为 null 表示"跟随模型配置 / 程序默认值"。
   */
  getStoryRuntimeSettings() {
    return this.post<StoryRuntimeSettings>("/setting/getStoryRuntimeSettings", {});
  }

  // ===== 模型组：保存/切换全部模型配置 =====

  // 获取模型组列表
  getModelGroups() {
    return this.post<ModelGroupItem[]>("/setting/getModelGroups", {});
  }

  // 保存模型组（无 id=新建；有 id=覆盖保存当前全部模型配置到该组）
  saveModelGroup(payload: { id?: number; name: string; remark?: string }) {
    return this.post<{ groupId: number }>("/setting/saveModelGroup", payload);
  }

  // 仅更新模型组的名称/备注（不重新快照）
  updateModelGroupInfo(payload: { id: number; name: string; remark?: string }) {
    return this.post<{ groupId: number }>("/setting/updateModelGroupInfo", payload);
  }

  // 应用模型组：把组快照整体覆写到当前模型配置
  applyModelGroup(id: number) {
    return this.post<ApplyModelGroupResult>("/setting/applyModelGroup", { id });
  }

  // 删除模型组
  deleteModelGroup(id: number) {
    return this.post<string>("/setting/delModelGroup", { id });
  }

  getPrompts() {
    return this.get<PromptItem[]>("/prompt/getPrompts");
  }

  updatePrompt(id: number, code: string, customValue: string) {
    return this.post<{ message: string }>("/prompt/updatePrompt", { id, code, customValue });
  }

  async getVoicePresets(configId?: number): Promise<VoicePresetItem[]> {
    const data = await this.post<any>("/voice/getVoices", {
      configId: configId || undefined,
    });
    const rawList = Array.isArray(data) ? data : Array.isArray(data?.voices) ? data.voices : [];
    return rawList
      .map((item: any) => {
        if (!item) return null;
        if (typeof item === "string") {
          const voiceId = item.trim();
          return voiceId ? { voiceId, name: voiceId } satisfies VoicePresetItem : null;
        }
        const voiceId = String(item.voice_id || item.voiceId || item.id || item.key || "").trim();
        if (!voiceId) return null;
        const name = String(item.name || item.label || item.voice_name || voiceId).trim() || voiceId;
        const provider = String(item.provider || item.provider_id || "").trim();
        const modes = Array.isArray(item.modes) ? item.modes.map((mode: any) => String(mode || "").trim()).filter(Boolean) : [];
        const description = String(item.description || item.desc || "").trim();
        return { voiceId, name, provider, modes, description } satisfies VoicePresetItem;
      })
      .filter((item: VoicePresetItem | null): item is VoicePresetItem => !!item);
  }

  uploadVoiceAudio(projectId: number | undefined, base64Data: string, fileName: string) {
    return this.post<UploadedVoiceAudioResult>("/voice/uploadAudio", {
      projectId: projectId || undefined,
      base64Data,
      fileName,
    });
  }

  previewVoice(payload: Record<string, unknown>) {
    return this.post<{ audioUrl: string; data: unknown }>("/voice/preview", payload);
  }

  /**
   * 流式语音合成：拿到原始 fetch Response，由调用方逐块读 PCM
   *
   * 用途：语音模型「调用模式=流式」时，前端边收边播（首包即出声）。
   * 与非流式的 previewVoice 不同，这里不解析信封：
   * - 200：响应体是裸 PCM16LE（采样率见响应头 X-Audio-Sample-Rate）
   * - 非 200：后端返回 JSON 错误（如"该模型暂不支持真正的流式输出"），
   *   这里抛错让播放链路自动回落非流式通道
   */
  async previewVoiceStream(payload: Record<string, unknown>, signal?: AbortSignal): Promise<Response> {
    const { token } = this.getConfig();
    const auth = normalizeToken(token);
    const response = await fetch(this.url("/voice/preview/previewStream"), {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...(auth ? { Authorization: auth } : {}),
      },
      body: JSON.stringify(payload ?? {}),
      signal,
    });
    if (!response.ok) {
      let message = `流式语音合成失败（HTTP ${response.status}）`;
      try {
        const data = (await response.json()) as { message?: string };
        if (data?.message) message = String(data.message);
      } catch {
        // 错误体不是 JSON 时保留默认文案
      }
      throw new Error(message);
    }
    return response;
  }

  generateVoiceBinding(payload: Record<string, unknown>) {
    return this.post<{
      audioPath: string;
      audioName: string;
      audioUrl: string;
      referenceText: string;
      customVoiceId?: string;
      customVoiceMode?: string;
      requestModel?: string;
      targetModel?: string;
    }>("/voice/generateBindingVoice", payload);
  }

  streamVoice(payload: Record<string, unknown>) {
    return this.post<{ audioUrl: string; data: unknown }>("/game/streamvoice", payload);
  }

  transcribeVoice(payload: Record<string, unknown>) {
    return this.post<{ text: string; segments?: unknown[]; confidence?: number | null }>("/voice/transcribe", payload);
  }

  polishVoicePrompt(payload: {
    text: string;
    configId?: number | null;
    mode?: string;
    provider?: string;
  }) {
    return this.post<{ prompt: string }>("/voice/polishPrompt", {
      text: payload.text,
      configId: payload.configId || undefined,
      mode: payload.mode || undefined,
      provider: payload.provider || undefined,
    });
  }

  polishPrompt(prompt: string) {
    return this.post<{ prompt: string; text: string }>("/assets/polishPrompt", { prompt });
  }

  testTextModel(payload: { modelName: string; apiKey: string; baseURL?: string; manufacturer: string; reasoningEffort?: "none" | "minimal" | "low" | "medium" | "high" }) {
    return this.post<string>("/other/testAI", payload);
  }

  testImageModel(payload: { modelName?: string; apiKey: string; baseURL?: string; manufacturer: string }) {
    return this.post<string>("/other/testImage", payload);
  }

  /** 向量模型测试：返回一段人可读的测试报告（维度 / 耗时 / 相似度 / 判定） */
  testEmbeddingModel(payload: { model?: string; dim?: number }) {
    return this.post<string>("/other/testEmbedding", {
      model: payload.model || undefined,
      dim: payload.dim && payload.dim > 0 ? payload.dim : undefined,
    });
  }

  testVoiceDesignModel(payload: { modelName: string; apiKey: string; baseURL?: string; manufacturer: string }) {
    return this.post<string>("/other/testVoiceDesign", payload);
  }

  testVoiceSynthesisModel(configId: number) {
    return this.post<{ audioUrl: string; data: any }>("/voice/preview/preview_test", {
      configId,
    });
  }

  testVoiceCloneModel(payload: { modelName: string; apiKey: string; baseURL?: string; manufacturer: string }) {
    return this.post<string>("/other/testVoiceClone", payload);
  }

  describeImage(payload: { imageBase64: string; type?: "role" | "scene" }) {
    return this.post<{ description: string }>("/other/describeImage", payload);
  }

  /* ---------------------- 插件系统 ---------------------- */

  /** 已安装插件列表 */
  listPlugins() {
    return this.post<{ plugins: PluginListItem[] }>("/plugin/list", {});
  }

  /** 安装 / 覆盖升级插件（.tpg/zip 包，base64） */
  installPlugin(payload: { fileName?: string | null; base64Data: string }) {
    return this.post<PluginInstallResult>("/plugin/install", payload);
  }

  /** 卸载插件 */
  uninstallPlugin(pluginId: string) {
    return this.post<{ pluginId: string }>("/plugin/uninstall", { pluginId });
  }

  /** 启用 / 禁用插件 */
  setPluginEnabled(pluginId: string, enabled: boolean) {
    return this.post<{ pluginId: string; enabled: boolean; status: string }>("/plugin/setEnabled", { pluginId, enabled });
  }

  /** 插件内静态资源 URL（<script src> / iframe 用，带 token 的 GET） */
  pluginAssetUrl(pluginId: string, relPath: string): string {
    const { baseUrl, token } = this.getConfig();
    const base = String(baseUrl || "").replace(/\/+$/, "");
    const rawToken = String(token || "").replace(/^Bearer\s+/, "");
    // ★ 2026-11-15 cache-busting：iframe 的 src 是固定 URL，浏览器会缓存旧 game.html
    //   （后端已发 no-store，但 iframe 导航仍可能被复用）→ 插件改动后页面加载的还是旧代码，
    //   表现为「改了没生效」「新功能不出现」。加一个随会话变化的 v 参数强制重新拉取。
    const v = pluginAssetVersion(pluginId, relPath);
    return `${base}/plugin/getAsset?pluginId=${encodeURIComponent(pluginId)}&path=${encodeURIComponent(relPath)}&token=${encodeURIComponent(rawToken)}${v ? `&v=${v}` : ""}`;
  }

  /**
   * 插件实时推进：只更新 session 里的插件状态，不落对话、不走编排。
   * 实时类插件（2.5D 动作游戏）每帧调用；结算时才走 addMessage。
   * ★ O1（2026-11-01）：帧 tick 且状态无变化时 state 为 null（304 语义）——
   *   调用方须判空跳过状态合并（ScenePlay.handlePluginTick 已有 res.state 守卫）。
   */
  pluginTick(payload: {
    sessionId: string;
    pluginId: string;
    action?: string;
    params?: Record<string, unknown>;
  }) {
    return this.post<{
      state: Record<string, unknown> | null;
      actions: string[];
      response: string;
      code: number;
      message: string;
    }>("/plugin/tick", payload);
  }

  /**
   * 插件会话数据（t_plugin_session_data）读写：
   * op = get | set | list | remove；dataKey 维度：userId×sessionId×pluginId。
   * 前端 toonflowJsApi 的 pluginData 走这里（宿主代发，iframe 无 JWT）。
   */
  pluginData(payload: {
    sessionId: string;
    pluginId: string;
    op: "get" | "set" | "list" | "remove";
    dataKey?: string;
    value?: unknown;
  }) {
    return this.post<{
      dataKey: string;
      value: unknown;
      keys: string[];
    }>("/plugin/data", payload);
  }
}
