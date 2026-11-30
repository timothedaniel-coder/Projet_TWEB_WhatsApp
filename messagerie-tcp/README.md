# 💬 Messagerie TCP

Application de messagerie en ligne de commande basée sur des **sockets TCP**, développée avec **Node.js**.

Elle permet à plusieurs utilisateurs de se connecter à un serveur central, d'échanger des messages privés, de diffuser des messages publics, mais aussi de créer et gérer des **groupes de discussion privés** avec une hiérarchie complète des rôles et de la modération.
L'application intègre une **base de données persistante (SQLite)** pour les comptes, les groupes, les rôles et l'historique des messages, ainsi qu'un **chiffrement de session (ECDH + AES-256-CBC + HMAC-SHA256)** pour sécuriser l'ensemble des échanges.

---

## 📑 Sommaire

- [Prérequis](#-prérequis)
- [Lancement](#-lancement)
- [Commandes utilisateur](#-commandes-utilisateur)
  - [Authentification & Historique](#authentification--historique)
  - [Général & Messages directs](#général--messages-directs)
  - [Groupes, Rôles & Modération](#groupes-rôles--modération)
- [Persistance SQLite](#-persistance-sqlite)
- [Protocole client-serveur](#-protocole-client-serveur)
  - [Sécurité et Chiffrement](#sécurité-et-chiffrement)
  - [Transport et cadrage](#transport-et-cadrage)
  - [Format des erreurs](#format-des-erreurs)
  - [Principales actions JSON](#principales-actions-json)

---

## 🔧 Prérequis

- [Node.js](https://nodejs.org/) installé sur votre machine
- Installer les dépendances du projet (`sqlite3`, `bcrypt`, `chalk`, `yargs`) :

```bash
npm install
```

## 🚀 Lancement

**1. Démarrer le serveur**

```bash
node src/server/server.js
```

**2. Démarrer un client** (dans un autre terminal)

```bash
node src/client/client.js --name=votre_pseudo
```

> 💡 Vous pouvez lancer autant de clients que souhaité, chacun avec un pseudo différent. Au lancement, le client négocie automatiquement un canal chiffré avant de vous inviter à vous authentifier.

---

## ⌨️ Commandes utilisateur

### Authentification & Historique

| Commande | Description |
| :--- | :--- |
| `register;motdepasse` | Créer un nouveau compte (mot de passe haché via Bcrypt) et se connecter automatiquement. |
| `login;motdepasse` | Se connecter à un compte existant. |
| `history;` | Afficher votre historique complet (messages privés, diffusions et messages de groupes) depuis SQLite. |

### Général & Messages directs

| Commande | Description |
| :--- | :--- |
| `hello` | Saluer le serveur et valider sa session. |
| `send;destinataire;message` | Envoyer un message **privé** à un utilisateur connecté. |
| `b;message` | Diffuser un message **public** à tous les utilisateurs connectés. |
| `ls;` | Afficher la liste des utilisateurs actuellement en ligne. |
| `quit;` | Quitter proprement la messagerie. |

### Groupes, Rôles & Modération

Les groupes sont privés par défaut, persistants en base de données et structurés autour de **3 rôles** :
- **Propriétaire (`owner`)** : unique par groupe, dispose de tous les droits (y compris promouvoir/rétrograder des admins et transférer la propriété). S'il quitte sans désigner de successeur, la propriété revient automatiquement au membre actif le plus ancien (ou le groupe est supprimé s'il était seul).
- **Admin (`admin`)** : peut inviter, expulser, bannir et débannir les simples membres. Ne peut ni sanctionner un autre admin ou le propriétaire, ni gérer les rôles.
- **Membre (`member`)** : peut envoyer et consulter les messages du groupe, consulter l'état du groupe et le quitter.

| Commande | Description | Droits requis |
| :--- | :--- | :--- |
| `cg;nomDuGroupe` | Créer un nouveau groupe (le créateur devient propriétaire). | Tous |
| `groups;` | Lister tous les groupes existants sur le serveur. | Tous |
| `join;nomDuGroupe` | Rejoindre un groupe (nécessite une invitation). | Invités |
| `gbroadcast;groupe;msg` | Envoyer un message à tous les membres du groupe (sauvegardé en BDD). | Membres |
| `msgs;nomDuGroupe` | Consulter l'historique persistant et horodaté du groupe. | Membres |
| `members;nomDuGroupe` | Lister les membres actifs du groupe. | Membres |
| `states;nomDuGroupe` | Voir l'état complet (propriétaire, admins, membres, invités, bannis). | Membres |
| `leave;nomDuGroupe` | Quitter le groupe (transfert auto au membre le plus ancien si propriétaire). | Membres |
| `leave;groupe;pseudo` | Quitter le groupe en transférant la propriété au membre choisi. | Propriétaire |
| `invite;groupe;pseudo` | Inviter un utilisateur à rejoindre le groupe. | Propriétaire / Admin |
| `kick;groupe;pseudo` | Expulser un membre du groupe. | Propriétaire / Admin *(membres uniquement)* |
| `ban;groupe;pseudo` | Bannir un utilisateur (l'expulse et bloque son retour). | Propriétaire / Admin *(membres uniquement)* |
| `unban;groupe;pseudo` | Lever le bannissement d'un utilisateur. | Propriétaire / Admin |
| `promote;groupe;pseudo` | Promouvoir un membre actif au rôle d'admin. | Propriétaire |
| `demote;groupe;pseudo` | Rétrograder un admin au rôle de simple membre. | Propriétaire |
| `transfer;groupe;pseudo` | Transférer la propriété à un membre actif (l'ancien propriétaire devient membre). | Propriétaire |

---

## 🗄️ Persistance SQLite

Toutes les données sont enregistrées localement dans `data/chat.db` (ignoré par Git) à travers 4 tables avec clés étrangères activées :
- `users` : comptes utilisateurs et empreintes Bcrypt.
- `groups` : groupes existants.
- `group_members` : appartenances, rôles (`owner`, `admin`, `member`), statuts (`active`, `invited`, `banned`) et date d'entrée (`joined_at`).
- `messages` : historique des messages privés, diffusions et messages de groupes (`group_id`).

---

## 📡 Protocole client-serveur

Le projet respecte un contrat d'interopérabilité strict permettant à différents clients et serveurs de communiquer entre eux.

### Sécurité et Chiffrement

Avant tout échange métier, le client et le serveur effectuent un handshake **ECDH** (courbe `prime256v1`) en clair via `client-key-exchange` et `server-key-exchange`.
Deux clés indépendantes sont dérivées du secret partagé (SHA-256) :
- **Confidentialité** : chiffrement **AES-256-CBC** avec un vecteur d'initialisation (`iv`) aléatoire par message.
- **Intégrité & Authenticité** : signature **HMAC-SHA256** vérifiée en temps constant avant déchiffrement.
- **Anti-rejeu** : numéro de séquence (`seq`) incrémenté et contrôlé à chaque message dans les deux sens.

### Transport et cadrage

| Élément | Détail |
| :--- | :--- |
| **Protocole** | TCP |
| **Encodage** | Objets JSON stringifiés |
| **Délimitation** | Un saut de ligne `\n` obligatoire à la fin de chaque objet JSON |

Le serveur est capable de traiter plusieurs requêtes arrivant dans un même flux TCP grâce à un système de buffer découpant les données sur le caractère `\n`.

### Format des erreurs

Toute erreur serveur respecte la structure JSON suivante :

```json
{
  "action": "server-error",
  "code": "nom-de-l-erreur",
  "msg": "Message d'explication lisible par l'humain"
}
```

*Exemples de codes : `not-authenticated`, `USER_EXISTS`, `INVALID_CREDENTIALS`, `group-not-found`, `not-member`, `not-owner`, `not-authorized`, `forbidden`, `banned`, `not-invited`, `invalid-successor`.*

### Principales actions JSON

**Quelques requêtes Client → Serveur**
* `client-key-exchange` : `{"action": "client-key-exchange", "publicKey": "..."}`
* `client-register` / `client-login` : `{"action": "client-login", "sender": "alice", "password": "pass"}`
* `client-history` : `{"action": "client-history", "sender": "alice"}`
* `client-hello` : `{"action": "client-hello", "sender": "alice"}`
* `client-send` : `{"action": "client-send", "sender": "alice", "dest": "bob", "msg": "Salut !"}`
* `cgroupe` : `{"action": "cgroupe", "sender": "alice", "group": "wob"}`
* `groups` : `{"action": "groups", "name": "alice"}` *(Exception : utilise `name` au lieu de `sender`)*
* `gbroadcast` : `{"action": "gbroadcast", "sender": "alice", "group": "wob", "msg": "Hello"}`
* `promote` / `demote` / `transfer` : `{"action": "promote", "sender": "alice", "group": "wob", "user": "bob"}`
* `leave` : `{"action": "leave", "sender": "alice", "group": "wob", "newOwner": "bob"}` *(`newOwner` optionnel)*

**Quelques réponses / événements Serveur → Client**
* `server-key-exchange` : Envoi de la clé publique ECDH du serveur.
* `server-auth-ok` : Validation de l'authentification (inscription ou connexion).
* `server-history` : Restitution de l'historique du compte depuis la base SQLite.
* `server-user-joined` / `server-user-left` : Notification globale de connexion/déconnexion.
* `server-send-ack` / `server-broadcast-ack` : Accusés de réception des messages.
* `server-groups` : Renvoie la liste des groupes existants.
* `server-gmessage` : Relais d'un message dans un groupe.
* `server-group-left` : Notifie un départ (avec un motif `reason`: `leave`, `kick`, `ban`).
* `server-role-updated` : Notifie une promotion ou rétrogradation (`admin` / `member`).
* `server-ownership-transferred` : Notifie un changement de propriétaire (manuel ou automatique).
* `server-group-deleted` : Notifie la suppression d'un groupe vidé de son dernier membre.