/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** Git 后端共享结果类型。 */

export type FileStatus = { path: string; state: string };

export type StatusResult = {
  branch: string | null;
  detached: boolean;
  unborn: boolean;
  head: string | null;
  upstream?: string;
  ahead?: number;
  behind?: number;
  staged: FileStatus[];
  unstaged: FileStatus[];
  untracked: string[];
  conflicted: string[];
  clean: boolean;
};

export type LogCommit = {
  hash: string;
  shortHash: string;
  parents: string[];
  author: { name: string; email: string };
  date: string;
  subject: string;
  body: string;
  message: string;
};

export type BranchMutation = {
  action: "create" | "delete" | "rename";
  name?: string;
  newName?: string;
  startPoint?: string;
  force?: boolean;
};

export type BranchListResult = {
  current: string | null;
  detached: boolean;
  branches: Array<{ name: string; hash: string | null; current: boolean }>;
};
