/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, unlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import { detectSystemGit, GIT_DEFAULTS, normalizeGitConfig } from "../sub/git/common.ts";
import * as s from "../sub/git/system.ts";

const SYSTEM = await detectSystemGit("git");
const SYSTEM_OK = SYSTEM.ok;

function runtime(patch: Record<string, unknown> = {}) {
  return s.runtimeFromConfig(normalizeGitConfig({ ...GIT_DEFAULTS, ...patch }), undefined);
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-system-"));
  try {
    await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

async function readText(path: string): Promise<string> {
  return (await readFile(path, "utf8")).replace(/\r\n/g, "\n");
}

async function writeFiles(root: string, files: Record<string, string | Buffer>): Promise<void> {
  for (const [path, content] of Object.entries(files)) {
    const full = join(root, ...path.split("/"));
    await mkdir(dirname(full), { recursive: true });
    await writeFile(full, content);
  }
}

function gitRaw(args: string[], cwd?: string) {
  const result = spawnSync("git", args, {
    encoding: "utf8",
    windowsHide: true,
    cwd,
    env: { ...process.env, GIT_TERMINAL_PROMPT: "0" },
  });
  return { code: result.status, stdout: result.stdout ?? "", stderr: result.stderr ?? "" };
}

test("system init/status/add/commit/log：完整本地流程与错误提示", async (t) => {
  if (!SYSTEM_OK) { t.skip("本机没有 git"); return; }
  await withDir(async (dir) => {
    const rt = runtime();
    const repo = join(dir, "repo");
    const init = await s.systemInit(rt, repo, "main");
    assert.deepEqual(init, { branch: "main", alreadyInitialized: false });
    const again = await s.systemInit(rt, repo, "trunk");
    assert.equal(again.branch, "main");
    assert.equal(again.alreadyInitialized, true);
    await assert.rejects(() => s.systemInit(rt, join(dir, "bad"), "bad..name"), /defaultBranch/);

    let status = await s.systemStatus(rt, repo);
    assert.equal(status.branch, "main");
    assert.equal(status.unborn, true);
    assert.equal(status.head, null);
    assert.equal(status.clean, true);
    assert.deepEqual(status.untracked, []);

    await assert.rejects(() => s.systemStatus(rt, join(dir, "not-a-repo")), /不是 Git 仓库/);
    await assert.rejects(() => s.systemCommit(rt, repo, { message: "x", authorName: "A", authorEmail: "a@e" }), /没有已暂存的改动/);

    await writeFiles(repo, { "a.txt": "one\n", "sub/b.txt": "two\n" });
    status = await s.systemStatus(rt, repo);
    assert.equal(status.clean, false);
    assert.deepEqual(status.untracked, ["a.txt", "sub/b.txt"]);
    const emptyDiff = await s.systemDiff(rt, repo, { staged: true, maxChars: 5000 });
    assert.equal(emptyDiff.patch, "");
    assert.deepEqual(emptyDiff.files, []);

    assert.deepEqual(await s.systemAdd(rt, repo, ["a.txt"]), { paths: ["a.txt"] });
    await assert.rejects(() => s.systemAdd(rt, repo, ["missing.txt"]), /git add 失败/);
    status = await s.systemStatus(rt, repo);
    assert.deepEqual(status.staged, [{ path: "a.txt", state: "added" }]);
    assert.deepEqual(status.untracked, ["sub/b.txt"]);
    await s.systemAdd(rt, repo, ["."]);
    const stagedDiff = await s.systemDiff(rt, repo, { staged: true, maxChars: 5000 });
    assert.deepEqual(stagedDiff.files, ["a.txt", "sub/b.txt"]);
    assert.match(stagedDiff.patch, /new file mode 100644/);
    assert.match(stagedDiff.patch, /\+one/);

    const first = await s.systemCommit(rt, repo, { message: "首次提交\n\nbody", authorName: "Sys", authorEmail: "sys@local" });
    assert.match(first.hash, /^[0-9a-f]{40}$/);
    assert.equal(first.shortHash, first.hash.slice(0, 7));
    assert.equal(first.branch, "main");
    assert.equal(first.detached, false);
    assert.deepEqual(first.author, { name: "Sys", email: "sys@local" });
    assert.deepEqual(first.changes, { added: 2, modified: 0, deleted: 0 });
    assert.deepEqual(first.files, [
      { status: "added", path: "a.txt" },
      { status: "added", path: "sub/b.txt" },
    ]);
    assert.ok(!Number.isNaN(Date.parse(first.date)));
    await assert.rejects(() => s.systemCommit(rt, repo, { message: "again", authorName: "Sys", authorEmail: "sys@local" }), /没有已暂存的改动/);

    status = await s.systemStatus(rt, repo);
    assert.equal(status.clean, true);
    assert.equal(status.unborn, false);
    assert.equal(status.head, first.hash);
    assert.deepEqual(status.staged, []);
    assert.deepEqual(status.unstaged, []);
    assert.deepEqual(status.untracked, []);

    let log = await s.systemLog(rt, repo, { limit: 5 });
    assert.equal(log.commits.length, 1);
    assert.equal(log.commits[0].hash, first.hash);
    assert.equal(log.commits[0].subject, "首次提交");
    assert.equal(log.commits[0].body, "body");
    assert.deepEqual(log.commits[0].parents, []);
    assert.equal(log.head, first.hash);
    assert.equal(log.branch, "main");

    // 第二次提交：修改 + 删除 + 新增
    await writeFiles(repo, { "a.txt": "one\nmore\n", "c.txt": "new\n" });
    await unlink(join(repo, "sub", "b.txt"));
    await s.systemAdd(rt, repo, ["."]);
    status = await s.systemStatus(rt, repo);
    assert.deepEqual(status.staged, [
      { path: "a.txt", state: "modified" },
      { path: "c.txt", state: "added" },
      { path: "sub/b.txt", state: "deleted" },
    ]);
    const second = await s.systemCommit(rt, repo, { message: "second", authorName: "Sys", authorEmail: "sys@local" });
    assert.deepEqual(second.changes, { added: 1, modified: 1, deleted: 1 });
    assert.deepEqual(second.files, [
      { status: "modified", path: "a.txt" },
      { status: "added", path: "c.txt" },
      { status: "deleted", path: "sub/b.txt" },
    ]);
    log = await s.systemLog(rt, repo, { limit: 10 });
    assert.deepEqual(log.commits.map((commit) => commit.hash), [second.hash, first.hash]);
    assert.deepEqual(log.commits[0].parents, [first.hash]);
    log = await s.systemLog(rt, repo, { limit: 1, ref: first.hash });
    assert.deepEqual(log.commits.map((commit) => commit.hash), [first.hash]);
    await assert.rejects(() => s.systemLog(rt, repo, { ref: "--all" }), /不能以 - 开头/);
    await assert.rejects(() => s.systemLog(rt, repo, { ref: "no-such-ref" }), /git log 失败/);

    // 空仓库 log 返回空列表
    const emptyRepo = join(dir, "empty");
    await s.systemInit(rt, emptyRepo, "main");
    const emptyLog = await s.systemLog(rt, emptyRepo);
    assert.deepEqual(emptyLog.commits, []);
    assert.equal(emptyLog.unborn, true);

    // 取消信号
    const controller = new AbortController();
    controller.abort();
    const abortedRt = s.runtimeFromConfig(normalizeGitConfig({ gitPath: "git" }), controller.signal);
    await assert.rejects(() => s.systemStatus(abortedRt, repo), /已取消/);
  });
});

test("system diff/show：已暂存/未暂存/路径过滤/截断与文件读取", async (t) => {
  if (!SYSTEM_OK) { t.skip("本机没有 git"); return; }
  await withDir(async (dir) => {
    const rt = runtime({ maxDiffChars: 40 });
    const repo = join(dir, "repo");
    await s.systemInit(rt, repo, "main");
    await writeFiles(repo, { "a.txt": "line1\nline2\nline3\nline4\nline5\nline6\n", "b.txt": "bee\n" });
    await s.systemAdd(rt, repo, ["."]);
    const first = await s.systemCommit(rt, repo, { message: "base", authorName: "Sys", authorEmail: "sys@local" });

    const shown = await s.systemShow(rt, repo, { path: "b.txt", maxChars: 100 });
    assert.equal(shown.ref, "HEAD");
    assert.equal(shown.content, "bee\n");
    assert.equal(shown.bytes, 4);
    assert.equal(shown.truncated, false);
    assert.match(shown.sha, /^[0-9a-f]{40}$/);
    const old = await s.systemShow(rt, repo, { ref: first.hash, path: "a.txt", maxChars: 100 });
    assert.equal(old.content, "line1\nline2\nline3\nline4\nline5\nline6\n");
    await assert.rejects(() => s.systemShow(rt, repo, { path: "nope.txt", maxChars: 100 }), /git show 失败/);
    await assert.rejects(() => s.systemShow(rt, repo, { path: "a.txt", maxChars: 5, ref: "--bad" }), /不能以 - 开头/);

    await writeFiles(repo, { "a.txt": "line1\nLINE2\nline3\nline4\nline5\nline6\nline7\n" });
    let diff = await s.systemDiff(rt, repo, { maxChars: 5000 });
    assert.equal(diff.staged, false);
    assert.equal(diff.truncated, false);
    assert.deepEqual(diff.files, ["a.txt"]);
    assert.match(diff.patch, /-line2/);
    assert.match(diff.patch, /\+LINE2/);
    assert.match(diff.patch, /\+line7/);

    const filtered = await s.systemDiff(rt, repo, { path: "a.txt", maxChars: 5000 });
    assert.deepEqual(filtered.files, ["a.txt"]);
    const none = await s.systemDiff(rt, repo, { path: "b.txt", maxChars: 5000 });
    assert.equal(none.patch, "");
    assert.deepEqual(none.files, []);

    const cut = await s.systemDiff(rt, repo, { maxChars: 40 });
    assert.equal(cut.truncated, true);
    assert.equal(cut.patch.length, 40);

    await s.systemAdd(rt, repo, ["a.txt"]);
    const afterStage = await s.systemDiff(rt, repo, { maxChars: 5000 });
    assert.equal(afterStage.patch, "");
    const staged = await s.systemDiff(rt, repo, { staged: true, maxChars: 5000 });
    assert.deepEqual(staged.files, ["a.txt"]);
    assert.match(staged.patch, /\+LINE2/);

    // 二进制文件
    await s.systemCommit(rt, repo, { message: "staged", authorName: "Sys", authorEmail: "sys@local" });
    await writeFiles(repo, { "bin.dat": Buffer.from([0, 1, 2, 3]) });
    await s.systemAdd(rt, repo, ["bin.dat"]);
    await s.systemCommit(rt, repo, { message: "bin", authorName: "Sys", authorEmail: "sys@local" });
    await writeFiles(repo, { "bin.dat": Buffer.from([0, 9, 8, 7]) });
    const binDiff = await s.systemDiff(rt, repo, { maxChars: 5000 });
    assert.deepEqual(binDiff.files, ["bin.dat"]);
    assert.match(binDiff.patch, /Binary files a\/bin\.dat and b\/bin\.dat differ/);
    await assert.rejects(() => s.systemShow(rt, repo, { path: "bin.dat", maxChars: 100 }), /二进制内容/);
    // show 截断
    const small = await s.systemShow(rt, repo, { path: "a.txt", maxChars: 5 });
    assert.equal(small.content, "line1");
    assert.equal(small.truncated, true);
  });
});

test("system branch/switch：分支管理与切换、脏工作区拒绝", async (t) => {
  if (!SYSTEM_OK) { t.skip("本机没有 git"); return; }
  await withDir(async (dir) => {
    const rt = runtime();
    const repo = join(dir, "repo");
    await s.systemInit(rt, repo, "main");
    await writeFiles(repo, { "a.txt": "v1\n", "b.txt": "b\n" });
    await s.systemAdd(rt, repo, ["a.txt", "b.txt"]);
    const base = await s.systemCommit(rt, repo, { message: "base", authorName: "Sys", authorEmail: "sys@local" });

    let list = await s.systemBranch(rt, repo, { action: "list" });
    assert.equal(list.current, "main");
    assert.equal(list.detached, false);
    assert.deepEqual(list.branches, [{ name: "main", hash: base.hash, current: true }]);

    await s.systemBranch(rt, repo, { action: "create", name: "feature/x" });
    await assert.rejects(() => s.systemBranch(rt, repo, { action: "create", name: "feature/x" }), /git branch 失败/);
    await assert.rejects(() => s.systemBranch(rt, repo, { action: "create", name: "bad..name" }), /分支名/);
    list = await s.systemBranch(rt, repo, { action: "list" });
    assert.deepEqual(list.branches.map((branch: any) => branch.name), ["feature/x", "main"]);
    assert.equal(list.branches.find((branch: any) => branch.name === "main").current, true);
    assert.equal(list.branches.find((branch: any) => branch.name === "feature/x").hash, base.hash);

    // 切到 feature/x 提交，用 main 无法直接删除未合并分支
    const switched = await s.systemSwitch(rt, repo, { branch: "feature/x" });
    assert.equal(switched.branch, "feature/x");
    assert.equal(switched.previous, "main");
    assert.equal(switched.created, false);
    await writeFile(join(repo, "a.txt"), "feature\n");
    await s.systemAdd(rt, repo, ["a.txt"]);
    const featureCommit = await s.systemCommit(rt, repo, { message: "feature", authorName: "Sys", authorEmail: "sys@local" });
    assert.equal(featureCommit.branch, "feature/x");
    // 会被目标分支覆盖的未提交修改阻止切换（a.txt 在 main 上内容不同）
    await writeFile(join(repo, "a.txt"), "dirty-feature\n");
    await assert.rejects(() => s.systemSwitch(rt, repo, { branch: "main" }), /git switch 失败/);
    await writeFile(join(repo, "a.txt"), "feature\n");
    // 不影响切换的脏文件允许被 git 带到目标分支
    await writeFile(join(repo, "b.txt"), "b-local\n");
    const back = await s.systemSwitch(rt, repo, { branch: "main" });
    assert.equal(await readText(join(repo, "b.txt")), "b-local\n");
    await writeFile(join(repo, "b.txt"), "b\n");
    assert.equal(back.branch, "main");
    assert.equal(back.previous, "feature/x");
    assert.equal(await readText(join(repo, "a.txt")), "v1\n");
    assert.equal((await s.systemStatus(rt, repo)).clean, true);

    await assert.rejects(() => s.systemSwitch(rt, repo, { branch: "nope" }), /git switch 失败/);
    const same = await s.systemSwitch(rt, repo, { branch: "main" });
    assert.equal(same.branch, "main");
    const created = await s.systemSwitch(rt, repo, { branch: "dev", create: true });
    assert.equal(created.created, true);
    assert.equal((await s.systemStatus(rt, repo)).branch, "dev");
    await s.systemSwitch(rt, repo, { branch: "main" });

    await assert.rejects(() => s.systemBranch(rt, repo, { action: "delete", name: "main" }), /git branch 失败/);
    await assert.rejects(() => s.systemBranch(rt, repo, { action: "delete", name: "feature/x" }), /尚未合并/);
    const forced = await s.systemBranch(rt, repo, { action: "delete", name: "feature/x", force: true });
    assert.equal(forced.deleted, true);
    const renamed = await s.systemBranch(rt, repo, { action: "rename", name: "dev", newName: "dev2" });
    assert.equal(renamed.from, "dev");
    assert.equal(renamed.to, "dev2");
    list = await s.systemBranch(rt, repo, { action: "list" });
    assert.deepEqual(list.branches.map((branch: any) => branch.name), ["dev2", "main"]);
    await assert.rejects(() => s.systemBranch(rt, repo, { action: "rename", name: "dev2", newName: "dev2" }), /相同/);
  });
});

test("system remote/sync/clone：本地裸仓库作为远程完成 push/clone/pull/fetch", async (t) => {
  if (!SYSTEM_OK) { t.skip("本机没有 git"); return; }
  await withDir(async (dir) => {
    const rt = runtime({ authorName: "SyncBot", authorEmail: "sync@local" });
    const root = join(dir, "repos");
    await mkdir(root, { recursive: true });
    const bare = join(dir, "bare.git");
    const bareInit = gitRaw(["init", "--bare", "-b", "main", bare]);
    assert.equal(bareInit.code, 0, bareInit.stderr);

    const work = join(root, "work");
    await s.systemInit(rt, work, "main");
    await writeFiles(work, { "README.md": "v1\n" });
    await s.systemAdd(rt, work, ["."]);
    await s.systemCommit(rt, work, { message: "initial", authorName: "SyncBot", authorEmail: "sync@local" });

    assert.deepEqual(await s.systemRemoteMutate(rt, work, { action: "list" }), { action: "list", remotes: [] });
    await assert.rejects(() => s.systemRemoteMutate(rt, work, { action: "add", name: "origin", url: "-bad" }), /不能以 - 开头/);
    const added = await s.systemRemoteMutate(rt, work, { action: "add", name: "origin", url: bare });
    assert.deepEqual(added.remotes, [{ name: "origin", url: bare }]);
    await assert.rejects(() => s.systemRemoteMutate(rt, work, { action: "add", name: "origin", url: bare }), /git remote add 失败/);
    await assert.rejects(() => s.systemRemoteMutate(rt, work, { action: "remove", name: "missing" }), /git remote remove 失败/);

    // setUpstream 校验
    await assert.rejects(() => s.systemSync(rt, work, { action: "pull", setUpstream: true }), /只适用于 push/);
    await assert.rejects(() => s.systemSync(rt, work, { action: "push", setUpstream: true }), /需要同时指定 remote/);
    await assert.rejects(() => s.systemSync(rt, work, { action: "fetch", remote: "-bad" }), /remote 名称/);
    await assert.rejects(() => s.systemSync(rt, work, { action: "merge" as any }), /只支持 fetch \/ pull \/ push/);

    const pushed = await s.systemSync(rt, work, { action: "push", remote: "origin", branch: "main", setUpstream: true });
    assert.equal(pushed.action, "push");
    assert.equal(pushed.remote, "origin");
    assert.equal(pushed.branch, "main");
    assert.match(pushed.output, /main/);
    let status = await s.systemStatus(rt, work);
    assert.equal(status.upstream, "origin/main");
    assert.equal(status.ahead, 0);

    // 推送到不存在的远程报错
    await assert.rejects(() => s.systemSync(rt, work, { action: "fetch", remote: "nope" }), /git fetch 失败/);

    // clone
    await assert.rejects(() => s.systemClone(rt, { repoRoot: root, url: "-bad", targetDir: join(root, "x"), relativePath: "x" }), /不能以 - 开头/);
    const clone = await s.systemClone(rt, { repoRoot: root, url: bare, targetDir: join(root, "clone"), relativePath: "clone" });
    assert.equal(clone.path, "clone");
    assert.equal(clone.full, join(root, "clone"));
    assert.equal(clone.url, bare);
    assert.equal(clone.branch, "main");
    assert.equal(await readText(join(root, "clone", "README.md")), "v1\n");
    status = await s.systemStatus(rt, join(root, "clone"));
    assert.equal(status.clean, true);
    assert.equal(status.branch, "main");

    // 非空目标拒绝克隆
    await assert.rejects(
      () => s.systemClone(rt, { repoRoot: root, url: bare, targetDir: join(root, "clone"), relativePath: "clone" }),
      /非空/,
    );
    // 嵌套目标目录会自动创建父目录
    const nested = await s.systemClone(rt, { repoRoot: root, url: bare, targetDir: join(root, "nested", "deep", "clone2"), relativePath: "nested/deep/clone2" });
    assert.equal(nested.path, "nested/deep/clone2");
    assert.equal(existsSync(join(root, "nested", "deep", "clone2", ".git")), true);

    // 在 clone 中提交并 push，原仓库 pull 后拿到更新
    const cloneDir = join(root, "clone");
    await writeFile(join(cloneDir, "README.md"), "v2 from clone\n");
    await s.systemAdd(rt, cloneDir, ["README.md"]);
    await s.systemCommit(rt, cloneDir, { message: "clone update", authorName: "SyncBot", authorEmail: "sync@local" });
    const clonePush = await s.systemSync(rt, cloneDir, { action: "push" });
    assert.equal(clonePush.action, "push");
    assert.match(clonePush.output, /main/);
    const pulled = await s.systemSync(rt, work, { action: "pull" });
    assert.equal(pulled.action, "pull");
    assert.equal(await readText(join(work, "README.md")), "v2 from clone\n");
    const fetched = await s.systemSync(rt, work, { action: "fetch", remote: "origin" });
    assert.equal(fetched.action, "fetch");
    assert.equal(typeof fetched.output, "string");

    // 远程配置移除
    const removed = await s.systemRemoteMutate(rt, work, { action: "remove", name: "origin" });
    assert.deepEqual(removed.remotes, []);
  });
});
