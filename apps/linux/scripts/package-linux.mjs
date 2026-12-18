#!/usr/bin/env node
import { execFileSync, spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";

const scriptDir = path.dirname(fileURLToPath(import.meta.url));
const linuxDir = path.resolve(scriptDir, "..");
const repoRoot = path.resolve(linuxDir, "../..");
const linuxPackage = JSON.parse(fs.readFileSync(path.join(linuxDir, "package.json"), "utf8"));

const { values: options } = parseArgs({
  options: {
    "skip-build": { type: "boolean", default: false },
    out: { type: "string" },
    version: { type: "string" },
  },
});

const version = options.version ?? linuxPackage.version;
const outDir = path.resolve(process.cwd(), options.out ?? path.join(linuxDir, "release"));
const unpackedDir = path.join(outDir, "linux-unpacked");
const resourcesDir = path.join(unpackedDir, "resources");
const piCoreStagedDir = path.join(resourcesDir, "pi-core");
const temporaryRoot = path.join(outDir, ".package-linux-tmp");
const debRoot = path.join(temporaryRoot, "deb-root");
const appDir = path.join(temporaryRoot, "AppDir");
const appImagePath = path.join(outDir, `pi-gui-${version}-x86_64.AppImage`);
const debPath = path.join(outDir, `pi-gui_${version}_amd64.deb`);
const debVersion = version.replace(/-/g, "~");

const budgets = {
  appImage: 79227235,
  deb: 59939028,
  unpacked: 250996824,
};

// The desktop dependency manifest pins the Mistral SDK for the shared provider
// surface; keep it alongside the pi-core runtime closure.
const additionalRuntimePackages = ["@mistralai/mistralai"];

const commandEnv = { ...process.env };
if (!commandEnv.COREPACK_HOME) {
  commandEnv.COREPACK_HOME = "/tmp/corepack";
}

function run(command, args, options = {}) {
  console.log(`$ ${command} ${args.join(" ")}`);
  execFileSync(command, args, {
    cwd: repoRoot,
    stdio: "inherit",
    env: commandEnv,
    ...options,
  });
}

function readJson(filePath) {
  return JSON.parse(fs.readFileSync(filePath, "utf8"));
}

function resolveDependency(fromDir, dependencyName) {
  let directory = fromDir;
  for (;;) {
    const candidate = path.join(directory, "node_modules", ...dependencyName.split("/"));
    if (fs.existsSync(path.join(candidate, "package.json"))) {
      return fs.realpathSync(candidate);
    }
    const parent = path.dirname(directory);
    if (parent === directory) {
      return null;
    }
    directory = parent;
  }
}

function isWorkspacePackage(realDirectory) {
  const packagesRoot = path.join(repoRoot, "packages") + path.sep;
  return realDirectory.startsWith(packagesRoot);
}

function copyPackage(sourceDir, destDir, workspace) {
  fs.mkdirSync(destDir, { recursive: true });
  if (workspace) {
    fs.copyFileSync(path.join(sourceDir, "package.json"), path.join(destDir, "package.json"));
    const pkg = readJson(path.join(sourceDir, "package.json"));
    const entries = new Set(["dist"]);
    for (const entry of pkg.files ?? []) {
      if (typeof entry !== "string" || entry.includes("*") || entry.startsWith("!")) {
        continue;
      }
      if (entry !== "package.json") {
        entries.add(entry);
      }
    }
    for (const entry of entries) {
      const source = path.join(sourceDir, entry);
      if (!fs.existsSync(source)) {
        continue;
      }
      const destination = path.join(destDir, entry);
      fs.mkdirSync(path.dirname(destination), { recursive: true });
      fs.cpSync(source, destination, { recursive: true, dereference: true });
    }
    return;
  }
  fs.cpSync(sourceDir, destDir, {
    recursive: true,
    dereference: true,
    filter(source) {
      if (source === sourceDir) {
        return true;
      }
      return path.basename(source) !== "node_modules";
    },
  });
}

function stagePiCoreDependencies() {
  const rootNodeModules = path.join(piCoreStagedDir, "node_modules");
  const placements = new Map();
  const queue = [];

  function enqueue(sourceDir, destDir) {
    if (placements.has(destDir)) {
      return;
    }
    placements.set(destDir, sourceDir);
    copyPackage(sourceDir, destDir, isWorkspacePackage(sourceDir));
    queue.push({ sourceDir, destDir });
  }

  function placeDependency(parentSourceDir, parentDestDir, dependencyName, optional) {
    const sourceDir = resolveDependency(parentSourceDir, dependencyName);
    if (!sourceDir) {
      if (optional) {
        console.warn(
          `Skipping missing optional dependency ${dependencyName} from ${parentSourceDir}`,
        );
        return;
      }
      throw new Error(
        `Missing runtime dependency ${dependencyName} required by ${parentSourceDir}`,
      );
    }

    const rootDest = path.join(rootNodeModules, ...dependencyName.split("/"));
    const existingSource = placements.get(rootDest);
    if (existingSource === undefined) {
      enqueue(sourceDir, rootDest);
      return;
    }
    if (existingSource === sourceDir) {
      return;
    }

    const nestedDest = path.join(parentDestDir, "node_modules", ...dependencyName.split("/"));
    const nestedSource = placements.get(nestedDest);
    if (nestedSource === undefined) {
      enqueue(sourceDir, nestedDest);
      return;
    }
    if (nestedSource !== sourceDir) {
      throw new Error(
        `Conflicting versions for ${dependencyName} under ${parentDestDir}: ${nestedSource} vs ${sourceDir}`,
      );
    }
  }

  function processDependencies(sourceDir, destDir) {
    const pkg = readJson(path.join(sourceDir, "package.json"));
    for (const dependencyName of Object.keys(pkg.dependencies ?? {})) {
      placeDependency(sourceDir, destDir, dependencyName, false);
    }
    for (const dependencyName of Object.keys(pkg.optionalDependencies ?? {})) {
      placeDependency(sourceDir, destDir, dependencyName, true);
    }
  }

  const piCoreSourceDir = fs.realpathSync(path.join(repoRoot, "packages", "pi-core"));
  fs.mkdirSync(piCoreStagedDir, { recursive: true });
  fs.copyFileSync(
    path.join(piCoreSourceDir, "package.json"),
    path.join(piCoreStagedDir, "package.json"),
  );
  fs.cpSync(path.join(piCoreSourceDir, "dist"), path.join(piCoreStagedDir, "dist"), {
    recursive: true,
    dereference: true,
  });

  processDependencies(piCoreSourceDir, piCoreStagedDir);
  for (const packageName of additionalRuntimePackages) {
    placeDependency(repoRoot, piCoreStagedDir, packageName, false);
  }
  while (queue.length > 0) {
    const current = queue.shift();
    processDependencies(current.sourceDir, current.destDir);
  }
}

function walkEntries(directory, onEntry) {
  for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
    const fullPath = path.join(directory, entry.name);
    const descend = onEntry(fullPath, entry);
    if (entry.isDirectory() && descend !== false) {
      walkEntries(fullPath, onEntry);
    }
  }
}

function pruneStagedPiCore() {
  const rootNodeModules = path.join(piCoreStagedDir, "node_modules");
  const removableFilePattern = /\.(?:d\.ts|d\.mts|d\.cts|map)$|\.tsbuildinfo$/;
  const removableDirectoryNames = new Set([
    "test",
    "tests",
    "__tests__",
    "docs",
    "example",
    "examples",
  ]);

  walkEntries(piCoreStagedDir, (fullPath, entry) => {
    if (entry.isFile() && removableFilePattern.test(entry.name)) {
      fs.rmSync(fullPath, { force: true });
    }
  });

  if (fs.existsSync(rootNodeModules)) {
    walkEntries(rootNodeModules, (fullPath, entry) => {
      if (!entry.isDirectory()) {
        return true;
      }
      if (entry.name === "prebuilds") {
        for (const child of fs.readdirSync(fullPath, { withFileTypes: true })) {
          if (child.isDirectory() && child.name !== "linux-x64") {
            fs.rmSync(path.join(fullPath, child.name), { recursive: true, force: true });
          }
        }
        return true;
      }
      if (removableDirectoryNames.has(entry.name)) {
        const relativeSegments = path.relative(rootNodeModules, fullPath).split(path.sep);
        const parentSegments = relativeSegments.slice(0, -1);
        if (!parentSegments.includes("dist") && !parentSegments.includes("src")) {
          fs.rmSync(fullPath, { recursive: true, force: true });
          return false;
        }
      }
      return true;
    });
  }

  const removeEmptyDirectories = (directory) => {
    for (const entry of fs.readdirSync(directory, { withFileTypes: true })) {
      if (!entry.isDirectory()) {
        continue;
      }
      const child = path.join(directory, entry.name);
      removeEmptyDirectories(child);
      if (fs.readdirSync(child).length === 0) {
        fs.rmdirSync(child);
      }
    }
  };
  removeEmptyDirectories(piCoreStagedDir);

  const ptyNode = path.join(rootNodeModules, "node-pty", "build", "Release", "pty.node");
  if (!fs.existsSync(ptyNode)) {
    throw new Error(`Bundled node-pty native module is missing: ${ptyNode}`);
  }
}

function assertNoElectronFiles(directory) {
  walkEntries(directory, (fullPath, entry) => {
    if (entry.name.toLowerCase().includes("electron")) {
      throw new Error(`Unexpected Electron artifact in Linux package: ${fullPath}`);
    }
    return true;
  });
}

function directorySizeBytes(directory) {
  let total = 0;
  walkEntries(directory, (fullPath, entry) => {
    if (entry.isFile()) {
      total += fs.statSync(fullPath).size;
    }
    return true;
  });
  return total;
}

function writeExecutable(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents, { mode: 0o755 });
  fs.chmodSync(filePath, 0o755);
}

function writeFile(filePath, contents) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, contents);
}

function copyApplicationPayload(destination) {
  fs.cpSync(unpackedDir, destination, { recursive: true, dereference: true });
}

const desktopEntry = `[Desktop Entry]
Type=Application
Name=Pi
Comment=Codex-style desktop app for the pi coding agent
Exec=/usr/bin/pi-gui %U
Icon=pi-gui
Terminal=false
Categories=Development;IDE;
StartupWMClass=pi-gui
`;

const appImageDesktopEntry = `[Desktop Entry]
Type=Application
Name=Pi
Comment=Codex-style desktop app for the pi coding agent
Exec=pi-gui
Icon=pi-gui
Terminal=false
Categories=Development;
StartupWMClass=pi-gui
`;

const postinst = `#!/bin/sh
set -e
if [ "$1" = "configure" ]; then
  if command -v update-alternatives >/dev/null 2>&1; then
    if ! update-alternatives --install /usr/bin/pi-gui pi-gui /opt/pi-gui/pi-gui 100; then
      ln -sf /opt/pi-gui/pi-gui /usr/bin/pi-gui
    fi
  else
    ln -sf /opt/pi-gui/pi-gui /usr/bin/pi-gui
  fi
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
  fi
fi
exit 0
`;

const postrm = `#!/bin/sh
set -e
if [ "$1" = "remove" ] || [ "$1" = "purge" ]; then
  if command -v update-alternatives >/dev/null 2>&1; then
    update-alternatives --remove pi-gui /opt/pi-gui/pi-gui >/dev/null 2>&1 || true
  fi
  if [ -L /usr/bin/pi-gui ] || [ -e /usr/bin/pi-gui ]; then
    rm -f /usr/bin/pi-gui
  fi
  if [ -L /etc/alternatives/pi-gui ] || [ -e /etc/alternatives/pi-gui ]; then
    rm -f /etc/alternatives/pi-gui
  fi
  if command -v update-desktop-database >/dev/null 2>&1; then
    update-desktop-database -q /usr/share/applications || true
  fi
  if command -v gtk-update-icon-cache >/dev/null 2>&1; then
    gtk-update-icon-cache -q -t -f /usr/share/icons/hicolor || true
  fi
fi
exit 0
`;

function buildDebianPackage() {
  const optDir = path.join(debRoot, "opt", "pi-gui");
  copyApplicationPayload(optDir);
  writeFile(path.join(debRoot, "usr", "share", "applications", "pi-gui.desktop"), desktopEntry);
  fs.mkdirSync(path.join(debRoot, "usr", "share", "icons", "hicolor", "512x512", "apps"), {
    recursive: true,
  });
  fs.copyFileSync(
    path.join(repoRoot, "apps", "desktop", "resources", "icon.png"),
    path.join(debRoot, "usr", "share", "icons", "hicolor", "512x512", "apps", "pi-gui.png"),
  );
  fs.mkdirSync(path.join(debRoot, "usr", "share", "icons", "hicolor", "128x128", "apps"), {
    recursive: true,
  });
  fs.copyFileSync(
    path.join(linuxDir, "src-tauri", "icons", "icon.png"),
    path.join(debRoot, "usr", "share", "icons", "hicolor", "128x128", "apps", "pi-gui.png"),
  );

  const installedSizeKiB = Math.ceil(directorySizeBytes(debRoot) / 1024);
  const control = `Package: pi-gui
Version: ${debVersion}
Architecture: amd64
Section: devel
Priority: optional
Maintainer: Bernardo Dauber <127885983+Bernardo-Dauber@users.noreply.github.com>
Homepage: https://github.com/Bernardo-Dauber/pi-gui
Installed-Size: ${installedSizeKiB}
Depends: libwebkit2gtk-4.1-0, libgtk-3-0 | libgtk-3-0t64, libgdk-pixbuf-2.0-0, libcairo2, libglib2.0-0 | libglib2.0-0t64, libsoup-3.0-0, libjavascriptcoregtk-4.1-0, libdbus-1-3, xdg-utils
Description: Codex-style desktop app for the pi coding agent
 A native Linux desktop interface for pi coding agent sessions, workspaces, and tools.
`;
  writeFile(path.join(debRoot, "DEBIAN", "control"), control);
  writeExecutable(path.join(debRoot, "DEBIAN", "postinst"), postinst);
  writeExecutable(path.join(debRoot, "DEBIAN", "postrm"), postrm);
  run("dpkg-deb", ["--root-owner-group", "-Zxz", "--build", debRoot, debPath]);
}

function findOnPath(name) {
  for (const directory of (process.env.PATH ?? "").split(path.delimiter)) {
    if (!directory) {
      continue;
    }
    const candidate = path.join(directory, name);
    if (fs.existsSync(candidate)) {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
        return candidate;
      } catch {
        // Keep looking for an executable candidate.
      }
    }
  }
  return null;
}

function buildAppImage() {
  copyApplicationPayload(appDir);
  writeExecutable(
    path.join(appDir, "AppRun"),
    `#!/bin/sh
HERE="$(dirname "$(readlink -f "$0")")"
exec "$HERE/pi-gui" "$@"
`,
  );
  writeFile(path.join(appDir, "pi-gui.desktop"), appImageDesktopEntry);
  const iconPath = path.join(repoRoot, "apps", "desktop", "resources", "icon.png");
  fs.copyFileSync(iconPath, path.join(appDir, "pi-gui.png"));
  fs.copyFileSync(iconPath, path.join(appDir, ".DirIcon"));

  const appimagetool =
    process.env.APPIMAGETOOL ??
    findOnPath("appimagetool") ??
    [
      "/home/box/.local/bin/appimagetool",
      "/usr/local/bin/appimagetool",
      "/usr/bin/appimagetool",
    ].find((candidate) => fs.existsSync(candidate));
  if (!appimagetool) {
    throw new Error("appimagetool not found in PATH or /home/box/.local/bin/appimagetool");
  }
  const appImageEnv = {
    ...commandEnv,
    ARCH: "x86_64",
    APPIMAGE_EXTRACT_AND_RUN: "1",
  };
  const compressors = ["xz", "zstd"];
  let built = false;
  for (const compression of compressors) {
    console.log(`$ ${appimagetool} --comp ${compression} ${appDir} ${appImagePath}`);
    const result = spawnSync(appimagetool, ["--comp", compression, appDir, appImagePath], {
      cwd: outDir,
      stdio: "inherit",
      env: appImageEnv,
    });
    if (result.error) {
      throw result.error;
    }
    if (result.status === 0) {
      built = true;
      break;
    }
    fs.rmSync(appImagePath, { force: true });
    if (compression === "xz") {
      console.warn("appimagetool xz compression is unavailable; retrying with zstd.");
    }
  }
  if (!built) {
    throw new Error(`appimagetool failed to build ${appImagePath}`);
  }
}

function duBytes(target) {
  const output = execFileSync("du", ["-sb", target], { encoding: "utf8" });
  const bytes = Number.parseInt(output.trim().split(/\s+/)[0], 10);
  if (!Number.isFinite(bytes)) {
    throw new Error(`Could not read du size for ${target}: ${output}`);
  }
  return bytes;
}

if (!options["skip-build"]) {
  run("pnpm", ["run", "build:shared"]);
  run("pnpm", ["--filter", "@pi-gui/linux", "run", "build:renderer"]);
  run("cargo", [
    "build",
    "--release",
    "--manifest-path",
    path.join(linuxDir, "src-tauri", "Cargo.toml"),
  ]);
}

fs.rmSync(unpackedDir, { recursive: true, force: true });
fs.rmSync(temporaryRoot, { recursive: true, force: true });
fs.rmSync(appImagePath, { force: true });
fs.rmSync(debPath, { force: true });
fs.mkdirSync(resourcesDir, { recursive: true });
fs.mkdirSync(temporaryRoot, { recursive: true });

const builtBinary = path.join(linuxDir, "src-tauri", "target", "release", "pi-gui-linux");
if (!fs.existsSync(builtBinary)) {
  throw new Error(`Built Linux binary not found: ${builtBinary}`);
}
const stagedBinary = path.join(unpackedDir, "pi-gui");
fs.copyFileSync(builtBinary, stagedBinary);
fs.chmodSync(stagedBinary, 0o755);
run("strip", ["--strip-unneeded", stagedBinary]);

fs.copyFileSync(
  path.join(repoRoot, "apps", "desktop", "resources", "icon.png"),
  path.join(resourcesDir, "icon.png"),
);

const sourceNode = fs.realpathSync(process.execPath);
const nodeHeader = Buffer.alloc(4);
const nodeFd = fs.openSync(sourceNode, "r");
fs.readSync(nodeFd, nodeHeader, 0, nodeHeader.length, 0);
fs.closeSync(nodeFd);
if (!nodeHeader.equals(Buffer.from([0x7f, 0x45, 0x4c, 0x46]))) {
  throw new Error(`Expected a native ELF Node binary at ${sourceNode}`);
}
fs.mkdirSync(path.join(resourcesDir, "bin"), { recursive: true });
const stagedNode = path.join(resourcesDir, "bin", "node");
fs.copyFileSync(sourceNode, stagedNode);
fs.chmodSync(stagedNode, 0o755);
run("strip", ["--strip-unneeded", stagedNode]);

stagePiCoreDependencies();
pruneStagedPiCore();
assertNoElectronFiles(unpackedDir);

buildDebianPackage();
buildAppImage();
assertNoElectronFiles(unpackedDir);
fs.rmSync(temporaryRoot, { recursive: true, force: true });

const measurements = [
  ["AppImage", appImagePath, budgets.appImage],
  ["Debian package", debPath, budgets.deb],
  ["linux-unpacked", unpackedDir, budgets.unpacked],
];
for (const [label, target, budget] of measurements) {
  const bytes = duBytes(target);
  console.log(`${label}: ${bytes} bytes (budget <= ${budget} bytes)`);
  if (bytes > budget) {
    throw new Error(`${label} exceeds budget: ${bytes} > ${budget} bytes`);
  }
}
console.log(`Packaged Linux ${version} release in ${outDir}`);
