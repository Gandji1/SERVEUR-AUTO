/** Remet un contenu à l'utilisateur comme fichier (objet local au navigateur : aucune requête sortante). */
export function enregistrerFichier(nom: string, contenu: Blob | string, type = 'application/octet-stream'): void {
  const blob = typeof contenu === 'string' ? new Blob([contenu], { type }) : contenu;
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = nom;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => {
    URL.revokeObjectURL(url);
  }, 1000);
}
