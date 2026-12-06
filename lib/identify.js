// Identificação da criatura na foto.
//   IDENTIFIER=claude (padrão): visão do Claude com saída estruturada (JSON validado por zod)
//   IDENTIFIER=mock: escolhe um número de 1 a 151 a partir do hash da foto (para testar sem IA)
import Anthropic from '@anthropic-ai/sdk';
import { z } from 'zod';
import { zodOutputFormat } from '@anthropic-ai/sdk/helpers/zod';
import { createHash } from 'node:crypto';

const MODEL = process.env.CLAUDE_MODEL || 'claude-opus-5-5';
const EFFORT = process.env.CLAUDE_EFFORT || 'low'; // low = resposta mais rápida; suba para medium se errar muito

export const ScanResult = z.object({
  match_kind: z.enum(['exato', 'parecido', 'nenhum'])
    .describe('exato = há uma dessas criaturas na foto (carta, brinquedo, pelúcia, desenho, tela, fantasia); parecido = não há, mas algo real lembra uma; nenhum = nada parecido'),
  dex_number: z.number().int().describe('Número da espécie na Dex Nacional (1 a 1025); 0 se nenhum'),
  species_name: z.string().describe('Nome oficial da espécie em inglês, escrito como no catálogo público; vazio se nenhum'),
  confidence: z.number().describe('Confiança de 0 a 1'),
  what_i_see: z.string().describe('Uma frase curta em português do Brasil dizendo o que aparece na foto'),
  dex_entry: z.string().describe('Fala da Dex em português do Brasil, 1 ou 2 frases, para criança de ~7 anos; se for "parecido", explique a semelhança de forma divertida'),
  alternatives: z.array(z.object({
    dex_number: z.number().int().describe('Número na Dex Nacional (1 a 1025)'),
    species_name: z.string().describe('Nome oficial da espécie em inglês'),
  })).describe('Até 3 OUTRAS espécies possíveis, sem repetir a principal: as outras criaturas que aparecem na foto e, se houver dúvida, as parecidas. Lista vazia se não houver'),
});

const SYSTEM = `Você é o cérebro de uma Dex de brinquedo usada por uma criança.
A Dex cataloga as criaturas da famosa franquia japonesa de monstrinhos de bolso, numeradas de 1 a 1025 na Dex Nacional.
Você recebe uma foto tirada pela câmera e diz qual espécie aparece nela.
- Se houver uma dessas criaturas (carta, brinquedo, pelúcia, figura, desenho, tela de jogo, fantasia), identifique a espécie exata: match_kind "exato".
- Se não houver, mas algo na foto lembrar bem uma espécie (um gato -> a nº 52; uma tartaruga -> a nº 7; uma pedra redonda -> a nº 74), escolha a mais parecida: match_kind "parecido".
- Se nada lembrar uma espécie, ou a foto estiver escura/borrada, use match_kind "nenhum", dex_number 0 e species_name vazio; em dex_entry peça com gentileza outra foto.
- Se houver várias criaturas, escolha a maior ou mais central como principal e coloque as outras em alternatives.
- Se tiver dúvida (confiança abaixo de 0,8), coloque em alternatives as espécies mais prováveis.
- Nos textos para a criança, nunca escreva o nome da franquia nem da marca: diga "carta", "criatura", "monstrinho".
- Nunca descreva pessoas pelo rosto ou aparência; se houver uma pessoa, fale só da criatura ou do objeto.
Tudo que for texto para a criança vai em português do Brasil, frases curtas e animadas.`;

let client;
const getClient = () => (client ??= new Anthropic()); // credenciais: `ant auth login` ou ANTHROPIC_API_KEY

// charged = a IA chegou a processar (conta no limite diário)
export class IdentifyError extends Error {
  constructor(message, status = 502, charged = false) { super(message); this.status = status; this.charged = charged; }
}

async function identifyWithClaude(jpeg) {
  let response;
  try {
    response = await getClient().messages.parse({
      model: MODEL,
      max_tokens: 16000,
      system: SYSTEM,
      output_config: { effort: EFFORT, format: zodOutputFormat(ScanResult) },
      messages: [{
        role: 'user',
        content: [
          { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: jpeg.toString('base64') } },
          { type: 'text', text: 'Qual é esta criatura?' },
        ],
      }],
    });
  } catch (err) {
    if (err instanceof Anthropic.CredentialsError || err instanceof Anthropic.AuthenticationError || err instanceof Anthropic.PermissionDeniedError)
      throw new IdentifyError('O servidor não tem credencial do Claude configurada (rode `ant auth login` ou defina ANTHROPIC_API_KEY).', 503);
    if (err instanceof Anthropic.RateLimitError)
      throw new IdentifyError('Muitas fotos ao mesmo tempo. Espere um pouquinho e tente de novo.', 429);
    if (err instanceof Anthropic.BadRequestError)
      throw new IdentifyError(`A IA não aceitou a foto: ${err.message}`, 400);
    if (err instanceof Anthropic.APIError)
      throw new IdentifyError(`Erro na IA (${err.status ?? 'rede'}). Tente de novo.`, 502);
    throw err;
  }
  if (response.stop_reason === 'refusal')
    throw new IdentifyError('A IA preferiu não analisar esta foto. Tente fotografar só a criatura.', 422, true);
  if (response.stop_reason === 'max_tokens' || !response.parsed_output)
    throw new IdentifyError('A IA não conseguiu responder desta vez. Tente de novo.', 502, true);
  return { ...response.parsed_output, model: response.model };
}

function identifyMock(jpeg) {
  const h = createHash('sha256').update(jpeg).digest();
  return {
    match_kind: 'exato', dex_number: (h.readUInt16BE(0) % 151) + 1, species_name: '', confidence: 0.5,
    alternatives: [{ dex_number: ((h.readUInt16BE(2) % 151) + 1), species_name: '' }, { dex_number: ((h.readUInt16BE(4) % 151) + 1), species_name: '' }],
    what_i_see: 'Modo de teste: escolhi uma criatura pela foto.',
    dex_entry: 'Este é um resultado de teste. Configure a IA no servidor para identificar de verdade!',
    model: 'mock',
  };
}

export const identifierMode = () => (process.env.IDENTIFIER === 'mock' ? 'mock' : 'claude');

export async function identify(jpeg) {
  const r = identifierMode() === 'mock' ? identifyMock(jpeg) : await identifyWithClaude(jpeg);
  r.confidence = Math.max(0, Math.min(1, Number(r.confidence) || 0));
  return r;
}
