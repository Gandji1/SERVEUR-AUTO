/**
 * API-02 : erreur métier à code stable. Le code est le contrat (jamais traduit ni reformulé) ; le statut HTTP
 * et le message en découlent. Toute autre exception devient une erreur interne sans détail divulgué.
 */
export class ErreurMetier extends Error {
  constructor(
    readonly code: string,
    readonly statut: number,
    message: string,
    readonly erreurs?: readonly { chemin: string; code: string; message?: string }[],
  ) {
    super(message);
    if (!/^[A-Z][A-Z0-9_]+$/.test(code)) throw new Error(`code d'erreur invalide : ${code}`);
    if (!Number.isInteger(statut) || statut < 400 || statut > 599)
      throw new Error(`statut invalide : ${String(statut)}`);
  }
}
