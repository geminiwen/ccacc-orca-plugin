// runProcess against a child that ignores SIGTERM.
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { assert, test } from 'orca/testing'
import { pidAlive } from '../src/lock.ts'
import { runProcess } from '../src/run.ts'
import { stubbornScript } from './support.ts'

test('a timed-out child gets SIGTERM, then SIGKILL, and the run ends only once it has exited', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'ccacc-run-test-'))
  const { path, marker } = stubbornScript(dir)
  let pid = 0
  const started = Date.now()
  const result = await runProcess(path, [], { timeoutMs: 1000, killGraceMs: 500, onSpawn: (p) => (pid = p) })
  const elapsed = Date.now() - started
  assert.ok(elapsed >= 1400, `resolved after ${elapsed} ms, before the grace period ended`)
  assert.equal(pidAlive(pid), false)
  assert.match(result.failure ?? '', /没有结束，已被停止/)
  assert.match(readFileSync(marker, 'utf8'), /term/)
})

test('a child that exits on SIGTERM ends the run without waiting for the grace period', async () => {
  const started = Date.now()
  const result = await runProcess('/bin/sleep', ['30'], { timeoutMs: 200, killGraceMs: 10_000 })
  assert.ok(Date.now() - started < 5_000)
  assert.match(result.failure ?? '', /已被停止/)
})
