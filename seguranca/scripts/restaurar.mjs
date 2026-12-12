// Restaura documentos a partir de um arquivo de backup (npm run backup ou backup diário do GitHub).
//   npm run restaurar -- --arquivo backups/backup-XXXX.json --caminho reservations            (simula)
//   npm run restaurar -- --arquivo backups/backup-XXXX.json --caminho reservations --gravar
// --caminho é o começo do caminho: "reservations", "history/ID_DA_LOJA", "sessions/ID" etc.
// Sobrescreve os documentos encontrados no backup; NÃO apaga documentos que não estão no backup.
// Faz um backup do estado atual antes de gravar.
//
// Backup do GitHub (.tgz.enc): abrir antes com
//   openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in firestore-AAAA-MM-DD.tgz.enc -out b.tgz && tar -xzf b.tgz
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { Timestamp, GeoPoint } from "firebase-admin/firestore";
import { init, backupAll, arg, confirmar } from "./comum.mjs";

const arquivo = arg("arquivo"), caminho = arg("caminho");
if (!arquivo || !caminho || caminho === true) { console.error("Use --arquivo <backup.json> --caminho <coleção ou caminho>"); process.exit(1); }
const { db } = init();

function fromJSON(v) {
  if (Array.isArray(v)) return v.map(fromJSON);
  if (v && typeof v === "object") {
    if (typeof v.__ts === "string" && Object.keys(v).length === 1) return Timestamp.fromDate(new Date(v.__ts));
    if (Array.isArray(v.__geo) && Object.keys(v).length === 1) return new GeoPoint(v.__geo[0], v.__geo[1]);
    if (typeof v.__ref === "string" && Object.keys(v).length === 1) return db.doc(v.__ref);
    return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, fromJSON(x)]));
  }
  return v;
}

const docs = JSON.parse(readFileSync(resolve(arquivo), "utf8")).docs;
const pref = caminho.replace(/\/+$/, "");
const alvo = Object.keys(docs).filter(p => p === pref || p.startsWith(pref + "/"));
console.log(`${alvo.length} documentos em "${pref}" no backup.`);
alvo.slice(0, 15).forEach(p => console.log("  • " + p));
if (alvo.length > 15) console.log(`  … e mais ${alvo.length - 15}`);
if (!arg("gravar")) { console.log("\nSimulação. Para gravar, repita com --gravar."); process.exit(0); }
if (!alvo.length || !(await confirmar("Esses documentos serão sobrescritos com a versão do backup."))) process.exit(0);

await backupAll(db, "antes-de-restaurar");
for (let i = 0; i < alvo.length; i += 400) {
  const b = db.batch();
  for (const p of alvo.slice(i, i + 400)) b.set(db.doc(p), fromJSON(docs[p]));
  await b.commit();
}
console.log(`✓ ${alvo.length} documentos restaurados.`);
