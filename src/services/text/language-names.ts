/**
 * @fileoverview Languages given by name, or by a three-letter code that has a shorter one, as
 * the two-letter codes most feeds use. Publishers write all three, and so do callers.
 * @module services/text/language-names
 */

/**
 * ISO 639-2 and 639-3 codes, each followed by its two-letter one. A list, because `Intl.Locale`
 * knows different ones on Bun and on Node, and both have to build the same store.
 */
const THREE_TO_TWO_LETTERS: ReadonlyMap<string, string> = new Map(
  'aaraa abkab afraf akaak albsq amham araar argan armhy asmas avaav aveae aymay azeaz bakba bambm baqeu belbe benbn bisbi bodbo bosbs brebr bulbg burmy catca cescs chach chece chizh chucu chvcv cmnzh corkw cosco crecr cymcy czecs danda deude divdv dutnl dzodz ellel engen epoeo estet euseu eweee faofo fasfa fijfj finfi frafr frefr fryfy fulff geoka gerde glagd glega glggl glvgv greel grngn gujgu hatht hauha hebhe herhz hinhi hmoho hrvhr hunhu hyehy iboig iceis idoio iiiii ikuiu ileie inaia indid ipkik islis itait javjv jpnja kalkl kankn kasks katka kaukr kazkk khmkm kikki kinrw kirky komkv konkg korko kuakj kurku laolo latla lavlv limli linln litlt ltzlb lublu luglg macmk mahmh malml maomi marmr mayms mkdmk mlgmg mltmt monmn mrimi msams myamy nauna navnv nblnr ndend ndong nepne nldnl nnonn nobnb norno nyany ocioc ojioj orior ormom ossos panpa perfa plipi polpl porpt pusps quequ rohrm ronro rumro runrn rusru sagsg sansa sinsi slksk slosk slvsl smese smosm snasn sndsd somso sotst spaes sqisq srdsc srpsr sswss sunsu swasw swesv tahty tamta tattt telte tgktg tgltl thath tibbo tirti tonto tsntn tsots tuktk turtr twitw uigug ukruk urdur uzbuz venve vievi volvo welcy wlnwa wolwo xhoxh yidyi yoryo zhaza zhozh zulzu'
    .split(' ')
    .map((pair) => [pair.slice(0, 3), pair.slice(3)]),
);

/** Two-letter codes that are out of use, whose names the runtimes do not agree on. */
const UNNAMED_CODES: ReadonlySet<string> = new Set(['sh', 'tl']);

let codeByName: ReadonlyMap<string, string> | undefined;

/** Each language with a two-letter code, by its name in English and in the language itself. */
function readNames(): ReadonlyMap<string, string> {
  const namesIn = (code: string) =>
    new Intl.DisplayNames(code, { fallback: 'none', type: 'language' });
  const english = namesIn('en');
  const codes = new Set(THREE_TO_TWO_LETTERS.values()).difference(UNNAMED_CODES);
  return new Map(
    [...codes].flatMap((code) =>
      [namesIn(code), english].flatMap((names) => {
        const name = names.of(code)?.toLowerCase();
        return name ? [[name, code] as const] : [];
      }),
    ),
  );
}

/** The code of a language named in full, in lowercase: `en` for `english`, `fr` for `français`. */
export function codeOfName(name: string): string | undefined {
  codeByName ??= readNames();
  return codeByName.get(name);
}

/** The two-letter code of a three-letter one, `en` for `eng`, or the code itself when it has none. */
export function shortestCode(code: string): string {
  return THREE_TO_TWO_LETTERS.get(code) ?? code;
}
