/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { resolve } from "node:path";
import test from "node:test";
import {
  chooseBackend,
  detectSystemGit,
  GIT_DEFAULTS,
  normalizeGitConfig,
  normalizeRepoRelativePath,
  resolveRepoInside,
  resolveRepoRoot,
  validateBranchName,
  validateRemoteName,
  validateRemoteUrl,
} from "../sub/git/common.ts";
import { parseNameStatusZ, parsePorcelainStatus, runtimeFromConfig, validateRefArg } from "../sub/git/system.ts";

test("normalizeGitConfig：默认值与非法字段回退", () => {
  assert.deepEqual(normalizeGitConfig(undefined), GIT_DEFAULTS);
  assert.equal(GIT_DEFAULTS.backend, "auto");
  assert.equal(GIT_DEFAULTS.gitPath, "", "默认留空：优先使用工具管理下载的 Git");
  assert.equal(GIT_DEFAULTS.repoRoot, "");
  assert.equal(GIT_DEFAULTS.defaultRepo, ".");
  assert.equal(GIT_DEFAULTS.defaultBranch, "main");
  assert.equal(GIT_DEFAULTS.authorName, "WhaleLife");
  assert.equal(GIT_DEFAULTS.authorEmail, "whalelife@local");

  const custom = normalizeGitConfig({
    enabled: false,
    backend: "BUILTIN",
    gitPath: "  D:\\Git\\bin\\git.exe ",
    repoRoot: "repos",
    defaultRepo: "../escape",
    defaultBranch: "bad..branch",
    authorName: " A<B>\n ",
    authorEmail: "a b@example.com",
    timeoutMs: 10,
    networkTimeoutMs: 999999999,
    maxDiffChars: 1,
    maxOutputChars: 9999999,
  });
  assert.equal(custom.enabled, false);
  assert.equal(custom.backend, "builtin");
  assert.equal(custom.gitPath, "D:\\Git\\bin\\git.exe");
  assert.equal(custom.repoRoot, "repos");
  assert.equal(custom.defaultRepo, ".");
  assert.equal(custom.defaultBranch, "main");
  assert.equal(custom.authorName, "AB");
  assert.equal(custom.authorEmail, "ab@example.com");
  assert.equal(custom.timeoutMs, 1000);
  assert.equal(custom.networkTimeoutMs, 3600000);
  assert.equal(custom.maxDiffChars, 1000);
  assert.equal(custom.maxOutputChars, 100000);

  assert.equal(normalizeGitConfig({ backend: "weird" }).backend, "auto");
  assert.equal(normalizeGitConfig({ gitPath: "   " }).gitPath, "");
  assert.equal(normalizeGitConfig({ defaultRepo: "./sub//dir/" }).defaultRepo, "sub/dir");
  assert.equal(normalizeGitConfig({ authorName: "  " }).authorName, "WhaleLife");
});

test("validateBranchName：接受常见与 Unicode 分支名，拒绝非法格式", () => {
  for (const name of ["main", "feature/login", "release-1.2.3", "修复/中文分支", "a_b.c-d"]) {
    assert.equal(validateBranchName(name), name);
  }
  for (const bad of ["", "   ", "-x", "--help", "a..b", "a b", "a~1", "a^", "a:b", "a?", "a*", "a[1", "a\\b", "/a", "a/", "a.", ".a", "a//b", "a/.hidden", "a.lock", "x.lock/y", "@", "a@{b}", "a".repeat(201), 123]) {
    assert.throws(() => validateBranchName(bad), /分支名|branch|缺少|过长|非法|无效/, String(bad));
  }
});

test("validateRemoteName / validateRemoteUrl：校验名称与地址", () => {
  assert.equal(validateRemoteName("origin"), "origin");
  assert.equal(validateRemoteName("up_stream-1.0"), "up_stream-1.0");
  for (const bad of ["", "-origin", "a b", "a/b", "a:b", "a?b", "中文", "a".repeat(82)]) {
    assert.throws(() => validateRemoteName(bad), /remote 名称/, String(bad));
  }
  assert.equal(validateRemoteUrl("https://example.com/a.git"), "https://example.com/a.git");
  assert.equal(validateRemoteUrl("git@github.com:a/b.git"), "git@github.com:a/b.git");
  assert.equal(validateRemoteUrl("C:\\repos\\bare.git"), "C:\\repos\\bare.git");
  for (const bad of ["", "  ", "-upload-pack=evil", "bad\nurl", "x".repeat(2001)]) {
    assert.throws(() => validateRemoteUrl(bad), /url|地址/, String(bad || "empty"));
  }
});

test("normalizeRepoRelativePath：规范化相对路径并拒绝越界/绝对路径/空字节", () => {
  assert.equal(normalizeRepoRelativePath("a/b.txt"), "a/b.txt");
  assert.equal(normalizeRepoRelativePath("./a//b/./c.txt"), "a/b/c.txt");
  assert.throws(() => normalizeRepoRelativePath("./a//b/../c.txt"), /不能包含 \.\./);
  assert.equal(normalizeRepoRelativePath("a\\b\\c.txt"), "a/b/c.txt");
  assert.equal(normalizeRepoRelativePath(".", { allowDot: true }), ".");
  assert.equal(normalizeRepoRelativePath("", { allowDot: true }), ".");
  assert.throws(() => normalizeRepoRelativePath(""), /缺少 path/);
  assert.throws(() => normalizeRepoRelativePath("."), /不能为空/);
  for (const bad of ["../a", "a/../../b", "/etc/passwd", "\\windows", "C:a", "C:/a", "a\0b", "a/b:c"]) {
    assert.throws(() => normalizeRepoRelativePath(bad), /路径|非法|不能包含|必须是/, JSON.stringify(bad));
  }
});

test("resolveRepoRoot / resolveRepoInside：路径限制在仓库根目录内", () => {
  const ws = resolve("workspace-base");
  assert.equal(resolveRepoRoot(ws, ""), ws);
  assert.equal(resolveRepoRoot(ws, "repos"), resolve(ws, "repos"));
  const absRoot = resolve("absolute-root");
  assert.equal(resolveRepoRoot(ws, absRoot), absRoot);

  const root = resolve("repo-root");
  const rel = resolveRepoInside(root, "sub/repo", ".");
  assert.equal(rel.full, resolve(root, "sub/repo"));
  assert.equal(rel.relativePath, "sub/repo");
  assert.equal(rel.root, root);

  const fallback = resolveRepoInside(root, undefined, "default/repo");
  assert.equal(fallback.full, resolve(root, "default/repo"));
  assert.equal(resolveRepoInside(root, "", "default/repo").relativePath, "default/repo");

  const absInside = resolveRepoInside(root, resolve(root, "x/y"), ".");
  assert.equal(absInside.relativePath, "x/y");
  assert.equal(resolveRepoInside(root, ".", ".").relativePath, ".");

  assert.throws(() => resolveRepoInside(root, "../outside", "."), /仓库路径越界/);
  assert.throws(() => resolveRepoInside(root, resolve(root, "..", "outside"), "."), /仓库路径越界/);
  assert.throws(() => resolveRepoInside(root, "a\0b", "."), /非法/);
});

test("chooseBackend：auto 优先本机 git、失败回退内置；system 失败报错；builtin 不探测", async () => {
  let probes = 0;
  const okProbe = async () => { probes += 1; return { ok: true, version: "git version 2.48" }; };
  const failProbe = async () => { probes += 1; return { ok: false, error: "ENOENT git" }; };
  const base = { config: normalizeGitConfig({}), workspaceRoot: ".", probe: okProbe };
  assert.equal(await chooseBackend(base), "system");
  assert.equal(probes, 1);

  assert.equal(await chooseBackend({ ...base, probe: failProbe }), "builtin");
  const before = probes;
  assert.equal(await chooseBackend({ ...base, config: normalizeGitConfig({ backend: "builtin" }), probe: failProbe }), "builtin");
  assert.equal(probes, before, "builtin 不应探测本机 git");
  await assert.rejects(
    () => chooseBackend({ ...base, config: normalizeGitConfig({ backend: "system" }), probe: failProbe }),
    /本机 Git 不可用.*ENOENT git/,
  );
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(() => chooseBackend({ ...base, signal: controller.signal }), /已取消/);
});

test("detectSystemGit：不存在的路径返回 ok=false 及错误信息", async () => {
  const result = await detectSystemGit("definitely-not-a-git-binary-xyz");
  assert.equal(result.ok, false);
  assert.equal(typeof result.error, "string");
  assert.ok((result.error ?? "").length > 0);
  const aborted = new AbortController();
  aborted.abort();
  assert.deepEqual(await detectSystemGit("git", aborted.signal), { ok: false, error: "已取消" });
});

test("parsePorcelainStatus：解析分支头、暂存/未暂存/未跟踪/冲突", () => {
  const raw = "## main...origin/main [ahead 2, behind 1]\0 M src/a.ts\0A  new.txt\0D  gone.txt\0 D del.txt\0?? notes.md\0UU conflict.txt\0";
  const status = parsePorcelainStatus(raw);
  assert.equal(status.branch, "main");
  assert.equal(status.upstream, "origin/main");
  assert.equal(status.ahead, 2);
  assert.equal(status.behind, 1);
  assert.equal(status.detached, false);
  assert.equal(status.unborn, false);
  assert.equal(status.clean, false);
  assert.deepEqual(status.staged, [{ path: "gone.txt", state: "deleted" }, { path: "new.txt", state: "added" }]);
  assert.deepEqual(status.unstaged, [{ path: "del.txt", state: "deleted" }, { path: "src/a.ts", state: "modified" }]);
  assert.deepEqual(status.untracked, ["notes.md"]);
  assert.deepEqual(status.conflicted, ["conflict.txt"]);
});

test("parsePorcelainStatus：未诞生分支、分离 HEAD、干净仓库与无上游", () => {
  const unborn = parsePorcelainStatus("## No commits yet on main\0?? a.txt\0");
  assert.equal(unborn.branch, "main");
  assert.equal(unborn.unborn, true);
  assert.equal(unborn.detached, false);
  assert.deepEqual(unborn.untracked, ["a.txt"]);

  const detached = parsePorcelainStatus("## HEAD (no branch)\0");
  assert.equal(detached.detached, true);
  assert.equal(detached.branch, null);
  assert.equal(detached.clean, true);

  const clean = parsePorcelainStatus("## dev...origin/dev [gone]\0");
  assert.equal(clean.branch, "dev");
  assert.equal(clean.upstream, "origin/dev");
  assert.equal(clean.clean, true);
  assert.equal(clean.ahead, undefined, "[gone] 不伪造 ahead/behind=0");

  const synced = parsePorcelainStatus("## main...origin/main\0");
  assert.equal(synced.upstream, "origin/main");
  assert.equal(synced.ahead, 0);
  assert.equal(synced.behind, 0);

  const renameLike = parsePorcelainStatus("## main\0R  new-name\0old-name\0");
  assert.deepEqual(renameLike.staged, [{ path: "new-name", state: "renamed" }]);
});

test("parseNameStatusZ：解析 NUL 分隔的 name-status 输出", () => {
  assert.deepEqual(parseNameStatusZ("A\0new.txt\0M\0a b.txt\0D\0old.txt\0"), [
    { status: "A", path: "new.txt" },
    { status: "M", path: "a b.txt" },
    { status: "D", path: "old.txt" },
  ]);
  assert.deepEqual(parseNameStatusZ(""), []);
});

test("validateRefArg：拒绝以 - 开头或含空白控制字符的引用", () => {
  assert.equal(validateRefArg(undefined), "HEAD");
  assert.equal(validateRefArg(""), "HEAD");
  assert.equal(validateRefArg("feature/x"), "feature/x");
  assert.equal(validateRefArg("HEAD~1"), "HEAD~1");
  assert.throws(() => validateRefArg("--upload-pack=x"), /不能以 - 开头/);
  assert.throws(() => validateRefArg("a b"), /非法字符/);
  assert.throws(() => validateRefArg("a\nb"), /非法字符/);
});

test("runtimeFromConfig：传递配置与超时", () => {
  const config = normalizeGitConfig({ backend: "system", gitPath: "git", timeoutMs: 5000, networkTimeoutMs: 9000, maxDiffChars: 4000, maxOutputChars: 2000 });
  const controller = new AbortController();
  const runtime = runtimeFromConfig(config, controller.signal);
  assert.equal(runtime.gitPath, "git");
  assert.equal(runtime.timeoutMs, 5000);
  assert.equal(runtime.networkTimeoutMs, 9000);
  assert.equal(runtime.maxDiffChars, 4000);
  assert.equal(runtime.maxOutputChars, 2000);
  assert.equal(runtime.signal, controller.signal);
});
