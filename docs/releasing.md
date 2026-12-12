# Releasing the SDK

`@moguri-dev/sdk` is published to the GitHub Packages npm registry
(`https://npm.pkg.github.com`) and as a GitHub release with the packed tarball
and its SHA-512. The repository, its releases and the package are public; a
public package cannot be made private again.

## Versions

- [SemVer 2.0.0](https://semver.org/spec/v2.0.0.html). Prerelease versions
  (for example `0.32.0-alpha.1`) publish under the npm dist-tag `alpha` and as
  a GitHub prerelease; stable versions use `latest`.
- The SDK, the desktop app and the terminal UI version independently.
  `PROTOCOL_VERSION` is their compatibility contract: any service API or
  durable schema change bumps it, because clients reuse a healthy service only
  when protocols match.

## Steps

Every merge to `main` ships a release
([D85](architecture/decisions.md#d85-every-merge-ships-a-stable-release)):

1. [`auto-release.yml`](../.github/workflows/auto-release.yml) runs
   [`scripts/auto-release.mjs`](../scripts/auto-release.mjs) on each push to
   `main`. If the merge changed `package.json`'s version (an explicit bump, or
   a `release: X.Y.Z` PR), it tags that commit as it is. Otherwise it opens a
   `release: X.Y.Z` PR that bumps the patch version, squash-merges it and tags
   the merge commit. A prerelease's patch step releases it as stable (for
   example `0.32.0-alpha.13` would become `0.32.0`).
2. Tags and merges made with the workflow token never trigger other
   workflows, so the script dispatches
   [`release.yml`](../.github/workflows/release.yml) for the tag. Tags you
   push yourself still trigger it directly.
3. `release.yml` checks the tag against `package.json`, reruns
   `check:prices`, the audit, typecheck and build on macOS, verifies the packed
   tarball in an external consumer, publishes it to GitHub Packages with the
   matching dist-tag (`latest` for stable versions) and creates the GitHub
   release with the tarball and `SHA512SUMS`. It does not rerun the full
   suite: that runs on every branch push before merging, and macOS Actions
   minutes are scarce. The shared runner only reports the product latency
   budgets ([#1](https://github.com/moguri-dev/moguri-sdk/issues/1)).

Releases are serialized and never cancelled, so quick merges ship one patch
each, in order. The workflow needs **Allow GitHub Actions to create and
approve pull requests** (repository Settings > Actions > General) and a `main`
ruleset that requires no approving reviews.

### Minor, major or exact versions

Cut those by hand with [`scripts/release.mjs`](../scripts/release.mjs):

```sh
node scripts/release.mjs --dry-run minor
node scripts/release.mjs minor            # or major, patch, or an exact 0.33.0
```

It bumps the version in a fresh worktree of `origin/main` (your checkout is
untouched), runs `npm ci`, `npm audit --audit-level=moderate`,
`npm run check:prices`, `npm run typecheck`, `npm run build`, `npm test` and
`npm run verify:sdk`, then opens and merges the `release: X.Y.Z` PR with your
GitHub login. Auto release tags it, and the script waits for `release.yml` to
publish. It refuses a version that is not greater than `main`'s or already
tagged.

### Build identity

The build stamps `SDK_BUILD` (`@moguri-dev/sdk`, exact version, full commit)
from `package.json` and `git rev-parse HEAD`, or `MOGURI_BUILD_COMMIT` when
set. Clients show it in About and `/about`.

When Actions cannot run, a maintainer may publish the same tag locally with
`npm publish --tag <dist-tag>` from a clean checkout of the tag after the
checks above, then upload the tarball and its SHA-512 to the release. The
token must be a classic token with `write:packages`. If the tag workflow runs
later, it re-verifies the tag and leaves an existing package version and
release unchanged.

## Consumers

The desktop release bundles the Sandbox distribution. On hosted runners it
builds the worker image on a linux/arm64 job with this package's
`scripts/prepare-worker-image.mjs --build --builder docker --archive
worker.oci.tar --receipt image.json` (from the installed package, with docker
buildx on the `docker-container` driver), passes the archive, receipt and the
receipt's `digest` to the macOS job, and there calls

```js
import { prepareSandboxDistribution } from "@moguri-dev/sdk/sandbox-distribution";
const { root, distribution } = await prepareSandboxDistribution({
  prebuiltImage: { archive: "worker.oci.tar", receipt: "image.json", digest: process.env.WORKER_DIGEST },
});
```

The digest must come from the build job's output, not from the archive. The
image must be built from the same SDK version. See
[D93](architecture/decisions.md#d93-worker-image-on-github-hosted-runners).

Clients pin the exact version and keep lockfile `sha512` integrity. Their
project `.npmrc` maps `@moguri-dev` to `https://npm.pkg.github.com`; the token
stays in the user `~/.npmrc` or `NODE_AUTH_TOKEN`. GitHub Packages requires a
token even for public packages, so public installs will need npmjs.
