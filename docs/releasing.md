# Releasing the SDK

`@moguri-dev/sdk` is published to the GitHub Packages npm registry
(`https://npm.pkg.github.com`) and as a GitHub release with the packed tarball
and its SHA-512. After the [first publish to npmjs](#first-publish-to-npmjs),
each release also goes to the public npm registry. The repository, its releases
and the package are public; a public package cannot be made private again.

## Versions

- [SemVer 2.0.0](https://semver.org/spec/v2.0.0.html). Prerelease versions
  (for example `0.32.0-alpha.1`) publish under the npm dist-tag `alpha` and as
  a GitHub prerelease; stable versions use `latest`.
- The SDK, the desktop app and the terminal UI version independently.
  `PROTOCOL_VERSION` is their compatibility contract: any service API or
  durable schema change bumps it, because clients reuse a healthy service only
  when protocols match.

## Update PRs for Claude models

[Dependabot](../.github/dependabot.yml) opens PRs for `@anthropic-ai/claude-agent-sdk`
and `@earendil-works/pi-ai` (the Anthropic catalogue) and nothing else. Before
merging one, add prices for its new models in the same PR and update the version
in `docs/third-party.md`. Merging ships a release like any other merge.

## Steps

Every merge to `main` ships a release
([D85](architecture/decisions.md#d85-every-merge-ships-a-stable-release)),
except one that only changes Markdown (`*.md`). That one runs no workflow and
bumps no version; the packaged docs pick it up in the next release.

1. [`auto-release.yml`](../.github/workflows/auto-release.yml) runs
   [`scripts/auto-release.mjs`](../scripts/auto-release.mjs) on each other
   push to `main`. If the merge changed `package.json`'s version (an explicit
   bump, or a `release: X.Y.Z` PR), it tags that commit as it is. Otherwise it opens a
   `release: X.Y.Z` PR that bumps the patch version, squash-merges it and tags
   the merge commit. A prerelease's patch step releases it as stable (for
   example `0.32.0-alpha.13` would become `0.32.0`).
2. Tags and merges made with the workflow token never trigger other
   workflows, so the script dispatches
   [`release.yml`](../.github/workflows/release.yml) for the tag. Tags you
   push yourself still trigger it directly.
3. `release.yml` checks the tag against `package.json`, reruns
   `check:prices`, the audit, typecheck and build on Ubuntu, verifies the packed
   tarball in an external consumer, publishes it to GitHub Packages with the
   matching dist-tag (`latest` for stable versions) and creates the GitHub
   release with the tarball and `SHA512SUMS`. Last, it publishes the same
   tarball to npmjs. It runs on Ubuntu because publishing needs no Mac and
   hosted macOS runners are scarce. It does not rerun the full suite or the
   macOS-only packed-consumer checks: those run on every branch push before
   merging. The shared runner only reports the product latency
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

### First publish to npmjs

The owner approved publishing to npmjs on 2026-12-22 (D85). npm lets a workflow
publish without a stored token
([trusted publishing](https://docs.npmjs.com/trusted-publishers)), but only for
a package that already exists. The owner did this once, for 0.35.2 on
2026-12-23. `release.yml` skips npmjs with a warning while the package is
missing there. To repeat it:

1. On [npmjs.com](https://www.npmjs.com), turn on two-factor authentication and
   create the free organization `moguri-dev` ("Unlimited public packages").
2. Publish the newest release by hand. This makes the package public for good:

   ```sh
   npm install -g npm@latest
   npm login --registry=https://registry.npmjs.org
   cd "$(mktemp -d)"
   gh release download --repo moguri-dev/moguri-sdk --pattern '*.tgz' --pattern SHA512SUMS
   shasum -a 512 -c SHA512SUMS
   npm publish ./moguri-dev-sdk-*.tgz --access public --@moguri-dev:registry=https://registry.npmjs.org
   ```

3. Let `release.yml`, and nothing else, publish from now on:

   ```sh
   npm trust github @moguri-dev/sdk --repo moguri-dev/moguri-sdk --file release.yml --allow-publish --registry=https://registry.npmjs.org
   ```

   The first automatic publish must succeed within two days, or npm drops the
   setting and this step has to be repeated. Any merge to `main` releases.
4. After that publish, open the package's settings on npmjs.com and choose
   "Require two-factor authentication and disallow tokens".

The package carries `@moguri-dev/decision`, so that one does not have to be on
npmjs. If only the npmjs step of a release fails, rerun `release.yml` for the
tag: published versions are skipped.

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
token even for public packages; npmjs does not.
