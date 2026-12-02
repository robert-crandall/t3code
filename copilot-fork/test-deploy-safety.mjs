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
    writeExecutable(
      NodePath.join(stubBin, "systemctl"),
      `#!/bin/sh
echo "$*" >> "${systemctlLog}"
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

    // 2. Rollback refused when preflight is blocked without --restore-db.
    const blockedRollback = runCmd("/bin/bash", [ACTIVATE_LINUX, "0.1.1-old", "--rollback"], {
      ...baseEnv,
      FAKE_OLD_PREFLIGHT_BLOCKED: "1",
    });
    NodeAssert.equal(blockedRollback.status, 1);
    NodeAssert.match(blockedRollback.stderr, /--restore-db/);

    // 3. Rollback succeeds with --restore-db and replaces live DB with pre-upgrade snapshot.
    createMigrationDb(stateDb, 12, "post-upgrade-db-state");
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

    // 4. Failed forward activation auto-recovers back to 0.1.1-old and restores DB when preflight blocked.
    const brokenArchive = NodePath.join(root, "broken.tar.gz");
    createFakeTarGz(brokenArchive, "#!/bin/sh\necho 't3 v0.1.3-broken'\n");
    // Simulate service mutating DB before failing is-active by modifying DB on restart inside systemctl stub.
    writeExecutable(
      NodePath.join(stubBin, "systemctl"),
      `#!/bin/sh
echo "$*" >> "${systemctlLog}"
if [ "$2" = "restart" ] && grep -q "0.1.3-broken" "${serviceUnit}"; then
  node -e 'const s=require("node:sqlite");const db=new s.DatabaseSync(process.argv[1]);db.prepare("UPDATE test_marker SET val = ? WHERE id = 1").run("broken-migrated");db.close();' "${stateDb}"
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
        FAKE_OLD_PREFLIGHT_BLOCKED: "1",
      },
    );
    NodeAssert.equal(failFwd.status, 1);
    const recoveredState = JSON.parse(
      NodeFS.readFileSync(NodePath.join(t3Home, "runtime", "service-state.json"), "utf8"),
    );
    NodeAssert.equal(recoveredState.activeVersion, "0.1.1-old");
    NodeAssert.equal(
      readDbMarker(stateDb),
      "old-db-state",
      "auto-recovery must restore pre-activation DB when old preflight is blocked",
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
  },
);
