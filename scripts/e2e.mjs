// 端到端冒烟：真实 Chrome 加载 lukac，捕获并下载一个 HLS，再测 MP4 Range 续传。
// 用 OPFS 当作保存目录，绕过原生目录选择框；不覆盖 FSA 授权流程。
// 前置：npm run build，且本机装有 Chrome 152+（Extensions.loadUnpacked）。
import { spawn } from 'node:child_process'
import { createCipheriv } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import { createRequire } from 'node:module'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const require = createRequire(import.meta.url)

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const extensionPath = process.env.EXTENSION_PATH || path.join(root, 'lukac')
const userDataDir = path.join(os.tmpdir(), `luka-extension-e2e-${Date.now()}`)
const debugPort = Number(process.env.E2E_DEBUG_PORT || 9335)
const webPort = Number(process.env.E2E_WEB_PORT || 8123)
const secondWebPort = webPort + 1

if (!fs.existsSync(extensionPath)) {
  throw new Error(`扩展目录不存在：${extensionPath}，先跑 npm run build`)
}

const segment = fs.readFileSync(path.join(root, 'node_modules/mux.js/test/segments/test-segment.ts'))
const video = Buffer.alloc(200000, 0x5a)
const badSegment = Buffer.alloc(2000, 0x11)
const aesKey = Buffer.alloc(16, 0x42)
const aesIv = Buffer.alloc(16, 0)
const aesCipher = createCipheriv('aes-128-cbc', aesKey, aesIv)
const encryptedSegment = Buffer.concat([aesCipher.update(segment), aesCipher.final()])
let rangeSeen = ''
let mkvRangeSeen = ''
let segmentReferer = ''
let segmentUA = ''
const playlist =
  '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10,\ntest-segment.ts\n#EXT-X-ENDLIST\n'
const badPlaylist =
  '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXTINF:10,\nbad-segment.ts\n#EXT-X-ENDLIST\n'
const aesPlaylist =
  '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:10\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-KEY:METHOD=AES-128,URI="key.bin"\n#EXTINF:10,\naes.ts\n#EXT-X-ENDLIST\n'
const masterPlaylist =
  '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1000000,RESOLUTION=1280x720\naes.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000,RESOLUTION=1920x1080\naes.m3u8\n'
const page = `<!doctype html><html><head><title>Luka Test Page</title></head><body><script>
fetch('/playlist.m3u8').then(r => r.text()).then(t => { document.body.textContent = t })
</script></body></html>`

function makeYoutubeFixture() {
  const muxjs = require('mux.js')
  const transmuxer = new muxjs.mp4.Transmuxer({ remux: true })
  const chunks = []
  transmuxer.on('data', (seg) => {
    if (seg.initSegment) chunks.push(Buffer.from(seg.initSegment))
    if (seg.data) chunks.push(Buffer.from(seg.data))
  })
  transmuxer.push(new Uint8Array(segment.subarray(0, 16384)))
  transmuxer.flush()
  return Buffer.concat(chunks)
}
const ytFixture = makeYoutubeFixture()
const ytLarge = Buffer.alloc(5 * 1024 * 1024 + 123, 0x5a)
const ytBadAudio = Buffer.alloc(2048, 0x33)
const ytBuckets = new Map()

function ytBucket(name) {
  let bucket = ytBuckets.get(name)
  if (!bucket) {
    bucket = { ranges: [], referers: new Set(), userAgents: new Set(), secondChunkStarted: false }
    ytBuckets.set(name, bucket)
  }
  return bucket
}

function serveYtRange(req, res, pathname, data, options = {}) {
  const bucket = ytBucket(pathname)
  const rangeHeader = req.headers.range || ''
  bucket.ranges.push(rangeHeader)
  bucket.referers.add(req.headers.referer || '')
  bucket.userAgents.add(req.headers['user-agent'] || '')
  res.on('error', () => {})
  const match = /^bytes=(\d+)-(\d*)$/.exec(rangeHeader)
  if (!match) {
    res.writeHead(200, {
      'content-type': options.contentType || 'video/mp4',
      'content-length': data.length,
      'accept-ranges': 'bytes',
    })
    res.end(data)
    return
  }
  const start = Number(match[1])
  const requestedEnd = match[2] ? Number(match[2]) : data.length - 1
  if (start >= data.length || requestedEnd < start) {
    res.writeHead(416, { 'content-range': `bytes */${data.length}` })
    res.end()
    return
  }
  const end = Math.min(requestedEnd, data.length - 1)
  const body = data.subarray(start, end + 1)
  const delay = options.pauseOnSecond && start >= 2 * 1024 * 1024 ? 1500 : 0
  if (options.pauseOnSecond && start >= 2 * 1024 * 1024) bucket.secondChunkStarted = true
  const send = () => {
    if (res.writableEnded || res.destroyed) return
    res.writeHead(206, {
      'content-type': options.contentType || 'video/mp4',
      'content-length': body.length,
      'content-range': `bytes ${start}-${end}/${data.length}`,
      'accept-ranges': 'bytes',
    })
    res.end(body)
  }
  if (delay) setTimeout(send, delay)
  else send()
}

const server = http.createServer((req, res) => {
  if (req.url.startsWith('/playlist.m3u8')) {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'cache-control': 'no-store',
    })
    res.end(playlist)
  } else if (req.url.startsWith('/bad.m3u8')) {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'cache-control': 'no-store',
    })
    res.end(badPlaylist)
  } else if (req.url.startsWith('/master.m3u8')) {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'cache-control': 'no-store',
    })
    res.end(masterPlaylist)
  } else if (req.url.startsWith('/aes.m3u8')) {
    res.writeHead(200, {
      'content-type': 'application/vnd.apple.mpegurl',
      'cache-control': 'no-store',
    })
    res.end(aesPlaylist)
  } else if (req.url === '/key.bin') {
    res.writeHead(200, { 'content-type': 'application/octet-stream' })
    res.end(aesKey)
  } else if (req.url === '/aes.ts') {
    res.writeHead(200, { 'content-type': 'video/mp2t' })
    res.end(encryptedSegment)
  } else if (req.url === '/test-segment.ts') {
    segmentReferer = req.headers.referer || ''
    segmentUA = req.headers['user-agent'] || ''
    res.writeHead(200, { 'content-type': 'video/mp2t' })
    res.end(segment)
  } else if (req.url === '/bad-segment.ts') {
    res.writeHead(200, { 'content-type': 'video/mp2t' })
    res.end(badSegment)
  } else if (req.url === '/video.mp4' || req.url === '/video.mkv') {
    const rangeHeader = req.headers.range || ''
    if (req.url === '/video.mkv') mkvRangeSeen = rangeHeader
    else rangeSeen = rangeHeader
    const start = rangeHeader ? Number(/bytes=(\d+)-/.exec(rangeHeader)?.[1] || 0) : 0
    const contentType = req.url === '/video.mkv' ? 'video/x-matroska' : 'video/mp4'
    if (start > 0) {
      res.writeHead(206, {
        'content-type': contentType,
        'content-length': video.length - start,
        'content-range': `bytes ${start}-${video.length - 1}/${video.length}`,
        'accept-ranges': 'bytes',
      })
      res.end(video.subarray(start))
    } else {
      res.writeHead(200, {
        'content-type': contentType,
        'content-length': video.length,
        'accept-ranges': 'bytes',
      })
      res.end(video)
    }
  } else if (req.url.startsWith('/yt/')) {
    const pathname = req.url.split('?')[0]
    if (pathname === '/yt/progressive') {
      serveYtRange(req, res, pathname, ytLarge)
    } else if (pathname === '/yt/pause') {
      serveYtRange(req, res, pathname, ytLarge, { pauseOnSecond: true })
    } else if (pathname === '/yt/merge-video') {
      serveYtRange(req, res, pathname, ytFixture)
    } else if (pathname === '/yt/merge-video-ua') {
      serveYtRange(req, res, pathname, ytFixture)
    } else if (pathname === '/yt/merge-audio' || pathname === '/yt/audio-only') {
      serveYtRange(req, res, pathname, ytFixture, { contentType: 'audio/mp4' })
    } else if (pathname === '/yt/bad-audio') {
      serveYtRange(req, res, pathname, ytBadAudio, { contentType: 'audio/mp4' })
    } else {
      res.writeHead(404, { 'content-type': 'text/plain' })
      res.end('not found')
    }
  } else {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
  }
})
await new Promise((resolve) => server.listen(webPort, '127.0.0.1', resolve))

const secondServer = http.createServer((req, res) => {
  const pathname = (req.url || '').split('?')[0]
  if (pathname === '/yt/merge-audio-ua') {
    serveYtRange(req, res, pathname, ytFixture, { contentType: 'audio/mp4' })
  } else {
    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('not found')
  }
})
await new Promise((resolve) => secondServer.listen(secondWebPort, '127.0.0.1', resolve))

const chrome = spawn(
  chromePath,
  [
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=' + debugPort,
    '--remote-allow-origins=*',
    '--user-data-dir=' + userDataDir,
    '--window-position=-2000,-2000',
    '--window-size=900,700',
    'about:blank',
  ],
  { stdio: 'ignore' },
)

const sleep = (ms) => new Promise((r) => setTimeout(r, ms))

async function getJson(pathname) {
  const res = await fetch(`http://127.0.0.1:${debugPort}${pathname}`)
  if (!res.ok) throw new Error(`HTTP ${res.status} ${pathname}`)
  return res.json()
}

async function waitForVersion() {
  for (let i = 0; i < 80; i++) {
    try {
      return await getJson('/json/version')
    } catch {
      await sleep(250)
    }
  }
  throw new Error('CDP not ready')
}

async function cdp(wsUrl, method, params = {}) {
  const ws = new WebSocket(wsUrl)
  await new Promise((resolve, reject) => {
    ws.onopen = resolve
    ws.onerror = reject
  })
  ws.send(JSON.stringify({ id: 1, method, params }))
  const result = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('CDP timeout ' + method)), 15000)
    ws.onmessage = (event) => {
      const msg = JSON.parse(event.data)
      if (msg.id === 1) {
        clearTimeout(timer)
        resolve(msg)
      }
    }
  })
  ws.close()
  return result
}

async function openPage(url) {
  const res = await fetch(
    `http://127.0.0.1:${debugPort}/json/new?${encodeURIComponent(url)}`,
    { method: 'PUT' },
  )
  if (!res.ok) throw new Error('open page failed: ' + res.status)
  return res.json()
}

async function evalOn(wsUrl, expression) {
  const result = await cdp(wsUrl, 'Runtime.evaluate', {
    expression,
    awaitPromise: true,
    returnByValue: true,
  })
  if (result.result?.exceptionDetails) throw new Error(JSON.stringify(result.result.exceptionDetails))
  return result.result?.result?.value
}

async function waitForTask(wsUrl, tasksTarget, taskId, attempts = 40) {
  let task = null
  for (let i = 0; i < attempts; i++) {
    await sleep(300)
    const list = await evalOn(
      tasksTarget.webSocketDebuggerUrl,
      `chrome.runtime.sendMessage({target:'background',type:'getTasks'})`,
    )
    task = (list?.data || []).find((t) => t.id === taskId)
    if (task && [2, 3, 4].includes(task.status)) return task
  }
  return task
}

try {
  const version = await waitForVersion()
  const loaded = await cdp(version.webSocketDebuggerUrl, 'Extensions.loadUnpacked', {
    path: extensionPath,
  })
  const id = loaded.result?.id
  if (!id) throw new Error('load failed: ' + JSON.stringify(loaded))
  console.log('extension', id)

  const tasksTarget = await openPage(`chrome-extension://${id}/tasks.html`)
  await sleep(700)
  await evalOn(tasksTarget.webSocketDebuggerUrl, `chrome.runtime.sendMessage({target:'background',type:'ping'})`)
  await sleep(500)

  const testTarget = await openPage(`http://127.0.0.1:${webPort}/`)
  await sleep(800)
  await evalOn(testTarget.webSocketDebuggerUrl, `fetch('/playlist.m3u8?t=' + Date.now()).then(r => r.text())`)
  await sleep(1500)

  const tabs = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const tabs=await chrome.tabs.query({}); return tabs.map(t=>({id:t.id,url:t.url,title:t.title}))})()`,
  )
  const testTab = tabs.find((t) => t.url.startsWith(`http://127.0.0.1:${webPort}/`))
  if (!testTab) throw new Error('test tab not found')

  const candidatesRes = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'getCandidates',tabId:${testTab.id}})`,
  )
  const candidate = (candidatesRes?.data || []).find((c) => c.url.includes('playlist.m3u8'))
  if (!candidate) throw new Error('m3u8 candidate not captured')
  console.log('captured headers', Object.keys(candidate.headers || {}).join(', '))
  candidate.headers['User-Agent'] = 'Luka-E2E-UA'

  const addRes = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'addCandidateTask',tabId:${testTab.id},candidate:${JSON.stringify(candidate)}})`,
  )
  const task = addRes?.data
  if (!task?.id) throw new Error('task not created')

  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const db=await new Promise((res,rej)=>{const r=indexedDB.open('luka-extension'); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error)}); await new Promise((res,rej)=>{const tx=db.transaction('handles','readwrite'); tx.objectStore('handles').put({name:'saveDir',handle:root}); tx.oncomplete=res; tx.onerror=()=>rej(tx.error)}); return true})()`,
  )
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'startTask',id:${JSON.stringify(task.id)}})`,
  )
  const hlsTask = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, task.id)
  if (!hlsTask || hlsTask.status !== 2) throw new Error('hls task not completed: ' + hlsTask?.error)

  const output = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const entries=[]; for await (const [name,handle] of root.entries()) entries.push([name,handle.kind]); const fh=await root.getFileHandle(${JSON.stringify(hlsTask.outputName)}); const f=await fh.getFile(); const head=[...new Uint8Array(await f.slice(0,16).arrayBuffer())]; return {entries,size:f.size,head};})()`,
  )
  const brand = String.fromCharCode(...output.head.slice(4, 8))
  if (output.size <= 0 || brand !== 'ftyp') throw new Error('hls output is not fMP4')
  if (segmentReferer !== `http://127.0.0.1:${webPort}/`) {
    throw new Error('segment referer missing: ' + segmentReferer)
  }
  if (segmentUA !== 'Luka-E2E-UA') {
    throw new Error('segment user-agent missing: ' + segmentUA)
  }
  console.log('HLS OK', output.size, 'bytes')

  const partialB64 = video.subarray(0, 1000).toString('base64')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const fh=await root.getFileHandle('MP4 Test.mp4',{create:true}); const w=await fh.createWritable(); await w.write(Uint8Array.from(atob(${JSON.stringify(partialB64)}),c=>c.charCodeAt(0))); await w.close(); return true})()`,
  )
  const mp4Create = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'createTask',payload:{name:'MP4 Test',url:'http://127.0.0.1:${webPort}/video.mp4',type:'mp4',header:{}}})`,
  )
  const mp4Task = mp4Create?.data
  if (!mp4Task?.id) throw new Error('mp4 task not created')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'startTask',id:${JSON.stringify(mp4Task.id)}})`,
  )
  const mp4Final = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, mp4Task.id)
  if (!mp4Final || mp4Final.status !== 2) throw new Error('mp4 task not completed: ' + mp4Final?.error)
  if (rangeSeen !== 'bytes=1000-') throw new Error('range not resumed: ' + rangeSeen)
  const mp4Output = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const fh=await root.getFileHandle('MP4 Test.mp4'); const f=await fh.getFile(); const mid=new Uint8Array(await f.slice(1000,1001).arrayBuffer()); const last=new Uint8Array(await f.slice(f.size-1,f.size).arrayBuffer()); return {size:f.size,mid:mid[0],last:last[0]};})()`,
  )
  if (mp4Output.size !== video.length || mp4Output.mid !== 0x5a || mp4Output.last !== 0x5a) {
    throw new Error('mp4 output mismatch: ' + JSON.stringify(mp4Output))
  }
  console.log('MP4 Range OK', mp4Output.size, 'bytes')

  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const fh=await root.getFileHandle('MKV Test.mkv',{create:true}); const w=await fh.createWritable(); await w.write(Uint8Array.from(atob(${JSON.stringify(partialB64)}),c=>c.charCodeAt(0))); await w.close(); return true})()`,
  )
  const mkvCreate = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'createTask',payload:{name:'MKV Test',url:'http://127.0.0.1:${webPort}/video.mkv',type:'mkv',header:{}}})`,
  )
  const mkvTask = mkvCreate?.data
  if (!mkvTask?.id) throw new Error('mkv task not created')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'startTask',id:${JSON.stringify(mkvTask.id)}})`,
  )
  const mkvFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, mkvTask.id)
  if (!mkvFinal || mkvFinal.status !== 2) throw new Error('mkv task not completed: ' + mkvFinal?.error)
  if (mkvFinal.outputName !== 'MKV Test.mkv') throw new Error('mkv extension wrong: ' + mkvFinal.outputName)
  if (mkvRangeSeen !== 'bytes=1000-') throw new Error('mkv range not resumed: ' + mkvRangeSeen)
  const mkvSize = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const fh=await root.getFileHandle('MKV Test.mkv'); const f=await fh.getFile(); return f.size})()`,
  )
  if (mkvSize !== video.length) throw new Error('mkv output mismatch: ' + mkvSize)
  console.log('MKV Range OK', mkvSize, 'bytes')

  const aesCreate = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'createTask',payload:{name:'AES Test',url:'http://127.0.0.1:${webPort}/aes.m3u8',type:'m3u8',header:{}}})`,
  )
  const aesTask = aesCreate?.data
  if (!aesTask?.id) throw new Error('aes task not created')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'startTask',id:${JSON.stringify(aesTask.id)}})`,
  )
  const aesFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, aesTask.id)
  if (!aesFinal || aesFinal.status !== 2) throw new Error('aes task not completed: ' + aesFinal?.error)
  const aesOutput = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const fh=await root.getFileHandle(${JSON.stringify(aesFinal.outputName)}); const f=await fh.getFile(); const head=[...new Uint8Array(await f.slice(0,8).arrayBuffer())]; return {size:f.size,head};})()`,
  )
  if (aesOutput.size <= 0 || String.fromCharCode(...aesOutput.head.slice(4, 8)) !== 'ftyp') {
    throw new Error('aes output is not fMP4')
  }
  console.log('AES OK', aesOutput.size, 'bytes')

  const masterAdd = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'addCandidateTask',tabId:${testTab.id},candidate:{url:'http://127.0.0.1:${webPort}/master.m3u8',type:'m3u8',headers:{},createdAt:Date.now()}})`,
  )
  const masterTask = masterAdd?.data
  if (!masterTask?.id) throw new Error('master task not created')
  if (!masterTask.name.includes('1080p')) throw new Error('master resolution name missing: ' + masterTask.name)
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'startTask',id:${JSON.stringify(masterTask.id)}})`,
  )
  const masterFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, masterTask.id)
  if (!masterFinal || masterFinal.status !== 2) throw new Error('master task not completed: ' + masterFinal?.error)
  const masterOutput = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const fh=await root.getFileHandle(${JSON.stringify(masterFinal.outputName)}); const f=await fh.getFile(); const head=[...new Uint8Array(await f.slice(0,8).arrayBuffer())]; return {size:f.size,head};})()`,
  )
  if (masterOutput.size <= 0 || String.fromCharCode(...masterOutput.head.slice(4, 8)) !== 'ftyp') {
    throw new Error('master output is not fMP4')
  }
  console.log('Master OK', masterFinal.name, masterOutput.size, 'bytes')

  const badCreate = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'createTask',payload:{name:'Bad Test',url:'http://127.0.0.1:${webPort}/bad.m3u8',type:'m3u8',header:{}}})`,
  )
  const badTask = badCreate?.data
  if (!badTask?.id) throw new Error('bad task not created')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'startTask',id:${JSON.stringify(badTask.id)}})`,
  )
  const badFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, badTask.id)
  if (!badFinal || badFinal.status !== 3) throw new Error('bad task should fail: ' + JSON.stringify(badFinal))
  if (!String(badFinal.command || '').includes('ffmpeg')) throw new Error('missing ffmpeg command')
  const artifacts = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const root=await navigator.storage.getDirectory(); const dir=await root.getDirectoryHandle('Bad Test'); const names=[]; for await (const [name,handle] of dir.entries()) names.push(name); const text=await (await (await dir.getFileHandle('segments.txt')).getFile()).text(); return {names,text};})()`,
  )
  if (!artifacts.names.includes('000000.ts') || !artifacts.names.includes('segments.txt')) {
    throw new Error('failure artifacts missing: ' + JSON.stringify(artifacts))
  }
  if (!artifacts.text.includes('000000.ts')) throw new Error('window list missing segment')
  console.log('Failure path OK', badFinal.command)

  const opfsFileStat = async (filePath) => {
    const parts = filePath.split('/')
    return evalOn(
      tasksTarget.webSocketDebuggerUrl,
      `(async()=>{const root=await navigator.storage.getDirectory(); const parts=${JSON.stringify(parts)}; let dir=root; for(let i=0;i<parts.length-1;i++) dir=await dir.getDirectoryHandle(parts[i]); try { const fh=await dir.getFileHandle(parts[parts.length-1]); const f=await fh.getFile(); return {exists:true,size:f.size,head:[...new Uint8Array(await f.slice(0,8).arrayBuffer())]}; } catch(e){ if(e && e.name==='NotFoundError') return {exists:false}; throw e } })()`,
    )
  }
  const opfsDirExists = async (dirPath) => {
    const parts = dirPath.split('/')
    return evalOn(
      tasksTarget.webSocketDebuggerUrl,
      `(async()=>{const root=await navigator.storage.getDirectory(); const parts=${JSON.stringify(parts)}; let dir=root; try { for(const part of parts) dir=await dir.getDirectoryHandle(part); return true; } catch(e){ if(e && e.name==='NotFoundError') return false; throw e } })()`,
    )
  }
  const readOpfsBase64 = async (filePath) => {
    const parts = filePath.split('/')
    return evalOn(
      tasksTarget.webSocketDebuggerUrl,
      `(async()=>{const root=await navigator.storage.getDirectory(); const parts=${JSON.stringify(parts)}; let dir=root; for(let i=0;i<parts.length-1;i++) dir=await dir.getDirectoryHandle(parts[i]); const fh=await dir.getFileHandle(parts[parts.length-1]); const f=await fh.getFile(); const buf=new Uint8Array(await f.arrayBuffer()); let s=''; const step=0x8000; for(let i=0;i<buf.length;i+=step) s+=String.fromCharCode(...buf.subarray(i,i+step)); return btoa(s);})()`,
    )
  }
  const seedYoutubeTask = async (task) => {
    await evalOn(
      tasksTarget.webSocketDebuggerUrl,
      `(async()=>{const db=await new Promise((res,rej)=>{const r=indexedDB.open('luka-extension'); r.onsuccess=()=>res(r.result); r.onerror=()=>rej(r.error)}); await new Promise((res,rej)=>{const tx=db.transaction('tasks','readwrite'); tx.objectStore('tasks').put(${JSON.stringify(task)}); tx.oncomplete=()=>res(true); tx.onerror=()=>rej(tx.error)}); return true})()`,
    )
  }
  const startYoutubeTask = async (taskId) => {
    await evalOn(
      tasksTarget.webSocketDebuggerUrl,
      `chrome.runtime.sendMessage({target:'background',type:'startTask',id:${JSON.stringify(taskId)}})`,
    )
  }
  let ytSeq = 0
  const ytTask = (name, youtube) => {
    const now = Date.now()
    ytSeq++
    return {
      id: `yt-e2e-${now}-${ytSeq}`,
      name,
      url: 'https://www.youtube.com/watch?v=abcDEF12345',
      type: 'youtube',
      header: {},
      status: 0,
      createdAt: now,
      updatedAt: now,
      pageUrl: 'https://www.youtube.com/watch?v=abcDEF12345',
      done: 0,
      total: 0,
      percent: 0,
      youtube: {
        videoId: 'abcDEF12345',
        pageUrl: 'https://www.youtube.com/watch?v=abcDEF12345',
        title: name,
        mode: youtube.mode,
        height: youtube.height,
        video: youtube.video,
        audio: youtube.audio,
        resolvedAt: now,
        context: {},
      },
    }
  }

  const createYtRes = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'createYoutubeTask',tabId:${testTab.id},pageUrl:'https://www.youtube.com/watch?v=abcDEF12345',videoId:'abcDEF12345',title:'YT Created',duration:10,context:{apiKey:'test'},choice:{id:'merge-720',mode:'merge',height:720,label:'720p',video:{itag:136,mime:'video/mp4',codecs:'avc1.4d401f',height:720,url:'https://rr1---sn-test.googlevideo.com/videoplayback?id=media-test&itag=136&mime=video%2Fmp4&expire=2000000000'},audio:{itag:140,mime:'audio/mp4',codecs:'mp4a.40.2',url:'https://rr1---sn-test.googlevideo.com/videoplayback?id=media-test&itag=140&mime=audio%2Fmp4&expire=2000000000'}}})`,
  )
  if (!createYtRes?.ok) throw new Error('createYoutubeTask failed: ' + JSON.stringify(createYtRes))
  const createdYt = createYtRes.data
  if (
    createdYt?.type !== 'youtube' ||
    createdYt.status !== 0 ||
    !createdYt.name.includes('720p') ||
    createdYt.youtube?.video?.itag !== 136 ||
    createdYt.youtube?.audio?.itag !== 140 ||
    !createdYt.youtube?.video?.url.includes('itag=136')
  ) {
    throw new Error('createYoutubeTask result invalid: ' + JSON.stringify(createdYt).slice(0, 500))
  }
  const editYt = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'updateTask',id:${JSON.stringify(createdYt.id)},name:'changed',url:'https://www.youtube.com/watch?v=abcDEF12345',taskType:'youtube',header:{}})`,
  )
  if (editYt?.ok) throw new Error('youtube task should not be editable')
  const createManualYt = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'createTask',payload:{name:'bad',url:'https://www.youtube.com/watch?v=abcDEF12345',type:'youtube',header:{}}})`,
  )
  if (createManualYt?.ok) throw new Error('manual youtube task should be rejected')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'deleteTask',id:${JSON.stringify(createdYt.id)},deleteFiles:false})`,
  )
  console.log('YouTube createTask OK', createdYt.name)

  const progTask = ytTask('YT Progressive', {
    mode: 'progressive',
    height: 360,
    video: {
      itag: 18,
      mime: 'video/mp4',
      codecs: 'avc1.42001E, mp4a.40.2',
      url: `http://127.0.0.1:${webPort}/yt/progressive`,
      contentLength: ytLarge.length,
      height: 360,
    },
  })
  await seedYoutubeTask(progTask)
  await startYoutubeTask(progTask.id)
  const progFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, progTask.id, 120)
  if (!progFinal || progFinal.status !== 2) {
    throw new Error('youtube progressive failed: ' + JSON.stringify(progFinal))
  }
  if (progFinal.outputName !== 'YT Progressive.mp4') {
    throw new Error('youtube progressive output name wrong: ' + progFinal.outputName)
  }
  const progStat = await opfsFileStat('YT Progressive.mp4')
  if (!progStat.exists || progStat.size !== ytLarge.length) {
    throw new Error('youtube progressive output mismatch: ' + JSON.stringify(progStat))
  }
  if (await opfsDirExists('YT Progressive')) throw new Error('youtube progressive temp dir not cleaned')
  const progBucket = ytBuckets.get('/yt/progressive')
  for (const expectedRange of [
    'bytes=0-1',
    'bytes=0-2097151',
    'bytes=2097152-4194303',
    `bytes=4194304-${ytLarge.length - 1}`,
  ]) {
    if (!progBucket.ranges.includes(expectedRange)) {
      throw new Error(`youtube progressive missing range ${expectedRange}: ${progBucket.ranges.join(', ')}`)
    }
  }
  if (!progBucket.referers.has('https://www.youtube.com/')) {
    throw new Error('youtube referer missing: ' + JSON.stringify([...progBucket.referers]))
  }
  console.log('YouTube progressive OK', progStat.size, 'bytes')

  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'deleteTask',id:${JSON.stringify(progTask.id)},deleteFiles:true})`,
  )
  if ((await opfsFileStat('YT Progressive.mp4')).exists) {
    throw new Error('youtube delete files failed')
  }
  console.log('YouTube delete OK')

  const audioTask = ytTask('YT Audio', {
    mode: 'audio',
    audio: {
      itag: 140,
      mime: 'audio/mp4',
      codecs: 'mp4a.40.2',
      url: `http://127.0.0.1:${webPort}/yt/audio-only`,
      contentLength: ytFixture.length,
    },
  })
  await seedYoutubeTask(audioTask)
  await startYoutubeTask(audioTask.id)
  const audioFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, audioTask.id, 120)
  if (!audioFinal || audioFinal.status !== 2 || audioFinal.outputName !== 'YT Audio.m4a') {
    throw new Error('youtube audio failed: ' + JSON.stringify(audioFinal))
  }
  const audioOut = Buffer.from(await readOpfsBase64('YT Audio.m4a'), 'base64')
  if (!audioOut.equals(ytFixture)) throw new Error('youtube audio output mismatch')
  console.log('YouTube audio OK', audioOut.length, 'bytes')

  const mergeTask = ytTask('YT Merge', {
    mode: 'merge',
    height: 720,
    video: {
      itag: 136,
      mime: 'video/mp4',
      codecs: 'avc1.4d401f',
      url: `http://127.0.0.1:${webPort}/yt/merge-video`,
      contentLength: ytFixture.length,
      height: 720,
    },
    audio: {
      itag: 140,
      mime: 'audio/mp4',
      codecs: 'mp4a.40.2',
      url: `http://127.0.0.1:${webPort}/yt/merge-audio`,
      contentLength: ytFixture.length,
    },
  })
  await seedYoutubeTask(mergeTask)
  await startYoutubeTask(mergeTask.id)
  const mergeFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, mergeTask.id, 120)
  if (!mergeFinal || mergeFinal.status !== 2 || mergeFinal.outputName !== 'YT Merge.mp4') {
    throw new Error('youtube merge failed: ' + JSON.stringify(mergeFinal))
  }
  const mergeOut = Buffer.from(await readOpfsBase64('YT Merge.mp4'), 'base64')
  if (
    mergeOut.length <= 1024 ||
    mergeOut.subarray(4, 8).toString() !== 'ftyp' ||
    !mergeOut.includes(Buffer.from('moov')) ||
    !mergeOut.includes(Buffer.from('mdat')) ||
    !mergeOut.includes(Buffer.from('avc1')) ||
    !mergeOut.includes(Buffer.from('mp4a'))
  ) {
    throw new Error('youtube merge output invalid, size ' + mergeOut.length)
  }
  if (await opfsDirExists('YT Merge')) throw new Error('youtube merge temp dir not cleaned')
  console.log('YouTube merge OK', mergeOut.length, 'bytes')

  const uaMergeTask = ytTask('YT UA Merge', {
    mode: 'merge',
    height: 720,
    video: {
      itag: 136,
      mime: 'video/mp4',
      codecs: 'avc1.4d401f',
      url: `http://127.0.0.1:${webPort}/yt/merge-video-ua`,
      contentLength: ytFixture.length,
      height: 720,
      userAgent: 'Luka-YT-Video-UA',
    },
    audio: {
      itag: 140,
      mime: 'audio/mp4',
      codecs: 'mp4a.40.2',
      url: `http://127.0.0.1:${secondWebPort}/yt/merge-audio-ua`,
      contentLength: ytFixture.length,
      userAgent: 'Luka-YT-Audio-UA',
    },
  })
  await seedYoutubeTask(uaMergeTask)
  await startYoutubeTask(uaMergeTask.id)
  const uaFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, uaMergeTask.id, 120)
  if (!uaFinal || uaFinal.status !== 2) {
    throw new Error('youtube per-origin UA merge failed: ' + JSON.stringify(uaFinal))
  }
  const videoUaBucket = ytBuckets.get('/yt/merge-video-ua')
  const audioUaBucket = ytBuckets.get('/yt/merge-audio-ua')
  if (
    !videoUaBucket?.userAgents.has('Luka-YT-Video-UA') ||
    videoUaBucket.userAgents.size !== 1 ||
    !videoUaBucket.referers.has('https://www.youtube.com/')
  ) {
    throw new Error(
      'youtube video origin UA/referer wrong: ' +
        JSON.stringify({
          userAgents: [...(videoUaBucket?.userAgents || [])],
          referers: [...(videoUaBucket?.referers || [])],
        }),
    )
  }
  if (
    !audioUaBucket?.userAgents.has('Luka-YT-Audio-UA') ||
    audioUaBucket.userAgents.size !== 1 ||
    !audioUaBucket.referers.has('https://www.youtube.com/')
  ) {
    throw new Error(
      'youtube audio origin UA/referer wrong: ' +
        JSON.stringify({
          userAgents: [...(audioUaBucket?.userAgents || [])],
          referers: [...(audioUaBucket?.referers || [])],
        }),
    )
  }
  console.log('YouTube per-origin UA OK', uaFinal.name)

  const badMergeTask = ytTask('YT Bad Merge', {
    mode: 'merge',
    height: 720,
    video: {
      itag: 136,
      mime: 'video/mp4',
      codecs: 'avc1.4d401f',
      url: `http://127.0.0.1:${webPort}/yt/merge-video`,
      contentLength: ytFixture.length,
      height: 720,
    },
    audio: {
      itag: 140,
      mime: 'audio/mp4',
      codecs: 'mp4a.40.2',
      url: `http://127.0.0.1:${webPort}/yt/bad-audio`,
      contentLength: ytBadAudio.length,
    },
  })
  await seedYoutubeTask(badMergeTask)
  await startYoutubeTask(badMergeTask.id)
  const badMergeFinal = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, badMergeTask.id, 120)
  if (!badMergeFinal || badMergeFinal.status !== 3) {
    throw new Error('youtube bad merge should fail: ' + JSON.stringify(badMergeFinal))
  }
  if (
    !String(badMergeFinal.command || '').includes('ffmpeg -i video.mp4 -i audio.m4a') ||
    badMergeFinal.taskDir !== 'YT Bad Merge' ||
    badMergeFinal.outputName !== 'YT Bad Merge.mp4'
  ) {
    throw new Error('youtube bad merge fallback metadata wrong: ' + JSON.stringify(badMergeFinal))
  }
  const badVideoStat = await opfsFileStat('YT Bad Merge/video.mp4')
  const badAudioStat = await opfsFileStat('YT Bad Merge/audio.m4a')
  if (!badVideoStat.exists || badVideoStat.size !== ytFixture.length || !badAudioStat.exists || badAudioStat.size !== ytBadAudio.length) {
    throw new Error('youtube bad merge artifacts missing: ' + JSON.stringify({ badVideoStat, badAudioStat }))
  }
  if ((await opfsFileStat('YT Bad Merge.mp4')).exists) {
    throw new Error('youtube bad merge should not leave final output')
  }
  console.log('YouTube merge fallback OK', badMergeFinal.command)

  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'setConfig',config:{maxSegmentWorkers:1}})`,
  )
  ytBuckets.delete('/yt/pause')
  const pauseTask = ytTask('YT Pause', {
    mode: 'progressive',
    height: 480,
    video: {
      itag: 18,
      mime: 'video/mp4',
      codecs: 'avc1.42001E, mp4a.40.2',
      url: `http://127.0.0.1:${webPort}/yt/pause`,
      contentLength: ytLarge.length,
      height: 480,
    },
  })
  await seedYoutubeTask(pauseTask)
  await startYoutubeTask(pauseTask.id)
  let secondChunkStarted = false
  for (let i = 0; i < 100; i++) {
    await sleep(50)
    const bucket = ytBuckets.get('/yt/pause')
    if (bucket?.secondChunkStarted) {
      secondChunkStarted = true
      break
    }
  }
  if (!secondChunkStarted) throw new Error('youtube pause test did not reach second chunk')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'pauseTask',id:${JSON.stringify(pauseTask.id)}})`,
  )
  const pausedTask = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, pauseTask.id, 60)
  if (!pausedTask || pausedTask.status !== 4) {
    throw new Error('youtube pause failed: ' + JSON.stringify(pausedTask))
  }
  const pausePart0 = await opfsFileStat('YT Pause/v/000000.ok')
  if (!pausePart0.exists) throw new Error('youtube pause lost completed part')
  const chunk0Before = ytBuckets.get('/yt/pause').ranges.filter((r) => r === 'bytes=0-2097151').length
  await startYoutubeTask(pauseTask.id)
  const resumedTask = await waitForTask(tasksTarget.webSocketDebuggerUrl, tasksTarget, pauseTask.id, 200)
  if (!resumedTask || resumedTask.status !== 2) {
    throw new Error('youtube resume failed: ' + JSON.stringify(resumedTask))
  }
  const resumedStat = await opfsFileStat('YT Pause.mp4')
  if (!resumedStat.exists || resumedStat.size !== ytLarge.length) {
    throw new Error('youtube resumed output mismatch: ' + JSON.stringify(resumedStat))
  }
  const chunk0After = ytBuckets.get('/yt/pause').ranges.filter((r) => r === 'bytes=0-2097151').length
  if (chunk0After !== chunk0Before) {
    throw new Error(`youtube resume re-downloaded completed part: ${chunk0Before} -> ${chunk0After}`)
  }
  if (await opfsDirExists('YT Pause')) throw new Error('youtube pause temp dir not cleaned')
  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'setConfig',config:{maxSegmentWorkers:5}})`,
  )
  console.log('YouTube pause/resume OK', resumedStat.size, 'bytes')

  await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `chrome.runtime.sendMessage({target:'background',type:'flushLogs'})`,
  )
  const logFile = await evalOn(
    tasksTarget.webSocketDebuggerUrl,
    `(async()=>{const d=new Date(); const pad=n=>String(n).padStart(2,'0'); const date=d.getFullYear()+'-'+pad(d.getMonth()+1)+'-'+pad(d.getDate()); const root=await navigator.storage.getDirectory(); const dir=await root.getDirectoryHandle('logs'); const fh=await dir.getFileHandle(date+'.log'); const text=await (await fh.getFile()).text(); return {date,lines:text.trim().split('\\n').filter(Boolean).length,head:text.slice(0,200)};})()`,
  )
  if (!logFile || logFile.lines <= 0 || !logFile.head.includes('message')) {
    throw new Error('log file missing: ' + JSON.stringify(logFile))
  }
  console.log('Log file OK', logFile.date, logFile.lines, 'lines')
  console.log('E2E OK')
} catch (e) {
  console.error('E2E ERROR', e)
  process.exitCode = 1
} finally {
  chrome.kill()
  await new Promise((resolve) => server.close(resolve))
  await new Promise((resolve) => secondServer.close(resolve))
  await sleep(500)
  fs.rmSync(userDataDir, { recursive: true, force: true })
}
