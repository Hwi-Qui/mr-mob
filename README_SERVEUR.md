# Serveur Mr MOB (amis, chat enregistré, notifications, classement mondial)

## Lancer
    node server.js          # http://localhost:3000 (le jeu est servi par le même serveur)

Aucune dépendance. Les données sont écrites dans `data.json` (variable `DB_FILE` pour changer l'emplacement).

## Héberger (gratuit possible)
- **Render / Railway / Fly.io** : déploie ce dossier, commande de démarrage `npm start`, ouvre l'URL https fournie. Sur Render gratuit le disque est effacé au redémarrage : monte un disque persistant (ou définis `DB_FILE` vers lui).
- Le jeu et le serveur sont alors à la même adresse : rien à configurer, les pages Amis / Classement se connectent seules.
- Si le jeu est hébergé ailleurs (GitHub Pages…), ouvre **Amis** et colle l'adresse https du serveur.

## Important
- HTTPS obligatoire hors localhost (notifications, micro).
- Les notifications arrivent en temps réel tant que l'appli est ouverte (même onglet en arrière-plan). Appli fermée : il faudrait Web Push (clés VAPID) — non inclus.
- Le classement est basé sur les scores envoyés par les clients : il n'est pas protégé contre la triche.
