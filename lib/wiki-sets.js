/**
 * Fixed sets and term types.
 *
 * A category here is not a symbol in the stream; it is a constraint on what can
 * follow. `year`, `country`, `color` and `element` are small closed alphabets,
 * so knowing the type collapses the branch factor from the whole vocabulary to a
 * handful of candidates. That is the value: pruning, not an extra byte.
 *
 * Everything lives inside the function that uses it because `classifyTerm` is
 * serialized into a stored lambda with `toString()`.
 */

const COUNTRIES = `afghanistan albania algeria andorra angola antigua argentina armenia australia austria
azerbaijan bahamas bahrain bangladesh barbados belarus belgium belize benin bhutan bolivia bosnia
botswana brazil brunei bulgaria burkina burundi cambodia cameroon canada chad chile china colombia
comoros congo croatia cuba cyprus czechia denmark djibouti dominica ecuador egypt eritrea estonia
eswatini ethiopia fiji finland france gabon gambia georgia germany ghana greece grenada guatemala
guinea guyana haiti honduras hungary iceland india indonesia iran iraq ireland israel italy jamaica
japan jordan kazakhstan kenya kiribati kuwait kyrgyzstan laos latvia lebanon lesotho liberia libya
liechtenstein lithuania luxembourg madagascar malawi malaysia maldives mali malta mauritania mauritius
mexico micronesia moldova monaco mongolia montenegro morocco mozambique myanmar namibia nauru nepal
netherlands nicaragua niger nigeria norway oman pakistan palau panama paraguay peru philippines poland
portugal qatar romania russia rwanda samoa senegal serbia seychelles singapore slovakia slovenia
somalia spain sudan suriname sweden switzerland syria tajikistan tanzania thailand togo tonga trinidad
tunisia turkey turkmenistan tuvalu uganda ukraine uruguay uzbekistan vanuatu venezuela vietnam yemen
zambia zimbabwe`.split(/\s+/);

const COLORS = `red orange yellow green blue indigo violet purple pink brown black white gray grey
cyan magenta maroon navy teal turquoise beige gold silver bronze copper crimson scarlet azure emerald
olive lime lavender mauve ochre amber ivory ebony`.split(/\s+/);

const ELEMENTS = `hydrogen helium lithium beryllium boron carbon nitrogen oxygen fluorine neon sodium
magnesium aluminium aluminum silicon phosphorus sulfur sulphur chlorine argon potassium calcium scandium
titanium vanadium chromium manganese iron cobalt nickel copper zinc gallium germanium arsenic selenium
bromine krypton rubidium strontium yttrium zirconium niobium molybdenum technetium ruthenium rhodium
palladium silver cadmium indium tin antimony tellurium iodine xenon caesium cesium barium lanthanum
cerium praseodymium neodymium promethium samarium europium gadolinium terbium dysprosium holmium erbium
thulium ytterbium lutetium hafnium tantalum tungsten rhenium osmium iridium platinum gold mercury
thallium lead bismuth polonium astatine radon francium radium actinium thorium protactinium uranium
neptunium plutonium americium curium berkelium californium einsteinium fermium mendelevium nobelium
lawrencium rutherfordium dubnium seaborgium bohrium hassium meitnerium darmstadtium roentgenium
copernicium nihonium flerovium moscovium livermorium tennessine oganesson`.split(/\s+/);

const MONTHS = `january february march april may june july august september october november december`.split(/\s+/);

/**
 * Classify one term into a fixed type.
 *
 * Types are deliberately coarse: they exist to constrain the *next* term, so a
 * type with millions of members would not be a constraint. Only closed or
 * numerically structured classes earn a type.
 *
 * @param {string} term - Lowercase term from the tokenizer.
 * @returns {string} 'year' | 'number' | 'month' | 'country' | 'color' | 'element' | 'word'
 */
export function classifyTerm(term) {
  const value = String(term ?? '');
  if (!value) return 'word';
  const first = value.charCodeAt(0);
  if (first >= 48 && first <= 57) {
    let digits = 0;
    for (let i = 0; i < value.length; i += 1) {
      const c = value.charCodeAt(i);
      if (c >= 48 && c <= 57) digits += 1;
      else { digits = -1; break; }
    }
    if (digits === 4) {
      const year = Number(value);
      if (year >= 1000 && year <= 2100) return 'year';
    }
    if (digits > 0) return 'number';
    return 'word';
  }
  if (COUNTRIES.includes(value)) return 'country';
  if (MONTHS.includes(value)) return 'month';
  if (COLORS.includes(value)) return 'color';
  if (ELEMENTS.includes(value)) return 'element';
  return 'word';
}

/** The sets, for callers that need to enumerate a constrained alphabet. */
export const SETS = {
  country: COUNTRIES,
  color: COLORS,
  element: ELEMENTS,
  month: MONTHS,
};
