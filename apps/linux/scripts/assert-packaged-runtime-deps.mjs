#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import {
  constants,
  accessSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const requiredPackages = [
  "@earendil-works/chord",
  "@earendil-works/pi-coding-agent",
  "@pi-gui/extension-ui",
  "@pi-gui/session-driver",
  "@pi-gui/pi-sdk-driver",
  "@pi-gui/catalogs",
  "node-pty",
  "ignore",
  "@anthropic-ai/sdk",
  "@aws-sdk/client-bedrock-runtime",
  "@google/genai",
  "@mistralai/mistralai",
  "openai",
  "jiti",
  "proper-lockfile",
  "retry",
  "yaml",
  "undici",
];

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const defaultUnpackedDir = path.resolve(scriptDir, "..", "release", "linux-unpacked");
const unpackedDir = path.resolve(
  process.argv[2] ?? process.env.PI_LINUX_UNPACKED_DIR ?? defaultUnpackedDir,
);

const binaryPath = path.join(unpackedDir, "pi-gui");
const nodePath = path.join(unpackedDir, "resources", "bin", "node");
const piCoreDir = path.join(unpackedDir, "resources", "pi-core");
const piCoreNodeModules = path.join(piCoreDir, "node_modules");

if (!existsSync(unpackedDir) || !statSync(unpackedDir).isDirectory()) {
  throw new Error(`Packaged Linux directory not found: ${unpackedDir}`);
}

verifyExecutable(binaryPath, "pi-gui binary");
verifyBinaryDependencies(binaryPath);

verifyExecutable(nodePath, "bundled node binary");
const nodeVersion = execFileSync(nodePath, ["--version"], {
  encoding: "utf8",
  env: bundledNodeEnv(),
}).trim();
if (!/^v\d+/.test(nodeVersion)) {
  throw new Error(`Bundled node returned an unexpected version: ${nodeVersion}`);
}

for (const relativePath of ["dist/cli.js", "dist/index.js"]) {
  const filePath = path.join(piCoreDir, relativePath);
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new Error(`Packaged pi-core is missing ${relativePath}`);
  }
}

verifyCriticalPackages();
verifyNodePtyNativeBinary();
assertNoElectronEntries();
verifyBundledRuntimeLoads();

console.log(`Verified packaged Linux runtime dependencies in ${unpackedDir} (node ${nodeVersion})`);

function bundledNodeEnv() {
  return {
    ...process.env,
    PATH: "",
    NODE_PATH: "",
  };
}

function verifyExecutable(filePath, label) {
  if (!existsSync(filePath) || !statSync(filePath).isFile()) {
    throw new Error(`Missing ${label}: ${filePath}`);
  }
  accessSync(filePath, constants.X_OK);
}

function verifyBinaryDependencies(binaryPath) {
  const result = spawnSync("ldd", [binaryPath], { encoding: "utf8" });
  const output = `${result.stdout ?? ""}\n${result.stderr ?? ""}`;
  if (result.error) {
    throw new Error(`Failed to run ldd on ${binaryPath}: ${result.error.message}`);
  }
  if (output.includes("not found")) {
    throw new Error(`pi-gui has unresolved shared libraries:\n${output}`);
  }
  if (/electron|chromium/i.test(output)) {
    throw new Error(`pi-gui unexpectedly links Electron/Chromium libraries:\n${output}`);
  }
}

function verifyCriticalPackages() {
  const requireFromPiCore = createRequire(path.join(piCoreDir, "package.json"));
  const allowedNodeModules = `${piCoreNodeModules}${path.sep}`;
  const missing = [];
  for (const packageName of requiredPackages) {
    const searchPaths = requireFromPiCore.resolve.paths(packageName) ?? [];
    const resolvedManifest = searchPaths
      .filter(
        (nodeModulesDir) =>
          nodeModulesDir === piCoreNodeModules || nodeModulesDir.startsWith(allowedNodeModules),
      )
      .map((nodeModulesDir) => path.join(nodeModulesDir, ...packageName.split("/"), "package.json"))
      .find((candidate) => existsSync(candidate));
    if (!resolvedManifest) {
      missing.push(packageName);
    }
  }
  if (missing.length > 0) {
    throw new Error(`Packaged pi-core is missing runtime packages: ${missing.join(", ")}`);
  }
}

function verifyNodePtyNativeBinary() {
  const ptyNodePath = path.join(piCoreNodeModules, "node-pty", "build", "Release", "pty.node");
  if (!existsSync(ptyNodePath) || !statSync(ptyNodePath).isFile()) {
    throw new Error(`Packaged pi-core is missing linux-x64 pty.node: ${ptyNodePath}`);
  }
  const header = Buffer.alloc(4);
  const fd = readFileSync(ptyNodePath).subarray(0, 4);
  header.set(fd);
  if (!header.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
    throw new Error(`pty.node is not an ELF binary: ${ptyNodePath}`);
  }
}

function assertNoElectronEntries() {
  const matches = [];
  walkTree(unpackedDir, (entryPath, entry) => {
    if (entry.name.toLowerCase().includes("electron")) {
      matches.push(path.relative(unpackedDir, entryPath));
    }
    return entry.isDirectory();
  });
  if (matches.length > 0) {
    throw new Error(
      `Packaged payload contains Electron files or directories:\n${matches
        .slice(0, 50)
        .join("\n")}`,
    );
  }
}

function walkTree(directory, visitor) {
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const entryPath = path.join(directory, entry.name);
    if (entry.isDirectory()) {
      const shouldDescend = visitor(entryPath, entry);
      if (shouldDescend !== false) {
        walkTree(entryPath, visitor);
      }
    } else {
      visitor(entryPath, entry);
    }
  }
}

function verifyBundledRuntimeLoads() {
  const temporaryDir = mkdtempSync(path.join(tmpdir(), "pi-gui-runtime-assert-"));
  try {
    const guardPath = path.join(temporaryDir, "resolve-guard.mjs");
    const allowedRoot = piCoreDir;
    writeFileSync(
      guardPath,
      [
        'import { registerHooks } from "node:module";',
        'import { fileURLToPath } from "node:url";',
        `const allowedRoot = ${JSON.stringify(allowedRoot)};`,
        "registerHooks({",
        "  resolve(specifier, context, nextResolve) {",
        "    const result = nextResolve(specifier, context);",
        '    if (result.url.startsWith("file:")) {',
        "      const resolved = fileURLToPath(result.url);",
        "      if (resolved !== allowedRoot && !resolved.startsWith(`${allowedRoot}/`)) {",
        "        throw new Error(`Runtime resolved outside packaged pi-core: ${specifier} -> ${resolved}`);",
        "      }",
        "    }",
        "    return result;",
        "  },",
        "});",
        "",
      ].join("\n"),
    );
    const guardUrl = pathToFileURL(guardPath).href;
    const indexUrl = pathToFileURL(path.join(piCoreDir, "dist", "index.js")).href;

    execFileSync(
      nodePath,
      [
        "--import",
        guardUrl,
        "--input-type=module",
        "--eval",
        `await import(${JSON.stringify(indexUrl)});`,
      ],
      {
        cwd: piCoreDir,
        env: bundledNodeEnv(),
        encoding: "utf8",
        timeout: 60_000,
      },
    );

    const nodePtyDir = path.join(piCoreNodeModules, "node-pty");
    execFileSync(
      nodePath,
      [
        "--import",
        guardUrl,
        "--eval",
        `const nodePty = require(${JSON.stringify(nodePtyDir)}); if (!nodePty || !nodePty.native) throw new Error("node-pty native module failed to load");`,
      ],
      {
        cwd: piCoreDir,
        env: bundledNodeEnv(),
        encoding: "utf8",
        timeout: 60_000,
      },
    );
  } finally {
    rmSync(temporaryDir, { recursive: true, force: true });
  }
}
