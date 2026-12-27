/**
 * @fileoverview Language values as the store, the filters and the transcripts compare them: a
 * tag in one form, with a name, or a three-letter code that has a shorter one, as the
 * two-letter code most feeds use. Publishers write all three, and so do callers. Both tables
 * are written out, because `Intl` knows other codes and other names on Bun than on Node, and
 * both have to build the same store.
 * @module services/text/language-names
 */

import { foldKey } from './normalize.js';

/** ISO 639-2 and 639-3 codes, each followed by its two-letter one. */
const THREE_TO_TWO_LETTERS: ReadonlyMap<string, string> = new Map(
  'aaraa abkab afraf akaak albsq amham araar argan armhy asmas avaav aveae aymay azeaz bakba bambm baqeu belbe benbn bisbi bodbo bosbs brebr bulbg burmy catca cescs chach chece chizh chucu chvcv cmnzh corkw cosco crecr cymcy czecs danda deude divdv dutnl dzodz ellel engen epoeo estet euseu eweee faofo fasfa fijfj finfi frafr frefr fryfy fulff geoka gerde glagd glega glggl glvgv greel grngn gujgu hatht hauha hebhe herhz hinhi hmoho hrvhr hunhu hyehy iboig iceis idoio iiiii ikuiu ileie inaia indid ipkik islis itait javjv jpnja kalkl kankn kasks katka kaukr kazkk khmkm kikki kinrw kirky komkv konkg korko kuakj kurku laolo latla lavlv limli linln litlt ltzlb lublu luglg macmk mahmh malml maomi marmr mayms mkdmk mlgmg mltmt monmn mrimi msams myamy nauna navnv nblnr ndend ndong nepne nldnl nnonn nobnb norno nyany ocioc ojioj orior ormom ossos panpa perfa plipi polpl porpt pusps quequ rohrm ronro rumro runrn rusru sagsg sansa sinsi slksk slosk slvsl smese smosm snasn sndsd somso sotst spaes sqisq srdsc srpsr sswss sunsu swasw swesv tahty tamta tattt telte tgktg tgltl thath tibbo tirti tonto tsntn tsots tuktk turtr twitw uigug ukruk urdur uzbuz venve vievi volvo welcy wlnwa wolwo xhoxh yidyi yoryo zhaza zhozh zulzu'
    .split(' ')
    .map((pair) => [pair.slice(0, 3), pair.slice(3)]),
);

/**
 * What each two-letter language is called in English and in the language itself. A name several
 * languages share, such as Gaelic, is left out, and so is one of three letters, since
 * `normalizeLanguage` takes those for a code.
 */
const NAMES: Readonly<Record<string, string>> = {
  aa: 'afar',
  ab: 'abkhazian, abkhaz',
  ae: 'avestan',
  af: 'afrikaans',
  ak: 'akan',
  am: 'amharic, አማርኛ',
  an: 'aragonese',
  ar: 'arabic, العربية',
  as: 'assamese, অসমীয়া',
  av: 'avaric, avar',
  ay: 'aymara',
  az: 'azerbaijani, azeri, azərbaycan',
  ba: 'bashkir, башҡорт',
  be: 'belarusian, belarussian, belorussian, byelorussian, беларуская',
  bg: 'bulgarian, български',
  bi: 'bislama',
  bm: 'bambara, bamanakan',
  bn: 'bengali, bangla, বাংলা',
  bo: 'tibetan, བོད་སྐད',
  br: 'breton, brezhoneg',
  bs: 'bosnian, bosanski',
  ca: 'catalan, valencian, català',
  ce: 'chechen, нохчийн',
  ch: 'chamorro',
  co: 'corsican, corsu',
  cr: 'cree, ᓀᐦᐃᖬᐍᐏᐣ',
  cs: 'czech, čeština',
  cu: 'church slavic, church slavonic',
  cv: 'chuvash, чӑваш чӗлхи',
  cy: 'welsh, cymraeg',
  da: 'danish, dansk',
  de: 'german, deutsch',
  dv: 'dhivehi, divehi, maldivian, ދިވެހިބަސް',
  dz: 'dzongkha, རྫོང་ཁ',
  ee: 'eʋegbe',
  el: 'greek, ελληνικά',
  en: 'english',
  eo: 'esperanto',
  es: 'spanish, castilian, español',
  et: 'estonian, eesti',
  eu: 'basque, euskara',
  fa: 'persian, farsi, فارسی',
  ff: 'fula, fulah, fulani, pulaar',
  fi: 'finnish, suomi',
  fj: 'fijian',
  fo: 'faroese, føroyskt',
  fr: 'french, français',
  fy: 'western frisian, west frisian, frysk',
  ga: 'irish, irish gaelic, gaeilge',
  gd: 'scottish gaelic, scots gaelic, gàidhlig',
  gl: 'galician, galego',
  gn: 'guarani, avañe’ẽ',
  gu: 'gujarati, ગુજરાતી',
  gv: 'manx, gaelg',
  ha: 'hausa',
  he: 'hebrew, עברית',
  hi: 'hindi, हिन्दी',
  ho: 'hiri motu',
  hr: 'croatian, hrvatski',
  ht: 'haitian creole, haitian, kreyòl ayisyen',
  hu: 'hungarian, magyar',
  hy: 'armenian, հայերեն',
  hz: 'herero',
  ia: 'interlingua',
  id: 'indonesian, bahasa indonesia, indonesia',
  ie: 'interlingue',
  ig: 'igbo, asụsụ igbo',
  ii: 'sichuan yi, liangshan yi, nuosu, ꆈꌠꉙ',
  ik: 'inupiaq, inupiak',
  is: 'icelandic, íslenska',
  it: 'italian, italiano',
  iu: 'inuktitut, ᐃᓄᒃᑎᑐᑦ',
  ja: 'japanese, 日本語',
  jv: 'javanese, jawa',
  ka: 'georgian, ქართული',
  kg: 'kongo, kikongo',
  ki: 'kikuyu, gikuyu, gĩgĩkũyũ',
  kj: 'kuanyama, kwanyama',
  kk: 'kazakh, қазақ тілі',
  kl: 'kalaallisut, greenlandic',
  km: 'khmer, cambodian, ខ្មែរ',
  kn: 'kannada, ಕನ್ನಡ',
  ko: 'korean, 한국어',
  kr: 'kanuri',
  ks: 'kashmiri, کٲشُر',
  ku: 'kurdish, kurdî',
  kv: 'komi',
  kw: 'cornish, kernewek',
  ky: 'kyrgyz, kirghiz, кыргызча',
  la: 'latin',
  lb: 'luxembourgish, letzeburgesch, lëtzebuergesch',
  lg: 'ganda, luganda',
  li: 'limburgish, limburgan, limburger',
  ln: 'lingala',
  lo: 'laotian, ລາວ',
  lt: 'lithuanian, lietuvių',
  lu: 'luba-katanga, tshiluba',
  lv: 'latvian, latviešu',
  mg: 'malagasy',
  mh: 'marshallese',
  mi: 'māori',
  mk: 'macedonian, македонски',
  ml: 'malayalam, മലയാളം',
  mn: 'mongolian, монгол',
  mr: 'marathi, मराठी',
  ms: 'malay, bahasa malaysia, bahasa melayu, melayu',
  mt: 'maltese, malti',
  my: 'burmese, myanmar, မြန်မာ',
  na: 'nauru, nauruan',
  nb: 'norwegian bokmål, bokmål, norsk bokmål',
  nd: 'north ndebele, isindebele',
  ne: 'nepali, नेपाली',
  ng: 'ndonga',
  nl: 'dutch, flemish, nederlands',
  nn: 'norwegian nynorsk, nynorsk, norsk nynorsk',
  no: 'norwegian, norsk',
  nr: 'south ndebele',
  nv: 'navajo, navaho, diné bizaad',
  ny: 'nyanja, chewa, chichewa',
  oc: 'occitan',
  oj: 'ojibwa, ojibwe',
  om: 'oromo, oromoo',
  or: 'odia, oriya, ଓଡ଼ିଆ',
  os: 'ossetic, ossetian, ирон',
  pa: 'punjabi, panjabi, ਪੰਜਾਬੀ',
  pi: 'pali',
  pl: 'polish, polski',
  ps: 'pashto, pushto, پښتو',
  pt: 'portuguese, português',
  qu: 'quechua, runasimi',
  rm: 'romansh, rumantsch',
  rn: 'rundi, kirundi, ikirundi',
  ro: 'romanian, moldavian, moldovan, română',
  ru: 'russian, русский',
  rw: 'kinyarwanda, ikinyarwanda',
  sa: 'sanskrit, संस्कृत भाषा',
  sc: 'sardinian, sardu',
  sd: 'sindhi, سنڌي',
  se: 'northern sami, north sami, davvisámegiella',
  sg: 'sango',
  si: 'sinhala, sinhalese, සිංහල',
  sk: 'slovak, slovakian, slovenčina',
  sl: 'slovenian, slovene, slovenščina',
  sm: 'samoan, gagana faʻa sāmoa',
  sn: 'shona, chishona',
  so: 'somali, soomaali',
  sq: 'albanian, shqip',
  sr: 'serbian, српски',
  ss: 'swati, swazi, siswati',
  st: 'southern sotho, sesotho',
  su: 'sundanese, basa sunda',
  sv: 'swedish, svenska',
  sw: 'swahili, kiswahili',
  ta: 'tamil, தமிழ்',
  te: 'telugu, తెలుగు',
  tg: 'tajik, тоҷикӣ',
  th: 'thai, ไทย',
  ti: 'tigrinya, ትግርኛ',
  tk: 'turkmen, türkmen dili',
  tl: 'tagalog',
  tn: 'tswana, setswana',
  to: 'tongan',
  tr: 'turkish, türkçe',
  ts: 'tsonga, xitsonga',
  tt: 'tatar, татар',
  ty: 'tahitian',
  ug: 'uyghur, uighur, ئۇيغۇرچە',
  uk: 'ukrainian, українська',
  ur: 'urdu, اردو',
  uz: 'uzbek, o‘zbek',
  ve: 'venda, tshivenḓa',
  vi: 'vietnamese, tiếng việt',
  vo: 'volapük',
  wa: 'walloon, walon',
  wo: 'wolof',
  xh: 'xhosa, isixhosa',
  yi: 'yiddish, ייִדיש',
  yo: 'yoruba, èdè yorùbá',
  za: 'zhuang, chuang, vahcuengh',
  zh: 'chinese, mandarin, mandarin chinese, 中文',
  zu: 'zulu, isizulu',
};

/** Podcast Index keeps this many characters of a language, so a feed's `Norwegian` arrives as `Norwegia`. */
const KEPT_CHARACTERS = 8;

function readNames(): ReadonlyMap<string, string> {
  const names = Object.entries(NAMES).flatMap(([code, list]) =>
    list.split(', ').map((name) => ({ code, name })),
  );
  /** Of one word only: the first word of a longer name, such as `northern`, can mean anything. */
  const cut = names
    .filter(({ name }) => name.length > KEPT_CHARACTERS && !name.includes(' '))
    .map(({ code, name }) => ({ code, name: name.slice(0, KEPT_CHARACTERS) }));
  const isShared = ({ code, name }: { code: string; name: string }) =>
    cut.some((other) => other.name === name && other.code !== code);
  return new Map(
    [...cut.filter((start) => !isShared(start)), ...names].map(({ code, name }) => [
      foldKey(name),
      code,
    ]),
  );
}

/** Codes by folded name, so accents and punctuation make no difference. */
const CODE_BY_NAME = readNames();

/** The code of a language named in full: `en` for `english`, `fr` for `français` or `francais`. */
function codeOfName(name: string): string | undefined {
  return CODE_BY_NAME.get(foldKey(name));
}

/** The two-letter code of a three-letter one, `en` for `eng`, or the code itself when it has none. */
function shortestCode(code: string): string {
  return THREE_TO_TWO_LETTERS.get(code) ?? code;
}

const FIRST_LETTERS = /[\p{L}\p{M}]+/u;

/** Longer than any language's name, however its accents are typed. */
const MAX_NAME_CHARS = 100;

/** ISO 639 codes withdrawn in 1989 that publishers still write, and their replacements. */
const REPLACED_LANGUAGES = new Map([
  ['in', 'id'],
  ['iw', 'he'],
  ['ji', 'yi'],
]);

/**
 * A language value as `show.language` and the facet hold it: lower case, hyphens, current
 * codes, and a code in place of a name. Publishers write anything here, so the result may
 * still be `en-us, e` or `#`.
 */
export function normalizeLanguage(value: string): string {
  const language = value.trim().toLowerCase().replaceAll('_', '-');
  const base = FIRST_LETTERS.exec(language)?.[0] ?? '';
  /** Two or three letters are a code, even where they are a name as well. */
  if (/^[a-z]{2}$/.test(base)) {
    return language.replace(base, REPLACED_LANGUAGES.get(base) ?? base);
  }
  if (/^[a-z]{3}$/.test(base)) return language.replace(base, shortestCode(base));
  if (language.length > MAX_NAME_CHARS) return language;
  return codeOfName(language) ?? language;
}

/** The part of a normalized language every region shares, or `undefined` when it holds no letter. */
export function baseLanguage(language: string): string | undefined {
  return FIRST_LETTERS.exec(language)?.[0];
}

const HAS_LETTER = /\p{L}/u;

/** Whether a language value still holds at least one letter after folding. */
export function hasLanguageLetters(value: string): boolean {
  return HAS_LETTER.test(foldKey(value));
}
