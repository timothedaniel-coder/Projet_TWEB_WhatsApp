const chalk = require('chalk');
const util = require('util');
const net = require('net');
const readline = require('readline');
const yargs = require('yargs/yargs');
const { hideBin } = require('yargs/helpers');
const { ACTIONS, COMMANDS } = require('../common/protocol.js');
const { generateKeyPair, deriveSessionKeys, encryptMessage, decryptMessage } = require('../common/crypto.js');
const { parseCommand } = require('./commands.js');

const debug = util.debuglog('client');
const argv = yargs(hideBin(process.argv)).argv;
const client = new net.Socket();
const PORT = process.env.PORT || 8080;
const HOST = process.env.HOST || '127.0.0.1';

const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    prompt: chalk.magenta('> ')
});

const session = {
    ecdh: null,
    keys: null,
    seqIn: 0,
    seqOut: 0
};

client.connect(PORT, HOST, function() {
    console.log(chalk.green.bold('Connecté au serveur TCP.'));

    const keyPair = generateKeyPair();
    session.ecdh = keyPair.ecdh;

    console.log(chalk.gray('Négociation des clés de chiffrement en cours...'));
    const payload = { action: ACTIONS.KEY_EXCHANGE, publicKey: keyPair.publicKeyHex };
    client.write(JSON.stringify(payload) + '\n');
});

function sendPayload(payload) {
    if (session.keys) {
        const encryptedJson = encryptMessage(payload, session.keys.encKey, session.keys.macKey, session.seqOut);
        session.seqOut++;
        client.write(encryptedJson + '\n');
    } else {
        client.write(JSON.stringify(payload) + '\n');
    }
}

let buffer = '';

client.on('data', function(data) {
    buffer += data.toString();

    let boundary = buffer.indexOf('\n');
    while (boundary !== -1) {
        const messageStr = buffer.substring(0, boundary).trim();
        buffer = buffer.substring(boundary + 1);

        if (messageStr) {
            try {
                let parsedData;

                if (!session.keys) {
                    parsedData = JSON.parse(messageStr);
                    if (parsedData.action === ACTIONS.SRV_KEY_EXCHANGE) {
                        session.keys = deriveSessionKeys(session.ecdh, parsedData.publicKey);
                        console.log(chalk.green.bold('Canal sécurisé établi avec succès !'));
                        console.log(chalk.yellow('Veuillez vous inscrire (register;votremotdepasse) ou vous connecter (login;votremotdepasse).'));
                        rl.prompt();
                    } else if (parsedData.action === ACTIONS.SRV_ERROR) {
                        console.log(chalk.red(`Erreur serveur : ${parsedData.msg}`));
                    }
                } else {
                    parsedData = decryptMessage(messageStr, session.keys.encKey, session.keys.macKey, session.seqIn);
                    session.seqIn++;
                }

                if (!parsedData || parsedData.action === ACTIONS.SRV_KEY_EXCHANGE) {
                    boundary = buffer.indexOf('\n');
                    continue;
                }

                process.stdout.clearLine();
                process.stdout.cursorTo(0);

                switch (parsedData.action) {
                    case ACTIONS.SRV_AUTH_OK:
                        console.log(chalk.green.bold(parsedData.msg));
                        break;
                    case ACTIONS.SRV_HISTORY:
                        console.log(chalk.cyan('\n--- Votre Historique ---'));
                        if (parsedData.history && parsedData.history.length > 0) {
                            parsedData.history.forEach((m) => {
                                const label = m.kind === 'group'
                                    ? `groupe (${m.group_name || 'supprimé'})`
                                    : m.kind;
                                console.log(chalk.cyan(`[${m.created_at}] ${label} : ${m.body}`));
                            });
                        } else {
                            console.log(chalk.gray('Aucun historique.'));
                        }
                        console.log(chalk.cyan('------------------------\n'));
                        break;
                    case ACTIONS.SRV_JOINED:
                        console.log(chalk.yellow(`${parsedData.user} s'est connecté.`));
                        break;
                    case ACTIONS.SRV_LEFT:
                        console.log(chalk.yellow(`${parsedData.user} s'est déconnecté.`));
                        break;
                    case ACTIONS.SRV_SEND_ACK:
                        console.log(chalk.gray(`Message bien envoyé à ${parsedData.dest}.`));
                        break;
                    case ACTIONS.SRV_BROADCAST_ACK:
                        console.log(chalk.gray(`Message diffusé à ${parsedData.count} personne(s).`));
                        break;
                    case ACTIONS.SRV_ERROR:
                        console.log(chalk.red(`Erreur (${parsedData.code}): ${parsedData.msg}`));
                        break;
                    case ACTIONS.SRV_LIST:
                        console.log(chalk.cyan(`Utilisateurs connectés : ${parsedData.clients.join(', ')}`));
                        break;
                    case ACTIONS.SRV_SEND:
                        console.log(chalk.cyan(`[Message privé de ${parsedData.sender}] : ${parsedData.msg}`));
                        break;
                    case ACTIONS.SRV_BROADCAST:
                        console.log(chalk.cyan(`[Diffusion de ${parsedData.sender}] : ${parsedData.msg}`));
                        break;

                    // --- GROUPES & RÔLES ---
                    case 'server-cgroupe':
                        console.log(chalk.green(parsedData.msg));
                        break;
                    case 'server-groups': {
                        const list = parsedData.groups && parsedData.groups.length > 0 ? parsedData.groups.join(', ') : 'Aucun groupe';
                        console.log(chalk.cyan(`Groupes existants : ${list}`));
                        break;
                    }
                    case 'server-group-joined':
                        console.log(chalk.magenta(`${parsedData.user} a rejoint le groupe ${parsedData.group}.`));
                        break;
                    case 'server-group-left':
                        console.log(chalk.magenta(`${parsedData.user} a quitté le groupe ${parsedData.group} (${parsedData.reason}).`));
                        break;
                    case 'server-members':
                        console.log(chalk.cyan(`Membres de ${parsedData.group} : ${parsedData.members.join(', ')}`));
                        break;
                    case 'server-gmessage':
                        console.log(chalk.cyan(`[Groupe ${parsedData.group}] Message de ${parsedData.sender} : ${parsedData.msg}`));
                        break;
                    case 'server-gbroadcast':
                        console.log(chalk.gray(`Message diffusé au groupe ${parsedData.group} (${parsedData.count} personne(s)).`));
                        break;
                    case 'server-msgs':
                        console.log(chalk.cyan(`\n--- Historique du groupe ${parsedData.group} ---`));
                        if (parsedData.msgs && parsedData.msgs.length > 0) {
                            parsedData.msgs.forEach((m) => {
                                const time = m.created_at ? `[${m.created_at}] ` : '';
                                console.log(chalk.cyan(`${time}[${m.sender}] : ${m.msg}`));
                            });
                        } else {
                            console.log(chalk.gray('Aucun message dans ce groupe.'));
                        }
                        console.log(chalk.cyan('-------------------------------------\n'));
                        break;
                    case 'server-invited':
                        console.log(chalk.magenta(`${parsedData.sender} vous a invité à rejoindre le groupe ${parsedData.group}. (Tapez join;${parsedData.group})`));
                        break;
                    case 'server-kicked':
                        console.log(chalk.red(`Vous avez été expulsé du groupe ${parsedData.group} par ${parsedData.sender}.`));
                        break;
                    case 'server-banned':
                        console.log(chalk.red(`Vous avez été banni du groupe ${parsedData.group} par ${parsedData.sender}.`));
                        break;
                    case 'server-unbanned':
                        console.log(chalk.green(`${parsedData.sender} a levé votre bannissement du groupe ${parsedData.group}.`));
                        break;
                    case ACTIONS.SRV_ROLE_UPDATED:
                        console.log(chalk.yellow(`[Groupe ${parsedData.group}] ${parsedData.user} est maintenant ${parsedData.role} (modifié par ${parsedData.sender}).`));
                        break;
                    case ACTIONS.SRV_OWNERSHIP_TRANSFERRED: {
                        const mode = parsedData.automatic ? 'automatiquement (membre le plus ancien)' : `par ${parsedData.previousOwner}`;
                        console.log(chalk.yellow.bold(`[Groupe ${parsedData.group}] ${parsedData.newOwner} est le nouveau propriétaire (${mode}).`));
                        break;
                    }
                    case ACTIONS.SRV_GROUP_DELETED:
                        console.log(chalk.red(parsedData.msg));
                        break;
                    case 'server-states':
                        console.log(chalk.cyan(`\n--- État du groupe ${parsedData.group} ---`));
                        console.log(chalk.cyan(`Propriétaire : ${parsedData.owner}`));
                        if (parsedData.admins && parsedData.admins.length > 0) {
                            console.log(chalk.yellow(`Admins       : ${parsedData.admins.join(', ')}`));
                        }
                        console.log(chalk.cyan(`Membres      : ${parsedData.members.join(', ')}`));
                        if (parsedData.invited && parsedData.invited.length > 0) {
                            console.log(chalk.cyan(`Invités      : ${parsedData.invited.join(', ')}`));
                        }
                        if (parsedData.banned && parsedData.banned.length > 0) {
                            console.log(chalk.red(`Bannis       : ${parsedData.banned.join(', ')}`));
                        }
                        console.log(chalk.cyan('-------------------------------------\n'));
                        break;

                    default:
                        if (parsedData.msg) console.log(chalk.cyan(parsedData.msg));
                        break;
                }
            } catch (e) {
                debug('Erreur ou échec de déchiffrement : ' + e.message);
            }
        }
        boundary = buffer.indexOf('\n');
    }
    rl.prompt();
});

rl.on('line', (line) => {
    try {
        const payload = parseCommand(line, argv.name);
        if (payload) {
            sendPayload(payload);
            if (payload.action === ACTIONS.QUIT) {
                client.end();
                process.exit(0);
            }
        }
    } catch (err) {
        console.log(chalk.red(err.message));
    }
    rl.prompt();
});

client.on('close', () => {
    console.log(chalk.red.bold('\n[!] Connexion fermée par le serveur.'));
    process.exit(0);
});

client.on('error', (err) => {
    console.log(chalk.red.bold(`\n[!] Erreur réseau : ${err.message}`));
});