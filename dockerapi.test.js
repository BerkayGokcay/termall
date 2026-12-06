'use strict';

const assert = require('assert');
const dockerapi = require('./dockerapi');
const dockerPanel = require('./dockerpanel');
const helpers = dockerPanel._helpers;

const tests = [];
function test(name, fn) {
  tests.push({ name, fn });
}

function makeFakeExec(handler) {
  const calls = [];
  const fn = (file, args, opts, cb) => {
    calls.push({ file, args, opts });
    const res = handler(file, args, opts);
    setImmediate(() => cb(res.err || null, res.stdout || '', res.stderr || ''));
  };
  fn.calls = calls;
  return fn;
}

test('status: returns ok and server version', async () => {
  const fake = makeFakeExec((file, args, opts) => {
    assert.strictEqual(file, 'docker');
    assert.deepStrictEqual(args, ['version', '--format', '{{.Server.Version}}']);
    assert.strictEqual(opts.windowsHide, true);
    assert.ok(opts.timeout > 0);
    return { stdout: '27.3.1\n' };
  });
  dockerapi._setExecFile(fake);
  const res = await dockerapi.status();
  assert.deepStrictEqual(res, { ok: true, version: '27.3.1' });
});

test('status: maps ENOENT to missing', async () => {
  const fake = makeFakeExec(() => {
    const err = new Error('spawn docker ENOENT');
    err.code = 'ENOENT';
    return { err };
  });
  dockerapi._setExecFile(fake);
  const res = await dockerapi.status();
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'missing');
});

test('status: maps Cannot connect to the Docker daemon to daemon', async () => {
  const fake = makeFakeExec(() => ({
    err: new Error('Command failed'),
    stderr: 'Cannot connect to the Docker daemon at unix:///var/run/docker.sock. Is the docker daemon running?\n',
  }));
  dockerapi._setExecFile(fake);
  const res = await dockerapi.status();
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'daemon');
});

test('status: maps error during connect (Windows Desktop closed) to daemon', async () => {
  const fake = makeFakeExec(() => ({
    err: new Error('Command failed'),
    stderr: 'error during connect: Get "http://%2F%2F.%2Fpipe%2FdockerDesktopLinuxEngine/v1.45/version": open //./pipe/dockerDesktopLinuxEngine: The system cannot find the file specified.\n',
  }));
  dockerapi._setExecFile(fake);
  const res = await dockerapi.status();
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'daemon');
});

test('status: maps unknown failure to error', async () => {
  const fake = makeFakeExec(() => ({
    err: new Error('Command failed'),
    stderr: 'permission denied while trying to access something\n',
  }));
  dockerapi._setExecFile(fake);
  const res = await dockerapi.status();
  assert.strictEqual(res.ok, false);
  assert.strictEqual(res.reason, 'error');
  assert.ok(res.message.includes('permission denied'));
});

test('containers: parses json lines including compose labels and standalone', async () => {
  const line1 = JSON.stringify({
    ID: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    Names: 'myapp-web-1',
    Image: 'nginx:alpine',
    State: 'running',
    Status: 'Up 3 hours',
    Ports: '0.0.0.0:8080->80/tcp',
    CreatedAt: '2026-12-01 10:00:00 +0300 +03',
    Labels: 'com.docker.compose.project=myapp,com.docker.compose.service=web,other=val',
  });
  const line2 = JSON.stringify({
    ID: '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
    Names: '/standalone-db',
    Image: 'postgres:16',
    State: 'Exited',
    Status: 'Exited (0) 2 days ago',
    Ports: '',
    CreatedAt: '2026-11-29 08:00:00 +0300 +03',
    Labels: '',
  });
  const fake = makeFakeExec((file, args) => {
    assert.deepStrictEqual(args, ['ps', '-a', '--no-trunc', '--format', '{{json .}}']);
    return { stdout: `${line1}\nnot-json-garbage\n${line2}\n` };
  });
  dockerapi._setExecFile(fake);
  const list = await dockerapi.containers();
  assert.strictEqual(list.length, 2);
  assert.deepStrictEqual(list[0], {
    id: 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890',
    name: 'myapp-web-1',
    image: 'nginx:alpine',
    state: 'running',
    status: 'Up 3 hours',
    ports: '0.0.0.0:8080->80/tcp',
    created: '2026-12-01 10:00:00 +0300 +03',
    compose: { project: 'myapp', service: 'web' },
  });
  assert.deepStrictEqual(list[1], {
    id: '1111222233334444555566667777888899990000aaaabbbbccccddddeeeeffff',
    name: 'standalone-db',
    image: 'postgres:16',
    state: 'exited',
    status: 'Exited (0) 2 days ago',
    ports: '',
    created: '2026-11-29 08:00:00 +0300 +03',
    compose: null,
  });
});

test('images: parses images, dangling <none>, and computes inUse', async () => {
  const imgLines = [
    JSON.stringify({ ID: 'aaa111bbb222', Repository: 'nginx', Tag: 'alpine', Size: '43MB', CreatedSince: '2 weeks ago', CreatedAt: '2026-11-23 12:00:00 +0300 +03' }),
    JSON.stringify({ ID: 'ccc333ddd444', Repository: 'alpine', Tag: 'latest', Size: '7.8MB', CreatedSince: '1 month ago', CreatedAt: '2026-11-01 08:30:00 +0000 UTC' }),
    JSON.stringify({ ID: 'eee555fff666', Repository: '<none>', Tag: '<none>', Size: '120MB', CreatedSince: '3 days ago', CreatedAt: '2026-12-04 09:00:00 +0300 +03' }),
    JSON.stringify({ ID: '999888777666', Repository: 'redis', Tag: '7', Size: '1.2GB', CreatedSince: '5 days ago' }),
  ].join('\n');

  const fake = makeFakeExec((file, args) => {
    if (args[0] === 'images') {
      assert.deepStrictEqual(args, ['images', '--format', '{{json .}}']);
      return { stdout: imgLines };
    }
    if (args[0] === 'ps') {
      return { stdout: 'nginx:alpine\nalpine\neee555fff666\n' };
    }
    throw new Error('unexpected args: ' + args.join(' '));
  });
  dockerapi._setExecFile(fake);
  const list = await dockerapi.images();
  assert.strictEqual(list.length, 4);
  assert.deepStrictEqual(list[0], {
    id: 'aaa111bbb222',
    repository: 'nginx',
    tag: 'alpine',
    size: '43MB',
    sizeBytes: 43000000,
    created: '2 weeks ago',
    createdAt: '2026-11-23 12:00:00 +0300 +03',
    inUse: true,
  });
  assert.strictEqual(list[1].inUse, true); // matched implicit :latest
  assert.strictEqual(list[1].sizeBytes, 7800000);
  assert.strictEqual(list[2].repository, '<none>');
  assert.strictEqual(list[2].tag, '<none>');
  assert.strictEqual(list[2].inUse, true); // matched by image id
  assert.strictEqual(list[3].inUse, false);
  assert.strictEqual(list[3].sizeBytes, 1200000000);
  assert.strictEqual(list[3].createdAt, '');
});

test('parseHumanBytes: parses B, kB/KB/KiB, MB/MiB, GB/GiB, TB/TiB, 0B, and --', () => {
  assert.strictEqual(dockerapi.parseHumanBytes('0B'), 0);
  assert.strictEqual(dockerapi.parseHumanBytes('0 B'), 0);
  assert.strictEqual(dockerapi.parseHumanBytes('648B'), 648);
  assert.strictEqual(dockerapi.parseHumanBytes('1.2kB'), 1200);
  assert.strictEqual(dockerapi.parseHumanBytes('1.2KB'), 1200);
  assert.strictEqual(dockerapi.parseHumanBytes('2KiB'), 2048);
  assert.strictEqual(dockerapi.parseHumanBytes('12.5MB'), 12500000);
  assert.strictEqual(dockerapi.parseHumanBytes('12.5MiB'), 13107200);
  assert.strictEqual(dockerapi.parseHumanBytes('2GB'), 2000000000);
  assert.strictEqual(dockerapi.parseHumanBytes('1.94GiB'), Math.round(1.94 * 1024 ** 3));
  assert.strictEqual(dockerapi.parseHumanBytes('1TB'), 1000 ** 4);
  assert.strictEqual(dockerapi.parseHumanBytes('1TiB'), 1024 ** 4);
  assert.strictEqual(dockerapi.parseHumanBytes('--'), 0);
  assert.strictEqual(dockerapi.parseHumanBytes('N/A'), 0);
  assert.strictEqual(dockerapi.parseHumanBytes(''), 0);
  assert.strictEqual(dockerapi.parseHumanBytes(null), 0);
});

test('parseBytePair: splits and parses Docker usage pairs', () => {
  assert.deepStrictEqual(
    dockerapi.parseBytePair('12.5MiB / 1.94GiB'),
    [13107200, Math.round(1.94 * 1024 ** 3)]
  );
  assert.deepStrictEqual(dockerapi.parseBytePair('1.2kB / 648B'), [1200, 648]);
  assert.deepStrictEqual(dockerapi.parseBytePair('0B / 0B'), [0, 0]);
  assert.deepStrictEqual(dockerapi.parseBytePair('-- / --'), [0, 0]);
  assert.deepStrictEqual(dockerapi.parseBytePair(''), [0, 0]);
});

test('parsePercent: parses percentages including multi-core >100% and --', () => {
  assert.strictEqual(dockerapi.parsePercent('0.42%'), 0.42);
  assert.strictEqual(dockerapi.parsePercent('245.80%'), 245.8);
  assert.strictEqual(dockerapi.parsePercent('0.00%'), 0);
  assert.strictEqual(dockerapi.parsePercent('--'), 0);
  assert.strictEqual(dockerapi.parsePercent(''), 0);
});

test('stats: parses structured numeric fields and keys by name and id prefix', async () => {
  const fullId = 'abcdef1234567890abcdef1234567890abcdef1234567890abcdef1234567890';
  const stdout = [
    JSON.stringify({
      ID: '112233445566',
      Name: 'web-1',
      CPUPerc: '0.42%',
      MemUsage: '12.5MiB / 1.94GiB',
      MemPerc: '0.63%',
      NetIO: '1.2kB / 648B',
      BlockIO: '4.5MB / 120kB',
      PIDs: '14',
    }),
    JSON.stringify({
      ID: fullId,
      Name: '/api-1',
      CPUPerc: '185.40%',
      MemUsage: '256MiB / 2GiB',
      MemPerc: '12.50%',
      NetIO: '0B / 0B',
      BlockIO: '-- / --',
      PIDs: '--',
    }),
  ].join('\n');
  const fake = makeFakeExec((file, args) => {
    assert.deepStrictEqual(args, ['stats', '--no-stream', '--format', '{{json .}}']);
    return { stdout };
  });
  dockerapi._setExecFile(fake);
  const map = await dockerapi.stats();

  const expectedWeb = {
    cpu: 0.42,
    memUsed: 13107200,
    memLimit: Math.round(1.94 * 1024 ** 3),
    memPerc: 0.63,
    netRx: 1200,
    netTx: 648,
    blockRead: 4500000,
    blockWrite: 120000,
    pids: 14,
  };
  assert.deepStrictEqual(map['web-1'], expectedWeb);
  assert.deepStrictEqual(map['112233445566'], expectedWeb);

  const expectedApi = {
    cpu: 185.4,
    memUsed: 256 * 1024 ** 2,
    memLimit: 2 * 1024 ** 3,
    memPerc: 12.5,
    netRx: 0,
    netTx: 0,
    blockRead: 0,
    blockWrite: 0,
    pids: 0,
  };
  assert.deepStrictEqual(map['api-1'], expectedApi);
  assert.deepStrictEqual(map[fullId], expectedApi);
  assert.deepStrictEqual(map[fullId.slice(0, 12)], expectedApi);
});

test('containerAction: executes valid actions and handles remove force option', async () => {
  const fake = makeFakeExec(() => ({ stdout: 'my-app\n' }));
  dockerapi._setExecFile(fake);

  for (const act of ['start', 'stop', 'restart', 'pause', 'unpause']) {
    const res = await dockerapi.containerAction(act, 'my-app_1.0');
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(fake.calls[fake.calls.length - 1].args, [act, 'my-app_1.0']);
  }

  const rmPlain = await dockerapi.containerAction('remove', 'my-app');
  assert.strictEqual(rmPlain.ok, true);
  assert.deepStrictEqual(fake.calls[fake.calls.length - 1].args, ['rm', 'my-app']);

  const rmForce = await dockerapi.containerAction('remove', 'my-app', { force: true });
  assert.strictEqual(rmForce.ok, true);
  assert.deepStrictEqual(fake.calls[fake.calls.length - 1].args, ['rm', '-f', 'my-app']);
});

test('containerAction: rejects injection attempts and invalid actions without calling execFile', async () => {
  const fake = makeFakeExec(() => {
    throw new Error('execFile must not be called for invalid input');
  });
  dockerapi._setExecFile(fake);

  const badRefs = [
    'x; rm -rf /',
    '--privileged',
    '-f',
    '../etc/passwd',
    'foo bar',
    'foo$(whoami)',
    'foo`id`',
    'foo|bar',
    '',
    null,
    undefined,
    123,
    'a'.repeat(129),
    '.hidden',
  ];

  for (const ref of badRefs) {
    const res = await dockerapi.containerAction('start', ref);
    assert.deepStrictEqual(res, { ok: false, message: 'invalid' }, `expected invalid for ref: ${String(ref)}`);
  }

  const badActions = ['rm', 'exec', 'run', 'kill', 'prune', '--help', '', null];
  for (const act of badActions) {
    const res = await dockerapi.containerAction(act, 'valid_name');
    assert.deepStrictEqual(res, { ok: false, message: 'invalid' }, `expected invalid for action: ${String(act)}`);
  }

  assert.strictEqual(fake.calls.length, 0);
});

test('removeImage: calls rmi without -f by default and returns docker error if in use', async () => {
  const fake = makeFakeExec((file, args) => {
    assert.deepStrictEqual(args, ['rmi', 'ghcr.io/org/app:v1.2.3']);
    return {
      err: new Error('Command failed'),
      stderr: 'Error response from daemon: conflict: unable to remove repository reference "ghcr.io/org/app:v1.2.3" (must force) - image is in use by stopped container abc123\n',
    };
  });
  dockerapi._setExecFile(fake);
  const res = await dockerapi.removeImage('ghcr.io/org/app:v1.2.3');
  assert.strictEqual(res.ok, false);
  assert.ok(res.message.includes('image is in use'));
});

test('removeImage: validates image refs and rejects injections', async () => {
  const fake = makeFakeExec(() => ({ stdout: 'Untagged\n' }));
  dockerapi._setExecFile(fake);

  // Valid digest ref
  const okRes = await dockerapi.removeImage('alpine@sha256:0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef');
  assert.strictEqual(okRes.ok, true);

  const countBefore = fake.calls.length;
  const badRefs = [
    '-f',
    '--all',
    'alpine; rm -rf /',
    'alpine && echo hi',
    'repo:tag with space',
    '<none>:<none>',
    '',
    'a'.repeat(257),
  ];
  for (const ref of badRefs) {
    const res = await dockerapi.removeImage(ref);
    assert.deepStrictEqual(res, { ok: false, message: 'invalid' }, `expected invalid for image ref: ${String(ref)}`);
  }
  assert.strictEqual(fake.calls.length, countBefore);
});

test('terminalCommand: pure function formats logs and shell and rejects invalid refs', () => {
  assert.strictEqual(
    dockerapi.terminalCommand('logs', 'my-app_1'),
    'docker logs -f --tail 200 my-app_1'
  );
  assert.strictEqual(
    dockerapi.terminalCommand('shell', 'my-app_1'),
    'docker exec -it my-app_1 sh -c "command -v bash >/dev/null && exec bash || exec sh"'
  );
  assert.strictEqual(dockerapi.terminalCommand('exec', 'my-app_1'), null);
  assert.strictEqual(dockerapi.terminalCommand('logs', 'x; rm -rf /'), null);
  assert.strictEqual(dockerapi.terminalCommand('shell', '--privileged'), null);
  assert.strictEqual(dockerapi.terminalCommand('shell', '-it'), null);
});

test('parseDockerDate: parses Docker CreatedAt with timezones and rejects invalid dates', () => {
  const expected = Date.UTC(2024, 4, 1, 9, 34, 56);
  for (const fn of [dockerapi.parseDockerDate, helpers.parseDockerDate]) {
    assert.strictEqual(fn('2024-05-01 12:34:56 +0300 +03'), expected);
    assert.strictEqual(fn('2024-05-01 09:34:56 +0000 UTC'), expected);
    assert.strictEqual(fn('2024-05-01 05:34:56 -0400 EDT'), expected);
    assert.strictEqual(fn('2024-05-01 15:04:56.25 +0530 IST'), Date.UTC(2024, 4, 1, 9, 34, 56, 250));
    assert.strictEqual(fn('2024-05-01T09:34:56Z'), expected);
    assert.strictEqual(fn('2024-05-01T12:34:56+03:00'), expected);
    assert.strictEqual(fn('2 weeks ago'), null);
    assert.strictEqual(fn('2024-02-30 10:00:00 +0000 UTC'), null);
    assert.strictEqual(fn(''), null);
    assert.strictEqual(fn(null), null);
  }
});

test('formatRelativeDate: formats Turkish relative time labels', () => {
  const now = Date.UTC(2026, 11, 7, 12, 0, 0);
  assert.strictEqual(helpers.formatRelativeDate(now - 20 * 1000, now), 'az önce');
  assert.strictEqual(helpers.formatRelativeDate(now - 5 * 60 * 1000, now), '5 dk önce');
  assert.strictEqual(helpers.formatRelativeDate(now - 3 * 3600 * 1000, now), '3 saat önce');
  assert.strictEqual(helpers.formatRelativeDate(now - 3 * 86400 * 1000, now), '3 gün önce');
  assert.strictEqual(helpers.formatRelativeDate(now - 65 * 86400 * 1000, now), '2 ay önce');
  assert.strictEqual(helpers.formatRelativeDate(now - 400 * 86400 * 1000, now), '1 yıl önce');
  assert.strictEqual(helpers.formatRelativeDate('2026-12-04 15:00:00 +0300 +03', now), '3 gün önce');
  assert.strictEqual(helpers.formatRelativeDate('invalid', now), '');
});

test('containers filter & counts: groups exited/created/dead as stopped and combines with query', () => {
  const items = [
    { id: '1', name: 'web-a', image: 'nginx', state: 'running', status: 'Up 1h', ports: '', compose: { project: 'app', service: 'web' } },
    { id: '2', name: 'db-a', image: 'postgres', state: 'exited', status: 'Exited (0)', ports: '', compose: { project: 'app', service: 'db' } },
    { id: '3', name: 'init-a', image: 'alpine', state: 'created', status: 'Created', ports: '', compose: null },
    { id: '4', name: 'dead-a', image: 'alpine', state: 'dead', status: 'Dead', ports: '', compose: null },
    { id: '5', name: 'worker-a', image: 'node', state: 'paused', status: 'Paused', ports: '', compose: null },
  ];

  assert.deepStrictEqual(helpers.countContainerStates(items), {
    all: 5,
    running: 1,
    stopped: 3,
    paused: 1,
  });

  assert.deepStrictEqual(
    helpers.filterContainers(items, { state: 'stopped' }).map((c) => c.name),
    ['db-a', 'init-a', 'dead-a']
  );
  assert.deepStrictEqual(
    helpers.filterContainers(items, { state: 'stopped', query: 'alpine' }).map((c) => c.name),
    ['init-a', 'dead-a']
  );
  assert.deepStrictEqual(
    helpers.filterContainers(items, { state: 'paused' }).map((c) => c.name),
    ['worker-a']
  );
});

test('sortContainers: CPU/mem sort puts missing stats last and preserves stability on ties', () => {
  const list = [
    { id: 'c1', name: 'no-stats-1', created: '2026-12-01 10:00:00 +0300 +03' },
    { id: 'c2', name: 'zero-cpu', created: '2026-12-01 10:00:00 +0300 +03' },
    { id: 'c3', name: 'high-cpu', created: '2026-12-02 10:00:00 +0300 +03' },
    { id: 'c4', name: 'tie-cpu-1', created: '2026-12-01 07:00:00 +0000 UTC' },
    { id: 'c5', name: 'tie-cpu-2', created: '2026-12-01 07:00:00 +0000 UTC' },
    { id: 'c6', name: 'no-stats-2', created: '' },
  ];
  const stats = {
    'zero-cpu': { cpu: 0, memUsed: 500 },
    'high-cpu': { cpu: 45.2, memUsed: 100 },
    'tie-cpu-1': { cpu: 10, memUsed: 200 },
    'tie-cpu-2': { cpu: 10, memUsed: 200 },
  };

  // CPU descending: high -> tie-1 -> tie-2 (stable) -> zero (has stats!) -> no-stats-1 -> no-stats-2 (stable)
  assert.deepStrictEqual(
    helpers.sortContainers(list, 'cpu', stats).map((c) => c.name),
    ['high-cpu', 'tie-cpu-1', 'tie-cpu-2', 'zero-cpu', 'no-stats-1', 'no-stats-2']
  );

  // Mem descending: zero-cpu (500) -> tie-1 (200) -> tie-2 (200, stable) -> high-cpu (100) -> no-stats-1 -> no-stats-2
  assert.deepStrictEqual(
    helpers.sortContainers(list, 'mem', stats).map((c) => c.name),
    ['zero-cpu', 'tie-cpu-1', 'tie-cpu-2', 'high-cpu', 'no-stats-1', 'no-stats-2']
  );

  // Newest: c3 (Dec 2) -> c1, c2, c4, c5 (all same instant Dec 1 07:00 UTC, stable!) -> c6 (missing date last)
  assert.deepStrictEqual(
    helpers.sortContainers(list, 'newest', stats).map((c) => c.name),
    ['high-cpu', 'no-stats-1', 'zero-cpu', 'tie-cpu-1', 'tie-cpu-2', 'no-stats-2']
  );
});

test('groupAndSortContainers: sorts inside compose groups and orders groups by best member', () => {
  const list = [
    { id: '1', name: 'beta-db', compose: { project: 'beta', service: 'db' }, created: '2026-12-01 10:00:00 +0000 UTC' },
    { id: '2', name: 'beta-api', compose: { project: 'beta', service: 'api' }, created: '2026-12-05 10:00:00 +0000 UTC' },
    { id: '3', name: 'alpha-web', compose: { project: 'alpha', service: 'web' }, created: '2026-12-02 10:00:00 +0000 UTC' },
    { id: '4', name: 'solo-b', compose: null, created: '2026-12-03 10:00:00 +0000 UTC' },
    { id: '5', name: 'solo-a', compose: null, created: '2026-12-04 10:00:00 +0000 UTC' },
  ];
  const stats = {
    'beta-api': { cpu: 80, memUsed: 100 },
    'beta-db': { cpu: 5, memUsed: 500 },
    'alpha-web': { cpu: 20, memUsed: 300 },
  };

  // Name sort: groups alphabetical (alpha, beta), items inside beta sorted A->Z (beta-api, beta-db)
  const byName = helpers.groupAndSortContainers(list, 'name', stats);
  assert.deepStrictEqual(byName.groups.map((g) => g.project), ['alpha', 'beta']);
  assert.deepStrictEqual(byName.groups[1].items.map((c) => c.name), ['beta-api', 'beta-db']);
  assert.deepStrictEqual(byName.standalone.map((c) => c.name), ['solo-a', 'solo-b']);

  // CPU sort: beta (best 80%) comes before alpha (best 20%); inside beta: beta-api then beta-db
  const byCpu = helpers.groupAndSortContainers(list, 'cpu', stats);
  assert.deepStrictEqual(byCpu.groups.map((g) => g.project), ['beta', 'alpha']);
  assert.deepStrictEqual(byCpu.groups[0].items.map((c) => c.name), ['beta-api', 'beta-db']);

  // Mem sort: beta (best 500) comes before alpha (best 300); inside beta: beta-db then beta-api
  const byMem = helpers.groupAndSortContainers(list, 'mem', stats);
  assert.deepStrictEqual(byMem.groups.map((g) => g.project), ['beta', 'alpha']);
  assert.deepStrictEqual(byMem.groups[0].items.map((c) => c.name), ['beta-db', 'beta-api']);
});

test('images filter, <none> handling, size/date/name sort, and stability', () => {
  const imgs = [
    { id: 'i1', repository: '<none>', tag: '<none>', size: '345MB', createdAt: '2024-05-01 12:34:56 +0300 +03', inUse: false },
    { id: 'i2', repository: 'nginx', tag: 'latest', size: '1.2GB', createdAt: '2024-05-01 09:34:56 +0000 UTC', inUse: true },
    { id: 'i3', repository: 'alpine', tag: '<none>', size: '345MB', createdAt: '2024-05-02 00:00:00 +0000 UTC', inUse: false },
    { id: 'i4', repository: 'alpine', tag: '3.19', size: '7.8MB', createdAt: '2024-04-01 00:00:00 +0000 UTC', inUse: true },
    { id: 'i5', repository: '<none>', tag: '<none>', size: '10MB', createdAt: '', inUse: false },
  ];

  assert.deepStrictEqual(helpers.countImageFilters(imgs), {
    all: 5,
    inUse: 2,
    unused: 3,
    dangling: 3, // i1, i3 (<none> tag), i5
  });

  assert.deepStrictEqual(
    helpers.filterImages(imgs, { filter: 'dangling' }).map((i) => i.id),
    ['i1', 'i3', 'i5']
  );
  assert.deepStrictEqual(
    helpers.filterImages(imgs, { filter: 'inUse', query: 'alp' }).map((i) => i.id),
    ['i4']
  );

  // Newest (default): i3 (May 2) -> i1, i2 (same instant May 1 09:34:56 UTC, stable!) -> i4 (Apr 1) -> i5 (no date last)
  assert.deepStrictEqual(
    helpers.sortImages(imgs, 'newest').map((i) => i.id),
    ['i3', 'i1', 'i2', 'i4', 'i5']
  );

  // Oldest: i4 -> i1, i2 (stable) -> i3 -> i5 (no date last)
  assert.deepStrictEqual(
    helpers.sortImages(imgs, 'oldest').map((i) => i.id),
    ['i4', 'i1', 'i2', 'i3', 'i5']
  );

  // Size descending: i2 (1.2GB) -> i1 (345MB), i3 (345MB, stable!) -> i5 (10MB) -> i4 (7.8MB)
  assert.deepStrictEqual(
    helpers.sortImages(imgs, 'size').map((i) => i.id),
    ['i2', 'i1', 'i3', 'i5', 'i4']
  );

  // Name ascending: alpine:3.19 -> alpine:<none> (<none> tag after real tag) -> nginx:latest -> <none>:<none> (i1, i5 stable!)
  assert.deepStrictEqual(
    helpers.sortImages(imgs, 'name').map((i) => i.id),
    ['i4', 'i3', 'i2', 'i1', 'i5']
  );
});

test('dockerPanel public API remains unchanged', () => {
  for (const key of ['init', 'open', 'close', 'toggle', 'isOpen', 'mode', 'setMode']) {
    assert.strictEqual(typeof dockerPanel[key], 'function', `expected dockerPanel.${key} to be a function`);
  }
});

(async () => {
  let passed = 0;
  let failed = 0;
  for (const t of tests) {
    try {
      await t.fn();
      passed++;
    } catch (err) {
      failed++;
      console.error(`FAIL: ${t.name}`);
      console.error(err);
    } finally {
      dockerapi._setExecFile(null);
    }
  }
  if (failed > 0) {
    console.error(`dockerapi.test.js: ${passed} passed, ${failed} failed`);
    process.exit(1);
  }
  console.log(`ok (${passed}/${tests.length} passed)`);
})();
