# MonDex

Uma Dex de brinquedo para crianças. Funciona assim:
1. A criança aponta a câmera do celular e tira uma foto.
2. A IA (Claude) diz qual criatura aparece na foto.
3. O app mostra a ficha dela, com arte oficial, tipos, força, altura e peso.

As fichas vêm de um catálogo público e aberto. A foto da criança fica lado a lado com a arte oficial, e tudo vai para um histórico ("Minha Dex").

```
celular (app instalado) ──▶ Vercel: site (public/) + função /api (api/index.js) ──▶ Claude
                                         │
                                         ▼
                              Supabase Postgres (schema "mondex"):
                              contas, sessões, capturas, fotos, limite diário
```

## 1. Publicar (Vercel + Supabase, planos grátis)

1. **Supabase:** crie um projeto (região São Paulo). Em *Connect → Transaction pooler*, copie a connection string (porta 6543) e troque `[YOUR-PASSWORD]` pela senha do banco. Não precisa rodar SQL: o app cria as tabelas sozinho no primeiro acesso.
2. **Vercel:** *Add New → Project*, importe este repositório do GitHub (sem framework, sem build).
3. Em *Settings → Environment Variables*, crie:
   - `DATABASE_URL`: a connection string do passo 1;
   - `ANTHROPIC_API_KEY`: a chave do Claude (console.anthropic.com → API Keys);
   - opcionais: `DAILY_SCAN_LIMIT`, `DAILY_SCAN_LIMIT_TOTAL`, `ALLOW_SIGNUP`.
4. Faça *Redeploy*. Daí em diante, cada `git push` na `main` publica sozinho.
5. No celular, abra `https://<seu-projeto>.vercel.app`, crie a conta e adicione à tela inicial:
   - **Android:** Chrome → ⋮ → **Instalar app**.
   - **iPhone:** Safari → Compartilhar → **Adicionar à Tela de Início**.

Depois de criar as contas da família, coloque `ALLOW_SIGNUP=0` e faça *Redeploy* para fechar o cadastro.

> O plano grátis do Supabase pausa o projeto depois de uma semana sem uso. Para reativar, é só abrir o painel e clicar em *Restore*.

## 2. Rodar localmente (desenvolvimento)

Precisa do Node.js 22+ e de um Postgres (local ou o próprio Supabase).

```bash
npm install
cp .env.example .env     # ajuste DATABASE_URL
npm run mock             # sem IA
npm run dev              # com IA (ANTHROPIC_API_KEY no .env ou `ant auth login`)
```

## 3. Configuração (variáveis de ambiente)

| Variável | Padrão | Para quê |
|---|---|---|
| `DAILY_SCAN_LIMIT` | 30 | fotos analisadas pela IA por usuário por dia (0 = sem limite) |
| `DAILY_SCAN_LIMIT_TOTAL` | 300 | teto do servidor inteiro por dia, somando todos os usuários |
| `DAY_TZ` | America/Sao_Paulo | quando o "dia" vira para o limite |
| `ALLOW_SIGNUP` | 1 | `0` fecha o cadastro depois de criar as contas da família |
| `DATABASE_URL` | — | Postgres (pooler do Supabase na Vercel) |
| `IDENTIFIER` | claude | `mock` para testar sem IA |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | claude-opus-5-5 / low | modelo e esforço; `medium` erra menos, mas é mais lento |

### Como funciona o limite diário

- Cada análise feita pela IA conta 1. Apagar a captura não devolve a vaga.
- Se a IA nem chegou a processar a foto (sem internet, sem credencial), a vaga não é gasta.
- Quando o limite acaba, a foto continua guardada no celular e pode ser enviada no dia seguinte pela "Minha Dex".
- O topo do app mostra `FOTOS HOJE 3/30`.

## 4. Segurança e privacidade

- **Senhas:** guardadas com scrypt e sal.
- **Sessão:** fica num cookie HttpOnly de 30 dias. No banco fica só o hash do token.
- **Login:** limite de tentativas erradas.
- **Fotos:** cada usuário vê só as próprias.
- **Chave da IA e senha do banco:** ficam só nas variáveis de ambiente da Vercel (ou no `.env` local, que está no `.gitignore`), nunca no celular.
- **Banco:** as tabelas ficam no schema `mondex`, que a API pública do Supabase não expõe, e têm RLS ligado sem políticas. Só a função da Vercel, com a connection string, acessa os dados.
- **Envio para a IA:** cada foto é enviada à Anthropic para ser analisada. A IA é instruída a não descrever pessoas.

## 5. API

| Rota | O que faz |
|---|---|
| `POST /api/register` `{username, password, display_name}` | cria a conta e já entra |
| `POST /api/login` · `POST /api/logout` | entra · sai |
| `GET /api/me` | usuário, quantas espécies já viu e a cota do dia |
| `POST /api/scan` (corpo `image/jpeg`) | analisa e devolve `{capture, quota}`; retorna `429` quando o limite acaba |
| `GET /api/captures` · `GET/DELETE /api/captures/:id` · `GET /api/captures/:id/photo` | histórico |
| `GET /api/creature/:n` | ficha da espécie nº n (1–1025) |

## 6. Testes

```bash
npm test
```

Cria um banco temporário num Postgres local (`TEST_PG`, padrão `postgres://postgres@localhost:54329/postgres`), sobe o servidor em modo mock e percorre o app inteiro no Chromium, com câmera falsa. Cobre login, foto, histórico, modo offline, limite diário e isolamento entre contas. As capturas de tela ficam em `test/shots/`, que não vai para o repositório.
