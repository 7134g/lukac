<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { request } from '../shared/messaging'
import type { Candidate, Config, Task } from '../shared/types'
import { STATUS } from '../shared/constants'

const tabId = ref<number | null>(null)
const tabTitle = ref('')
const candidates = ref<Candidate[]>([])
const tasks = ref<Task[]>([])
const config = ref<Config | null>(null)
const loading = ref(false)
const adding = ref('')
const addedUrls = ref<string[]>([])

const activeCount = computed(
  () =>
    tasks.value.filter(
      (t) => t.status === STATUS.Running || t.status === STATUS.Waiting || t.status === STATUS.Pending,
    ).length,
)

function formatSize(size?: number): string {
  if (!size) return ''
  if (size < 1024) return `${size} B`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`
  if (size < 1024 * 1024 * 1024) return `${(size / 1024 / 1024).toFixed(1)} MB`
  return `${(size / 1024 / 1024 / 1024).toFixed(2)} GB`
}

async function load(): Promise<void> {
  loading.value = true
  try {
    const [tab] = await chrome.tabs.query({ active: true, currentWindow: true })
    tabTitle.value = tab?.title || ''
    tabId.value = tab?.id ?? null
    config.value = await request<Config>('getConfig')
    tasks.value = await request<Task[]>('getTasks')
    candidates.value = tab?.id != null ? await request<Candidate[]>('getCandidates', { tabId: tab.id }) : []
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    loading.value = false
  }
}

async function toggleCapture(value: string | number | boolean): Promise<void> {
  try {
    config.value = await request<Config>('setConfig', {
      config: { captureEnabled: Boolean(value) },
    })
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function addCandidate(candidate: Candidate): Promise<void> {
  if (tabId.value == null) return
  adding.value = candidate.url
  try {
    await request<Task>('addCandidateTask', {
      tabId: tabId.value,
      candidate,
    })
    addedUrls.value = [...addedUrls.value, candidate.url]
    ElMessage.success('已加入任务列表，去任务页点“开始下载”')
    tasks.value = await request<Task[]>('getTasks')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    adding.value = ''
  }
}

function openTasks(): void {
  void chrome.tabs.create({ url: chrome.runtime.getURL('tasks.html') })
}

onMounted(() => {
  void load()
})
</script>

<template>
  <div class="popup">
    <div class="popup-header">
      <div class="popup-title">Luka 下载器</div>
      <div class="popup-actions">
        <el-button size="small" @click="load">刷新</el-button>
        <el-button size="small" @click="openTasks">任务页</el-button>
      </div>
    </div>

    <div class="popup-meta">
      <span>当前标签页：{{ tabTitle || '未知' }} · 待处理/下载中 {{ activeCount }} 个</span>
      <span class="popup-capture">
        捕获
        <el-switch
          size="small"
          :model-value="config?.captureEnabled ?? false"
          :disabled="!config"
          @change="toggleCapture"
        />
      </span>
    </div>

    <el-alert
      v-if="config && !config.captureEnabled"
      type="warning"
      :closable="false"
      show-icon
      title="捕获已关闭，当前不会发现新视频"
      style="margin-bottom: 10px"
    />

    <div v-loading="loading">
      <template v-if="candidates.length">
        <div v-for="candidate in candidates" :key="candidate.url" class="candidate">
          <div class="candidate-main">
            <div class="candidate-title">
              <el-tag size="small" :type="candidate.type === 'm3u8' ? 'success' : 'primary'">
                {{ candidate.type === 'm3u8' ? 'HLS' : 'MP4' }}
              </el-tag>
              <span class="muted" v-if="candidate.contentType">{{ candidate.contentType }}</span>
            </div>
            <div class="candidate-url" :title="candidate.url">{{ candidate.url }}</div>
          </div>
          <span v-if="candidate.size" class="candidate-size">{{ formatSize(candidate.size) }}</span>
          <el-button
            size="small"
            type="primary"
            :loading="adding === candidate.url"
            :disabled="addedUrls.includes(candidate.url)"
            @click="addCandidate(candidate)"
          >
            {{ addedUrls.includes(candidate.url) ? '已添加' : '添加' }}
          </el-button>
        </div>
      </template>
      <el-empty v-else description="当前标签页还没捕获到 m3u8 或常见视频，播放一会儿再刷新" :image-size="70" />
    </div>
  </div>
</template>
