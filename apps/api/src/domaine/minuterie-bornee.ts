/**
 * Minuterie des tâches de fond : un tour à la fois dans ce processus, arrêt propre (le tour en cours se termine), jamais
 * un tour en échec qui arrête la boucle (l'erreur est remise à l'appelant, qui l'alerte). Le premier tour a lieu après
 * un intervalle, comme les autres tâches du point d'entrée.
 */
export function demarrerMinuterieBornee(
  tour: () => Promise<void>,
  intervalleMs: number,
  enEchec: (e: unknown) => void,
): () => Promise<void> {
  if (!Number.isFinite(intervalleMs) || intervalleMs < 1000 || intervalleMs > 86_400_000)
    throw new Error(`intervalle invalide : ${String(intervalleMs)} ms (entre 1 s et 24 h)`);
  let enCours: Promise<void> | undefined;
  let arrete = false;
  const minuterie = setInterval(() => {
    if (arrete || enCours !== undefined) return;
    enCours = tour()
      .catch(enEchec)
      .finally(() => {
        enCours = undefined;
      });
  }, intervalleMs);
  minuterie.unref();
  return async () => {
    arrete = true;
    clearInterval(minuterie);
    await enCours;
  };
}

/** Lit un entier de secondes facultatif dans l'environnement ; `defaut` si la variable est absente ou vide. */
export function secondesDeLEnvironnement(
  env: Readonly<Record<string, string | undefined>>,
  nom: string,
  defaut: number,
  min: number,
  max: number,
): number {
  const brut = env[nom];
  if (brut === undefined || brut === '') return defaut;
  const n = Number(brut);
  if (!/^\d+$/.test(brut) || n < min || n > max)
    throw new Error(`${nom} : entier entre ${String(min)} et ${String(max)}`);
  return n;
}
