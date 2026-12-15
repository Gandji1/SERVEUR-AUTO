# Application d'exemple commune aux modèles techniques non statiques (APP-10) : serveur HTTP minimal qui répond sur
# les sondes /sante/prete et /sante/vive et sur /. Elle prouve le déploiement (classe, ressources, sondes) ; les
# services de données (BD, cache, file) ne sont pas branchés ici : non vérifié (T3-03).
FROM mirror.gcr.io/library/busybox:1.37.0
RUN mkdir -p /www/sante && echo ok > /www/sante/prete && echo ok > /www/sante/vive && echo modele > /www/index.html && chown -R 65532 /www
USER 65532
CMD ["httpd","-f","-p","8080","-h","/www"]
