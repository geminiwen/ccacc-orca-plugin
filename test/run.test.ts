// runProcess against a child that ignores SIGTERM.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { pidAlive } from '../src/lock.ts'
import { runProcess } from '../src/run.ts'
import { stubbornScript } from './support.ts'

test('a timed-out command and its subshells get SIGTERM, then SIGKILL, and the run ends only once it has exited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccacc-run-test-'))
  const { path, marker, subshellPidFile } = stubbornScript(dir)
  let pid = 0
  const started = Date.now()
  const result = await runProcess(path, [], { timeoutMs: 1000, killGraceMs: 500, onSpawn: (p) => (pid = p) })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 1400, `resolved after ${elapsed} ms, before the grace period ended`)
  assert.equal(pidAlive(pid), false)
  const subshell = Number(readFileSync(subshellPidFile, 'utf8').trim())
  // Killed as a group: the subshell is gone too (give the kernel a moment to reap it).
  for (let i = 0; i < 20 && pidAlive(subshell); i++) await new Promise((resolve) => setTimeout(resolve, 25))
  assert.equal(pidAlive(subshell), false)
  assert.match(result.failure ?? '', /没有结束，已被停止/)
  assert.match(readFileSync(marker, 'utf8'), /term/)
})

test('with no timeout a command is never stopped', async () => {
  const started = Date.now()
  const result = await runProcess('/bin/sh', ['-c', 'sleep 1.2; echo done'], { timeoutMs: null, killGraceMs: 10 })
  assert.ok(Date.now() - started >= 1100)
  assert.equal(result.failure, undefined)
  assert.equal(result.code, 0)
  assert.equal(result.stdout.trim(), 'done')
})

test('a child that exits on SIGTERM ends the run without waiting for the grace period', async () => {
  const started = Date.now()
  const result = await runProcess('/bin/sleep', ['30'], { timeoutMs: 200, killGraceMs: 10_000 })
  assert.ok(Date.now() - started < 5_000)
  assert.match(result.failure ?? '', /已被停止/)
})
