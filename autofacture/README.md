# AutoFacture : guide d'installation

AutoFacture (issue de Scanner) est l'appli des justificatifs d'achat d'une société. Les salariés photographient ou déposent leurs factures et tickets. L'appli :

- lit chaque document ;
- vérifie que HT + TVA = TTC et que la facture est bien adressée à la société ;
- la renomme au format `AAAAMMJJ_FOURNISSEUR_MONTANT€TTC` ;
- la range par fournisseur et par année ;
- tient le tableau des dépenses ;
- la rapproche du paiement bancaire et joint le justificatif ;
- l'envoie au logiciel comptable.

Tout se paramètre depuis l'appli, par l'administrateur de la société. Il n'y a rien à modifier dans le code.

## 1. Ce qu'il faut

| Élément | Obligatoire | Coût indicatif |
|---|---|---|
| Un compte GitHub (dépôt privé pour le code) | oui | gratuit |
| Un compte Render (hébergement) | oui | service web Starter (environ 7 $/mois) + base Postgres Basic (environ 6 $/mois), sauvegardes comprises |
| Une clé API Anthropic (lecture des factures) | oui | à l'usage, quelques centimes par facture |
| OneDrive/SharePoint **ou** Google Drive | non (stockage interne sinon) | — |
| Une boîte mail (Gmail, Outlook/Microsoft 365, OVH, Ionos…) | non | — |
| Qonto (ou relevés CSV/OFX de toute autre banque) | non | clé API Qonto gratuite |
| Logiciel comptable (Pennylane, Tiime, Dext, Sage, Cegid, EBP…) | non | — |

## 2. Mettre le code en ligne (15 minutes)

1. **GitHub** : créez un dépôt **privé** (par exemple `autofacture`). Avec « Add file › Upload files », déposez-y tout le contenu du zip, sauf le dossier `node_modules`.
2. **Render** : New › **Blueprint**, puis choisissez le dépôt. Render lit `render.yaml` et crée le service `autofacture` et sa base Postgres `autofacture-db` (variable `DATABASE_URL` reliée automatiquement).
3. Quand Render demande `PUBLIC_URL`, mettez l'adresse du service, par exemple `https://autofacture.onrender.com`. On peut la corriger plus tard dans Environment.
4. Une fois le service démarré, ouvrez Environment et notez la valeur de **`INSTALL_CODE`**.
5. Ouvrez l'adresse du service. L'écran « Installation » demande :
   - le code d'installation ;
   - le nom de la société ;
   - vos nom, e-mail et mot de passe.

   Ce compte devient l'**administrateur**.

> Ne changez jamais `APP_SECRET` après l'installation. C'est la clé qui chiffre les mots de passe et clés enregistrés. Si elle change, il faut tout ressaisir.

Vous pouvez aussi mettre l'appli sur l'écran d'accueil du téléphone : Partager › « Sur l'écran d'accueil » sur iPhone, menu › « Installer l'application » sur Android.

## 3. Comptes et validation

- **Administrateur** : tout, y compris les comptes, les raccordements et les réglages.
- **Comptable** : voit et corrige toutes les dépenses, lance les traitements, exporte. Il n'a pas accès aux comptes ni aux raccordements.
- **Utilisateur** : dépose ses justificatifs et ne voit que les siens.

Un salarié clique sur « Demander un compte » sur l'écran de connexion. Sa demande arrive dans **Administration › Utilisateurs**. Si une boîte mail capable d'envoyer est raccordée, l'administrateur est aussi prévenu par mail. L'administrateur choisit le rôle puis **Valide** ou **Refuse**. Tant que le compte n'est pas validé, la connexion est refusée.

L'administrateur peut aussi :

- créer un compte directement : un mot de passe provisoire est affiché et l'utilisateur le change à sa première connexion ;
- donner un nouveau mot de passe ;
- changer un rôle ;
- désactiver ou supprimer un compte ;
- réinitialiser la double authentification d'un salarié qui a perdu son téléphone.

Il reste toujours au moins un administrateur.

### Mot de passe oublié

Lien « Mot de passe oublié ? » sur l'écran de connexion : un e-mail part avec un lien valable 1 heure, utilisable une fois (il faut une boîte mail capable d'envoyer, § 4.5). L'appli ne dit jamais si une adresse a un compte. Sans boîte mail, l'administrateur donne un nouveau mot de passe provisoire.

### Double authentification

Chacun peut l'activer dans **Mon compte** : on scanne un code QR avec une application (Google Authenticator, Microsoft Authenticator, 1Password…), puis un code à 6 chiffres est demandé à chaque connexion. 8 codes de secours à usage unique sont donnés à l'activation. L'administrateur peut l'imposer aux administrateurs ou à tous (**Réglages › Double authentification**) : le compte concerné ne peut rien faire d'autre tant qu'il ne l'a pas activée. Conseillé : « Obligatoire pour les administrateurs ».

## 4. Raccordements (Administration › Raccordements)

Chaque carte a un bouton **Tester**. Les secrets sont chiffrés sur le serveur et ne sont jamais réaffichés : seuls les 4 derniers caractères apparaissent.

### 4.1 Lecture des factures (obligatoire)

1. Sur **console.anthropic.com**, créez un compte au nom de la société, ajoutez un moyen de paiement, puis API Keys › Create Key.
2. Collez la clé dans la carte 1.

Le modèle proposé par défaut convient.

### 4.2 Compte Microsoft 365 (si OneDrive, SharePoint ou Outlook)

1. Sur **portal.azure.com**, allez dans Microsoft Entra ID › Inscriptions d'applications › Nouvelle inscription.
   - Nom : AutoFacture.
   - Comptes : « cet annuaire uniquement ».
   - URI de redirection : type **Web**, avec l'adresse affichée dans la carte 2 (`https://…/api/oauth/microsoft/callback`).
2. Dans Certificats et secrets, créez un **Nouveau secret client** et copiez sa **valeur**.
3. Dans Autorisations de l'API, ajoutez Microsoft Graph › Autorisations déléguées : `Files.ReadWrite.All`, `Mail.ReadWrite`, `Mail.Send`, `User.Read`, `offline_access`. Cliquez ensuite sur « Accorder le consentement administrateur ».
4. Dans la carte 2, renseignez :
   - l'ID d'application (client) ;
   - le secret ;
   - l'annuaire : le domaine de la société, ou l'« ID de l'annuaire (locataire) ».
5. Cliquez sur **Connecter le compte** et connectez-vous avec le compte qui possède le OneDrive (ou la boîte mail) de la société.

Pour un **SharePoint**, renseignez l'identifiant du drive dans la carte Stockage. Il s'obtient avec Graph Explorer : `GET /sites/{site}/drives`.

### 4.3 Compte Google (si Google Drive ou Gmail Workspace)

1. Sur **console.cloud.google.com**, créez un projet, puis activez **Google Drive API** et **Gmail API**.
2. Configurez l'écran de consentement OAuth.
   - Type **Interne** si la société a Google Workspace.
   - Sinon type **Externe**, puis publiez l'application. En mode « test », Google coupe l'accès au bout de 7 jours.
3. Dans Identifiants, choisissez Créer › ID client OAuth › **Application Web**. URI de redirection autorisé : l'adresse affichée dans la carte 3.
4. Renseignez l'ID client et le code secret, puis cliquez sur **Connecter le compte**.

> Pour une simple boîte **Gmail** (compte gratuit), il est plus simple d'utiliser **IMAP** avec un mot de passe d'application (voir 4.5).

### 4.4 Stockage

Choisissez **Stockage interne**, **OneDrive / SharePoint** ou **Google Drive**. Le dossier racine se règle dans Réglages (par défaut `Comptabilité/Factures`). L'appli y crée :

```
Comptabilité/Factures/
├── À traiter/                 ← y déposer des factures depuis l'ordinateur : traitées au prochain passage
├── À vérifier/                ← lecture douteuse, HT + TVA ≠ TTC, facture adressée à une autre société…
├── Non retenus/               ← devis, CGV, publicités, doublons, lignes supprimées
├── Fournisseurs/<NOM>/<AAAA>/ ← AAAAMMJJ_FOURNISSEUR_MONTANT€TTC.pdf
└── Dépenses AAAA.xlsx         ← refait à chaque changement : ne pas le modifier à la main
```

### 4.5 Boîte mail

- **Toute messagerie (IMAP)** : choisissez votre messagerie pour préremplir les serveurs, puis saisissez l'adresse et le mot de passe.
  - Gmail : il faut la validation en deux étapes, puis un **mot de passe d'application** sur myaccount.google.com/apppasswords.
  - Le serveur SMTP, facultatif, permet d'envoyer les notifications et les factures au logiciel comptable.
- **Microsoft 365 / Outlook** ou **Gmail Workspace** : utilisent le compte connecté en 4.2 ou 4.3.

À chaque traitement, les mails reçus sur la période qui contiennent une facture sont importés et marqués « Facture traitée ». Les pièces qui ne sont pas des factures sont écartées, avec leur motif dans le compte rendu : CGV, publicités, devis, bons de livraison, relevés…

### 4.6 Banque

- **Qonto** : dans Qonto, Paramètres › Intégrations et partenaires › API, récupérez l'**identifiant** et la **clé secrète**. L'appli peut alors :
  - trouver le paiement de chaque facture (même montant, date proche, nom du fournisseur dans le libellé) ;
  - **joindre le justificatif** à l'opération ;
  - importer les **factures électroniques** reçues sur Qonto ;
  - si l'option est cochée dans Réglages, **préparer une demande de virement** pour chaque facture fournisseur non payée qui porte un IBAN. La demande attend la validation d'un responsable dans Qonto, avec sa double authentification : rien ne part sans lui.
- **Autre banque** : choisissez « relevés importés ». Dans l'onglet Banque, importez le relevé exporté depuis l'espace en ligne de la banque (CSV ou OFX). Les opérations déjà importées ne sont pas dupliquées. Le rapprochement fonctionne de la même façon, mais le justificatif n'est pas envoyé à la banque.

### 4.7 Logiciel comptable

- **Adresse de collecte** (la solution la plus simple) : la plupart des logiciels donnent une adresse e-mail où envoyer les factures d'achat. C'est le cas de Pennylane, Tiime, Dext, Indy, Axonaut, Sage, Cegid, QuickBooks… Chaque facture validée y est envoyée en pièce jointe depuis la boîte de la société. Il faut une boîte capable d'envoyer : SMTP renseigné, Microsoft 365 ou Gmail Workspace.
- **Pennylane par API** : créez un jeton dans Pennylane › Paramètres › Connectivité › Développeurs, avec les droits « factures fournisseurs » et « fichiers ». La facture est importée avec ses montants et son PDF, et le fournisseur est créé s'il n'existe pas.
- **Export de fichier** : dans l'onglet Dépenses, le bouton « Écritures comptables » produit les écritures d'achat au format FEC (séparateur `|`), à importer dans Sage, Cegid, EBP, Quadra, ACD… Les comptes de charge par catégorie, le compte fournisseur, le compte de TVA et le journal se règlent dans **Réglages**.

## 5. Utilisation au quotidien

- **📷 AutoFacture** : « Prendre en photo » ou « Choisir des fichiers » (PDF ou images, plusieurs à la fois, glisser-déposer sur ordinateur). Le résultat s'affiche en une vingtaine de secondes : nom donné, statut et motif.
- **Dépenses** : tableau filtrable par période, statut, catégorie ou recherche, avec les totaux HT, TVA et TTC. Un clic sur une ligne permet de :
  - voir le justificatif ;
  - corriger les champs (le fichier est alors renommé et rangé) ;
  - choisir le bon paiement quand plusieurs sont possibles ;
  - marquer la facture « payée hors banque » ;
  - supprimer la ligne.

  Exports disponibles : Excel, écritures comptables, virements SEPA (fichier pain.001 des factures non payées avec IBAN, à importer dans n'importe quelle banque).
- **Banque** : opérations de la période, avec les débits sans justificatif mis en évidence.
- **Traitements** : passage automatique chaque jour à l'heure choisie (par défaut 7 h 30, heure de Paris), ou bouton **Lancer le traitement** avec choix de la période. Le passage regarde le dossier « À traiter », la boîte mail, les e-factures Qonto et refait le rapprochement des factures encore impayées. Le compte rendu détaillé reste consultable.

### Les statuts

| Statut | Signification |
|---|---|
| Rapprochée | paiement trouvé, justificatif joint |
| En attente de paiement | aucun paiement pour l'instant ; nouvel essai à chaque passage jusqu'à l'échéance (ou date + délai de Réglages) |
| Non payée | toujours aucun paiement après ce délai |
| Virement à valider | demande de virement créée dans Qonto |
| À valider | plusieurs paiements possibles : choisissez le bon |
| À vérifier | lecture douteuse, HT + TVA ≠ TTC, facture adressée à une autre société, devise étrangère |
| Enregistrée | aucune banque raccordée |
| Payée hors banque | marquée à la main |
| Non retenue | pas une facture (devis, CGV…), avec le motif |
| Doublon | document déjà traité, ignoré |

Chaque statut autre que « Rapprochée » s'accompagne d'un **motif**, affiché dans l'appli et dans la colonne « Motif / erreur » du tableau Excel.

## 6. Sécurité

- Mots de passe hachés (scrypt). Sessions de 30 jours, coupées quand le mot de passe change. Blocage de 15 minutes après 8 essais ratés.
- Double authentification par code à 6 chiffres (chaque code ne sert qu'une fois), codes de secours hachés.
- Secrets des raccordements chiffrés (AES-256-GCM) avec `APP_SECRET`, jamais renvoyés au navigateur.
- Données dans la base Postgres (`DATABASE_URL`), sauvegardée chaque jour par Render ; les fichiers du stockage interne y sont aussi. Sans `DATABASE_URL`, l'appli garde l'ancien mode : fichier `scanner.json` sur un disque persistant (`DATA_DIR`). Au premier démarrage sur une base Postgres vide, ce fichier est repris automatiquement.
- Un seul traitement à la fois. Chaque document a une empreinte : le même fichier n'est jamais traité deux fois.
- Le journal (Administration › Journal) trace les connexions de comptes, validations, corrections, suppressions et traitements.

## 7. Pour les développeurs

```
server.js          serveur HTTP (appli + API + planification)
lib/store.js       base Postgres (lib/pg.js) ou fichier JSON, chiffrement des secrets
lib/auth.js        comptes, rôles, sessions, double authentification (lib/totp.js), mot de passe oublié
lib/connecteurs/   un fichier par banque ou logiciel comptable ; chacun déclare ses capacités (voir index.js)
lib/oauth.js       connexion Microsoft / Google
lib/storage.js     interne / OneDrive-SharePoint / Google Drive
lib/mail.js        IMAP-SMTP / Microsoft 365 / Gmail ; lib/imap.js client IMAP sans dépendance
lib/bank.js        banque raccordée (façade sur le connecteur choisi)
lib/compta.js      logiciel comptable raccordé (façade), export FEC, virements SEPA
lib/extract.js     lecture des justificatifs (API Anthropic)
lib/pipeline.js    contrôle, renommage, classement, rapprochement, virements, traitement complet
lib/excel.js       Dépenses AAAA.xlsx
public/            appli web (installable sur téléphone)
test/test.js       tests de bout en bout (npm test), sans service externe ; TEST_DATABASE_URL=postgres://… npm test les rejoue sur Postgres
```

Pour la lancer en local : `npm install`, puis `APP_SECRET=… INSTALL_CODE=… node server.js` (ajoutez `DATABASE_URL=postgres://…` pour utiliser Postgres) et ouvrir http://localhost:10000.
