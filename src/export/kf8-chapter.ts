// KF8 stores the XHTML shell first, followed by fragments that the reader
// inserts into it. Positions are UTF-8 offsets in the reconstructed document.
const maxFragment = 8192;
const encoder = new TextEncoder();
export const kindleId = (n: number) => n.toString(32).toUpperCase().padStart(4, '0');
type Bytes = Uint8Array<ArrayBuffer>;
interface Fragment {
  selector: string;
  position: number;
  data: Bytes;
}

// XMLSerializer escapes text. Keep both UTF-8 characters and XML entities intact.
function* splitText(data: Bytes) {
  let start = 0;
  while (data.length - start > maxFragment) {
    let end = start + maxFragment;
    while ((data[end] & 192) === 128) end--;
    // Only predefined XML entities and character references occur in text.
    for (let i = end - 1; i >= end - 12; i--) {
      if (data[i] === 59) break; // ;
      if (data[i] === 38) { end = i; break; } // &
    }
    yield data.subarray(start, end);
    start = end;
  }
  yield data.subarray(start);
}

export function prepareChapter(root: Element, title: string, index: number) {
  const serializer = new XMLSerializer();
  const serialize = (node: Node) => serializer.serializeToString(node);
  let nextId = index * 1_000_000;
  const bodyId = kindleId(nextId++);
  const fragments: Fragment[] = [];
  const shell: string[] = [];
  let position = 0;
  let pending: Bytes[] = [];
  let size = 0;
  let selector = `P-//*[@aid='${bodyId}']`;

  function appendShell(markup: string) {
    shell.push(markup);
    position += encoder.encode(markup).length;
  }
  function flush() {
    if (!size) return;
    const data = new Uint8Array(size);
    let offset = 0;
    for (const part of pending) {
      data.set(part, offset);
      offset += part.length;
    }
    fragments.push({ selector, position, data });
    position += size;
    size = 0;
    pending = [];
  }
  function append(data: Bytes) {
    if (size + data.length > maxFragment) flush();
    pending.push(data);
    size += data.length;
  }
  function visit(node: Node) {
    const data = encoder.encode(serialize(node));
    if (data.length <= maxFragment) return append(data);
    if (node.nodeType === 3) {
      for (const part of splitText(data)) append(part);
      return;
    }
    // Keep oversized containers in the skeleton and pack their children.
    // An indivisible leaf (e.g. a large attribute) must remain a whole tag.
    if (node.nodeType !== 1 || !node.hasChildNodes()) return append(data);
    const element = node as Element;
    const aid = element.getAttribute('aid') ?? kindleId(nextId++);
    const wrapper = element.cloneNode(false) as Element;
    wrapper.setAttribute('aid', aid);
    const empty = serialize(wrapper);
    const close = empty.lastIndexOf('</');
    if (close < 0) return append(data);
    flush();
    appendShell(empty.slice(0, close));
    selector = `P-//*[@aid='${aid}']`;
    for (const child of element.childNodes) visit(child);
    flush();
    appendShell(empty.slice(close));
    selector = `S-//*[@aid='${aid}']`;
  }

  appendShell(`<?xml version="1.0" encoding="UTF-8"?><html xmlns="http://www.w3.org/1999/xhtml"><head><title>Reading List</title><link rel="stylesheet" type="text/css" href="kindle:flow:0001?mime=text/css"/></head><body aid="${bodyId}">`);
  root.setAttribute('aid', kindleId(nextId++));
  visit(root);
  flush();
  appendShell('</body></html>');
  return { title, skeleton: encoder.encode(shell.join('')), fragments };
}
