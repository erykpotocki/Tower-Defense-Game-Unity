(function () {
  "use strict";

  const partSize = 2 * 1024 * 1024;
  const idleMs = 18000;
  const cachePrefix = "ageward-startup-";
  const request = window.fetch.bind(window);

  function openCache(name) {
    return window.caches ? caches.open(name).catch(() => null) : Promise.resolve(null);
  }

  async function getRange(url, offset, length, total) {
    const abort = new AbortController();
    let idle;
    const activity = () => {
      clearTimeout(idle);
      idle = setTimeout(() => abort.abort(), idleMs);
    };
    activity();
    try {
      const end = offset + length - 1;
      const response = await request(url, {
        headers: {Range: "bytes=" + offset + "-" + end}, signal: abort.signal
      });
      // Some local servers ignore Range. Let Unity use that full response.
      if (response.status === 200 && offset === 0) return { full: response };
      if (response.status !== 206 || response.headers.get("Content-Range") !== "bytes " + offset + "-" + end + "/" + total) {
        if (response.body) response.body.cancel().catch(() => {});
        throw new Error("Nieprawidłowa odpowiedź serwera przy wznawianiu pobierania.");
      }
      const bytes = new Uint8Array(length);
      if (!response.body) {
        const buffer = new Uint8Array(await response.arrayBuffer());
        if (buffer.length !== length) throw new Error("Niepełny fragment pliku gry.");
        return { bytes: buffer };
      }
      const reader = response.body.getReader();
      let received = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (received + value.length > length) {
          await reader.cancel();
          throw new Error("Nieprawidłowy rozmiar fragmentu pliku gry.");
        }
        bytes.set(value, received);
        received += value.length;
        activity();
      }
      if (received !== length) throw new Error("Pobieranie fragmentu pliku zostało przerwane.");
      return { bytes };
    } finally { clearTimeout(idle); }
  }

  window.agewardStartup = function (base, files, progress, retrying) {
    const transfers = new Map(), pendingWrites = [];
    const scope = encodeURIComponent(base.pathname) + "-";
    const ownPrefix = cachePrefix + scope;
    const tracked = new Map();
    const cacheNames = new Set();
    let totalBytes = 0;

    for (const [url, size] of files) {
      if (!Number.isSafeInteger(size) || size <= 0) continue;
      const path = new URL(url);
      path.search = "";
      const name = ownPrefix + path.pathname.split("/").pop();
      cacheNames.add(name);
      const file = {size, name, key: path.href, downloaded: new Set(), fallback: false};
      tracked.set(url, file);
      totalBytes += size;
    }

    function report() {
      let received = 0;
      for (const file of tracked.values()) {
        for (const index of file.downloaded) received += Math.min(partSize, file.size - index * partSize);
      }
      progress(received, totalBytes);
    }

    async function assemble(url, file) {
      const cache = await openCache(file.name);
      const full = cache && await cache.match(file.key).catch(() => null);
      const previous = full || (window.caches && await caches.match(file.key).catch(() => null));
      if (previous && Number(previous.headers.get("Content-Length")) === file.size) {
        file.fallback = true;
        return previous;
      }

      const count = Math.ceil(file.size / partSize);
      const keyFor = index => file.key + "?fragment=" + index;
      if (cache) {
        const keys = await cache.keys().catch(() => []);
        for (const key of keys) {
          const index = Number(new URL(key.url).searchParams.get("fragment"));
          if (key.url === keyFor(index) && Number.isInteger(index) && index >= 0 && index < count)
            file.downloaded.add(index);
        }
        if (file.downloaded.size > 0) report();
      }

      async function part(index) {
        const offset = index * partSize;
        const length = Math.min(partSize, file.size - offset);
        if (cache && file.downloaded.has(index)) {
          const saved = await cache.match(keyFor(index)).catch(() => null);
          if (saved) {
            const bytes = await saved.arrayBuffer().then(value => new Uint8Array(value)).catch(() => null);
            if (bytes && bytes.length === length) return { bytes };
          }
          file.downloaded.delete(index);
        }
        let result, failure;
        for (let attempt = 0; attempt < 3; attempt++) {
          try { result = await getRange(url, offset, length, file.size); break; }
          catch (error) {
            failure = error;
            if (attempt < 2) {
              retrying();
              await new Promise(resolve => setTimeout(resolve, (attempt + 1) * 650));
            }
          }
        }
        if (!result) throw failure;
        if (result.bytes) {
          if (cache) {
            await cache.put(keyFor(index), new Response(result.bytes, {
              headers: {"Content-Length": String(length)}
            })).catch(() => {});
          }
          file.downloaded.add(index);
          report();
        }
        return result;
      }

      const first = await part(0);
      if (first.full) {
        file.fallback = true;
        if (cache) pendingWrites.push(cache.put(file.key, first.full.clone()).catch(() => {}));
        return first.full;
      }

      let sending = 0;
      let requested = 1;
      const buffered = new Map([[0, Promise.resolve(first)]]);
      return new Response(new ReadableStream({
        async pull(stream) {
          while (requested < count && requested - sending < 2) {
            const task = part(requested);
            task.catch(() => {});
            buffered.set(requested++, task);
          }
          try {
            const segment = await buffered.get(sending);
            buffered.delete(sending++);
            stream.enqueue(segment.bytes);
            if (sending === count) stream.close();
          } catch (error) { stream.error(error); }
        }
      }), {headers: {"Content-Length": String(file.size), "Content-Type": "application/octet-stream"}});
    }

    const intercept = (url, options) => {
      const file = tracked.get(url);
      if (!file || (options && options.method && options.method !== "GET")) return request(url, options);
      if (transfers.has(url)) return request(url, options);
      const transfer = assemble(url, file);
      transfers.set(url, transfer);
      return transfer;
    };
    window.fetch = intercept;

    return async function finish(launched) {
      if (window.fetch === intercept) window.fetch = request;
      await Promise.all(pendingWrites);
      if (!launched || !window.caches) return;
      // Retain the previous data and WebAssembly files for an offline restart during an update.
      try {
        const old = (await caches.keys()).filter(name => name.startsWith(ownPrefix) && !cacheNames.has(name));
        for (const kind of [".data.", ".wasm."])
          for (const name of old.filter(name => name.includes(kind)).slice(0, -1)) await caches.delete(name);
      } catch (_) {}
    };
  };
})();