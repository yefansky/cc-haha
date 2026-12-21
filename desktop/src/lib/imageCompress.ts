export function planResize(w: number, h: number, maxEdge: number): { width: number; height: number } {
  const longest = Math.max(w, h)
  if (longest <= maxEdge) return { width: w, height: h }
  const scale = maxEdge / longest
  return { width: Math.round(w * scale), height: Math.round(h * scale) }
}

export function dataUrlByteLength(dataUrl: string): number {
  const comma = dataUrl.indexOf(',')
  if (comma < 0) return dataUrl.length
  const payload = dataUrl.slice(comma + 1)
  const padding = payload.endsWith('==') ? 2 : payload.endsWith('=') ? 1 : 0
  return Math.max(0, Math.floor((payload.length * 3) / 4) - padding)
}

/** 浏览器内：把 dataUrl 缩放到 maxEdge 内并以 quality 重新编码。 */
export async function compressDataUrl(dataUrl: string, maxEdge = 1600, quality = 0.85): Promise<string> {
  const img = new Image()
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('load')); img.src = dataUrl })
  const { width, height } = planResize(img.naturalWidth, img.naturalHeight, maxEdge)
  const canvas = document.createElement('canvas')
  canvas.width = width; canvas.height = height
  canvas.getContext('2d')!.drawImage(img, 0, 0, width, height)
  return canvas.toDataURL('image/png', quality)
}

const REMOTE_COMPRESS_EDGES = [1600, 1280, 1024, 800]
const REMOTE_COMPRESS_QUALITIES = [0.85, 0.72, 0.6, 0.45]

/** 浏览器内：把图片压到 maxBytes 以内，优先保留较大尺寸，返回 JPEG dataUrl。 */
export async function compressImageDataUrlToMaxBytes(
  dataUrl: string,
  maxBytes: number,
): Promise<{ dataUrl: string; mimeType: string }> {
  const img = new Image()
  await new Promise<void>((res, rej) => { img.onload = () => res(); img.onerror = () => rej(new Error('load')); img.src = dataUrl })
  const canvas = document.createElement('canvas')
  const context = canvas.getContext('2d')
  if (!context) throw new Error('无法创建图片压缩画布')
  let smallest = dataUrl
  for (const maxEdge of REMOTE_COMPRESS_EDGES) {
    const { width, height } = planResize(img.naturalWidth, img.naturalHeight, maxEdge)
    canvas.width = width
    canvas.height = height
    context.clearRect(0, 0, width, height)
    context.drawImage(img, 0, 0, width, height)
    for (const quality of REMOTE_COMPRESS_QUALITIES) {
      const candidate = canvas.toDataURL('image/jpeg', quality)
      if (dataUrlByteLength(candidate) < dataUrlByteLength(smallest)) smallest = candidate
      if (dataUrlByteLength(candidate) <= maxBytes) {
        return { dataUrl: candidate, mimeType: 'image/jpeg' }
      }
    }
  }
  return { dataUrl: smallest, mimeType: 'image/jpeg' }
}
