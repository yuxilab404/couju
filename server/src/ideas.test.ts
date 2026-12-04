import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { IDEAS } from '@couju/protocol';
import { Accounts } from './accounts.ts';
import { createApp } from './app.ts';
import { Db } from './db.ts';
import { Feedback } from './feedback.ts';
import { Ideas, parseIdea } from './ideas.ts';
import { Ratings } from './ratings.ts';
import { Rooms } from './rooms.ts';
import { FakeMailer, testConfig } from './testutil.ts';

const idea = (over: Record<string, unknown> = {}) => ({
  id: 'coup',
  name: '政变',
  aka: 'Coup',
  players: { min: 2, max: 6 },
  minutes: 15,
  oneLine: '两张暗牌，真假身份',
  rules: [{ title: '开局', items: ['每人 2 张牌、2 枚金币'] }],
  ai: { level: '中', note: '本地规则 bot 能玩' },
  status: 'idea',
  addedAt: '2026-11-30',
  ...over,
});

describe('parseIdea', () => {
  it('合法的一条原样返回', () => {
    expect(parseIdea(idea())).toMatchObject({ id: 'coup', aka: 'Coup', players: { min: 2, max: 6 } });
  });
  it('id、状态、人数、规则不对就丢掉', () => {
    expect(parseIdea(idea({ id: 'Coup!' }))).toBeNull();
    expect(parseIdea(idea({ status: 'done' }))).toBeNull();
    expect(parseIdea(idea({ players: { min: 5, max: 2 } }))).toBeNull();
    expect(parseIdea(idea({ rules: [{ title: '开局', items: [1] }] }))).toBeNull();
    expect(parseIdea(idea({ ai: { level: '极高', note: 'x' } }))).toBeNull();
  });
});

describe('灵感区接口', () => {
  let app: ReturnType<typeof createApp>;
  let mailer: FakeMailer;
  let db: Db;
  let now = 1_764_550_000_000;

  const call = (method: string, path: string, opts: { cookie?: string; body?: unknown; auth?: string } = {}) =>
    app.fetch(
      new Request(`http://h${path}`, {
        method,
        headers: {
          ...(opts.cookie ? { cookie: opts.cookie } : {}),
          ...(opts.auth ? { authorization: opts.auth } : {}),
          ...(opts.body !== undefined ? { 'content-type': 'application/json' } : {}),
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
      }),
    );

  async function login(email: string): Promise<string> {
    await call('POST', '/api/auth/code', { body: { email } });
    const res = await call('POST', '/api/auth/verify', { body: { email, code: mailer.lastCode(email) } });
    expect(res.status).toBe(200);
    return res.headers.get('set-cookie')!.split(';')[0];
  }

  beforeEach(() => {
    const web = mkdtempSync(join(tmpdir(), 'couju-ideas-'));
    writeFileSync(join(web, 'ideas.json'), JSON.stringify([idea(), idea({ id: 'undercover', name: '谁是卧底', aka: undefined }), { id: 'bad' }]));
    const cfg = testConfig({ webDir: web, ideasToken: 'secret-token' });
    mailer = new FakeMailer();
    db = new Db(':memory:');
    db.run("INSERT INTO allowed_emails(email, created_at) VALUES ('friend@x.com', 0)");
    const accounts = new Accounts(db, cfg, mailer);
    const ideas = new Ideas(db, join(web, 'ideas.json'), () => now);
    app = createApp({ cfg, accounts, rooms: new Rooms(), ratings: new Ratings(db), ideas, feedback: new Feedback(db, cfg, mailer, ideas, () => now, () => {}) });
  });

  it('没登录不能看、不能投', async () => {
    expect((await call('GET', '/api/ideas')).status).toBe(401);
    expect((await call('PUT', '/api/ideas/coup/vote')).status).toBe(401);
  });

  it('列表带候选内容；格式不对的那条被跳过', async () => {
    const cookie = await login('friend@x.com');
    const { ideas } = await (await call('GET', '/api/ideas', { cookie })).json();
    expect(ideas.map((i: { id: string }) => i.id)).toEqual(['coup', 'undercover']);
    expect(ideas[0]).toMatchObject({ name: '政变', aka: 'Coup', voters: [], myVote: false, comments: 0 });
  });

  it('投票幂等，取消后减一；不存在的候选 404', async () => {
    const a = await login('friend@x.com');
    const b = await login('admin@x.com');
    await call('PUT', '/api/ideas/coup/vote', { cookie: a });
    await call('PUT', '/api/ideas/coup/vote', { cookie: a });
    await call('PUT', '/api/ideas/coup/vote', { cookie: b });
    let { ideas } = await (await call('GET', '/api/ideas', { cookie: a })).json();
    expect(ideas[0].voters).toHaveLength(2);
    expect(ideas[0].myVote).toBe(true);
    await call('DELETE', '/api/ideas/coup/vote', { cookie: a });
    ({ ideas } = await (await call('GET', '/api/ideas', { cookie: a })).json());
    expect(ideas[0].voters).toHaveLength(1);
    expect(ideas[0].myVote).toBe(false);
    expect((await call('PUT', '/api/ideas/nope/vote', { cookie: a })).status).toBe(404);
  });

  it('反馈：发、列、长度上限、只有本人或管理员能删', async () => {
    const a = await login('friend@x.com');
    const admin = await login('admin@x.com');
    const r = await call('POST', '/api/ideas/coup/comments', { cookie: a, body: { body: '  想玩，规则看懂了  ' } });
    const { comment } = await r.json();
    expect(comment).toMatchObject({ ideaId: 'coup', body: '想玩，规则看懂了' });
    expect((await call('POST', '/api/ideas/coup/comments', { cookie: a, body: { body: '' } })).status).toBe(400);
    const long = '好'.repeat(IDEAS.commentMaxChars + 1);
    expect((await call('POST', '/api/ideas/coup/comments', { cookie: a, body: { body: long } })).status).toBe(400);

    const { comment: other } = await (await call('POST', '/api/ideas/coup/comments', { cookie: admin, body: { body: '管理员的' } })).json();
    expect((await call('DELETE', `/api/ideas/comments/${other.id}`, { cookie: a })).status).toBe(403);
    expect((await call('DELETE', `/api/ideas/comments/${comment.id}`, { cookie: admin })).status).toBe(200);
    const { comments } = await (await call('GET', '/api/ideas/coup/comments', { cookie: a })).json();
    expect(comments.map((c: { body: string }) => c.body)).toEqual(['管理员的']);
  });

  it('每人每天反馈有上限', async () => {
    const a = await login('friend@x.com');
    for (let i = 0; i < IDEAS.commentsPerDay; i++) {
      expect((await call('POST', '/api/ideas/coup/comments', { cookie: a, body: { body: `第 ${i} 条` } })).status).toBe(200);
    }
    expect((await call('POST', '/api/ideas/coup/comments', { cookie: a, body: { body: '再来一条' } })).status).toBe(429);
  });

  it('导出：带对的 token 或管理员会话能读，带昵称和时间；since 只取之后的', async () => {
    const a = await login('friend@x.com');
    await call('PATCH', '/api/me', { cookie: a, body: { nickname: '阿菲' } });
    await call('PUT', '/api/ideas/coup/vote', { cookie: a });
    now += 1000;
    await call('POST', '/api/ideas/coup/comments', { cookie: a, body: { body: '想玩' } });

    expect((await call('GET', '/api/ideas/export')).status).toBe(401);
    expect((await call('GET', '/api/ideas/export', { auth: 'Bearer wrong' })).status).toBe(401);
    expect((await call('GET', '/api/ideas/export', { cookie: a })).status).toBe(403);

    const r = await (await call('GET', '/api/ideas/export', { auth: 'Bearer secret-token' })).json();
    const coup = r.ideas.find((i: { id: string }) => i.id === 'coup');
    expect(coup).toMatchObject({ name: '政变', aka: 'Coup', status: 'idea' });
    expect(coup.votes).toEqual([{ nickname: '阿菲', at: now - 1000 }]);
    expect(coup.comments).toEqual([{ nickname: '阿菲', body: '想玩', at: now }]);

    const admin = await login('admin@x.com');
    const later = await (await call('GET', `/api/ideas/export?since=${now}`, { cookie: admin })).json();
    const c2 = later.ideas.find((i: { id: string }) => i.id === 'coup');
    expect(c2.votes).toEqual([]);
    expect(c2.comments).toHaveLength(1);
  });

  it('ideas.json 换了内容后读到新的', async () => {
    const web = mkdtempSync(join(tmpdir(), 'couju-ideas-'));
    const ideas = new Ideas(db, join(web, 'ideas.json'));
    expect(await ideas.defs()).toEqual([]);
    writeFileSync(join(web, 'ideas.json'), JSON.stringify([idea()]));
    expect((await ideas.defs()).map((d) => d.id)).toEqual(['coup']);
    writeFileSync(join(web, 'ideas.json'), JSON.stringify([idea(), idea({ id: 'kittens', name: '炸弹猫' })]));
    expect((await ideas.defs()).map((d) => d.id)).toEqual(['coup', 'kittens']);
  });
});

describe('仓库里的 ideas.json', () => {
  it('每一条都合法，id 不重复', async () => {
    const { readFileSync } = await import('node:fs');
    const raw = JSON.parse(readFileSync(new URL('../../web/public/ideas.json', import.meta.url), 'utf8')) as unknown[];
    const parsed = raw.map(parseIdea);
    expect(parsed.every(Boolean), '有一条格式不对，服务端会跳过它').toBe(true);
    const ids = parsed.map((d) => d!.id);
    expect(new Set(ids).size).toBe(ids.length);
  });
  it('灵感区始终是 3 个候选：上线一个就补一个新的（ADR-0012）', async () => {
    const { readFileSync } = await import('node:fs');
    const raw = JSON.parse(readFileSync(new URL('../../web/public/ideas.json', import.meta.url), 'utf8')) as unknown[];
    const candidates = raw.map(parseIdea).filter((d) => d?.status === 'idea');
    expect(candidates, '把上线的候选改成 live 时，同一个 PR 里补一个新候选').toHaveLength(3);
  });
});
