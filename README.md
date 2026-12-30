# Scanner de factures

Application web (PWA) pour photographier ou importer des factures et tickets, les recadrer automatiquement, puis les envoyer dans un dossier OneDrive choisi.

- Prise de photo (appareil photo du téléphone), import de photos et PDF un par un ou par lots, glisser-déposer sur PC.
- Détection automatique des bords, redressement de la perspective, rotation, noir et blanc, conversion en PDF.
- Choix du dossier OneDrive (et création de dossier), envoi direct via Microsoft Graph.
- Installable sur l'écran d'accueil (manifest + service worker).

Site statique, sans serveur : aucune donnée ne passe par l'hébergeur ; le téléphone parle directement à Microsoft.

## Réglages

`config.js` :
- `clientId` : ID d'application (client) de l'inscription Azure (Entra ID).
- `defaultPath` : dossier proposé à la première connexion.

## Inscription Azure (une fois)

1. entra.microsoft.com → Applications → Inscriptions d'applications → Nouvelle inscription.
2. Comptes : « Comptes dans un annuaire d'organisation et comptes Microsoft personnels ».
3. URI de redirection : plateforme **Application monopage (SPA)**, `https://scanner-factures.onrender.com/` (ajouter aussi `http://localhost:8765/` pour tester en local).
4. Autorisations demandées par l'appli à la connexion : `User.Read`, `Files.ReadWrite`, `offline_access`.

## Render

Static Site relié à ce dépôt, Build Command vide, Publish Directory `.` (ou Blueprint via `render.yaml`). Chaque push sur `main` redéploie.

## Test local

```
python3 -m http.server 8765
```
puis http://localhost:8765/

## Lancement manuel du traitement (dossier `api/`)

Le bouton « Lancer le traitement maintenant » appelle un petit service (`api/server.js`, sans dépendance) qui vérifie le compte Microsoft de l'utilisateur puis déclenche la tâche planifiée Claude « Traitement des factures » par son API.

Render, Web Service gratuit relié à ce dépôt :
- Root Directory : `api` ; Build Command : vide (ou `npm install`) ; Start Command : `node server.js`
- Variables d'environnement :
  - `ROUTINE_ID` : identifiant de la tâche planifiée (`trig_…`)
  - `ROUTINE_TOKEN` : jeton API de la tâche (claude.ai/code/routines → la tâche → Modifier → + API → Generate token) — **secret, uniquement dans Render**
  - `ALLOWED_EMAILS` : comptes autorisés à lancer, séparés par des virgules
  - `ALLOWED_ORIGINS` : `https://scanner-factures.onrender.com`
  - `QONTO_LOGIN` et `QONTO_SECRET_KEY` : clé API Qonto (Qonto web → Paramètres → Intégrations et partenaires → Clé API) pour le bouton « Importer » des factures électroniques — **secret, uniquement dans Render**

## Suivi

La section « Suivi des envois » relit chaque document envoyé depuis cet appareil : renommé (nom `AAAAMMJJ_FOURNISSEUR_MONTANT€TTC`), classé (dans `Fournisseurs/…` ou `À vérifier`) et rapproché (colonne « Transaction Qonto » de `Dépenses 2026.xlsx`).

## Dépôt Chorus Pro par API (relais)

Variables Render du service `scanner-factures-api` : `CHORUS_CLIENT_ID`, `CHORUS_CLIENT_SECRET` (application PISTE abonnée à l'API Chorus Pro), `CHORUS_TECH_LOGIN`, `CHORUS_TECH_PASSWORD` (compte technique Chorus Pro). Facultatif : `CHORUS_SANDBOX=1` (bac à sable), `CHORUS_COORD_BANC_ID`.

Points d'entrée (jeton Microsoft d'un compte autorisé, comme les autres) :
- `GET /chorus/test` : contrôles sans effet (structure, coordonnées bancaires, Ville de Paris, recherche anti-doublon).
- `GET /chorus/statut?numero=F-2026-NNN` : factures déjà déposées sous ce numéro.
- `POST /chorus/deposer` : `{ numeroFacture, dateFacture, montantHT, montantTVA, montantTTC, numeroBC, objet, facture:{nom,base64}, bc:{nom,base64}, verifier }`. Refuse sans BC, si HT + TVA ≠ TTC, ou si le numéro est déjà sur Chorus. `verifier: true` contrôle tout sans rien envoyer. Cadre A6_ETAT_ACOMPTE_VALIDE_FOURNISSEUR, TVA sur les encaissements, destinataire 21750001600019, marché 20242024T12085.

## Organisation de l'appli (4 onglets)

- **À faire** : boutons photo et import, « Tout traiter » (période + sources : OneDrive, Gmail, e-factures Qonto, BC ; un seul lancement du traitement, mode `tout` du relais) et « En attente de vous » (BC à facturer, dépôts et certificats Chorus, virements, factures à vérifier, fichiers dans « À traiter »).
- **Achats** : vues Photos et fichiers, OneDrive, Mails Gmail, E-factures Qonto (boutons et suivis d'origine inchangés).
- **Ventes** : bons de commande → facture ITS → Chorus.
- **Banque** : virements fournisseurs à valider sur Qonto.

## Ventes : bons de commande → facture ITS → Chorus (onglet Ventes)

- **Détection** : à l'ouverture (au plus toutes les 2 h) et par « Chercher les nouveaux BC ». Le relais lit Gmail en lecture seule (`POST /gmail/bc`, mails de Lydia Sentier, « BC SIGNES… », pièces 450…) ; l'appli lit Outlook si « Autoriser la lecture d'Outlook » a été accepté (droit `Mail.Read`, jeton à part : le jeton principal ne change pas). Chaque PDF est lu (pdf.js) : seuls les bons de commande sont gardés (n° 450…, montants, devis D-AAAA-NNN), copiés dans `_Automatisation/Bons de commande/BC <n°>.pdf`.
- **Registre** : `_Automatisation/bons_commande.json`, relu et fusionné avant chaque écriture ; rien n'est effacé (« Ignorer » est réversible).
- **ITS par le serveur** (recommandé, aucun PC allumé) : dans « ⚙ Configuration », section ITS, l'identifiant ITS est testé par le relais (`POST /its/config`) qui renvoie un bloc chiffré (AES-256-GCM, comme Gmail) gardé dans `_Automatisation/its_config.json`. Le relais (`api/its.js`) lit alors devis et factures (`/its/analyse`) et, sur clic, fait un contrôle à blanc puis crée la facture (`/its/facturer`) en envoyant exactement les requêtes de la fenêtre « Créer facture » d'ITS (vérifié à l'octet près sur 30 devis réels).
- **ITS par l'assistant** (secours, sans configuration serveur) : « Ouvrir ITS » ouvre un onglet ITS ; le favori **Assistant ITS** (`its-assistant.js`, à glisser une fois dans la barre des favoris) s'y exécute avec la session ITS de l'utilisateur et ne parle qu'à la page Scanner qui l'a ouvert. Il lit devis et factures, compare chaque BC à son devis et, sur demande, passe le devis en « Accepté » puis crée la facture avec la fenêtre « Créer facture » d'ITS (champ Bon de commande).
- **Facturer et déposer** (clic + confirmation, montants validés par l'utilisateur) : facture ITS → contrôles (HT + TVA = TTC, écart BC ≤ 0,02 €) → dossier `Facture/A envoyer/F-AAAA-NNN - <objet>` (facture, devis, BC, jamais d'écrasement, dossier existant réutilisé) → dépôt par `POST /chorus/deposer` (code Chorus inchangé, anti-doublon) → dossier déplacé dans `En attente de paiement`.
- Le certificat de dépôt reste à récupérer sur le site Chorus Pro. Les BC scannés (image), à plusieurs devis ou sans devis sont signalés et se facturent à la main.

## Ventes › Revalorisation (`revalo.js`)

La Ville de Paris paie les factures révisées. L'onglet liste les virements SGC reçus sur Qonto, les rapproche des factures ITS (n° lu dans la référence) et, sur clic + confirmation, enchaîne :

1. **ITS** (`POST /its/revaloriser`) : ligne « Revalorisation du marché » = payé − TTC (HT au taux de la facture), puis règlement (virement, date et référence Qonto). Le relais relit lui-même le virement sur Qonto, contrôle avant d'écrire et relit ITS après chaque écriture. `verifier: true` = contrôle à blanc.
2. **Qonto** : PDF à jour joint au virement (`/qonto/attach?force=1&unique=1`), sans retirer l'existant.
3. **OneDrive** : `AAAAMMJJ_VILLE DE PARIS_MONTANT€TTC.pdf` dans `salesFolder`.
4. **Tableau** : ligne « Vente » ajoutée (ou mise à jour) dans `salesTable`, tableau « Mouvements », par l'API Excel de Graph (le classeur n'est pas réécrit).

Refusé sans rien modifier : facture introuvable ou annulée par un avoir, paiement inférieur à la facture, écart de plus de 15 %, plusieurs taux de TVA, ligne de revalorisation déjà présente avec un autre total. Référence tronquée par la Ville : la bonne facture se choisit dans la ligne. Virements reçus depuis le 01/01/2026 seulement. Facture déjà revalorisée dans ITS : ITS n'est pas modifié, la facture est seulement jointe et classée (`reprise: true` si la ligne vient d'un essai interrompu de l'appli). Les factures 2025 et avant ne sont pas régularisées ; payées en 2026 sans justificatif, leur PDF est joint sur Qonto et rien d'autre (`joindre: true`). Registre `_Automatisation/revalorisations.json` : relancer reprend à l'étape manquante. `POST /its/revalo-paiements` (`{ blob, from, choix }`) : liste en lecture seule.
