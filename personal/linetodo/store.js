/* store.js — Supabase 存储 + 客户端加密封装
 * 所有数据在浏览器端用 AES-GCM（PBKDF2 派生密钥）加密后，才写入 Supabase。
 * 因此 anon key 即使暴露，服务端也只存密文，无密码解不开。
 */
(function () {
  const cfg = window.LT_CONFIG;
  if (!cfg || !cfg.SUPABASE_URL || !cfg.SUPABASE_ANON_KEY) {
    console.error('[LT] LT_CONFIG 未正确配置，请编辑 config.js');
  }
  let client;
  const enc = new TextEncoder();
  const dec = new TextDecoder();

  function importPassword(password) {
    return crypto.subtle.importKey('raw', enc.encode(password), 'PBKDF2', false, ['deriveKey']);
  }

  async function deriveKey(base, salt) {
    return crypto.subtle.deriveKey(
      { name: 'PBKDF2', salt, iterations: 150000, hash: 'SHA-256' },
      base, { name: 'AES-GCM', length: 256 }, false, ['encrypt', 'decrypt']
    );
  }

  async function encryptText(plain, password) {
    const salt = crypto.getRandomValues(new Uint8Array(16));
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const key = await deriveKey(password, salt);
    const ct = await crypto.subtle.encrypt({ name: 'AES-GCM', iv }, key, enc.encode(plain));
    const out = new Uint8Array(16 + 12 + ct.byteLength);
    out.set(salt, 0);
    out.set(iv, 16);
    out.set(new Uint8Array(ct), 28);
    let bin = '';
    for (let i = 0; i < out.length; i += 8192) bin += String.fromCharCode.apply(null, out.subarray(i, i + 8192));
    return btoa(bin);
  }

  async function decryptText(b64, password) {
    const bin = atob(b64);
    const buf = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) buf[i] = bin.charCodeAt(i);
    const salt = buf.slice(0, 16), iv = buf.slice(16, 28), ct = buf.slice(28);
    const key = await deriveKey(password, salt);
    const pt = await crypto.subtle.decrypt({ name: 'AES-GCM', iv }, key, ct);
    return dec.decode(pt);
  }

  const DOC_ID = cfg.DOC_ID || 'default';
  const localId = 'linetodo.local.' + DOC_ID;
  let doc, key, timer, dirty = false, pending = Promise.resolve();

  // IndexedDB can store a non-extractable CryptoKey without storing the password.
  function deviceKey(value) {
    return new Promise((resolve, reject) => {
      const req = indexedDB.open('linetodo-device', 1);
      req.onupgradeneeded = () => req.result.createObjectStore('keys');
      req.onerror = () => reject(req.error);
      req.onsuccess = () => {
        const db = req.result;
        const tx = db.transaction('keys', value === undefined ? 'readonly' : 'readwrite');
        const keys = tx.objectStore('keys');
        const op = value === undefined ? keys.get(DOC_ID)
          : value === null ? keys.delete(DOC_ID) : keys.put(value, DOC_ID);
        tx.oncomplete = () => resolve(op.result);
        tx.onabort = () => reject(tx.error);
        db.close();
      };
    });
  }

  async function connect(base) {
    if (!window.supabase) {
      await new Promise((resolve, reject) => {
        const script = document.createElement('script');
        script.src = 'https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2';
        const timeout = setTimeout(() => reject(Error('云端组件加载超时')), 10000);
        script.onload = () => { clearTimeout(timeout); resolve(); };
        script.onerror = () => { clearTimeout(timeout); reject(Error('云端组件加载失败')); };
        document.head.appendChild(script);
      });
    }
    if (!window.supabase) throw Error('云端组件未加载，请刷新重试');
    client ||= window.supabase.createClient(cfg.SUPABASE_URL, cfg.SUPABASE_ANON_KEY);
    const { data, error } = await client.from('linetodo_doc').select('data').eq('id', DOC_ID).maybeSingle();
    if (error || !data) throw Error('无法读取原云端看板，请检查网络或配置');
    let cloud;
    try {
      cloud = JSON.parse(await decryptText(data.data, base));
      if (cloud.__lt !== 'v1' || !Array.isArray(cloud.boards)) throw Error();
    } catch {
      throw Error('无法解密云端看板，请检查原密码');
    }
    doc = cloud;
    key = base;
  }

  window.LTStore = {
    async start() {
      const saved = localStorage.getItem(localId);
      doc = saved ? JSON.parse(saved) : {
        __lt: 'v1', boards: [{ id: 1, name: '收件箱', position: 1, tasks: [] }],
        operations: [], seq: { board: 1, task: 0, step: 0 }
      };
      const base = await deviceKey().catch(() => null);
      if (base) await connect(base);
    },
    async unlock(pwd, remember) {
      const base = await importPassword(pwd);
      await connect(base);
      try { await deviceKey(remember ? base : null); }
      catch { if (remember) alert('设备无法记住密钥，下次请重新连接'); }
    },
    getDoc() { return doc; },
    isCloud() { return !!key; },
    async disconnect() {
      await this.persistNow();
      await deviceKey(null);
    },
    schedulePersist() {
      if (!key) {
        try { localStorage.setItem(localId, JSON.stringify(doc)); }
        catch { alert('本机保存失败，请立即备份并检查浏览器存储空间'); }
        return;
      }
      dirty = true;
      clearTimeout(timer);
      timer = setTimeout(() => this.persistNow().catch(e => alert(e.message)), 250);
    },
    persistNow() {
      clearTimeout(timer);
      if (!dirty) return pending;
      dirty = false;
      const snapshot = JSON.stringify(doc);
      pending = pending.catch(() => {}).then(async () => {
        const cipher = await encryptText(snapshot, key);
        const { error } = await client.from('linetodo_doc')
          .update({ data: cipher, updated_at: new Date().toISOString() })
          .eq('id', DOC_ID).select('id').single();
        if (error) throw Error('云端保存失败，请检查网络');
      }).catch(e => { dirty = true; throw e; });
      return pending;
    }
  };
})();
