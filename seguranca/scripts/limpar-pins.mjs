// ÚLTIMO PASSO — só depois de 1 a 2 semanas com o login seguro funcionando sem problema.
// Apaga os PINs que ficaram no banco para compatibilidade (stores/*.pin e config/admin|supervisao|logistica).
// Depois disso, voltar ao app antigo exige `npm run voltar -- --pins-antigos <backup>`.
import { FieldValue } from "firebase-admin/firestore";
import { init, backupAll, confirmar, ROLES } from "./comum.mjs";

const { db } = init();
if (!(await confirmar("Vai apagar os PINs guardados no banco (o login seguro não usa mais)."))) { console.log("Cancelado."); process.exit(0); }
await backupAll(db, "antes-de-limpar-pins");
const stores = await db.collection("stores").get();
for (const d of stores.docs) if (d.data().pin !== undefined) await d.ref.update({ pin: FieldValue.delete() });
for (const r of ROLES) await db.doc(`config/${r}`).delete();
console.log(`✓ PINs removidos de ${stores.size} lojas e de ${ROLES.length} perfis.`);
