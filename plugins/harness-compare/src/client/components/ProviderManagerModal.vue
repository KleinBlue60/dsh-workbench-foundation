<script setup lang="ts">
import { computed, nextTick, onMounted, ref } from 'vue'
import { AlertTriangle, CheckCircle2, RefreshCw, Server, Trash2, X, XCircle } from 'lucide-vue-next'
import type { ProviderSaveInput, PublicProviderProfile } from '../types.js'

const props = defineProps<{
  providers: PublicProviderProfile[]
  dshDetail: string
  onSaveProvider: (input: ProviderSaveInput) => Promise<void>
  onDeleteProvider: (id: string) => Promise<void>
  onTestProvider: (id: string) => Promise<{ ok: boolean; detail: string }>
  onFetchModels: (id: string) => Promise<void>
}>()

const emit = defineEmits<{
  (e: 'close'): void
}>()

const editingId = ref<string | undefined>(undefined)
const name = ref('')
const protocol = ref<ProviderSaveInput['protocol']>('openai-completions')
const baseUrl = ref('https://api.deepseek.com/v1')
const authMode = ref<ProviderSaveInput['authMode']>('env-var')
const envVar = ref('DEEPSEEK_API_KEY')
const localSecret = ref('')
const clearSecret = ref(false)
const modelsText = ref('deepseek-chat\ndeepseek-reasoner')
const formError = ref('')
const testResult = ref<Record<string, { ok: boolean; detail: string }>>({})
const testingIds = ref<Record<string, boolean>>({})
const busy = ref(false)
const closeBtnRef = ref<HTMLButtonElement | null>(null)

onMounted(() => {
  void nextTick(() => closeBtnRef.value?.focus())
})

const editingProvider = computed(() =>
  editingId.value ? props.providers.find((p) => p.id === editingId.value) : undefined,
)

const startNew = () => {
  editingId.value = undefined
  name.value = ''
  protocol.value = 'openai-completions'
  baseUrl.value = 'https://api.openai.com/v1'
  authMode.value = 'env-var'
  envVar.value = 'OPENAI_API_KEY'
  localSecret.value = ''
  clearSecret.value = false
  modelsText.value = 'gpt-4o\no3-mini'
  formError.value = ''
}

const editProvider = (p: PublicProviderProfile) => {
  if (p.isBuiltin) return
  editingId.value = p.id
  name.value = p.name
  protocol.value = p.protocol === 'dsh-builtin' ? 'openai-completions' : p.protocol
  baseUrl.value = p.baseUrl || ''
  authMode.value = p.authMode === 'dsh-managed' ? 'env-var' : p.authMode
  envVar.value = p.envVar || ''
  localSecret.value = ''
  clearSecret.value = false
  modelsText.value = p.models.map((m) => m.id).join('\n')
  formError.value = ''
}

const handleSave = async () => {
  formError.value = ''
  const trimmedName = name.value.trim()
  const trimmedUrl = baseUrl.value.trim()
  if (!trimmedName) {
    formError.value = '请填写渠道名称'
    return
  }
  if (!trimmedUrl || !/^https?:\/\/.+/i.test(trimmedUrl)) {
    formError.value = '请填写合法的 HTTP/HTTPS Base URL（例如 https://api.openai.com/v1）'
    return
  }
  if (authMode.value === 'env-var' && !envVar.value.trim()) {
    formError.value = '引用环境变量模式下请填写环境变量名（例如 OPENAI_API_KEY）'
    return
  }
  if (
    authMode.value === 'local-secret' &&
    !localSecret.value.trim() &&
    !(editingProvider.value?.hasStoredSecret && !clearSecret.value)
  ) {
    formError.value = '本地密钥模式下请填写 API Key（或切换其他鉴权方式）'
    return
  }

  const models = modelsText.value
    .split(/\r?\n|,/)
    .map((s) => s.trim())
    .filter(Boolean)
    .map((id) => ({ id, name: id }))

  if (models.length === 0) {
    formError.value = '请至少填写 1 个模型 ID'
    return
  }

  busy.value = true
  try {
    const shouldClearSecret =
      authMode.value !== 'local-secret' || Boolean(clearSecret.value && !localSecret.value)
    await props.onSaveProvider({
      id: editingId.value,
      name: trimmedName,
      protocol: protocol.value,
      baseUrl: trimmedUrl,
      authMode: authMode.value,
      envVar: authMode.value === 'env-var' ? envVar.value.trim() : undefined,
      localSecret: authMode.value === 'local-secret' ? localSecret.value : undefined,
      clearSecret: shouldClearSecret,
      models,
    })
    startNew()
  } catch (err) {
    formError.value = err instanceof Error ? err.message : String(err)
  } finally {
    busy.value = false
  }
}

const runTest = async (id: string) => {
  testingIds.value = { ...testingIds.value, [id]: true }
  try {
    testResult.value = {
      ...testResult.value,
      [id]: await props.onTestProvider(id),
    }
  } catch (err) {
    testResult.value = {
      ...testResult.value,
      [id]: {
        ok: false,
        detail: err instanceof Error ? err.message : String(err),
      },
    }
  } finally {
    testingIds.value = { ...testingIds.value, [id]: false }
  }
}
</script>

<template>
  <div
    class="hc-modal-backdrop"
    data-testid="hc-providers-backdrop"
    @click.self="emit('close')"
  >
    <div
      class="hc-modal dsh-card"
      role="dialog"
      aria-modal="true"
      aria-labelledby="hc-providers-modal-title"
      tabindex="-1"
      data-testid="hc-providers-modal"
    >
      <header class="hc-modal-head">
        <div class="hc-modal-title">
          <Server :size="15" />
          <span id="hc-providers-modal-title">模型渠道与密钥管理</span>
        </div>
        <button
          ref="closeBtnRef"
          type="button"
          class="icon-btn"
          data-testid="hc-providers-close"
          aria-label="关闭渠道管理弹窗"
          title="关闭 (Esc)"
          @click="emit('close')"
        >
          <X :size="15" />
        </button>
      </header>

      <div class="hc-modal-body">
        <div class="hc-dsh-banner">
          <strong>DSH 环境探测：</strong> {{ dshDetail }}
        </div>

        <div class="hc-prov-grid">
          <!-- Provider List -->
          <div class="hc-prov-list">
            <div class="hc-sub-head">
              <span>已注册渠道 ({{ providers.length }})</span>
              <button class="dsh-btn dsh-btn-sm" @click="startNew">+ 新增渠道</button>
            </div>

            <div v-for="p in providers" :key="p.id" class="hc-prov-card">
              <div class="hc-prov-top">
                <div>
                  <strong>{{ p.name }}</strong>
                  <span class="dsh-badge" style="margin-left: 6px">{{ p.protocol }}</span>
                  <span v-if="p.isBuiltin" class="dsh-badge">自动发现</span>
                </div>
                <div class="hc-prov-btns">
                  <button
                    class="dsh-btn dsh-btn-sm"
                    :disabled="Boolean(testingIds[p.id])"
                    @click="runTest(p.id)"
                  >
                    {{ testingIds[p.id] ? '测试中...' : '测试' }}
                  </button>
                  <button
                    v-if="!p.isBuiltin"
                    class="dsh-btn dsh-btn-sm"
                    title="拉取 /models"
                    @click="props.onFetchModels(p.id)"
                  >
                    <RefreshCw :size="12" />
                  </button>
                  <button v-if="!p.isBuiltin" class="dsh-btn dsh-btn-sm" @click="editProvider(p)">
                    编辑
                  </button>
                  <button
                    v-if="!p.isBuiltin"
                    class="dsh-btn dsh-btn-sm dsh-btn-danger"
                    @click="props.onDeleteProvider(p.id)"
                  >
                    <Trash2 :size="12" />
                  </button>
                </div>
              </div>

              <div class="hc-prov-meta dsh-mono">
                <span v-if="p.baseUrl">{{ p.baseUrl }} · </span>
                <span v-if="p.authMode === 'env-var'">环境变量: {{ p.envVar }}</span>
                <span v-else-if="p.authMode === 'local-secret'">
                  本地 SQLite 明文密钥(前端脱敏): {{ p.hasStoredSecret ? p.secretPreview : '未设置' }}
                </span>
                <span v-else>{{ p.authMode }}</span>
                <span> · {{ p.models.length }} 模型</span>
              </div>

              <div
                v-if="testResult[p.id]"
                class="hc-test-res"
                :data-ok="testResult[p.id]?.ok"
              >
                <CheckCircle2 v-if="testResult[p.id]?.ok" :size="12" class="hc-ic-ok" />
                <XCircle v-else :size="12" class="hc-ic-err" />
                <span>{{ testResult[p.id]?.detail }}</span>
              </div>
            </div>
          </div>

          <!-- Add / Edit Form -->
          <div class="hc-prov-form">
            <div class="hc-sub-head">
              <span>{{ editingId ? '编辑自定义渠道' : '添加自定义渠道' }}</span>
            </div>

            <div v-if="formError" class="hc-form-error">
              <AlertTriangle :size="13" />
              <span>{{ formError }}</span>
            </div>

            <label class="hc-field">
              <span>渠道名称</span>
              <input v-model="name" class="dsh-input" placeholder="如 OpenRouter / 本地 Ollama" />
            </label>

            <label class="hc-field">
              <span>协议类型</span>
              <select v-model="protocol" class="dsh-select">
                <option value="openai-completions">OpenAI Chat Completions (/v1)</option>
                <option value="openai-responses">OpenAI Responses API (/v1/responses)</option>
                <option value="anthropic-messages">Anthropic Messages (/v1)</option>
                <option value="google-generative-ai">Google Gemini API</option>
              </select>
            </label>

            <label class="hc-field">
              <span>Base URL</span>
              <input v-model="baseUrl" class="dsh-input dsh-mono" placeholder="https://api.openai.com/v1" />
            </label>

            <label class="hc-field">
              <span>鉴权方式（不写入 workbench.yml）</span>
              <select v-model="authMode" class="dsh-select">
                <option value="env-var">引用环境变量名（推荐，不落盘密钥）</option>
                <option value="local-secret">本地明文存 SQLite（前端与导出脱敏）</option>
                <option value="none">无密钥（如本地 Ollama）</option>
              </select>
            </label>

            <label v-if="authMode === 'env-var'" class="hc-field">
              <span>环境变量名</span>
              <input v-model="envVar" class="dsh-input dsh-mono" placeholder="OPENAI_API_KEY" />
            </label>

            <template v-if="authMode === 'local-secret'">
              <label class="hc-field">
                <span>API Key（{{ editingProvider?.hasStoredSecret ? '留空保留原密钥' : '输入密钥' }}）</span>
                <input v-model="localSecret" type="password" class="dsh-input dsh-mono" placeholder="sk-..." />
              </label>

              <label v-if="editingProvider?.hasStoredSecret" class="hc-clear-row">
                <input v-model="clearSecret" type="checkbox" />
                <span>清除已保存的本地密钥</span>
              </label>

              <div class="hc-sec-hint">
                安全提示：此模式将密钥以未加密明文保存在本机 <code>.workbench-data/workbench.db</code> 中（仅在接口返回与导出报告时脱敏）；对高敏生产密钥建议改用「引用环境变量名」。切换为其他鉴权方式会自动清除已保存的本地密钥。
              </div>
            </template>

            <label class="hc-field">
              <span>模型列表（每行一个模型 ID，至少 1 个）</span>
              <textarea v-model="modelsText" class="dsh-textarea dsh-mono" rows="4" />
            </label>

            <button class="dsh-btn dsh-btn-primary" :disabled="busy" @click="handleSave">
              {{ editingId ? '保存修改' : '保存并注册渠道' }}
            </button>
          </div>
        </div>
      </div>
    </div>
  </div>
</template>

<style scoped>
.hc-modal-backdrop {
  position: fixed;
  inset: 0;
  z-index: 70;
  background: rgba(15, 23, 42, 0.45);
  display: flex;
  align-items: center;
  justify-content: center;
  padding: 20px;
}

.hc-modal {
  width: min(880px, 100%);
  max-height: 86vh;
  display: flex;
  flex-direction: column;
  box-shadow: var(--dsw-alias-shadow-lg);
}

.hc-modal-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  padding: 12px 16px;
  border-bottom: 1px solid var(--dsw-alias-border-subtle);
}

.hc-modal-title {
  display: flex;
  align-items: center;
  gap: 8px;
  font-weight: 600;
  font-size: 14px;
}

.icon-btn {
  border: none;
  background: transparent;
  cursor: pointer;
  color: var(--dsw-alias-text-secondary);
}

.hc-modal-body {
  padding: 16px;
  overflow-y: auto;
  display: flex;
  flex-direction: column;
  gap: 12px;
}

.hc-dsh-banner {
  padding: 8px 12px;
  border-radius: var(--dsw-radius-md);
  background: var(--dsw-alias-bg-elevated);
  border: 1px solid var(--dsw-alias-border-subtle);
  font-size: 12px;
}

.hc-prov-grid {
  display: grid;
  grid-template-columns: 1.2fr 1fr;
  gap: 16px;
}

@media (max-width: 820px) {
  .hc-prov-grid {
    grid-template-columns: 1fr;
  }
}

.hc-prov-list,
.hc-prov-form {
  display: flex;
  flex-direction: column;
  gap: 8px;
  min-width: 0;
}

.hc-sub-head {
  display: flex;
  align-items: center;
  justify-content: space-between;
  font-weight: 600;
  font-size: 12.5px;
}

.hc-prov-card {
  padding: 10px;
  border-radius: var(--dsw-radius-md);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
  display: flex;
  flex-direction: column;
  gap: 5px;
}

.hc-prov-top {
  display: flex;
  align-items: center;
  justify-content: space-between;
  gap: 6px;
  flex-wrap: wrap;
}

.hc-prov-btns {
  display: flex;
  gap: 4px;
}

.hc-prov-meta {
  font-size: 11px;
  color: var(--dsw-alias-text-muted);
  word-break: break-all;
}

.hc-test-res {
  display: flex;
  align-items: center;
  gap: 5px;
  font-size: 11.5px;
  color: var(--dsw-alias-text-secondary);
}

.hc-test-res[data-ok='false'] {
  color: var(--dsw-alias-danger);
}

.hc-ic-ok {
  color: var(--dsw-alias-success);
  flex-shrink: 0;
}

.hc-ic-err {
  color: var(--dsw-alias-danger);
  flex-shrink: 0;
}

.hc-form-error {
  display: flex;
  align-items: center;
  gap: 6px;
  padding: 7px 10px;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-danger);
  background: var(--dsw-alias-bg-elevated);
  color: var(--dsw-alias-danger);
  font-size: 11.5px;
}

.hc-clear-row {
  display: flex;
  align-items: center;
  gap: 6px;
  font-size: 11.5px;
  color: var(--dsw-alias-text-secondary);
  cursor: pointer;
}

.hc-sec-hint {
  padding: 6px 8px;
  border-radius: var(--dsw-radius-sm);
  border: 1px solid var(--dsw-alias-border-subtle);
  background: var(--dsw-alias-bg-elevated);
  font-size: 11px;
  line-height: 1.45;
  color: var(--dsw-alias-text-muted);
}

.hc-field {
  display: flex;
  flex-direction: column;
  gap: 4px;
  font-size: 12px;
  min-width: 0;
}

.hc-field select,
.hc-field input,
.hc-field textarea {
  width: 100%;
  min-width: 0;
}
</style>
