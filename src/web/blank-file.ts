import { strToU8, zipSync } from "fflate";
import { sanitizeUploadName } from "../domain/uploads.ts";

const ns = "http://schemas.openxmlformats.org";
const rel = ns + "/officeDocument/2006/relationships";
const sheet = ns + "/spreadsheetml/2006/main";
const mime = "application/vnd.openxmlformats-officedocument.spreadsheetml";
function relation(type: string, target: string) {
  return strToU8(`<Relationships xmlns="${ns}/package/2006/relationships"><Relationship Id="rId1" Type="${rel}/${type}" Target="${target}"/></Relationships>`);
}

/** A conventional one-sheet OOXML file, opened by the same editor as uploads. */
function emptyWorkbook() {
  return zipSync({
    "[Content_Types].xml": strToU8(`<Types xmlns="${ns}/package/2006/content-types">
      <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
      <Default Extension="xml" ContentType="application/xml"/>
      <Override PartName="/xl/workbook.xml" ContentType="${mime}.sheet.main+xml"/>
      <Override PartName="/xl/worksheets/sheet1.xml" ContentType="${mime}.worksheet+xml"/>
    </Types>`),
    "_rels/.rels": relation("officeDocument", "xl/workbook.xml"),
    "xl/workbook.xml": strToU8(`<workbook xmlns="${sheet}" xmlns:r="${rel}"><sheets><sheet name="Sheet1" sheetId="1" r:id="rId1"/></sheets></workbook>`),
    "xl/_rels/workbook.xml.rels": relation("worksheet", "worksheets/sheet1.xml"),
    "xl/worksheets/sheet1.xml": strToU8(`<worksheet xmlns="${sheet}"><sheetData/></worksheet>`),
  });
}

export function blankFile(rawName: string) {
  const name = sanitizeUploadName(rawName.includes(".") ? rawName : rawName + ".md");
  const extension = name.split(".").at(-1)?.toLowerCase();
  if (extension === "xlsx") return new File([emptyWorkbook()], name, {type: mime + ".sheet"});
  const types: Record<string, string> = { csv: "text/csv", tsv: "text/tab-separated-values", md: "text/markdown", txt: "text/plain", json: "application/json" };
  if (!extension || !Object.hasOwn(types, extension)) throw new Error("Choose .xlsx, .csv, .tsv, .md, .txt or .json");
  const initial = extension === "json" ? "{}" : extension === "md" ? "# " + name.slice(0, -3).replaceAll("_", " ") + "\n" : "\n";
  return new File([initial], name, {type:types[extension]});
}
