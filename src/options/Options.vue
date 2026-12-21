<script setup lang="ts">
import { onBeforeUnmount, onMounted, ref } from 'vue'
import { ElMessage } from 'element-plus'
import { request } from '../shared/messaging'
import { DEFAULT_CONFIG } from '../shared/constants'
import { getDirStatus, pickSaveDir, requestSaveDirPermission } from '../core/fs'
import type { Config, DirStatus } from '../shared/types'

interface HeaderRow {
  key: string
  value: string
}

const config = ref<Config>({ ...DEFAULT_CONFIG })
const headerRows = ref<HeaderRow[]>([{ key: '', value: '' }])
const dirStatus = ref<DirStatus>({ name: '', permission: 'missing' })
const saving = ref(false)

function permissionText(permission: DirStatus['permission']): string {
  if (permission === 'granted') return '已授权'
  if (permission === 'denied') return '已拒绝'
  if (permission === 'prompt') return '需要重新授权'
  return '未选择'
}

async function loadConfig(): Promise<void> {
  config.value = await request<Config>('getConfig')
  const entries = Object.entries(config.value.defaultHeaders || {})
  headerRows.value = entries.length
    ? entries.map(([key, value]) => ({ key, value }))
    : [{ key: '', value: '' }]
}

async function loadDirStatus(): Promise<void> {
  dirStatus.value = await getDirStatus()
}

async function chooseDir(): Promise<void> {
  try {
    const handle = await pickSaveDir()
    const permission = await handle.queryPermission({ mode: 'readwrite' })
    dirStatus.value = { name: handle.name, permission }
    config.value.saveDirName = handle.name
    await request('setConfig', { config: { saveDirName: handle.name } })
    await request('resumeAuthPaused')
    await request('flushLogs').catch(() => {})
    ElMessage.success('保存目录已更新')
  } catch (e) {
    if ((e as DOMException)?.name !== 'AbortError') {
      ElMessage.error(e instanceof Error ? e.message : String(e))
    }
  }
}

async function reauthorize(): Promise<void> {
  try {
    const permission = await requestSaveDirPermission()
    await loadDirStatus()
    if (permission === 'granted') {
      const count = await request<number>('resumeAuthPaused')
      await request('flushLogs').catch(() => {})
      ElMessage.success(count ? `已授权，继续 ${count} 个任务` : '已授权')
    } else {
      ElMessage.warning('授权未完成')
    }
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  }
}

function addHeaderRow(): void {
  headerRows.value.push({ key: '', value: '' })
}

function removeHeaderRow(index: number): void {
  headerRows.value.splice(index, 1)
  if (!headerRows.value.length) headerRows.value.push({ key: '', value: '' })
}

async function save(): Promise<void> {
  saving.value = true
  try {
    const defaultHeaders: Record<string, string> = {}
    for (const row of headerRows.value) {
      const key = row.key.trim()
      if (key) defaultHeaders[key] = row.value
    }
    const next: Config = {
      ...config.value,
      defaultHeaders,
      saveDirName: dirStatus.value.name || config.value.saveDirName,
    }
    config.value = await request<Config>('setConfig', { config: next })
    ElMessage.success('设置已保存')
  } catch (e) {
    ElMessage.error(e instanceof Error ? e.message : String(e))
  } finally {
    saving.value = false
  }
}

function onRuntimeMessage(msg: unknown): void {
  if (!msg || typeof msg !== 'object') return
  const message = msg as { type?: string; config?: Config }
  if (message.type === 'configChanged' && message.config) {
    config.value = { ...config.value, ...message.config }
  }
}

onMounted(() => {
  void loadConfig()
  void loadDirStatus()
  chrome.runtime.onMessage.addListener(onRuntimeMessage)
})

onBeforeUnmount(() => {
  chrome.runtime.onMessage.removeListener(onRuntimeMessage)
})
</script>

<template>
  <div class="options-page">
    <div class="page-header">
      <div>
        <div class="page-title">Luka 设置</div>
        <div class="muted">下载目录、默认请求头、网络代理、并发和捕获</div>
      </div>
      <el-button @click="save" type="primary" :loading="saving">保存设置</el-button>
    </div>

    <el-card class="options-card" shadow="never">
      <template #header>
        <div class="form-row" style="margin-bottom: 0">
          <div class="form-label" style="padding-top: 0">保存目录</div>
          <div class="form-content">
            <el-tag :type="dirStatus.permission === 'granted' ? 'success' : 'warning'">
              {{ permissionText(dirStatus.permission) }}
            </el-tag>
            <span style="margin-left: 8px">{{ dirStatus.name || '还没有选择目录' }}</span>
          </div>
        </div>
      </template>
      <div class="form-row">
        <div class="form-label">目录</div>
        <div class="form-content">
          <el-button @click="chooseDir">选择目录</el-button>
          <el-button
            v-if="dirStatus.permission !== 'granted'"
            type="warning"
            plain
            :disabled="!dirStatus.name"
            @click="reauthorize"
          >
            重新授权
          </el-button>
          <div class="dialog-tip">
            Chrome 只显示文件夹名，不暴露完整路径；浏览器重启后可能需要重新授权。
          </div>
        </div>
      </div>
    </el-card>

    <el-card class="options-card" shadow="never">
      <template #header>默认请求头</template>
      <table class="header-table">
        <thead>
          <tr>
            <th style="width: 38%">Key</th>
            <th>Value</th>
            <th style="width: 50px"></th>
          </tr>
        </thead>
        <tbody>
          <tr v-for="(row, index) in headerRows" :key="index">
            <td><el-input v-model="row.key" size="small" placeholder="Referer" /></td>
            <td><el-input v-model="row.value" size="small" placeholder="https://..." /></td>
            <td><el-button size="small" text type="danger" @click="removeHeaderRow(index)">删</el-button></td>
          </tr>
        </tbody>
      </table>
      <el-button size="small" plain style="margin-top: 8px" @click="addHeaderRow">添加请求头</el-button>
      <div class="dialog-tip">任务自身的请求头会覆盖同名全局头；Cookie 由浏览器自动携带。</div>
    </el-card>

    <el-card class="options-card" shadow="never">
      <template #header>网络代理</template>
      <div class="form-row">
        <div class="form-label">开启代理</div>
        <div class="form-content">
          <el-switch v-model="config.proxyEnabled" />
        </div>
      </div>
      <div class="form-row" style="margin-bottom: 0">
        <div class="form-label">代理地址</div>
        <div class="form-content">
          <el-input
            v-model="config.proxyUrl"
            placeholder="http://127.0.0.1:7890 或 socks5://127.0.0.1:1080"
            clearable
          />
          <div class="dialog-tip">
            支持 HTTP 和 SOCKS5，不带协议时按 HTTP 处理；不支持用户名密码认证。开启后整个 Chrome
            的流量都会走该代理，关闭后恢复系统代理设置。
          </div>
        </div>
      </div>
    </el-card>

    <el-card class="options-card" shadow="never">
      <template #header>
        并发与捕获
      </template>
      <div class="form-row">
        <div class="form-label">最大并行任务数</div>
        <div class="form-content">
          <el-input-number v-model="config.maxConcurrentTasks" :min="1" :max="20" />
        </div>
      </div>
      <div class="form-row">
        <div class="form-label">每域名分片并发
        <i style="color: #C1CFDB">(控制下载速度)</i>
        </div>
        <div class="form-content">
          <el-input-number v-model="config.maxSegmentWorkers" :min="1" :max="20" />
        </div>
      </div>
      <div class="form-row">
        <div class="form-label">捕获开关</div>
        <div class="form-content">
          <el-switch v-model="config.captureEnabled" />
          <div class="dialog-tip">
            关闭后不再记录页面里的新候选，手动新建任务和已有下载不受影响。
          </div>
        </div>
      </div>
    </el-card>
  </div>
</template>
