<script setup lang="ts">
import { computed, onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage, ElMessageBox } from 'element-plus'
import { request } from '../shared/messaging'
import { STATUS, STATUS_TEXT } from '../shared/constants'
import { DIRECT_FORMATS } from '../shared/formats'
import type { Task, TaskStatus, TaskType, LogEntry } from '../shared/types'
import { todayString } from '../shared/db'
import Options from '../options/Options.vue'

interface HeaderRow {
  key: string
  value: string
}

interface EditForm {
  name: string
  url: string
  type: TaskType
  headerRows: HeaderRow[]
}

const tasks = ref<Task[]>([])
const filter = ref('all')
const loading = ref(false)
const loadedOnce = ref(false)
const editDialog = ref(false)
const editId = ref<string | null>(null)
const editing = ref<EditForm>({ name: '', url: '', type: 'mp4', headerRows: [] })
const deleteDialog = ref(false)
const deletingTask = ref<Task | null>(null)
const deleteFiles = ref(false)
const commandDialog = ref(false)
const commandTask = ref<Task | null>(null)
const settingsVisible = ref(false)
const activeTab = ref('tasks')
const logDate = ref(todayString())
const logLevel = ref('')
const logTaskId = ref('')
const logs = ref<LogEntry[]>([])
const logLoading = ref(false)
const importInput = ref<HTMLInputElement | null>(null)
let timer = 0

const filteredTasks = computed(() => {
  if (filter.value === 'all') return tasks.value
  return tasks.value.filter((t) => String(t.status) === filter.value)
})

const hasAuthPause = computed(() =>
  tasks.value.some((t) => t.status === STATUS.Paused && (t.error || '').includes('保存目录')),
)

const activeCount = computed(
  () => tasks.value.filter((t) => t.status === STATUS.Running).length,
)

const waitingOrder = computed<Record<string, number>>(() => {
  const waiting = tasks.value
    .filter((t) => t.status === STATUS.Waiting)
    .sort((a, b) => (a.queuedAt ?? 0) - (b.queuedAt ?? 0))
  return Object.fromEntries(waiting.map((t, index) => [t.id, index + 1]))
})

function taskTypeLabel(type: TaskType): string {
  if (type === 'm3u8') return 'HLS'
  if (type === 'youtube') return 'YouTube'
  return 'MP4'
}

function taskTypeTag(type: TaskType): 'success' | 'primary' | 'danger' {
  if (type === 'm3u8') return 'success'
  if (type === 'youtube') return 'danger'
  return 'primary'
}

function statusType(status: TaskStatus): 'success' | 'info' | 'warning' | 'danger' | 'primary' {
  if (status === STATUS.Completed) return 'success'
  if (status === STATUS.Failed) return 'danger'
  if (status === STATUS.Paused) return 'warning'
  if (status === STATUS.Running) return 'primary'
  if (status === STATUS.Waiting) return 'primary'
  return 'info'
}

function formatSpeed(speed?: number): string {
  if (!speed || speed <= 0) return '-'
  if (speed < 1024 * 1024) return `${(speed / 1024).toFixed(1)} KB/s`
  return `${(speed / 1024 / 1024).toFixed(2)} MB/s`
}

function openOptions(): void {
  settingsVisible.value = true
}

const taskNames = computed<Record<string, string>>(() =>
  Object.fromEntries(tasks.value.map((task) => [task.id, task.name])),
)

function onTabChange(name: string | number): void {
  if (name === 'logs') void loadLogs()
}

async function loadLogs(): Promise<void> {
  logLoading.value = true
  try {
    logs.value = await request<LogEntry[]>('getLogs', {
      date: logDate.value,
      level: logLevel.value || undefined,
      taskId: logTaskId.value.trim() || undefined,
    })
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    logLoading.value = false
  }
}

function levelType(level: string): 'primary' | 'warning' | 'danger' {
  if (level === 'warn') return 'warning'
  if (level === 'error') return 'danger'
  return 'primary'
}

function formatTime(ts: number): string {
  return new Date(ts).toLocaleString()
}

async function refresh(): Promise<void> {
  if (!loadedOnce.value) loading.value = true
  try {
    tasks.value = await request<Task[]>('getTasks')
    loadedOnce.value = true
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    loading.value = false
  }
}

function onRuntimeMessage(msg: unknown): void {
  if (!msg || typeof msg !== 'object') return
  const message = msg as { type?: string; task?: Task; id?: string }
  if (message.type === 'taskUpdated' && message.task) {
    const index = tasks.value.findIndex((t) => t.id === message.task!.id)
    if (index >= 0) tasks.value[index] = message.task
    else tasks.value.unshift(message.task)
  } else if (message.type === 'taskDeleted' && message.id) {
    tasks.value = tasks.value.filter((t) => t.id !== message.id)
  } else if (message.type === 'tasksChanged') {
    void refresh()
  }
}

async function startAll(): Promise<void> {
  try {
    const count = await request<number>('startAll')
    ElMessage.success(`已启动 ${count} 个任务`)
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function pauseAll(): Promise<void> {
  try {
    await request('pauseAll')
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function startTask(task: Task): Promise<void> {
  try {
    await request('startTask', { id: task.id })
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function pauseTask(task: Task): Promise<void> {
  try {
    await request('pauseTask', { id: task.id })
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function prioritizeTask(task: Task): Promise<void> {
  try {
    await request('prioritizeTask', { id: task.id })
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function retryTask(task: Task): Promise<void> {
  try {
    await request('retryTask', { id: task.id })
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function redownload(task: Task): Promise<void> {
  try {
    await ElMessageBox.confirm('会先删除已下载的文件，然后回到未开始状态。继续？', '重新下载', {
      type: 'warning',
      confirmButtonText: '继续',
      cancelButtonText: '取消',
    })
    await request('redownload', { id: task.id })
    await refresh()
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function updateTitle(task: Task): Promise<void> {
  try {
    await request('updateTitle', { id: task.id })
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

async function clearFinished(): Promise<void> {
  try {
    await ElMessageBox.confirm('只删除任务记录，不删除已下载文件。继续？', '清空已结束', {
      type: 'warning',
      confirmButtonText: '清空',
      cancelButtonText: '取消',
    })
    const count = await request<number>('clearFinished')
    ElMessage.success(`已清空 ${count} 条记录`)
    await refresh()
  } catch (e) {
    if (e !== 'cancel') ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

function askDelete(task: Task): void {
  deletingTask.value = task
  deleteFiles.value = false
  deleteDialog.value = true
}

async function confirmDelete(): Promise<void> {
  if (!deletingTask.value) return
  try {
    await request('deleteTask', {
      id: deletingTask.value.id,
      deleteFiles: deleteFiles.value,
    })
    deleteDialog.value = false
    await refresh()
    ElMessage.success('已删除任务')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

function showCommand(task: Task): void {
  commandTask.value = task
  commandDialog.value = true
}

async function copyText(text: string): Promise<void> {
  try {
    await navigator.clipboard.writeText(text)
    ElMessage.success('已复制')
  } catch {
    ElMessage.error('复制失败')
  }
}

function newHeaderRows(header: Record<string, string>): HeaderRow[] {
  const rows = Object.entries(header || {}).map(([key, value]) => ({ key, value }))
  return rows.length ? rows : [{ key: '', value: '' }]
}

function openCreate(): void {
  editId.value = null
  editing.value = { name: '', url: '', type: 'mp4', headerRows: [{ key: '', value: '' }] }
  editDialog.value = true
}

function openEdit(task: Task): void {
  editId.value = task.id
  editing.value = {
    name: task.name,
    url: task.url,
    type: task.type,
    headerRows: newHeaderRows(task.header),
  }
  editDialog.value = true
}

function detectType(): void {
  const url = editing.value.url.toLowerCase()
  if (url.includes('.m3u8')) editing.value.type = 'm3u8'
  else if (url.includes('.mp4')) editing.value.type = 'mp4'
}

function addHeaderRow(): void {
  editing.value.headerRows.push({ key: '', value: '' })
}

function removeHeaderRow(index: number): void {
  editing.value.headerRows.splice(index, 1)
  if (!editing.value.headerRows.length) editing.value.headerRows.push({ key: '', value: '' })
}

async function saveTask(): Promise<void> {
  const name = editing.value.name.trim()
  const url = editing.value.url.trim()
  if (!url) {
    ElMessage.warning('请填写 URL')
    return
  }
  const header: Record<string, string> = {}
  for (const row of editing.value.headerRows) {
    const key = row.key.trim()
    if (key) header[key] = row.value
  }
  try {
    if (editId.value) {
      await request('updateTask', {
        id: editId.value,
        name,
        url,
        taskType: editing.value.type,
        header,
      })
    } else {
      await request('createTask', {
        payload: { name, url, type: editing.value.type, header },
      })
    }
    editDialog.value = false
    await refresh()
    ElMessage.success('已保存')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

function openImport(): void {
  importInput.value?.click()
}

async function onImportFile(event: Event): Promise<void> {
  const input = event.target as HTMLInputElement
  const file = input.files?.[0]
  input.value = ''
  if (!file) return
  try {
    const text = await file.text()
    const lines = text
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
    const items: Array<{ name: string; url: string; type: TaskType }> = []
    for (let i = 0; i + 1 < lines.length; i += 2) {
      const name = lines[i]
      const url = lines[i + 1]
      const type: TaskType = url.split('?')[0].toLowerCase().endsWith('.mp4') ? 'mp4' : 'm3u8'
      items.push({ name, url, type })
    }
    if (!items.length) {
      ElMessage.warning('文件里没有成对的任务')
      return
    }
    const count = await request<number>('importTasks', { items })
    ElMessage.success(`已导入 ${count} 个任务`)
    await refresh()
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

function formatPercent(task: Task): number {
  if (task.status === STATUS.Completed) return 100
  return Math.min(100, Math.max(0, Math.round(task.percent)))
}

onMounted(() => {
  void refresh()
  timer = window.setInterval(() => {
    void refresh()
    if (activeTab.value === 'logs') void loadLogs()
  }, 2500)
  chrome.runtime.onMessage.addListener(onRuntimeMessage)
})

onBeforeUnmount(() => {
  window.clearInterval(timer)
  chrome.runtime.onMessage.removeListener(onRuntimeMessage)
})
</script>

<template>
  <div class="task-page">
    <div class="page-header">
      <div>
        <div class="page-title">任务</div>
        <div class="muted">下载中 {{ activeCount }} 个 · 共 {{ tasks.length }} 个</div>
      </div>
      <el-button @click="openOptions">设置</el-button>
    </div>

    <el-tabs v-model="activeTab" @tab-change="onTabChange">
      <el-tab-pane label="任务" name="tasks">
        <el-alert
          v-if="hasAuthPause"
          type="warning"
          :closable="false"
          show-icon
          style="margin-bottom: 12px"
        >
          <template #title>
            保存目录需要重新授权，任务已暂停。
            <el-button link type="primary" @click="openOptions">去设置授权</el-button>
          </template>
        </el-alert>

        <div class="toolbar">
          <el-button type="primary" @click="startAll">开始下载</el-button>
          <el-button type="warning" plain @click="pauseAll">暂停全部</el-button>
          <el-button @click="openCreate">新建任务</el-button>
          <el-button @click="openImport">导入 task.txt</el-button>
          <el-button @click="clearFinished">清空已结束</el-button>
          <input ref="importInput" type="file" accept=".txt" style="display: none" @change="onImportFile" />
          <div class="spacer" />
          <el-select v-model="filter" style="width: 120px">
            <el-option label="全部" value="all" />
            <el-option
              v-for="(text, value) in STATUS_TEXT"
              :key="value"
              :label="text"
              :value="String(value)"
            />
          </el-select>
        </div>

        <el-table v-loading="loading" :data="filteredTasks" row-key="id" stripe>
          <el-table-column label="名称" min-width="240">
            <template #default="{ row }">
              <div class="task-name">{{ row.name }}</div>
              <div v-if="row.error" class="task-error">{{ row.error }}</div>
            </template>
          </el-table-column>
          <el-table-column label="URL" min-width="260">
            <template #default="{ row }">
              <div class="task-url" :title="row.url" @dblclick="copyText(row.url)">{{ row.url }}</div>
            </template>
          </el-table-column>
          <el-table-column label="类型" width="90">
            <template #default="{ row }">
              <el-tag size="small" :type="taskTypeTag(row.type)">
                {{ taskTypeLabel(row.type) }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="状态" width="100">
            <template #default="{ row }">
              <el-tag
                size="small"
                :type="statusType(row.status)"
                :effect="row.status === STATUS.Waiting ? 'plain' : 'light'"
              >
                {{ STATUS_TEXT[row.status] }}
              </el-tag>
            </template>
          </el-table-column>
          <el-table-column label="顺序" width="70" align="center">
            <template #default="{ row }">
              <span v-if="row.status === STATUS.Waiting">#{{ waitingOrder[row.id] }}</span>
              <span v-else class="muted">-</span>
            </template>
          </el-table-column>
          <el-table-column label="进度" width="180">
            <template #default="{ row }">
              <div v-if="row.status === STATUS.Running || row.status === STATUS.Completed" class="progress-cell">
                <el-progress
                  :percentage="formatPercent(row)"
                  :status="row.status === STATUS.Completed ? 'success' : undefined"
                  :stroke-width="8"
                />
              </div>
              <span v-else class="muted">-</span>
            </template>
          </el-table-column>
          <el-table-column label="速度" width="100">
            <template #default="{ row }">
              <span v-if="row.status === STATUS.Running">{{ formatSpeed(row.speed) }}</span>
              <span v-else class="muted">-</span>
            </template>
          </el-table-column>
          <el-table-column label="操作" min-width="240">
            <template #default="{ row }">
              <div class="actions">
                <el-button
                  v-if="row.status === STATUS.Pending || row.status === STATUS.Paused"
                  size="small"
                  type="primary"
                  @click="startTask(row)"
                >
                  {{ row.status === STATUS.Paused ? '继续' : '开始' }}
                </el-button>
                <el-button
                  v-if="row.status === STATUS.Waiting"
                  size="small"
                  type="success"
                  plain
                  @click="prioritizeTask(row)"
                >
                  优先
                </el-button>
                <el-button
                  v-if="row.status === STATUS.Running || row.status === STATUS.Waiting"
                  size="small"
                  @click="pauseTask(row)"
                >
                  暂停
                </el-button>
                <el-button v-if="row.status === STATUS.Failed" size="small" type="primary" @click="retryTask(row)">
                  重试
                </el-button>
                <el-button v-if="row.status === STATUS.Completed" size="small" @click="redownload(row)">
                  重新下载
                </el-button>
                <el-button
                  v-if="row.status !== STATUS.Running && row.type !== 'youtube'"
                  size="small"
                  @click="openEdit(row)"
                >
                  编辑
                </el-button>
                <el-button
                  v-if="row.status === STATUS.Pending && row.tabId != null && row.type !== 'youtube'"
                  size="small"
                  @click="updateTitle(row)"
                >
                  更新标题
                </el-button>
                <el-button v-if="row.command" size="small" type="warning" plain @click="showCommand(row)">
                  查看命令
                </el-button>
                <el-button
                  v-if="row.status !== STATUS.Running"
                  size="small"
                  type="danger"
                  plain
                  @click="askDelete(row)"
                >
                  删除
                </el-button>
              </div>
            </template>
          </el-table-column>
        </el-table>
      </el-tab-pane>

      <el-tab-pane label="日志" name="logs">
        <div class="log-toolbar">
          <el-date-picker
            v-model="logDate"
            type="date"
            value-format="YYYY-MM-DD"
            placeholder="日期"
            :clearable="false"
            style="width: 150px"
            @change="loadLogs"
          />
          <el-select v-model="logLevel" placeholder="级别" clearable style="width: 120px" @change="loadLogs">
            <el-option label="全部" value="" />
            <el-option label="信息" value="info" />
            <el-option label="警告" value="warn" />
            <el-option label="错误" value="error" />
          </el-select>
          <el-select
            v-model="logTaskId"
            placeholder="全部任务"
            clearable
            filterable
            style="width: 240px"
            @change="loadLogs"
          >
            <el-option
              v-for="task in tasks"
              :key="task.id"
              :label="task.name"
              :value="task.id"
            />
          </el-select>
          <el-button @click="loadLogs">刷新</el-button>
          <span class="muted">日志文件：logs/{{ logDate }}.log（保存在保存目录下）</span>
        </div>
        <el-table v-loading="logLoading" :data="logs" height="520" size="small" stripe>
          <el-table-column label="时间" width="170">
            <template #default="{ row }">{{ formatTime(row.ts) }}</template>
          </el-table-column>
          <el-table-column label="级别" width="80">
            <template #default="{ row }">
              <el-tag size="small" :type="levelType(row.level)">{{ row.level }}</el-tag>
            </template>
          </el-table-column>
          <el-table-column label="任务" width="180">
            <template #default="{ row }">
              <span class="muted">{{ taskNames[row.taskId] || row.taskId || '-' }}</span>
            </template>
          </el-table-column>
          <el-table-column label="内容" prop="message" min-width="420">
            <template #default="{ row }">
              <div class="log-message">{{ row.message }}</div>
            </template>
          </el-table-column>
        </el-table>
        <el-empty v-if="!logLoading && !logs.length" description="当天没有日志" :image-size="60" />
      </el-tab-pane>
    </el-tabs>

    <el-dialog v-model="editDialog" :title="editId ? '编辑任务' : '新建任务'" width="680px">
      <el-form label-width="80px">
        <el-form-item label="名称">
          <el-input v-model="editing.name" placeholder="留空则根据标题自动生成" />
        </el-form-item>
        <el-form-item label="URL" required>
          <el-input v-model="editing.url" placeholder="m3u8 或视频地址" @blur="detectType" />
        </el-form-item>
        <el-form-item label="类型">
          <el-select v-model="editing.type">
            <el-option label="M3U8" value="m3u8" />
            <el-option v-for="format in DIRECT_FORMATS" :key="format.type" :label="format.label" :value="format.type" />
          </el-select>
        </el-form-item>
        <el-form-item label="请求头">
          <div class="form-content">
            <table class="header-table">
              <thead>
                <tr>
                  <th style="width: 38%">Key</th>
                  <th>Value</th>
                  <th style="width: 50px"></th>
                </tr>
              </thead>
              <tbody>
                <tr v-for="(row, index) in editing.headerRows" :key="index">
                  <td><el-input v-model="row.key" size="small" placeholder="Referer" /></td>
                  <td><el-input v-model="row.value" size="small" placeholder="https://..." /></td>
                  <td><el-button size="small" text type="danger" @click="removeHeaderRow(index)">删</el-button></td>
                </tr>
              </tbody>
            </table>
            <el-button size="small" plain style="margin-top: 6px" @click="addHeaderRow">添加请求头</el-button>
            <div class="dialog-tip">Cookie 由浏览器自动携带；Referer/UA 会尽量重放。</div>
          </div>
        </el-form-item>
      </el-form>
      <template #footer>
        <el-button @click="editDialog = false">取消</el-button>
        <el-button type="primary" @click="saveTask">保存</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="deleteDialog" title="删除任务" width="440px">
      <div v-if="deletingTask">
        确定删除「{{ deletingTask.name }}」？
        <el-checkbox v-model="deleteFiles" style="display: block; margin-top: 12px">
          同时删除已下载文件和分片
        </el-checkbox>
        <div class="dialog-tip">默认只删任务记录，文件保留。</div>
      </div>
      <template #footer>
        <el-button @click="deleteDialog = false">取消</el-button>
        <el-button type="danger" @click="confirmDelete">删除</el-button>
      </template>
    </el-dialog>

    <el-dialog v-model="commandDialog" title="手动合并命令" width="760px">
      <template v-if="commandTask">
        <div class="muted">
          在保存目录的「{{ commandTask.taskDir || commandTask.name }}」文件夹里执行：
        </div>
        <div class="command-box" style="margin-top: 8px">{{ commandTask.command }}</div>
        <div class="dialog-tip">
          输出文件：{{ commandTask.outputName || commandTask.name + '.mp4' }}；源文件/分片已经留在任务文件夹里。
        </div>
      </template>
      <template #footer>
        <el-button @click="commandDialog = false">关闭</el-button>
        <el-button type="primary" @click="copyText(commandTask?.command || '')">复制命令</el-button>
      </template>
    </el-dialog>
    <el-dialog v-model="settingsVisible" title="设置" width="960px" top="5vh" class="settings-dialog">
      <Options />
    </el-dialog>
  </div>
</template>
