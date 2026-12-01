import { useEffect, useState } from 'react';
import { t, tSi } from '../messages.js';
import { fluxDemonstration } from './apercu.js';

/**
 * ADM-10 : notifications d'état et de tâches en temps réel par WebSocket, reconnexion avec délai croissant
 * borné. Sans URL : flux fictif en construction « demonstration », aucun flux ailleurs.
 */

/** Message du flux (contracts : MessageEvenement) rendu en français ; tout autre contenu est ignoré. */
export function lireEvenement(brut: string): { id: string; cle: string; texte: string; instant: number } | undefined {
  try {
    const m = JSON.parse(brut) as {
      id?: unknown;
      type?: unknown;
      sequence?: unknown;
      agregat?: { type?: unknown; id?: unknown };
      survenuLe?: unknown;
    };
    if (typeof m.id !== 'string' || typeof m.type !== 'string' || typeof m.agregat?.id !== 'string') return undefined;
    const heure = typeof m.survenuLe === 'string' ? new Date(m.survenuLe).toLocaleTimeString(t('app.locale')) : '';
    return {
      id: m.id,
      cle: `${String(m.agregat.type)}/${m.agregat.id}/${String(m.sequence)}`,
      texte: t('flux.ligne', { heure, libelle: tSi(`evenement.${m.type}`) ?? t('evenement.autre', { type: m.type }) }),
      instant: typeof m.survenuLe === 'string' ? Date.parse(m.survenuLe) : Number.NaN,
    };
  } catch {
    return undefined;
  }
}

/**
 * Réception côté panneau : remise « au moins une fois » dédoublonnée par (agrégat, séquence). Après une reprise
 * (connexion ouverte avec depuis), la marge de recouvrement du serveur ramène aussi des événements survenus AVANT
 * l'ouverture du panneau : ceux-là seuls sont écartés (plancher = heure du serveur à l'ouverture). Un événement
 * inédit survenu depuis l'ouverture est toujours affiché, quel que soit son ordre d'arrivée.
 */
export class Reception {
  private readonly vus = new Set<string>();
  private plancher: number | undefined;
  dernier: string | undefined;

  fixerOuverture(instantServeur: number): void {
    if (Number.isFinite(instantServeur)) this.plancher = instantServeur;
  }

  accepter(m: { id: string; cle: string; instant: number }, apresReprise: boolean): boolean {
    if (this.vus.has(m.cle)) return false;
    if (apresReprise && this.plancher !== undefined && m.instant < this.plancher) return false;
    this.vus.add(m.cle);
    this.dernier = m.id;
    return true;
  }
}

export function useTempsReel(url: string | undefined, maximum = 20): string[] {
  const [messages, setMessages] = useState<string[]>([]);
  useEffect(() => {
    const recevoir = (m: string): void => {
      setMessages((anciens) => [m, ...anciens].slice(0, maximum));
    };
    if (url === undefined) return fluxDemonstration(recevoir);
    let ws: WebSocket | undefined;
    let delai = 1000;
    const reception = new Reception();
    let arrete = false;
    let minuterie: ReturnType<typeof setTimeout> | undefined;
    // Heure de l'API à l'ouverture (en-tête Date d'une réponse de l'API, à la seconde) : l'horloge du poste n'entre
    // pas en jeu. Hypothèse : API et base (survenuLe) synchronisées par la source de temps du site (ADR-44).
    fetch(`${new URL(url).origin.replace(/^ws/, 'http')}/api/v1/sessions`, {
      method: 'HEAD',
      cache: 'no-store',
      credentials: 'same-origin',
    }).then(
      (r) => {
        // L'en-tête Date est tronqué à la seconde : c'est déjà une borne inférieure de l'ouverture.
        reception.fixerOuverture(Date.parse(r.headers.get('date') ?? ''));
      },
      () => undefined,
    );
    const ouvrir = (): void => {
      // Reprise : les événements manqués depuis le dernier reçu sont rejoués par le serveur (API-06). Sans
      // événement reçu avant une coupure, il n'y a pas de point de reprise : la liste des écrans fait foi.
      const depuis = reception.dernier;
      ws = new WebSocket(depuis === undefined ? url : `${url}?depuis=${encodeURIComponent(depuis)}`);
      ws.onopen = () => {
        delai = 1000;
      };
      ws.onmessage = (e: MessageEvent<string>) => {
        const m = lireEvenement(e.data);
        if (m !== undefined && reception.accepter(m, depuis !== undefined)) recevoir(m.texte);
      };
      ws.onclose = () => {
        if (!arrete) minuterie = setTimeout(ouvrir, (delai = Math.min(delai * 2, 30_000)));
      };
    };
    ouvrir();
    return () => {
      arrete = true;
      if (minuterie !== undefined) clearTimeout(minuterie);
      ws?.close();
    };
  }, [url, maximum]);
  return messages;
}
