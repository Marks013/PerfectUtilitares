import {
  PDFArray,
  PDFDict,
  type PDFDocument,
  PDFHexString,
  PDFName,
  PDFNull,
  PDFNumber,
  type PDFObject,
  type PDFPage,
  PDFRef,
  PDFString,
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
const namesKey = PDFName.of("Names");
const destinationsKey = PDFName.of("Dests");
const childrenKey = PDFName.of("Kids");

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

function destinationName(value: PDFObject | undefined) {
  return value instanceof PDFName || value instanceof PDFString || value instanceof PDFHexString
    ? value.decodeText()
    : undefined;
}

function namedDestinations(source: PDFDocument) {
  const destinations = new Map<string, PDFObject>();
  const names = source.catalog.lookup(namesKey);
  const root = names instanceof PDFDict && names.lookup(destinationsKey);
  const pending = root instanceof PDFDict ? [root] : [];
  const visited = new Set<PDFDict>();
  while (pending.length) {
    const node = pending.pop();
    if (!node || visited.has(node)) continue;
    visited.add(node);
    const pairs = node.lookup(namesKey);
    if (pairs instanceof PDFArray) {
      for (let i = 0; i + 1 < pairs.size(); i += 2) {
        const name = destinationName(pairs.lookup(i));
        const value = pairs.lookup(i + 1);
        if (name !== undefined && value && !destinations.has(name)) destinations.set(name, value);
      }
    }
    const children = node.lookup(childrenKey);
    if (children instanceof PDFArray) {
      for (let i = 0; i < children.size(); i += 1) {
        const child = children.lookup(i);
        if (child instanceof PDFDict) pending.push(child);
      }
    }
  }
  return destinations;
}

function resolveLocalDestination(source: PDFDocument) {
  let nameTree: ReturnType<typeof namedDestinations> | undefined;
  return (value: PDFObject | undefined): PDFObject | undefined => {
    const name = destinationName(value);
    if (name === undefined) return value;
    const legacy = source.catalog.lookup(destinationsKey);
    const legacyDestination = () => legacy instanceof PDFDict ? legacy.lookup(PDFName.of(name)) : undefined;
    const treeDestination = () => {
      nameTree ??= namedDestinations(source);
      return nameTree.get(name);
    };
    const resolved = value instanceof PDFName
      ? legacyDestination() ?? treeDestination()
      : treeDestination() ?? legacyDestination();
    return resolved instanceof PDFDict ? resolved.lookup(actionDestinationKey) : resolved;
  };
}

function localDestination(
  owner: PDFDict,
  key: PDFName,
  index: number,
  resolve: ReturnType<typeof resolveLocalDestination>,
): LinkEntry | undefined {
  const value = owner.get(key);
  const referenced = owner.context.lookup(value);
  const destination = resolve(referenced);
  if (!value || (!(referenced instanceof PDFArray) && destinationName(referenced) === undefined)) return undefined;

  const entry: LinkEntry = { index, key, owner, value, target: undefined, view: [] };
  if (!(destination instanceof PDFArray)) return entry;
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

function linkEntries(page: PDFPage, resolve: ReturnType<typeof resolveLocalDestination>) {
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

    const direct = localDestination(annotation, directKey, i, resolve);
    if (direct) entries.push(direct);
    const action = localAction(annotation);
    const destination = action && localDestination(action, actionDestinationKey, i, resolve);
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
  const resolve = resolveLocalDestination(source);
  const entriesByIndex = new Map(
    [...new Set(indexes)].map((index) => [index, linkEntries(sourcePages[index], resolve)]),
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
