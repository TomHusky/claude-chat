import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import * as path from "node:path";
import { Writable } from "node:stream";

export function systemSshPath(): string {
  if (process.platform !== "win32") return "/usr/bin/ssh";
  const executable = path.join(process.env.SystemRoot ?? "C:\\Windows", "System32", "OpenSSH", "ssh.exe");
  return existsSync(executable) ? executable : "ssh.exe";
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\"'\"'") + "'";
}

// Load the remote login environment before entering the workspace. Startup
// chatter from the login shell must stay off the command's stdout.
const LOGIN = `
case "\${SHELL##*/}" in
  bash|zsh)
    exec 3>&1 4<&0
    exec "$SHELL" -ilc '
      cd -- "\${1:-$HOME}" || exit
      shift
      exec "$@" <&4 >&3 3>&- 4<&-
    ' claude-chat "$@" </dev/null >/dev/null
    ;;
  *)
    cd -- "\${1:-$HOME}" >/dev/null || exit
    shift
    exec "$@"
    ;;
esac
`;

export function validateSshHost(host: string): void {
  if (!host || host.startsWith("-") || !/^[\w.@:[\]%-]+$/.test(host) || host.startsWith("@")) {
    throw new Error("请在远端 Claude 设置中填写 SSH 主机，例如 user@host 或 SSH 配置中的 Host 别名。");
  }
}

export function sshRemoteCommand(cwd: string, argv: string[]): string {
  return ["/bin/sh", "-c", LOGIN, "claude-chat", cwd, ...argv].map(shellQuote).join(" ");
}

export function sshArgs(host: string, cwd: string, argv: string[], terminal = false): string[] {
  validateSshHost(host);
  return [
    terminal ? "-tt" : "-T",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=2",
    ...(terminal ? [] : ["-o", "BatchMode=yes"]),
    host,
    sshRemoteCommand(cwd, argv),
  ];
}

// SSH transports stdout/stderr directly. Frame only stdin so the SDK can close
// Claude's input gracefully while SSH keeps the remote process under supervision.
const CLAUDE = String.raw`
import base64, os, queue, signal, subprocess, sys, threading

try:
    env = dict(os.environ, CLAUDE_CODE_ENTRYPOINT='claude-vscode')
    child = subprocess.Popen(sys.argv[1:], stdin=subprocess.PIPE, env=env, start_new_session=True)
except OSError as error:
    sys.exit(str(error))

def stop(sig):
    try:
        os.killpg(child.pid, sig)
    except ProcessLookupError:
        pass

pending = queue.SimpleQueue()

def forward():
    try:
        while True:
            data = pending.get()
            if data is None:
                child.stdin.close()
                return
            child.stdin.write(data)
            child.stdin.flush()
    except OSError:
        pass

def receive():
    # Keep reading the SSH pipe even if Claude has stopped reading its input.
    try:
        for line in sys.stdin.buffer:
            if line == b'E\n':
                pending.put(None)
            elif line == b'K\n':
                stop(signal.SIGKILL)
                return
            elif line == b'T\n':
                break
            elif line.startswith(b'D'):
                pending.put(base64.b64decode(line[1:]))
    except (OSError, ValueError):
        pass
    stop(signal.SIGTERM)
    try:
        child.wait(timeout=1.5)
    except subprocess.TimeoutExpired:
        stop(signal.SIGKILL)

threading.Thread(target=forward, daemon=True).start()
threading.Thread(target=receive, daemon=True).start()
code = child.wait()
os._exit(128 - code if code < 0 else code)
`;

export function startSshClaude(
  executable: string, host: string, cwd: string, argv: string[], signal: AbortSignal,
  onStderr: (text: string) => void,
) {
  const ssh = spawn(executable, sshArgs(host, cwd, ["python3", "-u", "-c", CLAUDE, ...argv]), {
    windowsHide: true,
    stdio: ["pipe", "pipe", "pipe"],
  });
  return new SshClaudeProcess(ssh, signal, onStderr);
}

class SshClaudeProcess extends EventEmitter {
  readonly stdin: Writable;
  readonly stdout: ChildProcessWithoutNullStreams["stdout"];
  killed = false;
  exitCode: number | null = null;
  signalCode: NodeJS.Signals | null = null;
  private stopped = false;
  private killTimer?: ReturnType<typeof setTimeout>;

  constructor(private readonly ssh: ChildProcessWithoutNullStreams, signal: AbortSignal, onStderr: (text: string) => void) {
    super();
    this.stdout = ssh.stdout;
    this.stdin = new Writable({
      write: (chunk: Buffer, _encoding, done) => {
        void this.writeInput(chunk).then(() => done(), done);
      },
      final: (done) => ssh.stdin.write("E\n", done),
    });
    this.stdin.on("error", () => { /* SSH reports the underlying connection error. */ });
    ssh.stdin.on("error", () => { /* The SSH process may close during a write. */ });
    ssh.stderr.setEncoding("utf8").on("data", onStderr);
    const abort = () => this.kill("SIGTERM");
    ssh.on("error", (error) => {
      if (this.listenerCount("error")) this.emit("error", error);
    });
    ssh.once("close", (code, exitSignal) => {
      this.stopped = true;
      if (this.killTimer) clearTimeout(this.killTimer);
      signal.removeEventListener("abort", abort);
      this.exitCode = code;
      this.signalCode = exitSignal;
      this.stdin.destroy();
      this.emit("exit", code, exitSignal);
    });
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  }

  private async writeInput(chunk: Buffer): Promise<void> {
    const frameSize = 24 * 1024;
    for (let offset = 0; offset < chunk.length; offset += frameSize) {
      if (this.killed || this.stopped) throw new Error("SSH 会话已关闭");
      const frame = "D" + chunk.subarray(offset, offset + frameSize).toString("base64") + "\n";
      await new Promise<void>((resolve, reject) => {
        this.ssh.stdin.write(frame, (error) => error ? reject(error) : resolve());
      });
    }
  }

  kill(signal: NodeJS.Signals): boolean {
    if (this.stopped) return false;
    if (this.killed && signal !== "SIGKILL") return false;
    this.killed = true;
    this.killTimer ??= setTimeout(() => this.ssh.kill(), 2000);
    if (signal === "SIGKILL") {
      if (!this.ssh.stdin.writableEnded) this.ssh.stdin.end("K\n");
    } else {
      this.ssh.stdin.write("T\n");
    }
    return true;
  }
}
