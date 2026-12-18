/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { MEDIA_REF_PATTERN, MediaStore, MediaStoreError, type MediaStoreConfig } from "../src/media-store.ts";

const BASE_CONFIG: MediaStoreConfig = {
  ttlSeconds: 60,
  maxMediaBytes: 1024,
  maxTotalBytes: 4096,
  maxRefsPerSession: 4,
  maxRefsGlobal: 8,
  maxConcurrent: 2,
};

function payload(text: string): { base64: string; mime: string; filename: string } {
  return { base64: Buffer.from(text, "utf8").toString("base64"), mime: "text/plain", filename: "note.txt" };
}

function code(expected: string) {
  return (error: any) => {
    assert.ok(error instanceof MediaStoreError, `应为 MediaStoreError，实际：${error}`);
    assert.equal(error.code, expected);
    return true;
  };
}

async function withTempStore(fn: (root: string) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), "omni-media-"));
  try {
    await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

test("MediaStore：offer/describe/use/read/release 全流程、会话绑定与输入校验", async () => {
  await withTempStore(async (base) => {
    const root = join(base, "media");
    const store = new MediaStore({ root, config: BASE_CONFIG });
    await store.init();
    const offered = await store.offer("session-a", payload("你好，媒体引用"));
    assert.match(offered.mediaRef, MEDIA_REF_PATTERN);
    assert.equal(offered.info.mime, "text/plain");
    assert.equal(offered.info.bytes, Buffer.byteLength("你好，媒体引用"));
    assert.equal(offered.info.filename, "note.txt");
    assert.ok(new Date(offered.expiresAt).getTime() > Date.now());
    assert.equal(existsSync(join(root, `${offered.mediaRef}.media`)), true);
    assert.deepEqual(store.summary(), { items: 1, bytes: offered.info.bytes });

    assert.deepEqual(store.describe("session-a", offered.mediaRef), offered);
    const read = await store.read("session-a", offered.mediaRef);
    assert.equal(read.bytes.toString("utf8"), "你好，媒体引用");
    assert.deepEqual(read.info, offered.info);
    const used = await store.use("session-a", offered.mediaRef, async (path, info) => {
      assert.equal(existsSync(path), true);
      return `${info.filename}:${await readFile(path, "utf8")}`;
    });
    assert.equal(used, "note.txt:你好，媒体引用");

    // 会话绑定：其他会话、无效引用、无效会话 ID 都按不可用处理
    assert.throws(() => store.describe("session-b", offered.mediaRef), code("media_unavailable"));
    await assert.rejects(() => store.read("session-b", offered.mediaRef), code("media_unavailable"));
    await assert.rejects(() => store.release("session-b", offered.mediaRef), code("media_unavailable"));
    assert.throws(() => store.describe("session-a", "omni_" + "0".repeat(48)), code("media_unavailable"));
    assert.throws(() => store.describe("session-a", "../etc/passwd"), code("media_unavailable"));
    assert.throws(() => store.describe("", offered.mediaRef), code("invalid_session"));
    assert.throws(() => store.describe("bad\nsession", offered.mediaRef), code("invalid_session"));

    await store.release("session-a", offered.mediaRef);
    assert.throws(() => store.describe("session-a", offered.mediaRef), code("media_unavailable"));
    assert.equal(existsSync(join(root, `${offered.mediaRef}.media`)), false);
    await assert.rejects(() => store.release("session-a", offered.mediaRef), code("media_unavailable"));
    assert.deepEqual(store.summary(), { items: 0, bytes: 0 });

    // 输入校验
    await assert.rejects(() => store.offer("session-a", { base64: "", mime: "text/plain" }), code("invalid_encoding"));
    await assert.rejects(() => store.offer("session-a", { base64: "data:text/plain;base64,aGk=" }), code("invalid_encoding"));
    await assert.rejects(() => store.offer("session-a", { base64: "aGk", mime: "text/plain" }), code("invalid_encoding"));
    await assert.rejects(() => store.offer("session-a", { base64: "aGk=", mime: "text plain" }), code("invalid_input"));
    await assert.rejects(() => store.offer("session-a", { base64: "aGk=", mime: "text/plain", filename: "../a.txt" }), code("invalid_input"));
    await assert.rejects(() => store.offer("session-a", { base64: "aGk=", mime: "text/plain", filename: "a\\b.txt" }), code("invalid_input"));
    await assert.rejects(() => store.offer("s", { base64: Buffer.alloc(BASE_CONFIG.maxMediaBytes + 1).toString("base64"), mime: "application/octet-stream" }), code("media_size"));
  });
});

test("MediaStore：TTL 过期失效、sweep 清理文件，过期条目不再占配额", async () => {
  await withTempStore(async (base) => {
    const root = join(base, "media");
    let now = 1_000_000;
    const store = new MediaStore({
      root,
      config: { ...BASE_CONFIG, ttlSeconds: 10, maxRefsPerSession: 1, maxRefsGlobal: 1 },
      now: () => now,
    });
    await store.init();
    const first = await store.offer("s1", payload("first"));
    assert.equal(first.expiresAt, new Date(now + 10_000).toISOString());

    now += 9_999;
    assert.equal(store.describe("s1", first.mediaRef).mediaRef, first.mediaRef);
    // 未过期时配额已满
    await assert.rejects(() => store.offer("s1", payload("second")), code("quota"));

    now += 1;
    assert.throws(() => store.describe("s1", first.mediaRef), code("media_unavailable"));
    await assert.rejects(() => store.read("s1", first.mediaRef), code("media_unavailable"));
    // offer 内部会先清理过期条目，所以同一时刻就能重新占用配额（TTL 到期清理 + 配额释放）
    const second = await store.offer("s1", payload("second"));
    assert.notEqual(second.mediaRef, first.mediaRef);
    assert.equal(existsSync(join(root, `${first.mediaRef}.media`)), false);
    assert.deepEqual(store.summary(), { items: 1, bytes: Buffer.byteLength("second") });

    now += 10_000;
    await store.sweep();
    assert.deepEqual(store.summary(), { items: 0, bytes: 0 });
    assert.equal(existsSync(join(root, `${second.mediaRef}.media`)), false);
    assert.deepEqual(await readdir(root), []);
  });
});

test("MediaStore：单文件/总量/每会话/全局配额与 release 释放", async () => {
  await withTempStore(async (base) => {
    const root = join(base, "media");
    const store = new MediaStore({
      root,
      config: { ...BASE_CONFIG, maxMediaBytes: 4, maxTotalBytes: 8, maxRefsPerSession: 2, maxRefsGlobal: 3 },
    });
    await store.init();
    const item = (text: string) => ({ base64: Buffer.from(text).toString("base64"), mime: "text/plain" });
    const a = await store.offer("s1", item("aaaa"));
    const b = await store.offer("s1", item("bbbb"));
    // 每会话上限 2
    await assert.rejects(() => store.offer("s1", item("cc")), code("quota"));
    // 总量上限 8 字节（另一个会话也会被总量挡住）
    await assert.rejects(() => store.offer("s2", item("cc")), code("quota"));
    await store.release("s1", a.mediaRef);
    const c = await store.offer("s2", item("cccc"));
    // 全局引用上限 3
    await assert.rejects(() => store.offer("s3", item("d")), code("quota"));
    await store.release("s1", b.mediaRef);
    const d = await store.offer("s3", item("dddd"));
    // 单文件上限 4 字节
    await store.release("s2", c.mediaRef);
    await store.release("s3", d.mediaRef);
    await assert.rejects(() => store.offer("s2", item("12345")), code("media_size"));
    const e = await store.offer("s2", item("1234"));
    assert.equal(e.info.bytes, 4);

    // configure 可调整配额（并发/容量等）
    store.configure({ ...BASE_CONFIG, maxMediaBytes: 10, maxTotalBytes: 20, maxRefsPerSession: 4, maxRefsGlobal: 8 });
    const big = await store.offer("s2", item("1234567890"));
    assert.equal(big.info.bytes, 10);
  });
});

test("MediaStore：并发上限返回 busy，阻塞操作结束后恢复", async () => {
  await withTempStore(async (base) => {
    const root = join(base, "media");
    const store = new MediaStore({ root, config: { ...BASE_CONFIG, maxConcurrent: 1 } });
    await store.init();
    const offered = await store.offer("s1", payload("concurrency"));
    let markEntered!: () => void;
    const entered = new Promise<void>((resolve) => { markEntered = resolve; });
    let releaseGate!: () => void;
    const gate = new Promise<void>((resolve) => { releaseGate = resolve; });
    const running = store.use("s1", offered.mediaRef, async () => {
      markEntered();
      await gate;
      return "done";
    });
    await entered;
    await assert.rejects(() => store.offer("s2", payload("other")), code("busy"));
    await assert.rejects(() => store.read("s1", offered.mediaRef), code("busy"));
    releaseGate();
    assert.equal(await running, "done");
    // 结束后可继续操作
    assert.equal((await store.read("s1", offered.mediaRef)).bytes.toString("utf8"), "concurrency");
  });
});

test("MediaStore：clear 立即让旧引用失效，stop 停用并清理，init 只清理自有暂存文件", async () => {
  await withTempStore(async (base) => {
    const root = join(base, "media");
    await mkdir(root, { recursive: true });
    const stale = `omni_${"a".repeat(48)}.media`;
    await writeFile(join(root, stale), "stale");
    await writeFile(join(root, "keep.txt"), "user file");
    const store = new MediaStore({ root, config: BASE_CONFIG });
    await store.init();
    assert.equal(existsSync(join(root, stale)), false);
    assert.equal(existsSync(join(root, "keep.txt")), true);

    const a = await store.offer("s1", payload("a"));
    const b = await store.offer("s2", payload("b"));
    await store.clear();
    assert.deepEqual(store.summary(), { items: 0, bytes: 0 });
    assert.throws(() => store.describe("s1", a.mediaRef), code("media_unavailable"));
    assert.throws(() => store.describe("s2", b.mediaRef), code("media_unavailable"));
    assert.equal(existsSync(join(root, `${a.mediaRef}.media`)), false);
    assert.equal(existsSync(join(root, `${b.mediaRef}.media`)), false);

    const c = await store.offer("s1", payload("c"));
    assert.equal((await store.read("s1", c.mediaRef)).bytes.toString("utf8"), "c");
    await store.stop();
    assert.throws(() => store.describe("s1", c.mediaRef), code("media_unavailable"));
    await assert.rejects(() => store.offer("s1", payload("d")), code("stopped"));
    assert.deepEqual(store.summary(), { items: 0, bytes: 0 });
    await store.stop(); // 幂等
  });
});
