/**
 * muse.test.js
 * Muse Code (Meta) in the agent UI: registry entry, terminal interception, Portuguese modes and,
 * when `muse` is installed, a real ACP session with the offline "echo" provider (no login, no credits).
 */
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const AgentStore = require('../../scripts/agents/agent-store');
const { AgentGateway } = require('../../scripts/agents/gateway');
const { AGENTS } = require('../../scripts/agents/registry');
const { classify } = require('../../scripts/agents/launch-client');
const { translateCapabilities } = require('../../scripts/agents/i18n');
const { which, searchDirs } = require('../../scripts/agents/detect');

const MUSE = which('muse', searchDirs(process.env, os.homedir()));

test('muse is registered for the agent UI over native ACP', () => {
    assert.equal(AGENTS.muse.command, 'muse');
    assert.deepEqual(AGENTS.muse.args, ['acp']);
    assert.equal(AGENTS.muse.uiName, 'Muse Code UI');
    assert.equal(!!AGENTS.muse.terminalOnly, false);
});

test('muse: only a bare start (or one prompt) is offered to the UI', () => {
    assert.deepEqual(classify('muse', []), { intercept: true, prompt: null });
    assert.deepEqual(classify('muse', ['arrume o bug']), { intercept: true, prompt: 'arrume o bug' });
    for (const args of [['login'], ['exec', 'x'], ['acp'], ['usage'], ['resume', '--last'], ['--version']]) {
        assert.equal(classify('muse', args).intercept, false, args.join(' '));
    }
});

test('muse permission modes show in Portuguese', () => {
    const caps = translateCapabilities({
        modeList: [
            { id: 'allowAll', name: 'Allow all', description: 'Run every action without asking for approval' },
            { id: 'denyUnmatched', name: 'Deny unmatched actions', description: 'Refuse any action no permission rule covers' },
        ],
    });
    assert.deepEqual(caps.modeList.map(m => [m.id, m.name]), [['allowAll', 'Permitir tudo'], ['denyUnmatched', 'Negar fora das regras']]);
    assert.match(caps.modeList[0].description, /sem pedir aprovação/);
});

test('muse real ACP session (echo provider): modes, streamed text, clean end', { skip: !MUSE && 'muse not installed', timeout: 60000 }, async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'mt-muse-'));
    const gateway = new AgentGateway({
        store: new AgentStore(':memory:'),
        agents: { muse: { ...AGENTS.muse, command: MUSE, args: ['acp', '--provider', 'echo', '--no-session-log'] } },
        validate: true,
    });
    t.after(async () => { await gateway.shutdown(); fs.rmSync(cwd, { recursive: true, force: true }); });
    const session = await gateway.startSession({ agent: 'muse', cwd });
    assert.ok(session.capabilities.modeList.some(m => m.id === 'allowAll'));
    await gateway.setMode(session.id, 'allowAll');
    assert.equal(await gateway.prompt(session.id, 'oi muse'), 'end_turn');
    const events = gateway.events(session.id);
    const text = events.filter(e => e.type === 'message.assistant.delta').map(e => e.data.text).join('');
    assert.ok(text.length > 0, 'no streamed text');
    assert.ok(events.some(e => e.type === 'message.assistant.done'));
});
