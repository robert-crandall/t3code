// @effect-diagnostics nodeBuiltinImport:off globalConsole:off
// Headless pre-swap smoke gate for a signed macOS T3 Code (Beta).app candidate.
// Verifies:
//   1. Bundled CLI reports the expected version.
//   2. Migrations succeed cleanly on a read-mark-pinned APFS CoW clone of live statev2.sqlite
//      (via migrations-only `environment list --json`, zero server/workflow side effects).
//   3. Cold-cache Copilot ACP (`acpRegistry_github_copilot`) resolves on the real Mac network
//      and completes a bounded 1-turn prompt (`PONG`) against an isolated T3CODE_HOME.
//   4. App bundle codesign signature remains valid after running from inside the bundle.

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeNet from "node:net";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeSqlite from "node:sqlite";
import * as NodeTimersPromises from "node:timers/promises";
import * as NodeURL from "node:url";
import * as NodeUtil from "node:util";

const SCRIPT_DIR = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const REPO_ROOT = NodePath.resolve(SCRIPT_DIR, "..");

const { values } = NodeUtil.parseArgs({
  options: {
    app: { type: "string" },
    "expect-version": { type: "string" },
    "live-t3-home": { type: "string" },
    "state-dir": { type: "string" },
    "fixture-db": { type: "string" },
    "timeout-ms": { type: "string" },
    "migration-timeout-ms": { type: "string" },
    "skip-acp-turn": { type: "boolean", default: false },
  },
});

if (!values.app) {
  console.error(
    "Usage: node copilot-fork/smoke-mac-app.mjs --app <path/to/T3 Code (Beta).app> [--expect-version <ver>] [--skip-acp-turn]",
  );
  process.exit(1);
}

const appPath = NodePath.resolve(values.app);
const expectVersion = values["expect-version"]?.trim() || null;
const liveT3Home = NodePath.resolve(
  values["live-t3-home"] || process.env.T3CODE_HOME || NodePath.join(NodeOS.homedir(), ".t3"),
);
const stateDir = NodePath.resolve(
  values["state-dir"] ||
    process.env.T3CODE_MAC_STATE_DIR ||
    NodePath.join(NodeOS.homedir(), ".local", "state", "t3code-custom"),
);
const fixtureDb = NodePath.resolve(
  values["fixture-db"] ||
    NodePath.join(REPO_ROOT, "scripts", "fixtures", "desktop-launch", "statev2.sqlite"),
);
const turnTimeoutMs = Number(
  values["timeout-ms"] || process.env.T3CODE_SMOKE_TIMEOUT_MS || "90000",
);
const migrationTimeoutMs = Number(
  values["migration-timeout-ms"] || process.env.T3CODE_SMOKE_MIGRATION_TIMEOUT_MS || "180000",
);
const skipAcpTurn = Boolean(values["skip-acp-turn"]);

const appBinary = NodePath.join(appPath, "Contents", "MacOS", "T3 Code (Beta)");
const serverEntry = NodePath.join(
  appPath,
  "Contents",
  "Resources",
  "app.asar",
  "apps",
  "server",
  "dist",
  "bin.mjs",
);

if (!NodeFS.existsSync(appBinary)) {
  console.error(`[smoke-mac-app] App binary not found: ${appBinary}`);
  process.exit(1);
}

function resolveSmokePath() {
  if (process.env.T3CODE_SMOKE_USE_CURRENT_PATH === "1") {
    return process.env.PATH || "";
  }
  const loginShell = process.env.SHELL || "/bin/zsh";
  const probed = NodeChildProcess.spawnSync(loginShell, ["-lc", 'printf "%s" "$PATH"'], {
    encoding: "utf8",
    timeout: 5000,
  });
  if (probed.status === 0 && probed.stdout.trim().length > 0) {
    return probed.stdout.trim();
  }
  return process.env.PATH || "";
}

function findExecutableOnPath(command, pathValue) {
  for (const dir of pathValue.split(":")) {
    if (!dir) continue;
    const candidate = NodePath.join(dir, command);
    try {
      NodeFS.accessSync(candidate, NodeFS.constants.X_OK);
      return candidate;
    } catch {}
  }
  return null;
}

function cloneFile(src, dst) {
  const cow = NodeChildProcess.spawnSync("cp", ["-c", src, dst], { stdio: "ignore" });
  if (cow.status === 0) return;
  // Use a child process for fallback copy too: opening/closing the DB in this process drops POSIX WAL locks held by roDb.
  const fallback = NodeChildProcess.spawnSync("cp", [src, dst], { encoding: "utf8" });
  if (fallback.status !== 0) {
    throw new Error(
      `Failed to copy ${src} to ${dst}: ${fallback.stderr?.trim() || `exit ${fallback.status}`}`,
    );
  }
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const server = NodeNet.createServer();
    server.unref();
    server.on("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const addr = server.address();
      if (!addr || typeof addr === "string") {
        server.close();
        reject(new Error("Failed to resolve ephemeral loopback port"));
        return;
      }
      const port = addr.port;
      server.close(() => resolve(port));
    });
  });
}

const activeChildPids = new Set();

function runBundledCli(args, { t3Home, env, timeoutMs }) {
  return new Promise((resolve, reject) => {
    const child = NodeChildProcess.spawn(appBinary, [serverEntry, ...args], {
      env: {
        ...env,
        ELECTRON_RUN_AS_NODE: "1",
        T3CODE_HOME: t3Home,
        T3CODE_TELEMETRY_ENABLED: "false",
        T3CODE_DISABLE_AUTO_UPDATE: "true",
      },
      stdio: ["ignore", "pipe", "pipe"],
      detached: true,
    });
    if (child.pid) activeChildPids.add(child.pid);
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    child.stdout.on("data", (chunk) => {
      stdout += chunk.toString();
    });
    child.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      timedOut = true;
      killProcessGroup(child.pid, "SIGTERM");
      setTimeout(() => killProcessGroup(child.pid, "SIGKILL"), 3000).unref();
    }, timeoutMs);
    timer.unref();
    child.on("error", (err) => {
      if (child.pid) activeChildPids.delete(child.pid);
      clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code, signal) => {
      if (child.pid) activeChildPids.delete(child.pid);
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

function killProcessGroup(pid, signal) {
  if (!pid) return;
  try {
    process.kill(-pid, signal);
  } catch {}
}

function buildSmokeSettings() {
  // Always enforce canonical registry mode without local/commandPath overrides so cold
  // ACP Registry resolution on Mac's network is exercised rather than bypassed.
  return {
    providerInstances: {
      acpRegistry_github_copilot: {
        driver: "acpRegistry",
        displayName: "GitHub Copilot",
        enabled: true,
        config: {
          source: "registry",
          agentId: "github-copilot-cli",
          distribution: "auto",
          enabled: true,
        },
      },
      codex: { driver: "codex", enabled: false },
      claudeAgent: { driver: "claudeAgent", enabled: false },
    },
  };
}

function normalizeVersion(raw) {
  return raw
    .trim()
    .replace(/^t3\s+v?/i, "")
    .replace(/^v/i, "");
}

function seedMigrationClone(migrateUserdataDir) {
  NodeFS.mkdirSync(migrateUserdataDir, { recursive: true });
  const liveDbPath = NodePath.join(liveT3Home, "userdata", "statev2.sqlite");
  const targetDb = NodePath.join(migrateUserdataDir, "statev2.sqlite");
  if (NodeFS.existsSync(liveDbPath)) {
    // SQLite stores -wal beside the resolved target of a symlinked DB.
    const liveDb = NodeFS.realpathSync(liveDbPath);
    const roDb = new NodeSqlite.DatabaseSync(liveDb, { readOnly: true });
    try {
      // Pin the WAL read-mark while cloning db + wal so live checkpoints cannot tear the copy.
      roDb.exec("BEGIN DEFERRED; SELECT 1 FROM sqlite_schema LIMIT 1;");
      cloneFile(liveDb, targetDb);
      if (NodeFS.existsSync(`${liveDb}-wal`)) {
        cloneFile(`${liveDb}-wal`, `${targetDb}-wal`);
      }
      roDb.exec("COMMIT;");
    } finally {
      roDb.close();
    }
    return { source: "live-clone", targetDb };
  }
  if (!NodeFS.existsSync(fixtureDb)) {
    throw new Error(`Neither live DB (${liveDb}) nor fixture DB (${fixtureDb}) exists.`);
  }
  cloneFile(fixtureDb, targetDb);
  return { source: "fixture", targetDb };
}

function clearPeerLinks(dbPath) {
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    const hasTable = db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'peer_environment_links'",
      )
      .get();
    if (hasTable) {
      db.exec("DELETE FROM peer_environment_links;");
    }
  } finally {
    db.close();
  }
}

function verifyMigratedDb(dbPath) {
  const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
  try {
    const check = db.prepare("PRAGMA quick_check(1)").get();
    const checkValue = check ? Object.values(check)[0] : null;
    if (checkValue !== "ok") {
      throw new Error(`PRAGMA quick_check failed: ${String(checkValue)}`);
    }
    const row = db
      .prepare("SELECT COUNT(*) AS count, MAX(migration_id) AS maxId FROM effect_sql_migrations")
      .get();
    if (!row || Number(row.count) <= 0) {
      throw new Error("effect_sql_migrations is empty after migration check.");
    }
    return { count: Number(row.count), maxId: Number(row.maxId) };
  } finally {
    db.close();
  }
}

function saveFailureDiagnostics(scratchRoot, failedStep, errorMessage, extraLogs) {
  const diagDir = NodePath.join(stateDir, "smoke-last");
  try {
    NodeFS.rmSync(diagDir, { recursive: true, force: true });
    NodeFS.mkdirSync(diagDir, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(diagDir, "error.txt"),
      `step=${failedStep}\n${errorMessage}\n`,
    );
    for (const [name, content] of Object.entries(extraLogs)) {
      if (content) {
        NodeFS.writeFileSync(NodePath.join(diagDir, name), content);
      }
    }
    const serverLog = NodePath.join(scratchRoot, "server.log");
    if (NodeFS.existsSync(serverLog)) {
      NodeFS.copyFileSync(serverLog, NodePath.join(diagDir, "server.log"));
    }
  } catch {}
}

async function main() {
  NodeFS.mkdirSync(stateDir, { recursive: true });
  // Place scratch under stateDir so APFS `cp -c` shares the same Data volume as ~/.t3.
  const scratchRoot = NodeFS.mkdtempSync(NodePath.join(stateDir, `.smoke.${process.pid}-`));
  const smokePath = resolveSmokePath();
  const baseEnv = {
    ...process.env,
    PATH: smokePath,
  };
  delete baseEnv.T3CODE_CLI_PATH;
  delete baseEnv.T3CODE_MAC_SWAP_SUPERVISED;

  const detectedCopilot =
    findExecutableOnPath("copilot", smokePath) ||
    findExecutableOnPath("github-copilot-cli", smokePath);
  console.log(
    `[smoke-mac-app] Starting Mac smoke gate for ${appPath} (host copilot: ${detectedCopilot ?? "none"})`,
  );

  let serverProc = null;
  let serverLogFd = null;
  let currentStep = "init";
  const extraLogs = {};

  let cleanedUp = false;
  const cleanupSync = () => {
    if (cleanedUp) return;
    cleanedUp = true;
    for (const pid of activeChildPids) {
      killProcessGroup(pid, "SIGTERM");
      killProcessGroup(pid, "SIGKILL");
    }
    activeChildPids.clear();
    if (serverLogFd !== null) {
      try {
        NodeFS.closeSync(serverLogFd);
      } catch {}
      serverLogFd = null;
    }
    NodeFS.rmSync(scratchRoot, { recursive: true, force: true });
  };
  const onSignal = (sig) => {
    cleanupSync();
    process.exit(sig === "SIGINT" ? 130 : 143);
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);

  try {
    // Step 1: Version check.
    currentStep = "version";
    const versionRes = await runBundledCli(["--version"], {
      t3Home: NodePath.join(scratchRoot, "version-home"),
      env: baseEnv,
      timeoutMs: 30_000,
    });
    if (versionRes.timedOut || versionRes.code !== 0) {
      extraLogs["version-stderr.log"] = versionRes.stderr;
      throw new Error(
        `--version failed (code=${versionRes.code}, timedOut=${versionRes.timedOut}): ${versionRes.stderr.trim()}`,
      );
    }
    const reportedVersion = versionRes.stdout.trim();
    if (expectVersion && normalizeVersion(reportedVersion) !== normalizeVersion(expectVersion)) {
      throw new Error(
        `Version mismatch: expected ${expectVersion}, got ${reportedVersion || "<empty>"}`,
      );
    }
    console.log(`[smoke-mac-app] Step 1/4 OK: version=${reportedVersion}`);

    // Step 2: Migrations-only check on read-mark-pinned live DB clone (zero server boot / zero peer calls).
    currentStep = "migrations";
    const migrateHome = NodePath.join(scratchRoot, "migrate-home");
    const seeded = seedMigrationClone(NodePath.join(migrateHome, "userdata"));
    clearPeerLinks(seeded.targetDb);
    const migRes = await runBundledCli(["environment", "list", "--json"], {
      t3Home: migrateHome,
      env: baseEnv,
      timeoutMs: migrationTimeoutMs,
    });
    if (migRes.timedOut || migRes.code !== 0) {
      extraLogs["migrations-stdout.log"] = migRes.stdout;
      extraLogs["migrations-stderr.log"] = migRes.stderr;
      throw new Error(
        `Migration check failed (code=${migRes.code}, timedOut=${migRes.timedOut}): ${migRes.stderr.trim()}`,
      );
    }
    const migStats = verifyMigratedDb(seeded.targetDb);
    console.log(
      `[smoke-mac-app] Step 2/4 OK: ${seeded.source} migrated cleanly (${migStats.count} migrations, head=${migStats.maxId})`,
    );

    // Step 3: Cold-cache Copilot ACP 1-turn check against isolated T3CODE_HOME.
    if (!skipAcpTurn) {
      currentStep = "acp-boot";
      const acpHome = NodePath.join(scratchRoot, "acp-home");
      const acpUserdata = NodePath.join(acpHome, "userdata");
      const smokeWorkspace = NodePath.join(scratchRoot, "workspace");
      NodeFS.mkdirSync(acpUserdata, { recursive: true });
      NodeFS.mkdirSync(smokeWorkspace, { recursive: true });
      if (NodeFS.existsSync(fixtureDb)) {
        cloneFile(fixtureDb, NodePath.join(acpUserdata, "statev2.sqlite"));
      }
      const smokeSettings = buildSmokeSettings();
      NodeFS.writeFileSync(
        NodePath.join(acpUserdata, "settings.json"),
        `${JSON.stringify(smokeSettings, null, 2)}\n`,
        { mode: 0o600 },
      );

      const gitInit = NodeChildProcess.spawnSync("git", ["init", "-q", smokeWorkspace], {
        env: baseEnv,
        encoding: "utf8",
      });
      if (gitInit.status !== 0) {
        throw new Error(`git init failed: ${gitInit.stderr.trim()}`);
      }

      const port = await getFreePort();
      const serverLogPath = NodePath.join(scratchRoot, "server.log");
      serverLogFd = NodeFS.openSync(serverLogPath, "w");
      serverProc = NodeChildProcess.spawn(
        appBinary,
        [
          serverEntry,
          "serve",
          "--mode",
          "desktop",
          "--host",
          "127.0.0.1",
          "--port",
          String(port),
          "--no-browser",
        ],
        {
          env: {
            ...baseEnv,
            ELECTRON_RUN_AS_NODE: "1",
            T3CODE_HOME: acpHome,
            T3CODE_TELEMETRY_ENABLED: "false",
            T3CODE_DISABLE_AUTO_UPDATE: "true",
          },
          stdio: ["ignore", serverLogFd, serverLogFd],
          detached: true,
        },
      );
      if (serverProc.pid) activeChildPids.add(serverProc.pid);

      let serverExited = null;
      serverProc.once("exit", (code, signal) => {
        serverExited = { code, signal };
      });

      const runtimeFile = NodePath.join(acpUserdata, "server-runtime.json");
      const bootDeadline = Date.now() + Math.min(turnTimeoutMs, 60_000);
      while (Date.now() < bootDeadline) {
        if (serverExited) {
          throw new Error(
            `Smoke server exited early (code=${serverExited.code}, signal=${serverExited.signal})`,
          );
        }
        if (NodeFS.existsSync(runtimeFile)) {
          break;
        }
        await NodeTimersPromises.setTimeout(250);
      }
      if (!NodeFS.existsSync(runtimeFile)) {
        throw new Error("Smoke server did not write server-runtime.json before boot timeout.");
      }

      currentStep = "acp-project-add";
      let projectAdded = false;
      let lastProjectErr = "";
      const projectDeadline = Date.now() + 30_000;
      while (Date.now() < projectDeadline) {
        if (serverExited) {
          throw new Error(
            `Smoke server exited during project add (code=${serverExited.code}, signal=${serverExited.signal})`,
          );
        }
        const addRes = await runBundledCli(
          ["project", "add", smokeWorkspace, "--title", "smoke-check"],
          {
            t3Home: acpHome,
            env: baseEnv,
            timeoutMs: 15_000,
          },
        );
        if (!addRes.timedOut && addRes.code === 0) {
          projectAdded = true;
          break;
        }
        lastProjectErr = addRes.stderr.trim() || addRes.stdout.trim();
        await NodeTimersPromises.setTimeout(500);
      }
      if (!projectAdded) {
        throw new Error(`t3 project add failed: ${lastProjectErr}`);
      }

      currentStep = "acp-copilot-turn";
      const overrideModel = process.env.T3CODE_SMOKE_MODEL?.trim();
      const threadArgs = [
        "thread",
        "start",
        smokeWorkspace,
        "Reply with the exact word PONG and do not call any tools.",
        "--provider",
        "acpRegistry_github_copilot",
        "--model",
        overrideModel || "default",
        "--wait",
        "--json",
      ];
      const turnRes = await runBundledCli(threadArgs, {
        t3Home: acpHome,
        env: baseEnv,
        timeoutMs: turnTimeoutMs,
      });
      extraLogs["turn-stdout.log"] = turnRes.stdout;
      extraLogs["turn-stderr.log"] = turnRes.stderr;
      if (turnRes.timedOut) {
        throw new Error(`Copilot ACP smoke turn timed out after ${turnTimeoutMs}ms`);
      }
      if (turnRes.code !== 0) {
        throw new Error(
          `Copilot ACP smoke turn exited ${turnRes.code}: ${turnRes.stderr.trim() || turnRes.stdout.trim()}`,
        );
      }
      let payload;
      try {
        payload = JSON.parse(turnRes.stdout.trim());
      } catch {
        throw new Error(
          `Copilot ACP smoke turn returned non-JSON output: ${turnRes.stdout.trim()}`,
        );
      }
      if (payload?.status !== "completed") {
        throw new Error(
          `Copilot ACP smoke turn did not complete (status=${String(payload?.status)}, error=${String(payload?.error ?? "none")})`,
        );
      }
      if (typeof payload?.reply !== "string" || !/\bPONG\b/i.test(payload.reply)) {
        throw new Error(
          `Copilot ACP smoke turn reply did not contain PONG: ${JSON.stringify(payload?.reply)}`,
        );
      }
      console.log(
        `[smoke-mac-app] Step 3/4 OK: Copilot ACP turn completed (model=${overrideModel || "default"}, reply=${JSON.stringify(payload.reply.trim().slice(0, 60))})`,
      );
    } else {
      console.log("[smoke-mac-app] Step 3/4 SKIPPED (--skip-acp-turn)");
    }

    // Step 4: Verify code signature was not dirtied by running from inside the bundle.
    currentStep = "codesign";
    if (process.env.T3CODE_SMOKE_SKIP_CODESIGN !== "1") {
      const verify = NodeChildProcess.spawnSync(
        "codesign",
        ["--verify", "--deep", "--strict", appPath],
        {
          env: baseEnv,
          encoding: "utf8",
        },
      );
      if (verify.status !== 0) {
        throw new Error(`Post-smoke codesign verify failed: ${verify.stderr.trim()}`);
      }
      console.log("[smoke-mac-app] Step 4/4 OK: codesign --verify --deep --strict passed");
    } else {
      console.log("[smoke-mac-app] Step 4/4 SKIPPED (T3CODE_SMOKE_SKIP_CODESIGN=1)");
    }

    console.log("[smoke-mac-app] Mac pre-swap smoke gate PASSED.");
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    console.error(`[smoke-mac-app] FAILED at step '${currentStep}': ${message}`);
    saveFailureDiagnostics(scratchRoot, currentStep, message, extraLogs);
    process.exitCode = 1;
  } finally {
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    for (const pid of activeChildPids) {
      killProcessGroup(pid, "SIGTERM");
    }
    if (activeChildPids.size > 0) {
      await NodeTimersPromises.setTimeout(500);
    }
    cleanupSync();
  }
}

await main();
