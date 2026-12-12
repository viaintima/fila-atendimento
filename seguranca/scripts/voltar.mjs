// BOTÃO DE VOLTAR — parte de dados.
// (A parte do app é na Vercel: VITE_AUTH_MODE=legacy ou "Instant Rollback". As regras, no Console. Ver GUIA.)
//
//   npm run voltar
//       Não mexe em nada: só confere se os PINs de antes ainda estão no banco (o app antigo usa eles).
//
//   npm run voltar -- --pins-antigos backups/antes-da-migracao-XXXX.json
//       Recoloca os PINs exatamente como eram antes da migração, a partir do backup.
//       Só é necessário se o `limpar-pins` já tiver rodado.
//
//   ... --desativar-contas   (opcional) desativa as contas de login criadas na migração.
//
// Não apaga atendimentos, histórico, reservas nem nada do dia a dia: só os campos de acesso.
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { init, backupAll, arg, confirmar, ROLES, LOGIN_DOMAIN } from "./comum.mjs";

const { db, auth } = init();
const backupPath = arg("pins-antigos");

if (!backupPath) {
  const stores = (await db.collection("stores").get()).docs;
  let ok = true;
  for (const d of stores) { if (!d.data().pin) { ok = false; console.log(`✗ Loja ${d.data().name} sem PIN`); } }
  for (const r of ROLES) { const c = await db.doc(`config/${r}`).get(); if (!c.exists || !c.data().pin) { ok = false; console.log(`✗ config/${r} sem PIN`); } }
  console.log(ok
    ? "\n✓ Os PINs de antes estão no banco: o app antigo volta a funcionar com eles, como hoje."
    : "\n! Faltam PINs (provavelmente já rodou limpar-pins). Rode de novo com --pins-antigos <arquivo de backup>.");
  process.exit(0);
}

const bk = JSON.parse(readFileSync(resolve(backupPath), "utf8")).docs;
const alvo = [];
for (const [path, data] of Object.entries(bk)) {
  if (/^stores\/[^/]+$/.test(path) && data.pin !== undefined) alvo.push([path, data.pin]);
  if (/^config\/(admin|supervisao|logistica)$/.test(path) && data.pin !== undefined) alvo.push([path, data.pin]);
}
console.log(`\nVai restaurar ${alvo.length} PINs do backup:`);
for (const [p] of alvo) console.log("  • " + p);
if (!(await confirmar("Os PINs atuais serão substituídos pelos de antes da migração."))) { console.log("Cancelado."); process.exit(0); }

await backupAll(db, "antes-de-voltar");
for (const [path, pin] of alvo) await db.doc(path).set({ pin }, { merge: true });
console.log("✓ PINs antigos restaurados.");

if (arg("desativar-contas")) {
  let n = 0, token;
  do {
    const page = await auth.listUsers(1000, token);
    for (const u of page.users) if (u.email?.endsWith("@" + LOGIN_DOMAIN)) { await auth.updateUser(u.uid, { disabled: true }); n++; }
    token = page.pageToken;
  } while (token);
  console.log(`✓ ${n} contas de login desativadas (podem ser reativadas rodando a migração de novo).`);
}
console.log("\nAgora: publique as regras antigas no Console e coloque VITE_AUTH_MODE=legacy na Vercel (ver GUIA).");
