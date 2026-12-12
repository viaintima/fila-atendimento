// Backup completo do Firestore em um arquivo JSON local (seguranca/backups/).
//   npm run backup
// Pode rodar quantas vezes quiser; não altera nada no banco.
import { init, backupAll } from "./comum.mjs";
const { db } = init();
await backupAll(db, "backup");
