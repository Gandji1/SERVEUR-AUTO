import { useEffect, useState } from 'react';
import { fluxDemonstration } from './apercu.js';

/**
 * ADM-10 : notifications d'état et de tâches en temps réel par WebSocket, reconnexion avec délai croissant
 * borné. Sans URL : flux fictif en construction « demonstration », aucun flux ailleurs.
 */
export function useTempsReel(url: string | undefined, maximum = 20): string[] {
  const [messages, setMessages] = useState<string[]>([]);
  useEffect(() => {
    const recevoir = (m: string): void => {
      setMessages((anciens) => [m, ...anciens].slice(0, maximum));
    };
    if (url === undefined) return fluxDemonstration(recevoir);
    let ws: WebSocket | undefined;
    let delai = 1000;
    let arrete = false;
    let minuterie: ReturnType<typeof setTimeout> | undefined;
    const ouvrir = (): void => {
      ws = new WebSocket(url);
      ws.onopen = () => {
        delai = 1000;
      };
      ws.onmessage = (e: MessageEvent<string>) => {
        recevoir(e.data);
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
