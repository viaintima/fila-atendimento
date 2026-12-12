// Troca o PIN de uma loja ou de um perfil.
//   npm run trocar-pin -- --loja <storeId>        [--pin 123456]
//   npm run trocar-pin -- --perfil supervisao     [--pin 123456]
// Sem --pin, gera um PIN aleatório de 6 dígitos. Troca só o PIN do login novo;
// o PIN antigo (usado se voltar ao app antigo) não muda.
import { init, arg, genPin, storeEmail, roleEmail, ROLES, MIN_PIN } from "./comum.mjs";

const loja = arg("loja"), perfil = arg("perfil");
let pin = arg("pin") || genPin();
if (!loja && !ROLES.includes(perfil)) { console.error(`Use --loja <id> ou --perfil ${ROLES.join("|")}`); process.exit(1); }
if (!/^\d+$/.test(pin) || pin.length < MIN_PIN) { console.error(`O PIN precisa ter ${MIN_PIN} números ou mais.`); process.exit(1); }

const { auth } = init();
const email = loja ? storeEmail(loja) : roleEmail(perfil);
const u = await auth.getUserByEmail(email);
await auth.updateUser(u.uid, { password: pin });
await auth.revokeRefreshTokens(u.uid); // desconecta os aparelhos que estavam logados
console.log(`✓ PIN trocado para ${email}: ${pin}\n  Os aparelhos logados com essa conta vão pedir o PIN de novo.`);
