/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { lstat, mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import * as b from "../sub/git/builtin.ts";
import { detectSystemGit } from "../sub/git/common.ts";

const GIT_AVAILABLE = (await detectSystemGit("git")).ok;

function gitCli(dir: string, args: string[], env: Record<string, string> = {}) {
  const result = spawnSync("git", ["-C", dir, ...args], {
    encoding: "utf8",
    windowsHide: true,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0", ...env },
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-builtin-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function writeFiles(root: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, ...path.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch {
    return false;
  }
}

/* ================================ init / status / ignore ================================ */

test("builtin init：创建 .git 结构、幂等、已有文件保留；非目录 .git 被拒绝", async () => {
  await withDir(async (dir) => {
    await assert.rejects(() => b.builtinStatus(dir), /不是 Git 仓库/);
    await writeFiles(dir, { "hello.txt": "hi" });
    const first = await b.builtinInit(dir, "main");
    assert.deepEqual(first, { branch: "main", alreadyInitialized: false });
    const gitDir = join(dir, ".git");
    assert.equal(existsSync(join(gitDir, "HEAD")), true);
    assert.equal(existsSync(join(gitDir, "objects", "info")), true);
    assert.equal(existsSync(join(gitDir, "refs", "heads")), true);
    assert.equal((await readFile(join(gitDir, "HEAD"), "utf8")).trim(), "ref: refs/heads/main");
    assert.match(await readFile(join(gitDir, "config"), "utf8"), /\[core\]/);
    const second = await b.builtinInit(dir, "trunk");
    assert.deepEqual(second, { branch: "main", alreadyInitialized: true });
    await assert.rejects(() => b.builtinInit(dir, "bad..branch"), /defaultBranch/);
    const status = await b.builtinStatus(dir);
    assert.equal(status.branch, "main");
    assert.equal(status.detached, false);
    assert.equal(status.unborn, true);
    assert.equal(status.head, null);
    assert.equal(status.clean, false);
    assert.deepEqual(status.untracked, ["hello.txt"]);
    assert.deepEqual(status.staged, []);
    assert.deepEqual(status.unstaged, []);
  });
});

test("builtin：.git 为文件（worktree）时给出明确错误", async () => {
  await withDir(async (dir) => {
    await writeFile(join(dir, ".git"), "gitdir: ../elsewhere\n");
    await assert.rejects(() => b.builtinStatus(dir), /不支持 \.git 为文件的仓库/);
    assert.equal(await b.isBuiltinRepoDirectory(dir), "file");
    await assert.rejects(() => b.builtinInit(dir, "main"), /\.git 不是目录/);
  });
});

test("builtin status：遵循 .gitignore（目录、glob、否定规则、嵌套 .gitignore）", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    await writeFiles(dir, {
      ".gitignore": ["# comment", "node_modules/", "*.log", "!keep.log", "build/", "docs/*.tmp", "**/cache/"].join("\n") + "\n",
      "node_modules/pkg/index.js": "x",
      "debug.log": "x",
      "keep.log": "keep",
      "important.ignored.log": "x",
      "src/app.ts": "export {};",
      "src/keep.log": "keep",
      "src/err.log": "x",
      "build/out.txt": "x",
      "docs/a.tmp": "x",
      "docs/a.txt": "doc",
      "packages/a/cache/c.txt": "x",
      "sub/.gitignore": "ignored.txt\n",
      "sub/ignored.txt": "x",
      "sub/kept.txt": "kept",
      "root.txt": "root",
    });
    const status = await b.builtinStatus(dir);
    assert.deepEqual(status.untracked, [
      ".gitignore",
      "docs/a.txt",
      "keep.log",
      "root.txt",
      "src/app.ts",
      "src/keep.log",
      "sub/.gitignore",
      "sub/kept.txt",
    ]);
    assert.equal(status.clean, false);
    assert.equal(status.unborn, true);
  });
});

test("builtin add：显式文件/目录/全部、修改、删除、缺失路径与已跟踪的忽略文件", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    await writeFiles(dir, {
      ".gitignore": "secret.txt\n",
      "a.txt": "a1",
      "dir/b.txt": "b1",
      "dir/c.txt": "c1",
      "secret.txt": "s1",
    });
    let result = await b.builtinAdd(dir, ["a.txt"]);
    assert.deepEqual(result, { stagedFiles: 1, added: 1, modified: 0, removed: 0, unchanged: 0 });
    result = await b.builtinAdd(dir, ["dir"]);
    assert.deepEqual(result, { stagedFiles: 3, added: 2, modified: 0, removed: 0, unchanged: 0 });
    let status = await b.builtinStatus(dir);
    assert.deepEqual(status.staged.map((item) => item.path), ["a.txt", "dir/b.txt", "dir/c.txt"]);
    assert.ok(status.staged.every((item) => item.state === "added"));
    // 被忽略的未跟踪文件不会出现在 untracked 列表中（与 git status 一致）
    assert.deepEqual(status.untracked, [".gitignore"]);

    await writeFile(join(dir, "a.txt"), "a2");
    result = await b.builtinAdd(dir, ["a.txt"]);
    assert.deepEqual(result, { stagedFiles: 3, added: 0, modified: 1, removed: 0, unchanged: 0 });

    await unlink(join(dir, "dir", "b.txt"));
    result = await b.builtinAdd(dir, ["dir"]);
    assert.deepEqual(result, { stagedFiles: 2, added: 0, modified: 0, removed: 1, unchanged: 1 });

    await assert.rejects(() => b.builtinAdd(dir, ["missing.txt"]), /pathspec 不匹配任何文件/);

    // 忽略文件被显式 add 后应被跟踪，且后续 add "." 仍会更新其修改
    result = await b.builtinAdd(dir, ["secret.txt"]);
    assert.deepEqual(result, { stagedFiles: 3, added: 1, modified: 0, removed: 0, unchanged: 0 });
    await writeFile(join(dir, "secret.txt"), "s2");
    result = await b.builtinAdd(dir, ["."]);
    assert.equal(result.modified, 1, "修改的已跟踪忽略文件仍被更新");
    assert.equal(result.unchanged, 2);
    assert.equal(result.added, 1, ".gitignore 会随 add . 加入暂存");

    // 删除已跟踪文件后 add "." 暂存删除
    await unlink(join(dir, "a.txt"));
    result = await b.builtinAdd(dir, ["."]);
    assert.equal(result.removed, 1);
    assert.equal(result.stagedFiles, 3);
    status = await b.builtinStatus(dir);
    assert.deepEqual(status.staged, [
      { path: ".gitignore", state: "added" },
      { path: "dir/c.txt", state: "added" },
      { path: "secret.txt", state: "added" },
    ]);
    // a.txt 曾被跟踪但从未提交，因此 index 中移除后工作区消失，不产生 staged 删除
    assert.deepEqual(status.unstaged, []);
  });
});

/* ================================ commit / log / show ================================ */

test("builtin commit/log/show：初始提交、后续提交、作者信息、多行信息与路径查询", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    const emptyLog = await b.builtinLog(dir);
    assert.deepEqual(emptyLog.commits, []);
    assert.equal(emptyLog.unborn, true);
    await assert.rejects(() => b.builtinCommit(dir, { message: "x", authorName: "A", authorEmail: "a@e" }), /没有已暂存的改动/);
    await assert.rejects(() => b.builtinCommit(dir, { message: "  ", authorName: "A", authorEmail: "a@e" }), /缺少提交信息/);

    await writeFiles(dir, { "a.txt": "one\n" });
    await b.builtinAdd(dir, ["."]);
    const first = await b.builtinCommit(dir, { message: "初始提交", authorName: " Alice ", authorEmail: "alice@example.com" });
    assert.match(first.hash, /^[0-9a-f]{40}$/);
    assert.equal(first.shortHash, first.hash.slice(0, 7));
    assert.equal(first.branch, "main");
    assert.equal(first.detached, false);
    assert.equal(first.message, "初始提交");
    assert.deepEqual(first.author, { name: "Alice", email: "alice@example.com" });
    assert.deepEqual(first.changes, { added: 1, modified: 0, deleted: 0 });
    assert.deepEqual(first.files, [{ status: "added", path: "a.txt" }]);
    assert.ok(!Number.isNaN(Date.parse(first.date)));

    await assert.rejects(() => b.builtinCommit(dir, { message: "again", authorName: "A", authorEmail: "a@e" }), /没有已暂存的改动/);

    await writeFiles(dir, {
      "a.txt": "one\ntwo\n",
      "b.txt": "bee\n",
      "bin.dat": Buffer.from([0, 1, 2, 3, 0]),
    });
    await b.builtinAdd(dir, ["."]);
    const second = await b.builtinCommit(dir, { message: "第二次提交\n\n详细说明 body", authorName: "Bob", authorEmail: "bob@example.com" });
    assert.deepEqual(second.changes, { added: 2, modified: 1, deleted: 0 });
    assert.deepEqual(second.files, [
      { status: "modified", path: "a.txt" },
      { status: "added", path: "b.txt" },
      { status: "added", path: "bin.dat" },
    ]);

    const status = await b.builtinStatus(dir);
    assert.equal(status.clean, true);
    assert.equal(status.unborn, false);
    assert.equal(status.head, second.hash);

    const log = await b.builtinLog(dir, { limit: 10 });
    assert.equal(log.branch, "main");
    assert.equal(log.head, second.hash);
    assert.equal(log.commits.length, 2);
    assert.equal(log.commits[0].hash, second.hash);
    assert.deepEqual(log.commits[0].parents, [first.hash]);
    assert.equal(log.commits[0].subject, "第二次提交");
    assert.equal(log.commits[0].body, "详细说明 body");
    assert.equal(log.commits[0].message, "第二次提交\n\n详细说明 body");
    assert.deepEqual(log.commits[0].author, { name: "Bob", email: "bob@example.com" });
    assert.equal(log.commits[1].hash, first.hash);
    assert.deepEqual(log.commits[1].parents, []);
    assert.equal(log.commits[1].subject, "初始提交");

    const one = await b.builtinLog(dir, { limit: 1 });
    assert.equal(one.commits.length, 1);
    assert.equal(one.commits[0].hash, second.hash);
    const fromFirst = await b.builtinLog(dir, { ref: first.hash });
    assert.deepEqual(fromFirst.commits.map((commit) => commit.hash), [first.hash]);
    const shortRef = await b.builtinLog(dir, { ref: first.hash.slice(0, 8) });
    assert.deepEqual(shortRef.commits.map((commit) => commit.hash), [first.hash]);
    const fromBranch = await b.builtinLog(dir, { ref: "main" });
    assert.deepEqual(fromBranch.commits.map((commit) => commit.hash), [second.hash, first.hash]);
    await assert.rejects(() => b.builtinLog(dir, { ref: "no-such-branch" }), /找不到引用或提交/);

    const shown = await b.builtinShow(dir, { path: "b.txt", maxChars: 100 });
    assert.equal(shown.ref, "HEAD");
    assert.equal(shown.path, "b.txt");
    assert.equal(shown.content, "bee\n");
    assert.equal(shown.bytes, 4);
    assert.equal(shown.truncated, false);
    assert.match(shown.sha, /^[0-9a-f]{40}$/);

    const old = await b.builtinShow(dir, { ref: first.hash, path: "a.txt", maxChars: 100 });
    assert.equal(old.content, "one\n");
    assert.equal(old.bytes, 4);
    const cut = await b.builtinShow(dir, { path: "a.txt", maxChars: 3 });
    assert.equal(cut.content, "one");
    assert.equal(cut.truncated, true);
    await assert.rejects(() => b.builtinShow(dir, { path: "nope.txt", maxChars: 100 }), /找不到文件/);
    await assert.rejects(() => b.builtinShow(dir, { path: "bin.dat", maxChars: 100 }), /二进制内容/);
  });
});

/* ================================ diff ================================ */

test("builtin diff：未暂存/已暂存/路径过滤/删除/二进制/截断", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    await writeFiles(dir, {
      "a.txt": "line1\nline2\nline3\nline4\nline5\nline6\nline7\nline8\n",
      "t.txt": "untracked original\n",
    });
    await b.builtinAdd(dir, ["."]);
    await b.builtinCommit(dir, { message: "base", authorName: "A", authorEmail: "a@e" });
    assert.deepEqual(await b.builtinDiff(dir, { maxChars: 5000 }), { patch: "", truncated: false, files: [], staged: false });

    await writeFiles(dir, {
      "a.txt": "line1\nLINE2\nline3\nline4\nline6\nline7\nline8\nline9\n",
      "s.txt": "staged content\n",
    });
    await b.builtinAdd(dir, ["s.txt"]);
    await writeFiles(dir, { "u.txt": "untracked\n" });

    const unstaged = await b.builtinDiff(dir, { maxChars: 5000 });
    assert.equal(unstaged.staged, false);
    assert.equal(unstaged.truncated, false);
    assert.deepEqual(unstaged.files, ["a.txt"]);
    assert.match(unstaged.patch, /diff --git a\/a\.txt b\/a\.txt/);
    assert.match(unstaged.patch, /--- a\/a\.txt/);
    assert.match(unstaged.patch, /\+\+\+ b\/a\.txt/);
    assert.match(unstaged.patch, /-line2\n/);
    assert.match(unstaged.patch, /\+LINE2/);
    assert.match(unstaged.patch, /-line5/);
    assert.match(unstaged.patch, /\+line9/);
    assert.match(unstaged.patch, /@@ -\d+,\d+ \+\d+,\d+ @@/);
    assert.equal(unstaged.patch.includes("s.txt"), false);

    const staged = await b.builtinDiff(dir, { staged: true, maxChars: 5000 });
    assert.equal(staged.staged, true);
    assert.deepEqual(staged.files, ["s.txt"]);
    assert.match(staged.patch, /new file mode 100644/);
    assert.match(staged.patch, /--- \/dev\/null/);
    assert.match(staged.patch, /\+\+\+ b\/s\.txt/);
    assert.match(staged.patch, /@@ -0,0 \+1,1 @@/);
    assert.match(staged.patch, /\+staged content/);
    assert.equal(staged.patch.includes("a.txt"), false);

    const filtered = await b.builtinDiff(dir, { staged: true, path: "s.txt", maxChars: 5000 });
    assert.deepEqual(filtered.files, ["s.txt"]);
    assert.equal(filtered.patch.includes("s.txt"), true);
    assert.deepEqual((await b.builtinDiff(dir, { staged: true, path: "nope.txt", maxChars: 5000 })).files, []);
    assert.deepEqual((await b.builtinDiff(dir, { path: "a.txt", maxChars: 5000 })).files, ["a.txt"]);

    await b.builtinAdd(dir, ["a.txt"]);
    const afterStage = await b.builtinDiff(dir, { maxChars: 5000 });
    assert.equal(afterStage.patch, "");
    assert.deepEqual(afterStage.files, []);
    const stagedNow = await b.builtinDiff(dir, { staged: true, maxChars: 5000 });
    assert.deepEqual(stagedNow.files, ["a.txt", "s.txt"]);

    await b.builtinAdd(dir, ["."]);
    await b.builtinCommit(dir, { message: "changes", authorName: "A", authorEmail: "a@e" });

    // 二进制修改
    await writeFiles(dir, { "bin.dat": Buffer.from([0, 1, 2]), "latin.dat": Buffer.from("hello\n") });
    await b.builtinAdd(dir, ["."]);
    await b.builtinCommit(dir, { message: "bin", authorName: "A", authorEmail: "a@e" });
    await writeFiles(dir, { "bin.dat": Buffer.from([0, 9, 2, 3]) });
    const binaryDiff = await b.builtinDiff(dir, { maxChars: 5000 });
    assert.deepEqual(binaryDiff.files, ["bin.dat"]);
    assert.match(binaryDiff.patch, /Binary files a\/bin\.dat and b\/bin\.dat differ/);

    // 删除文件
    await unlink(join(dir, "t.txt"));
    const deleted = await b.builtinDiff(dir, { maxChars: 5000 });
    assert.equal(deleted.files.includes("t.txt"), true);
    assert.match(deleted.patch, /deleted file mode 100644/);
    assert.match(deleted.patch, /--- a\/t\.txt/);
    assert.match(deleted.patch, /\+\+\+ \/dev\/null/);
    assert.match(deleted.patch, /-untracked original/);

    // 截断
    await writeFiles(dir, { "a.txt": Array.from({ length: 40 }, (_, i) => `new line ${i}`).join("\n") + "\n" });
    const truncated = await b.builtinDiff(dir, { maxChars: 40 });
    assert.equal(truncated.truncated, true);
    assert.equal(truncated.patch.length, 40);
  });
});

/* ================================ branch / switch ================================ */

test("builtin branch：列表/创建/重命名/删除（当前分支、未合并需 force、合并可直接删）", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    await writeFiles(dir, { "a.txt": "base\n" });
    await b.builtinAdd(dir, ["."]);
    const base = await b.builtinCommit(dir, { message: "base", authorName: "A", authorEmail: "a@e" });

    let list = await b.builtinBranchList(dir);
    assert.equal(list.current, "main");
    assert.equal(list.detached, false);
    assert.deepEqual(list.branches, [{ name: "main", hash: base.hash, current: true }]);

    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "create", name: "bad..name" }), /分支名/);
    const created = await b.builtinBranchMutate(dir, { action: "create", name: "feature/x" });
    assert.deepEqual(created, { action: "create", branch: "feature/x", hash: base.hash });
    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "create", name: "feature/x" }), /分支已存在/);
    // 指定 startPoint
    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "create", name: "bad-start", startPoint: "--help" }), /不能以 - 开头/);
    const fromStart = await b.builtinBranchMutate(dir, { action: "create", name: "copy", startPoint: base.hash.slice(0, 7) });
    assert.equal((fromStart as any).hash, base.hash);

    // 在 feature/x 上提交一个 main 没有的提交
    await b.builtinSwitch(dir, { branch: "feature/x" });
    await writeFiles(dir, { "a.txt": "feature\n" });
    await b.builtinAdd(dir, ["."]);
    const featureCommit = await b.builtinCommit(dir, { message: "feature", authorName: "A", authorEmail: "a@e" });
    await b.builtinSwitch(dir, { branch: "main" });

    list = await b.builtinBranchList(dir);
    assert.equal(list.current, "main");
    assert.deepEqual(list.branches, [
      { name: "copy", hash: base.hash, current: false },
      { name: "feature/x", hash: featureCommit.hash, current: false },
      { name: "main", hash: base.hash, current: true },
    ]);

    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "delete", name: "main" }), /不能删除当前分支/);
    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "delete", name: "nope" }), /分支不存在/);
    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "delete", name: "feature/x" }), /尚未合并/);
    const forced = await b.builtinBranchMutate(dir, { action: "delete", name: "feature/x", force: true });
    assert.deepEqual(forced, { action: "delete", branch: "feature/x", hash: featureCommit.hash, deleted: true });
    // copy 与 main 指向同一提交（已合并），无需 force
    const mergedDelete = await b.builtinBranchMutate(dir, { action: "delete", name: "copy" });
    assert.equal((mergedDelete as any).deleted, true);

    // 重命名当前分支与非当前分支
    await b.builtinBranchMutate(dir, { action: "create", name: "side" });
    await b.builtinBranchMutate(dir, { action: "create", name: "side2" });
    const renamedSide = await b.builtinBranchMutate(dir, { action: "rename", name: "side", newName: "side-renamed" });
    assert.deepEqual(renamedSide, { action: "rename", from: "side", to: "side-renamed", hash: base.hash, current: false });
    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "rename", name: "side2", newName: "side-renamed" }), /目标分支已存在/);
    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "rename", name: "side2", newName: "side2" }), /相同/);
    const renamedCurrent = await b.builtinBranchMutate(dir, { action: "rename", name: "main", newName: "trunk" });
    assert.deepEqual(renamedCurrent, { action: "rename", from: "main", to: "trunk", hash: base.hash, current: true });
    list = await b.builtinBranchList(dir);
    assert.equal(list.current, "trunk");
    assert.deepEqual(list.branches.map((branch) => branch.name), ["side-renamed", "side2", "trunk"]);
    assert.equal((await b.builtinStatus(dir)).branch, "trunk");
  });
});

test("builtin switch：切换分支更新工作区/index，未提交改动与未跟踪覆盖被拒绝，create 新建切换", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    await writeFiles(dir, { "keep.txt": "v1\n", "modify.txt": "base\n", "remove.txt": "old\n" });
    await b.builtinAdd(dir, ["."]);
    await b.builtinCommit(dir, { message: "main base", authorName: "A", authorEmail: "a@e" });

    // create 新建并切换
    const dev = await b.builtinSwitch(dir, { branch: "dev", create: true });
    assert.equal(dev.branch, "dev");
    assert.equal(dev.previous, "main");
    assert.equal(dev.created, true);
    assert.equal((await b.builtinStatus(dir)).branch, "dev");
    await assert.rejects(() => b.builtinSwitch(dir, { branch: "dev", create: true }), /分支已存在/);
    await assert.rejects(() => b.builtinSwitch(dir, { branch: "bad..name" }), /分支名/);
    await assert.rejects(() => b.builtinSwitch(dir, { branch: "nope" }), /分支不存在/);
    const same = await b.builtinSwitch(dir, { branch: "dev" });
    assert.equal(same.unchanged, true);

    // 在 dev 上做提交：新增 dev.txt、修改 modify.txt、删除 remove.txt
    await writeFiles(dir, { "dev.txt": "dev only\n", "modify.txt": "dev changed\n" });
    await unlink(join(dir, "remove.txt"));
    await b.builtinAdd(dir, ["."]);
    const devCommit = await b.builtinCommit(dir, { message: "dev work", authorName: "A", authorEmail: "a@e" });
    assert.deepEqual(devCommit.changes, { added: 1, modified: 1, deleted: 1 });
    assert.equal((await b.builtinStatus(dir)).clean, true);

    // 未提交的已跟踪修改阻止切换
    await writeFile(join(dir, "keep.txt"), "dirty\n");
    await assert.rejects(() => b.builtinSwitch(dir, { branch: "main" }), /未提交的改动/);
    // 已暂存修改同样阻止切换
    await b.builtinAdd(dir, ["keep.txt"]);
    await assert.rejects(() => b.builtinSwitch(dir, { branch: "main" }), /已暂存的改动/);
    await b.builtinCommit(dir, { message: "dev edit keep", authorName: "A", authorEmail: "a@e" });
    // 未跟踪文件不影响切换（不冲突时）
    await writeFile(join(dir, "dev-only-untracked.txt"), "untracked\n");

    // dev -> main：dev.txt 删除、modify/remove 恢复、keep 恢复为 v1
    const toMain = await b.builtinSwitch(dir, { branch: "main" });
    assert.equal(toMain.branch, "main");
    assert.equal(toMain.previous, "dev");
    assert.equal(toMain.created, false);
    assert.equal(toMain.changed?.added, 1);
    assert.equal(toMain.changed?.modified, 2);
    assert.equal(toMain.changed?.deleted, 1);
    assert.equal(await exists(join(dir, "dev.txt")), false);
    assert.equal(await readFile(join(dir, "modify.txt"), "utf8"), "base\n");
    assert.equal(await readFile(join(dir, "remove.txt"), "utf8"), "old\n");
    assert.equal(await readFile(join(dir, "keep.txt"), "utf8"), "v1\n");
    assert.equal(await exists(join(dir, "dev-only-untracked.txt")), true);
    let status = await b.builtinStatus(dir);
    assert.equal(status.clean, false, "未跟踪文件保留，因此 clean=false");
    assert.deepEqual(status.untracked, ["dev-only-untracked.txt"]);
    assert.deepEqual(status.staged, []);
    assert.deepEqual(status.unstaged, []);
    assert.equal(status.head, (await b.builtinLog(dir, { limit: 1 })).commits[0].hash);

    // main -> dev：恢复 dev.txt、modify 变 dev changed、remove 删除、keep 变 dev 版本
    const backDev = await b.builtinSwitch(dir, { branch: "dev" });
    assert.equal(backDev.branch, "dev");
    assert.equal(backDev.previous, "main");
    assert.equal(await readFile(join(dir, "dev.txt"), "utf8"), "dev only\n");
    assert.equal(await readFile(join(dir, "modify.txt"), "utf8"), "dev changed\n");
    assert.equal(await exists(join(dir, "remove.txt")), false);
    assert.equal(await readFile(join(dir, "keep.txt"), "utf8"), "dirty\n");
    status = await b.builtinStatus(dir);
    assert.equal(status.clean, false);
    assert.deepEqual(status.untracked, ["dev-only-untracked.txt"]);
    assert.deepEqual(status.staged, []);
    assert.deepEqual(status.unstaged, []);
    assert.equal(status.branch, "dev");

    // 未跟踪文件会被目标分支覆盖时拒绝
    await b.builtinSwitch(dir, { branch: "main" });
    await writeFile(join(dir, "dev-only-untracked.txt"), "local file\n");
    // dev 分支没有 dev-only-untracked.txt；先在一个新分支上跟踪同名文件
    await b.builtinSwitch(dir, { branch: "conflict", create: true });
    await b.builtinAdd(dir, ["dev-only-untracked.txt"]);
    await b.builtinCommit(dir, { message: "track untracked", authorName: "A", authorEmail: "a@e" });
    await b.builtinSwitch(dir, { branch: "main" });
    await writeFile(join(dir, "dev-only-untracked.txt"), "different local\n");
    await assert.rejects(() => b.builtinSwitch(dir, { branch: "conflict" }), /未跟踪文件会被覆盖/);
    assert.equal((await b.builtinStatus(dir)).branch, "main");
    await unlink(join(dir, "dev-only-untracked.txt"));
    const toConflict = await b.builtinSwitch(dir, { branch: "conflict" });
    assert.equal(toConflict.branch, "conflict");
    assert.equal(await readFile(join(dir, "dev-only-untracked.txt"), "utf8"), "local file\n");
    assert.equal((await b.builtinStatus(dir)).clean, true);
  });
});

test("builtin switch：尚无提交的仓库 create 新分支可切换；已有提交时创建需从 HEAD 复制", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    const fresh = await b.builtinSwitch(dir, { branch: "work", create: true });
    assert.equal(fresh.branch, "work");
    assert.equal(fresh.created, true);
    assert.equal((await b.builtinStatus(dir)).branch, "work");
    assert.equal((await b.builtinStatus(dir)).unborn, true);
    await assert.rejects(() => b.builtinBranchMutate(dir, { action: "create", name: "other" }), /还没有任何提交/);
    await writeFiles(dir, { "a.txt": "a\n" });
    await b.builtinAdd(dir, ["."]);
    const commit = await b.builtinCommit(dir, { message: "first", authorName: "A", authorEmail: "a@e" });
    const created = await b.builtinBranchMutate(dir, { action: "create", name: "other" });
    assert.equal((created as any).hash, commit.hash);
  });
});

/* ================================ remote ================================ */

test("builtin remote：本地配置 add/list/remove 与校验", async () => {
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    assert.deepEqual(await b.builtinRemoteMutate(dir, { action: "list" }), { action: "list", remotes: [] });
    const added = await b.builtinRemoteMutate(dir, { action: "add", name: "origin", url: "https://example.com/a.git" });
    assert.deepEqual(added.remotes, [{ name: "origin", url: "https://example.com/a.git" }]);
    assert.equal(added.name, "origin");
    assert.equal(added.url, "https://example.com/a.git");
    const added2 = await b.builtinRemoteMutate(dir, { action: "add", name: "up", url: "C:\\repos\\bare.git" });
    assert.deepEqual(added2.remotes, [
      { name: "origin", url: "https://example.com/a.git" },
      { name: "up", url: "C:\\repos\\bare.git" },
    ]);
    await assert.rejects(() => b.builtinRemoteMutate(dir, { action: "add", name: "origin", url: "https://x.test/b.git" }), /已存在/);
    await assert.rejects(() => b.builtinRemoteMutate(dir, { action: "add", name: "-bad", url: "https://x.test" }), /remote 名称无效/);
    await assert.rejects(() => b.builtinRemoteMutate(dir, { action: "add", name: "badname", url: "-upload-pack=x" }), /不能以 - 开头/);
    await assert.rejects(() => b.builtinRemoteMutate(dir, { action: "remove", name: "missing" }), /不存在/);
    const removed = await b.builtinRemoteMutate(dir, { action: "remove", name: "up" });
    assert.deepEqual(removed.remotes, [{ name: "origin", url: "https://example.com/a.git" }]);
    const config = await readFile(join(dir, ".git", "config"), "utf8");
    assert.match(config, /\[remote "origin"\]/);
    assert.match(config, /\turl = https:\/\/example\.com\/a\.git/);
    assert.match(config, /\tfetch = \+refs\/heads\/\*:refs\/remotes\/origin\/\*/);
    assert.equal(config.includes('"up"'), false);
  });
});

/* ================================ 与本机 git 的互操作 ================================ */

test("互操作：内置 Git 创建的仓库可被本机 git 正常读取（fsck/status/log/ls-files）", async (t) => {
  if (!GIT_AVAILABLE) {
    t.skip("本机没有 git");
    return;
  }
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    await writeFiles(dir, {
      "README.md": "# 测试仓库\n",
      "src/deep/main.ts": "export const x = 1;\n",
      "foo.bar": "dot file\n",
      "foo/inner.txt": "dir file\n",
      "中文/文件.txt": "内容\n",
      "empty.txt": "",
      "run.sh": "#!/bin/sh\necho hi\n",
    });
    await b.builtinAdd(dir, ["."]);
    const first = await b.builtinCommit(dir, { message: "initial", authorName: "内置", authorEmail: "builtin@local" });
    const addResult = await b.builtinAdd(dir, ["."]);
    assert.equal(addResult.unchanged, 7);

    await writeFiles(dir, { "README.md": "# 测试仓库\n更新\n", "new/dir/file.txt": "new\n" });
    await b.builtinAdd(dir, ["."]);
    const second = await b.builtinCommit(dir, { message: "second", authorName: "内置", authorEmail: "builtin@local" });
    await b.builtinBranchMutate(dir, { action: "create", name: "topic" });
    await b.builtinSwitch(dir, { branch: "topic" });

    const fsck = gitCli(dir, ["fsck", "--full"]);
    assert.equal(fsck.code, 0, fsck.stderr);
    const status = gitCli(dir, ["status", "--porcelain=v1", "--branch"]);
    assert.equal(status.code, 0, status.stderr);
    assert.equal(status.stdout.trim(), "## topic");
    const log = gitCli(dir, ["log", "--format=%H %s"]);
    assert.equal(log.code, 0, log.stderr);
    assert.deepEqual(log.stdout.trim().split("\n"), [`${second.hash} second`, `${first.hash} initial`]);
    const lsFiles = gitCli(dir, ["ls-files", "-s", "-z"]);
    assert.equal(lsFiles.code, 0, lsFiles.stderr);
    const tracked = lsFiles.stdout.split("\0").filter(Boolean).map((line) => line.split("\t")[1]).sort();
    assert.deepEqual(tracked, ["README.md", "empty.txt", "foo.bar", "foo/inner.txt", "new/dir/file.txt", "run.sh", "src/deep/main.ts", "中文/文件.txt"].sort());
    const readme = gitCli(dir, ["show", "HEAD:README.md"]);
    assert.equal(readme.stdout, "# 测试仓库\n更新\n");
    const branches = gitCli(dir, ["branch", "--format=%(refname:short)"]);
    assert.deepEqual(branches.stdout.trim().split(/\r?\n/).sort(), ["main", "topic"]);
    const config = gitCli(dir, ["config", "--list"]);
    assert.equal(config.code, 0);
  });
});

test("互操作：本机 git 创建的仓库可被内置 Git 读取（status/log/show/diff/branch/annotated tag/packed-refs）", async (t) => {
  if (!GIT_AVAILABLE) {
    t.skip("本机没有 git");
    return;
  }
  await withDir(async (dir) => {
    const init = gitCli(dir, ["init", "-b", "main"]);
    assert.equal(init.code, 0, init.stderr);
    await writeFiles(dir, { "a.txt": "one\n", "dir/b.txt": "two\n" });
    assert.equal(gitCli(dir, ["add", "."]).code, 0);
    const commit1 = gitCli(dir, ["commit", "-m", "sys first"], { GIT_AUTHOR_NAME: "Sys", GIT_AUTHOR_EMAIL: "sys@local", GIT_COMMITTER_NAME: "Sys", GIT_COMMITTER_EMAIL: "sys@local" });
    assert.equal(commit1.code, 0, commit1.stderr);
    const sysHead = gitCli(dir, ["rev-parse", "HEAD"]).stdout.trim();
    assert.equal(gitCli(dir, ["tag", "-a", "v1", "-m", "release v1"]).code, 0);
    assert.equal(gitCli(dir, ["branch", "packed-branch"]).code, 0);
    assert.equal(gitCli(dir, ["pack-refs", "--all"]).code, 0);
    assert.equal(existsSync(join(dir, ".git", "refs", "heads", "main")), false);
    assert.equal(existsSync(join(dir, ".git", "packed-refs")), true);

    let status = await b.builtinStatus(dir);
    assert.equal(status.clean, true);
    assert.equal(status.branch, "main");
    assert.equal(status.head, sysHead);

    // packed-refs 中的分支可被列出、读取日志；重命名/删除会同步清理 packed-refs
    const list = await b.builtinBranchList(dir);
    assert.deepEqual(list.branches.map((branch) => branch.name), ["main", "packed-branch"]);
    assert.ok(list.branches.every((branch) => branch.hash === sysHead));
    const log = await b.builtinLog(dir, { ref: "packed-branch" });
    assert.equal(log.commits[0].subject, "sys first");
    // 注解标签剥离到提交
    const tagLog = await b.builtinLog(dir, { ref: "v1" });
    assert.equal(tagLog.commits[0].hash, sysHead);
    await b.builtinBranchMutate(dir, { action: "rename", name: "packed-branch", newName: "renamed-branch" });
    const gitBranches = gitCli(dir, ["branch", "--format=%(refname:short)"]).stdout.trim().split(/\r?\n/).sort();
    assert.deepEqual(gitBranches, ["main", "renamed-branch"]);
    const packedAfterRename = gitCli(dir, ["show-ref", "--verify", "refs/heads/packed-branch"]);
    assert.notEqual(packedAfterRename.code, 0);

    // 工作区与暂存改动混合
    await writeFiles(dir, { "a.txt": "one\ntwo\n", "new.txt": "new\n" });
    assert.equal(gitCli(dir, ["add", "new.txt"]).code, 0);
    status = await b.builtinStatus(dir);
    assert.deepEqual(status.staged, [{ path: "new.txt", state: "added" }]);
    assert.deepEqual(status.unstaged, [{ path: "a.txt", state: "modified" }]);
    assert.deepEqual(status.untracked, []);

    const diff = await b.builtinDiff(dir, { maxChars: 5000 });
    assert.deepEqual(diff.files, ["a.txt"]);
    const stagedDiff = await b.builtinDiff(dir, { staged: true, maxChars: 5000 });
    assert.deepEqual(stagedDiff.files, ["new.txt"]);
    const show = await b.builtinShow(dir, { ref: "HEAD", path: "dir/b.txt", maxChars: 100 });
    assert.equal(show.content, "two\n");
    const showTag = await b.builtinShow(dir, { ref: "v1", path: "a.txt", maxChars: 100 });
    assert.equal(showTag.content, "one\n");

    // 取消暂存 new.txt 后 status 应显示未跟踪
    assert.equal(gitCli(dir, ["rm", "--cached", "new.txt"]).code, 0);
    status = await b.builtinStatus(dir);
    assert.deepEqual(status.staged, []);
    assert.deepEqual(status.untracked, ["new.txt"]);
  });
});

test("互操作：内置 Git 修改索引/提交/切换后，本机 git 仍报告干净状态", async (t) => {
  if (!GIT_AVAILABLE) {
    t.skip("本机没有 git");
    return;
  }
  await withDir(async (dir) => {
    const init = gitCli(dir, ["init", "-b", "main"]);
    assert.equal(init.code, 0, init.stderr);
    await writeFiles(dir, { "a.txt": "v1\n", "b.txt": "b\n" });
    assert.equal(gitCli(dir, ["add", "."]).code, 0);
    assert.equal(gitCli(dir, ["commit", "-m", "init"], { GIT_AUTHOR_NAME: "Sys", GIT_AUTHOR_EMAIL: "sys@local", GIT_COMMITTER_NAME: "Sys", GIT_COMMITTER_EMAIL: "sys@local" }).code, 0);

    // 用内置 Git 修改并提交
    await writeFiles(dir, { "a.txt": "v2\n", "c.txt": "c\n" });
    await b.builtinAdd(dir, ["."]);
    const statusAfterAdd = gitCli(dir, ["status", "--porcelain=v1"]);
    assert.equal(statusAfterAdd.code, 0, statusAfterAdd.stderr);
    assert.deepEqual(statusAfterAdd.stdout.trim().split(/\r?\n/).sort(), ["A  c.txt", "M  a.txt"]);
    const commit = await b.builtinCommit(dir, { message: "builtin commit", authorName: "Bi", authorEmail: "bi@local" });
    const gitStatus = gitCli(dir, ["status", "--porcelain=v1", "--branch"]);
    assert.equal(gitStatus.stdout.trim(), "## main");
    assert.equal(gitCli(dir, ["rev-parse", "HEAD"]).stdout.trim(), commit.hash);
    assert.equal(gitCli(dir, ["fsck", "--full"]).code, 0);

    // 内置 Git 切换分支：本机 git 看到干净工作区与预期文件内容
    await b.builtinSwitch(dir, { branch: "dev", create: true });
    await writeFiles(dir, { "a.txt": "dev\n" });
    await b.builtinAdd(dir, ["."]);
    await b.builtinCommit(dir, { message: "dev", authorName: "Bi", authorEmail: "bi@local" });
    const sw = await b.builtinSwitch(dir, { branch: "main" });
    assert.equal(sw.branch, "main");
    assert.equal(await readFile(join(dir, "a.txt"), "utf8"), "v2\n");
    const clean = gitCli(dir, ["status", "--porcelain=v1", "--branch"]);
    assert.equal(clean.stdout.trim(), "## main");
    assert.equal(gitCli(dir, ["diff", "--quiet"]).code, 0);
    assert.equal(gitCli(dir, ["diff", "--cached", "--quiet"]).code, 0);
  });
});

test("内置 Git 限制：packed 对象（git gc 后）给出明确错误提示改用 system/auto", async (t) => {
  if (!GIT_AVAILABLE) {
    t.skip("本机没有 git");
    return;
  }
  await withDir(async (dir) => {
    await b.builtinInit(dir, "main");
    await writeFiles(dir, { "a.txt": "hello\n" });
    await b.builtinAdd(dir, ["."]);
    const commit = await b.builtinCommit(dir, { message: "to pack", authorName: "A", authorEmail: "a@e" });
    const gc = gitCli(dir, ["gc", "--aggressive", "--prune=now"]);
    assert.equal(gc.code, 0, gc.stderr);
    // 松散对象被收入 packfile 后，内置实现无法读取
    await assert.rejects(
      () => b.builtinShow(dir, { path: "a.txt", maxChars: 100 }),
      /packfile|松散对象/,
    );
    await assert.rejects(
      () => b.builtinLog(dir, { ref: commit.hash }),
      /packfile|松散对象/,
    );
  });
});
