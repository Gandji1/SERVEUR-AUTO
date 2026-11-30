import { useEffect, useState } from 'react';
import { fluxDemonstration } from './apercu.js';

/**
 * ADM-10 : notifications d'état et de tâches en temps réel par WebSocket, reconnexion avec délai croissant
 * borné. Sans URL : flux fictif en construction « demonstration », aucun flux ailleurs.
 */
const LIBELLES: Readonly<Record<string, string>> = {
  'organisation.creee': 'Client créé',
  'organisation.suspendue': 'Client suspendu',
  'organisation.active': 'Client réactivé',
  'organisation.supprimee': 'Client supprimé',
  'tache.en_file': 'Tâche en file',
  'tache.en_cours': 'Tâche démarrée',
  'tache.reussie': 'Tâche réussie',
  'tache.echouee': 'Tâche en échec',
  'tache.compensee': 'Tâche compensée',
  'extension.creee': 'Extension créée',
};

/** Message du flux (contracts : MessageEvenement) rendu en français ; tout autre contenu est ignoré. */
export function lireEvenement(brut: string): { id: string; cle: string; texte: string } | undefined {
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
      texte: `${heure} · ${LIBELLES[m.type] ?? m.type}`,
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
