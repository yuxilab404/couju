import { useEffect, useState } from 'react';
import type { IdeaSummary, RoomSummary } from '@couju/protocol';
import { href } from '../base.ts';
import type { LobbyMeta } from '../wire.ts';
import { api } from './api.ts';
import { usePlatform } from './App.tsx';
import { Avatar } from './Avatar.tsx';
import { GameLaunchTiles } from './GameTiles.tsx';
import { ideasTeaser, type IdeasTeaser } from './ideasTeaser.ts';
import { navigate } from './router.ts';
import { FeedbackPrompt } from './Feedback.tsx';

const PHASE: Record<string, string> = { waiting: '等人中', playing: '游戏中', ended: '结算中' };

export function Lobby() {
  const { conn, games } = usePlatform();
  const [rooms, setRooms] = useState<RoomSummary[] | null>(null);
  const [joinId, setJoinId] = useState('');

  useEffect(() => {
    const off = conn.onMessage((m) => {
      if (m.t === 'lobby.rooms') setRooms(m.rooms);
    });
    const offOpen = conn.onOpen(() => conn.send({ t: 'lobby.watch' }));
    return () => {
      off();
      offOpen();
      conn.send({ t: 'lobby.unwatch' });
    };
  }, [conn]);

  return (
    <div className="lobby">
      <IdeasCard />
      <section className="card">
        <div className="row between">
          <h2>开一桌</h2>
          <button className="primary" onClick={() => navigate('/room/new')}>
            建房
          </button>
        </div>
        <p className="muted small">现在能玩下面 {games.length} 个游戏，点一个直接开桌，进房后也能换。空位可以放机器人。</p>
        <GameLaunchTiles games={games} onLaunch={(id) => navigate(`/room/new?game=${encodeURIComponent(id)}`)} />
        <form
          className="row"
          onSubmit={(e) => {
            e.preventDefault();
            const id = joinId.trim().toLowerCase();
            if (id) navigate(`/room/${id}`);
          }}
        >
          <input placeholder="输入房间号加入" value={joinId} onChange={(e) => setJoinId(e.target.value)} maxLength={6} />
          <button type="submit" disabled={!joinId.trim()}>
            加入
          </button>
        </form>
      </section>

      <FeedbackPrompt text="哪里不好玩、想要什么功能、想玩什么游戏？告诉我们，做好了会通知你。" />

      <section className="card">
        <h2>正在进行</h2>
        {rooms === null ? (
          <p className="muted">加载中…</p>
        ) : rooms.length === 0 ? (
          <p className="muted">现在没有房间，建一个叫朋友进来吧。</p>
        ) : (
          <ul className="room-list">
            {rooms.map((r) => {
              const meta = r.meta as LobbyMeta | null;
              return (
                <li key={r.id}>
                  <button className="room-item" onClick={() => navigate(`/room/${r.id}`)}>
                    <span className="room-title">
                      {meta?.gameName ?? '新房间'}
                      <span className="tag">{meta ? PHASE[meta.phase] : '等人中'}</span>
                    </span>
                    <span className="muted small">
                      房间 {r.id} · 房主 {r.hostName}
                      {meta && ` · ${meta.humans}/${meta.seats} 人`}
                    </span>
                    <span className="avatars">
                      {r.members.map((u) => (
                        <Avatar key={u.id} name={u.nickname} url={u.avatarUrl} id={u.id} size={24} />
                      ))}
                    </span>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </section>
    </div>
  );
}

/** 大厅顶上的灵感区入口：有候选就显示，整张卡点一下进 /ideas */
function IdeasCard() {
  const [t, setT] = useState<IdeasTeaser | null>(null);
  useEffect(() => {
    let live = true;
    // 拉不到就不显示，不影响开桌
    api<{ ideas: IdeaSummary[] }>('GET', '/api/ideas').then(
      (r) => live && setT(ideasTeaser(r.ideas)),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  if (!t) return null;
  return (
    <a className="card ideas-teaser" href={href('/ideas')} onClick={(e) => (e.preventDefault(), navigate('/ideas'))}>
      <span className="teaser-badge">投票中</span>
      <h2>下一个游戏投票中</h2>
      <span className="teaser-names">
        {t.top.join('、')}
        {t.count > t.top.length && ` 等 ${t.count} 个候选`}
      </span>
      <span className="teaser-foot">
        {t.voters.length > 0 && (
          <span className="teaser-avatars">
            {t.voters.map((u) => (
              <Avatar key={u.id} name={u.nickname} url={u.avatarUrl} id={u.id} size={22} />
            ))}
          </span>
        )}
        <span className="muted small">
          {t.voterCount > 0 ? `${t.voterCount} 人投了` : '还没人投'}
          {t.mine.length > 0 ? `，你投了${t.mine.join('、')}` : '，你还没投'}
        </span>
        <span className="spacer" />
        <span className="teaser-cta">去投票 →</span>
      </span>
    </a>
  );
}
