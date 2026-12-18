/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 工具管理子插件：显式下载、校验与管理 FFmpeg / Git（不预置进插件包；模型工具只读状态，不能触发下载）。 */
import type { PluginContext } from "../../shared/context.ts";
import { errorMessage } from "../../shared/http.ts";
import { publicToolStatus, TOOL_LABELS, TOOL_IDS } from "../../shared/toolbox.ts";
import { ToolboxManager } from "./toolbox.ts";
import { registerToolboxPage } from "./page.ts";

export async function apply(ctx: PluginContext): Promise<void> {
  const manager = new ToolboxManager({ signal: ctx.signal });
  try {
    await manager.init();
  } catch (error) {
    ctx.logger.warn("工具管理目录初始化失败，安装时会重试", { error: errorMessage(error) });
  }

  registerToolboxPage(ctx, { manager });

  ctx.tools.register({
    name: "omni_toolbox_status",
    danger: "safe",
    description: "工具管理：只读查看 FFmpeg / Git 是否已由插件「工具管理」下载安装（不会触发下载）。下载与删除只能在插件设置页由用户手动操作。",
    schema: { type: "object", properties: {}, additionalProperties: false },
    async run() {
      try {
        const status = manager.status();
        return {
          status: "ok",
          platform: status.platform,
          tools: status.tools.map((tool) => ({
            id: tool.id,
            name: tool.name,
            supported: tool.supported,
            ...(tool.version ? { version: tool.version } : {}),
            installed: tool.installed,
            ...(tool.installedVersion ? { installedVersion: tool.installedVersion } : {}),
            ...(tool.busy ? { busy: true, phase: tool.phase } : {}),
          })),
          custom: status.custom.map((tool) => ({
            id: tool.id,
            name: tool.name,
            version: tool.installedVersion || tool.version,
            installed: tool.installed,
            ...(tool.sourceType ? { sourceType: tool.sourceType } : {}),
            ...(tool.executable ? { executable: tool.executable } : {}),
            ...(tool.sha256 ? { sha256: tool.sha256 } : {}),
            ...(tool.busy ? { busy: true, phase: tool.phase } : {}),
          })),
          hint: "FFmpeg / Git 不会预置在插件包内；请在插件设置页「工具管理」（/plugins/omni/toolbox/）手动下载安装，或上传/通过 URL 添加自定义工具。模型不能触发下载。",
        };
      } catch (error) {
        return { status: "error", error: errorMessage(error) };
      }
    },
  });

  ctx.effect?.(() => () => manager.close());
  ctx.logger.info("工具管理子插件已启动", {
    platform: process.platform,
    arch: process.arch,
    tools: TOOL_IDS.map((id) => `${id}(${TOOL_LABELS[id]})`),
    managed: Object.fromEntries(TOOL_IDS.map((id) => [id, publicToolStatus(id).installed])),
  });
}
