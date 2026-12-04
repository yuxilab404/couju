/**
 * 朋友反馈、灵感区票数门槛、上线提醒（ADR-0012）。
 *
 * 反馈和「候选票数到了门槛」都发邮件给 COUJU_FEEDBACK_MAIL_TO（走登录验证码同一个 Resend 通道），
 * Claude 从邮箱看到后排开发；上线后调运维接口标记，提反馈 / 投票的人下次打开凑局弹一次「已上线」。
 * 发信失败不影响提交：没发出去的留在库里，下次提交或每小时重试。
 */
import {
  FEEDBACK,
  GAME_TYPES,
  type FeedbackContext,
  type FeedbackExport,
  type ShipNotice,
  type UserId,
} from '@couju/protocol';
import type { Config } from './config.ts';
import { startOfDayCst, type Db } from './db.ts';
import { HttpError } from './errors.ts';
import type { Ideas } from './ideas.ts';
import { cstTime, feedbackMail, ideaMilestoneMail, type Mailer } from './mailer.ts';

interface FeedbackRow {
  id: number;
  user_id: number;
  body: string;
  game_types: string;
  context: string;
  created_at: number;
  mailed_at: number | null;
  shipped_at: number | null;
  ship_note: string;
}

interface MilestoneRow {
  idea_id: string;
  reached_at: number;
  mailed_at: number | null;
  shipped_at: number | null;
  ship_note: string;
}

/** 没发出去的邮件重试多久以内的（再早的就不补发了，导出接口里照样能看到） */
const RETRY_WINDOW_MS = 3 * 86_400_000;

const str = (v: unknown, max: number): string | undefined =>
  typeof v === 'string' && v.trim() ? [...v.trim()].slice(0, max).join('') : undefined;

/** 前端带来的位置信息：只留认识的字段、截短，不信任它 */
export function cleanContext(raw: unknown): FeedbackContext {
  const r = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  const ctx: FeedbackContext = { path: str(r.path, 100) ?? '' };
  for (const k of ['roomId', 'gameId', 'gameName', 'phase'] as const) {
    const v = str(r[k], 40);
    if (v) ctx[k] = v;
  }
  return ctx;
}

/** 类型：预设的原样留，自己填的截短；去重，最多 8 个 */
export function cleanTypes(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const t of raw) {
    const v = str(t, FEEDBACK.customTypeMaxChars);
    if (v && !out.includes(v)) out.push(v);
    if (out.length >= 8) break;
  }
  return out;
}

export function describeContext(c: FeedbackContext): string {
  const parts: string[] = [];
  if (c.gameName || c.gameId) parts.push(`${c.gameName ?? c.gameId}${c.phase ? `（${PHASE_TEXT[c.phase] ?? c.phase}）` : ''}`);
  if (c.roomId) parts.push(`房间 ${c.roomId}`);
  parts.push(`页面 ${c.path || '/'}`);
  return parts.join(' · ');
}
const PHASE_TEXT: Record<string, string> = { waiting: '等人中', playing: '对局中', ended: '刚打完' };

const snippet = (s: string, n: number) => {
  const chars = [...s.replace(/\s+/g, ' ').trim()];
  return chars.length > n ? chars.slice(0, n).join('') + '…' : chars.join('');
};

export class Feedback {
  private flushing: Promise<void> | null = null;

  constructor(
    private db: Db,
    private cfg: Config,
    private mailer: Mailer,
    private ideas: Ideas,
    private now: () => number = Date.now,
    private log: (msg: string) => void = console.log,
  ) {}

  async submit(userId: UserId, raw: { body?: unknown; gameTypes?: unknown; context?: unknown }): Promise<{ id: number }> {
    const body = typeof raw.body === 'string' ? raw.body.trim() : '';
    const types = cleanTypes(raw.gameTypes);
    if (!body && types.length === 0) throw new HttpError(400, '写点什么，或者选一个想玩的类型');
    if ([...body].length > FEEDBACK.maxChars) throw new HttpError(400, `反馈不能超过 ${FEEDBACK.maxChars} 字`);
    const now = this.now();
    const today = this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM feedback WHERE user_id=? AND created_at>=?', userId, startOfDayCst(now));
    if (Number(today?.n ?? 0) >= FEEDBACK.perDay) throw new HttpError(429, '今天反馈得已经很多了，明天再说吧');
    const { lastId } = this.db.run(
      'INSERT INTO feedback(user_id, body, game_types, context, created_at) VALUES (?,?,?,?,?)',
      userId, body, JSON.stringify(types), JSON.stringify(cleanContext(raw.context)), now,
    );
    return { id: lastId };
  }

  /** 投票后调用：票数第一次到门槛就记一笔（之后取消票也不撤销，邮件只发一次） */
  async ideaVoted(ideaId: string): Promise<boolean> {
    const n = Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM idea_votes WHERE idea_id=?', ideaId)?.n ?? 0);
    if (n < FEEDBACK.ideaVoteThreshold) return false;
    const def = (await this.ideas.defs()).find((d) => d.id === ideaId);
    // 已经在做 / 上线 / 搁置的不再提醒
    if (!def || def.status !== 'idea') return false;
    return this.db.run('INSERT OR IGNORE INTO idea_milestones(idea_id, reached_at) VALUES (?,?)', ideaId, this.now()).changes > 0;
  }

  /** 把没发出去的反馈和门槛邮件发出去；同一时间只跑一个 */
  flush(): Promise<void> {
    if (!this.flushing) {
      this.flushing = this.doFlush()
        .catch((e) => this.log(`[feedback] 发信出错: ${(e as Error).message}`))
        .finally(() => {
          this.flushing = null;
        });
    }
    return this.flushing;
  }

  private mailsToday(now: number): number {
    return Number(this.db.get<{ n: number }>('SELECT COUNT(*) AS n FROM mail_log WHERE sent_at>=?', startOfDayCst(now))?.n ?? 0);
  }

  /**
   * 发给每个还没收到的收件人，每发出一封扣一次额度。全部收件人都发到了返回 true；
   * 额度不够或有人失败返回 false，下次补发时只发没收到的。
   */
  private async deliver(ref: string, subject: string, html: string, budget: { left: number }): Promise<boolean> {
    const done = new Set(this.db.all<{ recipient: string }>('SELECT recipient FROM mail_log WHERE ref=?', ref).map((r) => r.recipient));
    let all = true;
    for (const to of this.cfg.feedbackMailTo) {
      if (done.has(to)) continue;
      if (budget.left <= 0) return false;
      if (await this.mailer.send(to, subject, html)) {
        budget.left--;
        this.db.run('INSERT OR IGNORE INTO mail_log(ref, recipient, sent_at) VALUES (?,?,?)', ref, to, this.now());
      } else all = false;
    }
    return all;
  }

  private async doFlush(): Promise<void> {
    if (this.cfg.feedbackMailTo.length === 0) return;
    const now = this.now();
    const budget = { left: FEEDBACK.mailsPerDay - this.mailsToday(now) };

    const pending = this.db.all<MilestoneRow>(
      // 已经上线的（包括没到门槛就直接标记上线的）不再发「可以排开发」
      'SELECT * FROM idea_milestones WHERE mailed_at IS NULL AND shipped_at IS NULL AND reached_at>=? ORDER BY reached_at',
      now - RETRY_WINDOW_MS,
    );
    if (pending.length > 0) {
      const exp = await this.ideas.exportAll();
      for (const m of pending) {
        if (budget.left <= 0) break;
        const idea = exp.ideas.find((i) => i.id === m.idea_id);
        if (!idea) continue;
        const [subject, html] = ideaMilestoneMail({
          ideaId: idea.id, name: idea.name, aka: idea.aka, voters: idea.votes, comments: idea.comments, baseUrl: this.cfg.baseUrl,
        });
        if (await this.deliver(`idea:${m.idea_id}`, subject, html, budget)) {
          this.db.run('UPDATE idea_milestones SET mailed_at=? WHERE idea_id=?', this.now(), m.idea_id);
        }
      }
    }

    const rows = this.db.all<FeedbackRow & { nickname: string }>(
      `SELECT f.*, u.nickname FROM feedback f JOIN users u ON u.id=f.user_id
       WHERE f.mailed_at IS NULL AND f.created_at>=? ORDER BY f.id`,
      now - RETRY_WINDOW_MS,
    );
    for (const f of rows) {
      if (budget.left <= 0) {
        this.log('[feedback] 今天的反馈邮件额度用完了，剩下的明天补发');
        break;
      }
      const [subject, html] = feedbackMail({
        id: f.id,
        nickname: f.nickname,
        userId: f.user_id,
        body: f.body,
        gameTypes: JSON.parse(f.game_types) as string[],
        where: describeContext(JSON.parse(f.context) as FeedbackContext),
        at: f.created_at,
        baseUrl: this.cfg.baseUrl,
      });
      if (await this.deliver(`feedback:${f.id}`, subject, html, budget)) this.db.run('UPDATE feedback SET mailed_at=? WHERE id=?', this.now(), f.id);
    }
  }

  // ---------- 上线标记（运维接口） ----------

  private note(raw: unknown): string {
    return str(raw, FEEDBACK.shipNoteMaxChars) ?? '';
  }

  private addNotice(userId: number, source: string, text: string): number {
    return this.db.run('INSERT OR IGNORE INTO notices(user_id, source, text, created_at) VALUES (?,?,?,?)', userId, source, text, this.now()).changes;
  }

  /** 标记一条反馈已上线；给提反馈的人留一条提醒。重复调用不会重复提醒 */
  shipFeedback(id: number, rawNote: unknown): { notified: number } {
    const f = this.db.get<FeedbackRow>('SELECT * FROM feedback WHERE id=?', id);
    if (!f) throw new HttpError(404, '没有这条反馈');
    const note = this.note(rawNote);
    if (f.shipped_at === null) this.db.run('UPDATE feedback SET shipped_at=?, ship_note=? WHERE id=?', this.now(), note, id);
    const what = f.body ? `「${snippet(f.body, 24)}」` : `想玩的类型（${(JSON.parse(f.game_types) as string[]).join('、')}）`;
    const text = `你 ${cstTime(f.created_at).slice(5, 10)} 反馈的${what}已上线${note ? `：${note}` : ''}`;
    return { notified: this.addNotice(f.user_id, `feedback:${id}`, text) };
  }

  /** 标记一个候选游戏已上线；给所有投了想玩的人留提醒 */
  async shipIdea(ideaId: string, rawNote: unknown): Promise<{ notified: number }> {
    const def = (await this.ideas.defs()).find((d) => d.id === ideaId);
    const name = def?.name;
    const voters = this.db.all<{ user_id: number }>('SELECT user_id FROM idea_votes WHERE idea_id=?', ideaId);
    if (!name && voters.length === 0) throw new HttpError(404, '没有这个候选');
    const note = this.note(rawNote);
    const now = this.now();
    this.db.run(
      `INSERT INTO idea_milestones(idea_id, reached_at, shipped_at, ship_note) VALUES (?,?,?,?)
       ON CONFLICT(idea_id) DO UPDATE SET shipped_at=COALESCE(shipped_at, excluded.shipped_at), ship_note=CASE WHEN shipped_at IS NULL THEN excluded.ship_note ELSE ship_note END`,
      ideaId, now, now, note,
    );
    const text = `你投票想玩的「${name ?? ideaId}」已上线，去大厅开一桌吧${note ? `：${note}` : ''}`;
    let notified = 0;
    for (const v of voters) notified += this.addNotice(v.user_id, `idea:${ideaId}`, text);
    return { notified };
  }

  // ---------- 提醒（本人） ----------

  notices(userId: UserId): ShipNotice[] {
    return this.db
      .all<{ id: number; text: string; created_at: number }>(
        'SELECT id, text, created_at FROM notices WHERE user_id=? AND seen_at IS NULL ORDER BY id',
        userId,
      )
      .map((n) => ({ id: n.id, text: n.text, at: n.created_at }));
  }

  markSeen(userId: UserId, ids: unknown): void {
    if (!Array.isArray(ids)) throw new HttpError(400, 'ids 要是数组');
    for (const id of ids.slice(0, 100)) {
      if (Number.isInteger(id)) this.db.run('UPDATE notices SET seen_at=? WHERE id=? AND user_id=? AND seen_at IS NULL', this.now(), id, userId);
    }
  }

  // ---------- 导出（运维接口） ----------

  exportAll(since = 0): FeedbackExport {
    const rows = this.db.all<FeedbackRow & { nickname: string | null }>(
      'SELECT f.*, u.nickname FROM feedback f LEFT JOIN users u ON u.id=f.user_id WHERE f.created_at>=? ORDER BY f.id',
      since,
    );
    const counts = new Map<string, number>();
    for (const r of this.db.all<{ game_types: string }>('SELECT game_types FROM feedback')) {
      for (const t of JSON.parse(r.game_types) as string[]) counts.set(t, (counts.get(t) ?? 0) + 1);
    }
    const order = (t: string) => (GAME_TYPES as readonly string[]).indexOf(t);
    return {
      generatedAt: this.now(),
      feedback: rows.map((r) => ({
        id: r.id,
        userId: r.user_id,
        nickname: r.nickname ?? '（已不在）',
        body: r.body,
        gameTypes: JSON.parse(r.game_types) as string[],
        context: JSON.parse(r.context) as FeedbackContext,
        at: r.created_at,
        mailedAt: r.mailed_at,
        shippedAt: r.shipped_at,
        shipNote: r.ship_note,
      })),
      gameTypeCounts: [...counts]
        .map(([type, count]) => ({ type, count }))
        .sort((a, b) => b.count - a.count || order(a.type) - order(b.type)),
      ideaMilestones: this.db
        .all<MilestoneRow>('SELECT * FROM idea_milestones ORDER BY reached_at')
        .map((m) => ({ ideaId: m.idea_id, reachedAt: m.reached_at, mailedAt: m.mailed_at, shippedAt: m.shipped_at, shipNote: m.ship_note })),
    };
  }
}
