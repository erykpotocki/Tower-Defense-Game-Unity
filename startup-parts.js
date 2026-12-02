(function () {
  "use strict";
  const fallbackStartup = window.agewardStartup;
  const budgetMs = 2500;
  const rangeBytes = 2 * 1024 * 1024;

  async function storage(action, fallback) {
    let alarm;
    try {
      return await Promise.race([Promise.resolve().then(action),
        new Promise(resolve => { alarm = setTimeout(() => resolve(fallback), budgetMs); })]);
    } catch (_) { return fallback; }
    finally { clearTimeout(alarm); }
  }

  window.agewardStartup = function (base, files, progress, retrying) {
    if (typeof DecompressionStream !== "function" || !window.ReadableStream || !window.crypto?.subtle)
      return fallbackStartup(base, files, progress, retrying);
    const fetchResource = window.fetch.bind(window);
    const scope = encodeURIComponent(base.pathname);
    const sharedName = "ageward-parts-" + scope;
    const legacyPrefix = "ageward-startup-" + scope + "-";
    const pwaPrefix = "tower-pwa-" + scope + "-";
    const cachePromise = window.caches ? storage(() => caches.open(sharedName), null) : Promise.resolve(null);
    const partsUrl = id => new URL("Startup/" + id + ".bin", base).href;
    const ready = new Set(), pending = new Map(), expected = new Map();
    const marker = new URL("__ageward_parts_ready__", base).href;
    const tracked = new Map([[files[0][0], "data"], [files[1][0], "wasm"]]);
    let cacheUsable = true;
    let transferCatalog;
    let total = 0, loaded = 0;

    async function catalog() {
      const url = new URL("startup-parts.json", base);
      url.search = new URL(files[0][0]).search;
      const abort = new AbortController();
      const deadline = setTimeout(()=>abort.abort(),10000);
      let response, index;
      try {
        response = await fetchResource(url.href, {signal:abort.signal});
        if (!response.ok) throw new Error("Nie można pobrać listy plików aktualizacji.");
        index = await response.json();
      } finally { clearTimeout(deadline); }
      for (const [fileUrl, kind] of tracked) {
        const archive = index[kind];
        if (!archive || new URL(archive.file,base).pathname !== new URL(fileUrl).pathname ||
            !Array.isArray(archive.parts) || archive.parts.reduce((sum,p)=>sum+p.size,0) !== archive.decoded ||
            archive.parts.some(p=>!/^[0-9a-f]{64}$/.test(p.id) || !Number.isSafeInteger(p.size) ||
              p.size < 1 || p.size > 2 * 1024 * 1024 || !Number.isSafeInteger(p.packed) || p.packed < 1))
          throw new Error("Lista fragmentów gry nie pasuje do wydania.");
        for (const part of archive.parts) expected.set(part.id, part);
      }
      total = [...expected.values()].reduce((sum,part)=>sum+part.packed,0);
      const cache = await cachePromise;
      if (cache) {
        const keys = await storage(() => cache.keys(), []);
        for (const key of keys) {
          const id = key.url.slice(-68,-4);
          if (expected.has(id) && key.url === partsUrl(id)) markAvailable(id);
        }
        if (index.legacy && ready.size < expected.size && typeof CompressionStream === "function") {

          for (const legacy of [index.legacy.data,index.legacy.wasm]) {
            try { await migrate(legacy,cache); } catch (_) {}
          }
        }
      }
      return index;
    }

    function markAvailable(id) {
      if (ready.has(id)) return;
      ready.add(id);
      loaded += expected.get(id).packed;
      progress(loaded,total);
    }

    async function cachedLegacy(file) {
      const url = new URL(file.file,base).href;
      const full = await storage(() => caches.match(url), null);
      if (full?.body && Number(full.headers.get("Content-Length")) === file.size &&
          !full.headers.has("Content-Encoding")) return full.body;
      const name = legacyPrefix + url.split("/").pop();
      if (!(await storage(() => caches.has(name), false))) return null;
      const cache = await storage(() => caches.open(name), null);
      if (!cache) return null;
      const count = Math.ceil(file.size / rangeBytes);
      const keys = new Set((await storage(() => cache.keys(), [])).map(key=>key.url));
      for (let i=0;i<count;i++) if (!keys.has(url+"?fragment="+i)) return null;
      let index=0;
      return new ReadableStream({
        async pull(stream) {
          const response = await storage(() => cache.match(url+"?fragment="+index), null);
          if (!response) { stream.error(new Error("Brak starego fragmentu.")); return; }
          const data = await storage(async () => new Uint8Array(await response.arrayBuffer()), null);
          if (!data) { stream.error(new Error("Błąd odczytu starego fragmentu.")); return; }
          stream.enqueue(data);
          if (++index===count) stream.close();
        }
      });
    }

    function repack(source, plan, convert) {
      if (!plan) return source;
      const reader = source.getReader();
      let bytes = new Uint8Array(), offset = 0, block = -1;
      async function take(size, output) {
        let written = 0;
        while (written < size) {
          if (offset >= bytes.length) {
            const event = await reader.read();
            if (event.done) throw new Error("Niepełna poprzednia paczka gry.");
            bytes = event.value; offset = 0;
          }
          const count = Math.min(size-written,bytes.length-offset);
          if (output) output.set(bytes.subarray(offset,offset+count),written);
          offset += count; written += count;
        }
      }
      return new ReadableStream({
        async pull(stream) {
          try {
            if (block === -1) {
              await take(plan.skip);
              stream.enqueue(Uint8Array.from(atob(plan.prefix),char=>char.charCodeAt(0)));
              block = 0;
            } else if (block < plan.blocks.length) {
              const blockDescription = plan.blocks[block++];
              const packet = new Uint8Array(blockDescription[0]);
              await take(packet.length,packet);
              stream.enqueue(convert(packet, blockDescription));
            } else if (offset < bytes.length) {
              stream.enqueue(bytes.subarray(offset));
              offset = bytes.length;
            } else {
              const event = await reader.read();
              if (event.done) stream.close();
              else stream.enqueue(event.value);
            }
          } catch (error) { stream.error(error); reader.cancel().catch(()=>{}); }
        },
        cancel() { return reader.cancel(); }
      });
    }

    async function migrate(file, cache) {
      if (!file || !file.parts.some(part => expected.has(part.id) && !ready.has(part.id))) return;
      const source = await cachedLegacy(file);
      if (!source) return;
      const reader = repack(source.pipeThrough(new DecompressionStream("gzip")), file.transform,
        (packet,[,size,mode])=>mode === 0 ? packet : window.agewardLz4.decode(packet,size)).getReader();
      let buffer = new Uint8Array(), offset = 0;
      try {
        for (const part of file.parts) {
          const needed = expected.has(part.id) && !ready.has(part.id);
          const bytes = needed ? new Uint8Array(part.size) : null;
          for (let consumed = 0; consumed < part.size;) {
            if (offset >= buffer.length) {
              const next = await reader.read();
              if (next.done) return;
              buffer = next.value;
              offset = 0;
            }
            const count = Math.min(buffer.length-offset, part.size-consumed);
            if (bytes) bytes.set(buffer.subarray(offset,offset+count),consumed);
            offset += count;
            consumed += count;
          }
          if (bytes && await matchesHash(bytes, part.id)) {
            const saved = await storage(async () => {
              const compressed = new Blob([bytes]).stream().pipeThrough(new CompressionStream("gzip"));
              await cache.put(partsUrl(part.id),new Response(compressed));
              return true;
            }, false);
            if (!saved) { cacheUsable = false; return; }
            markAvailable(part.id);
          }
        }
      } finally { reader.cancel().catch(() => {}); }
    }

    async function matchesHash(bytes,id) {
      const hash = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes));
      return Array.from(hash, byte=>byte.toString(16).padStart(2,"0")).join("") === id;
    }

    async function attemptPart(part) {
      const url = partsUrl(part.id);
      const abort = new AbortController();
      let alarm;
      const refreshDeadline = () => {
        clearTimeout(alarm);
        alarm = setTimeout(()=>abort.abort(),18000);
      };
      refreshDeadline();
      try {
        const response = await fetchResource(url, {signal:abort.signal});
        if (!response.ok || !response.body) throw new Error("Nie można pobrać fragmentu gry.");
        const reader = response.body.getReader();
        const bytes = new Uint8Array(part.packed);
        let offset = 0;
        for (;;) {
          const {done,value} = await reader.read();
          if (done) break;
          if (offset + value.length > bytes.length) {
            await reader.cancel();
            throw new Error("Nieprawidłowy rozmiar fragmentu gry.");
          }
          bytes.set(value,offset); offset += value.length;
          refreshDeadline();
        }
        if (offset !== bytes.length) throw new Error("Transfer fragmentu gry został przerwany.");
        return bytes;
      } finally { clearTimeout(alarm); }
    }

    async function unpack(bytes, part) {
      const stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream("gzip"));
      const data = new Uint8Array(await new Response(stream).arrayBuffer());
      if (data.length !== part.size || !await matchesHash(data,part.id))
        throw new Error("Fragment gry jest uszkodzony.");
      return data;
    }

    async function getPart(part) {
      const cache = await cachePromise;
      if (cache && cacheUsable && ready.has(part.id)) {
        try {
          const response = await storage(() => cache.match(partsUrl(part.id)), null);
          const bytes = response && await storage(() => response.arrayBuffer(),null);
          if (bytes) return await unpack(bytes,part);
          cacheUsable = false;
        } catch (_) {}
      }
      for (let attempt = 0; ; attempt++) {
        try {
          const bytes = await attemptPart(part);
          const decoded = await unpack(bytes,part);
          if (cache && cacheUsable && !await storage(async () => {
            await cache.put(partsUrl(part.id),new Response(bytes));
            return true;
          },false)) cacheUsable = false;
          markAvailable(part.id);
          return decoded;
        } catch (error) {
          if (attempt === 2) throw error;
          retrying();
          await new Promise(resolve=>setTimeout(resolve,650 * (attempt+1)));
        }
      }
    }

    function partFor(part) {
      if (!pending.has(part.id)) {
        const task = getPart(part).finally(()=>pending.delete(part.id));
        task.catch(()=>{});
        pending.set(part.id,task);
      }
      return pending.get(part.id);
    }

    async function asset(kind) {
      const index = await (transferCatalog ||= catalog());
      const file = index[kind];
      let next = 0, requested = 0;
      const buffer = new Map();
      const prefetch = kind === "data" ? 4 : 2;
      const pieces = new ReadableStream({
        async pull(controller) {
          try {
            while (requested < file.parts.length && requested - next < prefetch)
              buffer.set(requested,partFor(file.parts[requested++]));
            const bytes = await buffer.get(next);
            buffer.delete(next++);
            controller.enqueue(bytes);
            if (next === file.parts.length) controller.close();
          } catch (error) { controller.error(error); }
        }
      });
      const packed = repack(pieces,file.compact,(packet,[size,stored])=>{
        if (size === stored) return packet;
        const compressed = window.agewardLz4.encode(packet);
        if (compressed.length !== stored) throw new Error("Błąd składania danych gry.");
        return compressed;
      });
      return new Response(packed, {headers: {"Content-Length": String(file.compact?.total || file.decoded),
        "Content-Type":"application/octet-stream"}});
    }

    function intercept(url, options) {
      const kind = tracked.get(url);
      return kind && (!options?.method || options.method === "GET") ? asset(kind) : fetchResource(url,options);
    }
    window.fetch = intercept;

    return async function finish(launched) {
      if (window.fetch === intercept) window.fetch = fetchResource;
      const cache = await cachePromise;
      if (!launched || !cache || !cacheUsable || ready.size !== expected.size) return;
      await storage(async () => {
        const generation = Number(window.agewardPublicationGeneration) || 0;
        const previous = await cache.match(marker);
        if (!generation || previous && Number(await previous.text()) > generation) return;
        const keys = await cache.keys();
        if (keys.filter(key => expected.has(key.url.slice(-68,-4))).length < expected.size) return;
        await cache.put(marker,new Response(String(generation)));
        for (const key of keys) {
          if (key.url !== marker && !expected.has(key.url.slice(-68,-4))) await cache.delete(key);
        }
        for (const name of await caches.keys()) {
          if (name.startsWith(legacyPrefix)) await caches.delete(name);
          else if (name.startsWith(pwaPrefix) && !name.endsWith("era-packs")) {
            const old = await caches.open(name);
            for (const key of await old.keys())
              if (/\/Build\/.*\.(data|wasm)\.unityweb$/.test(new URL(key.url).pathname)) await old.delete(key);
          }
        }
      },null);
    };
  };
})();
