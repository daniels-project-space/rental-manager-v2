import { tokenize } from "./item_name_match";

type Lens = { _id: unknown; name_canonical: string; aliases?: string[]; kind?: string; lens_mount?: string | null };
const labels = tokenize("lens lenses zoom telephoto full frame mount professional wide angle set camera mirrorless cinema digital 4k");
// G / GM / OSS are series labels this catalogue records on different names of
// one lens. The 90mm macro is "G OSS" and the legacy alias "Sony GM 90mm".
// Those labels may come from any same-focal name of that item. Aperture,
// generation, macro and manufacturer tokens still have to sit on one name.
const seriesLabels = new Set(["g", "gm", "oss"]);
const sharedBrands = new Set(["sony", "canon", "blackmagic", "bmpcc", "fujifilm", "fuji", "nikon", "panasonic", "leica"]);
const normalize = (text:string) => text.replace(/\bg\s*-?\s*master\b/gi,"GM").replace(/\bL[ -]series\b/gi,"")
  .replace(/\bfx\s+(\d+)\b/gi,"FX$1")
  .replace(/\bSony\s+FE\b/gi,"Sony E")
  // Canon motor/stabilization labels do not change focal range, aperture or generation.
  .replace(/\bCanon\b([^;]*)/gi, (_,rest)=>"Canon"+rest.replace(/\b(?:USM|IS)\b/gi,"").replace(/\bL\b(?![ -]mount)/gi,""));
function focalLengths(text: string) {
  const matches = [...text.replace(/[–—−]/g, "-").matchAll(/(?<![\w.])(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)\s*(?:mm)?\b|(?<![\w.])(\d+(?:\.\d+)?)\s*mm\b/gi)];
  return matches.map(m => m[3] ? [Number(m[3]), Number(m[3])] : [Number(m[1]), Number(m[2])]);
}

/** A supplied lens label may omit "GM" or add "zoom lens". Require its exact
 * focal range and every stated model token, then a unique master identity.
 * No ranking, ownership preference, generation guess or zoom/prime substitution. */
export function declaredLensIdentity<T extends Lens>(name: string, items: T[], cache?:Map<string,{ranges:number[][];words:Set<string>}>) {
  if (!/\blens(?:es)?\b|\bzoom\b|\b[ft]\s*\/?\d/i.test(name)) return { explicit:false, item:null as T | null };
  const focal = focalLengths(name);
  if (!focal.length) return { explicit: false, item: null as T | null };
  if (focal.length !== 1) return { explicit: true, item: null as T | null };
  // Mount compatibility is checked separately by resolveBundleMapping. Keep
  // the mount token here when it is recorded, but tolerate absent legacy mount
  // metadata as that reader did; never override an explicitly different mount.
  const mount=normalize(name).match(/\b(ef|rf|pl|e|l)[ -]mount\b/i)?.[1]?.toLowerCase()
    ?? (/\bSony\s+FE\b/i.test(name)?"e":undefined);
  // One bullet can name the bound body and its lens ("28-70mm Zoom Lens Sony FX 3").
  // Drop that body's model tokens. Keep the shared brand so the lens maker still has to match.
  const lineWords = tokenize(normalize(name));
  const cameraHits = items.filter(item => ["camera", "camera_body"].includes(item.kind ?? "") &&
    [item.name_canonical, ...(item.aliases ?? [])].some(surface => {
      const words = tokenize(normalize(surface));
      return words.size >= 2 && [...words].every(token => lineWords.has(token));
    }));
  const cameraWords = cameraHits.length === 1 ? tokenize(normalize(cameraHits[0].name_canonical)) : new Set<string>();
  const query = [...lineWords].filter(t => !labels.has(t) && t!==mount && !(cameraWords.has(t) && !sharedBrands.has(t)));
  const prepare = (item: T, alias: string) => {
    const key=JSON.stringify([alias,item.lens_mount]);
    let prepared=cache?.get(key);
    if(!prepared){prepared={ranges:focalLengths(alias),words:tokenize(normalize(alias) + " " + (item.lens_mount ? item.lens_mount + " mount" : ""))};cache?.set(key,prepared);}
    return prepared;
  };
  const matches = items.filter(item => {
    if (item.kind !== "lens") return false;
    const surfaces = [item.name_canonical, ...(item.aliases ?? [])].flatMap(alias => {
      const prepared = prepare(item, alias);
      const ranges = prepared.ranges;
      if (ranges.length !== 1 || ranges[0][0] !== focal[0][0] || ranges[0][1] !== focal[0][1]) return [];
      const recordedMount=item.lens_mount?.match(/\b(ef|rf|pl|e|l)\b/i)?.[1]?.toLowerCase()
        ?? normalize(alias).match(/\b(ef|rf|pl|e|l)\b/i)?.[1]?.toLowerCase();
      if(mount && recordedMount && mount!==recordedMount)return [];
      return [prepared.words];
    });
    if (!surfaces.length) return false;
    const attested = new Set(surfaces.flatMap(words => [...words]));
    return surfaces.some(words => query.every(token => words.has(token) || seriesLabels.has(token) && attested.has(token)));
  });
  return { explicit: true, item: matches.length === 1 ? matches[0] : null };
}
