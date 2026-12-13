import assert from "node:assert/strict";
import test from "node:test";
import { personaPresets, type Persona } from "../packages/protocol/src/index.ts";
import { attachmentTriggers, matchingPersonas, parseAttachmentTrigger, type MoguriSdk } from "../packages/sdk/src/index.ts";
import { createPersonasApi } from "../packages/sdk/src/personas.ts";

const at = "2030-01-01T10:00:00.000Z";
let next = 0;
const persona = (handle: string, changes: Partial<Persona> = {}): Persona => ({ version: 1, id: `generated-persona-${next++}`, revision: 1, profileId: "default", preset: null,
  ...personaPresets.docs, handle, status: "enabled", projectId: null, mention: true, commandId: "generated-command", commandDigest: "a".repeat(64), createdAt: at, updatedAt: at, ...changes });

test("attachment triggers: & is project/GitHub files, @ is personas", () => {
  assert.deepEqual(attachmentTriggers, { "^": "Local file or folder", ":": "Session", "#": "Issue or pull request", "&": "Project file or folder, or GitHub file", "@": "Persona" });
});

test("& opens project or GitHub file context at a word start and stops at whitespace", () => {
  assert.deepEqual(parseAttachmentTrigger("&src/index.ts"), { prefix: "&", query: "src/index.ts", start: 0 });
  assert.deepEqual(parseAttachmentTrigger("see &generated/example/docs/README.md"), { prefix: "&", query: "generated/example/docs/README.md", start: 4 });
  assert.deepEqual(parseAttachmentTrigger("&"), { prefix: "&", query: "", start: 0 });
  assert.deepEqual(parseAttachmentTrigger("look at &"), { prefix: "&", query: "", start: 8 });
  assert.equal(parseAttachmentTrigger("&src/index.ts and more"), null, "a finished token is no longer a trigger");
  assert.equal(parseAttachmentTrigger("&src "), null);
});

test("& is not a trigger inside words, paths or URLs", () => {
  for (const text of ["a&b", "x/&y", "foo.&bar", "https://example.test/?a=1&b=2", "Tom&Jerry"]) assert.equal(parseAttachmentTrigger(text), null, text);
});

test("@ opens persona autocomplete on the persona mention boundary", () => {
  assert.deepEqual(parseAttachmentTrigger("@docs"), { prefix: "@", query: "docs", start: 0 });
  assert.deepEqual(parseAttachmentTrigger("ask @product-ma"), { prefix: "@", query: "product-ma", start: 4 });
  assert.deepEqual(parseAttachmentTrigger("@"), { prefix: "@", query: "", start: 0 });
  assert.deepEqual(parseAttachmentTrigger("hey @"), { prefix: "@", query: "", start: 4 });
  assert.deepEqual(parseAttachmentTrigger("(@docs"), { prefix: "@", query: "docs", start: 1 }, "punctuation is a mention boundary");
  assert.equal(parseAttachmentTrigger("@docs please"), null);
  assert.deepEqual(parseAttachmentTrigger("&packages/@scope"), { prefix: "&", query: "packages/@scope", start: 0 }, "an @ inside a file query keeps the & trigger");
});

test("@ is not a trigger in emails, paths or files", () => {
  for (const text of ["a@b", "someone@docs.example", "x/@y", "foo.@bar", "a-@b", "a_@b", "\\@b", "@@docs", "@generated/example/README.md", "@docs.md"]) {
    assert.equal(parseAttachmentTrigger(text), null, text);
  }
});

test("session IDs, owner/repo#N, ^, : and # are unchanged; ! stays a shell line", () => {
  const id = "0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  assert.deepEqual(parseAttachmentTrigger(`compare ${id}`), { prefix: ":", query: id, start: 8 });
  assert.deepEqual(parseAttachmentTrigger(id), { prefix: ":", query: id, start: 0 });
  assert.deepEqual(parseAttachmentTrigger("generated/example#137"), { prefix: "#", query: "generated/example#137", start: 0 });
  assert.deepEqual(parseAttachmentTrigger("fix generated/example#9"), { prefix: "#", query: "generated/example#9", start: 4 });
  assert.deepEqual(parseAttachmentTrigger("#12"), { prefix: "#", query: "12", start: 0 });
  assert.deepEqual(parseAttachmentTrigger("Attach :remove-component"), { prefix: ":", query: "remove-component", start: 7 });
  assert.deepEqual(parseAttachmentTrigger("^/generated/folder/"), { prefix: "^", query: "/generated/folder/", start: 0 });
  assert.equal(parseAttachmentTrigger("!git log &abc"), null);
  assert.equal(parseAttachmentTrigger("!ls @docs"), null);
  assert.equal(parseAttachmentTrigger("https://example.test/path"), null);
});

test("matchingPersonas keeps enabled, mentionable, in-scope personas by case-insensitive handle prefix", () => {
  const personas = [
    persona("docs-writer"), persona("docs"), persona("doctor", { projectId: "generated-project" }), persona("maintenance"),
    persona("docs-off", { status: "disabled" }), persona("docs-paused", { status: "paused" }), persona("docs-gone", { status: "deleted" }),
    persona("docs-silent", { mention: false }), persona("docs-other", { projectId: "generated-other-project" }),
  ];
  const handles = (values: Persona[]) => values.map((value) => value.handle);
  assert.deepEqual(handles(matchingPersonas(personas, "doc", "generated-project")), ["docs", "docs-writer", "doctor"]);
  assert.deepEqual(handles(matchingPersonas(personas, "@DOC", "generated-project")), ["docs", "docs-writer", "doctor"]);
  assert.deepEqual(handles(matchingPersonas(personas, "Docs-", null)), ["docs-writer"], "project-free chats see only every-project personas");
  assert.deepEqual(handles(matchingPersonas(personas, "", null)), ["docs", "docs-writer", "maintenance"]);
  assert.deepEqual(handles(matchingPersonas(personas, "@", "generated-other-project")), ["docs", "docs-other", "docs-writer", "maintenance"]);
  assert.deepEqual(matchingPersonas(personas, "zzz", null), []);
});

test("sdk.personas.matching reads the current snapshot", () => {
  const personas = [persona("docs"), persona("docs-paused", { status: "paused" }), persona("maintenance")];
  const sdk = { getState: () => ({ snapshot: { personas } }) } as unknown as MoguriSdk;
  assert.deepEqual(createPersonasApi(sdk).matching("@Do", null).map((value) => value.handle), ["docs"]);
  const empty = { getState: () => ({ snapshot: null }) } as unknown as MoguriSdk;
  assert.deepEqual(createPersonasApi(empty).matching("", null), []);
});
