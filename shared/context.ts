/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 只声明本插件真正用到的宿主公开契约（结构化类型），不引用主干内部模块。 */
export type Logger = {
  info(message: string, detail?: unknown): void;
  warn(message: string, detail?: unknown): void;
  error(message: string, detail?: unknown): void;
};

export type PageHandler = (
  req: any,
  res: any,
  context: { signal: AbortSignal },
) => unknown | Promise<unknown>;

export type ToolDefinitionLike = {
  name: string;
  description: string;
  schema: Record<string, unknown>;
  danger?: "safe" | "ask" | "full";
  run(args: any, session?: any): unknown | Promise<unknown>;
};

export type PluginWeb = {
  page(path: string, handler: PageHandler, entry?: { title: string; settings?: boolean; navigation?: boolean }): () => void;
  api(path: string, handler: PageHandler): () => void;
};

export type PluginContext = {
  apiVersion: string;
  logger: Logger;
  signal: AbortSignal;
  config: {
    read<T = Record<string, unknown>>(file?: string): Promise<T>;
    save<T>(file: string, value: T): Promise<void>;
  };
  web: PluginWeb;
  tools: {
    register(tool: ToolDefinitionLike): () => void;
    /** 可选：旧宿主可能没有原生多模态/临时文字工具接口，使用前请检测 typeof === "function"。 */
    registerMultimodal?(tool: any): () => void;
    registerTransient?(tool: any): () => void;
  };
  provide(name: string, value: unknown): void;
  get<T = any>(name: string, strict?: boolean): T | undefined;
  /** 内核级资产库（新宿主提供；旧宿主可检测后降级）。 */
  assets?: {
    saveBytes(input: any): Promise<any>;
    saveText(input: any): Promise<any>;
    registerFile(input: any): Promise<any>;
    list(query?: any): Promise<any>;
    get(id: string): Promise<any | null>;
    update(id: string, patch: any): Promise<any>;
    remove(id: string, options?: any): Promise<any>;
    readFile(id: string): Promise<any>;
    preview(id: string, maxChars?: number): Promise<any>;
    stats(query?: any): Promise<any>;
  };
  /** 宿主公开人格列表（旧宿主可能没有）；用于按人格 ID 解析人格显示名。 */
  personas?: {
    list(): Promise<Array<{ id: string; name?: string }>> | Array<{ id: string; name?: string }>;
  };
  effect<T>(fn: () => T): T;
  on?(event: string, handler: (payload: any) => unknown | Promise<unknown>): () => void;
  emit?(event: string, payload: unknown): void;
};

export type ToolSession = {
  id?: string;
  permission?: "off" | "ask" | "full";
  signal?: AbortSignal;
  peer?: string;
  sender?: string;
  [key: string]: unknown;
};
