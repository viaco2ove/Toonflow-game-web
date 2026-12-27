/**
 * 语音生成播放模块
 *
 * 职责：
 * - 语音绑定生成 (ensureRuntimeCloneBinding)
 * - 语音 URL 解析 (resolveRuntimeVoiceUrl)
 * - 语音 Blob 获取 (fetchRuntimeVoiceBlob)
 * - 语音播放控制 (playRuntimeVoiceBlob, stopRuntimeVoicePlayback)
 * - 消息语音播放 (playMessageAudio, playMessageAudioWithBinding)
 * - 浏览器 Speech API 降级 (replayWithBrowserSpeech)
 *
 * 语音生成：
 * 文本完整生成(NDJSON流完) → 拆分句子 → 逐句串行TTS → 逐句播放语音
 * 当前台词，当前台词是否已完全生成，
 * 拆分句子arr ,每个拆分句的状态。逐句串行TTS。
 * 判断是否把台词最后一个拆分句 播放完毕！！！
 * 生成和播放过程中：。-》. -》。
 * 尾部圆点指示器	✅ 有（金黄色脉冲点 + loading 时圆点数切换）
 *
 * 重听：
 * pc web 右键台词 or 手机长按台词。 弹出的菜单里有给重听按钮
 *
 */
import { computed } from "vue";
import { useToonflowStore } from "../useToonflowStore";
import type { MessageItem, VoiceBindingDraft } from "../../types/toonflow";
import { WebDebugLogUtil } from "../../utils/WebDebugLogUtil";
import {
  sleep,
  messageUiKey,
  messageDisplayContent,
  sanitizeSpeechText,
  normalizePlayableSpeechText,
  speakableUnitCount,
  isDeterministicRuntimeVoiceError,
  estimatePlaybackTimeoutMs,
  splitSpeechSegments,
  setLimitedCacheValue,
} from "./textUtils";
import {
  resolveMessageVoiceBinding,
  narratorVoiceBinding,
  resolveFallbackVoiceBinding,
  runtimeVoiceBindingKey,
  runtimeVoicePreviewKey,
} from "./voiceBinding";
import {
  runtimeVoiceMessageKey,
  runtimeVoicePhase,
  clearRuntimeVoiceIndicator,
  setRuntimeVoiceIndicator,
} from "./state";
import { startSentencePlayback, finishSentencePlayback } from "./streamlinesSteamGen";

// ============== 常量 ==============
const RUNTIME_FAST_PREVIEW_FORMAT = "mp3";
const RUNTIME_FAST_PREVIEW_SAMPLE_RATE = 16000;

// ============== Store 延迟获取 ==============
function getStore() {
  return useToonflowStore();
}

// ============== 缓存变量 ==============
/** 运行时语音播放器实例 */
let runtimeVoicePlayer: HTMLAudioElement | null = null;
/** 运行时语音 Blob URL */
let runtimeVoiceObjectUrl = "";
/** 运行时语音播放 Promise resolve 函数 */
let runtimeVoiceResolve: ((played: boolean) => void) | null = null;
/** 运行时语音请求 ID（用于打断控制） */
let runtimeVoiceRequestId = 0;
/** 流式播放用的 Web Audio 上下文（复用一个，避免每次播放都新建） */
let runtimeVoiceAudioContext: AudioContext | null = null;
/** 流式播放的取流中断控制（用户打断/切句时终止上游） */
let runtimeVoiceStreamAbort: AbortController | null = null;
/** 流式播放已排入队列的音频节点（打断时需要全部 stop，否则会继续出声） */
let runtimeVoiceStreamNodes: AudioBufferSourceNode[] = [];
/** 运行时语音预览 URL 缓存 */
export const runtimeVoicePreviewCache = new Map<string, string>();
/** 运行时语音预览请求去重 */
export const runtimeVoicePreviewInflight = new Map<string, Promise<string>>();
/** 运行时语音 Blob 缓存 */
export const runtimeVoiceBlobCache = new Map<string, Blob>();
/** 运行时语音降级绑定缓存 */
export const runtimeVoiceFallbackBindingCache = new Map<string, VoiceBindingDraft>();
/** 运行时语音克隆绑定缓存 */
export const runtimeVoiceCloneBindingCache = new Map<string, VoiceBindingDraft>();
/** 运行时语音克隆请求去重 */
export const runtimeVoiceCloneInflight = new Map<string, Promise<VoiceBindingDraft>>();
/** 运行时语音预热缓存（防止重复预热） */
export const runtimeVoiceWarmCache = new Set<string>();

// ============== 计算属性 ==============
const currentWorld = computed(() => getStore().state.sessionDetail?.world || null);

// ============== 状态清理函数 ==============
export function clearVoiceCaches() {
  runtimeVoicePreviewCache.clear();
  runtimeVoicePreviewInflight.clear();
  runtimeVoiceBlobCache.clear();
  runtimeVoiceFallbackBindingCache.clear();
  runtimeVoiceWarmCache.clear();
}

// ============== 辅助函数 ==============
async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, label: string): Promise<T> {
  let timer = 0;
  const timeout = new Promise<T>((_, reject) => {
    timer = window.setTimeout(() => reject(new Error(label)), timeoutMs);
  });
  try {
    return await Promise.race([promise, timeout]);
  } finally {
    window.clearTimeout(timer);
  }
}

// ============== 语音绑定生成 ==============
/**
 * 调试和正式游玩统一优先使用 clone 通道。
 * 如果当前绑定还没有参考音频文件，就先按原模式生成一个稳定文件，再切回 clone。
 */
export async function ensureRuntimeCloneBinding(binding: VoiceBindingDraft): Promise<VoiceBindingDraft> {
  if (binding.mode === "clone" && binding.referenceAudioPath) {
    return binding;
  }
  if (binding.referenceAudioPath) {
    return {
      ...binding,
      mode: "clone",
    };
  }
  const cacheKey = runtimeVoiceBindingKey(binding);
  const cached = runtimeVoiceCloneBindingCache.get(cacheKey);
  if (cached) return cached;
  const inflight = runtimeVoiceCloneInflight.get(cacheKey);
  if (inflight) return inflight;
  const task = getStore().generateVoiceBinding(
    binding.configId,
    binding.mode,
    binding.presetId,
    binding.referenceAudioPath,
    binding.referenceText,
    binding.promptText,
    binding.mixVoices || [],
    { roleId: binding.roleId || "" },
  )
    .then((generated) => {
      if (!generated.audioPath) {
        throw new Error("未生成可复用的参考音频");
      }
      const cloneBinding: VoiceBindingDraft = {
        ...binding,
        mode: "clone",
        referenceAudioPath: generated.audioPath,
        referenceAudioName: generated.audioName || binding.referenceAudioName || "",
        referenceText: generated.referenceText || binding.referenceText || "",
      };
      setLimitedCacheValue(runtimeVoiceCloneBindingCache, cacheKey, cloneBinding);
      return cloneBinding;
    })
    .finally(() => {
      runtimeVoiceCloneInflight.delete(cacheKey);
    });
  runtimeVoiceCloneInflight.set(cacheKey, task);
  return task;
}

// ============== 语音 URL 解析 ==============
export async function resolveRuntimeVoiceUrl(binding: VoiceBindingDraft, text: string, source: "common" | "warmVoiceBinding" = "common"): Promise<string> {
  if (WebDebugLogUtil.isEnabled()) {
    WebDebugLogUtil.log("resolveRuntimeVoiceUrl");
  }

  const playableBinding = await ensureRuntimeCloneBinding(binding);
  const cacheKey = runtimeVoicePreviewKey(playableBinding, text);
  const cached = runtimeVoicePreviewCache.get(cacheKey);
  WebDebugLogUtil.log("resolveRuntimeVoiceUrl cached", cached);
  if (cached) return cached;
  const inflight = runtimeVoicePreviewInflight.get(cacheKey);
  WebDebugLogUtil.log("resolveRuntimeVoiceUrl inflight", inflight);
  if (inflight) return inflight;

  WebDebugLogUtil.log("[voice lifecycle] ⑥ 开始调用 streamVoice TTS API", {
    mode: playableBinding.mode,
    presetId: playableBinding.presetId,
    configId: playableBinding.configId,
    textLength: text.length,
    textPreview: text.slice(0, 60),
  });
  const task = withTimeout(
    getStore().streamVoice(
      playableBinding.configId,
      text,
      playableBinding.mode,
      playableBinding.presetId,
      playableBinding.referenceAudioPath,
      playableBinding.referenceText,
      playableBinding.promptText,
      playableBinding.mixVoices || [],
      {
        format: RUNTIME_FAST_PREVIEW_FORMAT,
        sampleRate: RUNTIME_FAST_PREVIEW_SAMPLE_RATE,
        roleId: playableBinding.roleId || "",
      },
    ),
    60000,
    "语音生成超时",
  )
    .then((audioUrl) => {
      WebDebugLogUtil.log("resolveRuntimeVoiceUrl", { audioUrl });
      if (!audioUrl) {
        throw new Error("未返回试听音频");
      }
      WebDebugLogUtil.log("resolveRuntimeVoiceUrl", { activeMiniGame: getStore().hasActiveMiniGameInCurrentSession() });
      // 判断 roleType 打 tag（只在小游戏模式中打印）
      if (getStore().hasActiveMiniGameInCurrentSession()) {
        const isNarratorVoice = !playableBinding.roleId || playableBinding.roleId === "narrator" || playableBinding.roleId === "旁白";
        const isEnemyVoice = playableBinding.roleId && (playableBinding.roleId.includes("enemy") || playableBinding.roleId.includes("敌方"));
        const voiceTag = isNarratorVoice
          ? "[aiGame][miniGame] 旁白播报-台词-语音播放-预热"
          : (isEnemyVoice
            ? "[aiGame][miniGame] 敌方回合-语音播放-预热"
            : "[aiGame][miniGame] 陪练角色回合-语音播放-预热");
        WebDebugLogUtil.log(voiceTag, { roleId: playableBinding.roleId, text: text.slice(0, 60), source });
      }
      setLimitedCacheValue(runtimeVoicePreviewCache, cacheKey, audioUrl);
      return audioUrl;
    })
    .finally(() => {
      runtimeVoicePreviewInflight.delete(cacheKey);
    });
  runtimeVoicePreviewInflight.set(cacheKey, task);
  return task;
}

// ============== 语音预热 ==============
export async function warmVoiceBinding(binding: VoiceBindingDraft) {
  if (binding.mode !== "text") return;
  const bindingKey = runtimeVoiceBindingKey(binding);
  if (runtimeVoiceWarmCache.has(bindingKey)) return;
  runtimeVoiceWarmCache.add(bindingKey);
  try {
    await resolveRuntimeVoiceUrl(binding, "恭喜，已成功复刻或生成了属于角色的声音！", "warmVoiceBinding");
  } catch {
    // 保持静默，预热失败不影响正式播放
  }
}

// ============== 语音 Blob 获取 ==============
export async function fetchRuntimeVoiceBlob(audioUrl: string): Promise<Blob> {
  WebDebugLogUtil.log("[voice lifecycle] ⑦ 拉取音频 audioProxy", { audioUrl });
  WebDebugLogUtil.log("[voiceGenPlay] fetchRuntimeVoiceBlob start", { audioUrl });
  const cached = runtimeVoiceBlobCache.get(audioUrl);
  if (cached) {
    WebDebugLogUtil.log("[voiceGenPlay] fetchRuntimeVoiceBlob cache hit", {
      audioUrl,
      blobSize: cached.size,
      blobType: cached.type,
    });
    return cached;
  }
  let response: Response;
  try {
    response = await withTimeout(fetch(audioUrl), 10000, "音频下载超时");
  } catch (err) {
    console.error("[voiceGenPlay] fetchRuntimeVoiceBlob fetch failed", {
      audioUrl,
      error: String((err as Error)?.message || err),
    });
    throw err;
  }
  WebDebugLogUtil.log("[voiceGenPlay] fetchRuntimeVoiceBlob response", {
    audioUrl,
    status: response.status,
    statusText: response.statusText,
    contentType: response.headers.get("content-type"),
    contentLength: response.headers.get("content-length"),
    xAudioProxyDebug: response.headers.get("x-audioproxy-debug"),
  });
  if (!response.ok) {
    console.error("[voiceGenPlay] fetchRuntimeVoiceBlob not ok", {
      audioUrl,
      status: response.status,
    });
    throw new Error(`HTTP ${response.status}`);
  }
  const blob = await response.blob();
  WebDebugLogUtil.log("[voiceGenPlay] fetchRuntimeVoiceBlob blob", {
    audioUrl,
    blobSize: blob.size,
    blobType: blob.type,
  });
  WebDebugLogUtil.log("[voice lifecycle] ⑧ 音频获取成功，即将交给 Audio 元素播放", {
    blobSize: blob.size,
    blobType: blob.type,
  });
  setLimitedCacheValue(runtimeVoiceBlobCache, audioUrl, blob);
  return blob;
}

// ============== 语音播放控制 ==============
/**
 * 停止并清理当前语音播放
 */
export function stopRuntimeVoicePlayback() {
  WebDebugLogUtil.log("[voice打断] stopRuntimeVoicePlayback 被调用", {
    调用栈: new Error().stack?.split("\n").slice(1, 5).map(s => s.trim()),
    runtimeVoiceRequestId: runtimeVoiceRequestId + 1,
    当前播放的消息key: runtimeVoiceMessageKey.value,
    当前播放阶段: runtimeVoicePhase.value,
  });
  runtimeVoiceRequestId += 1;
  runtimeVoiceResolve?.(false);
  runtimeVoiceResolve = null;
  // 注意：不在这里清空指示器。指示器状态由 messageReveal/playMessageAudio 的
  // streaming/loading/playing 阶段显式管理；stopRuntimeVoicePlayback 只是打断
  // 当前播放，下一个阶段会自己重新 setRuntimeVoiceIndicator 覆盖。
  if (runtimeVoicePlayer) {
    runtimeVoicePlayer.pause();
    runtimeVoicePlayer.currentTime = 0;
    runtimeVoicePlayer.src = "";
    runtimeVoicePlayer = null;
  }
  if (runtimeVoiceObjectUrl) {
    URL.revokeObjectURL(runtimeVoiceObjectUrl);
    runtimeVoiceObjectUrl = "";
  }
  // 流式播放：中断取流 + 停掉已排队未播完的 PCM 节点（否则会继续出声，打断不彻底）
  if (runtimeVoiceStreamAbort) {
    runtimeVoiceStreamAbort.abort();
    runtimeVoiceStreamAbort = null;
  }
  for (const node of runtimeVoiceStreamNodes) {
    try {
      node.stop();
    } catch {
      // 已播完的节点再 stop 会抛 InvalidStateError，忽略
    }
  }
  runtimeVoiceStreamNodes = [];
  if (typeof window !== "undefined" && window.speechSynthesis) {
    window.speechSynthesis.cancel();
  }
}

/**
 * 播放语音 Blob
 */
export async function playRuntimeVoiceBlob(
  blob: Blob,
  manual: boolean,
  waitForCompletion: boolean,
  speakable: string,
  onPlay?: () => void,
): Promise<boolean> {
  WebDebugLogUtil.log("[voiceGenPlay] playRuntimeVoiceBlob start", {
    blobSize: blob.size,
    blobType: blob.type,
    waitForCompletion,
    manual,
    speakable: speakable.slice(0, 60),
  });
  WebDebugLogUtil.log("[voice lifecycle] ⑨ Audio.play() 即将调用", { blobSize: blob.size, blobType: blob.type });
  runtimeVoiceObjectUrl = URL.createObjectURL(blob);
  WebDebugLogUtil.log("[voiceGenPlay] playRuntimeVoiceBlob objectURL", { objectUrl: runtimeVoiceObjectUrl });
  const player = new Audio(runtimeVoiceObjectUrl);
  player.preload = "auto";
  runtimeVoicePlayer = player;
  WebDebugLogUtil.log("[aiGame][miniGame] playRuntimeVoiceBlob 准备播放", {
    waitForCompletion,
    speakable: speakable.slice(0, 60),
    blobSize: blob.size,
    blobType: blob.type,
    activeMiniGame: getStore().hasActiveMiniGameInCurrentSession(),
  });
  const completed = await new Promise<boolean>((resolve) => {
    runtimeVoiceResolve = resolve;
    let finished = false;
    const timeoutMs = waitForCompletion ? estimatePlaybackTimeoutMs(speakable) : 8000;
    let timer = window.setTimeout(handleTimeout, timeoutMs);
    function handleTimeout() {
      // ★ 防止短估算误杀：如果 player 仍在播放（未 ended、未暂停、currentTime 在前进），
      // 不立即 finalize，而是按"剩余时长 + 5s"再续一次，最多续 3 次。
      if (
        !finished
        && !player.ended
        && !player.paused
        && Number.isFinite(player.duration)
        && player.duration > 0
        && player.currentTime < player.duration
      ) {
        const remainingMs = Math.max(0, (player.duration - player.currentTime) * 1000);
        const extendMs = Math.min(60000, remainingMs + 5000);
        console.warn("[voiceGenPlay] playRuntimeVoiceBlob timeout but still playing, extending", {
          extendMs,
          currentTime: player.currentTime,
          duration: player.duration,
          remainingMs,
        });
        timer = window.setTimeout(handleTimeout, extendMs);
        return;
      }
      console.warn("[voiceGenPlay] playRuntimeVoiceBlob timeout", {
        timeoutMs,
        speakable: speakable.slice(0, 60),
        readyState: player.readyState,
        networkState: player.networkState,
        currentTime: player.currentTime,
        duration: Number.isFinite(player.duration) ? player.duration : -1,
        paused: player.paused,
        ended: player.ended,
        error: player.error ? { code: player.error.code, message: player.error.message } : null,
      });
      finalize(false, "朗读超时");
    }
    const finalize = (ok: boolean, hint: string) => {
      if (finished) return;
      finished = true;
      window.clearTimeout(timer);
      if (runtimeVoicePlayer === player) runtimeVoicePlayer = null;
      if (runtimeVoiceObjectUrl) {
        URL.revokeObjectURL(runtimeVoiceObjectUrl);
        runtimeVoiceObjectUrl = "";
      }
      runtimeVoiceResolve = null;
      if (manual) getStore().state.menuVisibleHint = hint;
      WebDebugLogUtil.log("[voiceGenPlay] playRuntimeVoiceBlob finalize", { ok, hint, speakable: speakable.slice(0, 60) });
      resolve(ok);
    };
    player.onplay = () => {
      WebDebugLogUtil.log("[voiceGenPlay] playRuntimeVoiceBlob onplay", {
        currentTime: player.currentTime,
        duration: Number.isFinite(player.duration) ? player.duration : -1,
        speakable: speakable.slice(0, 60),
      });
      WebDebugLogUtil.log("[voice lifecycle] ⑩ 音频真正开始播放", { currentTime: player.currentTime });
      WebDebugLogUtil.log("[aiGame][miniGame] playRuntimeVoiceBlob 真正开始播放", {
        waitForCompletion,
        currentTime: player.currentTime,
        duration: Number.isFinite(player.duration) ? player.duration : -1,
        speakable: speakable.slice(0, 60),
      });
      onPlay?.();
      if (manual) getStore().state.menuVisibleHint = "正在播放试听";
      if (!waitForCompletion) {
        finalize(true, "正在播放试听");
      }
    };
    player.onended = () => {
      WebDebugLogUtil.log("[voiceGenPlay] playRuntimeVoiceBlob onended", {
        currentTime: player.currentTime,
        speakable: speakable.slice(0, 60),
      });
      WebDebugLogUtil.log("[voice lifecycle] ⑪ 音频播放完毕", { currentTime: player.currentTime });
      WebDebugLogUtil.log("[aiGame][miniGame] playRuntimeVoiceBlob 播放结束", {
        currentTime: player.currentTime,
        speakable: speakable.slice(0, 60),
      });
      finalize(true, "朗读完成");
    };
    player.onerror = (event) => {
      console.error("[voiceGenPlay] playRuntimeVoiceBlob onerror", {
        event,
        error: player.error ? { code: player.error.code, message: player.error.message } : null,
        readyState: player.readyState,
        networkState: player.networkState,
        src: player.src,
        currentTime: player.currentTime,
      });
      console.error("[voice lifecycle] ⑫ 音频播放出错", {
        errorCode: player.error?.code,
        errorMessage: player.error?.message,
        readyState: player.readyState,
        networkState: player.networkState,
      });
      WebDebugLogUtil.log("[aiGame][miniGame] playRuntimeVoiceBlob 播放错误", {
        currentTime: player.currentTime,
        speakable: speakable.slice(0, 60),
      });
      finalize(false, "朗读失败");
    };
    player.onpause = () => {
      WebDebugLogUtil.log("[voiceGenPlay] playRuntimeVoiceBlob onpause", {
        currentTime: player.currentTime,
        speakable: speakable.slice(0, 60),
      });
    };
    player.onstalled = () => {
      console.warn("[voiceGenPlay] playRuntimeVoiceBlob onstalled", {
        readyState: player.readyState,
        networkState: player.networkState,
        speakable: speakable.slice(0, 60),
      });
    };
    void player.play().catch((error) => {
      console.error("[voiceGenPlay] playRuntimeVoiceBlob play() rejected", {
        error: String((error as Error)?.message || error || ""),
        errorName: (error as any)?.name,
        speakable: speakable.slice(0, 60),
      });
      WebDebugLogUtil.log("[aiGame][miniGame] playRuntimeVoiceBlob play() rejected", {
        error: String((error as Error)?.message || error || ""),
        speakable: speakable.slice(0, 60),
      });
      finalize(false, "朗读失败");
    });
  });
  return completed;
}

// ============== 流式语音播放（PCM 边收边播） ==============
/** 流式播放结果：played=已出声 / unsupported=后端不支持流式（回落非流式）/ failed=播放中失败 */
export type RuntimeVoiceStreamResult = "played" | "unsupported" | "failed";

/**
 * 获取（或创建）流式播放用的 Web Audio 上下文
 *
 * 优先按 PCM 原生采样率 24000 建上下文，省掉重采样；个别浏览器不支持指定采样率时
 * 退回默认上下文（AudioBuffer 带自己的采样率，浏览器播放时会自动重采样）。
 */
function ensureRuntimeVoiceAudioContext(sampleRate: number): AudioContext {
  if (runtimeVoiceAudioContext && runtimeVoiceAudioContext.state !== "closed") {
    return runtimeVoiceAudioContext;
  }
  try {
    runtimeVoiceAudioContext = new AudioContext({ sampleRate });
  } catch {
    runtimeVoiceAudioContext = new AudioContext();
  }
  return runtimeVoiceAudioContext;
}

/**
 * 流式播放一段语音：收到第一块 PCM 就开始出声
 *
 * 用途：语音模型「调用模式=流式」时走这条通道，不再等后端把整段音频落盘成 URL。
 * 返回 unsupported 时表示后端拒绝（模型不支持真流式），调用方应回落非流式通道；
 * 返回 failed 表示流已经开始或播放中断，调用方按播放失败处理（可重试）。
 *
 * @param binding 语音绑定（取 configId / 音色 id）
 * @param segment 待合成的分段文本
 * @param manual 是否手动试听（影响提示文案）
 * @param waitForCompletion 是否等整段播完（自动朗读=true，手动试听=false）
 * @param onPlay 首块音频真正开始出声时回调（用于把气泡切到"播放中"）
 */
export async function playRuntimeVoiceStreamSegment(
  binding: VoiceBindingDraft,
  segment: string,
  manual: boolean,
  waitForCompletion: boolean,
  onPlay?: () => void,
): Promise<RuntimeVoiceStreamResult> {
  const controller = new AbortController();
  runtimeVoiceStreamAbort = controller;
  let response: Response;
  try {
    response = await getStore().previewVoiceStream(
      {
        configId: binding.configId,
        roleId: binding.roleId || "",
        text: segment,
        mode: "text",
        voiceId: binding.presetId || "",
      },
      controller.signal,
    );
  } catch (err) {
    if (runtimeVoiceStreamAbort === controller) runtimeVoiceStreamAbort = null;
    // 用户主动打断不算"不支持"，直接判失败，避免又走一遍非流式把声音播出来
    if (controller.signal.aborted) return "failed";
    console.warn("[voiceGenPlay] 流式语音不可用，回落非流式", {
      error: String((err as Error)?.message || err),
      segment: segment.slice(0, 40),
    });
    return "unsupported";
  }

  const headerRate = Number(response.headers.get("X-Audio-Sample-Rate") || "");
  // 自定义响应头可能被浏览器 CORS 策略隐藏（未 expose），此时从 Content-Type 的 rate 参数兜底
  const contentType = String(response.headers.get("Content-Type") || "");
  const contentTypeRate = Number(/rate=(\d+)/i.exec(contentType)?.[1] || "");
  const sampleRate = [headerRate, contentTypeRate].find((value) => Number.isFinite(value) && value > 0) || 24000;
  const ctx = ensureRuntimeVoiceAudioContext(sampleRate);
  if (ctx.state === "suspended") {
    // 自动播放策略下上下文是 suspended：只发起 resume，不阻塞等待
    // （没有用户手势时 resume 可能一直 pending，等它会卡死整个播放流程）
    ctx.resume().catch(() => undefined);
  }

  const reader = response.body?.getReader();
  if (!reader) return "failed";

  WebDebugLogUtil.log("[voice lifecycle] ⑦ 流式语音开始接收 PCM", {
    sampleRate,
    segment: segment.slice(0, 40),
    waitForCompletion,
  });

  let nextTime = ctx.currentTime + 0.06; // 留一点调度余量，避免第一块就被判"过时"
  let started = false;
  /** 首块音频排入队列时 resolve，用于手动试听"出了声就返回" */
  let markFirstChunk: (() => void) | null = null;
  const firstChunk = new Promise<void>((resolve) => {
    markFirstChunk = resolve;
  });
  let carry: Uint8Array = new Uint8Array(0); // 奇数长度字节的跨块残留

  /** 把一块 PCM16LE 字节排进播放队列 */
  const scheduleChunk = (bytes: Uint8Array) => {
    const merged = carry.length ? new Uint8Array([...carry, ...bytes]) : bytes;
    const evenLength = merged.length - (merged.length % 2);
    carry = evenLength === merged.length ? new Uint8Array(0) : merged.slice(evenLength);
    if (!evenLength) return;
    const int16 = new Int16Array(merged.buffer.slice(merged.byteOffset, merged.byteOffset + evenLength));
    if (!int16.length) return;
    const buffer = ctx.createBuffer(1, int16.length, sampleRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < int16.length; i += 1) channel[i] = int16[i] / 32768;
    const node = ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(ctx.destination);
    node.start(nextTime);
    runtimeVoiceStreamNodes.push(node);
    node.onended = () => {
      runtimeVoiceStreamNodes = runtimeVoiceStreamNodes.filter((item) => item !== node);
    };
    nextTime += buffer.duration;
    if (!started) {
      started = true;
      onPlay?.();
      WebDebugLogUtil.log("[voice lifecycle] ⑩ 流式音频开始出声", { sampleRate });
      markFirstChunk?.();
    }
  };

  /** 持续读流并排入队列；读完或出错就结束 */
  const pump = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (controller.signal.aborted) throw new Error("流式播放已打断");
      if (value?.length) scheduleChunk(value);
    }
  })();
  // 提前返回（手动试听）时也要兜住 pump 的异常，避免 unhandled rejection
  const pumpGuard = pump.catch((err) => {
    if (!controller.signal.aborted) {
      console.error("[voiceGenPlay] 流式播放中断", { error: String((err as Error)?.message || err) });
    }
    throw err;
  });
  pumpGuard.catch(() => undefined);

  await Promise.race([firstChunk, pumpGuard.catch(() => undefined)]);
  if (runtimeVoiceStreamAbort === controller) {
    if (!waitForCompletion) return started ? "played" : "failed";
  }
  if (!started) {
    // 一个字节都没收到：判失败，让上层重试或回落
    return "failed";
  }
  if (ctx.state !== "running") {
    // 自动播放被拦（上下文没跑起来）：音频块已排进队列但不会出声，
    // 交回上层按失败处理，避免"以为播了其实静音"，让老的播放链路接管提示
    console.warn("[voiceGenPlay] AudioContext 未运行，流式播放判定失败", { state: ctx.state });
    return "failed";
  }
  if (!waitForCompletion) {
    // 手动试听：出声即算成功，剩余音频在后台继续排入队列播放
    return "played";
  }
  try {
    await pumpGuard;
  } catch {
    return "failed";
  }
  if (runtimeVoiceStreamAbort === controller) runtimeVoiceStreamAbort = null;
  // 等队列播完：nextTime 是最后一块的结束时间
  const remainMs = Math.max(0, (nextTime - ctx.currentTime) * 1000) + 150;
  await sleep(remainMs);
  WebDebugLogUtil.log("[voice lifecycle] ⑪ 流式音频播放完毕", { remainMs });
  return "played";
}

// ============== 浏览器语音降级 ==============
export async function replayWithBrowserSpeech(content: string, waitForCompletion = false): Promise<boolean> {
  if (typeof window === "undefined" || !window.speechSynthesis) {
    getStore().state.menuVisibleHint = "当前浏览器不支持朗读";
    return false;
  }
  window.speechSynthesis.cancel();
  const sanitized = sanitizeSpeechText(content);
  if (!sanitized) {
    getStore().state.menuVisibleHint = "这条内容没有可朗读文本";
    return false;
  }
  const utterance = new SpeechSynthesisUtterance(sanitized);
  utterance.lang = "zh-CN";
  utterance.rate = 1;
  utterance.pitch = 1;
  getStore().state.menuVisibleHint = "正在朗读";
  return await new Promise<boolean>((resolve) => {
    let settled = false;
    const timeoutMs = waitForCompletion ? estimatePlaybackTimeoutMs(sanitized) : 5000;
    const timer = window.setTimeout(() => finalize(false, "朗读超时"), timeoutMs);
    const finalize = (ok: boolean, hint: string) => {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      getStore().state.menuVisibleHint = hint;
      resolve(ok);
    };
    utterance.onstart = () => {
      if (!waitForCompletion) {
        finalize(true, "正在朗读");
      }
    };
    utterance.onend = () => finalize(true, "朗读完成");
    utterance.onerror = () => finalize(false, "朗读失败");
    try {
      window.speechSynthesis.speak(utterance);
    } catch {
      finalize(false, "朗读失败");
    }
  });
}

// ============== 语音播放核心函数 ==============
/**
 * 使用指定绑定播放消息语音（多段串行）
 */
export async function playMessageAudioWithBinding(
  message: MessageItem,
  binding: VoiceBindingDraft,
  speakable: string,
  manual: boolean,
  waitForCompletion: boolean,
): Promise<boolean> {
  WebDebugLogUtil.log("[voice打断] playMessageAudioWithBinding 开始", {
    消息id: message.id,
    消息角色: message.role,
    消息内容: messageDisplayContent(message)?.slice(0, 40),
    waitForCompletion,
    当前播放消息key: runtimeVoiceMessageKey.value,
  });
  stopRuntimeVoicePlayback();
  const requestId = runtimeVoiceRequestId;
  // 按绑定的语音模型配置决定分段方式（按标点符号/按字数），未配置走默认（按标点/100字兜底）
  const segmentOptions = getStore().voiceSegmentConfigFor(binding.configId);
  WebDebugLogUtil.log("[voiceGenPlay] playMessageAudioWithBinding init", {
    messageId: message.id,
    requestId,
    binding: { mode: binding.mode, presetId: binding.presetId, roleId: binding.roleId, configId: binding.configId },
    segment: segmentOptions,
    segments: splitSpeechSegments(speakable, segmentOptions).length,
  });
  if (manual) {
    getStore().state.menuVisibleHint = "正在生成语音";
  }
  const segments = splitSpeechSegments(speakable, segmentOptions);
  if (!segments.length) return false;
  // 调用模式=流式且是预置音色文本模式时，优先走"边收边播"通道；
  // 后端若是模型不支持真流式（400），streamSettled 置位后本消息余下分段直接走非流式。
  const streamModeEnabled = getStore().voiceCallModeFor(binding.configId) === "stream" && binding.mode === "text";
  let streamSettled = !streamModeEnabled;
  WebDebugLogUtil.log("[voiceGenPlay] 调用模式", { streamModeEnabled, configId: binding.configId, mode: binding.mode });
  setRuntimeVoiceIndicator(message, "loading", messageUiKey(message));
  for (const segment of segments) {
    let segmentPlayed = false;
    let lastError: unknown = null;
    const previewKey = runtimeVoicePreviewKey(binding, segment);
    for (let attempt = 0; attempt < 3; attempt += 1) {
      let shouldRetry = true;
      if (requestId !== runtimeVoiceRequestId) {
        console.warn("[voiceGenPlay] requestId mismatch, abort", { requestId, runtimeVoiceRequestId });
        return false;
      }
      try {
        setRuntimeVoiceIndicator(message, "loading", messageUiKey(message));
        // 流式通道：首块音频就能出声，长台词体感提升最明显
        if (!streamSettled) {
          const streamResult = await playRuntimeVoiceStreamSegment(binding, segment, manual, waitForCompletion, () => {
            setRuntimeVoiceIndicator(message, "playing", messageUiKey(message));
          });
          WebDebugLogUtil.log("[voiceGenPlay] 流式播放结果", { streamResult, segment: segment.slice(0, 30), attempt });
          if (streamResult === "played") {
            segmentPlayed = true;
            break;
          }
          if (streamResult === "unsupported") {
            // 本消息余下分段不再尝试流式，避免每次都多打一次请求
            streamSettled = true;
          } else {
            throw new Error("流式朗读失败");
          }
        }
        WebDebugLogUtil.log("[voiceGenPlay] calling resolveRuntimeVoiceUrl", { segment: segment.slice(0, 30), attempt });
        const audioUrl = await resolveRuntimeVoiceUrl(binding, segment);
        WebDebugLogUtil.log("[voiceGenPlay] resolveRuntimeVoiceUrl result", {
          audioUrl,
          requestId,
          runtimeVoiceRequestId,
          requestIdMatch: requestId === runtimeVoiceRequestId,
          attempt,
        });
        if (WebDebugLogUtil.isEnabled()) {
          WebDebugLogUtil.log(`[debug:fetchRuntimeVoiceBlob] audioUrl=${audioUrl} requestId=${requestId} runtimeVoiceRequestId=${runtimeVoiceRequestId}`);
        }
        if (!audioUrl || requestId !== runtimeVoiceRequestId) {
          console.warn("[voiceGenPlay] abort before fetchRuntimeVoiceBlob", {
            audioUrlEmpty: !audioUrl,
            requestId,
            runtimeVoiceRequestId,
          });
          return false;
        }
        WebDebugLogUtil.log("[voiceGenPlay] calling fetchRuntimeVoiceBlob", { audioUrl });
        const blob = await fetchRuntimeVoiceBlob(audioUrl);
        WebDebugLogUtil.log("[voiceGenPlay] fetchRuntimeVoiceBlob done", { blobSize: blob.size, blobType: blob.type });
        segmentPlayed = await playRuntimeVoiceBlob(blob, manual, waitForCompletion, segment, () => {
          setRuntimeVoiceIndicator(message, "playing", messageUiKey(message));
        });
        WebDebugLogUtil.log("[voiceGenPlay] playRuntimeVoiceBlob result", { segmentPlayed, attempt });
        if (getStore().hasActiveMiniGameInCurrentSession()) {
          WebDebugLogUtil.log("[aiGame][miniGame] 台词-语音播放-playRuntimeVoiceBlob", segmentPlayed);
        } else {
          WebDebugLogUtil.log("[aiGame] 台词-语音播放-playRuntimeVoiceBlob", segmentPlayed);
        }
        if (segmentPlayed) break;
        lastError = new Error("朗读失败");
      } catch (error: any) {
        lastError = error;
        const messageText = String(error?.message || "");
        console.error("[voiceGenPlay] segment attempt failed", {
          segment: segment.slice(0, 60),
          attempt,
          errorMessage: messageText,
          errorName: (error as any)?.name,
          errorStack: (error as Error)?.stack?.split("\n").slice(0, 3).join("\n"),
        });
        if (/^HTTP\s+\d+/i.test(messageText) || messageText.includes("音频下载超时")) {
          runtimeVoicePreviewCache.delete(previewKey);
          runtimeVoicePreviewInflight.delete(previewKey);
        }
        shouldRetry = !isDeterministicRuntimeVoiceError(error);
      }
      if (!shouldRetry) {
        break;
      }
      await sleep(220);
    }
    if (!segmentPlayed) {
      throw (lastError instanceof Error ? lastError : new Error("朗读失败"));
    }
    if (!waitForCompletion) {
      return true;
    }
    await sleep(120);
  }
  return true;
}

// ============== 流式分句攒批播放器 ==============
/** 分句攒批播放器：把流式推送的句子按语音模型「分段」配置逐句或攒批合成播放 */
export interface SentenceBatchPlayer {
  /** 消费一个句子：标点模式立即合成播放；字数模式先攒批，达到字数阈值自动 flush */
  add(sentence: string, sentenceIndex: number): Promise<boolean>;
  /** 把剩余攒批文本合成播放（流结束/尾句循环结束后调用） */
  flushRemaining(): Promise<boolean>;
  /** 丢弃未合成的缓冲并把区间句子标记为失败（取消/关闭语音时调用，避免状态表残留 pending） */
  discard(): void;
}

/**
 * 创建流式分句攒批播放器
 *
 * 按消息绑定的语音模型「分段」配置决定播放策略：
 * - 按标点符号（默认）：与历史行为一致，每个句子单独合成播放一次
 * - 按字数：把相邻句子攒进缓冲，可朗读字数达到上限（默认100）再合成播放一次，
 *   让"按字数分段"真正生效（否则后端逐句推送导致每句都远小于上限，字数切分永不触发）
 *
 * @param getMessage 消息获取函数（流式过程中消息对象会被刷新，播放时取最新值）
 * @param messageKey 消息key（播放状态表的索引）
 */
export function createSentenceBatchPlayer(
  getMessage: () => MessageItem,
  messageKey: string,
): SentenceBatchPlayer {
  const store = getStore();
  /** 动态读取当前分段配置（用户可能刚在设置页改过，按字数/标点） */
  const currentSegmentOptions = () => {
    // getMessage() 可能短暂返回 null（消息被 commit 替换 id 的瞬间），此时不解析绑定、用默认分段配置
    const message = getMessage();
    return message
      ? store.voiceSegmentConfigFor(resolveMessageVoiceBinding(message)?.configId)
      : store.voiceSegmentConfigFor(null);
  };
  const segmentOptions = currentSegmentOptions();
  let bufferText = ""; // 攒批中的待合成文本
  let startIndex = -1; // 本批第一个句子索引
  let lastIndex = -1; // 本批最后一个句子索引

  /** 合成并播放当前缓冲，并把区间内所有句子按结果标记到播放状态表 */
  async function flush(): Promise<boolean> {
    if (startIndex < 0) return false;
    const text = bufferText;
    const from = startIndex;
    const to = lastIndex;
    bufferText = "";
    startIndex = -1;
    lastIndex = -1;
    const speakable = normalizePlayableSpeechText(text);
    // 消息对象已不可得（commit 替换 id / 会话清理）时不能把 null 传进播放链，
    // 标记区间失败后退出，避免 TypeError 卡死整个 reveal 链路
    const target = getMessage();
    if (!speakable || !target) {
      for (let idx = from; idx <= to; idx += 1) finishSentencePlayback(messageKey, idx, false);
      return false;
    }
    startSentencePlayback(messageKey, from);
    // 一批句子合成一段音频播放，waitForCompletion=true 与原逐句播放时序一致
    const played = await playMessageAudio(target, false, true, speakable);
    for (let idx = from; idx <= to; idx += 1) finishSentencePlayback(messageKey, idx, played);
    return played;
  }

  return {
    async add(sentence: string, sentenceIndex: number): Promise<boolean> {
      // 每次消费句子时重新读取分段配置，支持用户在设置页实时切换按标点/按字数
      const options = currentSegmentOptions();
      // 按标点符号模式：与原逻辑一致，每句立即合成播放
      if (options.mode !== "chars") {
        // 消息对象失效时跳过播放并推进状态表，防 null 传入播放链
        const target = getMessage();
        if (!target) {
          finishSentencePlayback(messageKey, sentenceIndex, false);
          return false;
        }
        startSentencePlayback(messageKey, sentenceIndex);
        const played = await playMessageAudio(target, false, true, sentence);
        finishSentencePlayback(messageKey, sentenceIndex, played);
        return played;
      }
      // 按字数模式：先攒批，可朗读长度达到上限再合成
      bufferText = bufferText ? `${bufferText}${sentence}` : sentence;
      if (startIndex < 0) startIndex = sentenceIndex;
      lastIndex = sentenceIndex;
      if (normalizePlayableSpeechText(bufferText).replace(/\s/g, "").length >= options.maxChars) {
        return await flush();
      }
      return false;
    },
    async flushRemaining(): Promise<boolean> {
      return await flush();
    },
    discard(): void {
      const from = startIndex;
      const to = lastIndex;
      bufferText = "";
      startIndex = -1;
      lastIndex = -1;
      for (let idx = from; idx <= to; idx += 1) {
        if (idx >= 0) finishSentencePlayback(messageKey, idx, false);
      }
    },
  };
}

/**
 * 播放消息语音（包含降级逻辑）
 */
export async function playMessageAudio(
  message: MessageItem,
  manual = false,
  waitForCompletion = false,
  overrideContent?: string,
): Promise<boolean> {
  WebDebugLogUtil.log("[voice时序] playMessageAudio 入口", {
    消息id: message.id,
    消息角色: message.role,
    消息内容: (overrideContent ?? messageDisplayContent(message))?.slice(0, 40),
    manual,
    waitForCompletion,
  });
  WebDebugLogUtil.log("[voiceGenPlay] playMessageAudio entry", {
    messageId: message.id,
    role: message.role,
    roleType: message.roleType,
    manual,
    waitForCompletion,
    speakable: (overrideContent ?? messageDisplayContent(message))?.slice(0, 40),
  });
  const playableContent = overrideContent ?? messageDisplayContent(message);
  const speakable = normalizePlayableSpeechText(playableContent);
  if (!speakable) {
    WebDebugLogUtil.log("[voiceGenPlay] speakable empty, abort", { messageId: message.id });
    if (manual) getStore().state.menuVisibleHint = "这条内容没有可朗读文本";
    return false;
  }
  const binding = resolveMessageVoiceBinding(message);
  if (!binding) {
    const store = getStore();
    const roleCards = Array.isArray(store.state.roleCards) ? store.state.roleCards : [];
    const matchedRole = roleCards.find((r: any) => r.name === message.role || r.id === message.role);
    WebDebugLogUtil.log("[voiceGenPlay] no binding, fallback to browser speech", {
      messageId: message.id,
      role: message.role,
      roleType: message.roleType,
      roleCardCount: roleCards.length,
      roleCardNames: roleCards.slice(0, 5).map((r: any) => `${r.name}(id=${r.id}, voiceConfigId=${r.voiceConfigId})`),
      matchedRole: matchedRole ? `${matchedRole.name}(id=${matchedRole.id}, voiceConfigId=${matchedRole.voiceConfigId})` : null,
    });
    return replayWithBrowserSpeech(overrideContent ?? message.content, waitForCompletion);
  }
  WebDebugLogUtil.log("[voiceGenPlay] resolved binding", {
    messageId: message.id,
    binding: { mode: binding.mode, presetId: binding.presetId, roleId: binding.roleId, configId: binding.configId, hasRefAudio: !!binding.referenceAudioPath },
  });
  const bindingKey = runtimeVoiceBindingKey(binding);
  const preferredBinding = runtimeVoiceFallbackBindingCache.get(bindingKey) || binding;
  try {
    return await playMessageAudioWithBinding(message, preferredBinding, speakable, manual, waitForCompletion);
  } catch (error: any) {
    console.error("[voiceGenPlay] playMessageAudioWithBinding failed, will fallback", {
      messageId: message.id,
      error: String((error as Error)?.message || error),
      isDeterministic: isDeterministicRuntimeVoiceError(error),
    });
    let finalError: unknown = error;
    if (
      runtimeVoiceBindingKey(preferredBinding) === bindingKey
      && isDeterministicRuntimeVoiceError(error)
    ) {
      const fallbackBinding = resolveFallbackVoiceBinding(message, binding);
      if (fallbackBinding && runtimeVoiceBindingKey(fallbackBinding) !== bindingKey) {
        setLimitedCacheValue(runtimeVoiceFallbackBindingCache, bindingKey, fallbackBinding);
        try {
          if (manual) {
            getStore().state.menuVisibleHint = "当前绑定音色不可用，正在切换兼容音色";
          }
          return await playMessageAudioWithBinding(message, fallbackBinding, speakable, manual, waitForCompletion);
        } catch (fallbackError) {
          finalError = fallbackError;
        }
      }
    }
    const browserFallbackPlayed = await replayWithBrowserSpeech(playableContent, waitForCompletion);
    if (browserFallbackPlayed) {
      return true;
    }
    if (!manual) {
      getStore().state.notice = "自动语音失败，已跳过，可点重听重试";
    }
    if (manual) {
      getStore().state.menuVisibleHint = `朗读失败: ${(finalError as any)?.message || "未知错误"}`;
    }
    return false;
  } finally {
    if (runtimeVoiceMessageKey.value === messageUiKey(message)) {
      clearRuntimeVoiceIndicator();
    }
  }
}