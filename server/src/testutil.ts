import type { Config } from './config.ts';
import type { Mailer } from './mailer.ts';

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    host: '127.0.0.1', port: 0, dataDir: '', webDir: '/nonexistent', ideasFile: '/nonexistent/ideas.json', baseUrl: 'http://127.0.0.1', basePath: '/',
    adminEmails: new Set(['admin@x.com']), resendApiKey: '', mailFrom: 'test', dev: false, buildId: 'test', ideasToken: '',
    feedbackMailTo: [], opsToken: '',
    ...over,
  };
}

export class FakeMailer implements Mailer {
  sent: { to: string; subject: string; html: string }[] = [];
  fail = false;
  /** 只对这些收件人失败 */
  failFor = new Set<string>();
  async send(to: string, subject: string, html: string) {
    if (this.fail || this.failFor.has(to)) return false;
    this.sent.push({ to, subject, html });
    return true;
  }
  lastCode(to: string): string {
    const m = [...this.sent].reverse().find((x) => x.to === to && x.subject.includes('验证码'));
    return /(\d{6})/.exec(m?.html ?? '')?.[1] ?? '';
  }
}
