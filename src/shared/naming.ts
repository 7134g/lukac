const ILLEGAL = /[<>:"/\\|?*\u0000-\u001f]/g

export function sanitizeName(input: string): string {
  let name = (input || '').replace(ILLEGAL, '_').trim()
  name = name.replace(/[. ]+$/g, '')
  if (!name) name = 'untitled'
  return name.slice(0, 120)
}

export function resolutionSuffix(resolution?: string): string {
  if (!resolution) return ''
  const m = /^\d+x(\d+)$/i.exec(resolution)
  if (!m) return ''
  return `${m[1]}p`
}

export function uniqueName(base: string, used: Set<string>): string {
  if (!used.has(base)) return base
  let i = 2
  while (used.has(`${base} (${i})`)) i++
  return `${base} (${i})`
}

export function makeTaskName(
  title: string | undefined,
  resolution: string | undefined,
  used: Set<string>,
): string {
  const base = sanitizeName(title || 'video')
  const suffix = resolutionSuffix(resolution)
  const withQuality = suffix && !base.toLowerCase().includes(suffix.toLowerCase()) ? `${base} ${suffix}` : base
  return uniqueName(withQuality, used)
}

export function segmentExtension(url: string): string {
  try {
    const path = new URL(url).pathname.toLowerCase()
    const dot = path.lastIndexOf('.')
    const ext = dot >= 0 ? path.slice(dot) : ''
    if (['.ts', '.m4a', '.m4s', '.aac', '.mp4'].includes(ext)) return ext
  } catch {
    // ignore
  }
  return '.ts'
}

export function padIndex(index: number): string {
  return String(index).padStart(6, '0')
}
