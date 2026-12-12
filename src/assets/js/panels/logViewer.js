/**
 * Journal du jeu, ouvert depuis l'icône de terminal de l'accueil :
 *   - pendant une partie : sortie du jeu en direct, avec un bouton pour l'arrêter de force ;
 *   - sinon : logs/latest.log de l'instance sélectionnée (dernière partie).
 * Bouton « Copier » pour le coller sur Discord quand on demande de l'aide.
 */

import { instanceFolder } from '../utils/instances.js'
import { gameSession } from '../utils/gameSession.js'
import { confirmDialog } from '../utils/dialog.js'
import { escapeHTML } from '../utils/instanceForm.js'

const { ipcRenderer } = require('electron')
const fs = require('fs')

/** Fin du fichier lue pour la dernière partie : assez pour voir un plantage sans ralentir l'affichage. */
const FILE_LIMIT = 512 * 1024

/**
 * Fin d'un fichier texte (sans couper une ligne en deux).
 * @param {string} file
 * @param {number} limit Octets
 * @returns {string}
 */
function tail(file, limit) {
    let fd = fs.openSync(file, 'r')
    try {
        let size = fs.fstatSync(fd).size
        let length = Math.min(size, limit)
        let buffer = Buffer.alloc(length)
        fs.readSync(fd, buffer, 0, length, size - length)
        let text = buffer.toString('utf8')
        return size > limit ? text.slice(text.indexOf('\n') + 1) : text
    } finally {
        fs.closeSync(fd)
    }
}

export default class LogViewer {
    /** @param {object} home Panneau d'accueil */
    constructor(home) {
        this.home = home
        this.popup = document.querySelector('.log-popup')
        this.tab = this.popup.querySelector('.log-tab')
        this.view = this.popup.querySelector('.log-view')
        this.subtitle = this.popup.querySelector('.log-subtitle')
        this.copyBtn = this.popup.querySelector('.log-copy')
        this.button = document.querySelector('.log-btn')
        this.unsubscribe = null
        this.live = false

        this.button.addEventListener('click', () => this.open())
        this.popup.querySelector('.close-popup').addEventListener('click', () => this.close())
        this.popup.querySelector('.log-close').addEventListener('click', () => this.close())
        this.popup.addEventListener('mousedown', e => { if (e.target === this.popup) this.close() })
        this.copyBtn.addEventListener('click', () => this.copy())
        this.popup.querySelector('.log-kill').addEventListener('click', () => this.kill())

        // Point vert sur l'icône pendant une partie
        gameSession.subscribe(() => this.button.classList.toggle('live', gameSession.running))
    }

    /** Ouvre le journal : en direct si une partie est en cours, sinon celui de la dernière partie. */
    open() {
        this.home.openPopup('.log-popup')
        if (gameSession.running) this.showLive()
        else this.showFile()
    }

    close() {
        this.stopLive()
        this.home.closePopup('.log-popup')
    }

    /** Partie en cours : texte déjà reçu, puis chaque nouvelle ligne. */
    showLive() {
        this.stopLive()
        this.live = true
        this.setText(gameSession.text)
        this.renderLiveState()
        this.unsubscribe = gameSession.subscribe(event => {
            if (event.reset) this.setText(gameSession.text)
            else if (event.chunk) this.append(event.chunk)
            this.renderLiveState()
        })
    }

    stopLive() {
        this.unsubscribe?.()
        this.unsubscribe = null
        this.live = false
    }

    /** Sous-titre et bouton d'arrêt selon l'état de la partie. */
    renderLiveState() {
        let name = escapeHTML(gameSession.instance?.name || '')
        if (gameSession.running) {
            let state = gameSession.process ? 'En direct' : 'Lancement en cours'
            this.subtitle.innerHTML = `<span class="live-dot"></span>${state} · ${name}`
        } else {
            this.subtitle.innerHTML = `Partie terminée · ${name}`
        }
        this.tab.classList.toggle('alive', gameSession.alive)
        this.tab.classList.toggle('empty', false)
    }

    /** Pas de partie en cours : latest.log de l'instance sélectionnée. */
    showFile() {
        this.stopLive()
        this.tab.classList.remove('alive')
        let instance = this.home.currentInstance
        let file = instance ? `${instanceFolder(this.home.gamePath, instance)}/logs/latest.log` : null
        let text = ''
        let date = null
        try {
            if (file && fs.existsSync(file)) {
                text = tail(file, FILE_LIMIT)
                date = fs.statSync(file).mtime
            }
        } catch (err) {
            console.error('[Journal] lecture impossible :', err)
        }

        let when = date ? ` · ${date.toLocaleDateString('fr-FR', { day: 'numeric', month: 'long' })} à ${date.toLocaleTimeString('fr-FR', { hour: '2-digit', minute: '2-digit' })}` : ''
        this.subtitle.textContent = instance ? `Dernière partie · ${instance.name}${when}` : 'Aucune instance sélectionnée'
        this.tab.classList.toggle('empty', !text)
        this.setText(text)
    }

    setText(text) {
        this.view.textContent = text
        this.copyBtn.classList.toggle('disabled', !text)
        this.view.scrollTop = this.view.scrollHeight
    }

    /** Ajoute la suite du journal ; ne fait défiler que si on était déjà en bas. */
    append(chunk) {
        let atBottom = this.view.scrollHeight - this.view.scrollTop - this.view.clientHeight < 40
        this.view.append(chunk)
        this.copyBtn.classList.remove('disabled')
        if (atBottom) this.view.scrollTop = this.view.scrollHeight
    }

    /** Copie le journal affiché dans le presse-papiers. */
    async copy() {
        let text = this.view.textContent
        if (!text || this.copyBtn.classList.contains('disabled')) return
        try {
            await ipcRenderer.invoke('clipboard-write', text)
        } catch (err) {
            console.error('[Journal] copie impossible :', err)
            return this.home.showError('Impossible de copier le journal.')
        }
        this.copyBtn.textContent = 'Copié !'
        clearTimeout(this.copyTimer)
        this.copyTimer = setTimeout(() => { this.copyBtn.textContent = 'Copier' }, 2000)
    }

    /** Arrêt forcé du jeu, après confirmation. */
    async kill() {
        if (!gameSession.alive) return
        let { confirmed } = await confirmDialog({
            title: 'Arrêter le jeu de force ?',
            danger: true,
            html: "Minecraft sera fermé immédiatement, comme s'il avait planté. Ce qui n'a pas été sauvegardé dans un monde solo peut être perdu.<br><br>À utiliser seulement si le jeu ne répond plus.",
            confirmText: 'Arrêter le jeu',
            cancelText: 'Annuler'
        })
        if (!confirmed || !gameSession.alive) return
        gameSession.killedByUser = true
        if (!gameSession.kill()) this.home.showError("Impossible d'arrêter le jeu.")
    }
}
