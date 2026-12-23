#!/usr/bin/env node
import { readFile, writeFile } from 'node:fs/promises'
import { compareSemver, parseSemver, PINNED_ARCHIVES, PINNED_DONSETCH_VERSION, versionString } from '../dist/version.js'

const repo = 'dondai44423/donsetch'
const requested = process.argv[2]?.trim()
function stable(tag) {
  const version = parseSemver(tag)
  if (!version || version.prerelease.length || tag.replace(/^v/i, '') !== versionString(version)) {
    throw new Error('Expected a stable DonSeTch release tag')
  }
  return versionString(version)
}

const endpoint = requested ? `tags/v${stable(requested)}` : 'latest'
const response = await fetch(`https://api.github.com/repos/${repo}/releases/${endpoint}`, {
  headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'donsetch-dsh-pin-bumper' },
  signal: AbortSignal.timeout(30_000),
})
if (!response.ok) throw new Error(`GitHub release lookup failed: HTTP ${response.status}`)
const release = await response.json()
const version = stable(release.tag_name)
if (
  release.draft ||
  release.prerelease ||
  release.tag_name !== 'v' + version ||
  (requested && version !== stable(requested))
)
  throw new Error('Not the requested published release')

const current = PINNED_DONSETCH_VERSION
if (compareSemver(version, current) < 0) {
  console.log(`ignoring older release ${version}, pinned to ${current}`)
  process.exit(0)
}

// A release dispatch can arrive before all assets are ready. Never commit
// a version alone, and never silently rotate a published archive's digest.
const platforms = Object.keys(PINNED_ARCHIVES)
const hashes = {}
for (const platform of platforms) {
  const name = `donsetch-${platform}.tar.gz`
  const asset = release.assets.find((a) => a.name === name)
  if (
    asset?.state !== 'uploaded' ||
    typeof asset.digest !== 'string' ||
    !/^sha256:[a-f0-9]{64}$/.test(asset.digest) ||
    !release.assets.some((a) => a.name === name + '.sha256' && a.state === 'uploaded')
  ) {
    throw new Error(`Missing digest, release asset or sidecar: ${name}`)
  }
  hashes[platform] = asset.digest.slice(7)
  if (current === version && hashes[platform] !== PINNED_ARCHIVES[platform]) {
    throw new Error(`Published digest changed: ${name}`)
  }
}
if (current === version) {
  console.log(`already at ${version}, verified ${platforms.length} archive digests`)
  process.exit(0)
}

const sourcePath = new URL('../src/version.ts', import.meta.url)
let source = await readFile(sourcePath, 'utf8')
function replace(expected, next) {
  if (!source.includes(expected)) throw new Error('Source and compiled pin disagree. Rebuild before updating.')
  source = source.replace(expected, next)
}
replace(`PINNED_DONSETCH_VERSION = '${current}'`, `PINNED_DONSETCH_VERSION = '${version}'`)
for (const platform of platforms) replace(PINNED_ARCHIVES[platform], hashes[platform])
await writeFile(sourcePath, source)
console.log(`updated DonSeTch pin ${current} -> ${version}`)
