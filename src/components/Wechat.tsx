import { useEffect, useRef, useState, type FormEvent } from "react";
import { api, type QrPollStatus, type WechatRules, type WechatState } from "../api";
import { Card, formatDate } from "./Settings";
import { confirmDialog } from "./ConfirmDialog";
import { SaveError, SaveStatus, useSaveState } from "./SaveState";
import { TagInput } from "./TagInput";

type Toggle = "keepAudio" | "replyConfirm" | "mergeWindow";
const RULES: { key: Toggle; label: string; desc: string }[] = [
  { key: "keepAudio", label: "语音保留原音频", desc: "把语音原文件存到 R2（正文使用微信的转写文字）" },
  { key: "replyConfirm", label: "收录后回复确认", desc: "在微信里回复「已记录 · #标签」（24 小时内的会话才能回复）" },
  { key: "mergeWindow", label: "合并连续消息", desc: "2 分钟内连续发的文字消息合并成一条 memo" },
];

/** 单个开关的 patch：显式映射，避免计算属性把类型推成索引签名 */
function rulePatch(key: Toggle, value: boolean): Partial<WechatRules> {
  switch (key) {
    case "keepAudio":
      return { keepAudio: value };
    case "replyConfirm":
      return { replyConfirm: value };
    case "mergeWindow":
      return { mergeWindow: value };
  }
}

const STATUS_TEXT: Record<string, string> = {
  wait: "等待扫码",
  scaned: "已扫码，请在手机上确认",
  need_verifycode: "请输入手机微信上显示的数字",
  verify_code_blocked: "验证码多次错误，请刷新二维码后重试",
  expired: "二维码已过期",
  already_bound: "这个微信已经连接过，无需重复绑定",
  error: "连接失败",
};

export function WechatSection() {
  const [state, setState] = useState<WechatState | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = () =>
    api.wechat().then(setState, (e) => setError(e instanceof Error ? e.message : String(e)));
  useEffect(() => {
    load();
  }, []);

  if (!state) return <div className="muted small">{error ?? "加载中…"}</div>;
  const connected = state.status === "active" || state.status === "error";

  return (
    <div className="settings-stack">
      {connected ? <Connected state={state} onChange={load} /> : <Binder onConnected={load} />}
      {connected && <RulesCard state={state} onChange={(rules) => setState({ ...state, rules })} />}
      {connected && <AutoTagCard state={state} onChange={(rules) => setState({ ...state, rules })} />}
      <Card title="说明与风险">
        <ul className="plain-list muted small">
          <li>连接的是微信里的「ClawBot」（微信 → 我 → 设置 → 插件 / ClawBot，灰度开放中）。扫码后，在微信里给 ClawBot 发的文字、图片、语音会存为 memo。</li>
          <li>这是非官方接入（复用 OpenClaw 插件的协议），可能违反服务条款，也可能随时失效。失效时只影响微信收录，不影响其他功能。</li>
          <li>同一个 ClawBot 很可能只能连接一个后端：绑定 mote 后，原来连接的 OpenClaw 可能会断开。</li>
          <li>
            {state.imageDescriptionEnabled === false
              ? "只收录扫码的那个微信账号发来的消息。管理员已全局关闭 AI 图片描述，微信收到的图片不会调用视觉模型生成描述。"
              : "只收录扫码的那个微信账号发来的消息。图片会用 AI 生成描述，不在卡片上显示，只用于搜索和无障碍朗读。"}
          </li>
          {!state.mediaEnabled && (
            <li>
              {state.imageDescriptionEnabled === false
                ? "当前没有开通 R2 且已关闭图片描述：微信图片不会保存原文件也不会生成描述，语音仅保留转写文字。"
                : "当前没有开通 R2：图片和语音原文件不会保存，只保留描述和转写文字。"}
            </li>
          )}
        </ul>
      </Card>
    </div>
  );
}

function Connected({ state, onChange }: { state: WechatState; onChange: () => void }) {
  const save = useSaveState();
  const stalled = state.status === "active" && state.running === false;
  const unhealthy = state.status === "error" || stalled;
  return (
    <Card
      title="微信已连接"
      desc={unhealthy ? undefined : "在微信里给 ClawBot 发消息，就会存为 memo。"}
      actions={
        <div className="row-actions">
          {unhealthy && (
            <button
              className="btn btn-primary btn-sm"
              disabled={save.busy}
              onClick={() =>
                save.run(async () => {
                  await api.wechatResume();
                  onChange();
                })
              }
            >
              恢复轮询
            </button>
          )}
          <button
            className="btn btn-ghost btn-sm danger-text"
            disabled={save.busy}
            onClick={async () => {
              const ok = await confirmDialog({
                title: "解绑微信连接？",
                message: "解绑后，在微信里发送的消息将不再自动收录。",
                confirmLabel: "解绑",
                danger: true,
              });
              if (!ok) return;
              await save.run(async () => {
                await api.wechatUnbind();
                onChange();
              });
            }}
          >
            解绑
          </button>
        </div>
      }
    >
      <div className="index-status">
        <span className={"dot " + (!unhealthy ? "dot-ok" : "dot-warn")} />
        {state.status === "error" ? "连接异常" : stalled ? "轮询已暂停" : "运行中"}
      </div>
      {stalled && !state.lastError && (
        <div className="form-error">后台轮询任务已停止，请点击「恢复轮询」或等待定时巡检自动拉起。</div>
      )}
      {state.lastError && <div className="form-error">{state.lastError}</div>}
      <div className="kv">
        <span className="muted">Bot</span>
        <span className="mono small">{state.botId ?? "—"}</span>
        <span className="muted">连接时间</span>
        <span>{formatDate(state.connectedAt ?? null)}</span>
        <span className="muted">最近收到</span>
        <span>{formatDate(state.lastEventAt ?? null, "还没有收到消息")}</span>
      </div>
      <SaveError state={save} />
    </Card>
  );
}

function Binder({ onConnected }: { onConnected: () => void }) {
  const [qr, setQr] = useState<{ img: string; expiresAt: number } | null>(null);
  const [status, setStatus] = useState<QrPollStatus | null>(null);
  const [retry, setRetry] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [now, setNow] = useState(Date.now());
  const [code, setCode] = useState("");
  const polling = useRef(0);

  async function fetchQr() {
    setError(null);
    setStatus(null);
    setCode("");
    const gen = ++polling.current;
    try {
      const [r, { default: QRCode }] = await Promise.all([api.wechatQrcode(), import("qrcode")]);
      setQr({ img: await QRCode.toDataURL(r.qrContent, { margin: 1, width: 240 }), expiresAt: r.expiresAt });
      setStatus("wait");
      poll(gen);
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  }

  // 循环查询扫码状态；每次请求服务端最多挂起约 20 秒
  async function poll(gen: number) {
    while (gen === polling.current) {
      try {
        const r = await api.wechatQrStatus();
        if (gen !== polling.current) return;
        setStatus(r.status);
        setRetry(Boolean(r.retry));
        if (r.status === "confirmed") return onConnected();
        if (r.status === "error") return setError(r.error ?? "连接失败");
        if (["expired", "verify_code_blocked", "already_bound", "none"].includes(r.status)) return;
        if (r.status === "need_verifycode") await new Promise((res) => setTimeout(res, 1500));
      } catch {
        await new Promise((res) => setTimeout(res, 3000));
      }
    }
  }

  useEffect(() => () => void polling.current++, []);
  useEffect(() => {
    if (!qr) return;
    const t = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(t);
  }, [qr]);

  const left = qr ? Math.max(0, Math.round((qr.expiresAt - now) / 1000)) : 0;
  const expired = status === "expired" || (qr && left === 0);

  async function submitCode(e: FormEvent) {
    e.preventDefault();
    try {
      await api.wechatVerify(code);
      setStatus("scaned");
      setCode("");
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }

  return (
    <Card title="连接微信" desc="用手机微信扫描二维码，把 ClawBot 连接到 mote。">
      <div className="wechat-bind">
        <div className={"qr-box" + (expired ? " expired" : "")}>
          {qr ? <img src={qr.img} alt="微信二维码" /> : <div className="qr-empty muted small">点击下方按钮获取二维码</div>}
          {qr && expired && (
            <button className="btn btn-primary btn-sm qr-refresh" onClick={fetchQr}>刷新二维码</button>
          )}
        </div>
        <div className="wechat-steps">
          <ol className="muted small">
            <li>打开手机微信，扫描左侧二维码</li>
            <li>在手机上确认连接；如果出现数字，在下面输入</li>
            <li>连接成功后，在微信里给 ClawBot 发一条消息试试</li>
          </ol>
          {status && (
            <div className="index-status">
              <span className={"dot " + (status === "scaned" ? "dot-busy" : expired || status === "verify_code_blocked" ? "dot-warn" : "dot-ok")} />
              {expired ? STATUS_TEXT.expired : STATUS_TEXT[status] ?? status}
              {qr && !expired && <span className="muted small">· {Math.floor(left / 60)}:{String(left % 60).padStart(2, "0")} 后过期</span>}
            </div>
          )}
          {status === "need_verifycode" && (
            <form className="form-row" onSubmit={submitCode}>
              <label className="grow">
                <span>{retry ? "数字不匹配，请重新输入" : "手机上显示的数字"}</span>
                <input className="mono" inputMode="numeric" autoFocus required value={code} onChange={(e) => setCode(e.target.value)} />
              </label>
              <button className="btn btn-primary btn-sm form-row-btn">提交</button>
            </form>
          )}
          {error && <div className="form-error">{error}</div>}
          {!qr && <button className="btn btn-primary" onClick={fetchQr}>获取二维码</button>}
        </div>
      </div>
    </Card>
  );
}

function RulesCard({ state, onChange }: { state: WechatState; onChange: (r: WechatRules) => void }) {
  const save = useSaveState();
  /** 串行提交：连续点多行时，后到的响应不会把已改过的开关改回去 */
  const apply = (patch: Partial<WechatRules>) =>
    save.enqueue(async () => onChange((await api.wechatRules(patch)).rules));
  return (
    <Card title="收录规则" actions={<SaveStatus state={save} />}>
      <div className="check-list">
        {RULES.map((r) => (
          <label key={r.key} className="check check-desc">
            <input
              type="checkbox"
              checked={state.rules[r.key]}
              onChange={(e) => apply(rulePatch(r.key, e.target.checked))}
            />
            <span>
              <span>{r.label}</span>
              <span className="muted small">{r.desc}</span>
            </span>
          </label>
        ))}
      </div>
      <SaveError state={save} />
    </Card>
  );
}

function AutoTagCard({ state, onChange }: { state: WechatState; onChange: (r: WechatRules) => void }) {
  const save = useSaveState();
  const apply = (patch: Partial<WechatRules>) =>
    save.enqueue(async () => onChange((await api.wechatRules(patch)).rules));
  const { autoTag, autoTags } = state.rules;
  return (
    <Card
      title="自动标签"
      desc="来源已经用卡片上的图标标出，一般不需要再加标签。想在标签树里单独归类微信消息时再开启。"
      actions={<SaveStatus state={save} />}
    >
      <label className="check check-desc">
        <input type="checkbox" checked={autoTag} onChange={(e) => apply({ autoTag: e.target.checked })} />
        <span>
          <span>给微信收录的 memo 自动加标签</span>
          <span className="muted small">默认关闭。只对开启后新收录的 memo 生效，已有 memo 不变。</span>
        </span>
      </label>
      {autoTag && (
        <div className="auto-tag-body">
          <label className="field-label" htmlFor="wechat-tags">要添加的标签</label>
          <TagInput id="wechat-tags" value={autoTags} onChange={(tags) => apply({ autoTags: tags })} />
          <span className="muted small">可填多个，支持层级（如 收件箱/手机）。标签加在正文末尾，之后可以像普通标签一样编辑或删除。</span>
        </div>
      )}
      <SaveError state={save} />
    </Card>
  );
}
