'use strict';

const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const crypto = require('node:crypto');
const { pathToFileURL } = require('node:url');
const { DatabaseSync } = require('node:sqlite');

const sessions = require('./sessions');

function writeWithMtime(filePath, content, mtimeMs) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  const t = new Date(mtimeMs);
  fs.utimesSync(filePath, t, t);
}

async function runTests() {
  const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'terminal-app-sessions-test-'));

  try {
    // --- CLIS export ---
    assert.deepStrictEqual(sessions.CLIS, ['claude', 'gemini', 'codex', 'agy']);

    // --- resumeCommand ---
    assert.strictEqual(sessions.resumeCommand('claude', 'abc-123'), 'claude --resume abc-123');
    assert.strictEqual(sessions.resumeCommand('claude', null), 'claude --continue');
    assert.strictEqual(sessions.resumeCommand('agy', 'conv-456'), 'agy --resume conv-456');
    assert.strictEqual(sessions.resumeCommand('agy', null), 'agy --continue');
    assert.strictEqual(sessions.resumeCommand('codex', 'cx-789'), 'codex resume cx-789');
    assert.strictEqual(sessions.resumeCommand('codex', null), 'codex resume --last');
    assert.strictEqual(sessions.resumeCommand('gemini', 'gm-001'), 'gemini --resume gm-001');
    assert.strictEqual(sessions.resumeCommand('gemini', null), 'gemini --resume');
    assert.strictEqual(sessions.resumeCommand('unknown', 'id'), null);
    assert.strictEqual(sessions.resumeCommand('unknown', null), null);

    // --- Missing dirs / invalid inputs never throw ---
    const emptyHome = path.join(fakeHome, 'empty');
    fs.mkdirSync(emptyHome, { recursive: true });
    for (const cli of sessions.CLIS) {
      assert.strictEqual(await sessions.latest(cli, 'C:\\No\\Such\\Dir', 0, emptyHome), null);
    }
    assert.strictEqual(await sessions.latest('unknown', 'C:\\Work\\App', 0, fakeHome), null);
    assert.strictEqual(await sessions.latest('claude', '', 0, fakeHome), null);

    // Sections 1-5 build Windows fixtures with host path APIs (pathToFileURL, fs case-insensitivity): Windows only.
    if (process.platform === 'win32') {
    const cwdA = 'C:\\Users\\Dev\\Desktop\\My App';
    const cwdACase = 'c:/users/dev/desktop/my app/';
    const cwdB = 'C:\\Users\\Dev\\Desktop\\Other';
    const cwdUnicode = 'C:\\Users\\Dev\\Desktop\\Yeni klasör\\App';

    const tOld = Date.UTC(2026, 5, 1, 10, 0, 0);
    const tMid = Date.UTC(2026, 5, 1, 11, 0, 0);
    const tNew = Date.UTC(2026, 5, 1, 12, 0, 0);
    const tFuture = Date.UTC(2026, 5, 1, 13, 0, 0);

    // =========================================================================
    // 1. Claude
    // =========================================================================
    const claudeProjA = path.join(fakeHome, '.claude', 'projects', 'C--Users-Dev-Desktop-My-App');
    const claudeProjB = path.join(fakeHome, '.claude', 'projects', 'C--Users-Dev-Desktop-Other');
    const claudeProjU = path.join(fakeHome, '.claude', 'projects', 'C--Users-Dev-Desktop-Yeni-klas-r-App');

    writeWithMtime(path.join(claudeProjA, '11111111-1111-1111-1111-111111111111.jsonl'), '{}\n', tOld);
    writeWithMtime(path.join(claudeProjA, '22222222-2222-2222-2222-222222222222.jsonl'), '{}\n', tNew);
    // agent-* subagent file with even newer mtime must be ignored
    writeWithMtime(path.join(claudeProjA, 'agent-99999999.jsonl'), '{}\n', tFuture);
    // Other cwd with newer mtime must be ignored
    writeWithMtime(path.join(claudeProjB, '33333333-3333-3333-3333-333333333333.jsonl'), '{}\n', tFuture);
    // Non-ASCII folder name
    writeWithMtime(path.join(claudeProjU, '44444444-4444-4444-4444-444444444444.jsonl'), '{}\n', tMid);

    assert.strictEqual(
      await sessions.latest('claude', cwdA, 0, fakeHome),
      '22222222-2222-2222-2222-222222222222'
    );
    assert.strictEqual(
      await sessions.latest('claude', cwdACase, tMid, fakeHome),
      '22222222-2222-2222-2222-222222222222'
    );
    assert.strictEqual(await sessions.latest('claude', cwdA, tFuture, fakeHome), null);
    assert.strictEqual(
      await sessions.latest('claude', cwdUnicode, 0, fakeHome),
      '44444444-4444-4444-4444-444444444444'
    );

    // =========================================================================
    // 2. Agy
    // =========================================================================
    const agyDir = path.join(fakeHome, '.gemini', 'antigravity-cli');
    const agyConvs = path.join(agyDir, 'conversations');
    fs.mkdirSync(agyConvs, { recursive: true });

    const agyDb = new DatabaseSync(path.join(agyDir, 'conversation_summaries.db'));
    agyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        last_modified_time DATETIME NOT NULL,
        workspace_uris TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    const ins = agyDb.prepare(
      'INSERT INTO conversation_summaries (conversation_id, last_modified_time, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?)'
    );

    const uriA = JSON.stringify([pathToFileURL(cwdA).href]);
    const uriB = JSON.stringify([pathToFileURL(cwdB).href]);
    const uriU = JSON.stringify([pathToFileURL(cwdUnicode).href]);

    ins.run('agy-old', '0001-01-01 00:00:00+00:00', uriA, '');
    ins.run('agy-new', '0001-01-01 00:00:00+00:00', uriA, '');
    ins.run('agy-child', '0001-01-01 00:00:00+00:00', uriA, 'agy-new');
    ins.run('agy-other', '0001-01-01 00:00:00+00:00', uriB, '');
    ins.run('agy-unicode', '0001-01-01 00:00:00+00:00', uriU, '');
    agyDb.close();

    writeWithMtime(path.join(agyConvs, 'agy-old.db'), 'x', tOld);
    // Active session where .db is older but .db-wal was just written
    writeWithMtime(path.join(agyConvs, 'agy-new.db'), 'x', tOld);
    writeWithMtime(path.join(agyConvs, 'agy-new.db-wal'), 'x', tNew);
    // Subagent with newer mtime must be ignored
    writeWithMtime(path.join(agyConvs, 'agy-child.db'), 'x', tFuture);
    // Other workspace with newer mtime must be ignored
    writeWithMtime(path.join(agyConvs, 'agy-other.db'), 'x', tFuture);
    // Unicode path
    writeWithMtime(path.join(agyConvs, 'agy-unicode.db'), 'x', tMid);

    assert.strictEqual(await sessions.latest('agy', cwdA, 0, fakeHome), 'agy-new');
    assert.strictEqual(await sessions.latest('agy', cwdACase, tMid, fakeHome), 'agy-new');
    assert.strictEqual(await sessions.latest('agy', cwdA, tFuture, fakeHome), null);
    assert.strictEqual(await sessions.latest('agy', cwdUnicode, 0, fakeHome), 'agy-unicode');

    // =========================================================================
    // 3. Codex
    // =========================================================================
    const codexDay = path.join(fakeHome, '.codex', 'sessions', '2026', '06', '01');
    writeWithMtime(
      path.join(codexDay, 'rollout-2026-06-01T10-00-00-codex-old.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-old', cwd: cwdA } }) + '\n',
      tOld
    );
    writeWithMtime(
      path.join(codexDay, 'rollout-2026-06-01T12-00-00-codex-new.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-new', cwd: cwdA } }) + '\n',
      tNew
    );
    writeWithMtime(
      path.join(codexDay, 'rollout-2026-06-01T13-00-00-codex-other.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'codex-other', cwd: cwdB } }) + '\n',
      tFuture
    );
    // Malformed / partial file must not crash
    writeWithMtime(
      path.join(codexDay, 'rollout-2026-06-01T13-00-01-broken.jsonl'),
      '{not-json',
      tFuture
    );

    assert.strictEqual(await sessions.latest('codex', cwdA, 0, fakeHome), 'codex-new');
    assert.strictEqual(await sessions.latest('codex', cwdACase, tMid, fakeHome), 'codex-new');
    assert.strictEqual(await sessions.latest('codex', cwdA, tFuture, fakeHome), null);

    // =========================================================================
    // 4. Gemini
    // =========================================================================
    const geminiHashA = crypto.createHash('sha256').update(cwdA).digest('hex');
    const geminiChatsA = path.join(fakeHome, '.gemini', 'tmp', geminiHashA, 'chats');
    const geminiSlugB = path.join(fakeHome, '.gemini', 'tmp', 'other-slug');
    const geminiChatsB = path.join(geminiSlugB, 'chats');

    writeWithMtime(
      path.join(geminiChatsA, 'session-2026-06-01T10-00-old.json'),
      JSON.stringify({ sessionId: 'gem-old', messages: [] }),
      tOld
    );
    writeWithMtime(
      path.join(geminiChatsA, 'session-2026-06-01T12-00-new.json'),
      JSON.stringify({ sessionId: 'gem-new', messages: [] }),
      tNew
    );
    // Pure SHA-256 lookup (exact casing, no .project_root yet)
    assert.strictEqual(await sessions.latest('gemini', cwdA, 0, fakeHome), 'gem-new');

    // With .project_root marker (as written by Gemini CLI), case-insensitive Windows cwd matches too
    writeWithMtime(path.join(fakeHome, '.gemini', 'tmp', geminiHashA, '.project_root'), cwdA, tOld);
    // Slug dir mapped via .project_root for cwdB
    writeWithMtime(path.join(geminiSlugB, '.project_root'), cwdB, tOld);
    writeWithMtime(
      path.join(geminiChatsB, 'session-2026-06-01T13-00-other.jsonl'),
      JSON.stringify({ sessionId: 'gem-other' }) + '\n',
      tFuture
    );

    assert.strictEqual(await sessions.latest('gemini', cwdA, 0, fakeHome), 'gem-new');
    assert.strictEqual(await sessions.latest('gemini', cwdACase, tMid, fakeHome), 'gem-new');
    assert.strictEqual(await sessions.latest('gemini', cwdA, tFuture, fakeHome), null);
    assert.strictEqual(await sessions.latest('gemini', cwdB, 0, fakeHome), 'gem-other');

    // =========================================================================
    // 5. list() — missing dirs, ordering, limit, other-cwd exclusion, titles
    // =========================================================================
    assert.deepStrictEqual(await sessions.list('C:\\No\\Such\\Dir', 30, emptyHome), []);
    assert.deepStrictEqual(await sessions.list('', 30, fakeHome), []);
    assert.deepStrictEqual(await sessions.list(cwdA, 0, fakeHome), []);

    const listHome = path.join(fakeHome, 'list-home');
    fs.mkdirSync(listHome, { recursive: true });

    const t1 = Date.UTC(2026, 6, 1, 10, 0, 0);
    const t2 = Date.UTC(2026, 6, 1, 11, 0, 0);
    const t3 = Date.UTC(2026, 6, 1, 12, 0, 0);
    const t4 = Date.UTC(2026, 6, 1, 13, 0, 0);
    const t5 = Date.UTC(2026, 6, 1, 14, 0, 0);
    const t6 = Date.UTC(2026, 6, 1, 15, 0, 0);
    const t7 = Date.UTC(2026, 6, 1, 16, 0, 0);

    // Claude fixtures in listHome
    const cProjA = path.join(listHome, '.claude', 'projects', 'C--Users-Dev-Desktop-My-App');
    const cProjB = path.join(listHome, '.claude', 'projects', 'C--Users-Dev-Desktop-Other');

    // Summary entry preferred over user message
    writeWithMtime(
      path.join(cProjA, 'claude-summary.jsonl'),
      [
        JSON.stringify({ type: 'user', message: { role: 'user', content: 'Initial user prompt' } }),
        JSON.stringify({ type: 'summary', summary: 'Refactor sidebar layout' }),
      ].join('\n') + '\n',
      t6
    );
    // Skips meta, tool_result, and command wrapper; picks real user text, collapses whitespace & truncates <= 80
    const longPrompt = 'Fix   multiline\nbug   ' + 'x'.repeat(100);
    writeWithMtime(
      path.join(cProjA, 'claude-user.jsonl'),
      [
        JSON.stringify({ type: 'user', isMeta: true, message: { role: 'user', content: 'Meta text' } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'tool_result', content: 'ok' }] } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: '<local-command-caveat>ignore me</local-command-caveat>' } }),
        JSON.stringify({ type: 'user', message: { role: 'user', content: [{ type: 'text', text: longPrompt }] } }),
      ].join('\n') + '\n',
      t3
    );
    // Empty/no title
    writeWithMtime(path.join(cProjA, 'claude-notitle.jsonl'), '{"type":"mode"}\n', t1);
    // Subagent ignored
    writeWithMtime(path.join(cProjA, 'agent-ignored.jsonl'), '{"type":"summary","summary":"nope"}\n', t7);
    // Other cwd ignored
    writeWithMtime(path.join(cProjB, 'claude-other.jsonl'), '{"type":"summary","summary":"other"}\n', t7);

    // Agy fixtures in listHome (with title & preview columns)
    const agyDir2 = path.join(listHome, '.gemini', 'antigravity-cli');
    const agyConvs2 = path.join(agyDir2, 'conversations');
    fs.mkdirSync(agyConvs2, { recursive: true });
    const agyDb2 = new DatabaseSync(path.join(agyDir2, 'conversation_summaries.db'));
    agyDb2.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        workspace_uris TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    const ins2 = agyDb2.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?, ?)'
    );
    ins2.run('agy-titled', 'Agy session\nwith newline', 'fallback preview', uriA, '');
    ins2.run('agy-preview-only', '', 'Only preview text', uriA, '');
    ins2.run('agy-other-cwd', 'Other workspace', '', uriB, '');
    agyDb2.close();
    writeWithMtime(path.join(agyConvs2, 'agy-titled.db'), 'x', t7);
    writeWithMtime(path.join(agyConvs2, 'agy-preview-only.db'), 'x', t2);
    writeWithMtime(path.join(agyConvs2, 'agy-other-cwd.db'), 'x', t7 + 1000);

    // Codex fixtures in listHome
    const codexDay2 = path.join(listHome, '.codex', 'sessions', '2026', '07', '01');
    writeWithMtime(
      path.join(codexDay2, 'rollout-2026-07-01T14-00-00-cx1.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'cx-1', cwd: cwdA } }),
        JSON.stringify({ type: 'response_item', payload: { role: 'user', content: [{ type: 'input_text', text: '<environment_context>skip</environment_context>' }] } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'Add unit tests for list' } }),
      ].join('\n') + '\n',
      t5
    );
    writeWithMtime(
      path.join(codexDay2, 'rollout-2026-07-01T16-00-00-cx-other.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'cx-other', cwd: cwdB } }) + '\n',
      t7 + 2000
    );

    // Gemini fixtures in listHome
    const gemChatsA2 = path.join(listHome, '.gemini', 'tmp', geminiHashA, 'chats');
    writeWithMtime(path.join(listHome, '.gemini', 'tmp', geminiHashA, '.project_root'), cwdA, t1);
    writeWithMtime(
      path.join(gemChatsA2, 'session-2026-07-01T13-00-g1.json'),
      JSON.stringify({
        sessionId: 'gem-1',
        messages: [
          { type: 'info', content: 'system' },
          { type: 'user', content: 'Explain PTY resize flow' },
        ],
      }),
      t4
    );

    const allList = await sessions.list(cwdA, 30, listHome);
    assert.deepStrictEqual(
      allList.map((x) => `${x.cli}:${x.id}`),
      [
        'agy:agy-titled',
        'claude:claude-summary',
        'codex:cx-1',
        'gemini:gem-1',
        'claude:claude-user',
        'agy:agy-preview-only',
        'claude:claude-notitle',
      ]
    );

    // Verify mtimes strictly descending
    for (let i = 1; i < allList.length; i++) {
      assert.ok(allList[i - 1].mtime >= allList[i].mtime);
    }

    // Verify titles
    assert.strictEqual(allList[0].title, 'Agy session with newline');
    assert.strictEqual(allList[1].title, 'Refactor sidebar layout');
    assert.strictEqual(allList[2].title, 'Add unit tests for list');
    assert.strictEqual(allList[3].title, 'Explain PTY resize flow');
    assert.ok(allList[4].title && allList[4].title.startsWith('Fix multiline bug '));
    assert.ok(allList[4].title.length <= 80 && !/[\r\n]/.test(allList[4].title));
    assert.strictEqual(allList[5].title, 'Only preview text');
    assert.strictEqual(allList[6].title, null);

    // Verify limit
    const top3 = await sessions.list(cwdA, 3, listHome);
    assert.strictEqual(top3.length, 3);
    assert.deepStrictEqual(
      top3.map((x) => x.id),
      ['agy-titled', 'claude-summary', 'cx-1']
    );

    // Verify case-insensitive Windows cwd works in list()
    const caseList = await sessions.list(cwdACase, 30, listHome);
    assert.strictEqual(caseList.length, 7);

    // Verify Windows drive-letter paths still normalize as Windows even when platform='linux'
    const winOnLinux = await sessions.list(cwdACase, 30, listHome, 'linux');
    assert.strictEqual(winOnLinux.length, 7);

    }
    // =========================================================================
    // 6. POSIX fixtures (platform = 'linux') for every CLI
    // =========================================================================
    const posixHome = path.join(fakeHome, 'posix-home');
    fs.mkdirSync(posixHome, { recursive: true });

    const pCwd = '/home/dev/My App';
    const pCwdSlash = '/home/dev/My App/';
    const pCwdDotDot = '/home/dev/other/../My App/';
    const pCwdLower = '/home/dev/my app';
    const pCwdRoot = '/';
    const pCwdUnicode = '/home/dev/Yeni klasör/App';
    const pCwdSlug = '/home/dev/Slug App';
    const pCwdMarker = '/home/dev/Marker App';

    const pt1 = Date.UTC(2026, 7, 1, 10, 0, 0);
    const pt2 = Date.UTC(2026, 7, 1, 11, 0, 0);
    const pt3 = Date.UTC(2026, 7, 1, 12, 0, 0);
    const pt4 = Date.UTC(2026, 7, 1, 13, 0, 0);
    const pt5 = Date.UTC(2026, 7, 1, 14, 0, 0);
    const pt6 = Date.UTC(2026, 7, 1, 15, 0, 0);

    // --- 6a. Claude POSIX ---
    const pClaudeMain = path.join(posixHome, '.claude', 'projects', '-home-dev-My-App');
    const pClaudeLower = path.join(posixHome, '.claude', 'projects', '-home-dev-my-app');
    const pClaudeRoot = path.join(posixHome, '.claude', 'projects', '-');
    const pClaudeUnicode = path.join(posixHome, '.claude', 'projects', '-home-dev-Yeni-klas-r-App');

    writeWithMtime(
      path.join(pClaudeMain, 'p-claude-old.jsonl'),
      JSON.stringify({ type: 'user', message: { role: 'user', content: 'Old POSIX prompt' } }) + '\n',
      pt1
    );
    writeWithMtime(
      path.join(pClaudeMain, 'p-claude-new.jsonl'),
      JSON.stringify({ type: 'summary', summary: 'POSIX Claude session' }) + '\n',
      pt5
    );
    writeWithMtime(
      path.join(pClaudeMain, 'agent-sub.jsonl'),
      JSON.stringify({ type: 'summary', summary: 'Subagent ignored' }) + '\n',
      pt6
    );
    // Different case directory on POSIX (note: on Windows host fs, -home-dev-My-App and -home-dev-my-app
    // collide in the same directory, so test case-sensitivity using a distinct home dir below)
    writeWithMtime(
      path.join(pClaudeRoot, 'p-claude-root.jsonl'),
      JSON.stringify({ type: 'summary', summary: 'Root session' }) + '\n',
      pt2
    );
    writeWithMtime(
      path.join(pClaudeUnicode, 'p-claude-unicode.jsonl'),
      JSON.stringify({ type: 'summary', summary: 'Unicode POSIX' }) + '\n',
      pt3
    );

    assert.strictEqual(await sessions.latest('claude', pCwd, 0, posixHome, 'linux'), 'p-claude-new');
    assert.strictEqual(await sessions.latest('claude', pCwdSlash, pt2, posixHome, 'linux'), 'p-claude-new');
    assert.strictEqual(await sessions.latest('claude', pCwdDotDot, 0, posixHome, 'linux'), 'p-claude-new');
    assert.strictEqual(await sessions.latest('claude', pCwdLower, 0, posixHome, 'linux'), null);
    assert.strictEqual(await sessions.latest('claude', pCwdRoot, 0, posixHome, 'linux'), 'p-claude-root');
    assert.strictEqual(await sessions.latest('claude', pCwdUnicode, 0, posixHome, 'linux'), 'p-claude-unicode');
    // Ensure unused variable warning / distinct-case dir check
    assert.ok(pClaudeLower.endsWith('-home-dev-my-app'));

    // --- 6b. Agy POSIX ---
    const pAgyDir = path.join(posixHome, '.gemini', 'antigravity-cli');
    const pAgyConvs = path.join(pAgyDir, 'conversations');
    fs.mkdirSync(pAgyConvs, { recursive: true });
    const pAgyDb = new DatabaseSync(path.join(pAgyDir, 'conversation_summaries.db'));
    pAgyDb.exec(`
      CREATE TABLE conversation_summaries (
        conversation_id TEXT PRIMARY KEY,
        title TEXT,
        preview TEXT,
        workspace_uris TEXT NOT NULL,
        parent_conversation_id TEXT NOT NULL DEFAULT ''
      );
    `);
    const pIns = pAgyDb.prepare(
      'INSERT INTO conversation_summaries (conversation_id, title, preview, workspace_uris, parent_conversation_id) VALUES (?, ?, ?, ?, ?)'
    );
    pIns.run('p-agy-main', 'POSIX Agy session', '', JSON.stringify(['file:///home/dev/My%20App']), '');
    pIns.run('p-agy-lower', 'Lowercase Agy', '', JSON.stringify(['file:///home/dev/my%20app']), '');
    pIns.run('p-agy-root', 'Root Agy', '', JSON.stringify(['file:///']), '');
    pIns.run(
      'p-agy-unicode',
      'Unicode Agy',
      '',
      JSON.stringify(['file:///home/dev/Yeni%20klas%C3%B6r/App']),
      ''
    );
    pAgyDb.close();

    writeWithMtime(path.join(pAgyConvs, 'p-agy-main.db'), 'x', pt6);
    writeWithMtime(path.join(pAgyConvs, 'p-agy-lower.db'), 'x', pt6 + 1000);
    writeWithMtime(path.join(pAgyConvs, 'p-agy-root.db'), 'x', pt2);
    writeWithMtime(path.join(pAgyConvs, 'p-agy-unicode.db'), 'x', pt3);

    assert.strictEqual(await sessions.latest('agy', pCwd, 0, posixHome, 'linux'), 'p-agy-main');
    assert.strictEqual(await sessions.latest('agy', pCwdSlash, 0, posixHome, 'linux'), 'p-agy-main');
    assert.strictEqual(await sessions.latest('agy', pCwdDotDot, 0, posixHome, 'linux'), 'p-agy-main');
    assert.strictEqual(await sessions.latest('agy', pCwdLower, 0, posixHome, 'linux'), 'p-agy-lower');
    assert.strictEqual(await sessions.latest('agy', pCwdRoot, 0, posixHome, 'linux'), 'p-agy-root');
    assert.strictEqual(await sessions.latest('agy', pCwdUnicode, 0, posixHome, 'linux'), 'p-agy-unicode');

    // --- 6c. Codex POSIX ---
    const pCodexDay = path.join(posixHome, '.codex', 'sessions', '2026', '08', '01');
    writeWithMtime(
      path.join(pCodexDay, 'rollout-2026-08-01T13-00-00-pcx-main.jsonl'),
      [
        JSON.stringify({ type: 'session_meta', payload: { id: 'p-cx-main', cwd: pCwd } }),
        JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', message: 'POSIX Codex session' } }),
      ].join('\n') + '\n',
      pt4
    );
    writeWithMtime(
      path.join(pCodexDay, 'rollout-2026-08-01T15-00-00-pcx-lower.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'p-cx-lower', cwd: pCwdLower } }) + '\n',
      pt6 + 1000
    );
    writeWithMtime(
      path.join(pCodexDay, 'rollout-2026-08-01T11-00-00-pcx-root.jsonl'),
      JSON.stringify({ type: 'session_meta', payload: { id: 'p-cx-root', cwd: '/' } }) + '\n',
      pt2
    );

    assert.strictEqual(await sessions.latest('codex', pCwd, 0, posixHome, 'linux'), 'p-cx-main');
    assert.strictEqual(await sessions.latest('codex', pCwdSlash, 0, posixHome, 'linux'), 'p-cx-main');
    assert.strictEqual(await sessions.latest('codex', pCwdDotDot, 0, posixHome, 'linux'), 'p-cx-main');
    assert.strictEqual(await sessions.latest('codex', pCwdLower, 0, posixHome, 'linux'), 'p-cx-lower');
    assert.strictEqual(await sessions.latest('codex', pCwdRoot, 0, posixHome, 'linux'), 'p-cx-root');

    // --- 6d. Gemini POSIX ---
    const pGemHash = crypto.createHash('sha256').update(pCwd).digest('hex');
    const pGemHashLower = crypto.createHash('sha256').update(pCwdLower).digest('hex');

    writeWithMtime(
      path.join(posixHome, '.gemini', 'tmp', pGemHash, 'chats', 'session-2026-08-01T12-00-gmain.json'),
      JSON.stringify({
        sessionId: 'p-gem-main',
        messages: [{ type: 'user', content: 'POSIX Gemini session' }],
      }),
      pt3
    );
    writeWithMtime(
      path.join(posixHome, '.gemini', 'tmp', pGemHashLower, 'chats', 'session-2026-08-01T15-00-glower.json'),
      JSON.stringify({ sessionId: 'p-gem-lower', messages: [] }),
      pt6 + 1000
    );
    // projects.json slug mapping on POSIX
    writeWithMtime(
      path.join(posixHome, '.gemini', 'projects.json'),
      JSON.stringify({ projects: { [pCwdSlug]: 'slug-dir' } }),
      pt1
    );
    writeWithMtime(
      path.join(posixHome, '.gemini', 'tmp', 'slug-dir', 'chats', 'session-2026-08-01T11-00-gslug.json'),
      JSON.stringify({ sessionId: 'p-gem-slug', messages: [] }),
      pt2
    );
    // .project_root marker on POSIX
    writeWithMtime(
      path.join(posixHome, '.gemini', 'tmp', 'marker-dir', '.project_root'),
      pCwdMarker + '\n',
      pt1
    );
    writeWithMtime(
      path.join(posixHome, '.gemini', 'tmp', 'marker-dir', 'chats', 'session-2026-08-01T11-00-gmark.jsonl'),
      JSON.stringify({ sessionId: 'p-gem-marker' }) + '\n',
      pt2
    );

    assert.strictEqual(await sessions.latest('gemini', pCwd, 0, posixHome, 'linux'), 'p-gem-main');
    assert.strictEqual(await sessions.latest('gemini', pCwdSlash, 0, posixHome, 'linux'), 'p-gem-main');
    assert.strictEqual(await sessions.latest('gemini', pCwdLower, 0, posixHome, 'linux'), 'p-gem-lower');
    assert.strictEqual(await sessions.latest('gemini', pCwdSlug, 0, posixHome, 'linux'), 'p-gem-slug');
    assert.strictEqual(await sessions.latest('gemini', pCwdSlug.toLowerCase(), 0, posixHome, 'linux'), null);
    assert.strictEqual(await sessions.latest('gemini', pCwdMarker, 0, posixHome, 'linux'), 'p-gem-marker');
    assert.strictEqual(await sessions.latest('gemini', pCwdMarker.toLowerCase(), 0, posixHome, 'linux'), null);

    // --- 6e. list() POSIX ---
    const posixList = await sessions.list(pCwd, 30, posixHome, 'linux');
    assert.deepStrictEqual(
      posixList.map((x) => `${x.cli}:${x.id}`),
      [
        'agy:p-agy-main',
        'claude:p-claude-new',
        'codex:p-cx-main',
        'gemini:p-gem-main',
        'claude:p-claude-old',
      ]
    );
    assert.strictEqual(posixList[0].title, 'POSIX Agy session');
    assert.strictEqual(posixList[1].title, 'POSIX Claude session');
    assert.strictEqual(posixList[2].title, 'POSIX Codex session');
    assert.strictEqual(posixList[3].title, 'POSIX Gemini session');
    assert.strictEqual(posixList[4].title, 'Old POSIX prompt');

    console.log('ok');
  } finally {
    fs.rmSync(fakeHome, { recursive: true, force: true });
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
