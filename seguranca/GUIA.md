# Login seguro — guia de virada e de volta

**O que muda:** o PIN deixa de ser conferido no navegador e passa a ser a senha de uma conta do Firebase Authentication. As regras do banco passam a exigir login e cada loja só enxerga os próprios dados. A tela de entrada é a mesma: escolher a loja e digitar o PIN. Depois do primeiro login, o tablet lembra a sessão.

**Como dá para voltar:** são três chaves independentes, e nenhuma apaga dados.

| Chave | Onde | Ligado (seguro) | Desligado (como hoje) |
|---|---|---|---|
| 1. Código | Vercel → variável `VITE_AUTH_MODE` | `firebase` | `legacy` ou variável ausente |
| 2. Regras do banco | Console do Firebase → Firestore → Regras | `regras/firestore.rules.seguro` | a cópia que você salva no passo 0 |
| 3. PINs de hoje | banco (`stores/*.pin`, `config/*`) | continuam lá, sem uso | o app antigo usa eles |

## Custo: zero (plano gratuito Spark)

Nada aqui exige o plano Blaze:

| Peça | Serviço | Grátis? |
|---|---|---|
| Login (e-mail/senha) | Firebase Authentication | Sim, no Spark |
| Regras por perfil | Firestore Security Rules | Sim. O perfil fica gravado no próprio login (*custom claims*), então as regras **não gastam leituras extras** da cota de 50 mil/dia |
| Migração, PINs e conferência | Scripts no seu computador (Admin SDK) | Sim |
| Backup diário | Robô do GitHub (Actions), com arquivo criptografado | Sim (2.000 min/mês grátis em repositório privado; o backup leva cerca de 1 min/dia) |
| Versão de teste (preview) | Vercel Hobby | Sim |

O que **não** está incluído, por exigir Blaze: backup nativo do Firestore, Cloud Functions e recuperação pontual (PITR). O backup pelo GitHub substitui o primeiro. Os outros dois não fazem falta neste plano.

O código novo entra **desligado**. Sem a variável, o app funciona exatamente como hoje. Por isso o merge na `main` é seguro a qualquer momento.

---

## Antes da virada (de dia, sem afetar as lojas)

**0. Salvar as regras de hoje.** Console do Firebase → Firestore Database → Regras → copiar tudo para `seguranca/regras/firestore.rules.publicado-hoje` e fazer commit. Esse arquivo é o botão de voltar das regras.

**1. Ligar o login por e-mail/senha.** Console → Authentication → Começar → Método de login → **E-mail/senha** → Ativar (deixe "link de e-mail" desligado).

**2. Preparar os scripts** (no seu computador, com Node 18 ou mais recente):
```
cd seguranca
npm install
```
Console → Configurações do projeto → Contas de serviço → **Gerar nova chave privada** → salvar como `seguranca/chave-servico.json`. O arquivo está no `.gitignore` e **nunca** pode ir para o GitHub.

**3. Backup e criação das contas:**
```
npm run backup
npm run migrar -- --simular      # lista as lojas, não grava nada
npm run migrar                   # pede para digitar SIM
```
A migração faz outro backup antes de gravar e cria as contas com **PINs novos de 6 dígitos**. Os PINs ficam em `seguranca/pins-novos-<data>.csv`. **O app atual não muda nada:** as lojas continuam usando os PINs de hoje.

**4. Testar numa versão de teste (preview).** Vercel → Settings → Environment Variables → adicionar `VITE_AUTH_MODE` = `firebase` marcando **só "Preview"**. Suba a branch `seguranca-login` no GitHub. A Vercel gera um link de preview com o login novo, e a produção continua igual. Teste com os PINs novos:
- [ ] Loja: entra, fila, atendimento, finalizar, reserva, pedido de logística, fechar o dia
- [ ] Recarregar a página com a loja logada: continua logada
- [ ] Sair → volta para a tela de login
- [ ] PIN errado: "PIN incorreto". Várias vezes seguidas: "Muitas tentativas"
- [ ] Supervisão, Logística e Admin: entram e veem os painéis
- [ ] Admin → Lojas: aparece "PIN protegido", "Nova loja" cria a loja e mostra o PIN uma vez

*(Neste momento as regras abertas ainda valem, então o teste confere o app, não as regras. As regras são testadas no passo 5.)*

**5. Ligar o backup diário gratuito.** GitHub → repositório → Settings → Secrets and variables → Actions → *New repository secret*:
- `FIREBASE_CHAVE_SERVICO`: colar o conteúdo inteiro do `chave-servico.json`
- `BACKUP_SENHA`: uma senha forte. Guarde num cofre de senhas, porque **sem ela o backup não abre**.

Depois, em Actions → **Backup Firestore** → *Run workflow*, para testar. Todo dia às 03:17 o robô gera um arquivo **criptografado** e o guarda por 14 dias (Actions → execução → *Artifacts*). Como o backup tem telefone de cliente, ele só sai do robô criptografado, mesmo que o repositório seja público. Ainda assim, recomendamos deixar o repositório **privado**.

**6. Testar as regras (recomendado).** Precisa de Java instalado:
```
npm install --include=dev
npm run testar-regras
```
O teste roda no emulador local, sem tocar no banco real: confere que sem login nada abre, que a loja A não vê a loja B, que a loja não lê a base de clientes etc.

## Virada (fora do horário das lojas, cerca de 15 min)

**7. Ligar o código.** Merge da `seguranca-login` na `main` (se ainda não foi feito). Em Vercel → Environment Variables, coloque `VITE_AUTH_MODE` = `firebase` também em **Production** → Deployments → **Redeploy**.

**8. Ligar as regras.** Console → Firestore → Regras → colar `regras/firestore.rules.seguro` → **Publicar**.
*A ordem importa: primeiro o código (o app novo funciona com as regras abertas), depois as regras.*

**9. Conferir:**
```
npm run conferir                  # mostra se há perfis ou contas fora do padrão
npm run conferir -- --corrigir    # se apontar algo
```

**10. Testar uma loja e cada perfil** em produção e entregar os PINs novos às gerentes (pessoalmente ou por mensagem individual, nunca no grupo). Em cada tablet, recarregar a página e entrar uma vez com o PIN novo.

## Se der problema: voltar (cerca de 5 min)

A ordem é inversa à da virada: **primeiro as regras, depois o código.**

1. Console → Firestore → Regras → colar `regras/firestore.rules.publicado-hoje` → **Publicar**.
   *(Se esse arquivo não existir, use `regras/firestore.rules.aberto-emergencia`, que libera o banco como o app antigo precisa.)*
2. Vercel → Deployments → no último deploy anterior à virada → **⋯ → Instant Rollback** (ou `VITE_AUTH_MODE` = `legacy` em Production → Redeploy).
3. Recarregar os tablets. **As lojas entram com os PINs de antes**, que nunca saíram do banco.
4. Conferir: `npm run voltar` (só verifica, não altera nada).

Atendimentos, reservas e histórico feitos durante o período no login novo **continuam valendo**, porque o banco é o mesmo.

## Depois de 1 a 2 semanas estável

```
npm run limpar-pins
```
Apaga os PINs antigos do banco (faz backup antes). A partir daí, para voltar é preciso restaurar os PINs: `npm run voltar -- --pins-antigos backups/antes-da-migracao-<data>.json`.

## No dia a dia

- **Trocar o PIN de uma loja:** `npm run trocar-pin -- --loja <id>` (ou `--perfil supervisao`). Gera um PIN novo e desconecta os aparelhos logados.
- **Loja nova:** Admin → Lojas → Nova loja (botão "Gerar" cria o PIN). Depois, quando puder, rode `npm run conferir -- --corrigir`: ele grava o perfil da loja no login, e as regras deixam de gastar leitura extra com ela. (Sem isso, a loja funciona normalmente; só consome um pouco mais da cota.)
- **Restaurar dados:** `npm run restaurar -- --arquivo backups/<arquivo>.json --caminho reservations` mostra o que seria restaurado. Acrescente `--gravar` para gravar. Para um backup do GitHub, baixe o *artifact* e abra antes com:
  `openssl enc -d -aes-256-cbc -pbkdf2 -iter 200000 -in firestore-AAAA-MM-DD.tgz.enc -out b.tgz && tar -xzf b.tgz`
- **Backup manual:** `npm run backup` (arquivo em `seguranca/backups/`). O diário roda sozinho no GitHub.
- **Arquivos sensíveis** (`chave-servico.json`, `pins-novos-*.csv`, `backups/`): ficam só no seu computador. Apague o CSV depois de entregar os PINs.
