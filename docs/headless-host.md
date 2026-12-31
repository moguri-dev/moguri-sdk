# Moguri on another computer

Run Moguri on a computer that stays on, and work with it from your laptop beside
your local chats. Work there continues while the laptop sleeps.

## 1. Start the host

On a Mac or Linux computer with the `moguri` command:

```sh
moguri serve --pair
```

With only the SDK package, use `npx moguri-serve --pair`. It listens on
`127.0.0.1:47841` and prints a code that works once, for five minutes. If Moguri
already runs there, turn it on in Settings or with `/hosts access on` instead.

`moguri serve` stops the service on Ctrl-C or SIGTERM only when it started it. Run
it under systemd or another supervisor to start it with the computer. On Linux it
needs an unlocked keyring; see
[Linux prerequisites](platform-support.md#linux-prerequisites).

## 2. Make it reachable

With Tailscale on both computers, run on the host:

```sh
tailscale serve --bg --https=8446 http://127.0.0.1:47841
```

Its address is then `https://<computer>.<tailnet>.ts.net:8446`. Moguri never runs
this command. Do not use Tailscale Funnel: it would put the host on the internet.

Without Tailscale, keep an SSH tunnel open and use `http://127.0.0.1:4000`:

```sh
ssh -N -L 4000:127.0.0.1:47841 you@server
```

Plain HTTP to any other address is refused, because the network could read the
credential.

## 3. Pair

On the laptop, add the address and code in the app, or run:

```
/hosts add https://server.example.ts.net:8446 ABCD-2345 Attic
```

`/hosts check` shows whether each host is there. `/hosts remove Attic` forgets it
and tells it. On the host, `/hosts access` lists the paired computers and
`/hosts access revoke ID` ends one's access at once.

Both computers need the same protocol version. If they differ, Moguri says which
to update.

## In a container

```sh
openssl rand -base64 32 > moguri-keyring && chmod 644 moguri-keyring
docker run -d --name moguri --restart unless-stopped \
  -p 127.0.0.1:47841:47841 \
  -v moguri-home:/home/node \
  -v "$PWD/moguri-keyring:/run/secrets/moguri-keyring:ro" \
  -v "$HOME/projects:/home/node/projects" \
  ghcr.io/moguri-dev/moguri --pair
docker logs moguri
```

- **Keep `127.0.0.1:` in `-p`.** Without it, Docker opens the port to the whole
  network over plain HTTP.
- **Keep the password file and the volume together.** The password unlocks the
  keyring in the volume. Without it, the saved chats cannot be opened again. Use
  Docker or Kubernetes secrets where you have them.
- Mounted projects must be writable by user 1000.
- The image has Git, OpenSSH, `rg` and Node.js, but no agents. Add them, then sign
  in once inside the container:

  ```dockerfile
  FROM ghcr.io/moguri-dev/moguri
  USER root
  RUN npm install -g @openai/codex
  USER node
  ```

- Provider keys are set at the host, for example with `docker exec -it`. A paired
  computer can use them but never read or change them.
- A container is Local only: no Sandbox, and no microphone or browser window.

## What a paired computer can do

It can do your work there: chats, agents, terminals, Git, projects and settings.
**So it can run programs on the host as the user Moguri runs as.** Pair only your own
computers.

It cannot read or change credentials, sign in or out, trust skill publishers,
change profiles, updates or storage, use the host's microphone or browser, stop
the service, or pair and revoke computers. The full rules and threat model are in
[host access](architecture/host-access.md).

To continue a task on a host, push its branch and use
`/handoff codex --host Attic`. The host needs a project of the same name.
