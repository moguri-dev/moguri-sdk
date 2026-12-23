import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import test from "node:test";
import sharp from "sharp";
import { MoguriSdk } from "../packages/sdk/src/index.ts";
import { mediaTool, sampledFps, sampleVideo } from "../apps/service/src/video-frames.ts";
import { setupFixture } from "./fixture.ts";

const ffmpeg = mediaTool("ffmpeg");
test("a long video keeps the requested frame rate only while its frames fit the budget", () => {
  assert.equal(sampledFps(10, 5, 120), 5);
  assert.equal(sampledFps(60, 5, 120), 2);
  assert.equal(sampledFps(600, 5, 1000), 128 / 600);
});

test("a video is attached as contact sheets of sampled frames, and its audio is transcribed separately", { skip: (!ffmpeg || !mediaTool("ffprobe")) && "ffmpeg is not installed on this computer." }, async () => {
  const fixture = await setupFixture(), sdk = await new MoguriSdk(fixture.service.connection).ready();
  try {
    const video = join(fixture.project, "generated-clip.mp4");
    execFileSync(ffmpeg!, ["-v", "error", "-f", "lavfi", "-i", "testsrc=duration=4:size=320x240:rate=10", "-f", "lavfi", "-i", "sine=frequency=440:duration=4", "-shortest", "-pix_fmt", "yuv420p", video]);
    const sample = await sampleVideo(video, { fps: 5, maxFrames: 120, signal: AbortSignal.timeout(60_000) });
    assert.equal(sample.frames, 20); assert.equal(sample.fps, 5); assert.equal(sample.hasAudio, true); assert.equal(sample.sheets.length, 2);
    assert.deepEqual(sample.sheets.map((sheet) => [sheet.firstFrame, sheet.lastFrame]), [[1, 16], [17, 20]]);
    const metadata = await sharp(sample.sheets[0]!.png).metadata();
    assert.equal(metadata.width, 480 * 4); assert.equal(metadata.format, "png");
    assert.equal((await sampleVideo(video, { fps: 5, maxFrames: 8, signal: AbortSignal.timeout(60_000) })).frames, 8);
    await assert.rejects(() => sampleVideo(join(fixture.project, "fixture.txt"), { fps: 5, maxFrames: 120, signal: AbortSignal.timeout(60_000) }), /could not be read as a video|no video track/);

    const session = fixture.session();
    const result = await sdk.command({ type: "attachment.file.add", sessionId: session.id, expectedRevision: session.draft.revision, path: video, mode: "auto" });
    const attachments = sdk.sessions.get(session.id)!.draft.attachments;
    assert.equal(result.revision, session.draft.revision + 1);
    assert.deepEqual(attachments.map((attachment) => attachment.kind), ["image", "image", "local_file"]);
    assert.match(attachments[0]!.path, /^generated-clip\.mp4 frames 1-16 of 20 \(0\.0s-3\.2s at 5 fps/);
    assert.match(attachments[2]!.path, /audio transcript\.txt$/);

    const media = await sdk.query({ type: "session.media", sessionId: session.id, path: "generated-clip.mp4" });
    assert.equal(media.mimeType, "video/mp4"); assert.equal(Buffer.from(media.data, "base64").length, media.bytes); assert.ok(media.bytes > 1000);
    await assert.rejects(() => sdk.query({ type: "session.media", sessionId: session.id, path: "fixture.txt" }), /shown inline/);
    await assert.rejects(() => sdk.query({ type: "session.media", sessionId: session.id, path: "../outside.png" }), /./);
  } finally { sdk.disconnect(); await fixture.close(); }
});
