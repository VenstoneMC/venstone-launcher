import { tempDir } from './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { scanStorage, cleanUnused, deleteVersion, mavenPath, formatBytes } from '../src/assets/js/utils/storage.js';

function write(file, content = 'x') {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof content === 'string' ? content : JSON.stringify(content));
}

/** Dossier de jeu : une version 1.0 (bibliothèque a, index « 1 »), des restes d'une ancienne version. */
function fakeGame() {
    let game = path.join(tempDir(), '.venstone');
    write(`${game}/versions/1.0/1.0.json`, {
        id: '1.0', assetIndex: { id: '1' },
        libraries: [
            { name: 'org.test:a:1.0', downloads: { artifact: { path: 'org/test/a/1.0/a-1.0.jar' } } },
            { name: 'org.test:nat:2', natives: { windows: 'natives-windows' } }
        ]
    });
    write(`${game}/versions/1.0/1.0.jar`, 'jar');
    write(`${game}/libraries/org/test/a/1.0/a-1.0.jar`);
    write(`${game}/libraries/org/test/nat/2/nat-2-natives-windows.jar`);
    write(`${game}/libraries/org/old/b/1.0/b-1.0.jar`, 'old library');
    write(`${game}/assets/indexes/1.json`, { objects: { 'a.ogg': { hash: 'aa11' } } });
    write(`${game}/assets/indexes/0.json`, { objects: { 'b.ogg': { hash: 'bb22' } } });
    write(`${game}/assets/objects/aa/aa11`, 'used');
    write(`${game}/assets/objects/bb/bb22`, 'unused');
    write(`${game}/loader/fabric/versions/fabric-loader-0.1-1.0/fabric-loader-0.1-1.0.json`, {
        id: 'fabric-loader-0.1-1.0', inheritsFrom: '1.0', libraries: [{ name: 'net.fabricmc:fabric-loader:0.1' }]
    });
    write(`${game}/loader/fabric/libraries/net/fabricmc/fabric-loader/0.1/fabric-loader-0.1.jar`);
    write(`${game}/loader/fabric/libraries/net/fabricmc/fabric-loader/0.0/fabric-loader-0.0.jar`, 'old loader');
    write(`${game}/runtime/jre-21-new/bin/javaw.exe`);
    write(`${game}/runtime/jre-21-old/bin/javaw.exe`, 'old java');
    write(`${game}/launcher-cache/Test.json`, { minecraftJava: { path: `${game}/runtime/jre-21-new/bin/javaw.exe` } });
    write(`${game}/shared/saves/Monde/level.dat`, 'monde');
    return game;
}

test('chemins maven et tailles lisibles', () => {
    assert.equal(mavenPath('net.fabricmc:fabric-loader:0.16.14'), 'net/fabricmc/fabric-loader/0.16.14/fabric-loader-0.16.14.jar');
    assert.equal(mavenPath('org.lwjgl:lwjgl:3.3.3:natives-windows'), 'org/lwjgl/lwjgl/3.3.3/lwjgl-3.3.3-natives-windows.jar');
    assert.equal(mavenPath('a:b:1@zip'), 'a/b/1/b-1.zip');
    assert.equal(mavenPath('pas-maven'), null);
    assert.equal(formatBytes(1536 * 1024 ** 2), '1,5 Go');
    assert.equal(formatBytes(350 * 1024 ** 2), '350 Mo');
    assert.equal(formatBytes(10), '1 Ko');
});

test('analyse : versions, fichiers inutilisés', async () => {
    let game = fakeGame();
    let report = await scanStorage(game);
    assert.ok(report.used > 0);
    assert.deepEqual(report.versions.map(v => v.label).sort(), ['Minecraft 1.0', 'Minecraft 1.0 · Fabric 0.1']);
    // b-1.0.jar, index 0, objet bb22, fabric-loader 0.0, jre-21-old
    assert.equal(report.unusedCount, 5);
});

test('nettoyage : supprime les restes, garde ce qui sert et les mondes', async () => {
    let game = fakeGame();
    let freed = await cleanUnused(game);
    assert.ok(freed > 0);
    assert.ok(!fs.existsSync(`${game}/libraries/org/old`), 'dossiers vides retirés');
    assert.ok(!fs.existsSync(`${game}/assets/indexes/0.json`));
    assert.ok(!fs.existsSync(`${game}/assets/objects/bb`));
    assert.ok(!fs.existsSync(`${game}/runtime/jre-21-old`));
    assert.ok(!fs.existsSync(`${game}/loader/fabric/libraries/net/fabricmc/fabric-loader/0.0`));
    for (let kept of ['libraries/org/test/a/1.0/a-1.0.jar', 'libraries/org/test/nat/2/nat-2-natives-windows.jar',
        'assets/objects/aa/aa11', 'runtime/jre-21-new/bin/javaw.exe', 'shared/saves/Monde/level.dat',
        'loader/fabric/libraries/net/fabricmc/fabric-loader/0.1/fabric-loader-0.1.jar']) {
        assert.ok(fs.existsSync(`${game}/${kept}`), kept);
    }
    assert.equal((await scanStorage(game)).unusedCount, 0);
});

test('une version illisible bloque le nettoyage des bibliothèques', async () => {
    let game = fakeGame();
    write(`${game}/versions/2.0/2.0.json`, '{ pas du json');
    let report = await scanStorage(game);
    // Seuls les Java et bibliothèques Fabric inutilisés restent repérés
    assert.equal(report.unusedCount, 2);
});

test('instances orphelines : supprimées sans toucher aux mondes partagés', async () => {
    let game = fakeGame();
    let official = [{ name: 'Test', official: true, loadder: { loadder_type: 'fabric', minecraft_version: '1.0', loadder_version: '0.1' } }];
    write(`${game}/instances/Test/options.txt`);
    write(`${game}/instances/Ancienne/mods/mod.jar`, 'ancien mod');
    fs.symlinkSync(`${game}/shared/saves`, `${game}/instances/Ancienne/saves`, 'junction');
    write(`${game}/launcher-cache/Ancienne.json`, {});

    // Liste des officielles inconnue : rien n'est orphelin
    assert.equal((await scanStorage(game)).unusedCount, 5);

    let report = await scanStorage(game, { official });
    assert.equal(report.unusedCount, 7);
    assert.deepEqual(report.official.map(o => o.instance.name), ['Test']);
    assert.deepEqual(report.versions.find(v => v.loader === 'fabric').usedBy, ['Test']);

    await cleanUnused(game, { official });
    assert.ok(!fs.existsSync(`${game}/instances/Ancienne`));
    assert.ok(!fs.existsSync(`${game}/launcher-cache/Ancienne.json`));
    assert.ok(fs.existsSync(`${game}/instances/Test/options.txt`));
    assert.ok(fs.existsSync(`${game}/shared/saves/Monde/level.dat`), 'monde partagé gardé');
});

test('suppression d\'une version : seulement dans versions/', async () => {
    let game = fakeGame();
    let { versions } = await scanStorage(game);
    await deleteVersion(game, versions.find(v => v.id === '1.0'));
    assert.ok(!fs.existsSync(`${game}/versions/1.0`));
    await assert.rejects(deleteVersion(game, { dir: `${game}/shared` }));
    await assert.rejects(deleteVersion(game, { dir: `${game}/../ailleurs/versions/x` }));
});
