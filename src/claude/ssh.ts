import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import * as os from "node:os";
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

/** SSH connection parsed from the remoteClaudeSshHost setting. */
export interface SshTarget {
  /** `host`, `user@host` or an SSH config alias. */
  destination: string;
  /** Extra ssh arguments such as `-p 52337 -i key -o UserKnownHostsFile=…`. */
  options: string[];
}

const HOST_HINT = "请在远端 Claude 设置中填写 SSH 主机，例如 user@host、user@host:2222、SSH 配置中的 Host 别名，或直接粘贴整条 ssh 命令。";

// -o options accepted from a pasted ssh command. Anything that can run local
// commands (ProxyCommand, LocalCommand, …) is rejected.
const ALLOWED_SSH_OPTIONS = new Map([
  "Port", "User", "HostName", "IdentityFile", "IdentitiesOnly", "CertificateFile", "UserKnownHostsFile",
  "GlobalKnownHostsFile", "StrictHostKeyChecking", "ForwardAgent", "ProxyJump", "PreferredAuthentications",
  "PubkeyAuthentication", "PasswordAuthentication", "KbdInteractiveAuthentication", "ConnectTimeout",
  "ServerAliveInterval", "ServerAliveCountMax", "Compression", "AddressFamily", "HostKeyAlias", "LogLevel",
].map((name) => [name.toLowerCase(), name]));
const PATH_OPTIONS = new Set(["identityfile", "certificatefile", "userknownhostsfile", "globalknownhostsfile"]);

function splitWords(input: string): string[] {
  const words: string[] = [];
  let word = "";
  let quote = "";
  let started = false;
  for (let i = 0; i < input.length; i++) {
    const c = input[i];
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && /["\\]/.test(input[i + 1] ?? "")) word += input[++i];
      else word += c;
    } else if (c === "'" || c === '"') {
      quote = c; started = true;
    } else if (c === "\\" && /^\r?\n/.test(input.slice(i + 1, i + 3))) {
      i += input[i + 1] === "\r" ? 2 : 1; // line continuation in a pasted multi-line command
    } else if (c === "\\" && /[\s"'\\]/.test(input[i + 1] ?? "")) {
      // Escape only spaces/quotes/backslashes so Windows paths like C:\Users\me keep their separators.
      word += input[++i]; started = true;
    } else if (/\s/.test(c)) {
      if (started) { words.push(word); word = ""; started = false; }
    } else {
      word += c; started = true;
    }
  }
  if (quote) throw new Error("SSH 命令里的引号没有配对。");
  if (started) words.push(word);
  return words;
}

function expandHome(file: string): string {
  return /^~(?=$|[/\\])/.test(file) ? path.join(os.homedir(), file.slice(1)) : file;
}

function checkPort(port: string): string {
  if (!/^\d{1,5}$/.test(port) || +port < 1 || +port > 65535) throw new Error(`SSH 端口无效：${port}`);
  return port;
}

/**
 * Accepts `host`, `user@host`, `user@host:port`, `ssh://user@host:port`, an
 * SSH config alias, or a whole pasted command like
 * `ssh -p 52337 -i ~/key -o UserKnownHostsFile=~/kh user@127.0.0.1`.
 */
export function parseSshTarget(input: string): SshTarget {
  const words = splitWords(input.trim());
  if (words.length && /(^|[/\\])ssh(\.exe)?$/i.test(words[0])) words.shift();
  const options: string[] = [];
  let destination = "";
  for (let i = 0; i < words.length; i++) {
    const word = words[i];
    if (!word.startsWith("-") || word === "-") {
      if (destination) throw new Error(`SSH 命令里只能有一个主机，多出了「${word}」。远端命令由插件自动执行，不用写。`);
      destination = word;
      continue;
    }
    const flag = word.slice(1, 2);
    if (["4", "6", "C"].includes(flag) && word.length === 2) { options.push(word); continue; }
    if (["T", "t", "q", "v", "A", "a", "x", "X", "Y", "n", "N"].includes(flag) && /^-[TtqvAaxXYnN]+$/.test(word)) continue;
    if (!["p", "i", "l", "J", "o"].includes(flag)) throw new Error(`不支持的 ssh 参数：${word}`);
    const value = word.length > 2 ? word.slice(2) : words[++i];
    if (value === undefined) throw new Error(`ssh 参数 ${word} 后面缺少值。`);
    if (flag === "p") options.push("-p", checkPort(value));
    else if (flag === "i") options.push("-i", expandHome(value));
    else if (flag === "l") {
      if (!/^[\w.][\w.-]*$/.test(value)) throw new Error(`SSH 用户名无效：${value}`);
      options.push("-l", value);
    } else if (flag === "J") {
      if (!/^[\w.@:[\]%,-]+$/.test(value)) throw new Error(`跳板机地址无效：${value}`);
      options.push("-J", value);
    } else {
      const m = /^([A-Za-z]+)\s*[=\s]\s*(.+)$/.exec(value);
      const name = m && ALLOWED_SSH_OPTIONS.get(m[1].toLowerCase());
      if (!m || !name) throw new Error(`不支持的 ssh 选项：-o ${value}`);
      const optionValue = PATH_OPTIONS.has(name.toLowerCase()) ? expandHome(m[2].trim()) : m[2].trim();
      if (/[\r\n]/.test(optionValue)) throw new Error(`ssh 选项的值无效：-o ${value}`);
      options.push("-o", `${name}=${optionValue}`);
    }
  }
  // Short forms: ssh://user@host:port, user@host:port, user@[::1]:port
  let m = /^ssh:\/\/([^/]+?)\/?$/.exec(destination);
  if (m) destination = m[1];
  m = /^(.*?)(\[[^\]]+\]|[^:@[\]]+):(\d+)$/.exec(destination);
  if (m && !m[1].includes(":")) {
    destination = m[1] + m[2].replace(/^\[(.*)\]$/, "$1");
    options.unshift("-p", checkPort(m[3]));
  }
  if (!destination || destination.startsWith("@") || !/^[\w.@:[\]%-]+$/.test(destination)) throw new Error(HOST_HINT);
  return { destination, options };
}

/** Writes a target back to the setting (used after the username is filled in). */
export function formatSshTarget(target: SshTarget): string {
  if (!target.options.length) return target.destination;
  const quote = (value: string) => /^[\w@%+=:,./~-]+$/.test(value) ? value : shellQuote(value);
  return ["ssh", ...target.options.map(quote), target.destination].join(" ");
}

/** Short label for messages: user@host:port. */
export function sshTargetLabel(target: SshTarget): string {
  const i = target.options.indexOf("-p");
  return i >= 0 ? `${target.destination}:${target.options[i + 1]}` : target.destination;
}

export function validateSshHost(host: string): void {
  parseSshTarget(host);
}

export function sshRemoteCommand(cwd: string, argv: string[]): string {
  return ["/bin/sh", "-c", LOGIN, "claude-chat", cwd, ...argv].map(shellQuote).join(" ");
}

export function sshArgs(host: string, cwd: string, argv: string[], terminal = false): string[] {
  const target = parseSshTarget(host);
  return [
    terminal ? "-tt" : "-T",
    "-o", "StrictHostKeyChecking=yes",
    "-o", "ConnectTimeout=10",
    "-o", "ServerAliveInterval=15",
    "-o", "ServerAliveCountMax=2",
    ...(terminal ? [] : ["-o", "BatchMode=yes"]),
    ...target.options,
    target.destination,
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
