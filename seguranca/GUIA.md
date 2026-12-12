# Login seguro — guia de virada e de volta

**O que muda:** o PIN deixa de ser conferido no navegador e passa a ser a senha de uma conta do Firebase Authentication. As regras do banco passam a exigir login e cada loja só enxerga os próprios dados. A tela de entrada é a mesma: escolher a loja e digitar o PIN. Depois do primeiro login, o tablet lembra a sessão.

**Como dá para voltar:** são três chaves independentes, e nenhuma apaga dados.

| Chave | Onde | Ligado (seguro) | Desligado (como hoje) |
|---|---|---|---|
| 1. Código | Vercel → variável `VITE_AUTH_MODE` | `firebase` | `legacy` ou variável ausente |
| 2. Regras do banco | Console do Firebase → Firestore → Regras | `regras/firestore.rules.seguro` | a cópia que você salva no passo 0 |
| 3. PINs de hoje | banco (`stores/*.pin`, `config/*`) | continuam lá, sem uso | o app antigo usa eles |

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

**5. Testar as regras (recomendado).** Precisa de Java instalado:
```
npm install --include=dev
npm run testar-regras
```
O teste roda no emulador local, sem tocar no banco real: confere que sem login nada abre, que a loja A não vê a loja B, que a loja não lê a base de clientes etc.

## Virada (fora do horário das lojas, cerca de 15 min)

**6. Ligar o código.** Merge da `seguranca-login` na `main` (se ainda não foi feito). Em Vercel → Environment Variables, coloque `VITE_AUTH_MODE` = `firebase` também em **Production** → Deployments → **Redeploy**.

**7. Ligar as regras.** Console → Firestore → Regras → colar `regras/firestore.rules.seguro` → **Publicar**.
*A ordem importa: primeiro o código (o app novo funciona com as regras abertas), depois as regras.*

**8. Conferir:**
```
npm run conferir                  # mostra se há perfis ou contas fora do padrão
npm run conferir -- --corrigir    # se apontar algo
```

**9. Testar uma loja e cada perfil** em produção e entregar os PINs novos às gerentes (pessoalmente ou por mensagem individual, nunca no grupo). Em cada tablet, recarregar a página e entrar uma vez com o PIN novo.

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
- **Loja nova:** Admin → Lojas → Nova loja (botão "Gerar" cria o PIN).
- **Backup manual:** `npm run backup` (arquivo em `seguranca/backups/`).
- **Arquivos sensíveis** (`chave-servico.json`, `pins-novos-*.csv`, `backups/`): ficam só no seu computador. Apague o CSV depois de entregar os PINs.
