// Catálogo público de criaturas (dados, artes e sons), com cache no banco.
// Fonte padrão: API pública aberta + espelho estático oficial no GitHub. Dá para trocar por variáveis de ambiente.

const API = process.env.CATALOG_API || 'https://pokeapi.co/api/v2';
const MIRROR = process.env.CATALOG_MIRROR || 'https://raw.githubusercontent.com/PokeAPI/api-data/master/data/api/v2';
const MEDIA = process.env.CATALOG_MEDIA || 'https://raw.githubusercontent.com/PokeAPI/sprites/master/sprites';
export const MEDIA_ORIGIN = new URL(MEDIA).origin;
const ARTWORK = (id) => `${MEDIA}/pokemon/other/official-artwork/${id}.png`;
const SPRITE = (id) => `${MEDIA}/pokemon/${id}.png`;
export const MAX_DEX = 1025;

const TYPES_PT = {
  normal: 'Normal', fire: 'Fogo', water: 'Água', grass: 'Planta', electric: 'Elétrico', ice: 'Gelo',
  fighting: 'Lutador', poison: 'Venenoso', ground: 'Terrestre', flying: 'Voador', psychic: 'Psíquico',
  bug: 'Inseto', rock: 'Pedra', ghost: 'Fantasma', dragon: 'Dragão', dark: 'Sombrio', steel: 'Aço',
  fairy: 'Fada', stellar: 'Estelar', unknown: '???',
};
const STATS_PT = {
  hp: 'Vida', attack: 'Ataque', defense: 'Defesa', 'special-attack': 'Atq. Esp.',
  'special-defense': 'Def. Esp.', speed: 'Velocidade',
};

async function getJson(url, timeoutMs = 8000) {
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs), headers: { accept: 'application/json' } });
  if (!res.ok) throw new Error(`HTTP ${res.status} em ${url}`);
  return res.json();
}

// kind: 'species' | 'form'; o espelho só aceita número.
const PATHS = { form: 'pokemon', species: 'pokemon-species' };
async function fetchResource(kind, key) {
  try {
    return await getJson(`${API}/${PATHS[kind]}/${key}/`);
  } catch (err) {
    if (!/^\d+$/.test(key)) throw err;
    return getJson(`${MIRROR}/${PATHS[kind]}/${key}/index.json`);
  }
}

const clean = (s) => String(s || '').replace(/[\f\n\r­]+/g, ' ').replace(/\s+/g, ' ').trim();
const pickLang = (entries, langs, field) => {
  for (const l of langs) {
    const e = (entries || []).find((x) => x.language?.name === l);
    if (e) return { text: clean(e[field]), lang: l };
  }
  return null;
};

function normalize(f, s) {
  const id = s?.id ?? f.id;
  const flavor = pickLang([...(s?.flavor_text_entries || [])].reverse(), ['pt-br', 'pt', 'es', 'en'], 'flavor_text');
  const genus = pickLang(s?.genera, ['pt-br', 'pt', 'es', 'en'], 'genus');
  return {
    id,
    slug: f.name,
    name: pickLang(s?.names, ['en'], 'name')?.text || f.name,
    types: f.types.sort((a, b) => a.slot - b.slot).map((t) => ({ key: t.type.name, label: TYPES_PT[t.type.name] || t.type.name })),
    stats: f.stats.map((st) => ({ key: st.stat.name, label: STATS_PT[st.stat.name] || st.stat.name, value: st.base_stat })),
    total: f.stats.reduce((a, st) => a + st.base_stat, 0),
    height_m: f.height / 10,
    weight_kg: f.weight / 10,
    abilities: f.abilities.map((a) => ({ name: a.ability.name.replace(/-/g, ' '), hidden: a.is_hidden })),
    artwork: ARTWORK(id),
    sprite: SPRITE(id),
    cry: f.cries?.latest || null,
    genus: genus?.text || null,
    flavor_text: flavor?.text || null,
    flavor_lang: flavor?.lang || null,
    generation: s?.generation?.name?.replace('generation-', '').toUpperCase() || null,
    is_legendary: !!s?.is_legendary,
    is_mythical: !!s?.is_mythical,
  };
}

export async function getCreature(sql, idOrSlug) {
  const key = String(idOrSlug).toLowerCase().trim();
  if (/^\d+$/.test(key)) {
    const [row] = await sql`SELECT data FROM mondex.catalog_cache WHERE id = ${Number(key)}`;
    if (row) return row.data;
  }
  const f = await fetchResource('form', key);
  const speciesId = f.species?.url?.match(/\/(\d+)\/?$/)?.[1] || String(f.id);
  let s = null;
  try { s = await fetchResource('species', speciesId); } catch { /* sem texto oficial */ }
  const data = normalize(f, s);
  await sql`INSERT INTO mondex.catalog_cache (id, data) VALUES (${data.id}, ${sql.json(data)})
            ON CONFLICT (id) DO UPDATE SET data = EXCLUDED.data, fetched_at = now()`;
  return data;
}

// Nome dado pela IA -> slug do catálogo ("Mr. X" -> "mr-x", "Nome'd" -> "named", "♀" -> "-f").
export const slugify = (name) => String(name || '').toLowerCase()
  .normalize('NFD').replace(/[̀-ͯ]/g, '')
  .replace(/♀/g, '-f').replace(/♂/g, '-m')
  .replace(/['’.:]/g, '').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');

// Junta o palpite da IA (número + nome) com os dados reais, conferindo se batem.
export async function resolveCreature(sql, dexNumber, name) {
  const slug = slugify(name);
  if (Number.isInteger(dexNumber) && dexNumber >= 1 && dexNumber <= MAX_DEX) {
    const byId = await getCreature(sql, dexNumber);
    if (!slug || byId.slug === slug || byId.slug.startsWith(slug + '-') || slugify(byId.name) === slug) return byId;
    try { return await getCreature(sql, slug); } catch { return byId; }
  }
  if (slug) return getCreature(sql, slug);
  throw new Error('Criatura não informada');
}
