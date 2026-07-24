import { readFile, readdir } from "node:fs/promises";

const root = new URL("../src/i18n/locales/", import.meta.url);
const flatten = (value, prefix = "", out = new Map()) => {
  for (const [key, child] of Object.entries(value)) {
    const path = prefix ? `${prefix}.${key}` : key;
    if (typeof child === "string") out.set(path, child);
    // Arrays (e.g. rotating loader messages) flatten by index, so cross-locale
    // parity still requires the same element count + interpolation per element.
    else if (Array.isArray(child)) flatten(Object.fromEntries(child.map((item, i) => [i, item])), path, out);
    else if (child && typeof child === "object") flatten(child, path, out);
    else throw new Error(`Catalog value ${path} must be a string, array, or object`);
  }
  return out;
};
const variables = (text) => [...text.matchAll(/{{\s*([\w.-]+)\s*}}/g)].map((m) => m[1]).sort().join(",");
const load = async (locale, file) => JSON.parse(await readFile(new URL(`${locale}/${file}`, root), "utf8"));
const files = (await readdir(new URL("en/", root))).filter((file) => file.endsWith(".json") && file !== "manifest.json").sort();
const manifests = new Map();
for (const locale of ["en", "es", "en-XA", "ar-XB"]) {
  const manifest = await load(locale, "manifest.json");
  if (manifest.locale !== locale || manifest.schemaVersion !== 1 || !["ltr", "rtl"].includes(manifest.direction) || !["stable", "beta", "hidden", "test"].includes(manifest.status)) throw new Error(`Invalid ${locale} manifest`);
  manifests.set(locale, manifest);
}
let total = 0;
for (const file of files) {
  const source = flatten(await load("en", file));
  total += source.size;
  for (const [key, value] of source) {
    if (/<\/?(?:script|style|iframe|object)\b/i.test(value)) throw new Error(`Forbidden markup at en/${file}:${key}`);
  }
  if (["stable", "beta"].includes(manifests.get("es").status)) {
    const target = flatten(await load("es", file));
    for (const [key, value] of source) {
      if (!target.has(key)) throw new Error(`Spanish catalog is missing ${file}:${key}`);
      if (variables(value) !== variables(target.get(key))) throw new Error(`Interpolation mismatch at ${file}:${key}`);
      if (/<\/?(?:script|style|iframe|object)\b/i.test(target.get(key))) throw new Error(`Forbidden markup at ${file}:${key}`);
    }
    for (const key of target.keys()) if (!source.has(key)) throw new Error(`Spanish catalog has unknown key ${file}:${key}`);
  }
}
console.log(`i18n catalogs valid: ${files.length} namespaces, ${total} source messages; Spanish ${manifests.get("es").status}`);
