// Exemple « transcodage » : demande un transcodage au service (MEDIA_API_URL, MEDIA_TOKEN) ; la file à concurrence bornée
// de la plateforme (APP-07) fait attendre la tâche si le plafond est atteint.
const r = await fetch(`${process.env.MEDIA_API_URL}/taches`, {
  method: 'POST',
  headers: { authorization: `Bearer ${process.env.MEDIA_TOKEN}`, 'content-type': 'application/json' },
  body: JSON.stringify({ entree: 'exemple/clip.mp4', profil: '240p' }),
});
console.log(JSON.stringify({ statut: r.status }));
