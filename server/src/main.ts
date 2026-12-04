/** 入口：读配置、开库、起 HTTP + WebSocket。 */
import { join } from 'node:path';
import { serve } from '@hono/node-server';
import type { Server } from 'node:http';
import { Accounts } from './accounts.ts';
import { attachWebSocket, createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { Db } from './db.ts';
import { loadHandoff, saveHandoff } from './handoff.ts';
import { Feedback } from './feedback.ts';
import { Ideas } from './ideas.ts';
import { createMailer } from './mailer.ts';
import { Ratings } from './ratings.ts';
import { Rooms } from './rooms.ts';

const cfg = loadConfig();
if (cfg.dev && cfg.baseUrl.startsWith('https://')) {
  // 开发模式会开放取验证码的接口，绝不能在线上开
  console.error('[couju] COUJU_DEV=1 不能和 https 的 COUJU_BASE_URL 一起用，拒绝启动');
  process.exit(1);
}
const db = new Db(join(cfg.dataDir, 'couju.db'));
const mailer = createMailer(cfg);
const accounts = new Accounts(db, cfg, mailer);
const ratings = new Ratings(db);
const ideas = new Ideas(db, cfg.ideasFile);
const feedback = new Feedback(db, cfg, mailer, ideas);
const rooms = new Rooms({ log: console.log, ratings });
// 上一个进程优雅退出时留下的房间表（ADR-0006）：读回后大家重连就接着打
const handoffPath = join(cfg.dataDir, 'rooms-handoff.json');
const handoff = loadHandoff(handoffPath, Date.now(), console.log);
if (handoff) console.log(`[couju] 从上一个进程接回 ${rooms.importState(handoff)} 个房间`);
const app = createApp({ cfg, accounts, rooms, ratings, ideas, feedback, devOutbox: mailer.devOutbox });

const server = serve({ fetch: app.fetch, hostname: cfg.host, port: cfg.port }, (info) => {
  console.log(`[couju] build=${cfg.buildId} 监听 ${info.address}:${info.port}，前端 ${cfg.webDir}`);
  if (cfg.adminEmails.size === 0) console.warn('[couju] 没有配置 COUJU_ADMIN_EMAILS，没人能管理白名单');
}) as Server;
const ws = attachWebSocket(server, accounts, rooms, cfg.basePath);
accounts.onSessionsRevoked = ws.revalidate;
// 会话过期也要断开，每分钟查一次（几十条连接，开销可以忽略）
setInterval(ws.revalidate, 60_000).unref();

setInterval(() => rooms.sweep(), 5_000).unref();
setInterval(() => accounts.sweep(), 3_600_000).unref();
// 没发出去的反馈邮件每小时补发一次（ADR-0012）
setInterval(() => void feedback.flush(), 3_600_000).unref();
if (cfg.feedbackMailTo.length === 0) console.warn('[couju] 没有配置 COUJU_FEEDBACK_MAIL_TO，朋友反馈只存库、不发邮件');

for (const sig of ['SIGINT', 'SIGTERM'] as const) {
  process.on(sig, () => {
    console.log(`[couju] 收到 ${sig}，退出`);
    try {
      const h = rooms.exportState();
      if (h.rooms.length > 0) {
        saveHandoff(handoffPath, h);
        console.log(`[couju] 已把 ${h.rooms.length} 个房间交给下一个进程`);
      }
    } catch (e) {
      console.error('[couju] 写交接文件失败，房间会丢', e);
    }
    server.close();
    db.raw.close();
    process.exit(0);
  });
}
