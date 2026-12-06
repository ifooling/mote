// 微信语音是 SILK 格式，浏览器不能直接播放：点播放时才加载 silk-wasm，在浏览器里解码成 wav。
// （silk-wasm 是 Emscripten 构建，不能跑在 Workers 上，所以放在前端做。）
const DEFAULT_SAMPLE_RATE = 24_000;
const VALID_SAMPLE_RATES = new Set([8000, 12000, 16000, 24000, 48000]);
const MAX_CACHE_ENTRIES = 24;
const cache = new Map<string, Promise<string>>();

function parseSampleRate(contentType: string | null): number {
  const m = contentType?.match(/;\s*rate=(\d+)/i);
  const rate = m ? Number(m[1]) : 0;
  return VALID_SAMPLE_RATES.has(rate) ? rate : DEFAULT_SAMPLE_RATE;
}

function evictOldest() {
  while (cache.size > MAX_CACHE_ENTRIES) {
    const oldestKey = cache.keys().next().value;
    if (oldestKey === undefined) break;
    const oldestPromise = cache.get(oldestKey);
    cache.delete(oldestKey);
    // 淘汰时回收已创建的 Blob URL，防止长会话播放多条语音引发内存泄漏
    oldestPromise?.then((blobUrl) => URL.revokeObjectURL(blobUrl)).catch(() => {});
  }
}

function wav(pcm: Uint8Array, rate: number): Blob {
  const header = new DataView(new ArrayBuffer(44));
  const text = (o: number, s: string) => [...s].forEach((c, i) => header.setUint8(o + i, c.charCodeAt(0)));
  text(0, "RIFF");
  header.setUint32(4, 36 + pcm.byteLength, true);
  text(8, "WAVE");
  text(12, "fmt ");
  header.setUint32(16, 16, true);
  header.setUint16(20, 1, true); // PCM
  header.setUint16(22, 1, true); // 单声道
  header.setUint32(24, rate, true);
  header.setUint32(28, rate * 2, true);
  header.setUint16(32, 2, true);
  header.setUint16(34, 16, true);
  text(36, "data");
  header.setUint32(40, pcm.byteLength, true);
  return new Blob([header, pcm as BlobPart], { type: "audio/wav" });
}

/** 下载 SILK 并解码，返回可播放的 blob URL（同一条语音只解码一次，带 LRU 上限与自动回收） */
export function silkToWavUrl(url: string): Promise<string> {
  let p = cache.get(url);
  if (p) {
    // 刷新 LRU 顺序
    cache.delete(url);
    cache.set(url, p);
    return p;
  }
  p = (async () => {
    const [{ decode }, res] = await Promise.all([import("silk-wasm"), fetch(url, { credentials: "same-origin" })]);
    if (!res.ok) throw new Error(`下载失败（${res.status}）`);
    const rate = parseSampleRate(res.headers.get("content-type"));
    const { data } = await decode(new Uint8Array(await res.arrayBuffer()), rate);
    return URL.createObjectURL(wav(data, rate));
  })();
  cache.set(url, p);
  evictOldest();
  p.catch(() => {
    if (cache.get(url) === p) cache.delete(url);
  });
  return p;
}
