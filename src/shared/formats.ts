export const DIRECT_FORMATS = [
  { type: 'mp4', label: 'MP4', mime: 'video/mp4' },
  { type: 'm4v', label: 'M4V', mime: 'video/x-m4v' },
  { type: 'mkv', label: 'MKV', mime: 'video/x-matroska' },
  { type: 'mov', label: 'MOV', mime: 'video/quicktime' },
  { type: 'webm', label: 'WEBM', mime: 'video/webm' },
  { type: 'avi', label: 'AVI', mime: 'video/x-msvideo' },
  { type: 'flv', label: 'FLV', mime: 'video/x-flv' },
] as const

export type DirectType = (typeof DIRECT_FORMATS)[number]['type']

const TYPES = new Set<string>(DIRECT_FORMATS.map((f) => f.type))

export function isDirectType(type: string): type is DirectType {
  return TYPES.has(type)
}

export function detectDirectTypeByUrl(url: string): DirectType | null {
  try {
    const path = new URL(url).pathname.toLowerCase()
    const dot = path.lastIndexOf('.')
    if (dot < 0) return null
    const ext = path.slice(dot + 1)
    return isDirectType(ext) ? ext : null
  } catch {
    return null
  }
}

export function detectDirectTypeByMime(contentType: string): DirectType | null {
  const mime = contentType.split(';')[0].trim().toLowerCase()
  if (!mime) return null
  const found = DIRECT_FORMATS.find((f) => f.mime === mime)
  return found ? found.type : null
}
