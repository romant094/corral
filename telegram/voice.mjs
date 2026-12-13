// Voice messages and video notes sent to an agent's topic: transcribed on this Mac and
// routed as text. whisper-cli is a separate process: the model is in memory for one
// message only and the OS frees it when the process exits. Nothing runs between messages.
import { execFile } from "node:child_process";
import { mkdtemp, rm, writeFile, access } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";

export const DEFAULT_MODEL = join(homedir(), ".cache", "whisper", "ggml-large-v3-turbo-q5_0.bin");

// A hint for Whisper: how terms that often come up in prompts are spelled.
export const PROMPT = "Claude Code, Corral, Telegram, GitHub, commit, merge request, CI, deploy, frontend, backend, agent.";

// The audio a message carries: a voice message or a video note (a round video).
export function voiceOf(msg) {
  const v = msg.voice ?? msg.video_note;
  if (!v) return null;
  return { id: v.file_id, size: v.file_size ?? 0, seconds: v.duration ?? 0, name: msg.voice ? "voice.ogg" : "video.mp4" };
}

// whisper-cli prints one line per segment: one text.
export function cleanTranscript(raw) {
  return String(raw).split("\n").map(l => l.trim()).filter(Boolean).join(" ").replace(/\s+/g, " ").trim();
}

function run(cmd, args, timeout) {
  return new Promise((resolve, reject) => execFile(cmd, args, { timeout, maxBuffer: 8 * 1024 * 1024 }, (err, stdout, stderr) => {
    if (!err) return resolve(stdout);
    if (err.code === "ENOENT") return reject(new Error(`${cmd} is not installed`));
    const tail = String(stderr).trim().split("\n").slice(-3).join(" ");
    reject(new Error(`${cmd} failed${err.killed ? " (timed out)" : ""}${tail ? `: ${tail}` : ""}`));
  }));
}

// The transcriber the bridge uses. WHISPER_MODEL, WHISPER_LANGUAGE ("auto" by default),
// WHISPER_BIN and FFMPEG_BIN change it; launchd passes the PATH the service was installed with.
export function makeTranscriber({
  env = process.env, exec = run,
} = {}) {
  const model = env.WHISPER_MODEL || DEFAULT_MODEL;
  const language = env.WHISPER_LANGUAGE || "auto";
  const whisper = env.WHISPER_BIN || "whisper-cli";
  const ffmpeg = env.FFMPEG_BIN || "ffmpeg";
  return async function transcribe(bytes, name, seconds = 0) {
    try { await access(model); } catch { throw new Error(`no Whisper model at ${model}`); }
    // Owner-only, like the inbox: a voice message is as private as a screenshot.
    const dir = await mkdtemp(join(tmpdir(), "corral-voice-"));
    try {
      const input = join(dir, name), wav = join(dir, "audio.wav");
      await writeFile(input, bytes, { mode: 0o600 });
      await exec(ffmpeg, ["-nostdin", "-loglevel", "error", "-i", input, "-vn", "-ar", "16000", "-ac", "1", wav], 60000);
      // A long message takes longer; a hung process must not stall the bridge for good.
      const out = await exec(whisper, ["-m", model, "-l", language, "-f", wav, "-nt", "-np", "--prompt", PROMPT],
        Math.max(120000, seconds * 2000));
      return cleanTranscript(out);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
}
