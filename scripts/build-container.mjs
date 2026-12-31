// Builds the headless host image for this computer's platform. Usage: NPM_TOKEN=... node scripts/build-container.mjs [--check] TAG
// --check builds it a second time without any cache and fails when a layer's contents differ.
import { execFileSync } from "node:child_process";
const args = process.argv.slice(2), check = args.includes("--check"), tag = args.find((value) => !value.startsWith("--"));
if (!tag || !process.env.NPM_TOKEN) { console.error("Give a tag, and a token that can read @moguri-dev packages in NPM_TOKEN."); process.exit(2); }
const epoch = execFileSync("git", ["log", "-1", "--format=%ct"], { encoding: "utf8" }).trim(), version = JSON.parse(execFileSync("npm", ["pkg", "get", "version"], { encoding: "utf8" }));
const build = (name, fresh) => execFileSync("docker", ["buildx", "build", "-f", "container/Dockerfile", "--secret", "id=npm_token,env=NPM_TOKEN", "--provenance=false", ...(fresh ? ["--no-cache"] : []),
  "--build-arg", `SOURCE_DATE_EPOCH=${epoch}`, "--label", "org.opencontainers.image.source=https://github.com/moguri-dev/moguri-sdk", "--label", `org.opencontainers.image.version=${version}`,
  "--output", `type=docker,name=${name},rewrite-timestamp=true`, "."], { stdio: "inherit", env: { ...process.env, SOURCE_DATE_EPOCH: epoch } });
const layers = (name) => JSON.parse(execFileSync("docker", ["image", "inspect", "-f", "{{json .RootFS.Layers}}", name], { encoding: "utf8" }));
build(tag, false);
if (check) {
  const again = `${tag}-again`; build(again, true);
  const [first, second] = [layers(tag), layers(again)], different = first.flatMap((layer, index) => layer === second[index] ? [] : [index + 1]);
  execFileSync("docker", ["image", "rm", again], { stdio: "ignore" });
  if (first.length !== second.length || different.length) { console.error(`The two builds differ in layer ${different.join(", ") || "count"}.`); process.exit(1); }
  console.log(`Both builds have the same ${first.length} layers.`);
}
