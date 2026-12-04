/**
 * 朋友反馈（ADR-0012）：对局中点顶栏「反馈」写一句、勾类型 → 发到配置的邮箱；
 * Claude 标记上线后，反馈的人下次打开凑局弹「已上线」。
 */
import { expect, test, type Page } from '@playwright/test';

async function login(page: Page, email: string) {
  await page.goto('./');
  await page.getByLabel('邮箱').fill(email);
  await page.getByRole('button', { name: '获取验证码' }).click();
  await expect(page.getByLabel('验证码')).toBeVisible();
  const { code } = await (await page.request.get(`api/dev/last-code?email=${encodeURIComponent(email)}`)).json();
  await page.getByLabel('验证码').fill(code);
  await page.getByRole('button', { name: '登录', exact: true }).click();
  await expect(page.getByRole('heading', { name: '开一桌' })).toBeVisible();
}

test('对局中反馈 → 发邮件 → 标记上线 → 下次打开弹提醒', async ({ page }) => {
  await login(page, 'feedback@e2e.test');
  await page.getByRole('button', { name: '开一桌唬牌' }).click();
  await expect(page.getByRole('radio', { name: '唬牌', exact: true })).toHaveAttribute('aria-checked', 'true');
  await page.getByRole('button', { name: '开始' }).click();
  await expect(page.locator('[data-card][aria-pressed]').first()).toBeVisible();

  await page.getByRole('button', { name: '反馈', exact: true }).click();
  const dialog = page.getByRole('dialog', { name: '反馈' });
  await dialog.getByLabel(/哪里不顺手/).fill('骗子按钮想要大一点');
  await dialog.getByRole('button', { name: '嘴炮推理' }).click();
  await expect(dialog.getByRole('button', { name: '嘴炮推理' })).toHaveAttribute('aria-pressed', 'true');
  await dialog.getByRole('button', { name: '发送' }).click();
  await expect(dialog.getByRole('heading', { name: '收到了' })).toBeVisible();
  await dialog.getByRole('button', { name: '好' }).click();
  await expect(dialog).toBeHidden();

  const ops = { headers: { authorization: 'Bearer e2e-ops-token' } };
  // 反馈带着在哪一桌、玩什么
  const exp = await (await page.request.get('api/ops/feedback', ops)).json();
  const mine = exp.feedback.find((f: { body: string }) => f.body === '骗子按钮想要大一点');
  expect(mine).toMatchObject({ gameTypes: ['嘴炮推理'], context: { gameId: 'liar-roulette', gameName: '唬牌', phase: 'playing' } });
  // 邮件发出去了（开发模式进 devOutbox，后台发，等一下）
  await expect.poll(async () => (await (await page.request.get('api/ops/feedback', ops)).json()).feedback.find((f: { id: number }) => f.id === mine.id).mailedAt).not.toBeNull();

  const shipped = await page.request.post(`api/ops/feedback/${mine.id}/shipped`, { ...ops, data: { note: '按钮加大了' } });
  expect(await shipped.json()).toEqual({ notified: 1 });

  await page.goto('./');
  const notice = page.getByRole('dialog', { name: '已上线' });
  await expect(notice).toContainText('骗子按钮想要大一点');
  await expect(notice).toContainText('按钮加大了');
  await notice.getByRole('button', { name: '知道了' }).click();
  await expect(notice).toBeHidden();
  await page.reload();
  await expect(page.getByRole('heading', { name: '开一桌' })).toBeVisible();
  await expect(page.getByRole('dialog', { name: '已上线' })).toBeHidden();
});
