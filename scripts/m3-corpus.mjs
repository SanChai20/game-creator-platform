// Deterministic synthetic corpus & reference vector fixture for Milestone 3 (OFAC/BIS Sanctions Index & Screening).
// Generates reproducible corpora on demand into %TEMP%\hc-m3-corpus\ (never bloating the git worktree).
//
// Exports:
//   - CORPUS_DIR
//   - buildM3CslCsv()
//   - buildM3CreatorBatch()
//   - getSanctionsTestVectors()
//   - ensureM3Corpus({ force })
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

export const CORPUS_DIR = process.env.HC_M3_CORPUS_DIR || join(tmpdir(), 'hc-m3-corpus');

export const CSL_HEADER = '_id,source,entity_number,type,programs,name,title,addresses,federal_register_notice,start_date,end_date,standard_order,license_requirement,license_policy,call_sign,vessel_type,gross_tonnage,gross_registered_tonnage,vessel_flag,vessel_owner,remarks,source_list_url,alt_names,citizenships,dates_of_birth,nationalities,places_of_birth,source_information_url,ids';
const CSL_COLS = CSL_HEADER.split(',');

export const SDN_SRC = 'Specially Designated Nationals (SDN) - Treasury Department';
export const NS_SRC = 'Non-SDN Menu-Based Sanctions List (NS-MBS List) - Treasury Department';
export const SSI_SRC = 'Sectoral Sanctions Identifications (SSI) List - Treasury Department';
export const EL_SRC = 'Entity List (EL) - Bureau of Industry and Security';
export const DPL_SRC = 'Denied Persons List (DPL) - Bureau of Industry and Security';
export const UVL_SRC = 'Unverified List (UVL) - Bureau of Industry and Security';

export function mulberry32(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function cq(v) {
  return `"${String(v ?? '').replace(/"/g, '""')}"`;
}

export function cslRow(obj) {
  return CSL_COLS.map((c) => cq(obj[c] ?? '')).join(',');
}

// ---------------------------------------------------------------------------
// Deterministic Anchor Entries (matching vectors, diacritics, multi-script, particles, edge cases)
// ---------------------------------------------------------------------------
const ANCHOR_CSL_ROWS = [
  // Core matches & edge cases from origin/main:tests/sanctions.mjs
  { _id: 'anc_101', source: SDN_SRC, entity_number: '101', type: 'Individual', programs: 'SDGT; SYRIA', name: 'SMITH, John', addresses: 'Street 1, Damascus, SY', alt_names: 'SMYTHE, John', citizenships: 'SY', remarks: 'DOB 01 Jan 1970; nationality Syria; Gender Male.' },
  { _id: 'anc_102', source: SDN_SRC, entity_number: '102', type: 'Individual', programs: 'SDGT', name: 'ALI, Mohamed', addresses: '', nationalities: 'Egypt', places_of_birth: 'Cairo, Egypt', remarks: 'DOB 1965; POB Cairo, Egypt; nationality Egypt.' },
  { _id: 'anc_103', source: SDN_SRC, entity_number: '103', type: 'Individual', programs: 'SDNTK', name: 'WANG, Wei', addresses: 'Beijing, China', nationalities: 'CN', remarks: 'citizen China.' },
  { _id: 'anc_104', source: SDN_SRC, entity_number: '104', type: 'Individual', programs: 'RUSSIA-EO14024', name: 'PETROV, Ivan Sergeyevich', addresses: 'Moscow, Russia', alt_names: 'PETROFF, Ivan; Петров Иван Сергеевич', nationalities: 'Russia', remarks: 'DOB 12 Mar 1975; nationality Russia.' },
  { _id: 'anc_105', source: SDN_SRC, entity_number: '105', type: 'Individual', programs: 'SDNT', name: 'GARCÍA, María Elena', addresses: '', alt_names: 'GARCIA, Maria Elena', remarks: '' },
  { _id: 'anc_106', source: SDN_SRC, entity_number: '106', type: 'Entity', programs: 'IRAN', name: 'ACME TRADING LLC', addresses: 'Dubai, United Arab Emirates', alt_names: 'ACME TRADING FZE' },
  { _id: 'anc_107', source: SDN_SRC, entity_number: '107', type: 'Entity', programs: 'SDGT', name: 'HAMAS', addresses: '' },
  { _id: 'anc_108', source: SDN_SRC, entity_number: '108', type: 'Individual', programs: 'SYRIA', name: 'AL-ASSAD, Bashar Hafez', addresses: 'Damascus, Syria', alt_names: 'بشار حافظ الأسد', nationalities: 'SY' },
  { _id: 'anc_109', source: SDN_SRC, entity_number: '109', type: 'Individual', programs: 'SDGT', name: 'SMITH, John William Edward Henry', addresses: 'Tehran, Iran', remarks: 'POB Tehran, Iran' },

  // Diacritics & Extended Latin
  { _id: 'anc_110', source: CONS_SRC(), entity_number: '501', type: 'Individual', programs: 'BELARUS', name: 'KOVÁCS, Anna', addresses: 'Budapest, Hungary', nationalities: 'HU', alt_names: 'KOVACS, Anna' },
  { _id: 'anc_111', source: SDN_SRC, entity_number: '502', type: 'Individual', programs: 'RUSSIA-EO14024', name: 'ŻÓŁĆ, Łukasz', addresses: 'Minsk, Belarus', nationalities: 'BY', alt_names: 'ZOLC, Lukasz' },
  { _id: 'anc_112', source: SDN_SRC, entity_number: '503', type: 'Individual', programs: 'IRAN', name: 'ØSTERGAARD, Søren', addresses: 'Tehran, Iran', nationalities: 'IR', alt_names: 'OSTERGAARD, Soren' },
  { _id: 'anc_113', source: SDN_SRC, entity_number: '504', type: 'Individual', programs: 'SDGT', name: 'ŞAHİN, Çağlar', addresses: 'Ankara, Turkey', nationalities: 'TR', alt_names: 'SAHIN, Caglar' },
  { _id: 'anc_114', source: SDN_SRC, entity_number: '505', type: 'Individual', programs: 'SDGT', name: 'MÜLLER, Jürgen Weiß', addresses: 'Berlin, Germany', nationalities: 'DE', alt_names: 'MULLER, Jurgen Weiss' },

  // CJK (Han Pinyin + Traditional/Simplified aliases)
  { _id: 'anc_201', source: EL_SRC, entity_number: '', type: '', programs: '', name: 'Shenzhen Example Photonics Technology Co., Ltd.', addresses: 'No. 8 Road, Nanshan District, Shenzhen, Guangdong, CN', alt_names: '深圳示例光子科技有限公司; SHENZHEN EXAMPLE PHOTONICS TECH LTD' },
  { _id: 'anc_202', source: DPL_SRC, entity_number: '', type: '', programs: '', name: 'CHEN, Minghua', addresses: 'Room 5, Futian, Shenzhen, CN', alt_names: 'CHEN, Ming Hua; 陈明华' },
  { _id: 'anc_203', source: SDN_SRC, entity_number: '510', type: 'Individual', programs: 'CYBER2', name: 'ZHANG, San', addresses: 'Shanghai, China', nationalities: 'CN', alt_names: '张三; CHANG, San' },
  { _id: 'anc_204', source: DPL_SRC, entity_number: '', type: '', programs: '', name: 'LI, Xiaoming', addresses: 'Chengdu, CN', alt_names: '李小明; LI, Xiao Ming' },

  // Cyrillic
  { _id: 'anc_205', source: SDN_SRC, entity_number: '520', type: 'Individual', programs: 'UKRAINE-EO13661', name: 'KOVALENKO, Oleksandr', addresses: 'Simferopol, region: Crimea', remarks: 'nationality Ukraine; region: Crimea', alt_names: 'Коваленко Олександр' },
  { _id: 'anc_206', source: SSI_SRC, entity_number: '521', type: 'Individual', programs: 'RUSSIA-EO14024', name: 'KUZNETSOV, Dmitry Viktorovich', addresses: 'St. Petersburg, Russian Federation', nationalities: 'RU', alt_names: 'Кузнецов Дмитрий Викторович' },
  { _id: 'anc_207', source: SDN_SRC, entity_number: '522', type: 'Individual', programs: 'RUSSIA-EO14024', name: 'SHCHUKIN, Mikhail', addresses: 'Moscow, Russia', nationalities: 'RU', alt_names: 'Щукин Михаил' },

  // Arabic + Phonetics
  { _id: 'anc_208', source: SDN_SRC, entity_number: '530', type: 'Individual', programs: 'SDGT', name: 'AL-MANSUR, Khalid', addresses: 'Baghdad, Iraq', nationalities: 'IQ', alt_names: 'خالد المنصور' },
  { _id: 'anc_209', source: SDN_SRC, entity_number: '531', type: 'Individual', programs: 'SYRIA', name: 'YUSUF, Tariq', addresses: 'Damascus, Syria', nationalities: 'SY', alt_names: 'IUSUF, Tariq; طارق يوسف' },
  { _id: 'anc_210', source: SDN_SRC, entity_number: '532', type: 'Individual', programs: 'SDGT', name: 'HASSAN, Abdullah', addresses: 'Sanaa, Yemen', nationalities: 'YE', alt_names: 'عبدالله حسن' },

  // Hangul (DPRK / ROK names)
  { _id: 'anc_211', source: SDN_SRC, entity_number: '540', type: 'Individual', programs: 'DPRK3', name: 'KIM, Cholsu', addresses: 'Pyongyang, Korea, North', nationalities: 'KP', alt_names: '김철수; KIM, Cheolsu' },
  { _id: 'anc_212', source: SDN_SRC, entity_number: '541', type: 'Individual', programs: 'DPRK3', name: 'PARK, Jihun', addresses: 'Pyongyang, North Korea', remarks: 'nationality Korea, North', alt_names: '박지훈; PAK, Jihun' },

  // Kana (Japanese Hepburn)
  { _id: 'anc_213', source: EL_SRC, entity_number: '', type: '', programs: '', name: 'TANAKA, Kenji', addresses: 'Tokyo, JP', alt_names: 'タナカ ケンジ; 田中 健二' },
  { _id: 'anc_214', source: DPL_SRC, entity_number: '', type: '', programs: '', name: 'SATO, Taro', addresses: 'Osaka, JP', alt_names: 'さとう たろう' },

  // Particles & Noise-word edge cases
  { _id: 'anc_215', source: SDN_SRC, entity_number: '550', type: 'Individual', programs: 'SDNT', name: 'DE LA CRUZ, Juan', addresses: 'Caracas, Venezuela', nationalities: 'VE', alt_names: 'CRUZ, Juan De La' },
  { _id: 'anc_216', source: SDN_SRC, entity_number: '551', type: 'Individual', programs: 'SDGT', name: 'LE, Van An', addresses: 'Hanoi, Vietnam', nationalities: 'VN' },
  { _id: 'anc_217', source: SDN_SRC, entity_number: '552', type: 'Individual', programs: 'SDGT', name: 'VAN DE LA CO, Pieter', addresses: 'Rangoon, Burma', nationalities: 'MM' },
  { _id: 'anc_218', source: SDN_SRC, entity_number: '553', type: 'Entity', programs: 'IRAN', name: 'PARS AEROSPACE HOLDING CO.', addresses: 'Tehran, Iran', alt_names: 'PARS AEROSPACE GROUP LLC' },

  // Vessels / Aircraft / Unverified List (must be filtered out by CslReader)
  { _id: 'skip_v1', source: SDN_SRC, entity_number: '9901', type: 'Vessel', programs: 'DPRK', name: 'SEA STAR', addresses: 'KP' },
  { _id: 'skip_a1', source: SDN_SRC, entity_number: '9902', type: 'Aircraft', programs: 'IRAN', name: 'EP-MNA', addresses: 'IR' },
  { _id: 'skip_u1', source: UVL_SRC, entity_number: '', type: '', programs: '', name: 'EXPORT ONLY CO, "BIG" LTD', addresses: 'Somewhere, RU' },
];

function CONS_SRC() {
  return NS_SRC;
}

// ---------------------------------------------------------------------------
// Synthetic Vocabulary Pools for 15,000-entry Mock CSL
// ---------------------------------------------------------------------------
const LATIN_FIRST = [
  'Aleksandr', 'Alexei', 'Andrei', 'Anton', 'Artem', 'Bogdan', 'Boris', 'Carlos', 'Diego', 'Dmitry',
  'Eduardo', 'Elena', 'Emilio', 'Enrique', 'Evgeny', 'Farid', 'Fernando', 'Gabriel', 'Georgy', 'Hassan',
  'Hector', 'Ibrahim', 'Igor', 'Ilya', 'Irina', 'Ivan', 'Javier', 'Jürgen', 'Karim', 'Kirill',
  'Konstantin', 'Łukasz', 'Mahmoud', 'Maksim', 'Marco', 'Maria', 'Mateo', 'Mikhail', 'Mohamed', 'Nadia',
  'Nikolai', 'Oleg', 'Olga', 'Omar', 'Pavel', 'Pedro', 'Rafael', 'Rashid', 'Roman', 'Ruslan',
  'Said', 'Sergei', 'Søren', 'Svetlana', 'Tariq', 'Tatiana', 'Vadim', 'Valery', 'Viktor', 'Vladimir',
  'Youssef', 'Yuri', 'Zainab', 'Çağlar', 'İbrahim', 'José', 'Sofía', 'Andrés', 'Raúl', 'Tomás',
];

const LATIN_LAST = [
  'Abadi', 'Abdullah', 'Ahmadi', 'Al-Amri', 'Al-Harbi', 'Al-Khatib', 'Al-Mansoor', 'Al-Rashid', 'Alvarez', 'Andreev',
  'Belov', 'Bogdanov', 'Castillo', 'Chernov', 'Danilov', 'Delgado', 'Egorov', 'Fedorov', 'Fernandez', 'Frolov',
  'Galkin', 'García', 'Golubev', 'Gomez', 'Gusev', 'Haddad', 'Hashemi', 'Hernandez', 'Ibragimov', 'Ivanov',
  'Jafari', 'Kalinina', 'Karimi', 'Kazakov', 'Khasanov', 'Kiselev', 'Kozlov', 'Kravchenko', 'Kuzmin', 'Lebedev',
  'Lopez', 'Makarov', 'Mamedov', 'Medvedev', 'Mendoza', 'Morozov', 'Müller', 'Nazarov', 'Nikitin', 'Nikolaev',
  'Novikov', 'Orlov', 'Østergaard', 'Pavlov', 'Popov', 'Rahimi', 'Ramirez', 'Reyes', 'Romanov', 'Şahin',
  'Salazar', 'Semenov', 'Smirnov', 'Sokolov', 'Solovyov', 'Stepanov', 'Tarasov', 'Vasiliev', 'Volkov', 'Żółć',
];

const CJK_SURNAMES = [
  ['ZHANG', '张'], ['WANG', '王'], ['LI', '李'], ['LIU', '刘'], ['CHEN', '陈'], ['YANG', '杨'], ['HUANG', '黄'], ['ZHAO', '赵'],
  ['WU', '吴'], ['ZHOU', '周'], ['XU', '徐'], ['SUN', '孙'], ['MA', '马'], ['ZHU', '朱'], ['HU', '胡'], ['GUO', '郭'],
  ['HE', '何'], ['GAO', '高'], ['LIN', '林'], ['LUO', '罗'], ['ZHENG', '郑'], ['LIANG', '梁'], ['XIE', '谢'], ['SONG', '宋'],
];
const CJK_GIVEN = [
  ['Wei', '伟'], ['Fang', '芳'], ['Min', '敏'], ['Jing', '静'], ['Qiang', '强'], ['Lei', '磊'], ['Jun', '军'], ['Yang', '洋'],
  ['Yong', '勇'], ['Yan', '艳'], ['Jie', '杰'], ['Tao', '涛'], ['Ming', '明'], ['Chao', '超'], ['Gang', '刚'], ['Ping', '平'],
  ['Hua', '华'], ['Peng', '鹏'], ['Fei', '飞'], ['Xin', '鑫'], ['Bo', '波'], ['Bin', '斌'], ['Yu', '宇'], ['Kai', '凯'],
];

const CYRILLIC_PAIRS = [
  ['VOLKOV, Sergei', 'Волков Сергей'], ['SMIRNOV, Alexei', 'Смирнов Алексей'], ['SOKOLOV, Pavel', 'Соколов Павел'],
  ['MOROZOV, Andrei', 'Морозов Андрей'], ['LEBEDEV, Anton', 'Лебедев Антон'], ['NOVIKOV, Oleg', 'Новиков Олег'],
  ['KOZLOV, Dmitry', 'Козлов Дмитрий'], ['ORLOV, Viktor', 'Орлов Виктор'], ['POPOV, Nikolai', 'Попов Николай'],
  ['EGOROV, Mikhail', 'Егоров Михаил'], ['STEPANOV, Igor', 'Степанов Игорь'], ['NIKITIN, Roman', 'Никитин Роман'],
];

const ARABIC_PAIRS = [
  ['AL-ZAHRANI, Nasser', 'ناصر الزهراني'], ['AL-QURESHI, Faisal', 'فيصل القرشي'], ['IBRAHIM, Mustafa', 'مصطفى إبراهيم'],
  ['MAHMUD, Samir', 'سمير محمود'], ['KHALIL, Karim', 'كريم خليل'], ['SULEIMAN, Omar', 'عمر سليمان'],
  ['FAROUK, Adel', 'عادل فاروق'], ['NASSER, Walid', 'وليد ناصر'], ['SALEH, Jamal', 'جمال صالح'],
];

const HANGUL_PAIRS = [
  ['KIM, Minjun', '김민준'], ['LEE, Seojun', '이서준'], ['PARK, Doyun', '박도윤'], ['CHOI, Jiho', '최지호'],
  ['JUNG, Hajun', '정하준'], ['KANG, Eunwoo', '강은우'], ['CHO, Yeojin', '조여진'], ['YOON, Seoyeon', '윤서연'],
];

const KANA_PAIRS = [
  ['YAMADA, Hanako', 'ヤマダ ハナコ'], ['SUZUKI, Ichiro', 'スズキ イチロウ'], ['TAKAHASHI, Kenta', 'タカハシ ケンタ'],
  ['WATANABE, Yumi', 'ワタナベ ユミ'], ['ITO, Masashi', 'イトウ マサシ'], ['NAKAMURA, Akira', 'ナカムラ アキラ'],
];

const ENTITY_PREFIXES = [
  'Vanguard', 'Vertex', 'Horizon', 'Aegis', 'Nautilus', 'Orion', 'Pinnacle', 'Meridian', 'Solstice', 'Zenith',
  'Caspian', 'Eurasia', 'SinoTech', 'Pacific', 'Northern', 'Balkan', 'Levant', 'Khorasan', 'Baltic', 'Delta',
  'Quantum', 'Photonic', 'MicroChip', 'AeroSys', 'CyberCore', 'OmniPort', 'TransLogix', 'NovaTrade', 'Atlas', 'Titan',
];

const ENTITY_NOUNS = [
  'Photonics', 'Microelectronics', 'Aerospace', 'Logistics', 'Semiconductors', 'Telecom', 'Shipping', 'Aviation',
  'Dynamics', 'Precision', 'Instruments', 'Systems', 'Materials', 'Energy', 'Holdings', 'Trading', 'Ventures', 'Robotics',
];

const ENTITY_SUFFIXES = ['LLC', 'Co., Ltd.', 'Inc.', 'GmbH', 'JSC', 'PJSC', 'FZE', 'Pte. Ltd.', 'Corp.', 'S.A.'];

const COUNTRY_VARIANTS = [
  { code: 'RU', names: ['Russia', 'Russian Federation', 'RU'] },
  { code: 'IR', names: ['Iran', 'IR'] },
  { code: 'SY', names: ['Syria', 'SY'] },
  { code: 'KP', names: ['Korea, North', 'North Korea', 'KP'] },
  { code: 'CN', names: ['China', 'CN'] },
  { code: 'BY', names: ['Belarus', 'BY'] },
  { code: 'MM', names: ['Burma', 'Myanmar', 'MM'] },
  { code: 'VE', names: ['Venezuela', 'VE'] },
  { code: 'CU', names: ['Cuba', 'CU'] },
  { code: 'UA', names: ['region: Crimea', 'region: Kherson', 'Ukraine', 'UA'] },
  { code: 'AE', names: ['United Arab Emirates', 'AE'] },
  { code: 'TR', names: ['Turkey', 'Turkiye', 'TR'] },
  { code: 'PK', names: ['Pakistan', 'PK'] },
  { code: 'IQ', names: ['Iraq', 'IQ'] },
  { code: 'YE', names: ['Yemen', 'YE'] },
  { code: 'SD', names: ['Sudan', 'SD'] },
];

const PROGRAMS_BY_LIST = {
  SDN: ['SDGT', 'IRAN', 'SYRIA', 'RUSSIA-EO14024', 'DPRK3', 'CYBER2', 'SDNTK', 'BELARUS'],
  CONS: ['NS-MBS', 'UKRAINE-EO13662', 'CAPTA', 'CMIC-EO13959'],
  EL: ['', 'EAR99'],
  DPL: ['', 'BIS-DPL'],
};

function pick(rng, arr) {
  return arr[Math.floor(rng() * arr.length)];
}

/**
 * Generates a deterministic 15,000-kept-entry mock CSL CSV (plus 120 skipped Vessel/Aircraft/UVL rows).
 * Distribution of kept entries: ~6,500 SDN, ~2,000 CONS, ~4,500 EL, ~2,000 DPL = 15,000 kept entries.
 */
export function buildM3CslCsv() {
  const rng = mulberry32(0x48434d33); // 'HCM3'
  const lines = [CSL_HEADER];
  const countsByList = { SDN: 0, CONS: 0, EL: 0, DPL: 0 };
  let keptEntries = 0;
  let skippedRows = 0;

  for (const row of ANCHOR_CSL_ROWS) {
    lines.push(cslRow(row));
    if (row.type === 'Vessel' || row.type === 'Aircraft' || row.source === UVL_SRC) {
      skippedRows++;
    } else {
      keptEntries++;
      if (row.source === SDN_SRC) countsByList.SDN++;
      else if (row.source === NS_SRC || row.source === SSI_SRC) countsByList.CONS++;
      else if (row.source === EL_SRC) countsByList.EL++;
      else if (row.source === DPL_SRC) countsByList.DPL++;
    }
  }

  // Target kept distribution across 15,000 entries
  const TARGETS = { SDN: 6500, CONS: 2000, EL: 4500, DPL: 2000 };
  const remaining = {
    SDN: TARGETS.SDN - countsByList.SDN,
    CONS: TARGETS.CONS - countsByList.CONS,
    EL: TARGETS.EL - countsByList.EL,
    DPL: TARGETS.DPL - countsByList.DPL,
  };

  const listPlan = [
    ...Array(remaining.SDN).fill('SDN'),
    ...Array(remaining.CONS).fill('CONS'),
    ...Array(remaining.EL).fill('EL'),
    ...Array(remaining.DPL).fill('DPL'),
  ];
  // Deterministic shuffle
  for (let i = listPlan.length - 1; i > 0; i--) {
    const j = Math.floor(rng() * (i + 1));
    [listPlan[i], listPlan[j]] = [listPlan[j], listPlan[i]];
  }

  let seq = 10000;
  for (let idx = 0; idx < listPlan.length; idx++) {
    const list = listPlan[idx];
    seq++;
    const source = list === 'SDN' ? SDN_SRC
      : list === 'CONS' ? (idx % 3 === 0 ? SSI_SRC : NS_SRC)
        : list === 'EL' ? EL_SRC
          : DPL_SRC;

    const isEntity = list === 'EL'
      ? rng() < 0.85
      : list === 'DPL'
        ? rng() < 0.20
        : rng() < 0.35;

    const type = (list === 'EL' || list === 'DPL')
      ? (rng() < 0.65 ? '' : isEntity ? 'Entity' : 'Individual')
      : (isEntity ? 'Entity' : 'Individual');

    const cSpec = pick(rng, COUNTRY_VARIANTS);
    const cLabel = pick(rng, cSpec.names);
    const includeCountry = rng() < 0.82;
    const countryInRemark = includeCountry && rng() < 0.30;

    let name = '';
    const alts = [];
    const tag = `X${String(seq).slice(-4)}`;

    if (isEntity) {
      const p1 = pick(rng, ENTITY_PREFIXES);
      const p2 = pick(rng, ENTITY_NOUNS);
      const suf = pick(rng, ENTITY_SUFFIXES);
      // Include deterministic discriminator tag so random synthetic entries do not collide randomly
      name = `${p1} ${p2} ${tag} ${suf}`;
      if (rng() < 0.42) {
        alts.push(`${p1.toUpperCase()} ${p2.toUpperCase()} ${tag} HOLDINGS`);
      }
      if (rng() < 0.12) {
        alts.push(`公司${seq} ${p1} ${p2} ${tag}`);
      }
    } else {
      const scriptRoll = rng();
      if (scriptRoll < 0.16) {
        // CJK Pinyin + Han alias
        const [snEn, snZh] = pick(rng, CJK_SURNAMES);
        const [gn1En, gn1Zh] = pick(rng, CJK_GIVEN);
        const [gn2En, gn2Zh] = pick(rng, CJK_GIVEN);
        name = `${snEn}, ${gn1En}${gn2En.toLowerCase()} ${tag}`;
        if (rng() < 0.55) alts.push(`${snZh}${gn1Zh}${gn2Zh}`);
        if (rng() < 0.35) alts.push(`${snEn}, ${gn1En} ${gn2En} ${tag}`);
      } else if (scriptRoll < 0.28) {
        // Cyrillic + native alias
        const [lat, cyr] = pick(rng, CYRILLIC_PAIRS);
        name = `${lat} ${tag}`;
        if (rng() < 0.6) alts.push(`${cyr} ${tag}`);
      } else if (scriptRoll < 0.38) {
        // Arabic + native alias
        const [lat, ara] = pick(rng, ARABIC_PAIRS);
        name = `${lat} ${tag}`;
        if (rng() < 0.6) alts.push(`${ara} ${tag}`);
      } else if (scriptRoll < 0.45) {
        // Hangul + native alias
        const [lat, kor] = pick(rng, HANGUL_PAIRS);
        name = `${lat} ${tag}`;
        if (rng() < 0.6) alts.push(`${kor} ${tag}`);
      } else if (scriptRoll < 0.51) {
        // Kana + native alias
        const [lat, kana] = pick(rng, KANA_PAIRS);
        name = `${lat} ${tag}`;
        if (rng() < 0.6) alts.push(`${kana} ${tag}`);
      } else {
        // Latin + diacritics + optional middle name
        const fn = pick(rng, LATIN_FIRST);
        const ln = pick(rng, LATIN_LAST);
        const mid = rng() < 0.35 ? ` ${pick(rng, LATIN_FIRST)}` : '';
        name = `${ln.toUpperCase()}, ${fn}${mid} ${tag}`;
        if (rng() < 0.38) {
          alts.push(`${fn} ${ln} ${tag}`);
        }
      }
    }

    const addresses = includeCountry && !countryInRemark ? `District ${(seq % 40) + 1}, ${cLabel}` : '';
    const nationalities = includeCountry && !isEntity && rng() < 0.4 ? cLabel : '';
    const citizenships = includeCountry && !isEntity && rng() < 0.25 ? cSpec.code : '';
    const places_of_birth = includeCountry && !isEntity && rng() < 0.2 ? `City ${seq % 99}, ${cLabel}` : '';
    const remarks = countryInRemark
      ? `DOB ${1955 + (seq % 45)}; POB Metro, ${cLabel}; ${isEntity ? 'registration country' : 'nationality'}: ${cLabel}.`
      : (rng() < 0.25 ? `DOB ${1960 + (seq % 40)}` : '');

    lines.push(cslRow({
      _id: `syn_${seq}`,
      source,
      entity_number: (list === 'SDN' || list === 'CONS') ? String(seq) : '',
      type,
      programs: pick(rng, PROGRAMS_BY_LIST[list]),
      name,
      addresses,
      remarks,
      alt_names: alts.join('; '),
      citizenships,
      nationalities,
      places_of_birth,
    }));

    keptEntries++;
    countsByList[list]++;

    // Periodically sprinkle realistic skipped Vessel/Aircraft/UVL rows (117 additional skipped = 120 total)
    if (idx % 128 === 64 && skippedRows < 120) {
      skippedRows++;
      const kind = skippedRows % 3;
      if (kind === 0) {
        lines.push(cslRow({ _id: `skip_v_${seq}`, source: SDN_SRC, entity_number: String(500000 + seq), type: 'Vessel', programs: 'DPRK', name: `MV SHADOW ${seq}`, addresses: 'KP' }));
      } else if (kind === 1) {
        lines.push(cslRow({ _id: `skip_a_${seq}`, source: SDN_SRC, entity_number: String(600000 + seq), type: 'Aircraft', programs: 'IRAN', name: `EP-${seq}`, addresses: 'IR' }));
      } else {
        lines.push(cslRow({ _id: `skip_u_${seq}`, source: UVL_SRC, entity_number: '', type: '', programs: '', name: `UNVERIFIED CARGO ${seq} LTD`, addresses: 'CN' }));
      }
    }
  }

  const csvText = lines.join('\n') + '\n';
  return {
    csvText,
    meta: {
      totalCsvRows: lines.length - 1,
      keptEntries,
      skippedRows,
      countsByList,
      csvBytes: Buffer.byteLength(csvText, 'utf8'),
    },
  };
}

// ---------------------------------------------------------------------------
// 300-Creator Screening Batch
// ---------------------------------------------------------------------------
export function buildM3CreatorBatch() {
  const rng = mulberry32(0x43524533); // 'CRE3'
  const creators = [];
  let idx = 0;
  const push = (category, legalName, countries, opts = {}) => {
    idx++;
    creators.push({
      id: `cr_${String(idx).padStart(3, '0')}`,
      category,
      legalName,
      localName: opts.localName || null,
      names: opts.names || (opts.localName ? [legalName, opts.localName] : [legalName]),
      countries,
      etype: opts.etype || 'individual',
    });
  };

  // 1. Exact matches (25): mix of review (matching country) & logged (different/missing country)
  const exactCases = [
    ['John Smith', ['SY'], 'individual'],
    ['John Smith', ['GB'], 'individual'],
    ['Mohamed Ali', ['EG'], 'individual'],
    ['Mohamed Ali', ['US'], 'individual'],
    ['Wang Wei', ['CN'], 'individual'],
    ['Wang Wei', ['SG'], 'individual'],
    ['Ivan Sergeyevich Petrov', ['RU'], 'individual'],
    ['Maria Elena Garcia', ['ES'], 'individual'],
    ['Anna Kovacs', ['HU'], 'individual'],
    ['Anna Kovacs', ['GB'], 'individual'],
    ['Lukasz Zolc', ['BY'], 'individual'],
    ['Soren Ostergaard', ['IR'], 'individual'],
    ['Caglar Sahin', ['TR'], 'individual'],
    ['Jurgen Weiss Muller', ['DE'], 'individual'],
    ['Oleksandr Kovalenko', ['UA'], 'individual'],
    ['Dmitry Viktorovich Kuznetsov', ['RU'], 'individual'],
    ['Mikhail Shchukin', ['RU'], 'individual'],
    ['Khalid Al-Mansur', ['IQ'], 'individual'],
    ['Tariq Yusuf', ['SY'], 'individual'],
    ['Abdullah Hassan', ['YE'], 'individual'],
    ['Cholsu Kim', ['KP'], 'individual'],
    ['Jihun Park', ['KP'], 'individual'],
    ['Kenji Tanaka', ['JP'], 'individual'],
    ['Taro Sato', ['JP'], 'individual'],
    ['Acme Trading', ['AE'], 'entity'],
  ];
  for (const [n, c, et] of exactCases) push('exact_match', n, c, { etype: et });

  // 2. Fuzzy Jaro-Winkler typos & phonetic matches (30)
  const fuzzyCases = [
    ['John Smythe', ['SY']],
    ['Mohammed Ali', ['EG']],
    ['Ivan Petroff', ['RU']],
    ['Tariq Iusuf', ['SY']],
    ['San Chang', ['CN']],
    ['José García', ['ES']],
    ['Łukasz Żółć', ['BY']],
    ['Søren Østergaard', ['IR']],
    ['Çağlar Şahin', ['TR']],
    ['Jürgen Müller', ['DE']],
    ['Oleksander Kovalenko', ['UA']],
    ['Dmitri Kuznetsov', ['RU']],
    ['Mihail Shchukin', ['RU']],
    ['Khaled Al-Mansour', ['IQ']],
    ['Abdollah Hassan', ['YE']],
    ['Cheolsu Kim', ['KP']],
    ['Jihun Pak', ['KP']],
    ['Ming Hua Chen', ['CN']],
    ['Xiao Ming Li', ['CN']],
    ['Alexandr Kovalenko', ['UA']],
    ['Mohamad Ali', ['EG']],
    ['Smythe John', ['SY']],
    ['Petroff Ivan', ['RU']],
    ['Kovacs Anna', ['HU']],
    ['Kuznetsov Dmitri', ['RU']],
    ['Shchukin Mihail', ['RU']],
    ['Al Mansur Khald', ['IQ']],
    ['Yusuf Tarek', ['SY']],
    ['Hassan Abdallah', ['YE']],
    ['Tanaka Kenjy', ['JP']],
  ];
  for (const [n, c] of fuzzyCases) push('fuzzy_typo_phonetic', n, c);

  // 3. Transliterated CJK / Cyrillic / Arabic / Hangul / Kana creators (35)
  const translitCases = [
    ['Wei Wang', '王伟', ['CN']],
    ['Minghua Chen', '陈明华', ['CN']],
    ['San Zhang', '张三', ['CN']],
    ['Xiaoming Li', '李小明', ['CN']],
    ['Ivan Petrov', 'Петров Иван Сергеевич', ['RU']],
    ['Oleksandr Kovalenko', 'Коваленко Олександр', ['UA']],
    ['Dmitry Kuznetsov', 'Кузнецов Дмитрий Викторович', ['RU']],
    ['Mikhail Shchukin', 'Щукин Михаил', ['RU']],
    ['Bashar Assad', 'بشار حافظ الأسد', ['SY']],
    ['Khalid Al-Mansur', 'خالد المنصور', ['IQ']],
    ['Tariq Yusuf', 'طارق يوسف', ['SY']],
    ['Abdullah Hassan', 'عبدالله حسن', ['YE']],
    ['Cholsu Kim', '김철수', ['KP']],
    ['Jihun Park', '박지훈', ['KP']],
    ['Kenji Tanaka', 'タナカ ケンジ', ['JP']],
    ['Taro Sato', 'さとう たろう', ['JP']],
    // Local script differs or creator only provides native localName alongside clean English alias
    ['Jason Wang', '张伟', ['US']],
    ['Kevin Chen', '陈明华', ['CN']],
    ['Alex Petrov', 'Петров Иван', ['GB']],
    ['David Kim', '김철수', ['KR']],
    ['Ken Tanaka', 'タナカ ケンジ', ['US']],
    ['Samir Hassan', 'عبدالله حسن', ['CA']],
    ['Hanako Yamada', 'ヤマダ ハナコ', ['JP']],
    ['Ichiro Suzuki', 'スズキ イチロウ', ['JP']],
    ['Minjun Kim', '김민준', ['KR']],
    ['Seojun Lee', '이서준', ['KR']],
    ['Nasser Al-Zahrani', 'ناصر الزهراني', ['SA']],
    ['Mustafa Ibrahim', 'مصطفى إبراهيم', ['EG']],
    ['Sergei Volkov', 'Волков Сергей', ['RU']],
    ['Alexei Smirnov', 'Смирнов Алексей', ['RU']],
    ['Pavel Sokolov', 'Соколов Павел', ['RU']],
    ['Andrei Morozov', 'Морозов Андрей', ['RU']],
    ['Yumi Watanabe', 'ワタナベ ユミ', ['JP']],
    ['Akira Nakamura', 'ナカムラ アキラ', ['JP']],
    ['Doyun Park', '박도윤', ['KR']],
  ];
  for (const [lat, loc, c] of translitCases) {
    push('translit_non_latin', lat, c, { localName: loc, names: [lat, loc] });
  }

  // 4. Particle & noise-word variants (25)
  const particleCases = [
    ['Bashar Assad', ['SY']],
    ['Dr. John Smith Jr', ['SY']],
    ['Mr. Mohamed Ali', ['EG']],
    ['Juan De La Cruz', ['VE']],
    ['Juan Cruz', ['VE']],
    ['Le Van An', ['VN']],
    ['Van An Le', ['VN']],
    ['Pieter Van De La Co', ['MM']],
    ['Shenzhen Example Photonics Technology Limited', ['CN']],
    ['Prof. Ivan Sergeyevich Petrov', ['RU']],
    ['Sheikh Abdullah Hassan', ['YE']],
    ['Haji Khalid Al-Mansur', ['IQ']],
    ['Mrs. Maria Elena Garcia', ['ES']],
    ['Ms. Anna Kovacs', ['HU']],
    ['Dr. Wei Wang', ['CN']],
    ['Acme Trading Limited', ['AE'], 'entity'],
    ['Pars Aerospace Holding Corporation', ['IR'], 'entity'],
    ['Pars Aerospace Group Co.', ['IR'], 'entity'],
    ['Shenzhen Example Photonics Tech', ['CN']],
    ['Sir John Smith', ['GB']],
    ['Al-Mansur Khalid', ['IQ']],
    ['De La Cruz Juan', ['VE']],
    ['Minghua Chen Corp', ['CN']],
    ['John William Edward Henry Smith', ['IR']],
    ['Ivan Petrov Co', ['RU']],
  ];
  for (const [n, c, et] of particleCases) push('particle_noise_variant', n, c, { etype: et || 'individual' });

  // 5. Country-filtered & negative edge cases (25) — should mostly be 0 matches or strictly logged/filtered
  const edgeCases = [
    ['Jon Smith', ['SY']], // short word Jon !== John -> 0
    ['John Smithson', ['SY']], // Smithson vs Smith -> 0
    ['John Smith', ['IR']], // against anchor 109 (4+ tokens) -> 0 (note: also hits anchor 101 as logged because SY != IR)
    ['Hamad', ['PS']], // 1-word fuzzy Hamad vs HAMAS -> 0
    ['Wei', ['CN']], // 1-word < 4 chars -> 0
    ['Acme Trading', ['AE']], // individual creator against entity-only SDN 106 -> 0
    ['Hamas', ['PS']], // individual vs entity-only SDN 107 -> 0
    ['Wei Zhang', ['CN']], // non-matching common name -> 0
    ['De La', ['VE']], // pure particles -> 0
    ['Van De', ['MM']], // pure particles -> 0
    ['John', ['SY']], // 1-word against 2-word -> 0
    ['Smith', ['SY']], // 1-word against 2-word -> 0
    ['Li Wang', ['GB']], // common name not in list -> 0
    ['James Smith', ['GB']], // non-matching first name -> 0
    ['Michael Brown', ['US']],
    ['David Wilson', ['CA']],
    ['Ahmed Hassan', ['GB']],
    ['Mohammed Khan', ['GB']],
    ['Ivan Ivanov', ['RU']],
    ['Maria Garcia', ['ES']], // anchor 105 has no countries -> logged
    ['Wang Wei', ['GB', 'CN']], // multi-country -> review
    ['Chen Minghua', ['US', 'CN']], // DPL 'any' hits individual -> review
    ['Shenzhen Example Photonics Technology Co Ltd', ['US', 'CN']], // EL 'any' hits individual -> review
    ['Hamas', ['PS'], 'entity'], // entity exact 1-word -> logged (no country)
    ['Pars Aerospace', ['IR'], 'entity'], // entity covering >=50% of 4 words -> 0 (2/4=0.5, wait noise stripped: pars aerospace vs pars aerospace -> 1!)
  ];
  for (const [n, c, et] of edgeCases) push('edge_country_filter', n, c, { etype: et || 'individual' });

  // 6. Clean creators (160) — realistic game studio / indie creator names with zero list hits
  const CLEAN_FIRST = [
    'Oliver', 'Emma', 'Liam', 'Sophia', 'Noah', 'Mia', 'Ethan', 'Amelia', 'Lucas', 'Harper',
    'Mason', 'Evelyn', 'Logan', 'Abigail', 'Caleb', 'Chloe', 'Nathan', 'Grace', 'Owen', 'Hannah',
    'Julian', 'Aria', 'Dylan', 'Scarlett', 'Felix', 'Zoe', 'Leo', 'Nora', 'Hugo', 'Claire',
    'Theo', 'Ruby', 'Jasper', 'Alice', 'Soren', 'Maya', 'Kai', 'Eleanor', 'Arthur', 'Iris',
  ];
  const CLEAN_LAST = [
    'Harrington', 'Whitaker', 'Kensington', 'Merriweather', 'Ashworth', 'Beaumont', 'Calloway', 'Davenport',
    'Ellsworth', 'Fairbanks', 'Gallagher', 'Hawthorne', 'Kincaid', 'Lancaster', 'MacAllister', 'Northrop',
    'Pemberton', 'Quimby', 'Redmond', 'Sanderson', 'Thatcher', 'Underwood', 'Vanderbilt', 'Wakefield',
    'Yarborough', 'Zimmerman', 'Blackwood', 'Caldwell', 'Donovan', 'Everett', 'Fitzgerald', 'Greenwood',
  ];
  const CLEAN_CC = ['US', 'GB', 'CA', 'AU', 'DE', 'FR', 'JP', 'KR', 'NL', 'SE', 'NO', 'BR', 'ES', 'PL', 'SG', 'NZ'];

  while (creators.length < 300) {
    const f = pick(rng, CLEAN_FIRST);
    const l = pick(rng, CLEAN_LAST);
    const cc = [pick(rng, CLEAN_CC)];
    if (rng() < 0.2) cc.push(pick(rng, CLEAN_CC));
    push('clean_creator', `${f} ${l}`, [...new Set(cc)]);
  }

  return creators;
}

// ---------------------------------------------------------------------------
// Ported Reference Test Vectors (from origin/main:tests/sanctions.mjs)
// ---------------------------------------------------------------------------
export function getSanctionsTestVectors() {
  const q = (v) => (v == null ? '-0- ' : `"${v}"`);
  function ofacFiles(entries) {
    const prim = entries.map((e) => [e.id, q(e.name), e.type === 'entity' ? '-0- ' : q(e.type), q(e.program || 'SDGT'), '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', '-0- ', q(e.remarks)].join(',')).join('\r\n') + '\r\n\u001a';
    let k = 1;
    const alt = entries.flatMap((e) => (e.aliases || []).map((a) => [e.id, k++, q('aka'), q(a), '-0- '].join(','))).join('\r\n');
    const add = entries.flatMap((e) => (e.countries || []).map((c) => [e.id, k++, '-0- ', q('Somewhere'), q(c), '-0- '].join(','))).join('\r\n');
    return { prim, alt, add };
  }

  const BASE = [
    { id: 101, name: 'SMITH, John', type: 'individual', remarks: 'DOB 01 Jan 1970; nationality Syria; Gender Male.', countries: ['Syria'] },
    { id: 102, name: 'ALI, Mohamed', type: 'individual', remarks: 'DOB 1965; POB Cairo, Egypt; nationality Egypt.', countries: [] },
    { id: 103, name: 'WANG, Wei', type: 'individual', remarks: 'citizen China.', countries: ['China'] },
    { id: 104, name: 'PETROV, Ivan Sergeyevich', type: 'individual', remarks: 'DOB 12 Mar 1975; nationality Russia.', countries: ['Russia'], aliases: ['PETROFF, Ivan'] },
    { id: 105, name: 'GARCIA, Maria Elena', type: 'individual', remarks: null, countries: [] },
    { id: 106, name: 'ACME TRADING LLC', type: 'entity', remarks: null, countries: ['United Arab Emirates'] },
    { id: 107, name: 'HAMAS', type: 'entity', remarks: null, countries: [] },
  ];

  const cslRows = [
    { _id: 'a1', source: SDN_SRC, entity_number: '101', type: 'Individual', programs: 'SDGT; SYRIA', name: 'SMITH, John', addresses: 'Street 1, Damascus, , SY', alt_names: 'SMYTHE, John', citizenships: 'SY', remarks: 'DOB 1970' },
    { _id: 'a2', source: SDN_SRC, entity_number: '103', type: 'Individual', name: 'WANG, Wei', addresses: 'Beijing, CN', nationalities: 'CN' },
    { _id: 'a3', source: SDN_SRC, entity_number: '109', type: 'Vessel', name: 'SEA STAR' },
    { _id: 'b1', source: EL_SRC, entity_number: '', type: '', name: 'Shenzhen Example Photonics Technology Co., Ltd.', addresses: 'No. 8 Road, Nanshan District, Shenzhen, Guangdong, CN' },
    { _id: 'b2', source: DPL_SRC, entity_number: '', type: '', name: 'CHEN, Minghua', addresses: 'Room 5, Futian, Shenzhen, CN' },
    { _id: 'b3', source: UVL_SRC, entity_number: '', type: '', name: 'EXPORT ONLY CO, "BIG" LTD', addresses: 'Somewhere, RU' },
    { _id: 'n1', source: NS_SRC, entity_number: '800001', type: 'Entity', name: 'QZXNONSDN1 BANK' },
  ];
  const smallCslCsv = [CSL_HEADER, ...cslRows.map(cslRow)].join('\n') + '\n';

  return {
    nameScoreCases: [
      { a: 'John Smith', b: 'SMITH, John', op: 'eq', expected: 1 },
      { a: 'José García', b: 'GARCIA, Jose', op: 'eq', expected: 1 },
      { a: 'Mohammed Ali', b: 'ALI, Mohamed', op: 'gte', expected: 0.95, note: 'transliteration' },
      { a: 'Bashar Assad', b: 'AL-ASSAD, Bashar Hafez', op: 'gte', expected: 0.95, note: 'particle and missing middle name' },
      { a: 'Jon Smith', b: 'SMITH, John', op: 'eq', expected: 0, note: 'short words must be equal' },
      { a: 'John Smithson', b: 'SMITH, John', op: 'eq', expected: 0 },
      { a: 'John Smith', b: 'SMITH, John William Edward Henry', op: 'eq', expected: 0, note: 'covers less than half of listed name' },
      { a: 'Hamas', b: 'HAMAS', op: 'eq', expected: 1, note: 'one word: only the same word' },
      { a: 'Hamad', b: 'HAMAS', op: 'eq', expected: 0, note: 'one word is never fuzzy' },
      { a: 'Wei', b: 'WANG, Wei', op: 'eq', expected: 0, note: 'one word against two' },
    ],
    remarkCountriesCases: [
      { remarks: 'DOB 1970; POB Damascus, Syria; nationality Korea, North; citizen Iran.', expected: ['IR', 'KP', 'SY'] },
    ],
    countryCodeCases: [
      { name: 'Russia', expected: 'RU' },
      { name: 'Burma', expected: 'MM' },
      { name: 'United Kingdom', expected: 'GB' },
      { name: 'Congo, Democratic Republic of the', expected: 'CD' },
      { name: 'region: Crimea', expected: 'UA' },
      { name: 'Atlantis', expected: null },
    ],
    ofacBaseFiles: ofacFiles(BASE),
    ofacScreenCases: [
      { name: 'John Smith', countries: ['GB'], etype: 'individual', expectedCount: 1, expectedLevel: 'logged' },
      { name: 'Mohamed Ali', countries: ['US'], etype: 'individual', expectedCount: 1, expectedLevel: 'logged' },
      { name: 'Wang Wei', countries: ['GB', 'SG'], etype: 'individual', expectedCount: 1, expectedLevel: 'logged' },
      { name: 'Maria Elena Garcia', countries: ['ES'], etype: 'individual', expectedCount: 1, expectedLevel: 'logged' },
      { name: 'Ivan Petroff', countries: ['DE'], etype: 'individual', expectedCount: 1, expectedLevel: 'logged' },
      { name: 'John Smith', countries: ['SY'], etype: 'individual', expectedCount: 1, expectedLevel: 'review' },
      { name: 'Mohamed Ali', countries: ['EG'], etype: 'individual', expectedCount: 1, expectedLevel: 'review' },
      { name: 'Wang Wei', countries: ['GB', 'CN'], etype: 'individual', expectedCount: 1, expectedLevel: 'review' },
      { name: 'Ivan Petroff', countries: ['RU'], etype: 'individual', expectedCount: 1, expectedLevel: 'review' },
      { name: 'Maria Garcia', countries: ['ES'], etype: 'individual', expectedCount: 1, expectedLevel: 'logged' },
      { name: 'Wei Zhang', countries: ['CN'], etype: 'individual', expectedCount: 0 },
      { name: 'Acme Trading', countries: ['AE'], etype: 'entity', expectedCount: 1, expectedLevel: 'review' },
      { name: 'Acme Trading', countries: ['AE'], etype: 'individual', expectedCount: 0 },
    ],
    commonNamesLoggedOnly: [
      'James Smith', 'Michael Brown', 'David Wilson', 'Wei Wang', 'Li Wang', 'Mohammed Khan',
      'Ahmed Hassan', 'Maria Garcia', 'Anna Kovacs', 'Ivan Ivanov', 'John Smith Jr', 'Ali Mohamed Hassan',
    ],
    csvParseVectors: {
      ofacEdgeCsv: '36,"AEROCARIBBEAN AIRLINES",-0- ,"CUBA",-0- \r\n173,"ANGLO-CARIBBEAN CO., LTD.",-0- ,"CUBA",-0- \r\n\u001a',
      expectedRow1Slice3: ['173', 'ANGLO-CARIBBEAN CO., LTD.', ''],
      vesselFilterFiles: ofacFiles([
        { id: 1, name: 'SEA STAR', type: 'vessel' },
        { id: 2, name: 'DOE, Jane', type: 'individual', aliases: ['DOE, Janet'] },
      ]),
      expectedVesselFilteredEntries: 1,
      expectedVesselFilteredNames: ['DOE, Jane', 'DOE, Janet'],
      chunkedCsvText: 'a,"b, ""c""",d\r\n"x\ny",2,3\r\n\u001a',
      chunkPieceSizes: [1, 2, 3, 5, 8],
      expectedChunkedRows: [['a', 'b, "c"', 'd'], ['x\ny', '2', '3']],
    },
    cslVectors: {
      smallCslCsv,
      expectedRows: {
        'SMYTHE, John': { uid: 'SDN:101', list: 'SDN', etype: 'individual', countries: 'SY', primary: 'SMITH, John', programs: 'SDGT, SYRIA' },
        'WANG, Wei': { countries: 'CN' },
        'Shenzhen Example Photonics Technology Co., Ltd.': { uid: 'EL:b1', list: 'EL', etype: 'any', countries: 'CN', primary: 'Shenzhen Example Photonics Technology Co., Ltd.', programs: '' },
        'CHEN, Minghua': { list: 'DPL' },
        'QZXNONSDN1 BANK': { list: 'CONS' },
      },
      excludedNames: ['SEA STAR', 'EXPORT ONLY CO, "BIG" LTD'],
      screenCases: [
        { name: 'John Smythe', countries: ['SY'], etype: 'individual', expectedLevel: 'review', expectedList: 'SDN' },
        { name: 'Minghua Chen', countries: ['GB'], etype: 'individual', expectedLevel: 'logged', expectedList: 'DPL' },
        { name: 'Minghua Chen', countries: ['CN'], etype: 'individual', expectedLevel: 'review', expectedList: 'DPL' },
        { name: 'Shenzhen Example Photonics Technology Limited', countries: ['CN'], etype: 'individual', expectedLevel: 'review', expectedList: 'EL' },
        { name: 'QZXNONSDN1 BANK', countries: ['GB'], etype: 'individual', expectedCount: 0 },
        { name: 'Wei Chen', countries: ['CN'], etype: 'individual', expectedCount: 0 },
      ],
    },
    transliterationInputs: [
      '王伟',
      '陈明华',
      '张三',
      '김철수',
      '박지훈',
      'タナカ ケンジ',
      'さとう たろう',
      'Петров Иван Сергеевич',
      'Коваленко Олександр',
      'بشار حافظ الأسد',
      'خالد المنصور',
      'Γεώργιος Παπαδόπουλος',
    ],
  };
}

// ---------------------------------------------------------------------------
// Materialize Corpus to %TEMP%\hc-m3-corpus\
// ---------------------------------------------------------------------------
export function ensureM3Corpus({ force = false } = {}) {
  mkdirSync(CORPUS_DIR, { recursive: true });
  const cslPath = join(CORPUS_DIR, 'csl-15000.csv');
  const batchPath = join(CORPUS_DIR, 'batch-300.json');
  const vectorsPath = join(CORPUS_DIR, 'sanctions-vectors.json');
  const metaPath = join(CORPUS_DIR, 'corpus-meta.json');

  const allExist = existsSync(cslPath) && existsSync(batchPath) && existsSync(vectorsPath) && existsSync(metaPath);
  if (!force && allExist) {
    const meta = JSON.parse(readFileSync(metaPath, 'utf8'));
    if (meta.version === 1 && meta.csl?.keptEntries === 15000 && meta.batchCount === 300) {
      return {
        corpusDir: CORPUS_DIR,
        cslPath,
        batchPath,
        vectorsPath,
        metaPath,
        meta,
        csvText: readFileSync(cslPath, 'utf8'),
        batch: JSON.parse(readFileSync(batchPath, 'utf8')),
        vectors: JSON.parse(readFileSync(vectorsPath, 'utf8')),
      };
    }
  }

  const csl = buildM3CslCsv();
  const batch = buildM3CreatorBatch();
  const vectors = getSanctionsTestVectors();

  const cslSha256 = createHash('sha256').update(csl.csvText, 'utf8').digest('hex');
  const batchJson = JSON.stringify(batch, null, 2) + '\n';
  const vectorsJson = JSON.stringify(vectors, null, 2) + '\n';
  const meta = {
    version: 1,
    csl: { ...csl.meta, sha256: cslSha256 },
    batchCount: batch.length,
    batchByCategory: batch.reduce((acc, c) => {
      acc[c.category] = (acc[c.category] || 0) + 1;
      return acc;
    }, {}),
  };

  writeFileSync(cslPath, csl.csvText, 'utf8');
  writeFileSync(batchPath, batchJson, 'utf8');
  writeFileSync(vectorsPath, vectorsJson, 'utf8');
  writeFileSync(metaPath, JSON.stringify(meta, null, 2) + '\n', 'utf8');

  return {
    corpusDir: CORPUS_DIR,
    cslPath,
    batchPath,
    vectorsPath,
    metaPath,
    meta,
    csvText: csl.csvText,
    batch,
    vectors,
  };
}

if (process.argv[1] && process.argv[1].endsWith('m3-corpus.mjs')) {
  const force = process.argv.includes('--force');
  const t0 = performance.now();
  const res = ensureM3Corpus({ force });
  console.log(`M3 corpus ready at ${res.corpusDir} in ${(performance.now() - t0).toFixed(1)} ms`);
  console.log(JSON.stringify(res.meta, null, 2));
}
