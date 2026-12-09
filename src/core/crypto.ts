export async function decryptAes128(
  data: Uint8Array,
  key: Uint8Array,
  iv: Uint8Array,
): Promise<Uint8Array> {
  if (key.length !== 16) throw new Error('AES-128 key 必须是 16 字节')
  if (iv.length !== 16) throw new Error('IV 必须是 16 字节')
  if (!data.length || data.length % 16 !== 0) throw new Error('加密数据长度不是 16 的倍数')
  const cryptoKey = await crypto.subtle.importKey(
    'raw',
    key as unknown as BufferSource,
    { name: 'AES-CBC' },
    false,
    ['decrypt'],
  )
  const plain = await crypto.subtle.decrypt(
    { name: 'AES-CBC', iv: iv as unknown as BufferSource },
    cryptoKey,
    data as unknown as BufferSource,
  )
  return new Uint8Array(plain)
}

export function parseIv(iv: string, sequence: number): Uint8Array {
  if (iv) {
    const hex = iv.startsWith('0x') ? iv.slice(2) : iv
    if (hex.length !== 32 || !/^[0-9a-f]+$/i.test(hex)) throw new Error('无效的 IV')
    const out = new Uint8Array(16)
    for (let i = 0; i < 16; i++) out[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16)
    return out
  }
  const out = new Uint8Array(16)
  new DataView(out.buffer).setBigUint64(8, BigInt(sequence))
  return out
}
