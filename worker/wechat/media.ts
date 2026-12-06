// 微信图片 / 语音：下载 → AES-128-ECB 解密 → 存 R2（若已绑定）→ 图片描述 → 记录附件。
import { ecb } from "@noble/ciphers/aes.js";
import type { Env } from "../env";
import { sniffImage } from "../lib/image";
import { downloadMedia, hexToB64, ItemType, parseAesKey, type CdnMedia, type MessageItem } from "./protocol";

// 图片描述：Qwen3.8 27B，关掉思考（开着会先写推理，200 token 内正文被截断，用量翻倍）。
// 2026-10-26 实测：认字最完整，约 2–3 秒、30–45 neurons 一张；更便宜的备选是 @cf/google/gemma-4-26b-a4b-it（约 4 neurons）
export const VISION_MODEL = "@cf/qwen/qwen3.8-27b";

const DISABLED_VALUES = new Set(["0", "false", "off", "no"]);

/** 实例级 AI 图片描述总开关；未设置或留空默认开启，设为 false / 0 / off / no 时全局关闭 */
export function isImageDescriptionEnabled(env: Pick<Env, "IMAGE_DESCRIPTION_ENABLED">): boolean {
  const raw = env.IMAGE_DESCRIPTION_ENABLED?.trim().toLowerCase();
  if (!raw) return true;
  return !DISABLED_VALUES.has(raw);
}

/** 认不出的格式按二进制存，微信这边不拦（只看不展示） */
function sniffOrBinary(b: Uint8Array): { mime: string; ext: string } {
  return sniffImage(b) ?? { mime: "application/octet-stream", ext: "bin" };
}

async function fetchDecrypted(media: CdnMedia, keyB64: string | undefined) {
  const data = await downloadMedia(media);
  if (!keyB64) return data;
  if (!data.length || data.length % 16 !== 0) {
    throw new Error(`encrypted media length invalid: ${data.length}`);
  }
  return ecb(parseAesKey(keyB64)).decrypt(data);
}

function toBase64(b: Uint8Array) {
  let s = "";
  for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000));
  return btoa(s);
}

const MAX_VISION_IMAGE_BYTES = 4 * 1024 * 1024;

export async function describeImage(env: Env, bytes: Uint8Array, mime: string): Promise<string | null> {
  if (!isImageDescriptionEnabled(env)) return null;
  // 跳过超 4MB 原图，避免 Base64 膨胀打爆 Worker 内存或 AI 请求体限制
  if (bytes.byteLength > MAX_VISION_IMAGE_BYTES) {
    console.warn("skip describe image: too large", bytes.byteLength);
    return null;
  }
  try {
    const res = (await env.AI.run(VISION_MODEL as keyof AiModels, {
      messages: [
        {
          role: "user",
          content: [
            { type: "text", text: "用中文描述这张图片（60 字以内）。如果图里有文字，摘录关键文字。只输出描述本身。" },
            { type: "image_url", image_url: { url: `data:${mime};base64,${toBase64(bytes)}` } },
          ],
        },
      ],
      max_tokens: 300,
      chat_template_kwargs: { enable_thinking: false },
    } as never)) as { response?: string; choices?: { message?: { content?: string | null } }[] };
    // 不同模型返回格式不同：Workers AI 原生格式是 response，OpenAI 兼容格式是 choices
    const text = res.response ?? res.choices?.[0]?.message?.content ?? "";
    return text.trim() || null;
  } catch (e) {
    console.warn("describe image failed", e);
    return null;
  }
}

export async function saveMedia(
  env: Env,
  userId: string,
  memoId: string,
  items: MessageItem[],
  opts: { keepAudio: boolean },
) {
  let saved = 0;
  let lastError: unknown = null;
  for (const it of items) {
    const attId = crypto.randomUUID();
    try {
      if (it.type === ItemType.IMAGE && (it.image_item?.media || it.image_item?.thumb_media)) {
        const img = it.image_item;
        let bytes: Uint8Array;
        if (img.media) {
          const key = img.aeskey ? hexToB64(img.aeskey) : img.media.aes_key;
          try {
            bytes = await fetchDecrypted(img.media, key);
          } catch (origErr) {
            // 原图下载失败时降级抓取缩略图，尽量不丢失图片
            if (!img.thumb_media) throw origErr;
            const thumbKey = img.thumb_media.aes_key ?? (img.aeskey ? hexToB64(img.aeskey) : undefined);
            bytes = await fetchDecrypted(img.thumb_media, thumbKey);
          }
        } else {
          const thumbKey = img.thumb_media!.aes_key ?? (img.aeskey ? hexToB64(img.aeskey) : undefined);
          bytes = await fetchDecrypted(img.thumb_media!, thumbKey);
        }
        const { mime, ext } = sniffOrBinary(bytes);
        let r2Key: string | null = null;
        if (env.MEDIA) {
          r2Key = `u/${userId}/${memoId}/${attId}.${ext}`;
          await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: mime } });
        }
        const description = isImageDescriptionEnabled(env) ? await describeImage(env, bytes, mime) : null;
        await env.DB.prepare(
          `INSERT INTO attachments (id, memo_id, user_id, kind, r2_key, mime, size, description, created_at)
           VALUES (?, ?, ?, 'image', ?, ?, ?, ?, ?)`,
        )
          .bind(attId, memoId, userId, r2Key, mime, bytes.length, description, Date.now())
          .run();
        saved += 1;
      } else if (it.type === ItemType.VOICE && it.voice_item) {
        const v = it.voice_item;
        // 通过 MIME 参数透传原始采样率（如 audio/silk;rate=16000），供前端按原速原调解码播放
        const rate =
          typeof v.sample_rate === "number" && [8000, 12000, 16000, 24000, 48000].includes(v.sample_rate)
            ? v.sample_rate
            : null;
        const voiceMime = rate ? `audio/silk;rate=${rate}` : "audio/silk";
        let r2Key: string | null = null;
        let size: number | null = null;
        if (opts.keepAudio && env.MEDIA && v.media && v.media.aes_key) {
          const bytes = await fetchDecrypted(v.media, v.media.aes_key);
          r2Key = `u/${userId}/${memoId}/${attId}.silk`;
          size = bytes.length;
          await env.MEDIA.put(r2Key, bytes, { httpMetadata: { contentType: voiceMime } });
        }
        const text = v.text?.trim() || null;
        await env.DB.prepare(
          `INSERT INTO attachments (id, memo_id, user_id, kind, r2_key, mime, size, duration_ms, description, created_at)
           VALUES (?, ?, ?, 'voice', ?, ?, ?, ?, ?, ?)`,
        )
          .bind(attId, memoId, userId, r2Key, voiceMime, size, v.playtime ?? null, text, Date.now())
          .run();
        saved += 1;
      }
    } catch (e) {
      lastError = e;
      console.error("wechat media item failed", memoId, it.type, e);
    }
  }
  if (saved === 0 && lastError) throw lastError;
}
