import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PKG_DIR = path.resolve(__dirname, "..");
const REPO_ROOT = path.resolve(PKG_DIR, "..", "..");
const VENDOR_DIR = path.join(PKG_DIR, "vendor");
const LICENSE_DEST = path.join(PKG_DIR, "LICENSE");

const PACKAGES_TO_STAGE = [
  {
    name: "core",
    sourceDir: path.join(REPO_ROOT, "packages", "core"),
    targetDir: path.join(VENDOR_DIR, "core")
  },
  {
    name: "shopify-graphql",
    sourceDir: path.join(REPO_ROOT, "packages", "shopify-graphql"),
    targetDir: path.join(VENDOR_DIR, "shopify-graphql")
  }
];

function cleanStaged() {
  fs.rmSync(VENDOR_DIR, { recursive: true, force: true });
  fs.rmSync(LICENSE_DEST, { force: true });
}

function stageAll() {
  cleanStaged();

  for (const pkg of PACKAGES_TO_STAGE) {
    const entryFile = path.join(pkg.sourceDir, "index.mjs");
    if (!fs.existsSync(entryFile)) {
      throw new Error(`Missing required source entry for ${pkg.name}: ${entryFile}`);
    }
    fs.mkdirSync(pkg.targetDir, { recursive: true });
    const entries = fs.readdirSync(pkg.sourceDir, { withFileTypes: true });
    for (const entry of entries) {
      if (entry.isFile() && entry.name.endsWith(".mjs")) {
        fs.copyFileSync(
          path.join(pkg.sourceDir, entry.name),
          path.join(pkg.targetDir, entry.name)
        );
      }
    }
  }

  const rootLicense = path.join(REPO_ROOT, "LICENSE");
  if (!fs.existsSync(rootLicense)) {
    throw new Error(`Missing repository LICENSE file at ${rootLicense}`);
  }
  fs.copyFileSync(rootLicense, LICENSE_DEST);
}

if (process.argv.includes("--clean")) {
  cleanStaged();
} else {
  stageAll();
}
