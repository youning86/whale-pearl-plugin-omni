/*! Copyright (c) 2026 iinukami and contributors.
 * SPDX-License-Identifier: AGPL-3.0-only
 * Additional terms under AGPLv3 Section 7: see LICENSE-ADDITIONAL.
 */
/** 一次运行实例的工具作用域：跟踪在途调用、组合取消信号；应用新设置时先撤销入口并等待结束。 */

export type ToolRunMode = "json" | "native";

type ToolLike = {
  name: string;
  run(args: any, session?: any): any;
  [key: string]: unknown;
};

function cancelledResult(name: string, mode: ToolRunMode): unknown {
  if (mode === "native") {
    return {
      content: [{ type: "text", text: JSON.stringify({ status: "error", error: "本次调用已取消或设置已更新，请重新调用" }) }],
      receipt: { action: name, outcome: "failed", code: "cancelled" },
    };
  }
  return { status: "error", error: "本次调用已取消或设置已更新，请重新调用" };
}

export class ToolScope {
  private closed = false;
  private closing?: Promise<void>;
  private readonly controller = new AbortController();
  private readonly disposers = new Set<() => void>();
  private readonly pending = new Set<Promise<unknown>>();
  readonly signal: AbortSignal;

  constructor(parentSignal?: AbortSignal) {
    this.signal = parentSignal ? AbortSignal.any([parentSignal, this.controller.signal]) : this.controller.signal;
  }

  isClosed(): boolean {
    return this.closed;
  }

  wrap<T extends ToolLike>(tool: T, mode: ToolRunMode): T {
    const scope = this;
    return {
      ...tool,
      run(args: any, session?: any) {
        const baseSignal = session?.signal ? AbortSignal.any([session.signal, scope.signal]) : scope.signal;
        const stopped = () => scope.closed || baseSignal.aborted;
        if (stopped()) return cancelledResult(tool.name, mode);
        const pending = Promise.resolve().then(async () => {
          if (stopped()) return cancelledResult(tool.name, mode);
          try {
            const output = await tool.run(args, { ...(session ?? {}), signal: baseSignal });
            if (stopped()) return cancelledResult(tool.name, mode);
            return output;
          } catch (error) {
            if (stopped()) return cancelledResult(tool.name, mode);
            throw error;
          }
        });
        scope.pending.add(pending);
        void pending.then(() => scope.pending.delete(pending), () => scope.pending.delete(pending));
        return pending;
      },
    } as T;
  }

  add(dispose: () => void): void {
    if (this.closed) {
      try { dispose(); } catch { /* 忽略 */ }
      return;
    }
    this.disposers.add(dispose);
  }

  /** 撤销入口并取消在途调用；等待在途结束，但最长只等 timeoutMs，避免清理无限阻塞。 */
  close(timeoutMs = 5000): Promise<void> {
    if (this.closing) return this.closing;
    this.closed = true;
    this.controller.abort(new Error("设置已更新"));
    for (const dispose of [...this.disposers]) {
      try { dispose(); } catch { /* 忽略 */ }
    }
    this.disposers.clear();
    const pending = [...this.pending];
    if (!pending.length) {
      this.closing = Promise.resolve();
      return this.closing;
    }
    this.closing = new Promise<void>((resolve) => {
      let settled = false;
      const finish = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(finish, Math.max(1, timeoutMs));
      timer.unref?.();
      void Promise.allSettled(pending).then(finish);
    });
    return this.closing;
  }
}
