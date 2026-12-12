import { initializeApp, deleteApp } from "firebase/app";
import { getFirestore } from "firebase/firestore";
import {
  getAuth, setPersistence, browserLocalPersistence,
  createUserWithEmailAndPassword, signOut,
} from "firebase/auth";

const firebaseConfig = {
  apiKey:            import.meta.env.VITE_FIREBASE_API_KEY,
  authDomain:        import.meta.env.VITE_FIREBASE_AUTH_DOMAIN,
  projectId:         import.meta.env.VITE_FIREBASE_PROJECT_ID,
  storageBucket:     import.meta.env.VITE_FIREBASE_STORAGE_BUCKET,
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID,
  appId:             import.meta.env.VITE_FIREBASE_APP_ID,
};

const app = initializeApp(firebaseConfig);
export const db   = getFirestore(app);
export const auth = getAuth(app);

// ──────────────────────────────────────────
// CHAVE DE SEGURANÇA (botão de voltar)
// VITE_AUTH_MODE=firebase → login pelo Firebase Authentication (novo, seguro)
// VITE_AUTH_MODE=legacy   → login antigo, PIN conferido no navegador (como era antes)
// Sem a variável, o app usa "legacy": nada muda até alguém ligar de propósito.
// ──────────────────────────────────────────
export const AUTH_MODE = (import.meta.env.VITE_AUTH_MODE || "legacy").toLowerCase() === "firebase" ? "firebase" : "legacy";
export const SECURE = AUTH_MODE === "firebase";

if (SECURE) setPersistence(auth, browserLocalPersistence).catch(() => {});

// Contas de acesso. O domínio é interno: o Firebase não envia e-mail para ele.
export const LOGIN_DOMAIN = "fila.viaintima.app";
export const storeEmail = storeId => `loja-${String(storeId).toLowerCase()}@${LOGIN_DOMAIN}`;
export const roleEmail  = role    => `${role}@${LOGIN_DOMAIN}`;   // admin | supervisao | logistica
export const MIN_PIN = 6;

// Cria a conta de uma loja sem derrubar a sessão do admin (usa uma 2ª instância).
export async function createStoreAccount(storeId, pin) {
  const tmp = initializeApp(firebaseConfig, "criar-loja-" + Date.now());
  try {
    const tmpAuth = getAuth(tmp);
    const cred = await createUserWithEmailAndPassword(tmpAuth, storeEmail(storeId), pin);
    await signOut(tmpAuth);
    return cred.user.uid;
  } finally {
    await deleteApp(tmp).catch(() => {});
  }
}

// Gera PIN numérico aleatório (padrão 6 dígitos).
export function genPin(len = MIN_PIN) {
  const a = new Uint32Array(len);
  crypto.getRandomValues(a);
  return Array.from(a, n => String(n % 10)).join("");
}
