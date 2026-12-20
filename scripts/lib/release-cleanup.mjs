/**
 * Decide which published `market-*` releases can be deleted.
 *
 * A release is protected when the current market-artifacts.json still points
 * at it. Protected releases are never deleted, even if they are old. Among
 * unreferenced releases the newest `keepRecent` are kept as a rollback window,
 * and anything younger than `minAgeDays` is kept as a grace period.
 */

export function protectedTagsFromArtifacts(sidecar) {
  const tags = new Set()
  for (const artifact of sidecar?.artifacts ?? []) {
    for (const variant of artifact.variants ?? []) {
      if (typeof variant.release === 'string' && variant.release !== '' && variant.release !== 'none') tags.add(variant.release)
    }
    if (typeof artifact.detail?.release === 'string' && artifact.detail.release !== '' && artifact.detail.release !== 'none') tags.add(artifact.detail.release)
  }
  return tags
}

function timestamp(release) {
  const value = Date.parse(release.publishedAt ?? release.createdAt ?? '')
  return Number.isNaN(value) ? 0 : value
}

export function planReleaseCleanup(releases, options = {}) {
  const { protectedTags = [], keepRecent: keepRecentCount = 5, minAgeDays = 30, now = Date.now() } = options
  const protectedSet = protectedTags instanceof Set ? protectedTags : new Set(protectedTags)
  const candidates = releases
    .filter(release => !release.isDraft && typeof release.tagName === 'string' && release.tagName.startsWith('market-'))
    .sort((a, b) => timestamp(b) - timestamp(a))

  const keepProtected = []
  const keepRecent = []
  const keepYoung = []
  const remove = []
  let recent = 0
  for (const release of candidates) {
    if (protectedSet.has(release.tagName)) keepProtected.push(release.tagName)
    else if (recent < keepRecentCount) { recent += 1; keepRecent.push(release.tagName) }
    else if (now - timestamp(release) < minAgeDays * 24 * 60 * 60 * 1000) keepYoung.push(release.tagName)
    else remove.push(release)
  }
  return { remove, keepProtected, keepRecent, keepYoung }
}
