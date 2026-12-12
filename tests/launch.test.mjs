import './setup.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import OfflineLaunch from '../src/assets/js/utils/launch.js';

const { Launch } = require('minecraft-java-core');
const childProcess = require('child_process');

test('le processus du jeu est transmis (arrêt forcé), spawn est rétabli ensuite', async () => {
    let original = Launch.prototype.start;
    let spawn = childProcess.spawn;
    // Comme la lib : appel de spawn via le module, une fois les fichiers prêts
    Launch.prototype.start = async function () {
        await new Promise(r => setTimeout(r, 10));
        return childProcess.spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000)']);
    };
    try {
        let launch = new OfflineLaunch({ cacheFile: 'inutilisé.json' });
        launch.DownloadGame = async () => ({ minecraftJson: {} });
        let received = null;
        launch.on('process', child => { received = child; });
        let child = await launch.start();
        assert.ok(received, 'événement process émis');
        assert.equal(received, child);
        assert.equal(childProcess.spawn, spawn, 'spawn rétabli');
        assert.ok(received.kill('SIGKILL'));
        await new Promise(r => received.once('close', r));
    } finally {
        Launch.prototype.start = original;
    }
});

test('une erreur pendant le lancement rétablit aussi spawn', async () => {
    let original = Launch.prototype.start;
    let spawn = childProcess.spawn;
    Launch.prototype.start = async function () { throw new Error('boom'); };
    try {
        let launch = new OfflineLaunch({ cacheFile: 'inutilisé.json' });
        launch.DownloadGame = async () => ({ minecraftJson: {} });
        let error = null;
        launch.on('error', err => { error = err; });
        await launch.start();
        assert.equal(error?.error, 'boom');
        assert.equal(childProcess.spawn, spawn);
    } finally {
        Launch.prototype.start = original;
    }
});
