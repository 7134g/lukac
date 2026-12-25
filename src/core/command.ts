export function buildLocalPlaylist(segmentNames: string[], initName = 'init.mp4'): string {
  const lines = [
    '#EXTM3U',
    '#EXT-X-VERSION:7',
    '#EXT-X-TARGETDURATION:10',
    `#EXT-X-MAP:URI="${initName}"`,
  ]
  for (const name of segmentNames) {
    lines.push('#EXTINF:10,')
    lines.push(name)
  }
  lines.push('#EXT-X-ENDLIST')
  return lines.join('\n') + '\n'
}

export function buildConcatList(segmentNames: string[]): string {
  return segmentNames.map((name) => `file '${name.replace(/'/g, "'\\''")}'`).join('\n') + '\n'
}

export function buildFfmpegCommand(options: {
  taskDir: string
  outputName: string
  hasInit: boolean
  needAdts: boolean
}): string {
  const output = `..\\${options.outputName}`
  if (options.hasInit) {
    return `ffmpeg -allowed_extensions ALL -i local.m3u8 -c copy -y "${output}"`
  }
  const bsf = options.needAdts ? ' -bsf:a aac_adtstoasc' : ''
  return `ffmpeg -f concat -safe 0 -i segments.txt -c copy${bsf} -y "${output}"`
}

export function buildYoutubeMergeCommand(options: {
  taskDir: string
  outputName: string
}): string {
  return `ffmpeg -i video.mp4 -i audio.m4a -map 0:v:0 -map 1:a:0 -c copy -y "..\\${options.outputName}"`
}
