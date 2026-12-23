import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { readFile, readdir, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { MoguriError } from "../../../packages/protocol/src/index.ts";
import { findWindowsProgram } from "./windows-programs.ts";
import { makePrivateTemporary } from "../../../packages/client/src/private-files.ts";

const run = promisify(execFile);
export const VIDEO_EXTENSIONS = /\.(mp4|m4v|mov|webm|mkv|avi)$/i;
export const MAX_VIDEO_BYTES = 1024 * 1024 * 1024;
/** Frames are tiled 4 by 4 into contact sheets so a video costs few images; at most 8 sheets fit one message. */
export const SHEET_COLUMNS = 4, SHEET_ROWS = 4, MAX_SHEETS = 8, FRAME_WIDTH = 480;
const MAX_AUDIO_SECONDS = 20 * 60;

/** ffmpeg and ffprobe from PATH or the usual Homebrew folders; null when not installed. */
export function mediaTool(name: "ffmpeg" | "ffprobe", env: NodeJS.ProcessEnv = process.env): string | null {
  if (process.platform === "win32") return findWindowsProgram(name, env);
  for (const folder of [...(env.PATH ?? "").split(delimiter), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin"]) if (folder && existsSync(join(folder, name))) return join(folder, name);
  return null;
}
export interface VideoSheet { png: Buffer; firstFrame: number; lastFrame: number; startSeconds: number; endSeconds: number }
export interface VideoSample { sheets: VideoSheet[]; frames: number; durationSeconds: number; fps: number; hasAudio: boolean }
export interface VideoOptions { fps: number; maxFrames: number; signal: AbortSignal; env?: NodeJS.ProcessEnv }

function tools(env?: NodeJS.ProcessEnv): { ffmpeg: string; ffprobe: string } {
  const ffmpeg = mediaTool("ffmpeg", env), ffprobe = mediaTool("ffprobe", env);
  if (!ffmpeg || !ffprobe) throw new MoguriError("video_tools", `Video attachments need ffmpeg on this computer (for example \`${process.platform === "win32" ? "winget install Gyan.FFmpeg" : "brew install ffmpeg"}\`). Nothing was attached.`, 409);
  return { ffmpeg, ffprobe };
}
/** The frame rate actually used: the requested one, lowered so the whole video fits the frame budget. */
export function sampledFps(durationSeconds: number, fps: number, maxFrames: number): number {
  const budget = Math.max(1, Math.min(maxFrames, MAX_SHEETS * SHEET_COLUMNS * SHEET_ROWS));
  return durationSeconds * fps <= budget ? fps : Math.max(budget / durationSeconds, 0.001);
}
/**
 * Samples the video's frames evenly at `fps` (lowered for long videos) and tiles them, in reading order, into PNG contact sheets.
 * Nothing leaves the computer: ffmpeg runs locally on the file.
 */
export async function sampleVideo(path: string, options: VideoOptions): Promise<VideoSample> {
  const { ffmpeg, ffprobe } = tools(options.env), metadata = await stat(path);
  if (!metadata.isFile() || metadata.size > MAX_VIDEO_BYTES) throw new MoguriError("attachment_video_limit", "Choose a video file of at most 1 GiB. Nothing was attached.");
  let probe: { format?: { duration?: string }; streams?: { codec_type?: string }[] };
  try { probe = JSON.parse((await run(ffprobe, ["-v", "error", "-print_format", "json", "-show_format", "-show_streams", "--", path], { signal: options.signal, maxBuffer: 4 * 1024 * 1024, timeout: 60_000, windowsHide: true })).stdout); }
  catch (error) { options.signal.throwIfAborted(); throw new MoguriError("attachment_video", `This file could not be read as a video (${error instanceof Error ? error.message.split("\n")[0]!.slice(0, 200) : "ffprobe failed"}). Nothing was attached.`); }
  const durationSeconds = Number(probe.format?.duration), streams = probe.streams ?? [];
  if (!streams.some((stream) => stream.codec_type === "video") || !Number.isFinite(durationSeconds) || durationSeconds <= 0) throw new MoguriError("attachment_video", "This file has no video track with a known duration. Nothing was attached.");
  const fps = sampledFps(durationSeconds, options.fps, options.maxFrames), perSheet = SHEET_COLUMNS * SHEET_ROWS;
  const frames = Math.max(1, Math.min(Math.floor(durationSeconds * fps) || 1, MAX_SHEETS * perSheet, options.maxFrames));
  const directory = await makePrivateTemporary(join(tmpdir(), "moguri-video-"));
  try {
    try {
      await run(ffmpeg, ["-v", "error", "-nostdin", "-i", path, "-an", "-sn", "-vf", `fps=${fps.toFixed(6)},scale=${FRAME_WIDTH}:-2,tile=${SHEET_COLUMNS}x${SHEET_ROWS}`,
        "-frames:v", String(Math.ceil(frames / perSheet)), "-fps_mode", "passthrough", join(directory, "sheet-%03d.png")], { signal: options.signal, maxBuffer: 4 * 1024 * 1024, timeout: 10 * 60_000 });
    } catch (error) { options.signal.throwIfAborted(); throw new MoguriError("attachment_video", `ffmpeg could not sample this video (${error instanceof Error ? error.message.split("\n").at(-2)?.slice(0, 200) ?? "failed" : "failed"}). Nothing was attached.`); }
    const names = (await readdir(directory)).filter((name) => name.endsWith(".png")).sort(), sheets: VideoSheet[] = [];
    for (const [index, name] of names.entries()) {
      const firstFrame = index * perSheet + 1, lastFrame = Math.min(frames, (index + 1) * perSheet);
      sheets.push({ png: await readFile(join(directory, name)), firstFrame, lastFrame, startSeconds: (firstFrame - 1) / fps, endSeconds: Math.min(durationSeconds, lastFrame / fps) });
    }
    if (!sheets.length) throw new MoguriError("attachment_video", "ffmpeg produced no frames for this video. Nothing was attached.");
    return { sheets, frames, durationSeconds, fps, hasAudio: streams.some((stream) => stream.codec_type === "audio") };
  } finally { await rm(directory, { recursive: true, force: true }); }
}
/** The video's audio as 16 kHz mono signed 16-bit PCM for the local recognizer, at most the first 20 minutes. */
export async function videoAudioPcm(path: string, signal: AbortSignal, env?: NodeJS.ProcessEnv): Promise<Buffer> {
  const { ffmpeg } = tools(env);
  const result = await run(ffmpeg, ["-v", "error", "-nostdin", "-i", path, "-vn", "-sn", "-t", String(MAX_AUDIO_SECONDS), "-ac", "1", "-ar", "16000", "-f", "s16le", "-"],
    { signal, encoding: "buffer", maxBuffer: MAX_AUDIO_SECONDS * 32_000 + 1024, timeout: 10 * 60_000 });
  return result.stdout;
}
export const sheetName = (file: string, sheet: VideoSheet, sample: VideoSample): string =>
  `${file} frames ${sheet.firstFrame}-${sheet.lastFrame} of ${sample.frames} (${sheet.startSeconds.toFixed(1)}s-${sheet.endSeconds.toFixed(1)}s at ${Number(sample.fps.toFixed(2))} fps, left to right then top to bottom).png`.slice(0, 200);
