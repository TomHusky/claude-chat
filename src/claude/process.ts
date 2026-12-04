// SDK 是 ESM-only：类型走 import type（编译期擦除），运行时在 start() 里动态
// import（esbuild 打包时会内联进 bundle，宿主侧无需真实 ESM 解析）。
import type { Options, Query, PermissionResult, SDKUserMessage, SpawnOptions, SpawnedProcess } from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };
import { randomUUID } from "node:crypto";
import { contextWindowFor, isSubagentId, isSubagentOutcome, PermissionSuggestionView, ToWebview } from "../shared";
import { subagentResult } from "./subagents";

export interface ClaudeProcessOptions {
  claudePath: string;
  spawnRemote?: (options: SpawnOptions, stderr: (text: string) => void) => SpawnedProcess;
  cwd: string;
  model?: string;
  effort?: string;
  permissionMode: string;
  /** Resume an existing session id instead of creating a new one. */
  resumeSessionId?: string;
  /** Force a specific session id for a brand new session. */
  sessionId?: string;
  addDirs?: string[];
  /** Extra instruction appended to the default system prompt (e.g. reply language). */
  appendSystemPrompt?: string;
  /** Fork the resumed session into a new id AND write nothing to disk. Used by
   *  the cache prewarmer: it must send the exact same prompt prefix as a real
   *  turn (to warm the server-side prompt cache) without touching the user's
   *  transcript. Only meaningful together with `resumeSessionId`. */
  forkNoPersist?: boolean;
  /** Cap agentic turns (`--max-turns`). The prewarmer uses 1: even if the model
   *  answers with a tool call, the CLI stops before executing anything. */
  maxTurns?: number;
  env?: NodeJS.ProcessEnv;
}

export interface PermissionRequest {
  requestId: string;
  toolUseId?: string;
  toolName: string;
  displayName?: string;
  input: Record<string, unknown>;
  description?: string;
  blockedPath?: string;
  suggestions: PermissionSuggestionView[];
}

export interface ClaudeProcessHooks {
  /** Normalized events destined for the webview. */
  emit: (e: ToWebview) => void;
  /** A tool wants permission. The provider decides (auto / forward to UI). */
  onPermission: (req: PermissionRequest) => void;
  /** Session id became known (from system/init). */
  onSessionId: (id: string, resumed: boolean) => void;
  /** Process exited. */
  onClose: (code: number | null) => void;
  /** All-model weekly quota reported with a model response. */
  onWeeklyUsage?: (percent: number, resetsAt: number) => void;
  /** 工具执行前（SDK PreToolUse hook，被 await）：宿主用来把编辑器里的脏文档落盘。
   *  可选；抛错/超时都不拦工具。 */
  onPreTool?: (toolName: string, input: Record<string, unknown>) => Promise<void>;
}

/**
 * 驱动一个长驻的 `claude` CLI 子进程 —— 一个实例 == 一个会话。
 *
 * 走官方 @anthropic-ai/claude-agent-sdk 的 streaming input mode（官方推荐形态，
 * 官方 VSCode 扩展亦然）：协议解析、控制通道、权限往返都由官方维护，CLI 升级
 * 不必再追协议变化。
 *   - 启动：startup()/WarmQuery 先 spawn + 完成 initialize 握手，再挂上消息流；
 *     直接 query() 会把 spawn 推迟到第一条消息，prespawn/预热就失去意义。
 *   - 权限：options.canUseTool 回调 -> hooks.onPermission -> UI -> respondPermission
 *     resolve 挂起的 Promise。
 *   - 中断/切模型/切权限模式：Query 对象的原生方法（进程保留，不杀）。
 *
 * 事件出口统一是 hooks.emit(ToWebview)，webview 侧不感知底层实现。
 */
export class ClaudeProcess {
  private q?: Query;
  private readonly input = new AsyncQueue<SDKUserMessage>();
  private readonly abort = new AbortController();
  private exited = false;
  private disposed = false;
  private initialized = false;
  private sessionId?: string;
  private busy = false;
  /** 已写给 CLI、还没收到对应 result 的用户轮次数。CLI 对每条 user 消息各回一个
   *  result（停止期间写入的下一条会排队、随后照常处理），据此分辨一个 result
   *  收的是哪一轮——否则"停止后立刻发新消息"时，被停那轮的 result 会被当成
   *  新轮次的收尾：界面变回可发送，新回复流出来却没有停止按钮。 */
  private inflight = 0;
  /** 停止之后、被停那轮的 result 到来之前：丢掉它残留的流事件（管道里没刷完的
   *  delta / 完整消息），别串进下一轮的气泡。 */
  private draining = false;
  /** 吞掉旧 result 后的兜底：CLI 若把排队的消息丢了（理论上不会），没有任何
   *  动静超时就解锁界面，最坏退回旧行为而不是永远转圈。 */
  private drainTimer?: ReturnType<typeof setTimeout>;
  private currentModel?: string;
  private currentToolId?: string;
  private currentToolName?: string;
  private currentToolJson = "";
  private readonly seenToolIds = new Set<string>();
  /** 每个流出的 text 块的 delta 累计，按完成顺序与完整 assistant 消息对账。 */
  private textAccumQueue: string[] = [];
  private lastRateLimitLevel?: "warning" | "exhausted";
  private stderrTail = "";
  /** 消息循环结束的信号（disposeAndWait 用）。 */
  private closedPromise?: Promise<void>;
  /** start() 整体完成（或失败）的信号。disposeAndWait 必须先等它——否则在
   *  握手期（resume 大会话要好几秒）调用会立即返回，调用方接着去删/截断
   *  transcript，而子进程才刚起来，随后把缓冲行刷回磁盘 → 会话"删不掉"、
   *  还原被撤销。 */
  private startPromise?: Promise<void>;
  /** 等待用户应答的权限请求：requestId -> resolver + 原始 input/suggestions。 */
  private readonly pendingPermissions = new Map<
    string,
    { resolve: (r: PermissionResult) => void; input: Record<string, unknown>; suggestions: unknown[] }
  >();

  constructor(
    private readonly opts: ClaudeProcessOptions,
    private readonly hooks: ClaudeProcessHooks,
  ) {}

  get currentSessionId(): string | undefined {
    return this.sessionId;
  }

  get isBusy(): boolean {
    return this.busy;
  }

  get isExited(): boolean {
    return this.exited || this.disposed;
  }

  /** 启动 SDK 会话。注意：直接 query() 会把 spawn 推迟到第一条消息（实测 init
   *  在首条消息之后才到）——那样 prespawn/预热就失去意义，start() 也会干等超时。
   *  官方为此提供 startup()/WarmQuery：先 spawn + 完成 initialize 握手再挂 prompt。 */
  async start(): Promise<void> {
    const p = this.startInner();
    // 记下来给 disposeAndWait 等；这里不 catch，异常照常抛给调用方。
    this.startPromise = p.then(
      () => undefined,
      () => undefined,
    );
    return p;
  }

  private async startInner(): Promise<void> {
    try {
      await this.startInnerUnsafe();
    } catch (err) {
      // 没起来的实例必须自称已退出，否则调用方拿它当活对象用（发消息、等退出）
      // 会静默失败。
      this.exited = true;
      const stderr = this.stderrTail.trim();
      if (this.opts.spawnRemote && stderr) {
        throw new Error(`${err instanceof Error ? err.message : String(err)}\n${stderr.slice(-1000)}`);
      }
      throw err;
    }
  }

  private async startInnerUnsafe(): Promise<void> {
    const { startup } = await import("@anthropic-ai/claude-agent-sdk");
    const options: Options = {
      pathToClaudeCodeExecutable: this.opts.spawnRemote ? this.opts.claudePath : this.resolveCli(),
      spawnClaudeCodeProcess: this.opts.spawnRemote ? (options) => this.opts.spawnRemote!(options, (data) => {
        this.stderrTail = (this.stderrTail + data).slice(-4096);
      }) : undefined,
      cwd: this.opts.cwd,
      includePartialMessages: true,
      // 工具执行前的同步点。tool_input 事件是 assistant 消息到达时发的、不阻塞，
      // 在那里做自动保存有竞态（保存落盘可能晚于 Claude 的读写、把它的改动盖掉）；
      // hook 是 CLI 真正等的。不论权限模式（acceptEdits/auto/bypass）都会触发。
      hooks: this.hooks.onPreTool
        ? {
            PreToolUse: [
              {
                hooks: [
                  async (input) => {
                    try {
                      const i = input as { tool_name?: string; tool_input?: unknown };
                      await this.hooks.onPreTool!(String(i.tool_name ?? ""), (i.tool_input ?? {}) as Record<string, unknown>);
                    } catch {
                      /* 自动保存失败不能拦工具 */
                    }
                    return { continue: true };
                  },
                ],
              },
            ],
          }
        : undefined,
      permissionMode: (this.opts.permissionMode || "default") as Options["permissionMode"],
      model: this.opts.model || undefined,
      effort: (this.opts.effort || undefined) as Options["effort"],
      resume: this.opts.resumeSessionId,
      sessionId: this.opts.resumeSessionId ? undefined : this.opts.sessionId,
      forkSession: this.opts.forkNoPersist ? true : undefined,
      persistSession: this.opts.forkNoPersist ? false : undefined,
      maxTurns: this.opts.maxTurns,
      additionalDirectories: this.opts.addDirs,
      // 必须显式指定 preset：省略 systemPrompt 时 SDK 会下发 `systemPrompt: [""]`，
      // CLI 据此认为"调用方自定义了系统提示"，于是**根本不构建 Claude Code 的
      // 默认系统提示**——模型会失去工具使用规范/身份/输出风格，且不报错。
      // （已用假 CLI 抓包实证：省略时 initialize 报文里就是 systemPrompt:[""]。）
      systemPrompt: {
        type: "preset",
        preset: "claude_code",
        ...(this.opts.appendSystemPrompt ? { append: this.opts.appendSystemPrompt } : {}),
      },
      abortController: this.abort,
      stderr: (d) => {
        this.stderrTail = (this.stderrTail + d).slice(-4096);
      },
      // 标识为 VSCode 入口，让会话出现在官方 Claude 插件的会话列表里。
      env: { ...(process.env as Record<string, string>), CLAUDE_CODE_ENTRYPOINT: "claude-vscode", ...(this.opts.env as Record<string, string> | undefined) },
      canUseTool: (toolName, input, extra) => this.onCanUseTool(toolName, input, extra),
    };

    // spawn + initialize 握手（失败会抛异常，由 spawnProcess 的 catch 兜住）。
    const warm = await startup({ options, initializeTimeoutMs: 30_000 });
    // 无论是否已被 dispose，都挂上消息流：只有这样才有一个"能等到子进程真死"
    // 的 closedPromise。warm.close() 是 void，等不到任何东西——删会话/还原点
    // 回退正需要等它，否则垂死的 CLI 会把缓冲行刷回刚被截断的 transcript。
    // （handleMessage 入口有 disposed 守卫，这条路径不会碰 UI。）
    this.q = warm.query(this.input);
    this.startMessageLoop();
    if (this.disposed) throw new Error("已在启动期间被丢弃");
    this.initialized = true;
    // 握手期间攒下的模式/模型切换现在补上（失败不致命，保持 spawn 时的值）。
    if (this.pendingMode !== undefined) {
      const mode = this.pendingMode;
      this.pendingMode = undefined;
      // init 事件是缓冲后才被消息循环取出的，那时 pendingMode 已清空——单独记
      // 一份给 handleSystem 用，否则界面上的权限模式选择器会被打回 spawn 时的旧值。
      this.modeOverride = mode;
      try {
        await this.q.setPermissionMode(mode as Parameters<Query["setPermissionMode"]>[0]);
      } catch {
        /* keep spawn mode */
      }
    }
    if (this.pendingModel !== undefined) {
      const model = this.pendingModel;
      this.pendingModel = undefined;
      try {
        await this.q.setModel(model || undefined);
      } catch {
        /* keep spawn model */
      }
    }

  }

  /** 消息循环常驻后台。 */
  private startMessageLoop(): void {
    this.closedPromise = (async () => {
      let code: number | null = 0;
      try {
        for await (const m of this.q!) {
          this.handleMessage(m as Record<string, unknown>);
        }
      } catch (err) {
        code = 1;
        if (!this.disposed) {
          const msg = String((err as Error)?.message ?? err);
          this.hooks.emit({ kind: "error", message: `claude 会话异常退出: ${msg}${this.stderrTail ? `\n${this.stderrTail.slice(-800)}` : ""}` });
        }
      } finally {
        this.exited = true;
        // 挂起的 canUseTool Promise 必须 resolve，否则连同闭包永久悬挂。
        const pending = [...this.pendingPermissions.entries()];
        this.pendingPermissions.clear();
        for (const [, p] of pending) {
          try {
            p.resolve({ behavior: "deny", message: "进程已退出。", interrupt: false });
          } catch {
            /* ignore */
          }
        }
        // 主动 dispose 的进程不得再碰 UI：此时 ctx 上很可能已经挂了新进程
        // （/clear、切 effort 都是"先 dispose 再立刻建新的"），旧进程迟到的
        // busy:false / permission_resolved 会把新进程的转圈和权限弹窗掐掉。

        if (this.disposed) return;
        for (const [requestId] of pending) {
          this.hooks.emit({ kind: "permission_resolved", requestId, behavior: "deny" });
        }
        this.setBusy(false);
        this.hooks.onClose(code);
      }
    })();
  }

  /** SDK 不做 PATH 查找（实测裸 "claude" 会报 Native CLI binary not found）——
   *  裸命令名要先解析成真实路径。结果按进程缓存，日常只付一次。 */
  private resolveCli(): string {
    const p = this.opts.claudePath || "claude";
    if (p.includes("/") || p.includes("\\")) return p; // 已是路径
    if (process.platform === "win32") {
      if (ClaudeProcess.cliPathCache?.name === p) return ClaudeProcess.cliPathCache.path;
      let resolved = p;
      try {
        const { execSync } = require("node:child_process") as typeof import("node:child_process");
        const out = execSync(`where ${p}`, { encoding: "utf8", timeout: 3000 }).trim();
        if (out) resolved = out.split(/\r?\n/)[0];
      } catch {
        /* 交给 SDK 自己去试 */
      }
      ClaudeProcess.cliPathCache = { name: p, path: resolved };
      return resolved;
    }
    if (ClaudeProcess.cliPathCache?.name === p) return ClaudeProcess.cliPathCache.path;
    let resolved = p;
    try {
      const { execSync } = require("node:child_process") as typeof import("node:child_process");
      const out = execSync(`command -v ${JSON.stringify(p)}`, { encoding: "utf8", shell: "/bin/zsh", timeout: 3000 }).trim();
      if (out) resolved = out.split("\n")[0];
    } catch {
      // which 失败就试常见安装位置
      const os = require("node:os") as typeof import("node:os");
      const fs = require("node:fs") as typeof import("node:fs");
      for (const cand of [`${os.homedir()}/.local/bin/${p}`, `/opt/homebrew/bin/${p}`, `/usr/local/bin/${p}`]) {
        if (fs.existsSync(cand)) {
          resolved = cand;
          break;
        }
      }
    }
    ClaudeProcess.cliPathCache = { name: p, path: resolved };
    return resolved;
  }

  private static cliPathCache?: { name: string; path: string };

  // -- 发送 ----------------------------------------------------------------

  sendUserMessage(text: string, context?: string, images?: { mediaType: string; data: string }[]): boolean {
    // 必须判 disposed：dispose() 只关输入流、不置 exited（要等消息循环收尾），
    // 这中间返回 true 的话消息会被 AsyncQueue 静默吞掉，用户的消息凭空消失。
    if (this.disposed || this.exited || !this.initialized) return false;
    const body = context ? `${context}\n\n${text}` : text;
    this.inflight++;
    this.setBusy(true);
    const content: Array<Record<string, unknown>> = [];
    for (const img of images ?? []) {
      content.push({ type: "image", source: { type: "base64", media_type: img.mediaType, data: img.data } });
    }
    content.push({ type: "text", text: body });
    this.pushUser(content);
    return true;
  }

  compact(): void {
    if (this.exited || !this.initialized) return;
    this.inflight++; // 压缩的收尾也是一个普通 result
    this.setBusy(true);
    this.pushUser([{ type: "text", text: "/compact" }]);
  }

  private pushUser(content: Array<Record<string, unknown>>): void {
    this.input.push({
      type: "user",
      message: { role: "user", content },
      parent_tool_use_id: null,
      // 键盘输入必须显式标 human（transcript 的 origin.kind 判别依赖它）。
      origin: { kind: "human" },
      session_id: this.sessionId ?? "",
    } as unknown as SDKUserMessage);
  }

  // -- 权限（canUseTool 回调 <-> UI 应答）-----------------------------------

  private onCanUseTool(
    toolName: string,
    input: Record<string, unknown>,
    // 注意：SDK 回调的附加字段是 camelCase（toolUseID/blockedPath/displayName），
    // 和 stream-json 控制通道的 snake_case 不同——按 .d.ts 实际字段读。
    extra: {
      signal: AbortSignal;
      suggestions?: unknown[];
      blockedPath?: string;
      displayName?: string;
      description?: string;
      toolUseID?: string;
      requestId?: string;
    },
  ): Promise<PermissionResult> {
    const requestId = extra?.requestId || `req-${randomUUID()}`;
    return new Promise<PermissionResult>((resolve) => {
      const suggestionsRaw = (extra?.suggestions as unknown[]) ?? [];
      this.pendingPermissions.set(requestId, { resolve, input, suggestions: suggestionsRaw });
      extra?.signal?.addEventListener?.("abort", () => {
        // 轮次被中断/进程退出：撤掉 UI 上的弹窗。
        if (this.pendingPermissions.delete(requestId)) {
          this.hooks.emit({ kind: "permission_resolved", requestId, behavior: "deny" });
          resolve({ behavior: "deny", message: "已中断。", interrupt: false });
        }
      });
      this.hooks.onPermission({
        requestId,
        toolUseId: extra?.toolUseID,
        toolName,
        displayName: extra?.displayName,
        input,
        description: extra?.description,
        blockedPath: extra?.blockedPath,
        suggestions: this.normalizeSuggestions(suggestionsRaw),
      });
    });
  }

  respondPermission(requestId: string, decision: { behavior: "allow" | "deny"; message?: string; suggestionId?: string }): void {
    const pending = this.pendingPermissions.get(requestId);
    if (pending === undefined) return;
    this.pendingPermissions.delete(requestId);
    if (decision.behavior === "allow") {
      const result: PermissionResult = { behavior: "allow", updatedInput: pending.input };
      const m = /^sugg:(\d+)$/.exec(decision.suggestionId ?? "");
      const raw = m ? pending.suggestions[Number(m[1])] : undefined;
      if (raw) (result as Record<string, unknown>).updatedPermissions = [raw];
      pending.resolve(result);
    } else {
      pending.resolve({ behavior: "deny", message: decision.message ?? "用户拒绝了此操作。", interrupt: false });
    }
    this.hooks.emit({ kind: "permission_resolved", requestId, behavior: decision.behavior });
  }

  answerQuestion(requestId: string, answers: Record<string, string | string[]>): void {
    const pending = this.pendingPermissions.get(requestId);
    if (pending === undefined) return;
    this.pendingPermissions.delete(requestId);
    pending.resolve({ behavior: "allow", updatedInput: { ...pending.input, answers } });
    this.hooks.emit({ kind: "permission_resolved", requestId, behavior: "allow" });
  }

  private normalizeSuggestions(raw: unknown[]): PermissionSuggestionView[] {
    const out: PermissionSuggestionView[] = [];
    const seen = new Set<string>();
    raw.forEach((s, i) => {
      const sug = s as { type?: string; mode?: string };
      let label: string | undefined;
      if (sug.type === "setMode" && sug.mode) label = `本会话总是允许 (${sug.mode})`;
      else if (sug.type === "addRules") label = "总是允许此类操作";
      if (label && !seen.has(label)) {
        seen.add(label);
        out.push({ id: `sugg:${i}`, label });
      }
    });
    return out;
  }

  // -- 控制 ----------------------------------------------------------------

  async interrupt(): Promise<void> {
    if (this.exited) return;
    // 有轮次在跑：它的 result 还会来，在那之前的流事件都是残留。
    if (this.inflight > 0) this.draining = true;
    // busy 先行复位让 Stop 永远跟手（不等控制请求往返）。
    this.setBusy(false);
    for (const requestId of [...this.pendingPermissions.keys()]) {
      this.respondPermission(requestId, { behavior: "deny", message: "已中断。" });
    }
    try {
      await this.q?.interrupt();
    } catch {
      /* best effort */
    }
  }

  async setPermissionMode(mode: string): Promise<void> {
    if (this.exited) return;
    if (!this.initialized || !this.q) {
      // 握手期先记下，start() 收尾时统一应用（否则这次切换会被静默丢失）。
      this.pendingMode = mode;
      return;
    }
    // init 事件可能还堵在消息循环的缓冲里没被取出，那时它报的仍是 spawn 时的
    // 旧模式——记一份覆盖值，别让界面上的选择器被打回去。
    this.modeOverride = mode;
    await this.q.setPermissionMode(mode as Parameters<Query["setPermissionMode"]>[0]);
  }

  async setModel(model: string): Promise<void> {
    if (this.exited) return;
    if (!this.initialized || !this.q) {
      this.pendingModel = model;
      return;
    }
    await this.q.setModel(model || undefined);
  }

  /** Keep the live CLI from writing its cached title over a transcript rename. */
  async prepareSessionRename(sessionId: string, title: string): Promise<void> {
    await this.startPromise;
    if (this.isExited) return;
    // The SDK implements this control request, but its public Query type omits it.
    const query = this.q as (Query & { renameSession?(title: string, sessionId: string): Promise<void> }) | undefined;
    if (title && typeof query?.renameSession === "function") {
      try {
        await query.renameSession(title, sessionId);
        return;
      } catch (error) {
        if (this.isExited) return;
        if (!/(?:unsupported|unknown) control[_ ]request|rename_session is not supported/i.test(String(error))) {
          throw error;
        }
      }
    }
    // The CLI control request requires a nonempty title. For clearing a title
    // or using an older CLI, let the next resume load the name from disk.
    if (this.inflight > 0) throw new Error("请等当前回复结束后再改名。");
    await this.disposeAndWait();
    if (!this.exited) throw new Error("Claude 进程还在退出，请稍后重试。");
  }

  private pendingMode?: string;
  private pendingModel?: string;
  /** 握手期切过的权限模式——init 事件上报时用它盖掉 CLI 报的 spawn 时旧值。 */
  private modeOverride?: string;

  dispose(): void {
    this.disposed = true;
    this.input.end();
    try {
      this.abort.abort();
    } catch {
      /* ignore */
    }
  }

  disposeAndWait(): Promise<void> {
    // 总预算 5s（两段共享，不是各算各的）：这条路径在 UI 上是同步等待的
    // （删除会话、还原点回退都 await 它），不能让用户对着冻住的界面干等十几秒。
    // 实测正常退出约 0.5s，这个上限只在 CLI 赖着不走时才付出。
    const deadline = Date.now() + 5000;
    const left = () => Math.max(0, deadline - Date.now());
    const done = (async () => {
      // 先等 start() 落定：握手期就被丢弃时 closedPromise 还不存在，
      // 直接返回等于没等，调用方会去动一个正在被写的 transcript。
      if (this.startPromise) await Promise.race([this.startPromise, delay(left())]);
      // 注意不要因为 exited 就提前返回：start 失败时 exited 也是 true，但
      // 只要有 closedPromise 就说明子进程存在过，必须等它收尾。
      if (!this.closedPromise) return;
      await Promise.race([this.closedPromise.catch(() => undefined), delay(left())]);
    })();
    this.dispose();
    return done;
  }

  // -- 事件翻译（process.ts handleEvent 的移植版，逐段对齐）------------------

  private handleMessage(m: Record<string, unknown>): void {
    // 已被主动丢弃的进程一律闭嘴。dispose() 之后消息循环还会把缓冲里的消息
    // 排完（实测能再吐十几个 text_delta/thinking_delta），而此时 ctx 上多半
    // 已经挂了新进程——这些迟到事件会串进新轮次的气泡、打乱 token 计数。
    if (this.disposed) return;
    // CLI 有任何动静就说明排队的消息没丢，撤掉兜底计时。
    if (this.drainTimer) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
    // 停止后、旧轮 result 前的内容事件全是被停那轮的残留，丢掉。
    if (this.draining && (m.type === "stream_event" || m.type === "assistant" || m.type === "user")) return;
    // 子 Agent 的正文从独立记录读取；内部事件不能串进主会话的流。
    if ((m as any).parent_tool_use_id && (m.type === "stream_event" || m.type === "assistant" || m.type === "user")) return;
    switch (m.type) {
      case "system":
        this.handleSystem(m as any);
        return;
      case "stream_event":
        this.handleStreamEvent(m as any);
        return;
      case "assistant":
        this.handleAssistant(m as any);
        return;
      case "user":
        this.handleUser(m as any);
        return;
      case "result":
        this.handleResult(m as any);
        return;
      case "rate_limit_event":
        this.handleRateLimit(m as any);
        return;
      default:
        return;
    }
  }

  private handleSystem(ev: any): void {
    if (ev.subtype === "init") {
      const resumed = !!this.opts.resumeSessionId;
      this.currentModel = ev.model;
      this.sessionId = ev.session_id;
      this.hooks.onSessionId(ev.session_id, resumed);
      this.hooks.emit({
        kind: "session",
        sessionId: ev.session_id,
        model: ev.model,
        cwd: ev.cwd,
        tools: ev.tools ?? [],
        resumed,
        // 握手期改过模式的话，init 报的还是 spawn 时的旧值，用覆盖值顶上。
        permissionMode: this.modeOverride ?? ev.permissionMode,
      });
    } else if (ev.subtype === "task_notification") {
      if (!ev.ambient && !ev.skip_transcript && isSubagentId(ev.task_id) && isSubagentOutcome(ev.status)) {
        this.hooks.emit({ kind: "subagent_finished", toolUseId: ev.tool_use_id, agentId: ev.task_id, status: ev.status });
      }
    } else if (ev.subtype === "status") {
      if (ev.status === "compacting") this.hooks.emit({ kind: "compacting" });
      else if (ev.compact_result) {
        // 成功时数字由 compact_boundary 带；失败要说出来，否则用户只看到
        // 转圈停了却不知道压缩没生效。
        if (ev.compact_result === "failed") {
          this.hooks.emit({ kind: "error", message: `压缩上下文失败：${ev.compact_error ?? "未知原因"}` });
        }
      } else if (typeof ev.status === "string") this.hooks.emit({ kind: "status", label: ev.status });
    } else if (ev.subtype === "compact_boundary") {
      const md = ev.compact_metadata ?? {};
      this.hooks.emit({ kind: "compacted", trigger: md.trigger ?? "manual", preTokens: md.pre_tokens ?? 0, postTokens: md.post_tokens ?? 0 });
    } else if (ev.subtype === "api_retry") {
      // 用户可见：以前只记 diag，界面上就是干转圈。no_response = API 在首字节窗口内
      // 连响应头都没给（SDK 0.3.27x 新增字段），这正是"发出去半天没动静"的真身。
      const secs = (ms: unknown) => Math.round(Number(ms ?? 0) / 1000);
      const attempt = ev.attempt ?? ev.retry_count;
      const label = ev.no_response
        ? `API 无响应，正在重试（已等 ${secs(ev.no_response.waited_ms)}s，再等 ${secs(ev.no_response.retry_wait_ms)}s）`
        : `API 请求失败（${ev.error ?? ev.error_status ?? "未知"}），${secs(ev.retry_delay_ms ?? ev.delay_ms)}s 后第 ${attempt}/${ev.max_retries ?? "?"} 次重试`;
      this.hooks.emit({ kind: "status", label });
      this.hooks.emit({
        kind: "diag",
        // 字段名以 sdk.d.ts 的 SDKAPIRetryMessage 为准（retry_delay_ms / error_status）。
        message: `api_retry: ${JSON.stringify({
          attempt: ev.attempt ?? ev.retry_count,
          delayMs: ev.retry_delay_ms ?? ev.delay_ms,
          maxRetries: ev.max_retries,
          status: ev.error_status,
          error: ev.error,
        }).slice(0, 300)}`,
      });
    } else if (ev.subtype === "thinking_tokens") {
      // SDK 类型定义的字段是 estimated_tokens（老候选保留兜底）。
      const n = Number(ev.estimated_tokens ?? ev.tokens ?? ev.thinking_tokens ?? ev.count ?? ev.output_tokens ?? 0);
      if (Number.isFinite(n) && n > 0) this.hooks.emit({ kind: "thinking_tokens", tokens: n });
    }
  }

  private handleStreamEvent(ev: any): void {
    const e = ev.event as any;
    switch (e?.type) {
      case "message_start": {
        const u = e.message?.usage;
        if (u) {
          if (typeof u.output_tokens === "number") this.hooks.emit({ kind: "tokens", output: u.output_tokens });
          const used = (u.input_tokens || 0) + (u.cache_read_input_tokens || 0) + (u.cache_creation_input_tokens || 0);
          if (used > 0) {
            const model = e.message?.model || this.currentModel;
            this.hooks.emit({ kind: "context", used, total: contextWindowFor(model, used) });
          }
        }
        return;
      }
      case "message_delta": {
        const out = e.usage?.output_tokens;
        if (typeof out === "number") this.hooks.emit({ kind: "tokens", output: out });
        return;
      }
      case "content_block_start": {
        const t = e.content_block?.type;
        if (t === "text" || t === "thinking") {
          if (t === "text") this.textAccumQueue.push("");
          this.hooks.emit({ kind: "block_start", blockType: t });
        } else if (t === "tool_use") {
          this.currentToolId = e.content_block.id;
          this.currentToolName = e.content_block.name;
          this.currentToolJson = "";
          this.hooks.emit({ kind: "block_start", blockType: "tool_use", toolId: e.content_block.id, toolName: e.content_block.name });
        }
        return;
      }
      case "content_block_delta": {
        const d = e.delta;
        if (d.type === "text_delta") {
          if (!this.textAccumQueue.length) this.textAccumQueue.push("");
          this.textAccumQueue[this.textAccumQueue.length - 1] += d.text;
          this.hooks.emit({ kind: "text_delta", text: d.text });
        }
        else if (d.type === "thinking_delta") this.hooks.emit({ kind: "thinking_delta", text: d.thinking });
        else if (d.type === "input_json_delta" && this.currentToolId) {
          this.currentToolJson += d.partial_json ?? "";
          this.hooks.emit({ kind: "tool_input_partial", toolId: this.currentToolId, name: this.currentToolName || "tool", json: this.currentToolJson });
        }
        return;
      }
      case "content_block_stop":
        this.currentToolId = undefined;
        this.currentToolName = undefined;
        this.currentToolJson = "";
        return;
      default:
        return;
    }
  }

  private handleAssistant(ev: any): void {
    for (const block of ev.message?.content ?? []) {
      if (block.type === "tool_use") {
        if (this.seenToolIds.has(block.id)) continue;
        this.seenToolIds.add(block.id);
        this.hooks.emit({ kind: "tool_input", toolId: block.id, name: block.name, input: block.input ?? {} });
      } else if (block.type === "text" && typeof block.text === "string") {
        // 正文对账：CLI 会把 partial 事件节流成批，偶发整块或尾部不发（实测
        // 过一轮收尾总结只存在于 transcript、界面上整段消失）。完整消息是权
        // 威——delta 少了就补差量，对不上就整块快照。
        const acc = this.textAccumQueue.shift() ?? "";
        if (block.text === acc) continue;
        if (block.text.startsWith(acc)) {
          if (!acc) this.hooks.emit({ kind: "block_start", blockType: "text" });
          const missing = block.text.slice(acc.length);
          if (missing) {
            this.hooks.emit({ kind: "text_delta", text: missing });
            this.hooks.emit({ kind: "diag", message: `text 对账补齐 ${missing.length} 字符（delta 只到 ${acc.length}/${block.text.length}）` });
          }
        } else {
          this.hooks.emit({ kind: "text_snap", text: block.text });
          this.hooks.emit({ kind: "diag", message: `text 对账快照（delta 累计 ${acc.length} 与完整 ${block.text.length} 内容不一致）` });
        }
      }
    }
  }

  private handleUser(ev: any): void {
    const blocks = ev.message?.content;
    if (!Array.isArray(blocks)) return;
    const tools = blocks.filter((block) => block?.type === "tool_result");
    const subagent = tools.length === 1 ? subagentResult(ev.tool_use_result) : undefined;
    for (const block of tools) {
      this.hooks.emit({
        kind: "tool_result",
        toolUseId: block.tool_use_id,
        content: stringifyToolResult(block.content),
        isError: !!block.is_error,
        subagent,
      });
    }
  }

  private handleResult(ev: any): void {
    this.seenToolIds.clear();
    this.textAccumQueue = [];
    this.draining = false;
    this.inflight = Math.max(0, this.inflight - 1);
    if (this.inflight > 0) {
      // 这是被停掉那轮的收尾，而更新的消息已经写给 CLI 排队：不能当作新轮次
      // 结束。保持 busy，等真正属于新轮次的 result。
      this.hooks.emit({ kind: "diag", message: `[turn] 已停止轮次的 result 到达，仍有 ${this.inflight} 条消息在途，不作收尾` });
      this.drainTimer = setTimeout(() => this.drainFallback(), 30_000);
      this.drainTimer.unref?.();
      return;
    }
    this.setBusy(false);
    this.hooks.emit({ kind: "result", isError: ev.is_error, costUsd: ev.total_cost_usd, durationMs: ev.duration_ms, numTurns: ev.num_turns });
  }

  /** 吞掉旧 result 后 30s 内 CLI 毫无动静：排队的消息八成没了，解锁并提示重发。 */
  private drainFallback(): void {
    this.drainTimer = undefined;
    if (this.exited || this.disposed || this.inflight === 0) return;
    this.inflight = 0;
    this.hooks.emit({ kind: "error", message: "停止后发出的消息似乎没有被处理，请重新发送。" });
    this.setBusy(false);
  }

  private handleRateLimit(ev: any): void {
    const info = ev.rate_limit_info ?? {};
    const week = info.unifiedWindows?.seven_day;
    if (typeof week?.utilization === "number" && Number.isFinite(week.utilization) && week.utilization >= 0
      && typeof week.resetsAt === "number" && Number.isFinite(week.resetsAt)) {
      this.hooks.onWeeklyUsage?.(Math.round(week.utilization * 100), week.resetsAt);
    }
    const status = info.status;
    let level: "warning" | "exhausted" | undefined;
    if (status === "rejected" || status === "exhausted") level = "exhausted";
    else if (status === "warning" || status === "allowed_warning") level = "warning";
    if (!level) {
      if (this.lastRateLimitLevel === "exhausted") this.hooks.emit({ kind: "rate_limit_cleared" });
      this.lastRateLimitLevel = undefined;
      return;
    }
    if (this.lastRateLimitLevel === level) return;
    this.lastRateLimitLevel = level;
    this.hooks.emit({ kind: "diag", message: `rate_limit: ${JSON.stringify(info).slice(0, 300)}` });
    // 类型名与文案对照 CLI 二进制内部表（Vxt）：seven_day_overage_included 就是
    // Fable 的按模型周限（"Fable 5 limit"）。按模型的限额用尽 ≠ 不能对话——
    // 换个模型就能继续，所以标记 modelScoped 让前端别把输入框锁死。
    const t = info.rateLimitType;
    const modelScoped = t === "seven_day_opus" || t === "seven_day_sonnet" || t === "seven_day_overage_included";
    const limitLabel =
      t === "seven_day" ? "每周用量"
      : t === "seven_day_opus" ? "Opus 模型每周用量"
      : t === "seven_day_sonnet" ? "Sonnet 模型每周用量"
      : t === "seven_day_overage_included" ? "Fable 模型每周用量"
      : t === "overage" ? "超额用量"
      : "5 小时用量";
    this.hooks.emit({
      kind: "rate_limit",
      level,
      limitLabel,
      resetsAt: typeof info.resetsAt === "number" ? info.resetsAt : undefined,
      ...(modelScoped ? { modelScoped: true } : {}),
    });
  }

  private setBusy(busy: boolean): void {
    if (this.busy === busy) return;
    this.busy = busy;
    this.hooks.emit({ kind: "busy", busy });
  }
}

/** race 用的超时。定时器加 unref：race 被另一边赢下后它还挂着，批量
 *  disposeAndWait 会留下一堆，unref 让它们不阻塞宿主退出。 */
function delay(ms: number): Promise<void> {
  return new Promise((r) => {
    const t = setTimeout(r, ms);
    (t as unknown as { unref?: () => void }).unref?.();
  });
}

/** 简单的可推送异步队列（SDK streaming input 的 prompt 载体）。 */
class AsyncQueue<T> implements AsyncIterable<T> {
  private readonly items: T[] = [];
  private waiters: Array<(r: IteratorResult<T>) => void> = [];
  private done = false;

  push(item: T): void {
    if (this.done) return;
    const w = this.waiters.shift();
    if (w) w({ value: item, done: false });
    else this.items.push(item);
  }

  end(): void {
    this.done = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: (): Promise<IteratorResult<T>> => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.done) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((r) => this.waiters.push(r));
      },
    };
  }
}

const MAX_TOOL_RESULT_CHARS = 200_000;

function stringifyToolResult(content: unknown): string {
  let s: string;
  if (typeof content === "string") s = content;
  else if (Array.isArray(content)) {
    s = content
      .map((c) => {
        if (typeof c === "string") return c;
        const b = c as { type?: string; text?: string };
        if (typeof b.text === "string") return b.text;
        // 图片块没有 text，JSON.stringify 会把整段 base64 倒进工具卡片（Read 一张图、
        // 截图类 MCP 工具都会走到），看着是乱码、复制出来就是一大串字符。历史回放那边
        // 走 session.ts 的 imageDataUri 正常渲染成图，这里给个占位即可。
        if (b.type === "image") return "[图片]";
        return JSON.stringify(c);
      })
      .join("\n");
  } else if (content == null) s = "";
  else s = JSON.stringify(content, null, 2);
  if (s.length > MAX_TOOL_RESULT_CHARS) {
    s = s.slice(0, MAX_TOOL_RESULT_CHARS) + `\n…（输出过长，已截断 ${s.length - MAX_TOOL_RESULT_CHARS} 字符）`;
  }
  return s;
}
