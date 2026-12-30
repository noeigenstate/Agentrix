import ast
import base64
import concurrent.futures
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
import socket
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
        self.assertEqual(module.read_bytes().decode("utf-8"), modules["features/agy-acp/usage-reader.cjs"])
        launch = subprocess.Popen
        def fake_node_process(argv, **options):
            self.assertEqual([argv[0], argv[1], argv[3]], [str(fake_node), "-e", str(module)])
            return launch([node, "--require", str(FIXTURES / "agy-acp/usage-peer.cjs"), *argv[1:]], **options)
        with mock.patch.object(remote.subprocess, "Popen", side_effect=fake_node_process):
            self.assertEqual(self.worker.agy_usage(), [
                {"id": "gemini", "minutes": 300, "percent": 25, "resetsAt": 1767225600000},
                {"id": "3p", "minutes": 10080, "percent": 50, "resetsAt": None},
            ])

    def agy_usage_with(self, env):
        node = shutil.which("node")
        repo = MODULE_PATH.parent.parent
        script = "process.stdout.write(JSON.stringify(require('./integration/dispatch.cjs').runtimeFiles()))"
        modules = json.loads(subprocess.check_output([node, "-e", script], cwd=repo, encoding="utf-8"))
        module = self.install_agy_usage_helper(Path(self.temp.name) / "fake-node", modules)
        launch = subprocess.Popen
        def fake_node_process(argv, **options):
            options["env"] = dict(options["env"], **env)
            return launch([node, "--require", str(FIXTURES / "agy-acp/usage-peer.cjs"), *argv[1:]], **options)
        with mock.patch.object(remote.subprocess, "Popen", side_effect=fake_node_process):
            return self.worker.agy_usage()

    def test_agy_usage_waits_for_a_host_whose_usage_answer_takes_over_four_seconds(self):
        # The real host answered /usage in about 5 s; a 4 s limit returned no windows there.
        self.assertEqual(remote.AGY_USAGE_SECONDS, 10)
        self.assertEqual(len(self.agy_usage_with({"AGENTRIX_FAKE_AGY_DELAY_MS": "4500"})), 2)

    def test_agy_usage_says_why_there_are_no_windows_by_code_only(self):
        self.assertEqual(self.agy_usage_with({"AGENTRIX_FAKE_AGY_SIGNED_OUT": "1"}), {"reason": "agy_auth_required"})

    def test_agy_usage_answers_at_once_when_a_signed_out_agy_asks_for_a_sign_in_and_waits(self):
        # The real signed-out agy writes "Authentication required" and a URL to stderr and waits until it is killed.
        started = time.monotonic()
        self.assertEqual(self.agy_usage_with({"AGENTRIX_FAKE_AGY_SIGNED_OUT": "wait"}), {"reason": "agy_auth_required"})
        self.assertLess(time.monotonic() - started, remote.AGY_USAGE_SECONDS)

    def test_agy_usage_stops_the_fake_node_on_timeout(self):
        node = Path(self.temp.name) / "fake-node"
        self.install_agy_usage_helper(node, {"features/agy-acp/usage-reader.cjs": "// fixture module"})
        for platform in ("posix", "nt"):
            with self.subTest(platform=platform), mock.patch.object(remote.os, "name", platform), \
                    mock.patch.object(remote, "end_tree") as end_tree, mock.patch.object(remote.subprocess, "Popen") as launch:
                child = launch.return_value
                child.pid = 4321
                child.communicate.side_effect = [subprocess.TimeoutExpired(str(node), 12), subprocess.TimeoutExpired(str(node), 3), (b"", None)]
                self.assertIsNone(self.worker.agy_usage())
                self.assertEqual(launch.call_args[1]["start_new_session"], platform == "posix", "its whole tree is ended as one session")
                child.terminate.assert_called_once_with()
                if platform == "posix":
                    end_tree.assert_called_once_with(child.pid)
                    child.kill.assert_not_called()
                else:
                    end_tree.assert_not_called()
                    child.kill.assert_called_once_with()
                self.assertEqual(child.communicate.call_args_list, [mock.call(timeout=12), mock.call(timeout=3), mock.call(timeout=3)])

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

    def test_agy_catalog_runs_in_agys_own_data_folder_like_its_sessions_and_uses_channel_bytes(self):
        worker = self.worker
        worker.temp = self.temp.name
        worker.agent_env = dict(os.environ, AGY_CLI_DISABLE_AUTO_UPDATE="true")
        data, exited, launched = queue.Queue(), threading.Event(), []
        original = subprocess.Popen
        def emit(event):
            if event["type"] == "agy-exit": exited.set()
            elif event["type"] == "agy-data": data.put(base64.b64decode(event["data"]))
        def launch(argv, **options):
            launched.append(argv)
            self.assertEqual(options["env"]["AGY_CLI_DISABLE_AUTO_UPDATE"], "true")
            self.assertEqual(options["start_new_session"], os.name == "posix")
            return original([sys.executable, "-u", "-c", "import sys; sys.stdout.buffer.write(sys.stdin.buffer.readline()); sys.stdin.read()"], **options)
        worker.emit = emit
        with mock.patch.object(remote, "resolve_agy", return_value=("/fake/agy", worker.agent_env)), mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            worker.agy_open("catalog", "catalog", "1.5.18")
        # The same sign-in as the server's agy sessions: no --gemini-dir of its own.
        self.assertEqual(launched, [["/fake/agy", "acp"]])
        try:
            worker.codex_input("catalog", base64.b64encode(b"ACP frame\n").decode("ascii"), "agy")
            self.assertEqual(data.get(timeout=3), b"ACP frame\n")
        finally:
            worker.codex_close("catalog", "agy")
        self.assertTrue(exited.wait(5))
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

    def test_a_view_channel_opens_with_the_panes_mode_and_gives_its_lead_role_tools_in_either_mode(self):
        for conductor in (True, False):
            writes = []
            channel = remote.Channel(1, writes.append)
            self.addCleanup(channel.close)
            worker = channel.worker
            worker.dispatch_server = {"command": "/bin/node", "args": ["/helper", "mcp"], "env": {}}
            lead = {"conductor": conductor, "seatsMap": {}, "launchSeatsMap": {}}
            worker.temp = tempfile.mkdtemp(dir=self.temp.name)
            with mock.patch.object(worker, "agent_environment", side_effect=lambda *args, **kwargs: worker.write_claude_lead(worker.claude_lead)):
                channel.open({"native": True, "nativeAgent": "claude", "path": self.temp.name, "token": "t", "projectId": "p", "claudeLead": lead})
            self.assertEqual(writes[-1]["type"], "ready", writes)
            self.assertEqual(writes[-1]["info"]["roleServer"]["args"], ["/helper", "mcp", "claude"])
            with open(os.path.join(worker.temp, "dispatch.json.mode"), encoding="utf-8") as mode:
                self.assertEqual(mode.read(), "conductor" if conductor else "native")

    def test_claude_lookup_skips_shims_and_names_a_missing_or_old_claude_on_the_login_path(self):
        root = Path(self.temp.name)
        shim, installed = root / "shim", root / "login"
        for folder in (shim, installed):
            folder.mkdir()
            binary = folder / "claude"
            binary.write_text("test only", encoding="utf-8")
            binary.chmod(0o700)
        (shim / ".agentrix-shims").touch()
        tools = {"AGENTRIX_CLAUDE": str(shim / "claude"), "AGENTRIX_PATH": os.pathsep.join(map(str, (shim, installed)))}
        process = mock.Mock(returncode=0)
        with mock.patch.object(remote, "login_tools", return_value=tools), mock.patch.object(remote.subprocess, "Popen", return_value=process) as launch:
            process.communicate.return_value = (b"2.1.316 (Claude Code)\n", None)
            with self.assertRaises(ValueError) as failure: remote.resolve_claude({"HOME": "/home/u"}, "2.1.317")
            self.assertEqual(failure.exception.code, "claude_cli_outdated")
            process.communicate.return_value = (b"2.1.317 (Claude Code)\n", None)
            self.assertEqual(remote.resolve_claude({"HOME": "/home/u"}, "2.1.317"),
                             (str(installed / "claude"), {"HOME": "/home/u", "PATH": tools["AGENTRIX_PATH"]}, "2.1.317", True))
            self.assertEqual(launch.call_args[0][0], [str(installed / "claude"), "--version"])
        with mock.patch.object(remote, "login_tools", return_value={"AGENTRIX_PATH": str(root / "none")}), \
                mock.patch.object(remote.os.path, "expanduser", return_value=str(root / "nobody")):
            with self.assertRaises(ValueError) as failure: remote.resolve_claude({}, "2.1.317")
            self.assertEqual(failure.exception.code, "claude_cli_required")

    def test_claude_check_says_whether_the_version_printed_is_a_plain_release_and_keeps_its_x_y_z(self):
        # A prerelease or build of a version is not the release Agentrix proved: the desktop adds no server-level alwaysLoad for it.
        root = Path(self.temp.name) / "release"
        root.mkdir()
        binary = root / "claude"
        binary.write_text("test only", encoding="utf-8")
        binary.chmod(0o700)
        tools = {"AGENTRIX_CLAUDE": str(binary), "AGENTRIX_PATH": str(root)}
        process = mock.Mock(returncode=0)
        printed = {b"2.1.341 (Claude Code)\n": ("2.1.341", True), b"2.1.342\n": ("2.1.342", True), b"2.1.341": ("2.1.341", True),
                   b"2.1.341-beta.1 (Claude Code)\n": ("2.1.341", False), b"2.1.341-rc.1\n": ("2.1.341", False),
                   b"2.1.342-beta.1 (Claude Code)\n": ("2.1.342", False), b"2.1.341+abc\n": ("2.1.341", False)}
        worker = self.worker
        worker.agent_env = {"HOME": "/home/u"}
        with mock.patch.object(remote, "login_tools", return_value=tools), mock.patch.object(remote.subprocess, "Popen", return_value=process), \
                mock.patch.object(remote.os, "geteuid", create=True, return_value=1000):
            for stdout, (version, release) in printed.items():
                process.communicate.return_value = (stdout, None)
                self.assertEqual(remote.resolve_claude({"HOME": "/home/u"}, "2.1.317")[2:], (version, release), stdout)
                self.assertEqual(worker.claude_check("2.1.317"), {"version": version, "release": release, "root": False}, stdout)
            # The minimum version check still reads the x.y.z alone: a prerelease of a version past it runs.
            process.communicate.return_value = (b"2.1.316-beta.1\n", None)
            with self.assertRaises(ValueError) as failure: remote.resolve_claude({"HOME": "/home/u"}, "2.1.317")
            self.assertEqual(failure.exception.code, "claude_cli_outdated")

    def test_claude_runs_only_once_checked_in_the_project_folder_with_the_sdk_arguments_and_its_own_switches(self):
        worker = self.worker
        worker.agent_env = {"PATH": "/usr/bin", "ANTHROPIC_API_KEY": "the-servers-own", "CLAUDE_CODE_EFFORT_LEVEL": "max"}
        launched, original = [], subprocess.Popen
        def launch(argv, **options):
            launched.append((argv, options))
            return original([sys.executable, "-c", "pass"], stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        with self.assertRaisesRegex(ValueError, "not checked"): worker.claude_open("first", ["-p"], {})
        with mock.patch.object(remote, "resolve_claude", return_value=("/srv/bin/claude", dict(worker.agent_env, PATH="/login/bin"), "2.1.317", True)) as resolve:
            for uid in (1000, 0):
                with mock.patch.object(remote.os, "geteuid", create=True, return_value=uid):
                    self.assertEqual(worker.claude_check("2.1.317"), {"version": "2.1.317", "release": True, "root": uid == 0})
            resolve.assert_called_with(worker.agent_env, "2.1.317", worker.dispatch_login)
        for refused in ({"ANTHROPIC_API_KEY": "sk-ant-desktop"}, {"CLAUDE_CODE_OAUTH_TOKEN": "t"}, {"CLAUDE_CODE_USE_BEDROCK": "1"}, {"PATH": "/x"}):
            with self.assertRaisesRegex(ValueError, "environment"): worker.claude_open("refused", ["--verbose"], refused)
        with mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            worker.claude_open("first", ["--settings", '{"autoMemoryEnabled":false}'], {"CLAUDE_CODE_ENTRYPOINT": "sdk-ts"})
        argv, options = launched[0]
        self.assertEqual(argv, ["/srv/bin/claude", "--settings", '{"autoMemoryEnabled":false}'])
        self.assertEqual(options["cwd"], worker.coding_root)
        self.assertEqual(options["env"], {"PATH": "/login/bin", "ANTHROPIC_API_KEY": "the-servers-own", "CLAUDE_CODE_ENTRYPOINT": "sdk-ts"})
        self.assertEqual(remote.NATIVE_PROCESS["claude"][1:], (True, remote.CLAUDE_PROCESS_LIMIT), "its process group is reaped, and the lead and its roles share the limit")
        role = self.root / "packages" / "role"
        role.mkdir(parents=True)
        # The lead's checked Claude Code runs with the lead's own variables; a role's runs without what the desktop's one rule names.
        lead_only = {"AGENTRIX_BOOTSTRAP": "/t/dispatch.json", "AGENTRIX_REMOTE_ROLE_TOOLS": "1", "AGENTRIX_SEATS": "{}", "agentrix_ssh_handoff_file": "/t/h",
                     "AGENTRIX_EVENT_TOKEN_FILE": "/t/event-token", "AGENTRIX_SOCKET": "/t/events.sock", "AGENTRIX_READING_NOTE_FILE": "/t/note"}
        worker.claude_launch = (worker.claude_launch[0], dict(worker.claude_launch[1], **lead_only))
        node = shutil.which("node")
        self.assertIsNotNone(node, "the repository's Node runtime is required")
        rule = subprocess.run([node, "-e", "process.stdout.write(JSON.stringify(require('./electron/features/agent-projection/env.cjs').ROLE_HIDDEN.map(r => r.source)))"],
                              cwd=str(MODULE_PATH.parent.parent), stdout=subprocess.PIPE, check=True).stdout
        hidden = json.loads(rule)
        with self.assertRaisesRegex(ValueError, "environment"): worker.claude_open("unnamed", ["--verbose"], {}, str(role))
        with self.assertRaisesRegex(ValueError, "environment"): worker.claude_open("broken", ["--verbose"], {}, str(role), ["("])
        with mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            worker.claude_open("role", ["--verbose"], {"CLAUDE_CODE_ENTRYPOINT": "sdk-ts"}, str(role), hidden)
        self.assertEqual(launched[1][1]["cwd"], os.path.realpath(role), "a role runs in its own folder inside the project")
        self.assertEqual(launched[1][1]["env"], {"PATH": "/login/bin", "CLAUDE_CODE_ENTRYPOINT": "sdk-ts"},
                         "no lead variable, and no key or token in the environment, as every role over SSH")
        for outside in (self.temp.name, "relative", str(self.root / "missing")):
            with self.assertRaisesRegex(ValueError, "folder"): worker.claude_open("outside", ["--verbose"], {}, outside, hidden)

    def test_real_paths_answer_where_each_absolute_path_leads_through_its_nearest_existing_folder(self):
        target = self.root / "real"
        target.mkdir()
        missing = os.path.join(os.path.realpath(target), "new", "file.txt")
        self.assertEqual(self.worker.real_paths([missing]), {"paths": [os.path.normpath(missing)]})
        for refused in ("relative", ["relative/path"], ["/x"] * 65, ["/a\0b"]):
            with self.assertRaisesRegex(ValueError, "paths"): self.worker.real_paths(refused)
        climbed = os.path.join(os.path.realpath(target), "..", "..", "beside.txt")
        self.assertEqual(self.worker.real_paths([climbed]), {"paths": [os.path.normpath(climbed)]}, "a .. leads where it climbs to")
        elsewhere = Path(self.temp.name) / "elsewhere"
        elsewhere.mkdir()
        try: os.symlink(str(elsewhere), str(self.root / "link"), target_is_directory=True)
        except (OSError, NotImplementedError):
            # Windows without the symbolic-link right: a junction is a link to a folder too.
            if os.name != "nt": raise
            import _winapi
            _winapi.CreateJunction(str(elsewhere), str(self.root / "link"))
        self.assertEqual(self.worker.real_paths([str(self.root / "link" / "new.txt")]),
                         {"paths": [os.path.join(os.path.realpath(elsewhere), "new.txt")]}, "a link leads to its target")

    def test_a_carried_control_connection_that_stops_reading_is_closed_without_holding_up_another(self):
        pairs = [remote.socket.socketpair() for _ in range(2)]
        for left, right in pairs:
            self.addCleanup(left.close); self.addCleanup(right.close)
        stalled, live = (remote.CarriedControl(left) for left, _ in pairs)
        for left, _ in pairs: left.settimeout(30)
        chunk = b"x" * (256 * 1024)
        for _ in range(remote.CONTROL_BUFFER_BYTES // len(chunk) + 8): stalled.put(chunk)
        self.assertTrue(stalled.ended, "past its buffer the stalled connection is closed")
        live.put(b'{"type":"stop"}\n')
        reader = pairs[1][1]
        reader.settimeout(5)
        self.assertEqual(reader.recv(64), b'{"type":"stop"}\n', "the other connection's bytes arrive at once")
        pairs[0][1].settimeout(5)
        received = 0
        while True:
            data = pairs[0][1].recv(1 << 20)
            if not data: break
            received += len(data)
        self.assertLessEqual(received, remote.CONTROL_BUFFER_BYTES + len(chunk), "the stalled helper's connection ends")

    def test_claude_transcript_reads_only_this_folders_saved_conversation_where_the_servers_claude_keeps_it_in_bounded_pages(self):
        worker, home = self.worker, Path(self.temp.name) / "home"
        session = "0b5e4c2a-1111-4111-8111-111111111111"
        def saved(config, data):
            folder = config / "projects" / re.sub(r"[^A-Za-z0-9]", "-", os.path.realpath(worker.coding_root))
            folder.mkdir(parents=True, exist_ok=True)
            (folder / (session + ".jsonl")).write_bytes(data)
        def read(offset=0): return worker.claude_transcript(session, offset)
        with self.assertRaisesRegex(ValueError, "not checked"): read()
        worker.claude_launch = ("/srv/bin/claude", {"HOME": str(home)})
        saved(home / ".claude", b'{"a":1}\n{"b":2}\n')
        with mock.patch.object(remote, "CLAUDE_TRANSCRIPT_PAGE", 5):
            pages = [read(0), read(5), read(10), read(15)]
        self.assertEqual([base64.b64decode(page["data"]) for page in pages], [b'{"a":', b'1}\n{"', b'b":2}', b"\n"])
        self.assertEqual({(page["size"], page["skipped"]) for page in pages}, {(16, 0)})
        with mock.patch.object(remote, "CLAUDE_TRANSCRIPT_LIMIT", 6):
            self.assertEqual(read(), {"size": 6, "skipped": 10, "data": base64.b64encode(b'b":2}\n').decode("ascii")})
        # CLAUDE_CONFIG_DIR, as the server's Claude Code reads it; ~/.claude is then not its record.
        worker.claude_launch = ("/srv/bin/claude", {"HOME": str(home), "CLAUDE_CONFIG_DIR": str(home / "config")})
        with self.assertRaises(ValueError) as failure: read()
        self.assertEqual(failure.exception.code, "claude_transcript_missing")
        saved(home / "config", b"{}\n")
        self.assertEqual(base64.b64decode(read()["data"]), b"{}\n")
        for refused in ("../" + session, "a/b", "", "x" * 101, None):
            with self.assertRaisesRegex(ValueError, "Invalid"): worker.claude_transcript(refused, 0)
        for refused in (-1, "0", 1.5, None):
            with self.assertRaisesRegex(ValueError, "Invalid"): worker.claude_transcript(session, refused)

    def test_an_owners_command_runs_with_bash_in_the_project_folder_without_credentials_and_says_when_it_returned(self):
        worker = self.worker
        events, launched, original = queue.Queue(), [], subprocess.Popen
        def emit(event): events.put(event)
        def launch(argv, **options):
            launched.append((argv, options))
            receipt = shlex.split(re.search(r"> (\S+)\n", argv[2]).group(1))[0]
            code = "import sys; print('out'); open(sys.argv[1], 'w').write('3'); sys.exit(3)"
            return original([sys.executable, "-c", code, receipt], **options)
        worker.emit = emit
        with self.assertRaisesRegex(ValueError, "not checked"): worker.shell_open("command", "pwd")
        worker.claude_launch = ("/srv/bin/claude", {"PATH": "/login/bin", "ANTHROPIC_API_KEY": "k", "GITHUB_TOKEN_X": "kept",
            "MY_API_KEY": "k", "AWS_SECRET_ACCESS_KEY": "k", "CLAUDE_CODE_OAUTH_TOKEN": "k", "LANG": "C.UTF-8"})
        for refused in ("", "  ", "a\0b", "x" * 65537, None):
            with self.assertRaisesRegex(ValueError, "Invalid"): worker.shell_open("refused", refused)
        with mock.patch.object(remote.subprocess, "Popen", side_effect=launch):
            self.assertEqual(worker.shell_open("command", "echo hi"), {"started": True})
        seen = []
        while not ({"exit", None} <= {event.get("stream") for event in seen}): seen.append(events.get(timeout=5))
        argv, options = launched[0]
        self.assertEqual((argv[1], argv[2].split("\n")[0]), ("-c", "echo hi"))
        self.assertEqual(options["cwd"], worker.coding_root)
        self.assertEqual(options["env"], {"PATH": "/login/bin", "GITHUB_TOKEN_X": "kept", "LANG": "C.UTF-8"})
        said = [base64.b64decode(event["data"]) for event in seen if event.get("stream") == "exit"]
        self.assertEqual(said, [b"3"])
        self.assertIn(b"out", b"".join(base64.b64decode(event["data"]) for event in seen if event.get("stream") == "stdout"))
        self.assertIn({"type": "shell-exit", "processId": "command", "code": 3}, seen)
        self.assertEqual(remote.NATIVE_PROCESS["shell"][1], True, "a command's background jobs go with its process group")

    def test_a_channel_answers_claude_check_with_the_workers_code_and_addresses_the_role_server_to_claude(self):
        writes = []
        channel = remote.Channel(1, writes.append)
        self.addCleanup(channel.close)
        worker = channel.worker
        worker.agent_env, worker.coding_root = {}, self.temp.name
        failure = remote.cli_error("claude_cli_required", "Claude Code was not found on the remote login PATH.")
        with mock.patch.object(remote, "resolve_claude", side_effect=failure):
            channel.dispatch({"op": "claude-check", "id": 3, "minimumVersion": "2.1.317"})
        self.assertEqual((writes[-1]["ok"], writes[-1]["code"]), (False, "claude_cli_required"))
        worker.claude_lead = {"conductor": True}
        worker.dispatch_server = {"command": "/bin/node", "args": ["/helper", "mcp"], "env": {}}
        with mock.patch.object(worker, "initialize", return_value={}), mock.patch.object(worker, "agent_environment"):
            channel.open({"native": True, "nativeAgent": "claude"})
        self.assertEqual((writes[-1]["info"]["nativeAgent"], writes[-1]["info"]["roleServer"]["args"]), ("claude", ["/helper", "mcp", "claude"]))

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

    def test_agy_transcript_reads_the_conversations_tail_from_agys_own_data_folder_on_the_server(self):
        session = "670f1895-da18-4940-b596-4e80e0c3c387"
        logs = Path(self.temp.name, "home", ".gemini", "antigravity-cli", "brain", session, ".system_generated", "logs")
        logs.mkdir(parents=True)
        lines = b'{"type":"USER_INPUT","created_at":"2026-12-09T01:32:30Z","content":"hello"}\n'
        (logs / "transcript.jsonl").write_bytes(b"x" * remote.AGY_TRANSCRIPT_TAIL + lines)
        self.worker.agent_env = {"HOME": str(Path(self.temp.name, "home"))}
        value = self.worker.agy_transcript(session)
        self.assertEqual((value["tail"], base64.b64decode(value["data"])[-len(lines):]), (True, lines))
        self.assertEqual(len(base64.b64decode(value["data"])), remote.AGY_TRANSCRIPT_TAIL)
        self.assertIsNone(self.worker.agy_transcript("3fae06d2-2995-4784-a0a0-2ea80260aa02"))
        with self.assertRaises(ValueError): self.worker.agy_transcript("../" + session)

    def test_a_role_runs_helper_and_receipt_are_read_from_the_teams_files_in_git(self):
        if shutil.which("git") is None: self.skipTest("git is unavailable")
        self.worker.root = os.path.realpath(self.temp.name)
        subprocess.run(["git", "init", "-q", self.worker.root], check=True)
        run = "670f1895-da18-4940-b596-4e80e0c3c387"
        team = Path(self.worker.root, ".git", "agentrix")
        (team / "board").mkdir(parents=True); (team / "detached").mkdir()
        receipt = {"version": 2, "format": "agentrix.detached-run", "id": run, "argv": [], "source": "lead", "cwd": self.worker.root, "out": "x",
                   "createdAt": 1, "helperPid": 41, "activity": {}, "settled": True, "exitCode": 1, "lease": {"token": "secret"},
                   "startFailed": {"type": "start-failed", "code": "timeout"}}
        (team / "detached" / (run + ".json")).write_text(json.dumps(receipt), encoding="utf-8")
        # Windows has no O_NOFOLLOW, and its os.kill(pid, 0) is a console break: both stand in here.
        with mock.patch.object(remote, "open_regular", lambda name: open(name, "rb")), \
                mock.patch.object(remote, "process_alive", side_effect=lambda pid: {41: True, 52: False}.get(pid)) as alive:
            found = self.worker.dispatch_run(run, self.worker.root)
            self.assertEqual(found, {"alive": True, "receipt": {"settled": True, "startFailed": {"type": "start-failed", "code": "timeout"}}},
                             "before it registers the receipt names the helper, and only the settlement leaves the server")
            (team / "board" / (run + ".json")).write_text(json.dumps({"id": run, "pid": 52}), encoding="utf-8")
            self.assertEqual(self.worker.dispatch_run(run, self.worker.root)["alive"], False, "a registered helper answers for itself")
            alive.assert_called_with(52)
            (team / "board" / (run + ".json")).write_text(json.dumps({"id": "another", "pid": 52}), encoding="utf-8")
            self.assertEqual(self.worker.dispatch_run(run, self.worker.root), {"alive": None, "receipt": None}, "an unreadable file tells nothing")
            other = "3fae06d2-2995-4784-a0a0-2ea80260aa02"
            self.assertEqual(self.worker.dispatch_run(other, self.worker.root), {"alive": None, "receipt": None}, "nothing names an unknown run")
        for run_id, cwd in [("not-a-run", self.worker.root), (run, os.path.dirname(self.worker.root)), (run, "relative")]:
            with self.assertRaises(ValueError): self.worker.dispatch_run(run_id, cwd)

    def test_dispatch_run_receipt_includes_optional_execution_exited_and_started_session(self):
        if shutil.which("git") is None: self.skipTest("git is unavailable")
        self.worker.root = os.path.realpath(self.temp.name)
        subprocess.run(["git", "init", "-q", self.worker.root], check=True)
        run = str(uuid.uuid4())
        detached = Path(self.worker.root, ".git", "agentrix", "detached")
        detached.mkdir(parents=True)
        base = {"version": 2, "format": "agentrix.detached-run", "id": run, "argv": [], "source": "dispatch", "cwd": self.worker.root, "out": "x",
                "createdAt": 1, "helperPid": 41, "activity": {}, "settled": True, "ended": {"type": "dispatch.ended"}, "endedAt": 10}
        (detached / (run + ".json")).write_text(json.dumps(dict(base, executionExited=True, started={"session": "sess-xyz_1"})), encoding="utf-8")
        with mock.patch.object(remote, "process_alive", return_value=False):
            found = self.worker.dispatch_run(run, self.worker.root)
        self.assertEqual(found["receipt"]["executionExited"], True)
        self.assertEqual(found["receipt"]["startedSession"], "sess-xyz_1")
        (detached / (run + ".json")).write_text(json.dumps(dict(base, executionExited="yes", started={"session": "x" * 161})), encoding="utf-8")
        with mock.patch.object(remote, "process_alive", return_value=False):
            sanitized = self.worker.dispatch_run(run, self.worker.root)["receipt"]
        self.assertNotIn("executionExited", sanitized)
        self.assertNotIn("startedSession", sanitized)

    def test_the_owners_stop_for_a_role_names_a_run_and_a_folder_inside_the_project(self):
        self.worker.root = os.path.realpath(self.temp.name)
        run = "670f1895-da18-4940-b596-4e80e0c3c387"
        for run_id, cwd in [("not-a-run", self.worker.root), (run, os.path.dirname(self.worker.root)), (run, "relative")]:
            with self.assertRaises(ValueError): self.worker.dispatch_stop(run_id, cwd)
        self.worker.dispatch_server = None
        self.assertEqual(self.worker.dispatch_stop(run, self.worker.root), {"status": "rejected", "reason": "worker_unavailable"})

    def test_closing_a_role_process_ends_its_whole_tree_on_the_server(self):
        child = mock.Mock(pid=1234)
        child.poll.return_value = None
        processes = self.worker.native_processes["claude"]
        processes["role"] = child
        # The role's CLI, a command in its session, one that moved to a session of its own, one whose parent exited, and another.
        table = [(1234, 1, 1234), (2000, 1234, 1234), (3000, 2000, 3000), (3001, 3000, 3000), (4000, 1, 1234), (5000, 1, 5000)]
        try:
            with mock.patch.object(remote.os, "name", "posix"), mock.patch.object(remote.signal, "SIGKILL", 9, create=True), \
                    mock.patch.object(remote, "process_table", return_value=table), \
                    mock.patch.object(remote.os, "killpg", create=True) as group, mock.patch.object(remote.os, "kill") as kill:
                self.worker.codex_close("role", "claude")
                group.assert_called_once_with(1234, 9)
                self.assertEqual(sorted(call[0][0] for call in kill.call_args_list), [2000, 3000, 3001, 4000])
        finally:
            processes.clear()

    def test_a_channel_that_went_away_hangs_up_each_tree_before_killing_what_is_left(self):
        # The role helper records its run ended by the lost connection on SIGHUP (integration/dispatch.cjs onHangup).
        child = mock.Mock(pid=1234)
        child.poll.return_value = None
        processes = self.worker.native_processes["claude"]
        processes["lead"] = child
        table = [(1234, 1, 1234), (2000, 1234, 1234), (3000, 2000, 3000)]
        sent = []
        try:
            with mock.patch.object(remote.os, "name", "posix"), mock.patch.object(remote.signal, "SIGKILL", 9, create=True), \
                    mock.patch.object(remote.signal, "SIGHUP", 1, create=True), mock.patch.object(remote, "process_table", return_value=table), \
                    mock.patch.object(remote, "living", side_effect=[{2000}, set()]), \
                    mock.patch.object(remote.os, "killpg", create=True, side_effect=lambda pid, sig: sent.append(("group", pid, sig))), \
                    mock.patch.object(remote.os, "kill", side_effect=lambda pid, sig: sent.append((pid, sig))):
                self.worker.stop()
        finally:
            processes.clear()
        hangups = [entry for entry in sent if entry[-1] == 1]
        self.assertEqual(sorted(pid for pid, _ in hangups), [1234, 2000, 3000])
        self.assertLess(max(sent.index(entry) for entry in hangups), sent.index(("group", 1234, 9)), "the tree is hung up before it is killed")
        self.assertEqual(remote.CHANNEL_HANGUP_SECONDS, 5)

    def test_stop_hangs_up_and_ends_tracked_dispatch_launch_helpers_but_skips_settled_runs(self):
        if shutil.which("git") is None: self.skipTest("git is unavailable")
        subprocess.run(["git", "init", "-q", str(self.root)], check=True)
        detached = self.root / ".git" / "agentrix" / "detached"
        detached.mkdir(parents=True)
        live_run, settled_run = str(uuid.uuid4()), str(uuid.uuid4())
        (detached / (live_run + ".json")).write_text(json.dumps({
            "version": 2, "format": "agentrix.detached-run", "id": live_run, "argv": [], "source": "dispatch",
            "cwd": str(self.root), "out": "x", "createdAt": 1, "helperPid": 5000, "activity": {},
        }), encoding="utf-8")
        (detached / (settled_run + ".json")).write_text(json.dumps({
            "version": 2, "format": "agentrix.detached-run", "id": settled_run, "argv": [], "source": "dispatch",
            "cwd": str(self.root), "out": "x", "createdAt": 1, "helperPid": 6000, "activity": {}, "settled": True,
        }), encoding="utf-8")
        self.worker.launched_runs[live_run] = {"cwd": str(self.root), "pid": 5000}
        self.worker.launched_runs[settled_run] = {"cwd": str(self.root), "pid": 6000}
        table = [(5000, 1, 5000), (5001, 5000, 5000), (6000, 1, 6000)]
        sent = []
        with mock.patch.object(remote.os, "name", "posix"), mock.patch.object(remote.signal, "SIGKILL", 9, create=True), \
                mock.patch.object(remote.signal, "SIGHUP", 1, create=True), mock.patch.object(remote, "process_table", return_value=table), \
                mock.patch.object(remote, "living", return_value=set()), \
                mock.patch.object(remote.os, "killpg", create=True, side_effect=lambda pid, sig: sent.append(("group", pid, sig))), \
                mock.patch.object(remote.os, "kill", side_effect=lambda pid, sig: sent.append((pid, sig))):
            self.worker.stop()
        hangups = [entry[0] for entry in sent if entry[-1] == 1]
        self.assertEqual(sorted(hangups), [5000, 5001])
        self.assertIn(("group", 5000, 9), sent)
        self.assertNotIn(6000, [entry[0] for entry in sent if entry[0] != "group"])
        self.assertNotIn(("group", 6000, 9), sent)
        self.assertEqual(self.worker.launched_runs, {})

    def test_dispatch_launch_timeout_reaps_live_detached_tree_before_cleanup(self):
        self.worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.addCleanup(shutil.rmtree, self.worker.temp, True)
        self.worker.agent_env = {}
        self.worker.dispatch_server = {"command": "/bin/node", "args": ["/h/dispatch.cjs", "mcp"], "env": {}}
        seats = {"backend": {"model": "claude-opus-5-5", "effort": "high", "access": "all"}}
        self.worker.write_claude_lead({"conductor": True, "seatsMap": seats})
        req = lambda rid: {
            "runId": rid, "messageId": str(uuid.uuid4()), "seat": "backend", "agent": "claude",
            "title": "后端 · 回答主人", "text": "内容", "readOnly": False, "cwd": str(self.root),
        }
        # 1. Live detached helper and reparented descendant in its session are killed before run_dir is removed.
        run_live = str(uuid.uuid4())
        child = mock.Mock(pid=4100)
        child.communicate.side_effect = [subprocess.TimeoutExpired(["node"], 68), (b"", b"")]
        table = [(4100, 1, 4100), (7777, 1, 7777), (7778, 7777, 7777), (7779, 1, 7777)]
        events = []
        run_dir = Path(self.worker.temp, "room-runs", run_live)
        rmtree = shutil.rmtree
        def track_rmtree(path, *args, **kwargs):
            if str(path) == str(run_dir): events.append(("rmtree", run_live))
            return rmtree(path, *args, **kwargs)
        with mock.patch.object(remote.os, "name", "posix"), mock.patch.object(remote.signal, "SIGKILL", 9, create=True), \
                mock.patch.object(remote.subprocess, "Popen", return_value=child), \
                mock.patch.object(self.worker, "dispatch_run_pid", return_value=7777), \
                mock.patch.object(remote, "process_alive", side_effect=lambda pid: pid == 7777), \
                mock.patch.object(remote, "process_table", return_value=table), \
                mock.patch.object(remote.os, "killpg", create=True, side_effect=lambda pid, sig: events.append(("group", pid, sig))), \
                mock.patch.object(remote.os, "kill", side_effect=lambda pid, sig: events.append(("kill", pid, sig))), \
                mock.patch.object(remote.shutil, "rmtree", side_effect=track_rmtree):
            reply = self.worker.dispatch_launch(req(run_live))
        self.assertEqual(reply["status"], "failed")
        self.assertEqual(reply["code"], "timeout")
        self.assertTrue(reply["reason"])
        self.assertNotIn(run_live, self.worker.launched_runs)
        self.assertNotIn(run_live, self.worker.dispatch_launchers)
        self.assertFalse(run_dir.exists())
        self.assertIn(("group", 4100, 9), events)
        self.assertIn(("group", 7777, 9), events)
        self.assertIn(("kill", 7778, 9), events)
        self.assertIn(("kill", 7779, 9), events)
        self.assertLess(events.index(("group", 7777, 9)), events.index(("rmtree", run_live)))

        # 2. Already-dead detached pid is not signaled; late-appearing live pid after launcher exit is still reaped.
        for dead_case in (True, False):
            run_id = str(uuid.uuid4())
            proc = mock.Mock(pid=4200)
            proc.communicate.side_effect = [subprocess.TimeoutExpired(["node"], 68), (b"", b"")]
            pids = [8888, 8888] if dead_case else [None, 9999]
            alive_fn = (lambda pid: False) if dead_case else (lambda pid: pid == 9999)
            reaped = []
            with mock.patch.object(remote.os, "name", "posix"), \
                    mock.patch.object(remote.subprocess, "Popen", return_value=proc), \
                    mock.patch.object(self.worker, "dispatch_run_pid", side_effect=pids), \
                    mock.patch.object(remote, "process_alive", side_effect=alive_fn), \
                    mock.patch.object(remote, "end_tree", side_effect=reaped.append):
                result = self.worker.dispatch_launch(req(run_id))
            self.assertEqual((result["status"], result["code"]), ("failed", "timeout"))
            self.assertEqual(reaped, [4200] if dead_case else [4200, 9999])
            self.assertNotIn(run_id, self.worker.launched_runs)

    def test_parse_launch_output_reads_pid_and_helper_pid_and_fills_empty_blocked_title(self):
        run_id, blocker_id = str(uuid.uuid4()), str(uuid.uuid4())
        line = lambda obj: (json.dumps(obj) + "\n").encode("utf-8")
        self.assertEqual(
            self.worker._parse_launch_output(line({"type": "dispatch.started", "id": run_id, "pid": 55123}), 0, run_id, None),
            ({"status": "started", "runId": run_id}, 55123),
        )
        self.assertEqual(
            self.worker._parse_launch_output(line({"type": "dispatch.started", "id": run_id, "helperPid": 55124, "pid": 55123}), 0, run_id, None),
            ({"status": "started", "runId": run_id}, 55124),
        )
        self.assertEqual(
            self.worker._parse_launch_output(line({"type": "dispatch.started", "id": run_id, "pid": "broker"}), 0, run_id, None),
            ({"status": "started", "runId": run_id}, None),
        )
        self.assertEqual(
            self.worker._parse_launch_output(line({"type": "dispatch.detached", "id": run_id}), 0, run_id, None),
            ({"status": "started", "runId": run_id}, None),
        )
        blocked_seat, _ = self.worker._parse_launch_output(
            line({"type": "dispatch.blocked", "id": run_id, "blockedBy": {"id": blocker_id, "seat": "backend", "title": "   "}}), 1, run_id, None)
        self.assertEqual(blocked_seat, {"status": "blocked", "blockedBy": {"id": blocker_id, "seat": "backend", "title": "backend"}})
        blocked_no_seat, _ = self.worker._parse_launch_output(
            line({"type": "dispatch.blocked", "id": run_id, "blockedBy": {"id": blocker_id, "seat": None, "title": ""}}), 1, run_id, None)
        self.assertEqual(blocked_no_seat, {"status": "blocked", "blockedBy": {"id": blocker_id, "seat": None, "title": blocker_id}})

    def test_dispatch_launch_rejects_orchestrator_seat_even_when_present_in_seats_map(self):
        self.worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.addCleanup(shutil.rmtree, self.worker.temp, True)
        self.worker.dispatch_server = {"command": "/bin/node", "args": ["/h/dispatch.cjs", "mcp"], "env": {}}
        seats = {
            "orchestrator": {"model": "claude-opus-5-5", "effort": "high", "access": "all"},
            "backend": {"model": "claude-opus-5-5", "effort": "high", "access": "all"},
        }
        self.worker.write_claude_lead({"conductor": True, "seatsMap": seats})
        with mock.patch.object(remote.subprocess, "Popen") as launch:
            for bad_seat in ("orchestrator", "orchestrator/lead", "developer/orchestrator"):
                for read_only in (True, False):
                    reply = self.worker.dispatch_launch({
                        "runId": str(uuid.uuid4()), "messageId": str(uuid.uuid4()), "seat": bad_seat, "agent": "claude",
                        "title": "总指挥 · 回答主人", "text": "hello", "readOnly": read_only, "cwd": str(self.root),
                    })
                    self.assertEqual((reply["status"], reply["code"]), ("failed", "invalid_request"), (bad_seat, read_only, reply))
                    self.assertIn("Orchestrator", reply["reason"])
            launch.assert_not_called()

    def test_channel_room_image_upload_returns_opaque_id_and_enforces_bytes_quota_and_posix_mode(self):
        writes = []
        channel = remote.Channel(1, writes.append)
        self.addCleanup(channel.close)
        channel.worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        self.addCleanup(shutil.rmtree, channel.worker.temp, True)
        png = b"\x89PNG\r\n\x1a\n" + b"\x00" * 32
        channel.dispatch({"op": "room-image-start", "id": 1, "extension": "png", "size": len(png)})
        self.assertTrue(writes[-1]["ok"], writes[-1])
        transfer = writes[-1]["value"]["id"]
        channel.dispatch({"op": "upload-chunk", "id": 2, "transfer": transfer, "offset": 0,
                          "data": base64.b64encode(png).decode("ascii")})
        self.assertTrue(writes[-1]["ok"], writes[-1])
        channel.dispatch({"op": "upload-finish", "id": 3, "transfer": transfer})
        self.assertTrue(writes[-1]["ok"], writes[-1])
        val = writes[-1]["value"]
        self.assertEqual(set(val), {"imageId", "mimeType", "size"})
        self.assertEqual((val["mimeType"], val["size"]), ("image/png", len(png)))
        stored = Path(channel.worker.temp, "room-images", val["imageId"] + ".png")
        self.assertTrue(stored.is_file())
        with mock.patch.object(remote, "ROOM_IMAGE_QUOTA_BYTES", len(png) + 10):
            channel.dispatch({"op": "room-image-start", "id": 4, "extension": "png", "size": len(png)})
            self.assertFalse(writes[-1]["ok"])
        if os.name == "posix":
            os.chmod(stored, 0o644)
            resolved, err = channel.worker._resolve_room_images([val["imageId"]])
            self.assertIsNone(resolved)
            self.assertEqual(err[0], "image_unavailable")
            os.chmod(stored, 0o600)
            link_id = str(uuid.uuid4())
            os.symlink(str(stored), str(Path(channel.worker.temp, "room-images", link_id + ".png")))
            resolved2, err2 = channel.worker._resolve_room_images([link_id])
            self.assertIsNone(resolved2)
            self.assertEqual(err2[0], "image_unavailable")

    def test_standalone_team_dir_enforces_posix_privacy_and_stop_reaps_nongit_runs(self):
        standalone = Path(self.worker.standalone_team_dir(create=True))
        self.addCleanup(shutil.rmtree, standalone, True)
        (standalone / "board").mkdir(exist_ok=True)
        (standalone / "detached").mkdir(exist_ok=True)
        run_id = str(uuid.uuid4())
        (standalone / "board" / (run_id + ".json")).write_text(json.dumps({"id": run_id, "pid": 7100}), encoding="utf-8")
        (standalone / "detached" / (run_id + ".json")).write_text(json.dumps({
            "version": 2, "format": "agentrix.detached-run", "id": run_id, "argv": [], "source": "dispatch",
            "cwd": str(self.root), "out": "x", "createdAt": 1, "helperPid": 7100, "activity": {},
        }), encoding="utf-8")
        self.worker.launched_runs[run_id] = {"cwd": str(self.root), "pid": None}
        with mock.patch.object(remote, "process_alive", side_effect=lambda pid: pid == 7100):
            self.assertEqual(self.worker.dispatch_run(run_id, str(self.root))["alive"], True)
        self.assertEqual(self.worker.live_launched_pids([(run_id, {"cwd": str(self.root), "pid": None})]), [7100])
        if os.name == "posix":
            os.chmod(standalone, 0o755)
            with self.assertRaises(ValueError): self.worker.standalone_team_dir(create=False)
            os.chmod(standalone, 0o700)
            fake_stat = mock.Mock(st_mode=0o040700, st_uid=os.getuid() + 1)
            with mock.patch.object(remote.os, "lstat", return_value=fake_stat):
                with self.assertRaises(ValueError): self.worker.standalone_team_dir(create=False)
        sent = []
        verify_patch = mock.patch.object(remote, "verify_private_dir", return_value=True) if os.name != "posix" else contextlib.ExitStack()
        with verify_patch, mock.patch.object(remote.os, "name", "posix"), mock.patch.object(remote.signal, "SIGKILL", 9, create=True), \
                mock.patch.object(remote.signal, "SIGHUP", 1, create=True), \
                mock.patch.object(remote, "process_table", return_value=[(7100, 1, 7100)]), \
                mock.patch.object(remote, "living", return_value=set()), \
                mock.patch.object(remote.os, "killpg", create=True, side_effect=lambda pid, sig: sent.append(("group", pid, sig))), \
                mock.patch.object(remote.os, "kill", side_effect=lambda pid, sig: sent.append((pid, sig))):
            self.worker.stop()
        self.assertIn((7100, 1), sent)
        self.assertIn(("group", 7100, 9), sent)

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
        with mock.patch.object(remote, "run_session", return_value=found(output)) as run:
            self.assertEqual(remote.resolve_codex(dict(os.environ, GIT_CEILING_DIRECTORIES=self.temp.name)), (executable, {"PATH": "/home/u/.nvm/bin:/usr/bin"}))
            self.assertEqual(run.call_args[0][0][:2], ["/bin/bash", "-lic"])
            self.assertIn("type -P codex", run.call_args[0][0][2])
            self.assertIs(run.call_args[1]["stdin"], subprocess.DEVNULL)
            self.assertNotIn("universal_newlines", run.call_args[1], "bytes: a session without LANG decodes text as ASCII on 3.6")
        # A bare path printed by a startup file is not the lookup's answer.
        with mock.patch.object(remote, "run_session", return_value=found(os.fsencode(executable) + b"\nAGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=\nAGENTRIX_PATH=/usr/bin\n")):
            with self.assertRaisesRegex(ValueError, "type -P codex") as failure: remote.resolve_codex({})
            self.assertEqual(failure.exception.code, "codex_cli_required")
        # A startup file that runs exec or exit ends the shell before the lookup: its exit and last words, not "install Codex".
        with mock.patch.object(remote, "run_session", return_value=found(b"", "bash: no job control\n欢迎\nexec: zsh: not found\n".encode("utf-8"), 127)):
            with self.assertRaisesRegex(ValueError, r"没有执行到 Codex 查找（退出码 127）.*exec: zsh: not found$") as failure: remote.resolve_codex({})
            self.assertIsNone(getattr(failure.exception, "code", None))

    def test_codex_resolution_keeps_a_chinese_startup_output_and_a_non_ascii_path_byte_for_byte(self):
        executable = str(Path(sys.executable).resolve())
        login_path = "/home/用户/工具/bin:/usr/bin".encode("utf-8")
        output = "欢迎回来，今天是星期三\n".encode("utf-8") + b"AGENTRIX_LOOKUP_VERSION=1\nAGENTRIX_CODEX=" \
            + os.fsencode(executable) + b"\nAGENTRIX_PATH=" + login_path + b"\n"
        with mock.patch.object(remote, "run_session", return_value=mock.Mock(stdout=output, stderr="提示\n".encode("utf-8"), returncode=0)):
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
        with mock.patch.object(remote, "run_session", return_value=results[0]) as login, mock.patch.object(remote.subprocess, "run", return_value=results[1]) as run, \
                mock.patch.object(remote.shutil, "which", return_value=None):
            with mock.patch.object(self.worker, "git_version", return_value=(2, 43, 0)) as git:
                self.assertEqual(self.worker.dispatch_requirements(), (str(node), str(node.parent)))
                self.assertEqual(login.call_args[0][0][:2], ["/bin/bash", "-lic"])
                self.assertEqual(run.call_args[0][0][0], str(node))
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
                                          "AGENTRIX_SSH_HANDOFF_FILE": self.worker.handoff_path(), "AGENTRIX_STANDALONE_TEAM_ROOT": self.worker.root})
        with mock.patch.object(remote.os, "getuid", return_value=os.stat(self.worker.temp).st_uid, create=True):
            handoff = self.worker.write_handoff("# Earlier work\n")
        self.assertEqual(self.worker.role_server("codex")["env"]["AGENTRIX_SSH_HANDOFF_FILE"], handoff)
        self.assertEqual(helper.read_text(encoding="utf-8"), self.worker.dispatch_source)
        meter = helper.parent / "electron/features/agents/token-rate.cjs"
        self.assertEqual(meter.read_text(encoding="utf-8"), self.worker.dispatch_modules["features/agents/token-rate.cjs"])
        binding = Path(server["env"]["AGENTRIX_BOOTSTRAP"])
        bootstrap = json.loads(binding.read_text(encoding="utf-8"))
        expected = {"pipeName": os.path.join(self.worker.temp, "events.sock"), "sessionKey": self.worker.token, "projectId": self.worker.project_id}
        if hasattr(socket, "AF_UNIX"):  # a host with Unix sockets also carries a Claude role's control address
            expected.update(controlAddress=os.path.join(self.worker.temp, "control.sock"), controlCapability=self.worker.control_capability)
        self.assertEqual(bootstrap, expected)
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

    def test_replay_dispatch_run_replays_room_message_and_skips_other_types(self):
        events = []
        self.worker.emit = events.append
        identity = str(uuid.uuid4())
        frames = {
            "1.json": {"id": identity, "seq": 1, "version": 1, "projectId": self.worker.project_id, "type": "dispatch-declared"},
            "2.json": {"id": identity, "seq": 2, "version": 1, "projectId": self.worker.project_id, "type": "room-message", "kind": "owner-reply", "text": "收到"},
            "3.json": {"id": identity, "seq": 3, "version": 1, "projectId": self.worker.project_id, "type": "shell-prompt"},
            "4.json": {"id": identity, "seq": 4, "version": 1, "projectId": self.worker.project_id, "type": "dispatch-end"},
        }
        with mock.patch.object(remote, "dispatch_sequences", return_value=[1, 2, 3, 4]), \
                mock.patch.object(remote, "read_dispatch_frame", side_effect=lambda name, _folder: dict(frames[name])):
            self.worker.replay_dispatch_run(identity, 0)
        self.assertEqual([e["event"]["type"] for e in events], ["dispatch-declared", "room-message", "dispatch-end"])
        self.assertEqual([e["event"]["sequence"] for e in events], [1, 2, 3])
        self.assertTrue(all(e["event"]["sessionKey"] == self.worker.token for e in events))

    def test_claude_lead_lazily_installs_dispatch_when_switching_to_conductor(self):
        messages = []
        channel = remote.Channel(1, messages.append)
        self.addCleanup(channel.close)
        worker = channel.worker
        worker.initialize({"path": str(self.root), "token": "tok", "projectId": "proj"})
        worker.temp = tempfile.mkdtemp(prefix="agentrix-")
        worker.agent_env = {}
        worker.dispatch_source = "// helper\n"
        worker.dispatch_companions = {name: "// comp\n" for name in remote.DISPATCH_COMPANIONS}
        worker.dispatch_modules = {"features/agents/token-rate.cjs": "// meter\n"}
        worker.handoff_path = lambda: os.path.join(worker.temp, "handoff.md")
        install_calls = []
        def fake_install():
            install_calls.append(True)
            worker.dispatch_server = {"command": "/bin/node", "args": ["/h/dispatch.cjs", "mcp"],
                                      "env": {"AGENTRIX_BOOTSTRAP": os.path.join(worker.temp, "dispatch.json"), "AGENTRIX_REMOTE_ROLE_TOOLS": "1"}}
            return "installed"
        with mock.patch.object(worker, "install_dispatch", side_effect=fake_install), \
                mock.patch.object(worker, "start_dispatch_replay") as replay:
            channel.receive({"op": "claude-lead", "id": 1, "claudeLead": {"conductor": False, "seatsMap": {}}})
            self.assertEqual((messages[-1]["ok"], install_calls), (True, []))
            channel.receive({"op": "claude-lead", "id": 2, "claudeLead": {"conductor": True, "seatsMap": {}}})
            self.assertEqual((messages[-1]["ok"], len(install_calls)), (True, 1))
            replay.assert_called_once_with()
            self.assertEqual(worker.agent_env["AGENTRIX_REMOTE_ROLE_TOOLS"], "1")
            channel.receive({"op": "claude-lead", "id": 3, "claudeLead": {"conductor": True, "seatsMap": {}}})
            self.assertEqual(len(install_calls), 1, "already installed dispatch is not reinstalled")


    def test_the_owner_shell_reports_its_prompt_and_the_typed_agentrix_and_nothing_else(self):
        events = []
        self.worker.emit = events.append
        report = lambda kind, token="test": {"v": 1, "type": kind, "token": token, "sentAt": 1}
        for value in (report("shell-prompt"), report("open-view"), report("open-view", "wrong"), report("agent-started"),
                      report("shell-ready"), report("claude-status"), dict(report("open-view"), v=2)):
            client = mock.MagicMock()
            client.__enter__.return_value = client
            client.recv.return_value = json.dumps(value).encode("utf-8") + b"\n"
            self.worker.handle_event_connection(client, mock.Mock())
        self.assertEqual([event["event"] for event in events], [
            {"v": 1, "type": kind, "sentAt": 1, "projectId": "test", "sessionKey": "test", "sequence": sequence}
            for sequence, kind in ((1, "shell-prompt"), (2, "open-view"))])

    @unittest.skipUnless(hasattr(remote.socket, "AF_UNIX"), "Unix-domain sockets are unavailable")
    def test_the_notifier_sends_open_view_and_the_prompt_over_the_workers_socket_and_no_other_word(self):
        folder = tempfile.mkdtemp(prefix="agentrix-")
        self.addCleanup(shutil.rmtree, folder, True)
        socket_path = os.path.join(folder, "event.sock")
        self.worker.listener = remote.socket.socket(remote.socket.AF_UNIX, remote.socket.SOCK_STREAM)
        self.worker.listener.bind(socket_path)
        self.worker.listener.listen()
        self.worker.listener.settimeout(0.1)
        events = queue.Queue()
        self.worker.emit = events.put
        thread = threading.Thread(target=self.worker.events_loop, daemon=True)
        thread.start()
        env = dict(os.environ, AGENTRIX_SOCKET=socket_path, AGENTRIX_TOKEN=self.worker.token, CODEX_HOME=folder)
        def notify(*words):
            done = subprocess.run([sys.executable, "-c", remote.NOTIFY_SOURCE] + list(words), env=env, cwd=folder,
                                  stdout=subprocess.PIPE, stderr=subprocess.PIPE, timeout=10)
            self.assertEqual((done.returncode, done.stdout, done.stderr), (0, b"", b""), words)
        notify("open-view")
        view = events.get(timeout=5)["event"]
        self.assertEqual(sorted(view), ["projectId", "sentAt", "sequence", "sessionKey", "type", "v"])
        self.assertEqual((view["type"], view["sequence"]), ("open-view", 1))
        notify("agent-started", "", "claude"); notify()
        notify("shell-prompt", "1")
        prompt = events.get(timeout=5)["event"]
        self.assertEqual((prompt["type"], prompt["sequence"], prompt["codexAvailable"], os.path.realpath(prompt["cwd"])),
                         ("shell-prompt", 2, True, os.path.realpath(folder)))
        self.assertTrue(events.empty(), "no other word crosses the socket")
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
                   dict(guide, text=" "), dict(guide, text="x" * (remote.ROUTING_GUIDE_BYTES + 1)), dict(guide, files=[]))
        for value in invalid:
            with self.assertRaises(ValueError): self.worker.install_guide(value)
        with self.assertRaisesRegex(ValueError, "guide is missing"):
            self.worker.startup_note("Read {AGENTRIX_ROUTING}")
        self.assertFalse(Path(self.worker.guide_state_dir).exists())

    def test_remote_guide_and_seat_map_ceilings_support_large_teams_and_keep_reply_limit(self):
        self.assertEqual(remote.ROUTING_GUIDE_BYTES, 4 * 1024 * 1024)
        self.assertEqual(remote.MAX_OPEN_MESSAGE, 7424 * 1024)
        self.assertEqual(remote.MAX_MESSAGE, 5632 * 1024)
        self.assertEqual(remote.MAX_REPLY_MESSAGE, 2 * 1024 * 1024)
        self.assertEqual(remote.SEAT_MAP_LIMIT, 15 * 1024)
        # 3.5 MiB guide installs cleanly.
        big_text = "Rules\n" + ("中" * (1100 * 1024))
        self.assertLessEqual(len(big_text.encode("utf-8")), remote.ROUTING_GUIDE_BYTES)
        filename = Path(self.worker.install_guide({"key": "b" * 64, "text": big_text}))
        self.assertEqual(filename.read_text(encoding="utf-8"), big_text)
        # 40-role seat map (under 15 KiB) saves and reloads; over 15 KiB is refused.
        seats = {"orchestrator": {"model": "opus", "effort": "high", "fast": False}}
        for i in range(39):
            seats["x-role-%02d" % i] = {"model": "sonnet", "effort": "high", "fast": False, "access": "scoped", "card": "%032x" % (i + 1), "fresh": False}
        self.worker.temp = tempfile.mkdtemp(dir=self.temp.name)
        self.worker.write_claude_lead({"model": "opus", "effort": "high", "fast": False, "seatsMap": seats, "conductor": True})
        self.assertEqual(len(self.worker.read_seats_map()), 40)
        extra = {"x-extra-%03d" % i: {"model": "claude-sonnet-4-5-20250929", "effort": "high",
                                      "fast": False, "access": "scoped", "card": "%032x" % (100 + i), "fresh": False}
                 for i in range(120)}
        too_many = dict(seats, **extra)
        with self.assertRaisesRegex(ValueError, "too large"):
            self.worker.write_claude_lead({"model": "opus", "effort": "high", "fast": False, "seatsMap": too_many, "conductor": True})
        # Channel claude-lead surfaces size refusals explicitly instead of generic "Could not update routing seats.".
        sent = []
        ch = remote.Channel(1, sent.append)
        ch.worker.temp = self.worker.temp
        ch.worker.guide_state_dir = self.worker.guide_state_dir
        ch.receive({"op": "claude-lead", "id": 10, "claudeLead": {"seatsMap": {}, "conductor": True},
                    "guide": {"key": "c" * 64, "text": "x" * (remote.ROUTING_GUIDE_BYTES + 1)}})
        self.assertEqual(sent[-1]["ok"], False)
        self.assertIn("too large", sent[-1]["error"].lower())
        ch.receive({"op": "claude-lead", "id": 11, "claudeLead": {"seatsMap": too_many, "conductor": True}})
        self.assertEqual(sent[-1]["ok"], False)
        self.assertIn("too large", sent[-1]["error"].lower())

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
        self.assertLessEqual(len(result), 8000)
        self.assertTrue(expanded.startswith(result))
        self.assertTrue(result.endswith("model-routing.md"))
        self.assertNotIn("{AGENTRIX_", result)

    def test_startup_note_trims_on_sentence_boundary_and_keeps_guide_path(self):
        guide = {"key": "d" * 64, "text": "Routing rules."}
        filename = self.worker.install_guide(guide)
        body = "Keep every module contract intact. " * 240
        # Trailing guide reference past 8,000 chars is preserved and the cut lands on a complete sentence.
        trailing = self.worker.startup_note(body + "For details, read {AGENTRIX_ROUTING} when you need them.", native=True, guide=guide)
        self.assertLessEqual(len(trailing), 8000)
        self.assertIn(filename, trailing)
        self.assertTrue(trailing.endswith("."))
        self.assertNotIn("when you need", trailing)
        # When guide path already sits near the start, trimming still ends on a full sentence (never mid-word).
        leading = self.worker.startup_note("Read {AGENTRIX_ROUTING} for seats. " + body + "Final trailing sentence without dot", native=True, guide=guide)
        self.assertLessEqual(len(leading), 8000)
        self.assertIn(filename, leading)
        self.assertTrue(leading.endswith("."))

    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="worker-test-")
        self.root = Path(self.temp.name) / "project"
        self.root.mkdir()
        self.worker = remote.Worker(lambda _: None)
        self.worker.guide_state_dir = str(Path(self.temp.name) / "guides")
        self.worker.initialize({"path": str(self.root), "token": "test", "projectId": "test"})

    def tearDown(self):
        self.worker.stop()
        self.temp.cleanup()

    def git_fixture(self, *names, content=b"original\n"):
        if GIT_TOO_OLD: self.skipTest("the Git panel needs Git 2.11")
        def git(*args):
            subprocess.check_call(["git", "--literal-pathspecs", *args], cwd=str(self.root))
        git("init", "-q")
        git("config", "core.autocrlf", "false")
        for name in names:
            (self.root / name).parent.mkdir(exist_ok=True)
            (self.root / name).write_bytes(content)
        if names: git("add", ".")
        return git

    def test_git_reverts_only_the_named_file_without_repository_prefixes(self):
        name, path = "同名 [id].txt", "sub/同名 [id].txt"
        git = self.git_fixture(name, path)
        git("config", "diff.noprefix", "true")
        files = [self.root / name, self.root / path]
        for file in files: file.write_bytes(b"change\n")
        patch = self.worker.git("diff", dict(path=path))["output"]
        self.worker.git("apply", dict(path=path, patch=patch, reverse=True))
        self.assertEqual([file.read_bytes() for file in files], [b"change\n", b"original\n"])

    def test_git_requires_a_single_literal_patch_target(self):
        name, other = "sub/[ab].txt", "sub/a.txt"
        self.git_fixture(name, other)
        a, b = (self.worker.git("diff", dict(path=path, staged=True))["output"] for path in (name, other))
        with self.assertRaisesRegex(ValueError, "无效的文件路径"): self.worker.git("diff", dict(path="sub", staged=True))
        for patch in (b, a + b):
            with self.assertRaisesRegex(ValueError, "无效的补丁"): self.worker.git("apply", dict(path=name, patch=patch, cached=True, reverse=True))
        self.worker.git("apply", dict(path=name, patch=a, cached=True, reverse=True))
        self.assertEqual(self.worker.git("diff", dict(path=other, staged=True))["output"], b)

    def test_git_rejects_reverting_new_files_staged_after_unstaging(self):
        git = self.git_fixture()
        name = "新建 [id].txt"
        (self.root / name).touch()
        patch = self.worker.git("diff", dict(path=name, untracked=True))["output"]
        self.worker.git("apply", dict(path=name, patch=patch, cached=True))
        self.worker.git("apply", dict(path=name, patch=patch, cached=True, reverse=True))
        git("add", "--", name)
        with self.assertRaisesRegex(ValueError, "无效的补丁"): self.worker.git("apply", dict(path=name, patch=patch, reverse=True))
        self.assertEqual((self.root / name).read_bytes(), b"")

    def test_git_accepts_only_current_hunks_in_a_subproject(self):
        self.git_fixture("sub/notes", content=b"old\n" + b"-\n" * 12 + b"old\n")
        file = self.root / "sub/notes"
        self.worker.root = str(file.parent)
        file.write_bytes(file.read_bytes().replace(b"old", b"new"))
        first = self.worker.git("diff", dict(path="notes"))["output"].rsplit("\n@@ ", 1)[0] + "\n"
        self.worker.git("apply", dict(patch=first, reverse=True))
        self.assertEqual(file.read_bytes(), b"old\n" + b"-\n" * 12 + b"new\n")
        with self.assertRaisesRegex(ValueError, "无效的补丁"): self.worker.git("apply", dict(path="notes", patch=first, cached=True))

    def test_the_text_a_revert_is_to_write_is_what_git_writes(self):
        name, lines = "notes", [b"%d\n" % at for at in range(30)]
        old = b"".join(lines)
        git = self.git_fixture(name, content=old)
        file, kind = self.root / name, remote.stat.S_IFREG
        for before, now in ((old, b"new\n" + old[:-1]), (old[:-1], old + b"new"), (old, b"".join(lines[1:14] + lines[17:])), (old, b""), (b"", old), (old, None),
                            (old.replace(b"\n", b"\r\n"), old.replace(b"\n", b"\r\n").replace(b"9\r\n", b"-\r\n\r\n"))):
            file.write_bytes(before)
            git("add", name)
            if now is None: file.unlink()
            else: file.write_bytes(now)
            patch, found = self.worker.git("diff", dict(path=name))["output"], remote.text_at(str(file))
            self.worker.git("apply", dict(path=name, patch=patch, reverse=True))
            self.assertEqual(file.read_bytes(), before)
            self.assertEqual(remote.reverted_text(found, patch), remote.text_at(str(file)))
        end = "\n\\ No newline at end of file\n"
        link = "diff --git a/n b/n\nindex 1..2 120000\n--- a/n\n+++ b/n\n@@ -1 +1 @@\n-one" + end + "+two" + end
        self.assertEqual(remote.reverted_text((remote.stat.S_IFLNK, b"two"), link), (remote.stat.S_IFLNK, b"one"))
        added = "diff --git a/n b/n\nnew file mode 120000\nindex 0..2\n--- /dev/null\n+++ b/n\n@@ -0,0 +1 @@\n+two" + end
        gone = "diff --git a/n b/n\ndeleted file mode 100644\nindex 1..0\n--- a/n\n+++ /dev/null\n@@ -1 +0,0 @@\n-text\n"
        self.assertIsNone(remote.reverted_text((remote.stat.S_IFLNK, b"two"), added))
        self.assertEqual(remote.reverted_text((remote.stat.S_IFLNK, b"two"), gone + added), (kind, b"text\n"))

    def test_git_untracked_diff_excludes_tracked_ignored_and_missing_paths(self):
        self.git_fixture("tracked")
        (self.root / ".gitignore").write_bytes(b"ignored\n")
        (self.root / "ignored").touch()
        for name in ("tracked", "ignored", "missing"):
            self.assertEqual(self.worker.git("diff", dict(path=name, untracked=True))["output"], "", name)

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

    def file_request(self):
        replies = []
        channel = remote.Channel(1, replies.append)
        self.addCleanup(channel.close)
        channel.worker.root = self.worker.root
        def request(op, **fields):
            channel.dispatch(dict(fields, op=op, id=1))
            reply = replies.pop()
            self.assertLess(len(remote.PREFIX + json.dumps(reply, ensure_ascii=True)), remote.MAX_MESSAGE)
            if not reply["ok"]: raise ValueError(reply["error"])
            return reply["value"]
        return request

    def test_download_checks_the_open_file_before_and_after_each_read(self):
        request, path = self.file_request(), self.root / "data"
        path.write_bytes(b"first!")
        info = path.stat()
        revision = request("stat", path=path.name)["revision"]
        def read(): return request("read", path=path.name, offset=3, length=3, revision=revision)
        self.assertEqual(base64.b64decode(read()), b"st!")
        replacement = self.root / "other"
        replacement.write_bytes(b"second")
        replacement.replace(path)
        with self.assertRaisesRegex(ValueError, "变化，请重试"): read()
        revision = request("stat", path=path.name)["revision"]
        with mock.patch.object(remote, "open_regular", return_value=path.open("rb")), mock.patch.object(os, "fstat", side_effect=[path.stat(), info]):
            with self.assertRaisesRegex(ValueError, "变化，请重试"): read()
        path.unlink()
        with self.assertRaisesRegex(ValueError, "变化，请重试"): request("stat", path=path.name, revision=revision)

    def test_save_replies_fit_the_wire_and_lock_the_exact_multibyte_range(self):
        request, path = self.file_request(), self.root / "edit.md"
        path.write_bytes(b"line\r\n")
        page = self.worker.preview(path.name, 0)
        for draft in ("😀" * 180000 + "\n", "\n" * (1024 * 1024), "end\n"):
            page = request("save-file", path=path.name, revision=page["revision"], metadataOnly=draft == "end\n", data=base64.b64encode(draft.encode()).decode())
            expected = draft.replace("\n", "\r\n").encode()
            self.assertEqual(("content" in page, page["crlf"], page["page"]["byteEnd"]), (False, True, len(expected)))
            self.assertEqual(path.read_bytes(), expected)

    def test_document_pages_stop_at_two_mib_even_for_a_larger_file(self):
        request, limit = self.file_request(), 2 * 1024 * 1024
        note = Path(self.temp.name) / "note.md"
        note.write_bytes(b"x" * (limit - 1) + b"yz")
        # Supply the absolute POSIX path used on the wire even on Windows.
        with mock.patch("builtins.open", lambda name, mode: note.open(mode)):
            def read(offset): return base64.b64decode(request("document", path="/note.md", length=limit, offset=offset)["data"])
            self.assertEqual((len(read(0)), read(limit - 1), read(limit)), (remote.MAX_READ, b"y", b""))
            for bad in (-1, True, 1.5, limit + 1):
                with self.assertRaisesRegex(ValueError, "读取范围"): read(bad)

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
    def test_the_handoff_lies_in_a_private_folder_at_the_path_the_note_names(self):
        self.worker.project_id = "terminal-1"
        path = self.worker.write_handoff("# Earlier work\n")
        self.addCleanup(lambda: os.path.exists(path) and os.unlink(path))
        self.assertEqual(path, self.worker.handoff_path())
        self.assertEqual(Path(path).read_text(encoding="utf-8"), "# Earlier work\n")
        self.assertEqual(os.stat(os.path.dirname(path)).st_mode & 0o777, 0o700)
        self.assertEqual(self.worker.write_handoff(""), path)
        self.assertEqual(Path(path).read_text(encoding="utf-8"), "No earlier work is included in this handoff.\n")


    def test_preview_replaced_between_path_check_and_open_cannot_hide_the_new_suffix(self):
        path = self.root / "race.txt"
        path.write_bytes(b"a" * remote.PAGE_BYTES + b"B")
        old = self.worker.preview(path.name, 1)
        filename = self.worker.resolve(path.name)
        stat, pending = os.stat, [old]

        def replace_after_stat(name, *args, **kwargs):
            info = stat(name, *args, **kwargs)
            if pending and name == filename:
                self.worker.save_file(path.name, 1, pending.pop()["revision"], base64.b64encode(b"B-KEEP"))
            return info

        with mock.patch.object(os, "stat", replace_after_stat):
            page = self.worker.preview(path.name, 1)
        self.assertEqual((page["content"], page["size"]), ("B-KEEP", remote.PAGE_BYTES + 6))
        with self.assertRaisesRegex(ValueError, "其他程序修改"):
            self.worker.save_file(path.name, 1, old["revision"], base64.b64encode(b"C"))
        self.assertTrue(path.read_bytes().endswith(b"B-KEEP"))

    def test_paging_after_save_starts_at_the_written_end(self):
        size, path = remote.PAGE_BYTES, self.root / "big.txt"
        rest = b"TAIL1\nTAIL2\n" + b"b" * size
        for draft in (b"a" * (size - 12), b"a" * size + b"XY", b"a" * (size + 8), b""):
            path.write_bytes(b"a" * size + rest)
            first = self.worker.preview(path.name, 0)
            saved = self.worker.save_file(path.name, 0, first["revision"], base64.b64encode(draft))
            connected = remote.Worker(lambda _: None)
            connected.root = self.worker.root
            second = connected.preview(path.name, {"byteStart": saved["page"]["byteEnd"]})
            self.assertEqual(second["content"].encode(), rest[:size])
            edited = self.worker.save_file(path.name, second["page"]["index"], second["revision"], base64.b64encode(b"saved"))
            if draft:
                previous = connected.preview(path.name, {"byteEnd": edited["page"]["byteStart"]})
                self.assertEqual(previous["content"].encode(), draft[-size:])
            tail = connected.preview(path.name, {"byteStart": edited["page"]["byteEnd"]})
            self.assertEqual(draft + b"saved" + tail["content"].encode(), path.read_bytes())
            self.assertEqual(path.read_bytes(), draft + b"saved" + rest[size:])

    def test_paging_preserves_exact_edges_inside_a_new_crlf(self):
        size, path = remote.PAGE_BYTES, self.root / "joined.txt"
        path.write_bytes(b"a" * (size - 1) + b"\rZ")
        second = self.worker.preview(path.name, 1)
        saved = self.worker.save_file(path.name, 1, second["revision"], base64.b64encode(b"\nTAIL"))
        edge = saved["page"]["byteStart"]
        left = self.worker.preview(path.name, {"byteEnd": edge})
        right = self.worker.preview(path.name, {"byteStart": edge})
        self.assertEqual((left["page"]["byteEnd"], right["page"]["byteStart"]), (size, size))
        self.assertEqual((left["content"] + right["content"]).encode(), path.read_bytes())

    def test_only_byte_end_at_eof_assigns_the_last_index_to_a_range_starting_on_the_previous_page(self):
        size, path = 3 * remote.PAGE_BYTES + 1, self.root / "end.txt"
        path.write_bytes(b"a" * size)
        requests = ({"byteEnd": size}, {"byteStart": size - remote.PAGE_BYTES}, {"byteEnd": size - remote.PAGE_BYTES}, 3)
        self.assertEqual([self.worker.preview(path.name, request)["page"]["index"] for request in requests], [3, 2, 1, 3])

    def test_final_character_spanning_a_fixed_jump_keeps_the_last_page_nonempty(self):
        size, path = remote.PAGE_BYTES, self.root / "end.txt"
        original = "a" * (2 * size - 1) + "🙂"
        path.write_bytes(original.encode())
        pages = [self.worker.preview(path.name, i)["content"] for i in range(3)]
        self.assertTrue(pages[-1] and "".join(pages) == original)
        tail = self.worker.preview(path.name, {"byteEnd": path.stat().st_size})
        self.assertEqual(tail["content"].encode(), path.read_bytes()[-size:])

    def test_save_ranges_cannot_split_characters_even_when_empty(self):
        path = self.root / "cuts.txt"
        for encoding, text, cut in (("utf-8", "中Z", 1), ("utf-16le", "\ufeff🙂Z", 4), ("utf-16be", "\ufeff🙂Z", 4)):
            data = text.encode(encoding)
            path.write_bytes(data)
            page = self.worker.preview(path.name, 0)
            for start, end in ((cut, cut), (page["page"]["bom"], cut), (cut, len(data))):
                forged = "%s#%d-%d-0" % (page["revision"].split("#")[0], start, end)
                with self.assertRaisesRegex(ValueError, "重新读取"):
                    self.worker.save_file(path.name, 0, forged, base64.b64encode(b"X"))
            self.assertEqual(path.read_bytes(), data)

    def test_preview_validates_anchors_and_reads_current_bytes_after_truncation(self):
        path = self.root / "file.txt"
        path.write_bytes(b"latest")
        for request in (True, {}, {"byteEnd": False}, {"byteStart": -1}, {"byteEnd": 2**53}, {"byteStart": 0, "byteEnd": 2}):
            with self.assertRaisesRegex(ValueError, "页码"):
                self.worker.preview(path.name, request)
        page = self.worker.preview(path.name, {"byteStart": remote.PAGE_BYTES})
        self.assertEqual(page["content"], "latest")
        with self.assertRaisesRegex(ValueError, "4 MB"):
            self.worker.save_file(path.name, 0, page["revision"], base64.b64encode(b"x" * (4 * 1024 * 1024 + 1)))

    def test_a_save_leaves_the_file_with_its_user_and_group(self):
        path = self.root / "shared.txt"
        path.write_bytes(b"old")
        info = path.stat()
        for refused, wanted in ((False, [info.st_uid]), (True, [info.st_uid, -1])):
            asked = []
            def chown(_, owner, group):
                asked.append(owner)
                self.assertEqual(group, info.st_gid)
                if refused: raise PermissionError(errno.EPERM, "refused")
            page = self.worker.preview("shared.txt", 0)
            with mock.patch.object(remote.os, "chown", chown, create=True):
                self.worker.save_file("shared.txt", 0, page["revision"], base64.b64encode(b"new"))
            self.assertEqual(asked, wanted)
            self.assertEqual(path.read_bytes(), b"new")

    def test_bm_text_stays_editable_and_bitmaps_are_images(self):
        path = self.root / "sample"
        path.write_bytes(b"BMI = weight / height")
        page = self.worker.preview("sample", 0)
        self.assertEqual(page["kind"], "text")
        for draft in (b"BM25 search index\n" * 4, b"BM"):
            page = self.worker.save_file("sample", 0, page["revision"], base64.b64encode(draft))
        self.assertEqual(path.read_bytes(), b"BM")
        path.write_bytes(bytes.fromhex("424d3a0000000000000036000000280000000100000001000000010018000000000004000000000000000000000000000000000000000000ff00"))
        self.assertEqual(self.worker.preview("sample", 0)["mimeType"], "image/bmp")

    def test_large_unicode_pages_are_lossless(self):
        content = "A" * (remote.PAGE_BYTES - 1) + "中文🙂\ufeff内容\r\n" * 40000
        for encoding, bom in (("utf-8", b""), ("utf-16le", b"\xff\xfe"), ("utf-16be", b"\xfe\xff")):
            (self.root / "large.txt").write_bytes(bom + content.encode(encoding))
            first = self.worker.preview("large.txt", 0)
            pages = [self.worker.preview("large.txt", index) for index in range(first["page"]["count"])]
            self.assertEqual("".join(page["content"] for page in pages), content)
            for left, right in zip(pages, pages[1:]): self.assertEqual(left["page"]["byteEnd"], right["page"]["byteStart"])
            end, backwards = first["size"], []
            while end > len(bom):
                page = self.worker.preview("large.txt", {"byteEnd": end})
                self.assertTrue(page["page"]["byteStart"] < end == page["page"]["byteEnd"])
                backwards.append(page["content"])
                end = page["page"]["byteStart"]
            self.assertEqual("".join(reversed(backwards)), content)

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

    def test_channel_checks_names_and_replaces_only_a_completed_upload(self):
        request = self.file_request()
        folder = self.root / "out"
        (folder / "sub").mkdir(parents=True)
        target = folder / "a"
        target.write_bytes(b"old")
        self.assertEqual(request("exists", path="out", names=["sub", "absent", "a"]), [{"name": "sub", "kind": "directory"}, {"name": "a", "kind": "file"}])
        transfer = request("upload-start", directory="out", name="a", size=3, overwrite=True)["id"]
        request("upload-chunk", transfer=transfer, offset=0, data=base64.b64encode(b"new").decode())
        self.assertEqual(target.read_bytes(), b"old")
        self.assertEqual((request("upload-finish", transfer=transfer)["path"], target.read_bytes()), ("out/a", b"new"))
        transfer = request("upload-start", path="out", name="a", size=0)["id"]
        self.assertEqual(request("upload-finish", transfer=transfer)["path"], "out/a - 副本")
        self.assertEqual(request("copy", sources=["out/a"], directory="", conflict="rename"), {"copied": ["a"], "skipped": [], "overwritten": []})

    def test_exists_validates_each_name_and_limits_the_request(self):
        self.assertEqual(self.worker.exists("", ["absent"] * 2000), [])
        for names in ("name", ["absent"] * 2001, ["ok", "../outside"], ["."], [None]):
            with self.assertRaises(ValueError): self.worker.exists("", names)
        with self.assertRaises(ValueError): self.worker.exists("../outside", [])

    def test_overwrite_rechecks_the_type_and_disconnect_removes_unfinished_uploads(self):
        with self.assertRaises(ValueError): self.worker.start_upload("", "a", 0, 1)
        transfer = self.worker.start_upload("", "a", 0, True)["id"]
        (self.root / "a").mkdir()
        error = "目标位置存在同名文件夹，无法用文件覆盖。"
        with self.assertRaisesRegex(ValueError, error): self.worker.start_upload("", "a", 0, True)
        with self.assertRaisesRegex(ValueError, error): self.worker.finish_upload(transfer)
        self.assertEqual((self.worker.uploads, list(self.root.glob(".agentrix-upload-*"))), ({}, []))
        self.worker.start_upload("", "b", 3, True)
        self.worker.stop()
        self.assertEqual((self.worker.uploads, list(self.root.glob(".agentrix-upload-*"))), ({}, []))

    def test_upload_without_hard_links_writes_exclusively_and_cleans_up(self):
        for code in (errno.EPERM, errno.EOPNOTSUPP, errno.ENOTSUP, errno.EXDEV, errno.ENOSYS):
            with self.subTest(code=code), mock.patch.object(os, "link", side_effect=OSError(code, "no links")):
                transfer = self.worker.start_upload("", "a", 3)["id"]
                self.worker.upload_chunk(transfer, 0, base64.b64encode(b"abc").decode())
                target = self.root / self.worker.finish_upload(transfer)["path"]
                self.assertEqual(target.read_bytes(), b"abc")
        transfer = self.worker.start_upload("", "late", 0)["id"]
        (self.root / "late").write_bytes(b"keep")
        with mock.patch.object(os, "link", side_effect=OSError(errno.EPERM, "no links")), self.assertRaises(FileExistsError):
            self.worker.finish_upload(transfer)
        self.assertEqual(((self.root / "late").read_bytes(), list(self.root.glob(".agentrix-upload-*"))), (b"keep", []))

    def test_a_dangling_link_is_reported_but_never_copied_or_replaced(self):
        (self.root / "a").touch()
        (self.root / "tree").mkdir()
        link = self.root / "tree" / "a"
        transfer = self.worker.start_upload("tree", "a", 0, True)["id"]
        if os.name == "nt":
            # Windows test accounts need not have the symbolic-link privilege.
            link.touch()
            lstat = os.lstat
            def link_info(path, **kwargs):
                return mock.Mock(st_mode=remote.stat.S_IFLNK) if Path(path) == link else lstat(path, **kwargs)
            patch = mock.patch.object(os, "lstat", link_info)
            patch.start()
            self.addCleanup(patch.stop)
        else: link.symlink_to(self.root / "missing")
        self.assertEqual(self.worker.exists("tree", ["a"]), [{"name": "a", "kind": "link"}])
        for source in ("tree/a", "tree"):
            with self.assertRaisesRegex(ValueError, "无法传输符号链接或非常规文件。"): self.worker.copy([source], "", "rename")
        error = "不能覆盖远程符号链接。"
        with self.assertRaisesRegex(ValueError, error): self.worker.copy(["a"], "tree", "overwrite")
        with self.assertRaisesRegex(ValueError, error): self.worker.start_upload("tree", "a", 0, True)
        with self.assertRaisesRegex(ValueError, error): self.worker.finish_upload(transfer)
        self.assertFalse(list(link.parent.glob(".agentrix-upload-*")))

    def test_copy_conflicts_keep_skip_or_atomically_replace_the_target(self):
        (self.root / "a.txt").write_bytes(b"new")
        target = self.root / "out" / "a.txt"
        target.parent.mkdir()
        target.write_bytes(b"old")
        def copy(conflict): return self.worker.copy(["a.txt"], "out", conflict)
        self.assertEqual(copy("rename"), {"copied": ["out/a - 副本.txt"], "skipped": [], "overwritten": []})
        self.assertEqual(copy("skip"), {"copied": [], "skipped": ["out/a.txt"], "overwritten": []})
        with mock.patch.object(remote.os, "replace", side_effect=OSError), self.assertRaises(OSError): copy("overwrite")
        self.assertEqual((target.read_bytes(), list(target.parent.glob(".agentrix-copy-*"))), (b"old", []))
        self.assertEqual(copy("overwrite"), {"copied": ["out/a.txt"], "skipped": [], "overwritten": ["out/a.txt"]})
        self.assertEqual(target.read_bytes(), b"new")

    def test_copy_closes_the_source_before_installing_over_it(self):
        source = self.root / "a"
        source.write_bytes(b"abc")
        replace = os.replace
        def install(temporary, target):
            self.assertTrue(reader.closed)
            replace(temporary, target)
        with source.open("rb") as reader, mock.patch.object(remote, "open_regular", return_value=reader), mock.patch.object(os, "replace", install):
            self.worker.copy(["a"], "", "overwrite")
        self.assertEqual(source.read_bytes(), b"abc")

    def test_copy_cancel_interrupts_both_temporary_and_exclusive_writes(self):
        replies = queue.Queue()
        channel = remote.Channel(1, replies.put)
        self.addCleanup(channel.close)
        channel.worker.root = self.worker.root
        (self.root / "a").write_bytes(b"abc")
        out = self.root / "out"
        out.mkdir()
        fdopen = os.fdopen
        @contextlib.contextmanager
        def pause_writer(fd, mode):
            with fdopen(fd, mode) as stream:
                def write(block):
                    stream.write(block)
                    written.append(block)
                    started.set()
                    resume.wait(5)
                if mode == "wb" and (out / "a").exists() == fallback: yield mock.Mock(wraps=stream, write=write)
                else: yield stream
        with mock.patch.object(remote, "MAX_READ", 1), mock.patch.object(os, "fdopen", pause_writer), mock.patch.object(os, "link", side_effect=OSError(errno.EXDEV, "no links")):
            for fallback in (False, True):
                started, resume, written = threading.Event(), threading.Event(), []
                channel.receive(dict(op="copy", id=1, copyId="job", sources=["a"], directory="out", conflict="rename"))
                try:
                    self.assertTrue(started.wait(5))
                    channel.receive(dict(op="copy-cancel", id=2, copyId="job"))
                    self.assertTrue(replies.get(timeout=3)["ok"])
                finally: resume.set()
                self.assertEqual((replies.get(timeout=5).get("error"), written, list(out.iterdir())), ("已取消文件操作。", [b"a"], []))

    def test_copy_cancel_reaches_a_queued_request_before_the_pool_can_start_it(self):
        replies = []
        channel = remote.Channel(1, replies.append)
        self.addCleanup(channel.close)
        with mock.patch.object(channel.requests, "submit") as submit:
            channel.receive(dict(op="copy", id=1, copyId="queued", sources=["missing"], directory="", conflict="rename"))
            channel.receive(dict(op="copy-cancel", id=2, copyId="queued"))
            self.assertTrue(replies[-1]["ok"])
            run, *args = submit.call_args[0]
            run(*args)
        self.assertEqual(replies[-1]["error"], "已取消文件操作。")

    def test_copy_ids_must_be_nonempty_strings(self):
        for bad in ("", " ", None, 1, []):
            with self.assertRaises(ValueError): self.worker.copy(["missing"], "", "skip", bad)
            with self.assertRaises(ValueError): self.worker.cancel_copy(bad)

    def test_copy_cancel_stops_the_scan_before_the_next_entry(self):
        (self.root / "tree" / "empty").mkdir(parents=True)
        scan = os.scandir
        def cancel(path):
            self.worker.cancel_copy("scan")
            return scan(path)
        with mock.patch.object(os, "scandir", cancel), mock.patch.object(remote, "COPY_FILE_LIMIT", 1), self.assertRaisesRegex(ValueError, "已取消文件操作。"):
            self.worker.copy(["tree"], "", "rename", "scan")

    def test_copy_merges_folders_and_refuses_both_kinds_of_type_conflict(self):
        source, target = self.root / "src", self.root / "out" / "src"
        (source / "sub").mkdir(parents=True)
        (target / "sub").mkdir(parents=True)
        (source / "sub" / "a").write_bytes(b"new")
        (target / "sub" / "keep").touch()
        (target / "sub" / "a").mkdir()
        with self.assertRaisesRegex(ValueError, "目标位置存在同名文件夹，无法用文件覆盖。"): self.worker.copy(["src"], "out", "overwrite")
        with self.assertRaisesRegex(ValueError, "目标位置存在同名文件，无法用文件夹覆盖。"): self.worker.copy(["out/src"], "", "overwrite")
        (target / "sub" / "a").rmdir()
        self.worker.copy(["src"], "out", "overwrite")
        self.assertEqual((target / "sub" / "a").read_bytes(), b"new")
        self.assertTrue((target / "sub" / "keep").is_file())

    def test_copy_rejects_escapes_project_root_self_and_unsupported_requests(self):
        (self.root / "src" / "sub").mkdir(parents=True)
        for source, destination in (("", "src"), (".", ""), ("../outside", ""), ("src", "../outside")):
            with self.assertRaises(ValueError): self.worker.copy([source], destination, "rename")
        for destination in ("src", "src/sub"):
            with self.assertRaisesRegex(ValueError, "不能将文件夹复制到其自身目录中。"): self.worker.copy(["src"], destination, "rename")
        with self.assertRaises(ValueError): self.worker.copy(["src"], "", "ask")
        with self.assertRaises(FileNotFoundError): self.worker.copy(["src", "gone"], "", "rename")
        self.assertEqual(list(self.root.iterdir()), [self.root / "src"])

    def test_copy_rejects_a_link_in_the_path_even_when_it_stays_in_the_project(self):
        folder, alias = self.root / "folder", self.root / "alias"
        folder.mkdir()
        (folder / "file").touch()
        if os.name == "nt":
            import _winapi
            _winapi.CreateJunction(str(folder), str(alias))
        else: alias.symlink_to(folder, target_is_directory=True)
        with self.assertRaisesRegex(ValueError, "无法传输符号链接或非常规文件。"): self.worker.copy(["alias/file"], "", "rename")
        with self.assertRaises(ValueError): self.worker.copy(["folder/file"], "alias", "rename")

    def test_copy_limits_apply_to_the_whole_selection_before_writing(self):
        (self.root / "a").write_bytes(b"1")
        (self.root / "src").mkdir()
        (self.root / "src" / "b").write_bytes(b"23")
        out = self.root / "out"
        out.mkdir()
        def copy(): return self.worker.copy(["a", "src"], "out", "rename")
        self.assertEqual((remote.COPY_FILE_LIMIT, remote.COPY_DEPTH_LIMIT, remote.COPY_BYTE_LIMIT), (5000, 64, 2 ** 31))
        for key, limit, error in (("COPY_FILE_LIMIT", 1, "文件数量超过上限"), ("COPY_BYTE_LIMIT", 2, "文件体积超过上限"), ("COPY_DEPTH_LIMIT", 0, "无效的远程文件路径")):
            with mock.patch.object(remote, key, limit), self.assertRaisesRegex(ValueError, error): copy()
        self.assertFalse(list(out.iterdir()))
        with mock.patch.multiple(remote, COPY_FILE_LIMIT=3, COPY_BYTE_LIMIT=3, COPY_DEPTH_LIMIT=1):
            self.assertEqual(copy()["copied"], ["out/a", "out/src"])

    def test_copy_bounds_the_selection_and_counts_empty_directories_before_writing(self):
        error = "待传输的文件数量超过上限。"
        with self.assertRaises(FileNotFoundError): self.worker.copy(["missing"] * 2000, "", "skip")
        with self.assertRaisesRegex(ValueError, error): self.worker.copy(["missing"] * 2001, "", "skip")
        out = self.root / "out"
        out.mkdir()
        for name in ("one", "two"): (self.root / "tree" / name).mkdir(parents=True)
        with mock.patch.object(remote, "COPY_FILE_LIMIT", 2), self.assertRaisesRegex(ValueError, error):
            self.worker.copy(["tree"], "out", "rename")
        self.assertFalse(list(out.iterdir()))


    def test_bad_worker_replies_never_break_the_shared_stream(self):
        def serve(_read, write, _channels):
            channel = remote.Channel(1, write)
            try:
                channel.worker.emit({"type": "response", "ok": True, "id": 7, "value": "x" * remote.MAX_REPLY_MESSAGE})
                channel.worker.emit({"type": "response", "ok": True, "id": 8, "value": float("nan")})
                write({"channel": 2, "type": "response", "ok": True, "id": 7, "value": "ok"})
            finally: channel.close()
        with contextlib.redirect_stdout(io.StringIO()) as output, mock.patch.multiple(remote, signal=mock.Mock(), shutdown_handler=mock.Mock(), serve=serve):
            remote.main()
        lines = output.getvalue().splitlines()
        self.assertLessEqual(max(map(len, lines)), remote.MAX_REPLY_MESSAGE)
        replies = [json.loads(line[len(remote.PREFIX):]) for line in lines]
        self.assertEqual([(r["channel"], r["id"], r["ok"]) for r in replies], [(1, 7, False), (1, 8, False), (2, 7, True)])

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
            for _ in range(250):
                if first.stopping: break
                time.sleep(0.02)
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

class RemoteNetworkProbeTest(unittest.TestCase):
    """curl -I www.google.com in the host's login shell, with the subprocess stood in for: the check runs nowhere here."""
    def probe(self, stdout=b"", returncode=0, error=None):
        ran = mock.Mock(stdout=stdout, stderr=b"", returncode=returncode)
        with mock.patch.object(remote, "run_session", return_value=ran, side_effect=error) as run:
            answer = remote.network_probe({"HOME": "/home/agent"})
        (command,), options = run.call_args
        self.assertEqual(command[:2], ["/bin/bash", "-lic"])
        self.assertIn("curl -sS -I --max-time 8 www.google.com", command[2])
        self.assertEqual((options["env"], options["stdin"], options["timeout"]), ({"HOME": "/home/agent"}, remote.subprocess.DEVNULL, 20))
        return answer

    def test_a_reached_network_a_missing_curl_and_each_failure_have_their_own_reason(self):
        marker = lambda status, error="": ("login banner\nAGENTRIX_PROBE=%s\nAGENTRIX_PROBE_ERROR=%s\n" % (status, error)).encode("utf-8")
        refused = "curl: (7) Failed to connect to www.google.com port 80: Connection refused"
        late = "curl: (28) Connection timed out after 8001 milliseconds"
        self.assertEqual(self.probe(marker(0)), {"reachable": True, "reason": "ok", "detail": ""})
        self.assertEqual(self.probe(b"\nAGENTRIX_PROBE=no_curl\n"), {"reachable": False, "reason": "no_curl", "detail": ""})
        self.assertEqual(self.probe(marker(7, refused)), {"reachable": False, "reason": "unreachable", "detail": refused})
        self.assertEqual(self.probe(marker(28, late)), {"reachable": False, "reason": "timeout", "detail": late})
        slow = remote.subprocess.TimeoutExpired(["/bin/bash"], 20)
        self.assertEqual(self.probe(error=slow), {"reachable": False, "reason": "timeout", "detail": ""})
        self.assertEqual(self.probe(error=OSError("no /bin/bash")), {"reachable": False, "reason": "unreachable", "detail": "no /bin/bash"})
        # A startup file that runs exec or exit ends the login shell before the check: no marker, and no claim of a network.
        self.assertEqual(self.probe(b"some other shell\n", returncode=3),
                         {"reachable": False, "reason": "unreachable", "detail": "login shell exit 3"})

    def test_the_detail_is_one_short_line_without_control_bytes_or_a_proxys_account(self):
        noisy = "curl: (5) Could not resolve proxy: http://<user>:<secret>@proxy.invalid:8080 \x1b[31mred\x07" + "x" * 400
        answer = self.probe(("AGENTRIX_PROBE=5\nAGENTRIX_PROBE_ERROR=%s\n" % noisy).encode("utf-8"))
        self.assertEqual((answer["reachable"], answer["reason"], len(answer["detail"])), (False, "unreachable", 200))
        self.assertTrue(answer["detail"].startswith("curl: (5) Could not resolve proxy: http://proxy.invalid:8080 [31mred x"), answer["detail"])
        self.assertEqual(self.probe(b"AGENTRIX_PROBE=6\nAGENTRIX_PROBE_ERROR=\xff\xfe bad bytes\n")["reason"], "unreachable")

    def test_the_channel_answers_the_request_and_a_failed_check_is_an_answer(self):
        messages = []
        channel = remote.Channel(1, messages.append)
        self.addCleanup(channel.close)
        with mock.patch.object(remote, "run_session", side_effect=remote.subprocess.TimeoutExpired(["/bin/bash"], 20)):
            channel.dispatch({"op": "network-probe", "id": 4})
        self.assertEqual(messages[-1], {"channel": 1, "type": "response", "id": 4, "ok": True,
                                        "value": {"reachable": False, "reason": "timeout", "detail": ""}})


TEST_BASH = os.environ.get("AGENTRIX_TEST_BASH", "/bin/bash")

def write_lf(filename, text):
    """Bash reads these: LF endings on every host (Path.write_text takes newline= only from 3.10, and servers run 3.6)."""
    with open(str(filename), "w", encoding="utf-8", newline="\n") as target: target.write(text)


@unittest.skipUnless(os.path.exists(TEST_BASH), "needs Bash")
class RemoteOwnerShellTest(unittest.TestCase):
    """The rc file of the owner's SSH terminal, run by Bash with a stand-in for the notifier that records its words."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="agentrix-shell-test-")
        self.addCleanup(self.temp.cleanup)
        self.home = Path(self.temp.name) / "home"
        self.root = Path(self.temp.name) / "project"
        self.home.mkdir(); self.root.mkdir()
        self.record = Path(self.temp.name) / "words"
        write_lf(Path(self.temp.name) / "notify.sh", 'printf \'%s\\n\' "$*" >> "$RECORD"\n')

    def write(self, name, text):
        write_lf(self.home / name, text)

    def shell(self, script):
        probe = Path(self.temp.name) / "probe.sh"
        write_lf(probe, remote.BASH_SOURCE + script)
        env = dict(os.environ, HOME=self.home.as_posix(), AGENTRIX_ROOT=self.root.as_posix(), AGENTRIX_PYTHON=TEST_BASH,
                   AGENTRIX_NOTIFY_FILE=(Path(self.temp.name) / "notify.sh").as_posix(), RECORD=self.record.as_posix(),
                   AGENTRIX_BOOTSTRAP="stale", LOADS="")
        done = subprocess.run([TEST_BASH, "--noprofile", "--norc", probe.as_posix()], env=env, stdout=subprocess.PIPE,
                              stderr=subprocess.PIPE, timeout=30)
        lines = done.stdout.decode("utf-8").splitlines()
        return [line for line in lines if "=" in line and line.split("=")[0].isupper()], done.stderr.decode("utf-8")

    def words(self):
        return self.record.read_text(encoding="utf-8").splitlines() if self.record.exists() else []

    def test_the_terminal_reads_the_login_files_a_plain_login_reads(self):
        show = 'printf \'LOADS=%s\\n\' "$LOADS"\n'
        for name in (".bash_profile", ".bash_login", ".profile"): self.write(name, 'LOADS="$LOADS ' + name + '"\n')
        self.write(".bashrc", 'LOADS="$LOADS .bashrc"\n')
        self.assertEqual(self.shell(show)[0], ["LOADS= .bash_profile .bashrc"], "the first login file, then the rc file it did not load")
        self.write(".bash_profile", '# ~/.bashrc is not loaded by this line\nLOADS="$LOADS .bash_profile"\n. "$HOME/.bashrc"\n')
        self.assertEqual(self.shell(show)[0], ["LOADS= .bash_profile .bashrc"], "a login file that loads the rc file loads it once")
        (self.home / ".bash_profile").unlink()
        self.assertEqual(self.shell(show)[0], ["LOADS= .bash_login .bashrc"])
        (self.home / ".bash_login").unlink()
        self.assertEqual(self.shell(show)[0], ["LOADS= .profile .bashrc"])
        (self.home / ".profile").unlink()
        self.assertEqual(self.shell(show)[0], ["LOADS= .bashrc"])
        self.assertLess(remote.BASH_SOURCE.index(". /etc/profile"), remote.BASH_SOURCE.index("$HOME/.bash_profile"), "the system file first")

    def test_a_login_file_that_fails_ends_only_itself(self):
        self.write(".bash_profile", 'export PATH="$HOME/tools:$PATH"\nno_such_command_here\nreturn 3\nLOADS=never\n')
        self.write(".bashrc", 'declare -a PROMPT_COMMAND=(owner_hook)\nowner_hook() { :; }\nfalse\n')
        lines, _ = self.shell('printf \'KIND=%s\\n\' "$(type -t agentrix)" "$(type -t __pg_prompt)"\n'
                              'printf \'HOOKS=%s\\n\' "${PROMPT_COMMAND[*]}"\nprintf \'BOOT=%s\\n\' "${AGENTRIX_BOOTSTRAP-unset}"\n'
                              'printf \'HERE=%s\\n\' "$(basename "$PWD")"\ncase ":$PATH:" in *"/home/tools:"*) echo TOOLS=1;; esac\n'
                              'printf \'LOADS=%s\\n\' "$LOADS"\n')
        self.assertEqual(lines, ["KIND=function", "KIND=function", "HOOKS=__pg_prompt owner_hook", "BOOT=unset", "HERE=project",
                                 "TOOLS=1", "LOADS="])

    def test_a_login_file_that_hands_over_to_another_program_leaves_this_shell_and_its_reports(self):
        self.write(".bash_profile", 'SUB=$(exec echo sub)\nexec sh -c "echo REPLACED=1"\nLOADS="$LOADS after"\n')
        lines, errors = self.shell('printf \'KIND=%s\\n\' "$(type -t agentrix)" "$(type -t exec)"\nprintf \'LOADS=%s\\n\' "$LOADS"\n'
                                   'printf \'SUB=%s\\n\' "$SUB"\nexec sh -c "echo REPLACED=2"\necho NEVER=1\n')
        self.assertEqual(lines, ["KIND=function", "KIND=builtin", "LOADS= after", "SUB=sub", "REPLACED=2"],
                         "the login file's hand-over is left out; exec is the shell's own again afterwards")
        self.assertIn("exec sh -c echo REPLACED=1", errors)

    def test_agentrix_asks_for_the_view_and_claude_codex_and_agy_stay_the_owners_own(self):
        lines, errors = self.shell('for name in claude codex agy; do printf \'CLI=%s\\n\' "$(type -t "$name" || echo none)"; done\n'
                                   'agentrix; printf \'STATUS=%s\\n\' "$?"\nagentrix now; printf \'STATUS=%s\\n\' "$?"\n'
                                   '(exit 5); __pg_prompt; printf \'KEPT=%s\\n\' "$?"\n')
        self.assertEqual([line for line in lines if line.startswith("CLI=") and line[4:] in ("function", "alias")], [],
                         "nothing stands in front of a CLI the owner types")
        self.assertEqual([line for line in lines if not line.startswith("CLI=")], ["STATUS=0", "STATUS=2", "KEPT=5"])
        self.assertIn("用法：agentrix", errors)
        sent = [word.split() for word in self.words()]
        self.assertEqual(sent[0], ["open-view"])
        self.assertEqual((len(sent), sent[1][0]), (2, "shell-prompt"))
        self.assertIn(sent[1][1], ("0", "1"))
        # The shell cannot know what the desktop answers: its line says the request was sent, never that the view was entered.
        self.assertEqual(self.shell('printf \'SAID=%s\\n\' "$(agentrix)"\n')[0], ["SAID=已向 Kapelo 发出进入版面的请求。"])

    def test_the_rc_file_defines_agentrix_and_no_function_or_alias_for_a_cli(self):
        self.assertRegex(remote.BASH_SOURCE, r"(?m)^agentrix\(\) \{$")
        self.assertNotRegex(remote.BASH_SOURCE, r"(?m)^\s*(?:function\s+|alias\s+)?(?:claude|codex|agy)\s*(?:\(\)|=)")
        self.assertRegex(remote.BASH_SOURCE, r"(?m)^unset\b.*\bAGENTRIX_BOOTSTRAP\b")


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


class RemoteWorkerCleanupTest(unittest.TestCase):
    """What a channel started ends with it, and nothing else: POSIX calls are stood in for, so these run on any computer."""
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory(prefix="worker-cleanup-")
        self.addCleanup(self.temp.cleanup)
        self.root = os.path.realpath(self.temp.name)
        self.worker = remote.Worker(lambda _: None)
        self.worker.temp, self.worker.root = self.temp.name, self.root

    def test_a_missing_receipt_names_no_pid_and_a_settled_run_is_forgotten_with_its_folder(self):
        live, gone, done = (str(uuid.uuid4()) for _ in range(3))
        files = {live: ({"helperPid": 700}, None), gone: (None, None), done: ({"settled": True, "helperPid": 900}, None)}
        launched = {run: {"cwd": self.root, "pid": 100 + index} for index, run in enumerate(files)}
        for run in launched:
            folder = Path(self.temp.name, "room-runs", run)
            folder.mkdir(parents=True)
            (folder / "answer.md.log").write_text("log", encoding="utf-8")
        self.worker.launched_runs.update(launched)
        with mock.patch.object(self.worker, "read_dispatch_run_files", side_effect=lambda run, _folder: files[run]):
            self.assertEqual(self.worker.live_launched_pids(list(launched.items())), [700], "a cleared receipt's old pid is never signalled")
            self.worker.prune_launched_runs()
            self.assertEqual(set(self.worker.launched_runs), {live, gone})
            self.assertFalse(Path(self.temp.name, "room-runs", done).exists())
            files[live] = ({"settled": True, "helperPid": 700}, None)
            self.assertEqual(self.worker.dispatch_run(live, self.root)["receipt"], {"settled": True})
        self.assertEqual(set(self.worker.launched_runs), {gone})
        self.assertFalse(Path(self.temp.name, "room-runs", live).exists())
        self.assertTrue(Path(self.temp.name, "room-runs", gone).exists())

    @contextlib.contextmanager
    def terminal(self):
        worker = remote.Worker(mock.Mock())
        worker.child, worker.master = 4321, 42
        with mock.patch.object(remote, "os") as calls, mock.patch.object(remote, "signal", SIGHUP=1, SIGKILL=9), \
                mock.patch.object(remote, "TERMINAL_HANGUP_SECONDS", 0), mock.patch("select.select", return_value=([42], [], [])), \
                mock.patch.object(remote, "end_tree", side_effect=AssertionError("the session is not ended")):
            calls.name, calls.WNOHANG = "posix", 1
            calls.read.return_value = b""
            calls.killpg.side_effect = AssertionError("a disowned job may share the shell's group")
            yield worker, calls

    def test_closing_a_terminal_hangs_up_and_reaps_only_its_shell(self):
        running, exited = (0, 0), (4321, 0)
        for waits, signals in (([ChildProcessError()], []), ([running, exited], [1]), ([running, running, exited], [1, 9])):
            with self.subTest(signals=signals), self.terminal() as (worker, calls):
                calls.waitpid.side_effect = waits
                worker.end_terminal()
                worker.end_terminal()
                expected = [mock.call.waitpid(4321, 1)]
                for sig in signals: expected.extend([mock.call.kill(4321, sig), mock.call.waitpid(4321, 1)])
                self.assertEqual(calls.mock_calls, expected)

    def test_hangup_drains_the_last_terminal_output_without_sending_it_to_the_closed_channel(self):
        with self.terminal() as (worker, calls):
            calls.dup.return_value = 43
            calls.read.side_effect = [b"closing", b""]
            def readable(descriptors, *_):
                worker.stopping = True
                return descriptors, [], []
            with mock.patch("select.select", side_effect=readable):
                worker.terminal_loop()
            self.assertEqual(calls.read.call_args_list, [mock.call(43, 32768)] * 2)
            calls.close.assert_called_once_with(43)
            worker.emit.assert_not_called()
            calls.waitpid.assert_not_called()

    def test_terminal_eof_and_stop_never_signal_a_reaped_pid(self):
        for winner, signals in (("reader", []), ("gone", []), ("stop", [1]), ("stop", [1, 9])):
            with self.subTest(winner=winner, signals=signals), self.terminal() as (worker, calls), concurrent.futures.ThreadPoolExecutor(1) as pool:
                polling, resume, reaped = threading.Event(), threading.Event(), threading.Event()
                stale = []
                # Pause EOF just before it takes the lock (stop wins), or inside waitpid (reader wins).
                reap = worker.reap_terminal
                def pause_reader():
                    polling.set()
                    self.assertTrue(resume.wait(5))
                def poll(*args):
                    if not worker.stopping and winner == "stop": pause_reader()
                    return reap(*args)
                def waitpid(pid, flags):
                    self.assertEqual((pid, flags), (4321, 1))
                    if reaped.is_set(): raise ChildProcessError()
                    if not worker.stopping: pause_reader()
                    if calls.kill.call_count < len(signals): return 0, 0
                    reaped.set()
                    if winner == "gone": raise ChildProcessError()
                    return pid, 0
                worker.reap_terminal = poll
                calls.waitpid.side_effect = waitpid
                calls.kill.side_effect = lambda pid, sig: stale.append((pid, sig)) if reaped.is_set() else None
                reader = pool.submit(worker.terminal_loop)
                self.assertTrue(polling.wait(5))
                if winner != "stop": resume.set()
                try: worker.stop()
                finally: resume.set()
                reader.result(timeout=10)
                self.assertTrue(reaped.is_set())
                self.assertEqual((stale, calls.kill.call_args_list), ([], [mock.call(4321, sig) for sig in signals]))

    def test_terminal_timeout_hands_the_pid_to_a_single_background_waiter(self):
        with self.terminal() as (worker, calls), mock.patch.object(remote, "time") as clock, mock.patch.object(threading, "Thread") as thread:
            clock.monotonic.side_effect = range(0, 40, 4)
            calls.waitpid.side_effect = [(0, 0)] * 3 + [(4321, 0)]
            worker.stop()
            calls.close.assert_called_once_with(42)
            thread.return_value.start.assert_called_once_with()
            thread.call_args[1]["target"]()
            worker.end_terminal()
            self.assertEqual(calls.waitpid.call_args_list, [mock.call(4321, 1)] * 3 + [mock.call(4321, 0)])
            self.assertEqual(calls.kill.call_args_list, [mock.call(4321, 1), mock.call(4321, 9)])

    def test_terminal_keeps_the_pid_when_the_background_waiter_cannot_start(self):
        with self.terminal() as (worker, calls), mock.patch.object(remote, "time") as clock, mock.patch.object(threading, "Thread") as thread:
            clock.monotonic.side_effect = range(0, 40, 4)
            calls.waitpid.return_value = (0, 0)
            thread.return_value.start.side_effect = RuntimeError("cannot start waiter")
            with self.assertRaisesRegex(RuntimeError, "cannot start waiter"): worker.stop()
            self.assertEqual(worker.child, 4321)

    def test_stop_reaps_the_shell_and_closes_the_master_when_codex_close_times_out(self):
        with self.terminal() as (worker, calls), mock.patch.object(worker, "codex_close", side_effect=subprocess.TimeoutExpired("codex", 3)):
            worker.codex_processes["session"] = mock.Mock()
            calls.waitpid.return_value = (4321, 0)
            with self.assertRaises(subprocess.TimeoutExpired): worker.stop()
            self.assertEqual(calls.mock_calls, [mock.call.waitpid(4321, 1), mock.call.close(42)])

    def test_stop_closes_the_master_once_even_when_ending_the_shell_fails(self):
        for fails in (False, True):
            with self.subTest(fails=fails), self.terminal() as (worker, calls), mock.patch.object(worker, "end_terminal") as end:
                def finish():
                    calls.close.assert_not_called()
                    if fails: raise RuntimeError("hangup failed")
                end.side_effect = finish
                if fails:
                    with self.assertRaisesRegex(RuntimeError, "hangup failed"): worker.stop()
                else: worker.stop()
                worker.stop()
                end.assert_called_once_with()
                calls.close.assert_called_once_with(42)

    def test_a_closing_channel_does_not_hold_up_the_other_terminals(self):
        released, received, closed, lines = threading.Event(), queue.Queue(), [], queue.Queue()
        class Channel:
            def __init__(self, name, _write): self.name = name
            def open(self, _message): pass
            def receive(self, message, _size): received.put((self.name, message["op"]))
            def close(self):
                if self.name == 1: released.wait(10)
                closed.append(self.name)
        for message in ({"channel": 1, "op": "open"}, {"channel": 2, "op": "open"}, {"channel": 1, "op": "shutdown"}, {"channel": 2, "op": "input"}):
            lines.put((json.dumps(message) + "\n").encode())
        with mock.patch.object(remote, "Channel", Channel):
            server = threading.Thread(target=remote.serve, args=(lambda _size: lines.get(), lambda _message: None, {}), daemon=True)
            server.start()
            self.assertEqual(received.get(timeout=5), (2, "input"), "channel 2's keys arrive while channel 1 is closing")
            lines.put(b"")
            server.join(0.3)
            self.assertTrue(server.is_alive(), "the input's end waits for a close in progress")
            released.set()
            server.join(5)
        self.assertFalse(server.is_alive())
        self.assertEqual(sorted(closed), [1, 2])

    def test_a_signal_only_wakes_the_thread_that_stops_the_channels(self):
        stopped, exited = queue.Queue(), threading.Event()
        worker = mock.Mock()
        worker.stop.side_effect = lambda: stopped.put(threading.current_thread())
        with mock.patch.object(remote.os, "_exit", side_effect=lambda _code: exited.set()):
            handler = remote.shutdown_handler({1: mock.Mock(worker=worker)})
            # The signal may come while the main thread holds this lock (install_guide), which stop() takes too.
            with remote.REFERENCE_STATE_LOCK: handler(15, None)
            self.assertIsNot(stopped.get(timeout=5), threading.current_thread())
            self.assertTrue(exited.wait(5))

    def test_a_timed_out_helper_ends_with_its_whole_session(self):
        child = mock.Mock(pid=4500)
        timeout = lambda: [subprocess.TimeoutExpired(["x"], 1), (b"", b"")]
        self.worker.dispatch_server = {"command": "/bin/node", "args": ["/h/dispatch.cjs"], "env": {}}
        with mock.patch.object(remote.os, "name", "posix"), mock.patch.object(remote.subprocess, "Popen", return_value=child) as launch, \
                mock.patch.object(remote, "end_tree") as end:
            child.communicate.side_effect = timeout()
            with self.assertRaises(subprocess.TimeoutExpired): remote.login_tools({})
            child.communicate.side_effect = timeout()
            self.assertEqual(remote.network_probe({})["reason"], "timeout")
            child.communicate.side_effect = timeout()
            self.assertEqual(self.worker.dispatch_stop(str(uuid.uuid4()), self.root), {"status": "unknown"})
        self.assertEqual([call[1]["start_new_session"] for call in launch.call_args_list], [True] * 3)
        self.assertEqual(end.call_args_list, [mock.call(4500)] * 3)

    def test_an_upload_that_cannot_be_installed_leaves_nothing_and_open_uploads_are_bounded(self):
        self.worker.initialize({"path": self.root, "token": "t", "projectId": "p"})
        transfer = self.worker.start_upload("", "a.txt", 3)["id"]
        self.worker.upload_chunk(transfer, 0, base64.b64encode(b"abc").decode())
        with mock.patch.object(remote.os, "link", side_effect=FileExistsError("taken")), self.assertRaises(FileExistsError):
            self.worker.finish_upload(transfer)
        self.assertEqual((self.worker.uploads, os.listdir(self.root)), ({}, []))
        with mock.patch.object(remote, "UPLOAD_LIMIT", 2):
            first = self.worker.start_upload("", "b.txt", 1)["id"]
            self.worker.start_upload("", "c.txt", 1)
            with self.assertRaisesRegex(ValueError, "上传过多"): self.worker.start_upload("", "d.txt", 1)
            self.worker.uploads[first]["touched"] -= remote.UPLOAD_IDLE_SECONDS + 1
            self.worker.start_upload("", "e.txt", 1)
        self.assertNotIn(first, self.worker.uploads)
        self.assertEqual(len(self.worker.uploads), 2)
        for identity in list(self.worker.uploads): self.worker.cancel_upload(identity)
        self.assertEqual(os.listdir(self.root), [])


class RemoteWorkerPython36Test(unittest.TestCase):
    @unittest.skipIf(sys.version_info < (3, 8), "the samples are newer syntax; an older Python cannot parse them")
    def test_the_checker_finds_each_newer_form_and_ignores_strings_comments_and_feature_detection(self):
        newer = {"subprocess.run(['x'], text=True)": "run(text=)", "subprocess.run(['x'], capture_output=True)": "run(capture_output=)",
            "shutil.copytree('a', 'b', dirs_exist_ok=True)": "copytree(dirs_exist_ok=)", "path.unlink(missing_ok=True)": "unlink(missing_ok=)",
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
        # The shell's prompt helper runs on the same remote Python.
        for name, text in (("remote-worker.py", source), ("NOTIFY_SOURCE", remote.NOTIFY_SOURCE)):
            self.assertEqual(newer_python(text), [], name + " uses Python 3.7+ forms; the remote may run Python 3.6")


if __name__ == "__main__": unittest.main()
