const LOAD_TIMEOUT_MS = 20_000;

export function publicWebUrl(input: unknown): URL | null {
  if (typeof input !== 'string' || !/^https?:\/\//i.test(input)) return null;
  let url: URL;
  try {
    url = new URL(input);
  } catch {
    return null;
  }
  if ((url.protocol !== 'https:' && url.protocol !== 'http:') || url.username || url.password) {
    return null;
  }

  // WHATWG URL parsing canonicalizes decimal, octal and hex IPv4 literals.
  const host = url.hostname.replace(/\.$/, '');
  if (host.startsWith('[')) {
    // Only global unicast; exclude documentation and 6to4 prefixes.
    if (!/^\[[23]/.test(host) || /^\[(?:2001:db8:|2002:)/.test(host)) return null;
  } else if (/^\d+\.\d+\.\d+\.\d+$/.test(host)) {
    const [a, b, c] = host.split('.').map(Number);
    if (a === 0 || a === 10 || a === 127 || a >= 224 ||
        (a === 100 && b >= 64 && b <= 127) ||
        (a === 169 && b === 254) ||
        (a === 172 && b >= 16 && b <= 31) ||
        (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)))) ||
        (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
        (a === 203 && b === 0 && c === 113)) return null;
  } else if (!host.includes('.') || /(?:^|\.)(?:localhost|local|internal|home\.arpa)$/.test(host)) {
    return null;
  }
  return url;
}

export function waitForTabLoad(tabId: number): Promise<'loaded' | 'closed' | 'timeout'> {
  return new Promise((resolve) => {
    function finish(result: 'loaded' | 'closed' | 'timeout') {
      clearTimeout(timer);
      chrome.tabs.onUpdated.removeListener(onUpdate);
      chrome.tabs.onRemoved.removeListener(onRemove);
      resolve(result);
    }
    function onUpdate(id: number, change: chrome.tabs.TabChangeInfo) {
      if (id === tabId && change.status === 'complete') finish('loaded');
    }
    function onRemove(id: number) {
      if (id === tabId) finish('closed');
    }

    const timer = setTimeout(() => finish('timeout'), LOAD_TIMEOUT_MS);
    chrome.tabs.onUpdated.addListener(onUpdate);
    chrome.tabs.onRemoved.addListener(onRemove);
    // The tab may already have finished before the listeners were registered.
    void chrome.tabs.get(tabId).then(
      (tab) => {
        if (tab.status === 'complete' && !tab.pendingUrl) finish('loaded');
      },
      () => finish('closed'),
    );
  });
}
