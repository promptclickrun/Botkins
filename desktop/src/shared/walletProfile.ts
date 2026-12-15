export function walletProfileAccess(member: boolean, capabilities: readonly string[]) {
  if (member) return "hidden";
  return capabilities.includes("wallet-profile-v1") ? "open" : "update";
}

// ISO 3166-1 alpha-2. Intl.DisplayNames also accepts unassigned and regional codes.
const countries = new Set(`AD AE AF AG AI AL AM AO AQ AR AS AT AU AW AX AZ
BA BB BD BE BF BG BH BI BJ BL BM BN BO BQ BR BS BT BV BW BY BZ
CA CC CD CF CG CH CI CK CL CM CN CO CR CU CV CW CX CY CZ DE DJ DK DM DO DZ
EC EE EG EH ER ES ET FI FJ FK FM FO FR GA GB GD GE GF GG GH GI GL GM GN GP GQ GR GS GT GU GW GY
HK HM HN HR HT HU ID IE IL IM IN IO IQ IR IS IT JE JM JO JP KE KG KH KI KM KN KP KR KW KY KZ
LA LB LC LI LK LR LS LT LU LV LY MA MC MD ME MF MG MH MK ML MM MN MO MP MQ MR MS MT MU MV MW MX MY MZ
NA NC NE NF NG NI NL NO NP NR NU NZ OM PA PE PF PG PH PK PL PM PN PR PS PT PW PY QA RE RO RS RU RW
SA SB SC SD SE SG SH SI SJ SK SL SM SN SO SR SS ST SV SX SY SZ TC TD TF TG TH TJ TK TL TM TN TO TR TT TV TW TZ
UA UG UM US UY UZ VA VC VE VG VI VN VU WF WS YE YT ZA ZM ZW`.split(/\s+/));

export type WalletContact = { name: string; email: string; phone: string };
export type WalletAddress = {
  id: string;
  label: string;
  name: string;
  line1: string;
  line2: string;
  city: string;
  region: string;
  postalCode: string;
  country: string;
};
export type WalletProfile = {
  revision: number;
  contact: WalletContact;
  addresses: WalletAddress[];
  defaultAddressId: string | null;
};
export type WalletDraft = WalletContact | WalletAddress;

export function newAddress(contact: WalletContact): WalletAddress {
  return { id: "", label: "", name: contact.name, line1: "", line2: "", city: "", region: "", postalCode: "", country: "" };
}

export function draftFields(draft: WalletDraft) {
  if ("id" in draft) {
    return ([['label', 'Label'], ['name', 'Recipient'], ['line1', 'Street address'], ['line2', 'Apartment, suite or unit'],
      ['city', 'City'], ['region', 'State or province'], ['postalCode', 'Postal code'], ['country', 'Country code (e.g. US)']] as const)
      .map(([key, label]) => ({ key, label, value: draft[key] }));
  }
  return ([['name', 'Full name'], ['email', 'Email'], ['phone', 'Phone']] as const)
    .map(([key, label]) => ({ key, label, value: draft[key] }));
}

export function draftError(draft: WalletDraft) {
  if ("id" in draft) {
    if (!draft.name.trim() || !draft.line1.trim() || !draft.city.trim()) return "Enter a recipient, street address and city.";
    const country = draft.country.trim();
    if (!/^[a-zA-Z]{2}$/.test(country) || !countries.has(country.toUpperCase())) return "Enter the two-letter country code.";
  } else if (draft.email.trim() && !/^[^\s@]+@[^\s@]+$/.test(draft.email.trim())) return "Enter a valid email address.";
  return "";
}

export function saveDraft(profile: WalletProfile, draft: WalletDraft): WalletProfile {
  if (!("id" in draft)) return { ...profile, contact: draft };
  const address = { ...draft, country: draft.country.trim().toUpperCase() };
  const addresses = address.id ? profile.addresses.map(a => a.id === address.id ? address : a) : [...profile.addresses, address];
  return { ...profile, addresses };
}

export function makeDefault(profile: WalletProfile, id: string): WalletProfile {
  return { ...profile, defaultAddressId: id };
}

export function removeAddress(profile: WalletProfile, id: string): WalletProfile {
  const addresses = profile.addresses.filter(a => a.id !== id);
  return { ...profile, addresses, defaultAddressId: profile.defaultAddressId === id ? addresses[0]?.id ?? null : profile.defaultAddressId };
}
