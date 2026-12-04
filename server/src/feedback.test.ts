import { mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { FEEDBACK } from '@couju/protocol';
import { Accounts } from './accounts.ts';
import { createApp } from './app.ts';
import { Db } from './db.ts';
import { cleanContext, cleanTypes, Feedback } from './feedback.ts';
import { Ideas } from './ideas.ts';
import { Ratings } from './ratings.ts';
import { Rooms } from './rooms.ts';
import { FakeMailer, testConfig } from './testutil.ts';

const idea = (id: string, name: string, status = 'idea') => ({
  id, name, players: { min: 2, max: 6 }, minutes: 15, oneLine: '一句话',
  rules: [{ title: '开局', items: ['发牌'] }], ai: { level: '中', note: '规则 bot' }, status, addedAt: '2026-11-30',
});

const AGENT = 'agent@mail.test';

describe('反馈与上线提醒', () => {
  let app: ReturnType<typeof createApp>;
  let mailer: FakeMailer;
  let db: Db;
  let feedback: Feedback;
  const now = 1_764_550_000_000;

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
  const mails = () => mailer.sent.filter((m) => m.to === AGENT);

  function setup(mailTo: string[] = [AGENT]) {
    const web = mkdtempSync(join(tmpdir(), 'couju-fb-'));
    writeFileSync(join(web, 'ideas.json'), JSON.stringify([idea('coup', '政变'), idea('kittens', '炸弹猫'), idea('old', '老游戏', 'live')]));
    const cfg = testConfig({ webDir: web, feedbackMailTo: mailTo, opsToken: 'ops-token' });
    mailer = new FakeMailer();
    db = new Db(':memory:');
    for (const e of ['a@x.com', 'b@x.com', 'c@x.com']) db.run('INSERT INTO allowed_emails(email, created_at) VALUES (?, 0)', e);
    const ideas = new Ideas(db, join(web, 'ideas.json'), () => now);
    feedback = new Feedback(db, cfg, mailer, ideas, () => now, () => {});
    app = createApp({ cfg, accounts: new Accounts(db, cfg, mailer), rooms: new Rooms(), ratings: new Ratings(db), ideas, feedback });
  }
  beforeEach(() => setup());

  it('清洗前端带来的位置和类型', () => {
    expect(cleanContext({ path: '/room/abc', roomId: 'abc', gameId: 'doudizhu', evil: 'x', phase: 1 })).toEqual({
      path: '/room/abc', roomId: 'abc', gameId: 'doudizhu',
    });
    expect(cleanContext(null)).toEqual({ path: '' });
    expect(cleanTypes(['卡牌', '卡牌', ' 自走棋 ', 3, 'x'.repeat(99)])).toEqual(['卡牌', '自走棋', 'x'.repeat(FEEDBACK.customTypeMaxChars)]);
  });

  it('提交反馈 → 发一封邮件给配置的邮箱，内容带人、位置、类型、原话（转义）', async () => {
    const a = await login('a@x.com');
    expect((await call('POST', '/api/feedback', { body: { body: 'x' } })).status).toBe(401);
    const r = await call('POST', '/api/feedback', {
      cookie: a,
      body: { body: '出牌按钮太小 <b>', gameTypes: ['嘴炮推理'], context: { path: '/room/abc', roomId: 'abc', gameName: '斗地主', phase: 'playing' } },
    });
    expect(r.status).toBe(200);
    const { id } = await r.json();
    await feedback.flush();
    expect(mails()).toHaveLength(1);
    const m = mails()[0];
    expect(m.subject).toBe(`[凑局反馈 #${id}] a：出牌按钮太小 <b>`);
    expect(m.html).toContain('出牌按钮太小 &lt;b&gt;');
    expect(m.html).toContain('斗地主（对局中） · 房间 abc');
    expect(m.html).toContain('嘴炮推理');
    expect(m.html).toContain(`/api/ops/feedback/${id}/shipped`);
    // 再 flush 不重发
    await feedback.flush();
    expect(mails()).toHaveLength(1);
  });

  it('空反馈和超长反馈被拒；只选类型也行', async () => {
    const a = await login('a@x.com');
    expect((await call('POST', '/api/feedback', { cookie: a, body: { body: '  ' } })).status).toBe(400);
    expect((await call('POST', '/api/feedback', { cookie: a, body: { body: 'x'.repeat(FEEDBACK.maxChars + 1) } })).status).toBe(400);
    expect((await call('POST', '/api/feedback', { cookie: a, body: { gameTypes: ['合作'] } })).status).toBe(200);
  });

  it('发信失败先存着，下次补发', async () => {
    const a = await login('a@x.com');
    mailer.fail = true;
    await call('POST', '/api/feedback', { cookie: a, body: { body: '第一条' } });
    await feedback.flush();
    expect(mails()).toHaveLength(0);
    mailer.fail = false;
    await feedback.flush();
    expect(mails()).toHaveLength(1);
  });

  it('多个收件人：一个失败只补发给它，已经收到的不重发；额度按实际发出的封数算', async () => {
    setup([AGENT, 'owner@mail.test']);
    const a = await login('a@x.com');
    mailer.failFor.add('owner@mail.test');
    await call('POST', '/api/feedback', { cookie: a, body: { body: '第一条' } });
    await feedback.flush();
    await feedback.flush();
    expect(mailer.sent.filter((m) => m.subject.startsWith('[凑局反馈')).map((m) => m.to)).toEqual([AGENT]);
    mailer.failFor.clear();
    await feedback.flush();
    expect(mailer.sent.filter((m) => m.subject.startsWith('[凑局反馈')).map((m) => m.to)).toEqual([AGENT, 'owner@mail.test']);
    await feedback.flush();
    expect(mailer.sent.filter((m) => m.subject.startsWith('[凑局反馈'))).toHaveLength(2);

    // 今天已经发了 FEEDBACK.mailsPerDay - 1 封：下一条只够发给一个收件人
    for (let i = 0; i < FEEDBACK.mailsPerDay - 3; i++) db.run('INSERT INTO mail_log(ref, recipient, sent_at) VALUES (?,?,?)', `x:${i}`, AGENT, now);
    await call('POST', '/api/feedback', { cookie: a, body: { body: '第二条' } });
    await feedback.flush();
    expect(mailer.sent.filter((m) => m.subject.includes('第二条')).map((m) => m.to)).toEqual([AGENT]);
  });

  it('已经标记上线的候选不再发「可以排开发」邮件', async () => {
    const a = await login('a@x.com');
    const b = await login('b@x.com');
    // 没到门槛就直接标记上线
    await call('POST', '/api/ops/ideas/kittens/shipped', { auth: 'Bearer ops-token' });
    // 到了门槛、邮件还没发出去就上线了
    mailer.fail = true;
    await call('PUT', '/api/ideas/coup/vote', { cookie: a });
    await call('PUT', '/api/ideas/coup/vote', { cookie: b });
    await feedback.flush();
    await call('POST', '/api/ops/ideas/coup/shipped', { auth: 'Bearer ops-token' });
    mailer.fail = false;
    await feedback.flush();
    expect(mails()).toHaveLength(0);
  });

  it('没配收件人就只存库，不发信', async () => {
    setup([]);
    const a = await login('a@x.com');
    await call('POST', '/api/feedback', { cookie: a, body: { body: '存着' } });
    await feedback.flush();
    expect(mails()).toHaveLength(0);
  });

  it('候选满 2 票发一封邮件，取消再投不重发；已上线的候选不发', async () => {
    const a = await login('a@x.com');
    const b = await login('b@x.com');
    await call('PUT', '/api/ideas/coup/vote', { cookie: a });
    await feedback.flush();
    expect(mails()).toHaveLength(0);
    await call('PUT', '/api/ideas/coup/vote', { cookie: b });
    await feedback.flush();
    expect(mails()).toHaveLength(1);
    expect(mails()[0].subject).toBe('[凑局灵感] 政变 已有 2 人想玩');
    expect(mails()[0].html).toContain('/api/ops/ideas/coup/shipped');
    await call('DELETE', '/api/ideas/coup/vote', { cookie: b });
    await call('PUT', '/api/ideas/coup/vote', { cookie: b });
    await feedback.flush();
    expect(mails()).toHaveLength(1);
    await call('PUT', '/api/ideas/old/vote', { cookie: a });
    await call('PUT', '/api/ideas/old/vote', { cookie: b });
    await feedback.flush();
    expect(mails()).toHaveLength(1);
  });

  it('运维接口要 token 或管理员；标记上线后反馈人和投票人各弹一次提醒', async () => {
    const a = await login('a@x.com');
    const b = await login('b@x.com');
    const { id } = await (await call('POST', '/api/feedback', { cookie: a, body: { body: '想要一个反馈按钮' } })).json();
    await call('PUT', '/api/ideas/coup/vote', { cookie: a });
    await call('PUT', '/api/ideas/coup/vote', { cookie: b });

    expect((await call('POST', `/api/ops/feedback/${id}/shipped`)).status).toBe(401);
    expect((await call('POST', `/api/ops/feedback/${id}/shipped`, { cookie: a })).status).toBe(403);
    expect((await call('POST', `/api/ops/feedback/${id}/shipped`, { auth: 'Bearer wrong' })).status).toBe(401);
    const ok = await call('POST', `/api/ops/feedback/${id}/shipped`, { auth: 'Bearer ops-token', body: { note: '右上角点「反馈」' } });
    expect(await ok.json()).toEqual({ notified: 1 });
    // 重复标记不重复提醒
    expect(await (await call('POST', `/api/ops/feedback/${id}/shipped`, { auth: 'Bearer ops-token' })).json()).toEqual({ notified: 0 });
    expect(await (await call('POST', '/api/ops/ideas/coup/shipped', { auth: 'Bearer ops-token' })).json()).toEqual({ notified: 2 });
    expect((await call('POST', '/api/ops/feedback/999/shipped', { auth: 'Bearer ops-token' })).status).toBe(404);
    expect((await call('POST', '/api/ops/ideas/nope/shipped', { auth: 'Bearer ops-token' })).status).toBe(404);

    const na = (await (await call('GET', '/api/me/notices', { cookie: a })).json()).notices;
    expect(na.map((n: { text: string }) => n.text)).toEqual([
      '你 12-01 反馈的「想要一个反馈按钮」已上线：右上角点「反馈」',
      '你投票想玩的「政变」已上线，去大厅开一桌吧',
    ]);
    const nb = (await (await call('GET', '/api/me/notices', { cookie: b })).json()).notices;
    expect(nb).toHaveLength(1);
    // 别人的 id 标不掉
    await call('POST', '/api/me/notices/seen', { cookie: b, body: { ids: na.map((n: { id: number }) => n.id) } });
    expect((await (await call('GET', '/api/me/notices', { cookie: a })).json()).notices).toHaveLength(2);
    await call('POST', '/api/me/notices/seen', { cookie: a, body: { ids: na.map((n: { id: number }) => n.id) } });
    expect((await (await call('GET', '/api/me/notices', { cookie: a })).json()).notices).toEqual([]);

    const exp = await (await call('GET', '/api/ops/feedback', { auth: 'Bearer ops-token' })).json();
    expect(exp.feedback[0]).toMatchObject({ id, nickname: 'a', body: '想要一个反馈按钮', shipNote: '右上角点「反馈」' });
    expect(exp.ideaMilestones[0]).toMatchObject({ ideaId: 'coup', shippedAt: now });
  });

  it('导出里按次数汇总想玩的类型', async () => {
    const a = await login('a@x.com');
    const c = await login('c@x.com');
    await call('POST', '/api/feedback', { cookie: a, body: { gameTypes: ['合作', '卡牌'] } });
    await call('POST', '/api/feedback', { cookie: c, body: { gameTypes: ['卡牌'] } });
    const exp = await (await call('GET', '/api/ops/feedback', { auth: 'Bearer ops-token' })).json();
    expect(exp.gameTypeCounts).toEqual([{ type: '卡牌', count: 2 }, { type: '合作', count: 1 }]);
  });

  it('每人每天反馈有上限', async () => {
    const a = await login('a@x.com');
    for (let i = 0; i < FEEDBACK.perDay; i++) await call('POST', '/api/feedback', { cookie: a, body: { body: `第 ${i} 条` } });
    expect((await call('POST', '/api/feedback', { cookie: a, body: { body: '再来' } })).status).toBe(429);
  });
});
