import { useEffect, useState } from 'react';
import { tSi } from '../messages.js';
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
    const heure = typeof m.survenuLe === 'string' ? new Date(m.survenuLe).toLocaleTimeString('fr-FR') : '';
    return {
      id: m.id,
      cle: `${String(m.agregat.type)}/${m.agregat.id}/${String(m.sequence)}`,
      texte: `${heure} · ${tSi(`evenement.${m.type}`) ?? m.type}`,
      instant: typeof m.survenuLe === 'string' ? Date.parse(m.survenuLe) : Number.NaN,
    };
  } catch {
    return undefined;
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
    let dernier: string | undefined;
    const vus = new Set<string>();
    let plancher: number | undefined;
    let arrete = false;
    let minuterie: ReturnType<typeof setTimeout> | undefined;
    const ouvrir = (): void => {
      // Reprise : les événements manqués depuis le dernier reçu sont rejoués par le serveur (API-06).
      ws = new WebSocket(dernier === undefined ? url : `${url}?depuis=${encodeURIComponent(dernier)}`);
      ws.onopen = () => {
        delai = 1000;
      };
      ws.onmessage = (e: MessageEvent<string>) => {
        const m = lireEvenement(e.data);
        if (m === undefined) return;
        if (vus.has(m.cle)) return; // remise « au moins une fois » : dédoublonnage par (agrégat, séquence)
        // La marge de recouvrement du rejeu ramène aussi des événements antérieurs à l'ouverture du panneau :
        // seuls ceux survenus depuis le premier événement reçu sont des événements « manqués ».
        if (plancher === undefined) plancher = m.instant;
        else if (m.instant < plancher) return;
        vus.add(m.cle);
        dernier = m.id;
        recevoir(m.texte);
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
