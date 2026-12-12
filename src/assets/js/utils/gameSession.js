/**
 * Partie en cours : état du lancement, processus du jeu et journal en direct.
 * Partagé entre l'accueil (qui lance le jeu), la fenêtre du journal et les paramètres
 * (pas de nettoyage du stockage pendant une partie).
 */

/** Assez pour voir la fin d'une partie sans ralentir l'affichage. */
const LIMIT = 512 * 1024;

class GameSession {
    constructor() {
        /** Lancement ou partie en cours */
        this.running = false;
        /** Processus Java du jeu, une fois démarré */
        this.process = null;
        /** Instance lancée */
        this.instance = null;
        /** Arrêt forcé demandé par le joueur : pas d'analyse de plantage */
        this.killedByUser = false;
        this.text = '';
        this.listeners = new Set();
    }

    /** Début d'un lancement : le journal repart de zéro. */
    start(instance) {
        this.running = true;
        this.process = null;
        this.instance = instance;
        this.killedByUser = false;
        this.text = '';
        this.notify({ reset: true });
    }

    /** Processus Java lancé par minecraft-java-core. */
    attach(child) {
        this.process = child;
        this.notify({});
    }

    /** Sortie du jeu (stdout / stderr). */
    push(chunk) {
        chunk = String(chunk);
        // Ligne de commande complète (classpath de plusieurs Ko) : illisible et inutile ici
        if (chunk.startsWith('Launching with arguments ')) return;
        this.text += chunk;
        let trimmed = false;
        if (this.text.length > LIMIT * 1.5) {
            this.text = this.text.slice(-LIMIT);
            this.text = this.text.slice(this.text.indexOf('\n') + 1);
            trimmed = true;
        }
        this.notify(trimmed ? { reset: true } : { chunk });
    }

    /** Fin de la partie (ou du lancement raté). */
    end() {
        if (!this.running) return;
        this.running = false;
        this.process = null;
        this.notify({ ended: true });
    }

    /** Le jeu tourne-t-il (processus encore en vie) ? */
    get alive() {
        return !!this.process && this.process.exitCode === null && !this.process.killed;
    }

    /** Arrêt forcé du jeu (comme fermer le processus depuis le gestionnaire des tâches). */
    kill() {
        if (!this.alive) return false;
        try {
            return this.process.kill('SIGKILL');
        } catch (err) {
            console.error('[Jeu] arrêt forcé impossible :', err);
            return false;
        }
    }

    /**
     * @param {(event: {reset?: boolean, chunk?: string, ended?: boolean}) => void} fn
     * @returns {() => void} Désabonnement
     */
    subscribe(fn) {
        this.listeners.add(fn);
        return () => this.listeners.delete(fn);
    }

    notify(event) {
        for (let fn of this.listeners) {
            try { fn(event); } catch (err) { console.error(err); }
        }
    }
}

export const gameSession = new GameSession();
