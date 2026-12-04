"""Agentrix's Linux worker: every terminal opened on the host, each a channel of it, over one SSH connection."""
import base64
import calendar
import concurrent.futures
import errno
import glob
import hashlib
import hmac
import json
import math
import os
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
import urllib.error
import urllib.request
from datetime import datetime
from email.utils import parsedate_tz, mktime_tz
from contextlib import contextmanager

PAGE_BYTES = 256 * 1024
MAX_READ = 256 * 1024
MAX_MESSAGE = 2 * 1024 * 1024
# The initial request carries more source than commands or replies do.
MAX_OPEN_MESSAGE = 2304 * 1024
# The open message carries the dispatch helper, its runtime modules and the rendered routing guide.
# Leave room for JSON escaping and the envelope. tests/boundary-dispatch.test.cjs reads these names.
DISPATCH_HELPER_BYTES = 336 * 1024
DISPATCH_MODULE_COUNT = 96
EVENT_CONNECTION_LIMIT = 32
DISPATCH_MODULE_BYTES = 864 * 1024
ROUTING_GUIDE_BYTES = 512 * 1024
DISPATCH_COMPANIONS = frozenset(("role-tools.cjs", "role-artifacts.cjs"))
DISPATCH_ID = re.compile(r"[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}", re.I)
DISPATCH_SEQ = re.compile(r"([1-9][0-9]{0,15})\.json")
DISPATCH_FRAME_BYTES = 16384
PREFIX = "PGW1 "
REFERENCE_STATE_LOCK = threading.Lock()
REFERENCE_LEASE_SECONDS = 10 * 60
REFERENCE_RETENTION_SECONDS = 30 * 24 * 60 * 60
LAUNCH_NOTE_FILE = "launch-note.txt"
FAST_SETTINGS_LOCK = threading.Lock()
FAST_SETTINGS_PENDING = {}
FAST_SETTINGS_ERROR = "Could not read or restore the Claude Code fast mode default."
IMAGE_TYPES = {".png": "image/png", ".apng": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".jpe": "image/jpeg", ".jfif": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp", ".bmp": "image/bmp", ".avif": "image/avif", ".svg": "image/svg+xml", ".ico": "image/x-icon"}
# The form of a picture Codex generated, as electron/generated-image-path.cjs gives it.
GENERATED_IMAGE = re.compile(r"/generated_images/[^/]+/[^/]+\.(?:png|jpe?g|webp)$", re.I)
# A copy into the project: at most the size the app reads back over SSH (electron/features/files/file-cards.cjs), and the
# reasons a file system refuses it, said without the path.
GENERATED_BYTES = 16 * 1024 * 1024
COPY_ERRORS = {errno.EACCES: "没有写入项目文件夹的权限。", errno.EPERM: "没有写入项目文件夹的权限。", errno.EROFS: "项目所在的磁盘是只读的。", errno.ENOSPC: "磁盘空间不足。"}
VIDEO_TYPES = {".mp4": "video/mp4", ".m4v": "video/mp4", ".webm": "video/webm", ".ogv": "video/ogg", ".ogg": "video/ogg", ".mov": "video/quicktime", ".mkv": "video/x-matroska", ".avi": "video/x-msvideo"}

# Presence of a route override is enough to reject the official-account query. Values never leave the CLI host.
CLAUDE_ROUTE_ENV = frozenset("""ANTHROPIC_API_KEY ANTHROPIC_AUTH_TOKEN ANTHROPIC_BASE_URL ANTHROPIC_CUSTOM_HEADERS ANTHROPIC_UNIX_SOCKET
ANTHROPIC_FOUNDRY_API_KEY ANTHROPIC_FOUNDRY_AUTH_TOKEN ANTHROPIC_AWS_API_KEY CLAUDE_CODE_USE_BEDROCK CLAUDE_CODE_USE_VERTEX
CLAUDE_CODE_USE_FOUNDRY CLAUDE_CODE_USE_ANTHROPIC_AWS CLAUDE_CODE_USE_ANTHROPIC_GOOGLE_CLOUD CLAUDE_CODE_USE_MANTLE CLAUDE_CODE_USE_GATEWAY
CLAUDE_CODE_OAUTH_TOKEN CLAUDE_CODE_OAUTH_TOKEN_FILE_DESCRIPTOR CLAUDE_CODE_API_KEY_FILE_DESCRIPTOR CLAUDE_CODE_SESSION_ACCESS_TOKEN
CLAUDE_CODE_SESSIONS_OAUTH_TOKEN CCR_OAUTH_TOKEN_FILE CLAUDE_CODE_PROFILE ANTHROPIC_PROFILE CLAUDE_CODE_CUSTOM_OAUTH_URL CLAUDE_CODE_OAUTH_CLIENT_ID""".split())

def finite_number(value):
    return type(value) in (int, float) and math.isfinite(value)

def read_account_json(filename):
    try:
        with open(filename, "rb") as source: data = source.read(1024 * 1024 + 1)
    except FileNotFoundError: return None
    if len(data) > 1024 * 1024: raise ValueError("account-size")
    value = json.loads(data)
    if not isinstance(value, dict): raise ValueError("account-shape")
    return value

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

def official_claude_route(route, cwd):
    if not isinstance(route, dict) or route.get("overridden") is not False: return False
    folders = [route.get("home"), route.get("configDir"), route.get("secureDir")]
    if not all(value is None or isinstance(value, str) and os.path.isabs(value) and len(value) <= 4096 and "\0" not in value for value in folders): return False
    if not route.get("home"): return False
    config = route.get("configDir") or os.path.join(route["home"], ".claude")
    files = [os.path.join(config, "settings.json")]
    if cwd: files.extend(os.path.join(cwd, ".claude", name) for name in ("settings.json", "settings.local.json"))
    for filename in files:
        settings = read_account_json(filename)
        if settings is None: continue
        env = settings.get("env") or {}
        if not isinstance(env, dict) or any(str(key).upper() in CLAUDE_ROUTE_ENV for key in env): return False
        if any(settings.get(key) is not None for key in ("apiKeyHelper", "inferenceCredentialHelper")): return False
        if settings.get("forceLoginMethod") not in (None, "claudeai"): return False
    return True

class NoAccountRedirect(urllib.request.HTTPRedirectHandler):
    def redirect_request(self, *_args, **_kwargs): return None

def account_retry_after(value, now):
    try:
        if not isinstance(value, str): return 0
        value = value.strip()
        if re.fullmatch(r"\d+(?:\.\d+)?", value): delay = float(value) * 1000
        else:
            date = parsedate_tz(value)
            delay = mktime_tz(date) * 1000 - now if date else 0
        return min(900000, max(0, delay)) if math.isfinite(delay) else 0
    except Exception: return 0

def query_claude_account(route, now, open_url=None):
    """One GET with a freshly read credential. Only numeric limits and fixed status words escape, even on errors."""
    try:
        folder = route.get("secureDir") or route.get("configDir") or os.path.join(route["home"], ".claude")
        stored = read_account_json(os.path.join(folder, ".credentials.json"))
        oauth = stored.get("claudeAiOauth") if stored else None
        if not isinstance(oauth, dict): return {"state": "skipped", "reason": "credentials"}
        token = oauth.get("accessToken")
        if not isinstance(token, str) or not token.strip() or "\r" in token or "\n" in token: return {"state": "skipped", "reason": "credentials"}
        scopes = oauth.get("scopes")
        if not isinstance(scopes, list) or not all(scope in scopes for scope in ("user:inference", "user:profile")): return {"state": "skipped", "reason": "scope"}
        if not finite_number(oauth.get("expiresAt")) or oauth["expiresAt"] <= now: return {"state": "skipped", "reason": "expired"}
        request = urllib.request.Request("https://api.anthropic.com/api/oauth/usage", headers={
            "Authorization": "Bearer " + token, "anthropic-beta": "oauth-2025-04-20", "User-Agent": "claude-cli/2.1.312 (external, cli)",
            "Content-Type": "application/json", "Accept": "application/json, text/plain, */*"}, method="GET")
        opener = open_url or urllib.request.build_opener(NoAccountRedirect()).open
        with opener(request, timeout=5) as response:
            data = response.read(1024 * 1024 + 1)
        if len(data) > 1024 * 1024: return {"state": "error", "reason": "response"}
        body, limits = json.loads(data), []
        if not isinstance(body, dict): return {"state": "error", "reason": "response"}
        for key, minutes in (("five_hour", 300), ("seven_day", 10080)):
            value = body.get(key)
            if not isinstance(value, dict) or not finite_number(value.get("utilization")) or value["utilization"] < 0: continue
            reset = record_time(value.get("resets_at")) if isinstance(value.get("resets_at"), str) else 0
            limits.append({"minutes": minutes, "percent": value["utilization"], "resetsAt": reset or None})
        return {"state": "ready", "account": {"limits": limits, "at": now, "source": "Claude"}} if limits else {"state": "error", "reason": "response"}
    except urllib.error.HTTPError as error:
        retry = error.headers.get("Retry-After", "") if error.headers else ""
        try: error.close()
        except Exception: pass
        return {"state": "error", "reason": "http", "status": error.code,
                "retryAfterMs": account_retry_after(retry, now) if error.code == 429 or error.code >= 500 else 0}
    except (TimeoutError, socket.timeout): return {"state": "error", "reason": "timeout"}
    except Exception: return {"state": "error", "reason": "query"}

class RemoteClaudeAccounts:
    def __init__(self, now=None, query=None):
        self.now = now or (lambda: int(time.time() * 1000))
        self.query = query or query_claude_account
        self.lock, self.results = threading.Lock(), {}

    def read(self, route, cwd):
        try:
            # Validate each project's live route before sharing any host-local numeric result.
            if not official_claude_route(route, cwd): return {"state": "skipped", "reason": "route"}
            key = tuple(route.get(name) for name in ("home", "configDir", "secureDir"))
            with self.lock:
                now = self.now()
                cached = self.results.get(key)
                if cached and now < cached[0]: return cached[1]
                result = self.query(route, now)
                transient = result.get("state") == "error" and (result.get("status") == 429 or result.get("status", 0) >= 500 or result.get("reason") in ("query", "timeout"))
                failures = (cached[2] if cached else 0) + 1 if transient else 0
                delay = max(min(900000, 60000 * 2 ** min(max(0, failures - 1), 4)), result.get("retryAfterMs", 0))
                self.results[key] = (now + delay, result, failures)
                if len(self.results) > 64: self.results.pop(next(iter(self.results)))
                return result
        except Exception: return {"state": "error", "reason": "query"}

# The SSH bootstrap itself runs from stdin. Carry the wire reader in the existing notify script too.
WIRE_SOURCE = r'''
KEY_VALUE_LIMIT = 16 * 1024
SEAT_MAP_LIMIT = 8192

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

def read_terminal_wire(value):
    return read_wire_envelope(value, format="agentrix.terminal-wire")

def write_shell_fields(format, **fields):
    return write_key_value(dict({"format": format, "version": "1"}, **fields), format)
'''
exec(WIRE_SOURCE)

def encode_seat_map(seats):
    return json.dumps({"format": "agentrix.seat-map", "version": 1, "seats": seats}, separators=(",", ":"))

NOTIFY_SOURCE = 'CLAUDE_ROUTE_ENV = ' + repr(tuple(sorted(CLAUDE_ROUTE_ENV))) + '\n' + WIRE_SOURCE + r'''import hashlib,json,os,re,socket,stat,sys,time
from functools import lru_cache
@lru_cache(maxsize=1)
def model_speed_tiers():
    filename = os.path.join(os.path.dirname(os.path.abspath(__file__)), "terminal-wire.json")
    with open(filename, encoding="utf-8") as source:
        return read_terminal_wire(json.load(source))["value"].get("speedTiers", [])

def seat_map(raw):
    try:
        size = len(raw.encode("utf-8"))
        if not size or size > KEY_VALUE_LIMIT: return None
        parsed = json.loads(raw)
        if not isinstance(parsed, dict): return None
        document = read_wire_envelope(parsed, format="agentrix.seat-map")
        if document["legacy"] and size > SEAT_MAP_LIMIT: return None
        data = parsed if document["legacy"] else parsed.get("seats")
    except WireError: raise
    except (UnicodeError, ValueError, RecursionError): return None
    if not isinstance(data, dict): return None
    for name, choice in data.items():
        if not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", name) or not isinstance(choice, dict): return None
        if not isinstance(choice.get("model"), str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:@+/\[\]-]{0,159}", choice["model"]): return None
        if not isinstance(choice.get("effort"), str) or not re.fullmatch(r"[a-z][a-z0-9-]{0,31}", choice["effort"]): return None
        if "fast" in choice and type(choice["fast"]) is not bool:
            try:
                tier = next((tier for pattern, tier in model_speed_tiers() if re.match(pattern, choice["model"])), None)
                if not isinstance(choice["fast"], str) or choice["fast"] != tier: return None
            except (NameError, OSError, ValueError, TypeError, re.error): return None
        if choice.get("agentModel") not in (None, "sonnet", "opus", "haiku", "fable"): return None
    return data
def live_seats():
    filename = os.path.join(os.path.dirname(globals().get("__file__", "")), "dispatch.json.seats")
    if os.path.isabs(filename):
        try:
            named = os.lstat(filename)
            if not stat.S_ISREG(named.st_mode) or named.st_size > KEY_VALUE_LIMIT: return None
            flags = os.O_RDONLY | getattr(os, "O_NONBLOCK", 0) | getattr(os, "O_NOFOLLOW", 0)
            descriptor = os.open(filename, flags)
            with os.fdopen(descriptor, "rb", buffering=0) as source:
                info = os.fstat(source.fileno())
                if stat.S_ISREG(info.st_mode) and (info.st_dev, info.st_ino) == (named.st_dev, named.st_ino):
                    return seat_map(source.read(KEY_VALUE_LIMIT + 1).decode("utf-8"))
        except (OSError, UnicodeError): pass
    return None
def launch_route(words, layout, args):
    first = args[0] if args else None
    if layout is None:
        if words.get("bareNative"): return "passthrough" if args else "native"
        return "passthrough" if first in words["utilities"] else "native"
    options = args[:args.index("--")] if "--" in args else args
    if any(word.split("=", 1)[0] in layout["overrides"] for word in options):
        return "refused"
    if first in words["subcommands"] or any(word in words["versionHelp"] for word in options):
        return "utility"
    return "print" if any(word in words["print"] for word in options) else "conversation"

def launch_words(layout):
    fields = {key: os.environ.get("AGENTRIX_LAUNCH_" + key.upper()) for key in layout["flags"]}
    note = fields["note"] or ""
    error = os.environ.get("AGENTRIX_LAUNCH_ROLE_ERROR")
    if error and error not in note: note = error + (" " + note if note else "")
    if note: fields["note"] = note
    role = os.environ.get("AGENTRIX_LAUNCH_ROLE")
    words = ["format=agentrix.launch-words", "version=1"]
    for field in layout["remoteOrder"]:
        if field == "roleTools":
            if role: words.append("arg=" + role)
        elif fields[field]:
            words.extend(["arg=" + layout["flags"][field], "arg=" + fields[field]])
    return ("\0".join(words) + "\0").encode("utf-8")

def terminal_launch(agent, action, *args):
    # A terminal can run without Node. Interpret the same manifest and argv layout sent with the intercept module.
    with open(os.path.join(os.path.dirname(os.path.abspath(__file__)), "terminal-wire.json"), encoding="utf-8") as source:
        wire = read_terminal_wire(json.load(source))["value"]
    layout = wire.get(agent)
    if action == "classify":
        route = launch_route(wire["words"][agent], layout, args)
        sys.stdout.buffer.write(write_shell_fields("agentrix.launch-route", route=route).encode("utf-8"))
    else:
        sys.stdout.buffer.write(launch_words(layout))

if sys.argv[1:2] == ["login-path"]:
    import subprocess
    try:
        command="printf '\\nAGENTRIX_LOGIN_PATH=%s\\n' \"$PATH\""
        result=subprocess.run([sys.argv[2],"-lc",command],stdin=subprocess.DEVNULL,stdout=subprocess.PIPE,stderr=subprocess.DEVNULL,timeout=5)
        for line in reversed(result.stdout.splitlines()):
            if line.startswith(b"AGENTRIX_LOGIN_PATH="):
                sys.stdout.buffer.write(line.partition(b"=")[2])
                sys.exit(0)
    except (OSError,subprocess.TimeoutExpired): pass
    sys.exit(1)

if sys.argv[1:2] == ["terminal-launch"]:
    try:
        terminal_launch(*sys.argv[2:])
    except WireError as error:
        print(str(error), file=sys.stderr)
        sys.exit(1)
    sys.exit(0)

try:
    event_type=sys.argv[1]
    # Keep the old event names on the socket during the 1.6.4 transition.
    mode={"codex-started":"agent-started","codex-exited":"agent-exited"}.get(event_type,event_type)
    token_file=os.environ.get("AGENTRIX_EVENT_TOKEN_FILE")
    if token_file:
        with open(token_file,encoding="utf-8") as source_file: token=source_file.read()
    else: token=os.environ["AGENTRIX_TOKEN"]
    event={"v":1,"type":event_type,"token":token,"cwd":os.getcwd(),
           "codexHome":os.environ.get("CODEX_HOME",os.path.expanduser("~/.codex")),"sentAt":int(time.time()*1000)}
    if mode=="notify":
        payload=json.loads(sys.argv[2])
        if payload.get("type")!="agent-turn-complete": sys.exit(0)
        identity=str(payload.get("thread-id",""))+":"+str(payload.get("turn-id",""))
        if identity==":": sys.exit(0)
        event.update(type="turn-complete",eventId=hashlib.sha256(identity.encode()).hexdigest(),threadId=payload.get("thread-id"),turnId=payload.get("turn-id"))
    elif mode=="claude-seat":
        if os.environ.get("AGENTRIX_SKIP_LIVE_SEATS") == "1": sys.exit(0)
        raw=sys.stdin.read(4194305)
        live=live_seats()
        seats=live if live is not None else seat_map(os.environ.get("AGENTRIX_SEATS", ""))
        if len(raw)>4194304 or not seats: sys.exit(0)
        hook=json.loads(raw)
        tool=hook.get("tool_input")
        if hook.get("tool_name") not in ("Agent", "Task") or not isinstance(tool, dict): sys.exit(0)
        prefix=re.match(r"^\[([a-z][a-z0-9-]{0,31})(?:/([a-z][a-z0-9-]{0,23}))?\]", str(tool.get("description", "")))
        if not prefix: sys.exit(0)
        seat,specialty=prefix.groups()
        if seat=="developer" and specialty in seats: seat=specialty
        choice=seats.get(seat, {})
        model, effort=choice.get("model", ""), choice.get("effort")
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:@+/\[\]-]{0,159}", model): sys.exit(0)
        alias=choice.get("agentModel", model)
        claude=model.startswith(("claude-", "sonnet", "opus", "haiku", "fable"))
        supported=claude and alias in ("sonnet","opus","haiku","fable") and effort in ("low","medium","high","xhigh","max") and tool.get("subagent_type")!="fork"
        phase=hook.get("hook_event_name")
        if phase=="PreToolUse":
            if not supported:
                provider = "Antigravity (agy)" if model.startswith(("agy:", "gemini-")) else "Codex"
                problem = "Claude Agent cannot apply this seat's model and effort." if claude else "uses %s." % provider
                note = "[" + seat + "] " + problem
                reason = (note + ' Use start_role with seat="' + seat + '". '
                          'If start_role is not loaded, use ToolSearch to load mcp__agentrix__start_role first. '
                          'Do not retry with an Agent call that omits [seat].')
                print(json.dumps({"systemMessage": note, "hookSpecificOutput": {
                    "hookEventName": "PreToolUse", "permissionDecision": "deny", "permissionDecisionReason": reason}}), flush=True)
            elif tool.get("model")!=alias or tool.get("effort")!=effort:
                updated=dict(tool, model=alias, effort=effort)
                print(json.dumps({"hookSpecificOutput":{"hookEventName":"PreToolUse","updatedInput":updated}}))
        elif phase!="PostToolUse": sys.exit(0)
        tool_id=hook.get("tool_use_id", "")
        if not re.fullmatch(r"[A-Za-z0-9_-]{1,160}", tool_id): sys.exit(0)
        if phase=="PreToolUse":
            event["expected"]={"model":model,"effort":effort,"fast":choice.get("fast", False)}
            if not supported: alias, effort=None, None
        if phase=="PostToolUse":
            alias, effort=tool.get("model"), tool.get("effort")
            if alias not in ("sonnet","opus","haiku","fable") or effort not in ("low","medium","high","xhigh","max"):
                alias, effort=None, None
        event.update(type="claude-seat-input",sessionId=hook.get("session_id"),toolUseId=tool_id,model=alias,effort=effort,phase="pre" if phase=="PreToolUse" else "post")
    elif mode=="claude-hook":
        states={"start":"working","stop":"complete","notify":"attention","session":"session"}
        kind=sys.argv[2]
        if kind not in states: sys.exit(0)
        hook=json.load(sys.stdin)
        if kind=="notify" and hook.get("notification_type") not in ("permission_prompt","elicitation_dialog","elicitation_url_dialog"): sys.exit(0)
        identity=str(hook.get("session_id") or "")
        if not identity: sys.exit(0)
        event.update(type="agent-activity",agent="claude",state=states[kind],sessionId=identity,
                     transcriptPath=str(hook.get("transcript_path") or ""),eventId=identity+":"+kind+":"+str(time.time_ns() if hasattr(time,"time_ns") else int(time.time()*1000000000)),
                     message=str(hook.get("message") or "")[:300] if kind=="notify" else None,
                     prompt=str(hook["prompt"])[:2000] if kind=="start" and hook.get("prompt") else None)
        if kind=="start":
            notes=[]
            for name in ("mode-note.txt","prompt-note.txt"):
                try:
                    waiting=os.path.join(os.path.dirname(os.path.abspath(__file__)),name)
                    taken=waiting+"."+str(os.getpid())
                    os.rename(waiting,taken)
                    with open(taken,encoding="utf-8") as source_file: note=source_file.read(16385)
                    os.unlink(taken)
                    if note.strip() and len(note)<=16384: notes.append(note)
                except Exception: pass
            if notes: print(json.dumps({"hookSpecificOutput":{"hookEventName":"UserPromptSubmit","additionalContext":" ".join(notes)}}))
    elif mode=="shell-prompt":
        event["codexAvailable"]=len(sys.argv)>2 and sys.argv[2]=="1"
        event["claudeAvailable"]=len(sys.argv)>3 and sys.argv[3]=="1"
    elif mode in ("agent-started","agent-exited"):
        agent=sys.argv[3] if len(sys.argv)>3 else "codex"
        if agent not in ("claude","codex","agy"): sys.exit(0)
        event["agent"]=agent
        if mode=="agent-exited": event["exitCode"]=int(sys.argv[2])
        elif agent in ("codex","agy"):
            event["args"] = json.loads(sys.argv[4]) if len(sys.argv)>4 else []
            if not isinstance(event["args"], list) or len(event["args"])>64 or any(not isinstance(arg, str) or "\0" in arg for arg in event["args"]) or len(json.dumps(event["args"]))>32768: sys.exit(0)
        elif len(sys.argv)>2 and sys.argv[2]: event["command"]=sys.argv[2][:24]
    if event.get("agent")=="claude":
        home=os.path.expanduser("~")
        config_dir=os.environ.get("CLAUDE_CONFIG_DIR")
        event["accountRoute"]={"home":home,"configDir":os.path.abspath(config_dir) if config_dir else None,
            "secureDir":(os.environ.get("CLAUDE_SECURESTORAGE_CONFIG_DIR") or os.path.join(home,".claude")) if "CLAUDE_SECURESTORAGE_CONFIG_DIR" in os.environ else None,
            "overridden":any(name.upper() in CLAUDE_ROUTE_ENV for name in os.environ)}
    with socket.socket(socket.AF_UNIX,socket.SOCK_STREAM) as client:
        client.settimeout(5 if mode == "agent-started" else 2)
        client.connect(os.environ["AGENTRIX_SOCKET"])
        client.sendall((json.dumps(event)+"\n").encode())
        if mode == "agent-started": client.recv(1)
except WireError as error:
    print(str(error), file=sys.stderr)
except Exception: pass
'''

BASH_SOURCE = r'''if [ -r "$HOME/.bashrc" ]; then . "$HOME/.bashrc"; fi
cd -- "$AGENTRIX_ROOT" || exit 1
__pg_note=${AGENTRIX_READING_NOTE-}; unset AGENTRIX_READING_NOTE
__pg_note_file=$AGENTRIX_READING_NOTE_FILE; unset AGENTRIX_READING_NOTE_FILE
__pg_role_tools=${AGENTRIX_ROLE_TOOLS-}; unset AGENTRIX_ROLE_TOOLS
__pg_role_error=${AGENTRIX_ROLE_ERROR-}; unset AGENTRIX_ROLE_ERROR
__pg_role_node=${AGENTRIX_ROLE_NODE-}; unset AGENTRIX_ROLE_NODE
__pg_role_intercept=${AGENTRIX_ROLE_INTERCEPT-}; unset AGENTRIX_ROLE_INTERCEPT
__pg_login_path=${AGENTRIX_LOGIN_PATH-}; unset AGENTRIX_LOGIN_PATH
__pg_reading_note() { if [ -r "$__pg_note_file" ]; then cat -- "$__pg_note_file"; else printf '%s' "$__pg_note"; fi; }
unalias codex 2>/dev/null || true
unalias claude 2>/dev/null || true
unalias agy 2>/dev/null || true
__pg_emit() { "$AGENTRIX_PYTHON" "$AGENTRIX_NOTIFY_FILE" "$@" >/dev/null 2>&1; }
__pg_launch_error() {
    printf 'Agentrix：%s（退出码 %s）。%s。\n' "$2" "$1" "$3" >&2
}
__pg_claude_setup_failed() {
    __pg_emit agent-exited 1 "$1"
    __pg_launch_error 1 '无法写入 Claude 设置' '请检查目录权限和可用磁盘空间'
}
# The first word given to an agent when it is a subcommand or an option (update, --version): Agentrix tells such a run
# from a conversation by it. Anything else is not sent.
__pg_command() { local pattern='^-{0,2}[A-Za-z][A-Za-z-]{0,23}$'; [[ ${1-} =~ $pattern ]] && printf '%s' "$1"; return 0; }
__pg_read_wire() {
    local expected=$1 text line key value format= version= seen=' '
    local LC_ALL=C
    # A successful bounded read means either a NUL delimiter or too many bytes.
    if IFS= read -r -d '' -n 16385 text; then return 2; fi
    text=${text#$'\xef\xbb\xbf'}
    while IFS= read -r line; do
        key=${line%%=*}
        value=${line#*=}
        [[ $line == *=* && $key =~ ^[a-z][a-z0-9_]*$ && $value != *$'\r'* && $seen != *" $key "* ]] || return 2
        seen+="$key "
        case $key in
            format) format=$value;;
            version) version=$value;;
            route) [[ $expected != agentrix.launch-route ]] || route=$value;;
            mode) [[ $expected != agentrix.session-mode ]] || session_mode=$value;;
            model) [[ $expected != agentrix.lead-seat ]] || model=$value;;
            effort) [[ $expected != agentrix.lead-seat ]] || effort=$value;;
            fast) [[ $expected != agentrix.lead-seat ]] || seat_fast=$value;;
            ultracode) [[ $expected != agentrix.lead-seat ]] || ultracode=$value;;
            seats) [[ $expected != agentrix.lead-seat ]] || seat_map=$value;;
        esac
    done <<< "${text%$'\n'}"
    [[ $format == "$expected" && $seen == *' version '* ]] || return 2
    [[ $version == 1 ]] || return 3
}
__pg_load_launch_seat() {
    local file=$1 seat_fast ultracode legacy_seats invalid=1
    local model_pattern='^[A-Za-z0-9][]A-Za-z0-9_.:@+/[-]{0,159}$' effort_pattern='^[a-z][a-z0-9-]{0,31}$'
    if [[ -e $file.env || -L $file.env ]]; then
        invalid=2
        [[ -f $file.env && -r $file.env ]] && __pg_read_wire agentrix.lead-seat < "$file.env" || return 2
        [[ ( $ultracode == 0 || $ultracode == 1 ) && ( $seat_map == null || $seat_map == \{*\} ) ]] || return 2
    else
        [[ -r $file ]] || return 1
        {
            IFS= read -r model || return 1
            IFS= read -r effort || return 1
            IFS= read -r seat_fast || return 1
            IFS= read -r seat_map || :
            # Old files put the seat map on line 6, after two retired fields.
            IFS= read -r ultracode || :
            if IFS= read -r legacy_seats; then seat_map=$legacy_seats; ultracode=; fi
        } < "$file"
        if [[ $ultracode == ultracode ]]; then ultracode=1; else ultracode=0; fi
    fi
    [[ $model =~ $model_pattern && $effort =~ $effort_pattern && ( $seat_fast == 0 || $seat_fast == 1 ) ]] || return "$invalid"
    fast=$seat_fast
    ultra=$ultracode
}
__pg_load_mode() {
    local file=$1
    if [[ -e $file.env || -L $file.env ]]; then
        [[ -f $file.env && -r $file.env ]] && __pg_read_wire agentrix.session-mode < "$file.env" || return 1
        [[ $session_mode == native || $session_mode == conductor ]]
    elif [[ -r $file ]]; then
        session_mode=$(< "$file")
        session_mode=${session_mode%$'\r'}
        [[ $session_mode == native || $session_mode == conductor ]]
    fi
}
# Both terminal entrypoints ask the same transported CLI definition.
function agentrix_agent {
    local agent=$1 label=$2; shift 2
    local executable arguments route= reply code launch_path=$PATH
    reply=$(__pg_launch_plan "$agent" classify "$@" 2>/dev/null) || {
        code=$?
        __pg_launch_error "$code" '无法判断启动方式' '请重开终端后重试'
        return "$code"
    }
    __pg_read_wire agentrix.launch-route <<< "$reply" || {
        code=$?
        __pg_launch_error "$code" '启动方式的数据格式或版本不受支持' '请重开终端后重试'
        return "$code"
    }
    case $route in
        native)
            arguments=$("$AGENTRIX_PYTHON" -c 'import json,sys; print(json.dumps(sys.argv[1:]))' "$@") || return
            __pg_emit agent-started '' "$agent" "$arguments"
            printf '已请求在原生模式打开 %s。\n' "$label"
            return 0;;
        refused)
            printf '%s\n' '模型由模型路由决定，请在模型路由中更改。' >&2
            return 2;;
        passthrough|utility|print|conversation) ;;
        *)
            __pg_launch_error 2 '启动方式的数据格式或版本不受支持' '请重开终端后重试'
            return 2;;
    esac
    if ! executable=$(type -P "$agent") && [[ $route != passthrough ]]; then
        if [[ -z $__pg_login_path ]]; then
            __pg_login_path=$("$AGENTRIX_PYTHON" "$AGENTRIX_NOTIFY_FILE" login-path "$BASH" 2>/dev/null) || __pg_login_path=
        fi
        if [[ -n $__pg_login_path ]] && executable=$(PATH=$__pg_login_path type -P "$agent"); then launch_path=$__pg_login_path; fi
    fi
    if [[ $route == passthrough ]]; then
        if [ -z "$executable" ]; then printf '%s CLI was not found on this SSH host.\n' "$label"; return 127; fi
        PATH=$launch_path "$executable" "$@"
        return
    fi
    __pg_hook_agent "$agent" "$route" "$executable" "$@"
}
function codex { agentrix_agent codex Codex "$@"; }
function claude { agentrix_agent claude 'Claude Code' "$@"; }
function agy {
    if (( $# )); then command agy "$@"; else agentrix_agent agy agy; fi
}
__pg_hook_agent() {
    local agent=$1 route=$2 executable=$3; shift 3
    local result settings
    if [[ -z $executable ]]; then
        __pg_launch_error 127 '在远端 PATH 中找不到 Claude Code' '请在 SSH 主机安装后重开终端'
        return 127
    fi
    local model= effort= seat_map= fast=0 ultra=0 session_mode=native unusable=0
    local lead_file=${AGENTRIX_CLAUDE_LEAD_FILE-}
    if [[ $route != utility && -n $lead_file ]]; then
        __pg_load_launch_seat "$lead_file" || {
            if [[ $? == 2 ]]; then unusable=1; fi
            model= effort= seat_map=
        }
        __pg_load_mode "${lead_file%.*}.mode" || { session_mode=native; unusable=1; }
    fi
    if [[ $unusable == 1 ]]; then
        printf '%s\n' '座位文件版本不受支持' >&2
        model= effort= seat_map= fast=0 ultra=0
    fi
    [[ ${seat_map-} == \{* ]] || seat_map=null
    if [[ $route == conversation && $session_mode == conductor && -z $__pg_role_tools && -n $__pg_role_error ]]; then
        __pg_launch_error 1 '无法加载远端角色工具' '请检查 SSH 主机的 Node.js 和 Git，再重开终端'
        return 1
    fi
    __pg_emit agent-started "$(__pg_command "$@")" "$agent"
    # Claude runs hooks with sh, so quote each argument for that shell, including paths with spaces.
    settings=$("$AGENTRIX_PYTHON" - "$AGENTRIX_NOTIFY_FILE" "$fast" "$ultra" 2>/dev/null <<'PY'
import json,shlex,sys
command=" ".join(shlex.quote(word) for word in (sys.executable,sys.argv[1],"claude-hook"))
hooks={name:[{"hooks":[{"type":"command","command":command+" "+kind}]}] for name,kind in
       (("UserPromptSubmit","start"),("Stop","stop"),("Notification","notify"),("SessionStart","session"))}
seat_command=" ".join(shlex.quote(word) for word in (sys.executable,sys.argv[1],"claude-seat"))
for name in ("PreToolUse", "PostToolUse"):
    hooks[name]=[{"matcher":"Agent|Task","hooks":[{"type":"command","command":seat_command,"timeout":5}]}]
settings={"hooks":hooks}
if sys.argv[2]=="1": settings["fastMode"]=True
if sys.argv[3]=="1": settings["ultracode"]=True
print(json.dumps(settings))
PY
    ) || { __pg_claude_setup_failed "$agent"; return 1; }
    local role_tools= role_error= current_note=$(__pg_reading_note)
    if [[ $route == conversation && $session_mode == conductor ]]; then
        if [[ -n $__pg_role_tools ]]; then role_tools=$__pg_role_tools
        else role_error=$__pg_role_error; fi
    fi
    local settings_file
    settings_file=$(mktemp "${__pg_note_file%/*}/claude-settings.XXXXXX" 2>/dev/null) || { __pg_claude_setup_failed "$agent"; return 1; }
    if ! printf '%s' "$settings" 2>/dev/null > "$settings_file"; then
        rm -f -- "$settings_file"
        __pg_claude_setup_failed "$agent"
        return 1
    fi
    local allowed
    local -a background=(-u CLAUDE_CODE_DISABLE_BACKGROUND_TASKS)
    allowed=$(cat "$AGENTRIX_CLAUDE_BACKGROUND_FILE" 2>/dev/null)
    [[ $allowed == 1 ]] || background+=(CLAUDE_CODE_DISABLE_BACKGROUND_TASKS=1)
    result=1
    local -a launch_args=() launch_unsets=() launch_env=()
    if __pg_read_launch_words < <(AGENTRIX_LAUNCH_MODEL="$model" AGENTRIX_LAUNCH_EFFORT="$effort" AGENTRIX_LAUNCH_NOTE="$current_note" \
        AGENTRIX_LAUNCH_SETTINGS="$settings_file" AGENTRIX_LAUNCH_ROLE="$role_tools" AGENTRIX_LAUNCH_ROLE_ERROR="$role_error" \
        __pg_launch_plan "$agent" words 2>/dev/null && printf '\000'); then
        PATH=$launch_path command env ${launch_unsets[@]+"${launch_unsets[@]}"} "${background[@]}" ${launch_env[@]+"${launch_env[@]}"} AGENTRIX_SKIP_LIVE_SEATS="$unusable" \
            AGENTRIX_SEATS="{\"format\":\"agentrix.seat-map\",\"version\":1,\"seats\":$seat_map}" \
            "$executable" ${launch_args[@]+"${launch_args[@]}"} "$@"
        result=$?
    else
        __pg_launch_error 1 '无法读取启动参数，数据格式不受支持或生成失败' '请重开终端后重试'
    fi
    rm -f -- "$settings_file"
    __pg_emit agent-exited "$result" "$agent"
    return "$result"
}
__pg_read_launch_words() {
    local record key value format= version= format_seen=0 version_seen=0 completed=
    while IFS= read -r -d '' record; do
        [[ -z $completed ]] || return 1
        # The wrapper appends this only when launch planning exits successfully.
        if [[ -z $record ]]; then completed=1; continue; fi
        [[ $record == *=* ]] || return 1
        key=${record%%=*}
        value=${record#*=}
        case $key in
            format) [[ $format_seen == 0 ]] || return 1; format=$value; format_seen=1;;
            version) [[ $version_seen == 0 ]] || return 1; version=$value; version_seen=1;;
            unset) [[ $value =~ ^[a-zA-Z_][a-zA-Z0-9_]*$ ]] || return 1; launch_unsets+=(-u "$value");;
            env) [[ $value =~ ^[a-zA-Z_][a-zA-Z0-9_]*= ]] || return 1; launch_env+=("$value");;
            arg) launch_args+=("$value");;
        esac
    done
    [[ -z $record && $format == agentrix.launch-words && $version == 1 && $completed == 1 ]]
}
__pg_launch_plan() {
    local agent=$1 action=$2; shift 2
    if [[ -n $__pg_role_node && -n $__pg_role_intercept ]]; then
        # This wrapper reads the versioned fields; without the flag the planner answers an older wrapper's bare words.
        AGENTRIX_LAUNCH_WIRE=1 "$__pg_role_node" "$__pg_role_intercept" --launch "$agent" "$action" remote "$@"
        return
    fi
    "$AGENTRIX_PYTHON" "$AGENTRIX_NOTIFY_FILE" terminal-launch "$agent" "$action" "$@"
}

__pg_prompt() {
    local result=$? available=0 claude_available=0
    if type -P codex >/dev/null; then available=1; fi
    if type -P claude >/dev/null; then claude_available=1; fi
    __pg_emit shell-prompt "$available" "$claude_available"
    return "$result"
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
printf '\033[36m  AGENTRIX / SSH\033[0m\n  Type codex, claude or agy to start, codex resume --last or claude --resume to continue.\n\n'
'''

class NotRegularFile(ValueError): pass

def open_regular(name, folder=None):
    """A regular file opened for reading without following a final link or waiting on a pipe (name is within folder, a
    descriptor, when given)."""
    descriptor = os.open(name, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK, dir_fd=folder)
    if not stat.S_ISREG(os.fstat(descriptor).st_mode):
        os.close(descriptor)
        raise NotRegularFile("只能读取普通文件。")
    return os.fdopen(descriptor, "rb")


def read_fast_settings(filename):
    def reject_constant(_value):
        raise ValueError(FAST_SETTINGS_ERROR)

    limit = 1024 * 1024
    try:
        with open_regular(filename) as source: content = source.read(limit + 1)
    except FileNotFoundError:
        return None, {}
    if len(content) > limit: raise ValueError(FAST_SETTINGS_ERROR)
    data = json.loads(content.decode("utf-8-sig"), parse_constant=reject_constant)
    if not isinstance(data, dict): raise ValueError(FAST_SETTINGS_ERROR)
    return content, data


def restore_fast_settings(filename, before, target):
    original, saved = before
    absent = object()
    expected = True if target else absent
    for _ in range(2):
        content, current = read_fast_settings(filename)
        if content is None or current.get("fastMode", absent) is not expected or saved.get("fastMode", absent) is expected: return
        if "fastMode" in saved: current["fastMode"] = saved["fastMode"]
        else: current.pop("fastMode", None)
        unchanged = original is not None and json.dumps(current, sort_keys=True) == json.dumps(saved, sort_keys=True)
        data = original if unchanged else (json.dumps(current, allow_nan=False, indent=2) + "\n").encode("utf-8")
        descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-fast-", dir=os.path.dirname(filename))
        try:
            with os.fdopen(descriptor, "wb") as output:
                os.fchmod(output.fileno(), 0o600)
                output.write(data)
            # A concurrent editor may have changed another key after the first read.
            if read_fast_settings(filename)[0] == content:
                os.replace(temporary, filename)
                return
        finally:
            if os.path.exists(temporary): os.unlink(temporary)
    raise ValueError(FAST_SETTINGS_ERROR)


def file_digest(source):
    """An open file's size and SHA-256, read a mebibyte at a time."""
    digest, size = hashlib.sha256(), 0
    for block in iter(lambda: source.read(1 << 20), b""): digest.update(block); size += len(block)
    return size, digest.hexdigest()


def write_new(name, folder, data):
    """A file of that name created in folder (a descriptor) and written whole, or removed again; FileExistsError, with
    nothing written, when the name is taken."""
    descriptor = os.open(name, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o644, dir_fd=folder)
    try:
        with os.fdopen(descriptor, "wb") as output:
            output.write(data); output.flush(); os.fsync(output.fileno())
    except BaseException:
        os.unlink(name, dir_fd=folder)
        raise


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
    if data.startswith(b"BM"): return "image/bmp"
    if data.startswith(b"\0\0\1\0"): return "image/x-icon"
    if data[4:8] == b"ftyp" and (b"avif" in data[8:] or b"avis" in data[8:]): return "image/avif"
    return None

HISTORY_WINDOW = 8 * 1024 * 1024
LIVE_READ_LIMIT = 4 * 1024 * 1024
MODEL_NAME_LIMIT = 200

def transcript_window(size):
    offset = max(0, size - HISTORY_WINDOW)
    return offset, offset > 0

def json_records(filename, history_window=False):
    """Skip oversized transcript messages; lifecycle events remain small."""
    with open(filename, "rb") as source:
        if history_window:
            offset, skipping = transcript_window(os.fstat(source.fileno()).st_size)
            source.seek(offset)
            if skipping:
                line = source.readline(1024 * 1024 + 1)
                while line and not line.endswith(b"\n"): line = source.readline(1024 * 1024 + 1)
        while True:
            line = source.readline(1024 * 1024 + 1)
            if not line: break
            if len(line) > 1024 * 1024:
                while line and not line.endswith(b"\n"): line = source.readline(1024 * 1024 + 1)
                continue
            try: yield json.loads(line)
            except (ValueError, UnicodeError): continue

def first_record(filename):
    records = json_records(filename)
    try: return next(records, {})
    finally: records.close()

def rollout_files(home, thread_id=None):
    for folder, dirs, entries in os.walk(os.path.join(home, "sessions")):
        dirs[:] = [name for name in dirs if not os.path.islink(os.path.join(folder, name))]
        for name in entries:
            if not (name.startswith("rollout-") and name.endswith(".jsonl")): continue
            if thread_id and thread_id.lower() not in name.lower(): continue
            filename = os.path.join(folder, name)
            try: yield os.stat(filename).st_mtime, filename
            except OSError: pass

def prompt_provenance(record):
    # Who raised an input (a person, a timer or the CLI) and which queued send it delivers; the desktop hides internal inputs by them.
    kept = {key: record[key] for key in ("isMeta", "is_meta", "isCompactSummary", "isVisibleInTranscriptOnly", "queueTranscriptOnly", "promptSource",
                                         "turnOrigin", "humanTurn", "commandMode") if key in record}
    kept.update({key: record[key] for key in ("source_uuid", "commandUuid", "delivery_id", "deliveryId") if isinstance(record.get(key), str)})
    if isinstance(record.get("origin"), dict) and isinstance(record["origin"].get("kind"), str):
        kept["origin"] = {"kind": record["origin"]["kind"]}
    return kept


def compact_claude_record(record):
    """The messages, tool calls, results and settings the other computer needs, with the model route, context and token
    usage kept for the activity pane. Pictures and outputs stay here."""
    if not isinstance(record, dict) or record.get("isSidechain"): return None
    if record.get("type") == "system" and record.get("subtype") == "stop_hook_summary":
        return {key: record[key] for key in ("type", "subtype", "timestamp", "uuid") if key in record}
    provenance = prompt_provenance(record)
    # A message Claude queued while it worked, and when it took it up: the reading view marks the message as waiting.
    if record.get("type") == "queue-operation":
        kept = {**provenance, **{key: record.get(key) for key in ("type", "operation", "timestamp", "reason") if isinstance(record.get(key), str)}}
        if isinstance(record.get("content"), str): kept["content"] = clip(record["content"])
        elif isinstance(record.get("content"), list): kept["content"] = [{"type": "text", "text": clip(block["text"])} for block in record["content"] if isinstance(block, dict) and isinstance(block.get("text"), str)]
        return kept
    if record.get("type") == "attachment":
        attachment = record.get("attachment") or {}
        if not isinstance(attachment, dict): return None
        kind = attachment.get("type")
        if kind in ("ultra_effort_enter", "ultra_effort_exit"):
            return {"type": "attachment", "uuid": record.get("uuid"), "timestamp": record.get("timestamp"), "attachment": {"type": kind}}
        if kind != "queued_command" or attachment.get("commandMode") == "bash": return None
        prompt = attachment.get("prompt")
        if isinstance(prompt, list): prompt = [{"type": "text", "text": clip(block.get("text"))} for block in prompt if isinstance(block, dict) and block.get("type") == "text"]
        return {**provenance, "type": "attachment", "uuid": record.get("uuid"), "timestamp": record.get("timestamp"),
                "attachment": {**prompt_provenance(attachment), "type": "queued_command", "commandMode": attachment.get("commandMode"), "prompt": clip(prompt)}}
    if record.get("type") not in ("user", "assistant"): return None
    message = record.get("message") if isinstance(record.get("message"), dict) else {}
    content = message.get("content")
    if isinstance(content, str): parts = clip(content)
    elif isinstance(content, list):
        parts = []
        for block in content:
            if not isinstance(block, dict): continue
            kind = block.get("type")
            if kind == "text": parts.append({"type": "text", "text": clip(block.get("text"))})
            elif kind == "tool_use":
                arguments = block.get("input") if isinstance(block.get("input"), dict) else {}
                parts.append({"type": "tool_use", "id": block.get("id"), "name": block.get("name"),
                              "input": {key: clip(value, 600) for key, value in arguments.items() if isinstance(value, (str, int, float, bool))}})
            elif kind == "tool_result": parts.append({"type": "tool_result", "tool_use_id": block.get("tool_use_id"), "is_error": bool(block.get("is_error")), "content": ""})
    else: return None
    kept = {**provenance, **{key: record.get(key) for key in ("type", "uuid", "parentUuid", "timestamp", "cwd", "sessionId", "effort", "perTurnEffort", "isApiErrorMessage") if key in record}}
    kept["message"] = {"role": message.get("role"), "content": parts}
    if "stop_reason" in message: kept["message"]["stop_reason"] = message["stop_reason"]
    result = record.get("toolUseResult")
    if isinstance(result, dict):
        work = {key: result[key] for key in ("backgroundTaskId", "agentId", "isAsync", "status") if key in result}
        # The model a launched sub-agent really runs: its row names it instead of the alias the call asked for.
        if isinstance(result.get("resolvedModel"), str) and len(result["resolvedModel"]) <= MODEL_NAME_LIMIT: work["resolvedModel"] = result["resolvedModel"]
        if isinstance(result.get("task"), dict): work["task"] = {key: result["task"][key] for key in ("task_id", "status") if key in result["task"]}
        if work: kept["toolUseResult"] = work
    if isinstance(message.get("model"), str): kept["message"]["model"] = message["model"]
    if isinstance(message.get("id"), str): kept["message"]["id"] = message["id"]
    usage = message.get("usage") or {}
    if isinstance(usage, dict):
        numbers = {key: usage[key] for key in ("input_tokens", "cache_creation_input_tokens", "cache_read_input_tokens", "output_tokens") if type(usage.get(key)) is int}
        if isinstance(usage.get("speed"), str): numbers["speed"] = usage["speed"]
        if numbers: kept["message"]["usage"] = numbers
    return kept

def history_records(root, codex_home, claude_home, per_agent=4, budget=1200 * 1024):
    """The folder's latest conversations with Codex and Claude Code, compacted, for the development memory kept on the
    other computer (electron/features/agents/project-memory.cjs): the newest first, each from the end of its file."""
    found, size = {"codex": [], "claude": []}, 0
    rollouts = list(rollout_files(codex_home))
    claude_folder = os.path.join(claude_home, "projects", re.sub(r"[^A-Za-z0-9]", "-", root))
    transcripts = []
    try:
        for name in os.listdir(claude_folder):
            if name.endswith(".jsonl"):
                try: transcripts.append((os.stat(os.path.join(claude_folder, name)).st_mtime, os.path.join(claude_folder, name)))
                except OSError: pass
    except OSError: pass
    def take(agent, filename, identity, compact):
        nonlocal size
        records = []
        try:
            for record in json_records(filename, history_window=True):
                kept = compact(record)
                if kept is None: continue
                if agent == "codex" and kept.get("type") == "event_msg" and kept["payload"].get("type") == "token_count": continue
                if kept.get("type") == "queue-operation": continue
                records.append(kept)
        except (OSError, ValueError): return
        while records and size + len(json.dumps(records, ensure_ascii=True)) > budget: records = records[len(records) // 4 + 1:]
        if records:
            size += len(json.dumps(records, ensure_ascii=True))
            found[agent].append({"id": identity, "records": records})
    for _, filename in sorted(rollouts, reverse=True)[:3000]:
        if len(found["codex"]) >= per_agent or size >= budget: break
        try: first = first_record(filename)
        except (OSError, ValueError): continue
        meta = first.get("payload", {}) if first.get("type") == "session_meta" else {}
        if meta.get("source", "cli") not in ("cli", "vscode") or os.path.realpath(meta.get("cwd", "")) != os.path.realpath(root): continue
        take("codex", filename, meta.get("id", ""), compact_record)
    for _, filename in sorted(transcripts, reverse=True)[:per_agent]:
        if size >= budget: break
        take("claude", filename, os.path.basename(filename)[:-6], compact_claude_record)
    return found

CONVERSATION_EVENTS = ("item_completed", "user_message", "agent_message", "task_started", "turn_started", "task_complete", "turn_completed", "turn_aborted", "turn_interrupted")
TOOL_CALLS = ("custom_tool_call", "function_call", "local_shell_call")
TOOL_OUTPUTS = ("custom_tool_call_output", "function_call_output", "local_shell_call_output")
RECORD_TEXT_LIMIT, RECORDS_BUDGET = 64 * 1024, 1024 * 1024

def record_time(text):
    """A rollout timestamp ("2026-10-12T05:56:02.121Z") in milliseconds, 0 when unreadable. Python 3.6 has no
    datetime.fromisoformat, so the UTC time is read field by field."""
    match = re.match(r"(\d{4})-(\d\d)-(\d\d)T(\d\d):(\d\d):(\d\d)(?:\.(\d+))?(Z|[+-]\d\d:?\d\d)?$", text or "")
    if not match: return 0
    try:
        seconds = calendar.timegm(tuple(int(part) for part in match.groups()[:6]) + (0, 0, 0))
        zone = match.group(8) or "Z"
        if zone != "Z":
            sign, hours, minutes = (1 if zone[0] == "+" else -1), int(zone[1:3]), int(zone[-2:])
            seconds -= sign * (hours * 3600 + minutes * 60)
        return int(seconds * 1000 + int((match.group(7) or "0")[:3].ljust(3, "0")))
    except (ValueError, OverflowError): return 0

def clip(value, limit=RECORD_TEXT_LIMIT):
    return value[:limit] if isinstance(value, str) else value

def completion_output(value):
    """Keep task/session identities and terminal statuses, never command output or worker replies."""
    texts = [value] if isinstance(value, str) else [part.get("text", "") for part in value or [] if isinstance(part, dict)]
    kept = []
    for text in texts:
        for line in text.splitlines():
            if re.fullmatch(r"Script running with cell ID [\w-]+|Process running with session ID \d+|Session ID: \d+|Process exited with code -?\d+", line):
                kept.append(line)
            try: item = json.loads(line)
            except (ValueError, TypeError): continue
            if not isinstance(item, dict): continue
            fields = {key: item[key] for key in ("agent_id", "task_name", "session_id", "exit_code") if isinstance(item.get(key), (str, int))}
            if isinstance(item.get("agents"), list):
                fields["agents"] = []
                for entry in item["agents"]:
                    if not isinstance(entry, dict): continue
                    status = entry.get("agent_status")
                    if isinstance(status, dict): status = {key: True for key in status}
                    fields["agents"].append({"agent_name": entry.get("agent_name"), "agent_status": status})
            if isinstance(item.get("status"), dict):
                fields["status"] = {key: {status: True for status in state if status in ("completed", "complete", "failed", "killed", "stopped", "errored", "shutdown", "idle", "not_found")} for key, state in item["status"].items() if isinstance(state, dict)}
            if fields: kept.append(json.dumps(fields))
    return "\n".join(kept)

def compact_record(record):
    """What the reading view and the activity pane on the other computer take from one rollout record, small: the
    conversation's messages, the tools called and which call finished. The model route, context and token usage are
    kept for the activity pane. Outputs, reasoning and instructions stay here."""
    kind, payload, at = record.get("type"), record.get("payload") or {}, record.get("timestamp")
    if kind == "session_meta":
        kept = {"id": payload.get("id"), "cwd": payload.get("cwd"), "source": payload.get("source")}
        if isinstance(payload.get("model_provider"), str): kept["model_provider"] = payload["model_provider"]
        return {"type": kind, "timestamp": at, "payload": kept}
    # A turn's model and effort, and the settings applied (fast mode is the "priority" tier), for the reading view.
    if kind == "turn_context":
        kept = {"cwd": payload.get("cwd")}
        kept.update((key, payload.get(key)) for key in ("model", "effort") if isinstance(payload.get(key), str))
        return {"type": kind, "timestamp": at, "payload": kept}
    if kind == "event_msg" and payload.get("type") == "thread_settings_applied":
        settings = payload.get("thread_settings") if isinstance(payload.get("thread_settings"), dict) else {}
        return {"type": kind, "timestamp": at, "payload": {"type": "thread_settings_applied", "thread_settings": dict((key, settings.get(key)) for key in ("model", "reasoning_effort", "service_tier") if key in settings)}}
    if kind == "event_msg" and payload.get("type") == "token_count":
        info = payload.get("info")
        kept = {"type": "token_count", "info": None}
        if isinstance(info, dict):
            context = {}
            for key in ("total_token_usage", "last_token_usage"):
                usage = info.get(key)
                if isinstance(usage, dict):
                    context[key] = {name: usage[name] for name in ("input_tokens", "cached_input_tokens", "output_tokens", "reasoning_output_tokens", "total_tokens") if type(usage.get(name)) is int}
            if type(info.get("model_context_window")) is int: context["model_context_window"] = info["model_context_window"]
            kept["info"] = context
        limits = payload.get("rate_limits")
        if isinstance(limits, dict):
            windows = {}
            for key in ("primary", "secondary"):
                window = limits.get(key)
                windows[key] = None
                if isinstance(window, dict):
                    windows[key] = {name: window[name] for name in ("used_percent", "window_minutes", "resets_at") if type(window.get(name)) in ((int, float) if name == "used_percent" else (int,))}
            kept["rate_limits"] = windows
        return {"type": kind, "timestamp": at, "payload": kept}
    if kind == "event_msg" and payload.get("type") in CONVERSATION_EVENTS:
        item = payload.get("item")
        if payload.get("type") == "item_completed":
            if not isinstance(item, dict) or item.get("type") not in ("UserMessage", "AgentMessage"): return None
            content = [{"type": "text", "text": clip(part.get("text"))} for part in item.get("content") or [] if isinstance(part, dict) and isinstance(part.get("text"), str)]
            return {"type": kind, "timestamp": at, "payload": {"type": "item_completed", "item": {"type": item.get("type"), "id": item.get("id"), "content": content}}}
        return {"type": kind, "timestamp": at, "payload": {key: clip(value) for key, value in payload.items() if key in ("type", "turn_id", "message")}}
    if kind == "response_item" and payload.get("type") == "agent_message":
        content = payload.get("content")
        body = content if isinstance(content, str) else "\n".join(part.get("text", "") for part in content or [] if isinstance(part, dict))
        if not re.search(r"^Message Type: FINAL_ANSWER\s*$", body, re.M): return None
        return {"type": kind, "timestamp": at, "payload": {"type": "agent_message", "author": payload.get("author"), "content": "\n".join(body.splitlines()[:3])}}
    if kind == "response_item" and payload.get("type") in TOOL_OUTPUTS:
        kept = {"type": payload.get("type"), "call_id": payload.get("call_id")}
        work = completion_output(payload.get("output"))
        if work: kept["output"] = work
        return {"type": kind, "timestamp": at, "payload": kept}
    if kind == "response_item" and payload.get("type") in TOOL_CALLS:
        return {"type": kind, "timestamp": at, "payload": {key: clip(value) for key, value in payload.items() if key in ("type", "name", "call_id", "id", "input", "arguments", "action")}}
    return None

def take_batch(outbox, size, budget):
    """Records from the front of an outbox while they fit a budget of which size is spent (at least one while nothing
    is, so each answer moves on), and the size spent after them."""
    batch = []
    while outbox:
        cost = len(json.dumps(outbox[0], ensure_ascii=True))
        if size and size + cost > budget: break
        batch.append(outbox.pop(0)); size += cost
    return batch, size

def take_records(reader):
    """The records waiting, up to a budget per answer; the rest go with the next one."""
    batch, _size = take_batch(reader.outbox, 0, RECORDS_BUDGET)
    reset, reader.reset = reader.reset, False
    result = {"records": batch, "reset": reset, "historyDone": bool(reader.filename) and not reader.history_pending and not reader.outbox}
    if getattr(getattr(reader, "work_history", None), "uncertain", False): result["completionUncertain"] = True
    return result

def read_transcript(reader, source, size, receive, limit=LIVE_READ_LIMIT):
    source.seek(reader.offset)
    end = size if reader.history_pending else min(size, reader.offset + limit)
    while reader.offset < end:
        chunk = source.read(min(65536, end - reader.offset))
        if not chunk: break
        reader.offset += len(chunk)
        reader.buffer += chunk
        while b"\n" in reader.buffer:
            line, reader.buffer = reader.buffer.split(b"\n", 1)
            if not reader.skipping and len(line) <= 1024 * 1024:
                # A line nested past the parser's depth is skipped like any line that cannot be read.
                try: receive(json.loads(line))
                except (ValueError, UnicodeError, TypeError, RecursionError): pass
            reader.skipping = False
        if len(reader.buffer) > 1024 * 1024: reader.buffer, reader.skipping = b"", True
    if reader.offset >= size: reader.history_pending = False

def follow_file(reader, source):
    """The open file's size, after starting the reader over at its history window when the file was replaced or cut
    short (True with it then)."""
    info = os.fstat(source.fileno())
    size, identity = info.st_size, (info.st_dev, info.st_ino)
    replaced = reader.file_identity != identity or size < reader.file_size
    if replaced:
        reader.offset, reader.skipping = transcript_window(size)
        reader.buffer, reader.outbox, reader.reset = b"", [], True
    reader.file_identity, reader.file_size = identity, size
    return size, replaced

class CompletionHistory:
    def __init__(self, end):
        self.end, self.offset, self.buffer = end, 0, b""
        self.done, self.skipping, self.uncertain = not end, False, False

    def read(self, source, receive):
        source.seek(self.offset)
        limit = self.offset + LIVE_READ_LIMIT
        while not self.done and self.offset < limit:
            chunk = source.read(min(65536, limit - self.offset))
            if not chunk: return False
            self.offset += len(chunk); self.buffer += chunk
            while b"\n" in self.buffer:
                line, self.buffer = self.buffer.split(b"\n", 1)
                if not self.skipping:
                    try: receive(json.loads(line))
                    except (ValueError, UnicodeError, TypeError): self.uncertain = True
                self.skipping = False
                if self.offset - len(self.buffer) > self.end:
                    self.done = True; break
            if len(self.buffer) > 16 * 1024 * 1024:
                self.buffer, self.skipping, self.uncertain = b"", True, True
        return self.done

# The sub-agents of a followed Claude transcript whose token rate the other computer shows: how many at once, how much of
# one file and of all of them each answer reads, and how much of their records one answer carries beside the
# transcript's own budget.
SUBAGENT_LIMIT = 16
SUBAGENT_READ_LIMIT = 256 * 1024
SUBAGENTS_READ_BUDGET = 1024 * 1024
SUBAGENTS_BUDGET = 64 * 1024
SUBAGENT_GONE_ERRORS = (errno.ENOENT, errno.ELOOP, errno.ENOTDIR)
# A user message's words kept per text block: enough for every rule that tells a prompt from Claude's own messages
# (electron/prompt-queue.cjs; tests/agent-calls-rate.test.cjs checks the margin), and the attachments that make one.
PROMPT_MARK_LIMIT = 256
PROMPT_ATTACHMENTS = ("image", "input_image", "file", "input_file")
# A session or sub-agent id as Claude Code names its files: never a separator, a dot or an empty name.
SAFE_ID = re.compile(r"[A-Za-z0-9_-]{1,100}")

def compact_subagent_record(record):
    """What a sub-agent's row takes from one of its records (electron/features/agents/token-rate.cjs and
    agent-settings.cjs): its place in the conversation, a reply's identity, model, output tokens, effort and speed, the
    tools called and the results that came back, and for any other user message its provenance and each text block's
    first words, which tell a prompt. Nothing else of the work leaves here."""
    if not isinstance(record, dict) or record.get("type") not in ("user", "assistant"): return None
    message = record.get("message") if isinstance(record.get("message"), dict) else {}
    content = message.get("content")
    blocks = [block for block in content if isinstance(block, dict)] if isinstance(content, list) else []
    if record["type"] == "assistant":
        parts = [{"type": "tool_use", "id": block["id"]} for block in blocks if block.get("type") == "tool_use" and isinstance(block.get("id"), str)]
    else:
        parts = [{"type": "tool_result", "tool_use_id": block["tool_use_id"]} for block in blocks if block.get("type") == "tool_result" and isinstance(block.get("tool_use_id"), str)]
        if not parts and isinstance(content, str): parts = [{"type": "text", "text": content[:PROMPT_MARK_LIMIT]}]
        elif not parts:
            parts = [{"type": "text", "text": block["text"][:PROMPT_MARK_LIMIT]} if isinstance(block.get("text"), str) else {"type": block["type"]}
                     for block in blocks if isinstance(block.get("text"), str) or block.get("type") in PROMPT_ATTACHMENTS]
    kept = {**prompt_provenance(record), **{key: record[key] for key in ("type", "uuid", "parentUuid", "timestamp", "isSidechain") if key in record}}
    kept.update((key, record[key]) for key in ("effort", "perTurnEffort") if isinstance(record.get(key), str) and len(record[key]) <= MODEL_NAME_LIMIT)
    kept["message"] = {"content": parts}
    if isinstance(message.get("id"), str): kept["message"]["id"] = message["id"]
    if isinstance(message.get("model"), str) and len(message["model"]) <= MODEL_NAME_LIMIT: kept["message"]["model"] = message["model"]
    usage = message.get("usage") if isinstance(message.get("usage"), dict) else {}
    numbers = {"output_tokens": usage["output_tokens"]} if type(usage.get("output_tokens")) is int else {}
    if usage.get("speed") in ("fast", "standard"): numbers["speed"] = usage["speed"]
    if numbers: kept["message"]["usage"] = numbers
    return kept

def subagent_folder(transcript):
    """A descriptor of <session>/subagents beside a transcript named <session>.jsonl: each folder is opened within the one
    before it and never through a link, so the descent stays inside the transcript's own folder."""
    session = os.path.basename(transcript)[:-len(".jsonl")]
    if not transcript.endswith(".jsonl") or not SAFE_ID.fullmatch(session): raise ValueError("Not a Claude session transcript.")
    descriptor = os.open(os.path.dirname(transcript), os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        for name in (session, "subagents"):
            child = os.open(name, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW, dir_fd=descriptor)
            os.close(descriptor)
            descriptor = child
    except BaseException:
        os.close(descriptor)
        raise
    return descriptor

class SubagentReader:
    """One sub-agent's transcript, from where the last answer stopped, with the parent's bounded history window. It reads
    on only once everything it read before has been sent, a bounded step at a time, so many sub-agents cannot flood the
    connection."""
    def __init__(self, name):
        self.name = name
        self.offset, self.buffer, self.skipping, self.history_pending = 0, b"", False, False
        self.file_identity, self.file_size = None, 0
        self.outbox, self.reset, self.partial = [], True, False
        self.tool_use_id = None
        self.metadata_pending, self.unreadable = True, False

    def record(self, record):
        kept = compact_subagent_record(record)
        if kept is not None: self.outbox.append(kept)

    def read(self, source, limit=SUBAGENT_READ_LIMIT):
        """The bytes read: at most limit, and none while records read before wait to be sent."""
        size, replaced = follow_file(self, source)
        if replaced: self.partial, self.metadata_pending = self.skipping, True
        if self.outbox: return 0
        start = self.offset
        try: read_transcript(self, source, size, self.record, min(limit, SUBAGENT_READ_LIMIT))
        except Exception as error: self.unavailable(error)
        return self.offset - start

    def behind(self): return self.offset < self.file_size or bool(self.outbox)

    def unavailable(self, error):
        self.unreadable = True
        if isinstance(error, NotRegularFile) or getattr(error, "errno", None) in SUBAGENT_GONE_ERRORS:
            self.file_identity = None

    def metadata(self, folder):
        """Only the spawning tool's id leaves the host; metadata is optional, bounded and opened without following links."""
        if self.tool_use_id is not None and not self.metadata_pending: return
        try:
            with open_regular(self.name[:-len(".jsonl")] + ".meta.json", folder) as source:
                body = source.read(64 * 1024 + 1)
            if len(body) > 64 * 1024:
                self.tool_use_id = None
                return
            value = json.loads(body)
            tool_use_id = value.get("toolUseId") if isinstance(value, dict) else None
            self.tool_use_id = tool_use_id if isinstance(tool_use_id, str) and SAFE_ID.fullmatch(tool_use_id) else None
            self.metadata_pending = False
        except OSError as error:
            if error.errno in SUBAGENT_GONE_ERRORS: self.tool_use_id = None
        except (ValueError, TypeError, RecursionError): self.tool_use_id = None

def take_subagents(order):
    """The waiting records of the (id, reader) pairs in that order, up to one shared budget per answer. Each sub-agent
    whose file was found says whether it started over, whether its file's start was left out and whether records are
    still to come (behind); one whose file was never found is not mentioned."""
    answer, size = {}, 0
    for agent_id, reader in order:
        if reader.file_identity is None: continue
        batch, size = take_batch(reader.outbox, size, SUBAGENTS_BUDGET)
        answer[agent_id] = {"records": batch, "reset": reader.reset,
                            "partial": reader.partial or (reader.unreadable and not reader.reset), "behind": reader.unreadable or reader.behind()}
        if reader.tool_use_id is not None: answer[agent_id]["toolUseId"] = reader.tool_use_id
        reader.reset = False
    return answer

class ClaudeTranscriptReader:
    """Follow the transcript named by Claude's hooks, with bounded history and the same response budget as Codex."""
    def __init__(self, filename, since):
        self.filename, self.since = filename, since
        self.offset, self.buffer, self.skipping = 0, b"", False
        self.file_identity, self.file_size, self.history_pending = None, 0, True
        self.outbox, self.reset = [], True
        self.subagents, self.subagent_turn = {}, 0

    def record(self, record, work_only=False):
        kept = compact_claude_record(record)
        if kept is not None:
            if work_only: kept["workOnly"] = True
            self.outbox.append(kept)

    def read(self):
        try: source = open(self.filename, "rb")
        except FileNotFoundError: return
        with source:
            size, replaced = follow_file(self, source)
            if replaced: self.work_history, self.history_pending = CompletionHistory(self.offset), True
            if not self.work_history.read(source, lambda record: self.record(record, True)): return
            read_transcript(self, source, size, self.record)

    def take(self): return take_records(self)

    def read_subagents(self, ids):
        """The records of the sub-agents asked for (ids the other computer took from this transcript's launch results),
        read in this session's subagents folder; the ones no longer asked for are dropped. Each answer starts with the
        next of them, so a busy one cannot take every answer's reading and budget."""
        self.subagents = dict((agent_id, self.subagents.get(agent_id) or SubagentReader("agent-%s.jsonl" % agent_id)) for agent_id in ids)
        order = list(self.subagents.items())
        if not order: return {}
        turn = self.subagent_turn % len(order)
        self.subagent_turn += 1
        order = order[turn:] + order[:turn]
        for _agent_id, reader in order: reader.unreadable = False
        try: folder = subagent_folder(self.filename)
        except Exception as error:
            for _agent_id, reader in order: reader.unavailable(error)
            return take_subagents(order)
        budget = SUBAGENTS_READ_BUDGET
        try:
            for _agent_id, reader in order:
                # One file that cannot be read (gone, a link, a stale handle) leaves the others and the transcript be.
                try:
                    with open_regular(reader.name, folder) as source: budget -= reader.read(source, budget)
                except Exception as error: reader.unavailable(error)
                if reader.file_identity is not None: reader.metadata(folder)
        finally: os.close(folder)
        return take_subagents(order)

class CodexActivityReader:
    """Incrementally read the interactive parent's records: its lifecycle, and (compacted) what the reading view shows."""
    def __init__(self, root, home, since, thread_id=None):
        self.root, self.home, self.since = root, home, since
        self.thread_id = thread_id
        self.filename, self.snapshot = None, None
        self.offset, self.buffer, self.skipping, self.next_discovery = 0, b"", False, 0
        self.file_identity, self.file_size, self.history_pending = None, 0, True
        # Records for the other computer, and whether its conversation starts over (a new file, or the file replaced).
        self.outbox, self.reset = [], False

    def take(self):
        return take_records(self)

    def discover(self):
        if time.monotonic() < self.next_discovery: return
        self.next_discovery = time.monotonic() + 2
        candidates = []
        for modified, filename in rollout_files(self.home, self.thread_id):
            modified *= 1000
            if self.thread_id or modified >= self.since - 2000: candidates.append((modified, filename))
        for _, filename in sorted(candidates, reverse=True):
            if filename == self.filename: return
            try:
                record = first_record(filename)
                meta = record.get("payload", {})
                if record.get("type") != "session_meta" or meta.get("source", "cli") not in ("cli", "vscode"): continue
                if os.path.realpath(meta.get("cwd", "")) != os.path.realpath(self.root) or not re.fullmatch(r"[a-fA-F0-9-]{36}", meta.get("id", "")): continue
                # The id the terminal title showed may be cut short (Codex caps its title): it is how the id begins.
                if self.thread_id and not meta.get("id", "").lower().startswith(self.thread_id.lower()): continue
                self.filename = filename
                self.file_identity, self.history_pending = None, True
                self.snapshot = {"threadId": meta["id"], "turnId": None, "state": "unknown", "updatedAt": 0}
                self.outbox, self.reset = [], True
                return
            except (OSError, ValueError, TypeError): pass

    def record(self, record, work_only=False):
        compact = compact_record(record)
        if compact is not None:
            if work_only: compact["workOnly"] = True
            self.outbox.append(compact)
            if len(self.outbox) > 20000:
                del self.outbox[:len(self.outbox) - 20000]
                if getattr(self, "work_history", None): self.work_history.uncertain = True
        if work_only or record.get("type") != "event_msg": return
        item = record.get("payload", {})
        kind, turn = item.get("type"), item.get("turn_id")
        updated = record_time(record.get("timestamp"))
        if kind in ("task_started", "turn_started") and isinstance(turn, str) and turn:
            self.snapshot.update(turnId=turn, state="working", updatedAt=updated)
        elif kind in ("task_complete", "turn_completed", "turn_aborted", "turn_interrupted"):
            if not self.snapshot["turnId"] or turn and turn != self.snapshot["turnId"]: return
            self.snapshot.update(state="complete" if kind in ("task_complete", "turn_completed") else "interrupted", updatedAt=updated)

    def read(self):
        if not self.filename or self.snapshot["state"] != "working": self.discover()
        if not self.filename: return None
        with open(self.filename, "rb") as source:
            stat = os.fstat(source.fileno())
            size, identity = stat.st_size, (stat.st_dev, stat.st_ino)
            if self.file_identity != identity or size < self.file_size:
                self.offset, self.skipping = transcript_window(size)
                self.work_history = CompletionHistory(self.offset)
                self.buffer, self.history_pending = b"", True
                self.snapshot.update(turnId=None, state="unknown", updatedAt=0)
                self.outbox, self.reset = [], True
            self.file_identity, self.file_size = identity, size
            if not self.work_history.read(source, lambda record: self.record(record, True)): return None
            read_transcript(self, source, size, self.record)
            return dict(self.snapshot) if self.offset >= size else None

# Marked lines, because a login shell's startup files may print anything before them.
TOOL_LOOKUP = r'''printf '\nAGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=%s\nAGENTRIX_AGY=%s\nAGENTRIX_NODE=%s\nAGENTRIX_PATH=%s\n' "$(type -P codex)" "$(type -P agy)" "$(type -P node)" "$PATH"'''

NATIVE_PROCESS = {"codex": ("Codex", False), "agy": ("agy", True)}

def login_tools(env):
    """Resolve the remote tools and their PATH from the same login shell."""
    # SSH's command shell does not load the login/interactive PATH used by nvm and volta. An npm Codex is a
    # "#!/usr/bin/env node" script whose node is on that PATH only, so the app-server must start with it too.
    # Bytes, not text: without LANG, Python 3.6 decodes as ASCII and one Chinese character a startup file prints would
    # fail. os.fsdecode hands the names to Popen, which encodes them back to the same bytes under any locale.
    result = subprocess.run(["/bin/bash", "-lic", TOOL_LOOKUP], env=dict(env),
        stdin=subprocess.DEVNULL, start_new_session=True,
        stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=15)
    keys = (b"AGENTRIX_LOOKUP_VERSION", b"AGENTRIX_CODEX", b"AGENTRIX_AGY", b"AGENTRIX_NODE", b"AGENTRIX_PATH")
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


def agy_error(code, message):
    error = ValueError(message)
    error.code = code
    return error

def resolve_agy(env, minimum, tools=None):
    tools = login_tools(env) if tools is None else tools
    login_path = tools.get("AGENTRIX_PATH") or env.get("PATH", "")
    preferred = login_executable(tools, "AGENTRIX_AGY")
    candidates = [preferred] if preferred else []
    candidates.extend(os.path.abspath(os.path.join(folder, "agy")) for folder in login_path.split(os.pathsep) if folder)
    candidates.append(os.path.join(os.path.expanduser("~"), ".local", "bin", "agy"))
    for file in candidates:
        directories = (os.path.dirname(file), os.path.dirname(os.path.realpath(file)))
        if any(os.path.exists(os.path.join(folder, ".agentrix-shims")) for folder in directories): continue
        if os.path.isfile(file) and os.access(file, os.X_OK): break
    else:
        raise agy_error("agy_cli_required", "Antigravity CLI (agy) was not found on the remote login PATH.")
    launch_env = dict(env, PATH=login_path, AGY_CLI_DISABLE_AUTO_UPDATE="true")
    version = subprocess.Popen([file, "--version"], env=launch_env, stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, start_new_session=True)
    try:
        stdout, _ = version.communicate(timeout=8)
    except subprocess.TimeoutExpired:
        try: os.killpg(version.pid, signal.SIGKILL)
        except ProcessLookupError: pass
        version.communicate()
        raise agy_error("agy_cli_outdated", "Could not determine the remote Antigravity CLI version.") from None
    found = re.search(br"\b[0-9]+\.[0-9]+\.[0-9]+\b", stdout)
    if version.returncode or not found or tuple(map(int, found.group().split(b"."))) < tuple(map(int, minimum.split("."))):
        raise agy_error("agy_cli_outdated", "Remote Antigravity CLI %s or later is required." % minimum)
    return file, launch_env

def check_agy_role_server(cwd):
    try:
        with open(os.path.join(cwd, ".agents", "mcp_config.json"), encoding="utf-8-sig") as source:
            config = json.load(source)
        names = config.get("mcpServers") if isinstance(config, dict) else None
    except (OSError, ValueError):
        return
    if isinstance(names, dict) and any(name.lower() == "agentrix_role" for name in names):
        raise agy_error("agy_role_server_conflict", "The remote project MCP server agentrix_role conflicts with Agentrix role tools.")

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
                    with os.fdopen(descriptor, "w", encoding="utf-8") as target: target.write(body)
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
    def __init__(self, emit, accounts=None):
        self.emit = emit
        self.root = None
        self.temp = None
        self.allow_background_tasks = False
        self.claude_lead = None
        self.guide = None
        self.dispatch_source = None
        self.dispatch_note = None
        self.dispatch_error = None
        self.dispatch_lease = None
        self.dispatch_login = None
        self.dispatch_server = None
        self.dispatch_halt = threading.Event()
        self.dispatch_ack_lock = threading.Lock()
        self.guide_state_dir = None
        self.guide_leases = {}
        self.reference_lease_next = 0
        self.launch_note_ready = threading.Event()
        self.launch_note_sequence = None
        self.master = None
        self.child = None
        self.stopping = False
        self.sequence = 0
        self.sequence_lock = threading.Lock()
        self.codex_home = os.environ.get("CODEX_HOME", os.path.expanduser("~/.codex"))
        self.claude_home = os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude")
        self.claude_route = None
        self.claude_fast_home = None
        self.claude_accounts = accounts or RemoteClaudeAccounts()
        self.uploads = {}
        self.activity_reader = None
        self.claude_reader = None
        self.activity_lock = threading.Lock()
        self.codex_processes = {}
        self.native_processes = {"codex": self.codex_processes, "agy": {}}
        # Its channel opens in a thread of its own (main): a shutdown that arrives meanwhile waits for the shell.
        self.lock = threading.RLock()

    def codex_status(self, since, thread_id=None):
        if not isinstance(since, (int, float)) or since <= 0: raise ValueError("无效的会话时间。")
        with self.activity_lock:
            if thread_id is not None and not re.fullmatch(r"[a-fA-F0-9]{8}-[a-fA-F0-9-]{8,27}", thread_id): raise ValueError("无效的会话标识。")
            if self.activity_reader is None or self.activity_reader.since != since or self.activity_reader.thread_id != thread_id:
                self.activity_reader = CodexActivityReader(self.coding_root, self.codex_home, since, thread_id)
            # The lifecycle snapshot (None while history is still being read), with the conversation's records.
            snapshot = self.activity_reader.read()
            return {"snapshot": snapshot, **self.activity_reader.take()}

    def codex_open(self, process_id):
        return self.native_open("codex", process_id)

    def agy_open(self, process_id, purpose, minimum):
        if purpose not in ("session", "history", "catalog") or not isinstance(minimum, str) or not re.fullmatch(r"[0-9]{1,6}(?:\.[0-9]{1,6}){2}", minimum):
            raise ValueError("Invalid remote Antigravity launch options.")
        executable, env = resolve_agy(self.agent_env, minimum, self.dispatch_login)
        if purpose == "session" and (self.claude_lead or {}).get("conductor") and self.role_server("agy"):
            check_agy_role_server(self.coding_root)
        return self.native_open("agy", process_id, ([executable, "acp"], env), catalog=purpose == "catalog")

    def native_open(self, agent, process_id, launch=None, catalog=False):
        if not isinstance(process_id, str) or not re.fullmatch(r"[\w-]{1,160}", process_id): raise ValueError("无效的远程进程标识。")
        processes = self.native_processes[agent]
        label, reap_descendants = NATIVE_PROCESS[agent]
        with self.lock:
            if self.stopping or process_id in processes: raise ValueError("远程进程已关闭或已经启动。")
            if processes: raise ValueError("远程 %s 进程数量已达上限。" % label)
        if launch is None:
            executable, login = resolve_codex(self.agent_env, tools=self.dispatch_login) if self.dispatch_login is not None else resolve_codex(self.agent_env)
            launch = [executable, "app-server", "--listen", "stdio://"], dict(self.agent_env, **login)
        argv, environment = launch
        with self.lock:
            if self.stopping or process_id in processes: raise ValueError("远程进程已关闭或已经启动。")
            if processes and reap_descendants: raise ValueError("远程 %s 进程数量已达上限。" % label)
            profile = tempfile.mkdtemp(prefix="agy-catalog-", dir=self.temp) if catalog else None
            try:
                child = subprocess.Popen(argv + (["--gemini-dir", profile] if profile else []), cwd=self.coding_root,
                    env=environment, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                    start_new_session=os.name == "posix")
            except Exception:
                if profile: shutil.rmtree(profile, ignore_errors=True)
                raise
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
            if reap_descendants and os.name == "posix":
                try: os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError: pass
            if profile: shutil.rmtree(profile, ignore_errors=True)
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
            if os.name == "posix":
                try: os.killpg(child.pid, signal.SIGKILL)
                except ProcessLookupError: pass
            else: child.kill()
            child.wait(timeout=3)
        return {}

    def claude_status(self, path, since, subagents=None):
        if not isinstance(path, str) or not os.path.isabs(path) or len(path) > 4096 or "\0" in path: raise ValueError("Invalid Claude transcript path.")
        if not isinstance(since, (int, float)) or since <= 0: raise ValueError("Invalid session time.")
        projects = os.path.realpath(os.path.join(self.claude_home, "projects"))
        filename = os.path.realpath(path)
        if filename == projects or os.path.commonpath([projects, filename]) != projects: raise ValueError("Claude transcript lies outside the projects folder.")
        # An id that could name anything but a file in the subagents folder is left out, not an error for the transcript.
        ids = [agent_id for agent_id in subagents if isinstance(agent_id, str) and SAFE_ID.fullmatch(agent_id)][:SUBAGENT_LIMIT] if isinstance(subagents, list) else []
        with self.activity_lock:
            if self.claude_reader is None or self.claude_reader.filename != filename or self.claude_reader.since != since:
                self.claude_reader = ClaudeTranscriptReader(filename, since)
            self.claude_reader.read()
            answer = self.claude_reader.take()
            # A reset answer replaces the history those ids came from: the sub-agents asked for again start over.
            if not ids or answer["reset"]: self.claude_reader.subagents = {}
            else:
                # The transcript's records are taken already and go with this answer whatever reading the sub-agents
                # meets (a host without descriptor-relative opens, a stale handle): it costs only their records.
                try: answer["subagents"] = self.claude_reader.read_subagents(ids)
                except Exception: answer["subagents"] = {}
            return answer

    def claude_account(self):
        route = self.claude_route
        if self.stopping: return {"state": "skipped", "reason": "cancelled"}
        result = self.claude_accounts.read(route, self.coding_root)
        return result if not self.stopping and route is self.claude_route else {"state": "skipped", "reason": "cancelled"}

    def claude_fast_settings(self, message):
        token, confirmed, target = message.get("token"), message.get("confirmed"), message.get("target")
        with FAST_SETTINGS_LOCK:
            now = time.monotonic()
            for key, (_, _, _, _, until) in list(FAST_SETTINGS_PENDING.items()):
                if until <= now: del FAST_SETTINGS_PENDING[key]
            if isinstance(token, str) and type(confirmed) is bool:
                run = FAST_SETTINGS_PENDING.get(token)
                if run is None or run[0] is not self: raise ValueError(FAST_SETTINGS_ERROR)
                del FAST_SETTINGS_PENDING[token]
                _, filename, before, target, _ = run
                if confirmed: restore_fast_settings(filename, before, target)
                return None
            folder = self.claude_fast_home
            if type(target) is not bool or not folder or self.stopping: raise ValueError(FAST_SETTINGS_ERROR)
            filename = os.path.join(os.path.realpath(folder), "settings.json")
            if any(run[1] == filename for run in FAST_SETTINGS_PENDING.values()): raise ValueError(FAST_SETTINGS_ERROR)
            before, token = read_fast_settings(filename), os.urandom(16).hex()
            FAST_SETTINGS_PENDING[token] = (self, filename, before, target, now + 90)
            return token

    def initialize(self, config):
        self.allow_background_tasks = config.get("allowBackgroundTasks") is True
        self.claude_lead = config.get("claudeLead")
        self.root = os.path.realpath(os.path.expanduser(config["path"]))
        if not os.path.isdir(self.root): raise ValueError("远程项目目录不存在或不是文件夹。")
        self.coding_root = os.path.realpath(os.path.expanduser(config.get("codingPath") or self.root))
        if not os.path.isdir(self.coding_root): raise ValueError("上次工作的远程目录已不存在。")
        self.token = config["token"]
        self.project_id = config["projectId"]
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
        return {"root": self.root, "branch": branch, "platform": sys.platform}

    def resolve(self, relative=""):
        if not isinstance(relative, str) or len(relative) > 4096 or "\0" in relative or "\\" in relative or os.path.isabs(relative) or ".." in relative.split("/"): raise ValueError("无效的远程文件路径。")
        filename = os.path.realpath(os.path.join(self.root, relative))
        if os.path.commonpath([self.root, filename]) != self.root: raise ValueError("该链接指向远程项目目录之外。")
        return filename

    def metadata(self, relative):
        filename = self.resolve(relative)
        info = os.stat(filename)
        return {"path": relative, "name": os.path.basename(filename), "size": info.st_size, "modifiedAt": int(info.st_mtime * 1000), "realPath": os.path.relpath(filename, self.root).replace(os.sep, "/"), "directory": stat.S_ISDIR(info.st_mode), "file": stat.S_ISREG(info.st_mode), "link": os.path.islink(os.path.join(self.root, relative))}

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

    def git(self, action, value=None):
        if action not in ("status", "history", "files", "diff", "apply"): raise ValueError("无效的 Git 请求。")
        # The Git panel reads porcelain v2 status (Git 2.11) and ISO dates (2.2). An older Git, such as CentOS 7's
        # 1.8.3, is named instead of failing on an option it does not know.
        version = self.git_version()
        if version and version < (2, 11): raise ValueError("远程 Git 版本 %s 太旧，Git 面板需要 2.11 或更高版本。" % ".".join(str(part) for part in version))
        if action == "history" and (type(value) is not int or not 0 <= value <= 100000): raise ValueError("无效的历史页码。")
        if action == "files" and (not isinstance(value, str) or not re.fullmatch(r"(?:[a-fA-F0-9]{40}|[a-fA-F0-9]{64})", value)): raise ValueError("无效的提交标识。")
        if action == "diff":
            target = value.get("path") if isinstance(value, dict) else None
            if not isinstance(target, str) or not target or len(target) > 4096 or "\0" in target or "\\" in target or target.startswith("/") or ".." in target.split("/"): raise ValueError("无效的文件路径。")
        if action == "apply" and (not isinstance(value, dict) or not isinstance(value.get("patch"), str) or not value["patch"] or len(value["patch"]) > 1024 * 1024): raise ValueError("无效的补丁。")
        env = {key: val for key, val in os.environ.items() if key.upper() not in ("GIT_DIR", "GIT_WORK_TREE", "GIT_INDEX_FILE", "GIT_COMMON_DIR", "GIT_NAMESPACE", "GIT_OBJECT_DIRECTORY", "GIT_ALTERNATE_OBJECT_DIRECTORIES")}
        env.update(GIT_OPTIONAL_LOCKS="0", GIT_TERMINAL_PROMPT="0", GIT_NO_LAZY_FETCH="1", LC_ALL="C")
        # text: a patch for git's standard input. ok: exit codes whose output is still wanted.
        # cwd: the folder git runs in (given this way, not as -C, which CentOS 7's git 1.8.3 does not know).
        def run(args, text=None, ok=(0,), cwd=None):
            # Spool subprocess output to temporary files so a large worktree does
            # not build an unbounded Python/JSON buffer. Both files close on error.
            with tempfile.TemporaryFile() as output, tempfile.TemporaryFile() as error:
                try:
                    result = subprocess.run(["git", "--no-pager", "-c", "core.fsmonitor=false", "-c", "log.showSignature=false", "-c", "color.ui=false", "-c", "i18n.logOutputEncoding=UTF-8"] + args, cwd=cwd or self.root, stdout=output, stderr=error, env=env, timeout=8, input=None if text is None else text.encode("utf-8"))
                except FileNotFoundError: raise ValueError("远程主机未找到 Git。")
                except subprocess.TimeoutExpired: raise ValueError("远程 Git 读取超时，请稍后重试。")
                if output.tell() > 1024 * 1024: raise ValueError("Git 结果过大，请缩小项目范围后重试。")
                if result.returncode not in ok:
                    error.seek(0)
                    raise ValueError(error.read(2400).decode("utf-8", "replace").strip()[:600])
                output.seek(0)
                return output.read(1024 * 1024).decode("utf-8", "replace")
        try:
            prefix = re.sub(r"\r?\n$", "", run(["rev-parse", "--show-prefix"]))
            if action == "status": data = run(["status", "--porcelain=v2", "-z", "--branch", "--untracked-files=all", "--ignore-submodules=none", "--", "."])
            elif action == "history":
                try: data = run(["log", "--topo-order", "-z", "--format=%H%x00%P%x00%an%x00%aI%x00%D%x00%s", "--max-count=41", "--skip=" + str(value)] + (["--full-history", "--", "."] if prefix else ["--"]))
                except ValueError as error:
                    # No commits yet: new Git says so, Git before 2.24 calls HEAD a bad revision.
                    if "does not have any commits yet" in str(error) or "bad default revision" in str(error): data = ""
                    else: raise
            elif action == "diff":
                options = ["--no-color", "--no-ext-diff", "--no-textconv"] + self.no_relative() + ["-U3"]
                if value.get("untracked") is True:
                    # Nothing in the index to compare with: against nothing, from the top of the repository
                    # so the header names the file the way every other patch does.
                    top = re.sub(r"\r?\n$", "", run(["rev-parse", "--show-toplevel"]))
                    data = run(["diff", "--no-index"] + options + ["--", "/dev/null", prefix + value["path"]], ok=(0, 1), cwd=top)
                else: data = run(["diff"] + (["--cached"] if value.get("staged") is True else []) + options + ["--", value["path"]])
            elif action == "apply":
                run(["apply"] + (["-R"] if value.get("reverse") is True else []) + (["--cached"] if value.get("cached") is True else []) + ["--whitespace=nowarn", "-"], text=value["patch"])
                data = ""
            else:
                parents = run(["show", "-s", "--format=%P", value + "^{commit}", "--"]).strip().split()
                args = ["diff"] + self.no_relative() + ["--name-status", "-z", "--no-ext-diff", "--no-textconv", "-M", parents[0], value, "--", "."] if parents else ["diff-tree", "--root"] + self.no_relative() + ["--no-commit-id", "-r", "--name-status", "-z", "--no-ext-diff", "--no-textconv", value, "--", "."]
                data = run(args)
            value = {"repository": True, "prefix": prefix, "output": data}
            if len(json.dumps(value, ensure_ascii=True)) > MAX_MESSAGE - 256: raise ValueError("Git 结果过大，请缩小项目范围后重试。")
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
            if os.path.lexists(target): raise ValueError("已存在同名文件。")
            if os.path.islink(source) or not os.path.isdir(source):
                os.link(source, target, follow_symlinks=False)
                os.unlink(source)
            else: os.rename(source, target)
        return {"path": os.path.relpath(target, self.root).replace(os.sep, "/")}

    def remove(self, relative):
        filename = self.entry_path(relative)
        if os.path.islink(filename) or not os.path.isdir(filename): os.unlink(filename)
        else: shutil.rmtree(filename)
        return True

    def start_upload(self, relative, name, size):
        if type(size) is not int or size < 0 or size > 9007199254740991: raise ValueError("无效的文件大小。")
        parent = self.resolve(relative)
        name = self.unique_name(parent, self.name(name))
        descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-upload-", dir=parent)
        identity = os.urandom(16).hex()
        self.uploads[identity] = {"file": os.fdopen(descriptor, "wb"), "temporary": temporary, "target": os.path.join(parent, name), "size": size, "written": 0}
        return {"id": identity}

    # A picture pasted for the agent here: the CLI on this machine cannot read the other computer's clipboard (no
    # display to reach), so the picture comes over as a file in this machine's temporary folder, and its absolute path
    # goes with the message for the agent to open. A week later the next one clears it away.
    def start_image(self, extension, size):
        if extension not in ("png", "jpg", "webp", "gif"): raise ValueError("只能附加 PNG、JPEG、WebP 或 GIF 图片。")
        if type(size) is not int or size <= 0 or size > 25 * 1024 * 1024: raise ValueError("图片太大（超过 25 MB），请压缩后再粘贴。")
        folder = os.path.join(tempfile.gettempdir(), "agentrix-images-" + str(os.getuid()))
        os.makedirs(folder, mode=0o700, exist_ok=True)
        if os.path.islink(folder) or os.stat(folder).st_uid != os.getuid(): raise ValueError("临时图片目录不安全。")
        cutoff = time.time() - 7 * 86400
        for name in os.listdir(folder):
            try:
                existing = os.path.join(folder, name)
                if os.lstat(existing).st_mtime < cutoff: os.unlink(existing)
            except OSError: pass
        target = os.path.join(folder, time.strftime("%Y%m%d-%H%M%S-") + os.urandom(4).hex() + "." + extension)
        descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-upload-", dir=folder)
        identity = os.urandom(16).hex()
        self.uploads[identity] = {"file": os.fdopen(descriptor, "wb"), "temporary": temporary, "target": target, "size": size, "written": 0, "absolute": True}
        return {"id": identity}

    def upload_chunk(self, identity, offset, data):
        upload = self.uploads[identity]
        chunk = base64.b64decode(data, validate=True)
        if offset != upload["written"] or len(chunk) > MAX_READ or upload["written"] + len(chunk) > upload["size"]: raise ValueError("上传数据位置不正确。")
        upload["file"].write(chunk); upload["written"] += len(chunk)
        return True

    def finish_upload(self, identity):
        upload = self.uploads[identity]
        if upload["written"] != upload["size"]: raise ValueError("文件尚未完整上传。")
        upload["file"].flush(); os.fsync(upload["file"].fileno()); upload["file"].close()
        # A hard link installs a completed file atomically without overwriting
        # anything created by another process during the transfer.
        os.link(upload["temporary"], upload["target"])
        os.unlink(upload["temporary"]); del self.uploads[identity]
        if upload.get("absolute"): return {"path": upload["target"]}
        return {"path": os.path.relpath(upload["target"], self.root).replace(os.sep, "/")}

    def cancel_upload(self, identity):
        upload = self.uploads.pop(identity, None)
        if upload:
            upload["file"].close()
            try: os.unlink(upload["temporary"])
            except OSError: pass
        return True

    def directory(self, relative, offset):
        if type(offset) is not int or offset < 0: raise ValueError("无效的目录页码。")
        with os.scandir(self.resolve(relative)) as iterator:
            entries = [{"name": entry.name, "path": "/".join(filter(None, [relative, entry.name])), "kind": "link" if entry.is_symlink() else "directory" if entry.is_dir() else "file"} for entry in iterator]
        entries.sort(key=lambda entry: (entry["kind"] != "directory", entry["name"].casefold()))
        return {"path": relative, "entries": entries[offset:offset + 200], "total": len(entries), "nextOffset": offset + 200 if offset + 200 < len(entries) else None}

    def read(self, relative, offset, length):
        if type(offset) is not int or offset < 0 or type(length) is not int or not 0 <= length <= MAX_READ: raise ValueError("无效的文件读取范围。")
        filename = self.resolve(relative)
        with open(filename, "rb") as source:
            if not stat.S_ISREG(os.fstat(source.fileno()).st_mode): raise ValueError("只能预览普通文件。")
            source.seek(offset)
            return base64.b64encode(source.read(length)).decode("ascii")

    def document(self, filename, length):
        """A Markdown file an agent wrote anywhere on this computer (its memory, a note in a temporary folder), for the
        reading view's card and popup on the other computer: only Markdown, only a regular file, at most 2 MB of it."""
        if not isinstance(filename, str) or not filename.startswith("/") or "\0" in filename or not filename.lower().endswith((".md", ".markdown", ".mdx")): raise ValueError("只能预览 Markdown 文件。")
        if type(length) is not int or length < 0: raise ValueError("无效的文件读取范围。")
        with open(filename, "rb") as source:
            info = os.fstat(source.fileno())
            if not stat.S_ISREG(info.st_mode): raise ValueError("只能预览 Markdown 文件。")
            data = source.read(min(length, 2 * 1024 * 1024))
        return {"size": info.st_size, "modifiedAt": int(info.st_mtime * 1000), "data": base64.b64encode(data).decode("ascii")}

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

    def preview(self, relative, page_index):
        if type(page_index) is not int or page_index < 0: raise ValueError("无效的文件页码。")
        meta = self.metadata(relative)
        if not meta["file"]: raise ValueError("只能预览普通文件。")
        base = {key: meta[key] for key in ("path", "name", "size", "modifiedAt")}
        base["revision"] = self.file_revision(os.stat(self.resolve(relative)))
        extension = os.path.splitext(relative)[1].lower()
        with open(self.resolve(relative), "rb") as source:
            prefix = source.read(64)
            mime = image_type(prefix) or IMAGE_TYPES.get(extension)
            if mime: return dict(base, kind="image", mimeType=mime)
            if extension in VIDEO_TYPES: return dict(base, kind="video", mimeType=VIDEO_TYPES[extension])
            encoding, bom = "utf-8", 0
            if prefix.startswith(b"\xff\xfe"): encoding, bom = "utf-16le", 2
            elif prefix.startswith(b"\xfe\xff"): encoding, bom = "utf-16be", 2
            elif prefix.startswith(b"\xef\xbb\xbf"): bom = 3
            count = max(1, (meta["size"] - bom + PAGE_BYTES - 1) // PAGE_BYTES)
            index = min(page_index, count - 1)
            start = bom + index * PAGE_BYTES
            end = min(meta["size"], start + PAGE_BYTES)
            read_start = max(bom, start - 2)
            source.seek(read_start)
            data = source.read(max(0, min(meta["size"], end + 4) - read_start))
            # Match local paging: adjacent pages move past the same character or CRLF pair.
            def boundary(position):
                offset = max(0, min(len(data), position - read_start))
                if encoding == "utf-8":
                    while offset < len(data) and data[offset] & 0xc0 == 0x80: offset += 1
                    if 0 < offset < len(data) and data[offset - 1:offset + 1] == b"\r\n": offset += 1
                elif offset >= 2 and offset + 1 < len(data):
                    order = "little" if encoding == "utf-16le" else "big"
                    unit = int.from_bytes(data[offset:offset + 2], order)
                    previous = int.from_bytes(data[offset - 2:offset], order)
                    if 0xdc00 <= unit <= 0xdfff and 0xd800 <= previous <= 0xdbff: offset += 2
                    elif previous == 13 and unit == 10: offset += 2
                return offset
            byte_start, byte_end = boundary(start), boundary(end)
            page = data[byte_start:byte_end]
            if encoding == "utf-8" and b"\0" in page: return dict(base, kind="unsupported", reason="二进制文件不支持文本预览。")
            try: content = page.decode(encoding)
            except UnicodeError: return dict(base, kind="unsupported", reason="此文件的编码不支持预览。")
            return dict(base, kind="html" if extension in (".html", ".htm") else "markdown" if extension in (".md", ".markdown", ".mdown", ".mkd") else "text", content=content, page={"index": index, "count": count, "byteStart": read_start + byte_start, "byteEnd": read_start + byte_end, "encoding": encoding})

    @staticmethod
    def file_revision(info):
        return "%s:%s:%s:%s:%s" % (info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns)

    def save_file(self, relative, page_index, revision, data):
        content_bytes = base64.b64decode(data, validate=True)
        if len(content_bytes) > 1024 * 1024: raise ValueError("本次编辑内容超过 1 MB，请分段保存。")
        content = content_bytes.decode("utf-8")
        preview = self.preview(relative, page_index)
        if preview["kind"] not in ("text", "html", "markdown"): raise ValueError("此文件不支持文本编辑。")
        if preview["revision"] != revision: raise ValueError("文件已被其他程序修改，请刷新后重新编辑，避免覆盖新内容。")
        filename = self.resolve(relative)
        temporary = None
        with open(filename, "r+b") as source:
            info, opened = os.stat(filename), os.fstat(source.fileno())
            if (info.st_dev, info.st_ino) != (opened.st_dev, opened.st_ino) or self.file_revision(info) != revision: raise ValueError("文件已变化，请刷新后重新编辑。")
            if "\r\n" in preview["content"]: content = re.sub(r"\r?\n", "\r\n", content)
            descriptor, temporary = tempfile.mkstemp(prefix=".agentrix-edit-", dir=os.path.dirname(filename))
            try:
                with os.fdopen(descriptor, "wb") as destination:
                    os.chmod(temporary, stat.S_IMODE(info.st_mode))
                    def copy_range(start, end):
                        source.seek(start)
                        remaining = end - start
                        while remaining:
                            chunk = source.read(min(65536, remaining))
                            if not chunk: raise ValueError("保存时文件发生变化，请刷新后重试。")
                            destination.write(chunk)
                            remaining -= len(chunk)
                    copy_range(0, preview["page"]["byteStart"])
                    destination.write(content.encode(preview["page"]["encoding"]))
                    copy_range(preview["page"]["byteEnd"], info.st_size)
                    destination.flush(); os.fsync(destination.fileno())
                source.close()
                if self.file_revision(os.stat(filename)) != revision: raise ValueError("文件已被其他程序修改，本次保存已取消。")
                os.replace(temporary, filename)
                temporary = None
            finally:
                if temporary and os.path.exists(temporary): os.unlink(temporary)
        return self.preview(relative, page_index)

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
        if guide is not None:
            note = note.replace("{AGENTRIX_ROUTING}", self.install_guide(guide))
        elif "{AGENTRIX_ROUTING}" in note:
            raise ValueError("Remote routing guide is missing.")
        if "{AGENTRIX_HANDOFF}" in note:
            note = note.replace("{AGENTRIX_HANDOFF}", self.write_handoff("", only_if_missing=True))
        if "{AGENTRIX_DISPATCH_NOTE}" in note:
            note = note.replace("{AGENTRIX_DISPATCH_NOTE}", self.install_dispatch())
        return note[:8000] if native or not set('"\\\n\r') & set(note) else ""

    def install_dispatch(self):
        if self.dispatch_note is not None: return self.dispatch_note
        try:
            files = dispatch_files(self.dispatch_source, self.dispatch_companions, self.dispatch_modules)
            node, login_path = self.dispatch_requirements()
            state = os.path.join(os.path.expanduser("~"), ".local", "state", "agentrix", "ssh-dispatch")
            filename, self.dispatch_lease = install_dispatch_files(state, files)
            bootstrap = os.path.join(self.temp, "dispatch.json")
            binding = {"pipeName": os.path.join(self.temp, "events.sock"), "sessionKey": self.token, "projectId": self.project_id}
            self.write_routing_file("dispatch.json", json.dumps(binding))
            env = {"PATH": login_path, "AGENTRIX_BOOTSTRAP": bootstrap, "AGENTRIX_SEATS": self.launch_seats,
                   "AGENTRIX_DISPATCH_DEPTH": "0", "AGENTRIX_REMOTE_ROLE_TOOLS": "1", "AGENTRIX_SSH_HANDOFF_FILE": self.handoff_path()}
            self.dispatch_server = {"command": node, "args": [filename, "mcp"], "env": env}
            command = " ".join(shlex.quote(word) for word in (node, filename))
            self.dispatch_note = "Dispatch helper: %s — start command-line workers through it (see the agent-dispatch rules)." % command
        except ValueError as error:
            self.dispatch_error = self.dispatch_unavailable(str(error))
        except OSError:
            self.dispatch_error = self.dispatch_unavailable("could not install the private remote helper")
        if self.dispatch_error: self.dispatch_note = self.dispatch_error
        return self.dispatch_note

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
        return "Agentrix role tools are unavailable over SSH (%s)." % reason

    def role_server(self, agent):
        if self.dispatch_server:
            return dict(self.dispatch_server, args=self.dispatch_server["args"] + [agent])

    def agy_usage(self):
        server = self.dispatch_server
        if not server or self.stopping: return None
        module = os.path.join(os.path.dirname(server["args"][0]), "electron", "features", "agy-acp", "usage-reader.cjs")
        if not os.path.isfile(module): return None
        # Keep the whole tool reply on the remote host. This script emits only validated numeric windows.
        script = """const { readUsageWindows } = require(process.argv[1]); const abort = new AbortController();
            process.once('SIGTERM', () => abort.abort());
            readUsageWindows({ signal: abort.signal, timeoutMs: 4000 })
              .then(windows => process.stdout.write(JSON.stringify(windows)), () => process.exitCode = 1);"""
        child = subprocess.Popen([server["command"], "-e", script, module], env=dict(self.agent_env, PATH=server["env"]["PATH"]),
            cwd=self.coding_root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL)
        try:
            stdout, _ = child.communicate(timeout=12)
            return json.loads(stdout.decode("utf-8")) if not child.returncode and not self.stopping and len(stdout) <= 16384 else None
        except subprocess.TimeoutExpired:
            child.terminate()
            try: child.communicate(timeout=3)
            except subprocess.TimeoutExpired:
                child.kill()
                child.communicate()
            return None
        except (ValueError, UnicodeError):
            return None

    def update_launch_note(self, sequence, note, guide):
        with self.lock, self.sequence_lock:
            if type(sequence) is not int or sequence != self.launch_note_sequence: raise ValueError("Agent launch changed.")
            try:
                if self.stopping: raise ValueError("Remote terminal is closed.")
                self.write_routing_file(LAUNCH_NOTE_FILE, self.startup_note(note, guide=guide))
            finally: self.launch_note_ready.set()

    def update_prompt_note(self, name, note):
        # What the running Claude Code is told with the owner's next prompt; an empty note withdraws it.
        if not self.temp: raise ValueError("No agent environment.")
        if not isinstance(note, str) or not note.strip():
            try: os.unlink(os.path.join(self.temp, name))
            except FileNotFoundError: pass
            return False
        if len(note) > 16384: raise ValueError("Invalid prompt note.")
        self.write_routing_file(name, note)
        return True

    def terminal_manifest(self):
        modules = getattr(self, "dispatch_modules", None)
        envelope = modules.get("shims/launchers.cjs", "") if isinstance(modules, dict) else ""
        prefix = "const terminalWire = "
        if envelope.startswith(prefix):
            return read_terminal_wire(envelope.partition("\n")[0][len(prefix):-1])

    def agent_environment(self, reading_note, native=False):
        document = self.terminal_manifest()
        wire = document["value"] if document else {}
        self.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.write_background_choice()
        self.write_claude_lead(self.claude_lead)
        lead = self.claude_lead or {}
        seat_map = lead.get("launchSeatsMap", lead.get("seatsMap"))
        encoded = encode_seat_map(seat_map if len(json.dumps(seat_map, separators=(",", ":")).encode("utf-8")) <= SEAT_MAP_LIMIT else None)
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
        if wire: self.write_routing_file("terminal-wire.json", json.dumps(wire))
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
            AGENTRIX_PYTHON=sys.executable, AGENTRIX_NOTIFY_FILE=notify_file, AGENTRIX_SOCKET=self.socket_path,
            AGENTRIX_NOTIFY_COMMAND=json.dumps([sys.executable, notify_file, "notify"]))
        env.pop("AGENTRIX_TOKEN", None)
        env["AGENTRIX_EVENT_TOKEN_FILE"] = os.path.join(self.temp, "event-token")
        if self.dispatch_login and self.dispatch_login.get("AGENTRIX_PATH"):
            env["AGENTRIX_LOGIN_PATH"] = self.dispatch_login["AGENTRIX_PATH"]
        env["AGENTRIX_CLAUDE_BACKGROUND_FILE"] = os.path.join(self.temp, "claude-background")
        env["AGENTRIX_CLAUDE_LEAD_FILE"] = os.path.join(self.temp, "dispatch.json.lead")
        env["AGENTRIX_SEATS"] = encoded if native else "null"
        if self.dispatch_server:
            server_env = self.dispatch_server["env"]
            for key in ("AGENTRIX_BOOTSTRAP", "AGENTRIX_REMOTE_ROLE_TOOLS", "AGENTRIX_SSH_HANDOFF_FILE"):
                if key in server_env: env[key] = server_env[key]
            if not native and wire:
                role = wire["claude"]["roleTools"]
                server = dict(self.role_server("claude"))
                server["type"] = role["type"]
                env["AGENTRIX_ROLE_TOOLS"] = role["prefix"] + json.dumps({role["table"]: {role["name"]: server}}, separators=(",", ":"))
                # A v0 launcher prints positional records. The Python fallback can read both manifest versions.
                if not document["legacy"]:
                    env["AGENTRIX_ROLE_NODE"] = server["command"]
                    env["AGENTRIX_ROLE_INTERCEPT"] = os.path.join(os.path.dirname(server["args"][0]), "electron", "shims", "intercept.cjs")
        elif self.dispatch_error and not native: env["AGENTRIX_ROLE_ERROR"] = self.dispatch_error
        # The note names where this terminal's handoff of earlier work is written on this computer (write_handoff).
        if reading_note: env["AGENTRIX_READING_NOTE"] = reading_note
        env["AGENTRIX_READING_NOTE_FILE"] = os.path.join(self.temp, LAUNCH_NOTE_FILE)
        for key in ("NO_COLOR", "NODE_DISABLE_COLORS"): env.pop(key, None)
        if env.get("FORCE_COLOR") == "0": env.pop("FORCE_COLOR", None)
        self.agent_env, self.agent_context = env, reading_note
        threading.Thread(target=self.events_loop, daemon=True).start()
        if self.dispatch_server or (native and self.guide_leases):
            threading.Thread(target=self.dispatch_replay_loop, daemon=True).start()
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
            if frame.get("id") != identity or frame.get("seq") != seq or not str(frame.get("type", "")).startswith("dispatch-"): continue
            with self.sequence_lock:
                self.sequence += 1
                frame.update(sessionKey=self.token, sequence=self.sequence)
                self.emit({"type": "event", "event": frame})

    def dispatch_replay_loop(self):
        while not self.dispatch_halt.wait(60):
            self.refresh_reference_leases()
            if self.dispatch_server: self.replay_dispatch()

    def write_background_choice(self):
        if self.temp:
            filename = os.path.join(self.temp, "claude-background")
            temporary = filename + ".tmp"
            with open(temporary, "w", encoding="utf-8") as output:
                output.write("1" if self.allow_background_tasks else "0")
            os.chmod(temporary, 0o600)
            os.replace(temporary, filename)

    def write_claude_lead(self, lead):
        text, lead_env = "", None
        if lead is not None and not isinstance(lead, dict): raise ValueError("Invalid Claude lead seat.")
        seat_map = lead.get("seatsMap") if lead is not None else None
        if seat_map is not None and not isinstance(seat_map, dict): raise ValueError("Invalid routing seat snapshot.")
        encoded = json.dumps(seat_map, separators=(",", ":"))
        if len(encoded.encode("utf-8")) > SEAT_MAP_LIMIT: raise ValueError("Routing seat snapshot too large.")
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
        self.write_routing_file("dispatch.json.seats", encode_seat_map(seat_map))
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
                    dispatch = event.get("type") == "room-message" or str(event.get("type", "")).startswith("dispatch-")
                    if dispatch:
                        if event.pop("sessionKey", None) != self.token or event.get("projectId") != self.project_id: return
                    else:
                        if event.pop("token", None) != self.token: return
                        read_wire_envelope(event, channel="shell")
                    # Remove next version. Older emitters can still be attached.
                    for old, new in (("codex-started", "agent-started"), ("codex-exited", "agent-exited")):
                        if event.get("type") == old: event["type"] = new
                    with self.sequence_lock:
                        route = event.pop("accountRoute", None)
                        if not dispatch and event.get("agent") == "claude":
                            # No credential values cross even the host-local socket. Never forward route paths to Agentrix.
                            valid = isinstance(route, dict) and set(route) == {"home", "configDir", "secureDir", "overridden"} and type(route["overridden"]) is bool
                            if valid and all(value is None or isinstance(value, str) and os.path.isabs(value) and len(value) <= 4096 and "\0" not in value
                                             for value in (route["home"], route["configDir"], route["secureDir"])) and route["home"]:
                                if self.claude_route != route: self.claude_route = route
                                self.claude_home = route["configDir"] or os.path.join(route["home"], ".claude")
                            else: self.claude_route = None
                            if event.get("type") == "agent-started":
                                # Use the environment that launched Claude, even if a later hook runs elsewhere.
                                self.claude_fast_home = self.claude_home if self.claude_route else None
                            elif event.get("type") == "agent-exited":
                                self.claude_fast_home = None
                        codex_home = event.pop("codexHome", None)
                        if event.get("type") in ("shell-prompt", "agent-started"):
                            if isinstance(codex_home, str) and os.path.isabs(codex_home): self.codex_home = codex_home
                            if isinstance(event.get("cwd"), str) and os.path.isabs(event["cwd"]): self.coding_root = event["cwd"]
                        self.sequence += 1
                        event.update(projectId=self.project_id, sessionKey=self.token, sequence=self.sequence)
                        needs_note = event.get("type") == "agent-started" and event.get("agent") == "claude"
                        if needs_note:
                            self.launch_note_sequence = self.sequence
                            self.launch_note_ready = ready = threading.Event()
                        self.emit({"type": "event", "event": event})
                    if event.get("type") == "agent-started":
                        if needs_note: ready.wait(4)
                        client.sendall(b"\n")
                except (OSError, ValueError): pass
        finally:
            slots.release()

    def terminal_loop(self):
        import select
        try:
            while not self.stopping:
                self.refresh_reference_leases()
                readable, _, _ = select.select([self.master], [], [], 0.5)
                if not readable: continue
                data = os.read(self.master, 32768)
                if not data: break
                self.emit({"type": "data", "data": base64.b64encode(data).decode("ascii")})
        except (OSError, ValueError): pass
        if not self.stopping:
            _, status = os.waitpid(self.child, 0)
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

    def stop(self):
        with self.lock:
            if self.stopping: return
            self.stopping = True
        self.dispatch_halt.set()
        with FAST_SETTINGS_LOCK:
            for token, run in list(FAST_SETTINGS_PENDING.items()):
                if run[0] is self: del FAST_SETTINGS_PENDING[token]
        for agent, processes in self.native_processes.items():
            for process_id in list(processes): self.codex_close(process_id, agent)
        for identity in list(self.uploads): self.cancel_upload(identity)
        if self.master is not None:
            try: os.close(self.master)
            except OSError: pass
        if self.child:
            try: os.killpg(self.child, signal.SIGHUP)
            except OSError: pass
        if hasattr(self, "listener"): self.listener.close()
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
    def __init__(self, name, write, accounts=None):
        self.worker = Worker(lambda message: write(dict(message, channel=name)), accounts)
        self.requests = concurrent.futures.ThreadPoolExecutor(max_workers=4)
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
            if (worker.claude_lead or {}).get("conductor"):
                agent = info.get("nativeAgent", "codex") if config.get("native") is True else "claude"
                server = worker.role_server(agent)
                if server: info["roleServer"] = server
            worker.emit({"type": "ready", "info": info})
        except Exception as error:
            worker.emit({"type": "error", "error": str(error)[:1000]})
            self.close()

    def receive(self, message):
        op, worker = message.get("op"), self.worker
        if op == "claude-background":
            # Ordered on the channel reader, before a later input starts another Claude.
            previous = worker.allow_background_tasks
            try:
                worker.allow_background_tasks = message.get("allow") is True
                worker.write_background_choice()
                worker.emit({"type": "response", "id": message.get("id"), "ok": True, "value": True})
            except Exception:
                worker.allow_background_tasks = previous
                worker.emit({"type": "response", "id": message.get("id"), "ok": False, "error": "Could not update the Claude background setting."})
        elif op == "claude-lead":
            # Apply the complete seat before accepting later terminal input.
            try:
                worker.write_claude_lead(message["claudeLead"])
                worker.emit({"type": "response", "id": message.get("id"), "ok": True, "value": True})
            except (KeyError, OSError, ValueError):
                worker.emit({"type": "response", "id": message.get("id"), "ok": False, "error": "Could not update routing seats."})
        elif op == "resize": worker.resize(message["cols"], message["rows"])
        elif op == "input": self.typing.submit(worker.input, message["data"])
        elif op == "dispatch-ack": self.requests.submit(worker.ack_dispatch, message.get("ack"))
        elif op == "prompt-note": self.dispatch(message)
        else: self.requests.submit(self.dispatch, message)

    def dispatch(self, message):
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
            elif op == "directory": value = worker.directory(message.get("path", ""), message.get("offset", 0))
            elif op == "git": value = worker.git(message.get("action"), message.get("value"))
            elif op == "stat": value = worker.metadata(message["path"])
            elif op == "read": value = worker.read(message["path"], message["offset"], message["length"])
            elif op == "document": value = worker.document(message.get("path"), message.get("length", 8192))
            elif op == "generated-image": value = worker.generated_image(message.get("path"), message.get("offset"), message.get("length"))
            elif op == "generated-copy": value = worker.generated_copy(message.get("path"), message.get("write") is True)
            elif op == "preview": value = worker.preview(message["path"], message.get("page", 0))
            elif op == "save-file": value = worker.save_file(message["path"], message.get("page", 0), message.get("revision"), message["data"])
            elif op == "codex-status": value = worker.codex_status(message.get("since"), message.get("threadId"))
            elif op == "claude-status": value = worker.claude_status(message.get("path"), message.get("since"), message.get("subagents"))
            elif op == "claude-account": value = worker.claude_account()
            elif op == "claude-fast-settings":
                try: value = worker.claude_fast_settings(message)
                except Exception: raise ValueError(FAST_SETTINGS_ERROR) from None
            elif op == "history": value = history_records(worker.coding_root, worker.codex_home, os.environ.get("CLAUDE_CONFIG_DIR") or os.path.expanduser("~/.claude"))
            elif op == "write-handoff": value = worker.write_handoff(message.get("text"))
            elif op == "prompt-note":
                if "mode" in message: worker.update_prompt_note("mode-note.txt", message["mode"])
                if "note" in message: worker.update_prompt_note("prompt-note.txt", message["note"])
                value = True
            elif op == "launch-note": value = worker.update_launch_note(message.get("sequence"), message.get("note"), message.get("guide"))
            elif op == "create": value = worker.create(message.get("path", ""), message["name"], message["kind"], message.get("unique", False))
            elif op == "rename": value = worker.rename(message["path"], message["name"])
            elif op == "remove": value = worker.remove(message["path"])
            elif op == "upload-start": value = worker.start_upload(message.get("path", ""), message["name"], message["size"])
            elif op == "image-start": value = worker.start_image(message.get("extension"), message.get("size"))
            elif op == "upload-chunk": value = worker.upload_chunk(message["transfer"], message["offset"], message["data"])
            elif op == "upload-finish": value = worker.finish_upload(message["transfer"])
            elif op == "upload-cancel": value = worker.cancel_upload(message["transfer"])
            else: raise ValueError("不支持的远程请求。")
            worker.emit({"type": "response", "id": identity, "ok": True, "value": value})
        except Exception as error:
            worker.emit({"type": "response", "id": identity, "ok": False, "error": str(error)[:1000],
                **({"code": error.code} if getattr(error, "code", None) in
                   ("codex_cli_required", "agy_cli_required", "agy_cli_outdated", "agy_role_server_conflict") else {})})

    def close(self):
        self.worker.stop()
        self.requests.shutdown(wait=False)
        self.typing.shutdown(wait=False)

def serve(read_line, write, channels):
    """Runs the channels the lines read open ("open"), feed and close ("shutdown") until the input ends."""
    accounts = RemoteClaudeAccounts()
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
                        channels[name] = channel = Channel(name, write, accounts)
                        # Its folder and Git are read in a thread of its own, so other terminals' keys go on meanwhile.
                        threading.Thread(target=channel.open, args=(message,), daemon=True).start()
                elif channel is None: continue
                elif op == "shutdown": channels.pop(name).close()
                else: channel.receive(message)
            except Exception as error:
                # Unidentifiable garbage is discarded. An unscoped error would disconnect every terminal on this host.
                if name is not None:
                    channel = channels.pop(name, None)
                    if channel: channel.close()
                    write({"type": "error", "channel": name, "error": str(error)[:1000]})
    finally:
        for channel in list(channels.values()): channel.close()

def main():
    output_lock = threading.Lock()
    def write(message):
        with output_lock:
            sys.stdout.write(PREFIX + json.dumps(message, ensure_ascii=True, separators=(",", ":")) + "\n")
            sys.stdout.flush()
    channels = {}
    def shutdown(*_):
        for channel in list(channels.values()): channel.worker.stop()
        os._exit(0)
    for event in (signal.SIGTERM, signal.SIGHUP): signal.signal(event, shutdown)
    serve(sys.stdin.buffer.readline, write, channels)

if __name__ == "__main__": main()
