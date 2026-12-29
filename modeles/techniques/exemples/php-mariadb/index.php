<?php
// Modèle « PHP avec MariaDB » : mini réseau social (publications) servi dynamiquement, état dans MariaDB
// (DATABASE_URL=mysql://utilisateur:motdepasse@hote:3306/base). Serveur intégré de PHP : suffisant pour l'exemple ;
// une application de production emploie php-fpm derrière un serveur web. Requêtes préparées, valeurs échappées.
declare(strict_types=1);
require __DIR__ . '/lib.php';

$chemin = parse_url($_SERVER['REQUEST_URI'] ?? '/', PHP_URL_PATH) ?: '/';
$methode = $_SERVER['REQUEST_METHOD'] ?? 'GET';
if ($chemin === '/sante/vive') { reponse(200, 'ok', 'text/plain'); }
if ($chemin === '/sante/prete') {
    getenv('SANTE_EXEMPLE') === 'ko' ? reponse(503, 'défectueuse', 'text/plain') : reponse(200, 'ok', 'text/plain');
}
try {
    if ($chemin === '/' && $methode === 'GET') {
        $liste = '';
        foreach (bd()->query('SELECT id, texte FROM publications ORDER BY id DESC LIMIT 50') as $l) {
            $liste .= '<li id="p' . (int)$l['id'] . '">' . htmlspecialchars((string)$l['texte'], ENT_QUOTES) . '</li>';
        }
        reponse(200, '<!doctype html><meta charset="utf-8"><title>Réseau</title><h1>Publications</h1><ul>' . $liste . '</ul>', 'text/html; charset=utf-8');
    }
    if ($chemin === '/api/publications' && $methode === 'GET') {
        reponse(200, json_encode(bd()->query('SELECT id, texte FROM publications ORDER BY id DESC LIMIT 50')->fetch_all(MYSQLI_ASSOC), JSON_UNESCAPED_UNICODE));
    }
    if ($chemin === '/api/publications' && $methode === 'POST') {
        $c = json_decode(file_get_contents('php://input', false, null, 0, 65536) ?: 'null', true);
        $texte = is_array($c) ? ($c['texte'] ?? null) : null;
        if (!is_string($texte) || trim($texte) === '' || mb_strlen($texte) > 2000) { reponse(422, json_encode(['erreur' => 'champ texte invalide (1 à 2000 caractères)'])); }
        $q = bd()->prepare('INSERT INTO publications (texte) VALUES (?)');
        $t = trim($texte);
        $q->bind_param('s', $t);
        $q->execute();
        reponse(201, json_encode(['id' => $q->insert_id]));
    }
    reponse(404, json_encode(['erreur' => 'introuvable']));
} catch (Throwable $e) {
    // Jamais le texte d'une erreur de base dans la réponse.
    error_log(json_encode(['niveau' => 'erreur', 'type' => get_class($e)]));
    reponse(503, json_encode(['erreur' => 'service de données indisponible']));
}
