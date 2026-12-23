/**
 * Old binary pruning: keep the newest N versions plus the running one,
 * never touch a pending install, a non-canonical directory name or a
 * directory without an executable.
 */
import { test, before } from 'node:test'
import assert from 'node:assert/strict'
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

let binaryApi

before(async () => {
  delete process.env.DONSETCH_BIN
  binaryApi = await import('../dist/binary.js')
})

function makeCache() {
  const root = mkdtempSync(join(tmpdir(), 'donsetch-dsh-prune-'))
  process.env.DONSETCH_DSH_CACHE_DIR = root
  const binName = binaryApi.PLATFORM.key === 'win32-x64' ? 'donsetch.exe' : 'donsetch'
  function install(version, { pending = false, executable = true } = {}) {
    const dir = join(root, 'bin', version)
    mkdirSync(dir, { recursive: true })
    if (executable) {
      writeFileSync(join(dir, binName), '#!/bin/sh\necho fake\n')
      if (process.platform !== 'win32') chmodSync(join(dir, binName), 0o755)
    }
    if (pending) writeFileSync(join(dir, '.pending'), '')
    return dir
  }
  return {
    root,
    bin: join(root, 'bin'),
    install,
    cleanup() {
      delete process.env.DONSETCH_DSH_CACHE_DIR
      rmSync(root, { recursive: true, force: true })
    },
  }
}

test('prunes old versions, keeps the newest two, the protected one, pending and non-installs', () => {
  const cache = makeCache()
  try {
    for (const v of ['5.7.11', '5.7.12', '5.7.13', '5.7.14', '5.7.15', '5.7.16', '5.7.17']) cache.install(v)
    cache.install('5.7.10', { pending: true })
    cache.install('5.7.9', { executable: false })
    mkdirSync(join(cache.bin, 'junk'), { recursive: true })
    mkdirSync(join(cache.bin, 'v5.7.8'), { recursive: true })

    const removed = binaryApi.pruneOldVersions(2, ['5.7.12'])

    assert.deepEqual(removed.sort(), ['5.7.11', '5.7.13', '5.7.14', '5.7.15'])
    for (const kept of ['5.7.17', '5.7.16', '5.7.12', '5.7.10', '5.7.9', 'junk', 'v5.7.8']) {
      assert.ok(existsSync(join(cache.bin, kept)), `${kept} must stay`)
    }
    for (const gone of removed) assert.ok(!existsSync(join(cache.bin, gone)), `${gone} must be gone`)
  } finally {
    cache.cleanup()
  }
})

test('is idempotent and returns an empty list when nothing is left to prune', () => {
  const cache = makeCache()
  try {
    cache.install('5.7.17')
    cache.install('5.7.16')
    assert.deepEqual(binaryApi.pruneOldVersions(2, ['5.7.17']), [])
    assert.ok(existsSync(join(cache.bin, '5.7.17')))
    assert.ok(existsSync(join(cache.bin, '5.7.16')))
  } finally {
    cache.cleanup()
  }
})

test('keep=1 leaves only the newest accepted version', () => {
  const cache = makeCache()
  try {
    cache.install('5.7.15')
    cache.install('5.7.16')
    cache.install('5.7.17')
    assert.deepEqual(binaryApi.pruneOldVersions(1, ['5.7.17']).sort(), ['5.7.15', '5.7.16'])
    assert.ok(existsSync(join(cache.bin, '5.7.17')))
  } finally {
    cache.cleanup()
  }
})
