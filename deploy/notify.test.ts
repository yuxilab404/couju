// deploy/couju-notify.sh 和 deploy/couju-watch.sh 的行为测试：用假的 curl / docker 跑真脚本。
// 要点：没配 key 什么都不发；半夜只有"挂了"会马上发；同一件事不重复发；"很久没新版本"不算卡住。
import { execFileSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const here = resolve(import.meta.dirname);
const NOTIFY = join(here, 'couju-notify.sh');
const WATCH = join(here, 'couju-watch.sh');

// 上海时间
const at = (iso: string) => Math.floor(new Date(`${iso}+08:00`).getTime() / 1000);
const NIGHT = at('2026-12-01T02:00:00');
const DAY = at('2026-12-01T10:00:00');

let root: string;
let stub: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'couju-notify-'));
  stub = join(root, '_stub');
  mkdirSync(join(stub, 'bin'), { recursive: true });
  mkdirSync(join(stub, 'pushes'));
  mkdirSync(join(root, 'bin'));
  writeFileSync(join(stub, 'health'), '0');
  // 假 curl：健康检查按 _stub/health 的退出码；推送把参数记到 _stub/pushes/ 下，有 _stub/pushfail 就返回失败
  writeFileSync(
    join(stub, 'bin', 'curl'),
    `#!/usr/bin/env bash
S=${JSON.stringify(stub)}
for a in "$@"; do case $a in *api/health*) exit "$(cat "$S/health")";; esac; done
n=$(ls "$S/pushes" | wc -l)
printf '%s\\n' "$@" > "$S/pushes/$(printf %03d "$n")"
if [ -f "$S/pushfail" ]; then echo '{"code":40001}'; else echo '{"code":0,"errcode":0}'; fi
`,
  );
  writeFileSync(join(stub, 'bin', 'docker'), '#!/usr/bin/env bash\necho "Exited (1) 3 minutes ago"\n');
  chmodSync(join(stub, 'bin', 'curl'), 0o755);
  chmodSync(join(stub, 'bin', 'docker'), 0o755);
  // couju-watch 调的是 $ROOT/bin/couju-notify，和线上一样
  writeFileSync(join(root, 'bin', 'couju-notify'), readFileSync(NOTIFY));
  chmodSync(join(root, 'bin', 'couju-notify'), 0o755);
});

afterEach(() => rmSync(root, { recursive: true, force: true }));

const configure = (key = 'SCT123abc') => writeFileSync(join(root, 'notify.env'), `NOTIFY_KEY=${key}\n`);

function run(script: string, args: string[], now: number) {
  return execFileSync('bash', [script, ...args], {
    env: { ...process.env, PATH: `${join(stub, 'bin')}:${process.env.PATH}`, COUJU_ROOT: root, COUJU_NOW: String(now) },
    encoding: 'utf8',
  });
}
const notify = (args: string[], now: number) => run(NOTIFY, args, now);
const watch = (args: string[], now: number) => run(WATCH, args, now);

function pushes() {
  return readdirSync(join(stub, 'pushes'))
    .sort()
    .map((f) => readFileSync(join(stub, 'pushes', f), 'utf8'));
}
const titles = () => pushes().map((p) => p.match(/^title=(.*)$/m)?.[1]);
const queued = () => (existsSync(join(root, 'notify', 'queue')) ? readdirSync(join(root, 'notify', 'queue')) : []);

describe('couju-notify', () => {
  it('没配 key：不发、不排队，退出 0', () => {
    notify(['send', 'urgent', 'down-1', '凑局线上挂了', '正文'], NIGHT);
    expect(pushes()).toEqual([]);
    expect(queued()).toEqual([]);
  });

  it('urgent 半夜也马上发，走 Server酱的地址', () => {
    configure();
    notify(['send', 'urgent', 'down-1', '凑局线上挂了', '正文'], NIGHT);
    expect(titles()).toEqual(['凑局线上挂了']);
    expect(pushes()[0]).toContain('https://sctapi.ftqq.com/SCT123abc.send');
    expect(queued()).toEqual([]);
  });

  it('sctp 开头的 key 用 Server酱³ 的地址', () => {
    configure('sctp4567tABCdef');
    notify(['send', 'urgent', 'x', '标题'], DAY);
    expect(pushes()[0]).toContain('https://4567.push.ft07.com/send/sctp4567tABCdef.send');
  });

  it('day：白天马上发，夜里攒到早上 9 点', () => {
    configure();
    notify(['send', 'day', 'rollback-a', '已自动回滚'], DAY);
    expect(titles()).toEqual(['已自动回滚']);

    notify(['send', 'day', 'rollback-b', '夜里回滚'], NIGHT);
    expect(titles()).toHaveLength(1);
    notify(['flush'], at('2026-12-01T08:59:00'));
    expect(titles()).toHaveLength(1);
    notify(['flush'], at('2026-12-01T09:00:00'));
    expect(titles()).toEqual(['已自动回滚', '夜里回滚']);
    expect(queued()).toEqual([]);
  });

  it('digest：白天来的也等到第二天早上', () => {
    configure();
    notify(['send', 'digest', 'stuck-a', '部署卡住了'], DAY);
    notify(['flush'], at('2026-12-01T21:00:00'));
    expect(pushes()).toEqual([]);
    notify(['flush'], at('2026-12-02T09:01:00'));
    expect(titles()).toEqual(['部署卡住了']);
  });

  it('同一个键冷却期内只发一次', () => {
    configure();
    notify(['send', 'urgent', 'rollback-failed-a', '回滚也没起来'], DAY);
    notify(['send', 'urgent', 'rollback-failed-a', '回滚也没起来'], DAY + 120);
    expect(titles()).toHaveLength(1);
    notify(['send', 'urgent', 'rollback-failed-a', '回滚也没起来'], DAY + 13 * 3600);
    expect(titles()).toHaveLength(2);
  });

  it('早上到点的多条合成一条发，省额度', () => {
    configure();
    notify(['send', 'digest', 'stuck-a', '部署卡住了', 'A'], NIGHT);
    notify(['send', 'day', 'rollback-b', '已自动回滚', 'B'], NIGHT + 60);
    notify(['flush'], at('2026-12-01T09:00:00'));
    expect(titles()).toEqual(['凑局：有 2 件事']);
    expect(pushes()[0]).toContain('### 部署卡住了');
    expect(pushes()[0]).toContain('### 已自动回滚');
  });

  it('推送失败就留在队列里，下一轮重试', () => {
    configure();
    writeFileSync(join(stub, 'pushfail'), '');
    notify(['send', 'urgent', 'down-1', '凑局线上挂了'], DAY);
    expect(queued()).toHaveLength(1);
    rmSync(join(stub, 'pushfail'));
    notify(['flush'], DAY + 120);
    expect(queued()).toEqual([]);
    expect(titles()).toEqual(['凑局线上挂了', '凑局线上挂了']);
  });
});

describe('couju-watch', () => {
  beforeEach(() => {
    configure();
    writeFileSync(join(root, 'deployed'), 'aaa111\n');
  });

  it('健康检查连续 3 次失败才报挂了，只报一次；恢复后报一声', () => {
    writeFileSync(join(stub, 'health'), '7');
    watch(['tick'], NIGHT);
    watch(['tick'], NIGHT + 120);
    expect(pushes()).toEqual([]);
    watch(['tick'], NIGHT + 240);
    expect(titles()).toEqual(['凑局线上挂了']);
    expect(pushes()[0]).toContain('Exited (1)');
    watch(['tick'], NIGHT + 360);
    watch(['tick'], NIGHT + 480);
    expect(titles()).toHaveLength(1);

    writeFileSync(join(stub, 'health'), '0');
    watch(['tick'], NIGHT + 600);
    expect(titles()).toEqual(['凑局线上挂了', '凑局恢复了']);
    watch(['tick'], NIGHT + 720);
    expect(titles()).toHaveLength(2);
  });

  it('偶尔一两次失败不报', () => {
    writeFileSync(join(stub, 'health'), '7');
    watch(['tick'], DAY);
    watch(['tick'], DAY + 120);
    writeFileSync(join(stub, 'health'), '0');
    watch(['tick'], DAY + 240);
    writeFileSync(join(stub, 'health'), '7');
    watch(['tick'], DAY + 360);
    watch(['tick'], DAY + 480);
    expect(pushes()).toEqual([]);
  });

  it('从没部署过就不查健康', () => {
    rmSync(join(root, 'deployed'));
    writeFileSync(join(stub, 'health'), '7');
    for (let i = 0; i < 5; i++) watch(['tick'], DAY + i * 120);
    expect(pushes()).toEqual([]);
  });

  it('新版本 1 小时没部署上才算卡住，带上最近的失败原因，攒到早上', () => {
    watch(['pending', 'bbb222'], DAY);
    watch(['pending', 'bbb222', 'sha256 校验没过'], DAY + 1800);
    expect(queued()).toEqual([]);
    watch(['pending', 'bbb222', '下载构建包失败'], DAY + 3600);
    expect(queued()).toHaveLength(1);
    expect(pushes()).toEqual([]);
    watch(['tick'], at('2026-12-02T09:00:00'));
    expect(titles()).toEqual(['凑局部署卡住了']);
    expect(pushes()[0]).toContain('下载构建包失败');
    expect(pushes()[0]).toContain('线上还是 aaa111');
  });

  it('卡住的版本被更新的版本替换：撤掉旧版本的排队提醒', () => {
    watch(['pending', 'bbb222'], DAY);
    watch(['pending', 'bbb222'], DAY + 3600);
    expect(queued()).toHaveLength(1);
    watch(['pending', 'ccc333'], at('2026-12-02T08:50:00'));
    expect(queued()).toEqual([]);
    watch(['tick'], at('2026-12-02T09:00:00'));
    expect(pushes()).toEqual([]);
  });

  it('换了一个新版本就重新计时', () => {
    watch(['pending', 'bbb222'], DAY);
    watch(['pending', 'ccc333'], DAY + 3000);
    watch(['pending', 'ccc333'], DAY + 3700);
    expect(queued()).toEqual([]);
  });

  it('卡住后自己部署上了：撤掉还没发的提醒', () => {
    watch(['pending', 'bbb222'], DAY);
    watch(['pending', 'bbb222'], DAY + 3600);
    expect(queued()).toHaveLength(1);
    watch(['uptodate'], DAY + 3720);
    expect(queued()).toEqual([]);
    watch(['tick'], at('2026-12-02T09:00:00'));
    expect(pushes()).toEqual([]);
  });

  it('线上一直是最新（没有新版本）永远不报', () => {
    for (let i = 0; i < 40; i++) watch(['uptodate'], DAY + i * 3600);
    watch(['tick'], at('2026-12-03T09:00:00'));
    expect(pushes()).toEqual([]);
  });
});

describe('部署脚本', () => {
  it('语法正确', () => {
    for (const f of ['couju-notify.sh', 'couju-watch.sh', 'couju-poll.sh', 'miao-deploy.sh']) {
      execFileSync('bash', ['-n', join(here, f)]);
    }
  });
});

describe('miao-deploy.sh 回滚时的通知', () => {
  // 假 docker：旧镜像能起来（除非有 _stub/oldbroken），新镜像起来但健康检查不过
  function fakeDocker() {
    writeFileSync(
      join(stub, 'bin', 'docker'),
      `#!/usr/bin/env bash
S=${JSON.stringify(stub)}
case $1 in
  ps) [ -f "$S/running" ] && echo abc123; exit 0 ;;
  inspect) case "$*" in *Labels*) echo oldhash ;; *Config.Image*) [ -f "$S/running" ] && echo couju:oldhash ;; esac; exit 0 ;;
  stop|rm) rm -f "$S/running"; exit 0 ;;
  run) img=\${@: -1}; touch "$S/running"
       if [ "$img" = couju:oldhash ] && [ ! -f "$S/oldbroken" ]; then echo 0 > "$S/health"; else echo 7 > "$S/health"; fi; exit 0 ;;
  *) exit 0 ;;
esac
`,
    );
    writeFileSync(join(stub, 'bin', 'sleep'), '#!/usr/bin/env bash\nexit 0\n');
    chmodSync(join(stub, 'bin', 'docker'), 0o755);
    chmodSync(join(stub, 'bin', 'sleep'), 0o755);
  }

  function tarball() {
    const pkg = join(root, '_pkg', 'couju');
    mkdirSync(join(pkg, 'web'), { recursive: true });
    writeFileSync(join(pkg, 'BUILD_ID'), 'newbuild0001\n');
    writeFileSync(join(pkg, 'server.mjs'), 'console.log("new")\n');
    writeFileSync(join(pkg, 'Dockerfile'), 'FROM scratch\n');
    writeFileSync(join(pkg, 'web', 'index.html'), 'new\n');
    for (const f of ['miao-deploy.sh', 'couju-notify.sh', 'couju-watch.sh', 'couju-poll.sh']) {
      writeFileSync(join(pkg, f), readFileSync(join(here, f)));
    }
    execFileSync('tar', ['czf', join(root, '_pkg', 'couju.tar.gz'), '-C', join(root, '_pkg'), 'couju']);
    return join(root, '_pkg', 'couju.tar.gz');
  }

  function deploy(now: number) {
    try {
      run(join(here, 'miao-deploy.sh'), [tarball()], now);
      return 0;
    } catch (e) {
      return (e as { status: number }).status;
    }
  }

  beforeEach(() => {
    fakeDocker();
    configure();
    rmSync(join(root, 'bin'), { recursive: true });
    writeFileSync(join(root, 'env'), 'X=1\n');
    writeFileSync(join(root, 'deployed'), 'oldbuild0001\n');
    mkdirSync(join(root, 'web', 'releases', 'oldbuild0001'), { recursive: true });
    execFileSync('ln', ['-s', 'releases/oldbuild0001', join(root, 'web', 'current')]);
    writeFileSync(join(stub, 'running'), '');
  });

  it('回滚成功：白天发一条，记下这个版本不再重试，线上版本不变', () => {
    expect(deploy(DAY)).toBe(1);
    expect(titles()).toEqual(['凑局新版本没上去，已自动回滚']);
    expect(readFileSync(join(root, 'failed-build'), 'utf8').trim()).toBe('newbuild0001');
    expect(readFileSync(join(root, 'deployed'), 'utf8').trim()).toBe('oldbuild0001');
    expect(existsSync(join(root, 'bin', 'couju-watch'))).toBe(true);
  });

  it('回滚也没起来：马上发"线上挂了"', () => {
    writeFileSync(join(stub, 'oldbroken'), '');
    expect(deploy(NIGHT)).toBe(1);
    expect(titles()).toEqual(['凑局线上挂了：回滚也没起来']);
    expect(existsSync(join(root, 'failed-build'))).toBe(false);

    // 健康检查接着认这次故障：不重复报"挂了"，恢复时报"恢复了"
    for (let i = 1; i <= 4; i++) run(WATCH, ['tick'], NIGHT + i * 120);
    expect(titles()).toHaveLength(1);
    writeFileSync(join(stub, 'health'), '0');
    run(WATCH, ['tick'], NIGHT + 600);
    expect(titles()).toEqual(['凑局线上挂了：回滚也没起来', '凑局恢复了']);
  });
});
