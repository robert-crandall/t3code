import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const SCRIPT_PATH = NodePath.join(
  NodePath.dirname(NodeURL.fileURLToPath(import.meta.url)),
  "swap-mac-app.sh",
);
const REAL_SQLITE3 = NodeChildProcess.execFileSync("which", ["sqlite3"], {
  encoding: "utf8",
}).trim();

function createSqliteDb(dbPath) {
  NodeChildProcess.execFileSync(REAL_SQLITE3, [
    dbPath,
    `
      CREATE TABLE orchestration_v2_projection_runs (
        run_id TEXT PRIMARY KEY,
        thread_id TEXT,
        ordinal INTEGER NOT NULL DEFAULT 1,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL DEFAULT '{}'
      );
      CREATE TABLE orchestration_v2_projection_subagents (
        subagent_id TEXT PRIMARY KEY,
        thread_id TEXT,
        status TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_threads (
        thread_id TEXT PRIMARY KEY,
        active_provider_thread_id TEXT,
        archived_at TEXT,
        deleted_at TEXT
      );
      CREATE TABLE orchestration_v2_projection_provider_threads (
        provider_thread_id TEXT PRIMARY KEY,
        thread_id TEXT,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE orchestration_v2_projection_turn_items (
        turn_item_id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        run_id TEXT,
        type TEXT NOT NULL,
        status TEXT NOT NULL,
        payload_json TEXT NOT NULL
      );
      CREATE TABLE workflow_runs (run_id TEXT PRIMARY KEY, status TEXT NOT NULL);
      CREATE TABLE workflow_steps (run_id TEXT NOT NULL, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'agent', status TEXT NOT NULL, PRIMARY KEY (run_id, name));
      CREATE TABLE scheduled_tasks (task_id TEXT PRIMARY KEY, last_run_status TEXT NOT NULL);
    `,
  ]);
}

function sqlExec(dbPath, sql) {
  NodeChildProcess.execFileSync(REAL_SQLITE3, [dbPath, sql]);
}

function writeExecutable(filePath, content) {
  NodeFS.writeFileSync(filePath, content, { mode: 0o755 });
  NodeFS.chmodSync(filePath, 0o755);
}

function createHarness(t) {
  const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "swap-mac-app-test-"));
  const appsDir = NodePath.join(root, "Applications");
  const targetApp = NodePath.join(appsDir, "T3 Code (Beta).app");
  const stateDir = NodePath.join(root, "state");
  const stagedApp = NodePath.join(stateDir, "staged", "T3 Code (Beta).app");
  const stubBin = NodePath.join(root, "bin");
  const t3Home = NodePath.join(root, "t3home");
  const stateDb = NodePath.join(t3Home, "userdata", "statev2.sqlite");
  const openLog = NodePath.join(stateDir, "open.log");
  const launchctlLog = NodePath.join(stateDir, "launchctl.log");
  const swapLog = NodePath.join(stateDir, "swap-mac-app.log");

  NodeFS.mkdirSync(NodePath.join(targetApp, "Contents", "MacOS"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(stagedApp, "Contents", "MacOS"), { recursive: true });
  NodeFS.mkdirSync(NodePath.join(t3Home, "userdata"), { recursive: true });
  NodeFS.mkdirSync(stubBin, { recursive: true });

  NodeFS.writeFileSync(NodePath.join(targetApp, "version.txt"), "old-version\n");
  NodeFS.writeFileSync(NodePath.join(stagedApp, "version.txt"), "new-version\n");
  NodeFS.writeFileSync(NodePath.join(stateDir, "staged-version"), "0.1.12-copilot.20261130.9\n");
  createSqliteDb(stateDb);

  writeExecutable(
    NodePath.join(stubBin, "ditto"),
    `#!/bin/sh
set -eu
if [ -n "\${FAKE_DITTO_HOOK:-}" ] && [ -x "\${FAKE_DITTO_HOOK}" ]; then
  "\${FAKE_DITTO_HOOK}"
fi
mkdir -p "$(dirname "$2")"
cp -R "$1" "$2"
`,
  );
  writeExecutable(NodePath.join(stubBin, "xattr"), "#!/bin/sh\nexit 0\n");
  writeExecutable(
    NodePath.join(stubBin, "codesign"),
    `#!/bin/sh
set -eu
if [ -n "\${FAKE_CODESIGN_HOOK:-}" ] && [ -x "\${FAKE_CODESIGN_HOOK}" ]; then
  "\${FAKE_CODESIGN_HOOK}"
fi
if [ "\${FAKE_CODESIGN_FAIL:-0}" = "1" ]; then
  echo "invalid signature" >&2
  exit 1
fi
exit 0
`,
  );
  writeExecutable(
    NodePath.join(stubBin, "sqlite3"),
    `#!/bin/sh
set -eu
"${REAL_SQLITE3}" "$@"
rc=$?
if [ -n "\${FAKE_SQLITE_AFTER_HOOK:-}" ] && [ -x "\${FAKE_SQLITE_AFTER_HOOK}" ]; then
  "\${FAKE_SQLITE_AFTER_HOOK}"
fi
exit "$rc"
`,
  );
  writeExecutable(
    NodePath.join(stubBin, "open"),
    `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "${openLog}"
if [ "\${FAKE_OPEN_FAIL_ALL:-0}" = "1" ]; then
  echo "open failed" >&2
  exit 1
fi
if [ "\${FAKE_OPEN_FAIL_ONCE:-0}" = "1" ] && [ ! -f "${stateDir}/open-failed-once" ]; then
  : > "${stateDir}/open-failed-once"
  echo "open failed" >&2
  exit 1
fi
`,
  );
  writeExecutable(
    NodePath.join(stubBin, "launchctl"),
    `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "${launchctlLog}"
`,
  );

  const children = [];

  async function spawnFakeApp({ sigtermDelayMs = 0 } = {}) {
    const mainBin = NodePath.join(targetApp, "Contents", "MacOS", "T3 Code (Beta)");
    const mainMarker = NodePath.join(root, "main-sigterm.txt");
    const childMarker = NodePath.join(root, "child-sigterm.txt");
    const mainScript = NodePath.join(root, "fake-main.mjs");
    const childScript = NodePath.join(root, "fake-child.mjs");

    NodeFS.writeFileSync(
      childScript,
      `
import * as NodeFS from "node:fs";
process.on("SIGTERM", () => {
  NodeFS.writeFileSync(${JSON.stringify(childMarker)}, "sigterm\\n");
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
    );
    NodeFS.writeFileSync(
      mainScript,
      `
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
    const child = NodeChildProcess.spawn("/bin/bash", ["-c", 'exec -a "$0" "$1" "$2" --type=utility /app.asar/apps/server/dist/bin.mjs', ${JSON.stringify(mainBin)}, process.execPath, ${JSON.stringify(childScript)}], { stdio: "ignore" });
process.stdout.write(String(child.pid) + "\\n");
process.on("SIGTERM", () => {
  NodeFS.writeFileSync(${JSON.stringify(mainMarker)}, "sigterm\\n");
  setTimeout(() => {
    child.kill("SIGKILL");
    process.exit(0);
  }, ${Number(sigtermDelayMs)});
});
setInterval(() => {}, 1000);
`,
    );

    const proc = NodeChildProcess.spawn(
      "/bin/bash",
      ["-c", 'exec -a "$0" "$1" "$2"', mainBin, process.execPath, mainScript],
      { stdio: ["ignore", "pipe", "ignore"] },
    );

    const childPid = await new Promise((resolve, reject) => {
      let buf = "";
      proc.stdout.on("data", (chunk) => {
        buf += chunk.toString();
        const nl = buf.indexOf("\n");
        if (nl !== -1) {
          resolve(Number(buf.slice(0, nl).trim()));
        }
      });
      proc.once("exit", (code) => reject(new Error(`Fake app exited early (${code})`)));
    });

    const stop = async () => {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
      try {
        proc.kill("SIGKILL");
      } catch {}
      if (proc.exitCode === null) {
        await new Promise((r) => proc.once("exit", r));
      }
    };
    children.push({ proc, childPid });
    return { proc, childPid, mainMarker, childMarker, stop };
  }

  function runSwap(args, extraEnv = {}) {
    return new Promise((resolve) => {
      const env = {
        ...process.env,
        PATH: `${stubBin}:${process.env.PATH}`,
        T3CODE_HOME: t3Home,
        T3CODE_MAC_STATE_DIR: stateDir,
        T3CODE_MAC_STATE_DB: stateDb,
        T3CODE_MAC_TARGET_APP: targetApp,
        T3CODE_MAC_SWAP_LOG: swapLog,
        T3CODE_MAC_SWAP_SUPERVISED: "1",
        T3CODE_MAC_RESTART_GRACE_SECONDS: "0",
        T3CODE_MAC_IDLE_POLL_SECONDS: "1",
        T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "5",
        T3CODE_MAC_QUIT_TIMEOUT_SECONDS: "5",
        T3CODE_MAC_EXIT_SETTLE_SECONDS: "0",
        T3CODE_MAC_RESTORE_DB_FROM: "",
        T3CODE_MAC_SKIP_RETAIN_PREVIOUS: "0",
        ...extraEnv,
      };
      const child = NodeChildProcess.spawn("/bin/bash", [SCRIPT_PATH, ...args], {
        env,
        stdio: ["ignore", "pipe", "pipe"],
      });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        stdout += d.toString();
      });
      child.stderr.on("data", (d) => {
        stderr += d.toString();
      });
      child.on("close", (code) => resolve({ code, stdout, stderr }));
    });
  }

  t.after(() => {
    for (const { proc, childPid } of children) {
      try {
        process.kill(childPid, "SIGKILL");
      } catch {}
      try {
        proc.kill("SIGKILL");
      } catch {}
    }
    NodeFS.rmSync(root, { recursive: true, force: true });
  });

  return {
    root,
    t3Home,
    targetApp,
    stateDir,
    stagedApp,
    stateDb,
    openLog,
    launchctlLog,
    swapLog,
    spawnFakeApp,
    runSwap,
  };
}

NodeTest.test(
  "waits for active run and scheduled task to finish, sends SIGTERM to main PID, swaps, and relaunches",
  async (t) => {
    const h = createHarness(t);
    sqlExec(
      h.stateDb,
      `
        INSERT INTO orchestration_v2_projection_runs (run_id, status) VALUES ('r1', 'running');
        INSERT INTO scheduled_tasks (task_id, last_run_status) VALUES ('t1', 'running');
      `,
    );
    const app = await h.spawnFakeApp();
    const pollFlag = NodePath.join(h.root, "polled-once");
    const afterPollHook = NodePath.join(h.root, "after-poll.sh");
    writeExecutable(
      afterPollHook,
      `#!/bin/sh
set -eu
if [ ! -f "${pollFlag}" ]; then
  : > "${pollFlag}"
  if ! kill -0 ${app.proc.pid} 2>/dev/null; then
    echo "app died while busy" >&2
    exit 1
  fi
  "${REAL_SQLITE3}" "${h.stateDb}" "
    UPDATE orchestration_v2_projection_runs SET status = 'completed' WHERE run_id = 'r1';
    UPDATE scheduled_tasks SET last_run_status = 'succeeded' WHERE task_id = 't1';
  "
fi
`,
    );

    const result = await h.runSwap(["--restart-when-idle"], {
      FAKE_SQLITE_AFTER_HOOK: afterPollHook,
      T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "10",
    });
    NodeAssert.equal(result.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.equal(NodeFS.existsSync(pollFlag), true, "should have polled DB at least once");
    NodeAssert.equal(
      NodeFS.existsSync(app.mainMarker),
      true,
      "main process should receive SIGTERM",
    );
    NodeAssert.equal(
      NodeFS.existsSync(app.childMarker),
      false,
      "subprocess must not receive SIGTERM directly",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "new-version\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.stateDir, "installed-mac-version"), "utf8"),
      "0.1.12-copilot.20261130.9\n",
    );
    NodeAssert.equal(NodeFS.existsSync(h.stagedApp), false);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(h.stateDir, "staged-version")), false);
    NodeAssert.equal(
      NodeFS.readFileSync(h.openLog, "utf8").trim(),
      `-g --env T3CODE_HOME=${h.t3Home} -a ${h.targetApp}`,
    );
  },
);

NodeTest.test(
  "waiting and queueHeld runs do not block restart, while active subagents do",
  async (t) => {
    const h = createHarness(t);
    sqlExec(
      h.stateDb,
      `
      INSERT INTO orchestration_v2_projection_runs (run_id, status, payload_json)
        VALUES ('r-wait', 'waiting', '{}'),
               ('r-held', 'queued', '{"queueHeld":true}');
      INSERT INTO orchestration_v2_projection_subagents (subagent_id, status) VALUES ('s1', 'waiting');
    `,
    );
    const app = await h.spawnFakeApp();

    const busyResult = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "2",
    });
    NodeAssert.equal(busyResult.code, 2, "waiting subagent must prevent restart");
    NodeAssert.equal(app.proc.exitCode, null, "app must remain alive on idle timeout");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "old-version\n",
    );
    NodeAssert.equal(NodeFS.existsSync(h.openLog), false);

    sqlExec(
      h.stateDb,
      "UPDATE orchestration_v2_projection_subagents SET status = 'completed' WHERE subagent_id = 's1';",
    );

    const idleResult = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "5",
    });
    NodeAssert.equal(idleResult.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "new-version\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(h.openLog, "utf8").trim(),
      `-g --env T3CODE_HOME=${h.t3Home} -a ${h.targetApp}`,
    );
  },
);

NodeTest.test(
  "aborts without quitting running app if staged codesign verification fails",
  async (t) => {
    const h = createHarness(t);
    const app = await h.spawnFakeApp();

    const result = await h.runSwap(["--restart-when-idle"], {
      FAKE_CODESIGN_FAIL: "1",
    });

    NodeAssert.notEqual(result.code, 0);
    NodeAssert.equal(
      app.proc.exitCode,
      null,
      "running app must not be terminated on invalid staged bundle",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "old-version\n",
    );
    NodeAssert.equal(NodeFS.existsSync(h.openLog), false);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(h.root, "Applications", ".T3 Code (Beta).app.next")),
      false,
    );
    NodeAssert.match(
      NodeFS.readFileSync(h.swapLog, "utf8"),
      /invalid signature/,
      "stderr diagnostics must remain intact after stage-lock releases",
    );
  },
);

NodeTest.test("aborts quit if new activity starts during verification", async (t) => {
  const h = createHarness(t);
  const app = await h.spawnFakeApp();
  const hook = NodePath.join(h.root, "codesign-hook.sh");
  writeExecutable(
    hook,
    `#!/bin/sh
"${REAL_SQLITE3}" "${h.stateDb}" "INSERT OR REPLACE INTO orchestration_v2_projection_runs (run_id, status) VALUES ('r-late', 'running');"
`,
  );

  const result = await h.runSwap(["--restart-when-idle"], {
    FAKE_CODESIGN_HOOK: hook,
    T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "2",
  });

  NodeAssert.equal(result.code, 2, NodeFS.readFileSync(h.swapLog, "utf8"));
  NodeAssert.equal(
    app.proc.exitCode,
    null,
    "app must not be terminated when work resumes during verification",
  );
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
    "old-version\n",
  );
  NodeAssert.equal(NodeFS.existsSync(h.openLog), false);
});

NodeTest.test(
  "active workflow steps and awaited background tasks block restart; unawaited commands do not",
  async (t) => {
    const h = createHarness(t);
    sqlExec(
      h.stateDb,
      `
          INSERT INTO workflow_runs (run_id, status) VALUES ('wf1', 'waiting');
          INSERT INTO workflow_steps (run_id, name, kind, status)
            VALUES ('wf1', 'sleep-step', 'sleep', 'running'),
                   ('wf1', 'sibling-step', 'agent', 'running');
        `,
    );
    const app = await h.spawnFakeApp();

    const stepBusy = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "2",
    });
    NodeAssert.equal(stepBusy.code, 2, "running executing workflow_step must block restart");
    NodeAssert.equal(app.proc.exitCode, null);

    sqlExec(
      h.stateDb,
      `
          UPDATE workflow_steps SET status = 'completed' WHERE run_id = 'wf1' AND name = 'sibling-step';
          INSERT INTO orchestration_v2_projection_threads (thread_id, active_provider_thread_id) VALUES ('th1', 'pt1');
          INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status, payload_json)
            VALUES ('r-settled', 'th1', 1, 'completed', '{}'),
                   ('r-held-followup', 'th1', 2, 'queued', '{"queueHeld":true}');
          INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, payload_json)
            VALUES ('pt1', 'th1', '{"pendingBackgroundTasks":[{"taskId":"bg1","kind":"command","awaited":true}]}');
        `,
    );

    const bgBusy = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "2",
    });
    NodeAssert.equal(bgBusy.code, 2, "awaited pendingBackgroundTask must block restart");
    NodeAssert.equal(app.proc.exitCode, null);

    sqlExec(
      h.stateDb,
      `
        UPDATE orchestration_v2_projection_provider_threads
        SET payload_json = '{"pendingBackgroundTasks":[{"taskId":"dev-server","kind":"command"}]}'
        WHERE provider_thread_id = 'pt1';
        INSERT INTO orchestration_v2_projection_turn_items (turn_item_id, thread_id, run_id, type, status, payload_json)
          VALUES ('ti1', 'th1', 'r-settled', 'dynamic_tool', 'running', '{"input":{}}');
      `,
    );

    const turnItemBusy = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "2",
    });
    NodeAssert.equal(
      turnItemBusy.code,
      2,
      "running non-persistent dynamic_tool turn item must block restart",
    );
    NodeAssert.equal(app.proc.exitCode, null);

    sqlExec(
      h.stateDb,
      `
        UPDATE orchestration_v2_projection_turn_items
        SET payload_json = '{"input":{"persistent":true}}'
        WHERE turn_item_id = 'ti1';
        INSERT INTO orchestration_v2_projection_threads (thread_id, active_provider_thread_id) VALUES ('th-rb', 'pt-rb');
        INSERT INTO orchestration_v2_projection_runs (run_id, thread_id, ordinal, status)
          VALUES ('r-rb-1', 'th-rb', 1, 'completed'),
                 ('r-rb-2', 'th-rb', 2, 'rolled_back');
        INSERT INTO orchestration_v2_projection_provider_threads (provider_thread_id, thread_id, payload_json)
          VALUES ('pt-rb', 'th-rb', '{"pendingBackgroundTasks":[{"taskId":"rb-task","kind":"subagent","awaited":true}]}');
      `,
    );

    const idleResult = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "5",
    });
    NodeAssert.equal(idleResult.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "new-version\n",
    );
  },
);

NodeTest.test(
  "restores previous app and relaunches it if opening the new bundle fails",
  async (t) => {
    const h = createHarness(t);
    await h.spawnFakeApp();

    const result = await h.runSwap(["--restart-when-idle"], {
      FAKE_OPEN_FAIL_ONCE: "1",
    });

    NodeAssert.equal(result.code, 1);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "old-version\n",
      "previous app should be restored when relaunch fails",
    );
    NodeAssert.equal(
      NodeFS.existsSync(h.stagedApp),
      true,
      "staged app must stay intact when relaunch fails",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(h.stateDir, "installed-mac-version")),
      false,
      "installed-mac-version must not record the failed build",
    );
    const opens = NodeFS.readFileSync(h.openLog, "utf8").trim().split("\n");
    NodeAssert.equal(
      opens.length,
      2,
      "should attempt launch on new app and rollback launch on old app",
    );
  },
);

NodeTest.test(
  "unsupervised --restart-when-idle bootstraps a valid launchd job, escapes XML, and respects flock",
  async (t) => {
    const h = createHarness(t);
    const app = await h.spawnFakeApp();
    const label = "com.robert-crandall.test-swap-mac-app";
    const plistPath = NodePath.join(h.stateDir, `${label}.plist`);

    const relStaged = NodePath.relative(process.cwd(), h.stagedApp);
    const relT3Home = NodePath.relative(process.cwd(), h.t3Home);
    const launchResult = await h.runSwap([relStaged, "0.1.12&<test>", "--restart-when-idle"], {
      T3CODE_HOME: relT3Home,
      T3CODE_MAC_SWAP_SUPERVISED: "0",
      T3CODE_MAC_LAUNCHD_LABEL: label,
    });
    NodeAssert.equal(launchResult.code, 0, launchResult.stderr);
    NodeAssert.equal(NodeFS.existsSync(plistPath), true, "launchd plist should be written");
    NodeChildProcess.execFileSync("plutil", ["-lint", plistPath]);
    const plistContent = NodeFS.readFileSync(plistPath, "utf8");
    NodeAssert.match(
      plistContent,
      new RegExp(`<string>${h.stagedApp.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</string>`),
      "launchd plist must record absolute staged app path",
    );
    NodeAssert.match(
      plistContent,
      new RegExp(
        `<key>T3CODE_HOME</key>\\s*<string>${h.t3Home.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</string>`,
      ),
      "launchd plist must record absolute T3CODE_HOME",
    );
    NodeAssert.match(plistContent, /<string>0\.1\.12&amp;&lt;test&gt;<\/string>/);
    const launchLog = NodeFS.readFileSync(h.launchctlLog, "utf8");
    NodeAssert.match(launchLog, new RegExp(`bootout gui/\\d+/${label}`));
    NodeAssert.match(
      launchLog,
      new RegExp(`bootstrap gui/\\d+ ${plistPath.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`),
    );
    NodeAssert.equal(app.proc.exitCode, null, "parent invocation must not kill app itself");

    const lockHolder = NodeChildProcess.spawn(
      "/usr/bin/perl",
      [
        "-MFcntl=:flock",
        "-e",
        'open(my $fh, ">>", $ARGV[0]) or die; flock($fh, LOCK_EX) or die; print "locked\\n"; $|=1; sleep 30;',
        NodePath.join(h.stateDir, "swap.flock"),
      ],
      { stdio: ["ignore", "pipe", "ignore"] },
    );
    t.after(() => {
      try {
        lockHolder.kill("SIGKILL");
      } catch {}
    });
    await new Promise((resolve) => lockHolder.stdout.once("data", resolve));
    const blocked = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_SWAP_SUPERVISED: "0",
      T3CODE_MAC_LAUNCHD_LABEL: label,
    });
    NodeAssert.equal(blocked.code, 0);
    NodeAssert.match(blocked.stdout, /Another swapper is already waiting\/running/);
    NodeAssert.equal(
      NodeFS.readFileSync(h.launchctlLog, "utf8"),
      launchLog,
      "must not invoke launchctl bootout while another swapper holds flock",
    );

    const busyImmediate = await h.runSwap([h.stagedApp, "0.1.12-copilot.20261130.9"]);
    NodeAssert.equal(busyImmediate.code, 2, "immediate mode still reports 2 while app runs");

    lockHolder.kill("SIGKILL");
    await new Promise((r) => lockHolder.once("exit", r));
    await app.stop();

    const directSwap = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_SWAP_SUPERVISED: "0",
    });
    NodeAssert.equal(directSwap.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "new-version\n",
    );
    NodeAssert.equal(
      NodeFS.existsSync(h.openLog),
      false,
      "should not launch app when it was not running",
    );
  },
);

NodeTest.test(
  "serializes staging copy with stage.flock and preserves newer build staged during codesign",
  async (t) => {
    const h = createHarness(t);
    await h.spawnFakeApp();
    const stageLock = NodePath.join(h.stateDir, "stage.flock");
    const dittoMarker = NodePath.join(h.root, "ditto-lock-held.txt");
    const dittoHook = NodePath.join(h.root, "ditto-hook.sh");
    const codesignHook = NodePath.join(h.root, "codesign-stage-v2.sh");

    writeExecutable(
      dittoHook,
      `#!/bin/sh
set -eu
if /usr/bin/perl -MFcntl=:flock -e 'open(my $fh, ">>", $ARGV[0]) or exit 2; flock($fh, LOCK_EX | LOCK_NB) or exit 1;' "${stageLock}"; then
  echo "stage.flock was NOT held during ditto" >&2
  exit 1
fi
: > "${dittoMarker}"
`,
    );

    writeExecutable(
      codesignHook,
      `#!/bin/sh
set -eu
/usr/bin/perl -MFcntl=:flock -e 'open(my $fh, ">>", $ARGV[0]) or exit 2; flock($fh, LOCK_EX | LOCK_NB) or exit 1;' "${stageLock}"
printf 'v2-version\\n' > "${NodePath.join(h.stagedApp, "version.txt")}"
printf '0.1.12-copilot.20261130.10\\n' > "${NodePath.join(h.stateDir, "staged-version")}"
`,
    );

    const result = await h.runSwap(["--restart-when-idle"], {
      FAKE_DITTO_HOOK: dittoHook,
      FAKE_CODESIGN_HOOK: codesignHook,
    });
    NodeAssert.equal(result.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.equal(
      NodeFS.existsSync(dittoMarker),
      true,
      "ditto hook must run while stage.flock is held",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "new-version\n",
      "installed bundle should be v1",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.stateDir, "installed-mac-version"), "utf8"),
      "0.1.12-copilot.20261130.9\n",
      "installed-mac-version must match the v1 bundle that was installed",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.stagedApp, "version.txt"), "utf8"),
      "v2-version\n",
      "v2 bundle staged after ditto must remain intact",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.stateDir, "staged-version"), "utf8"),
      "0.1.12-copilot.20261130.10\n",
      "v2 staged-version must remain intact",
    );
  },
);

NodeTest.test(
  "waits for delayed shutdown past quit timeout and relaunches unchanged app",
  async (t) => {
    const h = createHarness(t);
    await h.spawnFakeApp({ sigtermDelayMs: 2200 });

    const result = await h.runSwap(["--restart-when-idle"], {
      T3CODE_MAC_QUIT_TIMEOUT_SECONDS: "1",
    });

    NodeAssert.equal(result.code, 2, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
      "old-version\n",
      "target app must remain unchanged after abandoning swap on quit timeout",
    );
    NodeAssert.equal(
      NodeFS.existsSync(h.stagedApp),
      true,
      "staged app must remain intact when swap is abandoned",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(h.stateDir, "installed-mac-version")),
      false,
      "installed-mac-version must not be written when swap is abandoned",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(h.root, "Applications", ".T3 Code (Beta).app.next")),
      false,
      "temporary .next bundle must be removed when abandoning swap",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(h.openLog, "utf8").trim(),
      `-g --env T3CODE_HOME=${h.t3Home} -a ${h.targetApp}`,
      "worker must wait for delayed shutdown and relaunch the unchanged app",
    );
  },
);

NodeTest.test(
  "publishes update markers before SIGTERM and removes both when relaunch fails completely",
  async (t) => {
    const h = createHarness(t);
    const runtimeDir = NodePath.join(h.t3Home, "runtime");
    const restartMarker = NodePath.join(runtimeDir, "desktop-update-restart");
    const inProgressMarker = NodePath.join(runtimeDir, "desktop-update-in-progress");

    const mainBin = NodePath.join(h.targetApp, "Contents", "MacOS", "T3 Code (Beta)");
    const snapshotFile = NodePath.join(h.root, "markers-at-sigterm.json");
    const probeScript = NodePath.join(h.root, "marker-probe.mjs");
    NodeFS.writeFileSync(
      probeScript,
      `
import * as NodeFS from "node:fs";
process.stdout.write("ready\\n");
process.on("SIGTERM", () => {
  const payload = {
    restartExists: NodeFS.existsSync(${JSON.stringify(restartMarker)}),
    inProgressRaw: NodeFS.existsSync(${JSON.stringify(inProgressMarker)})
      ? NodeFS.readFileSync(${JSON.stringify(inProgressMarker)}, "utf8")
      : null,
  };
  NodeFS.writeFileSync(${JSON.stringify(snapshotFile)}, JSON.stringify(payload));
  process.exit(0);
});
setInterval(() => {}, 1000);
`,
    );

    const spawnProbe = async () => {
      const proc = NodeChildProcess.spawn(
        "/bin/bash",
        ["-c", 'exec -a "$0" "$1" "$2"', mainBin, process.execPath, probeScript],
        { stdio: ["ignore", "pipe", "ignore"] },
      );
      t.after(() => {
        try {
          proc.kill("SIGKILL");
        } catch {}
      });
      await new Promise((resolve, reject) => {
        proc.stdout.once("data", resolve);
        proc.once("exit", (code) => reject(new Error(`probe exited early (${code})`)));
      });
      return proc;
    };

    await spawnProbe();
    const okResult = await h.runSwap(["--restart-when-idle"]);
    NodeAssert.equal(okResult.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    const atSigterm = JSON.parse(NodeFS.readFileSync(snapshotFile, "utf8"));
    NodeAssert.equal(atSigterm.restartExists, true, "restart marker must exist before SIGTERM");
    const parsedMarker = JSON.parse(atSigterm.inProgressRaw);
    NodeAssert.equal(parsedMarker.expiresAt - parsedMarker.startedAt, 60000);
    NodeAssert.equal(
      NodeFS.existsSync(restartMarker),
      false,
      "unconsumed restart marker must be cleared after relaunch",
    );
    NodeAssert.equal(
      NodeFS.existsSync(inProgressMarker),
      true,
      "in-progress marker must remain for the relaunched desktop backend to release",
    );

    NodeFS.mkdirSync(NodePath.join(h.stagedApp, "Contents", "MacOS"), { recursive: true });
    NodeFS.writeFileSync(NodePath.join(h.stagedApp, "version.txt"), "v3-version\n");
    NodeFS.writeFileSync(
      NodePath.join(h.stateDir, "staged-version"),
      "0.1.12-copilot.20261130.11\n",
    );
    await spawnProbe();
    const failResult = await h.runSwap(["--restart-when-idle"], {
      FAKE_OPEN_FAIL_ALL: "1",
    });
    NodeAssert.equal(failResult.code, 1);
    NodeAssert.equal(NodeFS.existsSync(restartMarker), false);
    NodeAssert.equal(
      NodeFS.existsSync(inProgressMarker),
      false,
      "in-progress marker must be removed when both relaunch and rollback relaunch fail",
    );
  },
);

NodeTest.test("defers restart while an independent bundled CLI process is running", async (t) => {
  const h = createHarness(t);
  const app = await h.spawnFakeApp();
  const mainBin = NodePath.join(h.targetApp, "Contents", "MacOS", "T3 Code (Beta)");
  const cliScript = NodePath.join(h.root, "fake-cli.mjs");
  NodeFS.writeFileSync(
    cliScript,
    "process.stdout.write('ready\\n'); setInterval(() => {}, 1000);\n",
  );
  const cliProc = NodeChildProcess.spawn(
    "/bin/bash",
    [
      "-c",
      'exec -a "$0" "$1" "$2" /Contents/Resources/app.asar/apps/server/dist/bin.mjs serve',
      mainBin,
      process.execPath,
      cliScript,
    ],
    { stdio: ["ignore", "pipe", "ignore"] },
  );
  t.after(() => {
    try {
      cliProc.kill("SIGKILL");
    } catch {}
  });
  await new Promise((resolve) => cliProc.stdout.once("data", resolve));

  const deferred = await h.runSwap(["--restart-when-idle"], {
    T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "2",
  });
  NodeAssert.equal(deferred.code, 2, "independent bundled CLI must defer restart");
  NodeAssert.equal(app.proc.exitCode, null, "desktop must not be stopped while bundled CLI runs");
  NodeAssert.equal(cliProc.exitCode, null, "independent bundled CLI must not be killed");
  NodeAssert.equal(NodeFS.existsSync(h.openLog), false);

  cliProc.kill("SIGKILL");
  await new Promise((r) => cliProc.once("exit", r));

  const okResult = await h.runSwap(["--restart-when-idle"], {
    T3CODE_MAC_IDLE_TIMEOUT_SECONDS: "5",
  });
  NodeAssert.equal(okResult.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(h.targetApp, "version.txt"), "utf8"),
    "new-version\n",
  );
});

NodeTest.test(
  "retains previous bundle, metadata, and DB snapshot (without -shm) on swap and scrubs relaunch env",
  async (t) => {
    const h = createHarness(t);
    NodeFS.writeFileSync(
      NodePath.join(h.stateDir, "installed-mac-version"),
      "0.1.12-copilot.20261129.1\n",
    );
    NodeFS.writeFileSync(`${h.stateDb}-wal`, "wal-bytes");
    NodeFS.writeFileSync(`${h.stateDb}-shm`, "shm-bytes");
    const envCapture = NodePath.join(h.stateDir, "relaunch-env.txt");
    writeExecutable(
      NodePath.join(h.root, "bin", "open"),
      `#!/bin/sh
set -eu
printf '%s\n' "$*" >> "${h.openLog}"
env | grep '^T3CODE_MAC_' > "${envCapture}" || true
`,
    );

    // Ensure cleanup_stale_state_dirs preserves an active .smoke.<live-pid>-<rand> dir
    // while removing a dead-PID smoke dir.
    const liveSmokeDir = NodePath.join(h.stateDir, `.smoke.${process.pid}-abc123`);
    const deadSmokeDir = NodePath.join(h.stateDir, ".smoke.999999-dead");
    NodeFS.mkdirSync(liveSmokeDir, { recursive: true });
    NodeFS.mkdirSync(deadSmokeDir, { recursive: true });

    const app = await h.spawnFakeApp();
    const res = await h.runSwap(["--restart-when-idle"]);
    NodeAssert.equal(res.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.notEqual(app.proc.exitCode, null);
    NodeAssert.equal(
      NodeFS.existsSync(liveSmokeDir),
      true,
      "active .smoke.<live-pid>-<rand> dir must not be deleted during swap",
    );
    NodeAssert.equal(
      NodeFS.existsSync(deadSmokeDir),
      false,
      "stale dead-PID .smoke dir must be cleaned up",
    );

    const prevSlot = NodePath.join(h.stateDir, "previous");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(prevSlot, "T3 Code (Beta).app", "version.txt"), "utf8"),
      "old-version\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(prevSlot, "version"), "utf8").trim(),
      "0.1.12-copilot.20261129.1",
    );
    const meta = JSON.parse(NodeFS.readFileSync(NodePath.join(prevSlot, "metadata.json"), "utf8"));
    NodeAssert.equal(meta.previousVersion, "0.1.12-copilot.20261129.1");
    NodeAssert.equal(meta.replacedByVersion, "0.1.12-copilot.20261130.9");
    NodeAssert.equal(meta.hasDbSnapshot, true);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(prevSlot, "userdata", "statev2.sqlite")),
      true,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(prevSlot, "userdata", "statev2.sqlite-wal"), "utf8"),
      "wal-bytes",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(prevSlot, "userdata", "statev2.sqlite-shm")),
      false,
      "-shm must never be persisted in rollback snapshots",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(NodePath.dirname(h.targetApp), ".T3 Code (Beta).app.prev")),
      false,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(envCapture, "utf8").trim(),
      "",
      "relaunched app must not inherit T3CODE_MAC_* swapper env vars",
    );
  },
);

NodeTest.test("failed relaunch preserves existing previous rollback slot untouched", async (t) => {
  const h = createHarness(t);
  const prevSlot = NodePath.join(h.stateDir, "previous");
  NodeFS.mkdirSync(NodePath.join(prevSlot, "T3 Code (Beta).app"), { recursive: true });
  NodeFS.writeFileSync(NodePath.join(prevSlot, "version"), "0.1.11-copilot.20261128.1\n");
  NodeFS.writeFileSync(
    NodePath.join(prevSlot, "T3 Code (Beta).app", "version.txt"),
    "known-good-previous\n",
  );

  await h.spawnFakeApp();
  const res = await h.runSwap(["--restart-when-idle"], { FAKE_OPEN_FAIL_ONCE: "1" });
  NodeAssert.equal(res.code, 1);
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(prevSlot, "version"), "utf8").trim(),
    "0.1.11-copilot.20261128.1",
  );
  NodeAssert.equal(
    NodeFS.readFileSync(NodePath.join(prevSlot, "T3 Code (Beta).app", "version.txt"), "utf8"),
    "known-good-previous\n",
  );
});

NodeTest.test(
  "--force-quit ignores active work, restores DB snapshot cleanly, and preserves previous slot when requested",
  async (t) => {
    const h = createHarness(t);
    sqlExec(
      h.stateDb,
      "INSERT INTO orchestration_v2_projection_runs (run_id, status) VALUES ('stuck-run', 'running');",
    );
    NodeFS.writeFileSync(`${h.stateDb}-wal`, "stale-new-wal");
    NodeFS.writeFileSync(`${h.stateDb}-shm`, "stale-new-shm");

    const prevSlot = NodePath.join(h.stateDir, "previous");
    const snapDir = NodePath.join(prevSlot, "userdata");
    NodeFS.mkdirSync(snapDir, { recursive: true });
    createSqliteDb(NodePath.join(snapDir, "statev2.sqlite"));
    NodeFS.writeFileSync(NodePath.join(prevSlot, "version"), "0.1.12-copilot.20261129.1\n");

    const app = await h.spawnFakeApp();
    const res = await h.runSwap(["--force-quit"], {
      T3CODE_MAC_RESTORE_DB_FROM: snapDir,
      T3CODE_MAC_SKIP_RETAIN_PREVIOUS: "1",
    });
    NodeAssert.equal(res.code, 0, NodeFS.readFileSync(h.swapLog, "utf8"));
    NodeAssert.notEqual(app.proc.exitCode, null);

    const remainingRuns = NodeChildProcess.execFileSync(
      REAL_SQLITE3,
      [h.stateDb, "SELECT COUNT(*) FROM orchestration_v2_projection_runs;"],
      { encoding: "utf8" },
    ).trim();
    NodeAssert.equal(remainingRuns, "0", "restored DB snapshot must replace newer live DB");
    NodeAssert.equal(NodeFS.existsSync(`${h.stateDb}-wal`), false, "stale -wal must be removed");
    NodeAssert.equal(NodeFS.existsSync(`${h.stateDb}-shm`), false, "stale -shm must be removed");
    const preBackups = NodeFS.readdirSync(h.stateDir).filter((d) =>
      d.startsWith("pre-rollback-db."),
    );
    NodeAssert.equal(preBackups.length, 1, "live DB must be backed up before restore");
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(prevSlot, "version"), "utf8").trim(),
      "0.1.12-copilot.20261129.1",
      "previous slot must stay intact when T3CODE_MAC_SKIP_RETAIN_PREVIOUS=1",
    );
  },
);
