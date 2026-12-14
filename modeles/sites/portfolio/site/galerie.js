// Filtre de la galerie par catégorie. Aucun appel réseau : le script ne charge rien.
const boutons = document.querySelectorAll('.filtres button');
const travaux = document.querySelectorAll('.travail');
for (const b of boutons) {
  b.addEventListener('click', () => {
    const cat = b.dataset.categorie;
    for (const x of boutons) x.setAttribute('aria-pressed', String(x === b));
    for (const t of travaux) t.hidden = cat !== 'toutes' && t.dataset.categorie !== cat;
  });
}
