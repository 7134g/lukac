<script setup lang="ts">
import { computed, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { request } from '../shared/messaging'
import type { Candidate, Config, Task, YoutubeChoice, YoutubeResolveResult } from '../shared/types'
import { STATUS } from '../shared/constants'
import { parseYoutubeVideoId } from '../core/youtube'

const tabId = ref<number | null>(null)
const tabTitle = ref('')
const tabUrl = ref('')
const candidates = ref<Candidate[]>([])
const tasks = ref<Task[]>([])
const config = ref<Config | null>(null)
const loading = ref(false)
const adding = ref('')
const addedUrls = ref<string[]>([])
const youtubeResolved = ref<YoutubeResolveResult | null>(null)
const youtubeLoading = ref(false)
const youtubeError = ref('')
const addingYoutubeChoice = ref('')
const addedYoutubeChoiceIds = ref<string[]>([])

const isYoutubePage = computed(() => !!parseYoutubeVideoId(tabUrl.value))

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
    tabUrl.value = tab?.url || ''
    tabId.value = tab?.id ?? null
    youtubeResolved.value = null
    youtubeError.value = ''
    addedYoutubeChoiceIds.value = []
    addingYoutubeChoice.value = ''
    config.value = await request<Config>('getConfig')
    tasks.value = await request<Task[]>('getTasks')
    candidates.value = tab?.id != null ? await request<Candidate[]>('getCandidates', { tabId: tab.id }) : []
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    loading.value = false
  }
}

async function resolveYoutube(): Promise<void> {
  if (tabId.value == null) return
  youtubeLoading.value = true
  youtubeError.value = ''
  try {
    youtubeResolved.value = await request<YoutubeResolveResult>('resolveYoutube', {
      tabId: tabId.value,
      pageUrl: tabUrl.value,
    })
  } catch (e) {
    youtubeResolved.value = null
    youtubeError.value = e instanceof Error ? e.message : String(e)
  } finally {
    youtubeLoading.value = false
  }
}

async function addYoutubeChoice(choice: YoutubeChoice): Promise<void> {
  if (tabId.value == null || !youtubeResolved.value) return
  addingYoutubeChoice.value = choice.id
  try {
    await request<Task>('createYoutubeTask', {
      tabId: tabId.value,
      pageUrl: tabUrl.value,
      videoId: youtubeResolved.value.videoId,
      title: youtubeResolved.value.title,
      duration: youtubeResolved.value.duration,
      choice,
      context: youtubeResolved.value.context,
    })
    addedYoutubeChoiceIds.value = [...addedYoutubeChoiceIds.value, choice.id]
    ElMessage.success('已加入任务列表，去任务页点“开始下载”')
    tasks.value = await request<Task[]>('getTasks')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    addingYoutubeChoice.value = ''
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
      <div v-if="isYoutubePage" class="youtube-box">
        <div class="youtube-head">
          <div>
            <div class="youtube-heading">YouTube 视频</div>
            <div class="muted">先在页面播放几秒，再解析当前视频（最高 720p，不支持直播/DRM/SABR 独占视频）</div>
          </div>
          <el-button
            size="small"
            type="primary"
            :loading="youtubeLoading"
            style="flex: none"
            @click="resolveYoutube"
          >
            解析当前视频
          </el-button>
        </div>
        <el-alert
          v-if="youtubeError"
          type="error"
          :closable="false"
          show-icon
          :title="youtubeError"
          style="margin-top: 8px"
        />
        <template v-if="youtubeResolved">
          <div class="youtube-video-title" :title="youtubeResolved.title">
            {{ youtubeResolved.title }}
          </div>
          <div
            v-for="choice in youtubeResolved.choices"
            :key="choice.id"
            class="candidate youtube-choice"
          >
            <div class="candidate-main">
              <div class="candidate-title">
                <el-tag size="small" :type="choice.mode === 'audio' ? 'warning' : 'success'">
                  {{ choice.mode === 'merge' ? '合并' : choice.mode === 'audio' ? '音频' : '单文件' }}
                </el-tag>
                <span>{{ choice.label }}</span>
              </div>
            </div>
            <el-button
              size="small"
              type="primary"
              :loading="addingYoutubeChoice === choice.id"
              :disabled="addedYoutubeChoiceIds.includes(choice.id)"
              @click="addYoutubeChoice(choice)"
            >
              {{ addedYoutubeChoiceIds.includes(choice.id) ? '已添加' : '添加' }}
            </el-button>
          </div>
        </template>
      </div>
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
      <el-empty
        v-else-if="!isYoutubePage"
        description="当前标签页还没捕获到 m3u8 或常见视频，播放一会儿再刷新"
        :image-size="70"
      />
    </div>
  </div>
</template>
