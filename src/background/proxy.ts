export interface ParsedProxy {
  scheme: 'http' | 'socks5'
  host: string
  port: number
}

export function parseProxy(input: string): ParsedProxy {
  const raw = String(input ?? '').trim()
  if (!raw) throw new Error('请填写代理地址')
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(raw) ? raw : `http://${raw}`
  let url: URL
  try {
    url = new URL(withScheme)
  } catch {
    throw new Error('代理地址格式应为 [http://|socks5://]host:port')
  }
  if (url.protocol !== 'http:' && url.protocol !== 'socks5:') {
    throw new Error('代理只支持 HTTP 或 SOCKS5 协议')
  }
  if (url.username || url.password) throw new Error('暂不支持代理用户名密码认证')
  if ((url.pathname && url.pathname !== '/') || url.search || url.hash) {
    throw new Error('代理地址只能包含协议、主机和端口')
  }
  if (!url.hostname || !url.port) {
    throw new Error('代理地址需要包含端口，例如 127.0.0.1:7890')
  }
  const port = Number(url.port)
  if (!Number.isInteger(port) || port < 1 || port > 65535) throw new Error('代理端口无效')
  return {
    scheme: url.protocol === 'socks5:' ? 'socks5' : 'http',
    host: url.hostname.replace(/^\[|\]$/g, ''),
    port,
  }
}

export async function applyProxy(enabled: boolean, proxyUrl: string): Promise<void> {
  if (!enabled) {
    await chrome.proxy.settings.clear({ scope: 'regular' })
    return
  }
  const proxy = parseProxy(proxyUrl)
  await chrome.proxy.settings.set({
    scope: 'regular',
    value: {
      mode: 'fixed_servers',
      rules: {
        singleProxy: {
          scheme: proxy.scheme,
          host: proxy.host,
          port: proxy.port,
        },
      },
    },
  })
}
