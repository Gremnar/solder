// @ts-check
"use strict";
/**
 * Builds gremnar.solder-<version>.vsix (<publisher>.<name>-<version>.vsix) with no packages: a .vsix is a zip holding extension.vsixmanifest,
 * [Content_Types].xml and the extension under extension/. Run: node build/vsix.js
 */
const fs = require("node:fs");
const path = require("node:path");
const zlib = require("node:zlib");
const { createHash } = require("node:crypto");

const root = path.resolve(__dirname, "..");
// What ships: nothing else (no tests, private notes, or repo-only docs — only docs/REFERENCE.md for solder:help).
const INCLUDE = ["package.json", "README.md", "CHANGELOG.md", "SECURITY.md", "LICENSE", "docs/REFERENCE.md", "src", "media"];
const files = extensionFiles();
/** @param {string} name */
function text(name) {
  const file = files.find((f) => f.name === "extension/" + name);
  if (!file) throw new Error("Missing " + name);
  return file.data.toString("utf8");
}
const manifest = JSON.parse(text("package.json"));

/** The repository on GitHub, from package.json: the Marketplace's links point there. */
const repository = String(manifest.repository?.url || "").replace(/\.git$/, "");
if (!/^https:\/\/github\.com\/[\w.-]+\/[\w.-]+$/.test(repository)) throw new Error("package.json needs repository.url on github.com");
const rawBase = repository.replace("https://github.com/", "https://raw.githubusercontent.com/") + "/HEAD/";
const blobBase = repository + "/blob/HEAD/";

/**
 * The Marketplace's copy of the README. It can't show relative links, so images point at the repository's raw
 * files and other links at its pages (as vsce does). The README that ships stays relative: the Guide shows it
 * from the extension's own folder, with no network.
 * @param {string} text
 */
function marketplaceReadme(text) {
  return text.replace(/(!?)\[([^\]]*)\]\(([^)\s]+)\)/g, (whole, bang, label, target) => {
    if (/^([a-z]+:|#)/i.test(target)) return whole;
    return `${bang}[${label}](${(bang ? rawBase : blobBase) + target.replace(/^\.?\//, "")})`;
  }).replace(/(<img\s[^>]*src=")([^"]+)"/g, (whole, head, target) =>
    /^([a-z]+:|#)/i.test(target) ? whole : `${head}${rawBase + target.replace(/^\.?\//, "")}"`);
}

/** @returns {{name: string, data: Buffer}[]} */
function extensionFiles() {
  const files = [];
  /** @param {string} relative */
  const walk = (relative) => {
    const full = path.join(root, relative);
    const stat = fs.lstatSync(full);
    if (stat.isSymbolicLink()) throw new Error("Refusing symlink: " + relative);
    if (stat.isDirectory()) {
      for (const name of fs.readdirSync(full).sort()) walk(path.join(relative, name));
    } else {
      // vsce names the license LICENSE.txt; the Marketplace looks for that.
      const name = relative === "LICENSE" ? "LICENSE.txt" : relative;
      if (!stat.isFile()) throw new Error("Not a regular file: " + relative);
      const data = /\.(js|json|css|html|md|svg|txt)$/i.test(name)
        ? Buffer.from(fs.readFileSync(full, "utf8").replace(/\r\n/g, "\n")) : fs.readFileSync(full);
      files.push({ name: "extension/" + name.split(path.sep).join("/"), data });
    }
  };
  for (const item of INCLUDE) {
    // Explicit nested inputs (docs/REFERENCE.md) bypass the directory walk.
    for (let dir = path.dirname(item); dir !== "."; dir = path.dirname(dir)) {
      if (fs.lstatSync(path.join(root, dir)).isSymbolicLink()) throw new Error("Refusing symlink: " + dir);
    }
    walk(item);
  }
  return files;
}

/** @param {string} text */
const xml = (text) => String(text).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

function vsixManifest() {
  const m = manifest;
  return `<?xml version="1.0" encoding="utf-8"?>
<PackageManifest Version="2.0.0" xmlns="http://schemas.microsoft.com/developer/vsx-schema/2011" xmlns:d="http://schemas.microsoft.com/developer/vsx-schema-design/2011">
  <Metadata>
    <Identity Language="en-US" Id="${xml(m.name)}" Version="${xml(m.version)}" Publisher="${xml(m.publisher)}" />
    <DisplayName>${xml(m.displayName)}</DisplayName>
    <Description xml:space="preserve">${xml(m.description)}</Description>
    <Tags>${xml((m.keywords || []).join(","))}</Tags>
    <Categories>${xml((m.categories || []).join(","))}</Categories>
    <GalleryFlags>Public${m.preview ? " Preview" : ""}</GalleryFlags>
    <Properties>
      <Property Id="Microsoft.VisualStudio.Code.Engine" Value="${xml(m.engines.vscode)}" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionDependencies" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionPack" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExtensionKind" Value="${xml((m.extensionKind || ["workspace"]).join(","))}" />
      <Property Id="Microsoft.VisualStudio.Code.LocalizedLanguages" Value="" />
      <Property Id="Microsoft.VisualStudio.Code.ExecutesCode" Value="true" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Source" Value="${xml(repository)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Getting Started" Value="${xml(repository)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.GitHub" Value="${xml(repository)}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Support" Value="${xml(m.bugs?.url || repository + "/issues")}" />
      <Property Id="Microsoft.VisualStudio.Services.Links.Learn" Value="${xml(m.homepage || repository)}" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Color" Value="${xml(m.galleryBanner?.color || "")}" />
      <Property Id="Microsoft.VisualStudio.Services.Branding.Theme" Value="${xml(m.galleryBanner?.theme || "default")}" />
      <Property Id="Microsoft.VisualStudio.Services.Content.Pricing" Value="${xml(m.pricing || "Free")}" />
      <Property Id="Microsoft.VisualStudio.Services.GitHubFlavoredMarkdown" Value="true" />
    </Properties>
    <License>extension/LICENSE.txt</License>${m.icon ? `
    <Icon>extension/${xml(m.icon)}</Icon>` : ""}
  </Metadata>
  <Installation>
    <InstallationTarget Id="Microsoft.VisualStudio.Code" />
  </Installation>
  <Dependencies />
  <Assets>
    <Asset Type="Microsoft.VisualStudio.Code.Manifest" Path="extension/package.json" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Details" Path="extension/readme.marketplace.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.Changelog" Path="extension/CHANGELOG.md" Addressable="true" />
    <Asset Type="Microsoft.VisualStudio.Services.Content.License" Path="extension/LICENSE.txt" Addressable="true" />${m.icon ? `
    <Asset Type="Microsoft.VisualStudio.Services.Icons.Default" Path="extension/${xml(m.icon)}" Addressable="true" />` : ""}
  </Assets>
</PackageManifest>
`;
}

/** @param {string[]} names */
function contentTypes(names) {
  const types = { ".json": "application/json", ".js": "application/javascript", ".css": "text/css", ".html": "text/html",
    ".svg": "image/svg+xml", ".png": "image/png", ".md": "text/markdown", ".txt": "text/plain", ".vsixmanifest": "text/xml" };
  const used = [...new Set(names.map((name) => path.extname(name).toLowerCase()).filter(Boolean))].sort();
  return `<?xml version="1.0" encoding="utf-8"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
${used.map((ext) => `  <Default Extension="${ext}" ContentType="${/** @type {any} */ (types)[ext] || "application/octet-stream"}" />`).join("\n")}
</Types>
`;
}

/** A plain zip (deflate, no zip64): enough for an extension. @param {{name: string, data: Buffer}[]} files */
function zip(files) {
  const locals = [];
  const centrals = [];
  let offset = 0;
  const time = dosTime();
  for (const file of files) {
    const name = Buffer.from(file.name, "utf8");
    const packed = zlib.deflateRawSync(file.data, { level: 9 });
    const crc = zlib.crc32(file.data);
    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(20, 4);       // version needed
    local.writeUInt16LE(0x0800, 6);   // UTF-8 names
    local.writeUInt16LE(8, 8);        // deflate
    local.writeUInt32LE(time, 10);
    local.writeUInt32LE(crc >>> 0, 14);
    local.writeUInt32LE(packed.length, 18);
    local.writeUInt32LE(file.data.length, 22);
    local.writeUInt16LE(name.length, 26);
    local.writeUInt16LE(0, 28);
    locals.push(local, name, packed);
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(20, 4);
    central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0800, 8);
    central.writeUInt16LE(8, 10);
    central.writeUInt32LE(time, 12);
    central.writeUInt32LE(crc >>> 0, 16);
    central.writeUInt32LE(packed.length, 20);
    central.writeUInt32LE(file.data.length, 24);
    central.writeUInt16LE(name.length, 28);
    central.writeUInt32LE(offset, 42);
    centrals.push(central, name);
    offset += local.length + name.length + packed.length;
  }
  const directory = Buffer.concat(centrals);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(files.length, 8);
  end.writeUInt16LE(files.length, 10);
  end.writeUInt32LE(directory.length, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...locals, directory, end]);
}

// DOS dates start in 1980 and have two-second resolution. Use UTC on every host.
function dosTime() {
  const epoch = process.env.SOURCE_DATE_EPOCH ?? "0";
  const d = new Date(Math.max(315532800, Number(epoch)) * 1000);
  if (!/^\d+$/.test(epoch) || !Number.isFinite(d.getTime()) || d.getUTCFullYear() > 2107) throw new Error("Invalid SOURCE_DATE_EPOCH");
  return (((d.getUTCFullYear() - 1980) << 25) | ((d.getUTCMonth() + 1) << 21) | (d.getUTCDate() << 16) |
    (d.getUTCHours() << 11) | (d.getUTCMinutes() << 5) | (d.getUTCSeconds() >> 1)) >>> 0;
}

const all = [
  { name: "extension.vsixmanifest", data: Buffer.from(vsixManifest(), "utf8") },
  { name: "[Content_Types].xml", data: Buffer.from(contentTypes(["x.vsixmanifest", ...files.map((f) => f.name)]), "utf8") },
  ...files,
  { name: "extension/readme.marketplace.md", data: Buffer.from(marketplaceReadme(text("README.md")), "utf8") },
];
if (!manifest.publisher || !manifest.name || !manifest.version) throw new Error("package.json needs publisher, name, and version");
const out = path.join(root, `${manifest.publisher}.${manifest.name}-${manifest.version}.vsix`);
const archive = zip(all);
fs.writeFileSync(out, archive);
for (const { name, data } of [...all, { name: path.basename(out), data: archive }]) {
  console.log(createHash("sha256").update(data).digest("hex") + "  " + name);
}
console.log(`${all.length} members, ${archive.length} bytes`);
