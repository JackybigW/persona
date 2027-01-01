import assert from 'node:assert/strict'
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { tmpdir } from 'node:os'
import { test } from 'node:test'
import { startFakeNode, until } from '../../runtime-sdk/testing/fake-node.js'
import { createGrokRuntime } from '../lib/runtime.js'
import { readHead, splitHead } from '../lib/supervision.js'
import { createMcpProxy } from '../lib/mcp.js'

const posix = { skip: process.platform === 'win32' }
const refused = (e) => e.code === 'assistant_supervision_runtime'
async function fixture(t, fault) {
  const home = await mkdtemp(join(tmpdir(), 'grok-guard-'))
  const cwd = join(home, '.persona', 'assistant')
  const grokHome = join(home, '.grok')
  const bin = join(home, 'grok.mjs')
  await mkdir(cwd, { recursive: true })
  await mkdir(grokHome)
  await writeFile(join(cwd, 'AGENTS.md'), 'shared')
  await writeFile(join(grokHome, 'calls'), '')
  await copyFile(new URL('./fake-policy-worker.mjs', import.meta.url), bin)
  await chmod(bin, 0o700)
  const enable = (name) => writeFile(join(grokHome, name), '')
  if (fault) await enable(fault)
  const f = { home, cwd, grokHome, enable }
  f.restart = async () => {
    await f.runtime?.stop()
    f.node = await startFakeNode(t, { features: ['assistant_pids'] })
    f.runtime = createGrokRuntime({ home, grokHome, bin, socketPath: f.node.path })
    await f.runtime.start()
    await f.node.ready
  }
  t.after(async () => { await f.runtime?.stop(); await rm(home, { recursive: true, force: true }) })
  await f.restart()
  f.start = async (text, params) => (await f.node.peer.call('session.start', { cwd, assistant: true, supervision_instructions: text, ...params })).session.session_id
  f.send = (id, text, policy) => f.node.peer.call('session.send', { session_id: id, text, supervision_instructions: policy })
  f.dir = (id) => join(grokHome, 'sessions', encodeURIComponent(cwd), id.slice('grok-chat-'.length))
  f.calls = async () => (await readFile(join(grokHome, 'calls'), 'utf8')).trim().split('\n').filter(Boolean).map(JSON.parse)
  return f
}

for (const fault of ['wrong-build', 'wrong-acp', 'ignore']) {
  test('failed verification keeps ordinary chat available: ' + fault, posix, async (t) => {
    const f = await fixture(t, fault)
    assert.equal(f.node.hello.caps.supervision_policy, undefined)
    await assert.rejects(f.start('policy', { prompt: 'never' }), refused)
    const id = await f.start('')
    await assert.rejects(f.send(id, 'never', 'policy'), refused)
    await f.send(id, 'ordinary')
    await f.runtime.sessions.get(id).tail
    assert.deepEqual((await f.calls()).map((c) => c.prompt[0].text), ['ordinary'])
  })
}

test('isolated assistants, busy rejection, rollback, restart, explicit demotion and close', posix, async (t) => {
  const f = await fixture(t)
  assert.equal(f.node.hello.caps.supervision_policy, true)
  assert.equal(f.node.hello.caps.supervision_policy_rotates, undefined)
  const a = await f.start('POLICY_A')
  const b = await f.start('POLICY_B')
  await assert.rejects(f.start('POLICY_C', { cwd: f.home, assistant: false }), refused)
  const agent = await f.start('', { cwd: f.home, assistant: false })
  const pids = f.node.last('runtime.assistant_pids').pids
  assert.ok(pids[a] && pids[b] && pids[a] !== pids[b])
  assert.equal(pids[agent], undefined)
  await f.send(a, 'hold', 'POLICY_A')
  await until('held', async () => (await f.calls()).length === 1)
  for (const policy of ['', 'POLICY_B']) await assert.rejects(f.send(a, 'never', policy), { code: 'busy' })
  await f.node.peer.call('session.interrupt', { session_id: a })
  await assert.rejects(f.send(a, 'never', 'IGNORED_POLICY'), refused)
  assert.equal(splitHead(await readHead(f.dir(a))).text, 'POLICY_A')
  await f.send(a, 'replace', 'POLICY_NEW')
  await f.runtime.sessions.get(a).tail
  assert.equal(splitHead(await readHead(f.dir(a))).text, 'POLICY_NEW')
  assert.equal(splitHead(await readHead(f.dir(b))).text, 'POLICY_B')
  assert.doesNotMatch(await readFile(join(f.dir(a), 'persona-runtime.json'), 'utf8'), /POLICY_/)
  assert.notEqual(f.node.last('runtime.assistant_pids').pids[a], pids[a])
  await f.restart()
  await f.send(a, 'recovered', 'POLICY_NEW')
  await f.runtime.sessions.get(a).tail
  await f.send(a, 'clear', '')
  await f.runtime.sessions.get(a).tail
  assert.equal(await readHead(f.dir(a)), 'Native instructions')
  await f.node.peer.call('session.close', { session_id: b })
  assert.equal(await readHead(f.dir(b)), 'Native instructions')
  assert.equal(f.node.last('runtime.assistant_pids').pids[b], undefined)
  assert.equal(await readFile(join(f.cwd, 'AGENTS.md'), 'utf8'), 'shared')
  assert.deepEqual((await f.calls()).map((c) => c.prompt[0].text), ['hold', 'replace', 'recovered', 'clear'])
})

test('reject invalid policies, mismatched native records and lost metadata before dispatch', posix, async (t) => {
  const f = await fixture(t)
  for (const invalid of [null, false, 'x'.repeat(131073), '<persona-supervision>']) await assert.rejects(f.start(invalid), refused)
  const a = await f.start('POLICY_A')
  await writeFile(join(f.dir(a), 'system_prompt.txt'), 'changed')
  await assert.rejects(f.send(a, 'never', 'POLICY_A'), refused)
  const b = await f.start('POLICY_B')
  await rm(join(f.dir(b), 'persona-runtime.json'))
  await f.restart()
  await assert.rejects(f.send(b, 'never', ''), refused)
  assert.deepEqual(await f.calls(), [])
})

test('a worker version change after startup refuses the policy and never prompts', posix, async (t) => {
  const f = await fixture(t)
  const a = await f.start('POLICY_A')
  await f.enable('wrong-acp')
  await assert.rejects(f.send(a, 'never', 'POLICY_B'), refused)
  await assert.rejects(f.start('POLICY_C'), refused)
  assert.deepEqual(await f.calls(), [])
})

test('MCP registrations use different bearer values per conversation and after retirement', async (t) => {
  const proxy = createMcpProxy({})
  t.after(() => proxy.stop())
  const a = { id: 'a' }
  const [first] = await proxy.forSession(a)
  const [other] = await proxy.forSession({ id: 'b' })
  proxy.release(a)
  const [next] = await proxy.forSession(a)
  assert.notEqual(first.headers[0].value, other.headers[0].value)
  assert.notEqual(first.headers[0].value, next.headers[0].value)
})

test('a worker can answer hooks only for its own chat and a failed final check sends nothing', posix, async (t) => {
  const f = await fixture(t)
  const a = await f.start('POLICY_A')
  const b = await f.start('POLICY_B')
  const first = f.runtime.sessions.get(a)
  const other = f.runtime.sessions.get(b)
  const decision = await first.worker.request('_x.ai/hooks/run', { sessionId: other.raw, toolName: 'read_file' })
  assert.equal(decision.decision, 'deny')
  const tools = f.runtime.runtime.tools
  f.runtime.runtime.tools = async (...args) => {
    const result = await tools(...args)
    await writeFile(join(f.dir(a), 'chat_history.jsonl'), '{}\n')
    return result
  }
  await assert.rejects(f.send(a, 'never', 'POLICY_A'), refused)
  await first.tail
  assert.deepEqual(await f.calls(), [])
  assert.equal(first.items.some((item) => item.text === 'never'), false)
})

test('interrupt during a cold replacement restores the previous policy without delivery', posix, async (t) => {
  const f = await fixture(t)
  const id = await f.start('POLICY_A')
  const state = f.runtime.sessions.get(id)
  const started = Promise.withResolvers()
  const resume = Promise.withResolvers()
  const worker = state.worker
  const stop = worker.stop.bind(worker)
  worker.stop = async () => { started.resolve(); await resume.promise; await stop() }
  const sending = assert.rejects(f.send(id, 'never', 'POLICY_B'), refused)
  await started.promise
  try {
    await assert.rejects(f.send(id, 'concurrent', 'POLICY_A'), { code: 'busy' })
    await f.node.peer.call('session.interrupt', { session_id: id })
  } finally { resume.resolve() }
  await sending
  assert.equal(splitHead(await readHead(f.dir(id))).text, 'POLICY_A')
  assert.deepEqual(await f.calls(), [])
})
