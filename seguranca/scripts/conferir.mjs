// CONFERÊNCIA PÓS-VIRADA — rode logo depois de publicar as regras seguras.
//   npm run conferir                 → só mostra o que encontrou
//   npm run conferir -- --corrigir   → apaga perfis estranhos e desativa contas fora do padrão
//
// Também grava o perfil no login (custom claims) das lojas criadas pelo painel do Admin,
// o que economiza leituras na cota gratuita. Rode de vez em quando, depois de criar lojas.
//
// Por quê: enquanto as regras antigas (abertas) estavam valendo, qualquer pessoa podia gravar no banco,
// inclusive um perfil users/{uid} com role "admin". Este script garante que só existem os perfis
// esperados: contas @fila.viaintima.app, com o perfil batendo com o e-mail.
import { init, arg, confirmar, LOGIN_DOMAIN, ROLES, storeEmail, roleEmail } from "./comum.mjs";

const corrigir = !!arg("corrigir");
const { db, auth } = init();

const storeIds = new Set((await db.collection("stores").get()).docs.map(d => d.id));
const contas = new Map();
let token;
do {
  const page = await auth.listUsers(1000, token);
  for (const u of page.users) contas.set(u.uid, u);
  token = page.pageToken;
} while (token);

const problemas = [];
// 1) cada perfil precisa ser de uma conta do domínio e bater com o e-mail
for (const d of (await db.collection("users").get()).docs) {
  const p = d.data(), u = contas.get(d.id);
  let esperado = null;
  if (p.role === "store" && storeIds.has(p.storeId)) esperado = storeEmail(p.storeId);
  if (ROLES.includes(p.role)) esperado = roleEmail(p.role);
  if (!u || !esperado || u.email !== esperado) {
    problemas.push({ tipo: "perfil", uid: d.id, detalhe: `role=${p.role} storeId=${p.storeId ?? "-"} conta=${u?.email ?? "(não existe)"}`, ref: d.ref });
    continue;
  }
  // perfil válido: confere se está também no login (custom claims), que poupa leituras do plano gratuito
  const c = u.customClaims || {};
  const claims = p.role === "store" ? { role: "store", storeId: p.storeId } : { role: p.role };
  if (c.role !== claims.role || (claims.storeId && c.storeId !== claims.storeId))
    problemas.push({ tipo: "claims", uid: d.id, detalhe: `${u.email}: gravar perfil no login (${JSON.stringify(claims)})`, claims });
}
// contas com perfil no login mas sem documento válido (não deveria acontecer)
for (const u of contas.values()) {
  if (u.customClaims?.role && !(await db.doc(`users/${u.uid}`).get()).exists)
    problemas.push({ tipo: "conta", uid: u.uid, detalhe: `${u.email} tem perfil no login sem users/{uid}` });
}
// 2) contas fora do domínio (cadastros que não foram feitos por nós)
for (const u of contas.values()) {
  if (!u.email?.endsWith("@" + LOGIN_DOMAIN) && !u.disabled)
    problemas.push({ tipo: "conta", uid: u.uid, detalhe: `${u.email ?? u.phoneNumber ?? "anônima"} criada em ${u.metadata.creationTime}` });
}

// 3) lista pública precisa ser cópia fiel de stores (nome e situação)
const lojas = new Map((await db.collection("stores").get()).docs.map(d => [d.id, d.data()]));
for (const d of (await db.collection("storesPublic").get()).docs) {
  const s = lojas.get(d.id), p = d.data();
  const keys = Object.keys(p).sort().join(",");
  if (!s || p.name !== s.name || p.active !== (s.active !== false) || keys !== "active,name")
    problemas.push({ tipo: "lista", uid: d.id, detalhe: s ? `difere de stores (${p.name})` : "loja não existe", ref: d.ref, loja: s });
}
for (const [id, s] of lojas) if (!(await db.doc(`storesPublic/${id}`).get()).exists)
  problemas.push({ tipo: "lista", uid: id, detalhe: "faltando na lista pública", ref: db.doc(`storesPublic/${id}`), loja: s });

if (!problemas.length) { console.log("✓ Tudo certo: só existem os perfis e contas esperados."); process.exit(0); }
console.log(`\n! ${problemas.length} itens fora do padrão:`);
for (const x of problemas) console.log(`  • [${x.tipo}] ${x.uid} — ${x.detalhe}`);
if (!corrigir) { console.log("\nRode com --corrigir para apagar os perfis e desativar as contas acima."); process.exit(0); }
if (!(await confirmar("Vai apagar esses perfis e desativar essas contas."))) process.exit(0);
for (const x of problemas) {
  if (x.tipo === "perfil") await x.ref.delete();
  else if (x.tipo === "claims") await auth.setCustomUserClaims(x.uid, x.claims);
  else if (x.tipo === "lista") x.loja ? await x.ref.set({ name: x.loja.name, active: x.loja.active !== false }) : await x.ref.delete();
  else await auth.updateUser(x.uid, { disabled: true });
}
console.log("✓ Corrigido.");
