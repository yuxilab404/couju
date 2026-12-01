/**
 * 灵感区（ADR-0011）：朋友给候选游戏投「想玩」、留反馈，Claude 从导出接口读。
 *
 * 候选内容是人写的，放在前端目录的 ideas.json，跟前端一起热更新；服务端只读它来校验 id、拼列表，
 * 不解释里面的规则文字。这里只存票和反馈，两样的真源都是 SQLite。
 */
import { stat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
  IDEAS,
  type IdeaComment,
  type IdeaDef,
  type IdeaRuleSection,
  type IdeaStatus,
  type IdeaSummary,
  type IdeasExport,
  type PublicUser,
  type UserId,
} from '@couju/protocol';
import { toPublic, USER_COLS, type UserRow } from './accounts.ts';
import { startOfDayCst, type Db } from './db.ts';
import { HttpError } from './errors.ts';

const ID_RE = /^[a-z0-9-]{1,32}$/;
const STATUSES: IdeaStatus[] = ['idea', 'building', 'live', 'shelved'];
const AI_LEVELS = ['低', '中', '高'] as const;

const str = (v: unknown, max = 200): string | null => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : null);

/** 校验 ideas.json 的一条；不合法返回 null（整份文件里坏一条不影响别的） */
export function parseIdea(raw: unknown): IdeaDef | null {
  if (!raw || typeof raw !== 'object') return null;
  const r = raw as Record<string, unknown>;
  const id = typeof r.id === 'string' && ID_RE.test(r.id) ? r.id : null;
  const name = str(r.name, 40);
  const oneLine = str(r.oneLine, 200);
  const p = (r.players ?? {}) as Record<string, unknown>;
  const min = Number(p.min);
  const max = Number(p.max);
  const minutes = Number(r.minutes);
  const status = STATUSES.includes(r.status as IdeaStatus) ? (r.status as IdeaStatus) : null;
  const ai = (r.ai ?? {}) as Record<string, unknown>;
  const level = AI_LEVELS.includes(ai.level as never) ? (ai.level as IdeaDef['ai']['level']) : null;
  const aiNote = str(ai.note, 500);
  const addedAt = typeof r.addedAt === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(r.addedAt) ? r.addedAt : null;
  if (!id || !name || !oneLine || !status || !level || !aiNote || !addedAt) return null;
  if (!Number.isInteger(min) || !Number.isInteger(max) || min < 1 || max < min || max > 20) return null;
  if (!Number.isFinite(minutes) || minutes <= 0) return null;
  if (!Array.isArray(r.rules)) return null;
  const rules: IdeaRuleSection[] = [];
  for (const sec of r.rules) {
    const s = (sec ?? {}) as Record<string, unknown>;
    const title = str(s.title, 40);
    const items = Array.isArray(s.items) ? s.items.map((x) => str(x, 500)) : null;
    if (!title || !items || items.some((x) => x === null)) return null;
    rules.push({ title, items: items as string[] });
  }
  const def: IdeaDef = { id, name, players: { min, max }, minutes, oneLine, rules, ai: { level, note: aiNote }, status, addedAt };
  const aka = str(r.aka, 60);
  if (aka) def.aka = aka;
  const gameId = typeof r.gameId === 'string' && /^[\w-]{1,32}$/.test(r.gameId) ? r.gameId : null;
  if (gameId) def.gameId = gameId;
  return def;
}

export class Ideas {
  private cache: { key: string; defs: IdeaDef[] } | null = null;

  constructor(
    private db: Db,
    private webDir: string,
    private now: () => number = Date.now,
  ) {}

  /** ideas.json 的内容；文件按修改时间缓存，换前端后自动读新的 */
  async defs(): Promise<IdeaDef[]> {
    const file = join(this.webDir, 'ideas.json');
    let key: string;
    try {
      const st = await stat(file);
      key = `${st.mtimeMs}:${st.size}`;
    } catch {
      return [];
    }
    if (this.cache?.key === key) return this.cache.defs;
    let defs: IdeaDef[] = [];
    try {
      const raw = JSON.parse(await readFile(file, 'utf8')) as unknown;
      const seen = new Set<string>();
      for (const item of Array.isArray(raw) ? raw : []) {
        const d = parseIdea(item);
        if (!d) {
          console.warn('[ideas] ideas.json 里有一条格式不对，跳过', (item as { id?: unknown })?.id);
          continue;
        }
        if (seen.has(d.id)) continue;
        seen.add(d.id);
        defs.push(d);
      }
    } catch (e) {
      console.warn('[ideas] 读不了 ideas.json', e);
      defs = [];
    }
    this.cache = { key, defs };
    return defs;
  }

  private async def(id: string): Promise<IdeaDef> {
    const d = (await this.defs()).find((x) => x.id === id);
    if (!d) throw new HttpError(404, '没有这个候选');
    return d;
  }

  private users(ids: UserId[]): Map<UserId, PublicUser> {
    const out = new Map<UserId, PublicUser>();
    const uniq = [...new Set(ids)];
    if (uniq.length === 0) return out;
    const rows = this.db.all<UserRow>(`SELECT ${USER_COLS} FROM users WHERE id IN (${uniq.map(() => '?').join(',')})`, ...uniq);
    for (const r of rows) out.set(r.id, toPublic(r));
    return out;
  }

  async list(me: UserId): Promise<IdeaSummary[]> {
    const defs = await this.defs();
    const votes = this.db.all<{ idea_id: string; user_id: number }>('SELECT idea_id, user_id FROM idea_votes ORDER BY created_at, user_id');
    const counts = this.db.all<{ idea_id: string; n: number }>(
      'SELECT idea_id, COUNT(*) AS n FROM idea_comments WHERE deleted_at IS NULL GROUP BY idea_id',
    );
    const users = this.users(votes.map((v) => v.user_id));
    const commentCount = new Map(counts.map((c) => [c.idea_id, Number(c.n)]));
    return defs.map((d) => {
      const mine = votes.filter((v) => v.idea_id === d.id);
      return {
        ...d,
        voters: mine.map((v) => users.get(v.user_id)).filter((u): u is PublicUser => !!u),
        myVote: mine.some((v) => v.user_id === me),
        comments: commentCount.get(d.id) ?? 0,
      };
    });
  }

  /** 投或取消「想玩」；重复投不加票 */
  async vote(ideaId: string, userId: UserId, on: boolean): Promise<void> {
    await this.def(ideaId);
    if (on) this.db.run('INSERT OR IGNORE INTO idea_votes(idea_id, user_id, created_at) VALUES (?,?,?)', ideaId, userId, this.now());
    else this.db.run('DELETE FROM idea_votes WHERE idea_id=? AND user_id=?', ideaId, userId);
  }

  /** 反馈，新的在前 */
  async comments(ideaId: string): Promise<IdeaComment[]> {
    await this.def(ideaId);
    const rows = this.db.all<{ id: number; user_id: number; body: string; created_at: number }>(
      'SELECT id, user_id, body, created_at FROM idea_comments WHERE idea_id=? AND deleted_at IS NULL ORDER BY created_at DESC, id DESC',
      ideaId,
    );
    const users = this.users(rows.map((r) => r.user_id));
    return rows
      .filter((r) => users.has(r.user_id))
      .map((r) => ({ id: r.id, ideaId, user: users.get(r.user_id)!, body: r.body, at: r.created_at }));
  }

  async addComment(ideaId: string, userId: UserId, rawBody: unknown): Promise<IdeaComment> {
    await this.def(ideaId);
    const body = typeof rawBody === 'string' ? rawBody.trim() : '';
    if (!body) throw new HttpError(400, '反馈不能是空的');
    if ([...body].length > IDEAS.commentMaxChars) throw new HttpError(400, `反馈不能超过 ${IDEAS.commentMaxChars} 字`);
    const now = this.now();
    const today = this.db.get<{ n: number }>(
      'SELECT COUNT(*) AS n FROM idea_comments WHERE user_id=? AND created_at>=?',
      userId, startOfDayCst(now),
    );
    if (Number(today?.n ?? 0) >= IDEAS.commentsPerDay) throw new HttpError(429, '今天的反馈已经很多了，明天再写吧');
    const { lastId } = this.db.run(
      'INSERT INTO idea_comments(idea_id, user_id, body, created_at) VALUES (?,?,?,?)',
      ideaId, userId, body, now,
    );
    const user = this.users([userId]).get(userId)!;
    return { id: lastId, ideaId, user, body, at: now };
  }

  /** 本人或管理员可删（软删） */
  deleteComment(commentId: number, by: UserRow): void {
    const row = this.db.get<{ user_id: number }>('SELECT user_id FROM idea_comments WHERE id=? AND deleted_at IS NULL', commentId);
    if (!row) throw new HttpError(404, '没有这条反馈');
    if (row.user_id !== by.id && !by.is_admin) throw new HttpError(403, '只能删自己的反馈');
    this.db.run('UPDATE idea_comments SET deleted_at=? WHERE id=?', this.now(), commentId);
  }

  /** 给 Claude 读的汇总；since 是毫秒时间戳，只给那之后的票和反馈 */
  async exportAll(since = 0): Promise<IdeasExport> {
    const defs = await this.defs();
    const votes = this.db.all<{ idea_id: string; user_id: number; created_at: number }>(
      'SELECT idea_id, user_id, created_at FROM idea_votes WHERE created_at>=? ORDER BY created_at',
      since,
    );
    const comments = this.db.all<{ idea_id: string; user_id: number; body: string; created_at: number }>(
      'SELECT idea_id, user_id, body, created_at FROM idea_comments WHERE deleted_at IS NULL AND created_at>=? ORDER BY created_at',
      since,
    );
    const users = this.users([...votes, ...comments].map((r) => r.user_id));
    const nick = (id: number) => users.get(id)?.nickname ?? '（已不在）';
    return {
      generatedAt: this.now(),
      ideas: defs.map((d) => ({
        id: d.id,
        name: d.name,
        ...(d.aka ? { aka: d.aka } : {}),
        status: d.status,
        votes: votes.filter((v) => v.idea_id === d.id).map((v) => ({ nickname: nick(v.user_id), at: v.created_at })),
        comments: comments
          .filter((c) => c.idea_id === d.id)
          .map((c) => ({ nickname: nick(c.user_id), body: c.body, at: c.created_at })),
      })),
    };
  }
}
