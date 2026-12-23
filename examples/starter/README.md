# Moguri starter

A small command-line agent built on `@moguri-dev/sdk`. It is meant to be copied
into your own project and changed. In one file of about 230 lines it:

- embeds a Moguri runtime that only this process uses, with private state that
  is deleted on exit and nothing written to the OS keychain,
- opens a Git repository and starts a session in it,
- streams the model's reply as it arrives,
- stops before every file write, shows the proposed diff and asks you,
- cancels the running turn when you press Ctrl+C.

It imports only `@moguri-dev/sdk` and `@moguri-dev/sdk/node`.

| File | What it is |
| --- | --- |
| `starter.mts` | The agent. Read it top to bottom; the numbered comments are the steps. |
| `demo-model.mts` | A scripted stand-in for a model server, used by `--demo`. Delete it when you use a real one. |
| `tsconfig.json` | Settings for an optional type check with `tsc`. |

## Run the demo

You need Node.js 26.4 or newer and Git, on macOS, Linux or Windows (in Git Bash).
Install the SDK and copy the starter as the
[quick start](https://github.com/moguri-dev/moguri-sdk#quick-start) shows, then:

```sh
node starter.mts --demo
```

The demo needs no account, key or network. A scripted model reads
`greeting.txt` in a throwaway repository and proposes one new line:

```text
> Add a welcome line to greeting.txt.
I will read greeting.txt before changing it.
[tool] read_file
I would like to add one line.

Approval needed: write_file
--- greeting.txt
+++ greeting.txt (proposed)
@@ -1 +1,2 @@
 Hello from the Moguri starter.
+Welcome to your first Moguri session.
Allow this? [y/N]
```

Type `y` and Enter to let it write, anything else to refuse. The starter then
prints the repository's real diff. A second prompt makes the model count to
100 slowly; press Ctrl+C to cancel that turn and the starter prints
`[turn stopped]` and exits.

Node runs the `.mts` files directly. To type-check them, run
`node_modules/.bin/tsc --project tsconfig.json`.

## Use a real model

The starter talks to any OpenAI-compatible chat completions endpoint. With
[Ollama](https://docs.ollama.com/api/openai-compatibility) on the same
computer there is no key to handle:

```sh
ollama pull qwen3:8b
OLLAMA_CONTEXT_LENGTH=32768 ollama serve
```

Then, in another terminal:

```sh
node starter.mts --base-url http://127.0.0.1:11434/v1 --model qwen3:8b --repo /path/to/a/git/repository
```

Type a request at the `>` prompt. An empty line exits.

- `--context-window` (default 32768) must not be larger than what the server
  gives the model. Ollama picks its default from your GPU memory;
  `OLLAMA_CONTEXT_LENGTH` sets it and `ollama ps` shows it.
- The model must support tool calls.
- Without `--repo` the starter works in a throwaway repository. With it, the
  session edits that checkout directly, after you allow each write.
- Shell commands and other tools also stop for approval; the starter prints
  their arguments instead of a diff.

For an endpoint that needs a key, set `auth: "bearer"` on the endpoint in
`starter.mts` and pass the key with `sdk.models.setToken(endpoint.id, key)`.
Read it from a prompt or a secret store, not from a command-line flag. With
`secrets: "memory"` the key stays in this process only.

## Make it yours

- Keep state between runs: choose a fixed `stateDir` and remove
  `secrets: "memory"`. Credentials then live in the OS keychain, which every
  Moguri runtime of your user shares.
- Let sessions work in their own worktree and branch: drop the `"checkout"`
  argument of `sdk.sessions.create`.
- Answer the model's questions instead of skipping them: see `skip` in
  `starter.mts` and `sdk.questions`.
- Attach to the Moguri service the desktop app uses instead of embedding one:
  call `connectMoguri()` with no arguments and remove `createRuntime`.

[Build your own app on the SDK](../../docs/standalone.md) lists the supported
calls, who owns startup and shutdown, version rules and what each error means.
