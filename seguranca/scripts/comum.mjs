// Funções compartilhadas pelos scripts. Rodam no computador do admin, com a chave de serviço
// do Firebase (Console → Configurações do projeto → Contas de serviço → Gerar nova chave privada).
// Salve o arquivo como seguranca/chave-servico.json (já está no .gitignore — NUNCA suba para o GitHub).
import { initializeApp, cert } from "firebase-admin/app";
import { getFirestore, Timestamp, GeoPoint, DocumentReference } from "firebase-admin/firestore";
import { getAuth } from "firebase-admin/auth";
import { readFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { randomInt } from "node:crypto";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const LOGIN_DOMAIN = "fila.viaintima.app";
export const ROLES = ["admin", "supervisao", "logistica"];
export const storeEmail = id => `loja-${String(id).toLowerCase()}@${LOGIN_DOMAIN}`;
export const roleEmail = r => `${r}@${LOGIN_DOMAIN}`;
export const MIN_PIN = 6;

export function arg(name, def = null) {
  const i = process.argv.indexOf(`--${name}`);
  if (i === -1) return def;
  const v = process.argv[i + 1];
  return v && !v.startsWith("--") ? v : true;
}

export function init() {
  const keyPath = arg("chave", process.env.GOOGLE_APPLICATION_CREDENTIALS || join(ROOT, "chave-servico.json"));
  if (!existsSync(keyPath)) {
    console.error(`\n✗ Chave de serviço não encontrada em: ${keyPath}\n  Console do Firebase → Configurações do projeto → Contas de serviço → Gerar nova chave privada\n  Salve como seguranca/chave-servico.json ou passe --chave caminho/do/arquivo.json\n`);
    process.exit(1);
  }
  const key = JSON.parse(readFileSync(keyPath, "utf8"));
  initializeApp({ credential: cert(key), projectId: key.project_id });
  console.log(`→ Projeto: ${key.project_id}`);
  return { db: getFirestore(), auth: getAuth(), projectId: key.project_id };
}

export const stamp = () => new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19);

export function genPin(len = MIN_PIN) {
  let s = "";
  for (let i = 0; i < len; i++) s += randomInt(0, 10);
  return s;
}

// Converte valores do Firestore para JSON (e marca o tipo para poder restaurar).
function toJSON(v) {
  if (v instanceof Timestamp) return { __ts: v.toDate().toISOString() };
  if (v instanceof GeoPoint) return { __geo: [v.latitude, v.longitude] };
  if (v instanceof DocumentReference) return { __ref: v.path };
  if (Array.isArray(v)) return v.map(toJSON);
  if (v && typeof v === "object") return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, toJSON(x)]));
  return v;
}

async function dumpCollection(col, out) {
  const snap = await col.get();
  for (const d of snap.docs) {
    out[d.ref.path] = toJSON(d.data());
    for (const sub of await d.ref.listCollections()) await dumpCollection(sub, out);
  }
  // documentos "fantasmas" (só têm subcoleções, ex.: history/{loja})
  for (const ref of await col.listDocuments()) {
    if (out[ref.path] === undefined) for (const sub of await ref.listCollections()) await dumpCollection(sub, out);
  }
}

// Backup completo do banco em um arquivo JSON local. Retorna o caminho.
export async function backupAll(db, label = "backup") {
  const out = {};
  const cols = await db.listCollections();
  for (const c of cols) await dumpCollection(c, out);
  const dir = join(ROOT, "backups");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, `${label}-${stamp()}.json`);
  writeFileSync(file, JSON.stringify({ criadoEm: new Date().toISOString(), docs: out }, null, 1));
  console.log(`✓ Backup: ${Object.keys(out).length} documentos em ${cols.length} coleções → ${file}`);
  return file;
}

// Cria a conta, ou só troca a senha se já existir. Retorna o uid.
export async function upsertUser(auth, email, password, displayName) {
  try {
    const u = await auth.getUserByEmail(email);
    await auth.updateUser(u.uid, { password, displayName, disabled: false });
    return u.uid;
  } catch (e) {
    if (e.code !== "auth/user-not-found") throw e;
    const u = await auth.createUser({ email, password, displayName, emailVerified: true });
    return u.uid;
  }
}

export async function confirmar(pergunta) {
  if (arg("sim")) return true;
  const rl = (await import("node:readline/promises")).createInterface({ input: process.stdin, output: process.stdout });
  const r = (await rl.question(`${pergunta} Digite SIM para continuar: `)).trim();
  rl.close();
  return r === "SIM";
}
