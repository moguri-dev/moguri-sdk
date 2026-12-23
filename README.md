# Moguri SDK

[![License: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE.md)
![Platform: macOS arm64 | Linux | Windows x64](https://img.shields.io/badge/platform-macOS%20arm64%20%7C%20Linux%20%7C%20Windows%20x64-lightgrey.svg)
![Status: beta](https://img.shields.io/badge/status-beta-yellow.svg)

`@moguri-dev/sdk` is the shared foundation of [Moguri](https://github.com/moguri-dev),
a model-agnostic AI harness for engineering work. It contains the typed SDK,
the local control-plane service that owns every session, and the service's
model, tool, MCP, terminal, document and SSH workers. The Moguri desktop app
and terminal UI are clients of this package.

> [!NOTE]
> This is a **beta** for macOS on Apple silicon (Node.js 26). The local
> runtime also runs on Linux, with a Secret Service keyring, and on Windows
> x64, with Git for Windows, both without the macOS-only features; see [platform support](docs/platform-support.md). The
> source, releases and package are public. GitHub Packages still needs a token to
> install any npm package, and nothing is on npmjs yet.

## Quick start

Run a small agent with no account, key or source checkout. You need Node.js
26.4 or newer and Git, on macOS, Linux or Windows (in Git Bash).

```sh
mkdir my-agent && cd my-agent
VERSION=$(node --input-type=module -e "console.log((await fetch('https://github.com/moguri-dev/moguri-sdk/releases/latest', { method: 'HEAD' })).url.split('/v').pop())")
npm install --save-exact "https://github.com/moguri-dev/moguri-sdk/releases/download/v$VERSION/moguri-dev-sdk-$VERSION.tgz"  # install line
cp -R node_modules/@moguri-dev/sdk/examples/starter/. .
node starter.mts --demo
```

The second line looks up the newest release; write a version by hand to pin
one. The demo streams a scripted model's reply, shows the diff of a file write
and asks before applying it (`y`, Enter), then starts a slow turn that Ctrl+C
cancels. [`examples/starter`](examples/starter/README.md) explains the code and
how to point it at a real model, and
[Build your own app on the SDK](docs/standalone.md) is the contract for
third-party apps.

## Install

The quick start installs the release tarball from GitHub, which needs no token:
it carries `@moguri-dev/decision`, the one dependency that is not on npmjs.
Each release also lists the tarball's SHA-512 in `SHA512SUMS`. Only the line
marked `# install line` changes once the package is on the npm registry.

The same package is on the GitHub Packages npm registry, which always needs a
classic token with `read:packages`:

```sh
echo "@moguri-dev:registry=https://npm.pkg.github.com" >> .npmrc
npm install --save-exact @moguri-dev/sdk@0.32.0
```

Put the token in your user `~/.npmrc` (`//npm.pkg.github.com/:_authToken=...`)
or `NODE_AUTH_TOKEN`, never in a committed file.

## Use

```ts
import { MoguriSdk } from "@moguri-dev/sdk";            // browser-safe client
import { connectMoguri, createRuntime } from "@moguri-dev/sdk/node";
import { useMoguri } from "@moguri-dev/sdk/react";       // optional React bindings
import { createGatewayMcpServer } from "@moguri-dev/sdk/mcp";
```

SSH hosts run the versioned worker bridge with the `moguri-worker` command
(`moguri-worker --stdio`). The [SDK reference](docs/sdk.md) documents every
API.

## Documentation

- [Build your own app on the SDK](docs/standalone.md) and the [starter](examples/starter/README.md)
- [SDK reference](docs/sdk.md)
- [Platform support](docs/platform-support.md): which hosts can import the client and which can run the local runtime
- [Architecture](docs/architecture/overview.md) and [decisions](docs/architecture/decisions.md)
- [Development](docs/development.md) and [releasing](docs/releasing.md)
- [Third-party components](docs/third-party.md)

## Contributing, security and license

See [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md) and the
[Code of Conduct](CODE_OF_CONDUCT.md). Moguri's own code is MIT licensed
([LICENSE.md](LICENSE.md)); bundled third-party code keeps its own licenses,
listed in `dist/THIRD_PARTY_NOTICES.md`.
