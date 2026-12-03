#!/usr/bin/env bun
/**
 * pokebattle: wild pokémon in #elder-cm. A toy. One file, one JSON state file.
 *
 *   pokebattle roll            maybe spawn an encounter (the timer runs this)
 *   pokebattle roll --force    definitely spawn one
 *   pokebattle status          team, box, current encounter
 *   pokebattle fight <move>    attack (move name or number)
 *   pokebattle throw           throw a ball
 *   pokebattle run             try to flee
 *   pokebattle swap <n>        send out team member n (costs a turn in battle)
 *   pokebattle center          Pokémon Center: heal the whole team (not mid-battle; once per 6h)
 *
 * Data: PokéAPI (cached). Posts: Discord webhook in $POKEBATTLE_WEBHOOK, else stdout.
 * Rules are roughly Gen III+: real base stats, type chart, STAB, crits, catch rate.
 * Lose the state file and you start over with a Magikarp.
 */
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const DIR = process.env.POKEBATTLE_DIR ?? join(import.meta.dir, 'data');
const STATE = join(DIR, 'state.json');
const CACHE = join(DIR, 'cache');
const ELDER = '1553497632955961427';
const ENCOUNTER_CHANCE = 0.3;
const FLEE_AFTER_MS = 3 * 3600 * 1000;
const MAX_SPECIES = 493; // through gen IV
const CENTER_COOLDOWN_MS = 6 * 3600 * 1000;

mkdirSync(CACHE, { recursive: true });

// ---- PokéAPI with a disk cache -------------------------------------------------

async function api<T = any>(path: string): Promise<T> {
  const file = join(CACHE, `${path.replace(/[^a-z0-9-]/gi, '_')}.json`);
  if (existsSync(file)) {
    return JSON.parse(readFileSync(file, 'utf8'));
  }
  const res = await fetch(`https://pokeapi.co/api/v2/${path}`);
  if (!res.ok) {
    throw new Error(`pokeapi ${path}: ${res.status}`);
  }
  const data = await res.json();
  writeFileSync(file, JSON.stringify(data));
  return data as T;
}

// ---- types ---------------------------------------------------------------------

type StatName = 'hp' | 'attack' | 'defense' | 'special-attack' | 'special-defense' | 'speed';
interface Move {
  name: string;
  power: number;
  accuracy: number;
  type: string;
  cls: 'physical' | 'special';
}
interface Mon {
  species: string;
  id: number;
  level: number;
  exp: number;
  types: string[];
  base: Record<StatName, number>;
  hp: number;
  moves: Move[];
  sprite: string | null;
  baseExp: number;
  captureRate: number;
}
interface State {
  team: Mon[];
  box: Mon[];
  active: number;
  encounter: { wild: Mon; startedAt: number } | null;
  stats: { wins: number; losses: number; caught: number; fled: number; blackouts: number };
  lastCenter?: number;
}

// ---- stats & levels ------------------------------------------------------------

const IV = 15;
function stat(m: Mon, s: StatName): number {
  const core = Math.floor(((2 * m.base[s] + IV) * m.level) / 100);
  return s === 'hp' ? core + m.level + 10 : core + 5;
}
const maxHp = (m: Mon) => stat(m, 'hp');
const expFor = (level: number) => level ** 3;

const cap = (s: string) => s.replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());

// ---- building a pokémon ----------------------------------------------------------

async function loadMove(name: string): Promise<Move | null> {
  const d = await api(`move/${name}`);
  if (!d.power || d.damage_class?.name === 'status') {
    return null;
  }
  return {
    name: d.name,
    power: d.power,
    accuracy: d.accuracy ?? 100,
    type: d.type.name,
    cls: d.damage_class.name,
  };
}

async function movesAt(id: number, level: number): Promise<Move[]> {
  const d = await api(`pokemon/${id}`);
  const learnable: Array<{ name: string; at: number }> = [];
  for (const m of d.moves) {
    const lv = m.version_group_details
      .filter((v: any) => v.move_learn_method.name === 'level-up')
      .map((v: any) => v.level_learned_at as number);
    if (lv.length > 0 && Math.min(...lv) <= level) {
      learnable.push({ name: m.move.name, at: Math.min(...lv) });
    }
  }
  learnable.sort((a, b) => b.at - a.at);
  const moves: Move[] = [];
  for (const { name } of learnable) {
    if (moves.length >= 4) {
      break;
    }
    const mv = await loadMove(name);
    if (mv) {
      moves.push(mv);
    }
  }
  if (moves.length === 0) {
    moves.push((await loadMove('struggle')) ?? { name: 'struggle', power: 50, accuracy: 100, type: 'normal', cls: 'physical' });
  }
  return moves;
}

async function makeMon(id: number, level: number): Promise<Mon> {
  const d = await api(`pokemon/${id}`);
  const sp = await api(`pokemon-species/${id}`);
  const base = Object.fromEntries(d.stats.map((s: any) => [s.stat.name, s.base_stat])) as Record<StatName, number>;
  const m: Mon = {
    species: d.name,
    id,
    level,
    exp: expFor(level),
    types: d.types.map((t: any) => t.type.name),
    base,
    hp: 0,
    moves: await movesAt(id, level),
    sprite: d.sprites?.front_default ?? null,
    baseExp: d.base_experience ?? 60,
    captureRate: sp.capture_rate ?? 45,
  };
  m.hp = maxHp(m);
  return m;
}

// ---- type chart ----------------------------------------------------------------

async function effectiveness(moveType: string, defender: string[]): Promise<number> {
  const t = await api(`type/${moveType}`);
  const rel = t.damage_relations;
  let mult = 1;
  for (const d of defender) {
    if (rel.no_damage_to.some((x: any) => x.name === d)) {
      mult *= 0;
    } else if (rel.double_damage_to.some((x: any) => x.name === d)) {
      mult *= 2;
    } else if (rel.half_damage_to.some((x: any) => x.name === d)) {
      mult *= 0.5;
    }
  }
  return mult;
}

// "your moves vs it": each of the lead's moves with its type multiplier, so the
// encounter post already says whether this is a fight or a run.
async function matchupLine(me: Mon, wild: Mon): Promise<string> {
  const parts: string[] = [];
  for (const m of me.moves) {
    const x = await effectiveness(m.type, wild.types);
    const tag = x === 0 ? 'no effect' : x >= 2 ? `×${x} ✓` : x < 1 ? `×${x}` : '×1';
    parts.push(`${m.name} ${tag}`);
  }
  return `vs it: ${parts.join(' · ')}`;
}

// ---- state -----------------------------------------------------------------------

async function load(): Promise<State> {
  if (existsSync(STATE)) {
    return JSON.parse(readFileSync(STATE, 'utf8'));
  }
  const karp = await makeMon(129, 15);
  return {
    team: [karp],
    box: [],
    active: 0,
    encounter: null,
    stats: { wins: 0, losses: 0, caught: 0, fled: 0, blackouts: 0 },
  };
}
const save = (s: State) => writeFileSync(STATE, JSON.stringify(s, null, 2));

// ---- posting ---------------------------------------------------------------------

async function post(lines: string[], opts: { title?: string; sprite?: string | null; ping?: boolean } = {}) {
  const text = lines.join('\n');
  const hook = process.env.POKEBATTLE_WEBHOOK;
  console.log(`${opts.title ? `## ${opts.title}\n` : ''}${text}`);
  if (!hook) {
    return;
  }
  const body = {
    username: 'tall grass',
    content: opts.ping ? `<@${ELDER}>` : undefined,
    allowed_mentions: { users: opts.ping ? [ELDER] : [] },
    embeds: [{ title: opts.title, description: text.slice(0, 4000), thumbnail: opts.sprite ? { url: opts.sprite } : undefined, color: 0x6aaa64 }],
  };
  const res = await fetch(hook, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) });
  if (!res.ok) {
    console.error(`webhook ${res.status}: ${await res.text()}`);
  }
}

const hpBar = (m: Mon) => {
  const frac = Math.max(0, m.hp) / maxHp(m);
  const n = Math.round(frac * 10);
  return `${'█'.repeat(n)}${'░'.repeat(10 - n)} ${Math.max(0, m.hp)}/${maxHp(m)}`;
};
const label = (m: Mon) => `${cap(m.species)} Lv${m.level}`;

// ---- battle ----------------------------------------------------------------------

async function attack(att: Mon, def: Mon, move: Move, out: string[]): Promise<void> {
  out.push(`${label(att)} used **${cap(move.name)}**!`);
  if (Math.random() * 100 >= move.accuracy) {
    out.push('…but it missed.');
    return;
  }
  const eff = await effectiveness(move.type, def.types);
  if (eff === 0) {
    out.push(`It doesn't affect ${cap(def.species)}…`);
    return;
  }
  const [a, d] = move.cls === 'physical' ? ['attack', 'defense'] : ['special-attack', 'special-defense'];
  const crit = Math.random() < 1 / 24 ? 1.5 : 1;
  const stab = att.types.includes(move.type) ? 1.5 : 1;
  const rand = 0.85 + Math.random() * 0.15;
  const raw = (((2 * att.level) / 5 + 2) * move.power * (stat(att, a as StatName) / stat(def, d as StatName))) / 50 + 2;
  const dmg = Math.max(1, Math.floor(raw * crit * stab * eff * rand));
  def.hp -= dmg;
  if (crit > 1) {
    out.push('A critical hit!');
  }
  if (eff > 1) {
    out.push("It's super effective!");
  } else if (eff < 1) {
    out.push("It's not very effective…");
  }
  out.push(`${cap(def.species)} took ${dmg}. ${hpBar(def)}`);
}

const randomMove = (m: Mon) => m.moves[Math.floor(Math.random() * m.moves.length)]!;

async function gainExp(s: State, me: Mon, wild: Mon, out: string[]) {
  const gained = Math.max(1, Math.floor((wild.baseExp * wild.level) / 7));
  me.exp += gained;
  out.push(`${cap(me.species)} gained ${gained} exp.`);
  while (me.level < 100 && me.exp >= expFor(me.level + 1)) {
    const oldMax = maxHp(me);
    me.level += 1;
    me.hp += maxHp(me) - oldMax;
    out.push(`**${cap(me.species)} grew to Lv${me.level}!**`);
    await maybeEvolve(me, out);
    me.moves = await movesAt(me.id, me.level);
  }
  void s;
}

async function maybeEvolve(me: Mon, out: string[]) {
  const sp = await api(`pokemon-species/${me.id}`);
  const chainId = String(sp.evolution_chain?.url ?? '').match(/(\d+)\/?$/)?.[1];
  if (!chainId) {
    return;
  }
  const chain = await api(`evolution-chain/${chainId}`);
  const find = (node: any): any => (node.species.name === sp.name ? node : node.evolves_to.map(find).find(Boolean));
  const node = find(chain.chain);
  for (const next of node?.evolves_to ?? []) {
    const det = next.evolution_details.find((e: any) => e.trigger.name === 'level-up' && e.min_level);
    if (det && me.level >= det.min_level) {
      const nextId = Number(String(next.species.url).match(/(\d+)\/?$/)![1]);
      if (nextId > MAX_SPECIES) {
        continue;
      }
      const evolved = await makeMon(nextId, me.level);
      const frac = me.hp / maxHp(me);
      out.push(`What? **${cap(me.species)} is evolving!** … It became **${cap(evolved.species)}**!`);
      Object.assign(me, { ...evolved, exp: me.exp });
      me.hp = Math.max(1, Math.round(frac * maxHp(me)));
      return;
    }
  }
}

async function wildTurn(s: State, out: string[]): Promise<boolean> {
  const enc = s.encounter!;
  const me = s.team[s.active]!;
  await attack(enc.wild, me, randomMove(enc.wild), out);
  if (me.hp > 0) {
    return true;
  }
  me.hp = 0;
  out.push(`**${cap(me.species)} fainted!**`);
  const next = s.team.findIndex((m) => m.hp > 0);
  if (next >= 0) {
    s.active = next;
    out.push(`Go, ${label(s.team[next]!)}!`);
    return true;
  }
  out.push(`Elder is out of usable pokémon… **Elder blacked out!** (team healed at the Pokémon Center)`);
  s.stats.blackouts += 1;
  s.stats.losses += 1;
  for (const m of s.team) {
    m.hp = maxHp(m);
  }
  s.encounter = null;
  return false;
}

// One last line with both HP bars, so the end of any battle post says where things stand.
function withFooter(s: State, out: string[]): string[] {
  const me = s.team[s.active]!;
  const foe = s.encounter ? `vs wild ${label(s.encounter.wild)} ${hpBar(s.encounter.wild)}` : '(battle over)';
  return [...out, '', `▶ ${label(me)} ${hpBar(me)} · ${foe}`];
}

// ---- commands --------------------------------------------------------------------

async function roll(s: State, force: boolean) {
  for (const m of s.team) {
    m.hp = Math.min(maxHp(m), m.hp + Math.ceil(maxHp(m) * 0.25)); // rest between rolls
  }
  if (s.encounter) {
    if (Date.now() - s.encounter.startedAt > FLEE_AFTER_MS) {
      await post([`The wild ${label(s.encounter.wild)} got bored and wandered off.`]);
      s.encounter = null;
      s.stats.fled += 1;
    }
    return;
  }
  if (!force && Math.random() > ENCOUNTER_CHANCE) {
    return;
  }
  const lead = s.team[s.active]!;
  // A little under the lead's level, so a lone Magikarp has a (small) chance.
  const level = Math.max(2, lead.level - 4 + Math.floor(Math.random() * 6));
  const wild = await makeMon(1 + Math.floor(Math.random() * MAX_SPECIES), level);
  s.encounter = { wild, startedAt: Date.now() };
  const matchup = await matchupLine(lead, wild);
  await post(
    [
      `**${label(wild)}** · ${wild.types.join('/')} · ${hpBar(wild)}`,
      `moves: ${wild.moves.map((m) => cap(m.name)).join(', ')}`,
      '',
      `Elder's ${label(lead)} · ${hpBar(lead)}`,
      matchup,
      `\`pokebattle fight <move>\` · \`throw\` · \`run\` · \`swap <n>\``,
    ],
    { title: `A wild ${cap(wild.species)} appeared!`, sprite: wild.sprite, ping: true },
  );
}

async function fight(s: State, arg: string) {
  const enc = s.encounter;
  if (!enc) {
    console.log('no wild pokémon here.');
    return;
  }
  const me = s.team[s.active]!;
  const n = Number(arg);
  const move = Number.isInteger(n) && n >= 1 ? me.moves[n - 1] : me.moves.find((m) => m.name === arg.toLowerCase().replace(/ /g, '-'));
  if (!move) {
    console.log(`moves: ${me.moves.map((m, i) => `${i + 1}. ${m.name}`).join('  ')}`);
    return;
  }
  const out: string[] = [];
  const meFirst = stat(me, 'speed') >= stat(enc.wild, 'speed');
  if (!meFirst && !(await wildTurn(s, out))) {
    await post(withFooter(s, out), { title: 'Battle' });
    return;
  }
  const attacker = s.team[s.active]!;
  if (attacker.hp > 0) {
    await attack(attacker, enc.wild, attacker === me ? move : randomMove(attacker), out);
  }
  if (enc.wild.hp <= 0) {
    out.push(`**The wild ${cap(enc.wild.species)} fainted!**`);
    s.stats.wins += 1;
    await gainExp(s, s.team[s.active]!, enc.wild, out);
    s.encounter = null;
  } else if (meFirst) {
    await wildTurn(s, out);
  }
  await post(withFooter(s, out), { title: 'Battle', sprite: s.encounter?.wild.sprite });
}

async function throwBall(s: State) {
  const enc = s.encounter;
  if (!enc) {
    console.log('nothing to throw at.');
    return;
  }
  const w = enc.wild;
  const a = ((3 * maxHp(w) - 2 * Math.max(1, w.hp)) * w.captureRate) / (3 * maxHp(w));
  const p = Math.min(1, a / 255);
  const out = [`Elder threw a Poké Ball!`];
  const shakes = [0, 1, 2].filter(() => Math.random() < p ** (1 / 3)).length;
  if (Math.random() < p) {
    out.push('…wiggle… wiggle… wiggle… **click!**', `Gotcha! ${label(w)} was caught!`);
    w.hp = Math.max(1, w.hp);
    if (s.team.length < 6) {
      s.team.push(w);
      out.push(`${cap(w.species)} joined the team.`);
    } else {
      s.box.push(w);
      out.push(`${cap(w.species)} was sent to the box.`);
    }
    s.stats.caught += 1;
    s.encounter = null;
  } else {
    out.push(`${'…wiggle '.repeat(shakes)}Oh no! It broke free!`);
    await wildTurn(s, out);
  }
  await post(withFooter(s, out), { title: 'Battle', sprite: w.sprite });
}

async function run(s: State) {
  const enc = s.encounter;
  if (!enc) {
    console.log('nothing to run from.');
    return;
  }
  const out: string[] = [];
  const me = s.team[s.active]!;
  if (Math.random() < Math.min(1, (stat(me, 'speed') * 128) / Math.max(1, stat(enc.wild, 'speed')) / 256 + 0.3)) {
    out.push('Got away safely!');
    s.encounter = null;
    s.stats.fled += 1;
  } else {
    out.push("Can't escape!");
    await wildTurn(s, out);
  }
  await post(withFooter(s, out), { title: 'Battle' });
}

async function swap(s: State, arg: string) {
  const i = Number(arg) - 1;
  const target = s.team[i];
  if (!target || target.hp <= 0 || i === s.active) {
    console.log(s.team.map((m, j) => `${j + 1}. ${label(m)} ${hpBar(m)}${j === s.active ? ' (out)' : ''}`).join('\n'));
    return;
  }
  s.active = i;
  const out = [`Come back! Go, ${label(target)}!`];
  if (s.encounter) {
    await wildTurn(s, out);
    await post(withFooter(s, out), { title: 'Battle' });
  } else {
    console.log(out.join('\n'));
  }
}

function center(s: State) {
  if (s.encounter) {
    console.log(`Can't leave mid-battle: a wild ${label(s.encounter.wild)} is right there.`);
    return;
  }
  const wait = (s.lastCenter ?? 0) + CENTER_COOLDOWN_MS - Date.now();
  if (wait > 0) {
    console.log(`The Pokémon Center is closed. Opens again in ${Math.ceil(wait / 60000)} min.`);
    return;
  }
  for (const m of s.team) {
    m.hp = maxHp(m);
  }
  s.lastCenter = Date.now();
  console.log(['We restored your Pokémon to full health. We hope to see you again!', ...s.team.map((m) => `  ${label(m)} ${hpBar(m)}`)].join('\n'));
}

function status(s: State) {
  const lines = s.team.map((m, i) => `${i === s.active ? '▶' : ' '} ${i + 1}. ${label(m)} ${m.types.join('/')} ${hpBar(m)}  [${m.moves.map((x) => x.name).join(', ')}]`);
  if (s.box.length) {
    lines.push(`box: ${s.box.map(label).join(', ')}`);
  }
  if (s.encounter) {
    lines.push(`wild: ${label(s.encounter.wild)} ${hpBar(s.encounter.wild)}`);
  }
  lines.push(`record: ${JSON.stringify(s.stats)}`);
  console.log(lines.join('\n'));
}

// ---- main ------------------------------------------------------------------------

const [cmd = 'status', ...rest] = process.argv.slice(2);
const s = await load();
switch (cmd) {
  case 'roll':
    await roll(s, rest.includes('--force'));
    break;
  case 'fight':
    await fight(s, rest.join(' '));
    break;
  case 'throw':
    await throwBall(s);
    break;
  case 'run':
    await run(s);
    break;
  case 'swap':
    await swap(s, rest[0] ?? '');
    break;
  case 'center':
    center(s);
    break;
  default:
    status(s);
}
save(s);
