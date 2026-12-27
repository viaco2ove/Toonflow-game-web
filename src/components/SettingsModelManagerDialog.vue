<script setup lang="ts">
import { computed, reactive, ref, watch } from "vue";
import { useToonflowStore } from "../composables/useToonflowStore";
import { ToonflowApi } from "../api/toonflow";
import type { LocalAvatarMattingStatus, ModelConfigItem } from "../types/toonflow";
import {
  MODEL_MANUFACTURERS,
  MODEL_TYPE_OPTIONS,
  defaultBaseUrlFor,
  defaultEmbeddingDimFor,
  defaultManufacturerFor,
  defaultModelNameFor,
  defaultModelTypeFor,
  isApiKeyRequiredFor,
  manufacturerLabel,
  manufacturerWebsite,
  modelKindLabel,
  modelOptionsFor,
  type ModelConfigKind,
} from "../utils/modelConfigCatalog";
import {WebDebugLogUtil} from "../utils/WebDebugLogUtil";

const props = defineProps<{
  modelValue: boolean;
  slotKey: string;
  slotLabel: string;
  configType: ModelConfigKind;
  selectedId?: number | null;
}>();

const emit = defineEmits<{
  (e: "update:modelValue", value: boolean): void;
  (e: "confirmed"): void;
}>();

const store = useToonflowStore();

function isVoiceDesignSlot(): boolean {
  return props.configType === "voice_design" || props.slotKey === "storyVoiceDesignModel";
}

function isVoiceDesignModel(model?: string | null): boolean {
  const normalized = String(model || "").trim().toLowerCase();
  if (!normalized) return false;

  // 阿里百炼
  if (normalized === "qwen-voice-design"
    || normalized.startsWith("qwen3-tts-vd")
    || normalized === "voice-enrollment"
    || normalized.startsWith("cosyvoice-v3")
    || normalized.startsWith("cosyvoice-v3.5")) {
    return true;
  }

  // MiniMax
  if (normalized === "voice-design" || normalized === "minimax-voice-design") {
    return true;
  }

  // 小米 MiMo
  if (normalized === "mimo-v2.5-tts-voicedesign" || normalized.includes("voicedesign")) {
    return true;
  }

  return false;
}

function isVoiceDesignManufacturer(manufacturer?: string | null): boolean {
  const normalized = String(manufacturer || "").trim().toLowerCase();
  return normalized === "aliyun_direct" || normalized === "minimax" || normalized === "xiaomimimo";
}

function isAvatarMattingManufacturer(manufacturer?: string | null): boolean {
  const normalized = String(manufacturer || "").trim().toLowerCase();
  return normalized === "bria"
    || normalized === "aliyun_imageseg"
    || normalized === "tencent_ci"
    || normalized === "local_birefnet"
    || normalized === "local_modnet"
    || normalized === "moss_tts_nano";
}

function isLocalBiRefNetManufacturer(manufacturer?: string | null): boolean {
  return String(manufacturer || "").trim().toLowerCase() === "local_birefnet";
}

function isLocalModNetManufacturer(manufacturer?: string | null): boolean {
  return String(manufacturer || "").trim().toLowerCase() === "local_modnet";
}

function isMossTtsNanoManufacturer(manufacturer?: string | null): boolean {
  return String(manufacturer || "").trim().toLowerCase() === "moss_tts_nano";
}

function isLocalAvatarMattingManufacturer(manufacturer?: string | null): boolean {
  return isLocalBiRefNetManufacturer(manufacturer) || isLocalModNetManufacturer(manufacturer);
}

function localAvatarMattingTitle(manufacturer?: string | null): string {
  return isLocalModNetManufacturer(manufacturer) ? "MODNet 本地模型" : "BiRefNet 本地模型";
}

function isAutoDlTextManufacturer(manufacturer?: string | null): boolean {
  return String(manufacturer || "").trim().toLowerCase() === "autodl_chat";
}

function isQwen060Manufacturer(manufacturer?: string | null): boolean {
  return String(manufacturer || "").trim().toLowerCase() === "qwen060";
}

function isMokaM3eManufacturer(manufacturer?: string | null): boolean {
  return String(manufacturer || "").trim().toLowerCase() === "moka_m3e_small";
}

function defaultSlotManufacturer(): string {
  if (isVoiceDesignSlot()) {
    return "aliyun_direct";
  }
  if (props.slotKey === "storyAvatarMattingModel") {
    return "bria";
  }
  if (props.slotKey === "storyVoiceModel" || props.slotKey === "storyVoiceCloneModel") {
    return "moss_tts_nano";
  }
  if (props.configType === "voice" && props.slotKey === "storyAsrModel") {
    return "aliyun_direct";
  }
  return defaultManufacturerFor(props.configType);
}

function defaultSlotModelType(): string {
  if (isVoiceDesignSlot()) {
    return "voice_design";
  }
  if (props.configType === "voice" && props.slotKey === "storyAsrModel") {
    return "asr";
  }
  return defaultModelTypeFor(props.configType);
}

function defaultSlotModelName(manufacturer = defaultSlotManufacturer(), modelType = defaultSlotModelType()): string {
  if (props.configType === "text" && manufacturer === "deepseek") {
    return "deepseek-v4-flash";
  }
  if (props.configType === "text" && manufacturer === "autodl_chat") {
    return "DeepSeek-R1-0528";
  }
  if (props.configType === "text" && manufacturer === "lmstudio") {
    return "qwen3.5-9b";
  }
  if (isVoiceDesignSlot() && manufacturer === "aliyun_direct") {
    return "qwen3-tts-vd-2026-01-26";
  }
  if (manufacturer === "moss_tts_nano") {
    return "moss-tts-nano-100m";
  }
  if (props.slotKey === "storyAvatarMattingModel" && manufacturer === "bria") {
    return "RMBG-2.0";
  }
  if (props.slotKey === "storyAvatarMattingModel" && manufacturer === "aliyun_imageseg") {
    return "SegmentCommonImage";
  }
  if (props.slotKey === "storyAvatarMattingModel" && manufacturer === "tencent_ci") {
    return "AIPortraitMatting";
  }
  if (props.slotKey === "storyAvatarMattingModel" && manufacturer === "local_birefnet") {
    return "birefnet-portrait";
  }
  if (props.slotKey === "storyAvatarMattingModel" && manufacturer === "local_modnet") {
    return "modnet-photographic-portrait";
  }
  return defaultModelNameFor(manufacturer, props.configType, modelType);
}

function rowMatchesSlot(item: ModelConfigItem): boolean {
  if (isVoiceDesignSlot()) {
    return isVoiceDesignManufacturer(item.manufacturer) && isVoiceDesignModel(item.model);
  }
  if (props.slotKey === "storyVoiceCloneModel") {
    // 语音克隆槽位只显示 voice_clone 类型的配置
    return String(item.type || "").trim() === "voice_clone";
  }
  if (props.slotKey === "storyAvatarMattingModel") {
    return isAvatarMattingManufacturer(item.manufacturer);
  }
  if (props.configType === "image" && isAvatarMattingManufacturer(item.manufacturer)) {
    return false;
  }
  if (props.configType !== "voice") return true;
  const modelType = String(item.modelType || "").trim() || "tts";
  if (props.slotKey === "storyAsrModel") {
    return modelType === "asr";
  }
  return modelType !== "asr";
}

function displayKindLabel(type: string, slotKey = props.slotKey): string {
  if (slotKey === "storyVoiceDesignModel") {
    return "语音设计模型";
  }
  return modelKindLabel(type);
}

function displayModelTypeLabel(type: string, slotKey = props.slotKey): string {
  if (slotKey === "storyVoiceDesignModel") {
    return "voice_design";
  }
  return type;
}

const keyword = ref("");
const selectedId = ref<number | null>(props.selectedId ?? null);
const showEditor = ref(false);
const editingId = ref<number | null>(null);
const testingId = ref<number | null>(null);
const visibleKeys = reactive<Record<number, boolean>>({});
const localAvatarMattingStatus = ref<LocalAvatarMattingStatus | null>(null);
const modelPreset = ref<string>("__custom__");
const localAvatarMattingInstalling = ref(false);
const mossTtsNanoStatus = ref<{ status: string; installed: boolean; canInstall: boolean; message: string } | null>(null);
const mossTtsNanoInstallState = ref<"idle" | "installing" | "polling">("idle");
const qwen060Status = ref<{ status: string; canInstall: boolean; message: string } | null>(null);
const qwen060InstallState = ref<"idle" | "installing" | "polling">("idle");
let qwen060PollTimer: ReturnType<typeof setInterval> | null = null;
const mokaM3eStatus = ref<{
  status: string;
  installed: boolean;
  canInstall: boolean;
  message: string;
  /** 当前生效的本地向量模型名 / 展示名 / 维度（后端 /ai/embedInstall/status 返回） */
  model?: string;
  label?: string;
  dim?: number;
} | null>(null);
const mokaM3eInstallState = ref<"idle" | "installing" | "polling">("idle");
let mokaM3ePollTimer: ReturnType<typeof setInterval> | null = null;
let mossTtsNanoPollTimer: ReturnType<typeof setInterval> | null = null;
const toonflowApi = new ToonflowApi(() => ({ baseUrl: store.state.baseUrl, token: store.state.token }));
const reasoningEffortOptions = [
  { value: "none", label: "none" },
  { value: "minimal", label: "minimal" },
  { value: "low", label: "low" },
  { value: "medium", label: "medium" },
  { value: "high", label: "high" },
] as const;
const form = reactive({
  manufacturer: defaultSlotManufacturer(),
  modelType: defaultSlotModelType(),
  model: defaultSlotModelName(),
  baseUrl: defaultBaseUrlFor(defaultSlotManufacturer(), props.configType, defaultSlotModelType()),
  apiKey: "",
  inputPricePer1M: 0,
  outputPricePer1M: 0,
  cacheReadPricePer1M: 0,
  currency: "CNY",
  reasoningEffort: "minimal" as "none" | "minimal" | "low" | "medium" | "high",
  temperature: 0.3,
  topP: 0.5,
  remark: "",
  // 语音合成「分段」配置：punctuation=按标点符号 / chars=按字数（默认按标点符号、100 字）
  segmentMode: "punctuation" as "punctuation" | "chars",
  segmentChars: 100,
  // 语音合成「调用模式」：stream=流式（边合成边播）/ non_stream=非流式（默认）
  callMode: "non_stream" as "stream" | "non_stream",
  // 向量模型维度（仅 configType=embedding 有意义）
  dim: 512,
});

const testResult = reactive({
  visible: false,
  kind: "text" as "text" | "image" | "audio",
  content: "",
  title: "",
});

const manufacturerOptions = computed(() =>
  MODEL_MANUFACTURERS.filter((item) => {
    // 向量模型槽位：现阶段只实现了本地 sentence-transformers 通道，在线 provider 待后续阶段
    if (props.configType === "embedding") {
      return item.value === "moka_m3e_small";
    }
    if (isVoiceDesignSlot()) {
      return item.value === "aliyun_direct" || item.value === "minimax" || item.value === "xiaomimimo";
    }
    if (props.slotKey === "storyVoiceCloneModel") {
      return item.value === "aliyun_direct" || item.value === "minimax" || item.value === "ai_voice_tts" || item.value === "moss_tts_nano" || item.value === "siliconflow" || item.value === "xiaomimimo";
    }
    if (props.slotKey === "storyAvatarMattingModel") {
      return item.value === "bria"
        || item.value === "aliyun_imageseg"
        || item.value === "tencent_ci"
        || item.value === "local_birefnet"
        || item.value === "local_modnet";
    }
    // 意图分析师槽位：只允许 moka-m3e-small(向量模型) / qwen060 / 火山引擎 / DeepSeek / OpenAI / Gemini / t8star
    if (props.slotKey === "intentClassifierModel") {
      return item.value === "moka_m3e_small"
        || item.value === "qwen060"
        || item.value === "doubao"
        || item.value === "volcengine"
        || item.value === "deepseek"
        || item.value === "openai"
        || item.value === "gemini"
        || item.value === "t8star";
    }
    if (props.configType === "voice") {
      return item.value === "aliyun_direct"
        || item.value === "aliyun"
        || item.value === "ai_voice_tts"
        || item.value === "minimax"
        || item.value === "moss_tts_nano"
        || item.value === "siliconflow"
        || item.value === "xiaomimimo";
    }
    return item.value !== "ai_voice_tts"
      && item.value !== "aliyun"
      && item.value !== "aliyun_direct"
      && item.value !== "bria"
      && item.value !== "aliyun_imageseg"
      && item.value !== "tencent_ci"
      && item.value !== "local_birefnet"
      && item.value !== "local_modnet"
      && item.value !== "lmstudio";
  }),
);

const modelTypeOptions = computed(() => {
  if (isVoiceDesignSlot()) {
    return [{ value: "voice_design", label: "语音设计" }];
  }
  if (props.slotKey === "storyVoiceCloneModel") {
    return [{ value: "voice_clone", label: "语音克隆" }];
  }
  return MODEL_TYPE_OPTIONS[props.configType];
});

const shouldShowModelType = computed(() => props.configType !== "image" && modelTypeOptions.value.length > 1);
const shouldShowTokenPricing = computed(() => props.configType === "text");
// 语音合成（tts）类型才显示「分段」配置（按标点符号/按字数）
const shouldShowSegmentConfig = computed(() => props.configType === "voice" && form.modelType === "tts");
/**
 * 是否显示「调用模式」下拉
 *
 * 只有真正支持流式输出的组合才显示：小米 mimo-v2.5-tts（预置音色）。
 * 音色设计（voicedesign）/ 音色复刻（voiceclone）官方流式尚未上线（一次性返回），
 * 显示出来反而误导用户，所以这里直接不显示。
 */
const shouldShowCallMode = computed(() =>
  shouldShowSegmentConfig.value
  && String(form.manufacturer || "").trim().toLowerCase() === "xiaomimimo"
  && String(form.model || "").trim().toLowerCase() === "mimo-v2.5-tts",
);
const usesLocalAvatarMatting = computed(() => props.slotKey === "storyAvatarMattingModel" && isLocalAvatarMattingManufacturer(form.manufacturer));
const usesMossTtsNano = computed(() => isMossTtsNanoManufacturer(form.manufacturer));
const usesQwen060 = computed(() => isQwen060Manufacturer(form.manufacturer));
const usesMokaM3e = computed(() => isMokaM3eManufacturer(form.manufacturer));
const shouldShowBaseUrl = computed(() => !usesLocalAvatarMatting.value && !usesMossTtsNano.value && !usesMokaM3e.value);
// 本地向量模型（moka_m3e_small）不需要 API Key
const shouldShowApiKey = computed(() => !usesLocalAvatarMatting.value && !usesMossTtsNano.value && !usesQwen060.value && !usesMokaM3e.value);
const isAutoDlTextConfig = computed(() => props.configType === "text" && isAutoDlTextManufacturer(form.manufacturer));
const autodlTextModelOptions = computed(() => store.state.settingsTextModelList.autodl_chat || []);
// Qwen3-0.6B 本地模型硬编码选项
const qwen060ModelOptions = [
  { value: "qwen3-0.6b", label: "Qwen3-0.6B" },
];

const modelDropdownOptions = computed(() => {
  // 向量模型：本地模型清单（含维度提示）
  if (props.configType === "embedding") {
    return modelOptionsFor(form.manufacturer, props.configType);
  }
  if (isAutoDlTextConfig.value) {
    return autodlTextModelOptions.value;
  }
  // Qwen3-0.6B 本地模型
  if (props.configType === "text" && isQwen060Manufacturer(form.manufacturer)) {
    return qwen060ModelOptions;
  }
  if (props.configType === "text" && store.state.settingsTextModelList[form.manufacturer]) {
    return store.state.settingsTextModelList[form.manufacturer];
  }
  // 语音相关的模型选项下拉
  if (props.configType === "voice" || props.configType === "voice_design" || props.configType === "voice_clone") {
    return modelOptionsFor(form.manufacturer, props.configType);
  }
  return [];
});

const hasModelDropdown = computed(() => modelDropdownOptions.value.length > 0);

const slotRows = computed(() =>
  store
    .settingsConfigOptions(props.configType)
    .filter((item) => rowMatchesSlot(item)),
);

const recommendation = computed(() => store.settingsRecommendedModel(props.slotKey));
const advisory = computed(() => store.settingsModelAdvisory(props.slotKey));
const apiKeyPlaceholder = computed(() => {
  if (props.configType === "text" && form.manufacturer === "lmstudio") {
    return "本地 LM Studio 可留空";
  }
  if (props.slotKey === "storyAvatarMattingModel" && isLocalAvatarMattingManufacturer(form.manufacturer)) {
    return "本地模型无需填写";
  }
  if (isMossTtsNanoManufacturer(form.manufacturer)) {
    return "本地模型无需填写 API Key";
  }
  if (!isApiKeyRequiredFor(form.manufacturer, props.configType)) {
    return "本地 ai_voice_tts 可留空";
  }
  if (props.slotKey === "storyAvatarMattingModel" && form.manufacturer === "aliyun_imageseg") {
    return "AccessKeyId|AccessKeySecret";
  }
  if (props.slotKey === "storyAvatarMattingModel" && form.manufacturer === "tencent_ci") {
    return "SecretId|SecretKey";
  }
  return "请输入 API Key";
});
const apiKeyHint = computed(() => {
  if (props.configType === "text" && form.manufacturer === "lmstudio") {
    return "LM Studio 运行在本机时不需要 API Key，Base URL 默认可填 http://127.0.0.1:1234/v1。";
  }
  if (props.slotKey === "storyAvatarMattingModel" && form.manufacturer === "aliyun_imageseg") {
    return "阿里云视觉这里不是单个 token。请填写 AccessKeyId|AccessKeySecret，或填写 {\"accessKeyId\":\"...\",\"accessKeySecret\":\"...\"}。";
  }
  if (props.slotKey === "storyAvatarMattingModel" && form.manufacturer === "bria") {
    return "Bria 这里填写平台生成的 API token。";
  }
  if (props.slotKey === "storyAvatarMattingModel" && form.manufacturer === "tencent_ci") {
    return "腾讯云这里请填写 SecretId|SecretKey；Base URL 请填标准 COS 桶域名，例如 https://bucket-appid.cos.ap-shanghai.myqcloud.com。";
  }
  if (props.slotKey === "storyAvatarMattingModel" && form.manufacturer === "local_birefnet") {
    return "本地 BiRefNet 不需要 Base URL 或 API Key。首次选择会提示安装 Python 依赖和模型文件，安装完成后即可直接使用。";
  }
  if (props.slotKey === "storyAvatarMattingModel" && form.manufacturer === "local_modnet") {
    return "本地 MODNet 不需要 Base URL 或 API Key。首次选择会提示安装 Python 依赖和模型文件，安装完成后即可直接使用。";
  }
  if (props.slotKey?.startsWith("story") && isMossTtsNanoManufacturer(form.manufacturer)) {
    return "MOSS-TTS-Nano 本地模型不需要 Base URL 或 API Key。首次使用会自动下载并安装模型（约 700MB）。支持语音合成和声音克隆。";
  }
  return "";
});

watch(
  () => props.modelValue,
  (value) => {
    if (value) {
      store.ensureSettingsPanelData();
      keyword.value = "";
      selectedId.value = slotRows.value.some((item) => item.id === (props.selectedId ?? null)) ? (props.selectedId ?? null) : null;
    } else {
      // 弹窗关闭就停掉重新向量化的进度轮询，避免后台一直打接口
      stopBackfillPoll();
    }
  },
);

watch(
  () => props.selectedId,
  (value) => {
    selectedId.value = slotRows.value.some((item) => item.id === (value ?? null)) ? (value ?? null) : null;
  },
);

watch(
  () => [form.manufacturer, form.modelType, props.configType] as const,
  ([manufacturer, modelType, configType], [prevManufacturer, prevModelType]) => {
    const prevDefaultModel = defaultSlotModelName(prevManufacturer, prevModelType);
    if ((manufacturer !== prevManufacturer || modelType !== prevModelType) && (!editingId.value || !form.baseUrl.trim())) {
      form.baseUrl = defaultBaseUrlFor(manufacturer, configType, modelType);
    }
    if (
      manufacturer !== prevManufacturer ||
      modelType !== prevModelType
    ) {
      if (!editingId.value || !form.model.trim() || form.model === prevDefaultModel) {
        form.model = defaultSlotModelName(manufacturer, modelType);
      }
    }
  },
);

watch(
  () => form.manufacturer,
  async (value, oldValue) => {
    if (muteLocalManufacturerPrompt || props.slotKey !== "storyAvatarMattingModel" || !showEditor.value) {
      if (!isLocalAvatarMattingManufacturer(value)) {
        localAvatarMattingStatus.value = null;
      }
      return;
    }
    if (!isLocalAvatarMattingManufacturer(value)) {
      localAvatarMattingStatus.value = null;
      return;
    }
    try {
      const ready = await ensureLocalAvatarMattingInstalled(true);
      if (ready) {
        await refreshLocalAvatarMattingStatus();
        return;
      }
      muteLocalManufacturerPrompt = true;
      form.manufacturer = oldValue || defaultSlotManufacturer();
      queueMicrotask(() => {
        muteLocalManufacturerPrompt = false;
      });
    } catch (err) {
      store.state.notice = `本地头像分离模型安装失败: ${(err as Error).message}`;
      muteLocalManufacturerPrompt = true;
      form.manufacturer = oldValue || defaultSlotManufacturer();
      queueMicrotask(() => {
        muteLocalManufacturerPrompt = false;
      });
    }
  },
);

watch(
  () => form.manufacturer,
  async (value) => {
    stopMossTtsNanoPoll();
    stopQwen060Poll();
    stopMokaM3ePoll();
    const needsMokaM3e = isMokaM3eManufacturer(value);
    if (!isMossTtsNanoManufacturer(value) && !isQwen060Manufacturer(value) && !needsMokaM3e) {
      mossTtsNanoStatus.value = null;
      mossTtsNanoInstallState.value = "idle";
      qwen060Status.value = null;
      qwen060InstallState.value = "idle";
      mokaM3eStatus.value = null;
      mokaM3eInstallState.value = "idle";
      return;
    }
    if (!showEditor.value) return;
    if (isMossTtsNanoManufacturer(value)) {
      try {
        const s = await toonflowApi.postPublic<any>("/voice/mossTtsInstall/status", {});
        mossTtsNanoStatus.value = s;
        if (s?.status === "installing") {
          startMossTtsNanoPoll();
        } else {
          mossTtsNanoInstallState.value = "idle";
        }
      } catch {
        mossTtsNanoStatus.value = null;
        mossTtsNanoInstallState.value = "idle";
      }
    }
    if (isQwen060Manufacturer(value)) {
      try {
        const s = await toonflowApi.postPublic<any>("/ai/qwen060Install/status", {});
        qwen060Status.value = s;
        if (s?.status === "installing") {
          startQwen060Poll();
        } else {
          qwen060InstallState.value = "idle";
        }
      } catch {
        qwen060Status.value = null;
        qwen060InstallState.value = "idle";
      }
    }
  },
);

watch(showEditor, async (visible) => {
  if (!visible) {
    stopMossTtsNanoPoll();
    stopQwen060Poll();
    stopMokaM3ePoll();
    return;
  }
  // 打开编辑器时立即获取一次状态
  if (isMossTtsNanoManufacturer(form.manufacturer)) {
    try {
      const s = await toonflowApi.postPublic<any>("/voice/mossTtsInstall/status", {});
      mossTtsNanoStatus.value = s;
      if (s?.status === "installing") {
        startMossTtsNanoPoll();
      }
    } catch { /* noop */ }
  }
  // Qwen3-0.6B 安装状态
  if (isQwen060Manufacturer(form.manufacturer)) {
    try {
      const s = await toonflowApi.postPublic<any>("/ai/qwen060Install/status", {});
      qwen060Status.value = s;
      if (s?.status === "installing") {
        startQwen060Poll();
      }
    } catch { /* noop */ }
  }
  // 本地向量模型安装状态
  if (isMokaM3eManufacturer(form.manufacturer)) {
    try {
      const s = await toonflowApi.postPublic<any>("/ai/embedInstall/status", embedRequestBody());
      mokaM3eStatus.value = s;
      if (s?.status === "installing") {
        startMokaM3ePoll();
      }
    } catch { /* noop */ }
  }
});

// 向量模型槽位：切换模型后重新拉该模型的安装状态（不同模型各自一个安装目录）
watch(
  () => [showEditor.value, form.model] as const,
  async ([visible, model]) => {
    if (!visible || props.configType !== "embedding") return;
    if (!isMokaM3eManufacturer(form.manufacturer)) return;
    if (!String(model || "").trim()) return;
    stopMokaM3ePoll();
    try {
      const s = await toonflowApi.postPublic<any>("/ai/embedInstall/status", embedRequestBody());
      mokaM3eStatus.value = s;
      if (s?.status === "installing") {
        startMokaM3ePoll();
      } else {
        mokaM3eInstallState.value = "idle";
      }
    } catch {
      mokaM3eStatus.value = null;
      mokaM3eInstallState.value = "idle";
    }
  },
);

watch(
  () => [showEditor.value, form.manufacturer, form.model] as const,
  async ([visible, manufacturer, model]) => {
    syncModelPreset(model as string);
    if (!visible || !isLocalAvatarMattingManufacturer(manufacturer)) {
      if (!visible) {
        localAvatarMattingStatus.value = null;
        localAvatarMattingInstalling.value = false;
      }
      return;
    }
    try {
      await refreshLocalAvatarMattingStatus();
    } catch (err) {
      store.state.notice = `读取本地头像分离模型状态失败: ${(err as Error).message}`;
    }
  },
);

const rows = computed(() =>
  slotRows.value
    .filter((item) => {
      const q = keyword.value.trim().toLowerCase();
      if (!q) return true;
      return [
        item.manufacturer || "",
        item.model || "",
        item.baseUrl || "",
        item.modelType || "",
      ].some((text) => String(text).toLowerCase().includes(q));
    })
    .sort((a, b) => Number(b.createTime || 0) - Number(a.createTime || 0) || Number(b.id || 0) - Number(a.id || 0)),
);

let muteLocalManufacturerPrompt = false;

async function refreshLocalAvatarMattingStatus(): Promise<LocalAvatarMattingStatus | null> {
  if (!usesLocalAvatarMatting.value) {
    localAvatarMattingStatus.value = null;
    return null;
  }
  const status = await store.fetchLocalAvatarMattingStatus(form.manufacturer, form.model.trim());
  localAvatarMattingStatus.value = status;
  return status;
}

async function ensureLocalAvatarMattingInstalled(interactive = true): Promise<boolean> {
  if (!usesLocalAvatarMatting.value) return true;
  const status = await refreshLocalAvatarMattingStatus();
  if (!status) return false;
  if (status.status === "installed") return true;
  if (status.status === "installing") {
    store.state.notice = status.message || "本地头像分离模型安装中，请稍候";
    return false;
  }
  if (!status.canInstall) {
    throw new Error(status.message || "当前环境无法安装本地头像分离模型");
  }
  if (!interactive) return false;
  const confirmed = window.confirm(`${status.message || "首次使用需要安装本地头像分离模型。"}\n\n确认后会自动安装 Python 依赖和模型文件。`);
  if (!confirmed) return false;
  localAvatarMattingInstalling.value = true;
  store.state.notice = "正在安装本地头像分离模型，请稍候...";
  try {
    const installed = await store.installLocalAvatarMattingModel(form.manufacturer, form.model.trim());
    localAvatarMattingStatus.value = installed;
    store.state.notice = installed.message || "本地头像分离模型已安装";
    return installed.status === "installed";
  } finally {
    localAvatarMattingInstalling.value = false;
  }
}

async function installLocalAvatarMattingFromButton() {
  try {
    await ensureLocalAvatarMattingInstalled(true);
  } catch (err) {
    store.state.notice = `本地头像分离模型安装失败: ${(err as Error).message}`;
  }
}

async function installMossTtsNano(reinstall = false) {
  mossTtsNanoInstallState.value = "installing";
  try {
    await toonflowApi.postPublic("/voice/mossTtsInstall/install", { reinstall });
    startMossTtsNanoPoll();
  } catch (err) {
    store.state.notice = `MOSS-TTS-Nano 安装失败: ${(err as Error).message}`;
    mossTtsNanoInstallState.value = "idle";
  }
}

function stopMossTtsNanoPoll() {
  if (mossTtsNanoPollTimer) {
    clearInterval(mossTtsNanoPollTimer);
    mossTtsNanoPollTimer = null;
  }
}

async function stopMossTtsNano() {
  stopMossTtsNanoPoll();
  try {
    const s = await toonflowApi.postPublic<any>("/voice/mossTtsInstall/stop", {});
    mossTtsNanoStatus.value = s;
  } catch {
    // ignore
  }
  mossTtsNanoInstallState.value = "idle";
}

async function resetMossTtsNano() {
  stopMossTtsNanoPoll();
  try {
    const s = await toonflowApi.postPublic<any>("/voice/mossTtsInstall/reset", {});
    mossTtsNanoStatus.value = s;
  } catch {
    // ignore
  }
  mossTtsNanoInstallState.value = "idle";
}

async function startMossTtsNanoPoll() {
  if (mossTtsNanoPollTimer) return;
  mossTtsNanoInstallState.value = "polling";
  try {
    const s = await toonflowApi.postPublic<any>("/voice/mossTtsInstall/status", {});
    mossTtsNanoStatus.value = s;
    if (s?.status !== "installing") {
      mossTtsNanoInstallState.value = "idle";
      return;
    }
  } catch {
    mossTtsNanoInstallState.value = "idle";
    return;
  }
  mossTtsNanoPollTimer = setInterval(async () => {
    try {
      const s = await toonflowApi.postPublic<any>("/voice/mossTtsInstall/status", {});
      mossTtsNanoStatus.value = s;
      if (s?.status === "installed") {
        store.state.notice = "MOSS-TTS-Nano 安装完成！";
        stopMossTtsNanoPoll();
        mossTtsNanoInstallState.value = "idle";
      } else if (s?.status === "failed") {
        store.state.notice = `安装失败: ${s.message || "未知错误"}`;
        stopMossTtsNanoPoll();
        mossTtsNanoInstallState.value = "idle";
      } else if (s?.status === "not_installed") {
        stopMossTtsNanoPoll();
        mossTtsNanoInstallState.value = "idle";
      }
      // installing 继续轮询
    } catch {
      stopMossTtsNanoPoll();
      mossTtsNanoInstallState.value = "idle";
    }
  }, 3000);
}

// Qwen3-0.6B 本地安装
async function installQwen060(reinstall = false) {
  qwen060InstallState.value = "installing";
  try {
    await toonflowApi.postPublic("/ai/qwen060Install/install", { reinstall });
    startQwen060Poll();
  } catch (err) {
    store.state.notice = `Qwen3-0.6B 安装失败: ${(err as Error).message}`;
    qwen060InstallState.value = "idle";
  }
}

function stopQwen060Poll() {
  if (qwen060PollTimer) {
    clearInterval(qwen060PollTimer);
    qwen060PollTimer = null;
  }
}

async function stopQwen060() {
  stopQwen060Poll();
  try {
    const s = await toonflowApi.postPublic<any>("/ai/qwen060Install/stop", {});
    qwen060Status.value = s;
  } catch {
    // ignore
  }
  qwen060InstallState.value = "idle";
}

async function resetQwen060() {
  stopQwen060Poll();
  try {
    const s = await toonflowApi.postPublic<any>("/ai/qwen060Install/reset", {});
    qwen060Status.value = s;
  } catch {
    // ignore
  }
  qwen060InstallState.value = "idle";
}

async function startQwen060Poll() {
  if (qwen060PollTimer) return;
  qwen060InstallState.value = "polling";
  try {
    const s = await toonflowApi.postPublic<any>("/ai/qwen060Install/status", {});
    qwen060Status.value = s;
    if (s?.status !== "installing") {
      qwen060InstallState.value = "idle";
      return;
    }
  } catch {
    qwen060InstallState.value = "idle";
    return;
  }
  qwen060PollTimer = setInterval(async () => {
    try {
      const s = await toonflowApi.postPublic<any>("/ai/qwen060Install/status", {});
      qwen060Status.value = s;
      if (s?.status === "installed") {
        store.state.notice = "Qwen3-0.6B 安装完成！";
        stopQwen060Poll();
        qwen060InstallState.value = "idle";
      } else if (s?.status === "failed") {
        store.state.notice = `安装失败: ${s.message || "未知错误"}`;
        stopQwen060Poll();
        qwen060InstallState.value = "idle";
      } else if (s?.status === "not_installed") {
        stopQwen060Poll();
        qwen060InstallState.value = "idle";
      }
      // installing 继续轮询
    } catch {
      stopQwen060Poll();
      qwen060InstallState.value = "idle";
    }
  }, 3000);
}

// 本地向量模型安装（模型名来自表单；仅「向量模型」槽位会真正切换模型）
async function installMokaM3e(reinstall = false) {
  mokaM3eInstallState.value = "installing";
  try {
    await toonflowApi.postPublic("/ai/embedInstall/install", embedRequestBody({ reinstall }));
    startMokaM3ePoll();
  } catch (err) {
    store.state.notice = `本地向量模型安装失败: ${(err as Error).message}`;
    mokaM3eInstallState.value = "idle";
  }
}

function stopMokaM3ePoll() {
  if (mokaM3ePollTimer) {
    clearInterval(mokaM3ePollTimer);
    mokaM3ePollTimer = null;
  }
}

async function stopMokaM3e() {
  stopMokaM3ePoll();
  try {
    const s = await toonflowApi.postPublic<any>("/ai/embedInstall/stop", {});
    mokaM3eStatus.value = s;
  } catch { /* ignore */ }
  mokaM3eInstallState.value = "idle";
}

async function resetMokaM3e() {
  stopMokaM3ePoll();
  try {
    const s = await toonflowApi.postPublic<any>("/ai/embedInstall/reset", {});
    mokaM3eStatus.value = s;
  } catch { /* ignore */ }
  mokaM3eInstallState.value = "idle";
}

async function startMokaM3ePoll() {
  if (mokaM3ePollTimer) return;
  mokaM3eInstallState.value = "polling";
  try {
    const s = await toonflowApi.postPublic<any>("/ai/embedInstall/status", embedRequestBody());
    mokaM3eStatus.value = s;
    if (s?.status !== "installing") {
      mokaM3eInstallState.value = "idle";
      return;
    }
  } catch {
    mokaM3eInstallState.value = "idle";
    return;
  }
  mokaM3ePollTimer = setInterval(async () => {
    try {
      const s = await toonflowApi.postPublic<any>("/ai/embedInstall/status", embedRequestBody());
      mokaM3eStatus.value = s;
      if (s?.status === "installed") {
        store.state.notice = `${s.label || "本地向量模型"} 安装完成！`;
        stopMokaM3ePoll();
        mokaM3eInstallState.value = "idle";
      } else if (s?.status === "failed") {
        store.state.notice = `安装失败: ${s.message || "未知错误"}`;
        stopMokaM3ePoll();
        mokaM3eInstallState.value = "idle";
      } else if (s?.status === "not_installed") {
        stopMokaM3ePoll();
        mokaM3eInstallState.value = "idle";
      }
    } catch {
      stopMokaM3ePoll();
      mokaM3eInstallState.value = "idle";
    }
  }, 3000);
}

// ===== 角色记忆「重新向量化」 =====

/** 重新向量化任务状态（后端 /game/roleMemoryVectorBackfill） */
const backfillJob = ref<{
  running: boolean;
  mode: string | null;
  total: number;
  done: number;
  failed: number;
  provider: string;
  dim: number;
  lastError: string | null;
} | null>(null);
let backfillPollTimer: ReturnType<typeof setInterval> | null = null;

/** 拉一次任务状态 */
async function refreshBackfillStatus() {
  try {
    const s = await toonflowApi.postPublic<any>("/game/roleMemoryVectorBackfill/status", {});
    backfillJob.value = s;
    if (!s?.running) stopBackfillPoll();
  } catch {
    stopBackfillPoll();
  }
}

function stopBackfillPoll() {
  if (backfillPollTimer) {
    clearInterval(backfillPollTimer);
    backfillPollTimer = null;
  }
}

/**
 * 启动重新向量化。
 * - missing：只补 vec 为空的行（模型没变时用）；
 * - all：全量重算（★ 换了向量模型必须全量重算，不同模型向量空间不通用）。
 */
async function startBackfill(mode: "missing" | "all") {
  const tip = mode === "all"
    ? "全量重新向量化会用当前向量模型重算所有角色记忆的向量，可能需要几分钟。确定继续吗？"
    : "将只为缺失向量的角色记忆补算向量。确定继续吗？";
  if (!window.confirm(tip)) return;
  try {
    const result = await toonflowApi.postPublic<any>("/game/roleMemoryVectorBackfill", { mode });
    store.state.notice = `重新向量化已启动：${result.total} 行待处理（模型 ${result.provider}，${result.dim} 维）`;
    await refreshBackfillStatus();
    if (!backfillPollTimer) {
      backfillPollTimer = setInterval(refreshBackfillStatus, 2000);
    }
  } catch (err) {
    store.state.notice = `重新向量化启动失败: ${(err as Error).message}`;
  }
}

function applyModelPreset(value: string) {
  modelPreset.value = value;
  if (value !== "__custom__") {
    form.model = value;
    syncEmbeddingDim();
  }
}

/**
 * 向量模型：换了模型就同步默认维度。
 *
 * ★ 维度不能靠猜：后端读取侧按「BLOB 字节数 === dim * 4」判定这一行向量是不是当前模型产出的，
 *   维度填错会让已落库的向量全部变成解不出来的脏数据。
 */
function syncEmbeddingDim() {
  if (props.configType !== "embedding") return;
  const model = String(form.model || "").trim();
  if (!model) return;
  form.dim = defaultEmbeddingDimFor(model);
}

/** 向量模型请求体：只有「向量模型」槽位才带 model 去切换本地模型。
 *  意图分析师槽位（text 类型）仍走默认 m3e-small，不能把它的模型名传给后端切换。 */
function embedRequestBody(extra: Record<string, unknown> = {}): Record<string, unknown> {
  if (props.configType === "embedding" && String(form.model || "").trim()) {
    return { ...extra, model: String(form.model).trim() };
  }
  return { ...extra };
}

function normalizePriceInput(input: unknown): number {
  const value = Number(input || 0);
  if (!Number.isFinite(value) || value < 0) return 0;
  return Math.round(value * 1_000_000) / 1_000_000;
}

/**
 * 规范化「按字数分段」的字数输入：取正整数并 clamp 到 10~500，非法时回退默认 100
 */
function normalizeSegmentCharsInput(input: unknown): number {
  const value = Number(input);
  if (!Number.isFinite(value) || value <= 0) return 100;
  return Math.min(500, Math.max(10, Math.round(value)));
}

function formatPricePer1M(input: unknown, currency = "CNY"): string {
  const value = normalizePriceInput(input);
  if (value <= 0) return "-";
  return `${currency || "CNY"} ${value}/100万`;
}

function syncModelPreset(value?: string | null) {
  const model = String(value || form.model || "").trim();
  const options = modelDropdownOptions.value;
  modelPreset.value = options.some((item) => item.value === model) ? model : "__custom__";
}

function close() {
  emit("update:modelValue", false);
}

function useRecommendation() {
  if (!recommendation.value?.id) return;
  selectedId.value = recommendation.value.id;
}

function openCreate() {
  editingId.value = null;
  form.manufacturer = defaultSlotManufacturer();
  form.modelType = defaultSlotModelType();
  form.model = defaultSlotModelName(form.manufacturer, form.modelType);
  form.baseUrl = defaultBaseUrlFor(form.manufacturer, props.configType, form.modelType);
  form.apiKey = "";
  form.inputPricePer1M = 0;
  form.outputPricePer1M = 0;
  form.cacheReadPricePer1M = 0;
  form.currency = "CNY";
  form.reasoningEffort = "minimal";
  form.temperature = 0.3;
  form.topP = 0.5;
  form.remark = "";
  // 新增时分段配置给默认值：按标点符号 / 100 字
  form.segmentMode = "punctuation";
  form.segmentChars = 100;
  // 新增时调用模式默认非流式（存量行为不变）
  form.callMode = "non_stream";
  // 向量模型维度：按默认模型取（512）
  form.dim = defaultEmbeddingDimFor(form.model);
  localAvatarMattingStatus.value = null;
  syncModelPreset(form.model);
  showEditor.value = true;
}

function openEdit(row: ModelConfigItem) {
  editingId.value = row.id;
  // 语音克隆槽位直接使用 row 的厂商，其他槽位保持原有逻辑
  if (props.slotKey === "storyVoiceCloneModel") {
    form.manufacturer = row.manufacturer || "minimax";
  } else {
    form.manufacturer = isVoiceDesignSlot() && !isVoiceDesignManufacturer(row.manufacturer)
      ? defaultSlotManufacturer()
      : (row.manufacturer || "other");
  }
  form.modelType = isVoiceDesignSlot() || props.slotKey === "storyVoiceCloneModel"
    ? defaultSlotModelType()
    : (row.modelType || defaultSlotModelType());
  form.model = isVoiceDesignSlot() && !isVoiceDesignModel(row.model)
    ? defaultSlotModelName(form.manufacturer, form.modelType)
    : (row.model || "");
  form.baseUrl = row.baseUrl || defaultBaseUrlFor(form.manufacturer, props.configType, form.modelType);
  form.apiKey = row.apiKey || "";
  form.inputPricePer1M = normalizePriceInput(row.inputPricePer1M);
  form.outputPricePer1M = normalizePriceInput(row.outputPricePer1M);
  form.cacheReadPricePer1M = normalizePriceInput(row.cacheReadPricePer1M);
  form.currency = String(row.currency || "CNY").trim().toUpperCase() || "CNY";
  form.reasoningEffort = (String(row.reasoningEffort || "minimal").trim().toLowerCase() || "minimal") as "none" | "minimal" | "low" | "medium" | "high";
  form.temperature = Number.isFinite(Number(row.temperature)) ? Number(row.temperature) : 0.3;
  form.topP = Number.isFinite(Number(row.topP)) ? Number(row.topP) : 0.5;
  form.remark = String(row.remark || "").trim();
  // 回填分段配置：未配置（空/null）时显示默认值「按标点符号 / 100 字」
  form.segmentMode = row.segmentMode === "chars" ? "chars" : "punctuation";
  form.segmentChars = normalizeSegmentCharsInput(row.segmentChars);
  // 回填调用模式：未配置（空/null）按非流式显示
  form.callMode = row.callMode === "stream" ? "stream" : "non_stream";
  // 回填向量维度：存量配置没写维度时按模型名兜底（老配置只有 m3e-small 一种）
  form.dim = Number(row.dim) > 0 ? Math.round(Number(row.dim)) : defaultEmbeddingDimFor(form.model);
  localAvatarMattingStatus.value = null;
  syncModelPreset(form.model);
  showEditor.value = true;
}

async function submitEditor() {
  try {
    const manufacturer = form.manufacturer;
    const modelType = form.modelType;
    if (!form.model.trim()) {
      store.state.notice = "模型名称不能为空";
      return;
    }
    if (isApiKeyRequiredFor(manufacturer, props.configType) && !form.apiKey.trim()) {
      store.state.notice = "API Key 不能为空";
      return;
    }
    // 向量模型必须写清维度：后端按「BLOB 字节数 === dim * 4」判定向量是否可用
    if (props.configType === "embedding") {
      const dim = Math.round(Number(form.dim));
      if (!Number.isFinite(dim) || dim < 8 || dim > 8192) {
        store.state.notice = "向量维度必须是 8~8192 的整数（如 512 / 1024）";
        return;
      }
    }
    if (props.slotKey === "storyAvatarMattingModel" && isLocalAvatarMattingManufacturer(manufacturer)) {
      const ready = await ensureLocalAvatarMattingInstalled(true);
      if (!ready) return;
    }
    if (editingId.value) {
      await store.updateManagedModelConfig({
        id: editingId.value,
        type: props.configType,
        manufacturer,
        modelType,
        model: form.model.trim(),
        baseUrl: shouldShowBaseUrl.value ? form.baseUrl.trim() : "",
        apiKey: shouldShowApiKey.value ? form.apiKey.trim() : "",
        inputPricePer1M: shouldShowTokenPricing.value ? normalizePriceInput(form.inputPricePer1M) : 0,
        outputPricePer1M: shouldShowTokenPricing.value ? normalizePriceInput(form.outputPricePer1M) : 0,
        cacheReadPricePer1M: shouldShowTokenPricing.value ? normalizePriceInput(form.cacheReadPricePer1M) : 0,
        currency: shouldShowTokenPricing.value ? (String(form.currency || "CNY").trim().toUpperCase() || "CNY") : "CNY",
        reasoningEffort: shouldShowTokenPricing.value ? form.reasoningEffort : undefined,
        temperature: shouldShowTokenPricing.value ? form.temperature : undefined,
        topP: shouldShowTokenPricing.value ? form.topP : undefined,
        remark: form.remark.trim() || undefined,
        // 分段配置：仅语音合成（tts）类型提交；其他类型传 null 清掉残留值
        segmentMode: shouldShowSegmentConfig.value ? form.segmentMode : null,
        segmentChars: shouldShowSegmentConfig.value ? normalizeSegmentCharsInput(form.segmentChars) : null,
        // 调用模式：仅支持流式的组合提交；其他类型传 null 清掉残留值
        callMode: shouldShowCallMode.value ? form.callMode : null,
        // 向量维度：仅 embedding 类型提交；其他类型传 null 清掉残留值
        dim: props.configType === "embedding" ? Math.round(Number(form.dim)) : null,
      });
    } else {
      WebDebugLogUtil.log("[submitEditor] addManagedModelConfig", {
        configType: props.configType,
        slotKey: props.slotKey,
        manufacturer,
        modelType,
        formModel: form.model.trim(),
      });
      await store.addManagedModelConfig({
        type: props.configType,
        manufacturer,
        modelType,
        model: form.model.trim(),
        baseUrl: shouldShowBaseUrl.value ? form.baseUrl.trim() : "",
        apiKey: shouldShowApiKey.value ? form.apiKey.trim() : "",
        inputPricePer1M: shouldShowTokenPricing.value ? normalizePriceInput(form.inputPricePer1M) : 0,
        outputPricePer1M: shouldShowTokenPricing.value ? normalizePriceInput(form.outputPricePer1M) : 0,
        cacheReadPricePer1M: shouldShowTokenPricing.value ? normalizePriceInput(form.cacheReadPricePer1M) : 0,
        currency: shouldShowTokenPricing.value ? (String(form.currency || "CNY").trim().toUpperCase() || "CNY") : "CNY",
        reasoningEffort: shouldShowTokenPricing.value ? form.reasoningEffort : undefined,
        temperature: shouldShowTokenPricing.value ? form.temperature : undefined,
        topP: shouldShowTokenPricing.value ? form.topP : undefined,
        remark: form.remark.trim() || undefined,
        // 分段配置：仅语音合成（tts）类型提交；其他类型传 null 清掉残留值
        segmentMode: shouldShowSegmentConfig.value ? form.segmentMode : null,
        segmentChars: shouldShowSegmentConfig.value ? normalizeSegmentCharsInput(form.segmentChars) : null,
        // 调用模式：仅支持流式的组合提交；其他类型传 null 清掉残留值
        callMode: shouldShowCallMode.value ? form.callMode : null,
        // 向量维度：仅 embedding 类型提交；其他类型传 null 清掉残留值
        dim: props.configType === "embedding" ? Math.round(Number(form.dim)) : null,
      });
    }
    showEditor.value = false;
  } catch (err) {
    store.state.notice = `保存模型配置失败: ${(err as Error).message}`;
  }
}

async function removeRow(row: ModelConfigItem) {
  if (!window.confirm(`确定删除模型配置「${row.model || `配置${row.id}`}」吗？`)) return;
  await store.deleteManagedModelConfig(row.id);
  if (selectedId.value === row.id) {
    selectedId.value = null;
  }
}

async function testRow(row: ModelConfigItem) {
  testingId.value = row.id;
  try {
    const result = await store.testManagedModelConfig(row);
    testResult.kind = result.kind;
    testResult.content = result.content;
    testResult.title = `${manufacturerLabel(row.manufacturer || "")} / ${row.model || `配置${row.id}`}`;
    testResult.visible = true;
  } catch (err) {
    testResult.kind = "text";
    testResult.content = `错误: ${(err as Error)?.message || String(err)}`;
    testResult.title = `${manufacturerLabel(row.manufacturer || "")} / ${row.model || `配置${row.id}`}`;
    testResult.visible = true;
  } finally {
    testingId.value = null;
  }
}

async function confirmBinding() {
  try {
    if (!selectedId.value || !slotRows.value.some((row) => row.id === selectedId.value)) {
      store.state.notice = "请先选中一个模型配置";
      return;
    }
    const selectedRow = slotRows.value.find((row) => row.id === selectedId.value) || null;
    if (props.slotKey === "storyAvatarMattingModel" && selectedRow && isLocalAvatarMattingManufacturer(selectedRow.manufacturer)) {
      const status = await store.fetchLocalAvatarMattingStatus(selectedRow.manufacturer || "", selectedRow.model || "");
      if (status.status !== "installed") {
        if (!status.canInstall) {
          store.state.notice = status.message || "当前环境无法安装本地头像分离模型";
          return;
        }
        const confirmed = window.confirm(`${status.message || "本地头像分离模型尚未安装。"}\n\n确认后会自动安装，再继续绑定。`);
        if (!confirmed) return;
        localAvatarMattingInstalling.value = true;
        store.state.notice = "正在安装本地头像分离模型，请稍候...";
        try {
          const installed = await store.installLocalAvatarMattingModel(selectedRow.manufacturer || "", selectedRow.model || "");
          if (installed.status !== "installed") {
            store.state.notice = installed.message || "本地头像分离模型尚未安装完成";
            return;
          }
        } finally {
          localAvatarMattingInstalling.value = false;
        }
      }
    }
    await store.bindGameModel(props.slotKey, selectedId.value);
    emit("confirmed");
    close();
  } catch (err) {
    store.state.notice = `保存模型配置失败: ${(err as Error).message}`;
  }
}
</script>

<template>
  <div v-if="modelValue" class="modal-backdrop" @click.self="close">
    <section class="modal-panel settings-model-manager">
      <div class="modal-header settings-modal-header settings-manager-header">
          <div>
          <div class="modal-title">模型数据管理</div>
          <div class="settings-manager-subtitle">{{ slotLabel }} · {{ displayKindLabel(configType) }}</div>
        </div>
        <button class="icon-btn settings-close-x" type="button" aria-label="关闭" @click="close">×</button>
      </div>

      <div class="modal-body settings-manager-body">
        <div
          v-if="advisory || recommendation"
          class="settings-manager-recommend"
        >
          <div class="settings-manager-recommend-copy">
            <div class="settings-manager-recommend-title">当前建议</div>
            <div v-if="advisory" class="settings-manager-recommend-text">{{ advisory.text }}</div>
            <div v-if="recommendation" class="settings-manager-recommend-model">
              推荐模型：{{ manufacturerLabel(recommendation.manufacturer || '') }} / {{ recommendation.model || `配置${recommendation.id}` }}
            </div>
          </div>
          <button
            v-if="recommendation && selectedId !== recommendation.id"
            class="button settings-outline-btn"
            type="button"
            @click="useRecommendation"
          >
            选中推荐
          </button>
        </div>

        <div class="settings-manager-toolbar">
          <button class="button primary settings-solid-btn" type="button" @click="openCreate">+ 新增模型</button>
          <input v-model="keyword" class="input settings-manager-search" type="text" placeholder="搜索模型名称..." />
          <div class="settings-manager-count">共 {{ rows.length }} 个模型</div>
        </div>

        <!-- 向量模型专属：角色记忆重新向量化。
             两个按钮都是「维护已有数据」的动作，与模型列表无关，因此单独成块并各带一句说明，
             避免用户只看到按钮名不知道什么时候该点哪个。 -->
        <div v-if="configType === 'embedding'" class="settings-vector-panel">
          <div class="settings-vector-action">
            <button
              class="button settings-outline-btn"
              type="button"
              title="只给还没有向量的记忆补算向量，不修改已有向量"
              :disabled="backfillJob?.running"
              @click="startBackfill('missing')"
            >
              补齐缺失向量
            </button>
            <p class="settings-vector-action-desc">
              只给<b>还没有向量</b>的记忆补算（新写入的记忆、历史遗留的空值），已有向量原样保留。
              平时维护用这个，通常几秒完成。
            </p>
          </div>
          <div class="settings-vector-action">
            <button
              class="button settings-outline-btn"
              type="button"
              title="按当前选中的向量模型重算全部记忆向量"
              :disabled="backfillJob?.running"
              @click="startBackfill('all')"
            >
              全量重新向量化
            </button>
            <p class="settings-vector-action-desc">
              按<b>当前选中的向量模型</b>重算全部记忆向量。<b>换模型后必须点一次</b>，因为不同模型的
              向量空间不通用（旧向量会被判为脏数据丢弃）；耗时随记忆条数增长，几千条约半分钟。
            </p>
          </div>
          <div v-if="backfillJob" class="settings-vector-progress">
            {{
              backfillJob.running
                ? `向量化进行中 ${backfillJob.done}/${backfillJob.total}（失败 ${backfillJob.failed}）`
                : `上次任务：${backfillJob.done}/${backfillJob.total}（失败 ${backfillJob.failed}）`
            }}
            <span v-if="backfillJob.lastError"> · {{ backfillJob.lastError }}</span>
          </div>
        </div>

        <div class="settings-manager-table-wrap">
          <table class="settings-manager-table">
            <thead>
              <tr>
                <th>选中</th>
                <th>厂商</th>
                <th>备注</th>
                <th>类型</th>
                <th>模型名称</th>
                <th v-if="configType === 'embedding'">维度</th>
                <th>Base URL</th>
                <th>API Key</th>
                <th v-if="configType === 'text'">单价</th>
                <th>创建时间</th>
                <th>操作</th>
              </tr>
            </thead>
            <tbody>
              <tr v-for="row in rows" :key="row.id" :class="{ active: selectedId === row.id }" @click="selectedId = row.id">
                <td class="center">
                  <input :checked="selectedId === row.id" type="radio" name="settings-model-row" @change="selectedId = row.id" />
                </td>
                <td>
                  <span class="settings-manager-tag">{{ manufacturerLabel(row.manufacturer || "") }}</span>
                </td>
                <td class="settings-manager-remark">{{ row.remark || "-" }}</td>
                <td>
                  <span class="settings-manager-type">{{ displayKindLabel(row.type || configType) }}</span>
                  <span v-if="shouldShowModelType" class="settings-manager-model-type">{{ displayModelTypeLabel(row.modelType || defaultModelTypeFor(configType)) }}</span>
                </td>
                <td>{{ row.model || `配置${row.id}` }}</td>
                <td v-if="configType === 'embedding'">{{ row.dim || "-" }}</td>
                <td class="settings-manager-url">{{ row.baseUrl || "默认" }}</td>
                <td class="settings-manager-key">
                  <span>{{ visibleKeys[row.id] ? (row.apiKey || "") : "••••••••" }}</span>
                  <button class="settings-key-toggle" type="button" @click.stop="visibleKeys[row.id] = !visibleKeys[row.id]">
                    {{ visibleKeys[row.id] ? "隐藏" : "显示" }}
                  </button>
                </td>
                <td v-if="configType === 'text'" class="settings-manager-url">
                  <div>输入：{{ formatPricePer1M(row.inputPricePer1M, row.currency || 'CNY') }}</div>
                  <div>输出：{{ formatPricePer1M(row.outputPricePer1M, row.currency || 'CNY') }}</div>
                  <div>缓存：{{ formatPricePer1M(row.cacheReadPricePer1M, row.currency || 'CNY') }}</div>
                  <div>推理：{{ row.reasoningEffort || 'minimal' }}</div>
                </td>
                <td>{{ row.createTime ? new Date(row.createTime).toLocaleString("zh-CN", { hour12: false }) : "-" }}</td>
                <td>
                  <div class="settings-manager-actions">
                    <button class="button small settings-solid-btn" type="button" :disabled="testingId === row.id" @click.stop="testRow(row)">
                      {{ testingId === row.id ? "测试中" : "测试" }}
                    </button>
                    <button class="button small settings-outline-btn" type="button" @click.stop="openEdit(row)">编辑</button>
                    <button class="button small settings-danger-btn" type="button" @click.stop="removeRow(row)">删除</button>
                  </div>
                </td>
              </tr>
              <tr v-if="!rows.length">
                <td class="settings-manager-empty" :colspan="configType === 'text' || configType === 'embedding' ? 10 : 9">暂无模型配置</td>
              </tr>
            </tbody>
          </table>
        </div>
      </div>

      <div class="modal-actions">
        <button class="button settings-outline-btn" type="button" @click="close">取消</button>
        <button class="button primary settings-solid-btn" type="button" @click="confirmBinding">确认配置</button>
      </div>
    </section>
  </div>

  <div v-if="showEditor" class="modal-backdrop" @click.self="showEditor = false">
    <section class="modal-panel settings-account-modal">
      <div class="modal-header settings-modal-header">
        <div class="modal-title">{{ editingId ? "编辑模型" : "新增模型" }}</div>
        <button class="icon-btn settings-close-x" type="button" aria-label="关闭" @click="showEditor = false">×</button>
      </div>
      <div class="modal-body settings-account-body">
        <div class="field">
          <label>厂商</label>
            <select v-model="form.manufacturer" class="select">
              <option v-for="item in manufacturerOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
            </select>
          <a v-if="manufacturerWebsite(form.manufacturer)" :href="manufacturerWebsite(form.manufacturer)" class="settings-help-link" target="_blank" rel="noreferrer">
            点击获取厂商 API
          </a>
        </div>
        <div v-if="shouldShowModelType" class="field">
          <label>类型</label>
          <select v-model="form.modelType" class="select">
            <option v-for="item in modelTypeOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
          </select>
        </div>
        <div class="field">
          <label>模型</label>
          <template v-if="hasModelDropdown">
            <select
              v-model="modelPreset"
              class="select"
              @change="applyModelPreset(modelPreset)"
            >
              <option value="__custom__">手动输入模型标识</option>
              <option
                v-for="item in modelDropdownOptions"
                :key="item.value"
                :value="item.value"
              >
                {{ item.label }}
              </option>
            </select>
            <input
              v-model="form.model"
              class="input"
              type="text"
              placeholder="也可直接输入模型标识"
            />
            <div class="settings-field-hint">
              可先从下拉框选预设模型，也可以直接手动输入。
            </div>
            <!-- 语音克隆配置提示 -->
            <div v-if="props.slotKey === 'storyVoiceCloneModel'" class="settings-field-hint settings-hint--warn">
              <strong>注意：</strong>语音合成与语音克隆必须使用相同供应商和匹配的模型。<br>
              CosyVoice 音色只认该模型，换模型（包括 Qwen‑TTS）会导致音色无法使用。
            </div>
          </template>
          <input
            v-else
            v-model="form.model"
            class="input"
            type="text"
            placeholder="请输入模型标识"
          />
        </div>
        <!-- 向量模型维度：读取侧按「向量字节数 = 维度 × 4」判定，填错会把已存向量当脏数据丢弃 -->
        <div v-if="configType === 'embedding'" class="field">
          <label>向量维度</label>
          <input
            v-model.number="form.dim"
            class="input"
            type="number"
            min="8"
            max="8192"
            step="1"
          />
          <div class="settings-field-hint">
            必须与模型实际输出维度一致（m3e-small / gte-small-zh / bge-small-zh-v1.5 均为 512）。
            换模型后请点「全量重新向量化」，不同模型的向量空间不通用。
          </div>
        </div>
        <!-- 语音合成分段配置：控制待合成文本的切分方式（仅 tts 类型显示） -->
        <div v-if="shouldShowSegmentConfig" class="field">
          <label>分段</label>
          <select v-model="form.segmentMode" class="select">
            <option value="punctuation">按标点符号</option>
            <option value="chars">按字数</option>
          </select>
          <div v-if="form.segmentMode === 'chars'" class="segment-chars-row">
            <input
              v-model.number="form.segmentChars"
              class="input segment-chars-input"
              type="number"
              min="10"
              max="500"
              step="10"
            />
            <span class="segment-chars-unit">字</span>
          </div>
          <div class="settings-field-hint">
            {{ form.segmentMode === "chars" ? `文本攒到 ${normalizeSegmentCharsInput(form.segmentChars)} 字左右合成一次；默认 100 字。` : "每个标点句单独合成一次（默认）。" }}
          </div>
        </div>
        <!-- 语音合成调用模式：只有真正支持流式的组合（小米 mimo-v2.5-tts）才显示 -->
        <div v-if="shouldShowCallMode" class="field">
          <label>调用模式</label>
          <select v-model="form.callMode" class="select">
            <option value="non_stream">非流式</option>
            <option value="stream">流式</option>
          </select>
          <div class="settings-field-hint">
            {{ form.callMode === "stream"
              ? "边合成边播放：收到第一块音频就开始出声，首包更快（长台词体感最明显）；总合成时长不变，需要浏览器持续播放，失败会自动回落非流式。"
              : "整段合成完成后一次性返回音频（默认，最稳）。" }}
          </div>
        </div>
        <div v-if="usesLocalAvatarMatting" class="field">
          <label>本地安装</label>
          <div class="settings-local-model-card">
            <div class="settings-local-model-copy">
              <div class="settings-local-model-title">{{ localAvatarMattingTitle(form.manufacturer) }}</div>
              <div class="settings-local-model-text">
                {{ localAvatarMattingStatus?.message || '首次使用需要安装 Python 依赖和模型文件。' }}
              </div>
            </div>
            <button
              v-if="localAvatarMattingStatus?.status !== 'installed'"
              class="button settings-outline-btn"
              type="button"
              :disabled="localAvatarMattingInstalling || localAvatarMattingStatus?.canInstall === false"
              @click="installLocalAvatarMattingFromButton"
            >
              {{ localAvatarMattingInstalling ? '安装中' : (localAvatarMattingStatus?.status === 'failed' ? '重新安装' : '立即安装') }}
            </button>
          </div>
        </div>
        <div v-if="usesMossTtsNano" class="field">
          <label>本地安装</label>
          <div class="settings-local-model-card">
            <div class="settings-local-model-copy">
              <div class="settings-local-model-title">MOSS-TTS-Nano 本地模型（conda）</div>
              <div class="settings-local-model-text">
                {{ mossTtsNanoStatus?.message || '首次使用需要安装 Python 环境和模型文件。' }}
              </div>
            </div>
            <!-- 未安装：显示立即安装按钮 -->
            <button
              v-if="mossTtsNanoStatus?.status === 'not_installed' || mossTtsNanoStatus === null"
              class="button settings-outline-btn"
              type="button"
              :disabled="mossTtsNanoInstallState !== 'idle' || mossTtsNanoStatus?.canInstall === false"
              @click="installMossTtsNano(true)"
            >
              立即安装
            </button>
            <!-- 安装中/轮询中：显示停止 + 监听进度 -->
            <button
              v-else-if="mossTtsNanoStatus?.status === 'installing'"
              class="button settings-outline-btn"
              type="button"
              @click="stopMossTtsNano"
            >
              停止安装
            </button>
            <!-- 已安装：显示已安装状态 + 重新安装 -->
            <div v-else-if="mossTtsNanoStatus?.status === 'installed'" class="settings-local-model-actions">
              <button
                class="button settings-outline-btn settings-outline-btn--success"
                type="button"
                disabled
              >
                已安装
              </button>
              <button
                class="button settings-outline-btn"
                type="button"
                :disabled="mossTtsNanoInstallState !== 'idle'"
                @click="installMossTtsNano(true)"
              >
                重新安装
              </button>
            </div>
            <!-- 安装失败：显示重新安装 + 清除状态 -->
            <div v-else-if="mossTtsNanoStatus?.status === 'failed'" class="settings-local-model-actions">
              <button
                class="button settings-outline-btn"
                type="button"
                :disabled="mossTtsNanoInstallState !== 'idle'"
                @click="installMossTtsNano(true)"
              >
                重新安装
              </button>
              <button
                class="button settings-outline-btn settings-outline-btn--warn"
                type="button"
                @click="resetMossTtsNano"
              >
                清除状态
              </button>
            </div>
          </div>
        </div>
        <!-- Qwen3-0.6B 本地安装 -->
        <div v-if="usesQwen060" class="field">
          <label>本地安装</label>
          <div class="settings-local-model-card">
            <div class="settings-local-model-copy">
              <div class="settings-local-model-title">Qwen3-0.6B 本地模型</div>
              <div class="settings-local-model-text">
                {{ qwen060Status?.message || '首次使用需要安装模型文件。' }}
              </div>
            </div>
            <!-- 未安装：显示立即安装按钮 -->
            <button
              v-if="qwen060Status?.status === 'not_installed' || qwen060Status === null"
              class="button settings-outline-btn"
              type="button"
              :disabled="qwen060InstallState !== 'idle' || qwen060Status?.canInstall === false"
              @click="installQwen060(true)"
            >
              立即安装
            </button>
            <!-- 安装中/轮询中：显示停止 + 监听进度 -->
            <button
              v-else-if="qwen060Status?.status === 'installing'"
              class="button settings-outline-btn"
              type="button"
              @click="stopQwen060"
            >
              停止安装
            </button>
            <!-- 已安装：显示已安装状态 + 重新安装 -->
            <div v-else-if="qwen060Status?.status === 'installed'" class="settings-local-model-actions">
              <button
                class="button settings-outline-btn settings-outline-btn--success"
                type="button"
                disabled
              >
                已安装
              </button>
              <button
                class="button settings-outline-btn"
                type="button"
                :disabled="qwen060InstallState !== 'idle'"
                @click="installQwen060(true)"
              >
                重新安装
              </button>
            </div>
            <!-- 安装失败：显示重新安装 + 清除状态 -->
            <div v-else-if="qwen060Status?.status === 'failed'" class="settings-local-model-actions">
              <button
                class="button settings-outline-btn"
                type="button"
                :disabled="qwen060InstallState !== 'idle'"
                @click="installQwen060(true)"
              >
                重新安装
              </button>
              <button
                class="button settings-outline-btn settings-outline-btn--warn"
                type="button"
                @click="resetQwen060"
              >
                清除状态
              </button>
            </div>
          </div>
        </div>
        <!-- moka-m3e-small 本地向量模型安装 -->
        <div v-if="usesMokaM3e" class="field">
          <label>本地安装</label>
          <div class="settings-local-model-card">
            <div class="settings-local-model-copy">
              <div class="settings-local-model-title">{{ mokaM3eStatus?.label || form.model || '本地向量模型' }}</div>
              <div class="settings-local-model-text">
                {{ mokaM3eStatus?.message || '首次使用需要安装模型文件。' }}
              </div>
            </div>
            <!-- 未安装：显示立即安装按钮 -->
            <button
              v-if="mokaM3eStatus?.status === 'not_installed' || mokaM3eStatus === null"
              class="button settings-outline-btn"
              type="button"
              :disabled="mokaM3eInstallState !== 'idle' || mokaM3eStatus?.canInstall === false"
              @click="installMokaM3e(true)"
            >
              立即安装
            </button>
            <!-- 安装中/轮询中：显示停止 + 监听进度 -->
            <button
              v-else-if="mokaM3eStatus?.status === 'installing'"
              class="button settings-outline-btn"
              type="button"
              @click="stopMokaM3e"
            >
              停止安装
            </button>
            <!-- 已安装：显示已安装状态 + 重新安装 -->
            <div v-else-if="mokaM3eStatus?.status === 'installed'" class="settings-local-model-actions">
              <button
                class="button settings-outline-btn settings-outline-btn--success"
                type="button"
                disabled
              >
                已安装
              </button>
              <button
                class="button settings-outline-btn"
                type="button"
                :disabled="mokaM3eInstallState !== 'idle'"
                @click="installMokaM3e(true)"
              >
                重新安装
              </button>
            </div>
            <!-- 安装失败：显示重新安装 + 清除状态 -->
            <div v-else-if="mokaM3eStatus?.status === 'failed'" class="settings-local-model-actions">
              <button
                class="button settings-outline-btn"
                type="button"
                :disabled="mokaM3eInstallState !== 'idle'"
                @click="installMokaM3e(true)"
              >
                重新安装
              </button>
              <button
                class="button settings-outline-btn settings-outline-btn--warn"
                type="button"
                @click="resetMokaM3e"
              >
                清除状态
              </button>
            </div>
          </div>
        </div>
        <div v-if="shouldShowBaseUrl" class="field">
          <label>Base URL</label>
          <input v-model="form.baseUrl" class="input" type="text" placeholder="请输入 Base URL" />
        </div>
        <div v-if="shouldShowApiKey" class="field">
          <label>API Key</label>
          <input
            v-model="form.apiKey"
            class="input"
            type="password"
            :placeholder="apiKeyPlaceholder"
          />
          <div v-if="apiKeyHint" class="settings-field-hint">{{ apiKeyHint }}</div>
        </div>
        <template v-if="shouldShowTokenPricing">
          <div class="field">
            <label>输入单价</label>
            <input v-model.number="form.inputPricePer1M" class="input" type="number" min="0" step="0.000001" placeholder="按每100万 token 计价" />
          </div>
          <div class="field">
            <label>输出单价</label>
            <input v-model.number="form.outputPricePer1M" class="input" type="number" min="0" step="0.000001" placeholder="按每100万 token 计价" />
          </div>
          <div class="field">
            <label>缓存命中单价</label>
            <input v-model.number="form.cacheReadPricePer1M" class="input" type="number" min="0" step="0.000001" placeholder="按每100万 token 计价，可留0" />
          </div>
          <div class="field">
            <label>货币</label>
            <input v-model="form.currency" class="input" type="text" placeholder="默认 CNY" />
            <div class="settings-field-hint">单价单位统一按每 100 万 token 计算，金额日志会按这里的配置实时换算。</div>
          </div>
          <div class="field">
            <label>推理强度</label>
            <select v-model="form.reasoningEffort" class="select">
              <option v-for="item in reasoningEffortOptions" :key="item.value" :value="item.value">{{ item.label }}</option>
            </select>
            <div class="settings-field-hint">默认 minimal。仅文本模型生效，用于支持 reasoning_effort 的兼容接口。</div>
          </div>
          <div class="field">
            <label>温度 (temperature)</label>
            <input v-model.number="form.temperature" class="input" type="number" step="0.01" min="0" max="2" />
            <div class="settings-field-hint">默认 0.3。控制输出随机性，越高越随机。</div>
          </div>
          <div class="field">
            <label>采样率 (top_p)</label>
            <input v-model.number="form.topP" class="input" type="number" step="0.01" min="0" max="1" />
            <div class="settings-field-hint">默认 0.5。核采样概率阈值。</div>
          </div>
        </template>
        <div class="field">
          <label>备注</label>
          <textarea
            v-model="form.remark"
            class="textarea"
            rows="3"
            placeholder="可选，填写该模型的备注信息"
          />
        </div>
      </div>
      <div class="modal-actions">
        <button class="button settings-outline-btn" type="button" @click="showEditor = false">取消</button>
        <button class="button primary settings-solid-btn" type="button" :disabled="localAvatarMattingInstalling" @click="submitEditor">
          {{ localAvatarMattingInstalling ? '安装中' : '保存' }}
        </button>
      </div>
    </section>
  </div>

  <div v-if="testResult.visible" class="modal-backdrop" @click.self="testResult.visible = false">
    <section class="modal-panel settings-test-modal">
      <div class="modal-header settings-modal-header">
        <div class="modal-title">测试结果</div>
        <button class="icon-btn settings-close-x" type="button" aria-label="关闭" @click="testResult.visible = false">×</button>
      </div>
      <div class="modal-body settings-account-body">
        <div class="settings-test-title">{{ testResult.title }}</div>
        <template v-if="testResult.kind === 'text'">
          <div class="settings-test-text">{{ testResult.content }}</div>
        </template>
        <template v-else-if="testResult.kind === 'image'">
          <img class="settings-test-image" :src="testResult.content" alt="测试图片" />
        </template>
        <template v-else>
          <audio class="settings-test-audio" :src="testResult.content" controls autoplay />
        </template>
      </div>
    </section>
  </div>
</template>
