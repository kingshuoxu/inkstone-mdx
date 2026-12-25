#!/usr/bin/env bash
set -euo pipefail
REPO="$GITHUB_REPOSITORY"
SHA="$GITHUB_SHA"
[[ "$GITHUB_EVENT_NAME" == push && "$GITHUB_REF" == refs/heads/main ]]
test "$(git rev-parse HEAD)" = "$SHA"
test "$(gh api "repos/$REPO/commits/$SHA" --jq .commit.verification.verified)" = true

VERSION=$(node -p "require('./package.json').version")
[[ "$VERSION" =~ ^(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$ ]]
TAG="v$VERSION"
export VERSION TAG
test -s "docs/releases/$TAG.md"
LATEST=$(gh api "repos/$REPO/releases/latest" --jq .tag_name)
python3 - "$LATEST" <<'PY'
import json, os, pathlib, sys

version = os.environ['VERSION']
lock = json.loads(pathlib.Path('package-lock.json').read_text())
if lock['version'] != version or lock['packages']['']['version'] != version:
    sys.exit('package-lock.json does not match the release version')
if tuple(map(int, version.split('.'))) <= tuple(map(int, sys.argv[1].removeprefix('v').split('.'))):
    sys.exit('Release version must be newer than the latest stable release')
PY

# A feature branch can have a successful push run for the same commit.
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
for attempt in $(seq 1 120); do
  gh api "repos/$REPO/actions/runs?head_sha=$SHA&branch=main&event=push&per_page=100" > "$work/runs.json"
  state=$(python3 - "$work/runs.json" <<'PY'
import json, os, sys

runs = json.load(open(sys.argv[1]))['workflow_runs']
status = 'success'
for name, workflow in [('Verify', 'ci.yml'), ('Desktop', 'desktop.yml')]:
    latest = max((r for r in runs if r['name'] == name
                  and r['path'] == '.github/workflows/' + workflow
                  and r['head_sha'] == os.environ['GITHUB_SHA']
                  and r['head_branch'] == 'main' and r['event'] == 'push'),
                 key=lambda r: r['id'], default=None)
    if not latest or latest['status'] != 'completed':
        status = 'wait'
    elif latest['conclusion'] != 'success':
        sys.exit(f'{name} failed on the release commit')
print(status)
PY
)
  if [ "$state" = success ]; then break; fi
  sleep 15
done
test "$state" = success

# Match the supported installer names and size limits in desktop/updates.mjs.
python3 - "$work/assets" <<'PY'
import hashlib, json, os, pathlib, shutil, sys

root = pathlib.Path('release-artifacts')
out = pathlib.Path(sys.argv[1])
out.mkdir()
version = os.environ['VERSION']
expected = {
    f'Inkstone-MDX-{version}-linux-x86_64.AppImage',
    f'Inkstone-MDX-{version}-linux-amd64.deb',
    f'Inkstone-MDX-{version}-win-x64.exe',
    *[f'Inkstone-MDX-{version}-mac-{arch}.{ext}' for arch in ('arm64', 'x64') for ext in ('dmg', 'zip')],
}
files = [p for p in root.rglob('*') if p.is_file() and p.suffix in {'.AppImage', '.deb', '.exe', '.dmg', '.zip'}]
if len(files) != len(expected) or {p.name for p in files} != expected:
    sys.exit(f'Unexpected release assets: {files}')
records = []
for p in sorted(files, key=lambda p: p.name):
    size = p.stat().st_size
    if p.is_symlink() or not 1024**2 <= size <= 512 * 1024**2:
        sys.exit(f'Invalid installer: {p} ({size} bytes)')
    dest = out / p.name
    shutil.copyfile(p, dest)
    with dest.open('rb') as f:
        digest = hashlib.file_digest(f, 'sha256').hexdigest()
    records.append({'name': p.name, 'bytes': size, 'sha256': digest})
manifest = {'version': version, 'tag': os.environ['TAG'], 'commit': os.environ['GITHUB_SHA'],
            'release_workflow_run': os.environ['GITHUB_RUN_ID'], 'unsigned': True,
            'macos_notarized': False, 'assets': records}
(out / 'BUILD-MANIFEST.json').write_text(json.dumps(manifest, indent=2) + '\n')
PY
(cd "$work/assets" && sha256sum BUILD-MANIFEST.json Inkstone-MDX-* > SHA256SUMS.txt)

if gh api "repos/$REPO/git/ref/tags/$TAG" --silent; then
  test "$(gh api "repos/$REPO/commits/$TAG" --jq .sha)" = "$SHA"
else
  gh api --method POST "repos/$REPO/git/refs" -f ref="refs/tags/$TAG" -f sha="$SHA"
fi
if existing=$(gh release view "$TAG" --repo "$REPO" --json isDraft --jq .isDraft); then
  test "$existing" = true
else
  gh release create "$TAG" --repo "$REPO" --verify-tag --draft --title "Inkstone MDX $TAG" --notes-file "docs/releases/$TAG.md"
fi
gh release upload "$TAG" "$work/assets/"* --repo "$REPO" --clobber

# Drafts are visible to the authenticated publisher by ID, before /releases/latest changes.
api_url=$(gh release view "$TAG" --repo "$REPO" --json apiUrl --jq .apiUrl)
gh api "$api_url" > "$work/draft.json"
python3 - "$work" <<'PY'
import hashlib, json, os, pathlib, sys

work = pathlib.Path(sys.argv[1])
release = json.loads((work / 'draft.json').read_text())
if release['draft'] is not True or release['tag_name'] != os.environ['TAG']:
    sys.exit('Expected a draft for the release tag')
files = {p.name: p for p in (work / 'assets').iterdir()}
assets = release['assets']
if len(assets) != len(files) or {a['name'] for a in assets} != files.keys():
    sys.exit('Draft assets do not match the local release')
for asset in assets:
    path = files[asset['name']]
    with path.open('rb') as f:
        digest = 'sha256:' + hashlib.file_digest(f, 'sha256').hexdigest()
    if (asset['state'] != 'uploaded' or asset['size'] != path.stat().st_size
            or asset.get('digest') != digest):
        sys.exit(f'GitHub asset metadata mismatch: {path.name}')
PY

# Compare against the local checksums, including the checksum file itself.
gh release download "$TAG" --repo "$REPO" --dir "$work/download"
cmp "$work/assets/SHA256SUMS.txt" "$work/download/SHA256SUMS.txt"
(cd "$work/download" && sha256sum --check "$work/assets/SHA256SUMS.txt")
test "$(find "$work/download" -maxdepth 1 -type f | wc -l)" -eq 9
test "$(gh api "repos/$REPO/commits/$TAG" --jq .sha)" = "$SHA"
gh release edit "$TAG" --repo "$REPO" --draft=false --prerelease=false --latest
gh release view "$TAG" --repo "$REPO" --json url,isDraft,isPrerelease,assets
