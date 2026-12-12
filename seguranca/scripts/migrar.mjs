// MIGRAÇÃO PARA O LOGIN SEGURO — só acrescenta, não apaga nada.
//
//   npm run migrar                  → gera PINs novos de 6 dígitos para tudo
//   npm run migrar -- --simular     → mostra o que faria, sem gravar nada
//
// O que faz, nesta ordem:
//  1. Backup completo do banco em seguranca/backups/ (inclui os PINs de hoje, para poder voltar).
//  2. Para cada loja: cria/atualiza a conta loja-<id>@fila.viaintima.app com o PIN novo,
//     grava o perfil no próprio login (custom claims) e em users/{uid} = {role:"store", storeId},
//     e storesPublic/{id} = {name, active}. Tudo gratuito (plano Spark).
//  3. Contas compartilhadas admin@, supervisao@, logistica@ com PIN novo e users/{uid}.
//  4. NÃO mexe nos PINs de hoje (stores/{id}.pin e config/{perfil}). O app antigo continua
//     funcionando igual, com os PINs de sempre, enquanto o login novo não for ligado.
//     É isso que permite testar antes e voltar depois. (Eles só saem com `npm run limpar-pins`.)
//  5. Salva a lista de PINs novos em seguranca/pins-novos-<data>.csv para entregar às lojas.
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { init, backupAll, genPin, upsertUser, storeEmail, roleEmail, ROLES, ROOT, stamp, arg, confirmar } from "./comum.mjs";

const simular = !!arg("simular");
const { db, auth } = init();

const stores = (await db.collection("stores").get()).docs.map(d => ({ id: d.id, ...d.data() }));
console.log(`\nLojas encontradas: ${stores.length}`);
for (const s of stores) console.log(`  • ${s.name} (${s.id})${s.active === false ? " — pausada" : ""}`);
console.log(`Perfis: ${ROLES.join(", ")}\n`);

if (simular) { console.log("Simulação: nada foi gravado."); process.exit(0); }
if (!(await confirmar("Vai criar as contas do login novo com PINs novos (os PINs de hoje continuam valendo no app atual)."))) { console.log("Cancelado."); process.exit(0); }

await backupAll(db, "antes-da-migracao");

const linhas = [["tipo", "nome", "id", "login", "pin_novo"]];

for (const s of stores) {
  const pin = genPin();
  const uid = await upsertUser(auth, storeEmail(s.id), pin, `Loja ${s.name}`);
  await auth.setCustomUserClaims(uid, { role: "store", storeId: s.id });  // perfil no login: 0 leituras extras
  await db.doc(`users/${uid}`).set({ role: "store", storeId: s.id, email: storeEmail(s.id), migradoEm: new Date().toISOString() });
  await db.doc(`storesPublic/${s.id}`).set({ name: s.name, active: s.active !== false });
  linhas.push(["loja", s.name, s.id, storeEmail(s.id), pin]);
  console.log(`✓ Loja ${s.name}`);
}

for (const role of ROLES) {
  const pin = genPin();
  const uid = await upsertUser(auth, roleEmail(role), pin, role);
  await auth.setCustomUserClaims(uid, { role });
  await db.doc(`users/${uid}`).set({ role, email: roleEmail(role), migradoEm: new Date().toISOString() });
  linhas.push(["perfil", role, "", roleEmail(role), pin]);
  console.log(`✓ Perfil ${role}`);
}

const file = join(ROOT, `pins-novos-${stamp()}.csv`);
writeFileSync(file, linhas.map(l => l.map(x => `"${String(x).replace(/"/g, '""')}"`).join(",")).join("\n"));
console.log(`\n✓ Migração concluída. PINs novos em: ${file}`);
console.log("  Guarde este arquivo em lugar seguro e apague depois de entregar os PINs.");
console.log("  O app atual não mudou nada. Próximo passo: testar na versão de teste da Vercel (ver GUIA).");
