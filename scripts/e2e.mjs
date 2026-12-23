// 端到端冒烟：真实 Chrome 加载 dist，捕获并下载一个 HLS，再测 MP4 Range 续传。
// 用 OPFS 当作保存目录，绕过原生目录选择框；不覆盖 FSA 授权流程。
// 前置：npm run build，且本机装有 Chrome 152+（Extensions.loadUnpacked）。
import { spawn } from 'node:child_process'
import { createCipheriv } from 'node:crypto'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const chromePath =
  process.env.CHROME_PATH || 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe'
const extensionPath = process.env.EXTENSION_PATH || path.join(root, 'dist')
const userDataDir = path.join(os.tmpdir(), `luka-extension-e2e-${Date.now()}`)
const debugPort = Number(process.env.E2E_DEBUG_PORT || 9335)
const webPort = Number(process.env.E2E_WEB_PORT || 8123)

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
  } else {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' })
    res.end(page)
  }
})
await new Promise((resolve) => server.listen(webPort, '127.0.0.1', resolve))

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
  await sleep(500)
  fs.rmSync(userDataDir, { recursive: true, force: true })
}
