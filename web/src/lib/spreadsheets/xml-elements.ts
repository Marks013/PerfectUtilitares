// Leitura linear das partes de uma planilha. Expressões do tipo `<row>([\s\S]*?)</row>` voltam ao fim
// do arquivo a cada abertura sem fechamento e travam o processo com um XML malformado.

function invalidXml(): never {
  throw new Error("O XLSX contém XML inválido. Salve novamente o arquivo no Excel.");
}

/** Elementos de um nome, sem aninhamento, na ordem do documento. Abertura sem fechamento é erro. */
export function* xmlElements(xml: string, name: string) {
  const open = new RegExp(`<(?:[\\w.-]+:)?${name}(?=[\\s/>])`, "g");
  const close = new RegExp(`</(?:[\\w.-]+:)?${name}\\s*>`, "g");
  for (let match = open.exec(xml); match; match = open.exec(xml)) {
    const start = match.index + match[0].length;
    const end = xml.indexOf(">", start);
    if (end < 0) invalidXml();
    if (xml[end - 1] === "/") {
      open.lastIndex = end + 1;
      yield { attributes: xml.slice(start, end - 1), inner: "" };
      continue;
    }
    close.lastIndex = end + 1;
    const closing = close.exec(xml);
    if (!closing) invalidXml();
    open.lastIndex = close.lastIndex;
    yield { attributes: xml.slice(start, end), inner: xml.slice(end + 1, closing.index) };
  }
}

/** Troca cada bloco CDATA pelo seu conteúdo. */
export function unwrapCdata(value: string) {
  let result = "";
  let copied = 0;
  for (let start = value.indexOf("<![CDATA["); start >= 0; start = value.indexOf("<![CDATA[", copied)) {
    const end = value.indexOf("]]>", start + 9);
    if (end < 0) invalidXml();
    result += value.slice(copied, start) + value.slice(start + 9, end);
    copied = end + 3;
  }
  return result + value.slice(copied);
}
