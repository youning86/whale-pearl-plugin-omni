/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 音频基础工具：WAV 头解析、SILK 解码、ffmpeg 转码（沿用 ZONOS 语音插件的实现）。 */
import { spawn } from "node:child_process";
import { errorMessage } from "./http.ts";

export const ASR_MAX_BYTES = 8 * 1024 * 1024;
export const ASR_MAX_SECONDS = 120;
export const ASR_WAV_RATES = [8000, 16000, 22050, 24000, 32000, 44100, 48000] as const;
export const SILK_SAMPLE_RATE = 24000;

export type WavInfo = {
  rate: number;
  channels: number;
  bits: number;
  dataBytes: number;
  declaredBytes: number;
  seconds: number;
};

export function wavInfo(bytes: Uint8Array): WavInfo | null {
  if (bytes.length < 44) return null;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) =>
    String.fromCharCode(bytes[offset], bytes[offset + 1], bytes[offset + 2], bytes[offset + 3]);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") return null;
  let offset = 12;
  let rate = 0, channels = 0, bits = 0, dataBytes = 0, declaredBytes = 0;
  while (offset + 8 <= bytes.length) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt " && body + 16 <= bytes.length) {
      const format = view.getUint16(body, true);
      if (format !== 1) return null;
      channels = view.getUint16(body + 2, true);
      rate = view.getUint32(body + 4, true);
      bits = view.getUint16(body + 14, true);
    } else if (id === "data") {
      declaredBytes = size;
      dataBytes = Math.min(size, Math.max(0, bytes.length - body));
      break;
    }
    offset = body + size + (size % 2);
  }
  if (!rate || !channels || !bits) return null;
  const seconds = dataBytes / (rate * channels * Math.max(1, bits / 8));
  return { rate, channels, bits, dataBytes, declaredBytes, seconds };
}

export function isOggOpus(bytes: Uint8Array): boolean {
  return bytes.length >= 4 && bytes[0] === 0x4f && bytes[1] === 0x67 && bytes[2] === 0x67 && bytes[3] === 0x53;
}

/** QQ / 微信语音 SILK v3：magic 可能是 `#!SILK_V3` 或带 0x02 前缀。 */
export function isSilk(bytes: Uint8Array): boolean {
  const head = Buffer.from(bytes.slice(0, 10)).toString("latin1");
  return head.startsWith("#!SILK") || head.startsWith("\x02#!SILK");
}

export function pcmToWav(pcm: Uint8Array, rate = SILK_SAMPLE_RATE): Uint8Array {
  const header = Buffer.alloc(44);
  header.write("RIFF", 0);
  header.writeUInt32LE(36 + pcm.length, 4);
  header.write("WAVE", 8);
  header.write("fmt ", 12);
  header.writeUInt32LE(16, 16);
  header.writeUInt16LE(1, 20);
  header.writeUInt16LE(1, 22);
  header.writeUInt32LE(rate, 24);
  header.writeUInt32LE(rate * 2, 28);
  header.writeUInt16LE(2, 32);
  header.writeUInt16LE(16, 34);
  header.write("data", 36);
  header.writeUInt32LE(pcm.length, 40);
  return new Uint8Array(Buffer.concat([header, Buffer.from(pcm)]));
}

export async function decodeSilkToWav(bytes: Uint8Array): Promise<Uint8Array> {
  let module: any;
  try {
    const url = new URL("../vendor/silk-wasm/index.mjs", import.meta.url).href;
    module = await import(url);
  } catch (error) {
    throw new Error("SILK 解码器加载失败：" + errorMessage(error));
  }
  const decode = module?.decode ?? module?.default?.decode;
  if (typeof decode !== "function") throw new Error("SILK 解码器缺少 decode 导出");
  let result: any;
  try {
    result = await decode(bytes, SILK_SAMPLE_RATE);
  } catch (error) {
    throw new Error("SILK 解码失败：" + errorMessage(error));
  }
  const pcm = new Uint8Array(result?.data ?? []);
  if (!pcm.length) throw new Error("SILK 解码结果为空");
  return pcmToWav(pcm, SILK_SAMPLE_RATE);
}

export function rejectDeepSeekAudio(bytes: Uint8Array): string | undefined {
  if (!bytes.length) return "音频为空";
  if (bytes.length > ASR_MAX_BYTES) return `音频 ${(bytes.length / 1024 / 1024).toFixed(1)} MiB，超过 8 MiB 上限`;
  if (isOggOpus(bytes)) return undefined;
  const info = wavInfo(bytes);
  if (!info) return "远端 ASR 只支持 16 位 PCM WAV 或 Ogg Opus；其它格式请配置 ffmpegPath 转码";
  if (info.bits !== 16) return `WAV 是 ${info.bits} 位，需要 16 位`;
  if (info.channels > 2) return `WAV 有 ${info.channels} 个声道，只支持单声道或双声道`;
  if (!(ASR_WAV_RATES as readonly number[]).includes(info.rate)) return `WAV 采样率 ${info.rate} Hz 不受支持`;
  if (info.seconds > ASR_MAX_SECONDS) return `音频约 ${Math.round(info.seconds)} 秒，超过 120 秒上限`;
  return undefined;
}

export function transcodeToWav(ffmpegPath: string, bytes: Uint8Array, timeoutMs = 30000, signal?: AbortSignal): Promise<Uint8Array> {
  return new Promise((resolve, reject) => {
    if (!ffmpegPath) return reject(new Error("未配置 ffmpegPath"));
    const child = spawn(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-ar", "16000", "-ac", "1", "-f", "wav", "pipe:1"], {
      stdio: ["pipe", "pipe", "pipe"],
      windowsHide: true,
    });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    let settled = false;
    const done = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      fn();
    };
    const onAbort = () => {
      try { child.kill(); } catch { /* 忽略 */ }
      done(() => reject(new Error("已取消")));
    };
    const timer = setTimeout(() => {
      try { child.kill(); } catch { /* 忽略 */ }
      done(() => reject(new Error("ffmpeg 转码超时")));
    }, timeoutMs);
    timer.unref?.();
    if (signal?.aborted) return onAbort();
    signal?.addEventListener("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk: Buffer) => out.push(chunk));
    child.stderr.on("data", (chunk: Buffer) => err.push(chunk));
    child.on("error", (error) => done(() => reject(new Error("启动 ffmpeg 失败：" + error.message))));
    child.on("close", (code) => {
      if (code !== 0) return done(() => reject(new Error("ffmpeg 转码失败：" + (Buffer.concat(err).toString("utf8").trim().slice(0, 200) || "exit " + code))));
      done(() => resolve(new Uint8Array(Buffer.concat(out))));
    });
    child.stdin.end(Buffer.from(bytes));
  });
}

/** 把 16 位 PCM WAV 的 data 字节转成秒数（无采样率时按 44100）。 */
export function secondsOfWav(bytes: number, sampleRate: number): number {
  const data = Math.max(0, bytes - 44);
  const rate = sampleRate > 0 ? sampleRate : 44100;
  return Math.round((data / (rate * 2)) * 10) / 10;
}
