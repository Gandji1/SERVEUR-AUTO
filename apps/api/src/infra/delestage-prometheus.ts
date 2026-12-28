/**
 * INF-10 : lecture de la charge de batterie dans Prometheus (métrique `batterie_charge_pourcent`, INF-09). Le plus bas des
 * onduleurs fait foi (le plus prudent). Toute réponse absente ou hors 0-100 est une erreur : le moteur n'agit pas dessus.
 * La métrique d'un vrai onduleur n'est pas branchée : non vérifié (matériel).
 */
export function lireChargePrometheus(base: string, appeler: typeof fetch = fetch): () => Promise<number> {
  return async () => {
    const url = `${base.replace(/\/$/, '')}/api/v1/query?query=${encodeURIComponent('min(batterie_charge_pourcent)')}`;
    const r = await appeler(url, { signal: AbortSignal.timeout(5000) });
    if (!r.ok) throw new Error(`Prometheus : HTTP ${String(r.status)}`);
    const j = (await r.json()) as { status?: string; data?: { result?: { value?: [number, string] }[] } };
    const brut = j.status === 'success' ? j.data?.result?.[0]?.value?.[1] : undefined;
    const v = brut === undefined ? Number.NaN : Number(brut);
    if (!Number.isFinite(v) || v < 0 || v > 100) throw new Error('charge de batterie absente ou hors 0-100');
    return v;
  };
}
