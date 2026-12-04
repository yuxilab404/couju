/** SQLite 数据层（node:sqlite）。数据量是几十个用户，单连接同步调用足够。 */
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL UNIQUE,
  nickname TEXT NOT NULL,
  avatar BLOB,
  avatar_type TEXT NOT NULL DEFAULT '',
  avatar_ver INTEGER NOT NULL DEFAULT 0,
  is_admin INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS allowed_emails (
  email TEXT PRIMARY KEY,
  enabled INTEGER NOT NULL DEFAULT 1,
  remark TEXT NOT NULL DEFAULT '',
  added_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS login_codes (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  email TEXT NOT NULL,
  code TEXT NOT NULL,
  ip TEXT NOT NULL DEFAULT '',
  expires_at INTEGER NOT NULL,
  used INTEGER NOT NULL DEFAULT 0,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_login_codes_email ON login_codes(email, created_at);
CREATE INDEX IF NOT EXISTS idx_login_codes_created ON login_codes(created_at);
CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id),
  expires_at INTEGER NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_sessions_user ON sessions(user_id);
-- 积分（ADR-0007）：一局一行；match_key 是房主开局时生成的 matchId，重复上报只记一次
CREATE TABLE IF NOT EXISTS matches (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  match_key TEXT NOT NULL UNIQUE,
  game_id TEXT NOT NULL,
  weight REAL NOT NULL,
  created_at INTEGER NOT NULL
);
-- 每局每个计分的真人一行；当前积分 = 初始分 + SUM(delta)，不另存
CREATE TABLE IF NOT EXISTS rating_changes (
  match_id INTEGER NOT NULL REFERENCES matches(id),
  user_id INTEGER NOT NULL REFERENCES users(id),
  won INTEGER NOT NULL,
  delta INTEGER NOT NULL,
  PRIMARY KEY (match_id, user_id)
);
CREATE INDEX IF NOT EXISTS idx_rating_changes_user ON rating_changes(user_id, match_id);
-- 灵感区（ADR-0011）：候选内容在前端目录的 ideas.json，这里只存票和反馈，idea_id 对应它的 id
CREATE TABLE IF NOT EXISTS idea_votes (
  idea_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  created_at INTEGER NOT NULL,
  PRIMARY KEY (idea_id, user_id)
);
CREATE TABLE IF NOT EXISTS idea_comments (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  idea_id TEXT NOT NULL,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  -- 软删：本人或管理员删了以后不再显示，也不进导出
  deleted_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_idea_comments ON idea_comments(idea_id, created_at);
CREATE INDEX IF NOT EXISTS idx_idea_comments_user ON idea_comments(user_id, created_at);
-- 朋友反馈（ADR-0012）：提交后发邮件给 COUJU_FEEDBACK_MAIL_TO；mailed_at 为空 = 还没发出去，会重试
CREATE TABLE IF NOT EXISTS feedback (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  body TEXT NOT NULL,
  -- 想玩的游戏类型，JSON 数组
  game_types TEXT NOT NULL DEFAULT '[]',
  -- 提交时在哪个页面、哪一桌，JSON
  context TEXT NOT NULL DEFAULT '{}',
  created_at INTEGER NOT NULL,
  mailed_at INTEGER,
  shipped_at INTEGER,
  ship_note TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_feedback_user ON feedback(user_id, created_at);
-- 灵感区候选的票数第一次达到门槛（ADR-0012）：发一次邮件；上线时标记，给投票的人发提醒
CREATE TABLE IF NOT EXISTS idea_milestones (
  idea_id TEXT PRIMARY KEY,
  reached_at INTEGER NOT NULL,
  mailed_at INTEGER,
  shipped_at INTEGER,
  ship_note TEXT NOT NULL DEFAULT ''
);
-- 反馈 / 门槛邮件逐个收件人的投递记录：补发时跳过已经发到的，每日额度按实际发出的封数算
CREATE TABLE IF NOT EXISTS mail_log (
  ref TEXT NOT NULL,
  recipient TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  PRIMARY KEY (ref, recipient)
);
CREATE INDEX IF NOT EXISTS idx_mail_log_sent ON mail_log(sent_at);
-- 上线提醒：每人每个来源（feedback:<id> / idea:<id>）最多一条，看过记 seen_at
CREATE TABLE IF NOT EXISTS notices (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  user_id INTEGER NOT NULL REFERENCES users(id),
  source TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  seen_at INTEGER,
  UNIQUE (user_id, source)
);
`;

export type Row = Record<string, unknown>;

export class Db {
  readonly raw: DatabaseSync;

  constructor(path: string) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.raw = new DatabaseSync(path);
    this.raw.exec('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 3000;');
    this.raw.exec(SCHEMA);
  }

  get<T = Row>(sql: string, ...params: unknown[]): T | undefined {
    return this.raw.prepare(sql).get(...(params as never[])) as T | undefined;
  }

  all<T = Row>(sql: string, ...params: unknown[]): T[] {
    return this.raw.prepare(sql).all(...(params as never[])) as T[];
  }

  run(sql: string, ...params: unknown[]): { changes: number; lastId: number } {
    const r = this.raw.prepare(sql).run(...(params as never[]));
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }
}

/** 北京时间当天 0 点的 UTC 毫秒，用于"每日上限" */
export function startOfDayCst(now: number): number {
  const offset = 8 * 3_600_000;
  return Math.floor((now + offset) / 86_400_000) * 86_400_000 - offset;
}
