# MonDex

Uma Dex de brinquedo para crianças. Funciona assim:
1. A criança aponta a câmera do celular e tira uma foto.
2. A IA (Claude) diz qual criatura aparece na foto.
3. O app mostra a ficha dela, com arte oficial, tipos, força, altura e peso.

As fichas vêm de um catálogo público e aberto. A foto da criança fica lado a lado com a arte oficial, e tudo vai para um histórico ("Minha Dex").

```
celular (navegador / app instalado) ──foto──▶ servidor Node (seu PC) ──▶ Claude: "que criatura é?"
   │ fotos guardadas no aparelho               │ contas, sessões, histórico (SQLite)
   │ (funciona sem internet)                   │ limite diário de fotos por usuário
   └──────────── arte e sons públicos ◀────────┘ catálogo público (com cache)
```

## 1. Instalar e rodar no seu PC

Precisa do **Node.js 22.13+** (https://nodejs.org).

```bash
git clone <este repositório> mondex && cd mondex
npm install
cp .env.example .env          # ajuste o que quiser (limite diário, fuso etc.)
npm run mock                  # teste rápido, sem IA
```

Para ligar a IA de verdade, faça um destes dois:
- `ant auth login`: login pelo navegador, uma vez só. É o mais simples;
- ou coloque `ANTHROPIC_API_KEY=...` dentro do `.env`.

Depois:

```bash
npm start
```

O servidor mostra os endereços em que está rodando:

```
MonDex em http://localhost:3000
  na rede de casa: http://192.168.0.15:3000
```

## 2. Usar no seu celular

A câmera ao vivo dentro do app só funciona em **https://**. Use o caminho A.

### A) Com HTTPS pelo Tailscale (recomendado, grátis, funciona fora de casa)

O Tailscale cria uma rede privada só entre os seus aparelhos. O MonDex não fica exposto na internet, e o celular acessa o PC de qualquer lugar (Wi-Fi ou 4G) com HTTPS válido.

1. Crie uma conta em https://tailscale.com e instale o Tailscale **no PC** e **no celular** (Play Store / App Store), entrando na mesma conta.
2. No painel do Tailscale (admin console → DNS), ative **MagicDNS** e **HTTPS Certificates**.
3. No PC, com o MonDex rodando:
   ```bash
   tailscale serve --bg 3000
   ```
   O comando mostra um endereço como `https://meu-pc.algum-nome.ts.net`.
4. No celular, com o Tailscale ligado, abra esse endereço, crie a conta e permita a câmera.
5. Para virar um app na tela inicial:
   - **Android (Chrome):** menu ⋮ → **Instalar app** / **Adicionar à tela inicial**.
   - **iPhone (Safari):** botão Compartilhar → **Adicionar à Tela de Início**.

Ele abre em tela cheia, como um aplicativo.

Para parar de servir: `tailscale serve --https=443 off`.

### B) Só no Wi-Fi de casa, sem instalar nada

Abra no celular o endereço `http://192.168.x.x:3000` que o servidor mostrou. Sem HTTPS, o navegador não libera a câmera ao vivo. Nesse caso, o **botão vermelho abre o app de câmera do celular**, e a foto é enviada do mesmo jeito.

> O PC precisa estar ligado e com o `npm start` rodando. Para deixar sempre ligado num servidor ou mini-PC, há um `Dockerfile`: `docker build -t mondex . && docker run -d -p 3000:3000 -v mondex-data:/data --env-file .env mondex`.

## 3. Configuração (`.env`)

| Variável | Padrão | Para quê |
|---|---|---|
| `DAILY_SCAN_LIMIT` | 30 | fotos analisadas pela IA por usuário por dia (0 = sem limite) |
| `DAILY_SCAN_LIMIT_TOTAL` | 300 | teto do servidor inteiro por dia, somando todos os usuários |
| `TZ` | fuso do PC | quando o "dia" vira (ex.: `America/Sao_Paulo`) |
| `ALLOW_SIGNUP` | 1 | `0` fecha o cadastro depois de criar as contas da família |
| `PORT` / `HOST` | 3000 / 0.0.0.0 | onde o servidor escuta |
| `IDENTIFIER` | claude | `mock` para testar sem IA |
| `CLAUDE_MODEL` / `CLAUDE_EFFORT` | claude-opus-5-5 / low | modelo e esforço; `medium` erra menos, mas é mais lento |
| `DATA_DIR` | ./data | banco SQLite e fotos |
| `TLS_KEY` / `TLS_CERT` | — | HTTPS direto no Node (alternativa ao Tailscale) |
| `COOKIE_SECURE` | — | `1` se estiver atrás de um proxy HTTPS |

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
- **Chave da IA:** fica só no servidor (`.env` ou `ant auth login`), nunca no celular. O `.env` está no `.gitignore`.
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

Sobe o servidor em modo mock e percorre o app inteiro no Chromium, com câmera falsa. Cobre login, foto, histórico, modo offline, limite diário e isolamento entre contas. As capturas de tela ficam em `test/shots/`, que não vai para o repositório.
