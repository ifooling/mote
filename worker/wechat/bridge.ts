// WechatBridge：每个绑定一个 Durable Object 实例，用 alarm 循环长轮询 getupdates。
// DO 单实例、串行执行，保证游标不会被并发推进；按消息 id 去重，重复投递也只收录一次。
import { DurableObject } from "cloudflare:workers";
import type { Env } from "../env";
import { open } from "../lib/secret-box";
import { createMemo, updateMemo } from "../memo-service";
import { scheduleIndex } from "../search";
import { extractTags } from "../../shared/tags";
import { appendTags } from "../auto-tags";
import { getUpdates, ItemType, MessageType, notify, sendText, STALE_TOKEN, type WeixinMessage } from "./protocol";
import { saveMedia } from "./media";

export interface WechatRules {
  /** 自动追加标签（默认关闭；来源已由卡片上的图标标出） */
  autoTag: boolean;
  /** 自动追加的标签，不带 # */
  autoTags: string[];
  /** 语音保留原音频（存 R2） */
  keepAudio: boolean;
  /** 收录后回复「已记录」 */
  replyConfirm: boolean;
  /** 2 分钟内的连续文字消息合并成一条 memo */
  mergeWindow: boolean;
}

export const DEFAULT_RULES: WechatRules = {
  autoTag: false,
  autoTags: ["微信"],
  keepAudio: true,
  replyConfirm: true,
  mergeWindow: false,
};
const MERGE_MS = 2 * 60_000;
const POLL_TIMEOUT_MS = 30_000;
const MIN_POLL_TIMEOUT_MS = 5_000;
const SEEN_KEEP = 2000;
const MAX_CONSECUTIVE_FAILURES = 20;
// 空闲自适应多级退避：连续无消息后同步缩短长轮询挂起时长并拉长间隔，将单用户空载 DO GB-s 压降 5 倍以上；有新消息立即恢复 200ms 实时模式
const ACTIVE_POLL_GAP_MS = 200;
const WARM_IDLE_MS = 5 * 60_000;
const WARM_POLL_GAP_MS = 5_000;
const DEEP_IDLE_MS = 30 * 60_000;
const DEEP_POLL_GAP_MS = 20_000;
const DEEP_POLL_TIMEOUT_MS = 15_000;
const SLEEP_IDLE_MS = 2 * 3600_000;
const SLEEP_POLL_GAP_MS = 60_000;
const SLEEP_POLL_TIMEOUT_MS = 10_000;

interface BindingRow {
  user_id: string;
  status: string;
  bot_token_enc: string | null;
  wechat_user_id: string | null;
  base_url: string | null;
  rules: string;
}

export class WechatBridge extends DurableObject<Env> {
  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    ctx.blockConcurrencyWhile(async () => {
      ctx.storage.sql.exec("CREATE TABLE IF NOT EXISTS seen (id TEXT PRIMARY KEY, at INTEGER NOT NULL)");
      ctx.storage.sql.exec("CREATE INDEX IF NOT EXISTS idx_seen_at ON seen (at DESC)");
    });
  }

  /** 绑定成功后调用：开始轮询 */
  async start(userId: string) {
    await this.ctx.storage.put("userId", userId);
    await this.ctx.storage.delete(["cursor", "lastMemo", "failures"]);
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** 恢复轮询：保留现有 cursor 与去重记录，不丢失停摆期间的游标 */
  async resume(userId: string) {
    await this.ctx.storage.put("userId", userId);
    await this.ctx.storage.put("failures", 0);
    await this.ctx.storage.setAlarm(Date.now());
  }

  /** 解绑：停止轮询并清空状态 */
  async stop() {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
  }

  /** 设置页显示用 */
  async info() {
    return {
      running: (await this.ctx.storage.getAlarm()) !== null,
      cursor: Boolean(await this.ctx.storage.get("cursor")),
    };
  }

  async alarm() {
    const userId = await this.ctx.storage.get<string>("userId");
    if (!userId) return;
    const binding = await this.env.DB.prepare(
      "SELECT user_id, status, bot_token_enc, wechat_user_id, base_url, rules FROM wechat_bindings WHERE user_id = ?",
    )
      .bind(userId)
      .first<BindingRow>();
    if (!binding || binding.status !== "active" || !binding.bot_token_enc || !binding.base_url) {
      await this.stop();
      return;
    }

    try {
      const token = await open(this.env.ENCRYPTION_KEY, binding.bot_token_enc);
      const cursor = (await this.ctx.storage.get<string>("cursor")) ?? "";
      const storedActivity = await this.ctx.storage.get<number>("lastActivityAt");
      const idleBeforePoll = storedActivity ? Date.now() - storedActivity : 0;
      const serverTimeout = (await this.ctx.storage.get<number>("pollTimeoutMs")) ?? POLL_TIMEOUT_MS;
      const clampedServerTimeout = Math.min(Math.max(serverTimeout, MIN_POLL_TIMEOUT_MS), POLL_TIMEOUT_MS);
      const pollTimeout =
        idleBeforePoll >= SLEEP_IDLE_MS
          ? Math.min(clampedServerTimeout, SLEEP_POLL_TIMEOUT_MS)
          : idleBeforePoll >= DEEP_IDLE_MS
            ? Math.min(clampedServerTimeout, DEEP_POLL_TIMEOUT_MS)
            : clampedServerTimeout;
      const resp = await getUpdates(binding.base_url, token, cursor, pollTimeout);
      if (
        typeof resp.longpolling_timeout_ms === "number" &&
        Number.isFinite(resp.longpolling_timeout_ms) &&
        resp.longpolling_timeout_ms >= MIN_POLL_TIMEOUT_MS
      ) {
        const nextTimeout = Math.min(Math.trunc(resp.longpolling_timeout_ms), POLL_TIMEOUT_MS);
        if (nextTimeout !== serverTimeout) await this.ctx.storage.put("pollTimeoutMs", nextTimeout);
      }

      if ((resp.ret && resp.ret !== 0) || (resp.errcode && resp.errcode !== 0)) {
        if (resp.ret === STALE_TOKEN || resp.errcode === STALE_TOKEN) {
          await this.setStatus(userId, "error", "微信连接已失效（bot_token 过期或在别处重新绑定），请解绑后重新扫码。");
          await this.ctx.storage.deleteAlarm();
          return;
        }
        throw new Error(`getupdates ret=${resp.ret} errcode=${resp.errcode} ${resp.errmsg ?? ""}`);
      }

      const rules: WechatRules = { ...DEFAULT_RULES, ...JSON.parse(binding.rules || "{}") };
      let batchErrors = 0;
      for (const msg of resp.msgs ?? []) {
        try {
          await this.handle(userId, binding, token, rules, msg);
        } catch (e) {
          batchErrors += 1;
          console.error("wechat message failed", msg.message_id, e);
        }
      }
      // 先处理消息再推进游标：中途被驱逐或出错时可重放，已成功的消息由 SQLite seen 表幂等跳过
      if (resp.get_updates_buf) {
        if (batchErrors === 0) {
          await this.ctx.storage.put("cursor", resp.get_updates_buf);
          await this.ctx.storage.delete("batchRetries");
        } else {
          const retries = ((await this.ctx.storage.get<number>("batchRetries")) ?? 0) + 1;
          if (retries >= 2) {
            // 连续 2 轮仍失败时放行游标，防止单条毒丸消息永久卡死后续收录
            await this.ctx.storage.put("cursor", resp.get_updates_buf);
            await this.ctx.storage.delete("batchRetries");
          } else {
            await this.ctx.storage.put("batchRetries", retries);
          }
        }
      }
      const now = Date.now();
      let lastActivity = (await this.ctx.storage.get<number>("lastActivityAt")) ?? now;
      if (resp.msgs?.length) {
        lastActivity = now;
        await this.ctx.storage.put("lastActivityAt", now);
        await this.env.DB.prepare("UPDATE wechat_bindings SET last_event_at = ?, last_error = NULL WHERE user_id = ?")
          .bind(now, userId)
          .run();
      } else if (!(await this.ctx.storage.get<number>("lastActivityAt"))) {
        await this.ctx.storage.put("lastActivityAt", now);
      }
      await this.ctx.storage.put("failures", 0);
      const idle = now - lastActivity;
      const gap =
        idle >= SLEEP_IDLE_MS
          ? SLEEP_POLL_GAP_MS
          : idle >= DEEP_IDLE_MS
            ? DEEP_POLL_GAP_MS
            : idle >= WARM_IDLE_MS
              ? WARM_POLL_GAP_MS
              : ACTIVE_POLL_GAP_MS;
      await this.ctx.storage.setAlarm(Date.now() + gap);
    } catch (e) {
      // 网络或接口错误：带抖动退避重试，连续失败达上限则熔断暂停，避免无限空转烧干 DO 免费配额
      const failures = ((await this.ctx.storage.get<number>("failures")) ?? 0) + 1;
      await this.ctx.storage.put("failures", failures);
      const message = e instanceof Error ? e.message : String(e);
      console.error("wechat poll failed", failures, message);
      if (failures >= MAX_CONSECUTIVE_FAILURES) {
        await this.env.DB.prepare(
          "UPDATE wechat_bindings SET status = 'error', last_error = ? WHERE user_id = ?",
        )
          .bind(`连续轮询失败 ${failures} 次，已自动暂停：${message.slice(0, 180)}（可点击「恢复轮询」重试）`, userId)
          .run();
        await this.ctx.storage.deleteAlarm();
        return;
      }
      if (failures >= 3) {
        // 不覆写 updated_at，保留真实的「连接时间」
        await this.env.DB.prepare("UPDATE wechat_bindings SET last_error = ? WHERE user_id = ?")
          .bind(`轮询失败（第 ${failures} 次）：${message.slice(0, 200)}`, userId)
          .run();
      }
      const baseDelay = Math.min(failures * 10_000, 120_000);
      const jitter = Math.round(baseDelay * (0.85 + Math.random() * 0.3));
      await this.ctx.storage.setAlarm(Date.now() + jitter);
    }
  }

  private async setStatus(userId: string, status: string, error: string | null) {
    await this.env.DB.prepare("UPDATE wechat_bindings SET status = ?, last_error = ?, updated_at = ? WHERE user_id = ?")
      .bind(status, error, Date.now(), userId)
      .run();
  }

  /** 按消息 id 去重；返回 true 表示第一次见到 */
  private firstSeen(id: string) {
    const sql = this.ctx.storage.sql;
    const before = sql.exec("SELECT 1 FROM seen WHERE id = ?", id).toArray().length;
    if (before) return false;
    sql.exec("INSERT INTO seen (id, at) VALUES (?, ?)", id, Date.now());
    sql.exec("DELETE FROM seen WHERE id NOT IN (SELECT id FROM seen ORDER BY at DESC LIMIT ?)", SEEN_KEEP);
    return true;
  }

  private async handle(userId: string, binding: BindingRow, token: string, rules: WechatRules, msg: WeixinMessage) {
    if (msg.message_type === MessageType.BOT) return;
    // 只收录绑定者本人发来的消息
    if (binding.wechat_user_id && msg.from_user_id && msg.from_user_id !== binding.wechat_user_id) {
      console.warn("wechat: ignore message from other user");
      return;
    }
    const id =
      msg.message_id ??
      (msg.create_time_ms !== undefined ? `${msg.from_user_id ?? "u"}-${msg.create_time_ms}` : crypto.randomUUID());
    if (!this.firstSeen(id)) return;

    const items = msg.item_list ?? [];
    // 正文只放用户说的话：文字和语音转写。图片、语音本身作为附件展示，不再写 [图片] 之类的占位。
    // 文件和视频还不保存原文件，只能在正文里留个记号。
    const texts: string[] = [];
    for (const it of items) {
      if (it.type === ItemType.TEXT && it.text_item?.text?.trim()) texts.push(it.text_item.text.trim());
      else if (it.type === ItemType.VOICE && it.voice_item?.text?.trim()) texts.push(it.voice_item.text.trim());
      else if (it.type === ItemType.FILE) texts.push(`[文件] ${it.file_item?.file_name ?? ""}`.trim());
      else if (it.type === ItemType.VIDEO) texts.push("[视频]");
    }
    const hasMedia = items.some((it) => it.type === ItemType.IMAGE || it.type === ItemType.VOICE);
    if (!texts.length && !hasMedia) return;
    const body = texts.join("\n");
    const tags = rules.autoTag ? rules.autoTags : [];
    const now = Date.now();

    // 合并连续消息（支持纯文字连发、先发图再发文字说明、先发文字再附图）
    // raw 是没加自动标签的正文，合并时在它后面接新内容，再统一加标签
    const last = await this.ctx.storage.get<{ id: string; at: number; raw?: string; media?: boolean }>("lastMemo");
    let memo;
    let raw = body;
    let mergedMedia = hasMedia;
    if (rules.mergeWindow && last && now - last.at < MERGE_MS) {
      // 原 memo 已归档 / 进了回收站时不再合并，否则新消息会跟着消失在时间线外
      const mergeable = await this.env.DB.prepare(
        "SELECT 1 AS ok FROM memos WHERE id = ? AND archived_at IS NULL AND deleted_at IS NULL",
      )
        .bind(last.id)
        .first<{ ok: number }>();
      if (mergeable) {
        const prevRaw = last.raw ?? "";
        raw = prevRaw && body ? `${prevRaw}\n${body}` : prevRaw || body;
        mergedMedia = Boolean(last.media || hasMedia);
        try {
          memo = await updateMemo(this.env.DB, userId, last.id, appendTags(raw, tags), { allowEmpty: mergedMedia });
        } catch {
          memo = null; // 原 memo 已被删除，新建一条
          raw = body;
          mergedMedia = hasMedia;
        }
      }
    }
    if (!memo) memo = await createMemo(this.env.DB, userId, appendTags(body, tags), "wechat", { allowEmpty: hasMedia });
    await this.ctx.storage.put("lastMemo", { id: memo.id, at: now, raw, media: mergedMedia });

    if (hasMedia) {
      // 下载、解密、存 R2、图片描述 / 语音转写，完成后再重算向量
      this.ctx.waitUntil(
        saveMedia(this.env, userId, memo.id, items, { keepAudio: rules.keepAudio })
          .catch(async (e) => {
            console.error("wechat media failed", e);
            // 什么都没存下来时留一句说明，避免出现空白卡片
            if (!memo.content.trim()) await updateMemo(this.env.DB, userId, memo.id, "（微信图片 / 语音保存失败）").catch(() => {});
          })
          .then(() => scheduleIndex(this.env, this.ctx, userId, memo)),
      );
    } else scheduleIndex(this.env, this.ctx, userId, memo);

    if (rules.replyConfirm && msg.from_user_id) {
      const tags = extractTags(memo.content);
      const reply = `已记录${tags.length ? " · " + tags.map((t) => "#" + t).join(" ") : ""}`;
      this.ctx.waitUntil(
        sendText(binding.base_url!, token, msg.from_user_id, reply, msg.context_token).catch((e) =>
          console.warn("wechat reply failed", e),
        ),
      );
    }
  }
}

/** 解绑时通知微信端停止推送（失败忽略） */
export async function notifyStop(env: Env, row: { bot_token_enc: string | null; base_url: string | null }) {
  if (!row.bot_token_enc || !row.base_url) return;
  try {
    await notify(row.base_url, await open(env.ENCRYPTION_KEY, row.bot_token_enc), "notifystop");
  } catch {
    /* 忽略 */
  }
}

/** 定时巡检：检查活跃绑定的 DO alarm 是否意外丢失，发现停摆则保留游标自动唤醒 */
export async function healWechatBridges(env: Env) {
  const { results } = await env.DB.prepare(
    "SELECT user_id FROM wechat_bindings WHERE status = 'active' AND bot_token_enc IS NOT NULL AND base_url IS NOT NULL LIMIT 20",
  ).all<{ user_id: string }>();
  for (const row of results) {
    try {
      const stub = env.WECHAT.get(env.WECHAT.idFromName(row.user_id));
      const info = await stub.info();
      if (!info.running) {
        await stub.resume(row.user_id);
        console.log("[wechat] healed stopped bridge", row.user_id);
      }
    } catch (e) {
      console.error("[wechat] heal bridge failed", row.user_id, e);
    }
  }
}
