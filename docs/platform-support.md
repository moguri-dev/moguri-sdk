# Platform support

Two different questions decide whether Moguri works on a machine, and they
have different answers:

1. **Client imports.** Can this machine load the SDK and talk to a Moguri
   service that already runs somewhere?
2. **Local runtime.** Can this machine run the service itself: own sessions,
   supervise commands and terminals, keep credentials and recover after a
   restart?

A portable import is not a qualified runtime. This page keeps the two apart
([moguri-sdk#15](https://github.com/moguri-dev/moguri-sdk/issues/15) R4,
decision [D08](architecture/decisions.md#d08-platforms)).

## Client imports

| Import | Where it loads | What it needs |
| --- | --- | --- |
| `@moguri-dev/sdk` | Any modern JavaScript runtime, browsers and phone web views included | No Node API. It needs a reachable service: the loopback API, or the phone gateway from another device. |
| `@moguri-dev/sdk/react` | Same as above, with React | Same. |
| `@moguri-dev/sdk/node` | Node.js 26 on macOS, Linux and Windows x64 | Finds, starts and stops the local service, so it is only useful where the Local runtime below is supported. |
| `@moguri-dev/sdk/mcp` | Node.js 26 on macOS, Linux and Windows x64 | A local service to connect to. |
| `@moguri-dev/sdk/remote-bridge`, `moguri-worker` | Node.js 26 on macOS and Linux | Runs on an SSH host as the Remote worker. It refuses other platforms, Windows included. |
| `@moguri-dev/sdk/testing` | Node.js 26 on macOS, Linux and Windows x64 | Unstable; for client repositories' own suites. |
| `@moguri-dev/sdk/sandbox-distribution` | macOS on Apple silicon | Assembles the Sandbox distribution. |

npm refuses to install the package on any other operating system (`os` in
`package.json`), also for the browser-safe entry.

## Local runtime

| Capability | macOS (Apple silicon) | Linux | Windows (x64) | Anything else |
| --- | --- | --- | --- | --- |
| Local sessions: agent turns, file edits, commands | Supported | Supported | Supported with Git for Windows. Without it Local is not ready and says what to install. | Not ready. The capability says so and nothing runs locally. |
| Shell for commands | `/bin/sh` | `/bin/sh` | Bash from Git for Windows. Never PowerShell, `cmd.exe` or WSL. | n/a |
| Stopping a command | Its process group | Its process group, plus descendants that left the group (see below) | Its Job Object: the whole tree, detached descendants included | n/a |
| User and agent terminals | Supported | Supported | Supported through ConPTY | n/a |
| Restart recovery | Supported | Supported | Supported | n/a |
| Credentials and the data key | Keychain | Secret Service keyring over D-Bus. No keyring, no start. | Credential Manager | n/a |
| Private state location | `~/Library/Application Support/Moguri` | `$XDG_STATE_HOME/moguri`, or `~/.local/state/moguri` | `%LOCALAPPDATA%\Moguri` | n/a |
| Remote env (SSH) | Supported | Supported | As the client, with the OpenSSH client of Windows. A Windows computer cannot be the Remote host. | n/a |
| Phone gateway behind Tailscale Serve | Supported | Supported | Not checked against a real tailnet | n/a |
| Keep awake while agents work | `caffeinate` | `systemd-inhibit` idle lock, when logind is there | System power request | Unsupported, with the reason |
| Sandbox env (SendBox) | Supported | Unsupported, with the reason. Never falls back to Local. | Unsupported, with the reason. Never falls back to Local. | Unsupported |
| Virtual disks | `hdiutil` disk images | Unsupported, with the reason | Unsupported, with the reason | Unsupported |
| Stainless browser | Supported | Unsupported, with the reason | Unsupported, with the reason | Unsupported |
| App updates | Packaged app only | Packaged app only: an AppImage the user can write updates itself, any other package gets the exact command ([below](#app-updates-on-linux)) | Unsupported, with the reason | Unsupported |
| Speech and transcription runtimes | Supported | Not qualified | Unsupported, with the reason | Unsupported |

"Unsupported, with the reason" means the status the SDK returns carries a
sentence a client can show, and the matching command is refused with the same
sentence. Nothing throws on a missing macOS tool and nothing pretends to work.

### What "supported on Linux" was checked against

The Linux column is backed by checks that run on a real Linux host, not by
import or type checks:

- The whole `npm test` suite runs on `ubuntu-latest` in CI without the
  macOS-only skips it used to carry. The tests that stay macOS-only name
  their reason.
- The `Linux Local runtime` CI job packs the SDK, installs it into a separate
  consumer project and drives the installed service with a scripted model:
  an edit, a command that waits for approval, a stopped turn that leaves no
  descendant process, a terminal, a paired phone, a service restart that
  resumes the same session, and a refused start when there is no keyring. It
  runs in a D-Bus session with a real, unlocked GNOME Keyring, and takes a
  real logind idle lock. A skipped check fails that job.

Not verified: a real desktop login (GNOME Keyring or KWallet unlocked by the
display manager), distributions other than Debian 12 and Ubuntu, and the
speech runtimes.

## Linux prerequisites

- Node.js 26 (`.node-version` pins the exact release), Git and `rg`.
- A build toolchain for the native modules npm compiles when no prebuilt
  binary matches (`python3`, `make`, a C++ compiler).
- **A Secret Service keyring on the session D-Bus**: GNOME Keyring, KWallet
  with its Secret Service interface, or KeePassXC. Moguri stores its data key
  and every credential there and has no plain-text fallback.
- `systemd-inhibit` (systemd-logind) if agents should keep the computer awake.
- OpenSSH for the Remote env, and the Tailscale client for the phone gateway.

### The keyring is required

Only a runtime embedded with `createRuntime({ secrets: "memory" })` runs
without a keyring, and its state cannot be opened again
([standalone apps](standalone.md#connect-to-a-service-or-embed-one)).

The service reads its data key from the keyring before it opens any state, so
it does not start without one. The client that tried to start it gets the
reason, for example:

```
Moguri service exited with code 1 before becoming ready: Moguri could not use
a Secret Service keyring on this Linux host (...). ... Nothing was stored in
plain text.
```

On a desktop, sign in normally so the keyring is unlocked. On a headless
machine, in a container or over SSH there is no session bus and no keyring.
Start one, unlock it, and run Moguri inside it:

```sh
dbus-run-session -- sh -c '
  gnome-keyring-daemon --unlock --components=secrets
  exec your-moguri-client
'
```

`gnome-keyring-daemon --unlock` reads the keyring password from standard
input until end of input. Type it and press Ctrl-D, or pipe it from wherever
you already keep secrets; do not put it on a command line. The keyring file
lives in `~/.local/share/keyrings`, so the same password unlocks the same
data key next time.

Clients start the service with a minimal environment. On Linux it also gets
`DBUS_SESSION_BUS_ADDRESS`, `XDG_RUNTIME_DIR` and `XDG_STATE_HOME` from the
client, plus `APPIMAGE` and `APPDIR`, which tell it how the app was installed. It gets nothing else from the session, and it removes the
two AppImage values before it runs any command.

### State and configuration

- Private state: `$XDG_STATE_HOME/moguri` when that variable is an absolute
  path, otherwise `~/.local/state/moguri`. The relocation locator sits beside
  it in `moguri-location`. `MOGURI_STATE_DIR` and `MOGURI_LOCATION_DIR` still
  override both.
- Settings and the main instructions file stay in `~/.moguri` on every
  platform (D102), and worktrees in `~/.moguri/worktrees` (D99).
- The owner and mode rules are the same as on macOS: state folders and files
  must belong to the user and be closed to group and others, and a file that
  is not is refused rather than repaired.

### Starting the service

macOS does not use launchd for the service, and Linux does not use systemd:
the first client starts it and it keeps running after that client exits. There
is no unit to start it at login. A systemd user unit that runs the service
inside the graphical session would be the equivalent; it is not shipped or
tested.

The desktop app ships for Linux as a `.deb` and an AppImage. A service that
runs from either finds the bundled phone client and the "ask Moguri" reference
by itself. A service from an npm install has neither: a client that wants them
sets `MOGURI_PHONE_CLIENT_DIR` and `MOGURI_REFERENCE_DIR` before it starts the
service.

### App updates on Linux

The service checks the same public releases on the same schedule and setting as
on macOS. What happens next depends on how the running app was installed,
which `UpdateStatus.package` reports:

| Installed as | What Moguri does |
| --- | --- |
| AppImage whose file and folder the user can write | Downloads and verifies the new AppImage, then replaces the file and restarts after the user confirms |
| AppImage the user cannot write | Downloads and verifies it, then shows the `sudo install` command that replaces it |
| `.deb` | Downloads and verifies it, then shows the `sudo apt install` command for that file |
| Anything else, such as an unpacked folder | Downloads nothing and links to the release |

An AppImage that Homebrew installed is updated like any other.

Moguri never runs `sudo` or `pkexec` for the user. The command is in
`UpdateStatus.manual`, already quoted for a shell.

A download counts as verified only when all of this holds:

1. The release comes from the pinned repository and is newer than the running
   version.
2. The size and SHA-512 match that architecture's manifest.
3. A [GitHub artifact attestation](https://docs.github.com/en/actions/concepts/security/artifact-attestations)
   for these exact bytes and this file name was signed by the
   `linux-package.yml` workflow of `moguri-dev/moguri`, on a GitHub-hosted
   runner, from `main` or the version's tag. It is a keyless Sigstore
   signature, so there is no key to keep or lose. The keys that check it come
   from Sigstore's own update repository, `tuf-repo-cdn.sigstore.dev`. When
   that host cannot be reached, the update is refused, not trusted.
4. The package itself says it is Moguri, with that version and processor.

macOS updates check 1, 2 and 4. They have no attestation check yet.

An AppImage is replaced with one atomic rename, so its path always holds a
complete app. The old file stays in a private folder beside it until the new
version's service has started. If the new version exits with an error before
that, the old one goes back and reopens, and automatic checks skip that
version. The old version does not go back when the new one already migrated the
state database, because the old one could no longer read it. The status then
names the file that was kept.

### Stopping commands

A command runs in its own process group, and stopping it stops the group. A
process that moved to another session (`setsid`, `nohup`, a double fork) is
outside the group. On Linux the supervisor marks each command's environment
and, when a command is stopped or times out, also stops every process of the
user that still carries the mark. A process that replaced its whole
environment is not found, so a stopped command still reports that containment
is not proven. A command that finishes on its own is handled as on macOS:
only what is left in its group is stopped.

### Worker memory limits

The document, structured data and app automation workers report their own peak
memory, and a result over the limit is refused. On Linux they read `VmHWM`
from `/proc/self/status`, because the usual `ru_maxrss` counter also carries
the service's memory into every worker it starts. A worker that cannot read
its own value is refused with that reason.

### Keep awake

Moguri holds a logind idle lock (`systemd-inhibit --what=idle`) while agents
work. logind grants that lock to any user, with or without a local session.
It does not ask for a sleep lock, because polkit refuses those outside an
active local session. What this does not cover: a desktop that runs its own
idle timer may still suspend, and closing a laptop lid still suspends. When
`systemd-inhibit` is missing or logind refuses, the power status says so and
nothing is kept awake.

### Phone gateway on a Linux host

The gateway is the same loopback listener as on macOS, and the phone reaches
it through Tailscale Serve with the command the gateway status shows:

```sh
tailscale serve --bg --https=443 http://127.0.0.1:<port>
```

On Linux, `tailscaled` accepts Serve changes from root or from its operator
user. If the command is refused, run it with `sudo`, or make your user the
operator once with `sudo tailscale set --operator=$USER`
([Tailscale CLI](https://tailscale.com/kb/1080/cli)). Moguri never runs
Tailscale itself. Pairing, device tokens and the allowlist of Tailscale
logins work the same on both hosts.

## Known gaps on Linux

- No Sandbox env, virtual disks or Stainless.
- Only an AppImage updates itself. A `.deb` and a read-only
  AppImage need the user to run a command
  ([above](#app-updates-on-linux)), and there is no apt repository.
- The desktop app ships as a `.deb` and an AppImage. An npm install of the
  SDK or TUI has no bundled phone client or reference (see above).
- No start at login for the service. `moguri-serve` can run under a supervisor ([headless host](headless-host.md)).
- Keep awake is an idle lock only.
- One user per host. Scratch folders live in `/tmp/moguri`, which belongs to
  the first user whose service creates it, so another user's tools are refused
  with `EACCES`. macOS has a temporary folder per user.
- App automation of an Electron app is not qualified: it opens a window and
  needs a display server. Browser automation with a headless Chromium is
  tested.
- Moguri recognizes a tracked folder, a worktree or a chat's Home by its path
  and inode number. Linux file systems can give a deleted folder's inode
  number to the next folder created, so a folder that is deleted and
  re-created at the same path right away can pass for the original. APFS does
  not reuse inode numbers.
- The script guard knows `sudo`, the common package managers and
  `systemctl enable`; it does not know every distribution's tools.
- Model readiness knows where Ollama, llama.cpp and DS4 are installed on macOS
  only. It does not look in Linux install locations.
- Not verified on a real desktop session, on x64 outside CI, or on
  distributions other than Debian 12 and Ubuntu.

## Windows

### What "supported on Windows" was checked against

- The whole `npm test` suite runs on `windows-latest` (Windows Server 2025,
  x64) in CI. A test that cannot apply names its reason with `notOnWindows()`.
- `tests/windows-host.test.ts` checks the real system calls: access lists, Job
  Objects, named pipes, Credential Manager, power requests, long paths and the
  OpenSSH client.
- The `Windows Local runtime` CI job packs the SDK, installs it into a separate
  consumer and drives the installed service with a scripted model: an edit, a
  command that waits for approval, a stopped turn that leaves no descendant, a
  terminal, a restart that resumes the session, and a stored credential. A
  skipped check fails that job.

Not verified: a real Windows 11 desktop, Windows on Arm (Local reports not
ready there), a Remote session from Windows to a real Mac or Linux host, and
the phone gateway behind a real tailnet.

### Windows prerequisites

- Windows 11 or Windows Server 2025, x64, and Node.js 26.
- [Git for Windows](https://git-scm.com/downloads/win). Agents run their
  commands in its Bash. Moguri finds it through its registry entry, the `git`
  on `PATH` or the usual folders. It never uses the `bash.exe` in `System32`,
  which starts WSL.
- `rg` (ripgrep) on `PATH`.
- For Remote, the OpenSSH Client, an optional feature that Windows normally
  has installed.

Nothing needs a compiler: every native module ships a prebuilt binary for
Windows x64.

### Private state on Windows

State lives in `%LOCALAPPDATA%\Moguri`. The rule is the same as elsewhere,
expressed as an access list instead of mode bits: the owner must be the
current user, SYSTEM or Administrators, and nobody else may have access. A
folder or file that lets another account in is refused, not repaired. Symbolic
links and junctions are refused where symbolic links are.

### Commands and process trees on Windows

Every command, script, terminal, agent and worker starts inside a Job Object
that ends everything in it when it is stopped, and also when the service
itself dies. Detaching, `nohup` or losing the parent does not leave the job.

- Windows has no gentle stop signal. Stopping a command ends it at once, so a
  program cannot clean up first.
- The process joins its job right after it starts. What it managed to start in
  that short time is found by its parent and joins too.
- A program that asks a Windows service, Task Scheduler or WMI to start
  something is not the parent of that process, so it is not stopped.
- Batch files (`.cmd`, `.bat`) run only with arguments that `cmd.exe` cannot
  interpret; others are refused. An npm-installed `claude.cmd` or `codex.cmd`
  is affected. Install the native program instead.
- The script guard ignores case and `.exe`, `.cmd` and `.bat` endings. It knows
  Windows' script hosts, `winget`, `choco`, `scoop`, `msiexec`, `runas`,
  `schtasks`, `sc`, `reg` and `setx`; it does not know every installer.

### Paths on Windows

Projects must be on a local disk with a drive letter. Network shares (`\\server\share`),
mapped network drives and device paths are refused. Paths are compared without
regard to case or slash direction, may be longer than 260 characters, and may
not use names Windows reserves (`CON`, `NUL`, `file.txt:stream`).

Git for Windows usually turns `core.autocrlf` on. Moguri keeps that setting,
so an untouched file does not look edited, and it reviews and commits the bytes
`git add` would store. Candidate and compound workflows compare exact bytes: a
file whose line endings on disk differ from what Git checks out is refused with
a conflict until it is checked out again.

### Known gaps on Windows

- No Sandbox env, virtual disks, Stainless, in-app updates or speech.
- Credential Manager limits one entry to 2,560 bytes. Longer secrets, such as
  sign-in tokens, are split over several entries with a checksum.
- Keep awake stops idle sleep. Closing the lid still suspends.
- Client apps built with Electron must leave `koffi` and `node-pty` outside
  their `asar` archive, because Windows loads their binaries from disk.
