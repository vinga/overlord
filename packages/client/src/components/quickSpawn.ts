import { useSyncExternalStore } from 'react';
import type { Room, SessionProvider, TerminalSpawnMode } from '../types';
import { ROOM_PREFIX_ENABLED } from '../config/featureFlags';

// 300 distinctive names for new sessions — pick a random unused one
export const SESSION_NAMES = [
  'Alaric','Amara','Ashton','Astrid','Aurelia','Balthazar','Bastian','Beatrix','Bramble','Brynhild',
  'Callisto','Caspian','Cassius','Cedar','Celestine','Dagny','Dashiell','Delphine','Dusk','Dmitri',
  'Eirik','Elowen','Ember','Enrique','Esme','Falcon','Florian','Freya','Fujin','Felix',
  'Gautier','Gideon','Grove','Gunnar','Galatea','Hadrian','Halcyon','Hazel','Hikaru','Hector',
  'Idris','Ingrid','Isolde','Indigo','Isadora','Jasper','Jinhai','Jorvik','Juniper','Juno',
  'Kael','Kaida','Kestrel','Kieran','Knox','Lark','Leander','Lirien','Lysander','Lucian',
  'Magnus','Marcellus','Mireille','Moss','Maeve','Nero','Niamh','Nyx','Noelle','Naveen',
  'Octavia','Odin','Onyx','Orion','Ophelia','Paloma','Percival','Petra','Petal','Phoenix',
  'Quillan','Quillon','Quentin','Quinlan','Quade','Rafaela','Ragnar','Raven','Rosalind','Rune',
  'Sable','Sigrid','Soren','Storm','Stellan','Talon','Thalassa','Theron','Torsten','Thistle',
  'Ulric','Ulfric','Umber','Ursa','Ulysse','Vale','Vesper','Viggo','Vidar','Valentina',
  'Wahid','Wilder','Wren','Wynne','Wolfgang','Xanthe','Xiomara','Xander','Xerxes','Xyla',
  'Yael','Ysolde','Yuki','Yarrow','Yves','Zephyr','Zora','Zenith','Zahir','Zinnia',
  'Rowan','Thane','Elara','Cassian','Saffron','Oberon','Linnea','Cosimo','Fenrir','Solana',
  'Altair','Briar','Calyx','Dante','Eclipse','Finch','Garnet','Haven','Iona','Jovian',
  'Katya','Lazarus','Meridian','Noor','Oleander','Pax','Rhiannon','Solstice','Tiberius','Umbra',
  'Vega','Willow','Xylo','Yara','Zander','Anika','Blaise','Corvus','Daria','Elodie',
  'Fable','Galen','Harlow','Inara','Jericho','Koda','Linden','Maren','Nemo','Orla',
  'Sage','Tavi','Vexen','Whisper','Xeno','Arwen','Blythe','Cyrus','Dione','Eris',
  'Fern','Greer','Helios','Arden','Kira','Lumen','Milo','Nico','Opal','Pike',
  'Rook','Slate','Tarn','Voss','Wynn','Ximena','Zarya','Ajax','Birch','Cleo',
  'Draco','Etta','Flint','Gale','Heron','Iris','Jace','Kelda','Lyric','Mace',
  'Nash','Priya','Shale','Teal','Vane','Corvo','Dove','Echo','Frost','Grail',
  'Heath','Ibis','Jade','Nell','Oaken','Penn','Rhea','Skye','Axel','Beck',
  'Crux','Fenn','Halo','Jett','Nord','Pyre','Astra','Blaze','Cade','Drift',
  'Flux','Grit','Seren','Larkin','Mercer','Sparrow','Hollis','Bronte','Isidore','Clover',
  'Evander','Fielding','Gareth','Hadley','Ianthe','Jasmine','Kellan','Lorelei','Maddox','Nolan',
  'Olexa','Pascal','Reverie','Simone','Tamsin','Ulyana','Viktor','Waverly','Xaldin','Yasmin',
  'Zephyra','Archer','Bellamy','Cedric','Dulcie','Esmera','Fabian','Gemma','Harper','Ignace',
  'Jorah','Atlas','Isolde','Cinder','Thalia','Oriel','Ronan','Sable','Lyra','Ember',
  // batch 2 — 300 originals
  'Aethon','Boreas','Calder','Drevak','Elvan','Fyren','Gravik','Halvard','Ilvane','Jokull',
  'Kaldris','Lyrvane','Molveth','Neldrak','Orvith','Pyrrik','Quelvan','Rosveth','Sildrak','Torvath',
  'Ulvrik','Veldrak','Wyndrak','Xolvath','Yrveth','Zaldane','Aelborn','Bryndor','Celdane','Draveth',
  'Elorith','Fyldane','Galdeth','Halveth','Ilydor','Jalvane','Keldris','Lirborn','Maldeth','Nalvane',
  'Ananke','Hemera','Hypnos','Khione','Eos','Selene','Hecate','Asteria','Phoebe','Perses',
  'Zuberi','Amani','Jabari','Kofi','Kwame','Adaeze','Emeka','Ngozi','Obinna','Chiamaka',
  'Haruki','Hotaru','Izumi','Kagami','Kasumi','Kohaku','Koyuki','Murasaki','Natsuki','Tsuki',
  'Piran','Gwydion','Blodeuedd','Taliesin','Ceridwen','Arianrhod','Pwyll','Pryderi','Manawyd','Carantoc',
  'Aldebaran','Bellatrix','Mintaka','Alnitak','Alnilam','Saiph','Arneb','Phact','Wezn','Nihal',
  'Cressida','Perdita','Titania','Miranda','Caliban','Trinculo','Stephano','Prospero','Sycorax','Gonzalo',
  'Heliodor','Peridot','Tsavorite','Tanzanite','Alexandrite','Paraiba','Phenakite','Demantoid','Indicolite','Rubelite',
  'Morion','Goshenite','Morganite','Larimar','Labradorite','Moonstone','Sunstone','Bloodstone','Carnelian','Chrysoprase',
  'Vrana','Kalina','Zorka','Vesna','Neda','Rada','Zlata','Brana','Stela','Milena',
  'Dragan','Boran','Gordan','Miran','Dalibor','Branimir','Dobrivoj','Vladislav','Zivko','Ratko',
  'Revka','Eiran','Boaz','Liron','Nofar','Shira','Tamar','Yonatan','Avital','Dafna',
  'Gudrun','Solveig','Bryndis','Frode','Sigrun','Thorleif','Ragnvald','Eyvind','Vigfus','Snorri',
  'Fionn','Caoimhe','Sorcha','Tadhg','Nuala','Oisin','Eithne','Ciara','Aoibhe','Seanan',
  'Noctis','Lucis','Aevum','Caelum','Orbis','Nexum','Axius','Vexor','Kyrix','Drakon',
  'Zephyros','Euros','Notos','Aeolus','Triton','Proteus','Nereus','Tethys','Doris','Galene',
  'Morwen','Elorian','Sylvaine','Thornwick','Ashveil','Glenmoor','Darkholm','Starweald','Moonhollow','Brightfen',
  'Velox','Cygni','Lyrae','Aquilae','Cephei','Orionis','Scorpii','Leonis','Virginis','Tauri',
  'Caelindra','Sylvreth','Morwenna','Thorneval','Duskfall','Cinderveil','Ashenveil','Gloomhaven','Frostmere','Embercroft',
  'Makari','Balor','Cernunnos','Dagda','Goibniu','Morrigan','Nuada','Brighid','Lugh','Danu',
  'Aozora','Hayate','Oboro','Suzume','Takara','Utsuro','Yamabuki','Yozora','Fubuki','Ikazuchi',
  'Calveth','Vorin','Trevak','Xalvan','Yndrek','Zaveth','Aldak','Brivel','Corvath','Elveth',
  'Falvak','Gloren','Haldrek','Ilvath','Jolvak','Korven','Lardrek','Morvath','Naldrak','Orvath',
  'Paldrek','Qalveth','Roldrak','Saldeth','Tolveth','Ulvath','Valdrek','Welvan','Xoldrak','Yaldrek',
  'Noctua','Solarius','Lunaris','Cometis','Cosmica','Astronis','Stellaris','Nebulis','Orbita','Galaxia',
  'Thornden','Emberveil','Frostmoor','Stonefield','Duskwood','Dawntide','Cloudrift','Nightveil','Sunrift','Stormrift',
  'Elspeth','Merewyn','Sunniva','Aldwyn','Wulfric','Edwyn','Aelwyn','Briseis','Calynda','Evadne',
];

/** A random name from the pool that no session in the room uses yet. */
export function pickSessionName(room: Room, customNames: Record<string, string>, prefix = '', separator = '+'): string {
  const usedNames = new Set([
    ...Object.values(customNames),
    ...room.sessions.map(s => s.proposedName).filter(Boolean),
  ] as string[]);
  // Pick a random unused name from the pool
  const available = SESSION_NAMES.filter(n => !usedNames.has(n));
  if (available.length > 0) {
    return available[Math.floor(Math.random() * available.length)];
  }
  // Fallback: numbered names if all 300 are taken
  let max = 0;
  const escapedSep = separator.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${prefix}\\${escapedSep}(\\d+)$`);
  for (const name of usedNames) {
    const match = name?.match(pattern);
    if (match) max = Math.max(max, parseInt(match[1], 10));
  }
  return `${prefix}${separator}${max + 1}`;
}

export interface QuickSpawnChoice {
  prefix: string;
  mode: TerminalSpawnMode;
  provider: SessionProvider;
}

export type SpawnProvider = 'claude' | 'codex' | 'opencode' | 'antigravity';

export interface SpawnDefault {
  provider: SpawnProvider;
  mode: TerminalSpawnMode;
}

/** Normalizes the global default from settings: unknown provider → claude,
 *  unknown mode → embedded, and non-claude providers always run embedded. */
export function normalizeSpawnDefault(provider: unknown, mode: unknown): SpawnDefault {
  const p: SpawnProvider = provider === 'codex' || provider === 'opencode' || provider === 'antigravity' ? provider : 'claude';
  const m: TerminalSpawnMode = p === 'claude' && (mode === 'bridge' || mode === 'plain') ? mode : 'embedded';
  return { provider: p, mode: m };
}

// Global default provider/mode for new sessions (settings.defaultProvider /
// defaultMode). App feeds it from the snapshot; Room, SpawnDialog and quick
// spawn read it here, so no prop drilling through memo'd components.
let spawnDefault: SpawnDefault = { provider: 'claude', mode: 'embedded' };
const spawnDefaultListeners = new Set<() => void>();

export function getSpawnDefault(): SpawnDefault {
  return spawnDefault;
}

export function setSpawnDefault(provider: unknown, mode: unknown): void {
  const next = normalizeSpawnDefault(provider, mode);
  if (next.provider === spawnDefault.provider && next.mode === spawnDefault.mode) return;
  spawnDefault = next;
  for (const l of spawnDefaultListeners) l();
}

export function useSpawnDefault(): SpawnDefault {
  return useSyncExternalStore(
    (cb) => { spawnDefaultListeners.add(cb); return () => { spawnDefaultListeners.delete(cb); }; },
    getSpawnDefault,
  );
}

/** Saves the global default. Applied locally at once; the next snapshot confirms. */
export async function saveSpawnDefault(provider: SpawnProvider, mode: TerminalSpawnMode): Promise<boolean> {
  const next = normalizeSpawnDefault(provider, mode);
  const prev = spawnDefault;
  setSpawnDefault(next.provider, next.mode);
  try {
    const r = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ defaultProvider: next.provider, defaultMode: next.mode }),
    });
    if (r.ok) return true;
  } catch { /* revert below */ }
  setSpawnDefault(prev.provider, prev.mode);
  return false;
}

export interface AutoTitle {
  enabled: boolean;
  /** 1–20 */
  words: number;
}

/** A whole number from 1 to 20, else undefined. */
export function parseAutoTitleWords(raw: unknown): number | undefined {
  const n = typeof raw === 'string' && raw.trim() ? Number(raw) : raw;
  return typeof n === 'number' && Number.isInteger(n) && n >= 1 && n <= 20 ? n : undefined;
}

// "Title from the first N words" (settings.autoTitle / autoTitleWords): fed by
// App from the snapshot like the spawn default, used by every embedded spawn.
let autoTitle: AutoTitle = { enabled: false, words: 6 };
const autoTitleListeners = new Set<() => void>();

export function getAutoTitle(): AutoTitle {
  return autoTitle;
}

export function setAutoTitle(enabled: unknown, words: unknown): void {
  const next: AutoTitle = { enabled: enabled === true, words: parseAutoTitleWords(words) ?? 6 };
  if (next.enabled === autoTitle.enabled && next.words === autoTitle.words) return;
  autoTitle = next;
  for (const l of autoTitleListeners) l();
}

export function useAutoTitle(): AutoTitle {
  return useSyncExternalStore(
    (cb) => { autoTitleListeners.add(cb); return () => { autoTitleListeners.delete(cb); }; },
    getAutoTitle,
  );
}

/** Saves the setting. Applied locally at once; the next snapshot confirms. */
export async function saveAutoTitle(next: AutoTitle): Promise<boolean> {
  const prev = autoTitle;
  setAutoTitle(next.enabled, next.words);
  try {
    const r = await fetch('/api/settings', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ autoTitle: next.enabled, autoTitleWords: next.words }),
    });
    if (r.ok) return true;
  } catch { /* revert below */ }
  setAutoTitle(prev.enabled, prev.words);
  return false;
}

/** What quick spawn uses in a room: the room's name prefix (room-config) and
 *  the global default provider / mode. `fallbackPrefix` stands in when
 *  room-config can't be read. */
export async function resolveQuickSpawn(cwd: string, fallbackPrefix = ''): Promise<QuickSpawnChoice> {
  const { provider, mode } = getSpawnDefault();
  let prefix = ROOM_PREFIX_ENABLED ? fallbackPrefix : '';
  if (ROOM_PREFIX_ENABLED) {
    try {
      const r = await fetch(`/api/room-config?cwd=${encodeURIComponent(cwd)}`);
      if (r.ok) {
        const cfg = await r.json() as { prefix?: string };
        prefix = cfg.prefix ?? '';
      }
    } catch { /* fall back to cached prefix */ }
  }
  return { prefix, mode, provider };
}
