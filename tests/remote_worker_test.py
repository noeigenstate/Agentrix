import ast
import base64
import contextlib
import errno
import hashlib
import hmac
import importlib.util
import io
import json
import queue
import os
import re
import shlex
import shutil
import subprocess
import sys
from pathlib import Path
import tempfile
import threading
import unittest
from unittest import mock
import uuid
import time
from datetime import datetime, timezone

MODULE_PATH = Path(__file__).resolve().parents[1] / "integration" / "remote-worker.py"
FIXTURES = Path(__file__).resolve().parent / "fixtures"
spec = importlib.util.spec_from_file_location("remote_worker", MODULE_PATH)
remote = importlib.util.module_from_spec(spec)
spec.loader.exec_module(remote)


def _git_too_old():
    try: version = remote.Worker(lambda _: None).git_version()
    except Exception: return False
    return bool(version) and version < (2, 11)
GIT_TOO_OLD = _git_too_old()


class RemoteFilesTest(unittest.TestCase):
    def install_agy_usage_helper(self, node, modules):
        self.dispatch_fixture()
        self.worker.agent_env = dict(os.environ)
        self.worker.dispatch_modules = modules
        home = Path(self.temp.name)
        cli_dir = home / "login-path"
        cli_dir.mkdir()
        fake_agy = cli_dir / ("agy.exe" if os.name == "nt" else "agy")
        fake_agy.touch()
        fake_agy.chmod(0o700)
        with mock.patch.object(remote.os.path, "expanduser", return_value=str(home)), \
             mock.patch.object(self.worker, "dispatch_requirements", return_value=(str(node), str(cli_dir))):
            self.worker.install_dispatch()
        helper = Path(self.worker.dispatch_server["args"][0])
        return helper.parent / "electron/features/agy-acp/usage-reader.cjs"

    def test_agy_usage_carried_helper_reads_only_sanitized_numeric_windows(self):
        node = shutil.which("node")
        self.assertIsNotNone(node, "the repository's Node runtime is required")
        repo = MODULE_PATH.parent.parent
        script = "process.stdout.write(JSON.stringify(require('./integration/dispatch.cjs').runtimeFiles()))"
        modules = json.loads(subprocess.check_output([node, "-e", script], cwd=repo, encoding="utf-8"))
        self.assertEqual([name for name in modules if name.startswith("features/memory/")], [])
        fake_node = Path(self.temp.name) / "fake-node"
        module = self.install_agy_usage_helper(fake_node, modules)
        self.assertEqual(module.read_text(encoding="utf-8"), modules["features/agy-acp/usage-reader.cjs"])
        launch = subprocess.Popen
        def fake_node_process(argv, **options):
            self.assertEqual([argv[0], argv[1], argv[3]], [str(fake_node), "-e", str(module)])
            return launch([node, "--require", str(FIXTURES / "agy-acp/usage-peer.cjs"), *argv[1:]], **options)
        with mock.patch.object(remote.subprocess, "Popen", side_effect=fake_node_process):
            self.assertEqual(self.worker.agy_usage(), [
                {"id": "gemini", "minutes": 300, "percent": 25, "resetsAt": 1767225600000},
                {"id": "3p", "minutes": 10080, "percent": 50, "resetsAt": None},
            ])

    def test_agy_usage_stops_the_fake_node_on_timeout(self):
        node = Path(self.temp.name) / "fake-node"
        self.install_agy_usage_helper(node, {"features/agy-acp/usage-reader.cjs": "// fixture module"})
        child = mock.Mock()
        child.communicate.side_effect = [subprocess.TimeoutExpired(str(node), 12), subprocess.TimeoutExpired(str(node), 3), (b"", None)]
        with mock.patch.object(remote.subprocess, "Popen", return_value=child):
            self.assertIsNone(self.worker.agy_usage())
        child.terminate.assert_called_once_with()
        child.kill.assert_called_once_with()
        self.assertEqual(child.communicate.call_args_list, [mock.call(timeout=12), mock.call(timeout=3), mock.call()])

    def test_agy_usage_without_a_dispatch_service_starts_no_process(self):
        self.assertIsNone(self.worker.dispatch_server)
        with mock.patch.object(remote.subprocess, "Popen") as launch:
            self.assertIsNone(self.worker.agy_usage())
        launch.assert_not_called()

    def test_agy_lookup_skips_shims_and_checks_version_on_the_login_path(self):
        root = Path(self.temp.name)
        shim, installed = root / "shim", root / "login"
        for folder in (shim, installed):
            folder.mkdir()
            binary = folder / "agy"
            binary.write_text("test only", encoding="utf-8")
            binary.chmod(0o700)
        (shim / ".agentrix-shims").touch()
        tools = {"AGENTRIX_AGY": str(shim / "agy"), "AGENTRIX_PATH": os.pathsep.join(map(str, (shim, installed)))}
        process = mock.Mock(returncode=0)
        with mock.patch.object(remote, "login_tools", return_value=tools), mock.patch.object(remote.subprocess, "Popen", return_value=process) as launch:
            process.communicate.return_value = (b"Antigravity 1.5.17\n", None)
            with self.assertRaises(ValueError) as failure: remote.resolve_agy({}, "1.5.18")
            self.assertEqual(failure.exception.code, "agy_cli_outdated")
            process.communicate.return_value = (b"Antigravity 1.5.18\n", None)
            binary, env = remote.resolve_agy({}, "1.5.18")
            self.assertEqual(launch.call_args[0][0], [str(installed / "agy"), "--version"])
        self.assertEqual(binary, str(installed / "agy"))
        self.assertEqual(env, {"PATH": tools["AGENTRIX_PATH"], "AGY_CLI_DISABLE_AUTO_UPDATE": "true"})

    def test_agy_catalog_uses_channel_bytes_and_releases_its_profile_on_stop(self):
        worker = self.worker
        worker.temp = self.temp.name
        worker.agent_env = dict(os.environ, AGY_CLI_DISABLE_AUTO_UPDATE="true")
        data, exited, profiles = queue.Queue(), threading.Event(), []
        original = subprocess.Popen
        def emit(event):
            if event["type"] == "agy-exit": exited.set()
            elif event["type"] == "agy-data": data.put(base64.b64decode(event["data"]))
        def launch(argv, **options):
            self.assertEqual(argv[:3], ["/fake/agy", "acp", "--gemini-dir"])
            self.assertEqual(options["env"]["AGY_CLI_DISABLE_AUTO_UPDATE"], "true")
            self.assertEqual(options["start_new_session"], os.name == "posix")
            profiles.append(Path(argv[3]))
            return original([sys.executable, "-u", "-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.readline()); sys.stdin.read()"], **options)
        worker.emit = emit
        with mock.patch.object(remote, "resolve_agy", return_value=("/fake/agy", worker.agent_env)), mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            worker.agy_open("catalog", "catalog", "1.5.18")
        try:
            self.assertTrue(profiles[0].is_dir())
            worker.codex_input("catalog", base64.b64encode(b"ACP frame\n").decode("ascii"), "agy")
            self.assertEqual(data.get(timeout=3), b"ACP frame\n")
        finally:
            worker.codex_close("catalog", "agy")
        self.assertTrue(exited.wait(5))
        self.assertFalse(profiles[0].exists())
        self.assertEqual(worker.native_processes["agy"], {})

    def test_native_open_echoes_agy_and_addresses_the_role_server_to_agy(self):
        writes = []
        channel = remote.Channel(1, writes.append)
        self.addCleanup(channel.close)
        worker = channel.worker
        worker.coding_root = self.temp.name
        worker.claude_lead = {"conductor": True}
        worker.dispatch_server = {"command": "/bin/node", "args": ["/helper", "mcp"], "env": {}}
        with mock.patch.object(worker, "initialize", return_value={}), mock.patch.object(worker, "agent_environment"):
            channel.open({"native": True, "nativeAgent": "agy"})
        self.assertEqual(writes[0]["type"], "ready", writes)
        self.assertEqual(writes[0]["info"]["nativeAgent"], "agy")
        self.assertEqual(writes[0]["info"]["roleServer"]["args"], ["/helper", "mcp", "agy"])

    def test_agy_stop_signals_the_remote_process_group_even_after_its_leader_exits(self):
        child = mock.Mock(pid=1234)
        child.poll.return_value = 0
        processes = self.worker.native_processes["agy"]
        processes["native"] = child
        try:
            with mock.patch.object(remote.os, "name", "posix"), mock.patch.object(remote.signal, "SIGKILL", 9, create=True), \
                    mock.patch.object(remote.os, "killpg", create=True) as kill:
                self.worker.codex_close("native", "agy")
                kill.assert_called_once_with(1234, remote.signal.SIGKILL)
                child.wait.assert_called_once_with(timeout=3)
        finally:
            processes.clear()

    def test_codex_process_uses_app_server_and_channel_scoped_bounded_bytes(self):
        events, commands = [], []
        self.worker.emit = events.append
        self.worker.agent_env = dict(os.environ, GIT_CEILING_DIRECTORIES=self.temp.name)
        original = subprocess.Popen
        login_path = os.pathsep.join(["/login-only/bin", os.environ.get("PATH", "")])
        def launch(argv, **options):
            commands.append(argv)
            self.assertEqual(options["env"]["PATH"], login_path, "an npm Codex finds its node on the login PATH only")
            self.assertEqual(options["env"]["GIT_CEILING_DIRECTORIES"], self.temp.name)
            return original([sys.executable, "-u", "-c", "import sys; data=sys.stdin.buffer.readline();sys.stdout.buffer.write(data);sys.stdout.buffer.flush()"], **options)
        with mock.patch.object(remote, "resolve_codex", return_value=("/fake/codex", {"PATH": login_path})), mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            self.worker.codex_open("native-1")
            self.worker.codex_input("native-1", base64.b64encode(b"bound\n").decode("ascii"))
            for _ in range(100):
                if any(event["type"] == "codex-exit" for event in events): break
                time.sleep(0.01)
        self.assertEqual(commands, [["/fake/codex", "app-server", "--listen", "stdio://"]])
        data = [event for event in events if event["type"] == "codex-data"]
        self.assertEqual(b"".join(base64.b64decode(event["data"]) for event in data), b"bound\n")
        self.assertTrue(all(event["processId"] == "native-1" for event in events))
        with self.assertRaises(ValueError): self.worker.codex_input("native-1", base64.b64encode(b"x" * 32769))
        with self.assertRaises(ValueError): self.worker.codex_open("../bad")

    def test_codex_resolution_uses_login_shell_and_preserves_missing_reason(self):
        executable = str(Path(sys.executable).resolve())
        found = lambda stdout, stderr=b"", code=0: mock.Mock(stdout=stdout, stderr=stderr, returncode=code)
        output = b"startup noise\nAGENTRIX_PATH=/not/this\n" + os.fsencode(executable) + b"\nAGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=" \
            + os.fsencode(executable) + b"\nAGENTRIX_PATH=/home/u/.nvm/bin:/usr/bin\nbye\n"
        with mock.patch.object(remote.subprocess, "run", return_value=found(output)) as run:
            self.assertEqual(remote.resolve_codex(dict(os.environ, GIT_CEILING_DIRECTORIES=self.temp.name)), (executable, {"PATH": "/home/u/.nvm/bin:/usr/bin"}))
            self.assertEqual(run.call_args.args[0][:2], ["/bin/bash", "-lic"])
            self.assertIn("type -P codex", run.call_args.args[0][2])
            self.assertIs(run.call_args.kwargs["stdin"], subprocess.DEVNULL)
            self.assertTrue(run.call_args.kwargs["start_new_session"])
            self.assertNotIn("universal_newlines", run.call_args.kwargs, "bytes: a session without LANG decodes text as ASCII on 3.6")
        # A bare path printed by a startup file is not the lookup's answer.
        with mock.patch.object(remote.subprocess, "run", return_value=found(os.fsencode(executable) + b"\nAGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=\nAGENTRIX_PATH=/usr/bin\n")):
            with self.assertRaisesRegex(ValueError, "type -P codex") as failure: remote.resolve_codex({})
            self.assertEqual(failure.exception.code, "codex_cli_required")
        # A startup file that runs exec or exit ends the shell before the lookup: its exit and last words, not "install Codex".
        with mock.patch.object(remote.subprocess, "run", return_value=found(b"", "bash: no job control\n欢迎\nexec: zsh: not found\n".encode("utf-8"), 127)):
            with self.assertRaisesRegex(ValueError, r"没有执行到 Codex 查找（退出码 127）.*exec: zsh: not found$") as failure: remote.resolve_codex({})
            self.assertIsNone(getattr(failure.exception, "code", None))

    def test_codex_resolution_keeps_a_chinese_startup_output_and_a_non_ascii_path_byte_for_byte(self):
        executable = str(Path(sys.executable).resolve())
        login_path = "/home/用户/工具/bin:/usr/bin".encode("utf-8")
        output = "欢迎回来，今天是星期三\n".encode("utf-8") + b"AGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=" \
            + os.fsencode(executable) + b"\nAGENTRIX_PATH=" + login_path + b"\n"
        with mock.patch.object(remote.subprocess, "run", return_value=mock.Mock(stdout=output, stderr="提示\n".encode("utf-8"), returncode=0)):
            file, login = remote.resolve_codex({})
        self.assertEqual(file, executable)
        self.assertEqual(os.fsencode(login["PATH"]), login_path, "Popen encodes the PATH back to the bytes the login shell printed")

    def test_stopping_during_remote_lookup_never_spawns_codex(self):
        entered, released = threading.Event(), threading.Event()
        failures = []
        def resolve(_env):
            entered.set()
            released.wait(2)
            return "/fake/codex", {}
        def open():
            try: self.worker.codex_open("late")
            except ValueError as error: failures.append(str(error))
        self.worker.agent_env = dict(os.environ, GIT_CEILING_DIRECTORIES=self.temp.name)
        with mock.patch.object(remote, "resolve_codex", side_effect=resolve), mock.patch.object(remote.subprocess, "Popen") as launch:
            thread = threading.Thread(target=open)
            thread.start(); self.assertTrue(entered.wait(1))
            with self.worker.lock: self.worker.stopping = True
            released.set(); thread.join(2)
            launch.assert_not_called()
        self.assertEqual(len(failures), 1)

    def test_native_context_preserves_quotes_and_multiline_without_a_terminal(self):
        self.worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.assertEqual(self.worker.startup_note('Quoted "context"\nnext', native=True), 'Quoted "context"\nnext')
        self.assertEqual(self.worker.startup_note('Quoted "context"\nnext'), '')

    def test_remote_close_can_reap_a_codex_that_stopped_reading_stdin(self):
        self.worker.agent_env = dict(os.environ, GIT_CEILING_DIRECTORIES=self.temp.name)
        original, children, events = subprocess.Popen, [], []
        self.worker.emit = events.append
        def launch(argv, **options):
            child = original([sys.executable, "-c", "import time;time.sleep(60)"], **options)
            children.append(child)
            return child
        def fill():
            try:
                for _ in range(20): self.worker.codex_input("blocked", base64.b64encode(b"x" * 32768))
            except (OSError, ValueError): pass
        with mock.patch.object(remote, "resolve_codex", return_value=("/fake/codex", {})), mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            self.worker.codex_open("blocked")
        writer = threading.Thread(target=fill, daemon=True)
        closer = threading.Thread(target=lambda: self.worker.codex_close("blocked"), daemon=True)
        try:
            writer.start(); time.sleep(0.05); self.assertTrue(writer.is_alive())
            closer.start(); closer.join(2)
            self.assertFalse(closer.is_alive(), "a blocked input write must not hold the process registry lock")
        finally:
            if children[0].poll() is None: children[0].kill()
            children[0].wait(); writer.join(2); closer.join(2)
        self.assertFalse(writer.is_alive())
        # The input it never read is still buffered when its pipes are closed: the host is told of the exit all the same.
        exits = lambda: [event["processId"] for event in events if event.get("type") == "codex-exit"]
        deadline = time.time() + 8
        while not exits() and time.time() < deadline: time.sleep(0.02)
        self.assertEqual(exits(), ["blocked"])
        self.assertEqual(self.worker.codex_processes, {})

    def test_a_codex_pipe_that_fails_to_close_still_reports_the_exit_and_frees_its_slot(self):
        # What Linux does when stdin still holds input the dead child never read, made the same on every system.
        class Unflushed:
            def __init__(self, stream): self.stream = stream
            def close(self): self.stream.close(); raise BrokenPipeError(32, "Broken pipe")
        self.worker.agent_env = dict(os.environ, GIT_CEILING_DIRECTORIES=self.temp.name)
        original, events = subprocess.Popen, []
        self.worker.emit = events.append
        def launch(argv, **options):
            child = original([sys.executable, "-c", "pass"], **options)
            child.stdin = Unflushed(child.stdin)
            return child
        with mock.patch.object(remote, "resolve_codex", return_value=("/fake/codex", {})), mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            self.worker.codex_open("unflushed")
        deadline = time.time() + 8
        while not events and time.time() < deadline: time.sleep(0.02)
        self.assertEqual(events, [{"type": "codex-exit", "processId": "unflushed", "code": 0}])
        self.assertEqual(self.worker.codex_processes, {})

    def test_dispatch_events_use_the_same_authenticated_envelope_over_ssh(self):
        events = []
        self.worker.emit = events.append
        payload = {"type": "dispatch-rate", "id": "22222222-2222-4222-8222-222222222222", "outputTokens": 50, "activeMs": 1000,
                   "projectId": self.worker.project_id, "sessionKey": self.worker.token}
        clients = []
        for value in ([], dict(payload, sessionKey="wrong"), dict(payload, projectId="other"), payload):
            client = mock.MagicMock()
            client.__enter__.return_value = client
            client.recv.return_value = json.dumps(value).encode("utf-8") + b"\n"
            clients.append(client)
        for client in clients:
            self.worker.handle_event_connection(client, mock.Mock())
        self.assertEqual(len(events), 1)
        self.assertEqual(events[0]["event"], dict(payload, sequence=1))

    def test_branch_name_is_read_as_utf8_bytes_even_in_the_c_locale(self):
        with mock.patch.dict(os.environ, {"LANG": "C", "LC_ALL": "C"}):
            with mock.patch.object(remote.subprocess, "run", return_value=subprocess.CompletedProcess([], 0, "修复分支\n".encode("utf-8"))) as git:
                result = self.worker.initialize({"path": self.temp.name, "token": "fixture", "projectId": "project"})
        self.assertFalse(git.call_args[1].get("universal_newlines"))
        self.assertEqual(result["branch"], "修复分支")

    def test_prompt_event_is_delivered_while_claude_launch_waits_for_its_note(self):
        worker = self.worker
        started, prompted, acked = threading.Event(), threading.Event(), threading.Event()
        events = []

        def client(kind):
            connection = mock.MagicMock()
            connection.__enter__.return_value = connection
            connection.recv.return_value = (json.dumps(dict(v=1, type=kind, agent="claude", token=worker.token)) + "\n").encode()
            return connection

        launch, prompt = client("agent-started"), client("shell-prompt")
        launch.sendall.side_effect = lambda value: acked.set()

        def emit(message):
            event = message["event"]
            events.append((event["type"], event["sequence"]))
            (started if event["type"] == "agent-started" else prompted).set()

        def connections():
            yield (launch, None)
            self.assertTrue(started.wait(2))
            yield (prompt, None)
            raise OSError("closed")

        worker.emit = emit
        worker.listener = mock.MagicMock()
        accept = connections()
        worker.listener.accept.side_effect = lambda: next(accept)
        worker.events_loop()
        try:
            self.assertTrue(prompted.wait(2))
            self.assertFalse(acked.is_set())
            self.assertEqual(events, [("agent-started", 1), ("shell-prompt", 2)])
        finally: worker.launch_note_ready.set()
        self.assertTrue(acked.wait(2))
        launch.sendall.assert_called_once_with(b"\n")

    def dispatch_fixture(self):
        self.worker.temp = self.temp.name
        self.worker.dispatch_source = "// synthetic dispatch helper\n"
        self.worker.dispatch_companions = {name: "// synthetic companion\n" for name in remote.DISPATCH_COMPANIONS}
        self.worker.dispatch_modules = {"features/agents/token-rate.cjs": "// synthetic shared meter\n"}
        self.worker.launch_seats = "null"
        self.worker.handoff_path = lambda: os.path.join(self.worker.temp, "handoff.md")

    def test_dispatch_node_comes_from_the_login_path_and_checks_node_and_git(self):
        self.dispatch_fixture()
        node = Path(self.temp.name) / "node"
        node.touch()
        node.chmod(0o700)
        lookup = "AGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=\nAGENTRIX_NODE=%s\nAGENTRIX_PATH=%s\n" % (node, node.parent)
        results = [subprocess.CompletedProcess([], 0, lookup.encode(), b""), subprocess.CompletedProcess([], 0)]
        with mock.patch.object(remote.subprocess, "run", side_effect=results) as run, mock.patch.object(remote.shutil, "which", return_value=None):
            with mock.patch.object(self.worker, "git_version", return_value=(2, 43, 0)) as git:
                self.assertEqual(self.worker.dispatch_requirements(), (str(node), str(node.parent)))
                self.assertEqual(run.call_args_list[0][0][0][:2], ["/bin/bash", "-lic"])
                self.assertEqual(run.call_args_list[1][0][0][0], str(node))
                git.assert_called_once_with(str(node.parent))
        tools = {"AGENTRIX_NODE": str(node), "AGENTRIX_PATH": str(node.parent)}
        with mock.patch.object(remote, "login_tools", return_value={}), self.assertRaisesRegex(ValueError, "Node.js was not found"):
            self.worker.dispatch_requirements()
        with mock.patch.object(remote, "login_tools", return_value=tools):
            with mock.patch.object(remote.subprocess, "run", return_value=subprocess.CompletedProcess([], 1)), self.assertRaisesRegex(ValueError, "Node.js 20.3"):
                self.worker.dispatch_requirements()
            with mock.patch.object(remote.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)), mock.patch.object(self.worker, "git_version", return_value=(1, 8, 3)):
                self.assertIn("Git 2.11", self.worker.install_dispatch())
                self.assertIsNone(self.worker.role_server("claude"))

    def test_dispatch_companions_and_bootstrap_have_private_permissions_and_runtime_survives_close(self):
        self.dispatch_fixture()
        self.worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.addCleanup(self.worker.stop)
        home = self.temp.name
        with mock.patch.object(remote.os.path, "expanduser", return_value=home), mock.patch.object(self.worker, "dispatch_requirements", return_value=("/remote/bin/node", "/remote/bin")):
            note = self.worker.startup_note("Read. {AGENTRIX_DISPATCH_NOTE}", native=True)
        self.assertIn("Dispatch helper: /remote/bin/node ", note)
        server = self.worker.role_server("claude")
        helper = Path(server["args"][0])
        self.assertEqual(server["args"][1:], ["mcp", "claude"])
        self.assertEqual(server["env"], {"PATH": "/remote/bin", "AGENTRIX_BOOTSTRAP": os.path.join(self.worker.temp, "dispatch.json"),
                                          "AGENTRIX_SEATS": "null", "AGENTRIX_DISPATCH_DEPTH": "0", "AGENTRIX_REMOTE_ROLE_TOOLS": "1",
                                          "AGENTRIX_SSH_HANDOFF_FILE": self.worker.handoff_path()})
        with mock.patch.object(remote.os, "getuid", return_value=os.stat(self.worker.temp).st_uid, create=True):
            handoff = self.worker.write_handoff("# Earlier work\n")
        self.assertEqual(self.worker.role_server("codex")["env"]["AGENTRIX_SSH_HANDOFF_FILE"], handoff)
        self.assertEqual(helper.read_text(encoding="utf-8"), self.worker.dispatch_source)
        meter = helper.parent / "electron/features/agents/token-rate.cjs"
        self.assertEqual(meter.read_text(encoding="utf-8"), self.worker.dispatch_modules["features/agents/token-rate.cjs"])
        binding = Path(server["env"]["AGENTRIX_BOOTSTRAP"])
        bootstrap = json.loads(binding.read_text(encoding="utf-8"))
        self.assertEqual(bootstrap, {"pipeName": os.path.join(self.worker.temp, "events.sock"), "sessionKey": self.worker.token, "projectId": self.worker.project_id})
        for filename in [binding, helper, meter] + [helper.parent / name for name in remote.DISPATCH_COMPANIONS]:
            self.assertTrue(filename.is_file())
            if os.name == "posix": self.assertEqual(filename.stat().st_mode & 0o777, 0o600)
        if os.name == "posix": self.assertEqual(helper.parent.stat().st_mode & 0o777, 0o700)
        lease = Path(self.worker.dispatch_lease)
        self.worker.stop()
        self.assertFalse(lease.exists())
        self.assertFalse(binding.exists())
        self.assertTrue(helper.is_file())

    def test_invalid_or_oversized_dispatch_modules_leave_the_helper_unavailable_without_failing(self):
        self.dispatch_fixture()
        many = {"m%d.cjs" % index: "" for index in range(remote.DISPATCH_MODULE_COUNT + 1)}
        for modules in ({"../escape.cjs": "bad"}, {"/absolute.cjs": "bad"}, {"module.cjs": None}, {1: "bad"},
                        {"module.cjs": "x" * (remote.DISPATCH_MODULE_BYTES + 1)}, many, []):
            self.worker.dispatch_modules, self.worker.dispatch_note, self.worker.dispatch_error = modules, None, None
            note = self.worker.install_dispatch()
            self.assertIn("unavailable over SSH (helper modules too large or invalid)", note)
            self.assertFalse((Path(self.worker.temp) / "dispatch.cjs").exists())
            self.assertFalse((Path(self.worker.temp) / "electron").exists())

    def test_dispatch_rejects_unexpected_missing_and_oversized_companions(self):
        self.dispatch_fixture()
        for companions in ({"../role-tools.cjs": "bad"}, {}, dict(self.worker.dispatch_companions, **{"role-tools.cjs": "x" * remote.DISPATCH_HELPER_BYTES})):
            self.worker.dispatch_companions, self.worker.dispatch_note, self.worker.dispatch_error = companions, None, None
            self.assertIn("unavailable over SSH", self.worker.install_dispatch())
            self.assertFalse(Path(self.worker.temp, "dispatch.json").exists())

    def test_dispatch_cache_prunes_expired_versions_after_the_last_active_lease(self):
        state = str(Path(self.temp.name, "dispatch-cache"))
        first, lease = remote.install_dispatch_files(state, {"dispatch.cjs": "// first"})
        old = time.time() - remote.REFERENCE_RETENTION_SECONDS - 10
        os.utime(os.path.dirname(first), (old, old))
        remote.install_dispatch_files(state, {"dispatch.cjs": "// second"})
        self.assertTrue(Path(first).is_file())
        os.utime(lease, (old, old))
        remote.install_dispatch_files(state, {"dispatch.cjs": "// third"})
        self.assertFalse(Path(first).exists())

    def test_dispatch_modules_the_size_of_release_1_4_0_install(self):
        # 1.4.0 carried 29 modules of about 280 KB; the old 256 KiB limit failed every SSH session it opened.
        self.dispatch_fixture()
        self.worker.dispatch_modules = {"features/m%d.cjs" % index: "x" * 9700 for index in range(29)}
        self.worker.handoff_path = lambda: os.path.join(self.worker.temp, "handoff.md")
        with mock.patch.object(remote.os.path, "expanduser", return_value=self.temp.name), mock.patch.object(self.worker, "dispatch_requirements", return_value=("/bin/node", "/bin")):
            note = self.worker.startup_note("Read. {AGENTRIX_DISPATCH_NOTE}", native=True)
        self.assertIn("Dispatch helper: /bin/node ", note)
        helper = Path(self.worker.role_server("codex")["args"][0])
        self.assertEqual(len(list((helper.parent / "electron/features").iterdir())), 29)

    @unittest.skipUnless(os.name == "posix", "remote outbox uses POSIX descriptor-relative opens")
    def test_dispatch_replays_a_lost_end_and_keeps_it_until_an_authenticated_ack(self):
        worker = self.worker
        events = []
        worker.emit, worker.temp, worker.dispatch_server = events.append, self.temp.name, True
        identity = str(uuid.uuid4())
        folder = Path(worker.dispatch_outbox(), identity)
        folder.mkdir(parents=True)
        key = worker.token.encode("utf-8")
        key_id = hashlib.sha256(key).hexdigest()
        def frame(seq, kind):
            body = dict(id=identity, type=kind, seq=seq, version=1, projectId=worker.project_id, keyId=key_id)
            signed = json.dumps(body, sort_keys=True, separators=(",", ":")).encode("utf-8")
            return dict(body, mac=hmac.new(key, signed, hashlib.sha256).hexdigest())
        for seq, kind in [(1, "dispatch-declared"), (2, "dispatch-end")]:
            (folder / ("%d.json" % seq)).write_text(json.dumps(frame(seq, kind)), encoding="utf-8")
        ack = frame(1, "dispatch-ack")
        worker.ack_dispatch(dict(ack, mac="0" * 64))
        self.assertFalse((folder / "ack.json").exists())
        worker.ack_dispatch(ack)
        self.assertFalse((folder / "1.json").exists())
        self.assertTrue((folder / "2.json").exists())
        worker.replay_dispatch()
        worker.replay_dispatch()
        self.assertEqual([event["event"]["type"] for event in events], ["dispatch-end", "dispatch-end"])
        self.assertEqual([event["event"]["sequence"] for event in events], [1, 2])
        self.assertTrue(all(event["event"]["sessionKey"] == worker.token for event in events))
        end_ack = frame(2, "dispatch-ack")
        worker.ack_dispatch(end_ack)
        worker.ack_dispatch(ack)
        worker.replay_dispatch()
        self.assertEqual(len(events), 2)
        self.assertFalse((folder / "2.json").exists())
        saved = folder / "ack.json"
        self.assertEqual(json.loads(saved.read_text(encoding="utf-8")), end_ack)
        self.assertEqual(saved.stat().st_mode & 0o777, 0o600)

    def test_each_agent_launch_gets_a_fresh_note_and_stale_launches_cannot_replace_it(self):
        self.worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        guide = {"key": "a" * 64, "text": "Routing rules."}
        self.worker.launch_note_sequence = 1
        self.assertIsNone(self.worker.update_launch_note(1, "First run: {AGENTRIX_ROUTING}", guide))
        note_file = Path(self.worker.temp) / "launch-note.txt"
        first = note_file.read_text(encoding="utf-8")
        self.assertEqual(first, "First run: " + (Path(self.worker.guide_state_dir) / guide["key"] / "model-routing.md").as_posix())
        self.assertTrue(self.worker.launch_note_ready.is_set())
        self.worker.launch_note_sequence = 2
        self.worker.launch_note_ready.clear()
        with self.assertRaisesRegex(ValueError, "launch changed"):
            self.worker.update_launch_note(1, "stale note", None)
        self.assertFalse(self.worker.launch_note_ready.is_set())
        self.assertEqual(note_file.read_text(encoding="utf-8"), first)
        self.worker.update_launch_note(2, "Native mode.", None)
        self.assertEqual(note_file.read_text(encoding="utf-8"), "Native mode.")
        self.assertTrue(Path(first[len("First run: "):]).is_file())

    def test_launch_notification_waits_for_acknowledgment_without_printing(self):
        sockets = mock.MagicMock()
        client = sockets.socket.return_value.__enter__.return_value
        client.recv.return_value = b"\n"
        output = io.StringIO()
        with mock.patch.dict(sys.modules, {"socket": sockets}), mock.patch.dict(os.environ, {"AGENTRIX_SOCKET": "fixture", "AGENTRIX_TOKEN": "fixture"}), \
                mock.patch.object(sys, "argv", ["notify.py", "agent-started"]), contextlib.redirect_stdout(output):
            exec(compile(remote.NOTIFY_SOURCE, "notify.py", "exec"), {})
        names = [call[0] for call in client.mock_calls]
        self.assertLess(names.index("sendall"), names.index("recv"))
        client.recv.assert_called_once_with(1)
        self.assertEqual(output.getvalue(), "")

    @unittest.skipUnless(hasattr(remote.socket, "AF_UNIX"), "Unix-domain sockets are unavailable")
    def test_launch_helper_waits_for_the_host_note_before_continuing(self):
        self.worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.worker.handoff_path = lambda: os.path.join(self.worker.temp, "handoff.md")
        socket_path = os.path.join(self.worker.temp, "note.sock")
        self.worker.listener = remote.socket.socket(remote.socket.AF_UNIX, remote.socket.SOCK_STREAM)
        self.worker.listener.bind(socket_path)
        self.worker.listener.listen()
        self.worker.listener.settimeout(0.1)
        events = queue.Queue()
        self.worker.emit = events.put
        thread = threading.Thread(target=self.worker.events_loop, daemon=True)
        thread.start()
        env = dict(os.environ, AGENTRIX_SOCKET=socket_path, AGENTRIX_TOKEN=self.worker.token)
        process = subprocess.Popen([sys.executable, "-c", remote.NOTIFY_SOURCE, "agent-started", "", "claude"], env=env, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        self.addCleanup(lambda: process.poll() is None and process.kill())
        event = events.get(timeout=5)["event"]
        self.assertIsNone(process.poll(), "launch waits until the host writes its note")
        self.worker.update_launch_note(event["sequence"], "Fresh launch note.", None)
        stdout, stderr = process.communicate(timeout=5)
        self.assertEqual((process.returncode, stdout, stderr), (0, b"", b""))
        self.assertEqual((Path(self.worker.temp) / "launch-note.txt").read_text(encoding="utf-8"), "Fresh launch note.")
        self.worker.stop(); thread.join(timeout=2)

    def test_remote_guide_install_writes_only_one_private_read_only_document(self):
        guide = {"key": "a" * 64, "text": "分工说明\n"}
        filename = Path(self.worker.install_guide(guide))
        self.assertEqual(filename.read_text(encoding="utf-8"), guide["text"])
        self.assertEqual([file.name for file in filename.parent.iterdir() if not file.name.startswith(".lease-")], ["model-routing.md"])
        if os.name == "posix":
            self.assertEqual(filename.stat().st_mode & 0o777, 0o400)
            self.assertEqual(filename.parent.stat().st_mode & 0o777, 0o700)
        with self.assertRaisesRegex(ValueError, "different text"):
            self.worker.install_guide(dict(guide, text="Changed rules."))
        self.assertEqual(filename.read_text(encoding="utf-8"), guide["text"])

    def test_remote_guides_reject_unsafe_keys_invalid_shapes_and_oversize_text(self):
        guide = {"key": "a" * 64, "text": "Rules."}
        invalid = ([], {"key": guide["key"]}, dict(guide, key="../escape"), dict(guide, text=[]),
                   dict(guide, text=" "), dict(guide, text="中" * remote.ROUTING_GUIDE_BYTES), dict(guide, files=[]))
        for value in invalid:
            with self.assertRaises(ValueError): self.worker.install_guide(value)
        with self.assertRaisesRegex(ValueError, "guide is missing"):
            self.worker.startup_note("Read {AGENTRIX_ROUTING}")
        self.assertFalse(Path(self.worker.guide_state_dir).exists())

    def test_startup_note_names_a_readable_handoff_before_empty_history_arrives(self):
        folder = Path(self.temp.name) / "handoff"
        folder.mkdir(mode=0o700)
        handoff = folder / "terminal.md"
        placeholder = "No earlier work is included in this handoff.\n"
        with mock.patch.object(self.worker, "handoff_path", return_value=handoff.as_posix()), \
             mock.patch.object(remote.os, "getuid", return_value=folder.stat().st_uid, create=True):
            for native in (False, True):
                with self.subTest(native=native):
                    template = "Read {AGENTRIX_HANDOFF}"
                    expected = "Read " + handoff.as_posix()
                    self.assertEqual(self.worker.startup_note(template, native=native), expected)
                    self.assertEqual(handoff.read_text(encoding="utf-8"), placeholder)
                    self.worker.write_handoff("# Earlier work\n")
                    self.assertEqual(self.worker.startup_note(template, native=native), expected)
                    self.assertEqual(handoff.read_text(encoding="utf-8"), "# Earlier work\n")
                    self.assertEqual(self.worker.write_handoff(""), handoff.as_posix())
                    self.assertEqual(handoff.read_text(encoding="utf-8"), placeholder)
                    handoff.unlink()

    def test_startup_note_truncates_after_expanding_every_placeholder(self):
        note = "{AGENTRIX_ROUTING} " * 220 + "{AGENTRIX_HANDOFF} " * 80
        guide = {"key": "a" * 64, "text": "Routing rules."}
        filename = self.worker.install_guide(guide)
        handoff = "/synthetic/" + "handoff" * 30 + ".md"
        with mock.patch.object(self.worker, "write_handoff", return_value=handoff):
            result = self.worker.startup_note(note, guide=guide)
        expanded = note.replace("{AGENTRIX_ROUTING}", filename).replace("{AGENTRIX_HANDOFF}", handoff)
        self.assertLess(len(note), 8000)
        self.assertGreater(len(expanded), 8000)
        self.assertEqual(result, expanded[:8000])
        self.assertNotIn("{AGENTRIX_", result)

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="agentrix-worker-test-")
        self.root = Path(self.temp.name) / "project"
        self.root.mkdir()
        self.worker = remote.Worker(lambda _: None)
        self.worker.guide_state_dir = str(Path(self.temp.name) / "guides")
        self.worker.initialize({"path": str(self.root), "token": "test", "projectId": "test"})

    def tearDown(self):
        self.worker.stop()
        self.temp.cleanup()

    def claude_file(self):
        self.worker.claude_home = str(Path(self.temp.name) / "claude")
        folder = Path(self.worker.claude_home) / "projects" / "-srv-project"
        folder.mkdir(parents=True)
        return folder / "session.jsonl"

    def test_claude_hooks_match_local_states_fields_and_ignore_idle_notifications(self):
        def notify(kind, payload):
            client = mock.MagicMock()
            client.__enter__.return_value = client
            with mock.patch("sys.argv", ["notify.py", "claude-hook", kind]), mock.patch("sys.stdin", io.StringIO(json.dumps(payload))), \
                 mock.patch.dict(os.environ, {"AGENTRIX_TOKEN": "test", "AGENTRIX_SOCKET": "test.sock"}), \
                 mock.patch("os.getcwd", return_value="/srv/project"), mock.patch("socket.AF_UNIX", 1, create=True), mock.patch("socket.socket", return_value=client):
                try: exec(remote.NOTIFY_SOURCE, {})
                except SystemExit as error: self.assertEqual(error.code, 0)
            return json.loads(client.sendall.call_args[0][0]) if client.sendall.called else None
        payload = {"session_id": "session", "transcript_path": "/srv/claude/projects/project/session.jsonl", "prompt": "p" * 2100, "message": "m" * 400, "notification_type": "permission_prompt"}
        identities = []
        for kind, state in (("start", "working"), ("stop", "complete"), ("notify", "attention"), ("session", "session")):
            event = notify(kind, payload)
            self.assertEqual((event["type"], event["agent"], event["state"], event["sessionId"]), ("agent-activity", "claude", state, "session"))
            self.assertEqual(event["transcriptPath"], payload["transcript_path"])
            self.assertEqual(event["prompt"], "p" * 2000 if kind == "start" else None)
            self.assertEqual(event["message"], "m" * 300 if kind == "notify" else None)
            self.assertEqual(event["token"], "test"); self.assertTrue(event["eventId"].startswith("session:"))
            identities.append(event["eventId"])
        self.assertEqual(len(set(identities)), 4)
        for notification_type in ("elicitation_dialog", "elicitation_url_dialog"):
            event = notify("notify", dict(payload, notification_type=notification_type))
            self.assertEqual(event["state"], "attention")
            self.assertIsNone(event["prompt"])
            self.assertEqual(event["message"], "m" * 300)
        for kind, hook in (("notify", dict(payload, notification_type="idle_prompt")),
                           ("notify", dict(payload, notification_type="auth_success")), ("start", {}), ("unknown", payload)):
            self.assertIsNone(notify(kind, hook))

    def test_notify_shell_events_name_claude_and_default_to_codex(self):
        for args, expected in ((["agent-started", "--version", "claude"], {"agent": "claude", "command": "--version"}),
                               (["agent-exited", "7", "claude"], {"agent": "claude", "exitCode": 7}),
                               (["codex-started", "--version", "claude"], {"type": "codex-started", "agent": "claude", "command": "--version"}),
                               (["codex-exited", "7", "claude"], {"type": "codex-exited", "agent": "claude", "exitCode": 7}),
                               (["agent-started", ""], {"agent": "codex"}), (["agent-exited", "0"], {"agent": "codex", "exitCode": 0}),
                               (["shell-prompt", "0", "1"], {"codexAvailable": False, "claudeAvailable": True})):
            client = mock.MagicMock(); client.__enter__.return_value = client
            with mock.patch("sys.argv", ["notify.py"] + args), mock.patch.dict(os.environ, {"AGENTRIX_TOKEN": "test", "AGENTRIX_SOCKET": "test.sock"}), \
                 mock.patch("os.getcwd", return_value="/srv/project"), mock.patch("socket.AF_UNIX", 1, create=True), mock.patch("socket.socket", return_value=client):
                exec(remote.NOTIFY_SOURCE, {})
            event = json.loads(client.sendall.call_args[0][0])
            for key, value in expected.items(): self.assertEqual(event[key], value)

    def test_claude_wrapper_quotes_hook_commands_for_sh(self):
        python, notify = "/opt/python's tools/python3", "/tmp/agent's path/notify.py"
        source = remote.BASH_SOURCE.split("import json,shlex,sys\n", 1)[1].split("\nPY\n", 1)[0]
        output = io.StringIO()
        with mock.patch("sys.executable", python), mock.patch("sys.argv", ["-", notify, "0", "0"]), contextlib.redirect_stdout(output):
            exec("import json,shlex,sys\n" + source, {})
        hooks = json.loads(output.getvalue())["hooks"]
        for name, kind in (("UserPromptSubmit", "start"), ("Stop", "stop"), ("Notification", "notify"), ("SessionStart", "session")):
            self.assertEqual(shlex.split(hooks[name][0]["hooks"][0]["command"]), [python, notify, "claude-hook", kind])

    def test_claude_status_reads_incrementally_and_preserves_tools_settings_and_queued_prompts(self):
        filename = self.claude_file()
        rows = [
            {"type": "user", "uuid": "u1", "message": {"content": "Remote prompt"}},
            {"type": "assistant", "uuid": "a1", "effort": "high", "perTurnEffort": "xhigh", "message": {"id": "msg-1", "model": "claude-test", "usage": {
                "speed": "fast", "input_tokens": 120, "cache_creation_input_tokens": 40, "cache_read_input_tokens": 80, "output_tokens": 15,
                "service_tier": "standard", "server_tool_use": {"web_search_requests": 1}, "cache_creation": {"ephemeral_5m_input_tokens": 40}, "other": 1}, "content": [
                {"type": "thinking", "thinking": "hidden"}, {"type": "text", "text": "Reading"},
                {"type": "tool_use", "id": "read", "name": "Read", "input": {"file_path": "/srv/project/a.py"}},
                {"type": "tool_use", "id": "skill", "name": "Skill", "input": {"skill": "test-skill", "args": "check"}}]}},
            {"type": "assistant", "isSidechain": True, "message": {"content": "child"}},
            {"type": "attachment", "uuid": "queued", "attachment": {"type": "queued_command", "commandMode": "prompt", "prompt": [{"type": "text", "text": "Queued work"}, {"type": "image", "source": {"data": "hidden"}}]}},
        ]
        filename.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        status = self.worker.claude_status(str(filename), 1000)
        self.assertTrue(status["reset"]); self.assertTrue(status["historyDone"])
        self.assertEqual([row["uuid"] for row in status["records"]], ["u1", "a1", "queued"])
        reply = status["records"][1]
        self.assertEqual(reply["message"]["model"], "claude-test"); self.assertEqual(reply["effort"], "high")
        self.assertEqual(reply["perTurnEffort"], "xhigh")
        self.assertEqual(reply["message"]["id"], "msg-1")
        self.assertEqual(reply["message"]["usage"], {"speed": "fast", "input_tokens": 120, "cache_creation_input_tokens": 40, "cache_read_input_tokens": 80, "output_tokens": 15})
        self.assertEqual([block["type"] for block in reply["message"]["content"]], ["text", "tool_use", "tool_use"])
        result = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "read", "is_error": True, "content": "output" * 10000}]}}
        with filename.open("a", encoding="utf-8") as output: output.write(json.dumps(result))
        self.assertEqual(self.worker.claude_status(str(filename), 1000)["records"], [])
        with filename.open("a", encoding="utf-8") as output: output.write("\n")
        status = self.worker.claude_status(str(filename), 1000)
        self.assertFalse(status["reset"])
        self.assertEqual(status["records"][0]["message"]["content"], [{"type": "tool_result", "tool_use_id": "read", "is_error": True, "content": ""}])
        self.assertEqual(self.worker.claude_status(str(filename), 1000)["records"], [])

    def test_claude_compaction_omits_invalid_usage_and_message_ids(self):
        for usage in (None, [], "invalid", {}, {"input_tokens": True, "cache_creation_input_tokens": 1.5, "cache_read_input_tokens": "2", "output_tokens": False, "speed": 1}):
            with self.subTest(usage=usage):
                kept = remote.compact_claude_record({"type": "assistant", "message": {"id": 1, "content": "Reply", "usage": usage}})
                self.assertEqual(kept["message"], {"role": None, "content": "Reply"})
        for usage in ({"speed": "fast"}, {"input_tokens": 0}):
            kept = remote.compact_claude_record({"type": "assistant", "message": {"content": "Reply", "usage": usage}})
            self.assertEqual(kept["message"]["usage"], usage)

    def test_claude_compaction_keeps_the_queue_of_messages_sent_while_it_works(self):
        kept = remote.compact_claude_record({"type": "queue-operation", "operation": "enqueue", "timestamp": "2026-10-16T06:21:51.207Z", "sessionId": "s", "content": "hi"})
        self.assertEqual(kept, {"type": "queue-operation", "operation": "enqueue", "timestamp": "2026-10-16T06:21:51.207Z", "content": "hi"})
        self.assertEqual(remote.compact_claude_record({"type": "queue-operation", "operation": "dequeue", "timestamp": "t"}), {"type": "queue-operation", "operation": "dequeue", "timestamp": "t"})

    def test_real_claude_user_round_keeps_stops_queue_shapes_and_provenance_over_ssh(self):
        fixture = json.loads((MODULE_PATH.parent.parent / "tests" / "fixtures" / "claude-user-round-background.json").read_text(encoding="utf-8"))
        records = fixture["records"]
        pairs = [(record, remote.compact_claude_record(record)) for record in records]
        pairs = [(record, kept) for record, kept in pairs if kept is not None]
        for record, kept in pairs:
            self.assertEqual(kept.get("timestamp"), record.get("timestamp"))
            self.assertEqual(kept.get("message", {}).get("stop_reason"), record.get("message", {}).get("stop_reason"))
            for key in ("isMeta", "promptSource", "turnOrigin"):
                if key in record: self.assertEqual(kept[key], record[key])
            if "origin" in record: self.assertEqual(kept["origin"]["kind"], record["origin"]["kind"])
            if record["type"] == "queue-operation":
                self.assertEqual(kept.get("content"), record.get("content"))
                self.assertEqual(kept["operation"], record["operation"])
        self.assertEqual(sum(record.get("subtype") == "stop_hook_summary" for _, record in pairs), 3)
        script = r'''
const assert = require('node:assert/strict');
const { CompletionWork } = require('./electron/completion-work.cjs');
const pairs = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const trace = records => {
  const work = new CompletionWork();
  return records.map(record => {
    work.record(record, 'claude', 100000);
    return { turn: work.turn, endedAt: work.endedAt, reviewAt: work.reviewAt,
      tasks: [...work.tasks], notifications: [...work.notifications] };
  });
};
assert.deepEqual(trace(pairs.map(pair => pair[0])), trace(pairs.map(pair => pair[1])));
'''
        subprocess.run(["node", "-e", script], input=json.dumps(pairs), text=True, check=True, cwd=MODULE_PATH.parent.parent)

    def test_claude_compaction_keeps_whether_a_prompt_starts_the_conversation(self):
        first = remote.compact_claude_record({"type": "user", "parentUuid": None, "uuid": "a", "message": {"role": "user", "content": "hi"}})
        later = remote.compact_claude_record({"type": "user", "parentUuid": "a", "uuid": "b", "message": {"role": "user", "content": "more"}})
        self.assertIsNone(first["parentUuid"]); self.assertIn("parentUuid", first)
        self.assertEqual(later["parentUuid"], "a")

    def test_compaction_keeps_a_launched_sub_agents_resolved_model_only_as_a_bounded_string(self):
        # The async_launched shape of Claude Code 2.1.3xx's Agent tool, with placeholder values.
        launched = {"status": "async_launched", "isAsync": True, "agentId": "a0123456789abcdef", "description": "Placeholder task",
                    "resolvedModel": "claude-opus-5-5", "modelsUsed": ["claude-opus-5-5"], "prompt": "private prompt", "outputFile": "/tmp/private.output"}
        def kept(result):
            return remote.compact_claude_record({"type": "user", "toolUseResult": result,
                "message": {"content": [{"type": "tool_result", "tool_use_id": "toolu_launch", "content": "private output"}]}})["toolUseResult"]
        self.assertEqual(kept(launched), {"status": "async_launched", "isAsync": True, "agentId": "a0123456789abcdef", "resolvedModel": "claude-opus-5-5"})
        for model in (None, 42, ["claude-opus-5-5"], {"id": "claude-opus-5-5"}, "m" * (remote.MODEL_NAME_LIMIT + 1)):
            with self.subTest(model=model):
                self.assertNotIn("resolvedModel", kept(dict(launched, resolvedModel=model)))
        self.assertEqual(kept(dict(launched, resolvedModel="m" * remote.MODEL_NAME_LIMIT))["resolvedModel"], "m" * remote.MODEL_NAME_LIMIT)

    def test_compaction_preserves_completion_identities_and_terminal_statuses_without_outputs(self):
        for result in ({"isAsync": True, "agentId": "agent", "status": "async_launched"}, {"backgroundTaskId": "shell"},
                       {"task": {"task_id": "shell", "status": "killed", "output": "private output"}}):
            kept = remote.compact_claude_record({"type": "user", "toolUseResult": dict(result, output="private output"),
                "message": {"content": [{"type": "tool_result", "tool_use_id": "launch", "content": "private output"}]}})
            self.assertNotIn("private output", json.dumps(kept))
            self.assertEqual(kept["toolUseResult"].get("backgroundTaskId"), result.get("backgroundTaskId"))
            if "task" in result: self.assertEqual(kept["toolUseResult"]["task"], {"task_id": "shell", "status": "killed"})
        stop = remote.compact_claude_record({"type": "system", "subtype": "stop_hook_summary", "timestamp": "t", "uuid": "stop"})
        self.assertEqual(stop["subtype"], "stop_hook_summary")
        ended = remote.compact_claude_record({"type": "assistant", "message": {"content": [], "stop_reason": "end_turn"}})
        self.assertEqual(ended["message"]["stop_reason"], "end_turn")
        error = remote.compact_claude_record({"type": "assistant", "isApiErrorMessage": True,
            "message": {"model": "<synthetic>", "stop_reason": None, "content": [{"type": "text", "text": "API request failed."}]}})
        self.assertTrue(error["isApiErrorMessage"])
        self.assertEqual(error["message"]["model"], "<synthetic>")
        for value in ({"agent_id": "child", "output": "private output"}, {"session_id": 42, "output": "private output"},
                      {"exit_code": 130, "output": "private output"}, {"status": {"child": {"completed": "private output"}}},
                      {"agents": [{"agent_name": "child", "agent_status": {"completed": "private output"}}]}):
            compact = remote.completion_output(json.dumps(value))
            self.assertNotIn("private output", compact)
            self.assertTrue(compact)
        self.assertEqual(remote.completion_output("ordinary stdout"), "")

    def test_completion_history_replays_the_record_skipped_at_an_exact_tail_boundary(self):
        first = b'{"type":"system"}\n'
        launch = b'{"type":"assistant","message":{"content":[{"type":"tool_use","name":"Bash","id":"boundary","input":{"run_in_background":true}}]}}\n'
        history, received = remote.CompletionHistory(len(first)), []
        self.assertTrue(history.read(io.BytesIO(first + launch), received.append))
        self.assertEqual(received[-1]["message"]["content"][0]["id"], "boundary")

    def test_completion_history_keeps_receipts_after_large_valid_outputs(self):
        record = {"type": "user", "message": {"content": [{"type": "tool_result", "tool_use_id": "launch", "content": "x" * (2 * 1024 * 1024)}]},
                  "toolUseResult": {"backgroundTaskId": "shell"}}
        data = (json.dumps(record) + "\n").encode()
        history, received = remote.CompletionHistory(len(data) - 1), []
        self.assertTrue(history.read(io.BytesIO(data), lambda record: received.append(remote.compact_claude_record(record))))
        self.assertFalse(history.uncertain); self.assertEqual(received[0]["toolUseResult"]["backgroundTaskId"], "shell")

    def test_completion_replay_cannot_claim_success_if_the_record_budget_discards_an_old_launch(self):
        reader = remote.CodexActivityReader(str(self.root), str(self.root), 1)
        reader.work_history = remote.CompletionHistory(0)
        for number in range(20001):
            reader.record({"type": "response_item", "payload": {"type": "function_call", "call_id": str(number), "name": "test", "arguments": "{}"}}, True)
        self.assertEqual(len(reader.outbox), 20000)
        self.assertTrue(reader.take()["completionUncertain"])

    def test_completion_history_recovers_launches_and_ends_before_the_remote_tail_for_both_agents(self):
        def row(record): return (json.dumps(record) + "\n").encode()
        padding = row({"padding": "x" * 8192})
        for agent in ("claude", "codex"):
            with self.subTest(agent=agent):
                launch = {"type": "assistant", "message": {"content": [{"type": "tool_use", "id": "launch", "name": "Agent", "input": {"run_in_background": True}}]}} if agent == "claude" else {
                    "type": "response_item", "payload": {"type": "function_call", "call_id": "launch", "name": "spawn_agent", "arguments": "{}"}}
                end = {"type": "queue-operation", "operation": "enqueue", "content": "<task-notification><task-id>launch</task-id><status>stopped</status></task-notification>"} if agent == "claude" else {
                    "type": "response_item", "payload": {"type": "function_call_output", "call_id": "launch", "output": '{"agent_id":"child"}'}}
                if agent == "claude":
                    filename = self.claude_file(); reader = remote.ClaudeTranscriptReader(str(filename), 1); compact = remote.compact_claude_record
                else:
                    home = Path(self.temp.name) / "history-codex"; (home / "sessions").mkdir(parents=True)
                    identity = str(uuid.uuid4()); filename = home / "sessions" / ("rollout-" + identity + ".jsonl")
                    reader = remote.CodexActivityReader(str(self.root), str(home), 1); compact = remote.compact_record
                prefix = row(launch) + row(end)
                if agent == "codex": prefix = row({"type": "session_meta", "payload": {"id": identity, "cwd": str(self.root), "source": "cli"}}) + prefix
                filename.write_bytes(prefix + padding * ((remote.HISTORY_WINDOW + remote.LIVE_READ_LIMIT) // len(padding) + 2) + row({"type": "system"}))
                received, done = [], False
                for _ in range(10):
                    reader.read(); status = reader.take(); received.extend(status["records"])
                    if status["historyDone"]: done = True; break
                self.assertTrue(done)
                prefix_records = [record for record in received if record.get("workOnly")]
                for expected in (compact(launch), compact(end)):
                    self.assertIn(dict(expected, workOnly=True), prefix_records)

    def test_claude_queue_compaction_keeps_text_blocks_cancellations_and_provenance(self):
        content = [{"type": "text", "text": "Queued work"}, {"type": "image", "source": {"data": "hidden"}}]
        for operation in ("enqueue", "remove", "dequeue", "popAll", "popOne", "clear"):
            kept = remote.compact_claude_record({"type": "queue-operation", "operation": operation, "content": content,
                                                "reason": "cleared_on_cancel", "origin": {"kind": "peer"}, "humanTurn": False})
            self.assertEqual(kept["content"], [{"type": "text", "text": "Queued work"}])
            self.assertEqual(kept["reason"], "cleared_on_cancel")
            self.assertEqual(kept["origin"], {"kind": "peer"}); self.assertFalse(kept["humanTurn"])
        kept = remote.compact_claude_record({"type": "user", "turnOrigin": "peer", "message": {"content": "Peer text"}})
        self.assertEqual(kept["turnOrigin"], "peer")
        # A scheduled self-check keeps who raised it and which queued send it delivers.
        record = {"type": "attachment", "uuid": "u", "timestamp": "t", "is_meta": True, "promptSource": "scheduled",
                  "attachment": {"type": "queued_command", "prompt": "Check CI", "source_uuid": "send-1", "deliveryId": "d-1", "humanTurn": False}}
        kept = remote.compact_claude_record(record)
        self.assertTrue(kept["is_meta"]); self.assertEqual(kept["promptSource"], "scheduled")
        self.assertEqual({key: kept["attachment"][key] for key in ("source_uuid", "deliveryId", "humanTurn")},
                         {"source_uuid": "send-1", "deliveryId": "d-1", "humanTurn": False})

    def test_claude_usage_reset_fixture_preserves_machine_provenance_in_status_and_history(self):
        fixture = json.loads((MODULE_PATH.parent.parent / "tests" / "fixtures" / "claude-usage-reset.json").read_text(encoding="utf-8"))
        records = fixture["records"]
        kept = [remote.compact_claude_record(record) for record in records]
        self.assertEqual(kept[0]["content"], records[0]["content"])
        self.assertNotIn("content", kept[1])
        for key in ("isMeta", "origin", "promptSource", "turnOrigin"):
            self.assertEqual(kept[2][key], records[2][key])
        filename = self.claude_file()
        filename.write_text("".join(json.dumps(record) + "\n" for record in records), encoding="utf-8")
        status = self.worker.claude_status(str(filename), 1000)
        self.assertEqual(status["records"], kept)
        history = remote.history_records("/srv/project", str(self.root / "absent-codex"), self.worker.claude_home)
        historical = history["claude"][0]["records"]
        self.assertFalse(any(record["type"] == "queue-operation" for record in historical))
        self.assertEqual(historical[0], kept[2])

    def test_claude_status_resets_on_replacement_truncation_or_new_run(self):
        filename = self.claude_file()
        def row(text): return json.dumps({"type": "user", "message": {"content": text}}) + "\n"
        filename.write_text(row("old"), encoding="utf-8")
        self.worker.claude_status(str(filename), 1000)
        filename.rename(filename.with_suffix(".old"))
        filename.write_text(row("replacement longer than old"), encoding="utf-8")
        status = self.worker.claude_status(str(filename), 1000)
        self.assertTrue(status["reset"]); self.assertEqual(status["records"][0]["message"]["content"], "replacement longer than old")
        filename.write_text(row("short"), encoding="utf-8")
        self.assertTrue(self.worker.claude_status(str(filename), 1000)["reset"])
        self.assertTrue(self.worker.claude_status(str(filename), 2000)["reset"])

    def test_claude_status_refuses_paths_outside_projects_and_invalid_times(self):
        filename = self.claude_file()
        filename.write_text("{}\n", encoding="utf-8")
        for path in (None, "session.jsonl", str(self.root / "outside.jsonl"), str(filename.parent.parent),
                     str(filename.parent / ".." / ".." / "outside.jsonl"), str(Path(self.worker.claude_home) / "projects-other" / "session.jsonl")):
            with self.assertRaises(ValueError): self.worker.claude_status(path, 1000)
        for since in (None, "1000", 0, -1):
            with self.assertRaises(ValueError): self.worker.claude_status(str(filename), since)
        missing = filename.with_name("missing.jsonl")
        status = self.worker.claude_status(str(missing), 1000)
        self.assertEqual(status["records"], []); self.assertFalse(status["historyDone"])

    @unittest.skipUnless(os.name == "posix", "the remote side runs on Linux and macOS")
    def test_claude_status_refuses_symlinks_outside_projects(self):
        filename = self.claude_file()
        outside = self.root / "outside.jsonl"; outside.write_text("{}\n", encoding="utf-8")
        filename.symlink_to(outside)
        with self.assertRaises(ValueError): self.worker.claude_status(str(filename), 1000)

    def subagent_file(self, agent_id="a0123456789abcdef"):
        """A followed transcript and where Claude Code writes that sub-agent's records: <session>/subagents/agent-<id>.jsonl."""
        transcript = self.claude_file()
        transcript.write_text(json.dumps({"type": "user", "uuid": "u1", "message": {"content": "Remote prompt"}}) + "\n", encoding="utf-8")
        folder = transcript.parent / "session" / "subagents"
        folder.mkdir(parents=True)
        return transcript, folder / ("agent-%s.jsonl" % agent_id)

    @contextlib.contextmanager
    def subagents_by_path(self, transcript, fail=None):
        """On every platform: the subagents folder opened by its path instead of descriptor-relative opens (tested on their
        own on Linux and macOS), and fail(name) raising for a file that cannot be read."""
        folder = transcript.parent / "session" / "subagents"
        def open_by_name(name, _descriptor):
            if fail: fail(name)
            return open(str(folder / name), "rb")
        with mock.patch.object(remote, "subagent_folder", lambda _path: os.open(str(transcript), os.O_RDONLY)), \
             mock.patch.object(remote, "open_regular", open_by_name):
            yield

    def test_sub_agent_compaction_keeps_only_what_the_row_needs(self):
        rows = [json.loads(line) for line in (FIXTURES / "claude-subagent-ssh.jsonl").read_text(encoding="utf-8").splitlines()]
        compact = [json.loads(line) for line in (FIXTURES / "claude-subagent-ssh.compact.jsonl").read_text(encoding="utf-8").splitlines()]
        kept = [remote.compact_subagent_record(row) for row in rows]
        # tests/agent-calls-rate.test.cjs computes the rate, effort and speed from the same compacted file.
        self.assertEqual(kept, compact)
        self.assertEqual((kept[1]["effort"], kept[1]["message"]["usage"]["speed"]), ("high", "standard"))
        text = json.dumps(kept)
        for private in ("Placeholder reasoning", "/srv/project", "Placeholder file contents", "Placeholder finding", "req_sub_1", "cache_read_input_tokens", "Read"):
            self.assertNotIn(private, text)
        # Each text block on its own and clipped, as the local reader filters them one by one, with the attachments that make a prompt.
        blocks = [{"type": "text", "text": "w" * 1000}, {"type": "text", "text": "<bash-input>ls</bash-input>"}, {"type": "image", "source": {"data": "private"}}, {"type": "thinking", "thinking": "private"}]
        prompt = remote.compact_subagent_record({"type": "user", "isMeta": True, "uuid": "p", "message": {"content": blocks}})
        self.assertEqual(prompt["message"]["content"], [{"type": "text", "text": "w" * remote.PROMPT_MARK_LIMIT}, {"type": "text", "text": "<bash-input>ls</bash-input>"}, {"type": "image"}])
        self.assertTrue(prompt["isMeta"], "provenance tells an automatic message from a prompt")
        reply = remote.compact_subagent_record({"type": "assistant", "effort": 3, "perTurnEffort": "e" * (remote.MODEL_NAME_LIMIT + 1),
            "message": {"id": 1, "model": "m" * (remote.MODEL_NAME_LIMIT + 1), "usage": {"output_tokens": "9", "speed": "warp"}, "content": "text"}})
        self.assertEqual(reply, {"type": "assistant", "message": {"content": []}})
        for record in (None, [], {"type": "system"}, {"type": "queue-operation", "content": "queued"}):
            self.assertIsNone(remote.compact_subagent_record(record))

    def test_sub_agent_reader_reads_bounded_steps_only_after_what_it_read_was_sent(self):
        filename = Path(self.temp.name) / "agent-a1.jsonl"
        row = json.dumps({"type": "assistant", "uuid": "a", "timestamp": "2026-01-01T00:00:01.000Z", "isSidechain": True,
                          "message": {"id": "m", "model": "claude-opus-5-5", "usage": {"output_tokens": 1}, "content": [{"type": "text", "text": "x" * 2000}]}}) + "\n"
        filename.write_text(row * (2 * remote.SUBAGENT_READ_LIMIT // len(row) + 10), encoding="utf-8")
        reader = remote.SubagentReader(filename.name)
        def step(limit=remote.SUBAGENT_READ_LIMIT):
            with filename.open("rb") as source: return reader.read(source, limit)
        self.assertEqual(step(), remote.SUBAGENT_READ_LIMIT)
        self.assertTrue(reader.outbox); self.assertTrue(reader.reset); self.assertFalse(reader.partial)
        self.assertEqual(step(), 0, "nothing more is read while the last step waits to be sent")
        answer = remote.take_subagents([("a1", reader)])["a1"]
        self.assertTrue(answer["reset"]); self.assertTrue(answer["behind"], "the file has more")
        while reader.outbox: remote.take_subagents([("a1", reader)])
        self.assertEqual(step(1000), 1000, "a smaller share of the answer's reading is kept to")
        while reader.behind():
            while reader.outbox: remote.take_subagents([("a1", reader)])
            step()
        self.assertFalse(remote.take_subagents([("a1", reader)])["a1"]["behind"])
        # A replaced file starts over; past the history window its start is left out and the reader says so.
        replacement = filename.with_name("replacement")
        replacement.write_text(json.dumps({"padding": "x" * (remote.HISTORY_WINDOW + 10)}) + "\n" + row, encoding="utf-8")
        os.replace(str(replacement), str(filename))
        step()
        self.assertTrue(reader.reset); self.assertTrue(reader.partial)
        self.assertEqual(reader.offset, filename.stat().st_size - remote.HISTORY_WINDOW + remote.SUBAGENT_READ_LIMIT)
        # The window starts inside the oversized line: a bounded step at a time reaches the row after it.
        for _ in range(remote.HISTORY_WINDOW // remote.SUBAGENT_READ_LIMIT + 1):
            if reader.outbox: break
            step()
        self.assertEqual([record["uuid"] for record in reader.outbox], ["a"])

    def test_sub_agent_records_share_one_budget_per_answer_and_follow_in_later_answers(self):
        record = remote.compact_subagent_record({"type": "assistant", "uuid": "a", "timestamp": "2026-01-01T00:00:01.000Z",
                                                 "message": {"id": "m", "model": "claude-opus-5-5", "usage": {"output_tokens": 1}, "content": []}})
        order = [("a%d" % index, remote.SubagentReader("agent-a%d.jsonl" % index)) for index in range(3)]
        each = remote.SUBAGENTS_BUDGET // len(json.dumps(record, ensure_ascii=True))
        # Readers that found their files and read a step each.
        for index, (_agent_id, reader) in enumerate(order): reader.outbox, reader.file_identity = [record] * each, (1, index)
        answer = remote.take_subagents(order)
        # As the worker writes it to the connection (main).
        self.assertLessEqual(len(json.dumps(answer, ensure_ascii=True, separators=(",", ":"))), remote.SUBAGENTS_BUDGET + 1024)
        self.assertEqual(sorted(answer), ["a0", "a1", "a2"], "a reader that started over says so even when its records wait")
        self.assertEqual([answer[agent_id]["behind"] for agent_id in ("a0", "a1", "a2")], [False, True, True])
        taken = sum(len(entry["records"]) for entry in answer.values())
        while any(reader.outbox for _agent_id, reader in order):
            answer = remote.take_subagents(order)
            self.assertFalse(any(entry["reset"] for entry in answer.values()))
            taken += sum(len(entry["records"]) for entry in answer.values())
        self.assertEqual(taken, 3 * each)
        self.assertEqual(remote.take_subagents([("missing", remote.SubagentReader("agent-missing.jsonl"))]), {}, "a file never found is not mentioned")

    def test_claude_status_delivers_the_transcript_whatever_reading_the_sub_agents_meets(self):
        transcript, _child = self.subagent_file()
        ids = ["a0123456789abcdef"]
        self.worker.claude_status(str(transcript), 1000, ids)
        for index, error in enumerate((NotImplementedError("dir_fd unavailable"), RecursionError("nested"), OSError(errno.ESTALE, "stale"))):
            with self.subTest(error=type(error).__name__), mock.patch.object(remote, "subagent_folder", side_effect=error):
                with transcript.open("a", encoding="utf-8") as output: output.write(json.dumps({"type": "system", "subtype": "stop_hook_summary", "uuid": "stop-%d" % index}) + "\n")
                status = self.worker.claude_status(str(transcript), 1000, ids)
                self.assertEqual([record["uuid"] for record in status["records"]], ["stop-%d" % index], "the transcript's records still go")
                self.assertEqual(status["subagents"], {})

    def test_one_unreadable_sub_agent_leaves_the_others_and_a_deeply_nested_line_is_skipped(self):
        transcript, child = self.subagent_file()
        compact = [json.loads(line) for line in (FIXTURES / "claude-subagent-ssh.compact.jsonl").read_text(encoding="utf-8").splitlines()]
        nested = "[" * 100000 + "]" * 100000 + "\n"
        child.write_text(nested + (FIXTURES / "claude-subagent-ssh.jsonl").read_text(encoding="utf-8"), encoding="utf-8")
        (child.parent / "agent-stale.jsonl").write_text("{}\n", encoding="utf-8")
        def fail(name):
            if name == "agent-stale.jsonl": raise OSError(errno.ESTALE, "stale")
        ids = ["stale", "a0123456789abcdef"]
        self.worker.claude_status(str(transcript), 1000, ids)
        with self.subagents_by_path(transcript, fail):
            status = self.worker.claude_status(str(transcript), 1000, ids)
        self.assertEqual(status["subagents"], {ids[1]: {"records": compact, "reset": True, "partial": False, "behind": False}})

    def test_sub_agents_share_one_reading_budget_per_answer_and_take_turns_starting(self):
        transcript, child = self.subagent_file()
        row = json.dumps({"type": "user", "uuid": "u", "isSidechain": True, "message": {"content": [{"type": "tool_result", "tool_use_id": "t", "content": "x" * 4000}]}}) + "\n"
        ids = ["a%d" % index for index in range(6)]
        for agent_id in ids: (child.parent / ("agent-%s.jsonl" % agent_id)).write_text(row * (remote.SUBAGENT_READ_LIMIT // len(row) + 10), encoding="utf-8")
        self.worker.claude_status(str(transcript), 1000, ids)
        with self.subagents_by_path(transcript):
            first = self.worker.claude_status(str(transcript), 1000, ids)["subagents"]
            readers = self.worker.claude_reader.subagents
            self.assertLessEqual(sum(reader.offset for reader in readers.values()), remote.SUBAGENTS_READ_BUDGET)
            self.assertEqual([agent_id for agent_id in ids if readers[agent_id].offset], ids[:4], "1 MiB is four sub-agents' steps")
            second = self.worker.claude_status(str(transcript), 1000, ids)["subagents"]
        self.assertEqual(list(first)[0], "a0"); self.assertEqual(list(second)[0], "a1", "the next answer starts with the next sub-agent")

    @unittest.skipUnless(os.name == "posix", "the remote side runs on Linux and macOS (descriptor-relative opens)")
    def test_claude_status_follows_the_named_sub_agents_in_the_session_folder_and_drops_the_rest(self):
        transcript, child = self.subagent_file()
        rows = (FIXTURES / "claude-subagent-ssh.jsonl").read_text(encoding="utf-8").splitlines(True)
        compact = [json.loads(line) for line in (FIXTURES / "claude-subagent-ssh.compact.jsonl").read_text(encoding="utf-8").splitlines()]
        child.write_text("".join(rows[:3]), encoding="utf-8")
        ids = ["a0123456789abcdef"]
        first = self.worker.claude_status(str(transcript), 1000, ids)
        self.assertTrue(first["reset"]); self.assertNotIn("subagents", first, "a reset answer replaces the history the ids came from")
        self.assertEqual(self.worker.claude_status(str(transcript), 1000, ids)["subagents"], {ids[0]: {"records": compact[:3], "reset": True, "partial": False, "behind": False}})
        self.assertEqual(self.worker.claude_status(str(transcript), 1000, ids)["subagents"], {ids[0]: {"records": [], "reset": False, "partial": False, "behind": False}})
        with child.open("a", encoding="utf-8") as output: output.write("".join(rows[3:]))
        self.assertEqual(self.worker.claude_status(str(transcript), 1000, ids)["subagents"], {ids[0]: {"records": compact[3:], "reset": False, "partial": False, "behind": False}})
        unsafe = ["..", "../session", "/etc/passwd", "a.b", "a/b", "", 7, None, "a" * 101]
        named = ["missing"] + ["b%d" % index for index in range(20)]
        self.assertEqual(self.worker.claude_status(str(transcript), 1000, unsafe + named)["subagents"], {})
        self.assertEqual(list(self.worker.claude_reader.subagents), named[:remote.SUBAGENT_LIMIT])
        self.assertNotIn("subagents", self.worker.claude_status(str(transcript), 1000))
        self.assertEqual(self.worker.claude_reader.subagents, {}, "the ones no longer asked for are dropped")
        self.assertTrue(self.worker.claude_status(str(transcript), 1000, ids)["subagents"][ids[0]]["reset"], "asked for again, it starts over")

    @unittest.skipUnless(os.name == "posix", "the remote side runs on Linux and macOS (symbolic links, descriptor-relative opens)")
    def test_sub_agent_reads_never_follow_a_link_out_of_the_session_folder(self):
        transcript, child = self.subagent_file()
        ids = ["a0123456789abcdef"]
        outside = self.root / "outside"
        (outside / "subagents").mkdir(parents=True)
        for folder in (outside, outside / "subagents"):
            (folder / child.name).write_text((FIXTURES / "claude-subagent-ssh.jsonl").read_text(encoding="utf-8"), encoding="utf-8")
        self.worker.claude_status(str(transcript), 1000, ids)
        def read(): return self.worker.claude_status(str(transcript), 1000, ids)["subagents"]
        child.symlink_to(outside / "subagents" / child.name)
        self.assertEqual(read(), {}, "a linked sub-agent file")
        child.unlink(); child.parent.rmdir(); child.parent.symlink_to(outside / "subagents")
        self.assertEqual(read(), {}, "a linked subagents folder")
        session = child.parent.parent
        child.parent.unlink(); session.rmdir(); session.symlink_to(outside)
        self.assertEqual(read(), {}, "a linked session folder")

    def test_claude_status_uses_history_window_and_drains_response_budget_before_history_done(self):
        filename = self.claude_file()
        def row(text): return (json.dumps({"type": "user", "message": {"content": text}}) + "\n").encode()
        filename.write_bytes(row("excluded") + (json.dumps({"padding": "x" * (remote.HISTORY_WINDOW + 1000)}) + "\n").encode()
                             + row("recent") + row("a" * remote.RECORD_TEXT_LIMIT) * 20)
        status = self.worker.claude_status(str(filename), 1000)
        self.assertTrue(status["reset"]); self.assertFalse(status["historyDone"])
        work_records = [record for record in status["records"] if record.get("workOnly")]
        self.assertEqual(work_records[0]["message"]["content"], "excluded")
        status = self.worker.claude_status(str(filename), 1000)
        while not status["records"]: status = self.worker.claude_status(str(filename), 1000)
        self.assertFalse(status["historyDone"])
        self.assertEqual(status["records"][0]["message"]["content"], "recent")
        self.assertLessEqual(len(json.dumps(status)), remote.RECORDS_BUDGET + 100)
        next_status = self.worker.claude_status(str(filename), 1000)
        self.assertFalse(next_status["reset"]); self.assertTrue(next_status["historyDone"])
        self.assertEqual(len(status["records"]) + len(next_status["records"]), 21)
        before = self.worker.claude_reader.offset
        with filename.open("ab") as output:
            output.write((json.dumps({"padding": "x" * (remote.LIVE_READ_LIMIT + 1000)}) + "\n").encode() + row("live"))
        self.assertEqual(self.worker.claude_status(str(filename), 1000)["records"], [])
        self.assertEqual(self.worker.claude_reader.offset - before, remote.LIVE_READ_LIMIT)
        self.assertEqual(self.worker.claude_status(str(filename), 1000)["records"][0]["message"]["content"], "live")

    @unittest.skipIf(GIT_TOO_OLD, "the Git panel needs Git 2.11; older Git is named instead")
    def test_git_reads_status_history_and_commit_paths_without_mutation(self):
        def git(*args):
            return subprocess.run(["git", *args], cwd=str(self.root), check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout
        self.assertFalse(self.worker.git("status")["repository"])
        git("init"); git("symbolic-ref", "HEAD", "refs/heads/main")
        git("config", "user.name", "测试 User")
        git("config", "user.email", "test@example.invalid")
        git("config", "core.autocrlf", "false")
        self.assertEqual(self.worker.git("history", 0)["output"], "")
        (self.root / "sub").mkdir()
        (self.root / "sub/中文 文件.txt").write_text("base", encoding="utf-8")
        (self.root / "outside.txt").write_text("outside", encoding="utf-8")
        git("add", "."); git("commit", "-m", "第一次提交")
        commit = git("rev-parse", "HEAD").decode().strip()
        (self.root / "sub/中文 文件.txt").write_text("changed", encoding="utf-8")
        (self.root / "新建.txt").write_text("new", encoding="utf-8")
        before = (self.root / ".git/index").read_bytes()
        status = self.worker.git("status")
        self.assertIn("sub/中文 文件.txt\0", status["output"])
        self.assertIn("? 新建.txt\0", status["output"])
        self.assertEqual((self.root / ".git/index").read_bytes(), before)
        self.assertIn(commit + "\0", self.worker.git("history", 0)["output"])
        self.assertIn("第一次提交", self.worker.git("history", 0)["output"])
        self.assertIn("sub/中文 文件.txt\0", self.worker.git("files", commit)["output"])
        self.worker.root = str(self.root / "sub")
        git("config", "diff.relative", "true")
        self.assertEqual(self.worker.git("status")["prefix"], "sub/")
        self.assertNotIn("outside.txt", self.worker.git("files", commit)["output"])
        with self.assertRaises(ValueError): self.worker.git("files", "--output=outside")
        with self.assertRaises(ValueError): self.worker.git("history", -1)

    @unittest.skipIf(GIT_TOO_OLD, "the Git panel needs Git 2.11; older Git is named instead")
    def test_signed_history_ignores_user_signature_display_setting(self):
        def git(*args):
            return subprocess.run(["git", *args], cwd=str(self.root), check=True, stdout=subprocess.PIPE, stderr=subprocess.PIPE).stdout.decode().strip()
        git("init"); git("symbolic-ref", "HEAD", "refs/heads/main")
        (self.root / "signed.txt").write_text("signed change", encoding="utf-8")
        git("add", ".")
        tree = git("write-tree")
        raw = f"tree {tree}\nauthor Test <test@example.invalid> 1700000000 +0000\ncommitter Test <test@example.invalid> 1700000000 +0000\ngpgsig -----BEGIN PGP SIGNATURE-----\n invalid-test-signature\n -----END PGP SIGNATURE-----\n\nsigned fixture\n"
        obj = Path(self.temp.name) / "signed-commit"
        obj.write_bytes(raw.encode())
        commit = git("hash-object", "-t", "commit", "-w", str(obj))
        git("update-ref", "refs/heads/main", commit)
        git("config", "log.showSignature", "true")
        fields = self.worker.git("history", 0)["output"].split("\0")
        self.assertEqual(fields[0], commit)
        self.assertEqual(fields[5], "signed fixture")
        self.assertEqual(self.worker.git("files", commit)["output"], "A\0signed.txt\0")

    def test_directory_and_media_reads(self):
        (self.root / "src").mkdir()
        (self.root / "中文.txt").write_text("中文文件", encoding="utf-8")
        png = b"\x89PNG\r\n\x1a\n" + b"\0" * 64
        (self.root / "image-without-extension").write_bytes(png)
        (self.root / "page.html").write_text("<h1>Remote page</h1>", encoding="utf-8")
        (self.root / "README.md").write_text("# 远程 Markdown\n\n**正文**", encoding="utf-8")
        (self.root / "clip.mp4").write_bytes(b"video fixture")
        listing = self.worker.directory("", 0)
        self.assertEqual(listing["entries"][0]["name"], "src")
        self.assertEqual(self.worker.preview("中文.txt", 0)["content"], "中文文件")
        self.assertEqual(self.worker.preview("image-without-extension", 0)["kind"], "image")
        self.assertEqual(self.worker.preview("page.html", 0)["kind"], "html")
        self.assertEqual(self.worker.preview("README.md", 0)["kind"], "markdown")
        self.assertEqual(self.worker.preview("clip.mp4", 0)["kind"], "video")
        self.assertEqual(base64.b64decode(self.worker.read("中文.txt", 0, 6)), "中文".encode())

    def test_parent_activity_ignores_child_and_stale_completion(self):
        home = Path(self.temp.name) / "codex"
        sessions = home / "sessions"
        sessions.mkdir(parents=True)
        parent, child = str(uuid.uuid4()), str(uuid.uuid4())
        def event(kind, turn):
            return json.dumps({"type": "event_msg", "timestamp": datetime.now(timezone.utc).isoformat(), "payload": {"type": kind, "turn_id": turn}}) + "\n"
        filename = sessions / ("rollout-" + parent + ".jsonl")
        filename.write_text(json.dumps({"type": "session_meta", "payload": {"id": parent, "cwd": str(self.root), "source": "cli"}}) + "\n" + event("task_started", "parent"), encoding="utf-8")
        (sessions / ("rollout-" + child + ".jsonl")).write_text(json.dumps({"type": "session_meta", "payload": {"id": child, "cwd": str(self.root), "source": {"subagent": "parent"}}}) + "\n" + event("task_complete", "child"), encoding="utf-8")
        reader = remote.CodexActivityReader(str(self.root), str(home), time.time() * 1000)
        self.assertEqual(reader.read()["state"], "working")
        with filename.open("a", encoding="utf-8") as output: output.write(event("task_complete", "old"))
        self.assertEqual(reader.read()["state"], "working")
        completion = event("task_complete", "parent")
        with filename.open("a", encoding="utf-8") as output: output.write(completion[:-1])
        self.assertEqual(reader.read()["state"], "working")
        with filename.open("a", encoding="utf-8") as output: output.write("\n")
        self.assertEqual(reader.read()["state"], "complete")

    def test_conversation_records_go_back_compacted_with_the_status(self):
        # The reading view on the other computer gets the messages, the tools called and which finished; outputs,
        # reasoning and instructions stay here. A new file starts its conversation over; history ends once all is sent.
        home = Path(self.temp.name) / "conversation-home"
        sessions = home / "sessions"
        sessions.mkdir(parents=True)
        identity = str(uuid.uuid4())
        filename = sessions / ("rollout-" + identity + ".jsonl")
        at = datetime.now(timezone.utc).isoformat()
        rows = [
            {"type": "session_meta", "timestamp": at, "payload": {"id": identity, "cwd": str(self.root), "source": "cli", "base_instructions": {"text": "x" * 50000}}},
            {"type": "event_msg", "timestamp": at, "payload": {"type": "task_started", "turn_id": "t1"}},
            {"type": "event_msg", "timestamp": at, "payload": {"type": "item_completed", "item": {"type": "UserMessage", "id": "u1", "content": [{"type": "text", "text": "预处理太慢"}, {"type": "image", "image_url": "data:" + "y" * 90000}]}}},
            {"type": "response_item", "timestamp": at, "payload": {"type": "reasoning", "encrypted_content": "z" * 80000}},
            {"type": "response_item", "timestamp": at, "payload": {"type": "custom_tool_call", "name": "exec", "call_id": "c1", "input": "tools.exec_command({cmd: \"pytest -q\"})"}},
            {"type": "response_item", "timestamp": at, "payload": {"type": "custom_tool_call_output", "call_id": "c1", "output": "o" * 70000}},
            {"type": "event_msg", "timestamp": at, "payload": {"type": "item_completed", "item": {"type": "AgentMessage", "id": "a1", "content": [{"type": "text", "text": "| 节点 | 耗时 |\n| 预处理 | 0.51 |"}]}}},
            {"type": "event_msg", "timestamp": at, "payload": {"type": "token_count", "info": {"total": 1}}},
        ]
        filename.write_text("".join(json.dumps(row) + "\n" for row in rows), encoding="utf-8")
        reader = remote.CodexActivityReader(str(self.root), str(home), 0, identity[:29])
        snapshot = reader.read()
        answer = reader.take()
        self.assertEqual(snapshot["state"], "working")
        self.assertTrue(answer["reset"]); self.assertTrue(answer["historyDone"])
        kinds = [(record["type"], record["payload"].get("type")) for record in answer["records"]]
        self.assertEqual(kinds, [("session_meta", None), ("event_msg", "task_started"), ("event_msg", "item_completed"), ("response_item", "custom_tool_call"), ("response_item", "custom_tool_call_output"), ("event_msg", "item_completed"), ("event_msg", "token_count")])
        self.assertEqual(answer["records"][-1], {"type": "event_msg", "timestamp": at, "payload": {"type": "token_count", "info": {}}})
        self.assertEqual(answer["records"][0]["payload"], {"id": identity, "cwd": str(self.root), "source": "cli"})
        self.assertEqual(answer["records"][2]["payload"]["item"]["content"], [{"type": "text", "text": "预处理太慢"}])
        self.assertEqual(answer["records"][4]["payload"], {"type": "custom_tool_call_output", "call_id": "c1"})
        self.assertLess(len(json.dumps(answer)), 4000)
        # Later growth comes with the next status, without starting over.
        with filename.open("a", encoding="utf-8") as output: output.write(json.dumps({"type": "event_msg", "timestamp": at, "payload": {"type": "agent_message", "message": "完成"}}) + "\n")
        reader.read()
        later = reader.take()
        self.assertFalse(later["reset"])
        self.assertEqual([record["payload"].get("message") for record in later["records"]], ["完成"])

    def test_compacted_records_keep_the_model_effort_and_fast_mode(self):
        turn = remote.compact_record({"type": "turn_context", "timestamp": "t", "payload": {"cwd": "/srv", "model": "gpt-6.1-sol", "effort": "high", "collaboration_mode": {"settings": {"developer_instructions": "long"}}}})
        self.assertEqual(turn["payload"], {"cwd": "/srv", "model": "gpt-6.1-sol", "effort": "high"})
        applied = remote.compact_record({"type": "event_msg", "timestamp": "t", "payload": {"type": "thread_settings_applied", "thread_settings": {
            "model": "gpt-6.1-sol", "service_tier": "priority", "reasoning_effort": "high", "cwd": "/srv", "collaboration_mode": {"settings": {"developer_instructions": "long"}}}}})
        self.assertEqual(applied["payload"], {"type": "thread_settings_applied", "thread_settings": {"model": "gpt-6.1-sol", "reasoning_effort": "high", "service_tier": "priority"}})
        self.assertEqual(remote.compact_record({"type": "turn_context", "payload": {"cwd": "/srv"}})["payload"], {"cwd": "/srv"})

    def test_session_meta_keeps_the_model_provider(self):
        payload = {"id": "session", "cwd": "/srv", "source": "cli", "model_provider": "openai", "base_instructions": {"text": "hidden"}}
        self.assertEqual(remote.compact_record({"type": "session_meta", "timestamp": "t", "payload": payload}), {
            "type": "session_meta", "timestamp": "t", "payload": {"id": "session", "cwd": "/srv", "source": "cli", "model_provider": "openai"}})
        for provider in (None, 1, True, {}):
            with self.subTest(provider=provider):
                self.assertNotIn("model_provider", remote.compact_record({"type": "session_meta", "payload": dict(payload, model_provider=provider)})["payload"])

    def test_token_count_keeps_only_context_usage_and_rate_limit_windows(self):
        usage = {"input_tokens": 23821304, "cached_input_tokens": 21937920, "cache_write_input_tokens": 0,
                 "output_tokens": 77102, "reasoning_output_tokens": 43935, "total_tokens": 23898406}
        window = {"used_percent": 18, "window_minutes": 10080, "resets_at": 1792472784}
        record = {"type": "event_msg", "timestamp": "t", "payload": {"type": "token_count", "extra": "hidden",
            "info": {"total_token_usage": usage, "last_token_usage": usage, "model_context_window": 828400, "extra": "hidden"},
            "rate_limits": {"limit_id": "codex", "limit_name": None, "primary": dict(window, extra="hidden"), "secondary": None,
                            "credits": {"has_credits": True, "unlimited": False, "balance": "62500.0000000000"}, "plan_type": None}}}
        expected_usage = {"input_tokens": 23821304, "cached_input_tokens": 21937920, "output_tokens": 77102, "reasoning_output_tokens": 43935, "total_tokens": 23898406}
        self.assertEqual(remote.compact_record(record), {"type": "event_msg", "timestamp": "t", "payload": {"type": "token_count",
            "info": {"total_token_usage": expected_usage, "last_token_usage": expected_usage, "model_context_window": 828400},
            "rate_limits": {"primary": window, "secondary": None}}})

    def test_token_count_allows_null_info_and_missing_rate_limits(self):
        for info in (None, [], "invalid", 1):
            for limits in ({}, {"rate_limits": None}, {"rate_limits": []}, {"rate_limits": "invalid"}):
                with self.subTest(info=info, limits=limits):
                    payload = dict({"type": "token_count", "info": info}, **limits)
                    self.assertEqual(remote.compact_record({"type": "event_msg", "timestamp": "t", "payload": payload}), {
                        "type": "event_msg", "timestamp": "t", "payload": {"type": "token_count", "info": None}})

    def test_token_count_rejects_invalid_numbers_and_usage_dicts(self):
        record = {"type": "event_msg", "timestamp": "t", "payload": {"type": "token_count", "info": {
            "total_token_usage": {"input_tokens": True, "cached_input_tokens": "2", "output_tokens": 1.5, "reasoning_output_tokens": False, "total_tokens": 0},
            "last_token_usage": None, "model_context_window": True},
            "rate_limits": {"primary": {"used_percent": False, "window_minutes": True, "resets_at": 1.5},
                            "secondary": {"used_percent": 18.5, "window_minutes": 0, "resets_at": 1792472784}}}}
        self.assertEqual(remote.compact_record(record), {"type": "event_msg", "timestamp": "t", "payload": {"type": "token_count",
            "info": {"total_token_usage": {"total_tokens": 0}}, "rate_limits": {"primary": {}, "secondary": {"used_percent": 18.5, "window_minutes": 0, "resets_at": 1792472784}}}})
        record["payload"]["info"] = {"total_token_usage": [], "last_token_usage": "invalid", "model_context_window": 1.5}
        record["payload"]["rate_limits"] = {"primary": [], "secondary": "invalid"}
        self.assertEqual(remote.compact_record(record)["payload"], {"type": "token_count", "info": {}, "rate_limits": {"primary": None, "secondary": None}})

    def test_history_records_excludes_token_counts_before_spending_its_budget(self):
        home = Path(self.temp.name) / "history-home"
        sessions = home / "sessions"
        sessions.mkdir(parents=True)
        identity = str(uuid.uuid4())
        rows = [
            {"type": "session_meta", "payload": {"id": identity, "cwd": str(self.root), "source": "cli"}},
            {"type": "event_msg", "payload": {"type": "agent_message", "message": "Earlier work"}},
        ]
        token_count = {"type": "event_msg", "payload": {"type": "token_count", "info": {"model_context_window": 828400}}}
        filename = sessions / ("rollout-" + identity + ".jsonl")
        filename.write_text("".join(json.dumps(row) + "\n" for row in rows[:1] + [token_count] * 50 + rows[1:] + [token_count] * 50), encoding="utf-8")
        expected = [remote.compact_record(row) for row in rows]
        found = remote.history_records(str(self.root), str(home), str(Path(self.temp.name) / "claude-history"), budget=len(json.dumps(expected, ensure_ascii=True)))
        self.assertEqual(found, {"codex": [{"id": identity, "records": expected}], "claude": []})

    @unittest.skipUnless(os.name == "posix", "the remote side runs on Linux and macOS")
    def test_document_reads_a_markdown_file_anywhere_and_nothing_else(self):
        note = Path(self.temp.name) / "memory" / "CONTEXT.md"
        note.parent.mkdir()
        note.write_text("# 背景\n" + "x" * 100, encoding="utf-8")
        found = self.worker.document(str(note), 8192)
        self.assertEqual(base64.b64decode(found["data"]).decode("utf-8"), note.read_text(encoding="utf-8"))
        self.assertEqual(found["size"], note.stat().st_size)
        self.assertEqual(len(base64.b64decode(self.worker.document(str(note), 4)["data"])), 4)
        for wrong in (str(note.with_suffix(".txt")), "CONTEXT.md", str(note) + "\0.md"):
            with self.assertRaises(ValueError): self.worker.document(wrong, 10)
        with self.assertRaises(ValueError): self.worker.document(str(note), -1)
        with self.assertRaises(OSError): self.worker.document(str(note.parent / "missing.md"), 10)
        (note.parent / "folder.md").mkdir()
        with self.assertRaises((ValueError, OSError)): self.worker.document(str(note.parent / "folder.md"), 10)

    @unittest.skipUnless(os.name == "posix", "the remote side runs on Linux and macOS")
    def test_generated_pictures_are_read_under_codex_home_and_copied_only_into_generated_images(self):
        home = Path(self.temp.name) / "codex"
        picture = home / "generated_images" / "thread" / "猪追老鼠.png"
        picture.parent.mkdir(parents=True)
        picture.write_bytes(b"\x89PNG" + b"a" * 300000)
        # The worker's Codex home: the CODEX_HOME its app-server starts with.
        self.worker.codex_home = str(home)
        self.assertEqual(self.worker.generated_image(str(picture), 0, 0)["size"], picture.stat().st_size)
        self.assertEqual(base64.b64decode(self.worker.generated_image(str(picture), 4, 6)["data"]), b"aaaaaa")
        with self.assertRaises(ValueError): self.worker.generated_image(str(picture), 0, remote.MAX_READ + 1)
        stray = Path(self.temp.name) / "other" / "generated_images" / "thread" / "x.png"
        stray.parent.mkdir(parents=True)
        stray.write_bytes(b"secret")
        (picture.parent / "link.png").symlink_to(stray)
        (picture.parent / "folder.png").mkdir()
        for wrong in (str(stray), str(picture.parent / "link.png"), str(picture.parent / ".." / ".." / ".." / "other" / "generated_images" / "thread" / "x.png"),
                      "generated_images/thread/x.png", str(picture.with_suffix(".txt")), "/" + str(picture), str(picture.parent / "folder.png")):
            with self.assertRaises(ValueError, msg=wrong): self.worker.generated_image(wrong, 0, 0)
            with self.assertRaises(ValueError, msg=wrong): self.worker.generated_copy(wrong, True)

        folder = self.root / "generated-images"
        self.assertEqual(self.worker.generated_copy(str(picture), False), {"path": None})
        self.assertFalse(folder.exists(), "looking for a copy writes nothing")
        self.assertEqual(self.worker.generated_copy(str(picture), True), {"path": "generated-images/猪追老鼠.png"})
        self.assertEqual((folder / "猪追老鼠.png").read_bytes(), picture.read_bytes())
        self.assertEqual(self.worker.generated_copy(str(picture), True), {"path": "generated-images/猪追老鼠.png"}, "the same picture is copied once")
        # Another picture of that name gets the next free number; the copy already there is kept.
        second = home / "generated_images" / "later" / "猪追老鼠.png"
        second.parent.mkdir()
        second.write_bytes(b"\x89PNG" + b"b" * 10)
        self.assertEqual(self.worker.generated_copy(str(second), False), {"path": None})
        self.assertEqual(self.worker.generated_copy(str(second), True), {"path": "generated-images/猪追老鼠-2.png"})
        self.assertEqual(self.worker.generated_copy(str(second), False), {"path": "generated-images/猪追老鼠-2.png"})
        self.assertEqual((folder / "猪追老鼠.png").read_bytes(), picture.read_bytes())
        self.assertEqual(sorted(os.listdir(str(folder))), ["猪追老鼠-2.png", "猪追老鼠.png"], "no temporary file is left")
        # Without hard links the copy is written under its name directly; a refusal names its kind, never the path.
        third = home / "generated_images" / "third" / "猪追老鼠.png"
        third.parent.mkdir()
        third.write_bytes(b"\x89PNG" + b"c" * 10)
        with mock.patch.object(remote.os, "link", side_effect=OSError(remote.errno.EPERM, "Operation not permitted")):
            self.assertEqual(self.worker.generated_copy(str(third), True), {"path": "generated-images/猪追老鼠-3.png"})
        self.assertEqual((folder / "猪追老鼠-3.png").read_bytes(), third.read_bytes())
        fresh = home / "generated_images" / "fresh" / "新.png"
        fresh.parent.mkdir()
        fresh.write_bytes(b"\x89PNG")
        for code, words in ((remote.errno.ENOSPC, "磁盘空间不足。"), (remote.errno.EROFS, "项目所在的磁盘是只读的。"), (remote.errno.EACCES, "没有写入项目文件夹的权限。")):
            with mock.patch.object(remote, "install_file", side_effect=OSError(code, "refused", "/secret/place")):
                with self.assertRaises(ValueError) as refused: self.worker.generated_copy(str(fresh), True)
            self.assertEqual(str(refused.exception), words)
        huge = home / "generated_images" / "huge" / "big.png"
        huge.parent.mkdir()
        with open(str(huge), "wb") as target: target.truncate(remote.GENERATED_BYTES + 1)
        with self.assertRaises(ValueError): self.worker.generated_copy(str(huge), True)
        self.assertFalse((folder / "big.png").exists(), "a picture over the limit is not copied")
        self.assertEqual(sorted(os.listdir(str(folder))), ["猪追老鼠-2.png", "猪追老鼠-3.png", "猪追老鼠.png"])
        # A generated-images that links out of the project is never written through.
        outside = Path(self.temp.name) / "outside"
        outside.mkdir()
        for name in os.listdir(str(folder)): (folder / name).unlink()
        folder.rmdir()
        folder.symlink_to(outside)
        for write in (False, True):
            with self.assertRaises(ValueError): self.worker.generated_copy(str(picture), write)
        self.assertEqual(os.listdir(str(outside)), [])

    @unittest.skipUnless(hasattr(os, "getuid"), "the remote side runs on Linux and macOS")
    def test_history_and_handoff_carry_the_folders_earlier_work(self):
        codex_home, claude_home = Path(self.temp.name) / "codex-h", Path(self.temp.name) / "claude-h"
        day = codex_home / "sessions" / "2026" / "10" / "12"
        day.mkdir(parents=True)
        identity = str(uuid.uuid4())
        (day / ("rollout-" + identity + ".jsonl")).write_text("".join(json.dumps(row) + "\n" for row in [
            {"type": "session_meta", "payload": {"id": identity, "cwd": str(self.root), "source": "cli"}},
            {"type": "event_msg", "payload": {"type": "item_completed", "item": {"type": "UserMessage", "id": "u", "content": [{"type": "text", "text": "预处理太慢"}]}}},
            {"type": "response_item", "payload": {"type": "custom_tool_call_output", "call_id": "c", "output": "x" * 50000}},
        ]), encoding="utf-8")
        folder = claude_home / "projects" / re.sub(r"[^A-Za-z0-9]", "-", str(self.root))
        folder.mkdir(parents=True)
        (folder / "s1.jsonl").write_text("".join(json.dumps(row) + "\n" for row in [
            {"type": "user", "uuid": "u1", "timestamp": "2026-10-12T01:00:00Z", "message": {"role": "user", "content": [{"type": "text", "text": "加上限流"}, {"type": "image", "source": {"data": "y" * 40000}}]}},
            {"type": "assistant", "uuid": "a1", "timestamp": "2026-10-12T01:00:01Z", "message": {"role": "assistant", "content": [{"type": "tool_use", "id": "t", "name": "Edit", "input": {"file_path": "/srv/a.py", "new_string": "z" * 5000}}]}},
            {"type": "user", "uuid": "r1", "timestamp": "2026-10-12T01:00:02Z", "message": {"role": "user", "content": [{"type": "tool_result", "tool_use_id": "t", "content": "w" * 30000}]}},
        ]), encoding="utf-8")
        found = remote.history_records(str(self.root), str(codex_home), str(claude_home))
        self.assertEqual([session["id"] for session in found["codex"]], [identity])
        self.assertEqual([session["id"] for session in found["claude"]], ["s1"])
        claude = found["claude"][0]["records"]
        self.assertEqual(claude[0]["message"]["content"], [{"type": "text", "text": "加上限流"}])
        self.assertEqual(claude[1]["message"]["content"][0]["input"]["file_path"], "/srv/a.py")
        self.assertLessEqual(len(claude[1]["message"]["content"][0]["input"]["new_string"]), 600)
        self.assertLess(len(json.dumps(found)), 8000, "outputs and pictures stay on this computer")
        # The handoff lies in a private folder, at the path the note names.
        self.worker.project_id = "terminal-1"
        path = self.worker.write_handoff("# Earlier work\n")
        self.addCleanup(lambda: os.path.exists(path) and os.unlink(path))
        self.assertEqual(path, self.worker.handoff_path())
        self.assertEqual(Path(path).read_text(encoding="utf-8"), "# Earlier work\n")
        self.assertEqual(os.stat(os.path.dirname(path)).st_mode & 0o777, 0o700)
        self.assertEqual(self.worker.write_handoff(""), path)
        self.assertEqual(Path(path).read_text(encoding="utf-8"), "No earlier work is included in this handoff.\n")

    def test_transcript_window_history_live_budget_and_rebinding(self):
        home = Path(self.temp.name) / "window-home"
        sessions = home / "sessions"
        sessions.mkdir(parents=True)
        identity = str(uuid.uuid4())
        filename = sessions / ("rollout-" + identity + ".jsonl")
        def line(record): return (json.dumps(record) + "\n").encode()
        def event(kind, turn): return line({"type": "event_msg", "payload": {"type": kind, "turn_id": turn}})
        meta = line({"type": "session_meta", "payload": {"id": identity, "cwd": str(self.root), "source": "cli"}})
        # The first bytes at the seek position look like valid JSON but belong to a cut line.
        cut = line({"cut": True})
        complete = event("task_complete", "excluded")
        padding = line({"padding": "x" * (remote.HISTORY_WINDOW - len(cut) - len(complete) - len(line({"padding": ""})))})
        filename.write_bytes(meta + event("task_started", "excluded") + b"invalid partial line " + cut + padding + complete)
        reader = remote.CodexActivityReader(str(self.root), str(home), 0, identity)
        seen = []
        original = reader.record
        def record(value, work_only=False):
            if not work_only: seen.append(value)
            original(value, work_only)
        reader.record = record
        self.assertEqual(reader.read()["state"], "unknown")
        self.assertFalse(reader.history_pending)
        self.assertEqual(seen, [{"type": "event_msg", "payload": {"type": "task_complete", "turn_id": "excluded"}}])
        before = reader.offset
        with filename.open("ab") as output:
            output.write(event("task_started", "live") + line({"padding": "x" * (remote.LIVE_READ_LIMIT + 1000)}) + event("task_complete", "live"))
        self.assertIsNone(reader.read())
        self.assertEqual(reader.offset - before, remote.LIVE_READ_LIMIT)
        self.assertEqual(reader.read()["state"], "complete")
        # Shrink but remain larger than a window; the old turn must not survive.
        filename.write_bytes(meta + line({"padding": "x" * (remote.HISTORY_WINDOW + 1000)}) + complete)
        result = reader.read()
        while result is None: result = reader.read()
        self.assertEqual(result["state"], "unknown")
        filename.rename(filename.with_suffix(".old"))
        filename.write_bytes(meta + line({"padding": "x" * (remote.HISTORY_WINDOW + 2000)}) + event("task_started", "replacement"))
        result = reader.read()
        while result is None: result = reader.read()
        self.assertEqual(result["state"], "working")
        self.assertEqual(reader.snapshot["turnId"], "replacement")

    def test_large_unicode_pages_are_lossless(self):
        content = "A" * (remote.PAGE_BYTES - 1) + "中文🙂\ufeff内容\n" * 40000
        for encoding, bom in (("utf-8", b""), ("utf-16le", b"\xff\xfe"), ("utf-16be", b"\xfe\xff")):
            (self.root / "large.txt").write_bytes(bom + content.encode(encoding))
            first = self.worker.preview("large.txt", 0)
            pages = [self.worker.preview("large.txt", index) for index in range(first["page"]["count"])]
            self.assertEqual("".join(page["content"] for page in pages), content)
            for left, right in zip(pages, pages[1:]): self.assertEqual(left["page"]["byteEnd"], right["page"]["byteStart"])

    def test_page_edits_preserve_unicode_encoding_and_reject_conflicts(self):
        for encoding, bom in (("utf-8", b"\xef\xbb\xbf"), ("utf-16le", b"\xff\xfe"), ("utf-16be", b"\xfe\xff")):
            original = bom + ("中文🙂 line\r\n" * 70000).encode(encoding)
            filename = self.root / "editable.txt"
            filename.write_bytes(original)
            preview = self.worker.preview("editable.txt", 1)
            replacement = "edited\n第二行🙂"
            payload = base64.b64encode(replacement.encode("utf-8")).decode("ascii")
            self.worker.save_file("editable.txt", 1, preview["revision"], payload)
            expected = original[:preview["page"]["byteStart"]] + replacement.replace("\n", "\r\n").encode(encoding) + original[preview["page"]["byteEnd"]:]
            self.assertEqual(filename.read_bytes(), expected)
            current = self.worker.preview("editable.txt", 0)
            filename.write_text("external content", encoding="utf-8")
            with self.assertRaisesRegex(ValueError, "其他程序修改"):
                self.worker.save_file("editable.txt", 0, current["revision"], payload)
            self.assertEqual(filename.read_text(encoding="utf-8"), "external content")

    def test_page_boundaries_preserve_crlf_and_unicode_when_editing_either_side(self):
        filename = self.root / "boundary.txt"
        for encoding, bom in (("utf-8", b""), ("utf-8", b"\xef\xbb\xbf"), ("utf-16le", b"\xff\xfe"), ("utf-16be", b"\xfe\xff")):
            units = remote.PAGE_BYTES // (1 if encoding == "utf-8" else 2)
            originals = ["x" * (units - 1) + "\r\n" + "y" * (units - 2) + "\r\nTAIL中文🙂\r\nlast"]
            # A UTF-16 smile uses a surrogate pair; UTF-8 covers every interior byte of both widths.
            originals += ["x" * (units - offset) + "🙂\r\nTAIL中文\r\nlast" for offset in ([1, 2, 3] if encoding == "utf-8" else [1])]
            if encoding == "utf-8": originals += ["x" * (units - offset) + "中\r\nTAIL\r\nlast" for offset in (1, 2)]
            for original in originals:
                with self.subTest(encoding=encoding, length=len(original), bom=bom):
                    filename.write_bytes(bom + original.encode(encoding))
                    first = self.worker.preview("boundary.txt", 0)
                    pages = [self.worker.preview("boundary.txt", index) for index in range(first["page"]["count"])]
                    self.assertEqual("".join(page["content"] for page in pages), original)
                    self.assertEqual(pages[0]["page"]["byteStart"], len(bom))
                    self.assertEqual(pages[-1]["page"]["byteEnd"], filename.stat().st_size)
                    for left, right in zip(pages, pages[1:]):
                        self.assertEqual(left["page"]["byteEnd"], right["page"]["byteStart"])
                        self.assertFalse(left["content"].endswith("\r") and right["content"].startswith("\n"))
                    expected = original
                    for index in range(len(pages)):
                        page = self.worker.preview("boundary.txt", index)
                        before, after = ("x", "X") if index == 0 else ("last", "LAST") if index == len(pages) - 1 else ("y", "Y")
                        self.assertIn(before, page["content"])
                        edited = page["content"].replace("\r\n", "\n").replace(before, after, 1)
                        payload = base64.b64encode(edited.encode("utf-8")).decode("ascii")
                        self.worker.save_file("boundary.txt", index, page["revision"], payload)
                        expected = expected.replace(before, after, 1)
                        self.assertEqual(filename.read_bytes(), bom + expected.encode(encoding))

    def test_traversal_and_non_files_are_rejected(self):
        for filename in ("../outside", "/etc/passwd", "bad\0path", "a\\b"):
            with self.assertRaises(ValueError): self.worker.resolve(filename)
        with self.assertRaises(ValueError): self.worker.preview("", 0)
        with self.assertRaises(ValueError): self.worker.read("file", 0, remote.MAX_READ + 1)
        if os.name == "posix":
            outside = Path(self.temp.name) / "outside"
            outside.write_text("private", encoding="utf-8")
            (self.root / "escape").symlink_to(outside)
            with self.assertRaises(ValueError): self.worker.preview("escape", 0)

    @unittest.skipUnless(hasattr(os, "getuid"), "the remote side runs on Linux and macOS")
    def test_pasted_picture_lands_in_a_private_temporary_folder_by_absolute_path(self):
        data = b"\x89PNG\r\n\x1a\n" + b"picture" * 60000
        transfer = self.worker.start_image("png", len(data))["id"]
        for offset in range(0, len(data), remote.MAX_READ): self.worker.upload_chunk(transfer, offset, base64.b64encode(data[offset:offset + remote.MAX_READ]).decode())
        saved = Path(self.worker.finish_upload(transfer)["path"])
        self.addCleanup(lambda: saved.exists() and saved.unlink())
        self.assertTrue(saved.is_absolute())
        self.assertEqual(saved.read_bytes(), data)
        self.assertEqual(saved.parent, Path(tempfile.gettempdir()) / f"agentrix-images-{os.getuid()}")
        self.assertEqual(saved.parent.stat().st_mode & 0o777, 0o700)
        self.assertFalse(list(saved.parent.glob(".agentrix-upload-*")))
        # Only pictures, and not too large; the project itself is untouched.
        with self.assertRaises(ValueError): self.worker.start_image("sh", 10)
        with self.assertRaises(ValueError): self.worker.start_image("png", 26 * 1024 * 1024)
        self.assertEqual(list(self.root.iterdir()), [])

    def test_old_git_is_named_instead_of_failing_on_its_options(self):
        self.worker._git_version = (1, 8, 3)
        with self.assertRaisesRegex(ValueError, "1.8.3"): self.worker.git("status")
        self.assertEqual(self.worker.no_relative(), [])
        self.worker._git_version = (2, 43, 0)
        self.assertEqual(self.worker.no_relative(), ["--no-relative"])

    def test_rollout_times_are_read_without_fromisoformat(self):
        self.assertEqual(remote.record_time("1970-01-01T00:00:01.5Z"), 1500)
        self.assertEqual(remote.record_time("1970-01-01T08:00:00+08:00"), 0)
        self.assertEqual(remote.record_time("2026-10-12T05:56:02.121Z"), 1791784562121)
        self.assertEqual(remote.record_time("not a time"), 0)
        self.assertEqual(remote.record_time(None), 0)

    def test_file_mutations_and_upload_do_not_overwrite_existing_data(self):
        self.worker.create("", "新目录", "directory")
        self.worker.create("新目录", "first.txt", "file")
        original = self.root / "新目录" / "first.txt"
        original.write_text("keep", encoding="utf-8")
        with self.assertRaises(FileExistsError): self.worker.create("新目录", "first.txt", "file")
        self.worker.rename("新目录/first.txt", "renamed.txt")
        self.worker.create("新目录", "exists.txt", "file")
        with self.assertRaises(ValueError): self.worker.rename("新目录/renamed.txt", "exists.txt")
        data = b"upload fixture" * 50000
        transfer = self.worker.start_upload("新目录", "renamed.txt", len(data))["id"]
        for offset in range(0, len(data), remote.MAX_READ): self.worker.upload_chunk(transfer, offset, base64.b64encode(data[offset:offset + remote.MAX_READ]).decode())
        result = self.worker.finish_upload(transfer)
        self.assertEqual((self.root / result["path"]).read_bytes(), data)
        self.assertEqual((self.root / "新目录/renamed.txt").read_text(), "keep")
        canceled = self.worker.start_upload("新目录", "cancel.txt", 9)["id"]
        with self.assertRaises(ValueError): self.worker.finish_upload(canceled)
        self.worker.cancel_upload(canceled)
        self.assertFalse((self.root / "新目录/cancel.txt").exists())
        self.assertFalse(list((self.root / "新目录").glob(".agentrix-upload-*")))
        self.worker.remove(result["path"])
        self.assertFalse((self.root / result["path"]).exists())
        for relative in ("", "../outside", "/outside"):
            with self.assertRaises(ValueError): self.worker.remove(relative)

    def test_deleting_remote_link_preserves_external_target(self):
        if os.name != "posix": self.skipTest("POSIX symlink behavior")
        outside = Path(self.temp.name) / "outside"
        outside.mkdir(); (outside / "keep.txt").write_text("keep")
        (self.root / "link").symlink_to(outside, target_is_directory=True)
        with self.assertRaises(ValueError): self.worker.create("link", "escape.txt", "file")
        self.worker.remove("link")
        self.assertEqual((outside / "keep.txt").read_text(), "keep")


    def test_terminals_on_the_host_are_channels_of_one_worker(self):
        import queue
        import threading
        other = Path(self.temp.name) / "other"
        other.mkdir()
        (other / "only-here.txt").write_text("x", encoding="utf-8")
        lines, written, channels = queue.Queue(), [], {}
        send = lambda message: lines.put((json.dumps({"channel": message["channel"], **message}) + "\n").encode())
        def wait(found):
            for _ in range(250):
                match = [message for message in list(written) if found(message)]
                if match: return match[0]
                time.sleep(0.02)
            self.fail("no such message in %r" % written)
        # The shell itself needs a Linux PTY; the channels around it are the same everywhere.
        def spawn(worker, _cols, _rows, note):
            worker.guide_state_dir = str(Path(self.temp.name) / "channel-guides")
            worker.agent_context = worker.startup_note(note, guide=worker.guide)

        with mock.patch.object(remote.Worker, "spawn_terminal", spawn):
            server = threading.Thread(target=remote.serve, args=(lambda _size: lines.get(), written.append, channels), daemon=True)
            server.start()
            guide = {"key": "a" * 64, "text": "Read-only reference."}
            send({"op": "open", "channel": 1, "path": str(self.root), "token": "one", "projectId": "p", "guide": guide, "readingNote": "{AGENTRIX_ROUTING}"})
            send({"op": "open", "channel": 2, "path": str(other), "token": "two", "projectId": "p", "guide": None})
            send({"op": "open", "channel": 3, "path": str(Path(self.temp.name) / "missing"), "token": "three", "projectId": "p"})
            first_info = wait(lambda m: m["type"] == "ready" and m["channel"] == 1)["info"]
            second_info = wait(lambda m: m["type"] == "ready" and m["channel"] == 2)["info"]
            self.assertEqual(first_info["root"], os.path.realpath(self.root))
            self.assertEqual(Path(first_info["context"]).read_text(encoding="utf-8"), guide["text"])
            self.assertEqual(second_info["root"], os.path.realpath(other))
            self.assertEqual(second_info["context"], "")
            self.assertIn("不存在", wait(lambda m: m["type"] == "error" and m.get("channel") == 3)["error"])
            send({"op": "directory", "channel": 2, "id": 7, "path": ""})
            listing = wait(lambda m: m["type"] == "response" and m["id"] == 7)
            self.assertEqual((listing["channel"], [entry["name"] for entry in listing["value"]["entries"]]), (2, ["only-here.txt"]))
            first = channels[1].worker
            send({"op": "shutdown", "channel": 1})
            send({"op": "directory", "channel": 1, "id": 8, "path": ""})
            send({"op": "directory", "channel": 2, "id": 9, "path": ""})
            self.assertEqual(wait(lambda m: m["type"] == "response" and m["id"] == 9)["channel"], 2)
            self.assertTrue(first.stopping)
            self.assertFalse([m for m in written if m.get("id") == 8])
            # A partial oversized open is drained, and malformed opens affect only their named channel.
            second = channels[2].worker
            lines.put(b'{"channel":4,"op":"open","guide":"' + b"x" * remote.MAX_OPEN_MESSAGE)
            lines.put(b'more data"}\n')
            self.assertIn("过大", wait(lambda m: m["type"] == "error" and m.get("channel") == 4)["error"])
            lines.put(b'{"channel":5,"op":"open",broken}\n')
            wait(lambda m: m["type"] == "error" and m.get("channel") == 5)
            send({"op": "open", "channel": 6, "path": str(self.root), "token": "invalid-guide", "projectId": "p", "guide": {"key": "b" * 64}})
            self.assertIn("Invalid remote routing guide", wait(lambda m: m["type"] == "error" and m.get("channel") == 6)["error"])
            lines.put(b'{"channel":[],"op":"open"}\n')
            lines.put(b'[]\n')
            lines.put(b"not a message\n")
            send({"op": "directory", "channel": 2, "id": 10, "path": ""})
            self.assertEqual(wait(lambda m: m["type"] == "response" and m.get("id") == 10)["channel"], 2)
            self.assertFalse(second.stopping)
            self.assertTrue(server.is_alive())
            self.assertTrue(all("channel" in message for message in written))
            lines.put(b"")
            server.join(5)
            self.assertFalse(server.is_alive())
            self.assertTrue(second.stopping)

class RemoteClaudeFastSettingsTest(unittest.TestCase):
    def setUp(self):
        directory = tempfile.TemporaryDirectory()
        self.addCleanup(directory.cleanup)
        self.file = Path(directory.name, "settings.json")
        self.messages = []
        self.channel = remote.Channel(1, self.messages.append)
        self.addCleanup(self.channel.close)
        self.worker = self.channel.worker
        self.worker.claude_fast_home = directory.name
        if os.name != "posix":
            for patch in (mock.patch.object(remote, "open_regular", lambda filename: open(filename, "rb")),
                          mock.patch.object(os, "fchmod", create=True)):
                patch.start()
                self.addCleanup(patch.stop)

    def request(self, **fields):
        identity = len(self.messages) + 1
        self.channel.dispatch(dict(fields, op="claude-fast-settings", id=identity))
        response = self.messages[-1]
        self.assertEqual((response["channel"], response["id"]), (1, identity))
        return response

    def test_fast_default_restores_original_bytes_for_both_switch_directions(self):
        for target, before, after in (
            (True, b'\xef\xbb\xbf{ "theme" : "dark" }\r\n', b'{"theme":"dark","fastMode":true}'),
            (False, b'{ "fastMode": true, "theme": "dark" }\r\n', b'{"theme":"dark"}'),
        ):
            self.file.write_bytes(before)
            reply = self.request(target=target)
            token = reply["value"]
            self.assertRegex(token, r"^[a-f0-9]{32}$")
            self.assertNotIn("dark", json.dumps(reply))
            self.file.write_bytes(after)
            self.assertIsNone(self.request(token=token, confirmed=True)["value"])
            self.assertEqual(self.file.read_bytes(), before)
            if os.name == "posix": self.assertEqual(self.file.stat().st_mode & 0o777, 0o600)
            self.assertEqual(list(self.file.parent.iterdir()), [self.file])
            self.assertFalse(self.request(token=token, confirmed=True)["ok"])

    def test_fast_default_preserves_unconfirmed_conflicting_and_concurrent_edits(self):
        self.file.write_text('{"theme":"dark","fastMode":false}', encoding="utf-8")
        token = self.request(target=True)["value"]
        other = remote.Worker(lambda _: None)
        other.claude_fast_home = self.worker.claude_fast_home
        with self.assertRaises(ValueError): other.claude_fast_settings({"target": True})
        with self.assertRaises(ValueError): other.claude_fast_settings({"token": token, "confirmed": True})
        self.file.write_text('{"theme":"light","fastMode":true}', encoding="utf-8")
        self.assertTrue(self.request(token=token, confirmed=False)["ok"])
        self.assertEqual(json.loads(self.file.read_bytes()), {"theme": "light", "fastMode": True})
        token = self.request(target=False)["value"]
        self.file.write_text('{"theme":"light","fastMode":false}', encoding="utf-8")
        self.assertTrue(self.request(token=token, confirmed=True)["ok"])
        self.assertEqual(json.loads(self.file.read_bytes()), {"theme": "light", "fastMode": False})
        token = self.request(target=True)["value"]
        self.file.write_text('{"theme":"blue","fastMode":true}', encoding="utf-8")
        read = remote.read_fast_settings
        def read_while_edited(filename):
            if list(self.file.parent.glob(".agentrix-fast-*")):
                self.file.write_text('{"theme":"blue","fastMode":true,"effortLevel":"max"}', encoding="utf-8")
            return read(filename)
        with mock.patch.object(remote, "read_fast_settings", side_effect=read_while_edited):
            self.assertTrue(self.request(token=token, confirmed=True)["ok"])
        self.assertEqual(json.loads(self.file.read_bytes()), {"theme": "blue", "fastMode": False, "effortLevel": "max"})

    def test_fast_default_masks_read_and_restore_failures_and_requires_a_launch(self):
        folder = self.worker.claude_fast_home
        self.worker.claude_fast_home = None
        self.assertFalse(self.request(target=True)["ok"])
        self.worker.claude_fast_home = folder
        for invalid in ('broken JSON', '{"fastMode":NaN}'):
            self.file.write_text(invalid, encoding="utf-8")
            self.assertFalse(self.request(target=True)["ok"])
        self.file.unlink()
        token = self.request(target=True)["value"]
        self.file.write_text('{"fastMode":true}', encoding="utf-8")
        with mock.patch.object(os, "replace", side_effect=OSError(str(self.file))):
            reply = self.request(token=token, confirmed=True)
        self.assertFalse(reply["ok"])
        self.assertEqual(reply["error"], remote.FAST_SETTINGS_ERROR)
        self.assertEqual(list(self.file.parent.iterdir()), [self.file])
        token = self.request(target=False)["value"]
        self.file.write_text('{"theme":"dark"}', encoding="utf-8")
        self.request(token=token, confirmed=True)
        self.assertEqual(json.loads(self.file.read_bytes()), {"theme": "dark", "fastMode": True})

    def test_fast_settings_home_follows_the_authenticated_launch_until_exit(self):
        worker, folder = self.worker, self.file.parent
        worker.token, worker.project_id = "fixture-key", "fixture-project"
        worker.launch_note_ready = mock.Mock()
        route = {"home": str(folder), "configDir": str(folder / "custom"), "secureDir": None, "overridden": False}
        events = [("agent-started", route), ("agent-activity", dict(route, configDir=None)), ("agent-exited", route)]
        clients = []
        for kind, config in events:
            client = mock.MagicMock()
            client.__enter__.return_value = client
            event = dict(type=kind, agent="claude", token=worker.token, accountRoute=config)
            client.recv.return_value = (json.dumps(event) + "\n").encode("utf-8")
            clients.append((client, None))
        homes = []
        def emit(message):
            self.assertNotIn("accountRoute", message["event"])
            homes.append(worker.claude_fast_home)
            if message["event"]["type"] == "agent-started": worker.launch_note_ready.set()
        worker.emit = emit
        for client, _ in clients:
            worker.handle_event_connection(client, mock.Mock())
        self.assertEqual(homes, [route["configDir"], route["configDir"], None])


def write_shell_notifier(root):
    script = 'process.stdout.write(require("./integration/shims/intercept.cjs").runtimeFiles()["shims/launchers.cjs"].split("\\n")[0])'
    declaration = subprocess.check_output(["node", "-e", script], cwd=MODULE_PATH.parent.parent, encoding="utf-8")
    prefix = "const terminalWire = "
    wire = json.loads(declaration[len(prefix):-1])
    (root / "terminal-wire.json").write_text(json.dumps(wire), encoding="utf-8")
    (root / "notify.py").write_text(remote.NOTIFY_SOURCE, encoding="utf-8")


class RemoteCodexShellNotifyTest(unittest.TestCase):
    @unittest.skipUnless(os.path.exists(os.environ.get("AGENTRIX_TEST_BASH", "/bin/bash")), "needs Bash")
    def test_ssh_claude_calls_mcp_only_for_conductor_conversations_and_names_missing_requirements(self):
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            cli = root / "claude"
            cli.write_text('#!/bin/sh\nprintf "CLI=%s\\n" "$@"\n', encoding="utf-8", newline="\n")
            cli.chmod(0o755)
            write_shell_notifier(root)
            probe = root / "probe.sh"
            (root / "dispatch.json.mode").write_text("conductor", encoding="utf-8")
            probe.write_text(remote.BASH_SOURCE + '''
PATH="$PWD:$PATH"
claude 'fix the test'
claude -p 'print this'
claude --version
__pg_role_tools=''
claude 'missing tools'
printf 'MISSING=%s\n' "$?"
printf native > dispatch.json.mode
claude 'native conversation'
''', encoding="utf-8", newline="\n")
            role_config = '--mcp-config=' + json.dumps({"mcpServers": {"agentrix": {"command": "/bin/node"}}})
            role_error = "Agentrix role tools are unavailable over SSH (remote Git 2.11 or later is required)."
            env = dict(os.environ, HOME=root.as_posix(), AGENTRIX_ROOT=root.as_posix(), AGENTRIX_PYTHON=sys.executable,
                       AGENTRIX_NOTIFY_FILE=(root / "notify.py").as_posix(), AGENTRIX_READING_NOTE_FILE=(root / "note").as_posix(),
                       AGENTRIX_READING_NOTE="Existing note.", AGENTRIX_CLAUDE_LEAD_FILE=(root / "dispatch.json.lead").as_posix(),
                       AGENTRIX_ROLE_TOOLS=role_config, AGENTRIX_ROLE_ERROR=role_error)
            result = subprocess.run([os.environ.get("AGENTRIX_TEST_BASH", "/bin/bash"), "--noprofile", "--norc", probe.as_posix()],
                                    env=env, capture_output=True, encoding="utf-8", timeout=30, check=True)
            words = [line[4:] for line in result.stdout.splitlines() if line.startswith("CLI=")]
            launches = [words[index + 2: next((at for at in range(index + 1, len(words)) if words[at] == "--settings"), len(words))]
                        for index, word in enumerate(words) if word == "--settings"]
            note = ["--append-system-prompt", "Existing note."]
            self.assertEqual(launches, [note + [role_config, "fix the test"], note + ["-p", "print this"], note + ["--version"], note + ["native conversation"]])
            self.assertIn("MISSING=1", result.stdout.splitlines())
            self.assertIn("无法加载远端角色工具", result.stderr)

    def test_manual_codex_request_is_acknowledged_without_waiting_for_a_terminal_launch_note(self):
        worker = object.__new__(remote.Worker)
        worker.stopping = False; worker.token = "key"; worker.project_id = "p"
        worker.sequence = 0; worker.sequence_lock = threading.Lock()
        worker.launch_note_ready = mock.Mock()
        event = {"type": "codex-started", "agent": "codex", "token": "key", "cwd": "/remote/sub", "args": ["resume", "--last"]}
        client = mock.MagicMock(); client.__enter__.return_value = client
        client.recv.return_value = (json.dumps(event) + "\n").encode()
        events = []
        def emit(value):
            events.append(value); worker.stopping = True
        worker.emit = emit
        worker.handle_event_connection(client, mock.Mock())
        worker.launch_note_ready.wait.assert_not_called()
        client.sendall.assert_called_once_with(b"\n")
        self.assertEqual(events[0]["event"]["type"], "agent-started")
        self.assertEqual(events[0]["event"]["args"], ["resume", "--last"])
        self.assertEqual(events[0]["event"]["sessionKey"], "key")
        self.assertEqual(events[0]["event"]["projectId"], "p")

    def test_manual_codex_request_keeps_argv_on_existing_authenticated_shell_channel(self):
        args = ["resume", "11111111-1111-4111-8111-111111111111", "-m", "fixture", '中文 "quoted" \\ end']
        client = mock.MagicMock(); client.__enter__.return_value = client
        with mock.patch("sys.argv", ["notify.py", "agent-started", "", "codex", json.dumps(args)]), \
             mock.patch.dict(os.environ, {"AGENTRIX_TOKEN": "test", "AGENTRIX_SOCKET": "test.sock"}), \
             mock.patch("socket.AF_UNIX", 1, create=True), mock.patch("socket.socket", return_value=client):
            exec(remote.NOTIFY_SOURCE, {})
        event = json.loads(client.sendall.call_args[0][0])
        self.assertEqual(event["type"], "agent-started")
        self.assertEqual(event["agent"], "codex")
        self.assertEqual(event["token"], "test")
        self.assertEqual(event["args"], args)
        self.assertNotIn("command", event)
        self.assertNotIn("exitCode", event)

    @unittest.skipUnless(os.path.exists(os.environ.get("AGENTRIX_TEST_BASH", "/bin/bash")), "needs Bash")
    def test_typed_codex_runs_the_cli_for_management_commands_only(self):
        """The shell function alone: a stand-in CLI beside the probe prints its arguments and exits with 7 (or the PATH
        holds only the system folders, for a host without Codex); the emitter prints the request."""
        with tempfile.TemporaryDirectory() as folder:
            root = Path(folder)
            write_shell_notifier(root)
            cli = root / "codex"
            cli.write_text('#!/bin/sh\nfor word in "$@"; do printf \'RAN=%s\n\' "$word"; done\nexit 7\n', encoding="utf-8", newline="\n")
            cli.chmod(0o755)
            probe = root / "probe.sh"
            probe.write_text(remote.BASH_SOURCE + "\n__pg_emit() { printf 'REQUEST=%s\n' \"$4\"; }\n"
                             + "PATH=${PROBE_INSTALLED:+$(cd -- \"$(dirname -- \"$0\")\" && pwd):}/usr/bin:/bin\ncodex \"$@\"\nprintf 'STATUS=%s\n' \"$?\"\n", encoding="utf-8", newline="\n")
            def typed(args, installed=True):
                env = dict(os.environ, HOME=root.as_posix(), AGENTRIX_ROOT=root.as_posix(), AGENTRIX_PYTHON=sys.executable,
                           AGENTRIX_NOTIFY_FILE=(root / "notify.py").as_posix(), PROBE_INSTALLED="1" if installed else "")
                lines = subprocess.run([os.environ.get("AGENTRIX_TEST_BASH", "/bin/bash"), "--noprofile", "--norc", probe.as_posix(), *args],
                                       env=env, capture_output=True, encoding="utf-8", timeout=30).stdout.splitlines()
                request = [json.loads(line[8:]) for line in lines if line.startswith("REQUEST=")]
                return [line[4:] for line in lines if line.startswith("RAN=")], request, lines[-1]
            for args in (["--version"], ["-h"], ["login", "--device-auth"], ["mcp", "add", "中文 name", "--env", 'A="b c"', ""], ["update"]):
                self.assertEqual(typed(args), (args, [], "STATUS=7"), args)
            for args in ([], ["resume", "--last"], ["exec", "task"], ["review"], ["修复登录页"], ["Login"], ["login logout"], ["-v"], ["--model", "fixture", "login"]):
                self.assertEqual(typed(args), ([], [args], "STATUS=0"), args)
            self.assertEqual(typed(["--version"], installed=False), ([], [], "STATUS=127"))
            self.assertEqual(typed(["resume", "--last"], installed=False), ([], [["resume", "--last"]], "STATUS=0"))


# What Python 3.7 and later added, which the remote's Python 3.6 (docs/usage.md) refuses. Two checks, each with its share:
# this syntax-tree check runs everywhere without a network and also reads the Python the worker writes out (NOTIFY_SOURCE,
# the shell's heredoc), which vermin cannot see in strings; CI's pinned vermin (Linux SSH integration) is the authority
# for the worker file itself, with its full table of library changes.
NEWER_ATTRIBUTES = {("datetime", "fromisoformat"), ("date", "fromisoformat"), ("asyncio", "run"), ("asyncio", "create_task"),
    ("contextlib", "nullcontext"), ("contextlib", "asynccontextmanager"), ("time", "time_ns"), ("time", "monotonic_ns"),
    ("time", "perf_counter_ns"), ("math", "prod"), ("math", "isqrt"), ("math", "dist"), ("math", "comb"), ("math", "perm"),
    ("functools", "cached_property"), ("functools", "cache"), ("shlex", "join"), ("os", "waitstatus_to_exitcode"),
    ("os", "pidfd_open"), ("os", "memfd_create"), ("subprocess", "CREATE_NO_WINDOW")}
NEWER_METHODS = {"isascii", "removeprefix", "removesuffix", "is_relative_to", "bit_count", "fromisoformat"}
NEWER_MODULES = {"dataclasses", "contextvars", "zoneinfo", "graphlib", "tomllib", "importlib.resources", "importlib.metadata"}
NEWER_KEYWORDS = {"text": "subprocess", "capture_output": "subprocess", "missing_ok": None, "dirs_exist_ok": None,
    "cancel_futures": None, "strict": "zip"}
NEWER_BUILTINS = {"breakpoint", "aiter", "anext"}
GENERIC_TYPES = {"list", "dict", "tuple", "set", "frozenset", "type"}


def newer_python(source):
    """The lines and reasons of every 3.7+ form in the source, from its syntax tree: strings and comments never match.
    A use under hasattr(module, "name") is feature detection and is allowed."""
    tree, found, guarded = ast.parse(source), [], set()
    for node in ast.walk(tree):
        if isinstance(node, (ast.If, ast.IfExp)) and isinstance(node.test, ast.Call) and getattr(node.test.func, "id", None) == "hasattr" \
                and len(node.test.args) == 2 and isinstance(node.test.args[1], ast.Constant):
            guarded.update(id(child) for part in ([node.body] if isinstance(node, ast.IfExp) else node.body) for child in ast.walk(part))
    def add(node, reason): found.append((getattr(node, "lineno", 0), reason))
    for node in ast.walk(tree):
        name = type(node).__name__
        if name in ("NamedExpr", "Match", "TryStar"): add(node, name)
        elif isinstance(node, ast.arguments) and getattr(node, "posonlyargs", None): add(node, "positional-only parameters")
        elif isinstance(node, ast.ImportFrom) and node.module == "__future__" and any(alias.name == "annotations" for alias in node.names): add(node, "from __future__ import annotations")
        elif isinstance(node, (ast.Import, ast.ImportFrom)):
            for module in ([alias.name for alias in node.names] if isinstance(node, ast.Import) else [node.module or ""] + ["%s.%s" % (node.module, alias.name) for alias in node.names]):
                if module in NEWER_MODULES or module.split(".")[0] in NEWER_MODULES: add(node, "module " + module)
            for alias in node.names if isinstance(node, ast.ImportFrom) else ():
                if (node.module, alias.name) in NEWER_ATTRIBUTES: add(node, "from %s import %s" % (node.module, alias.name))
        elif isinstance(node, ast.Attribute) and id(node) not in guarded:
            owner = node.value.id if isinstance(node.value, ast.Name) else node.value.attr if isinstance(node.value, ast.Attribute) else None
            if (owner, node.attr) in NEWER_ATTRIBUTES or node.attr in NEWER_METHODS: add(node, "%s.%s" % (owner or "...", node.attr))
        elif isinstance(node, ast.Call):
            func = node.func.attr if isinstance(node.func, ast.Attribute) else getattr(node.func, "id", None)
            owner = getattr(node.func.value, "id", None) if isinstance(node.func, ast.Attribute) else func
            if func in NEWER_BUILTINS: add(node, func + "()")
            for keyword in node.keywords:
                if keyword.arg in NEWER_KEYWORDS and NEWER_KEYWORDS[keyword.arg] in (None, owner): add(node, "%s(%s=)" % (func, keyword.arg))
        elif isinstance(node, ast.BinOp) and isinstance(node.op, ast.BitOr) and any(isinstance(side, (ast.Dict, ast.DictComp)) for side in (node.left, node.right)): add(node, "dict |")
        elif isinstance(node, ast.JoinedStr) and re.search(r"[^=!<>]=\s*(?:![rsa])?(?::[^{}]*)?\}", ast.get_source_segment(source, node) or ""): add(node, "f-string =")
        if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef, ast.AnnAssign, ast.arg)):
            annotations = [node.returns] if isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) else [node.annotation]
            for part in (child for annotation in annotations if annotation is not None for child in ast.walk(annotation)):
                if isinstance(part, ast.Subscript) and getattr(part.value, "id", None) in GENERIC_TYPES: add(part, "%s[...] annotation" % part.value.id)
                elif isinstance(part, ast.BinOp) and isinstance(part.op, ast.BitOr): add(part, "X | Y annotation")
    return sorted(found)


class RemoteWorkerPython36Test(unittest.TestCase):
    def test_the_checker_finds_each_newer_form_and_ignores_strings_comments_and_feature_detection(self):
        newer = {"subprocess.run(['x'], text=True)": "run(text=)", "subprocess.run(['x'], capture_output=True)": "run(capture_output=)",
            "datetime.fromisoformat('x')": "datetime.fromisoformat", "import dataclasses": "module dataclasses",
            "from contextlib import nullcontext": "from contextlib import nullcontext", "contextlib.nullcontext()": "contextlib.nullcontext", "time.time_ns()": "time.time_ns", "'a'.isascii()": "....isascii",
            "from __future__ import annotations": "from __future__ import annotations", "if (n := 1): pass": "NamedExpr",
            "x = 1\nf'{x=}'": "f-string =", "def f(a, /): pass": "positional-only parameters", "math.prod([1])": "math.prod",
            "shlex.join([])": "shlex.join", "os.waitstatus_to_exitcode(0)": "os.waitstatus_to_exitcode", "{} | {}": "dict |",
            "def f(a: list[str]): pass": "list[...] annotation", "functools.cached_property": "functools.cached_property", "breakpoint()": "breakpoint()"}
        for source, reason in newer.items():
            self.assertIn(reason, [found for _line, found in newer_python(source)], source)
        for source in ("subprocess.run(['x'], universal_newlines=True)", "s = 'subprocess.run(text=True) time.time_ns()'  # f'{x=}' time.time_ns()",
                       "t = time.time_ns() if hasattr(time, 'time_ns') else int(time.time() * 1e9)", "f'{a == b}' if a else f'{a!r:>4}'",
                       "re.findall(text, value)", "message.get('text')", "a | b"):
            self.assertEqual(newer_python(source), [], source)

    def test_the_remote_worker_and_the_python_it_writes_run_on_python_3_6(self):
        source = MODULE_PATH.read_text(encoding="utf-8")
        # The shell's notify helper and its inline Claude settings script run on the same remote Python.
        heredoc = re.search(r"<<'PY'\n(.*?)\nPY\n", remote.BASH_SOURCE, re.S).group(1)
        for name, text in (("remote-worker.py", source), ("NOTIFY_SOURCE", remote.NOTIFY_SOURCE), ("BASH_SOURCE heredoc", heredoc)):
            self.assertEqual(newer_python(text), [], name + " uses Python 3.7+ forms; the remote may run Python 3.6")


if __name__ == "__main__": unittest.main()
