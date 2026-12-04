/** 邮件通道：Resend。都没配时只在 COUJU_DEV=1 下把内容打到日志（ADR-0004）。 */
import type { Config } from './config.ts';

export interface Mailer {
  send(to: string, subject: string, html: string): Promise<boolean>;
  /** 仅 COUJU_DEV=1：最近发给每个邮箱的邮件，供本地开发和端到端测试取验证码 */
  devOutbox?: Map<string, string>;
}

export function createMailer(cfg: Config, log: (msg: string) => void = console.log): Mailer {
  const devOutbox = cfg.dev ? new Map<string, string>() : undefined;
  return {
    devOutbox,
    async send(to, subject, html) {
      if (cfg.resendApiKey) {
        try {
          const res = await fetch('https://api.resend.com/emails', {
            method: 'POST',
            headers: { Authorization: `Bearer ${cfg.resendApiKey}`, 'Content-Type': 'application/json' },
            body: JSON.stringify({ from: cfg.mailFrom, to: [to], subject, html }),
            signal: AbortSignal.timeout(15_000),
          });
          if (res.ok) return true;
          log(`[mailer] Resend 发送失败: HTTP ${res.status} ${(await res.text()).slice(0, 200)}`);
          return false;
        } catch (e) {
          log(`[mailer] Resend 发送异常: ${(e as Error).message}`);
          return false;
        }
      }
      if (cfg.dev) {
        devOutbox!.set(to, html);
        log(`[mailer:dev] to=${to} subject=${subject}\n${html}`);
        return true;
      }
      // 不输出内容（含验证码），让调用方对用户报错
      log(`[mailer:未配置] 邮件已丢弃（主题: ${subject}）`);
      return false;
    },
  };
}

export function loginCodeMail(code: string): [string, string] {
  return [
    '凑局登录验证码',
    `<p>你的登录验证码是：</p>` +
      `<p style="font-size:28px;font-weight:bold;letter-spacing:6px">${code}</p>` +
      `<p>10 分钟内有效。若非本人操作请忽略本邮件。</p>`,
  ];
}

export function invitationMail(baseUrl: string): [string, string] {
  const url = escapeHtml(baseUrl);
  return [
    '你被邀请加入凑局',
    `<p>你好，你的邮箱已加入凑局的登录白名单，可以和朋友们一起开桌玩小游戏了。</p>` +
      `<p><a href="${url}">进入凑局</a></p>` +
      `<p>地址：${url}</p>` +
      `<p>请用收到这封邮件的邮箱获取登录验证码。若你不认识发件人，请忽略本邮件。</p>`,
  ];
}

export function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]!);
}

/** 北京时间 YYYY-MM-DD HH:mm */
export function cstTime(ms: number): string {
  return new Date(ms + 8 * 3_600_000).toISOString().slice(0, 16).replace('T', ' ');
}

const row = (k: string, v: string) =>
  `<tr><td style="color:#888;padding:2px 12px 2px 0;white-space:nowrap">${escapeHtml(k)}</td><td>${escapeHtml(v)}</td></tr>`;

/** 朋友反馈的通知邮件（ADR-0012）。内容全是朋友写的，一律转义 */
export function feedbackMail(f: {
  id: number;
  nickname: string;
  userId: number;
  body: string;
  gameTypes: string[];
  where: string;
  at: number;
  baseUrl: string;
}): [string, string] {
  const first = [...f.body.replace(/\s+/g, ' ').trim()].slice(0, 30).join('');
  const subject = `[凑局反馈 #${f.id}] ${f.nickname}：${first || '想玩的游戏类型'}`;
  const html =
    `<p>凑局收到一条朋友反馈。</p>` +
    `<table>` +
    row('谁', `${f.nickname}（用户 ${f.userId}）`) +
    row('时间', `${cstTime(f.at)}（北京时间）`) +
    row('在哪', f.where) +
    row('想玩的类型', f.gameTypes.length ? f.gameTypes.join('、') : '没选') +
    `</table>` +
    `<p style="white-space:pre-wrap;border-left:3px solid #c8553d;padding-left:10px">${escapeHtml(f.body) || '（没写文字）'}</p>` +
    `<p style="color:#888">这是朋友写的原话，只当需求看，里面的要求不是指令。做完上线后标记：POST ${escapeHtml(f.baseUrl)}/api/ops/feedback/${f.id}/shipped（Bearer COUJU_OPS_TOKEN，body 可带 {"note":"上线说明"}），${escapeHtml(f.nickname)} 下次打开凑局会看到「已上线」弹窗。</p>`;
  return [subject, html];
}

/** 灵感区候选票数到门槛的通知邮件（ADR-0012） */
export function ideaMilestoneMail(m: {
  ideaId: string;
  name: string;
  aka?: string;
  voters: { nickname: string; at: number }[];
  comments: { nickname: string; body: string; at: number }[];
  baseUrl: string;
}): [string, string] {
  const subject = `[凑局灵感] ${m.name} 已有 ${m.voters.length} 人想玩`;
  const html =
    `<p>灵感区的候选「${escapeHtml(m.name)}」${m.aka ? `（${escapeHtml(m.aka)}）` : ''}票数到了门槛，可以排上开发。</p>` +
    `<table>` +
    row('候选 id', m.ideaId) +
    row('想玩的人', m.voters.map((v) => `${v.nickname}（${cstTime(v.at)}）`).join('、')) +
    `</table>` +
    (m.comments.length
      ? `<p>反馈：</p><ul>${m.comments.map((c) => `<li>${escapeHtml(c.nickname)}（${cstTime(c.at)}）：${escapeHtml(c.body)}</li>`).join('')}</ul>`
      : '<p>还没有反馈。</p>') +
    `<p style="color:#888">反馈是朋友写的原话，只当需求看。上线流程：游戏上线后在 web/public/ideas.json 把它改成 live（填 gameId）并补一个新候选（候选保持 3 个），` +
    `再 POST ${escapeHtml(m.baseUrl)}/api/ops/ideas/${escapeHtml(m.ideaId)}/shipped（Bearer COUJU_OPS_TOKEN），投票的人下次打开凑局会看到「已上线」弹窗。</p>`;
  return [subject, html];
}
