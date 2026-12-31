// Builds the headless host image for this computer's platform. Usage: NPM_TOKEN=... node scripts/build-container.mjs [--check] TAG
// --check builds it a second time without any cache and fails when a layer's contents differ.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { createReadStream, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { entries, extract } from "tar";
const args = process.argv.slice(2), check = args.includes("--check"), tag = args.find((value) => !value.startsWith("--"));
if (!tag || !process.env.NPM_TOKEN) { console.error("Give a tag, and a token that can read @moguri-dev packages in NPM_TOKEN."); process.exit(2); }
const epoch = execFileSync("git", ["log", "-1", "--format=%ct"], { encoding: "utf8" }).trim(), version = JSON.parse(execFileSync("npm", ["pkg", "get", "version"], { encoding: "utf8" }));
const build = (name, fresh) => execFileSync("docker", ["buildx", "build", "-f", "container/Dockerfile", "--secret", "id=npm_token,env=NPM_TOKEN", "--provenance=false", ...(fresh ? ["--no-cache"] : []),
  "--build-arg", `SOURCE_DATE_EPOCH=${epoch}`, "--label", "org.opencontainers.image.source=https://github.com/moguri-dev/moguri-sdk", "--label", `org.opencontainers.image.version=${version}`,
  "--output", `type=docker,name=${name},rewrite-timestamp=true`, "."], { stdio: "inherit", env: { ...process.env, SOURCE_DATE_EPOCH: epoch } });
const layers = (name) => JSON.parse(execFileSync("docker", ["image", "inspect", "-f", "{{json .RootFS.Layers}}", name], { encoding: "utf8" }));
/** Every path in one layer with its mode, owner, time and content, to name what makes two builds differ. */
async function contents(name, index) {
  const directory = mkdtempSync(join(tmpdir(), "moguri-image-"));
  try {
    execFileSync("docker", ["save", "-o", join(directory, "image.tar"), name]);
    await extract({ file: join(directory, "image.tar"), cwd: directory });
    const found = new Map(), layer = JSON.parse(readFileSync(join(directory, "manifest.json"), "utf8"))[0].Layers[index];
    for await (const entry of entries(createReadStream(join(directory, layer)))) {
      const hash = createHash("sha256").update(await entry.bytes()).digest("hex").slice(0, 12);
      found.set(entry.path, [entry.type, entry.mode, entry.uid, entry.gid, entry.mtime?.toISOString(), entry.linkpath, hash].join(" "));
    }
    return found;
  } finally { rmSync(directory, { recursive: true, force: true }); }
}
build(tag, false);
if (check) {
  const again = `${tag}-again`; build(again, true);
  const [first, second] = [layers(tag), layers(again)], different = first.flatMap((layer, index) => layer === second[index] ? [] : [index + 1]);
  for (const number of different) {
    const [one, two] = [await contents(tag, number - 1), await contents(again, number - 1)], paths = [...new Set([...one.keys(), ...two.keys()])].filter((path) => one.get(path) !== two.get(path));
    console.error(`Layer ${number}: ${paths.length} different paths`);
    for (const path of paths.slice(0, 40)) console.error(`  ${path}\n    ${one.get(path) ?? "(absent)"}\n    ${two.get(path) ?? "(absent)"}`);
  }
  execFileSync("docker", ["image", "rm", again], { stdio: "ignore" });
  if (first.length !== second.length || different.length) { console.error(`The two builds differ in layer ${different.join(", ") || "count"}.`); process.exit(1); }
  console.log(`Both builds have the same ${first.length} layers.`);
}
