import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import {
  chmodSync,
  existsSync,
  lstatSync,
  readFileSync,
  readlinkSync,
  readdirSync,
  mkdtempSync,
  mkdirSync,
  statSync,
  writeFileSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, relative as relativePath } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import {
  selectChecks,
  execute,
  selectionMetadata,
  readDependencyInstallIdentity,
} from "./fork-check-selection.mjs";
import { runInNewContext } from "node:vm";

import { PUBLISH_WORKSPACES } from "./publish-release-packages.mjs";

const repoRoot = new URL("../", import.meta.url);
const ciWorkflowPath = new URL(".github/workflows/ci.yml", repoRoot);
const dockerWorkflowPath = new URL(".github/workflows/docker.yml", repoRoot);
const dockerfilePath = new URL("docker/base/Dockerfile", repoRoot);
const nixWorkflowPath = new URL(".github/workflows/nix.yml", repoRoot);
const desktopPackagesWorkflowPath = new URL(".github/workflows/desktop-packages.yml", repoRoot);
const filtersPath = new URL(".github/ci-paths.yml", repoRoot);
const serverTsconfigPath = new URL("packages/server/tsconfig.server.json", repoRoot);
const desktopPackagePath = new URL("packages/desktop/package.json", repoRoot);

function loadWorkflowYaml(relativeWorkflowPath) {
  return JSON.parse(
    execFileSync(
      "ruby",
      [
        "-ryaml",
        "-rjson",
        "-e",
        "puts JSON.generate(YAML.safe_load_file(ARGV[0], aliases: true))",
        relativeWorkflowPath,
      ],
      { cwd: repoRoot, encoding: "utf8" },
    ),
  );
}

// `optional` marks the jobs behind no check the `main` ruleset requires. ci.yml's
// `required` job summarizes all the others.
const gatedCiJobs = new Map([
  ["quality", { name: "quality", contracts: ["format", "quality", "relay", "sdk", "nix_hash"] }],
  ["sdk-tests-windows", { name: "sdk-tests (windows-latest)", contract: "sdk", optional: true }],
  ["typecheck", { name: "typecheck", contract: "typecheck" }],
  ["website-tests", { name: "website-tests", contract: "website", optional: true }],
  ["server-tests-ubuntu", { name: "server-tests (ubuntu-latest)", contracts: ["server", "hub"] }],
  ["server-tests-windows", { name: "server-tests (windows-latest)", contracts: ["server", "hub"] }],
  [
    "server-integration-windows",
    { name: "server-integration (windows-latest)", contract: "server" },
  ],
  [
    "server-tests-macos",
    { name: "server-tests (macos-latest, file observation)", contract: "server", optional: true },
  ],
  ["desktop-tests-ubuntu", { name: "desktop-tests (ubuntu-latest)", contract: "desktop" }],
  ["desktop-tests-windows", { name: "desktop-tests (windows-latest)", contract: "desktop" }],
  ["app-tests", { name: "app-tests", contract: "app" }],
  ["web-bundle", { name: "web-bundle", contract: "browser", optional: true }],
  ["playwright-1", { name: "playwright (shard 1/8)", contract: "browser" }],
  ["playwright-2", { name: "playwright (shard 2/8)", contract: "browser" }],
  ["playwright-3", { name: "playwright (shard 3/8)", contract: "browser" }],
  ["playwright-4", { name: "playwright (shard 4/8)", contract: "browser" }],
  ["playwright-5", { name: "playwright (shard 5/8)", contract: "browser" }],
  ["playwright-6", { name: "playwright (shard 6/8)", contract: "browser" }],
  ["playwright-7", { name: "playwright (shard 7/8)", contract: "browser" }],
  ["playwright-8", { name: "playwright (shard 8/8)", contract: "browser" }],
  ["cli-tests-1", { name: "cli-tests (shard 1/3)", contract: "cli" }],
  ["cli-tests-2", { name: "cli-tests (shard 2/3)", contract: "cli" }],
  ["cli-tests-3", { name: "cli-tests (shard 3/3)", contract: "cli" }],
]);

function jobBlocks(source) {
  const jobs = new Map();
  let currentJob;

  for (const line of (source.split("\njobs:\n")[1] ?? source).split("\n")) {
    const jobMatch = /^  ([a-z0-9_-]+):\s*$/.exec(line);
    if (jobMatch) {
      currentJob = jobMatch[1];
      jobs.set(currentJob, []);
      continue;
    }
    if (currentJob) jobs.get(currentJob).push(line);
  }
  return jobs;
}

function sourceStagingScript() {
  const wrapper = readFileSync(new URL("scripts/fork-build.sh", repoRoot), "utf8");
  return /python3 - "\$repo" "\$stage" <<'PY'\n([\s\S]*?)\nPY/.exec(wrapper)[1];
}

function triggerKeys(source) {
  const lines = source.split("jobs:", 1)[0].split("\n");
  const start = lines.indexOf("on:");
  if (start < 0) return [];
  const keys = [];
  for (const line of lines.slice(start + 1)) {
    if (/^[a-z]/.test(line)) break;
    const match = /^  ([a-z_]+):\s*$/.exec(line);
    if (match) keys.push(match[1]);
  }
  return keys;
}

function loadFilters(path) {
  const filters = {};
  let currentFilter;

  for (const line of readFileSync(path, "utf8").split("\n")) {
    const filterMatch = /^([a-z_]+):\s*$/.exec(line);
    if (filterMatch) {
      currentFilter = filterMatch[1];
      filters[currentFilter] = [];
      continue;
    }
    const patternMatch = /^  - "([^"]+)"\s*$/.exec(line);
    if (currentFilter && patternMatch) filters[currentFilter].push(patternMatch[1]);
  }
  return filters;
}

function filesUnder(relativeDirectory, predicate) {
  const directory = new URL(`${relativeDirectory}/`, repoRoot);
  return readdirSync(directory, { recursive: true, withFileTypes: true })
    .filter((entry) => entry.isFile())
    .map((entry) =>
      [relativeDirectory, relativePath(directory.pathname, entry.parentPath), entry.name]
        .filter(Boolean)
        .join("/")
        .replaceAll("\\", "/"),
    )
    .filter(predicate)
    .sort();
}

test("publication checks run independently of changed-file routing without credentials", () => {
  const workflow = readFileSync(ciWorkflowPath, "utf8");
  const publication = jobBlocks(workflow).get("publication")?.join("\n");
  assert.ok(publication);
  assert.doesNotMatch(publication, /^    (?:if|needs):/m);
  assert.match(publication, /contents: read/);
  assert.match(publication, /fetch-depth: 0/);
  assert.match(publication, /persist-credentials: false/);
  assert.match(publication, /check-publication\.sh snapshot/);
  assert.match(publication, /check-publication\.sh history --all/);
  assert.doesNotMatch(publication, /secrets\.|npm (?:ci|install)/);
});

test("publication policy inputs stay wired to the real inspector", () => {
  const python = spawnSync(
    "python3",
    [
      "-B",
      "-c",
      [
        "import importlib.util, json",
        'spec = importlib.util.spec_from_file_location("publication", "scripts/check-publication.py")',
        "publication = importlib.util.module_from_spec(spec)",
        "spec.loader.exec_module(publication)",
        "print(json.dumps(publication.INSPECTION_FILES))",
      ].join("\n"),
    ],
    { cwd: repoRoot, encoding: "utf8" },
  );
  assert.equal(python.status, 0, python.stderr);
  const inspectionFiles = JSON.parse(python.stdout);
  const driver = readFileSync(new URL("scripts/fork-build.mjs", repoRoot), "utf8");
  const driverBlock = /const inspectionPaths = \[([\s\S]*?)\]\.sort\(\);/.exec(driver)[1];
  const driverPaths = [...driverBlock.matchAll(/"([^"]+)"/g)].map((match) => match[1]).sort();
  assert.deepEqual(driverPaths, [...inspectionFiles].sort());

  const gitleaks = readFileSync(new URL(".gitleaks.toml", repoRoot), "utf8");
  assert.match(gitleaks, /^minVersion = "v8\.30\.1"$/m);
  assert.match(gitleaks, /^useDefault = true$/m);

  const scanner = JSON.parse(
    readFileSync(new URL("scripts/publication-scanner.json", repoRoot), "utf8"),
  );
  assert.match(scanner.image, /^ghcr\.io\/gitleaks\/gitleaks@sha256:[a-f0-9]{64}$/);

  const dockerignore = readFileSync(new URL(".dockerignore", repoRoot), "utf8").split("\n");
  for (const pattern of [
    ".env*",
    "**/.env*",
    "**/.ssh",
    "**/.aws/credentials",
    "**/.docker/config.json",
    "**/.claude/.credentials.json",
  ])
    assert.ok(dockerignore.includes(pattern), pattern);

  const hook = readFileSync(new URL("lefthook.yml", repoRoot), "utf8");
  assert.match(hook, /scripts\/check-publication\.sh staged/);
  assert.match(hook, /format:check:files/);
  const installer = readFileSync(new URL("scripts/install-publication-hook.sh", repoRoot), "utf8");
  assert.match(installer, /exec bash scripts\/check-publication\.sh staged/);
});

test("ASAR findings stay bound to the exact reviewed member and source line", () => {
  const result = spawnSync("python3", ["-B", "scripts/test-support/publication-asar-test.py"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(result.status, 0, result.stderr);
});

test("inherited workflows cannot publish or deploy from the workstation fork", () => {
  for (const path of filesUnder(".github/workflows", (candidate) => candidate.endsWith(".yml"))) {
    if (path.endsWith("/ci.yml")) continue;
    for (const [jobId, lines] of jobBlocks(readFileSync(new URL(path, repoRoot), "utf8"))) {
      assert.match(
        lines.join("\n"),
        /^    if: \$\{\{ github\.repository == 'getpaseo\/paseo'(?: \}\}| && \()/m,
        `${path}: ${jobId} must be restricted to the upstream repository`,
      );
    }
  }
});

test("every hosted workflow is manual-only and retains its jobs", () => {
  for (const path of filesUnder(".github/workflows", (candidate) => candidate.endsWith(".yml"))) {
    const source = readFileSync(new URL(path, repoRoot), "utf8");
    const keys = triggerKeys(source);
    assert.ok(keys.length > 0, `${path}: missing trigger`);
    for (const key of keys)
      assert.ok(
        ["workflow_call", "workflow_dispatch"].includes(key),
        `${path}: automatic trigger ${key}`,
      );
    assert.ok(jobBlocks(source).size > 0, `${path}: no jobs retained`);
  }
});

test("gated checks are statically named jobs with real job-level gating", () => {
  const workflowSource = readFileSync(ciWorkflowPath, "utf8");
  const jobs = jobBlocks(workflowSource);
  const trigger = workflowSource.split("jobs:", 1)[0];

  assert.match(trigger, /^  workflow_dispatch:\s*$/m);
  assert.doesNotMatch(trigger, /^  (?:push|pull_request|merge_group):/m);
  assert.doesNotMatch(workflowSource, /strategy:\s*\n\s+matrix:/);
  assert.doesNotMatch(workflowSource, /RUN_TESTS|Skip unaffected|No .* changes detected/);

  for (const [jobId, expected] of gatedCiJobs) {
    const job = jobs.get(jobId)?.join("\n");
    assert.ok(job, `missing static job ${jobId}`);
    assert.match(job, new RegExp(`^    name: ${expected.name.replace(/[()]/g, "\\$&")}$`, "m"));
    assert.match(job, /needs\.changes\.result == 'success'/);
    assert.match(job, /needs\.changes\.outputs\.full != 'false'/);
    for (const contract of expected.contracts ?? [expected.contract]) {
      assert.match(job, new RegExp(`needs\\.changes\\.outputs\\.${contract} != 'false'`));
    }
  }
});

test("the required job covers the jobs behind every required check", () => {
  const { jobs } = loadWorkflowYaml(".github/workflows/ci.yml");
  const requiredJobs = [...gatedCiJobs.keys()].filter((jobId) => !gatedCiJobs.get(jobId).optional);

  assert.deepEqual(jobs.required.needs.toSorted(), requiredJobs.toSorted());
  assert.deepEqual(
    Object.keys(jobs).toSorted(),
    // `publication` is the fork's independent source/history check; it has no
    // `needs` relationship with the upstream gate summary.
    [...gatedCiJobs.keys(), "changes", "required", "publication"].toSorted(),
    "every new job declares whether it is optional",
  );
  assert.equal(jobs.required.if, "${{ always() }}");

  // A failed upstream job makes success() false. A required job that skips then
  // would pass `required` without running.
  for (const jobId of requiredJobs) {
    const condition = /^\$\{\{ (.*!cancelled\(\).*) \}\}$/.exec(jobs[jobId].if);
    assert.ok(condition, `${jobId} needs !cancelled() to override the default success() check`);
    const runs = runInNewContext(condition[1], {
      needs: { changes: { result: "success", outputs: { compatibility: "true" } } },
      cancelled: () => false,
      success: () => false,
    });
    assert.equal(runs, true, `${jobId} must run after a failed upstream job`);
  }
});

test("the required job passes only when every need succeeded or was skipped", () => {
  const [step] = loadWorkflowYaml(".github/workflows/ci.yml").jobs.required.steps;
  assert.equal(step.env.NEEDS, "${{ toJSON(needs) }}");
  const passes = (...results) => {
    const needs = Object.fromEntries(results.map((result, index) => [`job-${index}`, { result }]));
    const env = { ...process.env, NEEDS: JSON.stringify(needs) };
    return spawnSync("bash", ["-e", "-c", step.run], { env }).status === 0;
  };

  assert.equal(passes("success", "skipped"), true);
  assert.equal(passes("skipped", "skipped"), true);
  assert.equal(passes("success", "failure"), false);
  assert.equal(passes("cancelled", "success"), false);
});

test("CI injects OpenRouter as its only provider inference secret", () => {
  const source = readFileSync(ciWorkflowPath, "utf8");
  const providerSecrets = new Set(
    [...source.matchAll(/secrets\.([A-Z0-9_]+)/g)]
      .map((match) => match[1])
      .filter((name) => /ANTHROPIC|CLAUDE|OPENAI|OPENROUTER|CODEX|GEMINI/.test(name)),
  );
  assert.deepEqual([...providerSecrets], ["OPENROUTER_API_KEY"]);
});

test("the workstation CI and inherited packaging workflows are manual-only", () => {
  const ci = readFileSync(ciWorkflowPath, "utf8").split("jobs:", 1)[0];
  assert.match(ci, /^  workflow_dispatch:/m);
  assert.doesNotMatch(ci, /^  (?:push|pull_request|merge_group):/m);

  const packages = readFileSync(
    new URL(".github/workflows/desktop-packages.yml", repoRoot),
    "utf8",
  );
  assert.deepEqual(triggerKeys(packages), ["workflow_dispatch"]);
});

test("manual scopes are isolated without retaining automatic trigger semantics", () => {
  const ci = readFileSync(ciWorkflowPath, "utf8");
  assert.match(
    ci,
    /^concurrency:\n  group: ci-\$\{\{ github\.workflow \}\}-\$\{\{ github\.ref \}\}-\$\{\{ inputs\.scope \}\}\n  cancel-in-progress: true$/m,
  );
  for (const workflowPath of [ciWorkflowPath, dockerWorkflowPath, nixWorkflowPath]) {
    let source = readFileSync(workflowPath, "utf8");
    // ci.yml's `required` job must outlive cancellation to report it as a failure.
    if (workflowPath === ciWorkflowPath) source = source.replace("    if: ${{ always() }}\n", "");
    assert.doesNotMatch(
      source,
      /\$\{\{\s*always\(\)/,
      "always() keeps jobs alive after concurrency cancellation; use !cancelled() for fail-open gating",
    );
  }
});

test("published npm packages declare and ship the repository license", () => {
  const rootManifest = JSON.parse(readFileSync(new URL("package.json", repoRoot), "utf8"));
  assert.match(rootManifest.scripts["release:publish"], /scripts\/publish-release-packages\.mjs/);
  assert.match(rootManifest.scripts["release:ship"], /^npm run release:push$/);
  assert.match(rootManifest.scripts["release:ship:beta"], /^npm run release:push$/);
  const workspaceArgs = PUBLISH_WORKSPACES.map((workspace) => `--workspace=${workspace}`);
  const packed = JSON.parse(
    execFileSync("npm", ["pack", "--dry-run", "--ignore-scripts", "--json", ...workspaceArgs], {
      cwd: repoRoot,
      encoding: "utf8",
    }),
  );
  const manifests = new Map(
    rootManifest.workspaces.map((workspace) => {
      const directory = new URL(`${workspace}/`, repoRoot);
      const manifest = JSON.parse(readFileSync(new URL("package.json", directory), "utf8"));
      return [manifest.name, { directory, manifest }];
    }),
  );
  const licenses = packed.map(({ name, files }) => ({
    name,
    license: manifests.get(name).manifest.license,
    files: files.filter((file) => file.path === "LICENSE").map((file) => file.path),
  }));
  assert.deepEqual(
    licenses,
    PUBLISH_WORKSPACES.map((workspace) => ({
      name: workspace,
      license: "Apache-2.0",
      files: ["LICENSE"],
    })),
  );
  const repositoryLicense = readFileSync(new URL("LICENSE", repoRoot), "utf8");
  for (const { name } of packed) {
    const { directory } = manifests.get(name);
    assert.equal(readFileSync(new URL("LICENSE", directory), "utf8"), repositoryLicense, name);
  }
});

test("focused contracts stay inside existing required checks", () => {
  const jobs = jobBlocks(readFileSync(ciWorkflowPath, "utf8"));
  const changes = jobs.get("changes")?.join("\n") ?? "";
  const server = jobs.get("server-tests-ubuntu")?.join("\n") ?? "";
  const desktop = jobs.get("desktop-tests-ubuntu")?.join("\n") ?? "";
  const cli = jobs.get("cli-tests-1")?.join("\n") ?? "";

  assert.match(changes, /scripts\/daemon-launch-contract\.test\.mjs/);
  assert.match(
    jobs.get("typecheck")?.join("\n") ?? "",
    /node --test scripts\/trace-daemon\.test\.mjs/,
    "the boolean typecheck gate runs the daemon trace contract",
  );
  for (const releaseContract of [
    "release-version-utils.test.mjs",
    "publish-release-packages.test.mjs",
    "push-current-release-tag.test.mjs",
    "reconcile-release.test.mjs",
  ])
    assert.match(changes, new RegExp(releaseContract.replaceAll(".", "\\.")), releaseContract);
  assert.doesNotMatch(changes, /Install dependencies|npm run build/);

  assert.match(server, /test:hub-cli-contract/);
  assert.match(server, /npm run test --workspace=@getpaseo\/server/);
  assert.ok(!jobs.has("hub-cli-contract"));

  assert.match(desktop, /PASEO_WEB_PLATFORM=electron npx expo export --platform web/);
  assert.match(desktop, /E2E_WEB_DIST_DIR: packages\/app\/dist/);
  assert.match(desktop, /test:e2e:renderer/);
  assert.match(desktop, /test:e2e:browser-tabs/);
  assert.match(desktop, /npm run test --workspace=@getpaseo\/desktop/);
  assert.ok(!jobs.has("desktop-browser-bridge"));
  assert.ok(!jobs.has("playwright-desktop"));
  assert.match(cli, /packages\/cli\/tests\/23-daemon-sigint-supervisor\.test\.ts --dev-watch/);
});

test("manual CI scopes preserve Linux coverage and make other platforms opt-in", () => {
  const jobs = jobBlocks(readFileSync(ciWorkflowPath, "utf8"));
  const changes = jobs.get("changes").join("\n");
  const disabled = { routing: "false", ci: "false", workspace: "false", quality: "false" };
  function output(name, { scope = "", filters = disabled } = {}) {
    const expression = new RegExp(`^      ${name}: \\$\\{\\{ (.+) \\}\\}$`, "m").exec(changes)[1];
    return runInNewContext(expression, {
      inputs: { scope },
      github: {},
      steps: { filter: { outputs: filters } },
    });
  }
  const ciOnly = {
    ...disabled,
    ci: "true",
    ci_files: '[".github/workflows/ci.yml"]',
    workspace: "true",
    workspace_files: '["scripts/ci-workflow.test.mjs"]',
    quality: "true",
    quality_files: '["scripts/ci-workflow.test.mjs"]',
  };
  assert.equal(output("full", { filters: ciOnly }), false);
  assert.equal(output("typecheck", { filters: ciOnly }), false);
  assert.equal(output("full"), false);
  for (const scope of ["full-linux", "compatibility"]) {
    assert.equal(output("full", { scope }), true);
    assert.equal(output("compatibility", { scope }), scope === "compatibility");
  }
  for (const filters of [
    {},
    { ...disabled, routing: "true" },
    { ...ciOnly, ci_files: '[".github/actions/setup/action.yml"]' },
    { ...ciOnly, workspace_files: '["scripts/ci-workflow.test.mjs","scripts/npm-retry.mjs"]' },
  ]) {
    assert.equal(output("full", { filters }), true);
  }
  assert.equal(output("typecheck", { filters: {} }), true);
  assert.equal(
    output("typecheck", {
      filters: { ...ciOnly, quality_files: '["packages/app/src/workspace.tsx"]' },
    }),
    true,
  );
  for (const jobId of [
    "sdk-tests-windows",
    "server-tests-windows",
    "server-integration-windows",
    "server-tests-macos",
    "desktop-tests-windows",
  ]) {
    const expression = /    if: \$\{\{ (.+) \}\}/.exec(jobs.get(jobId).join("\n"))[1];
    for (const compatibility of [undefined, "false", "true"]) {
      assert.equal(
        runInNewContext(expression, {
          needs: { changes: { result: "success", outputs: { full: "true", compatibility } } },
          cancelled: () => false,
        }),
        compatibility === "true",
        jobId,
      );
    }
  }
  assert.match(changes, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(changes, /list-files: json/);
});

test("manual affected CI requires and resolves an earlier comparison commit", () => {
  const workflow = readFileSync(ciWorkflowPath, "utf8");
  const script = workflow
    .match(/name: Resolve comparison base[\s\S]*?        run: \|\n([\s\S]*?)\n      - name:/)[1]
    .replace(/^          /gm, "");
  const scratch = mkdtempSync(join(tmpdir(), "paseo-ci-base-"));
  try {
    for (const [scope, base, accepted] of [
      ["affected", "", false],
      ["affected", "HEAD", false],
      ["affected", "not-a-real-comparison-ref", false],
      ["affected", "HEAD^", true],
      ["full-linux", "", true],
      ["compatibility", "", true],
      ["unknown", "", false],
    ]) {
      const output = join(scratch, "output");
      writeFileSync(output, "");
      const result = spawnSync("bash", ["-eu", "-c", script], {
        cwd: repoRoot,
        encoding: "utf8",
        env: {
          ...process.env,
          EVENT_NAME: "workflow_dispatch",
          SCOPE: scope,
          REQUESTED_BASE: base,
          PUSH_BASE: "",
          DEFAULT_BASE: "workstation",
          GITHUB_OUTPUT: output,
        },
      });
      assert.equal(result.status === 0, accepted, `${scope} ${base}: ${result.stderr}`);
      if (base === "HEAD^") assert.match(readFileSync(output, "utf8"), /^base=[0-9a-f]{40}\n$/);
    }
  } finally {
    rmSync(scratch, { recursive: true, force: true });
  }
});

test("ordinary CI keeps app tests without prebuilding Android modules", () => {
  const source = readFileSync(ciWorkflowPath, "utf8");
  const app = jobBlocks(source).get("app-tests").join("\n");
  assert.match(app, /npm run build:app-deps/);
  assert.match(app, /npm run test --workspace=@getpaseo\/app/);
  assert.doesNotMatch(source, /test:android|expo prebuild|gradlew|actions\/setup-java/);
});

test("server builds exclude test utilities at every domain depth", () => {
  const tsconfig = JSON.parse(readFileSync(serverTsconfigPath, "utf8"));
  assert.ok(tsconfig.exclude.includes("src/server/**/test-utils/**"));
  assert.ok(!tsconfig.exclude.includes("src/server/test-utils/**"));
});

test("PR routing declares stable behavior ownership", () => {
  const filters = loadFilters(filtersPath);
  assert.deepEqual(filters.routing, [".github/ci-paths.yml"]);
  for (const pattern of [
    ".mise.toml",
    "build/fork-linux/**",
    "fork-release.json",
    "package.json",
    "package-lock.json",
    "patches/**",
    "scripts/**",
    "vitest.config.ts",
  ])
    assert.ok(filters.workspace.includes(pattern), pattern);
  assert.ok(filters.ci.includes(".github/workflows/ci.yml"));
  assert.ok(filters.server.includes("packages/server/**"));
  assert.ok(filters.app.includes("packages/app/**"));
  assert.ok(filters.app.includes("packages/react-native-enriched-markdown/**"));
  assert.ok(filters.browser.includes("packages/app/e2e/browser/**"));
  assert.ok(filters.browser.includes("packages/react-native-enriched-markdown/**"));
  assert.ok(filters.desktop.includes("packages/desktop/**"));
  assert.ok(filters.sdk.includes("skills/paseo-plugin/**"));
  assert.ok(filters.cli.includes("packages/cli/**"));
  assert.ok(filters.cli.includes("packages/server/**"));
  assert.ok(filters.cli.includes("plugins/**"));
  assert.ok(filters.sdk.includes("packages/workflows/**"));
  assert.ok(filters.website.includes("packages/website/**"));

  const ids = (files) =>
    selectChecks({ custom: [], allLinux: false }, files).checks.map(([id]) => id);
  assert.ok(ids(["packages/app/src/chat/message.tsx"]).includes("app-tests"));
  assert.ok(ids([".github/ci-paths.yml"]).includes("workflow-contracts"));
  assert.ok(ids(["package-lock.json"]).includes("build-server"));
  assert.ok(ids(["packages/server/src/server/agent/agent-manager.ts"]).includes("server-tests"));
  assert.ok(ids(["skills/paseo-plugin/SKILL.md"]).includes("plugin-tests"));
  assert.ok(ids(["packages/react-native-enriched-markdown/src/index.tsx"]).includes("app-tests"));
  assert.ok(ids(["packages/website/src/home.tsx"]).includes("website-browser"));
  assert.ok(ids(["packages/workflows/src/index.ts"]).includes("workflows-tests"));
  assert.ok(ids(["scripts/trace-daemon.mjs"]).includes("trace-daemon-contract"));
  assert.deepEqual(ids(["docs/release.md"]), ["format"]);
});

test("cross-package invariants live in the suite that owns them", () => {
  const cliTests = filesUnder("packages/cli", (path) => path.endsWith(".test.ts"));
  assert.ok(cliTests.length > 0);
  for (const path of cliTests) {
    assert.doesNotMatch(
      readFileSync(new URL(path, repoRoot), "utf8"),
      /server\/src\/server\/test-utils/,
      path,
    );
  }

  const protocolWireCompatibility = new URL(
    "packages/protocol/src/messages.wire-compat.test.ts",
    repoRoot,
  );
  assert.match(readFileSync(protocolWireCompatibility, "utf8"), /wire schema compatibility/);
});

test("browser and desktop tests have exclusive, directory-owned suites", () => {
  const filters = loadFilters(filtersPath);
  const browserSpecs = filesUnder("packages/app/e2e", (path) => path.endsWith(".spec.ts"));
  const desktopSpecs = filesUnder("packages/desktop/e2e", (path) => path.endsWith(".spec.ts"));

  assert.ok(browserSpecs.length > 0);
  assert.ok(desktopSpecs.length > 0);
  assert.ok(browserSpecs.every((path) => path.startsWith("packages/app/e2e/browser/")));
  assert.ok(desktopSpecs.every((path) => path.startsWith("packages/desktop/e2e/")));

  const desktopPackage = JSON.parse(readFileSync(desktopPackagePath, "utf8"));
  assert.match(desktopPackage.scripts.test, /--exclude ["']e2e\/\*\*["']/);

  for (const path of browserSpecs) {
    assert.doesNotMatch(
      readFileSync(new URL(path, repoRoot), "utf8"),
      /paseoDesktop|injectDesktopBridge/,
    );
  }
  for (const path of desktopSpecs) {
    assert.ok(path.startsWith("packages/desktop/e2e/"));
  }

  const routingSource = readFileSync(filtersPath, "utf8");
  assert.doesNotMatch(routingSource, /desktop_bridge|playwright_desktop|browser-\*|browser-\*\//);
  assert.deepEqual(filters.desktop, [
    "packages/desktop/**",
    "packages/app/src/desktop/**",
    "packages/app/src/**/*.electron.{ts,tsx}",
    "packages/server/src/server/browser-tools/**",
    "packages/app/e2e/support/**",
    "packages/app/*config.{cjs,js,ts}",
    "packages/app/package.json",
  ]);
  assert.deepEqual(filters.browser, [
    "packages/server/src/server/agent/provider-snapshot-manager.ts",
    "packages/server/src/server/session/provider/provider-catalog-session.ts",
    "packages/client/src/compat/normalize-provider-models.ts",
    "packages/protocol/src/client-capabilities.ts",
    "packages/server/src/server/agent/provider-registry.ts",
    "packages/server/src/server/agent/agent-sdk-types.ts",
    "packages/server/src/server/agent/providers/codex-app-server-agent.ts",
    "packages/server/src/server/agent/providers/claude/agent.ts",
    "packages/server/src/server/agent/plugin-provider.ts",
    "packages/server/src/server/plugins/{index,managed-source,plugin-process,plugin-process-protocol,runtime}.ts",
    "packages/server/src/executable-resolution/**",
    "packages/plugin/src/server/provider.ts",
    "packages/app/src/!(desktop)/**",
    "packages/app/e2e/browser/**",
    "packages/app/e2e/support/**",
    "packages/app/assets/**",
    "packages/app/public/**",
    "packages/app/index.ts",
    "packages/app/*config.{cjs,js,ts}",
    "packages/app/package.json",
    "packages/react-native-enriched-markdown/**",
  ]);
});

test("Docker image installs the daemon closure traced from the lockfile tree", () => {
  const dockerfile = readFileSync(dockerfilePath, "utf8").replace(/\\\n/g, " ");
  const stages = dockerfile.split(/^FROM /m).slice(1);
  const finalStage = stages.at(-1);

  assert.doesNotMatch(dockerfile, /npm install\b/, "no install resolves dependencies afresh");
  assert.doesNotMatch(dockerfile, /npm pack\b|paseo-packs/, "no workspace tarballs");
  assert.match(dockerfile, /^RUN .*\bnpm ci\b/m, "dependencies come from package-lock.json");
  assert.match(
    dockerfile,
    /scripts\/trace-daemon\.mjs/,
    "the closure is traced like the Nix package",
  );
  const closureStage = stages.find((stage) => /\bAS closure\b/.test(stage.split("\n", 1)[0]));
  assert.ok(closureStage, "a closure stage assembles the runtime tree");
  assert.doesNotMatch(
    closureStage.split("\n", 1)[0],
    /--platform=\$BUILDPLATFORM/,
    "native packages resolve for the target architecture",
  );
  assert.doesNotMatch(finalStage, /\bnpm\b/, "the final stage never talks to the npm registry");
  assert.match(finalStage, /COPY --from=\S+ \/opt\/paseo \/opt\/paseo/);
  assert.match(finalStage, /\/usr\/local\/bin\/paseo\b/, "paseo is on PATH");
});

test("Docker checks build every published platform on a native runner without publishing", () => {
  const source = readFileSync(dockerWorkflowPath, "utf8");
  const jobs = jobBlocks(source);
  const build = jobs.get("build").join("\n");
  const publish = jobs.get("publish").join("\n");
  const platforms = /^  PLATFORMS: (.+)$/m.exec(source)[1].split(",");
  const targets = [...build.matchAll(/- platform: (\S+)\s+runner: (\S+)/g)];
  assert.deepEqual(
    targets.map(([, platform]) => platform),
    platforms,
  );
  for (const [, platform, runner] of targets) {
    assert.equal(runner.endsWith("-arm"), platform === "linux/arm64");
  }
  assert.match(build, /runs-on: \$\{\{ matrix.runner \}\}/);
  assert.match(build, /platforms: \$\{\{ matrix.platform \}\}/);
  assert.match(build, /fail-fast: false/);
  assert.match(build, /push: false/);
  assert.doesNotMatch(build, /setup-qemu|packages: write|push: true/);
  assert.match(publish, /platforms: \$\{\{ env.PLATFORMS \}\}/);
  assert.match(publish, /push: true/);
});

test("packaging workflows are manual-only without pull-request runners", () => {
  for (const workflowPath of [dockerWorkflowPath, nixWorkflowPath]) {
    const source = readFileSync(workflowPath, "utf8");
    const trigger = source.split("jobs:", 1)[0];
    assert.deepEqual(triggerKeys(source), ["workflow_dispatch"]);
    assert.doesNotMatch(trigger, /push:|pull_request:/);
    assert.doesNotMatch(source, /dorny\/paths-filter/);
  }
  const docker = readFileSync(dockerWorkflowPath, "utf8");
  assert.doesNotMatch(docker, /dorny\/paths-filter/);
  assert.match(
    docker,
    /group: docker-\$\{\{ github\.workflow \}\}-\$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.publish == 'true' && format\('publish-\{0\}', inputs\.paseo_version \|\| github\.run_id\) \|\| github\.ref \}\}/,
    "manual Docker release retries use their own concurrency group",
  );
  assert.match(
    docker,
    /cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' && !startsWith\(github\.ref, 'refs\/tags\/'\) && !\(github\.event_name == 'workflow_dispatch' && inputs\.publish == 'true'\) \}\}/,
    "Docker preserves main, tag and manual publish runs",
  );
  assert.equal(
    runInNewContext(/cancel-in-progress: \$\{\{ (.+) \}\}/.exec(docker)[1], {
      github: { ref: "refs/heads/main", event_name: "workflow_dispatch" },
      inputs: { publish: "false" },
      startsWith: (value, prefix) => value.startsWith(prefix),
    }),
    false,
    "main checks finish",
  );
  assert.equal(
    runInNewContext(/cancel-in-progress: \$\{\{ (.+) \}\}/.exec(docker)[1], {
      github: { ref: "refs/tags/v1.0.0", event_name: "push" },
      inputs: { publish: "true" },
      startsWith: (value, prefix) => value.startsWith(prefix),
    }),
    false,
    "tag publishes finish",
  );
  const dispatch = (publish) =>
    runInNewContext(/cancel-in-progress: \$\{\{ (.+) \}\}/.exec(docker)[1], {
      github: { ref: "refs/heads/release/1.0", event_name: "workflow_dispatch" },
      inputs: { publish },
      startsWith: (value, prefix) => value.startsWith(prefix),
    });
  assert.equal(dispatch("true"), false, "manual publishes finish");
  assert.equal(dispatch("false"), true, "a newer manual check supersedes the running one");
});

test("desktop packaging retains its upstream job changes without automatic triggers", () => {
  const ciTrigger = readFileSync(ciWorkflowPath, "utf8").split("jobs:", 1)[0];
  assert.doesNotMatch(ciTrigger, /^  (?:push|pull_request|merge_group):/m);

  const source = readFileSync(desktopPackagesWorkflowPath, "utf8");
  const trigger = source.split("jobs:", 1)[0];
  assert.deepEqual(triggerKeys(source), ["workflow_dispatch"]);
  assert.doesNotMatch(trigger, /push:|pull_request:/);
  assert.match(trigger, /^\s+cancel-in-progress: \$\{\{ github\.ref != 'refs\/heads\/main' \}\}$/m);
  assert.doesNotMatch(source, /dorny\/paths-filter/);
  for (const action of ["actions/checkout", "actions/setup-node", "actions/upload-artifact"]) {
    assert.match(source, new RegExp(`${action}@[0-9a-f]{40} # v\\d+\\.\\d+\\.\\d+`));
  }
});

test("stable iOS releases upload once and distribute to external testers before App Store review", () => {
  const source = readFileSync(
    new URL("packages/app/.eas/workflows/release-mobile.yml", repoRoot),
    "utf8",
  );
  const jobs = jobBlocks(source);
  const uploads = [...jobs.entries()].filter(
    ([, lines]) =>
      lines.some((line) => /^    type: (submit|testflight)$/.test(line)) &&
      lines.some((line) => line.includes("needs.build_ios.outputs.build_id")),
  );
  assert.equal(uploads.length, 1, "the iOS binary must be uploaded exactly once");
  const [distributionId, distributionLines] = uploads[0];
  const distribution = distributionLines.join("\n");
  assert.match(distribution, /^    type: testflight$/m);
  assert.match(distribution, /external_groups:\s*\n\s+- Paseo Beta/);
  assert.match(distribution, /^      submit_beta_review: true$/m);
  assert.match(distribution, /^      wait_processing_timeout_seconds: 3600$/m);

  const review = jobs.get("submit_ios_for_review").join("\n");
  assert.match(review, new RegExp(`needs: \\[build_ios, ${distributionId}\\]`));
  assert.match(review, /APP_VERSION="\$\{\{ needs\.build_ios\.outputs\.app_version \}\}"/);
  assert.match(
    review,
    /APP_BUILD_VERSION="\$\{\{ needs\.build_ios\.outputs\.app_build_version \}\}"/,
  );
  assert.match(review, /REPLACE_IN_REVIEW="false"/);
  assert.match(review, /bundle exec fastlane ios submit_review/);
});

test("iOS App Store review queue EAS workflows and Fastlane lanes stay wired and tested", () => {
  const resubmit = readFileSync(
    new URL("packages/app/.eas/workflows/resubmit-ios-review.yml", repoRoot),
    "utf8",
  );
  assert.match(
    resubmit,
    /replace_in_review:\s*\n\s+type: boolean\s*\n\s+required: false\s*\n\s+default: false/,
  );
  assert.match(resubmit, /export REPLACE_IN_REVIEW="\$\{\{ inputs\.replace_in_review \}\}"/);
  assert.match(resubmit, /bundle exec fastlane ios submit_review/);

  const status = readFileSync(
    new URL("packages/app/.eas/workflows/ios-review-status.yml", repoRoot),
    "utf8",
  );
  assert.match(status, /^  workflow_dispatch: \{\}$/m);
  assert.match(status, /bundle exec fastlane ios review_status/);

  const cancel = readFileSync(
    new URL("packages/app/.eas/workflows/cancel-ios-review.yml", repoRoot),
    "utf8",
  );
  assert.match(cancel, /expected_version:\s*\n\s+type: string\s*\n\s+required: false/);
  assert.match(cancel, /export EXPECTED_VERSION="\$\{\{ inputs\.expected_version \}\}"/);
  assert.match(cancel, /bundle exec fastlane ios cancel_review/);

  // Validate all EAS workflow YAML files with Ruby's built-in Psych YAML parser,
  // check Ruby syntax on Fastlane files, and run the Ruby unit test suite.
  for (const easWorkflowPath of [
    "packages/app/.eas/workflows/release-mobile.yml",
    "packages/app/.eas/workflows/nightly-ios.yml",
    "packages/app/.eas/workflows/resubmit-ios-review.yml",
    "packages/app/.eas/workflows/ios-review-status.yml",
    "packages/app/.eas/workflows/cancel-ios-review.yml",
  ]) {
    const parsed = loadWorkflowYaml(easWorkflowPath);
    assert.ok(
      parsed && typeof parsed === "object" && parsed.jobs && typeof parsed.jobs === "object",
      `Invalid YAML: ${easWorkflowPath}`,
    );
  }

  for (const rubyFile of [
    "packages/app/fastlane/Fastfile",
    "packages/app/fastlane/ios_review.rb",
    "packages/app/fastlane/ios_review_test.rb",
  ]) {
    const syntax = spawnSync("ruby", ["-c", rubyFile], { cwd: repoRoot, encoding: "utf8" });
    assert.equal(syntax.status, 0, syntax.stderr || syntax.stdout);
  }

  const unitTests = spawnSync("ruby", ["packages/app/fastlane/ios_review_test.rb"], {
    cwd: repoRoot,
    encoding: "utf8",
  });
  assert.equal(unitTests.status, 0, `${unitTests.stdout}\n${unitTests.stderr}`);
});

test("website tests run in their own website-gated job without blocking typecheck", () => {
  const jobs = jobBlocks(readFileSync(ciWorkflowPath, "utf8"));
  const typecheck = jobs.get("typecheck").join("\n");
  const website = jobs.get("website-tests").join("\n");

  assert.match(typecheck, /^    runs-on: ubuntu-24\.04$/m);
  assert.doesNotMatch(typecheck, /playwright|website-browser-debs|packages\/website/);

  assert.match(website, /^    runs-on: ubuntu-24\.04$/m);
  assert.match(website, /run: npm run build:protocol$/m);
  assert.match(website, /run: npx vitest run packages\/website\/src --bail=1$/m);
  assert.match(website, /run: npx playwright install chromium$/m);
  assert.match(website, /run: npm run test:e2e --workspace=@getpaseo\/website$/m);
  assert.match(website, /name: website-playwright-results/);
});

test("eight Playwright shards share one worker per private runner", () => {
  const source = readFileSync(ciWorkflowPath, "utf8");
  const jobs = jobBlocks(source);
  for (const id of gatedCiJobs.keys()) assert.ok(jobs.has(id), id);
  const webBundle = jobs.get("web-bundle")?.join("\n") ?? "";
  assert.match(webBundle, /^    needs: changes$/m);
  assert.match(
    webBundle,
    /cd packages\/app && PASEO_WEB_PROFILING=1 npx expo export --platform web/,
  );
  assert.match(webBundle, /name: e2e-build-outputs/);
  for (let shard = 1; shard <= 8; shard++) {
    const job = jobs.get(`playwright-${shard}`).join("\n");
    assert.match(job, /^    needs: \[changes, web-bundle\]$/m);
    assert.doesNotMatch(
      job,
      /needs\.web-bundle\.result == 'success'/,
      "required Playwright checks must fail rather than skip when web-bundle fails",
    );
    assert.match(job, new RegExp(`PLAYWRIGHT_SHARD: "${shard}/8"`));
    assert.match(job, new RegExp(`PLAYWRIGHT_ARTIFACT: "${shard}"`));
    assert.match(
      job,
      shard === 1 ? /steps: &playwright_test_steps/ : /steps: \*playwright_test_steps/,
    );
  }
  const shared = jobs.get("playwright-1").join("\n");
  assert.match(shared, /if: \$\{\{ needs\.web-bundle\.result != 'success' \}\}/);
  assert.match(shared, /E2E_WORKERS: "1"/);
  assert.match(shared, /E2E_WEB_DIST_DIR: packages\/app\/dist/);
  const weights = /PWTEST_SHARD_WEIGHTS: "([\d:]+)"/.exec(shared)[1].split(":").map(Number);
  assert.equal(weights.length, 8);
  assert.ok(weights.every((weight) => weight > 0));
  assert.match(shared, /npm run test:e2e --workspace=@getpaseo\/app -- --shard=/);

  // No Playwright-only result job. The ruleset names the shards directly; `required`
  // covers them but is not required. A fan-in job needs its own runner, and under
  // contention one queued 8m08s behind the last shard.
  assert.equal(jobs.has("playwright"), false);
});

test("quality preserves commands and routes each domain independently after failures", () => {
  const jobs = jobBlocks(readFileSync(ciWorkflowPath, "utf8"));
  const quality = jobs.get("quality").join("\n");
  assert.doesNotMatch(quality, /^\s+continue-on-error:/m);
  const commands = {
    format: ["npm run format:check"],
    quality: [
      "npm exec --no -- lockfile-lint --path package-lock.json --type npm --allowed-hosts npm --allowed-urls https://github.com/getpaseo/zod-aot/releases/download/v0.21.9-paseo.1/zod-aot-0.21.9-paseo.1.tgz --validate-https --validate-integrity",
      "npm run lint",
      "node --test scripts/oxlint/paseo-plugin.test.mjs",
    ],
    relay: ["npm run build:relay", "npm run test --workspace=@getpaseo/relay"],
    sdk: [
      "npm run build:relay && npm run build:client",
      "npm run build:plugin",
      "npm run test --workspace=@getpaseo/plugin",
      "npm run test --workspace=@getpaseo/protocol",
      "npm run test --workspace=@getpaseo/client",
      "npm run test --workspace=@getpaseo/highlight",
      "npm run build:workflows",
      "npm run test --workspace=@getpaseo/workflows",
      "npm run typecheck:examples --workspace=@getpaseo/client",
    ],
    nix_hash: ["./scripts/update-nix.sh --check"],
  };
  const checks = [...quality.matchAll(/        if: \$\{\{ (.+) \}\}\n        run: (.+)/g)];
  assert.deepEqual(
    checks.map(([, , command]) => command),
    Object.values(commands).flat(),
  );
  const domains = Object.keys(commands);
  function accepts(expression, outputs, { cancelled = false, installed = true } = {}) {
    // Prior checks have failed: success() is false. Explicit !cancelled() must
    // override Actions' default success condition so later domains still run.
    assert.match(expression, /!cancelled\(\)/);
    return runInNewContext(expression, {
      needs: { changes: { result: "success", outputs } },
      steps: { install: { outcome: installed ? "success" : "failure" } },
      cancelled: () => cancelled,
      success: () => false,
    });
  }
  const disabled = { full: "false", ...Object.fromEntries(domains.map((key) => [key, "false"])) };
  const jobCondition = /    if: \$\{\{ (.+) \}\}/.exec(quality)[1];
  assert.equal(accepts(jobCondition, disabled), false);
  for (const selected of domains) {
    const outputs = { ...disabled, [selected]: "true" };
    assert.equal(accepts(jobCondition, outputs), true);
    for (const [, expression, command] of checks) {
      assert.equal(accepts(expression, outputs), commands[selected].includes(command), command);
    }
  }
  for (const [, expression] of checks) {
    assert.equal(accepts(expression, { ...disabled, full: "true" }), true);
    assert.equal(accepts(expression, {}), true, "missing routing outputs fail open");
    assert.equal(accepts(expression, {}, { cancelled: true }), false);
    assert.equal(accepts(expression, {}, { installed: false }), false);
  }
  assert.equal(accepts(jobCondition, {}, { cancelled: true }), false);
});

test("plugin SDK tests run on real Windows", () => {
  const sdk = jobBlocks(readFileSync(ciWorkflowPath, "utf8")).get("sdk-tests-windows").join("\n");
  assert.match(sdk, /^    runs-on: windows-latest$/m);
  assert.match(sdk, /run: npm run test --workspace=@getpaseo\/plugin$/m);
  assert.doesNotMatch(sdk, /continue-on-error/);
});

test("Windows units and integration run independently with complete routed coverage", () => {
  const source = readFileSync(ciWorkflowPath, "utf8");
  const jobs = jobBlocks(source);
  const ubuntu = jobs.get("server-tests-ubuntu").join("\n");
  const windows = jobs.get("server-tests-windows").join("\n");
  const integration = jobs.get("server-integration-windows").join("\n");
  assert.match(ubuntu, /run: npm run test --workspace=@getpaseo\/server/);
  assert.match(windows, /run: npm run test:unit --workspace=@getpaseo\/server -- --shard=2\/2/);
  assert.doesNotMatch(windows, /run: npm run test(?: |:integration)/);
  assert.match(
    integration,
    /run: npm run test:unit --workspace=@getpaseo\/server -- --shard=1\/2$/m,
  );
  assert.doesNotMatch(integration, /server_plugin_tests|server_hub_contract/);
  for (const job of [windows, integration]) {
    assert.match(job, /^    needs: changes$/m, "both phases become eligible independently");
    assert.match(job, /^    runs-on: windows-latest$/m);
    assert.doesNotMatch(job, /continue-on-error|maxWorkers/);
    for (const step of [
      "server_capacity",
      "server_checkout",
      "server_node",
      "server_fetch",
      "server_install",
      "server_agent_clis",
      "server_build",
    ]) {
      assert.match(ubuntu, new RegExp(`&${step}\\b`));
      assert.match(job, new RegExp(`- \\*${step}\\b`));
    }
    assert.match(job, /env: \*server_test_env/);
  }
  assert.doesNotMatch(windows, /--exclude/);
  assert.match(windows, /- \*server_plugin_tests/);
  assert.match(windows, /- \*server_hub_contract/);
  assert.match(ubuntu, /run: npm run test --workspace=@getpaseo\/builtin-plugins/);
  assert.match(ubuntu, /run: npm run test:hub-cli-contract --workspace=@getpaseo\/server/);

  const scripts = JSON.parse(
    readFileSync(new URL("packages/server/package.json", repoRoot), "utf8"),
  ).scripts;
  assert.equal(scripts.test, "npm run test:unit && npm run test:integration");
  assert.equal(scripts["test:unit"], 'vitest run --fileParallelism --exclude "**/*.e2e.test.ts"');
  assert.equal(
    scripts["test:integration"],
    "npm run test:integration:files && npm run test:integration:named",
  );
  const files = scripts["test:integration:files"];
  assert.match(files, /^vitest run --fileParallelism --maxWorkers=3 [^&]+$/);
  assert.doesNotMatch(files, / -t /);
  assert.match(files, /src\/server\/provider-subagent-snapshots\.e2e\.test\.ts/);
  // Each vitest start costs about half a minute on Windows, so the
  // name-filtered files share one invocation and one combined filter.
  assert.equal(
    scripts["test:integration:named"],
    'vitest run --fileParallelism --maxWorkers=3 src/server/agent/providers/omp/history.e2e.test.ts src/server/daemon-e2e/git-operations.e2e.test.ts src/server/session.create-agent-worktree-autoarchive.e2e.test.ts src/server/agent/providers/opencode-bridge.local.e2e.test.ts src/server/daemon-e2e/relay-transport.e2e.test.ts src/server/agent/agent-mcp.e2e.test.ts src/server/plugins/agent-tools.e2e.test.ts -t "agent MCP protocol negotiation|merges into|creates a worktree and auto-archives both|versioned runtime|oversized attachments|connected hosts|password-protected daemon refuses|replays selected OMP history|changes the launch wrap|negotiates protected endpoint security"',
  );
  // Windows runs the file list minus explicit exclusions, so a new file runs there too.
  const windowsSteps = loadWorkflowYaml(".github/workflows/ci.yml").jobs[
    "server-integration-windows"
  ].steps;
  const windowsRun = windowsSteps.find((step) => step.name === "Run server integration tests").run;
  // Of the name-filtered tests, Windows runs the Git worktree merges and the OpenCode binaries.
  assert.equal(
    scripts["test:integration:named:windows"],
    'vitest run --fileParallelism src/server/daemon-e2e/git-operations.e2e.test.ts src/server/agent/providers/opencode-bridge.local.e2e.test.ts -t "merges into|versioned runtime"',
  );
  assert.deepEqual(
    windowsSteps.map((step) => step.run).filter((run) => run?.includes("test:integration")),
    [windowsRun, "npm run test:integration:named:windows --workspace=@getpaseo/server"],
  );
  const [windowsCommand, ...exclusions] = windowsRun.split(" --exclude ");
  assert.equal(windowsCommand, "npm run test:integration:files --workspace=@getpaseo/server --");
  assert.ok(exclusions.length > 0);
  const listed = new Set(files.split(" ").filter((arg) => arg.endsWith(".test.ts")));
  for (const exclusion of exclusions) {
    assert.match(exclusion, /^"[^"*]+"$/, "exclude one file by its path, not a pattern");
    assert.ok(listed.has(exclusion.slice(1, -1)), `${exclusion} is not an integration file`);
  }
  const serverConfig = readFileSync(new URL("packages/server/vitest.config.ts", repoRoot), "utf8");
  assert.doesNotMatch(serverConfig, /maxWorkers:\s*1\b/);

  function condition(job) {
    return /    if: \$\{\{ (.+) \}\}/.exec(job)[1];
  }
  function selected(expression, outputs, cancelled = false) {
    return runInNewContext(expression, {
      needs: { changes: { result: "success", outputs } },
      cancelled: () => cancelled,
    });
  }
  const unitCondition = condition(windows);
  const integrationCondition = condition(integration);
  const unitStep =
    /      - name: Run server unit tests \(shard 2\/2\)\n        if: \$\{\{ (.+) \}\}/.exec(
      windows,
    )[1];
  const hubStep =
    /      - &server_hub_contract\n        name: Run Hub CLI\/daemon contract\n        if: \$\{\{ (.+) \}\}/.exec(
      ubuntu,
    )[1];
  const pluginStep =
    /      - &server_plugin_tests\n        name: Run built-in plugin tests\n        if: \$\{\{ (.+) \}\}/.exec(
      ubuntu,
    )[1];
  for (const [outputs, units, integrations, hub] of [
    [{ full: "true", server: "false", hub: "false" }, true, true, false],
    [{ full: "false", server: "true", hub: "false" }, true, true, false],
    [{ full: "false", server: "false", hub: "true" }, true, false, true],
    [{ full: "false", server: "false", hub: "false" }, false, false, false],
    [{}, true, true, false],
  ]) {
    assert.equal(selected(unitCondition, { ...outputs, compatibility: "true" }), units);
    assert.equal(
      selected(integrationCondition, { ...outputs, compatibility: "true" }),
      integrations,
    );
    assert.equal(selected(unitStep, outputs), integrations);
    assert.equal(selected(pluginStep, outputs), integrations);
    assert.equal(selected(hubStep, outputs), hub);
    assert.equal(selected(unitCondition, outputs, true), false);
    assert.equal(selected(integrationCondition, outputs, true), false);
  }
});

test("desktop release creates release-manifests before entering it and uses the xcrun retry script", () => {
  const workflow = readFileSync(new URL(".github/workflows/desktop-release.yml", repoRoot), "utf8");
  assert.match(workflow, /scripts\/macos-xcrun-retry\.sh/);
  assert.match(workflow, /mkdir -p release-manifests\s*\n\s+cd release-manifests/);
});

test("desktop release stamps an 18-hour rollout on a tag push and by default on a manual run", () => {
  const workflow = readFileSync(new URL(".github/workflows/desktop-release.yml", repoRoot), "utf8");
  const manualRunDefault = /\n {6}rollout_hours:\n(?: {8}.*\n)*? {8}default: "(\d+)"/.exec(
    workflow,
  );
  const tagPushDefault =
    /\n {2}ROLLOUT_HOURS: \$\{\{.*inputs\.rollout_hours \|\| '(\d+)' \}\}/.exec(workflow);

  assert.equal(manualRunDefault?.[1], "18");
  assert.equal(tagPushDefault?.[1], "18");
});

test("macOS release xcrun wrapper retries transient stapling and notarization failures without rebuilding", async (t) => {
  const wrapperSource = readFileSync(new URL("scripts/macos-xcrun-retry.sh", repoRoot), "utf8");
  const networkLostError =
    'Error Domain=NSURLErrorDomain Code=-1005 "The network connection was lost."';
  const notaryTimeoutWithId =
    'Error: HTTPError(statusCode: nil, error: Error Domain=NSURLErrorDomain Code=-1001 "The request timed out." UserInfo={NSErrorFailingURLStringKey=https://appstoreconnect.apple.com/notary/v2/submissions/ee2872f3-65d9-49f7-b2b5-adcdfe2db6ba?})';
  const notaryOfflineWithId =
    'Error: HTTPError(statusCode: nil, error: Error Domain=NSURLErrorDomain Code=-1009 "The Internet connection appears to be offline." UserInfo={NSErrorFailingURLStringKey=https://appstoreconnect.apple.com/notary/v2/submissions/ee2872f3-65d9-49f7-b2b5-adcdfe2db6ba?})';
  const notaryUploadTimeout =
    'Error: HTTPError(statusCode: nil, error: Error Domain=NSURLErrorDomain Code=-1001 "The request timed out.")';
  const acceptedJson = JSON.stringify({
    id: "ee2872f3-65d9-49f7-b2b5-adcdfe2db6ba",
    message: "Successfully received submission info",
    status: "Accepted",
  });
  const invalidJson = JSON.stringify({
    id: "ee2872f3-65d9-49f7-b2b5-adcdfe2db6ba",
    message: "Submission invalid",
    status: "Invalid",
  });

  const cases = [
    {
      name: "stapler success",
      steps: [{ code: 0, output: "stapled" }],
      args: ["stapler", "staple", "-v", "Paseo signed.app"],
      expected: 0,
      expectedCalls: [["stapler", "staple", "-v", "Paseo signed.app"]],
      expectPattern: /stapled/,
    },
    {
      name: "stapler transient then success",
      steps: [
        { code: 68, output: networkLostError },
        { code: 0, output: "stapled" },
      ],
      args: ["stapler", "staple", "-v", "Paseo signed.app"],
      expected: 0,
      expectedCalls: [
        ["stapler", "staple", "-v", "Paseo signed.app"],
        ["stapler", "staple", "-v", "Paseo signed.app"],
      ],
      expectPattern: /stapled/,
    },
    {
      name: "stapler exhausted network retries",
      steps: [
        { code: 68, output: networkLostError },
        { code: 68, output: networkLostError },
        { code: 68, output: networkLostError },
        { code: 68, output: networkLostError },
      ],
      args: ["stapler", "staple", "-v", "Paseo signed.app"],
      expected: 68,
      expectedCalls: Array.from({ length: 4 }, () => [
        "stapler",
        "staple",
        "-v",
        "Paseo signed.app",
      ]),
      expectPattern: /network connection was lost/,
    },
    {
      name: "stapler non-network error is not retried",
      steps: [{ code: 68, output: "ticket not found" }],
      args: ["stapler", "staple", "-v", "Paseo signed.app"],
      expected: 68,
      expectedCalls: [["stapler", "staple", "-v", "Paseo signed.app"]],
      expectPattern: /ticket not found/,
    },
    {
      name: "notarytool switches to wait when polling fails after upload and emits clean JSON",
      steps: [
        { code: 1, output: notaryTimeoutWithId },
        { code: 1, output: notaryOfflineWithId },
        { code: 0, output: acceptedJson },
      ],
      args: [
        "notarytool",
        "submit",
        "/tmp/Paseo.zip",
        "--apple-id",
        "id",
        "--password",
        "pw",
        "--team-id",
        "team",
        "--wait",
        "--output-format",
        "json",
      ],
      expected: 0,
      expectedCalls: [
        [
          "notarytool",
          "submit",
          "/tmp/Paseo.zip",
          "--apple-id",
          "id",
          "--password",
          "pw",
          "--team-id",
          "team",
          "--wait",
          "--output-format",
          "json",
        ],
        [
          "notarytool",
          "wait",
          "ee2872f3-65d9-49f7-b2b5-adcdfe2db6ba",
          "--apple-id",
          "id",
          "--password",
          "pw",
          "--team-id",
          "team",
          "--output-format",
          "json",
        ],
        [
          "notarytool",
          "wait",
          "ee2872f3-65d9-49f7-b2b5-adcdfe2db6ba",
          "--apple-id",
          "id",
          "--password",
          "pw",
          "--team-id",
          "team",
          "--output-format",
          "json",
        ],
      ],
      expectCleanJson: true,
    },
    {
      name: "notarytool retries submit when upload fails before submission ID exists",
      steps: [
        { code: 1, output: notaryUploadTimeout },
        { code: 0, output: acceptedJson },
      ],
      args: [
        "notarytool",
        "submit",
        "/tmp/Paseo.zip",
        "--apple-id",
        "id",
        "--wait",
        "--output-format",
        "json",
      ],
      expected: 0,
      expectedCalls: [
        [
          "notarytool",
          "submit",
          "/tmp/Paseo.zip",
          "--apple-id",
          "id",
          "--wait",
          "--output-format",
          "json",
        ],
        [
          "notarytool",
          "submit",
          "/tmp/Paseo.zip",
          "--apple-id",
          "id",
          "--wait",
          "--output-format",
          "json",
        ],
      ],
      expectCleanJson: true,
    },
    {
      name: "notarytool deterministic Invalid rejection is never retried",
      steps: [{ code: 0, output: invalidJson }],
      args: [
        "notarytool",
        "submit",
        "/tmp/Paseo.zip",
        "--apple-id",
        "id",
        "--wait",
        "--output-format",
        "json",
      ],
      expected: 0,
      expectedCalls: [
        [
          "notarytool",
          "submit",
          "/tmp/Paseo.zip",
          "--apple-id",
          "id",
          "--wait",
          "--output-format",
          "json",
        ],
      ],
      expectCleanJson: true,
    },
    {
      name: "notarytool bad credentials error is never retried",
      steps: [{ code: 1, output: "Error: HTTP status code: 401. Invalid credentials." }],
      args: [
        "notarytool",
        "submit",
        "/tmp/Paseo.zip",
        "--apple-id",
        "id",
        "--wait",
        "--output-format",
        "json",
      ],
      expected: 1,
      expectedCalls: [
        [
          "notarytool",
          "submit",
          "/tmp/Paseo.zip",
          "--apple-id",
          "id",
          "--wait",
          "--output-format",
          "json",
        ],
      ],
      expectPattern: /Invalid credentials/,
    },
  ];
  for (const scenario of cases) {
    await t.test(scenario.name, () => {
      const directory = mkdtempSync(join(tmpdir(), "xcrun-retry-"));
      try {
        const statePath = join(directory, "state.json");
        const realXcrun = join(directory, "real-xcrun");
        const wrapperPath = join(directory, "xcrun");
        writeFileSync(wrapperPath, wrapperSource, { mode: 0o755 });
        writeFileSync(join(directory, "sleep"), "#!/bin/sh\nexit 0\n", { mode: 0o755 });
        writeFileSync(statePath, JSON.stringify({ steps: scenario.steps, calls: [] }));
        writeFileSync(
          realXcrun,
          `#!/usr/bin/env node
const fs = require("node:fs");
const state = JSON.parse(fs.readFileSync(process.env.XCRUN_STATE, "utf8"));
state.calls.push(process.argv.slice(2));
const next = state.steps.shift();
fs.writeFileSync(process.env.XCRUN_STATE, JSON.stringify(state));
if (!next) process.exit(99);
process.stdout.write(next.output + "\\n");
process.exit(next.code);
`,
          { mode: 0o755 },
        );
        const result = spawnSync("bash", [wrapperPath, ...scenario.args], {
          encoding: "utf8",
          env: {
            ...process.env,
            PASEO_REAL_XCRUN: realXcrun,
            XCRUN_STATE: statePath,
            PATH: `${directory}:${process.env.PATH}`,
          },
          timeout: 5000,
        });
        assert.equal(result.status, scenario.expected, result.stdout + result.stderr);
        const state = JSON.parse(readFileSync(statePath, "utf8"));
        assert.deepEqual(state.calls, scenario.expectedCalls);
        if (scenario.expectCleanJson) {
          // @electron/notarize merges stdout and stderr before calling JSON.parse.
          const parsed = JSON.parse((result.stdout + result.stderr).trim());
          assert.equal(parsed.id, "ee2872f3-65d9-49f7-b2b5-adcdfe2db6ba");
        }
        if (scenario.expectPattern) {
          assert.match(result.stdout + result.stderr, scenario.expectPattern);
        }
      } finally {
        rmSync(directory, { recursive: true, force: true });
      }
    });
  }
});

// GitHub retires macOS 14 on 2026-11-02; brownouts already reject these jobs.
test("workflows avoid retired macOS 14 runners", () => {
  for (const path of filesUnder(".github/workflows", (candidate) => /\.ya?ml$/.test(candidate))) {
    assert.doesNotMatch(
      readFileSync(new URL(path, repoRoot), "utf8"),
      /macos-14(?:-large|-xlarge)?\b/,
      path,
    );
  }
});

test("macOS jobs use latest runners while preserving release architectures", () => {
  for (const [workflow, jobId] of [
    [ciWorkflowPath, "server-tests-macos"],
    [nixWorkflowPath, "build-desktop-darwin"],
  ]) {
    assert.match(
      jobBlocks(readFileSync(workflow, "utf8")).get(jobId).join("\n"),
      /^    runs-on: macos-latest$/m,
    );
  }
  const release = readFileSync(new URL(".github/workflows/desktop-release.yml", repoRoot), "utf8");
  assert.match(release, /runner: macos-latest\n\s+electron_arch: arm64/);
  // GitHub has no standard macos-latest-intel alias; use the newest Intel image.
  assert.match(release, /runner: macos-26-intel\n\s+electron_arch: x64/);
});

test("Nix desktop packaging resolves the workspace-local builder", () => {
  const source = readFileSync(new URL("nix/desktop-package.nix", repoRoot), "utf8");
  const invocation = source.match(/^\s+([^\n]*electron-builder) \\\n/m)?.[1];
  assert.ok(invocation, "Nix invokes the desktop packaging tool");
  const directory = mkdtempSync(join(tmpdir(), "nix-builder-resolution-"));
  try {
    const desktop = join(directory, "packages/desktop");
    mkdirSync(join(desktop, "node_modules/.bin"), { recursive: true });
    mkdirSync(join(desktop, "node_modules/electron-builder"));
    writeFileSync(
      join(desktop, "node_modules/electron-builder/package.json"),
      JSON.stringify({
        name: "electron-builder",
        version: "1.0.0",
        bin: { "electron-builder": "../.bin/electron-builder" },
      }),
    );
    writeFileSync(
      join(directory, "package.json"),
      JSON.stringify({ private: true, workspaces: ["packages/desktop"] }),
    );
    writeFileSync(
      join(desktop, "package.json"),
      JSON.stringify({
        name: "desktop-fixture",
        private: true,
        devDependencies: { "electron-builder": "1.0.0" },
      }),
    );
    writeFileSync(
      join(desktop, "node_modules/.bin/electron-builder"),
      '#!/bin/sh\nprintf "workspace-builder\\n"\n',
      { mode: 0o755 },
    );
    const result = spawnSync("sh", ["-c", `${invocation} --version`], {
      cwd: desktop,
      encoding: "utf8",
    });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), "workspace-builder");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("local selection reuses routed contracts and keeps website checks independent", () => {
  const options = { custom: [], allLinux: false };
  const ids = (files) => selectChecks(options, files).checks.map(([id]) => id);
  assert.ok(ids(["packages/app/src/chat/message.tsx"]).includes("app-tests"));
  assert.ok(ids(["packages/app/src/chat/message.tsx"]).includes("app-browser"));
  assert.ok(!ids(["packages/app/src/chat/message.tsx"]).includes("website-browser"));
  assert.ok(ids(["packages/website/src/home.tsx"]).includes("website-browser"));
  assert.ok(!ids(["packages/website/src/home.tsx"]).includes("build-server"));
  assert.deepEqual(ids(["docs/release.md"]), ["format"]);
  assert.deepEqual(ids([]), []);
  const appChecks = ids(["packages/app/src/chat/message.tsx"]);
  assert.ok(appChecks.indexOf("generate-app-route-types") < appChecks.indexOf("typecheck-app"));
  assert.ok(appChecks.includes("generate-app-route-types"));
  const all = new Set(selectChecks({ ...options, allLinux: true }, []).checks.map(([id]) => id));
  for (const id of [
    "relay-tests",
    "plugin-tests",
    "server-tests",
    "cli-local",
    "cli-dev-watch",
    "app-browser",
    "desktop-lifecycle",
    "website-unit",
    "website-browser",
  ])
    assert.ok(all.has(id), id);
  const jobs = jobBlocks(readFileSync(ciWorkflowPath, "utf8"));
  assert.doesNotMatch(jobs.get("typecheck").join("\n"), /Run website tests|Verify website mockups/);
  assert.match(jobs.get("website-tests").join("\n"), /needs\.changes\.outputs\.website/);
});

test("local selection includes workflow contracts on mixed workflow/app edits", () => {
  const { checks } = selectChecks({ custom: [], allLinux: false }, [
    ".github/workflows/docker.yml",
    "packages/app/src/plugins/workspace-panels/panel.tsx",
  ]);
  const ids = new Set(checks.map(([id]) => id));
  assert.ok(ids.has("workflow-contracts"));
  assert.ok(ids.has("app-tests"));
  assert.ok(ids.has("app-browser"));
  assert.ok(!ids.has("website-browser"));
});

test("publication, ignore and hook policy inputs route without product fan-out", () => {
  for (const file of [
    ".dockerignore",
    ".gitleaks.toml",
    "lefthook.yml",
    "scripts/check-publication.py",
    "scripts/check-publication.sh",
    "scripts/install-publication-hook.sh",
    "scripts/publication-exceptions.json",
    "scripts/publication-pruned-files.json",
    "scripts/publication-scanner.json",
  ]) {
    const ids = new Set(
      selectChecks({ custom: [], allLinux: false }, [file]).checks.map(([id]) => id),
    );
    assert.ok(ids.has("workflow-contracts"), file);
    assert.ok(ids.has("publication-policy"), file);
    for (const unrelated of [
      "app-tests",
      "app-browser",
      "desktop-tests",
      "server-tests",
      "build-server",
    ])
      assert.ok(!ids.has(unrelated), `${file}: ${unrelated}`);
  }
  const mixedDocs = selectChecks({ custom: [], allLinux: false }, [
    ".github/workflows/nix.yml",
    "docs/testing.md",
  ]).checks.map(([id]) => id);
  assert.deepEqual(mixedDocs, ["runtime-dependency-contracts", "workflow-contracts", "format"]);
});

test("one changed browser spec selects that spec and its real preparation", () => {
  const spec = "packages/app/e2e/browser/plugin-file-panels.spec.ts";
  const { checks } = selectChecks({ custom: [], allLinux: false }, [spec]);
  const ids = new Set(checks.map(([id]) => id));
  assert.ok(ids.has("build-app-dependencies"));
  assert.ok(ids.has("build-server"));
  assert.ok(ids.has("install-browser-binaries"));
  assert.ok(ids.has("app-browser-focused"));
  assert.ok(!ids.has("app-tests"));
  assert.ok(!ids.has("app-browser"));
  assert.ok(!ids.has("typecheck-app"));
  assert.deepEqual(checks.find(([id]) => id === "app-browser-focused")[1], [
    "npm",
    "run",
    "test:e2e",
    "--workspace=@getpaseo/app",
    "--",
    "e2e/browser/plugin-file-panels.spec.ts",
  ]);
});

test("one changed app unit test selects the unit project", () => {
  const file = "packages/app/src/stores/draft-store/persistence.test.ts";
  const { checks } = selectChecks({ custom: [], allLinux: false }, [file]);
  const ids = new Set(checks.map(([id]) => id));
  assert.ok(ids.has("build-app-dependencies"));
  assert.ok(ids.has("app-unit-tests"));
  assert.ok(!ids.has("app-tests"));
  assert.ok(!ids.has("app-browser"));
  assert.ok(!ids.has("typecheck-app"));
  assert.deepEqual(checks.find(([id]) => id === "app-unit-tests")[1], [
    "npm",
    "run",
    "test",
    "--workspace=@getpaseo/app",
    "--",
    "--project",
    "unit",
    "src/stores/draft-store/persistence.test.ts",
    "--bail=1",
  ]);
});

test("one changed app bundler test selects the unit project", () => {
  const file = "packages/app/bundler/inline-requires.test.ts";
  const { checks } = selectChecks({ custom: [], allLinux: false }, [file]);
  const ids = new Set(checks.map(([id]) => id));
  assert.ok(ids.has("app-unit-tests"));
  assert.ok(!ids.has("app-tests"));
  assert.deepEqual(checks.find(([id]) => id === "app-unit-tests")[1], [
    "npm",
    "run",
    "test",
    "--workspace=@getpaseo/app",
    "--",
    "--project",
    "unit",
    "bundler/inline-requires.test.ts",
    "--bail=1",
  ]);
});

test("shared test inputs keep the broader browser and app suites", () => {
  const ids = new Set(
    selectChecks({ custom: [], allLinux: false }, [
      "packages/app/e2e/browser/plugin-file-panels.spec.ts",
      "packages/app/e2e/support/fixtures.ts",
    ]).checks.map(([id]) => id),
  );
  assert.ok(ids.has("app-browser"));
  assert.ok(ids.has("app-tests"));
  assert.ok(!ids.has("app-browser-focused"));
});

test("opt-in browser specs use their dedicated entrypoints", () => {
  for (const [spec, id, script] of [
    [
      "packages/app/e2e/browser/acp-permission-choices.real.spec.ts",
      "app-browser-real",
      "test:e2e:real",
    ],
    [
      "packages/app/e2e/browser/diff-performance.spec.ts",
      "app-browser-diff-performance",
      "test:e2e:diff-performance",
    ],
    [
      "packages/app/e2e/browser/agent-update-cost.spec.ts",
      "app-browser-agent-update-cost",
      "test:e2e:agent-update-cost",
    ],
  ]) {
    const { checks } = selectChecks({ custom: [], allLinux: false }, [spec]);
    const ids = new Set(checks.map(([entry]) => entry));
    assert.ok(ids.has(id), spec);
    assert.ok(!ids.has("app-browser-focused"), spec);
    assert.ok(checks.find(([entry]) => entry === id)[1].includes(script), spec);
  }
});

test("selected metadata makes unknown checks uncached and completes reusable prerequisites", () => {
  const checks = selectChecks({ custom: [], allLinux: true }, []).checks;
  const metadata = selectionMetadata(checks, "reports");
  const byId = new Map(metadata.map((check) => [check.id, check]));

  for (const id of [
    "dependency-patch-contract",
    "format",
    "lint",
    "lint-rule-tests",
    "typecheck-highlight",
    "workflow-contracts",
  ])
    assert.equal(byId.get(id).sourceOnly, true, id);
  assert.equal(byId.get("typecheck-plugin").sourceOnly, undefined);
  assert.equal(byId.get("typecheck-plugin").requires, undefined);

  assert.deepEqual(byId.get("package-protocol").requires, ["build-app-dependencies"]);
  assert.deepEqual(byId.get("package-client").requires, ["build-app-dependencies"]);
  assert.deepEqual(byId.get("package-server").requires, ["build-server"]);
  assert.deepEqual(byId.get("typecheck-desktop").requires, ["build-server"]);
  assert.deepEqual(byId.get("builtin-plugin-dist-contract").requires, ["build-app-dependencies"]);
  assert.equal(byId.get("build-plugin").preparation, true);
  assert.deepEqual(byId.get("build-plugin").outputs, ["packages/plugin/dist"]);
  for (const output of [
    "packages/client/dist",
    "packages/highlight/dist",
    "packages/plugin/dist",
    "packages/server/dist",
  ])
    assert.ok(byId.get("build-server").outputs.includes(output), output);
  assert.deepEqual(byId.get("generate-app-route-types").outputs, [
    "packages/app/.expo/types",
    "packages/app/expo-env.d.ts",
  ]);
  assert.deepEqual(byId.get("install-browser-binaries").outputs, ["/cache/playwright"]);

  assert.match(byId.get("server-tests").uncachedReason, /chained unit\/integration/);
  assert.match(byId.get("desktop-tests").uncachedReason, /no single owning report/);
  assert.match(byId.get("cli-local").uncachedReason, /no single machine report/);

  assert.equal(byId.get("app-browser").report.format, "playwright");
  assert.ok(byId.get("app-browser").argv.includes("--reporter=json"));
  assert.equal(byId.get("app-tests").report.format, "vitest");
  assert.deepEqual(byId.get("app-tests").argv, ["npm", "run", "test", "--workspace=@getpaseo/app"]);
  assert.equal(byId.get("app-tests").env.PASEO_APP_TEST_REPORT, byId.get("app-tests").report.path);
  assert.equal(byId.get("relay-tests").report.format, "vitest");
  assert.equal(byId.get("server-tests").report, undefined);
});

test("desktop typechecking cannot reuse a pass after its declaration build fails", () => {
  const selected = selectionMetadata(selectChecks({ custom: [], allLinux: true }, []).checks);
  const build = selected.find((check) => check.id === "build-server");
  const desktop = selected.find((check) => check.id === "typecheck-desktop");
  const directory = mkdtempSync(join(tmpdir(), "desktop-declarations-"));
  try {
    const result = join(directory, "result.json");
    const plan = {
      mode: "relevant",
      inputs: { sourceSnapshot: "source", dependencyInstallIdentity: "installed" },
      selected: [
        { ...build, argv: [process.execPath, "-e", "process.exit(1)"] },
        { ...desktop, argv: [process.execPath, "-e", "process.exit(0)"] },
      ],
      skipped: [],
    };
    assert.equal(execute(plan, result, { blockCache: join(directory, "blocks") }), 1);
    const record = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(record.selected.find((check) => check.id === desktop.id).result, "blocked");
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("mixed opt-in spec edits keep their dedicated runner beside the broad browser suite", () => {
  for (const [spec, id, script] of [
    [
      "packages/app/e2e/browser/acp-permission-choices.real.spec.ts",
      "app-browser-real",
      "test:e2e:real",
    ],
    [
      "packages/app/e2e/browser/diff-performance.spec.ts",
      "app-browser-diff-performance",
      "test:e2e:diff-performance",
    ],
    [
      "packages/app/e2e/browser/agent-update-cost.spec.ts",
      "app-browser-agent-update-cost",
      "test:e2e:agent-update-cost",
    ],
  ]) {
    const { checks } = selectChecks({ custom: [], allLinux: false }, [
      spec,
      "packages/app/e2e/support/fixtures.ts",
    ]);
    const ids = new Set(checks.map(([entry]) => entry));
    assert.ok(ids.has("app-browser"), spec);
    assert.ok(ids.has(id), spec);
    assert.ok(checks.find(([entry]) => entry === id)[1].includes(script), spec);
  }
});

test("broad Firefox selection installs Firefox plus Chromium, and website keeps WebKit", () => {
  const previous = process.env.E2E_BROWSER;
  process.env.E2E_BROWSER = "firefox";
  try {
    const appInstall = selectChecks({ custom: [], allLinux: false }, [
      "packages/app/src/chat/message.tsx",
    ]).checks.find(([id]) => id === "install-browser-binaries")[1];
    assert.ok(appInstall.includes("chromium"));
    assert.ok(appInstall.includes("firefox"));
    assert.ok(!appInstall.includes("webkit"));

    const websiteInstall = selectChecks({ custom: [], allLinux: false }, [
      "packages/website/src/home.tsx",
    ]).checks.find(([id]) => id === "install-browser-binaries")[1];
    assert.ok(websiteInstall.includes("chromium"));
    assert.ok(websiteInstall.includes("webkit"));
    assert.ok(!websiteInstall.includes("firefox"));

    const focusedInstall = selectChecks({ custom: [], allLinux: false }, [
      "packages/app/e2e/browser/plugin-file-panels.spec.ts",
    ]).checks.find(([id]) => id === "install-browser-binaries")[1];
    assert.deepEqual(focusedInstall.slice(-1), ["firefox"]);
  } finally {
    if (previous === undefined) delete process.env.E2E_BROWSER;
    else process.env.E2E_BROWSER = previous;
  }
});

test("local workflow contracts include upstream release helpers and CLI dev-watch coverage", () => {
  const workflow = selectChecks({ custom: [], allLinux: false }, [
    ".github/workflows/ci.yml",
  ]).checks.find(([id]) => id === "workflow-contracts")[1];
  for (const helper of [
    "scripts/release-version-utils.test.mjs",
    "scripts/publish-release-packages.test.mjs",
    "scripts/push-current-release-tag.test.mjs",
    "scripts/reconcile-release.test.mjs",
    "packages/react-native-enriched-markdown/cpp/highlight/resolve-highlight-config.test.mjs",
    "scripts/lib/minisign.test.mjs",
  ])
    assert.ok(workflow.includes(helper), helper);
  const validate = loadWorkflowYaml(".github/workflows/ci.yml").jobs.changes.steps.find(
    (step) => step.name === "Validate CI contracts",
  );
  assert.deepEqual(
    workflow.slice(workflow.indexOf("--test") + 1),
    validate.run.trim().split(/\s+/).slice(2),
    "the local contract command mirrors CI's contract list and order",
  );

  const checks = selectChecks({ custom: [], allLinux: false }, [
    "packages/cli/src/index.ts",
  ]).checks;
  const ids = checks.map(([id]) => id);
  assert.ok(ids.includes("cli-local"));
  assert.ok(ids.includes("cli-dev-watch"));
  assert.ok(ids.indexOf("cli-local") < ids.indexOf("cli-dev-watch"));
  assert.deepEqual(checks.find(([id]) => id === "cli-dev-watch")[1], [
    "node",
    "--import",
    "tsx",
    "packages/cli/tests/23-daemon-sigint-supervisor.test.ts",
    "--dev-watch",
  ]);
  const metadata = selectionMetadata(checks, "reports");
  const devWatch = metadata.find(({ id }) => id === "cli-dev-watch");
  assert.deepEqual(devWatch.requires, ["build-server"]);
  assert.equal(devWatch.report, undefined);
});

test("local full-Linux checks use the separately pinned check image", () => {
  const release = JSON.parse(readFileSync(new URL("fork-release.json", repoRoot), "utf8"));
  assert.match(release.builderImage, /^sha256:[0-9a-f]{64}$/);
  assert.match(release.checkBuilderImage, /^sha256:[0-9a-f]{64}$/);
  assert.notEqual(release.checkBuilderImage, release.builderImage);

  const dockerfile = readFileSync(new URL("build/fork-linux/Dockerfile", repoRoot), "utf8");
  const lockfile = JSON.parse(readFileSync(new URL("package-lock.json", repoRoot), "utf8"));
  const playwrightVersion = lockfile.packages["node_modules/playwright"].version;
  assert.match(dockerfile, /FROM package AS checks/);
  assert.match(dockerfile, /FROM package AS default/);
  assert.match(
    dockerfile,
    new RegExp(`io\\.paseo\\.check\\.playwright-version="${playwrightVersion}"`),
  );
  for (const input of [
    "@anthropic-ai/claude-code@2.1.326",
    "@openai/codex@0.105.0",
    "opencode-ai@1.19.5",
    "https://github.com/anomalyco/opencode/releases/download/v2.2.5/opencode-linux-x64.tar.gz",
    "09f44302c10fd036912f59c81fd1aef5df45dd06f649197f9dfc9bbe2a79614e",
    'io.paseo.check.opencode-v2-version="2.2.5"',
    "git-2.43.0.tar.xz",
    "gh_2.45.0_linux_amd64.deb",
    "libsoup-3.0-0",
    "libgtk-4-1",
    "libevent-2.1-7",
    "ruby ruby-minitest ruby-psych",
  ])
    assert.ok(dockerfile.includes(input), input);
  assert.match(
    dockerfile,
    /tar -xOf \/tmp\/opencode-v2\.tar\.gz opencode > \/opt\/paseo-opencode-v2\/opencode/,
  );
  assert.match(
    dockerfile,
    /ln -s \/opt\/paseo-opencode-v2\/opencode \/opt\/paseo-check-tools\/bin\/opencode-v2/,
  );
  assert.match(dockerfile, /test "\$\(opencode-v2 --version\)" = "opencode v2\.2\.5"/);

  const wrapper = readFileSync(new URL("scripts/fork-build.sh", repoRoot), "utf8");
  const buildDriver = readFileSync(new URL("scripts/fork-build.mjs", repoRoot), "utf8");
  assert.match(wrapper, /image_policy=checkBuilderImage/);
  assert.match(wrapper, /PASEO_BUILD_IMAGE_ROLE/);
  assert.match(buildDriver, /imageRole === "check"/);
  assert.match(buildDriver, /release\.checkBuilderImage/);

  const checks = selectChecks({ custom: [], allLinux: true }, []).checks;
  const browserInstalls = checks.filter(([id]) => id === "install-browser-binaries");
  assert.deepEqual(browserInstalls, [
    [
      "install-browser-binaries",
      ["npx", "--no-install", "playwright", "install", "chromium", "webkit"],
      [],
    ],
  ]);
  for (const changedFile of ["build/fork-linux/Dockerfile", "fork-release.json"])
    assert.ok(
      selectChecks({ custom: [], allLinux: false }, [changedFile]).checks.some(
        ([id]) => id === "build-server",
      ),
      changedFile,
    );

  const workflow = readFileSync(ciWorkflowPath, "utf8");
  for (const input of [
    "@anthropic-ai/claude-code@2.1.326",
    "@openai/codex@0.105.0",
    "opencode-ai@1.19.5",
  ])
    assert.ok(workflow.includes(input), input);
  const workflowJobs = jobBlocks(workflow);
  for (const provider of [
    "@anthropic-ai/claude-code@2.1.326",
    "@openai/codex@0.105.0",
    "opencode-ai@1.19.5",
  ])
    assert.ok(workflowJobs.get("playwright-1").join("\n").includes(provider), provider);
  for (const provider of ["@anthropic-ai/claude-code@2.1.326", "opencode-ai@1.19.5"])
    assert.ok(workflowJobs.get("server-tests-ubuntu").join("\n").includes(provider), provider);
  for (const provider of [
    "@anthropic-ai/claude-code@2.1.326",
    "@openai/codex@0.105.0",
    "opencode-ai@1.19.5",
  ])
    assert.ok(workflowJobs.get("cli-tests-1").join("\n").includes(provider), provider);
});

test("an unavailable selected check is incomplete and cannot masquerade as passing evidence", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-result-"));
  try {
    const result = join(directory, "result.json");
    assert.equal(
      execute(
        {
          inputs: {},
          skipped: [],
          selected: [
            {
              id: "missing-tool",
              argv: ["unavailable-command"],
              tools: ["paseo-test-tool-that-does-not-exist"],
            },
            { id: "available", argv: [process.execPath, "-e", "process.exit(0)"], tools: [] },
          ],
        },
        result,
      ),
      2,
    );
    const evidence = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(evidence.result, "incomplete");
    assert.deepEqual(
      evidence.selected.map((check) => check.result),
      ["unavailable", "passed"],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("local evidence uses block receipts and never reuses arbitrary custom commands", () => {
  const wrapper = readFileSync(new URL("scripts/fork-build.sh", repoRoot), "utf8");
  const selection = readFileSync(new URL("scripts/fork-check-selection.mjs", repoRoot), "utf8");
  assert.match(wrapper, /PASEO_CHECK_BLOCK_CACHE=\/block-cache/);
  assert.match(wrapper, /state_root\/check-blocks/);
  assert.doesNotMatch(wrapper, /all\(\.selected\[\]; \.result == "passed"\)/);
  assert.match(selection, /plan\.mode !== "custom"/);
  assert.match(selection, /!check\.preparation/);
  for (const option of [
    "PASEO_CHECK_CPUS",
    "PASEO_CHECK_MEMORY_MIB",
    "PASEO_CHECK_WORKERS",
    "NODE_OPTIONS",
  ])
    assert.ok(selection.includes(option));
});

test("a failed preparation blocks its consumers without stopping independent work", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-blocked-"));
  try {
    const result = join(directory, "result.json");
    const blockCache = join(directory, "blocks");
    assert.equal(
      execute(
        {
          mode: "relevant",
          inputs: {
            sourceSnapshot: "source",
            dependencyInstallIdentity: "dependencies",
            checkImage: "image",
            environment: {},
            resources: { workers: "4" },
          },
          skipped: [],
          selected: [
            {
              id: "failed-preparation",
              argv: [process.execPath, "-e", "process.exit(1)"],
              tools: [],
              preparation: true,
            },
            {
              id: "blocked-consumer",
              argv: [process.execPath, "-e", "process.exit(0)"],
              tools: [],
              requires: ["failed-preparation"],
            },
            { id: "independent", argv: [process.execPath, "-e", "process.exit(0)"], tools: [] },
          ],
        },
        result,
        { blockCache },
      ),
      1,
    );
    const evidence = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(evidence.result, "failed");
    assert.deepEqual(
      evidence.selected.map((check) => [check.id, check.result]),
      [
        ["failed-preparation", "failed"],
        ["blocked-consumer", "blocked"],
        ["independent", "passed"],
      ],
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("missing declared preparation output reruns the consumer and stays incomplete", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-output-"));
  try {
    const result = join(directory, "result.json");
    const blockCache = join(directory, "blocks");
    const marker = join(directory, "executions.txt");
    const plan = {
      mode: "relevant",
      inputs: {},
      skipped: [],
      selected: [
        {
          id: "output-preparation",
          argv: [process.execPath, "-e", "process.exit(0)"],
          tools: [],
          preparation: true,
          outputs: [join(directory, "missing-output")],
        },
        {
          id: "output-consumer",
          argv: [
            process.execPath,
            "-e",
            "require('fs').appendFileSync(process.argv[1], 'x')",
            marker,
          ],
          tools: [],
          requires: ["output-preparation"],
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 2);
    let evidence = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(evidence.selected[0].result, "passed");
    assert.equal(evidence.selected[0].outputsVerified, false);
    assert.equal(evidence.selected[1].result, "passed");
    assert.equal(evidence.selected[1].reusedFrom, undefined);
    assert.equal(readFileSync(marker, "utf8").length, 1);

    assert.equal(execute(plan, result, { blockCache }), 2);
    evidence = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(evidence.selected[1].reusedFrom, undefined);
    assert.equal(readFileSync(marker, "utf8").length, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("prerequisite without declared outputs reruns its consumer instead of caching it", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-no-output-"));
  try {
    const result = join(directory, "result.json");
    const blockCache = join(directory, "blocks");
    const marker = join(directory, "consumer-runs.txt");
    const plan = {
      mode: "relevant",
      inputs: {},
      skipped: [],
      selected: [
        {
          id: "uninventoried-preparation",
          argv: [process.execPath, "-e", "process.exit(0)"],
          tools: [],
          preparation: true,
        },
        {
          id: "uninventoried-consumer",
          argv: [
            process.execPath,
            "-e",
            "require('fs').appendFileSync(process.argv[1], 'x')",
            marker,
          ],
          tools: [],
          requires: ["uninventoried-preparation"],
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 2);
    assert.equal(JSON.parse(readFileSync(result, "utf8")).selected[1].reusedFrom, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("changed prerequisite output invalidates a consumer receipt at the reuse boundary", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-output-change-"));
  try {
    const result = join(directory, "result.json");
    const blockCache = join(directory, "blocks");
    const output = join(directory, "generated.txt");
    const control = join(directory, "control.txt");
    const marker = join(directory, "consumer-runs.txt");
    writeFileSync(control, "one");
    const plan = {
      mode: "relevant",
      inputs: {
        dependencyInstallIdentity: "install-generation-one",
      },
      skipped: [],
      selected: [
        {
          id: "mutable-preparation",
          argv: [
            process.execPath,
            "-e",
            "require('fs').writeFileSync(process.argv[1], require('fs').readFileSync(process.argv[2], 'utf8'))",
            output,
            control,
          ],
          tools: [],
          preparation: true,
          outputs: [output],
        },
        {
          id: "mutable-consumer",
          argv: [
            process.execPath,
            "-e",
            "require('fs').appendFileSync(process.argv[1], 'x')",
            marker,
          ],
          tools: [],
          requires: ["mutable-preparation"],
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 1);
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 1);
    assert.ok(JSON.parse(readFileSync(result, "utf8")).selected[1].reusedFrom);

    writeFileSync(control, "two");
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(output, "utf8"), "two");
    assert.equal(readFileSync(marker, "utf8").length, 2);
    assert.equal(JSON.parse(readFileSync(result, "utf8")).selected[1].reusedFrom, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("zero executed or all-skipped runner reports remain incomplete", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-report-"));
  try {
    const result = join(directory, "result.json");
    const vitestReport = join(directory, "vitest.json");
    const playwrightReport = join(directory, "playwright.json");
    const writeJson = (path, value) =>
      `require('fs').writeFileSync(process.argv[1], ${JSON.stringify(JSON.stringify(value))})`;
    const plan = {
      mode: "relevant",
      inputs: {},
      skipped: [],
      selected: [
        {
          id: "all-skipped-vitest",
          argv: [
            process.execPath,
            "-e",
            writeJson(vitestReport, {
              numPassedTests: 0,
              numFailedTests: 0,
              numPendingTests: 2,
            }),
            vitestReport,
          ],
          tools: [],
          report: { format: "vitest", path: vitestReport },
        },
        {
          id: "zero-expected-playwright",
          argv: [
            process.execPath,
            "-e",
            writeJson(playwrightReport, { stats: { expected: 0, skipped: 1 } }),
            playwrightReport,
          ],
          tools: [],
          report: { format: "playwright", path: playwrightReport },
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache: join(directory, "blocks") }), 2);
    const evidence = JSON.parse(readFileSync(result, "utf8"));
    assert.deepEqual(
      evidence.selected.map((check) => [check.id, check.result]),
      [
        ["all-skipped-vitest", "incomplete"],
        ["zero-expected-playwright", "incomplete"],
      ],
    );
    assert.match(evidence.selected[0].reason, /no test case ran and passed/);
    assert.match(evidence.selected[1].reason, /no test case ran and passed/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a stale passing report plus exit 0 does not count as a test result", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-stale-report-"));
  try {
    const result = join(directory, "result.json");
    const report = join(directory, "stale.json");
    writeFileSync(
      report,
      JSON.stringify({ numPassedTests: 4, numFailedTests: 0, numPendingTests: 0 }),
    );
    assert.equal(
      execute(
        {
          mode: "relevant",
          inputs: {},
          skipped: [],
          selected: [
            {
              id: "stale-report",
              argv: [process.execPath, "-e", "process.exit(0)"],
              tools: [],
              report: { format: "vitest", path: report },
            },
          ],
        },
        result,
        { blockCache: join(directory, "blocks") },
      ),
      2,
    );
    const evidence = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(evidence.selected[0].result, "incomplete");
    assert.match(evidence.selected[0].reason, /test report is missing/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("accepted report bytes survive working-report overwrite and reject tampering on reuse", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-report-reuse-"));
  try {
    const result = join(directory, "result.json");
    const report = join(directory, "report.json");
    const marker = join(directory, "executions.txt");
    const blockCache = join(directory, "blocks");
    const writeReport = (path, passed) =>
      `require('fs').writeFileSync(process.argv[1], ${JSON.stringify(
        JSON.stringify({ numPassedTests: passed, numFailedTests: 0, numPendingTests: 0 }),
      )})`;
    const plan = {
      mode: "relevant",
      inputs: { sourceSnapshot: "source" },
      skipped: [],
      selected: [
        {
          id: "reported",
          argv: [
            process.execPath,
            "-e",
            `require('fs').appendFileSync(process.argv[2], 'x'); ${writeReport(report, 1)}`,
            report,
            marker,
          ],
          tools: [],
          report: { format: "vitest", path: report },
          sourceOnly: true,
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 1);

    writeFileSync(
      report,
      JSON.stringify({ numPassedTests: 0, numFailedTests: 0, numPendingTests: 1 }),
    );
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 1);
    assert.ok(JSON.parse(readFileSync(result, "utf8")).selected[0].reusedFrom);

    const preserved = readdirSync(blockCache).find((name) => name.endsWith(".report.json"));
    assert.ok(preserved);
    writeFileSync(join(blockCache, preserved), JSON.stringify({ numPassedTests: 99 }));
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 2);
    assert.equal(JSON.parse(readFileSync(result, "utf8")).selected[0].reusedFrom, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("fresh reports for one block preserve every previously referenced report", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-report-history-"));
  try {
    const result = join(directory, "result.json");
    const report = join(directory, "report.json");
    const counter = join(directory, "counter.txt");
    const blockCache = join(directory, "blocks");
    const plan = {
      mode: "relevant",
      inputs: { sourceSnapshot: "source" },
      skipped: [],
      selected: [
        {
          id: "reported",
          argv: [
            process.execPath,
            "-e",
            `
          const fs = require('fs');
          const count = fs.existsSync(process.argv[2]) ? Number(fs.readFileSync(process.argv[2], 'utf8')) + 1 : 1;
          fs.writeFileSync(process.argv[2], String(count));
          fs.writeFileSync(process.argv[1], JSON.stringify({ numPassedTests: count, numFailedTests: 0 }));
        `,
            report,
            counter,
          ],
          sourceOnly: true,
          report: { format: "vitest", path: report },
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    const first = JSON.parse(readFileSync(result, "utf8")).selected[0];
    const firstBytes = readFileSync(first.report.preserved);
    rmSync(join(blockCache, `${first.blockKey}.json`));
    assert.equal(execute(plan, result, { blockCache }), 0);
    const second = JSON.parse(readFileSync(result, "utf8")).selected[0];
    assert.equal(second.blockKey, first.blockKey);
    assert.notEqual(second.report.preserved, first.report.preserved);
    assert.deepEqual(readFileSync(first.report.preserved), firstBytes);
    assert.equal(JSON.parse(readFileSync(second.report.preserved, "utf8")).numPassedTests, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("a failed reinstall cannot retain an earlier successful install marker", () => {
  const wrapper = readFileSync(new URL("scripts/fork-build.sh", repoRoot), "utf8");
  const installers = new Map(
    [...wrapper.matchAll(/bash -euc '([\s\S]*?)'\s*(?:2>&1|bash)/g)]
      .map((match) => match[1])
      .filter((body) => body.includes("npm ci"))
      .map((body) => [body.includes("mode=$1") ? "package" : "check", body]),
  );
  for (const name of ["check", "package"]) {
    assert.ok(installers.has(name), `missing ${name} installer fixture`);
    const directory = mkdtempSync(join(tmpdir(), `failed-${name}-install-`));
    try {
      writeFileSync(join(directory, ".fork-dependencies"), "input-key\nold-generation\n");
      writeFileSync(join(directory, "fail-install"), "");
      const boundary = `
        python3() {
          if [[ $1 == scripts/check-runtime-dependencies.py ]]; then return 0; fi
          command python3 "$@"
        }
        node() { printf '%s\\n' input-key; }
        npm() {
          if [[ $1 == ci ]]; then
            mkdir -p node_modules
            printf '%s\\n' ci >> attempts
            [[ ! -f fail-install ]] || return 17
          fi
        }
      `;
      const run = () =>
        spawnSync("bash", ["-euc", boundary + installers.get(name), "bash", "baseline"], {
          cwd: directory,
          encoding: "utf8",
        });
      assert.equal(run().status, 17);
      assert.equal(existsSync(join(directory, "node_modules")), true);
      assert.equal(existsSync(join(directory, ".fork-dependencies")), false);
      rmSync(join(directory, "fail-install"));
      const retry = run();
      assert.equal(retry.status, 0, retry.stderr);
      const marker = readFileSync(join(directory, ".fork-dependencies"), "utf8").trim().split("\n");
      assert.equal(marker[0], "input-key");
      assert.notEqual(marker[1], "old-generation");
      assert.equal(run().status, 0);
      assert.equal(readFileSync(join(directory, "attempts"), "utf8"), "ci\nci\n");
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  }
});

test("identical inputs reuse a passed block while changed inputs rerun it", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-reuse-"));
  try {
    const result = join(directory, "result.json");
    const marker = join(directory, "executions.txt");
    const blockCache = join(directory, "blocks");
    const plan = {
      mode: "relevant",
      inputs: {
        sourceSnapshot: "source",
        dependencyInstallIdentity: "dependencies",
        checkImage: "image",
        environment: {},
        resources: { workers: "4" },
      },
      skipped: [],
      selected: [
        {
          id: "reusable",
          argv: [
            process.execPath,
            "-e",
            "require('fs').appendFileSync(process.argv[1], 'x')",
            marker,
          ],
          tools: [],
          sourceOnly: true,
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 1);
    assert.ok(JSON.parse(readFileSync(result, "utf8")).selected[0].reusedFrom);
    const changed = {
      ...plan,
      inputs: { ...plan.inputs, resources: { workers: "8" } },
    };
    assert.equal(execute(changed, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 2);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("unknown checks without source-only metadata or prerequisites are not reused", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-unknown-"));
  try {
    const result = join(directory, "result.json");
    const marker = join(directory, "executions.txt");
    const blockCache = join(directory, "blocks");
    const plan = {
      mode: "relevant",
      inputs: {},
      skipped: [],
      selected: [
        {
          id: "unknown-check",
          argv: [
            process.execPath,
            "-e",
            "require('fs').appendFileSync(process.argv[1], 'x')",
            marker,
          ],
          tools: [],
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 2);
    assert.equal(JSON.parse(readFileSync(result, "utf8")).selected[0].reusedFrom, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("dependency install identity requires a matching input key and generation", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-install-"));
  try {
    const marker = join(directory, "install");
    assert.equal(readDependencyInstallIdentity("key", marker), null);
    writeFileSync(marker, "key\ngeneration-one\n");
    const first = readDependencyInstallIdentity("key", marker);
    assert.match(first, /^[0-9a-f]{64}$/);
    assert.equal(readDependencyInstallIdentity("other-key", marker), null);
    writeFileSync(marker, "key\n");
    assert.equal(readDependencyInstallIdentity("key", marker), null);
    writeFileSync(marker, "key\ngeneration-two\n");
    assert.notEqual(readDependencyInstallIdentity("key", marker), first);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("dependent checks require a successful install identity and a new generation invalidates reuse", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-install-reuse-"));
  try {
    const result = join(directory, "result.json");
    const output = join(directory, "generated.txt");
    const marker = join(directory, "consumer-runs.txt");
    const blockCache = join(directory, "blocks");
    const plan = (dependencyInstallIdentity) => ({
      mode: "relevant",
      inputs: { sourceSnapshot: "source", dependencyInstallIdentity },
      skipped: [],
      selected: [
        {
          id: "install-preparation",
          argv: [
            process.execPath,
            "-e",
            "require('fs').writeFileSync(process.argv[1], 'built')",
            output,
          ],
          tools: [],
          preparation: true,
          outputs: [output],
        },
        {
          id: "install-consumer",
          argv: [
            process.execPath,
            "-e",
            "require('fs').appendFileSync(process.argv[1], 'x')",
            marker,
          ],
          tools: [],
          requires: ["install-preparation"],
        },
      ],
    });
    assert.equal(execute(plan(null), result, { blockCache }), 0);
    assert.equal(execute(plan(null), result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 2);
    assert.equal(JSON.parse(readFileSync(result, "utf8")).selected[1].reusedFrom, undefined);

    assert.equal(execute(plan("generation-one"), result, { blockCache }), 0);
    assert.equal(execute(plan("generation-one"), result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 3);
    assert.ok(JSON.parse(readFileSync(result, "utf8")).selected[1].reusedFrom);

    assert.equal(execute(plan("generation-two"), result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 4);
    assert.equal(JSON.parse(readFileSync(result, "utf8")).selected[1].reusedFrom, undefined);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("custom commands execute every time", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-custom-"));
  try {
    const result = join(directory, "result.json");
    const marker = join(directory, "executions.txt");
    const blockCache = join(directory, "blocks");
    const plan = {
      mode: "custom",
      inputs: {},
      skipped: [],
      selected: [
        {
          id: "custom",
          argv: [
            process.execPath,
            "-e",
            "require('fs').appendFileSync(process.argv[1], 'x')",
            marker,
          ],
          tools: [],
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(execute(plan, result, { blockCache }), 0);
    assert.equal(readFileSync(marker, "utf8").length, 2);
    assert.ok(!JSON.parse(readFileSync(result, "utf8")).selected[0].reusedFrom);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("required tools are checked before a block receipt can be reused", () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-tools-"));
  const previousPath = process.env.PATH;
  try {
    const result = join(directory, "result.json");
    const blockCache = join(directory, "blocks");
    const plan = {
      mode: "relevant",
      inputs: {},
      skipped: [],
      selected: [
        {
          id: "tool-check",
          argv: [process.execPath, "-e", "process.exit(0)"],
          tools: ["node"],
          sourceOnly: true,
        },
      ],
    };
    assert.equal(execute(plan, result, { blockCache }), 0);
    process.env.PATH = directory;
    assert.equal(execute(plan, result, { blockCache }), 2);
    const evidence = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(evidence.selected[0].result, "unavailable");
  } finally {
    process.env.PATH = previousPath;
    rmSync(directory, { recursive: true, force: true });
  }
});

test("interruption persists completed stages and leaves later work incomplete", async () => {
  const directory = mkdtempSync(join(tmpdir(), "local-check-interrupt-"));
  const runningPid = join(directory, "running.pid");
  const result = join(directory, "result.json");
  const blockCache = join(directory, "blocks");
  const script = join(directory, "execute-fixture.mjs");
  const plan = {
    mode: "relevant",
    inputs: { sourceSnapshot: "source", dependencyInstallIdentity: "dependencies" },
    skipped: [],
    selected: [
      {
        id: "saved-pass",
        argv: [process.execPath, "-e", "process.exit(0)"],
        tools: [],
        sourceOnly: true,
      },
      {
        id: "interrupted-stage",
        argv: [
          process.execPath,
          "-e",
          `require('fs').writeFileSync(process.argv[1], String(process.pid)); setTimeout(() => {}, 60000)`,
          runningPid,
        ],
        tools: [],
      },
      { id: "later-stage", argv: [process.execPath, "-e", "process.exit(0)"], tools: [] },
    ],
  };
  let child;
  let fixturePid;
  try {
    writeFileSync(
      script,
      `import { execute } from ${JSON.stringify(
        pathToFileURL(new URL("scripts/fork-check-selection.mjs", repoRoot).pathname).href,
      )};\n` +
        `process.exitCode = execute(${JSON.stringify(plan)}, ${JSON.stringify(result)}, ` +
        `{ blockCache: ${JSON.stringify(blockCache)} });\n`,
    );
    child = spawn(process.execPath, [script], { cwd: repoRoot, stdio: "ignore" });
    const deadline = Date.now() + 15_000;
    while (Date.now() < deadline) {
      if (existsSync(runningPid) && existsSync(result)) {
        const evidence = JSON.parse(readFileSync(result, "utf8"));
        if (evidence.selected[1].result === "running") break;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const interrupted = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(interrupted.selected[0].result, "passed");
    assert.equal(interrupted.selected[1].result, "running");
    assert.equal(interrupted.selected[2].result, "not-run");
    assert.equal(interrupted.result, "incomplete");
    assert.equal(interrupted.completedAt, null);

    fixturePid = Number(readFileSync(runningPid, "utf8"));
    child.kill("SIGTERM");
    if (child.exitCode === null) await new Promise((resolve) => child.once("exit", resolve));
    if (Number.isInteger(fixturePid) && fixturePid > 1 && fixturePid !== process.pid) {
      try {
        process.kill(fixturePid, "SIGKILL");
      } catch {
        // The owned fixture already exited.
      }
    }

    const retried = {
      ...plan,
      selected: [
        plan.selected[0],
        { id: "interrupted-stage", argv: [process.execPath, "-e", "process.exit(0)"], tools: [] },
        plan.selected[2],
      ],
    };
    assert.equal(execute(retried, result, { blockCache }), 0);
    const recovered = JSON.parse(readFileSync(result, "utf8"));
    assert.equal(recovered.result, "passed");
    assert.ok(recovered.selected[0].reusedFrom);
    assert.equal(recovered.selected[1].reusedFrom, undefined);
    assert.equal(recovered.selected[2].result, "passed");
  } finally {
    if (child && child.exitCode === null) child.kill("SIGKILL");
    if (Number.isInteger(fixturePid) && fixturePid > 1 && fixturePid !== process.pid) {
      try {
        process.kill(fixturePid, "SIGKILL");
      } catch {
        // The owned fixture already exited.
      }
    }
    rmSync(directory, { recursive: true, force: true });
  }
});

test("GitHub Actions are pinned to full commit SHAs", () => {
  for (const path of filesUnder(".github/workflows", (candidate) => candidate.endsWith(".yml"))) {
    const source = readFileSync(new URL(path, repoRoot), "utf8");
    for (const match of source.matchAll(/^\s*(?:-\s*)?uses:\s*(\S+)/gm)) {
      if (match[1].startsWith("./")) continue;
      assert.match(match[1], /@[0-9a-f]{40}$/, `${path}: ${match[1]}`);
    }
  }
});

test("npm release uses pinned actions and OIDC without credentials or cache", () => {
  const workflow = readFileSync(new URL(".github/workflows/npm-release.yml", repoRoot), "utf8");
  assert.deepEqual(triggerKeys(workflow), ["workflow_dispatch"]);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /runs-on: ubuntu-latest/);
  assert.match(workflow, /package-manager-cache: false/);
  assert.doesNotMatch(workflow, /NPM_TOKEN|NODE_AUTH_TOKEN|registry-url:|cache: ["']npm/);
  assert.match(workflow, /npm@11\.21\.0/);
  assert.match(workflow, /publish-release-packages\.mjs --tag "\$GITHUB_REF_NAME"/);
  for (const line of workflow.match(/^\s*-?\s*uses:.*$/gm))
    assert.match(line, /@[a-f0-9]{40}\s+# /);
});

test("release workflows attest binaries and publish separate checksums", () => {
  for (const [file, checksum] of [
    ["desktop-release.yml", "SHA256SUMS-desktop"],
    ["android-apk-release.yml", "SHA256SUMS-android.txt"],
  ]) {
    const workflow = readFileSync(new URL(`.github/workflows/${file}`, repoRoot), "utf8");
    assert.match(workflow, /attestations: write/);
    assert.match(workflow, /id-token: write/);
    assert.match(workflow, /actions\/attest-build-provenance@[a-f0-9]{40}\s+# /);
    assert.ok(workflow.includes(checksum));
    assert.match(workflow, /sha256/i);
  }
});

test("each desktop release job attests and checksums its uploaded assets", () => {
  const workflow = readFileSync(new URL(".github/workflows/desktop-release.yml", repoRoot), "utf8");
  const jobs = jobBlocks(workflow);
  for (const [job, suffix] of [
    ["publish-macos", "macos-"],
    ["publish-linux", "linux"],
    ["publish-windows", "windows"],
  ]) {
    const source = jobs.get(job).join("\n");
    assert.match(source, /id-token: write/);
    assert.match(source, /attestations: write/);
    assert.match(source, /actions\/attest-build-provenance@[a-f0-9]{40}/);
    assert.ok(source.includes(`SHA256SUMS-desktop-${suffix}`));
    assert.match(source, /release-checksums\.mjs/);
    assert.match(source, /upload-release-assets\.mjs/);
  }
  for (const extension of ["dmg", "zip", "exe", "AppImage", "deb", "rpm", "tar.gz"]) {
    assert.ok(workflow.includes(`release/*.${extension}`));
  }
});

test("release attestation jobs require checkout to match the workflow commit", () => {
  for (const [file, names] of [
    ["desktop-release.yml", ["publish-macos", "publish-linux", "publish-windows"]],
    ["android-apk-release.yml", ["publish-android-apk"]],
  ]) {
    const jobs = jobBlocks(readFileSync(new URL(`.github/workflows/${file}`, repoRoot), "utf8"));
    for (const name of names) {
      const job = jobs.get(name).join("\n");
      assert.match(job, /git rev-parse HEAD/);
      assert.match(job, /GITHUB_SHA/);
      assert.ok(job.indexOf("git rev-parse HEAD") < job.indexOf("attest-build-provenance"));
    }
  }
});

test("android release jobs check out the explicit tag ref and verify it before running release scripts", () => {
  const workflowSource = readFileSync(
    new URL(".github/workflows/android-apk-release.yml", repoRoot),
    "utf8",
  );
  const jobs = jobBlocks(workflowSource);
  const ensureRelease = jobs.get("ensure-release").join("\n");
  assert.match(
    ensureRelease,
    /^\s+ref: \$\{\{ startsWith\(env\.SOURCE_TAG, 'refs\/tags\/'\) && env\.SOURCE_TAG \|\| format\('refs\/tags\/\{0\}', env\.SOURCE_TAG\) \}\}$/m,
    "ensure-release",
  );
  const publishAndroid = jobs.get("publish-android-apk").join("\n");
  assert.match(publishAndroid, /^\s+ref: \$\{\{ env\.CHECKOUT_REF \}\}$/m, "publish-android-apk");
  assert.match(
    workflowSource,
    /^\s+CHECKOUT_REF: \$\{\{ github\.event_name == 'workflow_dispatch' && \(github\.event\.inputs\.checkout_ref \|\| \(startsWith\(github\.event\.inputs\.tag, 'refs\/tags\/'\) && github\.event\.inputs\.tag \|\| format\('refs\/tags\/\{0\}', github\.event\.inputs\.tag\)\)\) \|\| github\.ref \}\}$/m,
  );

  const verifyStep = ensureRelease.indexOf("Verify checkout is the release tag");
  assert.ok(verifyStep >= 0, "ensure-release verifies the checkout");
  const verifyScript = ensureRelease.slice(
    verifyStep,
    ensureRelease.indexOf("- name:", verifyStep + 1),
  );
  assert.match(verifyScript, /git rev-parse HEAD/);
  assert.ok(verifyScript.includes('git rev-parse "refs/tags/${SOURCE_TAG#refs/tags/}^{commit}"'));
  assert.ok(verifyStep < ensureRelease.indexOf("emit-release-env.mjs"));
});

test("npm publication serializes releases and runs checksum tests in CI", () => {
  const workflow = readFileSync(new URL(".github/workflows/npm-release.yml", repoRoot), "utf8");
  assert.match(workflow, /concurrency:\s*\n\s*group: npm-release\s*\n\s*queue: max/);
  const ci = readFileSync(ciWorkflowPath, "utf8");
  assert.match(ci, /Validate CI contracts\n\s*run:.*scripts\/release-checksums\.test\.mjs/);
});

test("desktop rollout validates the release tag before changing manifests", () => {
  const jobs = jobBlocks(
    readFileSync(new URL(".github/workflows/desktop-release.yml", repoRoot), "utf8"),
  );
  for (const name of ["publish-macos", "publish-linux", "publish-windows", "finalize-rollout"]) {
    const source = jobs.get(name).join("\n");
    assert.match(source, /git rev-parse.*SOURCE_TAG/);
    assert.ok(
      source.indexOf("git rev-parse") <
        (name === "finalize-rollout"
          ? source.indexOf("gh release delete-asset")
          : source.indexOf("attest-build-provenance")),
    );
  }
});

test("desktop attestation runs after release asset upload", () => {
  const jobs = jobBlocks(
    readFileSync(new URL(".github/workflows/desktop-release.yml", repoRoot), "utf8"),
  );
  for (const name of ["publish-macos", "publish-linux", "publish-windows"]) {
    const source = jobs.get(name).join("\n");
    assert.ok(
      source.indexOf("upload-release-assets.mjs") < source.indexOf("attest-build-provenance"),
    );
    assert.match(source, /SOURCE_TAG#refs\/tags\//);
  }
});

test("npm release offers a main-only canary with trusted publishing", () => {
  const workflow = readFileSync(new URL(".github/workflows/npm-release.yml", repoRoot), "utf8");
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(
    workflow,
    /if: github\.event_name == 'workflow_dispatch'[\s\S]*?REF: \${{ github\.ref }}[\s\S]*?run: test "\$REF" = refs\/heads\/main/,
  );
  assert.match(workflow, /default: "@getpaseo\/highlight"/);
  assert.match(workflow, /dry_run:[\s\S]*?default: false/);
  assert.match(workflow, /--tag canary/);
  assert.match(workflow, /id-token: write/);
  assert.match(workflow, /contents: read/);
  assert.match(workflow, /package-manager-cache: false/);
  assert.doesNotMatch(workflow, /NPM_TOKEN/);
  const actions = [...workflow.matchAll(/uses:\s*([^\s#]+)/g)];
  assert.ok(actions.length > 0);
  for (const [, action] of actions) assert.match(action, /@[a-f0-9]{40}$/);
});

test("no Nix workflow can write to the repository or self-heal the hash", () => {
  assert.equal(
    existsSync(new URL(".github/workflows/nix-update-hash.yml", repoRoot)),
    false,
    ".github/workflows/nix-update-hash.yml must not exist",
  );

  const nixWorkflows = [];
  for (const path of filesUnder(".github/workflows", (candidate) => /\.ya?ml$/.test(candidate))) {
    const source = readFileSync(new URL(path, repoRoot), "utf8");
    if (!/\bnix build\b/.test(source)) continue;
    nixWorkflows.push(path);

    const topLevel = source.split(/\njobs:\r?\n/, 1)[0];
    const permBlock = topLevel.match(/^permissions:\s*\n((?:[ \t]+[^\n]+\n?)*)/m);
    assert.ok(permBlock, `${path} must declare top-level permissions`);
    const permLines = permBlock[1]
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    assert.deepEqual(permLines, ["contents: read"], `${path} must have contents: read only`);
    assert.doesNotMatch(source, /^[ \t]+permissions:/m, `${path} must not override permissions`);
    assert.doesNotMatch(source, /actions\/create-github-app-token/, path);
    assert.doesNotMatch(source, /\bgit\s+push\b/, path);
  }
  assert.ok(nixWorkflows.length > 0, "expected at least one Nix build workflow");

  const nixWorkflow = readFileSync(nixWorkflowPath, "utf8");
  assert.doesNotMatch(nixWorkflow, /update-nix\.sh|fix-lockfile\.mjs|actions\/setup-node/);
});

test("ci.yml verifies nix/npm-deps.hash when Nix inputs change", () => {
  const ci = readFileSync(ciWorkflowPath, "utf8");
  const quality = jobBlocks(ci).get("quality").join("\n");
  assert.match(quality, /uses: cachix\/install-nix-action@[0-9a-f]{40}/);
  assert.match(quality, /run: \.\/scripts\/update-nix\.sh --check$/m);
  const nixInstallStep = quality.match(
    /- name: Install Nix\n\s+if: \$\{\{ (.+) \}\}\n\s+uses: cachix\/install-nix-action/,
  );
  assert.ok(nixInstallStep, "quality installs Nix for nix_hash");
  assert.match(nixInstallStep[1], /needs\.changes\.outputs\.nix_hash != 'false'/);
});

test("every installable lockfile entry can be fetched by Nix", () => {
  const lockfile = JSON.parse(readFileSync(new URL("package-lock.json", repoRoot), "utf8"));
  const incomplete = [];
  for (const [key, entry] of Object.entries(lockfile.packages ?? {})) {
    if (!key.includes("node_modules/") || entry.link || entry.inBundle) continue;
    const hasHttpUrl = typeof entry.resolved === "string" && /^https?:\/\//.test(entry.resolved);
    const hasIntegrity = typeof entry.integrity === "string" && entry.integrity.length > 0;
    if (!hasHttpUrl || !hasIntegrity) {
      incomplete.push(key);
    }
  }
  assert.equal(
    incomplete.length,
    0,
    `package-lock.json entries cannot be fetched by Nix (${incomplete.join(", ")}). Run: node scripts/fix-lockfile.mjs`,
  );
});

test("update-nix.sh --check reports the exact expected hash when stale without mutating the lockfile", () => {
  const scriptSource = readFileSync(new URL("scripts/update-nix.sh", repoRoot), "utf8");
  const directory = mkdtempSync(join(tmpdir(), "update-nix-check-"));
  try {
    mkdirSync(join(directory, "scripts"), { recursive: true });
    mkdirSync(join(directory, "nix"), { recursive: true });
    mkdirSync(join(directory, "bin"), { recursive: true });

    writeFileSync(join(directory, "scripts/update-nix.sh"), scriptSource, { mode: 0o755 });
    writeFileSync(
      join(directory, "scripts/fix-lockfile.mjs"),
      'throw new Error("fix-lockfile.mjs must not run in --check mode");\n',
    );
    writeFileSync(
      join(directory, "flake.lock"),
      JSON.stringify({
        nodes: { nixpkgs: { locked: { owner: "NixOS", repo: "nixpkgs", rev: "abc" } } },
      }),
    );
    const lockContent = JSON.stringify({ lockfileVersion: 3, packages: {} }) + "\n";
    writeFileSync(join(directory, "package-lock.json"), lockContent);
    writeFileSync(join(directory, "bin/nix"), '#!/bin/sh\nprintf "sha256-expectedHash123=\\n"\n', {
      mode: 0o755,
    });

    const env = { ...process.env, PATH: `${join(directory, "bin")}:${process.env.PATH}` };
    const scriptPath = join(directory, "scripts/update-nix.sh");

    writeFileSync(join(directory, "nix/npm-deps.hash"), "sha256-staleHash000=\n");
    const stale = spawnSync("bash", [scriptPath, "--check"], { encoding: "utf8", env });
    assert.notEqual(stale.status, 0);
    assert.match(stale.stdout + stale.stderr, /sha256-staleHash000=/);
    assert.match(stale.stdout + stale.stderr, /sha256-expectedHash123=/);
    assert.match(stale.stdout + stale.stderr, /\.\/scripts\/update-nix\.sh/);
    assert.equal(readFileSync(join(directory, "package-lock.json"), "utf8"), lockContent);

    writeFileSync(join(directory, "nix/npm-deps.hash"), "sha256-expectedHash123=\n");
    const fresh = spawnSync("bash", [scriptPath, "--check"], { encoding: "utf8", env });
    assert.equal(fresh.status, 0, fresh.stdout + fresh.stderr);
    assert.equal(readFileSync(join(directory, "package-lock.json"), "utf8"), lockContent);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("Docker memory parsing matches bytes and binary unit suffixes before sizing the Node heap", () => {
  const wrapper = readFileSync(new URL("scripts/fork-build.sh", repoRoot), "utf8");
  const script = /<<'PY_MEMORY'\n([\s\S]*?)\nPY_MEMORY/.exec(wrapper)[1];
  for (const [value, expected] of [
    ["12g", "12288"],
    ["12GiB", "12288"],
    ["1073741824", "1024"],
    ["1048576k", "1024"],
  ]) {
    const result = spawnSync("python3", ["-c", script, value], { encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
    assert.equal(result.stdout.trim(), expected);
  }
  for (const value of ["2k", "32", "0g", "99999999999999999999999999g"])
    assert.notEqual(spawnSync("python3", ["-c", script, value]).status, 0);
});

test("package and baseline resource options are validated and forwarded to Docker", (t) => {
  if (process.platform === "win32") {
    t.skip("fork-build.sh requires a POSIX shell");
    return;
  }
  if (process.getuid?.() === 0) {
    t.skip("fork-build.sh refuses to run as root");
    return;
  }

  const directory = mkdtempSync(join(tmpdir(), "fork-build-resources-"));
  try {
    const repo = join(directory, "repo");
    mkdirSync(join(repo, "scripts"), { recursive: true });
    writeFileSync(
      join(repo, "scripts/fork-build.sh"),
      readFileSync(new URL("scripts/fork-build.sh", repoRoot)),
    );
    const builderImage = `sha256:${"a".repeat(64)}`;
    const policy = JSON.stringify({
      builderImage,
      checkBuilderImage: `sha256:${"b".repeat(64)}`,
      runtimeVersion: "0.0.0-test",
    });
    const policyPath = join(directory, "policy.json");
    writeFileSync(policyPath, policy);
    writeFileSync(join(repo, "fork-release.json"), policy);
    writeFileSync(join(repo, "scripts/fork-build.mjs"), "");
    for (const relative of [
      ".gitleaks.toml",
      "scripts/check-publication.sh",
      "scripts/check-publication.py",
      "scripts/publication-scanner.json",
      "scripts/publication-exceptions.json",
      "scripts/publication-pruned-files.json",
    ])
      writeFileSync(join(repo, relative), "");

    const bin = join(directory, "bin");
    mkdirSync(bin);
    const docker = `#!/usr/bin/env bash
set -e
if [[ \${1:-} == image && \${2:-} == inspect ]]; then
  printf '%s\\n' "\${FAKE_IMAGE}"
  exit 0
fi
if [[ \${1:-} == run ]]; then
  printf '%s\\0' "$@" > "\${FAKE_DOCKER_ARGS}"
  exit 17
fi
exit 0
`;
    const git = `#!/usr/bin/env bash
set -e
if [[ \${1:-} == -C ]]; then shift 2; fi
case "\${1:-}" in
  rev-parse) printf '%s\\n' "\${FAKE_COMMIT}" ;;
  status) exit 0 ;;
  show) cat "\${FAKE_POLICY}" ;;
  verify-commit) exit 0 ;;
  clone) stage="\${@: -1}"; mkdir -p "$stage/scripts" ;;
  *) exit 0 ;;
esac
`;
    const jq = `#!/usr/bin/env bash
if [[ " $* " == *" .runtimeVersion "* ]]; then
  printf '%s\\n' "0.0.0-test"
else
  printf '%s\\n' "\${FAKE_IMAGE}"
fi
`;
    for (const [name, body] of [
      ["docker", docker],
      ["git", git],
      ["jq", jq],
    ]) {
      const command = join(bin, name);
      writeFileSync(command, body);
      chmodSync(command, 0o755);
    }

    let sequence = 0;
    const run = (args, commit = "a".repeat(40)) => {
      const argsPath = join(directory, `docker-${sequence++}.args`);
      const result = spawnSync("bash", [join(repo, "scripts/fork-build.sh"), ...args], {
        cwd: repo,
        encoding: "utf8",
        env: {
          ...process.env,
          PATH: `${bin}:${process.env.PATH ?? ""}`,
          HOME: directory,
          XDG_CACHE_HOME: join(directory, "cache"),
          XDG_STATE_HOME: join(directory, "state"),
          FAKE_COMMIT: commit,
          FAKE_POLICY: policyPath,
          FAKE_IMAGE: builderImage,
          FAKE_DOCKER_ARGS: argsPath,
        },
      });
      const argv = existsSync(argsPath)
        ? readFileSync(argsPath).toString().split("\0").filter(Boolean)
        : null;
      return { result, argv };
    };
    const assertResources = (argv, cpus, memoryMib, workers) => {
      assert.ok(argv);
      assert.equal(argv[argv.indexOf("--cpus") + 1], String(cpus));
      assert.equal(argv[argv.indexOf("--memory") + 1], `${memoryMib}m`);
      assert.ok(argv.includes(`PASEO_CHECK_CPUS=${cpus}`));
      assert.ok(argv.includes(`PASEO_CHECK_MEMORY_MIB=${memoryMib}`));
      assert.ok(argv.includes(`PASEO_CHECK_WORKERS=${workers}`));
      assert.ok(
        argv.includes(`NODE_OPTIONS=--max-old-space-size=${Math.floor((memoryMib * 3) / 4)}`),
      );
    };

    const commit = "a".repeat(40);
    const defaults = run(["package", "--ref", commit]);
    assert.equal(defaults.result.status, 17, defaults.result.stderr);
    assertResources(defaults.argv, 8, 32768, 4);

    const packageOverride = run([
      "package",
      "--ref",
      commit,
      "--cpus",
      "2",
      "--memory",
      "6g",
      "--workers",
      "2",
    ]);
    assert.equal(packageOverride.result.status, 17, packageOverride.result.stderr);
    assertResources(packageOverride.argv, 2, 6144, 2);

    const baseline = "8938fde3c713143f12eacbdd60c11fdfc0be0fb1";
    const baselineOverride = run(
      ["baseline", "--ref", baseline, "--cpus", "2", "--memory", "6g", "--workers", "2"],
      baseline,
    );
    assert.equal(baselineOverride.result.status, 17, baselineOverride.result.stderr);
    assertResources(baselineOverride.argv, 2, 6144, 2);

    for (const args of [
      ["package", "--ref", commit, "--cpus", "0"],
      ["package", "--ref", commit, "--workers", "0"],
      ["package", "--ref", commit, "--memory", "nope"],
      ["package", "--ref", commit, "--bogus"],
      ["package", "--cpus", "2"],
      ["package", "--ref", commit, "--ref", commit],
      ["baseline", "--ref", baseline, "--cpus", "0"],
    ]) {
      const rejected = run(args, args.includes(baseline) ? baseline : commit);
      assert.equal(rejected.result.status, 2, rejected.result.stderr);
      assert.equal(rejected.argv, null);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the lightweight publication hook installer preserves existing hooks", () => {
  const directory = mkdtempSync(join(tmpdir(), "publication-hook-"));
  try {
    mkdirSync(join(directory, "scripts"));
    const installer = join(directory, "scripts/install-publication-hook.sh");
    writeFileSync(
      installer,
      readFileSync(new URL("scripts/install-publication-hook.sh", repoRoot)),
    );
    assert.equal(spawnSync("git", ["init", "--quiet", directory]).status, 0);
    const hook = join(directory, ".git/hooks/pre-commit");
    writeFileSync(hook, "#!/bin/sh\necho existing\n");
    assert.notEqual(spawnSync("bash", [installer]).status, 0);
    assert.equal(readFileSync(hook, "utf8"), "#!/bin/sh\necho existing\n");
    rmSync(hook);
    assert.equal(spawnSync("bash", [installer]).status, 0);
    assert.equal(spawnSync("bash", [installer]).status, 0);
    assert.match(readFileSync(hook, "utf8"), /exec bash scripts\/check-publication\.sh staged/);
    assert.doesNotMatch(readFileSync(hook, "utf8"), /npm|typecheck/);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("source staging removes stale test artifacts without following their symlink and preserves source inputs", () => {
  const script = sourceStagingScript();
  const directory = mkdtempSync(join(tmpdir(), "check-source-snapshot-"));
  try {
    const source = join(directory, "source");
    const stage = join(directory, "stage");
    mkdirSync(source);
    mkdirSync(stage);
    assert.equal(spawnSync("git", ["init", "--quiet", source]).status, 0);
    for (const name of ["retained.txt", "deleted.txt"]) writeFileSync(join(source, name), name);
    assert.equal(
      spawnSync("git", ["add", "--", "retained.txt", "deleted.txt"], { cwd: source }).status,
      0,
    );
    rmSync(join(source, "deleted.txt"));
    mkdirSync(join(source, ".artifacts"), { recursive: true });
    writeFileSync(join(source, ".artifacts", "explicit-source-input.txt"), "source supplied");
    mkdirSync(join(source, "packages/app/.artifacts/evidence"), { recursive: true });
    writeFileSync(
      join(source, "packages/app/.artifacts/evidence/result.png"),
      "generated evidence",
    );
    mkdirSync(join(source, "packages/app/.vitest-attachments"), { recursive: true });
    writeFileSync(
      join(source, "packages/app/.vitest-attachments/stale.png"),
      "generated screenshot",
    );
    writeFileSync(join(stage, "deleted.txt"), "stale source");
    mkdirSync(join(stage, ".artifacts", "diff-subscription"), { recursive: true });
    writeFileSync(join(stage, ".artifacts", "diff-subscription", "metrics.json"), "stale test");
    mkdirSync(join(stage, "packages/app/.artifacts/evidence"), { recursive: true });
    writeFileSync(join(stage, "packages/app/.artifacts/evidence/result.png"), "stale evidence");
    mkdirSync(join(stage, "packages/app/.vitest-attachments"), { recursive: true });
    writeFileSync(join(stage, "packages/app/.vitest-attachments/stale.png"), "stale screenshot");
    writeFileSync(join(stage, ".fork-dependencies"), "preserved dependency key");
    const run = spawnSync("python3", ["-c", script, source, stage], { encoding: "utf8" });
    assert.equal(run.status, 0, run.stderr);
    assert.deepEqual(JSON.parse(readFileSync(join(stage, ".fork-source-files.json"))), [
      ".artifacts/explicit-source-input.txt",
      "retained.txt",
    ]);
    assert.equal(readFileSync(join(stage, "retained.txt"), "utf8"), "retained.txt");
    assert.throws(() => readFileSync(join(stage, "deleted.txt")), { code: "ENOENT" });
    assert.throws(() => readFileSync(join(stage, "packages/app/.artifacts/evidence/result.png")), {
      code: "ENOENT",
    });
    assert.throws(() => readFileSync(join(stage, "packages/app/.vitest-attachments/stale.png")), {
      code: "ENOENT",
    });
    assert.throws(
      () => readFileSync(join(stage, ".artifacts", "diff-subscription", "metrics.json")),
      {
        code: "ENOENT",
      },
    );
    assert.equal(
      readFileSync(join(stage, ".artifacts", "explicit-source-input.txt"), "utf8"),
      "source supplied",
    );
    assert.equal(
      readFileSync(join(stage, ".fork-dependencies"), "utf8"),
      "preserved dependency key",
    );

    const externalArtifacts = join(directory, "external-artifacts");
    mkdirSync(externalArtifacts);
    writeFileSync(join(externalArtifacts, "must-survive.txt"), "outside stage");
    rmSync(join(stage, ".artifacts"), { recursive: true, force: true });
    symlinkSync(externalArtifacts, join(stage, ".artifacts"));
    const symlinkRun = spawnSync("python3", ["-c", script, source, stage], { encoding: "utf8" });
    assert.equal(symlinkRun.status, 0, symlinkRun.stderr);
    assert.equal(
      readFileSync(join(externalArtifacts, "must-survive.txt"), "utf8"),
      "outside stage",
    );
    assert.equal(
      readFileSync(join(stage, ".artifacts", "explicit-source-input.txt"), "utf8"),
      "source supplied",
    );
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("source staging removes paths restored by its checkout but absent from source", () => {
  const script = sourceStagingScript();
  const directory = mkdtempSync(join(tmpdir(), "check-source-resurrection-"));
  try {
    const source = join(directory, "source");
    const stage = join(directory, "stage");
    mkdirSync(source);
    mkdirSync(stage);
    assert.equal(spawnSync("git", ["init", "--quiet", source]).status, 0);
    assert.equal(spawnSync("git", ["init", "--quiet", stage]).status, 0);

    for (const [name, content] of [
      ["kept.txt", "kept"],
      ["resurrected.txt", "old"],
      ["unstaged.txt", "unstaged"],
    ])
      writeFileSync(join(source, name), content);
    assert.equal(
      spawnSync("git", ["add", "--", "kept.txt", "resurrected.txt", "unstaged.txt"], {
        cwd: source,
      }).status,
      0,
    );
    assert.equal(
      spawnSync("git", ["rm", "--quiet", "--force", "--", "resurrected.txt"], { cwd: source })
        .status,
      0,
    );
    rmSync(join(source, "unstaged.txt"));
    writeFileSync(join(source, "new-untracked.txt"), "new");
    writeFileSync(join(source, "run.sh"), "#!/bin/sh\n");
    chmodSync(join(source, "run.sh"), 0o755);
    writeFileSync(join(source, "CLAUDE.md"), "guide");
    symlinkSync("CLAUDE.md", join(source, "AGENTS.md"));

    for (const name of ["resurrected.txt", "kept.txt", "unstaged.txt"])
      writeFileSync(join(stage, name), "stale");
    assert.equal(
      spawnSync("git", ["add", "--", "resurrected.txt", "kept.txt", "unstaged.txt"], {
        cwd: stage,
      }).status,
      0,
    );
    writeFileSync(join(stage, "orphan.txt"), "orphan");
    writeFileSync(join(stage, ".fork-source-files.json"), JSON.stringify(["orphan.txt"]));
    writeFileSync(join(stage, ".fork-dependencies"), "dependency key");
    mkdirSync(join(stage, "node_modules"));
    writeFileSync(join(stage, "node_modules", "fixture-cache"), "installed dependencies");

    for (let run = 0; run < 2; run += 1) {
      assert.equal(
        spawnSync("git", ["checkout-index", "--force", "--all"], { cwd: stage }).status,
        0,
      );
      const result = spawnSync("python3", ["-c", script, source, stage], { encoding: "utf8" });
      assert.equal(result.status, 0, result.stderr);
      for (const name of ["resurrected.txt", "unstaged.txt", "orphan.txt"])
        assert.throws(() => readFileSync(join(stage, name)), { code: "ENOENT" }, name);
      assert.equal(readFileSync(join(stage, "kept.txt"), "utf8"), "kept");
      assert.equal(readFileSync(join(stage, "new-untracked.txt"), "utf8"), "new");
      assert.equal(readFileSync(join(stage, "run.sh"), "utf8"), "#!/bin/sh\n");
      assert.equal(statSync(join(stage, "run.sh")).mode & 0o777, 0o755);
      assert.equal(lstatSync(join(stage, "AGENTS.md")).isSymbolicLink(), true);
      assert.equal(readlinkSync(join(stage, "AGENTS.md")), "CLAUDE.md");
      assert.equal(readFileSync(join(stage, ".fork-dependencies"), "utf8"), "dependency key");
      assert.equal(
        readFileSync(join(stage, "node_modules", "fixture-cache"), "utf8"),
        "installed dependencies",
      );
      assert.deepEqual(JSON.parse(readFileSync(join(stage, ".fork-source-files.json"))), [
        "AGENTS.md",
        "CLAUDE.md",
        "kept.txt",
        "new-untracked.txt",
        "run.sh",
      ]);
    }
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("local workflow-only changes select contracts without product builds", () => {
  for (const workflow of [
    "docker.yml",
    "nix.yml",
    "desktop-packages.yml",
    "deploy-app.yml",
    "android-apk-release.yml",
    "release-notes-sync.yml",
    "ghostty-vt.yml",
  ]) {
    const ids = selectChecks({ custom: [], allLinux: false }, [
      `.github/workflows/${workflow}`,
    ]).checks.map(([id]) => id);
    assert.ok(ids.includes("workflow-contracts"), workflow);
    assert.ok(!ids.some((id) => id.startsWith("build-")), workflow);
  }
});

test("experimental Ghostty VT workflow is manual-only and separate from Electron packaging", () => {
  const workflowSource = readFileSync(
    new URL(".github/workflows/ghostty-vt.yml", repoRoot),
    "utf8",
  );
  const parsed = loadWorkflowYaml(".github/workflows/ghostty-vt.yml");
  assert.deepEqual(triggerKeys(workflowSource), ["workflow_dispatch"]);
  assert.ok(parsed.jobs["cargo-test"]);
  assert.ok(parsed.jobs["gpui-host"]);
  for (const step of Object.values(parsed.jobs).flatMap((job) => job.steps ?? [])) {
    if (typeof step.run === "string")
      assert.doesNotMatch(step.run, /build:desktop|electron-builder|build:gpui/);
  }
});

test("nightly workflow builds signed GPUI macOS and Linux x64 in parallel with Electron", () => {
  const workflowSource = readFileSync(new URL(".github/workflows/nightly.yml", repoRoot), "utf8");
  const parsed = loadWorkflowYaml(".github/workflows/nightly.yml");
  assert.equal(parsed.name, "Nightly");
  assert.deepEqual(parsed.permissions, { contents: "read" });
  assert.equal(parsed.concurrency["cancel-in-progress"], false);
  for (const line of workflowSource.match(/^\s*-?\s*uses:.*$/gm)) {
    assert.match(line, /@[a-f0-9]{40}\s+# /);
  }

  const linuxDepsStep = parsed.jobs["gpui-linux"].steps.find(
    (step) => step.name === "Install Linux GPUI build dependencies",
  );
  assert.ok(linuxDepsStep, "linux deps step exists");
  assert.equal(linuxDepsStep.run, "bash scripts/install-gpui-linux-deps.sh");
  const linuxDeps = readFileSync(new URL("scripts/install-gpui-linux-deps.sh", repoRoot), "utf8");
  assert.match(linuxDeps, /\blibfontconfig-dev\b/);
  assert.match(linuxDeps, /\blibfreetype-dev\b/);

  for (const [jobName, platformDir, buildStepName] of [
    ["gpui-macos", "macos", "Build macOS GPUI app bundle"],
    ["gpui-linux", "linux", "Build, package, and smoke-check Linux x64 GPUI archive"],
  ]) {
    const job = parsed.jobs[jobName];
    assert.deepEqual(job.permissions, { contents: "read" });
    assert.equal(job.needs, "plan");
    const checkoutStep = job.steps.find((step) => step.uses?.startsWith("actions/checkout@"));
    assert.equal(checkoutStep?.with?.ref, "${{ needs.plan.outputs.commit }}");
    const verifyShaStep = job.steps.find(
      (step) => step.name === "Verify checked-out Nightly commit",
    );
    assert.ok(verifyShaStep, `${jobName} verifies checked-out commit`);
    const cacheStep = job.steps.find((step) => step.name === "Cache Cargo and GPUI target");
    assert.ok(cacheStep, `${jobName} cache step exists`);
    assert.match(cacheStep.with.path, new RegExp(`\\.artifacts/gpui/${platformDir}/native-deps`));
    const clearCmakeStep = job.steps.find(
      (step) => step.name === "Clear restored CMake cache before configure",
    );
    assert.ok(clearCmakeStep, `${jobName} clears restored CMakeCache.txt`);
    const buildStep = job.steps.find((step) => step.name === buildStepName);
    assert.equal(
      buildStep?.env?.RN_GPUI_NATIVE_DEPS_CACHE,
      `\${{ github.workspace }}/.artifacts/gpui/${platformDir}/native-deps`,
    );
  }

  const macosJob = parsed.jobs["gpui-macos"];
  assert.ok(
    macosJob.steps.some((step) =>
      step.run?.includes("node scripts/gpui.mjs apply-macos-info-plist"),
    ),
    "macos GPUI packaging applies the checked-in Info.plist overlay",
  );
  assert.match(
    macosJob.outputs.signed_notarized,
    /steps\.signing_secrets\.outputs\.enabled == 'true' && steps\.sign_notarize\.outcome == 'success'/,
  );
  assert.equal(macosJob.outputs.artifact_id, "${{ steps.upload_macos.outputs.artifact-id }}");
  assert.equal(
    parsed.jobs["gpui-linux"].outputs.artifact_id,
    "${{ steps.upload_linux.outputs.artifact-id }}",
  );

  const planJob = parsed.jobs.plan;
  const saveStep = planJob.steps.find((step) => step.name === "Save the draft release");
  assert.ok(saveStep, "save draft release step exists");
  assert.match(saveStep.run, /node scripts\/nightly-release\.mjs find-release/);
  assert.doesNotMatch(saveStep.run, /gh api[^\n]*--jq[^\n]*--arg/);

  const publishJob = parsed.jobs.publish;
  assert.deepEqual(publishJob.needs, [
    "plan",
    "desktop",
    "gpui-macos",
    "gpui-linux",
    "npm",
    "android",
    "ios",
  ]);
  assert.match(publishJob.if, /!cancelled\(\)/);
  const downloads = publishJob.steps.filter((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.deepEqual(
    downloads.map((step) => step.with["artifact-ids"]),
    ["${{ needs.gpui-macos.outputs.artifact_id }}", "${{ needs.gpui-linux.outputs.artifact_id }}"],
  );
  assert.equal(downloads[0]["continue-on-error"], true);
  assert.equal(downloads[1]["continue-on-error"], true);
  assert.match(downloads[0].if, /needs\.gpui-macos\.outputs\.signed_notarized == 'true'/);
});

test("Nightly iOS passes nightly.json via workflow artifact under least-privilege permissions and gives ASC processing a 60-minute budget", () => {
  const nightlyParsed = loadWorkflowYaml(".github/workflows/nightly.yml");

  const planJob = nightlyParsed.jobs.plan;
  const uploadStateStep = planJob.steps.find((step) =>
    step.uses?.startsWith("actions/upload-artifact@"),
  );
  assert.ok(uploadStateStep, "plan uploads nightly.json as a workflow artifact");
  assert.equal(uploadStateStep.with.path, "nightly/nightly.json");
  assert.equal(uploadStateStep["continue-on-error"], true);
  assert.match(uploadStateStep.if, /steps\.mode\.outputs\.publish == 'true'/);
  assert.match(uploadStateStep.if, /steps\.plan\.outputs\.action == 'build'/);
  assert.match(uploadStateStep.if, /' ios '/);
  assert.ok(planJob.outputs.state_artifact_name, "plan exposes state_artifact_name output");
  assert.equal(planJob.outputs.release_lookup, undefined);

  const iosJob = nightlyParsed.jobs.ios;
  assert.equal(iosJob["timeout-minutes"], 90);
  assert.deepEqual(iosJob.permissions, { contents: "read", packages: "read" });
  const downloadStateStep = iosJob.steps.find((step) =>
    step.uses?.startsWith("actions/download-artifact@"),
  );
  assert.ok(downloadStateStep, "ios downloads nightly.json via workflow artifact");
  assert.equal(downloadStateStep.if, "needs.plan.outputs.action == 'build'");
  assert.equal(downloadStateStep.with.name, "${{ needs.plan.outputs.state_artifact_name }}");
  assert.equal(downloadStateStep.with.path, "nightly");
  for (const step of iosJob.steps) {
    if (typeof step.run === "string") {
      assert.doesNotMatch(
        step.run,
        /gh release download/,
        "ios job must not download nightly.json from a draft release under contents: read",
      );
    }
  }

  const easNightlyParsed = loadWorkflowYaml("packages/app/.eas/workflows/nightly-ios.yml");
  assert.equal(easNightlyParsed.jobs.distribute_ios.params.wait_processing_timeout_seconds, 3600);
  assert.ok(easNightlyParsed.jobs.check_review.outputs.status);
  assert.ok(easNightlyParsed.jobs.check_review.outputs.target_build_number);
  assert.equal(easNightlyParsed.jobs.check_review.outputs.should_build, undefined);
  assert.equal(easNightlyParsed.jobs.check_review.outputs.should_distribute_existing, undefined);

  const distributeExisting = easNightlyParsed.jobs.distribute_existing_ios;
  assert.ok(distributeExisting, "nightly-ios.yml defines distribute_existing_ios recovery job");
  assert.deepEqual(distributeExisting.needs, ["check_review"]);
  assert.equal(
    distributeExisting.env?.APP_BUILD_VERSION,
    "${{ needs.check_review.outputs.target_build_number }}",
  );
  assert.equal(distributeExisting.env?.TESTFLIGHT_CHANGELOG, "${{ inputs.changelog }}");
  const distributeRunStep = distributeExisting.steps.find((step) =>
    step.run?.includes("distribute_existing_nightly_build"),
  );
  assert.ok(distributeRunStep, "distribute_existing_ios invokes Fastlane recovery lane");
  assert.doesNotMatch(distributeRunStep.run, /\$\{\{\s*inputs\.changelog\s*\}\}/);

  const verifyJob = easNightlyParsed.jobs.verify_beta_state;
  assert.deepEqual(verifyJob.after, [
    "check_review",
    "build_ios",
    "distribute_ios",
    "distribute_existing_ios",
  ]);
  assert.equal(verifyJob.needs, undefined);
  for (const [jobId, job] of Object.entries(easNightlyParsed.jobs)) {
    if (typeof job.if === "string") {
      assert.ok(
        job.if.length <= 250,
        `EAS workflow job ${jobId} if condition exceeds 250-char schema limit (${job.if.length})`,
      );
    }
  }
});
