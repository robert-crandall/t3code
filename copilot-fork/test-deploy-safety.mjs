// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTest from "node:test";
import * as NodeURL from "node:url";

const FORK_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const ACTIVATE_LINUX = NodePath.join(FORK_DIR, "activate-linux-runtime.sh");
const SMOKE_MAC = NodePath.join(FORK_DIR, "smoke-mac-app.mjs");
const ROLLBACK_SCRIPT = NodePath.join(FORK_DIR, "rollback-t3code.sh");
const DEPLOY_ALL = NodePath.join(FORK_DIR, "deploy-all.sh");

function writeExecutable(filePath, content) {
  NodeFS.mkdirSync(NodePath.dirname(filePath), { recursive: true });
  NodeFS.writeFileSync(filePath, content, { mode: 0o755 });
  NodeFS.chmodSync(filePath, 0o755);
}

function createMigrationDb(dbPath, maxMigrationId, markerValue = "initial") {
  NodeFS.mkdirSync(NodePath.dirname(dbPath), { recursive: true });
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.exec(`
      CREATE TABLE IF NOT EXISTS effect_sql_migrations (
        migration_id INTEGER PRIMARY KEY,
        name TEXT NOT NULL
      );
      CREATE TABLE IF NOT EXISTS peer_environment_links (
        environment_id TEXT PRIMARY KEY
      );
      CREATE TABLE IF NOT EXISTS test_marker (
        id INTEGER PRIMARY KEY,
        val TEXT NOT NULL
      );
    `);
    db.exec("DELETE FROM effect_sql_migrations;");
    for (let i = 1; i <= maxMigrationId; i += 1) {
      db.prepare("INSERT INTO effect_sql_migrations (migration_id, name) VALUES (?, ?)").run(
        i,
        `M${i}`,
      );
    }
    db.exec("DELETE FROM test_marker;");
    db.prepare("INSERT INTO test_marker (id, val) VALUES (1, ?)").run(markerValue);
    db.prepare("INSERT OR IGNORE INTO peer_environment_links (environment_id) VALUES (?)").run(
      "peer-1",
    );
  } finally {
    db.close();
  }
}

function readDbMarker(dbPath) {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const row = db.prepare("SELECT val FROM test_marker WHERE id = 1").get();
    return row ? String(row.val) : null;
  } finally {
    db.close();
  }
}

function createFakeTarGz(archivePath, t3ScriptContent) {
  const stageDir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "fake-cli-pkg-"));
  try {
    const pkgDir = NodePath.join(stageDir, "pkg");
    NodeFS.mkdirSync(pkgDir, { recursive: true });
    writeExecutable(NodePath.join(pkgDir, "t3"), t3ScriptContent);
    NodeChildProcess.execFileSync("tar", ["-czf", archivePath, "-C", stageDir, "pkg"]);
  } finally {
    NodeFS.rmSync(stageDir, { recursive: true, force: true });
  }
}

function runCmd(cmd, args, env, cwd) {
  return NodeChildProcess.spawnSync(cmd, args, {
    env,
    cwd,
    encoding: "utf8",
  });
}

NodeTest.test(
  "activate-linux-runtime snapshots previous version + DB (without -shm), activates new archive, and auto-recovers with DB restore on failed restart",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "activate-linux-test-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));

    const t3Home = NodePath.join(root, "t3home");
    const stateDir = NodePath.join(root, "state");
    const binDir = NodePath.join(root, "bin");
    const stubBin = NodePath.join(root, "stub-bin");
    const serviceUnit = NodePath.join(root, "t3code.service");
    const stateDb = NodePath.join(t3Home, "userdata", "statev2.sqlite");

    NodeFS.mkdirSync(NodePath.join(t3Home, "runtime", "versions", "0.1.1-old"), {
      recursive: true,
    });
    NodeFS.mkdirSync(binDir, { recursive: true });
    NodeFS.mkdirSync(stubBin, { recursive: true });

    createMigrationDb(stateDb, 10, "old-db-state");
    NodeFS.writeFileSync(`${stateDb}-wal`, "old-wal-bytes");
    NodeFS.writeFileSync(`${stateDb}-shm`, "old-shm-bytes");

    const oldT3Bin = NodePath.join(t3Home, "runtime", "versions", "0.1.1-old", "t3");
    writeExecutable(
      oldT3Bin,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "t3 v0.1.1-old"; exit 0; fi
if [ "$1" = "__service-preflight" ]; then
  if [ "\${FAKE_OLD_PREFLIGHT_BLOCKED:-0}" = "1" ]; then
    echo '{"status":"blocked","version":"0.1.1-old","reason":"newer migrations found"}'
  else
    echo '{"status":"ready","version":"0.1.1-old","launcherProtocol":4}'
  fi
  exit 0
fi
exit 0
`,
    );
    NodeFS.writeFileSync(
      NodePath.join(t3Home, "runtime", "versions", "0.1.1-old", ".install-complete"),
      "0.1.1-old\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(t3Home, "runtime", "service-state.json"),
      '{"protocol":4,"activeVersion":"0.1.1-old"}\n',
    );
    NodeFS.writeFileSync(serviceUnit, `[Service]\nExecStart=${oldT3Bin} __service-launcher\n`);

    const systemctlLog = NodePath.join(root, "systemctl.log");
    const runtimeJson = NodePath.join(t3Home, "userdata", "server-runtime.json");
    writeExecutable(
      NodePath.join(stubBin, "systemctl"),
      `#!/bin/sh
echo "$*" >> "${systemctlLog}"
if [ "$2" = "stop" ]; then
  rm -f "${runtimeJson}"
fi
if [ "$2" = "restart" ] && [ "\${FAKE_SKIP_RUNTIME_READY:-0}" != "1" ]; then
  ver="$(node -e 'try{process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).activeVersion||"")}catch{}' "${NodePath.join(t3Home, "runtime", "service-state.json")}")"
  printf '{"version":1,"pid":%s,"serverVersion":"%s"}\n' "\${FAKE_LIVE_PID:-$$}" "$ver" > "${runtimeJson}"
fi
if [ "$2" = "is-active" ] && [ "\${FAKE_SYSTEMCTL_FAIL_ACTIVE:-0}" = "1" ]; then
  exit 3
fi
exit 0
`,
    );

    const newArchive = NodePath.join(root, "new.tar.gz");
    createFakeTarGz(
      newArchive,
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "t3 v0.1.2-new"; exit 0; fi
if [ "$1" = "__service-preflight" ]; then
  echo '{"status":"ready","version":"0.1.2-new","launcherProtocol":4}'
  exit 0
fi
exit 0
`,
    );

    const baseEnv = {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
      T3CODE_HOME: t3Home,
      T3CODE_LINUX_STATE_DIR: stateDir,
      T3CODE_LINUX_BIN_DIR: binDir,
      T3CODE_LINUX_SERVICE_UNIT: serviceUnit,
      T3CODE_LINUX_RESTART_SETTLE_SECONDS: "0",
      T3CODE_LINUX_READY_TIMEOUT_SECONDS: "1",
      FAKE_LIVE_PID: String(process.pid),
    };

    // 1. Successful forward activation.
    const fwd = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.2-new", "--archive", newArchive],
      baseEnv,
    );
    NodeAssert.equal(fwd.status, 0, fwd.stderr);
    const activeState = JSON.parse(
      NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
    );
    NodeAssert.equal(activeState.activeVersion, "0.1.2-new");
    NodeAssert.match(
      NodeFS.readFileSync(serviceUnit, "utf8"),
      /0\.1\.2-new\/t3 __service-launcher/,
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(stateDir, "previous", "ubuntu", "version"), "utf8").trim(),
      "0.1.1-old",
    );
    NodeAssert.equal(
      NodeFS.existsSync(
        NodePath.join(stateDir, "previous", "ubuntu", "userdata", "statev2.sqlite"),
      ),
      true,
    );
    NodeAssert.equal(
      NodeFS.existsSync(
        NodePath.join(stateDir, "previous", "ubuntu", "userdata", "statev2.sqlite-wal"),
      ),
      true,
    );
    NodeAssert.equal(
      NodeFS.existsSync(
        NodePath.join(stateDir, "previous", "ubuntu", "userdata", "statev2.sqlite-shm"),
      ),
      false,
      "-shm must not be snapshotted",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(stateDir, "previous", "ubuntu", "runtime", "t3")),
      true,
      "previous runtime payload must be preserved outside ~/.t3/runtime/versions",
    );

    // 2. Rollback refused when preflight is blocked without --restore-db (even after versions/<old> is pruned).
    NodeFS.rmSync(NodePath.join(t3Home, "runtime", "versions", "0.1.1-old"), {
      recursive: true,
      force: true,
    });
    const blockedRollback = runCmd("/bin/bash", [ACTIVATE_LINUX, "0.1.1-old", "--rollback"], {
      ...baseEnv,
      FAKE_OLD_PREFLIGHT_BLOCKED: "1",
    });
    NodeAssert.equal(blockedRollback.status, 1);
    NodeAssert.match(blockedRollback.stderr, /--restore-db/);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(t3Home, "runtime", "versions", "0.1.1-old")),
      false,
      "refused rollback must not mutate versions dir",
    );

    // 2b. Failed --rollback --restore-db restores the pre-rollback live DB and restarts 0.1.2-new.
    createMigrationDb(stateDb, 12, "post-upgrade-live-conversations");
    const failedRollback = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.1-old", "--rollback", "--restore-db"],
      {
        ...baseEnv,
        FAKE_SYSTEMCTL_FAIL_ACTIVE: "1",
      },
    );
    NodeAssert.equal(failedRollback.status, 1);
    NodeAssert.equal(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
      ).activeVersion,
      "0.1.2-new",
      "failed rollback must restore original activeVersion",
    );
    NodeAssert.equal(
      readDbMarker(stateDb),
      "post-upgrade-live-conversations",
      "failed --rollback --restore-db must restore pre-rollback live DB",
    );

    // 3. Rollback succeeds with --restore-db (even after versions/<old> was pruned) and replaces live DB.
    NodeFS.rmSync(NodePath.join(t3Home, "runtime", "versions", "0.1.1-old"), {
      recursive: true,
      force: true,
    });
    NodeFS.writeFileSync(`${stateDb}-shm`, "stale-shm");
    const restoreRollback = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.1-old", "--rollback", "--restore-db"],
      {
        ...baseEnv,
        FAKE_OLD_PREFLIGHT_BLOCKED: "1",
      },
    );
    NodeAssert.equal(restoreRollback.status, 0, restoreRollback.stderr);
    NodeAssert.equal(
      NodeFS.existsSync(`${stateDb}-shm`),
      false,
      "stale -shm must be removed before sqlite opens the restored DB",
    );
    NodeAssert.equal(readDbMarker(stateDb), "old-db-state");

    // 4. Failed forward activation of C (while B=0.1.2-new is active and A=0.1.1-old is in previous/ubuntu)
    //    unconditionally stops the service, auto-recovers B + B's DB, and preserves slot A untouched.
    const fwdB = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.2-new", "--archive", newArchive],
      baseEnv,
    );
    NodeAssert.equal(fwdB.status, 0, fwdB.stderr);
    createMigrationDb(stateDb, 11, "b-live-db-state");

    const brokenArchive = NodePath.join(root, "broken.tar.gz");
    createFakeTarGz(brokenArchive, "#!/bin/sh\necho 't3 v0.1.3-broken'\n");
    // Simulate crashing service (is-active fails) + new build mutating DB on restart + B preflight blocked.
    writeExecutable(
      NodePath.join(t3Home, "runtime", "versions", "0.1.2-new", "t3"),
      `#!/bin/sh
if [ "$1" = "--version" ]; then echo "t3 v0.1.2-new"; exit 0; fi
if [ "$1" = "__service-preflight" ]; then
  if [ "\${FAKE_B_PREFLIGHT_BLOCKED:-0}" = "1" ]; then
    echo '{"status":"blocked","version":"0.1.2-new","reason":"newer migrations found"}'
  else
    echo '{"status":"ready","version":"0.1.2-new","launcherProtocol":4}'
  fi
  exit 0
fi
exit 0
`,
    );
    NodeFS.writeFileSync(systemctlLog, "");
    writeExecutable(
      NodePath.join(stubBin, "systemctl"),
      `#!/bin/sh
echo "$*" >> "${systemctlLog}"
if [ "$2" = "stop" ] && [ "\${FAKE_FAIL_SECOND_STOP:-0}" = "1" ]; then
  stop_count="$(grep -c '^--user stop ' "${systemctlLog}" || true)"
  if [ "$stop_count" -ge 2 ]; then
    exit 1
  fi
fi
if [ "$2" = "stop" ]; then
  rm -f "${runtimeJson}"
fi
if [ "$2" = "restart" ]; then
  if grep -q "0.1.3-broken" "${serviceUnit}"; then
    node -e 'const s=require("node:sqlite");const db=new s.DatabaseSync(process.argv[1]);db.prepare("UPDATE test_marker SET val = ? WHERE id = 1").run("broken-migrated");db.close();' "${stateDb}"
  fi
  if [ "\${FAKE_SKIP_RUNTIME_READY:-0}" != "1" ]; then
    ver="$(node -e 'try{process.stdout.write(JSON.parse(require("node:fs").readFileSync(process.argv[1],"utf8")).activeVersion||"")}catch{}' "${NodePath.join(t3Home, "runtime", "service-state.json")}")"
    printf '{"version":1,"pid":%s,"serverVersion":"%s"}\n' "\${FAKE_LIVE_PID:-$$}" "$ver" > "${runtimeJson}"
  fi
fi
if [ "$2" = "is-active" ] && [ "\${FAKE_SYSTEMCTL_FAIL_ACTIVE:-0}" = "1" ]; then
  exit 3
fi
exit 0
`,
    );
    const failFwd = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.3-broken", "--archive", brokenArchive],
      {
        ...baseEnv,
        FAKE_SYSTEMCTL_FAIL_ACTIVE: "1",
        FAKE_B_PREFLIGHT_BLOCKED: "1",
      },
    );
    NodeAssert.equal(failFwd.status, 1);
    const sysLogText = NodeFS.readFileSync(systemctlLog, "utf8");
    NodeAssert.match(
      sysLogText,
      /^--user stop t3code\.service/m,
      "must unconditionally stop service even when is-active fails",
    );
    const recoveredState = JSON.parse(
      NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
    );
    NodeAssert.equal(recoveredState.activeVersion, "0.1.2-new");
    NodeAssert.equal(
      readDbMarker(stateDb),
      "b-live-db-state",
      "auto-recovery must restore B's pre-activation DB when B preflight is blocked",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(stateDir, "previous", "ubuntu", "version"), "utf8").trim(),
      "0.1.1-old",
      "failed deploy of C must preserve prior rollback slot A",
    );
    NodeAssert.equal(
      readDbMarker(NodePath.join(stateDir, "previous", "ubuntu", "userdata", "statev2.sqlite")),
      "old-db-state",
      "failed deploy of C must preserve slot A's DB snapshot",
    );

    // 5. If stopping fails during auto-recovery, leave DB and runtime pointers untouched and do not restart.
    NodeFS.writeFileSync(systemctlLog, "");
    const stopFailRecovery = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.3-broken", "--archive", brokenArchive],
      {
        ...baseEnv,
        FAKE_SYSTEMCTL_FAIL_ACTIVE: "1",
        FAKE_B_PREFLIGHT_BLOCKED: "1",
        FAKE_FAIL_SECOND_STOP: "1",
      },
    );
    NodeAssert.equal(stopFailRecovery.status, 1);
    NodeAssert.match(stopFailRecovery.stderr, /Failed to stop t3code\.service during recovery/);
    NodeAssert.equal(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
      ).activeVersion,
      "0.1.3-broken",
      "must leave runtime pointers untouched when recovery stop fails",
    );
    NodeAssert.equal(
      readDbMarker(stateDb),
      "broken-migrated",
      "must not overwrite DB when recovery stop fails",
    );
    const stopFailRestarts = NodeFS.readFileSync(systemctlLog, "utf8")
      .split("\n")
      .filter((line) => line.startsWith("--user restart "));
    NodeAssert.equal(
      stopFailRestarts.length,
      1,
      "must suppress EXIT handler restart when recovery stop fails",
    );
    const preservedRecoveryDirs = NodeFS.readdirSync(NodePath.join(stateDir, "previous")).filter(
      (entry) => entry.startsWith(".ubuntu.tmp."),
    );
    NodeAssert.equal(
      preservedRecoveryDirs.length,
      1,
      "must preserve temporary recovery files when candidate shutdown fails during recovery",
    );
    NodeAssert.equal(
      NodeFS.existsSync(
        NodePath.join(stateDir, "previous", preservedRecoveryDirs[0], "runtime", "t3"),
      ),
      true,
    );
    NodeAssert.equal(
      NodeFS.existsSync(
        NodePath.join(stateDir, "previous", preservedRecoveryDirs[0], "userdata", "statev2.sqlite"),
      ),
      true,
    );

    // 6. Readiness timeout (is-active stays 0, but server-runtime.json never reports candidate version)
    //    triggers auto-recovery instead of committing activation.
    NodeFS.writeFileSync(
      NodePath.join(t3Home, "runtime", "service-state.json"),
      '{"protocol":4,"activeVersion":"0.1.2-new"}\n',
    );
    createMigrationDb(stateDb, 11, "b-ready-db-state");
    const stuckRes = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.3-broken", "--archive", brokenArchive],
      {
        ...baseEnv,
        FAKE_SKIP_RUNTIME_READY: "1",
        FAKE_B_PREFLIGHT_BLOCKED: "1",
      },
    );
    NodeAssert.equal(stuckRes.status, 1);
    NodeAssert.equal(
      JSON.parse(
        NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
      ).activeVersion,
      "0.1.2-new",
      "readiness timeout must roll back to previous runtime",
    );
    NodeAssert.equal(
      readDbMarker(stateDb),
      "b-ready-db-state",
      "readiness timeout must restore pre-activation DB when blocked",
    );

    // 7. Rejects --archive targeting the currently active version before deleting or stopping it.
    const sameVerRes = runCmd(
      "/bin/bash",
      [ACTIVATE_LINUX, "0.1.2-new", "--archive", newArchive],
      baseEnv,
    );
    NodeAssert.equal(sameVerRes.status, 1);
    NodeAssert.match(
      sameVerRes.stderr,
      /Refusing to overwrite currently active runtime 0\.1\.2-new/,
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(t3Home, "runtime", "versions", "0.1.2-new", "t3")),
      true,
      "currently active runtime must remain intact when rejected",
    );
  },
);

function createStubMacApp(root, behavior = {}) {
  const appPath = NodePath.join(root, "Candidate", "T3 Code (Beta).app");
  const binPath = NodePath.join(appPath, "Contents", "MacOS", "T3 Code (Beta)");
  const entryPath = NodePath.join(
    appPath,
    "Contents",
    "Resources",
    "app.asar",
    "apps",
    "server",
    "dist",
    "bin.mjs",
  );
  NodeFS.mkdirSync(NodePath.dirname(entryPath), { recursive: true });
  NodeFS.writeFileSync(entryPath, "// stub entry\n");

  const version = behavior.version ?? "0.1.14-copilot.20261202.1";
  const reply = behavior.reply ?? "PONG";
  const turnStatus = behavior.turnStatus ?? "completed";
  const turnExitCode = behavior.turnExitCode ?? 0;

  writeExecutable(
    binPath,
    `#!${process.execPath}
import * as fs from "node:fs";
import * as path from "node:path";
import * as sqlite from "node:sqlite";

const args = process.argv.slice(3);
const t3Home = process.env.T3CODE_HOME;
if (args[0] === "--version") {
  process.stdout.write("t3 v${version}\\n");
  process.exit(0);
}
if (args[0] === "environment" && args[1] === "list") {
  const dbPath = path.join(t3Home, "userdata", "statev2.sqlite");
  const db = new sqlite.DatabaseSync(dbPath);
  const peers = db.prepare("SELECT COUNT(*) AS c FROM peer_environment_links").get();
  if (Number(peers.c) !== 0) {
    process.stderr.write("peer_environment_links was not cleared!\\n");
    process.exit(2);
  }
  db.prepare("INSERT OR IGNORE INTO effect_sql_migrations (migration_id, name) VALUES (999, 'SmokeMigrated')").run();
  db.close();
  process.stdout.write("[]\\n");
  process.exit(0);
}
if (args[0] === "serve") {
  const runtimePath = path.join(t3Home, "userdata", "server-runtime.json");
  fs.mkdirSync(path.dirname(runtimePath), { recursive: true });
  fs.writeFileSync(runtimePath, JSON.stringify({ ok: true }) + "\\n");
  setInterval(() => {}, 1000);
} else if (args[0] === "project" && args[1] === "add") {
  process.stdout.write("ok\\n");
  process.exit(0);
} else if (args[0] === "thread" && args[1] === "start") {
  if (${turnExitCode} !== 0) {
    process.stderr.write("simulated acp failure\\n");
    process.exit(${turnExitCode});
  }
  process.stdout.write(JSON.stringify({ status: ${JSON.stringify(turnStatus)}, reply: ${JSON.stringify(reply)} }) + "\\n");
  process.exit(0);
} else {
  process.stderr.write("unexpected args: " + args.join(" ") + "\\n");
  process.exit(1);
}
`,
  );
  return appPath;
}

NodeTest.test(
  "smoke-mac-app passes end-to-end against stubbed app without touching live T3CODE_HOME, and saves diagnostics on failure",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "smoke-mac-test-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));

    const liveT3Home = NodePath.join(root, "live-t3");
    const stateDir = NodePath.join(root, "state");
    const fixtureDb = NodePath.join(root, "fixture.sqlite");
    const liveDb = NodePath.join(liveT3Home, "userdata", "statev2.sqlite");

    createMigrationDb(liveDb, 5, "live-untouched");
    createMigrationDb(fixtureDb, 5, "fixture-db");
    const liveMtimeBefore = NodeFS.statSync(liveDb).mtimeMs;

    const okApp = createStubMacApp(root, {
      version: "0.1.14-copilot.20261202.1",
      reply: "PONG",
    });

    const env = {
      ...process.env,
      T3CODE_SMOKE_USE_CURRENT_PATH: "1",
      T3CODE_SMOKE_SKIP_CODESIGN: "1",
    };

    const passRes = runCmd(
      process.execPath,
      [
        SMOKE_MAC,
        "--app",
        okApp,
        "--expect-version",
        "0.1.14-copilot.20261202.1",
        "--live-t3-home",
        liveT3Home,
        "--state-dir",
        stateDir,
        "--fixture-db",
        fixtureDb,
        "--timeout-ms",
        "15000",
      ],
      env,
    );
    NodeAssert.equal(passRes.status, 0, passRes.stderr + passRes.stdout);
    NodeAssert.match(passRes.stdout, /Mac pre-swap smoke gate PASSED/);
    NodeAssert.equal(
      NodeFS.statSync(liveDb).mtimeMs,
      liveMtimeBefore,
      "live DB must not be mutated",
    );
    const leftoverSmokeDirs = NodeFS.readdirSync(stateDir).filter((d) => d.startsWith(".smoke."));
    NodeAssert.equal(leftoverSmokeDirs.length, 0, "scratch smoke dir must be cleaned up");

    // WAL-mode live-writer test: open WAL writer holding uncheckpointed rows while smoke-mac-app clones
    // via fallback `cp` (simulating `cp -c` failure), verifying clone integrity and live DB safety.
    const walDb = new NodeSqlite.DatabaseSync(liveDb);
    try {
      walDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      walDb.prepare("UPDATE test_marker SET val = ? WHERE id = 1").run("wal-uncheckpointed-row");
      NodeAssert.equal(NodeFS.existsSync(`${liveDb}-wal`), true, "WAL file must exist");

      const cpStubBin = NodePath.join(root, "cp-stub-bin");
      const cpLog = NodePath.join(root, "cp.log");
      writeExecutable(
        NodePath.join(cpStubBin, "cp"),
        `#!/bin/sh
echo "$*" >> "${cpLog}"
if [ "$1" = "-c" ]; then
  exit 1
fi
exec /bin/cp "$@"
`,
      );
      const fallbackRes = runCmd(
        process.execPath,
        [
          SMOKE_MAC,
          "--app",
          okApp,
          "--expect-version",
          "0.1.14-copilot.20261202.1",
          "--live-t3-home",
          liveT3Home,
          "--state-dir",
          stateDir,
          "--fixture-db",
          fixtureDb,
          "--timeout-ms",
          "15000",
          "--skip-acp-turn",
        ],
        { ...env, PATH: `${cpStubBin}:${process.env.PATH}` },
      );
      NodeAssert.equal(fallbackRes.status, 0, fallbackRes.stderr + fallbackRes.stdout);
      const cpInvocations = NodeFS.readFileSync(cpLog, "utf8").trim().split("\n");
      NodeAssert.ok(
        cpInvocations.some(
          (line) => !line.startsWith("-c ") && line.includes("statev2.sqlite-wal"),
        ),
        "fallback copy must invoke child-process cp for WAL file too when cp -c fails",
      );
      // Confirm live writer can still read and commit cleanly after smoke finished.
      NodeAssert.equal(readDbMarker(liveDb), "wal-uncheckpointed-row");
    } finally {
      walDb.close();
    }

    // Symlinked statev2.sqlite: SQLite stores -wal beside the resolved target, and smoke-mac-app must follow it.
    const symlinkHome = NodePath.join(root, "symlink-live-t3");
    const realDbDir = NodePath.join(root, "real-db-target");
    const realDbPath = NodePath.join(realDbDir, "actual.sqlite");
    const symlinkDbPath = NodePath.join(symlinkHome, "userdata", "statev2.sqlite");
    NodeFS.mkdirSync(NodePath.dirname(symlinkDbPath), { recursive: true });
    createMigrationDb(realDbPath, 5, "symlink-base");
    NodeFS.symlinkSync(realDbPath, symlinkDbPath);
    const symWalDb = new NodeSqlite.DatabaseSync(symlinkDbPath);
    try {
      symWalDb.exec("PRAGMA journal_mode = WAL; PRAGMA wal_autocheckpoint = 0;");
      symWalDb.prepare("UPDATE test_marker SET val = ? WHERE id = 1").run("symlink-wal-row");
      NodeAssert.equal(
        NodeFS.existsSync(`${realDbPath}-wal`),
        true,
        "WAL sits beside symlink target",
      );
      const symRes = runCmd(
        process.execPath,
        [
          SMOKE_MAC,
          "--app",
          okApp,
          "--expect-version",
          "0.1.14-copilot.20261202.1",
          "--live-t3-home",
          symlinkHome,
          "--state-dir",
          stateDir,
          "--fixture-db",
          fixtureDb,
          "--timeout-ms",
          "15000",
          "--skip-acp-turn",
        ],
        env,
      );
      NodeAssert.equal(symRes.status, 0, symRes.stderr + symRes.stdout);
    } finally {
      symWalDb.close();
    }

    // Failing turn writes diagnostics into stateDir/smoke-last and exits 1.
    const badApp = createStubMacApp(NodePath.join(root, "bad"), {
      version: "0.1.14-copilot.20261202.1",
      turnExitCode: 1,
    });
    const failRes = runCmd(
      process.execPath,
      [
        SMOKE_MAC,
        "--app",
        badApp,
        "--expect-version",
        "0.1.14-copilot.20261202.1",
        "--live-t3-home",
        liveT3Home,
        "--state-dir",
        stateDir,
        "--fixture-db",
        fixtureDb,
        "--timeout-ms",
        "15000",
      ],
      env,
    );
    NodeAssert.equal(failRes.status, 1);
    NodeAssert.match(
      NodeFS.readFileSync(NodePath.join(stateDir, "smoke-last", "error.txt"), "utf8"),
      /step=acp-copilot-turn/,
    );
  },
);

NodeTest.test(
  "rollback-t3code enforces preflight before mutating, disarms staged/launchd, writes deploy-hold, and rolls back Mac (with and without --restore-db)",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rollback-t3code-test-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));

    const stateDir = NodePath.join(root, "state");
    const t3Home = NodePath.join(root, "t3home");
    const appsDir = NodePath.join(root, "Applications");
    const targetApp = NodePath.join(appsDir, "T3 Code (Beta).app");
    const prevSlot = NodePath.join(stateDir, "previous");
    const prevApp = NodePath.join(prevSlot, "T3 Code (Beta).app");
    const stagedApp = NodePath.join(stateDir, "staged", "T3 Code (Beta).app");
    const stubBin = NodePath.join(root, "stub-bin");
    const stateDb = NodePath.join(t3Home, "userdata", "statev2.sqlite");

    NodeFS.mkdirSync(NodePath.join(targetApp, "Contents", "MacOS"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(prevApp, "Contents", "MacOS"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(stagedApp, "Contents", "MacOS"), { recursive: true });
    NodeFS.mkdirSync(stubBin, { recursive: true });

    NodeFS.writeFileSync(NodePath.join(targetApp, "version.txt"), "broken-v2\n");
    NodeFS.writeFileSync(NodePath.join(prevApp, "version.txt"), "good-v1\n");
    NodeFS.writeFileSync(NodePath.join(stateDir, "installed-mac-version"), "0.1.2-v2\n");
    NodeFS.writeFileSync(NodePath.join(stateDir, "staged-version"), "0.1.3-v3\n");
    NodeFS.writeFileSync(NodePath.join(prevSlot, "version"), "0.1.1-v1\n");
    NodeFS.writeFileSync(
      NodePath.join(prevSlot, "metadata.json"),
      JSON.stringify({ previousVersion: "0.1.1-v1", swappedAt: "2026-12-01T10:00:00Z" }) + "\n",
    );

    createMigrationDb(stateDb, 12, "live-v2-db");
    createMigrationDb(NodePath.join(prevSlot, "userdata", "statev2.sqlite"), 10, "snap-v1-db");

    writeExecutable(
      NodePath.join(prevApp, "Contents", "MacOS", "T3 Code (Beta)"),
      `#!/bin/sh
if [ "$2" = "__service-preflight" ]; then
  if [ "\${FAKE_MAC_PREFLIGHT_BLOCKED:-0}" = "1" ]; then
    echo '{"status":"blocked","version":"0.1.1-v1","reason":"newer migrations"}'
  else
    echo '{"status":"ready","version":"0.1.1-v1","launcherProtocol":4}'
  fi
  exit 0
fi
exit 0
`,
    );

    const launchctlLog = NodePath.join(root, "launchctl.log");
    writeExecutable(
      NodePath.join(stubBin, "launchctl"),
      `#!/bin/sh\necho "$*" >> "${launchctlLog}"\n`,
    );
    writeExecutable(
      NodePath.join(stubBin, "ditto"),
      `#!/bin/sh\nmkdir -p "$(dirname "$2")"\ncp -R "$1" "$2"\n`,
    );
    writeExecutable(NodePath.join(stubBin, "xattr"), "#!/bin/sh\nexit 0\n");
    writeExecutable(NodePath.join(stubBin, "codesign"), "#!/bin/sh\nexit 0\n");
    writeExecutable(NodePath.join(stubBin, "open"), "#!/bin/sh\nexit 0\n");

    const baseEnv = {
      ...process.env,
      PATH: `${stubBin}:${process.env.PATH}`,
      T3CODE_HOME: t3Home,
      T3CODE_MAC_STATE_DIR: stateDir,
      T3CODE_MAC_STATE_DB: stateDb,
      T3CODE_MAC_TARGET_APP: targetApp,
      T3CODE_MAC_ROLLBACK_SUPERVISED: "1",
      T3CODE_MAC_EXIT_SETTLE_SECONDS: "0",
    };

    // 1. Refused when preflight is blocked without --restore-db (no mutations, no deploy-hold).
    const blocked = runCmd("/bin/bash", [ROLLBACK_SCRIPT, "--mac-only"], {
      ...baseEnv,
      FAKE_MAC_PREFLIGHT_BLOCKED: "1",
    });
    NodeAssert.equal(blocked.status, 1);
    NodeAssert.match(blocked.stderr, /--restore-db/);
    NodeAssert.match(blocked.stderr, /2026-12-01T10:00:00Z/);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(targetApp, "version.txt"), "utf8"),
      "broken-v2\n",
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(stateDir, "deploy-hold")), false);

    // 2. --dry-run succeeds when ready without mutating anything.
    const dry = runCmd("/bin/bash", [ROLLBACK_SCRIPT, "--mac-only", "--dry-run"], baseEnv);
    NodeAssert.equal(dry.status, 0, dry.stderr);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(stateDir, "deploy-hold")), false);
    NodeAssert.equal(NodeFS.existsSync(stagedApp), true);

    // 2b. Refuses cleanly when swap.flock is held by an active Mac swapper AND does not delete
    //     an existing rollback-stage dir belonging to the lock holder.
    const existingStageSentinel = NodePath.join(stateDir, "rollback-stage", "sentinel");
    NodeFS.mkdirSync(NodePath.dirname(existingStageSentinel), { recursive: true });
    NodeFS.writeFileSync(existingStageSentinel, "in-use\n");
    const lockHolder = NodeChildProcess.spawn(
      "/usr/bin/perl",
      [
        "-MFcntl=:flock",
        "-e",
        'open(my $fh, ">>", $ARGV[0]) or die; flock($fh, LOCK_EX) or die; print "LOCKED\\n"; $|=1; sleep 30;',
        NodePath.join(stateDir, "swap.flock"),
      ],
      { stdio: ["ignore", "pipe", "pipe"] },
    );
    try {
      // Wait briefly until perl holds the lock.
      const waitLock = NodeChildProcess.spawnSync("/usr/bin/perl", [
        "-MFcntl=:flock",
        "-e",
        'for (1..50) { open(my $fh, ">>", $ARGV[0]); if (!flock($fh, LOCK_EX | LOCK_NB)) { exit 0; } close($fh); select(undef,undef,undef,0.05); } exit 1;',
        NodePath.join(stateDir, "swap.flock"),
      ]);
      NodeAssert.equal(waitLock.status, 0, "lock holder must hold swap.flock");
      const busyRes = runCmd("/bin/bash", [ROLLBACK_SCRIPT, "--mac-only"], baseEnv);
      NodeAssert.equal(busyRes.status, 1);
      NodeAssert.match(busyRes.stderr, /swap\.flock/);
      NodeAssert.equal(NodeFS.existsSync(NodePath.join(stateDir, "deploy-hold")), false);
      NodeAssert.equal(
        NodeFS.existsSync(existingStageSentinel),
        true,
        "failed lock acquisition must not delete active rollback-stage dir",
      );
    } finally {
      lockHolder.kill("SIGKILL");
    }

    // 3. Real --mac-only --restore-db rollback: disarms launchd + staged, writes deploy-hold,
    //    swaps good-v1 into target, restores snap-v1-db, keeps previous/ intact.
    const ok = runCmd("/bin/bash", [ROLLBACK_SCRIPT, "--mac-only", "--restore-db"], {
      ...baseEnv,
      FAKE_MAC_PREFLIGHT_BLOCKED: "1",
    });
    NodeAssert.equal(ok.status, 0, ok.stderr + ok.stdout);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(targetApp, "version.txt"), "utf8"),
      "good-v1\n",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(stateDir, "installed-mac-version"), "utf8").trim(),
      "0.1.1-v1",
    );
    NodeAssert.equal(readDbMarker(stateDb), "snap-v1-db");
    NodeAssert.equal(NodeFS.existsSync(stagedApp), false, "forward staged app must be purged");
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(stateDir, "deploy-hold")), true);
    NodeAssert.match(NodeFS.readFileSync(launchctlLog, "utf8"), /bootout/);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(prevApp, "version.txt"), "utf8"),
      "good-v1\n",
      "previous/ slot must stay intact after rollback",
    );
  },
);

NodeTest.test(
  "deploy-all refuses when deploy-hold is active and aborts promotion with urgent ntfy alert when Mac smoke fails",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "deploy-all-test-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));

    const repo = NodePath.join(root, "repo");
    const stateDir = NodePath.join(root, "state");
    const macCache = NodePath.join(root, "mac-cache");
    const stubBin = NodePath.join(root, "stub-bin");
    const ntfyLog = NodePath.join(root, "ntfy.log");
    const sshLog = NodePath.join(root, "ssh.log");

    NodeFS.mkdirSync(NodePath.join(repo, "apps", "server"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repo, "copilot-fork"), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(repo, "scripts"), { recursive: true });
    NodeFS.mkdirSync(stateDir, { recursive: true });
    NodeFS.mkdirSync(stubBin, { recursive: true });

    NodeFS.writeFileSync(
      NodePath.join(repo, "package.json"),
      JSON.stringify({ engines: { node: "22.0.0" }, packageManager: "pnpm@10.0.0" }) + "\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repo, "apps", "server", "package.json"),
      JSON.stringify({ version: "0.1.13" }) + "\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(repo, "scripts", "update-release-package-versions.ts"),
      "// stub\n",
    );
    NodeFS.writeFileSync(NodePath.join(repo, "copilot-fork", "sign-mac-app.mjs"), "// stub\n");
    NodeFS.writeFileSync(
      NodePath.join(repo, "copilot-fork", "smoke-mac-app.mjs"),
      `import * as fs from "node:fs";
import * as path from "node:path";
const idx = process.argv.indexOf("--state-dir");
const sd = idx !== -1 ? process.argv[idx + 1] : "";
if (sd) {
  fs.mkdirSync(path.join(sd, "smoke-last"), { recursive: true });
  fs.writeFileSync(path.join(sd, "smoke-last", "error.txt"), "step=acp-copilot-turn\\ncopilot timed out\\n");
}
process.exit(1);
`,
    );
    NodeChildProcess.execFileSync("git", ["init", "-q", repo]);
    NodeChildProcess.execFileSync("git", ["-C", repo, "config", "user.email", "test@example.com"]);
    NodeChildProcess.execFileSync("git", ["-C", repo, "config", "user.name", "Test"]);
    NodeChildProcess.execFileSync("git", ["-C", repo, "add", "."]);
    NodeChildProcess.execFileSync("git", ["-C", repo, "commit", "-q", "-m", "init"]);

    const fakeNtfy = NodePath.join(root, "fake-ntfy.py");
    NodeFS.writeFileSync(
      fakeNtfy,
      `import sys\nwith open(${JSON.stringify(ntfyLog)}, "a") as f:\n  f.write(" ".join(sys.argv[1:]) + "\\n")\n`,
    );

    // 1. deploy-hold blocks deploy-all and fires ntfy with --title and --message.
    NodeFS.writeFileSync(
      NodePath.join(stateDir, "deploy-hold"),
      "rolled_back_at=2026-12-02T10:00:00Z mac=0.1.2->0.1.1\n",
    );
    const heldRes = runCmd("/bin/bash", [DEPLOY_ALL, "0.1.14-copilot.20261202.9"], {
      ...process.env,
      T3CODE_MAC_WORKTREE: repo,
      T3CODE_MAC_STATE_DIR: stateDir,
      T3CODE_MAC_PNPM_CACHE: macCache,
      T3CODE_NTFY_SCRIPT: fakeNtfy,
    });
    NodeAssert.equal(heldRes.status, 1);
    NodeAssert.match(heldRes.stderr, /deploy-hold/);
    const holdNtfy = NodeFS.readFileSync(ntfyLog, "utf8");
    NodeAssert.match(holdNtfy, /notify --tier high --title .* --message /);
    NodeFS.rmSync(NodePath.join(stateDir, "deploy-hold"));
    NodeFS.writeFileSync(ntfyLog, "");

    // 2. Smoke-gate failure aborts before Ubuntu promotion or Mac staging and sends urgent ntfy.
    writeExecutable(
      NodePath.join(stubBin, "ssh"),
      `#!/bin/sh
body="$(cat)"
if printf '%s' "$body" | grep -q "activate-linux-runtime.sh"; then
  echo "PROMOTED_UBUNTU" >> "${sshLog}"
elif printf '%s' "$body" | grep -q "build-stage"; then
  echo "BUILD_OR_CLEANUP" >> "${sshLog}"
fi
exit 0
`,
    );
    writeExecutable(NodePath.join(stubBin, "rsync"), "#!/bin/sh\nexit 0\n");
    writeExecutable(NodePath.join(stubBin, "cargo"), "#!/bin/sh\nexit 0\n");
    writeExecutable(
      NodePath.join(stubBin, "vp"),
      `#!/bin/sh
if [ "$1" = "run" ] && [ "$2" = "dist:desktop:artifact" ]; then
  while [ "$#" -gt 0 ]; do
    if [ "$1" = "--output-dir" ]; then
      mkdir -p "$2/mac-arm64/T3 Code (Beta).app/Contents/MacOS"
      exit 0
    fi
    shift
  done
fi
exit 0
`,
    );
    const fakeHome = NodePath.join(root, "home");
    NodeFS.mkdirSync(fakeHome, { recursive: true });
    const abortRes = runCmd("/bin/bash", [DEPLOY_ALL, "0.1.14-copilot.20261202.9"], {
      ...process.env,
      HOME: fakeHome,
      PATH: `${stubBin}:${NodePath.dirname(process.execPath)}:${process.env.PATH}`,
      T3CODE_MAC_WORKTREE: repo,
      T3CODE_MAC_STATE_DIR: stateDir,
      T3CODE_MAC_PNPM_CACHE: macCache,
      T3CODE_NTFY_SCRIPT: fakeNtfy,
    });
    NodeAssert.equal(abortRes.status, 1);
    NodeAssert.match(abortRes.stderr, /ABORTED: Mac pre-swap smoke gate failed/);
    NodeAssert.equal(
      NodeFS.readFileSync(sshLog, "utf8").includes("PROMOTED_UBUNTU"),
      false,
      "Ubuntu promotion must NEVER run when Mac smoke gate fails",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(stateDir, "staged")),
      false,
      "Mac app must NEVER be staged when smoke gate fails",
    );
    const abortNtfy = NodeFS.readFileSync(ntfyLog, "utf8");
    NodeAssert.match(
      abortNtfy,
      /notify --tier urgent --title T3 Code deploy aborted \(0\.1\.14-copilot\.20261202\.9\) --message .* --scope-id t3code-deploy:0\.1\.14-copilot\.20261202\.9 --alert-key mac-smoke-failed/,
    );

    // 3. When Linux Desktop promotion fails after swapping (e.g. install_desktop_integration failure),
    //    CLI runtime activation does not run, the swapped bundle is compensated back to B, and prior slot A is restored.
    NodeFS.writeFileSync(
      NodePath.join(repo, "copilot-fork", "smoke-mac-app.mjs"),
      "process.exit(0);\n",
    );
    NodeChildProcess.execFileSync("git", ["-C", repo, "add", "copilot-fork/smoke-mac-app.mjs"]);
    NodeChildProcess.execFileSync("git", ["-C", repo, "commit", "-q", "-m", "pass smoke"]);

    const fakeUbuntuRepo = NodePath.join(root, "ubuntu-repo");
    const runtimeActivatedMarker = NodePath.join(root, "runtime-activated");
    const desktopSwapLog = NodePath.join(root, "desktop-swap.log");
    const ubuntuStateDir = NodePath.join(fakeHome, ".local", "state", "t3code-custom");
    NodeFS.mkdirSync(NodePath.join(ubuntuStateDir, "previous", "linux-unpacked"), {
      recursive: true,
    });
    NodeFS.writeFileSync(
      NodePath.join(ubuntuStateDir, "previous", "linux-unpacked", "tag.txt"),
      "slot-A\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(ubuntuStateDir, "previous", "linux-desktop-version"),
      "0.1.12-A\n",
    );
    writeExecutable(NodePath.join(stubBin, "flock"), "#!/bin/sh\nexit 0\n");
    writeExecutable(
      NodePath.join(fakeUbuntuRepo, "copilot-fork", "swap-linux-app.sh"),
      `#!/bin/sh
echo "$*" >> "${desktopSwapLog}"
if [ "$1" = "--skip-retain-previous" ]; then
  printf '0.1.13-B\n' > "${ubuntuStateDir}/installed-linux-desktop-version"
  exit 0
fi
# Simulate swap-linux-app.sh swapping B -> C into previous/linux-unpacked and then failing in install_desktop_integration.
mkdir -p "${ubuntuStateDir}/previous/linux-unpacked"
printf 'bundle-B\n' > "${ubuntuStateDir}/previous/linux-unpacked/tag.txt"
printf '0.1.13-B\n' > "${ubuntuStateDir}/previous/linux-desktop-version"
printf '0.1.14-copilot.20261202.9\n' > "${ubuntuStateDir}/installed-linux-desktop-version"
echo 'simulated post-swap desktop integration failure' >&2
exit 1
`,
    );
    writeExecutable(
      NodePath.join(fakeUbuntuRepo, "copilot-fork", "activate-linux-runtime.sh"),
      `#!/bin/sh\ntouch "${runtimeActivatedMarker}"\nexit 0\n`,
    );
    writeExecutable(
      NodePath.join(stubBin, "ssh"),
      `#!/bin/sh
shift
body="$(cat)"
if printf '%s' "$body" | grep -q "activate-linux-runtime.sh"; then
  printf '%s' "$body" | "$@"
  exit $?
fi
exit 0
`,
    );
    const desktopFailRes = runCmd("/bin/bash", [DEPLOY_ALL, "0.1.14-copilot.20261202.9"], {
      ...process.env,
      HOME: fakeHome,
      PATH: `${stubBin}:${NodePath.dirname(process.execPath)}:${process.env.PATH}`,
      T3CODE_MAC_WORKTREE: repo,
      T3CODE_UBUNTU_REPO: fakeUbuntuRepo,
      T3CODE_MAC_STATE_DIR: stateDir,
      T3CODE_MAC_PNPM_CACHE: macCache,
      T3CODE_NTFY_SCRIPT: fakeNtfy,
    });
    NodeAssert.equal(desktopFailRes.status, 1);
    NodeAssert.match(desktopFailRes.stderr, /ABORTED: Ubuntu promotion failed/);
    NodeAssert.equal(
      NodeFS.existsSync(runtimeActivatedMarker),
      false,
      "CLI runtime must not activate if Linux Desktop promotion fails",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(
        NodePath.join(ubuntuStateDir, "installed-linux-desktop-version"),
        "utf8",
      ).trim(),
      "0.1.13-B",
      "post-swap Desktop failure must compensate back to bundle B",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(
        NodePath.join(ubuntuStateDir, "previous", "linux-unpacked", "tag.txt"),
        "utf8",
      ),
      "slot-A\n",
      "post-swap Desktop compensation must restore prior slot A",
    );
    NodeAssert.equal(
      NodeFS.readFileSync(
        NodePath.join(ubuntuStateDir, "previous", "linux-desktop-version"),
        "utf8",
      ).trim(),
      "0.1.12-A",
      "post-swap Desktop compensation must keep slot A version in sync",
    );
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(stateDir, "staged")),
      false,
      "Mac app must not be staged if Ubuntu promotion fails",
    );
  },
);

NodeTest.test(
  "rollback-t3code --ubuntu-only enforces preflight, falls back to pruned runtime payload, disarms pending desktop stage, and rolls back CLI + Desktop",
  (t) => {
    const root = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "rollback-ubuntu-test-"));
    t.after(() => NodeFS.rmSync(root, { recursive: true, force: true }));

    const macStateDir = NodePath.join(root, "mac-state");
    const ubuntuHome = NodePath.join(root, "ubuntu-home");
    const ubuntuStateDir = NodePath.join(ubuntuHome, ".local", "state", "t3code-custom");
    const ubuntuRepo = NodePath.join(root, "ubuntu-repo");
    const stubBin = NodePath.join(root, "stub-bin");
    const ubuntuDb = NodePath.join(ubuntuHome, ".t3", "userdata", "statev2.sqlite");

    NodeFS.mkdirSync(macStateDir, { recursive: true });
    NodeFS.mkdirSync(NodePath.join(ubuntuStateDir, "previous", "ubuntu", "runtime"), {
      recursive: true,
    });
    NodeFS.mkdirSync(NodePath.join(ubuntuStateDir, "previous", "linux-unpacked"), {
      recursive: true,
    });
    NodeFS.mkdirSync(NodePath.join(ubuntuStateDir, "staged", "linux-unpacked"), {
      recursive: true,
    });
    NodeFS.mkdirSync(NodePath.join(ubuntuHome, ".t3", "runtime"), { recursive: true });
    NodeFS.mkdirSync(stubBin, { recursive: true });

    // Previous Ubuntu runtime was pruned from ~/.t3/runtime/versions/0.1.1-v1 and only exists in previous/ubuntu/runtime.
    NodeFS.writeFileSync(
      NodePath.join(ubuntuStateDir, "previous", "ubuntu", "version"),
      "0.1.1-v1\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(ubuntuStateDir, "previous", "ubuntu", "metadata.json"),
      JSON.stringify({ previousVersion: "0.1.1-v1", swappedAt: "2026-12-01T10:00:00Z" }) + "\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(ubuntuStateDir, "previous", "ubuntu", "runtime", ".install-complete"),
      "0.1.1-v1\n",
    );
    writeExecutable(
      NodePath.join(ubuntuStateDir, "previous", "ubuntu", "runtime", "t3"),
      `#!/bin/sh
if [ "$1" = "__service-preflight" ]; then
  if [ "\${FAKE_UBUNTU_PREFLIGHT_BLOCKED:-0}" = "1" ]; then
    echo '{"status":"blocked","version":"0.1.1-v1","reason":"newer ubuntu migrations"}'
  else
    echo '{"status":"ready","version":"0.1.1-v1","launcherProtocol":4}'
  fi
  exit 0
fi
exit 0
`,
    );
    NodeFS.writeFileSync(
      NodePath.join(ubuntuHome, ".t3", "runtime", "service-state.json"),
      '{"protocol":4,"activeVersion":"0.1.2-v2"}\n',
    );
    createMigrationDb(ubuntuDb, 12, "ubuntu-live-v2");
    createMigrationDb(
      NodePath.join(ubuntuStateDir, "previous", "ubuntu", "userdata", "statev2.sqlite"),
      10,
      "ubuntu-snap-v1",
    );

    NodeFS.writeFileSync(
      NodePath.join(ubuntuStateDir, "previous", "linux-desktop-version"),
      "0.1.1-v1\n",
    );
    NodeFS.writeFileSync(
      NodePath.join(ubuntuStateDir, "staged-linux-desktop-version"),
      "0.1.3-v3\n",
    );
    const ubuntuActionLog = NodePath.join(root, "ubuntu-actions.log");
    writeExecutable(
      NodePath.join(ubuntuRepo, "copilot-fork", "activate-linux-runtime.sh"),
      `#!/bin/sh
echo "ACTIVATE $*" >> "${ubuntuActionLog}"
exit 0
`,
    );
    writeExecutable(
      NodePath.join(ubuntuRepo, "copilot-fork", "swap-linux-app.sh"),
      `#!/bin/sh
echo "SWAP_LINUX $*" >> "${ubuntuActionLog}"
exit 0
`,
    );
    // Stub flock (Linux util-linux) and ssh (runs remote heredoc locally with HOME=ubuntuHome).
    writeExecutable(NodePath.join(stubBin, "flock"), "#!/bin/sh\nexit 0\n");
    writeExecutable(
      NodePath.join(stubBin, "ssh"),
      `#!/bin/sh
shift
HOME="${ubuntuHome}" "$@"
`,
    );

    const env = {
      ...process.env,
      PATH: `${stubBin}:${NodePath.dirname(process.execPath)}:${process.env.PATH}`,
      T3CODE_MAC_STATE_DIR: macStateDir,
      T3CODE_UBUNTU_REPO: ubuntuRepo,
    };

    // 1. Blocked preflight refuses without --restore-db and does not write deploy-hold or mutate stage.
    const blocked = runCmd("/bin/bash", [ROLLBACK_SCRIPT, "--ubuntu-only"], {
      ...env,
      FAKE_UBUNTU_PREFLIGHT_BLOCKED: "1",
    });
    NodeAssert.equal(blocked.status, 1);
    NodeAssert.match(blocked.stderr, /--restore-db/);
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(macStateDir, "deploy-hold")), false);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(ubuntuStateDir, "staged", "linux-unpacked")),
      true,
      "blocked rollback must not disarm forward Linux Desktop stage",
    );

    // 2. Real --ubuntu-only --restore-db disarms pending stage, calls activate-linux-runtime + swap-linux-app.
    const ok = runCmd("/bin/bash", [ROLLBACK_SCRIPT, "--ubuntu-only", "--restore-db"], {
      ...env,
      FAKE_UBUNTU_PREFLIGHT_BLOCKED: "1",
    });
    NodeAssert.equal(ok.status, 0, ok.stderr + ok.stdout);
    NodeAssert.equal(
      NodeFS.existsSync(NodePath.join(ubuntuStateDir, "staged", "linux-unpacked")),
      false,
      "pending forward Linux Desktop stage must be disarmed",
    );
    NodeAssert.equal(NodeFS.existsSync(NodePath.join(macStateDir, "deploy-hold")), true);
    const actions = NodeFS.readFileSync(ubuntuActionLog, "utf8");
    NodeAssert.match(actions, /ACTIVATE 0\.1\.1-v1 --rollback --restore-db/);
    NodeAssert.match(actions, /SWAP_LINUX --skip-retain-previous --stage-from .* 0\.1\.1-v1/);
  },
);
