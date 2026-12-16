// Build and Main share the same exact on-disk contract. This is not OpenCode
// project discovery: paths are derived only from the validated bundled registry.
import { createHash } from "node:crypto";
import { constants } from "node:fs";
import { lstat, open, readdir, realpath } from "node:fs/promises";
import path from "node:path";

export const openCodeSkillRegistryAsset = "skills/registry.json";
export const openCodeSkillLimits = Object.freeze({ count:16, screenCount:32, screenBodyBytes:1024 * 1024, assetBytes:64 * 1024, bodyBytes:128 * 1024 });
const skillId = /^[a-z][a-z0-9]*(?:-[a-z0-9]+)*$/;
const skillFile = id => `skills/${id}/SKILL.md`;
const invalid = reason => Error("Invalid bundled OpenCode skills: " + reason);
const isId = id => typeof id === "string" && id.length <= 64 && skillId.test(id);
const oneLine = text => typeof text === "string" && text !== "" && text.trim() === text &&
  Buffer.byteLength(text) <= 240 && !/[\p{Cc}\p{Cf}\p{Cs}\u2028\u2029]/u.test(text);
const exact = (row, fields) => row && typeof row === "object" && !Array.isArray(row) &&
  Object.keys(row).length === fields.length && fields.every(key => Object.hasOwn(row,key));
const digest = bytes => createHash("sha256").update(bytes).digest("hex");
const entryFields = ["id","when","dependencies"];
const relatedEntryFields = [...entryFields,"relatedSources"];
// An association is a screen hint, not an activation condition or tool grant.
const screenSources = new Set(["pipeline-catalog","pipeline-file","workflow-catalog","profile-catalog","git-conflict"]);

export function isOpenCodeSkillAsset(relative) {
  if (relative === openCodeSkillRegistryAsset) return true;
  if (typeof relative !== "string") return false;
  const parts = relative.split("/");
  return parts.length === 3 && parts[0] === "skills" && isId(parts[1]) && parts[2] === "SKILL.md";
}

function decode(bytes) {
  if (!bytes?.length || bytes.length > openCodeSkillLimits.assetBytes) throw invalid("missing or oversized asset");
  try { return new TextDecoder("utf-8",{fatal:true,ignoreBOM:true}).decode(bytes); }
  catch { throw invalid("expected UTF-8"); }
}

function parseRegistry(bytes) {
  let registry;
  try { registry = JSON.parse(decode(bytes)); }
  catch { throw invalid("expected a versioned registry"); }
  if (!exact(registry,["version","skills"]) || registry.version !== 1 ||
      !Array.isArray(registry.skills) || registry.skills.length > openCodeSkillLimits.count + openCodeSkillLimits.screenCount)
    throw invalid("unsupported registry shape");
  const ids = new Set();
  let screens = 0;
  for (const skill of registry.skills) {
    if ((!exact(skill,entryFields) && !exact(skill,relatedEntryFields)) ||
        !isId(skill.id) || ids.has(skill.id) ||
        !oneLine(skill.when) || !Array.isArray(skill.dependencies) ||
        skill.dependencies.length >= openCodeSkillLimits.count) throw invalid("invalid registry entry");
    if (Object.hasOwn(skill,"relatedSources")) {
      const sources = skill.relatedSources;
      if (!Array.isArray(sources) || sources.length > screenSources.size ||
          sources.some(source => !screenSources.has(source)) || new Set(sources).size !== sources.length)
        throw invalid("invalid related screen sources");
    }
    ids.add(skill.id);
    if (skill.id.startsWith("goga-ui-")) screens++;
  }
  if (screens > openCodeSkillLimits.screenCount || ids.size - screens > openCodeSkillLimits.count)
    throw invalid("catalogue count exceeded");
  for (const skill of registry.skills) {
    const seen = new Set();
    for (const dependency of skill.dependencies) {
      if (!exact(dependency,["id","when"]) || !ids.has(dependency.id) || dependency.id === skill.id ||
          !oneLine(dependency.when) || seen.has(dependency.id)) throw invalid("invalid dependency");
      seen.add(dependency.id);
    }
  }
  return registry.skills;
}

function bindSkills(assets, registry) {
  if (assets.size !== registry.length + 1) throw invalid("registered asset set differs");
  let domainBytes = 0, screenBytes = 0;
  return Object.freeze(registry.map(({id,when,dependencies,relatedSources}) => {
    const bytes = assets.get(skillFile(id));
    const content = decode(bytes);
    if (id.startsWith("goga-ui-") ? (screenBytes += bytes.length) > openCodeSkillLimits.screenBodyBytes :
        (domainBytes += bytes.length) > openCodeSkillLimits.bodyBytes) throw invalid("asset set too large");
    const header = /^---\r?\nname: ([a-z0-9-]+)\r?\ndescription: ([^\r\n]+)\r?\n---\r?\n/.exec(content);
    if (!header || header[1] !== id || !oneLine(header[2]) ||
        !content.slice(header[0].length).trim() || /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(content))
      throw invalid("invalid SKILL.md");
    return Object.freeze({id,when,description:header[2],
      dependencies:Object.freeze(dependencies.map(row => Object.freeze(row))),
      ...(relatedSources && {relatedSources:Object.freeze([...relatedSources])}), content,sha256:digest(bytes)});
  }));
}

/** Main uses this with verified bytes, never a project/user path. */
export function parseOpenCodeSkillAssets(assets) {
  if (assets.size === 0) return undefined; // old SDK closure with no skills tree
  return bindSkills(assets,parseRegistry(assets.get(openCodeSkillRegistryAsset)));
}

async function ordinarySkillFile(file) {
  if (await realpath(file) !== file) throw invalid("unexpected linked asset");
  // NONBLOCK prevents a substituted FIFO from blocking a packaging worker
  // before fstat can reject the type.
  const descriptor = await open(file,constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await descriptor.stat({bigint:true});
    if (!info.isFile() || info.nlink !== 1n || (info.mode & 0o022n) ||
        info.size < 1n || info.size > BigInt(openCodeSkillLimits.assetBytes))
      throw invalid("invalid file metadata");
    // Read exactly the bounded snapshot size, followed by a metadata check.
    const bytes = Buffer.alloc(Number(info.size));
    for (let offset = 0; offset < bytes.length;) {
      const {bytesRead} = await descriptor.read(bytes,offset,bytes.length - offset,offset);
      if (!bytesRead) throw invalid("asset changed while reading");
      offset += bytesRead;
    }
    const after = await lstat(file,{bigint:true});
    if (!after.isFile() || after.nlink !== 1n ||
        info.ino !== after.ino || info.dev !== after.dev || info.size !== after.size ||
        info.mtimeNs !== after.mtimeNs || info.ctimeNs !== after.ctimeNs)
      throw invalid("asset changed while reading");
    return bytes;
  } finally { await descriptor.close(); }
}

/** Build scripts may accept a wholly absent old directory; once present its
 * own registry must account for every exact, ordinary entry in the tree. */
export async function readOpenCodeSkillTree(root) {
  try {
    const info = await lstat(root).catch(error => {
      if (error.code !== "ENOENT") throw error;
    });
    if (!info) return undefined;
    if (!info.isDirectory() || await realpath(root) !== root) throw invalid("unexpected skills directory");
    const top = new Map((await readdir(root,{withFileTypes:true})).map(entry => [entry.name,entry]));
    if (!top.get("registry.json")?.isFile()) throw invalid("missing registry.json");
    const bytes = await ordinarySkillFile(path.join(root,"registry.json"));
    const registry = parseRegistry(bytes);
    if (top.size !== registry.length + 1) throw invalid("unexpected registry directory entries");
    const assets = new Map([[openCodeSkillRegistryAsset,bytes]]);
    for (const {id} of registry) {
      if (!top.get(id)?.isDirectory()) throw invalid("missing registered directory");
      const directory = path.join(root,id);
      if (await realpath(directory) !== directory) throw invalid("unexpected linked directory");
      const children = await readdir(directory,{withFileTypes:true});
      if (children.length !== 1 || children[0].name !== "SKILL.md" || !children[0].isFile())
        throw invalid("expected only SKILL.md in registered directory");
      assets.set(skillFile(id),await ordinarySkillFile(path.join(directory,"SKILL.md")));
    }
    return {assets,skills:bindSkills(assets,registry)};
  } catch (error) {
    if (error?.code) throw invalid("could not read exact skill assets");
    throw error;
  }
}
