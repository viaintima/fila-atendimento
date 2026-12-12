// Testes das regras seguras no emulador local (não toca no banco de verdade).
//   cd seguranca && npm install && npm run testar-regras
// Precisa de Java instalado (o emulador do Firestore roda em Java).
import { test, before, after, beforeEach } from "node:test";
import { readFileSync } from "node:fs";
import { initializeTestEnvironment, assertFails, assertSucceeds } from "@firebase/rules-unit-testing";
import { doc, getDoc, setDoc, getDocs, collection, query, where } from "firebase/firestore";

let env;
before(async () => {
  env = await initializeTestEnvironment({
    projectId: "demo-fila",
    firestore: { rules: readFileSync(new URL("../regras/firestore.rules.seguro", import.meta.url), "utf8"), host: "127.0.0.1", port: 8085 },
  });
});
after(async () => { await env.cleanup(); });
beforeEach(async () => {
  await env.clearFirestore();
  await env.withSecurityRulesDisabled(async c => {
    const db = c.firestore();
    await setDoc(doc(db, "users/uA"), { role: "store", storeId: "A" });
    await setDoc(doc(db, "users/uB"), { role: "store", storeId: "B" });
    await setDoc(doc(db, "users/uAdm"), { role: "admin" });
    await setDoc(doc(db, "users/uSup"), { role: "supervisao" });
    await setDoc(doc(db, "users/uLog"), { role: "logistica" });
    await setDoc(doc(db, "stores/A"), { name: "Centro", pin: "123456", roster: [] });
    await setDoc(doc(db, "stores/B"), { name: "Itaipu", pin: "654321", roster: [] });
    await setDoc(doc(db, "storesPublic/A"), { name: "Centro", active: true });
    await setDoc(doc(db, "config/admin"), { pin: "999999" });
    await setDoc(doc(db, "config/integracoes"), { WEBHOOK_TOKEN: "x" });
    await setDoc(doc(db, "sessions/A"), { queue: [] });
    await setDoc(doc(db, "sessions/B"), { queue: [] });
    await setDoc(doc(db, "reservations/rA"), { storeId: "A", customerPhone: "21999999999" });
    await setDoc(doc(db, "reservations/rB"), { storeId: "B", customerPhone: "21888888888" });
    await setDoc(doc(db, "customers/21999999999"), { name: "Ana" });
    await setDoc(doc(db, "logistics/lA"), { storeId: "A", status: "PENDENTE" });
  });
});
const anon = () => env.unauthenticatedContext().firestore();
const as = uid => env.authenticatedContext(uid).firestore();

test("sem login: só a lista pública de lojas", async () => {
  await assertSucceeds(getDoc(doc(anon(), "storesPublic/A")));
  await assertFails(getDoc(doc(anon(), "stores/A")));
  await assertFails(getDoc(doc(anon(), "config/admin")));
  await assertFails(getDoc(doc(anon(), "config/integracoes")));
  await assertFails(getDoc(doc(anon(), "sessions/A")));
  await assertFails(getDoc(doc(anon(), "customers/21999999999")));
  await assertFails(setDoc(doc(anon(), "sessions/A"), { x: 1 }));
});

test("loja A: só os próprios dados", async () => {
  const db = as("uA");
  await assertSucceeds(getDoc(doc(db, "stores/A")));
  await assertFails(getDoc(doc(db, "stores/B")));
  await assertSucceeds(setDoc(doc(db, "sessions/A"), { queue: [1] }));
  await assertFails(setDoc(doc(db, "sessions/B"), { queue: [1] }));
  await assertSucceeds(setDoc(doc(db, "history/A/days/2026-12-12"), { closedAt: 1 }));
  await assertFails(setDoc(doc(db, "history/B/days/2026-12-12"), { closedAt: 1 }));
  await assertSucceeds(getDocs(query(collection(db, "reservations"), where("storeId", "==", "A"))));
  await assertFails(getDocs(collection(db, "reservations")));            // não lê a rede toda
  await assertFails(getDoc(doc(db, "reservations/rB")));
  await assertSucceeds(setDoc(doc(db, "reservations/novaA"), { storeId: "A" }));
  await assertFails(setDoc(doc(db, "reservations/novaB"), { storeId: "B" }));
  await assertSucceeds(setDoc(doc(db, "reservations/rA"), { status: "X" }, { merge: true }));
  await assertFails(setDoc(doc(db, "reservations/rA"), { storeId: "B" }, { merge: true })); // não muda de loja
  await assertSucceeds(setDoc(doc(db, "customers/21777777777"), { name: "Bia" }, { merge: true }));
  await assertFails(getDoc(doc(db, "customers/21999999999")));           // não lê a base de clientes
  await assertSucceeds(getDoc(doc(db, "config/integracoes")));
  await assertFails(setDoc(doc(db, "config/integracoes"), { WEBHOOK_TOKEN: "y" }));
  await assertFails(getDoc(doc(db, "config/admin")));
  await assertFails(setDoc(doc(db, "users/uA"), { role: "admin" }));     // não se promove
  await assertFails(setDoc(doc(db, "storesPublic/A"), { name: "X" }));
});

test("supervisão: lê tudo, não apaga reservas nem mexe em perfis", async () => {
  const db = as("uSup");
  await assertSucceeds(getDoc(doc(db, "sessions/B")));
  await assertSucceeds(getDocs(collection(db, "reservations")));
  await assertSucceeds(getDoc(doc(db, "customers/21999999999")));
  await assertSucceeds(setDoc(doc(db, "demands/A"), { items: [] }));
  await assertSucceeds(setDoc(doc(db, "config/tarefasFixas"), { t: [] }));
  await assertFails(setDoc(doc(db, "stores/A"), { name: "X" }, { merge: true }));
  await assertFails(setDoc(doc(db, "users/uSup"), { role: "admin" }));
});

test("logística: pedidos e lojas, sem sessões nem clientes", async () => {
  const db = as("uLog");
  await assertSucceeds(getDocs(collection(db, "logistics")));
  await assertSucceeds(setDoc(doc(db, "logistics/lA"), { status: "DISTRIBUIDO" }, { merge: true }));
  await assertSucceeds(getDocs(collection(db, "stores")));
  await assertFails(getDoc(doc(db, "sessions/A")));
  await assertFails(getDoc(doc(db, "customers/21999999999")));
});

test("admin: gerencia lojas e cria perfil de loja", async () => {
  const db = as("uAdm");
  await assertSucceeds(setDoc(doc(db, "stores/C"), { name: "Nova" }));
  await assertSucceeds(setDoc(doc(db, "storesPublic/C"), { name: "Nova", active: true }));
  await assertSucceeds(setDoc(doc(db, "users/uC"), { role: "store", storeId: "C" }));
  await assertFails(setDoc(doc(db, "users/uX"), { role: "admin" }));     // admin novo só pelo script
  await assertSucceeds(setDoc(doc(db, "config/integracoes"), { WEBHOOK_TOKEN: "z" }));
});

test("conta sem perfil não acessa nada", async () => {
  const db = as("desconhecido");
  await assertFails(getDoc(doc(db, "stores/A")));
  await assertFails(getDoc(doc(db, "sessions/A")));
});

// Perfil gravado no próprio login (custom claims): o jeito econômico para o plano gratuito.
const asClaims = (uid, claims) => env.authenticatedContext(uid, claims).firestore();

test("perfil no login (claims): loja A sem documento users", async () => {
  const db = asClaims("cA", { role: "store", storeId: "A" });
  await assertSucceeds(getDoc(doc(db, "sessions/A")));
  await assertFails(getDoc(doc(db, "sessions/B")));
  await assertSucceeds(getDocs(query(collection(db, "reservations"), where("storeId", "==", "A"))));
  await assertFails(getDoc(doc(db, "reservations/rB")));
  await assertFails(getDoc(doc(db, "customers/21999999999")));
});

test("perfil no login (claims): supervisão e admin", async () => {
  await assertSucceeds(getDoc(doc(asClaims("cS", { role: "supervisao" }), "sessions/B")));
  await assertSucceeds(setDoc(doc(asClaims("cAdm", { role: "admin" }), "storesPublic/Z"), { name: "Z", active: true }));
  await assertFails(setDoc(doc(asClaims("cS2", { role: "supervisao" }), "storesPublic/Z"), { name: "Z", active: true }));
});

test("claims mandam: documento users forjado não promove uma loja", async () => {
  await env.withSecurityRulesDisabled(async c => { await setDoc(doc(c.firestore(), "users/cA2"), { role: "admin" }); });
  const db = asClaims("cA2", { role: "store", storeId: "A" });
  await assertFails(setDoc(doc(db, "stores/A"), { name: "X" }, { merge: true }));
  await assertFails(getDoc(doc(db, "sessions/B")));
});
