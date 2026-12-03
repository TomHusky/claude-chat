"""One-way mirror of ordinary Git checkouts on the two Macs used by the composer."""

import ctypes
import fcntl
import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from datetime import datetime


HOME = Path.home()
ROOTS = ("project", "lwj")
HOST = "luowenjie@192.168.2.188"
LOCK = HOME / "Library/Application Support/Syncthing/manual-sync.lock"
BACKUPS = HOME / ".claude-chat/git-stage-sync-backups"
JOURNAL = BACKUPS / "in-progress.json"
GIT_STATE = {"HEAD", "index", "objects", "refs", "logs", "packed-refs", "shallow", "ORIG_HEAD", "info"}
SPECIAL = ("commondir", "worktrees", "modules", "objects/info/alternates",
           "objects/info/http-alternates", "info/sparse-checkout", "index.lock",
           "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD", "BISECT_START",
           "rebase-merge", "rebase-apply", "sequencer")


def raise_error(error):
    raise error


def git(repo, *args):
    # Task terminals can inherit a different repository or a temporary index.
    env = os.environ.copy()
    for key in ("GIT_DIR", "GIT_COMMON_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE",
                "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES", "GIT_NAMESPACE"):
        env.pop(key, None)
    return subprocess.check_output(["/usr/bin/git", "--no-optional-locks", "-C", repo, *args], env=env)


def repo_path(name):
    parts = name.split("/")
    if parts[0] not in ROOTS or any(p in ("", ".", "..") or p.lower() == ".git" for p in parts):
        raise ValueError(f"仓库路径无效 {name!r}")
    path = HOME / name
    if path.resolve() != path:
        raise ValueError(f"仓库路径包含符号链接 {path}")
    return path


def inventory():
    result = []
    for root in ROOTS:
        base = repo_path(root)
        if not base.is_dir():
            raise ValueError(f"找不到同步目录 {base}")
        for folder, dirs, files in os.walk(base, onerror=raise_error):
            if ".git" in dirs or ".git" in files:
                result.append(str(Path(folder).relative_to(HOME)))
                dirs.clear()
            else:
                dirs[:] = [d for d in dirs if d not in ("node_modules", "dist", "out")]
    return sorted(result)


def valid_name(name, metadata=False):
    parts = name.split("/")
    if metadata and parts[:1] == [".git"]:
        parts = parts[1:]
    if not parts or any(p in ("", ".", "..") or p.casefold() == ".git" for p in parts):
        raise ValueError(f"不支持的仓库内路径 {name!r}")


def managed(name):
    return name in GIT_STATE or name.startswith("sharedindex.")


def git_state(repo, own_lock=None):
    admin = repo / ".git"
    if not admin.is_dir() or admin.is_symlink() or (repo / ".gitmodules").exists():
        raise ValueError("仅支持独立的普通 Git 工作区")
    for name in SPECIAL:
        if name == "index.lock" and own_lock is not None and same_file(admin / name, own_lock):
            continue
        if os.path.lexists(admin / name):
            raise ValueError(f"仓库正在操作中或使用特殊的 Git 布局（{name}）")
    config = git(repo, "config", "--local", "--name-only", "--list").lower().splitlines()
    if any(k == b"core.worktree" or k.startswith(b"extensions.") for k in config):
        raise ValueError("仓库使用显式工作树或扩展存储格式")
    if Path(os.fsdecode(git(repo, "rev-parse", "--show-toplevel").rstrip(b"\n"))) != repo:
        raise ValueError("仓库工作目录不匹配")

    files = {}
    def record(path):
        name = str(path.relative_to(repo))
        valid_name(name, metadata=True)
        item = path.lstat()
        if not stat.S_ISREG(item.st_mode):
            raise ValueError(f"不支持的 Git 数据类型 {name}")
        files[name] = file_signature(item)

    for entry in admin.iterdir():
        if entry.name == "index.lock" and own_lock is not None and same_file(entry, own_lock):
            continue
        if entry.name.endswith(".lock"):
            raise ValueError("仓库正在写入 Git 数据")
        if not managed(entry.name):
            continue
        if entry.is_symlink():
            raise ValueError(f"Git 数据包含符号链接 {entry.name}")
        if not entry.is_dir():
            record(entry)
            continue
        for folder, dirs, leaves in os.walk(entry, onerror=raise_error):
            for d in dirs:
                if (Path(folder) / d).is_symlink():
                    raise ValueError("Git 数据目录包含符号链接")
            for leaf in leaves:
                if leaf.endswith(".lock"):
                    raise ValueError("仓库正在写入 Git 数据")
                record(Path(folder) / leaf)
    return files


def file_signature(item):
    # link-dest can change ctime simply by making a hard link.
    return [item.st_dev, item.st_ino, item.st_mode, item.st_size, item.st_mtime_ns]


def snapshot(repo):
    files = git_state(repo)
    tracked = []
    for entry in git(repo, "ls-files", "--stage", "-z").split(b"\0")[:-1]:
        header, name = entry.split(b"\t", 1)
        if header.startswith(b"160000 "):
            raise ValueError(f"索引中包含子模块 {os.fsdecode(name)}")
        tracked.append(name)
    others = git(repo, "ls-files", "-z", "--others", "--exclude-standard",
                 "--exclude=node_modules/", "--exclude=dist/", "--exclude=out/")
    checked = {}
    for raw in set(tracked).union(others.split(b"\0")[:-1]):
        name = os.fsdecode(raw)
        if name.endswith("/"):
            raise ValueError(f"含独立嵌套仓库 {name}")
        valid_name(name)
        path = repo / name
        if path.parent not in checked:
            checked[path.parent] = path.parent.resolve() == path.parent
        if not checked[path.parent]:
            continue
        try:
            item = path.lstat()
        except (FileNotFoundError, NotADirectoryError):
            continue
        if stat.S_ISDIR(item.st_mode):
            continue
        if not (stat.S_ISREG(item.st_mode) or stat.S_ISLNK(item.st_mode)):
            raise ValueError(f"不支持的文件类型 {name}")
        files[name] = file_signature(item)
    return files


def source_query(args):
    if args == ["inventory"]:
        return inventory()
    action, name = args
    repo = repo_path(name)
    state = snapshot(repo)
    stamp = hashlib.sha256(json.dumps(sorted(state.items())).encode()).hexdigest()
    if action == "stamp":
        return stamp
    if action == "manifest":
        return sorted(state), stamp, []
    if action != "new-manifest":
        raise ValueError("未知的同步请求")
    # A new checkout needs its upstream, while hooks and executable config stay local.
    upstream = []
    for line in git(repo, "config", "--local", "--null", "--list").split(b"\0")[:-1]:
        key, _, value = os.fsdecode(line).partition("\n")
        section, _, field = key.partition(".")
        field = field.rsplit(".", 1)[-1]
        if ((section == "remote" and field in ("url", "fetch")) or
                (section == "branch" and field in ("remote", "merge"))):
            if field != "url" or value.startswith(("https://", "ssh://", "git@")):
                upstream.append([key, value])
    return sorted(state), stamp, upstream


def retain_local_settings(repo, target):
    for src in (repo / ".git").iterdir():
        if src.name.endswith(".lock"):
            raise ValueError("仓库正在写入 Git 数据")
        if managed(src.name):
            continue
        dest = target / src.name
        if src.is_symlink():
            dest.symlink_to(os.readlink(src))
        elif src.is_dir():
            shutil.copytree(src, dest, symlinks=True, copy_function=os.link)
        elif src.is_file():
            os.link(src, dest)


RENAME_SWAP = 2
RENAME_EXCL = 4


def rename(a, b, flags=RENAME_EXCL):
    # Darwin's exclusive rename never overwrites a file created after our last check.
    libc = ctypes.CDLL(None, use_errno=True)
    if libc.renamex_np(os.fsencode(a), os.fsencode(b), flags) != 0:
        number = ctypes.get_errno()
        raise OSError(number, os.strerror(number), str(b))


def same_file(path, other):
    try:
        return os.path.samestat(path.lstat(), other.lstat())
    except (FileNotFoundError, NotADirectoryError):
        return False


def prune_empty(repo, parents):
    for parent in sorted(parents, key=lambda p: len(p.parts), reverse=True):
        dest = repo / parent
        if dest.parent.resolve() == dest.parent:
            try:
                dest.rmdir()
            except OSError:
                pass


def finish_transaction():
    """The same recovery runs after an exception and on restart after a killed task."""
    if not JOURNAL.exists():
        return
    plan = json.loads(JOURNAL.read_text())
    repo = repo_path(plan["repo"])
    run = plan["run"]
    if not run or run in (".", "..") or Path(run).name != run:
        raise ValueError("同步恢复记录中的备份目录无效")
    backup = BACKUPS / run / plan["repo"]
    pending, previous = backup / "git-exchange", backup / "git-before"
    admin = repo / ".git"
    original_id = plan["admin"]

    def original(path):
        return path.exists() and file_signature(path.lstat())[:2] == original_id

    if original(pending):
        rename(pending, previous)
    elif not original(previous):
        if not original(admin):
            raise RuntimeError(f"工作区的 .git 已被其它操作替换。原文件备份位于 {backup}")
        for name, expected in plan["install"].items():
            valid_name(name)
            dest = repo / name
            if dest.parent.resolve() == dest.parent and os.path.lexists(dest):
                if file_signature(dest.lstat()) == expected:
                    dest.unlink()
        dirs = set()
        for name in plan["create_dirs"]:
            valid_name(name)
            dirs.add(Path(name))
        prune_empty(repo, dirs)
        conflicts = []
        for section, names in (("directories", plan["displace_dirs"]), ("worktree", plan["save"])):
            for name in names:
                valid_name(name)
                saved, dest = backup / section / name, repo / name
                if not os.path.lexists(saved):
                    continue
                if dest.parent.resolve() != dest.parent or os.path.lexists(dest):
                    conflicts.append(name)
                    continue
                dest.parent.mkdir(parents=True, exist_ok=True)
                rename(saved, dest)
        if conflicts:
            raise RuntimeError(f"以下路径在恢复时已被占用：{conflicts[:5]}。请移开后重试。备份位于 {backup}")

    token = backup / "sync-lock"
    for directory in (admin, pending, previous):
        lock = directory / "index.lock"
        if same_file(lock, token):
            lock.unlink()
    if pending.exists():
        shutil.rmtree(pending)
    JOURNAL.unlink()
    token.unlink()


def apply_snapshot(repo, incoming, backup, old, new):
    old_work = {p for p in old if not p.startswith(".git/")}
    new_work = {p for p in new if not p.startswith(".git/")}
    unchanged = {p for p in old_work & new_work if os.path.samestat(
        (repo / p).lstat(), (incoming / p).lstat())}
    save = sorted(old_work - unchanged)
    install = {}
    for name in sorted(new_work - unchanged):
        src = incoming / name
        item = src.lstat()
        if item.st_nlink > 1:
            # A link-dest basis can be reachable through a local symlink or path alias.
            with tempfile.TemporaryDirectory(dir=incoming.parent) as temp:
                separate = Path(temp) / "file"
                if stat.S_ISLNK(item.st_mode):
                    separate.symlink_to(os.readlink(src))
                else:
                    subprocess.run(["/bin/cp", "-cp", src, separate], check=True)
                separate.replace(src)
        install[name] = file_signature(src.lstat())
    parents = {d for name in install for d in Path(name).parents if d != Path(".")}
    create_dirs = sorted(str(p) for p in parents if not (repo / p).is_dir() or (repo / p).is_symlink())
    displace_dirs = []
    for name in install:
        dest = repo / name
        if dest.parent.resolve() == dest.parent and not dest.is_symlink() and dest.is_dir():
            displace_dirs.append(name)
    backup.mkdir(parents=True, exist_ok=True)
    pending = backup / "git-exchange"
    # A hard-linked reflog/config/hook could otherwise keep changing inside git-before.
    with tempfile.TemporaryDirectory(dir=incoming.parent) as temp:
        candidate = Path(temp) / ".git"
        subprocess.run(["/bin/cp", "-cpRP", incoming / ".git", candidate], check=True)
        if snapshot(repo) != old:
            raise ValueError("准备备份期间本机仓库发生变化，请重试")
        rename(candidate, pending)
    token = backup / "sync-lock"
    token.touch(exist_ok=False)
    plan = {"run": backup.relative_to(BACKUPS).parts[0], "repo": str(repo.relative_to(HOME)),
            "admin": file_signature((repo / ".git").lstat())[:2], "save": save,
            "install": install, "create_dirs": create_dirs, "displace_dirs": displace_dirs}
    record = backup / "transaction.json"
    with record.open("x") as stream:
        json.dump(plan, stream)
        stream.flush()
        os.fsync(stream.fileno())
    os.link(record, JOURNAL)
    try:
        for directory in (repo / ".git", pending):
            os.link(token, directory / "index.lock")
        for name in save:
            dest = backup / "worktree" / name
            dest.parent.mkdir(parents=True, exist_ok=True)
            src = repo / name
            if src.parent.resolve() != src.parent or file_signature(src.lstat()) != old[name]:
                raise ValueError(f"本机文件在同步期间发生变化 {name}")
            rename(src, dest)
        # Preserve existing directory permissions, ACLs and open directory handles.
        # Only a directory which must become a file needs to move.
        for name in displace_dirs:
            dest = repo / name
            for folder, dirs, leaves in os.walk(dest, onerror=raise_error):
                if leaves or any((Path(folder) / d).is_symlink() or d.casefold() == ".git" for d in dirs):
                    raise ValueError(f"目录仍有本机保留的内容 {name}")
            saved = backup / "directories" / name
            saved.parent.mkdir(parents=True, exist_ok=True)
            rename(dest, saved)
        for name in install:
            dest = repo / name
            if dest.parent.resolve() != dest.parent:
                raise ValueError(f"本机路径经过符号链接 {name}")
            dest.parent.mkdir(parents=True, exist_ok=True)
            rename(incoming / name, dest)
        if git_state(repo, token) != {p: v for p, v in old.items() if p.startswith(".git/")}:
            raise ValueError("同步期间本机 Git 状态发生变化，请重试")
        rename(repo / ".git", pending, RENAME_SWAP)
    finally:
        finish_transaction()


class Remote:
    def __init__(self, temp):
        self.ssh = ["/usr/bin/ssh", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=yes",
                    "-o", "ConnectTimeout=10", "-o", "ControlMaster=auto", "-o", "ControlPersist=15",
                    "-o", "ControlPath=" + str(temp / "ssh")]
        self.script = Path(__file__).read_bytes()

    def query(self, *args):
        cmd = shlex.join(["/usr/bin/python3", "-", "--source", *args])
        return json.loads(subprocess.check_output([*self.ssh, HOST, cmd], input=self.script))

    def pull(self, name, repo, incoming, files):
        args = ["/usr/bin/rsync", "-ltpRz", "--checksum", "--from0", "--files-from=-",
                "-e", shlex.join(self.ssh)]
        if repo.is_dir():
            args.append("--link-dest=" + str(repo))
        # Relative remote paths start in the SSH user's home.
        args.extend([HOST + ":" + shlex.quote(name + "/"), str(incoming) + "/"])
        subprocess.run(args, input=b"".join(os.fsencode(p) + b"\0" for p in files), check=True)


def sync_repo(remote, name, backup_root):
    repo = repo_path(name)
    exists = repo.is_dir() and (repo / ".git").is_dir()
    if not exists and (os.path.lexists(repo) or any(os.path.lexists(p / ".git") for p in repo.parents)):
        raise ValueError("目标已被其它目录或工作区占用")
    old = snapshot(repo) if exists else {}
    files, stamp, upstream = remote.query("manifest" if exists else "new-manifest", name)
    for path in files:
        valid_name(path, metadata=path.startswith(".git/"))
        if path.startswith(".git/") and not managed(path.split("/")[1]):
            raise ValueError(f"意外的 Git 数据路径 {path!r}")
    if ".git/HEAD" not in files:
        raise ValueError("远端缺少 Git HEAD")
    if exists:
        directories = {p for name in files if not name.startswith(".git/") for p in Path(name).parents}
        if any(os.path.lexists(repo / p / ".git") for p in directories if p != Path(".")):
            raise ValueError("同步路径与本机嵌套仓库重叠")
    with tempfile.TemporaryDirectory(prefix="incoming-", dir=backup_root) as work:
        incoming = Path(work)
        remote.pull(name, repo, incoming, files)
        if remote.query("stamp", name) != stamp or (exists and snapshot(repo) != old):
            raise ValueError("传输期间仓库发生变化，请重试")
        admin = incoming / ".git"
        for directory in ("objects", "refs/heads", "refs/tags"):
            (admin / directory).mkdir(parents=True, exist_ok=True)
        if not exists:
            git(incoming, "init", "--quiet")
            for key, value in upstream:
                git(incoming, "config", "--local", "--add", key, value)
            repo.parent.mkdir(parents=True, exist_ok=True)
            if repo_path(name) != repo or os.path.lexists(repo):
                raise ValueError("同步期间目标路径已被占用")
            rename(incoming, repo)
            return
        if files == sorted(old) and all(same_file(repo / p, incoming / p) for p in old):
            return
        retain_local_settings(repo, admin)
        apply_snapshot(repo, incoming, backup_root / name, old, files)


def run():
    os.umask(0o077)
    LOCK.parent.mkdir(parents=True, exist_ok=True)
    with LOCK.open("a") as lock, tempfile.TemporaryDirectory(dir="/tmp", prefix="gcc-") as temp:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return 75
        if JOURNAL.exists():
            print("先恢复上次中断的仓库同步。", flush=True)
            finish_transaction()
        remote = Remote(Path(temp))
        repos = remote.query("inventory")
        if not repos:
            raise ValueError("远端未找到仓库")
        BACKUPS.mkdir(parents=True, exist_ok=True)
        backup = Path(tempfile.mkdtemp(prefix=datetime.now().strftime("%Y%m%d-%H%M%S-"), dir=BACKUPS))
        print(f"从 {HOST} 拉取 {len(repos)} 个仓库。本次备份目录 {backup}", flush=True)
        failed = 0
        for i, repo in enumerate(repos, 1):
            print(f"[{i}/{len(repos)}] {repo}", flush=True)
            try:
                sync_repo(remote, repo, backup)
            except (OSError, ValueError, subprocess.CalledProcessError) as error:
                if JOURNAL.exists():
                    raise RuntimeError(f"同步恢复尚未完成，请重试。恢复记录位于 {JOURNAL}。{error}") from error
                failed += 1
                print(f"  未同步完成：{error}", file=sys.stderr)
        print(f"已同步 {len(repos) - failed} 个仓库，未完成 {failed} 个。")
        return 2 if failed else 0


if __name__ == "__main__":
    try:
        if sys.argv[1:2] == ["--source"]:
            print(json.dumps(source_query(sys.argv[2:])))
        else:
            sys.exit(run())
    except (OSError, ValueError, RuntimeError, subprocess.CalledProcessError) as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
