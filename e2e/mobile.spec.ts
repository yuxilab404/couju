/**
 * 手机端：竖屏 + 触屏把登录、大厅、建房和每个游戏的一整局走一遍，每一屏都检查有没有东西被挤出屏幕或裁掉。
 * 新游戏上线时在这里补一条（AGENTS.md「上线前必须测手机端」）。
 * 由 playwright.config.ts 的 phone-* 项目按不同机型各跑一次。
 */
import { expect, test, type Page } from '@playwright/test';

/** 横向放不下的元素：超出屏幕左右边，或者内容被裁掉/要横向滚动（文字省略号除外） */
async function expectFits(page: Page, where: string) {
  const bad = await page.evaluate(() => {
    const vw = document.documentElement.clientWidth;
    const out: string[] = [];
    if (document.documentElement.scrollWidth > vw + 1) out.push(`整页能横向滚动：${document.documentElement.scrollWidth} > ${vw}`);
    const name = (el: Element) =>
      `${el.tagName.toLowerCase()}${el.className && typeof el.className === 'string' ? '.' + el.className.split(' ')[0] : ''}「${(el.textContent ?? '').trim().slice(0, 12)}」`;
    for (const el of Array.from(document.body.querySelectorAll('*'))) {
      const st = getComputedStyle(el);
      if (st.display === 'none' || st.visibility === 'hidden') continue;
      const r = el.getBoundingClientRect();
      if (r.width === 0 || r.height === 0) continue;
      if (r.left < -1 || r.right > vw + 1) out.push(`超出屏幕：${name(el)} ${Math.round(r.left)}~${Math.round(r.right)}`);
      const clips = st.overflowX !== 'visible';
      if (clips && st.textOverflow !== 'ellipsis' && el.scrollWidth > el.clientWidth + 1)
        out.push(`内容被裁掉：${name(el)} ${el.scrollWidth} > ${el.clientWidth}`);
    }
    return out.slice(0, 10);
  });
  expect(bad, `${where}：手机屏幕上放不下`).toEqual([]);
}

async function shot(page: Page, name: string) {
  await test.info().attach(name, { body: await page.screenshot({ fullPage: true }), contentType: 'image/png' });
}

/** 用真的触摸事件横向拖一段（Playwright 只有 tap，没有触摸拖动） */
async function touchDrag(page: Page, from: { x: number; y: number }, to: { x: number; y: number }) {
  const cdp = await page.context().newCDPSession(page);
  const point = (x: number, y: number) => [{ x, y, id: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: point(from.x, from.y) });
  for (let i = 1; i <= 6; i++) {
    const x = from.x + ((to.x - from.x) * i) / 6;
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: point(x, from.y + ((to.y - from.y) * i) / 6) });
  }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

/** 点"规则"打开规则弹窗：弹窗整个在屏幕里、放得下、能滚到底，再关掉 */
async function checkRules(page: Page, game: string, where: string, mustSee: string) {
  await page.getByRole('button', { name: '规则', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: `${game}规则` });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expect(dialog).toContainText(mustSee);
  await expectFits(page, where);
  await shot(page, where);
  await dialog.getByText(mustSee).first().scrollIntoViewIfNeeded();
  await expectFits(page, `${where}（滚到${mustSee}）`);
  await shot(page, `${where}（滚到${mustSee}）`);
  await dialog.getByRole('button', { name: '关闭' }).tap();
  await expect(dialog).toBeHidden();
}

async function login(page: Page, email: string) {
  await page.goto('./');
  await expectFits(page, '登录页');
  await shot(page, '登录');
  await page.getByLabel('邮箱').fill(email);
  await page.getByRole('button', { name: '获取验证码' }).tap();
  await expect(page.getByLabel('验证码')).toBeVisible();
  const { code } = await (await page.request.get(`api/dev/last-code?email=${encodeURIComponent(email)}`)).json();
  await page.getByLabel('验证码').fill(code);
  await page.getByRole('button', { name: '登录', exact: true }).tap();
  await expect(page.getByRole('heading', { name: '开一桌' })).toBeVisible();
}

/** 斗地主轮到自己就点一下：叫分阶段叫 3 分或不叫；出牌阶段按提示出，提示不了就不要 */
async function tapOnce(page: Page) {
  const bid3 = page.getByRole('button', { name: '3 分' });
  const play = page.getByRole('button', { name: '出牌' });
  if (await bid3.isVisible()) {
    if (await bid3.isEnabled()) await bid3.tap();
    else await page.getByRole('button', { name: '不叫' }).tap();
  } else if (await play.isVisible()) {
    const hint = page.getByRole('button', { name: '提示' });
    if (await hint.isEnabled()) {
      await hint.tap();
      if (await play.isEnabled()) await play.tap();
      else await page.getByRole('button', { name: '不要' }).tap();
    } else await page.getByRole('button', { name: '不要' }).tap();
  }
}

/** 轮到自己就点：叫分阶段叫 3 分或不叫；出牌阶段按提示出，提示不了就不要 */
async function tapUntilEnd(page: Page, maxSteps = 400) {
  const result = page.getByRole('heading', { name: '本局结束' });
  let checkedPlay = false;
  let shotPassHint = false;
  for (let i = 0; i < maxSteps; i++) {
    if (await result.isVisible()) return;
    const bid3 = page.getByRole('button', { name: '3 分' });
    const play = page.getByRole('button', { name: '出牌' });
    if (await bid3.isVisible()) {
      if (await bid3.isEnabled()) await bid3.tap();
      else await page.getByRole('button', { name: '不叫' }).tap();
    } else if (await play.isVisible()) {
      if (!checkedPlay) {
        checkedPlay = true;
        await expectFits(page, '出牌阶段');
        await shot(page, '出牌');
      }
      const hint = page.getByRole('button', { name: '提示' });
      if (await hint.isEnabled()) {
        await hint.tap();
        // bot 会"不要"时第一下提示只是建议不要，不选牌
        if (await play.isEnabled()) await play.tap();
        else {
          if (!shotPassHint) {
            shotPassHint = true;
            await expect(page.getByText('建议不要')).toBeVisible();
            await expectFits(page, '提示建议不要');
            await shot(page, '提示建议不要');
          }
          await page.getByRole('button', { name: '不要' }).tap();
        }
      } else await page.getByRole('button', { name: '不要' }).tap();
    }
    await page.waitForTimeout(250);
  }
  throw new Error('没有打完');
}

test('手机竖屏用手指从登录一路打完一局斗地主', async ({ page }, info) => {
  await login(page, `${info.project.name}@e2e.test`);
  await expectFits(page, '大厅');
  await shot(page, '大厅');

  await page.getByRole('button', { name: '建房' }).tap();
  await expect(page).toHaveURL(/\/game\/room\/[a-z0-9]{6}$/);
  await expect(page.getByText('空位会自动放机器人')).toBeVisible();
  await expectFits(page, '房间');
  await shot(page, '房间');
  await checkRules(page, '斗地主', '斗地主规则', '王炸');
  await page.getByRole('button', { name: '开始' }).tap();

  const hand = page.locator('[data-card][aria-pressed]');
  const pressed = page.locator('[data-card][aria-pressed="true"]');
  await expect(hand).toHaveCount(17);
  await expect(page.getByLabel('记牌器').locator('[data-rank]')).toHaveCount(15);
  await expectFits(page, '牌桌');
  await shot(page, '牌桌');

  // 手指点一张选上、再点落回
  await hand.nth(5).tap({ position: { x: 4, y: 20 } });
  await expect(pressed).toHaveCount(1);
  await hand.nth(5).tap({ position: { x: 4, y: 20 } });
  await expect(pressed).toHaveCount(0);
  // 手指横着划过第 1~4 张：一次选上 4 张；再划回来取消
  const at = async (i: number) => {
    const b = (await hand.nth(i).boundingBox())!;
    return { x: b.x + 4, y: b.y + b.height * 0.7 };
  };
  await touchDrag(page, await at(0), await at(3));
  await expect(pressed).toHaveCount(4);
  await touchDrag(page, await at(3), await at(0));
  await expect(pressed).toHaveCount(0);

  // 横过来拿手机也放得下
  const portrait = page.viewportSize()!;
  await page.setViewportSize({ width: portrait.height, height: portrait.width });
  await expectFits(page, '横屏牌桌');
  await shot(page, '横屏牌桌');
  await page.setViewportSize(portrait);

  // 手指点托管：提示条放得下，再点取消
  await page.getByRole('button', { name: '托管', exact: true }).tap();
  const banner = page.getByRole('status').filter({ hasText: '托管中' });
  await expect(banner).toBeVisible();
  await expectFits(page, '托管中');
  await shot(page, '托管中');
  await banner.getByRole('button', { name: '取消托管' }).tap();
  await expect(banner).toBeHidden();

  await tapUntilEnd(page);
  const dialog = page.getByRole('dialog', { name: '本局结束' });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expectFits(page, '结算');
  await shot(page, '结算');
  await page.getByRole('button', { name: '再来一局' }).tap();
  await expect(page.getByRole('heading', { name: '本局结束' })).toBeHidden();
});

test('手机竖屏用手指打完一局唬牌（5 人桌）', async ({ page }, info) => {
  await login(page, `${info.project.name}-lr@e2e.test`);
  await page.getByRole('button', { name: '建房' }).tap();
  await page.getByRole('radio', { name: '唬牌', exact: true }).tap();
  // 人数最多的桌：座位最挤
  await page.getByLabel('人数').selectOption('5');
  await expect(page.locator('.seats > *')).toHaveCount(5);
  await expectFits(page, '唬牌房间');
  await page.getByRole('button', { name: '开始' }).tap();

  await expect(page.locator('[data-card][aria-pressed]')).toHaveCount(5);
  await expectFits(page, '唬牌牌桌');
  await shot(page, '唬牌牌桌');
  await checkRules(page, '唬牌', '唬牌规则', '必响');

  const result = page.getByRole('heading', { name: '本局结束' });
  const liar = page.getByRole('button', { name: '骗子！' });
  const primary = page.getByRole('button', { name: /张出|^出 \d 张/ });
  const pressed = page.locator('[data-card][aria-pressed="true"]');
  let played = 0;
  let called = 0;
  let checkedPlay = false;
  // 按时间而不是按轮数兜底：bot 有思考延迟、唬牌翻牌要停 3 秒多（ADR-0008），一局的长短看运气
  const until = Date.now() + 240_000;
  for (let i = 0; Date.now() < until && !(await result.isVisible()); i++) {
    const canLiar = await liar.isVisible();
    const canPlay = await primary.isVisible();
    if (canLiar && (!canPlay || called < played)) {
      await liar.tap();
      called++;
    } else if (canPlay) {
      if ((await pressed.count()) === 0) await page.locator('[data-card][aria-pressed]').first().tap({ position: { x: 4, y: 20 } });
      await expect(pressed).toHaveCount(1);
      if (!checkedPlay) {
        checkedPlay = true;
        await expectFits(page, '唬牌出牌');
        await shot(page, '唬牌出牌');
      }
      await page.getByRole('button', { name: /^出 1 张/ }).tap();
      played++;
    }
    await page.waitForTimeout(250);
  }
  const showdowns = await page.locator('[data-showdown]').getAttribute('data-showdown').catch(() => null);
  info.annotations.push({ type: '本局', description: `翻牌 ${showdowns ?? 0} 次，出牌 ${played} 次，喊骗子 ${called} 次` });
  await expect(result).toBeVisible();
  await expect(page.getByRole('dialog', { name: '本局结束' })).toBeInViewport({ ratio: 1 });
  await expectFits(page, '唬牌结算');
  await shot(page, '唬牌结算');
});

test('手机竖屏用手指打完一副掼蛋（4 人，三个机器人）', async ({ page }, info) => {
  test.setTimeout(240_000);
  await login(page, `${info.project.name}-gd@e2e.test`);
  await page.getByRole('button', { name: '建房' }).tap();
  await page.getByRole('radio', { name: '掼蛋', exact: true }).tap();
  await page.getByLabel('打多久').selectOption({ label: '只打一副' });
  await expect(page.locator('.seats > *')).toHaveCount(4);
  await expect(page.getByText('队伍 2').first()).toBeVisible();
  await expectFits(page, '掼蛋房间');
  await shot(page, '掼蛋房间');
  await checkRules(page, '掼蛋', '掼蛋规则', '10 张炸弹');
  // 手指换座选队友：点自己座位的"换座"，选中状态下也放得下，再点 2 号位"换到这"
  const seat = (i: number) => page.locator('.seats > *').nth(i);
  const me = `${info.project.name}-gd`;
  await expect(seat(0)).toContainText(me);
  await seat(0).getByRole('button', { name: '换座' }).tap();
  await expect(seat(1).getByRole('button', { name: '换到这' })).toBeVisible();
  await expectFits(page, '掼蛋换座中');
  await shot(page, '掼蛋换座中');
  await seat(1).getByRole('button', { name: '换到这' }).tap();
  await expect(seat(1)).toContainText(me);
  await expect(seat(0)).not.toContainText(me);
  await page.getByRole('button', { name: '开始' }).tap();

  const hand = page.locator('[data-card][aria-pressed]');
  await expect(hand).toHaveCount(27);
  await expect(page.getByLabel('记牌器').locator('[data-rank]')).toHaveCount(15);
  await expectFits(page, '掼蛋牌桌');
  await shot(page, '掼蛋牌桌');
  // 对局中打开：写的是本副打几
  await checkRules(page, '掼蛋', '掼蛋对局中规则', '现在是第 1 副');

  // 27 张叠在竖屏里也能用手指点中、划选
  const pressed = page.locator('[data-card][aria-pressed="true"]');
  await hand.nth(26).tap({ position: { x: 4, y: 20 } });
  await expect(pressed).toHaveCount(1);
  await hand.nth(26).tap({ position: { x: 4, y: 20 } });
  await expect(pressed).toHaveCount(0);

  const result = page.getByRole('heading', { name: '本局结束' });
  const play = page.getByRole('button', { name: '出牌' });
  let checkedPlay = false;
  let shotPassHint = false;
  // 按时间而不是按轮数兜底：bot 有思考延迟、唬牌翻牌要停 3 秒多（ADR-0008），一局的长短看运气
  const until = Date.now() + 240_000;
  for (let i = 0; Date.now() < until && !(await result.isVisible()); i++) {
    if (await play.isVisible()) {
      if (!checkedPlay) {
        checkedPlay = true;
        await expectFits(page, '掼蛋出牌');
        await shot(page, '掼蛋出牌');
      }
      const hint = page.getByRole('button', { name: '提示' });
      if (await hint.isEnabled()) {
        await hint.tap();
        // bot 会"不出"时第一下提示只是建议不出，不选牌
        if (await play.isEnabled()) await play.tap();
        else {
          if (!shotPassHint) {
            shotPassHint = true;
            await expect(page.getByText('建议不出')).toBeVisible();
            await expectFits(page, '掼蛋提示建议不出');
            await shot(page, '掼蛋提示建议不出');
          }
          await page.getByRole('button', { name: '不出' }).tap();
        }
      } else await page.getByRole('button', { name: '不出' }).tap();
    }
    await page.waitForTimeout(250);
  }
  await expect(result).toBeVisible();
  await expect(page.getByRole('dialog', { name: '本局结束' })).toBeInViewport({ ratio: 1 });
  await expectFits(page, '掼蛋结算');
  await shot(page, '掼蛋结算');
});

test('手机竖屏用手指打完一局炸金花（6 人桌）', async ({ page }, info) => {
  await login(page, `${info.project.name}-zjh@e2e.test`);
  // 从大厅的游戏卡片直接开一桌炸金花，进房就是选中的
  await page.getByRole('button', { name: '开一桌炸金花' }).tap();
  await expect(page).toHaveURL(/\/game\/room\/[a-z0-9]{6}$/);
  await expect(page.getByRole('radio', { name: '炸金花', exact: true })).toHaveAttribute('aria-checked', 'true');
  // 人数最多的桌：座位最挤
  await page.getByLabel('人数').selectOption('6');
  await expect(page.locator('.seats > *')).toHaveCount(6);
  await expectFits(page, '炸金花房间');
  await shot(page, '炸金花房间');
  await checkRules(page, '炸金花', '炸金花规则', '235 吃豹子');
  await page.getByRole('button', { name: '开始' }).tap();

  await expect(page.locator('[data-pot]')).toBeVisible();
  await expect(page.locator('[data-seat]')).toHaveCount(5);
  await expectFits(page, '炸金花牌桌');
  await shot(page, '炸金花牌桌');

  const result = page.getByRole('heading', { name: '本局结束' });
  const look = page.getByRole('button', { name: '看牌', exact: true });
  const call = page.getByRole('button', { name: /^(闷跟|跟注) \d+$/ });
  const raise = page.getByRole('button', { name: '加注', exact: true });
  const compare = page.getByRole('button', { name: '比牌', exact: true });
  let step = 0;
  let checkedMenus = false;
  // 按时间兜底：bot 有思考延迟、比牌要停 2 秒多（ADR-0008）
  const until = Date.now() + 240_000;
  while (Date.now() < until && !(await result.isVisible())) {
    if (await call.isVisible()) {
      if (step === 0) {
        await expectFits(page, '炸金花轮到我');
        await shot(page, '炸金花轮到我');
        // 加注的二级按钮在竖屏里放得下，再收起来（前面的人已经加到顶就没得加）
        if (await raise.isEnabled()) {
          await raise.tap();
          await expect(page.getByRole('button', { name: /^加到 \d+/ }).first()).toBeVisible();
          await expectFits(page, '炸金花加注档位');
          await shot(page, '炸金花加注档位');
          await raise.tap();
        }
        await call.tap();
      } else if ((await look.isVisible()) && (await look.isEnabled())) {
        await look.tap();
        await expect(page.locator('[data-myhand] [data-card]')).toHaveCount(3);
        await expectFits(page, '炸金花看牌后');
        await shot(page, '炸金花看牌后');
      } else if (await compare.isEnabled()) {
        await compare.tap();
        const target = page.getByRole('button', { name: /比（下 \d+）$/ }).first();
        await expect(target).toBeVisible();
        if (!checkedMenus) {
          checkedMenus = true;
          await expectFits(page, '炸金花选比牌对象');
          await shot(page, '炸金花选比牌对象');
        }
        await target.tap();
      } else await call.tap();
      step++;
    }
    await page.waitForTimeout(250);
  }
  await expect(result).toBeVisible();
  await expect(page.getByRole('dialog', { name: '本局结束' })).toBeInViewport({ ratio: 1 });
  await expect(page.locator('[data-seat] [data-card]')).toHaveCount(15);
  await expectFits(page, '炸金花结算');
  await shot(page, '炸金花结算');
});

test('手机竖屏：三个真人打完一局斗地主，结算和资料页显示积分', async ({ page, browser }, info) => {
  const p = info.project.name;
  const others = [];
  for (let i = 0; i < 2; i++) others.push(await (await browser.newContext({ ...info.project.use })).newPage());
  const pages = [page, ...others];
  for (let i = 0; i < 3; i++) await login(pages[i], `${p}-r${i + 1}@e2e.test`);
  await page.getByRole('button', { name: '建房' }).tap();
  await expect(page).toHaveURL(/\/game\/room\/[a-z0-9]{6}$/);
  for (const o of others) await o.goto(page.url());
  await expect(page.locator('.seats > *').filter({ hasText: '1200 分' })).toHaveCount(3);
  await expectFits(page, '座位上的积分');
  await page.getByRole('button', { name: '开始' }).tap();

  const result = page.getByRole('heading', { name: '本局结束' });
  // 按时间而不是按轮数兜底：bot 有思考延迟、唬牌翻牌要停 3 秒多（ADR-0008），一局的长短看运气
  const until = Date.now() + 240_000;
  for (let i = 0; Date.now() < until && !(await result.isVisible()); i++) {
    for (const x of pages) await tapOnce(x);
    await page.waitForTimeout(150);
  }
  await expect(result).toBeVisible();
  const dialog = page.getByRole('dialog', { name: '本局结束' });
  // 三个真人必然分在两边，一定计分
  await expect(dialog).toContainText(/积分 1\d{3}（[+-]\d+）/);
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expectFits(page, '计分结算');
  await shot(page, '计分结算');

  await page.locator('.me-link').tap();
  await expect(page.getByRole('heading', { name: /^积分 1\d{3}$/ })).toBeVisible();
  await expect(page.getByText('计分 1 局')).toBeVisible();
  await expectFits(page, '资料页积分');
  await shot(page, '资料页积分');
  for (const o of others) await o.context().close();
});


test('手机竖屏：灵感区看候选、投想玩、留反馈再删掉', async ({ page }, info) => {
  await login(page, `${info.project.name}-ideas@e2e.test`);
  // 大厅顶上有醒目的入口卡片，点一下进灵感区
  const teaser = page.getByRole('link', { name: /下一个游戏投票中/ });
  await expect(teaser).toBeVisible();
  await expect(teaser).toContainText('去投票');
  await expectFits(page, '大厅灵感入口');
  await shot(page, '大厅灵感入口');
  await teaser.tap();
  await expect(page.getByRole('heading', { name: '灵感' })).toBeVisible();
  await expect(page.getByText('Exploding Kittens')).toBeVisible();
  await expectFits(page, '灵感区列表');
  await shot(page, '灵感区列表');

  const card = page.locator('.idea-card', { hasText: '政变' });
  await card.getByRole('button', { name: /^想玩/ }).tap();
  await expect(card.getByRole('button', { name: /^想玩 ✓ · \d+$/ })).toBeVisible();

  await card.getByRole('link').first().tap();
  await expect(page).toHaveURL(/\/game\/ideas\/coup$/);
  await expect(page.getByText('原名 Coup')).toBeVisible();
  await expect(page.getByRole('heading', { name: '质疑' })).toBeVisible();
  await expectFits(page, '灵感区详情');
  await shot(page, '灵感区详情');

  await page.getByLabel(/想说点什么/).fill('规则看懂了，想试试诈唬');
  await page.getByRole('button', { name: '发送' }).tap();
  await expect(page.getByText('规则看懂了，想试试诈唬')).toBeVisible();
  await expectFits(page, '灵感区发了反馈');
  await shot(page, '灵感区发了反馈');
  await page.locator('.idea-comments li', { hasText: '规则看懂了' }).getByRole('button', { name: '删除' }).tap();
  await expect(page.getByText('规则看懂了，想试试诈唬')).toBeHidden();

  await page.getByRole('button', { name: '← 灵感' }).tap();
  await expect(page).toHaveURL(/\/game\/ideas$/);

  // 回大厅，入口卡片上能看到自己投了哪个
  await page.getByRole('link', { name: '凑局', exact: true }).tap();
  await expect(page.getByRole('link', { name: /下一个游戏投票中/ })).toContainText('你投了政变');
  await expectFits(page, '大厅灵感入口（投过票）');
  await shot(page, '大厅灵感入口（投过票）');
});

test('手机竖屏：顶栏点反馈，写一句、勾类型发出去，上线后弹提醒', async ({ page }, info) => {
  await login(page, `${info.project.name}-fb@e2e.test`);
  // 入口要显眼：顶栏实心按钮带小红点，大厅里还有一张「说两句」卡片
  await expect(page.locator('.feedback-dot')).toBeVisible();
  await expect(page.getByRole('button', { name: '说两句' })).toBeVisible();
  await expectFits(page, '大厅反馈入口');
  await shot(page, '大厅反馈入口');
  await page.getByRole('button', { name: '反馈', exact: true }).tap();
  const dialog = page.getByRole('dialog', { name: '反馈' });
  await expect(dialog).toBeInViewport({ ratio: 1 });
  await expectFits(page, '反馈弹窗');
  await shot(page, '反馈弹窗');
  await dialog.getByLabel(/哪里不顺手/).fill(`${info.project.name} 手机上想要更大的字`);
  await dialog.getByRole('button', { name: '派对反应' }).tap();
  await dialog.getByRole('button', { name: '发送' }).tap();
  await expect(dialog.getByRole('heading', { name: '收到了' })).toBeVisible();
  await dialog.getByRole('button', { name: '好' }).tap();
  // 点开过一次，小红点就不再挂
  await expect(page.locator('.feedback-dot')).toHaveCount(0);

  // 灵感区引导说想玩的类型：类型放在前面
  await page.getByRole('link', { name: '灵感', exact: true }).tap();
  await page.getByRole('button', { name: '我想玩…' }).tap();
  await expect(dialog.getByRole('button', { name: '合作' })).toBeVisible();
  await expectFits(page, '灵感区说想玩的类型');
  await shot(page, '灵感区说想玩的类型');
  await dialog.getByRole('button', { name: '关闭' }).tap();

  const ops = { headers: { authorization: 'Bearer e2e-ops-token' } };
  const exp = await (await page.request.get('api/ops/feedback', ops)).json();
  const mine = exp.feedback.find((f: { body: string }) => f.body === `${info.project.name} 手机上想要更大的字`);
  await page.request.post(`api/ops/feedback/${mine.id}/shipped`, ops);
  await page.goto('./');
  const notice = page.getByRole('dialog', { name: '已上线' });
  await expect(notice).toBeInViewport({ ratio: 1 });
  await expectFits(page, '上线提醒');
  await shot(page, '上线提醒');
  await notice.getByRole('button', { name: '知道了' }).tap();
  await expect(notice).toBeHidden();
});
