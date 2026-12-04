/**
 * 灵感区（ADR-0011）：候选游戏、规则、投「想玩」和留反馈。
 * 候选内容来自 ideas.json（服务端合并了票数），这里只管显示和提交。
 */
import { useCallback, useEffect, useState } from 'react';
import { FEEDBACK, IDEAS, type IdeaComment, type IdeaStatus, type IdeaSummary } from '@couju/protocol';
import { href } from '../base.ts';
import { api } from './api.ts';
import { playersText } from './GameTiles.tsx';
import { usePlatform } from './App.tsx';
import { openFeedback } from './Feedback.tsx';
import { Avatar } from './Avatar.tsx';
import { navigate } from './router.ts';

const STATUS_TEXT: Record<IdeaStatus, string> = { idea: '候选', building: '在做', live: '已上线', shelved: '搁置' };
const ORDER: IdeaStatus[] = ['idea', 'building', 'live', 'shelved'];


function useIdeas() {
  const [ideas, setIdeas] = useState<IdeaSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const reload = useCallback(() => {
    api<{ ideas: IdeaSummary[] }>('GET', '/api/ideas').then((r) => setIdeas(r.ideas), (e: Error) => setError(e.message));
  }, []);
  useEffect(reload, [reload]);
  return { ideas, error, reload };
}

export function Ideas({ ideaId }: { ideaId: string | null }) {
  const { ideas, error, reload } = useIdeas();
  if (error) return <p className="error">{error}</p>;
  if (!ideas) return <p className="muted">加载中…</p>;
  if (ideaId) {
    const idea = ideas.find((i) => i.id === ideaId);
    if (!idea)
      return (
        <section className="card">
          <p>没找到这个候选，可能已经改名或下架了。</p>
          <button onClick={() => navigate('/ideas')}>回灵感区</button>
        </section>
      );
    return <IdeaDetail idea={idea} onChange={reload} />;
  }
  return <IdeaList ideas={ideas} onChange={reload} />;
}

function IdeaList({ ideas, onChange }: { ideas: IdeaSummary[]; onChange(): void }) {
  // 已上线的去大厅玩，搁置的不再投：都先收起来
  const [showFolded, setShowFolded] = useState<Partial<Record<IdeaStatus, boolean>>>({});
  const groups = ORDER.map((status) => ({
    status,
    items: ideas.filter((i) => i.status === status).sort((a, b) => b.voters.length - a.voters.length),
  })).filter((g) => g.items.length > 0);

  return (
    <div className="ideas">
      <section className="card">
        <h2>灵感</h2>
        <p className="muted small">
          想玩哪个就点「想玩」，满 {FEEDBACK.ideaVoteThreshold} 个人想玩就排上开发，上线了会通知投票的人。看完规则有想法就留一句。
        </p>
      </section>
      <section className="card ideas-ask">
        <span className="grow">这几个都不想玩？说说你想玩什么类型的，下一批候选照这个挑。</span>
        <button className="small" onClick={() => openFeedback(true)}>
          我想玩…
        </button>
      </section>
      {groups.length === 0 && <p className="muted">还没有候选。</p>}
      {groups.map((g) =>
        (g.status === 'shelved' || g.status === 'live') && !showFolded[g.status] ? (
          <button key={g.status} className="small" onClick={() => setShowFolded((v) => ({ ...v, [g.status]: true }))}>
            看{STATUS_TEXT[g.status]}的（{g.items.length}）
          </button>
        ) : (
          <section key={g.status} className="idea-group">
            <h3>
              {STATUS_TEXT[g.status]}
              <span className="tag">{g.items.length}</span>
            </h3>
            <ul className="idea-list">
              {g.items.map((i) => (
                <li key={i.id} className="card idea-card">
                  <a
                    className="idea-main"
                    href={href(`/ideas/${i.id}`)}
                    onClick={(e) => (e.preventDefault(), navigate(`/ideas/${i.id}`))}
                  >
                    <span className="idea-title">
                      {i.name}
                      {i.aka && <span className="muted idea-aka">（{i.aka}）</span>}
                    </span>
                    <span className="muted small">
                      {playersText(i.players)} · 约 {i.minutes} 分钟 · AI 补位难度{i.ai.level}
                    </span>
                    <span className="small">{i.oneLine}</span>
                  </a>
                  <div className="idea-foot">
                    <VoteButton idea={i} onChange={onChange} />
                    <Voters idea={i} />
                    <span className="spacer" />
                    <span className="muted small">{i.comments} 条反馈</span>
                  </div>
                </li>
              ))}
            </ul>
          </section>
        ),
      )}
    </div>
  );
}

function VoteButton({ idea, onChange }: { idea: IdeaSummary; onChange(): void }) {
  const [busy, setBusy] = useState(false);
  // 只有候选能投；在做、上线、搁置的只显示票数
  if (idea.status !== 'idea') return <span className="muted small">{idea.voters.length} 人想玩</span>;
  return (
    <button
      className={idea.myVote ? 'primary small' : 'small'}
      aria-pressed={idea.myVote}
      disabled={busy}
      onClick={async () => {
        setBusy(true);
        try {
          await api(idea.myVote ? 'DELETE' : 'PUT', `/api/ideas/${idea.id}/vote`);
          onChange();
        } finally {
          setBusy(false);
        }
      }}
    >
      {idea.myVote ? '想玩 ✓' : '想玩'} · {idea.voters.length}
    </button>
  );
}

function Voters({ idea }: { idea: IdeaSummary }) {
  if (idea.voters.length === 0) return null;
  const shown = idea.voters.slice(0, 6);
  return (
    <span className="idea-voters" title={idea.voters.map((u) => u.nickname).join('、')}>
      {shown.map((u) => (
        <Avatar key={u.id} name={u.nickname} url={u.avatarUrl} id={u.id} size={22} />
      ))}
      {idea.voters.length > shown.length && <span className="muted small">+{idea.voters.length - shown.length}</span>}
    </span>
  );
}

function IdeaDetail({ idea, onChange }: { idea: IdeaSummary; onChange(): void }) {
  const { games } = usePlatform();
  const live = idea.gameId ? games.find((g) => g.id === idea.gameId) : undefined;
  return (
    <div className="ideas">
      <button className="small idea-back" onClick={() => navigate('/ideas')}>
        ← 灵感
      </button>
      <section className="card idea-detail">
        <h2>
          {idea.name}
          {idea.aka && <span className="muted idea-aka">（原名 {idea.aka}）</span>}
          <span className="tag">{STATUS_TEXT[idea.status]}</span>
        </h2>
        <p className="muted small">
          {playersText(idea.players)} · 约 {idea.minutes} 分钟
        </p>
        <p>{idea.oneLine}</p>
        <div className="idea-foot">
          <VoteButton idea={idea} onChange={onChange} />
          <Voters idea={idea} />
          {live && (
            <>
              <span className="spacer" />
              <button className="small" onClick={() => navigate(`/room/new?game=${encodeURIComponent(live.id)}`)}>
                去开一桌
              </button>
            </>
          )}
        </div>
        <div className="rules-doc idea-rules">
          {idea.rules.map((sec) => (
            <div key={sec.title}>
              <h4>{sec.title}</h4>
              <ul>
                {sec.items.map((it, n) => (
                  <li key={n}>{it}</li>
                ))}
              </ul>
            </div>
          ))}
          <h4>AI 补位：{idea.ai.level}</h4>
          <p>{idea.ai.note}</p>
        </div>
      </section>
      <Comments ideaId={idea.id} onChange={onChange} />
    </div>
  );
}

function Comments({ ideaId, onChange }: { ideaId: string; onChange(): void }) {
  const { me } = usePlatform();
  const [list, setList] = useState<IdeaComment[] | null>(null);
  const [text, setText] = useState('');
  const [busy, setBusy] = useState(false);
  const [msg, setMsg] = useState<string | null>(null);

  const load = useCallback(() => {
    api<{ comments: IdeaComment[] }>('GET', `/api/ideas/${ideaId}/comments`).then((r) => setList(r.comments), (e: Error) => setMsg(e.message));
  }, [ideaId]);
  useEffect(load, [load]);

  async function run(fn: () => Promise<unknown>) {
    setBusy(true);
    setMsg(null);
    try {
      await fn();
      load();
      onChange();
    } catch (e) {
      setMsg((e as Error).message);
    } finally {
      setBusy(false);
    }
  }

  return (
    <section className="card">
      <h3>反馈</h3>
      <form
        className="idea-form"
        onSubmit={(e) => {
          e.preventDefault();
          void run(async () => {
            await api('POST', `/api/ideas/${ideaId}/comments`, { body: text });
            setText('');
          });
        }}
      >
        <label>
          想说点什么（玩过没、想怎么改、规则哪里没看懂）
          <textarea value={text} maxLength={IDEAS.commentMaxChars} rows={3} onChange={(e) => setText(e.target.value)} />
        </label>
        <div className="row between">
          <span className="muted small">
            {[...text].length}/{IDEAS.commentMaxChars}
          </span>
          <button type="submit" className="primary" disabled={busy || !text.trim()}>
            发送
          </button>
        </div>
      </form>
      {msg && <p className="small error">{msg}</p>}
      {list === null ? (
        <p className="muted small">加载中…</p>
      ) : list.length === 0 ? (
        <p className="muted small">还没有人留言。</p>
      ) : (
        <ul className="idea-comments">
          {list.map((c) => (
            <li key={c.id}>
              <Avatar name={c.user.nickname} url={c.user.avatarUrl} id={c.user.id} size={28} />
              <div className="grow">
                <div className="small">
                  <b>{c.user.nickname}</b>
                  <span className="muted"> · {new Date(c.at).toLocaleString('zh-CN', { month: 'numeric', day: 'numeric', hour: '2-digit', minute: '2-digit' })}</span>
                </div>
                <p className="idea-comment-body">{c.body}</p>
              </div>
              {(c.user.id === me.id || me.isAdmin) && (
                <button className="small" disabled={busy} onClick={() => void run(() => api('DELETE', `/api/ideas/comments/${c.id}`))}>
                  删除
                </button>
              )}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
