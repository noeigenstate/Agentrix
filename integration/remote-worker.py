"""Agentrix's Linux worker: every terminal opened on the host, each a channel of it, over one SSH connection."""
import base64
import concurrent.futures
import errno
import hashlib
import hmac
import json
import os
import queue
import re
import shlex
import shutil
import signal
import socket
import stat
import struct
import subprocess
import sys
import tempfile
import threading
import time
import uuid
from contextlib import contextmanager

PAGE_BYTES = 256 * 1024
LOCKED_BYTES = 4 * 1024 * 1024
# As checkEditSize in electron/project-files.cjs.
EDIT_TOO_LARGE = "这次保存的内容超过 4 MB，没有保存，文件没有改动，你的内容还在编辑器里。请删减一些，或分几次保存。"
FILE_CHANGED = "文件已被其他程序修改，请选择保留哪一份。"
DOWNLOAD_CHANGED = "远程文件已变化，请重试。"
OLD_NAME_TAKEN = "原来的位置已被占用，无法恢复原文件；没有改动任何内容。"
# As FOLDER_IS_LINK and NEW_FILE_KEPT in electron/project-git.cjs.
FOLDER_IS_LINK = "这个文件现在或原来所在的文件夹是一个链接，还原会改动链接指向的地方；没有改动任何内容。"
NEW_FILE_KEPT = "原来的文件已经恢复；新文件刚才又有改动，所以没有删除，现在两个文件都在。"
GIT_STEP_STOPPED = "这一步用时太久，已经停止；文件和之前一样。请稍后再试。"
FILE_KEPT_BESIDE = "还原没有顺利完成，两份都保留了：原来的那一份在同一个文件夹里，名为 %s。"
GIT_KILLED = "Git 中途停止了，请重试。"
# As NOT_SHOWN in electron/git-block-revert.cjs, word for word: the page's English is found by it.
NOT_SHOWN = ("Git 显示的内容和磁盘上的文件对不上（过滤器、ident 或编码转换改动了它），还原会丢掉或改掉没有显示的内容，所以没有改动任何内容；"
             "请在编辑器里手动改回，或先备份这个文件再到终端里用 git 还原。")
# What makes Git's view of a file differ from the disk. The first three can change what a line says, the others only its end.
GIT_ATTRIBUTES = ("filter", "ident", "working-tree-encoding", "text", "crlf", "eol")
MAX_READ = 256 * 1024
DOCUMENT_BYTES = 2 * 1024 * 1024
# Incoming non-open requests (claude-lead carries a 4 MiB guide + 15 KiB seat map, leaving a quarter for escaping/envelope).
MAX_MESSAGE = 5632 * 1024
# Outgoing replies stay inside the desktop's 2 MiB line cap (electron/remote-connection.cjs).
MAX_REPLY_MESSAGE = 2 * 1024 * 1024
# The initial request carries the dispatch helper, its runtime modules and the rendered routing guide.
MAX_OPEN_MESSAGE = 7424 * 1024
# Leave room for JSON escaping and the envelope. tests/boundary-dispatch.test.cjs reads these names.
DISPATCH_HELPER_BYTES = 440 * 1024
DISPATCH_MODULE_COUNT = 96
EVENT_CONNECTION_LIMIT = 32
# As MAX_REF_FOLDERS in electron/project-git.cjs.
GIT_REF_FOLDERS = 200
# Git stopped while it writes leaves an empty or missing file, or its lock on the index, so a step that writes has longer.
GIT_READ_SECONDS, GIT_WRITE_SECONDS = 8, 120
DISPATCH_MODULE_BYTES = 1024 * 1024
AGY_USAGE_SECONDS = 10
# How long a role helper has, once its lead's channel went away, to record its run's end and stop its role (end_tree).
CHANNEL_HANGUP_SECONDS = 5
TERMINAL_HANGUP_SECONDS = 1
ROUTING_GUIDE_BYTES = 4 * 1024 * 1024
DISPATCH_COMPANIONS = frozenset(("role-tools.cjs", "role-artifacts.cjs"))
# A detached run's receipt or board entry is read up to the size integration/dispatch-outbox.cjs accepts.
RUN_FILE_LIMIT = 1024 * 1024
DISPATCH_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.I)
# One reply line stays under the desktop's 2 MiB limit once in base64.
AGY_TRANSCRIPT_TAIL = 1024 * 1024
DISPATCH_SEQ = re.compile(r"([1-9][0-9]{0,15})\.json")
DISPATCH_FRAME_BYTES = 16384
DISPATCH_LAUNCH_BYTES = 64 * 1024
DISPATCH_INTERVENE_BYTES = 32 * 1024
DISPATCH_WRITERS_BYTES = 8 * 1024
DISPATCH_WRITERS_REPLY_BYTES = 16 * 1024
DISPATCH_WRITERS_LIMIT = 32
DISPATCH_LAUNCH_TEXT_BYTES = 16 * 1024
DISPATCH_LAUNCH_TEXT_CHARS = 4500
DISPATCH_INTERVENE_TEXT_CHARS = 4000
DISPATCH_LAUNCH_TIMEOUT = 68
DISPATCH_INTERVENE_TIMEOUT = 12
DISPATCH_AGENTS = frozenset(("claude", "codex", "agy"))
# The launch field that carries room pictures to each CLI: Claude runs through main's broker, which holds them.
ROOM_IMAGE_FIELD = {"claude": "brokerImageRef", "codex": "imageIds", "agy": "imageIds"}
# Launch arguments for a role's access, mirroring each worker's `roleArgs` in electron/features/cli-adapters/workers.cjs.
ROLE_ACCESS_ARGS = {"claude": lambda read_only: ["--permission", "dontAsk" if read_only else "acceptEdits"]}
READ_ONLY_ARGS = lambda read_only: ["--read-only"] if read_only else []
DISPATCH_POOL_OPS = frozenset(("dispatch-launch", "dispatch-intervene", "dispatch-stop"))
ROOM_IMAGE_LIMIT = 4
ROOM_IMAGE_TOTAL_BYTES = 4 * 1024 * 1024
ROOM_IMAGE_QUOTA_FILES = 64
ROOM_IMAGE_QUOTA_BYTES = 32 * 1024 * 1024
ROOM_IMAGE_TTL_SECONDS = 5 * 60
ROOM_IMAGE_ORPHAN_SECONDS = 24 * 60 * 60
# Open file transfers of one channel: the desktop sends one at a time and cancels a failed one; one left idle this long is dropped.
UPLOAD_LIMIT = 16
UPLOAD_IDLE_SECONDS = 15 * 60
# As LIMIT in electron/app/attached-files.cjs.
ATTACHED_FILE_BYTES = 100 * 1024 * 1024
# How the name of an attached file begins (_start_attachment): a picture's has its extension in place of the last dash.
ATTACHED_FILE_NAME = re.compile(r"\d{8}-\d{6}-[0-9a-f]{8}-")
COPY_SELECTION_LIMIT = 2000
COPY_FILE_LIMIT = 5000
COPY_DEPTH_LIMIT = 64
COPY_BYTE_LIMIT = 2 * 1024 * 1024 * 1024
NO_COPY_ID = object()
ROOM_IMAGE_MIMES = {"png": "image/png", "jpg": "image/jpeg", "webp": "image/webp"}
ROOM_IMAGE_NAME = re.compile(r"([a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12})\.(png|jpg|webp)", re.I)
VALID_SEAT = re.compile(r"[a-z][a-z0-9-]{0,31}(?:/[a-z][a-z0-9-]{0,23})?(?:#[2-9])?")
RESUME_SESSION_ID = re.compile(r"[A-Za-z0-9][\w-]{0,159}")
CONTROL_CHAR = re.compile(r"[\x00-\x1f\x7f]")
INVALID_TEXT_CONTROL = re.compile(r"[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]")
RESUME_UNAVAILABLE_PATTERN = re.compile(r"thread_resume|resume|session.*not found", re.I)
TIMEOUT_PATTERN = re.compile(r"timeout|timed out", re.I)
PREFIX = "PGW1 "
REFERENCE_STATE_LOCK = threading.Lock()
# The files being saved now, by every channel of this connection.
SAVING, SAVING_LOCK = set(), threading.Lock()
REFERENCE_LEASE_SECONDS = 10 * 60
REFERENCE_RETENTION_SECONDS = 30 * 24 * 60 * 60
LAUNCH_NOTE_FILE = "launch-note.txt"
IMAGE_TYPES = {".png": "image/png", ".apng": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jpe": "image/jpeg", ".jfif": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".avif": "image/avif", ".svg": "image/svg+xml", ".ico": "image/x-icon"}
# The form of a picture Codex generated, as electron/generated-image-path.cjs gives it.
GENERATED_IMAGE = re.compile(r"/generated_images/[^/]+/[^/]+\.(?:png|jpe?g|webp)$", re.I)
# A copy into the project: at most the size the app reads back over SSH (electron/features/files/file-cards.cjs), and the
# reasons a file system refuses it, said without the path.
GENERATED_BYTES = 16 * 1024 * 1024
COPY_ERRORS = {errno.EACCES: "没有写入项目文件夹的权限。", errno.EPERM: "没有写入项目文件夹的权限。", errno.EROFS: "项目所在的磁盘是只读的。", errno.ENOSPC: "磁盘空间不足。"}
VIDEO_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg", ".ogg": "video/ogg", ".mov": "video/quicktime", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo"}


STARTUP_NOTE_LIMIT = 8000

def trim_startup_note(note, limit=STARTUP_NOTE_LIMIT, guide_path=None):
    """Trim an expanded startup note to limit without cutting mid-sentence, keeping guide_path when installed."""
    if len(note) <= limit:
        return note
    def cut_at(budget):
        if budget <= 0:
            return ""
        end = 0
        for match in re.finditer(r"(?:[.!?](?=\s|$)|[。！？])", note[:budget + 1]):
            if match.end() <= budget:
                end = match.end()
        if end > 0:
            return note[:end].rstrip()
        space = note.rfind(" ", 0, budget + 1)
        return note[:space].rstrip() if space > 0 else note[:budget]
    head = cut_at(limit)
    if guide_path and guide_path not in head:
        tail = " Read %s for full routing details." % guide_path
        if len(tail) < limit:
            prefix = cut_at(limit - len(tail))
            return (prefix + tail).lstrip()
    return head

def write_guide_reference(filename, data):
    """Keep a path already named in a conversation bound to the same guide text."""
    try:
        info = os.lstat(filename)
    except FileNotFoundError: pass
    else:
        if not stat.S_ISREG(info.st_mode): raise ValueError("Unsafe remote routing guide.")
        with open(filename, "rb") as source:
            if source.read(len(data) + 1) != data: raise ValueError("Remote routing guide key already has different text.")
        os.chmod(filename, 0o400)
        return
    descriptor, temporary = tempfile.mkstemp(prefix=".guide-", dir=os.path.dirname(filename))
    try:
        with os.fdopen(descriptor, "wb") as target: target.write(data)
        os.replace(temporary, filename)
        os.chmod(filename, 0o400)
    finally:
        if os.path.exists(temporary): os.unlink(temporary)

@contextmanager
def reference_state_lock(state_dir):
    """Serialize lease acquisition with pruning, including separate SSH connections on the Linux host."""
    with REFERENCE_STATE_LOCK:
        private_directory(state_dir)
        descriptor = os.open(os.path.join(state_dir, ".lock"), os.O_RDWR | os.O_CREAT | getattr(os, "O_NOFOLLOW", 0), 0o600)
        try:
            if os.name == "posix":
                import fcntl
                fcntl.flock(descriptor, fcntl.LOCK_EX)
            yield
        finally: os.close(descriptor)

def has_active_lease(folder, now):
    with os.scandir(folder) as leases:
        return any(item.name.startswith(".lease-") and item.is_file(follow_symlinks=False)
                   and item.stat(follow_symlinks=False).st_mtime >= now - REFERENCE_LEASE_SECONDS for item in leases)

def prune_guide_state(state_dir, now=None):
    """Only expired, unleased guides can be removed."""
    now = time.time() if now is None else now
    def remove_readonly(function, filename, error):
        if not isinstance(error[1], PermissionError): raise error[1]
        os.chmod(filename, 0o700 if os.path.isdir(filename) else 0o600)
        function(filename)
    with reference_state_lock(state_dir), os.scandir(state_dir) as entries:
        for entry in entries:
            if not re.fullmatch(r"[a-f0-9]{64}", entry.name) or not entry.is_dir(follow_symlinks=False): continue
            try:
                info = entry.stat(follow_symlinks=False)
                if info.st_mtime >= now - REFERENCE_RETENTION_SECONDS or (hasattr(os, "getuid") and info.st_uid != os.getuid()): continue
                if has_active_lease(entry.path, now): continue
                shutil.rmtree(entry.path, onerror=remove_readonly)
            except OSError: pass

# The SSH bootstrap itself runs from stdin. Carry the wire reader in the existing notify script too.
WIRE_SOURCE = r'''
KEY_VALUE_LIMIT = 16 * 1024
SEAT_MAP_LIMIT = 15 * 1024

class WireError(ValueError):
    def __init__(self, code, channel, detail):
        self.code = "wire." + code
        super().__init__(channel + ": " + detail)

def check_wire_version(channel, received, version, versions):
    if type(version) in (int, float) and 1 <= version <= 9007199254740991 and version % 1 == 0 and version in versions:
        return
    if isinstance(received, str):
        label = re.sub(r"[\r\n\0]", " ", received[:80])
    elif isinstance(received, (dict, list)):
        label = "[object Object]" if isinstance(received, dict) else "[object Array]"
    else:
        label = json.dumps(received)
    raise WireError("unsupported_version", channel, "unsupported version " + label)

def read_wire_envelope(value, format=None, channel=None, versions=(1,), legacy=True):
    channel = channel or format or "JSONL"
    if isinstance(value, str):
        value = json.loads(value)
    if not isinstance(value, dict):
        raise WireError("invalid", channel, "expected a JSON object")
    key = "version" if format else "v"
    missing = key not in value
    version = value.get(key, 0)
    if not missing or not legacy:
        check_wire_version(channel, "0 (missing)" if missing else version, version, versions)
    if format and (not missing or "format" in value) and value.get("format") != format:
        raise WireError("invalid", channel, "expected format " + format)
    return {"value": value, "version": version, "legacy": missing}

def read_key_value(text, format=None, versions=(1,)):
    channel = format or "key=value"
    if not isinstance(text, str) or len(text.encode("utf-8")) > KEY_VALUE_LIMIT:
        raise WireError("invalid", channel, "expected UTF-8 text up to 16 KiB")
    rows = (text[1:] if text.startswith("\ufeff") else text).split("\n")
    if rows[-1] == "":
        rows.pop()
    values = {}
    for row in rows:
        key, equals, value = row.partition("=")
        if not equals or not re.fullmatch(r"[a-z][a-z0-9_]*", key) or "\r" in value or "\0" in value or key in values:
            raise WireError("invalid", channel, "invalid or repeated key=value record")
        values[key] = value
    file_format = values.get("format", "")
    if not re.fullmatch(r"agentrix\.[a-z][a-z0-9-]*", file_format) or (format is not None and format != file_format) or "version" not in values:
        raise WireError("invalid", channel, "expected format and version")
    received = values["version"]
    version = int(received) if len(received) <= 16 and re.fullmatch(r"[1-9][0-9]*", received) else None
    check_wire_version(file_format, received, version, versions)
    return values

def write_key_value(values, format=None, versions=(1,)):
    channel = format or "key=value"
    if not isinstance(values, dict):
        raise WireError("invalid", channel, "expected key=value fields")
    for key, value in values.items():
        if not isinstance(key, str) or not re.fullmatch(r"[a-z][a-z0-9_]*", key) or not isinstance(value, str) or re.search(r"[\r\n\0]", value):
            raise WireError("invalid", channel, "invalid key=value field")
    text = "".join(key + "=" + value + "\n" for key, value in values.items())
    read_key_value(text, format, versions)
    return text

def write_shell_fields(format, **fields):
    return write_key_value(dict({"format": format, "version": "1"}, **fields), format)
'''
exec(WIRE_SOURCE)

def encode_seat_map(seats):
    return json.dumps({"format": "agentrix.seat-map", "version": 1, "seats": seats}, separators=(",", ":"))

# The owner shell's two reports: its prompt (whether it can run Codex and where it stands) and the typed `agentrix`, which
# asks the desktop for the Agentrix view. Nothing else crosses this socket.
NOTIFY_SOURCE = r'''import json,os,socket,sys,time
try:
    kind=sys.argv[1] if len(sys.argv)>1 else ""
    if kind not in ("shell-prompt","open-view"): sys.exit(0)
    token_file=os.environ.get("AGENTRIX_EVENT_TOKEN_FILE")
    if token_file:
        with open(token_file,encoding="utf-8") as source_file: token=source_file.read()
    else: token=os.environ["AGENTRIX_TOKEN"]
    event={"v":1,"type":kind,"token":token,"sentAt":int(time.time()*1000)}
    if kind=="shell-prompt":
        event.update(cwd=os.getcwd(),codexAvailable=len(sys.argv)>2 and sys.argv[2]=="1",
                     codexHome=os.environ.get("CODEX_HOME",os.path.expanduser("~/.codex")))
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as client:
        client.settimeout(2)
        client.connect(os.environ["AGENTRIX_SOCKET"])
        client.sendall((json.dumps(event)+"\n").encode())
except Exception: pass
'''

# The owner's own shell: every CLI typed there runs as it would in any other terminal, untracked. It reads what a plain
# `ssh host` login reads, so PATH and the tools found match that login; the prompt report and `agentrix` come after the
# owner's files, whose failing lines end only the file they are in.
BASH_SOURCE = r'''# A login file that hands over to another program (exec zsh) would end this shell and its reports: the hand-over is left out.
exec() {
    if [ "$BASH_SUBSHELL" -gt 0 ] || [ "$#" -eq 0 ]; then builtin exec "$@"; return; fi
    printf 'Kapelo：登录文件里的 exec %s 没有执行，这个终端仍是 Bash。\n' "$*" >&2
}
if [ -r /etc/profile ]; then . /etc/profile; fi
__pg_bashrc=1
for __pg_profile in "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
    if [ -r "$__pg_profile" ]; then
        # A login file that names ~/.bashrc loads it itself.
        if grep -Eq '^[^#]*bashrc' "$__pg_profile" 2>/dev/null; then __pg_bashrc=0; fi
        . "$__pg_profile"
        break
    fi
done
if [ "$__pg_bashrc" = 1 ] && [ -r "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
unset __pg_profile __pg_bashrc
unset -f exec
cd -- "$AGENTRIX_ROOT" || exit 1
unset AGENTRIX_READING_NOTE AGENTRIX_READING_NOTE_FILE AGENTRIX_BOOTSTRAP AGENTRIX_REMOTE_ROLE_TOOLS AGENTRIX_SSH_HANDOFF_FILE AGENTRIX_SEATS AGENTRIX_STANDALONE_TEAM_ROOT
__pg_prompt() {
    local result=$? available=0
    if type -P codex >/dev/null; then available=1; fi
    "$AGENTRIX_PYTHON" "$AGENTRIX_NOTIFY_FILE" shell-prompt "$available" >/dev/null 2>&1 || :
    return "$result"
}
# The one word Agentrix takes from this shell: it asks the desktop for the Agentrix view. Its own line says only that the
# request was sent: the desktop opens the view or answers with a line of its own.
agentrix() {
    if [ "$#" -gt 0 ]; then printf '%s\n' '用法：agentrix（不带参数，进入 Kapelo 版面）' >&2; return 2; fi
    printf '%s\n' '已向 Kapelo 发出进入版面的请求。'
    "$AGENTRIX_PYTHON" "$AGENTRIX_NOTIFY_FILE" open-view >/dev/null 2>&1 || :
}
if declare -p PROMPT_COMMAND 2>/dev/null | grep -q 'declare -a'; then
    PROMPT_COMMAND=(__pg_prompt "${PROMPT_COMMAND[@]}")
else
    PROMPT_COMMAND="__pg_prompt${PROMPT_COMMAND:+; $PROMPT_COMMAND}"
fi
# Keep Shift+Enter as an inserted newline at the Bash prompt as well as in
# TUIs such as Codex. These bindings are private to this generated shell rc.
bind -m emacs-standard '"\e[13;2u":"\C-v\C-j"' 2>/dev/null || true
bind -m vi-insertion '"\e[13;2u":"\C-v\C-j"' 2>/dev/null || true
printf '\033[36m  KAPELO / SSH\033[0m\n\n'
'''

class NotRegularFile(ValueError): pass

def open_regular(name, folder=None):
    """A regular file opened for reading without following a final link or waiting on a pipe (name is within folder, a
    descriptor, when given)."""
    flags = os.O_RDONLY | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0)
    descriptor = os.open(name, flags) if folder is None else os.open(name, flags, dir_fd=folder)
    if not stat.S_ISREG(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        raise NotRegularFile("只能读取普通文件。")
    return os.fdopen(descriptor, "rb")


def check_overwrite(target, directory=False):
    if not os.path.lexists(target): return False
    mode = os.lstat(target).st_mode
    if stat.S_ISLNK(mode): raise ValueError("不能覆盖远程符号链接。")
    if stat.S_ISDIR(mode):
        if not directory: raise ValueError("目标位置存在同名文件夹，无法用文件覆盖。")
    elif not stat.S_ISREG(mode): raise ValueError("无法传输符号链接或非常规文件。")
    elif directory: raise ValueError("目标位置存在同名文件，无法用文件夹覆盖。")
    return True


def validate_copy_id(copy_id):
    if not isinstance(copy_id, str) or not copy_id.strip(): raise ValueError("无效的复制任务标识。")


def copy_blocks(reader, writer, remaining, check_cancel):
    while remaining:
        check_cancel()
        block = reader.read(min(remaining, MAX_READ))
        check_cancel()
        if not block: raise ValueError("源文件已变化，请重试。")
        writer.write(block)
        remaining -= len(block)
    check_cancel()
    if reader.read(1): raise ValueError("源文件已变化，请重试。")


# What a disk without hard links answers to one.
NO_HARD_LINKS = (errno.EPERM, errno.EOPNOTSUPP, errno.ENOTSUP, errno.EXDEV, errno.ENOSYS)

def install_transfer(temporary, target, overwrite, check_cancel=lambda: None):
    if overwrite:
        check_overwrite(target)
        check_cancel()
        os.replace(temporary, target)
        return
    # A file created by another process during the transfer must survive, even without hard links.
    try: os.link(temporary, target)
    except OSError as error:
        if error.errno not in NO_HARD_LINKS: raise
        check_cancel()
        with open_regular(temporary) as reader, exclusive_writer(target, check_cancel=check_cancel) as writer:
            copy_blocks(reader, writer, os.fstat(reader.fileno()).st_size, check_cancel)


# A revert gives a file a private name beside it, so that no moment of it leaves the text without a name.
def private_name(target):
    return os.path.join(os.path.dirname(target), ".agentrix-revert-" + os.urandom(6).hex())

def is_same_text(one, two):
    """Whether two looks found the same file, not written in between. Its change time does not count: a new name for it renews that."""
    return all(getattr(one, key) == getattr(two, key) for key in ("st_dev", "st_ino", "st_size", "st_mtime_ns"))

class GitRefused(ValueError):
    """Git found before it wrote anything that it cannot do the step."""

class GitCut(ValueError):
    """Git was stopped, or failed, while it may have been writing."""

def git_failure(args, code, said):
    """The error for a git command that failed. One that says for certain what became of the files has its own kind (write_step)."""
    # A filter that fails does so after git took the file away.
    is_cut = re.search(r"^error: (?:unable to write file|failed to write to|closing file) |^fatal: .*: smudge filter .* failed$", said, re.MULTILINE)
    if code < 0 or is_cut: return GitCut(said or GIT_KILLED)
    # git apply checks the whole patch first and ends with 1 when it does not fit; what fails later ends with 128.
    if args[0] == "apply" and code == 1 or args[0] == "checkout-index" and said.endswith(" already exists, no checkout"): return GitRefused(said)
    return ValueError(said)

def is_linked_submodule(error):
    """As isLinkedSubmodule in electron/project-git.cjs: newer Git ends a read that looks inside a submodule where a link stands in its place."""
    return "expected submodule path '" in str(error)

def text_at(filename):
    """The kind of what stands at filename and its text; None where nothing does. Git may change line ends as it writes, so CR does not count."""
    info = Worker.lstat_or_none(filename)
    if not info: return None
    kind = stat.S_IFMT(info.st_mode)
    if kind == stat.S_IFLNK: return kind, os.fsencode(os.readlink(filename))
    if kind != stat.S_IFREG: return kind, None
    with open_regular(filename) as file: return kind, file.read().replace(b"\r", b"")

def reverted_text(found, patch):
    """What git apply -R makes of found, as text_at gives both. The patch is one of the file as it is, so its line numbers hold."""
    for section in reversed(re.split(r"^diff --git ", patch.replace("\r", ""), flags=re.MULTILINE)[1:]):
        header, *hunks = re.split(r"^@@ ", section, flags=re.MULTILINE)
        if "\nnew file mode " in header:
            found = None
            continue
        rows = re.findall(rb"[^\n]*\n|[^\n]+", found[1] if found else b"")
        for hunk in reversed(hunks):
            start, count = re.match(r"-\S+ \+(\d+)(?:,(\d+))? @@", hunk).groups("1")
            before, sign = [], ""
            for row in hunk.split("\n")[1:-1]:
                # "\\ No newline at end of file" is about the row above it.
                if row[:1] == "\\" and sign != "+": before[-1] = before[-1][:-1]
                sign = row[:1]
                if sign in ("", " ", "-"): before.append((row[1:] + "\n").encode("utf-8"))
            at = int(start) - (count != "0")
            rows[at:at + int(count)] = before
        is_link = re.search(r"^(?:deleted file mode|index \S+) 120000$", header, re.MULTILINE)
        found = stat.S_IFLNK if is_link else stat.S_IFREG, b"".join(rows)
    return found

# A block is taken back in the file's own bytes, by the rules of electron/git-block-revert.cjs; tests/git-remote-block-revert.test.cjs runs both on one list.
def split_lines(data): return re.findall(rb"[^\n]*\n|[^\n]+", data)

def unix_ends(data): return data.replace(b"\r\n", b"\n")

def is_said(value): return value not in ("unspecified", "unset")

def blob_id(data, length):
    return hashlib.new("sha1" if length == 40 else "sha256", b"blob %d\0" % len(data) + data).hexdigest()

def mode_before(header, info):
    """The file's rights, with the right to run it as it was before the patch."""
    mode, old = stat.S_IMODE(info.st_mode), re.search(r"^old mode 100(\d{3})\nnew mode 100\d{3}$", header, re.MULTILINE)
    if not old: return mode
    return mode | (mode & 0o444) >> 2 if old.group(1) == "755" else mode & ~0o111

def placed_alone(patch, reverse):
    """The patch as git apply gets it. Git looks for a hunk from where it stands once the hunks before it are applied, and takes the nearest passage that
    fits. A hunk alone has none before it, so both its starts become that of the side it is applied to, which is its exact place."""
    hunks = re.findall(r"^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@", patch, re.MULTILINE)
    # A side without lines is a whole file, which has one place only.
    if len(hunks) != 1 or "0" in hunks[0][1::2]: return patch
    start = hunks[0][2 if reverse else 0]
    return re.sub(r"^@@ -\d+(\S*) \+\d+", r"@@ -%s\g<1> +%s" % (start, start), patch, count=1, flags=re.MULTILINE)

def hunk_rows(hunk):
    """Where a hunk (without its first @@) begins in the file, and its lines as [sign, text, whether it has no line break]."""
    start, count = re.match(r"-\S+ \+(\d+)(?:,(\d+))? @@", hunk).groups("1")
    rows = []
    for row in hunk.encode("utf-8").split(b"\n")[1:-1]:
        if row[:1] == b"\\": rows[-1][2] = True
        # Git can omit the space on empty context lines.
        else: rows.append([row[:1], row[1:], False] if row[:1] in (b" ", b"+", b"-") else [b" ", row, False])
    return int(start) - (count != "0"), rows

def end_on_disk(line, text, is_bare):
    """How the line on disk ends where the hunk shows it as text; None where it has no line break."""
    if is_bare and line == text: return None
    for end in () if is_bare else (b"\n", b"\r\n"):
        if line == text + end: return end
    raise ValueError("无效的补丁。")

def taken_back(data, hunks):
    """The file's lines with the hunks taken back, each with whether it was restored. A restored line gets the end of the line that stood for it,
    else that of the lines beside it."""
    lines, result, at = split_lines(data), [], 0
    for first, rows in map(hunk_rows, hunks):
        result += [(line, False) for line in lines[at:first]]
        at = following = max(at, min(first, len(lines)))
        ends = []
        for sign, text, is_bare in rows:
            ends.append(None if sign == b"-" else end_on_disk(lines[following] if following < len(lines) else None, text, is_bare))
            following += sign != b"-"
        around = [end for row, end in zip(rows, ends) if end and row[0] == b" "] + [end for end in ends if end]
        beside, index = around[0] if around else b"\n", 0
        while index < len(rows):
            start = index
            while index < len(rows) and rows[index][0] == b"-": index += 1
            added = index
            while index < len(rows) and rows[index][0] == b"+": index += 1
            for old in range(start, added):
                _, text, is_bare = rows[old]
                instead = added + old - start
                if instead < index: beside = ends[instead] or beside
                result.append((text if is_bare else text + (b"\n" if text.endswith(b"\r") else beside), True))
            at += index - added
            if index > start: continue
            beside = ends[index] or beside
            result.append((lines[at], False))
            at, index = at + 1, index + 1
    return result + [(line, False) for line in lines[at:]]

def keeps_rest(lines, data):
    """Whether data holds every line of taken_back that was not restored as it is."""
    found = split_lines(data)
    return len(found) == len(lines) and all(restored or line == now for (line, restored), now in zip(lines, found))

def name_also(source, target):
    """Gives the file source the name target too, where nothing may stand; a disk without hard links gets a copy with its rights."""
    info = os.lstat(source)
    if stat.S_ISLNK(info.st_mode): return os.symlink(os.readlink(source), target)
    install_transfer(source, target, False)
    if not os.path.samestat(os.lstat(target), info):
        keep_owner(target, info)
        os.chmod(target, stat.S_IMODE(info.st_mode))

def move_to_free(private, target):
    """Gives the file private the name target instead, where nothing may stand."""
    if stat.S_ISLNK(os.lstat(private).st_mode): os.symlink(os.readlink(private), target)
    else:
        try: os.link(private, target)
        except OSError as error:
            if error.errno not in NO_HARD_LINKS: raise
            # A copy needs room and could end halfway, so an empty file takes the free place and the whole text replaces it at once.
            with exclusive_writer(target): pass
            try: return os.replace(private, target)
            except OSError:
                if not os.lstat(target).st_size: os.unlink(target)
                raise
    os.unlink(private)

def move_back(private, target):
    """Gives what stands under a private name its own name again, replacing nothing."""
    if stat.S_ISDIR(os.lstat(private).st_mode): return os.rename(private, target)
    try: move_to_free(private, target)
    except FileExistsError: raise ValueError(FILE_KEPT_BESIDE % os.path.basename(private))

def set_aside(target, seen):
    """Moves target to a private name and returns that; None, with the file back in its place, when it is not the one seen."""
    private = private_name(target)
    os.rename(target, private)
    if is_same_text(os.lstat(private), seen): return private
    move_back(private, target)
    return None


# The hidden file a save fills beside the one it is for. Its name tells which that is and how long the finished text is, for one a crash leaves behind
# (Worker.edit_leftovers); the desktop's saves name theirs the same way (electron/project-files.cjs).
EDIT_LEFTOVER = re.compile(r"\.agentrix-edit-(?:([0-9a-f]{16})-([0-9]+)-[0-9a-z_-]{8,36}\.tmp|[0-9a-f-]{36}\.tmp|[0-9a-f]{16}|[0-9a-z_]{8})")
# No save runs for a day.
EDIT_LEFTOVER_SECONDS = 24 * 60 * 60

def edit_name(target):
    return hashlib.sha256(os.fsencode(os.path.basename(target))).hexdigest()[:16]

def keep_owner(filename, info):
    """A save puts a new file in the old one's place: it stays with the same user and group as far as the account may, or a save by root would lock its user out."""
    if not hasattr(os, "chown"): return
    for owner in (info.st_uid, -1):
        try: return os.chown(filename, owner, info.st_gid)
        except OSError: pass


def edit_prefix(target, size):
    return ".agentrix-edit-%s-%d-" % (edit_name(target), size)

def is_start_of(left, size, filename):
    """Whether the file begins with all that the left one holds, so that nothing is lost with it."""
    if not size: return True
    with open_regular(left) as one, open_regular(filename) as other:
        while size:
            part = one.read(min(65536, size))
            if not part or other.read(len(part)) != part: return False
            size -= len(part)
    return True


# One write of a file at a time. One the desktop gave up waiting for may still be running: both would pass the revision check and the older text could
# land last, so the next one is refused as the desktop refuses it, and holds no thread the other requests need.
@contextmanager
def saving(filename):
    with SAVING_LOCK:
        if filename in SAVING: raise ValueError("此文件正在保存，请稍候。")
        SAVING.add(filename)
    try: yield
    finally:
        with SAVING_LOCK: SAVING.discard(filename)


def is_dispatch_event_type(kind):
    return kind == "room-message" or (isinstance(kind, str) and kind.startswith("dispatch-"))


def agent_of_model(model):
    if not isinstance(model, str) or not model: return None
    if re.match(r"^(?:opus|sonnet|haiku|fable|claude-)", model): return "claude"
    if re.match(r"^(?:agy:|gemini-)", model): return "agy"
    return "codex"


def launch_seat_choice(seat, seats):
    if not isinstance(seat, str) or not isinstance(seats, dict): return None, None
    base, _, specialty = seat.partition("#")[0].partition("/")
    chosen = specialty if base == "developer" and specialty and specialty in seats else (base if base in seats else None)
    if base == "orchestrator" or chosen == "orchestrator": return None, None
    choice = seats.get(chosen) if chosen else None
    return (chosen, choice) if isinstance(choice, dict) else (None, None)


def seat_access(choice):
    access = choice.get("access")
    if access is None and isinstance(choice.get("tools"), dict):
        return "scoped" if choice["tools"].get("write") == "scoped" else "read"
    return access


def valid_room_text(value, limit):
    return isinstance(value, str) and bool(value.strip()) and len(value) <= limit and not INVALID_TEXT_CONTROL.search(value)


def clean_diagnostic(value, limit=300):
    if not isinstance(value, str): return ""
    return " ".join(CONTROL_CHAR.sub(" ", value).split())[:limit]


def writer_summary(run_id, seat, title):
    valid_seat = seat if isinstance(seat, str) and VALID_SEAT.fullmatch(seat) else None
    clean_title = clean_diagnostic(title, 1024) if isinstance(title, str) else ""
    return {"id": run_id, "seat": valid_seat, "title": clean_title or valid_seat or run_id}


def real_target(file):
    parent, suffix = file, []
    while not os.path.lexists(parent):
        following = os.path.dirname(parent)
        if following == parent: return None
        suffix.insert(0, os.path.basename(parent))
        parent = following
    return os.path.normpath(os.path.join(os.path.realpath(parent), *suffix))


def file_digest(source):
    """An open file's size and SHA-256, read a mebibyte at a time."""
    digest, size = hashlib.sha256(), 0
    for block in iter(lambda: source.read(1 << 20), b""): digest.update(block); size += len(block)
    return size, digest.hexdigest()


@contextmanager
def exclusive_writer(name, folder=None, mode=0o600, check_cancel=None):
    """Remove a partial write only if we succeeded in creating the file."""
    flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_BINARY", 0)
    descriptor = os.open(name, flags, mode, dir_fd=folder)
    try:
        with os.fdopen(descriptor, "wb") as output:
            yield output
            output.flush(); os.fsync(output.fileno())
        if check_cancel: check_cancel()
    except BaseException:
        try: os.unlink(name, dir_fd=folder)
        except FileNotFoundError: pass
        raise


def write_new(name, folder, data):
    with exclusive_writer(name, folder, 0o644) as output: output.write(data)


def install_file(folder, name, data):
    """A new file of that name in folder (a descriptor), never replacing one: False when the name was taken meanwhile.
    As in finish_upload, a hard link installs the whole file at once; a file system without hard links (EPERM,
    EOPNOTSUPP, ENOTSUP) gets it written under its name directly."""
    temporary = ".agentrix-copy-" + os.urandom(6).hex()
    write_new(temporary, folder, data)
    try:
        os.link(temporary, name, src_dir_fd=folder, dst_dir_fd=folder)
        return True
    except FileExistsError: return False
    except OSError as error:
        if error.errno not in (errno.EPERM, errno.EOPNOTSUPP, errno.ENOTSUP): raise
    finally: os.unlink(temporary, dir_fd=folder)
    try: write_new(name, folder, data)
    except FileExistsError: return False
    return True

def image_type(data):
    if data.startswith(b"\x89PNG\r\n\x1a\n"): return "image/png"
    if data.startswith(b"\xff\xd8\xff"): return "image/jpeg"
    if data[:6] in (b"GIF87a", b"GIF89a"): return "image/gif"
    if data[:4] == b"RIFF" and data[8:12] == b"WEBP": return "image/webp"
    if len(data) >= 26 and data.startswith(b"BM"):
        size, reserved, pixels, dib = struct.unpack_from("<IIII", data, 2)
        if not reserved and dib >= 12 and 14 + dib <= pixels < size: return "image/bmp"
    if data.startswith(b"\0\0\1\0"): return "image/x-icon"
    if data[4:8] == b"ftyp" and (b"avif" in data[8:] or b"avis" in data[8:]): return "image/avif"
    return None

# Marked lines, because a login shell's startup files may print anything before them.
TOOL_LOOKUP = r'''printf '\nAGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=%s\nAGENTRIX_AGY=%s\nAGENTRIX_CLAUDE=%s\nAGENTRIX_NODE=%s\nAGENTRIX_PATH=%s\n' \
    "$(type -P codex)" "$(type -P agy)" "$(type -P claude)" "$(type -P node)" "$PATH"'''

# `curl -I www.google.com`, quiet and bounded, with curl's last words kept apart from what the login files print.
NETWORK_PROBE = r'''if ! type -P curl >/dev/null; then printf '\nAGENTRIX_PROBE=no_curl\n'; exit 0; fi
__pg_error=$(curl -sS -I --max-time 8 www.google.com 2>&1 >/dev/null); __pg_status=$?
printf '\nAGENTRIX_PROBE=%s\nAGENTRIX_PROBE_ERROR=%s\n' "$__pg_status" "$(printf '%s\n' "$__pg_error" | tail -n 1)"'''

# Each native CLI's name, whether its process group is reaped with it, and how many may run at once on a channel.
# Concurrency cap on simultaneous Claude Code processes (not a setting cap on how many roles a team may enable).
CLAUDE_PROCESS_LIMIT = 62
def process_table():
    """Each process of this host as (pid, parent, session), read from /proc; empty where there is none."""
    rows = []
    try: names = os.listdir("/proc")
    except OSError: return rows
    for name in names:
        if not name.isdigit(): continue
        try:
            with open("/proc/%s/stat" % name, "rb") as stat: data = stat.read()
            fields = data[data.rindex(b")") + 2:].split()
            rows.append((int(name), int(fields[1]), int(fields[3])))
        except (OSError, ValueError, IndexError): continue
    return rows

def tree_of(leader):
    rows = process_table()
    children = {}
    for pid, parent, _ in rows: children.setdefault(parent, []).append(pid)
    doomed = {pid for pid, _, session in rows if session == leader}
    queue = list(doomed | {leader})
    while queue:
        for pid in children.get(queue.pop(), []):
            if pid not in doomed: doomed.add(pid); queue.append(pid)
    return doomed - {os.getpid()}

def living(pids):
    """The pids that are still running (a zombie has ended)."""
    alive = set()
    for pid in pids:
        try:
            with open("/proc/%d/stat" % pid, "rb") as stat: data = stat.read()
            if data[data.rindex(b")") + 2:].split()[0] != b"Z": alive.add(pid)
        except (OSError, ValueError, IndexError): continue
    return alive

def process_alive(pid):
    """run-liveness.cjs processAlive on this computer: True or False, None when it cannot be told."""
    if type(pid) is not int or pid <= 0: return None
    try: os.kill(pid, 0)
    except ProcessLookupError: return False
    except OSError: return None
    return True

def hang_up(leaders, seconds):
    """Hangs up the trees of `leaders` as a closed terminal is, and waits up to `seconds` for them to end: a role helper then records
    its run ended by the lost connection (integration/dispatch.cjs onHangup) and stops its role. end_tree kills what is left."""
    if os.name != "posix" or not leaders: return
    trees = set().union(*(tree_of(leader) | {leader} for leader in leaders))
    for pid in trees:
        try: os.kill(pid, signal.SIGHUP)
        except OSError: pass
    deadline = time.monotonic() + seconds
    while living(trees - set(leaders)) and time.monotonic() < deadline: time.sleep(0.1)

def end_tree(leader):
    """Ends a process the worker started in a session of its own and everything it started: the processes still in its session,
    including those whose parent has exited, and the descendants that moved to a session of their own. Local Agentrix ends a
    role's whole tree the same way, so no command of a role outlives it."""
    if os.name != "posix": return
    doomed = tree_of(leader)
    try: os.killpg(leader, signal.SIGKILL)
    except OSError:
        try: os.kill(leader, signal.SIGKILL)
        except OSError: pass
    for pid in doomed - {leader}:
        try: os.kill(pid, signal.SIGKILL)
        except OSError: pass

def end_child(child, grace=3):
    """Ends a child the worker started in a session of its own with its whole tree, then reaps it; a pipe that something which
    left the tree still holds is waited on for `grace` seconds at most."""
    if os.name == "posix": end_tree(child.pid)
    else:
        try: child.kill()
        except OSError: pass
    try: child.communicate(timeout=grace)
    except subprocess.TimeoutExpired: child.wait()

def run_session(argv, timeout, **options):
    """subprocess.run in a session of its own whose whole tree ends when the time runs out: subprocess.run kills its first
    process alone, and what a login shell started (curl, a startup file's commands) would live on."""
    child = subprocess.Popen(argv, start_new_session=os.name == "posix", **options)
    try: stdout, stderr = child.communicate(timeout=timeout)
    except subprocess.TimeoutExpired:
        end_child(child)
        raise
    return subprocess.CompletedProcess(argv, child.returncode, stdout, stderr)

NATIVE_PROCESS ={"codex": ("Codex", False, 1), "agy": ("agy", True, 1), "claude": ("Claude Code", True, CLAUDE_PROCESS_LIMIT), "shell": ("shell", True, 4)}
# A role helper's connection to the desktop's role control, carried over the channel: its first line (the registration) at most,
# and how many at once.
CONTROL_REGISTER_BYTES = 65536
CONTROL_CONNECTION_LIMIT = 64
# The desktop's bytes waiting for one helper that is slow to read them: past this, its connection is closed.
CONTROL_BUFFER_BYTES = 4 * 1024 * 1024

class CarriedControl:
    """The desktop's side of one carried control connection: its bytes are written to the helper in the order they came, by a
    thread of this connection's own, so a helper that stops reading holds up only its own connection. More than
    CONTROL_BUFFER_BYTES waiting, or a write the helper does not take within the socket's timeout, closes the connection: the
    helper then sees its control lost, and the desktop a control-close, so the role's run ends."""
    def __init__(self, client):
        self.client, self.pending, self.waiting, self.lock, self.ended = client, queue.Queue(), 0, threading.Lock(), False
        threading.Thread(target=self.write_loop, daemon=True).start()

    def put(self, data):
        """Queues bytes to write, or the connection's end (None)."""
        with self.lock:
            if self.ended: return
            if data is not None and self.waiting + len(data) <= CONTROL_BUFFER_BYTES: self.waiting += len(data)
            else: self.ended, data = True, None
        if data is None: self.close()
        self.pending.put(data)

    def write_loop(self):
        while True:
            data = self.pending.get()
            if data is None: break
            with self.lock: self.waiting -= len(data)
            try: self.client.sendall(data)
            except OSError: break
        with self.lock: self.ended = True
        self.close()

    def close(self):
        try: self.client.shutdown(socket.SHUT_RDWR)
        except OSError: pass
VERSION = r"[0-9]{1,6}(?:\.[0-9]{1,6}){2}"
# What the desktop may set for the server's Claude Code: the SDK's own switches, never a credential or the route it bills.
CLAUDE_SWITCH = re.compile(r"CLAUDE_(?:CODE|AGENT_SDK)_[A-Z0-9_]{1,100}")
CLAUDE_CREDENTIAL = re.compile(r"CLAUDE_CODE_(?:OAUTH|API_KEY|AUTH|SESSION_ACCESS_TOKEN|USE_)")
# A saved conversation's transcript as the server's Claude Code keeps it: its id, the newest part read at most, a page of it per answer.
CLAUDE_SESSION = re.compile(r"[\w-]{1,100}")
CLAUDE_TRANSCRIPT_LIMIT = 32 * 1024 * 1024
CLAUDE_TRANSCRIPT_PAGE = 1024 * 1024
# A page of the folder's saved conversations: its rows, the files looked at for it, and how much of each file's start and end is read.
CLAUDE_SAVED = re.compile(r"([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})\.jsonl", re.I)
CLAUDE_HISTORY_ROWS, CLAUDE_HISTORY_FILES = 30, 100
CLAUDE_HISTORY_HEAD, CLAUDE_HISTORY_TITLE = 4 * 1024 * 1024, 256 * 1024
# What an owner's `!` command does not get from the environment, as on the desktop (electron/features/claude-sdk/shell.cjs).
SHELL_SECRET = re.compile(r"^(?:ANTHROPIC_|OPENAI_|CLAUDE_CODE_(?:OAUTH|API_KEY|AUTH|SESSION_ACCESS_TOKEN)|CLAUDE_(?:OAUTH|API_KEY|AUTH)"
    r"|CODEX_(?:API_KEY|AUTH|ACCESS_TOKEN)|AWS_(?:ACCESS_KEY_ID$|ACCESS_KEY$|SECRET_ACCESS_KEY$|SESSION_TOKEN$|SECURITY_TOKEN$"
    r"|WEB_IDENTITY_TOKEN_FILE$|CONTAINER_AUTHORIZATION_TOKEN(?:_FILE)?$|BEARER_TOKEN_BEDROCK$)|AZURE_|GOOGLE_APPLICATION_CREDENTIALS$)"
    r"|(?:^|_)(?:API_KEY|API_TOKEN|AUTH_TOKEN|ACCESS_TOKEN|SECRET_ACCESS_KEY)$", re.I)

def claude_entries(data):
    for line in data.split(b"\n"):
        try: entry = json.loads(line)
        except (ValueError, RecursionError): continue
        if isinstance(entry, dict): yield entry

def claude_prompt(entry):
    """The words of an owner's prompt, "" for any other entry: a tool's result, a command's record or what the CLI adds itself."""
    message = entry.get("message")
    if entry.get("type") != "user" or entry.get("isMeta") or entry.get("isCompactSummary") or not isinstance(message, dict): return ""
    content = message.get("content")
    if isinstance(content, list):
        content = " ".join(part["text"] for part in content if isinstance(part, dict) and part.get("type") == "text" and isinstance(part.get("text"), str))
    content = content.strip() if isinstance(content, str) else ""
    return "" if re.match(r"<[a-z][\w-]*>|\[?Caveat:", content) else content

def claude_saved(handle, size):
    """(folder, title) of a saved conversation: the folder it recorded first, None when its start names none, and the title Claude
    Code shows for it: the owner's name for it, its own, its summary or the first prompt."""
    folder, prompt, names, read = None, "", {}, 0
    def note(entry):
        for kind, field in (("custom-title", "customTitle"), ("ai-title", "aiTitle"), ("summary", "summary")):
            if entry.get("type") == kind and isinstance(entry.get(field), str): names[kind] = entry[field]
    while read < CLAUDE_HISTORY_HEAD and (folder is None or read < CLAUDE_HISTORY_TITLE):
        line = handle.readline(CLAUDE_HISTORY_HEAD - read)
        if not line: break
        read += len(line)
        for entry in claude_entries(line):
            if folder is None and isinstance(entry.get("cwd"), str) and entry["cwd"]: folder = entry["cwd"]
            prompt = prompt or claude_prompt(entry)
            note(entry)
    if folder is not None and size > read:
        handle.seek(max(read, size - CLAUDE_HISTORY_TITLE))
        for entry in claude_entries(handle.read(CLAUDE_HISTORY_TITLE)): note(entry)
    return folder, next((names[kind] for kind in ("custom-title", "ai-title", "summary") if names.get(kind, "").strip()), prompt)

def network_probe(env):
    """Whether this host reaches the outside network, asked in its login shell so the owner's proxy settings apply:
    {"reachable", "reason" (ok, no_curl, unreachable or timeout), "detail"}. A check that fails is an answer, never an error."""
    def answer(reason, detail=""):
        # One short line, without control characters or a proxy's account.
        line = " ".join(re.sub(r"[\x00-\x1f\x7f]", " ", re.sub(r"//[^/@\s]*@", "//", detail)).split())[:200]
        return {"reachable": reason == "ok", "reason": reason, "detail": line}
    try:
        result = run_session(["/bin/bash", "-lic", NETWORK_PROBE], env=dict(env), stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=20)
    except subprocess.TimeoutExpired: return answer("timeout")
    except OSError as error: return answer("unreachable", str(error))
    found = {}
    for line in result.stdout.splitlines():
        key, equals, value = line.partition(b"=")
        if equals and key in (b"AGENTRIX_PROBE", b"AGENTRIX_PROBE_ERROR"): found[key] = value.decode("utf-8", "replace")
    status, detail = found.get(b"AGENTRIX_PROBE"), found.get(b"AGENTRIX_PROBE_ERROR", "")
    if status == "0": return answer("ok")
    if status == "no_curl": return answer("no_curl")
    # curl's own time limit is exit 28. A startup file that runs exec or exit ends the login shell before the check.
    if status == "28": return answer("timeout", detail)
    return answer("unreachable", detail if status else "login shell exit %s" % result.returncode)

def login_tools(env):
    """Resolve the remote tools and their PATH from the same login shell."""
    # SSH's command shell does not load the login/interactive PATH used by nvm and volta. An npm Codex is a
    # "#!/usr/bin/env node" script whose node is on that PATH only, so the app-server must start with it too.
    # Bytes, not text: without LANG, Python 3.6 decodes as ASCII and one Chinese character a startup file prints would
    # fail. os.fsdecode hands the names to Popen, which encodes them back to the same bytes under any locale.
    result = run_session(["/bin/bash", "-lic", TOOL_LOOKUP], env=dict(env),
        stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
    keys = (b"AGENTRIX_LOOKUP_VERSION", b"AGENTRIX_CODEX", b"AGENTRIX_AGY", b"AGENTRIX_CLAUDE", b"AGENTRIX_NODE", b"AGENTRIX_PATH")
    found = {}
    for line in result.stdout.splitlines():
        key, equals, value = line.partition(b"=")
        if equals and key in keys: found[key] = value
    if b"AGENTRIX_CODEX" not in found:
        # A startup file that runs exec or exit ends the shell before the lookup: that is not a missing Codex.
        tail = " / ".join(result.stderr.decode("utf-8", "replace").strip().splitlines()[-3:])[-500:]
        raise ValueError("远端登录 shell 没有执行到 Codex 查找（退出码 %s）。请检查远端 ~/.bash_profile、~/.profile 和 ~/.bashrc 中的 exec 或 exit。%s"
            % (result.returncode, tail))
    version = found.pop(b"AGENTRIX_LOOKUP_VERSION", b"(missing)")
    check_wire_version("AGENTRIX_LOOKUP_VERSION", version.decode("utf-8", "replace"), 1 if version == b"1" else None, (1,))
    return {os.fsdecode(key): os.fsdecode(value) for key, value in found.items()}

def login_executable(tools, key):
    file = tools.get(key, "")
    return file if os.path.isabs(file) and os.path.isfile(file) and os.access(file, os.X_OK) else None

def resolve_codex(env, tools=None):
    tools = login_tools(env) if tools is None else tools
    file = login_executable(tools, "AGENTRIX_CODEX")
    if file: return file, ({"PATH": tools["AGENTRIX_PATH"]} if tools.get("AGENTRIX_PATH") else {})
    error = ValueError("远端未找到 Codex 程序。请在远端登录 shell 中安装 Codex，并确认 type -P codex 能找到它。")
    error.code = "codex_cli_required"
    raise error


def cli_error(code, message):
    error = ValueError(message)
    error.code = code
    return error

def login_cli(tools, name, key, missing):
    """The login shell's `name`, else the first on its PATH, else ~/.local/bin's, never one in a folder of Agentrix's shims."""
    login_path = tools.get("AGENTRIX_PATH") or ""
    preferred = login_executable(tools, key)
    candidates = [preferred] if preferred else []
    candidates.extend(os.path.abspath(os.path.join(folder, name)) for folder in login_path.split(os.pathsep) if folder)
    candidates.append(os.path.join(os.path.expanduser("~"), ".local", "bin", name))
    for file in candidates:
        directories = (os.path.dirname(file), os.path.dirname(os.path.realpath(file)))
        if any(os.path.exists(os.path.join(folder, ".agentrix-shims")) for folder in directories): continue
        if os.path.isfile(file) and os.access(file, os.X_OK): return file
    raise missing

def cli_version(file, launch_env, minimum, outdated, unknown):
    """The version `file --version` prints, at `minimum` or later, as (version, release); else the error code `outdated` with
    its message. `version` is its x.y.z; `release` says no prerelease (-beta.1) or build (+abc) suffix follows it."""
    version = subprocess.Popen([file, "--version"], env=launch_env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        stdout, _ = version.communicate(timeout=8)
    except subprocess.TimeoutExpired:
        try: os.killpg(version.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        version.communicate()
        raise cli_error(outdated[0], unknown) from None
    found = re.search(br"\b[0-9]+\.[0-9]+\.[0-9]+\b", stdout)
    if version.returncode or not found or tuple(map(int, found.group().split(b"."))) < tuple(map(int, minimum.split("."))):
        raise cli_error(*outdated)
    return found.group().decode("ascii"), stdout[found.end():found.end() + 1] not in (b"-", b"+")

def resolve_agy(env, minimum, tools=None):
    tools = login_tools(env) if tools is None else tools
    file = login_cli(tools, "agy", "AGENTRIX_AGY", cli_error("agy_cli_required", "Antigravity CLI (agy) was not found on the remote login PATH."))
    launch_env = dict(env, PATH=tools.get("AGENTRIX_PATH") or env.get("PATH", ""), AGY_CLI_DISABLE_AUTO_UPDATE="true")
    cli_version(file, launch_env, minimum, ("agy_cli_outdated", "Remote Antigravity CLI %s or later is required." % minimum),
        "Could not determine the remote Antigravity CLI version.")
    return file, launch_env

def resolve_claude(env, minimum, tools=None):
    """The server's own Claude Code, found as the owner's terminal finds it, with its version: (file, env, version, release)."""
    tools = login_tools(env) if tools is None else tools
    file = login_cli(tools, "claude", "AGENTRIX_CLAUDE", cli_error("claude_cli_required", "Claude Code was not found on the remote login PATH."))
    launch_env = dict(env, PATH=tools.get("AGENTRIX_PATH") or env.get("PATH", ""))
    version, release = cli_version(file, launch_env, minimum, ("claude_cli_outdated", "Remote Claude Code %s or later is required." % minimum),
        "Could not determine the remote Claude Code version.")
    return file, launch_env, version, release

def check_agy_role_server(cwd):
    try:
        with open(os.path.join(cwd, ".agents", "mcp_config.json"), encoding="utf-8-sig") as source:
            config = json.load(source)
        names = config.get("mcpServers") if isinstance(config, dict) else None
    except (OSError, ValueError):
        return
    if isinstance(names, dict) and any(name.lower() == "agentrix_role" for name in names):
        raise cli_error("agy_role_server_conflict", "The remote project MCP server agentrix_role conflicts with Kapelo role tools.")

def valid_dispatch_modules(modules):
    """Relative .cjs names under the runtime folder with text bodies, within the open message's share for them."""
    return isinstance(modules, dict) and len(modules) <= DISPATCH_MODULE_COUNT and all(
        isinstance(name, str) and re.fullmatch(r"[\w-]+(?:/[\w-]+)*\.cjs", name) and isinstance(text, str)
        for name, text in modules.items()) and sum(len(text.encode("utf-8")) for text in modules.values()) <= DISPATCH_MODULE_BYTES

def dispatch_files(source, companions, modules):
    if not isinstance(source, str) or not source or not isinstance(companions, dict) or set(companions) != DISPATCH_COMPANIONS:
        raise ValueError("helper or companion files missing or invalid")
    payload = dict(companions, **{"dispatch.cjs": source})
    if not all(isinstance(text, str) and text for text in payload.values()): raise ValueError("invalid helper or companion content")
    if sum(len(text.encode("utf-8")) for text in payload.values()) > DISPATCH_HELPER_BYTES:
        raise ValueError("helper and companion files exceed their size limit")
    if not valid_dispatch_modules(modules): raise ValueError("helper modules too large or invalid")
    payload.update(("electron/" + name, text) for name, text in modules.items())
    return payload

def private_directory(folder):
    os.makedirs(folder, mode=0o700, exist_ok=True)
    info = os.lstat(folder)
    if not stat.S_ISDIR(info.st_mode) or (hasattr(os, "getuid") and info.st_uid != os.getuid()):
        raise ValueError("Unsafe remote state directory.")
    os.chmod(folder, 0o700)


def verify_private_dir(folder, exact_mode=True):
    """Verify folder is an owned, non-symlink private directory (0700 on POSIX); False when absent."""
    try: info = os.lstat(folder)
    except FileNotFoundError: return False
    except OSError: raise ValueError("Unsafe remote state directory.") from None
    if not stat.S_ISDIR(info.st_mode): raise ValueError("Unsafe remote state directory.")
    if os.name == "posix":
        uid = os.getuid() if hasattr(os, "getuid") else info.st_uid
        bad = lambda m: (m != 0o700) if exact_mode else bool(m & 0o077)
        if info.st_uid != uid or bad(stat.S_IMODE(info.st_mode)):
            raise ValueError("Unsafe remote state directory.")
        try: descriptor = os.open(folder, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except OSError: raise ValueError("Unsafe remote state directory.") from None
        try:
            finfo = os.fstat(descriptor)
            if finfo.st_uid != uid or bad(stat.S_IMODE(finfo.st_mode)):
                raise ValueError("Unsafe remote state directory.")
        finally: os.close(descriptor)
    return True

def install_dispatch_files(state, files):
    digest = hashlib.sha256(json.dumps(files, sort_keys=True).encode("utf-8")).hexdigest()
    folder = os.path.join(state, digest)
    with reference_state_lock(state):
        if not os.path.lexists(folder):
            stage = tempfile.mkdtemp(prefix=".install-", dir=state)
            try:
                for name, body in files.items():
                    filename = os.path.join(stage, *name.split("/"))
                    os.makedirs(os.path.dirname(filename), mode=0o700, exist_ok=True)
                    parent = os.path.dirname(filename)
                    while parent != stage:
                        os.chmod(parent, 0o700)
                        parent = os.path.dirname(parent)
                    descriptor = os.open(filename, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
                    # Written as sent (newline=""): the digest names these exact bytes on every host.
                    with os.fdopen(descriptor, "w", encoding="utf-8", newline="") as target: target.write(body)
                os.replace(stage, folder)
            finally:
                if os.path.exists(stage): shutil.rmtree(stage)
        private_directory(folder)
        os.utime(folder, None)
        descriptor, lease = tempfile.mkstemp(prefix=".lease-", dir=folder)
        os.close(descriptor)
        now = time.time()
        # Detached runs do not hold the SSH channel open. Keep their loaded version for the full retention period.
        with os.scandir(state) as versions:
            for entry in versions:
                if not re.fullmatch(r"[a-f0-9]{64}|\.install-[a-z0-9_]{8}", entry.name) or not entry.is_dir(follow_symlinks=False): continue
                try:
                    info = entry.stat(follow_symlinks=False)
                    if info.st_mtime >= now - REFERENCE_RETENTION_SECONDS or (hasattr(os, "getuid") and info.st_uid != os.getuid()): continue
                    if not has_active_lease(entry.path, now): shutil.rmtree(entry.path)
                except OSError: pass
    return os.path.join(folder, "dispatch.cjs"), lease

@contextmanager
def dispatch_directory(path, parent=None):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=parent)
    try: yield descriptor
    finally: os.close(descriptor)

def dispatch_sequences(folder):
    return sorted(int(match.group(1)) for name in os.listdir(folder) for match in [DISPATCH_SEQ.fullmatch(name)] if match)

def read_dispatch_frame(name, folder):
    with open_regular(name, folder) as source: data = source.read(DISPATCH_FRAME_BYTES + 1)
    if len(data) > DISPATCH_FRAME_BYTES: raise ValueError("Invalid dispatch frame.")
    return json.loads(data)

def dispatch_ack_valid(ack, project_id, token):
    if not isinstance(ack, dict) or set(ack) != {"id", "type", "seq", "version", "projectId", "keyId", "mac"}: return False
    if not isinstance(ack["id"], str) or not DISPATCH_ID.fullmatch(ack["id"]): return False
    if type(ack["version"]) is not int or ack["version"] != 1 or ack["type"] != "dispatch-ack" or ack["projectId"] != project_id: return False
    if type(ack["seq"]) is not int or not 1 <= ack["seq"] <= 9007199254740991: return False
    if not isinstance(ack["mac"], str) or not re.fullmatch(r"[a-f0-9]{64}", ack["mac"]): return False
    key = token.encode("utf-8")
    if ack["keyId"] != hashlib.sha256(key).hexdigest(): return False
    body = {name: value for name, value in ack.items() if name != "mac"}
    signed = json.dumps(body, sort_keys=True, separators=(",", ":"), ensure_ascii=False).encode("utf-8")
    return hmac.compare_digest(hmac.new(key, signed, hashlib.sha256).hexdigest(), ack["mac"])

def persist_dispatch_ack(folder, ack):
    seq = ack["seq"]
    try: frame = read_dispatch_frame("%d.json" % seq, folder)
    except (OSError, ValueError): return False
    if not isinstance(frame, dict) or frame.get("id") != ack["id"] or frame.get("seq") != seq or frame.get("keyId") != ack["keyId"]: return False
    temporary = "ack-%s.tmp" % os.urandom(16).hex()
    descriptor = os.open(temporary, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600, dir_fd=folder)
    try:
        with os.fdopen(descriptor, "w", encoding="utf-8") as target:
            json.dump(ack, target)
            target.flush()
            os.fsync(target.fileno())
        os.replace(temporary, "ack.json", src_dir_fd=folder, dst_dir_fd=folder)
    finally:
        try: os.unlink(temporary, dir_fd=folder)
        except FileNotFoundError: pass
    return True

def write_dispatch_ack(folder, ack, token):
    try: previous = read_dispatch_frame("ack.json", folder)
    except (OSError, ValueError): previous = None
    # Reordered acknowledgments leave a newer watermark in place and finish any interrupted reclamation.
    seq = ack["seq"]
    if dispatch_ack_valid(previous, ack["projectId"], token) and previous["id"] == ack["id"] and previous["seq"] >= seq:
        seq = previous["seq"]
    elif not persist_dispatch_ack(folder, ack): return
    for number in dispatch_sequences(folder):
        if number > seq: break
        try: os.unlink("%d.json" % number, dir_fd=folder)
        except FileNotFoundError: pass


class Worker:
    def __init__(self, emit):
        self.emit = emit
        self.root = None
        self.coding_root = None
        self.temp = None
        self.token = None
        self.project_id = None
        self.claude_lead = None
        self.guide = None
        self.dispatch_source = None
        self.dispatch_modules = {}
        self.dispatch_companions = None
        self.dispatch_note = None
        self.dispatch_error = None
        self.dispatch_lease = None
        self.dispatch_login = None
        self.dispatch_server = None
        self.dispatch_replay_started = False
        self.launch_seats = "null"
        self.launched_runs = {}
        self.dispatch_launchers = {}
        self.dispatch_halt = threading.Event()
        self.dispatch_ack_lock = threading.Lock()
        self.dispatch_install_lock = threading.Lock()
        self.guide_state_dir = None
        self.guide_leases = {}
        self.reference_lease_next = 0
        self.master = None
        self.child = None
        self.terminal_status = None
        self.stopping = False
        self.sequence = 0
        self.sequence_lock = threading.Lock()
        self.codex_home = os.environ.get("CODEX_HOME", os.path.expanduser("~/.codex"))
        self.uploads = {}
        self.copy_events = {}
        self.copy_lock = threading.Lock()
        self.codex_processes = {}
        self.native_processes = {"codex": self.codex_processes, "agy": {}, "claude": {}, "shell": {}}
        self.claude_launch = None
        self.control_listener = None
        self.control_capability = None
        self.controls = {}
        self.control_next = 0
        # Its channel opens in a thread of its own (main): a shutdown that arrives meanwhile waits for the shell.
        self.lock = threading.RLock()

    def codex_open(self, process_id):
        return self.native_open("codex", process_id)

    def agy_open(self, process_id, purpose, minimum):
        if purpose not in ("session", "history", "catalog") or not isinstance(minimum, str) or not re.fullmatch(VERSION, minimum):
            raise ValueError("Invalid remote Antigravity launch options.")
        executable, env = resolve_agy(self.agent_env, minimum, self.dispatch_login)
        if purpose == "session" and self.role_server("agy"):
            check_agy_role_server(self.coding_root)
        # Every purpose, the model catalog too, runs agy in its own data folder: on a server without a system credential store
        # the sign-in lives there, so a folder of its own would see none.
        return self.native_open("agy", process_id, ([executable, "acp"], env))

    def claude_check(self, minimum):
        """Finds the server's Claude Code and checks its version, for this channel's later claude_open. `root`: the server
        user is root, where Claude Code refuses to skip its permission checks, so the desktop asks for them in another mode.
        `release`: its version printed as a plain release, with no prerelease or build suffix."""
        if not isinstance(minimum, str) or not re.fullmatch(VERSION, minimum): raise ValueError("Invalid remote Claude Code check.")
        file, env, version, release = resolve_claude(self.agent_env, minimum, self.dispatch_login)
        self.claude_launch = (file, env)
        return {"version": version, "release": release, "root": os.geteuid() == 0}

    def claude_folder(self):
        """Where the checked Claude Code keeps this project folder's conversations; None when that leads elsewhere."""
        env = self.claude_launch[1]
        home = env.get("CLAUDE_CONFIG_DIR") or os.path.join(env.get("HOME") or os.path.expanduser("~"), ".claude")
        projects = os.path.realpath(os.path.join(home, "projects"))
        folder = os.path.join(projects, re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(self.coding_root)))
        return folder if os.path.dirname(os.path.realpath(folder)) == projects else None

    def claude_history(self, cursor):
        """A page of this project folder's saved conversations, newest first: {"sessions": [{"id", "title", "at"}], "nextCursor"}.
        Read-only. Different folders can share one transcript folder, so only a conversation whose own first folder is this one
        is told; `cursor` is the last file looked at, as time:id."""
        if not self.claude_launch: raise ValueError("Remote Claude Code was not checked.")
        after = None
        if cursor is not None:
            found = re.fullmatch(r"(\d{1,16}):([\w-]{36})", cursor) if isinstance(cursor, str) else None
            if not found: raise ValueError("Invalid remote Claude Code history request.")
            after = (-int(found.group(1)), found.group(2))
        folder, files = self.claude_folder(), []
        try:
            with os.scandir(folder or "") as entries:
                for entry in entries:
                    saved = CLAUDE_SAVED.fullmatch(entry.name)
                    try:
                        if saved and entry.is_file(follow_symlinks=False):
                            files.append((-(entry.stat(follow_symlinks=False).st_mtime_ns // 1000000), saved.group(1)))
                    except OSError: pass
        except FileNotFoundError: pass
        files = [item for item in sorted(files) if after is None or item > after]
        project, sessions, seen = os.path.realpath(self.coding_root), [], 0
        while seen < min(len(files), CLAUDE_HISTORY_FILES) and len(sessions) < CLAUDE_HISTORY_ROWS and not self.stopping:
            at, identity = files[seen]
            seen += 1
            try:
                descriptor = os.open(os.path.join(folder, identity + ".jsonl"), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0) | getattr(os, "O_NONBLOCK", 0))
                with os.fdopen(descriptor, "rb") as handle:
                    status = os.fstat(handle.fileno())
                    recorded, title = claude_saved(handle, status.st_size) if stat.S_ISREG(status.st_mode) else (None, "")
                if not recorded or not os.path.isabs(recorded) or os.path.realpath(recorded) != project: continue
            except (OSError, ValueError): continue
            sessions.append({"id": identity, "title": title[:2000] or None, "at": -at})
        return {"sessions": sessions, "nextCursor": "%d:%s" % (-files[seen - 1][0], files[seen - 1][1]) if 0 < seen < len(files) else None}

    def claude_transcript(self, session_id, offset):
        """A page of one saved conversation's transcript, from where the checked Claude Code keeps this project folder's
        (CLAUDE_CONFIG_DIR or ~/.claude, projects/<folder with each other character as ->/<id>.jsonl). Only its newest
        CLAUDE_TRANSCRIPT_LIMIT bytes are read; `skipped` says how many came before them."""
        if not self.claude_launch: raise ValueError("Remote Claude Code was not checked.")
        if not isinstance(session_id, str) or not CLAUDE_SESSION.fullmatch(session_id) or type(offset) is not int or offset < 0:
            raise ValueError("Invalid remote Claude Code transcript request.")
        folder = self.claude_folder()
        missing = cli_error("claude_transcript_missing", "Remote Claude Code has no transcript of this conversation.")
        if folder is None: raise missing
        try: descriptor = os.open(os.path.join(folder, session_id + ".jsonl"), os.O_RDONLY | getattr(os, "O_NOFOLLOW", 0))
        except OSError: raise missing
        with os.fdopen(descriptor, "rb") as transcript:
            status = os.fstat(transcript.fileno())
            if not stat.S_ISREG(status.st_mode): raise missing
            size = status.st_size
            skipped = max(0, size - CLAUDE_TRANSCRIPT_LIMIT)
            transcript.seek(skipped + min(offset, size - skipped))
            data = transcript.read(min(CLAUDE_TRANSCRIPT_PAGE, max(0, size - skipped - offset)))
        return {"size": size - skipped, "skipped": skipped, "data": base64.b64encode(data).decode("ascii")}

    def claude_open(self, process_id, args, overrides, folder=None, hidden=None):
        """Starts the checked Claude Code in the project folder with the Agent SDK's arguments and its own switches. A role's
        (`folder`, inside the project) runs without the variables `hidden` names (the desktop's one rule for every role's
        process, agent-projection ROLE_HIDDEN, case-insensitive): the lead's bootstrap, role tools, seats, handoff and the pane's
        event socket never reach it; a role start without them is refused."""
        if not self.claude_launch: raise ValueError("Remote Claude Code was not checked.")
        if not isinstance(args, list) or not all(isinstance(arg, str) and "\0" not in arg for arg in args) or not isinstance(overrides, dict):
            raise ValueError("Invalid remote Claude Code launch.")
        file, env = self.claude_launch[0], dict(self.claude_launch[1])
        if folder is not None:
            if not isinstance(hidden, list) or not hidden or len(hidden) > 16 \
                    or not all(isinstance(rule, str) and 0 < len(rule) <= 4096 for rule in hidden):
                raise ValueError("Invalid remote Claude Code environment.")
            try: rules = [re.compile(rule, re.IGNORECASE | re.ASCII) for rule in hidden]
            except re.error: raise ValueError("Invalid remote Claude Code environment.") from None
            env = {name: value for name, value in env.items() if not any(rule.search(name) for rule in rules)}
        # A depth set on the server would override the one chosen in Agentrix (as electron/features/claude-sdk/credentials.cjs).
        env.pop("CLAUDE_CODE_EFFORT_LEVEL", None)
        for name, value in overrides.items():
            if not CLAUDE_SWITCH.fullmatch(str(name)) or CLAUDE_CREDENTIAL.match(name) or not isinstance(value, str) or "\0" in value:
                raise ValueError("Invalid remote Claude Code environment.")
            env[name] = value
        cwd = None
        if folder is not None:
            cwd = os.path.realpath(folder) if isinstance(folder, str) and "\0" not in folder and os.path.isabs(folder) else None
            if not cwd or not os.path.isdir(cwd) or os.path.commonpath([self.root, cwd]) != self.root:
                raise ValueError("Invalid remote Claude Code folder.")
        return self.native_open("claude", process_id, ([file] + args, env), cwd)

    def real_paths(self, paths):
        """Where each absolute path really leads on this server: its nearest existing folder's real path with the rest appended,
        as a role's edit is checked against its folder (electron/features/cli-adapters/workers.cjs realTarget); None for one
        with no existing folder."""
        if not isinstance(paths, list) or len(paths) > 64 or not all(isinstance(item, str) and os.path.isabs(item) and "\0" not in item
                                                                     and len(item) <= 4096 for item in paths):
            raise ValueError("Invalid remote paths.")
        return {"paths": [real_target(item) for item in paths]}

    def shell_open(self, process_id, command):
        """The owner's `!` command in the project folder, run by bash as the desktop runs a local one: on the environment the
        checked Claude Code runs on, without credentials. When the command itself returns, its exit code comes as a shell-data
        message of stream `exit`; jobs it left running keep the process until it is closed."""
        if not self.claude_launch: raise ValueError("Remote Claude Code was not checked.")
        if not isinstance(command, str) or not command.strip() or "\0" in command or len(command) > 65536: raise ValueError("Invalid remote command.")
        env = {name: value for name, value in self.claude_launch[1].items() if not SHELL_SECRET.search(name)}
        directory = tempfile.mkdtemp(prefix="agentrix-shell-")
        receipt = os.path.join(directory, "exit")
        script = command + '\n__agentrix_exit=$?\nprintf "%s" "$__agentrix_exit" > ' + shlex.quote(receipt) + '\nwait\nexit "$__agentrix_exit"'
        bash = "/bin/bash" if os.path.exists("/bin/bash") else shutil.which("bash", path=env.get("PATH")) or "/bin/sh"
        try: started = self.native_open("shell", process_id, ([bash, "-c", script], env))
        except Exception:
            shutil.rmtree(directory, ignore_errors=True)
            raise
        with self.lock: child = self.native_processes["shell"].get(process_id)
        def watch():
            while True:
                ended = child is None or child.poll() is not None
                try:
                    with open(receipt, encoding="ascii") as source: code = source.read()
                except (OSError, ValueError): code = ""
                if re.fullmatch(r"-?[0-9]{1,6}", code):
                    self.emit({"type": "shell-data", "processId": process_id, "stream": "exit", "data": base64.b64encode(code.encode()).decode("ascii")})
                    break
                if ended: break
                time.sleep(0.02)
            if child is not None: child.wait()
            shutil.rmtree(directory, ignore_errors=True)
        threading.Thread(target=watch, daemon=True).start()
        return started

    def native_open(self, agent, process_id, launch=None, cwd=None):
        if not isinstance(process_id, str) or not re.fullmatch(r"[\w-]{1,160}", process_id): raise ValueError("无效的远程进程标识。")
        processes = self.native_processes[agent]
        label, reap_descendants, limit = NATIVE_PROCESS[agent]
        with self.lock:
            if self.stopping or process_id in processes: raise ValueError("远程进程已关闭或已经启动。")
            if len(processes) >= limit: raise ValueError("远程 %s 进程数量已达上限。" % label)
        if launch is None:
            executable, login = resolve_codex(self.agent_env, tools=self.dispatch_login) if self.dispatch_login is not None else resolve_codex(self.agent_env)
            launch = [executable, "app-server", "--listen", "stdio://"], dict(self.agent_env, **login)
        argv, environment = launch
        with self.lock:
            if self.stopping or process_id in processes: raise ValueError("远程进程已关闭或已经启动。")
            if reap_descendants and len(processes) >= limit: raise ValueError("远程 %s 进程数量已达上限。" % label)
            child = subprocess.Popen(argv, cwd=cwd or self.coding_root, env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.PIPE, start_new_session=os.name == "posix")
            processes[process_id] = child
        def pump(stream, name):
            try:
                while True:
                    data = os.read(stream.fileno(), 32768)
                    if not data: break
                    self.emit({"type": agent + "-data", "processId": process_id, "stream": name, "data": base64.b64encode(data).decode("ascii")})
            except (OSError, ValueError): pass
        threads = [threading.Thread(target=pump, args=(stream, name), daemon=True) for stream, name in ((child.stdout, "stdout"), (child.stderr, "stderr"))]
        for thread in threads: thread.start()
        def wait():
            code = child.wait()
            if reap_descendants: end_tree(child.pid)
            for thread in threads: thread.join(timeout=2)
            for stream in (child.stdin, child.stdout, child.stderr):
                # Closing stdin flushes input the dead child never read (EPIPE): that must not cost the slot or the exit report.
                try: stream.close()
                except (OSError, ValueError): pass
            with self.lock: processes.pop(process_id, None)
            self.emit({"type": agent + "-exit", "processId": process_id, "code": code})
        threading.Thread(target=wait, daemon=True).start()
        return {"started": True}

    def codex_input(self, process_id, encoded, agent="codex"):
        data = base64.b64decode(encoded, validate=True)
        if len(data) > 32768: raise ValueError("远程输入块过大。")
        with self.lock: child = self.native_processes[agent].get(process_id)
        if not child or child.poll() is not None: raise ValueError("远程 %s 已结束。" % NATIVE_PROCESS[agent][0])
        # A stopped reader can block this pipe. Never hold the worker lock:
        # codex_close must still be able to kill it and unblock this write.
        child.stdin.write(data); child.stdin.flush()
        return {}

    def codex_eof(self, process_id, agent="codex"):
        with self.lock: child = self.native_processes[agent].get(process_id)
        if child: child.stdin.close()
        return {}

    def codex_close(self, process_id, agent="codex"):
        with self.lock: child = self.native_processes[agent].get(process_id)
        if child and (NATIVE_PROCESS[agent][1] or child.poll() is None):
            if os.name == "posix": end_tree(child.pid)
            else: child.kill()
            child.wait(timeout=3)
        return {}

    def initialize(self, config):
        self.root = os.path.realpath(os.path.expanduser(config["path"]))
        if not os.path.isdir(self.root): raise ValueError("远程项目目录不存在或不是文件夹。")
        self.coding_root = os.path.realpath(os.path.expanduser(config.get("codingPath") or self.root))
        if not os.path.isdir(self.coding_root): raise ValueError("上次工作的远程目录已不存在。")
        self.token = config["token"]
        self.project_id = config["projectId"]
        # The pane's mode and seats as its lead starts with them: written beside the bootstrap (write_claude_lead) when the
        # session's environment is made, and replaced by each later claude-lead.
        self.claude_lead = config.get("claudeLead")
        self.guide = config.get("guide")
        self.dispatch_source = config.get("dispatchHelper")
        self.dispatch_modules = config.get("dispatchModules", {})
        self.dispatch_companions = config.get("dispatchCompanions")
        branch = ""
        try:
            # rev-parse names the branch on every Git; branch --show-current needs 2.22 and -C needs 1.8.5.
            result = subprocess.run(["git", "rev-parse", "--abbrev-ref", "HEAD"], cwd=self.root, stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=3)
            name = result.stdout.decode("utf-8", "replace").strip()
            if result.returncode == 0 and name != "HEAD": branch = name[:120]
        except (OSError, subprocess.TimeoutExpired): pass
        return {"root": self.root, "branch": branch, "platform": sys.platform, "saveMetadata": True}

    def resolve(self, relative=""):
        if not isinstance(relative, str) or len(relative) > 4096 or "\0" in relative or "\\" in relative or os.path.isabs(relative) or ".." in relative.split("/"): raise ValueError("无效的远程文件路径。")
        filename = os.path.realpath(os.path.join(self.root, relative))
        if os.path.commonpath([self.root, filename]) != self.root: raise ValueError("该链接指向远程项目目录之外。")
        return filename

    def download_revision(self, info, expected=None):
        revision = self.file_revision(info)
        if expected is not None and expected != revision: raise ValueError(DOWNLOAD_CHANGED)
        return revision

    def metadata(self, relative, revision=None):
        filename = self.resolve(relative)
        info = os.stat(filename)
        return {"path": relative, "name": os.path.basename(filename), "size": info.st_size, "modifiedAt": int(info.st_mtime * 1000),
                "revision": self.download_revision(info, revision), "realPath": os.path.relpath(filename, self.root).replace(os.sep, "/"),
                "directory": stat.S_ISDIR(info.st_mode), "file": stat.S_ISREG(info.st_mode), "link": os.path.islink(os.path.join(self.root, relative))}

    def git_version(self, login_path=None):
        """Git's version as (major, minor, patch); None when it cannot be told."""
        if login_path is None and hasattr(self, "_git_version"): return self._git_version
        version = None
        try:
            env = dict(os.environ, PATH=login_path) if login_path else None
            found = subprocess.run(["git", "--version"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE, universal_newlines=True, timeout=3).stdout
            parts = [int(part) for part in re.findall(r"\d+", found)[:3]]
            if len(parts) >= 2: version = tuple(parts + [0] * (3 - len(parts)))
        except (OSError, ValueError, subprocess.TimeoutExpired): pass
        if login_path is None: self._git_version = version
        return version

    def no_relative(self):
        """--no-relative keeps paths from the top of the repository despite diff.relative; both came in Git 2.28, so
        older Git neither needs nor knows it."""
        version = self.git_version()
        return [] if version and version < (2, 28) else ["--no-relative"]

    @staticmethod
    def validate_git_path(path):
        if not isinstance(path, str) or not path or len(path) > 4096 or re.search(r"^[a-zA-Z]:|^/|[\0\\]", path) or ".." in path.split("/"):
            raise ValueError("无效的文件路径。")

    @staticmethod
    def shorten_git(action, data, room):
        """The first whole records of data (whole lines of a diff) that take at most room bytes of JSON."""
        low, high = 0, len(data)
        while low < high:
            middle = (low + high + 1) // 2
            if len(json.dumps(data[:middle], ensure_ascii=True)) <= room: low = middle
            else: high = middle - 1
        if action == "diff": return data[:data.rfind("\n", 0, low) + 1]
        # A renamed file has its old path as a field of its own, and a commit's list has the letter before the path.
        start = 0
        while True:
            if action == "status": fields = 2 if data.startswith("2 ", start) else 1
            else: fields = 3 if data.startswith(("R", "C"), start) else 2
            end = start
            for _ in range(fields):
                end = data.find("\0", end, low) + 1
                if not end: return data[:start]
            start = end

    def rename_source(self, run, prefix, path, staged):
        """The name a file had before, where the change list shows it as renamed. Asked of git status, so the two never disagree."""
        listed = run(["status", "--porcelain=v2", "-z", "--untracked-files=no", "--ignore-submodules=all", "--", "."], shorten=True)
        # A list that was cut can end inside a name; only whole fields count.
        fields = listed[:listed.rfind("\0") + 1].split("\0")
        for at, field in enumerate(fields):
            record = re.fullmatch(r"2 (.)(.) (?:\S+ ){7}(.*)", field, re.DOTALL)
            if record and record.group(1 if staged else 2) == "R" and record.group(3) == prefix + path:
                source = fields[at + 1]
                return source[len(prefix):] if source.startswith(prefix) else ""
        return ""

    def change_list(self, run):
        """The change list, by the rules of readChangeList in electron/project-git.cjs."""
        def listed(submodules, untracked, without=()):
            return run(["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=" + untracked, "--ignore-submodules=" + submodules,
                        "--", "."] + list(without), shorten=True)
        try: return listed("none", "all")
        except ValueError as error:
            if not is_linked_submodule(error): raise
        data = listed("dirty", "all")
        if run.truncated: return data
        # Without a look inside, submodules of which only the files differ are missing: Git is asked for them apart from those listed already.
        known = re.compile(r"(?:1 .. S\S* (?:\S+ ){5}|2 .. S\S* (?:\S+ ){6}|u .. S\S* (?:\S+ ){7})(.*)", re.DOTALL)
        names = [found.group(1) for found in map(known.match, data.split("\0")) if found]
        # Bytes, as for the refs in git().
        try: others = listed("none", "no", [(":(top,exclude,literal)" + name).encode("utf-8") for name in names])
        except ValueError as error:
            if not is_linked_submodule(error): raise
            # A link inside another submodule stops Git too: what is listed is right, but not all there is.
            run.truncated = True
            return data
        # A list that was cut can end inside a name; only whole fields count.
        return data + "".join(field + "\0" for field in others.split("\0")[:-1] if re.match(r"1 \.M S", field))

    def git_diff(self, run, prefix, path, staged=False, untracked=False, shorten=False):
        options = ["--no-color", "--no-ext-diff", "--no-textconv", "--no-renames", "--src-prefix=a/", "--dst-prefix=b/",
                   "-U3", "--raw", "-z", "-p"] + self.no_relative()
        names = [path]
        if untracked:
            # Only a file still outside the index and not ignored can be compared with /dev/null.
            others = run(["--literal-pathspecs", "ls-files", "--others", "--exclude-standard", "-z", "--", path])
            if others != path + "\0": return ""
            top = re.sub(r"\r?\n$", "", run(["rev-parse", "--show-toplevel"]))
            output = run(["diff", "--no-index"] + options + ["--", "/dev/null", prefix + path], ok=(0, 1), cwd=top, shorten=shorten)
        else:
            args = ["--literal-pathspecs", "diff"] + (["--cached"] if staged else [])
            def compare(asked):
                try: return run(args + asked, shorten=shorten)
                except ValueError as error:
                    if not is_linked_submodule(error): raise
                    return run(args + ["--ignore-submodules=dirty"] + asked, shorten=shorten)
            output = compare(options + ["--", path])
            # A renamed file reads as new on its own. It is compared under both names, so a patch of it moves both together.
            truncated, run.truncated = run.truncated, False
            source = self.rename_source(run, prefix, path, staged) if output.startswith(":000000 ") else ""
            # The rename can stand in the part of a change list that was cut.
            run.maybe_renamed = run.truncated and not source
            run.truncated = truncated and not source
            if source:
                names = [source, path]
                output = compare(["-M" if option == "--no-renames" else option for option in options] + ["--"] + names)
        if not output: return ""
        # A literal directory still selects its children. Require one raw record for this exact path, or for both names of a rename.
        body = output.partition("\0")[2]
        record = "".join(prefix + name + "\0" for name in names) + "\0"
        if not body.startswith(record): raise ValueError("无效的文件路径。")
        return body[len(record):]

    def blocked_parent(self, path):
        """What stands on the way to path in place of a folder; None where nothing does."""
        parts = path.split("/")
        for count in range(1, len(parts)):
            info = self.lstat_or_none(os.path.join(self.root, *parts[:count]))
            if not info or not stat.S_ISDIR(info.st_mode): return info
        return None

    def refuse_linked_folder(self, path):
        """Refuses to revert path through a link: what the link leads to is not the repository's."""
        parent = self.blocked_parent(path)
        if parent and stat.S_ISLNK(parent.st_mode): raise ValueError(FOLDER_IS_LINK)

    def remove_empty_folders(self, path):
        """Git removes the folders that a file it deletes leaves empty; one that moved aside first has them removed here."""
        folder = os.path.dirname(path)
        while folder:
            try: os.rmdir(os.path.join(self.root, folder))
            except OSError: return
            folder = os.path.dirname(folder)

    def write_step(self, run, path, args, patch, new=None, lines=None):
        """A git command that takes patch back at path; new: the file a rename made, which the patch is of. Git removes a file before it
        writes it anew, so a step that is cut off can leave it empty or missing: until the end the file has a private name beside it too.
        lines: those of taken_back, of which git must have kept the rest."""
        self.refuse_linked_folder(path)
        target, kept = os.path.join(self.root, path), None
        seen = self.lstat_or_none(target)
        if seen and stat.S_IFMT(seen.st_mode) in (stat.S_IFREG, stat.S_IFLNK):
            kept = private_name(target)
            name_also(target, kept)
            held = os.lstat(kept)
        def wanted(): return reverted_text(text_at(new or kept) if new or kept else None, patch)
        try: run(args, text=None if new else patch, seconds=GIT_WRITE_SECONDS)
        except BaseException as error:
            if seen and not kept: raise
            now, own = self.lstat_or_none(target), kept and self.lstat_or_none(kept)
            if kept and not own: raise ValueError(FILE_KEPT_BESIDE % os.path.basename(kept))
            is_untouched = kept and (os.path.samestat(now, own) or is_same_text(now, seen)) if now else not seen
            if isinstance(error, GitRefused) or is_untouched:
                if kept: os.unlink(kept)
                raise
            # A file that is as git was to leave it is done, by this step or by another revert of it.
            if text_at(target) != wanted():
                self.put_back(target, kept, wanted(), isinstance(error, GitCut))
                raise
        if kept:
            try: self.refuse_linked_folder(path)
            except ValueError:
                self.put_back(target, kept, wanted(), True)
                raise
            left, is_whole = self.lstat_or_none(kept), not lines
            if lines and os.path.lexists(target):
                with open_regular(target) as file: is_whole = keeps_rest(lines, file.read())
            # Another program had the file open and wrote to it after git had read it, or the folder is another one now.
            if not left or not is_same_text(left, held) or not is_whole: raise ValueError(FILE_KEPT_BESIDE % os.path.basename(kept))
            os.unlink(kept)
        if not os.path.lexists(target): self.remove_empty_folders(path)

    def put_back(self, target, kept, wanted, is_cut):
        """Puts target back as it was before write_step: the file kept, or nothing. Only a cut-off step leaves the start of the wanted
        text; whatever else stands there may be another program's and stays, with the file kept beside it."""
        now, half = self.lstat_or_none(target), None
        if is_cut and now and wanted and (not kept or os.path.lexists(kept)):
            kind, text = text_at(target) or (None, None)
            if kind == wanted[0] and wanted[1].startswith(text): half = set_aside(target, now)
        if not is_cut or now and not half or kept and not os.path.lexists(kept):
            raise ValueError(FILE_KEPT_BESIDE % os.path.basename(kept) if kept else DOWNLOAD_CHANGED)
        try:
            if kept: move_back(kept, target)
        finally:
            if half: os.unlink(half)

    def revert_rename(self, run, source, path, patch):
        """Undoes a rename in the working tree. git apply -R removes the new name first and can succeed without writing the old
        file, so the old file is written and compared here before the new one goes."""
        old, new = os.path.join(self.root, source), os.path.join(self.root, path)
        if os.path.lexists(old) or self.blocked_parent(source): raise ValueError(OLD_NAME_TAKEN)
        seen = self.lstat_or_none(new)
        if seen and stat.S_ISDIR(seen.st_mode): raise ValueError(DOWNLOAD_CHANGED)
        self.refuse_hidden(run, path, seen)
        try: run(["apply", "-R", "--check", "-"], text=patch)
        except ValueError:
            # A new file that is gone is only taken out of the index.
            if os.path.lexists(new): raise
        self.refuse_linked_folder(path)
        self.write_step(run, source, ["checkout-index", "--", source], patch, new)
        back = self.lstat_or_none(old)
        def take_back():
            private = back and set_aside(old, back)
            if private: os.unlink(private)
        # A line ending that the repository's own settings rewrite is no difference.
        try: differs = run(["--literal-pathspecs", "diff", "--no-ext-diff", "--no-textconv", "--ignore-space-at-eol", "--", source],
                           seconds=GIT_WRITE_SECONDS)
        except ValueError:
            take_back()
            raise
        if differs or not back: raise ValueError(DOWNLOAD_CHANGED)
        try: self.refuse_linked_folder(source)
        except ValueError:
            take_back()
            raise
        self.remove_renamed(run, path, seen, lambda: is_same_text(self.lstat_or_none(old) or seen, back))

    def remove_renamed(self, run, path, seen, is_old_back):
        """Removes the new file of a rename whose old one is back, unless it is no longer the one seen. git rm would delete whatever stands
        at the name by then, so the file moves aside first and git only drops the name from the index."""
        new = os.path.join(self.root, path)
        def is_linked(): return stat.S_ISLNK(getattr(self.blocked_parent(path), "st_mode", 0))
        now, private = self.lstat_or_none(new), None
        if now:
            if is_linked() or not seen or self.file_revision(now) != self.file_revision(seen): raise ValueError(NEW_FILE_KEPT)
            private = set_aside(new, now)
            if not private: raise ValueError(NEW_FILE_KEPT)
        try: run(["--literal-pathspecs", "rm", "-f", "-q", "--cached", "--", path], seconds=GIT_WRITE_SECONDS)
        except BaseException:
            if private: move_back(private, new)
            raise
        if private:
            moved, linked, is_back = self.lstat_or_none(private), is_linked(), is_old_back()
            if not moved: raise ValueError(FILE_KEPT_BESIDE % os.path.basename(private))
            if linked or not is_back or not is_same_text(moved, now):
                move_back(private, new)
                raise ValueError(NEW_FILE_KEPT if is_back else DOWNLOAD_CHANGED)
            os.unlink(private)
        if not os.path.lexists(new): self.remove_empty_folders(path)

    def tracked_in_other_case(self, run, path):
        """Whether the disk reads path and another tracked name as one file, which git with core.ignorecase=false calls new."""
        # Git folds ASCII letters only. Every match is compared on the disk, so a wildcard may match too much.
        pattern = "".join("*" if char in "*?[" or char > "\x7f" and char.lower() != char.upper() else char for char in path)
        names = run(["--icase-pathspecs", "ls-files", "-z", "--", "./" + pattern]).split("\0")[:-1]
        info = os.lstat(os.path.join(self.root, path))
        others = [os.path.join(self.root, name) for name in names if name != path]
        return any(os.path.lexists(name) and os.path.samestat(os.lstat(name), info) for name in others)

    def git_attributes(self, run, path):
        return dict(zip(GIT_ATTRIBUTES, run(["check-attr", "-z"] + list(GIT_ATTRIBUTES) + ["--", path]).split("\0")[2::3]))

    def git_view(self, run, path, data):
        """What makes Git's view of data, the bytes of the file at path: nothing, or other line ends. Refused where Git sees other words."""
        found = run(["hash-object", "--path=" + path, "--stdin"], text=data, seconds=GIT_WRITE_SECONDS).strip()
        for view in (bytes, unix_ends):
            if blob_id(view(data), len(found)) == found: return view
        raise ValueError(NOT_SHOWN)

    def refuse_hidden(self, run, path, seen):
        """For a file that goes as a whole: a filter can hide lines of it that the owner was never shown."""
        if not seen or not stat.S_ISREG(seen.st_mode) or not is_said(self.git_attributes(run, path)["filter"]): return
        target = os.path.join(self.root, path)
        with open_regular(target) as file: self.git_view(run, path, file.read())
        now = self.lstat_or_none(target)
        if not now or not is_same_text(now, seen): raise ValueError("无效的补丁。")

    def git_writes(self, run, git_dir, full_path, attributes, data):
        """What Git writes to disk for data of its own view, tried in an empty folder; None when a filter fails, which the step itself then reports."""
        said = [{"unspecified": "!" + name, "unset": "-" + name, "set": name}.get(value, name + "=" + value) for name, value in attributes.items()]
        with tempfile.TemporaryDirectory(prefix="agentrix-git-") as folder:
            with open(os.path.join(folder, ".gitattributes"), "wb") as file: file.write(("* " + " ".join(said) + "\n").encode("utf-8"))
            try:
                blob = run(["hash-object", "-w", "--stdin"], text=data, seconds=GIT_WRITE_SECONDS).strip()
                return run(["--git-dir=" + os.path.join(self.root, git_dir), "--work-tree=" + folder, "cat-file", "--filters", "--path=" + full_path, blob],
                           cwd=folder, seconds=GIT_WRITE_SECONDS, raw=True)
            except ValueError:
                if not is_said(attributes["filter"]): raise
                return None

    def replace_text(self, path, seen, data, mode):
        """Puts data in the place of the file seen, as long as that still stands there. It is written beside it first, and replaces nothing made there meanwhile."""
        self.refuse_linked_folder(path)
        target = os.path.join(self.root, path)
        fresh = private_name(target)
        try:
            with exclusive_writer(fresh) as output: output.write(data)
            keep_owner(fresh, seen)
            os.chmod(fresh, mode)
            try: kept = set_aside(target, seen)
            except FileNotFoundError: kept = None
            if not kept: raise ValueError("无效的补丁。")
            held = os.lstat(kept)
            try: move_to_free(fresh, target)
            except BaseException:
                move_back(kept, target)
                raise
            left = self.lstat_or_none(kept)
            # Another program had the file open and wrote to it meanwhile.
            if not left or not is_same_text(left, held): raise ValueError(FILE_KEPT_BESIDE % os.path.basename(kept))
            os.unlink(kept)
        finally:
            if os.path.lexists(fresh): os.unlink(fresh)

    def revert_blocks(self, run, prefix, path, seen, git_dir, args, patch):
        """Takes the patch's hunks back in a file that stays. git apply reads the file as Git sees it and writes all of it anew, so it only does so where
        every other byte stays. taken_back refuses a hunk that is not at its place before anything is written. seen: the file as it was when compared."""
        if not seen.st_size: return self.write_step(run, path, args, patch)
        attributes = self.git_attributes(run, path)
        words = any(is_said(attributes[name]) for name in GIT_ATTRIBUTES[:3])
        ends = any(attributes[name] != "unspecified" for name in GIT_ATTRIBUTES[3:]) \
            or not re.fullmatch(r"(?:(?:false|no|off|0)\n)?", run(["config", "--get", "core.autocrlf"], ok=(0, 1)), re.IGNORECASE)
        header, *hunks = re.split(r"^@@ ", patch, flags=re.MULTILINE)
        target, mode = os.path.join(self.root, path), mode_before(header, seen)
        is_plain = not words and not ends
        if not hunks and not is_plain: return os.chmod(target, mode)
        with open_regular(target) as file: data = file.read()
        if is_plain: return self.write_step(run, path, args, patch, lines=taken_back(data, hunks))
        view, lines = self.git_view(run, path, data), taken_back(data, hunks)
        result = b"".join(line for line, _ in lines)
        if words:
            written = self.git_writes(run, git_dir, prefix + path, attributes, view(result))
            if written is None or not ends or unix_ends(written) != unix_ends(result):
                if written is not None and not keeps_rest(lines, written): raise ValueError(NOT_SHOWN)
                return self.write_step(run, path, args, patch, lines=lines)
        self.replace_text(path, seen, result, mode)

    def git_apply(self, run, prefix, value, git_dir):
        patch = value["patch"]
        # Git unquotes the paths. A type change has two records for the same file.
        counts = run(["apply", "--numstat", "-z", "-"], text=patch)
        match = re.fullmatch(r"\d+\t\d+\t([^\0]+)\0(?:\d+\t\d+\t\1\0)*", counts)
        if not match or not match.group(1).startswith(prefix):
            raise ValueError("无效的补丁。")
        path = match.group(1)[len(prefix):]
        if not path or path != value.get("path", path):
            raise ValueError("无效的补丁。")
        if "path" not in value: self.validate_git_path(path)

        cached, reverse = value.get("cached") is True, value.get("reverse") is True
        staged, revert, source = cached and reverse, reverse and not cached, None
        if revert:
            # Looked at before the comparison: git finds no change behind a link.
            self.refuse_linked_folder(path)
            if re.search(r"^rename from ", patch, re.MULTILINE):
                source = run(["apply", "-R", "--numstat", "-z", "-"], text=patch).split("\t", 2)[2][len(prefix):-1]
                self.validate_git_path(source)
                self.refuse_linked_folder(source)
        seen = self.lstat_or_none(os.path.join(self.root, path))
        # An intent-to-add entry can have a new-file patch in the worktree diff.
        current = self.git_diff(run, prefix, path, staged=staged, shorten=True)
        if not staged and not current:
            current = self.git_diff(run, prefix, path, untracked=True, shorten=True)
        # The last hunk of a comparison that was cut lacks its end, and only a hunk of it can be told to be whole.
        whole = not run.truncated
        if not whole: current = current[:current.rfind("\n@@ ") + 1]
        # The window sends the whole file, one section or one hunk with its header. Git can omit the space on empty context lines.
        wanted, actual = (re.sub(r"(?<=\n)(?=\r?\n)", " ", text) for text in (patch, current))
        # A patch's content lines start with a space, + or -, so only a header can match.
        renamed = re.search(r"^rename from ", actual, re.MULTILINE)
        if not whole or wanted != actual:
            # A part of a rename would leave one of the two names behind.
            if renamed: raise ValueError("无效的补丁。")
            sections = re.split(r"^diff --git ", actual, flags=re.MULTILINE)[1:]
            for at, section in enumerate(sections):
                header, *hunks = re.split(r"^@@ ", "diff --git " + section, flags=re.MULTILINE)
                if whole and wanted == "diff --git " + section or wanted in [header + "@@ " + hunk for hunk in hunks]: break
            else: raise ValueError("无效的补丁。")
            # Each half of a type change needs the path free: the addition after the deletion, and the other way round in reverse.
            if at != (len(sections) - 1 if reverse else 0): raise ValueError("文件类型已改变，这一处不能单独处理，请对整个文件一起操作。")
        # Bytes that are no UTF-8 were read as this sign, and it would be written in their place.
        if "\ufffd" in patch: raise ValueError("无效的补丁。")
        if revert:
            if renamed: return self.revert_rename(run, source, path, patch)
            if run.maybe_renamed: raise ValueError("Git 结果过大，请缩小项目范围后重试。")
            if re.match(r".*\nnew file mode ", current) and self.tracked_in_other_case(run, path): raise ValueError(OLD_NAME_TAKEN)
        args = ["apply"] + (["-R"] if reverse else []) + (["--cached"] if cached else [])
        args += ["--whitespace=nowarn", "-"]
        patch = placed_alone(patch, reverse)
        if cached: return run(args, text=patch, seconds=GIT_WRITE_SECONDS)
        if revert:
            if seen and stat.S_ISREG(seen.st_mode) and not re.search(r"^(?:new|deleted) file mode ", patch, re.MULTILINE):
                return self.revert_blocks(run, prefix, path, seen, git_dir, args, patch)
            self.refuse_hidden(run, path, seen)
        self.write_step(run, path, args, patch)

    @staticmethod
    def lstat_or_none(filename):
        try: return os.lstat(filename)
        except (FileNotFoundError, NotADirectoryError): return None

    def refs_mark(self, git_dir):
        """A mark that changes with every ref added, moved or removed; None where it cannot be read. The rules are those of
        refsMark in electron/project-git.cjs: only the folders are looked at, since a ref's lock file renews its folder's time."""
        try:
            try:
                with open(os.path.join(git_dir, b"commondir"), "rb") as file: common = os.path.join(git_dir, file.read().rstrip(b"\r\n"))
            except OSError: common = git_dir
            # One spelling of the path, so a worktree and a subfolder have their repository's mark.
            common = os.path.normpath(common)
            mark, folders = hashlib.sha256(), [os.path.join(common, b"refs")]
            def add(target):
                info = self.lstat_or_none(target)
                mark.update(target + b":" + (self.file_revision(info) if info else "").encode("ascii") + b"\n")
            for name in (b"packed-refs", b"reftable"): add(os.path.join(common, name))
            # The list grows while it is read: the outermost folders come first.
            for folder in folders:
                add(folder)
                try:
                    with os.scandir(folder) as entries: inner = sorted(entry.path for entry in entries if entry.is_dir(follow_symlinks=False))
                except OSError: inner = []
                folders.extend(inner[:GIT_REF_FOLDERS - len(folders)])
            return mark.hexdigest()
        except (OSError, ValueError): return None

    def under_way(self, git_dir):
        """The step Git has begun in this working tree and not finished, by the rules of readUnderWay in
        electron/features/git/conflicts.cjs; None when there is none or it cannot be read."""
        try:
            rebase, apply, mail, merge, pick, revert = [self.lstat_or_none(os.path.join(git_dir, name)) for name in (
                b"rebase-merge", b"rebase-apply", b"rebase-apply/applying", b"MERGE_HEAD", b"CHERRY_PICK_HEAD", b"REVERT_HEAD")]
            # A rebase merges and picks as it goes, so it is named first. git am keeps its patches in the same folder and is none.
            if rebase or apply and not mail: return "rebase"
            if merge: return "merge"
            if pick: return "cherry-pick"
            if revert: return "revert"
            # Between two commits of a series only the list of those still to come is there.
            with open(os.path.join(git_dir, b"sequencer", b"todo"), "rb") as file: step = re.search(br"^(p|pick|revert)\s", file.read(), re.MULTILINE)
            return step and ("revert" if step.group(1) == b"revert" else "cherry-pick")
        except (OSError, ValueError): return None

    def git(self, action, value=None):
        if action not in ("status", "history", "files", "diff", "apply"): raise ValueError("无效的 Git 请求。")
        # The Git panel reads porcelain v2 status (Git 2.11) and ISO dates (2.2). An older Git, such as CentOS 7's
        # 1.8.3, is named instead of failing on an option it does not know.
        version = self.git_version()
        if version and version < (2, 11): raise ValueError("远程 Git 版本 %s 太旧，Git 面板需要 2.11 或更高版本。" % ".".join(str(part) for part in version))
        if action == "history" and (type(value) is not int or not 0 <= value <= 100000): raise ValueError("无效的历史页码。")
        if action == "files" and (not isinstance(value, str) or not re.fullmatch(r"(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})", value)): raise ValueError("无效的提交标识。")
        if action == "apply":
            patch = value.get("patch") if isinstance(value, dict) else None
            if not isinstance(patch, str) or not patch or len(patch) > 1024 * 1024:
                raise ValueError("无效的补丁。")
            if "path" in value: self.validate_git_path(value["path"])
        if action == "diff":
            self.validate_git_path(value.get("path") if isinstance(value, dict) else None)
        env = {key: val for key, val in os.environ.items() if key.upper() not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")}
        env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1", LC_ALL="C")
        # text: a patch, or bytes, for git's standard input. raw: the output as bytes, at most LOCKED_BYTES of it. ok: exit codes whose output is still wanted.
        # cwd: the folder git runs in (given this way, not as -C, which CentOS 7's git 1.8.3 does not know).
        # shorten: an output above the limit is read up to it instead of refused, and run.truncated says so.
        # seconds: how long git may take.
        settings = ["core.fsmonitor=false", "log.showSignature=false", "color.ui=false", "i18n.logOutputEncoding=UTF-8"]
        command = ["git", "--no-pager"] + [part for setting in settings for part in ("-c", setting)]
        def run(args, text=None, ok=(0,), cwd=None, shorten=False, seconds=GIT_READ_SECONDS, raw=False):
            # Spool subprocess output to temporary files so a large worktree does
            # not build an unbounded Python/JSON buffer. Both files close on error.
            with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as error:
                try:
                    result = subprocess.run(command + args, cwd=cwd or self.root, stdout=output, stderr=error, env=env, timeout=seconds,
                                            input=text.encode("utf-8") if isinstance(text, str) else text)
                except FileNotFoundError: raise ValueError("远程主机未找到 Git。")
                except subprocess.TimeoutExpired:
                    raise GitCut(GIT_STEP_STOPPED if seconds == GIT_WRITE_SECONDS else "远程 Git 读取超时，请稍后重试。")
                if output.tell() > 1024 * 1024 and not raw:
                    if not shorten: raise ValueError("Git 结果过大，请缩小项目范围后重试。")
                    run.truncated = True
                if result.returncode not in ok:
                    error.seek(0)
                    raise git_failure(args, result.returncode, error.read(2400).decode("utf-8", "replace").strip()[:600])
                output.seek(0)
                return output.read(LOCKED_BYTES) if raw else output.read(1024 * 1024).decode("utf-8", "replace")
        run.truncated = run.maybe_renamed = False
        try:
            # The prefix is empty or ends in a slash, so a line break in a folder's name does not end it.
            prefix, git_dir = re.fullmatch(r"(|.*?/)\r?\n(.*?)\r?\n", run(["rev-parse", "--show-prefix", "--git-dir"]), re.DOTALL).groups()
            if action == "status": data = self.change_list(run)
            elif action == "history":
                try: data = run(["log", "--topo-order", "-z", "--format=%H%x00%P%x00%an%x00%aI%x00%D%x00%s", "--max-count=41", "--skip=" + str(value)] + (["--full-history", "--", "."] if prefix else ["--"]))
                except ValueError as error:
                    # No commits yet: new Git says so, Git before 2.24 calls HEAD a bad revision.
                    if "does not have any commits yet" in str(error) or "bad default revision" in str(error): data = ""
                    else: raise
            elif action == "diff":
                data = self.git_diff(run, prefix, value["path"], staged=value.get("staged") is True, untracked=value.get("untracked") is True, shorten=True)
            elif action == "apply":
                self.git_apply(run, prefix, value, git_dir)
                data = ""
            else:
                parents = run(["show", "-s", "--format=%P", value + "^{commit}", "--"]).strip().split()
                args = ["diff"] + self.no_relative() + ["--name-status", "-z", "--no-ext-diff", "--no-textconv", "-M", parents[0], value, "--", "."] if parents else ["diff-tree", "--root"] + self.no_relative() + ["--no-commit-id", "-r", "--name-status", "-z", "--no-ext-diff", "--no-textconv", value, "--", "."]
                data = run(args, shorten=True)
            value, limit = {"repository": True, "prefix": prefix, "output": data}, MAX_REPLY_MESSAGE - 256
            if action == "status":
                # Bytes: without LANG, Python 3.6 cannot turn a path with other than ASCII letters into a file name.
                folder = os.path.join(os.fsencode(self.root), git_dir.encode("utf-8"))
                value.update(refs=self.refs_mark(folder), underWay=self.under_way(folder))
            if run.truncated or len(json.dumps(value, ensure_ascii=True)) > limit:
                if action == "history": raise ValueError("Git 结果过大，请缩小项目范围后重试。")
                # Marked only when shortened: an app that does not know the mark still reads whole entries.
                value.update(output="", truncated=True)
                value["output"] = self.shorten_git(action, data, limit - len(json.dumps(value, ensure_ascii=True)))
            return value
        except ValueError as error:
            if "not a git repository" in str(error).lower() or "must be run in a work tree" in str(error).lower(): return {"repository": False, "prefix": "", "output": ""}
            raise

    def entry_path(self, relative):
        if not relative or relative == ".": raise ValueError("不能删除或重命名项目根目录。")
        self.resolve(os.path.dirname(relative))
        if not isinstance(relative, str) or "\0" in relative or "\\" in relative or os.path.isabs(relative) or ".." in relative.split("/"): raise ValueError("无效的文件路径。")
        parent = self.resolve(os.path.dirname(relative))
        return os.path.join(parent, os.path.basename(relative))

    def name(self, value):
        if not isinstance(value, str) or not value or len(value) > 255 or value in (".", "..") or any(ord(char) < 32 for char in value) or "/" in value or "\\" in value: raise ValueError("无效的文件名。")
        return value

    def unique_name(self, directory, name):
        stem, extension = os.path.splitext(name)
        for number in range(10000):
            candidate = name if number == 0 else "%s - 副本%s%s" % (stem, " (%s)" % number if number > 1 else "", extension)
            if not os.path.lexists(os.path.join(directory, candidate)): return candidate
        raise ValueError("同名文件过多。")

    def exists(self, relative, names):
        if not isinstance(names, list): raise ValueError("请选择要操作的文件。")
        if len(names) > COPY_SELECTION_LIMIT: raise ValueError("待传输的文件数量超过上限。")
        parent = self.resolve(relative)
        if not os.path.isdir(parent): raise ValueError("请选择文件夹。")
        found = []
        for name in names:
            try: mode = os.lstat(os.path.join(parent, self.name(name))).st_mode
            except FileNotFoundError: continue
            kind = "link" if stat.S_ISLNK(mode) else "directory" if stat.S_ISDIR(mode) else "file"
            found.append({"name": name, "kind": kind})
        return found

    def create(self, relative, name, kind, unique=False):
        parent = self.resolve(relative)
        if not os.path.isdir(parent): raise ValueError("请选择文件夹。")
        name = self.name(name)
        if unique: name = self.unique_name(parent, name)
        target = os.path.join(parent, name)
        if kind == "directory": os.mkdir(target)
        elif kind == "file":
            with open(target, "xb"): pass
        else: raise ValueError("无效的文件类型。")
        return {"path": "/".join(filter(None, [relative, name])), "kind": kind}

    def rename(self, relative, name):
        source = self.entry_path(relative)
        target = os.path.join(os.path.dirname(source), self.name(name))
        if source != target:
            case_only = False
            if os.path.lexists(target):
                # A disk that ignores case finds the source under the new name; the folder's own list rules out a hard link.
                case_only = (os.path.samestat(os.lstat(source), os.lstat(target)) and source.lower() == target.lower()
                             and os.path.basename(target) not in os.listdir(os.path.dirname(source)))
                if not case_only: raise ValueError("已存在同名文件。")
            if not case_only and (os.path.islink(source) or not os.path.isdir(source)):
                os.link(source, target, follow_symlinks=False)
                os.unlink(source)
            else: os.rename(source, target)
        return {"path": os.path.relpath(target, self.root).replace(os.sep, "/")}

    def kept_below(self, relative, key, names):
        """The files under a renamed folder that the desktop keeps versions of: what follows the folder's path for each whose old name (key: the
        folder's, with its project) is one of those names (kept-files.cjs). A linked folder is not entered."""
        if not isinstance(key, str) or not isinstance(names, list): raise ValueError("不支持的远程请求。")
        folder, names, found = self.resolve(relative), set(names), []
        for place, _, files in os.walk(folder):
            if self.stopping: break
            for name in files:
                rest = os.path.join(place, name)[len(folder):].replace(os.sep, "/")
                if hashlib.sha256((key + rest).encode("utf-8", "replace")).hexdigest()[:32] in names: found.append(rest)
        return found

    def remove(self, relative):
        filename = self.entry_path(relative)
        if os.path.islink(filename) or not os.path.isdir(filename): os.unlink(filename)
        else: shutil.rmtree(filename)
        return True

    def _copy_path(self, relative):
        resolved = self.resolve(relative)
        # resolve follows even links into another folder of the same project.
        original = os.path.normpath(os.path.join(self.root, relative))
        if os.path.normcase(original) != os.path.normcase(resolved): raise ValueError("无法传输符号链接或非常规文件。")
        return resolved

    def register_copy(self, copy_id):
        event = threading.Event()
        if copy_id is NO_COPY_ID: return event
        validate_copy_id(copy_id)
        with self.copy_lock:
            if copy_id in self.copy_events: raise ValueError("复制任务已存在。")
            self.copy_events[copy_id] = event
        return event

    def cancel_copy(self, copy_id):
        validate_copy_id(copy_id)
        with self.copy_lock:
            event = self.copy_events.get(copy_id)
            if event: event.set()
        return True

    def copy(self, sources, directory, conflict, copy_id=NO_COPY_ID, cancel_event=None):
        if cancel_event is None: cancel_event = self.register_copy(copy_id)
        def check_cancel():
            if cancel_event.is_set() or self.stopping: raise ValueError("已取消文件操作。")
        try: return self._copy(sources, directory, conflict, check_cancel)
        finally:
            if copy_id is not NO_COPY_ID:
                with self.copy_lock: del self.copy_events[copy_id]

    def _copy(self, sources, directory, conflict, check_cancel):
        check_cancel()
        if not isinstance(sources, list) or not sources: raise ValueError("请选择要操作的文件。")
        if len(sources) > COPY_SELECTION_LIMIT: raise ValueError("待传输的文件数量超过上限。")
        if conflict not in ("rename", "overwrite", "skip"): raise ValueError("不支持的远程请求。")
        parent = self._copy_path(directory)
        if not os.path.isdir(parent): raise ValueError("请选择文件夹。")
        overwrite = conflict == "overwrite"
        nodes = total = 0

        # Validate the whole selection before writing. A folder records its children, a file its byte count.
        def scan(source, target, depth):
            nonlocal nodes, total
            check_cancel()
            if depth > COPY_DEPTH_LIMIT: raise ValueError("无效的远程文件路径。")
            nodes += 1
            if nodes > COPY_FILE_LIMIT: raise ValueError("待传输的文件数量超过上限。")
            info = os.lstat(source)
            folder = stat.S_ISDIR(info.st_mode)
            if not folder and not stat.S_ISREG(info.st_mode): raise ValueError("无法传输符号链接或非常规文件。")
            if overwrite: check_overwrite(target, folder)
            if folder:
                with os.scandir(source) as entries:
                    return {self.name(entry.name): scan(entry.path, os.path.join(target, entry.name), depth + 1) for entry in entries}
            total += info.st_size
            if total > COPY_BYTE_LIMIT: raise ValueError("待传输的文件体积超过上限。")
            return info.st_size

        plans = []
        for relative in sources:
            check_cancel()
            source = self._copy_path(relative)
            if source == self.root: raise ValueError("无效的远程文件路径。")
            name = self.name(os.path.basename(source))
            target = os.path.join(parent, name)
            if os.path.commonpath([source, parent]) == source or (overwrite and source == target and os.path.isdir(source)):
                raise ValueError("不能将文件夹复制到其自身目录中。")
            plans.append((source, name, scan(source, target, 0)))

        result = {"copied": [], "skipped": [], "overwritten": []}
        for source, name, plan in plans:
            check_cancel()
            if conflict == "rename": name = self.unique_name(parent, name)
            target = os.path.join(parent, name)
            path = os.path.relpath(target, self.root).replace(os.sep, "/")
            if os.path.lexists(target):
                if conflict == "skip":
                    result["skipped"].append(path)
                    continue
                if overwrite: result["overwritten"].append(path)
            self._copy_entry(source, target, plan, overwrite, check_cancel)
            result["copied"].append(path)
        return result

    def _copy_entry(self, source, target, plan, overwrite, check_cancel):
        check_cancel()
        if isinstance(plan, dict):
            if not overwrite or not check_overwrite(target, True): os.mkdir(target)
            for name, child in plan.items():
                self._copy_entry(os.path.join(source, name), os.path.join(target, name), child, overwrite, check_cancel)
            return
        descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-copy-", dir=os.path.dirname(target))
        try:
            with os.fdopen(descriptor, "wb") as writer, open_regular(source) as reader:
                copy_blocks(reader, writer, plan, check_cancel)
            check_cancel()
            install_transfer(temporary, target, overwrite, check_cancel)
        finally:
            try: os.unlink(temporary)
            except FileNotFoundError: pass

    def start_upload(self, relative, name, size, overwrite=False):
        if type(size) is not int or size < 0 or size > 9007199254740991: raise ValueError("无效的文件大小。")
        if type(overwrite) is not bool: raise ValueError("不支持的远程请求。")
        parent = self.resolve(relative)
        name = self.name(name)
        target = os.path.join(parent, name if overwrite else self.unique_name(parent, name))
        if overwrite: check_overwrite(target)
        with self.lock:
            if self.stopping: raise ValueError("已取消文件操作。")
            self.admit_upload()
            descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-upload-", dir=parent)
            identity = os.urandom(16).hex()
            self.uploads[identity] = {"file": os.fdopen(descriptor, "wb"), "temporary": temporary, "target": target, "size": size, "written": 0,
                                      "touched": time.monotonic(), "overwrite": overwrite}
        return {"id": identity}

    def start_replacement(self, relative, size, revision, mode=None):
        """A whole file sent in parts (upload-chunk) beside its place, which upload-finish puts there only over the file with this revision, or, for
        None, where nothing stands: it is never left empty or half. mode: the permissions of one that is made again."""
        if type(size) is not int or not 0 <= size <= LOCKED_BYTES: raise ValueError("无效的文件大小。")
        if revision is not None and not isinstance(revision, str): raise ValueError("请重新读取文件后编辑。")
        if mode is not None and (type(mode) is not int or not 0 <= mode <= 0o777): raise ValueError("不支持的远程请求。")
        target = self.resolve(relative)
        if target == self.root: raise ValueError("无效的远程文件路径。")
        if revision is None: os.makedirs(os.path.dirname(target), exist_ok=True)
        else:
            # Opened for writing, so a file that is read-only refuses here: the replacement itself would not ask.
            with open(target, "r+b") as source: info = os.fstat(source.fileno())
            if self.file_revision(info) != revision: raise ValueError(FILE_CHANGED)
            mode = stat.S_IMODE(info.st_mode)
        self.admit_upload()
        temporary = os.path.join(os.path.dirname(target), edit_prefix(target, size) + os.urandom(8).hex() + ".tmp")
        identity = os.urandom(16).hex()
        with self.lock:
            if self.stopping: raise ValueError("已取消文件操作。")
            self.uploads[identity] = {"file": open(temporary, "xb"), "temporary": temporary, "target": target, "size": size, "written": 0,
                                      "touched": time.monotonic(), "replaces": revision}
        if mode is not None: os.chmod(temporary, mode)
        return {"id": identity}

    def _finish_replacement(self, upload):
        with saving(upload["target"]):
            if upload["replaces"] is None: install_transfer(upload["temporary"], upload["target"], False)
            else:
                if self.file_revision(os.stat(upload["target"])) != upload["replaces"]: raise ValueError(FILE_CHANGED)
                os.replace(upload["temporary"], upload["target"])
        return True

    def admit_upload(self):
        """Cancels the transfers left idle past UPLOAD_IDLE_SECONDS, then refuses a new one past UPLOAD_LIMIT open."""
        now = time.monotonic()
        with self.lock: idle = [identity for identity, item in self.uploads.items() if now - item["touched"] > UPLOAD_IDLE_SECONDS]
        for identity in idle: self.cancel_upload(identity)
        with self.lock: full = len(self.uploads) >= UPLOAD_LIMIT
        if full: raise ValueError("同时进行的上传过多，请稍后再试。")

    # A picture pasted for the agent here: the CLI on this machine cannot read the other computer's clipboard (no
    # display to reach), so the picture comes over as a file in this machine's temporary folder, and its absolute path
    # goes with the message for the agent to open. A week later the next one clears it away.
    def start_image(self, extension, size):
        if extension not in ("png", "jpg", "webp", "gif"): raise ValueError("只能附加 PNG、JPEG、WebP 或 GIF 图片。")
        if type(size) is not int or size <= 0 or size > 25 * 1024 * 1024: raise ValueError("图片太大（超过 25 MB），请压缩后再粘贴。")
        return self._start_attachment("." + extension, size)

    # Any other file the owner attached: it lies beside the pictures, the time before its own name. It is never cleared
    # away here: a message not sent yet may name it, which only the desktop knows and no age tells.
    def start_file(self, name, size):
        name = self.name(name)
        if type(size) is not int or size < 0: raise ValueError("无效的文件大小。")
        if size > ATTACHED_FILE_BYTES: raise ValueError("文件太大（超过 100 MB），请压缩后再附加。")
        return self._start_attachment("-" + name, size)

    def _start_attachment(self, ending, size):
        folder = os.path.join(tempfile.gettempdir(), "agentrix-images-" + str(os.getuid()))
        os.makedirs(folder, mode=0o700, exist_ok=True)
        if os.path.islink(folder) or os.stat(folder).st_uid != os.getuid(): raise ValueError("临时图片目录不安全。")
        cutoff = time.time() - 7 * 86400
        for name in os.listdir(folder):
            if ATTACHED_FILE_NAME.match(name): continue
            try:
                existing = os.path.join(folder, name)
                if os.lstat(existing).st_mtime < cutoff: os.unlink(existing)
            except OSError: pass
        target = os.path.join(folder, time.strftime("%Y%m%d-%H%M%S-") + os.urandom(4).hex() + ending)
        self.admit_upload()
        descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-upload-", dir=folder)
        identity = os.urandom(16).hex()
        with self.lock:
            self.uploads[identity] = {"file": os.fdopen(descriptor, "wb"), "temporary": temporary, "target": target, "size": size, "written": 0, "absolute": True,
                                      "touched": time.monotonic()}
        return {"id": identity}

    def _prune_room_images(self, folder, now):
        with self.lock:
            active = {item.get("temporary") for item in self.uploads.values() if item.get("room_image")}
        cutoff = now - ROOM_IMAGE_TTL_SECONDS
        try:
            with os.scandir(folder) as entries:
                for entry in entries:
                    try:
                        info = entry.stat(follow_symlinks=False)
                        if info.st_mtime >= cutoff: continue
                        if entry.name.startswith(".agentrix-upload-"):
                            if entry.path not in active: os.unlink(entry.path)
                        elif ROOM_IMAGE_NAME.fullmatch(entry.name) and stat.S_ISREG(info.st_mode):
                            os.unlink(entry.path)
                    except OSError: pass
        except OSError: pass

    def start_room_image(self, extension, size):
        """Start an opaque room-image upload into self.temp/room-images with quota and TTL enforcement."""
        if not isinstance(extension, str) or extension not in ROOM_IMAGE_MIMES:
            raise ValueError("只支持发送 PNG、JPEG 或 WebP 格式的图片。")
        if type(size) is not int or size <= 0:
            raise ValueError("无效的图片大小。")
        if size > ROOM_IMAGE_TOTAL_BYTES:
            raise ValueError("远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。")
        with self.lock:
            if self.stopping or not self.temp: raise ValueError("Remote terminal is closed.")
            folder = os.path.join(self.temp, "room-images")
            private_directory(folder)
            verify_private_dir(folder, exact_mode=True)
            self._prune_room_images(folder, time.time())
            files, total_bytes = 0, 0
            with os.scandir(folder) as entries:
                for entry in entries:
                    if not ROOM_IMAGE_NAME.fullmatch(entry.name): continue
                    try:
                        info = entry.stat(follow_symlinks=False)
                        if stat.S_ISREG(info.st_mode):
                            files += 1
                            total_bytes += info.st_size
                    except OSError: pass
            for item in self.uploads.values():
                if item.get("room_image"):
                    files += 1
                    total_bytes += item["size"]
            if files + 1 > ROOM_IMAGE_QUOTA_FILES or total_bytes + size > ROOM_IMAGE_QUOTA_BYTES:
                raise ValueError("远程图片暂存空间已满，请稍后再试。")
            image_id = str(uuid.uuid4())
            target = os.path.join(folder, "%s.%s" % (image_id, extension))
            descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-upload-", dir=folder)
            if os.name == "posix": os.chmod(temporary, 0o600)
            identity = os.urandom(16).hex()
            self.uploads[identity] = {
                "file": os.fdopen(descriptor, "wb"), "temporary": temporary, "target": target, "size": size,
                "written": 0, "room_image": True, "image_id": image_id, "extension": extension, "mime": ROOM_IMAGE_MIMES[extension],
                "touched": time.monotonic(),
            }
        return {"id": identity}

    def upload_chunk(self, identity, offset, data):
        with self.lock: upload = self.uploads[identity]
        chunk = base64.b64decode(data, validate=True)
        if offset != upload["written"] or len(chunk) > MAX_READ or upload["written"] + len(chunk) > upload["size"]: raise ValueError("上传数据位置不正确。")
        upload["file"].write(chunk); upload["written"] += len(chunk); upload["touched"] = time.monotonic()
        return True

    def _finish_room_image(self, identity, upload):
        try:
            with open_regular(upload["temporary"]) as source:
                info = os.fstat(source.fileno())
                header = source.read(64)
            if info.st_size != upload["size"]: raise ValueError("文件尚未完整上传。")
            if image_type(header) != upload["mime"]: raise ValueError("只支持发送 PNG、JPEG 或 WebP 格式的图片。")
            if os.name == "posix": os.chmod(upload["temporary"], 0o600)
            os.link(upload["temporary"], upload["target"])
            return {"imageId": upload["image_id"], "mimeType": upload["mime"], "size": upload["size"]}
        finally:
            try: os.unlink(upload["temporary"])
            except OSError: pass
            with self.lock: self.uploads.pop(identity, None)

    def finish_upload(self, identity):
        with self.lock: upload = self.uploads[identity]
        if upload["written"] != upload["size"]: raise ValueError("文件尚未完整上传。")
        try:
            upload["file"].flush(); os.fsync(upload["file"].fileno()); upload["file"].close()
            if upload.get("room_image"): return self._finish_room_image(identity, upload)
            if "replaces" in upload: return self._finish_replacement(upload)
            install_transfer(upload["temporary"], upload["target"], upload.get("overwrite", False))
        finally:
            # A transfer that could not be installed is ended too: nothing else would remove its temporary file.
            self.cancel_upload(identity)
        if upload.get("absolute"): return {"path": upload["target"]}
        return {"path": os.path.relpath(upload["target"], self.root).replace(os.sep, "/")}

    def cancel_upload(self, identity):
        with self.lock: upload = self.uploads.pop(identity, None)
        if upload:
            try: upload["file"].close()
            except OSError: pass
            try: os.unlink(upload["temporary"])
            except OSError: pass
        return True

    def directory(self, relative, offset):
        if type(offset) is not int or offset < 0: raise ValueError("无效的目录页码。")
        folder = self.resolve(relative)
        with os.scandir(folder) as iterator:
            entries = [{"name": entry.name, "path": "/".join(filter(None, [relative, entry.name])), "kind": "link" if entry.is_symlink() else "directory" if entry.is_dir() else "file"} for entry in iterator]
        entries.sort(key=lambda entry: (entry["kind"] != "directory", entry["name"].casefold()))
        page = entries[offset:offset + 200]
        # The page brings its rows' size and time, so the desktop asks for no file of it one by one. A link's are its target's, which it still asks for.
        for entry in page:
            if entry["kind"] == "link": continue
            try: info = os.lstat(os.path.join(folder, entry["name"]))
            except OSError: continue
            entry["mtimeMs"] = int(info.st_mtime * 1000)
            if stat.S_ISREG(info.st_mode): entry["size"] = info.st_size
        return {"path": relative, "entries": page, "total": len(entries), "nextOffset": offset + 200 if offset + 200 < len(entries) else None}

    def read(self, relative, offset, length, revision=None):
        if type(offset) is not int or offset < 0 or type(length) is not int or not 0 <= length <= MAX_READ: raise ValueError("无效的文件读取范围。")
        with open_regular(self.resolve(relative)) as source:
            # Check the descriptor, not a path that may now name a different file.
            if revision is not None: self.download_revision(os.fstat(source.fileno()), revision)
            source.seek(offset)
            data = source.read(length)
            if revision is not None: self.download_revision(os.fstat(source.fileno()), revision)
            return base64.b64encode(data).decode("ascii")

    def document(self, filename, length, offset=0):
        """A Markdown file an agent wrote anywhere on this computer (its memory, a note in a temporary folder), for the
        reading view's card and popup: one chunk of the requested bytes, within the first 2 MiB of a regular file."""
        if not isinstance(filename, str) or not filename.startswith("/") or "\0" in filename or not filename.lower().endswith((".md", ".markdown", ".mdx")): raise ValueError("只能预览 Markdown 文件。")
        if type(offset) is not int or not 0 <= offset <= DOCUMENT_BYTES or type(length) is not int or length < 0: raise ValueError("无效的文件读取范围。")
        with open(filename, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode): raise ValueError("只能预览 Markdown 文件。")
            revision = self.file_revision(info)
            source.seek(offset)
            data = source.read(min(length, MAX_READ, DOCUMENT_BYTES - offset))
            self.download_revision(os.fstat(source.fileno()), revision)
        return {"size": info.st_size, "modifiedAt": int(info.st_mtime * 1000), "revision": revision, "data": base64.b64encode(data).decode("ascii")}

    def generated_source(self, filename):
        """A picture the app-server saved: under this worker's Codex home (codex_home, the CODEX_HOME the app-server
        starts with, else ~/.codex) /generated_images once every link is followed, named as electron/generated-image-path.cjs
        names one."""
        if not isinstance(filename, str) or len(filename) > 4096 or "\0" in filename or not filename.startswith("/") or filename.startswith("//") or not GENERATED_IMAGE.search(filename):
            raise ValueError("只能读取 Codex 生成的图片。")
        folder = os.path.realpath(os.path.join(self.codex_home, "generated_images"))
        real = os.path.realpath(filename)
        if real == folder or os.path.commonpath([folder, real]) != folder or not GENERATED_IMAGE.search(real): raise ValueError("这张图片不在远端 Codex 的生成目录里。")
        return real

    def generated_image(self, filename, offset, length):
        """A page of such a picture, with its size: length 0 asks the size alone."""
        if type(offset) is not int or offset < 0 or type(length) is not int or not 0 <= length <= MAX_READ: raise ValueError("无效的文件读取范围。")
        with open_regular(self.generated_source(filename)) as source:
            info = os.fstat(source.fileno())
            source.seek(offset)
            data = source.read(length)
        return {"size": info.st_size, "modifiedAt": int(info.st_mtime * 1000), "data": base64.b64encode(data).decode("ascii")}

    def generated_copy(self, filename, write):
        """The project's copy of such a picture (at most GENERATED_BYTES) in its generated-images folder: the file of its
        name, or of a numbered form of it (name-2.png...), with the same size and SHA-256. With write, one is made under
        the first free name when none is there; nothing else is written and no file is replaced. None when there is no
        copy and none was asked for. A file system error is told by its kind, never by the path it names."""
        source = self.generated_source(filename)
        try:
            with open_regular(source) as reader: data = reader.read(GENERATED_BYTES + 1)
            if len(data) > GENERATED_BYTES: raise ValueError("图片太大，不复制到项目。")
            return {"path": self.place_copy(os.path.basename(filename), data, write)}
        except OSError as error:
            raise ValueError(COPY_ERRORS.get(error.errno) or "复制到项目失败（%s）。" % errno.errorcode.get(error.errno, error.errno))

    def place_copy(self, name, data, write):
        # The folder is opened once without following a link, and every name is looked up, read and created through
        # that descriptor: a generated-images swapped for a link meanwhile cannot redirect a write out of the project.
        path = os.path.join(self.root, "generated-images")
        if write:
            try: os.mkdir(path)
            except FileExistsError: pass
        try:
            if not stat.S_ISDIR(os.lstat(path).st_mode): raise ValueError("项目里的 generated-images 不是普通文件夹。")
            folder = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        except FileNotFoundError: return None
        except OSError as error:
            if error.errno in (errno.ELOOP, errno.ENOTDIR): raise ValueError("项目里的 generated-images 不是普通文件夹。")
            raise
        try:
            wanted = len(data), hashlib.sha256(data).hexdigest()
            stem, extension = os.path.splitext(name)
            for number in range(1, 1001):
                candidate = stem + extension if number == 1 else "%s-%d%s" % (stem, number, extension)
                try: info = os.stat(candidate, dir_fd=folder, follow_symlinks=False)
                except FileNotFoundError: info = None
                if info is not None:
                    if stat.S_ISREG(info.st_mode) and info.st_size == len(data):
                        with open_regular(candidate, folder) as existing:
                            if file_digest(existing) == wanted: return "generated-images/" + candidate
                    continue
                if not write: return None
                if install_file(folder, candidate, data): return "generated-images/" + candidate
            raise ValueError("generated-images 里同名的文件太多。")
        finally: os.close(folder)

    @staticmethod
    def text_encoding(head):
        # UTF-32LE begins with UTF-16LE's mark and is no text the editor reads.
        if head.startswith(b"\xff\xfe\0\0"): return "utf-32le", 4
        if head.startswith(b"\xff\xfe"): return "utf-16le", 2
        if head.startswith(b"\xfe\xff"): return "utf-16be", 2
        return "utf-8", 3 if head.startswith(b"\xef\xbb\xbf") else 0

    @staticmethod
    def text_kind(extension):
        if extension in (".html", ".htm"): return "html"
        return "markdown" if extension in (".md", ".markdown", ".mdown", ".mkd") else "text"

    @staticmethod
    def text_page(size, bom, encoding, byte_start, byte_end, requested_end=None):
        start_index = max(0, (byte_start - bom) // PAGE_BYTES)
        count = max(start_index + 1, (size - bom + PAGE_BYTES - 1) // PAGE_BYTES)
        index = count - 1 if requested_end == size else start_index
        return {"index": index, "count": count, "byteStart": byte_start, "byteEnd": byte_end, "encoding": encoding, "bom": bom, "pageBytes": PAGE_BYTES}

    @staticmethod
    def check_page_number(value):
        if type(value) is not int or not 0 <= value < 2**53: raise ValueError("无效的文件页码。")

    @staticmethod
    def page_bounds(request, size, bom, encoding):
        def align(value):
            return value if encoding == "utf-8" else value + value % 2
        anchor = request if isinstance(request, dict) else {}
        start = bom + request * PAGE_BYTES if type(request) is int else max(bom, align(anchor.get("byteStart", bom)))
        if anchor.get("byteEnd", 0) > bom or start >= size:
            end = size if start >= size else min(size, align(anchor["byteEnd"]))
            return max(bom, end - PAGE_BYTES), end
        return start, min(size, start + PAGE_BYTES)

    @staticmethod
    def splits_text(data, offset, encoding, keep_crlf=False):
        width = 1 if encoding == "utf-8" else 2
        if offset + width > len(data): return False
        order = "little" if encoding == "utf-16le" else "big"
        right = int.from_bytes(data[offset:offset + width], order)
        if width == 1 and right & 0xc0 == 0x80: return True
        if offset < width: return False
        left = int.from_bytes(data[offset - width:offset], order)
        return (keep_crlf and left == 13 and right == 10) or (0xd800 <= left <= 0xdbff and 0xdc00 <= right <= 0xdfff)

    def preview(self, relative, request):
        if isinstance(request, dict):
            if len(request) != 1 or not ("byteStart" in request or "byteEnd" in request): raise ValueError("无效的文件页码。")
            self.check_page_number(next(iter(request.values())))
        else: self.check_page_number(request)
        filename = self.resolve(relative)
        # Check the path for non-files, but take all preview data from one open file, even across a replacement.
        if not stat.S_ISREG(os.stat(filename).st_mode): raise ValueError("只能预览普通文件。")
        extension = os.path.splitext(relative)[1].lower()
        with open_regular(filename) as source:
            info = os.fstat(source.fileno())
            base = {"path": relative, "name": os.path.basename(filename), "size": info.st_size,
                    "modifiedAt": int(info.st_mtime * 1000), "revision": self.file_revision(info), "mode": stat.S_IMODE(info.st_mode) & 0o777}
            prefix = source.read(64)
            mime = image_type(prefix) or IMAGE_TYPES.get(extension)
            if mime: return dict(base, kind="image", mimeType=mime)
            if extension in VIDEO_TYPES: return dict(base, kind="video", mimeType=VIDEO_TYPES[extension])
            encoding, bom = self.text_encoding(prefix)
            if encoding == "utf-32le": return dict(base, kind="unsupported", reason="此文件的编码不支持预览。")
            start, end = self.page_bounds(request, info.st_size, bom, encoding)
            read_start = max(bom, start - 4)
            source.seek(read_start)
            data = source.read(min(info.st_size, end + 4) - read_start)
            if self.file_revision(os.fstat(source.fileno())) != base["revision"]: raise ValueError(FILE_CHANGED)
            anchor = request if isinstance(request, dict) else {}
            def boundary(position, edge):
                offset = min(len(data), position - read_start)
                width = 1 if encoding == "utf-8" else 2
                # Keep an exact edge even inside CRLF. A fixed jump or stale offset can fall inside a character.
                if position == edge and not self.splits_text(data, offset, encoding): return offset
                def split(i): return self.splits_text(data, i, encoding, True)
                aligned = offset
                while split(aligned): aligned += width
                # Leave the final character on the last numbered page instead of emptying it.
                if aligned > offset and read_start + aligned == info.st_size and position != anchor.get("byteEnd"):
                    aligned = offset
                    while aligned > 0 and split(aligned): aligned -= width
                return aligned
            byte_start, byte_end = boundary(start, anchor.get("byteStart")), boundary(end, anchor.get("byteEnd"))
            page = data[byte_start:byte_end]
            if encoding == "utf-8" and b"\0" in page: return dict(base, kind="unsupported", reason="二进制文件不支持文本预览。")
            try: content = page.decode(encoding)
            except UnicodeError: return dict(base, kind="unsupported", reason="此文件的编码不支持预览。")
            if "\0" in content: return dict(base, kind="unsupported", reason="二进制文件不支持文本预览。")
            page = self.text_page(info.st_size, bom, encoding, read_start + byte_start, read_start + byte_end, anchor.get("byteEnd"))
            base["revision"] = self.range_revision(base["revision"], page["byteStart"], page["byteEnd"], "\r\n" in content)
            return dict(base, kind=self.text_kind(extension), content=content, page=page)

    @staticmethod
    def file_revision(info):
        # Windows path stat reports creation time as ctime, while fstat can report change time.
        ctime = getattr(info, "st_birthtime_ns", info.st_ctime_ns) if os.name == "nt" else info.st_ctime_ns
        return "%s:%s:%s:%s:%s" % (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, ctime)

    @staticmethod
    def range_revision(revision, start, end, crlf):
        return "%s#%d-%d-%d" % (revision, start, end, 1 if crlf else 0)

    # Reads and saves bind the next edit to the exact bytes shown in the window.
    def locked_range(self, relative, revision):
        match = re.fullmatch(r"([^#]+)#([0-9]+)-([0-9]+)-([01])", revision)
        if not match: return None
        byte_start, byte_end = int(match.group(2)), int(match.group(3))
        filename = self.resolve(relative)
        with open_regular(filename) as source:
            info = os.fstat(source.fileno())
            if self.file_revision(info) != match.group(1): raise ValueError(FILE_CHANGED)
            head = source.read(64)
            extension = os.path.splitext(relative)[1].lower()
            if image_type(head) or extension in IMAGE_TYPES or extension in VIDEO_TYPES: raise ValueError("此文件不支持文本编辑。")
            encoding, bom = self.text_encoding(head)
            if encoding == "utf-32le": raise ValueError("此文件不支持文本编辑。")
            unit = 1 if encoding == "utf-8" else 2
            # A first page saved with U+FEFF typed at its start now begins with a UTF-8 BOM that is part of the written range.
            first = 0 if encoding == "utf-8" and byte_start == 0 else bom
            if byte_start < first or byte_end < byte_start or byte_end > info.st_size or byte_end - byte_start > LOCKED_BYTES \
                    or (byte_start - bom) % unit or (byte_end - byte_start) % unit: raise ValueError("请重新读取文件后编辑。")
            # An empty insertion also needs the units on both sides to prove it is between characters.
            origin = max(0, byte_start - unit)
            start, end = byte_start - origin, byte_end - origin
            length = min(info.st_size, byte_end + unit) - origin
            source.seek(origin)
            buffer = source.read(length)
        if len(buffer) != length or self.splits_text(buffer, start, encoding) or self.splits_text(buffer, end, encoding):
            raise ValueError("请重新读取文件后编辑。")
        data = buffer[start:end]
        try:
            if "\0" in data.decode(encoding): raise UnicodeError("not text")
        except UnicodeError: raise ValueError("请重新读取文件后编辑。")
        return {"kind": self.text_kind(extension), "revision": match.group(1), "crlf": match.group(4) == "1",
                "page": {"byteStart": byte_start, "byteEnd": byte_end, "encoding": encoding}}

    def save_file(self, relative, page_index, revision, data, metadata_only=False):
        with saving(self.resolve(relative)): return self.save_text(relative, page_index, revision, data, metadata_only)

    def save_text(self, relative, page_index, revision, data, metadata_only):
        self.check_page_number(page_index)
        content_bytes = base64.b64decode(data, validate=True)
        if len(content_bytes) > LOCKED_BYTES: raise ValueError(EDIT_TOO_LARGE)
        content = content_bytes.decode("utf-8")
        if not isinstance(revision, str): raise ValueError("请重新读取文件后编辑。")
        locked = self.locked_range(relative, revision)
        preview = locked or self.preview(relative, page_index)
        if preview["kind"] not in ("text", "html", "markdown") or "\0" in content: raise ValueError("此文件不支持文本编辑。")
        expected = locked["revision"] if locked else revision
        if not locked and preview["revision"].split("#")[0] != expected: raise ValueError(FILE_CHANGED)
        filename = self.resolve(relative)
        temporary = None
        # The editor holds each line break as \n: a file with one kind of them gets that kind back here; text with the file's own mixed ones comes with 0.
        crlf = locked["crlf"] if locked else "\r\n" in preview["content"]
        if crlf: content = re.sub(r"\r?\n", "\r\n", content)
        byte_start, byte_end, encoding = preview["page"]["byteStart"], preview["page"]["byteEnd"], preview["page"]["encoding"]
        encoded = content.encode(encoding)
        if len(encoded) > LOCKED_BYTES: raise ValueError(EDIT_TOO_LARGE)
        with open(filename, "r+b") as source:
            info = os.fstat(source.fileno())
            if self.file_revision(info) != expected: raise ValueError(FILE_CHANGED)
            head = source.read(3)
            source.seek(byte_end)
            # The BOM of the file as written: text saved at the start of the file can add or remove one.
            written_head = (head[:byte_start] + encoded + source.read(3))[:3]
            _, bom = self.text_encoding(written_head)
            descriptor, temporary = tempfile.mkstemp(prefix=edit_prefix(filename, info.st_size - (byte_end - byte_start) + len(encoded)), suffix=".tmp",
                                                     dir=os.path.dirname(filename))
            try:
                with os.fdopen(descriptor, "wb") as destination:
                    keep_owner(temporary, info)
                    os.chmod(temporary, stat.S_IMODE(info.st_mode))
                    def copy_range(start, end):
                        source.seek(start)
                        remaining = end - start
                        while remaining:
                            chunk = source.read(min(65536, remaining))
                            if not chunk: raise ValueError(FILE_CHANGED)
                            destination.write(chunk)
                            remaining -= len(chunk)
                    copy_range(0, byte_start)
                    destination.write(encoded)
                    copy_range(byte_end, info.st_size)
                    destination.flush(); os.fsync(destination.fileno())
                    written = os.fstat(destination.fileno())
                source.close()
                if self.file_revision(os.stat(filename)) != expected: raise ValueError("文件已被其他程序修改，本次保存已取消。")
                os.replace(temporary, filename)
                temporary = None
            finally:
                if temporary and os.path.exists(temporary): os.unlink(temporary)
        after = os.stat(filename)
        # Another program replaced the file right after this save: it is read again, without a written range to keep.
        if (after.st_ino, after.st_size, after.st_mtime_ns) != (written.st_ino, written.st_size, written.st_mtime_ns): return self.preview(relative, {"byteStart": byte_start})
        current = self.file_revision(after)
        written_end = byte_start + len(encoded)
        # Legacy callers expect an echo. Allow at most six JSON bytes per input byte and leave a page for metadata.
        metadata_only = metadata_only or 6 * len(content_bytes) + PAGE_BYTES > MAX_REPLY_MESSAGE
        return {"path": relative, "name": os.path.basename(filename), "size": after.st_size, "modifiedAt": int(after.st_mtime * 1000),
                "revision": self.range_revision(current, byte_start, written_end, crlf), "kind": preview["kind"],
                **({"crlf": crlf} if metadata_only else {"content": content}),
                "page": self.text_page(after.st_size, bom, encoding, byte_start, written_end)}

    def edit_leftovers(self, relative):
        """What saves of this file that a crash cut off left beside it a day ago or earlier. One whose text the file holds goes; those with a finished
        text it does not hold are answered, for the desktop to keep before they go (drop_leftover). One cut off in the middle, or of an earlier
        version, stays: whose text it is cannot be told. Looking at such a hidden file itself takes nothing away."""
        target, finished = self.resolve(relative), []
        if EDIT_LEFTOVER.fullmatch(os.path.basename(target)): return finished
        for name in os.listdir(os.path.dirname(target)):
            match = EDIT_LEFTOVER.fullmatch(name)
            if not match or match.group(1) != edit_name(target): continue
            filename = os.path.join(os.path.dirname(target), name)
            try:
                info = os.lstat(filename)
                if not stat.S_ISREG(info.st_mode) or hasattr(os, "getuid") and info.st_uid != os.getuid(): continue
                if time.time() - max(info.st_mtime, info.st_ctime) <= EDIT_LEFTOVER_SECONDS: continue
                found = {"path": os.path.relpath(filename, self.root).replace(os.sep, "/"), "revision": self.file_revision(info)}
                if is_start_of(filename, info.st_size, target): self.drop_leftover(found["path"], found["revision"])
                elif int(match.group(2)) == info.st_size: finished.append(found)
            except (OSError, ValueError): continue
        return finished

    def drop_leftover(self, relative, revision):
        filename = self.resolve(relative)
        match = EDIT_LEFTOVER.fullmatch(os.path.basename(filename))
        if match and match.group(1) and self.file_revision(os.lstat(filename)) == revision: os.unlink(filename)

    def handoff_path(self):
        """Where this terminal's handoff of the folder's earlier work lies on this computer: a private temporary folder."""
        name = re.sub(r"[^A-Za-z0-9-]", "", str(self.project_id or "terminal"))[:80] or "terminal"
        return os.path.join(tempfile.gettempdir(), "agentrix-handoff-" + str(os.getuid()), name + ".md")

    def write_handoff(self, text, *, only_if_missing=False):
        """Write the history sent by the desktop, or a short handoff when there is no text."""
        path = self.handoff_path()
        folder = os.path.dirname(path)
        os.makedirs(folder, mode=0o700, exist_ok=True)
        if os.path.islink(folder) or os.stat(folder).st_uid != os.getuid(): raise ValueError("交接目录不安全。")
        if only_if_missing and os.path.exists(path): return path
        if not isinstance(text, str) or not text.strip(): text = "No earlier work is included in this handoff.\n"
        descriptor, temporary = tempfile.mkstemp(prefix=".handoff-", dir=folder)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8") as output: output.write(text[:256 * 1024])
            if only_if_missing:
                # Installing a startup note must not replace history written by another channel.
                try: os.link(temporary, path)
                except FileExistsError: pass
            else:
                os.replace(temporary, path)
        finally:
            if os.path.exists(temporary): os.unlink(temporary)
        return path

    def install_guide(self, guide):
        if not isinstance(guide, dict) or set(guide) != {"key", "text"}: raise ValueError("Invalid remote routing guide.")
        key, text = guide["key"], guide["text"]
        if not isinstance(key, str) or not re.fullmatch(r"[a-f0-9]{64}", key): raise ValueError("Invalid remote routing guide key.")
        if not isinstance(text, str) or not text.strip(): raise ValueError("Invalid remote routing guide text.")
        data = text.encode("utf-8")
        if len(data) > ROUTING_GUIDE_BYTES: raise ValueError("Remote routing guide is too large.")
        with self.lock:
            if self.stopping: raise ValueError("Remote terminal is closed.")
            with reference_state_lock(self.guide_state_dir):
                folder = os.path.join(self.guide_state_dir, key)
                private_directory(folder)
                filename = os.path.join(folder, "model-routing.md")
                write_guide_reference(filename, data)
                if folder not in self.guide_leases or not os.path.isfile(self.guide_leases[folder]):
                    descriptor, lease = tempfile.mkstemp(prefix=".lease-", dir=folder)
                    os.close(descriptor)
                    self.guide_leases[folder] = lease
                os.utime(self.guide_leases[folder], None)
        return filename.replace(os.sep, "/")

    def refresh_reference_leases(self):
        with self.lock:
            now = time.monotonic()
            if self.stopping or now < self.reference_lease_next: return
            if self.guide_leases:
                with reference_state_lock(self.guide_state_dir):
                    for folder, lease in self.guide_leases.items():
                        try:
                            os.utime(lease, None)
                            os.utime(folder, None)
                        except OSError: pass
            if self.dispatch_lease:
                try: os.utime(self.dispatch_lease, None)
                except OSError: pass
            self.reference_lease_next = now + 60

    def release_guide_leases(self):
        with self.lock:
            if not self.guide_leases: return
            with reference_state_lock(self.guide_state_dir):
                for folder, lease in self.guide_leases.items():
                    try:
                        os.unlink(lease)
                        os.utime(folder, None)
                    except OSError: pass
                self.guide_leases.clear()

    def startup_note(self, reading_note, native=False, guide=None):
        # Expand every placeholder before applying the shell's existing limit; long notes must not kill a channel.
        note = reading_note if isinstance(reading_note, str) else ""
        guide_path = None
        if guide is not None:
            guide_path = self.install_guide(guide)
            note = note.replace("{AGENTRIX_ROUTING}", guide_path)
        elif "{AGENTRIX_ROUTING}" in note:
            raise ValueError("Remote routing guide is missing.")
        if "{AGENTRIX_HANDOFF}" in note:
            note = note.replace("{AGENTRIX_HANDOFF}", self.write_handoff("", only_if_missing=True))
        if "{AGENTRIX_DISPATCH_NOTE}" in note:
            note = note.replace("{AGENTRIX_DISPATCH_NOTE}", self.install_dispatch())
        if not native and set('"\\\n\r') & set(note):
            return ""
        return trim_startup_note(note, STARTUP_NOTE_LIMIT, guide_path)

    def install_dispatch(self):
        if self.dispatch_note is not None: return self.dispatch_note
        try:
            files = dispatch_files(self.dispatch_source, self.dispatch_companions, self.dispatch_modules)
            node, login_path = self.dispatch_requirements()
            state = os.path.join(os.path.expanduser("~"), ".local", "state", "agentrix", "ssh-dispatch")
            filename, self.dispatch_lease = install_dispatch_files(state, files)
            bootstrap = os.path.join(self.temp, "dispatch.json")
            binding = {"pipeName": os.path.join(self.temp, "events.sock"), "sessionKey": self.token, "projectId": self.project_id,
                       **self.open_control()}
            self.write_routing_file("dispatch.json", json.dumps(binding))
            env = {"PATH": login_path, "AGENTRIX_BOOTSTRAP": bootstrap, "AGENTRIX_SEATS": self.launch_seats,
                   "AGENTRIX_DISPATCH_DEPTH": "0", "AGENTRIX_REMOTE_ROLE_TOOLS": "1", "AGENTRIX_SSH_HANDOFF_FILE": self.handoff_path()}
            if self.root: env["AGENTRIX_STANDALONE_TEAM_ROOT"] = self.root
            self.dispatch_server = {"command": node, "args": [filename, "mcp"], "env": env}
            command = " ".join(shlex.quote(word) for word in (node, filename))
            self.dispatch_note = "Dispatch helper: %s — start command-line workers through it (see the agent-dispatch rules)." % command
        except ValueError as error:
            self.dispatch_error = self.dispatch_unavailable(str(error))
        except OSError:
            self.dispatch_error = self.dispatch_unavailable("could not install the private remote helper")
        if self.dispatch_error: self.dispatch_note = self.dispatch_error
        return self.dispatch_note

    def open_control(self):
        """The socket a role helper reaches the desktop's role control through (a Claude role's model runs there): a connection
        that registers with this channel's key and capability is carried to the desktop over the channel, as control-open,
        control-data and control-close, with this channel's role tools for the role's result server. A server where the socket
        cannot be opened gets no address, and a Claude role there says its control is unavailable; the other roles still run."""
        if self.control_listener is None:
            if not hasattr(socket, "AF_UNIX"): return {}
            path = os.path.join(self.temp, "control.sock")
            listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            try:
                listener.bind(path)
                os.chmod(path, 0o600)
                listener.listen(CONTROL_CONNECTION_LIMIT)
                listener.settimeout(0.5)
            except OSError:
                listener.close()
                return {}
            self.control_listener, self.control_path, self.control_capability = listener, path, os.urandom(32).hex()
            threading.Thread(target=self.control_loop, daemon=True).start()
        return {"controlAddress": self.control_path, "controlCapability": self.control_capability}

    def control_loop(self):
        slots = threading.BoundedSemaphore(CONTROL_CONNECTION_LIMIT)
        while not self.stopping:
            try: client, _ = self.control_listener.accept()
            except socket.timeout: continue
            except OSError: break
            if not slots.acquire(blocking=False):
                client.close()
                continue
            threading.Thread(target=self.carry_control, args=(client, slots), daemon=True).start()

    def carry_control(self, client, slots):
        identity = None
        try:
            client.settimeout(2)
            data = b""
            while len(data) <= CONTROL_REGISTER_BYTES and b"\n" not in data:
                chunk = client.recv(4096)
                if not chunk: return
                data += chunk
            line, _, rest = data.partition(b"\n")
            if len(line) > CONTROL_REGISTER_BYTES: return
            frame = json.loads(line)
            if not isinstance(frame, dict) or frame.get("v") != 1 or frame.get("type") != "register" or frame.get("projectId") != self.project_id: return
            key, capability = frame.pop("sessionKey", None), frame.pop("capability", None)
            if not isinstance(key, str) or not isinstance(capability, str) or not hmac.compare_digest(key.encode(), self.token.encode()) \
                    or not hmac.compare_digest(capability.encode(), self.control_capability.encode()): return
            server = self.dispatch_server
            if not server: return
            with self.lock:
                if self.stopping: return
                self.control_next += 1
                identity = self.control_next
                self.controls[identity] = CarriedControl(client)
            # A role's connection stays idle while its model works; a write the helper does not read ends it (carry_desktop).
            client.settimeout(30)
            self.emit({"type": "control-open", "connection": identity, "register": frame,
                       "roleTools": {"command": server["command"], "script": server["args"][0], "path": server["env"]["PATH"]}})
            while True:
                if rest: self.emit({"type": "control-data", "connection": identity, "data": base64.b64encode(rest).decode("ascii")})
                try: rest = client.recv(32768)
                except socket.timeout:
                    rest = b""
                    continue
                if not rest: break
        except (OSError, ValueError, TypeError): pass
        finally:
            if identity is not None:
                with self.lock: carried = self.controls.pop(identity, None)
                if carried is not None: carried.put(None)
                if not self.stopping: self.emit({"type": "control-close", "connection": identity})
            try: client.close()
            except OSError: pass
            slots.release()

    def carry_desktop(self, message):
        """The desktop's side of a carried control connection, in the order it was sent: its bytes, or its end."""
        with self.lock: carried = self.controls.get(message.get("connection"))
        if carried is None: return
        try:
            if message.get("op") == "control-data":
                carried.put(base64.b64decode(message.get("data") or "", validate=True))
                return
        except (ValueError, TypeError): pass
        carried.put(None)

    def dispatch_requirements(self):
        try: self.dispatch_login = login_tools(os.environ)
        except (OSError, ValueError, subprocess.TimeoutExpired): raise ValueError("remote login shell could not resolve Node.js") from None
        node = login_executable(self.dispatch_login, "AGENTRIX_NODE")
        login_path = self.dispatch_login.get("AGENTRIX_PATH")
        if not node or not login_path: raise ValueError("Node.js was not found on the remote login PATH")
        check = "const [major, minor] = process.versions.node.split('.').map(Number); if (major < 20 || major === 20 && minor < 3 || !AbortSignal.any) process.exitCode = 1"
        try:
            probe = subprocess.run([node, "-e", check], env=dict(os.environ, PATH=login_path), cwd=self.coding_root,
                stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=5)
        except (OSError, subprocess.TimeoutExpired): raise ValueError("could not run remote Node.js") from None
        if probe.returncode: raise ValueError("remote Node.js 20.3 or later is required")
        version = self.git_version(login_path)
        if not version or version < (2, 11): raise ValueError("remote Git 2.11 or later is required")
        return node, login_path

    def dispatch_unavailable(self, reason):
        return "Kapelo role tools are unavailable over SSH (%s)." % reason

    def role_server(self, agent):
        if self.dispatch_server:
            return dict(self.dispatch_server, args=self.dispatch_server["args"] + [agent])

    def start_dispatch_replay(self):
        with self.lock:
            if self.stopping or self.dispatch_replay_started: return
            self.dispatch_replay_started = True
        threading.Thread(target=self.dispatch_replay_loop, daemon=True).start()

    def ensure_dispatch(self, retry=False):
        with self.dispatch_install_lock:
            if self.stopping or self.dispatch_server is not None: return
            # An install that failed is remembered; a retry looks again (a slow login shell, Node.js installed since).
            if retry: self.dispatch_note = self.dispatch_error = None
            self.install_dispatch()
        if not self.dispatch_server: return
        if hasattr(self, "agent_env") and isinstance(self.agent_env, dict):
            server_env = self.dispatch_server["env"]
            for key in ("AGENTRIX_BOOTSTRAP", "AGENTRIX_REMOTE_ROLE_TOOLS", "AGENTRIX_SSH_HANDOFF_FILE", "AGENTRIX_STANDALONE_TEAM_ROOT"):
                if key in server_env: self.agent_env[key] = server_env[key]
        self.start_dispatch_replay()

    def inside_root(self, folder):
        if not self.root or not folder: return False
        try: return os.path.commonpath([folder, self.root]) == self.root
        except ValueError: return False

    def resolve_project_cwd(self, cwd):
        if not isinstance(cwd, str) or not cwd or len(cwd) > 4096 or not os.path.isabs(cwd) or "\0" in cwd:
            raise ValueError("Invalid role run.")
        folder = os.path.realpath(cwd)
        if not self.inside_root(folder) or not os.path.isdir(folder): raise ValueError("Invalid role run.")
        return folder

    def standalone_team_dir(self, scope=None, create=False):
        """Private standalone team directory for non-Git remote folders, checked at each level (uid, 0700, O_NOFOLLOW)."""
        target_scope = scope or self.root
        if not target_scope: return None
        root_scope = os.path.realpath(target_scope)
        uid = os.getuid() if hasattr(os, "getuid") else 0
        key = hmac.new(b"agentrix-detached-directory", root_scope.encode("utf-8"), hashlib.sha256).hexdigest()
        current = os.path.realpath(tempfile.gettempdir())
        for name in ("agentrix-dispatch-%d" % uid, key):
            current = os.path.join(current, name)
            if create:
                try: os.mkdir(current, 0o700)
                except FileExistsError: pass
            if not verify_private_dir(current, exact_mode=True):
                if create: raise ValueError("Unsafe standalone team directory.")
                return None
        return current

    def _read_run_pair(self, run_id, receipts, board):
        def read(directory, format=None):
            if not directory or os.path.islink(directory): return None
            try:
                with open_regular(os.path.join(directory, run_id + ".json")) as file: text = file.read(RUN_FILE_LIMIT + 1)
                if len(text) > RUN_FILE_LIMIT: return False
                value = read_wire_envelope(text.decode("utf-8"), format, versions=(1, 2))["value"] if format else json.loads(text.decode("utf-8"))
                return value if isinstance(value, dict) and value.get("id") == run_id else False
            except FileNotFoundError: return None
            except (OSError, ValueError, UnicodeDecodeError, WireError): return False
        return read(receipts, "agentrix.detached-run"), read(board)

    def read_dispatch_run_files(self, run_id, folder):
        common = self.git_common(folder)
        if common:
            receipt, entry = self._read_run_pair(run_id, os.path.join(common, "agentrix", "detached"), os.path.join(common, "agentrix", "board"))
            if receipt is None and entry is None:
                try: standalone = self.standalone_team_dir(create=False)
                except ValueError: standalone = None
                if standalone:
                    return self._read_run_pair(run_id, os.path.join(standalone, "detached"), os.path.join(standalone, "board"))
            return receipt, entry
        try: standalone = self.standalone_team_dir(create=False)
        except ValueError: return False, False
        if standalone:
            receipt, entry = self._read_run_pair(run_id, os.path.join(standalone, "detached"), os.path.join(standalone, "board"))
            if receipt is not None or entry is not None: return receipt, entry
        if self.root and os.path.realpath(folder) != self.root:
            try: legacy = self.standalone_team_dir(scope=folder, create=False)
            except ValueError: return False, False
            if legacy:
                return self._read_run_pair(run_id, os.path.join(legacy, "detached"), os.path.join(legacy, "board"))
        return None, None

    def dispatch_stop(self, run_id, cwd):
        """The owner's stop for one role run, as the lead's stop_role asks it: the server's helper queues the stop in the run's
        inbox, and the role's worker ends its whole tree and records the run stopped by the owner. Its end reaches the desktop as
        any end does."""
        server = self.dispatch_server
        if not isinstance(run_id, str) or not DISPATCH_ID.fullmatch(run_id): raise ValueError("Invalid role run.")
        folder = self.resolve_project_cwd(cwd)
        if not server or self.stopping: return {"status": "rejected", "reason": "worker_unavailable"}
        env = dict(getattr(self, "agent_env", {}), **server["env"])
        if self.root: env.setdefault("AGENTRIX_STANDALONE_TEAM_ROOT", self.root)
        child = subprocess.Popen([server["command"], server["args"][0], "stop", run_id, "--events", "jsonl", "--reason", "owner", "--cwd", folder],
            env=env, cwd=folder, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=os.name == "posix")
        try: stdout, _ = child.communicate(timeout=12)
        except subprocess.TimeoutExpired:
            end_child(child)
            return {"status": "unknown"}
        codes = set()
        for line in stdout.decode("utf-8", "replace").splitlines()[-64:]:
            try: event = json.loads(line)
            except ValueError: continue
            if isinstance(event, dict) and event.get("id") == run_id: codes.add(event.get("code") or event.get("type"))
        if child.returncode: return {"status": "rejected", "reason": "stop_failed"}
        # A run that had already ended, or whose inbox had closed, was not stopped by this request.
        return {"status": "queued"} if "stop_queued" in codes else {"status": "rejected", "reason": "worker_ended_before_read"}

    def dispatch_run(self, run_id, cwd):
        """What this computer knows of one role run whose end has not reached the desktop: whether its helper still runs and
        what its receipt settled. The desktop's own check reads the same files (agent-calls.cjs readModels, run-liveness.cjs):
        the team's board and receipts in Git's common folder, or the private standalone folder outside Git
        (session-files.cjs standaloneReceiptDirectory). alive is None when nothing here names the run."""
        if not isinstance(run_id, str) or not DISPATCH_ID.fullmatch(run_id): raise ValueError("Invalid role run.")
        folder = self.resolve_project_cwd(cwd)
        receipt, entry = self.read_dispatch_run_files(run_id, folder)
        if receipt is False or entry is False: return {"alive": None, "receipt": None}
        # A registered helper answers for itself; before it registers (or outside Git) the receipt names it.
        pid = entry.get("pid") if entry else receipt.get("helperPid") if receipt else None
        alive = process_alive(pid) if pid is not None else None
        kept = {key: receipt[key] for key in ("settled", "startFailed", "ended", "endedAt") if receipt and key in receipt}
        if receipt:
            if type(receipt.get("executionExited")) is bool: kept["executionExited"] = receipt["executionExited"]
            started = receipt.get("started")
            session = started.get("session") if isinstance(started, dict) else None
            if isinstance(session, str) and 0 < len(session) <= 160 and not CONTROL_CHAR.search(session):
                kept["startedSession"] = session
            if receipt.get("settled") is True or receipt.get("ended"): self.forget_launched_run(run_id)
        return {"alive": alive, "receipt": kept or None}

    def session_mode(self):
        if not self.temp: return "native"
        try:
            with open_regular(os.path.join(self.temp, "dispatch.json.mode.env")) as source:
                return read_key_value(source.read(KEY_VALUE_LIMIT).decode("utf-8"), "agentrix.session-mode").get("mode", "native")
        except (OSError, ValueError, UnicodeDecodeError): pass
        try:
            with open_regular(os.path.join(self.temp, "dispatch.json.mode")) as source:
                return source.read(64).decode("utf-8").strip()
        except (OSError, UnicodeDecodeError): return "native"

    def read_seats_map(self):
        if not self.temp: return None
        try:
            with open_regular(os.path.join(self.temp, "dispatch.json.seats")) as source:
                raw = source.read(SEAT_MAP_LIMIT + 1024 + 1)
            if len(raw) > SEAT_MAP_LIMIT + 1024: return None
            seats = read_wire_envelope(raw.decode("utf-8"), "agentrix.seat-map", versions=(1,))["value"].get("seats")
            return seats if isinstance(seats, dict) else None
        except (OSError, ValueError, UnicodeDecodeError, WireError): return None

    def _collect_board_writers(self, boards, is_git):
        writers, seen = [], set()
        for board in boards:
            try:
                if os.path.islink(board) or not os.path.isdir(board): continue
                if os.name == "posix":
                    with dispatch_directory(board) as folder_fd:
                        if hasattr(os, "getuid") and os.fstat(folder_fd).st_uid != os.getuid(): continue
                        names = sorted(name for name in os.listdir(folder_fd) if name.endswith(".json"))
                else:
                    names = sorted(name for name in os.listdir(board) if name.endswith(".json"))
            except OSError: continue
            for name in names:
                if len(writers) >= DISPATCH_WRITERS_LIMIT: return writers
                stem = name[:-5]
                if stem in seen or not DISPATCH_ID.fullmatch(stem): continue
                try:
                    with open_regular(os.path.join(board, name)) as source: raw = source.read(256 * 1024 + 1)
                    if len(raw) > 256 * 1024: continue
                    entry = json.loads(raw.decode("utf-8"))
                    if not isinstance(entry, dict): continue
                    if "format" in entry: entry = read_wire_envelope(entry, "agentrix.board", versions=(1,), legacy=False)["value"]
                except (OSError, ValueError, UnicodeDecodeError, WireError): continue
                pid = entry.get("pid")
                if entry.get("id") != stem or type(pid) is not int or pid <= 0 or process_alive(pid) is False: continue
                read_only = entry.get("readOnly")
                if read_only is True or (read_only is None and entry.get("role") in ("调查", "审查")): continue
                if read_only is not None and type(read_only) is not bool: continue
                item = writer_summary(stem, entry.get("seat"), entry.get("title"))
                if len(json.dumps({"git": is_git, "writers": writers + [item]}, ensure_ascii=True)) > DISPATCH_WRITERS_REPLY_BYTES:
                    return writers
                seen.add(stem)
                writers.append(item)
        return writers

    def dispatch_writers(self, cwd, frame_bytes=None):
        """Live writable roles registered on the Git and/or standalone team board for `cwd`."""
        size = frame_bytes if frame_bytes is not None else (len(json.dumps({"cwd": cwd}, ensure_ascii=False).encode("utf-8")) if isinstance(cwd, str) else 0)
        if size > DISPATCH_WRITERS_BYTES: raise ValueError("Dispatch writers request exceeds 8 KiB limit.")
        if self.stopping: raise ValueError("Remote terminal is closed.")
        folder = self.resolve_project_cwd(cwd)
        common = self.git_common(folder)
        is_git, boards = bool(common), []
        if is_git:
            boards.append(os.path.join(common, "agentrix", "board"))
            try: standalone = self.standalone_team_dir(create=False)
            except ValueError: standalone = None
            if standalone: boards.append(os.path.join(standalone, "board"))
        else:
            standalone = self.standalone_team_dir(create=False)
            if standalone: boards.append(os.path.join(standalone, "board"))
        return {"git": is_git, "writers": self._collect_board_writers(boards, is_git)}

    def _resolve_room_images(self, image_ids):
        unavailable = ("image_unavailable", "图片附件已过期或不可用，请重新发送。")
        if not self.temp: return None, unavailable
        folder = os.path.join(self.temp, "room-images")
        try:
            if not verify_private_dir(folder, exact_mode=True): return None, unavailable
        except ValueError: return None, unavailable
        now = time.time()
        self._prune_room_images(folder, now)
        resolved, total_bytes = [], 0
        for image_id in image_ids:
            matches = [(os.path.join(folder, "%s.%s" % (image_id, ext)), ext) for ext in ROOM_IMAGE_MIMES
                       if os.path.lexists(os.path.join(folder, "%s.%s" % (image_id, ext)))]
            if len(matches) != 1: return None, unavailable
            path, ext = matches[0]
            try:
                with open_regular(path) as source:
                    info = os.fstat(source.fileno())
                    header = source.read(64)
            except (OSError, ValueError): return None, unavailable
            if os.name == "posix":
                uid = os.getuid() if hasattr(os, "getuid") else info.st_uid
                if info.st_uid != uid or stat.S_IMODE(info.st_mode) != 0o600: return None, unavailable
            if info.st_mtime < now - ROOM_IMAGE_TTL_SECONDS: return None, unavailable
            if info.st_size <= 0 or info.st_size > ROOM_IMAGE_TOTAL_BYTES:
                return None, ("image_too_large", "远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。")
            if image_type(header) != ROOM_IMAGE_MIMES[ext]:
                return None, ("invalid_image_type", "只支持发送 PNG、JPEG 或 WebP 格式的图片。")
            total_bytes += info.st_size
            if total_bytes > ROOM_IMAGE_TOTAL_BYTES:
                return None, ("image_too_large", "远程项目的图片附件合计不得超过 4 MB，请压缩或减少后再发。")
            resolved.append((path, ext, ROOM_IMAGE_MIMES[ext], info.st_size))
        return resolved, None

    def _stage_room_images(self, resolved, dest_dir):
        if not os.path.exists(dest_dir): os.mkdir(dest_dir, 0o700)
        if os.name == "posix": os.chmod(dest_dir, 0o700)
        staged = []
        for index, (src_path, ext, mime, size) in enumerate(resolved):
            dst_path = os.path.join(dest_dir, "%d.%s" % (index, ext))
            try:
                os.link(src_path, dst_path)
            except OSError as error:
                if error.errno not in (errno.EXDEV, errno.EPERM, errno.EOPNOTSUPP, errno.ENOTSUP, errno.EMLINK): raise
                with open_regular(src_path) as reader: data = reader.read(ROOM_IMAGE_TOTAL_BYTES + 1)
                if len(data) != size or image_type(data[:64]) != mime: raise ValueError("image_unavailable")
                flags = os.O_WRONLY | os.O_CREAT | os.O_EXCL | getattr(os, "O_BINARY", 0) | getattr(os, "O_NOFOLLOW", 0)
                fd = os.open(dst_path, flags, 0o600)
                try:
                    with os.fdopen(fd, "wb") as target: target.write(data); target.flush()
                except BaseException:
                    try: os.unlink(dst_path)
                    except OSError: pass
                    raise
            staged.append(dst_path)
        return staged

    def _prune_orphan_image_dirs(self, images_root, now):
        cutoff = now - ROOM_IMAGE_ORPHAN_SECONDS
        uid = os.getuid() if hasattr(os, "getuid") else None
        try:
            with os.scandir(images_root) as entries:
                for entry in entries:
                    try:
                        info = entry.stat(follow_symlinks=False)
                        if not stat.S_ISDIR(info.st_mode) or info.st_mtime >= cutoff: continue
                        if uid is not None and info.st_uid != uid: continue
                        shutil.rmtree(entry.path, ignore_errors=True)
                    except OSError: pass
        except OSError: pass

    def _intervene_team_dir(self, folder, run_id):
        common = self.git_common(folder)
        if common:
            git_team = os.path.join(common, "agentrix")
            if os.path.isfile(os.path.join(git_team, "board", run_id + ".json")): return git_team
            try: standalone = self.standalone_team_dir(create=False)
            except ValueError: standalone = None
            if standalone and os.path.isfile(os.path.join(standalone, "board", run_id + ".json")): return standalone
            return git_team
        return self.standalone_team_dir(create=True)

    def _stage_intervene_images(self, folder, run_id, control_id, resolved):
        team_dir = self._intervene_team_dir(folder, run_id)
        images_root = os.path.join(team_dir, "room-images")
        private_directory(images_root)
        verify_private_dir(images_root, exact_mode=True)
        self._prune_orphan_image_dirs(images_root, time.time())
        control_dir = os.path.join(images_root, control_id)
        stage_dir = tempfile.mkdtemp(prefix=".stage-", dir=images_root)
        if os.name == "posix": os.chmod(stage_dir, 0o700)
        try:
            self._stage_room_images(resolved, stage_dir)
            try:
                os.rename(stage_dir, control_dir)
                expected = [os.path.join(control_dir, "%d.%s" % (i, ext)) for i, (_, ext, _, _) in enumerate(resolved)]
                return expected, control_dir, True
            except OSError:
                shutil.rmtree(stage_dir, ignore_errors=True)
                if not verify_private_dir(control_dir, exact_mode=True): raise ValueError("io_error")
                expected = [os.path.join(control_dir, "%d.%s" % (i, ext)) for i, (_, ext, _, _) in enumerate(resolved)]
                for filename in expected:
                    with open_regular(filename): pass
                return expected, control_dir, False
        except BaseException:
            shutil.rmtree(stage_dir, ignore_errors=True)
            raise

    def _validate_intervene_images(self, request, control_id):
        image_ids, broker_ref = request.get("imageIds"), request.get("brokerImageRef")
        if image_ids is not None and broker_ref is not None: return None, None, "invalid_images"
        if image_ids is not None:
            if not isinstance(image_ids, list) or not image_ids: return None, None, "invalid_images"
            if len(image_ids) > ROOM_IMAGE_LIMIT: return None, None, "too_many_images"
            if not all(isinstance(item, str) and DISPATCH_ID.fullmatch(item) for item in image_ids):
                return None, None, "invalid_images"
            resolved, err = self._resolve_room_images(image_ids)
            if err: return None, None, err[0]
            return resolved, None, None
        if broker_ref is not None:
            if not isinstance(broker_ref, str) or not DISPATCH_ID.fullmatch(broker_ref) or broker_ref != control_id:
                return None, None, "invalid_broker_image_ref"
            return None, broker_ref, None
        return None, None, None

    def _parse_intervene_output(self, stdout, returncode, run_id):
        status, reason, failed = None, "", ""
        for line in stdout.decode("utf-8", "replace").splitlines()[-64:]:
            try: event = json.loads(line)
            except ValueError: continue
            if not isinstance(event, dict) or event.get("id") not in (None, run_id): continue
            if event.get("status") in ("queued", "rejected", "unknown"):
                status = event["status"]
                reason = clean_diagnostic(event.get("reason") or event.get("message"), 300)
            elif event.get("type") == "dispatch.failed":
                failed = clean_diagnostic(event.get("message"), 300)
        if status == "rejected": return {"status": "rejected", "reason": reason or failed or "intervene_rejected"}
        if status == "queued" and returncode == 0: return {"status": "queued"}
        if status == "unknown": return {"status": "unknown", **({"reason": reason} if reason else {})}
        return {"status": "rejected", "reason": failed or reason or "intervene_failed"}

    def dispatch_intervene(self, request, frame_bytes=None):
        """Queue an owner room intervention into a running SSH role's inbox via `dispatch.cjs intervene`."""
        if not isinstance(request, dict): return {"status": "rejected", "reason": "invalid_request"}
        size = frame_bytes if frame_bytes is not None else len(json.dumps(request, ensure_ascii=False, default=str).encode("utf-8"))
        if size > DISPATCH_INTERVENE_BYTES: return {"status": "rejected", "reason": "request_too_large"}
        run_id, control_id, message_id = request.get("runId"), request.get("controlId"), request.get("messageId")
        cwd, text = request.get("cwd"), request.get("text")
        if not isinstance(run_id, str) or not DISPATCH_ID.fullmatch(run_id): return {"status": "rejected", "reason": "invalid_run_id"}
        if not isinstance(control_id, str) or not DISPATCH_ID.fullmatch(control_id): return {"status": "rejected", "reason": "invalid_control_id"}
        if not isinstance(message_id, str) or not DISPATCH_ID.fullmatch(message_id): return {"status": "rejected", "reason": "invalid_message_id"}
        if not valid_room_text(text, DISPATCH_INTERVENE_TEXT_CHARS): return {"status": "rejected", "reason": "invalid_text"}
        try: folder = self.resolve_project_cwd(cwd)
        except ValueError: return {"status": "rejected", "reason": "invalid_cwd"}
        with self.lock: server, stopping = self.dispatch_server, self.stopping
        if stopping or not server: return {"status": "rejected", "reason": "worker_unavailable"}
        resolved, broker_ref, img_err = self._validate_intervene_images(request, control_id)
        if img_err: return {"status": "rejected", "reason": img_err}
        argv = [server["command"], server["args"][0], "intervene", run_id, "--events", "jsonl",
                "--cwd", folder, "--control-id", control_id, "--message-id", message_id]
        stdin_bytes, staged_dir, created_dir = text.encode("utf-8"), None, False
        if resolved:
            try: staged_files, staged_dir, created_dir = self._stage_intervene_images(folder, run_id, control_id, resolved)
            except (OSError, ValueError): return {"status": "rejected", "reason": "io_error"}
            argv.append("--json-stdin")
            stdin_bytes = json.dumps({"text": text, "imageFiles": staged_files}, ensure_ascii=False).encode("utf-8")
        elif broker_ref:
            argv.append("--json-stdin")
            stdin_bytes = json.dumps({"text": text, "brokerImageRef": broker_ref}, ensure_ascii=False).encode("utf-8")
        env = dict(getattr(self, "agent_env", {}), **server["env"])
        if self.root: env.setdefault("AGENTRIX_STANDALONE_TEAM_ROOT", self.root)
        try:
            child = subprocess.Popen(argv, env=env, cwd=folder, stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                stderr=subprocess.DEVNULL, start_new_session=os.name == "posix")
        except OSError:
            if created_dir and staged_dir: shutil.rmtree(staged_dir, ignore_errors=True)
            return {"status": "rejected", "reason": "worker_unavailable"}
        try: stdout, _ = child.communicate(input=stdin_bytes, timeout=DISPATCH_INTERVENE_TIMEOUT)
        except subprocess.TimeoutExpired:
            if os.name == "posix": end_tree(child.pid)
            else: child.kill()
            child.communicate()
            return {"status": "unknown", "reason": "timeout"}
        result = self._parse_intervene_output(stdout, child.returncode, run_id)
        if result["status"] == "rejected" and created_dir and staged_dir:
            shutil.rmtree(staged_dir, ignore_errors=True)
        return result

    def _resolve_launch_cwd(self, cwd, resume):
        target = self.coding_root if cwd is None else cwd
        if not isinstance(target, str) or not target or len(target) > 4096 or "\0" in target or not os.path.isabs(target):
            return None, {"status": "failed", "code": "invalid_cwd", "reason": "Invalid working directory."}
        resolved = real_target(target)
        if not resolved or not self.inside_root(resolved):
            return None, {"status": "failed", "code": "invalid_cwd", "reason": "Working directory is outside the project root."}
        if not os.path.isdir(resolved):
            if resume: return None, {"status": "resume_unavailable", "reason": "Previous working directory no longer exists."}
            return None, {"status": "failed", "code": "invalid_cwd", "reason": "Working directory does not exist."}
        return resolved, None

    def _validate_launch_images(self, request, agent, run_id):
        fail = lambda code, reason: (None, {"status": "failed", "code": code, "reason": reason})
        image_ids, broker_ref = request.get("imageIds"), request.get("brokerImageRef")
        if image_ids is not None and broker_ref is not None:
            return fail("invalid_request", "imageIds and brokerImageRef are mutually exclusive.")
        if image_ids is not None:
            if ROOM_IMAGE_FIELD.get(agent) != "imageIds": return fail("invalid_request", "imageIds is only allowed for codex or agy.")
            if not isinstance(image_ids, list) or not image_ids: return fail("invalid_request", "Invalid imageIds.")
            if len(image_ids) > ROOM_IMAGE_LIMIT: return fail("too_many_images", "远程项目的角色每次最多发送 4 张图片。")
            if not all(isinstance(item, str) and DISPATCH_ID.fullmatch(item) for item in image_ids):
                return fail("invalid_request", "Invalid imageIds.")
            return {"image_ids": list(image_ids), "broker_image_ref": None}, None
        if broker_ref is not None:
            if ROOM_IMAGE_FIELD.get(agent) != "brokerImageRef": return fail("invalid_request", "brokerImageRef is only allowed for claude.")
            if not isinstance(broker_ref, str) or not DISPATCH_ID.fullmatch(broker_ref) or broker_ref != run_id:
                return fail("invalid_request", "brokerImageRef must match runId.")
            return {"image_ids": None, "broker_image_ref": broker_ref}, None
        return {"image_ids": None, "broker_image_ref": None}, None

    def _validate_launch(self, request):
        fail = lambda code, reason: (None, {"status": "failed", "code": code, "reason": reason})
        if self.session_mode() != "conductor": return fail("conductor_required", "Conductor mode is off.")
        run_id, message_id, seat = request.get("runId"), request.get("messageId"), request.get("seat")
        agent, title, text, read_only = request.get("agent"), request.get("title"), request.get("text"), request.get("readOnly")
        resume, include_bg = request.get("resume"), request.get("includeBackground")
        if not isinstance(run_id, str) or not DISPATCH_ID.fullmatch(run_id): return fail("invalid_request", "Invalid runId.")
        if not isinstance(message_id, str) or not DISPATCH_ID.fullmatch(message_id): return fail("invalid_request", "Invalid messageId.")
        if not isinstance(seat, str) or not VALID_SEAT.fullmatch(seat): return fail("invalid_request", "Invalid seat.")
        base, _, specialty = seat.partition("#")[0].partition("/")
        if base == "orchestrator" or (base == "developer" and specialty == "orchestrator"):
            return fail("invalid_request", "Orchestrator seat cannot be launched as a role.")
        if agent not in DISPATCH_AGENTS: return fail("invalid_request", "Invalid agent.")
        if not isinstance(title, str) or not 1 <= len(title) <= 1024 or CONTROL_CHAR.search(title): return fail("invalid_request", "Invalid title.")
        if not isinstance(text, str) or len(text) > DISPATCH_LAUNCH_TEXT_CHARS or "\0" in text or len(text.encode("utf-8")) > DISPATCH_LAUNCH_TEXT_BYTES:
            return fail("invalid_request", "Invalid text.")
        if type(read_only) is not bool: return fail("invalid_request", "Invalid readOnly flag.")
        if resume is not None and (not isinstance(resume, str) or not RESUME_SESSION_ID.fullmatch(resume)):
            return fail("invalid_request", "Invalid resume session.")
        if include_bg is not None and type(include_bg) is not bool: return fail("invalid_request", "Invalid includeBackground flag.")
        images, img_error = self._validate_launch_images(request, agent, run_id)
        if img_error: return None, img_error
        chosen, choice = launch_seat_choice(seat, self.read_seats_map())
        if not choice: return fail("unknown_seat", "Seat is not enabled in the team.")
        if agent_of_model(choice.get("model")) != agent: return fail("agent_mismatch", "Agent does not match the seat model.")
        if not read_only and (seat_access(choice) != "all" or chosen == "reviewer"):
            return fail("read_only_required", "Seat only allows read-only room launches.")
        folder, cwd_error = self._resolve_launch_cwd(request.get("cwd"), resume)
        if cwd_error: return None, cwd_error
        return {"run_id": run_id, "message_id": message_id, "seat": seat, "agent": agent, "title": title, "text": text,
                "read_only": read_only, "folder": folder, "resume": resume, "include_background": include_bg is True,
                "image_ids": images["image_ids"], "broker_image_ref": images["broker_image_ref"]}, None

    def _launch_env(self, server, parsed, images_file=None):
        env = dict(getattr(self, "agent_env", {}), **server["env"])
        if self.root: env.setdefault("AGENTRIX_STANDALONE_TEAM_ROOT", self.root)
        env["AGENTRIX_ROOM_OWNER_MESSAGE_ID"] = parsed["message_id"]
        if images_file: env["AGENTRIX_ROOM_IMAGES_FILE"] = images_file
        else: env.pop("AGENTRIX_ROOM_IMAGES_FILE", None)
        if not parsed["include_background"]:
            env.pop("AGENTRIX_SSH_HANDOFF_FILE", None)
            return env
        try:
            handoff = self.handoff_path()
            with open_regular(handoff): pass
            env["AGENTRIX_SSH_HANDOFF_FILE"] = handoff
        except (OSError, ValueError, AttributeError): env.pop("AGENTRIX_SSH_HANDOFF_FILE", None)
        return env

    def _launch_argv(self, server, parsed, brief_path, out_path):
        agent, read_only = parsed["agent"], parsed["read_only"]
        argv = [server["command"], server["args"][0], agent, "--events", "jsonl", "--run-id", parsed["run_id"], "--detach",
                "--seat", parsed["seat"], "--role", "investigate" if read_only else "exec", "--title", parsed["title"]]
        argv.extend(ROLE_ACCESS_ARGS.get(agent, READ_ONLY_ARGS)(read_only))
        if not read_only: argv.extend(["--allow", "**", "--reserve-writer"])
        argv.extend(["--cwd", parsed["folder"], "--brief", brief_path, "--out", out_path])
        if parsed["resume"]: argv.extend(["--resume", parsed["resume"]])
        return argv

    def _parse_launch_output(self, stdout, returncode, run_id, resume):
        started, blocked, failure = None, None, None
        for line in stdout.decode("utf-8", "replace").splitlines()[-64:]:
            try: event = json.loads(line)
            except ValueError: continue
            if not isinstance(event, dict): continue
            kind = event.get("type")
            if kind in ("dispatch.started", "dispatch.detached") and event.get("id") == run_id: started = event
            elif kind == "dispatch.blocked" and event.get("id") in (None, run_id):
                info = event.get("blockedBy")
                if isinstance(info, dict) and isinstance(info.get("id"), str) and DISPATCH_ID.fullmatch(info["id"]):
                    blocked = writer_summary(info["id"], info.get("seat"), info.get("title"))
            elif kind in ("dispatch.start-failed", "dispatch.failed") and event.get("id") in (None, run_id): failure = event
        if started is not None and returncode == 0:
            pid = started.get("helperPid")
            if type(pid) is not int or pid <= 0: pid = started.get("pid")
            return {"status": "started", "runId": run_id}, pid if type(pid) is int and pid > 0 else None
        if blocked is not None: return {"status": "blocked", "blockedBy": blocked}, None
        code = failure.get("code") if isinstance(failure, dict) and isinstance(failure.get("code"), str) else None
        message = clean_diagnostic(failure.get("message") if isinstance(failure, dict) else "", 500)
        combined = "%s %s" % (code or "", message)
        if resume and RESUME_UNAVAILABLE_PATTERN.search(combined) and not TIMEOUT_PATTERN.search(combined):
            return {"status": "resume_unavailable", "reason": message or "Resume session is unavailable."}, None
        if code == "duplicate_run" or "eexist" in combined.lower() or "already exists" in message.lower():
            return {"status": "failed", "code": "duplicate_run", "reason": message or "Run ID already exists."}, None
        reply = {"status": "failed", "reason": message or "Failed to start role."}
        if code and re.fullmatch(r"[\w.-]{1,64}", code): reply["code"] = code
        return reply, None

    def dispatch_run_pid(self, run_id, folder):
        try: receipt, entry = self.read_dispatch_run_files(run_id, folder)
        except (OSError, ValueError): return None
        if isinstance(entry, dict) and type(entry.get("pid")) is int and entry["pid"] > 0: return entry["pid"]
        if isinstance(receipt, dict) and type(receipt.get("helperPid")) is int and receipt["helperPid"] > 0: return receipt["helperPid"]
        return None

    def _stop_launch_processes(self, child, run_id, folder):
        reaped = {child.pid}
        before_pid = self.dispatch_run_pid(run_id, folder)
        before_alive = bool(before_pid) and process_alive(before_pid) is True
        if os.name == "posix": end_tree(child.pid)
        else:
            try: child.kill()
            except OSError: pass
        if before_pid and before_alive and before_pid not in reaped:
            end_tree(before_pid)
            reaped.add(before_pid)
        child.communicate()
        after_pid = self.dispatch_run_pid(run_id, folder)
        if after_pid and after_pid not in reaped and process_alive(after_pid) is True:
            end_tree(after_pid)

    def _prepare_launch_dir(self, run_dir, brief_path, parsed, resolved_images):
        os.makedirs(os.path.join(self.temp, "room-runs"), mode=0o700, exist_ok=True)
        os.mkdir(run_dir, mode=0o700)
        descriptor = os.open(brief_path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as target: target.write(parsed["text"])
        manifest = None
        if resolved_images:
            staged = self._stage_room_images(resolved_images, os.path.join(run_dir, "images"))
            manifest = {"imageFiles": staged}
        elif parsed["broker_image_ref"]:
            manifest = {"brokerImageRef": parsed["broker_image_ref"]}
        if manifest is None: return None
        images_file = os.path.join(run_dir, "room-images.json")
        mfd = os.open(images_file, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600)
        with os.fdopen(mfd, "w", encoding="utf-8", newline="\n") as target:
            json.dump(manifest, target, ensure_ascii=False)
        return images_file

    def dispatch_launch(self, request, frame_bytes=None):
        """Start an idle SSH room role directly via `dispatch.cjs --run-id <uuid> --detach` and track its helper for cleanup."""
        if not isinstance(request, dict): return {"status": "failed", "code": "invalid_request", "reason": "Invalid request."}
        size = frame_bytes if frame_bytes is not None else len(json.dumps(request, ensure_ascii=False, default=str).encode("utf-8"))
        if size > DISPATCH_LAUNCH_BYTES: return {"status": "failed", "code": "invalid_request", "reason": "Request exceeds 64 KiB limit."}
        with self.lock: server, stopping = self.dispatch_server, self.stopping
        if stopping or not server: return {"status": "failed", "code": "worker_unavailable", "reason": "Dispatch helper is unavailable on this server."}
        parsed, error = self._validate_launch(request)
        if error: return error
        self.prune_launched_runs()
        resolved_images = None
        if parsed["image_ids"]:
            resolved_images, img_error = self._resolve_room_images(parsed["image_ids"])
            if img_error: return {"status": "failed", "code": img_error[0], "reason": img_error[1]}
        run_id, folder = parsed["run_id"], parsed["folder"]
        run_dir = os.path.join(self.temp, "room-runs", run_id)
        brief_path, out_path = os.path.join(run_dir, "brief.md"), os.path.join(run_dir, "answer.md")
        with self.lock:
            if self.stopping: return {"status": "failed", "code": "worker_unavailable", "reason": "Remote terminal is closed."}
            if run_id in self.launched_runs or run_id in self.dispatch_launchers:
                return {"status": "failed", "code": "duplicate_run", "reason": "Run ID already exists."}
            self.launched_runs[run_id] = {"cwd": folder, "pid": None}
        try:
            images_file = self._prepare_launch_dir(run_dir, brief_path, parsed, resolved_images)
        except FileExistsError:
            with self.lock: self.launched_runs.pop(run_id, None)
            return {"status": "failed", "code": "duplicate_run", "reason": "Run ID already exists."}
        except (OSError, ValueError):
            with self.lock: self.launched_runs.pop(run_id, None)
            shutil.rmtree(run_dir, ignore_errors=True)
            return {"status": "failed", "code": "io_error", "reason": "Could not prepare remote role brief."}
        argv = self._launch_argv(server, parsed, brief_path, out_path)
        env = self._launch_env(server, parsed, images_file)
        try:
            child = subprocess.Popen(argv, env=env, cwd=folder, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=os.name == "posix")
        except OSError:
            with self.lock: self.launched_runs.pop(run_id, None)
            shutil.rmtree(run_dir, ignore_errors=True)
            return {"status": "failed", "code": "spawn_failed", "reason": "Could not run remote dispatch helper."}
        with self.lock:
            if self.stopping:
                self.launched_runs.pop(run_id, None)
                stopped = True
            else:
                self.dispatch_launchers[run_id] = child
                stopped = False
        if stopped:
            self._stop_launch_processes(child, run_id, folder)
            shutil.rmtree(run_dir, ignore_errors=True)
            return {"status": "failed", "code": "worker_unavailable", "reason": "Remote terminal is closed."}
        try:
            stdout, _ = child.communicate(timeout=DISPATCH_LAUNCH_TIMEOUT)
            reply, event_pid = self._parse_launch_output(stdout, child.returncode, run_id, parsed["resume"])
        except subprocess.TimeoutExpired:
            self._stop_launch_processes(child, run_id, folder)
            reply, event_pid = {"status": "failed", "code": "timeout", "reason": "Timed out waiting for role to start."}, None
        finally:
            with self.lock: self.dispatch_launchers.pop(run_id, None)
        if reply["status"] != "started":
            with self.lock: self.launched_runs.pop(run_id, None)
            shutil.rmtree(run_dir, ignore_errors=True)
            return reply
        pid = self.dispatch_run_pid(run_id, folder) or event_pid
        with self.lock:
            if self.stopping:
                self.launched_runs.pop(run_id, None)
                stopped = True
            else:
                self.launched_runs[run_id] = {"cwd": folder, "pid": pid}
        if stopped:
            if pid: hang_up([pid], CHANNEL_HANGUP_SECONDS); end_tree(pid)
            return {"status": "failed", "code": "worker_unavailable", "reason": "Remote terminal is closed."}
        return reply

    def launched_receipt(self, run_id, folder):
        """The run's receipt and board entry, or (None, None) when they cannot be read."""
        if not folder: return None, None
        try: return self.read_dispatch_run_files(run_id, folder)
        except (OSError, ValueError): return None, None

    def forget_launched_run(self, run_id):
        """Drops a settled run this channel launched, with its brief and answer folder."""
        with self.lock:
            if run_id in self.dispatch_launchers or self.launched_runs.pop(run_id, None) is None: return
        if self.temp and DISPATCH_ID.fullmatch(run_id): shutil.rmtree(os.path.join(self.temp, "room-runs", run_id), ignore_errors=True)

    def prune_launched_runs(self):
        """Forgets the runs this channel launched whose receipt has settled, so neither the record nor its folder lasts as long
        as the channel."""
        with self.lock: launched = [(run_id, entry) for run_id, entry in self.launched_runs.items() if run_id not in self.dispatch_launchers]
        for run_id, entry in launched:
            receipt, _ = self.launched_receipt(run_id, entry.get("cwd"))
            if isinstance(receipt, dict) and (receipt.get("settled") is True or receipt.get("ended")): self.forget_launched_run(run_id)

    def live_launched_pids(self, launched):
        """The helpers of launched runs whose receipt is there and unsettled, or, without a readable receipt, whose board entry
        names a live helper. With neither, the run leaves no pid: a pid kept from the launch may by now name an unrelated process."""
        pids = []
        for run_id, entry in launched:
            receipt, board = self.launched_receipt(run_id, entry.get("cwd"))
            board_pid = board.get("pid") if isinstance(board, dict) and type(board.get("pid")) is int and board["pid"] > 0 else None
            if not isinstance(receipt, dict):
                if board_pid and process_alive(board_pid): pids.append(board_pid)
                continue
            if receipt.get("settled") is True or receipt.get("ended"): continue
            pid = entry.get("pid")
            if board_pid: pid = board_pid
            elif type(receipt.get("helperPid")) is int and receipt["helperPid"] > 0: pid = receipt["helperPid"]
            if type(pid) is int and pid > 0: pids.append(pid)
        return pids

    def git_common(self, folder):
        """Git's common folder for a folder in the project, as the role helper's projectTeam finds it; None outside Git."""
        cache = self.__dict__.setdefault("_git_common", {})
        if folder in cache: return cache[folder]
        env = {key: val for key, val in os.environ.items() if not key.upper().startswith("GIT_")}
        try:
            found = subprocess.run(["git", "rev-parse", "--git-common-dir"], cwd=folder, env=env, stdin=subprocess.DEVNULL,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=5)
        except (OSError, subprocess.TimeoutExpired): return None
        common = os.path.realpath(os.path.join(folder, found.stdout.decode("utf-8", "replace").strip())) if found.returncode == 0 else None
        if common and len(cache) < 64: cache[folder] = common
        return common

    def agy_transcript(self, session_id):
        """The tail of an Antigravity conversation's transcript in agy's own data folder on this server, read as a local view reads
        it from its profile (agy-acp/index.cjs readReplayTranscript), for the times of the messages a resumed view replays."""
        if not isinstance(session_id, str) or not DISPATCH_ID.fullmatch(session_id): raise ValueError("Invalid Antigravity conversation.")
        brain = os.path.join(self.agent_env.get("HOME") or os.path.expanduser("~"), ".gemini", "antigravity-cli", "brain", session_id)
        try: found = os.lstat(brain)
        except OSError: return None
        if not stat.S_ISDIR(found.st_mode): return None
        for name in ("transcript.jsonl", "transcript_full.jsonl"):
            file = os.path.join(brain, ".system_generated", "logs", name)
            try: info = os.lstat(file)
            except OSError: continue
            if not stat.S_ISREG(info.st_mode): continue
            found, start = info, max(0, info.st_size - AGY_TRANSCRIPT_TAIL)
            if not info.st_size: continue
            with open(file, "rb") as handle:
                handle.seek(start)
                data = handle.read(AGY_TRANSCRIPT_TAIL)
            return {"data": base64.b64encode(data).decode("ascii"), "tail": start > 0, "mtimeMs": info.st_mtime * 1000,
                    "birthtimeMs": getattr(info, "st_birthtime", 0) * 1000 or None}
        return {"mtimeMs": found.st_mtime * 1000, "birthtimeMs": getattr(found, "st_birthtime", 0) * 1000 or None}

    def agy_usage(self):
        # A plain shell opens without the role helper, which carries the reader. Before its environment exists there is nowhere for it.
        if getattr(self, "agent_env", None) is not None: self.ensure_dispatch(retry=True)
        server = self.dispatch_server
        if not server or self.stopping: return None
        module = os.path.join(os.path.dirname(server["args"][0]), "electron", "features", "agy-acp", "usage-reader.cjs")
        if not os.path.isfile(module): return None
        # Keep the whole tool reply on the remote host. This script emits only validated numeric windows, or the code of why
        # there are none. The whole read ends within AGY_USAGE_SECONDS, inside this op's 12 s wait and the desktop's 16 s request.
        script = """const { readUsage } = require(process.argv[1]); const abort = new AbortController();
            process.once('SIGTERM', () => abort.abort());
            const deadline = setTimeout(() => abort.abort(), Number(process.argv[2]) * 1000);
            readUsage({ signal: abort.signal, timeoutMs: Number(process.argv[2]) * 1000 }).finally(() => clearTimeout(deadline))
              .then(({ limits, code }) => process.stdout.write(JSON.stringify(limits.length ? limits : { reason: code || 'unread' })),
                () => process.exitCode = 1);"""
        child = subprocess.Popen([server["command"], "-e", script, module, str(AGY_USAGE_SECONDS)], env=dict(self.agent_env, PATH=server["env"]["PATH"]),
            cwd=self.coding_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=os.name == "posix")
        try:
            stdout, _ = child.communicate(timeout=12)
            return json.loads(stdout.decode("utf-8")) if not child.returncode and not self.stopping and len(stdout) <= 16384 else None
        except subprocess.TimeoutExpired:
            child.terminate()
            try: child.communicate(timeout=3)
            except subprocess.TimeoutExpired: end_child(child)
            return None
        except (ValueError, UnicodeError):
            return None

    def agent_environment(self, reading_note, native=False):
        self.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.write_claude_lead(self.claude_lead)
        lead = self.claude_lead or {}
        seat_map = lead.get("launchSeatsMap", lead.get("seatsMap"))
        encoded_map = encode_seat_map(seat_map)
        encoded = encoded_map if len(encoded_map.encode("utf-8")) <= SEAT_MAP_LIMIT else encode_seat_map(None)
        self.launch_seats = encoded
        self.write_routing_file("dispatch.json.launch-seats", encoded)
        self.guide_state_dir = os.path.join(os.path.expanduser("~"), ".local", "state", "agentrix", "ssh-routing")
        if reading_note or lead.get("conductor"): self.install_dispatch()
        reading_note = self.startup_note(reading_note, native=native, guide=self.guide)
        if native and lead.get("conductor") and self.dispatch_error and self.dispatch_error not in reading_note:
            reading_note = (reading_note + " " + self.dispatch_error).strip()
        if os.path.lexists(self.guide_state_dir): prune_guide_state(self.guide_state_dir)
        self.write_routing_file(LAUNCH_NOTE_FILE, reading_note)
        notify_file = os.path.join(self.temp, "notify.py")
        rc_file = os.path.join(self.temp, "bashrc")
        for filename, content in ((notify_file, NOTIFY_SOURCE), (rc_file, BASH_SOURCE)):
            with open(filename, "w", encoding="utf-8") as target: target.write(content)
            os.chmod(filename, 0o600)
        self.listener = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        self.socket_path = os.path.join(self.temp, "events.sock")
        self.listener.bind(self.socket_path)
        os.chmod(self.socket_path, 0o600)
        self.listener.listen(EVENT_CONNECTION_LIMIT)
        self.listener.settimeout(0.5)
        self.write_routing_file("event-token", self.token)
        env = dict(os.environ, TERM="xterm-256color", COLORTERM="truecolor", AGENTRIX_ROOT=self.coding_root,
            AGENTRIX_PYTHON=sys.executable, AGENTRIX_NOTIFY_FILE=notify_file, AGENTRIX_SOCKET=self.socket_path)
        env.pop("AGENTRIX_TOKEN", None)
        env["AGENTRIX_EVENT_TOKEN_FILE"] = os.path.join(self.temp, "event-token")
        env["AGENTRIX_SEATS"] = encoded if native else "null"
        if self.dispatch_server:
            server_env = self.dispatch_server["env"]
            for key in ("AGENTRIX_BOOTSTRAP", "AGENTRIX_REMOTE_ROLE_TOOLS", "AGENTRIX_SSH_HANDOFF_FILE", "AGENTRIX_STANDALONE_TEAM_ROOT"):
                if key in server_env: env[key] = server_env[key]
        # The note names where this terminal's handoff of earlier work is written on this computer (write_handoff).
        if reading_note: env["AGENTRIX_READING_NOTE"] = reading_note
        env["AGENTRIX_READING_NOTE_FILE"] = os.path.join(self.temp, LAUNCH_NOTE_FILE)
        for key in ("NO_COLOR", "NODE_DISABLE_COLORS"): env.pop(key, None)
        if env.get("FORCE_COLOR") == "0": env.pop("FORCE_COLOR", None)
        self.agent_env, self.agent_context = env, reading_note
        threading.Thread(target=self.events_loop, daemon=True).start()
        if self.dispatch_server or (native and self.guide_leases):
            self.start_dispatch_replay()
        return env, rc_file

    def dispatch_outbox(self):
        return os.path.join(self.temp, "dispatch-outbox", "dispatch.json")

    def ack_dispatch(self, ack):
        if not self.dispatch_server or not dispatch_ack_valid(ack, self.project_id, self.token): return
        try:
            with self.dispatch_ack_lock, dispatch_directory(self.dispatch_outbox()) as outbox, dispatch_directory(ack["id"], outbox) as folder:
                if not self.stopping: write_dispatch_ack(folder, ack, self.token)
        except (OSError, ValueError): pass

    def replay_dispatch(self):
        try:
            with dispatch_directory(self.dispatch_outbox()) as outbox:
                for identity in os.listdir(outbox):
                    if self.stopping: return
                    if not DISPATCH_ID.fullmatch(identity): continue
                    try:
                        with dispatch_directory(identity, outbox) as folder: self.replay_dispatch_run(identity, folder)
                    except OSError: pass
        except OSError: pass

    def replay_dispatch_run(self, identity, folder):
        for seq in dispatch_sequences(folder):
            if self.stopping: return
            try: frame = read_dispatch_frame("%d.json" % seq, folder)
            except (OSError, ValueError): continue
            if not isinstance(frame, dict) or frame.get("projectId") != self.project_id or frame.get("version") != 1: continue
            if frame.get("id") != identity or frame.get("seq") != seq or not is_dispatch_event_type(frame.get("type")): continue
            with self.sequence_lock:
                self.sequence += 1
                frame.update(sessionKey=self.token, sequence=self.sequence)
                self.emit({"type": "event", "event": frame})

    def dispatch_replay_loop(self):
        while not self.dispatch_halt.wait(60):
            self.refresh_reference_leases()
            if self.dispatch_server: self.replay_dispatch()

    def write_claude_lead(self, lead):
        text, lead_env = "", None
        if lead is not None and not isinstance(lead, dict): raise ValueError("Invalid Claude lead seat.")
        seat_map = lead.get("seatsMap") if lead is not None else None
        if seat_map is not None and not isinstance(seat_map, dict): raise ValueError("Invalid routing seat snapshot.")
        encoded = json.dumps(seat_map, separators=(",", ":"))
        wrapped = encode_seat_map(seat_map)
        if len(wrapped.encode("utf-8")) > SEAT_MAP_LIMIT: raise ValueError("Routing seat snapshot too large.")
        conductor = lead.get("conductor") if lead is not None else None
        if conductor is not None and type(conductor) is not bool: raise ValueError("Invalid conductor mode.")
        if lead is not None and set(lead) - {"seatsMap", "launchSeatsMap", "conductor"}:
            model, effort, fast = lead.get("model"), lead.get("effort"), lead.get("fast", False)
            ultracode = lead.get("ultracode", False)
            model_pattern = r"[A-Za-z0-9][A-Za-z0-9_.:@+/\[\]-]{0,159}"
            if (not isinstance(model, str) or not re.fullmatch(model_pattern, model)
                    or not isinstance(effort, str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", effort)
                    or type(fast) is not bool or type(ultracode) is not bool):
                raise ValueError("Invalid Claude lead seat.")
            fast_flag = "1" if fast else "0"
            text = "\n".join([model, effort, fast_flag, encoded] + (["ultracode"] if ultracode else []) + [""])
            lead_env = write_shell_fields("agentrix.lead-seat", model=model, effort=effort, fast=fast_flag,
                                         ultracode="1" if ultracode else "0", seats=encoded)
        self.write_routing_file("dispatch.json.lead", text)
        if lead_env is None:
            try: os.unlink(os.path.join(self.temp, "dispatch.json.lead.env"))
            except FileNotFoundError: pass
        else:
            self.write_routing_file("dispatch.json.lead.env", lead_env)
        self.write_routing_file("dispatch.json.seats", wrapped)
        if conductor is not None or self.claude_lead is None:
            mode = "conductor" if conductor else "native"
            self.write_routing_file("dispatch.json.mode", mode)
            self.write_routing_file("dispatch.json.mode.env", write_shell_fields("agentrix.session-mode", mode=mode))
        self.claude_lead = lead

    def write_routing_file(self, name, text):
        filename = os.path.join(self.temp, name)
        descriptor, temporary = tempfile.mkstemp(prefix=".claude-lead-", dir=self.temp)
        try:
            with os.fdopen(descriptor, "w", encoding="utf-8", newline="\n") as target: target.write(text)
            os.replace(temporary, filename)
        finally:
            if os.path.exists(temporary): os.unlink(temporary)

    def start_terminal(self, cols, rows, reading_note=""):
        with self.lock:
            if not self.stopping: self.spawn_terminal(cols, rows, reading_note)

    def spawn_terminal(self, cols, rows, reading_note):
        if os.name != "posix": raise ValueError("SSH 远端目前需要 Linux、Python 3 和 Bash。")
        import pty
        bash = shutil.which("bash")
        if not bash: raise ValueError("远端没有找到 Bash。")
        env, rc_file = self.agent_environment(reading_note)
        child, master = pty.fork()
        if child == 0:
            os.chdir(self.coding_root)
            os.execve(bash, [bash, "--noprofile", "--rcfile", rc_file, "-i"], env)
        self.child, self.master = child, master
        self.resize(cols, rows)
        threading.Thread(target=self.terminal_loop, daemon=True).start()

    def events_loop(self):
        slots = threading.BoundedSemaphore(EVENT_CONNECTION_LIMIT)
        while not self.stopping:
            try: client, _ = self.listener.accept()
            except socket.timeout: continue
            except OSError: break
            if not slots.acquire(blocking=False):
                client.close()
                continue
            threading.Thread(target=self.handle_event_connection, args=(client, slots), daemon=True).start()

    def handle_event_connection(self, client, slots):
        try:
            with client:
                client.settimeout(2)
                data = b""
                try:
                    while len(data) <= 65536 and b"\n" not in data:
                        chunk = client.recv(4096)
                        if not chunk: break
                        data += chunk
                    if len(data) > 65536: return
                    event = json.loads(data)
                    if not isinstance(event, dict): return
                    dispatch = is_dispatch_event_type(event.get("type"))
                    if dispatch:
                        if event.pop("sessionKey", None) != self.token or event.get("projectId") != self.project_id: return
                    else:
                        if event.pop("token", None) != self.token: return
                        read_wire_envelope(event, channel="shell")
                        # The owner shell reports its prompt and the typed `agentrix`, nothing else.
                        if event.get("type") not in ("shell-prompt", "open-view"): return
                    with self.sequence_lock:
                        codex_home = event.pop("codexHome", None)
                        if event.get("type") == "shell-prompt":
                            if isinstance(codex_home, str) and os.path.isabs(codex_home): self.codex_home = codex_home
                            if isinstance(event.get("cwd"), str) and os.path.isabs(event["cwd"]): self.coding_root = event["cwd"]
                        self.sequence += 1
                        event.update(projectId=self.project_id, sessionKey=self.token, sequence=self.sequence)
                        self.emit({"type": "event", "event": event})
                except (OSError, ValueError): pass
        finally:
            slots.release()

    def terminal_loop(self):
        import select
        # Keep a private descriptor so a close during select cannot redirect a read to another channel.
        with self.lock:
            if self.master is None: return
            master = os.dup(self.master)
        try:
            # macOS can wait for the last output to drain before the shell exits. Keep reading through
            # hangup, but never forward that output to the closed channel.
            while self.master is not None:
                self.refresh_reference_leases()
                readable, _, _ = select.select([master], [], [], 0.5)
                if not readable: continue
                data = os.read(master, 32768)
                if not data: break
                if not self.stopping:
                    self.emit({"type": "data", "data": base64.b64encode(data).decode("ascii")})
        except (OSError, ValueError): pass
        finally: os.close(master)
        while not self.stopping and not self.reap_terminal(0):
            self.dispatch_halt.wait(0.05)
        status = self.terminal_status
        if not self.stopping and status is not None:
            code = os.WEXITSTATUS(status) if os.WIFEXITED(status) else 128 + os.WTERMSIG(status)
            self.emit({"type": "exit", "code": code})
        self.release_guide_leases()

    def resize(self, cols, rows):
        if type(cols) is not int or type(rows) is not int or not 2 <= cols <= 500 or not 1 <= rows <= 250: raise ValueError("无效的终端尺寸。")
        if self.master is not None:
            import fcntl
            import termios
            fcntl.ioctl(self.master, termios.TIOCSWINSZ, struct.pack("HHHH", rows, cols, 0, 0))

    def input(self, encoded):
        data = base64.b64decode(encoded, validate=True)
        if len(data) > 1024 * 1024: raise ValueError("终端输入过大。")
        if self.master is not None:
            while data and not self.stopping:
                written = os.write(self.master, data)
                data = data[written:]

    def reap_terminal(self, seconds, signal_on_timeout=None):
        """EOF and shutdown share the PID. Only signal a live child while still holding the lock from waitpid."""
        deadline = time.monotonic() + seconds
        while True:
            with self.lock:
                if not self.child: return True
                try: pid, status = os.waitpid(self.child, getattr(os, "WNOHANG", 1))
                except ChildProcessError:
                    self.child = None
                    return True
                except OSError: return False
                if pid:
                    self.child, self.terminal_status = None, status
                    return True
                remaining = deadline - time.monotonic()
                if remaining <= 0:
                    if signal_on_timeout is not None:
                        try: os.kill(self.child, signal_on_timeout)
                        except OSError: pass
                    return False
            time.sleep(min(remaining, 0.05))

    def end_terminal(self):
        """Let the shell decide which jobs to hang up. A disowned job can still share its process group."""
        if self.reap_terminal(0, signal.SIGHUP): return
        if self.reap_terminal(TERMINAL_HANGUP_SECONDS, signal.SIGKILL): return
        if self.reap_terminal(3): return
        # A shell stuck in the kernel can exit later. Keep its PID until the sole waiter has started.
        with self.lock:
            if not self.child: return
            child = self.child
            def collect():
                try: os.waitpid(child, 0)
                except ChildProcessError: pass
            threading.Thread(target=collect, daemon=True).start()
            self.child = None

    def stop(self):
        with self.lock:
            if self.stopping: return
            self.stopping = True
        try:
            self.dispatch_halt.set()
            # The channel went away: the trees are hung up first, so the roles they run record why they ended.
            with self.lock:
                leaders = [child.pid for processes in self.native_processes.values() for child in processes.values() if child.poll() is None]
                launchers = [child for child in self.dispatch_launchers.values() if child.poll() is None]
                launched = list(self.launched_runs.items())
                self.launched_runs.clear()
            launched_pids = self.live_launched_pids(launched)
            leaders = list(dict.fromkeys(pid for pid in leaders + [child.pid for child in launchers] + launched_pids if type(pid) is int and pid > 0))
            hang_up(leaders, CHANNEL_HANGUP_SECONDS)
            for agent, processes in self.native_processes.items():
                for process_id in list(processes): self.codex_close(process_id, agent)
            for child in launchers:
                if os.name == "posix": end_tree(child.pid)
                else:
                    try: child.kill()
                    except OSError: pass
                try: child.wait(timeout=3)
                except (OSError, subprocess.TimeoutExpired): pass
            for pid in launched_pids: end_tree(pid)
            for identity in list(self.uploads): self.cancel_upload(identity)
        finally:
            # Closing the master first can hang up the shell's whole group before the shell handles SIGHUP.
            try:
                if self.child: self.end_terminal()
            finally:
                with self.lock:
                    if self.master is not None:
                        try: os.close(self.master)
                        except OSError: pass
                        self.master = None
        if hasattr(self, "listener"): self.listener.close()
        if self.control_listener is not None: self.control_listener.close()
        for carried in list(self.controls.values()): carried.put(None)
        self.release_guide_leases()
        if self.dispatch_lease:
            try: os.unlink(self.dispatch_lease)
            except OSError: pass
        if self.temp and os.path.dirname(os.path.realpath(self.temp)) == os.path.realpath(tempfile.gettempdir()) and os.path.basename(self.temp).startswith("agentrix-"):
            shutil.rmtree(self.temp, ignore_errors=True)

class Channel:
    """One terminal of the host: a worker of its own (folder, shell, readers), whose messages carry the channel's name
    both ways, so every terminal opened on the host shares this process and its SSH connection
    (electron/remote-connection.cjs)."""
    def __init__(self, name, write):
        self.worker = Worker(lambda message: write(dict(message, channel=name)))
        self.requests = concurrent.futures.ThreadPoolExecutor(max_workers=8)
        self.dispatch_pool = concurrent.futures.ThreadPoolExecutor(max_workers=4)
        self.typing = concurrent.futures.ThreadPoolExecutor(max_workers=1)

    def open(self, config):
        worker = self.worker
        try:
            info = worker.initialize(config)
            # The shell starts before "ready", so the size and keys sent after it find the terminal there.
            if config.get("native") is True:
                with worker.lock:
                    if worker.stopping: return
                    worker.agent_environment(config.get("readingNote", ""), native=True)
            else: worker.start_terminal(config.get("cols", 90), config.get("rows", 24), config.get("readingNote", ""))
            info.update(cwd=worker.coding_root, context=getattr(worker, "agent_context", ""))
            requested = config.get("nativeAgent")
            if config.get("native") is True and isinstance(requested, str) and requested in NATIVE_PROCESS:
                info["nativeAgent"] = requested
            # Every lead of the view has its role tools, as a local lead does: they refuse while the mode file says native, so a
            # session opened in native mode can call roles once the owner switches it.
            if config.get("native") is True:
                server = worker.role_server(info.get("nativeAgent", "codex"))
                if server: info["roleServer"] = server
            worker.emit({"type": "ready", "info": info})
        except Exception as error:
            worker.emit({"type": "error", "error": str(error)[:1000]})
            self.close()

    def receive(self, message, wire_bytes=None):
        op, worker = message.get("op"), self.worker
        if op == "claude-lead":
            # Apply the complete seat before accepting later terminal input. The team's guide as it is now comes with a
            # save made while the session is open: the cards of roles added or redefined since ride in it, and the role
            # helper reads a card from any guide kept here.
            try:
                if message.get("guide") is not None: worker.install_guide(message["guide"])
                lead = message["claudeLead"]
                worker.write_claude_lead(lead)
                if isinstance(lead, dict) and lead.get("conductor") is True and worker.dispatch_server is None:
                    worker.ensure_dispatch()
                worker.emit({"type": "response", "id": message.get("id"), "ok": True, "value": True})
            except (KeyError, OSError, ValueError) as error:
                detail = str(error)
                msg = detail if "too large" in detail.lower() else "Could not update routing seats."
                worker.emit({"type": "response", "id": message.get("id"), "ok": False, "error": msg})
        elif op == "resize": worker.resize(message["cols"], message["rows"])
        elif op == "input": self.typing.submit(worker.input, message["data"])
        elif op == "dispatch-ack": self.requests.submit(worker.ack_dispatch, message.get("ack"))
        # Reserve the ID before queueing and let cancellation bypass even a full request pool.
        elif op == "copy-cancel": self.dispatch(message)
        elif op == "copy" and "copyId" in message:
            try: cancel_event = worker.register_copy(message["copyId"])
            except ValueError as error:
                worker.emit({"type": "response", "id": message.get("id"), "ok": False, "error": str(error)})
            else: self.requests.submit(self.dispatch, message, wire_bytes, cancel_event)
        # Each carried connection keeps its own order and writer (CarriedControl): queuing never waits for a helper.
        elif op in ("control-data", "control-close"): worker.carry_desktop(message)
        elif op in DISPATCH_POOL_OPS: self.dispatch_pool.submit(self.dispatch, message, wire_bytes)
        else: self.requests.submit(self.dispatch, message, wire_bytes)

    def dispatch(self, message, wire_bytes=None, cancel_event=None):
        worker, identity = self.worker, message.get("id")
        try:
            op = message["op"]
            if op == "codex-open": value = worker.codex_open(message.get("processId"))
            elif op == "codex-input": value = worker.codex_input(message.get("processId"), message.get("data"))
            elif op == "codex-eof": value = worker.codex_eof(message.get("processId"))
            elif op == "codex-close": value = worker.codex_close(message.get("processId"))
            elif op == "agy-open": value = worker.agy_open(message.get("processId"), message.get("purpose"), message.get("minimumVersion"))
            elif op == "agy-input": value = worker.codex_input(message.get("processId"), message.get("data"), "agy")
            elif op == "agy-eof": value = worker.codex_eof(message.get("processId"), "agy")
            elif op == "agy-close": value = worker.codex_close(message.get("processId"), "agy")
            elif op == "agy-usage": value = worker.agy_usage()
            elif op == "agy-transcript": value = worker.agy_transcript(message.get("sessionId"))
            elif op == "dispatch-stop": value = worker.dispatch_stop(message.get("runId"), message.get("cwd"))
            elif op == "dispatch-run": value = worker.dispatch_run(message.get("runId"), message.get("cwd"))
            elif op == "dispatch-launch": value = worker.dispatch_launch(message, wire_bytes)
            elif op == "dispatch-intervene": value = worker.dispatch_intervene(message, wire_bytes)
            elif op == "dispatch-writers": value = worker.dispatch_writers(message.get("cwd"), wire_bytes)
            elif op == "claude-check": value = worker.claude_check(message.get("minimumVersion"))
            elif op == "claude-open": value = worker.claude_open(message.get("processId"), message.get("args"), message.get("env"), message.get("cwd"),
                                                                 message.get("hidden"))
            elif op == "claude-input": value = worker.codex_input(message.get("processId"), message.get("data"), "claude")
            elif op == "claude-eof": value = worker.codex_eof(message.get("processId"), "claude")
            elif op == "claude-close": value = worker.codex_close(message.get("processId"), "claude")
            elif op == "shell-open": value = worker.shell_open(message.get("processId"), message.get("command"))
            elif op == "shell-close": value = worker.codex_close(message.get("processId"), "shell")
            elif op == "real-paths": value = worker.real_paths(message.get("paths"))
            elif op == "claude-history": value = worker.claude_history(message.get("cursor"))
            elif op == "claude-transcript": value = worker.claude_transcript(message.get("sessionId"), message.get("offset"))
            elif op == "network-probe": value = network_probe(os.environ)
            elif op == "directory": value = worker.directory(message.get("path", ""), message.get("offset", 0))
            elif op == "exists": value = worker.exists(message.get("path", ""), message.get("names"))
            elif op == "git": value = worker.git(message.get("action"), message.get("value"))
            elif op in ("stat", "read"):
                revision = message.get("revision")
                try:
                    if op == "stat": value = worker.metadata(message["path"], revision)
                    else: value = worker.read(message["path"], message["offset"], message["length"], revision)
                except (FileNotFoundError, NotADirectoryError, IsADirectoryError, NotRegularFile):
                    if revision is not None: raise ValueError(DOWNLOAD_CHANGED)
                    raise
            elif op == "document": value = worker.document(message.get("path"), message.get("length", 8192), message.get("offset", 0))
            elif op == "generated-image": value = worker.generated_image(message.get("path"), message.get("offset"), message.get("length"))
            elif op == "generated-copy": value = worker.generated_copy(message.get("path"), message.get("write") is True)
            elif op == "preview": value = worker.preview(message["path"], message.get("page", 0))
            elif op == "save-file":
                value = worker.save_file(message["path"], message.get("page", 0), message.get("revision"), message["data"], metadata_only=message.get("metadataOnly") is True)
            elif op == "edit-leftovers": value = worker.edit_leftovers(message["path"])
            elif op == "edit-leftover-drop": value = worker.drop_leftover(message["path"], message.get("revision"))
            elif op == "write-handoff": value = worker.write_handoff(message.get("text"))
            elif op == "create": value = worker.create(message.get("path", ""), message["name"], message["kind"], message.get("unique", False))
            elif op == "rename": value = worker.rename(message["path"], message["name"])
            elif op == "kept-below": value = worker.kept_below(message["path"], message.get("key"), message.get("names"))
            elif op == "remove": value = worker.remove(message["path"])
            elif op == "copy":
                value = worker.copy(message.get("sources"), message.get("directory"), message.get("conflict"), message.get("copyId", NO_COPY_ID), cancel_event)
            elif op == "copy-cancel": value = worker.cancel_copy(message.get("copyId"))
            elif op == "upload-start":
                value = worker.start_upload(message.get("directory", message.get("path", "")), message["name"], message["size"], message.get("overwrite", False))
            elif op == "replace-start": value = worker.start_replacement(message["path"], message["size"], message.get("revision"), message.get("mode"))
            elif op == "image-start": value = worker.start_image(message.get("extension"), message.get("size"))
            elif op == "file-start": value = worker.start_file(message.get("name"), message.get("size"))
            elif op == "room-image-start": value = worker.start_room_image(message.get("extension"), message.get("size"))
            elif op == "upload-chunk": value = worker.upload_chunk(message["transfer"], message["offset"], message["data"])
            elif op == "upload-finish": value = worker.finish_upload(message["transfer"])
            elif op == "upload-cancel": value = worker.cancel_upload(message["transfer"])
            else: raise ValueError("不支持的远程请求。")
            worker.emit({"type": "response", "id": identity, "ok": True, "value": value})
        except Exception as error:
            # The system's refusal by its number, which the desktop puts in words (fileRefusal in electron/project-files.cjs), without the full path here.
            detail = "[Errno %s] %s" % (error.errno, error.strerror) if isinstance(error, OSError) and error.strerror else str(error)
            worker.emit({"type": "response", "id": identity, "ok": False, "error": detail[:1000],
                **({"code": error.code} if getattr(error, "code", None) in
                   ("codex_cli_required", "agy_cli_required", "agy_cli_outdated", "agy_role_server_conflict", "claude_cli_required",
                    "claude_cli_outdated", "claude_transcript_missing") else {})})

    def close(self):
        self.worker.stop()
        self.dispatch_pool.shutdown(wait=False)
        self.requests.shutdown(wait=False)
        self.typing.shutdown(wait=False)

def serve(read_line, write, channels):
    """Runs the channels the lines read open ("open"), feed and close ("shutdown") until the input ends. A channel closes in a
    thread of its own: its hang-up waits seconds, and every other terminal's keys and requests go on meanwhile."""
    closing = []
    def close_later(channel):
        closer = threading.Thread(target=channel.close, daemon=True)
        closer.start()
        closing[:] = [thread for thread in closing if thread.is_alive()] + [closer]
    try:
        while True:
            line = read_line(MAX_OPEN_MESSAGE + 1)
            if not line: break
            # Open envelopes put channel first, allowing a bounded read to identify a failed channel.
            prefix = re.match(br'^\s*\{\s*"channel"\s*:\s*([0-9]{1,16})\s*[,}]', line)
            name = int(prefix.group(1)) if prefix else None
            try:
                if len(line) > MAX_OPEN_MESSAGE:
                    while line and not line.endswith(b"\n"): line = read_line(MAX_OPEN_MESSAGE + 1)
                    raise ValueError("远程请求过大。")
                message = json.loads(line)
                if not isinstance(message, dict): raise ValueError("Invalid remote message.")
                name, op = message.get("channel"), message.get("op")
                if type(name) is not int or name <= 0:
                    name = None
                    raise ValueError("Invalid remote channel.")
                if op != "open" and len(line) > MAX_MESSAGE: raise ValueError("远程请求过大。")
                channel = channels.get(name)
                if op == "open":
                    if channel is None:
                        channels[name] = channel = Channel(name, write)
                        # Its folder and Git are read in a thread of its own, so other terminals' keys go on meanwhile.
                        threading.Thread(target=channel.open, args=(message,), daemon=True).start()
                elif channel is None: continue
                elif op == "shutdown": close_later(channels.pop(name))
                else: channel.receive(message, len(line))
            except Exception as error:
                # Unidentifiable garbage is discarded. An unscoped error would disconnect every terminal on this host.
                if name is not None:
                    channel = channels.pop(name, None)
                    if channel: close_later(channel)
                    write({"type": "error", "channel": name, "error": str(error)[:1000]})
    finally:
        # The input ended: the process ends after this, so every channel's close is finished first.
        for channel in list(channels.values()): channel.close()
        for closer in closing: closer.join()

def main():
    output_lock = threading.Lock()
    def write(message):
        # One invalid or oversized line would end the shared SSH link. Check the encoded size, including base64.
        try: line = PREFIX + json.dumps(message, ensure_ascii=True, allow_nan=False, separators=(",", ":"))
        except (TypeError, ValueError, RecursionError): line = None
        if not line or len(line) > MAX_REPLY_MESSAGE:
            reply = {"type": "error", "channel": message["channel"], "error": "远程连接返回的数据过大。" if line else "远程连接返回了无效的数据。"}
            if message.get("type") == "response" and type(message.get("id")) is int:
                reply.update(type="response", id=message["id"], ok=False)
            line = PREFIX + json.dumps(reply)
        with output_lock:
            sys.stdout.write(line + "\n")
            sys.stdout.flush()
    channels = {}
    for event in (signal.SIGTERM, signal.SIGHUP): signal.signal(event, shutdown_handler(channels))
    serve(sys.stdin.buffer.readline, write, channels)

def shutdown_handler(channels):
    """The handler of SIGTERM and SIGHUP: it wakes a thread that stops every channel and ends the process. The handler runs on
    the main thread between any two of its steps, possibly inside a lock that is not reentrant (REFERENCE_STATE_LOCK, held by
    install_guide): stopping there would wait on that lock for ever."""
    requested = threading.Event()
    def stop_all():
        requested.wait()
        for channel in list(channels.values()): channel.worker.stop()
        os._exit(0)
    threading.Thread(target=stop_all, daemon=True).start()
    return lambda *_: requested.set()

if __name__ == "__main__": main()
