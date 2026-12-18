/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import test from "node:test";
import {
  gitAdd,
  gitBranch,
  gitClone,
  gitCommit,
  gitDiff,
  gitInit,
  gitLog,
  gitRemote,
  gitShow,
  gitStatus,
  gitSwitch,
  gitSync,
  normalizeGitConfig,
  type BackendContext,
  type SystemProbe,
} from "../sub/git/git.ts";

const SYSTEM_OK = (await (async () => {
  const r = spawnSync("git", ["--version"], { encoding: "utf8", windowsHide: true });
  return r.status === 0;
})());

function ctxOf(workspaceRoot: string, patch: Record<string, unknown> = {}, probe?: (gitPath: string, signal?: AbortSignal) => Promise<SystemProbe>): BackendContext {
  return {
    config: normalizeGitConfig({ repoRoot: "repos", backend: "builtin", ...patch }),
    workspaceRoot,
    ...(probe ? { probe } : {}),
  };
}

async function withDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-orch-"));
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

test("git.ts 高层 API（内置后端）：init/status/add/commit/log/diff/show/branch/switch/remote 全流程", async () => {
  await withDir(async (dir) => {
    const ctx = ctxOf(dir, { defaultRepo: "demo", authorName: "默认作者", authorEmail: "default@local" });
    await assert.rejects(() => gitStatus({}, ctx), /不是 Git 仓库：demo/);
    await assert.rejects(() => gitInit({ repo: "../outside" }, ctx), /仓库路径越界/);
    await assert.rejects(() => gitInit({ repo: join(dir, "repos", "demo"), defaultBranch: "bad..x" }, ctx), /defaultBranch/);

    const init = await gitInit({ repo: "demo" }, ctx);
    assert.equal(init.status, undefined);
    assert.equal(init.backend, "builtin");
    assert.equal(init.repo, "demo");
    assert.equal(init.path, "demo");
    assert.equal(init.branch, "main");
    assert.equal(init.alreadyInitialized, false);
    assert.equal(existsSync(join(dir, "repos", "demo", ".git", "HEAD")), true);
    const initAgain = await gitInit({}, ctx);
    assert.equal(initAgain.repo, "demo");
    assert.equal(initAgain.alreadyInitialized, true);

    const repoDir = join(dir, "repos", "demo");
    await writeFiles(repoDir, { "README.md": "hello\n", "src/a.ts": "export const a = 1;\n" });
    let status = await gitStatus({}, ctx);
    assert.equal(status.backend, "builtin");
    assert.equal(status.repo, "demo");
    assert.equal(status.branch, "main");
    assert.equal(status.unborn, true);
    assert.deepEqual(status.untracked, ["README.md", "src/a.ts"]);

    const added = await gitAdd({ paths: ["."] }, ctx);
    assert.equal(added.backend, "builtin");
    assert.equal(added.repo, "demo");
    assert.equal(added.added, 2);
    assert.equal(added.stagedFiles, 2);
    assert.deepEqual(added.paths, ["."]);

    const diffStaged = await gitDiff({ staged: true, path: "README.md" }, ctx);
    assert.equal(diffStaged.backend, "builtin");
    assert.deepEqual(diffStaged.files, ["README.md"]);
    assert.equal(diffStaged.path, "README.md");
    assert.match(String(diffStaged.patch), /\+hello/);

    const committed = await gitCommit({ message: "初始提交" }, ctx);
    assert.equal(committed.backend, "builtin");
    assert.match(String(committed.hash), /^[0-9a-f]{40}$/);
    assert.equal(committed.branch, "main");
    assert.deepEqual(committed.author, { name: "默认作者", email: "default@local" });
    assert.deepEqual(committed.changes, { added: 2, modified: 0, deleted: 0 });

    await writeFile(join(repoDir, "README.md"), "hello\nworld\n");
    const diffWork = await gitDiff({}, ctx);
    assert.equal(diffWork.staged, false);
    assert.equal(diffWork.path, ".");
    assert.deepEqual(diffWork.files, ["README.md"]);
    assert.match(String(diffWork.patch), /\+world/);

    // 无暂存改动时提交报错；暂存后再次提交成功
    await assert.rejects(() => gitCommit({ message: "不应成功" }, ctx), /没有已暂存的改动/);
    await gitAdd({ paths: ["README.md"] }, ctx);
    const second = await gitCommit({ message: "第二次提交" }, ctx);
    assert.equal(second.branch, "main");
    assert.deepEqual(second.changes, { added: 0, modified: 1, deleted: 0 });
    assert.deepEqual(second.files, [{ status: "modified", path: "README.md" }]);
    status = await gitStatus({}, ctx);
    assert.equal(status.clean, true);
    const log = await gitLog({ limit: 5 }, ctx);
    assert.equal((log.commits as any[]).length, 2);
    assert.equal((log.commits as any[])[0].hash, second.hash);
  });
});

test("git.ts 高层 API（内置后端）：提交作者覆盖、日志、show、分支、切换、remote 与校验错误", async () => {
  await withDir(async (dir) => {
    const ctx = ctxOf(dir, { defaultRepo: "repo", authorName: "默认作者", authorEmail: "default@local", maxDiffChars: 5000 });
    await gitInit({ repo: "repo" }, ctx);
    const repoDir = join(dir, "repos", "repo");
    await writeFiles(repoDir, { "a.txt": "one\n" });
    await gitAdd({ paths: ["a.txt"] }, ctx);
    const first = await gitCommit({ message: "first", authorName: "自定义<作者>", authorEmail: "custom@local" }, ctx);
    assert.deepEqual(first.author, { name: "自定义作者", email: "custom@local" });

    await writeFiles(repoDir, { "a.txt": "one\ntwo\n", "b.txt": "bee\n" });
    await gitAdd({ paths: ["."] }, ctx);
    const second = await gitCommit({ message: "second\n\nbody" }, ctx);
    assert.deepEqual(second.author, { name: "默认作者", email: "default@local" });

    // 无暂存改动提交应报错
    await assert.rejects(() => gitCommit({ message: "nothing" }, ctx), /没有已暂存的改动/);

    const log = await gitLog({ limit: 1 }, ctx);
    assert.equal(log.backend, "builtin");
    assert.equal(log.repo, "repo");
    assert.equal(log.limit, 1);
    assert.equal((log.commits as any[]).length, 1);
    assert.equal((log.commits as any[])[0].hash, second.hash);
    const logAll = await gitLog({ ref: "main" }, ctx);
    assert.equal(logAll.limit, 10);
    assert.equal(logAll.ref, "main");
    assert.deepEqual((logAll.commits as any[]).map((commit) => commit.hash), [second.hash, first.hash]);
    await assert.rejects(() => gitLog({ limit: "abc" }, ctx), /limit 必须是/);
    await assert.rejects(() => gitLog({ ref: "--all" }, ctx), /不能以 - 开头/);

    const shown = await gitShow({ path: "a.txt" }, ctx);
    assert.equal(shown.backend, "builtin");
    assert.equal(shown.ref, "HEAD");
    assert.equal(shown.content, "one\ntwo\n");
    assert.equal(shown.truncated, false);
    const shownOld = await gitShow({ ref: first.hash, path: "a.txt" }, ctx);
    assert.equal(shownOld.content, "one\n");
    await assert.rejects(() => gitShow({}, ctx), /缺少 path/);
    await assert.rejects(() => gitShow({ path: "../a.txt" }, ctx), /不能包含 \.\./);
    await assert.rejects(() => gitShow({ path: "a.txt", ref: "--help" }, ctx), /不能以 - 开头/);
    await assert.rejects(() => gitShow({ path: "missing.txt" }, ctx), /找不到文件/);

    // 分支
    const branches0 = await gitBranch({ action: "list" }, ctx);
    assert.equal(branches0.current, "main");
    assert.equal(branches0.backend, "builtin");
    assert.deepEqual((branches0.branches as any[]).map((branch) => branch.name), ["main"]);
    const created = await gitBranch({ action: "create", name: "feature/x" }, ctx);
    assert.equal(created.branch, "feature/x");
    assert.equal(created.hash, second.hash);
    const list = await gitBranch({ action: "list" }, ctx);
    assert.deepEqual((list.branches as any[]).map((branch) => branch.name), ["feature/x", "main"]);
    const renamed = await gitBranch({ action: "rename", name: "feature/x", newName: "feature/y" }, ctx);
    assert.equal(renamed.to, "feature/y");
    await assert.rejects(() => gitBranch({ action: "delete", name: "main" }, ctx), /不能删除当前分支/);
    await assert.rejects(() => gitBranch({ action: "nope" }, ctx), /action 只支持/);
    await assert.rejects(() => gitBranch({ action: "create" }, ctx), /缺少 分支名/);
    await assert.rejects(() => gitBranch({ action: "rename", name: "main" }, ctx), /缺少 新分支名/);
    await assert.rejects(() => gitBranch({ action: "create", name: "x", startPoint: "--help" }, ctx), /不能以 - 开头/);

    // 切换
    const switched = await gitSwitch({ branch: "feature/y" }, ctx);
    assert.equal(switched.branch, "feature/y");
    assert.equal(switched.previous, "main");
    assert.equal(switched.create, false);
    const createdSwitch = await gitSwitch({ branch: "dev", create: true }, ctx);
    assert.equal(createdSwitch.created, true);
    assert.equal((await gitStatus({}, ctx)).branch, "dev");
    await assert.rejects(() => gitSwitch({ branch: "bad..name" }, ctx), /分支名/);
    await assert.rejects(() => gitSwitch({ branch: "nope" }, ctx), /分支不存在/);

    // remote
    assert.deepEqual((await gitRemote({}, ctx)).remotes, []);
    const remoteAdded = await gitRemote({ action: "add", name: "origin", url: "https://example.com/repo.git" }, ctx);
    assert.deepEqual(remoteAdded.remotes, [{ name: "origin", url: "https://example.com/repo.git" }]);
    await assert.rejects(() => gitRemote({ action: "add", name: "origin" }, ctx), /缺少远程仓库地址/);
    await assert.rejects(() => gitRemote({ action: "add", name: "bad name", url: "https://x" }, ctx), /remote 名称无效/);
    const remoteRemoved = await gitRemote({ action: "remove", name: "origin" }, ctx);
    assert.deepEqual(remoteRemoved.remotes, []);
    await assert.rejects(() => gitRemote({ action: "unknown" }, ctx), /action 只支持/);

    // 内置后端拒绝网络操作
    await assert.rejects(() => gitSync({ action: "push" }, ctx), /不支持 fetch \/ pull \/ push \/ clone/);
    await assert.rejects(() => gitClone({ url: "https://example.com/a.git", repo: "cloned" }, ctx), /不支持 fetch \/ pull \/ push \/ clone/);
    await assert.rejects(() => gitSync({ action: "merge" }, ctx), /action 只支持 fetch \/ pull \/ push/);
    await assert.rejects(() => gitSync({ action: "pull", setUpstream: true }, ctx), /只适用于 push/);
    await assert.rejects(() => gitSync({ action: "push", setUpstream: true, remote: "origin" }, ctx), /不支持 fetch \/ pull \/ push \/ clone/);
    await assert.rejects(() => gitAdd({ paths: [] }, ctx), /缺少参数 paths/);
    await assert.rejects(() => gitAdd({ paths: ["../x"] }, ctx), /不能包含 \.\./);
    await assert.rejects(() => gitAdd({ paths: [join(dir, "outside.txt")] }, ctx), /必须是仓库内相对路径/);
    await assert.rejects(() => gitCommit({}, ctx), /缺少参数 message/);
    await assert.rejects(() => gitDiff({ path: "../x" }, ctx), /不能包含 \.\./);
    await assert.rejects(() => gitClone({ url: "https://x", repo: "../escape" }, ctx), /仓库路径越界/);
    await assert.rejects(() => gitClone({ url: "https://x" }, ctx), /缺少参数 repo/);
  });
});

test("git.ts 后端选择：builtin 不探测；auto 探测失败回退 builtin；system 探测失败报错；取消信号", async () => {
  await withDir(async (dir) => {
    const okProbe = async (): Promise<SystemProbe> => ({ ok: true, version: "git version test" });
    const failProbe = async (): Promise<SystemProbe> => ({ ok: false, error: "ENOENT git" });

    // builtin：不探测（探测函数抛错也不应被调用）
    const builtinCtx = ctxOf(dir, { backend: "builtin" }, async () => { throw new Error("should not probe"); });
    const builtinInit = await gitInit({ repo: "b1" }, builtinCtx);
    assert.equal(builtinInit.backend, "builtin");

    // auto + 探测失败 → builtin
    const autoCtx = ctxOf(dir, { backend: "auto" }, failProbe);
    const autoInit = await gitInit({ repo: "a1" }, autoCtx);
    assert.equal(autoInit.backend, "builtin");
    const autoStatus = await gitStatus({ repo: "a1" }, autoCtx);
    assert.equal(autoStatus.backend, "builtin");

    // system + 探测失败 → 明确错误
    const sysFailCtx = ctxOf(dir, { backend: "system", gitPath: "no-such-git" }, failProbe);
    await assert.rejects(() => gitInit({ repo: "s1" }, sysFailCtx), /本机 Git 不可用（no-such-git）：ENOENT git/);
    await assert.rejects(() => gitStatus({ repo: "s1" }, sysFailCtx), /本机 Git 不可用/);

    // 取消信号
    const controller = new AbortController();
    controller.abort();
    const aborted: BackendContext = { ...ctxOf(dir, { backend: "auto" }, okProbe), signal: controller.signal };
    await assert.rejects(() => gitStatus({ repo: "a1" }, aborted), /已取消/);

    // auto + 探测成功 → 在测试注入下选 system（不实际执行系统命令，只验证 Init 之前的选择路径）：
    // 用不存在的仓库触发 system 的“不是 Git 仓库”错误，而不是 builtin 的缺少 .git 错误
    const sysCtx = ctxOf(dir, { backend: "auto" }, okProbe);
    await assert.rejects(() => gitStatus({ repo: "missing-system-repo" }, sysCtx), /不是 Git 仓库/);
  });
});

test("git.ts 高层 API（本机 git 后端）：init/commit/status/remote/push/clone 端到端", async (t) => {
  if (!SYSTEM_OK) { t.skip("本机没有 git"); return; }
  await withDir(async (dir) => {
    const ctx = ctxOf(dir, { backend: "system", gitPath: "git", defaultRepo: "src", maxDiffChars: 5000 });
    const init = await gitInit({}, ctx);
    assert.equal(init.backend, "system");
    assert.equal(init.repo, "src");
    assert.equal(init.branch, "main");
    assert.equal(init.alreadyInitialized, false);
    const again = await gitInit({}, ctx);
    assert.equal(again.alreadyInitialized, true);
    const srcDir = join(dir, "repos", "src");
    await writeFiles(srcDir, { "README.md": "hello\n" });
    const added = await gitAdd({ paths: ["."] }, ctx);
    assert.equal(added.backend, "system");
    assert.deepEqual(added.paths, ["."]);
    const committed = await gitCommit({ message: "first" }, ctx);
    assert.equal(committed.backend, "system");
    assert.match(String(committed.hash), /^[0-9a-f]{40}$/);
    assert.equal(committed.branch, "main");
    let status = await gitStatus({}, ctx);
    assert.equal(status.backend, "system");
    assert.equal(status.clean, true);
    assert.equal(status.head, committed.hash);
    const shown = await gitShow({ path: "README.md" }, ctx);
    assert.equal(shown.backend, "system");
    assert.equal(shown.content, "hello\n");
    const log = await gitLog({ limit: 5 }, ctx);
    assert.equal(log.backend, "system");
    assert.equal((log.commits as any[]).length, 1);
    const branches = await gitBranch({ action: "list" }, ctx);
    assert.equal(branches.backend, "system");
    assert.deepEqual((branches.branches as any[]).map((b) => b.name), ["main"]);

    // 本地裸仓库作为 remote：add → push -u → clone → status
    const bare = join(dir, "remote.git");
    const bareInit = spawnSync("git", ["init", "--bare", "-b", "main", bare], { encoding: "utf8", windowsHide: true });
    assert.equal(bareInit.status, 0, bareInit.stderr);
    const remoteAdded = await gitRemote({ action: "add", name: "origin", url: bare }, ctx);
    assert.equal(remoteAdded.backend, "system");
    assert.deepEqual(remoteAdded.remotes, [{ name: "origin", url: bare }]);
    const pushed = await gitSync({ action: "push", remote: "origin", branch: "main", setUpstream: true }, ctx);
    assert.equal(pushed.backend, "system");
    assert.equal(pushed.action, "push");
    assert.match(String(pushed.output), /main/);
    status = await gitStatus({}, ctx);
    assert.equal(status.upstream, "origin/main");
    assert.equal(status.ahead, 0);
    const clone = await gitClone({ url: bare, repo: "cloned" }, ctx);
    assert.equal(clone.backend, "system");
    assert.equal(clone.repo, "cloned");
    assert.equal(clone.path, "cloned");
    assert.equal(clone.branch, "main");
    const cloneStatus = await gitStatus({ repo: "cloned" }, ctx);
    assert.equal(cloneStatus.clean, true);
    assert.equal(cloneStatus.branch, "main");
    assert.equal((await readFile(join(dir, "repos", "cloned", "README.md"), "utf8")).replace(/\r\n/g, "\n"), "hello\n");
    // 重复克隆到非空目录
    await assert.rejects(() => gitClone({ url: bare, repo: "cloned" }, ctx), /非空/);
  });
});
