/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { apply as applyGit } from "../sub/git/index.ts";
import { detectSystemGit, GIT_DEFAULTS } from "../sub/git/common.ts";
import { resolveWorkspacePath } from "../src/write.ts";
import { assertEnabledUnderTitle, callHandler, makeCtx } from "./helpers.ts";

const GIT_AVAILABLE = (await detectSystemGit("git")).ok;

const GIT_TOOLS = [
  "omni_git_status",
  "omni_git_init",
  "omni_git_add",
  "omni_git_commit",
  "omni_git_log",
  "omni_git_diff",
  "omni_git_show",
  "omni_git_branch",
  "omni_git_switch",
  "omni_git_remote",
  "omni_git_sync",
  "omni_git_clone",
];

function parentService(dir: string, features = { listen: true, speak: true, read: true, write: true }) {
  const state = { features: { ...features } };
  const service = {
    apiVersion: "1.0.0",
    config: () => ({}),
    getFeatures: async () => ({ ...state.features }),
    featureEnabled: async (feature: keyof typeof state.features) => Boolean(state.features[feature]),
    workspaceRoot: async () => dir,
    resolveWorkspacePath: async (target: string) => resolveWorkspacePath(dir, target),
  };
  return { service, state };
}

test("Git 子插件：注册 12 个工具、设置页渲染、配置保存/部分更新/校验、停用与状态接口", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-plugin-"));
  try {
    const { service, state } = parentService(dir);
    const h = makeCtx({
      configs: { "config.json": { enabled: true, backend: "builtin", repoRoot: "repos", defaultRepo: "demo" } },
      services: { omni: service },
    });
    await applyGit(h.ctx);
    assert.deepEqual([...h.tools.keys()].sort(), [...GIT_TOOLS].sort());
    for (const name of ["omni_git_status", "omni_git_log", "omni_git_diff", "omni_git_show"]) {
      assert.equal(h.tools.get(name).danger, "safe", name);
    }
    for (const name of ["omni_git_init", "omni_git_add", "omni_git_commit", "omni_git_branch", "omni_git_switch", "omni_git_remote", "omni_git_sync", "omni_git_clone"]) {
      assert.equal(h.tools.get(name).danger, "ask", name);
    }
    assert.ok(h.pages.has("/plugins/omni/git/"));
    assert.equal(h.pages.get("/plugins/omni/git/")!.entry.title, "Git 仓库（omni/git）");
    assert.equal(h.pages.get("/plugins/omni/git/")!.entry.settings, true);
    assert.equal(h.pages.get("/plugins/omni/git/")!.entry.navigation, true);
    assert.ok(h.apis.has("/plugins/omni/git/api/config"));
    assert.ok(h.apis.has("/plugins/omni/git/api/status"));

    const page = await callHandler(h.pages.get("/plugins/omni/git/")!.handler);
    assert.equal(page.status, 200);
    assert.match(page.headers["content-type"], /text\/html/);
    assert.match(page.body, /Git 仓库（omni\/git）/);
    assert.match(page.body, /功能状态：已启用/);
    assert.match(page.body, /后端：仅内置 Git/);
    assert.match(page.body, /默认仓库：demo/);
    assert.match(page.body, /Git 后端/);
    assert.ok(page.body.includes(join(dir, "repos")));
    assertEnabledUnderTitle(page.body, { title: "Git 仓库（omni/git）", label: "启用 Git 子插件", checked: true });
    assert.match(page.body, /enabledEl\.addEventListener\('change',async\(\)=>\{/);
    assert.match(page.body, /await postConfig\(\{enabled:next\}\)/);
    assert.match(page.body, /即时生效，无需手动保存/);

    const api = h.apis.get("/plugins/omni/git/api/config");
    // 部分更新：只提交要改的字段，其他保持
    let res = await callHandler(api, { backend: "auto", defaultBranch: "develop", timeoutMs: 30000 });
    assert.equal(res.status, 200);
    assert.equal(res.json().ok, true);
    let saved = h.configs.get("config.json");
    assert.equal(saved.backend, "auto");
    assert.equal(saved.defaultBranch, "develop");
    assert.equal(saved.timeoutMs, 30000);
    assert.equal(saved.repoRoot, "repos");
    assert.equal(saved.defaultRepo, "demo");
    assert.equal(saved.enabled, true);
    assert.equal(saved.authorName, GIT_DEFAULTS.authorName);
    assert.equal(saved.authorEmail, GIT_DEFAULTS.authorEmail);

    // 非法默认分支名被拒绝，配置不变
    res = await callHandler(api, { defaultBranch: "bad..name" });
    assert.equal(res.status, 400);
    assert.equal(res.json().ok, false);
    assert.match(res.json().error, /默认分支名/);
    assert.equal(h.configs.get("config.json").defaultBranch, "develop");

    // 状态接口
    const statusRes = await callHandler(h.apis.get("/plugins/omni/git/api/status")!);
    assert.equal(statusRes.status, 200);
    assert.equal(statusRes.json().ok, true);
    assert.match(statusRes.json().status, /已启用/);
    assert.match(statusRes.json().status, /自动/);
    assert.equal(statusRes.json().config.backend, "auto");

    // 停用子插件：仅提交 enabled 字段即即时生效，其余配置不变，全部工具下线
    const oldStatus = h.tools.get("omni_git_status");
    res = await callHandler(api, { enabled: false });
    assert.equal(res.status, 200);
    assert.equal(h.tools.size, 0);
    assert.equal(h.configs.get("config.json").enabled, false);
    assert.equal(h.configs.get("config.json").backend, "auto");
    assert.equal(h.configs.get("config.json").repoRoot, "repos");
    assert.equal(h.configs.get("config.json").defaultRepo, "demo");
    assert.equal(h.configs.get("config.json").defaultBranch, "develop");
    const disabled = await oldStatus.run({});
    assert.equal(disabled.status, "error");
    assert.match(disabled.error, /Git 子插件已停用/);
    const pageDisabled = await callHandler(h.pages.get("/plugins/omni/git/")!.handler);
    assert.match(pageDisabled.body, /功能状态：已停用/);
    assertEnabledUnderTitle(pageDisabled.body, { title: "Git 仓库（omni/git）", label: "启用 Git 子插件", checked: false });

    // 重新启用
    res = await callHandler(api, { enabled: true });
    assert.equal(res.status, 200);
    assert.deepEqual([...h.tools.keys()].sort(), [...GIT_TOOLS].sort());

    // 父插件「写」关闭/开启事件
    await h.fire("plugin:omni:settings-changed", { features: { ...state.features, write: false } });
    assert.equal(h.tools.size, 0);
    const oldTool = oldStatus;
    const denied = await oldTool.run({});
    assert.equal(denied.status, "error");
    assert.match(denied.error, /主插件的「写」功能已禁用/);
    await h.fire("plugin:omni:settings-changed", { features: { ...state.features, write: true } });
    assert.deepEqual([...h.tools.keys()].sort(), [...GIT_TOOLS].sort());
    state.features.write = false;
    const denied2 = await h.tools.get("omni_git_status").run({});
    assert.equal(denied2.status, "error");
    assert.match(denied2.error, /主插件的「写」功能已禁用/);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Git 子插件：父插件「写」初始禁用时不注册工具，开启事件后恢复", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-plugin-"));
  try {
    const { service } = parentService(dir, { listen: true, speak: true, read: true, write: false });
    const h = makeCtx({ configs: { "config.json": { enabled: true, backend: "builtin" } }, services: { omni: service } });
    await applyGit(h.ctx);
    assert.equal(h.tools.size, 0);
    const page = await callHandler(h.pages.get("/plugins/omni/git/")!.handler);
    assert.match(page.body, /等待主插件「写」启用/);
    await h.fire("plugin:omni:settings-changed", { features: { listen: true, speak: true, read: true, write: true } });
    assert.deepEqual([...h.tools.keys()].sort(), [...GIT_TOOLS].sort());
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Git 子插件工具端到端（内置后端）：init/status/add/commit/log/diff/show/branch/switch/remote 与路径限制", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-tools-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({
      configs: {
        "config.json": {
          enabled: true,
          backend: "builtin",
          repoRoot: "repos",
          defaultRepo: "demo",
          authorName: "PluginBot",
          authorEmail: "bot@local",
          maxDiffChars: 5000,
        },
      },
      services: { omni: service },
    });
    await applyGit(h.ctx);
    const tool = (name: string) => h.tools.get(name);
    const repoDir = join(dir, "repos", "demo");

    const init = await tool("omni_git_init").run({});
    assert.equal(init.status, "ok");
    assert.equal(init.backend, "builtin");
    assert.equal(init.repo, "demo");
    assert.equal(init.branch, "main");
    assert.equal(init.alreadyInitialized, false);
    assert.equal(existsSync(join(repoDir, ".git", "HEAD")), true);

    let status = await tool("omni_git_status").run({});
    assert.equal(status.status, "ok");
    assert.equal(status.branch, "main");
    assert.equal(status.unborn, true);
    assert.equal(status.clean, true);

    await writeFile(join(repoDir, "a.txt"), "v1\n");
    status = await tool("omni_git_status").run({});
    assert.deepEqual(status.untracked, ["a.txt"]);
    const add = await tool("omni_git_add").run({ paths: ["."] });
    assert.equal(add.status, "ok");
    assert.equal(add.added, 1);
    const commit = await tool("omni_git_commit").run({ message: "first" });
    assert.equal(commit.status, "ok");
    assert.match(commit.hash, /^[0-9a-f]{40}$/);
    assert.deepEqual(commit.author, { name: "PluginBot", email: "bot@local" });

    const log = await tool("omni_git_log").run({ limit: 5 });
    assert.equal(log.status, "ok");
    assert.equal(log.commits.length, 1);
    assert.equal(log.commits[0].message, "first");
    const shown = await tool("omni_git_show").run({ path: "a.txt" });
    assert.equal(shown.status, "ok");
    assert.equal(shown.content, "v1\n");

    await writeFile(join(repoDir, "a.txt"), "v2\n");
    const diff = await tool("omni_git_diff").run({});
    assert.equal(diff.status, "ok");
    assert.deepEqual(diff.files, ["a.txt"]);
    assert.match(diff.patch, /-v1/);
    assert.match(diff.patch, /\+v2/);
    const add2 = await tool("omni_git_add").run({ paths: ["a.txt"] });
    assert.equal(add2.modified, 1);
    const commit2 = await tool("omni_git_commit").run({ message: "second" });
    assert.deepEqual(commit2.changes, { added: 0, modified: 1, deleted: 0 });

    const branchCreate = await tool("omni_git_branch").run({ action: "create", name: "dev" });
    assert.equal(branchCreate.status, "ok");
    assert.equal(branchCreate.branch, "dev");
    const branchList = await tool("omni_git_branch").run({ action: "list" });
    assert.deepEqual(branchList.branches.map((branch: any) => branch.name), ["dev", "main"]);
    const sw = await tool("omni_git_switch").run({ branch: "dev" });
    assert.equal(sw.status, "ok");
    assert.equal(sw.branch, "dev");
    assert.equal((await tool("omni_git_status").run({})).branch, "dev");

    const remoteAdd = await tool("omni_git_remote").run({ action: "add", name: "origin", url: "https://example.com/demo.git" });
    assert.equal(remoteAdd.status, "ok");
    assert.deepEqual(remoteAdd.remotes, [{ name: "origin", url: "https://example.com/demo.git" }]);
    const remoteList = await tool("omni_git_remote").run({ action: "list" });
    assert.equal(remoteList.status, "ok");
    assert.equal(remoteList.remotes.length, 1);

    // 路径越界与参数错误以 error 结果返回
    const escapeRepo = await tool("omni_git_status").run({ repo: "../outside" });
    assert.equal(escapeRepo.status, "error");
    assert.match(escapeRepo.error, /仓库路径越界/);
    const escapeAdd = await tool("omni_git_add").run({ paths: ["../x"] });
    assert.equal(escapeAdd.status, "error");
    assert.match(escapeAdd.error, /不能包含 \.\./);
    const absShow = await tool("omni_git_show").run({ path: join(dir, "repos", "demo", "a.txt") });
    assert.equal(absShow.status, "error");
    assert.match(absShow.error, /必须是仓库内相对路径/);
    const noMessage = await tool("omni_git_commit").run({});
    assert.equal(noMessage.status, "error");
    assert.match(noMessage.error, /缺少参数 message/);
    const builtinSync = await tool("omni_git_sync").run({ action: "push" });
    assert.equal(builtinSync.status, "error");
    assert.match(builtinSync.error, /不支持 fetch \/ pull \/ push \/ clone/);
    const builtinClone = await tool("omni_git_clone").run({ url: "https://example.com/a.git", repo: "clone-target" });
    assert.equal(builtinClone.status, "error");
    assert.match(builtinClone.error, /不支持 fetch \/ pull \/ push \/ clone/);
    const badAction = await tool("omni_git_branch").run({ action: "explode" });
    assert.equal(badAction.status, "error");
    assert.match(badAction.error, /action 只支持/);

    // 另一个仓库路径：显式 repo 参数
    const initOther = await tool("omni_git_init").run({ repo: "other/child", defaultBranch: "trunk" });
    assert.equal(initOther.status, "ok");
    assert.equal(initOther.repo, "other/child");
    assert.equal(initOther.branch, "trunk");
    const statusOther = await tool("omni_git_status").run({ repo: "other/child" });
    assert.equal(statusOther.status, "ok");
    assert.equal(statusOther.branch, "trunk");
    assert.equal(statusOther.repo, "other/child");
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Git 子插件：auto 后端在本机 git 不可用时回退内置；缺少父插件 omni 服务时返回明确错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-fallback-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({
      configs: { "config.json": { enabled: true, backend: "auto", gitPath: "definitely-missing-git-binary-xyz", repoRoot: "repos" } },
      services: { omni: service },
    });
    await applyGit(h.ctx);
    const init = await h.tools.get("omni_git_init").run({ repo: "fallback" });
    assert.equal(init.status, "ok");
    assert.equal(init.backend, "builtin");
    assert.equal(existsSync(join(dir, "repos", "fallback", ".git", "HEAD")), true);
    h.dispose();

    // 没有父服务时工具仍可注册，但执行时报缺少 omni 服务
    const h2 = makeCtx({ configs: { "config.json": { enabled: true, backend: "builtin" } } });
    await applyGit(h2.ctx);
    assert.ok(h2.tools.has("omni_git_status"));
    const result = await h2.tools.get("omni_git_status").run({});
    assert.equal(result.status, "error");
    assert.match(result.error, /缺少父插件 omni 服务/);
    h2.dispose();

    // 本机有 git 时 auto 选择 system 后端
    if (GIT_AVAILABLE) {
      const h3 = makeCtx({ configs: { "config.json": { enabled: true, backend: "auto", repoRoot: "repos" } }, services: { omni: service } });
      await applyGit(h3.ctx);
      const init3 = await h3.tools.get("omni_git_init").run({ repo: "auto-sys" });
      assert.equal(init3.status, "ok");
      assert.equal(init3.backend, "system");
      const status3 = await h3.tools.get("omni_git_status").run({ repo: "auto-sys" });
      assert.equal(status3.status, "ok");
      assert.equal(status3.backend, "system");
      h3.dispose();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("Git 子插件：仅 system 后端但本机 git 不可用时工具返回明确错误", async () => {
  const dir = await mkdtemp(join(tmpdir(), "omni-git-sysfail-"));
  try {
    const { service } = parentService(dir);
    const h = makeCtx({
      configs: { "config.json": { enabled: true, backend: "system", gitPath: "definitely-missing-git-binary-xyz", repoRoot: "repos" } },
      services: { omni: service },
    });
    await applyGit(h.ctx);
    await mkdir(join(dir, "repos"), { recursive: true });
    const result = await h.tools.get("omni_git_init").run({ repo: "x" });
    assert.equal(result.status, "error");
    assert.match(result.error, /本机 Git 不可用（definitely-missing-git-binary-xyz）/);
    assert.equal(existsSync(join(dir, "repos", "x", ".git")), false);
    h.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
