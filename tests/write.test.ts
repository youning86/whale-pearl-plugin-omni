/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { sanitize } from "../src/config.ts";
import {
  executeShell,
  editWorkspaceFile,
  listWorkspace,
  readWorkspaceFile,
  resolveWorkspacePath,
  workspaceRootOf,
  writeWorkspaceFile,
} from "../src/write.ts";

async function withWorkspace(fn: (dir: string) => Promise<void>, patch: Record<string, unknown> = {}): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omni-write-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("resolveWorkspacePath：相对/绝对路径都解析到工作区内并返回相对路径", async () => {
  await withWorkspace(async (dir) => {
    const rel = resolveWorkspacePath(dir, "scripts/a.ts");
    assert.equal(rel.full, resolve(dir, "scripts/a.ts"));
    assert.equal(rel.relativePath, "scripts/a.ts");
    assert.equal(rel.root, resolve(dir));

    const abs = resolveWorkspacePath(dir, join(dir, "notes", "b.md"));
    assert.equal(abs.full, resolve(dir, "notes", "b.md"));
    assert.equal(abs.relativePath, "notes/b.md");

    const dot = resolveWorkspacePath(dir, ".");
    assert.equal(dot.full, resolve(dir));
    assert.equal(dot.relativePath, ".");
  });
});

test("resolveWorkspacePath：拒绝越界、空路径、空字节", async () => {
  await withWorkspace(async (dir) => {
    const outside = resolve(dir, "..", "outside.txt");
    assert.throws(() => resolveWorkspacePath(dir, "../outside.txt"), /路径越界/);
    assert.throws(() => resolveWorkspacePath(dir, "a/../../outside.txt"), /路径越界/);
    assert.throws(() => resolveWorkspacePath(dir, outside), /路径越界/);
    assert.throws(() => resolveWorkspacePath(dir, "a/\0b"), /路径非法/);
    assert.throws(() => resolveWorkspacePath(dir, ""), /缺少 path/);
    // 仅前缀相同的兄弟目录不能绕过
    assert.throws(() => resolveWorkspacePath(dir, resolve(dir, "..", `${dir.split(/[\\/]/).pop()}-evil`, "x")), /路径越界/);
  });
});

test("workspaceRootOf：默认落到插件 data/workspace，相对路径相对插件目录，绝对路径保持", () => {
  const defaultRoot = workspaceRootOf("");
  assert.match(defaultRoot.replace(/\\/g, "/"), /\/data\/workspace$/);
  const abs = resolveWorkspacePath(join(resolve("."), "data", "workspace"), "x.txt");
  assert.match(abs.full.replace(/\\/g, "/"), /\/data\/workspace\/x\.txt$/);
  const custom = resolveWorkspacePath("rel-ws", "y.txt");
  assert.match(custom.full.replace(/\\/g, "/"), /\/rel-ws\/y\.txt$/);
});

test("write/read：写入自动创建父目录，读取返回相对路径与字节数", async () => {
  await withWorkspace(async (dir) => {
    const settings = sanitize({ workspaceRoot: dir });
    const written = await writeWorkspaceFile(settings, { path: "deep/nested/hello.txt", content: "你好 omni" });
    assert.equal(written.path, "deep/nested/hello.txt");
    assert.equal(written.bytes, Buffer.byteLength("你好 omni", "utf8"));
    const read = await readWorkspaceFile(settings, { path: "deep/nested/hello.txt" });
    assert.equal(read.content, "你好 omni");
    assert.equal(read.path, "deep/nested/hello.txt");
    assert.equal(read.bytes, written.bytes);
    assert.equal(read.truncated, false);
    const clipped = await readWorkspaceFile(settings, { path: "deep/nested/hello.txt", maxChars: 2 });
    assert.equal(clipped.content, "你好");
    assert.equal(clipped.truncated, true);
  });
});

test("write/read：格式与错误校验（内容类型、目录、不存在、超限、越界）", async () => {
  await withWorkspace(async (dir) => {
    const settings = { ...sanitize({ workspaceRoot: dir }), fileReadMaxBytes: 16 };
    await assert.rejects(() => writeWorkspaceFile(settings, { path: "a.txt", content: 123 }), /必须是字符串/);
    await assert.rejects(() => writeWorkspaceFile(settings, { path: "../evil.txt", content: "x" }), /路径越界/);
    await writeWorkspaceFile(settings, { path: "sub/a.txt", content: "short" });
    await assert.rejects(() => readWorkspaceFile(settings, { path: "sub" }), /是目录/);
    await assert.rejects(() => readWorkspaceFile(settings, { path: "missing.txt" }), /文件不存在/);
    await writeWorkspaceFile(settings, { path: "big.txt", content: "x".repeat(64) });
    await assert.rejects(() => readWorkspaceFile(settings, { path: "big.txt" }), /超过读取上限 16/);
  });
});

test("write/read：GBK 编码文本可回退解码", async () => {
  await withWorkspace(async (dir) => {
    // "中文" 的 GBK 字节
    await writeFile(join(dir, "gbk.txt"), Buffer.from([0xd6, 0xd0, 0xce, 0xc4]));
    const settings = sanitize({ workspaceRoot: dir });
    const read = await readWorkspaceFile(settings, { path: "gbk.txt" });
    assert.equal(read.content, "中文");
  });
});

test("editWorkspaceFile：唯一匹配替换，多处匹配要求 replaceAll，未找到/非法参数报错", async () => {
  await withWorkspace(async (dir) => {
    const settings = sanitize({ workspaceRoot: dir });
    await writeWorkspaceFile(settings, { path: "code.js", content: "const a = 1;\nconst b = 1;\n" });
    await assert.rejects(() => editWorkspaceFile(settings, { path: "code.js", oldText: "", newText: "x" }), /非空字符串/);
    await assert.rejects(() => editWorkspaceFile(settings, { path: "code.js", oldText: "a", newText: 1 }), /newText 必须是字符串/);
    await assert.rejects(() => editWorkspaceFile(settings, { path: "code.js", oldText: "a", newText: "a" }), /相同/);
    await assert.rejects(() => editWorkspaceFile(settings, { path: "code.js", oldText: "= 1", newText: "= 2" }), /匹配到 2 处/);
    await assert.rejects(() => editWorkspaceFile(settings, { path: "code.js", oldText: "nope", newText: "x" }), /未找到/);
    await assert.rejects(() => editWorkspaceFile(settings, { path: "missing.js", oldText: "a", newText: "b" }), /文件不存在/);

    const one = await editWorkspaceFile(settings, { path: "code.js", oldText: "const a = 1;", newText: "const a = 10;" });
    assert.equal(one.replacements, 1);
    assert.equal((await readWorkspaceFile(settings, { path: "code.js" })).content, "const a = 10;\nconst b = 1;\n");

    const all = await editWorkspaceFile(settings, { path: "code.js", oldText: " = 1", newText: " = 2", replaceAll: true });
    assert.equal(all.replacements, 2);
    assert.equal((await readWorkspaceFile(settings, { path: "code.js" })).content, "const a = 20;\nconst b = 2;\n");

    // newText 里的 $& / $1 按字面写入，不被 String.replace 当作特殊替换模式
    await writeWorkspaceFile(settings, { path: "tpl.js", content: "const s = `a`;" });
    await editWorkspaceFile(settings, { path: "tpl.js", oldText: "`a`", newText: "`$&-$1-b`" });
    assert.equal((await readWorkspaceFile(settings, { path: "tpl.js" })).content, "const s = `$&-$1-b`;");
  });
});

test("listWorkspace：列目录、递归深度、大小与路径越界", async () => {
  await withWorkspace(async (dir) => {
    const settings = sanitize({ workspaceRoot: dir });
    await writeWorkspaceFile(settings, { path: "root.txt", content: "root" });
    await writeWorkspaceFile(settings, { path: "sub/inner.txt", content: "inner!" });
    await writeWorkspaceFile(settings, { path: "sub/deep/leaf.txt", content: "x" });

    const shallow = await listWorkspace(settings, {});
    assert.equal(shallow.path, ".");
    const shallowPaths = shallow.entries.map((entry) => entry.path);
    assert.deepEqual(shallowPaths, ["sub", "root.txt"]);
    assert.equal(shallow.entries[0].type, "dir");
    assert.equal(shallow.entries[1].size, 4);
    assert.equal(shallow.truncated, false);

    const deep = await listWorkspace(settings, { depth: 3 });
    const deepPaths = deep.entries.map((entry) => entry.path);
    assert.deepEqual(deepPaths, ["sub", "sub/deep", "sub/deep/leaf.txt", "sub/inner.txt", "root.txt"]);

    const onlySub = await listWorkspace(settings, { path: "sub", depth: 1 });
    assert.equal(onlySub.path, "sub");
    assert.deepEqual(onlySub.entries.map((entry) => entry.path), ["sub/deep", "sub/inner.txt"]);

    await assert.rejects(() => listWorkspace(settings, { path: "root.txt" }), /不是目录/);
    await assert.rejects(() => listWorkspace(settings, { path: "nope" }), /目录不存在/);
    await assert.rejects(() => listWorkspace(settings, { path: "../" }), /路径越界/);
  });
});

test("executeShell：执行命令返回 stdout/stderr/退出码，cwd 限制在工作区", async () => {
  await withWorkspace(async (dir) => {
    const settings = sanitize({ workspaceRoot: dir, shellTimeoutMs: 20000 });
    const ok = await executeShell(settings, { command: "node -e \"console.log('hello-omni')\"" });
    assert.equal(ok.exitCode, 0);
    assert.match(ok.stdout, /hello-omni/);
    assert.equal(ok.stderr, "");
    assert.equal(ok.timedOut, false);
    assert.equal(ok.cwd, ".");

    const fail = await executeShell(settings, { command: "node -e \"console.error('err-line'); process.exit(3)\"" });
    assert.equal(fail.exitCode, 3);
    assert.match(fail.stderr, /err-line/);

    const cwd = await executeShell(settings, { command: "node -e \"console.log(process.cwd())\"", cwd: "nested/dir" });
    assert.equal(cwd.exitCode, 0);
    assert.equal(cwd.cwd, "nested/dir");
    assert.equal(resolve(cwd.stdout.trim()), resolve(dir, "nested", "dir"));

    await assert.rejects(() => executeShell(settings, { command: "echo x", cwd: "../" }), /路径越界/);
    await assert.rejects(() => executeShell(settings, { command: "   " }), /缺少参数 command/);
  });
});

test("executeShell：超时结束进程并标记 timedOut；大输出截断", async () => {
  await withWorkspace(async (dir) => {
    const settings = sanitize({ workspaceRoot: dir, shellTimeoutMs: 30000, shellMaxOutputChars: 1000 });
    const started = Date.now();
    const timeout = await executeShell(settings, { command: "node -e \"setTimeout(() => {}, 8000)\"", timeoutSeconds: 0.5 });
    assert.equal(timeout.timedOut, true);
    assert.ok(Date.now() - started < 6000, "超时应尽快返回");

    const noisy = await executeShell(settings, { command: "node -e \"console.log('x'.repeat(5000))\"" });
    assert.equal(noisy.exitCode, 0);
    assert.equal(noisy.truncated, true);
    assert.ok(noisy.stdout.length < 1200, "stdout 应被裁剪到上限附近");

    const controller = new AbortController();
    controller.abort();
    await assert.rejects(() => executeShell(settings, { command: "echo hi" }, { signal: controller.signal }), /已取消/);
  });
});
