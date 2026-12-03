import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import * as path from "node:path";
import { PassThrough, Writable } from "node:stream";
import type { SpawnOptions } from "@anthropic-ai/claude-agent-sdk" with { "resolution-mode": "import" };

export function resolveHerdrCore(configured: string): string {
  if (configured) return configured;
  const directories = [path.join(homedir(), ".local", "bin"), ...(process.env.PATH ?? "").split(path.delimiter).filter(Boolean)];
  const names = process.platform === "win32" ? ["herdr-core.exe", "hc.exe"] : ["herdr-core", "hc"];
  for (const directory of directories) {
    for (const name of names) {
      const candidate = path.join(directory, name);
      if (existsSync(candidate)) return candidate;
    }
  }
  return names[0];
}

const REMOTE_LOGIN_SHELL = `
case "\${SHELL##*/}" in
  zsh|bash)
    exec 3>&1 4<&0
    exec "$SHELL" -ilc 'exec "$@" <&4 >&3 3>&- 4<&-' claude-chat "$@" </dev/null >/dev/null
    ;;
  *) exec "$@" ;;
esac
`;

/** Load the remote user's shell environment without mixing startup output into the protocol. */
export function remoteLoginCommand(argv: string[]): string[] {
  return ["/bin/sh", "-c", REMOTE_LOGIN_SHELL, "claude-chat", ...argv];
}

type Reply = { id: number; result?: unknown; error?: { message: string; data?: { message?: string } } };
type Request = { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout };

const DATA = 0;
const CREDIT = 1;
const CLOSE = 2;
const MAX_FRAME = 16 << 20;

/** The framed connection carries both JSON-RPC and raw terminal bytes. */
export class HerdrConnection {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly pending = new Map<number, Request>();
  private readonly channels = new Map<number, (kind: number, payload: Buffer) => void>();
  private nextId = 1;
  private buffer = Buffer.alloc(0);
  private framed = false;
  private error?: Error;
  private stderr = "";
  private readonly ready: Promise<unknown>;

  constructor(core: string) {
    this.child = spawn(core, ["connect"], { stdio: ["pipe", "pipe", "pipe"] });
    this.child.stdout.on("data", (data: Buffer) => this.read(data));
    this.child.stderr.on("data", (data: Buffer) => { this.stderr = (this.stderr + data).slice(-2000); });
    this.child.on("error", (error) => this.fail(error));
    this.child.stdin.on("error", (error) => this.fail(error));
    this.child.on("close", () => this.fail(new Error(this.stderr.trim() || "Herdr 连接已关闭")));
    this.ready = this.send("hello", { framed: true });
    void this.ready.catch((error) => this.fail(error));
  }

  async request<T>(method: string, params: object): Promise<T> {
    await this.ready;
    return this.send(method, params) as Promise<T>;
  }

  get failed(): boolean { return !!this.error; }

  watch(channel: number, listener: (kind: number, payload: Buffer) => void): void {
    this.channels.set(channel, listener);
  }

  write(channel: number, value: string): Promise<void> {
    if (this.error) return Promise.reject(this.error);
    return new Promise((resolve, reject) => this.frame(channel, DATA, Buffer.from(value), (error) => {
      if (error) reject(error);
      else resolve();
    }));
  }

  dispose(): void {
    this.fail(new Error("Herdr 连接已关闭"));
  }

  private send(method: string, params: object): Promise<unknown> {
    if (this.error) return Promise.reject(this.error);
    const id = this.nextId++;
    const value = JSON.stringify({ jsonrpc: "2.0", id, method, params });
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`Herdr ${method} 超时`));
      }, 30_000);
      this.pending.set(id, { resolve, reject, timer });
      if (this.framed) this.frame(0, DATA, Buffer.from(value));
      else this.child.stdin.write(value + "\n");
    });
  }

  private frame(channel: number, kind: number, payload: Buffer, callback?: (error?: Error | null) => void): void {
    const header = Buffer.alloc(9);
    header.writeUInt32LE(channel, 0);
    header[4] = kind;
    header.writeUInt32LE(payload.length, 5);
    this.child.stdin.write(Buffer.concat([header, payload]), callback);
  }

  private read(data: Buffer): void {
    this.buffer = this.buffer.length ? Buffer.concat([this.buffer, data]) : data;
    try {
      if (!this.framed) {
        const newline = this.buffer.indexOf(10);
        if (newline < 0) return;
        const hello = JSON.parse(this.buffer.subarray(0, newline).toString()) as Reply;
        this.buffer = this.buffer.subarray(newline + 1);
        if (hello.error) throw new Error(hello.error.message);
        this.framed = true;
        this.reply(hello);
      }
      while (!this.error && this.buffer.length >= 9) {
        const channel = this.buffer.readUInt32LE(0);
        const kind = this.buffer[4];
        const size = this.buffer.readUInt32LE(5);
        if (size > MAX_FRAME) throw new Error("Herdr 消息超过大小限制");
        if (this.buffer.length < size + 9) return;
        const payload = this.buffer.subarray(9, 9 + size);
        this.buffer = this.buffer.subarray(9 + size);
        if (channel === 0 && kind === DATA) {
          this.reply(JSON.parse(payload.toString()) as Reply);
        } else if (channel) {
          if (kind === DATA) {
            const credit = Buffer.alloc(4);
            credit.writeUInt32LE(size);
            this.frame(channel, CREDIT, credit);
          }
          this.channels.get(channel)?.(kind, payload);
          if (kind === CLOSE) this.channels.delete(channel);
        }
      }
    } catch (error) {
      this.fail(error as Error);
    }
  }

  private reply(reply: Reply): void {
    const request = this.pending.get(reply.id);
    if (!request) return;
    clearTimeout(request.timer);
    this.pending.delete(reply.id);
    if (reply.error) request.reject(new Error(reply.error.data?.message ?? reply.error.message));
    else request.resolve(reply.result);
  }

  private fail(error: Error): void {
    if (this.error) return;
    this.error = error;
    this.child.kill();
    for (const request of this.pending.values()) {
      clearTimeout(request.timer);
      request.reject(error);
    }
    this.pending.clear();
    const details = Buffer.from(JSON.stringify({ message: error.message }));
    for (const handler of this.channels.values()) handler(CLOSE, details);
    this.channels.clear();
  }
}

// The terminal carries only ASCII records. This keeps PTY echo, line handling
// and screen painting out of the SDK's stdin/stdout streams.
const RELAY = String.raw`
import base64, os, signal, subprocess, sys, termios, threading, time, tty

token, cli, *args = sys.argv[1:]
tty.setraw(0, termios.TCSANOW)
signal.alarm(30)
if sys.stdin.buffer.readline() != b'H\n':
    sys.exit(1)
signal.alarm(0)

out = threading.Lock()
def emit(kind, data=b''):
    with out:
        sys.stdout.buffer.write(token.encode() + b':' + kind + base64.b64encode(data) + b'\n')
        sys.stdout.buffer.flush()

try:
    os.environ['CLAUDE_CODE_ENTRYPOINT'] = 'claude-vscode'
    child = subprocess.Popen([cli, *args], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE, bufsize=0)
except OSError as error:
    emit(b'!', str(error).encode())
    sys.exit(1)

def pump(source, kind):
    while True:
        data = os.read(source.fileno(), 8192)
        if not data:
            break
        emit(kind, data)

def input_loop():
    global last_seen
    for line in sys.stdin.buffer:
        last_seen = time.monotonic()
        try:
            if line == b'E\n':
                child.stdin.close()
            elif line.startswith(b'K'):
                child.send_signal(getattr(signal, line[1:].strip().decode(), signal.SIGTERM))
            elif line.startswith(b'D') and not child.stdin.closed:
                view = memoryview(base64.b64decode(line[1:]))
                while view:
                    view = view[os.write(child.stdin.fileno(), view):]
        except (OSError, ValueError):
            pass
    child.terminate()

def watchdog():
    while child.poll() is None:
        if time.monotonic() - last_seen > 25:
            child.terminate()
            try:
                child.wait(timeout=2)
            except subprocess.TimeoutExpired:
                child.kill()
            return
        time.sleep(2)

workers = [threading.Thread(target=pump, args=(child.stdout, b'O'), daemon=True),
           threading.Thread(target=pump, args=(child.stderr, b'S'), daemon=True)]
last_seen = time.monotonic()
for worker in workers:
    worker.start()
threading.Thread(target=input_loop, daemon=True).start()
threading.Thread(target=watchdog, daemon=True).start()
code = child.wait()
for worker in workers:
    worker.join(timeout=1)
emit(b'X', str(code).encode())
os._exit(0)
`;

type HerdrProcessOptions = Pick<SpawnOptions, "args" | "signal">;

export class HerdrClaudeProcess extends EventEmitter {
  readonly stdout = new PassThrough();
  readonly stdin: Writable;
  killed = false;
  exitCode: number | null = null;
  private closed = false;
  private address?: string;
  private channel?: number;
  private buffer = "";
  private stderr = "";
  private heartbeat?: NodeJS.Timeout;
  private readonly token = randomUUID();
  private readonly ready: Promise<void>;

  constructor(private readonly connection: HerdrConnection, machine: string, cwd: string, cli: string, options: HerdrProcessOptions, onStderr: (text: string) => void) {
    super();
    this.ready = this.start(machine, cwd, cli, options, onStderr);
    void this.ready.catch((error) => this.finish(1, error));
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, callback) => {
        void this.sendChunk(chunk).then(() => callback(), callback);
      },
      final: (callback) => {
        void this.send("E\n").then(() => callback(), callback);
      },
    });
    this.stdin.on("error", (error) => this.finish(1, error));
    options.signal.addEventListener("abort", () => this.kill("SIGTERM"), { once: true });
  }

  kill(signal: NodeJS.Signals): boolean {
    if (this.closed || this.killed) return false;
    this.killed = true;
    if (this.channel !== undefined) {
      void this.connection.write(this.channel, `K${signal}\n`).catch(() => this.stopTerminal());
    } else if (this.address) this.stopTerminal();
    return true;
  }

  private async start(machine: string, cwd: string, cli: string, options: HerdrProcessOptions, onStderr: (text: string) => void): Promise<void> {
    const args = options.args[0] === cli ? options.args.slice(1) : options.args;
    const terminal = await this.connection.request<{ address: string; state: string }>("terminal.run", {
      on: machine, cwd, argv: remoteLoginCommand(["python3", "-u", "-c", RELAY, this.token, cli, ...args]),
      no_parent: true, rm: true,
    });
    this.address = terminal.address;
    if (terminal.state === "finished") throw new Error("Herdr 无法启动远端 Claude 进程");
    if (this.killed) { this.stopTerminal(); return; }
    const attach = await this.connection.request<{ channel: number }>("terminal.attach", { terminal: terminal.address, cols: 200, rows: 40 });
    this.channel = attach.channel;
    if (this.killed) { this.stopTerminal(); return; }
    this.connection.watch(attach.channel, (kind, payload) => {
      if (kind === DATA) this.read(payload, onStderr);
      if (kind === CLOSE) {
        const details = payload.length ? JSON.parse(payload.toString()) as { exit_code?: number; message?: string } : {};
        const code = details.exit_code ?? 1;
        this.finish(code, code && !this.killed ? new Error(details.message ?? (this.stderr.trim() || "远端 Claude 连接断开")) : undefined);
      }
    });
    await this.connection.write(attach.channel, "H\n");
    if (!this.closed) this.heartbeat = setInterval(() => {
      void this.send("P\n").catch((error) => this.finish(1, error));
    }, 5000);
  }

  private async send(value: string): Promise<void> {
    await this.ready;
    if (this.closed || this.killed || this.channel === undefined) return;
    await this.connection.write(this.channel, value);
  }

  private async sendChunk(chunk: Buffer): Promise<void> {
    for (let offset = 0; offset < chunk.length; offset += 24 * 1024) {
      await this.send("D" + chunk.subarray(offset, offset + 24 * 1024).toString("base64") + "\n");
    }
  }

  private read(payload: Buffer, onStderr: (text: string) => void): void {
    this.buffer += payload.toString("ascii");
    let end: number;
    while ((end = this.buffer.indexOf("\n")) >= 0) {
      const line = this.buffer.slice(0, end);
      this.buffer = this.buffer.slice(end + 1);
      const start = line.indexOf(this.token + ":");
      if (start < 0) continue;
      const kind = line[start + this.token.length + 1];
      const data = Buffer.from(line.slice(start + this.token.length + 2), "base64");
      if (kind === "O") this.stdout.write(data);
      if (kind === "S") {
        const text = data.toString();
        this.stderr = (this.stderr + text).slice(-4000);
        onStderr(text);
      }
      if (kind === "!") this.finish(1, new Error(data.toString()));
      if (kind === "X") this.finish(Number(data.toString()));
    }
    if (this.buffer.length > 128 * 1024) this.buffer = this.buffer.slice(-64 * 1024);
  }

  private stopTerminal(): void {
    if (this.address) void this.connection.request("terminal.kill", { terminal: this.address }).catch(() => undefined);
  }

  private finish(code: number, error?: Error): void {
    if (this.closed) return;
    this.closed = true;
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.exitCode = code;
    if (error) {
      this.stopTerminal();
      if (this.listenerCount("error")) this.emit("error", error);
    }
    this.stdout.end();
    this.emit("exit", code, null);
  }
}
