/**
 * 朋友反馈（ADR-0012）：顶栏一个「反馈」按钮，对局中也能点；弹窗里随手写，顺带勾想玩的游戏类型。
 * 以及上线提醒：反馈的东西 / 投票想玩的游戏上线后，打开凑局弹一次。
 */
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react';
import { FEEDBACK, GAME_TYPES, type FeedbackContext, type ShipNotice } from '@couju/protocol';
import { appPath } from '../base.ts';
import { Store } from '../store.ts';
import { api } from './api.ts';

/** 房间页把当前这一桌写进来，提交反馈时带上，方便知道是在哪儿遇到的 */
export const feedbackWhere = new Store<Omit<FeedbackContext, 'path'>>({});

/** 谁都能打开反馈弹窗；types=true 时把「想玩什么类型」放在前面（灵感区用） */
export const feedbackUi = new Store<{ open: boolean; types: boolean }>({ open: false, types: false });
export function openFeedback(types = false): void {
  markFeedbackSeen();
  feedbackUi.set({ open: true, types });
}

/** 没点过反馈的人，按钮上挂一个小红点；点开过一次就不再挂 */
const SEEN_KEY = 'couju.feedback.seen';
const feedbackSeen = new Store<boolean>(readSeen());
function readSeen(): boolean {
  try {
    return localStorage.getItem(SEEN_KEY) === '1';
  } catch {
    return true;
  }
}
function markFeedbackSeen(): void {
  if (feedbackSeen.get()) return;
  try {
    localStorage.setItem(SEEN_KEY, '1');
  } catch {
    /* 隐私模式等存不了就算了，只是少个小红点 */
  }
  feedbackSeen.set(() => true);
}

/** 顶栏的反馈按钮：主题色实心胶囊，比旁边的文字链接显眼；没点过的人带个小红点 */
export function FeedbackButton() {
  const seen = useSyncExternalStore(feedbackSeen.subscribe, feedbackSeen.get);
  return (
    <button className="feedback-btn" onClick={() => openFeedback()}>
      <span aria-hidden="true">💬</span>
      反馈
      {!seen && <span className="feedback-dot" aria-hidden="true" />}
    </button>
  );
}

/** 页面里的「说两句」入口：大厅一张卡片、每局结算里一行 */
export function FeedbackPrompt({ text, compact = false }: { text: string; compact?: boolean }) {
  return (
    <div className={compact ? 'feedback-prompt compact' : 'card feedback-prompt'}>
      <span>{text}</span>
      <button className={compact ? 'small' : 'primary'} onClick={() => openFeedback()}>
        说两句
      </button>
    </div>
  );
}

/** 点遮罩、"关闭"或 Esc 关掉；手机上占满宽度，内容长时弹窗里面滚动 */
function Dialog({ label, onClose, children }: { label: string; onClose(): void; children: ReactNode }) {
  const close = useRef(onClose);
  close.current = onClose;
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => e.key === 'Escape' && close.current();
    addEventListener('keydown', onKey);
    return () => removeEventListener('keydown', onKey);
  }, []);
  return (
    <div className="rules-overlay" onClick={(e) => e.target === e.currentTarget && onClose()}>
      <div className="card rules-dialog feedback-dialog" role="dialog" aria-modal="true" aria-label={label}>
        {children}
      </div>
    </div>
  );
}

export function FeedbackDialog() {
  const { open, types: typesFirst } = useSyncExternalStore(feedbackUi.subscribe, feedbackUi.get);
  if (!open) return null;
  return <FeedbackForm typesFirst={typesFirst} onClose={() => feedbackUi.set({ open: false })} />;
}

function FeedbackForm({ typesFirst, onClose }: { typesFirst: boolean; onClose(): void }) {
  const [text, setText] = useState('');
  const [types, setTypes] = useState<string[]>([]);
  const [custom, setCustom] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const textRef = useRef<HTMLTextAreaElement>(null);
  useEffect(() => {
    if (!typesFirst) textRef.current?.focus();
  }, [typesFirst]);

  const allTypes = custom.trim() ? [...types, custom.trim()] : types;
  const canSend = !busy && (text.trim().length > 0 || allTypes.length > 0);
  const toggle = (t: string) => setTypes((v) => (v.includes(t) ? v.filter((x) => x !== t) : [...v, t]));

  async function send() {
    setBusy(true);
    setError(null);
    try {
      const where = feedbackWhere.get();
      const context: FeedbackContext = { path: appPath(location.pathname), ...where };
      await api('POST', '/api/feedback', { body: text.trim(), gameTypes: allTypes, context });
      setDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  const typePicker = (
    <fieldset className="feedback-types">
      <legend>想玩什么类型的游戏？（可多选，选填）</legend>
      <div className="chips">
        {GAME_TYPES.map((t) => (
          <button key={t} type="button" className="small chip" aria-pressed={types.includes(t)} onClick={() => toggle(t)}>
            {t}
          </button>
        ))}
      </div>
      <input
        aria-label="别的类型"
        placeholder="别的类型，比如「自走棋」"
        value={custom}
        maxLength={FEEDBACK.customTypeMaxChars}
        onChange={(e) => setCustom(e.target.value)}
      />
    </fieldset>
  );
  const textBox = (
    <label className="feedback-text">
      哪里不顺手、想要什么功能，随便说
      <textarea
        ref={textRef}
        rows={4}
        value={text}
        maxLength={FEEDBACK.maxChars}
        placeholder="比如：出牌按钮在手机上太小了"
        onChange={(e) => setText(e.target.value)}
      />
    </label>
  );

  return (
    <Dialog label="反馈" onClose={onClose}>
      <div className="rules-head">
        <h3>{done ? '收到了' : '反馈'}</h3>
        <button className="small" onClick={onClose}>
          关闭
        </button>
      </div>
      {done ? (
        <div className="feedback-body">
          <p>谢谢！已经转给 Claude 排上了，做好上线后你打开凑局会看到提醒。</p>
          <button className="primary" onClick={onClose}>
            好
          </button>
        </div>
      ) : (
        <form
          className="feedback-body"
          onSubmit={(e) => {
            e.preventDefault();
            if (canSend) void send();
          }}
        >
          {typesFirst ? (
            <>
              {typePicker}
              {textBox}
            </>
          ) : (
            <>
              {textBox}
              {typePicker}
            </>
          )}
          {error && <p className="error small">{error}</p>}
          <div className="row">
            <span className="muted small grow">新游戏会照大家想玩的类型来挑</span>
            <button type="submit" className="primary" disabled={!canSend}>
              {busy ? '发送中…' : '发送'}
            </button>
          </div>
        </form>
      )}
    </Dialog>
  );
}

/** 上线提醒：打开凑局时拉一次没看过的，有就弹出来，点「知道了」标记已看 */
export function ShipNotices() {
  const [list, setList] = useState<ShipNotice[]>([]);
  useEffect(() => {
    let live = true;
    // 拉不到就算了，不影响玩
    api<{ notices: ShipNotice[] }>('GET', '/api/me/notices').then(
      (r) => live && setList(r.notices),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  if (list.length === 0) return null;
  const dismiss = () => {
    void api('POST', '/api/me/notices/seen', { ids: list.map((n) => n.id) }).catch(() => {});
    setList([]);
  };
  return (
    <Dialog label="已上线" onClose={() => dismiss()}>
      <div className="rules-head">
        <h3>你提的已经上线了</h3>
      </div>
      <div className="feedback-body">
        <ul className="notice-list">
          {list.map((n) => (
            <li key={n.id}>{n.text}</li>
          ))}
        </ul>
        <div className="row">
          <span className="spacer" />
          <button className="primary" onClick={() => dismiss()}>
            知道了
          </button>
        </div>
      </div>
    </Dialog>
  );
}
