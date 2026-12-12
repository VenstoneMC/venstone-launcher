/**
 * Section « Stockage » des paramètres : place prise par le launcher, versions de Minecraft et
 * instances officielles installées, et nettoyage de ce qui ne sert plus (bibliothèques et
 * ressources des versions supprimées, versions de Java remplacées, dossiers d'instances
 * orphelins, fichiers temporaires). Même principe que le launcher Android.
 *
 * Organisation du dossier du jeu (minecraft-java-core) :
 *   versions/<id>/                 JSON, .jar et natives d'une version de Minecraft
 *   libraries/                     bibliothèques des versions de Minecraft
 *   loader/<type>/versions/<id>/   JSON d'une version de Fabric, Quilt, Forge...
 *   loader/<type>/libraries/       bibliothèques de ce loader
 *   assets/indexes, assets/objects ressources (sons, langues...), partagées entre versions
 *   runtime/jre-.../               Java téléchargé
 *   instances/<nom>/               fichiers d'une instance (mondes partagés : jonctions vers shared/)
 *   launcher-cache/<nom>.json      de quoi relancer l'instance hors-ligne
 *
 * Les mondes et captures d'écran (shared/) ne sont jamais touchés.
 */

const fs = require('fs');
const fsp = fs.promises;
const os = require('os');
const path = require('path');

import { instanceFolder, launchCacheFile } from './instances.js';
import { unlinkSharedData } from './shared.js';

/** Loaders dont on sait lister toutes les bibliothèques (Forge et NeoForge en génèrent d'autres à l'installation). */
const SIMPLE_LOADERS = ['fabric', 'quilt', 'legacyfabric'];
const LOADER_NAMES = { fabric: 'Fabric', quilt: 'Quilt', legacyfabric: 'Legacy Fabric', forge: 'Forge', neoforge: 'NeoForge' };
/** Un dossier temporaire plus récent est peut-être en cours d'utilisation (import, téléchargement). */
const TEMP_MIN_AGE = 24 * 3600 * 1000;

/* ------------------------------------------------------------------ */
/* Outils                                                              */
/* ------------------------------------------------------------------ */

/** « 1,2 Go », « 350 Mo », « 12 Ko ». */
export function formatBytes(bytes) {
    if (bytes == null || bytes < 0) return '?';
    if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1).replace('.', ',')} Go`;
    if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} Mo`;
    return `${Math.max(1, Math.round(bytes / 1024))} Ko`;
}

async function exists(p) {
    try { await fsp.access(p); return true; } catch { return false; }
}

async function readJson(file) {
    try { return JSON.parse(await fsp.readFile(file, 'utf8')); } catch { return null; }
}

async function listDirs(dir) {
    try {
        return (await fsp.readdir(dir, { withFileTypes: true })).filter(e => e.isDirectory()).map(e => e.name);
    } catch {
        return [];
    }
}

/**
 * Tous les fichiers sous `root` (sans suivre les liens : les mondes partagés ne comptent pas deux fois).
 * @returns {Promise<Array<{path: string, size: number}>>}
 */
async function walk(root) {
    let files = [];
    let stack = [root];
    while (stack.length) {
        let dir = stack.pop();
        let entries;
        try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { continue; }
        await Promise.all(entries.map(async entry => {
            let full = path.join(dir, entry.name);
            let stat;
            try { stat = await fsp.lstat(full); } catch { return; }
            if (stat.isSymbolicLink()) return;
            if (stat.isDirectory()) stack.push(full);
            else files.push({ path: full, size: stat.size });
        }));
    }
    return files;
}

/** Taille d'un fichier ou d'un dossier (0 s'il n'existe pas). */
export async function sizeOf(p) {
    let stat;
    try { stat = await fsp.lstat(p); } catch { return 0; }
    if (stat.isSymbolicLink()) return 0;
    if (!stat.isDirectory()) return stat.size;
    return (await walk(p)).reduce((sum, f) => sum + f.size, 0);
}

/** Chemin relatif avec des « / ». */
function relative(root, file) {
    return path.relative(root, file).split(path.sep).join('/');
}

/** Compare deux chemins sans tenir compte de la casse ni des séparateurs. */
function norm(p) {
    return path.resolve(p).replace(/\\/g, '/').replace(/\/$/, '').toLowerCase();
}

/** `child` est-il dans `parent` (ou égal) ? */
function inside(child, parent) {
    let c = norm(child), p = norm(parent);
    return c === p || c.startsWith(`${p}/`);
}

/** « groupe:artefact:version[:classifieur][@ext] » vers groupe/artefact/version/artefact-version[-classifieur].ext */
export function mavenPath(name) {
    let extension = 'jar';
    let at = name.indexOf('@');
    if (at >= 0) {
        extension = name.slice(at + 1);
        name = name.slice(0, at);
    }
    let parts = name.split(':');
    if (parts.length < 3) return null;
    let file = `${parts[1]}-${parts[2]}${parts.length > 3 ? `-${parts[3]}` : ''}.${extension}`;
    return `${parts[0].replace(/\./g, '/')}/${parts[1]}/${parts[2]}/${file}`;
}

/** Chemins (relatifs à libraries/) des bibliothèques déclarées par un JSON de version ou de loader. */
function collectLibraries(json, paths) {
    for (let library of json?.libraries || []) {
        if (!library || typeof library !== 'object') continue;
        if (library.name) {
            let p = mavenPath(library.name);
            if (p) paths.add(p);
            // Natifs déclarés par classifieur : on garde tout le dossier de la bibliothèque
            if (library.natives && p) paths.add(`${p.slice(0, p.lastIndexOf('/') + 1)}*`);
        }
        let downloads = library.downloads || {};
        if (downloads.artifact?.path) paths.add(downloads.artifact.path);
        for (let classifier of Object.values(downloads.classifiers || {})) {
            if (classifier?.path) paths.add(classifier.path);
        }
    }
}

function isReferenced(paths, rel) {
    return paths.has(rel) || paths.has(`${rel.slice(0, rel.lastIndexOf('/') + 1)}*`);
}

/* ------------------------------------------------------------------ */
/* Contexte                                                            */
/* ------------------------------------------------------------------ */

/**
 * @typedef {object} StorageOptions
 * @property {object[]} [official] Toutes les instances officielles (sans filtre de whitelist :
 *           celles d'un autre compte ne sont pas orphelines). Vide = liste inconnue, aucun
 *           dossier d'instance n'est alors considéré comme orphelin.
 * @property {object[]} [locals] Instances personnelles
 * @property {string} [javaPath] Java choisi dans les paramètres
 */

/**
 * Instances connues et caches de lancement.
 * @param {string} gamePath
 * @param {StorageOptions} options
 */
async function context(gamePath, { official = [], locals = [], javaPath = null } = {}) {
    // Caches de lancement : version de Minecraft, loader et Java réellement utilisés la dernière fois
    let caches = [];
    let cacheDir = path.join(gamePath, 'launcher-cache');
    let files = [];
    try { files = (await fsp.readdir(cacheDir)).filter(f => f.endsWith('.json')); } catch { }
    for (let file of files) {
        let data = await readJson(path.join(cacheDir, file));
        caches.push({ file: path.join(cacheDir, file), data });
    }
    return { official, locals, all: [...official, ...locals], caches, javaPath };
}

/** Nom (sans extension) du cache de lancement d'une instance. */
function cacheName(gamePath, instance) {
    return path.basename(launchCacheFile(gamePath, instance));
}

/* ------------------------------------------------------------------ */
/* Versions                                                            */
/* ------------------------------------------------------------------ */

/** Nom lisible : « Minecraft 1.21.8 · Fabric 0.19.2 » plutôt que « fabric-loader-0.19.2-1.21.8 ». */
function versionLabel(id, loader, minecraft) {
    if (!loader) return `Minecraft ${id}`;
    let name = LOADER_NAMES[loader] || loader;
    let match = id.match(/^(?:fabric|quilt|legacyfabric)-loader-(.+?)-(.+)$/);
    if (match) return `Minecraft ${match[2]} · ${name} ${match[1]}`;
    let build = minecraft ? id.replace(new RegExp(`(^|-)${minecraft.replace(/\./g, '\\.')}(-|$)`), '$1').replace(/^(neo)?forge-?/i, '').replace(/^-|-$/g, '') : '';
    return `${minecraft ? `Minecraft ${minecraft} · ` : ''}${name}${build ? ` ${build}` : ''}`;
}

/**
 * Versions de Minecraft et de loaders installées, avec les instances qui les utilisent.
 * @returns {Promise<Array<{id: string, loader: string|null, label: string, dir: string, size: number, usedBy: string[]}>>}
 */
async function scanVersions(gamePath, ctx) {
    let versions = [];
    let users = (predicate) => ctx.all.filter(predicate).map(i => i.name);

    // Loader réellement utilisé la dernière fois par chaque instance (cache de lancement)
    let lastLoader = new Map();
    for (let instance of ctx.all) {
        let cache = ctx.caches.find(c => path.basename(c.file) === cacheName(gamePath, instance));
        if (cache?.data?.minecraftLoader?.id) lastLoader.set(instance.name, cache.data.minecraftLoader.id);
    }

    for (let id of await listDirs(path.join(gamePath, 'versions'))) {
        let dir = path.join(gamePath, 'versions', id);
        versions.push({
            id, loader: null, dir, label: versionLabel(id),
            size: await sizeOf(dir),
            usedBy: users(i => i.loadder?.minecraft_version === id)
        });
    }

    for (let loader of await listDirs(path.join(gamePath, 'loader'))) {
        for (let id of await listDirs(path.join(gamePath, 'loader', loader, 'versions'))) {
            let dir = path.join(gamePath, 'loader', loader, 'versions', id);
            let json = await readJson(path.join(dir, `${id}.json`));
            let minecraft = json?.inheritsFrom || null;
            versions.push({
                id, loader, dir, label: versionLabel(id, loader, minecraft),
                size: await sizeOf(dir),
                usedBy: users(i => {
                    if ((i.loadder?.loadder_type || 'none') !== loader) return false;
                    if (lastLoader.has(i.name)) return lastLoader.get(i.name) === id;
                    // Jamais lancée : on reconnaît la version demandée dans le nom du dossier
                    let build = String(i.loadder?.loadder_version || '');
                    return (!minecraft || i.loadder?.minecraft_version === minecraft) && !!build && id.includes(build);
                })
            });
        }
    }
    return versions.sort((a, b) => b.size - a.size);
}

/* ------------------------------------------------------------------ */
/* Fichiers inutilisés                                                 */
/* ------------------------------------------------------------------ */

/**
 * Fichiers et dossiers que plus rien n'utilise.
 * @returns {Promise<Array<{path: string, size: number}>>}
 */
async function findUnused(gamePath, ctx) {
    let unused = [];
    let add = async p => unused.push({ path: p, size: await sizeOf(p) });

    // Liste des instances officielles jamais chargée (premier lancement hors ligne) : on ne touche
    // ni aux dossiers d'instances ni aux caches de lancement.
    if (ctx.official.length) {
        let known = new Set(ctx.all.map(i => i.name.toLowerCase()));
        for (let name of await listDirs(path.join(gamePath, 'instances'))) {
            if (!known.has(name.toLowerCase())) await add(path.join(gamePath, 'instances', name));
        }
        let knownCaches = new Set(ctx.all.map(i => cacheName(gamePath, i).toLowerCase()));
        for (let cache of ctx.caches) {
            if (!knownCaches.has(path.basename(cache.file).toLowerCase())) await add(cache.file);
        }
    }
    let liveCaches = ctx.caches.filter(c => !unused.some(u => u.path === c.file)).map(c => c.data).filter(Boolean);

    // --- Bibliothèques et ressources des versions de Minecraft ---
    let libraries = new Set();
    let assetIndexes = new Set();
    let readable = true;
    let versionJsons = [];
    for (let id of await listDirs(path.join(gamePath, 'versions'))) {
        let file = path.join(gamePath, 'versions', id, `${id}.json`);
        if (!await exists(file)) continue;
        let json = await readJson(file);
        if (!json) readable = false; // une version illisible : on ne peut pas savoir ce qu'elle utilise
        else versionJsons.push(json);
    }
    for (let data of liveCaches) if (data.minecraftJson) versionJsons.push(data.minecraftJson);
    for (let json of versionJsons) {
        collectLibraries(json, libraries);
        if (json.assetIndex?.id) assetIndexes.add(json.assetIndex.id);
        if (json.assets) assetIndexes.add(json.assets);
    }

    if (readable) {
        // Linux ARM : la lib remplace LWJGL par ses propres versions, absentes des JSON
        let armLinux = process.platform === 'linux' && /arm/.test(process.arch);
        let root = path.join(gamePath, 'libraries');
        for (let file of await walk(root)) {
            let rel = relative(root, file.path);
            if (!rel.endsWith('.jar') || isReferenced(libraries, rel)) continue;
            if (armLinux && /^(org\/lwjgl|net\/java\/jinput)\//.test(rel)) continue;
            unused.push(file);
        }

        let assetsRoot = path.join(gamePath, 'assets');
        let objects = new Set();
        let objectsKnown = true;
        let indexDir = path.join(assetsRoot, 'indexes');
        let indexFiles = [];
        try { indexFiles = (await fsp.readdir(indexDir)).filter(f => f.endsWith('.json')); } catch { }
        for (let name of indexFiles) {
            let file = path.join(indexDir, name);
            if (!assetIndexes.has(name.slice(0, -5))) {
                await add(file);
                continue;
            }
            let index = await readJson(file);
            // Index illisible ou anciennes versions (ressources recopiées ailleurs) : on ne touche pas aux objets
            if (!index || index.virtual || index.map_to_resources) objectsKnown = false;
            for (let object of Object.values(index?.objects || {})) {
                if (object?.hash) objects.add(String(object.hash).toLowerCase());
            }
        }
        if (objectsKnown) {
            for (let file of await walk(path.join(assetsRoot, 'objects'))) {
                if (!objects.has(path.basename(file.path).toLowerCase())) unused.push(file);
            }
        }
    }

    // --- Bibliothèques des loaders (Fabric, Quilt) ---
    for (let loader of await listDirs(path.join(gamePath, 'loader'))) {
        if (!SIMPLE_LOADERS.includes(loader)) continue;
        let loaderRoot = path.join(gamePath, 'loader', loader);
        let paths = new Set();
        let ok = true;
        for (let id of await listDirs(path.join(loaderRoot, 'versions'))) {
            let file = path.join(loaderRoot, 'versions', id, `${id}.json`);
            if (!await exists(file)) continue;
            let json = await readJson(file);
            if (!json) ok = false;
            else collectLibraries(json, paths);
        }
        for (let data of liveCaches) collectLibraries(data.minecraftLoader, paths);
        if (!ok) continue;
        let root = path.join(loaderRoot, 'libraries');
        for (let file of await walk(root)) {
            let rel = relative(root, file.path);
            if (rel.endsWith('.jar') && !isReferenced(paths, rel)) unused.push(file);
        }
    }

    // --- Versions de Java qu'aucune instance n'utilise plus (remplacées par une plus récente) ---
    let javaPaths = liveCaches.map(d => d.minecraftJava?.path).filter(Boolean);
    if (ctx.javaPath) javaPaths.push(ctx.javaPath);
    for (let instance of ctx.locals) if (instance.settings?.javaPath) javaPaths.push(instance.settings.javaPath);
    for (let name of await listDirs(path.join(gamePath, 'runtime'))) {
        let dir = path.join(gamePath, 'runtime', name);
        if (!javaPaths.some(p => inside(p, dir))) await add(dir);
    }

    // --- Fichiers temporaires (téléchargements Modrinth, imports de modpacks) ---
    let tmp = os.tmpdir();
    let entries = [];
    try { entries = await fsp.readdir(tmp, { withFileTypes: true }); } catch { }
    for (let entry of entries) {
        if (!entry.isDirectory() || !entry.name.startsWith('venstone-')) continue;
        let dir = path.join(tmp, entry.name);
        try {
            if (Date.now() - (await fsp.stat(dir)).mtimeMs < TEMP_MIN_AGE) continue;
        } catch { continue; }
        await add(dir);
    }

    return unused;
}

/* ------------------------------------------------------------------ */
/* Analyse                                                             */
/* ------------------------------------------------------------------ */

/**
 * Analyse complète du stockage.
 * @param {string} gamePath
 * @param {StorageOptions} [options]
 * @returns {Promise<{used: number, free: number, versions: object[], official: object[], unused: number, unusedCount: number}>}
 */
export async function scanStorage(gamePath, options = {}) {
    let ctx = await context(gamePath, options);
    let report = { used: 0, free: -1, versions: [], official: [], unused: 0, unusedCount: 0 };

    report.used = await sizeOf(gamePath);
    try {
        let stats = await fsp.statfs(await exists(gamePath) ? gamePath : path.dirname(gamePath));
        report.free = stats.bavail * stats.bsize;
    } catch { }

    report.versions = await scanVersions(gamePath, ctx);

    for (let instance of ctx.official) {
        let dir = instanceFolder(gamePath, instance);
        if (!await exists(dir)) continue;
        report.official.push({ instance, size: await sizeOf(dir) });
    }
    report.official.sort((a, b) => b.size - a.size);

    let unused = await findUnused(gamePath, ctx);
    report.unused = unused.reduce((sum, f) => sum + f.size, 0);
    report.unusedCount = unused.length;
    return report;
}

/* ------------------------------------------------------------------ */
/* Suppressions                                                        */
/* ------------------------------------------------------------------ */

/** Refuse toute suppression hors du dossier du jeu (ou des dossiers temporaires du launcher). */
function assertDeletable(gamePath, target) {
    let tmp = path.join(os.tmpdir(), 'venstone-');
    if (inside(target, gamePath) && norm(target) !== norm(gamePath)) return;
    if (norm(target).startsWith(norm(tmp))) return;
    throw new Error(`Suppression refusée hors du dossier du jeu : ${target}`);
}

/** Supprime un dossier d'instance sans jamais toucher aux mondes partagés. */
async function removeInstanceDir(gamePath, dir) {
    assertDeletable(gamePath, dir);
    unlinkSharedData(dir);
    await fsp.rm(dir, { recursive: true, force: true });
}

async function removeEmptyDirs(dir) {
    let entries;
    try { entries = await fsp.readdir(dir, { withFileTypes: true }); } catch { return; }
    for (let entry of entries) {
        if (!entry.isDirectory()) continue;
        let child = path.join(dir, entry.name);
        await removeEmptyDirs(child);
        try {
            if (!(await fsp.readdir(child)).length) await fsp.rmdir(child);
        } catch { }
    }
}

/**
 * Supprime tous les fichiers inutilisés.
 * @param {string} gamePath
 * @param {StorageOptions} [options]
 * @returns {Promise<number>} Place libérée, en octets
 */
export async function cleanUnused(gamePath, options = {}) {
    let ctx = await context(gamePath, options);
    let freed = 0;
    let instancesDir = path.join(gamePath, 'instances');
    for (let file of await findUnused(gamePath, ctx)) {
        try {
            if (norm(path.dirname(file.path)) === norm(instancesDir)) await removeInstanceDir(gamePath, file.path);
            else {
                assertDeletable(gamePath, file.path);
                await fsp.rm(file.path, { recursive: true, force: true });
            }
            freed += file.size;
        } catch (err) {
            console.warn('[Stockage] suppression impossible :', file.path, err.message);
        }
    }
    await removeEmptyDirs(path.join(gamePath, 'libraries'));
    await removeEmptyDirs(path.join(gamePath, 'assets', 'objects'));
    for (let loader of await listDirs(path.join(gamePath, 'loader'))) {
        await removeEmptyDirs(path.join(gamePath, 'loader', loader, 'libraries'));
    }
    return freed;
}

/**
 * Supprime une version de Minecraft ou d'un loader. Elle sera retéléchargée si une instance en a besoin.
 * @param {string} gamePath
 * @param {{dir: string}} version Entrée de `scanStorage().versions`
 */
export async function deleteVersion(gamePath, version) {
    let parent = norm(path.dirname(version.dir));
    let allowed = parent === norm(path.join(gamePath, 'versions'))
        || (inside(version.dir, path.join(gamePath, 'loader')) && parent.endsWith('/versions'));
    if (!allowed) throw new Error('Version invalide');
    assertDeletable(gamePath, version.dir);
    await fsp.rm(version.dir, { recursive: true, force: true });
}

/**
 * Supprime les fichiers d'une instance officielle (retéléchargés au prochain lancement).
 * Les mondes, serveurs et captures partagés sont gardés.
 */
export async function deleteOfficialFiles(gamePath, instance) {
    await removeInstanceDir(gamePath, instanceFolder(gamePath, instance));
    await fsp.rm(launchCacheFile(gamePath, instance), { force: true });
}

/**
 * Liste détaillée des fichiers inutilisés (diagnostic).
 * @param {string} gamePath
 * @param {StorageOptions} [options]
 */
export async function listUnused(gamePath, options = {}) {
    return findUnused(gamePath, await context(gamePath, options));
}
