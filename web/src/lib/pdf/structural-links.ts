import {
  PDFArray,
  PDFDict,
  type PDFDocument,
  PDFName,
  PDFNull,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRef,
} from "pdf-lib";

const annotationsKey = PDFName.of("Annots");
const subtypeKey = PDFName.of("Subtype");
const linkSubtype = PDFName.of("Link");
const directKey = PDFName.of("Dest");
const actionKey = PDFName.of("A");
const actionTypeKey = PDFName.of("S");
const goToAction = PDFName.of("GoTo");
const actionDestinationKey = PDFName.of("D");
const annotationPageKey = PDFName.of("P");

type LinkEntry = {
  index: number;
  key: PDFName;
  owner: PDFDict;
  value: PDFObject;
  target: PDFObject | undefined;
  view: PDFObject[];
};

function linkAnnotation(page: PDFPage, index: number) {
  const annotations = page.node.lookup(annotationsKey);
  if (!(annotations instanceof PDFArray)) return undefined;
  const annotation = annotations.lookup(index);
  return annotation instanceof PDFDict && annotation.lookup(subtypeKey) === linkSubtype
    ? annotation
    : undefined;
}

function localAction(annotation: PDFDict) {
  const action = annotation.lookup(actionKey);
  return action instanceof PDFDict && action.lookup(actionTypeKey) === goToAction
    ? action
    : undefined;
}

function explicitDestination(owner: PDFDict, key: PDFName, index: number): LinkEntry | undefined {
  const value = owner.get(key);
  const destination = owner.context.lookup(value);
  if (!value || !(destination instanceof PDFArray)) return undefined;

  const entry: LinkEntry = { index, key, owner, value, target: undefined, view: [] };
  const viewName = destination.lookup(1);
  if (!(viewName instanceof PDFName)) return entry;

  const view: PDFObject[] = [viewName];
  for (let i = 2; i < destination.size(); i += 1) {
    const operand = destination.lookup(i);
    // Destination operands are a view name followed by numbers or nulls.
    if (!(operand instanceof PDFNumber) && operand !== PDFNull) return entry;
    view.push(operand);
  }
  return { ...entry, target: destination.get(0), view };
}

function linkEntries(page: PDFPage) {
  const annotations = page.node.lookup(annotationsKey);
  const entries: LinkEntry[] = [];
  if (!(annotations instanceof PDFArray)) return entries;

  for (let i = 0; i < annotations.size(); i += 1) {
    const annotation = linkAnnotation(page, i);
    if (!annotation) continue;

    // The optional backlink is redundant with the page's Annots array. Do not
    // copy the original page a second time through this reference.
    const backlink = annotation.get(annotationPageKey);
    if (backlink) entries.push({
      index: i, key: annotationPageKey, owner: annotation, value: backlink, target: undefined, view: [],
    });

    const direct = explicitDestination(annotation, directKey, i);
    if (direct) entries.push(direct);
    const action = localAction(annotation);
    const destination = action && explicitDestination(action, actionDestinationKey, i);
    if (destination) entries.push(destination);
  }
  return entries;
}

export async function copyPagesWithLocalLinks(
  output: PDFDocument,
  source: PDFDocument,
  indexes: number[],
) {
  const sourcePages = source.getPages();
  const entriesByIndex = new Map(
    [...new Set(indexes)].map((index) => [index, linkEntries(sourcePages[index])]),
  );
  const entries = [...entriesByIndex.values()].flat();
  // pdf-lib recursively copies referenced objects. Never let it follow these
  // destinations: an unselected page would otherwise persist in the output.
  for (const { owner, key } of entries) owner.delete(key);
  let pages: PDFPage[];
  try {
    pages = await output.copyPages(source, indexes);
  } finally {
    for (const { owner, key, value } of entries) owner.set(key, value);
  }

  const selectedTargets = new Map<PDFRef, PDFRef>();
  for (const [index, page] of pages.entries()) {
    const sourceRef = sourcePages[indexes[index]].ref;
    if (!selectedTargets.has(sourceRef)) selectedTargets.set(sourceRef, page.ref);
  }
  for (const [index, page] of pages.entries()) {
    for (const entry of entriesByIndex.get(indexes[index]) ?? []) {
      if (entry.key === annotationPageKey) continue;
      const destination = entry.target instanceof PDFRef && selectedTargets.get(entry.target);
      const annotation = linkAnnotation(page, entry.index);
      if (!annotation) continue;
      if (destination && entry.view.length) {
        const owner = entry.key === directKey ? annotation : localAction(annotation);
        owner?.set(entry.key, output.context.obj([destination, ...entry.view]));
      } else if (entry.key === actionDestinationKey) {
        annotation.delete(actionKey);
      }
    }
  }
  return pages;
}
