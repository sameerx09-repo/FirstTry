// One-command acceptance test: a mini-app project goes through the whole platform.
//
//   build -> deploy with a CI-style deploy token -> moderator approves -> developer publishes
//   -> catalog serves it -> signed Android runtime plays it -> live reload swaps dev builds
//
// It starts its own throwaway in-memory API on a free port (the emulator reaches it through
// `adb reverse`), so it never touches your dev database or a running dev API.
//
//   pnpm e2e:rentalflow                       full run, including the emulator
//   pnpm e2e:rentalflow:deploy                platform half only (no Android), seconds
//   --rentalflow <dir>   project to deploy (default: $RENTALFLOW_DIR or the sibling checkout)
//   --skip-build         deploy the project's existing output
//   --skip-android-build reuse the APKs already built
//   --all-native         run every native test class, not just RentalFlow + live reload
//   --no-emulator-start  fail instead of booting the project's emulator when no device is ready
//   --shutdown-emulator  stop the project's emulator when finished
//   --no-android         stop after the catalog check
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";

// spawn(..., { shell: true }) is needed for .cmd files on Windows; its notice is just noise here.
process.noDeprecation = true;
const repo = resolve(import.meta.dirname, "..");
const argv = process.argv.slice(2);
const flag = (name: string) => argv.includes(name);
const option = (name: string) => {
  const i = argv.indexOf(name);
  return i >= 0 ? argv[i + 1] : undefined;
};
for (const a of argv.filter((x) => x.startsWith("--")))
  if (
    ![
      "--rentalflow",
      "--skip-build",
      "--skip-android-build",
      "--all-native",
      "--no-emulator-start",
      "--shutdown-emulator",
      "--no-android",
    ].includes(a)
  ) {
    console.error("Unknown option " + a);
    process.exit(2);
  }

const win = process.platform === "win32";
const projectDir = resolve(
  option("--rentalflow") ??
    process.env.RENTALFLOW_DIR ??
    resolve(repo, "../RealEstateIntelligence/rentalflow/mobile-superapp"),
);
const load = (p: string) => import(pathToFileURL(resolve(repo, p)).href);
const tsx = resolve(
  repo,
  "packages/mini-cli/node_modules/.bin",
  win ? "tsx.CMD" : "tsx",
);
const adbPort = process.env.FIRSTTRY_ADB_PORT ?? "5039";
const NATIVE_CLASSES =
  "app.firsttry.host.RentalFlowTest,app.firsttry.host.LiveReloadTest,app.firsttry.host.NetworkAllowlistTest";

type Result = {
  name: string;
  status: "pass" | "fail" | "skip";
  ms: number;
  detail: string;
};
const results: Result[] = [];
const facts: Record<string, unknown> = {};
const cleanups: (() => Promise<void> | void)[] = [];

function run(
  command: string,
  args: string[],
  options: {
    cwd?: string;
    env?: NodeJS.ProcessEnv;
    echo?: boolean;
    shell?: boolean;
    timeoutMs?: number;
  } = {},
) {
  return new Promise<{ code: number | null; stdout: string; stderr: string }>(
    (done) => {
      const child = spawn(command, args, {
        cwd: options.cwd ?? repo,
        env: { ...process.env, ...options.env },
        shell: options.shell ?? false,
        windowsHide: true,
      });
      let stdout = "",
        stderr = "";
      const echo = (chunk: Buffer) =>
        options.echo === false
          ? undefined
          : process.stdout.write(
              String(chunk)
                .split("\n")
                .map((l, i, all) => (l || i < all.length - 1 ? "    " + l : l))
                .join("\n"),
            );
      child.stdout.on("data", (d) => {
        stdout += d;
        if (options.echo) echo(d);
      });
      child.stderr.on("data", (d) => {
        stderr += d;
        if (options.echo) echo(d);
      });
      const timer = options.timeoutMs
        ? setTimeout(() => child.kill(), options.timeoutMs)
        : undefined;
      child.on("close", (code) => {
        if (timer) clearTimeout(timer);
        done({ code, stdout, stderr });
      });
    },
  );
}

let apiBase = "";
let system: any;
async function http(
  path: string,
  method = "GET",
  body?: unknown,
  cookie = "",
  token = "",
) {
  const response = await fetch(apiBase + path, {
    method,
    headers: {
      ...(body === undefined ? {} : { "content-type": "application/json" }),
      "x-firsttry-request": "1",
      ...(cookie ? { cookie } : {}),
      ...(token ? { authorization: "Bearer " + token } : {}),
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  let data: any = text;
  try {
    data = JSON.parse(text);
  } catch {}
  if (!response.ok)
    throw new Error(
      `${method} ${path} -> ${response.status} ${data?.error ?? text}`,
    );
  return {
    data,
    cookie: response.headers
      .getSetCookie()
      .map((c) => c.split(";")[0])
      .join("; "),
  };
}

async function stage(name: string, fn: () => Promise<string | void>) {
  const started = Date.now();
  process.stdout.write(`\n▶ ${name}\n`);
  try {
    const detail = (await fn()) ?? "";
    results.push({ name, status: "pass", ms: Date.now() - started, detail });
    console.log(`  ✔ ${detail}`);
  } catch (error: any) {
    results.push({
      name,
      status: "fail",
      ms: Date.now() - started,
      detail: error.message,
    });
    console.log(`  ✖ ${error.message}`);
    throw error;
  }
}
function skip(name: string, why: string) {
  results.push({ name, status: "skip", ms: 0, detail: why });
  console.log(`\n▶ ${name}\n  – skipped: ${why}`);
}

async function gradle(tasks: string[]) {
  const jdk = existsSync(join(repo, ".local/tools"))
    ? readdirSync(join(repo, ".local/tools")).find((d) => d.startsWith("jdk-"))
    : undefined;
  const local = join(
    repo,
    ".local/tools/gradle-8.11.1/bin",
    win ? "gradle.bat" : "gradle",
  );
  const env: NodeJS.ProcessEnv = {
    GRADLE_USER_HOME: join(repo, ".local/gradle-home"),
    ...(jdk ? { JAVA_HOME: join(repo, ".local/tools", jdk) } : {}),
    ...(existsSync(join(repo, ".local/android-sdk"))
      ? { ANDROID_HOME: join(repo, ".local/android-sdk") }
      : {}),
    ...(win
      ? { JAVA_TOOL_OPTIONS: "-Djavax.net.ssl.trustStoreType=Windows-ROOT" }
      : {}),
  };
  const command = existsSync(local) ? local : "gradle";
  return run(
    win ? `"${command}"` : command,
    ["-p", "apps/android", ...tasks, "--console=plain", "--no-daemon", "-q"],
    { env, shell: win, timeoutMs: 15 * 60_000 },
  );
}

async function devicesReady() {
  const out = await run("node", ["scripts/adb.mjs", "devices"], {
    echo: false,
  });
  // `adb devices -l` appends columns (product:, transport_id:) after the state.
  return out.stdout
    .split(/\r?\n/)
    .some((line) => /^\S+\s+device(?:\s|$)/.test(line));
}

async function main() {
  await stage("Preflight", async () => {
    if (Number(process.versions.node.split(".")[0]) < 22)
      throw new Error("Node 22+ required");
    if (!existsSync(join(projectDir, "manifest.json")))
      throw new Error(
        `No manifest.json in ${projectDir}. Pass --rentalflow <dir> or set RENTALFLOW_DIR.`,
      );
    if (!existsSync(tsx))
      throw new Error("Run pnpm install first (mini-cli tsx missing).");
    if (!flag("--no-android")) {
      if (!win && !flag("--skip-android-build"))
        throw new Error(
          "Building the Android host from this script is Windows-only; use --skip-android-build.",
        );
    }
    facts.project = projectDir;
    return projectDir;
  });

  await stage("Start throwaway API (in-memory)", async () => {
    const { createApp } = await load("apps/api/src/app.ts");
    system = await createApp({ memory: true });
    await system.app.listen({ port: 0, host: "127.0.0.1" });
    const port = (system.app.server.address() as { port: number }).port;
    apiBase = `http://127.0.0.1:${port}/api/v1`;
    facts.apiPort = port;
    cleanups.push(() => system.app.close());
    return apiBase;
  });

  let deployToken = "",
    developerCookie = "",
    adminCookie = "";
  const { localPassword } = await load("apps/api/src/seeds.ts");
  await stage("Sign in and mint a CI deploy token", async () => {
    developerCookie = (
      await http("/auth/login", "POST", {
        email: "developer@firsttry.local",
        password: localPassword,
      })
    ).cookie;
    adminCookie = (
      await http("/auth/login", "POST", {
        email: "admin@firsttry.local",
        password: localPassword,
      })
    ).cookie;
    deployToken = (
      await http(
        "/developer/tokens",
        "POST",
        { name: "e2e-rentalflow", expiresInDays: 1 },
        developerCookie,
      )
    ).data.token;
    return "deploy token scope: previews + review requests only";
  });

  let deployment: any;
  await stage(
    "Deploy with the CLI (build, validate, upload, submit)",
    async () => {
      const work = mkdtempSync(join(tmpdir(), "ft-e2e-"));
      cleanups.push(() => rmSync(work, { recursive: true, force: true }));
      const result = await run(
        tsx,
        [
          resolve(repo, "packages/mini-cli/src/index.ts"),
          "deploy",
          projectDir,
          "--submit",
          "--no-qr",
          ...(flag("--skip-build") ? ["--skip-build"] : []),
        ],
        {
          cwd: work,
          shell: win,
          echo: true,
          env: {
            INIT_CWD: work,
            FIRSTTRY_API: apiBase,
            FIRSTTRY_TOKEN: deployToken,
            NODE_USE_SYSTEM_CA: process.env.NODE_USE_SYSTEM_CA ?? "",
          },
          timeoutMs: 5 * 60_000,
        },
      );
      if (result.code !== 0)
        throw new Error("CLI deploy failed (see output above)");
      deployment = JSON.parse(result.stdout.slice(result.stdout.indexOf("{")));
      if (deployment.slug !== "rentalflow")
        throw new Error(`Expected slug rentalflow, got ${deployment.slug}`);
      if (deployment.status !== "pending")
        throw new Error(`Expected pending review, got ${deployment.status}`);
      facts.deployment = {
        appId: deployment.appId,
        versionId: deployment.id,
        hash: deployment.hash,
        version: deployment.version,
      };
      return `v${deployment.version} ${String(deployment.hash).slice(0, 12)}… pending review`;
    },
  );

  await stage(
    "Moderator approves, developer publishes, catalog serves it",
    async () => {
      await http(
        `/admin/reviews/${deployment.id}/decision`,
        "POST",
        { decision: "approved", reason: "Automated end-to-end acceptance run" },
        adminCookie,
      );
      // A deploy token must not be able to publish, even for an approved version.
      let denied = false;
      try {
        await http(
          `/developer/apps/${deployment.appId}/release`,
          "POST",
          { versionId: deployment.id },
          "",
          deployToken,
        );
      } catch {
        denied = true;
      }
      if (!denied) throw new Error("Deploy token was allowed to publish");
      await http(
        `/developer/apps/${deployment.appId}/release`,
        "POST",
        { versionId: deployment.id },
        developerCookie,
      );
      const guest = (await http("/auth/guest", "POST", {})).cookie;
      const item = (await http("/catalog/rentalflow", "GET", undefined, guest))
        .data;
      if (item.version_id !== deployment.id)
        throw new Error(
          "Catalog serves a different version than the one deployed",
        );
      return "approved → published → visible to guests; deploy token cannot publish";
    },
  );

  if (flag("--no-android")) {
    skip("Android build / device / native tests", "--no-android");
    return;
  }

  if (flag("--skip-android-build"))
    skip("Build Android host and test APKs", "--skip-android-build");
  else
    await stage("Build Android host and test APKs", async () => {
      const built = await gradle(["assembleDebug", "assembleDebugAndroidTest"]);
      if (built.code !== 0)
        throw new Error(
          "Gradle build failed:\n" +
            (built.stdout + built.stderr).split("\n").slice(-15).join("\n"),
        );
      return "assembleDebug + assembleDebugAndroidTest";
    });

  await stage("Android device ready", async () => {
    if (await devicesReady()) return "device already connected";
    if (flag("--no-emulator-start"))
      throw new Error("No ready device and --no-emulator-start was given.");
    if (!win)
      throw new Error("No ready device. Start an emulator or connect a phone.");
    console.log(
      "  starting the project's emulator (headless; first boot takes a few minutes)...",
    );
    const started = await run(
      "powershell",
      [
        "-NoProfile",
        "-ExecutionPolicy",
        "Bypass",
        "-File",
        "scripts/emulator.ps1",
        "-Headless",
      ],
      { echo: true, timeoutMs: 10 * 60_000 },
    );
    if (started.code !== 0 || !(await devicesReady()))
      throw new Error("Emulator did not become ready");
    return "emulator started";
  });

  await stage(
    "Native tests: RentalFlow in the signed runtime + live reload",
    async () => {
      mkdirSync(join(repo, "output"), { recursive: true });
      const args = [
        "scripts/adb.mjs",
        "test",
        "--api-port",
        String(facts.apiPort),
        "--arg",
        "requireRentalflow=true",
      ];
      if (!flag("--all-native")) args.push("--class", NATIVE_CLASSES);
      const result = await run("node", args, {
        echo: false,
        timeoutMs: 15 * 60_000,
      });
      const text = result.stdout + result.stderr;
      const ok = /OK \((\d+) tests?\)/.exec(text);
      if (result.code !== 0 || !ok) {
        const failures = text
          .split("\n")
          .filter((l) => /^\d+\) |Error|FAIL/.test(l))
          .slice(0, 12)
          .join("\n");
        throw new Error(
          "Native instrumentation failed (output/android-instrumentation.txt):\n" +
            failures,
        );
      }
      const count = Number(ok[1]);
      if (!flag("--all-native") && count < 7)
        throw new Error(
          `Only ${count} native tests ran; expected RentalFlow (4) + live reload (1) + network allowlist (2).`,
        );
      facts.nativeTests = count;
      // Prove the device really used THIS throwaway API (a dev API may also be listening
      // on 3001): it must have recorded public sessions for the exact version we deployed.
      const seen = await system.db.query(
        "SELECT count(*)::int n FROM sessions WHERE version_id=$1 AND preview=false",
        [deployment.id],
      );
      if (!seen[0].n)
        throw new Error(
          "The throwaway API saw no sessions for the deployed version: the device is talking to a different API.",
        );
      const dev = await system.db.query(
        "SELECT count(*)::int n FROM versions WHERE dev=true",
      );
      facts.rentalflowSessions = seen[0].n;
      facts.devBuildsUploadedByDevice = dev[0].n;
      return `${count} native tests passed; ${seen[0].n} runtime sessions of the deployed bundle recorded by this API; ${dev[0].n} live-reload dev builds`;
    },
  );

  if (flag("--shutdown-emulator")) {
    const adb = join(
      repo,
      ".local/android-sdk/platform-tools",
      win ? "adb.exe" : "adb",
    );
    if (existsSync(adb))
      await run(adb, ["-P", adbPort, "emu", "kill"], { echo: false });
  }
}

const started = Date.now();
let failed = false;
try {
  await main();
} catch {
  failed = true;
} finally {
  for (const cleanup of cleanups.reverse())
    await Promise.resolve(cleanup()).catch(() => {});
}

const report = {
  when: new Date().toISOString(),
  ok: !failed,
  totalMs: Date.now() - started,
  facts,
  stages: results,
};
mkdirSync(join(repo, "output"), { recursive: true });
writeFileSync(
  join(repo, "output/e2e-rentalflow.json"),
  JSON.stringify(report, null, 2),
);
console.log("\n──────────────── e2e:rentalflow ────────────────");
for (const r of results)
  console.log(
    `${r.status === "pass" ? " PASS" : r.status === "fail" ? " FAIL" : " skip"}  ${(r.ms / 1000).toFixed(1).padStart(6)}s  ${r.name}`,
  );
console.log(
  `\n${failed ? "FAILED" : "PASSED"} in ${((Date.now() - started) / 1000).toFixed(0)}s  (report: output/e2e-rentalflow.json)`,
);
process.exit(failed ? 1 : 0);
