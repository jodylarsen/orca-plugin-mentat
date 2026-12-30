import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, it } from 'node:test'
import { execFileSync } from 'node:child_process'
import { checkRecordInput, ensureMarker, readReviewRecords, recordFileName, removeReviewRecord, writeReviewRecord } from './worktree-review-record'

const HEAD = 'a'.repeat(40)
const input = { worktreePath: '/w/ocuio/review-1', repo: 'ocuio', pr: '362', head: HEAD, outDir: '/home/u/reports/review-1', gitDir: '/repo/.git/worktrees/review-1', marker: 'a1'.repeat(16) }
const tmp = (): string => fs.mkdtempSync(path.join(os.tmpdir(), 'review-records-'))

describe('checkRecordInput', () => {
  it('takes a complete request, with no git folder', () => {
    const { gitDir, marker, ...request } = input
    assert.deepEqual(checkRecordInput(request), request)
    assert.throws(() => checkRecordInput(input), /gitDir/)
    assert.deepEqual(checkRecordInput(input, true), input)
    assert.ok(gitDir && marker)
  })

  it('refuses what is missing, relative, short or extra', () => {
    const { gitDir: _g, marker: _m, ...request } = input
    for (const [bad, why] of [[{ ...request, worktreePath: 'rel' }, /worktreePath/], [{ ...request, head: 'abc' }, /head/], [{ ...request, repo: '' }, /repo/], [{ ...request, pr: '; rm' }, /pr/], [{ ...request, outDir: 'out' }, /outDir/]] as const) assert.throws(() => checkRecordInput(bad), why)
    for (const bad of [null, [], { ...request, extra: 1 }, { ...input, worktreePath: 'rel' }, { ...input, worktreePath: '/a\nb' }, { ...input, head: 'abc' }, { ...input, head: 'A'.repeat(40) }, { ...input, repo: '' }, { ...input, pr: '; rm' }, { ...request, outDir: 'out' }, { ...request, extra: 1 }, { ...input, repo: 5 }]) {
      assert.throws(() => checkRecordInput(bad))
    }
  })
})

describe('review records on disk', () => {
  it('are written whole, owner-only, and read back by path', () => {
    const dir = path.join(tmp(), 'records')
    const file = writeReviewRecord(dir, input, 1_000)
    assert.equal(fs.statSync(file).mode & 0o777, 0o600)
    assert.equal(fs.statSync(dir).mode & 0o077, 0)
    const { records, problems } = readReviewRecords(dir)
    assert.deepEqual(problems, [])
    assert.deepEqual(records.get('/w/ocuio/review-1'), { purpose: 'review', repo: 'ocuio', pr: '362', head: HEAD, outDir: input.outDir, gitDir: input.gitDir, marker: input.marker, recordedAtMs: 1_000 })
  })

  it('replace the record of a worktree that is reviewed again', () => {
    const dir = tmp()
    writeReviewRecord(dir, input, 1_000)
    writeReviewRecord(dir, { ...input, head: 'b'.repeat(40) }, 2_000)
    assert.equal(readReviewRecords(dir).records.get('/w/ocuio/review-1')?.head, 'b'.repeat(40))
    assert.equal(fs.readdirSync(dir).length, 1)
  })

  it('are no records when the folder is missing, and a broken file is a problem, not a record', () => {
    assert.equal(readReviewRecords(path.join(tmp(), 'nothing')).records.size, 0)
    const dir = tmp()
    fs.writeFileSync(path.join(dir, 'x.json'), '{not json')
    const r = readReviewRecords(dir)
    assert.equal(r.records.size, 0)
    assert.equal(r.problems.length, 1)
  })

  it('are not trusted when the file does not fit the path it claims', () => {
    const dir = tmp()
    writeReviewRecord(dir, input, 1_000)
    const file = path.join(dir, recordFileName(input.worktreePath))
    const body = JSON.parse(fs.readFileSync(file, 'utf8'))
    body.worktreePath = '/w/ocuio/another'
    fs.writeFileSync(file, JSON.stringify(body))
    const r = readReviewRecords(dir)
    assert.equal(r.records.size, 0)
    assert.match(r.problems[0], /own file name/)
  })

  it('are refused with a wrong version, purpose or time', () => {
    const dir = tmp()
    writeReviewRecord(dir, input, 1_000)
    const file = path.join(dir, recordFileName(input.worktreePath))
    const good = JSON.parse(fs.readFileSync(file, 'utf8'))
    for (const change of [{ version: 2 }, { purpose: 'work' }, { recordedAtMs: 'now' }, { recordedAtMs: 0 }]) {
      fs.writeFileSync(file, JSON.stringify({ ...good, ...change }))
      assert.equal(readReviewRecords(dir).records.size, 0)
    }
  })

  it('does not leave a temporary file behind when the write fails, so a retry works', () => {
    const dir = tmp()
    const real = fs.renameSync
    ;(fs as any).renameSync = () => {
      throw new Error('EIO')
    }
    try {
      assert.throws(() => writeReviewRecord(dir, input, 1_000), /EIO/)
    } finally {
      ;(fs as any).renameSync = real
    }
    assert.deepEqual(fs.readdirSync(dir), [])
    writeReviewRecord(dir, input, 2_000)
    assert.equal(readReviewRecords(dir).records.size, 1)
  })

  it('refuses a marker that is not 32 hex characters', () => {
    assert.throws(() => checkRecordInput({ ...input, marker: 'xyz' }, true), /marker/)
  })

  it('does not wait for a record that is a pipe, or a marker that is one', () => {
    if (process.platform === 'win32') return
    const dir = tmp()
    writeReviewRecord(dir, input, 1_000)
    execFileSync('mkfifo', [path.join(dir, 'pipe.json')])
    const r = readReviewRecords(dir)
    assert.equal(r.records.size, 1, 'the real record is still read')
    assert.equal(r.problems.length, 1)
    const gitDir = tmp()
    execFileSync('mkfifo', [path.join(gitDir, 'mentat-review-id')])
    assert.throws(() => ensureMarker(gitDir), /not an id of ours/)
  })

  it('never writes into a hard link or a link at the marker, and never reads one', () => {
    const gitDir = tmp()
    const other = path.join(tmp(), 'other.txt')
    fs.writeFileSync(other, 'someone else\n')
    fs.linkSync(other, path.join(gitDir, 'mentat-review-id'))
    assert.throws(() => ensureMarker(gitDir), /not an id of ours/)
    assert.equal(fs.readFileSync(other, 'utf8'), 'someone else\n')
    const gitDir2 = tmp()
    const real = path.join(tmp(), 'id')
    fs.writeFileSync(real, `${'a'.repeat(32)}\n`)
    fs.symlinkSync(real, path.join(gitDir2, 'mentat-review-id'))
    assert.throws(() => ensureMarker(gitDir2), /not an id of ours/)
  })

  it('does not accept a marker that has a second name, even with a valid id', () => {
    const gitDir = tmp()
    const elsewhere = path.join(tmp(), 'id')
    fs.writeFileSync(elsewhere, `${'c'.repeat(32)}\n`)
    fs.linkSync(elsewhere, path.join(gitDir, 'mentat-review-id'))
    assert.throws(() => ensureMarker(gitDir), /not an id of ours/)
    assert.equal(fs.readFileSync(elsewhere, 'utf8'), `${'c'.repeat(32)}\n`)
  })

  it('leaves no half-written marker when the write fails, so the next try works', () => {
    const gitDir = tmp()
    const real = fs.writeFileSync
    ;(fs as any).writeFileSync = (f: string, ...rest: any[]) => {
      if (String(f).includes('mentat-review-id')) {
        ;(real as any)(f, 'x')
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' })
      }
      return (real as any)(f, ...rest)
    }
    try {
      assert.throws(() => ensureMarker(gitDir), /ENOSPC/)
    } finally {
      ;(fs as any).writeFileSync = real
    }
    assert.deepEqual(fs.readdirSync(gitDir), [])
    assert.match(ensureMarker(gitDir), /^[0-9a-f]{32}$/)
  })

  it('keeps the id of a marker that is there, and makes one when there is none', () => {
    const gitDir = tmp()
    const id = ensureMarker(gitDir)
    assert.match(id, /^[0-9a-f]{32}$/)
    assert.equal(ensureMarker(gitDir), id)
  })

  it('can be removed, and a missing one is no error', () => {
    const dir = tmp()
    writeReviewRecord(dir, input, 1_000)
    removeReviewRecord(dir, input.worktreePath)
    removeReviewRecord(dir, input.worktreePath)
    assert.equal(readReviewRecords(dir).records.size, 0)
  })
})
